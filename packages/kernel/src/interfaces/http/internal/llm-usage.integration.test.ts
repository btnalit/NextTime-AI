import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LLM_USAGE_TOKENS_MAX } from '@nexttime/shared';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../../adapters/db/pool.js';
import { endTurn, newChat } from '../../../application/chat/index.js';
import {
  generateEphemeralHandleKeyPair,
  issueHandle,
} from '../../../governance/capability/index.js';
import type { LlmUsageRecord } from '../../../governance/llm-usage/index.js';
import { startActivity } from '../../../substrate/epistemic/index.js';
import { registerLlmUsageRoutes } from './llm-usage.js';

/**
 * Integration test (real Postgres; auto-skip without DATABASE_URL) for the actual fix in this
 * task (docs/development-tasks.md S1.7 补注, 2026-09 — `llm_usage.turn_id` was always NULL):
 * drives `POST /internal/llm-usage` through the real route with a real `recordUsage` (no
 * `deps.recordUsage` override, unlike `llm-usage.test.ts`'s route-shape-only tests), for a session
 * whose principal has a currently `running` `agent_turn` Activity, and asserts the inserted
 * `llm_usage` row's `turn_id` equals that Turn's id — the S1.7 acceptance line this task closes
 * ("`llm_usage` 记 provider / model / tokens / turn_id").
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

describe.runIf(DATABASE_URL !== undefined)(
  'POST /internal/llm-usage (integration, real Postgres) — turn_id attribution',
  () => {
    let pool: Pool;
    let app: FastifyInstance | undefined;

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

    async function adminInsertPrincipal(workspaceId: string): Promise<string> {
      const id = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: id },
        async (client) => {
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'member', 'p')",
            [workspaceId, id],
          );
        },
        { skipRoleSwitch: true },
      );
      return id;
    }

    async function insertSession(workspaceId: string, principalId: string): Promise<string> {
      return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
        const id = randomUUID();
        await client.query(
          `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, 'entry', $4, 'ready')`,
          [workspaceId, id, principalId, principalId],
        );
        return id;
      });
    }

    async function issueTestHandle(
      workspaceId: string,
      principalId: string,
      sessionId: string,
    ): Promise<string> {
      const { privateKey } = await generateEphemeralHandleKeyPair();
      return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
        const issued = await issueHandle(client, {
          sessionId,
          scope: { capabilities: [], resources: {} },
          ttlSeconds: 3600,
          privateKey,
          basis: { kind: 'role', role: 'member', credential: null },
        });
        return issued.jti;
      });
    }

    async function startRunningTurn(workspaceId: string, principalId: string): Promise<string> {
      return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
        const chat = await newChat(client, workspaceId, principalId, {});
        const turn = await startActivity(client, workspaceId, {
          kind: 'agent_turn',
          chatId: chat.id,
          principalId,
        });
        return turn.id;
      });
    }

    async function readTurnId(
      workspaceId: string,
      principalId: string,
      jti: string,
    ): Promise<string | null | undefined> {
      return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
        const res = await client.query<{ turn_id: string | null }>(
          'select turn_id from llm_usage where workspace_id = $1 and jti = $2',
          [workspaceId, jti],
        );
        return res.rows[0]?.turn_id;
      });
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
    });

    afterAll(async () => {
      await pool.end();
    });

    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    it('attributes a usage report to its session principal running Turn', async () => {
      const workspaceId = await adminInsertWorkspace('llm-usage-route-turn-attribution-test');
      const principalId = await adminInsertPrincipal(workspaceId);
      const sessionId = await insertSession(workspaceId, principalId);
      const jti = await issueTestHandle(workspaceId, principalId, sessionId);
      const turnId = await startRunningTurn(workspaceId, principalId);

      app = Fastify();
      await registerLlmUsageRoutes(app, { pool });

      const record: LlmUsageRecord = {
        workspaceId,
        sessionId,
        jti,
        provider: 'example-provider',
        model: 'example-model',
        inputTokens: 100,
        outputTokens: 50,
        startedAt: new Date().toISOString(),
        status: 'completed',
      };

      const res = await app.inject({
        method: 'POST',
        url: '/internal/llm-usage',
        payload: [record],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        ok: true,
        result: {
          inserted: 1,
          groups: [{ workspaceId, outcome: 'recorded', inserted: 1, rejected: 0 }],
        },
      });

      const turnIdColumn = await readTurnId(workspaceId, principalId, jti);
      expect(turnIdColumn).toBe(turnId);
    });

    // Legacy 1180: a queued Turn starts within a second of the end of the one before it, and
    // llm-proxy reports in batches, so the last calls of one conversation arrive during the next.
    it('credits a call to the Turn it was made in when its report arrives during the next one, and the next one’s refusals are still told', async () => {
      const workspaceId = await adminInsertWorkspace('llm-usage-route-back-to-back-turns-test');
      const principalId = await adminInsertPrincipal(workspaceId);
      const sessionId = await insertSession(workspaceId, principalId);
      const jti = await issueTestHandle(workspaceId, principalId, sessionId);
      app = Fastify();
      await registerLlmUsageRoutes(app, { pool });
      const end = (turnId: string) =>
        withWorkspace(pool, { workspaceId, principalId }, (client) =>
          endTurn(client, workspaceId, turnId, 'completed'),
        );
      const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
      const base = {
        workspaceId,
        sessionId,
        jti,
        provider: 'example-provider',
        model: 'example-model',
      };
      const report = async (...records: LlmUsageRecord[]) => {
        const res = await app?.inject({
          method: 'POST',
          url: '/internal/llm-usage',
          payload: records,
        });
        expect(res?.json()).toMatchObject({ ok: true, result: { inserted: records.length } });
      };

      const first = await startRunningTurn(workspaceId, principalId);
      await pause();
      const answeredAt = new Date().toISOString();
      await pause();
      await end(first);
      const second = await startRunningTurn(workspaceId, principalId);
      await pause();
      // The second Turn's only call is refused: the first one's spent the budget.
      await report({
        ...base,
        requestId: randomUUID(),
        inputTokens: 0,
        outputTokens: 0,
        startedAt: new Date().toISOString(),
        status: 'refused',
        refusalScope: 'workspace_daily_cost',
      });
      await report({
        ...base,
        requestId: randomUUID(),
        inputTokens: 100,
        outputTokens: 50,
        startedAt: answeredAt,
        status: 'completed',
      });

      const credited = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        client.query<{ turn_id: string; status: string }>(
          'select turn_id, status from llm_usage where workspace_id = $1 order by status',
          [workspaceId],
        ),
      );
      expect(credited.rows).toEqual([
        { turn_id: first, status: 'completed' },
        { turn_id: second, status: 'refused' },
      ]);
      // Credited to the second, the answered call would read as its own: `completed`, no reply, and
      // no reason in the Chat.
      expect(await end(second)).toMatchObject({ status: 'failed' });
    });

    // E4-1b: the entry agent's memory learns in the background, often while a Turn runs.
    it('credits the memory’s calls to no Turn, and neither its answers nor its refusals say how a Turn went', async () => {
      const workspaceId = await adminInsertWorkspace('llm-usage-route-memory-test');
      const principalId = await adminInsertPrincipal(workspaceId);
      const sessionId = await insertSession(workspaceId, principalId);
      const jti = await issueTestHandle(workspaceId, principalId, sessionId);
      app = Fastify();
      await registerLlmUsageRoutes(app, { pool });
      const report = async (overrides: Partial<LlmUsageRecord>) => {
        const res = await app?.inject({
          method: 'POST',
          url: '/internal/llm-usage',
          payload: [
            {
              workspaceId,
              sessionId,
              jti,
              requestId: randomUUID(),
              provider: 'example-provider',
              model: 'example-model',
              inputTokens: 100,
              outputTokens: 50,
              startedAt: new Date().toISOString(),
              status: 'completed',
              ...overrides,
            } satisfies LlmUsageRecord,
          ],
        });
        expect(res?.json()).toMatchObject({ ok: true, result: { inserted: 1 } });
      };
      const refused = {
        status: 'refused',
        refusalScope: 'workspace_daily_cost',
        inputTokens: 0,
        outputTokens: 0,
      } as const;
      const end = (turnId: string) =>
        withWorkspace(pool, { workspaceId, principalId }, (client) =>
          endTurn(client, workspaceId, turnId, 'completed'),
        );
      const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

      // The Turn's only call is refused; the memory's, begun before the budget ran out, answers.
      const first = await startRunningTurn(workspaceId, principalId);
      await pause();
      await report(refused);
      await report({ purpose: 'memory' });
      expect(await end(first)).toMatchObject({ status: 'failed' });

      // The memory's calls are refused; the Turn made none of its own.
      const second = await startRunningTurn(workspaceId, principalId);
      await pause();
      await report({ ...refused, purpose: 'memory' });
      expect(await end(second)).toMatchObject({ status: 'completed' });

      const rows = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        client.query<{ turn_id: string | null; status: string; purpose: string | null }>(
          `select turn_id, status, purpose from llm_usage where workspace_id = $1
            order by started_at, purpose nulls first`,
          [workspaceId],
        ),
      );
      expect(rows.rows).toEqual([
        { turn_id: first, status: 'refused', purpose: null },
        { turn_id: null, status: 'completed', purpose: 'memory' },
        { turn_id: null, status: 'refused', purpose: 'memory' },
      ]);
    });

    // R-68 (L1-11): usage still queued in llm-proxy for a workspace that has since been purged
    // used to fail the whole POST with a foreign-key error (23503) — forever, for every workspace
    // in the batch. Now that group is acknowledged as rejected and the others are recorded.
    it('acknowledges usage for a purged workspace as rejected and records the rest of the batch', async () => {
      const workspaceId = await adminInsertWorkspace('llm-usage-route-r68-live');
      const principalId = await adminInsertPrincipal(workspaceId);
      const sessionId = await insertSession(workspaceId, principalId);
      const jti = await issueTestHandle(workspaceId, principalId, sessionId);
      // Nothing of this workspace exists any more: no workspace row, session or Handle.
      const purgedWorkspaceId = randomUUID();

      app = Fastify();
      await registerLlmUsageRoutes(app, { pool });

      const usage = (overrides: Partial<LlmUsageRecord>): LlmUsageRecord => ({
        workspaceId,
        sessionId,
        jti,
        provider: 'example-provider',
        model: 'example-model',
        inputTokens: 10,
        outputTokens: 5,
        startedAt: new Date().toISOString(),
        status: 'completed',
        requestId: randomUUID(),
        ...overrides,
      });
      const res = await app.inject({
        method: 'POST',
        url: '/internal/llm-usage',
        payload: [
          usage({ workspaceId: purgedWorkspaceId, sessionId: randomUUID(), jti: randomUUID() }),
          usage({}),
        ],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        ok: true,
        result: {
          inserted: 1,
          groups: [
            { workspaceId: purgedWorkspaceId, outcome: 'recorded', inserted: 0, rejected: 1 },
            { workspaceId, outcome: 'recorded', inserted: 1, rejected: 0 },
          ],
        },
      });
      expect(await readTurnId(workspaceId, principalId, jti)).toBeNull();
    });

    // Legacy 829: a record that passes the schema always fits its columns — the largest token
    // count and cost it allows are stored as sent — and one that fails it is dropped alone
    // (year 0000 included: zod's datetime accepts it, Postgres does not).
    it('records the valid records of a batch at the largest counts and cost the schema allows, and drops the invalid ones', async () => {
      const workspaceId = await adminInsertWorkspace('llm-usage-route-829');
      const principalId = await adminInsertPrincipal(workspaceId);
      const sessionId = await insertSession(workspaceId, principalId);
      const jti = await issueTestHandle(workspaceId, principalId, sessionId);

      app = Fastify();
      await registerLlmUsageRoutes(app, { pool });

      const usage = (overrides: Record<string, unknown>): Record<string, unknown> => ({
        workspaceId,
        sessionId,
        jti,
        provider: 'example-provider',
        model: 'example-model',
        inputTokens: 10,
        outputTokens: 5,
        startedAt: new Date().toISOString(),
        status: 'completed',
        requestId: randomUUID(),
        ...overrides,
      });
      const largest = usage({
        inputTokens: LLM_USAGE_TOKENS_MAX,
        outputTokens: LLM_USAGE_TOKENS_MAX,
        cacheReadTokens: LLM_USAGE_TOKENS_MAX,
        cacheWriteTokens: LLM_USAGE_TOKENS_MAX,
        costUsd: 999_999_999_999.9998,
      });
      const res = await app.inject({
        method: 'POST',
        url: '/internal/llm-usage',
        payload: [
          usage({ inputTokens: -1 }),
          largest,
          usage({ costUsd: 1e12 }),
          usage({ outputTokens: LLM_USAGE_TOKENS_MAX + 1 }),
          usage({ cacheWriteTokens: Number.MAX_SAFE_INTEGER }),
          usage({ startedAt: '0000-01-01T00:00:00Z' }),
        ],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        ok: true,
        result: {
          inserted: 1,
          groups: [{ workspaceId, outcome: 'recorded', inserted: 1, rejected: 0 }],
          invalid: 5,
        },
      });
      const rows = await withWorkspace(pool, { workspaceId, principalId }, async (client) => {
        const result = await client.query<Record<string, string>>(
          `select request_id::text, input_tokens::text, output_tokens::text,
                  cache_read_tokens::text, cache_write_tokens::text, cost_usd::text
             from llm_usage where workspace_id = $1`,
          [workspaceId],
        );
        return result.rows;
      });
      expect(rows).toEqual([
        {
          request_id: largest.requestId,
          input_tokens: '1000000000000',
          output_tokens: '1000000000000',
          cache_read_tokens: '1000000000000',
          cache_write_tokens: '1000000000000',
          cost_usd: '999999999999.999800',
        },
      ]);
    });

    it('records turn_id = null (never rejects) when the session has no running or recent Turn', async () => {
      const workspaceId = await adminInsertWorkspace('llm-usage-route-no-turn-test');
      const principalId = await adminInsertPrincipal(workspaceId);
      const sessionId = await insertSession(workspaceId, principalId);
      const jti = await issueTestHandle(workspaceId, principalId, sessionId);

      app = Fastify();
      await registerLlmUsageRoutes(app, { pool });

      const record: LlmUsageRecord = {
        workspaceId,
        sessionId,
        jti,
        provider: 'example-provider',
        model: 'example-model',
        inputTokens: 10,
        outputTokens: 5,
        startedAt: new Date().toISOString(),
        status: 'completed',
      };

      const res = await app.inject({
        method: 'POST',
        url: '/internal/llm-usage',
        payload: [record],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        ok: true,
        result: {
          inserted: 1,
          groups: [{ workspaceId, outcome: 'recorded', inserted: 1, rejected: 0 }],
        },
      });

      const turnIdColumn = await readTurnId(workspaceId, principalId, jti);
      expect(turnIdColumn).toBeNull();
    });

    // M2: the route resolves the workspace's daily cost quota (compiled-in default included) and
    // `recordUsage` warns at 80% of it — never for a workspace whose quota is unlimited.
    it('warns at 80% of the daily cost quota the workspace resolves, default included', async () => {
      app = Fastify();
      await registerLlmUsageRoutes(app, { pool });

      async function report(costUsd: number, unlimited: boolean) {
        const workspaceId = await adminInsertWorkspace(
          `llm-usage-route-cost-warning-${unlimited ? 'unlimited' : 'default'}`,
        );
        const principalId = await adminInsertPrincipal(workspaceId);
        if (unlimited) {
          await withWorkspace(
            pool,
            { workspaceId, principalId },
            (client) =>
              client.query(
                `insert into quotas (workspace_id, key, value, updated_by) values ($1, 'task.daily_cost_budget_usd', 'null'::jsonb, $2)`,
                [workspaceId, principalId],
              ),
            { skipRoleSwitch: true },
          );
        }
        const sessionId = await insertSession(workspaceId, principalId);
        const jti = await issueTestHandle(workspaceId, principalId, sessionId);
        const record: LlmUsageRecord = {
          workspaceId,
          sessionId,
          jti,
          requestId: randomUUID(),
          provider: 'example-provider',
          model: 'example-model',
          inputTokens: 10,
          outputTokens: 5,
          costUsd,
          startedAt: new Date().toISOString(),
          status: 'completed',
        };
        const res = await app?.inject({
          method: 'POST',
          url: '/internal/llm-usage',
          payload: [record],
        });
        expect(res?.statusCode).toBe(200);
        return withWorkspace(
          pool,
          { workspaceId, principalId },
          async (client) =>
            (
              await client.query<{ payload: Record<string, unknown> }>(
                "select payload from outbox where workspace_id = $1 and event_type = 'BudgetWarning'",
                [workspaceId],
              )
            ).rows.map((row) => row.payload),
          { skipRoleSwitch: true },
        );
      }

      // $9 of the default $10.
      expect(await report(9, false)).toEqual([
        expect.objectContaining({
          scope: 'workspace_daily',
          budget: 'workspace_daily_cost',
          percent: 90,
        }),
      ]);
      expect(await report(9, true)).toEqual([]);
    });
  },
);
