import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type GoalDetailWire,
  GoalDetailWireSchema,
  type GoalPlan,
  type Operation,
  ProposeTriggerResultWireSchema,
  type Role,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { GatekeeperClientError } from '../../adapters/gatekeeper-client/index.js';
import type {
  TaskSpawnInput,
  TaskSpawnOutcome,
  TaskSupervisorClientPort,
} from '../../adapters/supervisor-client/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
import {
  importManifest,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import { checkIG5 } from '../../substrate/audit/goal-invariant-checks.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { advanceGoalRun } from '../goal/advance.js';
import { takeCheckBaselines } from '../goal/fake-check-baselines.js';
import {
  createGoalRun,
  listDueAcceptanceChecks,
  listDueCheckBaselines,
  runAcceptanceCheck,
  runCheckBaseline,
} from '../goal/index.js';
import { validatePlan } from '../goal/plan.js';
import { readPlatformSettings, updatePlatformSettings } from '../platform/index.js';
import { completeTaskWithResult } from '../task/index.js';
import {
  proposeProcedure,
  proposeWorkerDefinition,
  publishProcedure,
  publishWorkerDefinition,
} from '../worker/index.js';
import { withAdminClient } from './auth.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for RS2-1
 * (docs/pre-work-baseline-design-2026-12-23.md): the platform makes a goal's own checks once before
 * the goal's work. A check that expects a change has to have not held, one that says `hold` to have
 * held; otherwise the goal pauses before its first step, and no such check ever passes — which the
 * database holds whatever the caller is (I-BL1, I-BL2), tried here statement by statement under the
 * application's role.
 *
 * Every run this file moves is left with no `next_tick_at`, so no advancer of another file claims
 * it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 3, maxWallClockSeconds: 3600 };
const PAUSED = { status: 'paused', pause_reason: 'needs_decision' };
const RUNNING = { state: 'running' };
const STOPPED = { state: 'stopped' };

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly spawnCalls: TaskSpawnInput[] = [];

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    this.spawnCalls.push(input);
    return { containerId: `container-${input.workerRunId}`, ip: '198.51.100.29' };
  }

  async terminate(): Promise<boolean> {
    return true;
  }

  async status(): Promise<undefined> {
    return undefined;
  }
}

type AcceptanceDeps = Parameters<typeof runAcceptanceCheck>[0];
type GateClient = AcceptanceDeps['gatekeeperClient'];

describe.runIf(DATABASE_URL !== undefined)(
  'a goal’s own checks looked at before its work — RS2-1 (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let requesterId: string;
    let gatekeeperId: string;
    /** Its definition names no capabilities, so no step of it can act. */
    let looker: { definitionId: string; version: number };
    /** Its definition names an execute-class one. */
    let actor: { definitionId: string; version: number };
    const supervisor = new FakeTaskSupervisorClient();

    /** As the application runs: its role, row-level security, `principalId` acting. */
    const as = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });

    /** Triggers off: to set a scene, never to show what a guard does. */
    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        return (await client.query(sql, [...params])).rows as T[];
      });

    /** One statement as the application, under the guards. */
    const write = (sql: string, params: readonly unknown[]) =>
      as(requesterId, (client) => client.query(sql, [...params]));

    async function person(role: Role, kind = 'human'): Promise<string> {
      const id = randomUUID();
      await raw(
        `insert into principals (workspace_id, id, kind, role, display_name)
         values ($1, $2, $3, $4, 'someone')`,
        [workspaceId, id, kind, role],
      );
      return id;
    }

    const caller = (principalId: string): ResolvedCaller => ({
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
      (await dispatchCapability({ pool }, caller(requesterId), name, params)) as T;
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

    const work = (key = 'renew', extra: Record<string, unknown> = {}) => ({
      key,
      worker: looker,
      ...extra,
    });
    const act = (key = 'renew') =>
      work(key, {
        worker: actor,
        spec: { gates: [gatekeeperId], capabilities: ['request_action'] },
      });
    const ask = (key = 'go') => ({
      key,
      kind: 'approval',
      prompt: 'Replace the certificate now?',
      approver: { kind: 'requester' },
    });
    const serves = (key = 'up', extra: Record<string, unknown> = {}, state = 'running') => ({
      kind: 'observe_predicate',
      key,
      check: {
        gatekeeperId,
        operation: 'svc.status',
        params: { name: 'web' },
        expect: { path: 'state', op: 'eq', value: state },
      },
      ...extra,
    });
    const HOLD = { intent: 'hold' };
    const CONFIRM = { kind: 'requester_confirm', key: 'ok', prompt: 'Is it renewed?' };

    async function propose(
      acceptance: readonly object[],
      steps: readonly object[] = [work()],
    ): Promise<string> {
      const created = await as(requesterId, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId,
          proposedBy: requesterId,
          statement: 'renew the certificate',
          plan: { steps, acceptance } as unknown as GoalPlan,
          budget: BUDGET,
        }),
      );
      return created.goalRunId;
    }

    /** Confirmed, and advanced once: its takes are open. */
    async function start(...args: Parameters<typeof propose>): Promise<string> {
      const goalRunId = await propose(...args);
      await call('confirm_goal', { goalRunId, revision: 1 });
      await advance(goalRunId);
      return goalRunId;
    }

    async function advance(goalRunId: string) {
      await advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId },
      );
      await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
      return goalRow(goalRunId);
    }

    async function goalRow(goalRunId: string) {
      const [goal] = await raw<{
        status: string;
        pause_reason: string | null;
        outcome: string | null;
        outcome_basis: string | null;
        baselines_required: boolean;
      }>(
        `select status, pause_reason, outcome, outcome_basis, baselines_required from goal_runs
          where workspace_id = $1 and id = $2`,
        [workspaceId, goalRunId],
      );
      if (!goal) throw new Error('no goal run');
      return goal;
    }

    /** The platform looks now, its gate answering `data`, and the run goes on. */
    async function look(goalRunId: string, data: unknown) {
      const outcomes = await takeCheckBaselines(pool, goalRunId, data);
      return { outcomes, goal: await advance(goalRunId) };
    }

    /** The due verification checks of the run, their gate answering `data`, and the run goes on. */
    async function verify(goalRunId: string, data: unknown) {
      const calls: unknown[] = [];
      const gate = {
        observe: async (_target: unknown, input: unknown) => {
          calls.push(input);
          return { data };
        },
      } as unknown as GateClient;
      const outcomes: string[] = [];
      for (const due of await listDueAcceptanceChecks(pool, 1000)) {
        if (due.goalRunId !== goalRunId) continue;
        outcomes.push(await runAcceptanceCheck({ pool, gatekeeperClient: gate }, due));
      }
      return { outcomes, calls: calls.length, goal: await advance(goalRunId) };
    }

    const tasks = (goalRunId: string) =>
      raw<{ id: string; run: string }>(
        `select t.id, r.id as run from tasks t
           left join worker_runs r on r.workspace_id = t.workspace_id and r.task_id = t.id
          where t.workspace_id = $1 and t.goal_run_id = $2 order by t.created_at, t.id`,
        [workspaceId, goalRunId],
      );

    /** The latest attempt's Worker reports its result, and the run goes on. */
    async function finishStep(goalRunId: string) {
      const task = (await tasks(goalRunId)).at(-1);
      if (!task) throw new Error('no step has started');
      await as(requesterId, (client) =>
        completeTaskWithResult(client, workspaceId, requesterId, task.id, task.run, {
          summary: 'done',
        }),
      );
      return advance(goalRunId);
    }

    const read = async (goalRunId: string): Promise<GoalDetailWire> =>
      GoalDetailWireSchema.parse(await call('get_goal', { goalRunId }));
    const baselines = async (goalRunId: string) =>
      (await read(goalRunId)).acceptance.checkBaselines;

    const revise = (
      goalRunId: string,
      basedOnRevision: number,
      acceptance: readonly object[],
      steps: readonly object[] = [work()],
    ) =>
      call('revise_goal', {
        goalRunId,
        basedOnRevision,
        plan: { steps, acceptance },
        reason: 'the check was wrong',
      });

    const audits = (goalRunId: string, action: string) =>
      raw<{ payload: Record<string, unknown> }>(
        `select payload from audit_records
          where workspace_id = $1 and action = $3 and resource_id = $2
          order by created_at, id`,
        [workspaceId, goalRunId, action],
      );
    const pauseDetail = async (goalRunId: string) =>
      String((await audits(goalRunId, 'goal_run.pause')).at(-1)?.payload.detail);

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'rs2-check-baselines',
        ]);
        await client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
          [workspaceId, ownerId],
        );
      });
      const publish = (definition: Record<string, unknown>) =>
        admin(async (client) => {
          const proposed = await proposeWorkerDefinition(client, workspaceId, ownerId, {
            origin: 'human',
            kind: 'worker',
            definition,
          });
          await publishWorkerDefinition(client, workspaceId, ownerId, {
            definitionId: proposed.id,
            version: proposed.version,
          });
          return { definitionId: proposed.id, version: proposed.version };
        });
      looker = await publish({ systemPrompt: 'You do one step of a goal.' });
      actor = await publish({
        systemPrompt: 'You do one step of a goal.',
        capabilities: ['request_action'],
      });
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
      gatekeeperId = await admin(async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const registered = await registerGatekeeper(client, workspaceId, {
          name: `rs2-gate-${randomUUID().slice(0, 8)}`,
          transportKind: 'http',
          target: 'example-system',
          endpoint: 'http://127.0.0.1:9',
          connectionSecretSalt: 'rs2-salt',
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        await importManifest(client, workspaceId, {
          gatekeeperId: registered.gatekeeperId,
          operations: [STATUS],
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: activity.id,
        });
        await publishOperation(client, workspaceId, {
          gatekeeperId: registered.gatekeeperId,
          name: STATUS.name,
          actor: { principalId: ownerId, role: 'owner' },
        });
        return registered.gatekeeperId;
      });
    });

    beforeEach(async () => {
      requesterId = await person('member');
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

    // ----- what the platform saw -----------------------------------------------------------------

    it('a check that expects a change: no step starts and nobody is asked until the platform saw it not hold; the goal is then achieved on a later look', async () => {
      const goalRunId = await start([serves()], [ask(), work('renew', { dependsOn: ['go'] })]);
      expect(await goalRow(goalRunId)).toMatchObject({
        status: 'running',
        baselines_required: true,
      });
      expect(await advance(goalRunId)).toMatchObject({ status: 'running' });
      const asked = () =>
        raw('select id from step_approvals where workspace_id = $1 and goal_run_id = $2', [
          workspaceId,
          goalRunId,
        ]);
      expect(await asked()).toEqual([]);
      expect(await baselines(goalRunId)).toMatchObject([
        { checkKey: 'up', take: 1, status: 'pending', verdict: 'pending', attempts: 0 },
      ]);

      expect((await look(goalRunId, STOPPED)).outcomes).toEqual(['unsatisfied']);
      expect(await asked()).toHaveLength(1);
      expect(await baselines(goalRunId)).toMatchObject([
        {
          checkKey: 'up',
          kind: 'observe_predicate',
          intent: 'change',
          status: 'unsatisfied',
          verdict: 'as_expected',
          afterStepsStarted: false,
          lastError: null,
          holdMayBeDeclared: null,
        },
      ]);

      const short = await start([serves()]);
      await look(short, STOPPED);
      expect(await finishStep(short)).toMatchObject({ status: 'verifying' });
      const { outcomes, goal } = await verify(short, RUNNING);
      expect(outcomes).toEqual(['passed']);
      expect(goal).toMatchObject({
        status: 'completed',
        outcome: 'achieved',
        outcome_basis: 'verified_by_check',
      });
      const seen = await raw<{ purpose: string }>(
        `select content ->> 'purpose' as purpose from observations
          where workspace_id = $1 and content ->> 'goalRunId' = $2 order by created_at`,
        [workspaceId, short],
      );
      expect(seen.map((row) => row.purpose)).toEqual(['check_baseline', 'acceptance_check']);
    });

    it('one that held already pauses the goal before its first step: nothing ran, no planner is asked, it cannot be declared achieved, and cancelling leaves no outcome', async () => {
      const goalRunId = await propose([serves(), serves('later', {}, 'gone')]);
      await call('confirm_goal', { goalRunId, revision: 1, planner: 'propose' });
      await advance(goalRunId);
      const { outcomes, goal } = await look(goalRunId, RUNNING);
      expect([...outcomes].sort()).toEqual(['satisfied', 'unsatisfied']);
      expect(goal).toMatchObject(PAUSED);
      expect(await tasks(goalRunId)).toEqual([]);
      const detail = await pauseDetail(goalRunId);
      expect(detail).toContain(
        "acceptance check up: the platform looked before the goal's work and it held already; it expects a change",
      );
      expect(detail).not.toContain('acceptance check later');
      expect(detail).toContain('says intent "hold"');
      expect(detail).not.toContain('end_goal');
      expect(
        await raw(
          'select id from goal_planning_rounds where workspace_id = $1 and goal_run_id = $2',
          [workspaceId, goalRunId],
        ),
      ).toEqual([]);
      expect(await baselines(goalRunId)).toMatchObject([
        {
          checkKey: 'up',
          status: 'satisfied',
          verdict: 'not_as_expected',
          holdMayBeDeclared: true,
        },
        { checkKey: 'later', verdict: 'as_expected', holdMayBeDeclared: null },
      ]);

      expect(await refusal(call('end_goal', { goalRunId, outcome: 'achieved' }))).toMatchObject({
        status: 409,
        message: expect.stringContaining('none of its steps has started'),
      });
      await call('cancel_goal', { goalRunId });
      await advance(goalRunId);
      expect(await goalRow(goalRunId)).toMatchObject({ status: 'cancelled', outcome: null });
    });

    it('a check that says hold has to hold before: restored and resumed, it is looked at again, and the goal is achieved when it still does', async () => {
      const goalRunId = await start([serves('up', HOLD)]);
      expect((await look(goalRunId, STOPPED)).goal).toMatchObject(PAUSED);
      expect(await pauseDetail(goalRunId)).toMatch(
        /it did not hold; it says intent "hold".*resume to look again once what a "hold" check expects is restored/,
      );
      expect(await tasks(goalRunId)).toEqual([]);

      await call('resume_goal', { goalRunId });
      expect(await baselines(goalRunId)).toMatchObject([{ take: 2, look: 2, status: 'pending' }]);
      expect((await look(goalRunId, RUNNING)).outcomes).toEqual(['satisfied']);
      await finishStep(goalRunId);
      expect((await verify(goalRunId, RUNNING)).goal).toMatchObject({
        status: 'completed',
        outcome: 'achieved',
      });
    });

    it('an answer settles a look at once, one the predicate cannot be judged on as not holding; no answer is tried again, and is not seen at the last try', async () => {
      const busy = { ...serves().check, expect: { path: 'load', op: 'gt', value: 1 } };
      const undetermined = await start([serves('up', { check: busy })]);
      expect((await look(undetermined, { load: 'high' })).outcomes).toEqual(['unsatisfied']);
      expect(await baselines(undetermined)).toMatchObject([
        { verdict: 'as_expected', lastError: 'predicate_undetermined', attempts: 1 },
      ]);
      expect(await tasks(undetermined)).toHaveLength(1);

      const goalRunId = await start([serves()]);
      const silent = {
        observe: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      } as unknown as GateClient;
      const attempt = async () => {
        await raw(
          `update goal_check_baselines set next_attempt_at = now()
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        const due = (await listDueCheckBaselines(pool, 1000)).find(
          (candidate) => candidate.goalRunId === goalRunId,
        );
        if (!due) throw new Error('the look is not due');
        return runCheckBaseline(
          { pool, gatekeeperClient: silent, options: { maxAttempts: 2 } },
          due,
        );
      };
      expect(await attempt()).toBe('retry');
      expect(await advance(goalRunId)).toMatchObject({ status: 'running' });
      expect(await tasks(goalRunId)).toEqual([]);
      expect(await attempt()).toBe('unavailable');
      expect(await advance(goalRunId)).toMatchObject(PAUSED);
      const [seen] = await baselines(goalRunId);
      expect(seen).toMatchObject({ status: 'unavailable', verdict: 'not_seen', attempts: 2 });
      expect(await pauseDetail(goalRunId)).toContain(
        `the platform could not look before the goal's work started (${seen?.lastError})`,
      );
    });

    it('what the requester may no longer observe is not looked at: no call, not seen', async () => {
      const goalRunId = await start([serves()]);
      await raw("update principals set role = 'auditor' where workspace_id = $1 and id = $2", [
        workspaceId,
        requesterId,
      ]);
      let calls = 0;
      const gate = {
        observe: async () => {
          calls += 1;
          return { data: STOPPED };
        },
      } as unknown as GateClient;
      const due = (await listDueCheckBaselines(pool, 1000)).find(
        (candidate) => candidate.goalRunId === goalRunId,
      );
      if (!due) throw new Error('the look is not due');
      expect(await runCheckBaseline({ pool, gatekeeperClient: gate }, due)).toBe('unavailable');
      expect(calls).toBe(0);
      expect(await advance(goalRunId)).toMatchObject(PAUSED);
      expect(await tasks(goalRunId)).toEqual([]);
    });

    it('what a gate says of its failure is in the audit row, masked, and nowhere a goal is read', async () => {
      const goalRunId = await start([serves()]);
      const said = `denied-${randomUUID()}`;
      const attempt = async (status: number) => {
        await raw(
          `update goal_check_baselines set next_attempt_at = now()
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        const due = (await listDueCheckBaselines(pool, 1000)).find(
          (candidate) => candidate.goalRunId === goalRunId,
        );
        if (!due) throw new Error('the look is not due');
        const gate = {
          observe: async () => {
            throw new GatekeeperClientError(`${said} password=hunter2-hunter2`, {
              code: 'upstream_failed',
              status,
            });
          },
        } as unknown as GateClient;
        return runCheckBaseline({ pool, gatekeeperClient: gate }, due);
      };
      for (const [status, outcome] of [
        [502, 'retry'],
        [403, 'unavailable'],
      ] as const) {
        expect(await attempt(status)).toBe(outcome);
        expect(await baselines(goalRunId)).toMatchObject([{ lastError: 'upstream_failed' }]);
        const { payload } = (await audits(goalRunId, 'goal_run.check_baseline')).at(-1) ?? {};
        expect(payload).toMatchObject({ outcome, error: `${said} password=[redacted]` });
      }
      expect(await advance(goalRunId)).toMatchObject(PAUSED);
      expect(await pauseDetail(goalRunId)).not.toContain(said);
      expect(JSON.stringify(await read(goalRunId))).not.toContain(said);
    });

    it('an answer that comes once another attempt took the look over settles nothing', async () => {
      const goalRunId = await start([serves()]);
      const attempt = async (observe: () => Promise<unknown>) => {
        const due = (await listDueCheckBaselines(pool, 1000)).find(
          (candidate) => candidate.goalRunId === goalRunId,
        );
        if (!due) throw new Error('the look is not due');
        return runCheckBaseline(
          { pool, gatekeeperClient: { observe } as unknown as GateClient },
          due,
        );
      };
      const first = await attempt(async () => {
        await raw(
          `update goal_check_baselines set lease_until = now()
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        const second = await attempt(async () => {
          throw new Error('connect ECONNREFUSED');
        });
        expect(second).toBe('retry');
        return { data: RUNNING };
      });
      expect(first).toBe('skipped');
      expect(await baselines(goalRunId)).toMatchObject([{ status: 'pending', attempts: 2 }]);
    });

    it('a stop supersedes the looks still pending, and a resume takes them again; two advances at once open one', async () => {
      const goalRunId = await propose([serves()]);
      await call('confirm_goal', { goalRunId, revision: 1 });
      await Promise.all([advance(goalRunId), advance(goalRunId)]);
      const rows = () =>
        raw(
          `select take, status from goal_check_baselines
            where workspace_id = $1 and goal_run_id = $2 order by take`,
          [workspaceId, goalRunId],
        );
      expect(await rows()).toEqual([{ take: 1, status: 'pending' }]);
      await call('pause_goal', { goalRunId });
      expect(await rows()).toEqual([{ take: 1, status: 'superseded' }]);
      await call('resume_goal', { goalRunId });
      expect(await rows()).toEqual([
        { take: 1, status: 'superseded' },
        { take: 2, status: 'pending' },
      ]);
      expect(await baselines(goalRunId)).toMatchObject([{ take: 2, look: 1 }]);
    });

    // ----- the plan ------------------------------------------------------------------------------

    it('a plan that can act has a check that expects a change (I-BL3): refused where it is proposed and revised, whoever writes hold', async () => {
      const refused = async (plan: object, readOnly = false) => {
        try {
          await as(requesterId, (client) =>
            validatePlan(client, workspaceId, plan, requesterId, { readOnly }),
          );
        } catch (err) {
          return (err as { problems?: readonly string[] }).problems;
        }
        return null;
      };
      const plan = { steps: [work('look'), act()], acceptance: [CONFIRM, serves('up', HOLD)] };
      expect(await refused(plan)).toEqual([
        expect.stringMatching(
          /^acceptance\[1\] "up": every check the platform makes says intent "hold".* step "renew" can act .*spec\.capabilities/,
        ),
      ]);
      // A run whose steps only observe cannot act, whatever they declare.
      expect(await refused(plan, true)).toBeNull();
      const { acceptance } = plan;
      expect(await refused({ steps: [work('look')], acceptance })).toBeNull();
      // The definition's own capabilities, then the step's in their place.
      const declared = work('renew', { worker: actor });
      expect(await refused({ steps: [declared], acceptance })).toHaveLength(1);
      const narrowed = { ...act(), spec: { capabilities: [] } };
      expect(await refused({ steps: [narrowed], acceptance })).toBeNull();
      const widened = work('look', { spec: { capabilities: ['request_action'] } });
      expect(await refused({ steps: [widened], acceptance })).toHaveLength(1);
      // Saying how an action of its is checked says it acts, whatever it holds.
      const { check } = serves();
      const action = { gatekeeperId, operation: 'svc.restart', params: {} };
      const reconciled = work('renew', { reconcile: [{ action, check }] });
      expect(await refused({ steps: [reconciled], acceptance })).toEqual(
        expect.arrayContaining([expect.stringContaining('step "renew" can act')]),
      );
      expect(await refused({ ...plan, acceptance: [...acceptance, serves('new')] })).toBeNull();
      // A definition that is not there for the requester: that alone, not what it declares.
      const other = await person('member');
      const draft = await as(other, (client) =>
        proposeWorkerDefinition(client, workspaceId, other, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'mine', capabilities: ['request_action'] },
        }),
      );
      const theirs = { definitionId: draft.id, version: draft.version };
      expect(await refused({ steps: [work('renew', { worker: theirs })], acceptance })).toEqual([
        expect.stringContaining('does not exist'),
      ]);
      // One with no check the platform makes is taken: whoever confirms it decides, and knows.
      expect(await refused({ ...plan, acceptance: [CONFIRM] })).toBeNull();
      const [hint] = (await read(await propose([CONFIRM], [act()]))).planRevision.hints ?? [];
      expect(hint).toMatchObject({ code: 'requester_confirm_only', planActs: true });
    });

    it('the only check of a plan that acts held already: hold is no way out — neither offered nor taken; another check is', async () => {
      // What lets a Worker of theirs ask for an action on the gate.
      await raw(
        `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
         values ($1, $2, 'gatekeeper', $3, $4)`,
        [workspaceId, requesterId, gatekeeperId, ownerId],
      );
      const goalRunId = await start([serves()], [act()]);
      expect((await look(goalRunId, RUNNING)).goal).toMatchObject(PAUSED);
      expect(await baselines(goalRunId)).toMatchObject([{ holdMayBeDeclared: false }]);
      expect(await pauseDetail(goalRunId)).not.toContain('says intent "hold"');
      expect(await refusal(revise(goalRunId, 1, [serves('up', HOLD)], [act()]))).toMatchObject({
        status: 400,
        message: expect.stringContaining('every check the platform makes says intent "hold"'),
      });

      await revise(goalRunId, 1, [serves('up', HOLD), serves('new', {}, 'renewed')], [act()]);
      await call('resume_goal', { goalRunId });
      expect((await look(goalRunId, RUNNING)).goal).toMatchObject({ status: 'running' });
      expect(await tasks(goalRunId)).toHaveLength(1);
    });

    it('work that leaves the state as it was: "no longer the value read before" is refused alone, taken beside a check on the state, and met only once the value moved', async () => {
      const upSince = (hour: number) => ({
        state: 'running',
        status: `Up since 2026-12-26T${hour}:00:00Z`,
      });
      const moved = { path: 'status', op: 'ne', value: upSince(10).status };
      const restarted = (expect: object) => ({
        kind: 'observe_predicate',
        key: 'restarted',
        check: { gatekeeperId, operation: 'svc.status', params: { name: 'web' }, expect },
      });
      const alone = {
        status: 400,
        message: expect.stringContaining('without the observation showing the target'),
      };
      expect(await refusal(propose([restarted(moved)]))).toMatchObject(alone);
      expect(
        await refusal(propose([restarted({ all: [{ path: 'status', op: 'exists' }, moved] })])),
      ).toMatchObject(alone);

      const goalRunId = await start([
        restarted({ all: [{ path: 'state', op: 'eq', value: 'running' }, moved] }),
      ]);
      expect(await look(goalRunId, upSince(10))).toMatchObject({
        outcomes: ['unsatisfied'],
        goal: { status: 'running' },
      });
      expect(await finishStep(goalRunId)).toMatchObject({ status: 'verifying' });
      expect(await verify(goalRunId, upSince(11))).toMatchObject({
        outcomes: ['passed'],
        goal: { status: 'completed', outcome: 'achieved' },
      });
    });

    it('a scheduled task whose runs only observe takes a plan of hold checks also where an agent proposes it, where it is confirmed and run, and where its goal is revised', async () => {
      requesterId = await person('builder');
      await raw(
        `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
         values ($1, $2, 'gatekeeper', $3, $4)`,
        [workspaceId, requesterId, gatekeeperId, ownerId],
      );
      const asBuilder = async <T>(name: string, params: Record<string, unknown>) => {
        const human = caller(requesterId);
        if (human.channel !== 'human') throw new Error('not a person');
        const builder: ResolvedCaller = {
          ...human,
          principal: { ...human.principal, role: 'builder' },
        };
        return (await dispatchCapability({ pool }, builder, name, params)) as T;
      };
      const at = Math.floor(Date.now() / 1000);
      const agent: ResolvedCaller = {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: randomUUID(),
          obo: requesterId,
          scope: { capabilities: ['propose_trigger'], resources: {} },
          jti: randomUUID(),
          iat: at,
          exp: at + 600,
        },
      };
      const procedure = await admin(async (client) => {
        const { id, version } = await proposeProcedure(client, workspaceId, ownerId, {
          origin: 'human',
          name: 'Is the site up?',
          description: 'Looks at the site.',
          steps: [
            { kind: 'worker', ...actor, key: 'look', input: 'Look at the site.' },
            { kind: 'verify', description: 'The site is up.', check: serves('up', HOLD) },
          ],
        } as unknown as Parameters<typeof proposeProcedure>[3]);
        await publishProcedure(client, workspaceId, ownerId, id);
        return { procedureId: id, version };
      });
      const task = (extra: Record<string, unknown> = {}) => ({
        name: 'Is the site up?',
        schedule: { kind: 'cron', expression: '0 3 * * *', timezone: 'UTC' },
        action: { kind: 'procedure', ...procedure },
        budget: BUDGET,
        ...extra,
      });
      const REFUSED = {
        status: 400,
        message: expect.stringContaining('every check the platform makes says intent "hold"'),
      };
      const kept = (await withAdminClient(pool, readPlatformSettings)).settings;
      const setPlatform = (patch: Parameters<typeof updatePlatformSettings>[1]) =>
        withAdminClient(pool, (client) => updatePlatformSettings(client, patch, null));
      await setPlatform({ triggersEnabled: true });
      try {
        await raw(
          `insert into quotas (workspace_id, key, value, updated_by)
           values ($1, 'task.daily_cost_budget_usd', '10'::jsonb, $2)`,
          [workspaceId, ownerId],
        );
        const proposing = (extra: Record<string, unknown> = {}) =>
          dispatchCapability({ pool }, agent, 'propose_trigger', task(extra));
        expect(await refusal(proposing())).toMatchObject(REFUSED);

        const proposed = ProposeTriggerResultWireSchema.parse(await proposing({ readOnly: true }));
        const triggerId = proposed.trigger.id;
        await asBuilder('confirm_trigger', { triggerId, revision: 1 });
        await asBuilder('run_trigger_now', { triggerId });
        const [run] = await raw<{ goal_run_id: string | null }>(
          'select goal_run_id from trigger_runs where workspace_id = $1 and trigger_id = $2',
          [workspaceId, triggerId],
        );
        const goalRunId = run?.goal_run_id;
        if (!goalRunId) throw new Error('the run started no goal');
        await advance(goalRunId);
        expect((await look(goalRunId, STOPPED)).goal).toMatchObject(PAUSED);
        expect(await tasks(goalRunId)).toEqual([]);

        // None of its steps can act, so it may go on with hold checks alone.
        const steps = [work('look', { worker: actor })];
        const gone = serves('up', {}, 'gone');
        await revise(goalRunId, 1, [gone], steps);
        await call('resume_goal', { goalRunId });
        expect((await look(goalRunId, { state: 'gone' })).goal).toMatchObject(PAUSED);
        expect(await baselines(goalRunId)).toMatchObject([{ take: 2, holdMayBeDeclared: true }]);
        expect(await pauseDetail(goalRunId)).toContain('intent "hold"');
        await revise(goalRunId, 2, [{ ...gone, ...HOLD }], steps);
        await call('resume_goal', { goalRunId });
        expect(await advance(goalRunId)).toMatchObject({ status: 'running' });
        expect(await tasks(goalRunId)).toHaveLength(1);
      } finally {
        await setPlatform({ triggersEnabled: kept.triggersEnabled });
      }
    });

    it('a revision that only says hold keeps what was seen; one that changes the check has it looked at anew, and says when work had begun', async () => {
      const goalRunId = await start([serves()]);
      await look(goalRunId, RUNNING);
      await revise(goalRunId, 1, [serves('up', HOLD)]);
      await call('resume_goal', { goalRunId });
      expect(await advance(goalRunId)).toMatchObject({ status: 'running' });
      expect(await baselines(goalRunId)).toMatchObject([
        { take: 1, intent: 'hold', status: 'satisfied', verdict: 'as_expected' },
      ]);
      expect(await tasks(goalRunId)).toHaveLength(1);

      await call('pause_goal', { goalRunId });
      await revise(goalRunId, 2, [serves('up', {}, 'renewed')]);
      await call('resume_goal', { goalRunId });
      expect(await baselines(goalRunId)).toMatchObject([{ take: 2, look: 1, status: 'pending' }]);
      expect((await look(goalRunId, { state: 'renewed' })).goal).toMatchObject(PAUSED);
      expect(await baselines(goalRunId)).toMatchObject([
        { take: 2, verdict: 'not_as_expected', afterStepsStarted: true },
      ]);
      expect(await pauseDetail(goalRunId)).toMatch(
        /the platform first looked after the goal's steps had started.*an earlier step may have made it so.*end the run on the requester's word \(end_goal\)/,
      );
    });

    it('what counts as started: a checkpoint that was asked makes a look late, but is no work a goal could be achieved by (I-BL4)', async () => {
      const goalRunId = await start([serves()], [ask(), work('renew', { dependsOn: ['go'] })]);
      await look(goalRunId, STOPPED);
      await call('pause_goal', { goalRunId });
      await revise(
        goalRunId,
        1,
        [serves('up', {}, 'stopped')],
        [ask(), work('renew', { dependsOn: ['go'] })],
      );
      await call('resume_goal', { goalRunId });
      expect((await look(goalRunId, STOPPED)).goal).toMatchObject(PAUSED);
      expect(await baselines(goalRunId)).toMatchObject([{ afterStepsStarted: true }]);
      expect(await pauseDetail(goalRunId)).not.toContain('end_goal');
      // Its question goes first: the refusal is about the work, not about what still waits.
      expect(await refusal(call('end_goal', { goalRunId, outcome: 'achieved' }))).toMatchObject({
        status: 409,
        message: expect.stringContaining('none of its steps has started'),
      });
    });

    it('a goal no look was asked of cannot be declared achieved before its work either; one an earlier release confirmed runs without looks and says so', async () => {
      const unchecked = await start([CONFIRM], [work('a'), work('b', { dependsOn: ['a'] })]);
      await call('pause_goal', { goalRunId: unchecked });
      await raw(
        `update step_runs set status = 'ready', attempt_count = 0
          where workspace_id = $1 and goal_run_id = $2 and step_key = 'a'`,
        [workspaceId, unchecked],
      );
      expect(
        await refusal(call('end_goal', { goalRunId: unchecked, outcome: 'achieved' })),
      ).toMatchObject({ status: 409 });

      const earlier = await propose([serves()]);
      await call('confirm_goal', { goalRunId: earlier, revision: 1 });
      const warned = [{ code: 'acceptance_change_without_execution', checkKeys: ['up'] }];
      expect((await read(earlier)).planRevision.hints).toMatchObject(warned);
      await raw(
        'update goal_runs set baselines_required = false where workspace_id = $1 and id = $2',
        [workspaceId, earlier],
      );
      await advance(earlier);
      expect(await tasks(earlier)).toHaveLength(1);
      expect((await read(earlier)).acceptance).toMatchObject({
        baselinesRequired: false,
        checkBaselines: [],
      });
      // Nothing is looked at before its work, so nothing there can pause it.
      expect((await read(earlier)).planRevision.hints).toEqual([]);
      await finishStep(earlier);
      expect((await verify(earlier, RUNNING)).goal).toMatchObject({ outcome: 'achieved' });
    });

    // ----- a Fact --------------------------------------------------------------------------------

    describe('a check judged on a Fact of the graph', () => {
      const LINK = 'test.rs2.runs_on';
      let collectorId: string;
      let collectorSource: string;
      let ends: { service: string; host: string };

      const inserted = async (sql: string, params: readonly unknown[]) => {
        const [row] = await raw<{ id: string }>(sql, params);
        if (!row) throw new Error('nothing was inserted');
        return row.id;
      };
      const source = (owner: string) =>
        inserted(
          `insert into sources (workspace_id, kind, owner_principal_id, visibility)
           values ($1, 'test.rs2.collector', $2, 'workspace') returning id`,
          [workspaceId, owner],
        );
      const object = (type: string) =>
        inserted(
          `insert into objects (workspace_id, object_type, identity_key)
           values ($1, $2, $3::jsonb) returning id`,
          [workspaceId, type, JSON.stringify({ name: randomUUID() })],
        );
      const runsOn = (extra: Record<string, unknown> = {}) => ({
        kind: 'fact_predicate',
        key: 'runs',
        fact: {
          linkType: LINK,
          source: { objectId: ends.service },
          target: { objectId: ends.host },
          expect: { path: 'port', op: 'eq', value: 443 },
        },
        ...extra,
      });

      async function observation(client: PoolClient, sourceId: string, by: string) {
        const activity = await startActivity(client, workspaceId, {
          kind: 'ingest.submit_observations',
          principalId: by,
        });
        const { rows } = await client.query<{ id: string }>(
          `insert into observations (workspace_id, source_id, activity_id, content)
           values ($1, $2, $3, '{}'::jsonb) returning id`,
          [workspaceId, sourceId, activity.id],
        );
        return { activityId: activity.id, observationId: rows[0]?.id };
      }
      /** service → host on `port`, as seen through `sourceId`. */
      const recordFact = (port: number, sourceId = collectorSource, by = collectorId) =>
        admin(async (client) => {
          const { activityId, observationId } = await observation(client, sourceId, by);
          const { rows } = await client.query<{ id: string }>(
            `insert into links (workspace_id, link_type, source_object_id, target_object_id,
               properties, epistemic_status, activity_id, asserted_by, observation_id)
             values ($1, $2, $3, $4, $5::jsonb, 'observed', $6, $7, $8) returning id`,
            [
              workspaceId,
              LINK,
              ends.service,
              ends.host,
              JSON.stringify({ port }),
              activityId,
              by,
              observationId,
            ],
          );
          return rows[0]?.id as string;
        });

      beforeAll(async () => {
        collectorId = await person('member', 'service');
        collectorSource = await source(collectorId);
      });
      beforeEach(async () => {
        ends = {
          service: await object('test.rs2.Service'),
          host: await object('test.rs2.Host'),
        };
      });

      it('no Fact: it did not hold, saying there was none', async () => {
        const goalRunId = await start([runsOn()]);
        expect((await look(goalRunId, null)).outcomes).toEqual(['unsatisfied']);
        expect(await baselines(goalRunId)).toMatchObject([
          { verdict: 'as_expected', lastError: 'fact_not_observed', factId: null },
        ]);
      });

      it('a Fact that does not satisfy it: it did not hold, resting on that Fact', async () => {
        const fact = await recordFact(80);
        const goalRunId = await start([runsOn()]);
        expect((await look(goalRunId, null)).outcomes).toEqual(['unsatisfied']);
        expect(await baselines(goalRunId)).toMatchObject([
          { verdict: 'as_expected', factId: fact, factConfirmedAt: expect.any(String) },
        ]);
        expect(await tasks(goalRunId)).toHaveLength(1);
      });

      it('a Fact that satisfies it and may be evidence: it held', async () => {
        const fact = await recordFact(443);
        const goalRunId = await start([runsOn()]);
        expect((await look(goalRunId, null)).goal).toMatchObject(PAUSED);
        expect(await baselines(goalRunId)).toMatchObject([{ status: 'satisfied', factId: fact }]);
        const held = await start([runsOn(HOLD)]);
        expect((await look(held, null)).goal).toMatchObject({ status: 'running' });
      });

      it('a requester who may not read Facts any more has no look: not judged as not held', async () => {
        const goalRunId = await start([runsOn(HOLD)]);
        await recordFact(443);
        await raw('update principals set disabled_at = now() where workspace_id = $1 and id = $2', [
          workspaceId,
          requesterId,
        ]);
        await look(goalRunId, null);
        expect(await baselines(goalRunId)).toMatchObject([
          { verdict: 'not_seen', lastError: 'requester_may_not_read_facts', factId: null },
        ]);
      });

      it('one that satisfies it but may not be evidence — the requester’s own Source’s — is not read as “it did not hold”: the platform cannot tell, and the goal pauses', async () => {
        const fact = await recordFact(443, await source(requesterId), requesterId);
        const goalRunId = await start([runsOn()]);
        expect((await look(goalRunId, null)).outcomes).toEqual(['unavailable']);
        expect(await baselines(goalRunId)).toMatchObject([
          { verdict: 'not_seen', lastError: 'fact_not_admissible', factId: null },
        ]);
        expect(await pauseDetail(goalRunId)).toContain('fact_not_admissible');
        expect((await audits(goalRunId, 'goal_run.check_baseline')).at(-1)?.payload).toMatchObject({
          outcome: 'unavailable',
          heldByFactId: fact,
        });
      });

      it('known limit: the graph lags — a change made before the goal and collected after it started passes as the goal’s', async () => {
        const goalRunId = await start([runsOn()]);
        await look(goalRunId, null);
        await finishStep(goalRunId);
        await recordFact(443);
        expect((await verify(goalRunId, null)).goal).toMatchObject({ outcome: 'achieved' });
      });

      it('it settles on a Fact of the Link it names, and as held only on one that may be evidence', async () => {
        const settle = (goalRunId: string, status: string, fact: string) =>
          write(
            `update goal_check_baselines set status = $3, settled_at = now(), attempts = 1,
                    first_attempt_at = now(), after_steps_started = false, fact_id = $4,
                    fact_confirmed_at = now()
              where workspace_id = $1 and goal_run_id = $2`,
            [workspaceId, goalRunId, status, fact],
          );
        const own = await recordFact(443, await source(requesterId), requesterId);
        const goalRunId = await start([runsOn()]);
        await expect(settle(goalRunId, 'satisfied', own)).rejects.toThrow(
          /only on a Fact that may serve as evidence/,
        );
        ends = { service: await object('test.rs2.Service'), host: ends.host };
        const elsewhere = await recordFact(80);
        await expect(settle(goalRunId, 'unsatisfied', elsewhere)).rejects.toThrow(
          /rests on a Fact of the Link its check names/,
        );
      });

      it('it passes only on a baseline that settled before its round opened (I-BL1)', async () => {
        const goalRunId = await start([runsOn()]);
        await look(goalRunId, null);
        await finishStep(goalRunId);
        await recordFact(443);
        await raw(
          `update goal_check_baselines set settled_at = now() + interval '1 minute'
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        await expect(verify(goalRunId, null)).rejects.toThrow(/I-BL1/);
      });
    });

    // ----- what the database holds ---------------------------------------------------------------

    describe('the database', () => {
      const setBaseline = (goalRunId: string, columns: string) =>
        raw(
          `update goal_check_baselines set ${columns} where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );

      it('only the confirmation says a run takes baselines, once (I-BL5)', async () => {
        const mark = (goalRunId: string, value: boolean) =>
          write(
            'update goal_runs set baselines_required = $3 where workspace_id = $1 and id = $2',
            [workspaceId, goalRunId, value],
          );
        const proposed = await propose([serves()]);
        await expect(mark(proposed, true)).rejects.toThrow(/baselines_required/);
        const running = await start([serves()]);
        await expect(mark(running, false)).rejects.toThrow(/baselines_required/);
        await expect(
          write(
            `insert into goal_runs (workspace_id, on_behalf_of, statement, budget_max_tokens,
               budget_max_steps, budget_max_revisions, budget_max_wall_clock_seconds,
               baselines_required)
             values ($1, $2, 'a goal', 1000, 1, 0, 60, true)`,
            [workspaceId, requesterId],
          ),
        ).rejects.toThrow(/baselines_required/);
      });

      it('a take is of a check the plan in force declares, of a run that takes them while it runs, one after another', async () => {
        const goalRunId = await start([serves(), serves('late'), CONFIRM]);
        const open = (values: Record<string, unknown> = {}) => {
          const row = {
            goal_run_id: goalRunId,
            check_key: 'up',
            take: 2,
            kind: 'observe_predicate',
            observation_check: JSON.stringify(serves().check),
            ...values,
          };
          const columns = Object.keys(row);
          return write(
            `insert into goal_check_baselines (workspace_id, ${columns.join(', ')})
             values ($1, ${columns.map((_, i) => `$${i + 2}`).join(', ')})`,
            [workspaceId, ...Object.values(row)],
          );
        };
        await expect(open()).rejects.toThrow(/retaken only once its last baseline settled/);
        await expect(open({ take: 3 })).rejects.toThrow(/next baseline is take 2/);
        await look(goalRunId, STOPPED);
        await expect(open({ check_key: 'other', take: 1 })).rejects.toThrow(
          /a check the plan in force declares/,
        );
        await expect(
          open({ observation_check: JSON.stringify(serves('up', {}, 'other').check) }),
        ).rejects.toThrow(/as it declares it/);
        await expect(open({ attempts: 1, first_attempt_at: new Date() })).rejects.toThrow(
          /created pending and untried/,
        );
        await expect(
          open({ status: 'unsatisfied', settled_at: new Date(), after_steps_started: false }),
        ).rejects.toThrow(/created pending and untried/);

        await call('pause_goal', { goalRunId });
        await expect(open()).rejects.toThrow(/while its goal run is running/);
        const unmarked = await start([serves()]);
        await setBaseline(unmarked, `status = 'superseded', settled_at = now()`);
        await raw(
          'update goal_runs set baselines_required = false where workspace_id = $1 and id = $2',
          [workspaceId, unmarked],
        );
        await expect(open({ goal_run_id: unmarked })).rejects.toThrow(
          /confirmed with baselines required/,
        );
      });

      it('a take settles once, on an Observation of its own as it came out, and says whether a step had started', async () => {
        const goalRunId = await start([serves(), serves('late')]);
        const set = (columns: string, key = 'up') =>
          write(
            `update goal_check_baselines set ${columns}
              where workspace_id = $1 and goal_run_id = $2 and check_key = $3`,
            [workspaceId, goalRunId, key],
          );
        const settled = (status: string, observation: string, after = false) =>
          `status = '${status}', settled_at = now(), attempts = 1, first_attempt_at = coalesce(first_attempt_at, now()),
           after_steps_started = ${after}, observation_id = '${observation}'`;
        const [due] = (await listDueCheckBaselines(pool, 1000)).filter(
          (candidate) => candidate.goalRunId === goalRunId,
        );
        if (!due) throw new Error('no look is due');
        const gate = { observe: async () => ({ data: STOPPED }) } as unknown as GateClient;
        await runCheckBaseline({ pool, gatekeeperClient: gate }, due);
        const [own] = await raw<{ check_key: string; observation_id: string }>(
          `select check_key, observation_id from goal_check_baselines
            where workspace_id = $1 and id = $2`,
          [workspaceId, due.baselineId],
        );
        if (!own) throw new Error('nothing was seen');
        const other = own.check_key === 'up' ? 'late' : 'up';
        await expect(set("last_error = 'again'", own.check_key)).rejects.toThrow(
          /a settled baseline is not changed/,
        );
        await expect(set(settled('unsatisfied', own.observation_id), other)).rejects.toThrow(
          /settles on an Observation of its own take/,
        );
        await setBaseline(
          goalRunId,
          `status = 'pending', settled_at = null, after_steps_started = null, observation_id = null`,
        );
        await expect(set(settled('satisfied', own.observation_id), own.check_key)).rejects.toThrow(
          /as that Observation came out/,
        );
        await expect(
          set(settled('unsatisfied', own.observation_id, true), own.check_key),
        ).rejects.toThrow(/whether a step had started/);
        await call('pause_goal', { goalRunId });
        await raw(
          `update goal_check_baselines set status = 'pending', settled_at = null
            where workspace_id = $1 and goal_run_id = $2 and check_key = $3`,
          [workspaceId, goalRunId, own.check_key],
        );
        await expect(
          set(settled('unsatisfied', own.observation_id), own.check_key),
        ).rejects.toThrow(/settles while its goal run is running/);
        await raw(
          `update goal_runs set status = 'running', pause_reason = null, paused_by = null,
                  paused_by_authority = null where workspace_id = $1 and id = $2`,
          [workspaceId, goalRunId],
        );
        // Another take's Observation is not its own.
        const takeIs = (take: number) =>
          raw(
            `update goal_check_baselines set take = $4
              where workspace_id = $1 and goal_run_id = $2 and check_key = $3`,
            [workspaceId, goalRunId, own.check_key, take],
          );
        await takeIs(2);
        await expect(
          set(settled('unsatisfied', own.observation_id), own.check_key),
        ).rejects.toThrow(/settles on an Observation of its own take/);
        await takeIs(1);
        await expect(
          set(
            settled('unsatisfied', own.observation_id).replace(
              'now()',
              "now() - interval '1 hour'",
            ),
            own.check_key,
          ),
        ).rejects.toThrow(/settles now/);
        await expect(set('take = 5', own.check_key)).rejects.toThrow(/never changes/);
        await expect(set('attempts = 0', own.check_key)).rejects.toThrow(/attempts only grow/);
        await set(settled('unsatisfied', own.observation_id), own.check_key);
        await expect(
          write('delete from goal_check_baselines where workspace_id = $1', [workspaceId]),
        ).rejects.toThrow(/permission denied/);
      });

      it('no check passes without the baseline its plan expects, older than its evidence — and I-G5 counts one that did (I-BL1, I-BL2)', async () => {
        const flagged = async (goalRunId: string) =>
          (await admin((client) => checkIG5(client, 100_000))).sample.filter((line) =>
            line.includes(goalRunId),
          );
        /** A goal achieved by its check, that check then set back to before it passed. */
        const passedAgain = async (extra: Record<string, unknown>, before: object) => {
          const goalRunId = await start([serves('up', extra)]);
          await look(goalRunId, before);
          await finishStep(goalRunId);
          expect((await verify(goalRunId, RUNNING)).goal).toMatchObject({ outcome: 'achieved' });
          expect(await flagged(goalRunId)).toEqual([]);
          const [row] = await raw<{ observation_id: string; settled_at: Date }>(
            `select observation_id, settled_at from goal_acceptance_checks
              where workspace_id = $1 and goal_run_id = $2`,
            [workspaceId, goalRunId],
          );
          const pass = async () => {
            await raw(
              `update goal_runs set status = 'verifying', outcome = null, outcome_basis = null,
                      ended_at = null where workspace_id = $1 and id = $2`,
              [workspaceId, goalRunId],
            );
            await raw(
              `update goal_acceptance_checks set status = 'pending', settled_at = null
                where workspace_id = $1 and goal_run_id = $2`,
              [workspaceId, goalRunId],
            );
            await write(
              `update goal_acceptance_checks set status = 'passed', settled_at = now(),
                      observation_id = $3 where workspace_id = $1 and goal_run_id = $2`,
              [workspaceId, goalRunId, row?.observation_id],
            );
          };
          await pass();
          return { goalRunId, pass };
        };

        const change = await passedAgain({}, STOPPED);
        // A take that was superseded says nothing: the one that settled before it counts.
        await raw(
          `insert into goal_check_baselines (workspace_id, goal_run_id, check_key, take, kind,
             observation_check, status, settled_at)
           select workspace_id, goal_run_id, check_key, take + 1, kind, observation_check,
                  'superseded', now()
             from goal_check_baselines where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, change.goalRunId],
        );
        await change.pass();
        await raw(
          'delete from goal_check_baselines where workspace_id = $1 and goal_run_id = $2 and take = 2',
          [workspaceId, change.goalRunId],
        );
        await setBaseline(change.goalRunId, `status = 'satisfied'`);
        await expect(change.pass()).rejects.toThrow(/I-BL1/);
        await setBaseline(
          change.goalRunId,
          `status = 'superseded', after_steps_started = null, observation_id = null`,
        );
        await expect(change.pass()).rejects.toThrow(/I-BL1/);
        await setBaseline(
          change.goalRunId,
          `status = 'unsatisfied', after_steps_started = false,
           observation_check = observation_check || '{"params":{}}',
           observation_id = (select id from observations where content ->> 'goalRunId' = $2::text
             and content ->> 'purpose' = 'check_baseline' limit 1)`,
        );
        await expect(change.pass()).rejects.toThrow(/I-BL1/);

        const hold = await passedAgain(HOLD, RUNNING);
        await setBaseline(hold.goalRunId, `status = 'unsatisfied'`);
        await expect(hold.pass()).rejects.toThrow(/I-BL2/);

        const late = await passedAgain({}, STOPPED);
        await raw(
          `update observations set created_at = now() + interval '1 minute'
            where workspace_id = $1 and content ->> 'goalRunId' = $2
              and content ->> 'purpose' = 'check_baseline'`,
          [workspaceId, late.goalRunId],
        );
        await expect(late.pass()).rejects.toThrow(/I-BL1/);

        // The same rows, had the trigger not been there.
        for (const { goalRunId } of [change, hold, late]) {
          await raw(
            `update goal_acceptance_checks set status = 'passed', settled_at = now() + interval '1 hour'
              where workspace_id = $1 and goal_run_id = $2`,
            [workspaceId, goalRunId],
          );
          expect(await flagged(goalRunId)).toEqual([
            expect.stringContaining('passed-without-baseline'),
          ]);
          await raw(
            `update goal_acceptance_checks set status = 'superseded', observation_id = null
              where workspace_id = $1 and goal_run_id = $2`,
            [workspaceId, goalRunId],
          );
        }
      });

      it('a check whose baseline is missing is not even made: no call, unavailable, and the pause says why', async () => {
        const goalRunId = await start([serves()]);
        await look(goalRunId, STOPPED);
        await finishStep(goalRunId);
        await raw('delete from goal_check_baselines where workspace_id = $1 and goal_run_id = $2', [
          workspaceId,
          goalRunId,
        ]);
        const { outcomes, calls, goal } = await verify(goalRunId, RUNNING);
        expect({ outcomes, calls }).toEqual({ outcomes: ['unavailable'], calls: 0 });
        expect(goal).toMatchObject(PAUSED);
        expect(await pauseDetail(goalRunId)).toContain('no_matching_baseline');
      });
    });
  },
);
