import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatWire, ListEnvelope, TurnStatus } from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { OUTBOX_MAX_ATTEMPTS } from '../../substrate/outbox/index.js';
import { dispatchCapability } from '../gateway/dispatch.js';
import { setAgentRuntimeForHandlers } from '../gateway/handlers.js';
import type { ResolvedCaller } from '../gateway/resolve-caller.js';
import type { AgentRuntimeEventSink } from '../host-bridge/index.js';
import { findAttributableTurn } from '../host-bridge/index.js';
import {
  type ChatPushEvent,
  MAX_TURN_STARTS,
  TurnAlreadyRunningError,
  type TurnQueue,
  createChatEventSink,
  createTurnQueue,
  interruptStaleRunningTurns,
  isTurnOnStart,
  readOpenTurn,
  subscribeToChatPushEvents,
} from './index.js';
import { _resetChatPushEventsForTests } from './push.js';
import { lockAgentTurns } from './turn-queue.js';

/**
 * application/chat/turn-queue (legacy 1180; real Postgres, auto-skip without DATABASE_URL): one
 * person sends in several Chats while their agent is on the first. Each Turn runs once, one after
 * the other in the order sent; what waits is a row, so it outlives a restart and waits out a missing
 * agent-host; it can be stopped; and what the agent did is credited to the Turn that did it.
 *
 * The runtime is the test's own: `TurnStarted` in the outbox is the hand-over to it
 * (`handedOver`), and `end` reports a Turn's end the way agent-host-runtime.ts does, through the
 * event sink, followed by the `TurnCompleted` consumer. The admin agent's queue, which is the same
 * code under its own session, is in application/admin-agent/admin-agent-chat.integration.test.ts.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');
const MIGRATION_0072 = path.join(MIGRATIONS_DIR, 'core', '0072_turn_queue.sql');

interface Sent {
  readonly chatId: string;
  readonly turnId: string;
  readonly turnStatus: TurnStatus;
}

describe.runIf(DATABASE_URL !== undefined)(
  'legacy 1180: a person’s Turns wait for their agent (integration, real Postgres)',
  () => {
    let pool: Pool;
    let sink: AgentRuntimeEventSink;
    let queue: TurnQueue;
    let ready: boolean;
    /** The Turns the runtime will still report the end of (`AgentRuntime.ownsTurnEnd`). */
    let carried: (turnId: string) => boolean;
    /** The Turns `stop_agent` asked the runtime to stop. */
    let runtimeStops: string[];
    let workspaceId: string;
    let ownerId: string;

    function admin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: randomUUID() }, fn, {
        skipRoleSwitch: true,
      });
    }

    function human(principalId = ownerId): ResolvedCaller {
      return {
        channel: 'human',
        principal: {
          workspaceId,
          id: principalId,
          kind: 'human',
          role: 'member',
          displayName: null,
        },
        session: {
          workspaceId,
          id: randomUUID(),
          principalId,
          kind: 'web',
          onBehalfOf: principalId,
          status: 'active',
          createdAt: new Date(),
          expiresAt: null,
        },
      };
    }

    const call = <T>(name: string, params: unknown, as = ownerId) =>
      dispatchCapability({ pool }, human(as), name, params) as Promise<T>;

    async function newChat(as = ownerId): Promise<string> {
      return (await call<{ id: string }>('new_chat', {}, as)).id;
    }

    async function send(chatId: string, text: string, as = ownerId): Promise<Sent> {
      const { turnId, turnStatus } = await call<{ turnId: string; turnStatus: TurnStatus }>(
        'send_chat_message',
        { chatId, text },
        as,
      );
      return { chatId, turnId, turnStatus };
    }

    /** Three Chats, one message in each, one after the other. */
    async function sendInThreeChats(): Promise<[Sent, Sent, Sent]> {
      const first = await send(await newChat(), 'one');
      const second = await send(await newChat(), 'two');
      const third = await send(await newChat(), 'three');
      return [first, second, third];
    }

    async function turn(
      turnId: string,
    ): Promise<{ status: TurnStatus; metadata: Record<string, unknown>; startedAt: Date | null }> {
      const result = await admin((client) =>
        client.query<{
          status: TurnStatus;
          metadata: Record<string, unknown>;
          startedAt: Date | null;
        }>(
          `select status, metadata, started_at as "startedAt" from activities
           where workspace_id = $1 and id = $2`,
          [workspaceId, turnId],
        ),
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error(`no Turn ${turnId}`);
      return row;
    }

    const statuses = async (...turns: Sent[]) =>
      Promise.all(turns.map(async ({ turnId }) => (await turn(turnId)).status));

    /** The Turns handed to the runtime, in order: one `TurnStarted` per start. */
    async function handedOver(): Promise<string[]> {
      const result = await admin((client) =>
        client.query<{ turn_id: string }>(
          `select payload ->> 'turnId' as turn_id from outbox
           where workspace_id = $1 and event_type = 'TurnStarted' order by id`,
          [workspaceId],
        ),
      );
      return result.rows.map((row) => row.turn_id);
    }

    /** The `TurnCompleted` events of a Turn, delivered. */
    async function deliverTurnCompleted(turnId: string): Promise<number> {
      const result = await admin((client) =>
        client.query<{ payload: Parameters<TurnQueue['onTurnCompleted']>[0] }>(
          `select payload from outbox
           where workspace_id = $1 and event_type = 'TurnCompleted' and payload ->> 'turnId' = $2`,
          [workspaceId, turnId],
        ),
      );
      for (const row of result.rows) await queue.onTurnCompleted(row.payload);
      return result.rows.length;
    }

    async function end(
      { chatId, turnId }: Sent,
      status: 'completed' | 'failed' | 'interrupted' = 'completed',
      as = ownerId,
    ): Promise<void> {
      await sink.handle({
        type: 'turnEnded',
        status,
        workspaceId,
        chatId,
        turnId,
        principalId: as,
      });
      await deliverTurnCompleted(turnId);
    }

    const agentBusy = ({ chatId, turnId }: Sent, startAttempt: number) =>
      sink.handle({
        type: 'agentBusy',
        workspaceId,
        chatId,
        turnId,
        principalId: ownerId,
        startAttempt,
      });

    /** Whether the consumer gives the agent the message for the `TurnStarted` of this start. */
    const isOnStart = ({ turnId }: Sent, startAttempt?: number) =>
      withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        isTurnOnStart(client, workspaceId, turnId, startAttempt),
      );

    /** The last thing the Chat shows. */
    async function lastMessage(chatId: string): Promise<{ kind?: string; content: unknown }> {
      const history = await call<{ items: { kind?: string; content: unknown }[] }>(
        'get_chat_history',
        { chatId },
      );
      const last = history.items.at(-1);
      if (last === undefined) throw new Error(`Chat ${chatId} is empty`);
      return last;
    }

    const newQueue = (over: { maxWaitMs?: number; lostTurnAfterMs?: number } = {}) =>
      createTurnQueue({
        pool,
        runtimeReady: () => ready,
        ownsTurnEnd: (turnId) => carried(turnId),
        log: () => {},
        ...over,
      });

    async function newMember(): Promise<string> {
      const id = randomUUID();
      await admin((client) =>
        client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'member', 'someone')`,
          [workspaceId, id],
        ),
      );
      return id;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      sink = createChatEventSink({ pool });
    });

    beforeEach(async () => {
      workspaceId = randomUUID();
      await admin((client) =>
        client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'turn-queue-test',
        ]),
      );
      ownerId = await newMember();
      ready = true;
      runtimeStops = [];
      carried = () => true;
      queue = newQueue();
      setAgentRuntimeForHandlers({
        startTurn: async () => {},
        stopTurn: async (turnId) => {
          runtimeStops.push(turnId);
          return true;
        },
      });
    });

    afterEach(() => {
      _resetChatPushEventsForTests();
    });

    afterAll(async () => {
      await pool.end();
    });

    it('messages sent in three Chats run one at a time, in the order sent, each once', async () => {
      const [first, second, third] = await sendInThreeChats();
      expect([first, second, third].map((sent) => sent.turnStatus)).toEqual([
        'running',
        'queued',
        'queued',
      ]);
      expect(await handedOver()).toEqual([first.turnId]);

      await end(first);
      expect(await statuses(first, second, third)).toEqual(['completed', 'running', 'queued']);
      expect(await handedOver()).toEqual([first.turnId, second.turnId]);

      // A failed Turn frees the agent just the same.
      await end(second, 'failed');
      expect(await statuses(second, third)).toEqual(['failed', 'running']);
      await end(third);
      expect(await statuses(third)).toEqual(['completed']);
      expect(await handedOver()).toEqual([first.turnId, second.turnId, third.turnId]);
    });

    it('messages sent at the same moment: exactly one runs, none is refused, and a repeated TurnCompleted starts nothing twice', async () => {
      const chats = await Promise.all([newChat(), newChat(), newChat(), newChat()]);
      const sent = await Promise.all(chats.map((chatId, i) => send(chatId, `message ${i}`)));
      expect(sent.map((one) => one.turnStatus).sort()).toEqual([
        'queued',
        'queued',
        'queued',
        'running',
      ]);

      for (let ended = 0; ended < sent.length; ended += 1) {
        const running = [];
        for (const one of sent)
          if ((await turn(one.turnId)).status === 'running') running.push(one);
        expect(running).toHaveLength(1);
        const [now] = running as [Sent];
        await end(now);
        // The outbox delivers at least once, and the sweep runs beside it.
        await Promise.all([deliverTurnCompleted(now.turnId), queue.sweep(), queue.sweep()]);
      }
      expect(await statuses(...sent)).toEqual(sent.map(() => 'completed'));
      const started = await handedOver();
      expect([...started].sort()).toEqual(sent.map((one) => one.turnId).sort());
    });

    it('each queued Turn starts with its own Chat’s message', async () => {
      const [first, second] = await sendInThreeChats();
      await end(first);
      const started = await admin((client) =>
        client.query<{ chat_id: string; text: string }>(
          `select m.chat_id, m.content ->> 'text' as text
           from outbox o join chat_messages m
             on m.workspace_id = o.workspace_id and m.id = (o.payload ->> 'chatMessageId')::uuid
           where o.workspace_id = $1 and o.event_type = 'TurnStarted'
             and o.payload ->> 'turnId' = $2`,
          [workspaceId, second.turnId],
        ),
      );
      expect(started.rows).toEqual([{ chat_id: second.chatId, text: 'two' }]);
    });

    it('the Chat says it waits, is told when it starts, and takes no second message meanwhile', async () => {
      const first = await send(await newChat(), 'one');
      const waiting = await newChat();
      const pushed: ChatPushEvent[] = [];
      subscribeToChatPushEvents(waiting, (event) => pushed.push(event));
      const reader = { workspaceId, principalId: ownerId };
      expect(await readOpenTurn(pool, reader, waiting)).toBeNull();
      const second = await send(waiting, 'two');
      const queued = { turnId: second.turnId, turnStatus: 'queued' };
      expect(pushed).toContainEqual({ type: 'chat.metadata', chatId: waiting, metadata: queued });
      expect(await readOpenTurn(pool, reader, waiting)).toEqual(queued);
      // Private to its owner: no one else learns that it waits.
      expect(
        await readOpenTurn(pool, { workspaceId, principalId: await newMember() }, waiting),
      ).toBeNull();
      const chat = (await call<ListEnvelope<ChatWire>>('list_chats', {})).items.find(
        (one) => one.id === second.chatId,
      );
      expect(chat).toMatchObject({ hasRunningTurn: false, hasQueuedTurn: true });
      await expect(send(second.chatId, 'and another')).rejects.toBeInstanceOf(
        TurnAlreadyRunningError,
      );

      pushed.length = 0;
      await end(first);
      expect(pushed).toEqual([
        {
          type: 'chat.metadata',
          chatId: second.chatId,
          metadata: { turnId: second.turnId, turnStatus: 'running' },
        },
      ]);
      const after = (await call<ListEnvelope<ChatWire>>('list_chats', {})).items.find(
        (one) => one.id === second.chatId,
      );
      expect(after).toMatchObject({ hasRunningTurn: true, hasQueuedTurn: false });
    });

    it('two people’s agents do not wait for each other', async () => {
      const other = await newMember();
      const mine = await send(await newChat(), 'mine');
      const theirs = await send(await newChat(other), 'theirs', other);
      expect([mine.turnStatus, theirs.turnStatus]).toEqual(['running', 'running']);

      const mineNext = await send(await newChat(), 'mine too');
      const theirsNext = await send(await newChat(other), 'theirs too', other);
      await end(theirs, 'completed', other);
      expect(await statuses(mine, mineNext, theirsNext)).toEqual(['running', 'queued', 'running']);
    });

    it('Stop on a queued Turn ends it interrupted: it never reaches the agent, the one after it moves up', async () => {
      const [first, second, third] = await sendInThreeChats();
      const pushed: ChatPushEvent[] = [];
      subscribeToChatPushEvents(second.chatId, (event) => pushed.push(event));

      await expect(call('stop_agent', { chatId: second.chatId })).resolves.toEqual({
        stopped: true,
      });
      expect(runtimeStops).toEqual([]);
      expect(await statuses(first, second, third)).toEqual(['running', 'interrupted', 'queued']);
      expect(pushed).toContainEqual({
        type: 'chat.metadata',
        chatId: second.chatId,
        metadata: { turnId: second.turnId, turnStatus: 'interrupted' },
      });
      expect(await deliverTurnCompleted(second.turnId)).toBe(1);
      expect(await statuses(first, third)).toEqual(['running', 'queued']);

      await end(first);
      expect(await statuses(third)).toEqual(['running']);
      expect(await handedOver()).toEqual([first.turnId, third.turnId]);
      // The Chat takes the next message.
      expect((await send(second.chatId, 'again')).turnStatus).toBe('queued');
    });

    it('Stop racing the start: either the Turn never started, or the runtime was told to stop it', async () => {
      for (let round = 0; round < 8; round += 1) {
        runtimeStops = [];
        const first = await send(await newChat(), 'one');
        const second = await send(await newChat(), 'two');
        await sink.handle({
          type: 'turnEnded',
          status: 'completed',
          workspaceId,
          chatId: first.chatId,
          turnId: first.turnId,
          principalId: ownerId,
        });
        await Promise.all([
          queue.sweep(),
          call<{ stopped: boolean }>('stop_agent', { chatId: second.chatId }),
        ]);

        const started = (await handedOver()).includes(second.turnId);
        const { status } = await turn(second.turnId);
        if (started) {
          expect(status).toBe('running');
          expect(runtimeStops).toEqual([second.turnId]);
          await end(second, 'interrupted');
        } else {
          expect(status).toBe('interrupted');
          expect(runtimeStops).toEqual([]);
        }
      }
    });

    it('a kernel restart interrupts the running Turn only; what waited starts afterwards, once', async () => {
      const [first, second, third] = await sendInThreeChats();
      await interruptStaleRunningTurns({ pool });
      expect(await statuses(first, second, third)).toEqual(['interrupted', 'queued', 'queued']);

      // The new process: agent-host is not connected yet.
      const restarted = newQueue();
      ready = false;
      await restarted.sweep();
      expect(await statuses(second, third)).toEqual(['queued', 'queued']);

      ready = true;
      await Promise.all([restarted.sweep(), restarted.sweep()]);
      expect(await statuses(second, third)).toEqual(['running', 'queued']);
      expect(await handedOver()).toEqual([first.turnId, second.turnId]);
    });

    it('while no agent-host is connected nothing leaves the queue; the sweep starts it once one is', async () => {
      const [first, second, third] = await sendInThreeChats();
      ready = false;
      await end(first, 'failed');
      await queue.sweep();
      expect(await statuses(first, second, third)).toEqual(['failed', 'queued', 'queued']);

      ready = true;
      await queue.sweep();
      expect(await statuses(second, third)).toEqual(['running', 'queued']);
    });

    it('a Turn agent-host was still too busy for goes back to its place, and says so', async () => {
      const [first, second, third] = await sendInThreeChats();
      expect((await turn(second.turnId)).startedAt).toBeNull();
      await end(first);
      expect(await turn(second.turnId)).toMatchObject({
        startedAt: expect.any(Date),
        metadata: { startAttempt: 1 },
      });
      const pushed: ChatPushEvent[] = [];
      subscribeToChatPushEvents(second.chatId, (event) => pushed.push(event));

      await agentBusy(second, 1);
      expect(await statuses(second, third)).toEqual(['queued', 'queued']);
      expect((await turn(second.turnId)).startedAt).toBeNull();
      expect(pushed).toEqual([
        {
          type: 'chat.metadata',
          chatId: second.chatId,
          metadata: { turnId: second.turnId, turnStatus: 'queued' },
        },
      ]);

      await queue.sweep();
      expect(await statuses(second, third)).toEqual(['running', 'queued']);
      expect(await handedOver()).toEqual([first.turnId, second.turnId, second.turnId]);
    });

    it('an event or a refusal about an earlier start of a Turn does nothing: it is given to the agent once per start', async () => {
      const [first, second] = await sendInThreeChats();
      // An event written before starts were numbered is about the first.
      expect([await isOnStart(first, 1), await isOnStart(first)]).toEqual([true, true]);
      expect(await isOnStart(second, 1)).toBe(false);

      await end(first);
      await agentBusy(second, 1);
      expect(await isOnStart(second, 1)).toBe(false);
      await queue.sweep();
      // The first event again: the kernel stopped after the Turn went back, before the event was
      // marked delivered.
      expect([await isOnStart(second, 1), await isOnStart(second)]).toEqual([false, false]);
      expect(await isOnStart(second, 2)).toBe(true);

      await agentBusy(second, 1);
      expect(await statuses(second)).toEqual(['running']);
      await agentBusy(second, 2);
      expect(await statuses(second)).toEqual(['queued']);
    });

    it('refused as busy after Stop it ends interrupted; refused too often it ends failed, and the Chat says why', async () => {
      const [first, second, third] = await sendInThreeChats();
      await end(first);
      await call('stop_agent', { chatId: second.chatId });
      expect(runtimeStops).toEqual([second.turnId]);
      await agentBusy(second, 1);
      expect(await statuses(second)).toEqual(['interrupted']);
      await deliverTurnCompleted(second.turnId);

      for (let start = 1; start < MAX_TURN_STARTS; start += 1) {
        expect(await statuses(third)).toEqual(['running']);
        await agentBusy(third, start);
        await queue.sweep();
      }
      await agentBusy(third, MAX_TURN_STARTS);
      expect(await turn(third.turnId)).toMatchObject({
        status: 'failed',
        metadata: { notStarted: 'agent_busy' },
      });
      expect(await lastMessage(third.chatId)).toMatchObject({
        kind: 'system.turn_not_started',
        content: { reason: 'agent_busy', turnId: third.turnId },
      });
      // A late one about a Turn that has ended changes nothing.
      await agentBusy(third, MAX_TURN_STARTS);
      expect(await statuses(third)).toEqual(['failed']);
    });

    it('what waited too long is not answered by surprise: it ends failed, its Chat says so, and later ones go on', async () => {
      const [first, second, third] = await sendInThreeChats();
      await admin((client) =>
        client.query(
          `update activities set created_at = now() - interval '61 minutes'
           where workspace_id = $1 and id = any($2::uuid[])`,
          [workspaceId, [first.turnId, second.turnId]],
        ),
      );
      // Also while no agent-host is connected: that is one way to wait this long.
      ready = false;
      await queue.sweep();
      // One that runs may take as long as it needs.
      expect(await statuses(first, second, third)).toEqual(['running', 'failed', 'queued']);
      expect(await turn(second.turnId)).toMatchObject({
        startedAt: null,
        metadata: { notStarted: 'waited_too_long' },
      });
      expect(await lastMessage(second.chatId)).toMatchObject({
        kind: 'system.turn_not_started',
        content: { reason: 'waited_too_long', turnId: second.turnId },
      });

      ready = true;
      await end(first);
      expect(await statuses(third)).toEqual(['running']);
      expect(await handedOver()).toEqual([first.turnId, third.turnId]);
      expect((await send(second.chatId, 'again')).turnStatus).toBe('queued');
    });

    it('a running Turn the runtime no longer carries does not hold up the person’s other Chats', async () => {
      queue = newQueue({ lostTurnAfterMs: 0 });
      const [first, second] = await sendInThreeChats();
      carried = (turnId) => turnId !== first.turnId;
      // On its way to the runtime: its event is still to be delivered.
      await queue.sweep();
      await queue.sweep();
      expect(await statuses(first, second)).toEqual(['running', 'queued']);

      const dispatched = () =>
        admin((client) =>
          client.query('update outbox set dispatched_at = now() where workspace_id = $1', [
            workspaceId,
          ]),
        );
      await dispatched();
      // It ended, and the end could not be stored.
      await queue.sweep();
      expect(await turn(first.turnId)).toMatchObject({
        status: 'interrupted',
        metadata: { endLost: true },
      });
      expect(await statuses(second)).toEqual(['running']);

      // One the runtime still carries is left alone, however often it is looked at.
      await dispatched();
      await queue.sweep();
      await queue.sweep();
      expect(await statuses(second)).toEqual(['running']);
    });

    it('a Turn that is just being handed over or back is not taken for lost', async () => {
      const [first] = await sendInThreeChats();
      await admin((client) =>
        client.query('update outbox set dispatched_at = now() where workspace_id = $1', [
          workspaceId,
        ]),
      );
      carried = () => false;
      await queue.sweep();
      await queue.sweep();
      expect(await statuses(first)).toEqual(['running']);
    });

    it('a Turn whose hand-over was given up on ends failed, its Chat says why, and the next starts', async () => {
      queue = newQueue({ lostTurnAfterMs: 0 });
      const [first, second] = await sendInThreeChats();
      carried = () => false;
      await admin((client) =>
        client.query(
          `update outbox set attempts = $2
           where workspace_id = $1 and event_type = 'TurnStarted'`,
          [workspaceId, OUTBOX_MAX_ATTEMPTS],
        ),
      );
      await queue.sweep();
      expect(await turn(first.turnId)).toMatchObject({
        status: 'failed',
        metadata: { notStarted: 'agent_start_failed' },
      });
      expect(await lastMessage(first.chatId)).toMatchObject({
        kind: 'system.turn_not_started',
        content: { reason: 'agent_start_failed' },
      });
      expect(await statuses(second)).toEqual(['running']);
    });

    it('the same message sent twice at once while the agent is busy is one Turn, and both get it', async () => {
      await send(await newChat(), 'one');
      const chatId = await newChat();
      const params = { chatId, text: 'two', idempotencyKey: randomUUID() };
      const sent = await Promise.all(
        [0, 1, 2].map(() =>
          call<{ turnId: string; turnStatus: string }>('send_chat_message', params),
        ),
      );
      expect(new Set(sent.map((one) => one.turnId)).size).toBe(1);
      expect(sent.map((one) => one.turnStatus)).toEqual(['queued', 'queued', 'queued']);
    });

    it('what the agent did goes to the Turn that was running then — reported late, or beside Turns that never ran', async () => {
      const [first, second, third] = await sendInThreeChats();
      const attributed = (at?: Date) =>
        withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          findAttributableTurn(client, {
            workspaceId,
            principalId: ownerId,
            ...(at === undefined ? {} : { at }),
          }),
        );
      const beforeAny = new Date(Date.now() - 60_000);
      expect(await attributed(beforeAny)).toBeUndefined();
      // The two waiting were sent later than the one running: neither is the answer.
      expect(await attributed()).toEqual({ id: first.turnId, wasRunning: true });
      const duringFirst = new Date();
      expect(await attributed(duringFirst)).toEqual({ id: first.turnId, wasRunning: true });

      await new Promise((resolve) => setTimeout(resolve, 20));
      await end(first);
      // The report of the first Turn's last call arrives once the second is running.
      expect(await attributed()).toEqual({ id: second.turnId, wasRunning: true });
      expect(await attributed(duringFirst)).toEqual({ id: first.turnId, wasRunning: false });

      // Stopped while it waited: it did nothing, however recent.
      await call('stop_agent', { chatId: third.chatId });
      await end(second);
      expect(await attributed()).toEqual({ id: second.turnId, wasRunning: false });
      expect(await attributed(new Date())).toEqual({ id: second.turnId, wasRunning: false });
    });

    it('a message sent while the Turn before it was ending begins after that end: the last call of the one before stays its own', async () => {
      const [firstChat, secondChat] = [await newChat(), await newChat()];
      const first = await send(firstChat, 'one');
      // The second message's transaction opens, and waits for the agent's lock while the first ends.
      const holder = await pool.connect();
      let sending: Promise<Sent>;
      let lastCallAt: Date;
      try {
        await holder.query('begin');
        await lockAgentTurns(holder, { workspaceId, principalId: ownerId, agentKind: 'entry' });
        sending = send(secondChat, 'two');
        await vi.waitFor(
          async () => {
            const waiting = await pool.query(
              `select 1 from pg_locks where locktype = 'advisory' and not granted`,
            );
            expect(waiting.rows.length).toBeGreaterThan(0);
          },
          { timeout: 5000, interval: 20 },
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        lastCallAt = new Date();
        await sink.handle({
          type: 'turnEnded',
          status: 'completed',
          workspaceId,
          chatId: first.chatId,
          turnId: first.turnId,
          principalId: ownerId,
        });
        await holder.query('commit');
      } finally {
        holder.release();
      }
      const second = await sending;
      expect(second.turnStatus).toBe('running');
      expect(
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          findAttributableTurn(client, { workspaceId, principalId: ownerId, at: lastCallAt }),
        ),
      ).toEqual({ id: first.turnId, wasRunning: false });
    });

    it('a Turn that ran for longer than the attribution window still gets what is reported right after its end', async () => {
      const first = await send(await newChat(), 'one');
      await admin((client) =>
        client.query(
          `update activities set created_at = now() - interval '11 minutes',
                  started_at = now() - interval '10 minutes'
           where workspace_id = $1 and id = $2`,
          [workspaceId, first.turnId],
        ),
      );
      await end(first);
      expect(
        await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          findAttributableTurn(client, { workspaceId, principalId: ownerId }),
        ),
      ).toEqual({ id: first.turnId, wasRunning: false });
    });

    it('a call reported in the millisecond its Turn began in is that Turn’s', async () => {
      const first = await send(await newChat(), 'one');
      await admin((client) =>
        client.query(
          `update activities set started_at = '2026-12-24T12:00:00.123456Z',
                  created_at = '2026-12-24T12:00:00Z'
           where workspace_id = $1 and id = $2`,
          [workspaceId, first.turnId],
        ),
      );
      const attributed = (at: string) =>
        withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
          findAttributableTurn(client, { workspaceId, principalId: ownerId, at: new Date(at) }),
        );
      expect(await attributed('2026-12-24T12:00:00.123Z')).toEqual({
        id: first.turnId,
        wasRunning: true,
      });
      expect(await attributed('2026-12-24T12:00:00.122Z')).toBeUndefined();
    });

    it('a new message goes behind one that waits, also in the moment when nothing runs', async () => {
      const [first, second, third] = await sendInThreeChats();
      // The first has ended; its `TurnCompleted` is still to be delivered.
      await sink.handle({
        type: 'turnEnded',
        status: 'completed',
        workspaceId,
        chatId: first.chatId,
        turnId: first.turnId,
        principalId: ownerId,
      });
      const fourth = await send(await newChat(), 'four');
      expect(fourth.turnStatus).toBe('queued');
      await deliverTurnCompleted(first.turnId);
      await end(second);
      await end(third);
      expect(await handedOver()).toEqual([
        first.turnId,
        second.turnId,
        third.turnId,
        fourth.turnId,
      ]);
    });

    it('list_chat_turns says when a Turn began, not when its message was sent; nothing while it waits', async () => {
      const [first, second] = await sendInThreeChats();
      const startedAt = async ({ chatId }: Sent) => {
        const page = await call<{ items: { startedAt: string | null }[] }>('list_chat_turns', {
          chatId,
        });
        return page.items.map((item) => item.startedAt);
      };
      expect(await startedAt(second)).toEqual([null]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const before = Date.now();
      await end(first);
      const [began] = await startedAt(second);
      expect(began).toBe((await turn(second.turnId)).startedAt?.toISOString());
      expect(Date.parse(began ?? '')).toBeGreaterThanOrEqual(before);
    });

    it('core 0072: the database holds one running Turn per agent and one unfinished Turn per Chat, whoever writes', async () => {
      const [first, second] = await sendInThreeChats();
      await expect(
        admin((client) =>
          client.query(
            "update activities set status = 'running' where workspace_id = $1 and id = $2",
            [workspaceId, second.turnId],
          ),
        ),
      ).rejects.toMatchObject({ constraint: 'activities_one_running_turn_per_agent_uidx' });
      await expect(
        admin((client) =>
          client.query(
            `insert into activities
               (workspace_id, kind, chat_id, status, metadata, started_by, started_at)
             values ($1, 'agent_turn', $2, 'queued', '{"startAttempt": 0}', $3, null)`,
            [workspaceId, first.chatId, ownerId],
          ),
        ),
      ).rejects.toMatchObject({ constraint: 'activities_one_open_turn_per_chat_uidx' });
      // One in the queue has not started, and its starts are numbered, whatever is written.
      await expect(
        admin((client) =>
          client.query(
            `update activities set metadata = metadata - 'startAttempt'
             where workspace_id = $1 and id = $2`,
            [workspaceId, second.turnId],
          ),
        ),
      ).rejects.toMatchObject({ constraint: 'activities_queued_not_started_check' });
      await expect(
        admin((client) =>
          client.query(
            'update activities set started_at = now() where workspace_id = $1 and id = $2',
            [workspaceId, second.turnId],
          ),
        ),
      ).rejects.toMatchObject({ constraint: 'activities_queued_not_started_check' });
    });

    it('core 0072 over a previous release’s rows: Turns began when they were created; that release can go on running several of an agent at once', async () => {
      const chats = await Promise.all([newChat(), newChat(), newChat(), newChat()]);
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(
          `alter table activities drop column started_at;
           drop index activities_one_running_turn_per_agent_uidx,
             activities_one_open_turn_per_chat_uidx, activities_open_turns_idx;`,
        );
        const insert = async (
          chatId: string | null,
          status: string,
          minutesAgo: number,
          metadata: object = {},
          kind = 'agent_turn',
        ) => {
          const result = await client.query<{ id: string }>(
            `insert into activities
               (workspace_id, kind, chat_id, status, started_by, created_at, metadata)
             values ($1, $2, $3, $4, $5, now() - $6::int * interval '1 minute', $7::jsonb)
             returning id`,
            [workspaceId, kind, chatId, status, ownerId, minutesAgo, JSON.stringify(metadata)],
          );
          return result.rows[0]?.id as string;
        };
        const [a, b, c, d] = chats as [string, string, string, string];
        const done = await insert(a, 'completed', 30);
        const older = await insert(a, 'running', 20);
        const newer = await insert(b, 'running', 10);
        const adminOlder = await insert(c, 'running', 20, { sessionKind: 'admin_agent' });
        const adminNewer = await insert(d, 'running', 5, { sessionKind: 'admin_agent' });
        const other = await insert(null, 'running', 30, {}, 'worker_run');

        await client.query(readFileSync(MIGRATION_0072, 'utf8'));

        const rows = await client.query<{ id: string; status: string; begun: string | null }>(
          `select id, status, case when started_at is null then null
                                   when started_at = created_at then 'when created'
                                   else 'another time' end as begun
           from activities where workspace_id = $1`,
          [workspaceId],
        );
        expect(
          Object.fromEntries(rows.rows.map((row) => [row.id, [row.status, row.begun]])),
        ).toEqual({
          [done]: ['completed', 'when created'],
          [older]: ['running', 'when created'],
          [newer]: ['running', 'when created'],
          [adminOlder]: ['running', 'when created'],
          [adminNewer]: ['running', 'when created'],
          [other]: ['running', null],
        });
        // What the previous release writes after a rollback of the code alone: it does not name the
        // column, and begins another Turn beside one of the same agent that runs.
        await client.query(
          "update activities set status = 'completed', ended_at = now() where id = $1",
          [newer],
        );
        const next = await insert(b, 'running', 0);
        const begun = await client.query(
          'select 1 from activities where id = $1 and started_at = now()',
          [next],
        );
        expect(begun.rows).toHaveLength(1);
      } finally {
        await client.query('rollback');
        client.release();
      }
    });
  },
);
