import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GoalDetailWire, PlanRevisionWire, PlanStep } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
} from '../../adapters/supervisor-client/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { advanceGoalRun } from '../goal/advance.js';
import { createGoalRun, listStepRuns, markReconcileDue, plannableFailure } from '../goal/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for GO19-0
 * (docs/procedure-steps-in-goals-design-2026-12-22.md §12): this version is what a later one, which
 * runs `operation` and `approval` steps, is rolled back to. So a goal holding them — written here
 * straight to the tables, as nothing in this version writes one — reads whole on every goal read,
 * ended or not, with its text masked; an advance that reaches such a step pauses the run for a
 * person and starts, fails and retries nothing; and nobody can propose, revise into or confirm one.
 * A stored check's `intent` (RS2) reads and runs as if it said none, and so does a stored plan's
 * `deliverable` (A3).
 *
 * Every run this file moves is left with no `next_tick_at`, so no advancer of another file claims
 * it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 2, maxWallClockSeconds: 3600 };
const GATE = randomUUID();
/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';

const GO = {
  key: 'go',
  kind: 'approval',
  prompt: `Replace it? The old one was Bearer ${FAKE}`,
  approver: { kind: 'gate', gatekeeperId: GATE },
  timeoutSeconds: 3600,
  dependsOn: ['fetch'],
};
const ACT = {
  key: 'act',
  kind: 'operation',
  operation: { gatekeeperId: GATE, name: 'cert.replace', digest: 'sha256:op' },
  params: { host: 'web-1', password: 'should-not-show' },
  dependsOn: ['go'],
  reconcile: {
    check: {
      gatekeeperId: GATE,
      operation: 'cert.get',
      params: { host: 'web-1', token: 'should-not-show' },
      expect: { path: 'data.state', op: 'eq', value: 'new' },
    },
  },
  acceptance: [
    {
      kind: 'observe_predicate',
      key: 'served',
      check: {
        gatekeeperId: GATE,
        operation: 'cert.get',
        params: { host: 'web-1', password: 'should-not-show' },
        expect: { path: 'data.state', op: 'eq', value: 'new' },
      },
    },
  ],
};

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly spawnCalls: TaskSpawnInput[] = [];

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    this.spawnCalls.push(input);
    return { containerId: `container-${input.workerRunId}`, ip: '198.51.100.23' };
  }

  async terminate(): Promise<boolean> {
    return true;
  }

  async status(): Promise<undefined> {
    return undefined;
  }
}

describe.runIf(DATABASE_URL !== undefined)(
  'goals with steps this version does not run — GO19-0 (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let requesterId: string;
    let worker: { definitionId: string; version: number };
    const supervisor = new FakeTaskSupervisorClient();

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });

    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        return (await client.query(sql, [...params])).rows as T[];
      });

    const human = (principalId: string): ResolvedCaller => ({
      channel: 'human',
      principal: { workspaceId, id: principalId, kind: 'human', role: 'member', displayName: null },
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

    const call = async <T>(name: string, params: Record<string, unknown>) =>
      (await dispatchCapability({ pool }, human(requesterId), name, params)) as T;

    async function refusal(attempt: Promise<unknown>) {
      let thrown: unknown;
      try {
        await attempt;
      } catch (err) {
        thrown = err;
      }
      if (thrown === undefined) throw new Error('expected the call to be refused');
      return mapCapabilityError(thrown);
    }

    const fetchStep = () => ({ key: 'fetch', worker });

    /** A proposed goal whose first revision holds `steps`, as a version that runs their kinds would
     *  have stored it. */
    async function proposeStored(steps: readonly ({ key: string } & object)[]): Promise<string> {
      const created = await withWorkspace(
        pool,
        { workspaceId, principalId: requesterId },
        (client) =>
          createGoalRun(client, workspaceId, {
            requesterId,
            proposedBy: requesterId,
            statement: 'renew the certificate',
            plan: {
              steps: steps.map((step) => ({
                key: step.key,
                worker,
                ...('dependsOn' in step ? { dependsOn: step.dependsOn } : {}),
              })),
            },
            budget: BUDGET,
          }),
      );
      await storePlan(created.goalRunId, 1, steps);
      return created.goalRunId;
    }

    const storePlan = (goalRunId: string, revision: number, steps: readonly object[]) =>
      raw(
        `update plan_revisions set plan = jsonb_build_object('steps', $4::jsonb)
          where workspace_id = $1 and goal_run_id = $2 and revision = $3`,
        [workspaceId, goalRunId, revision, JSON.stringify(steps)],
      );

    /** The same goal once confirmed: its steps `pending`, the run due. */
    async function startStored(steps: readonly ({ key: string } & object)[]): Promise<string> {
      const goalRunId = await proposeStored(steps);
      const workerOnly = steps.map((step) => ({
        key: step.key,
        worker,
        ...('dependsOn' in step ? { dependsOn: step.dependsOn } : {}),
      }));
      await storePlan(goalRunId, 1, workerOnly);
      await call('confirm_goal', { goalRunId, revision: 1 });
      await storePlan(goalRunId, 1, steps);
      return goalRunId;
    }

    const setStep = (goalRunId: string, key: string, columns: string) =>
      raw(
        `update step_runs set ${columns} where workspace_id = $1 and goal_run_id = $2 and step_key = $3`,
        [workspaceId, goalRunId, key],
      );
    const succeeded = `status = 'succeeded', attempt_count = 1, ended_at = now()`;

    async function advance(goalRunId: string) {
      await advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId },
      );
      const [goal] = await raw<{ status: string; pause_reason: string | null }>(
        `update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2
         returning status, pause_reason`,
        [workspaceId, goalRunId],
      );
      return goal;
    }

    const stepRow = async (goalRunId: string, key: string) =>
      (
        await raw(
          `select status, waiting_reason, failure_category, attempt_count from step_runs
            where workspace_id = $1 and goal_run_id = $2 and step_key = $3`,
          [workspaceId, goalRunId, key],
        )
      )[0];

    const lastPauseDetail = async (goalRunId: string) =>
      (
        await raw<{ payload: { detail?: string } }>(
          `select payload from audit_records
            where workspace_id = $1 and resource_id = $2 and action = 'goal_run.pause'
            order by created_at desc, id desc limit 1`,
          [workspaceId, goalRunId],
        )
      )[0]?.payload.detail;

    const taskCount = async (goalRunId: string) =>
      (
        await raw('select id from tasks where workspace_id = $1 and goal_run_id = $2', [
          workspaceId,
          goalRunId,
        ])
      ).length;

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'go19-step-kinds',
        ]);
        await client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
          [workspaceId, ownerId],
        );
      });
      const definition = await admin(async (client) => {
        const proposed = await proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'You do one step of a goal.' },
        });
        await publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        });
        return proposed;
      });
      worker = { definitionId: definition.id, version: definition.version };
    });

    beforeEach(async () => {
      requesterId = randomUUID();
      await raw(
        `insert into principals (workspace_id, id, kind, role, display_name)
         values ($1, $2, 'human', 'member', 'member')`,
        [workspaceId, requesterId],
      );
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

    it('get_goal and get_goal_revision read every kind, their text masked, while the run goes and once it ended', async () => {
      const goalRunId = await startStored([fetchStep(), GO, ACT]);
      const masked = [
        fetchStep(),
        { ...GO, prompt: 'Replace it? The old one was Bearer [redacted]' },
        {
          ...ACT,
          params: { host: 'web-1', password: '[redacted]' },
          reconcile: {
            check: { ...ACT.reconcile.check, params: { host: 'web-1', token: '[redacted]' } },
          },
          acceptance: ACT.acceptance.map((entry) => ({
            ...entry,
            check: { ...entry.check, params: { host: 'web-1', password: '[redacted]' } },
          })),
        },
      ];
      const reads = async () => {
        const goal = await call<GoalDetailWire>('get_goal', { goalRunId });
        const revision = await call<PlanRevisionWire>('get_goal_revision', {
          goalRunId,
          revision: 1,
        });
        expect(revision.plan.steps).toEqual(masked);
        expect(goal.planRevision.plan.steps).toEqual(masked);
        expect(Object.fromEntries(goal.steps.map((step) => [step.stepKey, step.kind]))).toEqual({
          fetch: 'worker',
          go: 'approval',
          act: 'operation',
        });
        return goal;
      };
      await reads();

      // As a version that runs them leaves them: what this one's tables do not hold yet, a waiting
      // reason and a failure category, is not written here.
      await setStep(goalRunId, 'fetch', succeeded);
      await setStep(goalRunId, 'go', succeeded);
      await setStep(goalRunId, 'act', succeeded);
      await raw(
        `update goal_runs set status = 'cancelled', ended_at = now(), next_tick_at = null
          where workspace_id = $1 and id = $2`,
        [workspaceId, goalRunId],
      );
      expect((await reads()).status).toBe('cancelled');
    });

    it('a step a revision took out keeps its kind, read from the revision that brought it in', async () => {
      const goalRunId = await startStored([GO, { ...ACT, dependsOn: [] }].map(withoutDependsOn));
      await raw(
        `insert into plan_revisions
           (workspace_id, goal_run_id, revision, status, based_on_revision, plan, proposed_by, decided_at)
         values ($1, $2, 2, 'accepted', 1, jsonb_build_object('steps', $3::jsonb), $4, now())`,
        [workspaceId, goalRunId, JSON.stringify([fetchStep()]), requesterId],
      );
      await setStep(
        goalRunId,
        'go',
        `status = 'superseded', superseded_in_revision = 2, ended_at = now()`,
      );
      await raw('update goal_runs set current_revision = 2 where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
      const goal = await call<GoalDetailWire>('get_goal', { goalRunId });
      expect(goal.steps.find((step) => step.stepKey === 'go')).toMatchObject({
        kind: 'approval',
        supersededInRevision: 2,
      });
    });

    it.each([
      ['an approval step', withoutDependsOn(GO), 'approval'],
      ['an operation step', withoutDependsOn(ACT), 'operation'],
    ])(
      'an advance that reaches %s pauses the run for a person: nothing started, and again after a resume',
      async (_name, step, kind) => {
        const spawned = supervisor.spawnCalls.length;
        const goalRunId = await startStored([step]);
        const detail = `step "${step.key}": this version does not run ${kind} steps — resume the run once the platform does, or cancel it`;
        for (let round = 0; round < 2; round += 1) {
          expect(await advance(goalRunId)).toEqual({
            status: 'paused',
            pause_reason: 'needs_decision',
          });
          expect(await stepRow(goalRunId, step.key)).toMatchObject({
            status: 'ready',
            attempt_count: 0,
          });
          expect(await lastPauseDetail(goalRunId)).toBe(detail);
          if (round === 0) await call('resume_goal', { goalRunId });
        }
        expect(await taskCount(goalRunId)).toBe(0);
        expect(supervisor.spawnCalls).toHaveLength(spawned);
        // Its requester can still leave it.
        await call('cancel_goal', { goalRunId });
      },
    );

    it.each([
      ['running', `status = 'running', attempt_count = 1`],
      [
        'waiting on an approval',
        `status = 'waiting', waiting_reason = 'approval', attempt_count = 1`,
      ],
      ['waiting on a check', `status = 'waiting', waiting_reason = 'reconcile', attempt_count = 1`],
      [
        'failed, to be retried',
        `status = 'failed', failure_category = 'transient', attempt_count = 1`,
      ],
    ])(
      'an operation step a later version left %s pauses the run as it stands: no Task, no retry',
      async (_name, columns) => {
        const goalRunId = await startStored([withoutDependsOn(ACT)]);
        await setStep(goalRunId, 'act', columns);
        const before = await stepRow(goalRunId, 'act');
        expect(await advance(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'needs_decision',
        });
        expect(await stepRow(goalRunId, 'act')).toEqual(before);
        expect(await lastPauseDetail(goalRunId)).toContain('does not run operation steps');
        expect(await taskCount(goalRunId)).toBe(0);
      },
    );

    it.each(['verification_failed', 'action_refused'])(
      'an operation step that failed %s is not offered a retry, which would not run it',
      async (category) => {
        const goalRunId = await startStored([withoutDependsOn(ACT)]);
        await setStep(
          goalRunId,
          'act',
          `status = 'failed', failure_category = '${category}', attempt_count = 1`,
        );
        const before = await stepRow(goalRunId, 'act');
        expect(await advance(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'needs_decision',
        });
        expect(await stepRow(goalRunId, 'act')).toEqual(before);
        expect(await lastPauseDetail(goalRunId)).toBe(
          'step "act": this version does not run operation steps — resume the run once the platform does; or revise the plan or cancel',
        );
      },
    );

    // A later version schedules such a run for when its approval expires, days ahead.
    it('the reconcile scan sets due a running run whose step waits on a step approval, not a paused one', async () => {
      const goalRunId = await startStored([withoutDependsOn(GO)]);
      const client = await pool.connect();
      const inThisTransaction = {
        query: client.query.bind(client),
        release: () => undefined,
      } as unknown as PoolClient;
      const due = async (status: string) => {
        await client.query(
          `update goal_runs set status = $2, pause_reason = $3, next_tick_at = now() + interval '1 day'
            where id = $1`,
          [goalRunId, status, status === 'paused' ? 'needs_decision' : null],
        );
        await markReconcileDue({ connect: async () => inThisTransaction });
        const { rows } = await client.query<{ due: boolean }>(
          'select next_tick_at <= now() as due from goal_runs where id = $1',
          [goalRunId],
        );
        return rows[0]?.due;
      };
      try {
        await client.query('begin');
        await client.query('set local session_replication_role = replica');
        expect(await due('running')).toBe(false);
        // The tables of this version hold no such value yet: rolled back below.
        await client.query('alter table step_runs drop constraint step_runs_waiting_reason_values');
        await client.query(
          `update step_runs set status = 'waiting', waiting_reason = 'step_approval'
            where goal_run_id = $1`,
          [goalRunId],
        );
        expect(await due('running')).toBe(true);
        expect(await due('paused')).toBe(false);
      } finally {
        await client.query('rollback');
        client.release();
      }
    });

    it('the goal planner plans nothing around the failure of such a step', async () => {
      const goalRunId = await startStored([fetchStep(), withoutDependsOn(ACT)]);
      const failed = `status = 'failed', failure_category = 'verification_failed', attempt_count = 1`;
      await setStep(goalRunId, 'fetch', failed);
      await setStep(goalRunId, 'act', failed);
      const plannable = await admin(async (client) => {
        const steps = await listStepRuns(client, workspaceId, goalRunId);
        const answers: Record<string, unknown> = {};
        for (const step of steps) {
          const entry = (step.stepKey === 'act' ? ACT : fetchStep()) as PlanStep;
          answers[step.stepKey] = await plannableFailure(client, workspaceId, step, entry);
        }
        return answers;
      });
      expect(plannable).toEqual({ fetch: 'verification_failed', act: null });
    });

    it('a worker step before one of another kind still runs', async () => {
      const goalRunId = await startStored([fetchStep(), GO]);
      expect(await advance(goalRunId)).toMatchObject({ status: 'running' });
      expect(await stepRow(goalRunId, 'fetch')).toMatchObject({ status: 'running' });
      expect(await stepRow(goalRunId, 'go')).toMatchObject({ status: 'pending' });
    });

    it('RS2: a goal whose checks say an intent reads as stored, runs and may be cancelled; a revision a person sends says none', async () => {
      const goalRunId = await startStored([fetchStep()]);
      const served = ACT.acceptance[0];
      await raw(
        `update plan_revisions set plan = plan || jsonb_build_object('acceptance', $3::jsonb)
          where workspace_id = $1 and goal_run_id = $2`,
        [workspaceId, goalRunId, JSON.stringify([{ ...served, intent: 'hold' }])],
      );
      const { params: _params, ...unmasked } = served?.check ?? {};
      const read = await call<GoalDetailWire>('get_goal', { goalRunId });
      expect(read.planRevision.plan.acceptance).toMatchObject([
        { key: 'served', intent: 'hold', check: unmasked },
      ]);
      const plan = read.planRevision.plan;
      expect(
        (await call<PlanRevisionWire>('get_goal_revision', { goalRunId, revision: 1 })).plan,
      ).toEqual(plan);

      const sent = { goalRunId, basedOnRevision: 1, reason: 'again' };
      const refused = await refusal(call('revise_goal', { ...sent, plan }));
      expect(refused).toMatchObject({
        status: 400,
        code: 'invalid_params',
        message:
          'invalid params for capability "revise_goal": plan.acceptance.0: this version does not take an intent — leave intent out',
      });
      expect(await advance(goalRunId)).toMatchObject({ status: 'running' });
      await call('cancel_goal', { goalRunId });
      expect((await call<GoalDetailWire>('get_goal', { goalRunId })).planRevision.plan).toEqual(
        plan,
      );
    });

    it('A3: a goal whose plan names a deliverable reads as stored, runs and may be cancelled; a revision a person sends names none', async () => {
      const goalRunId = await startStored([fetchStep()]);
      const deliverable = { step: 'fetch', field: 'text' };
      await raw(
        `update plan_revisions set plan = plan || jsonb_build_object('deliverable', $3::jsonb)
          where workspace_id = $1 and goal_run_id = $2`,
        [workspaceId, goalRunId, JSON.stringify(deliverable)],
      );
      const read = await call<GoalDetailWire>('get_goal', { goalRunId });
      const plan = read.planRevision.plan;
      expect(plan.deliverable).toEqual(deliverable);
      expect(
        (await call<PlanRevisionWire>('get_goal_revision', { goalRunId, revision: 1 })).plan,
      ).toEqual(plan);

      const revise = (sent: unknown) =>
        call('revise_goal', { goalRunId, basedOnRevision: 1, reason: 'again', plan: sent });
      expect(await refusal(revise(plan))).toMatchObject({ status: 400, code: 'invalid_params' });
      expect(await advance(goalRunId)).toMatchObject({ status: 'running' });
      await call('pause_goal', { goalRunId });
      const { deliverable: _named, ...rest } = plan;
      await revise(rest);
      const revised = await call<GoalDetailWire>('get_goal', { goalRunId });
      expect(revised.planRevision).toMatchObject({ revision: 2 });
      expect(revised.planRevision.plan).toEqual(rest);
      await call('cancel_goal', { goalRunId });
      expect(
        (await call<PlanRevisionWire>('get_goal_revision', { goalRunId, revision: 1 })).plan,
      ).toEqual(plan);
    });

    it('confirming, proposing or revising into such a step is refused, naming it', async () => {
      const goalRunId = await proposeStored([fetchStep(), GO, ACT]);
      const confirmed = await refusal(call('confirm_goal', { goalRunId, revision: 1 }));
      expect(confirmed).toMatchObject({
        status: 400,
        details: {
          problems: [
            'step "go": this version does not run approval steps',
            'step "act": this version does not run operation steps',
          ],
        },
      });

      const plan = { steps: [fetchStep(), GO] };
      const sent = { statement: 'renew the certificate', budget: BUDGET, plan };
      expect(await refusal(call('propose_goal', sent))).toMatchObject({ status: 400 });

      const running = await startStored([fetchStep(), GO]);
      await call('pause_goal', { goalRunId: running });
      const revised = { goalRunId: running, basedOnRevision: 1, plan, reason: 'again' };
      expect(await refusal(call('revise_goal', revised))).toMatchObject({ status: 400 });
    });
  },
);

function withoutDependsOn<T extends { key: string; dependsOn?: unknown }>(step: T) {
  const { dependsOn: _dropped, ...rest } = step;
  return rest;
}
