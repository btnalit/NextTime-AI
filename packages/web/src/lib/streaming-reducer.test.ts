import type { ChatStreamPayload } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  type TurnState,
  initialTurnState,
  isTurnOpen,
  streamReducer,
} from './streaming-reducer.js';

describe('streamReducer', () => {
  it('starts idle', () => {
    expect(initialTurnState).toEqual({
      turnId: null,
      status: 'idle',
      streamingText: '',
      streamPaused: false,
      toolCalls: [],
    });
  });

  it('turnStarted resets to a running Turn with empty text/tool calls', () => {
    const state = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    expect(state).toEqual({
      turnId: 't1',
      status: 'running',
      streamingText: '',
      streamPaused: false,
      toolCalls: [],
    });
  });

  it('assembles textDelta chunks in order', () => {
    let state = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'textDelta', delta: 'echo: ' },
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'textDelta', delta: 'hello' },
    });
    expect(state.streamingText).toBe('echo: hello');
  });

  it('ignores stream events for a turnId other than the current one', () => {
    const started = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    const state = streamReducer(started, {
      kind: 'stream',
      turnId: 'stale-turn',
      payload: { streamKind: 'textDelta', delta: 'nope' },
    });
    expect(state).toBe(started);
  });

  it('follows a Turn it did not start from its first stream while none is running (legacy 673)', () => {
    const state = streamReducer(initialTurnState, {
      kind: 'stream',
      turnId: 'turn-late',
      payload: { streamKind: 'textDelta', delta: 'On it' },
    });
    expect(state).toEqual({
      turnId: 'turn-late',
      status: 'running',
      streamingText: 'On it',
      streamPaused: false,
      toolCalls: [],
    });
    const ended = streamReducer(state, {
      kind: 'metadata',
      metadata: { turnId: 'turn-late', turnStatus: 'completed' },
    });
    expect(ended.status).toBe('completed');
  });

  it('follows the next Turn after its own has ended', () => {
    let state = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    state = streamReducer(state, {
      kind: 'metadata',
      metadata: { turnId: 't1', turnStatus: 'completed' },
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't2',
      payload: { streamKind: 'textDelta', delta: 'next' },
    });
    expect(state).toMatchObject({ turnId: 't2', status: 'running', streamingText: 'next' });
  });

  it('keeps what a Turn already streamed when the send that started it answers late', () => {
    let state = streamReducer(initialTurnState, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'textDelta', delta: 'echo' },
    });
    state = streamReducer(state, { kind: 'turnStarted', turnId: 't1', status: 'running' });
    expect(state).toMatchObject({ turnId: 't1', status: 'running', streamingText: 'echo' });
  });

  it('legacy 162: paused from the delta the kernel marks until the next text, whatever the text ends with', () => {
    let state = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    const step = (payload: ChatStreamPayload) => {
      state = streamReducer(state, { kind: 'stream', turnId: 't1', payload });
      return state.streamPaused;
    };
    // A value scrubbed at the end of the text: the text ends in `[redacted]`, but no pause.
    expect(step({ streamKind: 'textDelta', delta: 'token: [redacted]' })).toBe(false);
    expect(step({ streamKind: 'toolCallStarted', toolCallId: 'c1', name: 'search' })).toBe(false);
    // The kernel dropped held text: paused, and a tool call meanwhile does not end it.
    expect(step({ streamKind: 'textDelta', delta: ' then [redacted]', paused: true })).toBe(true);
    expect(step({ streamKind: 'toolCallEnded', toolCallId: 'c1' })).toBe(true);
    expect(step({ streamKind: 'textDelta', delta: ' and done.' })).toBe(false);
    expect(state.streamingText).toBe('token: [redacted] then [redacted] and done.');
  });

  it('a new Turn starts unpaused', () => {
    let state = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'textDelta', delta: '[redacted]', paused: true },
    });
    state = streamReducer(state, {
      kind: 'metadata',
      metadata: { turnId: 't1', turnStatus: 'completed' },
    });
    expect(
      streamReducer(state, { kind: 'turnStarted', turnId: 't2', status: 'running' }).streamPaused,
    ).toBe(false);
  });

  it('adds a toolCallStarted row and updates it on toolCallEnded', () => {
    let state = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'toolCallStarted', toolCallId: 'c1', name: 'search', args: { q: 1 } },
    });
    expect(state.toolCalls).toEqual([
      { toolCallId: 'c1', name: 'search', args: { q: 1 }, status: 'started' },
    ]);

    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'toolCallEnded', toolCallId: 'c1', result: { ok: true } },
    });
    expect(state.toolCalls).toEqual([
      { toolCallId: 'c1', name: 'search', args: { q: 1 }, status: 'ended', result: { ok: true } },
    ]);
  });

  it('W7: toolCallEnded with isError:true marks the row isError:true', () => {
    let state = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'toolCallStarted', toolCallId: 'c1', name: 'search' },
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: {
        streamKind: 'toolCallEnded',
        toolCallId: 'c1',
        result: { ok: false },
        isError: true,
      },
    });
    expect(state.toolCalls).toEqual([
      { toolCallId: 'c1', name: 'search', status: 'ended', result: { ok: false }, isError: true },
    ]);
  });

  it('W7: toolCallEnded without isError leaves the row without that field', () => {
    let state = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'toolCallStarted', toolCallId: 'c1', name: 'search' },
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'toolCallEnded', toolCallId: 'c1', result: { ok: true } },
    });
    expect(state.toolCalls).toHaveLength(1);
    expect(state.toolCalls[0]).not.toHaveProperty('isError');
  });

  it('keeps multiple concurrent tool calls independent', () => {
    let state = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'toolCallStarted', toolCallId: 'c1', name: 'search' },
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'toolCallStarted', toolCallId: 'c2', name: 'fetch' },
    });
    state = streamReducer(state, {
      kind: 'stream',
      turnId: 't1',
      payload: { streamKind: 'toolCallEnded', toolCallId: 'c1', result: 'done' },
    });
    expect(state.toolCalls.map((row) => [row.toolCallId, row.status])).toEqual([
      ['c1', 'ended'],
      ['c2', 'started'],
    ]);
  });

  it('metadata for the current turnId updates status', () => {
    const started = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    const state = streamReducer(started, {
      kind: 'metadata',
      metadata: { turnId: 't1', turnStatus: 'completed' },
    });
    expect(state.status).toBe('completed');
  });

  it('ignores metadata for a different turnId', () => {
    const started = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    const state = streamReducer(started, {
      kind: 'metadata',
      metadata: { turnId: 'other-turn', turnStatus: 'completed' },
    });
    expect(state).toBe(started);
  });

  it('ignores metadata with an unrecognized turnStatus', () => {
    const started = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    const state = streamReducer(started, {
      kind: 'metadata',
      metadata: { turnId: 't1', turnStatus: 'not-a-real-status' },
    });
    expect(state).toBe(started);
  });

  it('handles interrupted and failed terminal statuses', () => {
    const started = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'running',
    });
    expect(
      streamReducer(started, {
        kind: 'metadata',
        metadata: { turnId: 't1', turnStatus: 'interrupted' },
      }).status,
    ).toBe('interrupted');
    expect(
      streamReducer(started, {
        kind: 'metadata',
        metadata: { turnId: 't1', turnStatus: 'failed' },
      }).status,
    ).toBe('failed');
  });

  describe('legacy 1180: a Turn that waits for the agent to finish another chat', () => {
    const queued = streamReducer(initialTurnState, {
      kind: 'turnStarted',
      turnId: 't1',
      status: 'queued',
    });
    const metadata = (state: TurnState, value: Record<string, unknown>) =>
      streamReducer(state, { kind: 'metadata', metadata: value });

    it('waits, then runs when the kernel says so or when it streams, and is open all along', () => {
      expect(queued).toMatchObject({ turnId: 't1', status: 'queued' });
      expect(isTurnOpen(queued.status)).toBe(true);
      const running = metadata(queued, { turnId: 't1', turnStatus: 'running' });
      expect(running.status).toBe('running');
      expect(isTurnOpen(running.status)).toBe(true);
      const streaming = streamReducer(queued, {
        kind: 'stream',
        turnId: 't1',
        payload: { streamKind: 'textDelta', delta: 'On it' },
      });
      expect(streaming).toMatchObject({ status: 'running', streamingText: 'On it' });
      expect(
        isTurnOpen(metadata(streaming, { turnId: 't1', turnStatus: 'completed' }).status),
      ).toBe(false);
    });

    it('may go back to waiting (the agent was still busy), but not once it has ended', () => {
      const running = metadata(queued, { turnId: 't1', turnStatus: 'running' });
      expect(metadata(running, { turnId: 't1', turnStatus: 'queued' }).status).toBe('queued');
      const stopped = metadata(queued, { turnId: 't1', turnStatus: 'interrupted' });
      expect(metadata(stopped, { turnId: 't1', turnStatus: 'running' })).toBe(stopped);
      // The send's answer after its Turn has ended.
      expect(streamReducer(stopped, { kind: 'turnStarted', turnId: 't1', status: 'queued' })).toBe(
        stopped,
      );
    });

    it('follows one another tab sent, from the push that says it waits', () => {
      expect(metadata(initialTurnState, { turnId: 't2', turnStatus: 'queued' })).toMatchObject({
        turnId: 't2',
        status: 'queued',
      });
      // Not while its own is open: a chat has one open Turn, so this push is late.
      expect(metadata(queued, { turnId: 't2', turnStatus: 'running' })).toBe(queued);
    });

    it('takes the chat’s open Turn from what subscribing answers, after a reload or a reconnect', () => {
      const openTurn = { turnId: 't2', turnStatus: 'queued' };
      expect(metadata(initialTurnState, { openTurn })).toMatchObject({
        turnId: 't2',
        status: 'queued',
      });
      expect(metadata(queued, { openTurn: { turnId: 't1', turnStatus: 'running' } }).status).toBe(
        'running',
      );
      // Its own ended while the page was away, and another began.
      expect(metadata(queued, { openTurn })).toMatchObject({ turnId: 't2', status: 'queued' });
      // It ended while the page was away: the box opens again.
      expect(metadata(queued, { openTurn: null })).toMatchObject({ turnId: 't1', status: 'idle' });
      const done = metadata(queued, { turnId: 't1', turnStatus: 'completed' });
      expect(metadata(done, { openTurn: null })).toBe(done);
    });
  });
});
