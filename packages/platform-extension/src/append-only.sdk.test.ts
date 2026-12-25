import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { type ImageContent, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import {
  type AgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  type SessionEntry,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent';
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REASONING_CUT_TYPE } from './modes/reasoning-cut.js';
import { type FakeKernel, startFakeKernel } from './test-support/fake-kernel.js';
import {
  type FakeModel,
  type FakeModelReply,
  type ModelApi,
  isSummaryRequest,
  promptParts,
  startFakeModel,
} from './test-support/fake-model.js';

/**
 * **Every request repeats the one before it and only adds to its end** (legacy 1191). A prefix
 * cache serves a request up to the first byte that differs from an earlier one, and some models
 * refuse a conversation that was changed after they reasoned about it.
 *
 * The real extension runs through pi's SDK against a fake provider, so what is compared is what the
 * vendored pi-ai builds, for each of the three APIs llm-proxy serves. The `anthropic-messages` fake
 * checks the history the way the strictest models do and answers a changed one with a 400.
 *
 * Whatever the platform puts into a request belongs in here with a case: one that breaks the prefix
 * on every call or every Turn costs the whole conversation again each time, and nothing else shows
 * it. A change that has no form at the end of the conversation may break it **once**: the cases
 * under "breaks it once" are all of those there are.
 */

const EXTENSION_PATH = join(import.meta.dirname, 'index.ts');
const CONTEXT_WINDOW = 200_000;
/** Past pi's compaction threshold (`COMPACTION` below). */
const NEARLY_FULL = CONTEXT_WINDOW - 500;
const COMPACTION = { enabled: true, reserveTokens: 1_000, keepRecentTokens: 60 };
const TITLE = 'NextTime entry context';
const INTERACTIVE_TITLE = 'NextTime interactive-session context';
/** What only the live context says. */
const STATE = /fact-\d|NextTime (?:entry|interactive-session) context/;
const TOO_LONG = `prompt is too long: 210000 tokens > ${CONTEXT_WINDOW} maximum`;

const ENV_KEYS = ['NEXTTIME_MODE', 'KERNEL_URL', 'CAPABILITY_HANDLE', 'WORKSPACE_ID', 'TASK_ID'];

const PROTOCOLS: readonly {
  readonly protocol: string;
  readonly api: ModelApi;
  readonly compat?: Record<string, unknown>;
}[] = [
  { protocol: 'anthropic-messages', api: 'anthropic-messages' },
  {
    protocol: 'anthropic-messages, effort in the conversation',
    api: 'anthropic-messages',
    compat: { supportsMidConvoEffort: true },
  },
  { protocol: 'openai-completions', api: 'openai-completions' },
  { protocol: 'openai-responses', api: 'openai-responses' },
];

/** Two Turns, the second too long for pi to keep: compaction summarizes both (`settle`). */
const SETTLED: readonly FakeModelReply[] = [{ text: '0' }, { text: 'a'.repeat(400) }];

const LOOK: FakeModelReply = { toolUse: { name: 'get_object', input: { objectId: 'obj-1' } } };

function gate(name: string) {
  return {
    gatekeeperId: 'gk-1',
    gateName: 'inventory',
    name,
    operation: { mode: 'observe', params_schema: { type: 'object', properties: {} } },
  };
}

/** A picture of noise: about 1.2 MiB of base64, whatever compresses it. */
function picture(): ImageContent {
  const [width, height] = [640, 480];
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const rows = Array.from({ length: height }, () =>
    Buffer.concat([Buffer.from([0]), randomBytes(width * 3)]),
  );
  const file = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return { type: 'image', mimeType: 'image/png', data: file.toString('base64') };
}

/** A 20-Fact recency sample with `newest` the latest recorded. */
function facts(newest: number) {
  return {
    facts: Array.from({ length: 20 }, (_, index) => ({
      id: `fact-${newest - index}`,
      linkType: 'runs_on',
      sourceObjectId: `obj-${newest - index}`,
      targetObjectId: 'host-1',
      properties: { port: 8_000 + newest - index },
    })),
    factCountsByLinkType: [{ linkType: 'runs_on', count: newest }],
  };
}

describe.each(PROTOCOLS)('only the end of a conversation changes ($protocol)', (protocol) => {
  const checksHistory = protocol.api === 'anthropic-messages';
  let kernel: FakeKernel;
  let model: FakeModel;
  let session: AgentSession | undefined;
  let dir: string;
  let savedEnv: Record<string, string | undefined>;
  let exitSpy: MockInstance;
  let logSpy: MockInstance;
  let errorSpy: MockInstance;

  /** What the kernel answers now. */
  let state: Record<string, unknown> | 'unavailable' | 'refused';
  let gates: ReturnType<typeof gate>[];
  /** Run one by one as the model's tool calls come in: what changes in the middle of a Turn. */
  let during: (() => void)[];
  /** Runs when the state is read. */
  let onRead: (() => void) | undefined;

  beforeEach(async () => {
    kernel = await startFakeKernel();
    dir = mkdtempSync(join(tmpdir(), 'nexttime-append-only-sdk-'));
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.NEXTTIME_MODE = 'entry';
    process.env.KERNEL_URL = kernel.url;
    process.env.CAPABILITY_HANDLE = 'source-bound';
    process.env.WORKSPACE_ID = 'ws-test';
    // Worker mode exits the process once its result is posted; never in a test.
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    state = { ...facts(40), visibilityKey: 'key-1' };
    gates = [gate('get'), gate('list')];
    during = [];
    onRead = undefined;
    const ok = (result: unknown) => ({ ok: true as const, result });
    kernel.setHandler('get_entry_context', () => {
      onRead?.();
      if (typeof state !== 'string') return ok(state);
      const code = state === 'refused' ? 'unauthorized' : 'internal';
      return { ok: false, error: { code, message: state } };
    });
    kernel.setHandler('list_allowed_operations', () => ok({ items: gates }));
    kernel.setHandler('get_object', () => {
      during.shift()?.();
      return ok({ id: 'obj-1', type: 'Host' });
    });
    kernel.setHandler('report_turn', () => ok({}));
  });

  afterEach(async () => {
    session?.dispose();
    session = undefined;
    for (const spy of [exitSpy, logSpy, errorSpy]) spy.mockRestore();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await kernel.close();
    await model.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A container starts on the conversation in `manager`, the way `pi --mode rpc` does. */
  async function start(manager: SessionManager): Promise<AgentSession> {
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const baseUrl = protocol.api === 'anthropic-messages' ? model.url : `${model.url}/v1`;
    modelRuntime.registerProvider('fake', {
      baseUrl,
      // Synthetic: the fake endpoint never checks it.
      apiKey: 'synthetic-test-key',
      api: protocol.api,
      models: [
        {
          id: 'fake-model',
          name: 'Fake model',
          api: protocol.api,
          reasoning: false,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: CONTEXT_WINDOW,
          maxTokens: 1_024,
          baseUrl,
          ...(protocol.compat ? { compat: protocol.compat } : {}),
        },
      ],
    });
    const settingsManager = SettingsManager.inMemory({
      compaction: COMPACTION,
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
      sessionManager: manager,
      settingsManager,
      noTools: 'builtin',
    }));
    await session.bindExtensions({ mode: 'rpc' });
    return session;
  }

  async function open(replies: readonly FakeModelReply[]): Promise<void> {
    model = await startFakeModel(protocol.api, replies, { checksHistory });
    await start(SessionManager.create(dir, dir));
  }

  /** The container is replaced: nothing is left but the session file. */
  async function restart(): Promise<void> {
    const file = session?.sessionManager.getSessionFile();
    session?.dispose();
    await start(SessionManager.open(String(file), dir));
  }

  let turn = 0;
  /** One Turn; returns the text of its answer, and fails when it got none. */
  async function ask(text: string, images?: ImageContent[]): Promise<string> {
    turn += 1;
    const from = entries().length;
    await session?.prompt(`<!--nexttime:turn_id=turn-${turn}-->\n${text}`, { images });
    const answer = entries()
      .slice(from)
      .flatMap((entry) =>
        entry.type === 'message' && entry.message.role === 'assistant' ? [entry.message] : [],
      )
      .at(-1);
    if (answer?.stopReason !== 'stop')
      return `(${answer?.stopReason ?? 'nothing'}: ${answer?.errorMessage ?? ''})`;
    return answer.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
  }

  function entries(): SessionEntry[] {
    return session?.sessionManager.getBranch() ?? [];
  }

  function cuts(): unknown[] {
    return entries().flatMap((entry) =>
      entry.type === 'custom' && entry.customType === REASONING_CUT_TYPE ? [entry.data] : [],
    );
  }

  const summaries = () => model.requests.filter(isSummaryRequest);
  const refusals = () => model.refused.filter(Boolean).length;
  const text = (request: Record<string, unknown> | undefined) => JSON.stringify(request) ?? '';
  const last = () => text(model.requests.at(-1));

  async function settle(): Promise<void> {
    await ask('opening question');
    await ask('long question');
  }

  /** Compaction summarized the conversation without the live context in it, and the next call has
   *  the context again. */
  function expectSummarizedWithoutState(): void {
    const made = summaries().map(text).join('\n');
    expect(made).toContain('opening question');
    expect(made).not.toMatch(STATE);
    const after = model.requests.findLastIndex(isSummaryRequest) + 1;
    expect(text(model.requests[after])).toContain('Written in full again');
    expect(text(model.requests[after])).toContain('fact-40');
  }

  /** The answered requests that do not repeat all of the answered one before them, numbered from 1. */
  function breaks(): number[] {
    const answered = model.requests.filter(
      (request, index) => !isSummaryRequest(request) && !model.refused[index],
    );
    return answered.flatMap((request, index) => {
      const before = answered[index - 1];
      if (!before) return [];
      const now = promptParts(request);
      return promptParts(before).every((part, at) => part === now[at]) ? [] : [index + 1];
    });
  }

  describe('never breaks it', () => {
    it('whatever changes in the live context, in a Turn and between Turns, and a container started again', async () => {
      await open([
        LOOK,
        LOOK,
        LOOK,
        { text: '1' },
        { text: '2' },
        LOOK,
        { text: '3' },
        { text: '4' },
      ]);
      const tasks = (status: string) => [{ taskId: 't-1', status, summary: `RESULT ${status}` }];
      during = [
        () => {
          state = { ...facts(41), tasks: tasks('running'), visibilityKey: 'key-1' };
        },
        () => {
          state = 'unavailable';
        },
        () => {
          state = { ...facts(41), tasks: tasks('completed'), visibilityKey: 'key-1' };
        },
      ];
      expect(await ask('first')).toBe('1');
      // The Task has been reported: the kernel no longer lists it.
      state = { ...facts(42), visibilityKey: 'key-1' };
      expect(await ask('second')).toBe('2');
      // The kernel lists by last update, so the order is another one.
      gates = [...gates].reverse();
      await restart();
      state = {
        ...facts(42),
        pendingApprovals: [{ actionRequestId: 'ar-1' }],
        visibilityKey: 'key-1',
      };
      expect(await ask('third')).toBe('3');
      expect(await ask('fourth')).toBe('4');

      expect(breaks()).toEqual([]);
      expect(refusals()).toBe(0);
      expect(cuts()).toEqual([]);
      // What a Task reported is still there for the Turns after it.
      expect(last()).toContain('RESULT completed');
    });

    it("a Worker's budget notice, said once and left where it was said", async () => {
      process.env.NEXTTIME_MODE = 'worker';
      process.env.TASK_ID = 'task-1';
      const ok = (result: unknown) => () => ({ ok: true as const, result });
      // 15 tokens charged per call: with 60 allowed, fewer than three calls' worth is left after
      // the second.
      kernel.setHandler('get_task', ok({ input: 'Check it.', tokenBudget: 60, tokensUsed: 0 }));
      kernel.setHandler('search', ok({ items: [] }));
      kernel.setHandler('observe_operation', ok({ status: 'ok', data: {} }));
      kernel.setHandler('report_task_result', ok({ status: 'completed' }));
      const check: FakeModelReply = { toolUse: { name: 'inventory_get', input: {} } };
      await open([
        check,
        check,
        check,
        { toolUse: { name: 'report_result', input: { summary: 'done', findings: [] } } },
      ]);
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), 10_000);

      expect(model.requests).toHaveLength(4);
      expect(breaks()).toEqual([]);
      expect(refusals()).toBe(0);
      expect(
        model.requests.map((request) => text(request).split('budget notice').length - 1),
      ).toEqual([0, 0, 1, 1]);
    });
  });

  describe('breaks it once, and answers in the same Turn', () => {
    it('a gate connected, and later withdrawn', async () => {
      await open([LOOK, { text: '1' }, LOOK, { text: '2' }, { text: '3' }, { text: '4' }]);
      expect(await ask('first')).toBe('1');
      gates = [...gates, gate('audit')];
      expect(await ask('second')).toBe('2');
      expect(await ask('third')).toBe('3');
      gates = gates.slice(0, 1);
      expect(await ask('fourth')).toBe('4');

      expect(breaks()).toEqual([3, 6]);
      expect(refusals()).toBe(checksHistory ? 2 : 0);
      expect(cuts()).toEqual(checksHistory ? [{ reason: 'refused' }, { reason: 'refused' }] : []);
    });

    it('pictures past what one call carries: room for several is made at once', async () => {
      await open(Array.from({ length: 7 }, (_, index) => ({ text: String(index) })));
      for (let index = 0; index < 6; index += 1) {
        expect(await ask(`picture ${index}`, [picture()])).toBe(String(index));
      }
      expect(await ask('no picture')).toBe('6');
      expect(breaks()).toHaveLength(1);
      expect(refusals()).toBe(checksHistory ? 1 : 0);
    });

    it('a compaction in the middle of a Turn, with the context in full after it', async () => {
      await open([
        ...SETTLED,
        LOOK,
        { ...LOOK, inputTokens: NEARLY_FULL },
        LOOK,
        { text: '2' },
        { text: '3' },
      ]);
      await settle();
      expect(await ask('second')).toBe('2');
      expect(await ask('third')).toBe('3');
      expectSummarizedWithoutState();
      expect(breaks()).toEqual([5]);
      expect(refusals()).toBeLessThanOrEqual(checksHistory ? 1 : 0);
    });

    it('a compaction between two Turns: no call of its own, and the next Turn starts with the context in full', async () => {
      await open([
        ...SETTLED,
        LOOK,
        { text: '2', inputTokens: NEARLY_FULL },
        { text: '3' },
        { text: '4' },
      ]);
      await settle();
      expect(await ask('second')).toBe('2');
      expect(model.requests.filter((request) => !isSummaryRequest(request))).toHaveLength(4);
      expect(await ask('third')).toBe('3');
      expect(await ask('fourth')).toBe('4');
      expectSummarizedWithoutState();
      expect(breaks()).toEqual([5]);
      expect(refusals()).toBeLessThanOrEqual(checksHistory ? 1 : 0);
    });

    it('a call that was too long, asked again after a compaction', async () => {
      await open([...SETTLED, LOOK, { error: TOO_LONG }, { text: '2' }, { text: '3' }]);
      await settle();
      expect(await ask('second')).toBe('2');
      expect(await ask('third')).toBe('3');
      expectSummarizedWithoutState();
      expect(refusals()).toBeLessThanOrEqual(checksHistory ? 1 : 0);
    });

    it('what the person may read became less: nothing of the earlier state is sent any more', async () => {
      await open([LOOK, { text: '1' }, { text: '2' }, LOOK, { text: '3' }, { text: '4' }]);
      await ask('first');
      expect(last()).toContain('fact-40');
      state = { tasks: [{ taskId: 't-1', status: 'running' }], visibilityKey: 'key-2' };
      await restart();
      expect(await ask('second')).toBe('2');
      expect(await ask('third')).toBe('3');
      await restart();
      expect(await ask('fourth')).toBe('4');
      for (const request of model.requests.slice(2)) expect(text(request)).not.toContain('fact-');
      expect(breaks()).toEqual([3]);
      // The reasoning went with it, so the call is not refused first.
      expect(refusals()).toBe(0);
      expect(cuts()).toEqual([{ reason: 'visibility' }]);
      expect(text(model.requests[2])).not.toMatch(/signature-|encrypted-|reasoning \d/);
    });

    it.each([
      ['before the first run of the new process', NEARLY_FULL, 10],
      ['later', 10, NEARLY_FULL],
    ])(
      'what the person may read became less, and a compaction %s: no reasoning from before in it',
      async (_when, before, after) => {
        const second = { text: '2', inputTokens: before };
        await open([...SETTLED, LOOK, second, { text: '3', inputTokens: after }, { text: '4' }]);
        await settle();
        // What is due after the second Turn is left for the next one to start with.
        session?.setAutoCompactionEnabled(false);
        await ask('second');
        state = { tasks: [{ taskId: 't-1', status: 'running' }], visibilityKey: 'key-2' };
        await restart();
        expect(await ask('third')).toBe('3');
        expect(await ask('fourth')).toBe('4');
        expect(summaries().length).toBeGreaterThan(0);
        for (const summary of summaries()) {
          expect(text(summary)).not.toMatch(/fact-\d|reasoning [1-4]\b/);
        }
      },
    );

    // `compaction-fit.ts` picks what is kept before the state is taken out, and cuts after it.
    it('what the person may read became less, and a compaction too long for the model: no state from before in it', async () => {
      const replies = ['0', '1', '2'].map((said) => ({ text: said }));
      await open([...replies, { text: '3', inputTokens: NEARLY_FULL }, { text: '4' }]);
      session?.setAutoCompactionEnabled(false);
      for (let index = 0; index < 4; index += 1) {
        state = { ...facts(40 + index), visibilityKey: 'key-1' };
        await ask(`question ${index} ${'word '.repeat(100_000)}`);
      }
      state = { tasks: [{ taskId: 't-1', status: 'running' }], visibilityKey: 'key-2' };
      await restart();
      expect(await ask('last')).toBe('4');
      const [summary] = summaries().map(text);
      expect(summary).toContain('question 3');
      expect(summary).toMatch(/\d+ characters left out/);
      expect(summary).not.toMatch(/fact-\d|entry context|reasoning [1-4]\b/);
      expect(last()).not.toMatch(/fact-\d|reasoning [1-4]\b/);
    });

    it('a kernel that gives no key: every new process is taken for a change', async () => {
      state = facts(40);
      await open([{ text: '1' }, { text: '2' }, { text: '3' }]);
      await ask('first');
      expect(last()).toContain('fact-40');
      state = { tasks: [{ taskId: 't-1', status: 'running' }] };
      await restart();
      expect(await ask('second')).toBe('2');
      expect(await ask('third')).toBe('3');
      for (const request of model.requests.slice(1)) expect(text(request)).not.toContain('fact-');
      expect(breaks()).toEqual([2]);
      expect(refusals()).toBe(0);
    });

    it('a conversation of the version before, whose state was never written into it', async () => {
      model = await startFakeModel(protocol.api, [{ text: '1' }, LOOK, { text: '2' }], {
        checksHistory,
      });
      const manager = SessionManager.create(dir, dir);
      const usage = {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      manager.appendMessage({ role: 'user', content: 'before', timestamp: 1 });
      manager.appendMessage({
        role: 'assistant',
        content: [
          ...(checksHistory
            ? [{ type: 'thinking' as const, thinking: '', thinkingSignature: 'signature-old' }]
            : []),
          ...(protocol.api === 'openai-completions'
            ? [
                {
                  type: 'thinking' as const,
                  thinking: 'reasoning old',
                  thinkingSignature: 'reasoning_content',
                },
              ]
            : []),
          { type: 'text', text: 'ANSWERED BEFORE' },
        ],
        api: protocol.api,
        provider: 'fake',
        model: 'fake-model',
        usage,
        stopReason: 'stop',
        timestamp: 2,
      });
      await start(manager);
      expect(await ask('first')).toBe('1');
      expect(await ask('second')).toBe('2');
      expect(last()).toContain('ANSWERED BEFORE');
      expect(breaks()).toEqual([]);
      expect(refusals()).toBe(checksHistory ? 1 : 0);
    });
  });

  // Its state is kept in the process, not in the session file (legacy 1194).
  describe('interactive mode', () => {
    beforeEach(() => {
      process.env.NEXTTIME_MODE = 'interactive';
    });

    afterEach(() => {
      const file = readFileSync(String(session?.sessionManager.getSessionFile()), 'utf8');
      expect(file).toContain('first');
      expect(file).not.toMatch(STATE);
    });

    it('never breaks it, whatever changes in the live context, in a Turn and between Turns', async () => {
      await open([LOOK, LOOK, LOOK, { text: '1' }, { text: '2' }, LOOK, { text: '3' }]);
      const tasks = (status: string) => [{ taskId: 't-1', status, summary: `RESULT ${status}` }];
      during = [
        () => {
          state = { ...facts(41), tasks: tasks('running'), visibilityKey: 'key-1' };
        },
        () => {
          state = 'unavailable';
        },
        () => {
          state = { ...facts(41), tasks: tasks('completed'), visibilityKey: 'key-1' };
        },
      ];
      expect(await ask('first')).toBe('1');
      state = { ...facts(42), visibilityKey: 'key-1' };
      expect(await ask('second')).toBe('2');
      expect(await ask('third')).toBe('3');

      expect(breaks()).toEqual([]);
      expect(refusals()).toBe(0);
      expect(cuts()).toEqual([]);
      expect(last()).toContain('RESULT completed');
      expect(last()).toContain('fact-42');
    });

    it('never breaks it for messages typed in the same millisecond, each with its own state after it', async () => {
      await open([LOOK, { text: '1' }, { text: '2' }, { text: '3' }]);
      let newest = 40;
      onRead = () => {
        newest += 1;
        state = { ...facts(newest), visibilityKey: 'key-1' };
      };
      during = [
        () => {
          // Until both are queued: pi stamps a message after it has waited for the extensions.
          const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
          const queued = [session?.steer('typed one'), session?.steer('typed two')];
          void Promise.all(queued).finally(() => clock.mockRestore());
        },
      ];
      await ask('first');
      await ask('second');

      const typed = entries().flatMap((entry) =>
        entry.type === 'message' && entry.message.role === 'user' ? [entry.message.timestamp] : [],
      );
      expect(typed[1]).toBe(typed[2]);
      expect(model.requests).toHaveLength(4);
      expect(breaks()).toEqual([]);
      expect(refusals()).toBe(0);
    });

    it('breaks it once when pi is started again on the conversation: the context in full, and no refused call', async () => {
      await open([LOOK, { text: '1' }, { text: '2' }, LOOK, { text: '3' }, { text: '4' }]);
      expect(await ask('first')).toBe('1');
      state = { ...facts(41), visibilityKey: 'key-1' };
      expect(await ask('second')).toBe('2');
      await restart();
      expect(await ask('third')).toBe('3');
      expect(await ask('fourth')).toBe('4');

      expect(breaks()).toEqual([4]);
      expect(refusals()).toBe(0);
      expect(cuts()).toEqual([{ reason: 'resumed' }]);
      expect(last().split(`## ${INTERACTIVE_TITLE}`)).toHaveLength(2);
      expect(last()).toContain('Written in full again');
      expect(last()).toContain('fact-41');
    });

    it('breaks it once when the person may read less: nothing of the earlier state is sent any more', async () => {
      await open([LOOK, { text: '1' }, LOOK, { text: '2' }, { text: '3' }]);
      during = [
        () => undefined,
        () => {
          state = { tasks: [{ taskId: 't-1', status: 'running' }], visibilityKey: 'key-2' };
        },
      ];
      expect(await ask('first')).toBe('1');
      expect(await ask('second')).toBe('2');
      expect(await ask('third')).toBe('3');

      expect(text(model.requests[2])).toContain('fact-40');
      for (const request of model.requests.slice(3)) expect(text(request)).not.toMatch(/fact-\d/);
      expect(last()).toContain('t-1');
      expect(breaks()).toEqual([4]);
      expect(refusals()).toBe(0);
      expect(cuts()).toEqual([{ reason: 'visibility' }]);
      expect(text(model.requests[3])).not.toMatch(/signature-|encrypted-|reasoning \d/);
    });

    it('breaks it once when the Handle is refused: nothing read with it is sent any more', async () => {
      await open([LOOK, { text: '1' }, LOOK, { text: '2' }, { text: '3' }]);
      during = [
        () => undefined,
        () => {
          state = 'refused';
        },
      ];
      expect(await ask('first')).toBe('1');
      expect(await ask('second')).toBe('2');
      expect(await ask('third')).toBe('3');

      expect(text(model.requests[2])).toContain('fact-40');
      for (const request of model.requests.slice(3)) expect(text(request)).not.toMatch(STATE);
      expect(text(model.requests[3])).not.toMatch(/signature-|encrypted-|reasoning \d/);
      expect(breaks()).toEqual([4]);
      expect(refusals()).toBe(0);
      expect(cuts()).toEqual([{ reason: 'visibility' }]);
    });

    it('leaves out the reasoning from before pi was started again, the kernel out of reach too', async () => {
      await open([LOOK, { text: '1' }, { text: '2' }, { text: '3' }]);
      expect(await ask('first')).toBe('1');
      await restart();
      const known = state;
      state = 'unavailable';
      expect(await ask('second')).toBe('2');
      state = known;
      expect(await ask('third')).toBe('3');

      expect(text(model.requests[2])).not.toMatch(/signature-|encrypted-|reasoning \d/);
      expect(refusals()).toBe(0);
      expect(last()).toContain('fact-40');
    });

    it('the summary of a branch that is left is made without its reasoning', async () => {
      await open([{ text: '1' }, LOOK, { text: '2' }, { text: '3' }]);
      expect(await ask('first')).toBe('1');
      const answered = entries().at(-1)?.id ?? '';
      expect(await ask('the way not taken')).toBe('2');
      await session?.navigateTree(answered, { summarize: true });
      const [summary] = summaries();
      expect(text(summary)).toContain('the way not taken');
      expect(text(summary)).not.toMatch(/signature-|encrypted-|reasoning \d/);
      expect(await ask('third')).toBe('3');
    });

    it.each<[string, FakeModelReply[]]>([
      ['in the middle of a Turn', [{ ...LOOK, inputTokens: NEARLY_FULL }, LOOK, { text: '2' }]],
      ['between two Turns', [LOOK, { text: '2', inputTokens: NEARLY_FULL }]],
      ['for a call that was too long', [LOOK, { error: TOO_LONG }, { text: '2' }]],
    ])(
      'breaks it once for a compaction %s, with the context in full after it',
      async (_when, replies) => {
        await open([...SETTLED, ...replies, { text: '3' }, { text: '4' }]);
        await settle();
        expect(await ask('first')).toBe('2');
        expect(await ask('second')).toBe('3');
        expect(await ask('third')).toBe('4');
        expectSummarizedWithoutState();
        expect(breaks()).toHaveLength(1);
        expect(refusals()).toBeLessThanOrEqual(checksHistory ? 1 : 0);
      },
    );

    it('back to an earlier point of the conversation: what was sent up to there is repeated as it was', async () => {
      await open([LOOK, { text: '1' }, { text: '2' }, { text: '3' }]);
      expect(await ask('first')).toBe('1');
      const answered = entries().at(-1)?.id ?? '';
      state = { ...facts(41), visibilityKey: 'key-1' };
      expect(await ask('the way not taken')).toBe('2');
      await session?.navigateTree(answered, {});
      expect(await ask('third')).toBe('3');

      const [, before, , after] = model.requests.map(promptParts);
      expect(after?.slice(0, before?.length)).toEqual(before);
      expect(last()).not.toContain('the way not taken');
      expect(last()).toContain('fact-41');
      expect(refusals()).toBe(0);
      expect(cuts()).toEqual([]);
    });
  });

  // pi keeps a queued message for the next run when a run is stopped (legacy 1191, pi seat).
  it.each([
    ['while the state is read for it', 'read'],
    ['as soon as the compaction has ended', 'compaction_end'],
  ])(
    'a Turn stopped before the too long call is asked again, %s, leaves no state behind for the next',
    async (_label, at) => {
      await open([...SETTLED, LOOK, { error: TOO_LONG }, { text: '3' }, { text: '4' }]);
      await settle();
      let stopped = false;
      const stop = () => {
        if (stopped || !entries().some(({ type }) => type === 'compaction')) return;
        stopped = true;
        state = { ...facts(41), visibilityKey: 'key-1' };
        void session?.abort();
      };
      if (at === 'read') onRead = stop;
      else
        session?.subscribe((event) => {
          if (event.type === 'compaction_end') stop();
        });
      await ask('second');
      expect(stopped).toBe(true);

      state = { ...facts(42), visibilityKey: 'key-1' };
      await ask('third');
      const request = last();
      const newest = request.slice(request.lastIndexOf(`## ${TITLE}`));
      expect(newest).toContain('fact-42');
      expect(request.slice(request.indexOf('third')).split(`## ${TITLE}`)).toHaveLength(2);
    },
  );

  it('a 400 for another reason is not asked again, and the reasoning stays', async () => {
    const unpaid = { error: 'Your credit balance is too low' };
    await open([LOOK, { text: '1' }, unpaid, unpaid, { text: '4' }]);
    await ask('first');
    expect(await ask('second')).toContain('credit balance');
    expect(await ask('third')).toContain('credit balance');
    expect(await ask('fourth')).toBe('4');
    expect(model.requests).toHaveLength(5);
    expect(breaks()).toEqual([]);
    expect(cuts()).toEqual([]);
    if (checksHistory) {
      expect(logSpy.mock.calls.flat()).toContain(
        'nexttime-entry check=reasoning_cut result=not_recognized status=400',
      );
    }
  });

  it('a call that is still too long after the compaction ends the Turn, and the reasoning stays', async () => {
    await open([...SETTLED, LOOK, { error: TOO_LONG }, { error: TOO_LONG }, { text: '3' }]);
    await settle();
    expect(await ask('second')).toContain('too long');
    const calls = model.requests.filter((request) => !isSummaryRequest(request)).length;
    expect(calls - refusals()).toBe(5);
    expect(await ask('third')).toBe('3');
  });
});
