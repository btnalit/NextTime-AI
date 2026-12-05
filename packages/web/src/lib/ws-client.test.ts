import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeError, presentError } from './errors.js';
import { trigger, triggerRun } from './trigger-fixtures.test-helpers.js';
import type {
  ActionPendingPush,
  ChatMessage,
  ChatSubscriptionHandlers,
  TaskUpdatedPush,
  WebSocketLike,
} from './ws-client.js';
import {
  RPC_TIMEOUT_CODE,
  RpcError,
  RpcTimeoutError,
  TurnAlreadyRunningError,
  WsClient,
  WsNotSentError,
} from './ws-client.js';

/**
 * ws-client.test.ts: exercises `WsClient` (lib/ws-client.ts) against a fake `WebSocketLike`
 * rather than a real socket — deterministic, no kernel required (the Playwright suite,
 * packages/web/e2e/chat.spec.ts, is what runs this against a real kernel). Covers the behaviors
 * docs/development-tasks.md S1.8 deliverable 3 names explicitly: the authenticate handshake,
 * subscribe-before-page ordering, replay/live dedupe on `sequence`, reconnect resubscribing from
 * the last seen sequence, and `-32010` surfacing as a typed error.
 */

interface SentFrame {
  readonly jsonrpc: '2.0';
  readonly id: number;
  readonly method: string;
  readonly params?: unknown;
}

class FakeWebSocket implements WebSocketLike {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: SentFrame[] = [];
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as SentFrame);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({});
  }

  /** Test helper: simulate the connection opening. */
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  /** Test helper: simulate a frame arriving from the server. */
  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  /** Test helper: simulate the server dropping the connection (distinct from `close()`, which
   *  mimics the client itself closing — `WsClient` only auto-reconnects on the former). */
  remoteClose(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1006, reason: 'abnormal closure' });
  }
}

function msg(sequence: number, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `m${sequence}`,
    role: 'assistant',
    text: `text-${sequence}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    sequence,
    ...overrides,
  };
}

function respond(socket: FakeWebSocket, frame: SentFrame, result: unknown): void {
  socket.receive({ jsonrpc: '2.0', id: frame.id, result });
}

function respondError(
  socket: FakeWebSocket,
  frame: SentFrame,
  error: { code: number; message: string },
): void {
  socket.receive({ jsonrpc: '2.0', id: frame.id, error });
}

function sentFrame(socket: FakeWebSocket, index: number): SentFrame {
  const frame = socket.sent[index];
  if (!frame) throw new Error(`expected socket.sent[${index}] to exist`);
  return frame;
}

/** Flushes several microtask ticks — enough for the shallow `await` chains this client uses
 *  (rpc response -> resolve -> caller continuation -> next rpc call) to fully settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function noopHandlers(overrides: Partial<ChatSubscriptionHandlers> = {}): ChatSubscriptionHandlers {
  return {
    onMessage: vi.fn(),
    onStream: vi.fn(),
    onMetadata: vi.fn(),
    ...overrides,
  };
}

function createTestClient(): { client: WsClient; sockets: FakeWebSocket[] } {
  const sockets: FakeWebSocket[] = [];
  const client = new WsClient({
    url: 'ws://kernel.test/ws',
    createSocket: (url) => {
      const socket = new FakeWebSocket(url);
      sockets.push(socket);
      return socket;
    },
    reconnectDelayMs: 0,
  });
  return { client, sockets };
}

/**
 * Connects, opens the most recently created socket, and completes an `authenticate({ token: "test-key" })`
 * round trip. `client.connect()` synchronously invokes the injected `createSocket` factory before
 * returning its (still-pending) promise — so `sockets` already holds the new socket by the time
 * this function's very first line finishes, and this is safe to call again after a reconnect to
 * grab the *new* socket.
 */
async function connectAndAuth(client: WsClient, sockets: FakeWebSocket[]): Promise<FakeWebSocket> {
  const connectPromise = client.connect();
  const socket = sockets[sockets.length - 1];
  if (!socket) throw new Error('expected connect() to have created a socket synchronously');
  socket.open();
  await connectPromise;

  const authPromise = client.authenticate({ token: 'test-key' });
  respond(socket, sentFrame(socket, socket.sent.length - 1), { authenticated: true });
  await authPromise;
  return socket;
}

describe('WsClient', () => {
  let harness: ReturnType<typeof createTestClient>;

  beforeEach(() => {
    harness = createTestClient();
  });

  describe('authenticate handshake', () => {
    it('sends {method: "authenticate", params: {token}} as the first frame and resolves on success', async () => {
      const { client, sockets } = harness;
      const connectPromise = client.connect();
      const socket = sockets[0];
      if (!socket) throw new Error('expected a socket');
      socket.open();
      await connectPromise;

      const authPromise = client.authenticate({ token: 'sk-abc' });
      expect(socket.sent).toHaveLength(1);
      expect(sentFrame(socket, 0)).toMatchObject({
        jsonrpc: '2.0',
        method: 'authenticate',
        params: { token: 'sk-abc' },
      });

      respond(socket, sentFrame(socket, 0), { authenticated: true });
      await expect(authPromise).resolves.toBeUndefined();
    });

    it('rejects on an unauthorized error response', async () => {
      const { client, sockets } = harness;
      const connectPromise = client.connect();
      const socket = sockets[0];
      if (!socket) throw new Error('expected a socket');
      socket.open();
      await connectPromise;

      const authPromise = client.authenticate({ token: 'bad-key' });
      respondError(socket, sentFrame(socket, 0), { code: -32001, message: 'unauthorized' });

      await expect(authPromise).rejects.toBeInstanceOf(RpcError);
    });

    it('sends {method: "authenticate", params: {workspaceId}} for a cookie-session credential (S4.1)', async () => {
      const { client, sockets } = harness;
      const connectPromise = client.connect();
      const socket = sockets[0];
      if (!socket) throw new Error('expected a socket');
      socket.open();
      await connectPromise;

      const authPromise = client.authenticate({ workspaceId: 'ws-1' });
      expect(sentFrame(socket, 0)).toMatchObject({
        jsonrpc: '2.0',
        method: 'authenticate',
        params: { workspaceId: 'ws-1' },
      });

      respond(socket, sentFrame(socket, 0), { authenticated: true });
      await expect(authPromise).resolves.toBeUndefined();
    });

    it('rejects call() invoked before authenticate() has succeeded', async () => {
      const { client, sockets } = harness;
      const connectPromise = client.connect();
      const socket = sockets[0];
      if (!socket) throw new Error('expected a socket');
      socket.open();
      await connectPromise;

      await expect(client.call('list_chats')).rejects.toThrow(/authenticate/);
      expect(socket.sent).toHaveLength(0);
    });
  });

  describe('subscribe-then-page ordering', () => {
    it('does not send get_chat_history until subscribe_chat has been acknowledged', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);

      const subscribePromise = client.subscribeChat('chat-1', 0, noopHandlers());

      // subscribe_chat was sent synchronously (right after the earlier authenticate); get_chat_history
      // must not have been sent yet.
      expect(socket.sent.map((frame) => frame.method)).toEqual(['authenticate', 'subscribe_chat']);

      respond(socket, sentFrame(socket, socket.sent.length - 1), { subscribed: true });
      await flush();

      expect(socket.sent.map((frame) => frame.method)).toEqual([
        'authenticate',
        'subscribe_chat',
        'get_chat_history',
      ]);

      respond(socket, sentFrame(socket, socket.sent.length - 1), { items: [] });
      await subscribePromise;
    });

    it('walks multiple get_chat_history pages until a page with no nextCursor arrives', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onMessage = vi.fn();

      const subscribePromise = client.subscribeChat('chat-1', 0, noopHandlers({ onMessage }));
      respond(socket, sentFrame(socket, socket.sent.length - 1), { subscribed: true });
      await flush();

      const page1 = sentFrame(socket, socket.sent.length - 1);
      expect(page1.params).toMatchObject({ chatId: 'chat-1', cursor: '0' });
      respond(socket, page1, { items: [msg(1)], nextCursor: '1' });
      await flush();

      const page2 = sentFrame(socket, socket.sent.length - 1);
      expect(page2.params).toMatchObject({ chatId: 'chat-1', cursor: '1' });
      respond(socket, page2, { items: [msg(2)] });

      await subscribePromise;
      expect(onMessage.mock.calls.map(([m]) => (m as ChatMessage).sequence)).toEqual([1, 2]);
    });
  });

  describe('replay/live dedupe on sequence', () => {
    it('delivers a message exactly once when it arrives via both a live push and a history page', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onMessage = vi.fn();

      const subscribePromise = client.subscribeChat('chat-1', 0, noopHandlers({ onMessage }));
      respond(socket, sentFrame(socket, socket.sent.length - 1), { subscribed: true });
      await flush();

      // A live push for sequence 2 arrives while the history page request is still in flight.
      socket.receive({
        jsonrpc: '2.0',
        method: 'chat.message',
        params: { chatId: 'chat-1', message: msg(2) },
      });

      respond(socket, sentFrame(socket, socket.sent.length - 1), {
        items: [msg(1), msg(2), msg(3)],
      });

      await subscribePromise;
      expect(onMessage).toHaveBeenCalledTimes(3);
      expect(onMessage.mock.calls.map(([m]) => (m as ChatMessage).sequence)).toEqual([2, 1, 3]);
    });

    it('ignores chat.message/chat.stream pushes for a different chatId', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onMessage = vi.fn();
      const onStream = vi.fn();

      const subscribePromise = client.subscribeChat(
        'chat-1',
        0,
        noopHandlers({ onMessage, onStream }),
      );
      respond(socket, sentFrame(socket, socket.sent.length - 1), { subscribed: true });
      await flush();
      respond(socket, sentFrame(socket, socket.sent.length - 1), { items: [] });
      await subscribePromise;

      socket.receive({
        jsonrpc: '2.0',
        method: 'chat.message',
        params: { chatId: 'other-chat', message: msg(1) },
      });
      socket.receive({
        jsonrpc: '2.0',
        method: 'chat.stream',
        params: {
          chatId: 'other-chat',
          turnId: 't1',
          payload: { streamKind: 'textDelta', delta: 'nope' },
        },
      });

      expect(onMessage).not.toHaveBeenCalled();
      expect(onStream).not.toHaveBeenCalled();
    });
  });

  describe('reconnect', () => {
    it('reconnects after an unexpected close and resubscribes with startAfter = last seen sequence', async () => {
      const { client, sockets } = harness;
      const socket1 = await connectAndAuth(client, sockets);
      const onMessage = vi.fn();

      const subscribePromise = client.subscribeChat('chat-1', 0, noopHandlers({ onMessage }));
      respond(socket1, sentFrame(socket1, socket1.sent.length - 1), { subscribed: true });
      await flush();
      respond(socket1, sentFrame(socket1, socket1.sent.length - 1), { items: [msg(1), msg(2)] });
      await subscribePromise;

      socket1.remoteClose();
      await wait(0);
      await flush();

      expect(sockets).toHaveLength(2);
      const socket2 = sockets[1];
      if (!socket2) throw new Error('expected a reconnect socket');
      socket2.open();
      await flush();

      expect(sentFrame(socket2, 0)).toMatchObject({
        method: 'authenticate',
        params: { token: 'test-key' },
      });
      respond(socket2, sentFrame(socket2, 0), { authenticated: true });
      await flush();

      expect(sentFrame(socket2, 1)).toMatchObject({
        method: 'subscribe_chat',
        params: { chatId: 'chat-1', startAfter: '2' },
      });
      respond(socket2, sentFrame(socket2, 1), { subscribed: true });
      await flush();

      expect(sentFrame(socket2, 2)).toMatchObject({
        method: 'get_chat_history',
        params: { chatId: 'chat-1', cursor: '2' },
      });
      respond(socket2, sentFrame(socket2, 2), { items: [msg(3)] });
      await flush();

      // sequence 3 is new; 1 and 2 must not be redelivered across the reconnect.
      expect(onMessage.mock.calls.map(([m]) => (m as ChatMessage).sequence)).toEqual([1, 2, 3]);
    });

    it('does not auto-reconnect when the client itself calls close()', async () => {
      const { client, sockets } = harness;
      await connectAndAuth(client, sockets);
      client.close();
      await wait(0);
      await flush();
      expect(sockets).toHaveLength(1);
    });

    it('does not auto-reconnect after a failed initial authenticate()', async () => {
      const { client, sockets } = harness;
      const connectPromise = client.connect();
      const socket = sockets[0];
      if (!socket) throw new Error('expected a socket');
      socket.open();
      await connectPromise;

      const authPromise = client.authenticate({ token: 'bad-key' });
      respondError(socket, sentFrame(socket, 0), { code: -32001, message: 'unauthorized' });
      await authPromise.catch(() => undefined);

      socket.remoteClose();
      await wait(0);
      await flush();

      // No token was ever successfully established, so no reconnect attempt should follow.
      expect(sockets).toHaveLength(1);
    });

    it('does not schedule another reconnect if close() races an in-flight reconnect attempt', async () => {
      const { client, sockets } = harness;
      await connectAndAuth(client, sockets);
      const socket1 = sockets[0];
      if (!socket1) throw new Error('expected a socket');

      socket1.remoteClose();
      await wait(0); // the reconnect timer fires; reconnect() calls connect(), creating socket2
      await flush();
      expect(sockets).toHaveLength(2);

      // close() while reconnect() is still suspended awaiting socket2's open — this closes
      // socket2 before it ever opens, which used to (incorrectly) trigger another reconnect
      // attempt from reconnect()'s own catch block. That rejection is delivered to reconnect()
      // as a microtask *after* this close() call returns, and any reconnect attempt it might
      // (incorrectly) schedule is a *new* same-delay timer registered *after* the first `wait(0)`
      // below's own timer — so this needs a second wait/flush round for a wrongly-scheduled
      // attempt to actually have fired before the final assertion.
      client.close();
      await wait(0);
      await flush();
      await wait(0);
      await flush();

      expect(sockets).toHaveLength(2);
    });
  });

  describe('S2.10 principal-scoped pushes', () => {
    it('delivers action.pending with no active chat subscription', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onActionPending = vi.fn();
      client.onActionPending(onActionPending);

      const push: ActionPendingPush = {
        actionRequestId: 'ar-1',
        gatekeeperId: 'gk-1',
        title: 'docker container restart',
        description: 'restart container web-1',
        actionKind: { tag: 'docker.container_restart', label: 'docker container restart' },
        awaitDecision: true,
      };
      socket.receive({ jsonrpc: '2.0', method: 'action.pending', params: push });

      expect(onActionPending).toHaveBeenCalledTimes(1);
      expect(onActionPending).toHaveBeenCalledWith(push);
    });

    it('delivers action.updated/task.updated while a different chat is subscribed', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onTaskUpdated = vi.fn();
      client.onTaskUpdated(onTaskUpdated);

      const subscribePromise = client.subscribeChat('chat-1', 0, noopHandlers());
      respond(socket, sentFrame(socket, socket.sent.length - 1), { subscribed: true });
      await flush();
      respond(socket, sentFrame(socket, socket.sent.length - 1), { items: [] });
      await subscribePromise;

      const push: TaskUpdatedPush = { id: 'task-1', status: 'completed' };
      socket.receive({ jsonrpc: '2.0', method: 'task.updated', params: push });

      expect(onTaskUpdated).toHaveBeenCalledTimes(1);
      expect(onTaskUpdated).toHaveBeenCalledWith(push);
    });

    it('delivers notification.created (CB7) whole, and not after unsubscribing', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onCreated = vi.fn();
      const unsubscribe = client.onNotificationCreated(onCreated);

      const push = {
        type: 'notification.created',
        notification: {
          id: 'n-1',
          createdAt: '2026-12-04T08:00:00.000Z',
          readAt: null,
          kind: 'trigger_run_failed',
          subject: { type: 'trigger', id: 'tr-1' },
          data: { failure: 'internal_error' },
        },
      };
      socket.receive({ jsonrpc: '2.0', method: 'notification.created', params: push });
      expect(onCreated).toHaveBeenCalledTimes(1);
      expect(onCreated).toHaveBeenCalledWith(push);

      unsubscribe();
      socket.receive({ jsonrpc: '2.0', method: 'notification.created', params: push });
      expect(onCreated).toHaveBeenCalledTimes(1);
    });

    it('delivers trigger.updated and trigger.run (TR2b) whole, and not after unsubscribing', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onUpdated = vi.fn();
      const onRun = vi.fn();
      const stopUpdated = client.onTriggerUpdated(onUpdated);
      const stopRun = client.onTriggerRun(onRun);

      const updated = { type: 'trigger.updated', trigger: trigger({ status: 'paused' }) };
      const run = { type: 'trigger.run', run: triggerRun({ outcome: 'skipped' }) };
      socket.receive({ jsonrpc: '2.0', method: 'trigger.updated', params: updated });
      socket.receive({ jsonrpc: '2.0', method: 'trigger.run', params: run });
      expect(onUpdated).toHaveBeenCalledTimes(1);
      expect(onUpdated).toHaveBeenCalledWith(updated);
      expect(onRun).toHaveBeenCalledTimes(1);
      expect(onRun).toHaveBeenCalledWith(run);

      stopUpdated();
      stopRun();
      socket.receive({ jsonrpc: '2.0', method: 'trigger.updated', params: updated });
      socket.receive({ jsonrpc: '2.0', method: 'trigger.run', params: run });
      expect(onUpdated).toHaveBeenCalledTimes(1);
      expect(onRun).toHaveBeenCalledTimes(1);
    });

    it('stops delivering to a listener after it unsubscribes', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onActionUpdated = vi.fn();
      const unsubscribe = client.onActionUpdated(onActionUpdated);
      unsubscribe();

      socket.receive({
        jsonrpc: '2.0',
        method: 'action.updated',
        params: { id: 'ar-1', status: 'approved' },
      });

      expect(onActionUpdated).not.toHaveBeenCalled();
    });

    it('survives a reconnect (listener stays registered across a new socket)', async () => {
      const { client, sockets } = harness;
      const socket1 = await connectAndAuth(client, sockets);
      const onTaskUpdated = vi.fn();
      client.onTaskUpdated(onTaskUpdated);

      socket1.remoteClose();
      await wait(0);
      await flush();
      const socket2 = sockets[1];
      if (!socket2) throw new Error('expected a reconnect socket');
      socket2.open();
      await flush();
      respond(socket2, sentFrame(socket2, 0), { authenticated: true });
      await flush();

      const push: TaskUpdatedPush = { id: 'task-2', status: 'failed' };
      socket2.receive({ jsonrpc: '2.0', method: 'task.updated', params: push });

      expect(onTaskUpdated).toHaveBeenCalledTimes(1);
      expect(onTaskUpdated).toHaveBeenCalledWith(push);
    });
  });

  describe('R-63: resynced after a reconnect', () => {
    it('fires once after a reconnect re-authenticates — never on the first connect', async () => {
      const { client, sockets } = harness;
      const onResynced = vi.fn();
      client.onResynced(onResynced);
      const socket1 = await connectAndAuth(client, sockets);
      expect(onResynced).not.toHaveBeenCalled();

      socket1.remoteClose();
      await wait(0);
      await flush();
      const socket2 = sockets[1];
      if (!socket2) throw new Error('expected a reconnect socket');
      socket2.open();
      await flush();
      // Not before the new socket is authenticated — a read issued then could still miss a push.
      expect(onResynced).not.toHaveBeenCalled();
      respond(socket2, sentFrame(socket2, 0), { authenticated: true });
      await flush();

      expect(onResynced).toHaveBeenCalledTimes(1);
    });

    it('does not fire when the reconnect’s authenticate is refused (the session ended)', async () => {
      const { client, sockets } = harness;
      const onResynced = vi.fn();
      client.onResynced(onResynced);
      const socket1 = await connectAndAuth(client, sockets);

      socket1.remoteClose();
      await wait(0);
      await flush();
      const socket2 = sockets[1];
      if (!socket2) throw new Error('expected a reconnect socket');
      socket2.open();
      await flush();
      respondError(socket2, sentFrame(socket2, 0), { code: -32001, message: 'unauthorized' });
      await flush();
      await wait(0);
      await flush();

      expect(onResynced).not.toHaveBeenCalled();
      expect(client.getStatus()).toBe('closed');
    });

    it('a throwing listener neither stops the others nor fails the reconnect', async () => {
      const { client, sockets } = harness;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const second = vi.fn();
      client.onResynced(() => {
        throw new Error('boom');
      });
      client.onResynced(second);
      const socket1 = await connectAndAuth(client, sockets);

      socket1.remoteClose();
      await wait(0);
      await flush();
      const socket2 = sockets[1];
      if (!socket2) throw new Error('expected a reconnect socket');
      socket2.open();
      await flush();
      respond(socket2, sentFrame(socket2, 0), { authenticated: true });
      await flush();

      expect(second).toHaveBeenCalledTimes(1);
      expect(client.getStatus()).toBe('connected');
      expect(sockets).toHaveLength(2);
      warn.mockRestore();
    });

    it('stops delivering after unsubscribe', async () => {
      const { client, sockets } = harness;
      const onResynced = vi.fn();
      const unsubscribe = client.onResynced(onResynced);
      const socket1 = await connectAndAuth(client, sockets);
      unsubscribe();

      socket1.remoteClose();
      await wait(0);
      await flush();
      const socket2 = sockets[1];
      if (!socket2) throw new Error('expected a reconnect socket');
      socket2.open();
      await flush();
      respond(socket2, sentFrame(socket2, 0), { authenticated: true });
      await flush();

      expect(onResynced).not.toHaveBeenCalled();
    });
  });

  describe('connection status', () => {
    it('reports connecting -> connected -> reconnecting -> connected across an unexpected drop', async () => {
      const { client, sockets } = harness;
      const seen: string[] = [];
      client.onStatusChange((status) => seen.push(status));
      expect(client.getStatus()).toBe('closed');

      const socket1 = await connectAndAuth(client, sockets);
      expect(seen).toEqual(['connecting', 'connected']);

      socket1.remoteClose();
      expect(client.getStatus()).toBe('reconnecting');
      await wait(0);
      await flush();
      const socket2 = sockets[1];
      if (!socket2) throw new Error('expected a reconnect socket');
      // Still reconnecting while the new socket is not open yet — never a spurious `connecting`.
      expect(client.getStatus()).toBe('reconnecting');
      socket2.open();
      await flush();

      expect(seen).toEqual(['connecting', 'connected', 'reconnecting', 'connected']);
    });

    it('reports closed after close() and does not fire for unchanged status', async () => {
      const { client, sockets } = harness;
      const seen: string[] = [];
      client.onStatusChange((status) => seen.push(status));
      await connectAndAuth(client, sockets);
      client.close();
      client.close();
      expect(client.getStatus()).toBe('closed');
      expect(seen).toEqual(['connecting', 'connected', 'closed']);
    });

    it('reports closed (not reconnecting) when the socket drops before any successful authenticate', async () => {
      const { client, sockets } = harness;
      const connectPromise = client.connect();
      const socket = sockets[0];
      if (!socket) throw new Error('expected a socket');
      socket.open();
      await connectPromise;
      socket.remoteClose();
      expect(client.getStatus()).toBe('closed');
    });
  });

  describe('typed errors', () => {
    it('surfaces a -32010 error response as TurnAlreadyRunningError', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);

      const sendPromise = client.sendChatMessage('chat-1', 'hello');
      const frame = sentFrame(socket, socket.sent.length - 1);
      expect(frame.method).toBe('send_chat_message');
      respondError(socket, frame, {
        code: -32010,
        message: 'chat chat-1 already has a Turn in progress',
      });

      await expect(sendPromise).rejects.toBeInstanceOf(TurnAlreadyRunningError);
    });

    it('surfaces other JSON-RPC error codes as a generic RpcError, not TurnAlreadyRunningError', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);

      const callPromise = client.call('send_chat_message', { chatId: 'chat-1', text: '' });
      const frame = sentFrame(socket, socket.sent.length - 1);
      respondError(socket, frame, { code: -32602, message: 'invalid params' });

      const err = await callPromise.catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(RpcError);
      expect(err).not.toBeInstanceOf(TurnAlreadyRunningError);
      expect((err as RpcError).code).toBe(-32602);
    });

    // Legacy 320 (UX acceptance of #602): the composer's send refused for U+0000 comes back as
    // its own code, which the console reads as `unstorable_text`, not `invalid_params`.
    it('surfaces a -32017 refusal of a send as an RpcError the console reads as unstorable_text', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);

      const sendPromise = client.sendChatMessage('chat-1', 'pasted\u0000log');
      const frame = sentFrame(socket, socket.sent.length - 1);
      respondError(socket, frame, {
        code: -32017,
        message:
          'capability "send_chat_message": the text at params "text" holds U+0000 (NUL), which cannot be stored — nothing was written; send it again without that character',
      });

      const err = await sendPromise.catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(-32017);
      expect(describeError(err).code).toBe('unstorable_text');
      expect(presentError(err, (zh) => zh).message).toMatch(/^字段「text」里有看不见的 U\+0000/);
    });
  });

  describe('C-005: a message’s files', () => {
    it('a send carries attachmentIds only when it has files, beside the idempotency key', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);

      // Each send stays unanswered; closing at the end fails them, which is not what is tested.
      const unanswered = (sent: Promise<unknown>) => void sent.catch(() => undefined);
      unanswered(client.sendChatMessage('chat-1', 'plain'));
      expect(sentFrame(socket, socket.sent.length - 1).params).toEqual({
        chatId: 'chat-1',
        text: 'plain',
      });
      unanswered(client.sendChatMessage('chat-1', 'keyed', 'k-1', []));
      expect(sentFrame(socket, socket.sent.length - 1).params).toEqual({
        chatId: 'chat-1',
        text: 'keyed',
        idempotencyKey: 'k-1',
      });
      unanswered(client.sendChatMessage('chat-1', 'with files', 'k-2', ['att-1', 'att-2']));
      expect(sentFrame(socket, socket.sent.length - 1).params).toEqual({
        chatId: 'chat-1',
        text: 'with files',
        idempotencyKey: 'k-2',
        attachmentIds: ['att-1', 'att-2'],
      });
      client.close();
    });

    it('delivers chat.attachment whole for the subscribed chat only, and not after unsubscribing', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onAttachment = vi.fn();
      const stop = client.onChatAttachment(onAttachment);
      const push = (chatId: string, id: string) =>
        socket.receive({
          jsonrpc: '2.0',
          method: 'chat.attachment',
          params: { chatId, attachment: { id, chatId, status: 'ready' } },
        });

      // No chat subscribed yet: nothing is delivered.
      push('chat-1', 'att-0');
      const subscribed = client.subscribeChat('chat-1', 0, noopHandlers());
      respond(socket, sentFrame(socket, socket.sent.length - 1), { subscribed: true });
      await flush();
      respond(socket, sentFrame(socket, socket.sent.length - 1), { items: [] });
      await subscribed;

      push('chat-1', 'att-1');
      push('other-chat', 'att-2');
      expect(onAttachment.mock.calls).toEqual([
        [{ chatId: 'chat-1', attachment: { id: 'att-1', chatId: 'chat-1', status: 'ready' } }],
      ]);
      stop();
      push('chat-1', 'att-3');
      expect(onAttachment).toHaveBeenCalledTimes(1);
    });

    it('a refusal of a message’s files over WS reads by its code, not its number', async () => {
      const cases: [number, string, string, string][] = [
        [-32602, 'too_many_files', '文件太多', '这条消息带的文件太多了。'],
        // Review of #1733: the files together, not one file's limit (WS carries no number).
        [-32602, 'too_large', '文件太大', '这条消息带的文件合计太大。去掉一些再发。'],
        [-32011, 'attachment_not_ready', '有文件还没就绪', '有文件还没检查完'],
        [-32011, 'attachment_removed', '文件已经移除', '这个文件已经移除。'],
        [-32011, 'attachment_already_sent', '文件已经发过', '这个文件已经随前面的消息发过了'],
      ];
      const zh = <T>(a: T, _b: T): T => a;
      for (const [number, code, title, sentence] of cases) {
        const err = new RpcError(number, `${code}: attachment att-1 cannot be sent`);
        const described = describeError(err);
        expect(described.code, code).toBe(code);
        expect(presentError(err, zh).title, code).toBe(title);
        expect(presentError(err, zh).message, code).toContain(sentence);
      }
      // Another code under the same numbers, or a coded message under another number, is not one.
      expect(describeError(new RpcError(-32602, 'quota_exceeded: no room')).code).toBe(
        'invalid_params',
      );
      expect(describeError(new RpcError(-32011, 'chat_archived: no')).code).toBe(
        'illegal_transition',
      );
      expect(describeError(new RpcError(-32010, 'attachment_removed: x')).code).toBe(
        'turn_already_running',
      );
    });
  });

  describe('C5: per-call timeout', () => {
    it('rejects with RpcTimeoutError when the socket never answers, logs it, and ignores a late frame', async () => {
      const sockets: FakeWebSocket[] = [];
      const client = new WsClient({
        url: 'ws://kernel.test/ws',
        createSocket: (url) => {
          const socket = new FakeWebSocket(url);
          sockets.push(socket);
          return socket;
        },
        reconnectDelayMs: 0,
        rpcTimeoutMs: 20,
      });
      const socket = await connectAndAuth(client, sockets);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const callPromise = client.call('approve', { actionRequestId: 'ar-1' });
      const frame = sentFrame(socket, socket.sent.length - 1);
      const err = await callPromise.catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(RpcTimeoutError);
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcTimeoutError).code).toBe(RPC_TIMEOUT_CODE);
      expect((err as RpcTimeoutError).method).toBe('approve');
      expect((err as Error).message).toMatch(/approve timed out after 20ms/);
      expect(warn).toHaveBeenCalledTimes(1);

      // The late response has no pending call to land on — nothing throws, nothing resolves twice.
      expect(() => respond(socket, frame, { status: 'approved' })).not.toThrow();
      warn.mockRestore();
    });

    it('a per-call timeoutMs overrides the client default, and a response in time clears it', async () => {
      const sockets: FakeWebSocket[] = [];
      const client = new WsClient({
        url: 'ws://kernel.test/ws',
        createSocket: (url) => {
          const socket = new FakeWebSocket(url);
          sockets.push(socket);
          return socket;
        },
        reconnectDelayMs: 0,
        rpcTimeoutMs: 5,
      });
      const socket = await connectAndAuth(client, sockets);

      const slow = client.call('list_chats', undefined, { timeoutMs: 200 });
      await wait(20);
      respond(socket, sentFrame(socket, socket.sent.length - 1), { items: [] });
      await expect(slow).resolves.toEqual({ items: [] });

      const never = client.call('list_chats', undefined, { timeoutMs: 0 });
      await wait(20);
      respond(socket, sentFrame(socket, socket.sent.length - 1), { items: ['late'] });
      await expect(never).resolves.toEqual({ items: ['late'] });
    });
  });

  describe('C6: seenSequences is dropped once caught up', () => {
    function seenSize(client: WsClient): number {
      const subscription = (
        client as unknown as { activeSubscription?: { seenSequences: Set<number> } }
      ).activeSubscription;
      return subscription?.seenSequences.size ?? -1;
    }

    it('dedupes with the set while paging, then with sequence > lastSeenSequence — the set stays empty', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onMessage = vi.fn();
      const onCaughtUp = vi.fn();

      const subscribePromise = client.subscribeChat(
        'chat-1',
        0,
        noopHandlers({ onMessage, onCaughtUp }),
      );
      respond(socket, sentFrame(socket, socket.sent.length - 1), { subscribed: true });
      await flush();
      // Out-of-order live push during paging: 5 first, the page then brings 4, 5, 6 — 4 must
      // still be delivered (a pure ">" test would drop it), 5 must not be delivered twice.
      socket.receive({
        jsonrpc: '2.0',
        method: 'chat.message',
        params: { chatId: 'chat-1', message: msg(5) },
      });
      expect(seenSize(client)).toBe(1);
      respond(socket, sentFrame(socket, socket.sent.length - 1), {
        items: [msg(4), msg(5), msg(6)],
      });
      await subscribePromise;
      expect(onCaughtUp).toHaveBeenCalledTimes(1);
      expect(onMessage.mock.calls.map(([m]) => (m as ChatMessage).sequence)).toEqual([5, 4, 6]);
      expect(seenSize(client)).toBe(0);

      // Purely live now: a replay of 6 is dropped, 7 and 8 delivered, and the set never grows.
      for (const sequence of [6, 7, 8, 7]) {
        socket.receive({
          jsonrpc: '2.0',
          method: 'chat.message',
          params: { chatId: 'chat-1', message: msg(sequence) },
        });
      }
      expect(onMessage.mock.calls.map(([m]) => (m as ChatMessage).sequence)).toEqual([
        5, 4, 6, 7, 8,
      ]);
      expect(seenSize(client)).toBe(0);
    });

    it('re-arms the paging dedupe across a reconnect and drops it again once re-paged', async () => {
      const { client, sockets } = harness;
      const socket1 = await connectAndAuth(client, sockets);
      const onMessage = vi.fn();

      const subscribePromise = client.subscribeChat('chat-1', 0, noopHandlers({ onMessage }));
      respond(socket1, sentFrame(socket1, socket1.sent.length - 1), { subscribed: true });
      await flush();
      respond(socket1, sentFrame(socket1, socket1.sent.length - 1), { items: [msg(1), msg(2)] });
      await subscribePromise;
      expect(seenSize(client)).toBe(0);

      socket1.remoteClose();
      await wait(0);
      await flush();
      const socket2 = sockets[1];
      if (!socket2) throw new Error('expected a reconnect socket');
      socket2.open();
      await flush();
      respond(socket2, sentFrame(socket2, 0), { authenticated: true });
      await flush();
      respond(socket2, sentFrame(socket2, 1), { subscribed: true });
      await flush();
      // Server convenience replay of 3 lands while the re-page is in flight, then the page also
      // carries 3 — deduped by the (re-armed) set, and 4 delivered.
      socket2.receive({
        jsonrpc: '2.0',
        method: 'chat.message',
        params: { chatId: 'chat-1', message: msg(3) },
      });
      expect(seenSize(client)).toBe(1);
      respond(socket2, sentFrame(socket2, 2), { items: [msg(3), msg(4)] });
      await flush();

      expect(onMessage.mock.calls.map(([m]) => (m as ChatMessage).sequence)).toEqual([1, 2, 3, 4]);
      expect(seenSize(client)).toBe(0);
    });
  });

  // R-16 (review 2026-10-02): a revoked or expired session ends for good instead of
  // re-authenticating every second; every other drop backs off exponentially, with jitter.
  describe('R-16: session end and reconnect backoff', () => {
    /** Drops the authenticated socket and lets the (0 ms) reconnect open a new one and send its
     *  `authenticate` — the caller answers it. */
    async function dropAndReopen(sockets: FakeWebSocket[]): Promise<FakeWebSocket> {
      sockets[sockets.length - 1]?.remoteClose();
      await wait(0);
      await flush();
      const socket = sockets[sockets.length - 1];
      if (!socket) throw new Error('expected a reconnect socket');
      socket.open();
      await flush();
      return socket;
    }

    it('-32001 on a reconnect’s authenticate: session_invalid, closed, and no reconnect loop', async () => {
      const { client, sockets } = harness;
      await connectAndAuth(client, sockets);
      const onSessionEnded = vi.fn();
      client.onSessionEnded(onSessionEnded);

      const socket2 = await dropAndReopen(sockets);
      expect(sentFrame(socket2, 0).method).toBe('authenticate');
      respondError(socket2, sentFrame(socket2, 0), { code: -32001, message: 'unauthorized' });
      await flush();
      await wait(0);
      await flush();
      await wait(0);

      expect(onSessionEnded).toHaveBeenCalledTimes(1);
      expect(onSessionEnded).toHaveBeenCalledWith('session_invalid');
      expect(client.getStatus()).toBe('closed');
      expect(sockets).toHaveLength(2);
    });

    it('an unsolicited -32001 (the kernel kicked the socket): session_invalid at once, no reconnect', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onSessionEnded = vi.fn();
      client.onSessionEnded(onSessionEnded);

      socket.receive({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'unauthorized' },
      });
      await wait(0);
      await flush();
      await wait(0);

      expect(onSessionEnded).toHaveBeenCalledWith('session_invalid');
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
      expect(client.getStatus()).toBe('closed');
      expect(sockets).toHaveLength(1);
    });

    it('-32001 answering an ordinary call (the per-call recheck) rejects that call and ends the session', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onSessionEnded = vi.fn();
      client.onSessionEnded(onSessionEnded);

      const call = client.call('list_chats', {});
      respondError(socket, sentFrame(socket, 1), { code: -32001, message: 'unauthorized' });

      await expect(call).rejects.toMatchObject({ code: -32001 });
      expect(onSessionEnded).toHaveBeenCalledWith('session_invalid');
      await wait(0);
      expect(sockets).toHaveLength(1);
    });

    it('an unsolicited -32002: membership_gone, no reconnect', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onSessionEnded = vi.fn();
      client.onSessionEnded(onSessionEnded);

      socket.receive({ jsonrpc: '2.0', id: null, error: { code: -32002, message: 'gone' } });
      await wait(0);
      await flush();

      expect(onSessionEnded).toHaveBeenCalledTimes(1);
      expect(onSessionEnded).toHaveBeenCalledWith('membership_gone');
      expect(sockets).toHaveLength(1);
    });

    it('-32002 on a reconnect’s authenticate: membership_gone, no reconnect loop', async () => {
      const { client, sockets } = harness;
      await connectAndAuth(client, sockets);
      const onSessionEnded = vi.fn();
      client.onSessionEnded(onSessionEnded);

      const socket2 = await dropAndReopen(sockets);
      respondError(socket2, sentFrame(socket2, 0), {
        code: -32002,
        message: 'no active membership in the requested workspace',
      });
      await flush();
      await wait(0);
      await flush();
      await wait(0);

      expect(onSessionEnded).toHaveBeenCalledWith('membership_gone');
      expect(client.getStatus()).toBe('closed');
      expect(sockets).toHaveLength(2);
    });

    it('-32002 answering an ordinary call is a role refusal, not the end of the session', async () => {
      const { client, sockets } = harness;
      const socket = await connectAndAuth(client, sockets);
      const onSessionEnded = vi.fn();
      client.onSessionEnded(onSessionEnded);

      const call = client.call('stop_agent', { chatId: 'c-1' });
      respondError(socket, sentFrame(socket, 1), { code: -32002, message: 'forbidden' });

      await expect(call).rejects.toMatchObject({ code: -32002 });
      expect(onSessionEnded).not.toHaveBeenCalled();
      expect(client.getStatus()).toBe('connected');
    });

    it('a failed first authenticate() stays the caller’s decision — no session-end event', async () => {
      const { client, sockets } = harness;
      const onSessionEnded = vi.fn();
      client.onSessionEnded(onSessionEnded);
      const connectPromise = client.connect();
      const socket = sockets[0];
      if (!socket) throw new Error('expected a socket');
      socket.open();
      await connectPromise;

      const authPromise = client.authenticate({ workspaceId: 'ws-1' });
      respondError(socket, sentFrame(socket, 0), { code: -32002, message: 'forbidden' });
      await expect(authPromise).rejects.toBeInstanceOf(RpcError);
      expect(onSessionEnded).not.toHaveBeenCalled();
    });

    describe('backoff', () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      function backoffClient(random: () => number): {
        client: WsClient;
        sockets: FakeWebSocket[];
      } {
        const sockets: FakeWebSocket[] = [];
        const client = new WsClient({
          url: 'ws://kernel.test/ws',
          createSocket: (url) => {
            const socket = new FakeWebSocket(url);
            sockets.push(socket);
            return socket;
          },
          reconnectDelayMs: 100,
          maxReconnectDelayMs: 400,
          random,
          rpcTimeoutMs: 0,
        });
        return { client, sockets };
      }

      /** Advances to just before `ms` (no new socket yet), then to `ms` (exactly one more). */
      async function expectReconnectAfter(sockets: FakeWebSocket[], ms: number): Promise<void> {
        const before = sockets.length;
        await vi.advanceTimersByTimeAsync(ms - 1);
        expect(sockets).toHaveLength(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(sockets).toHaveLength(before + 1);
      }

      it('doubles per failed attempt up to the ceiling, and starts over after an authenticated reconnect', async () => {
        vi.useFakeTimers();
        // random() = 0 → the wait is exactly the lower edge of the jitter window (half of it).
        const { client, sockets } = backoffClient(() => 0);
        await connectAndAuth(client, sockets);

        sockets[0]?.remoteClose();
        await expectReconnectAfter(sockets, 50); // window 100
        sockets[1]?.remoteClose(); // fails before opening
        await expectReconnectAfter(sockets, 100); // window 200
        sockets[2]?.remoteClose();
        await expectReconnectAfter(sockets, 200); // window 400
        sockets[3]?.remoteClose();
        await expectReconnectAfter(sockets, 200); // still 400: the ceiling

        // This attempt opens and authenticates — the backoff starts over.
        const socket5 = sockets[4];
        if (!socket5) throw new Error('expected a fifth socket');
        socket5.open();
        await vi.advanceTimersByTimeAsync(0);
        respond(socket5, sentFrame(socket5, 0), { authenticated: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(client.getStatus()).toBe('connected');

        socket5.remoteClose();
        await expectReconnectAfter(sockets, 50);
        client.close();
      });

      it('jitter spreads the wait over the upper half of the window', async () => {
        vi.useFakeTimers();
        const { client, sockets } = backoffClient(() => 0.5);
        await connectAndAuth(client, sockets);

        sockets[0]?.remoteClose();
        await expectReconnectAfter(sockets, 75); // 100/2 + 0.5 × 100/2
        client.close();
      });
    });
  });
  // Legacy 672: a silent drop never closes the socket, so the client pings it and gives up on
  // one that stops answering.
  describe('heartbeat (legacy 672)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function heartbeatClient(): { client: WsClient; sockets: FakeWebSocket[] } {
      const sockets: FakeWebSocket[] = [];
      const client = new WsClient({
        url: 'ws://kernel.test/ws',
        createSocket: (url) => {
          const socket = new FakeWebSocket(url);
          sockets.push(socket);
          return socket;
        },
        reconnectDelayMs: 100,
        maxReconnectDelayMs: 400,
        random: () => 0,
        rpcTimeoutMs: 30_000,
        heartbeatIntervalMs: 1_000,
        heartbeatTimeoutMs: 500,
        connectTimeoutMs: 2_000,
      });
      return { client, sockets };
    }

    function pings(socket: FakeWebSocket): SentFrame[] {
      return socket.sent.filter((frame) => frame.method === 'ping');
    }

    it('refuses a send as not sent when the socket is no longer open but its close has not come yet (legacy 673)', async () => {
      const { client, sockets } = heartbeatClient();
      const socket = await connectAndAuth(client, sockets);
      socket.readyState = FakeWebSocket.CLOSED; // closed, onclose not fired yet
      await expect(client.sendChatMessage('chat-1', 'restart web-1')).rejects.toBeInstanceOf(
        WsNotSentError,
      );
      expect(socket.sent.filter((frame) => frame.method === 'send_chat_message')).toHaveLength(0);
      client.close();
    });

    it('refuses a send as not sent, before it leaves, once the dead socket is given up and while the new one is not yet in (legacy 673)', async () => {
      vi.useFakeTimers();
      const { client, sockets } = heartbeatClient();
      const socket = await connectAndAuth(client, sockets);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(500);
      expect(client.getStatus()).toBe('reconnecting');

      const refused = client.sendChatMessage('chat-1', 'restart web-1', 'k'.repeat(32));
      await expect(refused).rejects.toBeInstanceOf(WsNotSentError);
      expect(socket.sent.filter((frame) => frame.method === 'send_chat_message')).toHaveLength(0);

      // The next socket is open but not yet authenticated: still refused before it leaves.
      await vi.advanceTimersByTimeAsync(100);
      const next = sockets[1];
      if (!next) throw new Error('expected a second socket');
      next.open();
      await expect(client.sendChatMessage('chat-1', 'restart web-1')).rejects.toBeInstanceOf(
        WsNotSentError,
      );
      expect(next.sent.filter((frame) => frame.method === 'send_chat_message')).toHaveLength(0);
      client.close();
    });

    it('pings an authenticated socket, one at a time, and takes any answer as alive', async () => {
      vi.useFakeTimers();
      const { client, sockets } = heartbeatClient();
      const socket = await connectAndAuth(client, sockets);
      expect(pings(socket)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(pings(socket)).toHaveLength(1);
      // The kernel answers a method it lacks with -32601 — still an answer.
      respondError(socket, pings(socket)[0] as SentFrame, {
        code: -32601,
        message: 'unknown method "ping"',
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pings(socket)).toHaveLength(2);
      respond(socket, pings(socket)[1] as SentFrame, {});
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.getStatus()).toBe('connected');
      expect(sockets).toHaveLength(1);
      client.close();
    });

    it('gives up on a socket whose ping goes unanswered: in-flight calls fail as closed, and it reconnects at once', async () => {
      vi.useFakeTimers();
      const { client, sockets } = heartbeatClient();
      const socket = await connectAndAuth(client, sockets);
      const statuses: string[] = [];
      client.onStatusChange((next) => statuses.push(next));
      const send = client.sendChatMessage('chat-1', 'hello', 'k-1');
      const sendFailed = send.catch((err: unknown) => err);

      await vi.advanceTimersByTimeAsync(1_000 + 500);
      expect(statuses).toEqual(['reconnecting']);
      expect(((await sendFailed) as Error).message).toBe('WsClient: connection closed');
      // The network, not the kernel: the first try comes after the base delay, not backed off.
      await vi.advanceTimersByTimeAsync(99);
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(2);
      // The dead socket's late close changes nothing.
      socket.onclose?.({ code: 1006 });
      expect(sockets).toHaveLength(2);
      client.close();
    });

    it('gives up on a reconnect that never opens, and tries again without backing off', async () => {
      vi.useFakeTimers();
      const { client, sockets } = heartbeatClient();
      await connectAndAuth(client, sockets);
      sockets[0]?.remoteClose();
      await vi.advanceTimersByTimeAsync(50);
      expect(sockets).toHaveLength(2);

      // The network is gone: the socket neither opens nor fails.
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(99);
      expect(sockets).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(3);

      // The network is back: this one opens, authenticates, and the page is connected again.
      const socket3 = sockets[2] as FakeWebSocket;
      socket3.open();
      await vi.advanceTimersByTimeAsync(0);
      respond(socket3, sentFrame(socket3, 0), { authenticated: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getStatus()).toBe('connected');
      client.close();
    });

    it('stops pinging once closed', async () => {
      vi.useFakeTimers();
      const { client, sockets } = heartbeatClient();
      const socket = await connectAndAuth(client, sockets);
      client.close();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pings(socket)).toHaveLength(0);
    });
  });
});
