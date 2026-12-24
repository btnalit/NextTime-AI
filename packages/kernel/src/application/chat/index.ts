/**
 * application/chat: Chat/Turn persistence; the AgentRuntime event sink that turns a runtime's
 * platform events into persisted chat_messages rows and live pushes; the in-process chat push
 * bus `interfaces/ws` subscribes from (design doc §7.1, §7.10; docs/development-tasks.md S1.4).
 * This module owns its own table (`chat_messages`, migrations/core/0008_chat_messages.sql) and
 * exposes only this service interface — it must not be reached into from another module's
 * internal files, and other modules must not query its table directly; cross-module coordination
 * happens through domain events (see packages/shared) and, for the WS push path specifically,
 * `push.ts`'s in-process registry.
 *
 * Contract: this module consumes events and read-only views only. It must never import
 * governance/approval or application/task — enforced by .dependency-cruiser.cjs (extended by
 * S2.11 to also cover `application/linkage`, below).
 *
 * S2.11 update: the ActionRequestPending/ActionRequestUpdated/TaskUpdated → "write each holder's
 * system message" wiring described above turned out not to belong in this module after all — it
 * needs to *read* governance/approval (`getActionRequest`, to know a holder list and status
 * without re-deriving I14) and application/task (`readTask`/`getTaskWithWorkerRuns`, to know a
 * Task's `onBehalfOf`), both of which this module is contractually forbidden to import even via
 * their public `index.ts` (the depcruise rule matches the whole `governance/approval/` and
 * `application/task/` path trees, not just their internals — there is no "public reads are fine"
 * carve-out). `application/linkage` (a sibling `application/*` module, *not* subject to this
 * module's own import restriction) owns that wiring instead, calling back into this module's own
 * public surface — `insertChatMessage` to persist, `publishChatPushEvent`/
 * `publishPrincipalPushEvent` to push live — exactly the way `interfaces/ws` already does. See
 * `application/linkage/index.ts`'s own doc comment for the full design.
 */

export {
  CHAT_AUTO_TITLE_MAX_CHARS,
  CHAT_TITLE_MAX_CHARS,
  ChatArchivedError,
  IdempotencyKeyReusedError,
  ChatNotFoundError,
  DEFAULT_CHAT_HISTORY_LIMIT,
  MAX_TURN_TOOL_CALLS,
  TurnAlreadyRunningError,
  assertChatKindAccess,
  chatMessageKind,
  chatMessageText,
  currentPrincipalId,
  findChatIdForActionPending,
  findOpenTurn,
  findTurnChatId,
  getChatHistory,
  getTurnToolCalls,
  insertChatMessage,
  listChats,
  newChat,
  normalizeChatTitle,
  renameChat,
  requireChatAccess,
  sendChatMessage,
  setChatArchived,
} from './service.js';
export type {
  ChatHistoryPage,
  ChatMessageRole,
  ChatMessageRow,
  ChatRow,
  GetChatHistoryInput,
  InsertChatMessageInput,
  ListChatsInput,
  NewChatInput,
  RenameChatInput,
  OpenTurn,
  MessageAccess,
  SendChatMessageInput,
  SendChatMessageResult,
  SetChatArchivedInput,
} from './service.js';

export { MAX_TURN_STARTS, isTurnOnStart, readOpenTurn } from './turn-queue.js';
export { LOST_TURN_AFTER_MS, MAX_TURN_WAIT_MS, createTurnQueue } from './turn-queue-runner.js';
export type { TurnQueue, TurnQueueDeps } from './turn-queue-runner.js';

export { createChatEventSink } from './event-sink.js';
export type { ChatEventSinkDeps } from './event-sink.js';

export { publishChatPushEvent, subscribeToChatPushEvents } from './push.js';
export type { ChatPushEvent, ChatPushListener } from './push.js';

export { publishPrincipalPushEvent, subscribeToPrincipalPushEvents } from './push.js';
export type { PrincipalPushEvent, PrincipalPushListener } from './push.js';

export { interruptStaleRunningTurns } from './recovery.js';
export type { InterruptStaleRunningTurnsOptions } from './recovery.js';

export type { EndedTurn } from './turn-recovery.js';
export {
  endTurn,
  endUnknownRuntimeTurn,
  publishTurnEnded,
  requestTurnStop,
} from './turn-recovery.js';
