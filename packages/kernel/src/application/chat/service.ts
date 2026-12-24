import type {
  AttachmentWire,
  ChatAgentKind,
  ToolCallMessageContent,
  TurnStatus,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PresentedCredential, presentedApiKeyId } from '../../governance/capability/index.js';
import { redactedForAudit } from '../../governance/redaction/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import {
  AdminAgentRefused,
  adminAgentRefusal,
  assertAdminAgentAuthority,
  openAdminAgentSession,
} from '../admin-agent/identity.js';
import {
  attachmentIdsOfMessage,
  carryAttachments,
  claimMessageAttachments,
} from '../attachment/service.js';
import type { AttachmentRow } from '../attachment/store.js';
import {
  EvaluationContentWithheldError,
  assertNoSealHold,
  sealWithholds,
} from '../eval-seal/index.js';
import { publishChatPushEvent } from './push.js';
import { enqueueTurnStarted, initialTurnStatus, lockAgentTurns } from './turn-queue.js';

/**
 * application/chat/service: Chat/Turn persistence (design doc §5.1.3 Chat/Turn, §8.1
 * sendChatMessage, §9.2/§9.3 chat capabilities; docs/development-tasks.md S1.4 deliverable 2).
 * `list_chats` / `new_chat` / `send_chat_message` / `stop_agent`'s DB half / `get_chat_history`
 * live here; `application/gateway/handlers.ts` wires each as a `CAPABILITY_HANDLERS` entry
 * (docs/development-tasks.md S1.4: "Register these as CAPABILITY_HANDLERS entries").
 *
 * Caller identity: `CapabilityHandler` (application/gateway/handlers.ts) receives `(client,
 * workspaceId, params)` — no `principalId`. `dispatchCapability` (application/gateway/dispatch.ts)
 * *does* already know it (it is exactly the `on_behalf_of` `withWorkspace()` scoped this
 * transaction's RLS session variables to) but has no channel to hand it to a handler without a
 * signature change outside this task's ownership (docs/development-tasks.md S1.4 ownership: "add
 * handlers only" to gateway/handlers.ts, not dispatch.ts). `currentPrincipalId` below recovers it
 * the same way RLS itself does — reading back the `app.principal_id` session variable dispatch.ts
 * already set (`substrate/ontology`'s `app_principal()` SQL function, migrations/core/
 * 0001_identity.sql) — rather than threading it through a new parameter.
 *
 * Turn creation ordering (§8.1 "K->>K: Turn(Activity) 落库"): `sendChatMessage` starts the Turn
 * *before* inserting the user's own message, not after — the opposite of the task brief's prose
 * order ("inserts the user message, starts the Turn"), because migrations/core/
 * 0008_chat_messages.sql's `turn_id` design deliberately wants the triggering user message to
 * already know its own turn_id (see that migration's own comment). Both still happen inside the
 * *same* transaction dispatch.ts opened (this module never calls `withWorkspace` itself — every
 * exported function here takes an already-open `client`), so a `TurnAlreadyRunning` collision on
 * the partial unique index still rolls back with nothing written, matching the task brief's actual
 * intent ("the partial unique index turns a second concurrent send into a clean error") — the
 * message insert that never gets a chance to run is simply moved from "rolled back" to "never
 * attempted", which is a strict improvement, not a behavior change.
 */

// -------------------------------------------------------------------------------------------
// Errors
// -------------------------------------------------------------------------------------------

/** Thrown when `chatId` does not exist, or exists but is not visible to the calling principal
 *  (RLS-filtered — the two cases are indistinguishable by design, so existence is never leaked to
 *  a non-owner). Maps to a 404-shaped error at every transport this module is reached from. */
export class ChatNotFoundError extends Error {
  constructor(workspaceId: string, chatId: string) {
    super(`Chat not found: workspace ${workspaceId}, id ${chatId}`);
    this.name = 'ChatNotFoundError';
  }
}

/** Thrown by `sendChatMessage` when the Chat already has a Turn that has not ended — running, or
 *  waiting in the queue (legacy 1180). The partial unique indexes
 *  `activities_one_running_turn_per_chat_uidx` (migrations/core/0008_chat_messages.sql) and
 *  `activities_one_open_turn_per_chat_uidx` (0072_turn_queue.sql) are the actual enforcement
 *  mechanism; this error is just what a caught unique-violation on them is translated into (§9.4
 *  "进行中时 send_chat_message 被拒"). */
export class TurnAlreadyRunningError extends Error {
  constructor(chatId: string) {
    super(`chat ${chatId} already has a Turn in progress`);
    this.name = 'TurnAlreadyRunningError';
  }
}

/** Thrown by `sendChatMessage` when the Chat is archived (S6-A, docs/console-completion-plan.md
 *  §4 "Chat 生命周期": archiving only affects list visibility, but an archived Chat takes no new
 *  Turn — restore it first). Enforced here, not only in the console, so an API caller cannot write
 *  into an archived Chat either. Maps to 409 at every transport, like `TurnAlreadyRunningError`. */
export class ChatArchivedError extends Error {
  constructor(chatId: string) {
    super(`chat ${chatId} is archived — unarchive it before sending`);
    this.name = 'ChatArchivedError';
  }
}

/** Either is what a second unfinished Turn of one Chat runs into (a new `running` one both). */
const ONE_TURN_PER_CHAT_CONSTRAINTS = [
  'activities_one_running_turn_per_chat_uidx',
  'activities_one_open_turn_per_chat_uidx',
] as const;

/** Legacy 673: a key already names a message of this Chat that was sent with another text, or by
 *  another person — the call is refused, nothing written. Maps to 409 `idempotency_key_reused`
 *  (`details.messageId`, the message the key names) at every transport. */
export class IdempotencyKeyReusedError extends Error {
  readonly code = 'idempotency_key_reused';
  readonly details: { readonly messageId: string };

  constructor(chatId: string, messageId: string) {
    super(
      `chat ${chatId} already has message ${messageId} sent with this idempotencyKey, with another text or by another person — send a new message with a new key`,
    );
    this.name = 'IdempotencyKeyReusedError';
    this.details = { messageId };
  }
}

/** Legacy 673 (migrations/core/0055): one message per `idempotency_key` in a Chat. */
const CHAT_MESSAGE_IDEMPOTENCY_KEY_CONSTRAINT = 'chat_messages_idempotency_key_uidx';

function isUniqueViolation(err: unknown, constraintName: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; constraint?: unknown };
  return candidate.code === '23505' && candidate.constraint === constraintName;
}

// -------------------------------------------------------------------------------------------
// Row-shaped domain types
// -------------------------------------------------------------------------------------------

export interface ChatRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly ownerPrincipalId: string;
  readonly title: string | null;
  readonly visibility: string;
  readonly createdAt: Date;
  /** S6-A chat lifecycle (migrations/core/0031_chat_archived_at.sql): `null` = active. Archiving
   *  only affects `listChats`'s default filter — every other read of the Chat and its Turns is
   *  unchanged (docs/console-completion-plan.md §4 "归档只影响列表可见性"). */
  readonly archivedAt: Date | null;
  /** S8 W4 (audit C1 "对话行副标题显示 chats.created_at，看起来像很久没动过"): the newest of the
   *  Chat's own `created_at` and its `chat_messages.created_at` (max), so a Chat with today's Turn
   *  reads as "today", not stuck at the instant the row was first created. Read-only projection —
   *  no new column, computed by `listChats`'s own query (a fresh `newChat` row has no messages yet,
   *  so its `lastActivityAt` is simply its own `createdAt`). */
  readonly lastActivityAt: Date;
  /** S8 W4 (audit C1 "状态副标题"): whether this Chat currently has a Turn in `status='running'` —
   *  the same partial unique index `activities_one_running_turn_per_chat_uidx`
   *  (migrations/core/0008_chat_messages.sql) `sendChatMessage` relies on to keep one Turn per
   *  Chat, read back here instead of written anywhere new. */
  readonly hasRunningTurn: boolean;
  /** Legacy 1180: whether this Chat has a Turn in `status='queued'` — waiting for the person's agent
   *  to finish another of their Chats (turn-queue.ts). */
  readonly hasQueuedTurn: boolean;
  /** S11 AA4c (migrations/core/0053): the agent that holds the Chat — `entry`, or a platform
   *  administrator's `admin_agent` (private, in a trial workspace). Never changes. */
  readonly agentKind: ChatAgentKind;
}

export type ChatMessageRole = 'user' | 'assistant' | 'tool' | 'system';

export interface ChatMessageRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly chatId: string;
  readonly turnId: string | null;
  readonly role: ChatMessageRole;
  readonly content: Record<string, unknown>;
  /** `chat_messages.sequence` is `bigint`; mapped to a plain `number` here (see this module's own
   *  doc comment on why — matches `PlatformEventSchema`'s `chat.message.message.sequence:
   *  z.number()`, packages/shared/src/events.ts). Safe well within `Number.MAX_SAFE_INTEGER` for
   *  any real per-chat message count. */
  readonly sequence: number;
  readonly createdAt: Date;
  /** The outbox row this message was produced from (migrations/core/
   *  0009_chat_messages_source_outbox_id.sql) — `null` for a human's own message
   *  (`sendChatMessage`) and for an AgentRuntime-driven assistant/tool message
   *  (`event-sink.ts`), neither of which is outbox-driven. */
  readonly sourceOutboxId: string | null;
}

interface ChatDbRow {
  workspace_id: string;
  id: string;
  owner_principal_id: string;
  title: string | null;
  visibility: string;
  created_at: Date;
  archived_at: Date | null;
  last_activity_at: Date;
  has_running_turn: boolean;
  has_queued_turn: boolean;
  agent_kind: ChatAgentKind;
}

interface ChatMessageDbRow {
  workspace_id: string;
  id: string;
  chat_id: string;
  turn_id: string | null;
  role: string;
  content: Record<string, unknown>;
  sequence: string; // bigint comes back from `pg` as a string
  created_at: Date;
  source_outbox_id: string | null; // bigint comes back from `pg` as a string
}

const CHAT_COLUMNS =
  'workspace_id, id, owner_principal_id, title, visibility, created_at, archived_at, agent_kind';
const CHAT_MESSAGE_COLUMNS =
  'workspace_id, id, chat_id, turn_id, role, content, sequence, created_at, source_outbox_id';
/** `CHAT_MESSAGE_COLUMNS` of a message aliased `m`. */
const CHAT_MESSAGE_COLUMNS_M = CHAT_MESSAGE_COLUMNS.split(', ')
  .map((column) => `m.${column}`)
  .join(', ');

// S8 W4 (audit C1): `last_activity_at`/`has_running_turn` are read-only projections — no new
// column, no new write path — shared by every query below that returns a wire-facing `ChatRow`
// (`listChats`, `requireChatAccess`, `renameChat`, `setChatArchived`), not only `listChats`: a
// splice of a stale `renameChat`/`setChatArchived` result would otherwise silently regress these
// two fields in the console's own cache right after the very write that's supposed to keep it
// current (`chat-lifecycle.ts`'s `spliceChat`). Every call site aliases the source row `c`. The
// unfinished-Turn lookup reuses the exact index `sendChatMessage`'s one-Turn-per-Chat guard
// already maintains (`activities_one_open_turn_per_chat_uidx`, migrations/core/
// 0072_turn_queue.sql), so this is an index-backed lookup, not a new scan pattern.
const CHAT_ACTIVITY_JOIN_SQL = `
  left join lateral (
    select max(cm.created_at) as last_message_at
    from chat_messages cm
    where cm.workspace_id = c.workspace_id and cm.chat_id = c.id
  ) m on true
  left join lateral (
    select a.status
    from activities a
    where a.workspace_id = c.workspace_id and a.chat_id = c.id
      and a.kind = 'agent_turn' and a.status in ('running', 'queued')
    limit 1
  ) r on true`;
const CHAT_ACTIVITY_SELECT_SQL = `coalesce(m.last_message_at, c.created_at) as last_activity_at,
    coalesce(r.status = 'running', false) as has_running_turn,
    coalesce(r.status = 'queued', false) as has_queued_turn`;
const CHAT_COLUMNS_C =
  'c.workspace_id, c.id, c.owner_principal_id, c.title, c.visibility, c.created_at, c.archived_at, c.agent_kind';

function mapChatRow(row: ChatDbRow): ChatRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    ownerPrincipalId: row.owner_principal_id,
    title: row.title,
    visibility: row.visibility,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
    lastActivityAt: row.last_activity_at,
    hasRunningTurn: row.has_running_turn,
    hasQueuedTurn: row.has_queued_turn,
    agentKind: row.agent_kind,
  };
}

function mapChatMessageRow(row: ChatMessageDbRow): ChatMessageRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    chatId: row.chat_id,
    turnId: row.turn_id,
    // `role` is DB-CHECK-constrained (migrations/core/0008_chat_messages.sql) to
    // ChatMessageRole's value set — cast, not re-validated, the same convention
    // substrate/graph/sql-store.ts uses for `epistemic_status`.
    role: row.role as ChatMessageRole,
    content: row.content,
    sequence: Number(row.sequence),
    createdAt: row.created_at,
    sourceOutboxId: row.source_outbox_id,
  };
}

/**
 * Defensive plain-text projection of a `chat_messages.content` blob — S1's minimal content model
 * is `{text: string}` (`application/host-bridge`'s `AgentRuntimeEvent` "message" variant doc
 * comment); anything else round-trips through `JSON.stringify` rather than throwing. Shared by
 * `event-sink.ts` (building a `chat.message` push) and `application/gateway/handlers.ts`'s
 * `get_chat_history` handler (building the wire `text` field for each returned message) so the
 * two never drift on what "the text of a message" means.
 */
export function chatMessageText(content: Record<string, unknown>): string {
  const text = content.text;
  return typeof text === 'string' ? text : JSON.stringify(content);
}

/**
 * Review fix (code-review finding "`chat.message` payload drift"): the top-level `kind` a
 * `chat.message` wire message carries (`ChatMessageEvent.message.kind`, packages/shared/src/
 * events.ts) — `undefined` unless `content` itself has a string `kind` field, which today is true
 * only for the three `role='system'` shapes `application/linkage` writes
 * (`packages/shared/src/chat-message-content.ts`'s `SystemMessageContent` union, always
 * discriminated by its own `kind`). Before this fix, only `application/linkage`'s two system-push
 * call sites derived this field inline (`kind: content.kind`) when publishing a live push;
 * `get_chat_history`/`subscribe_chat` replay (`toWireChatMessage`, application/gateway/
 * handlers.ts) and the user/assistant/tool live-push producers (interfaces/ws/server.ts's
 * `publishSentMessagePush`, this module's own event-sink.ts) never set it at all — so a client
 * that renders a system card by checking `message.kind` (packages/web/src/lib/action-card.ts)
 * worked only for a message that happened to arrive as a live push, not for the same row loaded
 * from history or replayed after reconnect. One helper, used by every producer, closes the drift.
 */
export function chatMessageKind(content: Record<string, unknown>): string | undefined {
  const kind = content.kind;
  return typeof kind === 'string' ? kind : undefined;
}

// -------------------------------------------------------------------------------------------
// currentPrincipalId
// -------------------------------------------------------------------------------------------

/** Reads back the `app.principal_id` RLS session variable `withWorkspace()`/dispatch.ts already
 *  set for this transaction — see this module's own doc comment for why. */
export async function currentPrincipalId(client: PoolClient): Promise<string> {
  const result = await client.query<{ principal_id: string | null }>(
    'select app_principal() as principal_id',
  );
  const principalId = result.rows[0]?.principal_id;
  if (!principalId) {
    throw new Error(
      'currentPrincipalId: app.principal_id session variable is not set on this connection',
    );
  }
  return principalId;
}

// -------------------------------------------------------------------------------------------
// listChats / newChat
// -------------------------------------------------------------------------------------------

export interface ListChatsInput {
  /** S6-A (docs/console-completion-plan.md §5.1 "列表默认隐藏已归档"): `false`/omitted hides rows
   *  with `archived_at` set; `true` returns active and archived rows together (the console's
   *  "已归档" filter). */
  readonly includeArchived?: boolean;
}

export async function listChats(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  input: ListChatsInput = {},
): Promise<readonly ChatRow[]> {
  const result = await client.query<ChatDbRow>(
    `select ${CHAT_COLUMNS_C}, ${CHAT_ACTIVITY_SELECT_SQL}
     from chats c
     ${CHAT_ACTIVITY_JOIN_SQL}
     where c.workspace_id = $1 and c.owner_principal_id = $2
       and ($3::boolean or c.archived_at is null)
     order by c.created_at desc, c.id desc`,
    [workspaceId, principalId, input.includeArchived === true],
  );
  return result.rows.map(mapChatRow);
}

export interface NewChatInput {
  readonly title?: string;
  /** S11 AA4c: `admin_agent` — the caller has already checked the administrator's authority
   *  (application/gateway/handlers.ts); the database refuses one outside a trial workspace (core
   *  0053). */
  readonly agentKind?: ChatAgentKind;
}

export async function newChat(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  input: NewChatInput,
): Promise<ChatRow> {
  // A brand-new Chat has no messages and no Turn yet — `lastActivityAt` is just its own
  // `created_at`, `hasRunningTurn` and `hasQueuedTurn` are always false, all known without a join
  // (see `listChats`'s own comment for why those are computed there instead of stored).
  const result = await client.query<ChatDbRow>(
    `insert into chats (workspace_id, owner_principal_id, title, agent_kind)
     values ($1, $2, $3, $4)
     returning ${CHAT_COLUMNS}, created_at as last_activity_at, false as has_running_turn,
       false as has_queued_turn`,
    [workspaceId, principalId, input.title ?? null, input.agentKind ?? 'entry'],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('newChat: INSERT ... RETURNING produced no row');
  return mapChatRow(row);
}

// -------------------------------------------------------------------------------------------
// requireChatAccess
// -------------------------------------------------------------------------------------------

/** Reads `chats` for `chatId` — RLS (`chats_visibility`, migrations/core/0003_chat.sql) already
 *  confines this to rows visible to the current principal, so "no row" and "not visible" are
 *  indistinguishable, and both throw `ChatNotFoundError`. Every other function in this module that
 *  touches a specific Chat calls this first. */
export async function requireChatAccess(
  client: PoolClient,
  workspaceId: string,
  chatId: string,
): Promise<ChatRow> {
  const result = await client.query<ChatDbRow>(
    `select ${CHAT_COLUMNS_C}, ${CHAT_ACTIVITY_SELECT_SQL}
     from chats c
     ${CHAT_ACTIVITY_JOIN_SQL}
     where c.workspace_id = $1 and c.id = $2`,
    [workspaceId, chatId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new ChatNotFoundError(workspaceId, chatId);
  return mapChatRow(row);
}

/**
 * S11 AA4c (core 0053; the AA4c plan's D4): what an admin agent's Chat asks of its caller beyond
 * RLS. `chats_admin_agent_private` keeps it private, so `requireChatAccess` already shows it to the
 * person who started it and no one else; on top of that:
 *  - `read` (its history, subscribing, stopping its Turn, renaming or archiving it): that person is
 *    still the administrator the agent acted for — a person, enabled, an effective platform
 *    administrator in this enabled trial workspace (`adminAgentRefusal`, the switch left out: with
 *    the agent switched off, what it said stays readable and its Chat can still be tidied up);
 *  - `turn` (a message, which starts a Turn): the full authority check, switch included.
 * Throws {@link AdminAgentRefused}; an entry Chat passes untouched.
 */
export async function assertChatKindAccess(
  client: PoolClient,
  workspaceId: string,
  chat: ChatRow,
  principalId: string,
  mode: 'read' | 'turn',
): Promise<void> {
  if (chat.agentKind !== 'admin_agent') return;
  if (mode === 'turn') {
    await assertAdminAgentAuthority(client, workspaceId, principalId);
    return;
  }
  const refusal = await adminAgentRefusal(client, workspaceId, principalId, true);
  if (refusal !== null) throw new AdminAgentRefused(refusal, principalId);
}

/**
 * Finds the Chat that already holds the current principal's own `system.action_pending` message
 * for `actionRequestId` — leftover 78 (docs/STATUS.md §4): `application/linkage`'s
 * `action-request-consumer.ts` pins every later `system.action_update` message for the same
 * ActionRequest to this Chat, instead of independently re-resolving "the most recently created
 * Chat" (`chat-targets.ts`'s `resolveDefaultChat`) per outbox event — the latter can drift to a
 * *different* Chat if the principal creates a new one between the `ActionRequestPending` and
 * `ActionRequestUpdated` events, landing the update somewhere the pending card never was.
 *
 * Only a Chat `principalId` owns counts (legacy 144). RLS (`chat_messages_visibility`, mirroring
 * `chats_visibility`) shows the caller every `visibility = 'workspace'` Chat too, and the requester
 * and each holder get their own pending card: without the owner check, one holder's update could
 * be pinned into a card another person's shared Chat holds. A `content ->> 'kind'` match is exact
 * (`buildActionPendingContent` always sets it, `content.ts`), so no other message kind can match.
 * Returns `null` when no such message exists (e.g. a pre-fix ActionRequest, or the pending write
 * somehow never landed) — the caller falls back to its own default-chat rule.
 */
export async function findChatIdForActionPending(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  actionRequestId: string,
): Promise<string | null> {
  const result = await client.query<{ chat_id: string }>(
    `select m.chat_id from chat_messages m
     join chats c on c.workspace_id = m.workspace_id and c.id = m.chat_id
     where m.workspace_id = $1
       and c.owner_principal_id = $3
       and m.content ->> 'kind' = 'system.action_pending'
       and m.content ->> 'actionRequestId' = $2
     order by m.created_at desc, m.id desc
     limit 1`,
    [workspaceId, actionRequestId, principalId],
  );
  return result.rows[0]?.chat_id ?? null;
}

// -------------------------------------------------------------------------------------------
// insertChatMessage — the one write path for chat_messages (used by sendChatMessage below for the
// user's own message, and by application/chat's AgentRuntimeEventSink for assistant/tool
// messages).
// -------------------------------------------------------------------------------------------

export interface InsertChatMessageInput {
  readonly chatId: string;
  readonly turnId: string | null;
  readonly role: ChatMessageRole;
  readonly content: Record<string, unknown>;
  /** `OutboxDeliveryMeta.outboxId` (application/outbox/index.ts) when this message is produced by
   *  an outbox consumer (`application/linkage`'s task-consumer.ts / action-request-consumer.ts) —
   *  omitted for a human's own message (`sendChatMessage` below) and for an AgentRuntime-driven
   *  assistant/tool message (`event-sink.ts`), neither of which has an outbox row to key off.
   *  When present, makes this insert durably idempotent against a redelivered outbox row (lane-4
   *  P1 fix — see migrations/core/0009_chat_messages_source_outbox_id.sql's own doc comment): a
   *  second insert attempt for the same `(workspaceId, sourceOutboxId, chatId)` returns the row
   *  already written instead of creating a duplicate. */
  readonly sourceOutboxId?: string;
  /** Legacy 673: the key a person's message was sent with (`sendChatMessage`) —
   *  `chat_messages_idempotency_key_uidx` refuses a second message with it in the Chat. */
  readonly idempotencyKey?: string;
}

/**
 * Inserts one `chat_messages` row, allocating the next `sequence` for `chatId` itself
 * (`coalesce(max(sequence), 0) + 1`, scoped to `(workspace_id, chat_id)` — migrations/core/
 * 0008_chat_messages.sql's own comment on why `sequence` is a plain `bigint`, not a `bigserial`).
 * `pg_advisory_xact_lock(hashtext(chat_id))` serializes concurrent sequence allocation for the
 * *same* chat within this transaction's lifetime (auto-released at COMMIT/ROLLBACK, the same
 * `pg_advisory_xact_lock` convention every migration in this module already uses) — two chats
 * hashing to the same lock key would serialize against each other too, but `hashtext` is a 32-bit
 * hash over a UUID string, so that collision is rare and merely costs a moment's unnecessary
 * blocking, never incorrect data (unlike a lock-free `coalesce(max...)+1`, which could otherwise
 * let two concurrent inserts compute and attempt the same `sequence` for the same chat, one of
 * which would then fail outright on the `unique (workspace_id, chat_id, sequence)` constraint
 * instead of retrying).
 *
 * `input.sourceOutboxId` set: the INSERT carries an `ON CONFLICT ... DO NOTHING` against
 * `chat_messages_source_outbox_dedupe_uidx` (migrations/core/
 * 0009_chat_messages_source_outbox_id.sql), so a redelivered outbox row never produces a second
 * row — a conflict is detected by `RETURNING` producing no row, and the already-written row is
 * read back and returned instead (never an error; the caller cannot tell the two cases apart, nor
 * does it need to — see this function's own idempotency contract above).
 */
export async function insertChatMessage(
  client: PoolClient,
  workspaceId: string,
  input: InsertChatMessageInput,
): Promise<ChatMessageRow> {
  await client.query('select pg_advisory_xact_lock(hashtext($1::text))', [input.chatId]);

  const result = await client.query<ChatMessageDbRow>(
    `insert into chat_messages
       (workspace_id, chat_id, turn_id, role, content, sequence, source_outbox_id, idempotency_key)
     select $1, $2, $3, $4, $5::jsonb,
       coalesce(
         (select max(sequence) from chat_messages where workspace_id = $1 and chat_id = $2),
         0
       ) + 1,
       $6, $7
     on conflict (workspace_id, source_outbox_id, chat_id) where source_outbox_id is not null
       do nothing
     returning ${CHAT_MESSAGE_COLUMNS}`,
    [
      workspaceId,
      input.chatId,
      input.turnId,
      input.role,
      JSON.stringify(input.content),
      input.sourceOutboxId ?? null,
      input.idempotencyKey ?? null,
    ],
  );
  const row = result.rows[0];
  if (row !== undefined) return mapChatMessageRow(row);

  if (input.sourceOutboxId !== undefined) {
    const existing = await client.query<ChatMessageDbRow>(
      `select ${CHAT_MESSAGE_COLUMNS} from chat_messages
       where workspace_id = $1 and chat_id = $2 and source_outbox_id = $3`,
      [workspaceId, input.chatId, input.sourceOutboxId],
    );
    const existingRow = existing.rows[0];
    if (existingRow !== undefined) return mapChatMessageRow(existingRow);
  }
  throw new Error('insertChatMessage: INSERT ... RETURNING produced no row');
}

/**
 * Stores one tool call's record (`role='tool'`, `content` a `ToolCallMessageContent` —
 * application/chat/tool-call-record.ts) on its Turn, under the same per-chat sequence lock as
 * `insertChatMessage`. At most one record per `(turnId, toolCallId)`: a call already recorded for
 * the Turn — a replayed frame, or a `not_finished` record whose end then arrived — inserts nothing
 * and returns `null`, so the first record written stands (the transcript is append-only).
 */
export async function insertToolCallMessage(
  client: PoolClient,
  workspaceId: string,
  input: {
    readonly chatId: string;
    readonly turnId: string;
    readonly content: ToolCallMessageContent;
  },
): Promise<ChatMessageRow | null> {
  await client.query('select pg_advisory_xact_lock(hashtext($1::text))', [input.chatId]);

  const result = await client.query<ChatMessageDbRow>(
    `insert into chat_messages (workspace_id, chat_id, turn_id, role, content, sequence)
     select $1, $2, $3, 'tool', $4::jsonb,
       coalesce(
         (select max(sequence) from chat_messages where workspace_id = $1 and chat_id = $2),
         0
       ) + 1
     where not exists (
       select 1 from chat_messages
       where workspace_id = $1 and chat_id = $2 and turn_id = $3 and role = 'tool'
         and content->>'toolCallId' = $5
     )
     returning ${CHAT_MESSAGE_COLUMNS}`,
    [
      workspaceId,
      input.chatId,
      input.turnId,
      JSON.stringify(input.content),
      input.content.toolCallId,
    ],
  );
  const row = result.rows[0];
  return row === undefined ? null : mapChatMessageRow(row);
}

// -------------------------------------------------------------------------------------------
// sendChatMessage
// -------------------------------------------------------------------------------------------

export interface SendChatMessageInput {
  readonly chatId: string;
  readonly text: string;
  /** Legacy 673: the key the client chose for this message (`send_chat_message.idempotencyKey`). */
  readonly idempotencyKey?: string;
  /** C-005 AT2: the attachments the message carries (`send_chat_message.attachmentIds`). */
  readonly attachmentIds?: readonly string[];
  /** Legacy 1180: the access it is sent with — what the call sending it was authenticated as. */
  readonly sentWith: MessageAccess;
}

/** The sending call's own `web` session and, when it came with one, its API key: never looked up
 *  again as "the person's session now", which a reset since the call was authenticated replaces. */
export interface MessageAccess {
  readonly webSessionId: string;
  readonly credential?: PresentedCredential;
}

export interface SendChatMessageResult {
  readonly message: ChatMessageRow;
  readonly turnId: string;
  /** `false`: the message was sent before with this key, and this call started nothing. */
  readonly changed: boolean;
  /** The Turn's status now: for a message just sent `running`, or `queued` while the person's agent
   *  is on another of their Chats (turn-queue.ts). */
  readonly turnStatus: TurnStatus;
  /** C-005 AT2: the attachments this message now carries, as they read once it is sent — to push
   *  (`chat.attachment`) after the commit. Empty for a message sent again under its key. */
  readonly carriedAttachments: readonly AttachmentWire[];
}

/** The message a key names in a Chat, with who sent it and how its Turn stands now. */
interface MessageOfKey {
  readonly message: ChatMessageRow;
  readonly turnId: string;
  readonly senderId: string | null;
  readonly turnStatus: TurnStatus;
}

async function messageOfKey(
  client: PoolClient,
  workspaceId: string,
  chatId: string,
  idempotencyKey: string,
): Promise<MessageOfKey | null> {
  const result = await client.query<
    ChatMessageDbRow & { sender_id: string | null; turn_status: TurnStatus }
  >(
    `select ${CHAT_MESSAGE_COLUMNS_M}, a.started_by as sender_id, a.status as turn_status
     from chat_messages m
     join activities a on a.workspace_id = m.workspace_id and a.id = m.turn_id
     where m.workspace_id = $1 and m.chat_id = $2 and m.idempotency_key = $3`,
    [workspaceId, chatId, idempotencyKey],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const message = mapChatMessageRow(row);
  return {
    message,
    turnId: message.turnId as string,
    senderId: row.sender_id,
    turnStatus: row.turn_status,
  };
}

/** A send of a message already sent: the same person, the same text and the same attachments
 *  (C-005 AT2: as a set) return it, as it stands; anything else under its key is refused. */
async function resentMessage(
  client: PoolClient,
  workspaceId: string,
  sent: MessageOfKey,
  principalId: string,
  input: SendChatMessageInput,
): Promise<SendChatMessageResult> {
  if (sent.senderId !== principalId || sent.message.content.text !== input.text) {
    throw new IdempotencyKeyReusedError(input.chatId, sent.message.id);
  }
  const carried = await attachmentIdsOfMessage(client, workspaceId, sent.message.id);
  const asked = [...(input.attachmentIds ?? [])].sort();
  if (carried.length !== asked.length || carried.some((id, at) => id !== asked[at])) {
    throw new IdempotencyKeyReusedError(input.chatId, sent.message.id);
  }
  return {
    message: sent.message,
    turnId: sent.turnId,
    changed: false,
    turnStatus: sent.turnStatus,
    carriedAttachments: [],
  };
}

/**
 * §8.1 sendChatMessage: starts the Turn (`activities`, `kind = 'agent_turn'`), inserts the user's
 * message referencing it, and enqueues `TurnStarted` — all in the caller's already-open
 * transaction, and this function never calls an `AgentRuntime` itself (design doc §7.10 "outbox
 * domain events are the coupling mechanism" — `application/host-bridge`'s `TurnStarted` consumer
 * does that, from the outbox, in a separate transaction entirely).
 *
 * Legacy 1180: while the person's agent is on another of their Chats, or another message of theirs
 * already waits for it, the Turn is inserted `queued` and no `TurnStarted` is written yet:
 * turn-queue.ts starts it when its place comes.
 *
 * Legacy 673: with an `idempotencyKey`, a message already sent with it on this Chat is returned
 * (`changed: false`, its Turn's status now) and nothing is started — no Turn, no message, no
 * `TurnStarted`: a send the client gave up on may have reached the kernel after all, and sending it
 * again must not run the request a second time. Only reading the Chat is asked of that call (an
 * admin agent's Chat: `read`), since it starts nothing. Two sends of one key at the same moment both
 * miss the look-up; the one that loses meets the winner's running Turn
 * (`activities_one_running_turn_per_chat_uidx`), or, the winner's Turn already over, the winner's
 * key (`chat_messages_idempotency_key_uidx`), rolls back to before it began its Turn and returns the
 * winner's message.
 */
export async function sendChatMessage(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  input: SendChatMessageInput,
): Promise<SendChatMessageResult> {
  const chat = await requireChatAccess(client, workspaceId, input.chatId);
  if (input.idempotencyKey !== undefined) {
    const sent = await messageOfKey(client, workspaceId, input.chatId, input.idempotencyKey);
    if (sent !== null) {
      await assertChatKindAccess(client, workspaceId, chat, principalId, 'read');
      return resentMessage(client, workspaceId, sent, principalId, input);
    }
  }
  if (chat.archivedAt !== null) throw new ChatArchivedError(input.chatId);
  // S11 AA4c: an admin agent's Chat starts a Turn only while its administrator may act now.
  await assertChatKindAccess(client, workspaceId, chat, principalId, 'turn');
  // S10 E3-2c (legacy 514): a person whose agents the evaluation seal has paused starts no Turn
  // until the workspace owner releases the pause (the dispatch writes the audit row).
  await assertNoSealHold(client, workspaceId, principalId);
  // S10 E3-1c (I-E4): a person's message is the entry agent's prompt — one carrying a suite's
  // canary or a verbatim run of a holdout case's text is refused before anything is saved (the
  // dispatch it came through writes the audit row).
  if (await sealWithholds(client, workspaceId, input.text)) {
    throw new EvaluationContentWithheldError('entry_turn');
  }
  // C-005 AT2 (I-AT3): the attachments it carries, each checked and locked before anything is
  // written (application/attachment `claimMessageAttachments`). An admin agent's Chat takes none:
  // a person uploads only into their own entry Chats' (the upload route), and nothing else
  // makes one this Chat's.
  let attachments: readonly AttachmentRow[] = [];
  if (input.attachmentIds !== undefined && input.attachmentIds.length > 0) {
    try {
      attachments = await claimMessageAttachments(
        client,
        workspaceId,
        principalId,
        input.chatId,
        input.attachmentIds,
      );
    } catch (err) {
      // The same message sent twice at once under its key: the one that waited on the winner's
      // lock sees the attachments carried, and returns the winner's message instead.
      if (
        input.idempotencyKey === undefined ||
        (err as { code?: unknown }).code !== 'attachment_already_sent'
      ) {
        throw err;
      }
      const sent = await messageOfKey(client, workspaceId, input.chatId, input.idempotencyKey);
      if (sent === null) throw err;
      return resentMessage(client, workspaceId, sent, principalId, input);
    }
  }

  const idempotencyKey = input.idempotencyKey;
  if (idempotencyKey === undefined) {
    return startTurn(client, workspaceId, principalId, chat, input, attachments);
  }
  await client.query('SAVEPOINT send_chat_message_turn');
  try {
    const started = await startTurn(client, workspaceId, principalId, chat, input, attachments);
    await client.query('RELEASE SAVEPOINT send_chat_message_turn');
    return started;
  } catch (err) {
    if (
      !(err instanceof TurnAlreadyRunningError) &&
      !isUniqueViolation(err, CHAT_MESSAGE_IDEMPOTENCY_KEY_CONSTRAINT)
    ) {
      throw err;
    }
    await client.query('ROLLBACK TO SAVEPOINT send_chat_message_turn');
    // This look-up sees the winner's message because the transaction runs at READ COMMITTED (the
    // database default; nothing in the kernel raises it): each statement takes a new snapshot,
    // and the conflict above was only raised once the winner had committed. Under REPEATABLE READ
    // the snapshot taken before the wait would still miss it, and the send would be refused.
    const sent = await messageOfKey(client, workspaceId, input.chatId, idempotencyKey);
    // A running Turn of another message: refused as before. The key's own index cannot conflict
    // with no message holding the key — not finding it would contradict the violation.
    if (sent === null) throw err;
    return resentMessage(client, workspaceId, sent, principalId, input);
  }
}

/** The new Turn and the message that starts it (`sendChatMessage`, its checks passed). */
async function startTurn(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  chat: ChatRow,
  input: SendChatMessageInput,
  attachments: readonly AttachmentRow[],
): Promise<SendChatMessageResult> {
  // S11 AA4c: an admin agent's Turn runs in the administrator's admin container, never the entry
  // one. It runs under the person's `admin_agent` session in this trial workspace (the one every
  // admin Chat of theirs here shares, opened if none is live), and the Turn records it when it
  // starts (core 0052: `sessionKind` / `sessionId` are written once): what the session does — model
  // calls, egress — is attributed to the Turn of that session only
  // (application/host-bridge/turn-attribution.ts), never to an entry Turn running beside it.
  //
  // leftover 64 / legacy 1074 site 14: sending takes no part in `roll_entry_containers`. An entry
  // Turn started while the person's container is being stopped is kept from it at delivery
  // (host-bridge/turn-started-consumer.ts tries the rolling lock first), not here: nothing waits
  // on the stop with this transaction open.
  //
  // Legacy 1180: an entry Turn records the person's `web` session it was sent in instead
  // (`sentInSessionId`), and the API key it came with, by its id (`sentWithApiKeyId`). The runtime
  // issues the Turn's Handle only while that session is not revoked and that key still theirs,
  // however long the message waited (`ensureEntryHandle`, host-bridge/agent-host-runtime.ts): a
  // password reset, a disable, a removed membership or a replaced key takes back what was sent
  // before it. A role change leaves `web` sessions alone, and the Turn starts with the new role.
  const adminSessionId =
    chat.agentKind === 'admin_agent'
      ? await openAdminAgentSession(client, workspaceId, principalId)
      : undefined;
  const { webSessionId, credential } = input.sentWith;

  const agent = {
    workspaceId,
    principalId,
    agentKind: adminSessionId === undefined ? 'entry' : 'admin_agent',
  } as const;
  await lockAgentTurns(client, agent);
  const turnStatus = await initialTurnStatus(client, agent);

  let turnId: string;
  try {
    const turn = await startActivity(client, workspaceId, {
      kind: 'agent_turn',
      chatId: input.chatId,
      principalId,
      status: turnStatus,
      metadata: {
        ...(adminSessionId === undefined
          ? {
              sentInSessionId: webSessionId,
              ...(credential?.kind === 'api_key'
                ? { sentWithApiKeyId: await presentedApiKeyId(client, workspaceId, credential) }
                : {}),
            }
          : { sessionKind: 'admin_agent', sessionId: adminSessionId }),
        startAttempt: turnStatus === 'running' ? 1 : 0,
      },
    });
    turnId = turn.id;
  } catch (err) {
    if (ONE_TURN_PER_CHAT_CONSTRAINTS.some((name) => isUniqueViolation(err, name))) {
      throw new TurnAlreadyRunningError(input.chatId);
    }
    throw err;
  }

  const message = await insertChatMessage(client, workspaceId, {
    chatId: input.chatId,
    turnId,
    role: 'user',
    content: { text: input.text },
    ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
  });

  const carriedAttachments = await carryAttachments(client, workspaceId, attachments, message.id);

  if (chat.title === null) {
    await autoTitleChat(client, workspaceId, input.chatId, input.text);
  }

  if (turnStatus === 'running') {
    await enqueueTurnStarted(client, {
      workspaceId,
      chatId: input.chatId,
      turnId,
      principalId,
      chatMessageId: message.id,
      startAttempt: 1,
      ...(adminSessionId === undefined ? {} : { adminSessionId }),
    });
  }

  return { message, turnId, changed: true, turnStatus, carriedAttachments };
}

// -------------------------------------------------------------------------------------------
// S6-A chat lifecycle (docs/console-completion-plan.md §4 "Chat 生命周期", §5.1, §6): auto-title
// on the first user message, `rename_chat`, `archive_chat` / `unarchive_chat`. Each change here
// also appends its own domain audit row (`chat.rename` / `chat.archive` / `chat.unarchive`) —
// dispatch.ts's per-capability row documents the API call, this one the Chat transition, the
// same two-row discipline governance/approval's transition-log.ts follows — and pushes
// `chat.metadata` so a client with the chat open (or the chat list) learns the new title /
// archived state without a reload (the same in-process push turn-recovery.ts uses for
// `turnStatus`). A call that changes nothing (the same title again, archiving an archived Chat,
// unarchiving an active one) records no transition: dispatch.ts's row still documents the call,
// but there is no domain row and no push (legacy 665; capability-matrix.yaml `repeat: idempotent`).
// Ownership (own Chat; owner may archive others') is the *handler's* check
// (application/gateway/handlers.ts) — this module only ever sees a Chat RLS already showed the
// caller (`requireChatAccess`), and it never widens that.
// -------------------------------------------------------------------------------------------

/** docs/console-completion-plan.md §4 "title 在第一条用户消息落库时自动生成（截断）", §5.1 "前 40 字". */
export const CHAT_AUTO_TITLE_MAX_CHARS = 40;
/** `rename_chat`'s own ceiling (packages/shared/src/capabilities.ts `rename_chat.paramsSchema`). */
export const CHAT_TITLE_MAX_CHARS = 200;

/**
 * One line, trimmed, inner whitespace runs collapsed to a single space, cut to `maxChars` *code
 * points* (`Array.from`, so a CJK character or an emoji counts as one and is never split in the
 * middle of a surrogate pair). Returns `null` when nothing printable is left — the caller then
 * leaves the title untouched rather than writing an empty string.
 */
export function normalizeChatTitle(text: string, maxChars: number): string | null {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return null;
  const chars = Array.from(collapsed);
  return chars.length <= maxChars ? collapsed : chars.slice(0, maxChars).join('').trimEnd();
}

/**
 * Auto-title: `chats.title` was null when the caller's `sendChatMessage` read the row, so the
 * first `CHAT_AUTO_TITLE_MAX_CHARS` of this (first) user message become the title. The
 * `title is null` predicate is load-bearing — it is what makes `rename_chat` (and `new_chat`'s
 * explicit `title`) win forever: a concurrent or earlier rename means 0 rows updated, never an
 * overwrite. No audit row of its own (it is part of the `send_chat_message` call dispatch.ts
 * already audits, and it carries no decision by a human); the `chat.metadata` push tells a live
 * client the list entry's title changed.
 */
async function autoTitleChat(
  client: PoolClient,
  workspaceId: string,
  chatId: string,
  firstMessageText: string,
): Promise<void> {
  const title = normalizeChatTitle(firstMessageText, CHAT_AUTO_TITLE_MAX_CHARS);
  if (title === null) return;
  const result = await client.query<{ title: string }>(
    `update chats set title = $3
     where workspace_id = $1 and id = $2 and title is null
     returning title`,
    [workspaceId, chatId, title],
  );
  if (result.rows[0] !== undefined) {
    publishChatPushEvent({ type: 'chat.metadata', chatId, metadata: { title } });
  }
}

/** Legacy 665: the Chat's title and archived state as they stand, row-locked until the
 *  transaction ends, so a rename or (un)archive compares against the state its own update replaces
 *  — not one a concurrent call has since changed (an unlocked read could see "A", miss a rename to
 *  "B", and then take a rename back to "A" for no change). Throws `ChatNotFoundError` when RLS
 *  hides the row, as `requireChatAccess` does. */
async function lockChatState(
  client: PoolClient,
  workspaceId: string,
  chatId: string,
): Promise<{ readonly title: string | null; readonly archivedAt: Date | null }> {
  const result = await client.query<{ title: string | null; archived_at: Date | null }>(
    'select title, archived_at from chats where workspace_id = $1 and id = $2 for update',
    [workspaceId, chatId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new ChatNotFoundError(workspaceId, chatId);
  return { title: row.title, archivedAt: row.archived_at };
}

export interface RenameChatInput {
  readonly chatId: string;
  /** Raw title as the caller sent it — normalized here (`normalizeChatTitle`,
   *  `CHAT_TITLE_MAX_CHARS`). The capability's `paramsSchema` already guarantees at least one
   *  non-whitespace character, so normalization never yields `null` for a dispatched call. */
  readonly title: string;
  readonly actorPrincipalId: string;
}

/** `rename_chat` — writes `chats.title` unconditionally (a rename always wins over the auto-title,
 *  see `autoTitleChat`), audits `chat.rename` with the before/after pair, pushes `chat.metadata`;
 *  the same title again (after normalization) does neither (legacy 665). Throws
 *  `ChatNotFoundError` when RLS hides the row (the handler has already done the ownership check on
 *  the row it read, so this can only be a race with a concurrent delete). */
export async function renameChat(
  client: PoolClient,
  workspaceId: string,
  input: RenameChatInput,
): Promise<ChatRow> {
  const title = normalizeChatTitle(input.title, CHAT_TITLE_MAX_CHARS);
  if (title === null) {
    throw new Error(
      'renameChat: title is blank after normalization (paramsSchema should refuse it)',
    );
  }
  const before = await lockChatState(client, workspaceId, input.chatId);
  // Wrapped in a CTE (`updated`, aliased `c`) rather than a plain `UPDATE ... RETURNING` — Postgres
  // has no `RETURNING ... FROM` to join against `chat_messages`/`activities` directly, and the
  // console splices this result straight into its own `list_chats` cache (`chat-lifecycle.ts`'s
  // `spliceChat`), so `last_activity_at`/`has_running_turn` must be as current here as they are in
  // `listChats` (see `CHAT_ACTIVITY_JOIN_SQL`'s own comment).
  const result = await client.query<ChatDbRow>(
    `with updated as (
       update chats set title = $3
       where workspace_id = $1 and id = $2
       returning ${CHAT_COLUMNS}
     )
     select ${CHAT_COLUMNS_C}, ${CHAT_ACTIVITY_SELECT_SQL}
     from updated c
     ${CHAT_ACTIVITY_JOIN_SQL}`,
    [workspaceId, input.chatId, title],
  );
  const row = result.rows[0];
  if (row === undefined) throw new ChatNotFoundError(workspaceId, input.chatId);
  const updated = mapChatRow(row);
  if (updated.title === before.title) return updated;

  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: input.actorPrincipalId,
    action: 'chat.rename',
    resourceType: 'chat',
    resourceId: updated.id,
    // The audit copy, like the dispatch row's `params.title`; the Chat keeps its title as written.
    payload: redactedForAudit({ from: before.title, to: updated.title }),
  });
  publishChatPushEvent({
    type: 'chat.metadata',
    chatId: updated.id,
    metadata: { title: updated.title },
  });
  return updated;
}

export interface SetChatArchivedInput {
  readonly chatId: string;
  /** `true` = `archive_chat` (sets `archived_at = now()` if not already set), `false` =
   *  `unarchive_chat` (clears it). Both idempotent: re-archiving keeps the original timestamp,
   *  re-activating an active chat is a no-op — neither writes a domain row or pushes (legacy 665;
   *  dispatch.ts's row still records that the caller asked). */
  readonly archived: boolean;
  readonly actorPrincipalId: string;
}

/** `archive_chat` / `unarchive_chat` (docs/console-completion-plan.md §4 `active ↔ archived`):
 *  visibility-only — nothing about the Chat's Turns, messages or provenance changes. Audits
 *  `chat.archive` / `chat.unarchive`, pushes `chat.metadata {archivedAt}` — when the state changed. */
export async function setChatArchived(
  client: PoolClient,
  workspaceId: string,
  input: SetChatArchivedInput,
): Promise<ChatRow> {
  const before = await lockChatState(client, workspaceId, input.chatId);
  // See `renameChat`'s own comment on the CTE wrapper: same reason (splice target, needs current
  // `last_activity_at`/`has_running_turn`), same shape.
  const result = await client.query<ChatDbRow>(
    input.archived
      ? `with updated as (
           update chats set archived_at = coalesce(archived_at, now())
           where workspace_id = $1 and id = $2
           returning ${CHAT_COLUMNS}
         )
         select ${CHAT_COLUMNS_C}, ${CHAT_ACTIVITY_SELECT_SQL}
         from updated c
         ${CHAT_ACTIVITY_JOIN_SQL}`
      : `with updated as (
           update chats set archived_at = null
           where workspace_id = $1 and id = $2
           returning ${CHAT_COLUMNS}
         )
         select ${CHAT_COLUMNS_C}, ${CHAT_ACTIVITY_SELECT_SQL}
         from updated c
         ${CHAT_ACTIVITY_JOIN_SQL}`,
    [workspaceId, input.chatId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new ChatNotFoundError(workspaceId, input.chatId);
  const updated = mapChatRow(row);
  const archivedAt = updated.archivedAt ? updated.archivedAt.toISOString() : null;
  if ((before.archivedAt !== null) === input.archived) return updated;

  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: input.actorPrincipalId,
    action: input.archived ? 'chat.archive' : 'chat.unarchive',
    resourceType: 'chat',
    resourceId: updated.id,
    payload: { ownerPrincipalId: updated.ownerPrincipalId, archivedAt },
  });
  publishChatPushEvent({
    type: 'chat.metadata',
    chatId: updated.id,
    metadata: { archivedAt },
  });
  return updated;
}

// -------------------------------------------------------------------------------------------
// findOpenTurn — used by stopAgent (application/gateway/handlers.ts, which also owns the
// AgentRuntime.stopTurn call — see that file's doc comment for why the runtime dependency lives
// there and not in this module).
// -------------------------------------------------------------------------------------------

export interface OpenTurn {
  readonly id: string;
  readonly status: 'queued' | 'running';
}

/** The Chat's Turn that has not ended, its row locked: a queued Turn about to start waits for the
 *  caller (or the caller sees it `running`), so a stop never ends one as queued that the runtime
 *  has just been given. */
export async function findOpenTurn(
  client: PoolClient,
  workspaceId: string,
  chatId: string,
): Promise<OpenTurn | null> {
  const result = await client.query<OpenTurn>(
    `select id, status from activities
     where workspace_id = $1 and chat_id = $2 and kind = 'agent_turn'
       and status in ('running', 'queued')
     for update`,
    [workspaceId, chatId],
  );
  return result.rows[0] ?? null;
}

// -------------------------------------------------------------------------------------------
// getChatHistory
// -------------------------------------------------------------------------------------------

export const DEFAULT_CHAT_HISTORY_LIMIT = 50;

export interface GetChatHistoryInput {
  readonly chatId: string;
  /** The `sequence` cursor to page after — every message with `sequence > cursor` is a candidate
   *  (matches `subscribe_chat`'s `startAfter`, packages/shared/src/capabilities.ts). Omitted (or
   *  `"0"`) starts from the beginning. */
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ChatHistoryPage {
  readonly messages: readonly ChatMessageRow[];
  /** Present only when a full page was returned — a caller that gets fewer than `limit` messages
   *  back has reached the end of the currently-persisted history. */
  readonly nextCursor?: string;
}

/** Parses a cursor string into a finite, non-negative sequence number; `undefined`/empty parses
 *  to `0` (the beginning). Never throws on a malformed cursor — treats it as `0` instead, since a
 *  bad cursor should degrade to "start over", not fail the whole call. */
function parseCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const parsed = Number(cursor);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export async function getChatHistory(
  client: PoolClient,
  workspaceId: string,
  input: GetChatHistoryInput,
): Promise<ChatHistoryPage> {
  await requireChatAccess(client, workspaceId, input.chatId);

  const cursor = parseCursor(input.cursor);
  const limit = input.limit ?? DEFAULT_CHAT_HISTORY_LIMIT;

  const result = await client.query<ChatMessageDbRow>(
    `select ${CHAT_MESSAGE_COLUMNS} from chat_messages
     where workspace_id = $1 and chat_id = $2 and sequence > $3
     order by sequence asc
     limit $4`,
    [workspaceId, input.chatId, cursor, limit],
  );
  const messages = result.rows.map(mapChatMessageRow);
  const last = messages.at(-1);
  const nextCursor = messages.length === limit && last ? String(last.sequence) : undefined;

  return nextCursor === undefined ? { messages } : { messages, nextCursor };
}

// -------------------------------------------------------------------------------------------
// Turn tool calls (legacy 255)
// -------------------------------------------------------------------------------------------

/** The most tool-call records `getTurnToolCalls` returns for one Turn. */
export const MAX_TURN_TOOL_CALLS = 100;

/** The Chat an agent Turn ran in: `activities.chat_id` of an Activity of kind `agent_turn`, under
 *  RLS (`activities_visibility` mirrors `chats_visibility`). `null` when `activityId` is not such
 *  an Activity the caller can see. */
export async function findTurnChatId(
  client: PoolClient,
  workspaceId: string,
  activityId: string,
): Promise<string | null> {
  const result = await client.query<{ chat_id: string | null }>(
    `select chat_id from activities
     where workspace_id = $1 and id = $2 and kind = 'agent_turn'`,
    [workspaceId, activityId],
  );
  return result.rows[0]?.chat_id ?? null;
}

/**
 * Legacy 255: the tool-call records stored for one Turn (`role='tool'`, `insertToolCallMessage`),
 * oldest first, at most `limit` (`truncated` when there are more). The rows are read as
 * `getChatHistory` reads them — the same Chat access check first, RLS on `chat_messages` — and
 * returned as stored: they were redacted when written. The (chat, turn) pair is matched on the
 * `(workspace_id, chat_id, sequence)` index; a Turn's rows all live in its own Chat.
 */
export async function getTurnToolCalls(
  client: PoolClient,
  workspaceId: string,
  input: { readonly chatId: string; readonly turnId: string; readonly limit?: number },
): Promise<{ readonly messages: readonly ChatMessageRow[]; readonly truncated: boolean }> {
  await requireChatAccess(client, workspaceId, input.chatId);
  const limit = input.limit ?? MAX_TURN_TOOL_CALLS;
  const result = await client.query<ChatMessageDbRow>(
    `select ${CHAT_MESSAGE_COLUMNS} from chat_messages
     where workspace_id = $1 and chat_id = $2 and turn_id = $3 and role = 'tool'
     order by sequence asc
     limit $4`,
    [workspaceId, input.chatId, input.turnId, limit + 1],
  );
  const rows = result.rows.map(mapChatMessageRow);
  return { messages: rows.slice(0, limit), truncated: rows.length > limit };
}
