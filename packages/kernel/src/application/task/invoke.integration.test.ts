import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IllegalTransition } from '@nexttime/shared';
import type { CapabilityScope, HandleClaims, Role } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type { PoolLike } from '../../adapters/db/pool.js';
import {
  type TaskSpawnInput,
  type TaskSpawnOutcome,
  type TaskSupervisorClientPort,
  TaskSupervisorError,
  type TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import { setAgentProfile } from '../../governance/agent-profile/index.js';
import {
  type IssuedHandle,
  entryScope,
  generateEphemeralHandleKeyPair,
  grantCapability,
  issueHandle,
  revokeCapabilityGrant,
} from '../../governance/capability/index.js';
import { registerGatekeeper } from '../../governance/gatekeepers/registry.js';
import { withAdminClient } from '../gateway/auth.js';
import { fixtureApiKeyHash } from '../gateway/traversal-fixture.js';
import { composeSystemPrompt, updatePlatformSettings } from '../platform/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { invokeWorker, prepareWorkerInvocation } from './invoke.js';
import {
  completeTaskWithResult,
  failTaskAndReapWorkerRuns,
  failTaskRow,
  reactToSupervisorStatus,
  readTaskRow,
  readWorkerRunRow,
} from './lifecycle.js';
import { TaskReaperCandidateErrors, runTaskReaper } from './reaper.js';
import type { TaskRuntimeDeps } from './runtime.js';
import {
  cancelTaskRow,
  recordWorkerRunUsage,
  stopTerminatedWorkerRunContainers,
  terminateTask,
} from './service.js';
import { spawnWorkerRun } from './spawn.js';
import {
  GoalStepClosedError,
  InvokeWorkerAttenuationError,
  InvokeWorkerDefinitionNotEnabledError,
  QuotaExceededError,
} from './types.js';
import type { TaskRow } from './types.js';

/**
 * application/task/invoke.integration.test: DB-gated (real Postgres; auto-skip without
 * DATABASE_URL) end-to-end tests for `invoke_worker`'s full flow, using a fake, in-memory
 * `TaskSupervisorClientPort` (no real Docker/worker-supervisor) — docs/development-tasks.md S2.7
 * "unit with fakes (supervisor client, clock)". Covers: depth-4 rejection, attenuation rejection,
 * wait=true timeout, requeue-once, terminate revokes Handle, and budget 100% → failed:
 * budget_exhausted.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
/** The test WorkerDefinition's own `systemPrompt` — P-A2 composes the container's prompt out
 *  of this plus the platform's `instanceInstructions`. */
const DEFINITION_SYSTEM_PROMPT = 'You are a plain worker.';

/** In-memory `TaskSupervisorClientPort` — every spawn "succeeds" immediately and starts
 *  `running`; tests mutate `.statuses` directly to simulate exit/failure/timeout. */
class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly spawnCalls: TaskSpawnInput[] = [];
  readonly terminated: string[] = [];
  readonly statuses = new Map<string, TaskSupervisorStatus>();

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    this.spawnCalls.push(input);
    const containerId = `container-${input.workerRunId}`;
    this.statuses.set(input.workerRunId, {
      workerRunId: input.workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId,
      ip: '198.51.100.10',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.10' };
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

  setStatus(workerRunId: string, patch: Partial<TaskSupervisorStatus>): void {
    const existing = this.statuses.get(workerRunId);
    if (!existing) throw new Error(`no status seeded for ${workerRunId}`);
    this.statuses.set(workerRunId, { ...existing, ...patch });
  }
}

describe.runIf(DATABASE_URL !== undefined)('invoke_worker — integration (real Postgres)', () => {
  let pool: Pool;
  let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
  let workspaceId: string;
  let ownerId: string;
  let workerDefinitionId: string;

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

  async function adminInsertPrincipal(role: string, displayName: string): Promise<string> {
    const id = randomUUID();
    await withWorkspace(
      pool,
      { workspaceId, principalId: id },
      async (client) => {
        await client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', $3, $4)",
          [workspaceId, id, role, displayName],
        );
      },
      { skipRoleSwitch: true },
    );
    return id;
  }

  async function inTx<T>(principalId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return withWorkspace(pool, { workspaceId, principalId }, fn);
  }

  async function insertSession(
    kind: string,
    principalId: string,
    onBehalfOf: string,
  ): Promise<string> {
    return inTx(principalId, async (client) => {
      const result = await client.query<{ id: string }>(
        `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
         values ($1, $2, $3, $4, 'active') returning id`,
        [workspaceId, principalId, kind, onBehalfOf],
      );
      const id = result.rows[0]?.id;
      if (!id) throw new Error('failed to insert session');
      return id;
    });
  }

  /** `role`: the role of the Principal the session acts for, as the fixture created it — what
   *  the Handle is issued under (legacy 702). */
  async function issueTestHandle(
    sessionId: string,
    role: Role,
    scope: CapabilityScope,
    ttlSeconds = 3600,
  ): Promise<IssuedHandle> {
    return inTx(ownerId, (client) =>
      issueHandle(client, {
        sessionId,
        scope,
        ttlSeconds,
        privateKey,
        basis: { kind: 'role', role, credential: null },
      }),
    );
  }

  function claimsFromIssued(issued: IssuedHandle): HandleClaims {
    return {
      ws: issued.workspaceId,
      sid: issued.sessionId,
      obo: issued.onBehalfOf,
      scope: issued.scope,
      jti: issued.jti,
      iat: Math.floor(issued.issuedAt.getTime() / 1000),
      exp: Math.floor(issued.expiresAt.getTime() / 1000),
      ...(issued.parentJti !== undefined ? { par: issued.parentJti } : {}),
    };
  }

  /** Publishes a `kind='worker'` WorkerDefinition and returns its `{definitionId, version}`. */
  async function publishWorkerDef(
    content: Record<string, unknown>,
  ): Promise<{ id: string; version: number }> {
    const proposed = await inTx(ownerId, (client) =>
      proposeWorkerDefinition(client, workspaceId, ownerId, {
        origin: 'human',
        kind: 'worker',
        definition: content,
      }),
    );
    await inTx(ownerId, (client) =>
      publishWorkerDefinition(client, workspaceId, ownerId, {
        definitionId: proposed.id,
        version: proposed.version,
      }),
    );
    return { id: proposed.id, version: proposed.version };
  }

  function deps(
    supervisorClient: FakeTaskSupervisorClient,
    overrides: Partial<TaskRuntimeDeps> = {},
  ): TaskRuntimeDeps {
    return { pool, privateKey, supervisorClient, ...overrides };
  }

  beforeAll(async () => {
    pool = createPool();
    await runMigrations(pool, MIGRATIONS_DIR);
    const keyPair = await generateEphemeralHandleKeyPair();
    privateKey = keyPair.privateKey;

    workspaceId = await adminInsertWorkspace('invoke-worker-integration-test');
    ownerId = await adminInsertPrincipal('owner', 'owner');

    const definition = await publishWorkerDef({ systemPrompt: DEFINITION_SYSTEM_PROMPT });
    workerDefinitionId = definition.id;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('invoke_worker (wait=false) spawns a running Task + WorkerRun via the supervisor', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();

    const result = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: { foo: 'bar' }, wait: false },
      deps(supervisorClient),
    );

    expect(result.status).toBe('running');
    expect(supervisorClient.spawnCalls).toHaveLength(1);
    expect(supervisorClient.spawnCalls[0]?.workspaceId).toBe(workspaceId);

    const task = await inTx(ownerId, (client) => readTaskRow(client, workspaceId, result.taskId));
    expect(task?.status).toBe('running');
    const workerRun = await inTx(ownerId, (client) =>
      readWorkerRunRow(client, workspaceId, result.workerRunId),
    );
    expect(workerRun?.status).toBe('running');
    expect(workerRun?.depth).toBe(1);
    expect(workerRun?.activityId).not.toBeNull();
  });

  it('legacy 712: a person’s own invoke_worker (the human channel) starts a Worker only while the API key it came with is live — refused (credential_revoked) without one: no container is asked for, and no Task is written (legacy 1118 reads the key by the hash presented before it writes one)', async () => {
    const personId = await adminInsertPrincipal('owner', 'owner-712');
    const call = () =>
      invokeWorker(
        workspaceId,
        {
          principalId: personId,
          channel: 'human',
          credential: {
            kind: 'api_key',
            principalId: personId,
            apiKeyHash: fixtureApiKeyHash(personId),
          },
        },
        { definitionId: workerDefinitionId, version: 1, input: { foo: 'bar' }, wait: false },
        deps(supervisorClient),
      );
    const supervisorClient = new FakeTaskSupervisorClient();

    await expect(call()).rejects.toMatchObject({
      name: 'HandleIssuanceError',
      code: 'credential_revoked',
    });
    expect(supervisorClient.spawnCalls).toHaveLength(0);
    const refused = await withAdminClient(pool, (client) =>
      client.query<{ status: string; failure_reason: string | null }>(
        'select status, failure_reason from tasks where workspace_id = $1 and on_behalf_of = $2',
        [workspaceId, personId],
      ),
    );
    expect(refused.rows).toEqual([]);

    await withAdminClient(pool, (client) =>
      client.query('update principals set api_key_hash = $3 where workspace_id = $1 and id = $2', [
        workspaceId,
        personId,
        fixtureApiKeyHash(personId),
      ]),
    );
    const started = await call();
    expect(started.status).toBe('running');
    expect(supervisorClient.spawnCalls).toHaveLength(1);
  });

  it('rejects the 4th derivation level with a readable depth_exceeded error — S2.7 acceptance', async () => {
    // Seed a WorkerRun already at depth 3 (the platform ceiling) with its own session/Handle —
    // invoking from it would derive depth 4.
    const deepSessionId = await insertSession('worker_run', ownerId, ownerId);
    const deepHandle = await issueTestHandle(deepSessionId, 'owner', {
      capabilities: ['get_object', 'invoke_worker'],
      resources: {},
    });
    const taskId = await inTx(ownerId, async (client) => {
      const result = await client.query<{ id: string }>(
        `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id, worker_definition_version)
         values ($1, 'running', $2, $3, 1) returning id`,
        [workspaceId, ownerId, workerDefinitionId],
      );
      return result.rows[0]?.id as string;
    });
    await inTx(ownerId, (client) =>
      client.query(
        `insert into worker_runs (workspace_id, status, task_id, session_id, depth, attempt)
         values ($1, 'running', $2, $3, 3, 1)`,
        [workspaceId, taskId, deepSessionId],
      ),
    );

    const supervisorClient = new FakeTaskSupervisorClient();
    const err = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(deepHandle) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      deps(supervisorClient),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(QuotaExceededError);
    expect((err as InstanceType<typeof QuotaExceededError>).code).toBe('depth_exceeded');
    expect((err as Error).message).toMatch(/depth/i);
    expect(supervisorClient.spawnCalls).toHaveLength(0);
  });

  /** A GoalRun, one StepRun and its attempt's Task running on `stepSessionId`'s WorkerRun — the
   *  advancer's rows (GO2), seeded directly with the guards off. The attempt Task holds
   *  `attemptTokenBudget` of the goal's `goalMaxTokens` (100000) and has used
   *  `attemptTokensUsed` (0). */
  const seedGoalStepWorker = (
    stepOwnerId: string,
    stepSessionId: string,
    options: {
      readonly goalStatus?: 'running' | 'cancelling';
      readonly stepStatus?: 'running' | 'cancelled';
      readonly attemptTokenBudget?: number | null;
      readonly attemptTokensUsed?: number;
      readonly goalMaxTokens?: number;
    } = {},
  ) =>
    withWorkspace(
      pool,
      { workspaceId, principalId: stepOwnerId },
      async (client) => {
        await client.query('set local session_replication_role = replica');
        const goal = await client.query<{ id: string }>(
          `insert into goal_runs (workspace_id, status, on_behalf_of, statement, current_revision,
             confirmed_at, budget_max_tokens, budget_max_steps, budget_max_revisions,
             budget_max_wall_clock_seconds)
           values ($1, $3, $2, 'a goal', 2, now(), $4, 10, 5, 3600) returning id`,
          [
            workspaceId,
            stepOwnerId,
            options.goalStatus ?? 'running',
            options.goalMaxTokens ?? 100_000,
          ],
        );
        const goalRunId = goal.rows[0]?.id as string;
        for (const revision of [1, 2]) {
          await client.query(
            `insert into plan_revisions (workspace_id, goal_run_id, revision, based_on_revision,
               status, plan, proposed_by, decided_by, decided_at)
             values ($1, $2, $3, $4, 'accepted', '{"steps":[{"key":"s"}]}', $5, $5, now())`,
            [workspaceId, goalRunId, revision, revision === 1 ? null : revision - 1, stepOwnerId],
          );
        }
        const step = await client.query<{ id: string }>(
          `insert into step_runs (workspace_id, goal_run_id, step_key, introduced_in_revision,
             status, attempt_count, ended_at)
           values ($1, $2, 's', 1, $3, 1, case when $3 = 'running' then null else now() end)
           returning id`,
          [workspaceId, goalRunId, options.stepStatus ?? 'running'],
        );
        const stepRunId = step.rows[0]?.id as string;
        const task = await client.query<{ id: string }>(
          `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
             worker_definition_version, goal_run_id, step_run_id, plan_revision, step_attempt,
             run_config_snapshot, token_budget, tokens_used, tokens_counted)
           values ($1, 'running', $2, $3, 1, $4, $5, 2, 1, '{"definition":{"version":1}}', $6, $7, $7)
           returning id`,
          [
            workspaceId,
            stepOwnerId,
            workerDefinitionId,
            goalRunId,
            stepRunId,
            options.attemptTokenBudget ?? null,
            options.attemptTokensUsed ?? 0,
          ],
        );
        await client.query(
          `insert into worker_runs (workspace_id, status, task_id, session_id, depth, attempt)
           values ($1, 'running', $2, $3, 1, 1)`,
          [workspaceId, task.rows[0]?.id, stepSessionId],
        );
        return { goalRunId, stepRunId, attemptTaskId: task.rows[0]?.id as string };
      },
      { skipRoleSwitch: true },
    );

  it('S11 GO1: a nested child Task runs for its caller’s goal step, without an attempt number of its own', async () => {
    // A principal of its own: this test leaves running Tasks behind, and `ownerId`'s count against
    // the per-user concurrency limit is shared by the whole file (see the P2-6 test below).
    const stepOwnerId = await adminInsertPrincipal('member', 'goal-step');
    // The step's own attempt Task and its Worker (`seedGoalStepWorker`).
    const stepSessionId = await insertSession('worker_run', stepOwnerId, stepOwnerId);
    const stepHandle = await issueTestHandle(stepSessionId, 'member', {
      capabilities: ['get_object', 'invoke_worker'],
      resources: {},
    });
    const seeded = await seedGoalStepWorker(stepOwnerId, stepSessionId);

    const result = await invokeWorker(
      workspaceId,
      { principalId: stepOwnerId, channel: 'handle', claims: claimsFromIssued(stepHandle) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      deps(new FakeTaskSupervisorClient()),
    );

    const child = await inTx(stepOwnerId, async (client) => {
      const rows = await client.query(
        `select goal_run_id, step_run_id, plan_revision, step_attempt, run_config_snapshot
           from tasks where workspace_id = $1 and id = $2`,
        [workspaceId, result.taskId],
      );
      return rows.rows[0];
    });
    expect(child).toEqual({
      goal_run_id: seeded.goalRunId,
      step_run_id: seeded.stepRunId,
      plan_revision: 2,
      step_attempt: null,
      run_config_snapshot: null,
    });

    // An invoke from outside a goal (an entry session) creates a Task outside it.
    const entrySessionId = await insertSession('entry', stepOwnerId, stepOwnerId);
    const entry = await invokeWorker(
      workspaceId,
      {
        principalId: stepOwnerId,
        channel: 'handle',
        claims: claimsFromIssued(await issueTestHandle(entrySessionId, 'member', entryScope())),
      },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      deps(new FakeTaskSupervisorClient()),
    );
    const outside = await inTx(stepOwnerId, (client) =>
      client.query(
        'select goal_run_id, step_run_id from tasks where workspace_id = $1 and id = $2',
        [workspaceId, entry.taskId],
      ),
    );
    expect(outside.rows[0]).toEqual({ goal_run_id: null, step_run_id: null });
  });

  it('S11 GO3a: a nested child Task takes its budget from what its goal has left, then from its caller’s unspent budget (#619 deviation 6, review #493 P2-1), and a closed step takes none (I-G9)', async () => {
    // A principal per case: each leaves an attempt Task and a child running, and they count against
    // the per-user concurrency limit (5).
    const childOf = async (seed: Parameters<typeof seedGoalStepWorker>[2]) => {
      const stepOwnerId = await adminInsertPrincipal('member', 'goal-step-budget');
      const sessionId = await insertSession('worker_run', stepOwnerId, stepOwnerId);
      const handle = await issueTestHandle(sessionId, 'member', {
        capabilities: ['get_object', 'invoke_worker'],
        resources: {},
      });
      const seeded = await seedGoalStepWorker(stepOwnerId, sessionId, seed);
      const supervisor = new FakeTaskSupervisorClient();
      const invoked = invokeWorker(
        workspaceId,
        { principalId: stepOwnerId, channel: 'handle', claims: claimsFromIssued(handle) },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        deps(supervisor),
      );
      return { seeded: { ...seeded, stepOwnerId }, supervisor, invoked };
    };
    /** The step's child Tasks' budgets, its attempt's budget, and the attempt's hand-down audit. */
    const budgetsOf = (seeded: {
      readonly stepOwnerId: string;
      readonly stepRunId: string;
      readonly attemptTaskId: string;
    }) =>
      inTx(seeded.stepOwnerId, async (client) => {
        const children = await client.query<{ id: string; token_budget: string | null }>(
          `select id, token_budget from tasks
            where workspace_id = $1 and step_run_id = $2 and step_attempt is null`,
          [workspaceId, seeded.stepRunId],
        );
        const attempt = await client.query<{ token_budget: string | null }>(
          'select token_budget from tasks where workspace_id = $1 and id = $2',
          [workspaceId, seeded.attemptTaskId],
        );
        const handedDown = await client.query<{ payload: Record<string, unknown> }>(
          `select payload from audit_records
            where workspace_id = $1 and resource_type = 'task' and resource_id = $2
              and action = 'task.budget_handed_down'`,
          [workspaceId, seeded.attemptTaskId],
        );
        return {
          children: children.rows.map((row) => ({
            id: row.id,
            tokenBudget: row.token_budget === null ? null : Number(row.token_budget),
          })),
          attempt: Number(attempt.rows[0]?.token_budget),
          handedDown: handedDown.rows.map((row) => row.payload),
        };
      });

    // The goal's free headroom covers the workspace default (200000): the caller gives nothing.
    const free = await childOf({ goalMaxTokens: 500_000, attemptTokenBudget: 100_000 });
    await free.invoked;
    expect(await budgetsOf(free.seeded)).toMatchObject({
      children: [{ tokenBudget: 200_000 }],
      attempt: 100_000,
      handedDown: [],
    });

    // One nested step whose attempt holds all of a goal smaller than the default — what the advance
    // gives a lone ready step — and has used 20000: its child gets half of the 130000 unspent, and
    // the attempt's budget drops by as much, audited on the attempt.
    const lone = await childOf({
      goalMaxTokens: 150_000,
      attemptTokenBudget: 150_000,
      attemptTokensUsed: 20_000,
    });
    await lone.invoked;
    const loneBudgets = await budgetsOf(lone.seeded);
    expect(loneBudgets).toMatchObject({ children: [{ tokenBudget: 65_000 }], attempt: 85_000 });
    expect(loneBudgets.handedDown).toEqual([
      { childTaskId: loneBudgets.children[0]?.id, tokens: 65_000, tokenBudget: 85_000 },
    ]);

    // Free headroom first, then the caller: 1000 free plus half of the attempt's 99000.
    const mixed = await childOf({ attemptTokenBudget: 99_000 });
    await mixed.invoked;
    expect(await budgetsOf(mixed.seeded)).toMatchObject({
      children: [{ tokenBudget: 50_500 }],
      attempt: 49_500,
    });

    // Nothing free and one unspent token, which the caller keeps: no child Task, and the refusal
    // says why.
    const exhausted = await childOf({ attemptTokenBudget: 100_000, attemptTokensUsed: 99_999 });
    const err = await exhausted.invoked.catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(QuotaExceededError);
    expect((err as InstanceType<typeof QuotaExceededError>).code).toBe('goal_budget_exhausted');
    expect(await budgetsOf(exhausted.seeded)).toMatchObject({ children: [], attempt: 100_000 });
    expect(exhausted.supervisor.spawnCalls).toHaveLength(0);

    // The step was cancelled with its goal: its Worker starts no child.
    const closed = await childOf({ goalStatus: 'cancelling', stepStatus: 'cancelled' });
    await expect(closed.invoked).rejects.toBeInstanceOf(GoalStepClosedError);
    expect((await budgetsOf(closed.seeded)).children).toEqual([]);
    expect(closed.supervisor.spawnCalls).toHaveLength(0);
  });

  it('S11 GO3a (review #493 P2-1): a lone nested step of a 150000-token goal starts a child that runs to its end, what the child did not spend goes back to the attempt (legacy 365), and the goal spends no more than its budget', async () => {
    const stepOwnerId = await adminInsertPrincipal('member', 'goal-step-nested');
    const sessionId = await insertSession('worker_run', stepOwnerId, stepOwnerId);
    const handle = await issueTestHandle(sessionId, 'member', {
      capabilities: ['get_object', 'invoke_worker'],
      resources: {},
    });
    // What the advance gives the one ready step of a goal smaller than the workspace default
    // (200000): all of it.
    const seeded = await seedGoalStepWorker(stepOwnerId, sessionId, {
      goalMaxTokens: 150_000,
      attemptTokenBudget: 150_000,
    });
    const runtimeDeps = deps(new FakeTaskSupervisorClient());
    const child = await invokeWorker(
      workspaceId,
      { principalId: stepOwnerId, channel: 'handle', claims: claimsFromIssued(handle) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      runtimeDeps,
    );
    const goalTasks = () =>
      inTx(stepOwnerId, async (client) => {
        const rows = await client.query<{
          id: string;
          status: string;
          token_budget: string;
          tokens_used: string;
        }>(
          `select id, status, token_budget, tokens_used from tasks
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, seeded.goalRunId],
        );
        return new Map(
          rows.rows.map((row) => [
            row.id,
            {
              status: row.status,
              tokenBudget: Number(row.token_budget),
              tokensUsed: Number(row.tokens_used),
            },
          ]),
        );
      });
    let tasks = await goalTasks();
    expect(tasks.get(child.taskId)).toMatchObject({ status: 'running', tokenBudget: 75_000 });
    expect(tasks.get(seeded.attemptTaskId)).toMatchObject({ tokenBudget: 75_000 });

    const childRun = await inTx(stepOwnerId, (client) =>
      readWorkerRunRow(client, workspaceId, child.workerRunId),
    );
    const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
    configureTaskRuntime(runtimeDeps);
    try {
      // The child spends 70000 of its 75000 and reports its result.
      await inTx(stepOwnerId, (client) =>
        recordWorkerRunUsage(client, workspaceId, childRun?.sessionId as string, {
          usedTokens: 70_000,
          countedTokens: 70_000,
        }),
      );
      await inTx(stepOwnerId, (client) =>
        completeTaskWithResult(client, workspaceId, stepOwnerId, child.taskId, child.workerRunId, {
          summary: 'done',
        }),
      );
      // The 5000 the child did not spend go back to the attempt that lent them (legacy 365) …
      expect((await goalTasks()).get(seeded.attemptTaskId)).toMatchObject({ tokenBudget: 80_000 });
      // … the attempt goes on within the budget it has now …
      await inTx(stepOwnerId, (client) =>
        recordWorkerRunUsage(client, workspaceId, sessionId, {
          usedTokens: 79_999,
          countedTokens: 79_999,
        }),
      );
      expect((await goalTasks()).get(seeded.attemptTaskId)).toMatchObject({ status: 'running' });
      // … and the call that reaches it ends the attempt: its budget is 80000, not 150000.
      await inTx(stepOwnerId, (client) =>
        recordWorkerRunUsage(client, workspaceId, sessionId, { usedTokens: 1, countedTokens: 1 }),
      );
    } finally {
      resetTaskRuntimeForTests();
    }

    tasks = await goalTasks();
    expect(tasks.get(child.taskId)).toMatchObject({ status: 'completed', tokensUsed: 70_000 });
    expect(tasks.get(seeded.attemptTaskId)).toMatchObject({
      status: 'failed',
      tokensUsed: 80_000,
    });
    const spent = [...tasks.values()].reduce((sum, task) => sum + task.tokensUsed, 0);
    expect(spent).toBe(150_000);
    expect(spent).toBeLessThanOrEqual(150_000);
  });

  describe('legacy 971 — a Worker’s child Task outside a goal draws on its caller’s budget, and gives back what it did not spend', () => {
    /** A running Task outside any goal, with its Worker's run on a session whose Handle may
     *  invoke_worker — a principal per case: each leaves Tasks running, which count against the
     *  per-user concurrency limit (5). */
    const seedWorker = async (options: {
      readonly tokenBudget: number | null;
      readonly tokensCounted?: number;
    }) => {
      const principalId = await adminInsertPrincipal('member', 'child-budget');
      const sessionId = await insertSession('worker_run', principalId, principalId);
      const handle = await issueTestHandle(sessionId, 'member', {
        capabilities: ['get_object', 'invoke_worker'],
        resources: {},
      });
      const callerTaskId = await inTx(principalId, async (client) => {
        const task = await client.query<{ id: string }>(
          `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
             worker_definition_version, token_budget, tokens_used, tokens_counted)
           values ($1, 'running', $2, $3, 1, $4, $5, $5) returning id`,
          [
            workspaceId,
            principalId,
            workerDefinitionId,
            options.tokenBudget,
            options.tokensCounted ?? 0,
          ],
        );
        const id = task.rows[0]?.id as string;
        await client.query(
          `insert into worker_runs (workspace_id, status, task_id, session_id, depth, attempt)
           values ($1, 'running', $2, $3, 1, 1)`,
          [workspaceId, id, sessionId],
        );
        return id;
      });
      return { principalId, sessionId, handle, callerTaskId };
    };
    type Worker = Awaited<ReturnType<typeof seedWorker>>;
    const invokeFrom = (worker: Worker, supervisor = new FakeTaskSupervisorClient()) =>
      invokeWorker(
        workspaceId,
        {
          principalId: worker.principalId,
          channel: 'handle',
          claims: claimsFromIssued(worker.handle),
        },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        deps(supervisor),
      );
    /** The caller's budget, its children (what they hold, were lent and gave back) and the
     *  caller's hand-down / hand-back audit, oldest first. */
    const budgetsOf = (worker: Worker) =>
      inTx(worker.principalId, async (client) => {
        const caller = await client.query<{ token_budget: string | null }>(
          'select token_budget from tasks where workspace_id = $1 and id = $2',
          [workspaceId, worker.callerTaskId],
        );
        const children = await client.query<{
          id: string;
          token_budget: string | null;
          budget_lent_by: string | null;
          budget_lent: string;
          budget_returned: string | null;
        }>(
          `select id, token_budget, budget_lent_by, budget_lent, budget_returned from tasks
            where workspace_id = $1 and on_behalf_of = $2 and id <> $3
            order by created_at, id`,
          [workspaceId, worker.principalId, worker.callerTaskId],
        );
        const audit = await client.query<{ action: string; payload: Record<string, unknown> }>(
          `select action, payload from audit_records
            where workspace_id = $1 and resource_type = 'task' and resource_id = $2
              and action in ('task.budget_handed_down', 'task.budget_handed_back')
            order by created_at, id`,
          [workspaceId, worker.callerTaskId],
        );
        const numberOrNull = (value: string | null) => (value === null ? null : Number(value));
        return {
          caller: numberOrNull(caller.rows[0]?.token_budget ?? null),
          children: children.rows.map((row) => ({
            id: row.id,
            tokenBudget: numberOrNull(row.token_budget),
            lentBy: row.budget_lent_by,
            lent: Number(row.budget_lent),
            returned: numberOrNull(row.budget_returned),
          })),
          audit: audit.rows.map((row) => ({ action: row.action, ...row.payload })),
        };
      });

    it('the child takes at most half of what its caller has not spent, the workspace default still caps it, a caller with no budget gives nothing, and one with nothing to give starts no child', async () => {
      // 180000 unspent: the child gets half, and the caller's budget drops by as much, audited on
      // the caller.
      const half = await seedWorker({ tokenBudget: 200_000, tokensCounted: 20_000 });
      await invokeFrom(half);
      const halfBudgets = await budgetsOf(half);
      expect(halfBudgets).toMatchObject({
        caller: 110_000,
        children: [
          { tokenBudget: 90_000, lentBy: half.callerTaskId, lent: 90_000, returned: null },
        ],
      });
      expect(halfBudgets.audit).toEqual([
        {
          action: 'task.budget_handed_down',
          childTaskId: halfBudgets.children[0]?.id,
          tokens: 90_000,
          tokenBudget: 110_000,
        },
      ]);

      // Half of 1000000 is more than the workspace default (200000): the child gets the default.
      const capped = await seedWorker({ tokenBudget: 1_000_000 });
      await invokeFrom(capped);
      expect(await budgetsOf(capped)).toMatchObject({
        caller: 800_000,
        children: [{ tokenBudget: 200_000, lent: 200_000 }],
      });

      // A caller with no budget of its own has none to lend: its child takes the default, as a
      // Task the entry agent starts does, and the caller stays unlimited.
      const unlimited = await seedWorker({ tokenBudget: null });
      await invokeFrom(unlimited);
      expect(await budgetsOf(unlimited)).toEqual({
        caller: null,
        children: [
          {
            id: expect.any(String),
            tokenBudget: 200_000,
            lentBy: null,
            lent: 0,
            returned: null,
          },
        ],
        audit: [],
      });

      // One unspent token, which the caller keeps: no child Task, and the refusal says why.
      const spent = await seedWorker({ tokenBudget: 100_000, tokensCounted: 99_999 });
      const supervisor = new FakeTaskSupervisorClient();
      const err = await invokeFrom(spent, supervisor).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(QuotaExceededError);
      expect((err as InstanceType<typeof QuotaExceededError>).code).toBe('task_budget_exhausted');
      expect(await budgetsOf(spent)).toEqual({ caller: 100_000, children: [], audit: [] });
      expect(supervisor.spawnCalls).toHaveLength(0);
    });

    it('a child that ends — completed, failed or cancelled — gives back what it did not spend of what it was lent; an ended caller takes nothing back, and a child that spent it all has nothing to give', async () => {
      const runtimeDeps = deps(new FakeTaskSupervisorClient());
      const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
      configureTaskRuntime(runtimeDeps);
      try {
        // Completed: lent 100000, spent 30000 — 70000 comes back.
        const completed = await seedWorker({ tokenBudget: 200_000 });
        const child = await invokeFrom(completed);
        const childRun = await inTx(completed.principalId, (client) =>
          readWorkerRunRow(client, workspaceId, child.workerRunId),
        );
        await inTx(completed.principalId, (client) =>
          recordWorkerRunUsage(client, workspaceId, childRun?.sessionId as string, {
            usedTokens: 30_000,
            countedTokens: 30_000,
          }),
        );
        await inTx(completed.principalId, (client) =>
          completeTaskWithResult(
            client,
            workspaceId,
            completed.principalId,
            child.taskId,
            child.workerRunId,
            { summary: 'done' },
          ),
        );
        const completedBudgets = await budgetsOf(completed);
        expect(completedBudgets).toMatchObject({
          caller: 170_000,
          children: [{ tokenBudget: 100_000, lent: 100_000, returned: 70_000 }],
        });
        expect(completedBudgets.audit).toEqual([
          {
            action: 'task.budget_handed_down',
            childTaskId: child.taskId,
            tokens: 100_000,
            tokenBudget: 100_000,
          },
          {
            action: 'task.budget_handed_back',
            childTaskId: child.taskId,
            tokens: 70_000,
            tokenBudget: 170_000,
          },
        ]);

        // Failed with nothing spent: all of it comes back.
        const failed = await seedWorker({ tokenBudget: 200_000 });
        const failedChild = await invokeFrom(failed);
        await inTx(failed.principalId, (client) =>
          failTaskRow(client, workspaceId, failed.principalId, failedChild.taskId, 'worker_failed'),
        );
        expect(await budgetsOf(failed)).toMatchObject({
          caller: 200_000,
          children: [{ returned: 100_000 }],
        });

        // Cancelled: the same.
        const cancelled = await seedWorker({ tokenBudget: 200_000 });
        const cancelledChild = await invokeFrom(cancelled);
        await inTx(cancelled.principalId, (client) =>
          cancelTaskRow(client, workspaceId, cancelled.principalId, cancelledChild.taskId),
        );
        expect(await budgetsOf(cancelled)).toMatchObject({
          caller: 200_000,
          children: [{ returned: 100_000 }],
        });

        // The caller ended first: what it lent stays where it is, and the child records that it
        // gave back nothing.
        const orphaned = await seedWorker({ tokenBudget: 200_000 });
        const orphanedChild = await invokeFrom(orphaned);
        await inTx(orphaned.principalId, (client) =>
          failTaskRow(
            client,
            workspaceId,
            orphaned.principalId,
            orphaned.callerTaskId,
            'worker_failed',
          ),
        );
        await inTx(orphaned.principalId, (client) =>
          failTaskRow(
            client,
            workspaceId,
            orphaned.principalId,
            orphanedChild.taskId,
            'worker_failed',
          ),
        );
        const orphanedBudgets = await budgetsOf(orphaned);
        expect(orphanedBudgets).toMatchObject({ caller: 100_000, children: [{ returned: 0 }] });
        expect(orphanedBudgets.audit.map((entry) => entry.action)).toEqual([
          'task.budget_handed_down',
        ]);

        // The child spent all it held: the budget stop ends it, and nothing comes back.
        const exhausted = await seedWorker({ tokenBudget: 200_000 });
        const exhaustedChild = await invokeFrom(exhausted);
        const exhaustedRun = await inTx(exhausted.principalId, (client) =>
          readWorkerRunRow(client, workspaceId, exhaustedChild.workerRunId),
        );
        await inTx(exhausted.principalId, (client) =>
          recordWorkerRunUsage(client, workspaceId, exhaustedRun?.sessionId as string, {
            usedTokens: 100_000,
            countedTokens: 100_000,
          }),
        );
        expect(await budgetsOf(exhausted)).toMatchObject({
          caller: 100_000,
          children: [{ returned: 0 }],
        });
        expect(
          await inTx(exhausted.principalId, (client) =>
            readTaskRow(client, workspaceId, exhaustedChild.taskId),
          ),
        ).toMatchObject({ status: 'failed', failureReason: 'budget_exhausted' });
      } finally {
        resetTaskRuntimeForTests();
      }
    });

    it('what a Task was lent never changes, and it gives back once, after it ended (task 0019)', async () => {
      const worker = await seedWorker({ tokenBudget: 200_000 });
      const child = await invokeFrom(worker);
      const attempt = (sql: string) =>
        withWorkspace(pool, { workspaceId, principalId: worker.principalId }, (client) =>
          client.query(sql, [workspaceId, child.taskId]),
        ).catch((caught: unknown) => caught);
      expect(
        await attempt('update tasks set budget_lent = 1 where workspace_id = $1 and id = $2'),
      ).toMatchObject({ message: expect.stringMatching(/lent/) });
      expect(
        await attempt('update tasks set budget_returned = 0 where workspace_id = $1 and id = $2'),
      ).toMatchObject({ message: expect.stringMatching(/ended/) });
      await inTx(worker.principalId, (client) =>
        failTaskRow(client, workspaceId, worker.principalId, child.taskId, 'worker_failed'),
      );
      expect(
        await attempt('update tasks set budget_returned = 0 where workspace_id = $1 and id = $2'),
      ).toMatchObject({ message: expect.stringMatching(/once/) });
      expect((await budgetsOf(worker)).children).toMatchObject([{ returned: 100_000 }]);
    });

    // Legacy 967 stage 4: the child's own budget — what its definition declares, held to the
    // workspace's cap, else the default — is what caps what its caller lends it.
    it('a child of a definition that declares a budget is lent up to it, above the workspace default, never past half of what its caller has not spent', async () => {
      const declared = await publishWorkerDef({
        systemPrompt: DEFINITION_SYSTEM_PROMPT,
        tokenBudget: 600_000,
      });
      const invokeDeclared = (worker: Worker) =>
        invokeWorker(
          workspaceId,
          {
            principalId: worker.principalId,
            channel: 'handle',
            claims: claimsFromIssued(worker.handle),
          },
          { definitionId: declared.id, version: declared.version, input: {}, wait: false },
          deps(new FakeTaskSupervisorClient()),
        );

      // Half of 2000000 is 1000000: the child is lent what its definition declares.
      const rich = await seedWorker({ tokenBudget: 2_000_000 });
      await invokeDeclared(rich);
      expect(await budgetsOf(rich)).toMatchObject({
        caller: 1_400_000,
        children: [{ tokenBudget: 600_000, lent: 600_000 }],
      });

      // Half of 400000 is less than it declares: the child is lent the half.
      const poor = await seedWorker({ tokenBudget: 400_000 });
      await invokeDeclared(poor);
      expect(await budgetsOf(poor)).toMatchObject({
        caller: 200_000,
        children: [{ tokenBudget: 200_000, lent: 200_000 }],
      });

      // A caller with no budget lends nothing: the child takes what its definition declares.
      const unlimited = await seedWorker({ tokenBudget: null });
      await invokeDeclared(unlimited);
      expect(await budgetsOf(unlimited)).toMatchObject({
        caller: null,
        children: [{ tokenBudget: 600_000, lent: 0 }],
      });
    });
  });

  // Legacy 967 stage 4 (docs/tool-result-and-budget-design-2026-11-27.md §4.5): a Task the entry
  // agent starts takes what its definition declares, held to the workspace's
  // task.max_token_budget; nothing declared, the workspace default, which the cap does not hold.
  describe('legacy 967 stage 4 — a Task starts with the budget its definition declares', () => {
    const budgetOfTaskFrom = async (definition: { id: string; version: number }) => {
      const personId = await adminInsertPrincipal('member', 'declared-budget');
      const sessionId = await insertSession('entry', personId, personId);
      const issued = await issueTestHandle(sessionId, 'member', entryScope());
      const result = await invokeWorker(
        workspaceId,
        { principalId: personId, channel: 'handle', claims: claimsFromIssued(issued) },
        { definitionId: definition.id, version: definition.version, input: {}, wait: false },
        deps(new FakeTaskSupervisorClient()),
      );
      const task = await inTx(personId, (client) =>
        readTaskRow(client, workspaceId, result.taskId),
      );
      return task?.tokenBudget;
    };
    const setMaxTokenBudget = (value: number | null) =>
      withAdminClient(pool, (client) =>
        client.query(
          `insert into quotas (workspace_id, key, value, updated_by)
           values ($1, 'task.max_token_budget', $2::jsonb, $3)
           on conflict (workspace_id, key) do update set value = excluded.value`,
          [workspaceId, JSON.stringify(value), ownerId],
        ),
      );
    const clearMaxTokenBudget = () =>
      withAdminClient(pool, (client) =>
        client.query(
          `delete from quotas where workspace_id = $1 and key = 'task.max_token_budget'`,
          [workspaceId],
        ),
      );

    it('takes what the definition declares in place of the default, below it or above it, up to 2,000,000 by default', async () => {
      const plain = { id: workerDefinitionId, version: 1 };
      const small = await publishWorkerDef({
        systemPrompt: DEFINITION_SYSTEM_PROMPT,
        tokenBudget: 50_000,
      });
      const large = await publishWorkerDef({
        systemPrompt: DEFINITION_SYSTEM_PROMPT,
        tokenBudget: 600_000,
      });
      const huge = await publishWorkerDef({
        systemPrompt: DEFINITION_SYSTEM_PROMPT,
        tokenBudget: 9_000_000,
      });
      expect(await budgetOfTaskFrom(plain)).toBe(200_000);
      expect(await budgetOfTaskFrom(small)).toBe(50_000);
      expect(await budgetOfTaskFrom(large)).toBe(600_000);
      expect(await budgetOfTaskFrom(huge)).toBe(2_000_000);
    });

    it('task.max_token_budget holds what is declared, never the default; null is no cap', async () => {
      const plain = { id: workerDefinitionId, version: 1 };
      const large = await publishWorkerDef({
        systemPrompt: DEFINITION_SYSTEM_PROMPT,
        tokenBudget: 600_000,
      });
      const huge = await publishWorkerDef({
        systemPrompt: DEFINITION_SYSTEM_PROMPT,
        tokenBudget: 9_000_000,
      });
      try {
        await setMaxTokenBudget(100_000);
        expect(await budgetOfTaskFrom(large)).toBe(100_000);
        expect(await budgetOfTaskFrom(plain)).toBe(200_000);
        await setMaxTokenBudget(null);
        expect(await budgetOfTaskFrom(huge)).toBe(9_000_000);
      } finally {
        await clearMaxTokenBudget();
      }
    });
  });

  // P2-6 fix (review job 652a4abc: "quota checks in separate txns, no lock → concurrent invokes
  // exceed maxConcurrentWorkerRunsPerUser"). A fresh principal (not ownerId, which accumulates
  // running Tasks across this whole suite) seeded to exactly one below the default concurrency
  // limit (5) — two truly concurrent invoke_worker calls (Promise.allSettled, not sequential
  // awaits, so the lock is actually exercised) must let exactly one through.
  it('two concurrent invoke_worker calls for the same principal at the concurrency ceiling: exactly one succeeds', async () => {
    const racerId = await adminInsertPrincipal('member', 'racer');

    await inTx(racerId, async (client) => {
      for (let i = 0; i < 4; i += 1) {
        await client.query(
          `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id, worker_definition_version)
           values ($1, 'running', $2, $3, 1)`,
          [workspaceId, racerId, workerDefinitionId],
        );
      }
    });

    const sessionId = await insertSession('entry', racerId, racerId);
    const issued = await issueTestHandle(sessionId, 'member', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);
    const caller = {
      principalId: racerId,
      channel: 'handle' as const,
      claims: claimsFromIssued(issued),
    };

    const [first, second] = await Promise.allSettled([
      invokeWorker(
        workspaceId,
        caller,
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        runtimeDeps,
      ),
      invokeWorker(
        workspaceId,
        caller,
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        runtimeDeps,
      ),
    ]);

    const outcomes = [first, second];
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((fulfilled[0] as PromiseFulfilledResult<unknown>).value).toMatchObject({
      status: 'running',
    });
    const rejectionReason = (rejected[0] as PromiseRejectedResult).reason;
    expect(rejectionReason).toBeInstanceOf(QuotaExceededError);
    expect((rejectionReason as InstanceType<typeof QuotaExceededError>).code).toBe(
      'concurrency_exceeded',
    );
    expect(supervisorClient.spawnCalls).toHaveLength(1); // only the winner ever spawned

    const finalCount = await inTx(racerId, (client) =>
      client.query<{ count: string }>(
        `select count(*)::int as count from tasks
         where workspace_id = $1 and on_behalf_of = $2 and status in ('queued', 'running', 'waiting_approval')`,
        [workspaceId, racerId],
      ),
    );
    expect(Number(finalCount.rows[0]?.count)).toBe(5); // never exceeds the default limit
  });

  it('入口 Handle 请求含 execute 的子 Handle 被拒 — attenuation rejection, no Task row left running', async () => {
    // A gate this workspace has (legacy 302: a published Worker names only Gatekeepers that are
    // there).
    const gatekeeperId = await inTx(ownerId, async (client) => {
      const activity = await client.query<{ id: string }>(
        `insert into activities (workspace_id, kind, status, started_by) values ($1, 'test.invoke-worker', 'running', $2) returning id`,
        [workspaceId, ownerId],
      );
      const gate = await registerGatekeeper(client, workspaceId, {
        name: 'invoke-needs-grant-gate',
        transportKind: 'http',
        target: 'needs-grant-system',
        endpoint: 'https://needs-grant-gate.example.invalid',
        activityId: activity.rows[0]?.id ?? '',
        registeredBy: { id: ownerId, kind: 'human' },
      });
      return gate.gatekeeperId;
    });
    const definition = await publishWorkerDef({
      systemPrompt: 'You are an execute-needing worker.',
      capabilities: ['get_object', '<gate>.<op>:execute'],
      gates: [gatekeeperId],
    });
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope()); // never holds execute-class caps

    const supervisorClient = new FakeTaskSupervisorClient();
    await expect(
      invokeWorker(
        workspaceId,
        { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
        { definitionId: definition.id, version: definition.version, input: {}, wait: false },
        deps(supervisorClient),
      ),
    ).rejects.toThrow(InvokeWorkerAttenuationError);

    expect(supervisorClient.spawnCalls).toHaveLength(0);
  });

  it('wait=true returns {taskId, status} on timeout instead of hanging', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient(); // status stays 'running' forever

    let clockMs = 0;
    const result = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: true, timeout: 1 },
      deps(supervisorClient, {
        now: () => new Date(clockMs),
        sleep: async (ms: number) => {
          clockMs += ms;
        },
      }),
    );

    expect(result.taskId).toBeDefined();
    expect(result.workerRunId).toBeDefined();
    expect(result.status).toBe('running');
  });

  it('requeues once on a non-zero exit, then fails the Task on a second failure', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);

    const spawnResult = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      runtimeDeps,
    );
    const firstWorkerRunId = spawnResult.workerRunId;

    supervisorClient.setStatus(firstWorkerRunId, { status: 'failed', exitCode: 1 });
    await reactToSupervisorStatus(runtimeDeps, workspaceId, ownerId, firstWorkerRunId);

    const taskAfterFirstFailure = await inTx(ownerId, (client) =>
      readTaskRow(client, workspaceId, spawnResult.taskId),
    );
    expect(taskAfterFirstFailure?.status).toBe('running'); // requeued, not failed yet
    expect(taskAfterFirstFailure?.retryCount).toBe(1);
    expect(supervisorClient.spawnCalls).toHaveLength(2); // original + one requeue

    const firstRun = await inTx(ownerId, (client) =>
      readWorkerRunRow(client, workspaceId, firstWorkerRunId),
    );
    expect(firstRun?.status).toBe('terminated');

    const secondWorkerRunId = supervisorClient.spawnCalls[1]?.workerRunId as string;
    expect(secondWorkerRunId).not.toBe(firstWorkerRunId);

    // Second failure — no more retries left.
    supervisorClient.setStatus(secondWorkerRunId, { status: 'failed', exitCode: 1 });
    await reactToSupervisorStatus(runtimeDeps, workspaceId, ownerId, secondWorkerRunId);

    const taskAfterSecondFailure = await inTx(ownerId, (client) =>
      readTaskRow(client, workspaceId, spawnResult.taskId),
    );
    expect(taskAfterSecondFailure?.status).toBe('failed');
    expect(taskAfterSecondFailure?.failureReason).toBe('worker_failed');
    expect(supervisorClient.spawnCalls).toHaveLength(2); // no third spawn
  });

  // R-58 (2026-10-02 review): the crash-retry path. The reaper tick and a `wait:true` poll can react
  // to the same crash at once, and a cancel can land between a reaction's reads and its writes.
  describe('R-58 — crash-retry guards (docs/code-review-2026-10-02.md)', () => {
    async function spawnRunningTask(displayName: string) {
      const principalId = await adminInsertPrincipal('member', displayName);
      const sessionId = await insertSession('entry', principalId, principalId);
      const issued = await issueTestHandle(sessionId, 'member', entryScope());
      const supervisorClient = new FakeTaskSupervisorClient();
      const runtimeDeps = deps(supervisorClient);
      const spawnResult = await invokeWorker(
        workspaceId,
        { principalId, channel: 'handle', claims: claimsFromIssued(issued) },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        runtimeDeps,
      );
      return { principalId, supervisorClient, runtimeDeps, spawnResult };
    }

    async function workerRunCount(principalId: string, taskId: string): Promise<number> {
      return inTx(principalId, async (client) => {
        const result = await client.query<{ n: number }>(
          'select count(*)::int as n from worker_runs where workspace_id = $1 and task_id = $2',
          [workspaceId, taskId],
        );
        return result.rows[0]?.n ?? 0;
      });
    }

    /** Non-terminated WorkerRuns under the Task, with whether each one's Handle is revoked. */
    async function liveRuns(
      principalId: string,
      taskId: string,
    ): Promise<{ id: string; status: string; handleRevoked: boolean }[]> {
      return inTx(principalId, async (client) => {
        const result = await client.query<{ id: string; status: string; revoked: boolean }>(
          `select wr.id, wr.status, (h.revoked_at is not null) as revoked
             from worker_runs wr
             left join capability_handles h
               on h.workspace_id = wr.workspace_id and h.session_id = wr.session_id
            where wr.workspace_id = $1 and wr.task_id = $2 and wr.status <> 'terminated'`,
          [workspaceId, taskId],
        );
        return result.rows.map((row) => ({
          id: row.id,
          status: row.status,
          handleRevoked: row.revoked,
        }));
      });
    }

    /** A supervisor client over `inner` whose `terminate` first runs `hook` once, for `workerRunId`. */
    function terminateHooked(
      inner: FakeTaskSupervisorClient,
      workerRunId: string,
      hook: () => Promise<void>,
      order: 'before' | 'after',
    ): TaskSupervisorClientPort {
      let fired = false;
      return {
        spawn: (input) => inner.spawn(input),
        status: (id) => inner.status(id),
        terminate: async (id) => {
          if (fired || id !== workerRunId) return inner.terminate(id);
          fired = true;
          if (order === 'before') {
            await hook();
            return inner.terminate(id);
          }
          const stopped = await inner.terminate(id);
          await hook();
          return stopped;
        },
      };
    }

    it('two concurrent reactions to the same crashed WorkerRun spawn exactly one retry', async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } = await spawnRunningTask(
        'r58-concurrent-reactions',
      );
      supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });

      await Promise.all([
        reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId),
        reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId),
      ]);

      expect(supervisorClient.spawnCalls).toHaveLength(2); // the original + one retry
      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      expect(task?.status).toBe('running');
      expect(task?.retryCount).toBe(1);
      expect(await workerRunCount(principalId, spawnResult.taskId)).toBe(2);
    });

    it('a reaction that reads the Task after another one claimed the retry leaves the retrying Task running', async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } =
        await spawnRunningTask('r58-late-task-read');
      supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });

      // The late reaction reads the crashed run while it is still live, then its supervisor
      // status call waits until the other reaction has finished, so it reads the Task only after
      // `retry_count` was bumped and the retry spawned. It takes the no-retry branch and must
      // leave the Task alone.
      let lateEntered!: () => void;
      const lateInStatus = new Promise<void>((resolve) => {
        lateEntered = resolve;
      });
      let releaseLate!: () => void;
      const firstDone = new Promise<void>((resolve) => {
        releaseLate = resolve;
      });
      const lateDeps = deps(supervisorClient, {
        supervisorClient: {
          spawn: (input) => supervisorClient.spawn(input),
          terminate: (id) => supervisorClient.terminate(id),
          status: async (id) => {
            lateEntered();
            await firstDone;
            return supervisorClient.status(id);
          },
        },
      });

      const late = reactToSupervisorStatus(
        lateDeps,
        workspaceId,
        principalId,
        spawnResult.workerRunId,
      );
      await lateInStatus;
      await reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId);
      releaseLate();
      await late;

      expect(supervisorClient.spawnCalls).toHaveLength(2); // the original + one retry
      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      expect(task?.status).toBe('running');
      expect(task?.retryCount).toBe(1);
      expect(await workerRunCount(principalId, spawnResult.taskId)).toBe(2);
    });

    it('the reaper duration-limit sweep leaves a Task alone whose crash retry a poll claimed after the scan', async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } =
        await spawnRunningTask('r58-reaper-timeout');
      supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });
      // Past the duration limit, so the reaper's scan picks this run for the timeout path.
      await withAdminClient(pool, (client) =>
        client.query(
          `update worker_runs set started_at = now() - interval '2 hours'
            where workspace_id = $1 and id = $2`,
          [workspaceId, spawnResult.workerRunId],
        ),
      );
      // The reaper stops the container first; a `wait:true` poll reacts to the crash right then,
      // after the scan and before the reaper's own row writes, and claims the retry.
      const reaperDeps = deps(supervisorClient, {
        supervisorClient: terminateHooked(
          supervisorClient,
          spawnResult.workerRunId,
          () =>
            reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId),
          'before',
        ),
      });

      await runTaskReaper(reaperDeps);

      expect(supervisorClient.spawnCalls).toHaveLength(2); // the original + the poll's retry
      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      // Before the fix: failed / timeout, with the retry still running under it on a live Handle.
      expect(task?.status).toBe('running');
      expect(task?.retryCount).toBe(1);
      const live = await liveRuns(principalId, spawnResult.taskId);
      expect(live).toHaveLength(1);
      expect(live[0]?.id).not.toBe(spawnResult.workerRunId);
      expect(live[0]?.handleRevoked).toBe(false);
    });

    it('a cancel whose sweep meets a crash reaction leaves no retry running under the cancelled Task', async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } =
        await spawnRunningTask('r58-cancel-vs-retry');
      supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });
      // The crash reaction runs while `terminateTask` is stopping the crashed run's container.
      const cancelDeps = deps(supervisorClient, {
        supervisorClient: terminateHooked(
          supervisorClient,
          spawnResult.workerRunId,
          () =>
            reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId),
          'before',
        ),
      });

      const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
      configureTaskRuntime(cancelDeps);
      try {
        const cancelled = await terminateTask(workspaceId, principalId, spawnResult.taskId);
        expect(cancelled.status).toBe('cancelled');
      } finally {
        resetTaskRuntimeForTests();
      }

      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      expect(task?.status).toBe('cancelled');
      // Before the fix: the sweep listed only the crashed run, the reaction claimed the retry and
      // spawned it, and the retry ran with a live Handle under the cancelled Task.
      expect(await liveRuns(principalId, spawnResult.taskId)).toEqual([]);
    });

    it("a reaction that sees the supervisor's terminated: requested does not turn the user's cancel into a failure", async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } =
        await spawnRunningTask('r58-cancel-not-failed');
      // The reaction runs right after `terminateTask` stopped the container (the supervisor now
      // reports `terminated: requested`) and before its row write.
      const cancelDeps = deps(supervisorClient, {
        supervisorClient: terminateHooked(
          supervisorClient,
          spawnResult.workerRunId,
          () =>
            reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId),
          'after',
        ),
      });

      const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
      configureTaskRuntime(cancelDeps);
      let returned: TaskRow;
      try {
        returned = await terminateTask(workspaceId, principalId, spawnResult.taskId);
      } finally {
        resetTaskRuntimeForTests();
      }

      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      // Before the fix: failed / terminated, and cancel returned that failure.
      expect(returned.status).toBe('cancelled');
      expect(task?.status).toBe('cancelled');
      expect(task?.failureReason).toBeNull();
    });

    it('spawnWorkerRun waits for a cancel in flight and refuses the cancelled Task', async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } =
        await spawnRunningTask('r58-spawn-for-share');
      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      if (!task) throw new Error('the spawned Task was not found');

      // A cancel's UPDATE, not yet committed.
      const cancelClient = await pool.connect();
      try {
        await cancelClient.query('begin');
        await cancelClient.query(
          `update tasks set status = 'cancelled', cancelled_at = now()
            where workspace_id = $1 and id = $2`,
          [workspaceId, spawnResult.taskId],
        );

        const spawning = spawnWorkerRun(runtimeDeps, workspaceId, {
          task,
          parentWorkerRunId: null,
          depth: 1,
          attempt: 2,
          onBehalfOf: principalId,
          parentAuthority: 'unconstrained',
          parentClaimsForLineage: undefined,
          issuanceBasis: { kind: 'role', role: 'member', credential: null },
          declaredCapabilities: [],
          declaredGates: [],
          definitionName: 'r58-spawn-for-share',
        });
        const outcome = spawning.then(
          () => 'spawned' as const,
          (err: unknown) => err,
        );
        // Commit the cancel once the spawn either finished (no lock: it read the stale `running`)
        // or is waiting on the Task row lock.
        for (;;) {
          const waiting = await pool.query<{ n: number }>(
            `select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`,
          );
          if ((waiting.rows[0]?.n ?? 0) > 0) break;
          const settled = await Promise.race([
            outcome.then(() => true),
            new Promise<false>((resolve) => setTimeout(() => resolve(false), 20)),
          ]);
          if (settled) break;
        }
        await cancelClient.query('commit');

        // Before the fix: the spawn read `running`, created the WorkerRun and started it under the
        // Task the cancel was about to commit.
        expect(await outcome).toBeInstanceOf(IllegalTransition);
      } finally {
        cancelClient.release();
      }
      expect(supervisorClient.spawnCalls).toHaveLength(1); // only the original
      expect(await workerRunCount(principalId, spawnResult.taskId)).toBe(1);
    });

    it('a claimed retry with no Handle to attenuate from fails the Task instead of leaving it running', async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } =
        await spawnRunningTask('r58-retry-no-handle');
      supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });
      await withAdminClient(pool, (client) =>
        client.query(
          'update worker_runs set session_id = null where workspace_id = $1 and id = $2',
          [workspaceId, spawnResult.workerRunId],
        ),
      );

      await reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId);

      expect(supervisorClient.spawnCalls).toHaveLength(1); // no retry spawned
      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      // Before the fix: running, retry_count 1, with no live WorkerRun, forever.
      expect(task?.status).toBe('failed');
      expect(task?.failureReason).toBe('worker_failed');
      expect(await liveRuns(principalId, spawnResult.taskId)).toEqual([]);
    });

    it('legacy 515: a retry the evaluation seal pauses fails the Task with evaluation_paused, not worker_failed', async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } =
        await spawnRunningTask('l515-retry-paused');
      supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });
      // The agents of whom the Task is on behalf are paused between the first start and the retry.
      await withAdminClient(pool, (client) =>
        client.query(
          `insert into eval_seal_holds (workspace_id, principal_id, hits, places)
           values ($1, $2, 3, '{"capabilityResult": 0, "capabilityError": 0, "workerStart": 3}')`,
          [workspaceId, principalId],
        ),
      );
      try {
        await reactToSupervisorStatus(
          runtimeDeps,
          workspaceId,
          principalId,
          spawnResult.workerRunId,
        );

        expect(supervisorClient.spawnCalls).toHaveLength(1); // the retry never reached a container
        const task = await inTx(principalId, (client) =>
          readTaskRow(client, workspaceId, spawnResult.taskId),
        );
        expect(task?.status).toBe('failed');
        expect(task?.failureReason).toBe('evaluation_paused');
        expect(await liveRuns(principalId, spawnResult.taskId)).toEqual([]);
      } finally {
        // A pause is never deleted (worker/0011); it is released.
        await withAdminClient(pool, (client) =>
          client.query(
            `update eval_seal_holds
                set status = 'released', released_at = now(), released_by = $2,
                    release_reason = 'cleared in a test'
              where workspace_id = $1 and principal_id = $2 and status = 'active'`,
            [workspaceId, principalId],
          ),
        );
      }
    });

    /** The scope of `workerRunId`'s own Handle. */
    async function runHandleScope(principalId: string, workerRunId: string) {
      return inTx(principalId, async (client) => {
        const result = await client.query<{ scope: CapabilityScope }>(
          `select h.scope from worker_runs wr
             join capability_handles h
               on h.workspace_id = wr.workspace_id and h.session_id = wr.session_id
            where wr.workspace_id = $1 and wr.id = $2`,
          [workspaceId, workerRunId],
        );
        return result.rows[0]?.scope;
      });
    }

    // Each change runs on the admin client between the first run and its crash ($1 the workspace,
    // $2 the principal); `undo` puts back what the file's other tests share.
    it.each<{ who: string; change: readonly string[]; undo?: string }>([
      {
        who: 'disabled meanwhile',
        change: ['update principals set disabled_at = now() where workspace_id = $1 and id = $2'],
      },
      {
        who: 'made an auditor meanwhile',
        change: ["update principals set role = 'auditor' where workspace_id = $1 and id = $2"],
      },
      // Review #501 of #1135 (P3-1): a disabled platform user is seen from the workspace
      // transaction only through the `users_workspace_members` RLS policy (core 0021) — pinned
      // here, so a change to that policy cannot quietly let a disabled user's retry through.
      {
        who: 'whose platform user was disabled meanwhile',
        change: [
          `with u as (
             insert into users (login, display_name) values ('l289-user-' || $2::text, 'l289 user')
             returning id
           )
           update principals set user_id = (select id from u) where workspace_id = $1 and id = $2::uuid`,
          `update users set status = 'disabled'
            where id = (select user_id from principals where workspace_id = $1 and id = $2)`,
        ],
      },
      {
        who: 'whose workspace was disabled meanwhile',
        change: [
          "update workspaces set status = 'disabled' where id = $1 and $2::uuid is not null",
        ],
        undo: "update workspaces set status = 'active' where id = $1",
      },
    ])(
      'a crash retry for a person $who is not started: the Task fails, no Handle is minted (legacy 289)',
      async ({ who, change, undo }) => {
        const { principalId, supervisorClient, runtimeDeps, spawnResult } = await spawnRunningTask(
          `l289-${who}`,
        );
        try {
          await withAdminClient(pool, async (client) => {
            for (const statement of change)
              await client.query(statement, [workspaceId, principalId]);
          });
          supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });

          await reactToSupervisorStatus(
            runtimeDeps,
            workspaceId,
            principalId,
            spawnResult.workerRunId,
          );
        } finally {
          if (undo !== undefined) {
            await withAdminClient(pool, (client) => client.query(undo, [workspaceId]));
          }
        }

        // Before the fix: a second spawn, with a fresh Handle llm-proxy would accept.
        expect(supervisorClient.spawnCalls).toHaveLength(1);
        expect(await workerRunCount(principalId, spawnResult.taskId)).toBe(1);
        const task = await inTx(principalId, (client) =>
          readTaskRow(client, workspaceId, spawnResult.taskId),
        );
        expect(task?.status).toBe('failed');
        expect(task?.failureReason).toBe('worker_failed');
        expect(await liveRuns(principalId, spawnResult.taskId)).toEqual([]);
      },
    );

    it("a crash retry holds the failed run's scope only as far as its person may hold it now: a capability the role lost and a gate whose Grant was revoked drop out (legacy 289)", async () => {
      const principalId = await adminInsertPrincipal('builder', 'l289-narrowed');
      const gatekeeperId = await inTx(ownerId, async (client) => {
        const activity = await client.query<{ id: string }>(
          `insert into activities (workspace_id, kind, status, started_by) values ($1, 'test.invoke-worker', 'running', $2) returning id`,
          [workspaceId, ownerId],
        );
        const gate = await registerGatekeeper(client, workspaceId, {
          name: 'l289-gate',
          transportKind: 'http',
          target: 'l289-system',
          endpoint: 'https://l289-gate.example.invalid',
          activityId: activity.rows[0]?.id ?? '',
          registeredBy: { id: ownerId, kind: 'human' },
        });
        return gate.gatekeeperId;
      });
      const grant = await inTx(ownerId, (client) =>
        grantCapability(client, workspaceId, {
          principalId,
          resourceType: 'gatekeeper',
          resourceId: gatekeeperId,
          grantedBy: ownerId,
        }),
      );
      const definition = await publishWorkerDef({
        systemPrompt: 'You are a gate worker that may propose a Skill.',
        capabilities: ['get_object', 'propose_skill', 'request_action'],
        gates: [gatekeeperId],
      });
      const sessionId = await insertSession('entry', principalId, principalId);
      const issued = await issueTestHandle(
        sessionId,
        'builder',
        entryScope({ resources: { gatekeeper: [gatekeeperId] } }, { role: 'builder' }),
      );
      const supervisorClient = new FakeTaskSupervisorClient();
      const runtimeDeps = deps(supervisorClient);
      const invoke = () =>
        invokeWorker(
          workspaceId,
          { principalId, channel: 'handle', claims: claimsFromIssued(issued) },
          {
            definitionId: definition.id,
            version: definition.version,
            input: {},
            wait: false,
          },
          runtimeDeps,
        );
      const crashAndRetry = async (workerRunId: string): Promise<string> => {
        const before = supervisorClient.spawnCalls.length;
        supervisorClient.setStatus(workerRunId, { status: 'failed', exitCode: 1 });
        await reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, workerRunId);
        expect(supervisorClient.spawnCalls).toHaveLength(before + 1);
        return supervisorClient.spawnCalls[before]?.workerRunId as string;
      };

      // Nothing changed since the run started: the retry holds exactly the failed run's scope.
      const unchanged = await invoke();
      const unchangedScope = await runHandleScope(principalId, unchanged.workerRunId);
      expect(unchangedScope?.capabilities).toEqual(
        expect.arrayContaining(['propose_skill', 'request_action']),
      );
      expect(unchangedScope?.resources.gatekeeper).toEqual([gatekeeperId]);
      const unchangedRetry = await crashAndRetry(unchanged.workerRunId);
      expect(await runHandleScope(principalId, unchangedRetry)).toEqual(unchangedScope);

      // Demoted to member and the gate's Grant revoked, then the run crashes.
      const changed = await invoke();
      const changedScope = await runHandleScope(principalId, changed.workerRunId);
      expect(changedScope).toEqual(unchangedScope);
      await withAdminClient(pool, (client) =>
        client.query("update principals set role = 'member' where workspace_id = $1 and id = $2", [
          workspaceId,
          principalId,
        ]),
      );
      await inTx(ownerId, (client) => revokeCapabilityGrant(client, workspaceId, grant.id));
      const changedRetry = await crashAndRetry(changed.workerRunId);

      const retryScope = await runHandleScope(principalId, changedRetry);
      // Before the fix: the failed run's scope as it was, propose_skill and the gate included.
      expect(retryScope?.capabilities).toEqual(
        (changedScope?.capabilities ?? []).filter((name) => name !== 'propose_skill'),
      );
      expect(retryScope?.resources.gatekeeper).toBeUndefined();
      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, changed.taskId),
      );
      expect(task?.status).toBe('running');
      expect(task?.retryCount).toBe(1);
    });

    it('a crash reaction under a Task cancelled meanwhile spawns no retry', async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } =
        await spawnRunningTask('r58-cancelled-meanwhile');
      supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });
      // The cancel's Task write landing before the reaction's own writes — set directly so the
      // crashed run is still live when the reaction gets to it (a full `terminateTask` would
      // terminate the run first, and the reaction would then have nothing to do).
      await inTx(principalId, (client) =>
        client.query(
          `update tasks set status = 'cancelled', cancelled_at = now()
           where workspace_id = $1 and id = $2`,
          [workspaceId, spawnResult.taskId],
        ),
      );

      await reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId);

      expect(supervisorClient.spawnCalls).toHaveLength(1); // no retry
      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      expect(task?.status).toBe('cancelled');
      expect(task?.retryCount).toBe(0);
      const run = await inTx(principalId, (client) =>
        readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
      );
      expect(run?.status).toBe('terminated');
    });

    // Legacy 206 (#534 delta review, item 1): the `exited` and `terminated` branches decide the Task
    // only when this call ended the run. The one writer that ends a run and leaves its Task
    // undecided is a crash reaction that claimed the retry — so a late reaction to the same run,
    // which reads the Task after the retry was claimed, must leave the retrying Task running.
    it.each([
      ['exited', { status: 'exited', exitCode: 0 }],
      ['terminated: timeout', { status: 'terminated', reason: 'timeout' }],
    ] as const)(
      'a late %s reaction to a run another reaction retried leaves the retrying Task running (legacy 206)',
      async (_label, lateStatus) => {
        const { principalId, supervisorClient, runtimeDeps, spawnResult } = await spawnRunningTask(
          `l206-late-${lateStatus.status}`,
        );
        supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });

        // The late reaction reads the run while it is live; its status call answers only after the
        // first reaction has claimed the retry and spawned it.
        let lateEntered!: () => void;
        const lateInStatus = new Promise<void>((resolve) => {
          lateEntered = resolve;
        });
        let releaseLate!: () => void;
        const firstDone = new Promise<void>((resolve) => {
          releaseLate = resolve;
        });
        const lateDeps = deps(supervisorClient, {
          supervisorClient: {
            spawn: (input) => supervisorClient.spawn(input),
            terminate: (id) => supervisorClient.terminate(id),
            status: async (id) => {
              lateEntered();
              await firstDone;
              const seen = await supervisorClient.status(id);
              return seen === undefined ? undefined : { ...seen, ...lateStatus };
            },
          },
        });

        const late = reactToSupervisorStatus(
          lateDeps,
          workspaceId,
          principalId,
          spawnResult.workerRunId,
        );
        await lateInStatus;
        await reactToSupervisorStatus(
          runtimeDeps,
          workspaceId,
          principalId,
          spawnResult.workerRunId,
        );
        releaseLate();
        await late;

        const task = await inTx(principalId, (client) =>
          readTaskRow(client, workspaceId, spawnResult.taskId),
        );
        // Without the guard: failed (no_result / timeout), the retry running under it.
        expect(task?.status).toBe('running');
        expect(task?.failureReason).toBeNull();
        expect(task?.retryCount).toBe(1);
        const live = await liveRuns(principalId, spawnResult.taskId);
        expect(live).toHaveLength(1);
        expect(live[0]?.id).not.toBe(spawnResult.workerRunId);
        expect(live[0]?.handleRevoked).toBe(false);
      },
    );

    /** The cancel committed and the kernel gone before it ended the runs: the Task row as a
     *  cancel's own transaction leaves it, the run still live (legacy 206, #534 delta item 2). */
    async function cancelledWithLiveRun(displayName: string) {
      const spawned = await spawnRunningTask(displayName);
      await inTx(spawned.principalId, (client) =>
        client.query(
          `update tasks set status = 'cancelled', cancelled_at = now()
           where workspace_id = $1 and id = $2`,
          [workspaceId, spawned.spawnResult.taskId],
        ),
      );
      const before = await liveRuns(spawned.principalId, spawned.spawnResult.taskId);
      expect(before).toEqual([
        { id: spawned.spawnResult.workerRunId, status: 'running', handleRevoked: false },
      ]);
      return spawned;
    }

    async function terminateAudit(principalId: string, workerRunId: string) {
      return inTx(principalId, async (client) => {
        const result = await client.query<{ reason: string }>(
          `select payload->>'reason' as reason from audit_records
            where workspace_id = $1 and action = 'worker_run.terminate' and resource_id = $2`,
          [workspaceId, workerRunId],
        );
        return result.rows.map((row) => row.reason);
      });
    }

    it('cancelling a Task already decided still ends a run left live under it (legacy 206)', async () => {
      const { principalId, supervisorClient, runtimeDeps, spawnResult } =
        await cancelledWithLiveRun('l206-cancel-again');

      const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
      configureTaskRuntime(runtimeDeps);
      let returned: TaskRow;
      try {
        returned = await terminateTask(workspaceId, principalId, spawnResult.taskId);
      } finally {
        resetTaskRuntimeForTests();
      }

      // Before: the call returned at once for the cancelled Task, and the run kept its Handle.
      expect(returned.status).toBe('cancelled');
      expect(await liveRuns(principalId, spawnResult.taskId)).toEqual([]);
      expect(supervisorClient.terminated).toContain(spawnResult.workerRunId);
      expect(await terminateAudit(principalId, spawnResult.workerRunId)).toEqual(['requested']);
      // No second `task.cancel`: the Task is left as it was.
      const cancels = await inTx(principalId, (client) =>
        client.query(
          `select 1 from audit_records
            where workspace_id = $1 and action = 'task.cancel' and resource_id = $2`,
          [workspaceId, spawnResult.taskId],
        ),
      );
      expect(cancels.rowCount).toBe(0);
    });

    it.each([
      ['cancelled', 'cancelled_at = now()'],
      ['failed', "failed_at = now(), failure_reason = 'worker_failed'"],
      ['completed', 'completed_at = now()'],
    ] as const)(
      'the reaper ends a run left live under a %s Task on its next tick, the Task left as it is (legacy 206)',
      async (status, set) => {
        const { principalId, supervisorClient, runtimeDeps, spawnResult } = await spawnRunningTask(
          `l206-reaper-${status}`,
        );
        await inTx(principalId, (client) =>
          client.query(
            `update tasks set status = '${status}', ${set} where workspace_id = $1 and id = $2`,
            [workspaceId, spawnResult.taskId],
          ),
        );
        const decided = await inTx(principalId, (client) =>
          readTaskRow(client, workspaceId, spawnResult.taskId),
        );
        // A crash the supervisor already reports would otherwise be reacted to; the sweep ends it
        // without deciding anything.
        supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });

        const result = await runTaskReaper(runtimeDeps).catch((err: unknown) => {
          // A row another test left behind may fail on its own; this test's run must not.
          if (!(err instanceof TaskReaperCandidateErrors)) throw err;
          expect(
            (err.errors as { id: string }[]).filter((e) => e.id === spawnResult.workerRunId),
          ).toEqual([]);
          return undefined;
        });
        if (result) expect(result.taskEnded).toBeGreaterThanOrEqual(1);

        expect(await liveRuns(principalId, spawnResult.taskId)).toEqual([]);
        expect(supervisorClient.terminated).toContain(spawnResult.workerRunId);
        expect(await terminateAudit(principalId, spawnResult.workerRunId)).toEqual(['task_ended']);
        expect(supervisorClient.spawnCalls).toHaveLength(1); // no retry
        const after = await inTx(principalId, (client) =>
          readTaskRow(client, workspaceId, spawnResult.taskId),
        );
        expect(after).toEqual(decided);
      },
    );

    it('spawnWorkerRun refuses a terminal Task before creating a WorkerRun or calling the supervisor', async () => {
      const principalId = await adminInsertPrincipal('member', 'r58-spawn-terminal');
      const supervisorClient = new FakeTaskSupervisorClient();
      const taskId = randomUUID();
      await inTx(principalId, (client) =>
        client.query(
          `insert into tasks (
             workspace_id, id, status, on_behalf_of, worker_definition_id,
             worker_definition_version, cancelled_at
           ) values ($1, $2, 'cancelled', $3, $4, 1, now())`,
          [workspaceId, taskId, principalId, workerDefinitionId],
        ),
      );
      const task = await inTx(principalId, (client) => readTaskRow(client, workspaceId, taskId));
      if (!task) throw new Error('the seeded Task was not found');

      await expect(
        spawnWorkerRun(deps(supervisorClient), workspaceId, {
          task,
          parentWorkerRunId: null,
          depth: 1,
          attempt: 2,
          onBehalfOf: principalId,
          parentAuthority: 'unconstrained',
          parentClaimsForLineage: undefined,
          issuanceBasis: { kind: 'role', role: 'member', credential: null },
          declaredCapabilities: [],
          declaredGates: [],
          definitionName: 'r58-spawn-terminal',
        }),
      ).rejects.toBeInstanceOf(IllegalTransition);

      expect(supervisorClient.spawnCalls).toHaveLength(0);
      expect(await workerRunCount(principalId, taskId)).toBe(0);
    });
  });

  it('an exited (code 0) container without a posted result marks the Task failed: no_result', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);

    const spawnResult = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      runtimeDeps,
    );

    supervisorClient.setStatus(spawnResult.workerRunId, { status: 'exited', exitCode: 0 });
    await reactToSupervisorStatus(runtimeDeps, workspaceId, ownerId, spawnResult.workerRunId);

    const task = await inTx(ownerId, (client) =>
      readTaskRow(client, workspaceId, spawnResult.taskId),
    );
    expect(task?.status).toBe('failed');
    expect(task?.failureReason).toBe('no_result');
  });

  // P1-6 fix (review job 652a4abc): a Task `waiting_approval` on an ActionRequest decision whose
  // WorkerRun then dies previously stayed `waiting_approval` forever on an `exited` status (the
  // check was `task.status === 'running'` only) — a later `ActionRequestUpdated` would try to
  // `task.resume` a Task with no live WorkerRun to resume into (the P1-2 dead state).
  it('an exited (code 0) container while the Task is waiting_approval also marks it failed: no_result', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);

    const spawnResult = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      runtimeDeps,
    );

    await inTx(ownerId, (client) =>
      client.query(
        "update tasks set status = 'waiting_approval' where workspace_id = $1 and id = $2",
        [workspaceId, spawnResult.taskId],
      ),
    );

    supervisorClient.setStatus(spawnResult.workerRunId, { status: 'exited', exitCode: 0 });
    await reactToSupervisorStatus(runtimeDeps, workspaceId, ownerId, spawnResult.workerRunId);

    const task = await inTx(ownerId, (client) =>
      readTaskRow(client, workspaceId, spawnResult.taskId),
    );
    expect(task?.status).toBe('failed');
    expect(task?.failureReason).toBe('no_result');
  });

  // P1-6 fix, same root cause as above but the `failed` (non-zero exit) branch: previously this
  // would spend the Task's one retry on a *fresh* WorkerRun that the outstanding ActionRequest's
  // `parent_worker_run_id` does not point to — a later approval could never resume the right run.
  it('a non-zero exit while the Task is waiting_approval fails it directly, without requeuing', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);

    const spawnResult = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      runtimeDeps,
    );

    await inTx(ownerId, (client) =>
      client.query(
        "update tasks set status = 'waiting_approval' where workspace_id = $1 and id = $2",
        [workspaceId, spawnResult.taskId],
      ),
    );

    supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });
    await reactToSupervisorStatus(runtimeDeps, workspaceId, ownerId, spawnResult.workerRunId);

    const task = await inTx(ownerId, (client) =>
      readTaskRow(client, workspaceId, spawnResult.taskId),
    );
    expect(task?.status).toBe('failed');
    expect(task?.failureReason).toBe('worker_failed');
    expect(supervisorClient.spawnCalls).toHaveLength(1); // no requeue attempt
  });

  // Legacy 1064 (#1740 R1): a retry is a fresh WorkerRun with a fresh `sid`, so the same
  // `request_action` gets a fresh default idempotency key (R-53 / D-12) — a run that crashed after
  // asking for an action that has run, may be running or may still run would ask for it again
  // (another approval card, or a second execution under auto-approval). The Task fails instead and
  // the people and the entry agent decide. So does one a person refused (`rejected`): a retry would
  // ask them again. Nothing ran and nothing will under the other statuses, so those still retry.
  describe('legacy 1064 — a crash retry never asks again for an action the crashed run asked for', () => {
    let gatekeeperId: string;
    beforeAll(async () => {
      gatekeeperId = await inTx(ownerId, async (client) => {
        const activity = await client.query<{ id: string }>(
          `insert into activities (workspace_id, kind, status, started_by) values ($1, 'test.invoke-worker', 'running', $2) returning id`,
          [workspaceId, ownerId],
        );
        const gate = await registerGatekeeper(client, workspaceId, {
          name: 'retry-action-gate',
          transportKind: 'http',
          target: 'retry-action-system',
          endpoint: 'https://retry-action-gate.example.invalid',
          activityId: activity.rows[0]?.id ?? '',
          registeredBy: { id: ownerId, kind: 'human' },
        });
        return gate.gatekeeperId;
      });
    });

    // `generations`: how far below the crashed run the asking run is — 0 is the crashed run
    // itself, 1 a run it started with `invoke_worker`, 2 a run that one started. The retry would
    // start those children again, and they would ask again under fresh `sid`s.
    async function crashWithAction(status: string, failureKind: string | null, generations = 0) {
      // A principal of its own per case: a retried Task stays running, and the per-person limit
      // on active runs would otherwise refuse a later case's spawn.
      const principalId = await adminInsertPrincipal(
        'member',
        `retry-${status}-${failureKind}-${generations}`,
      );
      const sessionId = await insertSession('entry', principalId, principalId);
      const issued = await issueTestHandle(sessionId, 'member', entryScope());
      const supervisorClient = new FakeTaskSupervisorClient();
      const runtimeDeps = deps(supervisorClient);
      const spawnResult = await invokeWorker(
        workspaceId,
        { principalId, channel: 'handle', claims: claimsFromIssued(issued) },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        runtimeDeps,
      );
      // The finished children (and grandchild) the crashed run started, each under the last.
      let askingRunId = spawnResult.workerRunId;
      for (let depth = 1; depth <= generations; depth += 1) {
        const parentRunId = askingRunId;
        askingRunId = await withAdminClient(pool, async (client) => {
          const child = await client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
               worker_definition_version, completed_at)
             values ($1, 'completed', $2, $3, 1, now()) returning id`,
            [workspaceId, principalId, workerDefinitionId],
          );
          const run = await client.query<{ id: string }>(
            `insert into worker_runs (workspace_id, status, task_id, parent_worker_run_id, depth,
               attempt, terminated_at)
             values ($1, 'terminated', $2, $3, $4, 1, now()) returning id`,
            [workspaceId, child.rows[0]?.id, parentRunId, depth],
          );
          return run.rows[0]?.id as string;
        });
      }
      // A row from another run of the workspace, in the most blocking status: only the requests
      // of the crashed run and of the runs it started count.
      for (const [parent, rowStatus, kind] of [
        [askingRunId, status, failureKind],
        [null, 'executed', null],
      ] as const) {
        // A request is never created `withdrawn` (I-G9): it is withdrawn from `pending_approval`.
        const createdAs = rowStatus === 'withdrawn' ? 'pending_approval' : rowStatus;
        // A person's answer (`approved`, `rejected`) carries the Decision it was recorded as.
        const decidedByPerson = createdAs === 'approved' || createdAs === 'rejected';
        await withAdminClient(pool, async (client) => {
          let decisionId: string | null = null;
          if (decidedByPerson) {
            const activity = await client.query<{ id: string }>(
              `insert into activities (workspace_id, kind, status, started_by)
               values ($1, 'test.invoke-worker', 'running', $2) returning id`,
              [workspaceId, principalId],
            );
            const decision = await client.query<{ id: string }>(
              `insert into decisions (workspace_id, status, activity_id, summary, rationale,
                 decided_by, decided_at)
               values ($1, $2, $3, 'test', '{}'::jsonb, $4, now()) returning id`,
              [workspaceId, createdAs, activity.rows[0]?.id, ownerId],
            );
            decisionId = decision.rows[0]?.id ?? null;
          }
          const inserted = await client.query<{ id: string }>(
            `insert into action_requests (workspace_id, status, gatekeeper_id, action_kind,
               blast_radius, policy_decision, await_decision, on_behalf_of, actor_runtime,
               parent_worker_run_id, failure_kind, approval_decision_id)
             values ($1, $2, $3, 'test.retry.action', 'low', $4, false, $5, 'pi', $6, $7, $8)
             returning id`,
            [
              workspaceId,
              createdAs,
              gatekeeperId,
              createdAs === 'proposed'
                ? null
                : createdAs === 'denied'
                  ? 'deny'
                  : decidedByPerson
                    ? 'require_approval'
                    : 'allow',
              principalId,
              parent,
              kind,
              decisionId,
            ],
          );
          if (createdAs !== rowStatus) {
            await client.query(
              'update action_requests set status = $3 where workspace_id = $1 and id = $2',
              [workspaceId, inserted.rows[0]?.id, rowStatus],
            );
          }
        });
      }
      supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });
      await reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId);
      const task = await inTx(principalId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      const run = await inTx(principalId, (client) =>
        readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
      );
      return { task, run, spawns: supervisorClient.spawnCalls.length };
    }

    it.each([
      ['proposed', null],
      ['policy_evaluated', null],
      ['pending_approval', null],
      ['auto_approved', null],
      ['approved', null],
      // A person said no: a retry would put the same card in front of them again.
      ['rejected', null],
      ['executing', null],
      ['executed', null],
      ['verified', null],
      ['compensated', null],
      ['failed', 'outcome_unknown'],
    ])('%s (%s): fails worker_failed without a retry', async (status, failureKind) => {
      const { task, run, spawns } = await crashWithAction(status, failureKind);
      expect(task?.status).toBe('failed');
      expect(task?.failureReason).toBe('worker_failed');
      expect(task?.retryCount).toBe(0);
      expect(run?.status).toBe('terminated');
      expect(spawns).toBe(1);
    });

    it.each([
      ['denied', null],
      ['expired', null],
      ['withdrawn', null],
      ['failed', 'refused'],
      ['failed', 'not_delivered'],
    ])('%s (%s): nothing ran, so the run still retries once', async (status, failureKind) => {
      const { task, spawns } = await crashWithAction(status, failureKind);
      expect(task?.status).toBe('running');
      expect(task?.retryCount).toBe(1);
      expect(spawns).toBe(2);
    });

    // #1746 review (kernel seat): the retry starts the crashed run's children again.
    it.each([
      [1, 'executed', null],
      [2, 'executed', null],
      [1, 'pending_approval', null],
      [2, 'failed', 'outcome_unknown'],
    ])(
      'a run %i generation(s) below asked (%s, %s): fails worker_failed without a retry',
      async (generations, status, failureKind) => {
        const { task, run, spawns } = await crashWithAction(status, failureKind, generations);
        expect(task?.status).toBe('failed');
        expect(task?.failureReason).toBe('worker_failed');
        expect(task?.retryCount).toBe(0);
        expect(run?.status).toBe('terminated');
        expect(spawns).toBe(1);
      },
    );

    it.each([
      [1, 'denied', null],
      [2, 'failed', 'refused'],
    ])(
      'a run %i generation(s) below asked (%s, %s) and nothing ran: still retries once',
      async (generations, status, failureKind) => {
        const { task, spawns } = await crashWithAction(status, failureKind, generations);
        expect(task?.status).toBe('running');
        expect(task?.retryCount).toBe(1);
        expect(spawns).toBe(2);
      },
    );
  });

  // Legacy 290, decided: the duration limit counts the time a Task spends waiting for approval
  // (reaper.ts says why). Pinned so that pausing it is a deliberate change.
  it('a Task waiting_approval past its duration limit is timed out like a running one (legacy 290)', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);
    const spawnResult = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      runtimeDeps,
    );
    await inTx(ownerId, async (client) => {
      await client.query(
        "update tasks set status = 'waiting_approval' where workspace_id = $1 and id = $2",
        [workspaceId, spawnResult.taskId],
      );
      await client.query(
        `update worker_runs set started_at = now() - make_interval(secs => coalesce(
           (select duration_limit_sec from tasks where workspace_id = $1 and id = $3), 3600) + 60)
          where workspace_id = $1 and id = $2`,
        [workspaceId, spawnResult.workerRunId, spawnResult.taskId],
      );
    });

    await runTaskReaper(runtimeDeps).catch((error: unknown) => {
      // Other files' rows may fail this shared tick; only this Task matters here.
      if (!(error instanceof TaskReaperCandidateErrors)) throw error;
    });

    const task = await inTx(ownerId, (client) =>
      readTaskRow(client, workspaceId, spawnResult.taskId),
    );
    expect(task?.status).toBe('failed');
    expect(task?.failureReason).toBe('timeout');
    expect(supervisorClient.terminated).toContain(spawnResult.workerRunId);
  });

  it('terminateTask revokes the WorkerRun Handle (capability_handles.revoked_at set)', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);

    const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
    configureTaskRuntime(runtimeDeps);
    try {
      const spawnResult = await invokeWorker(
        workspaceId,
        { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        runtimeDeps,
      );

      const workerRunBefore = await inTx(ownerId, (client) =>
        readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
      );
      const childSessionId = workerRunBefore?.sessionId as string;

      const cancelled = await terminateTask(workspaceId, ownerId, spawnResult.taskId);
      expect(cancelled.status).toBe('cancelled');
      expect(supervisorClient.terminated).toContain(spawnResult.workerRunId);

      const revokedAt = await inTx(ownerId, async (client) => {
        const result = await client.query<{ revoked_at: Date | null }>(
          'select revoked_at from capability_handles where session_id = $1',
          [childSessionId],
        );
        return result.rows[0]?.revoked_at ?? null;
      });
      expect(revokedAt).not.toBeNull();

      const workerRunAfter = await inTx(ownerId, (client) =>
        readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
      );
      expect(workerRunAfter?.status).toBe('terminated');
    } finally {
      resetTaskRuntimeForTests();
    }
  });

  /** `RacingSupervisorClient.spawn` deterministically injects a concurrent `terminateTask`
   *  (`cancel_task`) call exactly inside the window both `invokeWorkerCreate`'s own guarded Task
   *  UPDATEs (leftover 67) *and* `spawnWorkerRun`'s own guarded WorkerRun UPDATEs (leftover 90,
   *  `spawn.ts`) are meant to close — between the Task's own INSERT (`queued`)/the WorkerRun's own
   *  INSERT (`provisioning`) and any of their respective follow-up UPDATEs. This mirrors
   *  `lifecycle.test.ts`'s own "no real race needed" convention (scripting the exact interleaving
   *  deterministically rather than relying on real concurrency timing) while still exercising the
   *  real, unmodified `terminateTask`/`invokeWorkerCreate`/`spawnWorkerRun` code paths end to end
   *  against real Postgres. Declared here, at the outer `describe`'s own scope (not nested inside
   *  the "leftover 67" block below), so the "leftover 90" block further down can reuse it against
   *  the exact same race window without re-deriving it. */
  class RacingSupervisorClient extends FakeTaskSupervisorClient {
    capturedTaskId: string | undefined;
    capturedWorkerRunId: string | undefined;
    private readonly failSpawn: boolean;
    constructor(failSpawn: boolean) {
      super();
      this.failSpawn = failSpawn;
    }
    override async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
      this.capturedTaskId = input.taskId;
      this.capturedWorkerRunId = input.workerRunId;
      // The WorkerRun row (+ its Handle) already exists by this point — `spawnWorkerRun`
      // (spawn.ts) creates and commits it *before* calling this method — so `terminateTask`'s own
      // "terminate every non-terminated WorkerRun under the Task" sweep finds and terminates it.
      await terminateTask(workspaceId, ownerId, input.taskId);
      if (this.failSpawn) throw new Error('supervisor unreachable (simulated race)');
      return super.spawn(input);
    }
  }

  // Legacy 1118 (docs/tool-result-and-budget-design-2026-11-27.md §4.6 N7 「授权被收回链就停」): a
  // crash retry is issued on the person's role, with no request of theirs in hand. Work an MCP
  // client or a service started is not retried once the person revoked that client's session, nor
  // work a human-channel call started with an API key once the key is no longer theirs — the Task
  // records which grant it was started under (task/0022).
  describe('legacy 1118 — a crash retry is not made once the grant the work was started under is taken back', () => {
    type Start = 'entry' | 'mcp_session' | 'service' | 'api_key';

    async function insertServicePrincipal(displayName: string): Promise<string> {
      const id = randomUUID();
      await withAdminClient(pool, (client) =>
        client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'service', 'member', $3)",
          [workspaceId, id, displayName],
        ),
      );
      return id;
    }

    /** A Worker started from `start`: an entry, MCP client or service session's Handle, or a
     *  person's own human-channel call with their API key. A principal of its own per call. */
    async function startFrom(start: Start, definitionId = workerDefinitionId) {
      const label = `l1118-${start}-${randomUUID().slice(0, 8)}`;
      const supervisorClient = new FakeTaskSupervisorClient();
      const runtimeDeps = deps(supervisorClient);
      const input = { definitionId, version: 1, input: {}, wait: false } as const;
      if (start === 'api_key') {
        const principalId = await adminInsertPrincipal('owner', label);
        await withAdminClient(pool, (client) =>
          client.query(
            'update principals set api_key_hash = $3 where workspace_id = $1 and id = $2',
            [workspaceId, principalId, fixtureApiKeyHash(principalId)],
          ),
        );
        const spawnResult = await invokeWorker(
          workspaceId,
          {
            principalId,
            channel: 'human',
            credential: {
              kind: 'api_key',
              principalId,
              apiKeyHash: fixtureApiKeyHash(principalId),
            },
          },
          input,
          runtimeDeps,
        );
        return { principalId, sessionId: null, supervisorClient, runtimeDeps, spawnResult };
      }
      const principalId =
        start === 'service'
          ? await insertServicePrincipal(label)
          : await adminInsertPrincipal('member', label);
      const sessionId = await insertSession(start, principalId, principalId);
      const issued = await issueTestHandle(sessionId, 'member', entryScope());
      const spawnResult = await invokeWorker(
        workspaceId,
        { principalId, channel: 'handle', claims: claimsFromIssued(issued) },
        input,
        runtimeDeps,
      );
      return { principalId, sessionId, supervisorClient, runtimeDeps, spawnResult };
    }

    /** Ends a session as `revoke_handle` does: the session revoked, its Handles with it. */
    async function revokeSession(sessionId: string): Promise<void> {
      await withAdminClient(pool, async (client) => {
        await client.query(
          "update sessions set status = 'revoked', expires_at = now() where workspace_id = $1 and id = $2",
          [workspaceId, sessionId],
        );
        await client.query(
          `update capability_handles set revoked_at = now()
            where workspace_id = $1 and session_id = $2 and revoked_at is null`,
          [workspaceId, sessionId],
        );
      });
    }

    /** The Worker crashes; resolves to how many runs the reaction started. */
    async function crash(
      started: Awaited<ReturnType<typeof startFrom>>,
      workerRunId = started.spawnResult.workerRunId,
    ): Promise<number> {
      const before = started.supervisorClient.spawnCalls.length;
      started.supervisorClient.setStatus(workerRunId, { status: 'failed', exitCode: 1 });
      await reactToSupervisorStatus(
        started.runtimeDeps,
        workspaceId,
        started.principalId,
        workerRunId,
      );
      return started.supervisorClient.spawnCalls.length - before;
    }

    async function origin(taskId: string) {
      const result = await withAdminClient(pool, (client) =>
        client.query<{ session: string | null; key: string | null }>(
          `select origin_session_id as session, origin_api_key_id as key
             from tasks where workspace_id = $1 and id = $2`,
          [workspaceId, taskId],
        ),
      );
      return result.rows[0];
    }

    /** The id of the API key a Principal holds now (core 0070). */
    async function apiKeyIdOf(principalId: string): Promise<string | null> {
      const result = await withAdminClient(pool, (client) =>
        client.query<{ api_key_id: string | null }>(
          'select api_key_id from principals where workspace_id = $1 and id = $2',
          [workspaceId, principalId],
        ),
      );
      return result.rows[0]?.api_key_id ?? null;
    }

    async function failAudit(taskId: string) {
      const result = await withAdminClient(pool, (client) =>
        client.query<{ payload: Record<string, unknown> }>(
          `select payload from audit_records
            where workspace_id = $1 and action = 'task.fail' and resource_id = $2`,
          [workspaceId, taskId],
        ),
      );
      return result.rows.map((row) => row.payload);
    }

    async function expectWithheld(
      started: Awaited<ReturnType<typeof startFrom>>,
      spawnedByCrash: number,
      withheld: 'caller_revoked' | 'api_key_revoked',
    ): Promise<void> {
      const { taskId } = started.spawnResult;
      // Before the fix: a second spawn, with a fresh Handle issued on the person's role.
      expect(spawnedByCrash).toBe(0);
      const task = await inTx(started.principalId, (client) =>
        readTaskRow(client, workspaceId, taskId),
      );
      expect(task?.status).toBe('failed');
      expect(task?.failureReason).toBe('worker_failed');
      expect(task?.retryCount).toBe(0);
      expect(await failAudit(taskId)).toEqual([
        expect.objectContaining({ failureReason: 'worker_failed', retryWithheld: withheld }),
      ]);
    }

    async function expectRetried(
      started: Awaited<ReturnType<typeof startFrom>>,
      spawnedByCrash: number,
    ): Promise<void> {
      expect(spawnedByCrash).toBe(1);
      const task = await inTx(started.principalId, (client) =>
        readTaskRow(client, workspaceId, started.spawnResult.taskId),
      );
      expect(task?.status).toBe('running');
      expect(task?.retryCount).toBe(1);
    }

    it.each<'mcp_session' | 'service'>(['mcp_session', 'service'])(
      'work a %s started is not retried once its session was revoked: the Task fails worker_failed, its audit says why — and is retried while the session stands',
      async (kind) => {
        const revoked = await startFrom(kind);
        expect(await origin(revoked.spawnResult.taskId)).toEqual({
          session: revoked.sessionId,
          key: null,
        });
        await revokeSession(revoked.sessionId as string);
        await expectWithheld(revoked, await crash(revoked), 'caller_revoked');

        const standing = await startFrom(kind);
        await expectRetried(standing, await crash(standing));
      },
    );

    it('work a client started is retried once its session has run out without being revoked: only a revocation takes the grant back', async () => {
      const started = await startFrom('mcp_session');
      const ranOut = await withAdminClient(pool, (client) =>
        client.query(
          "update sessions set expires_at = now() - interval '1 minute' where workspace_id = $1 and id = $2 and status = 'active'",
          [workspaceId, started.sessionId],
        ),
      );
      expect(ranOut.rowCount).toBe(1);
      expect(await origin(started.spawnResult.taskId)).toEqual({
        session: started.sessionId,
        key: null,
      });
      await expectRetried(started, await crash(started));
    });

    it('work the entry agent started is retried though its session was revoked: the container holds it and it turns over', async () => {
      const started = await startFrom('entry');
      expect(await origin(started.spawnResult.taskId)).toEqual({ session: null, key: null });
      await revokeSession(started.sessionId as string);
      await expectRetried(started, await crash(started));
    });

    it.each<{ change: string; sql: string | null }>([
      {
        change: 'replaced',
        sql: "update principals set api_key_hash = encode(sha256(convert_to(id::text || '-rotated', 'UTF8')), 'hex') where workspace_id = $1 and id = $2",
      },
      {
        change: 'cleared',
        sql: 'update principals set api_key_hash = null where workspace_id = $1 and id = $2',
      },
      {
        change: 'written again unchanged',
        sql: 'update principals set api_key_hash = api_key_hash where workspace_id = $1 and id = $2',
      },
      { change: 'still the person’s', sql: null },
    ])(
      'work a person’s own call started with their API key: the key $change — retried only while it is theirs',
      async ({ change, sql }) => {
        const started = await startFrom('api_key');
        // The key's id, never its hash.
        const keyId = await apiKeyIdOf(started.principalId);
        expect(keyId).not.toBeNull();
        expect(await origin(started.spawnResult.taskId)).toEqual({ session: null, key: keyId });
        if (sql !== null) {
          await withAdminClient(pool, (client) =>
            client.query(sql, [workspaceId, started.principalId]),
          );
        }
        const spawned = await crash(started);
        if (change === 'replaced' || change === 'cleared') {
          await expectWithheld(started, spawned, 'api_key_revoked');
        } else {
          await expectRetried(started, spawned);
        }
      },
    );

    it('a call whose API key was replaced since it was authenticated starts nothing: refused credential_revoked, no Task left', async () => {
      const principalId = await adminInsertPrincipal(
        'owner',
        `l1118-stale-${randomUUID().slice(0, 8)}`,
      );
      // The key the call presented, then replaced before the Task is written.
      const presented = fixtureApiKeyHash(principalId);
      await withAdminClient(pool, (client) =>
        client.query(
          "update principals set api_key_hash = encode(sha256(convert_to(id::text || '-rotated', 'UTF8')), 'hex') where workspace_id = $1 and id = $2",
          [workspaceId, principalId],
        ),
      );
      const supervisorClient = new FakeTaskSupervisorClient();
      await expect(
        invokeWorker(
          workspaceId,
          {
            principalId,
            channel: 'human',
            credential: { kind: 'api_key', principalId, apiKeyHash: presented },
          },
          { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
          deps(supervisorClient),
        ),
      ).rejects.toMatchObject({ code: 'credential_revoked' });
      // Not a Task recorded under the new key's id and failed when its Worker's Handle is refused.
      const tasks = await withAdminClient(pool, (client) =>
        client.query('select 1 from tasks where workspace_id = $1 and on_behalf_of = $2', [
          workspaceId,
          principalId,
        ]),
      );
      expect(tasks.rowCount).toBe(0);
      expect(supervisorClient.spawnCalls).toHaveLength(0);
    });

    it('a key replaced after the Task recorded its id but before the Worker’s Handle is issued: the issue is refused (legacy 712), the Task ends failed: spawn_failed instead of staying queued, and no audit row carries the id', async () => {
      const principalId = await adminInsertPrincipal(
        'owner',
        `l1118-swap-${randomUUID().slice(0, 8)}`,
      );
      const presented = fixtureApiKeyHash(principalId);
      await withAdminClient(pool, (client) =>
        client.query(
          'update principals set api_key_hash = $3 where workspace_id = $1 and id = $2',
          [workspaceId, principalId, presented],
        ),
      );
      const supervisorClient = new FakeTaskSupervisorClient();
      // The two halves `invoke_worker`'s handler runs on either side of its transaction's commit:
      // the Task, with the key's id, is written by the first; the Handle is issued by the second.
      const prepared = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        prepareWorkerInvocation(
          client,
          workspaceId,
          {
            principalId,
            channel: 'human',
            credential: { kind: 'api_key', principalId, apiKeyHash: presented },
          },
          { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
          deps(supervisorClient),
        ),
      );
      const recorded = await apiKeyIdOf(principalId);
      expect(recorded).not.toBeNull();
      expect((await origin(prepared.taskId))?.key).toBe(recorded);

      await withAdminClient(pool, (client) =>
        client.query(
          "update principals set api_key_hash = encode(sha256(convert_to(id::text || '-swapped', 'UTF8')), 'hex') where workspace_id = $1 and id = $2",
          [workspaceId, principalId],
        ),
      );
      await expect(prepared.start()).rejects.toMatchObject({
        name: 'HandleIssuanceError',
        code: 'credential_revoked',
      });

      expect(supervisorClient.spawnCalls).toHaveLength(0);
      const task = await withAdminClient(pool, (client) =>
        client.query<{ status: string; failure_reason: string | null }>(
          'select status, failure_reason from tasks where workspace_id = $1 and id = $2',
          [workspaceId, prepared.taskId],
        ),
      );
      expect(task.rows).toEqual([{ status: 'failed', failure_reason: 'spawn_failed' }]);
      const audit = await withAdminClient(pool, (client) =>
        client.query<{ action: string; payload: unknown }>(
          `select action, payload from audit_records
            where workspace_id = $1 and resource_id = $2 order by created_at`,
          [workspaceId, prepared.taskId],
        ),
      );
      expect(audit.rows.map((row) => row.action)).toContain('task.fail');
      expect(JSON.stringify(audit.rows)).not.toContain(recorded as string);
    });

    /** A Worker that may start Workers, started from `start`, and the Task it starts. */
    async function startNested(start: 'entry' | 'mcp_session') {
      const nesting = await publishWorkerDef({
        systemPrompt: 'You are a worker that may start workers.',
        capabilities: ['invoke_worker'],
      });
      const parent = await startFrom(start, nesting.id);
      const child = await startChildOf(parent);
      return { parent, child };
    }

    async function startChildOf(parent: Awaited<ReturnType<typeof startFrom>>) {
      const parentRun = await inTx(parent.principalId, (client) =>
        readWorkerRunRow(client, workspaceId, parent.spawnResult.workerRunId),
      );
      const parentHandle = await withAdminClient(pool, (client) =>
        client.query<{
          jti: string;
          scope: CapabilityScope;
          expires_at: Date;
        }>(
          'select jti, scope, expires_at from capability_handles where workspace_id = $1 and session_id = $2',
          [workspaceId, parentRun?.sessionId],
        ),
      );
      const handle = parentHandle.rows[0];
      if (!handle || !parentRun?.sessionId) throw new Error('the parent run has no Handle');
      return invokeWorker(
        workspaceId,
        {
          principalId: parent.principalId,
          channel: 'handle',
          claims: {
            ws: workspaceId,
            sid: parentRun.sessionId,
            obo: parent.principalId,
            scope: handle.scope,
            jti: handle.jti,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(new Date(handle.expires_at).getTime() / 1000),
          },
        },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        parent.runtimeDeps,
      );
    }

    it('a Task a client-started Worker starts carries the client’s session, and is not retried once that session was revoked', async () => {
      const { parent, child } = await startNested('mcp_session');
      expect(await origin(child.taskId)).toEqual({ session: parent.sessionId, key: null });

      await revokeSession(parent.sessionId as string);
      const nested = { ...parent, spawnResult: child };
      await expectWithheld(nested, await crash(nested), 'caller_revoked');
    });

    it('the upgrade reads back the client session a Task was started from before task/0022, and gives it to the Task its Worker started; not an entry agent’s', async () => {
      const { parent, child } = await startNested('mcp_session');
      const viaEntry = await startNested('entry');
      expect(
        await backfilledOrigins([
          parent.spawnResult.taskId,
          child.taskId,
          viaEntry.parent.spawnResult.taskId,
          viaEntry.child.taskId,
        ]),
      ).toEqual([parent.sessionId, parent.sessionId, null, null]);
    });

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

    describe('the guards (task/0022)', () => {
      async function plainTask(principalId: string, origin: { session?: string; key?: string }) {
        const result = await withAdminClient(pool, (client) =>
          client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
               worker_definition_version, origin_session_id, origin_api_key_id)
             values ($1, 'running', $2, $3, 1, $4, $5) returning id`,
            [
              workspaceId,
              principalId,
              workerDefinitionId,
              origin.session ?? null,
              origin.key ?? null,
            ],
          ),
        );
        return result.rows[0]?.id as string;
      }

      it('an origin names a client session acting for the Task’s person, one grant at most, and never changes', async () => {
        const person = await adminInsertPrincipal('member', 'l1118-guard');
        const other = await adminInsertPrincipal('member', 'l1118-guard-other');
        const client = await insertSession('mcp_session', person, person);
        const othersClient = await insertSession('mcp_session', other, other);
        const entry = await insertSession('entry', person, person);
        const key = randomUUID();

        const taskId = await plainTask(person, { session: client });
        await expect(plainTask(person, { session: entry })).rejects.toThrow(
          /names an MCP client's or a service's session acting for the Task's on_behalf_of/,
        );
        await expect(plainTask(person, { session: othersClient })).rejects.toThrow(
          /names an MCP client's or a service's session acting for the Task's on_behalf_of/,
        );
        await expect(plainTask(person, { session: client, key })).rejects.toThrow(
          /tasks_delegation_origin_one_kind/,
        );
        for (const change of [
          'origin_session_id = null',
          `origin_api_key_id = '${key}', origin_session_id = null`,
        ]) {
          await expect(
            withAdminClient(pool, (admin) =>
              admin.query(`update tasks set ${change} where workspace_id = $1 and id = $2`, [
                workspaceId,
                taskId,
              ]),
            ),
          ).rejects.toThrow(/written when it is created and never changes/);
        }
        const keyed = await plainTask(person, { key });
        await expect(
          withAdminClient(pool, (admin) =>
            admin.query(
              'update tasks set origin_api_key_id = null where workspace_id = $1 and id = $2',
              [workspaceId, keyed],
            ),
          ),
        ).rejects.toThrow(/written when it is created and never changes/);
      });

      it('a run a Worker starts runs a Task started under its caller’s Task’s grant', async () => {
        const person = await adminInsertPrincipal('member', 'l1118-nested');
        const client = await insertSession('mcp_session', person, person);
        const parentTask = await plainTask(person, { session: client });
        const parentRun = await withAdminClient(pool, async (admin) => {
          const result = await admin.query<{ id: string }>(
            `insert into worker_runs (workspace_id, status, task_id, depth, attempt)
             values ($1, 'running', $2, 1, 1) returning id`,
            [workspaceId, parentTask],
          );
          return result.rows[0]?.id as string;
        });
        const nestedRun = (taskId: string) =>
          withAdminClient(pool, (admin) =>
            admin.query(
              `insert into worker_runs (workspace_id, status, task_id, parent_worker_run_id, depth, attempt)
               values ($1, 'running', $2, $3, 2, 1)`,
              [workspaceId, taskId, parentRun],
            ),
          );
        // Without the caller's grant, or under another: refused.
        await expect(nestedRun(await plainTask(person, {}))).rejects.toThrow(
          /runs a Task started under the grant of its caller's Task/,
        );
        await expect(nestedRun(await plainTask(person, { key: randomUUID() }))).rejects.toThrow(
          /runs a Task started under the grant of its caller's Task/,
        );
        await nestedRun(await plainTask(person, { session: client }));
      });
    });
  });

  describe('leftover 67 — status-guarded Task UPDATEs (docs/STATUS.md §4)', () => {
    it('a Task cancelled while spawnWorkerRun is in flight is not reverted to running by the guarded queued -> running UPDATE', async () => {
      const sessionId = await insertSession('entry', ownerId, ownerId);
      const issued = await issueTestHandle(sessionId, 'owner', entryScope());
      const supervisorClient = new RacingSupervisorClient(false);
      const runtimeDeps = deps(supervisorClient);

      const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
      configureTaskRuntime(runtimeDeps);
      try {
        await invokeWorker(
          workspaceId,
          { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
          { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
          runtimeDeps,
        );

        const taskId = supervisorClient.capturedTaskId as string;
        const task = await inTx(ownerId, (client) => readTaskRow(client, workspaceId, taskId));
        // Before the fix: the unconditional `update tasks set status = 'running' ...` would have
        // silently reverted the just-cancelled Task back to `running`.
        expect(task?.status).toBe('cancelled');
      } finally {
        resetTaskRuntimeForTests();
      }
    });

    it('a Task cancelled while spawnWorkerRun fails is not overwritten by the guarded queued -> failed:spawn_failed UPDATE', async () => {
      const sessionId = await insertSession('entry', ownerId, ownerId);
      const issued = await issueTestHandle(sessionId, 'owner', entryScope());
      const supervisorClient = new RacingSupervisorClient(true);
      const runtimeDeps = deps(supervisorClient);

      const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
      configureTaskRuntime(runtimeDeps);
      try {
        await expect(
          invokeWorker(
            workspaceId,
            { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
            { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
            runtimeDeps,
          ),
        ).rejects.toThrow();

        const taskId = supervisorClient.capturedTaskId as string;
        const task = await inTx(ownerId, (client) => readTaskRow(client, workspaceId, taskId));
        // Before the fix: the unconditional `update tasks set status = 'failed', failure_reason =
        // 'spawn_failed' ...` would have silently overwritten the just-cancelled Task.
        expect(task?.status).toBe('cancelled');
        expect(task?.failureReason).not.toBe('spawn_failed');
      } finally {
        resetTaskRuntimeForTests();
      }
    });

    it('terminateTask does not revert a Task that completes concurrently while its own cancellation is in flight', async () => {
      const sessionId = await insertSession('entry', ownerId, ownerId);
      const issued = await issueTestHandle(sessionId, 'owner', entryScope());
      const supervisorClient = new FakeTaskSupervisorClient();
      const runtimeDeps = deps(supervisorClient);

      const spawnResult = await invokeWorker(
        workspaceId,
        { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        runtimeDeps,
      );

      // Simulate a Worker's real `report_task_result` landing — via the real, unmodified
      // `completeTaskWithResult` — inside `terminateTask`'s own cancel transaction, after it read
      // the Task and right before its guarded UPDATE, deterministic same as
      // `RacingSupervisorClient` above. `terminateTask` decides the Task before it reaps the runs
      // (#534), so the completion is injected at the cancel UPDATE itself rather than from the
      // supervisor `.terminate` call, which now runs after the cancel has committed.
      let completed = false;
      const pooledCompletingBeforeCancel: PoolLike = {
        async connect() {
          const client = await pool.connect();
          const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
          (client as { query: unknown }).query = async (...args: unknown[]) => {
            const text = args[0];
            if (
              !completed &&
              typeof text === 'string' &&
              text.includes("update tasks set status = 'cancelled'")
            ) {
              completed = true;
              await inTx(ownerId, (other) =>
                completeTaskWithResult(
                  other,
                  workspaceId,
                  ownerId,
                  spawnResult.taskId,
                  spawnResult.workerRunId,
                  { summary: 'completed concurrently with cancellation' },
                ),
              );
            }
            return query(...args);
          };
          const release = client.release.bind(client);
          client.release = (err?: Error | boolean) => {
            (client as { query: unknown }).query = query;
            client.release = release;
            return release(err);
          };
          return client;
        },
      };
      const racingDeps = deps(supervisorClient, { pool: pooledCompletingBeforeCancel });

      const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
      configureTaskRuntime(racingDeps);
      try {
        const cancelled = await terminateTask(workspaceId, ownerId, spawnResult.taskId);
        // Before the fix: the unconditional `update tasks set status = 'cancelled' ...` would have
        // silently reverted the just-completed Task back to `cancelled`.
        expect(completed).toBe(true);
        expect(cancelled.status).toBe('completed');

        const task = await inTx(ownerId, (client) =>
          readTaskRow(client, workspaceId, spawnResult.taskId),
        );
        expect(task?.status).toBe('completed');
      } finally {
        resetTaskRuntimeForTests();
      }
    });
  });

  describe('leftover 90 — status-guarded WorkerRun UPDATEs in spawnWorkerRun (docs/STATUS.md §4)', () => {
    it('a WorkerRun terminated while spawnWorkerRun is in flight is not reverted to running by the guarded provisioning -> running UPDATE, and the orphaned container is best-effort stopped', async () => {
      const sessionId = await insertSession('entry', ownerId, ownerId);
      const issued = await issueTestHandle(sessionId, 'owner', entryScope());
      const supervisorClient = new RacingSupervisorClient(false);
      const runtimeDeps = deps(supervisorClient);

      const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
      configureTaskRuntime(runtimeDeps);
      try {
        // Does not throw — `spawnWorkerRun` never surfaces a lost running-write race as an error
        // (see that function's own doc comment: the run reached `terminated` through a legitimate
        // concurrent cancel, not a spawn failure).
        await invokeWorker(
          workspaceId,
          { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
          { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
          runtimeDeps,
        );

        const workerRunId = supervisorClient.capturedWorkerRunId as string;
        const workerRun = await inTx(ownerId, (client) =>
          readWorkerRunRow(client, workspaceId, workerRunId),
        );
        // Before the fix: the unconditional `update worker_runs set status = 'running', ...` would
        // have silently reverted the just-terminated WorkerRun back to `running`.
        expect(workerRun?.status).toBe('terminated');

        const transitions = await inTx(ownerId, (client) =>
          client.query<{ action: string }>(
            `select action from audit_records
             where workspace_id = $1 and resource_type = 'worker_run' and resource_id = $2`,
            [workspaceId, workerRunId],
          ),
        );
        // No `worker_run.start` transition was ever recorded for a WorkerRun that never actually
        // reached `running` — only `terminateTask`'s own sweep (`worker_run.provision` +
        // `worker_run.terminate`) touched this row.
        expect(transitions.rows.map((r) => r.action)).not.toContain('worker_run.start');

        // The freshly spawned container is orphaned (the row it belongs to is already terminal) —
        // `spawnWorkerRun`'s lost-race branch best-effort stops it through the same supervisor
        // client, in addition to `terminateTask`'s own earlier (pre-spawn-confirmation) stop
        // attempt — at least two `.terminate()` calls for this workerRunId.
        expect(
          supervisorClient.terminated.filter((id) => id === workerRunId).length,
        ).toBeGreaterThanOrEqual(2);
      } finally {
        resetTaskRuntimeForTests();
      }
    });

    it('a spawn failure on a WorkerRun already terminated concurrently does not write a second worker_run.spawn_failed transition, and the original error still propagates', async () => {
      const sessionId = await insertSession('entry', ownerId, ownerId);
      const issued = await issueTestHandle(sessionId, 'owner', entryScope());
      const supervisorClient = new RacingSupervisorClient(true);
      const runtimeDeps = deps(supervisorClient);

      const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
      configureTaskRuntime(runtimeDeps);
      try {
        await expect(
          invokeWorker(
            workspaceId,
            { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
            { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
            runtimeDeps,
          ),
        ).rejects.toThrow('supervisor unreachable (simulated race)');

        const workerRunId = supervisorClient.capturedWorkerRunId as string;
        const workerRun = await inTx(ownerId, (client) =>
          readWorkerRunRow(client, workspaceId, workerRunId),
        );
        // Already `terminated` — via `terminateTask`'s own sweep, not this catch block's write.
        expect(workerRun?.status).toBe('terminated');

        const transitions = await inTx(ownerId, (client) =>
          client.query<{ action: string }>(
            `select action from audit_records
             where workspace_id = $1 and resource_type = 'worker_run' and resource_id = $2`,
            [workspaceId, workerRunId],
          ),
        );
        const actions = transitions.rows.map((r) => r.action);
        // `terminateTask`'s own sweep already recorded the one legitimate `worker_run.terminate`
        // transition — before the fix, the catch block's unconditional UPDATE would have written a
        // second, misleading `worker_run.spawn_failed` transition over the same already-terminal row.
        expect(actions).toContain('worker_run.terminate');
        expect(actions).not.toContain('worker_run.spawn_failed');
      } finally {
        resetTaskRuntimeForTests();
      }
    });
  });

  describe('R-09 — a failed spawn and the spawn_lost sweep reap the WorkerRun (docs/code-review-2026-10-02.md)', () => {
    /** The kernel's supervisor client gives up (`TaskSupervisorError('timeout')`, its own 30 s
     *  timeout) while worker-supervisor, which already received the request, still creates and
     *  starts the container — so the fake records that container as `running` before the client
     *  throws. The first `successfulSpawns` spawns answer normally (the requeue case). */
    class TimingOutSupervisorClient extends FakeTaskSupervisorClient {
      private successfulSpawns: number;
      constructor(successfulSpawns = 0) {
        super();
        this.successfulSpawns = successfulSpawns;
      }
      override async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
        const outcome = await super.spawn(input);
        if (this.successfulSpawns > 0) {
          this.successfulSpawns -= 1;
          return outcome;
        }
        throw new TaskSupervisorError(
          'timeout',
          'worker-supervisor request to /task/spawn timed out (simulated)',
        );
      }
    }

    /** A fresh principal per case: `ownerId` accumulates active Tasks across this file and would
     *  hit the per-user concurrency quota (5) — see the P-A2 block below. */
    async function freshPrincipal(displayName: string): Promise<string> {
      return adminInsertPrincipal('member', displayName);
    }

    async function handleRevokedAt(principalId: string, workerRunId: string): Promise<unknown> {
      return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
        const run = await readWorkerRunRow(client, workspaceId, workerRunId);
        const result = await client.query<{ revoked_at: Date | null }>(
          'select revoked_at from capability_handles where workspace_id = $1 and session_id = $2',
          [workspaceId, run?.sessionId],
        );
        // `undefined` (no Handle row at all) must fail the callers' assertions, not pass them.
        return result.rows.length === 1 ? result.rows[0]?.revoked_at : undefined;
      });
    }

    /** The state a kernel crash between `spawnWorkerRun` committing the WorkerRun `running` and
     *  `invokeWorkerCreate`'s own `queued -> running` Task flip leaves behind (L3-4): the Task is
     *  still `queued` — backdated past the sweep's 60 s threshold — while its WorkerRun is
     *  `running` with a live Handle and the supervisor reports the container running. Built from
     *  the real `spawnWorkerRun`, so the run, its Handle and the supervisor call are the ones the
     *  crashed kernel would have produced. */
    async function seedSpawnLostTask(
      principalId: string,
      runtimeDeps: TaskRuntimeDeps,
    ): Promise<{ taskId: string; workerRunId: string }> {
      const taskId = randomUUID();
      const staleAt = new Date(Date.now() - 90 * 1000);
      await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        client.query(
          `insert into tasks (
             workspace_id, id, status, on_behalf_of, worker_definition_id,
             worker_definition_version, created_at, updated_at
           ) values ($1, $2, 'queued', $3, $4, 1, $5, $5)`,
          [workspaceId, taskId, principalId, workerDefinitionId, staleAt],
        ),
      );
      const task = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        readTaskRow(client, workspaceId, taskId),
      );
      if (!task) throw new Error('seedSpawnLostTask: the seeded Task was not found');
      const workerRun = await spawnWorkerRun(runtimeDeps, workspaceId, {
        task,
        parentWorkerRunId: null,
        depth: 1,
        attempt: 1,
        onBehalfOf: principalId,
        parentAuthority: 'unconstrained',
        parentClaimsForLineage: undefined,
        // Both callers seed a `freshPrincipal` — a member.
        issuanceBasis: { kind: 'role', role: 'member', credential: null },
        declaredCapabilities: [],
        declaredGates: [],
        definitionName: 'r09-spawn-lost',
      });
      expect(workerRun.status).toBe('running');
      return { taskId, workerRunId: workerRun.id };
    }

    it('a spawn whose supervisor call times out leaves the WorkerRun terminated, its Handle revoked, and asks the supervisor to terminate it', async () => {
      const principalId = await freshPrincipal('r09-spawn-timeout');
      const sessionId = await insertSession('entry', principalId, principalId);
      const issued = await issueTestHandle(sessionId, 'member', entryScope());
      const supervisorClient = new TimingOutSupervisorClient();

      await expect(
        invokeWorker(
          workspaceId,
          { principalId, channel: 'handle', claims: claimsFromIssued(issued) },
          { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
          deps(supervisorClient),
        ),
      ).rejects.toThrow(TaskSupervisorError);

      expect(supervisorClient.spawnCalls).toHaveLength(1);
      const taskId = supervisorClient.spawnCalls[0]?.taskId as string;
      const workerRunId = supervisorClient.spawnCalls[0]?.workerRunId as string;

      const task = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        readTaskRow(client, workspaceId, taskId),
      );
      expect(task?.status).toBe('failed');
      expect(task?.failureReason).toBe('spawn_failed');

      const workerRun = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        readWorkerRunRow(client, workspaceId, workerRunId),
      );
      expect(workerRun?.status).toBe('terminated');
      // Before the fix: the run was `terminated` but its Handle stayed live until its ttl.
      expect(await handleRevokedAt(principalId, workerRunId)).toBeInstanceOf(Date);
      // The container worker-supervisor started after the client gave up is asked to stop.
      expect(supervisorClient.terminated).toContain(workerRunId);
      expect((await supervisorClient.status(workerRunId))?.status).toBe('terminated');
    });

    it('a requeue whose spawn times out reaps the retry WorkerRun the same way (Task failed: worker_failed)', async () => {
      const principalId = await freshPrincipal('r09-requeue-timeout');
      const sessionId = await insertSession('entry', principalId, principalId);
      const issued = await issueTestHandle(sessionId, 'member', entryScope());
      const supervisorClient = new TimingOutSupervisorClient(1); // the original spawn answers
      const runtimeDeps = deps(supervisorClient);

      const spawnResult = await invokeWorker(
        workspaceId,
        { principalId, channel: 'handle', claims: claimsFromIssued(issued) },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        runtimeDeps,
      );
      supervisorClient.setStatus(spawnResult.workerRunId, { status: 'failed', exitCode: 1 });
      await reactToSupervisorStatus(runtimeDeps, workspaceId, principalId, spawnResult.workerRunId);

      expect(supervisorClient.spawnCalls).toHaveLength(2); // original + the timed-out requeue
      const retryWorkerRunId = supervisorClient.spawnCalls[1]?.workerRunId as string;

      const task = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      expect(task?.status).toBe('failed');
      expect(task?.failureReason).toBe('worker_failed');

      const retryRun = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        readWorkerRunRow(client, workspaceId, retryWorkerRunId),
      );
      expect(retryRun?.status).toBe('terminated');
      expect(await handleRevokedAt(principalId, retryWorkerRunId)).toBeInstanceOf(Date);
      expect(supervisorClient.terminated).toContain(retryWorkerRunId);
    });

    it('the spawn_lost sweep reaps the WorkerRun a crashed kernel left running: run terminated, Handle revoked, container terminated', async () => {
      const principalId = await freshPrincipal('r09-spawn-lost');
      const supervisorClient = new FakeTaskSupervisorClient();
      const runtimeDeps = deps(supervisorClient);
      const { taskId, workerRunId } = await seedSpawnLostTask(principalId, runtimeDeps);
      expect(await handleRevokedAt(principalId, workerRunId)).toBeNull(); // live before the sweep

      // Cross-workspace, like production: it may also touch rows other cases left behind — the
      // assertions below are about this case's own Task and WorkerRun only.
      const result = await runTaskReaper(runtimeDeps);
      expect(result.spawnLost).toBeGreaterThanOrEqual(1);

      const task = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        readTaskRow(client, workspaceId, taskId),
      );
      expect(task?.status).toBe('failed');
      expect(task?.failureReason).toBe('spawn_lost');

      const workerRun = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
        readWorkerRunRow(client, workspaceId, workerRunId),
      );
      // Before the fix: still `running` with a live Handle under a `failed: spawn_lost` Task, until
      // the duration-limit scan reached it (default 3600 s).
      expect(workerRun?.status).toBe('terminated');
      expect(await handleRevokedAt(principalId, workerRunId)).toBeInstanceOf(Date);
      expect(supervisorClient.terminated).toContain(workerRunId);
      expect((await supervisorClient.status(workerRunId))?.status).toBe('terminated');
    });

    it('failTaskAndReapWorkerRuns is idempotent: a second call changes nothing, even when the supervisor terminate throws', async () => {
      const principalId = await freshPrincipal('r09-idempotent');
      const supervisorClient = new FakeTaskSupervisorClient();
      const runtimeDeps = deps(supervisorClient);
      const { taskId, workerRunId } = await seedSpawnLostTask(principalId, runtimeDeps);

      async function snapshot() {
        return withWorkspace(pool, { workspaceId, principalId }, async (client) => {
          const task = await readTaskRow(client, workspaceId, taskId);
          const run = await readWorkerRunRow(client, workspaceId, workerRunId);
          const handles = await client.query<{ revoked_at: Date | null }>(
            'select revoked_at from capability_handles where workspace_id = $1 and session_id = $2',
            [workspaceId, run?.sessionId],
          );
          const audit = await client.query<{ resource_type: string; action: string }>(
            `select resource_type, action from audit_records
             where workspace_id = $1 and resource_id in ($2, $3)
             order by resource_type, action`,
            [workspaceId, taskId, workerRunId],
          );
          return {
            task: {
              status: task?.status,
              failureReason: task?.failureReason,
              failedAt: task?.failedAt?.toISOString(),
            },
            run: { status: run?.status, terminatedAt: run?.terminatedAt?.toISOString() },
            revokedAt: handles.rows.map((row) => row.revoked_at?.toISOString() ?? null),
            audit: audit.rows,
          };
        });
      }

      await failTaskAndReapWorkerRuns(runtimeDeps, workspaceId, principalId, taskId, 'spawn_lost');
      const first = await snapshot();
      expect(first.task).toMatchObject({ status: 'failed', failureReason: 'spawn_lost' });
      expect(first.run.status).toBe('terminated');
      expect(first.revokedAt).toHaveLength(1);
      expect(first.revokedAt[0]).not.toBeNull();
      expect(supervisorClient.terminated.filter((id) => id === workerRunId)).toHaveLength(1);

      // The best-effort supervisor stop must never surface an error to the caller.
      supervisorClient.terminate = async () => {
        throw new Error('worker-supervisor unreachable (simulated)');
      };
      await expect(
        failTaskAndReapWorkerRuns(runtimeDeps, workspaceId, principalId, taskId, 'spawn_lost'),
      ).resolves.toBeUndefined();

      // No second `task.fail` / `worker_run.terminate` row, no rewritten timestamps.
      expect(await snapshot()).toEqual(first);
    });
  });

  it('budget 100% marks the Task failed: budget_exhausted and terminates the WorkerRun; its container is stopped after the commit (legacy 1046)', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);

    const spawnResult = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      runtimeDeps,
    );

    // Force a small token budget directly (bypassing quota resolution) so a single usage report
    // can push it to/over 100%.
    await inTx(ownerId, (client) =>
      client.query(
        'update tasks set token_budget = 100, tokens_used = 0, tokens_counted = 0 where workspace_id = $1 and id = $2',
        [workspaceId, spawnResult.taskId],
      ),
    );
    const workerRun = await inTx(ownerId, (client) =>
      readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
    );
    const childSessionId = workerRun?.sessionId as string;

    const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
    configureTaskRuntime(runtimeDeps);
    try {
      // Nothing is stopped while the transaction holding the Task's and the run's rows is open
      // (the guard fails the test otherwise); the run comes back to be stopped after the commit.
      const terminated = await inTx(ownerId, async (client) => {
        const ids = await recordWorkerRunUsage(client, workspaceId, childSessionId, {
          usedTokens: 120,
          countedTokens: 120,
        });
        expect(supervisorClient.terminated).toEqual([]);
        return ids;
      });
      expect(terminated).toEqual([spawnResult.workerRunId]);
      await stopTerminatedWorkerRunContainers(terminated);
      expect(supervisorClient.terminated).toEqual([spawnResult.workerRunId]);
      // Best-effort, as before: an unreachable worker-supervisor does not fail the report.
      supervisorClient.terminate = async () => {
        throw new Error('worker-supervisor unreachable (simulated)');
      };
      await expect(stopTerminatedWorkerRunContainers(terminated)).resolves.toBeUndefined();
    } finally {
      resetTaskRuntimeForTests();
    }

    const task = await inTx(ownerId, (client) =>
      readTaskRow(client, workspaceId, spawnResult.taskId),
    );
    expect(task?.status).toBe('failed');
    expect(task?.failureReason).toBe('budget_exhausted');

    const workerRunAfter = await inTx(ownerId, (client) =>
      readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
    );
    expect(workerRunAfter?.status).toBe('terminated');
  });

  // S11 GO7a (accept_s2 S10): a Worker spends under every status its Task has not ended in — the
  // usage of the answer that raised an approval is reported after the request moved the Task to
  // `waiting_approval`, the Worker goes on once an `await_decision` call comes back
  // `pending_approval`, and a `queued` Task's run is spawned before the Task moves to `running`.
  // 100% stops it there too; its WorkerRun (never suspended meanwhile) is terminated.
  async function spawnWithBudget(status: string, cancelled = false) {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);
    const spawnResult = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      runtimeDeps,
    );
    await inTx(ownerId, (client) =>
      client.query(
        `update tasks set token_budget = 1, tokens_used = 0, status = $3,
                cancelled_at = case when $4 then now() end
          where workspace_id = $1 and id = $2`,
        [workspaceId, spawnResult.taskId, status, cancelled],
      ),
    );
    const workerRun = await inTx(ownerId, (client) =>
      readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
    );
    expect(workerRun?.status).toBe('running');
    return { runtimeDeps, spawnResult, childSessionId: workerRun?.sessionId as string };
  }

  async function reportUsage(
    runtimeDeps: ReturnType<typeof deps>,
    childSessionId: string,
  ): Promise<void> {
    const { configureTaskRuntime, resetTaskRuntimeForTests } = await import('./runtime.js');
    configureTaskRuntime(runtimeDeps);
    try {
      await inTx(ownerId, (client) =>
        recordWorkerRunUsage(client, workspaceId, childSessionId, {
          usedTokens: 42,
          countedTokens: 42,
        }),
      );
    } finally {
      resetTaskRuntimeForTests();
    }
  }

  it.each(['waiting_approval', 'queued'])(
    'budget 100% while the Task is %s also fails it budget_exhausted and terminates the WorkerRun',
    async (status) => {
      const { runtimeDeps, spawnResult, childSessionId } = await spawnWithBudget(status);
      await reportUsage(runtimeDeps, childSessionId);

      const task = await inTx(ownerId, (client) =>
        readTaskRow(client, workspaceId, spawnResult.taskId),
      );
      expect(task?.status).toBe('failed');
      expect(task?.failureReason).toBe('budget_exhausted');
      expect(task?.tokensUsed).toBe(42);
      const workerRunAfter = await inTx(ownerId, (client) =>
        readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
      );
      expect(workerRunAfter?.status).toBe('terminated');
    },
  );

  it('budget 100% on an ended Task whose WorkerRun is still live terminates the run and leaves the Task as it ended', async () => {
    // terminateTask ends the Task first and its runs after, in their own transactions.
    const { runtimeDeps, spawnResult, childSessionId } = await spawnWithBudget('cancelled', true);
    await reportUsage(runtimeDeps, childSessionId);

    const task = await inTx(ownerId, (client) =>
      readTaskRow(client, workspaceId, spawnResult.taskId),
    );
    expect(task?.status).toBe('cancelled');
    expect(task?.failureReason).toBeNull();
    expect(task?.tokensUsed).toBe(42);
    expect(task?.budgetWarnedAt).toBeNull();
    const workerRunAfter = await inTx(ownerId, (client) =>
      readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
    );
    expect(workerRunAfter?.status).toBe('terminated');
  });

  it('80% budget warning fires exactly once (budget_warned_at set)', async () => {
    const sessionId = await insertSession('entry', ownerId, ownerId);
    const issued = await issueTestHandle(sessionId, 'owner', entryScope());
    const supervisorClient = new FakeTaskSupervisorClient();
    const runtimeDeps = deps(supervisorClient);

    const spawnResult = await invokeWorker(
      workspaceId,
      { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
      { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
      runtimeDeps,
    );
    await inTx(ownerId, (client) =>
      client.query(
        'update tasks set token_budget = 100, tokens_used = 0, tokens_counted = 0 where workspace_id = $1 and id = $2',
        [workspaceId, spawnResult.taskId],
      ),
    );
    const workerRun = await inTx(ownerId, (client) =>
      readWorkerRunRow(client, workspaceId, spawnResult.workerRunId),
    );
    const childSessionId = workerRun?.sessionId as string;

    await inTx(ownerId, (client) =>
      recordWorkerRunUsage(client, workspaceId, childSessionId, {
        usedTokens: 80,
        countedTokens: 80,
      }),
    );

    const task = await inTx(ownerId, (client) =>
      readTaskRow(client, workspaceId, spawnResult.taskId),
    );
    expect(task?.status).toBe('running');
    expect(task?.budgetWarnedAt).not.toBeNull();

    const outboxEvents = await inTx(ownerId, async (client) => {
      const result = await client.query<{ event_type: string }>(
        "select event_type from outbox where workspace_id = $1 and event_type = 'BudgetWarning'",
        [workspaceId],
      );
      return result.rows;
    });
    expect(outboxEvents.length).toBeGreaterThanOrEqual(1);
  });

  // P-A2 (docs/platform-admin-design.md §6.6 "agent 全局附加指令 … 追加到每个入口与 Worker 的
  // system prompt"): the Worker container's `--system-prompt` is composed here, from the
  // WorkerDefinition's own `systemPrompt` plus the platform-wide `instanceInstructions`, and
  // handed to the supervisor verbatim (`SpawnWorkerRunInput.systemPrompt` → `/task/spawn`).
  describe('P-A2 systemPrompt composition', () => {
    async function spawnAndReadSystemPrompt(): Promise<string | undefined> {
      // The earlier blocks in this file leave their Tasks active on purpose; `invoke_worker`'s
      // per-user concurrency quota (5) would otherwise refuse this spawn (seen on CI). Settle them
      // first — this block asserts the spawn payload, not the quota.
      await withAdminClient(pool, (client) =>
        client.query(
          `update tasks set status = 'cancelled'
            where workspace_id = $1 and on_behalf_of = $2
              and status in ('queued', 'running', 'waiting_approval')`,
          [workspaceId, ownerId],
        ),
      );
      const sessionId = await insertSession('entry', ownerId, ownerId);
      const issued = await issueTestHandle(sessionId, 'owner', entryScope());
      const supervisorClient = new FakeTaskSupervisorClient();

      await invokeWorker(
        workspaceId,
        { principalId: ownerId, channel: 'handle', claims: claimsFromIssued(issued) },
        { definitionId: workerDefinitionId, version: 1, input: {}, wait: false },
        deps(supervisorClient),
      );
      expect(supervisorClient.spawnCalls).toHaveLength(1);
      return supervisorClient.spawnCalls[0]?.systemPrompt;
    }

    it("sends the WorkerDefinition's own systemPrompt when the platform sets no instructions", async () => {
      expect(await spawnAndReadSystemPrompt()).toBe(DEFINITION_SYSTEM_PROMPT);
    });

    it('appends the platform instanceInstructions as a marked section below it', async () => {
      const instanceInstructions = 'Never quote internal prices.';
      try {
        await withAdminClient(pool, (client) =>
          updatePlatformSettings(client, { instanceInstructions }, null),
        );
        expect(await spawnAndReadSystemPrompt()).toBe(
          composeSystemPrompt({ base: DEFINITION_SYSTEM_PROMPT, instanceInstructions }),
        );
      } finally {
        // `platform_settings` is a single global row on the shared test database — never leave it
        // set for the next file (or the next local run).
        await withAdminClient(pool, (client) =>
          updatePlatformSettings(client, { instanceInstructions: '' }, null),
        );
      }
    });
  });

  // R-54 (2026-10-02 review, decision D-12): `invokeWorkerCreate` dedupes on the stored key the
  // capability handler always passes — a derived (`auto:`) key only against a Task that is not yet
  // terminal, an explicit key against its one Task whatever its status. Each test uses its own
  // principal so its running Tasks never count against another test's concurrency quota.
  describe('R-54 — invoke_worker idempotency key (docs/code-review-2026-10-02.md)', () => {
    async function entryCaller(principalId: string, role: Role) {
      const sessionId = await insertSession('entry', principalId, principalId);
      const issued = await issueTestHandle(sessionId, role, entryScope());
      return { principalId, channel: 'handle' as const, claims: claimsFromIssued(issued) };
    }

    async function countTasksByKey(principalId: string, idempotencyKey: string): Promise<number> {
      return inTx(principalId, async (client) => {
        const result = await client.query<{ n: number }>(
          'select count(*)::int as n from tasks where workspace_id = $1 and idempotency_key = $2',
          [workspaceId, idempotencyKey],
        );
        return result.rows[0]?.n ?? 0;
      });
    }

    it('a duplicate with the same derived key returns the running Task; once that Task is terminal, an identical call starts a new one', async () => {
      const principalId = await adminInsertPrincipal('owner', 'r54-derived');
      const caller = await entryCaller(principalId, 'owner');
      const supervisorClient = new FakeTaskSupervisorClient();
      const idempotencyKey = `auto:${caller.claims.sid}:${workerDefinitionId}@1:${randomUUID()}`;
      const input = {
        definitionId: workerDefinitionId,
        version: 1,
        input: { job: 'r54-derived' },
        wait: false,
        idempotencyKey,
      };

      const first = await invokeWorker(workspaceId, caller, input, deps(supervisorClient));
      const duplicate = await invokeWorker(workspaceId, caller, input, deps(supervisorClient));
      expect(duplicate).toMatchObject({
        taskId: first.taskId,
        workerRunId: first.workerRunId,
        status: 'running',
      });
      expect(supervisorClient.spawnCalls).toHaveLength(1);

      await failTaskAndReapWorkerRuns(
        deps(supervisorClient),
        workspaceId,
        principalId,
        first.taskId,
        'worker_failed',
      );

      const next = await invokeWorker(workspaceId, caller, input, deps(supervisorClient));
      expect(next.taskId).not.toBe(first.taskId);
      expect(next.status).toBe('running');
      expect(supervisorClient.spawnCalls).toHaveLength(2);
      expect(await countTasksByKey(principalId, idempotencyKey)).toBe(2);
    });

    it('two identical calls sent together start one Task and one Worker', async () => {
      const principalId = await adminInsertPrincipal('owner', 'r54-concurrent');
      const caller = await entryCaller(principalId, 'owner');
      const supervisorClient = new FakeTaskSupervisorClient();
      const idempotencyKey = `auto:${caller.claims.sid}:${workerDefinitionId}@1:${randomUUID()}`;
      const input = {
        definitionId: workerDefinitionId,
        version: 1,
        input: { job: 'r54-concurrent' },
        wait: false,
        idempotencyKey,
      };

      const [a, b] = await Promise.all([
        invokeWorker(workspaceId, caller, input, deps(supervisorClient)),
        invokeWorker(workspaceId, caller, input, deps(supervisorClient)),
      ]);
      expect(b.taskId).toBe(a.taskId);
      expect(b.workerRunId).toBe(a.workerRunId);
      expect(supervisorClient.spawnCalls).toHaveLength(1);
      expect(await countTasksByKey(principalId, idempotencyKey)).toBe(1);
    });

    it('an explicit key returns its Task whatever its status, and a fresh key starts a second Worker alongside a running one', async () => {
      const principalId = await adminInsertPrincipal('owner', 'r54-explicit');
      const caller = await entryCaller(principalId, 'owner');
      const supervisorClient = new FakeTaskSupervisorClient();
      const explicitKey = (key: string) => `explicit:${principalId}:${caller.claims.sid}:${key}`;
      const input = (key: string) => ({
        definitionId: workerDefinitionId,
        version: 1,
        input: { job: 'r54-explicit' },
        wait: false,
        idempotencyKey: explicitKey(key),
      });

      const first = await invokeWorker(
        workspaceId,
        caller,
        input('call-1'),
        deps(supervisorClient),
      );
      await failTaskAndReapWorkerRuns(
        deps(supervisorClient),
        workspaceId,
        principalId,
        first.taskId,
        'worker_failed',
      );
      const replay = await invokeWorker(
        workspaceId,
        caller,
        input('call-1'),
        deps(supervisorClient),
      );
      expect(replay).toMatchObject({
        taskId: first.taskId,
        workerRunId: first.workerRunId,
        status: 'failed',
        failureReason: 'worker_failed',
      });
      expect(supervisorClient.spawnCalls).toHaveLength(1);

      const running = await invokeWorker(
        workspaceId,
        caller,
        input('call-2'),
        deps(supervisorClient),
      );
      const alongside = await invokeWorker(
        workspaceId,
        caller,
        input('call-3'),
        deps(supervisorClient),
      );
      expect(running.status).toBe('running');
      expect(alongside.status).toBe('running');
      expect(alongside.taskId).not.toBe(running.taskId);
      expect(supervisorClient.spawnCalls).toHaveLength(3);
    });
  });
});
