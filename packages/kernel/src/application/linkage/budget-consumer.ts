import { withWorkspace } from '../../adapters/db/pool.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { readTask, readTaskGoalStep } from '../task/index.js';
import { resolveTaskChat } from './chat-targets.js';
import type { LinkageDeps } from './deps.js';
import {
  type NotificationRow,
  insertNotification,
  listActiveHumanOwnerIds,
  publishNotifications,
} from './notifications.js';
import { insertPendingContextItem } from './store.js';

/**
 * application/linkage/budget-consumer: the `BudgetWarning` outbox consumer (docs/development-
 * tasks.md S2.11 deliverable 3 "get_entry_context returns ... any budget warning (≥80%)"). Context
 * injection only — `BudgetWarning` is deliberately not one of deliverable 1's three chat-message
 * `kind`s (`system.task_update`/`system.action_pending`/`system.action_update`) nor one of
 * deliverable 2's three WS push frames (`action.pending`/`action.updated`/`task.updated`); it only
 * ever needs to reach the calling entry agent's next `get_entry_context`, not a live chat card.
 *
 * Only `scope: 'task'` warnings carry a `taskId` to attribute to a principal (`packages/shared/src/
 * events.ts`'s `BudgetWarningEvent`). No code path emits a `turn` warning, so it is ignored. A
 * `workspace_daily` warning (`governance/llm-usage`'s `recordUsage`: 80% of the daily token budget,
 * or from M2 of the daily cost quota, named by its `budget`) names no principal — it is the
 * workspace's — so it is no context item; CB7 (C-007) makes it a `budget_warning` notification for
 * each of the workspace's active human owners, the people who can raise the budget or stop what
 * spends it (`notifications.ts`), each written in a transaction scoped to that owner and pushed once
 * it commits. `list_quotas` carries what the workspace spent today beside its daily cost budget
 * (`used`, and `resetsAt`) for the console to show the rest.
 *
 * At-least-once dedupe (lane-4 P1 fix, docs/development-tasks.md): `seenOutboxIds` is only
 * populated *after* the write below has actually committed — see `application/linkage/
 * task-consumer.ts`'s own doc comment for the full rationale (same fix, same reasoning).
 */

type BudgetWarningEvent = Extract<DomainEvent, { type: 'BudgetWarning' }>;

export interface BudgetWarningSource {
  subscribe(
    eventType: 'BudgetWarning',
    consumer: (event: BudgetWarningEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

/** CB7: a `workspace_daily` warning, as a notification for each active human owner. An event
 *  written before M2 names no `budget`; it was the token budget then. */
async function notifyOwners(
  deps: LinkageDeps,
  event: BudgetWarningEvent,
  sourceOutboxId: string,
): Promise<void> {
  const ownerIds = await withWorkspace(
    deps.pool,
    { workspaceId: event.workspaceId, principalId: event.workspaceId },
    (client) => listActiveHumanOwnerIds(client, event.workspaceId),
  );
  for (const ownerId of ownerIds) {
    const row: NotificationRow | null = await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: ownerId },
      (client) =>
        insertNotification(client, event.workspaceId, {
          recipientId: ownerId,
          kind: 'budget_warning',
          subjectId: event.workspaceId,
          data: { budget: event.budget ?? 'workspace_daily_tokens', percent: event.percent },
          sourceOutboxId,
        }),
    );
    publishNotifications([row]);
  }
}

/** Registers the `BudgetWarning` consumer on `dispatcher`. Returns an unsubscribe function. */
export function registerBudgetWarningConsumer(
  dispatcher: BudgetWarningSource,
  deps: LinkageDeps,
): () => void {
  const seenOutboxIds = new Set<string>();

  return dispatcher.subscribe('BudgetWarning', async (event, meta) => {
    if (seenOutboxIds.has(meta.outboxId)) return;
    if (event.scope === 'workspace_daily') {
      await notifyOwners(deps, event, meta.outboxId);
      seenOutboxIds.add(meta.outboxId);
      return;
    }
    if (event.scope !== 'task' || !event.taskId) return;

    const taskId = event.taskId;
    const task = await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: taskId },
      (client) => readTask(client, event.workspaceId, taskId),
    );
    if (!task) return;

    await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: task.onBehalfOf },
      async (client) => {
        // S11 GO5e-2: a goal step's Task spends the goal's budget, not the entry agent's — the
        // goal's own limits stop it (`application/goal`), and the agent hears about the goal from
        // its milestones (`goal-consumer.ts`), never about a Task it did not invoke
        // (`task-consumer.ts` skips its context item the same way).
        if (await readTaskGoalStep(client, event.workspaceId, taskId)) return;
        // R-57 (D-23): the warning belongs to the Task's Chat — the one whose Turn invoked it, the
        // same Chat its outcome message and context item go to (`task-consumer.ts`).
        const chat = await resolveTaskChat(client, event.workspaceId, task);
        await insertPendingContextItem(client, event.workspaceId, {
          principalId: task.onBehalfOf,
          chatId: chat.id,
          kind: 'budget_warning',
          subjectId: taskId,
          payload: {
            taskId,
            percent: event.percent,
            text: `Task ${taskId} has used ${event.percent}% of its token budget`,
          },
          sourceOutboxId: meta.outboxId,
        });
      },
    );

    seenOutboxIds.add(meta.outboxId);
  });
}
