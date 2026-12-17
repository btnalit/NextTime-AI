import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { UNBOUND_SOURCE_CODE, UNBOUND_SOURCE_MESSAGE } from '@nexttime/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KernelClient } from '../kernel-client.js';
import { type FakeKernel, startFakeKernel } from '../test-support/fake-kernel.js';
import { BUDGET_HINT_TEXT } from './budget.js';
import { RELEVANT_FACTS_MAX_CHARS } from './vocabulary.js';
import { holdsCapability, registerWorkerMode, toSearchQuery } from './worker.js';

/**
 * Contract tests against a minimal `ExtensionAPI` stub (same style `modes/entry.test.ts`
 * established — see that file's own doc comment for the rationale). Exercises
 * `registerWorkerMode`'s own logic (gate-tool building/naming, self-driving the turn, context
 * rendering, the result-contract post + process exit) without a real Agent loop.
 */

// biome-ignore lint/suspicious/noExplicitAny: event/handler shapes vary per pi.on() overload.
type Handler = (...args: any[]) => any;

interface FakePi {
  api: ExtensionAPI;
  tools: Map<string, ToolDefinition>;
  handlers: Map<string, Handler>;
  sendUserMessageCalls: unknown[];
}

function createFakePi(): FakePi {
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, Handler>();
  const sendUserMessageCalls: unknown[] = [];

  const api = {
    on: vi.fn((event: string, handler: Handler) => {
      handlers.set(event, handler);
    }),
    registerTool: vi.fn((tool: ToolDefinition) => {
      tools.set(tool.name, tool);
    }),
    getAllTools: vi.fn(() => [...tools.values()].map((tool) => ({ name: tool.name }))),
    sendUserMessage: vi.fn((content: unknown) => {
      sendUserMessageCalls.push(content);
    }),
  } as unknown as ExtensionAPI;

  return { api, tools, handlers, sendUserMessageCalls };
}

function fakeCtx(
  sessionFile: string | undefined = '/workspace/.pi/sessions/s1.jsonl',
): ExtensionToolContext {
  return {
    hasUI: false,
    ui: { notify: vi.fn() },
    sessionManager: { getSessionFile: () => sessionFile },
  } as unknown as ExtensionToolContext;
}

/** Contract fixtures that pass `WorkerResultContractSchema` (packages/shared/src/worker-result.ts)
 *  — object refs are `{objectType, identity: record}`, evidence carries `content: record`, a
 *  proposal carries a full `OperationSchema` and a uuid `gatekeeperId`. */
const hostRef = { objectType: 'Host', identity: { hostname: 'h1' } };
const serviceRef = { objectType: 'Service', identity: { name: 's1' } };
const MADE_UP_GATEKEEPER_ID = '00000000-0000-4000-8000-00000000abcd';
const sampleOperation = {
  name: 'x.y',
  binding: { kind: 'http', method: 'GET', path: '/x' },
  params_schema: { type: 'object' },
  mode: 'observe',
  blast_radius: 'low',
  reversibility: true,
  auto_approvable: true,
  await_decision: false,
  reads: [],
  writes: [],
};

/** Flushes the `setImmediate` `agent_settled` schedules its `process.exit(0)` call through. */
function flushImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('registerWorkerMode', () => {
  let kernel: FakeKernel;
  let fake: FakePi;
  let kernelClient: KernelClient;
  // biome-ignore lint/suspicious/noExplicitAny: spying on process.exit's overloaded signature.
  let exitSpy: any;

  beforeEach(async () => {
    kernel = await startFakeKernel();
    fake = createFakePi();
    kernelClient = new KernelClient({ kernelUrl: kernel.url, capabilityHandle: 'h' });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    registerWorkerMode(fake.api, { kernelClient, workspaceId: 'ws-1', taskId: 'task-1' });
  });

  afterEach(async () => {
    exitSpy.mockRestore();
    await kernel.close();
  });

  it('registers report_result synchronously, before session_start ever runs', () => {
    expect([...fake.tools.keys()]).toEqual(['report_result']);
    const tool = fake.tools.get('report_result');
    expect(tool?.parameters).toMatchObject({ type: 'object' });
  });

  it('report_result’s tool schema exposes artifacts[].content, capped (S8 W5-A, leftover 74)', () => {
    const tool = fake.tools.get('report_result');
    // biome-ignore lint/suspicious/noExplicitAny: JSON-Schema-shaped, not typed as TSchema's own typebox properties.
    const parameters = tool?.parameters as any;
    const contentSchema = parameters?.properties?.artifacts?.items?.properties?.content;
    expect(contentSchema).toMatchObject({ type: 'string', maxLength: 32_000 });
  });

  it('session_start registers one gate tool per Operation named <gate>.<op> (sanitized, no dots) and sends the kickoff message', async () => {
    kernel.setHandler('list_allowed_operations', () => ({
      ok: true,
      result: {
        items: [
          {
            gatekeeperId: 'gk-1',
            gateName: 'docker',
            name: 'container.restart',
            operation: { params_schema: { type: 'object', properties: {} }, mode: 'execute' },
          },
        ],
      },
    }));
    const sessionStart = fake.handlers.get('session_start');
    if (!sessionStart) throw new Error('session_start handler not registered');

    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx());

    expect([...fake.tools.keys()]).toEqual(['report_result', 'docker_container_restart']);
    const gateTool = fake.tools.get('docker_container_restart');
    expect(gateTool?.label).toBe('docker.container.restart');
    expect(fake.sendUserMessageCalls).toHaveLength(1);
  });

  it('session_start never lets a gate tool replace report_result or share a name with another one (legacy 768)', async () => {
    const execute = { mode: 'execute', params_schema: { type: 'object', properties: {} } };
    kernel.setHandler('list_allowed_operations', () => ({
      ok: true,
      result: {
        items: [
          // `<gate>_<op>` is `report_result`, the Worker's own tool.
          { gatekeeperId: 'gk-1', gateName: 'report', name: 'result', operation: execute },
          // Two gates named `host`; the second has two Operations that sanitize to one name.
          { gatekeeperId: 'gk-2', gateName: 'host', name: 'disk.clean', operation: execute },
          { gatekeeperId: 'gk-3', gateName: 'host', name: 'disk.clean', operation: execute },
          { gatekeeperId: 'gk-3', gateName: 'host', name: 'disk_clean', operation: execute },
        ],
      },
    }));
    const reportResult = fake.tools.get('report_result');
    const sessionStart = fake.handlers.get('session_start');
    if (!sessionStart) throw new Error('session_start handler not registered');

    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx());

    expect(fake.tools.get('report_result')).toBe(reportResult);
    expect([...fake.tools.values()].map((tool) => [tool.name, tool.label])).toEqual([
      ['report_result', reportResult?.label],
      ['gk-1_result', 'report.result'],
      ['host_disk_clean', 'host.disk.clean'],
      ['gk-3_disk_clean', 'host.disk.clean'],
      ['gk-3_disk_clean_2', 'host.disk_clean'],
    ]);
    expect(fake.api.registerTool).toHaveBeenCalledTimes(fake.tools.size);
  });

  it('session_start degrades to zero gate tools (but still sends the kickoff) when list_allowed_operations fails', async () => {
    // no handler registered for list_allowed_operations -> fake kernel 404s.
    const sessionStart = fake.handlers.get('session_start');
    if (!sessionStart) throw new Error('session_start handler not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx());

    expect([...fake.tools.keys()]).toEqual(['report_result']);
    expect(fake.sendUserMessageCalls).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it('leftover 98: an observe-class gate tool calls observe_operation, an execute-class one calls request_action — each with {gatekeeperId, operation, params}', async () => {
    kernel.setHandler('list_allowed_operations', () => ({
      ok: true,
      result: {
        items: [
          {
            gatekeeperId: 'gk-1',
            gateName: 'inventory',
            name: 'stock.get',
            operation: { params_schema: { type: 'object' }, mode: 'observe' },
          },
          {
            gatekeeperId: 'gk-1',
            gateName: 'inventory',
            name: 'stock.adjust',
            operation: { params_schema: { type: 'object' }, mode: 'execute' },
          },
        ],
      },
    }));
    kernel.setHandler('observe_operation', () => ({
      ok: true,
      result: { status: 'ok', data: { quantity: 3 } },
    }));
    kernel.setHandler('request_action', () => ({
      ok: true,
      result: { id: 'ar-1', status: 'executed' },
    }));
    const sessionStart = fake.handlers.get('session_start');
    if (!sessionStart) throw new Error('session_start handler not registered');
    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx());

    const observeTool = fake.tools.get('inventory_stock_get');
    if (!observeTool) throw new Error('observe gate tool not registered');
    const observed = await observeTool.execute(
      'call-1',
      { sku: 'X' },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(kernel.requests.filter((r) => r.capability === 'observe_operation')).toHaveLength(1);
    expect(kernel.requests.find((r) => r.capability === 'observe_operation')?.params).toEqual({
      gatekeeperId: 'gk-1',
      operation: 'stock.get',
      params: { sku: 'X' },
    });
    // A read never goes through request_action (the Worker of an ungranted member has none).
    expect(kernel.requests.some((r) => r.capability === 'request_action')).toBe(false);
    expect(observed.details).toEqual({ status: 'ok', data: { quantity: 3 } });

    const executeTool = fake.tools.get('inventory_stock_adjust');
    if (!executeTool) throw new Error('execute gate tool not registered');
    const executed = await executeTool.execute(
      'call-2',
      { sku: 'X', delta: 1 },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(kernel.requests.filter((r) => r.capability === 'request_action')).toHaveLength(1);
    expect(kernel.requests.find((r) => r.capability === 'request_action')?.params).toEqual({
      gatekeeperId: 'gk-1',
      operation: 'stock.adjust',
      params: { sku: 'X', delta: 1 },
    });
    expect(kernel.requests.filter((r) => r.capability === 'observe_operation')).toHaveLength(1);
    expect(executed.details).toEqual({ id: 'ar-1', status: 'executed' });
  });

  it('a gate tool cuts a result larger than the cap by whole items and says so (S8 W3-K1; legacy 967)', async () => {
    kernel.setHandler('list_allowed_operations', () => ({
      ok: true,
      result: {
        items: [
          {
            gatekeeperId: 'gk-1',
            gateName: 'inventory',
            name: 'stock.list',
            operation: {
              params_schema: { type: 'object', properties: { sku_prefix: { type: 'string' } } },
              mode: 'observe',
            },
          },
        ],
      },
    }));
    // Comfortably over the default 16_000-char cap once JSON.stringify'd.
    const items = Array.from({ length: 2000 }, (_, i) => ({ sku: `SKU-${i}`, qty: i }));
    const hugeResult = { status: 'ok', data: { items }, observedFactCount: 2000 };
    kernel.setHandler('observe_operation', () => ({ ok: true, result: hugeResult }));
    const sessionStart = fake.handlers.get('session_start');
    if (!sessionStart) throw new Error('session_start handler not registered');
    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx());

    const tool = fake.tools.get('inventory_stock_list');
    if (!tool) throw new Error('gate tool not registered');
    const result = await tool.execute('call-1', {}, undefined, undefined, fakeCtx());

    const [firstPart] = result.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    const [json = '', note] = text.split('\n\n');
    expect(text.length).toBeLessThanOrEqual(16_000);
    const shown = JSON.parse(json) as typeof hugeResult;
    expect(shown.status).toBe('ok');
    expect(shown.observedFactCount).toBe(2000);
    expect(shown.data.items).toEqual(items.slice(0, shown.data.items.length));
    expect(note).toContain(`data.items: ${shown.data.items.length} of 2000 items.`);
    expect(note).toContain('To narrow it, this Operation takes: sku_prefix.');
    // `details` still carries the whole result — only the model-facing text is capped (N2).
    expect(result.details).toEqual(hugeResult);
  });

  it('a gate tool result within the cap is its compact JSON (legacy 967)', async () => {
    kernel.setHandler('list_allowed_operations', () => ({
      ok: true,
      result: {
        items: [
          {
            gatekeeperId: 'gk-1',
            gateName: 'inventory',
            name: 'stock.get',
            operation: { params_schema: { type: 'object' }, mode: 'observe' },
          },
        ],
      },
    }));
    const answer = { status: 'ok', data: { sku: 'X', qty: 3 }, observedFactCount: 1 };
    kernel.setHandler('observe_operation', () => ({ ok: true, result: answer }));
    const sessionStart = fake.handlers.get('session_start');
    if (!sessionStart) throw new Error('session_start handler not registered');
    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx());

    const tool = fake.tools.get('inventory_stock_get');
    if (!tool) throw new Error('gate tool not registered');
    const result = await tool.execute('call-1', {}, undefined, undefined, fakeCtx());
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(answer) }]);
  });

  it('a gate tool returns (does not throw) the simulate text and actionRequestId on pending_approval — the loop is not blocked', async () => {
    kernel.setHandler('list_allowed_operations', () => ({
      ok: true,
      result: {
        items: [
          {
            gatekeeperId: 'gk-1',
            gateName: 'docker',
            name: 'restart',
            operation: { params_schema: {}, mode: 'execute' },
          },
        ],
      },
    }));
    kernel.setHandler('request_action', () => ({
      ok: true,
      result: {
        status: 'pending_approval',
        id: 'ar-1',
        simulate: { willRestart: ['container-a'] },
      },
    }));
    const sessionStart = fake.handlers.get('session_start');
    if (!sessionStart) throw new Error('session_start handler not registered');
    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx());

    const tool = fake.tools.get('docker_restart');
    if (!tool) throw new Error('gate tool not registered');
    const result = await tool.execute('call-1', {}, undefined, undefined, fakeCtx());

    const [firstPart] = result.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    expect(text).toContain('willRestart');
    expect(text).toContain('pending approval, actionRequestId ar-1');
    // Leftover 43: the point-of-use half of ops-runner.yaml's "以 ActionRequest 状态为准" contract.
    expect(text).toContain('not executed yet');
    expect(text).toContain('cite this actionRequestId');
    expect(text).toContain('never report it as failed or not done');
  });

  it('report_result validates the contract with Zod, rejects (throws) on an invalid shape', async () => {
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');

    await expect(
      tool.execute('call-1', { summary: 123 }, undefined, undefined, fakeCtx()),
    ).rejects.toThrow(/invalid contract/);
  });

  it('report_result posts the contract synchronously (leftover 42) — sessionJsonlPath from the tool ctx — and returns terminate:true with the kernel’s answer', async () => {
    kernel.setHandler('report_task_result', () => ({
      ok: true,
      result: { id: 'task-1', status: 'completed', activityId: 'act-1', factIds: [] },
    }));
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await tool.execute(
      'call-1',
      { summary: 'done', findings: ['ok'] },
      undefined,
      undefined,
      fakeCtx('/workspace/.pi/sessions/abc.jsonl'),
    );

    expect(result.terminate).toBe(true);
    const [firstPart] = result.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    expect(text).toContain('Result contract accepted');
    expect(text).toContain('Task task-1 is completed');
    const reportCall = kernel.requests.find((r) => r.capability === 'report_task_result');
    expect(reportCall?.params).toEqual({
      summary: 'done',
      findings: ['ok'],
      sessionJsonlPath: '/workspace/.pi/sessions/abc.jsonl',
    });
    // Legacy 650: the Task is never read back after the report (its Handle is revoked by then).
    expect(kernel.requests.filter((r) => r.capability === 'get_task')).toHaveLength(0);
    logSpy.mockRestore();
  });

  it('report_result forwards artifacts[].content verbatim to report_task_result (S8 W5-A, leftover 74)', async () => {
    kernel.setHandler('report_task_result', () => ({
      ok: true,
      result: { id: 'task-1', status: 'completed', activityId: 'act-1', factIds: [] },
    }));
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await tool.execute(
      'call-1',
      {
        summary: 'wrote a report',
        artifacts: [
          { path: '/workspace/report.md', description: 'inventory', content: '# Report\nok' },
          { path: '/workspace/screenshot.png', description: 'binary, no content' },
        ],
      },
      undefined,
      undefined,
      fakeCtx(),
    );

    const reportCall = kernel.requests.find((r) => r.capability === 'report_task_result');
    expect(reportCall?.params).toMatchObject({
      artifacts: [
        { path: '/workspace/report.md', description: 'inventory', content: '# Report\nok' },
        { path: '/workspace/screenshot.png', description: 'binary, no content' },
      ],
    });
    logSpy.mockRestore();
  });

  it('report_result rejects an artifact whose content exceeds ARTIFACT_CONTENT_MAX_CHARS (Zod, before any kernel call)', async () => {
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');

    await expect(
      tool.execute(
        'call-1',
        {
          summary: 'too big',
          artifacts: [{ path: '/workspace/big.txt', content: 'x'.repeat(40_000) }],
        },
        undefined,
        undefined,
        fakeCtx(),
      ),
    ).rejects.toThrow(/invalid contract/);
    expect(kernel.requests.filter((r) => r.capability === 'report_task_result')).toHaveLength(0);
  });

  it('report_result surfaces a kernel rejection as a thrown (isError) tool result the model can act on; a corrected call then posts (leftover 42)', async () => {
    let attempt = 0;
    kernel.setHandler('report_task_result', () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: false,
          error: { code: 'invalid_params', message: 'factsToAssert[0].linkType: must be a string' },
        };
      }
      return {
        ok: true,
        result: { id: 'task-1', status: 'completed', activityId: 'act-1', factIds: [] },
      };
    });
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      tool.execute('call-1', { summary: 'first' }, undefined, undefined, fakeCtx()),
    ).rejects.toThrow(/invalid_params: factsToAssert\[0\]\.linkType.*call report_result again/);

    const second = await tool.execute(
      'call-2',
      { summary: 'corrected' },
      undefined,
      undefined,
      fakeCtx(),
    );
    expect(second.terminate).toBe(true);

    const reportCalls = kernel.requests.filter((r) => r.capability === 'report_task_result');
    expect(reportCalls.map((r) => (r.params as { summary: string }).summary)).toEqual([
      'first',
      'corrected',
    ]);

    // agent_settled: nothing left to post (the corrected call was accepted), still exits 0 once.
    const agentSettled = fake.handlers.get('agent_settled');
    if (!agentSettled) throw new Error('agent_settled handler not registered');
    await agentSettled({}, fakeCtx());
    await flushImmediate();
    expect(kernel.requests.filter((r) => r.capability === 'report_task_result')).toHaveLength(2);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('report_result ends the turn (terminate, not a throw) on a 403/409-class rejection the model cannot fix, with the kernel’s answer in the result; agent_settled re-sends once and exits 0', async () => {
    kernel.setHandler('report_task_result', () => ({
      ok: false,
      error: { code: 'illegal_transition', message: 'Task is waiting_approval' },
    }));
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await tool.execute('call-1', { summary: 'x' }, undefined, undefined, fakeCtx());
    expect(result.terminate).toBe(true);
    const [firstPart] = result.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    expect(text).toContain('illegal_transition: Task is waiting_approval');
    expect(text).toContain('cannot be fixed from inside this Worker');

    const agentSettled = fake.handlers.get('agent_settled');
    if (!agentSettled) throw new Error('agent_settled handler not registered');
    await agentSettled({}, fakeCtx());
    await flushImmediate();

    // The tool's own attempt + agent_settled's fallback re-send of the same pending contract.
    expect(kernel.requests.filter((r) => r.capability === 'report_task_result')).toHaveLength(2);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('legacy 168: report_result refused while the platform reconnects the agent names the code once', async () => {
    kernel.setHandler('report_task_result', () => ({
      raw: true,
      status: 401,
      body: { ok: false, error: { code: UNBOUND_SOURCE_CODE, message: UNBOUND_SOURCE_MESSAGE } },
    }));
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await tool.execute('call-1', { summary: 'x' }, undefined, undefined, fakeCtx());
    expect(result.terminate).toBe(true);
    const [firstPart] = result.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    expect(text).toContain(`rejected this result contract — ${UNBOUND_SOURCE_MESSAGE}.`);
    expect(text).not.toContain(`${UNBOUND_SOURCE_CODE}: ${UNBOUND_SOURCE_CODE}`);
    errorSpy.mockRestore();
  });

  it('report_result surfaces a fixable rejection at most twice, then ends the turn — a Worker that keeps re-sending (a scripted one replays its last step) cannot spin', async () => {
    kernel.setHandler('report_task_result', () => ({
      ok: false,
      error: { code: 'invalid_params', message: 'bad' },
    }));
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      tool.execute('call-1', { summary: 'a' }, undefined, undefined, fakeCtx()),
    ).rejects.toThrow(/invalid_params: bad.*call report_result again/);
    await expect(
      tool.execute('call-2', { summary: 'b' }, undefined, undefined, fakeCtx()),
    ).rejects.toThrow(/invalid_params: bad.*call report_result again/);
    const third = await tool.execute('call-3', { summary: 'c' }, undefined, undefined, fakeCtx());
    expect(third.terminate).toBe(true);
    const [firstPart] = third.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    expect(text).toContain('Rejected 3 times');

    const agentSettled = fake.handlers.get('agent_settled');
    if (!agentSettled) throw new Error('agent_settled handler not registered');
    await agentSettled({}, fakeCtx());
    await flushImmediate();
    const reportCalls = kernel.requests.filter((r) => r.capability === 'report_task_result');
    // Three tool attempts + one agent_settled re-send of the last contract ('c').
    expect(reportCalls.map((r) => (r.params as { summary: string }).summary)).toEqual([
      'a',
      'b',
      'c',
      'c',
    ]);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('report_result echoes factsRejected / proposedOperationsRejected / evidenceDropped from report_task_result’s own answer (S5.6 #208 / #211 per-entry refusals, I16 included; legacy 650)', async () => {
    // Legacy 650: the refusals come back in the report's answer. Reading the Task back afterwards
    // cannot work — the report completed it and revoked this WorkerRun's Handle — so no get_task
    // handler is set here and none may be called.
    kernel.setHandler('report_task_result', () => ({
      ok: true,
      result: {
        id: 'task-1',
        status: 'completed',
        activityId: 'act-1',
        factIds: ['fact-a'],
        factsRejected: [
          {
            index: 1,
            linkType: 'runs_on',
            reason: 'meta_ontology_type',
            detail: 'ObjectType "Gatekeeper" is platform meta-ontology (I16)',
          },
          {
            index: 2,
            linkType: 'depends_on',
            reason: 'link_type_not_allowed',
            sourceType: 'Host',
            targetType: 'Service',
            expected: ['hosts'],
          },
        ],
        proposedOperationsRejected: [
          { index: 0, gatekeeperId: MADE_UP_GATEKEEPER_ID, reason: 'gatekeeper_not_found' },
          {
            index: 1,
            gatekeeperId: MADE_UP_GATEKEEPER_ID,
            reason: 'invalid_operation_name',
            problem: 'too_long',
            detail: 'Operation name "demo.long…" is longer than 128 characters',
          },
        ],
        evidenceDropped: [1],
      },
    }));
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await tool.execute(
      'call-1',
      {
        summary: 'restarted',
        factsToAssert: [
          { linkType: 'hosts', source: hostRef, target: serviceRef },
          {
            linkType: 'runs_on',
            source: hostRef,
            target: { objectType: 'Gatekeeper', identity: { name: 'docker' } },
          },
          { linkType: 'depends_on', source: hostRef, target: serviceRef },
        ],
        evidence: [
          { kind: 'command', content: { stdout: 'restarted' } },
          { kind: 'command', content: { stdout: 'x' }, factIndex: 9 },
        ],
        proposedOperations: [{ gatekeeperId: MADE_UP_GATEKEEPER_ID, operation: sampleOperation }],
      },
      undefined,
      undefined,
      fakeCtx(),
    );

    expect(result.terminate).toBe(true);
    const [firstPart] = result.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    expect(text).toContain('1 of 3 factsToAssert written as Facts');
    expect(text).toContain('Refused by the platform');
    expect(text).toContain(
      'factsToAssert[1] (runs_on): meta_ontology_type — ObjectType "Gatekeeper" is platform meta-ontology (I16)',
    );
    expect(text).toContain(
      'factsToAssert[2] (depends_on): link_type_not_allowed — expected ["hosts"]',
    );
    expect(text).toContain(
      `proposedOperations[0] (gatekeeperId ${MADE_UP_GATEKEEPER_ID}): gatekeeper_not_found`,
    );
    expect(text).toContain(
      `proposedOperations[1] (gatekeeperId ${MADE_UP_GATEKEEPER_ID}): invalid_operation_name — Operation name "demo.long…" is longer than 128 characters`,
    );
    expect(text).toContain('evidence[1]: dropped');
    expect(kernel.requests.filter((r) => r.capability === 'get_task')).toHaveLength(0);
    logSpy.mockRestore();
  });

  it('report_result against a kernel whose answer has no refusal lists shows none and never reads the Task back (legacy 650)', async () => {
    // A kernel from before legacy 650: `{id, status, activityId, factIds}` only.
    kernel.setHandler('report_task_result', () => ({
      ok: true,
      result: { id: 'task-1', status: 'completed', activityId: 'act-1', factIds: [] },
    }));
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await tool.execute(
      'call-1',
      {
        summary: 'x',
        factsToAssert: [{ linkType: 'hosts', source: hostRef, target: serviceRef }],
      },
      undefined,
      undefined,
      fakeCtx(),
    );

    expect(result.terminate).toBe(true);
    const [firstPart] = result.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    expect(text).toContain('Result contract accepted');
    expect(text).not.toContain('Refused');
    expect(kernel.requests.filter((r) => r.capability === 'get_task')).toHaveLength(0);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('report_result shows only the well-formed refusal entries of an answer whose lists hold anything else (legacy 650)', async () => {
    kernel.setHandler('report_task_result', () => ({
      ok: true,
      result: {
        id: 'task-1',
        status: 'completed',
        activityId: 'act-1',
        factIds: [],
        factsRejected: [
          null,
          'x',
          {
            index: 0,
            linkType: 'hosts',
            reason: 'undeclared_link_type',
            declaredBetween: ['runs_on: Container -> Host'],
          },
        ],
        proposedOperationsRejected: { index: 0, reason: 'gatekeeper_not_found' },
        evidenceDropped: [1, '2', null],
      },
    }));
    const tool = fake.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await tool.execute(
      'call-1',
      {
        summary: 'x',
        factsToAssert: [{ linkType: 'hosts', source: hostRef, target: serviceRef }],
      },
      undefined,
      undefined,
      fakeCtx(),
    );

    expect(result.terminate).toBe(true);
    const [firstPart] = result.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    const refusedLines = text.split('\n').filter((line) => line.startsWith('- '));
    expect(refusedLines).toEqual([
      // Legacy 968: an undeclared LinkType's refusal names what is declared between the types.
      '- factsToAssert[0] (hosts): undeclared_link_type — declared between these types: ["runs_on: Container -> Host"]',
      '- evidence[1]: dropped (its factIndex points outside factsToAssert)',
    ]);
    logSpy.mockRestore();
  });

  it('report_result on a network failure records the contract and terminates; agent_settled then re-sends it and exits 0', async () => {
    const unreachable = new KernelClient({
      kernelUrl: 'http://127.0.0.1:1',
      capabilityHandle: 'h',
      timeoutMs: 500,
    });
    const fake2 = createFakePi();
    registerWorkerMode(fake2.api, {
      kernelClient: unreachable,
      workspaceId: 'ws-1',
      taskId: 'task-1',
    });
    const tool = fake2.tools.get('report_result');
    if (!tool) throw new Error('report_result tool not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await tool.execute('call-1', { summary: 'x' }, undefined, undefined, fakeCtx());
    expect(result.terminate).toBe(true);
    const [firstPart] = result.content;
    const text = firstPart?.type === 'text' ? firstPart.text : '';
    expect(text).toContain('could not be reached');

    const agentSettled = fake2.handlers.get('agent_settled');
    if (!agentSettled) throw new Error('agent_settled handler not registered');
    await agentSettled({}, fakeCtx());
    await flushImmediate();
    // The fallback re-send also fails (still unreachable) — logged, and the exit is still 0.
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(logSpy).toHaveBeenCalledWith('nexttime-worker check=report_task_result result=fail');
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('the context handler injects Task input (get_task) and related facts (search) as a non-persisted custom message', async () => {
    kernel.setHandler('get_task', () => ({ ok: true, result: { input: 'restart the flaky pod' } }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [{ id: 'obj-1' }] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');

    const result = await contextHandler({ messages: [] }, fakeCtx());

    expect(result.messages).toHaveLength(1);
    const [message] = result.messages;
    expect(message.role).toBe('custom');
    expect(message.customType).toBe('nexttime-worker-context');
    expect(message.display).toBe(false);
    expect(message.content).toContain('restart the flaky pod');
    expect(message.content).toContain('Relevant facts');
    expect(message.content).not.toContain('### Skills');

    const getTaskCall = kernel.requests.find((r) => r.capability === 'get_task');
    expect(getTaskCall?.params).toEqual({ taskId: 'task-1' });
  });

  it('legacy 968: the context carries get_task’s ontology vocabulary ahead of the related facts, and no section without one', async () => {
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: {
        input: 'list the containers',
        ontologyVocabulary: {
          objectTypes: [
            { name: 'Container', identityKey: ['composeProjectId', 'serviceName'], relevant: true },
            { name: 'Host', identityKey: ['hostname'], relevant: true },
          ],
          linkTypes: [{ name: 'runs_on', domain: 'Container', range: 'Host', relevant: true }],
          omittedObjectTypes: 0,
          omittedLinkTypes: 0,
        },
      },
    }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [{ id: 'obj-1' }] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');

    const content = String(
      (await contextHandler({ messages: [] }, fakeCtx())).messages[0]?.content,
    );
    expect(content).toContain('### Ontology vocabulary');
    expect(content).toContain('- Container (composeProjectId, serviceName)');
    expect(content).toContain('- runs_on: Container -> Host');
    expect(content.indexOf('### Ontology vocabulary')).toBeLessThan(
      content.indexOf('### Relevant facts'),
    );

    const fake2 = createFakePi();
    registerWorkerMode(fake2.api, { kernelClient, workspaceId: 'ws-1', taskId: 'task-1' });
    kernel.setHandler('get_task', () => ({ ok: true, result: { input: 'list the containers' } }));
    const plainHandler = fake2.handlers.get('context');
    if (!plainHandler) throw new Error('context handler not registered');
    const plain = String((await plainHandler({ messages: [] }, fakeCtx())).messages[0]?.content);
    expect(plain).not.toContain('Ontology vocabulary');
  });

  it('legacy 968: the related facts in the context stay within their budget however many search returns', async () => {
    kernel.setHandler('get_task', () => ({ ok: true, result: { input: 'x' } }));
    kernel.setHandler('search', () => ({
      ok: true,
      result: {
        items: Array.from({ length: 50 }, (_, i) => ({
          id: `obj-${i}`,
          properties: { notes: 'z'.repeat(400) },
        })),
      },
    }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');

    const content = String(
      (await contextHandler({ messages: [] }, fakeCtx())).messages[0]?.content,
    );
    const facts = content.slice(content.indexOf('### Relevant facts'));
    const section = facts.split('\n### ')[0] ?? '';
    expect(section.length).toBeLessThanOrEqual(RELEVANT_FACTS_MAX_CHARS);
    expect(section).toMatch(/- … and \d+ more not shown$/);
  });

  it('S11 GO5d-1: a goal step with an output schema gets an "Output contract" section; a rework gets "Previous attempt" with what was refused', async () => {
    const outputSchema = {
      type: 'object',
      properties: { hosts: { type: 'array', items: { type: 'string' } } },
      required: ['hosts'],
    };
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: {
        input: { zone: 'lab' },
        outputSchema,
        reworkOf: {
          taskId: 'task-0',
          attempt: 1,
          rejectedOutput: {
            output: { hostz: ['a'] },
            problems: [
              { path: 'output.hosts', message: 'required, missing' },
              {
                path: 'output.hostz',
                message: 'not declared by the schema (additionalProperties is false)',
              },
            ],
            problemCount: 3,
            at: '2026-10-23T00:00:00.000Z',
          },
        },
      },
    }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');

    const result = await contextHandler({ messages: [] }, fakeCtx());
    const content = String(result.messages[0]?.content);
    expect(content).toContain('### Output contract');
    // W3-3d (W3-2 review, pi seat): a handoff is all the fresh attempt reads of this one.
    expect(content).toContain(
      'The fresh attempt reads only the summary, findings and output of that result, so put there the values the rest of the work needs.',
    );
    expect(content).toContain('"required": [');
    expect(content).toContain('### Previous attempt');
    expect(content).toContain('Attempt 1 of this step');
    expect(content).toContain('- output.hosts: required, missing');
    expect(content).toContain('- … and 1 more');
    expect(content).toContain('"hostz"');
    // The sections come after the Task input and before the facts.
    expect(content.indexOf('### Task input')).toBeLessThan(content.indexOf('### Output contract'));
    expect(content.indexOf('### Output contract')).toBeLessThan(
      content.indexOf('### Previous attempt'),
    );
  });

  it('S11 GO5d-1: a rework whose previous attempt never reached the platform says so; a plain Task gets neither section', async () => {
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: {
        input: 'x',
        outputSchema: null,
        reworkOf: { taskId: 't', attempt: 2, rejectedOutput: null },
      },
    }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');
    const result = await contextHandler({ messages: [] }, fakeCtx());
    const content = String(result.messages[0]?.content);
    expect(content).not.toContain('### Output contract');
    // Legacy 967 stage 3 (W3-2): also an attempt that handed off without the step's output, so
    // the wording names no cause.
    expect(content).toContain(
      'Attempt 2 of this step ended without a result the platform accepted: no report with an accepted output reached it.',
    );
    expect(content).not.toContain('### Continuing earlier work');

    const plain = createFakePi();
    registerWorkerMode(plain.api, { kernelClient, workspaceId: 'ws-1', taskId: 'task-1' });
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: { input: 'x', outputSchema: null, reworkOf: null },
    }));
    const plainHandler = plain.handlers.get('context');
    if (!plainHandler) throw new Error('context handler not registered');
    const plainResult = await plainHandler({ messages: [] }, fakeCtx());
    const plainContent = String(plainResult.messages[0]?.content);
    expect(plainContent).not.toContain('### Output contract');
    expect(plainContent).not.toContain('### Previous attempt');
  });

  it('legacy 967 stage 3 (W3-2): a continuation gets "Continuing earlier work" with the handoff it continues, after the output contract', async () => {
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: {
        input: { zone: 'lab' },
        outputSchema: { type: 'object' },
        reworkOf: null,
        continuationOf: {
          taskId: 'task-0',
          summary: 'scanned the first rack',
          findings: ['h1 and h2 answer'],
          unfinished: ['scan rack 2', 'scan rack 3'],
          actionRequests: [],
        },
      },
    }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');
    const content = String(
      (await contextHandler({ messages: [] }, fakeCtx())).messages[0]?.content,
    );
    const section = content
      .slice(content.indexOf('### Continuing earlier work'))
      .split('\n### ')[0];
    expect(section).toBe(
      [
        '### Continuing earlier work',
        'This Task continues earlier work (task-0), which stopped near its token budget with work left. What it handed off:',
        'Summary: scanned the first rack',
        'Findings:',
        '- h1 and h2 answer',
        'Still to do:',
        '- scan rack 2',
        '- scan rack 3',
        'Pick up from there: do what is still to do without redoing what is done, and report the whole result once you are done. If you stop before the end, list what is left in `unfinished` again.',
      ].join('\n'),
    );
    expect(content.indexOf('### Output contract')).toBeLessThan(
      content.indexOf('### Continuing earlier work'),
    );
    expect(content).not.toContain('### Previous attempt');
  });

  it('legacy 967 stage 3 (W3-2): a handoff with no findings is shown without them', async () => {
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: { input: 'x', continuationOf: { taskId: 't', summary: 's', unfinished: ['u'] } },
    }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');
    const content = String(
      (await contextHandler({ messages: [] }, fakeCtx())).messages[0]?.content,
    );
    expect(content).toContain('Summary: s\nStill to do:\n- u');
    expect(content).not.toContain('Findings:');
  });

  // W3-2 review (pi seat): each way a handoff fails to read as one, on its own.
  it.each([
    ['a summary that is not text', { taskId: 't', summary: 7, unfinished: ['u'] }],
    ['nothing left to do', { taskId: 't', summary: 's', unfinished: [] }],
    ['an item still to do that is not text', { taskId: 't', summary: 's', unfinished: ['u', 3] }],
  ])('legacy 967 stage 3 (W3-2): a handoff with %s is not shown', async (_case, continuationOf) => {
    kernel.setHandler('get_task', () => ({ ok: true, result: { input: 'x', continuationOf } }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');
    const content = String(
      (await contextHandler({ messages: [] }, fakeCtx())).messages[0]?.content,
    );
    expect(content).toContain('### Task input');
    expect(content).not.toContain('### Continuing earlier work');
  });

  it('legacy 967 stage 3 (W3-3d): a continuation is shown the output so far and the execute requests its chain made, with what not to ask again', async () => {
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: {
        input: 'x',
        continuationOf: {
          taskId: 'task-1',
          summary: 'restarted two hosts',
          findings: ['h3 needs a person'],
          unfinished: ['restart h4'],
          output: { restarted: ['h1', 'h2'] },
          actionRequests: [
            {
              id: 'r-1',
              taskId: 'task-0',
              gatekeeperId: 'gate-1',
              operation: 'hosts.restart',
              status: 'executed',
              failureKind: null,
              target: { objectType: 'Host', identity: ['h1'] },
            },
            {
              id: 'r-2',
              taskId: 'task-1',
              gatekeeperId: 'gate-1',
              operation: 'hosts.restart',
              status: 'failed',
              failureKind: 'outcome_unknown',
              target: { objectType: 'Host', identity: ['h3'] },
              reconciliation: { verdict: 'effect_absent', reexecute: false },
            },
            {
              id: 'r-3',
              taskId: 'task-1',
              gatekeeperId: 'gate-1',
              operation: 'hosts.drain',
              status: 'pending_approval',
              failureKind: null,
              target: null,
            },
            {
              id: 'r-4',
              taskId: 'task-1',
              gatekeeperId: 'gate-1',
              operation: 'hosts.restart',
              status: 'failed',
              failureKind: 'outcome_unknown',
              target: { objectType: 'Host', identity: ['h5'] },
              reconciliation: { verdict: 'effect_absent', reexecute: true },
            },
            {
              id: 'r-5',
              taskId: 'task-1',
              gatekeeperId: 'gate-2',
              operation: 'hosts.drain',
              status: 'failed',
              failureKind: 'not_delivered',
              target: { objectType: 'Host', identity: ['h6'] },
            },
          ],
          moreActionRequests: 2,
        },
      },
    }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');
    const content = String(
      (await contextHandler({ messages: [] }, fakeCtx())).messages[0]?.content,
    );
    const section = content
      .slice(content.indexOf('### Continuing earlier work'))
      .split('\n### ')[0];
    expect(section).toBe(
      [
        '### Continuing earlier work',
        'This Task continues earlier work (task-1), which stopped near its token budget with work left. What it handed off:',
        'Summary: restarted two hosts',
        'Findings:',
        '- h3 needs a person',
        'Its `output` so far:',
        '```json\n{\n  "restarted": [\n    "h1",\n    "h2"\n  ]\n}\n```',
        'Execute requests made so far, oldest first (2 older ones not shown):',
        '- hosts.restart on Host h1 (gate gate-1): executed',
        '- hosts.restart on Host h3 (gate gate-1): failed, outcome unknown; checked: effect_absent',
        '- hosts.drain (gate gate-1): pending_approval',
        '- hosts.restart on Host h5 (gate gate-1): failed, outcome unknown; checked: effect_absent, to run again',
        '- hosts.drain on Host h6 (gate gate-2): failed, not delivered',
        'Do not request again an action that ran or still waits for its decision. One rejected, refused, expired or withdrawn, or one that failed before it ran, may be requested again if it is still needed: it is decided again. One whose outcome is unknown is not requested again unless a person decided to run it again, and while nobody has checked it, no other request of its operation is made: list it in `unfinished` for a person to check.',
        'Still to do:',
        '- restart h4',
        'Pick up from there: do what is still to do without redoing what is done, and report the whole result once you are done. If you stop before the end, list what is left in `unfinished` again.',
      ].join('\n'),
    );
  });

  it('the search query drops secret-named fields of the Task input before it is cut to 200 characters (review of #549, B3)', async () => {
    // Synthetic: a plain word only the field name gives away.
    const plain = 'hunter2-plain-word';
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: { input: { job: 'migrate', db: { host: 'db-1', password: plain }, apiKey: plain } },
    }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');

    await contextHandler({ messages: [] }, fakeCtx());

    const searchCall = kernel.requests.find((r) => r.capability === 'search');
    expect(searchCall?.params).toEqual({ query: '{"job":"migrate","db":{"host":"db-1"}}' });
    expect(toSearchQuery('restart the flaky pod')).toBe('restart the flaky pod');
    expect(toSearchQuery({ text: 'x'.repeat(300) })).toHaveLength(200);
  });

  it('a Worker whose Handle holds no search (get_task callerCapabilities) does not call it; one that holds it does (legacy 761)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: {
        input: 'restart the flaky pod',
        callerCapabilities: ['get_task', 'report_task_result'],
      },
    }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [{ id: 'obj-1' }] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');

    const result = await contextHandler({ messages: [] }, fakeCtx());

    expect(kernel.requests.filter((r) => r.capability === 'search')).toHaveLength(0);
    const content = String(result.messages[0]?.content);
    expect(content).toContain('restart the flaky pod');
    expect(content).not.toContain('Relevant facts');
    // Nothing was refused, so nothing is logged as a kernel error.
    expect(errorSpy).not.toHaveBeenCalled();

    const granted = createFakePi();
    registerWorkerMode(granted.api, { kernelClient, workspaceId: 'ws-1', taskId: 'task-1' });
    kernel.setHandler('get_task', () => ({
      ok: true,
      result: { input: 'restart the flaky pod', callerCapabilities: ['get_task', 'search'] },
    }));
    const grantedHandler = granted.handlers.get('context');
    if (!grantedHandler) throw new Error('context handler not registered');
    const grantedResult = await grantedHandler({ messages: [] }, fakeCtx());
    expect(kernel.requests.filter((r) => r.capability === 'search')).toHaveLength(1);
    expect(String(grantedResult.messages[0]?.content)).toContain('Relevant facts');
    errorSpy.mockRestore();

    // No list (a kernel before legacy 761) or not an array: the call is made, the kernel decides.
    expect(holdsCapability(undefined, 'search')).toBe(true);
    expect(holdsCapability('search', 'search')).toBe(true);
    expect(holdsCapability([], 'search')).toBe(false);
    expect(holdsCapability(['search'], 'search')).toBe(true);
  });

  it('the context handler caches Task input across calls (one get_task round trip)', async () => {
    kernel.setHandler('get_task', () => ({ ok: true, result: { input: 'x' } }));
    kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');

    await contextHandler({ messages: [] }, fakeCtx());
    await contextHandler({ messages: [] }, fakeCtx());

    expect(kernel.requests.filter((r) => r.capability === 'get_task')).toHaveLength(1);
  });

  it('the context handler degrades to unchanged messages (and does not cache) when get_task fails', async () => {
    const contextHandler = fake.handlers.get('context');
    if (!contextHandler) throw new Error('context handler not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await contextHandler({ messages: [] }, fakeCtx());

    expect(result).toBeUndefined();
    errorSpy.mockRestore();
  });

  describe('budget notice (legacy 967 stage 1)', () => {
    function assistantEnd(input: number, output: number) {
      return {
        message: {
          role: 'assistant',
          content: [],
          usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output },
        },
      };
    }

    /** A provider payload whose last message is `lastText` with pi-ai's breakpoint on it. */
    function payloadEndingWith(lastText: string) {
      return {
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'history' }] },
          {
            role: 'user',
            content: [{ type: 'text', text: lastText, cache_control: { type: 'ephemeral' } }],
          },
        ],
      };
    }

    beforeEach(() => {
      kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
    });

    function handler(name: string): Handler {
      const found = fake.handlers.get(name);
      if (!found) throw new Error(`${name} handler not registered`);
      return found;
    }

    it('goes last, once less than three times the last call’s charge is left, and stays with the same text; the breakpoint moves off it', async () => {
      kernel.setHandler('get_task', () => ({
        ok: true,
        result: { input: 'x', tokenBudget: 10_000, tokensUsed: 6000 },
      }));
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const context = handler('context');
      const messageEnd = handler('message_end');
      const beforeRequest = handler('before_provider_request');

      const first = await context({ messages: [] }, fakeCtx());
      expect(first.messages.map((m: { customType?: string }) => m.customType)).toEqual([
        'nexttime-worker-context',
      ]);
      // No notice on this call: a request is left as pi-ai built it.
      const untouched = payloadEndingWith(BUDGET_HINT_TEXT);
      beforeRequest({ payload: untouched });
      expect(untouched.messages[1]?.content[0]).toHaveProperty('cache_control');

      messageEnd(assistantEnd(900, 100), fakeCtx()); // 3000 left, 3 × 1000 = 3000: not yet
      expect((await context({ messages: [] }, fakeCtx())).messages).toHaveLength(1);

      messageEnd(assistantEnd(900, 101), fakeCtx()); // 1999 left, 3 × 1001 = 3003
      // Only an assistant message is a model call.
      messageEnd(
        { message: { role: 'toolResult', content: [], usage: { input: 99_999 } } },
        fakeCtx(),
      );
      const second = await context({ messages: [] }, fakeCtx());
      expect(second.messages.map((m: { customType?: string }) => m.customType)).toEqual([
        'nexttime-worker-context',
        'nexttime-worker-budget-notice',
      ]);
      const notice = second.messages[1];
      expect(notice.role).toBe('custom');
      expect(notice.display).toBe(false);
      expect(notice.content).toBe(BUDGET_HINT_TEXT);

      const payload = payloadEndingWith(BUDGET_HINT_TEXT);
      beforeRequest({ payload });
      expect(payload.messages[1]?.content[0]).not.toHaveProperty('cache_control');
      expect(payload.messages[0]?.content[0]).toHaveProperty('cache_control');

      messageEnd(assistantEnd(1, 0), fakeCtx());
      const third = await context({ messages: [] }, fakeCtx());
      expect(third.messages[1]?.content).toBe(BUDGET_HINT_TEXT);
      expect(
        logSpy.mock.calls.filter(([line]) => String(line).includes('check=budget_notice')),
      ).toEqual([['nexttime-worker check=budget_notice result=shown charged=8001 budget=10000']]);
      logSpy.mockRestore();
    });

    it('starts from what get_task says the kernel counted and counts a re-read at its weight (legacy 967 stage 2)', async () => {
      kernel.setHandler('get_task', () => ({
        ok: true,
        result: {
          input: 'x',
          tokenBudget: 10_000,
          tokensUsed: 9000,
          tokensCounted: 4000,
          cacheReadPermille: 100,
        },
      }));
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const context = handler('context');
      const messageEnd = handler('message_end');
      await context({ messages: [] }, fakeCtx());
      // 900 + 100 new and 20,000 re-read at one tenth: 3000. Counted in full it would be 21,000,
      // past the budget already.
      messageEnd(
        {
          message: {
            role: 'assistant',
            content: [],
            usage: { input: 900, output: 100, cacheRead: 20_000, cacheWrite: 0 },
          },
        },
        fakeCtx(),
      );
      // 3000 left, 3 × 3000 = 9000: the notice, at what the kernel will count.
      expect((await context({ messages: [] }, fakeCtx())).messages).toHaveLength(2);
      expect(
        logSpy.mock.calls.filter(([line]) => String(line).includes('check=budget_notice')),
      ).toEqual([['nexttime-worker check=budget_notice result=shown charged=7000 budget=10000']]);
      logSpy.mockRestore();
    });

    it('is never given for a Task without a budget, and the breakpoint is left where pi-ai put it', async () => {
      kernel.setHandler('get_task', () => ({
        ok: true,
        result: { input: 'x', tokenBudget: null, tokensUsed: 0 },
      }));
      const context = handler('context');
      await context({ messages: [] }, fakeCtx());
      handler('message_end')(assistantEnd(1_000_000, 0), fakeCtx());
      const result = await context({ messages: [] }, fakeCtx());
      expect(result.messages).toHaveLength(1);
      const payload = payloadEndingWith(BUDGET_HINT_TEXT);
      handler('before_provider_request')({ payload });
      expect(payload.messages[1]?.content[0]).toHaveProperty('cache_control');
    });

    it('counts a compaction pi gives no usage for, conservatively', async () => {
      kernel.setHandler('get_task', () => ({
        ok: true,
        result: { input: 'x', tokenBudget: 200_000, tokensUsed: 0 },
      }));
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const context = handler('context');
      await context({ messages: [] }, fakeCtx());
      handler('message_end')(assistantEnd(10_000, 500), fakeCtx());
      expect((await context({ messages: [] }, fakeCtx())).messages).toHaveLength(1);
      handler('session_before_compact')(
        { preparation: { tokensBefore: 150_000, settings: { reserveTokens: 16_384 } } },
        fakeCtx(),
      );
      handler('session_compact')({ compactionEntry: { summary: 's' } }, fakeCtx());
      // 10,500 + 150,000 + 13,107 = 173,607: 26,393 left, under 3 × 10,500.
      expect((await context({ messages: [] }, fakeCtx())).messages).toHaveLength(2);
      logSpy.mockRestore();
    });
  });

  it('agent_settled after an accepted report_result posts nothing more and still exits 0 exactly once (the exit must not depend on the post having happened here)', async () => {
    kernel.setHandler('report_task_result', () => ({ ok: true, result: { status: 'completed' } }));
    const reportResultTool = fake.tools.get('report_result');
    if (!reportResultTool) throw new Error('report_result tool not registered');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await reportResultTool.execute(
      'call-1',
      { summary: 'pong', findings: [] },
      undefined,
      undefined,
      fakeCtx('/workspace/.pi/sessions/abc.jsonl'),
    );

    const agentSettled = fake.handlers.get('agent_settled');
    if (!agentSettled) throw new Error('agent_settled handler not registered');
    await agentSettled({}, fakeCtx('/workspace/.pi/sessions/abc.jsonl'));
    await flushImmediate();

    const reportCalls = kernel.requests.filter((r) => r.capability === 'report_task_result');
    expect(reportCalls).toHaveLength(1);
    expect(reportCalls[0]?.params).toMatchObject({
      summary: 'pong',
      sessionJsonlPath: '/workspace/.pi/sessions/abc.jsonl',
    });
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
    logSpy.mockRestore();
  });

  it('agent_settled synthesizes a fallback contract from the final assistant text when report_result was never called', async () => {
    kernel.setHandler('report_task_result', () => ({ ok: true, result: { status: 'completed' } }));
    const agentEnd = fake.handlers.get('agent_end');
    const agentSettled = fake.handlers.get('agent_settled');
    if (!agentEnd || !agentSettled) throw new Error('handlers not registered');

    agentEnd({
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Nothing to report.' }] }],
    });
    await agentSettled({}, fakeCtx());
    await flushImmediate();

    const reportCall = kernel.requests.find((r) => r.capability === 'report_task_result');
    expect(reportCall?.params).toMatchObject({
      summary: 'Nothing to report.',
      findings: [],
      factsToAssert: [],
    });
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('agent_settled still exits 0 even when report_task_result itself fails', async () => {
    // no handler registered -> fake kernel 404s.
    const agentSettled = fake.handlers.get('agent_settled');
    if (!agentSettled) throw new Error('agent_settled handler not registered');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await agentSettled({}, fakeCtx());
    await flushImmediate();

    expect(exitSpy).toHaveBeenCalledWith(0);
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('agent_settled only posts/exits once even if it somehow fires twice', async () => {
    kernel.setHandler('report_task_result', () => ({ ok: true, result: { status: 'completed' } }));
    const agentSettled = fake.handlers.get('agent_settled');
    if (!agentSettled) throw new Error('agent_settled handler not registered');

    await agentSettled({}, fakeCtx());
    await flushImmediate();
    await agentSettled({}, fakeCtx());
    await flushImmediate();

    expect(kernel.requests.filter((r) => r.capability === 'report_task_result')).toHaveLength(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });

  describe('tool-call records (legacy 155)', () => {
    async function readTask(callerCapabilities: readonly string[] | undefined): Promise<void> {
      kernel.setHandler('get_task', () => ({
        ok: true,
        result: {
          input: 'restart web-1',
          ...(callerCapabilities ? { callerCapabilities } : {}),
        },
      }));
      kernel.setHandler('search', () => ({ ok: true, result: { items: [] } }));
      const contextHandler = fake.handlers.get('context');
      if (!contextHandler) throw new Error('context handler not registered');
      await contextHandler({ messages: [] }, fakeCtx());
    }

    function runTool(id: string, toolName = 'bash'): void {
      const start = fake.handlers.get('tool_execution_start');
      const end = fake.handlers.get('tool_execution_end');
      if (!start || !end) throw new Error('tool execution handlers not registered');
      start({ type: 'tool_execution_start', toolCallId: id, toolName, args: { command: id } });
      end({
        type: 'tool_execution_end',
        toolCallId: id,
        toolName,
        result: { content: [{ type: 'text', text: `${id} ok` }] },
        isError: false,
      });
    }

    const order = () =>
      kernel.requests
        .filter(
          (r) => r.capability === 'report_tool_calls' || r.capability === 'report_task_result',
        )
        .map((r) =>
          r.capability === 'report_tool_calls'
            ? (r.params as { calls: { toolCallId: string }[] }).calls.map((c) => c.toolCallId)
            : 'result',
        );

    it('sends every finished call before the result, and none after it', async () => {
      kernel.setHandler('report_tool_calls', async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          ok: true,
          result: { workerRunId: 'run-1', stored: 1, alreadyStored: 0, overLimit: 0 },
        };
      });
      kernel.setHandler('report_task_result', () => ({
        ok: true,
        result: { status: 'completed' },
      }));
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await readTask(['get_task', 'report_task_result', 'report_tool_calls']);
      runTool('call-1');
      runTool('call-2');

      const tool = fake.tools.get('report_result');
      if (!tool) throw new Error('report_result tool not registered');
      runTool('call-3');
      await tool.execute('call-report', { summary: 'done' }, undefined, undefined, fakeCtx());
      // The accepted report_result call's own end, after its Handle was revoked: not sent.
      runTool('call-after');
      await new Promise((resolve) => setTimeout(resolve, 30));

      const seen = order();
      expect(seen.at(-1)).toBe('result');
      expect(seen.slice(0, -1).flat()).toEqual(['call-1', 'call-2', 'call-3']);
      logSpy.mockRestore();
    });

    it('sends none when get_task does not list report_tool_calls', async () => {
      kernel.setHandler('report_task_result', () => ({
        ok: true,
        result: { status: 'completed' },
      }));
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await readTask(['get_task', 'report_task_result']);
      runTool('call-1');
      const agentSettled = fake.handlers.get('agent_settled');
      if (!agentSettled) throw new Error('agent_settled handler not registered');
      await agentSettled({}, fakeCtx());
      await flushImmediate();
      expect(order()).toEqual(['result']);
      logSpy.mockRestore();
    });

    it('at agent_settled, reports the calls still open as not finished, before the fallback result', async () => {
      kernel.setHandler('report_tool_calls', () => ({
        ok: true,
        result: { workerRunId: 'run-1', stored: 1, alreadyStored: 0, overLimit: 0 },
      }));
      kernel.setHandler('report_task_result', () => ({
        ok: true,
        result: { status: 'completed' },
      }));
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await readTask(['report_tool_calls']);
      const start = fake.handlers.get('tool_execution_start');
      start?.({ type: 'tool_execution_start', toolCallId: 'hung', toolName: 'bash', args: {} });

      const agentSettled = fake.handlers.get('agent_settled');
      if (!agentSettled) throw new Error('agent_settled handler not registered');
      await agentSettled({}, fakeCtx());
      await flushImmediate();

      expect(order()).toEqual([['hung'], 'result']);
      const report = kernel.requests.find((r) => r.capability === 'report_tool_calls');
      expect((report?.params as { calls: { outcome: string }[] }).calls[0]?.outcome).toBe(
        'not_finished',
      );
      expect(exitSpy).toHaveBeenCalledWith(0);
      logSpy.mockRestore();
    });
  });
});
