import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type GoalDetailWire,
  type GoalPlan,
  type ProposeGoalResultWire,
  type Role,
  STEP_APPROVAL_EDGES,
  STEP_APPROVAL_STATUS_VALUES,
  type StepApprover,
} from '@nexttime/shared';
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
import { registerGatekeeper } from '../../governance/gatekeepers/index.js';
import { mapCapabilityError } from '../../interfaces/http/capability-route.js';
import {
  checkIG1,
  checkIG2,
  checkIG5,
  checkIG6,
  checkIG9,
  checkIG10,
  checkIG15,
} from '../../substrate/audit/goal-invariant-checks.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { advanceGoalRun } from '../goal/advance.js';
import { createGoalRun, markReconcileDue } from '../goal/index.js';
import { readGoalRunUsage } from '../task/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for GO19a-1
 * (docs/procedure-steps-in-goals-design-2026-12-22.md §6, §7.3, §7.4): an approval step of a goal —
 * a checkpoint. The advancer asks its question of whoever may decide it, waits, and expires it; a
 * cancel or a revision withdraws it; a person's decision moves the step. Nothing of it starts a Task
 * (I-G10), and only what a person who may decide it answered moves it (I-G15) — which the database
 * holds whatever the caller is, tried here statement by statement under the application's role.
 *
 * Most tests store their goal with `createGoalRun`, and write the decision as
 * `decide_step_approval` does (`goal-step-approval-decisions.integration.test.ts`).
 *
 * Every run this file moves is left with no `next_tick_at`, so no advancer of another file claims
 * it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 2, maxWallClockSeconds: 3600 };
const PAUSED = { status: 'paused', pause_reason: 'needs_decision' };

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly spawnCalls: TaskSpawnInput[] = [];

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    this.spawnCalls.push(input);
    return { containerId: `container-${input.workerRunId}`, ip: '198.51.100.24' };
  }

  async terminate(): Promise<boolean> {
    return true;
  }

  async status(): Promise<undefined> {
    return undefined;
  }
}

interface ApprovalRow {
  id: string;
  status: string;
  step_run_id: string;
  step_attempt: number;
  prompt: string;
  approver_kind: string;
  gatekeeper_id: string | null;
  requester_may_decide: boolean;
  requester_id: string;
  created_at: Date;
  expires_at: Date;
  settled_at: Date | null;
}

describe.runIf(DATABASE_URL !== undefined)(
  'approval steps of a goal — GO19a-1 (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let requesterId: string;
    let gatekeeperId: string;
    /** An operator with a grant on the gate, who is not the requester. */
    let approverId: string;
    let worker: { definitionId: string; version: number };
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

    async function person(role: Role, kind = 'human'): Promise<string> {
      const id = randomUUID();
      await raw(
        `insert into principals (workspace_id, id, kind, role, display_name)
         values ($1, $2, $3, $4, 'someone')`,
        [workspaceId, id, kind, role],
      );
      return id;
    }

    const grantGate = (principalId: string, gate: string | null = gatekeeperId) =>
      raw(
        `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
         values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
        [workspaceId, principalId, gate, ownerId],
      );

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
    const call = async <T>(name: string, params: Record<string, unknown>, by = requesterId) =>
      (await dispatchCapability({ pool }, caller(by), name, params)) as T;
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

    const work = (key: string, extra: Record<string, unknown> = {}) => ({ key, worker, ...extra });
    const ask = (extra: Record<string, unknown> = {}) => ({
      key: 'go',
      kind: 'approval',
      prompt: 'Replace the certificate now?',
      approver: { kind: 'requester' },
      ...extra,
    });
    const gate = (extra: Partial<Extract<StepApprover, { kind: 'gate' }>> = {}) => ({
      kind: 'gate',
      gatekeeperId,
      ...extra,
    });

    async function propose(
      steps: readonly object[],
      budget: Partial<typeof BUDGET> = {},
      requester = requesterId,
    ): Promise<string> {
      const created = await as(requester, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId: requester,
          proposedBy: requester,
          statement: 'renew the certificate',
          plan: { steps } as GoalPlan,
          budget: { ...BUDGET, ...budget },
        }),
      );
      return created.goalRunId;
    }

    async function start(...args: Parameters<typeof propose>): Promise<string> {
      const goalRunId = await propose(...args);
      await call('confirm_goal', { goalRunId, revision: 1 }, args[2] ?? requesterId);
      return goalRunId;
    }

    async function advance(goalRunId: string, requester = requesterId) {
      const nextTick = await advanceAndRead(goalRunId, requester);
      return { status: nextTick.status, pause_reason: nextTick.pause_reason };
    }
    async function advanceAndRead(goalRunId: string, requester = requesterId) {
      await advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId: requester },
      );
      const [goal] = await raw<{ status: string; pause_reason: string | null; tick: Date | null }>(
        `select status, pause_reason, next_tick_at as tick from goal_runs
          where workspace_id = $1 and id = $2`,
        [workspaceId, goalRunId],
      );
      await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
      if (!goal) throw new Error('no goal run');
      return goal;
    }

    const stepRow = async (goalRunId: string, key = 'go') => {
      const [row] = await raw<{
        id: string;
        kind: string;
        status: string;
        waiting_reason: string | null;
        failure_category: string | null;
        attempt_count: number;
      }>(
        `select id, kind, status, waiting_reason, failure_category, attempt_count from step_runs
          where workspace_id = $1 and goal_run_id = $2 and step_key = $3
          order by introduced_in_revision desc limit 1`,
        [workspaceId, goalRunId, key],
      );
      if (!row) throw new Error(`no step ${key}`);
      return row;
    };
    const setStep = (goalRunId: string, key: string, columns: string) =>
      raw(
        `update step_runs set ${columns} where workspace_id = $1 and goal_run_id = $2 and step_key = $3`,
        [workspaceId, goalRunId, key],
      );
    const DONE = `status = 'succeeded', attempt_count = 1, ended_at = now()`;

    const requests = (goalRunId: string) =>
      raw<ApprovalRow>(
        'select * from step_approvals where workspace_id = $1 and goal_run_id = $2 order by step_attempt',
        [workspaceId, goalRunId],
      );
    async function request(goalRunId: string): Promise<ApprovalRow> {
      const row = (await requests(goalRunId)).at(-1);
      if (!row) throw new Error('nothing was asked');
      return row;
    }

    const audits = (goalRunId: string, action: string) =>
      raw<{ payload: Record<string, unknown>; actor_principal_id: string }>(
        `select payload, actor_principal_id from audit_records
          where workspace_id = $1 and action = $3
            and (resource_id = $2 or payload ->> 'goalRunId' = $2::text)
          order by created_at, id`,
        [workspaceId, goalRunId, action],
      );
    const lastPause = async (goalRunId: string) =>
      (await audits(goalRunId, 'goal_run.pause')).at(-1)?.payload.detail;

    const taskCount = async (goalRunId: string) =>
      (
        await raw('select id from tasks where workspace_id = $1 and goal_run_id = $2', [
          workspaceId,
          goalRunId,
        ])
      ).length;

    /** The request's time is up. */
    const runOut = (goalRunId: string) =>
      raw(
        `update step_approvals set created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
          where workspace_id = $1 and goal_run_id = $2 and status = 'pending'`,
        [workspaceId, goalRunId],
      );

    /** A Decision as `decide_step_approval` writes it. */
    async function decisionOf(
      client: PoolClient,
      approval: ApprovalRow,
      by: string,
      verdict: 'approved' | 'rejected',
      goalRunId: string,
      overrides: { kind?: string; stepApprovalId?: string } = {},
    ): Promise<string> {
      const activity = await startActivity(client, workspaceId, {
        kind: overrides.kind ?? 'goal.step_approval_decision',
        principalId: by,
        metadata: { goalRunId },
      });
      const { rows } = await client.query<{ id: string }>(
        `insert into decisions (workspace_id, status, activity_id, summary, rationale, decided_by, decided_at)
         values ($1, $2, $3, 'a checkpoint', $4::jsonb, $5, now()) returning id`,
        [
          workspaceId,
          verdict,
          activity.id,
          JSON.stringify({
            decision: 'goal_step_approval',
            stepApprovalId: overrides.stepApprovalId ?? approval.id,
          }),
          by,
        ],
      );
      if (!rows[0]) throw new Error('no decision');
      return rows[0].id;
    }

    const settle = (
      client: PoolClient,
      approval: ApprovalRow,
      by: string,
      verdict: 'approved' | 'rejected',
      decisionId: string,
    ) =>
      client.query(
        `update step_approvals
            set status = $3, decided_by = $4, decision_id = $5, card_digest = 'sha256:card',
                reject_reason = $6, settled_at = now()
          where workspace_id = $1 and id = $2`,
        [
          workspaceId,
          approval.id,
          verdict,
          by,
          decisionId,
          verdict === 'rejected' ? 'not today' : null,
        ],
      );

    /** `by` answers what the goal asks: the request and the step in one transaction. */
    async function decide(goalRunId: string, by: string, verdict: 'approved' | 'rejected') {
      const approval = await request(goalRunId);
      await as(by, async (client) => {
        const decisionId = await decisionOf(client, approval, by, verdict, goalRunId);
        await settle(client, approval, by, verdict, decisionId);
        await client.query(
          verdict === 'approved'
            ? `update step_runs set status = 'succeeded', waiting_reason = null, ended_at = now(), updated_at = now()
                where workspace_id = $1 and id = $2`
            : `update step_runs set status = 'failed', waiting_reason = null, failure_category = 'not_approved', updated_at = now()
                where workspace_id = $1 and id = $2`,
          [workspaceId, approval.step_run_id],
        );
      });
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'go19a-approvals',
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
      gatekeeperId = await admin(async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const registered = await registerGatekeeper(client, workspaceId, {
          name: `go19a-gate-${randomUUID().slice(0, 8)}`,
          transportKind: 'http',
          target: 'example-system',
          endpoint: 'http://127.0.0.1:9',
          connectionSecretSalt: 'go19a-salt',
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        return registered.gatekeeperId;
      });
      approverId = await person('operator');
      await grantGate(approverId);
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

    // -----------------------------------------------------------------------------------------

    describe('the advancer', () => {
      it('asks the question of a step it reaches and waits for the person, with no Task (I-G10)', async () => {
        const goalRunId = await start([
          work('fetch'),
          ask({ dependsOn: ['fetch'], timeoutSeconds: 600 }),
          work('replace', { dependsOn: ['go'] }),
        ]);
        expect(await stepRow(goalRunId)).toMatchObject({ kind: 'approval', status: 'pending' });
        await setStep(goalRunId, 'fetch', DONE);

        const goal = await advanceAndRead(goalRunId);
        expect(goal.status).toBe('running');
        const step = await stepRow(goalRunId);
        expect(step).toMatchObject({
          status: 'waiting',
          waiting_reason: 'step_approval',
          attempt_count: 1,
        });
        const asked = await request(goalRunId);
        expect(asked).toMatchObject({
          status: 'pending',
          step_run_id: step.id,
          step_attempt: 1,
          prompt: 'Replace the certificate now?',
          approver_kind: 'requester',
          gatekeeper_id: null,
          requester_may_decide: true,
          requester_id: requesterId,
        });
        expect(asked.expires_at.getTime() - asked.created_at.getTime()).toBe(600_000);
        // The run looks again when the time is up.
        expect(goal.tick?.getTime()).toBe(asked.expires_at.getTime());

        // Another advance asks nothing more.
        expect(await advance(goalRunId)).toEqual({ status: 'running', pause_reason: null });
        expect(await requests(goalRunId)).toHaveLength(1);
        expect(await stepRow(goalRunId, 'replace')).toMatchObject({ status: 'pending' });
        expect(await taskCount(goalRunId)).toBe(0);
        expect(await audits(goalRunId, 'step_approval.create')).toMatchObject([
          { payload: { resultingStatus: 'pending', stepKey: 'go', attempt: 1 } },
        ]);
      });

      it('goes on past an approved step', async () => {
        const goalRunId = await start([ask(), work('replace', { dependsOn: ['go'] })]);
        await advance(goalRunId);
        await decide(goalRunId, requesterId, 'approved');
        expect(await advance(goalRunId)).toEqual({ status: 'running', pause_reason: null });
        expect(await stepRow(goalRunId, 'replace')).toMatchObject({
          status: 'running',
          attempt_count: 1,
        });
        expect(await taskCount(goalRunId)).toBe(1);
      });

      it('pauses at a rejected step and asks again only when a person retries it', async () => {
        const goalRunId = await start([ask(), work('replace', { dependsOn: ['go'] })]);
        await advance(goalRunId);
        await decide(goalRunId, requesterId, 'rejected');
        const stuck =
          'step go: it was not approved — answered no, or not in time — and is not asked again on its own: retry it to ask again';
        expect(await advance(goalRunId)).toEqual(PAUSED);
        expect(await lastPause(goalRunId)).toContain(stuck);
        // A resume alone comes back to the same pause.
        await call('resume_goal', { goalRunId });
        expect(await advance(goalRunId)).toEqual(PAUSED);
        expect(await requests(goalRunId)).toHaveLength(1);

        await call('resume_goal', { goalRunId, retrySteps: ['go'] });
        expect(await advance(goalRunId)).toEqual({ status: 'running', pause_reason: null });
        expect((await requests(goalRunId)).map((row) => [row.step_attempt, row.status])).toEqual([
          [1, 'rejected'],
          [2, 'pending'],
        ]);
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'waiting', attempt_count: 2 });
      });

      it.each(['running', 'paused'])(
        'fails a step nobody answered in time while the run is %s: silence is not a yes',
        async (status) => {
          const goalRunId = await start([ask(), work('replace', { dependsOn: ['go'] })]);
          await advance(goalRunId);
          if (status === 'paused') await call('pause_goal', { goalRunId });
          await runOut(goalRunId);
          expect((await advance(goalRunId)).status).toBe('paused');
          expect(await stepRow(goalRunId)).toMatchObject({
            status: 'failed',
            failure_category: 'not_approved',
          });
          expect(await request(goalRunId)).toMatchObject({ status: 'expired', decided_by: null });
          expect(await audits(goalRunId, 'step_approval.expire')).toHaveLength(1);
          expect(await stepRow(goalRunId, 'replace')).toMatchObject({ status: 'pending' });
        },
      );

      it('withdraws what it asked when the requester cancels', async () => {
        const goalRunId = await start([ask()]);
        await advance(goalRunId);
        await call('cancel_goal', { goalRunId });
        await advance(goalRunId);
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'cancelled' });
        expect(await request(goalRunId)).toMatchObject({ status: 'withdrawn', decided_by: null });
        expect(await audits(goalRunId, 'step_approval.withdraw')).toMatchObject([
          { payload: { resultingStatus: 'withdrawn', reason: 'step_cancelled' } },
        ]);
      });

      it('withdraws it when a revision takes the step out, which cannot be let finish', async () => {
        const goalRunId = await start([ask(), work('replace', { dependsOn: ['go'] })]);
        await advance(goalRunId);
        await call('pause_goal', { goalRunId });
        const revision = {
          goalRunId,
          basedOnRevision: 1,
          plan: { steps: [work('replace')] },
          reason: 'no need to ask',
        };
        expect(
          await refusal(
            call('revise_goal', { ...revision, removals: { go: { mode: 'let_finish' } } }),
          ),
        ).toMatchObject({ status: 409, message: expect.stringContaining('it is withdrawn') });
        expect(await request(goalRunId)).toMatchObject({ status: 'pending' });
        await call('revise_goal', revision);
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'superseded' });
        expect(await request(goalRunId)).toMatchObject({ status: 'withdrawn' });
        expect(await audits(goalRunId, 'step_approval.withdraw')).toMatchObject([
          { payload: { resultingStatus: 'withdrawn', reason: 'step_superseded' } },
        ]);
      });

      it('asks nobody when nobody may decide: the run pauses and no attempt is spent', async () => {
        const otherGate = randomUUID();
        // A gate's checkpoint is not its requester's, the workspace's only owner included.
        const goalRunId = await propose([ask({ approver: gate() })], {}, ownerId);
        await raw(
          `update plan_revisions
              set plan = jsonb_set(plan, '{steps,0,approver,gatekeeperId}', to_jsonb($3::text))
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId, otherGate],
        );
        // Confirmed while the gate was there: its check is `validatePlan`'s.
        await raw(
          `insert into objects (workspace_id, id, object_type, identity_key, properties)
           select workspace_id, $3, object_type, identity_key || jsonb_build_object('name', $4::text), properties
             from objects where workspace_id = $1 and id = $2`,
          [workspaceId, gatekeeperId, otherGate, `other-${otherGate.slice(0, 8)}`],
        );
        await call('confirm_goal', { goalRunId, revision: 1 }, ownerId);
        expect(await advance(goalRunId, ownerId)).toEqual(PAUSED);
        expect(await lastPause(goalRunId)).toContain('nobody may decide it now');
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'ready', attempt_count: 0 });
        expect(await requests(goalRunId)).toHaveLength(0);

        // A member's grant does not do: deciding takes the role an approval takes (I14); nor does a
        // service's: a person decides.
        await grantGate(await person('member'), otherGate);
        await grantGate(await person('operator', 'service'), otherGate);
        await call('resume_goal', { goalRunId }, ownerId);
        expect(await advance(goalRunId, ownerId)).toEqual(PAUSED);
        await grantGate(await person('operator'), otherGate);
        await call('resume_goal', { goalRunId }, ownerId);
        expect((await advance(goalRunId, ownerId)).status).toBe('running');
        expect(await request(goalRunId)).toMatchObject({
          status: 'pending',
          approver_kind: 'gate',
          gatekeeper_id: otherGate,
          requester_may_decide: false,
        });
      });

      it('uses no tokens: a spent budget does not stop the question, only the work after it (I-G6)', async () => {
        const goalRunId = await start([
          work('fetch'),
          ask({ dependsOn: ['fetch'] }),
          work('replace', { dependsOn: ['go'] }),
        ]);
        await advance(goalRunId);
        await raw(
          `update tasks set status = 'completed', completed_at = now(), tokens_used = 100000, tokens_counted = 100000
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        await setStep(goalRunId, 'fetch', DONE);
        expect(await advance(goalRunId)).toEqual({ status: 'running', pause_reason: null });
        expect(await request(goalRunId)).toMatchObject({ status: 'pending' });
        // Nor does the scan, or the patrol, find anything to stop while it waits.
        expect(await dueAfterScan(goalRunId)).toBe(false);

        await decide(goalRunId, requesterId, 'approved');
        expect(await advance(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'budget_exhausted',
        });
      });

      it('counts as an attempt of the step budget (I-G6)', async () => {
        const goalRunId = await start([ask(), work('replace', { dependsOn: ['go'] })], {
          maxSteps: 1,
        });
        await advance(goalRunId);
        const usage = await as(requesterId, (client) =>
          readGoalRunUsage(client, workspaceId, goalRunId),
        );
        expect(usage).toMatchObject({ steps: 1, tokens: 0 });
        await decide(goalRunId, requesterId, 'approved');
        expect(await advance(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'budget_exhausted',
        });
        expect(await lastPause(goalRunId)).toBe('steps: 1 of 1 attempts started');
      });

      it('asks no more questions than the step budget has attempts left (I-G6)', async () => {
        const goalRunId = await start([ask(), ask({ key: 'also' })], { maxSteps: 1 });
        expect(await advance(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'budget_exhausted',
        });
        expect(await lastPause(goalRunId)).toBe('steps: 1 of 1 attempts started');
        expect(await requests(goalRunId)).toHaveLength(1);
        const steps = [await stepRow(goalRunId), await stepRow(goalRunId, 'also')];
        expect(steps.map((step) => [step.status, step.attempt_count]).sort()).toEqual([
          ['ready', 0],
          ['waiting', 1],
        ]);
      });

      it('asks before it stops the work beside the question when the tokens are spent (I-G6)', async () => {
        const goalRunId = await start([
          work('fetch'),
          ask({ dependsOn: ['fetch'] }),
          work('beside', { dependsOn: ['fetch'] }),
        ]);
        await advance(goalRunId);
        await raw(
          `update tasks set status = 'completed', completed_at = now(), tokens_used = 100000, tokens_counted = 100000
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        await setStep(goalRunId, 'fetch', DONE);
        expect(await advance(goalRunId)).toEqual({
          status: 'paused',
          pause_reason: 'budget_exhausted',
        });
        expect(await lastPause(goalRunId)).toBe('tokens: 100000 of 100000');
        expect(await request(goalRunId)).toMatchObject({ status: 'pending' });
        expect(await stepRow(goalRunId, 'beside')).toMatchObject({ status: 'ready' });
        expect(await taskCount(goalRunId)).toBe(1);
      });
    });

    /** Whether the reconcile scan sets a run due that was to look again a day from now. */
    async function dueAfterScan(goalRunId: string): Promise<boolean | undefined> {
      await raw(
        `update goal_runs set next_tick_at = now() + interval '1 day' where workspace_id = $1 and id = $2`,
        [workspaceId, goalRunId],
      );
      await markReconcileDue(pool);
      const [row] = await raw<{ due: boolean }>(
        'select next_tick_at <= now() as due from goal_runs where workspace_id = $1 and id = $2',
        [workspaceId, goalRunId],
      );
      await raw('update goal_runs set next_tick_at = null where workspace_id = $1', [workspaceId]);
      return row?.due;
    }

    it.each(['running', 'paused'])(
      'the reconcile scan leaves a %s run that waits in time alone, and sets it due once the time is up',
      async (status) => {
        const goalRunId = await start([ask()]);
        await advance(goalRunId);
        if (status === 'paused') await call('pause_goal', { goalRunId });
        expect(await dueAfterScan(goalRunId)).toBe(false);
        await runOut(goalRunId);
        expect(await dueAfterScan(goalRunId)).toBe(true);
      },
    );

    it('the reconcile scan looks at the attempt that waits, not at one that ran out before it', async () => {
      const goalRunId = await start([ask()]);
      await advance(goalRunId);
      await runOut(goalRunId);
      await advance(goalRunId);
      await call('resume_goal', { goalRunId, retrySteps: ['go'] });
      await advance(goalRunId);
      expect((await requests(goalRunId)).map((row) => row.status)).toEqual(['expired', 'pending']);
      expect(await dueAfterScan(goalRunId)).toBe(false);
    });

    it('a request settled without its step moving is a broken row: the run pauses for a person, once', async () => {
      const goalRunId = await start([ask()]);
      await advance(goalRunId);
      await raw(
        `update step_approvals set status = 'withdrawn', settled_at = now()
          where workspace_id = $1 and goal_run_id = $2`,
        [workspaceId, goalRunId],
      );
      expect(await dueAfterScan(goalRunId)).toBe(true);
      expect(await advance(goalRunId)).toEqual(PAUSED);
      expect(await lastPause(goalRunId)).toBe(
        'step go: is waiting and its request is withdrawn (I-G15)',
      );
      expect(await dueAfterScan(goalRunId)).toBe(false);
    });

    it('the patrol finds nothing wrong with a goal that waits, was answered, and ran out of time', async () => {
      const waiting = await start([ask({ approver: gate() })]);
      await advance(waiting);
      const approved = await start([ask({ approver: gate() }), work('b', { dependsOn: ['go'] })]);
      await advance(approved);
      await decide(approved, approverId, 'approved');
      const expired = await start([ask()]);
      await advance(expired);
      await runOut(expired);
      await advance(expired);
      const ids = (
        await raw<{ id: string }>(
          `select id from step_runs where workspace_id = $1 and goal_run_id = any($2::uuid[])
           union all select id from step_approvals where workspace_id = $1 and goal_run_id = any($2::uuid[])
           union all select unnest($2::uuid[])`,
          [workspaceId, [waiting, approved, expired]],
        )
      ).map((row) => row.id);
      const ALL = 1_000_000;
      const client = await pool.connect();
      const mentioned: string[] = [];
      try {
        for (const result of [
          await checkIG1(client, ALL),
          await checkIG2(client, ALL),
          await checkIG5(client, ALL),
          await checkIG6(client, ALL, 0),
          await checkIG9(client, ALL),
          await checkIG10(client, ALL),
          await checkIG15(client, ALL),
        ]) {
          mentioned.push(
            ...result.sample
              .filter((line) => ids.some((id) => line.includes(id)))
              .map((line) => `${result.invariant} ${line}`),
          );
        }
      } finally {
        client.release();
      }
      expect(mentioned).toEqual([]);
    });

    it('get_goal reads the waiting step, and its kind', async () => {
      const goalRunId = await start([ask()]);
      await advance(goalRunId);
      const goal = await call<GoalDetailWire>('get_goal', { goalRunId });
      expect(goal.steps).toMatchObject([
        { stepKey: 'go', kind: 'approval', status: 'waiting', waitingReason: 'step_approval' },
      ]);
    });

    // -----------------------------------------------------------------------------------------

    describe('a plan is written with checkpoints in it', () => {
      const storedSteps = async (goalRunId: string, revision: number) => {
        const [row] = await raw<{ plan: GoalPlan }>(
          `select plan from plan_revisions
            where workspace_id = $1 and goal_run_id = $2 and revision = $3`,
          [workspaceId, goalRunId, revision],
        );
        return row?.plan.steps;
      };

      it('propose_goal takes one, and its goal asks it', async () => {
        const plan = { steps: [{ ...work('fetch'), kind: 'worker' }, ask({ approver: gate() })] };
        const { goalRunId } = await call<ProposeGoalResultWire>('propose_goal', {
          statement: 'renew it',
          budget: BUDGET,
          plan,
        });
        // No stored Worker step says its kind: the version before GO19 could not read it (§12).
        expect(await storedSteps(goalRunId, 1)).toEqual([work('fetch'), ask({ approver: gate() })]);
        await call('confirm_goal', { goalRunId, revision: 1 });
        await advance(goalRunId);
        expect(await request(goalRunId)).toMatchObject({
          status: 'pending',
          prompt: 'Replace the certificate now?',
          approver_kind: 'gate',
        });
      });

      it('revise_goal adds, changes and takes out one', async () => {
        const goalRunId = await start([work('fetch')]);
        await call('pause_goal', { goalRunId });
        const revise = (basedOnRevision: number, ...steps: object[]) =>
          call('revise_goal', { goalRunId, basedOnRevision, plan: { steps } });
        const last = ask({ dependsOn: ['fetch'] });
        await revise(1, work('fetch'), last);
        expect(await stepRow(goalRunId)).toMatchObject({ kind: 'approval', status: 'pending' });
        const changed = { ...last, prompt: 'Replace both now?', timeoutSeconds: 600 };
        await revise(2, work('fetch'), changed);
        expect(await storedSteps(goalRunId, 3)).toEqual([work('fetch'), changed]);
      });

      it('neither takes an operation step, or a question with a credential in it', async () => {
        const goalRunId = await start([work('fetch')]);
        await call('pause_goal', { goalRunId });
        const act = { key: 'act', kind: 'operation', operation: { gatekeeperId, name: 'svc.run' } };
        const leaks = ask({ prompt: 'Is api_key=abcdefghijklmnopqrstuvwxyz0123 right?' });
        for (const [step, code] of [
          [act, 'invalid_params'],
          [leaks, 'credentials_in_text'],
        ] as const) {
          const plan = { steps: [step] };
          for (const attempt of [
            call('propose_goal', { statement: 'renew it', budget: BUDGET, plan }),
            call('revise_goal', { goalRunId, basedOnRevision: 1, plan }),
          ]) {
            expect(await refusal(attempt), code).toMatchObject({ status: 400, code });
          }
        }
      });

      it('one put in the place of a step let finish asks only once that has finished', async () => {
        const goalRunId = await start([work('go')]);
        await advance(goalRunId);
        expect(await stepRow(goalRunId)).toMatchObject({ kind: 'worker', status: 'running' });
        await call('pause_goal', { goalRunId });
        await call('revise_goal', {
          goalRunId,
          basedOnRevision: 1,
          plan: { steps: [ask()] },
          removals: { go: { mode: 'let_finish' } },
        });
        await call('resume_goal', { goalRunId });
        expect(await advance(goalRunId)).toMatchObject({ status: 'running' });
        expect(await stepRow(goalRunId)).toMatchObject({ kind: 'approval', status: 'ready' });
        expect(await requests(goalRunId)).toEqual([]);

        await raw(
          `update tasks set status = 'cancelled' where workspace_id = $1 and step_run_id in
             (select id from step_runs where goal_run_id = $2)`,
          [workspaceId, goalRunId],
        );
        await advance(goalRunId);
        expect(await stepRow(goalRunId)).toMatchObject({ kind: 'approval', status: 'waiting' });
        expect(await request(goalRunId)).toMatchObject({ status: 'pending' });
      });

      it('only the question in its place is held: one beside it is asked, and a Worker step starts', async () => {
        const goalRunId = await start([work('go')]);
        await raw('update goal_runs set budget_max_tokens = 10000000 where id = $1', [goalRunId]);
        await advance(goalRunId);
        await call('pause_goal', { goalRunId });
        await call('revise_goal', {
          goalRunId,
          basedOnRevision: 1,
          plan: { steps: [ask(), ask({ key: 'beside' }), work('fetch')] },
          removals: { go: { mode: 'let_finish' } },
        });
        await call('resume_goal', { goalRunId });
        await advance(goalRunId);
        expect(await stepRow(goalRunId)).toMatchObject({ kind: 'approval', status: 'ready' });
        expect(await stepRow(goalRunId, 'beside')).toMatchObject({ status: 'waiting' });
        expect(await stepRow(goalRunId, 'fetch')).toMatchObject({ status: 'running' });
        expect(await requests(goalRunId)).toHaveLength(1);
      });

      it('a goal cannot ask the approvers of a gate that is not there', async () => {
        const missing = randomUUID();
        await expect(
          propose([ask({ approver: { kind: 'gate', gatekeeperId: missing } })]),
        ).rejects.toMatchObject({
          problems: [`step "go": approver: Gatekeeper ${missing} is not enabled in this workspace`],
        });
      });

      it('a gate the console lists may be named, whether or not it can be reached', async () => {
        const [listed] = await raw<{ id: string }>(
          `insert into objects (workspace_id, object_type, properties)
           values ($1, 'Gatekeeper', '{"name":"listed"}') returning id`,
          [workspaceId],
        );
        const { items } = (await call('list_gatekeepers', {})) as { items: { id: string }[] };
        expect(items.map((gate) => gate.id)).toContain(listed?.id);
        await expect(
          propose([ask({ approver: { kind: 'gate', gatekeeperId: listed?.id } })]),
        ).resolves.toBeDefined();
      });
    });

    // -----------------------------------------------------------------------------------------

    describe('the database holds it whoever writes (I-G10, I-G15)', () => {
      const waiting = async (approver: object = { kind: 'requester' }) => {
        const goalRunId = await start([ask({ approver }), work('replace', { dependsOn: ['go'] })]);
        await advance(goalRunId);
        return { goalRunId, approval: await request(goalRunId) };
      };

      it('step_approval_transition_allowed is the shared transition table, every pair', async () => {
        const { rows } = await admin((client) =>
          client.query<{ f: string; t: string; allowed: boolean }>(
            `select f, t, step_approval_transition_allowed(f, t) as allowed
               from unnest($1::text[]) f cross join unnest($1::text[]) t`,
            [[...STEP_APPROVAL_STATUS_VALUES]],
          ),
        );
        expect(rows).toHaveLength(25);
        for (const { f, t, allowed } of rows) {
          expect(allowed, `${f} -> ${t}`).toBe(
            STEP_APPROVAL_EDGES.some((edge) => edge.from === f && edge.to === t),
          );
        }
      });

      it('a step is of the kind its plan entry says, whatever the insert says, for good', async () => {
        const goalRunId = await start([ask()]);
        const step = await stepRow(goalRunId);
        await expect(
          as(requesterId, (client) =>
            client.query(
              `update step_runs set kind = 'worker' where workspace_id = $1 and id = $2`,
              [workspaceId, step.id],
            ),
          ),
        ).rejects.toThrow(/identity never changes \(kind\)/);
        await raw('delete from step_runs where workspace_id = $1 and id = $2', [
          workspaceId,
          step.id,
        ]);
        const { rows } = await as(requesterId, (client) =>
          client.query<{ kind: string }>(
            `insert into step_runs (workspace_id, goal_run_id, step_key, introduced_in_revision, kind)
             values ($1, $2, 'go', 1, 'worker') returning kind`,
            [workspaceId, goalRunId],
          ),
        );
        expect(rows).toEqual([{ kind: 'approval' }]);
      });

      it('no Task names an approval step (I-G10)', async () => {
        const goalRunId = await start([work('fetch'), ask({ dependsOn: ['fetch'] })]);
        await advance(goalRunId);
        const step = await stepRow(goalRunId);
        await expect(
          admin((client) =>
            client.query(
              `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
                 worker_definition_version, goal_run_id, step_run_id, plan_revision, step_attempt)
               values ($1, 'queued', $2, $3, $4, $5, $6, 1, 1)`,
              [workspaceId, requesterId, worker.definitionId, worker.version, goalRunId, step.id],
            ),
          ),
        ).rejects.toThrow(
          /only a Worker's step of a goal has Tasks, and this one is approval \(I-G10\)/,
        );
      });

      it('a request is made only for the attempt an approval step has just started, as its plan says', async () => {
        const goalRunId = await start([ask({ approver: gate() }), work('fetch')]);
        const insert = (
          step: string,
          overrides: {
            prompt?: string;
            approver?: string;
            may?: boolean;
            requester?: string;
            status?: string;
          } = {},
        ) =>
          as(requesterId, async (client) => {
            // Its own start, in this transaction only.
            await client.query(
              `update step_runs set status = 'running', attempt_count = 1, updated_at = now()
                where workspace_id = $1 and goal_run_id = $2 and step_key = 'go' and status = 'ready'`,
              [workspaceId, goalRunId],
            );
            await client.query(
              `insert into step_approvals (workspace_id, goal_run_id, step_run_id, step_attempt, prompt,
                 approver_kind, gatekeeper_id, requester_may_decide, requester_id, expires_at, status, settled_at)
               select $1, $2, s.id, 1, $4, $5, case when $5 = 'gate' then $6::uuid end, $7, $8,
                      now() + interval '1 hour', $9, case when $9 <> 'pending' then now() end
                 from step_runs s where s.workspace_id = $1 and s.goal_run_id = $2 and s.step_key = $3`,
              [
                workspaceId,
                goalRunId,
                step,
                overrides.prompt ?? 'Replace the certificate now?',
                overrides.approver ?? 'gate',
                gatekeeperId,
                overrides.may ?? false,
                overrides.requester ?? requesterId,
                overrides.status ?? 'pending',
              ],
            );
            throw new Error('inserted');
          });
        await expect(insert('go')).rejects.toThrow(/just started \(step pending/);
        await setStep(goalRunId, 'go', `status = 'ready'`);
        await expect(insert('go')).rejects.toThrow('inserted');
        await expect(insert('fetch')).rejects.toThrow(/not a worker step/);
        await expect(insert('go', { prompt: 'Something else?' })).rejects.toThrow(/I-G15/);
        await expect(insert('go', { approver: 'requester', may: true })).rejects.toThrow(/I-G15/);
        await expect(insert('go', { may: true })).rejects.toThrow(/I-G15/);
        await expect(insert('go', { requester: approverId })).rejects.toThrow(
          /goal run's requester/,
        );
        await expect(insert('go', { status: 'withdrawn' })).rejects.toThrow(/is made pending/);
      });

      it('an approval step waits, succeeds and fails only with its request', async () => {
        const goalRunId = await start([ask()]);
        await setStep(goalRunId, 'go', `status = 'ready'`);
        const step = await stepRow(goalRunId);
        const move = (set: string) =>
          as(requesterId, (client) =>
            client.query(
              `update step_runs set ${set}, updated_at = now() where workspace_id = $1 and id = $2`,
              [workspaceId, step.id],
            ),
          );
        await move(`status = 'running', attempt_count = 1`);
        await expect(move(`status = 'waiting', waiting_reason = 'step_approval'`)).rejects.toThrow(
          /waits on a pending request of its attempt, not on none/,
        );
        await expect(move(`status = 'waiting', waiting_reason = 'approval'`)).rejects.toThrow(
          /pending request|step_runs_waiting_reason_values/,
        );
        await expect(move(`status = 'succeeded', ended_at = now()`)).rejects.toThrow(
          /succeeds only once a person approved/,
        );
        await expect(move(`status = 'failed', failure_category = 'not_approved'`)).rejects.toThrow(
          /fails only on a rejected or expired request/,
        );

        const asked = await waiting();
        const wait = (set: string) =>
          as(requesterId, (client) =>
            client.query(
              `update step_runs set ${set}, updated_at = now() where workspace_id = $1 and id = $2`,
              [workspaceId, asked.approval.step_run_id],
            ),
          );
        await expect(
          wait(`status = 'succeeded', waiting_reason = null, ended_at = now()`),
        ).rejects.toThrow(/succeeds only once a person approved, from waiting, not pending/);
        await expect(
          wait(`status = 'failed', waiting_reason = null, failure_category = 'not_approved'`),
        ).rejects.toThrow(/fails only on a rejected or expired request, from waiting, not pending/);
        await expect(wait(`status = 'running', waiting_reason = null`)).rejects.toThrow(
          /does not go back to running/,
        );
      });

      it('no other step waits on a person’s decision, or fails for want of one', async () => {
        const goalRunId = await start([work('fetch')]);
        await setStep(goalRunId, 'fetch', `status = 'running', attempt_count = 1`);
        for (const set of [
          `status = 'waiting', waiting_reason = 'step_approval'`,
          `status = 'failed', failure_category = 'not_approved'`,
        ]) {
          await expect(
            as(requesterId, (client) =>
              client.query(
                `update step_runs set ${set} where workspace_id = $1 and goal_run_id = $2`,
                [workspaceId, goalRunId],
              ),
            ),
          ).rejects.toThrow(/step_runs_(waiting_reason|failure_category)_values/);
        }
      });

      it('a request is decided only by a person who may, on their own Decision of it', async () => {
        const { goalRunId, approval } = await waiting(gate());
        const attempt = (by: string, decision: (client: PoolClient) => Promise<string>, as_ = by) =>
          as(as_, async (client) => {
            await settle(client, approval, by, 'approved', await decision(client));
            throw new Error('decided');
          });
        const own =
          (by: string, overrides = {}) =>
          (client: PoolClient) =>
            decisionOf(client, approval, by, 'approved', goalRunId, overrides);

        await expect(attempt(approverId, own(approverId))).rejects.toThrow('decided');
        await expect(attempt(ownerId, own(ownerId))).rejects.toThrow('decided');
        // The requester, whose plan does not say they may.
        await expect(attempt(requesterId, own(requesterId))).rejects.toThrow(
          /not its requester's to decide/,
        );
        // On another's Decision; on one that does not name the goal; on one of another request; on a no.
        const byOwner = await as(ownerId, own(ownerId));
        await expect(attempt(approverId, async () => byOwner)).rejects.toThrow(/own Decision/);
        await expect(attempt(approverId, own(approverId, { kind: 'test.other' }))).rejects.toThrow(
          /naming its goal run/,
        );
        await expect(
          attempt(approverId, own(approverId, { stepApprovalId: randomUUID() })),
        ).rejects.toThrow(/own Decision/);
        await expect(
          attempt(approverId, (client) =>
            decisionOf(client, approval, approverId, 'rejected', goalRunId),
          ),
        ).rejects.toThrow(/approved rests on/);
        // Not a person; not active.
        const service = await person('operator', 'service');
        await grantGate(service);
        await expect(attempt(service, own(service))).rejects.toThrow(/an active person/);
        const gone = await person('operator');
        await grantGate(gone);
        const decided = await as(gone, own(gone));
        await raw('update principals set disabled_at = now() where workspace_id = $1 and id = $2', [
          workspaceId,
          gone,
        ]);
        await expect(attempt(gone, async () => decided)).rejects.toThrow(/an active person/);
      });

      it('one asked of the requester is theirs alone, an owner included', async () => {
        const { goalRunId, approval } = await waiting();
        await expect(
          as(ownerId, async (client) =>
            settle(
              client,
              approval,
              ownerId,
              'approved',
              await decisionOf(client, approval, ownerId, 'approved', goalRunId),
            ),
          ),
        ).rejects.toThrow(/its requester's alone/);
      });

      it('is not decided once its step waits on it no more', async () => {
        const { goalRunId, approval } = await waiting();
        await raw(
          `update step_runs set status = 'running', waiting_reason = null where workspace_id = $1 and id = $2`,
          [workspaceId, approval.step_run_id],
        );
        await expect(decide(goalRunId, requesterId, 'approved')).rejects.toThrow(
          /decided while its step waits on it, not running/,
        );
      });

      it('a gate’s may be the requester’s when the plan says so', async () => {
        const { goalRunId } = await waiting(gate({ requesterMayDecide: true }));
        await decide(goalRunId, requesterId, 'approved');
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'succeeded' });
      });

      it('it expires when its time is up and not before, and is not decided after', async () => {
        const { goalRunId, approval } = await waiting();
        const expire = () =>
          as(requesterId, (client) =>
            client.query(
              `update step_approvals set status = 'expired', settled_at = now() where workspace_id = $1 and id = $2`,
              [workspaceId, approval.id],
            ),
          );
        await expect(expire()).rejects.toThrow(/expires at .*, not before/);
        await runOut(goalRunId);
        await expect(decide(goalRunId, requesterId, 'approved')).rejects.toThrow(
          /past its time is not decided/,
        );
        await expire();
        // Final, and what it asked never changes.
        await expect(decide(goalRunId, requesterId, 'approved')).rejects.toThrow(
          /a settled request is final, and this one is expired/,
        );
        await expect(
          admin((client) =>
            client.query('delete from step_approvals where workspace_id = $1 and id = $2', [
              workspaceId,
              approval.id,
            ]),
          ),
        ).rejects.toThrow(/never deleted/);
      });

      it('what a pending request asks never changes', async () => {
        const { approval } = await waiting();
        for (const set of [
          `prompt = 'Something else?'`,
          `expires_at = expires_at + interval '1 day'`,
          `requester_id = '${approverId}'`,
        ]) {
          await expect(
            as(requesterId, (client) =>
              client.query(`update step_approvals set ${set} where workspace_id = $1 and id = $2`, [
                workspaceId,
                approval.id,
              ]),
            ),
          ).rejects.toThrow(/what a request asks never changes/);
        }
      });

      it('a step ended by a release that does not know the table withdraws its request', async () => {
        const { approval } = await waiting();
        await as(requesterId, (client) =>
          client.query(
            `update step_runs set status = 'cancelled', waiting_reason = null, ended_at = now(), updated_at = now()
              where workspace_id = $1 and id = $2`,
            [workspaceId, approval.step_run_id],
          ),
        );
        const [after] = await raw<ApprovalRow>('select * from step_approvals where id = $1', [
          approval.id,
        ]);
        expect(after).toMatchObject({ status: 'withdrawn', decided_by: null });
        expect(after?.settled_at).not.toBeNull();
      });

      it('is read by its requester, an owner, the gate’s grant holders and whoever decided it; no one else', async () => {
        const { goalRunId, approval } = await waiting(gate());
        const sees = async (principalId: string, id = approval.id) =>
          (
            await as(principalId, (client) =>
              client.query('select 1 from step_approvals where id = $1', [id]),
            )
          ).rowCount === 1;
        const someone = await person('member');
        const elsewhere = await person('operator');
        await grantGate(elsewhere, randomUUID());
        expect(await sees(requesterId)).toBe(true);
        expect(await sees(ownerId)).toBe(true);
        expect(await sees(approverId)).toBe(true);
        expect(await sees(someone)).toBe(false);
        expect(await sees(elsewhere)).toBe(false);

        // A grant on every gate does; one on a single kind of action, revoked or run out does not.
        const every = await person('operator');
        await grantGate(every, null);
        expect(await sees(every)).toBe(true);
        for (const change of [
          `resource_type = 'cert.replace'`,
          `status = 'revoked', revoked_at = now()`,
          `expires_at = now() - interval '1 minute'`,
        ]) {
          const holder = await person('operator');
          await grantGate(holder);
          expect(await sees(holder)).toBe(true);
          await raw(
            `update capability_grants set ${change} where workspace_id = $1 and principal_id = $2`,
            [workspaceId, holder],
          );
          expect(await sees(holder), change).toBe(false);
        }
        const former = await person('owner');
        expect(await sees(former)).toBe(true);
        await raw('update principals set disabled_at = now() where workspace_id = $1 and id = $2', [
          workspaceId,
          former,
        ]);
        expect(await sees(former)).toBe(false);

        // What is asked of the requester is no approver's to read.
        const own = (await waiting()).approval.id;
        expect(await sees(requesterId, own)).toBe(true);
        expect(await sees(approverId, own)).toBe(false);

        // Whoever decided it goes on seeing it once their grant is gone.
        const once = await person('operator');
        await grantGate(once);
        await decide(goalRunId, once, 'approved');
        await raw(
          `update capability_grants set status = 'revoked', revoked_at = now()
            where workspace_id = $1 and principal_id = $2`,
          [workspaceId, once],
        );
        expect(await sees(once)).toBe(true);
      });
    });
  },
);
