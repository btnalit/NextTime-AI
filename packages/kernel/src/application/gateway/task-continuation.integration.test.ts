import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CapabilityScope, HandleClaims, Operation, Role } from '@nexttime/shared';
import Fastify from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  type GatekeeperClient,
  GatekeeperClientError,
} from '../../adapters/gatekeeper-client/index.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import {
  ActionInDoubtError,
  ApprovalDrainer,
  approveActionRequest,
  expireActionRequest,
  rejectActionRequest,
  withdrawActionRequest,
} from '../../governance/approval/index.js';
import {
  entryScope,
  generateEphemeralHandleKeyPair,
  issueHandle,
} from '../../governance/capability/index.js';
import {
  importManifest,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import type { LlmUsageRecord } from '../../governance/llm-usage/index.js';
import { registerLlmUsageRoutes } from '../../interfaces/http/internal/llm-usage.js';
import { queryAudit } from '../../substrate/audit/index.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { guardExternalPort, inTransactionScope } from '../../substrate/tx-external-call/index.js';
import { type TaskNotContinuedSource, registerTaskNotContinuedConsumer } from '../linkage/index.js';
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
import { createAdminWithTransaction, createGatekeeperActionExecutor } from './action-executor.js';
import { dispatchCapability } from './dispatch.js';
import { ActionRequestDeniedError, setRequestActionDeps } from './request-action-handler.js';
import type { ResolvedCaller } from './resolve-caller.js';
import { fixtureApiKeyHash } from './traversal-fixture.js';

/**
 * Legacy 967 stage 3, W3-3a (`docs/tool-result-and-budget-design-2026-11-27.md` §4.6 「目标之外的
 * 顶层委派」「什么时候不续」; real Postgres, auto-skip without DATABASE_URL): a delegation the entry
 * agent or a person started, outside a goal, that handed off near its token budget is continued by
 * the kernel once its judgment is written — a new Task for the same person, the same definition and
 * input, a fresh budget, and a Handle no wider than the previous run's as its person may hold it now.
 * The event is the real `TaskHandoffReported` consumer's, usage reaches the kernel through
 * `/internal/llm-usage` as llm-proxy reports it, and each segment reports through
 * `report_task_result` with its own Worker's Handle.
 *
 * W3-3b (§4.6 「「没有进展」怎么判」): from the second segment on, one that made no gate call and
 * wrote no observed Fact its chain had not made before ends the chain. The gate calls are real
 * `observe_operation` / `request_action` calls with the Worker's Handle, through a gate client
 * that answers in-process (`PROGRESS_GATE`): what the kernel records of them is what it judges.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

/** An observe-class Operation the gated Worker reads hosts through. */
const READ_HOSTS: Operation = {
  name: 'progress.read_hosts',
  description: 'Reads the hosts of a rack.',
  binding: { kind: 'http', method: 'GET', path: '/hosts' },
  params_schema: {},
  mode: 'observe',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: true,
  await_decision: false,
  reads: [],
  writes: [],
};

/** An execute-class Operation no one approves here: a request for it waits for approval. It
 *  names the host it acts on (its target). */
const RESTART_HOST: Operation = {
  name: 'progress.restart_host',
  description: 'Restarts a host.',
  binding: { kind: 'http', method: 'POST', path: '/restart' },
  params_schema: {
    type: 'object',
    properties: { host: { type: 'string' } },
    required: ['host'],
  },
  mode: 'execute',
  blast_radius: 'low',
  reversibility: false,
  auto_approvable: false,
  await_decision: false,
  reads: [],
  writes: ['ProgressHost'],
  target: { object_type: 'ProgressHost', params: ['host'] },
};

/** Another execute-class Operation of the same gate (W3-3d): a request of one Operation whose
 *  outcome is unknown does not hold back this one. */
const DRAIN_HOST: Operation = {
  ...RESTART_HOST,
  name: 'progress.drain_host',
  description: 'Drains a host.',
  binding: { kind: 'http', method: 'POST', path: '/drain' },
};

/** What the gate reports as observed on its next observe: each an Object of type `ProgressHost`
 *  by its name — set by the test before a call. */
let nextObservedHosts: readonly string[] = [];

/** A gate client that answers every observe in-process with `nextObservedHosts` — or refuses the
 *  call's params when they ask it to (`refuse: true`), as a gate whose schema refuses them does;
 *  any other call fails the test. */
const notInThisFile = async (): Promise<never> => {
  throw new Error('the continuation tests call no other gate method');
};
const PROGRESS_GATE: GatekeeperClient = {
  describeOperations: notInThisFile,
  observe: async (_target, input) => {
    if ((input.params as Record<string, unknown> | undefined)?.refuse === true) {
      throw new GatekeeperClientError('the gate refused the params', {
        code: 'invalid_params',
        status: 400,
      });
    }
    return {
      data: { hosts: [...nextObservedHosts] },
      observedFacts: nextObservedHosts.map((name) => ({
        objectType: 'ProgressHost',
        identity: { name },
      })),
    };
  },
  // A request for `RESTART_HOST` waits for approval; its card asks what it would do.
  simulate: async () => ({ description: 'restarts the host (test fake)' }),
  apply: notInThisFile,
  lookupApply: notInThisFile,
  revert: notInThisFile,
  health: notInThisFile,
  storeConnectedAccount: notInThisFile,
  deleteConnectedAccount: notInThisFile,
};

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
    /** W3-3b: a Worker that reads through the file's gate, and may start Workers of its own. */
    let gatedDefinitionId: string;
    let gateId: string;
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

      gateId = await inTx(ownerId, async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const { gatekeeperId } = await registerGatekeeper(client, workspaceId, {
          name: 'progress-gate',
          transportKind: 'http',
          target: 'progress-gate',
          endpoint: 'http://progress-gate.invalid:8080',
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        await importManifest(client, workspaceId, {
          gatekeeperId,
          operations: [READ_HOSTS, RESTART_HOST, DRAIN_HOST],
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: activity.id,
        });
        await publishOperation(client, workspaceId, { gatekeeperId, name: READ_HOSTS.name });
        await publishOperation(client, workspaceId, { gatekeeperId, name: RESTART_HOST.name });
        await publishOperation(client, workspaceId, { gatekeeperId, name: DRAIN_HOST.name });
        return gatekeeperId;
      });
      const gated = await inTx(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: {
            systemPrompt: 'You read hosts through a gate.',
            capabilities: ['request_action', 'invoke_worker'],
            gates: [gateId],
          },
        }),
      );
      await inTx(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: gated.id,
          version: gated.version,
        }),
      );
      gatedDefinitionId = gated.id;
      // Observe calls read the gate through the request-action deps; nothing here is approved, so
      // the drainer's executor never applies anything.
      const adminWithTransaction = createAdminWithTransaction(pool);
      setRequestActionDeps({
        gatekeeperClient: PROGRESS_GATE,
        drainer: new ApprovalDrainer({
          executor: createGatekeeperActionExecutor({
            gatekeeperClient: PROGRESS_GATE,
            withTransaction: adminWithTransaction,
          }),
          withTransaction: adminWithTransaction,
        }),
      });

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
      definitionId: string = workerDefinitionId,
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
          definitionId,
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

    /**
     * task/0022's backfill, run again on a rolled-back transaction over `taskIds` stripped of the
     * origin this release recorded: what the upgrade reads back for Tasks started before it.
     */
    async function backfilledOrigins(taskIds: readonly string[]): Promise<(string | null)[]> {
      const backfill = /(with recursive origin[\s\S]*?and t\.origin_session_id is null;)/.exec(
        readFileSync(path.join(MIGRATIONS_DIR, 'task', '0022_task_delegation_origin.sql'), 'utf8'),
      )?.[1];
      if (backfill === undefined) throw new Error('task/0022 has no backfill');
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('alter table tasks disable trigger tasks_delegation_origin_guard');
        await client.query(
          `update tasks set origin_session_id = null, origin_api_key_id = null
            where workspace_id = $1 and id = any($2::uuid[])`,
          [workspaceId, taskIds],
        );
        await client.query(backfill);
        const result = await client.query<{ id: string; origin_session_id: string | null }>(
          'select id, origin_session_id from tasks where workspace_id = $1 and id = any($2::uuid[])',
          [workspaceId, taskIds],
        );
        return taskIds.map(
          (id) => result.rows.find((row) => row.id === id)?.origin_session_id ?? null,
        );
      } finally {
        await client.query('rollback');
        client.release();
      }
    }

    /** The grant a Task was started under, when it can be taken back (task/0022). */
    async function originOf(taskId: string) {
      const result = await asAdmin((client) =>
        client.query<{ session: string | null; key: string | null }>(
          `select origin_session_id as session, origin_api_key_id as key
             from tasks where workspace_id = $1 and id = $2`,
          [workspaceId, taskId],
        ),
      );
      return result.rows[0];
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
        // The worst case: the delivery stays open until the start is done, as it may while the
        // dispatcher marks and commits — a start not run outside it is caught here.
        await inTransactionScope('outbox delivery', async () => {
          await consumers[0]?.(
            { type: 'TaskHandoffReported', workspaceId, taskId },
            { outboxId: randomUUID(), workspaceId },
          );
          await Promise.all(starts);
        });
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

    // Legacy 967 stage 4: a segment is a Task like the first — it starts with what its pinned
    // definition declares, held to the workspace's task.max_token_budget.
    it('the next segment starts with the budget its definition declares, held to the workspace’s cap', async () => {
      const declared = await inTx(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'You survey hosts at length.', tokenBudget: 600_000 },
        }),
      );
      await inTx(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: declared.id,
          version: declared.version,
        }),
      );
      const segmentBudgets = async () => {
        const first = await delegate(await newMember(), 'member', undefined, 'entry', declared.id);
        await handOff(first, ['The rest']);
        await deliver(first.taskId);
        const nextId = await successorOf(first.taskId);
        expect(nextId).not.toBeNull();
        return Number((await taskRow(nextId as string)).token_budget);
      };
      expect(await segmentBudgets()).toBe(600_000);
      await setQuota('task.max_token_budget', 300_000);
      try {
        expect(await segmentBudgets()).toBe(300_000);
      } finally {
        await setQuota('task.max_token_budget', 2_000_000);
      }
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
      // W3-4: and the chain the person reads ends there, on the audit row's reason — not its detail.
      const read = (await dispatchCapability({ pool }, human(person, 'member'), 'get_task', {
        taskId: viaClient.taskId,
      })) as { chain?: { segments: { next?: unknown }[] } };
      expect(read.chain?.segments).toEqual([
        expect.objectContaining({ next: { kind: 'not_continued', reason: 'authority' } }),
      ]);

      // Revoked after its second segment started: the chain ends at the second, though that
      // segment made progress (W3-3b would have let it go on).
      // A service key may hold the execute capability the gated Worker asks for.
      const owner = await newMember('owner');
      const ownerScope = entryScope({}, { role: 'owner' });
      const service = await delegate(
        owner,
        'owner',
        {
          capabilities: [...ownerScope.capabilities, 'request_action'],
          resources: { gatekeeper: [gateId] },
        },
        'service',
        gatedDefinitionId,
      );
      await handOff(service, ['Part two', 'Part three']);
      await deliver(service.taskId);
      const second = await segmentOf((await successorOf(service.taskId)) as string);
      // Legacy 1118: the next segment carries the grant its chain was started under.
      expect(await originOf(second.taskId)).toEqual({ session: service.sessionId, key: null });
      // A gate call its chain had not made: progress (W3-3b).
      nextObservedHosts = [];
      expect(
        await dispatchCapability(
          { pool },
          { channel: 'handle', claims: second.claims },
          'observe_operation',
          {
            gatekeeperId: gateId,
            operation: READ_HOSTS.name,
            params: { rack: `r-${randomUUID()}` },
          },
        ),
      ).toMatchObject({ status: 'ok' });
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

    it('a chain a person’s own call started with their API key goes on under that key, and ends once the key is no longer theirs (legacy 1118)', async () => {
      const person = await newMember('owner');
      const key = fixtureApiKeyHash(person);
      const setKey = (hash: string | null) =>
        asAdmin((client) =>
          client.query(
            'update principals set api_key_hash = $3 where workspace_id = $1 and id = $2',
            [workspaceId, person, hash],
          ),
        );
      await setKey(key);
      const viaKey = async (apiKeyHash = key) => {
        const invoked = await invokeWorker(
          workspaceId,
          {
            principalId: person,
            channel: 'human',
            credential: { kind: 'api_key', principalId: person, apiKeyHash },
          },
          {
            definitionId: workerDefinitionId,
            version: 1,
            input: { question: 'Survey the hosts' },
            wait: false,
          },
          runtime,
        );
        return { taskId: invoked.taskId, claims: await claimsOf(invoked.workerRunId) };
      };

      // While the key is theirs, the chain goes on, the next segment under the same key — by
      // the key's id (core 0070), never its hash.
      const keyId = (
        await asAdmin((client) =>
          client.query<{ api_key_id: string }>(
            'select api_key_id from principals where workspace_id = $1 and id = $2',
            [workspaceId, person],
          ),
        )
      ).rows[0]?.api_key_id;
      expect(keyId).toBeDefined();
      const kept = await viaKey();
      expect(await originOf(kept.taskId)).toEqual({ session: null, key: keyId });
      await handOff(kept, ['More']);
      await deliver(kept.taskId);
      const next = await successorOf(kept.taskId);
      expect(next).not.toBeNull();
      expect(await originOf(next as string)).toEqual({ session: null, key: keyId });

      // A continuation under another grant, or none, is refused by the database.
      await expect(
        asAdmin((client) =>
          client.query(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
               worker_definition_version, continued_from)
             values ($1, 'queued', $2, $3, 1, $4)`,
            [workspaceId, person, workerDefinitionId, kept.taskId],
          ),
        ),
      ).rejects.toThrow(/a continuation carries the grant the Task it continues was started under/);

      const elsewhere = await viaKey();
      await handOff(elsewhere, ['More']);

      // Replaced (`rotate_api_key`): the chain started under the old key ends.
      const rotated = fixtureApiKeyHash(`${person}-rotated`);
      await setKey(rotated);
      await deliver(elsewhere.taskId);
      // Cleared (a password change, a reset, a disable): one started under the new key ends too.
      const underRotated = await viaKey(rotated);
      await handOff(underRotated, ['More']);
      await setKey(null);
      await deliver(underRotated.taskId);
      for (const taskId of [elsewhere.taskId, underRotated.taskId]) {
        expect(await successorOf(taskId)).toBeNull();
        expect(await auditOf(taskId, 'task.not_continued')).toEqual([
          expect.objectContaining({
            payload: expect.objectContaining({ reason: 'authority', detail: 'api_key_revoked' }),
          }),
        ]);
      }
    });

    it('the upgrade reads back the client session a chain was started from before task/0022, along the chain; not an entry agent’s (legacy 1118)', async () => {
      const person = await newMember();
      const viaClient = await delegate(person, 'member', undefined, 'mcp_session');
      await handOff(viaClient, ['More']);
      await deliver(viaClient.taskId);
      const next = await successorOf(viaClient.taskId);
      if (next === null) throw new Error('not continued');
      const viaEntry = await delegate(person, 'member');

      expect(await backfilledOrigins([viaClient.taskId, next, viaEntry.taskId])).toEqual([
        viaClient.sessionId,
        viaClient.sessionId,
        null,
      ]);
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

    /** A delegation `person` — an owner, who reads through every gate — starts from the console
     *  (a root Handle, so its Worker may also call `request_action`) to the gated Worker. */
    async function delegateGated(person: string) {
      const invoked = await invokeWorker(
        workspaceId,
        { principalId: person, channel: 'human' },
        {
          definitionId: gatedDefinitionId,
          version: 1,
          input: { question: 'Survey the racks' },
          wait: false,
        },
        runtime,
      );
      return {
        taskId: invoked.taskId,
        workerRunId: invoked.workerRunId,
        claims: await claimsOf(invoked.workerRunId),
      };
    }

    /** Each test's own host names: an Object another test's gate observation wrote is one the gate
     *  reported already, and observing it writes no Fact. */
    let hostPrefix = '';
    beforeEach(() => {
      hostPrefix = randomUUID().slice(0, 8);
    });
    const hostsNamed = (hosts: readonly string[]) => hosts.map((name) => `${hostPrefix}-${name}`);

    /** The segment's Worker reads hosts through the gate with `params`, the gate reporting
     *  `hosts` observed — through `observe_operation` unless `via` says otherwise. */
    async function readHosts(
      segment: { claims: HandleClaims },
      params: Record<string, unknown>,
      hosts: readonly string[] = [],
      via: 'observe_operation' | 'request_action' = 'observe_operation',
    ): Promise<void> {
      nextObservedHosts = hostsNamed(hosts);
      const result = await dispatchCapability(
        { pool },
        { channel: 'handle', claims: segment.claims },
        via,
        { gatekeeperId: gateId, operation: READ_HOSTS.name, params },
      );
      expect(result).toMatchObject({ status: 'ok' });
    }

    /** The segment the kernel continued `segment` with. */
    async function continued(segment: { taskId: string }) {
      const nextId = await successorOf(segment.taskId);
      if (nextId === null) throw new Error(`Task ${segment.taskId} was not continued`);
      return segmentOf(nextId);
    }

    /** `segment` hands off `unfinished` near its budget, and its event is delivered. */
    async function handOffAndDeliver(
      segment: { taskId: string; claims: HandleClaims },
      unfinished: readonly string[],
    ): Promise<void> {
      await handOff(segment, unfinished);
      await deliver(segment.taskId);
    }

    const progressOf = async (taskId: string, action: 'task.continue' | 'task.not_continued') =>
      (await auditOf(taskId, action))[0]?.payload;

    describe('W3-3b: a segment that continues another goes on only with progress over its chain', () => {
      it('a segment that made no gate call ends the chain, what it did audited; the first segment is not judged', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await readHosts(first, { rack: 'r1' }, ['h1']);
        await handOffAndDeliver(first, ['Read rack r2']);
        const second = await continued(first);
        expect(await progressOf(second.taskId, 'task.continue')).not.toHaveProperty('progress');

        await handOffAndDeliver(second, ['Read rack r3']);
        expect(await successorOf(second.taskId)).toBeNull();
        expect(await auditOf(second.taskId, 'task.not_continued')).toEqual([
          expect.objectContaining({
            actor_principal_id: person,
            payload: expect.objectContaining({
              reason: 'no_progress',
              continuedFrom: first.taskId,
              progress: { gateCalls: 0, newGateCalls: 0, facts: 0, newFacts: 0 },
            }),
          }),
        ]);
        // Delivered again: recorded once.
        await deliver(second.taskId);
        expect(await auditOf(second.taskId, 'task.not_continued')).toHaveLength(1);
      });

      it('a call its chain made before is no progress — its params in another order, or through request_action; one its chain had not made is, even when another chain made it', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await readHosts(first, { rack: 'r1', depth: 2 });
        await handOffAndDeliver(first, ['Read rack r2']);
        const second = await continued(first);
        await readHosts(second, { depth: 2, rack: 'r1' });
        await readHosts(second, { rack: 'r1', depth: 2 }, [], 'request_action');
        await handOffAndDeliver(second, ['Read rack r3']);
        expect(await successorOf(second.taskId)).toBeNull();
        expect(await progressOf(second.taskId, 'task.not_continued')).toMatchObject({
          reason: 'no_progress',
          progress: { gateCalls: 1, newGateCalls: 0, facts: 0, newFacts: 0 },
        });

        // Another chain of the same person: its second segment makes the call the first chain
        // made, which this chain had not.
        const other = await delegateGated(person);
        await readHosts(other, { rack: 'r9' });
        await handOffAndDeliver(other, ['Read rack r2']);
        const next = await continued(other);
        await readHosts(next, { rack: 'r1', depth: 2 });
        await handOffAndDeliver(next, ['Read rack r3']);
        const third = await continued(next);
        expect(await progressOf(third.taskId, 'task.continue')).toMatchObject({
          continuedFrom: next.taskId,
          continuation: 2,
          progress: { gateCalls: 1, newGateCalls: 1, facts: 0, newFacts: 0 },
        });
      });

      it('the same call answering with an object its chain had not seen is progress; answering only with what the chain saw is not', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await readHosts(first, { rack: 'r1' }, ['h1']);
        await handOffAndDeliver(first, ['Wait for h2']);
        const second = await continued(first);
        await readHosts(second, { rack: 'r1' }, ['h1', 'h2']);
        await handOffAndDeliver(second, ['Wait for h3']);
        const third = await continued(second);
        expect(await progressOf(third.taskId, 'task.continue')).toMatchObject({
          progress: { gateCalls: 1, newGateCalls: 0, facts: 1, newFacts: 1 },
        });

        await readHosts(third, { rack: 'r1' }, ['h2', 'h1']);
        await handOffAndDeliver(third, ['Wait for h4']);
        expect(await successorOf(third.taskId)).toBeNull();
        expect(await progressOf(third.taskId, 'task.not_continued')).toMatchObject({
          reason: 'no_progress',
          progress: { gateCalls: 1, newGateCalls: 0, facts: 0, newFacts: 0 },
        });
      });

      it('a segment is compared with every segment before it, not only the one it continues', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await readHosts(first, { rack: 'r1' });
        await handOffAndDeliver(first, ['Read rack r2']);
        const second = await continued(first);
        await readHosts(second, { rack: 'r2' });
        await handOffAndDeliver(second, ['Read rack r3']);
        const third = await continued(second);
        // Back to the first segment's call.
        await readHosts(third, { rack: 'r1' });
        await handOffAndDeliver(third, ['Read rack r3 again']);
        expect(await successorOf(third.taskId)).toBeNull();
        expect(await progressOf(third.taskId, 'task.not_continued')).toMatchObject({
          reason: 'no_progress',
          progress: { gateCalls: 1, newGateCalls: 0 },
        });
      });

      it('a refused call is no progress', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await readHosts(first, { rack: 'r1' });
        await handOffAndDeliver(first, ['Read rack r2']);
        const second = await continued(first);
        await expect(
          dispatchCapability(
            { pool },
            { channel: 'handle', claims: second.claims },
            'observe_operation',
            {
              gatekeeperId: gateId,
              operation: READ_HOSTS.name,
              params: { rack: 'r2', refuse: true },
            },
          ),
        ).rejects.toThrow(/the gate refused the params/);
        // The kernel kept the refusal: it is the record that does not count.
        const refused = await asAdmin((client) =>
          client.query<{ n: number }>(
            `select count(*)::int as n from audit_records
              where workspace_id = $1 and action = 'observe_operation'
                and acting_session_id = $2 and payload ? 'outcome'`,
            [workspaceId, second.claims.sid],
          ),
        );
        expect(refused.rows[0]?.n).toBe(1);
        await handOffAndDeliver(second, ['Read rack r3']);
        expect(await successorOf(second.taskId)).toBeNull();
        expect(await progressOf(second.taskId, 'task.not_continued')).toMatchObject({
          reason: 'no_progress',
          progress: { gateCalls: 0, newGateCalls: 0 },
        });
      });

      it('calls under other sessions are not the segment’s: another delegation’s Worker, and the person’s own', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await readHosts(first, { rack: 'r1' });
        await handOffAndDeliver(first, ['Read rack r2']);
        const second = await continued(first);
        const elsewhere = await delegateGated(person);
        await readHosts(elsewhere, { rack: 'r2' }, ['h7']);
        nextObservedHosts = hostsNamed(['h8']);
        await dispatchCapability({ pool }, human(person), 'observe_operation', {
          gatekeeperId: gateId,
          operation: READ_HOSTS.name,
          params: { rack: 'r3' },
        });
        await handOffAndDeliver(second, ['Read rack r3']);
        expect(await successorOf(second.taskId)).toBeNull();
        expect(await progressOf(second.taskId, 'task.not_continued')).toMatchObject({
          reason: 'no_progress',
          progress: { gateCalls: 0, newGateCalls: 0, facts: 0, newFacts: 0 },
        });
      });

      it('a Worker the segment started is part of the segment: its calls and observed Facts count', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await readHosts(first, { rack: 'r1' });
        await handOffAndDeliver(first, ['Read rack r2']);
        const second = await continued(first);
        const child = (await dispatchCapability(
          { pool },
          { channel: 'handle', claims: second.claims },
          'invoke_worker',
          {
            definitionId: gatedDefinitionId,
            version: 1,
            input: { question: 'Read rack r2' },
            wait: false,
          },
        )) as { id: string };
        await readHosts(await segmentOf(child.id), { rack: 'r2' }, ['h2']);
        await handOffAndDeliver(second, ['Read rack r3']);
        const third = await continued(second);
        expect(await progressOf(third.taskId, 'task.continue')).toMatchObject({
          progress: { gateCalls: 1, newGateCalls: 1, facts: 1, newFacts: 1 },
        });
      });
    });

    // W3-3c (design §4.6, 「没有进展」: 链结束，通知请求人与所有者): the kernel records why it did not
    // continue a Task as a `TaskNotContinued` domain event, in the transaction of its
    // `task.not_continued` audit; the linkage module tells the requester and every active owner
    // when the chain went round (`task_no_progress`), and no one for any other reason.
    describe('W3-3c: a chain that went round is told to its requester and the workspace’s owners', () => {
      /** The `TaskNotContinued` events the kernel enqueued for `taskId`. */
      async function endsOf(taskId: string) {
        const result = await asAdmin((client) =>
          client.query<{ payload: Record<string, unknown> }>(
            `select payload from outbox
              where workspace_id = $1 and event_type = 'TaskNotContinued'
                and payload->>'taskId' = $2
              order by created_at`,
            [workspaceId, taskId],
          ),
        );
        return result.rows.map((row) => row.payload);
      }

      /** Delivers `taskId`'s `TaskNotContinued` outbox row to the real linkage consumer, as the
       *  outbox would; delivered twice, it is the same row delivered again. */
      async function deliverEnd(taskId: string) {
        const rows = await asAdmin((client) =>
          client.query<{ id: string; payload: Record<string, unknown> }>(
            `select id, payload from outbox
              where workspace_id = $1 and event_type = 'TaskNotContinued'
                and payload->>'taskId' = $2`,
            [workspaceId, taskId],
          ),
        );
        const [row] = rows.rows;
        if (!row) throw new Error(`no TaskNotContinued event for task ${taskId}`);
        const event = row.payload;
        const outboxId = String(row.id);
        const consumers: Parameters<TaskNotContinuedSource['subscribe']>[1][] = [];
        const unsubscribe = registerTaskNotContinuedConsumer(
          {
            subscribe(_eventType, consumer) {
              consumers.push(consumer);
              return () => consumers.splice(consumers.indexOf(consumer), 1);
            },
          },
          { pool },
        );
        try {
          await consumers[0]?.(event as Parameters<(typeof consumers)[number]>[0], {
            outboxId,
            workspaceId,
          });
        } finally {
          unsubscribe();
        }
      }

      /** Every notification about `taskId`, read by each principal of the workspace as themselves
       *  (notifications are each their recipient's own, linkage 0004). */
      async function notificationsAbout(taskId: string) {
        const principals = await asAdmin((client) =>
          client.query<{ id: string }>('select id from principals where workspace_id = $1', [
            workspaceId,
          ]),
        );
        const found: { recipient: string; kind: string; subjectType: string; data: unknown }[] = [];
        for (const { id } of principals.rows) {
          const rows = await inTx(id, (client) =>
            client.query<{ kind: string; subject_type: string; data: unknown }>(
              `select kind, subject_type, data from notifications
                where workspace_id = $1 and recipient_id = $2 and subject_id = $3`,
              [workspaceId, id, taskId],
            ),
          );
          for (const row of rows.rows) {
            found.push({
              recipient: id,
              kind: row.kind,
              subjectType: row.subject_type,
              data: row.data,
            });
          }
        }
        return found.sort((a, b) => (a.recipient < b.recipient ? -1 : 1));
      }

      async function activeOwners(): Promise<string[]> {
        const result = await asAdmin((client) =>
          client.query<{ id: string }>(
            `select id from principals
              where workspace_id = $1 and kind = 'human' and role = 'owner' and disabled_at is null`,
            [workspaceId],
          ),
        );
        return result.rows.map((row) => row.id);
      }

      /** What each of `requester` and the active owners should have been told about `taskId`. */
      async function toldAbout(taskId: string, requester: string, reason: string) {
        const recipients = [...new Set([requester, ...(await activeOwners())])].sort();
        return recipients.map((recipient) => ({
          recipient,
          kind: 'task_no_progress',
          subjectType: 'task',
          data: { reason, requester: recipient === requester },
        }));
      }

      it('the same list again: the requester and each active owner are told once, a disabled owner and other members not at all, and a redelivery tells no one twice', async () => {
        const person = await newMember();
        const bystander = await newMember();
        const gone = await newMember('owner');
        await asAdmin((client) =>
          client.query(
            'update principals set disabled_at = now() where workspace_id = $1 and id = $2',
            [workspaceId, gone],
          ),
        );
        const first = await delegate(person, 'member');
        await handOff(first, ['Check host b', 'Check host c']);
        await deliver(first.taskId);
        // Continued: nothing ended here.
        expect(await endsOf(first.taskId)).toEqual([]);
        const second = await segmentOf((await successorOf(first.taskId)) as string);
        await handOff(second, ['Check host c', 'Check host b']);
        await deliver(second.taskId);
        // Delivered again: decided once, one event.
        await deliver(second.taskId);
        expect(await endsOf(second.taskId)).toEqual([
          {
            type: 'TaskNotContinued',
            workspaceId,
            taskId: second.taskId,
            reason: 'same_unfinished',
          },
        ]);

        await deliverEnd(second.taskId);
        const told = await notificationsAbout(second.taskId);
        expect(told).toEqual(await toldAbout(second.taskId, person, 'same_unfinished'));
        expect(told.map((row) => row.recipient)).not.toContain(gone);
        expect(told.map((row) => row.recipient)).not.toContain(bystander);
        // The first segment was continued: no one hears of it.
        expect(await notificationsAbout(first.taskId)).toEqual([]);

        await deliverEnd(second.taskId);
        expect(await notificationsAbout(second.taskId)).toEqual(told);
      });

      it('no progress over the chain: an owner who asked for the work is told once, as its requester', async () => {
        const person = await newMember('owner');
        const first = await delegate(person, 'owner');
        await handOff(first, ['Read rack r2']);
        await deliver(first.taskId);
        const second = await segmentOf((await successorOf(first.taskId)) as string);
        await handOff(second, ['Read rack r3']);
        await deliver(second.taskId);
        expect(await endsOf(second.taskId)).toEqual([
          { type: 'TaskNotContinued', workspaceId, taskId: second.taskId, reason: 'no_progress' },
        ]);

        await deliverEnd(second.taskId);
        const told = await notificationsAbout(second.taskId);
        expect(told).toEqual(await toldAbout(second.taskId, person, 'no_progress'));
        expect(told.filter((row) => row.recipient === person)).toEqual([
          expect.objectContaining({ data: { reason: 'no_progress', requester: true } }),
        ]);
      });

      it('a chain that ran out of continuations or was refused for its person is recorded, and no one is told; one not near its line records nothing', async () => {
        // The consumer passes these by itself: none reaches `insertNotification`, whose schema
        // refusal (a `notification.data_refused` warning) is for a producer that got past its types.
        const warn = vi.spyOn(console, 'warn');
        await setQuota('task.max_continuations', 0);
        try {
          const person = await newMember();
          const first = await delegate(person, 'member');
          await handOff(first, ['More']);
          await deliver(first.taskId);
          expect(await endsOf(first.taskId)).toEqual([
            {
              type: 'TaskNotContinued',
              workspaceId,
              taskId: first.taskId,
              reason: 'continuations',
            },
          ]);
          await deliverEnd(first.taskId);
          expect(await notificationsAbout(first.taskId)).toEqual([]);
        } finally {
          await setQuota('task.max_continuations', 3);
        }

        const disabled = await newMember();
        const refused = await delegate(disabled, 'member');
        await handOff(refused, ['More']);
        await asAdmin((client) =>
          client.query(
            'update principals set disabled_at = now() where workspace_id = $1 and id = $2',
            [workspaceId, disabled],
          ),
        );
        await deliver(refused.taskId);
        expect(await endsOf(refused.taskId)).toEqual([
          { type: 'TaskNotContinued', workspaceId, taskId: refused.taskId, reason: 'authority' },
        ]);
        await deliverEnd(refused.taskId);
        expect(await notificationsAbout(refused.taskId)).toEqual([]);
        expect(
          warn.mock.calls.filter(([line]) => String(line).includes('notification.data_refused')),
        ).toEqual([]);
        warn.mockRestore();

        const person = await newMember();
        const notNear = await delegate(person, 'member');
        await handOff(notNear, ['More'], false);
        await deliver(notNear.taskId);
        expect(await endsOf(notNear.taskId)).toEqual([]);
      });
    });

    // W3-3d (design §4.6, 「执行类请求」; #1790 pi P2): a segment is shown the execute requests its
    // chain made and where each stands, and the output a handoff gave, so it neither asks again for
    // what already ran nor rebuilds what the segment before had.
    describe('W3-3d: what a segment is shown of its chain', () => {
      type Shown = {
        continuationOf?: {
          output?: Record<string, unknown>;
          actionRequests: Record<string, unknown>[];
          moreActionRequests?: number;
        };
      };
      /** `get_task` of `segment`, as its own Worker reads it and as its person does; the two
       *  `continuationOf` are the same. */
      async function shownTo(segment: { taskId: string; claims: HandleClaims }, person: string) {
        const byWorker = (await dispatchCapability(
          { pool },
          { channel: 'handle', claims: segment.claims },
          'get_task',
          { taskId: segment.taskId },
        )) as Shown;
        const byPerson = (await dispatchCapability({ pool }, human(person, 'owner'), 'get_task', {
          taskId: segment.taskId,
        })) as Shown;
        expect(byPerson.continuationOf).toEqual(byWorker.continuationOf);
        return byWorker.continuationOf;
      }

      /** `segment` asks to restart `host`; the request waits for approval. */
      async function restart(segment: { claims: HandleClaims }, host: string) {
        expect(
          await dispatchCapability(
            { pool },
            { channel: 'handle', claims: segment.claims },
            'request_action',
            { gatekeeperId: gateId, operation: RESTART_HOST.name, params: { host } },
          ),
        ).toMatchObject({ status: 'pending_approval' });
      }

      /** The requests `workerRunId` raised, oldest first, as a segment is shown them. */
      async function requestsOf(taskId: string, workerRunId: string) {
        const result = await asAdmin((client) =>
          client.query<{
            id: string;
            status: string;
            failure_kind: string | null;
            host: string;
          }>(
            `select id, status, failure_kind, params->>'host' as host from action_requests
              where workspace_id = $1 and parent_worker_run_id = $2
              order by requested_at, id`,
            [workspaceId, workerRunId],
          ),
        );
        return result.rows.map((row) => ({
          id: row.id,
          taskId,
          gatekeeperId: gateId,
          operation: RESTART_HOST.name,
          status: row.status,
          failureKind: row.failure_kind,
          target: { objectType: 'ProgressHost', identity: [row.host] },
        }));
      }

      it('the execute requests its chain made, oldest first, with where each stands — not another delegation’s, nor one its person made', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await restart(first, 'h1');
        await restart(first, 'h2');
        const madeFirst = await requestsOf(first.taskId, first.workerRunId);
        expect(madeFirst).toHaveLength(2);
        // Not the chain's: another delegation of the same person, and the person's own request.
        const other = await delegateGated(person);
        await restart(other, 'h9');
        expect(
          await dispatchCapability({ pool }, human(person, 'owner'), 'request_action', {
            gatekeeperId: gateId,
            operation: RESTART_HOST.name,
            params: { host: 'h8' },
          }),
        ).toMatchObject({ status: 'pending_approval' });

        await handOffAndDeliver(first, ['Read rack r3']);
        const second = await continued(first);
        expect((await shownTo(second, person))?.actionRequests).toEqual(madeFirst);

        // The third segment is shown both segments' requests, in the order they were made.
        await restart(second, 'h3');
        const madeSecond = await requestsOf(second.taskId, second.workerRunId);
        expect(madeSecond).toHaveLength(1);
        await handOffAndDeliver(second, ['Read rack r4']);
        const third = await continued(second);
        const shown = await shownTo(third, person);
        expect(shown?.actionRequests).toEqual([...madeFirst, ...madeSecond]);
        expect(shown).not.toHaveProperty('moreActionRequests');
        expect(shown).not.toHaveProperty('output');
      });

      it('at most the newest 50, oldest first, and how many more there were', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await asAdmin((client) =>
          client.query(
            `insert into action_requests (workspace_id, gatekeeper_id, action_kind, blast_radius,
                                          on_behalf_of, actor_runtime, parent_worker_run_id,
                                          requested_at)
             select $1, $2, 'fixture.act-' || n, 'low', $3, 'worker', $4,
                    now() - make_interval(secs => 100 - n)
               from generate_series(1, 52) n`,
            [workspaceId, gateId, person, first.workerRunId],
          ),
        );
        await handOffAndDeliver(first, ['The rest']);
        const second = await continued(first);
        const shown = await shownTo(second, person);
        expect(shown?.actionRequests).toHaveLength(50);
        expect(shown?.actionRequests.map((request) => request.operation)).toEqual(
          Array.from({ length: 50 }, (_, index) => `fixture.act-${index + 3}`),
        );
        expect(shown?.moreActionRequests).toBe(2);
      });

      it('the output a handoff gave goes on with it, masked on read like the rest of the handoff', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await asAdmin((client) =>
          client.query(
            'update tasks set token_budget = 100000 where workspace_id = $1 and id = $2',
            [workspaceId, first.taskId],
          ),
        );
        await ingest([usage(first.claims, 80_000)]);
        await dispatchCapability(
          { pool },
          { channel: 'handle', claims: first.claims },
          'report_task_result',
          {
            summary: 'Racks r1 and r2 read.',
            output: { hosts: ['h1', 'h2'], racksRead: 2 },
            unfinished: ['Read rack r3'],
          },
        );
        await deliver(first.taskId);
        const second = await continued(first);
        expect((await shownTo(second, person))?.output).toEqual({
          hosts: ['h1', 'h2'],
          racksRead: 2,
        });
        // Stored as it came (a row written before a rule knew its pattern), it reads masked.
        await asAdmin((client) =>
          client.query(
            `update tasks set result = jsonb_set(result, '{output,note}', to_jsonb($3::text))
              where workspace_id = $1 and id = $2`,
            [workspaceId, first.taskId, 'login password=synthetic-continuation-3'],
          ),
        );
        expect((await shownTo(second, person))?.output).toEqual({
          hosts: ['h1', 'h2'],
          racksRead: 2,
          note: 'login password=[redacted]',
        });
      });

      it('legacy 192: a value under a secret-named field of it reads masked to its person, and as reported to the segment that works on from it', async () => {
        const person = await newMember('owner');
        const first = await delegateGated(person);
        await asAdmin((client) =>
          client.query(
            'update tasks set token_budget = 100000 where workspace_id = $1 and id = $2',
            [workspaceId, first.taskId],
          ),
        );
        await ingest([usage(first.claims, 80_000)]);
        await dispatchCapability(
          { pool },
          { channel: 'handle', claims: first.claims },
          'report_task_result',
          {
            summary: 'Rack r1 read.',
            output: { db: { host: 'db-1', password: 'plain-word-1' } },
            unfinished: ['Read rack r2'],
          },
        );
        await deliver(first.taskId);
        const second = await continued(first);
        const read = async (caller: ResolvedCaller) =>
          (
            (await dispatchCapability({ pool }, caller, 'get_task', {
              taskId: second.taskId,
            })) as Shown
          ).continuationOf;
        expect((await read(human(person, 'owner')))?.output).toEqual({
          db: { host: 'db-1', password: '[redacted]' },
        });
        expect((await read({ channel: 'handle', claims: second.claims }))?.output).toEqual({
          db: { host: 'db-1', password: 'plain-word-1' },
        });
      });

      describe('W3-3d: a segment that asks again what its chain asked', () => {
        type Asked = { id: string; status: string; failureKind?: string | null };
        /** `segment` asks to restart `host` — under `idempotencyKey` when given. */
        const ask = (segment: { claims: HandleClaims }, host: string, idempotencyKey?: string) =>
          dispatchCapability(
            { pool },
            { channel: 'handle', claims: segment.claims },
            'request_action',
            {
              gatekeeperId: gateId,
              operation: RESTART_HOST.name,
              params: { host },
              ...(idempotencyKey ? { idempotencyKey } : {}),
            },
          ) as Promise<Asked>;

        /** A person approves the request; with `then`, it went on to that end in the same
         *  transaction (the file's gate runs nothing, so nothing else picks it up). */
        const approve = (id: string, then?: 'executed' | 'outcome_unknown') =>
          inTx(ownerId, async (client) => {
            await approveActionRequest(client, workspaceId, {
              actionRequestId: id,
              approverPrincipalId: ownerId,
              approverRole: 'owner',
            });
            if (then === 'executed') {
              await client.query(
                `update action_requests set status = 'executed'
                  where workspace_id = $1 and id = $2`,
                [workspaceId, id],
              );
            } else if (then === 'outcome_unknown') {
              await client.query(
                `update action_requests
                    set status = 'failed', failure_kind = 'outcome_unknown', failed_at = now()
                  where workspace_id = $1 and id = $2`,
                [workspaceId, id],
              );
            }
          });

        it('a later segment asking again gets the request its chain made back — waiting or run, whatever key its Worker makes up; with other params, or what another delegation asked, it is a new request', async () => {
          const person = await newMember('owner');
          const first = await delegateGated(person);
          const waiting = await ask(first, 'h1');
          const ran = await ask(first, 'h2');
          await approve(ran.id, 'executed');
          const other = await delegateGated(person);
          const othersRequest = await ask(other, 'h4');
          await handOffAndDeliver(first, ['Restart the rest']);
          const second = await continued(first);

          expect(await ask(second, 'h1')).toMatchObject({
            id: waiting.id,
            status: 'pending_approval',
          });
          expect(await ask(second, 'h1', `made-up-${randomUUID()}`)).toMatchObject({
            id: waiting.id,
          });
          expect(await ask(second, 'h2')).toMatchObject({ id: ran.id, status: 'executed' });
          expect(await requestsOf(second.taskId, second.workerRunId)).toEqual([]);

          const fresh = await ask(second, 'h5');
          const notTheChains = await ask(second, 'h4');
          expect(fresh.status).toBe('pending_approval');
          expect(notTheChains).toMatchObject({ status: 'pending_approval' });
          expect(notTheChains.id).not.toBe(othersRequest.id);
          expect(
            (await requestsOf(second.taskId, second.workerRunId)).map((request) => request.id),
          ).toEqual([fresh.id, notTheChains.id]);

          // The third segment gets back what either segment before it asked.
          await handOffAndDeliver(second, ['Restart h6']);
          const third = await continued(second);
          expect(await ask(third, 'h5')).toMatchObject({ id: fresh.id });
          expect(await ask(third, 'h1')).toMatchObject({ id: waiting.id });
          expect(await requestsOf(third.taskId, third.workerRunId)).toEqual([]);
        });

        it('a request of its chain whose outcome is unknown is given back, and the chain asks for nothing else of that Operation: refused, and audited against the Task', async () => {
          const person = await newMember('owner');
          const first = await delegateGated(person);
          const unknown = await ask(first, 'h1');
          await approve(unknown.id, 'outcome_unknown');
          await handOffAndDeliver(first, ['Restart the rest']);
          const second = await continued(first);

          expect(await ask(second, 'h1')).toMatchObject({
            id: unknown.id,
            status: 'failed',
            failureKind: 'outcome_unknown',
          });
          await expect(ask(second, 'h2')).rejects.toBeInstanceOf(ActionInDoubtError);
          expect(await requestsOf(second.taskId, second.workerRunId)).toEqual([]);
          // Another Operation is not held back.
          expect(
            await dispatchCapability(
              { pool },
              { channel: 'handle', claims: second.claims },
              'request_action',
              { gatekeeperId: gateId, operation: DRAIN_HOST.name, params: { host: 'h1' } },
            ),
          ).toMatchObject({ status: 'pending_approval' });
          const refusals = await inTx(ownerId, (client) =>
            queryAudit(client, workspaceId, {
              resourceType: 'task',
              resourceId: second.taskId,
              action: 'request_action',
            }),
          );
          expect(refusals.map((row) => row.payload)).toContainEqual(
            expect.objectContaining({
              outcome: 'refused',
              refusal: {
                code: 'action_in_doubt',
                status: 409,
                inDoubtActionRequestId: unknown.id,
              },
            }),
          );
        });

        it('one its chain made that was rejected, expired or withdrawn is asked again as a new request, which waits for approval again', async () => {
          const person = await newMember('owner');
          const first = await delegateGated(person);
          const rejected = await ask(first, 'h1');
          const expired = await ask(first, 'h2');
          const withdrawn = await ask(first, 'h3');
          await inTx(ownerId, async (client) => {
            await rejectActionRequest(client, workspaceId, {
              actionRequestId: rejected.id,
              approverPrincipalId: ownerId,
              approverRole: 'owner',
            });
            await expireActionRequest(client, workspaceId, expired.id);
            await withdrawActionRequest(client, workspaceId, withdrawn.id);
          });
          await handOffAndDeliver(first, ['Restart the rest']);
          const second = await continued(first);

          const again = [await ask(second, 'h1'), await ask(second, 'h2'), await ask(second, 'h3')];
          for (const request of again) expect(request.status).toBe('pending_approval');
          expect(
            (await requestsOf(second.taskId, second.workerRunId)).map((request) => request.id),
          ).toEqual(again.map((request) => request.id));
        });

        it('inside one segment nothing changes: what it asks again after its own request ran is a new request; the newest of a chain’s requests is the one given back', async () => {
          const person = await newMember('owner');
          const first = await delegateGated(person);
          const ran = await ask(first, 'h1');
          await approve(ran.id, 'executed');
          const again = await ask(first, 'h1');
          expect(again.id).not.toBe(ran.id);
          expect(again.status).toBe('pending_approval');
          await handOffAndDeliver(first, ['Restart the rest']);
          const second = await continued(first);

          expect(await ask(second, 'h1')).toMatchObject({ id: again.id });
          const own = await ask(second, 'h7');
          await approve(own.id, 'executed');
          const ownAgain = await ask(second, 'h7');
          expect(ownAgain.id).not.toBe(own.id);
          expect(ownAgain.status).toBe('pending_approval');
        });

        it('a person who can no longer act on the gate is refused as any new request is, not given back what the chain asked', async () => {
          const person = await newMember('owner');
          const first = await delegateGated(person);
          const waiting = await ask(first, 'h1');
          await handOffAndDeliver(first, ['Restart the rest']);
          const second = await continued(first);
          await dispatchCapability({ pool }, human(person, 'owner'), 'set_agent_profile', {
            excludedGatekeepers: [gateId],
          });

          await expect(ask(second, 'h1')).rejects.toBeInstanceOf(ActionRequestDeniedError);
          const made = await requestsOf(second.taskId, second.workerRunId);
          expect(made).toHaveLength(1);
          expect(made[0]?.status).toBe('denied');
          expect(made[0]?.id).not.toBe(waiting.id);
        });

        /** A Task `segment`'s Worker starts (the gated definition), as a segment of its own. */
        async function started(segment: { claims: HandleClaims }) {
          const child = (await dispatchCapability(
            { pool },
            { channel: 'handle', claims: segment.claims },
            'invoke_worker',
            {
              definitionId: gatedDefinitionId,
              version: 1,
              input: { question: 'Restart a host' },
              wait: false,
            },
          )) as { id: string };
          return segmentOf(child.id);
        }

        it('what a Task a segment started asked is the segment’s, as W3-3b counts it: shown to the next segment, given back to it and to a Task it starts, and an unknown outcome among it holds that Operation back for both', async () => {
          const person = await newMember('owner');
          const first = await delegateGated(person);
          await restart(first, 'h0');
          const firstChild = await started(first);
          const waiting = await ask(firstChild, 'h1');
          const unknown = await ask(firstChild, 'h2');
          await approve(unknown.id, 'outcome_unknown');
          await handOffAndDeliver(first, ['Restart the rest']);
          const second = await continued(first);

          const madeByFirst = [
            ...(await requestsOf(first.taskId, first.workerRunId)),
            ...(await requestsOf(firstChild.taskId, firstChild.workerRunId)),
          ];
          expect(madeByFirst).toHaveLength(3);
          expect((await shownTo(second, person))?.actionRequests).toEqual(madeByFirst);

          expect(await ask(second, 'h1')).toMatchObject({ id: waiting.id });
          const secondChild = await started(second);
          expect(await ask(secondChild, 'h1')).toMatchObject({ id: waiting.id });
          expect(await ask(secondChild, 'h2')).toMatchObject({
            id: unknown.id,
            failureKind: 'outcome_unknown',
          });
          await expect(ask(secondChild, 'h3')).rejects.toBeInstanceOf(ActionInDoubtError);
          await expect(ask(second, 'h3')).rejects.toBeInstanceOf(ActionInDoubtError);
          expect(await requestsOf(secondChild.taskId, secondChild.workerRunId)).toEqual([]);
          expect(await requestsOf(second.taskId, second.workerRunId)).toEqual([]);
          // The refusal is audited against the Task whose Worker asked.
          const refusals = await inTx(ownerId, (client) =>
            queryAudit(client, workspaceId, {
              resourceType: 'task',
              resourceId: secondChild.taskId,
              action: 'request_action',
            }),
          );
          expect(refusals.map((row) => row.payload)).toContainEqual(
            expect.objectContaining({
              outcome: 'refused',
              refusal: expect.objectContaining({
                code: 'action_in_doubt',
                inDoubtActionRequestId: unknown.id,
              }),
            }),
          );
          // Within one segment nothing is given back across its Tasks: each Worker asks under its
          // own key, as before. (Another Operation: the unknown restart holds restarts back.)
          const drain = (segment: { claims: HandleClaims }) =>
            dispatchCapability(
              { pool },
              { channel: 'handle', claims: segment.claims },
              'request_action',
              { gatekeeperId: gateId, operation: DRAIN_HOST.name, params: { host: 'h7' } },
            ) as Promise<Asked>;
          const drained = await drain(second);
          const drainedByChild = await drain(secondChild);
          expect(drainedByChild.status).toBe('pending_approval');
          expect(drainedByChild.id).not.toBe(drained.id);
        });

        it('what the chain asked of another gate is not given back for this one, nor holds it back, though the Operation has the same name', async () => {
          const person = await newMember('owner');
          const first = await delegateGated(person);
          const otherGate = await inTx(ownerId, async (client) => {
            const activity = await startActivity(client, workspaceId, {
              kind: 'test.connection',
              principalId: ownerId,
            });
            const { gatekeeperId } = await registerGatekeeper(client, workspaceId, {
              name: `other-gate-${randomUUID().slice(0, 8)}`,
              transportKind: 'http',
              target: 'other-gate',
              endpoint: 'http://other-gate.invalid:8080',
              activityId: activity.id,
              registeredBy: { id: ownerId, kind: 'human' },
            });
            return gatekeeperId;
          });
          // The first segment asked the other gate to restart h1 (waiting) and h2 (outcome
          // unknown), under the same Operation name.
          await asAdmin((client) =>
            client.query(
              `insert into action_requests (workspace_id, gatekeeper_id, action_kind, blast_radius,
                                            on_behalf_of, actor_runtime, parent_worker_run_id,
                                            params, policy_decision, status, failure_kind,
                                            failed_at)
               values ($1, $2, $3, 'low', $4, 'worker', $5, '{"host":"h1"}', 'require_approval',
                       'pending_approval', null, null),
                      ($1, $2, $3, 'low', $4, 'worker', $5, '{"host":"h2"}', 'require_approval',
                       'failed', 'outcome_unknown', now())`,
              [workspaceId, otherGate, RESTART_HOST.name, person, first.workerRunId],
            ),
          );
          await handOffAndDeliver(first, ['Restart the rest']);
          const second = await continued(first);

          const asked = await ask(second, 'h1');
          expect(asked.status).toBe('pending_approval');
          expect(
            (await requestsOf(second.taskId, second.workerRunId)).map((request) => request.id),
          ).toEqual([asked.id]);
        });

        it('a Worker asking again under its own key gets its own request back first, even once a request of the segments before it turned out unknown', async () => {
          const person = await newMember('owner');
          const first = await delegateGated(person);
          const pending = await ask(first, 'h1');
          await handOffAndDeliver(first, ['Restart the rest']);
          const second = await continued(first);
          const key = `own-${randomUUID()}`;
          const own = await ask(second, 'h5', key);
          expect(own.status).toBe('pending_approval');
          await approve(pending.id, 'outcome_unknown');

          expect(await ask(second, 'h5', key)).toMatchObject({ id: own.id });
          await expect(ask(second, 'h6')).rejects.toBeInstanceOf(ActionInDoubtError);
        });
      });
    });
    describe('W3-4: what a reader sees of a chain', () => {
      type Segment = {
        taskId: string;
        status: string;
        tokenBudget: number | null;
        tokensUsed: number;
        tokensCounted: number;
        handoff?: { state: string; nearLine?: boolean; reason?: string };
        next?: { kind: string; taskId?: string; reason?: string };
      };
      type Read = {
        continuedFrom?: string;
        continuedBy?: string;
        chain?: { segments: Segment[] };
      };
      const read = (person: string, taskId: string) =>
        dispatchCapability({ pool }, human(person, 'owner'), 'get_task', {
          taskId,
        }) as Promise<Read>;
      const listed = async (person: string) =>
        (
          (await dispatchCapability({ pool }, human(person, 'owner'), 'list_tasks', {
            limit: 100,
          })) as { items: (Read & { id: string })[] }
        ).items;

      it('every segment reads the whole chain, first to last: each one’s usage, counted amount and budget, the judgment of its handoff, and what came after it', async () => {
        const person = await newMember('owner');
        const elsewhere = await delegate(person, 'owner');
        const first = await delegateGated(person);
        await readHosts(first, { rack: 'r1' });
        // Re-read input counts at a tenth (967 stage 2): the first segment's counted amount is not
        // what it used.
        await ingest([{ ...usage(first.claims, 0), cacheReadTokens: 10_000 }]);
        await handOffAndDeliver(first, ['Read rack r2']);
        const second = await continued(first);

        // While the second segment runs, nothing is decided after it.
        expect((await read(person, second.taskId)).chain?.segments).toEqual([
          expect.objectContaining({
            taskId: first.taskId,
            next: { kind: 'continued', taskId: second.taskId },
          }),
          {
            taskId: second.taskId,
            status: 'running',
            tokenBudget: 200_000,
            tokensUsed: 0,
            tokensCounted: 0,
            createdAt: expect.any(String),
          },
        ]);

        await readHosts(second, { rack: 'r2' });
        await handOffAndDeliver(second, ['Read rack r3']);
        const third = await continued(second);
        // The third made no gate call: no progress, and the chain ends there.
        await handOffAndDeliver(third, ['Read rack r4']);
        expect(await successorOf(third.taskId)).toBeNull();

        const judgedNear = {
          state: 'judged',
          nearLine: true,
          reason: expect.stringMatching(/^(budget_share|recent_calls)$/),
        };
        for (const segment of [first, second, third]) {
          const { chain } = await read(person, segment.taskId);
          expect(chain?.segments).toEqual([
            {
              taskId: first.taskId,
              status: 'completed',
              tokenBudget: 100_000,
              tokensUsed: 90_000,
              tokensCounted: 81_000,
              createdAt: expect.any(String),
              handoff: judgedNear,
              next: { kind: 'continued', taskId: second.taskId },
            },
            expect.objectContaining({
              taskId: second.taskId,
              status: 'completed',
              handoff: judgedNear,
              next: { kind: 'continued', taskId: third.taskId },
            }),
            expect.objectContaining({
              taskId: third.taskId,
              status: 'completed',
              handoff: judgedNear,
              next: { kind: 'not_continued', reason: 'no_progress' },
            }),
          ]);
        }
        // Another delegation of the same person is no part of it.
        expect((await read(person, elsewhere.taskId)).chain).toBeUndefined();

        // list_tasks: each row names the Task it continues and the one that continues it.
        const rows = new Map((await listed(person)).map((row) => [row.id, row]));
        expect(rows.get(first.taskId)).toMatchObject({ continuedBy: second.taskId });
        expect(rows.get(first.taskId)).not.toHaveProperty('continuedFrom');
        expect(rows.get(second.taskId)).toMatchObject({
          continuedFrom: first.taskId,
          continuedBy: third.taskId,
        });
        expect(rows.get(third.taskId)).toMatchObject({ continuedFrom: second.taskId });
        expect(rows.get(third.taskId)).not.toHaveProperty('continuedBy');
        expect(rows.get(elsewhere.taskId)).not.toHaveProperty('continuedFrom');
        expect(rows.get(elsewhere.taskId)).not.toHaveProperty('continuedBy');
        // The chain itself is get_task's only.
        expect(rows.get(second.taskId)).not.toHaveProperty('chain');
      });

      it('one Task that handed off reads as a chain of one: a handoff waiting for its judgment, one judged not near, and one the platform did not continue, with why', async () => {
        const person = await newMember('owner');
        const waiting = await delegate(person, 'owner');
        await handOff(waiting, ['The rest']);
        expect((await read(person, waiting.taskId)).chain?.segments).toEqual([
          expect.objectContaining({ taskId: waiting.taskId, handoff: { state: 'pending' } }),
        ]);
        expect((await read(person, waiting.taskId)).chain?.segments[0]).not.toHaveProperty('next');

        const far = await delegate(person, 'owner');
        await handOff(far, ['The rest'], false);
        await deliver(far.taskId);
        const [farSegment] = (await read(person, far.taskId)).chain?.segments ?? [];
        expect(farSegment).toMatchObject({
          taskId: far.taskId,
          handoff: { state: 'judged', nearLine: false, reason: 'not_near' },
        });
        expect(farSegment).not.toHaveProperty('next');

        await setQuota('task.max_continuations', 0);
        try {
          const off = await delegate(person, 'owner');
          await handOff(off, ['Everything']);
          await deliver(off.taskId);
          expect((await read(person, off.taskId)).chain?.segments).toEqual([
            expect.objectContaining({
              taskId: off.taskId,
              handoff: expect.objectContaining({ state: 'judged', nearLine: true }),
              // The limit it ran into, as audited: 0 reads as continuations turned off.
              next: { kind: 'not_continued', reason: 'continuations', maxContinuations: 0 },
            }),
          ]);

          // A limit above 0 that ran out reads with that limit; the segment it continued, without.
          await setQuota('task.max_continuations', 1);
          const once = await delegate(person, 'owner');
          await handOffAndDeliver(once, ['More']);
          const again = await continued(once);
          await handOffAndDeliver(again, ['Still more']);
          expect((await read(person, again.taskId)).chain?.segments).toEqual([
            expect.objectContaining({
              taskId: once.taskId,
              next: { kind: 'continued', taskId: again.taskId },
            }),
            expect.objectContaining({
              taskId: again.taskId,
              next: { kind: 'not_continued', reason: 'continuations', maxContinuations: 1 },
            }),
          ]);
        } finally {
          await setQuota('task.max_continuations', 3);
        }

        // A Task that handed nothing off has no chain to read.
        const plain = await delegate(person, 'owner');
        expect((await read(person, plain.taskId)).chain).toBeUndefined();
      });
    });
  },
);
