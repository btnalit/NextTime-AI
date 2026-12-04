import { withWorkspace } from '../../adapters/db/pool.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { readTask, readTaskGoalStep } from '../task/index.js';
import { resolveTaskChat } from './chat-targets.js';
import type { LinkageDeps } from './deps.js';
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
 * events.ts`'s `BudgetWarningEvent`). No code path emits a `turn` warning. A `workspace_daily`
 * warning (`governance/llm-usage`'s `recordUsage`: 80% of the daily token budget, or from M2 of the
 * daily cost quota, named by its `budget`) names no principal — it is the workspace's, and which
 * of its people hear of it is not this consumer's call — so both are ignored here rather than
 * guessed at. Until a consumer delivers it, `list_quotas` carries what the workspace spent today
 * beside its daily cost budget (`used`, and `resetsAt`), for the console to show.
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

/** Registers the `BudgetWarning` consumer on `dispatcher`. Returns an unsubscribe function. */
export function registerBudgetWarningConsumer(
  dispatcher: BudgetWarningSource,
  deps: LinkageDeps,
): () => void {
  const seenOutboxIds = new Set<string>();

  return dispatcher.subscribe('BudgetWarning', async (event, meta) => {
    if (seenOutboxIds.has(meta.outboxId)) return;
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
