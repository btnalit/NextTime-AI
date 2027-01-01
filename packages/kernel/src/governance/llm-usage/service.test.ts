import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { generateEphemeralHandleKeyPair, issueHandle } from '../capability/index.js';
import {
  type LlmUsageRecord,
  LlmUsageValidationError,
  type RecordUsageOptions,
  recordUsage,
  sumTodayCostUsdByWorkspace,
  sumTodayTokensByWorkspace,
} from './service.js';

/**
 * governance/llm-usage/service.test: DB-gated only (docs/development-tasks.md S1.7 "Kernel
 * llm-usage service tests DB-gated") — `recordUsage`'s idempotency key and RLS policy are real
 * Postgres behavior, not something a fake `PoolClient` can exercise meaningfully. Auto-skips
 * without `DATABASE_URL` (see vitest.config.ts / CI's `test` job, which runs against a real
 * `pgvector/pgvector:pg17` service container).
 *
 * Setup mirrors governance/capability/handles.test.ts's integration suite: an admin-inserted
 * workspace/principal/session, then a real `issueHandle` call (ephemeral keypair) to get a real
 * `capability_handles` row — `llm_usage.jti` foreign-keys into it, so a fabricated jti would fail
 * on the FK rather than exercising `recordUsage` itself.
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

describe.runIf(DATABASE_URL !== undefined)('recordUsage — integration (real Postgres)', () => {
  let pool: Pool;
  let workspaceId: string;
  let ownerId: string;
  let sessionId: string;

  async function adminInsertWorkspace(name: string): Promise<string> {
    const id = randomUUID();
    await withWorkspace(
      pool,
      { workspaceId: id, principalId: randomUUID() },
      async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [id, name]);
      },
      { skipRoleSwitch: true },
    );
    return id;
  }

  async function adminInsertPrincipal(ws: string, displayName: string): Promise<string> {
    const id = randomUUID();
    await withWorkspace(
      pool,
      { workspaceId: ws, principalId: id },
      async (client) => {
        await client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'member', $3)",
          [ws, id, displayName],
        );
      },
      { skipRoleSwitch: true },
    );
    return id;
  }

  async function insertSession(ws: string, principalId: string, kind = 'entry'): Promise<string> {
    return withWorkspace(pool, { workspaceId: ws, principalId }, async (client) => {
      const id = randomUUID();
      await client.query(
        `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
         values ($1, $2, $3, $5, $4, 'ready')`,
        [ws, id, principalId, principalId, kind],
      );
      return id;
    });
  }

  async function issueTestHandle(ws: string, principalId: string, sid: string): Promise<string> {
    const { privateKey } = await generateEphemeralHandleKeyPair();
    return withWorkspace(pool, { workspaceId: ws, principalId }, async (client) => {
      const issued = await issueHandle(client, {
        sessionId: sid,
        scope: { capabilities: [], resources: {} },
        ttlSeconds: 3600,
        privateKey,
        basis: { kind: 'role', role: 'member', credential: null },
      });
      return issued.jti;
    });
  }

  function baseRecord(overrides: Partial<LlmUsageRecord> = {}): LlmUsageRecord {
    return {
      workspaceId,
      sessionId,
      jti: overrides.jti ?? randomUUID(),
      provider: 'example-provider',
      model: 'example-model',
      inputTokens: 100,
      outputTokens: 50,
      startedAt: new Date().toISOString(),
      status: 'completed',
      ...overrides,
    };
  }

  beforeAll(async () => {
    pool = createPool();
    await runMigrations(pool, MIGRATIONS_DIR);

    workspaceId = await adminInsertWorkspace('llm-usage-test-workspace');
    ownerId = await adminInsertPrincipal(workspaceId, 'owner');
    sessionId = await insertSession(workspaceId, ownerId);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('inserts a record and resolveTurnId default writes turn_id = null', async () => {
    const jti = await issueTestHandle(workspaceId, ownerId, sessionId);
    const record = baseRecord({ jti });

    const result = await withWorkspace(pool, { workspaceId, principalId: sessionId }, (client) =>
      recordUsage(client, [record]),
    );
    expect(result.inserted).toBe(1);

    const row = await withWorkspace(
      pool,
      { workspaceId, principalId: sessionId },
      async (client) => {
        const res = await client.query<{ turn_id: string | null; provider: string; model: string }>(
          'select turn_id, provider, model from llm_usage where workspace_id = $1 and jti = $2',
          [workspaceId, jti],
        );
        return res.rows[0];
      },
    );
    expect(row?.turn_id).toBeNull();
    expect(row?.provider).toBe('example-provider');
    expect(row?.model).toBe('example-model');
  });

  it('resolveTurnId, when provided, is used to fill turn_id', async () => {
    const jti = await issueTestHandle(workspaceId, ownerId, sessionId);
    const record = baseRecord({ jti });
    const fakeTurnId = randomUUID();

    await withWorkspace(pool, { workspaceId, principalId: sessionId }, (client) =>
      recordUsage(client, [record], { resolveTurnId: () => fakeTurnId }),
    );

    const row = await withWorkspace(
      pool,
      { workspaceId, principalId: sessionId },
      async (client) => {
        const res = await client.query<{ turn_id: string | null }>(
          'select turn_id from llm_usage where workspace_id = $1 and jti = $2',
          [workspaceId, jti],
        );
        return res.rows[0];
      },
    );
    expect(row?.turn_id).toBe(fakeTurnId);
  });

  it('is idempotent on (workspace_id, jti, started_at): replaying the same record inserts 0 rows the second time', async () => {
    const jti = await issueTestHandle(workspaceId, ownerId, sessionId);
    const record = baseRecord({ jti });

    const first = await withWorkspace(pool, { workspaceId, principalId: sessionId }, (client) =>
      recordUsage(client, [record]),
    );
    const second = await withWorkspace(pool, { workspaceId, principalId: sessionId }, (client) =>
      recordUsage(client, [record]),
    );

    expect(first.inserted).toBe(1);
    expect(second.inserted).toBe(0);

    const count = await withWorkspace(
      pool,
      { workspaceId, principalId: sessionId },
      async (client) => {
        const res = await client.query<{ count: string }>(
          'select count(*)::text as count from llm_usage where workspace_id = $1 and jti = $2',
          [workspaceId, jti],
        );
        return Number(res.rows[0]?.count ?? 0);
      },
    );
    expect(count).toBe(1);
  });

  // R-67 (L6-13): llm-proxy stamps `startedAt` at millisecond precision and every request a
  // container sends carries the same Handle, so concurrent requests used to collapse into one row.
  it('keeps concurrent requests under one Handle that started in the same millisecond as separate rows, and skips their replays', async () => {
    const jti = await issueTestHandle(workspaceId, ownerId, sessionId);
    const startedAt = new Date().toISOString();
    const first = baseRecord({ jti, startedAt, requestId: randomUUID(), inputTokens: 100 });
    const second = baseRecord({ jti, startedAt, requestId: randomUUID(), inputTokens: 40 });
    const third = baseRecord({ jti, startedAt, requestId: randomUUID(), inputTokens: 7 });

    const once = await withWorkspace(pool, { workspaceId, principalId: sessionId }, (client) =>
      recordUsage(client, [first, second]),
    );
    // A later batch: its record finds the millisecond taken by two committed rows.
    const later = await withWorkspace(pool, { workspaceId, principalId: sessionId }, (client) =>
      recordUsage(client, [third]),
    );
    const replay = await withWorkspace(pool, { workspaceId, principalId: sessionId }, (client) =>
      recordUsage(client, [second, first, third]),
    );
    expect(once).toEqual({ inserted: 2, rejected: 0 });
    expect(later).toEqual({ inserted: 1, rejected: 0 });
    expect(replay).toEqual({ inserted: 0, rejected: 0 });

    const rows = await withWorkspace(
      pool,
      { workspaceId, principalId: sessionId },
      async (client) =>
        (
          await client.query<{ request_id: string; input_tokens: string; offset_us: string }>(
            `select request_id, input_tokens::text,
                    (extract(epoch from started_at - $2::timestamptz) * 1000000)::bigint::text as offset_us
               from llm_usage where workspace_id = $1 and jti = $3 order by started_at`,
            [workspaceId, startedAt, jti],
          )
        ).rows,
    );
    expect(rows.map((row) => row.request_id)).toEqual([
      first.requestId,
      second.requestId,
      third.requestId,
    ]);
    expect(rows.map((row) => Number(row.input_tokens))).toEqual([100, 40, 7]);
    // Every row stays inside the millisecond llm-proxy reported.
    for (const row of rows) {
      expect(Number(row.offset_us)).toBeGreaterThanOrEqual(0);
      expect(Number(row.offset_us)).toBeLessThan(1000);
    }
  });

  it('skips a record whose session or Handle no longer exists as rejected, and still records the rest (R-68)', async () => {
    const jti = await issueTestHandle(workspaceId, ownerId, sessionId);
    const live = baseRecord({ jti, requestId: randomUUID() });
    const unknownHandle = baseRecord({ jti: randomUUID(), requestId: randomUUID() });
    const unknownSession = baseRecord({ jti, sessionId: randomUUID(), requestId: randomUUID() });
    const legacyUnknownHandle = baseRecord({ jti: randomUUID() });

    const result = await withWorkspace(pool, { workspaceId, principalId: sessionId }, (client) =>
      recordUsage(client, [unknownHandle, live, unknownSession, legacyUnknownHandle]),
    );
    expect(result).toEqual({ inserted: 1, rejected: 3 });
  });

  it('rejects a batch mixing more than one workspaceId', async () => {
    const jti = await issueTestHandle(workspaceId, ownerId, sessionId);
    const record = baseRecord({ jti });
    const otherWorkspaceRecord = { ...record, jti: randomUUID(), workspaceId: randomUUID() };

    await expect(
      withWorkspace(pool, { workspaceId, principalId: sessionId }, (client) =>
        recordUsage(client, [record, otherWorkspaceRecord]),
      ),
    ).rejects.toThrow(LlmUsageValidationError);
  });

  it('enqueues exactly one BudgetWarning on the batch that crosses 80% of the daily budget, not again below it', async () => {
    const freshWorkspaceId = await adminInsertWorkspace('llm-usage-budget-test-workspace');
    const freshOwnerId = await adminInsertPrincipal(freshWorkspaceId, 'owner');
    const freshSessionId = await insertSession(freshWorkspaceId, freshOwnerId);

    async function record(tokens: number) {
      const jti = await issueTestHandle(freshWorkspaceId, freshOwnerId, freshSessionId);
      return {
        workspaceId: freshWorkspaceId,
        sessionId: freshSessionId,
        jti,
        provider: 'example-provider',
        model: 'example-model',
        inputTokens: tokens,
        outputTokens: 0,
        startedAt: new Date().toISOString(),
        status: 'completed',
      } satisfies LlmUsageRecord;
    }

    // Budget 1000 tokens; 80% = 800. First batch (700) stays under; second batch (+200 = 900)
    // crosses; a third batch (+50 = 950, still >=80%) must not fire again.
    const below = await record(700);
    const crossing = await record(200);
    const stillAbove = await record(50);

    const r1 = await withWorkspace(
      pool,
      { workspaceId: freshWorkspaceId, principalId: freshSessionId },
      (client) => recordUsage(client, [below], { dailyTokenBudgetTokens: 1000 }),
    );
    expect(r1.budgetWarnings).toBeUndefined();

    const r2 = await withWorkspace(
      pool,
      { workspaceId: freshWorkspaceId, principalId: freshSessionId },
      (client) => recordUsage(client, [crossing], { dailyTokenBudgetTokens: 1000 }),
    );
    expect(r2.budgetWarnings).toHaveLength(1);
    expect(r2.budgetWarnings?.[0]?.budget).toBe('workspace_daily_tokens');
    expect(r2.budgetWarnings?.[0]?.percent).toBeCloseTo(90, 5);

    const r3 = await withWorkspace(
      pool,
      { workspaceId: freshWorkspaceId, principalId: freshSessionId },
      (client) => recordUsage(client, [stillAbove], { dailyTokenBudgetTokens: 1000 }),
    );
    expect(r3.budgetWarnings).toBeUndefined();

    const warnings = await budgetWarningPayloads(freshWorkspaceId, freshSessionId);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      scope: 'workspace_daily',
      budget: 'workspace_daily_tokens',
    });
  });

  it('a cache re-read counts at one tenth against the daily token budget; the full amount is still stored (legacy 967 stage 2)', async () => {
    const freshWorkspaceId = await adminInsertWorkspace('llm-usage-counted-test-workspace');
    const freshOwnerId = await adminInsertPrincipal(freshWorkspaceId, 'owner');
    const freshSessionId = await insertSession(freshWorkspaceId, freshOwnerId);
    const scope = { workspaceId: freshWorkspaceId, principalId: freshSessionId };

    async function record(inputTokens: number, cacheReadTokens?: number) {
      const jti = await issueTestHandle(freshWorkspaceId, freshOwnerId, freshSessionId);
      return {
        workspaceId: freshWorkspaceId,
        sessionId: freshSessionId,
        jti,
        provider: 'example-provider',
        model: 'example-model',
        inputTokens,
        outputTokens: 0,
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        startedAt: new Date().toISOString(),
        status: 'completed',
      } satisfies LlmUsageRecord;
    }

    // 100 new + 6000 re-read counts 100 + 600 = 700 of 1000: no warning, though the full
    // amount (6100) is past the whole budget.
    const reread = await withWorkspace(pool, scope, async (client) =>
      recordUsage(client, [await record(100, 6000)], { dailyTokenBudgetTokens: 1000 }),
    );
    expect(reread.budgetWarnings).toBeUndefined();
    // +150 counts 850: the warning names 85%.
    const crossing = await withWorkspace(pool, scope, async (client) =>
      recordUsage(client, [await record(150)], { dailyTokenBudgetTokens: 1000 }),
    );
    expect(crossing.budgetWarnings).toHaveLength(1);
    expect(crossing.budgetWarnings?.[0]?.percent).toBeCloseTo(85, 5);

    const rows = await withWorkspace(pool, scope, async (client) => {
      const stored = await client.query<{ reread: string | null; counted: string }>(
        `select cache_read_tokens::text as reread, counted_tokens::text as counted from llm_usage
          where workspace_id = $1 order by input_tokens`,
        [freshWorkspaceId],
      );
      return stored.rows;
    });
    expect(rows).toEqual([
      { reread: '6000', counted: '700' },
      { reread: null, counted: '150' },
    ]);
    // The pre-call budget route reads the same counted sum.
    const totals = await withWorkspace(pool, scope, (client) => sumTodayTokensByWorkspace(client), {
      skipRoleSwitch: true,
    });
    expect(totals.find((row) => row.workspaceId === freshWorkspaceId)?.total).toBe(850);
  });

  // E4-1b (migrations/llm-usage/0006): a call the entry agent made for its memory, not in a Turn.
  describe('what a call was for (E4-1b)', () => {
    async function purposeWorkspace(name: string, kind = 'entry') {
      const id = await adminInsertWorkspace(name);
      const owner = await adminInsertPrincipal(id, 'owner');
      const session = await insertSession(id, owner, kind);
      const jti = await issueTestHandle(id, owner, session);
      const scope = { workspaceId: id, principalId: session };
      const record = (overrides: Partial<LlmUsageRecord> = {}): LlmUsageRecord =>
        baseRecord({
          workspaceId: id,
          sessionId: session,
          jti,
          requestId: randomUUID(),
          ...overrides,
        });
      const stored = () =>
        withWorkspace(pool, scope, async (client) => {
          const res = await client.query<{ purpose: string | null; turn_id: string | null }>(
            `select purpose, turn_id from llm_usage where workspace_id = $1
              order by purpose nulls last`,
            [id],
          );
          return res.rows;
        });
      return { id, scope, record, stored };
    }

    it('stores an entry agent’s memory call with its purpose and no Turn, whichever Turn is running', async () => {
      const ws = await purposeWorkspace('llm-usage-purpose-entry');
      const runningTurn = randomUUID();
      const asked: string[] = [];
      const memory = ws.record({ purpose: 'memory', startedAt: '2026-12-01T10:00:00.000Z' });
      const inTurn = ws.record({ startedAt: '2026-12-01T10:00:01.000Z' });
      const result = await withWorkspace(pool, ws.scope, (client) =>
        recordUsage(client, [memory, inTurn], {
          resolveTurnId: (_sessionId, startedAt) => {
            asked.push(startedAt);
            return runningTurn;
          },
        }),
      );
      expect(result).toEqual({ inserted: 2, rejected: 0 });
      expect(await ws.stored()).toEqual([
        { purpose: 'memory', turn_id: null },
        { purpose: null, turn_id: runningTurn },
      ]);
      expect(asked).toEqual([inTurn.startedAt]);
    });

    it.each(['worker_run', 'admin_agent', 'mcp_session', 'web', 'service'])(
      'ignores what a %s session’s call says it was for: no purpose stored, its Turn as before',
      async (kind) => {
        const ws = await purposeWorkspace(`llm-usage-purpose-${kind}`, kind);
        const turnId = randomUUID();
        await withWorkspace(pool, ws.scope, (client) =>
          recordUsage(client, [ws.record({ purpose: 'memory' })], { resolveTurnId: () => turnId }),
        );
        expect(await ws.stored()).toEqual([{ purpose: null, turn_id: turnId }]);
      },
    );

    it('counts a memory call toward both daily budgets, as any other call', async () => {
      const ws = await purposeWorkspace('llm-usage-purpose-budget');
      const { result, tokens, cost } = await withWorkspace(pool, ws.scope, async (client) => ({
        result: await recordUsage(
          client,
          [ws.record({ purpose: 'memory', inputTokens: 900, outputTokens: 0, costUsd: 9 })],
          { dailyTokenBudgetTokens: 1000, dailyCostBudgetUsd: 10 },
        ),
        // What llm-proxy refuses on (the internal budget route), not only what the warning reads.
        tokens: await sumTodayTokensByWorkspace(client),
        cost: await sumTodayCostUsdByWorkspace(client),
      }));
      expect(result.budgetWarnings).toEqual([
        { budget: 'workspace_daily_tokens', percent: expect.closeTo(90, 5) },
        { budget: 'workspace_daily_cost', percent: expect.closeTo(90, 5) },
      ]);
      expect(tokens).toEqual([{ workspaceId: ws.id, total: 900 }]);
      expect(cost).toEqual([{ workspaceId: ws.id, total: 9 }]);
    });

    it('the database takes no purpose on a Turn’s call, and none it does not know', async () => {
      const ws = await purposeWorkspace('llm-usage-purpose-check');
      await withWorkspace(pool, ws.scope, (client) =>
        recordUsage(client, [ws.record()], { resolveTurnId: () => randomUUID() }),
      );
      const set = (assignment: string) =>
        withWorkspace(
          pool,
          ws.scope,
          (client) =>
            client.query(`update llm_usage set ${assignment} where workspace_id = $1`, [ws.id]),
          { skipRoleSwitch: true },
        );
      await expect(set("purpose = 'memory'")).rejects.toThrow(/llm_usage_purpose/);
      await expect(set("purpose = 'billing', turn_id = null")).rejects.toThrow(/llm_usage_purpose/);
      await set("purpose = 'memory', turn_id = null");
      expect(await ws.stored()).toEqual([{ purpose: 'memory', turn_id: null }]);
    });
  });

  // M2: the daily cost quota warns at 80% the same way — once, on the batch that crosses it.
  describe('daily cost budget warning (M2)', () => {
    async function costWorkspace(name: string) {
      const id = await adminInsertWorkspace(name);
      const owner = await adminInsertPrincipal(id, 'owner');
      const session = await insertSession(id, owner);
      async function record(costUsd: number, tokens = 10) {
        const jti = await issueTestHandle(id, owner, session);
        return {
          workspaceId: id,
          sessionId: session,
          jti,
          requestId: randomUUID(),
          provider: 'example-provider',
          model: 'example-model',
          inputTokens: tokens,
          outputTokens: 0,
          costUsd,
          startedAt: new Date().toISOString(),
          status: 'completed',
        } satisfies LlmUsageRecord;
      }
      const send = (records: LlmUsageRecord[], options: RecordUsageOptions) =>
        withWorkspace(pool, { workspaceId: id, principalId: session }, (client) =>
          recordUsage(client, records, options),
        );
      return { id, session, record, send };
    }

    it('enqueues one BudgetWarning naming the cost budget on the batch that crosses 80% of it', async () => {
      const ws = await costWorkspace('llm-usage-cost-warning-workspace');
      // Budget $10; 80% = $8. $7.50 stays under; +$1 = $8.50 crosses; +$1 = $9.50 does not again.
      const r1 = await ws.send([await ws.record(7.5)], { dailyCostBudgetUsd: 10 });
      expect(r1.budgetWarnings).toBeUndefined();
      const r2 = await ws.send([await ws.record(1)], { dailyCostBudgetUsd: 10 });
      expect(r2.budgetWarnings).toEqual([
        { budget: 'workspace_daily_cost', percent: expect.closeTo(85, 5) },
      ]);
      const r3 = await ws.send([await ws.record(1)], { dailyCostBudgetUsd: 10 });
      expect(r3.budgetWarnings).toBeUndefined();

      const warnings = await budgetWarningPayloads(ws.id, ws.session);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        type: 'BudgetWarning',
        workspaceId: ws.id,
        scope: 'workspace_daily',
        budget: 'workspace_daily_cost',
      });
      expect(Number(warnings[0]?.percent)).toBeCloseTo(85, 5);
    });

    it('warns on reaching exactly 80%', async () => {
      const ws = await costWorkspace('llm-usage-cost-at-line-workspace');
      const result = await ws.send([await ws.record(8)], { dailyCostBudgetUsd: 10 });
      expect(result.budgetWarnings).toEqual([{ budget: 'workspace_daily_cost', percent: 80 }]);
    });

    it('caps the percent at 100 when one batch goes past the whole budget', async () => {
      const ws = await costWorkspace('llm-usage-cost-past-budget-workspace');
      const result = await ws.send([await ws.record(25)], { dailyCostBudgetUsd: 10 });
      expect(result.budgetWarnings).toEqual([{ budget: 'workspace_daily_cost', percent: 100 }]);
    });

    it('warns for each budget one batch crosses, tokens first', async () => {
      const ws = await costWorkspace('llm-usage-both-budgets-workspace');
      const result = await ws.send([await ws.record(9, 900)], {
        dailyCostBudgetUsd: 10,
        dailyTokenBudgetTokens: 1000,
      });
      expect(result.budgetWarnings?.map((warning) => warning.budget)).toEqual([
        'workspace_daily_tokens',
        'workspace_daily_cost',
      ]);
      const warnings = await budgetWarningPayloads(ws.id, ws.session);
      expect(warnings.map((warning) => warning.budget)).toEqual([
        'workspace_daily_tokens',
        'workspace_daily_cost',
      ]);
    });

    it('runs no cost check for an unlimited (null), absent or zero budget', async () => {
      for (const dailyCostBudgetUsd of [null, undefined, 0]) {
        const ws = await costWorkspace(`llm-usage-no-cost-check-${String(dailyCostBudgetUsd)}`);
        const result = await ws.send([await ws.record(50)], { dailyCostBudgetUsd });
        expect(result, String(dailyCostBudgetUsd)).toEqual({ inserted: 1, rejected: 0 });
        expect(await budgetWarningPayloads(ws.id, ws.session)).toEqual([]);
      }
    });

    it('does not warn again for a replayed batch that inserts nothing', async () => {
      const ws = await costWorkspace('llm-usage-cost-replay-workspace');
      const crossing = await ws.record(9);
      const first = await ws.send([crossing], { dailyCostBudgetUsd: 10 });
      expect(first.budgetWarnings).toHaveLength(1);
      const replay = await ws.send([crossing], { dailyCostBudgetUsd: 10 });
      expect(replay).toEqual({ inserted: 0, rejected: 0 });
      expect(await budgetWarningPayloads(ws.id, ws.session)).toHaveLength(1);
    });
  });

  async function budgetWarningPayloads(
    forWorkspaceId: string,
    principalId: string,
  ): Promise<Record<string, unknown>[]> {
    return withWorkspace(pool, { workspaceId: forWorkspaceId, principalId }, async (client) => {
      const res = await client.query<{ payload: Record<string, unknown> }>(
        "select payload from outbox where workspace_id = $1 and event_type = 'BudgetWarning' order by id",
        [forWorkspaceId],
      );
      return res.rows.map((row) => row.payload);
    });
  }
});
