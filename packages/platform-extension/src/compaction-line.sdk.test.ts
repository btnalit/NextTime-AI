import { mkdtempSync, rmSync } from 'node:fs';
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

/** The container's compaction settings for a model that takes `contextWindow` tokens. */
function platformSettings(contextWindow: number, line?: number) {
  const model = {
    id: 'fake-model',
    contextWindow,
    compactAtTokens: compactAtTokens(contextWindow, line),
  };
  const modelsJson = JSON.stringify({ providers: { fake: { models: [model] } } });
  return { modelOverrides: compactionOverrides(modelsJson) };
}

describe('where a conversation is compacted', () => {
  let kernel: FakeKernel;
  let model: FakeModel;
  let session: AgentSession | undefined;
  let dir: string;
  let savedEnv: Record<string, string | undefined>;
  let logSpy: MockInstance;
  let turn: number;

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
    options: { compaction?: Record<string, unknown>; counts?: boolean } = {},
  ): Promise<void> {
    model = await startFakeModel(
      'openai-completions',
      replies,
      options.counts ? { contextWindow } : {},
    );
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const baseUrl = `${model.url}/v1`;
    modelRuntime.registerProvider('fake', {
      baseUrl,
      // Synthetic: the fake endpoint never checks it.
      apiKey: 'synthetic-test-key',
      api: 'openai-completions',
      models: [
        {
          id: 'fake-model',
          name: 'Fake model',
          api: 'openai-completions',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow,
          maxTokens: 1_024,
          baseUrl,
        },
      ],
    });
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
  async function ask(): Promise<boolean> {
    turn += 1;
    await session?.prompt(`<!--nexttime:turn_id=turn-${turn}-->\nquestion ${turn}`);
    const last = session?.messages.findLast(({ role }) => role === 'assistant');
    return last?.role === 'assistant' && last.stopReason === 'stop';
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
    // Three results of about 12,000 tokens each, under a line of 40,000.
    kernel.setHandler('get_object', () => ({
      ok: true as const,
      result: { id: 'obj-1', note: 'n'.repeat(48_000) },
    }));
    await open([LOOK, LOOK, LOOK, { text: 'done' }, { text: 'next' }], 1_000_000, {
      counts: true,
      compaction: platformSettings(1_000_000, 40_000),
    });
    expect(await ask()).toBe(true);
    expect(requests()).toMatch(/^\.{3}S+\.$/);
    expect(await ask()).toBe(true);
    expect(requests()).toMatch(/^\.{3}S+\.{2}$/);
  });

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
