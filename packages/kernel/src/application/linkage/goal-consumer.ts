import type { GoalRunChange } from '@nexttime/shared';
import { withWorkspace } from '../../adapters/db/pool.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { insertChatMessage, publishChatPushEvent } from '../chat/index.js';
import { type GoalRunRow, getGoalRun, readGoalRunsAwaitingConfirmation } from '../goal/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { resolveGoalChat } from './chat-targets.js';
import { buildGoalUpdateContent } from './content.js';
import type { LinkageDeps } from './deps.js';
import {
  type NotificationInput,
  type NotificationRow,
  insertNotification,
  markDecisionNotificationsRead,
  publishNotifications,
  publishNotificationsRead,
} from './notifications.js';
import { insertPendingContextItem } from './store.js';

/**
 * application/linkage/goal-consumer (S11 GO5e-2; plan §4.14 "对话：发起目标的对话里，里程碑以系统消息
 * 出现（复用 `system.task_update` 的通道），用户不用来回切页面"; §7.2 S1 "对话里出现里程碑消息"): the
 * `GoalRunUpdated` outbox consumer. Every change of a GoalRun becomes one `system.goal_update`
 * message in the goal's chat (`resolveGoalChat`: the chat it was proposed from), pushed to that
 * chat's subscribers; every change but the proposal also becomes a `goal_update` context item for
 * that chat's next Turn, so the entry agent learns that the requester confirmed the goal, that it
 * paused and why, or how it ended — the goal runs without the agent (plan §4.1), and the agent
 * otherwise hears of it only when the user asks and it reads the goal. The proposal is left out:
 * the agent that proposed it already knows, and a goal proposed in the console was not the agent's.
 *
 * Nothing here starts a Turn: a message and a context item wait for the user's next message
 * (§7.2 S1 "期间没有产生新的 `TurnStarted`").
 *
 * Same two-phase read/write and at-least-once dedupe as `task-consumer.ts` (see its doc comment):
 * the first read opens `withWorkspace` with the GoalRun's own id as an inert `principalId`
 * (`goal_runs` RLS is workspace-only); the writes run scoped to the requester, whose chat it is.
 * Both writes are idempotent on the outbox id (`chat_messages.source_outbox_id`,
 * `pending_context_items_dedupe_uidx`), and `seenOutboxIds` is filled only after they commit.
 *
 * CB7 (C-007): three of the changes are also a notification for the requester (`notifications.ts`),
 * written in the same transaction and pushed once it commits — the goal completed, failed, or was
 * paused (`goalNotification`). Not when the requester's own act made the change (I-NT5): their own
 * pause or hold, their own no to a checkpoint (GO19a, `event.actorPrincipalId`), or a completion on
 * their own word (`outcomeBasis: requester`, a paused run they ended). The other changes are the
 * requester's own (confirm, reject, resume, cancel, revise) or the platform's steps on the way
 * (verify, cleanup).
 *
 * Legacy 1065 + 1036: a fourth is a decision only the requester makes — `ask_confirmation`, the
 * advancer telling them, once per stay in `verifying`, that the run waits for their word alone
 * (`goal_awaiting_confirmation`, while it still does). Once the run no longer waits — whatever the
 * change delivered: the completion on their confirmation, a pause, an end, a cancel — that
 * notification is marked read for them in the same transaction, and their tabs are told
 * (`notification.read`) once it commits. Their confirmation itself writes no event; the advance it
 * makes due completes the run, and that change marks it.
 *
 * Why the two transactions leave no ask unread when the requester confirms between them: the
 * dispatcher delivers one outbox row at a time, in id order (`application/outbox/dispatcher.ts`,
 * one kernel process), so the change that ends the wait — written after the ask — is delivered
 * only once the ask's writes have committed, and it marks the ask read. An ask whose delivery
 * fails is retried after the rows behind it and reads the run as it is by then. A second
 * dispatcher would void that order, here and in `action-request-consumer.ts` alike.
 */

type GoalRunUpdatedEvent = Extract<DomainEvent, { type: 'GoalRunUpdated' }>;

export interface GoalRunUpdatedSource {
  subscribe(
    eventType: 'GoalRunUpdated',
    consumer: (event: GoalRunUpdatedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

/** The changes that are not a context item: see the module doc comment. */
const NOT_FOR_THE_AGENT: ReadonlySet<GoalRunChange> = new Set(['propose']);

/**
 * The notification a `GoalRunUpdated` is for the requester, or `null`. Read from the row as it is
 * now, so an event delivered late reads the run's current state: a pause already lifted is no
 * notification. An event written before GO5e-2 has no `change`; its status says whether it ended.
 */
function goalNotification(
  event: GoalRunUpdatedEvent,
  goal: GoalRunRow,
  awaitingConfirmation: boolean,
  sourceOutboxId: string,
): NotificationInput | null {
  const base = { recipientId: goal.onBehalfOf, subjectId: goal.id, sourceOutboxId } as const;
  const change = event.change;
  // Legacy 1065: delivered late, after the run stopped waiting, it asks for nothing.
  if (change === 'ask_confirmation') {
    return awaitingConfirmation ? { ...base, kind: 'goal_awaiting_confirmation', data: {} } : null;
  }
  // C-006 TR3b: a reported run is no notification — its report is in its scheduled task's chat
  // (design §5.8 「结果去向」), and `goal_completed` carries a verdict it does not have.
  if (change === 'report') return null;
  if (change === 'complete' || (change === undefined && event.status === 'completed')) {
    // No verdict: a reported run (goal/0023) whose event predates `change`.
    if (goal.status !== 'completed' || goal.outcome === null) return null;
    if (goal.outcomeBasis === 'requester') return null;
    return { ...base, kind: 'goal_completed', data: { outcome: goal.outcome } };
  }
  if (change === 'fail' || (change === undefined && event.status === 'failed')) {
    if (goal.status !== 'failed') return null;
    return { ...base, kind: 'goal_failed', data: {} };
  }
  if (change === 'pause' || change === 'hold') {
    if (goal.status !== 'paused' || goal.pauseReason === null) return null;
    // `pausedBy` null: the platform paused it (budget, no progress, a decision it needs).
    if (goal.pausedBy === goal.onBehalfOf || event.actorPrincipalId === goal.onBehalfOf) {
      return null;
    }
    return {
      ...base,
      kind: 'goal_paused',
      data: { pauseReason: goal.pauseReason, held: goal.pausedByAuthority === 'owner' },
    };
  }
  return null;
}

/** Registers the `GoalRunUpdated` consumer on `dispatcher`. Returns an unsubscribe function. */
export function registerGoalRunUpdatedConsumer(
  dispatcher: GoalRunUpdatedSource,
  deps: LinkageDeps,
): () => void {
  const seenOutboxIds = new Set<string>();

  return dispatcher.subscribe('GoalRunUpdated', async (event, meta) => {
    if (seenOutboxIds.has(meta.outboxId)) return;

    const read = await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: event.goalRunId },
      async (client) => {
        const run = await getGoalRun(client, event.workspaceId, event.goalRunId);
        if (!run) return null;
        const awaiting = await readGoalRunsAwaitingConfirmation(client, event.workspaceId, [run]);
        return { goal: run, awaitingConfirmation: awaiting.has(run.id) };
      },
    );
    if (!read) return;
    const { goal, awaitingConfirmation } = read;

    const notificationInput = goalNotification(event, goal, awaitingConfirmation, meta.outboxId);
    let notification: NotificationRow | null = null;
    let readIds: readonly string[] = [];
    await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: goal.onBehalfOf },
      async (client) => {
        const chat = await resolveGoalChat(client, event.workspaceId, goal);
        const content = buildGoalUpdateContent({
          goalRunId: goal.id,
          change: event.change,
          status: event.status,
          run: goal,
        });
        const message = await insertChatMessage(client, event.workspaceId, {
          chatId: chat.id,
          turnId: null,
          role: 'system',
          content: content as unknown as Record<string, unknown>,
          sourceOutboxId: meta.outboxId,
        });
        publishChatPushEvent({
          type: 'chat.message',
          chatId: chat.id,
          message: {
            id: message.id,
            role: 'system',
            text: content.text,
            createdAt: message.createdAt.toISOString(),
            sequence: message.sequence,
            kind: content.kind,
            content: content as unknown as Record<string, unknown>,
          },
        });

        if (notificationInput) {
          notification = await insertNotification(client, event.workspaceId, notificationInput);
        }
        // Legacy 1036: no longer waiting for the requester's word — the ask is read.
        if (!awaitingConfirmation) {
          readIds = await markDecisionNotificationsRead(
            client,
            event.workspaceId,
            goal.onBehalfOf,
            'goal_awaiting_confirmation',
            goal.id,
          );
        }

        if (event.change !== undefined && NOT_FOR_THE_AGENT.has(event.change)) return;
        await insertPendingContextItem(client, event.workspaceId, {
          principalId: goal.onBehalfOf,
          chatId: chat.id,
          kind: 'goal_update',
          subjectId: goal.id,
          payload: content as unknown as Record<string, unknown>,
          sourceOutboxId: meta.outboxId,
        });
      },
    );

    publishNotifications([notification]);
    publishNotificationsRead(goal.onBehalfOf, readIds);
    seenOutboxIds.add(meta.outboxId);
  });
}
