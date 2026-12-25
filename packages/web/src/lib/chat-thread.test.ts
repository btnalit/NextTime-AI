import { describe, expect, it } from 'vitest';
import {
  askAgainAt,
  chatThread,
  repliesByLastPart,
  replyTurn,
  singleToolRunTurns,
  unstoredText,
} from './chat-thread.js';
import type { ChatMessage } from './ws-client.js';

const DAY = '2026-12-24T09:00:00';
function message(
  sequence: number,
  role: ChatMessage['role'],
  turnId: string | null,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id: `m${sequence}`,
    role,
    text: `text ${sequence}`,
    createdAt: DAY,
    sequence,
    turnId,
    ...extra,
  };
}
const tool = (sequence: number, turnId: string): ChatMessage =>
  message(sequence, 'tool', turnId, {
    content: {
      kind: 'tool_call',
      toolCallId: `call-${sequence}`,
      name: 'search',
      outcome: 'done',
      redactedValues: 0,
      startedAt: null,
      endedAt: null,
    },
  });
const failure = (sequence: number, turnId: string): ChatMessage =>
  message(sequence, 'system', turnId, {
    kind: 'system.agent_reconnecting',
    content: { kind: 'system.agent_reconnecting', text: 'x', turnId },
  });

describe('chatThread', () => {
  it('puts a Turn’s tool calls inside the reply that follows them', () => {
    const { blocks, liveTools } = chatThread(
      [message(1, 'user', 'a'), tool(2, 'a'), tool(3, 'a'), message(4, 'assistant', 'a')],
      null,
    );
    expect(liveTools).toBeNull();
    expect(blocks.map((block) => [block.kind, block.tools?.records.length ?? 0])).toEqual([
      ['message', 0],
      ['message', 2],
    ]);
    expect(blocks.map((block) => block.endsTurn)).toEqual([false, true]);
  });

  it('a reply in several stretches has one lead; why there is none takes the calls too', () => {
    const { blocks } = chatThread(
      [
        message(1, 'assistant', 'a'),
        tool(2, 'a'),
        message(3, 'assistant', 'a'),
        tool(4, 'b'),
        failure(5, 'b'),
      ],
      null,
    );
    expect(blocks.map((block) => block.continued)).toEqual([false, true, false]);
    expect(blocks[2]?.tools?.records).toHaveLength(1);
    expect(singleToolRunTurns(blocks)).toEqual(new Set(['a', 'b']));
  });

  it('calls no reply of their Turn follows stand on their own; the running Turn’s go to its live reply', () => {
    const history = [tool(1, 'a'), message(2, 'user', 'b'), tool(3, 'b')];
    const running = chatThread(history, 'b');
    expect(running.blocks.map((block) => block.kind)).toEqual(['tools', 'message']);
    expect(running.liveTools?.records).toHaveLength(1);
    expect(running.blocks.map((block) => block.endsTurn)).toEqual([true, false]);
    const over = chatThread(history, null);
    expect(over.blocks.map((block) => block.kind)).toEqual(['tools', 'message', 'tools']);
    expect(over.liveTools).toBeNull();
    // Keys do not move when the Turn ends.
    expect(over.blocks.slice(0, 2).map((b) => b.key)).toEqual(running.blocks.map((b) => b.key));
  });

  it('a new day has its line, and a lead of its own', () => {
    const { blocks } = chatThread(
      [
        message(1, 'assistant', 'a'),
        message(2, 'assistant', 'a', { createdAt: '2026-12-25T00:10:00' }),
        message(3, 'assistant', 'a', { createdAt: '2026-12-25T00:20:00' }),
      ],
      null,
    );
    expect(blocks.map((block) => block.newDay)).toEqual([DAY, '2026-12-25T00:10:00', null]);
    expect(blocks.map((block) => block.continued)).toEqual([false, false, true]);
  });

  it('a person’s message is not part of the reply', () => {
    const { blocks } = chatThread([message(1, 'user', 'a')], null);
    expect(blocks.map(replyTurn)).toEqual([null]);
  });
});

describe('unstoredText', () => {
  const stored = [
    { ...message(1, 'assistant', 'a'), text: 'First.' },
    { ...message(2, 'assistant', 'b'), text: 'Other.' },
    { ...message(3, 'assistant', 'a'), text: 'Second.' },
  ];
  it('takes off what the history holds, stretch by stretch', () => {
    expect(unstoredText('First.', stored, 'a')).toBe('');
    expect(unstoredText('First.\n\nSecond.Thi', stored, 'a')).toBe('Thi');
  });
  it('cuts nothing it cannot place', () => {
    expect(unstoredText('Fir', stored, 'a')).toBe('Fir');
    expect(unstoredText('First.', stored, null)).toBe('First.');
    expect(unstoredText('token [redacted] x', stored, 'a')).toBe('token [redacted] x');
  });
});

describe('what can be done with a reply (batch 13b)', () => {
  const refused = (sequence: number, turnId: string) =>
    message(sequence, 'system', turnId, {
      kind: 'system.model_refused',
      content: {
        kind: 'system.model_refused',
        turnId,
        scope: 'monthly',
      } as unknown as ChatMessage['content'],
    });
  const keyOf = (messages: readonly ChatMessage[]) =>
    askAgainAt(chatThread(messages, null).blocks)?.blockKey;

  it('a reply is all that its Turn stored, at the last part', () => {
    const parts = repliesByLastPart([
      message(1, 'user', 'a'),
      message(2, 'assistant', 'a'),
      message(3, 'assistant', 'b'),
      message(4, 'assistant', 'a'),
      message(5, 'assistant', null),
    ]);
    expect([...parts].map(([at, of]) => [at, of.map((part) => part.sequence)])).toEqual([
      [4, [2, 4]],
      [3, [3]],
      [5, [5]],
    ]);
  });

  it('asks the last message again at its reply, at why it has none, or at what it left', () => {
    const before = [message(1, 'user', 'a'), message(2, 'assistant', 'a')];
    expect(keyOf(before)).toBe('message-2');
    expect(keyOf([...before, message(3, 'user', 'b'), message(4, 'assistant', 'b')])).toBe(
      'message-4',
    );
    expect(keyOf([...before, message(3, 'user', 'b'), refused(4, 'b')])).toBe('message-4');
    expect(keyOf([...before, message(3, 'user', 'b')])).toBe('message-3');
    expect(keyOf([...before, message(3, 'user', 'b'), tool(4, 'b')])).toBe('tools-4');
  });

  it('asks nothing again without a message that names its Turn', () => {
    expect(keyOf([])).toBeUndefined();
    expect(keyOf([message(1, 'user', null), message(2, 'assistant', 'a')])).toBeUndefined();
  });
});
