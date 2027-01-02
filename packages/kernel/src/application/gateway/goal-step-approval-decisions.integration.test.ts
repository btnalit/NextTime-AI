import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DecideStepApprovalResultWire,
  DecideStepApprovalResultWireSchema,
  type GoalDetailWire,
  GoalDetailWireSchema,
  type GoalPlan,
  type GoalStatsWire,
  type Role,
  type StepApprovalDetailWire,
  StepApprovalDetailWireSchema,
  type StepApprovalWire,
  type StepApprover,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { WS_ERROR_CODES, mapDispatchError } from '../../interfaces/ws/rpc.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { advanceGoalRun } from '../goal/advance.js';
import { createGoalRun, getGoalRun, reviseGoalRun } from '../goal/index.js';
import { classifyPlannerRevision, plannerRevisionFacts } from '../goal/revision-class.js';
import { completeTaskWithResult, getOrCreateGoalPlannerPrincipal } from '../task/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { dispatchCapability } from './dispatch.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration tests (real Postgres; auto-skip without DATABASE_URL) for GO19a-1's second slice
 * (docs/procedure-steps-in-goals-design-2026-12-22.md §8.3, §8.4, §9.4, §9.8): a person reads a
 * checkpoint of a goal and decides it — `list_step_approvals`, `get_step_approval`,
 * `decide_step_approval` — and what a goal's reads and revisions say of its checkpoints. How the
 * advancer asks, waits and expires, and what the database holds, is
 * `goal-step-approvals.integration.test.ts`.
 *
 * No capability takes such a plan yet, so a test stores its goal with `createGoalRun`. Every run
 * this file moves is left with no `next_tick_at`, so no advancer of another file claims it.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 3, maxWallClockSeconds: 200_000 };
/** Reads as a credential to `shownFreeText` and `refuseCredentialText`; it opens nothing. */
const SECRET = 'hunter2-not-a-real-one';
const NOT_FOUND = { status: 404, code: 'not_found' };
const FORBIDDEN = { status: 403, code: 'forbidden' };
const CONFLICT = { status: 409, code: 'illegal_transition' };

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    return { containerId: `container-${input.workerRunId}`, ip: '198.51.100.25' };
  }

  async terminate(): Promise<boolean> {
    return true;
  }

  async status(): Promise<undefined> {
    return undefined;
  }
}

describe.runIf(DATABASE_URL !== undefined)(
  'deciding a checkpoint of a goal — GO19a-1 (integration, real Postgres)',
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
    const roles = new Map<string, Role>();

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

    async function person(role: Role, displayName = 'someone'): Promise<string> {
      const id = randomUUID();
      await raw(
        `insert into principals (workspace_id, id, kind, role, display_name)
         values ($1, $2, 'human', $3, $4)`,
        [workspaceId, id, role, displayName],
      );
      roles.set(id, role);
      return id;
    }

    const grantGate = (principalId: string, gate = gatekeeperId) =>
      raw(
        `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
         values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
        [workspaceId, principalId, gate, ownerId],
      );
    const revokeGrants = (principalId: string) =>
      raw(
        `update capability_grants set status = 'revoked', revoked_at = now()
          where workspace_id = $1 and principal_id = $2`,
        [workspaceId, principalId],
      );

    const newGate = (name: string) =>
      admin(async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const registered = await registerGatekeeper(client, workspaceId, {
          name,
          transportKind: 'http',
          target: name,
          endpoint: 'http://127.0.0.1:9',
          connectionSecretSalt: `${name}-salt`,
          activityId: activity.id,
          registeredBy: { id: ownerId, kind: 'human' },
        });
        return registered.gatekeeperId;
      });

    const human = (principalId: string, kind: 'human' | 'service' = 'human'): ResolvedCaller => ({
      channel: 'human',
      principal: {
        workspaceId,
        id: principalId,
        kind,
        role: roles.get(principalId) ?? 'member',
        displayName: null,
      },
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
    const agentOf = (principalId: string, capabilities: readonly string[]): ResolvedCaller => {
      const now = Math.floor(Date.now() / 1000);
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: randomUUID(),
          obo: principalId,
          scope: { capabilities: [...capabilities], resources: {} },
          jti: randomUUID(),
          iat: now,
          exp: now + 600,
        },
      };
    };
    const call = async <T>(name: string, params: Record<string, unknown>, by: ResolvedCaller) =>
      (await dispatchCapability({ pool }, by, name, params)) as T;

    const card = async (stepApprovalId: string, by = requesterId) =>
      StepApprovalDetailWireSchema.parse(
        await call<StepApprovalDetailWire>('get_step_approval', { stepApprovalId }, human(by)),
      );
    const list = async (by: string, params: Record<string, unknown> = {}) =>
      call<{ items: StepApprovalWire[]; nextCursor?: string }>(
        'list_step_approvals',
        params,
        human(by),
      );
    const listed = async (by: string, view?: string) =>
      (await list(by, view ? { view } : {})).items.map((item) => item.id);
    const detail = async (goalRunId: string, by = requesterId) =>
      GoalDetailWireSchema.parse(await call<GoalDetailWire>('get_goal', { goalRunId }, human(by)));

    /** `by` decides by the card as they read it now, or by `digest`. */
    async function decide(
      stepApprovalId: string,
      decision: 'approve' | 'reject',
      by = requesterId,
      options: { reason?: string; digest?: string } = {},
    ): Promise<DecideStepApprovalResultWire> {
      const cardDigest = options.digest ?? (await card(stepApprovalId, by)).cardDigest;
      return DecideStepApprovalResultWireSchema.parse(
        await call(
          'decide_step_approval',
          {
            stepApprovalId,
            decision,
            cardDigest,
            ...(options.reason !== undefined ? { reason: options.reason } : {}),
          },
          human(by),
        ),
      );
    }

    async function thrownBy(attempt: Promise<unknown>): Promise<unknown> {
      try {
        await attempt;
      } catch (err) {
        return err;
      }
      throw new Error('expected the call to be refused');
    }
    const refusal = async (attempt: Promise<unknown>) =>
      mapCapabilityError(await thrownBy(attempt));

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

    async function propose(steps: readonly object[], budget: Partial<typeof BUDGET> = {}) {
      return as(requesterId, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId,
          proposedBy: requesterId,
          statement: 'renew the certificate\nof the web site',
          plan: { steps } as GoalPlan,
          budget: { ...BUDGET, ...budget },
        }),
      );
    }

    /** One advance of the run, which is then due to no advancer. */
    async function advance(goalRunId: string, by = requesterId) {
      const report = await advanceGoalRun(
        {
          pool,
          taskRuntime: { pool, privateKey, supervisorClient: supervisor },
          options: { retryBackoffMs: () => 0 },
        },
        { workspaceId, goalRunId, requesterId: by },
      );
      await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
      return report;
    }

    const goalRow = async (goalRunId: string) => {
      const [row] = await raw<{
        status: string;
        pause_reason: string | null;
        paused_by: string | null;
        due: boolean;
      }>(
        `select status, pause_reason, paused_by, coalesce(next_tick_at <= now(), false) as due
           from goal_runs where workspace_id = $1 and id = $2`,
        [workspaceId, goalRunId],
      );
      if (!row) throw new Error('no goal run');
      return row;
    };
    const stepRow = async (goalRunId: string, key = 'go') => {
      const [row] = await raw<{
        id: string;
        status: string;
        waiting_reason: string | null;
        failure_category: string | null;
        attempt_count: number;
      }>(
        `select id, status, waiting_reason, failure_category, attempt_count from step_runs
          where workspace_id = $1 and goal_run_id = $2 and step_key = $3
          order by introduced_in_revision desc limit 1`,
        [workspaceId, goalRunId, key],
      );
      if (!row) throw new Error(`no step ${key}`);
      return row;
    };
    const audits = (goalRunId: string, action: string) =>
      raw<{ payload: Record<string, unknown>; actor_principal_id: string }>(
        `select payload, actor_principal_id from audit_records
          where workspace_id = $1 and action = $3
            and (resource_id = $2 or payload ->> 'goalRunId' = $2::text)
          order by created_at, id`,
        [workspaceId, goalRunId, action],
      );
    const decisions = (goalRunId: string) =>
      raw<{
        id: string;
        status: string;
        decided_by: string;
        goal_run_id: string;
        rationale: Record<string, unknown>;
        kind: string;
        activity_status: string;
        activity_metadata: Record<string, unknown>;
      }>(
        `select d.id, d.status, d.decided_by, d.goal_run_id, d.rationale, a.kind,
                a.status as activity_status, a.metadata as activity_metadata
           from decisions d join activities a on a.workspace_id = d.workspace_id and a.id = d.activity_id
          where d.workspace_id = $1 and d.goal_run_id = $2 order by d.decided_at, d.id`,
        [workspaceId, goalRunId],
      );

    /** Until somebody waits for a lock that `pid` holds. */
    const waitsFor = (pid: number | undefined) =>
      vi.waitFor(
        async () =>
          expect(
            await raw('select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))', [
              pid,
            ]),
          ).toHaveLength(1),
        { timeout: 4_000, interval: 20 },
      );

    /** What the goal's step `go` asks now. */
    async function asked(goalRunId: string): Promise<string> {
      const rows = await raw<{ id: string }>(
        `select id from step_approvals where workspace_id = $1 and goal_run_id = $2
          order by step_attempt desc limit 1`,
        [workspaceId, goalRunId],
      );
      if (!rows[0]) throw new Error('nothing was asked');
      return rows[0].id;
    }

    /** A confirmed goal waiting at `go`, asked of `approver`, with `replace` behind it. */
    async function waiting(
      approver: object = { kind: 'requester' },
      extra: Record<string, unknown> = {},
    ): Promise<{ goalRunId: string; id: string }> {
      const { goalRunId } = await propose([
        ask({ approver, ...extra }),
        work('replace', { dependsOn: ['go'] }),
      ]);
      await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
      await advance(goalRunId);
      return { goalRunId, id: await asked(goalRunId) };
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      workspaceId = randomUUID();
      ownerId = randomUUID();
      roles.set(ownerId, 'owner');
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'go19a-decisions',
        ]);
        await client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
          [workspaceId, ownerId],
        );
      });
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
      gatekeeperId = await newGate('go19a-web');
      approverId = await person('operator', 'the approver');
      await grantGate(approverId);
    });

    beforeEach(async () => {
      requesterId = await person('member', 'the requester');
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

    describe('reading one', () => {
      it('shows whoever may decide it what is asked and by whom, and only a reader of the goal the rest', async () => {
        const { goalRunId } = await propose([
          work('fetch', {
            outputSchema: { type: 'object', properties: { expires: { type: 'string' } } },
          }),
          ask({ approver: gate(), dependsOn: ['fetch'] }),
          work('replace', { dependsOn: ['go'] }),
        ]);
        await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
        const [taskId] = (await advance(goalRunId)).startedTaskIds;
        if (!taskId) throw new Error('the step started no Task');
        const [run] = await raw<{ id: string }>(
          'select id from worker_runs where workspace_id = $1 and task_id = $2',
          [workspaceId, taskId],
        );
        await as(requesterId, (client) =>
          completeTaskWithResult(client, workspaceId, requesterId, taskId, run?.id ?? '', {
            summary: 'read',
            output: { expires: 'tomorrow' },
          }),
        );
        await advance(goalRunId);
        const id = await asked(goalRunId);

        const forApprover = await card(id, approverId);
        expect(forApprover).toMatchObject({
          id,
          status: 'pending',
          goalRunId: null,
          statement: 'renew the certificate',
          statementTruncated: true,
          stepKey: 'go',
          attempt: 1,
          prompt: 'Replace the certificate now?',
          promptAuthor: 'requester',
          requester: { id: requesterId, displayName: 'the requester' },
          approver: {
            kind: 'gate',
            gatekeeperId,
            gatekeeperName: 'go19a-web',
            requesterMayDecide: false,
          },
          mayDecide: true,
          settledAt: null,
          decidedBy: null,
          decisionId: null,
          rejectReason: null,
          previous: null,
          upstream: null,
          // The approver and the workspace's owner.
          deciderCount: 2,
        });
        const upstream = [{ stepKey: 'fetch', output: { expires: 'tomorrow' } }];
        const forOwner = await card(id, ownerId);
        expect(forOwner).toMatchObject({ goalRunId, mayDecide: true, upstream });
        const forRequester = await card(id, requesterId);
        expect(forRequester).toMatchObject({ goalRunId, mayDecide: false, upstream });

        // The digest is of what is read: the same for two who read the same, another for one who
        // reads less.
        expect(forRequester.cardDigest).toBe(forOwner.cardDigest);
        expect(forApprover.cardDigest).not.toBe(forOwner.cardDigest);
        expect((await card(id, approverId)).cardDigest).toBe(forApprover.cardDigest);
      });

      it('masks a credential in what the steps before it reported', async () => {
        const { goalRunId } = await propose([
          work('fetch', {
            outputSchema: { type: 'object', properties: { note: { type: 'string' } } },
          }),
          ask({ dependsOn: ['fetch'] }),
        ]);
        await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
        const [taskId] = (await advance(goalRunId)).startedTaskIds;
        if (!taskId) throw new Error('the step started no Task');
        const [run] = await raw<{ id: string }>(
          'select id from worker_runs where workspace_id = $1 and task_id = $2',
          [workspaceId, taskId],
        );
        await as(requesterId, (client) =>
          completeTaskWithResult(client, workspaceId, requesterId, taskId, run?.id ?? '', {
            summary: 'read',
            output: { note: `use password=${SECRET}` },
          }),
        );
        await advance(goalRunId);
        const { upstream } = await card(await asked(goalRunId));
        expect(JSON.stringify(upstream)).toContain('use password=');
        expect(JSON.stringify(upstream)).not.toContain(SECRET);
      });

      it('says who wrote the question: the requester, their entry agent, or the goal planner', async () => {
        const { goalRunId, id } = await waiting();
        const digests = new Set<string>();
        const authored = async () => {
          const { promptAuthor, cardDigest } = await card(id);
          digests.add(cardDigest);
          return promptAuthor;
        };
        expect(await authored()).toBe('requester');
        await raw(
          'update goal_runs set originated_in_turn_id = $3 where workspace_id = $1 and id = $2',
          [workspaceId, goalRunId, randomUUID()],
        );
        expect(await authored()).toBe('entry_agent');
        const planner = await as(requesterId, (client) =>
          getOrCreateGoalPlannerPrincipal(client, workspaceId),
        );
        await raw(
          'update plan_revisions set proposed_by = $3 where workspace_id = $1 and goal_run_id = $2',
          [workspaceId, goalRunId, planner],
        );
        expect(await authored()).toBe('planner');
        // Who wrote it is part of what is decided by.
        expect(digests.size).toBe(3);
      });

      it('a question its requester rewrote is theirs, whoever proposed the goal; one they kept is not', async () => {
        const kept = ask({ key: 'also', prompt: 'And the backup?' });
        const { goalRunId } = await propose([ask(), kept]);
        await raw(
          'update goal_runs set originated_in_turn_id = $3 where workspace_id = $1 and id = $2',
          [workspaceId, goalRunId, randomUUID()],
        );
        await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
        await call('pause_goal', { goalRunId }, human(requesterId));
        await call(
          'revise_goal',
          { goalRunId, basedOnRevision: 1, plan: { steps: [ask({ prompt: 'Both now?' }), kept] } },
          human(requesterId),
        );
        await call('resume_goal', { goalRunId }, human(requesterId));
        await advance(goalRunId);
        const { items } = await list(requesterId, { view: 'requested' });
        expect(new Map(items.map((item) => [item.prompt, item.promptAuthor]))).toEqual(
          new Map([
            ['Both now?', 'requester'],
            ['And the backup?', 'entry_agent'],
          ]),
        );
      });

      it('is not there for anyone else: another member, one whose grant is for their agent, one who may approve elsewhere', async () => {
        const other = await person('member');
        const holder = await person('member');
        await grantGate(holder);
        const elsewhere = await person('operator');
        await grantGate(elsewhere, randomUUID());
        const { id } = await waiting(gate());
        const none = await refusal(card(randomUUID(), other));
        expect(none).toMatchObject(NOT_FOUND);
        for (const reader of [other, holder, elsewhere]) {
          expect(await refusal(card(id, reader))).toMatchObject(NOT_FOUND);
          expect(
            await refusal(decide(id, 'approve', reader, { digest: 'sha256:any' })),
          ).toMatchObject(NOT_FOUND);
          for (const view of ['to_decide', 'requested', 'decided']) {
            expect(await listed(reader, view)).not.toContain(id);
          }
        }
        // One asked of the requester is no approver's.
        const own = await waiting();
        expect(await refusal(card(own.id, approverId))).toMatchObject(NOT_FOUND);
      });

      it('masks a credential in the question and in the reason, wherever they are read', async () => {
        const { goalRunId, id } = await waiting();
        await decide(id, 'reject', requesterId, { reason: 'not today' });
        await raw(
          'update step_approvals set prompt = $3, reject_reason = $3 where workspace_id = $1 and id = $2',
          [workspaceId, id, `use password=${SECRET}`],
        );
        const reads = [
          await card(id),
          (await list(requesterId, { view: 'requested' })).items,
          (await detail(goalRunId)).steps.map((step) => step.approval),
        ];
        for (const read of reads) {
          expect(JSON.stringify(read)).toContain('use password=');
          expect(JSON.stringify(read)).not.toContain(SECRET);
        }
      });

      it('lists what waits for the reader, what their goals asked, and what they decided', async () => {
        const mine = await waiting();
        const theirs = await waiting(gate());
        expect(await listed(requesterId)).toEqual([mine.id]);
        expect(await listed(requesterId, 'requested')).toEqual([theirs.id, mine.id]);
        expect(await listed(requesterId, 'decided')).toEqual([]);
        expect(await listed(approverId)).toContain(theirs.id);
        expect(await listed(approverId)).not.toContain(mine.id);
        expect(await listed(approverId, 'requested')).toEqual([]);
        // An owner may approve on every gate, and answers for no requester.
        expect(await listed(ownerId)).toContain(theirs.id);
        expect(await listed(ownerId)).not.toContain(mine.id);

        const first = await list(requesterId, { view: 'requested', limit: 1 });
        expect(first.items.map((item) => item.id)).toEqual([theirs.id]);
        const second = await list(requesterId, {
          view: 'requested',
          limit: 1,
          cursor: first.nextCursor,
        });
        expect(second.items.map((item) => item.id)).toEqual([mine.id]);
        expect(second.nextCursor).toBeUndefined();

        await decide(theirs.id, 'approve', approverId);
        expect(await listed(approverId)).not.toContain(theirs.id);
        expect(await listed(ownerId)).not.toContain(theirs.id);
        expect(await listed(approverId, 'decided')).toContain(theirs.id);
        // Whoever decided it goes on reading it, their grant gone or not.
        const once = await person('operator');
        await grantGate(once);
        const again = await waiting(gate());
        await decide(again.id, 'approve', once);
        await revokeGrants(once);
        expect(await listed(once, 'decided')).toEqual([again.id]);
        expect(await card(again.id, once)).toMatchObject({
          status: 'approved',
          mayDecide: false,
          deciderCount: null,
          decidedBy: { id: once },
        });
      });

      it('get_goal has it on its step, from when it asks', async () => {
        const { goalRunId } = await propose([ask(), work('replace', { dependsOn: ['go'] })]);
        expect((await detail(goalRunId)).steps).toEqual([]);
        await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
        expect((await detail(goalRunId)).steps[0]).not.toHaveProperty('approval');
        await advance(goalRunId);
        const id = await asked(goalRunId);
        const [go, replace] = (await detail(goalRunId)).steps;
        expect(go?.approval).toMatchObject({ id, goalRunId, status: 'pending', mayDecide: true });
        expect(replace).not.toHaveProperty('approval');
        const byOwner = await detail(goalRunId, ownerId);
        expect(byOwner.steps[0]?.approval).toMatchObject({ id, mayDecide: false });
        // Their agent reads it too, and is never the one to decide it.
        const byAgent = await call<GoalDetailWire>(
          'get_goal',
          { goalRunId },
          agentOf(requesterId, ['get_goal']),
        );
        expect(byAgent.steps[0]?.approval).toMatchObject({ id, mayDecide: false });
      });
    });

    describe('deciding one', () => {
      it('a yes: one Decision of a person, the step done, and the plan goes on at the next advance', async () => {
        const { goalRunId, id } = await waiting();
        const { cardDigest } = await card(id);
        const answered = await decide(id, 'approve', requesterId, { reason: ' as agreed ' });
        expect(answered).toMatchObject({
          changed: true,
          stepApproval: {
            id,
            status: 'approved',
            mayDecide: false,
            decidedBy: { id: requesterId, displayName: 'the requester' },
            rejectReason: null,
          },
        });
        const step = await stepRow(goalRunId);
        expect(step).toMatchObject({ status: 'succeeded', waiting_reason: null });
        expect(await decisions(goalRunId)).toEqual([
          {
            id: answered.stepApproval.decisionId,
            status: 'approved',
            decided_by: requesterId,
            goal_run_id: goalRunId,
            kind: 'goal.step_approval_decision',
            activity_status: 'completed',
            // Anyone in the workspace reads an Activity: the goal, and no more.
            activity_metadata: { goalRunId },
            rationale: {
              decision: 'goal_step_approval',
              answer: 'approve',
              goalRunId,
              stepRunId: step.id,
              stepApprovalId: id,
              cardDigest,
              reason: 'as agreed',
            },
          },
        ]);
        expect(await audits(goalRunId, 'step_approval.approve')).toMatchObject([
          {
            actor_principal_id: requesterId,
            payload: { resultingStatus: 'approved', goalRunId, by: 'person' },
          },
        ]);
        expect(await audits(goalRunId, 'step_run.succeed')).toMatchObject([
          { actor_principal_id: requesterId, payload: { by: 'person', stepApprovalId: id } },
        ]);
        // It started nothing itself; the run is due.
        expect(await stepRow(goalRunId, 'replace')).toMatchObject({ status: 'pending' });
        expect(await goalRow(goalRunId)).toMatchObject({ status: 'running', due: true });
        await advance(goalRunId);
        expect(await stepRow(goalRunId, 'replace')).toMatchObject({ status: 'running' });
        // It approved no action (I-G14).
        expect(
          await raw('select 1 from action_requests where workspace_id = $1', [workspaceId]),
        ).toEqual([]);
      });

      it('a no: it says why, the goal pauses there and then for its requester, and asking again shows it', async () => {
        const { goalRunId, id } = await waiting(gate());
        for (const reason of [undefined, '   ']) {
          expect(
            await refusal(decide(id, 'reject', approverId, reason === undefined ? {} : { reason })),
          ).toMatchObject({ status: 400, code: 'invalid_params' });
        }
        expect(
          await refusal(decide(id, 'reject', approverId, { reason: `password=${SECRET}` })),
        ).toMatchObject({ status: 400, code: 'credentials_in_text' });
        expect(await decisions(goalRunId)).toEqual([]);

        const answered = await decide(id, 'reject', approverId, { reason: 'the window is closed' });
        expect(answered).toMatchObject({
          changed: true,
          stepApproval: { status: 'rejected', rejectReason: 'the window is closed' },
        });
        expect(await stepRow(goalRunId)).toMatchObject({
          status: 'failed',
          failure_category: 'not_approved',
        });
        expect(await goalRow(goalRunId)).toMatchObject({
          status: 'paused',
          pause_reason: 'needs_decision',
          paused_by: null,
        });
        expect(await audits(goalRunId, 'goal_run.pause')).toMatchObject([
          { actor_principal_id: approverId, payload: { by: 'person', reason: 'needs_decision' } },
        ]);
        await advance(goalRunId);
        expect(await stepRow(goalRunId, 'replace')).toMatchObject({ status: 'pending' });

        await call('resume_goal', { goalRunId, retrySteps: ['go'] }, human(requesterId));
        await advance(goalRunId);
        const next = await asked(goalRunId);
        expect(next).not.toBe(id);
        expect(await card(next, approverId)).toMatchObject({
          attempt: 2,
          status: 'pending',
          mayDecide: true,
          previous: {
            status: 'rejected',
            rejectReason: 'the window is closed',
            decidedBy: { id: approverId, displayName: 'the approver' },
          },
        });
        // What came of asking before is part of what is decided by.
        const { cardDigest } = await card(next, approverId);
        await raw(
          'update step_approvals set reject_reason = $3 where workspace_id = $1 and id = $2',
          [workspaceId, id, 'the window is open'],
        );
        expect((await card(next, approverId)).cardDigest).not.toBe(cardDigest);
        // `get_goal` has what the current attempt asks.
        expect((await detail(goalRunId)).steps[0]?.approval).toMatchObject({ id: next });
        await decide(next, 'approve', approverId);
        await advance(goalRunId);
        expect(await stepRow(goalRunId, 'replace')).toMatchObject({ status: 'running' });
      });

      it('a no and a yes are two answers in `get_goal_stats`, whoever reads it (RS4)', async () => {
        const builderId = await person('builder');
        const read = async () => {
          const [asOwner, asBuilder] = await Promise.all(
            [ownerId, builderId].map((by) => call<GoalStatsWire>('get_goal_stats', {}, human(by))),
          );
          expect(asBuilder).toEqual(asOwner);
          const { checkpoints, requested } = asOwner as GoalStatsWire;
          const { gate: answers, steer, stop } = requested.interventions;
          return [checkpoints.approved, checkpoints.rejected, answers.acts, steer.acts, stop.acts];
        };
        const before = await read();
        const { goalRunId } = await propose([ask({ approver: gate() })]);
        await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
        await advance(goalRunId);
        await decide(await asked(goalRunId), 'reject', approverId, { reason: 'not today' });
        await call('resume_goal', { goalRunId, retrySteps: ['go'] }, human(requesterId));
        await advance(goalRunId);
        await decide(await asked(goalRunId), 'approve', approverId);
        await call('cancel_goal', { goalRunId }, human(requesterId));
        await advance(goalRunId);
        expect(await goalRow(goalRunId)).toMatchObject({ status: 'cancelled' });
        const after = await read();
        // The pause a rejection makes is part of the answer, not another act.
        expect(after.map((count, index) => count - (before[index] ?? 0))).toEqual([1, 1, 2, 1, 1]);
      });

      it('the same answer again changes nothing; another one, or anybody else’s, finds it settled', async () => {
        const { goalRunId, id } = await waiting(gate());
        const { cardDigest } = await card(id, approverId);
        const reject = (by: string, reason: string) =>
          decide(id, 'reject', by, { reason, digest: cardDigest });
        const answered = await reject(approverId, 'not now');
        expect(await reject(approverId, 'not now')).toEqual({
          stepApproval: answered.stepApproval,
          changed: false,
        });
        // Words written later are not dropped in silence.
        expect(await refusal(reject(approverId, 'not ever'))).toMatchObject(CONFLICT);
        expect(
          await refusal(decide(id, 'approve', approverId, { digest: cardDigest })),
        ).toMatchObject(CONFLICT);
        expect(await refusal(reject(ownerId, 'not now'))).toMatchObject(CONFLICT);
        expect(await decisions(goalRunId)).toHaveLength(1);
        expect(await audits(goalRunId, 'step_approval.reject')).toHaveLength(1);
      });

      it('decides only the card that was read', async () => {
        const { goalRunId, id } = await waiting();
        const { cardDigest } = await card(id);
        // A person renamed meanwhile asks nothing else.
        await raw('update principals set display_name = $3 where workspace_id = $1 and id = $2', [
          workspaceId,
          requesterId,
          'the requester, married',
        ]);
        expect((await card(id)).cardDigest).toBe(cardDigest);
        await raw('update step_approvals set prompt = $3 where workspace_id = $1 and id = $2', [
          workspaceId,
          id,
          'Delete the certificate now?',
        ]);
        const stale = await thrownBy(decide(id, 'approve', requesterId, { digest: cardDigest }));
        expect(mapCapabilityError(stale)).toMatchObject({ status: 409, code: 'card_changed' });
        expect(mapDispatchError(stale)).toMatchObject({ code: WS_ERROR_CODES.ILLEGAL_TRANSITION });
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'waiting' });
        expect(await decisions(goalRunId)).toEqual([]);
        expect(await decide(id, 'approve')).toMatchObject({ changed: true });
      });

      it('is for whom it asks: the requester alone, or a gate’s approvers and the requester only when the plan says so', async () => {
        const own = await waiting();
        const digest = 'sha256:any';
        // The owner reads every goal and may still not answer for its requester.
        const owners = await thrownBy(decide(own.id, 'approve', ownerId, { digest }));
        expect(mapCapabilityError(owners)).toMatchObject(FORBIDDEN);
        const gates = await waiting(gate());
        expect(await refusal(decide(gates.id, 'approve', requesterId, { digest }))).toMatchObject({
          ...FORBIDDEN,
          message: expect.stringContaining('someone other than the requester'),
        });

        requesterId = await person('operator', 'an operator');
        await grantGate(requesterId);
        const both = await waiting(gate({ requesterMayDecide: true }));
        expect(await card(both.id)).toMatchObject({ mayDecide: true });
        expect(await listed(requesterId)).toContain(both.id);
        expect(await decide(both.id, 'approve')).toMatchObject({ changed: true });
        const others = await waiting(gate());
        expect(await card(others.id)).toMatchObject({ mayDecide: false });
        expect(await refusal(decide(others.id, 'approve'))).toMatchObject(FORBIDDEN);
        expect(await listed(requesterId)).not.toContain(others.id);

        // `requesterMayDecide` waives who asks, not the right to approve on the gate.
        await revokeGrants(requesterId);
        const without = await waiting(gate({ requesterMayDecide: true }));
        expect(await card(without.id)).toMatchObject({ mayDecide: false });
        expect(await refusal(decide(without.id, 'approve'))).toMatchObject(FORBIDDEN);
      });

      it('is asked again as it is decided: a grant taken away or a person disabled since the card was read', async () => {
        const once = await person('operator');
        await grantGate(once);
        const { goalRunId, id } = await waiting(gate());
        const { cardDigest } = await card(id, once);
        await revokeGrants(once);
        expect(await refusal(decide(id, 'approve', once, { digest: cardDigest }))).toMatchObject(
          NOT_FOUND,
        );
        await grantGate(once);
        await raw('update principals set disabled_at = now() where workspace_id = $1 and id = $2', [
          workspaceId,
          once,
        ]);
        expect(await refusal(decide(id, 'approve', once, { digest: cardDigest }))).toMatchObject(
          NOT_FOUND,
        );
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'waiting' });
      });

      it('nobody’s role changes between the check and the answer: the change waits for it', async () => {
        const once = await person('operator');
        await grantGate(once);
        const { goalRunId, id } = await waiting(gate());
        const { cardDigest } = await card(id, once);
        let answer: Promise<unknown> = Promise.resolve();
        await admin(async (holder) => {
          // The answer has asked who may, and waits for the goal.
          await holder.query(
            'select 1 from goal_runs where workspace_id = $1 and id = $2 for update',
            [workspaceId, goalRunId],
          );
          const pid = (await holder.query<{ pid: number }>('select pg_backend_pid() as pid'))
            .rows[0]?.pid;
          answer = decide(id, 'approve', once, { digest: cardDigest });
          answer.catch(() => undefined);
          await waitsFor(pid);
          await expect(
            admin(async (client) => {
              await client.query("set local lock_timeout = '200ms'");
              await client.query(
                "update principals set role = 'member' where workspace_id = $1 and id = $2",
                [workspaceId, once],
              );
            }),
          ).rejects.toMatchObject({ code: '55P03' });
        });
        expect(await answer).toMatchObject({ changed: true });
      });

      it('no agent and no service, whatever its scope says (I-G15)', async () => {
        const { goalRunId, id } = await waiting();
        const { cardDigest } = await card(id);
        const service = await person('operator');
        await raw(`update principals set kind = 'service' where workspace_id = $1 and id = $2`, [
          workspaceId,
          service,
        ]);
        await grantGate(service);
        const calls: [string, Record<string, unknown>][] = [
          ['list_step_approvals', {}],
          ['get_step_approval', { stepApprovalId: id }],
          ['decide_step_approval', { stepApprovalId: id, decision: 'approve', cardDigest }],
        ];
        const agent = agentOf(
          requesterId,
          calls.map(([name]) => name),
        );
        for (const by of [agent, human(service, 'service')]) {
          for (const [name, params] of calls) {
            expect(await refusal(call(name, params, by))).toMatchObject(FORBIDDEN);
          }
        }
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'waiting' });
      });

      it('not once its time is up, though nothing has expired it yet', async () => {
        const { goalRunId, id } = await waiting();
        const { cardDigest } = await card(id);
        await raw(
          `update step_approvals set created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
            where workspace_id = $1 and id = $2`,
          [workspaceId, id],
        );
        expect(await listed(requesterId)).toEqual([]);
        expect(await card(id)).toMatchObject({
          status: 'pending',
          mayDecide: false,
          deciderCount: null,
        });
        const tooLate = { ...CONFLICT, message: expect.stringContaining('ran out of time') };
        const answer = () => refusal(decide(id, 'approve', requesterId, { digest: cardDigest }));
        expect(await answer()).toMatchObject(tooLate);
        // By the database's clock, whatever the kernel's says.
        const behind = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 3_600_000);
        try {
          expect(await answer()).toMatchObject(tooLate);
        } finally {
          behind.mockRestore();
        }
        expect(await decisions(goalRunId)).toEqual([]);
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'waiting' });
      });

      it('not when its time runs out as the answer is written: the guard reads the clock after the UPDATE', async () => {
        const { goalRunId, id } = await waiting();
        const { cardDigest } = await card(id);
        await raw(
          `update step_approvals set expires_at = clock_timestamp() + interval '1 second'
            where workspace_id = $1 and id = $2`,
          [workspaceId, id],
        );
        let answer: Promise<unknown> = Promise.resolve();
        await admin(async (holder) => {
          // The UPDATE finds it in time, then waits for the row: its trigger runs only after.
          const [held] = (
            await holder.query<{ pid: number }>(
              `select pg_backend_pid() as pid from step_approvals
                where workspace_id = $1 and id = $2 for update`,
              [workspaceId, id],
            )
          ).rows;
          answer = refusal(decide(id, 'approve', requesterId, { digest: cardDigest }));
          await waitsFor(held?.pid);
          await holder.query(
            `select pg_sleep(extract(epoch from expires_at - clock_timestamp()) + 0.01)
               from step_approvals where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          );
        });
        expect(await answer).toMatchObject({
          ...CONFLICT,
          message: expect.stringContaining('ran out of time'),
        });
        expect(await decisions(goalRunId)).toEqual([]);
        expect(await stepRow(goalRunId)).toMatchObject({ status: 'waiting' });
      });

      it('a paused goal keeps the answer and starts nothing until it is resumed', async () => {
        const yes = await waiting();
        await call('pause_goal', { goalRunId: yes.goalRunId }, human(requesterId));
        expect(await card(yes.id)).toMatchObject({ mayDecide: true });
        await decide(yes.id, 'approve');
        await advance(yes.goalRunId);
        expect(await goalRow(yes.goalRunId)).toMatchObject({
          status: 'paused',
          pause_reason: 'requested',
          paused_by: requesterId,
        });
        expect(await stepRow(yes.goalRunId, 'replace')).toMatchObject({
          status: 'ready',
          attempt_count: 0,
        });
        await call('resume_goal', { goalRunId: yes.goalRunId }, human(requesterId));
        await advance(yes.goalRunId);
        expect(await stepRow(yes.goalRunId, 'replace')).toMatchObject({ status: 'running' });

        // A no leaves the person's own pause as it is.
        const no = await waiting(gate());
        await call('pause_goal', { goalRunId: no.goalRunId }, human(requesterId));
        await decide(no.id, 'reject', approverId, { reason: 'no' });
        expect(await goalRow(no.goalRunId)).toMatchObject({
          status: 'paused',
          pause_reason: 'requested',
          paused_by: requesterId,
        });
        expect(await stepRow(no.goalRunId)).toMatchObject({ status: 'failed' });
      });

      it('not once the goal is cancelled: it was withdrawn', async () => {
        const { goalRunId, id } = await waiting();
        const { cardDigest } = await card(id);
        await call('cancel_goal', { goalRunId }, human(requesterId));
        await advance(goalRunId);
        expect(
          await refusal(decide(id, 'approve', requesterId, { digest: cardDigest })),
        ).toMatchObject({ ...CONFLICT, message: expect.stringContaining('already withdrawn') });
        expect(await card(id)).toMatchObject({ status: 'withdrawn', mayDecide: false });
      });

      it('of two answers at once one holds, and of an answer and a cancel both or the cancel alone', async () => {
        const { goalRunId, id } = await waiting(gate());
        const digests = {
          approver: (await card(id, approverId)).cardDigest,
          owner: (await card(id, ownerId)).cardDigest,
        };
        const [yes, no] = await Promise.allSettled([
          decide(id, 'approve', approverId, { digest: digests.approver }),
          decide(id, 'reject', ownerId, { digest: digests.owner, reason: 'no' }),
        ]);
        const refused = [yes, no].flatMap((answer) =>
          answer.status === 'rejected' ? [mapCapabilityError(answer.reason)] : [],
        );
        expect(refused).toMatchObject([CONFLICT]);
        const [decision] = await decisions(goalRunId);
        expect(await decisions(goalRunId)).toHaveLength(1);
        const approved = yes.status === 'fulfilled';
        expect(decision).toMatchObject({ status: approved ? 'approved' : 'rejected' });
        expect(await stepRow(goalRunId)).toMatchObject({
          status: approved ? 'succeeded' : 'failed',
        });

        const other = await waiting();
        const { cardDigest } = await card(other.id);
        const [answer, cancel] = await Promise.allSettled([
          decide(other.id, 'approve', requesterId, { digest: cardDigest }),
          call('cancel_goal', { goalRunId: other.goalRunId }, human(requesterId)),
        ]);
        expect(cancel.status).toBe('fulfilled');
        await advance(other.goalRunId);
        expect(await goalRow(other.goalRunId)).toMatchObject({ status: 'cancelled' });
        const stands = answer.status === 'fulfilled';
        expect(await card(other.id)).toMatchObject({ status: stands ? 'approved' : 'withdrawn' });
        expect(await stepRow(other.goalRunId, 'replace')).toMatchObject({ status: 'cancelled' });
      });

      it('of an answer and its time running out at once one holds', async () => {
        for (const left of [0, 20, 60]) {
          const { goalRunId, id } = await waiting();
          const { cardDigest } = await card(id);
          await raw(
            `update step_approvals set expires_at = clock_timestamp() + $3 * interval '1 millisecond'
              where workspace_id = $1 and id = $2`,
            [workspaceId, id, left],
          );
          const [answer] = await Promise.allSettled([
            decide(id, 'approve', requesterId, { digest: cardDigest }),
            advance(goalRunId),
          ]);
          await new Promise((resolve) => setTimeout(resolve, left));
          await advance(goalRunId);
          const stands = answer.status === 'fulfilled';
          if (!stands) expect(mapCapabilityError(answer.reason)).toMatchObject(CONFLICT);
          expect(await card(id)).toMatchObject({ status: stands ? 'approved' : 'expired' });
          expect(await stepRow(goalRunId)).toMatchObject(
            stands
              ? { status: 'succeeded', failure_category: null }
              : { status: 'failed', failure_category: 'not_approved' },
          );
          expect(await decisions(goalRunId)).toHaveLength(stands ? 1 : 0);
        }
      });

      it('its Decision is read by the goal’s readers, and by no other member', async () => {
        const { id } = await waiting(gate());
        const { stepApproval } = await decide(id, 'reject', approverId, { reason: 'too early' });
        const decisionId = stepApproval.decisionId;
        const sees = async (by: string) => {
          const found = await call<{ items: { id: string }[] }>('query_decisions', {}, human(by));
          const inList = found.items.some((item) => item.id === decisionId);
          const explained = await dispatchCapability({ pool }, human(by), 'explain', {
            nodeId: decisionId,
          }).then(
            () => true,
            () => false,
          );
          expect(explained).toBe(inList);
          return inList;
        };
        expect(await sees(requesterId)).toBe(true);
        expect(await sees(ownerId)).toBe(true);
        expect(await sees(await person('member'))).toBe(false);
        expect(await sees(await person('operator'))).toBe(false);
      });

      it('an agent reads its Decision only for the requester, and a credential in its reason masked', async () => {
        const { id } = await waiting(gate());
        const { stepApproval } = await decide(id, 'reject', approverId, { reason: 'too early' });
        const decisionId = stepApproval.decisionId;
        await raw(
          `update decisions set rationale = rationale || jsonb_build_object('reason', $3::text)
            where workspace_id = $1 and id = $2`,
          [workspaceId, decisionId, `use password=${SECRET}`],
        );
        const readBy = async (principalId: string) => {
          const agent = agentOf(principalId, ['query_decisions', 'explain']);
          const { items } = await call<{ items: { id: string }[] }>('query_decisions', {}, agent);
          const explained = await dispatchCapability({ pool }, agent, 'explain', {
            nodeId: decisionId,
          }).catch(() => null);
          return JSON.stringify([items.filter((item) => item.id === decisionId), explained]);
        };
        const read = await readBy(requesterId);
        expect(read).toContain('"reason":"use password=');
        expect(read).toContain('"nodeType":"decision"');
        expect(read).not.toContain(SECRET);
        for (const other of [ownerId, approverId, await person('operator')]) {
          expect(await readBy(other)).toBe('[[],null]');
        }
      });
    });

    describe('what a goal says of its checkpoints before they ask', () => {
      // Who decides and how long it takes. That nothing waits for one, as in several plans here, is
      // `goal-action-hints.integration.test.ts`.
      const checkpointHints = (hints: readonly { code: string }[] | undefined) =>
        (hints ?? []).filter(
          (hint) => hint.code.includes('approv') && hint.code !== 'approval_not_waited_for',
        );

      it('that nobody may decide one, on the proposal and on a paused goal', async () => {
        const otherGate = await newGate('go19a-other');
        // Only its requester may approve on this gate, and a gate's checkpoint is not theirs.
        const created = await as(ownerId, (client) =>
          createGoalRun(client, workspaceId, {
            requesterId: ownerId,
            proposedBy: ownerId,
            statement: 'renew the certificate',
            plan: {
              steps: [ask({ approver: gate({ gatekeeperId: otherGate }) })],
            } as GoalPlan,
            budget: BUDGET,
          }),
        );
        const nobody = [
          { code: 'step_approval_no_approver', stepKey: 'go', gatekeeperIds: [otherGate] },
        ];
        expect(checkpointHints(created.hints)).toMatchObject(nobody);
        const proposed = await detail(created.goalRunId, ownerId);
        expect(checkpointHints(proposed.planRevision?.hints)).toMatchObject(nobody);
        expect(proposed.planRevision?.checkedStepKeys).toEqual(['go']);

        await call('confirm_goal', { goalRunId: created.goalRunId, revision: 1 }, human(ownerId));
        const running = await detail(created.goalRunId, ownerId);
        expect(checkpointHints(running.planRevision?.hints)).toEqual([]);
        await call('pause_goal', { goalRunId: created.goalRunId }, human(ownerId));
        const paused = await detail(created.goalRunId, ownerId);
        expect(checkpointHints(paused.planRevision?.hints)).toMatchObject(nobody);
        expect(paused.planRevision?.checkedStepKeys).toEqual(['go']);
      });

      it('that nobody may decide one any more, when a revision keeps it while it waits', async () => {
        const otherGate = await newGate('go19a-left');
        const once = await person('operator');
        await grantGate(once, otherGate);
        const steps = [ask({ approver: gate({ gatekeeperId: otherGate }) })];
        // The owner's own goal: besides them, only `once` may approve on this gate.
        const { goalRunId } = await as(ownerId, (client) =>
          createGoalRun(client, workspaceId, {
            requesterId: ownerId,
            proposedBy: ownerId,
            statement: 'renew the certificate',
            plan: { steps } as GoalPlan,
            budget: BUDGET,
          }),
        );
        await call('confirm_goal', { goalRunId, revision: 1 }, human(ownerId));
        await advance(goalRunId, ownerId);
        const id = await asked(goalRunId);
        await call('pause_goal', { goalRunId }, human(ownerId));
        const revise = async (basedOnRevision: number) =>
          checkpointHints(
            (
              await as(ownerId, (client) =>
                reviseGoalRun(client, workspaceId, {
                  goalRunId,
                  actor: { principalId: ownerId, role: 'owner' },
                  basedOnRevision,
                  plan: {
                    steps: [...steps, work(`more-${basedOnRevision}`)],
                  } as unknown as GoalPlan,
                }),
              )
            ).hints,
          );
        expect(await revise(1)).toEqual([]);
        await revokeGrants(once);
        expect(await revise(2)).toMatchObject([
          { code: 'step_approval_no_approver', stepKey: 'go', gatekeeperIds: [otherGate] },
        ]);
        expect(await card(id, ownerId)).toMatchObject({ status: 'pending' });
      });

      it('that they may wait longer than the goal has: one after another adds up, side by side does not', async () => {
        const wait = (key: string, timeoutSeconds: number, dependsOn: string[] = []) =>
          ask({ key, timeoutSeconds, dependsOn });
        const inRow = [
          wait('one', 600),
          work('between', { dependsOn: ['one'] }),
          wait('two', 900, ['between']),
          wait('beside', 1000),
        ];
        const enough = await propose(inRow, { maxWallClockSeconds: 1500 });
        expect(checkpointHints(enough.hints)).toEqual([]);
        const short = await propose(inRow, { maxWallClockSeconds: 1499 });
        const outlasts = [{ code: 'approval_outlasts_budget', waitSeconds: 1500 }];
        expect(checkpointHints(short.hints)).toMatchObject(outlasts);
        expect(checkpointHints(short.hints)[0]).not.toHaveProperty('stepKey');
        expect(checkpointHints((await detail(short.goalRunId)).planRevision?.hints)).toMatchObject(
          outlasts,
        );
        // With no time of its own a checkpoint waits a day.
        const byDefault = await propose([ask()], { maxWallClockSeconds: 86_399 });
        expect(checkpointHints(byDefault.hints)).toMatchObject([{ waitSeconds: 86_400 }]);
      });

      it('one that asked already is no longer counted', async () => {
        const { goalRunId } = await propose(
          [
            ask({ key: 'first', timeoutSeconds: 600 }),
            ask({ timeoutSeconds: 600, dependsOn: ['first'] }),
          ],
          { maxWallClockSeconds: 1000 },
        );
        await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
        await advance(goalRunId);
        await decide(await asked(goalRunId), 'approve');
        await call('pause_goal', { goalRunId }, human(requesterId));
        const { planRevision } = await detail(goalRunId);
        expect(checkpointHints(planRevision?.hints)).toEqual([]);
        expect(planRevision?.checkedStepKeys).toEqual(['go']);
      });

      it('against what the goal has left: its time runs, and one that waits counts for the rest of its own', async () => {
        const HOUR = 3600;
        const steps = [
          ask({ timeoutSeconds: 8 * HOUR }),
          work('replace', { dependsOn: ['go'] }),
          ask({ key: 'later', timeoutSeconds: 3 * HOUR, dependsOn: ['replace'] }),
        ];
        const budget = { ...BUDGET, maxRevisions: 9, maxWallClockSeconds: 24 * HOUR };
        const { goalRunId } = await propose(steps, { maxWallClockSeconds: 24 * HOUR });
        await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
        await advance(goalRunId);
        const id = await asked(goalRunId);
        /** `go` was asked seven hours ago, so it may wait for one more; the goal has run `minutes`. */
        const ran = async (minutes: number) => {
          await raw(
            `update goal_runs set confirmed_at = now() - make_interval(mins => $3)
              where workspace_id = $1 and id = $2`,
            [workspaceId, goalRunId, minutes],
          );
          await raw(
            `update step_approvals set created_at = now() - interval '7 hours',
                    expires_at = now() + interval '1 hour' where workspace_id = $1 and id = $2`,
            [workspaceId, id],
          );
        };
        const read = async () => checkpointHints((await detail(goalRunId)).planRevision?.hints);
        const revise = async (basedOnRevision: number, next: readonly object[]) =>
          checkpointHints(
            (
              await as(requesterId, (client) =>
                reviseGoalRun(client, workspaceId, {
                  goalRunId,
                  actor: { principalId: requesterId, role: 'member' },
                  basedOnRevision,
                  plan: { steps: next } as unknown as GoalPlan,
                  budget,
                }),
              )
            ).hints,
          );
        const outlasts = (seconds: number) => [
          {
            code: 'approval_outlasts_budget',
            // Asked for a moment after the clock was set.
            waitSeconds: expect.toSatisfy((n: number) => n > seconds - 60 && n <= seconds),
          },
        ];

        await ran(20 * 60 + 10);
        expect(await read()).toEqual([]); // running
        await call('pause_goal', { goalRunId }, human(requesterId));
        // One hour and three, with ten minutes less than four left.
        expect(await read()).toMatchObject(outlasts(4 * HOUR));
        const more = [...steps, work('more')];
        expect(await revise(1, more)).toMatchObject(outlasts(4 * HOUR));
        await ran(20 * 60 - 10);
        expect(await read()).toEqual([]);
        expect(await revise(2, [...more, work('more-2')])).toEqual([]);
        // The one that waits is enough on its own.
        await ran(23 * 60 + 10);
        expect(await revise(3, steps.slice(0, 2))).toMatchObject(outlasts(HOUR));
        expect(await read()).toMatchObject(outlasts(HOUR));
        // Asked afresh, it waits as long as it may.
        expect(
          await revise(4, [
            ask({ timeoutSeconds: 8 * HOUR, prompt: 'And now?' }),
            work('replace', { dependsOn: ['go'] }),
          ]),
        ).toMatchObject(outlasts(8 * HOUR));
      });

      it('counts one a proposal changes while it waits as asked afresh, as accepting it does', async () => {
        const HOUR = 3600;
        const { goalRunId } = await propose([ask({ timeoutSeconds: 8 * HOUR })], {
          maxWallClockSeconds: 24 * HOUR,
        });
        await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
        await advance(goalRunId);
        await raw(
          `update step_approvals set created_at = now() - interval '7 hours',
                  expires_at = now() + interval '1 hour' where workspace_id = $1 and goal_run_id = $2`,
          [workspaceId, goalRunId],
        );
        const ran = (minutes: number) =>
          raw(
            `update goal_runs set confirmed_at = now() - make_interval(mins => $3)
              where workspace_id = $1 and id = $2`,
            [workspaceId, goalRunId, minutes],
          );
        const read = async () => checkpointHints((await detail(goalRunId)).planRevision?.hints);
        const proposal = async (steps: readonly object[]) => {
          await raw(
            `insert into plan_revisions (workspace_id, goal_run_id, revision, based_on_revision, plan, proposed_by)
             values ($1, $2, 2, 1, $3::jsonb, $4)
             on conflict (workspace_id, goal_run_id, revision) do update set plan = excluded.plan`,
            [workspaceId, goalRunId, JSON.stringify({ steps }), ownerId],
          );
          const revision = await call<GoalDetailWire['planRevision']>(
            'get_goal_revision',
            { goalRunId, revision: 2 },
            human(requesterId),
          );
          return checkpointHints(revision?.hints);
        };

        await ran(23 * 60 + 30);
        expect(await read()).toEqual([]); // running: nothing is hinted
        await call('pause_goal', { goalRunId }, human(requesterId));
        expect(await read()).toMatchObject([
          { message: expect.stringMatching(/the goal has 1[78]\d\d left of its 86400:/) },
        ]);
        // Four hours left, and `go` waits for one more: kept, it is in time.
        await ran(20 * 60);
        expect(await read()).toEqual([]);
        expect(await proposal([ask({ timeoutSeconds: 8 * HOUR }), work('more')])).toEqual([]);
        expect(
          await proposal([ask({ timeoutSeconds: 8 * HOUR, prompt: 'And now?' })]),
        ).toMatchObject([{ code: 'approval_outlasts_budget', waitSeconds: 8 * HOUR }]);
      });

      it('counts what waits in this goal alone, on its own too, and nothing once all have answered', async () => {
        const HOUR = 3600;
        /** A paused goal whose only step, `go`, may wait for `left` more hours; it has two left. */
        const paused = async (left: number) => {
          const { goalRunId } = await propose([ask({ timeoutSeconds: 8 * HOUR })], {
            maxWallClockSeconds: 24 * HOUR,
          });
          await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
          await advance(goalRunId);
          await raw(
            `update step_approvals set created_at = now() - interval '7 hours',
                    expires_at = now() + make_interval(hours => $3)
              where workspace_id = $1 and goal_run_id = $2`,
            [workspaceId, goalRunId, left],
          );
          await call('pause_goal', { goalRunId }, human(requesterId));
          await ran(goalRunId, 22);
          return goalRunId;
        };
        const ran = (goalRunId: string, hours: number) =>
          raw(
            `update goal_runs set confirmed_at = now() - make_interval(hours => $3)
              where workspace_id = $1 and id = $2`,
            [workspaceId, goalRunId, hours],
          );
        const read = async (goalRunId: string) =>
          checkpointHints((await detail(goalRunId)).planRevision?.hints).map((hint) => hint.code);
        // One requester, one step key: each goal is held against its own question's time.
        const [soon, late] = [await paused(1), await paused(5)];
        expect(await read(soon)).toEqual([]);
        expect(await read(late)).toEqual(['approval_outlasts_budget']);
        // Past its time with nothing left to wait for.
        await decide(await asked(soon), 'approve');
        await ran(soon, 30);
        expect(await read(soon)).toEqual([]);
      });
    });

    it('the same answer given several times at once is one answer', async () => {
      const { goalRunId, id } = await waiting(gate());
      const { cardDigest } = await card(id, approverId);
      const answers = await Promise.all(
        [1, 2, 3].map(() => decide(id, 'approve', approverId, { digest: cardDigest })),
      );
      expect(answers.filter((answer) => answer.changed)).toHaveLength(1);
      expect(await decisions(goalRunId)).toHaveLength(1);
    });

    it('a planner’s revision round a checkpoint that was refused is the requester’s to accept', async () => {
      const { goalRunId, id } = await waiting(gate());
      await decide(id, 'reject', approverId, { reason: 'no' });
      const base = { steps: [ask({ approver: gate() }), work('replace', { dependsOn: ['go'] })] };
      const candidate = { steps: [ask({ approver: gate() }), work('replace')] };
      const plans = { base, candidate } as unknown as { base: GoalPlan; candidate: GoalPlan };
      const facts = await as(requesterId, async (client) => {
        const goal = await getGoalRun(client, workspaceId, goalRunId);
        if (!goal) throw new Error('no goal run');
        return plannerRevisionFacts(client, workspaceId, goal, plans.base, plans.candidate);
      });
      expect(classifyPlannerRevision({ ...plans, ...facts })).toMatchObject({
        revisionClass: 'major',
        reasons: [{ code: 'approval_step_changed', stepKey: 'replace' }],
      });
    });

    it('the card names what was asked last, and the step that is in the plan now', async () => {
      const { goalRunId } = await propose([
        work('fetch'),
        ask({ dependsOn: ['fetch'] }),
        work('replace', { dependsOn: ['go'] }),
      ]);
      await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
      await advance(goalRunId);
      await call('pause_goal', { goalRunId }, human(requesterId));
      const fetch = work('fetch', {
        outputSchema: { type: 'object', properties: { expires: { type: 'string' } } },
      });
      await as(requesterId, (client) =>
        reviseGoalRun(client, workspaceId, {
          goalRunId,
          actor: { principalId: requesterId, role: 'member' },
          basedOnRevision: 1,
          plan: {
            steps: [fetch, ask({ dependsOn: ['fetch'] }), work('replace', { dependsOn: ['go'] })],
          } as unknown as GoalPlan,
        }),
      );
      await call('resume_goal', { goalRunId }, human(requesterId));
      // The first round retires the step's old attempt, the next starts the new one.
      let taskId: string | undefined;
      for (let round = 0; round < 2 && !taskId; round += 1) {
        [taskId] = (await advance(goalRunId)).startedTaskIds;
      }
      if (!taskId) throw new Error('the step started no Task');
      const [run] = await raw<{ id: string }>(
        'select id from worker_runs where workspace_id = $1 and task_id = $2',
        [workspaceId, taskId],
      );
      await as(requesterId, (client) =>
        completeTaskWithResult(client, workspaceId, requesterId, taskId, run?.id ?? '', {
          summary: 'read',
          output: { expires: 'tomorrow' },
        }),
      );
      await advance(goalRunId);
      expect(await card(await asked(goalRunId))).toMatchObject({
        previous: null,
        upstream: [{ stepKey: 'fetch', output: { expires: 'tomorrow' } }],
      });
      for (const reason of ['too early', 'still too early']) {
        await decide(await asked(goalRunId), 'reject', requesterId, { reason });
        await call('resume_goal', { goalRunId, retrySteps: ['go'] }, human(requesterId));
        await advance(goalRunId);
        expect((await card(await asked(goalRunId))).previous).toMatchObject({
          rejectReason: reason,
        });
      }
    });

    it('the digest is of everything on the card that a decision rests on', async () => {
      const { goalRunId, id } = await waiting(gate());
      await decide(id, 'reject', approverId, { reason: 'no' });
      await call('resume_goal', { goalRunId, retrySteps: ['go'] }, human(requesterId));
      await advance(goalRunId);
      const again = await asked(goalRunId);
      const seen = new Set([(await card(again, ownerId)).cardDigest]);
      const other = await person('member');
      const changes: readonly [string, readonly unknown[]][] = [
        [
          "update goal_runs set statement = 'revoke it' where workspace_id = $1 and id = $2",
          [goalRunId],
        ],
        [
          'update goal_runs set originated_in_turn_id = $3 where workspace_id = $1 and id = $2',
          [goalRunId, randomUUID()],
        ],
        ["update step_approvals set prompt = 'Sure?' where workspace_id = $1 and id = $2", [again]],
        [
          'update step_approvals set requester_may_decide = true where workspace_id = $1 and id = $2',
          [again],
        ],
        [
          'update step_approvals set requester_id = $3 where workspace_id = $1 and id = $2',
          [again, other],
        ],
        [
          "update step_approvals set reject_reason = 'yes' where workspace_id = $1 and id = $2",
          [id],
        ],
      ];
      for (const [sql, params] of changes) {
        await raw(sql, [workspaceId, ...params]);
        const { cardDigest } = await card(again, ownerId);
        expect(seen, sql).not.toContain(cardDigest);
        seen.add(cardDigest);
      }
    });

    it('its audit records name the Decision and the card, and a revision says what its checkpoints would run into', async () => {
      const wait = (key: string, dependsOn: string[], timeoutSeconds: number) =>
        ask({ key, dependsOn, timeoutSeconds });
      const steps = [
        ask({ approver: gate(), timeoutSeconds: 5000 }),
        work('replace', { dependsOn: ['go'] }),
        // Side by side before the same step: the longer of the two counts.
        wait('left', ['go'], 600),
        wait('right', ['go'], 900),
        wait('last', ['left', 'right'], 1100),
      ];
      const { goalRunId } = await propose(steps);
      await call('confirm_goal', { goalRunId, revision: 1 }, human(requesterId));
      await advance(goalRunId);
      const id = await asked(goalRunId);
      const { cardDigest } = await card(id, approverId);
      const { stepApproval } = await decide(id, 'approve', approverId);
      const { decisionId } = stepApproval;
      expect(await audits(goalRunId, 'step_approval.approve')).toMatchObject([
        { payload: { decisionId, cardDigest } },
      ]);
      expect(await audits(goalRunId, 'step_run.succeed')).toMatchObject([
        { payload: { decisionId, stepApproval: 'approved' } },
      ]);
      await call('pause_goal', { goalRunId }, human(requesterId));
      const revise = async (basedOnRevision: number, maxWallClockSeconds: number) =>
        (
          await as(requesterId, (client) =>
            reviseGoalRun(client, workspaceId, {
              goalRunId,
              actor: { principalId: requesterId, role: 'member' },
              basedOnRevision,
              plan: {
                steps: [...steps, work(`more-${basedOnRevision}`)],
              } as unknown as GoalPlan,
              budget: { ...BUDGET, maxWallClockSeconds },
            }),
          )
        ).hints.filter((hint) => hint.code === 'approval_outlasts_budget');
      // The one that was passed (its 5,000 s) waits for nobody any more.
      expect(await revise(1, 2060)).toEqual([]);
      expect(await revise(2, 1999)).toMatchObject([{ waitSeconds: 2000 }]);
    });

    it('a person’s revision that takes one out, or lets a step round it, says so in its audit record', async () => {
      const { goalRunId } = await waiting(gate());
      await call('pause_goal', { goalRunId }, human(requesterId));
      await call(
        'revise_goal',
        {
          goalRunId,
          basedOnRevision: 1,
          plan: { steps: [work('replace')] },
          reason: 'no need to ask',
        },
        human(requesterId),
      );
      const [first] = await audits(goalRunId, 'goal_run.revise');
      expect(first?.payload.approvalSteps).toEqual({
        added: [],
        changed: [],
        removed: ['go'],
        released: [],
      });
      // One with nothing to say of them has no such field.
      await call(
        'revise_goal',
        {
          goalRunId,
          basedOnRevision: 2,
          plan: { steps: [work('replace'), work('tidy', { dependsOn: ['replace'] })] },
          reason: 'and tidy up',
        },
        human(requesterId),
      );
      const second = (await audits(goalRunId, 'goal_run.revise')).at(-1);
      expect(second?.payload).not.toHaveProperty('approvalSteps');
    });

    it('nor does one that no longer makes a step wait for a checkpoint it has passed', async () => {
      const revised = async (goalRunId: string) => {
        await call('pause_goal', { goalRunId }, human(requesterId));
        // `revise_goal` takes no checkpoint yet, one it keeps included.
        await as(requesterId, (client) =>
          reviseGoalRun(client, workspaceId, {
            goalRunId,
            actor: { principalId: requesterId, role: 'member' },
            basedOnRevision: 1,
            plan: { steps: [ask(), work('replace')] } as GoalPlan,
          }),
        );
        return (await audits(goalRunId, 'goal_run.revise')).at(-1)?.payload;
      };
      const open = await waiting();
      expect(await revised(open.goalRunId)).toMatchObject({
        approvalSteps: { added: [], changed: [], removed: [], released: ['replace'] },
      });
      const passed = await waiting();
      await decide(passed.id, 'approve');
      expect(await revised(passed.goalRunId)).not.toHaveProperty('approvalSteps');
    });
  },
);
