import type { NotificationKind } from '@nexttime/shared';
import { currentPrincipalId } from '../../application/chat/index.js';
import {
  type MarkNotificationsReadTarget,
  listNotifications,
  markNotificationsRead,
  toWireNotification,
} from '../../application/linkage/index.js';
import type { CapabilityHandler } from './capability-handler.js';

/**
 * application/gateway/notification-handlers: CB7 (C-007) in-app notifications —
 * `list_notifications` and `mark_notifications_read` (`packages/shared/src/capabilities.ts`'s
 * `notification` group). The store and its rules are `application/linkage/notifications.ts`
 * (migrations/linkage/0004); this file resolves the caller and shapes the wire. Both act on the
 * caller's own notifications only: the transaction is scoped to the caller's principal, and the
 * table's forced RLS shows and lets change no one else's (I-NT1). The per-call AuditRecord is
 * `dispatch.ts`'s, as for every capability.
 */

/** `list_notifications` (human): the caller's notifications, newest first. */
export const listNotificationsHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { unread, kind, limit, cursor } = params as {
    unread?: boolean;
    kind?: NotificationKind | NotificationKind[];
    limit?: number;
    cursor?: string;
  };
  const principalId = await currentPrincipalId(client);
  const page = await listNotifications(client, workspaceId, principalId, {
    unread,
    kinds: kind === undefined ? undefined : Array.isArray(kind) ? kind : [kind],
    limit,
    cursor,
  });
  return {
    result: {
      items: page.items.map(toWireNotification),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(page.truncated ? { truncated: true as const } : {}),
      unread: page.unread,
    },
    resourceType: 'principal',
    resourceId: principalId,
  };
};

/** `mark_notifications_read` (human): marks some of the caller's notifications read, or every one
 *  up to one. Ids that are not the caller's are ignored, never a 404: the answer does not tell
 *  whether someone else's notification exists. */
export const markNotificationsReadHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
) => {
  const { ids, throughId } = params as { ids?: string[]; throughId?: string };
  const principalId = await currentPrincipalId(client);
  const target: MarkNotificationsReadTarget =
    ids !== undefined ? { ids } : { throughId: throughId as string };
  const result = await markNotificationsRead(client, workspaceId, principalId, target);
  return { result, resourceType: 'principal', resourceId: principalId };
};
