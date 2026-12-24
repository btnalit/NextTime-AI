import fastifyWebsocket from '@fastify/websocket';
import { CAPABILITY_REGISTRY, isValidCorrelationId, mintCorrelationId } from '@nexttime/shared';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { RawData, WebSocket } from 'ws';
import type { ChatPushEvent, PrincipalPushEvent } from '../../application/chat/index.js';
import {
  chatMessageKind,
  publishChatPushEvent,
  readOpenTurn,
  subscribeToChatPushEvents,
  subscribeToPrincipalPushEvents,
} from '../../application/chat/index.js';
import type {
  DispatchDeps,
  HumanCaller,
  HumanSessionRecheck,
  HumanSessionVerdict,
  ResolveCallerDeps,
  ResolvedCaller,
} from '../../application/gateway/index.js';
import {
  CapabilityCallRefusedError,
  ForbiddenError,
  UnauthorizedError,
  dispatchCapability,
  recheckHumanSession,
  resolveCaller,
  resolveRequestCaller,
  runWithCorrelationId,
  sessionKickVerdict,
  subscribeToSessionKicks,
} from '../../application/gateway/index.js';
import { WORKSPACE_COOKIE, parseCookieHeader } from '../../application/identity/index.js';
import { WS_MAX_PAYLOAD_BYTES, WS_PLUGIN_OPTIONS } from './payload-limits.js';
import type {
  JsonRpcErrorResponse,
  JsonRpcId,
  JsonRpcNotification,
  JsonRpcSuccessResponse,
} from './rpc.js';
import {
  JsonRpcRequestSchema,
  WS_ERROR_CODES,
  errorResponse,
  mapDispatchError,
  notification,
  successResponse,
} from './rpc.js';

/**
 * interfaces/ws/server: the `/ws` chat WebSocket endpoint (design doc §9.4; docs/development-
 * tasks.md S1.4 deliverable 4). One Fastify route on the same instance as `/api/cap/:name`
 * (interfaces/http); every chat method except `subscribe_chat` is a thin pass-through to
 * `dispatchCapability` (application/gateway) — same auth/authorization/param-validation/audit as
 * HTTP, just a different transport. `subscribe_chat` additionally registers this socket on
 * `application/chat`'s push bus and replays persisted history after `startAfter`, by calling
 * `dispatchCapability` a second time for `get_chat_history` — reusing the same handler (and its
 * audit trail) rather than a bespoke read path.
 *
 * Depends only on application/governance service interfaces (application/gateway,
 * application/chat) — never reaches into substrate directly (depcruise
 * `kernel-interfaces-must-not-reach-into-substrate-directly`).
 */

export interface WsRouteDeps extends ResolveCallerDeps, DispatchDeps {}

/** The WS-eligible method set: every capability in the `chat` group (packages/shared/src/
 *  capabilities.ts) — derived from the registry rather than hand-duplicated, so it can never drift
 *  from what `dispatchCapability` itself already knows about. */
const CHAT_METHOD_NAMES: ReadonlySet<string> = new Set(
  CAPABILITY_REGISTRY.filter((c) => c.group === 'chat').map((c) => c.name),
);

/** Safety cap on how many persisted messages `subscribe_chat` replays in one go (docs/
 *  development-tasks.md S1.4: "replay persisted chat.message events with sequence > startAfter").
 *  A client that needs more than this should page the rest with `get_chat_history` — subscribing
 *  first still guarantees no live event is missed while it does (§9.4's whole point). */
const SUBSCRIBE_REPLAY_LIMIT = 500;

/** L1-16: how long a socket may stay without a caller, from the upgrade until its credential (the
 *  `Authorization` header or the first-frame `authenticate`) has resolved. The console sends
 *  `authenticate` as soon as the socket opens and it resolves in milliseconds; a socket that still
 *  has no caller after this long is closed with {@link WS_POLICY_CLOSE_CODE}. */
export const WS_AUTH_TIMEOUT_MS = 10_000;

/** L1-16: limits on the frames held while a credential is being resolved, by count and by bytes.
 *  A client that sends with its `Authorization` header gets no "authenticated" answer to wait
 *  for, so the byte limit admits one frame of the largest size {@link WS_MAX_PAYLOAD_BYTES}
 *  allows; the console waits for `authenticate`'s answer and queues nothing. Going over either
 *  limit closes the socket with {@link WS_POLICY_CLOSE_CODE}. */
export const WS_PENDING_FRAMES_MAX = 32;
export const WS_PENDING_BYTES_MAX = WS_MAX_PAYLOAD_BYTES;

/** 1008 "Policy Violation" (RFC 6455 §7.4.1): the close code for a socket that missed the auth
 *  deadline or overflowed the pre-auth queue. Unlike the auth failures below, it is a bare close
 *  with no JSON-RPC error frame before it. The console (web `lib/ws-client.ts`, R-16) reads an
 *  `id: null` -32001 as "the session ended for good" and signs out, which would be wrong when the
 *  kernel was only slow to answer a reconnect's `authenticate`. A bare close reads as a dropped
 *  connection, which the client retries with its exponential backoff. */
export const WS_POLICY_CLOSE_CODE = 1008;

/** Options for {@link registerWsRoute}. */
export interface WsRouteOptions {
  /** Overrides {@link WS_AUTH_TIMEOUT_MS} (tests). */
  readonly authTimeoutMs?: number;
}

/** The shape `get_chat_history`'s handler (application/gateway/handlers.ts) returns as `result` —
 *  duplicated here as a narrow read-side type rather than imported, since `dispatchCapability`'s
 *  return type is deliberately `unknown` (application/gateway/dispatch.ts: every capability's
 *  result shape is its own handler's business, not the dispatcher's). */
interface ChatHistoryResult {
  readonly messages: readonly {
    readonly id: string;
    readonly role: string;
    readonly text: string;
    /** Structured message content (S2.12) — `system.*` cards carry `kind`/`actionRequestId`/… */
    readonly content?: Record<string, unknown>;
    /** Review fix (code-review finding "chat.message payload drift"): `toWireChatMessage`
     *  (application/gateway/handlers.ts) now sets this for every row, mirroring the live push —
     *  `undefined` unless `content` itself carries a `kind` (today: `system.*` rows only). */
    readonly kind?: string;
    readonly createdAt: string;
    readonly sequence: number;
  }[];
  readonly nextCursor?: string;
}

function isChatHistoryResult(value: unknown): value is ChatHistoryResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { messages?: unknown }).messages)
  );
}

interface ConnectionState {
  caller: HumanCaller | undefined;
  authFailed: boolean;
  /** `false` while a credential is being resolved (the `Authorization` header at upgrade, or a
   *  first-frame `authenticate`): frames arriving meanwhile wait in `pendingFrames`, bounded by
   *  {@link WS_PENDING_FRAMES_MAX} / {@link WS_PENDING_BYTES_MAX} (`pendingBytes`). */
  authReady: boolean;
  readonly pendingFrames: RawData[];
  pendingBytes: number;
  subscription: { chatId: string; unsubscribe: () => void } | undefined;
  /** S2.11 (docs/development-tasks.md S2.11 deliverable 2, §9.4): every authenticated connection's
   *  own `action.pending`/`action.updated`/`task.updated` push subscription — set once, right after
   *  `state.caller` itself, never re-subscribed or torn down until the socket closes (unlike
   *  `subscription` above, which is per-Chat and changes on every `subscribe_chat`). "reuse
   *  authenticate's session" (the task brief's own words) rather than a separate
   *  `subscribe_principal` request. */
  principalUnsubscribe: (() => void) | undefined;
  /** R-05: this connection's kick-bus subscription (application/gateway/session-revocation.ts) —
   *  set right after `principalUnsubscribe`, torn down with it. */
  kickUnsubscribe: (() => void) | undefined;
  /** Legacy 677: closes the connection when its console session ends by itself
   *  (`armSessionExpiry`) — set with `kickUnsubscribe`, cleared with it. */
  expiryTimer: NodeJS.Timeout | undefined;
}

/** Drops every push subscription the connection holds — on close, and immediately when its
 *  session is revoked (`endRevokedSession`), not only once the close handshake completes. */
function dropSubscriptions(state: ConnectionState): void {
  state.subscription?.unsubscribe();
  state.subscription = undefined;
  state.principalUnsubscribe?.();
  state.principalUnsubscribe = undefined;
  state.kickUnsubscribe?.();
  state.kickUnsubscribe = undefined;
  clearTimeout(state.expiryTimer);
  state.expiryTimer = undefined;
}

type WsOutgoingMessage = JsonRpcSuccessResponse | JsonRpcErrorResponse | JsonRpcNotification;

function send(socket: WebSocket, message: WsOutgoingMessage): void {
  // `ws`'s OPEN readyState is `1`; compared numerically to avoid importing the `WebSocket` value
  // (only its type is imported above) just for this one constant.
  if (socket.readyState === 1) socket.send(JSON.stringify(message));
}

/**
 * Lane-4 P2 fix (docs/development-tasks.md "structured per-call line in WS dispatch" — this
 * transport had no per-call structured log at all, the same "errors invisible server-side" gap
 * `interfaces/http/capability-route.ts`'s own fix closes for HTTP): one line per WS capability
 * call — `{capability, outcome: 'success'}`, or on failure `{capability, outcome: 'error',
 * errorName, code}` — never `message`/`params` (same "generic, no leaked internals" discipline as
 * the HTTP-side fix). Called once per client-issued call: the generic dispatch branch in
 * `handleFrame` below, and `subscribe_chat`'s own access-check dispatch in `handleSubscribeChat`
 * (its internal `get_chat_history` replay call is an implementation detail of that one client
 * call, not a second one, and is not logged separately).
 *
 * Leftover 87: `log` is the per-call logger {@link callLogger} builds — it carries the call's own
 * `correlationId` (not the upgrade request's, which every frame on the socket shares).
 */
function logWsCall(log: FastifyBaseLogger, capability: string, err?: unknown): void {
  if (err === undefined) {
    log.info({ capability, outcome: 'success' });
    return;
  }
  const mapped = mapDispatchError(err);
  log.error({
    capability,
    outcome: 'error',
    errorName: err instanceof Error ? err.name : typeof err,
    // Batch D3: why authorization refused it, as on the HTTP transport's line.
    ...(err instanceof CapabilityCallRefusedError ? { refusalReason: err.reason } : {}),
    code: mapped.code,
  });
}

/**
 * Leftover 87: one correlation id per WS call — the frame's own optional `correlationId` when
 * valid, else a minted one — and a logger bound to it. Built from the server's root logger rather
 * than `request.log`, whose bindings already hold the upgrade request's id under the same key; the
 * upgrade's id is kept as `wsCorrelationId` so a socket's calls can still be grouped.
 */
function callLogger(
  request: FastifyRequest,
  frameCorrelationId: unknown,
): { readonly correlationId: string; readonly log: FastifyBaseLogger } {
  const correlationId = isValidCorrelationId(frameCorrelationId)
    ? frameCorrelationId
    : mintCorrelationId();
  return {
    correlationId,
    log: request.server.log.child({ correlationId, wsCorrelationId: request.id }),
  };
}

/** Legacy 649: what a log line may say about an unexpected error — its name and, for a database
 *  error, its SQLSTATE. Never the message, which can quote a credential-bearing value. */
function errorFields(err: unknown): { errorName: string; sqlState?: string } {
  const errorName = err instanceof Error ? err.name : typeof err;
  const sqlState =
    typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  return sqlState === undefined ? { errorName } : { errorName, sqlState };
}

function rawDataBytes(raw: RawData): number {
  if (Array.isArray(raw)) return raw.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  return raw.byteLength;
}

function parseFrame(raw: RawData): unknown {
  try {
    return JSON.parse(raw.toString());
  } catch {
    return undefined;
  }
}

/**
 * After a successful `send_chat_message` dispatch (post-commit — `dispatchCapability`'s promise
 * resolves only once its transaction has committed, application/gateway/dispatch.ts), publishes a
 * live `chat.message` push for the user's own message too. Without this, only assistant/tool
 * messages push live (application/chat/event-sink.ts, driven by the AgentRuntime's `message`
 * events, published strictly after their own insert's transaction commits) — a second session/tab
 * subscribed to the same chat would otherwise only learn about a message it did not itself send
 * via the next `get_chat_history` page or a fresh `subscribe_chat`.
 *
 * Scoped to this transport only: `send_chat_message` reached via `interfaces/http` has no
 * equivalent post-dispatch hook available without changing that module, which is out of this
 * task's ownership — see the PR body "假设与偏离" for this deviation. `createdAt` here is the
 * push-time wall clock, not the authoritative DB `created_at`; a client that needs the precise
 * value already has `get_chat_history` for that.
 */
function publishSentMessagePush(rawParams: unknown, callResult: unknown): void {
  const params = (rawParams ?? {}) as { chatId?: unknown; text?: unknown };
  const result = callResult as { messageId?: unknown; sequence?: unknown; turnId?: unknown };
  if (typeof params.chatId !== 'string' || typeof params.text !== 'string') return;
  if (typeof result.messageId !== 'string' || typeof result.sequence !== 'number') return;

  // Review fix (code-review finding "chat.message payload drift"): mirrors what
  // `sendChatMessage` (application/chat/service.ts) actually persisted for this row —
  // `content: { text: input.text }` — rather than inventing a separate shape for the live push.
  // `chatMessageKind` derives `kind` from it the same way every other producer now does;
  // `undefined` here, since a user row's `content` never has its own `kind` field.
  const content: Record<string, unknown> = { text: params.text };

  publishChatPushEvent({
    type: 'chat.message',
    chatId: params.chatId,
    message: {
      id: result.messageId,
      role: 'user',
      text: params.text,
      createdAt: new Date().toISOString(),
      sequence: result.sequence,
      kind: chatMessageKind(content),
      content,
      turnId: typeof result.turnId === 'string' ? result.turnId : null,
    },
  });
}

async function handleSubscribeChat(
  socket: WebSocket,
  log: FastifyBaseLogger,
  deps: WsRouteDeps,
  caller: ResolvedCaller,
  id: JsonRpcId,
  rawParams: unknown,
  state: ConnectionState,
): Promise<void> {
  const params = (rawParams ?? {}) as { chatId?: unknown; startAfter?: unknown };
  const chatId = typeof params.chatId === 'string' ? params.chatId : undefined;
  const startAfter = typeof params.startAfter === 'string' ? params.startAfter : undefined;

  if (!chatId) {
    send(
      socket,
      errorResponse(
        id,
        WS_ERROR_CODES.INVALID_PARAMS,
        'subscribe_chat requires params.chatId (string)',
      ),
    );
    return;
  }

  // Same auth/authorization/audit path as every other chat method — `subscribe_chat` has a
  // no-op access-check handler registered for it in application/gateway/handlers.ts (docs/
  // development-tasks.md S1.4 deliverable 4: "dispatch a no-op access-check handler so audit is
  // written").
  try {
    await dispatchCapability(deps, caller, 'subscribe_chat', { chatId, startAfter });
    logWsCall(log, 'subscribe_chat');
  } catch (err) {
    const mapped = mapDispatchError(err);
    send(socket, errorResponse(id, mapped.code, mapped.message));
    logWsCall(log, 'subscribe_chat', err);
    return;
  }

  // Switching chats (or re-subscribing to the same one) drops any prior subscription first — one
  // active chat subscription per socket (S1 simplicity; §9.4 does not describe multi-chat sockets).
  state.subscription?.unsubscribe();

  let normalizedStartAfter = startAfter !== undefined ? Number(startAfter) : 0;
  if (!Number.isFinite(normalizedStartAfter) || normalizedStartAfter < 0) normalizedStartAfter = 0;

  // Sequences already sent to this socket for *this* subscription (live push and replay below
  // share the same set) — membership-tested, not a monotonic high-water mark. A high-water mark
  // (the previous implementation: "sequence <= highest sequence seen so far => already delivered")
  // is only correct if chat.message pushes for one chat always arrive in ascending sequence order,
  // which they do not: the user's own message is pushed by interfaces/ws/server.ts's
  // publishSentMessagePush *after* its dispatchCapability call resolves, while the assistant's
  // reply is pushed independently by application/chat/event-sink.ts, driven by the outbox
  // dispatcher's own poll tick picking up the just-committed TurnStarted event — two unsynchronized
  // code paths. The DB commit order between the two is still guaranteed (the assistant's row can
  // only be inserted after the user's row + TurnStarted have committed in the same transaction),
  // but which one's *push* reaches this listener first is not. Under the old high-water-mark
  // dedupe, an assistant push (sequence N+1) arriving before its own turn's user push (sequence N)
  // would bump the mark to N+1 and then silently drop N as "already delivered" when it arrived
  // moments later — never actually sent, never replayed (the replay cursor tracked the same
  // polluted mark). A plain per-sequence Set has no such ordering assumption: each sequence is
  // deduped independently of every other, so an out-of-order arrival is delivered exactly once,
  // whichever path (live or replay) reaches it first.
  const deliveredSequences = new Set<number>();

  function shouldDeliver(sequence: number): boolean {
    if (sequence <= normalizedStartAfter || deliveredSequences.has(sequence)) return false;
    deliveredSequences.add(sequence);
    return true;
  }

  // Registered *before* the replay read below, and before the success response is even sent — any
  // chat.message committed from this point on is guaranteed to reach this socket via the live
  // path, so the replay query below can never create a gap, only (harmlessly, given the shared
  // dedupe set) an overlap with it.
  const unsubscribe = subscribeToChatPushEvents(chatId, (event: ChatPushEvent) => {
    if (event.type === 'chat.message' && !shouldDeliver(event.message.sequence)) return;
    send(socket, notification(event.type, event));
  });
  state.subscription = { chatId, unsubscribe };

  send(socket, successResponse(id, { subscribed: true, chatId }));

  // Whether the Chat has a Turn that has not ended, and which: the pushes that said so are gone for
  // a page opened or reconnected since (legacy 1180: a Turn may wait a long time in the queue). Read
  // after the subscription is registered, so whatever changes from here on is pushed.
  try {
    const openTurn = await readOpenTurn(
      deps.pool,
      { workspaceId: callerWorkspaceId(caller), principalId: callerPrincipalId(caller) },
      chatId,
    );
    send(
      socket,
      notification('chat.metadata', { type: 'chat.metadata', chatId, metadata: { openTurn } }),
    );
  } catch (err) {
    // As for the replay below: the subscription stands without it.
    log.warn({ err, chatId }, 'subscribe_chat: could not read the open Turn');
  }

  // Replay persisted chat.message rows with sequence > startAfter (§9.4's "subscribe first, then
  // page history" rule turned into an automatic catch-up on (re)subscribe, rather than requiring
  // the client to separately call get_chat_history for the exact gap it just closed by
  // subscribing) — reuses the get_chat_history capability (and its audit trail) rather than a
  // bespoke read. The cursor is the fixed `normalizedStartAfter` (not a value mutated by live
  // delivery) — the shared `deliveredSequences` set is what prevents double-delivery against
  // whatever the live path has already sent while this query was in flight.
  let replayResult: unknown;
  try {
    replayResult = await dispatchCapability(deps, caller, 'get_chat_history', {
      chatId,
      cursor: String(normalizedStartAfter),
      limit: SUBSCRIBE_REPLAY_LIMIT,
    });
  } catch {
    // The subscribe itself already succeeded and was acknowledged; a replay failure only means
    // the client falls back to its own get_chat_history call, same as after any subscribe — not
    // worth tearing down the subscription for.
    return;
  }
  if (!isChatHistoryResult(replayResult)) return;

  for (const message of replayResult.messages) {
    if (!shouldDeliver(message.sequence)) continue;
    send(
      socket,
      notification('chat.message', {
        type: 'chat.message',
        chatId,
        message,
      }),
    );
  }
}

/** I13: the acting principal for a `ResolvedCaller` — always the Handle's `on_behalf_of` for a
 *  handle caller, never a session/agent id of its own. Mirrors `application/gateway/dispatch.ts`'s
 *  own (unexported) `callerContext` exactly; duplicated rather than imported since dispatch.ts's
 *  version also resolves `workspaceId`, which this call site does not need (the socket's push
 *  events are already implicitly workspace-scoped — a principal id is unique per workspace). */
function callerPrincipalId(caller: ResolvedCaller): string {
  if (caller.channel === 'human') return caller.principal.id;
  if (caller.channel === 'handle') return caller.claims.obo;
  // `/ws` authenticates with resolveRequestCaller, which never yields a platform caller (P-A1:
  // the platform plane is HTTP-only) — total over the union for the compiler's sake.
  throw new Error('callerPrincipalId: a platform caller cannot hold a chat socket');
}

function callerWorkspaceId(caller: ResolvedCaller): string {
  if (caller.channel === 'human') return caller.principal.workspaceId;
  if (caller.channel === 'handle') return caller.claims.ws;
  throw new Error('callerWorkspaceId: a platform caller cannot hold a chat socket');
}

/** Lane-4 P2 fix (docs/development-tasks.md; design doc §9.4 "一个 WS 连接 `/ws`，human 通道认证后
 *  使用"): `/ws` is the human-only chat channel — a Handle-channel caller (a Worker's Task Handle,
 *  or any future non-human credential `resolveCaller` accepts) authenticating here would be
 *  subscribed to the *human* it is `on_behalf_of`'s own `action.pending`/`action.updated`/
 *  `task.updated` pushes (`subscribeCallerToPrincipalPush` below keys purely off
 *  `callerPrincipalId`, with no channel check) and could dispatch every `chat` capability a human
 *  can — the human's own conversation is never meant to reach a Worker. Checked at both places a
 *  caller is resolved: `initAuth`'s Authorization-header path and `authenticateFromParams`'s
 *  first-frame `authenticate` RPC path. */
function isHumanChannel(caller: ResolvedCaller): caller is HumanCaller {
  return caller.channel === 'human';
}

/** S2.11 deliverable 2: subscribes `socket` to `caller`'s own `action.pending`/`action.updated`/
 *  `task.updated` push events, and CB7's `notification.created` (application/linkage/
 *  notifications.ts) (§9.4's "no `id`" notification shape, same as `subscribe_chat`'s live
 *  path) and records the unsubscribe function on `state`. Called once, immediately after
 *  `state.caller` is set, from both places that happens below (an `Authorization` header present
 *  at upgrade, or the first-frame `authenticate` RPC) — "reuse authenticate's session" per the
 *  task brief, rather than a separate `subscribe_principal` request the web client would have to
 *  remember to send. */
function subscribeCallerToPrincipalPush(
  socket: WebSocket,
  caller: ResolvedCaller,
  state: ConnectionState,
): void {
  state.principalUnsubscribe = subscribeToPrincipalPushEvents(
    callerPrincipalId(caller),
    (event: PrincipalPushEvent) => {
      send(socket, notification(event.type, event));
    },
  );
}

/** Legacy 672: `ping`'s params, when sent at all, are `{}`. */
function isEmptyObject(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  );
}

/** R-05: the error a revoked session is answered with — what a fresh `authenticate` would get
 *  right now (application/gateway/session-revocation.ts): UNAUTHORIZED for a credential that is
 *  gone, FORBIDDEN for a cookie user whose membership here was disabled. */
function revocationError(verdict: Exclude<HumanSessionVerdict, 'live'>): Error {
  return verdict === 'session_invalid'
    ? new UnauthorizedError('session revoked')
    : new ForbiddenError('no active membership in the requested workspace');
}

/** R-05: ends a connection whose session the kernel no longer honours. Answers `id` (the call
 *  that found out, or `null` for a kick nobody asked about), drops every push subscription at
 *  once, and closes. The console (web `lib/ws-client.ts`) stops reconnecting on UNAUTHORIZED and
 *  re-picks a workspace on FORBIDDEN. */
function endRevokedSession(
  socket: WebSocket,
  state: ConnectionState,
  id: JsonRpcId,
  err: Error,
): void {
  const mapped = mapDispatchError(err);
  send(socket, errorResponse(id, mapped.code, mapped.message));
  dropSubscriptions(state);
  socket.close();
}

/** R-05: subscribes the connection to the kick bus — logout, password reset, user disable and
 *  `disable_principal` close it at once instead of at its next call. Called next to
 *  `subscribeCallerToPrincipalPush`, from both places a caller is set. */
function subscribeCallerToSessionKicks(
  socket: WebSocket,
  caller: HumanCaller,
  state: ConnectionState,
): void {
  state.kickUnsubscribe = subscribeToSessionKicks((kick) => {
    const verdict = sessionKickVerdict(caller, kick);
    if (verdict) endRevokedSession(socket, state, null, revocationError(verdict));
  });
}

/** Legacy 677: the longest delay `setTimeout` keeps (2^31 − 1 ms, about 24.8 days); a longer one
 *  would fire at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Legacy 677: a console session also ends by itself, at `sessionExpiresAt` (fixed at login, never
 *  extended), and nothing kicks it then: HTTP refuses the cookie from that moment, but this socket
 *  authenticated once and would go on receiving pushes until its next call re-checked the session.
 *  So it closes at that moment too, as a revoked session does (R-05: an UNAUTHORIZED frame with
 *  `id: null`, every push subscription dropped, then the close); the console signs out. An API-key
 *  socket has no end of its own: a key does not expire, and resetting it kicks. */
function armSessionExpiry(socket: WebSocket, caller: HumanCaller, state: ConnectionState): void {
  const expiresAt = caller.user?.sessionExpiresAt;
  if (expiresAt === undefined) return;
  // The session has ended once the wall clock is past this millisecond: `expires_at` is read with
  // microseconds and kept here rounded down, so its own millisecond may still be before it.
  const lastLiveMs = expiresAt.getTime();
  const wait = (): void => {
    const left = lastLiveMs + 1 - Date.now();
    state.expiryTimer =
      left > MAX_TIMER_DELAY_MS
        ? setTimeout(wait, MAX_TIMER_DELAY_MS)
        : setTimeout(expire, Math.max(0, left));
  };
  // A timer counts on the monotonic clock in whole milliseconds, so it can fire up to about a
  // millisecond before `Date.now()` reaches its end (more when the wall clock is being slewed): the
  // socket would close while the cookie still works. Read the wall clock again, and wait the rest.
  const expire = (): void => {
    state.expiryTimer = undefined;
    if (Date.now() <= lastLiveMs) {
      wait();
      return;
    }
    endRevokedSession(socket, state, null, new UnauthorizedError('session expired'));
  };
  wait();
}

/**
 * S4.1 (design doc §7.11 "CSRF … WS 握手校验 Origin"): a browser always sends `Origin` on a
 * WebSocket upgrade and the console session cookie rides along with it, so a page on another
 * origin could open `/ws` as the logged-in user — `SameSite=Strict` does not cover WebSocket
 * upgrades in every browser. When `Origin` is present its host must equal the request's own host
 * (`X-Forwarded-Host` if a proxy set it, else `Host`; caddy passes `Host` through unchanged).
 * Non-browser clients (the acceptance driver, curl-style scripts) send no `Origin` and are
 * unaffected — they authenticate with an API key, which no cross-site page can obtain.
 */
export function originMatchesHost(headers: {
  readonly origin?: string | string[] | undefined;
  readonly host?: string | string[] | undefined;
  readonly 'x-forwarded-host'?: string | string[] | undefined;
}): boolean {
  const origin = Array.isArray(headers.origin) ? headers.origin[0] : headers.origin;
  if (!origin) return true;
  const forwarded = headers['x-forwarded-host'];
  const hostHeader = (Array.isArray(forwarded) ? forwarded[0] : forwarded) ?? headers.host;
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (!host) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  return originHost.toLowerCase() === host.trim().toLowerCase();
}

function handleConnection(
  socket: WebSocket,
  request: FastifyRequest,
  deps: WsRouteDeps,
  authTimeoutMs: number,
): void {
  if (!originMatchesHost(request.headers)) {
    send(socket, errorResponse(null, WS_ERROR_CODES.FORBIDDEN, 'cross-origin WebSocket rejected'));
    socket.close();
    return;
  }

  const state: ConnectionState = {
    caller: undefined,
    authFailed: false,
    authReady: false,
    pendingFrames: [],
    pendingBytes: 0,
    subscription: undefined,
    principalUnsubscribe: undefined,
    kickUnsubscribe: undefined,
    expiryTimer: undefined,
  };

  // L1-16: the auth deadline. Cleared once a caller is adopted (`adoptCaller`) or the socket closes.
  const authTimer = setTimeout(() => {
    if (state.caller === undefined) closeForPolicy('authentication timeout');
  }, authTimeoutMs);
  authTimer.unref?.();

  socket.once('close', (code: number, reason: Buffer) => {
    clearTimeout(authTimer);
    dropSubscriptions(state);
    // Legacy 649: how a socket ended, and whether it ever had a caller — a socket that closes
    // unauthenticated is what the console reports as `connection_closed`.
    request.log.info({
      ws: 'closed',
      code,
      reason: reason.toString(),
      authenticated: state.caller !== undefined,
    });
  });

  socket.on('message', (raw: RawData) => {
    // A closing socket (revoked, refused, or over a pre-auth limit) processes nothing more.
    if (socket.readyState !== 1) return;
    if (!state.authReady) {
      queuePending(raw);
      return;
    }
    void handleFrame(raw);
  });

  /** L1-16: closes a socket that broke a pre-auth limit, dropping what it had queued. See
   *  {@link WS_POLICY_CLOSE_CODE} for why no JSON-RPC error frame goes first. */
  function closeForPolicy(reason: string): void {
    request.log.warn({ ws: 'policy_close', reason, pendingFrames: state.pendingFrames.length });
    state.pendingFrames.splice(0);
    state.pendingBytes = 0;
    socket.close(WS_POLICY_CLOSE_CODE, reason);
  }

  function queuePending(raw: RawData): void {
    const bytes = rawDataBytes(raw);
    if (
      state.pendingFrames.length >= WS_PENDING_FRAMES_MAX ||
      state.pendingBytes + bytes > WS_PENDING_BYTES_MAX
    ) {
      closeForPolicy('too many frames before authentication');
      return;
    }
    state.pendingFrames.push(raw);
    state.pendingBytes += bytes;
  }

  /** Makes `caller` the connection's caller and subscribes it to its pushes, unless the socket
   *  closed while the credential was resolving (the auth deadline, or the client left). Its `close`
   *  handler has run by then, so push listeners registered now would never be removed. */
  function adoptCaller(caller: HumanCaller): boolean {
    if (socket.readyState !== 1) return false;
    clearTimeout(authTimer);
    state.caller = caller;
    subscribeCallerToPrincipalPush(socket, caller, state);
    subscribeCallerToSessionKicks(socket, caller, state);
    armSessionExpiry(socket, caller, state);
    return true;
  }

  /** Ends a credential resolution: processes, in arrival order, the frames queued during it. */
  async function drainPending(): Promise<void> {
    state.authReady = true;
    const queued = state.pendingFrames.splice(0);
    state.pendingBytes = 0;
    for (const raw of queued) {
      if (socket.readyState !== 1) return;
      await handleFrame(raw);
    }
  }

  type AuthAttempt =
    | { readonly caller: ResolvedCaller }
    | { readonly error: { readonly code: number; readonly message: string } };

  /** First-frame `authenticate`: `{token}` (an API key — unchanged since S1.4) or, S4.1,
   *  `{workspaceId}` for a browser whose console session cookie came with the upgrade. */
  async function authenticateFromParams(rawParams: unknown): Promise<AuthAttempt> {
    const params = (rawParams ?? {}) as { token?: unknown; workspaceId?: unknown };
    const token = typeof params.token === 'string' ? params.token : undefined;
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : undefined;
    const unauthorized: AuthAttempt = {
      error: { code: WS_ERROR_CODES.UNAUTHORIZED, message: 'unauthorized' },
    };
    if (!token && !workspaceId && !request.headers.cookie) return unauthorized;
    try {
      if (token) {
        return {
          caller: await resolveCaller(`Bearer ${token}`, {
            pool: deps.pool,
            loadHandlePublicKey: deps.loadHandlePublicKey,
          }),
        };
      }
      return {
        caller: await resolveRequestCaller(
          {
            cookie: request.headers.cookie,
            workspaceId:
              workspaceId ?? parseCookieHeader(request.headers.cookie).get(WORKSPACE_COOKIE),
            // The upgrade is protected by the Origin check in `handleConnection`, not a header.
            requireCsrfHeader: false,
          },
          { pool: deps.pool, loadHandlePublicKey: deps.loadHandlePublicKey },
        ),
      };
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return { error: { code: WS_ERROR_CODES.FORBIDDEN, message: err.message } };
      }
      if (err instanceof UnauthorizedError) return unauthorized;
      // Legacy 649: not a refusal but a failure to resolve at all (the database, a key file) —
      // still answered as unauthorized, never silently.
      request.log.error({ ws: 'authenticate', outcome: 'error', ...errorFields(err) });
      return unauthorized;
    }
  }

  async function handleFrame(raw: RawData): Promise<void> {
    const parsed = parseFrame(raw);
    const result = JsonRpcRequestSchema.safeParse(parsed);
    if (!result.success) {
      send(socket, errorResponse(null, WS_ERROR_CODES.PARSE_ERROR, 'invalid JSON-RPC 2.0 request'));
      return;
    }
    const req = result.data;

    // First-frame auth (no Authorization header was present at upgrade — see initAuth below):
    // the very first frame this connection ever processes must be `authenticate`, or the
    // connection is closed (§9.4 dispatch: "any other frame before auth → error and close").
    if (!state.caller) {
      if (req.method !== 'authenticate') {
        send(socket, errorResponse(req.id, WS_ERROR_CODES.UNAUTHORIZED, 'must authenticate first'));
        socket.close();
        return;
      }
      // L1-16: one credential resolution at a time. Frames arriving meanwhile wait in the bounded
      // queue instead of each starting a lookup of its own.
      state.authReady = false;
      const startedAt = performance.now();
      const attempt = await authenticateFromParams(req.params);
      const durationMs = performance.now() - startedAt;
      if ('error' in attempt) {
        request.log.warn({
          ws: 'authenticate',
          outcome: 'refused',
          code: attempt.error.code,
          durationMs,
          open: socket.readyState === 1,
        });
        send(socket, errorResponse(req.id, attempt.error.code, attempt.error.message));
        socket.close();
        return;
      }
      const caller = attempt.caller;
      if (!isHumanChannel(caller)) {
        send(socket, errorResponse(req.id, WS_ERROR_CODES.UNAUTHORIZED, 'unauthorized'));
        socket.close();
        return;
      }
      if (!adoptCaller(caller)) {
        // The deadline (or the client) closed the socket while the credential was resolving.
        request.log.warn({ ws: 'authenticate', outcome: 'too_late', durationMs });
        return;
      }
      request.log.info({
        ws: 'authenticate',
        outcome: 'success',
        workspaceId: caller.principal.workspaceId,
        principalId: caller.principal.id,
        durationMs,
      });
      send(socket, successResponse(req.id, { authenticated: true }));
      await drainPending();
      return;
    }

    if (req.method === 'authenticate') {
      send(socket, errorResponse(req.id, WS_ERROR_CODES.INVALID_REQUEST, 'already authenticated'));
      return;
    }

    // Legacy 672: `ping` is the console's heartbeat. A socket whose network died in silence
    // answers nothing and closes nothing: pushes just stop, and a call only fails after its own
    // 30 seconds. The console pings every 15 seconds and gives the socket up when an answer takes
    // longer than 10. The answer proves only that this socket and the kernel still answer, so it
    // reads nothing, dispatches nothing and writes no audit row (one every 15 seconds per open
    // tab would bury the audit log). A revoked session does not wait for it: the kick bus closes
    // the socket at once (R-05), and every call re-checks the session.
    if (req.method === 'ping') {
      if (req.params !== undefined && !isEmptyObject(req.params)) {
        send(socket, errorResponse(req.id, WS_ERROR_CODES.INVALID_PARAMS, 'ping takes no params'));
        return;
      }
      send(socket, successResponse(req.id, {}));
      return;
    }

    if (!CHAT_METHOD_NAMES.has(req.method)) {
      send(
        socket,
        errorResponse(req.id, WS_ERROR_CODES.METHOD_NOT_FOUND, `unknown method "${req.method}"`),
      );
      return;
    }

    // Leftover 87: every dispatched call runs in its own correlation context (audit rows, gate /
    // supervisor calls) and logs with that id — see `callLogger`.
    const { correlationId, log } = callLogger(request, req.correlationId);
    const authenticated = state.caller;

    // R-05: HTTP re-resolves its caller on every request; this socket authenticated once, so the
    // session it authenticated with is re-checked before every call (one indexed read). A socket
    // already closing — its session was just revoked — dispatches nothing more.
    if (socket.readyState !== 1) return;
    let recheck: HumanSessionRecheck;
    try {
      recheck = await recheckHumanSession(deps.pool, authenticated);
    } catch (err) {
      const mapped = mapDispatchError(err);
      send(socket, errorResponse(req.id, mapped.code, mapped.message));
      logWsCall(log, req.method, err);
      return;
    }
    if (recheck.verdict !== 'live') {
      const err = revocationError(recheck.verdict);
      endRevokedSession(socket, state, req.id, err);
      logWsCall(log, req.method, err);
      return;
    }
    // Legacy 699: the call runs with the role the Principal has now, read by that recheck — a
    // `set_principal_role` / `set_membership_role` since connect applies from this call on, as it
    // does over HTTP. The socket stays open: a role change signs nobody out. Legacy 1192: and in the
    // `web` session the person has now.
    const { caller } = recheck;
    state.caller = caller;

    if (req.method === 'subscribe_chat') {
      await runWithCorrelationId(correlationId, () =>
        handleSubscribeChat(socket, log, deps, caller, req.id, req.params, state),
      );
      return;
    }

    await runWithCorrelationId(correlationId, async () => {
      try {
        const callResult = await dispatchCapability(deps, caller, req.method, req.params ?? {});
        if (req.method === 'send_chat_message') publishSentMessagePush(req.params, callResult);
        send(socket, successResponse(req.id, callResult));
        logWsCall(log, req.method);
      } catch (err) {
        const mapped = mapDispatchError(err);
        send(socket, errorResponse(req.id, mapped.code, mapped.message));
        logWsCall(log, req.method, err);
      }
    });
  }

  async function initAuth(): Promise<void> {
    const authHeader = request.headers.authorization;
    if (authHeader) {
      try {
        const caller = await resolveCaller(authHeader, {
          pool: deps.pool,
          loadHandlePublicKey: deps.loadHandlePublicKey,
        });
        if (!isHumanChannel(caller)) {
          send(socket, errorResponse(null, WS_ERROR_CODES.UNAUTHORIZED, 'unauthorized'));
          socket.close();
          state.authFailed = true;
        } else if (!adoptCaller(caller)) {
          state.authFailed = true;
        }
      } catch (err) {
        if (!(err instanceof UnauthorizedError) && !(err instanceof ForbiddenError)) {
          request.log.error({ ws: 'authenticate', outcome: 'error', ...errorFields(err) });
        }
        send(socket, errorResponse(null, WS_ERROR_CODES.UNAUTHORIZED, 'unauthorized'));
        socket.close();
        state.authFailed = true;
      }
    }
    if (state.authFailed) return;
    await drainPending();
  }

  void initAuth();
}

/** Registers `GET /ws` (design doc §9.4) on `app`, including the `@fastify/websocket` plugin
 *  registration itself — a caller (index.ts's `createServer`) never needs to know about that
 *  dependency directly. Safe to call once per Fastify instance. The registration carries the
 *  1 MiB message limit (L1-16, payload-limits.ts) that every WebSocket route on `app` inherits. */
export function registerWsRoute(
  app: FastifyInstance,
  deps: WsRouteDeps,
  options: WsRouteOptions = {},
): void {
  const authTimeoutMs = options.authTimeoutMs ?? WS_AUTH_TIMEOUT_MS;
  app.register(fastifyWebsocket, WS_PLUGIN_OPTIONS);
  app.register((instance, _opts, done) => {
    instance.get('/ws', { websocket: true }, (socket, request) => {
      handleConnection(socket, request, deps, authTimeoutMs);
    });
    done();
  });
}
