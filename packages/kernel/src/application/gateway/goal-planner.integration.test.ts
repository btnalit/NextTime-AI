import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DecidePlanRevisionResultWireSchema,
  type GoalDetailWire,
  GoalDetailWireSchema,
  type GoalPlannerMode,
  type HandleClaims,
  type Operation,
  type OutputSchema,
  PLANNER_OUTPUT_SCHEMA,
  type PlanHint,
  PlanRevisionWireSchema,
  type Role,
  stepAdmissionOf,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { newConnectionSecretSalt } from '../../adapters/gatekeeper-client/connection-secret.js';
import type { GatekeeperClient } from '../../adapters/gatekeeper-client/index.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
  TaskSupervisorStatus,
} from '../../adapters/supervisor-client/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
import {
  importManifest,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { listDueAcceptanceChecks, runAcceptanceCheck } from '../goal/acceptance-check.js';
import { stepsFailedOnReading } from '../goal/acceptance-checks.js';
import { advanceGoalRun } from '../goal/advance.js';
import { takeCheckBaselines } from '../goal/fake-check-baselines.js';
import { createGoalRun } from '../goal/index.js';
import { nestedProblem } from '../goal/plan.js';
import { PLANNER_OUTPUT_PREVIEW_CHARS, PLANNER_WORKERS_MAX_BYTES } from '../goal/planner.js';
import { adoptRevision, checkRevisionCandidate } from '../goal/revise.js';
import { lockGoalRun } from '../goal/service.js';
import { PLANNER_HANDLE_CAPABILITIES, PLANNER_MIN_TOKEN_BUDGET } from '../task/index.js';
import { failTaskAndReapWorkerRuns } from '../task/lifecycle.js';
import { findGoalPlannerFamily } from '../task/planning-task.js';
import { ensureReviewerDefinition, loadReviewerTemplate } from '../task/review-task.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { PRESENCE_TTL_MS, setCredentialPresenceDeps } from './credential-presence.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for S11 GO9a: the goal planner
 * proposing a revision of a paused run for its requester (`application/goal/planner.ts`, phase P of
 * `advance.ts`), and the requester deciding about it (`decide_plan_revision`, `decide.ts`) — through
 * the capability gateway as the console and the planner's Worker call it, with an in-memory
 * supervisor and the planner's report written by the test (no model runs).
 *
 * What the plan asked tests for (go9-default-plan.md §5): a failed step opens a round whose
 * proposal, accepted with a resume, takes the goal another way to done; a proposal on an older
 * revision is refused; the requester revising first drops the planner's work; a cancel stops the
 * planner's Task; a report the platform refuses keeps the run at `needs_decision` and says why;
 * only the requester decides, and not resume while an owner holds the run; the planner's Handle
 * reaches nothing but its own Task.
 *
 * Every run this file moves is left with no `next_tick_at`, so no advancer of another file claims
 * it; the advances a test needs are driven by hand.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 400_000, maxSteps: 10, maxRevisions: 3, maxWallClockSeconds: 3600 };

function humanCaller(workspaceId: string, principalId: string, role: Role): ResolvedCaller {
  return {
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
  };
}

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
      ip: '198.51.100.29',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.29' };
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

async function refusal(call: Promise<unknown>) {
  let thrown: unknown;
  try {
    await call;
  } catch (err) {
    thrown = err;
  }
  if (thrown === undefined) throw new Error('expected the call to be refused');
  return mapCapabilityError(thrown);
}

async function dbRefusal(write: Promise<unknown>): Promise<string> {
  try {
    await write;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('expected the database to refuse the write');
}

describe.runIf(DATABASE_URL !== undefined)(
  'goal planner — S11 GO9a (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let worker: { definitionId: string; version: number };
    let otherWorker: { definitionId: string; version: number };
    const supervisor = new FakeTaskSupervisorClient();
    const roles = new Map<string, Role>();

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });
    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        return (await client.query(sql, [...params])).rows as T[];
      });
    const asApp = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);

    async function newPrincipal(role: Role): Promise<string> {
      const id = randomUUID();
      await admin((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', $3, $4)`,
          [workspaceId, id, role, `${role}-${id.slice(0, 8)}`],
        ),
      );
      roles.set(id, role);
      return id;
    }

    const human = (principalId: string) =>
      humanCaller(workspaceId, principalId, roles.get(principalId) ?? 'member');

    const parkGoal = (goalRunId: string) =>
      raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);

    async function call(caller: ResolvedCaller, name: string, params: Record<string, unknown>) {
      try {
        return await dispatchCapability({ pool }, caller, name, params);
      } finally {
        if (typeof params.goalRunId === 'string') await parkGoal(params.goalRunId);
      }
    }

    async function advanceOnce(goalRunId: string, requesterId: string) {
      const outcome = await advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId },
      );
      await parkGoal(goalRunId);
      return outcome;
    }

    const planOf = (steps: readonly { key: string; worker?: typeof worker }[]) => ({
      steps: steps.map((step) => ({
        key: step.key,
        worker: step.worker ?? worker,
        input: { step: step.key },
        maxAttempts: 1,
      })),
    });

    /** Proposed, confirmed (with the planner's leave in mode `planner` unless it is false) and
     *  started. */
    async function startGoal(
      requesterId: string,
      planner: GoalPlannerMode | false = 'propose',
      plan: Record<string, unknown> = planOf([{ key: 'renew' }]),
    ) {
      const created = await asApp(requesterId, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId,
          proposedBy: requesterId,
          statement: 'renew the certificate of the site',
          plan,
          budget: BUDGET,
        }),
      );
      const goalRunId = created.goalRunId;
      await call(human(requesterId), 'confirm_goal', {
        goalRunId,
        revision: 1,
        ...(planner ? { planner } : {}),
      });
      await advanceOnce(goalRunId, requesterId);
      if ((await takeCheckBaselines(pool, goalRunId)).length > 0) {
        await advanceOnce(goalRunId, requesterId);
      }
      return goalRunId;
    }

    async function liveStep(goalRunId: string, key: string) {
      const [row] = await raw<{ id: string; status: string; attempt_count: number }>(
        `select id, status, attempt_count from step_runs
          where workspace_id = $1 and goal_run_id = $2 and step_key = $3
            and status <> 'superseded'`,
        [workspaceId, goalRunId, key],
      );
      if (!row) throw new Error(`no live step ${key}`);
      return row;
    }

    async function lastAttempt(stepRunId: string) {
      const [row] = await raw<{ id: string; status: string }>(
        `select id, status from tasks where workspace_id = $1 and step_run_id = $2
          order by step_attempt desc limit 1`,
        [workspaceId, stepRunId],
      );
      if (!row) throw new Error(`step ${stepRunId} has no attempt`);
      return row;
    }

    const loseTask = (taskId: string, requesterId: string) =>
      failTaskAndReapWorkerRuns(
        { pool, privateKey, supervisorClient: supervisor },
        workspaceId,
        requesterId,
        taskId,
        'spawn_lost',
      );

    /** Started, its one step's only attempt lost: paused `needs_decision`, a round opened. */
    async function failedForPerson(
      requesterId: string,
      planner: GoalPlannerMode | false = 'propose',
    ) {
      const goalRunId = await startGoal(requesterId, planner);
      const step = await liveStep(goalRunId, 'renew');
      await loseTask((await lastAttempt(step.id)).id, requesterId);
      await advanceOnce(goalRunId, requesterId);
      return { goalRunId, step };
    }

    const goalRow = async (goalRunId: string) => {
      const [row] = await raw<{
        status: string;
        pause_reason: string | null;
        current_revision: number | null;
      }>(
        `select status, pause_reason, current_revision from goal_runs
          where workspace_id = $1 and id = $2`,
        [workspaceId, goalRunId],
      );
      if (!row) throw new Error(`goal run ${goalRunId} is gone`);
      return row;
    };

    const rounds = (goalRunId: string) =>
      raw<{
        id: string;
        status: string;
        revision: number | null;
        outcome_reason: string | null;
        detail: string | null;
        step_attempt: number;
      }>(
        `select id, status, revision, outcome_reason, detail, step_attempt
           from goal_planning_rounds where workspace_id = $1 and goal_run_id = $2
          order by created_at`,
        [workspaceId, goalRunId],
      );

    async function plannerTask(roundId: string) {
      const [row] = await raw<{
        id: string;
        status: string;
        purpose: string;
        observe_scope: string[] | null;
        on_behalf_of: string;
        output_schema: unknown;
        input: Record<string, unknown>;
        step_run_id: string | null;
      }>(
        `select id, status, purpose, observe_scope, on_behalf_of, output_schema, input,
                step_run_id
           from tasks where workspace_id = $1 and planning_round_id = $2`,
        [workspaceId, roundId],
      );
      if (!row) throw new Error(`round ${roundId} has no Task`);
      return row;
    }

    /** The planner's Worker, as its Handle calls the gateway. */
    async function workerOf(taskId: string): Promise<ResolvedCaller> {
      const [row] = await raw<{
        session_id: string;
        jti: string;
        on_behalf_of: string;
        scope: HandleClaims['scope'];
        expires_at: Date;
      }>(
        `select wr.session_id, h.jti, h.on_behalf_of, h.scope, h.expires_at
           from worker_runs wr
           join capability_handles h
             on h.workspace_id = wr.workspace_id and h.session_id = wr.session_id
          where wr.workspace_id = $1 and wr.task_id = $2
          order by wr.started_at desc limit 1`,
        [workspaceId, taskId],
      );
      if (!row) throw new Error(`no WorkerRun Handle for Task ${taskId}`);
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: row.session_id,
          obo: row.on_behalf_of,
          scope: row.scope,
          jti: row.jti,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(new Date(row.expires_at).getTime() / 1000),
        },
      };
    }

    const report = async (taskId: string, output: Record<string, unknown>) =>
      dispatchCapability({ pool }, await workerOf(taskId), 'report_task_result', {
        summary: 'planned',
        output,
      });

    const getGoal = async (goalRunId: string, by: string): Promise<GoalDetailWire> =>
      GoalDetailWireSchema.parse(await call(human(by), 'get_goal', { goalRunId }));

    /** The plan the requester reads, its one step given another Worker under a new key. */
    const reroute = (goal: GoalDetailWire) => ({
      ...goal.planRevision.plan,
      steps: [
        { key: 'renew-other', worker: otherWorker, input: { step: 'renew' }, maxAttempts: 1 },
      ],
    });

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
            'go9a-goal-planner',
          ]);
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
      roles.set(ownerId, 'owner');
      const publish = async (prompt: string) => {
        const proposed = await asApp(ownerId, (client) =>
          proposeWorkerDefinition(client, workspaceId, ownerId, {
            origin: 'human',
            kind: 'worker',
            definition: { systemPrompt: prompt },
          }),
        );
        await asApp(ownerId, (client) =>
          publishWorkerDefinition(client, workspaceId, ownerId, {
            definitionId: proposed.id,
            version: proposed.version,
          }),
        );
        return { definitionId: proposed.id, version: proposed.version };
      };
      worker = await publish('You renew a certificate one way.');
      otherWorker = await publish('You renew a certificate another way.');
    });

    afterAll(async () => {
      await raw(
        `update goal_runs set status = 'cancelled', pause_reason = null, paused_by = null,
                paused_by_authority = null, ended_at = now(), next_tick_at = null
          where workspace_id = $1 and status not in ('completed', 'cancelled', 'failed')`,
        [workspaceId],
      );
      await pool.end();
    });

    // -------------------------------------------------------------------------------------------

    it('a step failing for a person opens a round; the planner Task reads only its own Task, has no egress, observes nothing', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId, step } = await failedForPerson(requester);
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
      const [round, ...more] = await rounds(goalRunId);
      expect(more).toEqual([]);
      expect(round).toMatchObject({ status: 'running', step_attempt: 1, revision: null });
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      expect(task).toMatchObject({
        status: 'running',
        purpose: 'planning',
        observe_scope: [],
        on_behalf_of: requester,
        output_schema: PLANNER_OUTPUT_SCHEMA,
        step_run_id: null,
      });
      expect(task.input).toMatchObject({
        kind: 'goal_planning',
        basedOnRevision: 1,
        failedStep: { key: 'renew', attempt: 1, failureCategory: 'transient' },
      });
      expect((task.input.workers as { definitionId: string }[]).map((w) => w.definitionId)).toEqual(
        expect.arrayContaining([worker.definitionId, otherWorker.definitionId]),
      );
      const spawned = supervisor.spawnCalls.find((input) => input.taskId === task.id);
      expect(spawned?.egressDenyAll).toBe(true);
      // Legacy 697: and pi's built-in tools only read files, as a reviewer's do; the failed
      // step's Worker kept every one.
      expect(spawned?.builtinTools).toBe('read_only');
      const others = supervisor.spawnCalls.filter((input) => input.taskId !== task.id);
      expect(others.length).toBeGreaterThan(0);
      expect(others.map((input) => input.builtinTools)).toEqual(others.map(() => undefined));

      const planner = await workerOf(task.id);
      if (planner.channel !== 'handle') throw new Error('not a Handle');
      expect(new Set(planner.claims.scope.capabilities)).toEqual(
        new Set(PLANNER_HANDLE_CAPABILITIES),
      );
      // Nothing beyond its own Task: no Worker, no action, no read of the graph or of the goal.
      for (const [name, params] of [
        ['invoke_worker', { definitionId: worker.definitionId, input: {} }],
        ['get_goal', { goalRunId }],
        ['list_tasks', {}],
      ] as const) {
        expect((await refusal(dispatchCapability({ pool }, planner, name, params))).status).toBe(
          403,
        );
      }
      // Legacy 1150: get_task answers it for its own Task, not for the attempt it plans around —
      // the requester's, whom it acts for, and theirs to read.
      const [failed] = await raw<{ id: string }>(
        'select id from tasks where workspace_id = $1 and step_run_id = $2 and step_attempt = 1',
        [workspaceId, step.id],
      );
      if (!failed) throw new Error('no failed attempt');
      const asPlanner = await dispatchCapability({ pool }, planner, 'get_task', {
        taskId: task.id,
      });
      expect(asPlanner).toEqual(expect.objectContaining({ id: task.id }));
      // C-038: the planner reads no goal, so its Task does not name one; its requester's read does,
      // with the revision it plans on and no step.
      expect(asPlanner).not.toHaveProperty('goalRun');
      expect(await call(human(requester), 'get_task', { taskId: task.id })).toEqual(
        expect.objectContaining({ id: task.id, goalRun: { goalRunId, planRevision: 1 } }),
      );
      expect(
        (await refusal(dispatchCapability({ pool }, planner, 'get_task', { taskId: failed.id })))
          .status,
      ).toBe(404);
      expect(await call(human(requester), 'get_task', { taskId: failed.id })).toEqual(
        expect.objectContaining({ id: failed.id }),
      );
      // A second advance opens nothing more for the same failed attempt.
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toHaveLength(1);
      expect((await liveStep(goalRunId, 'renew')).id).toBe(step.id);
    });

    it("S11 GO17: the planner's input holds the requester's own earlier goals of the same kind, as records", async () => {
      const requester = await newPrincipal('member');
      const someoneElse = await newPrincipal('member');
      // Its plan is too long to give whole; what it says of a field left empty stays as read.
      const plan = {
        steps: [
          {
            ...planOf([{ key: 'renew' }]).steps[0],
            input: { password: null, installedHosts: 'h'.repeat(PLANNER_OUTPUT_PREVIEW_CHARS) },
          },
        ],
      };
      /** An ended goal of `by` whose one step ran `worker` — the write paths are other files'. */
      const ended = async (by: string, outcome: string, basis: string) => {
        const [row] = await raw<{ id: string }>(
          `insert into goal_runs (workspace_id, status, outcome, outcome_basis, on_behalf_of,
             statement, current_revision, confirmed_at, budget_max_tokens, budget_max_steps,
             budget_max_revisions, budget_max_wall_clock_seconds, ended_at)
           values ($1, 'completed', $2, $3, $4, 'renew the certificate last time', 1, now(),
                   100000, 10, 3, 3600, now()) returning id`,
          [workspaceId, outcome, basis, by],
        );
        const id = row?.id as string;
        await raw(
          `insert into plan_revisions (workspace_id, goal_run_id, revision, status, plan,
             proposed_by, decided_by, decided_at)
           values ($1, $2, 1, 'accepted', $3, $4, $4, now())`,
          [workspaceId, id, JSON.stringify(plan), by],
        );
        await raw(
          `insert into step_runs (workspace_id, goal_run_id, step_key, introduced_in_revision,
             status, attempt_count, ended_at)
           values ($1, $2, 'renew', 1, 'succeeded', 1, now())`,
          [workspaceId, id],
        );
        return id;
      };
      const first = await ended(requester, 'achieved', 'verified_by_check');
      const notMine = await ended(someoneElse, 'not_achieved', 'requester');

      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const input = (await plannerTask(round.id)).input as {
        precedents: { goalRunId: string; match: string; polarity: string; plan: unknown }[];
      };
      expect(input.precedents.map((precedent) => precedent.goalRunId)).toEqual([first]);
      expect(input.precedents[0]).toMatchObject({
        match: 'worker',
        polarity: 'positive',
        outcome: 'achieved',
        outcomeBasis: 'verified_by_check',
        steps: [{ key: 'renew', status: 'succeeded' }],
      });
      const tried = input.precedents[0]?.plan as { cutShort: boolean; json: string };
      expect(tried.cutShort).toBe(true);
      expect(tried.json).toContain('{"password":null,"installedHosts":"hhh');
      expect(JSON.stringify(input.precedents)).not.toContain(notMine);
      expect(input.precedents.map((precedent) => precedent.goalRunId)).not.toContain(goalRunId);

      // S11 GO17b: its report cites only precedents its input gave it, and only with a revision.
      const task = await plannerTask(round.id);
      const goal = await getGoal(goalRunId, requester);
      const cite = (precedents: unknown, decision = 'revise') =>
        report(task.id, {
          decision,
          ...(decision === 'revise' ? { plan: reroute(goal) } : {}),
          precedents,
          reason: 'The other Worker renewed it the last time.',
        });
      for (const [precedents, place, message] of [
        [[notMine], 'output.precedents.0', 'is not one of the precedents your input gives'],
        [[first, first], 'output.precedents.1', 'is cited a second time'],
        [[goalRunId], 'output.precedents.0', 'a goal is never its own precedent'],
        [['not-an-id'], 'output.precedents.0', ''],
      ] as const) {
        const refused = await refusal(cite(precedents));
        expect(refused).toMatchObject({ status: 400 });
        const problems = JSON.stringify(refused.details);
        expect(problems).toContain(place);
        expect(problems).toContain(message);
      }
      const noRevision = JSON.stringify((await refusal(cite([first], 'no_revision'))).details);
      expect(noRevision).toContain('precedents are given with decision revise, and only then');
      expect((await plannerTask(round.id)).status).toBe('running');

      await cite([first]);
      await advanceOnce(goalRunId, requester);
      const proposed = await getGoal(goalRunId, requester);
      expect(proposed.revisions.at(-1)).toMatchObject({
        revision: 2,
        proposer: 'planner',
        citedPrecedents: [
          {
            goalRunId: first,
            statement: 'renew the certificate last time',
            outcome: 'achieved',
            outcomeBasis: 'verified_by_check',
            polarity: 'positive',
          },
        ],
      });
      // Revision 1, the requester's, cites nothing.
      expect(proposed.revisions[0]?.citedPrecedents).toEqual([]);
      const [audit] = await raw<{ payload: Record<string, unknown> }>(
        `select payload from audit_records
          where workspace_id = $1 and action = 'plan_revision.propose'
            and payload ->> 'goalRunId' = $2`,
        [workspaceId, goalRunId],
      );
      expect(audit?.payload).toMatchObject({ proposer: 'planner', citedPrecedents: [first] });
    });

    it('the planner proposes another Worker; the requester accepts and resumes; the goal reaches done the other way', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      const before = await getGoal(goalRunId, requester);
      expect(before.planner).toBe('propose');
      expect(before.planningRounds).toMatchObject([
        { id: round.id, status: 'running', stepKey: 'renew', taskId: task.id },
      ]);

      await report(task.id, {
        decision: 'revise',
        plan: reroute(before),
        reason: 'The first Worker lost its run twice; the other Worker renews the same way.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'proposed', revision: 2 }]);
      const proposed = await getGoal(goalRunId, requester);
      expect(proposed.status).toBe('paused');
      expect(proposed.currentRevision).toBe(1);
      expect(proposed.revisions.at(-1)).toMatchObject({
        revision: 2,
        status: 'proposed',
        proposer: 'planner',
        basedOnRevision: 1,
      });
      // The owner reads it, but does not decide it — the planner acts for the requester.
      expect(
        await refusal(
          call(human(ownerId), 'decide_plan_revision', {
            goalRunId,
            revision: 2,
            decision: 'accept',
          }),
        ),
      ).toMatchObject({ status: 403 });

      const decided = DecidePlanRevisionResultWireSchema.parse(
        await call(human(requester), 'decide_plan_revision', {
          goalRunId,
          revision: 2,
          decision: 'accept',
          resume: true,
        }),
      );
      expect(decided).toMatchObject({
        goalRunId,
        status: 'running',
        changed: true,
        revision: 2,
        decision: 'accept',
        resumed: true,
      });
      expect(decided.supersededStepRunIds).toHaveLength(1);
      expect(decided.createdStepRunIds).toHaveLength(1);
      // The same decision again changes nothing.
      expect(
        await call(human(requester), 'decide_plan_revision', {
          goalRunId,
          revision: 2,
          decision: 'accept',
        }),
      ).toMatchObject({ changed: false });

      await advanceOnce(goalRunId, requester);
      const step = await liveStep(goalRunId, 'renew-other');
      const attempt = await lastAttempt(step.id);
      await dispatchCapability({ pool }, await workerOf(attempt.id), 'report_task_result', {
        summary: 'renewed',
      });
      await advanceOnce(goalRunId, requester);
      // The plan has no check of its own: the requester confirms what they asked for.
      expect((await goalRow(goalRunId)).status).toBe('verifying');
      expect((await liveStep(goalRunId, 'renew-other')).status).toBe('succeeded');
      await call(human(requester), 'confirm_goal_acceptance', { goalRunId });
      await advanceOnce(goalRunId, requester);
      const done = await getGoal(goalRunId, requester);
      expect(done.status).toBe('completed');
      expect(done.revisions.at(-1)).toMatchObject({
        revision: 2,
        status: 'accepted',
        proposer: 'planner',
        decidedBy: requester,
      });
    });

    it('a report the platform refuses keeps the Task open with each place named; a no_revision report leaves the run waiting for the requester', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      const goal = await getGoal(goalRunId, requester);

      // A Worker that is not published: the plan check names the place.
      const unknown = await refusal(
        report(task.id, {
          decision: 'revise',
          plan: {
            ...goal.planRevision.plan,
            steps: [
              {
                key: 'renew-x',
                worker: { definitionId: randomUUID(), version: 1 },
                input: { step: 'renew' },
              },
            ],
          },
          reason: 'try a Worker nobody published',
        }),
      );
      expect(unknown).toMatchObject({ status: 400, code: 'invalid_params' });
      expect(JSON.stringify(unknown.details)).toContain('output.plan');
      // Facts are not the planner's to report.
      expect(
        await refusal(
          dispatchCapability({ pool }, await workerOf(task.id), 'report_task_result', {
            summary: 'planned',
            output: { decision: 'no_revision', reason: 'nothing helps' },
            facts: [{ subject: 'x', predicate: 'y', object: 'z' }],
          }),
        ),
      ).toMatchObject({ status: 400 });
      expect((await plannerTask(round.id)).status).toBe('running');

      await report(task.id, {
        decision: 'no_revision',
        reason: 'The certificate authority refuses the domain; a person has to fix the DNS record.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toMatchObject([
        { status: 'no_revision', detail: expect.stringContaining('fix the DNS record') },
      ]);
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toHaveLength(1);
    });

    it('the requester revising first drops the round; a proposal on an older revision is refused', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      const goal = await getGoal(goalRunId, requester);

      // The planner proposes; before the requester decides, they revise the plan themselves.
      await report(task.id, { decision: 'revise', plan: reroute(goal), reason: 'another Worker' });
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'proposed', revision: 2 }]);
      await call(human(requester), 'revise_goal', {
        goalRunId,
        basedOnRevision: 1,
        plan: {
          ...goal.planRevision.plan,
          steps: [{ key: 'renew-mine', worker, input: { step: 'mine' }, maxAttempts: 1 }],
        },
        reason: 'I will do it my way',
      });
      const after = await getGoal(goalRunId, requester);
      expect(after.currentRevision).toBe(3);
      expect(after.revisions.find((r) => r.revision === 2)).toMatchObject({
        status: 'rejected',
        proposer: 'planner',
        decidedBy: requester,
      });
      expect(
        await refusal(
          call(human(requester), 'decide_plan_revision', {
            goalRunId,
            revision: 2,
            decision: 'accept',
          }),
        ),
      ).toMatchObject({ status: 409, code: 'illegal_transition' });

      // A round still running when the requester revises is abandoned, its Task terminated.
      const second = await failedForPerson(requester);
      const [running] = await rounds(second.goalRunId);
      if (!running) throw new Error('no round');
      const runningTask = await plannerTask(running.id);
      const secondGoal = await getGoal(second.goalRunId, requester);
      await call(human(requester), 'revise_goal', {
        goalRunId: second.goalRunId,
        basedOnRevision: 1,
        plan: reroute(secondGoal),
        reason: 'mine',
      });
      expect(await rounds(second.goalRunId)).toMatchObject([
        { status: 'abandoned', outcome_reason: 'plan_revised' },
      ]);
      await advanceOnce(second.goalRunId, requester);
      expect((await plannerTask(running.id)).status).toBe('cancelled');
      expect(
        supervisor.terminated.some((runId) =>
          supervisor.spawnCalls.some(
            (input) => input.workerRunId === runId && input.taskId === runningTask.id,
          ),
        ),
      ).toBe(true);
    });

    it('cancelling the run abandons the round and stops the planner Task', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      await call(human(requester), 'cancel_goal', { goalRunId });
      expect(await rounds(goalRunId)).toMatchObject([
        { status: 'abandoned', outcome_reason: 'run_left_pause' },
      ]);
      await advanceOnce(goalRunId, requester);
      await advanceOnce(goalRunId, requester);
      expect((await plannerTask(round.id)).status).toBe('cancelled');
      expect((await goalRow(goalRunId)).status).toBe('cancelled');
    });

    it('ending the run waits for the planner’s Task, then rejects what it proposed (UX P2-5 on #864)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const refused = await refusal(
        call(human(requester), 'end_goal', { goalRunId, outcome: 'not_achieved' }),
      );
      expect(refused).toMatchObject({ status: 409 });
      expect(refused.message).toContain(
        'the goal planner is still looking at the failure of step renew',
      );
      const before = await getGoal(goalRunId, requester);
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: reroute(before),
        reason: 'another Worker renews the same way',
      });
      await advanceOnce(goalRunId, requester);
      expect((await rounds(goalRunId)).map((row) => row.status)).toEqual(['proposed']);

      await call(human(requester), 'end_goal', { goalRunId, outcome: 'not_achieved' });
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'completed', current_revision: 1 });
      expect(await revisionRow(goalRunId, 2)).toMatchObject({
        status: 'rejected',
        decided_by: requester,
      });
      const audit = await raw<{ payload: Record<string, unknown> }>(
        `select payload from audit_records
          where workspace_id = $1 and action = 'plan_revision.reject' and payload ->> 'goalRunId' = $2`,
        [workspaceId, goalRunId],
      );
      expect(audit.map((row) => row.payload)).toMatchObject([
        { revision: 2, by: 'person', reason: 'run_left' },
      ]);
    });

    it('while an owner holds the run, its requester may accept but not resume; the hold drops a running round', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const goal = await getGoal(goalRunId, requester);
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: reroute(goal),
        reason: 'another Worker',
      });
      await advanceOnce(goalRunId, requester);
      await call(human(ownerId), 'pause_goal', { goalRunId });
      // The proposal waits through the hold.
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'proposed', revision: 2 }]);
      expect(
        await refusal(
          call(human(requester), 'decide_plan_revision', {
            goalRunId,
            revision: 2,
            decision: 'accept',
            resume: true,
          }),
        ),
      ).toMatchObject({ status: 409, code: 'illegal_transition' });
      expect(
        await call(human(requester), 'decide_plan_revision', {
          goalRunId,
          revision: 2,
          decision: 'accept',
        }),
      ).toMatchObject({ status: 'paused', changed: true, resumed: false });
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'paused', current_revision: 2 });

      // A round running when the owner holds the run is dropped; none opens while held.
      const second = await failedForPerson(requester);
      await call(human(ownerId), 'pause_goal', { goalRunId: second.goalRunId });
      expect(await rounds(second.goalRunId)).toMatchObject([
        { status: 'abandoned', outcome_reason: 'run_left_pause' },
      ]);
      await advanceOnce(second.goalRunId, requester);
      expect(await rounds(second.goalRunId)).toHaveLength(1);
    });

    it('without the leave no round opens; resume without accept is refused', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester, false);
      expect(await goalRow(goalRunId)).toMatchObject({ pause_reason: 'needs_decision' });
      expect(await rounds(goalRunId)).toEqual([]);
      expect((await getGoal(goalRunId, requester)).planner).toBeNull();
      expect(
        await refusal(
          call(human(requester), 'decide_plan_revision', {
            goalRunId,
            revision: 1,
            decision: 'reject',
            resume: true,
          }),
        ),
      ).toMatchObject({ status: 400 });
    });

    it('the database refuses a planner revision nobody asked for and anyone but the requester accepting one', async () => {
      const requester = await newPrincipal('member');
      const other = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const goal = await getGoal(goalRunId, requester);
      await report((await plannerTask(round.id)).id, {
        decision: 'no_revision',
        reason: 'nothing to change',
      });
      await advanceOnce(goalRunId, requester);
      const [planner] = await raw<{ id: string }>(
        "select id from principals where workspace_id = $1 and display_name = '__goal_planner__'",
        [workspaceId],
      );
      if (!planner) throw new Error('no planner Principal');
      // No running round on this base: a planner revision is refused.
      expect(
        await dbRefusal(
          asApp(requester, (client) =>
            client.query(
              `insert into plan_revisions (workspace_id, goal_run_id, revision, status,
                 based_on_revision, plan, proposed_by, removals)
               values ($1, $2, 2, 'proposed', 1, $3::jsonb, $4, '{}'::jsonb)`,
              [workspaceId, goalRunId, JSON.stringify(goal.planRevision.plan), planner.id],
            ),
          ),
        ),
      ).toMatch(/planning round|planner/i);
      // The leave cannot be given after confirming, nor by anyone but the requester.
      expect(
        await dbRefusal(
          asApp(other, (client) =>
            client.query(
              `insert into goal_planner_delegations (workspace_id, goal_run_id, mode, granted_by)
               values ($1, $2, 'propose', $3)`,
              [workspaceId, goalRunId, other],
            ),
          ),
        ),
      ).toBeTruthy();
    });

    it('find_workers never offers the planner’s family, not even a version a workspace owner published in it', async () => {
      const requester = await newPrincipal('member');
      await failedForPerson(requester);
      const family = await asApp(ownerId, (client) => findGoalPlannerFamily(client, workspaceId));
      if (family === null) throw new Error('no planner family');
      const mine = await asApp(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          definitionId: family,
          kind: 'worker',
          definition: {
            name: 'Goal planner',
            description: 'Plans goals the owner’s way.',
            systemPrompt: 'You plan a goal the owner’s way.',
          },
        }),
      );
      await asApp(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: family,
          version: mine.version,
        }),
      );
      for (const by of [ownerId, requester]) {
        const found = (await call(human(by), 'find_workers', { need: 'goal planner' })) as {
          items: readonly { definitionId: string }[];
        };
        expect(found.items.map((item) => item.definitionId)).not.toContain(family);
      }
      // Nor does a plan run it as a step (it plans goals), and a planner is not offered its own.
      const asStep = await refusal(
        asApp(requester, (client) =>
          createGoalRun(client, workspaceId, {
            requesterId: requester,
            proposedBy: requester,
            statement: 'plan with the planner',
            plan: planOf([
              { key: 'plan', worker: { definitionId: family, version: mine.version } },
            ]),
            budget: BUDGET,
          }),
        ),
      );
      expect(asStep).toMatchObject({ status: 400 });
      expect(asStep.message).toContain("is the goal planner's; it plans goals");
      const next = await failedForPerson(requester);
      const [round] = await rounds(next.goalRunId);
      if (!round) throw new Error('no round');
      const offered = (await plannerTask(round.id)).input.workers as readonly {
        definitionId: string;
      }[];
      expect(offered.map((item) => item.definitionId)).toEqual(
        expect.arrayContaining([worker.definitionId, otherWorker.definitionId]),
      );
      expect(offered.map((item) => item.definitionId)).not.toContain(family);
    });

    // ----- #493's probes: what the database and the rules refuse, one by one -----------------

    const insertRound = (
      by: string,
      goalRunId: string,
      stepRunId: string,
      attempt: number,
      base: number,
      settled = "'running', null, null, null",
    ) =>
      asApp(by, (client) =>
        client.query(
          `insert into goal_planning_rounds (workspace_id, goal_run_id, based_on_revision,
             step_run_id, step_attempt, failure_category, status, outcome_reason, detail, settled_at)
           values ($1, $2, $3, $4, $5, 'transient', ${settled})`,
          [workspaceId, goalRunId, base, stepRunId, attempt],
        ),
      );
    const grantAsRaw = (goalRunId: string, by: string) =>
      raw(
        `insert into goal_planner_delegations (workspace_id, goal_run_id, mode, granted_by)
         values ($1, $2, 'propose', $3)`,
        [workspaceId, goalRunId, by],
      );
    const grantAs = (goalRunId: string, by: string) =>
      asApp(by, (client) =>
        client.query(
          `insert into goal_planner_delegations (workspace_id, goal_run_id, mode, granted_by)
           values ($1, $2, 'propose', $3)`,
          [workspaceId, goalRunId, by],
        ),
      );

    /** A failed step's round proposed revision 2 (its step given the other Worker). */
    async function proposed(requesterId: string) {
      const failed = await failedForPerson(requesterId);
      const [round] = await rounds(failed.goalRunId);
      if (!round) throw new Error('no round');
      const before = await getGoal(failed.goalRunId, requesterId);
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: reroute(before),
        reason: 'another Worker renews the same way',
      });
      await advanceOnce(failed.goalRunId, requesterId);
      expect((await rounds(failed.goalRunId)).map((row) => row.status)).toEqual(['proposed']);
      return { ...failed, round };
    }

    const revisionRow = async (goalRunId: string, revision: number) => {
      const [row] = await raw<{ status: string; decided_by: string | null; plan: unknown }>(
        `select status, decided_by, plan from plan_revisions
          where workspace_id = $1 and goal_run_id = $2 and revision = $3`,
        [workspaceId, goalRunId, revision],
      );
      if (!row) throw new Error(`no revision ${revision}`);
      return row;
    };

    it('only the requester accepts the planner’s revision, even adopting it in the same transaction', async () => {
      const requester = await newPrincipal('member');
      const other = await newPrincipal('member');
      const { goalRunId } = await proposed(requester);
      const refused = await dbRefusal(
        asApp(other, async (client) => {
          await client.query(
            `update plan_revisions set status = 'accepted', decided_by = $3, decided_at = now()
              where workspace_id = $1 and goal_run_id = $2 and revision = 2`,
            [workspaceId, goalRunId, other],
          );
          await client.query(
            `update goal_runs set current_revision = 2, updated_at = now()
              where workspace_id = $1 and id = $2`,
            [workspaceId, goalRunId],
          );
        }),
      );
      expect(refused).toMatch(/accepted by the requester/);
    });

    it('a round opens only with the requester’s leave, on a failed attempt, the revision in force and no owner hold', async () => {
      const requester = await newPrincipal('member');
      const noLeave = await failedForPerson(requester, false);
      expect(await rounds(noLeave.goalRunId)).toEqual([]);
      const open = (attempt: number, base: number) =>
        insertRound(requester, noLeave.goalRunId, noLeave.step.id, attempt, base);
      expect(await dbRefusal(open(1, 1))).toMatch(/did not let the planner/);
      await grantAsRaw(noLeave.goalRunId, requester);
      expect(await dbRefusal(open(2, 1))).toMatch(/failed attempt of a live step/);
      expect(
        await dbRefusal(
          insertRound(
            requester,
            noLeave.goalRunId,
            noLeave.step.id,
            1,
            1,
            "'no_revision', null, 'x', now()",
          ),
        ),
      ).toMatch(/opened running, or recorded failed/);
      await call(human(ownerId), 'pause_goal', { goalRunId: noLeave.goalRunId });
      expect(await dbRefusal(open(1, 1))).toMatch(/no owner holds it/);

      const revised = await failedForPerson(requester, false);
      await grantAsRaw(revised.goalRunId, requester);
      const goal = await getGoal(revised.goalRunId, requester);
      await call(human(requester), 'revise_goal', {
        goalRunId: revised.goalRunId,
        basedOnRevision: 1,
        plan: reroute(goal),
      });
      expect((await goalRow(revised.goalRunId)).current_revision).toBe(2);
      expect(
        await dbRefusal(insertRound(requester, revised.goalRunId, revised.step.id, 1, 1)),
      ).toMatch(/based on the revision in force/);
    });

    it('a round settles once, proposing only a planner revision, failing only for a reason that fits', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const settle = (set: string) =>
        asApp(requester, (client) =>
          client.query(
            `update goal_planning_rounds set ${set} where workspace_id = $1 and id = $2`,
            [workspaceId, round.id],
          ),
        );
      expect(
        await dbRefusal(settle("status = 'proposed', revision = 1, settled_at = now()")),
      ).toMatch(/a revision the planner proposed/);
      expect(
        await dbRefusal(
          settle("status = 'failed', outcome_reason = 'planner_unavailable', settled_at = now()"),
        ),
      ).toMatch(/gave no usable result/);
      await report((await plannerTask(round.id)).id, { decision: 'no_revision', reason: 'none' });
      await advanceOnce(goalRunId, requester);
      expect((await rounds(goalRunId)).map((row) => row.status)).toEqual(['no_revision']);
      expect(
        await dbRefusal(settle("status = 'failed', outcome_reason = 'task_failed', detail = null")),
      ).toMatch(/settles once/);
    });

    it('the leave is given by the requester only, while the goal is proposed', async () => {
      const requester = await newPrincipal('member');
      const other = await newPrincipal('member');
      const started = await startGoal(requester, false);
      expect(await dbRefusal(grantAs(started, requester))).toMatch(
        /when the goal run is confirmed/,
      );
      const created = await asApp(requester, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId: requester,
          proposedBy: requester,
          statement: 'renew the certificate of the site',
          plan: planOf([{ key: 'renew' }]),
          budget: BUDGET,
        }),
      );
      expect(await dbRefusal(grantAs(created.goalRunId, other))).toMatch(/only the requester/);
    });

    it('a planning Task keeps the requester and its empty observation scope', async () => {
      const requester = await newPrincipal('member');
      const other = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      const change = (set: string, params: readonly unknown[] = []) =>
        asApp(requester, (client) =>
          client.query(`update tasks set ${set} where workspace_id = $1 and id = $2`, [
            workspaceId,
            task.id,
            ...params,
          ]),
        );
      expect(await dbRefusal(change('on_behalf_of = $3', [other]))).toMatch(
        /acts for the requester/,
      );
      expect(await dbRefusal(change('observe_scope = null'))).toMatch(
        /observation scope|tasks_planning_shape/,
      );
    });

    it('a planner report writing Facts or evidence is refused, each field named, and writes nothing', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      // A Fact is a link, asserted with its evidence.
      const facts = async () =>
        (
          await raw<{ n: number }>(
            `select ((select count(*) from links where workspace_id = $1)
                   + (select count(*) from evidence where workspace_id = $1))::int as n`,
            [workspaceId],
          )
        )[0]?.n;
      const before = await facts();
      const refused = await refusal(
        dispatchCapability({ pool }, await workerOf(task.id), 'report_task_result', {
          summary: 'planned',
          output: { decision: 'no_revision', reason: 'nothing to change' },
          factsToAssert: [
            {
              linkType: 'runs_on',
              source: { objectType: 'Host', identity: { name: 'web-1' } },
              target: { objectType: 'Host', identity: { name: 'rack-1' } },
            },
          ],
          evidence: [{ kind: 'note', content: { text: 'planner note' } }],
        }),
      );
      expect(refused).toMatchObject({ status: 400 });
      expect(refused.message).toContain("what the goal planner's report must be");
      expect(refused.message).toContain('factsToAssert:');
      expect(refused.message).toContain('evidence:');
      expect(await facts()).toBe(before);
      expect((await plannerTask(round.id)).status).toBe('running');

      // S11 GO18 (independent review of #1102): the round stops running (here the owner holds the
      // run) and the planner's Task is stopped only after that commit — a report landing in
      // between is still held to what a planner may write.
      await call(human(ownerId), 'pause_goal', { goalRunId });
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'abandoned' }]);
      expect((await plannerTask(round.id)).status).toBe('running');
      const late = await refusal(
        dispatchCapability({ pool }, await workerOf(task.id), 'report_task_result', {
          summary: 'planned',
          output: { decision: 'no_revision', reason: 'nothing to change' },
          factsToAssert: [
            {
              linkType: 'runs_on',
              source: { objectType: 'Host', identity: { name: 'web-1' } },
              target: { objectType: 'Host', identity: { name: 'rack-1' } },
            },
          ],
        }),
      );
      expect(late).toMatchObject({ status: 400 });
      expect(late.message).toContain('factsToAssert:');
      expect(await facts()).toBe(before);
    });

    it('GO19a: a planner may propose a checkpoint; it is asked once the requester accepts it', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      const plan = reroute(await getGoal(goalRunId, requester));
      const go = { key: 'go', kind: 'approval', prompt: 'Go on?', approver: { kind: 'requester' } };
      await report(task.id, {
        decision: 'revise',
        plan: { ...plan, steps: [go, ...plan.steps] },
        reason: 'Ask first.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'proposed', revision: 2 }]);
      const steps = async () =>
        (await getGoal(goalRunId, requester)).steps.filter((step) => step.stepKey === 'go');
      expect(await steps()).toEqual([]);
      await call(human(requester), 'decide_plan_revision', {
        goalRunId,
        revision: 2,
        decision: 'accept',
      });
      expect(await steps()).toMatchObject([{ kind: 'approval', introducedInRevision: 2 }]);
    });

    it('GO19b: a planner keeps an operation step as it is; one it adds or changes is refused, and its round runs on', async () => {
      const requester = await newPrincipal('member');
      const gatekeeperId = await acceptanceGate();
      const act = {
        key: 'act',
        kind: 'operation',
        operation: { gatekeeperId, name: RESTART_OPERATION.name },
        params: { host: 'web-1' },
        dependsOn: ['renew'],
      };
      const start = planOf([{ key: 'renew' }]);
      const goalRunId = await startGoal(requester, 'propose', { steps: [...start.steps, act] });
      await loseTask((await lastAttempt((await liveStep(goalRunId, 'renew')).id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      const plan = (await getGoal(goalRunId, requester)).planRevision.plan;
      const [renew, kept] = plan.steps;
      if (!renew || !kept) throw new Error('the plan has two steps');
      const revise = (...steps: readonly object[]) =>
        report(task.id, { decision: 'revise', plan: { ...plan, steps }, reason: 'Another way.' });
      const other = { ...renew, worker: otherWorker };
      for (const [named, step] of [
        ['act', { ...kept, params: { host: 'web-2' } }],
        ['more', { ...kept, key: 'more' }],
      ] as const) {
        const steps = named === 'act' ? [other, step] : [other, kept, step];
        const refused = await refusal(revise(...steps));
        expect(refused, named).toMatchObject({ status: 400 });
        expect(JSON.stringify(refused.details)).toContain(
          `step \\"${named}\\": a planner adds or changes no operation step`,
        );
      }
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'running' }]);
      await revise(other, kept);
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'proposed', revision: 2 }]);
    });

    it('GO19b: a changed operation step is refused when the round settles too', async () => {
      const requester = await newPrincipal('member');
      const act = {
        key: 'act',
        kind: 'operation',
        operation: { gatekeeperId: await acceptanceGate(), name: RESTART_OPERATION.name },
        params: { host: 'web-1' },
        dependsOn: ['renew'],
      };
      const start = planOf([{ key: 'renew' }]);
      const goalRunId = await startGoal(requester, 'propose', { steps: [...start.steps, act] });
      await loseTask((await lastAttempt((await liveStep(goalRunId, 'renew')).id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      const plan = (await getGoal(goalRunId, requester)).planRevision.plan;
      const [renew, kept] = plan.steps;
      const steps = [{ ...renew, worker: otherWorker }, kept];
      await report(task.id, { decision: 'revise', plan: { ...plan, steps }, reason: 'Another.' });
      // The report was held to this already: the stored one is changed behind it.
      await raw(
        `update tasks set result = jsonb_set(result, '{output,plan,steps,1,params,host}', '"web-2"')
          where workspace_id = $1 and id = $2`,
        [workspaceId, task.id],
      );
      await advanceOnce(goalRunId, requester);
      const [settled] = await rounds(goalRunId);
      expect(settled).toMatchObject({ status: 'failed', outcome_reason: 'invalid_revision' });
      expect(settled?.detail).toContain('step "act": a planner adds or changes no operation step');
    });

    it('a rejected proposal stays rejected: no accepting it after, no new round for the same failure', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await proposed(requester);
      const decide = (decision: 'accept' | 'reject') =>
        call(human(requester), 'decide_plan_revision', { goalRunId, revision: 2, decision });
      expect(await decide('reject')).toMatchObject({ changed: true, decision: 'reject' });
      expect(await decide('reject')).toMatchObject({ changed: false });
      expect(await refusal(decide('accept'))).toMatchObject({ status: 409 });
      await advanceOnce(goalRunId, requester);
      expect((await rounds(goalRunId)).map((row) => row.status)).toEqual(['proposed']);
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
        current_revision: 1,
      });
      expect(await revisionRow(goalRunId, 2)).toMatchObject({
        status: 'rejected',
        decided_by: requester,
      });
    });

    it('resuming the goal rejects the planner’s pending proposal (I-PL4)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await proposed(requester);
      await call(human(requester), 'resume_goal', { goalRunId, retrySteps: ['renew'] });
      expect(await revisionRow(goalRunId, 2)).toMatchObject({
        status: 'rejected',
        decided_by: requester,
      });
    });

    it('no round runs on a goal with no revision or too few tokens left', async () => {
      const requester = await newPrincipal('member');
      const failedWith = async (budget: typeof BUDGET) => {
        const created = await asApp(requester, (client) =>
          createGoalRun(client, workspaceId, {
            requesterId: requester,
            proposedBy: requester,
            statement: 'renew the certificate of the site',
            plan: planOf([{ key: 'renew' }]),
            budget,
          }),
        );
        const goalRunId = created.goalRunId;
        await call(human(requester), 'confirm_goal', {
          goalRunId,
          revision: 1,
          planner: 'propose',
        });
        await advanceOnce(goalRunId, requester);
        const step = await liveStep(goalRunId, 'renew');
        await loseTask((await lastAttempt(step.id)).id, requester);
        await advanceOnce(goalRunId, requester);
        return rounds(goalRunId);
      };
      expect(await failedWith({ ...BUDGET, maxRevisions: 0 })).toEqual([
        expect.objectContaining({ status: 'failed', outcome_reason: 'revision_budget_exhausted' }),
      ]);
      expect(await failedWith({ ...BUDGET, maxTokens: PLANNER_MIN_TOKEN_BUDGET - 1 })).toEqual([
        expect.objectContaining({ status: 'failed', outcome_reason: 'token_budget_exhausted' }),
      ]);
    });

    it('accepting a proposal that kept a value of an older plan as read takes it as kept (#493 P2-1)', async () => {
      const requester = await newPrincipal('member');
      const created = await asApp(requester, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId: requester,
          proposedBy: requester,
          statement: 'renew then notify',
          plan: {
            steps: [
              { key: 'renew', worker, input: { step: 'renew' }, maxAttempts: 1 },
              {
                key: 'notify',
                worker,
                input: { step: 'notify' },
                maxAttempts: 1,
                dependsOn: ['renew'],
              },
            ],
          },
          budget: BUDGET,
        }),
      );
      const goalRunId = created.goalRunId;
      // A plan stored before GO5c refused credentials in a plan: it reads masked ever since.
      await raw(
        `update plan_revisions
            set plan = jsonb_set(plan, '{steps,1,input,password}', '"legacy-pass-1234"')
          where workspace_id = $1 and goal_run_id = $2 and revision = 1`,
        [workspaceId, goalRunId],
      );
      await call(human(requester), 'confirm_goal', { goalRunId, revision: 1, planner: 'propose' });
      await advanceOnce(goalRunId, requester);
      const step = await liveStep(goalRunId, 'renew');
      await loseTask((await lastAttempt(step.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      const read = task.input.plan as { steps: Record<string, unknown>[] };
      const notify = read.steps[1] as { input: Record<string, unknown> };
      expect(notify.input.password).not.toBe('legacy-pass-1234');
      await report(task.id, {
        decision: 'revise',
        plan: {
          steps: [
            { key: 'renew-other', worker: otherWorker, input: { step: 'renew' }, maxAttempts: 1 },
            { ...notify, dependsOn: ['renew-other'] },
          ],
        },
        reason: 'another Worker renews the same way',
      });
      await advanceOnce(goalRunId, requester);
      const stored = (await revisionRow(goalRunId, 2)).plan as {
        steps: { input: Record<string, unknown> }[];
      };
      expect(stored.steps[1]?.input.password).toBe('legacy-pass-1234');
      expect(
        await call(human(requester), 'decide_plan_revision', {
          goalRunId,
          revision: 2,
          decision: 'accept',
        }),
      ).toMatchObject({ changed: true, decision: 'accept' });
      expect(await goalRow(goalRunId)).toMatchObject({ current_revision: 2 });
      expect(
        ((await revisionRow(goalRunId, 2)).plan as typeof stored).steps[1]?.input.password,
      ).toBe('legacy-pass-1234');
    });

    // ----- S11 GO9b: apply_minor ----------------------------------------------------------------

    const autonomyRounds = (goalRunId: string) =>
      raw<{
        id: string;
        kind: string;
        status: string;
        revision: number | null;
        revision_class: string | null;
        class_reasons: { code: string; stepKey: string | null }[];
        outcome_reason: string | null;
        detail: string | null;
        step_run_id: string;
        step_attempt: number;
      }>(
        `select id, kind, status, revision, revision_class, class_reasons, outcome_reason, detail,
                step_run_id, step_attempt
           from goal_planning_rounds where workspace_id = $1 and goal_run_id = $2
          order by created_at`,
        [workspaceId, goalRunId],
      );

    /** Under `apply_minor`: started, its one step's only attempt lost — the run keeps running and
     *  an autonomous round runs for the failure. */
    async function failedRunning(requesterId: string) {
      const goalRunId = await startGoal(requesterId, 'apply_minor');
      const step = await liveStep(goalRunId, 'renew');
      await loseTask((await lastAttempt(step.id)).id, requesterId);
      await advanceOnce(goalRunId, requesterId);
      return { goalRunId, step };
    }

    async function onlyRound(goalRunId: string) {
      const [round, ...more] = await autonomyRounds(goalRunId);
      expect(more).toEqual([]);
      if (!round) throw new Error('no round');
      return round;
    }

    /** `goal`'s plan in force with the step `key` given `change`, every other step as read. */
    const changeStep = (
      goal: GoalDetailWire,
      key: string,
      change: (step: Record<string, unknown>) => Record<string, unknown>,
    ) => ({
      ...goal.planRevision.plan,
      steps: (goal.planRevision.plan.steps as Record<string, unknown>[]).map((step) =>
        step.key === key ? change(step) : step,
      ),
    });

    it('under apply_minor a failed step does not pause the run; the minor revision is applied for the requester and the goal reaches done', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId, step } = await failedRunning(requester);
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'running', current_revision: 1 });
      const round = await onlyRound(goalRunId);
      expect(round).toMatchObject({
        kind: 'autonomous',
        status: 'running',
        step_run_id: step.id,
        step_attempt: 1,
      });
      // While it plans, the run waits: no new attempt, no second round.
      await advanceOnce(goalRunId, requester);
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'running' });
      expect(await autonomyRounds(goalRunId)).toHaveLength(1);
      expect(await liveStep(goalRunId, 'renew')).toMatchObject({
        id: step.id,
        status: 'failed',
        attempt_count: 1,
      });

      const before = await getGoal(goalRunId, requester);
      expect(before.planner).toBe('apply_minor');
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: reroute(before),
        reason: 'The first Worker lost its run; the other Worker renews the same way.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await onlyRound(goalRunId)).toMatchObject({
        status: 'applied',
        revision: 2,
        revision_class: 'minor',
        class_reasons: [],
      });
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'running', current_revision: 2 });
      const applied = await getGoal(goalRunId, requester);
      expect(applied.revisions.at(-1)).toMatchObject({
        revision: 2,
        status: 'accepted',
        proposer: 'planner',
        acceptedBy: 'platform',
        decidedBy: requester,
      });
      expect(applied.revisions[0]).toMatchObject({ revision: 1, acceptedBy: 'person' });
      expect(applied.planningRounds).toMatchObject([
        { kind: 'autonomous', status: 'applied', revisionClass: 'minor', classReasons: [] },
      ]);
      const [accept] = await raw<{ payload: Record<string, unknown> }>(
        `select payload from audit_records
          where workspace_id = $1 and action = 'plan_revision.accept'
            and payload ->> 'goalRunId' = $2 and payload ->> 'revision' = '2'`,
        [workspaceId, goalRunId],
      );
      expect(accept?.payload).toMatchObject({
        revision: 2,
        by: 'advancer',
        basis: 'autonomy',
        planningRoundId: round.id,
      });

      await advanceOnce(goalRunId, requester);
      const other = await liveStep(goalRunId, 'renew-other');
      await dispatchCapability(
        { pool },
        await workerOf((await lastAttempt(other.id)).id),
        'report_task_result',
        {
          summary: 'renewed',
        },
      );
      await advanceOnce(goalRunId, requester);
      expect((await goalRow(goalRunId)).status).toBe('verifying');
      await call(human(requester), 'confirm_goal_acceptance', { goalRunId });
      await advanceOnce(goalRunId, requester);
      expect((await goalRow(goalRunId)).status).toBe('completed');
    });

    it('while the planner takes a failure no attempt starts; attempts already running go on', async () => {
      const requester = await newPrincipal('member');
      const plan = {
        steps: [
          { key: 'renew', worker, input: { step: 'renew' }, maxAttempts: 1 },
          { key: 'prep', worker, input: { step: 'prep' }, maxAttempts: 1 },
          { key: 'later', worker, input: { step: 'later' }, dependsOn: ['prep'], maxAttempts: 1 },
        ],
      };
      const goalRunId = await startGoal(requester, 'apply_minor', plan);
      const renew = await liveStep(goalRunId, 'renew');
      const prep = await liveStep(goalRunId, 'prep');
      await loseTask((await lastAttempt(renew.id)).id, requester);
      await dispatchCapability(
        { pool },
        await workerOf((await lastAttempt(prep.id)).id),
        'report_task_result',
        {
          summary: 'prepared',
        },
      );
      await advanceOnce(goalRunId, requester);
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'running' });
      expect((await liveStep(goalRunId, 'prep')).status).toBe('succeeded');
      // `later` is ready, held while the round runs.
      const later = await liveStep(goalRunId, 'later');
      expect(later).toMatchObject({ status: 'ready', attempt_count: 0 });
      await advanceOnce(goalRunId, requester);
      expect(await liveStep(goalRunId, 'later')).toMatchObject({
        status: 'ready',
        attempt_count: 0,
      });

      const round = await onlyRound(goalRunId);
      const goal = await getGoal(goalRunId, requester);
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: changeStep(goal, 'renew', (entry) => ({ ...entry, worker: otherWorker })),
        reason: 'The other Worker renews the same way.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await onlyRound(goalRunId)).toMatchObject({
        status: 'applied',
        revision_class: 'minor',
      });
      await advanceOnce(goalRunId, requester);
      expect((await liveStep(goalRunId, 'later')).attempt_count).toBe(1);
      expect((await liveStep(goalRunId, 'renew')).attempt_count).toBe(1);
      expect((await liveStep(goalRunId, 'renew')).id).not.toBe(renew.id);
    });

    it('GO19a: a revision that puts a checkpoint in the plan is major, never the platform’s to adopt', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedRunning(requester);
      const plan = reroute(await getGoal(goalRunId, requester));
      const go = { key: 'go', kind: 'approval', prompt: 'Go on?', approver: { kind: 'requester' } };
      await report((await plannerTask((await onlyRound(goalRunId)).id)).id, {
        decision: 'revise',
        plan: { ...plan, steps: [go, ...plan.steps] },
        reason: 'Ask first.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await onlyRound(goalRunId)).toMatchObject({
        status: 'proposed',
        revision_class: 'major',
        class_reasons: [{ code: 'approval_step_changed', stepKey: 'go' }],
      });
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'paused', current_revision: 1 });
    });

    it('a major revision pauses the run for the requester, who decides it on the same card', async () => {
      const requester = await newPrincipal('member');
      const held = await newGate([requester]);
      const { goalRunId } = await failedRunning(requester);
      const round = await onlyRound(goalRunId);
      const goal = await getGoal(goalRunId, requester);
      // A new step whose Worker would request actions through a gate: what makes it major
      // (execution_step, K7; gate_added).
      const reasons = [
        { code: 'execution_step', stepKey: 'renew-team', capabilities: ['request_action'] },
        { code: 'gate_added', stepKey: 'renew-team', gates: [held] },
      ];
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: {
          ...goal.planRevision.plan,
          steps: [
            {
              key: 'renew-team',
              worker: otherWorker,
              input: { step: 'renew' },
              maxAttempts: 1,
              spec: { gates: [held], capabilities: ['request_action'] },
            },
          ],
        },
        reason: 'A Worker that requests the renewal renews it.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await onlyRound(goalRunId)).toMatchObject({
        status: 'proposed',
        revision: 2,
        revision_class: 'major',
        class_reasons: reasons,
      });
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
        current_revision: 1,
      });
      const paused = await getGoal(goalRunId, requester);
      expect(paused.planningRounds).toMatchObject([
        {
          kind: 'autonomous',
          status: 'proposed',
          revisionClass: 'major',
          classReasons: reasons,
        },
      ]);
      expect(paused.revisions.at(-1)).toMatchObject({ status: 'proposed', acceptedBy: null });
      // The pause opens no proposal round of its own: the failed attempt had its round.
      await advanceOnce(goalRunId, requester);
      expect(await autonomyRounds(goalRunId)).toHaveLength(1);

      await call(human(requester), 'decide_plan_revision', {
        goalRunId,
        revision: 2,
        decision: 'accept',
        resume: true,
      });
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'running', current_revision: 2 });
      expect((await getGoal(goalRunId, requester)).revisions.at(-1)).toMatchObject({
        revision: 2,
        acceptedBy: 'person',
      });
    });

    it('legacy 981: a revision with a nested step is refused at the report, saying why; the round runs on', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedRunning(requester);
      const round = await onlyRound(goalRunId);
      const goal = await getGoal(goalRunId, requester);
      const task = await plannerTask(round.id);
      const refused = await refusal(
        report(task.id, {
          decision: 'revise',
          plan: changeStep(goal, 'renew', (entry) => ({ ...entry, nested: true })),
          reason: 'A team of Workers renews it.',
        }),
      );
      expect(refused).toMatchObject({ status: 400, code: 'invalid_params' });
      expect(JSON.stringify(refused.details)).toContain('output.plan');
      expect(JSON.stringify(refused.details)).toContain(
        JSON.stringify(nestedProblem('renew')).slice(1, -1),
      );
      expect((await plannerTask(round.id)).status).toBe('running');
      expect(await onlyRound(goalRunId)).toMatchObject({ status: 'running' });
      expect((await goalRow(goalRunId)).current_revision).toBe(1);
    });

    describe('A3: the plan’s deliverable', () => {
      const outputSchema = {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      };
      const deliverable = { step: 'renew', field: 'text' };

      /** A run of one step whose text is the deliverable, that step just failed, planned for. */
      async function planned() {
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, 'apply_minor', {
          steps: [{ key: 'renew', worker, input: { step: 'renew' }, maxAttempts: 1, outputSchema }],
          deliverable,
        });
        await loseTask((await lastAttempt((await liveStep(goalRunId, 'renew')).id)).id, requester);
        await advanceOnce(goalRunId, requester);
        const round = await onlyRound(goalRunId);
        const goal = await getGoal(goalRunId, requester);
        expect(goal.planRevision.plan.deliverable).toEqual(deliverable);
        return { requester, goalRunId, goal, task: (await plannerTask(round.id)).id };
      }
      const propose = (task: string, plan: Record<string, unknown>) =>
        report(task, { decision: 'revise', plan, reason: 'The other Worker writes it.' });

      it('kept, a minor revision is applied with it; left out, the report is refused naming it', async () => {
        const { requester, goalRunId, goal, task } = await planned();
        const plan = changeStep(goal, 'renew', (entry) => ({ ...entry, worker: otherWorker }));
        const { deliverable: _kept, ...without } = plan;
        const refused = await refusal(propose(task, without));
        expect(refused).toMatchObject({ status: 400, code: 'invalid_params' });
        expect(JSON.stringify(refused.details)).toContain('output.plan.deliverable');

        await propose(task, plan);
        await advanceOnce(goalRunId, requester);
        expect(await onlyRound(goalRunId)).toMatchObject({
          status: 'applied',
          revision_class: 'minor',
          class_reasons: [],
        });
        const { planRevision } = await getGoal(goalRunId, requester);
        expect(planRevision).toMatchObject({ revision: 2, plan: { deliverable } });
      });

      it('of another step, it is the requester’s to decide', async () => {
        const { requester, goalRunId, goal, task } = await planned();
        const moved = { step: 'renew-2', field: 'text' };
        await propose(task, {
          ...changeStep(goal, 'renew', (entry) => ({ ...entry, key: 'renew-2' })),
          deliverable: moved,
        });
        await advanceOnce(goalRunId, requester);
        const reasons = [{ code: 'deliverable_changed', stepKey: 'renew-2' }];
        expect(await onlyRound(goalRunId)).toMatchObject({
          status: 'proposed',
          revision_class: 'major',
          class_reasons: reasons,
        });
        expect(await goalRow(goalRunId)).toMatchObject({
          status: 'paused',
          pause_reason: 'needs_decision',
          current_revision: 1,
        });
        const paused = await getGoal(goalRunId, requester);
        expect(paused.planRevision.plan.deliverable).toEqual(deliverable);
        expect(paused.planningRounds).toMatchObject([{ classReasons: reasons }]);

        await call(human(requester), 'decide_plan_revision', {
          goalRunId,
          revision: 2,
          decision: 'accept',
        });
        const { planRevision } = await getGoal(goalRunId, requester);
        expect(planRevision).toMatchObject({ revision: 2, plan: { deliverable: moved } });
      });
    });

    it('GO19: a planner that says a Worker step’s kind changes nothing by it, and the revision is stored without it', async () => {
      const requester = await newPrincipal('member');
      const [renew, notify] = planOf([{ key: 'renew' }, { key: 'notify' }]).steps;
      const goalRunId = await startGoal(requester, 'propose', {
        steps: [renew, { ...notify, dependsOn: ['renew'] }],
      });
      await loseTask((await lastAttempt((await liveStep(goalRunId, 'renew')).id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const goal = await getGoal(goalRunId, requester);
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: {
          steps: goal.planRevision.plan.steps.map((entry) => ({
            ...entry,
            kind: 'worker',
            ...(entry.key === 'renew' ? { worker: otherWorker } : {}),
          })),
        },
        reason: 'another Worker renews the same way',
      });
      await advanceOnce(goalRunId, requester);
      const steps = [
        { ...renew, worker: otherWorker },
        { ...notify, dependsOn: ['renew'] },
      ];
      expect((await revisionRow(goalRunId, 2)).plan).toEqual({ steps });
      // Only the step the planner changed is superseded.
      expect(
        await call(human(requester), 'decide_plan_revision', {
          goalRunId,
          revision: 2,
          decision: 'accept',
        }),
      ).toMatchObject({
        changed: true,
        supersededStepRunIds: [expect.any(String)],
        createdStepRunIds: [expect.any(String)],
      });
      // The requester revises the plan as they read it.
      const read = await getGoal(goalRunId, requester);
      expect(read.planRevision.plan.steps).toEqual(steps);
      expect(
        await call(human(requester), 'revise_goal', {
          goalRunId,
          basedOnRevision: 2,
          plan: changeStep(read, 'notify', (entry) => ({ ...entry, maxAttempts: 2 })),
          reason: 'let it try twice',
        }),
      ).toMatchObject({ revision: 3 });
    });

    it('legacy 515: under apply_minor an attempt the evaluation seal kept from starting pauses the run for the requester; no autonomous round routes around it', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester, 'apply_minor');
      const step = await liveStep(goalRunId, 'renew');
      await failTaskAndReapWorkerRuns(
        { pool, privateKey, supervisorClient: supervisor },
        workspaceId,
        requester,
        (await lastAttempt(step.id)).id,
        'evaluation_withheld',
      );
      await advanceOnce(goalRunId, requester);
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
      // What the pause offers the requester is a proposal, as under any pause — never a revision
      // the platform applies on its own.
      expect((await autonomyRounds(goalRunId)).map((round) => round.kind)).not.toContain(
        'autonomous',
      );
      const [paused] = await raw<{ payload: Record<string, unknown> }>(
        `select payload from audit_records
          where workspace_id = $1 and action = 'goal_run.pause' and resource_id = $2
          order by created_at desc, id desc limit 1`,
        [workspaceId, goalRunId],
      );
      expect(paused?.payload).toMatchObject({
        reason: 'needs_decision',
        detail: expect.stringContaining('(evaluation_withheld)'),
      });
    });

    it('a planner with no revision pauses the run; a person pausing the run drops the running round', async () => {
      const requester = await newPrincipal('member');
      const first = await failedRunning(requester);
      const round = await onlyRound(first.goalRunId);
      await report((await plannerTask(round.id)).id, {
        decision: 'no_revision',
        reason: 'Nothing in the plan would get past this.',
      });
      await advanceOnce(first.goalRunId, requester);
      expect(await onlyRound(first.goalRunId)).toMatchObject({ status: 'no_revision' });
      expect(await goalRow(first.goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
      await advanceOnce(first.goalRunId, requester);
      expect(await autonomyRounds(first.goalRunId)).toHaveLength(1);

      const second = await failedRunning(requester);
      const running = await onlyRound(second.goalRunId);
      const task = await plannerTask(running.id);
      await call(human(requester), 'pause_goal', { goalRunId: second.goalRunId });
      expect(await onlyRound(second.goalRunId)).toMatchObject({
        status: 'abandoned',
        outcome_reason: 'run_not_running',
      });
      await advanceOnce(second.goalRunId, requester);
      expect((await plannerTask(running.id)).status).not.toBe('running');
      expect(task.id).toBe((await plannerTask(running.id)).id);
    });

    it('the platform stops planning a step it already changed twice', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedRunning(requester);
      for (const next of [otherWorker, worker]) {
        const round = (await autonomyRounds(goalRunId)).at(-1);
        if (!round) throw new Error('no round');
        const goal = await getGoal(goalRunId, requester);
        await report((await plannerTask(round.id)).id, {
          decision: 'revise',
          plan: changeStep(goal, 'renew', (entry) => ({ ...entry, worker: next })),
          reason: 'Another Worker for the same step.',
        });
        await advanceOnce(goalRunId, requester);
        expect((await autonomyRounds(goalRunId)).at(-1)).toMatchObject({ status: 'applied' });
        await advanceOnce(goalRunId, requester);
        const step = await liveStep(goalRunId, 'renew');
        await loseTask((await lastAttempt(step.id)).id, requester);
        await advanceOnce(goalRunId, requester);
      }
      const all = await autonomyRounds(goalRunId);
      expect(all.map((round) => round.status)).toEqual(['applied', 'applied', 'failed']);
      expect(all.at(-1)).toMatchObject({ outcome_reason: 'step_keeps_failing' });
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
    });

    it('the database refuses an autonomous round under a propose leave and an applied proposal round', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester, 'propose');
      const step = await liveStep(goalRunId, 'renew');
      await loseTask((await lastAttempt(step.id)).id, requester);
      await raw(
        `update step_runs set status = 'failed', failure_category = 'transient'
          where workspace_id = $1 and id = $2`,
        [workspaceId, step.id],
      );
      expect(
        await dbRefusal(
          asApp(requester, (client) =>
            client.query(
              `insert into goal_planning_rounds (workspace_id, goal_run_id, based_on_revision,
                 step_run_id, step_attempt, failure_category, kind)
               values ($1, $2, 1, $3, 1, 'transient', 'autonomous')`,
              [workspaceId, goalRunId, step.id],
            ),
          ),
        ),
      ).toMatch(/apply_minor/);
      const paused = await failedForPerson(requester);
      const round = await onlyRound(paused.goalRunId);
      expect(
        await dbRefusal(
          asApp(requester, (client) =>
            client.query(
              `update goal_planning_rounds set status = 'applied', revision = 1,
                 revision_class = 'minor', settled_at = now()
               where workspace_id = $1 and id = $2`,
              [workspaceId, round.id],
            ),
          ),
        ),
      ).toMatch(/autonomous/);
    });

    // ----- #493's surviving code mutants: the rules other checks would otherwise mask ----------

    const setMaxRevisions = (goalRunId: string, max: number) =>
      raw('update goal_runs set budget_max_revisions = $3 where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
        max,
      ]);

    it('the revision budget is checked again when the round settles and when the requester accepts (C16, C5)', async () => {
      const requester = await newPrincipal('member');
      // Settling: the budget ran out after the planner reported.
      const settling = await failedForPerson(requester);
      const [round] = await rounds(settling.goalRunId);
      if (!round) throw new Error('no round');
      const before = await getGoal(settling.goalRunId, requester);
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: reroute(before),
        reason: 'another Worker',
      });
      await setMaxRevisions(settling.goalRunId, 0);
      await advanceOnce(settling.goalRunId, requester);
      const [settled] = await rounds(settling.goalRunId);
      expect(settled).toMatchObject({ status: 'failed', outcome_reason: 'invalid_revision' });
      expect(settled?.detail).toContain('revisions already made');
      expect((await goalRow(settling.goalRunId)).current_revision).toBe(1);

      // Accepting: the budget ran out while the proposal waited.
      const { goalRunId } = await proposed(requester);
      await setMaxRevisions(goalRunId, 0);
      const refused = await refusal(
        call(human(requester), 'decide_plan_revision', {
          goalRunId,
          revision: 2,
          decision: 'accept',
        }),
      );
      expect(refused.status).toBe(409);
      expect(refused.message).toContain('revisions already made');
      expect(await revisionRow(goalRunId, 2)).toMatchObject({ status: 'proposed' });
      expect((await goalRow(goalRunId)).current_revision).toBe(1);
    });

    it('no second round opens while the planner’s proposal waits, even for a later failure (C12)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId, step } = await proposed(requester);
      // As if the step failed again: a round for that attempt would otherwise be due.
      await raw('update step_runs set attempt_count = 2 where workspace_id = $1 and id = $2', [
        workspaceId,
        step.id,
      ]);
      await advanceOnce(goalRunId, requester);
      expect((await rounds(goalRunId)).map((row) => row.status)).toEqual(['proposed']);
    });

    it('the planner does not start for a requester the seal holds or who cannot start Workers (C23, C24)', async () => {
      const held = await newPrincipal('member');
      const heldGoal = await startGoal(held);
      const heldStep = await liveStep(heldGoal, 'renew');
      await raw(
        `insert into eval_seal_holds (workspace_id, principal_id, hits, places)
         values ($1, $2, 5, '{"capabilityResult": 5, "capabilityError": 0, "workerStart": 0}')`,
        [workspaceId, held],
      );
      await loseTask((await lastAttempt(heldStep.id)).id, held);
      await advanceOnce(heldGoal, held);
      const [heldRound] = await rounds(heldGoal);
      expect(heldRound).toMatchObject({
        status: 'failed',
        outcome_reason: 'requester_cannot_start',
      });
      expect(
        await raw('select 1 from tasks where workspace_id = $1 and planning_round_id = $2', [
          workspaceId,
          heldRound?.id,
        ]),
      ).toEqual([]);

      const disabled = await newPrincipal('member');
      const disabledGoal = await startGoal(disabled);
      const disabledStep = await liveStep(disabledGoal, 'renew');
      await raw('update principals set disabled_at = now() where workspace_id = $1 and id = $2', [
        workspaceId,
        disabled,
      ]);
      await loseTask((await lastAttempt(disabledStep.id)).id, disabled);
      await advanceOnce(disabledGoal, disabled);
      const [disabledRound] = await rounds(disabledGoal);
      expect(disabledRound).toMatchObject({
        status: 'failed',
        outcome_reason: 'requester_cannot_start',
      });
      expect(disabledRound?.detail).toContain('disabled');
    });

    it('a report after its round stopped running is not held to a plan it no longer revises (C28)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      // An owner hold drops the running round; the run stays paused on the same revision.
      await call(human(ownerId), 'pause_goal', { goalRunId });
      expect(await rounds(goalRunId)).toMatchObject([
        { status: 'abandoned', outcome_reason: 'run_left_pause' },
      ]);
      // Legacy 967 stage 3 (W3-2): only a goal step's attempt may hand off unfinished work without
      // its output. A planner's report is never continued, so one listing `unfinished` and no
      // output is still refused by the planner's output contract — the only check left here, with
      // no running round to hold the report to a plan.
      const handedOff = await refusal(
        dispatchCapability({ pool }, await workerOf(task.id), 'report_task_result', {
          summary: 'planned half of it',
          unfinished: ['plan the renewal steps'],
        }),
      );
      expect(handedOff).toMatchObject({ status: 400, code: 'invalid_params' });
      expect(handedOff.message).toContain("what the goal planner's report must be");
      expect((await plannerTask(round.id)).status).toBe('running');
      // A plan that would not pass (an unknown Worker) is no longer the planner's to fix.
      await report(task.id, {
        decision: 'revise',
        plan: {
          steps: [
            {
              key: 'nowhere',
              worker: { definitionId: randomUUID(), version: 1 },
              input: {},
              maxAttempts: 1,
            },
          ],
        },
        reason: 'late',
      });
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'abandoned' }]);
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'paused', current_revision: 1 });
    });

    it('the advance abandons a round its run left without a person closing it (C10, C11)', async () => {
      const requester = await newPrincipal('member');
      // The run left its pause by a path that did not close the planning (an owner hold here).
      const left = await failedForPerson(requester);
      const [leftRound] = await rounds(left.goalRunId);
      if (!leftRound) throw new Error('no round');
      await raw(
        `update goal_runs set paused_by = $3, paused_by_authority = 'owner'
          where workspace_id = $1 and id = $2`,
        [workspaceId, left.goalRunId, ownerId],
      );
      await advanceOnce(left.goalRunId, requester);
      expect(await rounds(left.goalRunId)).toMatchObject([
        { status: 'abandoned', outcome_reason: 'run_left_pause' },
      ]);
      expect((await plannerTask(leftRound.id)).status).toBe('cancelled');

      // The round planned on a revision no longer in force.
      const stale = await failedForPerson(requester);
      const [staleRound] = await rounds(stale.goalRunId);
      if (!staleRound) throw new Error('no round');
      await raw(
        'update goal_planning_rounds set based_on_revision = 2 where workspace_id = $1 and id = $2',
        [workspaceId, staleRound.id],
      );
      await advanceOnce(stale.goalRunId, requester);
      expect((await rounds(stale.goalRunId))[0]).toMatchObject({
        status: 'abandoned',
        outcome_reason: 'plan_revised',
      });
    });

    // ----- review #493 on #866: the count by where a step came from (P2-1) --------------------

    it('a new key for the same work does not start the platform’s count over (#493 P2-1 on #866)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedRunning(requester);
      let failing = 'renew';
      for (const [next, by] of [
        ['renew-0', otherWorker],
        ['renew-1', worker],
      ] as const) {
        const round = (await autonomyRounds(goalRunId)).at(-1);
        if (!round) throw new Error('no round');
        const goal = await getGoal(goalRunId, requester);
        await report((await plannerTask(round.id)).id, {
          decision: 'revise',
          plan: {
            ...goal.planRevision.plan,
            steps: [{ key: next, worker: by, input: { step: 'renew' }, maxAttempts: 1 }],
          },
          reason: `The work of ${failing}, under a new key.`,
        });
        await advanceOnce(goalRunId, requester);
        expect((await autonomyRounds(goalRunId)).at(-1)).toMatchObject({ status: 'applied' });
        await advanceOnce(goalRunId, requester);
        const step = await liveStep(goalRunId, next);
        await loseTask((await lastAttempt(step.id)).id, requester);
        await advanceOnce(goalRunId, requester);
        failing = next;
      }
      const all = await autonomyRounds(goalRunId);
      expect(all.map((round) => round.status)).toEqual(['applied', 'applied', 'failed']);
      expect(all.at(-1)).toMatchObject({ outcome_reason: 'step_keeps_failing' });
      expect(all.at(-1)?.detail).toContain('the work of step renew-1');
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
    });

    // ----- S11 GO10: the no-progress breaker, rounds against the revision budget ----------------

    /** Under apply_minor, each step of `keys` in turn: its attempt lost, its round rerouting it
     *  to `to` under its key, applied, and its next attempt started — no step succeeding. */
    async function reroutedInTurn(
      goalRunId: string,
      requester: string,
      keys: readonly string[],
      to: typeof worker,
    ) {
      for (const key of keys) {
        const step = await liveStep(goalRunId, key);
        await loseTask((await lastAttempt(step.id)).id, requester);
        await advanceOnce(goalRunId, requester);
        const round = (await autonomyRounds(goalRunId)).at(-1);
        if (!round) throw new Error('no round');
        expect(round).toMatchObject({ status: 'running', step_run_id: step.id });
        const goal = await getGoal(goalRunId, requester);
        await report((await plannerTask(round.id)).id, {
          decision: 'revise',
          plan: changeStep(goal, key, (entry) => ({ ...entry, worker: to })),
          reason: `Another Worker for ${key}.`,
        });
        await advanceOnce(goalRunId, requester);
        expect((await autonomyRounds(goalRunId)).at(-1)).toMatchObject({ status: 'applied' });
        await advanceOnce(goalRunId, requester);
      }
    }

    const threeSteps = () => planOf([{ key: 's1' }, { key: 's2' }, { key: 's3' }]);

    it('three rounds with no step succeeding: the next failure pauses the goal no_progress, without a round, until a person resumes it (S11 GO10)', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester, 'apply_minor', threeSteps());
      // Three different steps: the platform's count for one step's work never reaches its limit.
      await reroutedInTurn(goalRunId, requester, ['s1', 's2', 's3'], otherWorker);
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'running' });

      const s1 = await liveStep(goalRunId, 's1');
      await loseTask((await lastAttempt(s1.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      expect((await autonomyRounds(goalRunId)).map((round) => round.status)).toEqual([
        'applied',
        'applied',
        'applied',
      ]);
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'no_progress',
      });
      const [pause] = await raw<{ payload: Record<string, unknown> }>(
        `select payload from audit_records
          where workspace_id = $1 and resource_id = $2 and action = 'goal_run.pause'`,
        [workspaceId, goalRunId],
      );
      expect(pause?.payload).toMatchObject({ reason: 'no_progress' });
      expect(String(pause?.payload.detail)).toContain('last 3 rounds (for steps s1, s2, s3)');
      // Paused for a person: no planner proposes meanwhile, whatever the leave.
      await advanceOnce(goalRunId, requester);
      expect(await autonomyRounds(goalRunId)).toHaveLength(3);
      expect(await goalRow(goalRunId)).toMatchObject({ pause_reason: 'no_progress' });
      expect((await getGoal(goalRunId, requester)).pauseReason).toBe('no_progress');

      // The requester resuming is a person acting: the count starts again (the budget raised so
      // only the breaker could stop the next round).
      await setMaxRevisions(goalRunId, 10);
      await call(human(requester), 'resume_goal', { goalRunId, retrySteps: ['s1'] });
      await advanceOnce(goalRunId, requester);
      const again = await liveStep(goalRunId, 's1');
      expect(again).toMatchObject({ id: s1.id, attempt_count: 2 });
      await loseTask((await lastAttempt(again.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      expect((await autonomyRounds(goalRunId)).at(-1)).toMatchObject({
        status: 'running',
        step_run_id: s1.id,
        step_attempt: 2,
      });
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'running' });
    });

    it('a step that succeeds starts the count again (S11 GO10)', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester, 'apply_minor', threeSteps());
      await setMaxRevisions(goalRunId, 10);
      await reroutedInTurn(goalRunId, requester, ['s1', 's2'], otherWorker);
      const s3 = await liveStep(goalRunId, 's3');
      await dispatchCapability(
        { pool },
        await workerOf((await lastAttempt(s3.id)).id),
        'report_task_result',
        { summary: 'done' },
      );
      await advanceOnce(goalRunId, requester);
      expect(await liveStep(goalRunId, 's3')).toMatchObject({ status: 'succeeded' });
      // Two more rounds: without s3's success the second would be the fourth in a row.
      await reroutedInTurn(goalRunId, requester, ['s1', 's2'], worker);
      expect((await autonomyRounds(goalRunId)).map((round) => round.status)).toEqual([
        'applied',
        'applied',
        'applied',
        'applied',
      ]);
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'running' });
    });

    it('a planning round counts against the revision budget whatever it came to (S11 GO10)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId, step } = await failedForPerson(requester);
      await setMaxRevisions(goalRunId, 1);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      await report((await plannerTask(round.id)).id, {
        decision: 'no_revision',
        reason: 'The certificate authority is down; nothing in the plan helps.',
      });
      await advanceOnce(goalRunId, requester);
      expect((await rounds(goalRunId)).map((row) => row.status)).toEqual(['no_revision']);
      // No revision was made, yet the one round the budget allows has run.
      await call(human(requester), 'resume_goal', { goalRunId, retrySteps: ['renew'] });
      await advanceOnce(goalRunId, requester);
      await loseTask((await lastAttempt(step.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const [first, second, ...more] = await rounds(goalRunId);
      expect(more).toEqual([]);
      expect(first).toMatchObject({ status: 'no_revision' });
      expect(second).toMatchObject({
        status: 'failed',
        outcome_reason: 'revision_budget_exhausted',
        step_attempt: 2,
      });
      expect(second?.detail).toBe('1 of 1 planner rounds already run');
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
    });

    it('a round that failed before its planner ran does not count against the revision budget (S11 GO10, #493 P3 on #870)', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester);
      await setMaxRevisions(goalRunId, 1);
      const setMaxTokens = (max: number) =>
        raw('update goal_runs set budget_max_tokens = $3 where workspace_id = $1 and id = $2', [
          workspaceId,
          goalRunId,
          max,
        ]);
      await setMaxTokens(PLANNER_MIN_TOKEN_BUDGET - 1);
      const step = await liveStep(goalRunId, 'renew');
      await loseTask((await lastAttempt(step.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toEqual([
        expect.objectContaining({ status: 'failed', outcome_reason: 'token_budget_exhausted' }),
      ]);
      expect((await getGoal(goalRunId, requester)).usage.plannerRounds).toBe(0);
      expect(
        await raw(
          `select id from tasks where workspace_id = $1 and goal_run_id = $2 and purpose = 'planning'`,
          [workspaceId, goalRunId],
        ),
      ).toHaveLength(0);
      // No planner ran: the one round the budget allows is still there for the next failure.
      await setMaxTokens(BUDGET.maxTokens);
      await call(human(requester), 'resume_goal', { goalRunId, retrySteps: ['renew'] });
      await advanceOnce(goalRunId, requester);
      await loseTask((await lastAttempt(step.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const [, second, ...more] = await rounds(goalRunId);
      expect(more).toEqual([]);
      expect(second).toMatchObject({ status: 'running', step_attempt: 2 });
      expect((await getGoal(goalRunId, requester)).usage.plannerRounds).toBe(1);
    });

    it('the goal’s usage names the planner’s tokens, already part of its tokens (S11 GO10)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId, step } = await failedForPerson(requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const before = (await getGoal(goalRunId, requester)).usage;
      expect(before).toMatchObject({ plannerTokens: 0, plannerRounds: 1, revisions: 0 });
      // Legacy 967 stage 2: what each Task used, and the part of it counted toward the budget.
      const spend = (taskId: string, tokens: number, counted: number) =>
        raw(
          'update tasks set tokens_used = $3, tokens_counted = $4 where workspace_id = $1 and id = $2',
          [workspaceId, taskId, tokens, counted],
        );
      await spend((await plannerTask(round.id)).id, 2500, 400);
      // The step's own Task spends too: only the planner's count as the planner's.
      await spend((await lastAttempt(step.id)).id, 700, 700);
      const after = (await getGoal(goalRunId, requester)).usage;
      expect(after).toMatchObject({
        tokens: before.tokens + 3200,
        tokensCounted: before.tokensCounted + 1100,
        plannerTokens: 2500,
      });
      const listed = (
        (await call(human(requester), 'list_goals', {})) as {
          items: { id: string; usage: { plannerTokens: number } }[];
        }
      ).items.find((item) => item.id === goalRunId);
      expect(listed?.usage.plannerTokens).toBe(2500);
    });

    // ----- review #493 on #866 P2-2: what a step's Worker could do, read for real --------------

    async function newGate(
      grantTo: readonly string[] = [],
      connectionSecretSalt = 'go9b-salt',
    ): Promise<string> {
      const gatekeeperId = await admin(async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const registered = await registerGatekeeper(client, workspaceId, {
          name: `go9b-gate-${randomUUID().slice(0, 8)}`,
          transportKind: 'http',
          target: 'example-system',
          endpoint: 'http://127.0.0.1:9',
          connectionSecretSalt,
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        return registered.gatekeeperId;
      });
      for (const principal of grantTo) {
        await admin((client) =>
          client.query(
            `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
             values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
            [workspaceId, principal, gatekeeperId, ownerId],
          ),
        );
      }
      return gatekeeperId;
    }

    /** Under apply_minor, the failing step `renew` given `spec` by the planner: how the platform
     *  classed it, and where the run is. */
    async function classedWith(
      requester: string,
      spec: Record<string, unknown>,
      plan?: Record<string, unknown>,
    ) {
      const goalRunId = await startGoal(requester, 'apply_minor', plan);
      const step = await liveStep(goalRunId, 'renew');
      await loseTask((await lastAttempt(step.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const round = await onlyRound(goalRunId);
      const goal = await getGoal(goalRunId, requester);
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: changeStep(goal, 'renew', (entry) => ({ ...entry, input: { step: 'again' }, spec })),
        reason: 'The same Worker, set up another way.',
      });
      await advanceOnce(goalRunId, requester);
      return { goalRunId, round: await onlyRound(goalRunId), run: await goalRow(goalRunId) };
    }

    /** The round's reasons as get_goal reads them back (what the console names). */
    const readReasons = async (goalRunId: string, by: string) =>
      (await getGoal(goalRunId, by)).planningRounds.map((round) => round.classReasons);

    it('a step whose Worker would request actions is a major revision, its capability named (K7)', async () => {
      const requester = await newPrincipal('member');
      // The step already reached the gate it requests actions through: only the capability is new.
      const held = await newGate([requester]);
      const { goalRunId, round, run } = await classedWith(
        requester,
        { gates: [held], capabilities: ['request_action'] },
        {
          steps: [
            {
              key: 'renew',
              worker,
              input: { step: 'renew' },
              maxAttempts: 1,
              spec: { gates: [held] },
            },
          ],
        },
      );
      expect(round).toMatchObject({ status: 'proposed', revision_class: 'major' });
      expect(round.class_reasons).toEqual([
        { code: 'execution_step', stepKey: 'renew', capabilities: ['request_action'] },
      ]);
      expect(await readReasons(goalRunId, requester)).toEqual([
        [{ code: 'execution_step', stepKey: 'renew', capabilities: ['request_action'] }],
      ]);
      expect(run).toMatchObject({ status: 'paused', pause_reason: 'needs_decision' });
    });

    it('a gate the step did not reach is a major revision, even one the requester holds, only to read (coordinator on #866 P3-2)', async () => {
      const requester = await newPrincipal('member');
      const held = await newGate([requester]);
      const { goalRunId, round, run } = await classedWith(requester, { gates: [held] });
      expect(round).toMatchObject({ status: 'proposed', revision_class: 'major' });
      expect(round.class_reasons).toEqual([
        { code: 'gate_added', stepKey: 'renew', gates: [held] },
      ]);
      // get_goal reads the gate back (UX on #866: the console names it).
      expect(await readReasons(goalRunId, requester)).toEqual([
        [{ code: 'gate_added', stepKey: 'renew', gates: [held] }],
      ]);
      expect(run).toMatchObject({ status: 'paused', pause_reason: 'needs_decision' });
    });

    it('a gate the requester lacks: major, it would not start without a person (K6, K8)', async () => {
      const requester = await newPrincipal('member');
      const lacked = await newGate();
      const { goalRunId, round } = await classedWith(requester, { gates: [lacked] });
      expect(round).toMatchObject({ status: 'proposed', revision_class: 'major' });
      expect(round.class_reasons).toEqual([
        { code: 'gate_added', stepKey: 'renew', gates: [lacked] },
        { code: 'admission_blocked', stepKey: 'renew' },
      ]);
      // A reason about no gate or capability reads back without either.
      expect(await readReasons(goalRunId, requester)).toEqual([
        [
          { code: 'gate_added', stepKey: 'renew', gates: [lacked] },
          { code: 'admission_blocked', stepKey: 'renew' },
        ],
      ]);
    });

    it('a step that keeps the gate it had, changed otherwise, stays minor and is applied', async () => {
      const requester = await newPrincipal('member');
      const held = await newGate([requester]);
      const plan = {
        steps: [
          {
            key: 'renew',
            worker,
            input: { step: 'renew' },
            maxAttempts: 1,
            spec: { gates: [held] },
          },
        ],
      };
      const { round, run } = await classedWith(requester, { gates: [held] }, plan);
      expect(round).toMatchObject({
        status: 'applied',
        revision_class: 'minor',
        class_reasons: [],
      });
      expect(run).toMatchObject({ status: 'running', current_revision: 2 });
    });

    it('the platform never adopts a revision on its own for a run that is not running (K17)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedRunning(requester);
      const round = await onlyRound(goalRunId);
      await raw(
        `update goal_runs set status = 'paused', pause_reason = 'requested', paused_by = $3,
                paused_by_authority = 'requester'
          where workspace_id = $1 and id = $2`,
        [workspaceId, goalRunId, requester],
      );
      const goal = await getGoal(goalRunId, requester);
      const plan = changeStep(goal, 'renew', (entry) => ({ ...entry, worker: otherWorker }));
      await expect(
        asApp(requester, async (client) => {
          const locked = await lockGoalRun(client, workspaceId, goalRunId);
          if (!locked) throw new Error('no run');
          const candidate = await checkRevisionCandidate(client, workspaceId, locked, {
            plan,
            lock: true,
          });
          await adoptRevision(client, workspaceId, locked, candidate, {
            actorId: requester,
            reason: null,
            budgetChanged: false,
            checkAccounts: false,
            autonomy: { planningRoundId: round.id },
          });
        }),
      ).rejects.toThrow(/adopts a planner revision only while the run is running/);
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'paused', current_revision: 1 });
    });

    // ----- review #493 on #866 P2-2: goal/0015's guards, each on its own -------------------------

    const plannerPrincipal = async () => {
      const [row] = await raw<{ id: string }>(
        "select id from principals where workspace_id = $1 and display_name = '__goal_planner__'",
        [workspaceId],
      );
      if (!row) throw new Error('no planner Principal');
      return row.id;
    };

    /** A planner revision 2 of `goalRunId`, written past every guard, `status` as given. */
    async function plannerRevision(goalRunId: string, by: string, status: 'proposed' | 'accepted') {
      const goal = await getGoal(goalRunId, by);
      await raw(
        `insert into plan_revisions (workspace_id, goal_run_id, revision, status, based_on_revision,
           plan, proposed_by, removals, decided_by, decided_at)
         values ($1, $2, 2, $3, 1, $4::jsonb, $5, '{}'::jsonb, $6, $7)`,
        [
          workspaceId,
          goalRunId,
          status,
          JSON.stringify(changeStep(goal, 'renew', (entry) => ({ ...entry, worker: otherWorker }))),
          await plannerPrincipal(),
          status === 'accepted' ? by : null,
          status === 'accepted' ? new Date() : null,
        ],
      );
    }

    const acceptRevision2 = (goalRunId: string, by: string) =>
      asApp(by, (client) =>
        client.query(
          `update plan_revisions set status = 'accepted', decided_by = $3, decided_at = now()
            where workspace_id = $1 and goal_run_id = $2 and revision = 2`,
          [workspaceId, goalRunId, by],
        ),
      );

    it('a running run takes a planner revision only through its autonomous round under apply_minor (S1, S2, S3)', async () => {
      const requester = await newPrincipal('member');
      // The round that runs is a proposal round (S3: the kind is checked).
      const proposalKind = await failedRunning(requester);
      const round = await onlyRound(proposalKind.goalRunId);
      await raw(
        "update goal_planning_rounds set kind = 'proposal' where workspace_id = $1 and id = $2",
        [workspaceId, round.id],
      );
      await plannerRevision(proposalKind.goalRunId, requester, 'proposed');
      expect(await dbRefusal(acceptRevision2(proposalKind.goalRunId, requester))).toMatch(
        /takes a planner revision only from its autonomous round/,
      );
      // The leave is propose (S2: the mode is checked).
      const proposeLeave = await failedRunning(requester);
      await raw(
        "update goal_planner_delegations set mode = 'propose' where workspace_id = $1 and goal_run_id = $2",
        [workspaceId, proposeLeave.goalRunId],
      );
      await plannerRevision(proposeLeave.goalRunId, requester, 'proposed');
      expect(await dbRefusal(acceptRevision2(proposeLeave.goalRunId, requester))).toMatch(
        /under the requester's apply_minor leave/,
      );
    });

    it('an autonomous round opens only on a running run, and is never classed at open (S4, S14)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId, step } = await failedRunning(requester);
      await call(human(requester), 'pause_goal', { goalRunId });
      const [failed] = await raw<{ attempt_count: number; failure_category: string }>(
        'select attempt_count, failure_category from step_runs where workspace_id = $1 and id = $2',
        [workspaceId, step.id],
      );
      if (!failed) throw new Error('no step');
      const open = (extra: string, values: string) =>
        asApp(requester, (client) =>
          client.query(
            `insert into goal_planning_rounds (workspace_id, goal_run_id, based_on_revision,
               step_run_id, step_attempt, failure_category, kind${extra})
             values ($1, $2, 1, $3, $4, $5, 'autonomous'${values})`,
            [workspaceId, goalRunId, step.id, failed.attempt_count, failed.failure_category],
          ),
        );
      expect(await dbRefusal(open('', ''))).toMatch(
        /opens while its goal run is running, not paused/,
      );
      await raw(
        `update goal_runs set status = 'running', pause_reason = null, paused_by = null,
                paused_by_authority = null
          where workspace_id = $1 and id = $2`,
        [workspaceId, goalRunId],
      );
      expect(await dbRefusal(open(', revision_class', ", 'minor'"))).toMatch(
        /classed when it settles/,
      );
    });

    it('an applied round needs the apply_minor leave, an accepted planner revision and a minor class (S7, S8, S11)', async () => {
      const requester = await newPrincipal('member');
      const applied = (goalRunId: string, roundId: string, cls = 'minor', reasons = '[]') =>
        asApp(requester, (client) =>
          client.query(
            `update goal_planning_rounds set status = 'applied', revision = 2, revision_class = $3,
               class_reasons = $4::jsonb, settled_at = now()
             where workspace_id = $1 and id = $2`,
            [workspaceId, roundId, cls, reasons],
          ),
        );
      // S8: the revision is still proposed.
      const notAccepted = await failedRunning(requester);
      const first = await onlyRound(notAccepted.goalRunId);
      await plannerRevision(notAccepted.goalRunId, requester, 'proposed');
      expect(await dbRefusal(applied(notAccepted.goalRunId, first.id))).toMatch(
        /revision is the planner's, on the round's base, accepted/,
      );
      // S7: the leave is not apply_minor.
      const noLeave = await failedRunning(requester);
      const second = await onlyRound(noLeave.goalRunId);
      await plannerRevision(noLeave.goalRunId, requester, 'accepted');
      await raw(
        "update goal_planner_delegations set mode = 'propose' where workspace_id = $1 and goal_run_id = $2",
        [workspaceId, noLeave.goalRunId],
      );
      expect(await dbRefusal(applied(noLeave.goalRunId, second.id))).toMatch(
        /only under the requester's apply_minor leave/,
      );
      // S11: what the platform applies is minor.
      const major = await failedRunning(requester);
      const third = await onlyRound(major.goalRunId);
      await plannerRevision(major.goalRunId, requester, 'accepted');
      expect(
        await dbRefusal(
          applied(
            major.goalRunId,
            third.id,
            'major',
            '[{"code":"unresolvable","stepKey":"renew"}]',
          ),
        ),
      ).toMatch(/goal_planning_rounds_revision_class/);
    });

    it('a round’s reasons fit its class and its kind never changes; only the platform’s planning stops for a step that keeps failing (S9, S12, S13)', async () => {
      const requester = await newPrincipal('member');
      const { goalRunId } = await failedRunning(requester);
      const round = await onlyRound(goalRunId);
      await plannerRevision(goalRunId, requester, 'proposed');
      const update = (set: string) =>
        asApp(requester, (client) =>
          client.query(
            `update goal_planning_rounds set ${set} where workspace_id = $1 and id = $2`,
            [workspaceId, round.id],
          ),
        );
      expect(
        await dbRefusal(
          update("status = 'proposed', revision = 2, revision_class = 'major', settled_at = now()"),
        ),
      ).toMatch(/goal_planning_rounds_class_reasons/);
      expect(
        await dbRefusal(
          update(
            `status = 'proposed', revision = 2, revision_class = 'minor', settled_at = now(),
             class_reasons = '[{"code":"unresolvable","stepKey":"renew"}]'::jsonb`,
          ),
        ),
      ).toMatch(/goal_planning_rounds_class_reasons/);
      expect(await dbRefusal(update("kind = 'proposal'"))).toMatch(/never changes/);

      const paused = await failedForPerson(requester);
      const [proposal] = await rounds(paused.goalRunId);
      if (!proposal) throw new Error('no round');
      await raw('delete from goal_planning_rounds where workspace_id = $1 and id = $2', [
        workspaceId,
        proposal.id,
      ]);
      const [failed] = await raw<{ attempt_count: number; failure_category: string }>(
        'select attempt_count, failure_category from step_runs where workspace_id = $1 and id = $2',
        [workspaceId, paused.step.id],
      );
      if (!failed) throw new Error('no step');
      expect(
        await dbRefusal(
          asApp(requester, (client) =>
            client.query(
              `insert into goal_planning_rounds (workspace_id, goal_run_id, based_on_revision,
                 step_run_id, step_attempt, failure_category, status, outcome_reason, settled_at)
               values ($1, $2, 1, $3, $4, $5, 'failed', 'step_keeps_failing', now())`,
              [
                workspaceId,
                paused.goalRunId,
                paused.step.id,
                failed.attempt_count,
                failed.failure_category,
              ],
            ),
          ),
        ),
      ).toMatch(/only the platform's own planning stops/);
    });

    it('an autonomous round may be abandoned run_left_pause, as GO9a’s code writes; a proposal round never run_not_running (#488 P2-1 on #866, S10)', async () => {
      const requester = await newPrincipal('member');
      const autonomous = await failedRunning(requester);
      const round = await onlyRound(autonomous.goalRunId);
      await asApp(requester, (client) =>
        client.query(
          `update goal_planning_rounds set status = 'abandoned', outcome_reason = 'run_left_pause',
             settled_at = now()
           where workspace_id = $1 and id = $2`,
          [workspaceId, round.id],
        ),
      );
      expect(await onlyRound(autonomous.goalRunId)).toMatchObject({
        status: 'abandoned',
        outcome_reason: 'run_left_pause',
      });

      const paused = await failedForPerson(requester);
      const [proposal] = await rounds(paused.goalRunId);
      if (!proposal) throw new Error('no round');
      expect(
        await dbRefusal(
          asApp(requester, (client) =>
            client.query(
              `update goal_planning_rounds set status = 'abandoned', outcome_reason = 'run_not_running',
                 settled_at = now()
               where workspace_id = $1 and id = $2`,
              [workspaceId, proposal.id],
            ),
          ),
        ),
      ).toMatch(/a proposal round is abandoned because its run left the pause/);
    });

    // ----- S11 GO10b: the planner when the goal's acceptance did not pass ----------------------

    const STATUS_OPERATION: Operation = {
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
    const RESTART_OPERATION: Operation = {
      ...STATUS_OPERATION,
      name: 'svc.restart',
      binding: { kind: 'http', method: 'POST', path: '/restart' },
      mode: 'execute',
    };
    let statusGate: string | undefined;

    /** A gate with a published observe-class `svc.status`, for the goal's acceptance check, and an
     *  execute-class `svc.restart`, for an operation step. */
    async function acceptanceGate(): Promise<string> {
      if (statusGate) return statusGate;
      statusGate = await admin(async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const registered = await registerGatekeeper(client, workspaceId, {
          name: `go10b-gate-${randomUUID().slice(0, 8)}`,
          transportKind: 'http',
          target: 'example-system',
          endpoint: 'http://127.0.0.1:9',
          connectionSecretSalt: 'go10b-salt',
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        await importManifest(client, workspaceId, {
          gatekeeperId: registered.gatekeeperId,
          operations: [STATUS_OPERATION, RESTART_OPERATION],
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: activity.id,
        });
        for (const { name } of [STATUS_OPERATION, RESTART_OPERATION]) {
          await publishOperation(client, workspaceId, {
            gatekeeperId: registered.gatekeeperId,
            name,
            actor: { principalId: ownerId, role: 'owner' },
          });
        }
        return registered.gatekeeperId;
      });
      return statusGate;
    }

    /** One step `renew`, and one check the platform makes of the goal: `served`. */
    const checkedPlan = async () => ({
      ...planOf([{ key: 'renew' }]),
      acceptance: [
        {
          kind: 'observe_predicate',
          key: 'served',
          check: {
            gatekeeperId: await acceptanceGate(),
            operation: 'svc.status',
            params: {},
            expect: { path: 'state', op: 'eq', value: 'serving' },
          },
        },
      ],
    });

    /** The live step `key`'s last attempt reports success. */
    async function succeed(goalRunId: string, key: string, requesterId: string) {
      const attempt = await lastAttempt((await liveStep(goalRunId, key)).id);
      await dispatchCapability({ pool }, await workerOf(attempt.id), 'report_task_result', {
        summary: `${key} done`,
      });
      await advanceOnce(goalRunId, requesterId);
    }

    /** The executor's verdict on a check of the latest verification round, written as it would
     *  (an Observation that did not satisfy the predicate, or none at all) — no gate is called. */
    async function settleCheck(
      goalRunId: string,
      status: 'passed' | 'failed' | 'unavailable',
      checkKey = 'served',
    ) {
      const settled = await raw<{ round: number; observation_id: string | null }>(
        `update goal_acceptance_checks
            set status = $3, attempts = 1, first_attempt_at = now(), settled_at = now(),
                observation_id = case when $3 = 'unavailable' then null else gen_random_uuid() end,
                last_error = case $3 when 'failed' then 'predicate_unsatisfied'
                                     when 'unavailable' then 'gatekeeper_unreachable' end
          where workspace_id = $1 and goal_run_id = $2 and check_key = $4 and status = 'pending'
            and round = (select max(round) from goal_acceptance_checks
                          where workspace_id = $1 and goal_run_id = $2)
          returning round, observation_id::text`,
        [workspaceId, goalRunId, status, checkKey],
      );
      const row = settled[0];
      if (!row) throw new Error(`no pending check ${checkKey}`);
      return row;
    }

    /** Started with the leave in `planner`, its step done, the goal being verified (round 1). */
    async function verifying(requesterId: string, planner: GoalPlannerMode | false = 'propose') {
      const goalRunId = await startGoal(requesterId, planner, await checkedPlan());
      await succeed(goalRunId, 'renew', requesterId);
      expect((await goalRow(goalRunId)).status).toBe('verifying');
      return goalRunId;
    }

    const acceptanceRounds = (goalRunId: string) =>
      raw<{
        id: string;
        kind: string;
        status: string;
        acceptance_round: number | null;
        step_run_id: string | null;
        outcome_reason: string | null;
        detail: string | null;
        revision: number | null;
      }>(
        `select id, kind, status, acceptance_round, step_run_id, outcome_reason, detail, revision
           from goal_planning_rounds where workspace_id = $1 and goal_run_id = $2
          order by created_at`,
        [workspaceId, goalRunId],
      );

    const setQuota = (value: number | null) =>
      value === null
        ? raw(
            `delete from quotas where workspace_id = $1
               and key = 'task.max_concurrent_worker_runs_per_user'`,
            [workspaceId],
          )
        : raw(
            `insert into quotas (workspace_id, key, value)
             values ($1, 'task.max_concurrent_worker_runs_per_user', $2)
             on conflict (workspace_id, key) do update set value = excluded.value`,
            [workspaceId, value],
          );

    describe('OC-1: a step’s reading held to what the platform sees', () => {
      const SEEN = 'zz-what-the-gate-said';
      const SCHEMA = { type: 'object', properties: { state: { type: 'string' } } };
      const compare = async () => ({
        kind: 'observe_compare',
        key: 'as_reported',
        reading: { path: 'state' },
        observe: { gatekeeperId: await acceptanceGate(), operation: 'svc.status', path: 'state' },
        relation: 'equals',
      });
      const serving = async () => ({
        kind: 'observe_predicate',
        key: 'serving',
        check: {
          gatekeeperId: await acceptanceGate(),
          operation: 'svc.status',
          expect: { path: 'state', op: 'eq', value: 'serving' },
        },
      });
      const comparing = async (key: string, others: readonly unknown[] = []) => ({
        key,
        worker,
        maxAttempts: 1,
        outputSchema: SCHEMA,
        acceptance: [...others, await compare()],
      });

      /** Each step's Worker reports its `states`, and every check of them is made while the gate says
       *  {@link SEEN}. */
      async function reportState(goalRunId: string, states: Record<string, string>, by: string) {
        for (const [key, state] of Object.entries(states)) {
          const attempt = await lastAttempt((await liveStep(goalRunId, key)).id);
          await dispatchCapability({ pool }, await workerOf(attempt.id), 'report_task_result', {
            summary: 'read it',
            output: { state },
          });
        }
        await advanceOnce(goalRunId, by);
        const gatekeeperClient = {
          observe: async () => ({ data: { state: SEEN } }),
        } as unknown as GatekeeperClient;
        for (const due of await listDueAcceptanceChecks(pool, 1000)) {
          if (due.goalRunId !== goalRunId) continue;
          await runAcceptanceCheck(
            { pool, gatekeeperClient, options: { maxAttempts: 1, backoffMs: () => 0 } },
            due,
          );
        }
        await parkGoal(goalRunId);
      }
      const paused = { status: 'paused', pause_reason: 'needs_decision', current_revision: 1 };

      it.each<[GoalPlannerMode, boolean]>([
        ['propose', false],
        ['apply_minor', false],
        ['propose', true],
        ['apply_minor', true],
      ])(
        'one that differs is the requester’s to decide, never the planner’s: %s, another check of the round failed too: %s',
        async (mode, another) => {
          const requester = await newPrincipal('member');
          const goalRunId = await startGoal(requester, mode, {
            steps: [await comparing('read', another ? [await serving()] : [])],
          });
          await reportState(goalRunId, { read: 'another' }, requester);
          for (let time = 0; time < 2; time += 1) {
            await advanceOnce(goalRunId, requester);
            expect(await goalRow(goalRunId)).toMatchObject(paused);
            expect(await autonomyRounds(goalRunId)).toEqual([]);
          }
        },
      );

      it.each<[GoalPlannerMode, string]>([
        ['propose', 'proposal'],
        ['apply_minor', 'autonomous'],
      ])('agreed, another check’s failure is planned for as before: %s', async (mode, kind) => {
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, mode, {
          steps: [await comparing('read', [await serving()])],
        });
        await reportState(goalRunId, { read: SEEN }, requester);
        await advanceOnce(goalRunId, requester);
        const round = await onlyRound(goalRunId);
        expect(round).toMatchObject({ kind, status: 'running' });
        // I-OC6: nor is the planner told what the platform saw.
        const { input } = await plannerTask(round.id);
        expect(JSON.stringify(input)).toContain('verification_failed');
        expect(JSON.stringify(input.failedStep)).not.toContain(SEEN);
      });

      it('beside a step that differs, another’s failure under apply_minor is only proposed for: what the planner would change waits for the requester', async () => {
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, 'apply_minor', {
          steps: [
            await comparing('read'),
            ...planOf([{ key: 'renew' }]).steps,
            { key: 'tidy', worker, maxAttempts: 1, acceptance: [await serving()] },
          ],
        });
        // Two that fail in one advance tie on when they did; the one created first is asked about.
        await raw(
          `update step_runs set created_at = created_at - interval '1 second'
            where workspace_id = $1 and goal_run_id = $2 and step_key = 'renew'`,
          [workspaceId, goalRunId],
        );
        // All three failures are there for the one advance to read.
        await reportState(goalRunId, { read: 'another', tidy: 'done' }, requester);
        await loseTask((await lastAttempt((await liveStep(goalRunId, 'renew')).id)).id, requester);
        await advanceOnce(goalRunId, requester);
        expect(await goalRow(goalRunId)).toMatchObject(paused);
        await advanceOnce(goalRunId, requester);
        const round = await onlyRound(goalRunId);
        expect(round).toMatchObject({
          kind: 'proposal',
          status: 'running',
          step_run_id: (await liveStep(goalRunId, 'renew')).id,
        });
        const task = await plannerTask(round.id);
        expect(JSON.stringify(task.input)).not.toContain(SEEN);
        // Minor by its class, and it would do the other step again.
        const goal = await getGoal(goalRunId, requester);
        const plan = changeStep(goal, 'read', (entry) => ({ ...entry, input: { again: true } }));
        await report(task.id, { decision: 'revise', plan, reason: 'Read it again.' });
        await advanceOnce(goalRunId, requester);
        expect(await onlyRound(goalRunId)).toMatchObject({
          status: 'proposed',
          revision: 2,
          revision_class: 'minor',
        });
        expect(await goalRow(goalRunId)).toMatchObject(paused);

        // Resumed without the step that differs tried again, the run takes nothing on its own: not
        // the failure no round was opened for, nor a new one.
        await call(human(requester), 'decide_plan_revision', {
          goalRunId,
          revision: 2,
          decision: 'reject',
        });
        await call(human(requester), 'resume_goal', { goalRunId, retrySteps: ['renew'] });
        await advanceOnce(goalRunId, requester);
        expect(await goalRow(goalRunId)).toMatchObject({ status: 'running' });
        expect(await autonomyRounds(goalRunId)).toHaveLength(1);
        await loseTask((await lastAttempt((await liveStep(goalRunId, 'renew')).id)).id, requester);
        await advanceOnce(goalRunId, requester);
        expect(await goalRow(goalRunId)).toMatchObject(paused);
        expect((await autonomyRounds(goalRunId)).map((each) => each.kind)).not.toContain(
          'autonomous',
        );
      });

      it('a minor revision the planner reported before a reading turned out to differ is not adopted', async () => {
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, 'apply_minor', {
          steps: [await comparing('read'), ...planOf([{ key: 'renew' }]).steps],
        });
        await loseTask((await lastAttempt((await liveStep(goalRunId, 'renew')).id)).id, requester);
        await advanceOnce(goalRunId, requester);
        const round = await onlyRound(goalRunId);
        expect(round).toMatchObject({ kind: 'autonomous', status: 'running' });
        const plan = changeStep(await getGoal(goalRunId, requester), 'read', (entry) => ({
          ...entry,
          input: { again: true },
        }));
        await reportState(goalRunId, { read: 'another' }, requester);
        await report((await plannerTask(round.id)).id, {
          decision: 'revise',
          plan,
          reason: 'Read it again.',
        });
        await advanceOnce(goalRunId, requester);
        expect(await goalRow(goalRunId)).toMatchObject(paused);
        expect(await onlyRound(goalRunId)).toMatchObject({ status: 'abandoned', revision: null });
      });

      it('a step stands failed on its reading for that attempt alone: tried again, or its work planned otherwise, its next failure is the planner’s as any other', async () => {
        const standing = (goalRunId: string) =>
          admin(async (client) => [
            ...(await stepsFailedOnReading(client, workspaceId, goalRunId)),
          ]);
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, 'apply_minor', {
          steps: [await comparing('read'), ...planOf([{ key: 'renew' }]).steps],
        });
        await reportState(goalRunId, { read: 'another' }, requester);
        await advanceOnce(goalRunId, requester);
        const read = await liveStep(goalRunId, 'read');
        expect(await standing(goalRunId)).toEqual([read.id]);

        await call(human(requester), 'resume_goal', { goalRunId, retrySteps: ['read'] });
        expect(await standing(goalRunId)).toEqual([]);
        await advanceOnce(goalRunId, requester);
        expect(await standing(goalRunId)).toEqual([]);
        await loseTask((await lastAttempt(read.id)).id, requester);
        expect(await standing(goalRunId)).toEqual([]);
        await advanceOnce(goalRunId, requester);
        expect(await standing(goalRunId)).toEqual([]);
        expect(await onlyRound(goalRunId)).toMatchObject({
          kind: 'autonomous',
          status: 'running',
          step_run_id: read.id,
          step_attempt: 2,
        });

        const planned = await startGoal(requester, 'apply_minor', {
          steps: [await comparing('read'), ...planOf([{ key: 'renew' }]).steps],
        });
        await reportState(planned, { read: 'another' }, requester);
        await advanceOnce(planned, requester);
        expect(await standing(planned)).toHaveLength(1);
        const goal = await getGoal(planned, requester);
        await call(human(requester), 'revise_goal', {
          goalRunId: planned,
          basedOnRevision: 1,
          reason: 'Read it another way.',
          plan: changeStep(goal, 'read', (entry) => ({ ...entry, input: { again: true } })),
        });
        expect(await standing(planned)).toEqual([]);
      });

      it('a revision of the planner’s that adds one is the requester’s to accept, under apply_minor too', async () => {
        const requester = await newPrincipal('member');
        const { goalRunId } = await failedRunning(requester);
        const goal = await getGoal(goalRunId, requester);
        const added = await comparing('renew');
        await report((await plannerTask((await onlyRound(goalRunId)).id)).id, {
          decision: 'revise',
          plan: changeStep(goal, 'renew', () => added),
          reason: 'The platform looks for itself.',
        });
        await advanceOnce(goalRunId, requester);
        expect(await onlyRound(goalRunId)).toMatchObject({
          status: 'proposed',
          revision_class: 'major',
          class_reasons: [{ code: 'step_acceptance_changed', stepKey: 'renew' }],
        });
        expect(await goalRow(goalRunId)).toMatchObject(paused);
      });

      it('a person’s read of one is masked as any check’s and any output’s: its call, its paths, both values', async () => {
        const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, false, { steps: [await comparing('read')] });
        await reportState(goalRunId, { read: 'another' }, requester);
        // As kept by a version that knew less of what a credential looks like.
        await raw(
          `update step_acceptance_checks
              set reading = to_jsonb($3::text),
                  compare_check = jsonb_set(jsonb_set(compare_check, '{observe,params}', $4),
                                            '{reading,path}', to_jsonb($5::text))
            where workspace_id = $1 and goal_run_id = $2`,
          [
            workspaceId,
            goalRunId,
            `Bearer ${FAKE}`,
            JSON.stringify({ host: 'web-1', password: 'plain' }),
            `rows[?note=='Bearer ${FAKE}'].name | [0]`,
          ],
        );
        await raw(
          `update observations set content = jsonb_set(content, '{value}', to_jsonb($3::text))
            where workspace_id = $1 and content ->> 'goalRunId' = $2`,
          [workspaceId, goalRunId, `token=${FAKE}`],
        );
        const goal = await getGoal(goalRunId, requester);
        const [check] = goal.acceptance.steps[0]?.rounds[0]?.checks ?? [];
        expect(check?.compare?.observe.params).toEqual({ host: 'web-1', password: '[redacted]' });
        expect(check?.compare?.reading.path).toContain('[redacted]');
        expect(check?.compared?.reading).toContain('[redacted]');
        expect(check?.compared?.observed).toContain('[redacted]');
        expect(JSON.stringify(goal)).not.toContain(FAKE);
      });

      it('get_goal gives both values to a person alone: an agent on a Handle and a service account have the verdict and its code', async () => {
        const requester = await newPrincipal('member');
        const goalRunId = await startGoal(requester, false, { steps: [await comparing('read')] });
        const attempt = await lastAttempt((await liveStep(goalRunId, 'read')).id);
        const agent = await workerOf(attempt.id);
        await reportState(goalRunId, { read: 'another' }, requester);
        await advanceOnce(goalRunId, requester);
        const checkOf = (goal: unknown) =>
          GoalDetailWireSchema.parse(goal).acceptance.steps[0]?.rounds[0]?.checks[0];
        const told = {
          kind: 'observe_compare',
          status: 'failed',
          lastError: 'reading_differs',
          compare: { relation: 'equals', reading: { path: 'state' } },
        };
        expect(checkOf(await getGoal(goalRunId, requester))).toMatchObject({
          ...told,
          compared: { reading: 'another', observed: SEEN, onlyInReading: null },
        });
        expect(checkOf(await getGoal(goalRunId, ownerId))?.compared).toMatchObject({
          observed: SEEN,
        });

        if (agent.channel !== 'handle') throw new Error('not a Handle');
        const entry: ResolvedCaller = {
          ...agent,
          claims: {
            ...agent.claims,
            scope: {
              ...agent.claims.scope,
              capabilities: [...agent.claims.scope.capabilities, 'get_goal'],
            },
          },
        };
        const service = human(ownerId);
        if (service.channel !== 'human') throw new Error('not on the human channel');
        const serviceAccount: ResolvedCaller = {
          ...service,
          principal: { ...service.principal, kind: 'service' },
        };
        for (const caller of [entry, serviceAccount]) {
          const read = await call(caller, 'get_goal', { goalRunId });
          expect(checkOf(read)).toMatchObject({ ...told, compared: null });
          expect(JSON.stringify(read)).not.toContain(SEEN);
        }
      });
    });

    it('the goal’s acceptance not passing opens a proposal round for it; the planner adds a step, the requester accepts, the goal is achieved (S11 GO10b)', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await verifying(requester);
      const failed = await settleCheck(goalRunId, 'failed');
      await advanceOnce(goalRunId, requester);
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
      const [round, ...more] = await acceptanceRounds(goalRunId);
      expect(more).toEqual([]);
      expect(round).toMatchObject({
        kind: 'proposal',
        status: 'running',
        acceptance_round: 1,
        step_run_id: null,
      });
      if (!round) throw new Error('no round');

      // What the planner reads: the checks that did not pass, never what they observed (I-PL7).
      const task = await plannerTask(round.id);
      expect(task.input.failedStep).toBeUndefined();
      expect(task.input.failedAcceptance).toEqual({
        round: 1,
        checks: [
          {
            key: 'served',
            kind: 'observe_predicate',
            status: 'failed',
            lastError: 'predicate_unsatisfied',
          },
        ],
      });
      expect(JSON.stringify(task.input)).not.toContain(failed.observation_id as string);
      expect(task.input.budget).toMatchObject({ plannerRoundsLeft: BUDGET.maxRevisions - 1 });
      // RS4-3: what was spent in money is the owner's to read, never the planner's.
      expect(JSON.stringify(task.input)).not.toMatch(/"[^"]*(usd|price)[^"]*":/i);

      const before = await getGoal(goalRunId, requester);
      expect(before.planningRounds).toMatchObject([
        {
          id: round.id,
          point: 'goal_acceptance',
          acceptanceRound: 1,
          stepRunId: null,
          stepKey: null,
          stepAttempt: null,
          failureCategory: null,
          kind: 'proposal',
          status: 'running',
          taskId: task.id,
        },
      ]);

      await report(task.id, {
        decision: 'revise',
        plan: {
          ...before.planRevision.plan,
          steps: [
            ...(before.planRevision.plan.steps as Record<string, unknown>[]),
            { key: 'reload', worker, input: { step: 'reload' }, maxAttempts: 1 },
          ],
        },
        reason: 'The certificate is renewed but the site still serves the old one; reload it.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await acceptanceRounds(goalRunId)).toMatchObject([
        { status: 'proposed', revision: 2 },
      ]);
      expect((await goalRow(goalRunId)).status).toBe('paused');

      await call(human(requester), 'decide_plan_revision', {
        goalRunId,
        revision: 2,
        decision: 'accept',
        resume: true,
      });
      await advanceOnce(goalRunId, requester);
      // The step that succeeded stands; only the new one runs.
      expect((await liveStep(goalRunId, 'renew')).attempt_count).toBe(1);
      await succeed(goalRunId, 'reload', requester);
      expect((await goalRow(goalRunId)).status).toBe('verifying');
      expect(await settleCheck(goalRunId, 'passed')).toMatchObject({ round: 2 });
      await advanceOnce(goalRunId, requester);
      expect((await goalRow(goalRunId)).status).toBe('completed');
      expect(await acceptanceRounds(goalRunId)).toHaveLength(1);
    });

    it('the planner reads the checks that failed or were unavailable, never one that passed nor what any observed (S11 GO10b, #493 P3 on #872)', async () => {
      const requester = await newPrincipal('member');
      const plan = await checkedPlan();
      const goalRunId = await startGoal(requester, 'propose', {
        ...plan,
        acceptance: plan.acceptance.flatMap((check) => [
          check,
          { ...check, key: 'ok' },
          { ...check, key: 'down' },
        ]),
      });
      await succeed(goalRunId, 'renew', requester);
      expect((await goalRow(goalRunId)).status).toBe('verifying');
      const settled = [
        await settleCheck(goalRunId, 'passed', 'ok'),
        await settleCheck(goalRunId, 'failed', 'served'),
        await settleCheck(goalRunId, 'unavailable', 'down'),
      ];
      await advanceOnce(goalRunId, requester);
      const [round] = await acceptanceRounds(goalRunId);
      expect(round).toMatchObject({ kind: 'proposal', status: 'running', acceptance_round: 1 });
      if (!round) throw new Error('no round');
      const task = await plannerTask(round.id);
      expect(task.input.failedAcceptance).toEqual({
        round: 1,
        checks: [
          {
            key: 'down',
            kind: 'observe_predicate',
            status: 'unavailable',
            lastError: 'gatekeeper_unreachable',
          },
          {
            key: 'served',
            kind: 'observe_predicate',
            status: 'failed',
            lastError: 'predicate_unsatisfied',
          },
        ],
      });
      const observed = settled.flatMap((check) =>
        check.observation_id ? [check.observation_id] : [],
      );
      expect(observed).toHaveLength(2);
      for (const id of observed) expect(JSON.stringify(task.input)).not.toContain(id);
    });

    it('legacy 1173: the planner reads each step’s output as every read shows it — a value under a secret-named field hidden, saying so, and what is missing still missing', async () => {
      const requester = await newPrincipal('member');
      const plan = await checkedPlan();
      // A step key names a step, not a field: one that reads like a credential hides nothing.
      const keys = ['renew', 'rotate_token', 'inventory'] as const;
      const goalRunId = await startGoal(requester, 'propose', {
        ...plan,
        steps: planOf(keys.map((key) => ({ key }))).steps,
      });
      const reported: Record<(typeof keys)[number], Record<string, unknown>> = {
        renew: {
          db: { host: 'db-1', password: 'plain-word-1' },
          backup: { password: null },
          mirror: { password: '' },
          config: JSON.stringify({ host: 'db-2', password: 'plain-word-2' }),
        },
        rotate_token: { rotated: true, on: 'gateway-1' },
        // Too long to give whole: what the cut keeps is hidden too (`jsonb` keeps the shorter key
        // first).
        inventory: {
          password: 'plain-word-3',
          credentials: null,
          installedHosts: 'h'.repeat(PLANNER_OUTPUT_PREVIEW_CHARS),
        },
      };
      for (const key of keys) {
        const attempt = await lastAttempt((await liveStep(goalRunId, key)).id);
        await dispatchCapability({ pool }, await workerOf(attempt.id), 'report_task_result', {
          summary: `${key} done`,
          output: reported[key],
        });
        await advanceOnce(goalRunId, requester);
      }
      expect((await goalRow(goalRunId)).status).toBe('verifying');
      await settleCheck(goalRunId, 'failed');
      await advanceOnce(goalRunId, requester);
      const [round] = await acceptanceRounds(goalRunId);
      if (!round) throw new Error('no round');
      const input = (await plannerTask(round.id)).input as {
        outputs: Record<string, unknown>;
        rules: string[];
      };
      expect(JSON.stringify(input)).not.toContain('plain-word');
      expect(input.outputs.renew).toEqual({
        db: { host: 'db-1', password: '[redacted]' },
        backup: { password: null },
        mirror: { password: '' },
        config: JSON.stringify({ host: 'db-2', password: '[redacted]' }),
      });
      expect(input.outputs.rotate_token).toEqual(reported.rotate_token);
      const cut = input.outputs.inventory as { cutShort: boolean; json: string };
      expect(cut.cutShort).toBe(true);
      expect(
        cut.json.startsWith('{"password":"[redacted]","credentials":null,"installedHosts":"hhh'),
      ).toBe(true);
      expect(input.rules).toContainEqual(
        expect.stringMatching(/^in outputs, \[redacted\] .*never .*missing/),
      );
      expect(input.rules).toContain(
        'never write a credential: a gate authenticates with the credentials configured on it',
      );
      // What the steps stored stays as they reported it: a later step binds to it.
      const attempt = await lastAttempt((await liveStep(goalRunId, 'renew')).id);
      const [stored] = await raw<{ password: string }>(
        `select result #>> '{output,db,password}' as password from tasks where id = $1`,
        [attempt.id],
      );
      expect(stored?.password).toBe('plain-word-1');
    });

    it('one round per verification round: none again for the same one, its own for the next after a resume, counted as a planner round (S11 GO10b)', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await verifying(requester);
      await settleCheck(goalRunId, 'failed');
      await advanceOnce(goalRunId, requester);
      const [first] = await acceptanceRounds(goalRunId);
      if (!first) throw new Error('no round');
      await report((await plannerTask(first.id)).id, {
        decision: 'no_revision',
        reason: 'The check reads the site; a person must look at why it still fails.',
      });
      await advanceOnce(goalRunId, requester);
      await advanceOnce(goalRunId, requester);
      expect((await acceptanceRounds(goalRunId)).map((round) => round.status)).toEqual([
        'no_revision',
      ]);

      await call(human(requester), 'resume_goal', { goalRunId });
      await advanceOnce(goalRunId, requester);
      expect((await goalRow(goalRunId)).status).toBe('verifying');
      await settleCheck(goalRunId, 'failed');
      await advanceOnce(goalRunId, requester);
      const all = await acceptanceRounds(goalRunId);
      expect(all.map((round) => [round.acceptance_round, round.status])).toEqual([
        [1, 'no_revision'],
        [2, 'running'],
      ]);
      const second = await plannerTask(all[1]?.id as string);
      expect(second.input.budget).toMatchObject({ plannerRoundsLeft: BUDGET.maxRevisions - 2 });
      expect((await getGoal(goalRunId, requester)).usage.plannerRounds).toBe(2);
    });

    it('no round for a verification round of only unavailable checks, without the leave, or with no planner rounds left (S11 GO10b)', async () => {
      const requester = await newPrincipal('member');
      const unavailable = await verifying(requester);
      await settleCheck(unavailable, 'unavailable');
      await advanceOnce(unavailable, requester);
      expect(await goalRow(unavailable)).toMatchObject({
        status: 'paused',
        pause_reason: 'needs_decision',
      });
      expect(await acceptanceRounds(unavailable)).toEqual([]);

      const noLeave = await verifying(requester, false);
      await settleCheck(noLeave, 'failed');
      await advanceOnce(noLeave, requester);
      expect((await goalRow(noLeave)).pause_reason).toBe('needs_decision');
      expect(await acceptanceRounds(noLeave)).toEqual([]);

      const usedUp = await verifying(requester);
      await raw(
        'update goal_runs set budget_max_revisions = 0 where workspace_id = $1 and id = $2',
        [workspaceId, usedUp],
      );
      await settleCheck(usedUp, 'failed');
      await advanceOnce(usedUp, requester);
      await advanceOnce(usedUp, requester);
      expect(await acceptanceRounds(usedUp)).toMatchObject([
        {
          kind: 'proposal',
          status: 'failed',
          acceptance_round: 1,
          outcome_reason: 'revision_budget_exhausted',
          detail: '0 of 0 planner rounds already run',
        },
      ]);
    });

    it('no round for a verification round the plan or the run has moved on from (S11 GO10b)', async () => {
      const requester = await newPrincipal('member');
      const revised = await verifying(requester);
      const resumed = await verifying(requester);
      // The planner cannot start yet (the requester's concurrency): no round, the run waits.
      await setQuota(0);
      try {
        await settleCheck(revised, 'failed');
        await advanceOnce(revised, requester);
        expect(await acceptanceRounds(revised)).toEqual([]);
        // The requester revises the plan meanwhile: the checks are of an older revision.
        const goal = await getGoal(revised, requester);
        await call(human(requester), 'revise_goal', {
          goalRunId: revised,
          basedOnRevision: 1,
          plan: {
            ...goal.planRevision.plan,
            steps: [
              ...(goal.planRevision.plan.steps as Record<string, unknown>[]),
              { key: 'reload', worker, input: { step: 'reload' }, maxAttempts: 1 },
            ],
          },
        });
        await settleCheck(resumed, 'failed');
        await advanceOnce(resumed, requester);
        await call(human(requester), 'resume_goal', { goalRunId: resumed });
        // Paused for a decision again before verifying anew (what an advance in between could
        // do): the round the requester resumed from is no judgment point any more.
        await raw(
          `update goal_runs set status = 'paused', pause_reason = 'needs_decision'
            where workspace_id = $1 and id = $2`,
          [workspaceId, resumed],
        );
        await setQuota(null);
        await advanceOnce(revised, requester);
        await advanceOnce(resumed, requester);
        expect(await acceptanceRounds(revised)).toEqual([]);
        expect(await acceptanceRounds(resumed)).toEqual([]);
      } finally {
        await setQuota(null);
      }
    });

    it('under apply_minor the goal’s acceptance not passing gets a proposal round, never one the platform applies (S11 GO10b, I-PL6)', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await verifying(requester, 'apply_minor');
      await settleCheck(goalRunId, 'failed');
      await advanceOnce(goalRunId, requester);
      const [round] = await acceptanceRounds(goalRunId);
      expect(round).toMatchObject({ kind: 'proposal', status: 'running', acceptance_round: 1 });
      if (!round) throw new Error('no round');
      const goal = await getGoal(goalRunId, requester);
      // The same step's Worker set up another way: what a step's round would apply as minor.
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: {
          ...goal.planRevision.plan,
          steps: [
            ...(goal.planRevision.plan.steps as Record<string, unknown>[]),
            { key: 'renew-again', worker, input: { step: 'renew' }, maxAttempts: 1 },
          ],
        },
        reason: 'Renew again; the first renewal did not reach the site.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await acceptanceRounds(goalRunId)).toMatchObject([
        { kind: 'proposal', status: 'proposed', revision: 2 },
      ]);
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'paused', current_revision: 1 });
      expect(await revisionRow(goalRunId, 2)).toMatchObject({ status: 'proposed' });
    });

    it('the database holds a round to one anchor, a verification round to a proposal round, the latest round with a check that failed (S11 GO10b, goal/0016)', async () => {
      const requester = await newPrincipal('member');
      // Still verifying: no round opens for a run that is not paused for a decision.
      const still = await verifying(requester, false);
      await grantAsRaw(still, requester);
      const insertSql = (columns: string, values: string) =>
        `insert into goal_planning_rounds (workspace_id, goal_run_id, based_on_revision, ${columns})
         values ($1, $2, 1, ${values})`;
      /** As the kernel writes a round: the guard and the table's constraints. */
      const open = (goalRunId: string, columns: string, values: string) =>
        asApp(requester, (client) =>
          client.query(insertSql(columns, values), [workspaceId, goalRunId]),
        );
      /** The table's own constraints only (triggers off). */
      const unguardedOpen = (goalRunId: string, columns: string, values: string) =>
        raw(insertSql(columns, values), [workspaceId, goalRunId]);
      expect(await dbRefusal(open(still, 'acceptance_round', '1'))).toMatch(
        /paused for a decision and no owner holds it/,
      );

      const goalRunId = await verifying(requester, false);
      await settleCheck(goalRunId, 'failed');
      await advanceOnce(goalRunId, requester);
      expect(await acceptanceRounds(goalRunId)).toEqual([]);
      await grantAsRaw(goalRunId, requester);
      const step = await liveStep(goalRunId, 'renew');

      // The table's own constraints, the guard aside.
      const unguarded = (columns: string, values: string) =>
        unguardedOpen(goalRunId, columns, values);
      expect(
        await dbRefusal(
          unguarded(
            'step_run_id, step_attempt, failure_category, acceptance_round',
            `'${step.id}', 1, 'transient', 1`,
          ),
        ),
      ).toMatch(/goal_planning_rounds_anchor/);
      expect(await dbRefusal(unguarded('step_attempt', '1'))).toMatch(
        /goal_planning_rounds_anchor/,
      );
      expect(await dbRefusal(unguarded('acceptance_round', '0'))).toMatch(
        /goal_planning_rounds_anchor/,
      );
      expect(await dbRefusal(unguarded('acceptance_round, kind', "1, 'autonomous'"))).toMatch(
        /goal_planning_rounds_acceptance_kind/,
      );

      // The guard.
      expect(await dbRefusal(open(goalRunId, 'acceptance_round', '2'))).toMatch(
        /latest verification round of its goal run \(1\), not 2/,
      );
      await open(
        goalRunId,
        'acceptance_round, status, outcome_reason, detail, settled_at',
        "1, 'failed', 'planner_unavailable', 'no planner', now()",
      );
      expect(await dbRefusal(open(goalRunId, 'acceptance_round', '1'))).toMatch(
        /goal_planning_rounds_acceptance_uidx/,
      );
      const [round] = await acceptanceRounds(goalRunId);
      if (!round) throw new Error('no round');
      expect(
        await dbRefusal(
          asApp(requester, (client) =>
            client.query(
              `update goal_planning_rounds set acceptance_round = 2
                where workspace_id = $1 and id = $2`,
              [workspaceId, round.id],
            ),
          ),
        ),
      ).toMatch(/what a round was opened for never changes/);

      // A round of only unavailable checks is no judgment point, for the database either.
      const unavailable = await verifying(requester, false);
      await grantAsRaw(unavailable, requester);
      await settleCheck(unavailable, 'unavailable');
      await advanceOnce(unavailable, requester);
      expect(await acceptanceRounds(unavailable)).toEqual([]);
      expect(await dbRefusal(open(unavailable, 'acceptance_round', '1'))).toMatch(
        /a verification round with a check that failed/,
      );

      // A verification round of an older revision (#493 P3 on #872): the requester revised the
      // plan after it, so it is no judgment point, on the revision now in force either.
      const revisedRun = await verifying(requester, false);
      await settleCheck(revisedRun, 'failed');
      await advanceOnce(revisedRun, requester);
      await grantAsRaw(revisedRun, requester);
      const revisedGoal = await getGoal(revisedRun, requester);
      await call(human(requester), 'revise_goal', {
        goalRunId: revisedRun,
        basedOnRevision: 1,
        plan: {
          ...revisedGoal.planRevision.plan,
          steps: [
            ...(revisedGoal.planRevision.plan.steps as Record<string, unknown>[]),
            { key: 'reload', worker, input: { step: 'reload' }, maxAttempts: 1 },
          ],
        },
      });
      expect(await goalRow(revisedRun)).toMatchObject({ status: 'paused', current_revision: 2 });
      expect(
        await dbRefusal(
          asApp(requester, (client) =>
            client.query(
              `insert into goal_planning_rounds (workspace_id, goal_run_id, based_on_revision,
                                                 acceptance_round)
               values ($1, $2, 2, 1)`,
              [workspaceId, revisedRun],
            ),
          ),
        ),
      ).toMatch(/a verification round of the revision in force/);
    });

    // ----- S11 GO15a: the planner's proposal says what accepting it would start --------------
    it('S11 GO15a: a proposal waiting for the requester is checked as accepting it would start it — the steps it adds or changes afresh, a step it keeps as it stands', async () => {
      const requester = await newPrincipal('member');
      const seedSkill = async (status: 'draft' | 'deprecated') => {
        const id = randomUUID();
        const name = `go15a-skill-${id.slice(0, 8)}`;
        await raw(
          `insert into skills (workspace_id, id, version, status, name, description, markdown,
             proposed_by, published_by, published_at)
           values ($1, $2, 1, $3, $4, 'a skill', '# Do it', $5, $6, $7)`,
          [
            workspaceId,
            id,
            status,
            name,
            status === 'draft' ? requester : ownerId,
            status === 'draft' ? null : ownerId,
            status === 'draft' ? null : new Date(),
          ],
        );
        return name;
      };
      const draft = await seedSkill('draft');
      const deprecated = await seedSkill('deprecated');
      const goalRunId = await startGoal(requester, 'propose', {
        steps: [
          { key: 'renew', worker, input: { step: 'renew' }, maxAttempts: 1 },
          {
            key: 'reload',
            worker,
            input: { step: 'reload' },
            maxAttempts: 1,
            dependsOn: ['renew'],
          },
        ],
      });
      const failed = await liveStep(goalRunId, 'renew');
      await loseTask((await lastAttempt(failed.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const before = await getGoal(goalRunId, requester);
      // The revision in force: only the step that has not started is checked.
      expect(before.planRevision.checkedStepKeys).toEqual(['reload']);

      const [renew, reload] = before.planRevision.plan.steps as Record<string, unknown>[];
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: {
          ...before.planRevision.plan,
          steps: [
            { ...renew, spec: { skills: [deprecated] } },
            reload,
            {
              key: 'notify',
              worker,
              input: { step: 'notify' },
              maxAttempts: 1,
              spec: { skills: [draft] },
            },
          ],
        },
        reason: 'Renew with the deprecated Skill, then notify with the draft one.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'proposed', revision: 2 }]);

      const proposal = PlanRevisionWireSchema.parse(
        await call(human(requester), 'get_goal_revision', { goalRunId, revision: 2 }),
      );
      expect(proposal).toMatchObject({ status: 'proposed', proposer: 'planner' });
      expect(proposal.checkedStepKeys).toEqual(['renew', 'reload', 'notify']);
      expect(stepAdmissionOf(proposal.hints, 'renew')).toMatchObject({
        verdict: 'refused',
        hints: [{ code: 'step_skill_deprecated', skillRefs: [deprecated] }],
      });
      expect(stepAdmissionOf(proposal.hints, 'reload')).toEqual({ verdict: 'run' });
      expect(stepAdmissionOf(proposal.hints, 'notify')).toMatchObject({
        verdict: 'needs_approval',
        hints: [
          { code: 'step_skill_draft', skillRefs: [draft], trial: { drafts: [{ name: draft }] } },
        ],
      });
      // The revision in force reads as it did: the proposal changes nothing until accepted.
      const still = await getGoal(goalRunId, requester);
      expect(still.planRevision.checkedStepKeys).toEqual(['reload']);
      expect(still.planRevision.hints.filter((hint) => hint.stepKey)).toEqual([]);

      // Once rejected, nobody decides it any more: nothing is checked.
      await call(human(requester), 'decide_plan_revision', {
        goalRunId,
        revision: 2,
        decision: 'reject',
      });
      const rejected = PlanRevisionWireSchema.parse(
        await call(human(requester), 'get_goal_revision', { goalRunId, revision: 2 }),
      );
      expect(rejected.checkedStepKeys).toEqual([]);
      expect(rejected.hints.filter((hint) => hint.stepKey)).toEqual([]);
    });

    it('S11 GO15a: a step that ended is not checked in a proposal — kept as it stands, or changed while it ran and ended since (#493 P3 on #888)', async () => {
      const requester = await newPrincipal('member');
      const goalRunId = await startGoal(requester, 'propose', {
        steps: [
          { key: 'prep', worker, input: { step: 'prep' }, maxAttempts: 1 },
          { key: 'side', worker, input: { step: 'side' }, maxAttempts: 1 },
          { key: 'renew', worker, input: { step: 'renew' }, maxAttempts: 1, dependsOn: ['prep'] },
        ],
      });
      await succeed(goalRunId, 'prep', requester);
      const failed = await liveStep(goalRunId, 'renew');
      await loseTask((await lastAttempt(failed.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const before = await getGoal(goalRunId, requester);
      const [prep, side, renew] = before.planRevision.plan.steps as Record<string, unknown>[];
      // `side` still runs: the planner may change it (accepting would stop it and start it afresh).
      expect(await liveStep(goalRunId, 'side')).toMatchObject({ status: 'running' });
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: {
          ...before.planRevision.plan,
          steps: [
            prep,
            { ...side, input: { step: 'side-2' } },
            { ...renew, input: { step: 'renew-2' } },
          ],
        },
        reason: 'Renew again, and run side on its new input.',
      });
      await advanceOnce(goalRunId, requester);
      expect(await rounds(goalRunId)).toMatchObject([{ status: 'proposed', revision: 2 }]);
      // Then `side` ends: changed under its key, it is one accepting refuses — nothing it starts.
      await succeed(goalRunId, 'side', requester);
      expect(await liveStep(goalRunId, 'side')).toMatchObject({ status: 'succeeded' });

      const proposal = PlanRevisionWireSchema.parse(
        await call(human(requester), 'get_goal_revision', { goalRunId, revision: 2 }),
      );
      expect(proposal.status).toBe('proposed');
      // `prep` succeeded and is kept as it stands; `side` is changed but ended: neither is checked.
      expect(proposal.checkedStepKeys).toEqual(['renew']);
    });

    it('legacy 1216: a proposal says which binding of a step it keeps or adds has no value, from the output of the earlier steps it keeps — one it changes reports anew', async () => {
      const requester = await newPrincipal('member');
      const schema = { type: 'object', properties: { word: { type: 'string' } } };
      const from = (key: string) => ({ to: 'password', from: key, path: 'word' });
      const refused = (key: string) => [
        { reason: 'credential_suspected', to: 'password', from: key, path: 'word' },
      ];
      const goalRunId = await startGoal(requester, 'propose', {
        steps: [
          { key: 'prep', worker, maxAttempts: 1, outputSchema: schema },
          { key: 'side', worker, maxAttempts: 1, outputSchema: schema },
          { key: 'renew', worker, maxAttempts: 1, dependsOn: ['prep'] },
          { key: 'use-prep', worker, dependsOn: ['prep', 'renew'], bindings: [from('prep')] },
          { key: 'use-side', worker, dependsOn: ['side', 'renew'], bindings: [from('side')] },
        ],
      });
      const reportWord = async (key: string) => {
        const attempt = await lastAttempt((await liveStep(goalRunId, key)).id);
        await report(attempt.id, { word: 'plain-word-1' });
        await advanceOnce(goalRunId, requester);
      };
      await reportWord('prep');
      const failed = await liveStep(goalRunId, 'renew');
      await loseTask((await lastAttempt(failed.id)).id, requester);
      await advanceOnce(goalRunId, requester);
      const [round] = await rounds(goalRunId);
      if (!round) throw new Error('no round');
      const before = await getGoal(goalRunId, requester);
      const [prep, side, renew, usePrep, useSide] = before.planRevision.plan.steps as Record<
        string,
        unknown
      >[];
      await report((await plannerTask(round.id)).id, {
        decision: 'revise',
        plan: {
          ...before.planRevision.plan,
          steps: [
            prep,
            { ...side, input: { again: true } },
            { ...renew, input: { again: true } },
            usePrep,
            useSide,
            { ...usePrep, key: 'use-more', bindings: [from('prep')] },
          ],
        },
        reason: 'Renew again, and run side on its new input.',
      });
      await advanceOnce(goalRunId, requester);
      // Then `side` ends too: the revision in force would hand on what it reported.
      await reportWord('side');

      const unavailable = (hints: readonly PlanHint[]) =>
        hints
          .filter((hint) => hint.code === 'step_binding_unavailable')
          .map((hint) => [hint.stepKey, hint.unavailableBindings]);
      const now = await getGoal(goalRunId, requester);
      expect(unavailable(now.planRevision.hints)).toEqual([
        ['use-prep', refused('prep')],
        ['use-side', refused('side')],
      ]);
      const proposal = PlanRevisionWireSchema.parse(
        await call(human(requester), 'get_goal_revision', { goalRunId, revision: 2 }),
      );
      expect(proposal.status).toBe('proposed');
      expect(unavailable(proposal.hints)).toEqual([
        ['use-prep', refused('prep')],
        ['use-more', refused('prep')],
      ]);
      expect(stepAdmissionOf(proposal.hints, 'use-more').verdict).toBe('refused');
      expect(JSON.stringify([now.planRevision, proposal])).not.toContain('plain-word-1');
    });

    // Last in the file: its large Workers are retired at its end, so no other test reads them.
    it('S11 GO13: the planner reads whether each Worker would start for the requester, its contract and its hints; past 64 KiB the contracts go, last first, and the kernel logs it', async () => {
      const publishWith = async (definition: Record<string, unknown>) => {
        const proposed = await asApp(ownerId, (client) =>
          proposeWorkerDefinition(client, workspaceId, ownerId, {
            origin: 'human',
            kind: 'worker',
            definition,
          }),
        );
        await asApp(ownerId, (client) =>
          publishWorkerDefinition(client, workspaceId, ownerId, {
            definitionId: proposed.id,
            version: proposed.version,
          }),
        );
        return proposed.id;
      };
      const input: OutputSchema = {
        type: 'object',
        properties: { host: { type: 'string' } },
        required: ['host'],
      };
      const report: OutputSchema = {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      };
      const contracted = await publishWith({
        systemPrompt: 'You report on a host.',
        inputSchema: input,
        outputSchema: report,
      });
      // `request_action` is execute-class, and a member with no gate holds none.
      const acting = await publishWith({
        systemPrompt: 'You restart a host.',
        capabilities: ['request_action'],
      });

      const requester = await newPrincipal('member');
      // S11 GO18 (#493 on #1102): the goal reviewer's family, once a review has published it.
      const reviewer = await asApp(requester, async (client) =>
        ensureReviewerDefinition(client, workspaceId, await loadReviewerTemplate()),
      );
      if (!reviewer) throw new Error('no reviewer definition');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { goalRunId } = await failedForPerson(requester);
        const [round] = await rounds(goalRunId);
        if (!round) throw new Error('no round');
        const task = await plannerTask(round.id);
        const workers = task.input.workers as Record<string, unknown>[];
        const byId = new Map(workers.map((entry) => [entry.definitionId, entry]));
        expect(byId.get(contracted)).toEqual({
          definitionId: contracted,
          version: 1,
          name: null,
          description: null,
          gates: [],
          inputSchema: input,
          outputSchema: report,
          startable: true,
          hints: {
            windowDays: 90,
            minSample: 5,
            cost: { medianTokens: null, tasks: 0, sufficient: false },
            outcomes: { achieved: 0, total: 0, sufficient: false },
          },
        });
        expect(byId.get(acting)).toMatchObject({
          startable: false,
          why: 'capability',
          capabilityNames: ['request_action'],
        });
        // The step Worker's lost attempts (this goal's among them) are in its hints.
        expect(
          (byId.get(worker.definitionId)?.hints as { cost: { tasks: number } }).cost.tasks,
        ).toBeGreaterThan(0);
        // The planner's family is never offered (as find_workers), nor the reviewer's.
        const plannerFamily = await asApp(requester, (client) =>
          findGoalPlannerFamily(client, workspaceId),
        );
        expect(byId.has(plannerFamily)).toBe(false);
        expect(byId.has(reviewer.id)).toBe(false);
        expect(task.input.rules).toEqual(
          expect.arrayContaining([expect.stringContaining('not a ranking')]),
        );
        expect(warn).not.toHaveBeenCalledWith(
          expect.stringContaining('goal_planner.workers_contracts_omitted'),
        );

        // Three Workers with a contract near its 16 KiB bound each way: past 64 KiB together.
        const wide: OutputSchema = {
          type: 'object',
          properties: Object.fromEntries(
            Array.from({ length: 26 }, (_, index) => [
              `field${index}`,
              { type: 'string', description: 'd'.repeat(500) },
            ]),
          ),
        };
        const large: string[] = [];
        for (const name of ['a', 'b', 'c']) {
          large.push(
            await publishWith({
              systemPrompt: `You report widely (${name}).`,
              inputSchema: wide,
              outputSchema: wide,
            }),
          );
        }
        const second = await failedForPerson(requester);
        const [secondRound] = await rounds(second.goalRunId);
        if (!secondRound) throw new Error('no round');
        const secondTask = await plannerTask(secondRound.id);
        const fitted = secondTask.input.workers as Record<string, unknown>[];
        expect(Buffer.byteLength(JSON.stringify(fitted), 'utf8')).toBeLessThanOrEqual(
          PLANNER_WORKERS_MAX_BYTES,
        );
        // Every Worker is still offered; those whose contract went are marked, the last first.
        expect(fitted.map((entry) => entry.definitionId)).toEqual(
          expect.arrayContaining([...large, contracted, acting, worker.definitionId]),
        );
        const omittedAt = fitted.flatMap((entry, index) => (entry.contractOmitted ? [index] : []));
        expect(omittedAt.length).toBeGreaterThan(0);
        for (const index of omittedAt) {
          expect(fitted[index]).not.toHaveProperty('inputSchema');
          expect(fitted[index]).not.toHaveProperty('outputSchema');
          expect(fitted[index]).toHaveProperty('startable');
          expect(fitted[index]).toHaveProperty('hints');
        }
        // No Worker after the first one marked keeps a contract.
        const firstOmitted = Math.min(...omittedAt);
        for (const entry of fitted.slice(firstOmitted)) {
          expect(entry.inputSchema === undefined && entry.outputSchema === undefined).toBe(true);
        }
        const logged = warn.mock.calls
          .map(([line]) => (typeof line === 'string' ? line : ''))
          .filter((line) => line.includes('goal_planner.workers_contracts_omitted'))
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(logged).toEqual([
          expect.objectContaining({
            event: 'goal_planner.workers_contracts_omitted',
            workspaceId,
            goalRunId: second.goalRunId,
            basedOnRevision: 1,
            workers: fitted.length,
            omitted: omittedAt.length,
            limit: PLANNER_WORKERS_MAX_BYTES,
          }),
        ]);
        const line = logged[0] as { bytes: number; bytesAfter: number };
        expect(line.bytes).toBeGreaterThan(PLANNER_WORKERS_MAX_BYTES);
        expect(line.bytesAfter).toBeLessThanOrEqual(PLANNER_WORKERS_MAX_BYTES);
      } finally {
        warn.mockRestore();
        await raw(
          `update worker_definitions set status = 'deprecated'
            where workspace_id = $1 and status = 'published'
              and definition->>'systemPrompt' like 'You report widely%'`,
          [workspaceId],
        );
      }
    });

    it("legacy 1074 (site 16): accepting the planner's revision asks the requester's gate once the call has committed; the answer is in the result and nowhere else", async () => {
      const requester = await newPrincipal('member');
      const gate = await newGate([requester], newConnectionSecretSalt());
      // What the gate saw of the decision that asked it, from another connection.
      const seen: { currentRevision: number | null; rowFree: boolean }[] = [];
      let watching = false;
      let clock = 1_000_000;
      let goalRunId = '';
      setCredentialPresenceDeps({
        gatekeeperClient: {
          credentialPresence: async () => {
            if (watching) {
              const rowFree = await admin(
                async (client) =>
                  (
                    await client.query(
                      'select id from goal_runs where workspace_id = $1 and id = $2 for no key update skip locked',
                      [workspaceId, goalRunId],
                    )
                  ).rowCount === 1,
              );
              seen.push({ currentRevision: (await goalRow(goalRunId)).current_revision, rowFree });
            }
            return { credentialMode: 'connected_account', present: false };
          },
        } as Pick<GatekeeperClient, 'credentialPresence'> as GatekeeperClient,
        now: () => clock,
      });
      try {
        goalRunId = (await failedForPerson(requester)).goalRunId;
        const round = await onlyRound(goalRunId);
        await report((await plannerTask(round.id)).id, {
          decision: 'revise',
          plan: changeStep(await getGoal(goalRunId, requester), 'renew', (entry) => ({
            ...entry,
            input: { step: 'again' },
            spec: { gates: [gate] },
          })),
          reason: 'The same Worker, on the gate it needs.',
        });
        await advanceOnce(goalRunId, requester);
        expect(await onlyRound(goalRunId)).toMatchObject({ status: 'proposed', revision: 2 });

        clock += PRESENCE_TTL_MS + 1;
        watching = true;
        const decided = DecidePlanRevisionResultWireSchema.parse(
          await call(human(requester), 'decide_plan_revision', {
            goalRunId,
            revision: 2,
            decision: 'accept',
          }),
        );
        watching = false;
        expect(decided).toMatchObject({ revision: 2, decision: 'accept', changed: true });
        expect(
          decided.hints.filter((hint) => hint.code === 'step_account_not_connected'),
        ).toMatchObject([{ stepKey: 'renew', gatekeeperIds: [gate] }]);
        expect(seen).toEqual([{ currentRevision: 2, rowFree: true }]);

        // Never kept: not on the run, its revisions or rounds, the outbox or the audit trail.
        const stored = await raw<{ row: string }>(
          `select to_jsonb(g)::text as row from goal_runs g where g.workspace_id = $1 and g.id = $2
           union all
           select to_jsonb(p)::text from plan_revisions p
            where p.workspace_id = $1 and p.goal_run_id = $2
           union all
           select to_jsonb(r)::text from goal_planning_rounds r
            where r.workspace_id = $1 and r.goal_run_id = $2
           union all
           select to_jsonb(o)::text from outbox o where o.workspace_id = $1
           union all
           select to_jsonb(a)::text from audit_records a where a.workspace_id = $1`,
          [workspaceId, goalRunId],
        );
        expect(stored.length).toBeGreaterThan(3);
        for (const { row } of stored) {
          expect(row).not.toContain('step_account_not_connected');
          expect(row).not.toContain('has not connected');
        }
      } finally {
        setCredentialPresenceDeps({});
      }
    });
  },
);
