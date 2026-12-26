import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import {
  type AgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent';
import { DEFAULT_CONTEXT_WINDOW_TOKENS, compactAtTokens } from '@nexttime/shared';
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactionOverrides } from './pi-settings.js';
import { type FakeKernel, startFakeKernel } from './test-support/fake-kernel.js';
import {
  type FakeModel,
  type FakeModelReply,
  isSummaryRequest,
  startFakeModel,
} from './test-support/fake-model.js';

/**
 * Legacy 1193: where a conversation is compacted, with the real pi and the real extension in entry
 * mode, on the settings the container gets for a model (`pi-settings.ts`, from the line llm-proxy
 * writes to `models.json`). A long context window stops at the line, a short one compacts before a
 * request is too long for it.
 */

const EXTENSION_PATH = join(import.meta.dirname, 'index.ts');
const ENV_KEYS = ['NEXTTIME_MODE', 'KERNEL_URL', 'CAPABILITY_HANDLE', 'WORKSPACE_ID'];
const LOOK: FakeModelReply = { toolUse: { name: 'get_object', input: { objectId: 'obj-1' } } };

const IMAGE_SETTINGS = JSON.parse(
  readFileSync(
    join(import.meta.dirname, '../../../deploy/worker-runtime/pi-settings.json'),
    'utf8',
  ),
);

/** The container's compaction settings for a model that takes `contextWindow` tokens. */
function platformSettings(contextWindow: number, line?: number) {
  const model = {
    id: 'fake-model',
    contextWindow,
    compactAtTokens: compactAtTokens(contextWindow, line),
  };
  const modelsJson = JSON.stringify({ providers: { fake: { models: [model] } } });
  return { ...IMAGE_SETTINGS.compaction, modelOverrides: compactionOverrides(modelsJson) };
}

describe('where a conversation is compacted', () => {
  let kernel: FakeKernel;
  let model: FakeModel;
  let session: AgentSession | undefined;
  let dir: string;
  let savedEnv: Record<string, string | undefined>;
  let logSpy: MockInstance;
  let turn: number;
  /** The conversation goes on with the model of the shorter context window. */
  let toShort: () => Promise<void>;

  beforeEach(async () => {
    kernel = await startFakeKernel();
    dir = mkdtempSync(join(tmpdir(), 'nexttime-compaction-line-'));
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.NEXTTIME_MODE = 'entry';
    process.env.KERNEL_URL = kernel.url;
    process.env.CAPABILITY_HANDLE = 'source-bound';
    process.env.WORKSPACE_ID = 'ws-test';
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    turn = 0;
    const ok = (result: unknown) => ({ ok: true as const, result });
    kernel.setHandler('get_entry_context', () =>
      ok({ facts: [], factCountsByLinkType: [], visibilityKey: 'key-1' }),
    );
    kernel.setHandler('list_allowed_operations', () => ok({ items: [] }));
    kernel.setHandler('get_object', () => ok({ id: 'obj-1', note: 'n'.repeat(4_000) }));
    kernel.setHandler('report_turn', () => ok({}));
  });

  afterEach(async () => {
    session?.dispose();
    session = undefined;
    logSpy.mockRestore();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await kernel.close();
    await model.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function open(
    replies: readonly FakeModelReply[],
    contextWindow: number,
    options: {
      compaction?: Record<string, unknown>;
      counts?: boolean;
      /** The other model's: what it takes, and what pi is told it does. */
      short?: { takes: number; says: number };
      summary?: string;
    } = {},
  ): Promise<void> {
    const { short, summary } = options;
    // Not `openai-completions` for a change of model: pi leaves out the first one's reasoning, and
    // the fake refuses a request without it on that api.
    const api = short ? 'anthropic-messages' : 'openai-completions';
    model = await startFakeModel(api, replies, {
      ...(options.counts
        ? { contextWindow: { 'fake-model': contextWindow, 'fake-short': short?.takes ?? 0 } }
        : {}),
      ...(summary === undefined ? {} : { summary }),
    });
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const baseUrl = short ? model.url : `${model.url}/v1`;
    modelRuntime.registerProvider('fake', {
      baseUrl,
      // Synthetic: the fake endpoint never checks it.
      apiKey: 'synthetic-test-key',
      api,
      models: Object.entries({
        'fake-model': contextWindow,
        ...(short ? { 'fake-short': short.says } : {}),
      }).map(([id, tokens]) => ({
        id,
        name: id,
        api,
        reasoning: false,
        input: ['text' as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: tokens,
        maxTokens: 1_024,
        baseUrl,
      })),
    });
    toShort = async () => {
      const other = modelRuntime.getModel('fake', 'fake-short');
      if (other) await session?.setModel(other);
    };
    const settingsManager = SettingsManager.inMemory({
      compaction: options.compaction ?? platformSettings(contextWindow),
      retry: { enabled: false },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      additionalExtensionPaths: [EXTENSION_PATH],
      systemPrompt: 'You are the platform agent.',
    });
    await resourceLoader.reload();
    expect(resourceLoader.getExtensions().errors).toEqual([]);
    ({ session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      model: modelRuntime.getModel('fake', 'fake-model'),
      modelRuntime,
      resourceLoader,
      sessionManager: SessionManager.create(dir, dir),
      settingsManager,
      noTools: 'builtin',
    }));
    await session.bindExtensions({ mode: 'rpc' });
  }

  /** One Turn; whether it was answered. */
  async function ask(text = ''): Promise<boolean> {
    turn += 1;
    const lastAnswer = () => session?.messages.findLast(({ role }) => role === 'assistant');
    const before = lastAnswer();
    await session?.prompt(`<!--nexttime:turn_id=turn-${turn}-->\nquestion ${turn}${text}`);
    const last = lastAnswer();
    // pi takes a refused call out again: the last answer can still be the Turn's before.
    return last !== before && last?.role === 'assistant' && last.stopReason === 'stop';
  }

  /** Per request to the model, in order: a call of the conversation, or a compaction's. */
  const requests = () =>
    model.requests.map((body) => (isSummaryRequest(body) ? 'S' : '.')).join('');

  // The instructions and tools alone take about 17,600 tokens, so 32,000 is about the least an entry
  // agent can work in. On pi's own settings such a conversation is never compacted (pi keeps more
  // than fits under its threshold) and ends for good at "prompt is too long".
  it('compacts a short context window before a request is too long, and not on every call', async () => {
    const turnReplies = [LOOK, LOOK, { text: 'answer '.repeat(150) }];
    await open(Array.from({ length: 8 }, () => turnReplies).flat(), 32_000, { counts: true });
    for (let i = 0; i < 8; i += 1) expect(await ask()).toBe(true);

    expect(model.requests.filter((body) => !isSummaryRequest(body))).toHaveLength(24);
    const compactions = session?.sessionManager
      .getBranch()
      .filter((entry) => entry.type === 'compaction').length;
    expect(compactions).toBeGreaterThan(0);
    // Fewer than one per Turn: what is kept leaves room for new messages. Only with a summary as
    // short as this stand-in's: one of about 1,500 tokens has this window compact every call or two,
    // one of about 6,000 does not fit any more (why the console advises 64,000 for an entry agent).
    expect(compactions).toBeLessThan(8);
  });

  it('compacts in the middle of a Turn, which goes on to its answer', async () => {
    // Three results of about 12,000 tokens each, on top of the tools' 16,000: two stay under the line
    // and the third goes over it, with thousands to spare either way for a longer tool description.
    kernel.setHandler('get_object', () => ({
      ok: true as const,
      result: { id: 'obj-1', note: 'n'.repeat(48_000) },
    }));
    await open([LOOK, LOOK, LOOK, { text: 'done' }, { text: 'next' }], 1_000_000, {
      counts: true,
      compaction: platformSettings(1_000_000, 46_000),
    });
    expect(await ask()).toBe(true);
    expect(requests()).toMatch(/^\.{3}S+\.$/);
    expect(await ask()).toBe(true);
    expect(requests()).toMatch(/^\.{3}S+\.{2}$/);
  });

  // Legacy 1213: pi writes the first 2,000 characters of a result into the text for a summary.
  it('the summary is written from the end of a long result as well', async () => {
    let read = 0;
    kernel.setHandler('get_object', () => {
      read += 1;
      return {
        ok: true as const,
        result: { id: 'obj-1', note: `START ${read} ${'n'.repeat(48_000)} LAST LINE ${read}` },
      };
    });
    await open([LOOK, LOOK, LOOK, { text: 'done' }], 1_000_000, {
      counts: true,
      compaction: platformSettings(1_000_000, 40_000),
    });
    expect(await ask()).toBe(true);
    const summarized = JSON.stringify(model.requests.filter(isSummaryRequest));
    expect(summarized).toMatch(/START 1.*characters left out.*LAST LINE 1/);
    expect(summarized).toMatch(/START 2.*characters left out.*LAST LINE 2/);
    // Pi had nothing left to cut.
    expect(summarized).not.toContain('truncated]');
  });

  // Legacy 1214: a model that reads again and again what the summary left out.
  describe('a Turn that goes over the line again and again', () => {
    const compactions = () =>
      session?.sessionManager.getBranch().filter(({ type }) => type === 'compaction').length;

    beforeEach(() => {
      kernel.setHandler('get_object', () => ({
        ok: true as const,
        result: { id: 'obj-1', note: 'n'.repeat(48_000) },
      }));
    });

    it('is compacted 20 times, then sees more of the conversation and comes to its answer', async () => {
      const looks = Array.from({ length: 60 }, () => LOOK);
      await open([...looks, { text: 'done' }, LOOK, LOOK, { text: 'next' }], 1_000_000, {
        counts: true,
        compaction: platformSettings(1_000_000, 40_000),
      });
      expect(await ask()).toBe(true);
      expect(compactions()).toBe(20);
      const said = logSpy.mock.calls.filter(([line]) => String(line).includes('result=no_more'));
      expect(said).toEqual([['nexttime-entry check=compaction_fit result=no_more most=20']]);
      // The next Turn has its own.
      expect(await ask()).toBe(true);
      expect(compactions()).toBeGreaterThan(20);
    }, 60_000);

    it('fails once that is more than the model can read, and the next Turn is answered', async () => {
      const replies: FakeModelReply[] = Array.from({ length: 80 }, () => LOOK);
      await open(replies, 128_000, {
        counts: true,
        compaction: platformSettings(128_000, 40_000),
      });
      expect(await ask()).toBe(false);
      expect(compactions()).toBe(20);
      replies.fill({ text: 'answer' });
      expect(await ask()).toBe(true);
      expect(compactions()).toBeGreaterThan(20);
    }, 60_000);
  });

  // A character of these takes a token, and pi counts four of them as one: on its own default it finds
  // nothing old enough to summarize here, and the conversation ends at "prompt is too long".
  const HAN = '\u5b57';

  it('compacts a conversation in Chinese as often as it has to, and answers every message', async () => {
    const answers = Array.from({ length: 42 }, () => ({ text: HAN.repeat(400) }));
    await open(answers, 64_000, { counts: true });
    for (const _ of answers) expect(await ask(HAN.repeat(1_000))).toBe(true);
    expect(requests()).toMatch(/S/);
    // Not on every message.
    expect(requests()).toMatch(/\.{8}S+\.{8}/);
  }, 30_000);

  it('answers a first message that is longer than the context window, from what fits of it', async () => {
    await open([{ text: 'answer' }, { text: 'answer' }], 128_000, { counts: true });
    expect(await ask(HAN.repeat(300_000))).toBe(true);
    expect(requests()).toBe('.S.');
    expect(JSON.stringify(model.requests[1])).toMatch(/question 1.*characters left out/);
    expect(await ask()).toBe(true);
  });

  it.each([
    { contextWindow: 128_000, before: 60_000, results: [22_000, 50_000] },
    // Before a request was too long for it, and more than a third of the line.
    { contextWindow: 64_000, before: 15_000, results: [14_000, 17_000] },
    { contextWindow: 200_000, before: 100_000, results: [60_000, 65_000] },
  ])(
    'the model reads all of a result, though the conversation is compacted before it does: $contextWindow',
    async ({ contextWindow, before, results }) => {
      const said = results.map((length, index) => `${HAN.repeat(length)} END OF RESULT ${index}`);
      const left = [...said];
      let read = 0;
      kernel.setHandler('get_object', () => ({
        ok: true as const,
        result: { id: 'obj-1', note: left.shift() },
      }));
      // The state changes with it: what is said last is not the result.
      kernel.setHandler('get_entry_context', () => {
        read += 1;
        const facts = [{ id: `fact-${read}`, linkType: 'runs_on' }];
        return {
          ok: true as const,
          result: { facts, factCountsByLinkType: [], visibilityKey: 'key-1' },
        };
      });
      await open([{ text: 'answer' }, LOOK, LOOK, { text: 'done' }], contextWindow, {
        counts: true,
      });
      expect(await ask(HAN.repeat(before))).toBe(true);
      expect(await ask()).toBe(true);
      expect(requests()).toMatch(/S+\.$/);
      expect(JSON.stringify(model.requests.at(-1))).toContain(said[1]);
    },
    30_000,
  );

  /** Has the conversation of `texts` with a model of 1,000,000, then goes on with another: one that
   *  takes `takes` and, by `models.json`, `says`. */
  async function outgrow(
    texts: readonly string[],
    options: {
      takes?: number;
      says?: number;
      summary?: string;
      answers?: readonly FakeModelReply[];
    } = {},
  ): Promise<void> {
    const { takes = 200_000, says = takes, summary, answers = [{ text: 'answer' }] } = options;
    const compaction = {
      ...IMAGE_SETTINGS.compaction,
      modelOverrides: {
        ...platformSettings(1_000_000).modelOverrides,
        'fake/fake-short': platformSettings(says).modelOverrides['fake/fake-model'],
      },
    };
    const replies = [
      ...texts.flatMap(() => answers),
      ...Array.from({ length: 8 }, () => ({ text: 'answer' })),
    ];
    await open(replies, 1_000_000, {
      counts: true,
      short: { takes, says },
      compaction,
      ...(summary === undefined ? {} : { summary }),
    });
    for (const text of texts) expect(await ask(text)).toBe(true);
    expect(requests()).toBe('.'.repeat(texts.length * answers.length));
    await toShort();
  }

  /** The requests since the change of model. */
  const since = (before: number) => requests().slice(before);

  const WORDS = 'word '.repeat(100_000);
  const FOUR = [1, 2, 3, 4];

  it.each([
    { of: 'text', texts: FOUR.map(() => WORDS) },
    {
      of: 'text that takes a token a character',
      texts: FOUR.map(() => HAN.repeat(100_000)),
    },
    { of: 'one message longer than that', texts: ['', WORDS.repeat(4)] },
    // Less than pi keeps by default comes after it.
    { of: 'a first message longer than that', texts: [WORDS.repeat(4), '', '', ''] },
    {
      // pi cuts what tools answered in a summary's request, not what they were called with.
      of: 'long arguments of tool calls',
      texts: FOUR.map(() => ''),
      answers: [
        { toolUse: { name: 'get_object', input: { objectId: WORDS } } },
        { text: 'answer' },
      ],
    },
    // About 20,000 tokens: none of the next Turns compacts again for it.
    {
      of: 'text, with a long summary',
      texts: FOUR.map(() => WORDS),
      summary: WORDS.slice(-80_000),
    },
  ])(
    'goes on with a model of a shorter context window than it has grown past: $of',
    async ({ texts, ...options }) => {
      await outgrow(texts, options);
      const before = model.requests.length;
      for (const _ of FOUR) expect(await ask()).toBe(true);
      expect(since(before)).toBe('S....');
      const summarized = JSON.stringify(model.requests[before]);
      expect(summarized).toContain('question 1');
      const [, next] = model.requests.slice(before);
      expect(summarized + JSON.stringify(next)).toContain(`question ${texts.length}`);
      expect(summarized).toMatch(/\d+ characters left out/);
    },
    30_000,
  );

  // `models.json` says 1,000,000 for a model that takes less: only a refusal tells.
  it.each([
    // The Turn is answered: the last message goes into the summary instead of after it.
    { takes: 200_000, texts: ['', 'word '.repeat(160_000)], answered: [true], requested: '.S.' },
    // The request for the summary is refused too, and pi tries once in a Turn: the next is cut.
    { takes: 200_000, texts: FOUR.map(() => WORDS), answered: [false, true], requested: '.S.S.' },
    // Each refusal cuts it further, so it is answered in the end however wrong the number is.
    {
      takes: 50_000,
      texts: FOUR.map(() => WORDS),
      answered: [false, false, true],
      requested: '.S.S.S.',
    },
  ])(
    'finds its way with a context window of $takes that models.json says is 1,000,000: $requested',
    async ({ takes, texts, answered, requested }) => {
      await outgrow(texts, { takes, says: 1_000_000 });
      const before = model.requests.length;
      for (const answer of answered) expect(await ask()).toBe(answer);
      expect(since(before)).toBe(requested);
      expect(await ask()).toBe(true);
      expect(since(before)).toBe(`${requested}.`);
    },
    30_000,
  );

  it.each([
    { contextWindow: 1_000_000, line: undefined, at: 600_000 },
    { contextWindow: 1_000_000, line: 40_000, at: 40_000 },
    { contextWindow: 200_000, line: undefined, at: 200_000 - 16_384 },
    // What a model nobody gave a context window has always done.
    { contextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS, line: undefined, at: 128_000 - 16_384 },
  ])(
    'a context window of $contextWindow compacts above $at tokens',
    async ({ contextWindow, line, at }) => {
      // Each call reports what it held; the answer's own 5 tokens count too.
      const replies = [
        { text: 'a'.repeat(100_000), inputTokens: at - 5 },
        { text: 'b', inputTokens: at - 4 },
        { text: 'c' },
      ];
      await open(replies, contextWindow, { compaction: platformSettings(contextWindow, line) });
      expect(await ask()).toBe(true);
      expect(requests()).toBe('.');
      expect(await ask()).toBe(true);
      expect(await ask()).toBe(true);
      expect(requests()).toMatch(/^\.\.S+\.$/);
      expect(logSpy).toHaveBeenCalledWith(
        `nexttime-entry check=compaction result=ok reason=threshold tokens_before=${at + 1}`,
      );
    },
  );
});
