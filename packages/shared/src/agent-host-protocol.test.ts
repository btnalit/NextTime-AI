import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AgentHostHelloFrameSchema,
  AgentHostToKernelFrameSchema,
  AgentRuntimeEventWireSchema,
  KernelStartTurnCommandSchema,
  KernelStopTurnCommandSchema,
  KernelToAgentHostFrameSchema,
  MODEL_CALL_FAILURE_VALUES,
  TURN_MODEL_REFUSAL_VALUES,
} from './agent-host-protocol.js';

/** agent-host-protocol.test: pure schema tests, no I/O — mirrors handle-token.test.ts's own
 *  "unit, no filesystem/DB" style for a shared wire primitive. */

function correlation() {
  return {
    workspaceId: randomUUID(),
    chatId: randomUUID(),
    turnId: randomUUID(),
    principalId: randomUUID(),
  };
}

describe('AgentRuntimeEventWireSchema', () => {
  it('accepts every variant with exactly its own fields plus the four correlation fields', () => {
    const variants: unknown[] = [
      { type: 'textDelta', delta: 'hi', ...correlation() },
      { type: 'toolCallStarted', toolCallId: 'call_1', name: 'search', ...correlation() },
      {
        type: 'toolCallStarted',
        toolCallId: 'call_1',
        name: 'search',
        args: { query: 'x' },
        ...correlation(),
      },
      { type: 'toolCallEnded', toolCallId: 'call_1', ...correlation() },
      { type: 'toolCallEnded', toolCallId: 'call_1', result: { ok: true }, ...correlation() },
      // W7: toolCallEnded.isError
      {
        type: 'toolCallEnded',
        toolCallId: 'call_1',
        result: { ok: false },
        isError: true,
        ...correlation(),
      },
      { type: 'message', role: 'assistant', content: { text: 'hi' }, ...correlation() },
      { type: 'message', role: 'tool', content: { text: 'result' }, ...correlation() },
      { type: 'turnEnded', status: 'completed', ...correlation() },
      { type: 'turnEnded', status: 'interrupted', ...correlation() },
      { type: 'turnEnded', status: 'failed', ...correlation() },
    ];

    for (const variant of variants) {
      expect(AgentRuntimeEventWireSchema.safeParse(variant).success).toBe(true);
    }
  });

  it('rejects an unknown discriminant, a missing correlation field, and an unknown status', () => {
    expect(
      AgentRuntimeEventWireSchema.safeParse({ type: 'notAThing', ...correlation() }).success,
    ).toBe(false);
    expect(
      AgentRuntimeEventWireSchema.safeParse({
        type: 'textDelta',
        delta: 'hi',
        chatId: randomUUID(),
        turnId: randomUUID(),
        principalId: randomUUID(),
        // workspaceId missing
      }).success,
    ).toBe(false);
    expect(
      AgentRuntimeEventWireSchema.safeParse({
        type: 'turnEnded',
        status: 'succeeded', // not one of completed/interrupted/failed
        ...correlation(),
      }).success,
    ).toBe(false);
  });

  it('turnEnded.modelRefusal (legacy 168): a known value parses; an unknown one reads as absent and keeps the frame', () => {
    const known = AgentRuntimeEventWireSchema.safeParse({
      type: 'turnEnded',
      status: 'completed',
      modelRefusal: 'unbound_source',
      ...correlation(),
    });
    expect(known.success).toBe(true);
    if (known.success) {
      expect((known.data as { modelRefusal?: string }).modelRefusal).toBe('unbound_source');
    }

    // A newer agent-host's new refusal must not cost the kernel the Turn's end.
    for (const unknown of ['budget_exhausted', 42, null]) {
      const parsed = AgentRuntimeEventWireSchema.safeParse({
        type: 'turnEnded',
        status: 'completed',
        modelRefusal: unknown,
        ...correlation(),
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect((parsed.data as { modelRefusal?: string }).modelRefusal).toBeUndefined();
        expect(parsed.data.type).toBe('turnEnded');
      }
    }

    const without = AgentRuntimeEventWireSchema.safeParse({
      type: 'turnEnded',
      status: 'completed',
      ...correlation(),
    });
    expect(without.success).toBe(true);
    if (without.success) {
      expect('modelRefusal' in without.data && without.data.modelRefusal !== undefined).toBe(false);
    }
  });

  it('turnEnded.modelRefusal (legacy 1066): the closed set is unbound, refused, rate limited and upstream error, and each parses', () => {
    expect(TURN_MODEL_REFUSAL_VALUES).toEqual([
      'unbound_source',
      'refused',
      'rate_limited',
      'upstream_error',
    ]);
    expect(MODEL_CALL_FAILURE_VALUES).toEqual(['refused', 'rate_limited', 'upstream_error']);
    for (const value of TURN_MODEL_REFUSAL_VALUES) {
      const parsed = AgentRuntimeEventWireSchema.safeParse({
        type: 'turnEnded',
        status: 'completed',
        modelRefusal: value,
        ...correlation(),
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect((parsed.data as { modelRefusal?: string }).modelRefusal).toBe(value);
      }
    }
  });

  it('toolCallEnded.isError: parses true, rejects a non-boolean, and omitted stays omitted', () => {
    const withError = AgentRuntimeEventWireSchema.safeParse({
      type: 'toolCallEnded',
      toolCallId: 'call_1',
      isError: true,
      ...correlation(),
    });
    expect(withError.success).toBe(true);
    if (withError.success) {
      expect((withError.data as { isError?: boolean }).isError).toBe(true);
    }

    expect(
      AgentRuntimeEventWireSchema.safeParse({
        type: 'toolCallEnded',
        toolCallId: 'call_1',
        isError: 'yes',
        ...correlation(),
      }).success,
    ).toBe(false);

    const withoutError = AgentRuntimeEventWireSchema.safeParse({
      type: 'toolCallEnded',
      toolCallId: 'call_1',
      ...correlation(),
    });
    expect(withoutError.success).toBe(true);
    if (withoutError.success) {
      expect((withoutError.data as { isError?: boolean }).isError).toBeUndefined();
    }
  });

  it('rejects an extra unknown field (strict object)', () => {
    expect(
      AgentRuntimeEventWireSchema.safeParse({
        type: 'textDelta',
        delta: 'hi',
        ...correlation(),
        extra: 'nope',
      }).success,
    ).toBe(false);
  });
});

describe('AgentHostToKernelFrameSchema', () => {
  it('accepts hello, turnAccepted, turnRejected, and runtimeEvent frames', () => {
    expect(
      AgentHostToKernelFrameSchema.safeParse({ type: 'hello', instanceId: randomUUID() }).success,
    ).toBe(true);
    expect(
      AgentHostToKernelFrameSchema.safeParse({ type: 'turnAccepted', turnId: randomUUID() })
        .success,
    ).toBe(true);
    expect(
      AgentHostToKernelFrameSchema.safeParse({
        type: 'turnRejected',
        turnId: randomUUID(),
        reason: 'container failed to spawn',
      }).success,
    ).toBe(true);
    expect(
      AgentHostToKernelFrameSchema.safeParse({
        type: 'runtimeEvent',
        event: { type: 'textDelta', delta: 'hi', ...correlation() },
      }).success,
    ).toBe(true);
  });

  it('rejects a kernel->agent-host frame sent on the wrong channel', () => {
    const startTurn = {
      type: 'startTurn',
      ...correlation(),
      prompt: 'hello',
      handle: 'jwt-token',
      kernelLlmUrl: 'http://llm-proxy:8082',
    };
    expect(AgentHostToKernelFrameSchema.safeParse(startTurn).success).toBe(false);
    expect(KernelToAgentHostFrameSchema.safeParse(startTurn).success).toBe(true);
  });

  it('AgentHostHelloFrameSchema requires a non-empty instanceId', () => {
    expect(AgentHostHelloFrameSchema.safeParse({ type: 'hello' }).success).toBe(false);
  });

  it('R-56: every frame but hello takes an optional positive integer seq; turnUnknown is a frame', () => {
    const turnId = randomUUID();
    for (const frame of [
      { type: 'turnAccepted', turnId, seq: 1 },
      { type: 'turnRejected', turnId, reason: 'busy', seq: 2 },
      { type: 'turnRejected', turnId, reason: 'busy', busyTurnId: randomUUID(), seq: 2 },
      { type: 'runtimeEvent', event: { type: 'textDelta', delta: 'hi', ...correlation() }, seq: 3 },
      { type: 'turnUnknown', turnId, seq: 4 },
      { type: 'turnUnknown', turnId },
    ]) {
      expect(AgentHostToKernelFrameSchema.safeParse(frame).success).toBe(true);
    }
    expect(
      AgentHostToKernelFrameSchema.safeParse({ type: 'turnAccepted', turnId, seq: 0 }).success,
    ).toBe(false);
    expect(
      AgentHostToKernelFrameSchema.safeParse({ type: 'turnAccepted', turnId, seq: 1.5 }).success,
    ).toBe(false);
    expect(
      AgentHostToKernelFrameSchema.safeParse({ type: 'hello', instanceId: turnId, seq: 1 }).success,
    ).toBe(false);
  });
});

describe('KernelToAgentHostFrameSchema', () => {
  it('accepts startTurn and stopTurn commands', () => {
    const startTurn = {
      type: 'startTurn',
      ...correlation(),
      prompt: '<!--nexttime:turn_id=abc-->\nhello',
      handle: 'jwt-token',
      kernelLlmUrl: 'http://llm-proxy:8082',
    };
    expect(KernelStartTurnCommandSchema.safeParse(startTurn).success).toBe(true);
    expect(KernelToAgentHostFrameSchema.safeParse(startTurn).success).toBe(true);

    const stopTurn = { type: 'stopTurn', turnId: randomUUID(), principalId: randomUUID() };
    expect(KernelStopTurnCommandSchema.safeParse(stopTurn).success).toBe(true);
    expect(KernelToAgentHostFrameSchema.safeParse(stopTurn).success).toBe(true);
  });

  it('accepts an optional egressDeny on startTurn (feat/egress-definition-lists)', () => {
    const startTurn = {
      type: 'startTurn',
      ...correlation(),
      prompt: '<!--nexttime:turn_id=abc-->\nhello',
      handle: 'jwt-token',
      kernelLlmUrl: 'http://llm-proxy:8082',
      egressDeny: ['blocked.example.com'],
    };
    expect(KernelStartTurnCommandSchema.safeParse(startTurn).success).toBe(true);
  });

  it('image: accepts omitted or a non-empty string, rejects an empty string (P3 hotfix, post-v0.16.0 review)', () => {
    const base = {
      type: 'startTurn',
      ...correlation(),
      prompt: '<!--nexttime:turn_id=abc-->\nhello',
      handle: 'jwt-token',
      kernelLlmUrl: 'http://llm-proxy:8082',
    };
    expect(KernelStartTurnCommandSchema.safeParse(base).success).toBe(true);
    expect(
      KernelStartTurnCommandSchema.safeParse({
        ...base,
        image: 'nexttime-ai-worker-runtime:v1',
      }).success,
    ).toBe(true);
    expect(KernelStartTurnCommandSchema.safeParse({ ...base, image: '' }).success).toBe(false);
  });

  it("images (C-005 AT3): pi's prompt images, one or more, of the three image types", () => {
    const base = {
      type: 'startTurn',
      ...correlation(),
      prompt: '<!--nexttime:turn_id=abc-->\nwhat is this?',
      handle: 'jwt-token',
      kernelLlmUrl: 'http://llm-proxy:8082',
    };
    const png = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
    const ok = (images: unknown) =>
      KernelStartTurnCommandSchema.safeParse({ ...base, images }).success;
    expect(ok([png])).toBe(true);
    expect(ok([png, { ...png, mimeType: 'image/jpeg' }, { ...png, mimeType: 'image/webp' }])).toBe(
      true,
    );
    // Named only when there is one; never another type, no empty data, nothing else on an item.
    expect(ok([])).toBe(false);
    expect(ok([{ ...png, mimeType: 'image/gif' }])).toBe(false);
    expect(ok([{ ...png, mimeType: 'image/svg+xml' }])).toBe(false);
    expect(ok([{ ...png, data: '' }])).toBe(false);
    expect(ok([{ ...png, type: 'text' }])).toBe(false);
    expect(ok([{ ...png, url: 'https://example.com/a.png' }])).toBe(false);
  });

  it('rejects an agent-host->kernel frame sent on the wrong channel', () => {
    expect(
      KernelToAgentHostFrameSchema.safeParse({ type: 'hello', instanceId: randomUUID() }).success,
    ).toBe(false);
  });

  it('R-56: ack carries a required positive integer seq', () => {
    expect(KernelToAgentHostFrameSchema.safeParse({ type: 'ack', seq: 12 }).success).toBe(true);
    expect(KernelToAgentHostFrameSchema.safeParse({ type: 'ack' }).success).toBe(false);
    expect(KernelToAgentHostFrameSchema.safeParse({ type: 'ack', seq: 0 }).success).toBe(false);
  });
});
