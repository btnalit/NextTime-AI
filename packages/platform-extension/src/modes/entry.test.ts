import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { UNBOUND_SOURCE_CODE, UNBOUND_SOURCE_MESSAGE } from '@nexttime/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KernelClient } from '../kernel-client.js';
import { type FakeKernel, startFakeKernel } from '../test-support/fake-kernel.js';
import { registerEntryMode } from './entry.js';

/**
 * Contract tests against a minimal `ExtensionAPI` stub (task brief: "a direct invocation of the
 * extension against a minimal ExtensionAPI stub if driving a real pi session is impractical").
 * The stub captures every `pi.on(...)`/`pi.registerTool(...)` call so handlers can be invoked
 * directly with synthetic events — this exercises registerEntryMode's own logic (tool building,
 * turn-id correlation, context rendering, error handling) without needing a real Agent loop.
 * `entry.sdk.test.ts` covers the one thing this style of test cannot: pi's real isError wiring.
 */

// biome-ignore lint/suspicious/noExplicitAny: event/handler shapes vary per pi.on() overload.
type Handler = (...args: any[]) => any;

interface FakePi {
  api: ExtensionAPI;
  tools: Map<string, ToolDefinition>;
  handlers: Map<string, Handler>;
  appendEntryCalls: Array<{ customType: string; data: unknown }>;
  /** pi's live active tool names, in order (`getActiveTools()`). */
  active: string[];
}

/** pi built-ins as the entry runtime configures them (`deploy/worker-runtime/entrypoint.sh`
 *  `defaultTools`): all registered, all but `powershell` active. */
const BUILTIN_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell'];
const ACTIVE_BUILTINS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];

/**
 * Models the pi 0.87.1 tool-registry semantics the projection relies on
 * (`dist/core/agent-session.js` `_refreshToolRegistry` / `setActiveToolsByName`,
 * `dist/core/extensions/loader.js` `registerTool`): registering a name new to the registry activates
 * it, re-registering an existing name replaces its definition and keeps its active state,
 * `setActiveTools` replaces the whole active set and ignores unknown names, there is no unregister.
 */
function createFakePi(): FakePi {
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, Handler>();
  const appendEntryCalls: Array<{ customType: string; data: unknown }> = [];
  const active: string[] = [...ACTIVE_BUILTINS];
  const isRegistered = (name: string) => BUILTIN_TOOLS.includes(name) || tools.has(name);

  const api = {
    on: vi.fn((event: string, handler: Handler) => {
      const before = handlers.get(event);
      if (event !== 'context' || before === undefined) {
        handlers.set(event, handler);
        return;
      }
      // pi runs `context` handlers in the order they were registered, each on the messages the
      // one before returned (`dist/core/extensions/runner.js` `emitContext`).
      handlers.set(event, async (contextEvent: { messages: unknown[] }, ctx: unknown) => {
        const first = await before(contextEvent, ctx);
        const second = await handler(
          { ...contextEvent, messages: first?.messages ?? contextEvent.messages },
          ctx,
        );
        return second ?? first;
      });
    }),
    registerTool: vi.fn((tool: ToolDefinition) => {
      const isNew = !isRegistered(tool.name);
      tools.set(tool.name, tool);
      if (isNew) active.push(tool.name);
    }),
    getActiveTools: vi.fn(() => [...active]),
    getAllTools: vi.fn(() => [
      ...BUILTIN_TOOLS.map((name) => ({ name, description: name, parameters: {} })),
      ...[...tools.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    ]),
    setActiveTools: vi.fn((names: string[]) => {
      active.splice(0, active.length, ...[...new Set(names)].filter(isRegistered));
    }),
    appendEntry: vi.fn((customType: string, data: unknown) => {
      appendEntryCalls.push({ customType, data });
      return 'fake-entry-id';
    }),
  } as unknown as ExtensionAPI;

  return { api, tools, handlers, appendEntryCalls, active };
}

function fakeCtx(hasUI = false): ExtensionToolContext {
  return { hasUI, ui: { notify: vi.fn() } } as unknown as ExtensionToolContext;
}

describe('registerEntryMode', () => {
  let kernel: FakeKernel;
  let fake: FakePi;
  let kernelClient: KernelClient;

  beforeEach(async () => {
    kernel = await startFakeKernel();
    fake = createFakePi();
    kernelClient = new KernelClient({ kernelUrl: kernel.url, capabilityHandle: 'h' });
    registerEntryMode(fake.api, { kernelClient, workspaceId: 'ws-1' });
  });

  afterEach(async () => {
    await kernel.close();
  });

  it('registers the five S1 observe tools first, then list_facts and the S2 entry capabilities, all from the shared registry', () => {
    expect([...fake.tools.keys()]).toEqual([
      'get_object',
      'traverse',
      'search',
      'explain',
      'get_task',
      'list_facts',
      'state_at',
      'find_operations',
      'find_workers',
      'find_procedures',
      'invoke_worker',
      'request_connection',
      'record_decision',
      'record_procedure_followed',
      'report_task_outcome',
      'propose_worker_definition',
      'propose_operation',
      'get_skill_draft_verdicts',
      'propose_skill',
      'propose_procedure',
      'propose_ontology_change',
      'propose_goal',
      'get_goal',
      'list_goals',
      'get_goal_revision',
      'list_goal_unresolved_actions',
      'find_goal_precedents',
      'propose_trigger',
      'list_triggers',
      'get_trigger',
      'list_trigger_runs',
      'list_chat_attachments',
      'get_attachment',
      'read_attachment',
    ]);
    const getObject = fake.tools.get('get_object');
    expect(getObject?.description).toContain('Object');
    expect(getObject?.parameters).toMatchObject({ type: 'object' });
    // Never exposed raw: the extension calls these itself, and observe_operation is reached only
    // through the projected <gate>.<op> tools (session_start test below).
    expect(fake.tools.has('get_entry_context')).toBe(false);
    expect(fake.tools.has('report_turn')).toBe(false);
    expect(fake.tools.has('observe_operation')).toBe(false);
    expect(fake.tools.has('request_action')).toBe(false);
    // S11 GO5e: the agent proposes a goal; the person confirms and runs it in the console. None of
    // the human-channel goal operations is a tool.
    for (const operation of [
      'confirm_goal',
      'reject_goal',
      'pause_goal',
      'resume_goal',
      'cancel_goal',
      'revise_goal',
      'release_goal_hold',
      'end_goal',
      'confirm_goal_acceptance',
      'reconcile_goal_action',
    ]) {
      expect(fake.tools.has(operation)).toBe(false);
    }
  });

  it('S11 GO5e: propose_goal takes an object schema and sends the plan to the kernel as the model wrote it', async () => {
    const tool = fake.tools.get('propose_goal');
    expect(tool?.parameters).toMatchObject({ type: 'object' });
    expect(tool?.description).toContain('One delegated task stays invoke_worker');
    kernel.setHandler('propose_goal', () => ({
      ok: true,
      result: { goalRunId: 'g-1', status: 'proposed', revision: 1, changed: true, hints: [] },
    }));
    const params = {
      statement: 'Restart the web tier and check it comes back',
      plan: {
        steps: [
          {
            key: 'restart',
            worker: { definitionId: '11111111-1111-4111-8111-111111111111', version: 2 },
            input: 'Restart the web tier',
          },
        ],
        acceptance: [{ kind: 'requester_confirm', key: 'looks-right', prompt: 'Is the site up?' }],
      },
      budget: { maxTokens: 200000, maxSteps: 3, maxRevisions: 1, maxWallClockSeconds: 3600 },
      idempotencyKey: 'restart-web-2026-10-23',
    };
    if (!tool) throw new Error('propose_goal is not registered');
    const result = await tool.execute('call-1', params, undefined, undefined, fakeCtx());
    expect(kernel.requests.at(-1)).toMatchObject({ capability: 'propose_goal', params });
    expect(result.details).toMatchObject({ goalRunId: 'g-1', status: 'proposed' });
  });

  it('session_start projects only observe-class allowed Operations as <gate>.<op> tools that call observe_operation', async () => {
    kernel.setHandler('list_allowed_operations', () => ({
      ok: true,
      result: {
        items: [
          {
            gatekeeperId: 'gk-1',
            gateName: 'accept_s2_api',
            name: 'stock.get',
            operation: { mode: 'observe', params_schema: { type: 'object', properties: {} } },
          },
          {
            gatekeeperId: 'gk-2',
            gateName: 'docker',
            name: 'container.restart',
            operation: { mode: 'execute', params_schema: { type: 'object' } },
          },
        ],
      },
    }));
    kernel.setHandler('observe_operation', (request) => ({
      ok: true,
      result: { status: 'ok', data: { echo: request.params }, observedFactCount: 0 },
    }));
    const sessionStart = fake.handlers.get('session_start');
    if (!sessionStart) throw new Error('session_start handler not registered');

    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx());

    expect(fake.tools.has('accept_s2_api_stock_get')).toBe(true);
    expect(fake.tools.has('docker_container_restart')).toBe(false);
    const tool = fake.tools.get('accept_s2_api_stock_get');
    if (!tool) throw new Error('projected observe tool missing');
    expect(tool.label).toBe('accept_s2_api.stock.get');

    const result = await tool.execute('call-1', { symbol: 'X' }, undefined, undefined, fakeCtx());
    const observeCall = kernel.requests.find((r) => r.capability === 'observe_operation');
    expect(observeCall?.params).toEqual({
      gatekeeperId: 'gk-1',
      operation: 'stock.get',
      params: { symbol: 'X' },
    });
    expect(kernel.requests.some((r) => r.capability === 'request_action')).toBe(false);
    expect(result.details).toMatchObject({ status: 'ok' });
  });

  it('session_start degrades to zero gate tools when list_allowed_operations fails', async () => {
    kernel.setHandler('list_allowed_operations', () => ({
      ok: false,
      error: { code: 'forbidden', message: 'nope' },
    }));
    const before = fake.tools.size;
    const sessionStart = fake.handlers.get('session_start');
    if (!sessionStart) throw new Error('session_start handler not registered');
    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx());
    expect(fake.tools.size).toBe(before);
  });

  it('a tool execute() calls the kernel and returns the result as content/details on success', async () => {
    kernel.setHandler('get_object', () => ({
      ok: true,
      result: { objectId: 'obj-1', kind: 'Host' },
    }));
    const tool = fake.tools.get('get_object');
    if (!tool) throw new Error('get_object tool not registered');

    const result = await tool.execute(
      'call-1',
      { objectId: 'obj-1' },
      undefined,
      undefined,
      fakeCtx(),
    );

    expect(result.details).toEqual({ objectId: 'obj-1', kind: 'Host' });
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ objectId: 'obj-1', kind: 'Host' }, null, 2) },
    ]);
    expect(kernel.requests[0]?.params).toEqual({ objectId: 'obj-1' });
  });

  it('invoke_worker defaults wait to false when the caller omits it (lane-6 review P2-4, still true after the fix)', async () => {
    kernel.setHandler('invoke_worker', () => ({
      ok: true,
      result: { taskId: 'task-1', workerRunId: 'run-1' },
    }));
    const tool = fake.tools.get('invoke_worker');
    if (!tool) throw new Error('invoke_worker tool not registered');

    await tool.execute(
      'call-1',
      { definitionId: 'def-1', version: 1, input: {} },
      undefined,
      undefined,
      fakeCtx(),
    );

    const invokeCall = kernel.requests.find((r) => r.capability === 'invoke_worker');
    expect(invokeCall?.params).toMatchObject({ wait: false });
  });

  it('invoke_worker forces wait:false when the caller explicitly asks for wait:false', async () => {
    kernel.setHandler('invoke_worker', () => ({
      ok: true,
      result: { taskId: 'task-1', workerRunId: 'run-1' },
    }));
    const tool = fake.tools.get('invoke_worker');
    if (!tool) throw new Error('invoke_worker tool not registered');

    await tool.execute(
      'call-1',
      { definitionId: 'def-1', version: 1, input: {}, wait: false },
      undefined,
      undefined,
      fakeCtx(),
    );

    const invokeCall = kernel.requests.find((r) => r.capability === 'invoke_worker');
    expect(invokeCall?.params).toMatchObject({ wait: false });
  });

  // R-54 (2026-10-02 review): phase 1 alone (Task + Worker spawn) may take up to the kernel's
  // 30s spawn budget, the same as the client's flat default — so a wait:false call now gets a
  // per-call timeout of spawn budget + headroom too, not the flat default.
  it('invoke_worker wait:false still gets a per-call timeout covering the kernel spawn budget (30s) + 10s headroom', async () => {
    kernel.setHandler('invoke_worker', () => ({
      ok: true,
      result: { taskId: 'task-1', workerRunId: 'run-1', status: 'running' },
    }));
    const tool = fake.tools.get('invoke_worker');
    if (!tool) throw new Error('invoke_worker tool not registered');
    const callSpy = vi.spyOn(kernelClient, 'call');

    await tool.execute(
      'call-1',
      { definitionId: 'def-1', version: 1, input: {} },
      undefined,
      undefined,
      fakeCtx(),
    );

    expect(callSpy).toHaveBeenCalledWith('invoke_worker', expect.anything(), undefined, 40_000);
  });

  it('invoke_worker passes a caller idempotencyKey through unmodified', async () => {
    kernel.setHandler('invoke_worker', () => ({
      ok: true,
      result: { taskId: 'task-1', workerRunId: 'run-1', status: 'running' },
    }));
    const tool = fake.tools.get('invoke_worker');
    if (!tool) throw new Error('invoke_worker tool not registered');

    await tool.execute(
      'call-1',
      { definitionId: 'def-1', version: 1, input: {}, idempotencyKey: 'retry-of-call-7' },
      undefined,
      undefined,
      fakeCtx(),
    );

    const invokeCall = kernel.requests.find((r) => r.capability === 'invoke_worker');
    expect(invokeCall?.params).toMatchObject({ idempotencyKey: 'retry-of-call-7', wait: false });
  });

  it('invoke_worker honours an explicit wait:true, with a per-call timeout computed to outlast the kernel wait', async () => {
    kernel.setHandler('invoke_worker', () => ({
      ok: true,
      result: { taskId: 'task-1', workerRunId: 'run-1', status: 'completed' },
    }));
    const tool = fake.tools.get('invoke_worker');
    if (!tool) throw new Error('invoke_worker tool not registered');
    const callSpy = vi.spyOn(kernelClient, 'call');

    await tool.execute(
      'call-1',
      { definitionId: 'def-1', version: 1, input: {}, wait: true, timeout: 45 },
      undefined,
      undefined,
      fakeCtx(),
    );

    const invokeCall = kernel.requests.find((r) => r.capability === 'invoke_worker');
    expect(invokeCall?.params).toEqual({
      definitionId: 'def-1',
      version: 1,
      input: {},
      wait: true,
      timeout: 45,
    });
    // The 30s spawn budget + 45s (unclamped, below the 90s max) + the 10s headroom.
    expect(callSpy).toHaveBeenCalledWith('invoke_worker', expect.anything(), undefined, 85_000);
  });

  it('invoke_worker wait:true with no explicit timeout is treated as the max (90s) for the computed client timeout', async () => {
    kernel.setHandler('invoke_worker', () => ({
      ok: true,
      result: { taskId: 'task-1', workerRunId: 'run-1', status: 'running' },
    }));
    const tool = fake.tools.get('invoke_worker');
    if (!tool) throw new Error('invoke_worker tool not registered');
    const callSpy = vi.spyOn(kernelClient, 'call');

    await tool.execute(
      'call-1',
      { definitionId: 'def-1', version: 1, input: {}, wait: true },
      undefined,
      undefined,
      fakeCtx(),
    );

    expect(callSpy).toHaveBeenCalledWith('invoke_worker', expect.anything(), undefined, 130_000);
  });

  it('invoke_worker wait:true clamps a caller timeout above the max down to 90s for the computed client timeout', async () => {
    kernel.setHandler('invoke_worker', () => ({
      ok: true,
      result: { taskId: 'task-1', workerRunId: 'run-1', status: 'running' },
    }));
    const tool = fake.tools.get('invoke_worker');
    if (!tool) throw new Error('invoke_worker tool not registered');
    const callSpy = vi.spyOn(kernelClient, 'call');

    await tool.execute(
      'call-1',
      { definitionId: 'def-1', version: 1, input: {}, wait: true, timeout: 999 },
      undefined,
      undefined,
      fakeCtx(),
    );

    expect(callSpy).toHaveBeenCalledWith('invoke_worker', expect.anything(), undefined, 130_000);
  });

  it('does not force wait:false on any other capability (get_task params pass through unmodified)', async () => {
    kernel.setHandler('get_task', () => ({ ok: true, result: { taskId: 'task-1' } }));
    const tool = fake.tools.get('get_task');
    if (!tool) throw new Error('get_task tool not registered');

    await tool.execute('call-1', { taskId: 'task-1' }, undefined, undefined, fakeCtx());

    const call = kernel.requests.find((r) => r.capability === 'get_task');
    expect(call?.params).toEqual({ taskId: 'task-1' });
  });

  it('a tool execute() rejects (does not swallow) when the kernel returns {ok:false}', async () => {
    kernel.setHandler('get_object', () => ({
      ok: false,
      error: { code: 'not_found', message: 'no such object' },
    }));
    const tool = fake.tools.get('get_object');
    if (!tool) throw new Error('get_object tool not registered');

    await expect(
      tool.execute('call-1', { objectId: 'missing' }, undefined, undefined, fakeCtx()),
    ).rejects.toThrow('no such object');
  });

  it('legacy 168: a call refused while the platform reconnects the agent reaches the model with its code', async () => {
    kernel.setHandler('get_object', () => ({
      raw: true,
      status: 401,
      body: { ok: false, error: { code: UNBOUND_SOURCE_CODE, message: UNBOUND_SOURCE_MESSAGE } },
    }));
    const tool = fake.tools.get('get_object');
    if (!tool) throw new Error('get_object tool not registered');

    await expect(
      tool.execute('call-1', { objectId: 'x' }, undefined, undefined, fakeCtx()),
    ).rejects.toMatchObject({ message: UNBOUND_SOURCE_MESSAGE });
    expect(UNBOUND_SOURCE_MESSAGE.startsWith(`${UNBOUND_SOURCE_CODE}: `)).toBe(true);
  });

  it('the input handler strips a turn_id marker and transforms the text', () => {
    const inputHandler = fake.handlers.get('input');
    if (!inputHandler) throw new Error('input handler not registered');

    const result = inputHandler(
      { text: '<!--nexttime:turn_id=turn-42-->\nWhat is X?', source: 'rpc' },
      fakeCtx(),
    );

    expect(result).toEqual({ action: 'transform', text: 'What is X?' });
  });

  it('the input handler leaves unmarked text untouched', () => {
    const inputHandler = fake.handlers.get('input');
    if (!inputHandler) throw new Error('input handler not registered');

    const result = inputHandler({ text: 'plain text, no marker', source: 'rpc' }, fakeCtx());

    expect(result).toBeUndefined();
  });

  it('agent_start appends a nexttime_turn session entry carrying the current turn id', () => {
    const inputHandler = fake.handlers.get('input');
    const agentStartHandler = fake.handlers.get('agent_start');
    if (!inputHandler || !agentStartHandler) throw new Error('handlers not registered');

    inputHandler({ text: '<!--nexttime:turn_id=turn-7-->\nHi', source: 'rpc' }, fakeCtx());
    agentStartHandler({}, fakeCtx());

    expect(fake.appendEntryCalls).toEqual([
      { customType: 'nexttime_turn', data: { turnId: 'turn-7', workspaceId: 'ws-1' } },
    ]);
  });

  // Leftover 87: the entry agent's kernel calls carry the current Turn id as their correlation id.
  it('every kernel call after a turn marker carries that Turn id as x-correlation-id', async () => {
    kernel.setHandler('get_entry_context', () => ({ ok: true, result: {} }));
    kernel.setHandler('report_turn', () => ({ ok: true, result: {} }));
    kernel.setHandler('get_object', () => ({ ok: true, result: {} }));
    const inputHandler = fake.handlers.get('input');
    const contextHandler = fake.handlers.get('context');
    const agentSettledHandler = fake.handlers.get('agent_settled');
    if (!inputHandler || !contextHandler || !agentSettledHandler)
      throw new Error('handlers not registered');

    const turnId = '7f0c7c1e-8a44-4b6b-9f59-1b7bbcf0a3d2';
    inputHandler(
      {
        text: `<!--nexttime:turn_id=${turnId}-->
Hi`,
        source: 'rpc',
      },
      fakeCtx(),
    );
    await contextHandler({ messages: [] }, fakeCtx());
    await fake.tools
      .get('get_object')
      ?.execute('call-1', { objectId: 'o-1' }, undefined, undefined, fakeCtx());
    await agentSettledHandler({}, fakeCtx());

    expect(kernel.requests.map((r) => [r.capability, r.correlationId])).toEqual([
      ['get_entry_context', turnId],
      ['get_object', turnId],
      ['report_turn', turnId],
    ]);
  });

  it('agent_settled POSTs report_turn with the turn id and the last assistant text as summary', async () => {
    kernel.setHandler('report_turn', () => ({ ok: true, result: {} }));
    const inputHandler = fake.handlers.get('input');
    const agentEndHandler = fake.handlers.get('agent_end');
    const agentSettledHandler = fake.handlers.get('agent_settled');
    if (!inputHandler || !agentEndHandler || !agentSettledHandler)
      throw new Error('handlers not registered');

    inputHandler(
      { text: '<!--nexttime:turn_id=turn-9-->\nSummarize this', source: 'rpc' },
      fakeCtx(),
    );
    agentEndHandler(
      {
        messages: [
          { role: 'assistant', content: [{ type: 'text', text: 'Here is the summary.' }] },
        ],
      },
      fakeCtx(),
    );
    await agentSettledHandler({}, fakeCtx());

    const reportCall = kernel.requests.find((request) => request.capability === 'report_turn');
    expect(reportCall?.params).toEqual({ turnId: 'turn-9', summary: 'Here is the summary.' });
  });

  it('agent_end can fire more than once per Turn; agent_settled reports only the latest summary, once', async () => {
    kernel.setHandler('report_turn', () => ({ ok: true, result: {} }));
    const inputHandler = fake.handlers.get('input');
    const agentEndHandler = fake.handlers.get('agent_end');
    const agentSettledHandler = fake.handlers.get('agent_settled');
    if (!inputHandler || !agentEndHandler || !agentSettledHandler)
      throw new Error('handlers not registered');

    inputHandler({ text: '<!--nexttime:turn_id=turn-retry-->\nHi', source: 'rpc' }, fakeCtx());
    agentEndHandler(
      { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'first attempt' }] }] },
      fakeCtx(),
    );
    agentEndHandler(
      { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'final attempt' }] }] },
      fakeCtx(),
    );
    await agentSettledHandler({}, fakeCtx());

    const reportCalls = kernel.requests.filter((request) => request.capability === 'report_turn');
    expect(reportCalls).toHaveLength(1);
    expect(reportCalls[0]?.params).toEqual({ turnId: 'turn-retry', summary: 'final attempt' });
  });

  it('legacy 589: a Turn whose model never answered reports an empty summary, not the previous Turn’s', async () => {
    kernel.setHandler('report_turn', () => ({ ok: true, result: {} }));
    kernel.setHandler('list_allowed_operations', () => ({ ok: true, result: { items: [] } }));
    const inputHandler = fake.handlers.get('input');
    const beforeAgentStart = fake.handlers.get('before_agent_start');
    const agentEndHandler = fake.handlers.get('agent_end');
    const agentSettledHandler = fake.handlers.get('agent_settled');
    if (!inputHandler || !beforeAgentStart || !agentEndHandler || !agentSettledHandler)
      throw new Error('handlers not registered');

    inputHandler({ text: '<!--nexttime:turn_id=turn-one-->\nHi', source: 'rpc' }, fakeCtx());
    await beforeAgentStart({}, fakeCtx());
    agentEndHandler(
      { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'first answer' }] }] },
      fakeCtx(),
    );
    await agentSettledHandler({}, fakeCtx());

    // The next Turn's model call is refused (402): the run ends with no assistant text.
    inputHandler({ text: '<!--nexttime:turn_id=turn-two-->\nAgain', source: 'rpc' }, fakeCtx());
    await beforeAgentStart({}, fakeCtx());
    agentEndHandler({ messages: [] }, fakeCtx());
    await agentSettledHandler({}, fakeCtx());

    const reports = kernel.requests
      .filter((request) => request.capability === 'report_turn')
      .map((request) => request.params);
    expect(reports).toEqual([
      { turnId: 'turn-one', summary: 'first answer' },
      { turnId: 'turn-two', summary: '' },
    ]);
  });

  it('agent_settled with no known turn id skips report_turn instead of throwing', async () => {
    const agentSettledHandler = fake.handlers.get('agent_settled');
    if (!agentSettledHandler) throw new Error('agent_settled handler not registered');

    await expect(agentSettledHandler({}, fakeCtx())).resolves.toBeUndefined();
    expect(kernel.requests.filter((request) => request.capability === 'report_turn')).toHaveLength(
      0,
    );
  });

  it('the context handler injects a non-persisted custom message built from get_entry_context', async () => {
    kernel.setHandler('get_entry_context', () => ({
      ok: true,
      result: {
        pendingApprovals: [{ actionRequestId: 'ar-1', title: 'Restart container' }],
        tasks: [{ taskId: 't-1', status: 'running' }],
        facts: [],
        precedents: [],
      },
    }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');

    const result = await contextHandler({ messages: [] }, fakeCtx());

    expect(result.messages).toHaveLength(1);
    const [message] = result.messages;
    expect(message.role).toBe('custom');
    expect(message.customType).toBe('nexttime-entry-context');
    expect(message.display).toBe(false);
    expect(message.content).toContain('Pending approvals');
    expect(message.content).toContain('Restart container');
    expect(message.content).toContain('Running tasks');
  });

  // Real-model round 4 (dependency_chat 0/10): the recent Facts are a recency sample, and the
  // context must say so — and carry the complete link-type counts — so a relationship question is
  // answered with list_facts, not from whichever Facts happened to be recent.
  it('the context handler labels recent facts as a sample and injects the link-type overview', async () => {
    kernel.setHandler('get_entry_context', () => ({
      ok: true,
      result: {
        pendingApprovals: [],
        tasks: [],
        facts: [{ id: 'fact-1', linkType: 'runs_on' }],
        factCountsByLinkType: [
          { linkType: 'depends_on', count: 1 },
          { linkType: 'runs_on', count: 102 },
        ],
        precedents: [],
      },
    }));
    const result = await handlerFor('context')({ messages: [] }, fakeCtx());

    const content = result.messages[0].content as string;
    expect(content).not.toContain('Relevant facts');
    expect(content).toContain('- "depends_on": 1');
    expect(content).toContain('- "runs_on": 102');
    expect(content).toContain('`list_facts`');
    expect(content).toContain('Most recently recorded facts (1 of 103; a recency sample');
    expect(content.indexOf('"depends_on": 1')).toBeLessThan(content.indexOf('Most recently'));
  });

  it('the list_facts tool calls the kernel capability with the model’s params', async () => {
    kernel.setHandler('list_facts', () => ({
      ok: true,
      result: { items: [], nodeDetails: [] },
    }));
    const tool = fake.tools.get('list_facts');
    if (!tool) throw new Error('list_facts tool not registered');
    expect(tool.parameters).toMatchObject({ type: 'object', required: ['linkType'] });

    await tool.execute('call-1', { linkType: 'depends_on' }, undefined, undefined, fakeCtx());

    const call = kernel.requests.find((request) => request.capability === 'list_facts');
    expect(call?.params).toEqual({ linkType: 'depends_on' });
  });

  it('the context handler degrades to unchanged messages when the kernel call fails', async () => {
    // No handler registered for get_entry_context -> fake kernel returns a 404 capability_error.
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await contextHandler({ messages: [] }, fakeCtx());

    expect(result).toBeUndefined();
    errorSpy.mockRestore();
  });

  it('the context handler omits the message when get_entry_context has nothing to report', async () => {
    kernel.setHandler('get_entry_context', () => ({
      ok: true,
      result: { pendingApprovals: [], tasks: [], facts: [], precedents: [] },
    }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');

    const result = await contextHandler({ messages: [] }, fakeCtx());

    expect(result).toBeUndefined();
  });

  // C-005 AT3: the image budget runs after the live context — the snapshot keeps its place after
  // the prompt that gave the images (found by the message as pi keeps it) while an image that no
  // longer fits is left out of every call.
  it('images past the budget are left out of each call, after the live context is placed', async () => {
    kernel.setHandler('get_entry_context', () => ({
      ok: true,
      result: { tasks: [{ taskId: 't-1', status: 'running' }] },
    }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const mib = 1024 * 1024;
    const image = (mark: string) => ({
      type: 'image',
      data: mark.repeat(mib),
      mimeType: 'image/png',
    });
    const prompt = {
      role: 'user',
      content: [{ type: 'text', text: 'look' }, ...'abcdef'.split('').map(image)],
      timestamp: 1,
    };
    const first = (await handlerFor('context')({ messages: [prompt] }, fakeCtx())) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(first.messages.map((m) => m.role)).toEqual(['user', 'custom']);
    const shown = first.messages[0]?.content as Array<{ type: string; data?: string }>;
    expect(shown.map((block) => block.type)).toEqual([
      'text',
      'image',
      'image',
      'image',
      'image',
      'image',
      'text',
    ]);
    expect(shown[5]?.data).toBe('e'.repeat(mib));

    // The next call of the run: the snapshot is reused after the same prompt, the image still out.
    const reply = { role: 'assistant', content: [{ type: 'text', text: 'seen' }], timestamp: 2 };
    const next = { role: 'user', content: [{ type: 'text', text: 'and?' }], timestamp: 3 };
    const second = (await handlerFor('context')(
      { messages: [prompt, reply, next] },
      fakeCtx(),
    )) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(second.messages.map((m) => m.role)).toEqual(['user', 'custom', 'assistant', 'user']);
    expect(second.messages[1]).toEqual(first.messages[1]);
    expect(second.messages[0]).toEqual(first.messages[0]);

    // A tool result brings one more image: the prompt now gives up one more of its own. The
    // snapshot still finds its place, by the prompt as pi keeps it — the budget runs after the live
    // context, so what it leaves out never moves the place (before it, the place would be lost).
    const tool = {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'read',
      content: [image('g')],
      isError: false,
      timestamp: 4,
    };
    const third = (await handlerFor('context')(
      { messages: [prompt, reply, next, tool] },
      fakeCtx(),
    )) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(third.messages.map((m) => m.role)).toEqual([
      'user',
      'custom',
      'assistant',
      'user',
      'toolResult',
    ]);
    expect(third.messages[1]).toEqual(first.messages[1]);
    const shownNow = third.messages[0]?.content as Array<{ type: string; data?: string }>;
    expect(shownNow.map((block) => block.data?.[0] ?? block.type)).toEqual([
      'text',
      'a',
      'b',
      'c',
      'd',
      'text',
      'text',
    ]);
    expect(third.messages[4]).toEqual(tool);
    const lines = logSpy.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringContaining('check=live_context result=placed reason=first'),
        expect.stringContaining('check=live_context result=reused'),
        `nexttime-entry check=image_budget result=left_out kept=5 left=1 kept_chars=${5 * mib}`,
        `nexttime-entry check=image_budget result=left_out kept=5 left=2 kept_chars=${5 * mib}`,
      ]),
    );
    expect(lines.filter((line) => line.includes('check=live_context result=placed'))).toHaveLength(
      1,
    );
    expect(lines.filter((line) => line.includes('check=live_context result=reused'))).toHaveLength(
      2,
    );
    logSpy.mockRestore();
  });

  function handlerFor(event: string): Handler {
    const registered = fake.handlers.get(event);
    if (!registered) throw new Error(`${event} handler not registered`);
    return registered;
  }

  // 2026-10-02 review R-57 (decision D-23). The fake kernel below models the kernel's delivery
  // rule (application/linkage/store.ts — DB-backed, covered by the kernel's integration tests): a
  // `get_entry_context` with a `turnId` leases the pending items to that Turn and returns them on
  // every call until `report_turn` for the Turn acknowledges them. What this test pins is the
  // extension's half: every context call of a Turn names that Turn, and report_turn follows.
  function modelKernelDelivery(pending: Array<Record<string, unknown>>): void {
    const leases = new Map<string, Array<Record<string, unknown>>>();
    kernel.setHandler('get_entry_context', (request) => {
      const { turnId } = request.params as { turnId?: string };
      if (!turnId) return { ok: true, result: { tasks: [...pending] } };
      const leased = leases.get(turnId) ?? [];
      leased.push(...pending.splice(0));
      leases.set(turnId, leased);
      return { ok: true, result: { tasks: [...leased] } };
    });
    kernel.setHandler('report_turn', (request) => {
      leases.delete((request.params as { turnId: string }).turnId);
      return { ok: true, result: {} };
    });
  }

  it('R-57: both LLM calls of a Turn get the batch (same turnId); after report_turn the next Turn does not', async () => {
    modelKernelDelivery([{ taskId: 't-done', status: 'completed' }]);
    const inputHandler = handlerFor('input');
    const contextHandler = handlerFor('context');
    const agentSettledHandler = handlerFor('agent_settled');

    inputHandler({ text: '<!--nexttime:turn_id=turn-a-->\nHi', source: 'rpc' }, fakeCtx());
    const firstCall = await contextHandler({ messages: [] }, fakeCtx());
    // The second LLM call of the Turn — or pi's retry after a provider error.
    const secondCall = await contextHandler({ messages: [] }, fakeCtx());
    expect(firstCall?.messages[0]?.content).toContain('t-done');
    expect(secondCall?.messages[0]?.content).toContain('t-done');

    await agentSettledHandler({}, fakeCtx());
    inputHandler({ text: '<!--nexttime:turn_id=turn-b-->\nNext', source: 'rpc' }, fakeCtx());
    // The next run starts (pi emits before_agent_start between input and the first call): the
    // context has nothing left, so the earlier snapshot is not carried into it.
    await handlerFor('before_agent_start')({}, fakeCtx());
    expect(await contextHandler({ messages: [] }, fakeCtx())).toBeUndefined();

    expect(
      kernel.requests
        .filter((request) => request.capability !== 'list_allowed_operations')
        .map((request) => [request.capability, request.params]),
    ).toEqual([
      ['get_entry_context', { turnId: 'turn-a' }],
      ['get_entry_context', { turnId: 'turn-a' }],
      ['report_turn', { turnId: 'turn-a', summary: '' }],
      ['get_entry_context', { turnId: 'turn-b' }],
    ]);
  });

  it('R-57: with no known Turn the context call sends no turnId', async () => {
    kernel.setHandler('get_entry_context', () => ({ ok: true, result: {} }));
    await handlerFor('context')({ messages: [] }, fakeCtx());

    const call = kernel.requests.find((request) => request.capability === 'get_entry_context');
    expect(call?.params).toEqual({});
  });

  it('R-57: a kernel that rejects turnId as invalid_params gets {} from then on (rolled-back kernel)', async () => {
    kernel.setHandler('get_entry_context', (request) =>
      (request.params as { turnId?: string }).turnId
        ? { ok: false, error: { code: 'invalid_params', message: 'unrecognized key turnId' } }
        : { ok: true, result: { tasks: [{ taskId: 't-old-kernel' }] } },
    );
    const inputHandler = handlerFor('input');
    const contextHandler = handlerFor('context');

    inputHandler({ text: '<!--nexttime:turn_id=turn-c-->\nHi', source: 'rpc' }, fakeCtx());
    const first = await contextHandler({ messages: [] }, fakeCtx());
    const second = await contextHandler({ messages: [] }, fakeCtx());
    expect(first?.messages[0]?.content).toContain('t-old-kernel');
    expect(second?.messages[0]?.content).toContain('t-old-kernel');

    expect(
      kernel.requests
        .filter((request) => request.capability === 'get_entry_context')
        .map((request) => request.params),
    ).toEqual([{ turnId: 'turn-c' }, {}, {}]);
  });
});

/**
 * 收尾波次 C3 — per-turn gate tool projection (`gate-tool-projection.ts`). Each case drives the real
 * `registerEntryMode` wiring (`session_start` / `input` / `before_agent_start`) against the fake pi
 * above and a fake kernel whose `list_allowed_operations` answer changes between turns, the way it
 * does on the host when a gate is enabled, an Operation is published / deprecated, or the observe
 * predicate stops listing a gate. The fake kernel only models the read model's *output*; which
 * change produced it is the kernel's business (it re-checks every call regardless).
 */
describe('registerEntryMode — per-turn gate tool projection (C3)', () => {
  const STATIC_TOOLS = [
    'get_object',
    'traverse',
    'search',
    'explain',
    'get_task',
    'state_at',
    'find_operations',
    'find_workers',
    'find_procedures',
    'invoke_worker',
    'request_connection',
    'record_decision',
    'record_procedure_followed',
    'report_task_outcome',
    'propose_worker_definition',
    'propose_operation',
    'get_skill_draft_verdicts',
    'propose_skill',
    'propose_procedure',
    'propose_ontology_change',
    'propose_goal',
    'get_goal',
    'list_goals',
    'get_goal_revision',
    'list_goal_unresolved_actions',
    'find_goal_precedents',
    'propose_trigger',
    'list_triggers',
    'get_trigger',
    'list_trigger_runs',
    'list_chat_attachments',
    'get_attachment',
    'read_attachment',
  ];

  let kernel: FakeKernel;
  let fake: FakePi;
  let items: unknown[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  function row(
    gatekeeperId: string,
    gateName: string,
    name: string,
    operation: Record<string, unknown> = {},
  ) {
    return {
      gatekeeperId,
      gateName,
      name,
      operation: {
        mode: 'observe',
        params_schema: { type: 'object', properties: {} },
        ...operation,
      },
    };
  }

  function handler(event: string): Handler {
    const found = fake.handlers.get(event);
    if (!found) throw new Error(`${event} handler not registered`);
    return found;
  }

  async function sessionStart(): Promise<void> {
    await handler('session_start')({ type: 'session_start', reason: 'startup' }, fakeCtx());
  }

  /** One user message: the `input` marker sets the Turn id, then pi fires `before_agent_start`. */
  async function turn(turnId: string): Promise<unknown> {
    handler('input')({ type: 'input', text: `<!--nexttime:turn_id=${turnId}-->\nhi` });
    return handler('before_agent_start')(
      { type: 'before_agent_start', prompt: 'hi', systemPrompt: '', systemPromptOptions: {} },
      fakeCtx(),
    );
  }

  function listReads(): number {
    return kernel.requests.filter((r) => r.capability === 'list_allowed_operations').length;
  }

  function logLines(spy: ReturnType<typeof vi.spyOn>): string[] {
    return spy.mock.calls.map((call: unknown[]) => String(call[0]));
  }

  function snapshotStatic(): Map<string, ToolDefinition | undefined> {
    return new Map(STATIC_TOOLS.map((name) => [name, fake.tools.get(name)]));
  }

  /** Built-ins stay active in their original order, and every static capability tool stays
   *  active with its original definition, whatever the projection did. */
  function expectUntouched(staticDefinitions: Map<string, ToolDefinition | undefined>): void {
    expect(fake.active.slice(0, ACTIVE_BUILTINS.length)).toEqual(ACTIVE_BUILTINS);
    expect(fake.active).not.toContain('powershell');
    for (const name of STATIC_TOOLS) {
      expect(fake.active).toContain(name);
      expect(fake.tools.get(name)).toBe(staticDefinitions.get(name));
    }
  }

  async function setup(toolRefreshTimeoutMs?: number): Promise<void> {
    kernel = await startFakeKernel();
    fake = createFakePi();
    items = [];
    kernel.setHandler('list_allowed_operations', () => ({ ok: true, result: { items } }));
    registerEntryMode(fake.api, {
      kernelClient: new KernelClient({ kernelUrl: kernel.url, capabilityHandle: 'h' }),
      workspaceId: 'ws-1',
      toolRefreshTimeoutMs,
    });
  }

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    await kernel.close();
  });

  it('a newly allowed Operation (gate enabled / Operation published) becomes an active tool on the next turn, logged as added', async () => {
    await setup();
    items = [row('gk-1', 'accept_s2_api', 'stock.get')];
    await sessionStart();
    const statics = snapshotStatic();
    expect(fake.active).toContain('accept_s2_api_stock_get');

    items = [row('gk-1', 'accept_s2_api', 'stock.get'), row('gk-2', 'ragflow', 'kb.list')];
    const result = await turn('turn-2');

    expect(result).toBeUndefined(); // never overrides the system prompt or injects a message
    expect(fake.active).toEqual(
      expect.arrayContaining(['accept_s2_api_stock_get', 'ragflow_kb_list']),
    );
    expect(fake.tools.get('ragflow_kb_list')?.label).toBe('ragflow.kb.list');
    // Appended after everything already active — the declared tool prefix stays stable.
    expect(fake.active.at(-1)).toBe('ragflow_kb_list');
    expectUntouched(statics);
    expect(logLines(logSpy)).toContain(
      'nexttime-entry check=tool_projection result=changed trigger=turn turn_id=turn-2 ' +
        'added=ragflow_kb_list removed=- redefined=- gate_tools=2',
    );

    // The new tool is live: it calls observe_operation on the right gate.
    kernel.setHandler('observe_operation', () => ({ ok: true, result: { status: 'ok' } }));
    const tool = fake.tools.get('ragflow_kb_list');
    if (!tool) throw new Error('ragflow_kb_list missing');
    await tool.execute('call-1', {}, undefined, undefined, fakeCtx());
    expect(kernel.requests.find((r) => r.capability === 'observe_operation')?.params).toEqual({
      gatekeeperId: 'gk-2',
      operation: 'kb.list',
      params: {},
    });
  });

  it('an Operation the member excluded disappears from the active set on the next turn (still registered — pi has no unregister)', async () => {
    await setup();
    items = [row('gk-1', 'accept_s2_api', 'stock.get'), row('gk-2', 'ragflow', 'kb.list')];
    await sessionStart();
    const statics = snapshotStatic();

    items = [row('gk-1', 'accept_s2_api', 'stock.get')]; // gk-2 excluded on 我的智能体
    await turn('turn-2');

    expect(fake.active).toContain('accept_s2_api_stock_get');
    expect(fake.active).not.toContain('ragflow_kb_list');
    expect(fake.tools.has('ragflow_kb_list')).toBe(true);
    expectUntouched(statics);
    expect(logLines(logSpy)).toContain(
      'nexttime-entry check=tool_projection result=changed trigger=turn turn_id=turn-2 ' +
        'added=- removed=ragflow_kb_list redefined=- gate_tools=1',
    );
  });

  it("a disabled gate's tools all disappear, and come back under the same names when it is re-enabled", async () => {
    await setup();
    items = [row('gk-1', 'docker', 'compose.ls'), row('gk-1', 'docker', 'container.list')];
    await sessionStart();
    const statics = snapshotStatic();
    expect(fake.active).toEqual(
      expect.arrayContaining(['docker_compose_ls', 'docker_container_list']),
    );

    items = [];
    await turn('turn-2');
    expect(fake.active.some((name) => name.startsWith('docker_'))).toBe(false);
    expectUntouched(statics);

    items = [row('gk-1', 'docker', 'compose.ls'), row('gk-1', 'docker', 'container.list')];
    await turn('turn-3');
    expect(fake.active).toEqual(
      expect.arrayContaining(['docker_compose_ls', 'docker_container_list']),
    );
    expectUntouched(statics);
    // Re-activated, not re-registered: the definition did not change.
    const registrations = vi
      .mocked(fake.api.registerTool)
      .mock.calls.filter(([tool]) => tool.name === 'docker_compose_ls');
    expect(registrations).toHaveLength(1);
  });

  it('reads list_allowed_operations exactly once per turn, and leaves pi alone when nothing changed', async () => {
    await setup();
    items = [row('gk-1', 'accept_s2_api', 'stock.get')];
    await sessionStart();
    expect(listReads()).toBe(1);

    await turn('turn-1');
    await turn('turn-2');
    await turn('turn-3');

    expect(listReads()).toBe(4);
    expect(kernel.requests.filter((r) => r.capability !== 'list_allowed_operations')).toEqual([]);
    expect(fake.api.setActiveTools).not.toHaveBeenCalled();
    // 34 static tools + 1 gate tool, each registered once.
    expect(fake.api.registerTool).toHaveBeenCalledTimes(35);
    // Only the first projection is a change worth logging.
    expect(logLines(logSpy).filter((line) => line.includes('check=tool_projection'))).toHaveLength(
      1,
    );
  });

  it('a kernel error keeps the previous set (never drops to zero on a transient failure) and logs a warning', async () => {
    await setup();
    items = [row('gk-1', 'accept_s2_api', 'stock.get')];
    await sessionStart();
    const activeBefore = [...fake.active];

    kernel.setHandler('list_allowed_operations', () => ({
      ok: false,
      error: { code: 'internal', message: 'db unavailable' },
    }));
    await turn('turn-2');

    expect(fake.active).toEqual(activeBefore);
    expect(logLines(errorSpy)).toContain(
      'nexttime-entry check=tool_projection result=kept_previous trigger=turn turn_id=turn-2 ' +
        'reason=capability_error code=internal message="db unavailable"',
    );

    // A malformed answer is not an authoritative "nothing allowed" either.
    kernel.setHandler('list_allowed_operations', () => ({ ok: true, result: {} }));
    await turn('turn-3');
    expect(fake.active).toEqual(activeBefore);
    expect(logLines(errorSpy).some((line) => line.includes('reason=invalid_response'))).toBe(true);

    // Recovery: the next good read applies normally.
    kernel.setHandler('list_allowed_operations', () => ({ ok: true, result: { items: [] } }));
    await turn('turn-4');
    expect(fake.active).not.toContain('accept_s2_api_stock_get');
  });

  it('a slow kernel is abandoned after the refresh budget: the turn proceeds with the previous set', async () => {
    await setup(50);
    items = [row('gk-1', 'accept_s2_api', 'stock.get')];
    await sessionStart();
    const activeBefore = [...fake.active];

    kernel.setHandler('list_allowed_operations', async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { ok: true, result: { items: [] } };
    });
    const startedAt = Date.now();
    await turn('turn-2');

    expect(Date.now() - startedAt).toBeLessThan(350);
    expect(fake.active).toEqual(activeBefore);
    expect(
      logLines(errorSpy).some(
        (line) => line.includes('result=kept_previous') && line.includes('reason=timeout'),
      ),
    ).toBe(true);
    // Let the abandoned response drain before the fake kernel closes.
    await new Promise((resolve) => setTimeout(resolve, 400));
  });

  it('an Operation whose name would collide with a static tool takes the gatekeeperId fallback and never replaces or deactivates it', async () => {
    await setup();
    const statics = snapshotStatic();
    items = [row('gk-9', 'get', 'object')]; // `get.object` sanitizes onto the static `get_object`
    await sessionStart();

    expect(fake.active).toContain('gk-9_object');
    expect(fake.tools.get('gk-9_object')?.label).toBe('get.object');
    expectUntouched(statics);

    items = [];
    await turn('turn-2');
    expect(fake.active).not.toContain('gk-9_object');
    expectUntouched(statics);
  });

  it('names stay stable for the session: a fallback-named tool keeps its name when the gate holding the primary name goes away', async () => {
    await setup();
    items = [row('gk-1', 'netbox', 'devices.list'), row('gk-2', 'netbox', 'devices.list')];
    await sessionStart();
    expect(fake.active).toEqual(
      expect.arrayContaining(['netbox_devices_list', 'gk-2_devices_list']),
    );

    items = [row('gk-2', 'netbox', 'devices.list')];
    await turn('turn-2');
    expect(fake.active).toContain('gk-2_devices_list');
    expect(fake.active).not.toContain('netbox_devices_list');

    kernel.setHandler('observe_operation', () => ({ ok: true, result: { status: 'ok' } }));
    const tool = fake.tools.get('gk-2_devices_list');
    if (!tool) throw new Error('gk-2_devices_list missing');
    await tool.execute('call-1', {}, undefined, undefined, fakeCtx());
    expect(kernel.requests.find((r) => r.capability === 'observe_operation')?.params).toMatchObject(
      { gatekeeperId: 'gk-2' },
    );
  });

  it('a changed Operation definition is re-registered under the same name so the model sees the current description', async () => {
    await setup();
    items = [row('gk-1', 'ragflow', 'kb.list', { description: 'List knowledge bases.' })];
    await sessionStart();

    items = [row('gk-1', 'ragflow', 'kb.list', { description: 'List datasets.' })];
    await turn('turn-2');

    expect(fake.tools.get('ragflow_kb_list')?.description).toContain('List datasets.');
    expect(fake.active.filter((name) => name === 'ragflow_kb_list')).toHaveLength(1);
    expect(logLines(logSpy)).toContain(
      'nexttime-entry check=tool_projection result=changed trigger=turn turn_id=turn-2 ' +
        'added=- removed=- redefined=ragflow_kb_list gate_tools=1',
    );
  });

  it('execute-class Operations are never projected, on any turn', async () => {
    await setup();
    items = [row('gk-2', 'docker', 'container.restart', { mode: 'execute' })];
    await sessionStart();
    await turn('turn-2');
    expect(fake.tools.has('docker_container_restart')).toBe(false);
    expect(fake.active).not.toContain('docker_container_restart');
  });
});
