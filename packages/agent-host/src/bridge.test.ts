import { describe, expect, it } from 'vitest';
import {
  buildAbortCommand,
  buildPromptCommand,
  buildSwitchSessionCommand,
  modelRefusalOf,
  translatePiEvent,
} from './bridge.js';

/**
 * bridge.test: pi 0.84.4 RPC event fixtures (hand-written per `docs/rpc.md`'s own documented
 * shapes — see bridge.ts's module doc comment for the exact pi source paths this was verified
 * against) -> platform `AgentRuntimeEvent` translation. Pure, no I/O. Re-checked against a real
 * pi 0.87.1 `--mode rpc` capture for the upgrade: every fixture shape below still matches; the one
 * new 0.87.1 record (a `role: 'system'` transcript message) has its own case under message_end.
 */

describe('translatePiEvent — message_update', () => {
  it('translates a text_delta into textDelta', () => {
    const result = translatePiEvent({
      type: 'message_update',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { total: 0, totalFromProvider: false },
      },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello' },
    });
    expect(result).toEqual({ kind: 'event', fields: { type: 'textDelta', delta: 'Hello' } });
  });

  it('ignores every other assistantMessageEvent sub-type', () => {
    for (const sub of [
      { type: 'text_start', contentIndex: 0 },
      { type: 'text_end', contentIndex: 0, content: 'Hello' },
      { type: 'thinking_delta', contentIndex: 0, delta: 'hmm' },
      { type: 'toolcall_start', contentIndex: 1, id: 'call_1', toolName: 'search' },
      { type: 'toolcall_delta', contentIndex: 1, delta: '{"q":' },
    ]) {
      const result = translatePiEvent({
        type: 'message_update',
        usage: {},
        assistantMessageEvent: sub,
      });
      expect(result).toEqual({ kind: 'none' });
    }
  });

  it('ignores an empty text_delta', () => {
    const result = translatePiEvent({
      type: 'message_update',
      usage: {},
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '' },
    });
    expect(result).toEqual({ kind: 'none' });
  });
});

describe('translatePiEvent — tool_execution_start / tool_execution_end', () => {
  it('translates tool_execution_start into toolCallStarted', () => {
    const result = translatePiEvent({
      type: 'tool_execution_start',
      toolCallId: 'call_abc123',
      toolName: 'bash',
      args: { command: 'ls -la' },
    });
    expect(result).toEqual({
      kind: 'event',
      fields: {
        type: 'toolCallStarted',
        toolCallId: 'call_abc123',
        name: 'bash',
        args: { command: 'ls -la' },
      },
    });
  });

  it('translates tool_execution_end into toolCallEnded', () => {
    const result = translatePiEvent({
      type: 'tool_execution_end',
      toolCallId: 'call_abc123',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'total 48' }] },
      isError: false,
    });
    expect(result).toEqual({
      kind: 'event',
      fields: {
        type: 'toolCallEnded',
        toolCallId: 'call_abc123',
        name: 'bash',
        result: { content: [{ type: 'text', text: 'total 48' }] },
        isError: false,
      },
    });
  });

  it('W7: forwards isError:true, omits the field when missing or non-boolean', () => {
    const withError = translatePiEvent({
      type: 'tool_execution_end',
      toolCallId: 'call_abc123',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'boom' }] },
      isError: true,
    });
    expect(withError).toEqual({
      kind: 'event',
      fields: {
        type: 'toolCallEnded',
        toolCallId: 'call_abc123',
        name: 'bash',
        result: { content: [{ type: 'text', text: 'boom' }] },
        isError: true,
      },
    });

    const missing = translatePiEvent({
      type: 'tool_execution_end',
      toolCallId: 'call_abc123',
      toolName: 'bash',
      result: { content: [] },
    });
    expect(missing).toEqual({
      kind: 'event',
      fields: {
        type: 'toolCallEnded',
        toolCallId: 'call_abc123',
        name: 'bash',
        result: { content: [] },
      },
    });

    const nonBoolean = translatePiEvent({
      type: 'tool_execution_end',
      toolCallId: 'call_abc123',
      toolName: 'bash',
      result: { content: [] },
      isError: 'x',
    });
    expect(nonBoolean).toEqual({
      kind: 'event',
      fields: {
        type: 'toolCallEnded',
        toolCallId: 'call_abc123',
        name: 'bash',
        result: { content: [] },
      },
    });
  });

  it('forwards toolName as name — omitted when missing or not a string', () => {
    expect(
      translatePiEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: { content: [] },
      }),
    ).toEqual({
      kind: 'event',
      fields: { type: 'toolCallEnded', toolCallId: 'call_1', result: { content: [] } },
    });
    expect(
      translatePiEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        toolName: 7,
        result: { content: [] },
      }),
    ).toEqual({
      kind: 'event',
      fields: { type: 'toolCallEnded', toolCallId: 'call_1', result: { content: [] } },
    });
  });

  it('ignores tool_execution_update (streaming progress) and a missing toolCallId', () => {
    expect(
      translatePiEvent({
        type: 'tool_execution_update',
        toolCallId: 'call_abc123',
        toolName: 'bash',
        partialResult: {},
      }),
    ).toEqual({ kind: 'none' });
    expect(translatePiEvent({ type: 'tool_execution_start', toolName: 'bash' })).toEqual({
      kind: 'none',
    });
  });
});

describe('translatePiEvent — message_end', () => {
  it('translates an assistant message with text content into a persisted message event', () => {
    const result = translatePiEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Hello! ' },
          { type: 'toolCall', id: 'call_1', name: 'bash', arguments: {} },
          { type: 'text', text: 'How can I help?' },
        ],
      },
    });
    expect(result).toEqual({
      kind: 'event',
      fields: { type: 'message', role: 'assistant', content: { text: 'Hello! \nHow can I help?' } },
    });
  });

  it('ignores an assistant message with only tool-call content (no text)', () => {
    const result = translatePiEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_1', name: 'bash', arguments: {} }],
      },
    });
    expect(result).toEqual({ kind: 'none' });
  });

  it('ignores non-assistant roles (user, toolResult, bashExecution)', () => {
    for (const role of ['user', 'toolResult', 'bashExecution']) {
      const result = translatePiEvent({
        type: 'message_end',
        message: { role, content: 'some text' },
      });
      expect(result).toEqual({ kind: 'none' });
    }
  });

  it('ignores pi ≥0.86 transcript system messages (role: system), as captured from pi 0.87.1', () => {
    // Shape from a real `pi --mode rpc` 0.87.1 run (trimmed): the session's system prompt is now a
    // transcript message, streamed as message_start/message_end at the start of the first run. A
    // later mid-conversation system message may carry text content — still not a chat message.
    for (const message of [
      {
        role: 'system',
        content: '',
        sections: {
          preamble: 'You are the entry agent.\n',
          // pi 1.9.1 names the model as well.
          model: '<model>\nYou are powered by the model model-a (provider: platform).\n</model>',
          cwd: '<cwd>\n/workspace\n</cwd>',
        },
        timestamp: 1790440399742,
        toolsAdded: [
          {
            name: 'read',
            description: 'Read the contents of a file.',
            parameters: { type: 'object', required: ['path'], properties: {} },
          },
        ],
      },
      { role: 'system', content: [{ type: 'text', text: 'Updated instructions.' }] },
    ]) {
      expect(translatePiEvent({ type: 'message_start', message })).toEqual({ kind: 'none' });
      expect(translatePiEvent({ type: 'message_end', message })).toEqual({ kind: 'none' });
    }
  });

  it('handles a bare string content (UserMessage shape) defensively', () => {
    const result = translatePiEvent({
      type: 'message_end',
      message: { role: 'assistant', content: '  trimmed  ' },
    });
    expect(result).toEqual({
      kind: 'event',
      fields: { type: 'message', role: 'assistant', content: { text: 'trimmed' } },
    });
  });
});

describe('translatePiEvent — agent_settled and everything else', () => {
  it('translates agent_settled into turnSettled', () => {
    expect(translatePiEvent({ type: 'agent_settled' })).toEqual({ kind: 'turnSettled' });
  });

  it('pi 1.1 shapes: agent_settled with `aborted`, tool_execution_end with `durationMs` (both additive, not read)', () => {
    // Captured from a real `pi --mode rpc` 1.1.0 run (docs/runbooks/pi-upgrade.md §2.5). host.ts
    // decides interrupted vs completed from its own stopTurn state, not from `aborted`.
    expect(translatePiEvent({ type: 'agent_settled', aborted: false })).toEqual({
      kind: 'turnSettled',
    });
    expect(translatePiEvent({ type: 'agent_settled', aborted: true })).toEqual({
      kind: 'turnSettled',
    });
    expect(
      translatePiEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        toolName: 'accept_s2_api_stock_get',
        result: { content: [{ type: 'text', text: '{"stock":42}' }] },
        isError: false,
        durationMs: 12,
      }),
    ).toEqual({
      kind: 'event',
      fields: {
        type: 'toolCallEnded',
        toolCallId: 'call_1',
        name: 'accept_s2_api_stock_get',
        result: { content: [{ type: 'text', text: '{"stock":42}' }] },
        isError: false,
      },
    });
  });

  it('ignores every event this module has no platform vocabulary slot for', () => {
    for (const event of [
      { type: 'agent_start' },
      { type: 'agent_end', messages: [], willRetry: false },
      { type: 'turn_start' },
      { type: 'turn_end', message: {}, toolResults: [] },
      { type: 'message_start', message: { role: 'assistant', content: [] } },
      { type: 'bash_execution_update', id: 'req-1', delta: 'hi' },
      { type: 'queue_update', steering: [], followUp: [] },
      { type: 'compaction_start', reason: 'threshold' },
      { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 100 },
      { type: 'extension_error', extensionPath: '/x.ts', event: 'tool_call', error: 'boom' },
      { type: 'response', command: 'prompt', success: true },
      { type: 'unknown_future_event_type', anything: 'goes' },
    ]) {
      expect(translatePiEvent(event)).toEqual({ kind: 'none' });
    }
  });

  it('degrades to none for malformed/non-object input rather than throwing', () => {
    for (const raw of [null, undefined, 'a string', 42, [], {}]) {
      expect(() => translatePiEvent(raw)).not.toThrow();
      expect(translatePiEvent(raw)).toEqual({ kind: 'none' });
    }
  });
});

describe('buildPromptCommand / buildSwitchSessionCommand / buildAbortCommand', () => {
  it('builds a prompt command keyed by the platform turnId, carrying the marked message verbatim', () => {
    expect(buildPromptCommand('turn-1', '<!--nexttime:turn_id=turn-1-->\nhello')).toEqual({
      type: 'prompt',
      id: 'turn-1',
      message: '<!--nexttime:turn_id=turn-1-->\nhello',
    });
  });

  it("carries the images a message gives the model as pi's prompt images, in order (C-005 AT3)", () => {
    const images = [
      { type: 'image' as const, data: 'iVBORw0KGgo=', mimeType: 'image/png' as const },
      { type: 'image' as const, data: '/9j/4AAQ', mimeType: 'image/jpeg' as const },
    ];
    expect(buildPromptCommand('turn-1', 'look', images)).toEqual({
      type: 'prompt',
      id: 'turn-1',
      message: 'look',
      images,
    });
    // None, or an empty list: written as before, with no `images` at all.
    expect(buildPromptCommand('turn-1', 'look', [])).toEqual({
      type: 'prompt',
      id: 'turn-1',
      message: 'look',
    });
    expect(buildPromptCommand('turn-1', 'look', undefined)).not.toHaveProperty('images');
  });

  it('builds a switch_session command carrying the session path and its own correlation id', () => {
    expect(
      buildSwitchSessionCommand('switch:turn-1', '/workspace/.pi/sessions/chat-abc.jsonl'),
    ).toEqual({
      type: 'switch_session',
      id: 'switch:turn-1',
      sessionPath: '/workspace/.pi/sessions/chat-abc.jsonl',
    });
  });

  it('builds a bare abort command', () => {
    expect(buildAbortCommand()).toEqual({ type: 'abort' });
  });
});

describe('modelRefusalOf (legacy 168, legacy 1066)', () => {
  const ended = (message: Record<string, unknown>) => ({ type: 'message_end', message });
  const errorEnd = (errorMessage: string) =>
    ended({ role: 'assistant', content: [], stopReason: 'error', errorMessage });
  const UNBOUND_BODY =
    '{"code":"unbound_source","message":"unbound_source: no Handle is bound to this agent container address; the platform is reconnecting the agent"}';

  it("reads llm-proxy's unbound refusal from pi's error text, for each provider API's shape", () => {
    // openai-completions: pi-ai's formatProviderError — "<status>: <body>".
    expect(modelRefusalOf(errorEnd(`401: ${UNBOUND_BODY}`))).toBe('unbound_source');
    // anthropic-messages: the SDK folds the body into its message — "<status> <body>".
    expect(modelRefusalOf(errorEnd(`401 {"error":${UNBOUND_BODY}}`))).toBe('unbound_source');
    // openai-responses: formatProviderError with the provider's prefix — "<prefix> (<status>): <body>".
    expect(modelRefusalOf(errorEnd(`main API error (401): ${UNBOUND_BODY}`))).toBe(
      'unbound_source',
    );
  });

  it('legacy 1066: any other 4xx but 429 is refused, for each shape', () => {
    for (const text of [
      '401: {"code":"unauthorized","message":"unauthorized"}',
      '401 {"error":{"code":"unauthorized","message":"unauthorized"}}',
      '401 Unauthorized',
      '403: {"code":"model_not_allowed","message":"model not allowed"}',
      '403 {"error":{"code":"model_not_allowed","message":"model not allowed"}}',
      'main API error (403): {"code":"model_not_allowed","message":"model not allowed"}',
      '402: {"code":"budget_exhausted","message":"x","scope":"workspace_daily_tokens"}',
      '400 {"error":{"code":"invalid_request_body","message":"x"}}',
      '404: {"code":"unknown_provider","message":"unknown provider"}',
      '413 status code (no body)',
      // A 401 whose body only contains the code inside a longer word is not the unbound refusal.
      '401: not_unbound_source_really',
    ]) {
      expect(modelRefusalOf(errorEnd(text)), text).toBe('refused');
    }
  });

  it('legacy 1066: 429 is rate_limited, for each shape', () => {
    for (const text of [
      '429: {"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}',
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}',
      '429 status code (no body)',
      'main API error (429): 429 status code (no body)',
    ]) {
      expect(modelRefusalOf(errorEnd(text)), text).toBe('rate_limited');
    }
  });

  it('legacy 1066: a 5xx, or an error with no HTTP status at its head, is upstream_error', () => {
    for (const text of [
      '500: {"code":"internal_error","message":"internal error"}',
      '502 {"error":{"code":"bad_gateway","message":"upstream request failed"}}',
      'main API error (502): {"code":"upstream_not_configured","message":"upstream not configured"}',
      '503 status code (no body)',
      '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      // The word without a 401 (an upstream answer quoting it).
      '500: upstream said unbound_source',
      'Connection error.',
      'Request timed out.',
      'Provider finish_reason: content_filter',
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      // A status anywhere but the head is not the call's status.
      'Provider finish_reason: 429',
      'the call to model-429 failed',
      // Not an error status.
      '200 {"ok":true}',
      '',
    ]) {
      expect(modelRefusalOf(errorEnd(text)), text).toBe('upstream_error');
    }
    // An error end pi gave no text for at all.
    expect(modelRefusalOf(ended({ role: 'assistant', content: [], stopReason: 'error' }))).toBe(
      'upstream_error',
    );
  });

  it('is null for an assistant message that did not end in an error', () => {
    expect(
      modelRefusalOf(ended({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] })),
    ).toBeNull();
    for (const stopReason of ['stop', 'toolUse', 'length', 'aborted']) {
      expect(
        modelRefusalOf(
          ended({ role: 'assistant', content: [], stopReason, errorMessage: '429 x' }),
        ),
        stopReason,
      ).toBeNull();
    }
  });

  it('says nothing (undefined) about any other event', () => {
    expect(modelRefusalOf(ended({ role: 'user', content: 'hi' }))).toBeUndefined();
    expect(modelRefusalOf({ type: 'agent_settled' })).toBeUndefined();
    expect(modelRefusalOf({ type: 'message_end' })).toBeUndefined();
    expect(modelRefusalOf('not an event')).toBeUndefined();
  });
});
