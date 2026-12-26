import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CapabilityScope,
  GOAL_LIST_MAX_LIMIT,
  GoalDetailWireSchema,
  type GoalPlan,
  GoalRunWireSchema,
  PlanRevisionWireSchema,
  type Role,
  TaskWireSchema,
  UnresolvedGoalActionWireSchema,
  isWorkerPlanStep,
  listEnvelope,
} from '@nexttime/shared';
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
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
import { EvaluationProbeHoldError } from '../eval-seal/index.js';
import { advanceGoalRun } from '../goal/advance.js';
import { cancelGoalRun } from '../goal/control.js';
import {
  GoalRevisionNotFoundError,
  GoalRunNotFoundError,
  confirmGoalRun,
  createGoalRun,
} from '../goal/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { ForbiddenError } from './authorize.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

const workerSteps = (plan: GoalPlan) => plan.steps.filter(isWorkerPlanStep);

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for S11 GO5a: the `goal` reads
 * — `get_goal`, `list_goals`, `get_goal_revision`, `list_goal_unresolved_actions` — dispatched
 * through the capability gateway on both channels: who may read a run (the owner and the
 * requester; anyone else gets "not found", like an unknown id), what each result holds (parsed
 * against its wire schema here too, not only under KERNEL_VALIDATE_RESULTS), a step input's
 * suspected credentials redacted for every reader while the stored plan keeps them, and the list's
 * filters and keyset pages.
 *
 * Every run this file confirms is left with no `next_tick_at`, so no advancer of another file
 * claims it; the one advance a test needs is driven by hand, with an in-memory supervisor.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 2, maxWallClockSeconds: 3600 };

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

function handleCaller(workspaceId: string, obo: string, scope: CapabilityScope): ResolvedCaller {
  const now = Math.floor(Date.now() / 1000);
  return {
    channel: 'handle',
    claims: {
      ws: workspaceId,
      sid: randomUUID(),
      obo,
      scope,
      jti: randomUUID(),
      iat: now,
      exp: now + 600,
    },
  };
}

/** Every spawn starts `running`; nothing here ends one. */
class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly statuses = new Map<string, TaskSupervisorStatus>();

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    const containerId = `container-${input.workerRunId}`;
    this.statuses.set(input.workerRunId, {
      workerRunId: input.workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId,
      ip: '198.51.100.21',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.21' };
  }

  async terminate(workerRunId: string): Promise<boolean> {
    return this.statuses.delete(workerRunId);
  }

  async status(workerRunId: string): Promise<TaskSupervisorStatus | undefined> {
    return this.statuses.get(workerRunId);
  }
}

describe.runIf(DATABASE_URL !== undefined)(
  'goal reads — S11 GO5a (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let requesterId: string;
    let otherMemberId: string;
    let auditorId: string;
    let worker: { definitionId: string; version: number };
    const supervisor = new FakeTaskSupervisorClient();

    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });

    /** A write with the guards off — fixtures the write paths of this wave do not reach. */
    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        return (await client.query(sql, [...params])).rows as T[];
      });

    const as = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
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
      return id;
    }

    function planOf(keys: readonly string[]) {
      return {
        steps: keys.map((key, index) => ({
          key,
          worker,
          // A synthetic value under a field the credential review counts — never a real one.
          input: { step: key, password: `synthetic-${key}` },
          ...(index > 0 ? { dependsOn: [keys[index - 1]] } : {}),
        })),
      };
    }

    /** A run proposed, then its plan stored the way a run written before GO5c's check at write
     *  could hold it (a password in each step's input): what every read must mask. */
    async function proposeGoal(by: string, keys: readonly string[] = ['a', 'b']) {
      const plan = planOf(keys);
      const created = await as(by, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId: by,
          proposedBy: by,
          statement: `goal of ${by.slice(0, 8)}`,
          plan: {
            ...plan,
            steps: plan.steps.map(({ input: _input, ...step }) => ({
              ...step,
              input: { step: step.key },
            })),
          },
          budget: BUDGET,
        }),
      );
      await raw(
        'update plan_revisions set plan = $3 where workspace_id = $1 and goal_run_id = $2',
        [workspaceId, created.goalRunId, JSON.stringify(plan)],
      );
      return created.goalRunId;
    }

    /** Confirmed, then left with no tick: only this file moves it. */
    async function startGoal(by: string, keys?: readonly string[]) {
      const goalRunId = await proposeGoal(by, keys);
      await as(by, (client) =>
        confirmGoalRun(client, workspaceId, { goalRunId, revision: 1, confirmedBy: by }),
      );
      await parkGoal(goalRunId);
      return goalRunId;
    }

    const parkGoal = (goalRunId: string) =>
      raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);

    async function advanceOnce(goalRunId: string, by: string) {
      await advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId: by },
      );
      await parkGoal(goalRunId);
    }

    const human = (principalId: string, role: Role) => humanCaller(workspaceId, principalId, role);
    const call = (caller: ResolvedCaller, name: string, params: Record<string, unknown>) =>
      dispatchCapability({ pool }, caller, name, params);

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
            'go5a-goal-reads',
          ]);
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
      requesterId = await newPrincipal('member');
      otherMemberId = await newPrincipal('member');
      auditorId = await newPrincipal('auditor');
      const proposed = await as(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'You do one step of a goal.' },
        }),
      );
      await as(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      worker = { definitionId: proposed.id, version: proposed.version };
    });

    afterAll(async () => {
      // Leave nothing for another file's kernel to advance.
      await raw(
        `update goal_runs set status = 'cancelled', pause_reason = null, paused_by = null,
                paused_by_authority = null, ended_at = now(), next_tick_at = null
          where workspace_id = $1 and status not in ('completed', 'cancelled', 'failed')`,
        [workspaceId],
      );
      await pool.end();
    });

    describe('get_goal', () => {
      it('a proposed run: revision 1 with its plan typed, its step inputs redacted, its hint', async () => {
        const goalRunId = await proposeGoal(requesterId);
        const result = GoalDetailWireSchema.parse(
          await call(human(requesterId, 'member'), 'get_goal', { goalRunId }),
        );
        expect(result).toMatchObject({
          id: goalRunId,
          status: 'proposed',
          onBehalfOf: requesterId,
          currentRevision: null,
          confirmedAt: null,
          budget: BUDGET,
          usage: { tokens: 0, steps: 0, revisions: 0, plannerTokens: 0, plannerRounds: 0 },
          steps: [],
          acceptance: { rounds: [], steps: [], absenceBaselines: [], overriddenChecks: [] },
          leftovers: null,
        });
        expect(Object.values(result.stepCounts).every((count) => count === 0)).toBe(true);
        expect(result.planRevision).toMatchObject({
          revision: 1,
          status: 'proposed',
          proposedBy: requesterId,
          basedOnRevision: null,
          removals: {},
          hints: [{ code: 'requester_confirm_only' }],
        });
        expect(workerSteps(result.planRevision.plan).map((step) => step.input)).toEqual([
          { step: 'a', password: '[redacted]' },
          { step: 'b', password: '[redacted]' },
        ]);
        expect(result.revisions).toHaveLength(1);
        expect(result.revisions[0]).not.toHaveProperty('plan');

        // The Worker still runs on what was written: only readers get the redacted copy.
        const [stored] = await raw<{ plan: { steps: { input: unknown }[] } }>(
          'select plan from plan_revisions where workspace_id = $1 and goal_run_id = $2',
          [workspaceId, goalRunId],
        );
        expect(stored?.plan.steps[0]?.input).toEqual({ step: 'a', password: 'synthetic-a' });
      });

      it('every parameter a plan carries is read redacted: reconcile and observation params, and the check rows a round copies', async () => {
        const goalRunId = await startGoal(requesterId, ['a']);
        const gatekeeperId = randomUUID();
        // Synthetic values under fields the credential review counts — never real ones.
        const observation = (secret: string) => ({
          gatekeeperId,
          operation: 'fixture.status',
          params: { name: 'web', token: secret },
          expect: { path: 'state', op: 'eq', value: 'running' },
        });
        const [stepA] = planOf(['a']).steps;
        const plan = {
          steps: [
            {
              ...stepA,
              reconcile: [
                {
                  action: {
                    gatekeeperId,
                    operation: 'fixture.act',
                    params: { name: 'web', password: 'synthetic-action' },
                  },
                  check: observation('synthetic-reconcile'),
                },
              ],
              acceptance: [
                { kind: 'observe_predicate', key: 'step-up', check: observation('synthetic-step') },
              ],
            },
          ],
          acceptance: [
            { kind: 'observe_predicate', key: 'up', check: observation('synthetic-goal') },
            { kind: 'requester_confirm', key: 'ok', prompt: 'Is the web service up?' },
          ],
        };
        // The references are not this test's (validation is `plan.test.ts`'s): stored as is.
        await raw(
          'update plan_revisions set plan = $3 where workspace_id = $1 and goal_run_id = $2',
          [workspaceId, goalRunId, JSON.stringify(plan)],
        );

        const read = PlanRevisionWireSchema.parse(
          await call(human(requesterId, 'member'), 'get_goal_revision', {
            goalRunId,
            revision: 1,
          }),
        );
        const [step] = workerSteps(read.plan);
        expect(step?.input).toEqual({ step: 'a', password: '[redacted]' });
        expect(step?.reconcile?.[0]?.action.params).toEqual({
          name: 'web',
          password: '[redacted]',
        });
        expect(step?.reconcile?.[0]?.check.params).toEqual({ name: 'web', token: '[redacted]' });
        expect(step?.acceptance?.[0]).toMatchObject({
          key: 'step-up',
          check: { params: { name: 'web', token: '[redacted]' } },
        });
        expect(read.plan.acceptance).toEqual([
          {
            ...plan.acceptance[0],
            check: { ...observation(''), params: { name: 'web', token: '[redacted]' } },
          },
          plan.acceptance[1],
        ]);
        expect(JSON.stringify(read.plan)).not.toMatch(/synthetic-/);

        // A verification round copies the plan's checks as written: the goal's and a step's rows.
        const [stepRun] = await raw<{ id: string }>(
          `select id from step_runs where workspace_id = $1 and goal_run_id = $2 and step_key = 'a'`,
          [workspaceId, goalRunId],
        );
        await raw(
          `insert into goal_acceptance_checks (workspace_id, goal_run_id, round, check_key,
             plan_revision, kind, observation_check)
           values ($1, $2, 1, 'up', 1, 'observe_predicate', $3::jsonb)`,
          [workspaceId, goalRunId, JSON.stringify(observation('synthetic-goal-row'))],
        );
        await raw(
          `insert into step_acceptance_checks (workspace_id, goal_run_id, step_run_id, step_attempt,
             round, check_key, plan_revision, kind, observation_check)
           values ($1, $2, $3, 1, 1, 'step-up', 1, 'observe_predicate', $4::jsonb)`,
          [workspaceId, goalRunId, stepRun?.id, JSON.stringify(observation('synthetic-step-row'))],
        );
        const detail = GoalDetailWireSchema.parse(
          await call(human(requesterId, 'member'), 'get_goal', { goalRunId }),
        );
        expect(detail.acceptance.rounds[0]?.checks[0]?.check?.params).toEqual({
          name: 'web',
          token: '[redacted]',
        });
        expect(detail.acceptance.steps[0]?.rounds[0]?.checks[0]?.check?.params).toEqual({
          name: 'web',
          token: '[redacted]',
        });
        expect(JSON.stringify(detail)).not.toMatch(/synthetic-/);
      });

      it('legacy 420: the statement, a revision reason and the plan’s text read masked on every goal read', async () => {
        const goalRunId = await proposeGoal(requesterId, ['a']);
        // Synthetic, Handle-shaped: never a real credential. Value patterns, not secret-named fields.
        const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
        const [stepA] = planOf(['a']).steps;
        const plan = {
          steps: [
            { ...stepA, input: { step: 'a', command: `PGPASSWORD=${FAKE} psql -c 'select 1'` } },
          ],
          acceptance: [
            { kind: 'requester_confirm', key: 'ok', prompt: `Does TOKEN=${FAKE} still work?` },
          ],
        };
        // Written before any check at write could refuse them: stored as is.
        await raw('update goal_runs set statement = $3 where workspace_id = $1 and id = $2', [
          workspaceId,
          goalRunId,
          `rotate the key, the old one is API_KEY=${FAKE}`,
        ]);
        await raw(
          `update plan_revisions set plan = $3, reason = $4
            where workspace_id = $1 and goal_run_id = $2`,
          [
            workspaceId,
            goalRunId,
            JSON.stringify(plan),
            `retry with Authorization: Bearer ${FAKE}`,
          ],
        );

        const reader = human(requesterId, 'member');
        const detail = GoalDetailWireSchema.parse(await call(reader, 'get_goal', { goalRunId }));
        expect(detail.statement).toBe('rotate the key, the old one is API_KEY=[redacted]');
        expect(detail.planRevision.reason).toBe('retry with Authorization: [redacted]');
        expect(detail.revisions[0]?.reason).toBe('retry with Authorization: [redacted]');
        // A bare value at the head of its line with more text after it: the tail check (stage
        // 1b, legacy 962) hides the rest of the line too.
        expect(workerSteps(detail.planRevision.plan)[0]?.input).toEqual({
          step: 'a',
          command: 'PGPASSWORD=[redacted]',
        });
        expect(detail.planRevision.plan.acceptance).toEqual([
          { kind: 'requester_confirm', key: 'ok', prompt: 'Does TOKEN=[redacted] still work?' },
        ]);
        expect(JSON.stringify(detail)).not.toContain(FAKE);

        const revision = PlanRevisionWireSchema.parse(
          await call(reader, 'get_goal_revision', { goalRunId, revision: 1 }),
        );
        expect(revision.reason).toBe('retry with Authorization: [redacted]');
        expect(JSON.stringify(revision)).not.toContain(FAKE);

        const listed = listEnvelope(GoalRunWireSchema)
          .parse(await call(reader, 'list_goals', {}))
          .items.find((item) => item.id === goalRunId);
        expect(listed?.statement).toBe('rotate the key, the old one is API_KEY=[redacted]');

        // The run keeps what was written: the Worker gets its input, the requester the question.
        const [stored] = await raw<{ statement: string }>(
          'select statement from goal_runs where workspace_id = $1 and id = $2',
          [workspaceId, goalRunId],
        );
        expect(stored?.statement).toContain(FAKE);
      });

      it('a running run: StepRuns with their attempts and actions, counts and usage', async () => {
        const goalRunId = await startGoal(requesterId);
        await advanceOnce(goalRunId, requesterId);
        const [first] = await raw<{ id: string }>(
          `select id from step_runs where workspace_id = $1 and goal_run_id = $2 and step_key = 'a'`,
          [workspaceId, goalRunId],
        );
        const stepRunId = first?.id;
        if (!stepRunId) throw new Error('step a has no StepRun');
        // A request the step raised — inserted as a fixture (the gate side is not this test's).
        const [action] = await raw<{ id: string }>(
          `insert into action_requests (workspace_id, gatekeeper_id, action_kind, blast_radius,
                                        on_behalf_of, actor_runtime, step_run_id)
           values ($1, $2, 'fixture.act', 'low', $3, 'worker', $4)
           returning id`,
          [workspaceId, randomUUID(), requesterId, stepRunId],
        );
        // Legacy 513: two the gate refused — one for a credential the requester never connected,
        // one with a reason that starts with no code — and their audited reasons.
        const refused = async (reason: string) => {
          const [row] = await raw<{ id: string }>(
            `insert into action_requests (workspace_id, gatekeeper_id, action_kind, blast_radius,
                                          on_behalf_of, actor_runtime, step_run_id, status,
                                          policy_decision, failure_kind, failed_at)
             values ($1, $2, 'fixture.act', 'low', $3, 'worker', $4, 'failed', 'allow', 'refused',
                     now())
             returning id`,
            [workspaceId, randomUUID(), requesterId, stepRunId],
          );
          if (!row) throw new Error('no fixture row');
          await raw(
            `insert into audit_records (workspace_id, actor_principal_id, action, resource_type,
                                        resource_id, payload)
             values ($1, $2, 'action_request.fail', 'action_request', $3,
                     jsonb_build_object('reason', $4::text))`,
            [workspaceId, requesterId, row.id, reason],
          );
          return row.id;
        };
        const noCredential = await refused(
          `credential_unavailable: no connected account for ${requesterId}`,
        );
        const noCode = await refused('the gate said no');

        const result = GoalDetailWireSchema.parse(
          await call(human(ownerId, 'owner'), 'get_goal', { goalRunId }),
        );
        expect(result).toMatchObject({ status: 'running', currentRevision: 1 });
        expect(result.confirmedAt).not.toBeNull();
        expect(result.usage).toMatchObject({ steps: 1, revisions: 0 });
        expect(result.stepCounts).toMatchObject({ running: 1, pending: 1 });
        expect(result.planRevision).toMatchObject({ revision: 1, status: 'accepted' });
        // Plan order: both steps were created by the confirmation, `a` comes first in the plan.
        expect(result.steps.map((step) => step.stepKey)).toEqual(['a', 'b']);
        const [stepA, stepB] = result.steps;
        expect(stepA).toMatchObject({
          id: stepRunId,
          stepKey: 'a',
          status: 'running',
          attemptCount: 1,
          introducedInRevision: 1,
          supersededInRevision: null,
          actions: [
            {
              actionRequestId: action?.id,
              status: 'proposed',
              failureKind: null,
              failureCode: null,
              reconciliation: null,
            },
            {
              actionRequestId: noCredential,
              status: 'failed',
              failureKind: 'refused',
              // The code, never the reason's text (which names the requester here).
              failureCode: 'credential_unavailable',
              reconciliation: null,
            },
            { actionRequestId: noCode, failureKind: 'refused', failureCode: null },
          ],
        });
        expect(JSON.stringify(stepA?.actions)).not.toContain('no connected account');
        expect(stepA?.attempts).toHaveLength(1);
        expect(stepA?.attempts[0]).toMatchObject({ attempt: 1 });
        expect(stepB).toMatchObject({ stepKey: 'b', status: 'pending', attempts: [], actions: [] });

        // What a cancel waits for: the attempt's Task is still live.
        await as(requesterId, (client) =>
          cancelGoalRun(client, workspaceId, {
            goalRunId,
            actor: { principalId: requesterId, role: 'member' },
          }),
        );
        await parkGoal(goalRunId);
        const cancelling = GoalDetailWireSchema.parse(
          await call(human(requesterId, 'member'), 'get_goal', { goalRunId }),
        );
        expect(cancelling.status).toBe('cancelling');
        expect(cancelling.leftovers?.liveTaskIds).toEqual([stepA?.attempts[0]?.taskId]);
      });

      it('anyone but the owner and the requester gets not found, as for an unknown id — on both channels', async () => {
        const goalRunId = await proposeGoal(requesterId);
        for (const caller of [human(otherMemberId, 'member'), human(auditorId, 'auditor')]) {
          await expect(call(caller, 'get_goal', { goalRunId })).rejects.toBeInstanceOf(
            GoalRunNotFoundError,
          );
        }
        await expect(
          call(human(requesterId, 'member'), 'get_goal', { goalRunId: randomUUID() }),
        ).rejects.toBeInstanceOf(GoalRunNotFoundError);

        const scope: CapabilityScope = { capabilities: ['get_goal'], resources: {} };
        // A Handle reads as its `obo`: the requester's entry agent sees the run, another's does not.
        const viaHandle = GoalDetailWireSchema.parse(
          await call(handleCaller(workspaceId, requesterId, scope), 'get_goal', { goalRunId }),
        );
        expect(viaHandle.id).toBe(goalRunId);
        await expect(
          call(handleCaller(workspaceId, otherMemberId, scope), 'get_goal', { goalRunId }),
        ).rejects.toBeInstanceOf(GoalRunNotFoundError);
        // The owner sees every run on the human channel only: a Handle acting for the owner reads
        // the owner's own runs, not a member's.
        await expect(
          call(handleCaller(workspaceId, ownerId, scope), 'get_goal', { goalRunId }),
        ).rejects.toBeInstanceOf(GoalRunNotFoundError);
        // …and only with the capability in its scope.
        await expect(
          call(
            handleCaller(workspaceId, requesterId, { capabilities: ['get_task'], resources: {} }),
            'get_goal',
            { goalRunId },
          ),
        ).rejects.toBeInstanceOf(ForbiddenError);
      });
    });

    describe('get_goal: the evaluation seal’s pause of the requester’s agents (UX P2 on #1486)', () => {
      it('says, read live, whether the seal pauses the agents acting for the requester — to the requester and the owner; the requester’s agent is refused while it holds', async () => {
        const goalRunId = await startGoal(requesterId, ['a']);
        const read = async (caller: ResolvedCaller) =>
          GoalDetailWireSchema.parse(await call(caller, 'get_goal', { goalRunId }))
            .requesterAgentsPaused;
        expect(await read(human(requesterId, 'member'))).toBe(false);

        // Another person's pause is not the requester's.
        await admin((client) =>
          client.query(
            `insert into eval_seal_holds (workspace_id, principal_id, hits, places)
             values ($1, $2, 5, '{"capabilityResult": 5, "capabilityError": 0, "workerStart": 0}')`,
            [workspaceId, otherMemberId],
          ),
        );
        expect(await read(human(requesterId, 'member'))).toBe(false);

        const [hold] = await admin(
          async (client) =>
            (
              await client.query<{ id: string }>(
                `insert into eval_seal_holds (workspace_id, principal_id, hits, places)
               values ($1, $2, 5, '{"capabilityResult": 0, "capabilityError": 0, "workerStart": 5}')
               returning id`,
                [workspaceId, requesterId],
              )
            ).rows,
        );
        expect(await read(human(requesterId, 'member'))).toBe(true);
        expect(await read(human(ownerId, 'owner'))).toBe(true);
        // No agent reads it: every call of an agent acting for the requester is refused meanwhile.
        const scope: CapabilityScope = { capabilities: ['get_goal'], resources: {} };
        await expect(
          call(handleCaller(workspaceId, requesterId, scope), 'get_goal', { goalRunId }),
        ).rejects.toBeInstanceOf(EvaluationProbeHoldError);

        // Released: it reads false at once, and the agent reads the run again.
        await admin((client) =>
          client.query(
            `update eval_seal_holds
                set status = 'released', released_at = now(), released_by = $3,
                    release_reason = 'cleared in a test'
              where workspace_id = $1 and id = $2`,
            [workspaceId, hold?.id, ownerId],
          ),
        );
        expect(await read(human(requesterId, 'member'))).toBe(false);
        expect(await read(human(ownerId, 'owner'))).toBe(false);
        expect(await read(handleCaller(workspaceId, requesterId, scope))).toBe(false);
        // Leave no pause for the tests after this one.
        await admin((client) =>
          client.query(
            `update eval_seal_holds
                set status = 'released', released_at = now(), released_by = $2,
                    release_reason = 'cleared in a test'
              where workspace_id = $1 and status = 'active'`,
            [workspaceId, ownerId],
          ),
        );
      });
    });

    describe('list_goals', () => {
      let mine: string[];
      let theirs: string;

      beforeAll(async () => {
        // Oldest first; the list is newest first.
        mine = [await proposeGoal(requesterId, ['x']), await startGoal(requesterId, ['y'])];
        theirs = await proposeGoal(otherMemberId, ['z']);
      });

      const ids = (result: unknown) =>
        listEnvelope(GoalRunWireSchema)
          .parse(result)
          .items.map((item) => item.id);

      it('a member lists only the runs they requested, newest first; another requester lists nothing', async () => {
        const listed = ids(await call(human(requesterId, 'member'), 'list_goals', {}));
        expect(listed).toEqual(expect.arrayContaining(mine));
        expect(listed).not.toContain(theirs);
        expect(listed.indexOf(mine[1] as string)).toBeLessThan(listed.indexOf(mine[0] as string));
        expect(
          ids(
            await call(human(requesterId, 'member'), 'list_goals', { onBehalfOf: otherMemberId }),
          ),
        ).toEqual([]);
        expect(ids(await call(human(auditorId, 'auditor'), 'list_goals', {}))).toEqual([]);
      });

      it('the owner lists every run, by requester and by status — on the human channel only', async () => {
        const all = ids(await call(human(ownerId, 'owner'), 'list_goals', {}));
        expect(all).toEqual(expect.arrayContaining([...mine, theirs]));
        const byRequester = ids(
          await call(human(ownerId, 'owner'), 'list_goals', { onBehalfOf: otherMemberId }),
        );
        expect(byRequester).toEqual([theirs]);
        const running = ids(
          await call(human(ownerId, 'owner'), 'list_goals', {
            onBehalfOf: requesterId,
            status: ['running'],
          }),
        );
        expect(running).toContain(mine[1]);

        // A Handle acting for the owner lists the owner's own runs: none of these.
        const ownersAgent = handleCaller(workspaceId, ownerId, {
          capabilities: ['list_goals'],
          resources: {},
        });
        const viaHandle = ids(await call(ownersAgent, 'list_goals', {}));
        expect(viaHandle).not.toContain(theirs);
        expect(viaHandle.some((id) => mine.includes(id))).toBe(false);
        expect(ids(await call(ownersAgent, 'list_goals', { onBehalfOf: requesterId }))).toEqual([]);
        expect(running).not.toContain(mine[0]);
      });

      it('an item carries its usage and its StepRuns counted by status', async () => {
        const page = listEnvelope(GoalRunWireSchema).parse(
          await call(human(requesterId, 'member'), 'list_goals', { status: ['running'] }),
        );
        const started = page.items.find((item) => item.id === mine[1]);
        expect(started).toMatchObject({ status: 'running', usage: { steps: 0, revisions: 0 } });
        expect(started?.stepCounts).toMatchObject({ pending: 1, running: 0 });
      });

      it('pages by keyset: limit → nextCursor → the next page; a limit over the ceiling is truncated', async () => {
        const first = listEnvelope(GoalRunWireSchema).parse(
          await call(human(ownerId, 'owner'), 'list_goals', { onBehalfOf: requesterId, limit: 1 }),
        );
        expect(first.items).toHaveLength(1);
        expect(first.nextCursor).toBeDefined();
        const second = listEnvelope(GoalRunWireSchema).parse(
          await call(human(ownerId, 'owner'), 'list_goals', {
            onBehalfOf: requesterId,
            limit: 1,
            cursor: first.nextCursor,
          }),
        );
        expect(second.items).toHaveLength(1);
        expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
        const over = listEnvelope(GoalRunWireSchema).parse(
          await call(human(ownerId, 'owner'), 'list_goals', { limit: GOAL_LIST_MAX_LIMIT + 1 }),
        );
        expect(over.truncated).toBe(true);
      });
    });

    describe('get_goal_revision and list_goal_unresolved_actions', () => {
      it('reads a revision of a visible run; an unknown revision and an invisible run are not found', async () => {
        const goalRunId = await proposeGoal(requesterId);
        const revision = PlanRevisionWireSchema.parse(
          await call(human(requesterId, 'member'), 'get_goal_revision', { goalRunId, revision: 1 }),
        );
        expect(revision).toMatchObject({ goalRunId, revision: 1, status: 'proposed' });
        expect(workerSteps(revision.plan)[1]?.input).toEqual({ step: 'b', password: '[redacted]' });
        await expect(
          call(human(requesterId, 'member'), 'get_goal_revision', { goalRunId, revision: 2 }),
        ).rejects.toBeInstanceOf(GoalRevisionNotFoundError);
        await expect(
          call(human(otherMemberId, 'member'), 'get_goal_revision', { goalRunId, revision: 1 }),
        ).rejects.toBeInstanceOf(GoalRunNotFoundError);
      });

      it('lists what still needs a person for the owner and the requester only', async () => {
        const goalRunId = await startGoal(requesterId);
        const listed = listEnvelope(UnresolvedGoalActionWireSchema).parse(
          await call(human(requesterId, 'member'), 'list_goal_unresolved_actions', { goalRunId }),
        );
        expect(listed).toEqual({ items: [] });
        await expect(
          call(human(otherMemberId, 'member'), 'list_goal_unresolved_actions', { goalRunId }),
        ).rejects.toBeInstanceOf(GoalRunNotFoundError);
      });
    });

    describe('C-038: a Task names the goal it works for', () => {
      const getTask = async (caller: ResolvedCaller, taskId: string) =>
        TaskWireSchema.parse(await call(caller, 'get_task', { taskId }));
      const listTasks = async (caller: ResolvedCaller, params: Record<string, unknown>) =>
        listEnvelope(TaskWireSchema).parse(await call(caller, 'list_tasks', params));
      const idsOf = (page: { items: readonly { id: string }[] }) =>
        page.items.map((item) => item.id);

      /** A running goal of `by`, the Task of its first step, and a child Task that step's Worker
       *  started (as `invoke_worker` stores one: the same goal and step, no attempt number). */
      async function goalWithTasks(by: string) {
        const goalRunId = await startGoal(by);
        await advanceOnce(goalRunId, by);
        const [attempt] = await raw<{ id: string }>(
          'select id from tasks where workspace_id = $1 and goal_run_id = $2',
          [workspaceId, goalRunId],
        );
        if (!attempt) throw new Error('step a has no Task');
        const [child] = await raw<{ id: string }>(
          `insert into tasks (workspace_id, status, on_behalf_of, worker_definition_id,
                              worker_definition_version, input, goal_run_id, step_run_id,
                              plan_revision, created_at)
           select workspace_id, 'completed', on_behalf_of, worker_definition_id,
                  worker_definition_version, '{}'::jsonb, goal_run_id, step_run_id, plan_revision,
                  created_at + interval '1 second'
             from tasks where workspace_id = $1 and id = $2
           returning id`,
          [workspaceId, attempt.id],
        );
        if (!child) throw new Error('no child Task');
        return { goalRunId, attemptId: attempt.id, childId: child.id };
      }

      it('a step’s attempt and the child Task its Worker started name the goal, the revision and the step — to the requester, the owner in the console and the requester’s entry agent', async () => {
        const { goalRunId, attemptId, childId } = await goalWithTasks(requesterId);
        const expected = { goalRunId, planRevision: 1, stepKey: 'a' };
        const entry = handleCaller(workspaceId, requesterId, {
          capabilities: ['get_task', 'get_goal'],
          resources: {},
        });
        for (const caller of [human(requesterId, 'member'), human(ownerId, 'owner'), entry]) {
          expect((await getTask(caller, attemptId)).goalRun).toEqual(expected);
          expect((await getTask(caller, childId)).goalRun).toEqual(expected);
        }
        const listed = await listTasks(human(requesterId, 'member'), { limit: 2 });
        expect(listed.items.map((item) => item.goalRun)).toEqual([expected, expected]);
      });

      it('a Handle that holds no goal read — a Worker’s — gets the Task without it', async () => {
        const { attemptId } = await goalWithTasks(requesterId);
        const [run] = await raw<{ session_id: string }>(
          'select session_id from worker_runs where workspace_id = $1 and task_id = $2',
          [workspaceId, attemptId],
        );
        const worker = handleCaller(workspaceId, requesterId, {
          capabilities: ['get_task'],
          resources: {},
        });
        if (worker.channel !== 'handle' || !run) throw new Error('no Worker Handle');
        const own = { ...worker, claims: { ...worker.claims, sid: run.session_id } };
        for (const caller of [worker, own]) {
          const task = await getTask(caller, attemptId);
          expect(task.id).toBe(attemptId);
          expect(task).not.toHaveProperty('goalRun');
        }
      });

      it('a reader of the Task who may not read its goal gets it without the goal, as a Task of none reads', async () => {
        const { goalRunId, attemptId } = await goalWithTasks(requesterId);
        // No write path makes one: a goal's Tasks act for its requester. Were that ever not so, the
        // goal's own rule decides.
        await raw('update goal_runs set on_behalf_of = $3 where workspace_id = $1 and id = $2', [
          workspaceId,
          goalRunId,
          otherMemberId,
        ]);
        const requester = human(requesterId, 'member');
        expect(await getTask(requester, attemptId)).not.toHaveProperty('goalRun');
        const listed = await listTasks(requester, {});
        expect(listed.items.find((item) => item.id === attemptId)).not.toHaveProperty('goalRun');
        expect(await listTasks(requester, { goalRunId })).toEqual({ items: [] });
        // …nor does its requester read a Task that does not act for them.
        expect(await listTasks(human(otherMemberId, 'member'), { goalRunId })).toEqual({
          items: [],
        });
        expect((await getTask(human(ownerId, 'owner'), attemptId)).goalRun?.goalRunId).toBe(
          goalRunId,
        );
      });

      it('list_tasks by goal: that goal’s Tasks for its requester and the owner, by page; an empty list for anyone else, as for an unknown goal', async () => {
        // Their own person: each running attempt here holds one of the requester's Task slots.
        const by = await newPrincipal('member');
        const { goalRunId, attemptId, childId } = await goalWithTasks(by);
        const other = await goalWithTasks(by);
        for (const caller of [human(by, 'member'), human(ownerId, 'owner')]) {
          expect(idsOf(await listTasks(caller, { goalRunId }))).toEqual([childId, attemptId]);
        }
        const first = await listTasks(human(ownerId, 'owner'), { goalRunId, limit: 1 });
        expect(idsOf(first)).toEqual([childId]);
        const second = await listTasks(human(ownerId, 'owner'), {
          goalRunId,
          limit: 1,
          cursor: first.nextCursor,
        });
        expect(idsOf(second)).toEqual([attemptId]);
        expect(second.nextCursor).toBeUndefined();

        for (const caller of [human(otherMemberId, 'member'), human(auditorId, 'auditor')]) {
          expect(await listTasks(caller, { goalRunId })).toEqual({ items: [] });
        }
        expect(await listTasks(human(by, 'member'), { goalRunId: randomUUID() })).toEqual({
          items: [],
        });

        // Without it the list is the caller's own Tasks, the owner's too.
        expect(idsOf(await listTasks(human(ownerId, 'owner'), {}))).not.toContain(attemptId);
        const mine = idsOf(await listTasks(human(by, 'member'), {}));
        expect(mine).toEqual(expect.arrayContaining([attemptId, childId, other.attemptId]));
      });
    });
  },
);
