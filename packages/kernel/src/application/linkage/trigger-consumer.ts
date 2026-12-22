import { withWorkspace } from '../../adapters/db/pool.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { type TriggerRow, readTrigger, readTriggerRunWire } from '../trigger/index.js';
import type { LinkageDeps } from './deps.js';
import {
  type NotificationInput,
  type NotificationRow,
  insertNotification,
  publishNotifications,
} from './notifications.js';

/**
 * application/linkage/trigger-consumer (C-006 TR3; docs/console-backend-followup-design-2026-12-03.md
 * §5.12, §5.14; linkage 0005): the `TriggerUpdated` outbox consumer. Each event is one notification
 * for the scheduled task's (Trigger's) creator, about the Trigger (`subject.type` `trigger`):
 *
 *   - `auto_paused` → `trigger_auto_paused` (`pauseReason`) — unless it is no longer paused for
 *     that reason when the event is read: a pause already lifted is no notification, as a goal's
 *     is not (`goal-consumer.ts`);
 *   - `run_skipped` → `trigger_run_skipped` (`skipReason`, read from the run);
 *   - `run_failed` → `trigger_run_failed` (`failure`, read from the run).
 *
 * Which runs make an event is `application/trigger/fire.ts`'s: the first of a row of skips for one
 * reason, a scheduled run that failed to start, the platform's pause — never a run by hand (I-NT5).
 * Written in a transaction scoped to the creator (linkage 0004's insert policy) and pushed once it
 * commits; idempotent on the outbox id (I-NT2), `seenOutboxIds` filled only after the write commits,
 * as every consumer here.
 */

type TriggerUpdatedEvent = Extract<DomainEvent, { type: 'TriggerUpdated' }>;

export interface TriggerUpdatedSource {
  subscribe(
    eventType: 'TriggerUpdated',
    consumer: (event: TriggerUpdatedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

async function triggerNotification(
  deps: LinkageDeps,
  event: TriggerUpdatedEvent,
  sourceOutboxId: string,
): Promise<{ readonly trigger: TriggerRow; readonly input: NotificationInput } | null> {
  // `triggers` / `trigger_runs` RLS is workspace-only: the Trigger's own id stands in for a
  // principal to read them.
  return withWorkspace(
    deps.pool,
    { workspaceId: event.workspaceId, principalId: event.triggerId },
    async (client) => {
      const trigger = await readTrigger(client, event.workspaceId, event.triggerId);
      if (!trigger) return null;
      const base = { recipientId: trigger.createdBy, subjectId: trigger.id, sourceOutboxId };
      if (event.notice === 'auto_paused') {
        if (
          event.pauseReason === undefined ||
          trigger.status !== 'paused' ||
          trigger.pauseReason !== event.pauseReason
        ) {
          return null;
        }
        return {
          trigger,
          input: { ...base, kind: 'trigger_auto_paused', data: { pauseReason: event.pauseReason } },
        };
      }
      const run = await readTriggerRunWire(client, event.workspaceId, event.triggerRunId);
      if (!run) return null;
      if (event.notice === 'run_skipped' && run.skipReason !== null) {
        return {
          trigger,
          input: { ...base, kind: 'trigger_run_skipped', data: { skipReason: run.skipReason } },
        };
      }
      if (event.notice === 'run_failed' && run.failure !== null) {
        return {
          trigger,
          input: { ...base, kind: 'trigger_run_failed', data: { failure: run.failure } },
        };
      }
      return null;
    },
  );
}

/** Registers the `TriggerUpdated` consumer on `dispatcher`. Returns an unsubscribe function. */
export function registerTriggerUpdatedConsumer(
  dispatcher: TriggerUpdatedSource,
  deps: LinkageDeps,
): () => void {
  const seenOutboxIds = new Set<string>();

  return dispatcher.subscribe('TriggerUpdated', async (event, meta) => {
    if (seenOutboxIds.has(meta.outboxId)) return;
    const found = await triggerNotification(deps, event, meta.outboxId);
    if (found) {
      const row: NotificationRow | null = await withWorkspace(
        deps.pool,
        { workspaceId: event.workspaceId, principalId: found.trigger.createdBy },
        (client) => insertNotification(client, event.workspaceId, found.input),
      );
      publishNotifications([row]);
    }
    seenOutboxIds.add(meta.outboxId);
  });
}
