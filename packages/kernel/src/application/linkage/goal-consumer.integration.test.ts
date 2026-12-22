import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { endActivity, startActivity } from '../../substrate/epistemic/index.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { listChats, newChat } from '../chat/index.js';
import { type PrincipalPushEvent, subscribeToPrincipalPushEvents } from '../chat/push.js';
import {
  advanceGoalRun,
  confirmGoalAcceptance,
  confirmGoalRun,
  createGoalRun,
  pauseGoalRun,
  releaseGoalRunHold,
} from '../goal/index.js';
import type { GoalRunBudget } from '../goal/types.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { completeTaskWithResult, failTaskForModelRefusal } from '../task/index.js';
import { proposeWorkerDefinition, publishWorkerDefinition } from '../worker/index.js';
import { registerBudgetWarningConsumer } from './budget-consumer.js';
import { registerGoalRunUpdatedConsumer } from './goal-consumer.js';
import { listNotifications, toWireNotification } from './notifications.js';
import { leaseContextItemsToTurn } from './store.js';
import { registerTaskUpdatedConsumer } from './task-consumer.js';

/**
 * application/linkage/goal-consumer.integration (S11 GO5e-2, plan §4.14, §7.2 S1 "对话里出现里程碑
 * 消息"): a GoalRun's changes, read from the real outbox rows `application/goal` writes, become
 * `system.goal_update` messages in the chat the goal was proposed from — and, but for the
 * proposal, context items for that chat's next Turn; a goal step's Task reports into the same chat,
 * named after its step, without a context item of its own. Harness as `task-consumer.integration`.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const BUDGET: GoalRunBudget = {
  maxTokens: 100_000,
  maxSteps: 10,
  maxRevisions: 2,
  maxWallClockSeconds: 3600,
};

class FakeTaskSupervisorClient implements TaskSupervisorClientPort {
  private readonly statuses = new Map<string, TaskSupervisorStatus>();

  async spawn(input: TaskSpawnInput): Promise<TaskSpawnOutcome> {
    const containerId = `container-${input.workerRunId}`;
    this.statuses.set(input.workerRunId, {
      workerRunId: input.workerRunId,
      status: 'running',
      exitCode: undefined,
      containerId,
      ip: '198.51.100.30',
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      reason: undefined,
    });
    return { containerId, ip: '198.51.100.30' };
  }

  async terminate(workerRunId: string): Promise<boolean> {
    return this.statuses.delete(workerRunId);
  }

  async status(workerRunId: string): Promise<TaskSupervisorStatus | undefined> {
    return this.statuses.get(workerRunId);
  }
}

/** Captures the consumer a `register*Consumer` subscribes, so a test delivers events by hand. */
function fakeDispatcher<E extends GoalRunUpdatedEvent | TaskUpdatedEvent | BudgetWarningEvent>() {
  let registered: ((event: E, meta: OutboxDeliveryMeta) => Promise<void> | void) | undefined;
  return {
    subscribe: (
      _eventType: E['type'],
      consumer: (event: E, meta: OutboxDeliveryMeta) => Promise<void> | void,
    ) => {
      registered = consumer;
      return () => {
        registered = undefined;
      };
    },
    emit: async (outboxId: string, event: E) => {
      await registered?.(event, { outboxId, workspaceId: event.workspaceId });
    },
  };
}

type GoalRunUpdatedEvent = Extract<DomainEvent, { type: 'GoalRunUpdated' }>;
type TaskUpdatedEvent = Extract<DomainEvent, { type: 'TaskUpdated' }>;
type BudgetWarningEvent = Extract<DomainEvent, { type: 'BudgetWarning' }>;

interface MessageRow {
  readonly chat_id: string;
  readonly role: string;
  readonly content: Record<string, unknown>;
}

describe.runIf(DATABASE_URL !== undefined)(
  'application/linkage/goal-consumer — integration (real Postgres)',
  () => {
    let pool: Pool;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];
    let workspaceId: string;
    let ownerId: string;
    let worker: { definitionId: string; version: number };
    const supervisorClient = new FakeTaskSupervisorClient();

    const goals = fakeDispatcher<GoalRunUpdatedEvent>();
    const tasks = fakeDispatcher<TaskUpdatedEvent>();
    const budgets = fakeDispatcher<BudgetWarningEvent>();

    const inTx = <T>(principalId: string, fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);
    const admin = <T>(fn: (client: PoolClient) => Promise<T>) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, fn, { skipRoleSwitch: true });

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

    /** A Turn of `chatId`; ended at once unless `running` (a chat runs one Turn at a time). */
    async function turnIn(principalId: string, chatId: string, running = false): Promise<string> {
      return inTx(principalId, async (client) => {
        const turn = await startActivity(client, workspaceId, {
          kind: 'agent_turn',
          chatId,
          principalId,
        });
        if (!running) await endActivity(client, workspaceId, turn.id, 'completed');
        return turn.id;
      });
    }

    async function propose(
      requesterId: string,
      originatedInTurnId?: string,
      statement = 'keep the stock list current',
    ): Promise<string> {
      const created = await inTx(requesterId, (client) =>
        createGoalRun(client, workspaceId, {
          requesterId,
          proposedBy: requesterId,
          statement,
          plan: { steps: [{ key: 'collect', worker, input: { step: 'collect' } }] },
          budget: BUDGET,
          ...(originatedInTurnId ? { originatedInTurnId } : {}),
        }),
      );
      return created.goalRunId;
    }

    async function confirm(requesterId: string, goalRunId: string): Promise<void> {
      await inTx(requesterId, (client) =>
        confirmGoalRun(client, workspaceId, { goalRunId, revision: 1, confirmedBy: requesterId }),
      );
    }

    /** The `GoalRunUpdated` row `application/goal` wrote for `change`, delivered to the consumer. */
    async function deliverGoalChange(goalRunId: string, change: string): Promise<string> {
      const row = await admin(async (client) => {
        const result = await client.query<{ id: string; payload: GoalRunUpdatedEvent }>(
          `select id, payload from outbox
            where workspace_id = $1 and event_type = 'GoalRunUpdated'
              and payload->>'goalRunId' = $2 and payload->>'change' = $3
            order by id desc limit 1`,
          [workspaceId, goalRunId, change],
        );
        const found = result.rows[0];
        if (!found) throw new Error(`no GoalRunUpdated{${change}} for ${goalRunId}`);
        return found;
      });
      await goals.emit(String(row.id), row.payload);
      return String(row.id);
    }

    const systemMessages = (principalId: string) =>
      inTx(principalId, async (client) => {
        const result = await client.query<MessageRow>(
          `select chat_id, role, content from chat_messages
            where workspace_id = $1 and role = 'system'
            order by chat_id, sequence`,
          [workspaceId],
        );
        return result.rows;
      });

    const goalUpdates = async (principalId: string, goalRunId: string) =>
      (await systemMessages(principalId)).filter(
        (row) => row.content.kind === 'system.goal_update' && row.content.goalRunId === goalRunId,
      );

    const contextKinds = (principalId: string, subjectId: string) =>
      inTx(principalId, async (client) => {
        const result = await client.query<{ kind: string; chat_id: string | null }>(
          `select kind, chat_id from pending_context_items
            where workspace_id = $1 and principal_id = $2 and subject_id = $3
            order by created_at, id`,
          [workspaceId, principalId, subjectId],
        );
        return result.rows;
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
            'go5e2-goal-consumer',
          ]);
          await client.query(
            "insert into principals (workspace_id, id, kind, role, display_name) values ($1, $2, 'human', 'owner', 'owner')",
            [workspaceId, ownerId],
          );
        },
        { skipRoleSwitch: true },
      );
      const proposed = await inTx(ownerId, (client) =>
        proposeWorkerDefinition(client, workspaceId, ownerId, {
          origin: 'human',
          kind: 'worker',
          definition: { systemPrompt: 'You do one step of a goal.' },
        }),
      );
      await inTx(ownerId, (client) =>
        publishWorkerDefinition(client, workspaceId, ownerId, {
          definitionId: proposed.id,
          version: proposed.version,
        }),
      );
      worker = { definitionId: proposed.id, version: proposed.version };
      registerGoalRunUpdatedConsumer(goals, { pool });
      registerTaskUpdatedConsumer(tasks, { pool });
      registerBudgetWarningConsumer(budgets, { pool });
    });

    afterAll(async () => {
      // Leave nothing for another file's kernel to advance.
      await admin(async (client) => {
        await client.query('set local session_replication_role = replica');
        await client.query(
          `update goal_runs set status = 'cancelled', pause_reason = null, paused_by = null,
                  paused_by_authority = null, ended_at = now(), next_tick_at = null
            where workspace_id = $1 and status not in ('completed', 'cancelled', 'failed')`,
          [workspaceId],
        );
      });
      await pool.end();
    });

    it("lands in the chat the goal was proposed from, not the requester's latest; the proposal is no context item, the confirmation is", async () => {
      const requester = await newPrincipal();
      const origin = await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const turnId = await turnIn(requester, origin.id);
      // A newer chat: the default target for anything with no conversation behind it.
      const newer = await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const goalRunId = await propose(requester, turnId);

      await deliverGoalChange(goalRunId, 'propose');
      await confirm(requester, goalRunId);
      await deliverGoalChange(goalRunId, 'confirm');
      // Redelivered, to the same consumer and to a fresh one (a restarted kernel, its in-memory
      // dedupe gone): the same outbox rows write nothing new.
      await deliverGoalChange(goalRunId, 'confirm');
      registerGoalRunUpdatedConsumer(goals, { pool });
      await deliverGoalChange(goalRunId, 'propose');
      await deliverGoalChange(goalRunId, 'confirm');

      const updates = await goalUpdates(requester, goalRunId);
      expect(updates.map((row) => row.chat_id)).toEqual([origin.id, origin.id]);
      expect(updates.map((row) => row.content)).toEqual([
        {
          kind: 'system.goal_update',
          text: `Goal ${goalRunId} was proposed and waits for the requester to confirm it on the Goals page`,
          goalRunId,
          change: 'propose',
          status: 'proposed',
        },
        {
          kind: 'system.goal_update',
          text: `Goal ${goalRunId} was confirmed; its steps are starting`,
          goalRunId,
          change: 'confirm',
          status: 'running',
        },
      ]);
      // The statement is free text a read masks: never copied into the chat.
      expect(JSON.stringify(updates)).not.toContain('keep the stock list current');
      expect(
        (await systemMessages(requester)).filter((row) => row.chat_id === newer.id),
      ).toHaveLength(0);

      expect(await contextKinds(requester, goalRunId)).toEqual([
        { kind: 'goal_update', chat_id: origin.id },
      ]);
      const nextTurn = await turnIn(requester, origin.id, true);
      const leased = await inTx(requester, (client) =>
        leaseContextItemsToTurn(client, workspaceId, requester, {
          turnId: nextTurn,
          chatId: origin.id,
        }),
      );
      await inTx(requester, (client) => endActivity(client, workspaceId, nextTurn, 'completed'));
      expect(leased.tasks).toEqual([updates[1]?.content]);
      expect(leased.pendingApprovals).toEqual([]);
    });

    it("a goal proposed with no conversation behind it goes to the requester's most recent chat", async () => {
      const requester = await newPrincipal();
      await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const latest = await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const goalRunId = await propose(requester);
      await deliverGoalChange(goalRunId, 'propose');
      expect((await goalUpdates(requester, goalRunId)).map((row) => row.chat_id)).toEqual([
        latest.id,
      ]);
    });

    // Legacy 467: not an untitled chat the console lists as 「新对话」.
    it('a requester with no chat yet gets one named after the goal, and keeps it for the next change', async () => {
      const requester = await newPrincipal();
      const goalRunId = await propose(
        requester,
        undefined,
        '  Keep the stock list current\n  and tell me before anything runs out  ',
      );
      await deliverGoalChange(goalRunId, 'propose');
      await confirm(requester, goalRunId);
      await deliverGoalChange(goalRunId, 'confirm');
      const chats = await inTx(requester, (client) => listChats(client, workspaceId, requester));
      // One line, whitespace runs collapsed, cut to the auto-title's 40 characters.
      expect(chats.map((chat) => chat.title)).toEqual(['Keep the stock list current and tell me']);
      expect((await goalUpdates(requester, goalRunId)).map((row) => row.chat_id)).toEqual([
        chats[0]?.id,
        chats[0]?.id,
      ]);
    });

    it('a goal reaching a chat that already exists leaves its title alone', async () => {
      const requester = await newPrincipal();
      const untitled = await inTx(requester, (client) =>
        newChat(client, workspaceId, requester, {}),
      );
      const goalRunId = await propose(requester);
      await deliverGoalChange(goalRunId, 'propose');
      const chats = await inTx(requester, (client) => listChats(client, workspaceId, requester));
      expect(chats.map((chat) => [chat.id, chat.title])).toEqual([[untitled.id, null]]);
    });

    it("a pause says why; an owner's hold and its release say who may resume; a change read after the run moved on keeps only its own status", async () => {
      const requester = await newPrincipal();
      const origin = await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const goalRunId = await propose(requester, await turnIn(requester, origin.id));
      await confirm(requester, goalRunId);
      await inTx(requester, (client) =>
        pauseGoalRun(client, workspaceId, {
          goalRunId,
          actor: { principalId: requester, role: 'member' },
        }),
      );
      // The confirmation's event, consumed only now that the run is paused: it still reads as the
      // confirmation, without the pause's sub-state.
      await deliverGoalChange(goalRunId, 'confirm');
      await deliverGoalChange(goalRunId, 'pause');
      await inTx(ownerId, (client) =>
        pauseGoalRun(client, workspaceId, {
          goalRunId,
          actor: { principalId: ownerId, role: 'owner' },
        }),
      );
      await deliverGoalChange(goalRunId, 'hold');
      await inTx(ownerId, (client) =>
        releaseGoalRunHold(client, workspaceId, {
          goalRunId,
          actor: { principalId: ownerId, role: 'owner' },
        }),
      );
      await deliverGoalChange(goalRunId, 'release_hold');

      const contents = (await goalUpdates(requester, goalRunId)).map((row) => row.content);
      expect(contents).toEqual([
        expect.objectContaining({ change: 'confirm', status: 'running' }),
        {
          kind: 'system.goal_update',
          text: `Goal ${goalRunId} paused: a person asked for it`,
          goalRunId,
          change: 'pause',
          status: 'paused',
          pauseReason: 'requested',
        },
        expect.objectContaining({
          change: 'hold',
          status: 'paused',
          pauseReason: 'requested',
          heldByOwner: true,
        }),
        expect.objectContaining({
          change: 'release_hold',
          status: 'paused',
          pauseReason: 'requested',
        }),
      ]);
      expect(contents[0]).not.toHaveProperty('pauseReason');
      expect(contents[3]).not.toHaveProperty('heldByOwner');
      // Every change but the proposal is the agent's to know.
      expect((await contextKinds(requester, goalRunId)).map((row) => row.kind)).toEqual([
        'goal_update',
        'goal_update',
        'goal_update',
        'goal_update',
      ]);
    });

    it('an event written before `change` existed reads by its status alone', async () => {
      const requester = await newPrincipal();
      const origin = await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const goalRunId = await propose(requester, await turnIn(requester, origin.id));
      await goals.emit(String(9_000_000_000 + Math.floor(Math.random() * 1_000_000)), {
        type: 'GoalRunUpdated',
        workspaceId,
        goalRunId,
        status: 'proposed',
      });
      const [update] = await goalUpdates(requester, goalRunId);
      expect(update?.content).toEqual({
        kind: 'system.goal_update',
        text: `Goal ${goalRunId} is now "proposed"`,
        goalRunId,
        status: 'proposed',
      });
      // Not known to be the proposal: the agent hears of it.
      expect((await contextKinds(requester, goalRunId)).map((row) => row.kind)).toEqual([
        'goal_update',
      ]);
    });

    it("a goal step's Task reports into the goal's chat under its step, with no context item of its own — not even a budget warning", async () => {
      const requester = await newPrincipal();
      const origin = await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const goalRunId = await propose(requester, await turnIn(requester, origin.id));
      await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      await confirm(requester, goalRunId);
      const advanced = await advanceGoalRun(
        { pool, taskRuntime: { pool, privateKey, supervisorClient } },
        { workspaceId, goalRunId, requesterId: requester },
      );
      const [taskId] = advanced.startedTaskIds;
      if (!taskId) throw new Error('the step started no Task');
      const workerRunId = await admin(async (client) => {
        const result = await client.query<{ id: string }>(
          'select id from worker_runs where workspace_id = $1 and task_id = $2',
          [workspaceId, taskId],
        );
        const id = result.rows[0]?.id;
        if (!id) throw new Error(`Task ${taskId} has no WorkerRun`);
        return id;
      });
      await inTx(requester, (client) =>
        completeTaskWithResult(client, workspaceId, requester, taskId, workerRunId, {
          summary: 'collected',
        }),
      );
      const completed = await admin(async (client) => {
        const result = await client.query<{ id: string; payload: TaskUpdatedEvent }>(
          `select id, payload from outbox
            where workspace_id = $1 and event_type = 'TaskUpdated'
              and payload->>'taskId' = $2 and payload->>'status' = 'completed'`,
          [workspaceId, taskId],
        );
        const row = result.rows[0];
        if (!row) throw new Error('expected a TaskUpdated{completed} row');
        return row;
      });
      await tasks.emit(String(completed.id), completed.payload);
      // The step's token budget is carved from the goal's (`application/task/invoke.ts`), so its
      // Task can cross 80% like any other; that is the goal's business, not the agent's.
      await budgets.emit(String(9_000_000_000 + Math.floor(Math.random() * 1_000_000)), {
        type: 'BudgetWarning',
        workspaceId,
        scope: 'task',
        taskId,
        percent: 85,
      });

      const lines = (await systemMessages(requester)).filter(
        (row) => row.content.kind === 'system.task_update' && row.content.taskId === taskId,
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]?.chat_id).toBe(origin.id);
      expect(lines[0]?.content).toMatchObject({
        text: `Goal step "collect": task ${taskId} completed`,
        status: 'completed',
        summary: 'collected',
        goalRunId,
        stepKey: 'collect',
      });
      expect(await contextKinds(requester, taskId)).toEqual([]);
    });

    // CB7 (C-007, #493 on CB7): a goal step's Task that fails is the goal's to act on — its line is
    // written under the step in the goal's chat, and its requester gets no task_failed of it.
    it("a goal step's failed Task is no task_failed notification", async () => {
      const requester = await newPrincipal();
      const origin = await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const goalRunId = await propose(requester, await turnIn(requester, origin.id));
      await confirm(requester, goalRunId);
      const advanced = await advanceGoalRun(
        { pool, taskRuntime: { pool, privateKey, supervisorClient } },
        { workspaceId, goalRunId, requesterId: requester },
      );
      const [taskId] = advanced.startedTaskIds;
      if (!taskId) throw new Error('the step started no Task');
      const workerRunId = await admin(async (client) => {
        const result = await client.query<{ id: string }>(
          'select id from worker_runs where workspace_id = $1 and task_id = $2',
          [workspaceId, taskId],
        );
        const id = result.rows[0]?.id;
        if (!id) throw new Error(`Task ${taskId} has no WorkerRun`);
        return id;
      });
      await inTx(requester, (client) =>
        failTaskForModelRefusal(client, workspaceId, requester, taskId, workerRunId),
      );
      const failed = await admin(async (client) => {
        const result = await client.query<{ id: string; payload: TaskUpdatedEvent }>(
          `select id, payload from outbox
            where workspace_id = $1 and event_type = 'TaskUpdated'
              and payload->>'taskId' = $2 and payload->>'status' = 'failed'`,
          [workspaceId, taskId],
        );
        const row = result.rows[0];
        if (!row) throw new Error('expected a TaskUpdated{failed} row');
        return row;
      });
      await tasks.emit(String(failed.id), failed.payload);

      // The consumer took it: the step's line is in the goal's chat.
      const lines = (await systemMessages(requester)).filter(
        (row) => row.content.kind === 'system.task_update' && row.content.taskId === taskId,
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]?.content).toMatchObject({ status: 'failed', goalRunId, stepKey: 'collect' });
      const notified = await inTx(requester, (client) =>
        listNotifications(client, workspaceId, requester, { kinds: ['task_failed'] }),
      );
      expect(notified.items).toEqual([]);
    });

    // CB7 (C-007): the requester hears that their goal completed, failed, or was paused by someone
    // else — the platform, or an owner holding it — never of their own pause or their own word.
    it("notifies the requester of their goal's end and of a pause not their own", async () => {
      const notes = async (requester: string, goalRunId: string) =>
        (
          await inTx(requester, (client) => listNotifications(client, workspaceId, requester, {}))
        ).items
          .filter((row) => row.subjectId === goalRunId)
          .map((row) => {
            const wire = toWireNotification(row);
            return { kind: wire.kind, data: wire.data };
          });
      const requester = await newPrincipal();
      const origin = await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const running = async () => {
        const goalRunId = await propose(requester, await turnIn(requester, origin.id));
        await confirm(requester, goalRunId);
        return goalRunId;
      };

      // Their own pause: nothing. An owner's hold over it: they hear, and that only an owner lifts it.
      const held = await running();
      await inTx(requester, (client) =>
        pauseGoalRun(client, workspaceId, {
          goalRunId: held,
          actor: { principalId: requester, role: 'member' },
        }),
      );
      await deliverGoalChange(held, 'pause');
      expect(await notes(requester, held)).toEqual([]);
      await inTx(ownerId, (client) =>
        pauseGoalRun(client, workspaceId, {
          goalRunId: held,
          actor: { principalId: ownerId, role: 'owner' },
        }),
      );
      await deliverGoalChange(held, 'hold');
      expect(await notes(requester, held)).toEqual([
        { kind: 'goal_paused', data: { pauseReason: 'requested', held: true } },
      ]);

      // The advancer's own changes, set on the row by hand (the replica role skips the status
      // guard) and delivered as the event the advancer writes with them.
      const settle = async (
        goalRunId: string,
        set: string,
        event: {
          change?: 'pause' | 'complete' | 'report' | 'fail';
          status: 'paused' | 'completed' | 'failed';
        },
      ) => {
        await admin(async (client) => {
          await client.query('set local session_replication_role = replica');
          await client.query(`update goal_runs set ${set} where workspace_id = $1 and id = $2`, [
            workspaceId,
            goalRunId,
          ]);
        });
        await goals.emit(String(9_000_000_000 + Math.floor(Math.random() * 1_000_000)), {
          type: 'GoalRunUpdated',
          workspaceId,
          goalRunId,
          ...event,
        });
      };
      const ended = 'ended_at = now(), next_tick_at = null, pause_reason = null';

      const outOfBudget = await running();
      await settle(outOfBudget, "status = 'paused', pause_reason = 'budget_exhausted'", {
        change: 'pause',
        status: 'paused',
      });
      expect(await notes(requester, outOfBudget)).toEqual([
        { kind: 'goal_paused', data: { pauseReason: 'budget_exhausted', held: false } },
      ]);

      // Written before `change` existed: the status says it ended.
      const verified = await running();
      await settle(
        verified,
        `status = 'completed', outcome = 'achieved', outcome_basis = 'verified_by_check', ${ended}`,
        { status: 'completed' },
      );
      expect(await notes(requester, verified)).toEqual([
        { kind: 'goal_completed', data: { outcome: 'achieved' } },
      ]);

      const onTheirWord = await running();
      await settle(
        onTheirWord,
        `status = 'completed', outcome = 'not_achieved', outcome_basis = 'requester', ${ended}`,
        { change: 'complete', status: 'completed' },
      );
      expect(await notes(requester, onTheirWord)).toEqual([]);

      // C-006 TR3b: a report has no verdict to tell (its report is in its scheduled task's chat) —
      // nor does the same end read by its status alone.
      const reported = await running();
      await settle(
        reported,
        `status = 'completed', trigger_id = gen_random_uuid(), trigger_run_id = gen_random_uuid(),
         read_only = true, ${ended}`,
        { change: 'report', status: 'completed' },
      );
      await settle(reported, "status = 'completed'", { status: 'completed' });
      expect(await notes(requester, reported)).toEqual([]);

      const failed = await running();
      await settle(failed, `status = 'failed', ${ended}`, { change: 'fail', status: 'failed' });
      expect(await notes(requester, failed)).toEqual([{ kind: 'goal_failed', data: {} }]);

      // A pause read after the run moved on (resumed): nothing to say any more.
      const resumed = await running();
      await settle(resumed, "status = 'running'", { change: 'pause', status: 'paused' });
      expect(await notes(requester, resumed)).toEqual([]);
    });

    // Legacy 1065 + 1036: a run whose round waits for the requester alone asks them, once, as a
    // notification; once it no longer waits — confirmed and completed, paused, ended — the platform
    // marks that notification read, as them, and tells their open tabs.
    it('legacy 1065: asks the requester to confirm a goal that waits for their word; marks it read, and says so, once it no longer waits', async () => {
      const requester = await newPrincipal();
      const origin = await inTx(requester, (client) => newChat(client, workspaceId, requester, {}));
      const runtime = { pool, taskRuntime: { pool, privateKey, supervisorClient } };
      const advance = (goalRunId: string) =>
        advanceGoalRun(runtime, { workspaceId, goalRunId, requesterId: requester });
      /** A run of one step and no check the platform makes, run until its round asks. */
      const awaiting = async () => {
        const goalRunId = await propose(requester, await turnIn(requester, origin.id));
        await confirm(requester, goalRunId);
        const [taskId] = (await advance(goalRunId)).startedTaskIds;
        if (!taskId) throw new Error('the step started no Task');
        const workerRunId = await admin(async (client) => {
          const result = await client.query<{ id: string }>(
            'select id from worker_runs where workspace_id = $1 and task_id = $2',
            [workspaceId, taskId],
          );
          return result.rows[0]?.id as string;
        });
        await inTx(requester, (client) =>
          completeTaskWithResult(client, workspaceId, requester, taskId, workerRunId, {
            summary: 'collected',
          }),
        );
        expect(await advance(goalRunId)).toMatchObject({ status: 'verifying' });
        return goalRunId;
      };
      const notes = async (goalRunId: string) =>
        (
          await inTx(requester, (client) => listNotifications(client, workspaceId, requester, {}))
        ).items
          .filter((row) => row.subjectId === goalRunId)
          .map((row) => ({ kind: row.kind, read: row.readAt !== null, id: row.id }));
      const pushed: PrincipalPushEvent[] = [];
      const unsubscribe = subscribeToPrincipalPushEvents(requester, (event) => {
        if (event.type === 'notification.read' || event.type === 'notification.created') {
          pushed.push(event);
        }
      });
      try {
        const confirmed = await awaiting();
        await deliverGoalChange(confirmed, 'ask_confirmation');
        const [asked] = await notes(confirmed);
        expect(asked).toEqual({ kind: 'goal_awaiting_confirmation', read: false, id: asked?.id });
        const updates = await goalUpdates(requester, confirmed);
        expect(updates.at(-1)?.content).toMatchObject({
          change: 'ask_confirmation',
          status: 'verifying',
        });
        // The entry agent hears of it too: the requester may ask it what is left to do.
        expect((await contextKinds(requester, confirmed)).map((row) => row.kind)).toEqual([
          'goal_update',
        ]);

        // The requester confirms; the advance completes the run on their word: no goal_completed
        // (I-NT5), and the ask is read.
        await inTx(requester, (client) =>
          confirmGoalAcceptance(client, workspaceId, {
            goalRunId: confirmed,
            actor: { principalId: requester, role: 'member' },
          }),
        );
        await advance(confirmed);
        pushed.length = 0;
        await deliverGoalChange(confirmed, 'complete');
        expect(await notes(confirmed)).toEqual([
          { kind: 'goal_awaiting_confirmation', read: true, id: asked?.id },
        ]);
        expect(pushed).toEqual([{ type: 'notification.read', ids: [asked?.id] }]);
        // Delivered again, or the ask delivered late: nothing new, nothing pushed.
        pushed.length = 0;
        await goals.emit(String(9_000_000_000 + Math.floor(Math.random() * 1_000_000)), {
          type: 'GoalRunUpdated',
          workspaceId,
          goalRunId: confirmed,
          status: 'verifying',
          change: 'ask_confirmation',
        });
        expect(await notes(confirmed)).toHaveLength(1);
        expect(pushed).toEqual([]);

        // Paused while it waits: the ask is read as the pause is delivered.
        const paused = await awaiting();
        await deliverGoalChange(paused, 'ask_confirmation');
        await inTx(requester, (client) =>
          pauseGoalRun(client, workspaceId, {
            goalRunId: paused,
            actor: { principalId: requester, role: 'member' },
          }),
        );
        await deliverGoalChange(paused, 'pause');
        expect((await notes(paused)).map((row) => [row.kind, row.read])).toEqual([
          ['goal_awaiting_confirmation', true],
        ]);
      } finally {
        unsubscribe();
      }
    });
  },
);
