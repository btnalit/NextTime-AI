import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type KernelToAgentHostFrame,
  type LlmUsageRefusalScope,
  MODEL_CALL_FAILURE_VALUES,
} from '@nexttime/shared';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { type PoolLike, createPool, withWorkspace } from '../../adapters/db/pool.js';
import { entryScope, issueHandle } from '../../governance/capability/index.js';
import { generateEphemeralHandleKeyPair } from '../../governance/capability/keys.js';
import { nextUtcMidnight } from '../../governance/llm-usage/index.js';
import { createBackgroundServices } from '../../index.js';
import {
  type ChatPushEvent,
  createChatEventSink,
  interruptStaleRunningTurns,
  subscribeToChatPushEvents,
} from '../chat/index.js';
import type { AgentHostLink, AgentRuntimeEventSink } from '../host-bridge/index.js';
import { AgentHostRuntime } from '../host-bridge/index.js';
import { dispatchCapability } from './dispatch.js';
import { setAgentRuntimeForHandlers } from './handlers.js';
import type { ResolvedCaller } from './resolve-caller.js';

/**
 * Integration test (real Postgres; auto-skips without DATABASE_URL) for 2026-10-02 review R-55: a
 * stopped, interrupted or failed Turn can no longer start or finish, and its terminal status is
 * never overwritten. Real database because the guard is the UPDATE itself (`endTurn`'s
 * `status = any(<TURN_TRANSITIONS sources>)` and its stop-intent rule) and because the TurnStarted
 * check reads the Activity row through `createBackgroundServices`' own wiring. Also R-56's chat-level
 * outcome: after an agent-host link flap, the replayed terminal frames end the Turn and the chat
 * takes the next message. And the Turn-end ordering invariant: when a Turn reaches its terminal
 * status, every assistant message the kernel received for it is already committed, and a client is
 * told the Turn ended only after that commit. And legacy 589: a Turn whose every model call llm-proxy
 * refused for a spent workspace budget ends `failed` with a `system.model_refused` message.
 */

const DATABASE_URL = process.env.DATABASE_URL;

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

describe.runIf(DATABASE_URL !== undefined)(
  'R-55 Turn terminal-state integrity (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    /** The owner's console: a message is answered only while the session it was sent in lasts. */
    const webSessionId = randomUUID();
    let sink: AgentRuntimeEventSink;
    /** `sink` on `refusingMessagePool()` — see `UNSTORABLE`. */
    let refusingSink: AgentRuntimeEventSink;
    let privateKey: Awaited<ReturnType<typeof generateEphemeralHandleKeyPair>>['privateKey'];

    function admin<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      return withWorkspace(pool, { workspaceId, principalId: randomUUID() }, fn, {
        skipRoleSwitch: true,
      });
    }

    function human(): ResolvedCaller {
      return {
        channel: 'human',
        principal: { workspaceId, id: ownerId, kind: 'human', role: 'member', displayName: null },
        session: {
          workspaceId,
          id: webSessionId,
          principalId: ownerId,
          kind: 'web',
          onBehalfOf: ownerId,
          status: 'active',
          createdAt: new Date(),
          expiresAt: null,
        },
      };
    }

    function entryHandle(): ResolvedCaller {
      return {
        channel: 'handle',
        claims: {
          ws: workspaceId,
          sid: randomUUID(),
          obo: ownerId,
          scope: { capabilities: ['report_turn'], resources: {} },
          jti: randomUUID(),
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
      };
    }

    async function startTurn(): Promise<{ chatId: string; turnId: string }> {
      const chat = (await dispatchCapability({ pool }, human(), 'new_chat', {})) as { id: string };
      const { turnId } = (await dispatchCapability({ pool }, human(), 'send_chat_message', {
        chatId: chat.id,
        text: 'hello',
      })) as { turnId: string };
      return { chatId: chat.id, turnId };
    }

    async function turnRow(
      turnId: string,
    ): Promise<{ status: string; metadata: Record<string, unknown> } | undefined> {
      const result = await admin((client) =>
        client.query<{ status: string; metadata: Record<string, unknown> }>(
          'select status, metadata from activities where workspace_id = $1 and id = $2',
          [workspaceId, turnId],
        ),
      );
      return result.rows[0];
    }

    async function turnCompletedStatuses(turnId: string): Promise<string[]> {
      const result = await admin((client) =>
        client.query<{ status: string }>(
          `select payload->>'status' as status from outbox
           where workspace_id = $1 and event_type = 'TurnCompleted' and payload->>'turnId' = $2
           order by id`,
          [workspaceId, turnId],
        ),
      );
      return result.rows.map((row) => row.status);
    }

    function turnEnded(
      chatId: string,
      turnId: string,
      status: 'completed' | 'interrupted' | 'failed',
    ) {
      return {
        type: 'turnEnded' as const,
        status,
        workspaceId,
        chatId,
        turnId,
        principalId: ownerId,
      };
    }

    /** Polls `background`'s dispatcher until `turnId`'s TurnStarted row has been dispatched.
     *  Rows other suites left behind may fail their own consumers; that is not this test's
     *  concern, so a rejecting poll is retried. */
    async function deliverTurnStarted(
      background: ReturnType<typeof createBackgroundServices>,
      turnId: string,
    ): Promise<void> {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await background.dispatcher.pollOnce().catch(() => 0);
        const result = await admin((client) =>
          client.query<{ dispatched: boolean }>(
            `select dispatched_at is not null as dispatched from outbox
             where workspace_id = $1 and event_type = 'TurnStarted' and payload->>'turnId' = $2`,
            [workspaceId, turnId],
          ),
        );
        if (result.rows[0]?.dispatched) return;
      }
      throw new Error(`TurnStarted for ${turnId} was never dispatched`);
    }

    async function agentHostRuntime(): Promise<{
      runtime: AgentHostRuntime;
      sent: KernelToAgentHostFrame[];
      link: AgentHostLink;
    }> {
      const { privateKey } = await generateEphemeralHandleKeyPair();
      const runtime = new AgentHostRuntime({
        pool,
        sink,
        privateKey,
        kernelLlmUrl: 'http://llm-proxy:8082',
        // Rows other suites left undelivered may start Turns here too — never let their accept
        // timeouts fire during the run.
        turnAcceptedTimeoutMs: 60 * 60 * 1000,
        log: () => {},
      });
      const sent: KernelToAgentHostFrame[] = [];
      const link: AgentHostLink = { send: (frame) => sent.push(frame) };
      runtime.connect(link);
      return { runtime, sent, link };
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      ownerId = randomUUID();
      await admin(async (client) => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [
          workspaceId,
          'r55-turn-terminal-test',
        ]);
        await client.query(
          `insert into principals (workspace_id, id, kind, role, display_name)
           values ($1, $2, 'human', 'member', 'owner')`,
          [workspaceId, ownerId],
        );
        await client.query(
          `insert into sessions (workspace_id, id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, 'web', $3, 'active')`,
          [workspaceId, webSessionId, ownerId],
        );
      });
      sink = createChatEventSink({ pool });
      privateKey = (await generateEphemeralHandleKeyPair()).privateKey;
      refusingSink = createChatEventSink({ pool: refusingMessagePool() });
      // `deliverTurnStarted` reaches its row through at most 50 polls of 20 rows, oldest first;
      // files that run earlier against the shared database leave their outbox rows undelivered
      // (about 900 from the goal and task suites alone, S11 GO3a), which would use that up first.
      // Those rows are no part of this file; see interfaces/ws/server.test.ts for the same reset.
      await pool.query('update outbox set dispatched_at = now() where dispatched_at is null');
    });

    // One person's agent runs one Turn at a time (legacy 1180): a Turn an earlier case left open
    // would keep the next one's queued.
    async function endOpenTurns(): Promise<void> {
      await admin((client) =>
        client.query(
          `update activities set status = 'interrupted', ended_at = now()
           where workspace_id = $1 and kind = 'agent_turn' and ended_at is null`,
          [workspaceId],
        ),
      );
    }

    beforeEach(endOpenTurns);

    afterAll(async () => {
      await pool.end();
    });

    it('a late completed after interrupted does not overwrite it — one TurnCompleted, interrupted', async () => {
      const { chatId, turnId } = await startTurn();

      await sink.handle(turnEnded(chatId, turnId, 'interrupted'));
      await sink.handle(turnEnded(chatId, turnId, 'completed'));

      expect((await turnRow(turnId))?.status).toBe('interrupted');
      expect(await turnCompletedStatuses(turnId)).toEqual(['interrupted']);
    });

    it('a late completed after failed does not overwrite it, and report_turn cannot complete it either', async () => {
      const { chatId, turnId } = await startTurn();

      await sink.handle(turnEnded(chatId, turnId, 'failed'));
      await sink.handle(turnEnded(chatId, turnId, 'completed'));
      const reported = (await dispatchCapability({ pool }, entryHandle(), 'report_turn', {
        turnId,
        summary: 'answered after the accept timeout',
      })) as { status: string };

      expect(reported.status).toBe('failed');
      const row = await turnRow(turnId);
      expect(row?.status).toBe('failed');
      expect(row?.metadata.summary).toBe('answered after the accept timeout');
      expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
    });

    it('report_turn on a running Turn completes it once; agent-host’s own completed is then a no-op', async () => {
      const { chatId, turnId } = await startTurn();

      const reported = (await dispatchCapability({ pool }, entryHandle(), 'report_turn', {
        turnId,
        summary: 'done',
      })) as { status: string };
      await sink.handle(turnEnded(chatId, turnId, 'completed'));

      expect(reported.status).toBe('completed');
      expect((await turnRow(turnId))?.status).toBe('completed');
      expect(await turnCompletedStatuses(turnId)).toEqual(['completed']);
    });

    it('after Stop, the extension’s report_turn racing agent-host’s report ends the Turn interrupted, not completed', async () => {
      // A runtime that knows the Turn: the end is reported back asynchronously, as in production.
      setAgentRuntimeForHandlers({ startTurn: async () => {}, stopTurn: async () => true });
      const { chatId, turnId } = await startTurn();

      await dispatchCapability({ pool }, human(), 'stop_agent', { chatId });
      expect((await turnRow(turnId))?.status).toBe('running');
      expect((await turnRow(turnId))?.metadata.stopRequestedAt).toBeDefined();

      // The abort settles pi: the extension's report_turn lands first ...
      const reported = (await dispatchCapability({ pool }, entryHandle(), 'report_turn', {
        turnId,
        summary: 'partial answer',
      })) as { status: string };
      // ... then agent-host's own `interrupted`.
      await sink.handle(turnEnded(chatId, turnId, 'interrupted'));

      expect(reported.status).toBe('interrupted');
      const row = await turnRow(turnId);
      expect(row?.status).toBe('interrupted');
      expect(row?.metadata.summary).toBe('partial answer');
      expect(await turnCompletedStatuses(turnId)).toEqual(['interrupted']);
    });

    it('Stop before TurnStarted is delivered: the agent never starts and the Turn stays interrupted', async () => {
      const { runtime, sent } = await agentHostRuntime();
      const background = createBackgroundServices({ pool, runtime });
      try {
        const { chatId, turnId } = await startTurn();

        await dispatchCapability({ pool }, human(), 'stop_agent', { chatId });
        expect((await turnRow(turnId))?.status).toBe('interrupted');

        await deliverTurnStarted(background, turnId);

        expect(sent.filter((frame) => 'turnId' in frame && frame.turnId === turnId)).toEqual([]);
        expect((await turnRow(turnId))?.status).toBe('interrupted');
        expect(await turnCompletedStatuses(turnId)).toEqual(['interrupted']);
      } finally {
        background.stop();
      }
    });

    it('a TurnStarted left undelivered across a restart is not replayed for the Turn recovery interrupted', async () => {
      const { runtime, sent } = await agentHostRuntime();
      const background = createBackgroundServices({ pool, runtime });
      try {
        const { turnId } = await startTurn();

        // A fresh kernel process: its startup scan runs before the dispatcher's first poll.
        await interruptStaleRunningTurns({ pool });
        await deliverTurnStarted(background, turnId);

        expect(sent.filter((frame) => 'turnId' in frame && frame.turnId === turnId)).toEqual([]);
        expect((await turnRow(turnId))?.status).toBe('interrupted');
      } finally {
        background.stop();
      }
    });

    it('R-56: the agent-host link drops mid-Turn — after the reconnect the replayed answer and turnEnded land, and the chat takes the next message', async () => {
      const { runtime, sent, link } = await agentHostRuntime();
      const instanceId = randomUUID();
      runtime.handleFrame({ type: 'hello', instanceId });
      const { chatId, turnId } = await startTurn();
      await runtime.startTurn({
        workspaceId,
        chatId,
        turnId,
        principalId: ownerId,
        prompt: 'hello',
      });
      expect(sent.map((frame) => frame.type)).toContain('startTurn');
      runtime.handleFrame({ type: 'turnAccepted', turnId, seq: 1 });

      // The link flaps while agent-host is still producing the answer: the old socket closes and
      // agent-host's reconnect registers a new one.
      runtime.disconnect(link);
      const replacement: KernelToAgentHostFrame[] = [];
      expect(runtime.connect({ send: (frame) => replacement.push(frame) })).toBe(true);
      runtime.handleFrame({ type: 'hello', instanceId });
      // agent-host sends what it had not seen acknowledged.
      runtime.handleFrame({
        type: 'runtimeEvent',
        seq: 2,
        event: {
          type: 'message',
          role: 'assistant',
          content: { text: 'the answer after the flap' },
          workspaceId,
          chatId,
          turnId,
          principalId: ownerId,
        },
      });
      runtime.handleFrame({
        type: 'runtimeEvent',
        seq: 3,
        event: turnEnded(chatId, turnId, 'completed'),
      });

      await vi.waitFor(async () => expect((await turnRow(turnId))?.status).toBe('completed'));
      expect(replacement.filter((frame) => frame.type === 'ack')).toEqual([
        { type: 'ack', seq: 2 },
        { type: 'ack', seq: 3 },
      ]);
      const history = (await dispatchCapability({ pool }, human(), 'get_chat_history', {
        chatId,
      })) as { items: { role: string; text: string }[] };
      expect(history.items).toContainEqual(
        expect.objectContaining({ role: 'assistant', text: 'the answer after the flap' }),
      );
      await expect(
        dispatchCapability({ pool }, human(), 'send_chat_message', { chatId, text: 'next' }),
      ).resolves.toMatchObject({ turnId: expect.any(String) });
    });

    /** An accepted Turn on a fresh AgentHostRuntime whose sink is `turnSink` (the real chat sink
     *  unless a test wraps it), and the frame helpers agent-host's own order needs. */
    async function acceptedRuntimeTurn(turnSink: AgentRuntimeEventSink) {
      const { privateKey } = await generateEphemeralHandleKeyPair();
      const runtime = new AgentHostRuntime({
        pool,
        sink: turnSink,
        privateKey,
        kernelLlmUrl: 'http://llm-proxy:8082',
        turnAcceptedTimeoutMs: 60 * 60 * 1000,
        log: () => {},
      });
      runtime.connect({ send: () => {} });
      const { chatId, turnId } = await startTurn();
      await runtime.startTurn({ workspaceId, chatId, turnId, principalId: ownerId, prompt: 'hi' });
      runtime.handleFrame({ type: 'turnAccepted', turnId });
      const answer = (text: string) =>
        runtime.handleFrame({
          type: 'runtimeEvent',
          event: {
            type: 'message',
            role: 'assistant',
            content: { text },
            workspaceId,
            chatId,
            turnId,
            principalId: ownerId,
          },
        });
      const end = () =>
        runtime.handleFrame({
          type: 'runtimeEvent',
          event: turnEnded(chatId, turnId, 'completed'),
        });
      return { runtime, chatId, turnId, answer, end };
    }

    /** The real sink, with each `message` held back `ms` first — the insert's own transaction
     *  (chat sequence lock) is slower than `turnEnded`'s single UPDATE; this makes it reliably so. */
    function slowMessageSink(ms: number): AgentRuntimeEventSink {
      return {
        async handle(event) {
          if (event.type === 'message') await new Promise((resolve) => setTimeout(resolve, ms));
          await sink.handle(event);
        },
      };
    }

    async function assistantTexts(chatId: string): Promise<string[]> {
      const history = (await dispatchCapability({ pool }, human(), 'get_chat_history', {
        chatId,
      })) as { items: { role: string; text: string }[] };
      return history.items.filter((item) => item.role === 'assistant').map((item) => item.text);
    }

    it('Turn-end ordering: the answer agent-host sent before turnEnded is stored before the Turn reads completed', async () => {
      const { chatId, turnId, answer, end } = await acceptedRuntimeTurn(slowMessageSink(300));
      const pushes: ChatPushEvent['type'][] = [];
      const unsubscribe = subscribeToChatPushEvents(chatId, (event) => pushes.push(event.type));
      try {
        answer('the stored answer');
        end();

        // The first moment the Turn reads completed, its answer must already be there.
        let historyAtCompletion: string[] | undefined;
        await vi.waitFor(
          async () => {
            const status = (await turnRow(turnId))?.status;
            if (status === 'completed' && historyAtCompletion === undefined) {
              historyAtCompletion = await assistantTexts(chatId);
            }
            expect(status).toBe('completed');
          },
          { timeout: 5000, interval: 10 },
        );
        expect(historyAtCompletion).toEqual(['the stored answer']);
        // A client is told about the answer before it is told the Turn ended.
        await vi.waitFor(() => expect(pushes).toContain('chat.metadata'));
        expect(pushes.filter((type) => type !== 'chat.stream')).toEqual([
          'chat.message',
          'chat.metadata',
        ]);
      } finally {
        unsubscribe();
      }
    });

    it('Turn-end ordering: report_turn arriving before agent-host’s frames records the summary but leaves the end to the runtime', async () => {
      const { runtime, chatId, turnId, answer, end } = await acceptedRuntimeTurn(
        slowMessageSink(300),
      );
      setAgentRuntimeForHandlers(runtime);

      // pi's agent_settled reaches the extension and agent-host at once; the extension's HTTP
      // call wins the race to the kernel.
      const reported = (await dispatchCapability({ pool }, entryHandle(), 'report_turn', {
        turnId,
        summary: 'answered',
      })) as { status: string };
      expect(reported.status).toBe('running');
      expect((await turnRow(turnId))?.metadata.summary).toBe('answered');
      expect(await turnCompletedStatuses(turnId)).toEqual([]);

      answer('the answer');
      end();
      // Still queued behind the answer: report_turn again (a retry) must not end it either.
      await dispatchCapability({ pool }, entryHandle(), 'report_turn', {
        turnId,
        summary: 'answered',
      });
      expect((await turnRow(turnId))?.status).toBe('running');

      await vi.waitFor(async () => expect((await turnRow(turnId))?.status).toBe('completed'), {
        timeout: 5000,
      });
      expect(await assistantTexts(chatId)).toEqual(['the answer']);
      expect(await turnCompletedStatuses(turnId)).toEqual(['completed']);
      expect(runtime.ownsTurnEnd(turnId)).toBe(false);
    });

    /** An answer whose insert Postgres refuses after its frame was acknowledged. U+0000 used to be
     *  the real way (`jsonb` refuses it, SQLSTATE 22P05); since legacy 320 the sink stores it as
     *  `\u{0}`, so the refusal is injected — `refusingSink` fails any `chat_messages` insert
     *  carrying this text with that same SQLSTATE — and the loss handling stays covered for
     *  whatever else may refuse an insert. */
    const UNSTORABLE = 'before [an insert the database refuses] after';
    /** `pool`, except that a `chat_messages` insert carrying `UNSTORABLE` fails with 22P05. */
    function refusingMessagePool(): PoolLike {
      return {
        async connect() {
          const client = await pool.connect();
          return new Proxy(client, {
            get(target, prop) {
              if (prop === 'query') {
                return (text: unknown, values?: unknown) => {
                  if (
                    typeof text === 'string' &&
                    /insert\s+into\s+chat_messages/i.test(text) &&
                    JSON.stringify(values ?? []).includes(UNSTORABLE)
                  ) {
                    return Promise.reject(
                      Object.assign(new Error('unsupported Unicode escape sequence'), {
                        code: '22P05',
                      }),
                    );
                  }
                  return (target.query as (t: unknown, v?: unknown) => unknown)(text, values);
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      };
    }

    function messageEvent(chatId: string, turnId: string, text: string) {
      return {
        type: 'message' as const,
        role: 'assistant' as const,
        content: { text },
        workspaceId,
        chatId,
        turnId,
        principalId: ownerId,
      };
    }

    it('legacy 128: an answer the kernel could not store ends the Turn failed, with the failure on the Turn, not completed', async () => {
      const { chatId, turnId, answer, end } = await acceptedRuntimeTurn(refusingSink);
      const pushes: ChatPushEvent[] = [];
      const unsubscribe = subscribeToChatPushEvents(chatId, (event) => pushes.push(event));
      try {
        answer(UNSTORABLE);
        answer('a later answer that does store');
        end();

        await vi.waitFor(async () => expect((await turnRow(turnId))?.status).not.toBe('running'), {
          timeout: 5000,
        });
        const row = await turnRow(turnId);
        expect(row?.status).toBe('failed');
        expect(row?.metadata.messagePersistFailure).toEqual({
          firstAt: expect.any(String),
          count: 1,
          errorCode: '22P05',
        });
        expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
        expect(await assistantTexts(chatId)).toEqual(['a later answer that does store']);
        // A connected client is told the Turn failed — not that it completed.
        await vi.waitFor(() =>
          expect(pushes.map((event) => event.type)).toContain('chat.metadata'),
        );
        expect(pushes.filter((event) => event.type === 'chat.metadata')).toEqual([
          { type: 'chat.metadata', chatId, metadata: { turnId, turnStatus: 'failed' } },
        ]);
      } finally {
        unsubscribe();
      }
      // The Turn is over: the chat takes the next message.
      await expect(
        dispatchCapability({ pool }, human(), 'send_chat_message', { chatId, text: 'next' }),
      ).resolves.toMatchObject({ turnId: expect.any(String) });
    });

    it('legacy 128: report_turn cannot complete a Turn whose answer was not stored either', async () => {
      // A runtime that does not carry Turn ends (no `ownsTurnEnd`): report_turn ends the Turn.
      setAgentRuntimeForHandlers({ startTurn: async () => {}, stopTurn: async () => true });
      const { chatId, turnId } = await startTurn();

      await refusingSink.handle(messageEvent(chatId, turnId, UNSTORABLE));
      expect((await turnRow(turnId))?.status).toBe('running');
      const reported = (await dispatchCapability({ pool }, entryHandle(), 'report_turn', {
        turnId,
        summary: 'answered',
      })) as { status: string };

      expect(reported.status).toBe('failed');
      expect((await turnRow(turnId))?.metadata.messagePersistFailure).toMatchObject({ count: 1 });
      expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
    });

    it('legacy 320: an answer and a Turn summary holding U+0000 are stored with it shown as \\u{0}', async () => {
      setAgentRuntimeForHandlers({ startTurn: async () => {}, stopTurn: async () => true });
      const { chatId, turnId } = await startTurn();

      await sink.handle(messageEvent(chatId, turnId, 'read a binary file: \u0000'));
      const reported = (await dispatchCapability({ pool }, entryHandle(), 'report_turn', {
        turnId,
        summary: 'answered \u0000',
      })) as { status: string };

      // Before: both writes failed (22P05) — the answer was lost and the Turn ended `failed`.
      expect(reported.status).toBe('completed');
      expect(await assistantTexts(chatId)).toEqual(['read a binary file: \\u{0}']);
      const row = await turnRow(turnId);
      expect(row?.metadata.summary).toBe('answered \\u{0}');
      expect(row?.metadata.unstorableEscaped).toBe(1);
      expect(row?.metadata.messagePersistFailure).toBeUndefined();
    });

    it('legacy 834: an answer and a Turn summary holding half of an emoji are stored with it as U+FFFD', async () => {
      setAgentRuntimeForHandlers({ startTurn: async () => {}, stopTurn: async () => true });
      const { chatId, turnId } = await startTurn();
      const half = '\u{1F600}'.slice(0, 1);

      await sink.handle(messageEvent(chatId, turnId, `cut through an emoji: ${half}`));
      const reported = (await dispatchCapability({ pool }, entryHandle(), 'report_turn', {
        turnId,
        summary: `answered ${half}`,
      })) as { status: string };

      // Before: `jsonb` refused the half (22P02) — the answer was lost and the Turn ended `failed`.
      expect(reported.status).toBe('completed');
      expect(await assistantTexts(chatId)).toEqual(['cut through an emoji: \ufffd']);
      const row = await turnRow(turnId);
      expect(row?.metadata.summary).toBe('answered \ufffd');
      expect(row?.metadata.unstorableEscaped).toBe(1);
      expect(row?.metadata.messagePersistFailure).toBeUndefined();
    });

    it('legacy 128: a Stop still ends the Turn interrupted when a message was lost; the loss stays on the Turn', async () => {
      setAgentRuntimeForHandlers({ startTurn: async () => {}, stopTurn: async () => true });
      const { chatId, turnId } = await startTurn();

      await dispatchCapability({ pool }, human(), 'stop_agent', { chatId });
      await refusingSink.handle(messageEvent(chatId, turnId, UNSTORABLE));
      await refusingSink.handle(messageEvent(chatId, turnId, UNSTORABLE));
      await refusingSink.handle(turnEnded(chatId, turnId, 'completed'));

      const row = await turnRow(turnId);
      expect(row?.status).toBe('interrupted');
      expect(row?.metadata.messagePersistFailure).toMatchObject({ count: 2, errorCode: '22P05' });
      expect(await turnCompletedStatuses(turnId)).toEqual(['interrupted']);
    });

    // ---------------------------------------------------------------------------------------------
    // Legacy 589: llm-proxy refused every model call of the Turn (a spent workspace budget).
    // ---------------------------------------------------------------------------------------------

    /** A session of `kind` acting for the owner, with a Handle: what llm-proxy meters a call under.
     *  The entry agent's session is one per person, reused across Turns. */
    async function meteredSession(
      kind: 'entry' | 'worker_run',
    ): Promise<{ sessionId: string; jti: string }> {
      return admin(async (client) => {
        const session = await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, $3, $2, 'active') returning id`,
          [workspaceId, ownerId, kind],
        );
        const sessionId = session.rows[0]?.id as string;
        const issued = await issueHandle(client, {
          sessionId,
          scope: entryScope(),
          ttlSeconds: 3600,
          privateKey,
          basis: { kind: 'role', role: 'member', credential: null },
        });
        return { sessionId, jti: issued.jti };
      });
    }

    let usageClock = Date.now();
    /** One usage row attributed to `turnId`, as `/internal/llm-usage` stores it: a call the provider
     *  answered, one it failed (`error`, no answer), or one llm-proxy refused for `scope`. Returns
     *  its start (distinct per row: `(workspace_id, jti, started_at)` is unique). */
    async function meter(
      session: { sessionId: string; jti: string },
      turnId: string,
      outcome: 'completed' | 'error' | LlmUsageRefusalScope,
    ): Promise<Date> {
      usageClock += 1000;
      const startedAt = new Date(usageClock);
      const answered = outcome === 'completed';
      const refused = outcome !== 'completed' && outcome !== 'error';
      await admin((client) =>
        client.query(
          `insert into llm_usage (
             workspace_id, session_id, jti, turn_id, provider, model,
             input_tokens, output_tokens, cost_usd, started_at, finished_at, status, request_id,
             refusal_scope
           ) values ($1, $2, $3, $4, 'example-provider', 'example-model', $5, $6, $7, $8, $8, $9,
                     $10, $11)`,
          [
            workspaceId,
            session.sessionId,
            session.jti,
            turnId,
            answered ? 100 : 0,
            answered ? 20 : 0,
            answered ? 0.001 : 0,
            startedAt.toISOString(),
            refused ? 'refused' : outcome,
            randomUUID(),
            refused ? outcome : null,
          ],
        ),
      );
      return startedAt;
    }

    async function systemMessages(
      chatId: string,
    ): Promise<{ role: string; text: string; kind?: string; content: Record<string, unknown> }[]> {
      const history = (await dispatchCapability({ pool }, human(), 'get_chat_history', {
        chatId,
      })) as {
        items: { role: string; text: string; kind?: string; content: Record<string, unknown> }[];
      };
      return history.items.filter((item) => item.role === 'system');
    }

    it('legacy 589: every model call of the Turn refused — it ends failed with the refusal on it and a system.model_refused message, pushed before the end', async () => {
      const { chatId, turnId } = await startTurn();
      const entry = await meteredSession('entry');
      await meter(entry, turnId, 'workspace_daily_tokens');
      // An upstream error is no answer either: it neither makes nor breaks the verdict.
      await meter(entry, turnId, 'error');
      const lastRefusedAt = await meter(entry, turnId, 'workspace_daily_cost');
      const pushes: ChatPushEvent[] = [];
      const unsubscribe = subscribeToChatPushEvents(chatId, (event) => pushes.push(event));
      try {
        await sink.handle(turnEnded(chatId, turnId, 'completed'));
        await vi.waitFor(() =>
          expect(pushes.map((event) => event.type)).toContain('chat.metadata'),
        );
      } finally {
        unsubscribe();
      }

      const row = await turnRow(turnId);
      expect(row?.status).toBe('failed');
      // The budget that refused the latest call, and how many were refused.
      expect(row?.metadata.modelRefused).toEqual({
        scope: 'workspace_daily_cost',
        refusedCalls: 2,
      });
      expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
      const resetsAt = nextUtcMidnight(lastRefusedAt).toISOString();
      const content = {
        kind: 'system.model_refused',
        text: `The platform refused the model calls for this message: the workspace's daily model cost budget is spent. It resets at ${resetsAt}, or an administrator can raise it.`,
        turnId,
        scope: 'workspace_daily_cost',
        resetsAt,
      };
      expect(await systemMessages(chatId)).toEqual([
        expect.objectContaining({ kind: 'system.model_refused', text: content.text, content }),
      ]);
      // A client sees the message first, then that the Turn failed.
      expect(pushes.filter((event) => event.type !== 'chat.stream')).toEqual([
        {
          type: 'chat.message',
          chatId,
          message: expect.objectContaining({
            role: 'system',
            kind: 'system.model_refused',
            text: content.text,
            content,
          }),
        },
        { type: 'chat.metadata', chatId, metadata: { turnId, turnStatus: 'failed' } },
      ]);
      // The Turn is over: the chat takes the next message.
      await expect(
        dispatchCapability({ pool }, human(), 'send_chat_message', { chatId, text: 'next' }),
      ).resolves.toMatchObject({ turnId: expect.any(String) });
    });

    it('legacy 589: report_turn on a refused Turn ends it failed too; agent-host’s own completed after it writes no second message', async () => {
      setAgentRuntimeForHandlers({ startTurn: async () => {}, stopTurn: async () => true });
      const { chatId, turnId } = await startTurn();
      const entry = await meteredSession('entry');
      await meter(entry, turnId, 'workspace_daily_tokens');

      const reported = (await dispatchCapability({ pool }, entryHandle(), 'report_turn', {
        turnId,
        summary: '',
      })) as { status: string };
      await sink.handle(turnEnded(chatId, turnId, 'completed'));

      expect(reported.status).toBe('failed');
      expect((await turnRow(turnId))?.metadata.modelRefused).toEqual({
        scope: 'workspace_daily_tokens',
        refusedCalls: 1,
      });
      expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
      const system = await systemMessages(chatId);
      expect(system.map((message) => message.kind)).toEqual(['system.model_refused']);
      expect(system[0]?.text).toContain("the workspace's daily model token budget is spent");
    });

    it('legacy 589: one answered call keeps the Turn completed, and a Turn is judged by its own calls only', async () => {
      const { chatId, turnId } = await startTurn();
      const entry = await meteredSession('entry');
      await meter(entry, turnId, 'workspace_daily_tokens');
      await meter(entry, turnId, 'completed');
      await sink.handle(turnEnded(chatId, turnId, 'completed'));

      const row = await turnRow(turnId);
      expect(row?.status).toBe('completed');
      expect(row?.metadata.modelRefused).toBeUndefined();
      expect(await systemMessages(chatId)).toEqual([]);

      // The same entry session's next Turn: only its own calls count, and they were all refused.
      const { turnId: next } = (await dispatchCapability({ pool }, human(), 'send_chat_message', {
        chatId,
        text: 'again',
      })) as { turnId: string };
      await meter(entry, next, 'workspace_daily_tokens');
      await sink.handle(turnEnded(chatId, next, 'completed'));
      expect((await turnRow(next))?.status).toBe('failed');
      expect((await turnRow(turnId))?.status).toBe('completed');
      expect((await systemMessages(chatId)).map((message) => message.content.turnId)).toEqual([
        next,
      ]);
    });

    it('M1: calls refused for a model the workspace does not allow are no spent budget — such a Turn ends as reported; a budget refusal among them still fails it, named', async () => {
      const onlyModel = await startTurn();
      const entry = await meteredSession('entry');
      await meter(entry, onlyModel.turnId, 'workspace_allowed_models');
      await meter(entry, onlyModel.turnId, 'workspace_allowed_models');
      await sink.handle(turnEnded(onlyModel.chatId, onlyModel.turnId, 'completed'));
      expect((await turnRow(onlyModel.turnId))?.status).toBe('completed');
      expect(await systemMessages(onlyModel.chatId)).toEqual([]);

      const both = await startTurn();
      await meter(entry, both.turnId, 'workspace_daily_tokens');
      await meter(entry, both.turnId, 'workspace_allowed_models');
      await sink.handle(turnEnded(both.chatId, both.turnId, 'completed'));
      const row = await turnRow(both.turnId);
      expect(row?.status).toBe('failed');
      // The budget refusal, counted alone: the message says which budget and when it resets.
      expect(row?.metadata.modelRefused).toEqual({
        scope: 'workspace_daily_tokens',
        refusedCalls: 1,
      });
      expect((await systemMessages(both.chatId)).map((message) => message.content.scope)).toEqual([
        'workspace_daily_tokens',
      ]);
    });

    it('legacy 589: a Worker’s refused calls carrying the person’s Turn do not fail it — only the entry agent’s own calls count', async () => {
      const { chatId, turnId } = await startTurn();
      // A Worker acts for the same person, so its calls are attributed to the running Turn too.
      const worker = await meteredSession('worker_run');
      await meter(worker, turnId, 'workspace_daily_tokens');
      await meter(worker, turnId, 'workspace_daily_tokens');
      await sink.handle(turnEnded(chatId, turnId, 'completed'));

      expect((await turnRow(turnId))?.status).toBe('completed');
      expect(await systemMessages(chatId)).toEqual([]);
    });

    it('legacy 589: a Worker’s answered calls carrying the person’s Turn are no answer from the entry agent — its refused-only Turn still fails', async () => {
      const { chatId, turnId } = await startTurn();
      const entry = await meteredSession('entry');
      await meter(entry, turnId, 'workspace_daily_tokens');
      // A Worker from an earlier Turn, still running for the same person, was answered before the
      // budget ran out: its rows carry this Turn too.
      const worker = await meteredSession('worker_run');
      await meter(worker, turnId, 'completed');
      await sink.handle(turnEnded(chatId, turnId, 'completed'));

      const row = await turnRow(turnId);
      expect(row?.status).toBe('failed');
      expect(row?.metadata.modelRefused).toEqual({
        scope: 'workspace_daily_tokens',
        refusedCalls: 1,
      });
      expect((await systemMessages(chatId)).map((message) => message.kind)).toEqual([
        'system.model_refused',
      ]);
    });

    it('legacy 589: Stop still comes first — a stopped Turn whose calls were refused ends interrupted, with no message', async () => {
      setAgentRuntimeForHandlers({ startTurn: async () => {}, stopTurn: async () => true });
      const { chatId, turnId } = await startTurn();
      const entry = await meteredSession('entry');
      await meter(entry, turnId, 'workspace_daily_cost');

      await dispatchCapability({ pool }, human(), 'stop_agent', { chatId });
      await sink.handle(turnEnded(chatId, turnId, 'completed'));

      const row = await turnRow(turnId);
      expect(row?.status).toBe('interrupted');
      expect(row?.metadata.modelRefused).toBeUndefined();
      expect(await turnCompletedStatuses(turnId)).toEqual(['interrupted']);
      expect(await systemMessages(chatId)).toEqual([]);
    });

    it('legacy 589: a refused record that arrives after the Turn ended (llm-proxy’s delivery timeout) changes nothing — the old verdict stands', async () => {
      const { chatId, turnId } = await startTurn();
      const entry = await meteredSession('entry');
      await sink.handle(turnEnded(chatId, turnId, 'completed'));
      await meter(entry, turnId, 'workspace_daily_tokens');
      // agent-host's own end replayed after the record: the Turn is already over.
      await sink.handle(turnEnded(chatId, turnId, 'completed'));

      expect((await turnRow(turnId))?.status).toBe('completed');
      expect(await turnCompletedStatuses(turnId)).toEqual(['completed']);
      expect(await systemMessages(chatId)).toEqual([]);
    });

    it('legacy 515: a Turn the evaluation seal kept from starting ends failed with why on it and a system.turn_not_started message, pushed before the end; a replayed end writes no second one', async () => {
      for (const reason of ['evaluation_withheld', 'evaluation_paused'] as const) {
        const { chatId, turnId } = await startTurn();
        const pushes: ChatPushEvent[] = [];
        const unsubscribe = subscribeToChatPushEvents(chatId, (event) => pushes.push(event));
        try {
          await sink.handle({ ...turnEnded(chatId, turnId, 'failed'), notStarted: reason });
          await vi.waitFor(() =>
            expect(pushes.map((event) => event.type)).toContain('chat.metadata'),
          );
        } finally {
          unsubscribe();
        }

        const row = await turnRow(turnId);
        expect(row?.status).toBe('failed');
        expect(row?.metadata.notStarted).toBe(reason);
        expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
        const content = {
          kind: 'system.turn_not_started',
          text: expect.stringMatching(
            reason === 'evaluation_paused'
              ? /^The agent was not started for this message: the evaluation seal has paused the agents acting for you\./
              : /^The agent was not started for this message: .*content reserved for evaluation\. Your own prompt addendum .*under My Agent; the platform’s appended instructions are a platform administrator’s, under Platform settings; for anything else, ask a workspace owner or builder\.$/,
          ),
          turnId,
          reason,
        };
        expect(await systemMessages(chatId)).toEqual([
          expect.objectContaining({ kind: 'system.turn_not_started', content }),
        ]);
        expect(pushes.filter((event) => event.type !== 'chat.stream')).toEqual([
          {
            type: 'chat.message',
            chatId,
            message: expect.objectContaining({
              role: 'system',
              kind: 'system.turn_not_started',
              content,
            }),
          },
          { type: 'chat.metadata', chatId, metadata: { turnId, turnStatus: 'failed' } },
        ]);

        await sink.handle({ ...turnEnded(chatId, turnId, 'failed'), notStarted: reason });
        expect(await systemMessages(chatId)).toHaveLength(1);
        expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
      }
    });

    it('legacy 515: a reason on any end but failed is not told — a stopped Turn says nothing of the seal', async () => {
      const { chatId, turnId } = await startTurn();
      await sink.handle({
        ...turnEnded(chatId, turnId, 'interrupted'),
        notStarted: 'evaluation_withheld',
      });
      const row = await turnRow(turnId);
      expect(row?.status).toBe('interrupted');
      expect(row?.metadata).not.toHaveProperty('notStarted');
      expect(await systemMessages(chatId)).toEqual([]);
    });

    // ---------------------------------------------------------------------------------------------
    // Legacy 168: llm-proxy refused the Turn's last model call — no Handle bound to the agent
    // container's address while the platform reconnects it (agent-host's `turnEnded.modelRefusal`).
    // ---------------------------------------------------------------------------------------------

    const RECONNECTING_TEXT =
      'The agent could not finish this message: the platform is reconnecting it. Send the message again in a moment.';

    it('legacy 168: a completed or failed Turn whose last model call was refused ends failed with the refusal on it and a system.agent_reconnecting message, pushed before the end; a replayed end writes no second one', async () => {
      for (const reported of ['completed', 'failed'] as const) {
        const { chatId, turnId } = await startTurn();
        const pushes: ChatPushEvent[] = [];
        const unsubscribe = subscribeToChatPushEvents(chatId, (event) => pushes.push(event));
        try {
          await sink.handle({
            ...turnEnded(chatId, turnId, reported),
            modelRefusal: 'unbound_source',
          });
          await vi.waitFor(() =>
            expect(pushes.map((event) => event.type)).toContain('chat.metadata'),
          );
        } finally {
          unsubscribe();
        }

        const row = await turnRow(turnId);
        expect(row?.status).toBe('failed');
        expect(row?.metadata.modelRefusal).toBe('unbound_source');
        expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
        const content = { kind: 'system.agent_reconnecting', text: RECONNECTING_TEXT, turnId };
        expect(await systemMessages(chatId)).toEqual([
          expect.objectContaining({
            kind: 'system.agent_reconnecting',
            text: RECONNECTING_TEXT,
            content,
          }),
        ]);
        expect(pushes.filter((event) => event.type !== 'chat.stream')).toEqual([
          {
            type: 'chat.message',
            chatId,
            message: expect.objectContaining({
              role: 'system',
              kind: 'system.agent_reconnecting',
              text: RECONNECTING_TEXT,
              content,
            }),
          },
          { type: 'chat.metadata', chatId, metadata: { turnId, turnStatus: 'failed' } },
        ]);

        await sink.handle({
          ...turnEnded(chatId, turnId, reported),
          modelRefusal: 'unbound_source',
        });
        expect(await systemMessages(chatId)).toHaveLength(1);
        expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
        // The Turn is over: sending the message again starts a new one.
        await expect(
          dispatchCapability({ pool }, human(), 'send_chat_message', { chatId, text: 'again' }),
        ).resolves.toMatchObject({ turnId: expect.any(String) });
        await endOpenTurns();
      }
    });

    it('legacy 168: Stop still comes first — a stopped Turn whose last model call was refused ends interrupted, with no message', async () => {
      setAgentRuntimeForHandlers({ startTurn: async () => {}, stopTurn: async () => true });
      const { chatId, turnId } = await startTurn();

      await dispatchCapability({ pool }, human(), 'stop_agent', { chatId });
      await sink.handle({
        ...turnEnded(chatId, turnId, 'completed'),
        modelRefusal: 'unbound_source',
      });

      const row = await turnRow(turnId);
      expect(row?.status).toBe('interrupted');
      expect(row?.metadata).not.toHaveProperty('modelRefusal');
      expect(await turnCompletedStatuses(turnId)).toEqual(['interrupted']);
      expect(await systemMessages(chatId)).toEqual([]);
    });

    it('legacy 168: a Turn the budget refused says that — one system.model_refused message, no reconnecting one', async () => {
      const { chatId, turnId } = await startTurn();
      const entry = await meteredSession('entry');
      await meter(entry, turnId, 'workspace_daily_tokens');

      await sink.handle({
        ...turnEnded(chatId, turnId, 'completed'),
        modelRefusal: 'unbound_source',
      });

      const row = await turnRow(turnId);
      expect(row?.status).toBe('failed');
      expect(row?.metadata.modelRefused).toEqual({
        scope: 'workspace_daily_tokens',
        refusedCalls: 1,
      });
      expect(row?.metadata).not.toHaveProperty('modelRefusal');
      expect((await systemMessages(chatId)).map((message) => message.kind)).toEqual([
        'system.model_refused',
      ]);
    });

    it('legacy 168: an interrupted end with a refusal says nothing of it, and a Turn the seal kept from starting says only that', async () => {
      const interrupted = await startTurn();
      await sink.handle({
        ...turnEnded(interrupted.chatId, interrupted.turnId, 'interrupted'),
        modelRefusal: 'unbound_source',
      });
      expect((await turnRow(interrupted.turnId))?.status).toBe('interrupted');
      expect((await turnRow(interrupted.turnId))?.metadata).not.toHaveProperty('modelRefusal');
      expect(await systemMessages(interrupted.chatId)).toEqual([]);

      const sealed = await startTurn();
      await sink.handle({
        ...turnEnded(sealed.chatId, sealed.turnId, 'failed'),
        notStarted: 'evaluation_paused',
        modelRefusal: 'unbound_source',
      });
      const row = await turnRow(sealed.turnId);
      expect(row?.metadata.notStarted).toBe('evaluation_paused');
      expect(row?.metadata).not.toHaveProperty('modelRefusal');
      expect((await systemMessages(sealed.chatId)).map((message) => message.kind)).toEqual([
        'system.turn_not_started',
      ]);
    });

    // ---------------------------------------------------------------------------------------------
    // Legacy 1066: the Turn's last model call ended in another error — refused, rate-limited, or
    // with no answer from the model at all (agent-host's `turnEnded.modelRefusal`, the closed set
    // beyond `unbound_source`). Before, such a Turn ended `completed` with nothing in it.
    // ---------------------------------------------------------------------------------------------

    const MODEL_CALL_FAILED_TEXT = {
      refused:
        'The agent could not finish this message: its model call was refused. Sending the same message again will likely be refused too. The model may not accept this request (the conversation may be too long; a new chat can help), or the agent may not be allowed this model or its model budget may be used up, which an administrator can check.',
      rate_limited:
        'The agent could not finish this message: the model service is limiting how often it can be called. Send the message again in a little while.',
      upstream_error:
        'The agent could not finish this message: its model call failed before the model answered. Send the message again; if it keeps failing, an administrator can check the platform’s model service.',
    } as const;

    it('legacy 1066: a completed or failed Turn whose last model call ended in another error ends failed with that kind on it and one system.model_call_failed message, pushed before the end; a replayed end writes no second one', async () => {
      for (const reason of MODEL_CALL_FAILURE_VALUES) {
        for (const reported of ['completed', 'failed'] as const) {
          const { chatId, turnId } = await startTurn();
          const pushes: ChatPushEvent[] = [];
          const unsubscribe = subscribeToChatPushEvents(chatId, (event) => pushes.push(event));
          try {
            await sink.handle({ ...turnEnded(chatId, turnId, reported), modelRefusal: reason });
            await vi.waitFor(() =>
              expect(pushes.map((event) => event.type)).toContain('chat.metadata'),
            );
          } finally {
            unsubscribe();
          }

          const row = await turnRow(turnId);
          expect(row?.status).toBe('failed');
          expect(row?.metadata.modelRefusal).toBe(reason);
          expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
          const text = MODEL_CALL_FAILED_TEXT[reason];
          const content = { kind: 'system.model_call_failed', text, turnId, reason };
          expect(await systemMessages(chatId)).toEqual([
            expect.objectContaining({ kind: 'system.model_call_failed', text, content }),
          ]);
          expect(pushes.filter((event) => event.type !== 'chat.stream')).toEqual([
            {
              type: 'chat.message',
              chatId,
              message: expect.objectContaining({
                role: 'system',
                kind: 'system.model_call_failed',
                text,
                content,
              }),
            },
            { type: 'chat.metadata', chatId, metadata: { turnId, turnStatus: 'failed' } },
          ]);

          await sink.handle({ ...turnEnded(chatId, turnId, reported), modelRefusal: reason });
          expect(await systemMessages(chatId)).toHaveLength(1);
          expect(await turnCompletedStatuses(turnId)).toEqual(['failed']);
        }
      }
    });

    it('legacy 1066: Stop and a budget refusal still come first, and an interrupted end says nothing of the error', async () => {
      setAgentRuntimeForHandlers({ startTurn: async () => {}, stopTurn: async () => true });
      const stopped = await startTurn();
      await dispatchCapability({ pool }, human(), 'stop_agent', { chatId: stopped.chatId });
      await sink.handle({
        ...turnEnded(stopped.chatId, stopped.turnId, 'completed'),
        modelRefusal: 'upstream_error',
      });
      expect((await turnRow(stopped.turnId))?.status).toBe('interrupted');
      expect((await turnRow(stopped.turnId))?.metadata).not.toHaveProperty('modelRefusal');
      expect(await systemMessages(stopped.chatId)).toEqual([]);

      // llm-proxy answers a spent budget 402, which pi reports as a refused call: the budget's own
      // record says which budget and when it resets, so the Chat is told that and nothing else.
      const budget = await startTurn();
      const entry = await meteredSession('entry');
      await meter(entry, budget.turnId, 'workspace_daily_cost');
      await sink.handle({
        ...turnEnded(budget.chatId, budget.turnId, 'completed'),
        modelRefusal: 'refused',
      });
      const row = await turnRow(budget.turnId);
      expect(row?.status).toBe('failed');
      expect(row?.metadata.modelRefused).toEqual({
        scope: 'workspace_daily_cost',
        refusedCalls: 1,
      });
      expect(row?.metadata).not.toHaveProperty('modelRefusal');
      expect((await systemMessages(budget.chatId)).map((message) => message.kind)).toEqual([
        'system.model_refused',
      ]);

      // The budget's record comes first only for a Turn its model never answered (legacy 589): one
      // the model answered before the budget ran out is a refused call like any other, and the
      // runbook sends whoever reads it to the Turn's last `llm_usage` row for which budget.
      const answeredFirst = await startTurn();
      await meter(entry, answeredFirst.turnId, 'completed');
      await meter(entry, answeredFirst.turnId, 'workspace_daily_cost');
      await sink.handle({
        ...turnEnded(answeredFirst.chatId, answeredFirst.turnId, 'completed'),
        modelRefusal: 'refused',
      });
      const answeredRow = await turnRow(answeredFirst.turnId);
      expect(answeredRow?.status).toBe('failed');
      expect(answeredRow?.metadata.modelRefusal).toBe('refused');
      expect(answeredRow?.metadata).not.toHaveProperty('modelRefused');
      expect((await systemMessages(answeredFirst.chatId)).map((message) => message.kind)).toEqual([
        'system.model_call_failed',
      ]);

      const interrupted = await startTurn();
      await sink.handle({
        ...turnEnded(interrupted.chatId, interrupted.turnId, 'interrupted'),
        modelRefusal: 'rate_limited',
      });
      expect((await turnRow(interrupted.turnId))?.status).toBe('interrupted');
      expect((await turnRow(interrupted.turnId))?.metadata).not.toHaveProperty('modelRefusal');
      expect(await systemMessages(interrupted.chatId)).toEqual([]);
    });
  },
);
