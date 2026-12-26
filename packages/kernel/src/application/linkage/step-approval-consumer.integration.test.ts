import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GoalPlan, Role, StepApprover } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/index.js';
import { registerGatekeeper } from '../../governance/gatekeepers/index.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { type PrincipalPushEvent, subscribeToPrincipalPushEvents } from '../chat/push.js';
import {
  advanceGoalRun,
  cancelGoalRun,
  confirmGoalRun,
  createGoalRun,
  decideStepApproval,
  getStepApprovalCard,
} from '../goal/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { registerGoalRunUpdatedConsumer } from './goal-consumer.js';
import { listNotifications, toWireNotification } from './notifications.js';
import { registerStepApprovalUpdatedConsumer } from './step-approval-consumer.js';

/**
 * application/linkage/step-approval-consumer.integration (GO19a-1; real Postgres, auto-skip without
 * DATABASE_URL): the notifications of a goal's checkpoint, from the real outbox rows
 * `application/goal` writes — who is asked, whose ask is read once it is settled, and who hears how
 * it went. The goal's own changes are delivered too, so that what one answer tells its requester in
 * all is seen. Harness as `goal-consumer.integration`.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET = { maxTokens: 100_000, maxSteps: 10, maxRevisions: 2, maxWallClockSeconds: 200_000 };

type DeliveredEvent = Extract<DomainEvent, { type: 'StepApprovalUpdated' | 'GoalRunUpdated' }>;
type Consumer = (event: never, meta: OutboxDeliveryMeta) => Promise<void> | void;

describe.runIf(DATABASE_URL !== undefined)(
  'application/linkage/step-approval-consumer — integration (real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let approverId: string;
    let requesterId: string;
    let gatekeeperId: string;
    const consumers = new Map<string, Consumer>();
    const roles = new Map<string, Role>();

    const as = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);
    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });
    /** Triggers off: to set a scene. */
    const raw = <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        return (await client.query(sql, [...params])).rows as T[];
      });

    async function person(role: Role): Promise<string> {
      const id = randomUUID();
      await raw(
        `insert into principals (workspace_id, id, kind, role, display_name)
         values ($1, $2, 'human', $3, $3)`,
        [workspaceId, id, role],
      );
      roles.set(id, role);
      return id;
    }
    const grantGate = (principalId: string) =>
      raw(
        `insert into capability_grants (workspace_id, principal_id, resource_type, resource_id, granted_by)
         values ($1, $2, 'gatekeeper', $3::uuid, $4)`,
        [workspaceId, principalId, gatekeeperId, ownerId],
      );

    async function advance(goalRunId: string): Promise<void> {
      await advanceGoalRun(
        {
          pool,
          taskRuntime: {
            pool,
            privateKey,
            supervisorClient: {
              spawn: async () => {
                throw new Error('no step of these goals starts a Task');
              },
              terminate: async () => true,
              status: async () => undefined,
            },
          },
        },
        { workspaceId, goalRunId, requesterId },
      );
      await raw('update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2', [
        workspaceId,
        goalRunId,
      ]);
    }

    /** A goal waiting at its one checkpoint. */
    async function waiting(approver: StepApprover): Promise<{ goalRunId: string; id: string }> {
      const { goalRunId } = await as(requesterId, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId,
          proposedBy: requesterId,
          statement: 'renew the certificate',
          plan: {
            steps: [{ key: 'go', kind: 'approval', prompt: 'Replace it now?', approver }],
          } as GoalPlan,
          budget: BUDGET,
        }),
      );
      await as(requesterId, (client) =>
        confirmGoalRun(client, workspaceId, { goalRunId, revision: 1, confirmedBy: requesterId }),
      );
      await advance(goalRunId);
      const [row] = await raw<{ id: string }>(
        'select id from step_approvals where workspace_id = $1 and goal_run_id = $2',
        [workspaceId, goalRunId],
      );
      if (!row) throw new Error('nothing was asked');
      return { goalRunId, id: row.id };
    }

    const decide = (id: string, by: string, decision: 'approve' | 'reject') =>
      as(by, async (client) => {
        const person = { principalId: by, role: roles.get(by) ?? 'member' };
        const { cardDigest } = await getStepApprovalCard(client, workspaceId, person, id);
        await decideStepApproval(client, workspaceId, {
          stepApprovalId: id,
          actorPrincipalId: by,
          decision,
          cardDigest,
          ...(decision === 'reject' ? { reason: 'the window is closed' } : {}),
        });
      });

    /** What `application/goal` wrote for the goal, from outbox row `after` on, in order. */
    async function written(goalRunId: string, after = '0') {
      return raw<{ id: string; payload: DeliveredEvent }>(
        `select id::text, payload from outbox
          where workspace_id = $1 and payload ->> 'goalRunId' = $2 and id > $3::bigint
            and event_type in ('StepApprovalUpdated', 'GoalRunUpdated')
          order by outbox.id`,
        [workspaceId, goalRunId, after],
      );
    }
    async function emit(rows: readonly { id: string; payload: DeliveredEvent }[]): Promise<void> {
      for (const { id, payload } of rows) {
        await consumers.get(payload.type)?.(payload as never, { outboxId: id, workspaceId });
      }
    }
    /** The dispatcher, by hand: every row of the goal not delivered yet. */
    const delivered = new Map<string, string>();
    async function deliver(goalRunId: string) {
      const rows = await written(goalRunId, delivered.get(goalRunId));
      await emit(rows);
      const last = rows.at(-1);
      if (last) delivered.set(goalRunId, last.id);
      return rows;
    }

    /** `principalId`'s notifications about the goal or its checkpoint, oldest first. */
    async function notes(principalId: string, about: { goalRunId: string; id: string }) {
      const { items } = await as(principalId, (client) =>
        listNotifications(client, workspaceId, principalId, {}),
      );
      return items
        .filter((row) => row.subjectId === about.id || row.subjectId === about.goalRunId)
        .map(toWireNotification)
        .reverse()
        .map((row) => ({ kind: row.kind, data: row.data, read: row.readAt !== null }));
    }
    const pending = (read: boolean) => ({ kind: 'step_approval_pending', data: {}, read });
    const decided = (status: string) => ({
      kind: 'step_approval_decided',
      data: { status },
      read: false,
    });
    const paused = {
      kind: 'goal_paused',
      data: { pauseReason: 'needs_decision', held: false },
      read: false,
    };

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
          'go19a-notifications',
        ]);
        await client.query(
          "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
          [workspaceId, ownerId],
        );
      });
      gatekeeperId = await admin(async (client) => {
        const activity = await startActivity(client, workspaceId, {
          kind: 'test.connection',
          principalId: ownerId,
        });
        const registered = await registerGatekeeper(client, workspaceId, {
          name: 'go19a-notified-gate',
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
      const dispatcher = {
        subscribe: (type: string, consumer: Consumer) => {
          consumers.set(type, consumer);
          return () => consumers.delete(type);
        },
      };
      registerStepApprovalUpdatedConsumer(dispatcher as never, { pool });
      registerGoalRunUpdatedConsumer(dispatcher as never, { pool });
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

    it('asks each person who may decide it, once, and nobody else', async () => {
      // A grant for their agent's use of the gate: not a right to decide.
      const holder = await person('member');
      await grantGate(holder);
      const goal = await waiting({ kind: 'gate', gatekeeperId });
      const rows = await deliver(goal.goalRunId);
      expect(await notes(approverId, goal)).toEqual([pending(false)]);
      expect(await notes(ownerId, goal)).toEqual([pending(false)]);
      expect(await notes(requesterId, goal)).toEqual([]);
      expect(await notes(holder, goal)).toEqual([]);
      // Delivered again, by a kernel that has not seen it: the row says so (I-NT2).
      const again = new Map<string, Consumer>();
      registerStepApprovalUpdatedConsumer(
        {
          subscribe: (type: string, consumer: Consumer) => {
            again.set(type, consumer);
            return () => undefined;
          },
        } as never,
        { pool },
      );
      for (const { id, payload } of rows) {
        await again.get(payload.type)?.(payload as never, { outboxId: id, workspaceId });
      }
      expect(await notes(approverId, goal)).toEqual([pending(false)]);

      const own = await waiting({ kind: 'requester' });
      await deliver(own.goalRunId);
      expect(await notes(requesterId, own)).toEqual([pending(false)]);
      expect(await notes(ownerId, own)).toEqual([]);
    });

    it('approved by another: everyone asked is done with it, and its requester hears', async () => {
      const goal = await waiting({ kind: 'gate', gatekeeperId });
      await deliver(goal.goalRunId);
      const pushed: PrincipalPushEvent[] = [];
      const unsubscribe = subscribeToPrincipalPushEvents(ownerId, (event) => pushed.push(event));
      try {
        await decide(goal.id, approverId, 'approve');
        await deliver(goal.goalRunId);
      } finally {
        unsubscribe();
      }
      expect(await notes(approverId, goal)).toEqual([pending(true)]);
      expect(await notes(ownerId, goal)).toEqual([pending(true)]);
      expect(pushed.map((event) => event.type)).toEqual(['notification.read']);
      expect(await notes(requesterId, goal)).toEqual([decided('approved')]);
    });

    it('rejected by another: the requester hears of it and of the pause it made', async () => {
      const goal = await waiting({ kind: 'gate', gatekeeperId });
      await deliver(goal.goalRunId);
      await decide(goal.id, approverId, 'reject');
      const rows = await deliver(goal.goalRunId);
      expect(await notes(requesterId, goal)).toEqual([decided('rejected'), paused]);
      // What was asked and what was said travel in neither (I-NT3).
      expect(JSON.stringify(rows)).not.toMatch(/window is closed|Replace it now/);
    });

    it('their own answer is no news to the requester, the pause a no makes neither (I-NT5)', async () => {
      const yes = await waiting({ kind: 'requester' });
      await deliver(yes.goalRunId);
      await decide(yes.id, requesterId, 'approve');
      await deliver(yes.goalRunId);
      expect(await notes(requesterId, yes)).toEqual([pending(true)]);

      const no = await waiting({ kind: 'requester' });
      await deliver(no.goalRunId);
      await decide(no.id, requesterId, 'reject');
      const rows = await deliver(no.goalRunId);
      expect(rows.map((row) => row.payload)).toMatchObject([
        { type: 'StepApprovalUpdated', status: 'rejected' },
        { type: 'GoalRunUpdated', change: 'pause', actorPrincipalId: requesterId },
      ]);
      expect(await notes(requesterId, no)).toEqual([pending(true)]);
    });

    it('nobody answered in time: the requester hears, though it was theirs to answer', async () => {
      const goal = await waiting({ kind: 'requester' });
      await deliver(goal.goalRunId);
      await raw(
        `update step_approvals set created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
          where workspace_id = $1 and id = $2`,
        [workspaceId, goal.id],
      );
      await advance(goal.goalRunId);
      await deliver(goal.goalRunId);
      expect(await notes(requesterId, goal)).toEqual([pending(true), decided('expired'), paused]);
    });

    it('withdrawn with its goal: what was asked is read, and nobody hears more', async () => {
      const goal = await waiting({ kind: 'gate', gatekeeperId });
      await deliver(goal.goalRunId);
      await as(requesterId, (client) =>
        cancelGoalRun(client, workspaceId, {
          goalRunId: goal.goalRunId,
          actor: { principalId: requesterId, role: 'member' },
        }),
      );
      await advance(goal.goalRunId);
      await deliver(goal.goalRunId);
      expect(await notes(approverId, goal)).toEqual([pending(true)]);
      expect(await notes(requesterId, goal)).toEqual([]);
    });

    it('asks nobody once it is settled, and marks the decider’s read though they may decide no more', async () => {
      const once = await person('operator');
      await grantGate(once);
      const goal = await waiting({ kind: 'gate', gatekeeperId });
      await deliver(goal.goalRunId);
      await decide(goal.id, once, 'approve');
      await raw(
        `update capability_grants set status = 'revoked', revoked_at = now()
          where workspace_id = $1 and principal_id = $2`,
        [workspaceId, once],
      );
      await deliver(goal.goalRunId);
      expect(await notes(once, goal)).toEqual([pending(true)]);

      // The ask delivered late, after the answer.
      const late = await waiting({ kind: 'gate', gatekeeperId });
      const asked = await written(late.goalRunId);
      await decide(late.id, approverId, 'approve');
      await emit(asked);
      expect(await notes(approverId, late)).toEqual([]);
      expect(await notes(ownerId, late)).toEqual([]);
    });
  },
);
