import {
  TASK_NO_PROGRESS_REASON_VALUES,
  type TaskNoProgressReason,
  type TaskNotContinuedReason,
} from '@nexttime/shared';
import { withWorkspace } from '../../adapters/db/pool.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { readTask } from '../task/index.js';
import type { LinkageDeps } from './deps.js';
import {
  type NotificationRow,
  insertNotification,
  listActiveHumanOwnerIds,
  publishNotifications,
} from './notifications.js';

/**
 * application/linkage/task-chain-consumer: the `TaskNotContinued` outbox consumer (legacy 967
 * stage 3, W3-3c; docs/tool-result-and-budget-design-2026-11-27.md §4.6, 「没有进展」: 链结束，标成需要
 * 人看，通知请求人与所有者).
 *
 * The platform did not continue a top-level delegation. When the reason says its chain went round
 * — the same unfinished items as the segment before (`same_unfinished`), or no gate call and no
 * observed Fact the chain had not made (`no_progress`) — the Task's requester and every active
 * human owner of the workspace get a `task_no_progress` notification about it: the requester
 * because the work they asked for stopped short, the owners because a Worker going round spends
 * the workspace's budget and only they can change what it may spend. Someone who is both hears of
 * it once, as the requester. Every other reason ends a chain as designed (its continuations ran
 * out, its person's authority or a quota refused): the Task's result stands as delivered, with
 * what is left listed, and its `task.not_continued` audit says why — no one is notified.
 *
 * Each notification is written in a transaction scoped to its recipient (linkage 0004's insert
 * policy) and pushed once it commits; `insertNotification` writes nothing for a recipient who is
 * not an active human, and its `(recipient, source_outbox_id)` key makes a redelivered event write
 * nothing twice (I-NT2). The Task is read first with its own id as the inert `principalId`
 * (`tasks` RLS is workspace-only; `task-consumer.ts` has the full reasoning).
 */

type TaskNotContinuedEvent = Extract<DomainEvent, { type: 'TaskNotContinued' }>;

export interface TaskNotContinuedSource {
  subscribe(
    eventType: 'TaskNotContinued',
    consumer: (event: TaskNotContinuedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

function wentRound(reason: TaskNotContinuedReason): reason is TaskNoProgressReason {
  return (TASK_NO_PROGRESS_REASON_VALUES as readonly string[]).includes(reason);
}

/** Registers the `TaskNotContinued` consumer on `dispatcher`. Returns an unsubscribe function. */
export function registerTaskNotContinuedConsumer(
  dispatcher: TaskNotContinuedSource,
  deps: LinkageDeps,
): () => void {
  return dispatcher.subscribe('TaskNotContinued', async (event, meta) => {
    const reason = event.reason;
    if (!wentRound(reason)) return;
    const { workspaceId, taskId } = event;
    const task = await withWorkspace(deps.pool, { workspaceId, principalId: taskId }, (client) =>
      readTask(client, workspaceId, taskId),
    );
    if (!task) return;
    const owners = await withWorkspace(deps.pool, { workspaceId, principalId: taskId }, (client) =>
      listActiveHumanOwnerIds(client, workspaceId),
    );
    const recipients = [task.onBehalfOf, ...owners.filter((id) => id !== task.onBehalfOf)];
    for (const recipientId of recipients) {
      const row: NotificationRow | null = await withWorkspace(
        deps.pool,
        { workspaceId, principalId: recipientId },
        (client) =>
          insertNotification(client, workspaceId, {
            recipientId,
            kind: 'task_no_progress',
            subjectId: taskId,
            data: { reason, requester: recipientId === task.onBehalfOf },
            sourceOutboxId: meta.outboxId,
          }),
      );
      publishNotifications([row]);
    }
  });
}
