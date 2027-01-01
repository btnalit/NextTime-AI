import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ACTION_REQUEST_FAILURE_KIND_VALUES,
  GoalPlan,
  Operation,
  Role,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import type {
  TaskSpawnInput,
  TaskSupervisorClientPort,
} from '../../adapters/supervisor-client/index.js';
import {
  approveActionRequest,
  markActionRequestExecuted,
  markActionRequestFailed,
  rejectActionRequest,
  startActionRequestExecution,
} from '../../governance/approval/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
import {
  deprecateOperation,
  getPublishedOperation,
  operationRecordDigest,
  proposeOperation,
  publishOperation,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import {
  checkIG1,
  checkIG2,
  checkIG5,
  checkIG6,
  checkIG9,
  checkIG10,
  checkIG11,
  checkIG12,
  checkIG15,
} from '../../substrate/audit/goal-invariant-checks.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { advanceGoalRun } from '../goal/advance.js';
import { cancelGoalRun, createGoalRun, markReconcileDue } from '../goal/index.js';
import { reconcileGoalAction } from '../goal/reconcile.js';
import { reviseGoalRun } from '../goal/revise.js';
import { completeTaskWithResult } from '../task/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for GO19b-2
 * (docs/procedure-steps-in-goals-design-2026-12-22.md §9.1–§9.5, §9.9): the advancer runs an
 * operation step — the platform requests its one action for the goal's requester, and the step
 * follows what became of that request. What a plan holds of such a step is
 * `goal-step-operations.integration.test.ts`'s; what the request goes through,
 * `application/gates/governed-request.integration.test.ts`'s.
 *
 *   - I-G11: made on the requester's authority as it stands at the start, or not at all — every case
 *     the shared function leaves to its caller is tried through the advance, and leaves no request.
 *   - I-G12: one request per attempt, and the step goes by that one alone. What ran is not run again.
 *   - I-G13: the definition the plan was confirmed with, and no other.
 *   - I-G14: an approval step before it decides nothing of the action's own approval.
 *   - The patrol stays silent on every state a step passes through (`quiet`).
 *
 * A gate is never called: the request is moved as the executor moves it (`ended`).
 *
 * Every run this file moves is left with no `next_tick_at`, so no advancer of another file claims
 * it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 5, maxWallClockSeconds: 3600 };
const RUNNING = { status: 'running', pause_reason: null };
const paused = (reason: string) => ({ status: 'paused', pause_reason: reason });

function operation(name: string, overrides: Partial<Operation> = {}): Operation {
  return {
    name,
    binding: { kind: 'http', method: 'POST', path: `/${name}` },
    params_schema: { type: 'object', properties: { host: { type: 'string' } } },
    mode: 'execute',
    blast_radius: 'low',
    reversibility: false,
    auto_approvable: true,
    await_decision: false,
    reads: [],
    writes: [],
    ...overrides,
  };
}

/** The same Operation as its gate makes it later: another definition. */
const V2: Partial<Operation> = { binding: { kind: 'http', method: 'POST', path: '/v2' } };
const LOOK = operation('cert.get', {
  binding: { kind: 'http', method: 'GET', path: '/cert' },
  mode: 'observe',
});

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  readonly spawnCalls: TaskSpawnInput[] = [];
  async spawn(input: TaskSpawnInput) {
    this.spawnCalls.push(input);
    return { containerId: `container-${input.workerRunId}`, ip: '198.51.100.24' };
  }
  async terminate() {
    return true;
  }
  async status() {
    return undefined;
  }
}

interface RequestRow {
  id: string;
  status: string;
  actor_runtime: string;
  on_behalf_of: string;
  step_attempt: number;
  parent_worker_run_id: string | null;
  params: Record<string, unknown>;
  policy_decision: string;
  operation_digest: string;
}

describe.runIf(DATABASE_URL !== undefined)(
  'a goal runs its operation steps — GO19b-2 (integration, real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let requesterId: string;
    /** An operator with a grant on the gate, who is not the requester. */
    let approverId: string;
    let gatekeeperId: string;
    /** An execute-class Operation of the test's own, published: approved by rule. */
    let replace: string;
    let worker: { definitionId: string; version: number };
    const supervisor = new FakeTaskSupervisorClient();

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

    async function person(role: Role): Promise<string> {
      const id = randomUUID();
      await raw(
        `insert into principals (workspace_id, id, kind, role, display_name)
         values ($1, $2, 'human', $3, 'someone')`,
        [workspaceId, id, role],
      );
      await grant(id);
      return id;
    }
    const grant = (principalId: string) =>
      raw(
        `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
         values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
        [workspaceId, principalId, gatekeeperId, ownerId],
      );

    const caller = (principalId: string, role: Role = 'member'): ResolvedCaller => ({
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
    const call = async <T>(name: string, params: Record<string, unknown>, by = requesterId) =>
      (await dispatchCapability({ pool }, caller(by), name, params)) as T;

    const registerGate = (name: string) =>
      as(ownerId, async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const gate = await registerGatekeeper(client, workspaceId, {
          name,
          transportKind: 'http',
          target: 'example-certificates',
          endpoint: 'http://127.0.0.1:9',
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        return gate.gatekeeperId;
      });

    async function publish(proposed: Operation): Promise<void> {
      await as(ownerId, async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.manifest',
          principalId: ownerId,
        });
        await proposeOperation(client, workspaceId, {
          gatekeeperId,
          operation: proposed,
          proposedBy: { id: ownerId, kind: 'human' },
          activityId: activity.id,
        });
        await publishOperation(client, workspaceId, { gatekeeperId, name: proposed.name });
      });
    }

    const digestOf = (name: string) =>
      as(ownerId, async (client) => {
        const live = await getPublishedOperation(client, workspaceId, gatekeeperId, name);
        if (!live) throw new Error(`no published ${name}`);
        return operationRecordDigest(live);
      });

    const work = (key: string, extra: Record<string, unknown> = {}) => ({ key, worker, ...extra });
    const act = (extra: Record<string, unknown> = {}, called: Record<string, unknown> = {}) => ({
      key: 'act',
      kind: 'operation',
      operation: { gatekeeperId, name: replace, ...called },
      params: { host: 'web-1' },
      ...extra,
    });
    const look = () => ({
      gatekeeperId,
      operation: LOOK.name,
      params: { host: 'web-1' },
      expect: { path: 'state', op: 'eq', value: 'new' },
    });
    const checked = () => ({
      acceptance: [{ kind: 'observe_predicate', key: 'served', check: look() }],
    });

    async function start(
      steps: readonly object[],
      budget: Partial<typeof BUDGET> = {},
      requester = requesterId,
    ): Promise<string> {
      const { goalRunId } = await as(requester, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId: requester,
          proposedBy: requester,
          statement: 'renew the certificate',
          plan: { steps } as GoalPlan,
          budget: { ...BUDGET, ...budget },
        }),
      );
      await call('confirm_goal', { goalRunId, revision: 1 }, requester);
      return goalRunId;
    }

    const goalOf = async (goalRunId: string) => {
      const [goal] = await raw<{ status: string; pause_reason: string | null }>(
        'select status, pause_reason from goal_runs where workspace_id = $1 and id = $2',
        [workspaceId, goalRunId],
      );
      await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
      if (!goal) throw new Error('no goal run');
      return goal;
    };
    async function advance(goalRunId: string, requester = requesterId, through: Pool = pool) {
      await advanceGoalRun(
        {
          pool: through,
          taskRuntime: { pool: through, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId: requester },
      );
      return goalOf(goalRunId);
    }

    const stepOf = async (goalRunId: string, key = 'act') => {
      const [row] = await raw<{
        id: string;
        status: string;
        waiting_reason: string | null;
        failure_category: string | null;
        attempt_count: number;
        action_request_id: string | null;
      }>(
        `select id, status, waiting_reason, failure_category, attempt_count, action_request_id
           from step_runs where workspace_id = $1 and goal_run_id = $2 and step_key = $3
          order by introduced_in_revision desc limit 1`,
        [workspaceId, goalRunId, key],
      );
      if (!row) throw new Error(`no step ${key}`);
      return row;
    };
    const requestsOf = (goalRunId: string) =>
      raw<RequestRow>(
        `select a.* from action_requests a
           join step_runs s on s.workspace_id = a.workspace_id and s.id = a.step_run_id
          where a.workspace_id = $1 and s.goal_run_id = $2 order by a.requested_at, a.step_attempt`,
        [workspaceId, goalRunId],
      );
    /** The one request the current attempt of `act` acts through. */
    async function requestOf(goalRunId: string): Promise<RequestRow> {
      const { action_request_id: id } = await stepOf(goalRunId);
      const row = (await requestsOf(goalRunId)).find((request) => request.id === id);
      if (!row) throw new Error('the step names no request');
      return row;
    }
    /** Nothing was asked for and no attempt spent: the step is where it was. */
    async function expectNothingAsked(goalRunId: string) {
      expect(await requestsOf(goalRunId)).toEqual([]);
      expect(await stepOf(goalRunId)).toMatchObject({
        status: 'ready',
        attempt_count: 0,
        action_request_id: null,
      });
    }

    const auditsOf = (resourceId: string, action: string) =>
      raw<{ payload: Record<string, unknown> }>(
        `select payload from audit_records
          where workspace_id = $1 and resource_id = $2 and action = $3
          order by created_at, id`,
        [workspaceId, resourceId, action],
      );
    const pauseDetail = async (goalRunId: string) =>
      (await auditsOf(goalRunId, 'goal_run.pause')).at(-1)?.payload.detail;

    /** What the executor does with an approved request. */
    async function ended(
      requestId: string,
      failureKind?: (typeof ACTION_REQUEST_FAILURE_KIND_VALUES)[number],
    ): Promise<void> {
      await as(ownerId, async (client) => {
        await startActionRequestExecution(client, workspaceId, requestId);
      });
      await as(ownerId, async (client) => {
        await (failureKind === undefined
          ? markActionRequestExecuted(client, workspaceId, requestId)
          : markActionRequestFailed(client, workspaceId, requestId, { failureKind }));
      });
    }
    /** As `by`, a person who approves actions, decides. */
    const decideAs = async (
      by: string,
      decide: typeof approveActionRequest,
      actionRequestId: string,
      reason?: string,
    ) => {
      const [decider] = await raw<{ role: Role }>(
        'select role from principals where workspace_id = $1 and id = $2',
        [workspaceId, by],
      );
      if (!decider) throw new Error('nobody decides');
      return as(by, (client) =>
        decide(client, workspaceId, {
          actionRequestId,
          approverPrincipalId: by,
          approverRole: decider.role,
          ...(reason ? { reason } : {}),
        }),
      );
    };
    const approve = (actionRequestId: string, by: string, reason?: string) =>
      decideAs(by, approveActionRequest, actionRequestId, reason);
    const found = (goalRunId: string, actionRequestId: string, decision: object) =>
      as(requesterId, (client) =>
        reconcileGoalAction(client, workspaceId, {
          goalRunId,
          actionRequestId,
          deciderPrincipalId: requesterId,
          ...decision,
        }),
      );

    /** The step's checks of this round, settled as the platform's look would. */
    const settleChecks = async (goalRunId: string, status: 'passed' | 'failed') => {
      const rows = await raw(
        `update step_acceptance_checks
            set status = $3, settled_at = now(), observation_id = gen_random_uuid()
          where workspace_id = $1 and goal_run_id = $2 and status = 'pending' returning check_key`,
        [workspaceId, goalRunId, status],
      );
      expect(rows).toHaveLength(1);
    };
    const rounds = async (goalRunId: string) =>
      raw<{ step_attempt: number; status: string }>(
        `select step_attempt, status from step_acceptance_checks
          where workspace_id = $1 and goal_run_id = $2 order by created_at, step_attempt`,
        [workspaceId, goalRunId],
      );

    /** Runs the Worker step `key` to its end with `output`. */
    async function finishWork(goalRunId: string, key: string, output: Record<string, unknown>) {
      const { id } = await stepOf(goalRunId, key);
      const [run] = await raw<{ task_id: string; run_id: string }>(
        `select t.id as task_id, w.id as run_id from tasks t
           join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.id
          where t.workspace_id = $1 and t.step_run_id = $2 order by t.step_attempt desc limit 1`,
        [workspaceId, id],
      );
      if (!run) throw new Error(`step ${key} has no run`);
      await as(requesterId, (client) =>
        completeTaskWithResult(client, workspaceId, requesterId, run.task_id, run.run_id, {
          summary: 'done',
          output,
        }),
      );
    }

    /** Polls until a backend of this database waits on a lock while running a statement that
     *  contains `fragment`. */
    async function waitUntilBlocked(fragment: string): Promise<void> {
      for (let round = 0; round < 200; round += 1) {
        const { rows } = await pool.query<{ waiting: number }>(
          `select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and position($1 in query) > 0`,
          [fragment],
        );
        if ((rows[0]?.waiting ?? 0) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`no statement containing "${fragment}" ever waited on a lock`);
    }

    /** `pool`, with `then` run once right after the first statement `after` matches. */
    function interleaved(after: RegExp, then: () => Promise<unknown>): Pool {
      let done = false;
      return new Proxy(pool, {
        get(target, property) {
          if (property !== 'connect') {
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(inner, name) {
                const value = Reflect.get(inner, name);
                if (name !== 'query') {
                  return typeof value === 'function' ? value.bind(inner) : value;
                }
                return async (...args: unknown[]) => {
                  const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(
                    inner,
                    args,
                  );
                  if (!done && typeof args[0] === 'string' && after.test(args[0])) {
                    done = true;
                    await then();
                  }
                  return result;
                };
              },
            });
          };
        },
      });
    }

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

    /** No invariant check names the goal, its step or its requests. */
    async function quiet(goalRunId: string): Promise<void> {
      const ids = [
        goalRunId,
        ...(await raw<{ id: string }>(
          'select id from step_runs where workspace_id = $1 and goal_run_id = $2',
          [workspaceId, goalRunId],
        ).then((rows) => rows.map((row) => row.id))),
        ...(await requestsOf(goalRunId)).map((request) => request.id),
      ];
      const results = await admin(async (client) => {
        const all = [];
        for (const check of [
          checkIG1,
          checkIG2,
          checkIG5,
          checkIG9,
          checkIG10,
          checkIG11,
          checkIG12,
          checkIG15,
        ]) {
          all.push(await check(client, 10_000));
        }
        all.push(await checkIG6(client, 10_000, 0));
        return all;
      });
      for (const result of results) {
        expect(
          result.sample.filter((line) => ids.some((id) => line.includes(id))),
          result.invariant,
        ).toEqual([]);
      }
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      ({ privateKey } = await generateEphemeralHandleKeyPair());
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'go19b-operation-runs',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'owner', 'owner')`,
          [workspaceId, ownerId],
        );
      });
      gatekeeperId = await registerGate('certificates');
      await publish(LOOK);
      worker = await admin(async (client) => {
        const proposed = await proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'You do one step of a goal.' },
        });
        await publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        });
        return { definitionId: proposed.id, version: proposed.version };
      });
      approverId = await person('operator');
    });

    beforeEach(async () => {
      requesterId = await person('builder');
      replace = `cert.replace-${randomUUID().slice(0, 8)}`;
      await publish(operation(replace));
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

    describe('what becomes of its one request (I-G12)', () => {
      it('approved by rule: asked for the requester, with no Worker; the step waits, then succeeds once it ran', async () => {
        const spawned = supervisor.spawnCalls.length;
        const goalRunId = await start([act()]);
        expect(await advance(goalRunId)).toEqual(RUNNING);
        const [request, ...more] = await requestsOf(goalRunId);
        expect(more).toEqual([]);
        expect(request).toMatchObject({
          status: 'auto_approved',
          actor_runtime: 'platform',
          on_behalf_of: requesterId,
          step_attempt: 1,
          parent_worker_run_id: null,
          params: { host: 'web-1' },
          policy_decision: 'allow',
          operation_digest: await digestOf(replace),
        });
        expect(await stepOf(goalRunId)).toMatchObject({
          status: 'waiting',
          waiting_reason: 'approval',
          attempt_count: 1,
          action_request_id: request?.id,
        });
        await quiet(goalRunId);
        // Another advance asks for nothing more.
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await requestsOf(goalRunId)).toHaveLength(1);

        await ended(request?.id as string);
        expect((await advance(goalRunId)).status).toBe('verifying');
        expect(await stepOf(goalRunId)).toMatchObject({ status: 'succeeded', attempt_count: 1 });
        expect(supervisor.spawnCalls).toHaveLength(spawned);
        expect(
          await raw('select id from tasks where workspace_id = $1 and goal_run_id = $2', [
            workspaceId,
            goalRunId,
          ]),
        ).toEqual([]);
        await quiet(goalRunId);
      });

      it('not delivered: a new request for a new attempt, the earlier one left as it is, up to maxAttempts', async () => {
        const goalRunId = await start([act({ maxAttempts: 2 })]);
        await advance(goalRunId);
        const first = await requestOf(goalRunId);
        await ended(first.id, 'not_delivered');
        // The advance that fails the step sends it back too; the next one asks again.
        for (let round = 0; round < 3; round += 1) await advance(goalRunId);
        const second = await requestOf(goalRunId);
        expect(second).toMatchObject({ status: 'auto_approved', step_attempt: 2 });
        expect(second.id).not.toBe(first.id);
        expect(await requestsOf(goalRunId)).toMatchObject([
          { id: first.id, status: 'failed', step_attempt: 1 },
          { id: second.id },
        ]);
        await quiet(goalRunId);
        await ended(second.id, 'not_delivered');
        await advance(goalRunId);
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await pauseDetail(goalRunId)).toBe('step act: 2 of 2 attempts failed');
        expect(await requestsOf(goalRunId)).toHaveLength(2);
      });

      it('said no to by an approver: the step fails for a person, who may ask again', async () => {
        await publish(operation(replace, { auto_approvable: false }));
        const goalRunId = await start([act()]);
        expect(await advance(goalRunId)).toEqual(RUNNING);
        const first = await requestOf(goalRunId);
        expect(first).toMatchObject({ status: 'pending_approval' });
        await quiet(goalRunId);
        await decideAs(approverId, rejectActionRequest, first.id, 'not today');
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await stepOf(goalRunId)).toMatchObject({
          status: 'failed',
          failure_category: 'action_refused',
        });
        expect(await pauseDetail(goalRunId)).toBe(
          'step act: attempt 1: its action was not taken (rejected) — retry the step to ask again, revise the plan or cancel',
        );
        await call('resume_goal', { goalRunId, retrySteps: ['act'] });
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await requestOf(goalRunId)).toMatchObject({
          status: 'pending_approval',
          step_attempt: 2,
        });
        await quiet(goalRunId);
      });

      it.each([
        ['withdrawn', `status = 'withdrawn'`],
        ['expired', `status = 'expired'`],
        ['denied by rule', `status = 'denied', policy_decision = 'deny'`],
        ['refused by its gate', `status = 'failed', failure_kind = 'refused'`],
      ])('%s: never a success', async (_name, columns) => {
        const goalRunId = await start([act()]);
        await advance(goalRunId);
        await raw(`update action_requests set ${columns} where workspace_id = $1 and id = $2`, [
          workspaceId,
          (await requestOf(goalRunId)).id,
        ]);
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await stepOf(goalRunId)).toMatchObject({
          status: 'failed',
          failure_category: 'action_refused',
        });
        // Nobody asks again by resuming alone.
        await call('resume_goal', { goalRunId });
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await requestsOf(goalRunId)).toHaveLength(1);
      });

      it('outcome unknown: waits for a person — seen, it ran; not seen, it runs again only once they say so', async () => {
        const lost = async () => {
          const goalRunId = await start([act()]);
          await advance(goalRunId);
          const request = await requestOf(goalRunId);
          await ended(request.id, 'outcome_unknown');
          expect(await advance(goalRunId)).toEqual(paused('awaiting_reconcile'));
          expect(await stepOf(goalRunId)).toMatchObject({
            status: 'waiting',
            waiting_reason: 'reconcile',
          });
          await quiet(goalRunId);
          return { goalRunId, request };
        };
        const ran = await lost();
        await found(ran.goalRunId, ran.request.id, { verdict: 'effect_seen' });
        await call('resume_goal', { goalRunId: ran.goalRunId });
        expect((await advance(ran.goalRunId)).status).toBe('verifying');
        expect(await stepOf(ran.goalRunId)).toMatchObject({ status: 'succeeded' });
        await quiet(ran.goalRunId);

        const { goalRunId, request } = await lost();
        await found(goalRunId, request.id, { verdict: 'effect_absent' });
        await call('resume_goal', { goalRunId });
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await stepOf(goalRunId)).toMatchObject({
          status: 'failed',
          failure_category: 'outcome_unknown',
        });
        expect(await pauseDetail(goalRunId)).toBe(
          'step act: its action was found to have no effect and is not run again on its own — decide to run it again, then retry the step, revise the plan or cancel',
        );
        expect(await requestsOf(goalRunId)).toHaveLength(1);
        await found(goalRunId, request.id, { reexecute: true });
        await call('resume_goal', { goalRunId, retrySteps: ['act'] });
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await requestOf(goalRunId)).toMatchObject({
          status: 'auto_approved',
          step_attempt: 2,
        });
        await quiet(goalRunId);
      });

      it('outcome unknown, with a check declared: the platform looks first, and the run goes on meanwhile', async () => {
        const goalRunId = await start([act({ reconcile: { check: look() } })]);
        await advance(goalRunId);
        const request = await requestOf(goalRunId);
        await ended(request.id, 'outcome_unknown');
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(
          await raw(
            `select status, observation_check ->> 'operation' as operation
               from action_request_reconcile_checks
              where workspace_id = $1 and action_request_id = $2`,
            [workspaceId, request.id],
          ),
        ).toEqual([{ status: 'pending', operation: LOOK.name }]);
        await quiet(goalRunId);
      });
    });

    describe('its acceptance, and what a retry does (I-G4)', () => {
      it('it ran, its checks did not hold, the requester sends it again: the same request, its checks alone — even if the Operation is gone since', async () => {
        const goalRunId = await start([act(checked())]);
        await advance(goalRunId);
        const request = await requestOf(goalRunId);
        await ended(request.id);
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await stepOf(goalRunId)).toMatchObject({
          status: 'waiting',
          waiting_reason: 'acceptance',
        });
        await quiet(goalRunId);
        await settleChecks(goalRunId, 'failed');
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await stepOf(goalRunId)).toMatchObject({
          status: 'failed',
          failure_category: 'verification_failed',
        });
        const again =
          'only its checks are made again: its action ran and is not run again unless the plan changes the step';
        expect(await pauseDetail(goalRunId)).toContain(`retry the step (${again})`);
        await call('resume_goal', { goalRunId });
        await advance(goalRunId);
        expect(await pauseDetail(goalRunId)).toContain(`retry it (${again})`);

        await as(ownerId, (client) =>
          deprecateOperation(client, workspaceId, { gatekeeperId, name: replace }),
        );
        await call('resume_goal', { goalRunId, retrySteps: ['act'] });
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await stepOf(goalRunId)).toMatchObject({
          status: 'waiting',
          waiting_reason: 'acceptance',
          attempt_count: 2,
          action_request_id: request.id,
        });
        expect(await requestsOf(goalRunId)).toMatchObject([{ id: request.id, step_attempt: 1 }]);
        expect(await rounds(goalRunId)).toEqual([
          { step_attempt: 1, status: 'failed' },
          { step_attempt: 2, status: 'pending' },
        ]);
        await quiet(goalRunId);
        await settleChecks(goalRunId, 'passed');
        expect((await advance(goalRunId)).status).toBe('verifying');
        expect(await stepOf(goalRunId)).toMatchObject({ status: 'succeeded', attempt_count: 2 });
      });

      it('it ran while the run was paused: its checks are made once the run goes on', async () => {
        const goalRunId = await start([act(checked())]);
        await advance(goalRunId);
        await call('pause_goal', { goalRunId });
        await ended((await requestOf(goalRunId)).id);
        expect((await advance(goalRunId)).status).toBe('paused');
        expect(await rounds(goalRunId)).toEqual([]);
        await call('resume_goal', { goalRunId });
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await rounds(goalRunId)).toEqual([{ step_attempt: 1, status: 'pending' }]);
      });
    });

    describe('what it is run with', () => {
      const fetch = () =>
        work('fetch', {
          outputSchema: {
            type: 'object',
            properties: { host: { type: 'string' } },
          },
        });
      const bound = () =>
        act({
          params: {},
          dependsOn: ['fetch'],
          bindings: [{ to: 'host', from: 'fetch', path: 'host' }],
        });

      it('a value an earlier step handed on is put in its params', async () => {
        const goalRunId = await start([fetch(), bound()]);
        await advance(goalRunId);
        expect(await stepOf(goalRunId)).toMatchObject({ status: 'pending' });
        await finishWork(goalRunId, 'fetch', { host: 'web-7' });
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await requestOf(goalRunId)).toMatchObject({ params: { host: 'web-7' } });
        await quiet(goalRunId);
      });

      it('a value not there, or one redacted as a credential, stops it before there is a request', async () => {
        const missing = await start([fetch(), bound()]);
        await advance(missing);
        await finishWork(missing, 'fetch', {});
        expect(await advance(missing)).toEqual(paused('needs_decision'));
        await expectNothingAsked(missing);

        const marked = await start([fetch(), bound()]);
        await advance(marked);
        await finishWork(marked, 'fetch', { host: 'web-1 with Authorization: [redacted]' });
        expect(await advance(marked)).toEqual(paused('needs_decision'));
        expect(await pauseDetail(marked)).toBe(
          'step act: 1 of its params hold a value that was redacted as a suspected credential (host), which the gate would take for the value itself — revise the plan or cancel',
        );
        await expectNothingAsked(marked);
      });

      it('a check of it that only a Worker’s step may declare (OC-1: it has no output to read): the run stops before the action, not after', async () => {
        const goalRunId = await start([act(checked())]);
        await raw(
          `update plan_revisions
              set plan = jsonb_set(plan, '{steps,0,acceptance,1}', $3::jsonb)
            where workspace_id = $1 and goal_run_id = $2`,
          [
            workspaceId,
            goalRunId,
            JSON.stringify({
              kind: 'observe_compare',
              key: 'as_reported',
              reading: { path: 'hosts[].name' },
              observe: { gatekeeperId, operation: LOOK.name, params: {}, path: 'hosts[].name' },
              relation: 'same_set',
            }),
          ],
        );
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await pauseDetail(goalRunId)).toBe('step act: its plan entry is unreadable');
        expect(await requestsOf(goalRunId)).toEqual([]);
        expect(await stepOf(goalRunId)).toMatchObject({ attempt_count: 0 });
      });
    });

    describe('made on the requester’s authority as it stands, or not at all (I-G11, I-G13)', () => {
      const principals = (columns: string) => () =>
        raw(`update principals set ${columns} where workspace_id = $1 and id = $2`, [
          workspaceId,
          requesterId,
        ]);

      it.each<[string, string, string, () => Promise<unknown>]>([
        [
          'the requester was disabled',
          'authority_lost',
          'step act: the requester is disabled',
          principals('disabled_at = now()'),
        ],
        [
          'the requester’s role no longer starts work',
          'authority_lost',
          "step act: the requester's role (auditor) no longer starts Workers",
          principals(`role = 'auditor'`),
        ],
        [
          'their grant on the gate was revoked',
          'authority_lost',
          'step act: the requester may no longer act on gate ',
          () =>
            raw('delete from capability_grants where workspace_id = $1 and principal_id = $2', [
              workspaceId,
              requesterId,
            ]),
        ],
        [
          'the evaluation seal paused their agents',
          'needs_decision',
          'step act: the evaluation seal paused the agents acting for the requester',
          () =>
            raw(
              `insert into eval_seal_holds (workspace_id, principal_id, hits, places)
               values ($1, $2, 3, '{}')`,
              [workspaceId, requesterId],
            ),
        ],
        [
          'the Operation was published again',
          'needs_decision',
          'step act: the published definition of Operation ',
          () => publish(operation(replace, V2)),
        ],
        [
          'the Operation was deprecated',
          'needs_decision',
          'step act: Operation ',
          () =>
            as(ownerId, (client) =>
              deprecateOperation(client, workspaceId, { gatekeeperId, name: replace }),
            ),
        ],
      ])('%s: no request, no attempt, and the run pauses', async (_name, reason, detail, since) => {
        const goalRunId = await start([act()]);
        await since();
        expect(await advance(goalRunId)).toEqual(paused(reason));
        expect(await pauseDetail(goalRunId)).toContain(detail);
        await expectNothingAsked(goalRunId);
        await quiet(goalRunId);
      });

      it('the seal’s refusal is on the audit, as for an agent’s', async () => {
        const goalRunId = await start([act()]);
        await raw(
          `insert into eval_seal_holds (workspace_id, principal_id, hits, places)
           values ($1, $2, 3, '{}')`,
          [workspaceId, requesterId],
        );
        await advance(goalRunId);
        const rows = await raw<{ payload: Record<string, unknown> }>(
          `select payload from audit_records
            where workspace_id = $1 and payload ->> 'path' = 'operation_start'`,
          [workspaceId],
        );
        expect(rows.length).toBeGreaterThan(0);
      });

      it('a read-only run takes no action, though its plan holds one', async () => {
        const goalRunId = await start([act()]);
        const triggerId = randomUUID();
        await raw(
          `insert into triggers (workspace_id, id, created_by, status, ended_at)
           values ($1, $2, $3, 'discarded', now())`,
          [workspaceId, triggerId, requesterId],
        );
        await raw(
          `update goal_runs set read_only = true, trigger_id = $3, trigger_run_id = gen_random_uuid()
            where workspace_id = $1 and id = $2`,
          [workspaceId, goalRunId, triggerId],
        );
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await pauseDetail(goalRunId)).toBe(
          'step act: the goal only reads, so it takes no action — cancel it',
        );
        await expectNothingAsked(goalRunId);
      });

      it('a step that has ended, or a run that has, asks for nothing', async () => {
        for (const status of ['cancelled', 'superseded', 'succeeded']) {
          const goalRunId = await start([act()]);
          await raw(
            `update step_runs set status = $3, ended_at = now(),
                    superseded_in_revision = case when $3 = 'superseded' then 2 end
              where workspace_id = $1 and goal_run_id = $2`,
            [workspaceId, goalRunId, status],
          );
          await advance(goalRunId);
          expect(await requestsOf(goalRunId), status).toEqual([]);
        }
        const cancelled = await start([act()]);
        await call('cancel_goal', { goalRunId: cancelled });
        await advance(cancelled);
        expect(await requestsOf(cancelled)).toEqual([]);
      });

      it('an advance in another person’s name makes nothing of theirs', async () => {
        const goalRunId = await start([act()]);
        await expect(advance(goalRunId, approverId)).rejects.toThrow(
          /the issuance locks for principal .* are not held/,
        );
        expect(await requestsOf(goalRunId)).toEqual([]);
        expect(await stepOf(goalRunId)).toMatchObject({ status: 'pending', attempt_count: 0 });
      });

      it('takes the requester’s authority lock before the run’s row, as whoever disables them does', async () => {
        const goalRunId = await start([act()]);
        const other = await pool.connect();
        let advanced: Promise<unknown> | undefined;
        try {
          await other.query('begin');
          await other.query("select lock_authority('principal', $1::uuid)", [requesterId]);
          advanced = advance(goalRunId);
          await waitUntilBlocked('lock_issuing_authority');
          // It waits with nothing of the run locked.
          await as(ownerId, (client) =>
            client.query(
              'select id from goal_runs where workspace_id = $1 and id = $2 for update nowait',
              [workspaceId, goalRunId],
            ),
          );
        } finally {
          await other.query('rollback');
          other.release();
        }
        await advanced;
        expect(await requestsOf(goalRunId)).toHaveLength(1);
      });

      it('published again while the advance runs: before it reads the definition, no request; after, the request is of the one confirmed', async () => {
        const digest = await digestOf(replace);
        const before = await start([act()]);
        const republish = () => publish(operation(replace, V2));
        expect(
          await advance(
            before,
            requesterId,
            interleaved(/^savepoint goal_step_operation/, republish),
          ),
        ).toEqual(paused('needs_decision'));
        expect(await pauseDetail(before)).toContain('is not the one the plan was confirmed with');
        await expectNothingAsked(before);

        replace = `cert.replace-${randomUUID().slice(0, 8)}`;
        await publish(operation(replace));
        const after = await start([act()]);
        expect(
          await advance(
            after,
            requesterId,
            interleaved(/identity_key ->> 'name' = \$3[\s\S]*= 'published'/, republish),
          ),
        ).toEqual(RUNNING);
        expect(await digestOf(replace)).not.toBe(digest);
        expect((await requestOf(after)).operation_digest).not.toBe(await digestOf(replace));
      });
    });

    describe('a gate the workspace’s owner detached (C-011)', () => {
      let shared: string;

      /** A gate of the test's own, connected by the workspace, with a requester granted on it. */
      beforeEach(async () => {
        shared = gatekeeperId;
        gatekeeperId = await registerGate('own certificates');
        await raw(
          `insert into workspace_self_connections
             (workspace_id, gatekeeper_object_id, connector, target, endpoint)
           values ($1, $2, 'http', 'example-certificates', 'http://127.0.0.1:9')`,
          [workspaceId, gatekeeperId],
        );
        requesterId = await person('builder');
        await publish(operation(replace));
      });
      afterEach(() => {
        gatekeeperId = shared;
      });

      const asOwner = (name: string, params: Record<string, unknown>) =>
        dispatchCapability({ pool }, caller(ownerId, 'owner'), name, params);
      async function detach(): Promise<void> {
        const { name, previewDigest } = (await asOwner('preview_gatekeeper_detach', {
          gatekeeperId,
        })) as { name: string; previewDigest: string };
        await asOwner('detach_gatekeeper', { gatekeeperId, confirmName: name, previewDigest });
      }
      const reattach = () =>
        raw(
          `update workspace_gate_detachments set reattached_by = $3, reattached_at = clock_timestamp()
            where workspace_id = $1 and gatekeeper_object_id = $2`,
          [workspaceId, gatekeeperId, ownerId],
        );
      const DETACHED = 'from this workspace — resume once it is attached again';

      it('before the step starts: no request, no attempt; attached again it still needs the requester’s access', async () => {
        const goalRunId = await start([act()]);
        await detach();
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await pauseDetail(goalRunId)).toContain(
          `step act: a workspace owner detached gate ${gatekeeperId} ${DETACHED}`,
        );
        await expectNothingAsked(goalRunId);
        await quiet(goalRunId);

        await reattach();
        await call('resume_goal', { goalRunId });
        expect(await advance(goalRunId)).toEqual(paused('authority_lost'));
        await expectNothingAsked(goalRunId);
      });

      it.each([
        [
          'the gate, not the requester’s Grants',
          /identity_key ->> 'name' = \$3[\s\S]*= 'published'/,
        ],
        // The last look before the request is written, and before the gate's lock.
        ['it all', /step_run_id = \$2 and idempotency_key = \$3/],
      ])(
        'while the step starts, once the call has looked at %s: the same, and no failed advance',
        async (_name, looked) => {
          const goalRunId = await start([act()]);
          expect(await advance(goalRunId, requesterId, interleaved(looked, detach))).toEqual(
            paused('needs_decision'),
          );
          expect(await pauseDetail(goalRunId)).toContain(DETACHED);
          await expectNothingAsked(goalRunId);
          await quiet(goalRunId);
        },
      );

      it('while its request waits for approval: the request is rejected with the gate, and the step is for a person', async () => {
        await publish(operation(replace, { auto_approvable: false, blast_radius: 'high' }));
        const goalRunId = await start([act()]);
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await requestOf(goalRunId)).toMatchObject({ status: 'pending_approval' });
        await detach();
        expect(await requestOf(goalRunId)).toMatchObject({ status: 'rejected' });
        expect(await advance(goalRunId)).toEqual(paused('needs_decision'));
        expect(await stepOf(goalRunId)).toMatchObject({
          status: 'failed',
          failure_category: 'action_refused',
          attempt_count: 1,
        });
        await quiet(goalRunId);

        // Attached again and access given anew, the requester sends it again: a request of its own.
        await reattach();
        await grant(requesterId);
        await call('resume_goal', { goalRunId, retrySteps: ['act'] });
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await requestsOf(goalRunId)).toMatchObject([
          { status: 'rejected', step_attempt: 1 },
          { status: 'pending_approval', step_attempt: 2 },
        ]);
        await quiet(goalRunId);
      });

      it('a plan with an operation step on it is refused, saying why', async () => {
        await detach();
        await expect(start([act()])).rejects.toMatchObject({
          problems: [
            `step "act": operation: "${replace}": its Gatekeeper is detached from this workspace`,
          ],
        });
      });
    });

    describe('approval of the action is its own (I-G14)', () => {
      const checkpoint = {
        key: 'go',
        kind: 'approval',
        prompt: 'Replace the certificate now?',
        approver: { kind: 'requester' },
      };

      it.each(['builder', 'owner'] as const)(
        'a high-impact step after a checkpoint its requester (%s) agreed to waits for another person all the same',
        async (role) => {
          requesterId = await person(role);
          await publish(operation(replace, { blast_radius: 'high' }));
          const asked = async (steps: readonly object[], agree: boolean) => {
            const goalRunId = await start(steps);
            await advance(goalRunId);
            if (agree) {
              expect(await requestsOf(goalRunId)).toEqual([]);
              const [approval] = await raw<{ id: string }>(
                'select id from step_approvals where workspace_id = $1 and goal_run_id = $2',
                [workspaceId, goalRunId],
              );
              const card = await call<{ cardDigest: string }>('get_step_approval', {
                stepApprovalId: approval?.id,
              });
              await call('decide_step_approval', {
                stepApprovalId: approval?.id,
                decision: 'approve',
                cardDigest: card.cardDigest,
              });
              await advance(goalRunId);
            }
            return { goalRunId, request: await requestOf(goalRunId) };
          };
          const after = await asked([checkpoint, act({ dependsOn: ['go'] })], true);
          const alone = await asked([act()], false);
          for (const { goalRunId, request } of [after, alone]) {
            expect(request).toMatchObject({
              status: 'pending_approval',
              policy_decision: 'require_approval',
            });
            await expect(approve(request.id, requesterId)).rejects.toThrow(
              /may not approve\/reject its own ActionRequest/,
            );
            await quiet(goalRunId);
          }
          await approve(after.request.id, approverId, 'looked at it');
          expect(await advance(after.goalRunId)).toEqual(RUNNING);
          await ended(after.request.id);
          expect((await advance(after.goalRunId)).status).toBe('verifying');
        },
      );
    });

    describe('the budget (design §9.9)', () => {
      it('no tokens left: it starts all the same, and the run goes on waiting for it', async () => {
        const goalRunId = await start([
          work('fetch'),
          act({ dependsOn: ['fetch'] }),
          work('report', { dependsOn: ['act'] }),
        ]);
        await advance(goalRunId);
        await finishWork(goalRunId, 'fetch', {});
        await raw(
          `update tasks set tokens_counted = $3, tokens_used = $3
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId, BUDGET.maxTokens],
        );
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await requestsOf(goalRunId)).toHaveLength(1);
        await quiet(goalRunId);
        // Nor does the scan find anything to stop while it waits.
        expect(await dueAfterScan(goalRunId)).toBe(false);
        await ended((await requestOf(goalRunId)).id);
        // Its action ended: whatever became of the event that says so, the scan sets the run due.
        expect(await dueAfterScan(goalRunId)).toBe(true);
        expect(await advance(goalRunId)).toEqual(paused('budget_exhausted'));
        expect(await stepOf(goalRunId, 'report')).toMatchObject({ status: 'ready' });
      });

      it('beside a Worker step that has none: it acts first, then the run pauses', async () => {
        const goalRunId = await start([
          work('fetch'),
          act({ dependsOn: ['fetch'] }),
          work('report', { dependsOn: ['fetch'] }),
        ]);
        await advance(goalRunId);
        await finishWork(goalRunId, 'fetch', {});
        await raw(
          `update tasks set tokens_counted = $3, tokens_used = $3
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId, BUDGET.maxTokens],
        );
        expect(await advance(goalRunId)).toEqual(paused('budget_exhausted'));
        expect(await requestsOf(goalRunId)).toHaveLength(1);
        expect(await stepOf(goalRunId, 'report')).toMatchObject({ status: 'ready' });
      });

      it('each attempt of it is a step of the budget', async () => {
        const goalRunId = await start([act(), act({ key: 'also', params: { host: 'web-2' } })], {
          maxSteps: 1,
        });
        expect(await advance(goalRunId)).toEqual(paused('budget_exhausted'));
        expect(await requestsOf(goalRunId)).toHaveLength(1);
        expect(await pauseDetail(goalRunId)).toBe('steps: 1 of 1 attempts started');
      });
    });

    describe('a cancel and a revision (I-G9)', () => {
      /** Waiting for an approver. */
      async function pending() {
        await publish(operation(replace, { auto_approvable: false }));
        const goalRunId = await start([act()]);
        await advance(goalRunId);
        const request = await requestOf(goalRunId);
        expect(request).toMatchObject({ status: 'pending_approval' });
        return { goalRunId, request };
      }
      const statusOf = async (id: string) =>
        (
          await raw<{ status: string }>(
            'select status from action_requests where workspace_id = $1 and id = $2',
            [workspaceId, id],
          )
        )[0]?.status;
      /** Its requester pauses it, revises its plan and lets it go on. */
      const revise = async (goalRunId: string, steps: readonly object[]) => {
        await call('pause_goal', { goalRunId });
        await as(requesterId, (client) =>
          reviseGoalRun(client, workspaceId, {
            goalRunId,
            basedOnRevision: 1,
            actor: { principalId: requesterId, role: 'builder' },
            plan: { steps } as GoalPlan,
          }),
        );
        await quiet(goalRunId);
        await call('resume_goal', { goalRunId });
      };

      it('cancelled while it waits: its request is taken back with it, and nobody can approve it after', async () => {
        const { goalRunId, request } = await pending();
        await call('cancel_goal', { goalRunId });
        expect(await statusOf(request.id)).toBe('withdrawn');
        await expect(approve(request.id, approverId)).rejects.toThrow(/withdrawn/);
        expect((await advance(goalRunId)).status).toBe('cancelled');
        await quiet(goalRunId);
      });

      it('cancelled by someone who began before the step did: its request is taken back, and was not raised after the step ended', async () => {
        const goalRunId = await start([act()]);
        await as(requesterId, async (client) => {
          // The cancel's transaction is open; the advance begins after it and is there first.
          await client.query('select 1');
          expect(await advance(goalRunId)).toEqual(RUNNING);
          await cancelGoalRun(client, workspaceId, {
            goalRunId,
            actor: { principalId: requesterId, role: 'builder' },
          });
        });
        expect(await requestOf(goalRunId)).toMatchObject({ status: 'withdrawn' });
        await quiet(goalRunId);
      });

      it.each([
        [
          'cancel',
          (client: PoolClient, goalRunId: string) =>
            cancelGoalRun(client, workspaceId, {
              goalRunId,
              actor: { principalId: requesterId, role: 'builder' },
            }),
        ],
        [
          'revision',
          (client: PoolClient, goalRunId: string) =>
            reviseGoalRun(client, workspaceId, {
              goalRunId,
              basedOnRevision: 1,
              actor: { principalId: requesterId, role: 'builder' },
              plan: { steps: [act({ params: { host: 'web-2' } })] } as GoalPlan,
            }),
        ],
      ] as const)(
        'its action starts just before a %s takes its requests back: it runs on, and did not start after the step ended',
        async (_name, stop) => {
          const goalRunId = await start([act()]);
          await advance(goalRunId);
          const request = await requestOf(goalRunId);
          await call('pause_goal', { goalRunId });
          await as(requesterId, async (client) => {
            const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
            let started = false;
            const spy = vi.spyOn(client, 'query').mockImplementation((async (
              ...args: unknown[]
            ) => {
              if (!started && /action_requests[\s\S]*for update/.test(String(args[0]))) {
                started = true;
                await as(ownerId, (executor) =>
                  startActionRequestExecution(executor, workspaceId, request.id),
                );
              }
              return query(...args);
            }) as never);
            try {
              await stop(client, goalRunId);
            } finally {
              spy.mockRestore();
            }
            expect(started).toBe(true);
          });
          expect(await statusOf(request.id)).toBe('executing');
          await as(ownerId, (client) => markActionRequestExecuted(client, workspaceId, request.id));
          await quiet(goalRunId);
        },
      );

      it('cancelled while it runs: the run waits for it to end', async () => {
        const goalRunId = await start([act()]);
        await advance(goalRunId);
        const request = await requestOf(goalRunId);
        await as(ownerId, (client) => startActionRequestExecution(client, workspaceId, request.id));
        await call('cancel_goal', { goalRunId });
        expect((await advance(goalRunId)).status).toBe('cancelling');
        await as(ownerId, (client) => markActionRequestExecuted(client, workspaceId, request.id));
        expect((await advance(goalRunId)).status).toBe('cancelled');
        await quiet(goalRunId);
      });

      it('changed by a revision: the old request is taken back, and the new step asks for its own', async () => {
        const { goalRunId, request } = await pending();
        const changed = act({ params: { host: 'web-2' } });
        await revise(goalRunId, [changed]);
        expect(await statusOf(request.id)).toBe('withdrawn');
        expect(await advance(goalRunId)).toEqual(RUNNING);
        const next = await requestOf(goalRunId);
        expect(next).toMatchObject({ params: { host: 'web-2' }, step_attempt: 1 });
        expect(next.id).not.toBe(request.id);
        await quiet(goalRunId);
      });

      it.each([
        ['ran', undefined],
        ['was not delivered', 'not_delivered'],
        ['was refused by its gate', 'refused'],
        ['ended with its outcome unknown', 'outcome_unknown'],
      ] as const)(
        'changed by a revision while its action runs: the new step asks for its own once the old one %s',
        async (_name, failureKind) => {
          const goalRunId = await start([act()]);
          await advance(goalRunId);
          const request = await requestOf(goalRunId);
          await as(ownerId, (client) =>
            startActionRequestExecution(client, workspaceId, request.id),
          );
          await revise(goalRunId, [act({ params: { host: 'web-2' } })]);
          expect(await advance(goalRunId)).toEqual(RUNNING);
          expect(await advance(goalRunId)).toEqual(RUNNING);
          expect(await requestsOf(goalRunId)).toMatchObject([
            { id: request.id, status: 'executing' },
          ]);
          expect(await stepOf(goalRunId)).toMatchObject({ status: 'ready', attempt_count: 0 });
          await quiet(goalRunId);

          await as(ownerId, (client) =>
            failureKind === undefined
              ? markActionRequestExecuted(client, workspaceId, request.id)
              : markActionRequestFailed(client, workspaceId, request.id, { failureKind }),
          );
          if (failureKind === 'outcome_unknown') {
            expect(await advance(goalRunId)).toEqual(paused('awaiting_reconcile'));
            expect(await requestsOf(goalRunId)).toHaveLength(1);
            await found(goalRunId, request.id, { verdict: 'effect_absent' });
            await call('resume_goal', { goalRunId });
          }
          expect(await advance(goalRunId)).toEqual(RUNNING);
          expect(await requestsOf(goalRunId)).toMatchObject([
            { id: request.id, params: { host: 'web-1' } },
            { params: { host: 'web-2' }, step_attempt: 1 },
          ]);
          await quiet(goalRunId);
        },
      );

      it('kept by a revision, it goes on waiting on the same request, whatever was published since', async () => {
        const { goalRunId, request } = await pending();
        const digest = request.operation_digest;
        await publish(operation(replace, { ...V2, auto_approvable: false }));
        await revise(goalRunId, [act({}, { digest }), work('report', { dependsOn: ['act'] })]);
        expect(await advance(goalRunId)).toEqual(RUNNING);
        expect(await statusOf(request.id)).toBe('pending_approval');
        expect((await stepOf(goalRunId)).action_request_id).toBe(request.id);
        await quiet(goalRunId);
      });
    });

    it('ready again beside an action of it in doubt: the same one is waited for, a different one is refused, and nothing is asked', async () => {
      /** No transition leads here; were one ever to, the step must not act again. */
      const inDoubt = async (since: string) => {
        const goalRunId = await start([act()]);
        await advance(goalRunId);
        const request = await requestOf(goalRunId);
        await ended(request.id, 'outcome_unknown');
        await raw(
          `update step_runs set status = 'ready', waiting_reason = null
            where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        await raw(`update action_requests set ${since} where workspace_id = $1 and id = $2`, [
          workspaceId,
          request.id,
        ]);
        expect(await advance(goalRunId)).toEqual(paused('awaiting_reconcile'));
        expect(await requestsOf(goalRunId)).toHaveLength(1);
        return { request, step: await stepOf(goalRunId) };
      };
      const same = await inDoubt('params = params');
      expect(same.step).toMatchObject({
        status: 'waiting',
        waiting_reason: 'reconcile',
        action_request_id: same.request.id,
      });
      const other = await inDoubt(`idempotency_key = 'of other params'`);
      expect(other.step).toMatchObject({ status: 'ready', attempt_count: 1 });
      expect((await auditsOf(other.step.id, 'request_action')).at(-1)?.payload).toMatchObject({
        outcome: 'refused',
        refusal: {
          code: 'action_in_doubt',
          status: 409,
          inDoubtActionRequestId: other.request.id,
        },
      });
    });
  },
);
