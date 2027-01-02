import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type PlatformLlmUsageDailyWire,
  type Role,
  type WorkspaceLlmUsageDailyWire,
  getCapability,
} from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  entryScope,
  generateEphemeralHandleKeyPair,
  issueHandle,
} from '../../governance/capability/index.js';
import { sumTodayCostUsd } from '../../governance/llm-usage/index.js';
import { createPlatformAdmin } from '../identity/index.js';
import type { UserRow } from '../identity/index.js';
import { ForbiddenError } from './authorize.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';
import { fixtureApiKeyHash } from './traversal-fixture.js';

/**
 * application/gateway/llm-usage-daily.integration (CB8, C-029 and C-031; design §3.1):
 * `get_llm_usage_daily` and `platform_llm_usage_daily` through `dispatchCapability`, over rows
 * written the way `recordUsage` writes them (each naming a session and the Handle it was metered
 * under). Its own database, because the platform read adds up every workspace in it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
/** The platform's evaluation account (`application/eval/principal.ts`), which only the eval
 *  handlers may import. */
const EVALUATION_PRINCIPAL_DISPLAY_NAME = '__evaluation_service__';
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

async function waitForNoConnections(cluster: Pool, name: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const { rows } = await cluster.query<{ n: string }>(
      'select count(*)::text as n from pg_stat_activity where datname = $1',
      [name],
    );
    if (rows[0]?.n === '0') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function createIsolatedDatabase(): Promise<{ pool: Pool; drop: () => Promise<void> }> {
  if (DATABASE_URL === undefined) throw new Error('createIsolatedDatabase needs DATABASE_URL');
  const cluster = createPool();
  const name = `nexttime_usage_daily_${randomUUID().replace(/-/g, '')}`;
  try {
    await cluster.query(`create database "${name}"`);
  } catch (err) {
    await cluster.end();
    throw err;
  }
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  const pool = createPool({ connectionString: url.toString() });
  return {
    pool,
    drop: async () => {
      await pool.end();
      await waitForNoConnections(cluster, name);
      await cluster.query(`drop database if exists "${name}" with (force)`);
      await cluster.end();
    },
  };
}

interface Call {
  /** Days from today (UTC): 0 today, -1 yesterday. */
  readonly day: number;
  /** Seconds into that UTC day. */
  readonly at?: number;
  readonly model?: string;
  readonly provider?: string;
  readonly input?: number;
  readonly output?: number;
  /** USD; `null` for a model without a price. */
  readonly cost?: number | null;
  readonly refused?: boolean;
  /** E4-1b: the entry agent's memory learning in the background. */
  readonly memory?: boolean;
}

describe.runIf(DATABASE_URL !== undefined)('daily LLM usage reads (integration)', () => {
  let pool: Pool;
  let dropDatabase: (() => Promise<void>) | undefined;
  let admin: UserRow;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let ownerId: string;
  let aliceId: string;
  let evaluationId: string;
  let strangerId: string;
  /** One Handle per (workspace, principal), as `recordUsage` needs one to exist. */
  const handles = new Map<string, { sessionId: string; jti: string }>();

  function humanCaller(principalId: string, role: Role): ResolvedCaller {
    return {
      channel: 'human',
      apiKeyHash: fixtureApiKeyHash(principalId),
      principal: { workspaceId, id: principalId, kind: 'human', role, displayName: null },
      session: {
        workspaceId,
        id: randomUUID(),
        principalId,
        kind: 'web',
        onBehalfOf: principalId,
        status: 'active',
        createdAt: new Date(),
        expiresAt: null,
      },
    };
  }

  const platformCaller = (): ResolvedCaller => ({
    channel: 'platform',
    user: {
      id: admin.id,
      login: admin.login,
      displayName: admin.displayName,
      platformRole: 'admin',
      mustChangePassword: false,
      consoleSessionId: randomUUID(),
    },
  });

  const read = async (params: Record<string, unknown> = {}, role: Role = 'owner') => {
    const result = await dispatchCapability(
      { pool },
      humanCaller(role === 'owner' ? ownerId : aliceId, role),
      'get_llm_usage_daily',
      params,
    );
    return getCapability('get_llm_usage_daily')?.resultSchema?.parse(
      result,
    ) as WorkspaceLlmUsageDailyWire;
  };

  const readPlatform = async (params: Record<string, unknown> = {}) => {
    const result = await dispatchCapability(
      { pool },
      platformCaller(),
      'platform_llm_usage_daily',
      params,
    );
    return getCapability('platform_llm_usage_daily')?.resultSchema?.parse(
      result,
    ) as PlatformLlmUsageDailyWire;
  };

  async function insertWorkspace(name: string): Promise<string> {
    const id = randomUUID();
    await withWorkspace(
      pool,
      { workspaceId: id, principalId: randomUUID() },
      (client) => client.query('insert into workspaces (id, name) values ($1, $2)', [id, name]),
      { skipRoleSwitch: true },
    );
    return id;
  }

  async function insertPrincipal(
    inWorkspace: string,
    kind: 'human' | 'service',
    role: Role,
    displayName: string,
  ): Promise<string> {
    const id = randomUUID();
    await withWorkspace(
      pool,
      { workspaceId: inWorkspace, principalId: id },
      (client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name, api_key_hash)
           values ($1, $2, $3, $4, $5, $6)`,
          [inWorkspace, id, kind, role, displayName, fixtureApiKeyHash(id)],
        ),
      { skipRoleSwitch: true },
    );
    return id;
  }

  /** Writes model calls made for `principalId` in `inWorkspace`, each under that person's Handle. */
  async function record(inWorkspace: string, principalId: string, calls: readonly Call[]) {
    await withWorkspace(
      pool,
      { workspaceId: inWorkspace, principalId },
      async (client) => {
        const handleKey = `${inWorkspace}/${principalId}`;
        let handle = handles.get(handleKey);
        if (!handle) {
          const session = await client.query<{ id: string }>(
            `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
             values ($1, $2, 'entry', $2, 'active') returning id`,
            [inWorkspace, principalId],
          );
          const sessionId = session.rows[0]?.id as string;
          const role = (
            await client.query<{ role: Role }>(
              'select role from principals where workspace_id = $1 and id = $2',
              [inWorkspace, principalId],
            )
          ).rows[0]?.role as Role;
          const { privateKey } = await generateEphemeralHandleKeyPair();
          const issued = await issueHandle(client, {
            sessionId,
            scope: entryScope(),
            ttlSeconds: 3600,
            privateKey,
            basis: { kind: 'role', role, credential: null },
          });
          handle = { sessionId, jti: issued.jti };
          handles.set(handleKey, handle);
        }
        // `(workspace_id, jti, started_at)` is unique: each call its own second.
        for (const [index, call] of calls.entries()) {
          const refused = call.refused === true;
          await client.query(
            `insert into llm_usage (
               workspace_id, session_id, jti, provider, model, input_tokens, output_tokens,
               cost_usd, started_at, finished_at, status, request_id, refusal_scope, purpose
             ) values ($1, $2, $3, $4, $5, $6, $7, $8,
                       ((now() at time zone 'utc')::date + $9::int)::timestamp at time zone 'utc'
                         + make_interval(secs => $10),
                       now(), $11, $12, $13, $14)`,
            [
              inWorkspace,
              handle.sessionId,
              handle.jti,
              call.provider ?? 'example-provider',
              call.model ?? 'model-a',
              refused ? 0 : (call.input ?? 100),
              refused ? 0 : (call.output ?? 10),
              refused ? 0 : call.cost === undefined ? 0.25 : call.cost,
              call.day,
              call.at ?? 3600 + index,
              refused ? 'refused' : 'completed',
              randomUUID(),
              refused ? 'workspace_daily_cost' : null,
              call.memory ? 'memory' : null,
            ],
          );
        }
      },
      { skipRoleSwitch: true },
    );
  }

  beforeAll(async () => {
    const isolated = await createIsolatedDatabase();
    pool = isolated.pool;
    dropDatabase = isolated.drop;
    await runMigrations(pool, MIGRATIONS_DIR);
    admin = await createPlatformAdmin(pool, {
      login: `usage-admin-${randomUUID().slice(0, 8)}`,
      displayName: 'Usage Admin',
      password: 'not-a-real-password-0',
    });
    workspaceId = await insertWorkspace('cb8-usage');
    otherWorkspaceId = await insertWorkspace('cb8-usage-other');
    ownerId = await insertPrincipal(workspaceId, 'human', 'owner', 'Owner');
    aliceId = await insertPrincipal(workspaceId, 'human', 'member', 'Alice');
    evaluationId = await insertPrincipal(
      workspaceId,
      'service',
      'member',
      EVALUATION_PRINCIPAL_DISPLAY_NAME,
    );
    strangerId = await insertPrincipal(otherWorkspaceId, 'human', 'owner', 'Stranger');

    // Today: alice — two priced calls on model-a, the second her agent's memory learning; one
    // unpriced on model-b; one refused, for memory too. The evaluation account — one priced call
    // on model-b; the owner — one priced call.
    await record(workspaceId, aliceId, [
      { day: 0, cost: 0.5, input: 1000, output: 100 },
      { day: 0, cost: 0.25, memory: true },
      { day: 0, model: 'model-b', cost: null },
      { day: 0, refused: true, memory: true },
    ]);
    await record(workspaceId, evaluationId, [{ day: 0, model: 'model-b', cost: 1.5 }]);
    await record(workspaceId, ownerId, [{ day: 0, cost: 0.125 }]);
    // Yesterday, one minute before midnight UTC, and two days ago.
    await record(workspaceId, aliceId, [
      { day: -1, at: 86_340, cost: 0.75 },
      { day: -2, cost: 0.5 },
    ]);
    // Forty days ago, outside the default window.
    await record(workspaceId, aliceId, [{ day: -40, cost: 9 }]);
    // Another workspace.
    await record(otherWorkspaceId, strangerId, [{ day: 0, model: 'model-c', cost: 2 }]);
  }, 60_000);

  afterAll(async () => {
    await dropDatabase?.();
  });

  it('gives every day of the last 30 UTC days, oldest first, with today’s figures', async () => {
    const out = await read();
    const today = (
      await pool.query<{ d: string }>(
        `select to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD') as d`,
      )
    ).rows[0]?.d;
    expect(out.to).toBe(today);
    expect(out.days).toHaveLength(30);
    expect(out.days[0]?.date).toBe(out.from);
    expect(out.days.at(-1)?.date).toBe(today);
    expect(out.groupBy).toBeNull();
    expect(out.groups).toEqual([]);

    expect(out.days.at(-1)).toEqual({
      date: today,
      calls: 5,
      refusedCalls: 1,
      inputTokens: 1000 + 100 + 100 + 100 + 100,
      outputTokens: 100 + 10 + 10 + 10 + 10,
      costUsd: 0.5 + 0.25 + 1.5 + 0.125,
      unpricedCalls: 1,
      // Her agent's memory learning, out of the figures above; the refused call is neither.
      memoryCalls: 1,
      memoryCostUsd: 0.25,
      groups: [],
    });
    // A day without calls is there, all 0.
    expect(out.days[0]).toMatchObject({
      calls: 0,
      refusedCalls: 0,
      costUsd: 0,
      unpricedCalls: 0,
      memoryCalls: 0,
      memoryCostUsd: 0,
    });
    // Nothing from forty days ago or the other workspace.
    const windowCost = out.days.reduce((total, day) => total + day.costUsd, 0);
    expect(windowCost).toBeCloseTo(2.375 + 0.75 + 0.5, 9);
  });

  it('counts today as the daily cost budget does', async () => {
    const budgetToday = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
      sumTodayCostUsd(client, workspaceId),
    );
    expect((await read({ days: 1 })).days[0]?.costUsd).toBeCloseTo(budgetToday, 9);
  });

  it('puts a call at 23:59 UTC on its own day, and reads nothing outside the window', async () => {
    // A call stamped tomorrow, by a clock ahead of the database's. (The daily budget's own sum has
    // no upper end and counts it today; this read leaves it out, as a day it does not show.)
    await record(workspaceId, aliceId, [{ day: 1, cost: 9 }]);
    const out = await read({ days: 2 });
    expect(out.days).toHaveLength(2);
    expect(out.days[0]).toMatchObject({ calls: 1, costUsd: 0.75 });
    expect(out.days[1]).toMatchObject({ calls: 5 });
    // Split, the window's groups still add up to its days: the call stamped tomorrow is in neither.
    const split = await read({ days: 2, groupBy: 'member' });
    const groupCost = split.groups.reduce((total, group) => total + group.costUsd, 0);
    const dayCost = split.days.reduce((total, day) => total + day.costUsd, 0);
    expect(groupCost).toBeCloseTo(dayCost, 9);
    expect(split.groups.reduce((total, group) => total + group.calls, 0)).toBe(6);
  });

  it('splits by the person each call was made for, the evaluation account marked internal', async () => {
    const out = await read({ groupBy: 'member', days: 3 });
    expect(out.groupBy).toBe('member');
    expect(out.groups.map((group) => (group.kind === 'member' ? group.name : group.kind))).toEqual([
      'Alice',
      EVALUATION_PRINCIPAL_DISPLAY_NAME,
      'Owner',
    ]);
    expect(out.groups[0]).toMatchObject({
      kind: 'member',
      principalId: aliceId,
      principalKind: 'human',
      internal: false,
      calls: 5,
      refusedCalls: 1,
      unpricedCalls: 1,
      memoryCalls: 1,
      memoryCostUsd: 0.25,
    });
    expect(out.groups[1]).toMatchObject({ memoryCalls: 0, memoryCostUsd: 0 });
    expect(out.groups[0]?.costUsd).toBeCloseTo(0.5 + 0.25 + 0.75 + 0.5, 9);
    expect(out.groups[1]).toMatchObject({
      kind: 'member',
      principalId: evaluationId,
      principalKind: 'service',
      internal: true,
    });
    for (const day of out.days) {
      const groupCost = day.groups.reduce((total, entry) => total + entry.costUsd, 0);
      expect(groupCost).toBeCloseTo(day.costUsd, 9);
      expect(day.groups.reduce((total, entry) => total + entry.calls, 0)).toBe(day.calls);
      expect(day.groups.reduce((total, entry) => total + entry.refusedCalls, 0)).toBe(
        day.refusedCalls,
      );
    }
    // Yesterday only alice made a call.
    expect(out.days[1]?.groups).toEqual([expect.objectContaining({ group: 0, calls: 1 })]);
  });

  it('splits by provider and model', async () => {
    const out = await read({ groupBy: 'model', days: 1 });
    expect(out.groups).toEqual([
      expect.objectContaining({ kind: 'model', provider: 'example-provider', model: 'model-b' }),
      expect.objectContaining({ kind: 'model', provider: 'example-provider', model: 'model-a' }),
    ]);
    expect(out.groups[0]).toMatchObject({ calls: 2, unpricedCalls: 1, costUsd: 1.5 });
  });

  it('splits by scheduled task: with none here, every call is in the one no_trigger group (C-006 TR4c)', async () => {
    const out = await read({ groupBy: 'trigger', days: 3 });
    expect(out.groupBy).toBe('trigger');
    const total = (key: 'calls' | 'refusedCalls' | 'unpricedCalls' | 'costUsd') =>
      out.days.reduce((sum, day) => sum + day[key], 0);
    expect(out.groups).toHaveLength(1);
    expect(out.groups[0]).toMatchObject({
      kind: 'no_trigger',
      calls: total('calls'),
      refusedCalls: total('refusedCalls'),
      unpricedCalls: total('unpricedCalls'),
    });
    expect(out.groups[0]?.costUsd).toBeCloseTo(total('costUsd'), 9);
    for (const day of out.days)
      expect(day.groups).toEqual(
        day.calls + day.refusedCalls > 0
          ? [expect.objectContaining({ group: 0, calls: day.calls })]
          : [],
      );
  });

  it('is the owner’s alone', async () => {
    for (const role of ['builder', 'operator', 'member', 'auditor'] as const) {
      await expect(read({}, role)).rejects.toThrow(ForbiddenError);
    }
  });

  it('adds up every workspace for the platform, split by workspace or by model', async () => {
    const all = await readPlatform({ days: 1 });
    expect(all.days[0]).toMatchObject({ calls: 6 });
    expect(all.days[0]?.costUsd).toBeCloseTo(2.375 + 2, 9);

    const byWorkspace = await readPlatform({ days: 3, groupBy: 'workspace' });
    expect(byWorkspace.groups).toEqual([
      expect.objectContaining({ kind: 'workspace', workspaceId, name: 'cb8-usage', calls: 7 }),
      expect.objectContaining({
        kind: 'workspace',
        workspaceId: otherWorkspaceId,
        name: 'cb8-usage-other',
        calls: 1,
      }),
    ]);

    const byModel = await readPlatform({ days: 1, groupBy: 'model' });
    expect(
      byModel.groups.map((group) => (group.kind === 'model' ? group.model : group.kind)),
    ).toEqual(['model-c', 'model-b', 'model-a']);
  });

  it('names twenty groups and adds up the rest', async () => {
    const extra = await insertWorkspace('cb8-usage-many-models');
    const person = await insertPrincipal(extra, 'human', 'owner', 'Many');
    await record(
      extra,
      person,
      Array.from({ length: 22 }, (_, index) => ({ day: 0, model: `m-${index}`, cost: index + 1 })),
    );
    const byModel = await readPlatform({ days: 1, groupBy: 'model' });
    expect(byModel.groups).toHaveLength(21);
    expect(byModel.groups.at(-1)).toMatchObject({ kind: 'others' });
    const others = byModel.groups.at(-1);
    // Every group past the twentieth, whichever workspace made it.
    expect(others?.kind === 'others' ? others.groupCount : 0).toBe(22 + 3 - 20);
    const today = byModel.days[0];
    expect(today?.groups.reduce((total, entry) => total + entry.calls, 0)).toBe(today?.calls);
  });
});
