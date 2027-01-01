import type {
  ActionRequestStatus,
  AttachmentWire,
  ChatStreamPayload,
  NotificationWire,
  TaskStatus,
  TriggerRunWire,
  TriggerWire,
} from '@nexttime/shared';

/**
 * lib/ws-client: typed JSON-RPC 2.0 client for the kernel's `/ws` chat socket (design doc §9.4;
 * docs/development-tasks.md S1.8 deliverable 1). This is the one place the "subscribe first, then
 * page history" rule (§9.4: "先 subscribe_chat 再 get_chat_history 翻页，否则会丢事件") is
 * implemented — every caller (the chat page) only sees a `subscribeChat()` call and a stream of
 * deduped, in-order `onMessage` callbacks; it never has to reason about the race between a live
 * push and a history page itself.
 *
 * Wire contract this codes against (packages/kernel/src/interfaces/ws/{server,rpc}.ts,
 * packages/shared/src/{capabilities,events}.ts — read, not modified, per this task's ownership):
 *   - One `/ws` connection, JSON-RPC 2.0 requests/responses (carry `id`) plus server-initiated
 *     notifications (no `id`, `method` = the pushed event's own `type`).
 *   - First frame must be `{method: "authenticate", params}` — the server closes the socket on
 *     anything else arriving first (interfaces/ws/server.ts `handleConnection`). `params` is
 *     `{token}` for an API key (unchanged since S1.4) or, S4.1, `{workspaceId}` for a browser
 *     whose console session cookie rode along with the WS upgrade (the cookie itself is never
 *     visible to this client — HttpOnly).
 *   - `subscribe_chat(chatId, startAfter)` takes `startAfter` as a **string** (packages/shared/src/
 *     capabilities.ts `subscribeChat`'s paramsSchema), even though `chat_messages.sequence` is a
 *     number on the wire (packages/shared/src/events.ts `ChatMessageEvent`) — this module is the
 *     one place that conversion happens.
 *   - `get_chat_history(chatId, cursor, limit)` pages ascending by `sequence`; `cursor` is also a
 *     string, and a page's `nextCursor` (present only when a *full* page came back) is the next
 *     cursor to request (application/chat/service.ts `getChatHistory`).
 *   - `send_chat_message` rejects with JSON-RPC error code `-32010`
 *     (`WS_ERROR_CODES.TURN_ALREADY_RUNNING`) while a Turn is already running on that Chat —
 *     surfaced here as `TurnAlreadyRunningError` so a caller can `catch` it specifically instead of
 *     string-matching an error message.
 *   - R-05/R-16 (review 2026-10-02): the kernel re-checks the session on every call and closes the
 *     socket when it is gone — answering the call, or with an `id: null` error when a logout /
 *     disable / reset kicks it. `-32001` means the session itself is invalid (sign in again);
 *     `-32002` on a kick or on a reconnect's `authenticate` means the membership in this workspace
 *     is gone. Either ends the session for good — see {@link WsClient.onSessionEnded} — instead of
 *     reconnecting forever; every other drop reconnects with exponential backoff and jitter.
 */

// -------------------------------------------------------------------------------------------
// Wire types
// -------------------------------------------------------------------------------------------

/** The shape of one `chat_messages` row as every WS response/push carries it (`toWireChatMessage`,
 *  packages/kernel/src/application/gateway/handlers.ts; `ChatMessageEvent`, packages/shared/src/
 *  events.ts). `kind`/`content` (S2.11 addition, generalized by a later review fix — see
 *  events.ts's own doc comment on this field) are that row's stored `content` verbatim and its
 *  `content.kind`, derived the same way by every producer (live push and `get_chat_history`/
 *  `subscribe_chat` replay alike) — `undefined` today for every ordinary user/assistant/tool
 *  message (its `content` has no `kind` field of its own), populated only for the three
 *  `role==='system'` message kinds `application/linkage` writes (`system.task_update` /
 *  `system.action_pending` / `system.action_update`, packages/shared/src/chat-message-content.ts).
 *  `content` is loosened to a bare record here (not the stricter `SystemMessageContent` union) for
 *  the same reason `events.ts` loosens it on the wire: this module does not import
 *  `@nexttime/shared`'s Zod schemas at runtime (S1.8's "type-only import, erased at compile time"
 *  bundle-size convention) — `lib/action-card.ts` (S2.10) narrows it by `kind` at the point it
 *  actually needs the fields. */
export interface ChatMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'tool' | 'system';
  readonly text: string;
  readonly createdAt: string;
  readonly sequence: number;
  readonly kind?: string;
  readonly content?: Readonly<Record<string, unknown>>;
  /** S10 E1: the Turn this message belongs to (`null` for a row written outside one; absent from a
   *  kernel that predates the field). `ChatPage` hangs the per-Turn outcome control off it. */
  readonly turnId?: string | null;
}

// -------------------------------------------------------------------------------------------
// S2.10 principal-scoped pushes (design doc §9.4; docs/development-tasks.md S2.10 deliverable 1).
// Unlike `chat.message`/`chat.stream`/`chat.metadata` above, these three carry no `chatId` — the
// kernel subscribes every authenticated connection to its own principal's `action.pending`/
// `action.updated`/`task.updated` push events once, right after `authenticate` succeeds
// (packages/kernel/src/interfaces/ws/server.ts `subscribeCallerToPrincipalPush`), independent of
// whatever Chat (if any) is currently `subscribeChat`-ed on this same socket. `handleNotification`
// below dispatches these three by `method` *before* the chatId-scoped switch for exactly that
// reason — filtering them by `activeSubscription.chatId` (as every `chat.*` push is) would silently
// drop every one of them, since they have no `chatId` field to match against.
// -------------------------------------------------------------------------------------------

/** `action.pending` (packages/shared/src/events.ts `ActionPendingEvent`) — the only source that
 *  carries `title`/a human-readable `description`/`simulated`; none of these three fields exist on
 *  a persisted `system.action_pending` chat message or on a `list_pending`/`get_action` row (see
 *  `lib/action-card.ts`'s own module doc comment for why). */
export interface ActionPendingPush {
  readonly actionRequestId: string;
  readonly gatekeeperId: string;
  readonly title: string;
  readonly description: string;
  readonly actionKind: { readonly tag: string; readonly label: string };
  readonly awaitDecision: boolean;
  readonly simulated?: unknown;
}

/** `action.updated` (packages/shared/src/events.ts `ActionUpdatedEvent`) — docs/wire-contract-
 *  conventions.md §3 (2026-09-08 decision): an exact `{id, status}` subset of the ActionRequest
 *  resource, so `id` (not `actionRequestId`). */
export interface ActionUpdatedPush {
  readonly id: string;
  readonly status: ActionRequestStatus;
}

/** `task.updated` (packages/shared/src/events.ts `TaskUpdatedPushEvent`) — same §3 rename as
 *  `ActionUpdatedPush` above. */
export interface TaskUpdatedPush {
  readonly id: string;
  readonly status: TaskStatus;
}

/** CB7 (C-007): `notification.created` (packages/shared/src/events.ts `NotificationCreatedEvent`)
 *  — one of this person's notifications was just written, whole, the same `NotificationWire`
 *  `list_notifications` returns. Principal-scoped like the three above. */
export interface NotificationCreatedPush {
  readonly notification: NotificationWire;
}

/** Legacy 1036: `notification.read` (packages/shared/src/events.ts `NotificationReadEvent`) — the
 *  platform marked these of this person's notifications read: what they said waited for a decision
 *  waits no more. Every id was unread. A person's own marks are not pushed. */
export interface NotificationReadPush {
  readonly ids: readonly string[];
}

/** S11 TR2b (C-006): `trigger.updated` (packages/shared/src/events.ts `TriggerUpdatedEvent`) — one
 *  of this person's scheduled tasks changed, whole, the same `TriggerWire` `list_triggers`
 *  returns. Sent to its creator only; an owner or operator watching someone else's reads again. */
export interface TriggerUpdatedPush {
  readonly trigger: TriggerWire;
}

/** S11 TR2b (C-006): `trigger.run` — a run of one of this person's scheduled tasks was recorded, or
 *  the goal it started ended (`TriggerRunWire`, whole). Creator only, like the one above. */
export interface TriggerRunPush {
  readonly run: TriggerRunWire;
}

/** C-005: `chat.attachment` — one of the subscribed Chat's files changed (checked, ready, refused,
 *  carried by a message, removed, expired), whole: the `AttachmentWire` the reads return, metadata
 *  only. Sent to the Chat's subscribers, so it arrives only for the Chat `subscribeChat` holds. */
export interface ChatAttachmentPush {
  readonly chatId: string;
  readonly attachment: AttachmentWire;
}

interface ChatHistoryResult {
  readonly items: readonly ChatMessage[];
  readonly nextCursor?: string;
}

/** Legacy 673: `changed: false` means the kernel had already taken a message under the same
 *  `idempotencyKey` in this Chat (the first try of a send whose answer was lost) and answered with
 *  that message instead of writing another; `turnStatus` is where its Turn is now — a finished one
 *  sends no more `chat.metadata`. The kernel always sends both; they are optional here only so a
 *  stub without them reads as a fresh send. (No older kernel answers a send with a key at all: its
 *  strict params refuse it, and the console and the kernel ship together.) */
export interface SendChatMessageResult {
  readonly messageId: string;
  readonly sequence: number;
  readonly turnId: string;
  readonly changed?: boolean;
  readonly turnStatus?: 'queued' | 'running' | 'completed' | 'interrupted' | 'failed';
}

/** Handlers a `subscribeChat` caller supplies. `onMessage` fires at most once per distinct
 *  `sequence` — already deduped across the initial `get_chat_history` paging and any live
 *  `chat.message` push that arrives while paging is still in flight (and again transparently
 *  across a reconnect's re-subscribe). `onCaughtUp` fires once the initial history paging has
 *  drained (i.e. the client is now purely live) — useful for a one-time "history loaded" UI
 *  transition; not required for correctness. */
export interface ChatSubscriptionHandlers {
  readonly onMessage: (message: ChatMessage) => void;
  readonly onStream: (turnId: string, payload: ChatStreamPayload) => void;
  readonly onMetadata: (metadata: Readonly<Record<string, unknown>>) => void;
  readonly onCaughtUp?: () => void;
}

export type Unsubscribe = () => void;

/** Connection lifecycle as the shell's status indicator sees it: `connecting` (first `connect()`
 *  in flight), `connected` (socket open — authenticated or about to be), `reconnecting` (an
 *  unexpected drop; `WsClient` is retrying on its own), `closed` (never opened, `close()`, or the
 *  kernel ended the session — {@link WsClient.onSessionEnded}). */
export type WsConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'closed';

/** The credential `authenticate()` sends as the first frame's `params` (S4.1). `{token}` is the
 *  pre-existing API-key channel; `{workspaceId}` selects the workspace for a cookie-authenticated
 *  browser session — the cookie itself rides on the WS upgrade and is never handled here. */
export type WsCredential = { readonly token: string } | { readonly workspaceId: string };

/** Why the kernel ended an authenticated session for good (R-16) — never a transient drop:
 *  `session_invalid` (`-32001`: the console session or API key was revoked or expired, or its
 *  user or Principal disabled — sign in again) or `membership_gone` (`-32002` on a kick or on a
 *  reconnect's `authenticate`: the login is fine but its membership in this workspace is not). */
export type WsSessionEndReason = 'session_invalid' | 'membership_gone';

// -------------------------------------------------------------------------------------------
// Errors
// -------------------------------------------------------------------------------------------

/** A JSON-RPC error response, typed by its wire `code` (interfaces/ws/rpc.ts `WS_ERROR_CODES`). */
export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

/** `WS_ERROR_CODES.TURN_ALREADY_RUNNING` (-32010, interfaces/ws/rpc.ts) — thrown instead of a
 *  generic `RpcError` so a caller can `catch (err) { if (err instanceof TurnAlreadyRunningError) }`
 *  rather than checking a magic number itself (docs/development-tasks.md S1.8 deliverable 3: "-32010
 *  surfaces as a typed error"). */
export class TurnAlreadyRunningError extends RpcError {
  constructor(message: string) {
    super(TURN_ALREADY_RUNNING_CODE, message);
    this.name = 'TurnAlreadyRunningError';
  }
}

const TURN_ALREADY_RUNNING_CODE = -32010;

/** `WS_ERROR_CODES.UNAUTHORIZED` / `FORBIDDEN` (interfaces/ws/rpc.ts) — see {@link WsSessionEndReason}. */
const UNAUTHORIZED_CODE = -32001;
const FORBIDDEN_CODE = -32002;

/** The kernel's own answer to `authenticate` that this session, or its membership in the workspace,
 *  is not valid. A socket that never opened, timed out or closed says nothing about the session —
 *  the WebSocket counterpart of `lib/auth-api` `isSignedOutError`. */
export function isSessionRefusal(err: unknown): boolean {
  return err instanceof RpcError && (err.code === UNAUTHORIZED_CODE || err.code === FORBIDDEN_CODE);
}

/** Client-side code for a request the kernel never answered (C5). JSON-RPC 2.0 reserves
 *  -32000…-32099 for implementation-defined server errors; the kernel's own `WS_ERROR_CODES`
 *  (interfaces/ws/rpc.ts) use none of that range, so this cannot collide with a real response —
 *  and `lib/errors.ts` names it `timeout` for the banner. */
export const RPC_TIMEOUT_CODE = -32000;

/** A call refused before it left the page — no socket open, or one not yet authenticated (a
 *  reconnect in progress). It did not reach the kernel, so it did not run (legacy 673 tells this
 *  apart from a call whose answer was lost). The messages are unchanged from before the class. */
export class WsNotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WsNotSentError';
  }
}

/** `rpc()` gave up waiting for the response to one request (C5, console-completion-plan §2b):
 *  the socket stayed open but no frame with that `id` came back within the deadline. A subclass
 *  of `RpcError` so every existing `instanceof RpcError` / `err.code` consumer keeps working;
 *  `method` names the call for the log line and the banner. */
export class RpcTimeoutError extends RpcError {
  readonly method: string;
  readonly timeoutMs: number;
  constructor(method: string, timeoutMs: number) {
    super(RPC_TIMEOUT_CODE, `WsClient: ${method} timed out after ${timeoutMs}ms`);
    this.name = 'RpcTimeoutError';
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

function toTypedError(error: { readonly code: number; readonly message: string }): RpcError {
  if (error.code === TURN_ALREADY_RUNNING_CODE) return new TurnAlreadyRunningError(error.message);
  return new RpcError(error.code, error.message);
}

// -------------------------------------------------------------------------------------------
// Minimal WebSocket surface — lets tests inject a fake without pulling in a real socket
// implementation. Matches the subset of the browser `WebSocket` API this client actually uses
// (assignment-style handlers, not addEventListener, to keep the fake trivial to implement).
// -------------------------------------------------------------------------------------------

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

const READY_STATE_OPEN = 1;

export type WebSocketFactory = (url: string) => WebSocketLike;

const defaultWebSocketFactory: WebSocketFactory = (url) =>
  new WebSocket(url) as unknown as WebSocketLike;

// -------------------------------------------------------------------------------------------
// JSON-RPC frame shapes (mirrors packages/kernel/src/interfaces/ws/rpc.ts — duplicated as a
// narrow client-side type rather than imported, since that module lives under packages/kernel,
// out of this task's ownership and not published for cross-package import anyway).
// -------------------------------------------------------------------------------------------

interface JsonRpcResponseFrame {
  readonly jsonrpc: '2.0';
  readonly id: number | string | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

interface JsonRpcNotificationFrame {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: unknown;
}

function isNotificationFrame(
  frame: JsonRpcResponseFrame | JsonRpcNotificationFrame,
): frame is JsonRpcNotificationFrame {
  return !('id' in frame) && typeof (frame as JsonRpcNotificationFrame).method === 'string';
}

// -------------------------------------------------------------------------------------------
// WsClient
// -------------------------------------------------------------------------------------------

interface PendingCall {
  /** The request's method — `handleFrame` needs to know a `-32002` answered `authenticate`. */
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  /** The C5 deadline — cleared on response, on close, and on timeout itself; `undefined` when the
   *  call was made with `timeoutMs: 0`. */
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

/** Per-call options for `call()` — today only the C5 deadline override. */
export interface CallOptions {
  /** Overrides `WsClientOptions.rpcTimeoutMs` for this one request (`0` disables the deadline —
   *  reserved for calls that legitimately block on the kernel, none in this console today). */
  readonly timeoutMs?: number;
}

/** Default for `WsClientOptions.rpcTimeoutMs` (C5): long enough for `send_chat_message` on a
 *  loaded kernel (it returns as soon as the Turn is *started*, never when it ends), short enough
 *  that an Approve / Reject / Stop whose response was lost does not hang the page until a reload. */
const DEFAULT_RPC_TIMEOUT_MS = 30_000;

/** How many messages one `get_chat_history` page requests at a time while `subscribeChat` walks
 *  full history. Independent of the server's own `SUBSCRIBE_REPLAY_LIMIT` (interfaces/ws/
 *  server.ts) — this client always finishes the walk itself regardless of how much of it the
 *  server's own convenience replay already covered. */
const HISTORY_PAGE_LIMIT = 200;

/** Base delay before a reconnect attempt after an unexpected socket close; it doubles per failed
 *  attempt up to {@link DEFAULT_MAX_RECONNECT_DELAY_MS}, with jitter (R-16), and starts over once
 *  a reconnect authenticates. `0` in tests for determinism; a real deployment keeps the default so
 *  a flapping connection does not spin. */
const DEFAULT_RECONNECT_DELAY_MS = 1000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;

/** Legacy 672: a network that drops silently (Wi-Fi, a VPN, a firewall dropping packets) sends no
 *  FIN or RST, so the socket never closes and the page kept saying 已连接 while nothing got
 *  through. Every {@link DEFAULT_HEARTBEAT_INTERVAL_MS} the client sends a `ping`; no answer within
 *  {@link DEFAULT_HEARTBEAT_TIMEOUT_MS} and the socket is given up as dead — status `reconnecting`,
 *  what was in flight rejected as "connection closed" — and a new one is opened at once. Any answer
 *  counts, an error included. The kernel answers a method it does not have at once with -32601 (no
 *  database read, no log line), and until it has `ping` the heartbeat rides on that answer: it
 *  proves the socket alive just as well. */
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;

/** Legacy 672: how long one (re)connect waits for the socket to open. Over a silent drop the
 *  browser's own TCP connect hangs for minutes; giving up sooner and trying again is what lets
 *  the page come back within seconds of the network. */
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

interface ActiveSubscription {
  readonly chatId: string;
  readonly handlers: ChatSubscriptionHandlers;
  /** Dedupe set for the *paging* window only (C6): while `get_chat_history` pages are still in
   *  flight a live push can arrive out of order relative to them (sequence 5 pushed, then a page
   *  delivering 4, 5, 6), so a plain "greater than the last seen" test would drop 4. Once
   *  `onCaughtUp` fires the client is purely live and in order, the set is emptied, and
   *  `deliverMessage` degrades to `sequence > lastSeenSequence` — so a chat left open all day no
   *  longer grows this set by one entry per message. Re-armed for the re-page on reconnect. */
  seenSequences: Set<number>;
  caughtUp: boolean;
  lastSeenSequence: number;
}

export interface WsClientOptions {
  readonly url: string;
  readonly createSocket?: WebSocketFactory;
  /** Base reconnect delay (see `DEFAULT_RECONNECT_DELAY_MS`). */
  readonly reconnectDelayMs?: number;
  /** Ceiling the doubling reconnect delay stops at. Default 30 s. */
  readonly maxReconnectDelayMs?: number;
  /** Jitter source in `[0, 1)`; injectable for tests. Default `Math.random`. */
  readonly random?: () => number;
  /** C5: how long one `call()` waits for its JSON-RPC response before rejecting with
   *  `RpcTimeoutError`. Default 30 s; `0` disables. Per call override: `call(_, _, {timeoutMs})`. */
  readonly rpcTimeoutMs?: number;
  /** Legacy 672: how often an authenticated socket is pinged (`0` disables). Default 15 s. */
  readonly heartbeatIntervalMs?: number;
  /** Legacy 672: how long a ping may go unanswered before the socket is given up. Default 10 s. */
  readonly heartbeatTimeoutMs?: number;
  /** Legacy 672: how long a (re)connect waits for the socket to open (`0` disables). Default 10 s. */
  readonly connectTimeoutMs?: number;
}

export class WsClient {
  private readonly url: string;
  private readonly createSocket: WebSocketFactory;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly random: () => number;
  private readonly rpcTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private pingInFlight = false;
  /** Legacy 672: the last attempt never got an answer (it timed out opening) — the network, not a
   *  kernel turning connections away, so the next try does not back off further. */
  private lastAttemptUnanswered = false;

  private socket: WebSocketLike | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private authenticated = false;
  /** The credential the last successful `authenticate()` used — also the "worth reconnecting"
   *  sentinel `handleClose` reads (see its own comment): `undefined` until an `authenticate()` has
   *  actually succeeded once. */
  private credential: WsCredential | undefined;
  private manuallyClosed = false;
  private activeSubscription: ActiveSubscription | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Failed reconnect attempts since the last authenticated (re)connect — the backoff exponent. */
  private reconnectAttempts = 0;
  /** Set once the kernel ended the session for good (R-16); nothing reconnects after that. */
  private endReason: WsSessionEndReason | undefined;
  private readonly sessionEndListeners = new Set<(reason: WsSessionEndReason) => void>();

  // S2.10 principal-scoped push listeners — connection-lifetime, not tied to `activeSubscription`
  // or to any particular socket instance, so they survive a reconnect with no extra bookkeeping
  // (the *server* re-subscribes this principal on every fresh `authenticate`, per this file's own
  // module doc comment above `ActionPendingPush`).
  private readonly actionPendingListeners = new Set<(event: ActionPendingPush) => void>();
  private readonly actionUpdatedListeners = new Set<(event: ActionUpdatedPush) => void>();
  private readonly taskUpdatedListeners = new Set<(event: TaskUpdatedPush) => void>();
  private readonly notificationCreatedListeners = new Set<
    (event: NotificationCreatedPush) => void
  >();
  private readonly notificationReadListeners = new Set<(event: NotificationReadPush) => void>();
  private readonly triggerUpdatedListeners = new Set<(event: TriggerUpdatedPush) => void>();
  private readonly triggerRunListeners = new Set<(event: TriggerRunPush) => void>();
  private readonly chatAttachmentListeners = new Set<(event: ChatAttachmentPush) => void>();
  /** R-63: told after a reconnect re-authenticated (see `onResynced`). */
  private readonly resyncedListeners = new Set<() => void>();

  private status: WsConnectionStatus = 'closed';
  private readonly statusListeners = new Set<(status: WsConnectionStatus) => void>();

  constructor(options: WsClientOptions) {
    this.url = options.url;
    this.createSocket = options.createSocket ?? defaultWebSocketFactory;
    this.reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    this.random = options.random ?? Math.random;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  /** Opens the socket and resolves once it is open (or rejects on a connect-time error). Does not
   *  authenticate — call `authenticate()` next, as the first frame the server will accept. */
  connect(): Promise<void> {
    this.manuallyClosed = false;
    // A reconnect attempt (`reconnect()` below) keeps reporting `reconnecting` until the socket is
    // actually open again; only a first-time connect reports `connecting`.
    if (this.status !== 'reconnecting') this.setStatus('connecting');
    return new Promise((resolve, reject) => {
      const socket = this.createSocket(this.url);
      this.socket = socket;
      let settled = false;
      // Legacy 672: a socket that neither opens nor fails is given up, as a dead one is.
      const openTimer =
        this.connectTimeoutMs > 0
          ? setTimeout(() => {
              if (settled || this.socket !== socket) return;
              settled = true;
              this.lastAttemptUnanswered = true;
              reject(new Error('WsClient: connection timed out'));
              this.abandonSocket(socket);
            }, this.connectTimeoutMs)
          : undefined;
      socket.onopen = () => {
        clearTimeout(openTimer);
        settled = true;
        this.lastAttemptUnanswered = false;
        this.setStatus('connected');
        resolve();
      };
      socket.onerror = () => {
        if (!settled) {
          clearTimeout(openTimer);
          settled = true;
          reject(new Error('WsClient: connection error'));
        }
      };
      socket.onmessage = (event) => this.handleFrame(event.data);
      socket.onclose = (event) => {
        if (!settled) {
          clearTimeout(openTimer);
          settled = true;
          reject(new Error('WsClient: connection closed before open'));
        }
        this.handleClose(event);
      };
    });
  }

  /** Sends the mandatory first frame (§9.4) and, on success, unlocks every other `call()`.
   *  `credential` is `{token}` (API key) or `{workspaceId}` (cookie session, S4.1) — see
   *  {@link WsCredential}. */
  async authenticate(credential: WsCredential): Promise<void> {
    await this.rpc('authenticate', credential);
    this.authenticated = true;
    this.credential = credential;
    this.endReason = undefined;
    this.startHeartbeat();
  }

  /** Legacy 672: pings the authenticated socket on an interval (see
   *  {@link DEFAULT_HEARTBEAT_INTERVAL_MS}). One ping out at a time; it stops when the socket
   *  goes (`handleClose`, `close`). */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) return;
    const socket = this.socket;
    this.heartbeatTimer = setInterval(() => {
      if (this.pingInFlight || this.socket !== socket || !this.authenticated) return;
      this.pingInFlight = true;
      this.rpc('ping', {}, { timeoutMs: this.heartbeatTimeoutMs })
        .catch((err: unknown) => {
          // No answer at all: the socket is dead even though it never closed. An error answer
          // (-32601 while the kernel has no `ping`) is still an answer.
          if (err instanceof RpcTimeoutError && this.socket === socket && socket) {
            console.warn('WsClient: no answer to ping, reconnecting');
            this.abandonSocket(socket);
          }
        })
        .finally(() => {
          this.pingInFlight = false;
        });
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.pingInFlight = false;
  }

  /** Legacy 672: gives up on a socket that stopped answering. Its handlers are detached first — a
   *  close over a dead network may take minutes to report, and nothing it says any more matters —
   *  then everything proceeds as on a close: what was in flight is rejected, and a reconnect is
   *  scheduled (at once: the network, not the kernel, is the likely cause). */
  private abandonSocket(socket: WebSocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      // Already closing — nothing more to do with it.
    }
    if (this.socket !== socket) return;
    this.lastAttemptUnanswered = true;
    this.handleClose({ code: 4000, reason: 'no answer' });
  }

  /** One JSON-RPC request/response round trip. `method` must be a registered chat capability name
   *  (or `"authenticate"`, handled specially by the server) — see packages/shared/src/
   *  capabilities.ts for the `chat` group this client is scoped to. Rejects with `RpcError` (or
   *  its `TurnAlreadyRunningError` subclass) on a JSON-RPC error response, and with
   *  `RpcTimeoutError` when no response arrives within the deadline (C5). */
  call<T = unknown>(method: string, params?: unknown, options: CallOptions = {}): Promise<T> {
    if (method !== 'authenticate' && !this.authenticated) {
      return Promise.reject(new WsNotSentError('WsClient: call() before authenticate() succeeded'));
    }
    return this.rpc<T>(method, params, options);
  }

  private rpc<T = unknown>(
    method: string,
    params?: unknown,
    options: CallOptions = {},
  ): Promise<T> {
    const socket = this.socket;
    if (!socket || socket.readyState !== READY_STATE_OPEN) {
      return Promise.reject(new WsNotSentError('WsClient: not connected'));
    }
    const id = this.nextId++;
    const request = { jsonrpc: '2.0' as const, id, method, params };
    const timeoutMs = options.timeoutMs ?? this.rpcTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      // C5: a request the kernel accepted but never answered (a handler that threw past the
      // JSON-RPC layer, a dropped frame) used to leave this promise pending forever — Approve /
      // Reject / Send / Stop would hang until a page reload. The deadline rejects it instead, and
      // the late frame (if it ever comes) is ignored by `handleFrame` since the id is gone.
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!this.pending.delete(id)) return;
              const error = new RpcTimeoutError(method, timeoutMs);
              console.warn(error.message, { id });
              reject(error);
            }, timeoutMs)
          : undefined;
      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      socket.send(JSON.stringify(request));
    });
  }

  /**
   * Subscribes to one Chat's push events and walks its full persisted history, in the order
   * §9.4 requires: `subscribe_chat` is acknowledged *before* any `get_chat_history` page is
   * requested, so a message committed after subscription but before (or during) paging is
   * guaranteed to arrive — either inline in a page, or as a live push — and never both, thanks to
   * the `sequence`-keyed dedupe shared by both paths. Only one Chat subscription is active at a
   * time (mirrors the server's own "one active chat subscription per socket" — interfaces/ws/
   * server.ts); calling this again (e.g. switching chats) replaces the previous one.
   *
   * `startAfter` is the `sequence` cursor to resume from — `0` for a fresh open, or the last
   * `sequence` this client already knows about (e.g. re-opening the same chat in the same session).
   */
  async subscribeChat(
    chatId: string,
    startAfter: number,
    handlers: ChatSubscriptionHandlers,
  ): Promise<Unsubscribe> {
    const subscription: ActiveSubscription = {
      chatId,
      handlers,
      seenSequences: new Set<number>(),
      caughtUp: false,
      lastSeenSequence: startAfter,
    };
    this.activeSubscription = subscription;

    await this.call('subscribe_chat', { chatId, startAfter: String(startAfter) });
    await this.pageHistory(subscription);
    this.markCaughtUp(subscription);

    return () => {
      if (this.activeSubscription === subscription) this.activeSubscription = undefined;
    };
  }

  private async pageHistory(subscription: ActiveSubscription): Promise<void> {
    let cursor = String(subscription.lastSeenSequence);
    for (;;) {
      const page = await this.call<ChatHistoryResult>('get_chat_history', {
        chatId: subscription.chatId,
        cursor,
        limit: HISTORY_PAGE_LIMIT,
      });
      for (const message of page.items) this.deliverMessage(subscription, message);
      if (page.nextCursor === undefined) return;
      cursor = page.nextCursor;
    }
  }

  /** The paging window closed (C6): drop the dedupe set — from here every message is live and
   *  in order, so `sequence > lastSeenSequence` is the whole dedupe — and tell the caller. */
  private markCaughtUp(subscription: ActiveSubscription): void {
    subscription.caughtUp = true;
    subscription.seenSequences = new Set<number>();
    subscription.handlers.onCaughtUp?.();
  }

  private deliverMessage(subscription: ActiveSubscription, message: ChatMessage): void {
    if (subscription.caughtUp) {
      if (message.sequence <= subscription.lastSeenSequence) return;
    } else {
      if (subscription.seenSequences.has(message.sequence)) return;
      subscription.seenSequences.add(message.sequence);
    }
    if (message.sequence > subscription.lastSeenSequence) {
      subscription.lastSeenSequence = message.sequence;
    }
    subscription.handlers.onMessage(message);
  }

  /** Sends a chat message and starts a Turn. Rejects with `TurnAlreadyRunningError` (not a plain
   *  `RpcError`) when the Chat already has a Turn running (§9.4). Legacy 673: `idempotencyKey`
   *  makes a second try of the same message safe — the kernel answers it with the first one
   *  (`changed: false`) instead of starting another Turn. */
  sendChatMessage(
    chatId: string,
    text: string,
    idempotencyKey?: string,
    attachmentIds: readonly string[] = [],
  ): Promise<SendChatMessageResult> {
    return this.call<SendChatMessageResult>('send_chat_message', {
      chatId,
      text,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      // C-005: the files the message carries; left out when it carries none.
      ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
    });
  }

  stopAgent(chatId: string): Promise<{ stopped: boolean }> {
    return this.call('stop_agent', { chatId });
  }

  /** Registers a listener for this connection's own `action.pending` pushes (§9.4, S2.10
   *  deliverable 1) — every ActionRequest this principal holds approval scope for, regardless of
   *  which Chat (if any) it is currently subscribed to. Call at most once per authenticated
   *  session's lifetime per caller (e.g. once from `ApprovalQueuePage`'s mount effect); multiple
   *  registrations are all delivered independently. Returns an `Unsubscribe`. */
  onActionPending(handler: (event: ActionPendingPush) => void): Unsubscribe {
    this.actionPendingListeners.add(handler);
    return () => this.actionPendingListeners.delete(handler);
  }

  /** Registers a listener for this connection's own `action.updated` pushes (§9.4). */
  onActionUpdated(handler: (event: ActionUpdatedPush) => void): Unsubscribe {
    this.actionUpdatedListeners.add(handler);
    return () => this.actionUpdatedListeners.delete(handler);
  }

  /** Registers a listener for this connection's own `task.updated` pushes (§9.4). */
  onTaskUpdated(handler: (event: TaskUpdatedPush) => void): Unsubscribe {
    this.taskUpdatedListeners.add(handler);
    return () => this.taskUpdatedListeners.delete(handler);
  }

  /** CB7: registers a listener for this person's `notification.created` pushes. */
  onNotificationCreated(handler: (event: NotificationCreatedPush) => void): Unsubscribe {
    this.notificationCreatedListeners.add(handler);
    return () => this.notificationCreatedListeners.delete(handler);
  }

  /** Legacy 1036: registers a listener for this person's `notification.read` pushes. */
  onNotificationRead(handler: (event: NotificationReadPush) => void): Unsubscribe {
    this.notificationReadListeners.add(handler);
    return () => this.notificationReadListeners.delete(handler);
  }

  /** S11 TR2b: registers a listener for this person's `trigger.updated` pushes. */
  onTriggerUpdated(handler: (event: TriggerUpdatedPush) => void): Unsubscribe {
    this.triggerUpdatedListeners.add(handler);
    return () => this.triggerUpdatedListeners.delete(handler);
  }

  /** C-005: registers a listener for the subscribed Chat's `chat.attachment` pushes. A push for a
   *  Chat this socket no longer subscribes to is dropped, like every chat-scoped push. Missed ones
   *  are not replayed: read the list again on `onResynced`. */
  onChatAttachment(handler: (event: ChatAttachmentPush) => void): Unsubscribe {
    this.chatAttachmentListeners.add(handler);
    return () => this.chatAttachmentListeners.delete(handler);
  }

  /** S11 TR2b: registers a listener for this person's `trigger.run` pushes. */
  onTriggerRun(handler: (event: TriggerRunPush) => void): Unsubscribe {
    this.triggerRunListeners.add(handler);
    return () => this.triggerRunListeners.delete(handler);
  }

  /** R-63 (review 2026-10-02, L7b-2): registers a listener for "the socket dropped and is
   *  authenticated again". The principal-scoped pushes above are delivered once, live, and never
   *  replayed: an `action.pending`, `action.updated`, `task.updated` or `notification.created` the kernel sent while the
   *  socket was down is gone. Everything a page derives from those pushes — the pending-count
   *  badge, the approvals queue, the Tasks list, a `useCapability` with `reloadOn` — reloads on this
   *  signal instead. It fires once per successful reconnect, after the new socket's
   *  `authenticate` (the kernel re-subscribes the principal before answering it, so a read issued
   *  now misses nothing and anything later arrives as a push); never on the first connect, and
   *  never after `close()` or a session the kernel ended. Returns an `Unsubscribe`. */
  onResynced(handler: () => void): Unsubscribe {
    this.resyncedListeners.add(handler);
    return () => this.resyncedListeners.delete(handler);
  }

  /** One listener's failure must not keep the others from reloading, nor fail the reconnect. */
  private emitResynced(): void {
    for (const fn of this.resyncedListeners) {
      try {
        fn();
      } catch (err) {
        console.warn('WsClient: resynced listener failed', err);
      }
    }
  }

  /** The current connection status (see `WsConnectionStatus`). */
  getStatus(): WsConnectionStatus {
    return this.status;
  }

  /** Registers a listener for connection status changes — fires only on an actual change, never
   *  for the current value (read `getStatus()` for that). Returns an `Unsubscribe`. */
  onStatusChange(handler: (status: WsConnectionStatus) => void): Unsubscribe {
    this.statusListeners.add(handler);
    return () => this.statusListeners.delete(handler);
  }

  private setStatus(next: WsConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    for (const fn of this.statusListeners) fn(next);
  }

  /** R-16: registers a listener for the kernel ending this client's authenticated session for
   *  good (see {@link WsSessionEndReason}). Fires at most once per session; the client is then
   *  `closed` and never reconnects on its own. Returns an `Unsubscribe`. */
  onSessionEnded(handler: (reason: WsSessionEndReason) => void): Unsubscribe {
    this.sessionEndListeners.add(handler);
    return () => this.sessionEndListeners.delete(handler);
  }

  private handleFrame(raw: string): void {
    let parsed: JsonRpcResponseFrame | JsonRpcNotificationFrame;
    try {
      parsed = JSON.parse(raw) as JsonRpcResponseFrame | JsonRpcNotificationFrame;
    } catch {
      return;
    }

    if (isNotificationFrame(parsed)) {
      this.handleNotification(parsed);
      return;
    }

    const id = typeof parsed.id === 'number' ? parsed.id : undefined;
    const pending = id === undefined ? undefined : this.pending.get(id);
    if (id !== undefined && pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (parsed.error) {
        pending.reject(toTypedError(parsed.error));
      } else {
        pending.resolve(parsed.result);
      }
    }
    if (parsed.error) this.checkSessionEnded(parsed.error.code, id === undefined, pending?.method);
  }

  /** R-16: whether an error frame means the kernel ended the session (see the module doc comment).
   *  Only once a session exists (`credential` set): a first `authenticate()` failure stays the
   *  caller's own decision, as before. `-32002` on an ordinary call is a role refusal, not this. */
  private checkSessionEnded(code: number, unsolicited: boolean, method: string | undefined): void {
    if (this.credential === undefined) return;
    if (code === UNAUTHORIZED_CODE) {
      this.endSession('session_invalid');
    } else if (code === FORBIDDEN_CODE && (unsolicited || method === 'authenticate')) {
      this.endSession('membership_gone');
    }
  }

  private endSession(reason: WsSessionEndReason): void {
    if (this.endReason !== undefined) return;
    this.endReason = reason;
    // Nothing is worth reconnecting with any more — `handleClose` reads this as "do not".
    this.credential = undefined;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.socket?.close();
    this.setStatus('closed');
    for (const fn of this.sessionEndListeners) fn(reason);
  }

  private handleNotification(frame: JsonRpcNotificationFrame): void {
    // Principal-scoped pushes (S2.10) — dispatched by `method` alone, *before* any chatId check:
    // these frames carry no `chatId` at all (see the module doc comment above `ActionPendingPush`),
    // so folding them into the chatId-scoped switch below would silently drop every one of them.
    switch (frame.method) {
      case 'action.pending':
        for (const fn of this.actionPendingListeners) fn(frame.params as ActionPendingPush);
        return;
      case 'action.updated':
        for (const fn of this.actionUpdatedListeners) fn(frame.params as ActionUpdatedPush);
        return;
      case 'task.updated':
        for (const fn of this.taskUpdatedListeners) fn(frame.params as TaskUpdatedPush);
        return;
      case 'notification.created':
        for (const fn of this.notificationCreatedListeners) {
          fn(frame.params as NotificationCreatedPush);
        }
        return;
      case 'notification.read':
        for (const fn of this.notificationReadListeners) fn(frame.params as NotificationReadPush);
        return;
      case 'trigger.updated':
        for (const fn of this.triggerUpdatedListeners) fn(frame.params as TriggerUpdatedPush);
        return;
      case 'trigger.run':
        for (const fn of this.triggerRunListeners) fn(frame.params as TriggerRunPush);
        return;
      default:
        break;
    }

    const subscription = this.activeSubscription;
    if (!subscription) return;

    const params = (frame.params ?? {}) as { chatId?: unknown };
    if (params.chatId !== subscription.chatId) return;

    switch (frame.method) {
      case 'chat.message': {
        const { message } = frame.params as { message: ChatMessage };
        this.deliverMessage(subscription, message);
        return;
      }
      case 'chat.stream': {
        const { turnId, payload } = frame.params as {
          turnId: string;
          payload: ChatStreamPayload;
        };
        subscription.handlers.onStream(turnId, payload);
        return;
      }
      case 'chat.metadata': {
        const { metadata } = frame.params as { metadata: Record<string, unknown> };
        subscription.handlers.onMetadata(metadata);
        return;
      }
      case 'chat.attachment': {
        const event = frame.params as unknown as ChatAttachmentPush;
        for (const fn of this.chatAttachmentListeners) fn(event);
        return;
      }
      default:
        return;
    }
  }

  private handleClose(event: { code?: number; reason?: string }): void {
    this.stopHeartbeat();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('WsClient: connection closed'));
    }
    this.pending.clear();
    this.authenticated = false;
    this.socket = undefined;
    void event;

    // Only a socket that has *previously* authenticated successfully (this.credential set) is
    // worth auto-reconnecting: an initial connect()/authenticate() failure (bad URL, bad key,
    // server down) is the caller's own retry decision, not this client's — auto-reconnecting
    // behind a still-pending or already-rejected initial authenticate() would race a second socket
    // against whatever the caller does next (e.g. the login screen letting the user retry).
    if (this.manuallyClosed || this.credential === undefined) {
      this.setStatus('closed');
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    // Guarded here (not just at each call site) so a `close()` racing an in-flight reconnect
    // attempt — `reconnect()`'s own catch block below also calls this — can never schedule
    // another one: `close()` sets `manuallyClosed` synchronously before anything async happens.
    // R-16: likewise a session the kernel ended (`endReason`) — a reconnect's `authenticate`
    // answered -32001/-32002 lands in that same catch block.
    if (this.manuallyClosed || this.endReason !== undefined || this.reconnectTimer) return;
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.reconnect();
    }, this.nextReconnectDelay());
  }

  /** R-16: exponential backoff with jitter — the base delay doubles per failed attempt up to
   *  `maxReconnectDelayMs`, and the wait is a random point in the upper half of that window, so a
   *  kernel restart does not see every open tab reconnect in the same instant. */
  private nextReconnectDelay(): number {
    // Legacy 672: an attempt nobody answered already took its timeout to fail, and reached no
    // kernel — waiting longer each time would only delay the page coming back with the network.
    if (this.lastAttemptUnanswered) {
      this.lastAttemptUnanswered = false;
      return this.reconnectDelayMs;
    }
    const ceiling = Math.min(
      this.maxReconnectDelayMs,
      this.reconnectDelayMs * 2 ** Math.min(this.reconnectAttempts, 30),
    );
    this.reconnectAttempts += 1;
    return ceiling / 2 + this.random() * (ceiling / 2);
  }

  /**
   * Reconnects and, if a chat was subscribed, re-subscribes with `startAfter` set to the last
   * `sequence` this client already delivered — never re-delivering an already-seen message, and
   * never missing one committed while the socket was down (docs/development-tasks.md S1.8
   * deliverable 1: "reconnect with resubscribe from the last seen sequence"). Re-arms the paging
   * dedupe window (C6: `caughtUp = false`, a fresh `seenSequences`) for the re-page, so a message
   * replayed by the server's own catch-up (interfaces/ws/server.ts `handleSubscribeChat`) and by
   * the page walk still dedupes correctly; `lastSeenSequence` already fences everything delivered
   * before the drop.
   */
  private async reconnect(): Promise<void> {
    const subscription = this.activeSubscription;
    const credential = this.credential;
    try {
      await this.connect();
      if (credential) await this.authenticate(credential);
      this.reconnectAttempts = 0;
      // R-63: pushes sent while the socket was down are lost — consumers reload now, before (and
      // independently of) the chat re-page below.
      this.emitResynced();
      if (subscription) {
        subscription.caughtUp = false;
        subscription.seenSequences = new Set<number>();
        await this.call('subscribe_chat', {
          chatId: subscription.chatId,
          startAfter: String(subscription.lastSeenSequence),
        });
        await this.pageHistory(subscription);
        this.markCaughtUp(subscription);
      }
    } catch {
      this.scheduleReconnect();
    }
  }

  /** Closes the socket and stops any pending reconnect attempt. */
  close(): void {
    this.manuallyClosed = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.socket?.close();
    this.socket = undefined;
    this.setStatus('closed');
  }
}
