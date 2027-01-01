import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ObserveResponse } from '@nexttime/gatekeeper-base';
import { IllegalTransition, type Operation, type TaskFailureReason } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { type PoolLike, createPool, withWorkspace } from '../../adapters/db/pool.js';
import {
  type GateTarget,
  type GatekeeperCallInput,
  GatekeeperClientError,
} from '../../adapters/gatekeeper-client/index.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import {
  ActionReconciliationForbiddenError,
  ActionRequestNotFoundError,
  ApprovalDrainer,
  approveActionRequest,
  claimReconcileCheck,
  ensureReconcileCheck,
  expireActionRequest,
  getActionRequest,
  markActionRequestExecuted,
  markActionRequestFailed,
  readReconcileChecks,
  rejectActionRequest,
  requestAction,
  startActionRequestExecution,
  withdrawActionRequest,
} from '../../governance/approval/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
import {
  SYSTEM_ACTOR_PLACEHOLDER,
  importManifest,
  proposeOperation,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { checkIG1, checkIG5, checkIG9 } from '../../substrate/audit/goal-invariant-checks.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { createAdminWithTransaction } from '../gateway/action-executor.js';
import { registerActionRequestDrainConsumer } from '../gateway/action-request-drain-consumer.js';
import { reportTaskOutcome } from '../task/attribution.js';
import {
  GoalStepClosedError,
  RunConfigSnapshotSchema,
  RunSpecSchema,
  STEP_ATTEMPT_PAUSED_DETAIL,
  type TaskRuntimeDeps,
  allotChildTokenBudget,
  completeTaskWithResult,
  lockGoalStepForNewWork,
  reactToSupervisorStatus,
} from '../task/index.js';
import { failTaskAndReapWorkerRuns } from '../task/lifecycle.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { listDueAbsenceBaselines, runAbsenceBaseline } from './absence-baseline.js';
import { listAbsenceBaselines } from './absence-baselines.js';
import {
  type DueAcceptanceCheck,
  listDueAcceptanceChecks,
  runAcceptanceCheck,
  runAcceptanceCheckTick,
} from './acceptance-check.js';
import { listAcceptanceChecks, listStepAcceptanceChecks } from './acceptance-checks.js';
import {
  GOAL_OUTCOME_NOTE_MAX,
  confirmGoalAcceptance,
  endGoalRun,
  readGoalAcceptance,
} from './acceptance.js';
import {
  DEFAULT_BLOCKED_RETRY_RECHECK_MS,
  type GoalAdvancerOptions,
  advanceGoalRun,
} from './advance.js';
import {
  type GoalCleanupCursor,
  type GoalWakeEventSource,
  claimDueGoalRuns,
  markReconcileDue,
  recordAdvanceFailure,
  registerGoalWakeConsumer,
  runGoalAdvancerTick,
  sweepGoalCancelCleanup,
} from './advancer.js';
import { GOAL_CANCELLED_WITHDRAW_REASON } from './cancelling.js';
import { comparedValuesAgree } from './compare.js';
import { cancelGoalRun, pauseGoalRun, releaseGoalRunHold, resumeGoalRun } from './control.js';
import { takeCheckBaselines } from './fake-check-baselines.js';
import { GoalPlanValidationError, nestedProblem } from './plan.js';
import { getGoalRun, getPlanRevision, listStepRuns } from './reads.js';
import {
  type DueReconcileCheck,
  listDueReconcileChecks,
  runReconcileCheck,
  runReconcileCheckTick,
} from './reconcile-check.js';
import { listGoalRunUnresolvedActions, reconcileGoalAction } from './reconcile.js';
import { GOAL_REVISED_WITHDRAW_REASON, reviseGoalRun } from './revise.js';
import {
  GoalRunForbiddenError,
  GoalRunStateError,
  confirmGoalRun,
  createGoalRun,
} from './service.js';
import type { GoalRunBudget, GoalRunRow, StepRunRow } from './types.js';
import { summarizeGoalRuns } from './views.js';

/**
 * application/goal/advancer.integration (S11 GO2, GO3a): the deterministic advancer against real
 * Postgres and the real Task path (`createStepAttemptTask` → `spawnWorkerRun` → the Handle mint),
 * with an in-memory worker-supervisor. The scenarios are the plan's §7.2 rows GO2 owns — S1, S2,
 * S3, S9, S10, S12 — plus the rules around them: confirmation (I-G3), retries and backoff, the wait
 * on the step (§4.8), plan fencing (I-G2) and pinned configuration (§4.4); GO3a's: a person
 * pausing, resuming and cancelling a run, S7, the I-G9 entry check and the goal's token headroom;
 * and GO3b's: an owner's hold, revising a paused run (S8: terminated or let finish, requests
 * released one by one), a step judged only once its nested child Tasks ended, verification only
 * once nothing of the run is left running, and a run whose advances keep failing (legacy 356);
 * and GO3c's: a person's finding on an action whose outcome is unknown and the requester's
 * re-execute decision, a finding that resumes no run (the requester does), scenarios S5 and S11;
 * and GO3d's: the platform's reconcile check a step declares (scenario S4, both ways), its refusals,
 * retries and fencing, and the plan checks of a declaration; and GO4a's: verifying a run — its
 * acceptance observations and the requester's confirmation, scenario S6 (a check that never passes
 * pauses the run with its evidence), the requester's outcome and what it overrides, a round ended
 * by a pause, a hold or a cancel, the scan's part, and the plan checks of an acceptance check.
 *
 * Every test advances its own GoalRuns by id (`advanceGoalRun`): the claim and the reconcile scan
 * are cross-workspace, and the shared database holds other files' rows, so tests that exercise
 * them look only for their own runs in the result. Each test's requester is a fresh member — a
 * test leaves running Tasks behind, and they count against that principal's concurrency quota.
 *
 * Gated on `DATABASE_URL`.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET: GoalRunBudget = {
  maxTokens: 1_000_000,
  maxSteps: 50,
  maxRevisions: 5,
  maxWallClockSeconds: 3600,
};
const NO_BACKOFF: GoalAdvancerOptions = { retryBackoffMs: () => 0 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every spawn starts `running`; tests move a run's status to simulate a crash. */
class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly spawnCalls: TaskSpawnInput[] = [];
  readonly statuses = new Map<string, TaskSupervisorStatus>();

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    this.spawnCalls.push(input);
    const containerId = `container-${input.workerRunId}`;
    this.statuses.set(input.workerRunId, {
      workerRunId: input.workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId,
      ip: '198.51.100.20',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.20' };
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

  setStatus(workerRunId: string, patch: Partial<TaskSupervisorStatus>): void {
    const existing = this.statuses.get(workerRunId);
    if (!existing) throw new Error(`no status seeded for ${workerRunId}`);
    this.statuses.set(workerRunId, { ...existing, ...patch });
  }
}

/** Records the wake consumer's subscriptions so a test delivers events by hand. */
class FakeWakeSource implements GoalWakeEventSource {
  private readonly consumers = new Map<string, (event: DomainEvent) => Promise<void> | void>();

  subscribe<T extends 'TaskUpdated' | 'ActionRequestUpdated'>(
    eventType: T,
    consumer: (event: Extract<DomainEvent, { type: T }>) => Promise<void> | void,
  ): () => void {
    this.consumers.set(eventType, consumer as (event: DomainEvent) => Promise<void> | void);
    return () => {
      this.consumers.delete(eventType);
    };
  }

  async deliver(event: DomainEvent): Promise<void> {
    await this.consumers.get(event.type)?.(event);
  }
}

/** GO3d: the gate side of a reconcile check — records each observe call and answers it with
 *  `answer`, which a test sets. Nothing else of a gate is reachable from the check. */
class FakeObserveClient {
  readonly calls: Array<{ readonly target: GateTarget; readonly input: GatekeeperCallInput }> = [];
  answer: (input: GatekeeperCallInput) => Promise<ObserveResponse> = async () => ({ data: null });

  async observe(target: GateTarget, input: GatekeeperCallInput): Promise<ObserveResponse> {
    this.calls.push({ target, input });
    return this.answer(input);
  }
}

interface StepSpec {
  readonly key: string;
  readonly dependsOn?: readonly string[];
  readonly maxAttempts?: number;
  readonly input?: unknown;
  readonly reconcile?: readonly unknown[];
  readonly acceptance?: readonly unknown[];
  readonly outputSchema?: unknown;
}

interface AttemptTaskRow {
  id: string;
  status: string;
  step_attempt: number;
  failure_reason: string | null;
  run_config_snapshot: unknown;
  token_budget: string | null;
  duration_limit_sec: number;
  plan_revision: number;
  goal_run_id: string;
  on_behalf_of: string;
  created_by_activity_id: string | null;
}

describe.runIf(DATABASE_URL !== undefined)(
  'application/goal advancer (S11 GO2, integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let worker: { definitionId: string; version: number };
    const supervisor = new FakeTaskSupervisorClient();

    const taskRuntime = (overrides: Partial<TaskRuntimeDeps> = {}): TaskRuntimeDeps => ({
      pool,
      privateKey,
      supervisorClient: supervisor,
      ...overrides,
    });

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });

    /** A write with the guards off — for state the GO2 write paths cannot reach yet (a revision
     *  adopted without GO3's revise path) or a test fixture (a deprecated version). */
    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        return (await client.query(sql, [...params])).rows as T[];
      });

    const asRequester = <T>(requesterId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: requesterId }, fn);

    async function newPrincipal(role = 'member'): Promise<string> {
      const id = randomUUID();
      await admin((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', $3, $4)`,
          [workspaceId, id, role, `requester-${id.slice(0, 8)}`],
        ),
      );
      return id;
    }

    async function publish(definition: Record<string, unknown>) {
      const proposed = await asRequester(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition,
        }),
      );
      await asRequester(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      return { definitionId: proposed.id, version: proposed.version };
    }

    function planOf(steps: readonly StepSpec[], ref = worker) {
      return {
        steps: steps.map((step) => ({
          key: step.key,
          worker: ref,
          input: step.input ?? { step: step.key },
          ...(step.dependsOn ? { dependsOn: step.dependsOn } : {}),
          ...(step.maxAttempts ? { maxAttempts: step.maxAttempts } : {}),
          ...(step.reconcile ? { reconcile: step.reconcile } : {}),
          ...(step.acceptance ? { acceptance: step.acceptance } : {}),
          ...(step.outputSchema ? { outputSchema: step.outputSchema } : {}),
        })),
      };
    }

    async function proposeGoal(
      requesterId: string,
      steps: readonly StepSpec[],
      budget: GoalRunBudget = BUDGET,
      ref = worker,
    ): Promise<string> {
      const created = await asRequester(requesterId, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId,
          proposedBy: requesterId,
          statement: 'reach the goal',
          plan: planOf(steps, ref),
          budget,
        }),
      );
      return created.goalRunId;
    }

    async function startGoal(
      requesterId: string,
      steps: readonly StepSpec[],
      budget: GoalRunBudget = BUDGET,
      ref = worker,
    ): Promise<string> {
      const goalRunId = await proposeGoal(requesterId, steps, budget, ref);
      await asRequester(requesterId, (client) =>
        confirmGoalRun(client, workspaceId, { goalRunId, revision: 1, confirmedBy: requesterId }),
      );
      return goalRunId;
    }

    const startErrors: unknown[] = [];

    function advance(
      goalRunId: string,
      requesterId: string,
      options: GoalAdvancerOptions = NO_BACKOFF,
      overrides: { pool?: PoolLike; taskRuntime?: TaskRuntimeDeps } = {},
    ) {
      return advanceGoalRun(
        {
          pool: overrides.pool ?? pool,
          taskRuntime: overrides.taskRuntime ?? taskRuntime(),
          options,
          onStartError: (err) => startErrors.push(err),
        },
        { workspaceId, goalRunId, requesterId },
      );
    }

    /** S11 「门确认不存在」 B-c: takes the run's due absence baselines with `gatekeeperClient`
     *  answering with the thing, whatever it answers otherwise — how a run with absence checks gets
     *  past its baselines to its first step. Returns how many it took. */
    async function seeAbsenceBaselines(
      goalRunId: string,
      gatekeeperClient: FakeObserveClient,
    ): Promise<number> {
      const due = (await listDueAbsenceBaselines(pool, 1000)).filter(
        (candidate) => candidate.goalRunId === goalRunId,
      );
      const answer = gatekeeperClient.answer;
      gatekeeperClient.answer = async () => ({ data: { name: 'web', state: 'running' } });
      try {
        for (const baseline of due) {
          expect(await runAbsenceBaseline({ pool, gatekeeperClient }, baseline)).toBe(
            'seen_present',
          );
        }
      } finally {
        gatekeeperClient.answer = answer;
      }
      return due.length;
    }

    const goalOf = async (goalRunId: string): Promise<GoalRunRow> => {
      const goal = await admin((client) => getGoalRun(client, workspaceId, goalRunId));
      if (!goal) throw new Error(`no goal run ${goalRunId}`);
      return goal;
    };

    async function stepsOf(goalRunId: string): Promise<Record<string, StepRunRow>> {
      const rows = await admin((client) => listStepRuns(client, workspaceId, goalRunId));
      return Object.fromEntries(
        rows.filter((row) => row.status !== 'superseded').map((row) => [row.stepKey, row]),
      );
    }

    const attemptTasks = (stepRunId: string) =>
      admin(async (client) => {
        const result = await client.query<AttemptTaskRow>(
          `select id, status, step_attempt, failure_reason, run_config_snapshot, token_budget,
                  duration_limit_sec, plan_revision, goal_run_id, on_behalf_of,
                  created_by_activity_id
             from tasks
            where workspace_id = $1 and step_run_id = $2 and step_attempt is not null
            order by step_attempt`,
          [workspaceId, stepRunId],
        );
        return result.rows;
      });

    const goalTaskCount = async (goalRunId: string) =>
      Number(
        (
          await admin((client) =>
            client.query<{ count: string }>(
              'select count(*) from tasks where workspace_id = $1 and goal_run_id = $2',
              [workspaceId, goalRunId],
            ),
          )
        ).rows[0]?.count,
      );

    const runsOf = (taskId: string) =>
      admin(async (client) => {
        const result = await client.query<{ id: string; status: string }>(
          'select id, status from worker_runs where workspace_id = $1 and task_id = $2 order by started_at, id',
          [workspaceId, taskId],
        );
        return result.rows;
      });

    async function latestAttempt(stepRunId: string): Promise<AttemptTaskRow> {
      const tasks = await attemptTasks(stepRunId);
      const latest = tasks[tasks.length - 1];
      if (!latest) throw new Error(`step ${stepRunId} has no attempt Task`);
      return latest;
    }

    async function latestRun(stepRunId: string): Promise<string> {
      const task = await latestAttempt(stepRunId);
      const [run] = await runsOf(task.id);
      if (!run) throw new Error(`attempt Task ${task.id} has no WorkerRun`);
      return run.id;
    }

    /** The Worker of the step's latest attempt reports its result (`report_task_result`). */
    async function completeStep(
      stepRunId: string,
      requesterId: string,
      output?: Record<string, unknown>,
    ): Promise<string> {
      const task = await latestAttempt(stepRunId);
      const runId = await latestRun(stepRunId);
      await asRequester(requesterId, (client) =>
        completeTaskWithResult(client, workspaceId, requesterId, task.id, runId, {
          summary: 'done',
          ...(output ? { output } : {}),
        }),
      );
      return task.id;
    }

    async function failStep(stepRunId: string, requesterId: string, reason: TaskFailureReason) {
      const task = await latestAttempt(stepRunId);
      await failTaskAndReapWorkerRuns(taskRuntime(), workspaceId, requesterId, task.id, reason);
      return task.id;
    }

    /** S11 GO5d-1: each step's latest attempt ends without a result, the advance reworks it once,
     *  and the rework ends without one too — the steps fail `contract_violation` for a person. */
    async function failWithoutResultTwice(
      goalRunId: string,
      stepRunIds: readonly string[],
      requesterId: string,
    ) {
      for (const id of stepRunIds) await failStep(id, requesterId, 'no_result');
      await advance(goalRunId, requesterId);
      for (const id of stepRunIds) await failStep(id, requesterId, 'no_result');
      await advance(goalRunId, requesterId);
    }

    /** An ActionRequest of the step, raised by `workerRunId`. */
    async function seedAction(
      stepRunId: string,
      workerRunId: string | null,
      status: string,
      failureKind: string | null = null,
    ): Promise<string> {
      const rows = await raw<{ id: string }>(
        `insert into action_requests (workspace_id, status, gatekeeper_id, action_kind, blast_radius,
           policy_decision, await_decision, on_behalf_of, actor_runtime, requested_at,
           step_run_id, parent_worker_run_id, failure_kind)
         values ($1, $2, $3, 'test.go2.action', 'low', $4, false, $5, 'pi', now(), $6, $7, $8)
         returning id`,
        [
          workspaceId,
          status,
          randomUUID(),
          // The table's checks tie executing/executed under `require_approval`, and approved/rejected,
          // to a decision row; the advancer reads only the status, so the fixture skips them.
          status === 'denied' ? 'deny' : 'allow',
          ownerId,
          stepRunId,
          workerRunId,
          failureKind,
        ],
      );
      return rows[0]?.id as string;
    }

    const setActionStatus = (id: string, status: string, failureKind: string | null = null) =>
      raw(
        'update action_requests set status = $3, failure_kind = $4 where workspace_id = $1 and id = $2',
        [workspaceId, id, status, failureKind],
      );

    const isDue = async (goalRunId: string) =>
      (
        await admin((client) =>
          client.query<{ due: boolean | null }>(
            'select next_tick_at <= now() as due from goal_runs where workspace_id = $1 and id = $2',
            [workspaceId, goalRunId],
          ),
        )
      ).rows[0]?.due === true;

    const outboxCount = async (eventType: string, goalRunId: string) =>
      Number(
        (
          await admin((client) =>
            client.query<{ count: string }>(
              `select count(*) from outbox
                where workspace_id = $1 and event_type = $2 and payload ->> 'goalRunId' = $3`,
              [workspaceId, eventType, goalRunId],
            ),
          )
        ).rows[0]?.count,
      );

    const stepAudit = (goalRunId: string) =>
      admin(async (client) => {
        const result = await client.query<{
          action: string;
          actor_principal_id: string;
          resource_id: string;
          payload: Record<string, unknown>;
        }>(
          `select action, actor_principal_id, resource_id, payload from audit_records
            where workspace_id = $1 and resource_type = 'step_run' and payload ->> 'goalRunId' = $2
            order by created_at, id`,
          [workspaceId, goalRunId],
        );
        return result.rows;
      });

    const goalAudit = (goalRunId: string) =>
      admin(async (client) => {
        const result = await client.query<{ action: string; payload: Record<string, unknown> }>(
          `select action, payload from audit_records
            where workspace_id = $1 and resource_type = 'goal_run' and resource_id = $2
            order by created_at, id`,
          [workspaceId, goalRunId],
        );
        return result.rows;
      });

    /** Adopts a revision 2 of `steps` without superseding anything — what GO3's revise path must
     *  never leave, written with the guards off. */
    async function adoptUnsupersededRevision(
      goalRunId: string,
      requesterId: string,
      steps: readonly StepSpec[],
    ) {
      await raw(
        `insert into plan_revisions (workspace_id, goal_run_id, revision, based_on_revision, status,
           plan, proposed_by, decided_by, decided_at)
         values ($1, $2, 2, 1, 'accepted', $3::jsonb, $4, $4, now())`,
        [workspaceId, goalRunId, JSON.stringify(planOf(steps)), requesterId],
      );
      await raw('update goal_runs set current_revision = 2 where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'go2-goal-advancer',
          ]);
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
      worker = await publish({ systemPrompt: 'You do one step of a goal.' });
    });

    afterAll(async () => {
      // Leave nothing for another file's kernel to advance: this file's runs end here.
      await raw(
        `update goal_runs set status = 'cancelled', pause_reason = null, paused_by = null,
                paused_by_authority = null, ended_at = now(), next_tick_at = null
          where workspace_id = $1 and status not in ('completed', 'cancelled', 'failed')`,
        [workspaceId],
      );
      await pool.end();
    });

    // -------------------------------------------------------------------------------------------

    describe('proposing and confirming (I-G3)', () => {
      it('only the requester confirms; revision 1 is accepted and adopted together; steps start pending', async () => {
        const requester = await newPrincipal();
        const someoneElse = await newPrincipal();
        const goalRunId = await proposeGoal(requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'] },
        ]);
        expect((await goalOf(goalRunId)).status).toBe('proposed');
        expect(await stepsOf(goalRunId)).toEqual({});

        for (const other of [someoneElse, ownerId]) {
          await expect(
            asRequester(other, (client) =>
              confirmGoalRun(client, workspaceId, { goalRunId, revision: 1, confirmedBy: other }),
            ),
          ).rejects.toBeInstanceOf(GoalRunForbiddenError);
        }
        // Only the proposal the requester read is confirmed (S11 GO5b).
        await expect(
          asRequester(requester, (client) =>
            confirmGoalRun(client, workspaceId, { goalRunId, revision: 2, confirmedBy: requester }),
          ),
        ).rejects.toBeInstanceOf(GoalRunStateError);

        const confirmed = await asRequester(requester, (client) =>
          confirmGoalRun(client, workspaceId, { goalRunId, revision: 1, confirmedBy: requester }),
        );
        const goal = await goalOf(goalRunId);
        expect(goal).toMatchObject({ status: 'running', currentRevision: 1 });
        expect(goal.confirmedAt).not.toBeNull();
        expect(await isDue(goalRunId)).toBe(true);
        const revision = await admin((client) =>
          client.query<{ status: string; decided_by: string }>(
            'select status, decided_by from plan_revisions where workspace_id = $1 and goal_run_id = $2',
            [workspaceId, goalRunId],
          ),
        );
        expect(revision.rows).toEqual([{ status: 'accepted', decided_by: requester }]);
        const steps = await stepsOf(goalRunId);
        expect(Object.keys(steps).sort()).toEqual(['a', 'b']);
        for (const step of Object.values(steps)) {
          expect(step).toMatchObject({
            status: 'pending',
            attemptCount: 0,
            introducedInRevision: 1,
          });
        }
        expect(await goalTaskCount(goalRunId)).toBe(0);
        expect(confirmed).toEqual({
          status: 'running',
          changed: true,
          createdStepRunIds: expect.arrayContaining(Object.values(steps).map((step) => step.id)),
        });
        expect(confirmed.createdStepRunIds).toHaveLength(2);

        // Sent again (scenario S3): nothing changes — no second acceptance, no second StepRun.
        const again = await asRequester(requester, (client) =>
          confirmGoalRun(client, workspaceId, { goalRunId, revision: 1, confirmedBy: requester }),
        );
        expect(again).toEqual({ status: 'running', changed: false, createdStepRunIds: [] });
        expect(Object.keys(await stepsOf(goalRunId)).sort()).toEqual(['a', 'b']);
      });

      it('refuses a plan with a cycle, an unknown dependency or an unpublished worker', async () => {
        const requester = await newPrincipal();
        const propose = (plan: unknown) =>
          asRequester(requester, (client) =>
            createGoalRun(client, workspaceId, {
              requesterId: requester,
              proposedBy: requester,
              statement: 'bad plan',
              plan,
              budget: BUDGET,
            }),
          );
        await expect(
          propose(
            planOf([
              { key: 'a', dependsOn: ['b'] },
              { key: 'b', dependsOn: ['a'] },
            ]),
          ),
        ).rejects.toBeInstanceOf(GoalPlanValidationError);
        await expect(propose(planOf([{ key: 'a', dependsOn: ['nope'] }]))).rejects.toBeInstanceOf(
          GoalPlanValidationError,
        );
        await expect(
          propose(planOf([{ key: 'a' }], { definitionId: randomUUID(), version: 1 })),
        ).rejects.toBeInstanceOf(GoalPlanValidationError);
        await expect(
          propose({ steps: [{ key: 'a', worker, acceptance: 'always' }] }),
        ).rejects.toBeInstanceOf(GoalPlanValidationError);
      });

      it('legacy 981: refuses a nested step when proposed, and when a proposal stored before says it is confirmed', async () => {
        const requester = await newPrincipal();
        const nestedPlan = { steps: [{ key: 'n', worker, input: { step: 'n' }, nested: true }] };
        const problemsOf = async (call: Promise<unknown>) => {
          const err = await call.then(
            () => null,
            (thrown: unknown) => thrown,
          );
          expect(err).toBeInstanceOf(GoalPlanValidationError);
          return (err as GoalPlanValidationError).problems;
        };
        expect(
          await problemsOf(
            asRequester(requester, (client) =>
              createGoalRun(client, workspaceId, {
                requesterId: requester,
                proposedBy: requester,
                statement: 'a team',
                plan: nestedPlan,
                budget: BUDGET,
              }),
            ),
          ),
        ).toEqual([nestedProblem('n')]);

        // A proposal written before the refusal: confirming it checks the plan again, so the
        // step never starts on a Handle it would read as able to start a team.
        const goalRunId = await admin(async (client) => {
          const goal = await client.query<{ id: string }>(
            `insert into goal_runs (workspace_id, on_behalf_of, statement, budget_max_tokens,
               budget_max_steps, budget_max_revisions, budget_max_wall_clock_seconds)
             values ($1, $2, 'a team, proposed before', $3, $4, $5, $6) returning id`,
            [
              workspaceId,
              requester,
              BUDGET.maxTokens,
              BUDGET.maxSteps,
              BUDGET.maxRevisions,
              BUDGET.maxWallClockSeconds,
            ],
          );
          const id = goal.rows[0]?.id as string;
          await client.query(
            `insert into plan_revisions (workspace_id, goal_run_id, revision, plan, proposed_by,
               validation)
             values ($1, $2, 1, $3::jsonb, $4, $5::jsonb)`,
            [
              workspaceId,
              id,
              JSON.stringify(nestedPlan),
              requester,
              JSON.stringify({ valid: true, steps: 1, hints: [] }),
            ],
          );
          return id;
        });
        expect(
          await problemsOf(
            asRequester(requester, (client) =>
              confirmGoalRun(client, workspaceId, {
                goalRunId,
                revision: 1,
                confirmedBy: requester,
              }),
            ),
          ),
        ).toEqual([nestedProblem('n')]);
        expect(await goalOf(goalRunId)).toMatchObject({ status: 'proposed' });
        expect(await goalTaskCount(goalRunId)).toBe(0);
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('S1: A and B in parallel, then C, with nobody in the chat', () => {
      it('runs every step to the end and hands the run to verification', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [
          { key: 'a' },
          { key: 'b' },
          { key: 'c', dependsOn: ['a', 'b'] },
        ]);
        const spawnsBefore = supervisor.spawnCalls.length;

        const first = await advance(goalRunId, requester);
        expect(first.startedTaskIds).toHaveLength(2);
        let steps = await stepsOf(goalRunId);
        expect(steps.a).toMatchObject({ status: 'running', attemptCount: 1 });
        expect(steps.b).toMatchObject({ status: 'running', attemptCount: 1 });
        expect(steps.c?.status).toBe('pending');
        expect(supervisor.spawnCalls.length - spawnsBefore).toBe(2);

        const [taskA] = await attemptTasks(steps.a?.id as string);
        expect(taskA).toMatchObject({
          status: 'running',
          step_attempt: 1,
          plan_revision: 1,
          goal_run_id: goalRunId,
          on_behalf_of: requester,
          created_by_activity_id: null,
        });
        const snapshot = RunConfigSnapshotSchema.parse(taskA?.run_config_snapshot);
        expect(snapshot.definition).toEqual({ id: worker.definitionId, version: worker.version });
        expect(snapshot.handle.capabilities).not.toContain('invoke_worker');
        expect(snapshot.handle.capabilities).not.toContain('find_workers');
        // Legacy 642: `worker` declares no `capabilities`, so its Worker holds the default, which no
        // longer starts Workers — and the step still runs, to the end below: the advancer starts a
        // step's Worker itself, never through a Worker's invoke_worker. The Handle the WorkerRun
        // was minted with is the snapshot's.
        const minted = await admin((client) =>
          client.query<{ scope: { capabilities: string[] } }>(
            `select h.scope from worker_runs w
               join capability_handles h
                 on h.workspace_id = w.workspace_id and h.session_id = w.session_id
              where w.workspace_id = $1 and w.task_id = $2`,
            [workspaceId, taskA?.id],
          ),
        );
        expect([...(minted.rows[0]?.scope.capabilities ?? [])].sort()).toEqual(
          [...snapshot.handle.capabilities].sort(),
        );
        // S11 W1a: the attempt's WorkerRun records what it ran with (run-fingerprint.ts); where the
        // Task's snapshot says the same thing, the two agree.
        const runs = await admin((client) =>
          client.query<{ run_spec: unknown }>(
            'select run_spec from worker_runs where workspace_id = $1 and task_id = $2',
            [workspaceId, taskA?.id],
          ),
        );
        expect(runs.rows).toHaveLength(1);
        const runSpec = RunSpecSchema.parse(runs.rows[0]?.run_spec);
        expect(runSpec.definition).toEqual(snapshot.definition);
        expect(runSpec.model).toBe(snapshot.model);
        expect(runSpec.image).toBe(snapshot.image);
        expect(runSpec.systemPromptDigest).toBe(snapshot.systemPromptDigest);
        expect(snapshot.systemPromptDigest).not.toBeNull();
        // A running run is looked at again at its wall-clock deadline at the latest.
        expect(first.nextTickAt).not.toBeNull();

        await completeStep(steps.a?.id as string, requester);
        await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect(steps.a?.status).toBe('succeeded');
        expect(steps.b?.status).toBe('running');
        expect(steps.c?.status).toBe('pending');

        await completeStep(steps.b?.id as string, requester);
        const third = await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect(steps.b?.status).toBe('succeeded');
        expect(steps.c).toMatchObject({ status: 'running', attemptCount: 1 });
        expect(third.startedTaskIds).toHaveLength(1);

        await completeStep(steps.c?.id as string, requester);
        const last = await advance(goalRunId, requester);
        expect(last).toMatchObject({ status: 'verifying', nextTickAt: null });
        expect((await goalOf(goalRunId)).status).toBe('verifying');

        // Nothing went through the chat: no Turn was started for the run.
        const turns = await admin((client) =>
          client.query<{ count: string }>(
            "select count(*) from outbox where workspace_id = $1 and event_type = 'TurnStarted'",
            [workspaceId],
          ),
        );
        expect(Number(turns.rows[0]?.count)).toBe(0);
        // Every move is the advancer's, made for the requester, audited and announced.
        const audit = await stepAudit(goalRunId);
        expect(audit.length).toBeGreaterThan(0);
        for (const row of audit.filter((entry) => entry.action !== 'step_run.create')) {
          expect(row.actor_principal_id).toBe(requester);
          expect(row.payload.by).toBe('advancer');
        }
        expect(await outboxCount('StepRunUpdated', goalRunId)).toBe(audit.length);
        // propose, confirm, verify — and (legacy 1065) its round, with no check the platform makes,
        // asks the requester.
        expect(await outboxCount('GoalRunUpdated', goalRunId)).toBe(4);
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('S2: a kernel that dies mid-advance or mid-Task loses nothing', () => {
      it('an advance that dies before it commits leaves nothing behind; the run is claimed again after the lease', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'a' }, { key: 'b' }]);
        // A lease no check below can outlive: the 50 ms one this took raced the next query on a
        // loaded runner (the run read as due again before `isDue` ran). The lease running out is
        // played by moving `next_tick_at` back below, not by sleeping past it.
        const claimed = await claimDueGoalRuns(pool, { limit: 10_000, leaseMs: 60_000 });
        expect(claimed.map((target) => target.goalRunId)).toContain(goalRunId);
        expect(await isDue(goalRunId)).toBe(false);

        const crashing: PoolLike = {
          async connect() {
            const client = await pool.connect();
            const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
            (client as { query: unknown }).query = async (...args: unknown[]) => {
              const [text, params] = args as [unknown, unknown[] | undefined];
              if (
                typeof text === 'string' &&
                text.includes('update step_runs') &&
                params?.[2] === 'running'
              ) {
                throw new Error('simulated crash mid-advance');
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
        await expect(advance(goalRunId, requester, NO_BACKOFF, { pool: crashing })).rejects.toThrow(
          'simulated crash mid-advance',
        );
        // The Task insert rolled back with the step's move: no orphan attempt, nothing unblocked.
        expect(await goalTaskCount(goalRunId)).toBe(0);
        const steps = await stepsOf(goalRunId);
        expect(steps.a?.status).toBe('pending');
        expect(steps.b?.status).toBe('pending');

        // The crash left the lease as it was: the run is not due until it runs out.
        expect(await isDue(goalRunId)).toBe(false);
        await admin((client) =>
          client.query(
            "update goal_runs set next_tick_at = now() - interval '1 second' where workspace_id = $1 and id = $2",
            [workspaceId, goalRunId],
          ),
        );
        const again = await claimDueGoalRuns(pool, { limit: 10_000 });
        expect(again.map((target) => target.goalRunId)).toContain(goalRunId);
        await advance(goalRunId, requester);
        const after = await stepsOf(goalRunId);
        for (const key of ['a', 'b']) {
          const step = after[key] as StepRunRow;
          expect(step).toMatchObject({ status: 'running', attemptCount: 1 });
          const tasks = await attemptTasks(step.id);
          expect(tasks.map((task) => task.step_attempt)).toEqual([1]);
          expect(await runsOf(tasks[0]?.id as string)).toHaveLength(1);
        }
      });

      it('a Worker that crashes fails its attempt once, with no Task-internal retry; the step starts a new attempt on the same configuration', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        const runId = await latestRun(step.id);

        supervisor.setStatus(runId, { status: 'failed', exitCode: 137, reason: 'crashed' });
        await reactToSupervisorStatus(taskRuntime(), workspaceId, requester, runId);
        const [firstAttempt] = await attemptTasks(step.id);
        expect(firstAttempt).toMatchObject({ status: 'failed', failure_reason: 'worker_failed' });
        expect(await runsOf(firstAttempt?.id as string)).toEqual([
          { id: runId, status: 'terminated' },
        ]);

        // One advance: the attempt is recorded as a transient failure, retried (no backoff here)
        // and the next attempt started.
        const outcome = await advance(goalRunId, requester);
        expect(outcome.startedTaskIds).toHaveLength(1);
        const retried = (await stepsOf(goalRunId)).only as StepRunRow;
        expect(retried).toMatchObject({ status: 'running', attemptCount: 2 });
        const tasks = await attemptTasks(step.id);
        expect(tasks.map((task) => [task.step_attempt, task.status])).toEqual([
          [1, 'failed'],
          [2, 'running'],
        ]);
        const before = RunConfigSnapshotSchema.parse(tasks[0]?.run_config_snapshot);
        const now = RunConfigSnapshotSchema.parse(tasks[1]?.run_config_snapshot);
        expect(now.definition).toEqual(before.definition);
        expect(now.skills).toEqual(before.skills);
        expect(now.model).toEqual(before.model);
        expect(now.image).toEqual(before.image);
        // Audit rows of one transaction share `created_at`: compare them as a set.
        const audit = await stepAudit(goalRunId);
        expect(audit.map((row) => row.action).sort()).toEqual(
          [
            'step_run.create',
            'step_run.unblock',
            'step_run.start',
            'step_run.fail',
            'step_run.retry',
            'step_run.start',
          ].sort(),
        );
        expect(audit.find((row) => row.action === 'step_run.fail')?.payload).toMatchObject({
          taskId: tasks[0]?.id,
          attempt: 1,
          taskFailureReason: 'worker_failed',
        });

        await completeStep(step.id, requester);
        expect((await advance(goalRunId, requester)).status).toBe('verifying');
        const ig1 = await pool.connect().then(async (client) => {
          try {
            return await checkIG1(client, 100_000);
          } finally {
            client.release();
          }
        });
        expect(ig1.sample.filter((line) => line.includes(step.id))).toEqual([]);
      });

      it('a kernel that dies between the advance and the spawn leaves a queued Task that comes back as a transient failure', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        const gone: PoolLike = {
          connect: () => Promise.reject(new Error('kernel gone')),
        };
        const errorsBefore = startErrors.length;
        const outcome = await advance(goalRunId, requester, NO_BACKOFF, {
          taskRuntime: taskRuntime({ pool: gone }),
        });
        expect(outcome.startedTaskIds).toHaveLength(1);
        expect(startErrors.length).toBeGreaterThan(errorsBefore);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        expect(step).toMatchObject({ status: 'running', attemptCount: 1 });
        const [queued] = await attemptTasks(step.id);
        expect(queued?.status).toBe('queued');
        expect(await runsOf(queued?.id as string)).toEqual([]);

        // What the reaper's `spawn_lost` sweep does to it after its threshold (reaper tests).
        await failTaskAndReapWorkerRuns(
          taskRuntime(),
          workspaceId,
          requester,
          queued?.id as string,
          'spawn_lost',
        );
        await advance(goalRunId, requester);
        const tasks = await attemptTasks(step.id);
        expect(tasks.map((task) => [task.step_attempt, task.status, task.failure_reason])).toEqual([
          [1, 'failed', 'spawn_lost'],
          [2, 'running', null],
        ]);
        expect(await runsOf(tasks[1]?.id as string)).toHaveLength(1);
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('S3: duplicate events neither duplicate Tasks nor advances', () => {
      it('wakes once per real change; a second advance on the same state moves nothing', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'] },
        ]);
        await advance(goalRunId, requester);
        expect(await isDue(goalRunId)).toBe(false);
        const source = new FakeWakeSource();
        const wakeErrors: unknown[] = [];
        const unsubscribe = registerGoalWakeConsumer(source, pool, (err) => wakeErrors.push(err));
        try {
          const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
          const taskA = await latestAttempt(stepA.id);

          // A Task that merely started does not wake the run.
          await source.deliver({
            type: 'TaskUpdated',
            workspaceId,
            taskId: taskA.id,
            status: 'running',
          });
          expect(await isDue(goalRunId)).toBe(false);

          await completeStep(stepA.id, requester);
          const finished: DomainEvent = {
            type: 'TaskUpdated',
            workspaceId,
            taskId: taskA.id,
            status: 'completed',
          };
          await source.deliver(finished);
          await source.deliver(finished);
          expect(await isDue(goalRunId)).toBe(true);

          await advance(goalRunId, requester);
          const stepEvents = await outboxCount('StepRunUpdated', goalRunId);
          const audit = await stepAudit(goalRunId);
          // The duplicate is delivered again after the advance, and the run advanced again.
          await source.deliver(finished);
          const repeat = await advance(goalRunId, requester);
          expect(repeat.startedTaskIds).toEqual([]);
          expect(await outboxCount('StepRunUpdated', goalRunId)).toBe(stepEvents);
          expect(await stepAudit(goalRunId)).toHaveLength(audit.length);
          const stepB = (await stepsOf(goalRunId)).b as StepRunRow;
          expect((await attemptTasks(stepB.id)).map((task) => task.step_attempt)).toEqual([1]);

          // ActionRequestUpdated: an action of the step that left flight wakes the run, twice
          // delivered or not; one still in flight does not.
          const runB = await latestRun(stepB.id);
          const pending = await seedAction(stepB.id, runB, 'pending_approval');
          await advance(goalRunId, requester);
          await source.deliver({
            type: 'ActionRequestUpdated',
            workspaceId,
            actionRequestId: pending,
            status: 'pending_approval',
          });
          expect(await isDue(goalRunId)).toBe(false);
          await setActionStatus(pending, 'executed');
          const executed: DomainEvent = {
            type: 'ActionRequestUpdated',
            workspaceId,
            actionRequestId: pending,
            status: 'executed',
          };
          await source.deliver(executed);
          await source.deliver(executed);
          expect(await isDue(goalRunId)).toBe(true);
          // An event about a request the run does not know is ignored.
          await source.deliver({
            type: 'ActionRequestUpdated',
            workspaceId,
            actionRequestId: randomUUID(),
            status: 'executed',
          });
          expect(wakeErrors).toEqual([]);
        } finally {
          unsubscribe();
        }
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('S9: a requester who lost authority starts nothing (I-G7)', () => {
      async function gatedSetup() {
        const requester = await newPrincipal();
        const gatekeeperId = await admin(async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ownerId,
          });
          const registered = await registerGatekeeper(client, workspaceId, {
            name: `go2-gate-${randomUUID().slice(0, 8)}`,
            transportKind: 'http',
            target: 'example-system',
            endpoint: 'http://127.0.0.1:9',
            connectionSecretSalt: 'go2-salt',
            activityId: activity.id,
            registeredBy: { id: ownerId, kind: 'human' },
          });
          await client.query(
            `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
             values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
            [workspaceId, requester, registered.gatekeeperId, ownerId],
          );
          return registered.gatekeeperId;
        });
        const gated = await publish({
          systemPrompt: 'You act on a gate.',
          capabilities: ['request_action'],
          gates: [gatekeeperId],
        });
        return { requester, gatekeeperId, gated };
      }

      it('a revoked gate grant pauses the run authority_lost before the next step starts', async () => {
        const { requester, gatekeeperId, gated } = await gatedSetup();
        const goalRunId = await startGoal(
          requester,
          [{ key: 'a' }, { key: 'b', dependsOn: ['a'] }],
          BUDGET,
          gated,
        );
        await advance(goalRunId, requester);
        const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
        const snapshot = RunConfigSnapshotSchema.parse(
          (await latestAttempt(stepA.id)).run_config_snapshot,
        );
        expect(snapshot.handle.gatekeepers).toEqual([gatekeeperId]);

        await admin((client) =>
          client.query(
            `update capability_grants set status = 'revoked', revoked_at = now()
              where workspace_id = $1 and principal_id = $2`,
            [workspaceId, requester],
          ),
        );
        await completeStep(stepA.id, requester);
        const outcome = await advance(goalRunId, requester);
        expect(outcome.status).toBe('paused');
        const goal = await goalOf(goalRunId);
        expect(goal).toMatchObject({ status: 'paused', pauseReason: 'authority_lost' });
        const steps = await stepsOf(goalRunId);
        expect(steps.a?.status).toBe('succeeded');
        expect(steps.b).toMatchObject({ status: 'ready', attemptCount: 0 });
        expect(await attemptTasks(steps.b?.id as string)).toEqual([]);
        // Paused: nothing scheduled until a person or an event moves it.
        expect(outcome.nextTickAt).toBeNull();
      });

      it('a requester demoted to a role that cannot start Workers, or disabled, starts nothing', async () => {
        for (const demote of [
          "update principals set role = 'auditor' where workspace_id = $1 and id = $2",
          'update principals set disabled_at = now() where workspace_id = $1 and id = $2',
        ]) {
          const requester = await newPrincipal();
          const goalRunId = await startGoal(requester, [
            { key: 'a' },
            { key: 'b', dependsOn: ['a'] },
          ]);
          await advance(goalRunId, requester);
          const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
          await completeStep(stepA.id, requester);
          await raw(demote, [workspaceId, requester]);
          await advance(goalRunId, requester);
          expect(await goalOf(goalRunId)).toMatchObject({
            status: 'paused',
            pauseReason: 'authority_lost',
          });
          const stepB = (await stepsOf(goalRunId)).b as StepRunRow;
          expect(stepB.status).toBe('ready');
          expect(await attemptTasks(stepB.id)).toEqual([]);
        }
      });

      // S10 E3-2c (#838 review): the evaluation seal pausing the requester's agents would refuse
      // the attempt's Worker start, which reads transient and spends the step's attempts.
      it('while the evaluation seal pauses the requester’s agents no attempt starts: the run pauses needs_decision, the refusal audited, and it waits for a person', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'] },
        ]);
        await advance(goalRunId, requester);
        const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
        await completeStep(stepA.id, requester);
        const holds = await admin((client) =>
          client.query<{ id: string }>(
            `insert into eval_seal_holds (workspace_id, principal_id, hits, places)
             values ($1, $2, 5, '{"capabilityResult": 5, "capabilityError": 0, "workerStart": 0}')
             returning id`,
            [workspaceId, requester],
          ),
        );
        const spawned = supervisor.spawnCalls.length;
        const outcome = await advance(goalRunId, requester);
        expect(outcome.status).toBe('paused');
        expect(outcome.nextTickAt).toBeNull();
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        const stepB = (await stepsOf(goalRunId)).b as StepRunRow;
        expect(stepB).toMatchObject({ status: 'ready', attemptCount: 0 });
        expect(await attemptTasks(stepB.id)).toEqual([]);
        expect(supervisor.spawnCalls).toHaveLength(spawned);
        const paused = (await goalAudit(goalRunId))
          .filter((row) => row.action === 'goal_run.pause')
          .at(-1)?.payload;
        expect(paused).toMatchObject({
          reason: 'needs_decision',
          detail: `step b: ${STEP_ATTEMPT_PAUSED_DETAIL}`,
        });
        // The same words whichever refusals opened the pause.
        expect(STEP_ATTEMPT_PAUSED_DETAIL).not.toMatch(/result|error|worker_start|capability/);
        const refused = await admin((client) =>
          client.query<{ actor_principal_id: string; payload: Record<string, unknown> }>(
            `select actor_principal_id, payload from audit_records
              where workspace_id = $1 and action = 'evaluation.seal_hold_refused'
                and actor_principal_id = $2`,
            [workspaceId, requester],
          ),
        );
        expect(refused.rows).toEqual([
          {
            actor_principal_id: requester,
            payload: { onBehalfOf: requester, path: 'worker_start', outcome: 'refused' },
          },
        ]);
        // Another advance while paused starts nothing and adds no refusal.
        await advance(goalRunId, requester);
        expect(await attemptTasks(stepB.id)).toEqual([]);
        await admin((client) =>
          client.query(
            `update eval_seal_holds
                set status = 'released', released_at = now(), released_by = $3,
                    release_reason = 'cleared in a test'
              where workspace_id = $1 and id = $2`,
            [workspaceId, holds.rows[0]?.id, ownerId],
          ),
        );
        // Released, the run still waits for a person: nothing resumes by itself.
        await advance(goalRunId, requester);
        expect((await goalOf(goalRunId)).status).toBe('paused');
        expect(await attemptTasks(stepB.id)).toEqual([]);
      });

      it('legacy 515: an attempt the evaluation seal kept from starting pauses the run for a person, saying why; nothing retries it on its own', async () => {
        for (const reason of ['evaluation_withheld', 'evaluation_paused'] as const) {
          const requester = await newPrincipal();
          const goalRunId = await startGoal(requester, [{ key: 'only', maxAttempts: 3 }]);
          await advance(goalRunId, requester);
          const step = (await stepsOf(goalRunId)).only as StepRunRow;
          await failStep(step.id, requester, reason);
          const outcome = await advance(goalRunId, requester);
          expect(outcome.status).toBe('paused');
          expect(await goalOf(goalRunId)).toMatchObject({
            status: 'paused',
            pauseReason: 'needs_decision',
          });
          // Attempts are left, yet the platform does not try again: a retry is refused the same way.
          expect((await stepsOf(goalRunId)).only).toMatchObject({
            status: 'failed',
            failureCategory: 'transient',
            attemptCount: 1,
          });
          const paused = (await goalAudit(goalRunId))
            .filter((row) => row.action === 'goal_run.pause')
            .at(-1)?.payload;
          expect(paused).toMatchObject({
            reason: 'needs_decision',
            detail:
              reason === 'evaluation_paused'
                ? `step only: attempt 1 did not start: ${STEP_ATTEMPT_PAUSED_DETAIL} (evaluation_paused)`
                : expect.stringMatching(
                    /^step only: attempt 1 did not start: .*reserved for evaluation \(evaluation_withheld\).*keeps this attempt's Worker version and Skills — revise the plan.*publishes one\); if it is in the platform's appended instructions, a platform administrator changes them in Platform settings, then retry the step; or cancel$/,
                  ),
          });
          await advance(goalRunId, requester);
          expect(await attemptTasks(step.id)).toHaveLength(1);
          expect((await goalOf(goalRunId)).status).toBe('paused');
        }
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('S10: budgets pause the run, never fail it (I-G6)', () => {
      it('tokens past the budget pause it budget_exhausted; an attempt is capped by what is left', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(
          requester,
          [{ key: 'a' }, { key: 'b', dependsOn: ['a'] }],
          { ...BUDGET, maxTokens: 1000 },
        );
        await advance(goalRunId, requester);
        const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
        const taskA = await latestAttempt(stepA.id);
        expect(taskA.token_budget).not.toBeNull();
        expect(Number(taskA.token_budget)).toBeLessThanOrEqual(1000);
        await admin((client) =>
          client.query(
            'update tasks set tokens_used = 1500, tokens_counted = 1500 where workspace_id = $1 and id = $2',
            [workspaceId, taskA.id],
          ),
        );
        await completeStep(stepA.id, requester);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'budget_exhausted',
        });
        const steps = await stepsOf(goalRunId);
        expect(steps.a?.status).toBe('succeeded');
        expect(steps.b?.status).toBe('ready');
        expect(await attemptTasks(steps.b?.id as string)).toEqual([]);
      });

      it('legacy 967 stage 2: what the attempts counted is held to the budget, not what they used; the next attempt gets what is left of it', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(
          requester,
          [{ key: 'a' }, { key: 'b', dependsOn: ['a'] }],
          { ...BUDGET, maxTokens: 1000 },
        );
        await advance(goalRunId, requester);
        const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
        const taskA = await latestAttempt(stepA.id);
        // Five times the budget used, mostly cache re-reads: 300 of it counted.
        await admin((client) =>
          client.query(
            'update tasks set tokens_used = 5000, tokens_counted = 300 where workspace_id = $1 and id = $2',
            [workspaceId, taskA.id],
          ),
        );
        await completeStep(stepA.id, requester);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({ status: 'running' });
        const steps = await stepsOf(goalRunId);
        expect(steps.b?.status).toBe('running');
        expect(Number((await latestAttempt(steps.b?.id as string)).token_budget)).toBe(700);
      });

      it('the step budget stops the next attempt', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(
          requester,
          [{ key: 'a' }, { key: 'b', dependsOn: ['a'] }],
          { ...BUDGET, maxSteps: 1 },
        );
        await advance(goalRunId, requester);
        await completeStep(((await stepsOf(goalRunId)).a as StepRunRow).id, requester);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'budget_exhausted',
        });
        expect(await goalTaskCount(goalRunId)).toBe(1);
      });

      it('an attempt that ran out of its budget fails transiently and pauses the run', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        await failStep(step.id, requester, 'budget_exhausted');
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'budget_exhausted',
        });
        expect((await stepsOf(goalRunId)).only).toMatchObject({
          status: 'failed',
          failureCategory: 'transient',
          attemptCount: 1,
        });
      });

      it('the wall clock pauses it; while running, the deadline is always scheduled', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(
          requester,
          [{ key: 'a' }, { key: 'b', dependsOn: ['a'] }],
          {
            ...BUDGET,
            maxWallClockSeconds: 600,
          },
        );
        const outcome = await advance(goalRunId, requester);
        const goal = await goalOf(goalRunId);
        expect(outcome.nextTickAt?.getTime()).toBe(
          (goal.confirmedAt as Date).getTime() + 600 * 1000,
        );
        const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
        expect((await latestAttempt(stepA.id)).duration_limit_sec).toBeLessThanOrEqual(600);

        await raw(
          `update goal_runs set confirmed_at = now() - interval '1 hour'
            where workspace_id = $1 and id = $2`,
          [workspaceId, goalRunId],
        );
        await completeStep(stepA.id, requester);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'budget_exhausted',
        });
        expect(((await stepsOf(goalRunId)).b as StepRunRow).status).toBe('ready');
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('S12: the reconcile scan makes up for a lost wake', () => {
      it('marks a run whose attempt Task finished, one waiting on a request that ended, one with nothing scheduled, and one over its tokens', async () => {
        const requester = await newPrincipal();
        const finishedRun = await startGoal(requester, [{ key: 'only' }]);
        await advance(finishedRun, requester);
        const finishedStep = (await stepsOf(finishedRun)).only as StepRunRow;

        const waitingRun = await startGoal(requester, [{ key: 'only' }]);
        await advance(waitingRun, requester);
        const waitingStep = (await stepsOf(waitingRun)).only as StepRunRow;
        const pending = await seedAction(
          waitingStep.id,
          await latestRun(waitingStep.id),
          'pending_approval',
        );
        await completeStep(waitingStep.id, requester);
        await advance(waitingRun, requester);
        expect((await stepsOf(waitingRun)).only).toMatchObject({
          status: 'waiting',
          waitingReason: 'approval',
        });

        const unscheduledRun = await startGoal(requester, [{ key: 'only' }]);
        await advance(unscheduledRun, requester);
        const overRun = await startGoal(requester, [{ key: 'only' }], {
          ...BUDGET,
          maxTokens: 100,
        });
        await advance(overRun, requester);
        const rereadRun = await startGoal(requester, [{ key: 'only' }], {
          ...BUDGET,
          maxTokens: 100,
        });
        await advance(rereadRun, requester);
        const quietRun = await startGoal(requester, [{ key: 'only' }]);
        await advance(quietRun, requester);

        // The changes happen, and no event is delivered.
        await completeStep(finishedStep.id, requester);
        await setActionStatus(pending, 'executed');
        await admin((client) =>
          client.query(
            'update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2',
            [workspaceId, unscheduledRun],
          ),
        );
        const overStep = (await stepsOf(overRun)).only as StepRunRow;
        await admin(async (client) =>
          client.query(
            'update tasks set tokens_used = 500, tokens_counted = 500 where workspace_id = $1 and id = $2',
            [workspaceId, (await latestAttempt(overStep.id)).id],
          ),
        );
        // Legacy 967 stage 2: used past the same budget, counted below it — not over its tokens.
        const rereadStep = (await stepsOf(rereadRun)).only as StepRunRow;
        await admin(async (client) =>
          client.query(
            'update tasks set tokens_used = 500, tokens_counted = 50 where workspace_id = $1 and id = $2',
            [workspaceId, (await latestAttempt(rereadStep.id)).id],
          ),
        );
        for (const goalRunId of [
          finishedRun,
          waitingRun,
          unscheduledRun,
          overRun,
          rereadRun,
          quietRun,
        ]) {
          expect(await isDue(goalRunId)).toBe(false);
        }

        expect(await markReconcileDue(pool)).toBeGreaterThanOrEqual(4);
        expect(await isDue(finishedRun)).toBe(true);
        expect(await isDue(waitingRun)).toBe(true);
        expect(await isDue(unscheduledRun)).toBe(true);
        expect(await isDue(overRun)).toBe(true);
        expect(await isDue(rereadRun)).toBe(false);
        expect(await isDue(quietRun)).toBe(false);

        const claimed = (await claimDueGoalRuns(pool, { limit: 10_000 })).map(
          (target) => target.goalRunId,
        );
        expect(claimed).toEqual(
          expect.arrayContaining([finishedRun, waitingRun, unscheduledRun, overRun]),
        );
        expect((await advance(finishedRun, requester)).status).toBe('verifying');
        expect((await advance(waitingRun, requester)).status).toBe('verifying');
        expect(await goalOf(overRun)).toMatchObject({ status: 'running' });
        await advance(overRun, requester);
        expect(await goalOf(overRun)).toMatchObject({
          status: 'paused',
          pauseReason: 'budget_exhausted',
        });
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('retries, backoff and the attempt limit', () => {
      it('waits out the backoff before the next attempt and schedules it', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        await failStep(step.id, requester, 'worker_failed');
        const outcome = await advance(goalRunId, requester, { retryBackoffMs: () => 60_000 });
        const failed = (await stepsOf(goalRunId)).only as StepRunRow;
        expect(failed).toMatchObject({ status: 'failed', failureCategory: 'transient' });
        expect(outcome.nextTickAt?.getTime()).toBe(failed.updatedAt.getTime() + 60_000);
        expect(await attemptTasks(step.id)).toHaveLength(1);
      });

      it('pauses for a person once the attempts are used up', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only', maxAttempts: 2 }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        await failStep(step.id, requester, 'worker_failed');
        await advance(goalRunId, requester);
        await failStep(step.id, requester, 'run_lost');
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect((await stepsOf(goalRunId)).only).toMatchObject({
          status: 'failed',
          attemptCount: 2,
        });
        expect(await attemptTasks(step.id)).toHaveLength(2);
      });

      it('starts no new attempt while a request of the step, of any attempt, may still run (I-G4)', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        // A request recorded against the step outside this attempt's runs, still executing.
        const executing = await seedAction(step.id, null, 'executing');
        await failStep(step.id, requester, 'worker_failed');
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).only).toMatchObject({
          status: 'failed',
          attemptCount: 1,
        });
        expect(await attemptTasks(step.id)).toHaveLength(1);

        await setActionStatus(executing, 'executed');
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).only).toMatchObject({
          status: 'running',
          attemptCount: 2,
        });
      });

      it('looks again at a retry held back by a request in flight within one period, even when the wake is lost (S12)', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        const executing = await seedAction(step.id, null, 'executing');
        await failStep(step.id, requester, 'worker_failed');

        // By default the held-back retry is looked at again one reconcile period later, long
        // before the wall-clock deadline.
        const held = await advance(goalRunId, requester);
        const inMs = (held.nextTickAt as Date).getTime() - Date.now();
        expect(inMs).toBeGreaterThan(50_000);
        expect(inMs).toBeLessThanOrEqual(DEFAULT_BLOCKED_RETRY_RECHECK_MS + 1000);

        // The period counts from the start of the advance, so it must outlast the advance itself
        // and the read below on a slow runner: 50 ms did not (an advance alone took longer).
        const recheck: GoalAdvancerOptions = { ...NO_BACKOFF, blockedRetryRecheckMs: 1500 };
        await advance(goalRunId, requester, recheck);
        expect(await isDue(goalRunId)).toBe(false);
        // The request ends; its ActionRequestUpdated never arrives.
        await setActionStatus(executing, 'executed');
        await sleep(1600);
        expect(await isDue(goalRunId)).toBe(true);
        const claimed = (await claimDueGoalRuns(pool, { limit: 10_000 })).map(
          (target) => target.goalRunId,
        );
        expect(claimed).toContain(goalRunId);
        await advance(goalRunId, requester, recheck);
        expect((await stepsOf(goalRunId)).only).toMatchObject({
          status: 'running',
          attemptCount: 2,
        });
      });

      it('legacy 358: a Worker that ends without a result is reworked once, then needs a person; a Task someone cancelled needs a person', async () => {
        const requester = await newPrincipal();
        const noResult = await startGoal(requester, [{ key: 'only' }]);
        await advance(noResult, requester);
        const only = (await stepsOf(noResult)).only as StepRunRow;
        const firstTask = await failStep(only.id, requester, 'no_result');
        // The rework starts at once — no backoff, no person — and says what it redoes.
        const reworked = await advance(noResult, requester, {
          retryBackoffMs: () => 60 * 60 * 1000,
        });
        expect(reworked).toMatchObject({ status: 'running' });
        expect(reworked.startedTaskIds).toHaveLength(1);
        expect((await stepsOf(noResult)).only).toMatchObject({
          status: 'running',
          attemptCount: 2,
        });
        const [, second] = await attemptTasks(only.id);
        const contract = await admin((client) =>
          client.query<{ rework_of: unknown; output_schema: unknown }>(
            'select rework_of, output_schema from tasks where workspace_id = $1 and id = $2',
            [workspaceId, second?.id],
          ),
        );
        expect(contract.rows[0]).toEqual({
          rework_of: { taskId: firstTask, attempt: 1, rejectedOutput: null },
          output_schema: null,
        });
        // Both moves are written by the one advance's transaction, so they share `created_at`:
        // read by action, not by time.
        const moves = await admin(async (client) => {
          const result = await client.query<{ action: string; payload: Record<string, unknown> }>(
            `select action, payload from audit_records
              where workspace_id = $1 and resource_id = $2
                and action in ('step_run.fail', 'step_run.retry')
              order by action`,
            [workspaceId, only.id],
          );
          return result.rows;
        });
        expect(moves.map((row) => [row.action, row.payload])).toEqual([
          ['step_run.fail', expect.objectContaining({ rework: true })],
          ['step_run.retry', expect.objectContaining({ attempts: 1, rework: true })],
        ]);

        // The rework ends without a result too: a person, named as such.
        await failStep(only.id, requester, 'no_result');
        await advance(noResult, requester);
        expect(await goalOf(noResult)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect((await stepsOf(noResult)).only).toMatchObject({
          status: 'failed',
          failureCategory: 'contract_violation',
          attemptCount: 2,
        });
        expect(
          (await goalAudit(noResult)).filter((row) => row.action === 'goal_run.pause').at(-1)
            ?.payload,
        ).toMatchObject({
          detail:
            'step only: attempt 2 ended without an accepted result again (contract_violation), after the step was reworked once — retry it (the Worker is told what was refused), revise the plan or cancel',
        });

        // A person's retry redoes it with what was refused; no second automatic rework after it.
        await asRequester(requester, (client) =>
          resumeGoalRun(client, workspaceId, {
            goalRunId: noResult,
            actor: { principalId: requester, role: 'member' },
            retrySteps: ['only'],
          }),
        );
        await advance(noResult, requester);
        const third = (await attemptTasks(only.id))[2];
        expect(third).toMatchObject({ step_attempt: 3 });
        await failStep(only.id, requester, 'no_result');
        await advance(noResult, requester);
        expect(await goalOf(noResult)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect(await attemptTasks(only.id)).toHaveLength(3);

        const cancelled = await startGoal(requester, [{ key: 'only' }]);
        await advance(cancelled, requester);
        const step = (await stepsOf(cancelled)).only as StepRunRow;
        const task = await latestAttempt(step.id);
        await raw(
          "update tasks set status = 'cancelled', cancelled_at = now() where workspace_id = $1 and id = $2",
          [workspaceId, task.id],
        );
        await advance(cancelled, requester);
        expect(await goalOf(cancelled)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect((await stepsOf(cancelled)).only).toMatchObject({
          status: 'failed',
          failureCategory: 'transient',
        });
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('the wait is on the step, not on the Worker (§4.8)', () => {
      it('a finished Worker with a request awaiting approval leaves its step waiting; the decision moves it on', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'] },
        ]);
        await advance(goalRunId, requester);
        const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
        const request = await seedAction(stepA.id, await latestRun(stepA.id), 'pending_approval');
        await completeStep(stepA.id, requester);
        await advance(goalRunId, requester);
        let steps = await stepsOf(goalRunId);
        expect(steps.a).toMatchObject({ status: 'waiting', waitingReason: 'approval' });
        expect(steps.b?.status).toBe('pending');
        expect((await goalOf(goalRunId)).status).toBe('running');

        await setActionStatus(request, 'executed');
        await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect(steps.a?.status).toBe('succeeded');
        expect(steps.b?.status).toBe('running');
      });

      it('a refused request needs a person; an outcome-unknown one waits for a reconcile', async () => {
        const requester = await newPrincipal();
        const rejected = await startGoal(requester, [{ key: 'only' }]);
        await advance(rejected, requester);
        const rejectedStep = (await stepsOf(rejected)).only as StepRunRow;
        await seedAction(rejectedStep.id, await latestRun(rejectedStep.id), 'denied');
        await completeStep(rejectedStep.id, requester);
        await advance(rejected, requester);
        expect((await stepsOf(rejected)).only).toMatchObject({
          status: 'failed',
          failureCategory: 'action_refused',
        });
        expect(await goalOf(rejected)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });

        const unknown = await startGoal(requester, [{ key: 'only' }]);
        await advance(unknown, requester);
        const unknownStep = (await stepsOf(unknown)).only as StepRunRow;
        await seedAction(
          unknownStep.id,
          await latestRun(unknownStep.id),
          'failed',
          'outcome_unknown',
        );
        await failStep(unknownStep.id, requester, 'worker_failed');
        await advance(unknown, requester);
        expect((await stepsOf(unknown)).only).toMatchObject({
          status: 'waiting',
          waitingReason: 'reconcile',
        });
        expect(await goalOf(unknown)).toMatchObject({
          status: 'paused',
          pauseReason: 'awaiting_reconcile',
        });
      });

      it('an earlier attempt’s request never decides a later attempt', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        // Attempt 1's request never reached its gate: the attempt is transient, and retried.
        await seedAction(step.id, await latestRun(step.id), 'failed', 'not_delivered');
        await completeStep(step.id, requester);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).only).toMatchObject({
          status: 'running',
          attemptCount: 2,
        });
        // Attempt 2 raised nothing: it succeeds, whatever attempt 1's request says.
        await completeStep(step.id, requester);
        expect((await advance(goalRunId, requester)).status).toBe('verifying');
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('fencing and pinned configuration (I-G2, §4.4)', () => {
      it('a step whose definition the current plan changed is not unblocked', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'] },
        ]);
        await advance(goalRunId, requester);
        // Revision 2 redefines b without superseding it — what GO3's revise path must never leave.
        await adoptUnsupersededRevision(goalRunId, requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'], input: { step: 'b', changed: true } },
        ]);
        await completeStep(((await stepsOf(goalRunId)).a as StepRunRow).id, requester);
        await advance(goalRunId, requester);
        const steps = await stepsOf(goalRunId);
        expect(steps.a?.status).toBe('succeeded');
        expect(steps.b?.status).toBe('pending');
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
      });

      it('a paused run records each further cause once, not on every advance', async () => {
        const requester = await newPrincipal();
        const steps: StepSpec[] = [{ key: 'a' }, { key: 'b', dependsOn: ['a'] }, { key: 'c' }];
        const goalRunId = await startGoal(requester, steps);
        await advance(goalRunId, requester);
        await adoptUnsupersededRevision(goalRunId, requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'], input: { step: 'b', changed: true } },
          { key: 'c' },
        ]);
        const before = await stepsOf(goalRunId);
        await completeStep(before.a?.id as string, requester);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });

        // While paused, someone cancels c's Task: a new cause, noted once; b's is the pause's own.
        const taskC = await latestAttempt(before.c?.id as string);
        await raw(
          "update tasks set status = 'cancelled', cancelled_at = now() where workspace_id = $1 and id = $2",
          [workspaceId, taskC.id],
        );
        for (let i = 0; i < 3; i += 1) await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).c).toMatchObject({
          status: 'failed',
          failureCategory: 'transient',
        });
        const audit = await goalAudit(goalRunId);
        expect(audit.filter((row) => row.action === 'goal_run.pause')).toHaveLength(1);
        expect(
          audit.filter((row) => row.action === 'goal_run.pause_noted').map((row) => row.payload),
        ).toEqual([
          expect.objectContaining({
            reason: 'needs_decision',
            detail: 'step c: attempt 1 failed (transient)',
          }),
        ]);
      });

      it('a later attempt whose pinned WorkerDefinition version was deprecated does not start', async () => {
        const requester = await newPrincipal();
        const pinned = await publish({ systemPrompt: 'A version about to be deprecated.' });
        const goalRunId = await startGoal(requester, [{ key: 'only' }], BUDGET, pinned);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        await failStep(step.id, requester, 'worker_failed');
        await raw(
          "update worker_definitions set status = 'deprecated' where workspace_id = $1 and id = $2",
          [workspaceId, pinned.definitionId],
        );
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect((await stepsOf(goalRunId)).only).toMatchObject({ status: 'ready', attemptCount: 1 });
        expect(await attemptTasks(step.id)).toHaveLength(1);
      });
    });

    // -------------------------------------------------------------------------------------------
    // S11 GO3a: a person stops a run — pause, resume, cancel — and what a cancel waits for.

    describe('stopping, holding and revising a run (S11 GO3a, GO3b)', () => {
      const asOwner = <T>(fn: (client: PoolClient) => Promise<T>) => asRequester(ownerId, fn);
      // A function: `ownerId` is set in `beforeAll`, after this block is collected.
      const byOwner = () => ({ principalId: ownerId, role: 'owner' as const });
      const by = (principalId: string) => ({ principalId, role: 'member' as const });

      async function newGatekeeper(): Promise<string> {
        const id = randomUUID();
        await admin((client) =>
          client.query(
            "insert into objects (workspace_id, id, object_type) values ($1, $2, 'platform.Gatekeeper')",
            [workspaceId, id],
          ),
        );
        return id;
      }

      /** A request of `stepRunId` on `gatekeeperId`, raised by the Worker of the step's latest
       *  attempt (as I-G9's monitor requires), brought to `status` the way the platform does:
       *  requested, then approved by the owner or started. `container` (S11 GO12): the request
       *  acts on that one Container (`id`), not on the whole gate. */
      async function requestOn(
        gatekeeperId: string,
        stepRunId: string,
        onBehalfOf: string,
        status: 'pending_approval' | 'approved' | 'auto_approved' | 'executing',
        actionKind: string,
        container?: string,
      ): Promise<string> {
        const parentWorkerRunId = await latestRun(stepRunId);
        const row = await admin((client) =>
          requestAction(client, workspaceId, {
            gatekeeperId,
            actionKind,
            blastRadius: status === 'pending_approval' || status === 'approved' ? 'medium' : 'low',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf,
            actorRuntime: 'pi',
            stepRunId,
            parentWorkerRunId,
            ...(container !== undefined
              ? {
                  params: { id: container },
                  target: { type: 'Container', params: ['id'], identity: [container] },
                }
              : {}),
            requesterScope: {
              capabilities: ['request_action'],
              resources: { gatekeeper: [gatekeeperId] },
            },
          }),
        );
        if (status === 'approved') {
          await admin((client) =>
            approveActionRequest(client, workspaceId, {
              actionRequestId: row.id,
              approverPrincipalId: ownerId,
              approverRole: 'owner',
            }),
          );
        }
        if (status === 'executing') {
          await admin((client) => startActionRequestExecution(client, workspaceId, row.id));
        }
        expect(await actionStatus(row.id)).toBe(status);
        return row.id;
      }

      const actionStatus = async (id: string) =>
        (await admin((client) => getActionRequest(client, workspaceId, id)))?.status;

      const taskStatus = async (taskId: string) =>
        (
          await admin((client) =>
            client.query<{ status: string }>(
              'select status from tasks where workspace_id = $1 and id = $2',
              [workspaceId, taskId],
            ),
          )
        ).rows[0]?.status;

      const auditOf = (resourceId: string) =>
        admin(async (client) => {
          const result = await client.query<{
            action: string;
            actor_principal_id: string;
            payload: Record<string, unknown>;
          }>(
            `select action, actor_principal_id, payload from audit_records
              where workspace_id = $1 and resource_id = $2
              order by created_at, id`,
            [workspaceId, resourceId],
          );
          return result.rows;
        });

      it('pause: the requester or an owner stops new attempts; running ones finish; only the requester resumes', async () => {
        const requester = await newPrincipal();
        const someoneElse = await newPrincipal();
        const goalRunId = await startGoal(requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'] },
        ]);
        await advance(goalRunId, requester);
        const stepA = (await stepsOf(goalRunId)).a as StepRunRow;

        await expect(
          asRequester(someoneElse, (client) =>
            pauseGoalRun(client, workspaceId, { goalRunId, actor: by(someoneElse) }),
          ),
        ).rejects.toBeInstanceOf(GoalRunForbiddenError);
        expect(
          await asRequester(requester, (client) =>
            pauseGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
          ),
        ).toEqual({ status: 'paused', changed: true });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'requested',
          pausedBy: requester,
          pausedByAuthority: 'requester',
        });
        expect(
          await asRequester(requester, (client) =>
            pauseGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
          ),
        ).toEqual({ status: 'paused', changed: false });

        // The running attempt finishes and is recorded; the next step is ready but does not start.
        await completeStep(stepA.id, requester);
        await advance(goalRunId, requester);
        let steps = await stepsOf(goalRunId);
        expect(steps.a?.status).toBe('succeeded');
        expect(steps.b?.status).toBe('ready');
        expect(await goalTaskCount(goalRunId)).toBe(1);
        expect((await goalOf(goalRunId)).status).toBe('paused');

        // Resuming lets the run act with the requester's authority again: theirs alone.
        await expect(
          asOwner((client) => resumeGoalRun(client, workspaceId, { goalRunId, actor: byOwner() })),
        ).rejects.toBeInstanceOf(GoalRunForbiddenError);
        expect(
          await asRequester(requester, (client) =>
            resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
          ),
        ).toEqual({ status: 'running', changed: true, retriedStepRunIds: [] });
        expect(await goalOf(goalRunId)).toMatchObject({ pausedBy: null, pausedByAuthority: null });
        expect(await isDue(goalRunId)).toBe(true);
        await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect(steps.b?.status).toBe('running');

        const audit = await goalAudit(goalRunId);
        expect(audit.find((row) => row.action === 'goal_run.pause')?.payload).toMatchObject({
          by: 'person',
          resultingStatus: 'paused',
          pausedByAuthority: 'requester',
        });
        expect(audit.find((row) => row.action === 'goal_run.resume')?.payload).toMatchObject({
          by: 'person',
          pauseReason: 'requested',
        });
      });

      it('resume retries a failed step a person names, past its attempt limit, once nothing of it is in flight', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only', maxAttempts: 1 }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        await failStep(step.id, requester, 'worker_failed');
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        const resume = (retrySteps: readonly string[]) =>
          asRequester(requester, (client) =>
            resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester), retrySteps }),
          );

        // I-G4: a request of the step still awaits a decision — no new attempt beside it.
        const gatekeeperId = await newGatekeeper();
        const waiting = await requestOn(
          gatekeeperId,
          step.id,
          requester,
          'pending_approval',
          'test.go3a.waiting',
        );
        await expect(resume(['only'])).rejects.toThrow(/still awaits a decision or runs/);
        await expect(resume(['missing'])).rejects.toThrow(/step missing: not found/);
        expect((await goalOf(goalRunId)).status).toBe('paused');
        await admin((client) => withdrawActionRequest(client, workspaceId, waiting));

        const resumed = await resume(['only']);
        expect(resumed).toMatchObject({ status: 'running', retriedStepRunIds: [step.id] });
        expect((await stepsOf(goalRunId)).only).toMatchObject({ status: 'ready', attemptCount: 1 });
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).only).toMatchObject({
          status: 'running',
          attemptCount: 2,
        });
        const retry = (await stepAudit(goalRunId)).find((row) => row.action === 'step_run.retry');
        expect(retry).toMatchObject({
          actor_principal_id: requester,
          payload: expect.objectContaining({ by: 'person', decidedBy: requester }),
        });
        // A running run retries nothing on its own word.
        await expect(resume(['only'])).rejects.toThrow(/steps are retried on resume/);
      });

      it('legacy 393: a run that can only go on once a person retries a failed step pauses needs_decision at once — a resume that names no failed step comes back to it, a branch still moving keeps the run going until it stops', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [
          { key: 'a' },
          { key: 'b' },
          { key: 'c', dependsOn: ['a'] },
        ]);
        await advance(goalRunId, requester);
        const first = await stepsOf(goalRunId);
        const stepA = first.a as StepRunRow;
        const stepB = first.b as StepRunRow;
        await failWithoutResultTwice(goalRunId, [stepA.id], requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'failed',
          failureCategory: 'contract_violation',
        });
        const resume = (retrySteps?: readonly string[]) =>
          asRequester(requester, (client) =>
            resumeGoalRun(client, workspaceId, {
              goalRunId,
              actor: by(requester),
              ...(retrySteps ? { retrySteps } : {}),
            }),
          );
        const stuck =
          'step a: attempt 2 failed (contract_violation) and is not retried on its own — retry it; or revise the plan or cancel';
        const lastPause = async () =>
          (await goalAudit(goalRunId)).filter((row) => row.action === 'goal_run.pause').at(-1)
            ?.payload;

        // Resumed without retrying a: b still runs, so the run goes on.
        await resume();
        expect((await advance(goalRunId, requester)).status).toBe('running');
        expect((await stepsOf(goalRunId)).b?.status).toBe('running');

        // b ends: nothing moves on its own any more — the run pauses now, not at its wall clock.
        await completeStep(stepB.id, requester);
        const stopped = await advance(goalRunId, requester);
        expect(stopped).toMatchObject({ status: 'paused', nextTickAt: null });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect(await lastPause()).toMatchObject({ reason: 'needs_decision', detail: stuck });
        expect((await stepsOf(goalRunId)).b?.status).toBe('succeeded');

        // Resumed again naming nothing: the next advance pauses it again, nothing starts.
        await resume();
        expect(await advance(goalRunId, requester)).toMatchObject({
          status: 'paused',
          startedTaskIds: [],
          nextTickAt: null,
        });
        expect(await lastPause()).toMatchObject({ detail: stuck });
        expect(await attemptTasks(stepA.id)).toHaveLength(2);

        // Naming a: it runs again, and the run is not stuck while it does.
        expect(await resume(['a'])).toMatchObject({ retriedStepRunIds: [stepA.id] });
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'running' });
        expect((await stepsOf(goalRunId)).a).toMatchObject({ status: 'running', attemptCount: 3 });
        await completeStep(stepA.id, requester);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).c?.status).toBe('running');
      });

      it('legacy 393: the pause names every step that failed for a person, each with what it waits for (review #493 on #657)', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'x' }, { key: 'y' }]);
        await advance(goalRunId, requester);
        const steps = await stepsOf(goalRunId);
        await failWithoutResultTwice(
          goalRunId,
          [(steps.x as StepRunRow).id, (steps.y as StepRunRow).id],
          requester,
        );
        expect((await goalOf(goalRunId)).pauseReason).toBe('needs_decision');

        await asRequester(requester, (client) =>
          resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'paused' });
        const pause = (await goalAudit(goalRunId))
          .filter((row) => row.action === 'goal_run.pause')
          .at(-1)?.payload;
        expect(pause).toMatchObject({
          reason: 'needs_decision',
          detail:
            'step x: attempt 2 failed (contract_violation) and is not retried on its own — retry it; step y: attempt 2 failed (contract_violation) and is not retried on its own — retry it; or revise the plan or cancel',
        });
      });

      it('S11 GO12 (roadmap acceptance): a step awaiting approval on one container holds back no other step’s call on another container of the gate — that step completes and the goal moves on; the same container stays in order', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [
          { key: 'a' },
          { key: 'b' },
          { key: 'c', dependsOn: ['b'] },
        ]);
        await advance(goalRunId, requester);
        const started = await stepsOf(goalRunId);
        const stepA = started.a as StepRunRow;
        const stepB = started.b as StepRunRow;

        const gatekeeperId = await newGatekeeper();
        const repairWeb = await requestOn(
          gatekeeperId,
          stepA.id,
          requester,
          'pending_approval',
          'test.go12.repair',
          'web',
        );
        const restartDb = await requestOn(
          gatekeeperId,
          stepB.id,
          requester,
          'auto_approved',
          'test.go12.restart',
          'db',
        );
        const restartWeb = await requestOn(
          gatekeeperId,
          stepA.id,
          requester,
          'auto_approved',
          'test.go12.restart',
          'web',
        );

        const executed: string[] = [];
        const drainer = new ApprovalDrainer({
          executor: {
            async execute(row) {
              executed.push(`${row.actionKind}:${row.target?.identity.join('/') ?? '-'}`);
              return { ok: true };
            },
          },
          withTransaction: createAdminWithTransaction(pool),
        });
        // Step b's call runs; step a's pending repair holds back only step a's call on web.
        expect(
          await drainer.drainGatekeeper(workspaceId, SYSTEM_ACTOR_PLACEHOLDER, gatekeeperId),
        ).toMatchObject({ processed: 1, stoppedAtPending: true });
        expect(executed).toEqual(['test.go12.restart:db']);
        expect(await actionStatus(restartDb)).toBe('executed');
        expect(await actionStatus(restartWeb)).toBe('auto_approved');

        // Step b completes and the goal moves on to c, while a still waits for its approval.
        await completeStep(stepB.id, requester);
        await advance(goalRunId, requester);
        const moved = await stepsOf(goalRunId);
        expect(moved.b?.status).toBe('succeeded');
        expect(moved.c?.status).toBe('running');
        expect(moved.a?.status).toBe('running');

        // Approved: web runs in order — the repair, then the restart behind it.
        await admin((client) =>
          approveActionRequest(client, workspaceId, {
            actionRequestId: repairWeb,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          }),
        );
        await drainer.drainGatekeeper(workspaceId, SYSTEM_ACTOR_PLACEHOLDER, gatekeeperId);
        expect(executed).toEqual([
          'test.go12.restart:db',
          'test.go12.repair:web',
          'test.go12.restart:web',
        ]);
      });

      it('S7: a cancel withdraws what has not run, in its own transaction; the gate drains the next goal’s action at once; the running Task is terminated', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'] },
        ]);
        await advance(goalRunId, requester);
        const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
        const taskA = (await latestAttempt(stepA.id)).id;

        // The gate's queue: this goal's pending head, its approved request behind it, then another
        // goal's auto-approved request.
        const gatekeeperId = await newGatekeeper();
        const head = await requestOn(
          gatekeeperId,
          stepA.id,
          requester,
          'pending_approval',
          'test.s7.head',
        );
        const queued = await requestOn(
          gatekeeperId,
          stepA.id,
          requester,
          'approved',
          'test.s7.queued',
        );
        const otherRequester = await newPrincipal();
        const otherGoal = await startGoal(otherRequester, [{ key: 'only' }]);
        await advance(otherGoal, otherRequester);
        const otherStep = (await stepsOf(otherGoal)).only as StepRunRow;
        const behind = await requestOn(
          gatekeeperId,
          otherStep.id,
          otherRequester,
          'auto_approved',
          'test.s7.other-goal',
        );

        const executed: string[] = [];
        const withTransaction = createAdminWithTransaction(pool);
        const drainer = new ApprovalDrainer({
          executor: {
            async execute(row) {
              executed.push(row.actionKind);
              return { ok: true };
            },
          },
          withTransaction,
        });
        // Before the cancel the pending head holds the queue (R-50).
        expect(
          await drainer.drainGatekeeper(workspaceId, SYSTEM_ACTOR_PLACEHOLDER, gatekeeperId),
        ).toMatchObject({ processed: 0, stoppedAtPending: true });

        const errorsBefore = startErrors.length;
        await expect(
          asRequester(otherRequester, (client) =>
            cancelGoalRun(client, workspaceId, { goalRunId, actor: by(otherRequester) }),
          ),
        ).rejects.toBeInstanceOf(GoalRunForbiddenError);
        const cancelled = await asRequester(requester, (client) =>
          cancelGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        const steps = await stepsOf(goalRunId);
        expect(cancelled).toMatchObject({
          status: 'cancelling',
          changed: true,
          withdrawnActionRequestIds: [head, queued],
        });
        expect([...cancelled.cancelledStepRunIds].sort()).toEqual(
          [stepA.id, steps.b?.id as string].sort(),
        );
        expect(steps.a?.status).toBe('cancelled');
        expect(steps.b?.status).toBe('cancelled');
        expect(await actionStatus(head)).toBe('withdrawn');
        expect(await actionStatus(queued)).toBe('withdrawn');
        expect(await isDue(goalRunId)).toBe(true);
        const withdrawal = (await auditOf(head)).find(
          (row) => row.action === 'action_request.withdraw',
        );
        expect(withdrawal).toMatchObject({
          actor_principal_id: requester,
          payload: expect.objectContaining({ reason: GOAL_CANCELLED_WITHDRAW_REASON }),
        });

        // The withdrawal's own event re-drains the gate: the other goal's request runs now, not at
        // the next periodic tick — and the withdrawn ones never run.
        const source = new FakeWakeSource();
        registerActionRequestDrainConsumer(source, drainer, withTransaction);
        await source.deliver({
          type: 'ActionRequestUpdated',
          workspaceId,
          actionRequestId: head,
          status: 'withdrawn',
        });
        for (let i = 0; i < 50 && (await actionStatus(behind)) !== 'executed'; i += 1) {
          await sleep(20);
        }
        expect(await actionStatus(behind)).toBe('executed');
        expect(executed).toEqual(['test.s7.other-goal']);

        // The cancelling advance terminates the running Task after its commit and starts nothing.
        const first = await advance(goalRunId, requester);
        expect(first).toMatchObject({
          status: 'cancelling',
          startedTaskIds: [],
          terminatedTaskIds: [taskA],
        });
        expect(first.nextTickAt).not.toBeNull();
        expect(await taskStatus(taskA)).toBe('cancelled');
        expect((await runsOf(taskA)).map((run) => run.status)).toEqual(['terminated']);
        const second = await advance(goalRunId, requester);
        expect(second).toMatchObject({ status: 'cancelled', terminatedTaskIds: [] });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'cancelled',
          cleanupPending: false,
          nextTickAt: null,
        });
        expect(await goalTaskCount(goalRunId)).toBe(1);
        expect(startErrors.slice(errorsBefore)).toEqual([]);
        // The I-G9 monitor finds nothing of this run's left to withdraw.
        const ig9 = await pool.connect().then(async (client) => {
          try {
            return await checkIG9(client, 100_000);
          } finally {
            client.release();
          }
        });
        expect(ig9.sample.filter((line) => line.includes(head) || line.includes(queued))).toEqual(
          [],
        );

        // A second cancel changes nothing; a proposed run is rejected, not cancelled.
        expect(
          await asRequester(requester, (client) =>
            cancelGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
          ),
        ).toMatchObject({ status: 'cancelled', changed: false });
        const proposed = await proposeGoal(requester, [{ key: 'only' }]);
        await expect(
          asRequester(requester, (client) =>
            cancelGoalRun(client, workspaceId, { goalRunId: proposed, actor: by(requester) }),
          ),
        ).rejects.toThrow(/rejected, not cancelled/);

        const audit = await goalAudit(goalRunId);
        expect(audit.map((row) => row.action)).toEqual(
          expect.arrayContaining(['goal_run.cancel', 'goal_run.finish_cancel']),
        );
        expect(audit.find((row) => row.action === 'goal_run.cancel')?.payload).toMatchObject({
          by: 'person',
        });
      });

      it('S7: an executing action holds the cancel; past the deadline the run is cancelled with cleanup_pending listing it; it ends the R-48 way and the sweep clears the flag', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        const gatekeeperId = await newGatekeeper();
        const inDoubt = await requestOn(
          gatekeeperId,
          step.id,
          requester,
          'executing',
          'test.s7.in-doubt',
        );

        const errorsBefore = startErrors.length;
        const cancelled = await asOwner((client) =>
          cancelGoalRun(client, workspaceId, { goalRunId, actor: byOwner() }),
        );
        expect(cancelled).toMatchObject({ status: 'cancelling', withdrawnActionRequestIds: [] });
        // Started before the cancel: never withdrawn.
        expect(await actionStatus(inDoubt)).toBe('executing');
        await advance(goalRunId, requester);
        const waiting = await advance(goalRunId, requester);
        expect(waiting).toMatchObject({ status: 'cancelling', terminatedTaskIds: [] });
        expect(waiting.nextTickAt).not.toBeNull();

        // A cancelling run with nothing scheduled is found by the reconcile scan.
        await admin((client) =>
          client.query(
            'update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2',
            [workspaceId, goalRunId],
          ),
        );
        await markReconcileDue(pool);
        expect(await isDue(goalRunId)).toBe(true);

        const pastDeadline = await advance(goalRunId, requester, {
          ...NO_BACKOFF,
          cancelDeadlineMs: 0,
        });
        expect(pastDeadline).toMatchObject({ status: 'cancelled', nextTickAt: null });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'cancelled',
          cleanupPending: true,
        });
        const finish = (await goalAudit(goalRunId)).find(
          (row) => row.action === 'goal_run.finish_cancel',
        );
        expect(finish?.payload).toMatchObject({
          by: 'advancer',
          liveTaskIds: [],
          executingActions: [
            {
              id: inDoubt,
              stepRunId: step.id,
              gatekeeperId,
              actionKind: 'test.s7.in-doubt',
            },
          ],
        });

        const sweepDeps = {
          pool,
          taskRuntime: taskRuntime(),
          onStartError: (err: unknown) => startErrors.push(err),
        };
        await sweepGoalCancelCleanup(sweepDeps, { limit: 10_000 });
        expect((await goalOf(goalRunId)).cleanupPending).toBe(true);

        // The gate answers (or the R-48 reaper's replay does): the result is audited like any other.
        await admin((client) => markActionRequestExecuted(client, workspaceId, inDoubt));
        expect((await auditOf(inDoubt)).map((row) => row.action)).toContain(
          'action_request.complete',
        );
        const updatedBefore = await outboxCount('GoalRunUpdated', goalRunId);
        expect(await sweepGoalCancelCleanup(sweepDeps, { limit: 10_000 })).toBeGreaterThanOrEqual(
          1,
        );
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'cancelled',
          cleanupPending: false,
        });
        expect((await goalAudit(goalRunId)).map((row) => row.action)).toContain(
          'goal_run.cleanup_finished',
        );
        expect(await outboxCount('GoalRunUpdated', goalRunId)).toBe(updatedBefore + 1);
        expect(startErrors.slice(errorsBefore)).toEqual([]);
      });

      it('legacy 364: the cleanup sweep goes on where the previous one stopped, so runs whose leftovers do not end keep no other run waiting', async () => {
        const requester = await newPrincipal();
        const cancelPastDeadline = async () => {
          const goalRunId = await startGoal(requester, [{ key: 'only' }]);
          await advance(goalRunId, requester);
          const step = (await stepsOf(goalRunId)).only as StepRunRow;
          const inDoubt = await requestOn(
            await newGatekeeper(),
            step.id,
            requester,
            'executing',
            'test.364.in-doubt',
          );
          await asRequester(requester, (client) =>
            cancelGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
          );
          await advance(goalRunId, requester, { ...NO_BACKOFF, cancelDeadlineMs: 0 });
          expect(await goalOf(goalRunId)).toMatchObject({
            status: 'cancelled',
            cleanupPending: true,
          });
          return { goalRunId, inDoubt };
        };
        const stuck = [await cancelPastDeadline(), await cancelPastDeadline()];
        const done = await cancelPastDeadline();
        await admin((client) => markActionRequestExecuted(client, workspaceId, done.inDoubt));
        const pending = await admin(async (client) =>
          (
            await client.query<{ id: string }>(
              `select id from goal_runs where status = 'cancelled' and cleanup_pending order by id`,
            )
          ).rows.map((row) => row.id),
        );
        expect(pending).toEqual(
          expect.arrayContaining([...stuck.map((run) => run.goalRunId), done.goalRunId]),
        );

        // One run per sweep: each sweep looks at the next run in id order, then starts over.
        const sweepDeps = {
          pool,
          taskRuntime: taskRuntime(),
          onStartError: (err: unknown) => startErrors.push(err),
        };
        const cursor: GoalCleanupCursor = { after: null };
        const visited: (string | null)[] = [];
        for (let sweep = 0; sweep <= pending.length; sweep += 1) {
          await sweepGoalCancelCleanup(sweepDeps, { limit: 1, cursor });
          visited.push(cursor.after);
        }
        expect(visited).toEqual([...pending, null]);
        expect((await goalOf(done.goalRunId)).cleanupPending).toBe(false);
        for (const run of stuck) {
          expect((await goalOf(run.goalRunId)).cleanupPending).toBe(true);
          await admin((client) => markActionRequestExecuted(client, workspaceId, run.inDoubt));
        }
        await sweepGoalCancelCleanup(sweepDeps, { limit: 10_000 });
        for (const run of stuck) expect((await goalOf(run.goalRunId)).cleanupPending).toBe(false);
      });

      it('an executing action that ends before the deadline wakes the cancelling run, which is then cancelled cleanly', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        const gatekeeperId = await newGatekeeper();
        const running = await requestOn(
          gatekeeperId,
          step.id,
          requester,
          'executing',
          'test.go3a.running',
        );
        await asRequester(requester, (client) =>
          cancelGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        await advance(goalRunId, requester);
        expect((await advance(goalRunId, requester)).status).toBe('cancelling');
        expect(await isDue(goalRunId)).toBe(false);

        const source = new FakeWakeSource();
        registerGoalWakeConsumer(source, pool);
        await admin((client) => markActionRequestExecuted(client, workspaceId, running));
        await source.deliver({
          type: 'ActionRequestUpdated',
          workspaceId,
          actionRequestId: running,
          status: 'executed',
        });
        expect(await isDue(goalRunId)).toBe(true);
        expect((await advance(goalRunId, requester)).status).toBe('cancelled');
        expect((await goalOf(goalRunId)).cleanupPending).toBe(false);
      });

      it('I-G9: new work under a step waits for a cancel holding the step, and is withdrawn with it; after the cancel the step takes none', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        const gatekeeperId = await newGatekeeper();

        // A request_action in flight: it holds the step's share lock and has inserted its request.
        const parentWorkerRunId = await latestRun(step.id);
        let requestId: string | undefined;
        let release: () => void = () => {};
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let inserted: () => void = () => {};
        const hasInserted = new Promise<void>((resolve) => {
          inserted = resolve;
        });
        const inFlight = admin(async (tx) => {
          await lockGoalStepForNewWork(tx, workspaceId, step.id, 'request_action');
          const row = await requestAction(tx, workspaceId, {
            gatekeeperId,
            actionKind: 'test.go3a.in-flight',
            blastRadius: 'medium',
            operationAutoApprovable: true,
            awaitDecision: false,
            onBehalfOf: requester,
            actorRuntime: 'pi',
            stepRunId: step.id,
            parentWorkerRunId,
            requesterScope: {
              capabilities: ['request_action'],
              resources: { gatekeeper: [gatekeeperId] },
            },
          });
          requestId = row.id;
          inserted();
          await released;
        });
        await hasInserted;
        // The cancel waits for it on the step's lock …
        const cancel = asRequester(requester, (tx) =>
          cancelGoalRun(tx, workspaceId, { goalRunId, actor: by(requester) }),
        );
        await sleep(200);
        expect((await goalOf(goalRunId)).status).toBe('running');
        release();
        await inFlight;
        // … and, once it commits, withdraws what it raised.
        expect((await cancel).withdrawnActionRequestIds).toEqual([requestId]);
        expect(await actionStatus(requestId as string)).toBe('withdrawn');

        // A closed step takes no new work: the entry check refuses it (409 illegal_transition).
        await expect(
          admin((tx) => lockGoalStepForNewWork(tx, workspaceId, step.id, 'request_action')),
        ).rejects.toBeInstanceOf(GoalStepClosedError);
        await expect(
          admin((tx) => lockGoalStepForNewWork(tx, workspaceId, step.id, 'invoke_worker')),
        ).rejects.toBeInstanceOf(IllegalTransition);
      });

      it('#619 deviation 6: the attempts of one advance split the goal’s headroom; a share below one token waits for live Tasks, or pauses when none hold it', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'a' }, { key: 'b' }], {
          ...BUDGET,
          maxTokens: 1000,
        });
        await advance(goalRunId, requester);
        let steps = await stepsOf(goalRunId);
        const taskA = await latestAttempt(steps.a?.id as string);
        const taskB = await latestAttempt(steps.b?.id as string);
        expect([Number(taskA.token_budget), Number(taskB.token_budget)]).toEqual([500, 500]);

        // b fails transiently having used nothing; a's live Task now holds all that is left.
        await admin((client) =>
          client.query('update tasks set token_budget = 1000 where workspace_id = $1 and id = $2', [
            workspaceId,
            taskA.id,
          ]),
        );
        await failStep(steps.b?.id as string, requester, 'worker_failed');
        await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect(steps.b).toMatchObject({ status: 'ready', attemptCount: 1 });
        expect((await goalOf(goalRunId)).status).toBe('running');

        // a ends having used 300: its unspent budget comes back, and b's retry gets it.
        await admin((client) =>
          client.query(
            'update tasks set tokens_used = 300, tokens_counted = 300 where workspace_id = $1 and id = $2',
            [workspaceId, taskA.id],
          ),
        );
        await completeStep(steps.a?.id as string, requester);
        await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect(steps.b).toMatchObject({ status: 'running', attemptCount: 2 });
        expect(Number((await latestAttempt(steps.b?.id as string)).token_budget)).toBe(700);

        // A lone step holds all of a goal smaller than the workspace default (200000), and a child
        // started under its attempt gets half of what the attempt has not spent (review #493 P2-1
        // on #626).
        const nested = await startGoal(requester, [{ key: 'n' }], {
          ...BUDGET,
          maxTokens: 150_000,
        });
        await advance(nested, requester);
        const lone = await latestAttempt((await stepsOf(nested)).n?.id as string);
        expect(Number(lone.token_budget)).toBe(150_000);
        expect(
          await admin((tx) =>
            allotChildTokenBudget(tx, workspaceId, {
              goalRunId: nested,
              callerTaskId: lone.id,
              defaultTokenBudget: 200_000,
            }),
          ),
        ).toEqual({ tokenBudget: 75_000, fromCaller: 75_000 });

        // Nothing live, less than one token for each ready step: the run pauses.
        const starved = await startGoal(requester, [{ key: 'a' }, { key: 'b' }], {
          ...BUDGET,
          maxTokens: 1,
        });
        await advance(starved, requester);
        expect(await goalOf(starved)).toMatchObject({
          status: 'paused',
          pauseReason: 'budget_exhausted',
        });
        expect(await goalTaskCount(starved)).toBe(0);
      });

      it('A records no finished attempt of a step the current plan changed (I-G2); C unblocks after a skipped dependency', async () => {
        const requester = await newPrincipal();
        const fenced = await startGoal(requester, [{ key: 'a' }]);
        await advance(fenced, requester);
        await adoptUnsupersededRevision(fenced, requester, [
          { key: 'a', input: { step: 'a', changed: true } },
        ]);
        await completeStep(((await stepsOf(fenced)).a as StepRunRow).id, requester);
        await advance(fenced, requester);
        expect((await stepsOf(fenced)).a?.status).toBe('running');
        expect(await goalOf(fenced)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });

        const skipping = await startGoal(requester, [
          { key: 'a' },
          { key: 'b', dependsOn: ['a'] },
          { key: 'c' },
        ]);
        await admin((client) =>
          client.query(
            `update step_runs set status = 'skipped', ended_at = now()
              where workspace_id = $1 and goal_run_id = $2 and step_key = 'a'`,
            [workspaceId, skipping],
          ),
        );
        await advance(skipping, requester);
        const steps = await stepsOf(skipping);
        expect(steps.a?.status).toBe('skipped');
        expect(steps.b?.status).toBe('running');
      });

      // ----- S11 GO3b ---------------------------------------------------------------------------

      /** A nested child Task of `stepRunId`, running, carried by a WorkerRun under `parentRunId` —
       *  as `invoke_worker` records one (the child inherits its caller's goal step). Written here:
       *  a step's Handle carries no `invoke_worker` (legacy 981 step 1), and the advancer's handling
       *  of a step's children stays for when worker mode gets the tool (step 2). */
      async function nestedChild(
        goalRunId: string,
        stepRunId: string,
        parentRunId: string,
        requester: string,
      ): Promise<{ taskId: string; runId: string }> {
        const planRevision = (await goalOf(goalRunId)).currentRevision;
        return admin(async (client) => {
          const task = await client.query<{ id: string }>(
            `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
               worker_definition_version, goal_run_id, step_run_id, plan_revision)
             values ($1, 'running', $2, $3, $4, $5, $6, $7) returning id`,
            [
              workspaceId,
              requester,
              worker.definitionId,
              worker.version,
              goalRunId,
              stepRunId,
              planRevision,
            ],
          );
          const taskId = task.rows[0]?.id as string;
          const run = await client.query<{ id: string }>(
            `insert into worker_runs (workspace_id, status, task_id, parent_worker_run_id)
             values ($1, 'running', $2, $3) returning id`,
            [workspaceId, taskId, parentRunId],
          );
          return { taskId, runId: run.rows[0]?.id as string };
        });
      }

      const endTask = (taskId: string) =>
        admin((client) =>
          client.query(
            `update tasks set status = 'completed', completed_at = now()
              where workspace_id = $1 and id = $2`,
            [workspaceId, taskId],
          ),
        );

      const pauseAs = (goalRunId: string, requester: string) =>
        asRequester(requester, (client) =>
          pauseGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
      const resumeAs = (goalRunId: string, requester: string) =>
        asRequester(requester, (client) =>
          resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );

      const ig9Mentions = async (ids: readonly string[]) => {
        const ig9 = await pool.connect().then(async (client) => {
          try {
            return await checkIG9(client, 100_000);
          } finally {
            client.release();
          }
        });
        return ig9.sample.filter((line) => ids.some((id) => line.includes(id)));
      };

      it('hold: an owner’s pause of someone else’s run holds it; the requester resumes once an owner lifts the hold', async () => {
        const requester = await newPrincipal();
        const member = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'only', maxAttempts: 1 }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).only as StepRunRow;
        const release = (actor: { principalId: string; role: 'owner' | 'member' }) =>
          asRequester(actor.principalId, (client) =>
            releaseGoalRunHold(client, workspaceId, { goalRunId, actor }),
          );

        expect(
          await asOwner((client) =>
            pauseGoalRun(client, workspaceId, { goalRunId, actor: byOwner() }),
          ),
        ).toEqual({ status: 'paused', changed: true });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'requested',
          pausedBy: ownerId,
          pausedByAuthority: 'owner',
        });
        await expect(resumeAs(goalRunId, requester)).rejects.toThrow(
          /a workspace owner holds it; it resumes once an owner lifts the hold/,
        );
        expect(await pauseAs(goalRunId, requester)).toEqual({ status: 'paused', changed: false });
        expect(
          await asOwner((client) =>
            pauseGoalRun(client, workspaceId, { goalRunId, actor: byOwner() }),
          ),
        ).toEqual({ status: 'paused', changed: false });

        // Lifting is an owner's act, not a resume: the run stays paused for its requester.
        await expect(release(by(requester))).rejects.toThrow(/only a workspace owner lifts a hold/);
        await expect(release(by(member))).rejects.toThrow(/only a workspace owner lifts a hold/);
        expect(await release(byOwner())).toEqual({ status: 'paused', changed: true });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'requested',
          pausedBy: null,
          pausedByAuthority: null,
        });
        expect(await release(byOwner())).toEqual({ status: 'paused', changed: false });
        expect(await resumeAs(goalRunId, requester)).toMatchObject({
          status: 'running',
          changed: true,
        });

        // The advancer pauses it; an owner places a hold on top of that pause.
        await failStep(step.id, requester, 'worker_failed');
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
          pausedBy: null,
        });
        expect(
          await asOwner((client) =>
            pauseGoalRun(client, workspaceId, { goalRunId, actor: byOwner() }),
          ),
        ).toEqual({ status: 'paused', changed: true });
        expect(await goalOf(goalRunId)).toMatchObject({
          pauseReason: 'needs_decision',
          pausedBy: ownerId,
          pausedByAuthority: 'owner',
        });
        await expect(resumeAs(goalRunId, requester)).rejects.toThrow(/a workspace owner holds it/);

        const audit = await goalAudit(goalRunId);
        expect(audit.find((row) => row.action === 'goal_run.pause')?.payload).toMatchObject({
          by: 'person',
          pausedByAuthority: 'owner',
        });
        expect(audit.find((row) => row.action === 'goal_run.release_hold')?.payload).toMatchObject({
          by: 'person',
          heldBy: ownerId,
          pauseReason: 'requested',
        });
        expect(audit.find((row) => row.action === 'goal_run.hold')?.payload).toMatchObject({
          by: 'person',
          pauseReason: 'needs_decision',
          previouslyPausedBy: null,
          previousAuthority: null,
        });

        // A hold stops resuming, not cancelling: the requester may still stop the run for good, and
        // leaving `paused` clears who paused.
        expect(
          await asRequester(requester, (client) =>
            cancelGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
          ),
        ).toMatchObject({ status: 'cancelling', changed: true });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'cancelling',
          pausedBy: null,
          pausedByAuthority: null,
        });

        // A requester who is also an owner pauses their own run as its requester: no hold.
        const ownerRequester = await newPrincipal('owner');
        const own = await startGoal(ownerRequester, [{ key: 'x' }]);
        await advance(own, ownerRequester);
        const asOwnerRequester = { principalId: ownerRequester, role: 'owner' as const };
        await asRequester(ownerRequester, (client) =>
          pauseGoalRun(client, workspaceId, { goalRunId: own, actor: asOwnerRequester }),
        );
        expect(await goalOf(own)).toMatchObject({
          pausedBy: ownerRequester,
          pausedByAuthority: 'requester',
        });
        expect(
          await asRequester(ownerRequester, (client) =>
            resumeGoalRun(client, workspaceId, { goalRunId: own, actor: asOwnerRequester }),
          ),
        ).toMatchObject({ status: 'running', changed: true });
      });

      it('a step is judged only once its nested child Tasks ended; a request the child raised after its caller finished holds the step', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'n' }]);
        await advance(goalRunId, requester);
        const step = (await stepsOf(goalRunId)).n as StepRunRow;
        const child = await nestedChild(goalRunId, step.id, await latestRun(step.id), requester);
        await completeStep(step.id, requester);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).n?.status).toBe('running');
        // Nor does the reconcile scan chase it: the child's end wakes the run.
        await markReconcileDue(pool);
        expect(await isDue(goalRunId)).toBe(false);

        const late = await seedAction(step.id, child.runId, 'pending_approval');
        await endTask(child.taskId);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).n).toMatchObject({
          status: 'waiting',
          waitingReason: 'approval',
        });
        await setActionStatus(late, 'executed');
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).n?.status).toBe('succeeded');
        expect((await goalOf(goalRunId)).status).toBe('verifying');

        // A person's retry waits for the step's Tasks too.
        const retried = await startGoal(requester, [{ key: 'r', maxAttempts: 1 }]);
        await advance(retried, requester);
        const stepR = (await stepsOf(retried)).r as StepRunRow;
        const childR = await nestedChild(retried, stepR.id, await latestRun(stepR.id), requester);
        await failStep(stepR.id, requester, 'worker_failed');
        await endTask(childR.taskId);
        await advance(retried, requester);
        expect((await stepsOf(retried)).r?.status).toBe('failed');
        await nestedChild(retried, stepR.id, await latestRun(stepR.id), requester);
        await expect(
          asRequester(requester, (client) =>
            resumeGoalRun(client, workspaceId, {
              goalRunId: retried,
              actor: by(requester),
              retrySteps: ['r'],
            }),
          ),
        ).rejects.toThrow(/step r: a Task of it still runs/);
      });

      it('S8 (default): a revision removes a running step — its Tasks, nested child included, are terminated and its requests withdrawn; a kept step runs on, an added one starts on resume', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'a' }, { key: 'b' }]);
        await advance(goalRunId, requester);
        let steps = await stepsOf(goalRunId);
        const stepA = steps.a as StepRunRow;
        const stepB = steps.b as StepRunRow;
        const taskA = (await latestAttempt(stepA.id)).id;
        const child = await nestedChild(goalRunId, stepA.id, await latestRun(stepA.id), requester);
        const gatekeeperId = await newGatekeeper();
        const pending = await requestOn(
          gatekeeperId,
          stepA.id,
          requester,
          'pending_approval',
          'test.go3b.pending',
        );
        const approved = await requestOn(
          gatekeeperId,
          stepA.id,
          requester,
          'approved',
          'test.go3b.approved',
        );
        const executing = await requestOn(
          await newGatekeeper(),
          stepA.id,
          requester,
          'executing',
          'test.go3b.executing',
        );
        const plan2 = planOf([{ key: 'b' }, { key: 'c' }]);
        const revise = (input: { plan: unknown; reason?: string }) =>
          asRequester(requester, (client) =>
            reviseGoalRun(client, workspaceId, {
              goalRunId,
              actor: by(requester),
              basedOnRevision: 1,
              ...input,
            }),
          );

        await expect(revise({ plan: plan2 })).rejects.toThrow(
          /a plan is revised while the run is paused/,
        );
        await pauseAs(goalRunId, requester);
        const revised = await revise({ plan: plan2, reason: 'a is no longer needed' });
        expect(revised).toMatchObject({
          revision: 2,
          supersededStepRunIds: [stepA.id],
          withdrawnActionRequestIds: [pending, approved],
          releasedActionRequestIds: [],
        });
        expect(revised.createdStepRunIds).toHaveLength(1);
        const all = await admin((client) => listStepRuns(client, workspaceId, goalRunId));
        expect(all.find((row) => row.id === stepA.id)).toMatchObject({
          status: 'superseded',
          supersededInRevision: 2,
        });
        steps = await stepsOf(goalRunId);
        expect(steps.a).toBeUndefined();
        expect(steps.b).toMatchObject({ id: stepB.id, status: 'running', introducedInRevision: 1 });
        expect(steps.c).toMatchObject({
          id: revised.createdStepRunIds[0],
          status: 'pending',
          introducedInRevision: 2,
        });
        expect(await actionStatus(pending)).toBe('withdrawn');
        expect(await actionStatus(approved)).toBe('withdrawn');
        expect(
          (await auditOf(pending)).find((row) => row.action === 'action_request.withdraw'),
        ).toMatchObject({
          actor_principal_id: requester,
          payload: expect.objectContaining({ reason: GOAL_REVISED_WITHDRAW_REASON }),
        });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'requested',
          currentRevision: 2,
        });
        expect(await isDue(goalRunId)).toBe(true);
        expect(
          await admin((client) => getPlanRevision(client, workspaceId, goalRunId, 2)),
        ).toMatchObject({
          status: 'accepted',
          basedOnRevision: 1,
          proposedBy: requester,
          decidedBy: requester,
          reason: 'a is no longer needed',
          removals: {},
        });
        expect(
          (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.revise')?.payload,
        ).toMatchObject({
          by: 'person',
          revision: 2,
          basedOnRevision: 1,
          superseded: ['a'],
          created: ['c'],
          withdrawn: 2,
          released: 0,
        });

        // The superseded step takes no new work; the next advance terminates its Tasks.
        await expect(
          admin((tx) => lockGoalStepForNewWork(tx, workspaceId, stepA.id, 'request_action')),
        ).rejects.toBeInstanceOf(GoalStepClosedError);
        const outcome = await advance(goalRunId, requester);
        expect([...outcome.terminatedTaskIds].sort()).toEqual([taskA, child.taskId].sort());
        expect(await taskStatus(taskA)).toBe('cancelled');
        expect(await taskStatus(child.taskId)).toBe('cancelled');
        expect((await goalOf(goalRunId)).status).toBe('paused');

        await resumeAs(goalRunId, requester);
        await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect(steps.b?.status).toBe('running');
        expect(steps.c?.status).toBe('running');

        // b and c finish; the action a started before the revision still runs, so the run does
        // not verify until it has ended (the R-48 way).
        expect(await actionStatus(executing)).toBe('executing');
        await completeStep(stepB.id, requester);
        await completeStep(steps.c?.id as string, requester);
        await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect([steps.b?.status, steps.c?.status]).toEqual(['succeeded', 'succeeded']);
        expect((await goalOf(goalRunId)).status).toBe('running');
        await admin((client) => markActionRequestExecuted(client, workspaceId, executing));
        await advance(goalRunId, requester);
        expect((await goalOf(goalRunId)).status).toBe('verifying');
        expect(await ig9Mentions([pending, approved, executing])).toEqual([]);
      });

      it('S8 (let it finish): its Tasks run on but raise nothing new; the released request is decided and runs as usual, the others are withdrawn; the run verifies once nothing of it runs', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'a' }, { key: 'b' }]);
        await advance(goalRunId, requester);
        const steps = await stepsOf(goalRunId);
        const stepA = steps.a as StepRunRow;
        const stepB = steps.b as StepRunRow;
        const taskA = (await latestAttempt(stepA.id)).id;
        const child = await nestedChild(goalRunId, stepA.id, await latestRun(stepA.id), requester);
        const gatekeeperId = await newGatekeeper();
        const released = await requestOn(
          gatekeeperId,
          stepA.id,
          requester,
          'pending_approval',
          'test.go3b.released',
        );
        const dropped = await requestOn(
          gatekeeperId,
          stepA.id,
          requester,
          'approved',
          'test.go3b.dropped',
        );
        const running = await requestOn(
          await newGatekeeper(),
          stepA.id,
          requester,
          'executing',
          'test.go3b.running',
        );
        await pauseAs(goalRunId, requester);
        const plan2 = planOf([{ key: 'b' }]);
        const revise = (removals: unknown) =>
          asRequester(requester, (client) =>
            reviseGoalRun(client, workspaceId, {
              goalRunId,
              actor: by(requester),
              basedOnRevision: 1,
              plan: plan2,
              removals,
            }),
          );

        await expect(revise({ b: { mode: 'let_finish' } })).rejects.toThrow(
          /step b is not a step this revision removes or changes while it runs/,
        );
        await expect(revise({ a: { mode: 'terminate', release: [released] } })).rejects.toThrow(
          /requests are released only from a step let to finish/,
        );
        await expect(revise({ a: { mode: 'let_finish', release: [running] } })).rejects.toThrow(
          /is not one of its requests awaiting a decision or approved and queued/,
        );
        await expect(
          revise({ a: { mode: 'let_finish', release: [randomUUID()] } }),
        ).rejects.toThrow(/is not one of its requests/);
        await expect(
          revise({ a: { mode: 'let_finish', release: [released, released] } }),
        ).rejects.toThrow(/a request is released once/);
        await expect(revise({ a: { mode: 'sideways' } })).rejects.toThrow(/removals: a\.mode/);
        expect((await goalOf(goalRunId)).currentRevision).toBe(1);

        const revised = await revise({ a: { mode: 'let_finish', release: [released] } });
        expect(revised).toMatchObject({
          revision: 2,
          supersededStepRunIds: [stepA.id],
          createdStepRunIds: [],
          withdrawnActionRequestIds: [dropped],
          releasedActionRequestIds: [released],
        });
        expect(await actionStatus(released)).toBe('pending_approval');
        expect(await actionStatus(dropped)).toBe('withdrawn');
        expect(await actionStatus(running)).toBe('executing');
        expect(
          (await auditOf(released)).find((row) => row.action === 'action_request.release'),
        ).toMatchObject({
          actor_principal_id: requester,
          payload: expect.objectContaining({ goalRunId, stepRunId: stepA.id, revision: 2 }),
        });
        expect(
          (await admin((client) => getPlanRevision(client, workspaceId, goalRunId, 2)))?.removals,
        ).toEqual({ a: { mode: 'let_finish', release: [released] } });

        // Its Tasks run on — the advance terminates nothing — but neither the step's Worker nor its
        // nested child raises anything new.
        const outcome = await advance(goalRunId, requester);
        expect(outcome.terminatedTaskIds).toEqual([]);
        expect(await taskStatus(taskA)).toBe('running');
        expect(await taskStatus(child.taskId)).toBe('running');
        await expect(
          admin((tx) => lockGoalStepForNewWork(tx, workspaceId, stepA.id, 'request_action')),
        ).rejects.toBeInstanceOf(GoalStepClosedError);
        await markReconcileDue(pool);
        expect(await isDue(goalRunId)).toBe(false);

        // The released request is decided and runs as usual.
        await admin((client) =>
          approveActionRequest(client, workspaceId, {
            actionRequestId: released,
            approverPrincipalId: ownerId,
            approverRole: 'owner',
          }),
        );
        await admin((client) => startActionRequestExecution(client, workspaceId, released));
        await admin((client) => markActionRequestExecuted(client, workspaceId, released));
        expect(await actionStatus(released)).toBe('executed');

        // Nothing of a is in flight any more; b finishes. The run does not verify while a's Tasks
        // run: a's Worker, then its child.
        await admin((client) => markActionRequestExecuted(client, workspaceId, running));
        await resumeAs(goalRunId, requester);
        await completeStep(stepB.id, requester);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).b?.status).toBe('succeeded');
        expect((await goalOf(goalRunId)).status).toBe('running');
        // Their results stay on their Tasks; the step moves no more.
        await completeStep(stepA.id, requester);
        await advance(goalRunId, requester);
        expect((await goalOf(goalRunId)).status).toBe('running');
        await endTask(child.taskId);
        await advance(goalRunId, requester);
        expect((await goalOf(goalRunId)).status).toBe('verifying');
        const all = await admin((client) => listStepRuns(client, workspaceId, goalRunId));
        expect(all.find((row) => row.id === stepA.id)?.status).toBe('superseded');
        // I-G9: the released request ran after its step was superseded — not a breach.
        expect(await ig9Mentions([released, dropped, running])).toEqual([]);
      });

      it('revising: the requester alone, on the current revision, within the revision budget; a step that ended is kept, not redefined', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'a' }, { key: 'b' }], {
          ...BUDGET,
          maxRevisions: 1,
        });
        await advance(goalRunId, requester);
        await completeStep(((await stepsOf(goalRunId)).a as StepRunRow).id, requester);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a?.status).toBe('succeeded');
        await pauseAs(goalRunId, requester);
        const revise = (
          basedOnRevision: number,
          steps: readonly StepSpec[],
          extra: { budget?: GoalRunBudget; reason?: string } = {},
          actor: { principalId: string; role: 'owner' | 'member' } = by(requester),
        ) =>
          asRequester(actor.principalId, (client) =>
            reviseGoalRun(client, workspaceId, {
              goalRunId,
              actor,
              basedOnRevision,
              plan: planOf(steps),
              ...extra,
            }),
          );

        await expect(revise(1, [{ key: 'b' }], {}, byOwner())).rejects.toThrow(
          /only the requester revises a goal run/,
        );
        await expect(revise(2, [{ key: 'b' }])).rejects.toThrow(
          /based on 2, but the current revision is 1 \(I-G3\)/,
        );
        await expect(
          revise(1, [{ key: 'a', input: { step: 'a', changed: true } }, { key: 'b' }]),
        ).rejects.toThrow(/step a is succeeded; its definition cannot change/);
        await expect(revise(1, [{ key: 'b', dependsOn: ['b'] }])).rejects.toBeInstanceOf(
          GoalPlanValidationError,
        );
        await expect(revise(1, [{ key: 'b' }], { reason: 'x'.repeat(2001) })).rejects.toThrow(
          /at most 2000 characters/,
        );

        // Dropped after it succeeded: a stays, as history; b is kept as it was.
        const stepB = (await stepsOf(goalRunId)).b as StepRunRow;
        expect(await revise(1, [{ key: 'b' }])).toMatchObject({
          revision: 2,
          supersededStepRunIds: [],
          createdStepRunIds: [],
        });
        const steps = await stepsOf(goalRunId);
        expect(steps.a).toMatchObject({ status: 'succeeded', supersededInRevision: null });
        expect(steps.b?.id).toBe(stepB.id);

        await expect(revise(2, [{ key: 'b' }, { key: 'c' }])).rejects.toThrow(
          /1 of 1 revisions already made/,
        );
        // A revision may bring a larger budget, revisions included: it takes effect with it.
        const third = await revise(2, [{ key: 'b' }, { key: 'c' }], {
          budget: { ...BUDGET, maxRevisions: 2 },
        });
        expect(third).toMatchObject({ revision: 3 });
        expect(third.createdStepRunIds).toHaveLength(1);
        expect(await goalOf(goalRunId)).toMatchObject({
          currentRevision: 3,
          budget: { maxRevisions: 2 },
        });

        // Only at a pause point: a running run is not revised.
        await resumeAs(goalRunId, requester);
        await expect(revise(3, [{ key: 'b' }, { key: 'c' }])).rejects.toThrow(
          /is running; a plan is revised while the run is paused/,
        );
      });

      it('a step whose key a revision redefined does not start beside what the step it replaces still runs; an outcome-unknown action pauses the run for a reconcile', async () => {
        const requester = await newPrincipal();
        const redefine = async (key = 'a', unknownFirst = false) => {
          const goalRunId = await startGoal(requester, [{ key: 'a' }]);
          await advance(goalRunId, requester);
          const before = (await stepsOf(goalRunId)).a as StepRunRow;
          const action = await requestOn(
            await newGatekeeper(),
            before.id,
            requester,
            'executing',
            'test.go3b.redefined',
          );
          if (unknownFirst) {
            await admin((client) =>
              markActionRequestFailed(client, workspaceId, action, {
                failureKind: 'outcome_unknown',
              }),
            );
          }
          await pauseAs(goalRunId, requester);
          await asRequester(requester, (client) =>
            reviseGoalRun(client, workspaceId, {
              goalRunId,
              actor: by(requester),
              basedOnRevision: 1,
              plan: planOf([{ key, input: { step: 'a', changed: true } }]),
            }),
          );
          await advance(goalRunId, requester);
          await resumeAs(goalRunId, requester);
          await advance(goalRunId, requester);
          return { goalRunId, action };
        };

        const executed = await redefine();
        expect((await stepsOf(executed.goalRunId)).a).toMatchObject({
          status: 'ready',
          introducedInRevision: 2,
          attemptCount: 0,
        });
        expect((await advance(executed.goalRunId, requester)).nextTickAt?.getTime()).toBeLessThan(
          Date.now() + DEFAULT_BLOCKED_RETRY_RECHECK_MS + 5000,
        );
        await admin((client) => markActionRequestExecuted(client, workspaceId, executed.action));
        await advance(executed.goalRunId, requester);
        expect((await stepsOf(executed.goalRunId)).a).toMatchObject({
          status: 'running',
          attemptCount: 1,
        });

        const unknown = await redefine();
        await admin((client) =>
          markActionRequestFailed(client, workspaceId, unknown.action, {
            failureKind: 'outcome_unknown',
          }),
        );
        await advance(unknown.goalRunId, requester);
        expect(await goalOf(unknown.goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'awaiting_reconcile',
        });
        expect((await stepsOf(unknown.goalRunId)).a?.status).toBe('ready');

        // Review #493 on #633: renaming the step does not get past the outcome-unknown action — no
        // attempt of the run starts while it waits for a reconcile, whatever the key …
        const renamed = await redefine('a2', true);
        await advance(renamed.goalRunId, requester);
        expect(await goalOf(renamed.goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'awaiting_reconcile',
        });
        expect((await stepsOf(renamed.goalRunId)).a2).toMatchObject({
          status: 'ready',
          attemptCount: 0,
        });

        // … while one still in flight holds only the step that took over its key: a renamed step
        // runs beside it, the person's choice, nothing in doubt.
        const beside = await redefine('a2');
        expect((await stepsOf(beside.goalRunId)).a2).toMatchObject({
          status: 'running',
          attemptCount: 1,
        });
        expect((await goalOf(beside.goalRunId)).status).toBe('running');
      });

      it('legacy 356: a run whose advances keep failing pauses for a person; an advance that commits, or a resume, starts the count again', async () => {
        const requester = await newPrincipal();
        const goalRunId = await startGoal(requester, [{ key: 'a' }]);
        await advance(goalRunId, requester);
        const errors: unknown[] = [];
        let crashing = true;
        // Fails the advance of this run only: after its GoalRun lock, at the advance's clock read.
        const flaky: PoolLike = {
          async connect() {
            const client = await pool.connect();
            const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
            let mine = false;
            (client as { query: unknown }).query = async (...args: unknown[]) => {
              const [text, params] = args as [unknown, unknown[] | undefined];
              if (typeof text === 'string' && text.includes('for no key update')) {
                mine = params?.[1] === goalRunId;
              }
              if (crashing && mine && text === 'select now() as now') {
                throw new Error('simulated advance failure, token=sk-ant-abcdefghijklmnopqrstuv');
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
        const tick = async () => {
          await admin((client) =>
            client.query(
              "update goal_runs set next_tick_at = '2000-01-01' where workspace_id = $1 and id = $2",
              [workspaceId, goalRunId],
            ),
          );
          await runGoalAdvancerTick(
            { pool: flaky, taskRuntime: taskRuntime(), options: NO_BACKOFF },
            { limit: 1, onError: (err) => errors.push(err) },
          );
        };

        for (let n = 1; n <= 4; n += 1) {
          await tick();
          expect(await goalOf(goalRunId)).toMatchObject({ status: 'running', advanceFailures: n });
        }
        await tick();
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
          advanceFailures: 5,
          nextTickAt: null,
        });
        expect(errors).toHaveLength(5);
        const pause = (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.pause');
        expect(pause?.payload).toMatchObject({
          by: 'advancer',
          reason: 'needs_decision',
          detail: 'the advance failed 5 times in a row',
        });
        expect(String(pause?.payload.lastError)).toContain('simulated advance failure');
        expect(String(pause?.payload.lastError)).not.toContain('abcdefghijklmnopqrstuv');

        // Paused and still failing: no lease retries, and the reconcile scan leaves it alone.
        await completeStep(((await stepsOf(goalRunId)).a as StepRunRow).id, requester);
        await markReconcileDue(pool);
        expect(await isDue(goalRunId)).toBe(false);
        await tick();
        expect(await goalOf(goalRunId)).toMatchObject({ advanceFailures: 6, nextTickAt: null });
        expect(
          (await goalAudit(goalRunId)).filter((row) => row.action === 'goal_run.advance_failing'),
        ).toHaveLength(0);

        // A person's revision starts the count again (review #493 on #633: past the limit the
        // scan skips the run, and with it terminating the Tasks a revision stops); so does a
        // resume, and an advance that commits clears it.
        await admin((client) =>
          client.query(
            'update goal_runs set advance_failures = 5 where workspace_id = $1 and id = $2',
            [workspaceId, goalRunId],
          ),
        );
        await asRequester(requester, (client) =>
          reviseGoalRun(client, workspaceId, {
            goalRunId,
            actor: by(requester),
            basedOnRevision: 1,
            plan: planOf([{ key: 'a' }]),
          }),
        );
        expect(await goalOf(goalRunId)).toMatchObject({ status: 'paused', advanceFailures: 0 });
        await admin((client) =>
          client.query(
            'update goal_runs set advance_failures = 5 where workspace_id = $1 and id = $2',
            [workspaceId, goalRunId],
          ),
        );
        await resumeAs(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({ status: 'running', advanceFailures: 0 });
        await tick();
        expect((await goalOf(goalRunId)).advanceFailures).toBe(1);
        crashing = false;
        await tick();
        expect(await goalOf(goalRunId)).toMatchObject({ status: 'verifying', advanceFailures: 0 });

        // A cancelling run keeps its lease — its cleanup must keep being tried — and the streak
        // is noted once.
        const cancelling = await startGoal(requester, [{ key: 'c' }]);
        await advance(cancelling, requester);
        await asRequester(requester, (client) =>
          cancelGoalRun(client, workspaceId, { goalRunId: cancelling, actor: by(requester) }),
        );
        await admin((client) =>
          client.query(
            'update goal_runs set advance_failures = 4 where workspace_id = $1 and id = $2',
            [workspaceId, cancelling],
          ),
        );
        const failure = new Error('cleanup failed');
        const deps = { pool, taskRuntime: taskRuntime(), options: NO_BACKOFF };
        const target = { workspaceId, goalRunId: cancelling, requesterId: requester };
        await recordAdvanceFailure(deps, target, failure);
        await recordAdvanceFailure(deps, target, failure);
        expect(await goalOf(cancelling)).toMatchObject({
          status: 'cancelling',
          advanceFailures: 6,
        });
        expect((await goalOf(cancelling)).nextTickAt).not.toBeNull();
        expect(
          (await goalAudit(cancelling)).filter((row) => row.action === 'goal_run.advance_failing'),
        ).toEqual([
          expect.objectContaining({
            payload: expect.objectContaining({
              status: 'cancelling',
              detail: 'the advance failed 5 times in a row',
              lastError: 'cleanup failed',
            }),
          }),
        ]);
      });

      describe('reconciling an action whose outcome is unknown, and the wait on the step (S11 GO3c)', () => {
        const lose = (id: string) =>
          admin((client) =>
            markActionRequestFailed(client, workspaceId, id, { failureKind: 'outcome_unknown' }),
          );

        const reconcileAs = (
          goalRunId: string,
          actionRequestId: string,
          decider: string,
          input: { verdict?: 'effect_seen' | 'effect_absent'; reexecute?: boolean },
        ) =>
          asRequester(decider, (client) =>
            reconcileGoalAction(client, workspaceId, {
              goalRunId,
              actionRequestId,
              deciderPrincipalId: decider,
              ...input,
            }),
          );

        const unresolved = (goalRunId: string) =>
          admin((client) => listGoalRunUnresolvedActions(client, workspaceId, goalRunId));

        const approveAndRun = async (id: string) => {
          await admin((client) =>
            approveActionRequest(client, workspaceId, {
              actionRequestId: id,
              approverPrincipalId: ownerId,
              approverRole: 'owner',
            }),
          );
          await admin((client) => startActionRequestExecution(client, workspaceId, id));
          await admin((client) => markActionRequestExecuted(client, workspaceId, id));
        };

        /** The Worker of the step's latest attempt asks for `actionKind` with `params` — with the
         *  step, the request's identity (I-G4) — and gets what `request_action` gives it. */
        async function ask(
          gatekeeperId: string,
          stepRunId: string,
          onBehalfOf: string,
          actionKind: string,
          params: Record<string, unknown> = {},
          awaitDecision = false,
        ) {
          const parentWorkerRunId = await latestRun(stepRunId);
          return admin((client) =>
            requestAction(client, workspaceId, {
              gatekeeperId,
              actionKind,
              blastRadius: 'medium',
              operationAutoApprovable: true,
              awaitDecision,
              onBehalfOf,
              actorRuntime: 'pi',
              params,
              stepRunId,
              parentWorkerRunId,
              requesterScope: {
                capabilities: ['request_action'],
                resources: { gatekeeper: [gatekeeperId] },
              },
            }),
          );
        }

        it('effect_seen counts as executed: the step succeeds, and the run the advancer paused for the check goes on once the requester resumes it', async () => {
          const requester = await newPrincipal();
          const member = await newPrincipal();
          const goalRunId = await startGoal(requester, [
            { key: 'a' },
            { key: 'b', dependsOn: ['a'] },
          ]);
          await advance(goalRunId, requester);
          const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
          const action = await requestOn(
            await newGatekeeper(),
            stepA.id,
            requester,
            'executing',
            'test.go3c.seen',
          );
          await lose(action);
          await completeStep(stepA.id, requester);
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).a).toMatchObject({
            status: 'waiting',
            waitingReason: 'reconcile',
          });
          expect(await goalOf(goalRunId)).toMatchObject({
            status: 'paused',
            pauseReason: 'awaiting_reconcile',
          });
          expect(await unresolved(goalRunId)).toEqual([
            expect.objectContaining({
              actionRequestId: action,
              stepKey: 'a',
              actionKindTag: 'test.go3c.seen',
              needs: 'finding',
            }),
          ]);

          await expect(
            reconcileAs(goalRunId, action, member, { verdict: 'effect_seen' }),
          ).rejects.toBeInstanceOf(ActionReconciliationForbiddenError);
          // Until someone checked, the run stays paused.
          await advance(goalRunId, requester);
          expect((await goalOf(goalRunId)).status).toBe('paused');

          expect(
            await reconcileAs(goalRunId, action, requester, { verdict: 'effect_seen' }),
          ).toMatchObject({ changed: true });
          expect(await isDue(goalRunId)).toBe(true);
          expect(await unresolved(goalRunId)).toEqual([]);
          await advance(goalRunId, requester);
          const judged = await stepsOf(goalRunId);
          expect(judged.a?.status).toBe('succeeded');
          expect(judged.b?.status).toBe('ready');
          // A finding resumes nothing: the requester does (review #493 on #642).
          expect((await goalOf(goalRunId)).status).toBe('paused');
          await resumeAs(goalRunId, requester);
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).b?.status).toBe('running');
          expect((await goalOf(goalRunId)).status).toBe('running');
          expect(
            (await goalAudit(goalRunId))
              .filter((row) => row.action === 'goal_run.resume')
              .map((row) => row.payload),
          ).toEqual([expect.objectContaining({ by: 'person', pauseReason: 'awaiting_reconcile' })]);
        });

        // Legacy 796: one case per (who paused it, finding). The ten runs in one test took ~2 s on
        // CI and once 5.03 s on a slow runner, past Vitest's 5 s default — a ceiling that still
        // catches a hang when each case is a tenth of that.
        const pauseOf = (goal: GoalRunRow) => ({
          status: goal.status,
          pauseReason: goal.pauseReason,
          pausedBy: goal.pausedBy,
          pausedByAuthority: goal.pausedByAuthority,
        });
        const findingCases = (
          [
            'advancer',
            'requester',
            'requester over the advancer',
            'owner hold',
            'lifted hold',
          ] as const
        ).flatMap((source) =>
          (
            [{ verdict: 'effect_seen' }, { verdict: 'effect_absent', reexecute: true }] as const
          ).map((finding) => ({ source, finding })),
        );

        it.each(findingCases)(
          'a finding — effect_seen, or effect_absent with a re-execute — never changes how a run is paused, whoever paused it; the requester resumes it (review #493 on #642): $source, $finding.verdict',
          async ({ source, finding }) => {
            const requester = await newPrincipal();
            const goalRunId = await startGoal(requester, [
              { key: 'a' },
              { key: 'b', dependsOn: ['a'] },
            ]);
            await advance(goalRunId, requester);
            const pauseAsRequester = () =>
              asRequester(requester, (client) =>
                pauseGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
              );
            // The requester's own pause comes first: the advancer only notes the check on it.
            if (source === 'requester') {
              expect(await pauseAsRequester()).toMatchObject({ changed: true });
            }
            const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
            const action = await requestOn(
              await newGatekeeper(),
              stepA.id,
              requester,
              'executing',
              'test.go3c.intent',
            );
            await lose(action);
            await completeStep(stepA.id, requester);
            await advance(goalRunId, requester);
            expect((await stepsOf(goalRunId)).a?.waitingReason).toBe('reconcile');
            if (source === 'requester over the advancer') {
              // Nothing on the row says the requester wants it held: the call changes nothing.
              expect(await pauseAsRequester()).toMatchObject({ changed: false });
            }
            if (source === 'owner hold' || source === 'lifted hold') {
              await asOwner((client) =>
                pauseGoalRun(client, workspaceId, { goalRunId, actor: byOwner() }),
              );
            }
            if (source === 'lifted hold') {
              await asOwner((client) =>
                releaseGoalRunHold(client, workspaceId, { goalRunId, actor: byOwner() }),
              );
            }
            const before = pauseOf(await goalOf(goalRunId));
            expect(before.status).toBe('paused');

            await reconcileAs(goalRunId, action, requester, finding);
            await advance(goalRunId, requester);
            await advance(goalRunId, requester);
            expect(
              { source, finding, pause: pauseOf(await goalOf(goalRunId)) },
              'a finding leaves the pause as it was',
            ).toEqual({ source, finding, pause: before });
            expect((await stepsOf(goalRunId)).b?.status).not.toBe('running');
            expect(await attemptTasks(stepA.id)).toHaveLength(1);
            expect(
              (await goalAudit(goalRunId)).some((row) => row.action === 'goal_run.resume'),
            ).toBe(false);

            // The requester resumes — once no owner holds it — and the run goes on.
            if (source === 'owner hold') {
              await expect(resumeAs(goalRunId, requester)).rejects.toThrow(/holds it/);
              return;
            }
            await resumeAs(goalRunId, requester);
            await advance(goalRunId, requester);
            const steps = await stepsOf(goalRunId);
            if (finding.verdict === 'effect_seen') {
              expect(steps.b?.status).toBe('running');
            } else {
              expect(steps.a).toMatchObject({ status: 'running', attemptCount: 2 });
            }
          },
        );

        it('effect_absent: the step fails for a person and is never run again on its own; once the requester decided to, a retry makes the request anew, for a new approval', async () => {
          const requester = await newPrincipal();
          const goalRunId = await startGoal(requester, [{ key: 'only' }]);
          await advance(goalRunId, requester);
          const step = (await stepsOf(goalRunId)).only as StepRunRow;
          const gatekeeperId = await newGatekeeper();
          const first = await requestOn(
            gatekeeperId,
            step.id,
            requester,
            'approved',
            'test.go3c.absent',
          );
          await admin((client) => startActionRequestExecution(client, workspaceId, first));
          await lose(first);
          await failStep(step.id, requester, 'worker_failed');
          await advance(goalRunId, requester);
          expect(await goalOf(goalRunId)).toMatchObject({
            status: 'paused',
            pauseReason: 'awaiting_reconcile',
          });

          // An owner checks the target: nothing there. The step fails for a person; the run stays
          // paused (the advancer notes the decision it waits for) until the requester resumes it.
          await reconcileAs(goalRunId, first, ownerId, { verdict: 'effect_absent' });
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).only).toMatchObject({
            status: 'failed',
            failureCategory: 'outcome_unknown',
            attemptCount: 1,
          });
          expect((await goalOf(goalRunId)).status).toBe('paused');
          expect(
            (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.pause_noted')
              ?.payload,
          ).toMatchObject({ by: 'advancer', reason: 'needs_decision' });
          expect(await unresolved(goalRunId)).toEqual([
            expect.objectContaining({ actionRequestId: first, needs: 'decision' }),
          ]);
          const retry = () =>
            asRequester(requester, (client) =>
              resumeGoalRun(client, workspaceId, {
                goalRunId,
                actor: by(requester),
                retrySteps: ['only'],
              }),
            );
          await expect(retry()).rejects.toThrow(/found to have no effect/);
          // Resumed without a retry (legacy 393): nothing of the run moves, so the next advance
          // pauses it again at once, saying what it waits for — the decision before a retry.
          const resumeOnly = () =>
            asRequester(requester, (client) =>
              resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
            );
          const lastPause = async () =>
            (await goalAudit(goalRunId)).filter((row) => row.action === 'goal_run.pause').at(-1)
              ?.payload;
          await resumeOnly();
          expect(await advance(goalRunId, requester)).toMatchObject({
            status: 'paused',
            nextTickAt: null,
          });
          expect(await goalOf(goalRunId)).toMatchObject({ pauseReason: 'needs_decision' });
          expect(await lastPause()).toMatchObject({
            reason: 'needs_decision',
            detail:
              'step only: an action of it was found to have no effect and is not run again on its own — decide to run it again, then retry the step; or revise the plan or cancel',
          });
          await expect(
            reconcileAs(goalRunId, first, ownerId, { reexecute: true }),
          ).rejects.toBeInstanceOf(ActionReconciliationForbiddenError);

          await reconcileAs(goalRunId, first, requester, { reexecute: true });
          expect(await unresolved(goalRunId)).toEqual([]);
          // Paused for a decision: nothing runs until the requester resumes.
          await advance(goalRunId, requester);
          expect((await goalOf(goalRunId)).status).toBe('paused');
          expect(await attemptTasks(step.id)).toHaveLength(1);
          // Decided, but resumed without naming the step: paused again, now sent to the retry.
          await resumeOnly();
          await advance(goalRunId, requester);
          expect(await lastPause()).toMatchObject({
            detail:
              'step only: attempt 1 failed (outcome_unknown) and is not retried on its own — retry it; or revise the plan or cancel',
          });
          expect(await attemptTasks(step.id)).toHaveLength(1);
          expect(await retry()).toMatchObject({ status: 'running', retriedStepRunIds: [step.id] });
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).only).toMatchObject({
            status: 'running',
            attemptCount: 2,
          });

          const again = await ask(gatekeeperId, step.id, requester, 'test.go3c.absent');
          expect(again.id).not.toBe(first);
          expect(again).toMatchObject({
            status: 'pending_approval',
            parentWorkerRunId: await latestRun(step.id),
          });
          await expect(
            ask(gatekeeperId, step.id, requester, 'test.go3c.absent'),
          ).resolves.toMatchObject({ id: again.id });
        });

        it('no effect, run it again, in one decision: once the requester resumes the run the advancer paused, a new attempt starts; under an owner’s hold it waits for the hold to be lifted and the requester to resume', async () => {
          const requester = await newPrincipal();
          const lost = async () => {
            const goalRunId = await startGoal(requester, [{ key: 'only' }]);
            await advance(goalRunId, requester);
            const step = (await stepsOf(goalRunId)).only as StepRunRow;
            const action = await requestOn(
              await newGatekeeper(),
              step.id,
              requester,
              'executing',
              'test.go3c.again',
            );
            await lose(action);
            await completeStep(step.id, requester);
            return { goalRunId, action };
          };

          const free = await lost();
          await advance(free.goalRunId, requester);
          expect(await goalOf(free.goalRunId)).toMatchObject({
            status: 'paused',
            pauseReason: 'awaiting_reconcile',
          });
          await reconcileAs(free.goalRunId, free.action, requester, {
            verdict: 'effect_absent',
            reexecute: true,
          });
          await advance(free.goalRunId, requester);
          expect((await stepsOf(free.goalRunId)).only).toMatchObject({
            status: 'failed',
            failureCategory: 'transient',
            attemptCount: 1,
          });
          expect((await goalOf(free.goalRunId)).status).toBe('paused');
          await resumeAs(free.goalRunId, requester);
          await advance(free.goalRunId, requester);
          expect((await goalOf(free.goalRunId)).status).toBe('running');
          expect((await stepsOf(free.goalRunId)).only).toMatchObject({
            status: 'running',
            attemptCount: 2,
          });

          const held = await lost();
          await asOwner((client) =>
            pauseGoalRun(client, workspaceId, { goalRunId: held.goalRunId, actor: byOwner() }),
          );
          await advance(held.goalRunId, requester);
          expect((await stepsOf(held.goalRunId)).only).toMatchObject({
            status: 'waiting',
            waitingReason: 'reconcile',
          });
          expect(await goalOf(held.goalRunId)).toMatchObject({
            status: 'paused',
            pauseReason: 'requested',
            pausedByAuthority: 'owner',
          });
          // The requester still checks and decides under the hold; a finding runs nothing.
          await reconcileAs(held.goalRunId, held.action, requester, {
            verdict: 'effect_absent',
            reexecute: true,
          });
          await advance(held.goalRunId, requester);
          expect((await stepsOf(held.goalRunId)).only).toMatchObject({
            status: 'failed',
            failureCategory: 'transient',
            attemptCount: 1,
          });
          expect((await goalOf(held.goalRunId)).status).toBe('paused');
          await expect(resumeAs(held.goalRunId, requester)).rejects.toThrow(/holds it/);
          await asOwner((client) =>
            releaseGoalRunHold(client, workspaceId, {
              goalRunId: held.goalRunId,
              actor: byOwner(),
            }),
          );
          await resumeAs(held.goalRunId, requester);
          await advance(held.goalRunId, requester);
          expect((await stepsOf(held.goalRunId)).only).toMatchObject({
            status: 'running',
            attemptCount: 2,
          });
        });

        it('a cancelled run: what was found about an action whose outcome is unknown is still recorded, and nothing is run again', async () => {
          const requester = await newPrincipal();
          const goalRunId = await startGoal(requester, [{ key: 'only' }]);
          await advance(goalRunId, requester);
          const step = (await stepsOf(goalRunId)).only as StepRunRow;
          const action = await requestOn(
            await newGatekeeper(),
            step.id,
            requester,
            'executing',
            'test.go3c.cancelled',
          );
          await asOwner((client) =>
            cancelGoalRun(client, workspaceId, { goalRunId, actor: byOwner() }),
          );
          await advance(goalRunId, requester);
          await advance(goalRunId, requester);
          await advance(goalRunId, requester, { ...NO_BACKOFF, cancelDeadlineMs: 0 });
          expect((await goalOf(goalRunId)).status).toBe('cancelled');
          // The gate's answer comes after the cancel: the outcome is unknown.
          await lose(action);
          expect(await unresolved(goalRunId)).toEqual([
            expect.objectContaining({ actionRequestId: action, needs: 'finding' }),
          ]);

          await expect(
            reconcileAs(goalRunId, action, requester, {
              verdict: 'effect_absent',
              reexecute: true,
            }),
          ).rejects.toThrow(/a request is run again only in a run that can still run/);
          expect(await unresolved(goalRunId)).toHaveLength(1);
          const other = await startGoal(requester, [{ key: 'only' }]);
          await expect(
            reconcileAs(other, action, requester, { verdict: 'effect_absent' }),
          ).rejects.toBeInstanceOf(ActionRequestNotFoundError);

          await reconcileAs(goalRunId, action, ownerId, { verdict: 'effect_absent' });
          expect(await unresolved(goalRunId)).toEqual([]);
          expect(await actionReconciliation(action)).toBe('effect_absent');
          expect((await goalOf(goalRunId)).status).toBe('cancelled');
        });

        const actionReconciliation = async (id: string) =>
          (await admin((client) => getActionRequest(client, workspaceId, id)))?.reconciliation;

        it('S5: an approval that outlasts the Worker (await_decision false) leaves the step waiting, not the run failing; once the action ran the step succeeds and the next one starts', async () => {
          const requester = await newPrincipal();
          const goalRunId = await startGoal(requester, [
            { key: 'a' },
            { key: 'b', dependsOn: ['a'] },
          ]);
          await advance(goalRunId, requester);
          const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
          const action = await ask(await newGatekeeper(), stepA.id, requester, 'test.s5.now', {
            n: 1,
          });
          expect(action.status).toBe('pending_approval');
          // The Worker reports with the request pending, and exits.
          await completeStep(stepA.id, requester);
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).a).toMatchObject({
            status: 'waiting',
            waitingReason: 'approval',
          });
          expect((await goalOf(goalRunId)).status).toBe('running');

          await approveAndRun(action.id);
          await advance(goalRunId, requester);
          const steps = await stepsOf(goalRunId);
          expect(steps.a?.status).toBe('succeeded');
          expect(steps.b?.status).toBe('running');
        });

        it('S5: await_decision true — the Task times out while its Worker waits; the step waits for the request; after it ran, the next attempt is given that request again instead of running it twice, and the next step starts', async () => {
          const requester = await newPrincipal();
          const goalRunId = await startGoal(requester, [
            { key: 'a', maxAttempts: 2 },
            { key: 'b', dependsOn: ['a'] },
          ]);
          await advance(goalRunId, requester);
          const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
          const gatekeeperId = await newGatekeeper();
          const action = await ask(
            gatekeeperId,
            stepA.id,
            requester,
            'test.s5.wait',
            { n: 1 },
            true,
          );
          expect(action.status).toBe('pending_approval');
          await failStep(stepA.id, requester, 'timeout');
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).a).toMatchObject({
            status: 'waiting',
            waitingReason: 'approval',
          });
          expect((await goalOf(goalRunId)).status).toBe('running');

          await approveAndRun(action.id);
          await advance(goalRunId, requester);
          // The timed-out attempt left no result: a new attempt, which asks again.
          expect((await stepsOf(goalRunId)).a).toMatchObject({
            status: 'running',
            attemptCount: 2,
          });
          await expect(
            ask(gatekeeperId, stepA.id, requester, 'test.s5.wait', { n: 1 }, true),
          ).resolves.toMatchObject({ id: action.id, status: 'executed' });
          expect(
            Number(
              (
                await admin((client) =>
                  client.query<{ n: string }>(
                    'select count(*) as n from action_requests where workspace_id = $1 and step_run_id = $2',
                    [workspaceId, stepA.id],
                  ),
                )
              ).rows[0]?.n,
            ),
          ).toBe(1);
          await completeStep(stepA.id, requester);
          await advance(goalRunId, requester);
          const steps = await stepsOf(goalRunId);
          expect(steps.a?.status).toBe('succeeded');
          expect(steps.b?.status).toBe('running');
        });

        it('S11: a rejected request, and an expired one, need a person — the step fails action_refused, the run pauses, the request is not retried on its own; asked again after a person’s retry it is a new request for a new decision', async () => {
          const requester = await newPrincipal();
          const refused = async (how: 'reject' | 'expire') => {
            const goalRunId = await startGoal(requester, [{ key: 'only', maxAttempts: 3 }]);
            await advance(goalRunId, requester);
            const step = (await stepsOf(goalRunId)).only as StepRunRow;
            const gatekeeperId = await newGatekeeper();
            const action = await ask(gatekeeperId, step.id, requester, `test.s11.${how}`);
            if (how === 'reject') {
              await admin((client) =>
                rejectActionRequest(client, workspaceId, {
                  actionRequestId: action.id,
                  approverPrincipalId: ownerId,
                  approverRole: 'owner',
                }),
              );
            } else {
              await admin((client) => expireActionRequest(client, workspaceId, action.id));
            }
            expect(await actionStatus(action.id)).toBe(how === 'reject' ? 'rejected' : 'expired');
            await completeStep(step.id, requester);
            await advance(goalRunId, requester);
            await advance(goalRunId, requester);
            expect((await stepsOf(goalRunId)).only).toMatchObject({
              status: 'failed',
              failureCategory: 'action_refused',
              attemptCount: 1,
            });
            expect(await goalOf(goalRunId)).toMatchObject({
              status: 'paused',
              pauseReason: 'needs_decision',
            });
            expect(await attemptTasks(step.id)).toHaveLength(1);
            return { goalRunId, step, gatekeeperId, action };
          };

          await refused('expire');
          const rejected = await refused('reject');
          await asRequester(requester, (client) =>
            resumeGoalRun(client, workspaceId, {
              goalRunId: rejected.goalRunId,
              actor: by(requester),
              retrySteps: ['only'],
            }),
          );
          await advance(rejected.goalRunId, requester);
          expect((await stepsOf(rejected.goalRunId)).only).toMatchObject({
            status: 'running',
            attemptCount: 2,
          });
          const asked = await ask(
            rejected.gatekeeperId,
            rejected.step.id,
            requester,
            'test.s11.reject',
          );
          expect(asked.id).not.toBe(rejected.action.id);
          expect(asked.status).toBe('pending_approval');
        });

        describe('the platform’s reconcile check a step declares (S11 GO3d, S4)', () => {
          const gateClient = new FakeObserveClient();
          let gate: string;
          const RESTART: Operation = {
            name: 'svc.restart',
            binding: { kind: 'http', method: 'POST', path: '/restart' },
            params_schema: {},
            mode: 'execute',
            blast_radius: 'medium',
            reversibility: false,
            auto_approvable: false,
            await_decision: false,
            reads: [],
            writes: [],
          };
          const STATUS: Operation = {
            ...RESTART,
            name: 'svc.status',
            binding: { kind: 'http', method: 'GET', path: '/status' },
            mode: 'observe',
            blast_radius: 'low',
            auto_approvable: true,
          };
          /** S11 「门确认不存在」 reconcile: removing a service, and looking one up — the target's
           *  404 to the lookup means it has no such service. */
          const REMOVE: Operation = {
            ...RESTART,
            name: 'svc.remove',
            binding: { kind: 'http', method: 'DELETE', path: '/services/{name}' },
          };
          const LOOKUP: Operation = {
            ...STATUS,
            name: 'svc.lookup',
            binding: {
              kind: 'http',
              method: 'GET',
              path: '/services/{name}',
              absent_statuses: [404],
            },
          };

          beforeAll(async () => {
            gate = await admin(async (client) => {
              const activity = await startActivity(client, workspaceId, {
                kind: 'test.connection',
                principalId: ownerId,
              });
              const registered = await registerGatekeeper(client, workspaceId, {
                name: `go3d-gate-${randomUUID().slice(0, 8)}`,
                transportKind: 'http',
                target: 'example-system',
                endpoint: 'http://127.0.0.1:9',
                connectionSecretSalt: 'e'.repeat(32),
                activityId: activity.id,
                registeredBy: { id: ownerId, kind: 'human' },
              });
              await importManifest(client, workspaceId, {
                gatekeeperId: registered.gatekeeperId,
                operations: [RESTART, STATUS, REMOVE, LOOKUP],
                proposedBy: { id: ownerId, kind: 'human' },
                activityId: activity.id,
              });
              for (const operation of [RESTART, STATUS, REMOVE]) {
                await publishOperation(client, workspaceId, {
                  gatekeeperId: registered.gatekeeperId,
                  name: operation.name,
                });
              }
              // S11 「门确认不存在」 B-a: a person publishes LOOKUP, confirming its declared 404.
              await publishOperation(client, workspaceId, {
                gatekeeperId: registered.gatekeeperId,
                name: LOOKUP.name,
                actor: { principalId: ownerId, role: 'owner' },
                absentAnswersReviewed: true,
              });
              return registered.gatekeeperId;
            });
          });

          // Functions: `gate` is set in `beforeAll`, after this block is collected.
          const declaration = (extra: Record<string, unknown> = {}) => ({
            action: { gatekeeperId: gate, operation: 'svc.restart', params: { name: 'web' } },
            check: {
              gatekeeperId: gate,
              operation: 'svc.status',
              params: { name: 'web' },
              expect: { path: 'state', op: 'eq', value: 'running' },
            },
            ...extra,
          });
          const checkDeps = (options: Parameters<typeof runReconcileCheck>[0]['options'] = {}) => ({
            pool,
            gatekeeperClient: gateClient,
            options,
          });

          /** A goal whose step `a` declares the check of `svc.restart {name: web}`; its Worker
           *  asks for `svc.restart` with `params`, the request is approved, starts and is lost
           *  (`outcome_unknown`), and the Worker reports its result. Then one advance — after
           *  `beforeAdvance`, when given. */
          async function lostAction(
            requester: string,
            params: Record<string, unknown> = { name: 'web' },
            extra: {
              readonly budget?: GoalRunBudget;
              readonly beforeAdvance?: (action: string) => Promise<unknown>;
            } = {},
          ) {
            const goalRunId = await startGoal(
              requester,
              [
                { key: 'a', reconcile: [declaration()] },
                { key: 'b', dependsOn: ['a'] },
              ],
              extra.budget,
            );
            await advance(goalRunId, requester);
            const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
            const asked = await ask(gate, stepA.id, requester, 'svc.restart', params);
            await admin((client) =>
              approveActionRequest(client, workspaceId, {
                actionRequestId: asked.id,
                approverPrincipalId: ownerId,
                approverRole: 'owner',
              }),
            );
            await admin((client) => startActionRequestExecution(client, workspaceId, asked.id));
            await lose(asked.id);
            await completeStep(stepA.id, requester);
            await extra.beforeAdvance?.(asked.id);
            await advance(goalRunId, requester);
            return { goalRunId, stepA, action: asked.id };
          }
          /** Makes a pending check due now (its backoff skipped). */
          const dueNow = (action: string) =>
            raw(
              `update action_request_reconcile_checks set next_attempt_at = now()
                where workspace_id = $1 and action_request_id = $2`,
              [workspaceId, action],
            );
          const checkAudit = async (action: string) =>
            (
              await admin((client) =>
                client.query<{ payload: Record<string, unknown> }>(
                  `select payload from audit_records
                    where workspace_id = $1 and action = 'action_request.reconcile_check'
                      and resource_id = $2
                    order by created_at, id`,
                  [workspaceId, action],
                ),
              )
            ).rows.map((row) => row.payload);

          const dueOf = async (action: string): Promise<DueReconcileCheck | undefined> =>
            (await listDueReconcileChecks(pool, 1000)).find(
              (due) => due.actionRequestId === action,
            );
          async function mustBeDue(action: string): Promise<DueReconcileCheck> {
            const due = await dueOf(action);
            if (!due) throw new Error(`the check of ${action} is not due`);
            return due;
          }
          const checkOf = async (action: string) =>
            (await admin((client) => readReconcileChecks(client, workspaceId, [action]))).get(
              action,
            );
          const requestsOf = async (stepRunId: string) =>
            Number(
              (
                await admin((client) =>
                  client.query<{ n: string }>(
                    'select count(*) as n from action_requests where workspace_id = $1 and step_run_id = $2',
                    [workspaceId, stepRunId],
                  ),
                )
              ).rows[0]?.n,
            );
          const evidenceOf = async (action: string) =>
            (
              await admin((client) =>
                client.query<{ id: string; source_id: string; content: Record<string, unknown> }>(
                  `select id, source_id, content from observations
                    where workspace_id = $1 and content ->> 'purpose' = 'reconcile_check'
                      and content ->> 'actionRequestId' = $2
                    order by created_at, id`,
                  [workspaceId, action],
                ),
              )
            ).rows;
          const pauseDetail = async (goalRunId: string) =>
            (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.pause')?.payload
              .detail;

          it('S4: the platform observes, sees the effect and records effect_seen; the step succeeds without running the action again and the next step starts — the run never pauses', async () => {
            const requester = await newPrincipal();
            const { goalRunId, stepA, action } = await lostAction(requester);
            expect((await stepsOf(goalRunId)).a).toMatchObject({
              status: 'waiting',
              waitingReason: 'reconcile',
            });
            expect((await goalOf(goalRunId)).status).toBe('running');
            expect(await checkOf(action)).toMatchObject({
              status: 'pending',
              attempts: 0,
              observationCheck: declaration().check,
            });
            expect(await unresolved(goalRunId)).toEqual([
              expect.objectContaining({
                actionRequestId: action,
                needs: 'finding',
                platformCheck: {
                  status: 'pending',
                  attempts: 0,
                  lastError: null,
                  observationId: null,
                  nextAttemptAt: expect.any(Date),
                },
              }),
            ]);

            gateClient.answer = async () => ({ data: { name: 'web', state: 'running' } });
            const calls = gateClient.calls.length;
            expect(await runReconcileCheck(checkDeps(), await mustBeDue(action))).toBe('seen');
            expect(gateClient.calls.slice(calls)).toEqual([
              {
                target: expect.objectContaining({
                  credential: expect.objectContaining({ kind: 'connection' }),
                }),
                input: {
                  operation: 'svc.status',
                  params: { name: 'web' },
                  onBehalfOf: requester,
                  operationDigest: expect.any(String),
                },
              },
            ]);
            const found = await admin((client) => getActionRequest(client, workspaceId, action));
            expect(found?.reconciliation).toBe('effect_seen');
            const check = await checkOf(action);
            expect(check).toMatchObject({ status: 'seen', attempts: 1, leaseUntil: null });
            const [evidence] = await evidenceOf(action);
            expect(evidence?.id).toBe(check?.observationId);
            expect(evidence?.content).toMatchObject({
              actionRequestId: action,
              stepRunId: stepA.id,
              goalRunId,
              gatekeeperId: gate,
              operation: 'svc.status',
              expect: declaration().check.expect,
              outcome: 'satisfied',
              result: { name: 'web', state: 'running' },
              truncated: false,
            });
            const [decision] = await raw<{ decided_by: string | null; source_id: string }>(
              'select decided_by, source_id from decisions where workspace_id = $1 and id = $2',
              [workspaceId, found?.reconciliationDecisionId],
            );
            expect(decision).toEqual({ decided_by: null, source_id: evidence?.source_id });
            expect(await isDue(goalRunId)).toBe(true);

            await advance(goalRunId, requester);
            const steps = await stepsOf(goalRunId);
            expect(steps.a?.status).toBe('succeeded');
            expect(steps.b?.status).toBe('running');
            expect((await goalOf(goalRunId)).status).toBe('running');
            expect(await requestsOf(stepA.id)).toBe(1);
            expect((await goalAudit(goalRunId)).map((row) => row.action)).not.toContain(
              'goal_run.pause',
            );
            expect(await unresolved(goalRunId)).toEqual([]);
          });

          it('S4 reversed: observations that never show the effect are tried again with backoff, each one recorded, then leave the finding to a person — the run pauses awaiting_reconcile, nothing runs again, and the person’s finding moves it', async () => {
            const requester = await newPrincipal();
            const { goalRunId, stepA, action } = await lostAction(requester);
            gateClient.answer = async () => ({ data: { name: 'web', state: 'stopped' } });
            const options = { maxAttempts: 2, backoffMs: () => 60_000 };
            expect(await runReconcileCheck(checkDeps(options), await mustBeDue(action))).toBe(
              'retry',
            );
            const [first] = await evidenceOf(action);
            expect(await checkOf(action)).toMatchObject({
              status: 'pending',
              attempts: 1,
              leaseUntil: null,
              observationId: first?.id,
              lastError: 'predicate_unsatisfied',
            });
            // Retries hold nothing up and wake nothing: the run keeps running, the step waits.
            expect(await dueOf(action)).toBeUndefined();
            expect(await isDue(goalRunId)).toBe(false);
            expect((await goalOf(goalRunId)).status).toBe('running');
            expect(await unresolved(goalRunId)).toEqual([
              expect.objectContaining({
                platformCheck: {
                  status: 'pending',
                  attempts: 1,
                  lastError: 'predicate_unsatisfied',
                  observationId: first?.id,
                  nextAttemptAt: expect.any(Date),
                },
              }),
            ]);

            await dueNow(action);
            expect(await runReconcileCheck(checkDeps(options), await mustBeDue(action))).toBe(
              'not_seen',
            );
            expect(
              (await admin((client) => getActionRequest(client, workspaceId, action)))
                ?.reconciliation,
            ).toBeNull();
            const evidence = await evidenceOf(action);
            expect(evidence).toHaveLength(2);
            expect(await checkOf(action)).toMatchObject({
              status: 'not_seen',
              attempts: 2,
              observationId: evidence[1]?.id,
              lastError: null,
            });
            expect(evidence[1]?.content).toMatchObject({
              outcome: 'unsatisfied',
              result: { name: 'web', state: 'stopped' },
            });
            // Every attempt is audited, with the Observation it made.
            expect(await checkAudit(action)).toEqual([
              expect.objectContaining({
                outcome: 'retry',
                attempt: 1,
                code: 'predicate_unsatisfied',
                retryInMs: 60_000,
                observationId: evidence[0]?.id,
              }),
              expect.objectContaining({
                outcome: 'not_seen',
                attempt: 2,
                observationId: evidence[1]?.id,
              }),
            ]);
            expect(await isDue(goalRunId)).toBe(true);

            await advance(goalRunId, requester);
            expect(await goalOf(goalRunId)).toMatchObject({
              status: 'paused',
              pauseReason: 'awaiting_reconcile',
            });
            expect(await pauseDetail(goalRunId)).toBe(
              "step a: the platform's reconcile check of an action of attempt 1 did not see its effect",
            );
            expect((await stepsOf(goalRunId)).a).toMatchObject({
              status: 'waiting',
              waitingReason: 'reconcile',
            });
            expect(await unresolved(goalRunId)).toEqual([
              expect.objectContaining({
                actionRequestId: action,
                needs: 'finding',
                platformCheck: {
                  status: 'not_seen',
                  attempts: 2,
                  lastError: null,
                  observationId: evidence[1]?.id,
                  nextAttemptAt: null,
                },
              }),
            ]);
            expect(await requestsOf(stepA.id)).toBe(1);

            await reconcileAs(goalRunId, action, requester, { verdict: 'effect_seen' });
            await advance(goalRunId, requester);
            expect((await stepsOf(goalRunId)).a?.status).toBe('succeeded');
            await resumeAs(goalRunId, requester);
            await advance(goalRunId, requester);
            expect((await stepsOf(goalRunId)).b?.status).toBe('running');
            expect(await requestsOf(stepA.id)).toBe(1);
          });

          it('a check the gate refuses, or the requester may no longer make, is unavailable at once; one the gate does not answer is tried again with backoff, then unavailable — the run pauses for a person', async () => {
            const requester = await newPrincipal();
            const refused = await lostAction(requester);
            gateClient.answer = async () => {
              throw new GatekeeperClientError('refused by the gate', {
                code: 'operation_refused',
                status: 403,
              });
            };
            expect(await runReconcileCheck(checkDeps(), await mustBeDue(refused.action))).toBe(
              'unavailable',
            );
            expect(await checkOf(refused.action)).toMatchObject({
              status: 'unavailable',
              lastError: 'operation_refused',
            });
            expect(await evidenceOf(refused.action)).toEqual([]);
            await advance(refused.goalRunId, requester);
            expect(await goalOf(refused.goalRunId)).toMatchObject({
              status: 'paused',
              pauseReason: 'awaiting_reconcile',
            });
            expect(await pauseDetail(refused.goalRunId)).toBe(
              "step a: the platform's reconcile check of an action of attempt 1 could not be made",
            );

            // A requester whose role may not observe (R-35): refused before the gate is called.
            const demoted = await newPrincipal();
            const notAllowed = await lostAction(demoted);
            await raw(
              "update principals set role = 'auditor' where workspace_id = $1 and id = $2",
              [workspaceId, demoted],
            );
            const before = gateClient.calls.length;
            expect(await runReconcileCheck(checkDeps(), await mustBeDue(notAllowed.action))).toBe(
              'unavailable',
            );
            expect(gateClient.calls).toHaveLength(before);
            expect((await checkOf(notAllowed.action))?.lastError).toBe('requester_may_not_observe');

            const silent = await lostAction(await newPrincipal());
            gateClient.answer = async () => {
              throw new GatekeeperClientError('could not connect', {
                code: 'gate_unreachable',
                status: 0,
              });
            };
            const options = { maxAttempts: 2, backoffMs: () => 60_000 };
            expect(
              await runReconcileCheck(checkDeps(options), await mustBeDue(silent.action)),
            ).toBe('retry');
            expect(await checkOf(silent.action)).toMatchObject({
              status: 'pending',
              attempts: 1,
              leaseUntil: null,
              lastError: 'gate_unreachable',
            });
            expect(await dueOf(silent.action)).toBeUndefined();
            expect((await goalOf(silent.goalRunId)).status).toBe('running');
            await raw(
              `update action_request_reconcile_checks set next_attempt_at = now()
                where workspace_id = $1 and action_request_id = $2`,
              [workspaceId, silent.action],
            );
            expect(
              await runReconcileCheck(checkDeps(options), await mustBeDue(silent.action)),
            ).toBe('unavailable');
            expect(await checkOf(silent.action)).toMatchObject({
              status: 'unavailable',
              attempts: 2,
              lastError: 'gate_unreachable',
            });
          });

          it('an effect that shows late: not seen, then seen — the platform records effect_seen on the later Observation and the next step starts', async () => {
            const requester = await newPrincipal();
            const { goalRunId, action } = await lostAction(requester);
            const states = ['starting', 'running'];
            gateClient.answer = async () => ({ data: { name: 'web', state: states.shift() } });
            const options = { backoffMs: () => 60_000 };
            expect(await runReconcileCheck(checkDeps(options), await mustBeDue(action))).toBe(
              'retry',
            );
            await dueNow(action);
            expect(await runReconcileCheck(checkDeps(options), await mustBeDue(action))).toBe(
              'seen',
            );
            const evidence = await evidenceOf(action);
            expect(evidence.map((row) => row.content.outcome)).toEqual([
              'unsatisfied',
              'satisfied',
            ]);
            expect(await checkOf(action)).toMatchObject({
              status: 'seen',
              attempts: 2,
              observationId: evidence[1]?.id,
            });
            expect(
              (await admin((client) => getActionRequest(client, workspaceId, action)))
                ?.reconciliation,
            ).toBe('effect_seen');
            expect((await checkAudit(action)).map((row) => row.outcome)).toEqual(['retry', 'seen']);
            await advance(goalRunId, requester);
            expect((await goalOf(goalRunId)).status).toBe('running');
            expect((await stepsOf(goalRunId)).b?.status).toBe('running');
          });

          it('the caps: no attempt is scheduled past maxDurationMs from the first; at the last, a call with no answer settles on the latest Observation, or unavailable when there is none', async () => {
            const requester = await newPrincipal();
            // A retry that would start past the duration cap: the first attempt is the last.
            const short = await lostAction(requester);
            gateClient.answer = async () => ({ data: { state: 'stopped' } });
            expect(
              await runReconcileCheck(
                checkDeps({ maxDurationMs: 30_000, backoffMs: () => 60_000 }),
                await mustBeDue(short.action),
              ),
            ).toBe('not_seen');
            expect(await checkOf(short.action)).toMatchObject({ status: 'not_seen', attempts: 1 });
            expect((await checkOf(short.action))?.firstAttemptAt).toBeInstanceOf(Date);

            // Observed without the effect, then no answer at the last attempt: not_seen on the
            // earlier Observation, the last attempt's code kept.
            const mixed = await lostAction(requester);
            const options = { maxAttempts: 2, backoffMs: () => 60_000 };
            gateClient.answer = async () => ({ data: { state: 'stopped' } });
            expect(await runReconcileCheck(checkDeps(options), await mustBeDue(mixed.action))).toBe(
              'retry',
            );
            const [observed] = await evidenceOf(mixed.action);
            gateClient.answer = async () => {
              throw new GatekeeperClientError('gate overloaded', {
                code: 'internal_error',
                status: 503,
              });
            };
            await dueNow(mixed.action);
            expect(await runReconcileCheck(checkDeps(options), await mustBeDue(mixed.action))).toBe(
              'not_seen',
            );
            expect(await checkOf(mixed.action)).toMatchObject({
              status: 'not_seen',
              attempts: 2,
              observationId: observed?.id,
              lastError: 'internal_error',
            });
            expect(await evidenceOf(mixed.action)).toHaveLength(1);
          });

          // Legacy 796: one case each — ten checks in one test took ~1.5 s on CI, near Vitest's 5 s
          // default on a slow runner.
          it.each([
            ['response_too_large', 200],
            ['invalid_response', 200],
            ['redirect_refused', 302],
            ['target_refused', 0],
            ['connection_secret_missing', 401],
            ['unauthorized', 401],
            ['invalid_params', 400],
            ['credential_unavailable', 424],
          ] as const)(
            'nothing a retry could change is retried: a deterministic gate failure (%s) settles unavailable at the first attempt',
            async (code, status) => {
              const requester = await newPrincipal();
              const { action } = await lostAction(requester);
              gateClient.answer = async () => {
                throw new GatekeeperClientError(`the gate said ${code}`, { code, status });
              };
              expect(await runReconcileCheck(checkDeps(), await mustBeDue(action))).toBe(
                'unavailable',
              );
              expect(await checkOf(action)).toMatchObject({
                status: 'unavailable',
                attempts: 1,
                lastError: code,
              });
            },
          );

          // A stored check whose predicate the reviews refuse (they may learn more after a plan was
          // confirmed): refused before the gate is called.
          it.each([
            ['predicate_refused', { path: 'length(keys(@))', op: 'gt', value: 1 }],
            [
              'credentials_in_predicate',
              {
                path: 'token',
                op: 'eq',
                value:
                  'eyJhbGciOiJFZERTQSJ9.eyJ3cyI6IndzMSIsIm9ibyI6InAxIn0.c2lnbmF0dXJlLWJ5dGVzLWhlcmU',
              },
            ],
          ] as const)(
            'nothing a retry could change is retried: a stored predicate the lint or the credential review now refuses (%s) settles unavailable before the gate is called',
            async (code, expect_) => {
              const requester = await newPrincipal();
              const { action } = await lostAction(
                requester,
                { name: 'web' },
                {
                  beforeAdvance: (id) =>
                    admin((client) =>
                      ensureReconcileCheck(client, workspaceId, {
                        actionRequestId: id,
                        observationCheck: { ...declaration().check, expect: expect_ } as never,
                      }),
                    ),
                },
              );
              const before = gateClient.calls.length;
              expect(await runReconcileCheck(checkDeps(), await mustBeDue(action))).toBe(
                'unavailable',
              );
              expect(gateClient.calls).toHaveLength(before);
              expect((await checkOf(action))?.lastError).toBe(code);
            },
          );

          it('a pause or an owner’s hold that lands while an attempt is under way: the attempt still records effect_seen and the step settles, but the run keeps the person’s pause or hold and nothing starts until it is resumed', async () => {
            const requester = await newPrincipal();
            for (const pauser of ['requester', 'owner'] as const) {
              const { goalRunId, stepA, action } = await lostAction(requester);
              gateClient.answer = async () => {
                if (pauser === 'requester') await pauseAs(goalRunId, requester);
                else {
                  await asOwner((client) =>
                    pauseGoalRun(client, workspaceId, { goalRunId, actor: byOwner() }),
                  );
                }
                return { data: { state: 'running' } };
              };
              expect(await runReconcileCheck(checkDeps(), await mustBeDue(action)), pauser).toBe(
                'seen',
              );
              expect(
                (await admin((client) => getActionRequest(client, workspaceId, action)))
                  ?.reconciliation,
              ).toBe('effect_seen');
              await advance(goalRunId, requester);
              expect(await goalOf(goalRunId), pauser).toMatchObject({
                status: 'paused',
                pauseReason: 'requested',
                pausedBy: pauser === 'owner' ? ownerId : requester,
              });
              const steps = await stepsOf(goalRunId);
              expect(steps.a?.status, pauser).toBe('succeeded');
              expect(steps.b?.status, pauser).toBe('ready');
              expect(await requestsOf(stepA.id)).toBe(1);

              if (pauser === 'owner') {
                await expect(resumeAs(goalRunId, requester)).rejects.toThrow(
                  /a workspace owner holds it/,
                );
                await asRequester(ownerId, (client) =>
                  releaseGoalRunHold(client, workspaceId, { goalRunId, actor: byOwner() }),
                );
              }
              await resumeAs(goalRunId, requester);
              await advance(goalRunId, requester);
              expect((await stepsOf(goalRunId)).b?.status, pauser).toBe('running');
            }

            // Paused before the attempt: the check waits for the resume, and is due again after.
            const waiting = await lostAction(requester);
            await pauseAs(waiting.goalRunId, requester);
            expect(await dueOf(waiting.action)).toBeUndefined();
            await resumeAs(waiting.goalRunId, requester);
            expect(await dueOf(waiting.action)).toBeDefined();
          });

          it('the goal’s wall-clock budget comes first: past the deadline the run pauses budget_exhausted while its check is pending, and the check waits — neither settled nor tried — until the run is resumed', async () => {
            const requester = await newPrincipal();
            const { goalRunId, action } = await lostAction(
              requester,
              { name: 'web' },
              { budget: { ...BUDGET, maxWallClockSeconds: 600 } },
            );
            // While the check is pending the run is looked at again at its deadline at the latest.
            const goal = await goalOf(goalRunId);
            expect(goal.nextTickAt?.getTime()).toBe(
              (goal.confirmedAt as Date).getTime() + 600 * 1000,
            );
            gateClient.answer = async () => ({ data: { state: 'stopped' } });
            expect(
              await runReconcileCheck(
                checkDeps({ backoffMs: () => 60_000 }),
                await mustBeDue(action),
              ),
            ).toBe('retry');

            await raw(
              `update goal_runs set confirmed_at = now() - interval '1 hour'
                where workspace_id = $1 and id = $2`,
              [workspaceId, goalRunId],
            );
            await advance(goalRunId, requester);
            expect(await goalOf(goalRunId)).toMatchObject({
              status: 'paused',
              pauseReason: 'budget_exhausted',
            });
            await dueNow(action);
            expect(await dueOf(action)).toBeUndefined();
            expect(await checkOf(action)).toMatchObject({ status: 'pending', attempts: 1 });
            expect((await stepsOf(goalRunId)).a).toMatchObject({
              status: 'waiting',
              waitingReason: 'reconcile',
            });
            expect(
              (await admin((client) => getActionRequest(client, workspaceId, action)))
                ?.reconciliation,
            ).toBeNull();
          });

          it('a cancel stops the retries: the cancelled step’s check settles unavailable without a call, keeping its latest Observation, and the action is left to a person as any unknown outcome under an ended goal', async () => {
            const requester = await newPrincipal();
            const { goalRunId, action } = await lostAction(requester);
            gateClient.answer = async () => ({ data: { state: 'stopped' } });
            expect(
              await runReconcileCheck(
                checkDeps({ backoffMs: () => 60_000 }),
                await mustBeDue(action),
              ),
            ).toBe('retry');
            const [observed] = await evidenceOf(action);

            await asRequester(requester, (client) =>
              cancelGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
            );
            // Due at once, whatever its backoff said: the step was cancelled with the run.
            const closed = await dueOf(action);
            expect(closed?.closedBy).not.toBeNull();
            const before = gateClient.calls.length;
            expect(await runReconcileCheck(checkDeps(), closed as DueReconcileCheck)).toBe(
              'unavailable',
            );
            expect(gateClient.calls).toHaveLength(before);
            expect(await checkOf(action)).toMatchObject({
              status: 'unavailable',
              attempts: 2,
              observationId: observed?.id,
            });
            await advance(goalRunId, requester);
            expect((await goalOf(goalRunId)).status).toBe('cancelled');
            expect(await unresolved(goalRunId)).toEqual([
              expect.objectContaining({ actionRequestId: action, needs: 'finding' }),
            ]);
            await reconcileAs(goalRunId, action, requester, { verdict: 'effect_seen' });
            expect(
              (await admin((client) => getActionRequest(client, workspaceId, action)))
                ?.reconciliation,
            ).toBe('effect_seen');
          });

          it('a person’s finding preempts the check; an attempt whose claim was lost writes nothing', async () => {
            const requester = await newPrincipal();
            const preempted = await lostAction(requester);
            const due = await mustBeDue(preempted.action);
            await reconcileAs(preempted.goalRunId, preempted.action, requester, {
              verdict: 'effect_absent',
            });
            expect((await checkOf(preempted.action))?.status).toBe('preempted');
            expect(await dueOf(preempted.action)).toBeUndefined();
            const before = gateClient.calls.length;
            expect(await runReconcileCheck(checkDeps(), due)).toBe('skipped');
            expect(gateClient.calls).toHaveLength(before);

            // The lease runs out mid-call and another kernel claims the check: this attempt is
            // fenced off at its settle, and the other attempt owns the check.
            const raced = await lostAction(requester);
            gateClient.answer = async () => {
              await raw(
                `update action_request_reconcile_checks set lease_until = now() - interval '1 second'
                  where workspace_id = $1 and action_request_id = $2`,
                [workspaceId, raced.action],
              );
              await admin((client) =>
                claimReconcileCheck(client, workspaceId, raced.action, 60_000),
              );
              return { data: { state: 'running' } };
            };
            expect(await runReconcileCheck(checkDeps(), await mustBeDue(raced.action))).toBe(
              'skipped',
            );
            expect(await checkOf(raced.action)).toMatchObject({ status: 'pending', attempts: 2 });
            expect(await evidenceOf(raced.action)).toEqual([]);
            expect(
              (await admin((client) => getActionRequest(client, workspaceId, raced.action)))
                ?.reconciliation,
            ).toBeNull();
          });

          it('matches an action by its exact identity; checks run only while the run runs, and settle unavailable once the run or the step ended', async () => {
            // The Worker added a param: not the declared action — a person reconciles it.
            const requester = await newPrincipal();
            const other = await lostAction(requester, { name: 'web', force: true });
            expect(await checkOf(other.action)).toBeUndefined();
            expect(await goalOf(other.goalRunId)).toMatchObject({
              status: 'paused',
              pauseReason: 'awaiting_reconcile',
            });
            expect(await pauseDetail(other.goalRunId)).toBe(
              'step a: an action of attempt 1 may have run (outcome unknown)',
            );

            const paused = await lostAction(requester);
            await pauseAs(paused.goalRunId, requester);
            expect(await dueOf(paused.action)).toBeUndefined();
            await asRequester(requester, (client) =>
              cancelGoalRun(client, workspaceId, {
                goalRunId: paused.goalRunId,
                actor: by(requester),
              }),
            );
            await advance(paused.goalRunId, requester);
            expect((await goalOf(paused.goalRunId)).status).toBe('cancelled');
            const ended = await mustBeDue(paused.action);
            expect(ended.closedBy).toBe('goal_ended');
            const before = gateClient.calls.length;
            expect(await runReconcileCheck(checkDeps(), ended)).toBe('unavailable');
            expect(gateClient.calls).toHaveLength(before);
            expect(await checkOf(paused.action)).toMatchObject({
              status: 'unavailable',
              lastError: 'goal_ended',
            });

            // A step revised away: its check can no longer matter (the run pauses for a person
            // over its unknown action).
            const revised = await lostAction(requester);
            await pauseAs(revised.goalRunId, requester);
            await asRequester(requester, (client) =>
              reviseGoalRun(client, workspaceId, {
                goalRunId: revised.goalRunId,
                actor: by(requester),
                basedOnRevision: 1,
                plan: planOf([{ key: 'b' }]),
              }),
            );
            expect((await stepsOf(revised.goalRunId)).a).toBeUndefined();
            const closed = await mustBeDue(revised.action);
            expect(closed.closedBy).toBe('step_ended');
            expect(await runReconcileCheck(checkDeps(), closed)).toBe('unavailable');
            expect(gateClient.calls).toHaveLength(before);
            expect((await checkOf(revised.action))?.lastError).toBe('step_ended');
          });

          it('the tick runs every due check', async () => {
            const requester = await newPrincipal();
            const first = await lostAction(requester);
            const second = await lostAction(requester);
            gateClient.answer = async () => ({ data: { state: 'running' } });
            const errors: unknown[] = [];
            expect(
              await runReconcileCheckTick(checkDeps(), {
                limit: 1000,
                onError: (err) => errors.push(err),
              }),
            ).toBeGreaterThanOrEqual(2);
            expect(errors).toEqual([]);
            expect((await checkOf(first.action))?.status).toBe('seen');
            expect((await checkOf(second.action))?.status).toBe('seen');
          });

          it('a plan’s declaration names a published execute-class action and an observe-class check, with params that carry no credential', async () => {
            const requester = await newPrincipal();
            const jwtLike = [
              'eyJhbGciOiJIUzI1NiJ9',
              'eyJzdWIiOiJnbzNkIn0',
              'c2lnbmF0dXJlLWdvM2Q',
            ].join('.');
            const unknownGate = randomUUID();
            const propose = (reconcile: readonly unknown[]) =>
              asRequester(requester, (client) =>
                createGoalRun(client, workspaceId, {
                  requesterId: requester,
                  proposedBy: requester,
                  statement: 'reach the goal',
                  plan: planOf([{ key: 'a', reconcile }]),
                  budget: BUDGET,
                }),
              );
            const problems = async (reconcile: readonly unknown[]) => {
              try {
                await propose(reconcile);
              } catch (err) {
                expect(err).toBeInstanceOf(GoalPlanValidationError);
                return (err as GoalPlanValidationError).problems;
              }
              throw new Error('expected the plan to be refused');
            };
            const base = declaration();
            expect(
              await problems([
                { ...base, action: { ...base.action, operation: 'svc.status' } },
                { ...base, check: { ...base.check, operation: 'svc.restart' } },
                { ...base, action: { gatekeeperId: unknownGate, operation: 'svc.restart' } },
              ]),
            ).toEqual([
              'step "a": reconcile[0]: action: "svc.status" is observe-class',
              'step "a": reconcile[1]: check: "svc.restart" cannot be observed (not_observe_class)',
              `step "a": reconcile[2]: action: Gatekeeper ${unknownGate} is not enabled in this workspace`,
            ]);
            // S11 GO5c: a credential anywhere in a plan is refused before the plan is checked
            // against the workspace — a plan does not carry credentials.
            await expect(
              propose([{ ...base, check: { ...base.check, params: { token: jwtLike } } }]),
            ).rejects.toMatchObject({
              code: 'credentials_in_text',
              details: {
                field: 'plan.steps.0.reconcile.0.check.params.token',
                suspectedSecretPaths: ['plan.steps.0.reconcile.0.check.params.token'],
              },
            });
            expect(await propose([base])).toMatchObject({ goalRunId: expect.any(String) });
          });

          describe('a removal reconciled by the gate confirming the thing is gone (S11 「门确认不存在」 reconcile, I-AB1)', () => {
            // Functions: `gate` is set in `beforeAll`, after this block is collected.
            const lookup = () => ({
              gatekeeperId: gate,
              operation: 'svc.lookup',
              params: { name: 'web' },
            });
            const removal = () => ({
              action: { gatekeeperId: gate, operation: 'svc.remove', params: { name: 'web' } },
              check: lookup(),
            });
            const GONE = async () => ({ data: null, absent: { status: 404 as const } });
            const THERE = async () => ({ data: { name: 'web', state: 'running' } });

            /** A goal whose step `a` removes `web` and reconciles that with the lookup its own
             *  absence check `gone` makes; the baseline sees `web` before `a` starts; `a`'s
             *  removal is approved, starts and is lost; the Worker reports; one advance. */
            async function lostRemoval(requester: string) {
              const goalRunId = await startGoal(requester, [
                {
                  key: 'a',
                  reconcile: [removal()],
                  acceptance: [{ kind: 'observe_absent', key: 'gone', check: lookup() }],
                },
                { key: 'b', dependsOn: ['a'] },
              ]);
              await advance(goalRunId, requester);
              expect(await seeAbsenceBaselines(goalRunId, gateClient)).toBe(1);
              await advance(goalRunId, requester);
              const stepA = (await stepsOf(goalRunId)).a as StepRunRow;
              const asked = await ask(gate, stepA.id, requester, 'svc.remove', { name: 'web' });
              await admin((client) =>
                approveActionRequest(client, workspaceId, {
                  actionRequestId: asked.id,
                  approverPrincipalId: ownerId,
                  approverRole: 'owner',
                }),
              );
              await admin((client) => startActionRequestExecution(client, workspaceId, asked.id));
              await lose(asked.id);
              await completeStep(stepA.id, requester);
              await advance(goalRunId, requester);
              return { goalRunId, stepA, action: asked.id };
            }

            it('the gate’s 404 after a baseline that saw the service records effect_seen; the step goes on to its own check without running the removal again', async () => {
              const requester = await newPrincipal();
              const { goalRunId, stepA, action } = await lostRemoval(requester);
              expect((await stepsOf(goalRunId)).a).toMatchObject({
                status: 'waiting',
                waitingReason: 'reconcile',
              });
              expect(await checkOf(action)).toMatchObject({
                status: 'pending',
                observationCheck: lookup(),
              });

              gateClient.answer = GONE;
              const calls = gateClient.calls.length;
              expect(await runReconcileCheck(checkDeps(), await mustBeDue(action))).toBe('seen');
              expect(gateClient.calls.slice(calls)).toHaveLength(1);
              const found = await admin((client) => getActionRequest(client, workspaceId, action));
              expect(found?.reconciliation).toBe('effect_seen');
              const [evidence] = await evidenceOf(action);
              expect(evidence?.content).toMatchObject({
                actionRequestId: action,
                operation: 'svc.lookup',
                outcome: 'satisfied',
                absent: { status: 404 },
                absentAnswersReview: { reviewedBy: ownerId, reviewedAt: expect.any(String) },
              });
              expect(evidence?.content).not.toHaveProperty('expect');

              await advance(goalRunId, requester);
              // The action counts as executed: the step's own absence check is next.
              expect((await stepsOf(goalRunId)).a).toMatchObject({
                status: 'waiting',
                waitingReason: 'acceptance',
              });
              expect(await requestsOf(stepA.id)).toBe(1);
              expect((await goalOf(goalRunId)).status).toBe('running');
            });

            it('the service still there is tried again (target_still_present), then leaves the finding to a person', async () => {
              const requester = await newPrincipal();
              const { goalRunId, action } = await lostRemoval(requester);
              gateClient.answer = THERE;
              expect(await runReconcileCheck(checkDeps(), await mustBeDue(action))).toBe('retry');
              expect(await checkOf(action)).toMatchObject({
                status: 'pending',
                lastError: 'target_still_present',
              });
              await dueNow(action);
              expect(
                await runReconcileCheck(checkDeps({ maxAttempts: 2 }), await mustBeDue(action)),
              ).toBe('not_seen');
              expect(
                (await admin((client) => getActionRequest(client, workspaceId, action)))
                  ?.reconciliation,
              ).toBeNull();
              await advance(goalRunId, requester);
              expect(await goalOf(goalRunId)).toMatchObject({
                status: 'paused',
                pauseReason: 'awaiting_reconcile',
              });
            });

            it('without a baseline that saw the service before the removal, the check asks nothing and leaves the finding to a person (never_seen_present)', async () => {
              const requester = await newPrincipal();
              const { goalRunId, action } = await lostRemoval(requester);
              // Data no write path makes: the look recorded after the request was raised.
              await raw(
                `update observations set created_at = now() + interval '1 minute'
                  where workspace_id = $1 and id = (
                    select observation_id from goal_absence_baselines
                     where workspace_id = $1 and goal_run_id = $2)`,
                [workspaceId, goalRunId],
              );
              gateClient.answer = GONE;
              const calls = gateClient.calls.length;
              expect(await runReconcileCheck(checkDeps(), await mustBeDue(action))).toBe(
                'unavailable',
              );
              expect(gateClient.calls).toHaveLength(calls);
              expect(await checkOf(action)).toMatchObject({
                status: 'unavailable',
                lastError: 'never_seen_present',
              });
              expect(
                (await admin((client) => getActionRequest(client, workspaceId, action)))
                  ?.reconciliation,
              ).toBeNull();
            });
          });
        });
      });
    });

    // -------------------------------------------------------------------------------------------

    describe('verifying a run: its acceptance checks and the requester’s outcome (S11 GO4a, S6, I-G5)', () => {
      const observeClient = new FakeObserveClient();
      let gate: string;
      const STATUS: Operation = {
        name: 'svc.status',
        binding: { kind: 'http', method: 'GET', path: '/status' },
        params_schema: {},
        mode: 'observe',
        blast_radius: 'low',
        reversibility: false,
        auto_approvable: true,
        await_decision: false,
        reads: [],
        writes: [],
      };

      /** S11 「门确认不存在」 A: the target's 404 to this one means it has no such service. */
      const LOOKUP: Operation = {
        ...STATUS,
        name: 'svc.lookup',
        binding: { kind: 'http', method: 'GET', path: '/services/{name}', absent_statuses: [404] },
      };
      /** S11 「门确认不存在」 B: LOOKUP's like, republished by the test that names it. */
      const FIND: Operation = { ...LOOKUP, name: 'svc.find' };
      /** S11 「门确认不存在」 B: declares a 410, in a version published before anyone was asked to
       *  confirm it (as one published before B-a was). */
      const LEGACY: Operation = {
        ...STATUS,
        name: 'svc.legacy',
        binding: { kind: 'http', method: 'GET', path: '/legacy/{name}', absent_statuses: [410] },
      };

      beforeAll(async () => {
        gate = await admin(async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ownerId,
          });
          const registered = await registerGatekeeper(client, workspaceId, {
            name: `go4a-gate-${randomUUID().slice(0, 8)}`,
            transportKind: 'http',
            target: 'example-system',
            endpoint: 'http://127.0.0.1:9',
            connectionSecretSalt: 'f'.repeat(32),
            activityId: activity.id,
            registeredBy: { id: ownerId, kind: 'human' },
          });
          await importManifest(client, workspaceId, {
            gatekeeperId: registered.gatekeeperId,
            operations: [STATUS, LOOKUP, FIND, LEGACY],
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          for (const operation of [STATUS, LOOKUP, FIND]) {
            // S11 「门确认不存在」 B-a: a person publishes LOOKUP, confirming its declared 404.
            await publishOperation(client, workspaceId, {
              gatekeeperId: registered.gatekeeperId,
              name: operation.name,
              actor: { principalId: ownerId, role: 'owner' },
              absentAnswersReviewed: true,
            });
          }
          return registered.gatekeeperId;
        });
        await publishUnconfirmed(LEGACY.name);
      });

      /** Flips `name`'s draft to published with no confirmation — what no publish path writes
       *  since B-a, and every version published before it is. */
      const publishUnconfirmed = (name: string) =>
        raw(
          `update objects set properties = properties || '{"status":"published"}'::jsonb
            where workspace_id = $1 and object_type = 'Operation'
              and identity_key ->> 'gatekeeperId' = $2 and identity_key ->> 'name' = $3
              and properties ->> 'status' = 'draft'`,
          [workspaceId, gate, name],
        );

      const by = (principalId: string, role: 'member' | 'owner' = 'member') => ({
        principalId,
        role,
      });
      // Functions: `gate` is set in `beforeAll`, after this block is collected.
      const observe = (key = 'up', field = 'state', value: unknown = 'running') => ({
        kind: 'observe_predicate' as const,
        key,
        check: {
          gatekeeperId: gate,
          operation: 'svc.status',
          params: { name: 'web' },
          expect: { path: field, op: 'eq', value },
        },
      });
      const CONFIRM = {
        kind: 'requester_confirm' as const,
        key: 'report',
        prompt: 'Is the weekly report in the shared folder?',
      };
      const STATEMENT = 'publish the weekly report';

      async function proposeWith(
        requester: string,
        acceptance: readonly unknown[] | undefined,
        steps: readonly StepSpec[] = [{ key: 'a' }],
      ) {
        const created = await asRequester(requester, (client) =>
          createGoalRun(client, workspaceId, {
            requesterId: requester,
            proposedBy: requester,
            statement: STATEMENT,
            plan: { ...planOf(steps), ...(acceptance ? { acceptance } : {}) },
            budget: BUDGET,
          }),
        );
        await asRequester(requester, (client) =>
          confirmGoalRun(client, workspaceId, {
            goalRunId: created.goalRunId,
            revision: 1,
            confirmedBy: requester,
          }),
        );
        return created;
      }

      /** A confirmed run of one step `a` with `acceptance` (none: the plan has no checks), run
       *  until every step is done — the advance that moves it to `verifying` is `entered`. */
      async function verifyingGoal(requester: string, acceptance?: readonly unknown[]) {
        const created = await proposeWith(requester, acceptance);
        await advance(created.goalRunId, requester);
        // S11 「门确认不存在」 B-c: an absence check's baseline sees the thing before step a starts.
        const seen = await seeAbsenceBaselines(created.goalRunId, observeClient);
        // RS2: no other check holds before it.
        const looked = await takeCheckBaselines(pool, created.goalRunId);
        if (seen > 0 || looked.length > 0) await advance(created.goalRunId, requester);
        await completeStep((await stepsOf(created.goalRunId)).a?.id as string, requester);
        const entered = await advance(created.goalRunId, requester);
        return { goalRunId: created.goalRunId, created, entered };
      }

      const acceptanceOf = async (goalRunId: string) =>
        (await admin((client) => readGoalAcceptance(client, workspaceId, goalRunId))) ?? undefined;
      const rowsOf = (goalRunId: string) =>
        admin((client) => listAcceptanceChecks(client, workspaceId, goalRunId));
      const dueOf = async (goalRunId: string): Promise<readonly DueAcceptanceCheck[]> =>
        (await listDueAcceptanceChecks(pool, 1000)).filter((due) => due.goalRunId === goalRunId);
      const checkDeps = (options: Parameters<typeof runAcceptanceCheck>[0]['options'] = {}) => ({
        pool,
        gatekeeperClient: observeClient,
        options,
      });
      /** Runs the attempt of `key` now (its backoff skipped). */
      async function observeNow(
        goalRunId: string,
        key = 'up',
        options: Parameters<typeof runAcceptanceCheck>[0]['options'] = {},
      ) {
        await raw(
          `update goal_acceptance_checks set next_attempt_at = now()
            where workspace_id = $1 and goal_run_id = $2 and check_key = $3 and status = 'pending'`,
          [workspaceId, goalRunId, key],
        );
        const due = (await dueOf(goalRunId)).find((candidate) => candidate.checkKey === key);
        if (!due) throw new Error(`the check ${key} of ${goalRunId} is not due`);
        return runAcceptanceCheck(checkDeps(options), due);
      }
      const evidenceOf = async (goalRunId: string, key = 'up') =>
        (
          await admin((client) =>
            client.query<{ id: string; content: Record<string, unknown> }>(
              `select id, content from observations
                where workspace_id = $1 and content ->> 'purpose' = 'acceptance_check'
                  and content ->> 'goalRunId' = $2 and content ->> 'checkKey' = $3
                order by created_at, id`,
              [workspaceId, goalRunId, key],
            ),
          )
        ).rows;
      const decisionOf = async (id: string | null) =>
        (
          await raw<{ decided_by: string; status: string; rationale: Record<string, unknown> }>(
            'select decided_by, status, rationale from decisions where workspace_id = $1 and id = $2',
            [workspaceId, id],
          )
        )[0];
      const confirmAs = (goalRunId: string, principal: string, note?: string) =>
        asRequester(principal, (client) =>
          confirmGoalAcceptance(client, workspaceId, {
            goalRunId,
            actor: by(principal),
            ...(note ? { note } : {}),
          }),
        );
      const endAs = (
        goalRunId: string,
        principal: string,
        outcome: 'achieved' | 'not_achieved',
        note?: string,
        role: 'member' | 'owner' = 'member',
      ) =>
        asRequester(principal, (client) =>
          endGoalRun(client, workspaceId, {
            goalRunId,
            actor: by(principal, role),
            outcome,
            ...(note ? { note } : {}),
          }),
        );
      const pauseDetail = async (goalRunId: string) =>
        (await goalAudit(goalRunId)).filter((row) => row.action === 'goal_run.pause').at(-1)
          ?.payload.detail;
      const RUNNING = async () => ({ data: { name: 'web', state: 'running' } });

      it('achieved by check: the platform observes every check, they pass, and the run completes with nobody asked', async () => {
        const requester = await newPrincipal();
        const { goalRunId, created, entered } = await verifyingGoal(requester, [observe()]);
        // RS2: its one step cannot act, so nothing it does would make the check hold.
        expect(created.hints).toMatchObject([
          { code: 'acceptance_change_without_execution', checkKeys: ['up'] },
        ]);
        expect(entered).toMatchObject({ status: 'verifying', nextTickAt: null });
        expect(await acceptanceOf(goalRunId)).toMatchObject({
          status: 'verifying',
          rounds: [
            {
              round: 1,
              planRevision: 1,
              checks: [
                {
                  checkKey: 'up',
                  kind: 'observe_predicate',
                  status: 'pending',
                  check: observe().check,
                  attempts: 0,
                  nextAttemptAt: expect.any(Date),
                  overridden: false,
                },
              ],
            },
          ],
          outcome: null,
        });
        expect(
          (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.acceptance_round')
            ?.payload,
        ).toMatchObject({ round: 1, checks: [{ key: 'up', kind: 'observe_predicate' }] });
        // Verifying keeps no wall clock: another advance changes nothing.
        expect(await advance(goalRunId, requester)).toMatchObject({
          status: 'verifying',
          nextTickAt: null,
        });

        observeClient.answer = RUNNING;
        const calls = observeClient.calls.length;
        expect(await observeNow(goalRunId)).toBe('passed');
        expect(observeClient.calls.slice(calls)).toEqual([
          {
            target: expect.objectContaining({
              credential: expect.objectContaining({ kind: 'connection' }),
            }),
            input: {
              operation: 'svc.status',
              params: { name: 'web' },
              onBehalfOf: requester,
              operationDigest: expect.any(String),
            },
          },
        ]);
        const [evidence] = await evidenceOf(goalRunId);
        expect(evidence?.content).toMatchObject({
          purpose: 'acceptance_check',
          goalRunId,
          round: 1,
          checkKey: 'up',
          outcome: 'satisfied',
          result: { name: 'web', state: 'running' },
        });
        expect((await rowsOf(goalRunId))[0]).toMatchObject({
          status: 'passed',
          attempts: 1,
          observationId: evidence?.id,
          leaseUntil: null,
        });
        expect(await isDue(goalRunId)).toBe(true);

        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'completed' });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'completed',
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
          outcomeDecisionId: null,
        });
        expect((await acceptanceOf(goalRunId))?.outcome).toEqual({
          outcome: 'achieved',
          basis: 'verified_by_check',
          decisionId: null,
          overriddenChecks: [],
        });
        expect(
          (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.complete')?.payload,
        ).toMatchObject({
          by: 'advancer',
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
          round: 1,
          checks: ['up'],
        });
      });

      it('a plan with no check the platform makes says so; its round asks the requester alone, and only their confirmation achieves the goal — on their word', async () => {
        const requester = await newPrincipal();
        const someoneElse = await newPrincipal();
        const { goalRunId, created } = await verifyingGoal(requester);
        expect(created.hints).toEqual([
          { code: 'requester_confirm_only', message: expect.any(String) },
        ]);
        const revision = await admin((client) =>
          getPlanRevision(client, workspaceId, goalRunId, 1),
        );
        expect(revision?.validation).toMatchObject({
          hints: [{ code: 'requester_confirm_only' }],
        });
        expect((await acceptanceOf(goalRunId))?.rounds).toMatchObject([
          {
            round: 1,
            checks: [
              {
                checkKey: 'requester_confirm',
                kind: 'requester_confirm',
                status: 'pending',
                prompt: STATEMENT,
                nextAttemptAt: null,
              },
            ],
          },
        ]);
        expect(await dueOf(goalRunId)).toEqual([]);
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'verifying' });

        for (const [principal, role] of [
          [someoneElse, 'member'],
          [ownerId, 'owner'],
        ] as const) {
          await expect(
            asRequester(principal, (client) =>
              confirmGoalAcceptance(client, workspaceId, { goalRunId, actor: by(principal, role) }),
            ),
          ).rejects.toThrow(/only the requester gives a goal run its outcome/);
        }
        await expect(endAs(goalRunId, requester, 'achieved')).rejects.toThrow(
          /is verifying; confirm its acceptance check/,
        );
        const confirmed = await confirmAs(goalRunId, requester, 'checked the folder myself');
        expect(confirmed).toMatchObject({ status: 'verifying', changed: true });
        expect(await confirmAs(goalRunId, requester)).toEqual({
          status: 'verifying',
          changed: false,
          decisionId: confirmed.decisionId,
        });
        expect(await isDue(goalRunId)).toBe(true);
        expect(await decisionOf(confirmed.decisionId)).toEqual({
          decided_by: requester,
          status: 'approved',
          rationale: {
            decision: 'goal_outcome',
            goalRunId,
            outcome: 'achieved',
            round: 1,
            checkKey: 'requester_confirm',
            note: 'checked the folder myself',
          },
        });
        // Legacy 421: about the run — read by its owner (human channel) and its requester.
        const [subject] = await raw<{ goal_run_id: string | null }>(
          'select goal_run_id from decisions where workspace_id = $1 and id = $2',
          [workspaceId, confirmed.decisionId],
        );
        expect(subject?.goal_run_id).toBe(goalRunId);

        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'completed',
          outcome: 'achieved',
          outcomeBasis: 'requester',
          outcomeDecisionId: confirmed.decisionId,
        });
        expect((await acceptanceOf(goalRunId))?.outcome).toEqual({
          outcome: 'achieved',
          basis: 'requester',
          decisionId: confirmed.decisionId,
          overriddenChecks: [],
        });
        // Legacy 682: a retry landing after the advance completed the run on this confirmation is
        // the same decision, as it was while verifying.
        expect(await confirmAs(goalRunId, requester)).toEqual({
          status: 'completed',
          changed: false,
          decisionId: confirmed.decisionId,
        });
      });

      /** Legacy 1065: the run's `goal_run.ask_confirmation` rows and its `GoalRunUpdated` events
       *  with that change. */
      const asksOf = async (goalRunId: string) => ({
        audit: (await goalAudit(goalRunId))
          .filter((row) => row.action === 'goal_run.ask_confirmation')
          .map((row) => row.payload),
        events: (
          await raw<{ payload: Record<string, unknown> }>(
            `select payload from outbox
              where workspace_id = $1 and event_type = 'GoalRunUpdated'
                and payload ->> 'goalRunId' = $2 and payload ->> 'change' = 'ask_confirmation'
              order by id`,
            [workspaceId, goalRunId],
          )
        ).map((row) => row.payload),
      });
      /** Legacy 1065: whether a read of the run says it waits for its requester's word alone. */
      const awaitingOf = async (goalRunId: string) => {
        const goal = await goalOf(goalRunId);
        const [summary] = await admin((client) => summarizeGoalRuns(client, workspaceId, [goal]));
        return summary?.awaitingConfirmation;
      };

      it('legacy 1065: a round that waits for the requester alone tells them once, on entering — not on each advance after — and a read says it waits for them', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester);
        const ask = {
          resultingStatus: 'verifying',
          by: 'advancer',
          round: 1,
          checkKey: 'requester_confirm',
        };
        const event = {
          type: 'GoalRunUpdated',
          workspaceId,
          goalRunId,
          status: 'verifying',
          change: 'ask_confirmation',
        };
        expect(await asksOf(goalRunId)).toEqual({ audit: [ask], events: [event] });
        expect(await awaitingOf(goalRunId)).toBe(true);
        for (let i = 0; i < 2; i += 1) {
          expect(await advance(goalRunId, requester)).toMatchObject({ status: 'verifying' });
        }
        expect(await asksOf(goalRunId)).toEqual({ audit: [ask], events: [event] });
        // Not a status change: the run stays as it was.
        expect((await goalOf(goalRunId)).status).toBe('verifying');

        await confirmAs(goalRunId, requester);
        expect(await awaitingOf(goalRunId)).toBe(false);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({ status: 'completed' });
        expect(await awaitingOf(goalRunId)).toBe(false);
        expect((await asksOf(goalRunId)).events).toHaveLength(1);
      });

      it('legacy 1065: with a check the platform makes, the requester is asked only once it passed — not while it is pending, nor when it settled unmet', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester, [observe(), CONFIRM]);
        expect(await asksOf(goalRunId)).toEqual({ audit: [], events: [] });
        expect(await awaitingOf(goalRunId)).toBe(false);
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'verifying' });
        expect((await asksOf(goalRunId)).events).toEqual([]);

        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId)).toBe('passed');
        expect(await awaitingOf(goalRunId)).toBe(true);
        await advance(goalRunId, requester);
        await advance(goalRunId, requester);
        expect((await asksOf(goalRunId)).audit).toEqual([
          { resultingStatus: 'verifying', by: 'advancer', round: 1, checkKey: 'report' },
        ]);

        const unmet = await verifyingGoal(requester, [observe(), CONFIRM]);
        observeClient.answer = async () => ({ data: { name: 'web', state: 'exited' } });
        expect(await observeNow(unmet.goalRunId, 'up', { maxAttempts: 1 })).toBe('failed');
        await advance(unmet.goalRunId, requester);
        expect((await goalOf(unmet.goalRunId)).status).toBe('paused');
        expect(await asksOf(unmet.goalRunId)).toEqual({ audit: [], events: [] });
        expect(await awaitingOf(unmet.goalRunId)).toBe(false);
      });

      it('legacy 1065: each stay in verifying asks once — paused and resumed, its new round asks again; a paused run is not waiting for the requester', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester);
        await asRequester(requester, (client) =>
          pauseGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        expect(await awaitingOf(goalRunId)).toBe(false);
        await asRequester(requester, (client) =>
          resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'verifying' });
        await advance(goalRunId, requester);
        expect((await asksOf(goalRunId)).audit.map((row) => row.round)).toEqual([1, 2]);
        expect(await awaitingOf(goalRunId)).toBe(true);
      });

      it('legacy 1065 (review #501 on #1749): a round opened before the run’s current stay in verifying is not that stay’s — the read does not count it, as confirm_goal_acceptance refuses it', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester);
        expect(await awaitingOf(goalRunId)).toBe(true);
        // The advance that enters verifying opens the round in the same transaction, so no run
        // reaches this by itself: the round is moved back to before the stay began.
        await raw(
          `update goal_acceptance_checks set created_at = created_at - interval '1 minute'
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        expect(await awaitingOf(goalRunId)).toBe(false);
        await expect(confirmAs(goalRunId, requester)).rejects.toThrow(
          /the current round asks no confirmation/,
        );
      });

      it('legacy 682: a confirmation the run no longer ended on is not given again — the requester paused it and declared the outcome', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester);
        const confirmed = await confirmAs(goalRunId, requester);
        expect(confirmed.changed).toBe(true);
        await asRequester(requester, (client) =>
          pauseGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        const ended = await endAs(goalRunId, requester, 'achieved', 'I checked it again');
        expect(ended.decisionId).not.toBe(confirmed.decisionId);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'completed',
          outcome: 'achieved',
          outcomeBasis: 'requester',
          outcomeDecisionId: ended.decisionId,
        });
        await expect(confirmAs(goalRunId, requester)).rejects.toThrow(
          /is completed; a confirmation is given while it is verifying/,
        );
      });

      it('legacy 682 (review #493 on #1218): a run confirmed in round 1, paused before the advance and resumed, ends on round 2’s confirmation — the retry names that one, not round 1’s', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester);
        const first = await confirmAs(goalRunId, requester);
        expect(first.changed).toBe(true);
        await asRequester(requester, (client) =>
          pauseGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        await asRequester(requester, (client) =>
          resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'verifying' });
        expect(
          (await rowsOf(goalRunId)).map((row) => [row.round, row.checkKey, row.status]),
        ).toEqual([
          [1, 'requester_confirm', 'passed'],
          [2, 'requester_confirm', 'pending'],
        ]);
        const second = await confirmAs(goalRunId, requester);
        expect(second.decisionId).not.toBe(first.decisionId);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'completed',
          outcomeBasis: 'requester',
          outcomeDecisionId: second.decisionId,
        });
        expect(await confirmAs(goalRunId, requester)).toEqual({
          status: 'completed',
          changed: false,
          decisionId: second.decisionId,
        });
      });

      it('I-G5: what the step’s Worker or the entry agent reports gives the goal no outcome — the Task’s agent_reported achieved neither passes a check nor completes the run', async () => {
        const requester = await newPrincipal();
        for (const acceptance of [[observe()], undefined]) {
          const { goalRunId } = await verifyingGoal(requester, acceptance);
          const task = await latestAttempt((await stepsOf(goalRunId)).a?.id as string);
          expect(
            await asRequester(requester, (client) =>
              reportTaskOutcome(client, workspaceId, requester, task.id, 'achieved'),
            ),
          ).toMatchObject({ outcome: 'achieved', basis: 'agent_reported' });
          expect(await advance(goalRunId, requester)).toMatchObject({ status: 'verifying' });
          expect(await goalOf(goalRunId)).toMatchObject({ outcome: null, outcomeBasis: null });
          expect((await rowsOf(goalRunId)).map((row) => row.status)).toEqual(['pending']);
        }
      });

      it('observations first, then the requester: the confirmation waits for every observation to pass, and the run is achieved by check', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester, [observe(), CONFIRM]);
        await expect(confirmAs(goalRunId, requester)).rejects.toThrow(
          /the platform's checks have not all passed yet \(up: pending\); the requester confirms after them/,
        );
        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId)).toBe('passed');
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'verifying' });
        expect(
          (await goalAudit(goalRunId))
            .map((row) => row.action)
            .filter((a) => a === 'goal_run.pause'),
        ).toEqual([]);

        const confirmed = await confirmAs(goalRunId, requester);
        expect(confirmed.changed).toBe(true);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'completed',
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
          outcomeDecisionId: null,
        });
        expect((await acceptanceOf(goalRunId))?.rounds[0]?.checks).toMatchObject([
          { checkKey: 'report', status: 'passed', decisionId: confirmed.decisionId },
          { checkKey: 'up', status: 'passed' },
        ]);
        // Legacy 682: achieved by check, which recorded no Decision — the retry still names the
        // requester's confirmation, by its key too; a key the round never asked is refused.
        for (const checkKey of [undefined, 'report']) {
          expect(
            await asRequester(requester, (client) =>
              confirmGoalAcceptance(client, workspaceId, {
                goalRunId,
                actor: by(requester),
                ...(checkKey ? { checkKey } : {}),
              }),
            ),
          ).toEqual({ status: 'completed', changed: false, decisionId: confirmed.decisionId });
        }
        await expect(
          asRequester(requester, (client) =>
            confirmGoalAcceptance(client, workspaceId, {
              goalRunId,
              actor: by(requester),
              checkKey: 'up',
            }),
          ),
        ).rejects.toThrow(/is completed; a confirmation is given while it is verifying/);
      });

      it('S6: an observation that never satisfies its predicate is tried again with backoff, each one recorded; at the last the run pauses needs_decision with the evidence, never achieved — and the requester ends it as not achieved', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester, [observe(), CONFIRM]);
        observeClient.answer = async () => ({ data: { name: 'web', state: 'exited' } });
        const options = { maxAttempts: 2, backoffMs: () => 60_000 };
        expect(await observeNow(goalRunId, 'up', options)).toBe('retry');
        const [first] = await evidenceOf(goalRunId);
        expect((await rowsOf(goalRunId)).find((row) => row.checkKey === 'up')).toMatchObject({
          status: 'pending',
          attempts: 1,
          leaseUntil: null,
          lastError: 'predicate_unsatisfied',
          observationId: first?.id,
        });
        expect(await dueOf(goalRunId)).toEqual([]);
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'verifying' });

        expect(await observeNow(goalRunId, 'up', options)).toBe('failed');
        const evidence = await evidenceOf(goalRunId);
        expect(evidence).toHaveLength(2);
        expect(evidence.map((row) => row.content.outcome)).toEqual(['unsatisfied', 'unsatisfied']);
        expect((await rowsOf(goalRunId)).find((row) => row.checkKey === 'up')).toMatchObject({
          status: 'failed',
          attempts: 2,
          observationId: evidence[1]?.id,
          lastError: 'predicate_unsatisfied',
        });
        await expect(confirmAs(goalRunId, requester)).rejects.toThrow(
          /have not all passed yet \(up: failed\)/,
        );

        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
          outcome: null,
        });
        expect(await pauseDetail(goalRunId)).toBe(
          'round 1: acceptance check up: its observation did not satisfy the predicate; end the goal as not achieved (or as achieved, on your word), revise the plan, resume to verify again, or cancel',
        );
        // The confirmation the round still asked is superseded with it.
        expect((await acceptanceOf(goalRunId))?.rounds[0]?.checks).toMatchObject([
          { checkKey: 'report', status: 'superseded' },
          { checkKey: 'up', status: 'failed', observationId: evidence[1]?.id },
        ]);

        const ended = await endAs(
          goalRunId,
          requester,
          'not_achieved',
          'the service never came back',
        );
        expect(ended).toMatchObject({
          status: 'completed',
          changed: true,
          overriddenChecks: [],
          skippedStepRunIds: [],
        });
        expect(await endAs(goalRunId, requester, 'not_achieved')).toMatchObject({
          changed: false,
          decisionId: ended.decisionId,
        });
        expect(await decisionOf(ended.decisionId)).toMatchObject({
          decided_by: requester,
          rationale: {
            decision: 'goal_outcome',
            goalRunId,
            outcome: 'not_achieved',
            from: 'paused',
            pauseReason: 'needs_decision',
            note: 'the service never came back',
          },
        });
        expect((await acceptanceOf(goalRunId))?.outcome).toEqual({
          outcome: 'not_achieved',
          basis: 'requester',
          decisionId: ended.decisionId,
          overriddenChecks: [],
        });
      });

      it('the requester may declare it achieved over checks that did not pass — never silently: the decision, the audit and the read model name each overridden check with its evidence', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester, [
          observe('up'),
          observe('disk', 'free', 'plenty'),
          observe('health', 'health', 'ok'),
        ]);
        observeClient.answer = async () => ({
          data: { name: 'web', state: 'running', free: 'low' },
        });
        const once = { maxAttempts: 1 };
        expect(await observeNow(goalRunId, 'up', once)).toBe('passed');
        expect(await observeNow(goalRunId, 'disk', once)).toBe('failed');
        observeClient.answer = async () => {
          throw new GatekeeperClientError('could not connect', {
            code: 'gate_unreachable',
            status: 0,
          });
        };
        expect(await observeNow(goalRunId, 'health', once)).toBe('unavailable');
        await advance(goalRunId, requester);
        expect(await pauseDetail(goalRunId)).toBe(
          'round 1: acceptance check disk: its observation did not satisfy the predicate; acceptance check health: unavailable (gate_unreachable); end the goal as not achieved (or as achieved, on your word), revise the plan, resume to verify again, or cancel',
        );

        await expect(endAs(goalRunId, ownerId, 'achieved', undefined, 'owner')).rejects.toThrow(
          /only the requester gives a goal run its outcome/,
        );
        const [diskEvidence] = await evidenceOf(goalRunId, 'disk');
        const overriddenChecks = [
          {
            checkKey: 'disk',
            kind: 'observe_predicate',
            round: 1,
            status: 'failed',
            observationId: diskEvidence?.id,
            factId: null,
            lastError: 'predicate_unsatisfied',
          },
          {
            checkKey: 'health',
            kind: 'observe_predicate',
            round: 1,
            status: 'unavailable',
            observationId: null,
            factId: null,
            lastError: 'gate_unreachable',
          },
        ];
        const ended = await endAs(goalRunId, requester, 'achieved', 'disk is fine, I checked');
        expect(ended).toMatchObject({ status: 'completed', overriddenChecks });
        expect(await goalOf(goalRunId)).toMatchObject({
          outcome: 'achieved',
          outcomeBasis: 'requester',
          outcomeDecisionId: ended.decisionId,
        });
        expect((await decisionOf(ended.decisionId))?.rationale).toMatchObject({
          outcome: 'achieved',
          from: 'paused',
          overriddenChecks,
        });
        expect(
          (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.complete')?.payload,
        ).toMatchObject({
          by: 'person',
          outcome: 'achieved',
          outcomeBasis: 'requester',
          outcomeDecisionId: ended.decisionId,
          pauseReason: 'needs_decision',
          overriddenChecks,
        });
        const view = await acceptanceOf(goalRunId);
        expect(view?.outcome).toEqual({
          outcome: 'achieved',
          basis: 'requester',
          decisionId: ended.decisionId,
          overriddenChecks,
        });
        expect(
          view?.rounds[0]?.checks.map((check) => [check.checkKey, check.status, check.overridden]),
        ).toEqual([
          ['disk', 'failed', true],
          ['health', 'unavailable', true],
          ['up', 'passed', false],
        ]);
      });

      it('a pause, an owner’s hold or a cancel ends the round: nothing is observed while the run is not verifying, an attempt under way writes nothing, and a resume verifies in a new round', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester, [observe()]);

        // The run is paused while the gate answers: the attempt writes nothing.
        observeClient.answer = async () => {
          await asRequester(requester, (client) =>
            pauseGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
          );
          return { data: { state: 'running' } };
        };
        expect(await observeNow(goalRunId)).toBe('skipped');
        expect(await evidenceOf(goalRunId)).toEqual([]);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'requested',
        });
        expect(await rowsOf(goalRunId)).toMatchObject([
          { round: 1, status: 'superseded', attempts: 1, observationId: null },
        ]);
        expect(
          (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.pause')?.payload,
        ).toMatchObject({ supersededAcceptanceChecks: 1 });
        expect(await dueOf(goalRunId)).toEqual([]);
        await advance(goalRunId, requester);
        expect(await rowsOf(goalRunId)).toHaveLength(1);

        // An owner's hold: the requester resumes only after it is lifted.
        await asRequester(ownerId, (client) =>
          pauseGoalRun(client, workspaceId, { goalRunId, actor: by(ownerId, 'owner') }),
        );
        await expect(
          asRequester(requester, (client) =>
            resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
          ),
        ).rejects.toThrow(/a workspace owner holds it/);
        await advance(goalRunId, requester);
        expect(await rowsOf(goalRunId)).toHaveLength(1);
        await asRequester(ownerId, (client) =>
          releaseGoalRunHold(client, workspaceId, { goalRunId, actor: by(ownerId, 'owner') }),
        );
        await asRequester(requester, (client) =>
          resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'verifying' });
        expect(
          (await rowsOf(goalRunId)).map((row) => [row.round, row.checkKey, row.status]),
        ).toEqual([
          [1, 'up', 'superseded'],
          [2, 'up', 'pending'],
        ]);

        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId)).toBe('passed');
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'completed',
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
        });

        // A cancel supersedes the round too; a cancelled run has no outcome.
        const other = await newPrincipal();
        const cancelled = await verifyingGoal(other, [observe()]);
        await asRequester(other, (client) =>
          cancelGoalRun(client, workspaceId, {
            goalRunId: cancelled.goalRunId,
            actor: by(other),
          }),
        );
        await advance(cancelled.goalRunId, other);
        expect(await goalOf(cancelled.goalRunId)).toMatchObject({
          status: 'cancelled',
          outcome: null,
        });
        expect(await rowsOf(cancelled.goalRunId)).toMatchObject([{ status: 'superseded' }]);
        expect(await acceptanceOf(cancelled.goalRunId)).toMatchObject({ outcome: null });
        await expect(endAs(cancelled.goalRunId, other, 'not_achieved')).rejects.toThrow(
          /is cancelled; a paused or verifying run is ended with an outcome/,
        );
      });

      it('ending a run with an outcome: only the requester, only once nothing of it may still run; steps not started are skipped; an achieved without any round names every check as not run', async () => {
        const requester = await newPrincipal();
        const created = await proposeWith(
          requester,
          [observe()],
          [{ key: 'a' }, { key: 'b', dependsOn: ['a'] }],
        );
        const goalRunId = created.goalRunId;
        await advance(goalRunId, requester);
        await takeCheckBaselines(pool, goalRunId);
        await advance(goalRunId, requester);
        await expect(endAs(goalRunId, requester, 'not_achieved')).rejects.toThrow(
          /is running; a paused or verifying run is ended with an outcome/,
        );
        await asRequester(requester, (client) =>
          pauseGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        await expect(endAs(goalRunId, requester, 'achieved')).rejects.toThrow(
          /step a is running; wait for it, or cancel the run/,
        );
        await completeStep((await stepsOf(goalRunId)).a?.id as string, requester);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a?.status).toBe('succeeded');
        // Each request is looked at on its own: one whose outcome is unknown — it may have run,
        // and the run may end over it — never hides one that still awaits its decision or runs
        // (review #493 on GO4a: the step's combined effect ranks `reconcile` above `approval`).
        const a = (await stepsOf(goalRunId)).a?.id as string;
        await seedAction(a, null, 'failed', 'outcome_unknown');
        for (const status of ['pending_approval', 'auto_approved', 'executing']) {
          const inFlight = await seedAction(a, null, status);
          await expect(endAs(goalRunId, requester, 'not_achieved')).rejects.toThrow(
            /an action of step a still awaits a decision or runs; wait for it, or cancel the run/,
          );
          await setActionStatus(inFlight, 'executed');
        }
        await expect(
          endAs(goalRunId, requester, 'achieved', 'x'.repeat(GOAL_OUTCOME_NOTE_MAX + 1)),
        ).rejects.toThrow(/a note is at most/);

        const ended = await endAs(goalRunId, requester, 'achieved');
        const b = (await stepsOf(goalRunId)).b;
        expect(ended).toMatchObject({
          status: 'completed',
          skippedStepRunIds: [b?.id],
          overriddenChecks: [
            {
              checkKey: 'up',
              kind: 'observe_predicate',
              round: null,
              status: 'not_run',
              observationId: null,
              lastError: null,
            },
          ],
        });
        expect(b?.status).toBe('skipped');
        expect(await acceptanceOf(goalRunId)).toMatchObject({
          rounds: [],
          outcome: {
            basis: 'requester',
            overriddenChecks: [{ checkKey: 'up', status: 'not_run' }],
          },
        });
      });

      it('the reconcile scan opens a round a run never got and wakes one whose wake was lost; a leftover pending row of a run that left verifying is superseded without a call', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester, [observe()]);
        // While its observation is pending, nothing to wake.
        await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
          workspaceId,
          goalRunId,
        ]);
        await markReconcileDue(pool);
        expect(await isDue(goalRunId)).toBe(false);
        // Settled, but the wake was lost.
        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId)).toBe('passed');
        await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
          workspaceId,
          goalRunId,
        ]);
        await markReconcileDue(pool);
        expect(await isDue(goalRunId)).toBe(true);
        await advance(goalRunId, requester);
        expect((await goalOf(goalRunId)).status).toBe('completed');

        // A run that entered verifying under a release without verification has no round.
        const other = await newPrincipal();
        const bare = await verifyingGoal(other, [observe()]);
        await raw(
          'delete from goal_acceptance_checks where workspace_id = $1 and goal_run_id = $2',
          [workspaceId, bare.goalRunId],
        );
        await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
          workspaceId,
          bare.goalRunId,
        ]);
        await markReconcileDue(pool);
        expect(await isDue(bare.goalRunId)).toBe(true);
        await advance(bare.goalRunId, other);
        expect(await rowsOf(bare.goalRunId)).toMatchObject([
          { round: 1, checkKey: 'up', status: 'pending' },
        ]);

        // A pending row a release left behind when it moved the run out of verifying.
        await raw(
          "update goal_runs set status = 'paused', pause_reason = 'requested' where workspace_id = $1 and id = $2",
          [workspaceId, bare.goalRunId],
        );
        const [leftover] = await dueOf(bare.goalRunId);
        expect(leftover).toMatchObject({ checkKey: 'up', closedBy: 'goal_left_verifying' });
        const calls = observeClient.calls.length;
        expect(await runAcceptanceCheck(checkDeps(), leftover as DueAcceptanceCheck)).toBe(
          'superseded',
        );
        expect(observeClient.calls).toHaveLength(calls);
        expect(await rowsOf(bare.goalRunId)).toMatchObject([{ status: 'superseded' }]);
      });

      it('a check the requester may no longer make is unavailable at once; the tick runs every due observation', async () => {
        const demoted = await newPrincipal();
        const refused = await verifyingGoal(demoted, [observe()]);
        await raw("update principals set role = 'auditor' where workspace_id = $1 and id = $2", [
          workspaceId,
          demoted,
        ]);
        const calls = observeClient.calls.length;
        expect(await observeNow(refused.goalRunId)).toBe('unavailable');
        expect(observeClient.calls).toHaveLength(calls);
        expect(await rowsOf(refused.goalRunId)).toMatchObject([
          { status: 'unavailable', lastError: 'requester_may_not_observe', observationId: null },
        ]);

        const requester = await newPrincipal();
        const first = await verifyingGoal(requester, [observe()]);
        const second = await verifyingGoal(requester, [observe()]);
        observeClient.answer = RUNNING;
        const errors: unknown[] = [];
        expect(
          await runAcceptanceCheckTick(checkDeps(), {
            limit: 1000,
            onError: (err) => errors.push(err),
          }),
        ).toBeGreaterThanOrEqual(2);
        expect(errors).toEqual([]);
        expect((await rowsOf(first.goalRunId))[0]?.status).toBe('passed');
        expect((await rowsOf(second.goalRunId))[0]?.status).toBe('passed');
      });

      it('S11 「门确认不存在」 A: an absence the gate states as the published definition declares is kept as evidence and meets no check; one it does not declare is refused; a result never says absent', async () => {
        const lookup = (key = 'up') => ({
          ...observe(key),
          check: { ...observe().check, operation: LOOKUP.name },
        });
        const options = { maxAttempts: 2 };

        // Declared: kept as such, judged on nothing, so the check is not met and tries again.
        const declared = await verifyingGoal(await newPrincipal(), [lookup()]);
        observeClient.answer = async () => ({
          data: null,
          observedFacts: [],
          absent: { status: 404 },
        });
        expect(await observeNow(declared.goalRunId, 'up', options)).toBe('retry');
        const [absentEvidence] = await evidenceOf(declared.goalRunId);
        expect(absentEvidence?.content).toMatchObject({
          purpose: 'acceptance_check',
          operation: LOOKUP.name,
          outcome: 'unsatisfied',
          absent: { status: 404 },
          result: null,
        });
        expect((await rowsOf(declared.goalRunId))[0]).toMatchObject({
          status: 'pending',
          attempts: 1,
          observationId: absentEvidence?.id,
          lastError: 'predicate_unsatisfied',
        });

        // Not declared — a 410 where the definition names 404, or any absence from an Operation
        // that declares none: the answer is refused, nothing is kept as evidence.
        for (const [operation, absent] of [
          [LOOKUP.name, { status: 410 }],
          [STATUS.name, { status: 404 }],
        ] as const) {
          const undeclared = await verifyingGoal(await newPrincipal(), [
            { ...lookup(), check: { ...lookup().check, operation } },
          ]);
          observeClient.answer = async () => ({ data: null, absent });
          expect(await observeNow(undeclared.goalRunId, 'up', options)).toBe('unavailable');
          expect(await evidenceOf(undeclared.goalRunId)).toEqual([]);
          expect((await rowsOf(undeclared.goalRunId))[0]).toMatchObject({
            status: 'unavailable',
            lastError: 'invalid_response',
          });
        }

        // A result that says it is absent is a result: the check reads it like any other.
        const forged = await verifyingGoal(await newPrincipal(), [lookup()]);
        observeClient.answer = async () => ({
          data: { name: 'web', state: 'running', absent: { status: 404 } },
        });
        expect(await observeNow(forged.goalRunId, 'up', options)).toBe('passed');
        const [forgedEvidence] = await evidenceOf(forged.goalRunId);
        expect(forgedEvidence?.content).not.toHaveProperty('absent');
        expect(forgedEvidence?.content).toMatchObject({
          outcome: 'satisfied',
          result: { name: 'web', state: 'running', absent: { status: 404 } },
        });
      });

      /** S11 「门确认不存在」 B: a check met only by the gate saying the thing looked up is gone. */
      const absence = (key = 'gone', operation = LOOKUP.name) => ({
        kind: 'observe_absent' as const,
        key,
        check: { gatekeeperId: gate, operation, params: { name: 'web' } },
      });
      const NOT_THERE = async () => ({ data: null, observedFacts: [], absent: { status: 404 } });

      it('S11 「门确认不存在」 B: an absence check passes only on the gate confirming the thing is not there, recorded with who confirmed the version’s answers; while it is still there the check is tried again, then the run pauses with that evidence', async () => {
        const requester = await newPrincipal();
        const { goalRunId, created, entered } = await verifyingGoal(requester, [absence()]);
        expect(created.hints).toEqual([]);
        expect(entered).toMatchObject({ status: 'verifying', nextTickAt: null });
        expect((await acceptanceOf(goalRunId))?.rounds).toMatchObject([
          {
            round: 1,
            checks: [
              {
                checkKey: 'gone',
                kind: 'observe_absent',
                status: 'pending',
                check: absence().check,
              },
            ],
          },
        ]);
        const options = { maxAttempts: 2, backoffMs: () => 60_000 };

        // Still there: the gate answered with it. Seen, and not met — tried again.
        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId, 'gone', options)).toBe('retry');
        const [present] = await evidenceOf(goalRunId, 'gone');
        expect(present?.content).toMatchObject({
          purpose: 'acceptance_check',
          operation: LOOKUP.name,
          outcome: 'unsatisfied',
          result: { name: 'web', state: 'running' },
        });
        expect(present?.content).not.toHaveProperty('expect');
        expect(present?.content).not.toHaveProperty('absent');
        expect((await rowsOf(goalRunId))[0]).toMatchObject({
          kind: 'observe_absent',
          status: 'pending',
          attempts: 1,
          observationId: present?.id,
          lastError: 'target_still_present',
        });

        // Gone: the gate says so, in an answer the published definition declares.
        observeClient.answer = NOT_THERE;
        const calls = observeClient.calls.length;
        expect(await observeNow(goalRunId, 'gone', options)).toBe('passed');
        expect(observeClient.calls.slice(calls)).toEqual([
          {
            target: expect.anything(),
            input: {
              operation: LOOKUP.name,
              params: { name: 'web' },
              onBehalfOf: requester,
              operationDigest: expect.any(String),
            },
          },
        ]);
        const gone = (await evidenceOf(goalRunId, 'gone'))[1];
        expect(gone?.content).toMatchObject({
          outcome: 'satisfied',
          absent: { status: 404 },
          absentAnswersReview: { reviewedBy: ownerId, reviewedAt: expect.any(String) },
          result: null,
        });
        expect(gone?.content).not.toHaveProperty('expect');
        expect((await rowsOf(goalRunId))[0]).toMatchObject({
          status: 'passed',
          attempts: 2,
          observationId: gone?.id,
        });
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'completed' });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'completed',
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
        });

        // Never gone: at the last attempt the check fails on the answer that showed it, and the
        // run pauses for a person — never achieved.
        const stays = await verifyingGoal(requester, [absence()]);
        observeClient.answer = RUNNING;
        expect(await observeNow(stays.goalRunId, 'gone', options)).toBe('retry');
        expect(await observeNow(stays.goalRunId, 'gone', options)).toBe('failed');
        const evidence = await evidenceOf(stays.goalRunId, 'gone');
        expect((await rowsOf(stays.goalRunId))[0]).toMatchObject({
          status: 'failed',
          attempts: 2,
          observationId: evidence[1]?.id,
          lastError: 'target_still_present',
        });
        await advance(stays.goalRunId, requester);
        expect(await goalOf(stays.goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
          outcome: null,
        });
        expect(await pauseDetail(stays.goalRunId)).toBe(
          'round 1: acceptance check gone: its observation found the thing still there (target_still_present): the gate answered with it, not that it does not exist; end the goal as not achieved (or as achieved, on your word), revise the plan, resume to verify again, or cancel',
        );
      });

      it('S11 「门确认不存在」 B: an absence check’s Operation declares which answers mean "not there", in a version a person confirmed when it was published — when the plan is checked, and again when the check is made', async () => {
        let problems: readonly string[] = [];
        try {
          await proposeWith(await newPrincipal(), [
            absence('b1', STATUS.name),
            absence('b2', LEGACY.name),
          ]);
        } catch (err) {
          expect(err).toBeInstanceOf(GoalPlanValidationError);
          problems = (err as GoalPlanValidationError).problems;
        }
        expect(problems).toEqual([
          expect.stringMatching(
            /^acceptance\[0\] "b1": check: "svc\.status" declares no answer that means the thing looked up does not exist/,
          ),
          expect.stringMatching(
            /^acceptance\[1\] "b2": check: "svc\.legacy" was published without a person confirming that the gate's credentials can see what it looks up/,
          ),
        ]);

        // Both held when the plans were confirmed; what is published changes before the checks.
        const undeclared = await verifyingGoal(await newPrincipal(), [absence('gone', FIND.name)]);
        const unconfirmed = await verifyingGoal(await newPrincipal(), [absence('gone', FIND.name)]);
        const calls = observeClient.calls.length;
        const revise = (operation: Operation) =>
          admin(async (client) => {
            const activity = await startActivity(client, workspaceId, {
              kind: 'test.revise',
              principalId: ownerId,
            });
            await proposeOperation(client, workspaceId, {
              gatekeeperId: gate,
              operation,
              proposedBy: { id: ownerId, kind: 'human' },
              activityId: activity.id,
            });
          });

        // Republished without the declaration: nothing it answers could meet the check.
        await revise({ ...FIND, binding: STATUS.binding });
        await admin((client) =>
          publishOperation(client, workspaceId, {
            gatekeeperId: gate,
            name: FIND.name,
            actor: { principalId: ownerId, role: 'owner' },
          }),
        );
        expect(await observeNow(undeclared.goalRunId, 'gone')).toBe('unavailable');
        expect((await rowsOf(undeclared.goalRunId))[0]).toMatchObject({
          status: 'unavailable',
          lastError: 'absence_not_declared',
        });

        // Declared again, in a version nobody confirmed.
        await revise(FIND);
        await raw(
          `update objects set properties = properties || '{"status":"deprecated"}'::jsonb
            where workspace_id = $1 and object_type = 'Operation'
              and identity_key ->> 'gatekeeperId' = $2 and identity_key ->> 'name' = $3
              and properties ->> 'status' = 'published'`,
          [workspaceId, gate, FIND.name],
        );
        await publishUnconfirmed(FIND.name);
        expect(await observeNow(unconfirmed.goalRunId, 'gone')).toBe('unavailable');
        expect((await rowsOf(unconfirmed.goalRunId))[0]).toMatchObject({
          status: 'unavailable',
          lastError: 'absence_not_reviewed',
        });

        // Refused before the gate is called: nothing was asked, nothing kept as evidence.
        expect(observeClient.calls.slice(calls)).toEqual([]);
        expect(await evidenceOf(undeclared.goalRunId, 'gone')).toEqual([]);
        expect(await evidenceOf(unconfirmed.goalRunId, 'gone')).toEqual([]);
      });

      /** S11 「门确认不存在」 B-c: every take of the run's baselines. */
      const baselinesOf = (goalRunId: string) =>
        admin((client) => listAbsenceBaselines(client, workspaceId, goalRunId));
      /** Takes the run's due baselines now (their backoff skipped), the gate answering `answer`. */
      async function lookBefore(
        goalRunId: string,
        answer: FakeObserveClient['answer'],
        options: Parameters<typeof runAbsenceBaseline>[0]['options'] = {},
      ) {
        await raw(
          `update goal_absence_baselines set next_attempt_at = now()
            where workspace_id = $1 and goal_run_id = $2 and status = 'pending'`,
          [workspaceId, goalRunId],
        );
        observeClient.answer = answer;
        const outcomes: string[] = [];
        for (const due of await listDueAbsenceBaselines(pool, 1000)) {
          if (due.goalRunId !== goalRunId) continue;
          outcomes.push(await runAbsenceBaseline(checkDeps(options), due));
        }
        return outcomes;
      }
      const baselineEvidenceOf = async (goalRunId: string) =>
        (
          await admin((client) =>
            client.query<{ id: string; content: Record<string, unknown> }>(
              `select id, content from observations
                where workspace_id = $1 and content ->> 'purpose' = 'absence_baseline'
                  and content ->> 'goalRunId' = $2
                order by created_at, id`,
              [workspaceId, goalRunId],
            ),
          )
        ).rows;
      const baselineAudit = async (goalRunId: string) =>
        (await goalAudit(goalRunId))
          .filter((row) => row.action === 'goal_run.absence_baseline')
          .map((row) => row.payload);
      const attemptsOfA = async (goalRunId: string) =>
        attemptTasks((await stepsOf(goalRunId)).a?.id as string);
      const pauseAs = (goalRunId: string, principal: string) =>
        asRequester(principal, (client) =>
          pauseGoalRun(client, workspaceId, { goalRunId, actor: by(principal) }),
        );
      const resumeAs = (goalRunId: string, principal: string) =>
        asRequester(principal, (client) =>
          resumeGoalRun(client, workspaceId, { goalRunId, actor: by(principal) }),
        );

      it('S11 「门确认不存在」 B-c: before any step starts the platform looks for what an absence check will want gone; no step starts until it has seen it there, and only then can the check pass (I-AB1)', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await proposeWith(requester, [absence()]);
        await advance(goalRunId, requester);
        expect(await attemptsOfA(goalRunId)).toEqual([]);
        expect(await baselinesOf(goalRunId)).toMatchObject([
          {
            stepKey: null,
            checkKey: 'gone',
            take: 1,
            call: absence().check,
            status: 'pending',
            attempts: 0,
            observationId: null,
          },
        ]);
        expect((await acceptanceOf(goalRunId))?.absenceBaselines).toMatchObject([
          { stepKey: null, checkKey: 'gone', take: 1, status: 'pending', observationId: null },
        ]);

        // Advanced again before the look: nothing more is opened, and still no step starts.
        await advance(goalRunId, requester);
        expect(await baselinesOf(goalRunId)).toHaveLength(1);
        expect(await attemptsOfA(goalRunId)).toEqual([]);

        const calls = observeClient.calls.length;
        expect(await lookBefore(goalRunId, RUNNING)).toEqual(['seen_present']);
        expect(observeClient.calls.slice(calls)).toEqual([
          {
            target: expect.anything(),
            input: {
              operation: LOOKUP.name,
              params: { name: 'web' },
              onBehalfOf: requester,
              operationDigest: expect.any(String),
            },
          },
        ]);
        const [seen] = await baselineEvidenceOf(goalRunId);
        expect(seen?.content).toMatchObject({
          purpose: 'absence_baseline',
          goalRunId,
          checkKey: 'gone',
          take: 1,
          operation: LOOKUP.name,
          outcome: 'unsatisfied',
          result: { name: 'web', state: 'running' },
        });
        expect(seen?.content).not.toHaveProperty('absent');
        expect(seen?.content).not.toHaveProperty('stepKey');
        expect(await baselinesOf(goalRunId)).toMatchObject([
          { take: 1, status: 'seen_present', attempts: 1, observationId: seen?.id },
        ]);
        // The look sets the run due.
        expect((await goalOf(goalRunId)).nextTickAt).not.toBeNull();

        await advance(goalRunId, requester);
        expect(await attemptsOfA(goalRunId)).toHaveLength(1);
        await completeStep((await stepsOf(goalRunId)).a?.id as string, requester);
        await advance(goalRunId, requester);
        observeClient.answer = NOT_THERE;
        expect(await observeNow(goalRunId, 'gone')).toBe('passed');
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'completed' });
        expect((await acceptanceOf(goalRunId))?.absenceBaselines).toMatchObject([
          { checkKey: 'gone', take: 1, status: 'seen_present', observationId: seen?.id },
        ]);
        expect(await baselineAudit(goalRunId)).toMatchObject([
          { outcome: 'opened', checkKey: 'gone', take: 1, operation: LOOKUP.name },
          {
            outcome: 'seen_present',
            checkKey: 'gone',
            take: 1,
            attempt: 1,
            observationId: seen?.id,
          },
        ]);
      });

      it('S11 「门确认不存在」 B-c: a thing the gate already says is not there before the goal’s work, or that the platform could not look for, pauses the run for the requester; their resume looks again', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await proposeWith(requester, [absence()]);
        await advance(goalRunId, requester);
        expect(await lookBefore(goalRunId, NOT_THERE)).toEqual(['never_seen_present']);
        const [notThere] = await baselineEvidenceOf(goalRunId);
        expect(notThere?.content).toMatchObject({
          purpose: 'absence_baseline',
          take: 1,
          absent: { status: 404 },
          result: null,
        });
        expect(await baselinesOf(goalRunId)).toMatchObject([
          { take: 1, status: 'never_seen_present', observationId: notThere?.id },
        ]);
        await advance(goalRunId, requester);
        expect(await attemptsOfA(goalRunId)).toEqual([]);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect(await pauseDetail(goalRunId)).toBe(
          "acceptance check gone: before the goal's work the gate already answered that the thing is not there (never_seen_present), so the check could never show this goal removed it; revise the check's params or the plan, resume to look again, or cancel",
        );

        // Resumed: a second take, and the run waits for it as it did for the first.
        await resumeAs(goalRunId, requester);
        expect(await baselinesOf(goalRunId)).toMatchObject([
          { take: 1, status: 'never_seen_present' },
          { take: 2, status: 'pending', attempts: 0 },
        ]);
        expect((await baselineAudit(goalRunId)).at(-1)).toMatchObject({
          outcome: 'opened',
          take: 2,
          after: { take: 1, status: 'never_seen_present' },
          retake: true,
        });
        // The second look with this call (#786 UX P3: get_goal says which look it is).
        expect((await acceptanceOf(goalRunId))?.absenceBaselines).toMatchObject([
          { checkKey: 'gone', take: 2, look: 2, status: 'pending' },
        ]);
        await advance(goalRunId, requester);
        expect(await attemptsOfA(goalRunId)).toEqual([]);

        // The gate refuses the look: unavailable at once, and the run pauses again.
        const refused = async (): Promise<ObserveResponse> => {
          throw new GatekeeperClientError('refused by the gate', {
            code: 'operation_refused',
            status: 403,
          });
        };
        expect(await lookBefore(goalRunId, refused)).toEqual(['unavailable']);
        expect((await baselinesOf(goalRunId))[1]).toMatchObject({
          take: 2,
          status: 'unavailable',
          observationId: null,
          lastError: 'operation_refused',
        });
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect(await pauseDetail(goalRunId)).toBe(
          "acceptance check gone: the platform could not look before the goal's work started (operation_refused); revise the check's params or the plan, resume to look again, or cancel",
        );

        // No answer: tried again with backoff, then unavailable.
        await resumeAs(goalRunId, requester);
        const silent = async (): Promise<ObserveResponse> => {
          throw new GatekeeperClientError('could not connect', {
            code: 'gate_unreachable',
            status: 0,
          });
        };
        const options = { maxAttempts: 2, backoffMs: () => 60_000 };
        expect(await lookBefore(goalRunId, silent, options)).toEqual(['retry']);
        expect((await baselinesOf(goalRunId))[2]).toMatchObject({
          take: 3,
          status: 'pending',
          attempts: 1,
          lastError: 'gate_unreachable',
        });
        expect(await lookBefore(goalRunId, silent, options)).toEqual(['unavailable']);
        await advance(goalRunId, requester);
        expect(await pauseDetail(goalRunId)).toBe(
          "acceptance check gone: the platform could not look before the goal's work started (gate_unreachable); revise the check's params or the plan, resume to look again, or cancel",
        );

        // Seen at last, on a fourth take: the step starts.
        await resumeAs(goalRunId, requester);
        expect(await lookBefore(goalRunId, RUNNING)).toEqual(['seen_present']);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({ status: 'running' });
        expect(await attemptsOfA(goalRunId)).toHaveLength(1);
        expect((await baselinesOf(goalRunId)).map((row) => [row.take, row.status])).toEqual([
          [1, 'never_seen_present'],
          [2, 'unavailable'],
          [3, 'unavailable'],
          [4, 'seen_present'],
        ]);
      });

      it('legacy 507: a 200 whose data does not show the thing — an empty result — is no look that saw it: unavailable at once, nothing recorded as seen, and the run pauses saying why', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await proposeWith(requester, [absence()]);
        await advance(goalRunId, requester);
        const calls = observeClient.calls.length;
        expect(
          await lookBefore(goalRunId, async () => ({ data: { items: [], total: 0 } })),
        ).toEqual(['unavailable']);
        expect(observeClient.calls.length).toBe(calls + 1);
        expect(await baselinesOf(goalRunId)).toMatchObject([
          {
            take: 1,
            status: 'unavailable',
            observationId: null,
            lastError: 'presence_not_confirmed',
          },
        ]);
        expect(await baselineEvidenceOf(goalRunId)).toEqual([]);
        await advance(goalRunId, requester);
        expect(await attemptsOfA(goalRunId)).toEqual([]);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect(await pauseDetail(goalRunId)).toBe(
          "acceptance check gone: before the goal's work started the gate answered with data that does not show the thing there (presence_not_confirmed: an empty result, or not the shape the Operation's result mapping declares) — the params may name nothing, so the check could never show this goal removed it; revise the check's params or the plan, resume to look again, or cancel",
        );
        // Resumed, the thing shows: seen, and the step starts.
        await resumeAs(goalRunId, requester);
        expect(await lookBefore(goalRunId, RUNNING)).toEqual(['seen_present']);
        await advance(goalRunId, requester);
        expect(await attemptsOfA(goalRunId)).toHaveLength(1);
      });

      it('S11 「门确认不存在」 B-c: a pause supersedes a take not yet made and the resume opens another; a revision that keeps a check’s call keeps what was seen, one that changes it looks again', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await proposeWith(requester, [absence()]);
        await advance(goalRunId, requester);
        await pauseAs(goalRunId, requester);
        expect(await baselinesOf(goalRunId)).toMatchObject([{ take: 1, status: 'superseded' }]);
        expect(await lookBefore(goalRunId, RUNNING)).toEqual([]);
        expect((await baselineAudit(goalRunId)).at(-1)).toMatchObject({
          outcome: 'superseded',
          take: 1,
          reason: 'goal_moved',
        });

        await resumeAs(goalRunId, requester);
        expect(await lookBefore(goalRunId, RUNNING)).toEqual(['seen_present']);
        expect(await baselinesOf(goalRunId)).toMatchObject([
          { take: 1, status: 'superseded' },
          { take: 2, status: 'seen_present' },
        ]);
        // A take superseded before it settled was no look: take 2 is the first.
        expect((await acceptanceOf(goalRunId))?.absenceBaselines).toMatchObject([
          { take: 2, look: 1, status: 'seen_present' },
        ]);

        const revise = (basedOnRevision: number, acceptance: readonly unknown[]) =>
          asRequester(requester, (client) =>
            reviseGoalRun(client, workspaceId, {
              goalRunId,
              actor: by(requester),
              basedOnRevision,
              plan: { ...planOf([{ key: 'a' }, { key: 'b' }]), acceptance },
            }),
          );

        // Revision 2 adds a step and keeps the check's call: the look already made stands.
        await pauseAs(goalRunId, requester);
        await revise(1, [absence()]);
        await resumeAs(goalRunId, requester);
        expect(await baselinesOf(goalRunId)).toHaveLength(2);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({ status: 'running' });
        expect(await attemptsOfA(goalRunId)).toHaveLength(1);

        // Revision 3 looks the check up under another name: a new take, and the console shows it.
        const moved = { ...absence(), check: { ...absence().check, params: { name: 'api' } } };
        await pauseAs(goalRunId, requester);
        await revise(2, [moved]);
        await resumeAs(goalRunId, requester);
        expect(await baselinesOf(goalRunId)).toMatchObject([
          { take: 1, status: 'superseded' },
          { take: 2, status: 'seen_present', call: absence().check },
          { take: 3, status: 'pending', call: moved.check },
        ]);
        expect((await acceptanceOf(goalRunId))?.absenceBaselines).toMatchObject([
          { checkKey: 'gone', take: 3, look: 1, status: 'pending' },
        ]);
        const calls = observeClient.calls.length;
        expect(await lookBefore(goalRunId, RUNNING)).toEqual(['seen_present']);
        expect(observeClient.calls.slice(calls)).toMatchObject([
          { input: { params: { name: 'api' } } },
        ]);

        // Revision 4 re-calls the check after step a started: a "not there" now may be step a's
        // doing, so the pause says the look came after the work began rather than before it.
        const late = { ...absence(), check: { ...absence().check, params: { name: 'old-api' } } };
        await pauseAs(goalRunId, requester);
        await revise(3, [late]);
        await resumeAs(goalRunId, requester);
        expect(await lookBefore(goalRunId, NOT_THERE)).toEqual(['never_seen_present']);
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect(await pauseDetail(goalRunId)).toBe(
          "acceptance check gone: the platform first looked after the goal's steps had started (the plan changed the check) and the gate answered that the thing is not there (never_seen_present) — an earlier step may have removed it, or the params name something else; either way the check could never show this goal removed it; revise the check's params or the plan, resume to look again, end the run on the requester's word (end_goal), or cancel",
        );
      });

      it('S11 「门确认不存在」 B-c: an absence check with no look that saw the thing is unavailable without the gate being asked, and the run pauses naming it', async () => {
        const requester = await newPrincipal();
        const { goalRunId } = await verifyingGoal(requester, [absence()]);
        // The look the run went by is gone (as no path of the platform removes it).
        await raw(
          'delete from goal_absence_baselines where workspace_id = $1 and goal_run_id = $2',
          [workspaceId, goalRunId],
        );
        observeClient.answer = NOT_THERE;
        const calls = observeClient.calls.length;
        expect(await observeNow(goalRunId, 'gone')).toBe('unavailable');
        expect(observeClient.calls).toHaveLength(calls);
        expect(await evidenceOf(goalRunId, 'gone')).toEqual([]);
        expect((await rowsOf(goalRunId))[0]).toMatchObject({
          status: 'unavailable',
          observationId: null,
          lastError: 'never_seen_present',
        });
        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
          outcome: null,
        });
        expect(await pauseDetail(goalRunId)).toContain(
          'acceptance check gone: the platform has no look with this call that saw the thing there (never_seen_present), so its absence now does not show this goal removed it',
        );
      });

      it('a plan’s acceptance observation names a published observe-class Operation of an enabled gate, with params that carry no credential', async () => {
        const requester = await newPrincipal();
        const unknownGate = randomUUID();
        const jwtLike = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJnbzRhIn0', 'c2lnbmF0dXJlLWdvNGE'].join(
          '.',
        );
        let problems: readonly string[] = [];
        try {
          await proposeWith(requester, [
            { ...observe('a1'), check: { ...observe().check, operation: 'svc.missing' } },
            { ...observe('a2'), check: { ...observe().check, gatekeeperId: unknownGate } },
          ]);
        } catch (err) {
          expect(err).toBeInstanceOf(GoalPlanValidationError);
          problems = (err as GoalPlanValidationError).problems;
        }
        expect(problems).toEqual([
          expect.stringMatching(/^acceptance\[0\] "a1": check: "svc\.missing" cannot be observed/),
          expect.stringMatching(/^acceptance\[1\] "a2": check: "svc\.status" cannot be observed/),
        ]);
        // S11 GO5c: refused before the plan is checked against the workspace.
        await expect(
          proposeWith(requester, [
            { ...observe('a3'), check: { ...observe().check, params: { token: jwtLike } } },
          ]),
        ).rejects.toMatchObject({
          code: 'credentials_in_text',
          details: {
            field: 'plan.acceptance.0.check.params.token',
            suspectedSecretPaths: ['plan.acceptance.0.check.params.token'],
          },
        });
      });
    });

    describe('a step’s own acceptance: verified before it succeeds and the steps after it start (S11 GO4b)', () => {
      const observeClient = new FakeObserveClient();
      let gate: string;
      const STATUS: Operation = {
        name: 'svc.status',
        binding: { kind: 'http', method: 'GET', path: '/status' },
        params_schema: {},
        mode: 'observe',
        blast_radius: 'low',
        reversibility: false,
        auto_approvable: true,
        await_decision: false,
        reads: [],
        writes: [],
      };
      /** S11 「门确认不存在」 B: the target's 404 to this one means it has no such service. */
      const LOOKUP: Operation = {
        ...STATUS,
        name: 'svc.lookup',
        binding: { kind: 'http', method: 'GET', path: '/services/{name}', absent_statuses: [404] },
      };

      beforeAll(async () => {
        gate = await admin(async (client) => {
          const activity = await startActivity(client, workspaceId, {
            kind: 'test.connection',
            principalId: ownerId,
          });
          const registered = await registerGatekeeper(client, workspaceId, {
            name: `go4b-gate-${randomUUID().slice(0, 8)}`,
            transportKind: 'http',
            target: 'example-system',
            endpoint: 'http://127.0.0.1:9',
            connectionSecretSalt: 'e'.repeat(32),
            activityId: activity.id,
            registeredBy: { id: ownerId, kind: 'human' },
          });
          await importManifest(client, workspaceId, {
            gatekeeperId: registered.gatekeeperId,
            operations: [STATUS, LOOKUP],
            proposedBy: { id: ownerId, kind: 'human' },
            activityId: activity.id,
          });
          await publishOperation(client, workspaceId, {
            gatekeeperId: registered.gatekeeperId,
            name: STATUS.name,
          });
          // S11 「门确认不存在」 B-a: a person publishes LOOKUP, confirming its declared 404.
          await publishOperation(client, workspaceId, {
            gatekeeperId: registered.gatekeeperId,
            name: LOOKUP.name,
            actor: { principalId: ownerId, role: 'owner' },
            absentAnswersReviewed: true,
          });
          return registered.gatekeeperId;
        });
      });

      const by = (principalId: string, role: 'member' | 'owner' = 'member') => ({
        principalId,
        role,
      });
      // A function: `gate` is set in `beforeAll`, after this block is collected.
      const observe = (key = 'up') => ({
        kind: 'observe_predicate' as const,
        key,
        check: {
          gatekeeperId: gate,
          operation: 'svc.status',
          params: { name: 'web' },
          expect: { path: 'state', op: 'eq', value: 'running' },
        },
      });
      const RUNNING = async () => ({ data: { name: 'web', state: 'running' } });
      const EXITED = async () => ({ data: { name: 'web', state: 'exited' } });

      /** A running goal: step `a` declares `acceptance`, `b` follows it; `a`'s attempt 1 runs. */
      async function verifyingStep(
        requester: string,
        acceptance: readonly unknown[] = [observe()],
      ) {
        const goalRunId = await startGoal(requester, [
          { key: 'a', acceptance },
          { key: 'b', dependsOn: ['a'] },
        ]);
        await advance(goalRunId, requester);
        // S11 「门确认不存在」 B-c: an absence check's baseline sees the thing before step a starts.
        if ((await seeAbsenceBaselines(goalRunId, observeClient)) > 0) {
          await advance(goalRunId, requester);
        }
        return { goalRunId, a: (await stepsOf(goalRunId)).a as StepRunRow };
      }

      const rowsOf = (goalRunId: string) =>
        admin((client) => listStepAcceptanceChecks(client, workspaceId, goalRunId));
      const acceptanceOf = async (goalRunId: string) =>
        (await admin((client) => readGoalAcceptance(client, workspaceId, goalRunId)))?.steps;
      const dueOf = async (goalRunId: string): Promise<readonly DueAcceptanceCheck[]> =>
        (await listDueAcceptanceChecks(pool, 1000)).filter((due) => due.goalRunId === goalRunId);
      const checkDeps = (options: Parameters<typeof runAcceptanceCheck>[0]['options'] = {}) => ({
        pool,
        gatekeeperClient: observeClient,
        options,
      });
      /** Runs the attempt of the step's check `key` now (its backoff skipped). */
      async function observeNow(
        goalRunId: string,
        key = 'up',
        options: Parameters<typeof runAcceptanceCheck>[0]['options'] = {},
      ) {
        await raw(
          `update step_acceptance_checks set next_attempt_at = now()
            where workspace_id = $1 and goal_run_id = $2 and check_key = $3 and status = 'pending'`,
          [workspaceId, goalRunId, key],
        );
        const due = (await dueOf(goalRunId)).find(
          (candidate) => candidate.checkKey === key && candidate.stepRunId !== null,
        );
        if (!due) throw new Error(`no step check ${key} of ${goalRunId} is due`);
        return runAcceptanceCheck(checkDeps(options), due);
      }
      const evidenceOf = async (goalRunId: string) =>
        (
          await admin((client) =>
            client.query<{ id: string; content: Record<string, unknown> }>(
              `select id, content from observations
                where workspace_id = $1 and content ->> 'purpose' = 'step_acceptance_check'
                  and content ->> 'goalRunId' = $2
                order by created_at, id`,
              [workspaceId, goalRunId],
            ),
          )
        ).rows;
      const pauseDetail = async (goalRunId: string) =>
        (await goalAudit(goalRunId)).filter((row) => row.action === 'goal_run.pause').at(-1)
          ?.payload.detail;
      const resumeAs = (goalRunId: string, principal: string, retrySteps?: readonly string[]) =>
        asRequester(principal, (client) =>
          resumeGoalRun(client, workspaceId, {
            goalRunId,
            actor: by(principal),
            ...(retrySteps ? { retrySteps } : {}),
          }),
        );
      const pauseAs = (goalRunId: string, principal: string, role: 'member' | 'owner' = 'member') =>
        asRequester(principal, (client) =>
          pauseGoalRun(client, workspaceId, { goalRunId, actor: by(principal, role) }),
        );

      it('the Worker’s word is not enough: the step waits on its checks, the platform observes them, and only then does it succeed and the next step start', async () => {
        const requester = await newPrincipal();
        const { goalRunId, a } = await verifyingStep(requester);
        expect(await rowsOf(goalRunId)).toEqual([]);

        await completeStep(a.id, requester);
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'running' });
        let steps = await stepsOf(goalRunId);
        expect(steps.a).toMatchObject({ status: 'waiting', waitingReason: 'acceptance' });
        expect(steps.b?.status).toBe('pending');
        expect(await acceptanceOf(goalRunId)).toMatchObject([
          {
            stepRunId: a.id,
            stepKey: 'a',
            attempt: 1,
            state: 'verifying',
            rounds: [
              {
                round: 1,
                stepAttempt: 1,
                planRevision: 1,
                checks: [
                  {
                    checkKey: 'up',
                    kind: 'observe_predicate',
                    status: 'pending',
                    check: observe().check,
                    attempts: 0,
                    nextAttemptAt: expect.any(Date),
                  },
                ],
              },
            ],
          },
        ]);
        expect(
          (await goalAudit(goalRunId)).find(
            (row) => row.action === 'goal_run.step_acceptance_round',
          )?.payload,
        ).toMatchObject({
          stepRunId: a.id,
          stepKey: 'a',
          stepAttempt: 1,
          round: 1,
          checks: [{ key: 'up', kind: 'observe_predicate' }],
        });
        // While it is observed, an advance changes nothing, and the wall clock keeps running.
        const waiting = await advance(goalRunId, requester);
        expect(waiting).toMatchObject({ status: 'running', startedTaskIds: [] });
        expect(waiting.nextTickAt).toBeInstanceOf(Date);
        expect(await rowsOf(goalRunId)).toHaveLength(1);

        observeClient.answer = RUNNING;
        const calls = observeClient.calls.length;
        expect(await observeNow(goalRunId)).toBe('passed');
        expect(observeClient.calls.slice(calls)).toEqual([
          {
            target: expect.objectContaining({
              credential: expect.objectContaining({ kind: 'connection' }),
            }),
            input: {
              operation: 'svc.status',
              params: { name: 'web' },
              onBehalfOf: requester,
              operationDigest: expect.any(String),
            },
          },
        ]);
        const [evidence] = await evidenceOf(goalRunId);
        expect(evidence?.content).toMatchObject({
          purpose: 'step_acceptance_check',
          goalRunId,
          stepRunId: a.id,
          stepAttempt: 1,
          round: 1,
          checkKey: 'up',
          outcome: 'satisfied',
          result: { name: 'web', state: 'running' },
        });
        expect(await isDue(goalRunId)).toBe(true);

        const after = await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect(steps.a).toMatchObject({ status: 'succeeded' });
        expect(steps.b?.status).toBe('running');
        expect(after.startedTaskIds).toHaveLength(1);
        expect((await acceptanceOf(goalRunId))?.[0]).toMatchObject({
          state: 'passed',
          rounds: [{ checks: [{ status: 'passed', observationId: evidence?.id }] }],
        });
        expect(
          (await stepAudit(goalRunId)).find(
            (row) => row.resource_id === a.id && row.action === 'step_run.succeed',
          )?.payload,
        ).toMatchObject({ round: 1, attempt: 1, checks: ['up'] });
      });

      it('S11 「门确认不存在」 B: a step’s absence check holds the step while the thing it removes is still there; it succeeds, and the next step starts, only once the gate confirms it is gone', async () => {
        const requester = await newPrincipal();
        const gone = {
          kind: 'observe_absent' as const,
          key: 'gone',
          check: { gatekeeperId: gate, operation: LOOKUP.name, params: { name: 'web' } },
        };
        const { goalRunId, a } = await verifyingStep(requester, [gone]);
        await completeStep(a.id, requester);
        await advance(goalRunId, requester);
        expect((await acceptanceOf(goalRunId))?.[0]?.rounds).toMatchObject([
          { checks: [{ checkKey: 'gone', kind: 'observe_absent', status: 'pending' }] },
        ]);

        observeClient.answer = RUNNING;
        const options = { maxAttempts: 3, backoffMs: () => 60_000 };
        expect(await observeNow(goalRunId, 'gone', options)).toBe('retry');
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'running' });
        let steps = await stepsOf(goalRunId);
        expect(steps.a).toMatchObject({ status: 'waiting', waitingReason: 'acceptance' });
        expect(steps.b?.status).toBe('pending');
        expect(await rowsOf(goalRunId)).toMatchObject([
          { status: 'pending', attempts: 1, lastError: 'target_still_present' },
        ]);

        observeClient.answer = async () => ({ data: null, absent: { status: 404 } });
        expect(await observeNow(goalRunId, 'gone', options)).toBe('passed');
        const evidence = await evidenceOf(goalRunId);
        expect(evidence[1]?.content).toMatchObject({
          purpose: 'step_acceptance_check',
          stepRunId: a.id,
          checkKey: 'gone',
          outcome: 'satisfied',
          absent: { status: 404 },
          absentAnswersReview: { reviewedBy: ownerId, reviewedAt: expect.any(String) },
        });
        expect(evidence[1]?.content).not.toHaveProperty('expect');

        await advance(goalRunId, requester);
        steps = await stepsOf(goalRunId);
        expect(steps.a).toMatchObject({ status: 'succeeded' });
        expect(steps.b?.status).toBe('running');
      });

      it('a check that saw its predicate false fails the step verification_failed: the run pauses for a person, and only their retry does the step’s work again', async () => {
        const requester = await newPrincipal();
        const { goalRunId, a } = await verifyingStep(requester);
        await completeStep(a.id, requester);
        await advance(goalRunId, requester);
        observeClient.answer = EXITED;
        const options = { maxAttempts: 2, backoffMs: () => 60_000 };
        expect(await observeNow(goalRunId, 'up', options)).toBe('retry');
        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'running' });
        expect(await observeNow(goalRunId, 'up', options)).toBe('failed');
        const evidence = await evidenceOf(goalRunId);
        expect(evidence.map((row) => row.content.outcome)).toEqual(['unsatisfied', 'unsatisfied']);

        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'failed',
          failureCategory: 'verification_failed',
          waitingReason: null,
        });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect(await pauseDetail(goalRunId)).toBe(
          'step a: attempt 1: acceptance check up: its observation did not satisfy the predicate; retry the step (its work is done again), revise the plan or cancel',
        );
        expect(
          (await stepAudit(goalRunId)).find(
            (row) => row.resource_id === a.id && row.action === 'step_run.fail',
          )?.payload,
        ).toMatchObject({
          failureCategory: 'verification_failed',
          round: 1,
          attempt: 1,
          failedChecks: ['up'],
        });
        expect((await acceptanceOf(goalRunId))?.[0]).toMatchObject({
          state: 'failed',
          rounds: [{ checks: [{ status: 'failed', observationId: evidence[1]?.id }] }],
        });
        // Not retried on its own: a resume without a retry leaves it failed, and the run pauses
        // again.
        await resumeAs(goalRunId, requester);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a?.status).toBe('failed');
        expect(await attemptTasks(a.id)).toHaveLength(1);
        expect(await pauseDetail(goalRunId)).toBe(
          'step a: attempt 1 did not pass its acceptance checks and is not retried on its own — retry it (its work is done again); or revise the plan or cancel',
        );

        await resumeAs(goalRunId, requester, ['a']);
        await advance(goalRunId, requester);
        expect(await attemptTasks(a.id)).toHaveLength(2);
        await completeStep(a.id, requester);
        await advance(goalRunId, requester);
        expect(await rowsOf(goalRunId)).toMatchObject([
          { round: 1, stepAttempt: 1, status: 'failed' },
          { round: 2, stepAttempt: 2, status: 'pending' },
        ]);
        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId)).toBe('passed');
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'succeeded',
          attemptCount: 2,
        });
      });

      it('a check that could not be made: the step waits acceptance_unavailable, the run pauses, and a resume verifies it again in a new round without redoing its work', async () => {
        const requester = await newPrincipal();
        const { goalRunId, a } = await verifyingStep(requester, [observe('up'), observe('ready')]);
        await completeStep(a.id, requester);
        await advance(goalRunId, requester);
        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId, 'up')).toBe('passed');
        observeClient.answer = async () => {
          throw new GatekeeperClientError('refused by the gate', {
            code: 'operation_refused',
            status: 403,
          });
        };
        expect(await observeNow(goalRunId, 'ready')).toBe('unavailable');

        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'waiting',
          waitingReason: 'acceptance_unavailable',
          failureCategory: null,
        });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect(await pauseDetail(goalRunId)).toMatch(
          /^step a: attempt 1: acceptance check ready: could not be made \(.+\); resume the run to verify the step again, revise the plan or cancel$/,
        );
        expect((await acceptanceOf(goalRunId))?.[0]).toMatchObject({ state: 'unavailable' });
        const held = (await stepAudit(goalRunId)).filter(
          (row) => row.resource_id === a.id && row.action === 'step_run.wait',
        );
        expect(held.at(-1)?.payload).toMatchObject({
          waitingReason: 'acceptance_unavailable',
          unavailableChecks: ['ready'],
        });
        // While paused nothing is opened.
        await advance(goalRunId, requester);
        expect(await rowsOf(goalRunId)).toHaveLength(2);

        await resumeAs(goalRunId, requester);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'waiting',
          waitingReason: 'acceptance',
          attemptCount: 1,
        });
        expect(await attemptTasks(a.id)).toHaveLength(1);
        expect(
          (await rowsOf(goalRunId)).map((row) => [
            row.round,
            row.stepAttempt,
            row.checkKey,
            row.status,
          ]),
        ).toEqual([
          [1, 1, 'ready', 'unavailable'],
          [1, 1, 'up', 'passed'],
          [2, 1, 'ready', 'pending'],
          [2, 1, 'up', 'pending'],
        ]);
        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId, 'up')).toBe('passed');
        expect(await observeNow(goalRunId, 'ready')).toBe('passed');
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'succeeded',
          attemptCount: 1,
        });
        expect((await stepsOf(goalRunId)).b?.status).toBe('running');
      });

      it('a pause, an owner’s hold or a cancel ends the step’s round: an attempt under way writes nothing, nothing is observed until the run runs, and a resume verifies in a new round', async () => {
        const requester = await newPrincipal();
        const { goalRunId, a } = await verifyingStep(requester);
        await completeStep(a.id, requester);
        await advance(goalRunId, requester);

        observeClient.answer = async () => {
          await pauseAs(goalRunId, requester);
          return { data: { state: 'running' } };
        };
        expect(await observeNow(goalRunId)).toBe('skipped');
        expect(await evidenceOf(goalRunId)).toEqual([]);
        expect(await rowsOf(goalRunId)).toMatchObject([
          { round: 1, status: 'superseded', attempts: 1, observationId: null },
        ]);
        expect(
          (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.pause')?.payload,
        ).toMatchObject({ supersededAcceptanceChecks: 1 });
        expect(await dueOf(goalRunId)).toEqual([]);
        await advance(goalRunId, requester);
        expect(await rowsOf(goalRunId)).toHaveLength(1);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'waiting',
          waitingReason: 'acceptance',
        });

        await pauseAs(goalRunId, ownerId, 'owner');
        await expect(resumeAs(goalRunId, requester)).rejects.toThrow(/a workspace owner holds it/);
        await asRequester(ownerId, (client) =>
          releaseGoalRunHold(client, workspaceId, { goalRunId, actor: by(ownerId, 'owner') }),
        );
        await resumeAs(goalRunId, requester);
        await advance(goalRunId, requester);
        expect((await rowsOf(goalRunId)).map((row) => [row.round, row.status])).toEqual([
          [1, 'superseded'],
          [2, 'pending'],
        ]);
        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId)).toBe('passed');
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a?.status).toBe('succeeded');

        // An attempt that finishes while its run is paused waits on its checks; they open on resume.
        const other = await newPrincipal();
        const later = await verifyingStep(other);
        await pauseAs(later.goalRunId, other);
        await completeStep(later.a.id, other);
        await advance(later.goalRunId, other);
        expect((await stepsOf(later.goalRunId)).a).toMatchObject({
          status: 'waiting',
          waitingReason: 'acceptance',
        });
        expect(await rowsOf(later.goalRunId)).toEqual([]);
        await resumeAs(later.goalRunId, other);
        await advance(later.goalRunId, other);
        expect(await rowsOf(later.goalRunId)).toMatchObject([{ round: 1, status: 'pending' }]);

        // A cancel supersedes the round with the step.
        await asRequester(other, (client) =>
          cancelGoalRun(client, workspaceId, { goalRunId: later.goalRunId, actor: by(other) }),
        );
        await advance(later.goalRunId, other);
        expect(await goalOf(later.goalRunId)).toMatchObject({ status: 'cancelled' });
        expect((await stepsOf(later.goalRunId)).a?.status).toBe('cancelled');
        expect(await rowsOf(later.goalRunId)).toMatchObject([{ status: 'superseded' }]);
        expect(await dueOf(later.goalRunId)).toEqual([]);
      });

      it('a revision that drops or redefines the step ends its verification with it; the redefined step verifies afresh', async () => {
        const requester = await newPrincipal();
        const { goalRunId, a } = await verifyingStep(requester);
        await completeStep(a.id, requester);
        await advance(goalRunId, requester);
        await pauseAs(goalRunId, requester);
        const revised = await asRequester(requester, (client) =>
          reviseGoalRun(client, workspaceId, {
            goalRunId,
            actor: by(requester),
            basedOnRevision: 1,
            plan: planOf([{ key: 'a', acceptance: [observe('ready')] }]),
          }),
        );
        // `a` redefined, `b` dropped.
        expect(revised.supersededStepRunIds).toHaveLength(2);
        expect(revised.supersededStepRunIds).toContain(a.id);
        expect(await rowsOf(goalRunId)).toMatchObject([{ stepRunId: a.id, status: 'superseded' }]);
        await resumeAs(goalRunId, requester);
        await advance(goalRunId, requester);
        const redefined = (await stepsOf(goalRunId)).a as StepRunRow;
        expect(redefined.id).not.toBe(a.id);
        await completeStep(redefined.id, requester);
        await advance(goalRunId, requester);
        expect(
          (await rowsOf(goalRunId)).map((row) => [row.stepRunId, row.checkKey, row.status]),
        ).toEqual([
          [a.id, 'up', 'superseded'],
          [redefined.id, 'ready', 'pending'],
        ]);
      });

      it('the reconcile scan opens a round a step never got and wakes one whose wake was lost; a leftover pending row of a step that left its acceptance is superseded without a call', async () => {
        const requester = await newPrincipal();
        const { goalRunId, a } = await verifyingStep(requester);
        await completeStep(a.id, requester);
        await advance(goalRunId, requester);
        const lost = () =>
          raw(
            "update goal_runs set next_tick_at = now() + interval '1 hour' where workspace_id = $1 and id = $2",
            [workspaceId, goalRunId],
          );
        // While its observation is pending, nothing to wake.
        await lost();
        await markReconcileDue(pool);
        expect(await isDue(goalRunId)).toBe(false);
        // Settled, but the wake was lost.
        observeClient.answer = RUNNING;
        expect(await observeNow(goalRunId)).toBe('passed');
        await lost();
        await markReconcileDue(pool);
        expect(await isDue(goalRunId)).toBe(true);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a?.status).toBe('succeeded');

        // A step a release left waiting on its acceptance without a round.
        const other = await newPrincipal();
        const bare = await verifyingStep(other);
        await raw(
          "update step_runs set status = 'waiting', waiting_reason = 'acceptance' where workspace_id = $1 and id = $2",
          [workspaceId, bare.a.id],
        );
        await raw(
          "update goal_runs set next_tick_at = now() + interval '1 hour' where workspace_id = $1 and id = $2",
          [workspaceId, bare.goalRunId],
        );
        await markReconcileDue(pool);
        expect(await isDue(bare.goalRunId)).toBe(true);
        await advance(bare.goalRunId, other);
        expect(await rowsOf(bare.goalRunId)).toMatchObject([
          { round: 1, checkKey: 'up', status: 'pending' },
        ]);

        // A pending row a release left behind when it moved the step on.
        await raw(
          "update step_runs set status = 'running', waiting_reason = null where workspace_id = $1 and id = $2",
          [workspaceId, bare.a.id],
        );
        const [leftover] = await dueOf(bare.goalRunId);
        expect(leftover).toMatchObject({
          stepRunId: bare.a.id,
          checkKey: 'up',
          closedBy: 'step_left_acceptance',
        });
        const calls = observeClient.calls.length;
        expect(await runAcceptanceCheck(checkDeps(), leftover as DueAcceptanceCheck)).toBe(
          'superseded',
        );
        expect(observeClient.calls).toHaveLength(calls);
        expect(await rowsOf(bare.goalRunId)).toMatchObject([{ status: 'superseded' }]);
      });

      describe('a check that holds what the Worker reported to what the platform sees (OC-1)', () => {
        /** What step `a` reports. */
        const SCHEMA = {
          type: 'object',
          properties: {
            state: { type: 'string' },
            replicas: { type: 'number' },
            names: { type: 'array', items: { type: 'string' } },
            rows: {
              type: 'array',
              items: {
                type: 'object',
                properties: { name: { type: 'string' }, up: { type: 'boolean' } },
              },
            },
            note: { type: 'string' },
          },
        };
        const ONCE = { maxAttempts: 3, backoffMs: () => 60_000 };
        type Said = {
          readonly relation?: 'equals' | 'same_set';
          readonly reading?: string;
          readonly observed?: string;
        };
        const compare = ({
          relation = 'equals',
          reading = 'state',
          observed = 'state',
        }: Said = {}) => ({
          kind: 'observe_compare' as const,
          key: 'as_reported',
          reading: { path: reading },
          observe: {
            gatekeeperId: gate,
            operation: 'svc.status',
            params: { name: 'web' },
            path: observed,
          },
          relation,
        });
        const answering = (data: unknown) => {
          observeClient.answer = async () => ({ data });
        };

        /** A goal whose step `a` reported `output` and waits on `said`, `b` behind it. */
        async function reported(
          requester: string,
          output: Record<string, unknown>,
          said: Said = {},
          others: readonly unknown[] = [],
        ) {
          const goalRunId = await startGoal(requester, [
            { key: 'a', outputSchema: SCHEMA, acceptance: [...others, compare(said)] },
            { key: 'b', dependsOn: ['a'] },
          ]);
          await advance(goalRunId, requester);
          const a = (await stepsOf(goalRunId)).a as StepRunRow;
          await completeStep(a.id, requester, output);
          await advance(goalRunId, requester);
          return { goalRunId, a };
        }
        const rowOf = async (goalRunId: string) =>
          (await rowsOf(goalRunId)).filter((row) => row.checkKey === 'as_reported').at(-1);
        const look = (goalRunId: string, options = ONCE) =>
          observeNow(goalRunId, 'as_reported', options);

        it('agrees: one look settles it, each value kept on its own side, and only then does the step succeed and the next one start', async () => {
          const requester = await newPrincipal();
          const { goalRunId, a } = await reported(requester, { state: 'running' });
          const { kind, key, ...declared } = compare();
          expect(await rowOf(goalRunId)).toMatchObject({
            kind,
            checkKey: key,
            status: 'pending',
            compareCheck: declared,
            observationCheck: null,
            reading: null,
          });
          expect((await stepsOf(goalRunId)).b?.status).toBe('pending');

          answering({ name: 'web', state: 'running' });
          const calls = observeClient.calls.length;
          expect(await look(goalRunId)).toBe('passed');
          expect(observeClient.calls.slice(calls).map((call) => call.input)).toEqual([
            {
              operation: 'svc.status',
              params: { name: 'web' },
              onBehalfOf: requester,
              operationDigest: expect.any(String),
            },
          ]);
          const [evidence] = await evidenceOf(goalRunId);
          expect(evidence?.content).toMatchObject({
            purpose: 'step_acceptance_check',
            goalRunId,
            stepRunId: a.id,
            stepAttempt: 1,
            round: 1,
            checkKey: key,
            gatekeeperId: gate,
            operation: 'svc.status',
            path: 'state',
            value: 'running',
            result: { name: 'web', state: 'running' },
          });
          for (const field of ['expect', 'outcome', 'absent', 'reading']) {
            expect(evidence?.content).not.toHaveProperty(field);
          }
          expect(await rowOf(goalRunId)).toMatchObject({
            status: 'passed',
            reading: 'running',
            lastError: null,
            observationId: evidence?.id,
            attempts: 1,
          });
          await advance(goalRunId, requester);
          const steps = await stepsOf(goalRunId);
          expect(steps.a?.status).toBe('succeeded');
          expect(steps.b?.status).toBe('running');
        });

        it('differs: the first answer fails the step for a person, no value in the audit or the pause; done again, the new attempt’s own report is held to a new look', async () => {
          const requester = await newPrincipal();
          const { goalRunId, a } = await reported(requester, { state: 'zz-reported' });
          answering({ state: 'zz-seen' });
          const calls = observeClient.calls.length;
          expect(await look(goalRunId)).toBe('failed');
          expect(observeClient.calls).toHaveLength(calls + 1);
          expect(await rowOf(goalRunId)).toMatchObject({
            status: 'failed',
            reading: 'zz-reported',
            lastError: 'reading_differs',
            attempts: 1,
          });
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).a).toMatchObject({
            status: 'failed',
            failureCategory: 'verification_failed',
          });
          expect(await goalOf(goalRunId)).toMatchObject({
            status: 'paused',
            pauseReason: 'needs_decision',
          });
          expect(await pauseDetail(goalRunId)).toBe(
            'step a: attempt 1: acceptance check as_reported: what the step reported is not what the platform then saw (reading_differs) — the report may be wrong, or the thing may have changed since; retry the step (its work is done again), revise the plan or cancel',
          );
          const audited = JSON.stringify([await goalAudit(goalRunId), await stepAudit(goalRunId)]);
          expect(audited).toContain('reading_differs');
          expect(audited).not.toContain('zz-');

          await resumeAs(goalRunId, requester, ['a']);
          await advance(goalRunId, requester);
          // I-OC6: the Worker that does it again is told nothing of the check.
          const again = await raw('select * from tasks where workspace_id = $1 and id = $2', [
            workspaceId,
            (await latestAttempt(a.id)).id,
          ]);
          expect(again).toHaveLength(1);
          expect(JSON.stringify(again)).not.toMatch(/zz-|reading_differs/);
          await completeStep(a.id, requester, { state: 'zz-seen' });
          await advance(goalRunId, requester);
          expect(await look(goalRunId)).toBe('passed');
          expect(
            (await rowsOf(goalRunId)).map((row) => [row.stepAttempt, row.status, row.reading]),
          ).toEqual([
            [1, 'failed', 'zz-reported'],
            [2, 'passed', 'zz-seen'],
          ]);
        });

        it.each<[string, Said, Record<string, unknown>, unknown, string]>([
          [
            'the same set in another order, with a repeat',
            { relation: 'same_set', reading: 'names', observed: 'items[].name' },
            { names: ['b', 'a', 'a'] },
            { items: [{ name: 'a' }, { name: 'b' }] },
            'passed',
          ],
          [
            'one more in the report',
            { relation: 'same_set', reading: 'names', observed: 'items[].name' },
            { names: ['a', 'b'] },
            { items: [{ name: 'a' }] },
            'failed',
          ],
          [
            'one more at the gate',
            { relation: 'same_set', reading: 'names', observed: 'items[].name' },
            { names: ['a'] },
            { items: [{ name: 'a' }, { name: 'b' }] },
            'failed',
          ],
          [
            'nothing on either side',
            { relation: 'same_set', reading: 'names', observed: 'items[].name' },
            { names: [] },
            { items: [] },
            'passed',
          ],
          [
            'a number written another way',
            { reading: 'replicas', observed: 'n' },
            { replicas: 1 },
            JSON.parse('{"n":1.0}'),
            'passed',
          ],
          [
            'a number and its text',
            { reading: 'replicas', observed: 'n' },
            { replicas: 1 },
            { n: '1' },
            'failed',
          ],
          [
            'a count of what was reported',
            { reading: 'length(rows[?up])', observed: 'up' },
            {
              rows: [
                { name: 'a', up: true },
                { name: 'b', up: false },
              ],
            },
            { up: 1 },
            'passed',
          ],
        ])('%s: %o', async (_name, said, output, answer, outcome) => {
          const requester = await newPrincipal();
          const { goalRunId } = await reported(requester, output, said);
          answering(answer);
          expect(await look(goalRunId)).toBe(outcome);
        });

        it.each<[string, Said, Record<string, unknown>, unknown, boolean]>([
          [
            'reading_nothing_selected',
            { reading: 'rows[0].name' },
            { rows: [] },
            { state: 'x' },
            false,
          ],
          [
            'reading_field_never_there',
            { relation: 'same_set', reading: 'rows[].name', observed: 'names' },
            { rows: [{ up: true }] },
            { names: [] },
            false,
          ],
          [
            'reading_credential',
            { reading: 'note' },
            { note: 'Bearer abcdefghijklmnopqrstuvwxyz0123' },
            { state: 'x' },
            false,
          ],
          [
            'reading_value_too_long',
            { reading: 'note' },
            { note: 'long words '.repeat(400) },
            { state: 'x' },
            false,
          ],
          [
            'observed_nothing_selected',
            { observed: 'items[0].name' },
            { state: 'x' },
            { items: [] },
            true,
          ],
          [
            'observed_field_never_there',
            { relation: 'same_set', reading: 'names', observed: 'items[].nmae' },
            { names: [] },
            { items: [{ name: 'a' }] },
            true,
          ],
          [
            'observed_credential',
            { observed: 'values(db)[0]' },
            { state: 'x' },
            { db: { password: 'plain' } },
            true,
          ],
          [
            'observed_value_too_long',
            { observed: 'text' },
            { state: 'x' },
            { text: 'long words '.repeat(400) },
            true,
          ],
          ['not_comparable', { observed: 'item' }, { state: 'x' }, { item: { name: 'a' } }, true],
        ])(
          '%s: not made, and said by its code alone',
          async (code, said, output, answer, asked) => {
            const requester = await newPrincipal();
            const { goalRunId } = await reported(requester, output, said);
            answering(answer);
            const calls = observeClient.calls.length;
            expect(await look(goalRunId)).toBe('unavailable');
            // No reading, no question to the gate; what the gate did answer is kept, without a value.
            expect(observeClient.calls.length - calls).toBe(asked ? 1 : 0);
            const [evidence, ...more] = await evidenceOf(goalRunId);
            expect(more).toEqual([]);
            if (asked) expect(evidence?.content).not.toHaveProperty('value');
            else expect(evidence).toBeUndefined();
            expect(await rowOf(goalRunId)).toMatchObject({
              status: 'unavailable',
              reading: null,
              lastError: code,
              observationId: evidence?.id ?? null,
              attempts: 1,
            });
            await advance(goalRunId, requester);
            expect((await stepsOf(goalRunId)).a).toMatchObject({
              status: 'waiting',
              waitingReason: 'acceptance_unavailable',
            });
            expect(await pauseDetail(goalRunId)).toBe(
              `step a: attempt 1: acceptance check as_reported: could not be made (${code}); resume the run to verify the step again, revise the plan or cancel`,
            );
          },
        );

        it.each([
          "items[?state=='exited'].Name",
          "items[?state=='exited'][].Name",
          "items[?state=='exited'][?name=='web'].name",
          "items[?state.Status=='exited'].name",
        ])('%s finds nothing ever: an empty report does not agree with it', async (observed) => {
          const requester = await newPrincipal();
          const { goalRunId } = await reported(
            requester,
            { names: [] },
            { relation: 'same_set', reading: 'names', observed },
          );
          answering({
            items: [
              { name: 'web', state: 'exited' },
              { name: 'db', state: 'running' },
            ],
          });
          expect(await look(goalRunId)).toBe('unavailable');
          expect(await rowOf(goalRunId)).toMatchObject({ lastError: 'observed_field_never_there' });
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).b?.status).toBe('pending');
        });

        it('a look a pause came before is made in a new round once the goal resumes', async () => {
          const requester = await newPrincipal();
          const { goalRunId } = await reported(requester, { state: 'running' });
          await pauseAs(goalRunId, requester);
          await advance(goalRunId, requester);
          await resumeAs(goalRunId, requester);
          await advance(goalRunId, requester);
          const stand = async () => [
            (await stepsOf(goalRunId)).a?.status,
            ...(await rowsOf(goalRunId)).map((row) => [row.round, row.status]),
          ];
          expect(await stand()).toEqual(['waiting', [1, 'superseded'], [2, 'pending']]);
          answering({ state: 'running' });
          expect(await look(goalRunId)).toBe('passed');
          await advance(goalRunId, requester);
          expect(await stand()).toEqual(['succeeded', [1, 'superseded'], [2, 'passed']]);
        });

        it('a reading that differed is not looked at again when a pause cut the rest of its round short (I-OC3)', async () => {
          const requester = await newPrincipal();
          const { goalRunId } = await reported(requester, { state: 'running' }, {}, [
            observe('slow'),
          ]);
          answering({ state: 'exited' });
          expect(await look(goalRunId)).toBe('failed');
          expect(await observeNow(goalRunId, 'slow', ONCE)).toBe('retry');
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).a?.status).toBe('waiting');
          await pauseAs(goalRunId, requester);
          await advance(goalRunId, requester);
          expect((await stepsOf(goalRunId)).a?.status).toBe('waiting');
          await resumeAs(goalRunId, requester);
          await advance(goalRunId, requester);
          expect(
            (await rowsOf(goalRunId)).map((row) => [row.round, row.checkKey, row.status]),
          ).toEqual(
            expect.arrayContaining([
              [1, 'as_reported', 'failed'],
              [1, 'slow', 'superseded'],
            ]),
          );
          expect(await rowsOf(goalRunId)).toHaveLength(2);
          expect((await stepsOf(goalRunId)).a).toMatchObject({
            status: 'failed',
            failureCategory: 'verification_failed',
          });
          expect(await pauseDetail(goalRunId)).toContain('(reading_differs)');
        });

        it.each([
          ['path_refused', 'reading', 'length(@)'],
          ['path_refused', 'observe', 'length(@)'],
          [
            'credentials_in_path',
            'reading',
            "rows[?name=='Bearer abcdefghijklmnopqrstuvwxyz0123']",
          ],
        ])(
          '%s: a %s path no longer taken, in a plan from before, is not looked by',
          async (code, side, refused) => {
            const requester = await newPrincipal();
            const goalRunId = await startGoal(requester, [
              { key: 'a', outputSchema: SCHEMA, acceptance: [compare()] },
            ]);
            await raw(
              `update plan_revisions
                  set plan = jsonb_set(plan, array['steps', '0', 'acceptance', '0', $3, 'path'], $4)
                where workspace_id = $1 and goal_run_id = $2`,
              [workspaceId, goalRunId, side, JSON.stringify(refused)],
            );
            await advance(goalRunId, requester);
            const a = (await stepsOf(goalRunId)).a as StepRunRow;
            await completeStep(a.id, requester, { state: 'x' });
            await advance(goalRunId, requester);
            const calls = observeClient.calls.length;
            expect(await look(goalRunId)).toBe('unavailable');
            expect(await rowOf(goalRunId)).toMatchObject({ lastError: code, reading: null });
            expect(observeClient.calls).toHaveLength(calls);
          },
        );

        it('a secret an output was kept with is hidden from the reading too', async () => {
          const requester = await newPrincipal();
          const { goalRunId, a } = await reported(
            requester,
            { state: 'x' },
            { reading: 'values(rows[0])[0]' },
          );
          await raw(
            `update tasks set result = jsonb_set(result, '{output}', $3)
              where workspace_id = $1 and id = $2`,
            [
              workspaceId,
              (await latestAttempt(a.id)).id,
              JSON.stringify({ rows: [{ password: 'zz-plain' }] }),
            ],
          );
          expect(await look(goalRunId)).toBe('unavailable');
          expect(await rowOf(goalRunId)).toMatchObject({
            lastError: 'reading_credential',
            reading: null,
          });
        });

        it('what the gate says is not there is nothing to compare with, whatever a filter would make of it', async () => {
          const requester = await newPrincipal();
          const base = compare({
            relation: 'same_set',
            reading: 'names',
            observed: 'items[].name',
          });
          const goalRunId = await startGoal(requester, [
            {
              key: 'a',
              outputSchema: SCHEMA,
              acceptance: [{ ...base, observe: { ...base.observe, operation: LOOKUP.name } }],
            },
          ]);
          await advance(goalRunId, requester);
          await completeStep((await stepsOf(goalRunId)).a?.id as string, requester, { names: [] });
          await advance(goalRunId, requester);
          observeClient.answer = async () => ({ data: null, absent: { status: 404 } });
          expect(await look(goalRunId)).toBe('unavailable');
          expect(await rowOf(goalRunId)).toMatchObject({ lastError: 'observed_absent' });
          const [evidence] = await evidenceOf(goalRunId);
          expect(evidence?.content).toMatchObject({ absent: { status: 404 } });
        });

        it('only no answer is tried again, to the cap; resumed, the step is verified in a new round without its work done again', async () => {
          const requester = await newPrincipal();
          const { goalRunId, a } = await reported(requester, { state: 'running' });
          observeClient.answer = async () => {
            throw new GatekeeperClientError('could not connect', {
              code: 'gate_unreachable',
              status: 0,
            });
          };
          const options = { maxAttempts: 2, backoffMs: () => 60_000 };
          expect(await look(goalRunId, options)).toBe('retry');
          expect(await rowOf(goalRunId)).toMatchObject({ status: 'pending', reading: null });
          expect(await look(goalRunId, options)).toBe('unavailable');
          expect(await rowOf(goalRunId)).toMatchObject({ attempts: 2, reading: null });
          expect(await evidenceOf(goalRunId)).toEqual([]);
          await advance(goalRunId, requester);
          await resumeAs(goalRunId, requester);
          await advance(goalRunId, requester);
          answering({ state: 'running' });
          expect(await look(goalRunId)).toBe('passed');
          expect((await rowsOf(goalRunId)).map((row) => [row.round, row.stepAttempt])).toEqual([
            [1, 1],
            [2, 1],
          ]);
          expect(await attemptTasks(a.id)).toHaveLength(1);
        });

        it('two kernels on one check: one asks and settles, the other has nothing to do', async () => {
          const requester = await newPrincipal();
          const { goalRunId } = await reported(requester, { state: 'running' });
          answering({ state: 'running' });
          const calls = observeClient.calls.length;
          const [due] = await dueOf(goalRunId);
          const both = await Promise.all(
            [1, 2].map(() => runAcceptanceCheck(checkDeps(ONCE), due as DueAcceptanceCheck)),
          );
          expect(both.sort()).toEqual(['passed', 'skipped']);
          expect(observeClient.calls).toHaveLength(calls + 1);
          expect(await evidenceOf(goalRunId)).toHaveLength(1);
        });

        it('only a person’s read has the two values, and what each has that the other does not', async () => {
          const requester = await newPrincipal();
          const { goalRunId } = await reported(
            requester,
            { names: ['a', 'b'] },
            { relation: 'same_set', reading: 'names', observed: 'items[].name' },
          );
          answering({ items: [{ name: 'b' }, { name: 'c' }] });
          await look(goalRunId);
          const read = async (comparedValues?: boolean) => {
            const view = await admin((client) =>
              readGoalAcceptance(client, workspaceId, goalRunId, { comparedValues }),
            );
            return view?.steps[0]?.rounds[0]?.checks[0];
          };
          const {
            kind: _kind,
            key: _key,
            ...declared
          } = compare({
            relation: 'same_set',
            reading: 'names',
            observed: 'items[].name',
          });
          expect(await read(true)).toMatchObject({
            compare: declared,
            compared: {
              reading: ['a', 'b'],
              observed: ['b', 'c'],
              onlyInReading: ['a'],
              onlyInObserved: ['c'],
            },
          });
          expect(await read()).toMatchObject({
            compare: declared,
            compared: null,
            status: 'failed',
            lastError: 'reading_differs',
          });
        });

        describe('the database settles it only on a look of its own, and judges the two again (goal/0030)', () => {
          /** In a transaction that is rolled back, with every guard on. */
          const tried = async (fn: (client: PoolClient) => Promise<unknown>): Promise<string> => {
            let said = 'taken';
            await admin(async (client) => {
              await client.query('savepoint before_it');
              try {
                await fn(client);
              } catch (err) {
                said = (err as Error).message;
              }
              await client.query('rollback to savepoint before_it');
            });
            return said;
          };
          const NO_LOOK =
            'step_acceptance_checks: a reading is held only to what the platform saw for this check — an Observation of this round and attempt, by the declared call and path';
          const WRONG =
            'step_acceptance_checks: a reading passes only when it is to what the platform saw as the plan says, and fails only when it is not';
          const NO_RELATION =
            'step_acceptance_checks: a reading and what the platform saw are compared only when the relation takes both';

          /** One goal, its check agreed by the kernel: each case copies its Observation, changed, and
           *  settles the same check, pending again, on the copy. */
          async function settled(
            said: Said = {},
            output: object = { state: 'x' },
            data: unknown = { state: 'x' },
          ) {
            const requester = await newPrincipal();
            const { goalRunId } = await reported(
              requester,
              output as Record<string, unknown>,
              said,
            );
            answering(data);
            await look(goalRunId);
            const row = await rowOf(goalRunId);
            await raw(
              `update step_acceptance_checks set status = 'pending', reading = null, settled_at = null,
                      observation_id = null, last_error = null
                where workspace_id = $1 and goal_run_id = $2`,
              [workspaceId, goalRunId],
            );
            return (
              status: 'passed' | 'failed' | 'unavailable',
              reading: unknown,
              change: { set?: Record<string, unknown>; drop?: readonly string[] } = {},
            ) =>
              tried(async (client) => {
                const copied = await client.query<{ id: string }>(
                  `insert into observations
                     (workspace_id, source_id, activity_id, content)
                   select workspace_id, source_id, activity_id,
                          (content - $3::text[]) || $4::jsonb
                     from observations where workspace_id = $1 and id = $2
                   returning id`,
                  [
                    workspaceId,
                    row?.observationId,
                    change.drop ?? [],
                    JSON.stringify(change.set ?? {}),
                  ],
                );
                await client.query(
                  `update step_acceptance_checks
                      set status = $3, reading = $4::jsonb, observation_id = $5, settled_at = now()
                    where workspace_id = $1 and goal_run_id = $2`,
                  [
                    workspaceId,
                    goalRunId,
                    status,
                    reading === undefined ? null : JSON.stringify(reading),
                    copied.rows[0]?.id,
                  ],
                );
              });
          }

          it('both ways: passed holds, failed does not', async () => {
            const settle = await settled();
            expect(await settle('passed', 'x')).toBe('taken');
            expect(await settle('failed', 'y')).toBe('taken');
            expect(await settle('passed', 'y')).toBe(WRONG);
            expect(await settle('failed', 'x')).toBe(WRONG);
          });

          it('a look of another check, round, attempt, step, goal, call or path is none; nor is one with a predicate, an absence or the reading in it', async () => {
            const settle = await settled();
            for (const set of [
              { purpose: 'acceptance_check' },
              { goalRunId: randomUUID() },
              { stepRunId: randomUUID() },
              { stepAttempt: 2 },
              { round: 2 },
              { checkKey: 'another' },
              { gatekeeperId: randomUUID() },
              { operation: 'svc.other' },
              { path: 'name' },
              { expect: null },
              { absent: { status: 404 } },
              { reading: 'x' },
            ]) {
              for (const [status, reading] of [
                ['passed', 'x'],
                ['failed', 'y'],
              ] as const) {
                expect(await settle(status, reading, { set }), JSON.stringify(set)).toBe(NO_LOOK);
              }
            }
          });

          it('values the relation does not take are neither agreed nor different', async () => {
            const equals = await settled();
            for (const [reading, value] of [
              [['x'], ['x']],
              [{ a: 1 }, { a: 1 }],
              ['x', null],
              ['x', ['x']],
            ]) {
              for (const status of ['passed', 'failed'] as const) {
                expect(await equals(status, reading, { set: { value } })).toBe(NO_RELATION);
              }
            }
            expect(await equals('failed', 'x', { drop: ['value'] })).toBe(NO_RELATION);
            const sets = await settled(
              { relation: 'same_set', reading: 'names', observed: 'items[].name' },
              { names: ['a'] },
              { items: [{ name: 'a' }] },
            );
            // `'["a"]' @> '"a"'` holds in PostgreSQL.
            expect(await sets('passed', ['a'], { set: { value: 'a' } })).toBe(NO_RELATION);
            expect(await sets('passed', [['a']], { set: { value: [['a']] } })).toBe(NO_RELATION);
            expect(await sets('passed', [true], { set: { value: [true] } })).toBe(NO_RELATION);
            expect(await sets('passed', ['a', 'a'], { set: { value: ['a'] } })).toBe('taken');
          });

          it('a reading is there exactly when it was compared', async () => {
            const settle = await settled();
            expect(await settle('unavailable', undefined)).toBe('taken');
            expect(await settle('unavailable', 'x')).toMatch(/step_acceptance_checks_shape/);
            expect(await settle('passed', undefined)).toMatch(
              /a reading and what the platform saw/,
            );
          });

          it('a row is opened as its step declares it, and what it declares never changes', async () => {
            const requester = await newPrincipal();
            const { goalRunId } = await reported(requester, { state: 'x' });
            expect(
              await tried((client) =>
                client.query(
                  `update step_acceptance_checks
                      set compare_check = jsonb_set(compare_check, '{relation}', '"same_set"')
                    where workspace_id = $1 and goal_run_id = $2`,
                  [workspaceId, goalRunId],
                ),
              ),
            ).toBe(
              'step_acceptance_checks: what a check verifies, and for which round, never changes',
            );
            const opened = (
              change: string,
              also: 'observation_check' | 'fact_check' | null = null,
            ) =>
              tried((client) =>
                client.query(
                  `insert into step_acceptance_checks
                     (workspace_id, goal_run_id, step_run_id, step_attempt, round, check_key,
                      plan_revision, kind, compare_check${also === null ? '' : `, ${also}`})
                   select workspace_id, goal_run_id, step_run_id, step_attempt, round + 1, check_key,
                          plan_revision, kind, ${change}${also === null ? '' : ", '{}'::jsonb"}
                     from step_acceptance_checks where workspace_id = $1 and goal_run_id = $2`,
                  [workspaceId, goalRunId],
                ),
              );
            expect(await opened('compare_check')).toBe('taken');
            expect(await opened(`jsonb_set(compare_check, '{observe,path}', '"name"')`)).toBe(
              "step_acceptance_checks: a check is one of its step's declared acceptance checks, as declared",
            );
            for (const also of ['observation_check', 'fact_check'] as const) {
              expect(await opened('compare_check', also), also).toMatch(
                /step_acceptance_checks_shape/,
              );
            }
          });

          it('agrees with the kernel’s own rule on every pair', async () => {
            const values: readonly (string | number | boolean | readonly (string | number)[])[] = [
              'a',
              '1',
              '',
              'é',
              'e\u0301',
              1,
              0,
              -0,
              1.5,
              1e21,
              0.1,
              0.30000000000000004,
              true,
              false,
              [],
              ['a'],
              ['a', 'a'],
              ['a', 'b'],
              ['b', 'a'],
              [1],
              ['1'],
              [1, '1'],
              [0],
              [-0],
            ];
            const pairs = values.flatMap((a) => values.map((b) => [a, b] as const));
            const rows = await admin(async (client) =>
              client.query<{ equal: boolean | null; same: boolean | null }>(
                `select goal_compared_agree('equals', p -> 0, p -> 1) as equal,
                        goal_compared_agree('same_set', p -> 0, p -> 1) as same
                   from jsonb_array_elements($1::jsonb) with ordinality t(p, n) order by n`,
                [JSON.stringify(pairs)],
              ),
            );
            const list = (value: unknown) => Array.isArray(value);
            pairs.forEach(([a, b], index) => {
              const at = JSON.stringify([a, b]);
              expect(rows.rows[index]?.equal, `equals ${at}`).toBe(
                list(a) || list(b) ? null : comparedValuesAgree('equals', a, b),
              );
              expect(rows.rows[index]?.same, `same_set ${at}`).toBe(
                list(a) && list(b) ? comparedValuesAgree('same_set', a, b) : null,
              );
            });
          });
        });
      });

      it('a step’s acceptance observation names a published observe-class Operation of an enabled gate, with params that carry no credential', async () => {
        const requester = await newPrincipal();
        let problems: readonly string[] = [];
        try {
          await proposeGoal(requester, [
            {
              key: 'a',
              acceptance: [
                { ...observe('a1'), check: { ...observe().check, operation: 'svc.missing' } },
                { ...observe('a2'), check: { ...observe().check, gatekeeperId: randomUUID() } },
                // OC-1: the call of a reading-compare check as well.
                {
                  kind: 'observe_compare',
                  key: 'a3',
                  reading: { path: 'state' },
                  observe: {
                    gatekeeperId: observe().check.gatekeeperId,
                    operation: 'svc.missing',
                    path: 'state',
                  },
                  relation: 'equals',
                },
              ],
              outputSchema: { type: 'object', properties: { state: { type: 'string' } } },
            },
          ]);
        } catch (err) {
          expect(err).toBeInstanceOf(GoalPlanValidationError);
          problems = (err as GoalPlanValidationError).problems;
        }
        expect(problems).toEqual([
          expect.stringMatching(
            /^step "a": acceptance\[0\] "a1": check: "svc\.missing" cannot be observed/,
          ),
          expect.stringMatching(
            /^step "a": acceptance\[1\] "a2": check: "svc\.status" cannot be observed/,
          ),
          'step "a": acceptance[2] "a3": observe: "svc.missing" cannot be observed (no_published_operation)',
        ]);
      });
    });

    describe('acceptance checks judged on a Fact of the graph (S11 GO4c, I-G5)', () => {
      const observeClient = new FakeObserveClient();
      const LINK = 'test.go4c.runs_on';
      const SERVED = 'test.go4c.served_by';
      const HOST = 'test.go4c.Host';
      let collector: string;
      let gateService: string;
      let collectorSource: string;
      let gateSource: string;
      let webId: string;
      let hostId: string;

      beforeAll(async () => {
        collector = randomUUID();
        gateService = randomUUID();
        await admin(async (client) => {
          for (const [id, name] of [
            [collector, 'collector'],
            [gateService, 'gatekeeper'],
          ] as const) {
            await client.query(
              `insert into principals (workspace_id, id, kind, role, display_name)
               values ($1, $2, 'service', 'member', $3)`,
              [workspaceId, id, name],
            );
          }
          const source = async (kind: string, owner: string) =>
            (
              await client.query<{ id: string }>(
                `insert into sources (workspace_id, kind, owner_principal_id, visibility)
                 values ($1, $2, $3, 'workspace') returning id`,
                [workspaceId, kind, owner],
              )
            ).rows[0]?.id as string;
          collectorSource = await source('test.go4c.collector', collector);
          gateSource = await source('gatekeeper', gateService);
          const object = async (type: string, name: string) =>
            (
              await client.query<{ id: string }>(
                `insert into objects (workspace_id, object_type, identity_key)
                 values ($1, $2, $3::jsonb) returning id`,
                [workspaceId, type, JSON.stringify({ name })],
              )
            ).rows[0]?.id as string;
          webId = await object('test.go4c.Service', 'web');
          hostId = await object(HOST, 'web-1');
        });
      });

      // A function: `webId` is set in `beforeAll`, after this block is collected.
      const factCheck = (key: string, linkType = LINK, expect?: unknown) => ({
        kind: 'fact_predicate' as const,
        key,
        fact: {
          linkType,
          source: { objectId: webId },
          target: { objectType: HOST, identity: { name: 'web-1' } },
          ...(expect ? { expect } : {}),
        },
      });
      const PORT_443 = { path: 'port', op: 'eq', value: 443 };

      /** An Observation of `sourceId` on an Activity of `kind` started by `principalId` with
       *  `metadata` — what `submit_observations` (a collector) or the gate's observe writes. */
      const observation = (
        client: PoolClient,
        seen: {
          readonly kind: string;
          readonly sourceId: string;
          readonly principalId: string;
          readonly metadata?: Record<string, unknown>;
        },
      ) =>
        startActivity(client, workspaceId, {
          kind: seen.kind,
          principalId: seen.principalId,
          metadata: seen.metadata ?? {},
        }).then(
          async (activity) =>
            [
              activity.id,
              (
                await client.query<{ id: string }>(
                  `insert into observations (workspace_id, source_id, activity_id, content)
                   values ($1, $2, $3, '{}'::jsonb) returning id`,
                  [workspaceId, seen.sourceId, activity.id],
                )
              ).rows[0]?.id as string,
            ] as const,
        );
      /** A collector's submission. */
      const collectorSeen = () => ({
        kind: 'ingest.submit_observations',
        sourceId: collectorSource,
        principalId: collector,
      });
      /** The gate's observe, called by the Worker of `taskId` (`null`: no Worker). */
      const gateSeen = (taskId: string | null) => ({
        kind: 'gatekeeper_observe',
        sourceId: gateSource,
        principalId: gateService,
        metadata: { triggeredByTaskId: taskId },
      });
      /** A Fact web → host of `linkType` with `properties`, as `seen` recorded it. */
      const recordFact = (
        linkType: string,
        properties: Record<string, unknown>,
        seen: Parameters<typeof observation>[1],
      ) =>
        admin(async (client) => {
          const [activityId, observationId] = await observation(client, seen);
          return (
            await client.query<{ id: string }>(
              `insert into links (workspace_id, link_type, source_object_id, target_object_id,
                 properties, epistemic_status, activity_id, asserted_by, observation_id)
               values ($1, $2, $3, $4, $5::jsonb, 'observed', $6, $7, $8) returning id`,
              [
                workspaceId,
                linkType,
                webId,
                hostId,
                JSON.stringify(properties),
                activityId,
                seen.principalId,
                observationId,
              ],
            )
          ).rows[0]?.id as string;
        });
      /** The Fact confirmed again, as `seen` recorded it — what a later run of a collector, or the
       *  gate's next observe, writes for a Fact it finds unchanged. */
      const reconfirm = (factId: string, seen: Parameters<typeof observation>[1]) =>
        admin(async (client) => {
          const [, observationId] = await observation(client, seen);
          await client.query(
            `update links set last_observation_id = $3, last_observed_at = now()
              where workspace_id = $1 and id = $2`,
            [workspaceId, factId, observationId],
          );
        });

      const by = (principalId: string) => ({ principalId, role: 'member' as const });
      const acceptanceOf = (goalRunId: string) =>
        admin((client) => readGoalAcceptance(client, workspaceId, goalRunId));
      const dueOf = async (goalRunId: string): Promise<readonly DueAcceptanceCheck[]> =>
        (await listDueAcceptanceChecks(pool, 1000)).filter((due) => due.goalRunId === goalRunId);
      /** Runs the attempt of the check `key` (the goal's, or a step's) now, its backoff skipped. */
      async function judgeNow(
        goalRunId: string,
        key: string,
        options: Parameters<typeof runAcceptanceCheck>[0]['options'] = {},
      ) {
        for (const table of ['goal_acceptance_checks', 'step_acceptance_checks']) {
          await raw(
            `update ${table} set next_attempt_at = now()
              where workspace_id = $1 and goal_run_id = $2 and check_key = $3 and status = 'pending'`,
            [workspaceId, goalRunId, key],
          );
        }
        const due = (await dueOf(goalRunId)).find((candidate) => candidate.checkKey === key);
        if (!due) throw new Error(`no check ${key} of ${goalRunId} is due`);
        return runAcceptanceCheck({ pool, gatekeeperClient: observeClient, options }, due);
      }
      const checkAudit = async (goalRunId: string, key: string) =>
        (await goalAudit(goalRunId))
          .filter(
            (row) =>
              (row.action === 'goal_run.acceptance_check' ||
                row.action === 'goal_run.step_acceptance_check') &&
              row.payload.checkKey === key,
          )
          .map((row) => row.payload);
      const pauseDetail = async (goalRunId: string) =>
        (await goalAudit(goalRunId)).filter((row) => row.action === 'goal_run.pause').at(-1)
          ?.payload.detail;
      const NO_FACT_SEEN = (key: string) =>
        `acceptance check ${key}: saw no Fact it may rest on (fact_not_observed) — none confirmed since the round opened by a collector, or by a gate this goal did not drive`;

      /** A confirmed run of one step `a` with the goal's `acceptance`, run until its step is done:
       *  verifying, its round opened. */
      async function verifyingGoal(requester: string, acceptance: readonly unknown[]) {
        const created = await asRequester(requester, (client) =>
          createGoalRun(client, workspaceId, {
            requesterId: requester,
            proposedBy: requester,
            statement: 'web runs on web-1',
            plan: { ...planOf([{ key: 'a' }]), acceptance },
            budget: BUDGET,
          }),
        );
        await asRequester(requester, (client) =>
          confirmGoalRun(client, workspaceId, {
            goalRunId: created.goalRunId,
            revision: 1,
            confirmedBy: requester,
          }),
        );
        await advance(created.goalRunId, requester);
        await takeCheckBaselines(pool, created.goalRunId);
        await advance(created.goalRunId, requester);
        await completeStep((await stepsOf(created.goalRunId)).a?.id as string, requester);
        expect(await advance(created.goalRunId, requester)).toMatchObject({
          status: 'verifying',
        });
        return { goalRunId: created.goalRunId, hints: created.hints };
      }

      it('achieved by check on a Fact: no gate is called — the Fact a collector confirmed since the round opened is the evidence, and the run completes', async () => {
        const requester = await newPrincipal();
        // What the collector saw before the goal was verified proves nothing about its outcome.
        const fact = await recordFact(LINK, { port: 443 }, collectorSeen());
        // RS2: it holds before the goal's work too, so the check says so.
        const { goalRunId, hints } = await verifyingGoal(requester, [
          { ...factCheck('runs', LINK, PORT_443), intent: 'hold' },
        ]);
        expect(hints).toEqual([]);
        expect(
          (await goalAudit(goalRunId)).find((row) => row.action === 'goal_run.acceptance_round')
            ?.payload,
        ).toMatchObject({ round: 1, checks: [{ key: 'runs', kind: 'fact_predicate' }] });

        const calls = observeClient.calls.length;
        expect(await judgeNow(goalRunId, 'runs')).toBe('retry');
        expect((await acceptanceOf(goalRunId))?.rounds[0]?.checks).toMatchObject([
          {
            checkKey: 'runs',
            kind: 'fact_predicate',
            status: 'pending',
            fact: factCheck('runs', LINK, PORT_443).fact,
            check: null,
            attempts: 1,
            lastError: 'fact_not_observed',
            factId: null,
            nextAttemptAt: expect.any(Date),
          },
        ]);

        await reconfirm(fact, collectorSeen());
        expect(await judgeNow(goalRunId, 'runs')).toBe('passed');
        expect(observeClient.calls).toHaveLength(calls);
        expect((await acceptanceOf(goalRunId))?.rounds[0]?.checks).toMatchObject([
          { checkKey: 'runs', status: 'passed', factId: fact, observationId: null },
        ]);
        expect(await checkAudit(goalRunId, 'runs')).toMatchObject([
          {
            outcome: 'retry',
            kind: 'fact_predicate',
            linkType: LINK,
            attempt: 1,
            code: 'fact_not_observed',
          },
          {
            outcome: 'passed',
            kind: 'fact_predicate',
            linkType: LINK,
            attempt: 2,
            factId: fact,
            evaluation: { outcome: 'satisfied' },
          },
        ]);

        expect(await advance(goalRunId, requester)).toMatchObject({ status: 'completed' });
        expect(await goalOf(goalRunId)).toMatchObject({
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
          outcomeDecisionId: null,
        });
      });

      // Legacy 704: the graph is read for the requester as every graph read is
      // (`operation-draft-visibility.ts`) — an Operation draft they may not see is no end of a Fact.
      it('an Operation draft the requester may not see is no end: a Fact on it is no evidence for them; a reviewer, who sees every draft, has the check judged on it', async () => {
        const EXPOSES = 'test.l704.exposes';
        const name = `l704-${randomUUID().slice(0, 8)}`;
        const proposer = await newPrincipal();
        const draft = await admin(
          async (client) =>
            (
              await client.query<{ id: string }>(
                `insert into objects (workspace_id, object_type, identity_key, properties)
                 values ($1, 'Operation', $2::jsonb, $3::jsonb) returning id`,
                [
                  workspaceId,
                  JSON.stringify({ name }),
                  JSON.stringify({
                    status: 'draft',
                    proposedBy: proposer,
                    proposedByKind: 'human',
                  }),
                ],
              )
            ).rows[0]?.id as string,
        );
        const check = {
          kind: 'fact_predicate' as const,
          key: 'exposed',
          fact: {
            linkType: EXPOSES,
            source: { objectId: webId },
            target: { objectType: 'Operation', identity: { name } },
          },
        };
        /** The collector sees web → the draft. */
        const seeExposed = () =>
          admin(async (client) => {
            const [activityId, observationId] = await observation(client, collectorSeen());
            return (
              await client.query<{ id: string }>(
                `insert into links (workspace_id, link_type, source_object_id, target_object_id,
                   properties, epistemic_status, activity_id, asserted_by, observation_id)
                 values ($1, $2, $3, $4, '{}'::jsonb, 'observed', $5, $6, $7) returning id`,
                [workspaceId, EXPOSES, webId, draft, activityId, collector, observationId],
              )
            ).rows[0]?.id as string;
          });

        // A member who did not propose it: the Fact the collector saw is not one they can see.
        const member = await newPrincipal();
        const forMember = await verifyingGoal(member, [check]);
        const fact = await seeExposed();
        expect(await judgeNow(forMember.goalRunId, 'exposed')).toBe('retry');
        expect((await acceptanceOf(forMember.goalRunId))?.rounds[0]?.checks).toMatchObject([
          { checkKey: 'exposed', status: 'pending', lastError: 'fact_not_observed', factId: null },
        ]);

        // A builder sees every draft: the same Fact, confirmed since their round opened, is evidence.
        const builder = await newPrincipal('builder');
        const held = { ...check, intent: 'hold' };
        const forBuilder = await verifyingGoal(builder, [held]);
        await reconfirm(fact, collectorSeen());
        expect(await judgeNow(forBuilder.goalRunId, 'exposed')).toBe('passed');
        expect((await acceptanceOf(forBuilder.goalRunId))?.rounds[0]?.checks).toMatchObject([
          { checkKey: 'exposed', status: 'passed', factId: fact },
        ]);

        // By id, read with the requester's role when it is judged (#493's P3 on #1146): a builder
        // names the draft by its id, then is made a member before the check is judged — the
        // draft is no end for them any more.
        const demoted = await newPrincipal('builder');
        const byId = {
          ...held,
          fact: { ...check.fact, target: { objectId: draft } },
        };
        const forDemoted = await verifyingGoal(demoted, [byId]);
        await admin((client) =>
          client.query(
            "update principals set role = 'member' where workspace_id = $1 and id = $2",
            [workspaceId, demoted],
          ),
        );
        await reconfirm(fact, collectorSeen());
        expect(await judgeNow(forDemoted.goalRunId, 'exposed')).toBe('retry');
        expect((await acceptanceOf(forDemoted.goalRunId))?.rounds[0]?.checks).toMatchObject([
          { checkKey: 'exposed', status: 'pending', lastError: 'fact_not_observed', factId: null },
        ]);
      });

      it('seen and false is not unseen: a Fact that does not satisfy the predicate fails its check on it; one recorded through the requester’s own Source is never seen — unavailable, and the pause tells the two apart', async () => {
        const requester = await newPrincipal();
        const ownSource = (
          await raw<{ id: string }>(
            `insert into sources (workspace_id, kind, owner_principal_id, visibility)
             values ($1, 'test.go4c.collector', $2, 'workspace') returning id`,
            [workspaceId, requester],
          )
        )[0]?.id as string;
        const { goalRunId } = await verifyingGoal(requester, [
          { ...factCheck('port', LINK, PORT_443), intent: 'hold' },
          factCheck('served', SERVED),
        ]);
        const seenFalse = await recordFact(LINK, { port: 80 }, collectorSeen());
        // What a Worker acting for the requester could submit: through a Source the requester owns.
        await recordFact(
          SERVED,
          {},
          { ...collectorSeen(), sourceId: ownSource, principalId: requester },
        );

        const options = { maxAttempts: 2, backoffMs: () => 60_000 };
        expect(await judgeNow(goalRunId, 'port', options)).toBe('retry');
        expect(await judgeNow(goalRunId, 'served', options)).toBe('retry');
        expect(await judgeNow(goalRunId, 'port', options)).toBe('failed');
        expect(await judgeNow(goalRunId, 'served', options)).toBe('unavailable');
        const checks = (await acceptanceOf(goalRunId))?.rounds[0]?.checks;
        expect(checks?.find((check) => check.checkKey === 'port')).toMatchObject({
          status: 'failed',
          factId: seenFalse,
          lastError: 'predicate_unsatisfied',
        });
        expect(checks?.find((check) => check.checkKey === 'served')).toMatchObject({
          status: 'unavailable',
          factId: null,
          lastError: 'fact_not_observed',
        });
        expect((await checkAudit(goalRunId, 'port')).at(-1)).toMatchObject({
          outcome: 'failed',
          factId: seenFalse,
          code: 'predicate_unsatisfied',
          evaluation: { outcome: 'unsatisfied' },
        });
        expect((await checkAudit(goalRunId, 'served')).at(-1)).toMatchObject({
          outcome: 'unavailable',
          code: 'fact_not_observed',
        });
        expect((await checkAudit(goalRunId, 'served')).at(-1)).not.toHaveProperty('factId');

        await advance(goalRunId, requester);
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
          outcome: null,
        });
        const detail = await pauseDetail(goalRunId);
        expect(detail).toContain(
          'acceptance check port: the Fact it saw did not satisfy the predicate',
        );
        expect(detail).toContain(NO_FACT_SEEN('served'));

        // Declared achieved on the requester's word over both: each named with what it saw.
        const ended = await asRequester(requester, (client) =>
          endGoalRun(client, workspaceId, { goalRunId, actor: by(requester), outcome: 'achieved' }),
        );
        expect(ended.overriddenChecks).toEqual([
          {
            checkKey: 'port',
            kind: 'fact_predicate',
            round: 1,
            status: 'failed',
            observationId: null,
            factId: seenFalse,
            lastError: 'predicate_unsatisfied',
          },
          {
            checkKey: 'served',
            kind: 'fact_predicate',
            round: 1,
            status: 'unavailable',
            observationId: null,
            factId: null,
            lastError: 'fact_not_observed',
          },
        ]);
      });

      /** A running goal: step `a` declares `acceptance`, `b` follows it; `a`'s attempt 1 has done
       *  its work and waits on its checks. */
      async function stepAwaitingChecks(requester: string, acceptance: readonly unknown[]) {
        const goalRunId = await startGoal(requester, [
          { key: 'a', acceptance },
          { key: 'b', dependsOn: ['a'] },
        ]);
        await advance(goalRunId, requester);
        const a = (await stepsOf(goalRunId)).a as StepRunRow;
        await completeStep(a.id, requester);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'waiting',
          waitingReason: 'acceptance',
        });
        return { goalRunId, a };
      }

      it('a step’s fact check: the gate observe its own Worker called proves nothing — the step waits acceptance_unavailable; an observe no Worker of the goal called does, and a resume verifies it without redoing the work', async () => {
        const requester = await newPrincipal();
        const { goalRunId, a } = await stepAwaitingChecks(requester, [factCheck('runs')]);
        const [attempt] = await attemptTasks(a.id);
        const fact = await recordFact(LINK, {}, gateSeen(attempt?.id as string));

        expect(await judgeNow(goalRunId, 'runs', { maxAttempts: 1 })).toBe('unavailable');
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'waiting',
          waitingReason: 'acceptance_unavailable',
          failureCategory: null,
        });
        expect(await goalOf(goalRunId)).toMatchObject({
          status: 'paused',
          pauseReason: 'needs_decision',
        });
        expect(await pauseDetail(goalRunId)).toBe(
          `step a: attempt 1: ${NO_FACT_SEEN('runs')}; resume the run to verify the step again, revise the plan or cancel`,
        );
        expect(
          (await stepAudit(goalRunId))
            .filter((row) => row.resource_id === a.id && row.action === 'step_run.wait')
            .at(-1)?.payload,
        ).toMatchObject({ waitingReason: 'acceptance_unavailable', unavailableChecks: ['runs'] });

        // A person's observe of the gate confirms the same Fact: evidence.
        await reconfirm(fact, gateSeen(null));
        await asRequester(requester, (client) =>
          resumeGoalRun(client, workspaceId, { goalRunId, actor: by(requester) }),
        );
        await advance(goalRunId, requester);
        // The round opened after the observe: the observe proves nothing for it.
        expect(await judgeNow(goalRunId, 'runs', { maxAttempts: 2, backoffMs: () => 60_000 })).toBe(
          'retry',
        );
        await reconfirm(fact, gateSeen(null));
        expect(await judgeNow(goalRunId, 'runs')).toBe('passed');
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'succeeded',
          attemptCount: 1,
        });
        expect(await attemptTasks(a.id)).toHaveLength(1);
        expect((await stepsOf(goalRunId)).b?.status).toBe('running');
      });

      it('a step’s fact check that sees its Fact false fails the step verification_failed, on that Fact', async () => {
        const requester = await newPrincipal();
        const { goalRunId, a } = await stepAwaitingChecks(requester, [
          factCheck('port', LINK, PORT_443),
        ]);
        const fact = await recordFact(LINK, { port: 80 }, collectorSeen());
        expect(await judgeNow(goalRunId, 'port', { maxAttempts: 1 })).toBe('failed');
        expect(
          await admin((client) => listStepAcceptanceChecks(client, workspaceId, goalRunId)),
        ).toMatchObject([{ status: 'failed', factId: fact, lastError: 'predicate_unsatisfied' }]);
        await advance(goalRunId, requester);
        expect((await stepsOf(goalRunId)).a).toMatchObject({
          status: 'failed',
          failureCategory: 'verification_failed',
          waitingReason: null,
        });
        expect(await pauseDetail(goalRunId)).toBe(
          'step a: attempt 1: acceptance check port: the Fact it saw did not satisfy the predicate; retry the step (its work is done again), revise the plan or cancel',
        );
        expect((await stepsOf(goalRunId)).a?.id).toBe(a.id);
      });

      it('a plan’s fact check names Objects that exist, by id', async () => {
        const requester = await newPrincipal();
        const missing = randomUUID();
        let problems: readonly string[] = [];
        try {
          await proposeGoal(requester, [
            {
              key: 'a',
              acceptance: [
                {
                  ...factCheck('runs'),
                  fact: { ...factCheck('runs').fact, source: { objectId: missing } },
                },
              ],
            },
          ]);
        } catch (err) {
          expect(err).toBeInstanceOf(GoalPlanValidationError);
          problems = (err as GoalPlanValidationError).problems;
        }
        expect(problems).toEqual([
          `step "a": acceptance[0] "runs": fact: the source Object ${missing} does not exist in this workspace`,
        ]);
      });
    });
  },
);
