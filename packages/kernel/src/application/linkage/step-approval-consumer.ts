import {
  NOTIFIED_STEP_APPROVAL_STATUS_VALUES,
  type NotifiedStepApprovalStatus,
  type StepApprovalStatus,
} from '@nexttime/shared';
import { withWorkspace } from '../../adapters/db/pool.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import {
  type StepApprovalRow,
  getGoalRun,
  getStepApproval,
  listStepApprovalDeciders,
} from '../goal/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import type { LinkageDeps } from './deps.js';
import {
  type NotificationInput,
  type NotificationRow,
  insertNotification,
  markDecisionNotificationsRead,
  publishNotifications,
  publishNotificationsRead,
} from './notifications.js';

/**
 * application/linkage/step-approval-consumer (GO19a-1,
 * docs/procedure-steps-in-goals-design-2026-12-22.md §12; linkage 0008): the `StepApprovalUpdated`
 * outbox consumer. A checkpoint of a goal is a notification for the people it concerns, about the
 * StepApproval (`subject.type` `step_approval`):
 *
 *   - made → `step_approval_pending` for each person who may decide it as the event is read
 *     (`listStepApprovalDeciders`) — none when it no longer waits by then;
 *   - settled, however it was → each such person's `step_approval_pending` is marked read (legacy
 *     1036), the decider's too should they have lost the right to since; and
 *     `step_approval_decided` for the goal's requester when a person approved or rejected it or its
 *     time ran out — not when they decided it themselves (I-NT5), nor when it was withdrawn: that
 *     is their own cancel or revision.
 *
 * What it asks and why it was rejected stay out of both (I-NT3): `get_step_approval` shows them to
 * whoever may read them. A rejection or an expiry that pauses the goal is a `goal_paused` as well,
 * as every pause of the platform's is — not for a requester who rejected it themselves
 * (`goal-consumer.ts`).
 *
 * `goal_runs` RLS is workspace-only, so the event's goal id stands in for a principal to find the
 * requester; a StepApproval is then read as them, who always may (goal/0028). Every write is scoped
 * to its recipient (linkage 0004's policies) and pushed once it commits; idempotent on the outbox id
 * (I-NT2), `seenOutboxIds` filled only after the last one commits, as every consumer here. A
 * settling is a later outbox row than the making, delivered only once that one's writes have
 * committed (`goal-consumer.ts`), so none it should mark is written after it.
 */

type StepApprovalUpdatedEvent = Extract<DomainEvent, { type: 'StepApprovalUpdated' }>;

export interface StepApprovalUpdatedSource {
  subscribe(
    eventType: 'StepApprovalUpdated',
    consumer: (event: StepApprovalUpdatedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

/** The settled states the requester is notified of (`step_approval_decided`). */
const notified = (status: StepApprovalStatus): status is NotifiedStepApprovalStatus =>
  (NOTIFIED_STEP_APPROVAL_STATUS_VALUES as readonly StepApprovalStatus[]).includes(status);

async function readConcerned(
  deps: LinkageDeps,
  event: StepApprovalUpdatedEvent,
): Promise<{ readonly approval: StepApprovalRow; readonly deciders: readonly string[] } | null> {
  const { workspaceId } = event;
  const goal = await withWorkspace(
    deps.pool,
    { workspaceId, principalId: event.goalRunId },
    (client) => getGoalRun(client, workspaceId, event.goalRunId),
  );
  if (!goal) return null;
  return withWorkspace(deps.pool, { workspaceId, principalId: goal.onBehalfOf }, async (client) => {
    const approval = await getStepApproval(client, workspaceId, event.stepApprovalId);
    if (!approval) return null;
    const deciders = await listStepApprovalDeciders(
      client,
      workspaceId,
      approval.approver,
      approval.requesterId,
    );
    return { approval, deciders };
  });
}

/** Registers the `StepApprovalUpdated` consumer on `dispatcher`. Returns an unsubscribe function. */
export function registerStepApprovalUpdatedConsumer(
  dispatcher: StepApprovalUpdatedSource,
  deps: LinkageDeps,
): () => void {
  const seenOutboxIds = new Set<string>();

  return dispatcher.subscribe('StepApprovalUpdated', async (event, meta) => {
    if (seenOutboxIds.has(meta.outboxId)) return;
    const concerned = await readConcerned(deps, event);
    if (!concerned) return;
    const { approval, deciders } = concerned;
    const { workspaceId } = event;

    const notify = async (input: NotificationInput): Promise<void> => {
      const row: NotificationRow | null = await withWorkspace(
        deps.pool,
        { workspaceId, principalId: input.recipientId },
        (client) => insertNotification(client, workspaceId, input),
      );
      publishNotifications([row]);
    };
    const about = { subjectId: approval.id, sourceOutboxId: meta.outboxId };

    if (event.status === 'pending') {
      if (approval.status === 'pending') {
        for (const recipientId of deciders) {
          await notify({ ...about, recipientId, kind: 'step_approval_pending', data: {} });
        }
      }
    } else {
      const asked = new Set([...deciders, ...(approval.decidedBy ? [approval.decidedBy] : [])]);
      for (const principalId of asked) {
        const ids = await withWorkspace(deps.pool, { workspaceId, principalId }, (client) =>
          markDecisionNotificationsRead(
            client,
            workspaceId,
            principalId,
            'step_approval_pending',
            approval.id,
          ),
        );
        publishNotificationsRead(principalId, ids);
      }
      if (notified(event.status) && approval.decidedBy !== approval.requesterId) {
        await notify({
          ...about,
          recipientId: approval.requesterId,
          kind: 'step_approval_decided',
          data: { status: event.status },
        });
      }
    }
    seenOutboxIds.add(meta.outboxId);
  });
}
