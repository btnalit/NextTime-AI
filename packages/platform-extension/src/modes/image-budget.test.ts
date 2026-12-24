import type { ContextEvent, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IMAGE_CONTEXT_BUDGET_CHARS,
  IMAGE_CONTEXT_KEEP_CHARS,
  IMAGE_LEFT_OUT_TEXT,
  installImageBudget,
  keepNewestImages,
} from './image-budget.js';

/**
 * image-budget.test (C-005 AT3, legacy 1191): each call carries only the newest images within a
 * budget of their base64, the rest replaced by a line saying so; nothing else of the conversation
 * changes. What is left out changes rarely: passing the budget makes room for several more.
 */

type Message = ContextEvent['messages'][number];

const image = (chars: number, mark = 'A') => ({
  type: 'image' as const,
  data: mark.repeat(chars),
  mimeType: 'image/png',
});
const text = (value: string) => ({ type: 'text' as const, text: value });
const leftOut = text(IMAGE_LEFT_OUT_TEXT);

function user(timestamp: number, ...content: unknown[]): Message {
  return { role: 'user', content, timestamp } as unknown as Message;
}
function toolResult(timestamp: number, ...content: unknown[]): Message {
  return {
    role: 'toolResult',
    toolCallId: `call-${timestamp}`,
    toolName: 'read',
    content,
    isError: false,
    timestamp,
  } as unknown as Message;
}
function assistant(timestamp: number, words: string): Message {
  return {
    role: 'assistant',
    content: [text(words)],
    timestamp,
  } as unknown as Message;
}
const custom = (content: string): Message =>
  ({
    role: 'custom',
    customType: 'x',
    content,
    display: false,
    timestamp: 9,
  }) as unknown as Message;

describe('keepNewestImages', () => {
  it('nothing to change when every image fits, or there is none', () => {
    expect(keepNewestImages([user(1, text('hi')), assistant(2, 'hello')], 10)).toBeUndefined();
    expect(keepNewestImages([user(1, image(4), image(6)), assistant(2, 'ok')], 10)).toBeUndefined();
    expect(
      keepNewestImages([custom('context'), user(1, 'plain string content')], 0),
    ).toBeUndefined();
  });

  it('the newest message first: older images left out, each in its place, everything else as it was', () => {
    const older = user(1, text('first'), image(6, 'O'));
    const answer = assistant(2, 'seen');
    const newer = user(3, text('second'), image(6, 'N'));
    const context = custom('live context');
    const kept = keepNewestImages([older, answer, newer, context], 10, 6);
    expect(kept).toEqual({
      messages: [{ ...older, content: [text('first'), leftOut] }, answer, newer, context],
      kept: 1,
      left: 1,
      keptChars: 6,
    });
    // A message nothing was left out of is passed on as it is.
    expect(kept?.messages[1]).toBe(answer);
    expect(kept?.messages[2]).toBe(newer);
    expect(kept?.messages[3]).toBe(context);
  });

  it('within a message its images in order, image 1 first; the first that does not fit ends it, even before a smaller one', () => {
    const prompt = user(
      5,
      text('look'),
      image(4, 'a'),
      image(4, 'b'),
      image(4, 'c'),
      image(1, 'd'),
    );
    const before = user(1, image(1, 'e'));
    const kept = keepNewestImages([before, prompt], 9, 5);
    expect(kept?.messages).toEqual([
      { ...before, content: [leftOut] },
      { ...prompt, content: [text('look'), image(4, 'a'), image(4, 'b'), leftOut, leftOut] },
    ]);
    expect([kept?.kept, kept?.left, kept?.keptChars]).toEqual([2, 3, 8]);
  });

  it('images in tool results count the same', () => {
    const result = toolResult(2, text('file'), image(8, 'T'));
    const kept = keepNewestImages([user(1, image(8, 'U')), result], 10, 8);
    expect(kept?.messages).toEqual([user(1, leftOut), result]);
  });

  /** For each of `turns` messages with one image: what the call made then left out (by message
   *  index), and whether it repeats the whole call before it. */
  function calls(turns: number, chars: (turn: number) => number, budget: number, keep: number) {
    const conversation: Message[] = [];
    const seen: { out: number[]; carried: number; repeats: boolean }[] = [];
    let previous: readonly Message[] = [];
    for (let turn = 0; turn < turns; turn += 1) {
      conversation.push(
        user(turn * 2, text(`message ${turn}`), image(chars(turn), String(turn % 10))),
      );
      const kept = keepNewestImages(conversation, budget, keep);
      const sent = kept?.messages ?? [...conversation];
      const blocks = (message: Message) => (message as { content: unknown[] }).content;
      const isLeftOut = (block: unknown) =>
        (block as { text?: unknown }).text === IMAGE_LEFT_OUT_TEXT;
      seen.push({
        out: sent.flatMap((message, index) => (blocks(message).some(isLeftOut) ? [index] : [])),
        carried: sent
          .flatMap(blocks)
          .reduce(
            (sum: number, block) => sum + ((block as { data?: string }).data?.length ?? 0),
            0,
          ),
        repeats: JSON.stringify(sent.slice(0, previous.length)) === JSON.stringify(previous),
      });
      conversation.push(assistant(turn * 2 + 1, 'ok'));
      previous = [...sent, conversation[conversation.length - 1] as Message];
    }
    return seen;
  }

  it('past the budget it makes room for several, so most calls repeat the whole one before (legacy 1191)', () => {
    // Five fit, three stay: the 6th, 9th and 12th image each leave three out, no other call does.
    const seen = calls(13, () => 1, 5, 3);
    expect(seen.flatMap(({ repeats }, turn) => (repeats ? [] : [turn + 1]))).toEqual([6, 9, 12]);
    expect(seen.map(({ carried }) => carried)).toEqual([1, 2, 3, 4, 5, 3, 4, 5, 3, 4, 5, 3, 4]);
  });

  it('an image once left out stays out, whatever the sizes, and no call is over the budget', () => {
    const seen = calls(40, (turn) => 1 + ((turn * 7) % 5), 9, 5);
    let before: number[] = [];
    for (const { out, carried } of seen) {
      expect(out.slice(0, before.length)).toEqual(before);
      expect(carried).toBeLessThanOrEqual(9);
      before = out;
    }
    expect(before.length).toBeGreaterThan(20);
  });

  it('the newest message shows its images even when they are more than what is kept on a cut', () => {
    const older = user(1, image(3));
    const newer = user(2, image(4), image(4));
    expect(keepNewestImages([older, newer], 9, 5)?.messages).toEqual([user(1, leftOut), newer]);
  });

  it('the budget is 5 MiB of base64, five images fitted to the most pi gives one (1 MiB); 3 MiB stay', () => {
    const mib = 1024 * 1024;
    expect(IMAGE_CONTEXT_BUDGET_CHARS).toBe(5 * mib);
    expect(IMAGE_CONTEXT_KEEP_CHARS).toBe(3 * mib);
    const five = user(1, ...Array.from({ length: 5 }, (_, i) => image(mib, String(i))));
    expect(keepNewestImages([five])).toBeUndefined();
    expect(keepNewestImages([user(0, image(1)), five])?.left).toBe(1);
  });
});

describe('installImageBudget', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a context hook that returns the messages only when it left an image out, and logs only then', async () => {
    let handler: ((event: { messages: Message[] }) => unknown) | undefined;
    const api = {
      on: vi.fn((event: string, fn: typeof handler) => {
        if (event === 'context') handler = fn;
      }),
    } as unknown as ExtensionAPI;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    installImageBudget(api, { component: 'entry' });
    if (handler === undefined) throw new Error('no context hook');

    expect(await handler({ messages: [user(1, image(10))] })).toBeUndefined();
    expect(log).not.toHaveBeenCalled();

    const mib = 1024 * 1024;
    const result = (await handler({
      messages: [user(1, image(mib, 'o')), user(2, ...Array.from({ length: 5 }, () => image(mib)))],
    })) as { messages: Message[] };
    expect((result.messages[0] as { content: unknown[] }).content).toEqual([leftOut]);
    expect(log.mock.calls).toEqual([
      [`nexttime-entry check=image_budget result=left_out kept=5 left=1 kept_chars=${5 * mib}`],
    ]);
  });
});
