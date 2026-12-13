import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CapabilityScope, HandleClaims, Role } from '@nexttime/shared';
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
import { guardExternalPort, inTransactionScope } from '../../substrate/tx-external-call/index.js';
import {
  CONTINUATION_CONCURRENCY_WAIT_MS,
  ContinuationDeferredError,
  type TaskContinuationOutcome,
  type TaskHandoffEventSource,
  invokeWorker,
  readTaskHandoff,
  readWorkerRunRow,
  registerTaskHandoffConsumer,
} from '../task/index.js';
import {
  type TaskRuntimeDeps,
  configureTaskRuntime,
  resetTaskRuntimeForTests,
} from '../task/runtime.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Legacy 967 stage 3, W3-3a (`docs/tool-result-and-budget-design-2026-11-27.md` §4.6 「目标之外的
 * 顶层委派」「什么时候不续」; real Postgres, auto-skip without DATABASE_URL): a delegation the entry
 * agent or a person started, outside a goal, that handed off near its token budget is continued by
 * the kernel once its judgment is written — a new Task for the same person, the same definition and
 * input, a fresh budget, and a Handle no wider than the previous run's as its person may hold it now.
 * The event is the real `TaskHandoffReported` consumer's, usage reaches the kernel through
 * `/internal/llm-usage` as llm-proxy reports it, and each segment reports through
 * `report_task_result` with its own Worker's Handle.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly statuses = new Map<string, TaskSupervisorStatus>();
  readonly spawned: TaskSpawnInput[] = [];
  failNextSpawn = false;

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    if (this.failNextSpawn) {
      this.failNextSpawn = false;
      throw new Error('supervisor unavailable');
    }
    this.spawned.push(input);
    const containerId = `container-${input.workerRunId}`;
    this.statuses.set(input.workerRunId, {
      workerRunId: input.workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId,
      ip: '198.51.100.13',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.13' };
  }

  async terminate(workerRunId: string): Promise<boolean> {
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
  'top-level continuation (legacy 967 stage 3, W3-3a) — integration (real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let workerDefinitionId: string;
    let app: Awaited<ReturnType<typeof Fastify>>;
    let supervisor: FakeTaskSupervisorClient;
    let runtime: TaskRuntimeDeps;

    function inTx<T>(principalId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId }, fn);
    }

    function asAdmin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, {
        skipRoleSwitch: true,
      });
    }

    const human = (principalId: string, role: Role = 'owner'): ResolvedCaller => ({
      channel: 'human',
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
    });

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await asAdmin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'task-continuation-integration-test',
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
      supervisor = new FakeTaskSupervisorClient();
      // Guarded as `index.ts` guards the real one (legacy 1074): a spawn while the outbox
      // delivery's transaction is open fails the test (`vitest.setup.ts`).
      runtime = {
        pool,
        privateKey,
        supervisorClient: guardExternalPort(supervisor, 'worker-supervisor'),
      };
      configureTaskRuntime(runtime);
      app = Fastify();
      await registerLlmUsageRoutes(app, { pool });
    });

    afterAll(async () => {
      resetTaskRuntimeForTests();
      await app?.close();
      await pool.end();
    });

    async function newMember(role: Role = 'member'): Promise<string> {
      const id = randomUUID();
      await asAdmin((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', $3, $4)`,
          [workspaceId, id, role, `${role}-${id.slice(0, 8)}`],
        ),
      );
      return id;
    }

    /** The claims of a WorkerRun's own Handle, read from the row its spawn wrote. */
    async function claimsOf(workerRunId: string): Promise<HandleClaims> {
      const workerRun = await asAdmin((client) =>
        readWorkerRunRow(client, workspaceId, workerRunId),
      );
      if (!workerRun?.sessionId) throw new Error('WorkerRun has no session');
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
        ws: workspaceId,
        sid: workerRun.sessionId,
        obo: handle.on_behalf_of,
        scope: handle.scope,
        jti: handle.jti,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(new Date(handle.expires_at).getTime() / 1000),
      };
    }

    /** `person`'s entry session (or another session of theirs, `sessionKind`) invokes the plain
     *  worker, through a Handle of `scope` (their whole entry scope unless narrowed). */
    async function delegate(
      person: string,
      role: Role,
      scope: CapabilityScope = entryScope({}, { role }),
      sessionKind: 'entry' | 'mcp_session' | 'service' = 'entry',
    ): Promise<{ taskId: string; workerRunId: string; claims: HandleClaims; sessionId: string }> {
      const entrySessionId = await inTx(person, async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, $2, 'active') returning id`,
          [workspaceId, person, sessionKind],
        );
        return result.rows[0]?.id as string;
      });
      const entry = await inTx(person, (client) =>
        issueHandle(client, {
          sessionId: entrySessionId,
          scope,
          ttlSeconds: 3600,
          privateKey,
          basis: { kind: 'role', role, credential: null },
        }),
      );
      const invoked = await invokeWorker(
        workspaceId,
        {
          principalId: person,
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: entrySessionId,
            obo: person,
            scope: entry.scope,
            jti: entry.jti,
            iat: Math.floor(entry.issuedAt.getTime() / 1000),
            exp: Math.floor(entry.expiresAt.getTime() / 1000),
          },
        },
        {
          definitionId: workerDefinitionId,
          version: 1,
          input: { question: 'Survey the hosts' },
          wait: false,
        },
        runtime,
      );
      return {
        taskId: invoked.taskId,
        workerRunId: invoked.workerRunId,
        claims: await claimsOf(invoked.workerRunId),
        sessionId: entrySessionId,
      };
    }

    /** Ends a session as `revoke_handle` does: the session revoked, its Handles with it. */
    async function revokeSession(sessionId: string): Promise<void> {
      await asAdmin(async (client) => {
        await client.query(
          "update sessions set status = 'revoked' where workspace_id = $1 and id = $2",
          [workspaceId, sessionId],
        );
        await client.query(
          `update capability_handles set revoked_at = now()
            where workspace_id = $1 and session_id = $2 and revoked_at is null`,
          [workspaceId, sessionId],
        );
      });
    }

    let clock = Date.now();
    function usage(claims: HandleClaims, inputTokens: number): LlmUsageRecord {
      clock += 1000;
      return {
        workspaceId,
        sessionId: claims.sid,
        jti: claims.jti,
        provider: 'example-provider',
        model: 'example-model',
        inputTokens,
        outputTokens: 0,
        startedAt: new Date(clock).toISOString(),
        finishedAt: new Date(clock + 5).toISOString(),
        status: 'completed',
        requestId: randomUUID(),
      };
    }

    async function ingest(records: LlmUsageRecord[]): Promise<void> {
      const res = await app.inject({
        method: 'POST',
        url: '/internal/llm-usage',
        payload: records,
      });
      expect(res.statusCode).toBe(200);
    }

    async function taskRow(taskId: string) {
      const result = await asAdmin((client) =>
        client.query<{
          status: string;
          on_behalf_of: string;
          worker_definition_id: string;
          worker_definition_version: number;
          input: unknown;
          token_budget: string | null;
          continued_from: string | null;
          failure_reason: string | null;
          step_run_id: string | null;
        }>(
          `select status, on_behalf_of, worker_definition_id, worker_definition_version, input,
                  token_budget, continued_from, failure_reason, step_run_id
             from tasks where workspace_id = $1 and id = $2`,
          [workspaceId, taskId],
        ),
      );
      const row = result.rows[0];
      if (!row) throw new Error(`no task ${taskId}`);
      return row;
    }

    async function successorOf(taskId: string): Promise<string | null> {
      const result = await asAdmin((client) =>
        client.query<{ id: string }>(
          'select id from tasks where workspace_id = $1 and continued_from = $2',
          [workspaceId, taskId],
        ),
      );
      return result.rows[0]?.id ?? null;
    }

    async function runOf(taskId: string): Promise<string> {
      const result = await asAdmin((client) =>
        client.query<{ id: string }>(
          'select id from worker_runs where workspace_id = $1 and task_id = $2 order by attempt desc limit 1',
          [workspaceId, taskId],
        ),
      );
      const id = result.rows[0]?.id;
      if (!id) throw new Error(`task ${taskId} has no WorkerRun`);
      return id;
    }

    async function auditOf(taskId: string, action: string) {
      const result = await asAdmin((client) =>
        client.query<{ actor_principal_id: string; payload: Record<string, unknown> }>(
          `select actor_principal_id, payload from audit_records
            where workspace_id = $1 and action = $2 and resource_id = $3
            order by created_at`,
          [workspaceId, action, taskId],
        ),
      );
      return result.rows;
    }

    /** The segment reports `unfinished` with most of a 100,000 budget counted (near), or almost
     *  none (not near). */
    async function handOff(
      segment: { taskId: string; claims: HandleClaims },
      unfinished: readonly string[],
      near = true,
    ): Promise<void> {
      await asAdmin((client) =>
        client.query('update tasks set token_budget = 100000 where workspace_id = $1 and id = $2', [
          workspaceId,
          segment.taskId,
        ]),
      );
      await ingest([usage(segment.claims, near ? 80_000 : 1_000)]);
      await dispatchCapability(
        { pool },
        { channel: 'handle', claims: segment.claims },
        'report_task_result',
        { summary: 'What I found so far.', findings: ['host-a answers'], unfinished },
      );
      expect((await taskRow(segment.taskId)).status).toBe('completed');
    }

    /** Delivers the Task's `TaskHandoffReported` event to the real consumer, as the outbox does:
     *  in the delivery's transaction scope (`OutboxDispatcher`). Then waits for the start the
     *  consumer began outside it, if any. */
    async function deliver(taskId: string, continuation: TaskRuntimeDeps = runtime) {
      const consumers: Parameters<TaskHandoffEventSource['subscribe']>[1][] = [];
      const starts: Promise<TaskContinuationOutcome>[] = [];
      const unsubscribe = registerTaskHandoffConsumer(
        {
          subscribe(_eventType, consumer) {
            consumers.push(consumer);
            return () => consumers.splice(consumers.indexOf(consumer), 1);
          },
        },
        { pool, continuation, onContinuationStart: (start) => starts.push(start) },
      );
      try {
        await inTransactionScope('outbox delivery', async () => {
          await consumers[0]?.(
            { type: 'TaskHandoffReported', workspaceId, taskId },
            { outboxId: randomUUID(), workspaceId },
          );
        });
        await Promise.all(starts);
      } finally {
        unsubscribe();
      }
    }

    function readHandoff(taskId: string) {
      return inTx(ownerId, (client) => readTaskHandoff(client, workspaceId, taskId));
    }

    async function segmentOf(taskId: string) {
      const workerRunId = await runOf(taskId);
      return { taskId, workerRunId, claims: await claimsOf(workerRunId) };
    }

    const setQuota = (key: string, value: number | null) =>
      dispatchCapability({ pool }, human(ownerId), 'set_quota', { key, value });

    it('a delegation that handed off near its budget is continued: the same person, definition and input, a fresh budget, a Handle no wider than the previous run’s, audited, and each Task names the other', async () => {
      const person = await newMember();
      // The entry Handle that started it was narrowed: no `observe_operation`. The person's entry
      // scope still holds it; the continuation must not.
      const full = entryScope({}, { role: 'member' });
      expect(full.capabilities).toContain('observe_operation');
      const narrowed = {
        ...full,
        capabilities: full.capabilities.filter((name) => name !== 'observe_operation'),
      };
      const first = await delegate(person, 'member', narrowed);
      expect(first.claims.scope.capabilities).not.toContain('observe_operation');
      await handOff(first, ['Check the second host', 'Write the summary table']);

      await deliver(first.taskId);

      const nextId = await successorOf(first.taskId);
      expect(nextId).not.toBeNull();
      const next = await taskRow(nextId as string);
      const prev = await taskRow(first.taskId);
      expect(next).toMatchObject({
        status: 'running',
        on_behalf_of: person,
        worker_definition_id: prev.worker_definition_id,
        worker_definition_version: prev.worker_definition_version,
        input: { question: 'Survey the hosts' },
        continued_from: first.taskId,
        step_run_id: null,
      });
      // A fresh budget: the workspace default, not what is left of the previous one.
      expect(Number(next.token_budget)).toBe(200_000);

      const nextClaims = await claimsOf(await runOf(nextId as string));
      expect(nextClaims.obo).toBe(person);
      expect(nextClaims.scope.capabilities).not.toContain('observe_operation');
      for (const name of nextClaims.scope.capabilities) {
        expect(first.claims.scope.capabilities).toContain(name);
      }
      // A Handle of its own lifetime, not cut to what was left of the previous run's.
      expect(nextClaims.exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(3600);

      const [continued] = await auditOf(nextId as string, 'task.continue');
      expect(continued).toMatchObject({
        actor_principal_id: person,
        payload: expect.objectContaining({
          continuedFrom: first.taskId,
          scopeFromWorkerRunId: first.workerRunId,
          continuation: 1,
          maxContinuations: 3,
        }),
      });
      expect(await auditOf(nextId as string, 'task.queue')).toHaveLength(1);
      expect(await auditOf(nextId as string, 'task.start')).toHaveLength(1);
      expect(await auditOf(first.taskId, 'task.not_continued')).toEqual([]);

      // get_task: the first names its successor, the successor reads the handoff.
      const read = (taskId: string) =>
        dispatchCapability({ pool }, human(person, 'member'), 'get_task', { taskId }) as Promise<{
          continuedBy?: string;
          continuationOf?: { taskId: string; unfinished: string[] };
        }>;
      expect((await read(first.taskId)).continuedBy).toBe(nextId);
      expect((await read(nextId as string)).continuedBy).toBeUndefined();
      expect((await read(nextId as string)).continuationOf).toMatchObject({
        taskId: first.taskId,
        unfinished: ['Check the second host', 'Write the summary table'],
      });
    });

    it('the event delivered again starts no second segment', async () => {
      const person = await newMember();
      const first = await delegate(person, 'member');
      await handOff(first, ['The rest']);
      await deliver(first.taskId);
      const nextId = await successorOf(first.taskId);
      await deliver(first.taskId);
      expect(await successorOf(first.taskId)).toBe(nextId);
      expect(await auditOf(nextId as string, 'task.continue')).toHaveLength(1);
      expect(await auditOf(first.taskId, 'task.not_continued')).toEqual([]);
    });

    it('a handoff judged not near is not continued, and nothing is recorded beyond its judgment', async () => {
      const person = await newMember();
      const first = await delegate(person, 'member');
      await handOff(first, ['The rest'], false);
      await deliver(first.taskId);
      expect(await readHandoff(first.taskId)).toMatchObject({
        state: 'judged',
        judgment: { nearLine: false },
      });
      expect(await successorOf(first.taskId)).toBeNull();
      expect(await auditOf(first.taskId, 'task.not_continued')).toEqual([]);
    });

    it('task.max_continuations bounds the chain, and 0 turns continuation off', async () => {
      const person = await newMember();
      await setQuota('task.max_continuations', 1);
      try {
        const first = await delegate(person, 'member');
        await handOff(first, ['Part two', 'Part three']);
        await deliver(first.taskId);
        const second = await segmentOf((await successorOf(first.taskId)) as string);
        await handOff(second, ['Part three']);
        await deliver(second.taskId);
        expect(await successorOf(second.taskId)).toBeNull();
        expect(await auditOf(second.taskId, 'task.not_continued')).toEqual([
          expect.objectContaining({
            actor_principal_id: person,
            payload: expect.objectContaining({
              reason: 'continuations',
              continuationsBefore: 1,
              maxContinuations: 1,
            }),
          }),
        ]);
        // Delivered again: recorded once.
        await deliver(second.taskId);
        expect(await auditOf(second.taskId, 'task.not_continued')).toHaveLength(1);

        await setQuota('task.max_continuations', 0);
        const off = await delegate(person, 'member');
        await handOff(off, ['Everything']);
        await deliver(off.taskId);
        expect(await successorOf(off.taskId)).toBeNull();
        expect(await auditOf(off.taskId, 'task.not_continued')).toEqual([
          expect.objectContaining({
            payload: expect.objectContaining({ reason: 'continuations', maxContinuations: 0 }),
          }),
        ]);
      } finally {
        await setQuota('task.max_continuations', 3);
      }
    });

    it('a segment that hands off the same list as the one before it ends the chain', async () => {
      const person = await newMember();
      const first = await delegate(person, 'member');
      await handOff(first, ['Check host b', 'Check host c']);
      await deliver(first.taskId);
      const second = await segmentOf((await successorOf(first.taskId)) as string);
      // The same items, in another order.
      await handOff(second, ['Check host c', 'Check host b']);
      await deliver(second.taskId);
      expect(await successorOf(second.taskId)).toBeNull();
      expect(await auditOf(second.taskId, 'task.not_continued')).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({ reason: 'same_unfinished' }),
        }),
      ]);
    });

    it('a person disabled, or whose role no longer starts Workers, or who no longer has the definition enabled, is not continued', async () => {
      const disabled = await newMember();
      const a = await delegate(disabled, 'member');
      await handOff(a, ['More']);
      await asAdmin((client) =>
        client.query(
          'update principals set disabled_at = now() where workspace_id = $1 and id = $2',
          [workspaceId, disabled],
        ),
      );
      await deliver(a.taskId);

      const demoted = await newMember();
      const b = await delegate(demoted, 'member');
      await handOff(b, ['More']);
      await asAdmin((client) =>
        client.query("update principals set role = 'auditor' where workspace_id = $1 and id = $2", [
          workspaceId,
          demoted,
        ]),
      );
      await deliver(b.taskId);

      const excluding = await newMember();
      const c = await delegate(excluding, 'member');
      await handOff(c, ['More']);
      await dispatchCapability({ pool }, human(excluding, 'member'), 'set_agent_profile', {
        excludedWorkerDefinitions: [workerDefinitionId],
      });
      await deliver(c.taskId);

      for (const { taskId } of [a, b, c]) {
        expect(await successorOf(taskId)).toBeNull();
        expect(await auditOf(taskId, 'task.not_continued')).toEqual([
          expect.objectContaining({ payload: expect.objectContaining({ reason: 'authority' }) }),
        ]);
      }
    });

    it('with the person’s concurrency full, the continuation waits on the outbox’s retries, then ends the chain', async () => {
      const person = await newMember();
      const first = await delegate(person, 'member');
      await handOff(first, ['More']);
      // Another delegation of theirs is still running, and one at a time is all they may run.
      await delegate(person, 'member');
      await setQuota('task.max_concurrent_worker_runs_per_user', 1);
      try {
        await expect(deliver(first.taskId)).rejects.toBeInstanceOf(ContinuationDeferredError);
        expect(await successorOf(first.taskId)).toBeNull();
        expect(await auditOf(first.taskId, 'task.not_continued')).toEqual([]);

        const handoff = await readHandoff(first.taskId);
        if (handoff.state !== 'judged') throw new Error('not judged');
        const later = new Date(
          handoff.judgment.judgedAt.getTime() + CONTINUATION_CONCURRENCY_WAIT_MS + 1_000,
        );
        await deliver(first.taskId, { ...runtime, now: () => later });
        expect(await successorOf(first.taskId)).toBeNull();
        expect(await auditOf(first.taskId, 'task.not_continued')).toEqual([
          expect.objectContaining({ payload: expect.objectContaining({ reason: 'concurrency' }) }),
        ]);
      } finally {
        await setQuota('task.max_concurrent_worker_runs_per_user', 5);
      }
    });

    it('a chain a client started ends once the person revoked that client’s session; the entry agent’s own sessions are not asked', async () => {
      // A member's MCP client delegates, then the member ends that client's session.
      const person = await newMember();
      const viaClient = await delegate(person, 'member', undefined, 'mcp_session');
      await handOff(viaClient, ['More']);
      await revokeSession(viaClient.sessionId);
      await deliver(viaClient.taskId);
      expect(await successorOf(viaClient.taskId)).toBeNull();
      expect(await auditOf(viaClient.taskId, 'task.not_continued')).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({ reason: 'authority', detail: 'caller_revoked' }),
        }),
      ]);

      // Revoked after its second segment started: the chain ends at the second.
      const service = await delegate(person, 'member', undefined, 'service');
      await handOff(service, ['Part two', 'Part three']);
      await deliver(service.taskId);
      const second = await segmentOf((await successorOf(service.taskId)) as string);
      await revokeSession(service.sessionId);
      await handOff(second, ['Part three']);
      await deliver(second.taskId);
      expect(await successorOf(second.taskId)).toBeNull();
      expect(await auditOf(second.taskId, 'task.not_continued')).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({ reason: 'authority', detail: 'caller_revoked' }),
        }),
      ]);

      // An entry session is the container's and turns over; the chain does not wait on it.
      const viaEntry = await delegate(person, 'member');
      await handOff(viaEntry, ['More']);
      await revokeSession(viaEntry.sessionId);
      await deliver(viaEntry.taskId);
      expect(await successorOf(viaEntry.taskId)).not.toBeNull();
    });

    it('an admin agent’s trial run is not continued, and nothing is recorded beyond its judgment', async () => {
      const person = await newMember('owner');
      const trial = await delegate(person, 'owner');
      const adminSession = await inTx(person, async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'admin_agent', $2, 'active') returning id`,
          [workspaceId, person],
        );
        return result.rows[0]?.id as string;
      });
      // An admin agent starts a Task only in a trial workspace, and task/0013's guard writes the
      // session only when the Task is created. Written here afterwards, with triggers off in this
      // one transaction, so the Task is otherwise the plain delegation the rest of the file uses.
      await asAdmin(async (client) => {
        await client.query('set local session_replication_role = replica');
        await client.query(
          'update tasks set admin_agent_session_id = $3 where workspace_id = $1 and id = $2',
          [workspaceId, trial.taskId, adminSession],
        );
      });
      await handOff(trial, ['More']);
      await deliver(trial.taskId);
      expect(await readHandoff(trial.taskId)).toMatchObject({
        state: 'judged',
        judgment: { nearLine: true },
      });
      expect(await successorOf(trial.taskId)).toBeNull();
      expect(await auditOf(trial.taskId, 'task.not_continued')).toEqual([]);
    });

    it('a continuation the supervisor cannot start fails as a start that failed', async () => {
      const person = await newMember();
      const first = await delegate(person, 'member');
      await handOff(first, ['More']);
      supervisor.failNextSpawn = true;
      await deliver(first.taskId);
      const nextId = await successorOf(first.taskId);
      expect(nextId).not.toBeNull();
      expect(await taskRow(nextId as string)).toMatchObject({
        status: 'failed',
        failure_reason: 'spawn_failed',
      });
    });
  },
);
