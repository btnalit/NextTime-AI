import { type ExtensionAPI, estimateTokens } from '@earendil-works/pi-coding-agent';
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fitCompactions } from './compaction-fit.js';
import { type Handler, addHandler } from './test-support/fake-session.js';

/**
 * What a compaction summarizes and keeps, on pi's event with a conversation made up for it.
 * `compaction-line.sdk.test.ts` runs the same with the real pi and a model that counts.
 */

interface Said {
  readonly role: string;
  readonly content: unknown;
  readonly [key: string]: unknown;
}

const user = (text: string): Said => ({ role: 'user', content: text });
const answer = (text: string, model = 'long'): Said => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  provider: 'p',
  model,
  usage: { totalTokens: 1 },
});
const call = (text: string): Said => ({
  ...answer(''),
  content: [{ type: 'toolCall', id: 'c', name: 'write', arguments: { content: text } }],
});
const result = (text: string): Said => ({
  role: 'toolResult',
  toolCallId: 'c',
  toolName: 'write',
  content: [{ type: 'text', text }],
});

const tokens = (text: string) => {
  const other = [...text].filter((char) => char.charCodeAt(0) >= 128).length;
  return (text.length - other) / 4 + other;
};

describe('what a compaction is given', () => {
  let handlers: Map<string, Handler>;
  let logSpy: MockInstance;
  let extend: (mode: string) => void;
  /** What every request carries before the conversation. */
  let instructions: string;
  let tools: { name: string; description: string; parameters: unknown }[];

  beforeEach(() => {
    handlers = new Map();
    instructions = '';
    tools = [];
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const pi = {
      on: (event: string, handler: Handler) => addHandler(handlers, event, handler),
      getActiveTools: () => ['active'],
      getAllTools: () => tools,
    };
    extend = (mode) => fitCompactions(pi as unknown as ExtensionAPI, mode)();
    extend('entry');
  });

  afterEach(() => logSpy.mockRestore());

  const modelOf = (id: string, contextWindow: number) => ({ id, provider: 'p', contextWindow });

  /** pi compacts `messages` with a model of `contextWindow`, keeping what the image's settings have it
   *  keep: the last that is no tool's result, or nothing after a refusal (`overflow`). */
  function compact(
    messages: readonly Said[],
    options: {
      contextWindow?: number;
      tokensBefore?: number;
      previousSummary?: string;
      line?: number;
      model?: string;
      overflow?: boolean;
    } = {},
  ) {
    const { contextWindow = 200_000, previousSummary, overflow = false } = options;
    const { line = contextWindow - Math.min(16_384, contextWindow / 4), model = 'long' } = options;
    const counted = tokens(messages.map((message) => JSON.stringify(message.content)).join(''));
    // After a refusal nobody has counted the conversation, and pi estimates it.
    const estimated = messages
      .map((message) => estimateTokens(message as unknown as Parameters<typeof estimateTokens>[0]))
      .reduce((total, value) => total + value, 0);
    const entries = messages.map((message, index) => ({
      sourceEntry: {
        type: message.role === 'compactionSummary' ? 'compaction' : 'message',
        id: `e${index}`,
      },
      messages: [message],
    }));
    if (overflow) {
      entries.push({ sourceEntry: { type: 'message', id: 'refused' }, messages: [] });
    }
    const cut = overflow
      ? messages.length
      : messages.findLastIndex(({ role }) => role !== 'toolResult');
    const preparation = {
      firstKeptEntryId: entries[cut]?.sourceEntry.id,
      messagesToSummarize: messages.slice(0, cut),
      turnPrefixMessages: [] as Said[],
      isSplitTurn: false,
      tokensBefore: options.tokensBefore ?? (overflow ? estimated : counted),
      previousSummary,
      settings: { enabled: true, reserveTokens: contextWindow - line, keepRecentTokens: 1 },
    };
    handlers.get('session_before_compact')?.(
      { type: 'session_before_compact', preparation, reason: overflow ? 'overflow' : 'threshold' },
      {
        model: modelOf(model, contextWindow),
        getSystemPrompt: () => instructions,
        sessionManager: { buildSessionProjection: () => ({ entries, messages }) },
      },
    );
    const [only] = preparation.messagesToSummarize;
    const [block] = (Array.isArray(only?.content) ? only.content : []) as { text: string }[];
    return { preparation, kept: preparation.firstKeptEntryId, text: block?.text ?? '' };
  }

  it('is what was said, when that fits', () => {
    // At the line, in text a token of which is a character and a half: the provider's count goes.
    const messages = Array.from({ length: 40 }, () => user('\u5b57'.repeat(6_750)));
    messages.push(answer('ok'), user('last'));
    const { preparation, kept } = compact(messages, { tokensBefore: 184_000 });
    expect(kept).toBe('e29');
    expect(preparation.messagesToSummarize).toEqual(messages.slice(0, 29));
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('without a count of the provider’s, other scripts are a token a character', () => {
    const messages = Array.from({ length: 40 }, () => user('\u5b57'.repeat(6_750)));
    const { text } = compact(messages, { tokensBefore: 67_500 });
    expect(tokens(text)).toBeLessThan(200_000 * 0.7);
    expect(tokens(text)).toBeGreaterThan(100_000);
  });

  it('cuts long messages before it leaves any out, and says so', () => {
    const messages = [
      user(`first request ${'word '.repeat(80_000)}first end`),
      call(`file start ${'word '.repeat(80_000)}file end`),
      result('written'),
      answer('a short answer'),
      user('last'),
    ];
    const { preparation, kept, text } = compact(messages, { contextWindow: 100_000 });
    expect(kept).toBe('e3');
    expect(preparation).toMatchObject({ isSplitTurn: false, turnPrefixMessages: [] });
    expect(preparation.messagesToSummarize).toHaveLength(1);
    for (const part of ['first request', 'first end', 'file start', 'file end']) {
      expect(text).toContain(part);
    }
    expect(text).toContain('[Tool result]: written');
    expect(text.match(/\[… \d+ characters left out …\]/g)).toHaveLength(2);
    expect(text).toContain('Say in the summary that details were left out.');
    expect(text).not.toContain('earlier messages');
    expect(tokens(text)).toBeLessThan(100_000 * 0.7);
  });

  it('then leaves out the earliest, but not the first request', () => {
    const messages = Array.from({ length: 400 }, (_, i) => user(`m${i}. ${'word '.repeat(800)}`));
    const { kept, preparation, text } = compact(messages, { contextWindow: 100_000 });
    expect(preparation.messagesToSummarize).toHaveLength(1);
    const summarized = Number(kept?.slice(1));
    const shown = [...text.matchAll(/\[User\]: m(\d+)\./g)].map((match) => Number(match[1]));
    const leftOut = Number(/(\d+) of its earlier messages are left out/.exec(text)?.[1]);
    expect(leftOut).toBeGreaterThan(0);
    expect(shown[0]).toBe(0);
    expect(shown[1]).toBe(leftOut + 1);
    expect(shown.at(-1)).toBe(summarized - 1);
    expect(shown).toHaveLength(summarized - leftOut);
    expect(tokens(text)).toBeLessThan(100_000 * 0.7);
    expect(logSpy.mock.calls[0]?.[0]).toMatch(
      new RegExp(
        `^nexttime-entry check=compaction_fit result=cut tokens=\\d+ room=\\d+ messages=${summarized} left_out=${leftOut}$`,
      ),
    );
  });

  it('after a summary the earliest message is one like the others, and the summary takes its room', () => {
    const messages = Array.from({ length: 400 }, (_, i) => user(`m${i}. ${'word '.repeat(800)}`));
    const alone = compact(messages, { contextWindow: 100_000 }).text;
    const { text } = compact(messages, {
      contextWindow: 100_000,
      previousSummary: 'word '.repeat(16_000),
    });
    expect(text).not.toContain('m0.');
    expect(tokens(alone) - tokens(text)).toBeGreaterThan(18_000);
  });

  describe('of a tool’s result pi would cut the end off', () => {
    const summarized = (content: readonly Record<string, unknown>[]) => {
      const long = { ...result(''), content };
      const later = user('later '.repeat(5_000));
      const { preparation } = compact([user('look'), call(''), long, later, answer(''), later]);
      const { messagesToSummarize, turnPrefixMessages } = preparation;
      const given = [...messagesToSummarize, ...turnPrefixMessages];
      return { long, given: given.find(({ role }) => role === 'toolResult') };
    };
    const textOf = (given: Said | undefined) =>
      (given?.content as { type: string; text: string }[]).map(({ text }) => text);

    it('is the start and the end, in as much as pi shows', () => {
      const text = `START ${'n'.repeat(5_000)} END`;
      const { long, given } = summarized([{ type: 'text', text }]);
      const [cut = ''] = textOf(given);
      expect(cut).toMatch(/^START n+\n\[… \d+ characters left out …\]\nn+ END$/);
      expect(cut.length).toBeLessThanOrEqual(2_000);
      expect(cut.length).toBeGreaterThan(1_950);
      // What the session has stays whole.
      expect(long.content).toEqual([{ type: 'text', text }]);
    });

    it('is all of it, up to as much as pi shows', () => {
      const { long, given } = summarized([{ type: 'text', text: 'n'.repeat(2_000) }]);
      expect(given).toBe(long);
    });

    it('counts every part of the result', () => {
      const { given } = summarized([
        { type: 'text', text: `START ${'n'.repeat(1_500)}` },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'text', text: `${'m'.repeat(1_500)} END` },
      ]);
      expect(textOf(given)).toEqual([expect.stringMatching(/^START n+\n.*\nm+ END$/)]);
    });
  });

  it.each(['entry', 'admin'])(
    'counts the compactions pi begins by itself in a Turn, not the ones a person asks for (%s)',
    (mode) => {
      handlers.clear();
      extend(mode);
      const start = (reason: string) =>
        handlers.get('session_before_compact')?.({ reason, preparation: {} }, {});
      for (let i = 0; i < 20; i += 1) expect(start('threshold')).toBeUndefined();
      expect(start('manual')).toBeUndefined();
      expect(start('threshold')).toEqual({ cancel: true });
      expect(start('overflow')).toEqual({ cancel: true });
      expect(start('manual')).toBeUndefined();
      expect(logSpy.mock.calls).toEqual([
        [`nexttime-${mode} check=compaction_fit result=no_more most=20`],
      ]);
      handlers.get('input')?.({}, {});
      expect(start('threshold')).toBeUndefined();
    },
  );

  it('stops none of a Worker’s: its Task is one Turn, and has a budget', () => {
    handlers.clear();
    extend('worker');
    const start = handlers.get('session_before_compact');
    for (let i = 0; i < 100; i += 1) {
      expect(start?.({ reason: 'threshold', preparation: {} }, {})).toBeUndefined();
    }
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('is cut for a summary that leaves no room, and still has a quarter of it', () => {
    const messages = Array.from({ length: 70 }, () => user('word '.repeat(800)));
    const options = { contextWindow: 100_000 };
    expect(compact(messages, options).text).toBe('');
    const { text } = compact(messages, { ...options, previousSummary: 'word '.repeat(64_000) });
    expect(tokens(text)).toBeGreaterThan(15_000);
    expect(tokens(text)).toBeLessThan(25_000);
  });

  it('leaves room for another model to count more', () => {
    const messages = Array.from({ length: 40 }, () => user('word '.repeat(4_000)));
    const count = { tokensBefore: 201_000, contextWindow: 220_000 };
    messages.splice(-1, 0, answer('ok'));
    expect(compact(messages, count).text).toBe('');
    const { text } = compact(messages, { ...count, model: 'short' });
    expect(text).toContain('Note from the platform');
    expect(tokens(text) * 1.4).toBeLessThan(220_000 * 0.7);
  });

  it('never cuts a character in two', () => {
    for (const lead of ['', 'x']) {
      const { text } = compact([user(lead + '\u{1F600}'.repeat(150_000)), user('last')]);
      expect(text).toMatch(/characters left out/);
      expect(text).toBe(Buffer.from(text, 'utf8').toString('utf8'));
    }
  });

  it('once refused as too long, the next is shorter, until one goes through', () => {
    const messages = Array.from({ length: 40 }, () => user('word '.repeat(4_000)));
    const options = { contextWindow: 1_000_000, line: 600_000 };
    const fail = (errorMessage?: string) =>
      handlers.get('session_compact_failed')?.(
        { type: 'session_compact_failed', errorMessage },
        { model: modelOf('long', 1_000_000) },
      );
    const length = (more = {}) => tokens(compact(messages, { ...options, ...more }).text);
    expect(length()).toBe(0);
    fail('Auto-compaction failed: Summarization failed: 529 overloaded');
    fail(undefined);
    expect(length()).toBe(0);

    fail('Auto-compaction failed: Summarization failed: 400 prompt is too long: 9 tokens > 8');
    const once = length();
    expect(once).toBeGreaterThan(0);
    expect(once).toBeLessThan(195_000 * 0.6);
    // Another model has not refused anything.
    expect(length({ model: 'other' })).toBe(0);
    expect(length()).toBe(once);
    // Read from the start of the provider's own text.
    fail(
      'Context overflow recovery failed: Turn prefix summarization failed: 413 status code (no body)',
    );
    const twice = length();
    expect(twice).toBeLessThan(once * 0.6);
    fail('Compaction failed: Summarization failed: any-name API error (413): "refused"');
    expect(length()).toBeLessThan(twice * 0.6);

    handlers.get('session_compact')?.({ type: 'session_compact' }, {});
    expect(length()).toBe(0);
  });

  const text = (count: number) => '\u5b57'.repeat(count);

  it('keeps what the model has not answered while the window has room for it', () => {
    const state = (of: string): Said => ({ role: 'custom', customType: 'state', content: of });
    const start = [user('zero'), answer(text(60_000)), user('one'), call('x')];
    const tokensBefore = 120_000;

    // The result, its call, and the state written after them. The Turn's start is on its own.
    const results = [...start, result(text(50_000)), state('now')];
    const cut = compact(results, { contextWindow: 128_000, tokensBefore });
    expect(cut.kept).toBe('e3');
    expect(cut.preparation.messagesToSummarize).toEqual(results.slice(0, 2));
    expect(cut.preparation).toMatchObject({ isSplitTurn: true, turnPrefixMessages: [results[2]] });
    const again = [...results, state('later')];
    const refused = compact(again, { contextWindow: 128_000, overflow: true });
    expect(refused.kept).toBe('e3');
    expect(refused.text).toBe('');
    // The person's message.
    const asked = [...start, result('ok'), answer('ok'), user(text(50_000)), state('now')];
    expect(compact(asked, { contextWindow: 128_000, overflow: true }).kept).toBe('e6');

    // What the model called a tool with counts too.
    const written = [...start.slice(0, 3), call(text(120_000)), result('ok')];
    expect(compact(written, { contextWindow: 128_000, overflow: true }).kept).toBe('refused');

    // Too long for the window: the summary has what of it fits.
    const long = [...start, result('ok'), answer('ok'), user(text(120_000)), state('now')];
    const { kept, text: summarized } = compact(long, { contextWindow: 128_000, overflow: true });
    expect(kept).toBe('refused');
    expect(summarized).toContain('characters left out');
  });

  it('keeps of what came before no more than a third of the line and half of it all', () => {
    const turns = Array.from({ length: 12 }, () => [user(text(4_900)), answer('ok')]).flat();
    const line = { contextWindow: 1_000_000, line: 60_000 };
    // Four Turns of 4,900 tokens are a third of the line. The answer before them has room too, and
    // its Turn is summarized on its own.
    const third = compact(turns, line);
    expect(third.kept).toBe('e15');
    expect(third.preparation.messagesToSummarize).toEqual(turns.slice(0, 14));
    expect(third.preparation.turnPrefixMessages).toEqual(turns.slice(14, 15));
    // It starts at no state and no result, though there is room for them.
    const state: Said = { role: 'custom', customType: 'state', content: 'state' };
    const [asked, looked, answered] = [user('q'), call('x'), answer('ok')];
    const before = [user(text(30_000)), answer(text(20_000)), state];
    expect(compact([...before, asked, looked, result('ok'), answered], line).kept).toBe('e3');
    // Little of the line is the conversation's: half of what there is goes.
    expect(compact(turns.slice(0, 6), line).kept).toBe('e3');
    // Prompt state is not conversation, and never what a compaction starts with.
    const prompt: Said = { role: 'system', content: 'prompt' };
    const { preparation } = compact([prompt, ...turns], line);
    expect(preparation.messagesToSummarize).toEqual(turns.slice(0, 14));
  });

  it('keeps less once a request was refused: the window is shorter than models.json says', () => {
    // Half of it all is more than a third of the most the window can be: ten of 5,000, in 150,000.
    const said = Array.from({ length: 30 }, () => user(text(5_000)));
    expect(compact(said, { contextWindow: 1_000_000, overflow: true }).kept).toBe('e20');

    const asked = [user('zero'), user(text(400_000)), answer('ok'), user(text(300_000))];
    const options = { contextWindow: 1_000_000, overflow: true };
    expect(compact(asked, options).kept).toBe('e3');
    // The request for that summary, of 400,000, was too long too.
    const errorMessage = 'Context overflow recovery failed: Summarization failed: prompt too long';
    const refusal = { type: 'session_compact_failed', errorMessage };
    handlers.get('session_compact_failed')?.(refusal, { model: modelOf('long', 1_000_000) });
    expect(compact(asked, options).kept).toBe('refused');
  });

  it('counts the instructions and the active tools, which the window has to have room for as well', () => {
    const state: Said = { role: 'custom', customType: 'state', content: 'state' };
    const kept = (before: number, asked = 50_000) =>
      compact([user('zero'), answer(text(10_000)), user(text(asked)), state], {
        contextWindow: 128_000,
        // The provider's count, and a quarter of what came after it, which pi adds.
        tokensBefore: before + 10_000 + asked / 4,
      }).kept;
    const long = 'd'.repeat(240_000);
    expect(kept(0)).toBe('e2');
    tools = [{ name: 'other', description: long, parameters: {} }];
    expect(kept(0)).toBe('e2');
    tools = [{ name: 'active', description: long, parameters: {} }];
    expect(kept(60_000)).toBe('e3');
    expect(kept(60_000, 40_000)).toBe('e2');
    tools = [];
    instructions = long;
    expect(kept(60_000)).toBe('e3');
    expect(kept(60_000, 40_000)).toBe('e2');
  });

  it('does not summarize the summary before it again', () => {
    const summary: Said = { role: 'compactionSummary', summary: 'before', content: '' };
    const said = [user('one'), answer(text(9_000)), user('two')];
    const { preparation } = compact([summary, ...said], { previousSummary: 'before' });
    expect(preparation.messagesToSummarize).toEqual(said.slice(0, 2));
  });

  it('has something to summarize in every conversation', () => {
    // The first message is nearly all of it, and the last alone is what is left to keep.
    const messages = [user(text(75_000)), answer('ok'), user('two')];
    expect(compact(messages, { contextWindow: 100_000 }).kept).toBe('e1');
    // One message, refused.
    const one = compact([user(text(150_000))], { contextWindow: 100_000, overflow: true });
    expect(one.kept).toBe('refused');
    expect(one.text).toContain('characters left out');
  });
});
