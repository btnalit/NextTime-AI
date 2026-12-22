import {
  type ActionRequestStatus,
  NOTIFIED_ACTION_REQUEST_DECISION_VALUES,
  type NotifiedActionRequestDecision,
  type SystemMessageContent,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { withWorkspace } from '../../adapters/db/pool.js';
import {
  computeActionRequestHolders,
  getActionRequest,
  readApprovalDecisions,
} from '../../governance/approval/index.js';
import { countSuspectedSecrets } from '../../governance/redaction/index.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import type { ChatRow } from '../chat/index.js';
import {
  insertChatMessage,
  publishChatPushEvent,
  publishPrincipalPushEvent,
} from '../chat/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import {
  resolveActionRequestChat,
  resolveDefaultChat,
  resolveRequesterChat,
} from './chat-targets.js';
import { buildActionPendingContent, buildActionUpdateContent } from './content.js';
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
 * application/linkage/action-request-consumer: the `ActionRequestPending`/`ActionRequestUpdated`
 * outbox consumers (docs/development-tasks.md S2.11 deliverable 1 "on ActionRequestPending → a
 * system message with the card payload into each holder's ... Chat and a status-only system
 * message into the requester's Chat; on ActionRequestUpdated → status update messages"; deliverable
 * 2 "action.pending, action.updated ... pushed to the connected sessions of the principals
 * concerned (holders / requester)"). See `application/linkage/index.ts`'s module doc comment for
 * why this lives here and not in `application/chat` (depcruise forbids chat from importing
 * `governance/approval`, even via its public `getActionRequest`/`computeActionRequestHolders`).
 *
 * Two-phase read/write per target principal, same pattern as `task-consumer.ts` and the
 * established `application/task/reaper.ts` precedent: `action_requests` RLS is workspace-only, so
 * the first read uses `event.actionRequestId` itself as a syntactically-valid, otherwise-inert
 * `principalId` placeholder; every write below re-opens `withWorkspace` scoped to the real target
 * principal, which `chats`/`chat_messages`/`pending_context_items` RLS all require.
 *
 * `pendingApprovals` context injection (`get_entry_context`) targets the *requester*, not "every
 * non-holder" (lane-4 P3 fix, docs/development-tasks.md — see `NOTABLE_UPDATE_STATUSES` sibling
 * decision note below for the previous, narrower rule and why it under-delivered): an entry
 * Handle can never call `approve`/`reject` itself (I11: Handle-channel Approval is a "永不允许存在的
 * 关系", §5.3 item 9), so a holder's own next-turn context has nothing useful to say about an
 * ActionRequest they can only act on through the web queue — *unless* that same principal is also
 * the requester (single-owner workspace: the workspace owner is automatically a holder by I14, and
 * is very often the one who asked the entry agent to do the thing in the first place). The
 * condition below is therefore `principalId === actionRequest.onBehalfOf` ("are you the one
 * blocked on this decision"), not `!isHolder` ("are you not a holder") — the latter silently
 * dropped every context item for exactly the requester-who-is-also-holder case, meaning the entry
 * agent acting for a solo workspace owner never learned via `get_entry_context` what happened to
 * an action it had just asked for. `isHolder` is unaffected by this — it still governs the chat
 * *message* content (`buildActionPendingContent`/`buildActionUpdateContent`'s own card-vs-status
 * rendering) and the WS push shape, both of which are correctly keyed off "can this principal act
 * on it", not "is this principal waiting on it".
 *
 * At-least-once dedupe (lane-4 P1 fix): `seenPendingOutboxIds`/`seenUpdatedOutboxIds` are only
 * populated *after* every target principal's write has committed — never before. See
 * `application/linkage/task-consumer.ts`'s own doc comment for the full rationale (same fix,
 * same reasoning); `insertChatMessage`'s `sourceOutboxId` (migrations/core/
 * 0009_chat_messages_source_outbox_id.sql) additionally makes each target's own message write
 * durably idempotent in its own right, which matters more here than in task-consumer.ts: a
 * mid-fan-out failure (e.g. the second of three holders) must not turn a retry into a duplicate
 * message for the holders that already got theirs.
 *
 * CB7 (C-007): two of these events are also notifications (`notifications.ts`), written in the
 * transaction of the recipient's chat message and pushed once it commits — a holder hears an
 * ActionRequest is waiting for their decision (`action_request_pending`), and the requester hears
 * a person approved or rejected theirs, or it expired undecided (`action_request_decided`). Not the
 * requester's own decision (a solo owner approving what their agent asked: they know), and not one
 * a goal step raised (`stepRunId`): the goal acts on the decision itself, and the person hears of
 * the goal (`goal-consumer.ts`). The other statuses are the platform's (`auto_approved`, `denied`,
 * the execution's own) and stay chat messages only.
 *
 * Legacy 1036: an `action_request_pending` says the request waits for a decision. Once it no longer
 * does — any update delivered here (decided, expired, withdrawn, or what came after) — each
 * target's is marked read in the transaction of their update message, as them (I-NT1), and their
 * tabs are told (`notification.read`) once it commits. Who is a holder is computed again at the
 * update; a person who held it when it was raised and holds it no longer keeps theirs unread until
 * they read it. A Pending delivered after the request was decided (its delivery retried, the
 * update's did not) writes its card but no notification: the request no longer waits. A decision
 * made while the Pending is being delivered leaves no notification unread either: its update is a
 * later outbox row, delivered only once the Pending's writes have committed (the dispatcher's one
 * row at a time, in id order; see `goal-consumer.ts`).
 */

type ActionRequestEventType = 'ActionRequestPending' | 'ActionRequestUpdated';

/**
 * Single *generic* `subscribe<T>` (not two non-generic overloads) — same shape, same reason, as
 * `application/task/reaper.ts`'s own `ActionRequestEventSource` (that module's doc comment has the
 * full explanation) and `application/linkage/index.ts`'s `LinkageEventSource`: a generic method is
 * what stays structurally assignable both *from* a real `OutboxDispatcher`'s own generic
 * `subscribe<T>` and *from* this module's `LinkageEventSource`, which is exactly how this
 * interface is actually used (`registerLinkageConsumers` passes a `LinkageEventSource` in, never
 * an `OutboxDispatcher` directly).
 */
export interface ActionRequestEventSource {
  subscribe<T extends ActionRequestEventType>(
    eventType: T,
    consumer: (
      event: Extract<DomainEvent, { type: T }>,
      meta: OutboxDeliveryMeta,
    ) => Promise<void> | void,
  ): () => void;
}

/** Statuses worth narrating to a human on an already-`pending_approval`-notified ActionRequest —
 *  `proposed`/`policy_evaluated`/`pending_approval` are never independently observable here
 *  (governance/approval/request-action.ts inserts straight to a resolved status in one INSERT, per
 *  its own doc comment) and `executing`/`verified` are internal plumbing, not outcomes (assumption
 *  — see PR body "假设与偏离"). */
const NOTABLE_UPDATE_STATUSES: ReadonlySet<ActionRequestStatus> = new Set([
  'auto_approved',
  'approved',
  'rejected',
  'expired',
  'denied',
  'executed',
  'failed',
  'compensated',
  'withdrawn',
]);

/** The decisions the requester is notified of (`action_request_decided`). */
const NOTIFIED_DECISIONS: ReadonlySet<ActionRequestStatus> = new Set(
  NOTIFIED_ACTION_REQUEST_DECISION_VALUES,
);

async function writeActionMessage(
  deps: LinkageDeps,
  workspaceId: string,
  principalId: string,
  content: SystemMessageContent,
  outboxId: string,
  /** Whether `principalId` should also get a `pending_context_items` row for this event — the
   *  requester (see this module's own doc comment for why "is the requester", not "is not a
   *  holder", is the right condition). `subjectId` is always `actionRequestId`. */
  isRequester: boolean,
  subjectId: string,
  /** Which Chat this message belongs to (leftover 78, docs/STATUS.md §4) — for the original
   *  `system.action_pending` message (there is nothing yet to pin to) `resolveRequesterChat` for
   *  the requester (the Chat of the Task whose Worker raised it, R-57 / D-23) and
   *  `resolveDefaultChat` for a holder; `resolveActionRequestChat` for every later
   *  `system.action_update` message on the same ActionRequest, so they land in whichever Chat the
   *  pending card did. The requester's context item goes to the same Chat. Resolved by the caller
   *  (not here) because the two events need different rules, and both need the same
   *  `withWorkspace`-scoped `client` this function already opens. */
  resolveChat: (client: PoolClient, workspaceId: string, principalId: string) => Promise<ChatRow>,
  /** CB7: the notification `principalId` gets for this event, if any — written in the same
   *  transaction; the caller pushes the returned row once this resolves (committed). */
  notification: NotificationInput | null,
  /** Legacy 1036: whether the request no longer waits — `principalId`'s `action_request_pending`
   *  about it is marked read in the same transaction; the caller pushes the ids once committed. */
  noLongerWaits: boolean,
): Promise<{ readonly notification: NotificationRow | null; readonly readIds: readonly string[] }> {
  return withWorkspace(deps.pool, { workspaceId, principalId }, async (client) => {
    const chat = await resolveChat(client, workspaceId, principalId);
    const message = await insertChatMessage(client, workspaceId, {
      chatId: chat.id,
      turnId: null,
      role: 'system',
      content: content as unknown as Record<string, unknown>,
      sourceOutboxId: outboxId,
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
    if (isRequester) {
      await insertPendingContextItem(client, workspaceId, {
        principalId,
        chatId: chat.id,
        kind: 'action_request_update',
        subjectId,
        payload: content as unknown as Record<string, unknown>,
        sourceOutboxId: outboxId,
      });
    }
    const readIds = noLongerWaits
      ? await markDecisionNotificationsRead(
          client,
          workspaceId,
          principalId,
          'action_request_pending',
          subjectId,
        )
      : [];
    return {
      notification: notification
        ? await insertNotification(client, workspaceId, notification)
        : null,
      readIds,
    };
  });
}

/**
 * The decision the requester is notified of for this update (CB7 `action_request_decided`), or
 * `null`: a status that is not a person's decision or the request's expiry, a request a goal step
 * raised, or a decision the requester made themselves (I-NT5).
 */
async function notifiedDecision(
  deps: LinkageDeps,
  workspaceId: string,
  status: ActionRequestStatus,
  actionRequest: {
    readonly id: string;
    readonly onBehalfOf: string;
    readonly stepRunId: string | null;
    readonly approvalDecisionId: string | null;
  },
): Promise<NotifiedActionRequestDecision | null> {
  if (!NOTIFIED_DECISIONS.has(status) || actionRequest.stepRunId !== null) return null;
  const decisionId = actionRequest.approvalDecisionId;
  if (decisionId !== null) {
    const decisions = await withWorkspace(
      deps.pool,
      { workspaceId, principalId: actionRequest.id },
      (client) => readApprovalDecisions(client, workspaceId, [decisionId]),
    );
    if (decisions.get(decisionId)?.decidedBy === actionRequest.onBehalfOf) return null;
  }
  return status as NotifiedActionRequestDecision;
}

/** Registers both consumers on `dispatcher`. Returns a combined unsubscribe function. */
export function registerActionRequestConsumers(
  dispatcher: ActionRequestEventSource,
  deps: LinkageDeps,
): () => void {
  const seenPendingOutboxIds = new Set<string>();
  const seenUpdatedOutboxIds = new Set<string>();

  const unsubscribePending = dispatcher.subscribe('ActionRequestPending', async (event, meta) => {
    if (seenPendingOutboxIds.has(meta.outboxId)) return;

    const actionRequest = await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: event.actionRequestId },
      (client) => getActionRequest(client, event.workspaceId, event.actionRequestId),
    );
    if (!actionRequest) return;

    const holderIds = new Set(event.holderPrincipalIds);
    const targets = new Set([...holderIds, actionRequest.onBehalfOf]);

    for (const principalId of targets) {
      const isHolder = holderIds.has(principalId);
      const isRequester = principalId === actionRequest.onBehalfOf;

      publishPrincipalPushEvent(principalId, {
        type: 'action.pending',
        actionRequestId: event.actionRequestId,
        gatekeeperId: event.gatekeeperId,
        title: `Approval needed: ${event.actionKindTag}`,
        description: event.resourceScope
          ? `${event.actionKindTag} on ${event.resourceScope} (via ${event.gatekeeperId})`
          : `${event.actionKindTag} (via ${event.gatekeeperId})`,
        actionKind: {
          tag: event.actionKindTag,
          label: event.actionKindTag.replace(/[._-]+/g, ' ').trim(),
        },
        awaitDecision: actionRequest.awaitDecision,
      });

      const content = buildActionPendingContent({
        actionRequestId: event.actionRequestId,
        gatekeeperId: event.gatekeeperId,
        actionKind: event.actionKindTag,
        resourceScope: event.resourceScope,
        blastRadius: actionRequest.blastRadius,
        awaitDecision: actionRequest.awaitDecision,
        isHolder,
        suspectedSecretValues: countSuspectedSecrets(actionRequest.params, { secretFields: true }),
      });
      const { notification } = await writeActionMessage(
        deps,
        event.workspaceId,
        principalId,
        content,
        meta.outboxId,
        isRequester,
        event.actionRequestId,
        isRequester
          ? (client, ws, pid) =>
              resolveRequesterChat(client, ws, pid, actionRequest.parentWorkerRunId)
          : resolveDefaultChat,
        // Legacy 1036: decided before this delivery, it no longer waits.
        isHolder && actionRequest.status === 'pending_approval'
          ? {
              recipientId: principalId,
              kind: 'action_request_pending',
              subjectId: event.actionRequestId,
              data: {},
              sourceOutboxId: meta.outboxId,
            }
          : null,
        false,
      );
      publishNotifications([notification]);
    }

    seenPendingOutboxIds.add(meta.outboxId);
  });

  const unsubscribeUpdated = dispatcher.subscribe('ActionRequestUpdated', async (event, meta) => {
    if (seenUpdatedOutboxIds.has(meta.outboxId)) return;
    if (!NOTABLE_UPDATE_STATUSES.has(event.status)) return;

    const actionRequest = await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: event.actionRequestId },
      (client) => getActionRequest(client, event.workspaceId, event.actionRequestId),
    );
    if (!actionRequest) return;

    const holderIds = new Set(
      await withWorkspace(
        deps.pool,
        { workspaceId: event.workspaceId, principalId: event.actionRequestId },
        (client) =>
          computeActionRequestHolders(client, event.workspaceId, {
            actionKind: actionRequest.actionKind,
            resourceScope: actionRequest.resourceScope,
          }),
      ),
    );
    const targets = new Set([...holderIds, actionRequest.onBehalfOf]);
    const decision = await notifiedDecision(deps, event.workspaceId, event.status, actionRequest);

    for (const principalId of targets) {
      const isHolder = holderIds.has(principalId);
      const isRequester = principalId === actionRequest.onBehalfOf;

      publishPrincipalPushEvent(principalId, {
        type: 'action.updated',
        id: event.actionRequestId,
        status: event.status,
      });

      const content = buildActionUpdateContent({
        actionRequestId: event.actionRequestId,
        actionKind: actionRequest.actionKind,
        status: event.status,
        isHolder,
        failureKind: actionRequest.failureKind,
      });
      const { notification, readIds } = await writeActionMessage(
        deps,
        event.workspaceId,
        principalId,
        content,
        meta.outboxId,
        isRequester,
        event.actionRequestId,
        (client, ws, pid) =>
          resolveActionRequestChat(
            client,
            ws,
            pid,
            event.actionRequestId,
            isRequester ? actionRequest.parentWorkerRunId : null,
          ),
        isRequester && decision
          ? {
              recipientId: principalId,
              kind: 'action_request_decided',
              subjectId: event.actionRequestId,
              data: { status: decision },
              sourceOutboxId: meta.outboxId,
            }
          : null,
        true,
      );
      publishNotifications([notification]);
      publishNotificationsRead(principalId, readIds);
    }

    seenUpdatedOutboxIds.add(meta.outboxId);
  });

  return () => {
    unsubscribePending();
    unsubscribeUpdated();
  };
}
