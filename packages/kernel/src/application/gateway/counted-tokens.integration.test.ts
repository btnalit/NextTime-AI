import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CACHE_READ_PERMILLE, type HandleClaims } from '@nexttime/shared';
import Fastify from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import {
  entryScope,
  generateEphemeralHandleKeyPair,
  issueHandle,
} from '../../governance/capability/index.js';
import type { LlmUsageRecord } from '../../governance/llm-usage/index.js';
import { registerLlmUsageRoutes } from '../../interfaces/http/internal/llm-usage.js';
import { invokeWorker, readWorkerRunRow } from '../task/index.js';
import {
  type TaskRuntimeDeps,
  configureTaskRuntime,
  resetTaskRuntimeForTests,
} from '../task/runtime.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';

/**
 * Legacy 967 stage 2 (`docs/tool-result-and-budget-design-2026-11-27.md` §4.3; real Postgres,
 * auto-skip without DATABASE_URL): what a model call used and what it counts toward a budget are
 * two amounts. The usage record keeps both — the four counts as reported, and the counted amount
 * (a cache re-read at one tenth) worked out once when it is stored; the Task adds up both, and its
 * budget is judged on the counted one. Through the real `/internal/llm-usage` route, as llm-proxy
 * reports a Worker's calls.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly statuses = new Map<string, TaskSupervisorStatus>();
  readonly terminated: string[] = [];

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    const containerId = `container-${input.workerRunId}`;
    this.statuses.set(input.workerRunId, {
      workerRunId: input.workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId,
      ip: '198.51.100.12',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.12' };
  }

  async terminate(workerRunId: string): Promise<boolean> {
    this.terminated.push(workerRunId);
    const existing = this.statuses.get(workerRunId);
    if (!existing) return false;
    this.statuses.set(workerRunId, { ...existing, status: 'terminated', reason: 'requested' });
    return true;
  }

  async status(workerRunId: string): Promise<TaskSupervisorStatus | undefined> {
    return this.statuses.get(workerRunId);
  }
}

describe.runIf(DATABASE_URL !== undefined)(
  'counted tokens (legacy 967 stage 2) — integration (real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let workerDefinitionId: string;
    let app: Awaited<ReturnType<typeof Fastify>>;
    let runtime: TaskRuntimeDeps;

    async function inTx<T>(
      principalId: string,
      fn: (client: PoolClient) => Promise<T>,
    ): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId }, fn);
    }

    async function asAdmin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, {
        skipRoleSwitch: true,
      });
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await asAdmin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'counted-tokens-integration-test',
        ]);
        await client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
          [workspaceId, ownerId],
        );
      });
      const proposed = await inTx(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'You are a plain worker.' },
        }),
      );
      await inTx(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      workerDefinitionId = proposed.id;
      runtime = { pool, privateKey, supervisorClient: new FakeTaskSupervisorClient() };
      // The budget stop terminates the run's container after its transaction commits.
      configureTaskRuntime(runtime);
      app = Fastify();
      await registerLlmUsageRoutes(app, { pool });
    });

    afterAll(async () => {
      resetTaskRuntimeForTests();
      await app?.close();
      await pool.end();
    });

    /** A fresh entry session invokes the plain worker (wait: false); returns the WorkerRun's own
     *  minted claims, as `model-refusal.integration.test.ts` does. */
    async function spawnWorkerRun(): Promise<{
      taskId: string;
      workerRunId: string;
      claims: HandleClaims;
    }> {
      const entrySessionId = await inTx(ownerId, async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'entry', $2, 'active') returning id`,
          [workspaceId, ownerId],
        );
        return result.rows[0]?.id as string;
      });
      const entryIssued = await inTx(ownerId, (client) =>
        issueHandle(client, {
          sessionId: entrySessionId,
          scope: entryScope(),
          ttlSeconds: 3600,
          privateKey,
          basis: { kind: 'role', role: 'owner', credential: null },
        }),
      );
      const invoked = await invokeWorker(
        workspaceId,
        {
          principalId: ownerId,
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: entrySessionId,
            obo: ownerId,
            scope: entryIssued.scope,
            jti: entryIssued.jti,
            iat: Math.floor(entryIssued.issuedAt.getTime() / 1000),
            exp: Math.floor(entryIssued.expiresAt.getTime() / 1000),
          },
        },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        runtime,
      );
      const workerRun = await inTx(ownerId, (client) =>
        readWorkerRunRow(client, workspaceId, invoked.workerRunId),
      );
      if (!workerRun?.sessionId) throw new Error('spawned WorkerRun has no session');
      const handle = await asAdmin(async (client) => {
        const result = await client.query<{
          jti: string;
          on_behalf_of: string;
          scope: HandleClaims['scope'];
          expires_at: Date;
        }>(
          'select jti, on_behalf_of, scope, expires_at from capability_handles where workspace_id = $1 and session_id = $2',
          [workspaceId, workerRun.sessionId],
        );
        return result.rows[0];
      });
      if (!handle) throw new Error('no Handle for the WorkerRun session');
      return {
        taskId: invoked.taskId,
        workerRunId: invoked.workerRunId,
        claims: {
          ws: workspaceId,
          sid: workerRun.sessionId,
          obo: handle.on_behalf_of,
          scope: handle.scope,
          jti: handle.jti,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(new Date(handle.expires_at).getTime() / 1000),
        },
      };
    }

    let clock = Date.now();
    /** One answered call of the WorkerRun's session, as llm-proxy sends it. */
    function usage(claims: HandleClaims, counts: Partial<LlmUsageRecord>): LlmUsageRecord {
      clock += 1000;
      return {
        workspaceId,
        sessionId: claims.sid,
        jti: claims.jti,
        provider: 'example-provider',
        model: 'example-model',
        inputTokens: 0,
        outputTokens: 0,
        startedAt: new Date(clock).toISOString(),
        finishedAt: new Date(clock + 5).toISOString(),
        status: 'completed',
        requestId: randomUUID(),
        ...counts,
      };
    }

    async function ingest(records: LlmUsageRecord[]): Promise<void> {
      const res = await app.inject({
        method: 'POST',
        url: '/internal/llm-usage',
        payload: records,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().result.groups).toEqual([
        { workspaceId, outcome: 'recorded', inserted: records.length, rejected: 0 },
      ]);
    }

    async function readTask(taskId: string) {
      return asAdmin(async (client) => {
        const result = await client.query<{
          status: string;
          failure_reason: string | null;
          tokens_used: string;
          tokens_counted: string;
          budget_warned_at: Date | null;
        }>(
          `select status, failure_reason, tokens_used, tokens_counted, budget_warned_at
             from tasks where workspace_id = $1 and id = $2`,
          [workspaceId, taskId],
        );
        const row = result.rows[0];
        if (!row) throw new Error(`no task ${taskId}`);
        return {
          status: row.status,
          failureReason: row.failure_reason,
          used: Number(row.tokens_used),
          counted: Number(row.tokens_counted),
          warned: row.budget_warned_at !== null,
        };
      });
    }

    async function taskWarnings(taskId: string): Promise<Record<string, unknown>[]> {
      return asAdmin(async (client) => {
        const result = await client.query<{ payload: Record<string, unknown> }>(
          `select payload from outbox
            where workspace_id = $1 and event_type = 'BudgetWarning' and payload ->> 'taskId' = $2`,
          [workspaceId, taskId],
        );
        return result.rows.map((row) => row.payload);
      });
    }

    it("stores each record's counted amount with it, and adds both amounts to the Task", async () => {
      const { taskId, claims } = await spawnWorkerRun();
      await ingest([
        usage(claims, {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 1000,
          cacheWriteTokens: 30,
        }),
        // 30 re-read tokens count 3 (not 4: worked out on whole numbers).
        usage(claims, { inputTokens: 5, outputTokens: 1, cacheReadTokens: 30 }),
        usage(claims, { inputTokens: 7, outputTokens: 2 }),
      ]);
      const stored = await asAdmin(async (client) =>
        client.query<{ input_tokens: string; counted_tokens: string }>(
          `select input_tokens::text, counted_tokens::text from llm_usage
            where workspace_id = $1 and session_id = $2 order by started_at`,
          [workspaceId, claims.sid],
        ),
      );
      expect(stored.rows).toEqual([
        { input_tokens: '100', counted_tokens: '250' },
        { input_tokens: '5', counted_tokens: '9' },
        { input_tokens: '7', counted_tokens: '9' },
      ]);
      expect(await readTask(taskId)).toMatchObject({ used: 1150 + 36 + 9, counted: 250 + 9 + 9 });
    });

    it('judges the Task budget on what its calls counted: re-reads past the budget neither warn nor stop it', async () => {
      const { taskId, workerRunId, claims } = await spawnWorkerRun();
      await asAdmin((client) =>
        client.query('update tasks set token_budget = 1000 where workspace_id = $1 and id = $2', [
          workspaceId,
          taskId,
        ]),
      );
      // Used 6100, counted 700: the whole budget six times over in full, 70% of it counted.
      await ingest([usage(claims, { inputTokens: 100, cacheReadTokens: 6000 })]);
      expect(await readTask(taskId)).toEqual({
        status: 'running',
        failureReason: null,
        used: 6100,
        counted: 700,
        warned: false,
      });
      expect(await taskWarnings(taskId)).toEqual([]);

      // 850 counted: the 80% warning, once, at the counted share.
      await ingest([usage(claims, { inputTokens: 150 })]);
      expect(await readTask(taskId)).toMatchObject({
        status: 'running',
        counted: 850,
        warned: true,
      });
      expect(await taskWarnings(taskId)).toEqual([
        expect.objectContaining({ scope: 'task', taskId, percent: 85 }),
      ]);

      // 1050 counted: the budget is spent.
      await ingest([usage(claims, { inputTokens: 190, cacheReadTokens: 100 })]);
      expect(await readTask(taskId)).toEqual({
        status: 'failed',
        failureReason: 'budget_exhausted',
        used: 6540,
        counted: 1050,
        warned: true,
      });
      const run = await asAdmin((client) =>
        client.query<{ status: string }>(
          'select status from worker_runs where workspace_id = $1 and id = $2',
          [workspaceId, workerRunId],
        ),
      );
      expect(run.rows[0]?.status).toBe('terminated');
    });

    it('get_task gives the Worker what its Task counted and the weight the kernel counts re-reads at', async () => {
      const { taskId, claims } = await spawnWorkerRun();
      await ingest([usage(claims, { inputTokens: 40, outputTokens: 2, cacheReadTokens: 2000 })]);
      const task = (await dispatchCapability({ pool }, { channel: 'handle', claims }, 'get_task', {
        taskId,
      })) as Record<string, unknown>;
      expect(task).toMatchObject({
        tokensUsed: 2042,
        tokensCounted: 242,
        cacheReadPermille: CACHE_READ_PERMILLE,
      });
    });

    it('the tables hold the rule: a writer that predates the counted amount counts in full; none counts below its new tokens or above what it used', async () => {
      const { taskId, claims } = await spawnWorkerRun();
      const insert = (counted: number | null) =>
        asAdmin(async (client) => {
          clock += 1000;
          const params: unknown[] = [workspaceId, claims.sid, claims.jti, new Date(clock)];
          // Without the column at all: a writer that predates it.
          const sql =
            counted === null
              ? `insert into llm_usage (workspace_id, session_id, jti, provider, model, input_tokens,
                   output_tokens, cache_read_tokens, cache_write_tokens, started_at, status)
                 values ($1, $2, $3, 'p', 'm', 10, 5, 400, 3, $4, 'completed')
                 returning counted_tokens::text`
              : `insert into llm_usage (workspace_id, session_id, jti, provider, model, input_tokens,
                   output_tokens, cache_read_tokens, cache_write_tokens, started_at, status,
                   counted_tokens)
                 values ($1, $2, $3, 'p', 'm', 10, 5, 400, 3, $4, 'completed', $5)
                 returning counted_tokens::text`;
          if (counted !== null) params.push(counted);
          await client.query('savepoint probe');
          try {
            const result = await client.query<{ counted_tokens: string }>(sql, params);
            return result.rows[0]?.counted_tokens;
          } catch (err) {
            await client.query('rollback to savepoint probe');
            return (err as { constraint?: string }).constraint ?? String(err);
          }
        });
      // A writer that predates the column (the previous release's kernel, during a rollback).
      expect(await insert(null)).toBe('418');
      expect(await insert(58)).toBe('58');
      expect(await insert(18)).toBe('18');
      expect(await insert(418)).toBe('418');
      expect(await insert(17)).toBe('llm_usage_counted_tokens');
      expect(await insert(419)).toBe('llm_usage_counted_tokens');

      const setTask = (used: number, counted: number) =>
        asAdmin(async (client) => {
          await client.query('savepoint probe');
          try {
            await client.query(
              'update tasks set tokens_used = $3, tokens_counted = $4 where workspace_id = $1 and id = $2',
              [workspaceId, taskId, used, counted],
            );
            return 'updated';
          } catch (err) {
            await client.query('rollback to savepoint probe');
            return (err as { constraint?: string }).constraint ?? String(err);
          }
        });
      expect(await setTask(500, 500)).toBe('updated');
      expect(await setTask(500, 0)).toBe('updated');
      expect(await setTask(500, 501)).toBe('tasks_tokens_counted');
      expect(await setTask(500, -1)).toBe('tasks_tokens_counted');

      // A writer that moves only tokens_used (the previous release's kernel, during a rollback)
      // counts the change in full; one that sets tokens_used lower never leaves the count above it.
      const moveUsed = (sql: string) =>
        asAdmin(async (client) => {
          await client.query(sql, [workspaceId, taskId]);
          const row = await client.query<{ used: string; counted: string }>(
            `select tokens_used::text as used, tokens_counted::text as counted from tasks
              where workspace_id = $1 and id = $2`,
            [workspaceId, taskId],
          );
          return row.rows[0];
        });
      expect(
        await moveUsed(
          'update tasks set tokens_used = tokens_used + 40 where workspace_id = $1 and id = $2',
        ),
      ).toEqual({ used: '540', counted: '40' });
      expect(
        await moveUsed('update tasks set tokens_used = 10 where workspace_id = $1 and id = $2'),
      ).toEqual({ used: '10', counted: '0' });
    });
  },
);
