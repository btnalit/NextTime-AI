import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUDGET_HINT_CALLS, type HandleClaims } from '@nexttime/shared';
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
import {
  HANDOFF_JUDGMENT_DELAY_MS,
  NEAR_LINE_RECENT_MULTIPLE,
  NEAR_LINE_SHARE_PERMILLE,
  type TaskHandoffEventSource,
  invokeWorker,
  judgeTaskHandoff,
  readTaskHandoff,
  readWorkerRunRow,
  recordTaskHandoff,
  registerTaskHandoffConsumer,
} from '../task/index.js';
import {
  type TaskRuntimeDeps,
  configureTaskRuntime,
  resetTaskRuntimeForTests,
} from '../task/runtime.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';

/**
 * Legacy 967 stage 3, W3-1 (`docs/tool-result-and-budget-design-2026-11-27.md` §4.6 「到线由内核判」;
 * real Postgres, auto-skip without DATABASE_URL): a Worker's report that lists unfinished items is
 * recorded pending with the Task's completion, and judged once, after its delay, from the kernel's
 * own counts: the Task's budget and counted amount, and the reporting run's latest calls. Usage
 * reaches the kernel through the real `/internal/llm-usage` route, as llm-proxy reports it, and the
 * report through `report_task_result`, as the Worker's Handle calls it.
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
  'task handoff judgment (legacy 967 stage 3, W3-1) — integration (real Postgres)',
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
          'task-handoff-integration-test',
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

    async function setBudget(taskId: string, tokenBudget: number | null): Promise<void> {
      await asAdmin((client) =>
        client.query('update tasks set token_budget = $3 where workspace_id = $1 and id = $2', [
          workspaceId,
          taskId,
          tokenBudget,
        ]),
      );
    }

    async function report(
      claims: HandleClaims,
      taskId: string,
      unfinished?: readonly string[],
    ): Promise<void> {
      await dispatchCapability({ pool }, { channel: 'handle', claims }, 'report_task_result', {
        summary: 'What I found so far.',
        ...(unfinished !== undefined ? { unfinished } : {}),
      });
      const task = await asAdmin((client) =>
        client.query<{ status: string; result: Record<string, unknown> }>(
          'select status, result from tasks where workspace_id = $1 and id = $2',
          [workspaceId, taskId],
        ),
      );
      expect(task.rows[0]?.status).toBe('completed');
    }

    async function handoffEvents(taskId: string) {
      return asAdmin(async (client) => {
        const result = await client.query<{
          payload: Record<string, unknown>;
          wait_ms: number | null;
        }>(
          `select payload,
                  (extract(epoch from (next_attempt_at - created_at)) * 1000)::float8 as wait_ms
             from outbox
            where workspace_id = $1 and event_type = 'TaskHandoffReported'
              and payload ->> 'taskId' = $2`,
          [workspaceId, taskId],
        );
        return result.rows;
      });
    }

    function readHandoff(taskId: string) {
      return inTx(ownerId, (client) => readTaskHandoff(client, workspaceId, taskId));
    }

    function judge(taskId: string) {
      return inTx(taskId, (client) => judgeTaskHandoff(client, workspaceId, taskId));
    }

    it('records a reported handoff pending, with an event held back for the judgment’s delay', async () => {
      const { taskId, claims } = await spawnWorkerRun();
      await setBudget(taskId, 100_000);
      await ingest([usage(claims, { inputTokens: 10_000 })]);
      // A made-up credential in one item: the list is a free-text field of the report.
      await report(claims, taskId, [
        'Check the second host',
        'Log in again with password=not-a-real-one-7f3a',
        'Write the summary table',
      ]);

      expect(await readHandoff(taskId)).toMatchObject({ state: 'pending' });
      const events = await handoffEvents(taskId);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toEqual({ type: 'TaskHandoffReported', workspaceId, taskId });
      // `next_attempt_at` is the insert's `now()` plus the delay, `created_at` the same `now()`.
      expect(events[0]?.wait_ms).toBe(HANDOFF_JUDGMENT_DELAY_MS);
      // The list is kept with the result, scrubbed as the report's other free text is
      // (`worker-result-handler.ts`'s `scrubReport`) before it is written.
      const stored = await asAdmin((client) =>
        client.query<{ result: Record<string, unknown> }>(
          'select result from tasks where workspace_id = $1 and id = $2',
          [workspaceId, taskId],
        ),
      );
      expect(stored.rows[0]?.result.unfinished).toEqual([
        'Check the second host',
        'Log in again with password=[redacted]',
        'Write the summary table',
      ]);
    });

    it('judges a report made after the extension’s notice near the line, counting the usage that arrived after it', async () => {
      const { taskId, workerRunId, claims } = await spawnWorkerRun();
      await setBudget(taskId, 100_000);
      // 54,000 counted, 46,000 left: not yet less than three times the last call (42,000).
      await ingest([
        usage(claims, { inputTokens: 20_000 }),
        usage(claims, { inputTokens: 20_000 }),
        usage(claims, { inputTokens: 14_000 }),
      ]);
      // 69,000 counted, 31,000 left: less than three times 15,000, so the next call carries the
      // notice, and the Worker reports in it.
      await ingest([usage(claims, { inputTokens: 15_000 })]);
      expect(31_000).toBeLessThan(BUDGET_HINT_CALLS * 15_000);
      await report(claims, taskId, ['Read the remaining logs']);
      // The reporting call's own usage reaches the kernel in a later batch, after the report: the
      // Task has ended, and the usage still adds to it.
      await ingest([usage(claims, { inputTokens: 1_000 })]);

      const judgment = await judge(taskId);
      expect(judgment).toMatchObject({
        taskId,
        workerRunId,
        tokenBudget: 100_000,
        tokensCounted: 70_000,
        // Latest first: the late record is the reporting call, which started last.
        recentCounted: [1_000, 15_000, 14_000],
        shareThresholdPermille: NEAR_LINE_SHARE_PERMILLE,
        recentMultiple: NEAR_LINE_RECENT_MULTIPLE,
        // 30,000 left is not less than 30%; it is less than six times 15,000.
        nearLine: true,
        reason: 'recent_calls',
      });
      expect(await readHandoff(taskId)).toEqual({ state: 'judged', judgment });
    });

    it('judges a report made with most of the budget left not near, and a Task without a budget never near', async () => {
      const early = await spawnWorkerRun();
      await setBudget(early.taskId, 1_000_000);
      await ingest([
        usage(early.claims, { inputTokens: 8_000 }),
        usage(early.claims, { inputTokens: 9_000 }),
      ]);
      await report(early.claims, early.taskId, ['Everything else']);
      expect(await judge(early.taskId)).toMatchObject({
        tokensCounted: 17_000,
        recentCounted: [9_000, 8_000],
        nearLine: false,
        reason: 'not_near',
      });

      const unbudgeted = await spawnWorkerRun();
      await setBudget(unbudgeted.taskId, null);
      await ingest([usage(unbudgeted.claims, { inputTokens: 5_000 })]);
      await report(unbudgeted.claims, unbudgeted.taskId, ['Everything else']);
      expect(await judge(unbudgeted.taskId)).toMatchObject({
        tokenBudget: null,
        tokensCounted: 5_000,
        nearLine: false,
        reason: 'no_budget',
      });
    });

    it('reads what the kernel counted, not what the calls used: a re-read of the cache counts at its weight', async () => {
      const { taskId, claims } = await spawnWorkerRun();
      await setBudget(taskId, 1_000_000);
      // Each call: 5,000 new input and 400,000 read back from the cache, counted at the
      // workspace's default re-read weight (10%): 45,000 counted, 405,000 used.
      await ingest([
        usage(claims, { inputTokens: 5_000, cacheReadTokens: 400_000 }),
        usage(claims, { inputTokens: 5_000, cacheReadTokens: 400_000 }),
      ]);
      await report(claims, taskId, ['The rest']);
      const used = await asAdmin((client) =>
        client.query<{ tokens_used: string }>(
          'select tokens_used from tasks where workspace_id = $1 and id = $2',
          [workspaceId, taskId],
        ),
      );
      // On what was used, 190,000 would be left: less than 30%, near the line.
      expect(Number(used.rows[0]?.tokens_used)).toBe(810_000);
      expect(await judge(taskId)).toMatchObject({
        tokenBudget: 1_000_000,
        tokensCounted: 90_000,
        recentCounted: [45_000, 45_000],
        nearLine: false,
        reason: 'not_near',
      });
    });

    it('judges on the budget left with the Task after what it lent a child still running: the line its usage stops at', async () => {
      const { taskId, workerRunId, claims } = await spawnWorkerRun();
      await setBudget(taskId, 100_000);
      // 50,000 counted in small calls: none of them large enough for the second condition.
      await ingest(Array.from({ length: 25 }, () => usage(claims, { inputTokens: 2_000 })));
      // The Worker starts a child, which borrows half of what it has not spent (child-budget.ts)
      // and is still running when the Worker reports.
      const child = await invokeWorker(
        workspaceId,
        { principalId: ownerId, channel: 'handle', claims },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        runtime,
      );
      const lent = await asAdmin((client) =>
        client.query<{ budget_lent: string; status: string }>(
          'select budget_lent, status from tasks where workspace_id = $1 and id = $2',
          [workspaceId, child.taskId],
        ),
      );
      expect(lent.rows[0]).toEqual({ budget_lent: '25000', status: 'running' });
      await report(claims, taskId, ['Use the child’s findings']);

      // 25,000 left of 75,000 is a third: not near. Counted against the budget before the loan it
      // would be a quarter, and near; but what the child was lent never comes back to a caller
      // that has ended (child-budget.ts), so it was never this segment's to spend.
      expect(await judge(taskId)).toMatchObject({
        workerRunId,
        tokenBudget: 75_000,
        tokensCounted: 50_000,
        recentCounted: [2_000, 2_000, 2_000],
        nearLine: false,
        reason: 'not_near',
      });
      // The running child counts against the owner's concurrent Tasks: ended here, past its
      // lifecycle (what goes back to an ended caller is invoke.integration.test.ts's).
      await asAdmin((client) =>
        client.query("update tasks set status = 'cancelled' where workspace_id = $1 and id = $2", [
          workspaceId,
          child.taskId,
        ]),
      );
    });

    it('a call llm-proxy refused is no call of the run’s, and only the reporting run’s calls are read', async () => {
      const { taskId, claims } = await spawnWorkerRun();
      const other = await spawnWorkerRun();
      await setBudget(taskId, 100_000);
      await ingest([usage(claims, { inputTokens: 2_000 })]);
      // Another run's larger call, in between.
      await ingest([usage(other.claims, { inputTokens: 30_000 })]);
      await asAdmin(async (client) => {
        clock += 1000;
        await client.query(
          `insert into llm_usage (workspace_id, session_id, jti, provider, model, started_at, status,
             refusal_scope)
           values ($1, $2, $3, 'p', 'm', $4, 'refused', 'workspace_daily_tokens')`,
          [workspaceId, claims.sid, claims.jti, new Date(clock)],
        );
      });
      await report(claims, taskId, ['More']);
      expect(await judge(taskId)).toMatchObject({ recentCounted: [2_000], reason: 'not_near' });
    });

    it('judges once: a second judgment changes nothing, and the table refuses a judgment written twice or one its numbers do not give', async () => {
      const { taskId, claims } = await spawnWorkerRun();
      await setBudget(taskId, 100_000);
      await ingest([usage(claims, { inputTokens: 80_000 })]);
      await report(claims, taskId, ['The rest']);
      const first = await judge(taskId);
      expect(first).toMatchObject({ nearLine: true, reason: 'budget_share' });
      // At-least-once delivery: the event again, after more usage arrived.
      await ingest([usage(claims, { inputTokens: 1_000 })]);
      expect(await judge(taskId)).toBeNull();
      expect(await readHandoff(taskId)).toEqual({ state: 'judged', judgment: first });

      await expect(
        asAdmin((client) =>
          client.query(
            `update task_handoff_judgments set reason = 'not_near', near_line = false
              where workspace_id = $1 and task_id = $2`,
            [workspaceId, taskId],
          ),
        ),
      ).rejects.toThrow(/judged once/);

      // A pending row given a verdict its numbers do not give.
      const pending = await spawnWorkerRun();
      await setBudget(pending.taskId, 100_000);
      await report(pending.claims, pending.taskId, ['The rest']);
      await expect(
        asAdmin((client) =>
          client.query(
            `update task_handoff_judgments
                set judged_at = now(), token_budget = 100000, tokens_counted = 10,
                    recent_counted = '{}', share_threshold_permille = 300, recent_multiple = 6,
                    near_line = true, reason = 'budget_share'
              where workspace_id = $1 and task_id = $2`,
            [workspaceId, pending.taskId],
          ),
        ),
      ).rejects.toThrow(/does not follow from the recorded numbers/);
      // A row recorded already judged.
      await expect(
        asAdmin((client) =>
          client.query(
            `insert into task_handoff_judgments (workspace_id, task_id, worker_run_id, judged_at,
               token_budget, tokens_counted, recent_counted, share_threshold_permille,
               recent_multiple, near_line, reason)
             select workspace_id, task_id, worker_run_id, now(), null, 0, '{}', 300, 6, false,
                    'no_budget'
               from task_handoff_judgments where workspace_id = $1 and task_id = $2`,
            [workspaceId, pending.taskId],
          ),
        ),
      ).rejects.toThrow(/recorded pending/);
      // The application role may write the judgment, never what identifies the row.
      await expect(
        inTx(ownerId, (client) =>
          client.query(
            'update task_handoff_judgments set reported_at = now() where workspace_id = $1 and task_id = $2',
            [workspaceId, pending.taskId],
          ),
        ),
      ).rejects.toThrow(/permission denied/);
    });

    it('records nothing for a report without unfinished items, with an empty list, from a Worker’s child, or for a Task with a purpose (an evaluation here; a planner and a reviewer alike)', async () => {
      const plain = await spawnWorkerRun();
      await report(plain.claims, plain.taskId);
      const empty = await spawnWorkerRun();
      await report(empty.claims, empty.taskId, []);

      // A Task a Worker started with `invoke_worker`: its run names the caller's run.
      const caller = await spawnWorkerRun();
      const child = await spawnWorkerRun();
      await asAdmin((client) =>
        client.query(
          'update worker_runs set parent_worker_run_id = $3 where workspace_id = $1 and id = $2',
          [workspaceId, child.workerRunId, caller.workerRunId],
        ),
      );
      await report(child.claims, child.taskId, ['Left for the caller']);

      const evaluation = await spawnWorkerRun();
      // A Task's purpose (and an evaluation's observe scope) is fixed when it is created (task 0011's
      // trigger); written here past it.
      await asAdmin(async (client) => {
        await client.query('set local session_replication_role = replica');
        await client.query(
          "update tasks set purpose = 'evaluation', observe_scope = '{}' where workspace_id = $1 and id = $2",
          [workspaceId, evaluation.taskId],
        );
      });
      // An evaluation's report takes the evaluation session's own path and never reaches
      // `postWorkerResult`; a planner's and a reviewer's do, and stop at the same condition.
      expect(
        await inTx(ownerId, (client) =>
          recordTaskHandoff(client, workspaceId, {
            taskId: evaluation.taskId,
            workerRunId: evaluation.workerRunId,
            unfinished: ['Not for the platform to continue'],
          }),
        ),
      ).toBe(false);

      for (const { taskId } of [plain, empty, child, evaluation]) {
        expect(await readHandoff(taskId)).toEqual({ state: 'none' });
        expect(await handoffEvents(taskId)).toEqual([]);
      }
    });

    it('the consumer judges the Task its event names, in a transaction of its own', async () => {
      const { taskId, claims } = await spawnWorkerRun();
      await setBudget(taskId, 100_000);
      await ingest([usage(claims, { inputTokens: 75_000 })]);
      await report(claims, taskId, ['The rest']);
      const consumers: Parameters<TaskHandoffEventSource['subscribe']>[1][] = [];
      const unsubscribe = registerTaskHandoffConsumer(
        {
          subscribe(eventType, consumer) {
            expect(eventType).toBe('TaskHandoffReported');
            consumers.push(consumer);
            return () => consumers.splice(consumers.indexOf(consumer), 1);
          },
        },
        { pool },
      );
      const [event] = await handoffEvents(taskId);
      expect(consumers).toHaveLength(1);
      await consumers[0]?.(
        event?.payload as Parameters<Parameters<TaskHandoffEventSource['subscribe']>[1]>[0],
        { outboxId: '1', workspaceId },
      );
      expect(await readHandoff(taskId)).toMatchObject({
        state: 'judged',
        judgment: { tokensCounted: 75_000, nearLine: true, reason: 'budget_share' },
      });
      unsubscribe();
      expect(consumers).toHaveLength(0);
    });
  },
);
