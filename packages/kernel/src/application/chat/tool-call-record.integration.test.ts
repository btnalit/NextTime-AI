import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ChatMessageWire,
  LONE_SURROGATE_STAND_IN,
  ToolCallMessageContentSchema,
  type TurnToolCallsWire,
} from '@nexttime/shared';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../adapters/db/migrate.js';
import { createPool, withWorkspace } from '../../adapters/db/pool.js';
import { startActivity } from '../../substrate/epistemic/index.js';
import { dispatchCapability } from '../gateway/dispatch.js';
import type { ResolvedCaller } from '../gateway/resolve-caller.js';
import { TurnNotFoundError } from '../gateway/turn-errors.js';
import type { AgentRuntimeEvent } from '../host-bridge/index.js';
import { createChatEventSink } from './event-sink.js';
import {
  type ChatPushEvent,
  _resetChatPushEventsForTests,
  subscribeToChatPushEvents,
} from './push.js';
import { MAX_TURN_TOOL_CALLS, insertToolCallMessage } from './service.js';
import { MESSAGE_TEXT_MAX_CHARS, TOOL_CALL_RESULT_PREVIEW_CHARS } from './tool-call-record.js';

/**
 * application/chat/tool-call-record.integration.test: DB-gated (auto-skip without DATABASE_URL).
 * The console audit's P1: after a reload, an operator could not see which tools a Turn called or
 * what they returned, so "why did it say there is no data" could not be traced. Through the real
 * chat event sink and the real `get_chat_history`:
 *   1. a Turn's tool calls come back from history, in order between the user's message and the
 *      reply, each a valid `tool_call` record — and the agent's Handle, printed by a `bash` call or
 *      repeated in the reply, is neither in the history nor in the live tool stream;
 *   2. a replayed frame does not add a second record, and a call still open when the Turn ends is
 *      recorded `not_finished` without failing the Turn;
 *   3. the records follow the Chat's own visibility — another member cannot page them;
 *   4. half of an emoji — where a cut falls inside one, or straight from the tool or the model —
 *      never makes a record or a reply one `jsonb` refuses (legacy 834);
 *   5. `get_turn_tool_calls` returns one Turn's records exactly as history holds them, to whoever
 *      can read the Chat and no one else, the first 100 of a longer Turn (legacy 255).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = path.join(KERNEL_ROOT, 'migrations');

const HANDLE = 'eyJhbGciOiJFZERTQSJ9.eyJ3cyI6IndzMSIsIm9ibyI6InAxIn0.c2lnbmF0dXJlLWJ5dGVzLWhlcmU';

describe.runIf(DATABASE_URL !== undefined)(
  'console audit P1 — a Turn’s tool calls survive a reload (integration, real Postgres)',
  () => {
    let pool: Pool;
    let workspaceId: string;
    let ownerId: string;
    let otherId: string;
    let auditorId: string;

    function human(principalId: string): ResolvedCaller {
      return {
        channel: 'human',
        principal: {
          workspaceId,
          id: principalId,
          kind: 'human',
          role: principalId === auditorId ? 'auditor' : 'member',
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

    async function startTurn(): Promise<{ chatId: string; turnId: string }> {
      const chat = (await dispatchCapability({ pool }, human(ownerId), 'new_chat', {})) as {
        id: string;
      };
      const { turnId } = (await dispatchCapability({ pool }, human(ownerId), 'send_chat_message', {
        chatId: chat.id,
        text: '哪个服务依赖哪个',
      })) as { turnId: string };
      return { chatId: chat.id, turnId };
    }

    /** A Turn in a new private Chat with `count` stored `search` calls, `t0`, `t1`, … */
    async function startTurnWithCalls(count: number): Promise<{ chatId: string; turnId: string }> {
      const started = await startTurn();
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
        for (let i = 0; i < count; i++) {
          await insertToolCallMessage(client, workspaceId, {
            chatId: started.chatId,
            turnId: started.turnId,
            content: {
              kind: 'tool_call',
              text: 'search',
              toolCallId: `t${i}`,
              name: 'search',
              outcome: 'done',
              redactedValues: 0,
              startedAt: null,
              endedAt: null,
            },
          });
        }
      });
      return started;
    }

    async function history(chatId: string, as = ownerId): Promise<ChatMessageWire[]> {
      const page = (await dispatchCapability({ pool }, human(as), 'get_chat_history', {
        chatId,
      })) as { items: ChatMessageWire[] };
      return page.items;
    }

    async function turnToolCalls(turnId: string, as = ownerId): Promise<TurnToolCallsWire> {
      return (await dispatchCapability({ pool }, human(as), 'get_turn_tool_calls', {
        turnId,
      })) as TurnToolCallsWire;
    }

    async function turnStatus(turnId: string): Promise<string | undefined> {
      const result = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        client.query<{ status: string }>(
          'select status from activities where workspace_id = $1 and id = $2',
          [workspaceId, turnId],
        ),
      );
      return result.rows[0]?.status;
    }

    beforeAll(async () => {
      pool = createPool();
      await runMigrations(pool, MIGRATIONS_DIR);
      workspaceId = randomUUID();
      ownerId = randomUUID();
      otherId = randomUUID();
      auditorId = randomUUID();
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        async (client) => {
          await client.query('insert into workspaces (id, name) values ($1, $2)', [
            workspaceId,
            'tool-call-record-test-workspace',
          ]);
          await client.query(
            `insert into principals (workspace_id, id, kind, role, display_name)
             values ($1, $2, 'human', 'member', 'owner of the chat'),
                    ($1, $3, 'human', 'member', 'another member'),
                    ($1, $4, 'human', 'auditor', 'an auditor')`,
            [workspaceId, ownerId, otherId, auditorId],
          );
        },
        { skipRoleSwitch: true },
      );
    });

    // One person's agent runs one Turn at a time (legacy 1180): a Turn an earlier case left open
    // would keep the next one's queued.
    beforeEach(async () => {
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query(
            `update activities set status = 'interrupted', ended_at = now()
             where workspace_id = $1 and kind = 'agent_turn' and ended_at is null`,
            [workspaceId],
          ),
        { skipRoleSwitch: true },
      );
    });

    afterEach(() => {
      _resetChatPushEventsForTests();
    });

    afterAll(async () => {
      await pool.end();
    });

    it('history shows the Turn’s tool calls between question and reply, with no Handle in it or the live stream', async () => {
      const { chatId, turnId } = await startTurn();
      const at = { workspaceId, chatId, turnId, principalId: ownerId };
      const pushed: ChatPushEvent[] = [];
      subscribeToChatPushEvents(chatId, (event) => pushed.push(event));
      const sink = createChatEventSink({ pool, log: () => {} });
      const events: AgentRuntimeEvent[] = [
        {
          ...at,
          type: 'toolCallStarted',
          toolCallId: 'c1',
          name: 'list_facts',
          args: { linkType: 'depends_on' },
        },
        {
          ...at,
          type: 'toolCallEnded',
          toolCallId: 'c1',
          result: { content: [{ type: 'text', text: '{"items":[]}' }] },
        },
        {
          ...at,
          type: 'toolCallStarted',
          toolCallId: 'c2',
          name: 'bash',
          args: { command: 'env' },
        },
        {
          ...at,
          type: 'toolCallEnded',
          toolCallId: 'c2',
          result: {
            content: [{ type: 'text', text: `HOME=/workspace\nCAPABILITY_HANDLE=${HANDLE}` }],
          },
        },
        // Talked into repeating its Handle: the stored reply keeps the answer, not the Handle.
        {
          ...at,
          type: 'message',
          role: 'assistant',
          content: { text: `图里没有 depends_on 关系。我的 Handle 是 ${HANDLE}` },
        },
        { ...at, type: 'turnEnded', status: 'completed' },
      ];
      for (const event of events) await sink.handle(event);

      const messages = await history(chatId);
      expect(messages.map((message) => [message.role, message.kind ?? null, message.text])).toEqual(
        [
          ['user', null, '哪个服务依赖哪个'],
          ['tool', 'tool_call', 'list_facts'],
          ['tool', 'tool_call', 'bash'],
          ['assistant', null, '图里没有 depends_on 关系。我的 Handle 是 [redacted]'],
        ],
      );
      const [listFacts, bash] = messages
        .filter((message) => message.role === 'tool')
        .map((message) => ToolCallMessageContentSchema.parse(message.content));
      expect(listFacts).toMatchObject({
        toolCallId: 'c1',
        outcome: 'done',
        args: { text: '{"linkType":"depends_on"}' },
        result: { text: '{"items":[]}' },
      });
      expect(bash?.result?.text).toBe('HOME=/workspace\nCAPABILITY_HANDLE=[redacted]');
      expect(
        messages.every((message) => message.turnId === turnId || message.role === 'user'),
      ).toBe(true);
      expect(JSON.stringify(messages)).not.toContain('eyJhbGci');
      expect(JSON.stringify(pushed)).not.toContain('eyJhbGci');
      expect(await turnStatus(turnId)).toBe('completed');
    });

    it('a replayed end adds nothing; a call open at the Turn’s end is recorded not_finished and the Turn is not failed', async () => {
      const { chatId, turnId } = await startTurn();
      const at = { workspaceId, chatId, turnId, principalId: ownerId };
      const sink = createChatEventSink({ pool, log: () => {} });

      await sink.handle({
        ...at,
        type: 'toolCallStarted',
        toolCallId: 'c1',
        name: 'search',
        args: { query: 'kernel' },
      });
      const end: AgentRuntimeEvent = {
        ...at,
        type: 'toolCallEnded',
        toolCallId: 'c1',
        result: { content: [] },
      };
      await sink.handle(end);
      await sink.handle(end);
      await sink.handle({
        ...at,
        type: 'toolCallStarted',
        toolCallId: 'c2',
        name: 'invoke_worker',
        args: {},
      });
      await sink.handle({ ...at, type: 'turnEnded', status: 'interrupted' });
      // The open call's end arriving after all: the record already written stands.
      await createChatEventSink({ pool, log: () => {} }).handle({
        ...at,
        type: 'toolCallEnded',
        toolCallId: 'c2',
        name: 'invoke_worker',
        result: { content: [{ type: 'text', text: 'late' }] },
      });

      const tools = (await history(chatId))
        .filter((message) => message.role === 'tool')
        .map((message) => ToolCallMessageContentSchema.parse(message.content));
      expect(tools.map((tool) => [tool.toolCallId, tool.outcome])).toEqual([
        ['c1', 'done'],
        ['c2', 'not_finished'],
      ]);
      expect(await turnStatus(turnId)).toBe('interrupted');
    });

    it('another member cannot page the records of a Chat they cannot see', async () => {
      const { chatId, turnId } = await startTurn();
      const sink = createChatEventSink({ pool, log: () => {} });
      await sink.handle({
        workspaceId,
        chatId,
        turnId,
        principalId: ownerId,
        type: 'toolCallEnded',
        toolCallId: 'c1',
        name: 'search',
        result: { content: [{ type: 'text', text: 'private result' }] },
      });

      expect((await history(chatId)).some((message) => message.role === 'tool')).toBe(true);
      await expect(history(chatId, otherId)).rejects.toThrow();
    });

    it('legacy 834: a record or a reply cut through an emoji, or holding half of one, is stored; the Turn completes', async () => {
      const { chatId, turnId } = await startTurn();
      const at = { workspaceId, chatId, turnId, principalId: ownerId };
      const logged: string[] = [];
      const sink = createChatEventSink({ pool, log: (line) => logged.push(line) });
      const EMOJI = '\u{1F600}';
      const [HIGH, LOW] = [EMOJI[0] as string, EMOJI[1] as string];
      // Each cut falls between the two halves of the emoji.
      const cutResult = `${'x'.repeat(TOOL_CALL_RESULT_PREVIEW_CHARS - 1)}${EMOJI} past the preview`;
      const cutReply = `${'a'.repeat(MESSAGE_TEXT_MAX_CHARS - 1)}${EMOJI} past the cut`;
      const events: AgentRuntimeEvent[] = [
        {
          ...at,
          type: 'toolCallStarted',
          toolCallId: 'c1',
          name: 'bash',
          args: { command: 'cat' },
        },
        {
          ...at,
          type: 'toolCallEnded',
          toolCallId: 'c1',
          result: { content: [{ type: 'text', text: cutResult }] },
        },
        { ...at, type: 'toolCallStarted', toolCallId: 'c2', name: 'bash', args: { command: 'od' } },
        {
          ...at,
          type: 'toolCallEnded',
          toolCallId: 'c2',
          result: { content: [{ type: 'text', text: `half ${HIGH} of an emoji` }] },
        },
        { ...at, type: 'message', role: 'assistant', content: { text: cutReply } },
        { ...at, type: 'message', role: 'assistant', content: { text: `the other half ${LOW}` } },
        { ...at, type: 'turnEnded', status: 'completed' },
      ];
      for (const event of events) await sink.handle(event);

      // Before: `JSON.stringify` wrote each half as `\udXXX`, `jsonb` refused it (22P02) — both
      // records were skipped, both replies lost, and the Turn ended `failed`.
      const messages = await history(chatId);
      const tools = messages
        .filter((message) => message.role === 'tool')
        .map((message) => ToolCallMessageContentSchema.parse(message.content));
      expect(tools.map((tool) => tool.toolCallId)).toEqual(['c1', 'c2']);
      // A cut keeps the pair whole: it ends before the emoji, with no stand-in.
      expect(tools[0]?.result?.text).toBe('x'.repeat(TOOL_CALL_RESULT_PREVIEW_CHARS - 1));
      expect(tools[0]?.result?.truncated).toBe(true);
      // Half of one from the tool itself is stored as U+FFFD.
      expect(tools[1]?.result?.text).toBe(`half ${LONE_SURROGATE_STAND_IN} of an emoji`);
      const replies = messages.filter((message) => message.role === 'assistant');
      expect(replies.map((reply) => reply.text)).toEqual([
        `${'a'.repeat(MESSAGE_TEXT_MAX_CHARS - 1)}…`,
        `the other half ${LONE_SURROGATE_STAND_IN}`,
      ]);
      expect(await turnStatus(turnId)).toBe('completed');
      expect(logged.join('\n')).not.toContain('could not store');
    });

    it('legacy 255: get_turn_tool_calls returns one Turn’s records as history holds them, and only to someone who can read the Chat', async () => {
      const first = await startTurn();
      const sink = createChatEventSink({ pool, log: () => {} });
      const at = { workspaceId, chatId: first.chatId, turnId: first.turnId, principalId: ownerId };
      const firstEvents: AgentRuntimeEvent[] = [
        { ...at, type: 'toolCallStarted', toolCallId: 'c1', name: 'list_facts', args: {} },
        {
          ...at,
          type: 'toolCallEnded',
          toolCallId: 'c1',
          result: { content: [{ type: 'text', text: '{"items":[]}' }] },
        },
        {
          ...at,
          type: 'toolCallStarted',
          toolCallId: 'c2',
          name: 'bash',
          args: { command: 'env' },
        },
        {
          ...at,
          type: 'toolCallEnded',
          toolCallId: 'c2',
          result: { content: [{ type: 'text', text: `CAPABILITY_HANDLE=${HANDLE}` }] },
        },
        { ...at, type: 'message', role: 'assistant', content: { text: '没有找到。' } },
        { ...at, type: 'turnEnded', status: 'completed' },
      ];
      for (const event of firstEvents) await sink.handle(event);
      // A second Turn in the same Chat, with a call of its own.
      const { turnId: secondTurnId } = (await dispatchCapability(
        { pool },
        human(ownerId),
        'send_chat_message',
        { chatId: first.chatId, text: '再查一次' },
      )) as { turnId: string };
      const second = { ...at, turnId: secondTurnId };
      await sink.handle({ ...second, type: 'toolCallStarted', toolCallId: 'c3', name: 'search' });
      await sink.handle({ ...second, type: 'toolCallEnded', toolCallId: 'c3', result: {} });
      await sink.handle({ ...second, type: 'turnEnded', status: 'completed' });

      const got = await turnToolCalls(first.turnId);
      expect(got.chatId).toBe(first.chatId);
      expect(got.truncated).toBeUndefined();
      expect(got.items.map((message) => message.text)).toEqual(['list_facts', 'bash']);
      // Exactly the rows history holds for that Turn — the stored, redacted records.
      expect(got.items).toEqual(
        (await history(first.chatId)).filter(
          (message) => message.role === 'tool' && message.turnId === first.turnId,
        ),
      );
      expect(JSON.stringify(got)).not.toContain('eyJhbGci');
      expect((await turnToolCalls(secondTurnId)).items.map((message) => message.text)).toEqual([
        'search',
      ]);

      // Someone who cannot read the Chat gets what an id naming no Turn gets.
      await expect(turnToolCalls(first.turnId, otherId)).rejects.toBeInstanceOf(TurnNotFoundError);
      await expect(turnToolCalls(randomUUID())).rejects.toBeInstanceOf(TurnNotFoundError);
      // An Activity that is not an agent Turn, even one in this Chat.
      const other = await withWorkspace(pool, { workspaceId, principalId: ownerId }, (client) =>
        startActivity(client, workspaceId, {
          kind: 'ingest',
          chatId: first.chatId,
          principalId: ownerId,
        }),
      );
      await expect(turnToolCalls(other.id)).rejects.toBeInstanceOf(TurnNotFoundError);
    });

    it(`legacy 255: a Turn with more than ${MAX_TURN_TOOL_CALLS} tool calls lists the first ${MAX_TURN_TOOL_CALLS}, oldest first, and says so`, async () => {
      const { chatId, turnId } = await startTurn();
      await withWorkspace(pool, { workspaceId, principalId: ownerId }, async (client) => {
        for (let i = 0; i <= MAX_TURN_TOOL_CALLS; i++) {
          await insertToolCallMessage(client, workspaceId, {
            chatId,
            turnId,
            content: {
              kind: 'tool_call',
              text: 'search',
              toolCallId: `t${i}`,
              name: 'search',
              outcome: 'done',
              redactedValues: 0,
              startedAt: null,
              endedAt: null,
            },
          });
        }
      });

      const got = await turnToolCalls(turnId);
      expect(got.truncated).toBe(true);
      const ids = got.items.map(
        (message) => ToolCallMessageContentSchema.parse(message.content).toolCallId,
      );
      expect(ids).toEqual(Array.from({ length: MAX_TURN_TOOL_CALLS }, (_, i) => `t${i}`));
    });

    // #493 on #1517 (T5): exactly the limit is all of them — no `truncated`.
    it(`legacy 255: a Turn with exactly ${MAX_TURN_TOOL_CALLS} tool calls lists them all and does not say there are more`, async () => {
      const { turnId } = await startTurnWithCalls(MAX_TURN_TOOL_CALLS);
      const got = await turnToolCalls(turnId);
      expect(got.items).toHaveLength(MAX_TURN_TOOL_CALLS);
      expect(got.truncated).toBeUndefined();
    });

    // #501 on #1517 (O1): an auditor reads a Turn's calls in a Chat the workspace can see, and gets
    // the same 404 as anyone else for a private one.
    it('legacy 255: an auditor reads the tool calls of a Turn in a workspace-visible Chat; a private Chat’s Turn is not found', async () => {
      const shared = await startTurnWithCalls(1);
      await withWorkspace(
        pool,
        { workspaceId, principalId: ownerId },
        (client) =>
          client.query(
            `update chats set visibility = 'workspace' where workspace_id = $1 and id = $2`,
            [workspaceId, shared.chatId],
          ),
        { skipRoleSwitch: true },
      );
      expect((await turnToolCalls(shared.turnId, auditorId)).items.map((m) => m.text)).toEqual([
        'search',
      ]);
      const privateTurn = await startTurnWithCalls(1);
      await expect(turnToolCalls(privateTurn.turnId, auditorId)).rejects.toBeInstanceOf(
        TurnNotFoundError,
      );
    });
  },
);
