import type { ChatStreamPayload } from '@nexttime/shared';

/**
 * lib/streaming-reducer: assembles one in-progress Turn's ephemeral `chat.stream`/`chat.metadata`
 * push events (design doc §9.4; docs/development-tasks.md S1.8 deliverable 1) into the state the
 * chat page renders — the running assistant reply text, a list of tool-call rows, and the Turn's
 * status badge. Pure and dependency-free (no DOM, no WsClient) so it is unit-testable without a
 * socket at all; the chat page component is the only caller, feeding it events forwarded from
 * `WsClient.subscribeChat`'s `onStream`/`onMetadata` handlers.
 *
 * Scope: only the *current* Turn's transient state. Persisted chat history (`chat.message`) is a
 * separate concern the chat page keeps as its own `ChatMessage[]` (keyed by `sequence`, from
 * `WsClient.subscribeChat`'s `onMessage`) — this reducer never sees those.
 */

export type TurnStatus = 'idle' | 'queued' | 'running' | 'completed' | 'interrupted' | 'failed';

/** The Turn has not ended: running, or (legacy 1180) waiting for the agent to finish another of the
 *  person's chats. The chat takes no other message until then, and either can be stopped. */
export function isTurnOpen(status: TurnStatus): boolean {
  return status === 'queued' || status === 'running';
}

export interface ToolCallRow {
  readonly toolCallId: string;
  readonly name: string;
  readonly args?: unknown;
  readonly status: 'started' | 'ended';
  readonly result?: unknown;
  /** W7: the runtime's own verdict on the call (`toolCallEnded.isError`); `undefined` when the
   *  runtime did not report one, which renders the same as before. */
  readonly isError?: boolean;
}

export interface TurnState {
  readonly turnId: string | null;
  readonly status: TurnStatus;
  readonly streamingText: string;
  /**
   * Legacy 162: the live text has paused. The kernel scrubs secret-looking values from the live
   * stream (kernel governance/redaction/secret-stream.ts) and holds back the end of the text while
   * it could still be part of one; past its bound it drops what it held, sends one `[redacted]` in
   * its place on a delta marked `paused`, and streams no more text until the Turn's next event —
   * the stored reply, scrubbed, replaces the live text when it arrives. Set by that delta, cleared
   * by the next text. Read from the kernel's mark, not from the text: a value scrubbed at the end of
   * the text before a tool call ends it in `[redacted]` too, and is no pause.
   */
  readonly streamPaused: boolean;
  readonly toolCalls: readonly ToolCallRow[];
}

export const initialTurnState: TurnState = {
  turnId: null,
  status: 'idle',
  streamingText: '',
  streamPaused: false,
  toolCalls: [],
};

/** A Turn that has just started running, or begun to wait, with nothing streamed yet. */
function openTurn(turnId: string, status: 'queued' | 'running'): TurnState {
  return { turnId, status, streamingText: '', streamPaused: false, toolCalls: [] };
}

export type StreamAction =
  /** Dispatched locally when `send_chat_message` succeeds (`result.turnId`, `result.turnStatus`);
   *  nothing on the wire announces "TurnStarted" to the human channel (design doc §7.10's
   *  `TurnStarted` domain event is host-bridge-internal). A Turn this page did not start is picked
   *  up from its first `chat.stream` instead (see `stream`), or from a push that says it waits. */
  | {
      readonly kind: 'turnStarted';
      readonly turnId: string;
      readonly status: 'queued' | 'running';
    }
  /** One `chat.stream` push (WsClient's `onStream(turnId, payload)`). */
  | { readonly kind: 'stream'; readonly turnId: string; readonly payload: ChatStreamPayload }
  /** One `chat.metadata` push (WsClient's `onMetadata(metadata)`) — carries `{turnId, turnStatus}`
   *  when a Turn ends (application/chat/event-sink.ts `turnEnded` case), begins to wait, or leaves
   *  the queue (application/chat/turn-queue.ts); and `{openTurn}`, the chat's Turn that has not
   *  ended or `null`, each time this page subscribes or reconnects. */
  | { readonly kind: 'metadata'; readonly metadata: Readonly<Record<string, unknown>> };

function isKnownTurnStatus(value: unknown): value is TurnStatus {
  return (
    value === 'completed' ||
    value === 'interrupted' ||
    value === 'failed' ||
    value === 'queued' ||
    value === 'running' ||
    value === 'idle'
  );
}

function applyStreamPayload(state: TurnState, payload: ChatStreamPayload): TurnState {
  switch (payload.streamKind) {
    case 'textDelta':
      return {
        ...state,
        streamingText: state.streamingText + payload.delta,
        streamPaused: payload.paused === true,
      };

    case 'toolCallStarted': {
      const row: ToolCallRow = {
        toolCallId: payload.toolCallId,
        name: payload.name,
        args: payload.args,
        status: 'started',
      };
      return { ...state, toolCalls: [...state.toolCalls, row] };
    }

    case 'toolCallEnded': {
      const toolCalls = state.toolCalls.map((row) =>
        row.toolCallId === payload.toolCallId
          ? {
              ...row,
              status: 'ended' as const,
              result: payload.result,
              ...(payload.isError !== undefined ? { isError: payload.isError } : {}),
            }
          : row,
      );
      return { ...state, toolCalls };
    }

    default:
      // workerSpawned / taskUpdated: S2 scope (Worker/Task lifecycle) — no S1.8 UI surface for
      // these yet; falls through to this no-op default rather than an explicit case per streamKind,
      // since the two behave identically here (a future S2 extension is where they'd diverge).
      return state;
  }
}

export function streamReducer(state: TurnState, action: StreamAction): TurnState {
  switch (action.kind) {
    case 'turnStarted':
      // Already following it (its first pushes came before the send's answer): keep what came.
      if (state.turnId === action.turnId) return state;
      return openTurn(action.turnId, action.status);

    case 'stream':
      if (action.turnId !== state.turnId) {
        // A Chat runs one Turn at a time and streams only while it runs, so a stream for another
        // Turn while none is running here is that Turn: one this page's send got no answer to but
        // ran (legacy 673, its message landed late), or one another tab started. Follow it, so
        // the page shows it and can stop it. While one is running here, another's is stale.
        if (state.status === 'running') return state;
        return applyStreamPayload(openTurn(action.turnId, 'running'), action.payload);
      }
      // What streams is running, whatever was last said of it.
      return applyStreamPayload(
        state.status === 'queued' ? { ...state, status: 'running' } : state,
        action.payload,
      );

    case 'metadata': {
      const { openTurn: snapshot } = action.metadata as { openTurn?: unknown };
      if (snapshot === null) {
        // Its end was pushed while this page was not connected; the messages say how it went.
        return isTurnOpen(state.status) ? { ...state, status: 'idle' } : state;
      }
      const { turnId, turnStatus } = (
        typeof snapshot === 'object' ? snapshot : action.metadata
      ) as { turnId?: unknown; turnStatus?: unknown };
      if (typeof turnId !== 'string' || !isKnownTurnStatus(turnStatus)) return state;
      const open = turnStatus === 'queued' || turnStatus === 'running';
      if (turnId !== state.turnId) {
        // One another tab started, or this page's from before it was opened again. What the kernel
        // says on subscribing holds even against a Turn that is open here: that one ended while
        // this page was not connected, since a chat has one open Turn.
        const followed = snapshot !== undefined || !isTurnOpen(state.status);
        return open && followed ? openTurn(turnId, turnStatus) : state;
      }
      // A Turn that has ended stays ended: this was on its way when it did.
      if (open && !isTurnOpen(state.status)) return state;
      return { ...state, status: turnStatus };
    }

    default:
      return state;
  }
}
