import {
  NOTIFICATION_DATA_SCHEMAS,
  NOTIFICATION_KIND_SUBJECT_TYPE,
  NOTIFICATION_KIND_VALUES,
  type NotificationData,
  type NotificationKind,
  type NotificationSubjectType,
  type NotificationWire,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { publishPrincipalPushEvent } from '../chat/index.js';

/**
 * application/linkage/notifications (CB7, C-007): the one read/write path for `notifications`
 * (migrations/linkage/0004_notifications.sql — its header has the invariants I-NT1…I-NT5). The
 * outbox consumers of this module write a row for each person an event concerns
 * (`insertNotification`, in the transaction that writes the event's chat message), push it once
 * the transaction commits (`publishNotifications`), and `list_notifications` /
 * `mark_notifications_read` read and mark the caller's own (`application/gateway/
 * notification-handlers.ts`). Legacy 1036: a notification asking its recipient to decide something
 * is marked read by the consumer that sees its subject no longer waits for them
 * (`markDecisionNotificationsRead`, pushed as `notification.read`).
 *
 * Every function runs in a transaction scoped to the recipient (`withWorkspace` with their
 * principal): RLS is what keeps a call to the caller's own rows, the explicit `recipient_id` in
 * each statement only lets the indexes serve it.
 */

export interface NotificationRow {
  readonly id: string;
  readonly recipientId: string;
  readonly kind: NotificationKind;
  readonly subjectType: NotificationSubjectType;
  readonly subjectId: string;
  readonly data: Record<string, unknown>;
  readonly createdAt: Date;
  readonly readAt: Date | null;
}

interface NotificationDbRow {
  id: string;
  recipient_id: string;
  kind: NotificationKind;
  subject_type: NotificationSubjectType;
  subject_id: string;
  data: Record<string, unknown>;
  created_at: Date;
  read_at: Date | null;
}

const COLUMNS = 'id, recipient_id, kind, subject_type, subject_id, data, created_at, read_at';

function toRow(row: NotificationDbRow): NotificationRow {
  return {
    id: row.id,
    recipientId: row.recipient_id,
    kind: row.kind,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    data: row.data,
    createdAt: row.created_at,
    readAt: row.read_at,
  };
}

/** The wire shape (`NotificationWireSchema`). `kind` decides `subject.type` and the shape of
 *  `data`, both held to it when the row was written (`insertNotification`'s types, linkage 0004's
 *  CHECK). */
export function toWireNotification(row: NotificationRow): NotificationWire {
  return {
    id: row.id,
    kind: row.kind,
    subject: { type: row.subjectType, id: row.subjectId },
    data: row.data,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt ? row.readAt.toISOString() : null,
  } as NotificationWire;
}

/** One notification to write, typed per kind so `data` is the kind's own closed shape (I-NT3). */
export type NotificationInput = {
  [K in NotificationKind]: {
    readonly recipientId: string;
    readonly kind: K;
    readonly subjectId: string;
    readonly data: NotificationData<K>;
    /** `OutboxDeliveryMeta.outboxId` — I-NT2's dedupe key. */
    readonly sourceOutboxId: string;
  };
}[NotificationKind];

/**
 * Writes one notification, unless the recipient is not an active person here — a service or agent
 * Principal, or a disabled one (a removed member is disabled first) — or a row for this event and
 * recipient already exists (a redelivered event, I-NT2). Returns the new row, or `null` when nothing
 * was written; only a new row is pushed (`publishNotifications`), so a redelivery pushes nothing
 * twice.
 *
 * `data` is held to its kind's schema before anything is written (I-NT3: closed values only). One
 * that fails it — a producer that got past its types — is not written and is logged by its kind and
 * the fields at fault, never their values; nothing is thrown, so the event's chat message, in the
 * same transaction, still lands and the event is not redelivered for ever.
 *
 * The caller's transaction must be scoped to `input.recipientId` (linkage 0004's insert policy).
 */
export async function insertNotification(
  client: PoolClient,
  workspaceId: string,
  input: NotificationInput,
): Promise<NotificationRow | null> {
  const data = NOTIFICATION_DATA_SCHEMAS[input.kind].safeParse(input.data);
  if (!data.success) {
    console.warn(
      JSON.stringify({
        event: 'notification.data_refused',
        workspaceId,
        kind: input.kind,
        sourceOutboxId: input.sourceOutboxId,
        problems: data.error.issues.map((issue) => ({
          code: issue.code,
          path: issue.path.map(String),
        })),
      }),
    );
    return null;
  }
  const result = await client.query<NotificationDbRow>(
    `insert into notifications
       (workspace_id, recipient_id, kind, subject_type, subject_id, data, source_outbox_id)
     select $1, p.id, $3, $4, $5, $6::jsonb, $7
       from principals p
      where p.workspace_id = $1 and p.id = $2 and p.kind = 'human' and p.disabled_at is null
     on conflict (workspace_id, recipient_id, source_outbox_id) do nothing
     returning ${COLUMNS}`,
    [
      workspaceId,
      input.recipientId,
      input.kind,
      NOTIFICATION_KIND_SUBJECT_TYPE[input.kind],
      input.subjectId,
      JSON.stringify(data.data),
      input.sourceOutboxId,
    ],
  );
  const row = result.rows[0];
  return row ? toRow(row) : null;
}

/** Pushes each newly written notification to its recipient's connected sessions
 *  (`notification.created`). Call it after the transaction that wrote them has committed: a push
 *  for a row that then rolled back would announce something no read can find. */
export function publishNotifications(rows: readonly (NotificationRow | null)[]): void {
  for (const row of rows) {
    if (!row) continue;
    publishPrincipalPushEvent(row.recipientId, {
      type: 'notification.created',
      notification: toWireNotification(row),
    });
  }
}

/** The kinds that ask their recipient to decide something (legacy 1036): each stays unread only
 *  while its subject still waits for them — 「等你决定」 counts the same thing, and a person should
 *  not find it unread there once nothing waits. */
export type DecisionNotificationKind = Extract<
  NotificationKind,
  'action_request_pending' | 'goal_awaiting_confirmation' | 'step_approval_pending'
>;

/**
 * Legacy 1036: marks `recipientId`'s unread notifications of `kind` about `subjectId` read, now —
 * the producer's call once the subject no longer waits for them (an action request decided or
 * expired, a goal no longer waiting for its requester's word, a checkpoint settled). Idempotent: one already read keeps
 * its first `read_at` (only unread rows are taken; linkage 0004's trigger refuses re-marking), so a
 * redelivered event marks nothing. Returns the ids it marked, for {@link publishNotificationsRead}.
 *
 * Like every write here, the caller's transaction must be scoped to `recipientId` (linkage 0004's
 * mark-read policy, I-NT1): the platform marks a person's row only as that person, never another's.
 */
export async function markDecisionNotificationsRead(
  client: PoolClient,
  workspaceId: string,
  recipientId: string,
  kind: DecisionNotificationKind,
  subjectId: string,
): Promise<readonly string[]> {
  const result = await client.query<{ id: string }>(
    `update notifications set read_at = now()
      where workspace_id = $1 and recipient_id = $2 and kind = $3 and subject_type = $4
        and subject_id = $5 and read_at is null
      returning id`,
    [workspaceId, recipientId, kind, NOTIFICATION_KIND_SUBJECT_TYPE[kind], subjectId],
  );
  return result.rows.map((row) => row.id);
}

/** Tells `recipientId`'s connected sessions which of their notifications the platform marked read
 *  (`notification.read`), so a bell's unread count follows without waiting for a re-read. Call it
 *  after the transaction that marked them has committed; nothing is sent for none. */
export function publishNotificationsRead(recipientId: string, ids: readonly string[]): void {
  if (ids.length === 0) return;
  publishPrincipalPushEvent(recipientId, { type: 'notification.read', ids: [...ids] });
}

/** The workspace's active human owners — who hears of a workspace-wide event (`budget_warning`):
 *  `kind = 'human'`, `role = 'owner'`, not disabled, as `application/gateway/auth.ts`'s
 *  `listActiveHumanOwners` counts them (this module may not import the gateway). */
export async function listActiveHumanOwnerIds(
  client: PoolClient,
  workspaceId: string,
): Promise<readonly string[]> {
  const result = await client.query<{ id: string }>(
    `select id from principals
      where workspace_id = $1 and kind = 'human' and role = 'owner' and disabled_at is null
      order by created_at, id`,
    [workspaceId],
  );
  return result.rows.map((row) => row.id);
}

// -------------------------------------------------------------------------------------------
// Reads and marking (`list_notifications`, `mark_notifications_read`)
// -------------------------------------------------------------------------------------------

/** Same default and ceiling as `list_action_requests` (docs/wire-contract-conventions.md §3). */
export const DEFAULT_NOTIFICATION_LIST_LIMIT = 50;
export const MAX_NOTIFICATION_LIST_LIMIT = 200;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Keyset cursor: the last row's `(createdAt, id)`, opaque on the wire (base64url of
 *  `<iso>|<uuid>`) — the encoding `list_action_requests` uses, a private copy as that one is.
 *  `created_at` is whole milliseconds (linkage 0004), so the ISO string carries it exactly. */
export function encodeNotificationCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString('base64url');
}

/** An unparseable cursor reads as no cursor (the first page), never a 500 — as every list's. */
export function decodeNotificationCursor(
  cursor: string | undefined,
): { readonly createdAt: string; readonly id: string } | null {
  if (!cursor) return null;
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const sepIndex = decoded.lastIndexOf('|');
  if (sepIndex < 0) return null;
  const createdAt = decoded.slice(0, sepIndex);
  const id = decoded.slice(sepIndex + 1);
  if (!createdAt || Number.isNaN(Date.parse(createdAt)) || !UUID_PATTERN.test(id)) return null;
  return { createdAt, id };
}

/**
 * The kinds this release reads. A row of a kind a later release added stays in the table after a
 * rollback; it is left out of every read and count here rather than answered in a shape this
 * release's wire schema does not have.
 */
const KNOWN_KINDS: readonly string[] = NOTIFICATION_KIND_VALUES;

export interface NotificationPage {
  readonly items: readonly NotificationRow[];
  readonly nextCursor?: string;
  readonly truncated?: true;
  readonly unread: number;
}

export async function countUnreadNotifications(
  client: PoolClient,
  workspaceId: string,
  recipientId: string,
): Promise<number> {
  const result = await client.query<{ unread: string }>(
    `select count(*) as unread from notifications
      where workspace_id = $1 and recipient_id = $2 and read_at is null and kind = any($3::text[])`,
    [workspaceId, recipientId, KNOWN_KINDS],
  );
  return Number(result.rows[0]?.unread ?? 0);
}

export async function listNotifications(
  client: PoolClient,
  workspaceId: string,
  recipientId: string,
  options: {
    readonly unread?: boolean;
    readonly kinds?: readonly NotificationKind[];
    readonly limit?: number;
    readonly cursor?: string;
  },
): Promise<NotificationPage> {
  const requested = options.limit ?? DEFAULT_NOTIFICATION_LIST_LIMIT;
  const limit = Math.min(requested, MAX_NOTIFICATION_LIST_LIMIT);
  const cursor = decodeNotificationCursor(options.cursor);
  const kinds = options.kinds?.length ? options.kinds : KNOWN_KINDS;
  const params: unknown[] = [workspaceId, recipientId, kinds, limit + 1];
  let where = 'workspace_id = $1 and recipient_id = $2 and kind = any($3::text[])';
  if (options.unread) where += ' and read_at is null';
  if (cursor) {
    params.push(cursor.createdAt, cursor.id);
    where += ` and (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  const result = await client.query<NotificationDbRow>(
    `select ${COLUMNS} from notifications
      where ${where}
      order by created_at desc, id desc
      limit $4`,
    params,
  );
  const rows = result.rows.map(toRow);
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  const unread = await countUnreadNotifications(client, workspaceId, recipientId);
  return {
    items,
    ...(rows.length > limit && last
      ? { nextCursor: encodeNotificationCursor(last.createdAt, last.id) }
      : {}),
    ...(requested > MAX_NOTIFICATION_LIST_LIMIT ? { truncated: true as const } : {}),
    unread,
  };
}

/** What `mark_notifications_read` names: some ids, or every notification up to one (newest-first
 *  order, so "up to" means that one and every older one). */
export type MarkNotificationsReadTarget =
  | { readonly ids: readonly string[] }
  | { readonly throughId: string };

/**
 * Marks the recipient's unread notifications among `target` read, now. One already read keeps its
 * first `read_at` (the update only takes unread rows; linkage 0004's trigger refuses re-marking),
 * and an id that is not one of theirs — another person's, malformed, unknown — matches nothing:
 * the answer never tells whether it exists. Returns how many changed and how many stay unread.
 */
export async function markNotificationsRead(
  client: PoolClient,
  workspaceId: string,
  recipientId: string,
  target: MarkNotificationsReadTarget,
): Promise<{ readonly marked: number; readonly unread: number }> {
  let marked = 0;
  if ('ids' in target) {
    const ids = [...new Set(target.ids.filter((id) => UUID_PATTERN.test(id)))];
    if (ids.length > 0) {
      const result = await client.query(
        `update notifications set read_at = now()
          where workspace_id = $1 and recipient_id = $2 and id = any($3::uuid[]) and read_at is null`,
        [workspaceId, recipientId, ids],
      );
      marked = result.rowCount ?? 0;
    }
  } else if (UUID_PATTERN.test(target.throughId)) {
    const result = await client.query(
      `update notifications n set read_at = now()
         from notifications through
        where through.workspace_id = $1 and through.recipient_id = $2 and through.id = $3
          and n.workspace_id = $1 and n.recipient_id = $2 and n.read_at is null
          and (n.created_at, n.id) <= (through.created_at, through.id)`,
      [workspaceId, recipientId, target.throughId],
    );
    marked = result.rowCount ?? 0;
  }
  return { marked, unread: await countUnreadNotifications(client, workspaceId, recipientId) };
}
