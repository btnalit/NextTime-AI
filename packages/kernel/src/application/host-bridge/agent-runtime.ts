/**
 * application/host-bridge/agent-runtime: the `AgentRuntime` port (design doc §7.1 host-bridge,
 * §7.10 "运行时适配层"; docs/development-tasks.md S1.4 deliverable 5) and the platform event
 * vocabulary it feeds to a sink — the whole point of this file is that `application/chat` (and
 * every consumer above it) only ever sees these types, never pi's own RPC event names or agent-
 * host's wire format. `fake-runtime.ts` is the only implementation S1.4 ships; S1.5 adds the real
 * one (agent-host over HTTP/WS, per the design doc's own module table: "pi 是唯一计划的实现").
 *
 * host-bridge does not call chat directly, and chat does not call host-bridge directly — see
 * `index.ts`'s module doc for how the two are wired together (through this file's types alone,
 * plus the outbox for the *inbound* half) without either module importing the other.
 */
import type {
  AgentHostPromptImage,
  TurnModelRefusal,
  TurnNotStartedReason,
} from '@nexttime/shared';

export interface StartTurnInput {
  readonly workspaceId: string;
  readonly chatId: string;
  readonly turnId: string;
  /** I13: the Handle's `on_behalf_of` this Turn is running as — carried on every emitted event too
   *  (see `AgentRuntimeEvent` below), so a sink never has to look it up mid-stream. */
  readonly principalId: string;
  /** Already carries the `<!--nexttime:turn_id=...-->` marker (§7.2) — see index.ts's
   *  `registerTurnStartedConsumer`, which is the one place that prefixes it. */
  readonly prompt: string;
  /** S11 AA4c: an admin agent's Turn (its Chat's `agent_kind`), run under its `admin_agent`
   *  session `sessionId`; absent for the entry agent's. */
  readonly agentKind?: 'admin_agent';
  readonly sessionId?: string;
  /** C-005 AT3: the images the message gives the model with the prompt (its attachment list names
   *  them `image 1`, `image 2`, … in this order); absent when it gives none. */
  readonly images?: readonly AgentHostPromptImage[];
  /** Legacy 1180: which start of the Turn this is (`TurnStarted.startAttempt`); absent: the first. */
  readonly startAttempt?: number;
}

/** `status` values a Turn can end in — same three design doc §5.5 uses for Activity/Turn
 *  (`TurnCompleted`, packages/shared/src/events.ts). */
export type TurnEndStatus = 'completed' | 'interrupted' | 'failed';

interface AgentRuntimeEventBase {
  readonly workspaceId: string;
  readonly chatId: string;
  readonly turnId: string;
  readonly principalId: string;
}

/**
 * The variant-specific part of one `AgentRuntimeEvent` — everything except the four correlation
 * fields every variant shares (`AgentRuntimeEventBase`). Split out as its own discriminated union
 * (rather than only existing implicitly inside `AgentRuntimeEvent`'s definition below) so a
 * runtime implementation can build "just the event-specific fields" as a normal, non-generic
 * union value — `fake-runtime.ts`'s `emit()` helper is the reason this split exists: TypeScript's
 * `keyof` of a union type collapses to the *common* keys across every member, so a generic
 * `Omit<AgentRuntimeEvent, 'workspaceId' | ...>` parameter cannot see `delta`/`role`/`status`/etc
 * at all (they are not common keys) — giving this union its own name sidesteps that entirely.
 */
export type AgentRuntimeEventFields =
  | { readonly type: 'textDelta'; readonly delta: string }
  | {
      readonly type: 'toolCallStarted';
      readonly toolCallId: string;
      readonly name: string;
      readonly args?: unknown;
    }
  | {
      readonly type: 'toolCallEnded';
      readonly toolCallId: string;
      /** pi's `tool_execution_end.toolName`, when the runtime reports it. */
      readonly name?: string;
      readonly result?: unknown;
      /** W7: pi's `tool_execution_end.isError`, when the runtime reports it. */
      readonly isError?: boolean;
    }
  | {
      readonly type: 'message';
      readonly role: 'assistant' | 'tool';
      /** S1 minimal content model: `{text: string}` for a plain-text message, or an arbitrary
       *  record for anything richer — see `application/chat`'s event-sink for how this is
       *  projected to `chat_messages.content` (stored as-is) and to the WS `chat.message.text`
       *  wire field (projected defensively). Real content modeling is S1.5+ scope. */
      readonly content: Record<string, unknown>;
    }
  | {
      readonly type: 'turnEnded';
      readonly status: TurnEndStatus;
      /** Legacy 515, 1180: the agent never got the message, and why — the chat is told
       *  (`system.turn_not_started`). Absent for any other end. */
      readonly notStarted?: TurnNotStartedReason;
      /** Legacy 168 / 1066: the Turn's last model call was refused or ended in another error, and
       *  which kind (agent-host reads it from pi's record of the call; legacy 901: not checked
       *  against llm-proxy's records) — a `completed` Turn then ends `failed`, and the chat is told
       *  (`system.agent_reconnecting` for `unbound_source`, `system.model_call_failed` for the
       *  rest). Absent for any other end. */
      readonly modelRefusal?: TurnModelRefusal;
    }
  /** Legacy 1180: the agent is still on another Turn — one the kernel had already ended — and did
   *  not take this one's message. Not an end: the Turn goes back to the queue and is started again
   *  (application/chat/turn-queue.ts `requeueTurn`). */
  | {
      readonly type: 'agentBusy';
      /** The start that was refused (`StartTurnInput.startAttempt`): a later one is left alone. */
      readonly startAttempt: number;
    };

/**
 * The platform event vocabulary (design doc §7.4 "接口注入的机制" event names, §9.4 chat.stream sub-
 * kinds): what an `AgentRuntime` implementation feeds to its `AgentRuntimeEventSink`. `textDelta`/
 * `toolCallStarted`/`toolCallEnded` go out as `chat.stream` deltas, which are never persisted
 * (§9.4 "chat.stream 永不持久化"); from the two tool events the sink also stores one redacted,
 * size-capped `role='tool'` record per call (application/chat/tool-call-record.ts). `message` is a
 * persisted chat_message (role `assistant` or `tool`); `turnEnded` is exactly one per Turn,
 * however it ends (natural completion, `stopTurn`, or a runtime failure). `agentBusy` instead of
 * it, and before anything else, hands the Turn back unstarted.
 */
export type AgentRuntimeEvent = AgentRuntimeEventBase & AgentRuntimeEventFields;

/** Fed one `AgentRuntimeEvent` at a time, in emission order, for the lifetime of a Turn. */
export interface AgentRuntimeEventSink {
  handle(event: AgentRuntimeEvent): Promise<void> | void;
}

/**
 * `start / prompt / stop` per the design doc's own naming (§7.10) — `startTurn` folds "start" and
 * "prompt" into one call (S1.4 has no notion of a long-lived runtime session separate from a
 * Turn; the S1.5 real implementation may still keep its own persistent connection to the entry
 * container underneath, that is an implementation detail this port does not need to expose).
 */
export interface AgentRuntime {
  /**
   * Begins a Turn: hands the prompt off to the runtime and resolves as soon as that hand-off
   * itself is done (e.g. once the `startTurn` command frame has been sent to agent-host) — it
   * does *not* wait for the runtime to acknowledge acceptance (lane-4 P2 fix,
   * docs/development-tasks.md: this port is invoked from inside the outbox dispatcher's
   * single-row transaction — `application/host-bridge/turn-started-consumer.ts` →
   * `application/outbox/dispatcher.ts`'s `processOneRow` — so blocking this call on a runtime
   * round trip of up to `turnAcceptedTimeoutMs` would stall delivery of every *other* outbox
   * event behind this one Turn's accept/reject/timeout). The runtime's actual
   * acceptance/rejection, like the rest of the Turn's execution, is reported entirely
   * asynchronously through the sink this runtime was constructed with — a runtime-level failure
   * to even start, an explicit rejection, or an accept timeout is still exactly one `turnEnded`
   * event with `status: 'failed'`, just delivered on the runtime's own schedule instead of
   * before this call resolves. Never throws.
   */
  startTurn(input: StartTurnInput): Promise<void>;
  /**
   * Requests that a running Turn stop. Idempotent — stopping an already-ended or unknown
   * `turnId` is a no-op. Resolves with whether the runtime had any record of `turnId` at all
   * (lane-4 P1 fix, docs/development-tasks.md: a caller that gets back `false` knows this
   * runtime will never independently report a `turnEnded` for `turnId` — e.g. a kernel restart
   * (`application/chat/recovery.ts`) or an agent-host restart abandoned it before this call —
   * and should treat the Turn as already over itself rather than waiting forever behind
   * `activities_one_running_turn_per_chat_uidx`). `true` does not guarantee the stop actually
   * lands (the runtime may still fail to reach the far end) — only that the runtime is tracking
   * the Turn and will eventually report a `turnEnded` for it, exactly as before this contract
   * addition. `void` is accepted structurally too, purely so a caller-supplied implementation
   * that predates this addition (an async function with no return statement — inferred
   * `Promise<void>`, not assignable to `Promise<boolean | undefined>`, per TypeScript's own
   * `void`-vs-`undefined` assignability rules) still type-checks against this port; every
   * implementation in this codebase returns a real boolean. Like `startTurn`, the actual stop is
   * confirmed asynchronously via a `turnEnded` event (`status: 'interrupted'`), not this call's
   * resolution.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: intentional — widens the contract to accept a pre-existing Promise<void> test double; see this method's own doc comment.
  stopTurn(turnId: string): Promise<boolean | void>;
  /**
   * Whether this runtime will itself end `turnId` — it still carries the Turn, or still has events
   * for it to hand the sink — so the Turn's terminal status will come through the sink, after
   * every `message` the runtime received for it. `report_turn` (the entry extension's own report,
   * over a separate connection) leaves such a Turn's status to the runtime. Optional: a runtime
   * without it (a test double) is treated as not owning any Turn end, the behavior before this
   * method existed.
   */
  ownsTurnEnd?(turnId: string): boolean;
  /**
   * Whether a Turn handed over now can start at all — legacy 1180: a queued Turn is not taken out of
   * the queue while it cannot (application/chat/turn-queue.ts), so that a restart of agent-host does
   * not end the queue one failure after another. Optional: a runtime without it (a test double, the
   * fake runtime) always can.
   */
  ready?(): boolean;
  /**
   * Calls `listener` whenever the runtime becomes able to start Turns — legacy 1180: agent-host
   * connected, so what waited in the queue for it need not wait for the next sweep. Optional, like
   * `ready`.
   */
  onReady?(listener: () => void): void;
}
