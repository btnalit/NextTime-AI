import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import platformExtension, { ADMIN_TOOL_CAPABILITY_NAMES, VERSION } from './index.js';
import { startFakeKernel } from './test-support/fake-kernel.js';

/**
 * Env-driven activation contract (S1.6 deliverable): `NEXTTIME_MODE` gates everything else. These
 * tests never construct a real pi session — a minimal fake `ExtensionAPI` is enough, since
 * `platformExtension()` either throws before touching `pi` at all (invalid/unimplemented mode, or
 * a missing required env var) or, for `entry` mode, only calls `pi.on(...)`/`pi.registerTool(...)`
 * (exercised more thoroughly in modes/entry.test.ts and the real-SDK test).
 */

// An agent container's CAPABILITY_HANDLE is only the `source-bound` marker (@nexttime/shared
// handle-binding.ts) — entry / worker mode never read it.
const REQUIRED_ENTRY_ENV = {
  NEXTTIME_MODE: 'entry',
  KERNEL_URL: 'http://127.0.0.1:1',
  WORKSPACE_ID: 'ws-1',
} as const;

/** S11 AA4c-2: an admin agent's container, started with the same variables as an entry one. */
const REQUIRED_ADMIN_ENV = {
  NEXTTIME_MODE: 'admin',
  KERNEL_URL: 'http://127.0.0.1:1',
  WORKSPACE_ID: 'ws-1',
} as const;

const REQUIRED_WORKER_ENV = {
  NEXTTIME_MODE: 'worker',
  KERNEL_URL: 'http://127.0.0.1:1',
  WORKSPACE_ID: 'ws-1',
  TASK_ID: 'task-1',
} as const;

/** Shaped like a Handle but synthetic — the same allowlisted fixture the kernel's redaction tests
 *  use (.gitleaks.toml: signature segment is base64 of "signature-bytes-here"). */
const SYNTHETIC_HANDLE_SHAPED =
  'eyJhbGciOiJFZERTQSJ9.eyJ3cyI6IndzMSIsIm9ibyI6InAxIn0.c2lnbmF0dXJlLWJ5dGVzLWhlcmU';

const REQUIRED_INTERACTIVE_ENV = {
  NEXTTIME_MODE: 'interactive',
  KERNEL_URL: 'http://127.0.0.1:1',
  CAPABILITY_HANDLE: 'test-handle',
} as const;

const ENV_KEYS = [
  ...new Set([
    ...Object.keys(REQUIRED_ENTRY_ENV),
    ...Object.keys(REQUIRED_WORKER_ENV),
    ...Object.keys(REQUIRED_INTERACTIVE_ENV),
    'NEXTTIME_TURN_ID',
    'NEXTTIME_CORRELATION_ID',
    'NEXTTIME_PI_MODELS',
  ]),
] as const;

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function fakePi(): ExtensionAPI {
  return {
    on: vi.fn(),
    registerTool: vi.fn(),
    getAllTools: vi.fn(() => []),
    appendEntry: vi.fn(),
  } as unknown as ExtensionAPI;
}

describe('@nexttime/platform-extension', () => {
  it('exposes a semantic version', () => {
    expect(VERSION).toBe('0.1.0');
  });
});

describe('platformExtension() activation', () => {
  // `entrypoint.sh` sets the variable in every agent container; model-address.test.ts has the rest.
  it.each([
    ['entry', true, REQUIRED_ENTRY_ENV],
    ['admin', true, REQUIRED_ADMIN_ENV],
    ['worker', true, REQUIRED_WORKER_ENV],
    ['interactive', false, REQUIRED_INTERACTIVE_ENV],
  ])('%s mode checks where each model request goes: %s', (_, checks, env) => {
    const subscriptions = (extra: Record<string, string>) => {
      Object.assign(process.env, env, extra);
      const pi = fakePi();
      platformExtension(pi);
      return vi
        .mocked(pi.on)
        .mock.calls.filter(([event]) => (event as string) === 'before_provider_headers').length;
    };
    const without = subscriptions({});
    expect(subscriptions({ NEXTTIME_PI_MODELS: '/opt/nexttime/models.json' }) - without).toBe(
      checks ? 1 : 0,
    );
  });

  it('throws when NEXTTIME_MODE is unset', () => {
    expect(() => platformExtension(fakePi())).toThrow(/NEXTTIME_MODE/);
  });

  it('throws when NEXTTIME_MODE is not one of entry/worker/interactive', () => {
    process.env.NEXTTIME_MODE = 'bogus';
    expect(() => platformExtension(fakePi())).toThrow(/NEXTTIME_MODE/);
  });

  it('does not touch pi at all for an invalid mode', () => {
    const pi = fakePi();
    process.env.NEXTTIME_MODE = 'bogus';
    expect(() => platformExtension(pi)).toThrow();
    expect(pi.on).not.toHaveBeenCalled();
    expect(pi.registerTool).not.toHaveBeenCalled();
  });

  for (const missing of ['KERNEL_URL', 'WORKSPACE_ID'] as const) {
    it(`throws a clear error when ${missing} is missing in entry mode`, () => {
      for (const [key, value] of Object.entries(REQUIRED_ENTRY_ENV)) {
        if (key !== missing) process.env[key] = value;
      }
      expect(() => platformExtension(fakePi())).toThrow(new RegExp(missing));
    });
  }

  it('registers the entry capability tools (five S1 observe + S2) and the event handlers for entry mode with all env vars set', () => {
    for (const [key, value] of Object.entries(REQUIRED_ENTRY_ENV)) process.env[key] = value;
    const pi = fakePi();

    expect(() => platformExtension(pi)).not.toThrow();

    expect(pi.registerTool).toHaveBeenCalledTimes(34);
    const registeredNames = vi.mocked(pi.registerTool).mock.calls.map(([tool]) => tool.name);
    expect(registeredNames.slice(0, 5)).toEqual([
      'get_object',
      'traverse',
      'search',
      'explain',
      'get_task',
    ]);
    expect(registeredNames).toEqual(
      expect.arrayContaining([
        'list_facts',
        'find_workers',
        'invoke_worker',
        'request_connection',
        'propose_goal',
        'list_goals',
      ]),
    );

    const subscribedEvents = vi.mocked(pi.on).mock.calls.map(([event]) => event);
    expect(subscribedEvents).toEqual(
      expect.arrayContaining(['input', 'context', 'agent_start', 'agent_end', 'agent_settled']),
    );
  });

  it('registers admin mode, never entry mode, for NEXTTIME_MODE=admin (S11 AA4c-2)', () => {
    for (const [key, value] of Object.entries(REQUIRED_ADMIN_ENV)) process.env[key] = value;
    const pi = fakePi();

    expect(() => platformExtension(pi)).not.toThrow();

    const registeredNames = vi.mocked(pi.registerTool).mock.calls.map(([tool]) => tool.name);
    expect(registeredNames).toEqual([...ADMIN_TOOL_CAPABILITY_NAMES]);
    // S11 AA5a-1: its trial runs; still none of the entry agent's own.
    expect(registeredNames).toEqual(
      expect.arrayContaining(['invoke_worker', 'request_connection']),
    );
    expect(registeredNames).not.toContain('report_turn');
    expect(registeredNames).not.toContain('propose_goal');
    const subscribedEvents = vi.mocked(pi.on).mock.calls.map(([event]) => event);
    // No `turn_end` hook (entry mode's live context, `get_entry_context`) and no `agent_settled`
    // hook (its `report_turn`): the admin agent's Handle carries neither.
    expect(subscribedEvents).not.toContain('turn_end');
    expect(subscribedEvents).not.toContain('agent_settled');
    expect(subscribedEvents).toEqual(
      expect.arrayContaining(['session_start', 'input', 'before_agent_start']),
    );
  });

  it('accepts an empty NEXTTIME_TURN_ID as "no seed" rather than throwing', () => {
    for (const [key, value] of Object.entries(REQUIRED_ENTRY_ENV)) process.env[key] = value;
    process.env.NEXTTIME_TURN_ID = '';
    expect(() => platformExtension(fakePi())).not.toThrow();
  });

  for (const missing of ['KERNEL_URL', 'WORKSPACE_ID', 'TASK_ID'] as const) {
    it(`throws a clear error when ${missing} is missing in worker mode`, () => {
      for (const [key, value] of Object.entries(REQUIRED_WORKER_ENV)) {
        if (key !== missing) process.env[key] = value;
      }
      expect(() => platformExtension(fakePi())).toThrow(new RegExp(missing));
    });
  }

  it('registers the report_result tool and the worker-mode event handlers with all env vars set', () => {
    for (const [key, value] of Object.entries(REQUIRED_WORKER_ENV)) process.env[key] = value;
    const pi = fakePi();

    expect(() => platformExtension(pi)).not.toThrow();

    // Gate tools (list_allowed_operations) register asynchronously inside session_start — only
    // report_result is registered synchronously by platformExtension() itself.
    expect(pi.registerTool).toHaveBeenCalledTimes(1);
    const [tool] = vi.mocked(pi.registerTool).mock.calls[0] ?? [];
    expect(tool?.name).toBe('report_result');

    const subscribedEvents = vi.mocked(pi.on).mock.calls.map(([event]) => event);
    expect(subscribedEvents).toEqual(
      expect.arrayContaining(['session_start', 'context', 'agent_end', 'agent_settled']),
    );
  });

  // Source binding: an agent container presents no credential — the kernel takes the Handle bound
  // to its address and refuses a request from the workers network that carries one. Whatever
  // CAPABILITY_HANDLE holds (here a synthetic Handle-shaped string) never leaves the process;
  // interactive mode, outside the platform, still presents its own Handle as a bearer.
  for (const [mode, env] of [
    ['entry', REQUIRED_ENTRY_ENV],
    ['admin', REQUIRED_ADMIN_ENV],
    ['worker', REQUIRED_WORKER_ENV],
    ['interactive', REQUIRED_INTERACTIVE_ENV],
  ] as const) {
    it(`${mode} mode: ${mode === 'interactive' ? 'presents CAPABILITY_HANDLE as a bearer' : 'sends no Authorization header, whatever CAPABILITY_HANDLE holds'}`, async () => {
      const kernel = await startFakeKernel();
      try {
        kernel.setHandler('list_allowed_operations', () => ({ ok: true, result: { items: [] } }));
        for (const [key, value] of Object.entries(env)) process.env[key] = value;
        process.env.KERNEL_URL = kernel.url;
        process.env.CAPABILITY_HANDLE = SYNTHETIC_HANDLE_SHAPED;
        const pi = { ...fakePi(), sendUserMessage: vi.fn() } as unknown as ExtensionAPI;
        platformExtension(pi);
        const sessionStart = vi
          .mocked(pi.on)
          .mock.calls.find(([event]) => (event as string) === 'session_start')?.[1] as
          | ((event: unknown, ctx: unknown) => Promise<void>)
          | undefined;
        await sessionStart?.({}, { hasUI: false, ui: { notify: vi.fn() } });
        expect(kernel.requests.map((r) => r.capability)).toEqual(['list_allowed_operations']);
        expect(kernel.requests[0]?.authorization).toBe(
          mode === 'interactive' ? `Bearer ${SYNTHETIC_HANDLE_SHAPED}` : undefined,
        );
      } finally {
        await kernel.close();
      }
    });
  }

  // Leftover 87: a Worker run's kernel calls carry the id it inherited from its delegating call.
  it('worker mode sends NEXTTIME_CORRELATION_ID as x-correlation-id on its kernel calls', async () => {
    const kernel = await startFakeKernel();
    try {
      kernel.setHandler('list_allowed_operations', () => ({ ok: true, result: { items: [] } }));
      for (const [key, value] of Object.entries(REQUIRED_WORKER_ENV)) process.env[key] = value;
      process.env.KERNEL_URL = kernel.url;
      process.env.NEXTTIME_CORRELATION_ID = '7f0c7c1e-8a44-4b6b-9f59-1b7bbcf0a3d2';
      const pi = { ...fakePi(), sendUserMessage: vi.fn() } as unknown as ExtensionAPI;
      platformExtension(pi);
      const sessionStart = vi
        .mocked(pi.on)
        .mock.calls.find(([event]) => (event as string) === 'session_start')?.[1] as
        | ((event: unknown, ctx: unknown) => Promise<void>)
        | undefined;
      await sessionStart?.({}, { hasUI: false, ui: { notify: vi.fn() } });
      expect(kernel.requests.map((r) => r.correlationId)).toEqual([
        '7f0c7c1e-8a44-4b6b-9f59-1b7bbcf0a3d2',
      ]);
    } finally {
      await kernel.close();
    }
  });

  // Leftover 87: the LLM hop — entry / worker model calls carry the correlation id to llm-proxy;
  // interactive mode (possibly a third-party provider) never adds it.
  it('entry mode adds the current Turn id to provider request headers; interactive mode does not subscribe', () => {
    for (const [key, value] of Object.entries(REQUIRED_ENTRY_ENV)) process.env[key] = value;
    process.env.NEXTTIME_TURN_ID = '7f0c7c1e-8a44-4b6b-9f59-1b7bbcf0a3d2';
    const pi = fakePi();
    platformExtension(pi);
    const handler = vi
      .mocked(pi.on)
      .mock.calls.find(([event]) => (event as string) === 'before_provider_headers')?.[1] as
      | ((event: { headers: Record<string, string | null> }) => void)
      | undefined;
    const headers: Record<string, string | null> = { authorization: 'Bearer x' };
    handler?.({ headers });
    expect(headers['x-correlation-id']).toBe('7f0c7c1e-8a44-4b6b-9f59-1b7bbcf0a3d2');

    for (const key of ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(REQUIRED_INTERACTIVE_ENV)) process.env[key] = value;
    const interactivePi = fakePi();
    platformExtension(interactivePi);
    const events = vi.mocked(interactivePi.on).mock.calls.map(([event]) => event as string);
    expect(events).not.toContain('before_provider_headers');
  });

  for (const missing of ['KERNEL_URL', 'CAPABILITY_HANDLE'] as const) {
    it(`throws a clear error when ${missing} is missing in interactive mode`, () => {
      for (const [key, value] of Object.entries(REQUIRED_INTERACTIVE_ENV)) {
        if (key !== missing) process.env[key] = value;
      }
      expect(() => platformExtension(fakePi())).toThrow(new RegExp(missing));
    });
  }

  it('interactive mode needs no WORKSPACE_ID (no Turn to correlate — modes/interactive.ts’s own "默认不回传")', () => {
    process.env.NEXTTIME_MODE = REQUIRED_INTERACTIVE_ENV.NEXTTIME_MODE;
    process.env.KERNEL_URL = REQUIRED_INTERACTIVE_ENV.KERNEL_URL;
    process.env.CAPABILITY_HANDLE = REQUIRED_INTERACTIVE_ENV.CAPABILITY_HANDLE;
    expect(() => platformExtension(fakePi())).not.toThrow();
  });

  it('registers the 29 capability tools (entry mode minus the two Turn-attribution tools), no turn-id/report_turn wiring, with all env vars set', () => {
    for (const [key, value] of Object.entries(REQUIRED_INTERACTIVE_ENV)) process.env[key] = value;
    const pi = fakePi();

    expect(() => platformExtension(pi)).not.toThrow();

    expect(pi.registerTool).toHaveBeenCalledTimes(29);
    const registeredNames = vi.mocked(pi.registerTool).mock.calls.map(([tool]) => tool.name);
    expect(registeredNames.slice(0, 5)).toEqual([
      'get_object',
      'traverse',
      'search',
      'explain',
      'get_task',
    ]);
    expect(registeredNames).toEqual(
      expect.arrayContaining([
        'list_facts',
        'find_workers',
        'invoke_worker',
        'request_connection',
        'propose_goal',
        'list_goals',
      ]),
    );

    const subscribedEvents = vi.mocked(pi.on).mock.calls.map(([event]) => event);
    expect(subscribedEvents).toEqual(expect.arrayContaining(['session_start', 'context']));
    expect(subscribedEvents).not.toEqual(
      expect.arrayContaining(['input', 'agent_start', 'agent_end', 'agent_settled']),
    );
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });
});
