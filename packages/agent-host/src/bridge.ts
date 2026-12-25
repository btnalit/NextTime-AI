import {
  type AgentHostPromptImage,
  type AgentRuntimeEventWire,
  type TurnModelRefusal,
  UNBOUND_SOURCE_CODE,
} from '@nexttime/shared';

/**
 * bridge: pi's own RPC event vocabulary (`docs/rpc.md`, pi 0.84.4 — see below for exactly which
 * source paths this was verified against) translated into the platform's `AgentRuntimeEvent`
 * vocabulary (`@nexttime/shared`'s `AgentRuntimeEventWire`, mirroring
 * `packages/kernel/src/application/host-bridge/agent-runtime.ts`'s `AgentRuntimeEventFields`).
 * This is the **one** place that translation happens (design doc §7.10 "运行时适配层 ... 让 chat 与
 * web 永远看不到 pi 的事件名" — this task's dispatch text repeats the same requirement explicitly)
 * — `host.ts` never inspects a pi event's `type` field itself; it only ever calls
 * `translatePiEvent` and acts on the result.
 *
 * Verified against pi 0.84.4's own source (not guessed from `docs/rpc.md` alone):
 *   - `pi-0.84.4/packages/coding-agent/docs/rpc.md` — the JSONL command/event contract itself
 *     (framing, command/event shapes) this whole module is built against.
 *   - `pi-0.84.4/packages/coding-agent/src/modes/rpc/rpc-mode.ts` — confirms the RPC mode process
 *     writes exactly the event shapes `docs/rpc.md` documents to stdout, one JSON object per line.
 *   - `pi-0.84.4/packages/coding-agent/src/modes/rpc/rpc-types.ts` — the RPC command/event/
 *     extension-UI TypeScript types backing `docs/rpc.md`'s own prose.
 *   - `pi-0.84.4/packages/platform-extension` equivalent, i.e. `packages/platform-extension/src/
 *     modes/entry.ts` (this repo, not pi's) — the *other* consumer of this exact event stream
 *     inside the container itself: its own `extractAssistantText`/`summarizeAgentEndMessages`
 *     helpers and its choice to key one platform Turn off `agent_start`/`agent_settled` (not pi's
 *     own `turn_start`/`turn_end`, which can repeat within one run across a tool-calling loop) are
 *     the precedent this module's `extractAssistantText` and "settle on `agent_settled`" choice
 *     below both follow, for consistency between the two independent consumers of the same stream.
 *
 * Re-verified for the pi 0.87.1 upgrade (docs/runbooks/pi-upgrade.md §2): the published package's
 * `dist/modes/rpc/{rpc-mode,rpc-types,jsonl}.js`/`dist/modes/json-event.js` and pi-agent-core's
 * `AgentEvent` union are unchanged for every event/command this module reads or builds (rpc-mode
 * only gained a `source` tag on steer/follow_up), and a real `pi --mode rpc` run (0.84.4 and
 * 0.87.1 side by side, with and without the platform extension, against deploy/fake-llm) fed
 * through `translatePiEvent` produced identical platform events. The one new record on 0.87.1's
 * stream is a `message_start`/`message_end` pair with `message.role === 'system'` (0.86.0's
 * transcript-backed system prompt: empty `content`, plus `sections`/`toolsAdded`) at the start of
 * a session's first run — non-assistant, so `translateMessageEnd` already drops it. `turn_end` on
 * the RPC stream is still `{message, toolResults}`: 0.87.0's expanded `TurnEndEvent` is the
 * *extension* hook payload, not this stream, and this module ignores `turn_end` regardless.
 *
 * Re-verified the same way for the pi 0.99.2 upgrade (docs/runbooks/pi-upgrade.md §2.4): real
 * `pi --mode rpc` runs on 0.87.1 and 0.99.2 (no extension, entry mode with a projected gate-tool
 * call and a `switch_session`, worker mode) produced identical event-type sequences and identical
 * `translatePiEvent` output; `dist/modes/rpc/jsonl.js` is byte-identical. The one difference on
 * the stream is that a successful `prompt` response now carries `data: {disposition}`
 * (`"started"`/`"queued"`/`"handled"`), which this module never reads.
 *
 * Re-verified the same way for the pi 1.1.0 upgrade (docs/runbooks/pi-upgrade.md §2.5), on the dev
 * box and inside the worker-runtime image: identical event-type sequences and `translatePiEvent`
 * output against 0.99.2; `dist/modes/rpc/*` is byte-identical. Additive only: `agent_settled`
 * carries `aborted` and `tool_execution_end` carries `durationMs`, neither of which this module
 * reads.
 *
 * Re-verified the same way for the pi 1.11.0 upgrade (docs/runbooks/pi-upgrade.md §2.7): identical
 * event-type sequences against 1.1.0. Different and not read here: `usage.cost` carries
 * `totalFromProvider`, the system message's `sections` carry `model`, and an assistant message that
 * will call a tool starts (`message_start`) with empty `content`.
 *
 * Scope decisions (see PR body "假设与偏离"):
 *   - Only `assistantMessageEvent.type === 'text_delta'` from `message_update` becomes a
 *     `textDelta` — every other streaming sub-type (`thinking_*`, `toolcall_*`, `text_start`/
 *     `text_end`) is dropped: tool-call boundaries are already reported precisely by the discrete
 *     `tool_execution_start`/`tool_execution_end` events (which carry the full name/args/result,
 *     unlike the incremental `toolcall_delta` argument fragments), and thinking deltas have no
 *     platform vocabulary slot in S1.
 *   - `message_end` becomes a persisted `message` event only for `role: 'assistant'` content with
 *     non-empty extracted text — an assistant message that is *only* tool calls (no text content)
 *     produces no persisted message (nothing textual to show; the tool activity itself goes out
 *     via `toolCallStarted`/`toolCallEnded`). `role: 'toolResult'` is deliberately never
 *     translated to the platform's `message {role:'tool'}` variant: the kernel's chat event sink
 *     builds the persisted tool-call record itself from `toolCallStarted`/`toolCallEnded`
 *     (redacted and size-capped there, on the kernel's side of the trust boundary — kernel
 *     `application/chat/tool-call-record.ts`), the same way for the real and the fake runtime.
 *   - One platform Turn = one pi `agent_start`...`agent_settled` run, exactly like
 *     `platform-extension/src/modes/entry.ts`'s own `nexttime_turn` bookkeeping — `agent_settled`
 *     is what ends a Turn, not `agent_end` (which can fire more than once per Turn: auto-retry,
 *     auto-compaction retry, and queued follow-ups each start a new low-level run before the
 *     session actually settles, `docs/rpc.md`'s own `agent_end`/`agent_settled` distinction).
 */

/** `Omit` over each union member individually (plain `Omit<Union, K>` collapses to `keyof Union`'s
 *  *intersection* — only `type` plus the four correlation fields every variant shares — losing
 *  every variant-specific field like `delta`/`toolCallId`/`role`; this distributes first). */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** The event-specific fields of one translated `AgentRuntimeEvent` — `host.ts` attaches the four
 *  correlation fields (`workspaceId`/`chatId`/`turnId`/`principalId`) it already tracks for the
 *  turn currently in flight for a given principal. */
export type TranslatedEventFields = DistributiveOmit<
  AgentRuntimeEventWire,
  'workspaceId' | 'chatId' | 'turnId' | 'principalId'
>;

export type BridgeResult =
  | { readonly kind: 'event'; readonly fields: TranslatedEventFields }
  /** pi's `agent_settled` — the platform Turn has finished running (from pi's own point of view;
   *  `host.ts` still decides the final `TurnEndStatus` — `interrupted` if a `stopTurn` was
   *  requested for this turn, `completed` otherwise — since that is orchestration state this
   *  stateless translator does not hold). */
  | { readonly kind: 'turnSettled' }
  /** Every other pi event this module has no platform vocabulary slot for
   *  (`agent_start`/`agent_end`/`turn_start`/`turn_end`/`message_start`/other `message_end`
   *  roles/`bash_execution_update`/`queue_update`/`compaction_*`/`auto_retry_*`/
   *  `summarization_retry_*`/`extension_ui_request`/anything unrecognized). */
  | { readonly kind: 'none' };

interface PiTextContentPart {
  readonly type: 'text';
  readonly text: string;
}

function isTextContentPart(value: unknown): value is PiTextContentPart {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.type === 'text' && typeof record.text === 'string';
}

/** Joins every `text`-type content part of one pi `AgentMessage.content` into a single string —
 *  mirrors `platform-extension/src/modes/entry.ts`'s own `extractAssistantText` (duplicated, not
 *  imported: agent-host and platform-extension are independently deployed processes — see this
 *  module's own doc comment). `content` may also be a bare string (pi's `UserMessage.content`
 *  shape; not expected here since this is only ever called for `role: 'assistant'`, but handled
 *  defensively since this reads untyped stdout JSON). */
function extractAssistantText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter(isTextContentPart)
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function translateMessageUpdate(event: Record<string, unknown>): BridgeResult {
  const assistantMessageEvent = asRecord(event.assistantMessageEvent);
  if (!assistantMessageEvent || assistantMessageEvent.type !== 'text_delta') {
    return { kind: 'none' };
  }
  const delta = assistantMessageEvent.delta;
  if (typeof delta !== 'string' || delta.length === 0) return { kind: 'none' };
  return { kind: 'event', fields: { type: 'textDelta', delta } };
}

function translateToolExecutionStart(event: Record<string, unknown>): BridgeResult {
  const toolCallId = event.toolCallId;
  const toolName = event.toolName;
  if (typeof toolCallId !== 'string' || typeof toolName !== 'string') return { kind: 'none' };
  return {
    kind: 'event',
    fields: { type: 'toolCallStarted', toolCallId, name: toolName, args: event.args },
  };
}

function translateToolExecutionEnd(event: Record<string, unknown>): BridgeResult {
  const toolCallId = event.toolCallId;
  if (typeof toolCallId !== 'string') return { kind: 'none' };
  // W7: pi's `tool_execution_end` carries `isError` alongside `result` (pi-agent-core's own event
  // type); forwarded so the platform stream can distinguish a failed tool call. Read defensively
  // like every other field here — absent or non-boolean degrades to "not reported".
  const isError = typeof event.isError === 'boolean' ? event.isError : undefined;
  // The kernel names its persisted tool-call record from `toolCallStarted`; the end carries the
  // name too, for a record whose start the kernel never saw (a kernel restart mid-call).
  const name = typeof event.toolName === 'string' ? event.toolName : undefined;
  return {
    kind: 'event',
    fields: {
      type: 'toolCallEnded',
      toolCallId,
      ...(name !== undefined ? { name } : {}),
      result: event.result,
      ...(isError !== undefined ? { isError } : {}),
    },
  };
}

function translateMessageEnd(event: Record<string, unknown>): BridgeResult {
  const message = asRecord(event.message);
  if (!message || message.role !== 'assistant') return { kind: 'none' };
  const text = extractAssistantText(message.content);
  if (!text) return { kind: 'none' };
  return { kind: 'event', fields: { type: 'message', role: 'assistant', content: { text } } };
}

/**
 * Legacy 1066 (#1740 R3): the HTTP status of the answer that ended a model call, as it reaches
 * pi's `errorMessage` — pi keeps the provider SDK's error text, and every provider API llm-proxy
 * serves puts the status at its head, in one of three forms (pi-ai 1.11.0; pinned by
 * `model-refusal.sdk.test.ts` against a local server answering as llm-proxy does):
 *   - `"<status> <body or message>"` — the SDKs' own message (anthropic-messages; any API's answer
 *     with no body, `"429 status code (no body)"`);
 *   - `"<status>: <body>"` — pi-ai's `formatProviderError` (openai-completions);
 *   - `"<provider> API error (<status>): <body>"` — the same with its prefix (openai-responses).
 * Only 4xx and 5xx count; a number anywhere else in the text is not the call's status. `null`
 * when there is none: the call failed before an answer (a connection refused or lost, a timeout)
 * or the provider ended the answer with an error of its own.
 */
const LEADING_STATUS = /^([45]\d\d)[: ]/;
const PREFIXED_STATUS = /^[^\n]*? API error \(([45]\d\d)\): /;

function httpStatusOf(text: string): number | null {
  const match = LEADING_STATUS.exec(text) ?? PREFIXED_STATUS.exec(text);
  return match?.[1] !== undefined ? Number(match[1]) : null;
}

/** Legacy 168: llm-proxy's refusal of a model call from a container nothing is bound to — a 401
 *  whose body carries the code (`UNBOUND_SOURCE_CODE`; llm-proxy's message starts with it too).
 *  Both are required, so an upstream error that merely mentions the word is not read as one. */
const UNBOUND_SOURCE_WORD = new RegExp(`\\b${UNBOUND_SOURCE_CODE}\\b`);

/**
 * Legacy 168, widened by legacy 1066: what one pi event says about the Turn's last model call —
 * `undefined` when it is not the end of an assistant message (it says nothing), `null` for an
 * assistant message that did not end in an error (an answer, a tool call, the length limit, or the
 * person's stop), and otherwise why it did not answer (`TurnModelRefusal`):
 *   - `'unbound_source'`: llm-proxy refused it because nothing is bound to the container's address
 *     while the platform reconnects it;
 *   - `'rate_limited'`: answered 429;
 *   - `'refused'`: answered any other 4xx (llm-proxy's or the provider's refusal);
 *   - `'upstream_error'`: answered a 5xx, or ended in an error with no status at the head of pi's
 *     text (`httpStatusOf`) — including an error end pi gave no text for.
 * `host.ts` keeps the last one per Turn and reports it on `turnEnded` (`modelRefusal`). Never
 * carries pi's error text. It is what pi recorded, not checked against llm-proxy's records of the
 * call (legacy 901).
 */
export function modelRefusalOf(raw: unknown): TurnModelRefusal | null | undefined {
  const event = asRecord(raw);
  if (!event || event.type !== 'message_end') return undefined;
  const message = asRecord(event.message);
  if (!message || message.role !== 'assistant') return undefined;
  if (message.stopReason !== 'error') return null;
  const text = typeof message.errorMessage === 'string' ? message.errorMessage : '';
  const status = httpStatusOf(text);
  if (status === 401 && UNBOUND_SOURCE_WORD.test(text)) return 'unbound_source';
  if (status === 429) return 'rate_limited';
  if (status !== null && status < 500) return 'refused';
  return 'upstream_error';
}

/** Translates one already-JSON-parsed line of pi's RPC stdout. `raw` is untyped — every field is
 *  read defensively (a malformed/unexpected shape degrades to `{kind:'none'}`, never throws). */
export function translatePiEvent(raw: unknown): BridgeResult {
  const event = asRecord(raw);
  if (!event || typeof event.type !== 'string') return { kind: 'none' };

  switch (event.type) {
    case 'message_update':
      return translateMessageUpdate(event);
    case 'tool_execution_start':
      return translateToolExecutionStart(event);
    case 'tool_execution_end':
      return translateToolExecutionEnd(event);
    case 'message_end':
      return translateMessageEnd(event);
    case 'agent_settled':
      return { kind: 'turnSettled' };
    default:
      return { kind: 'none' };
  }
}

/** The `prompt` RPC command for one Turn's user message (`docs/rpc.md` "prompt"). `id` is set to
 *  the platform `turnId` itself — a convenient, already-unique correlation key `host.ts` uses to
 *  recognize the matching `{"type":"response","command":"prompt","id":...}` acknowledgement (pi's
 *  own "accepted, queued, or handled" signal — `docs/rpc.md`: "Failures after acceptance are
 *  reported through the normal event and message stream, not as a second response for the same
 *  request id") as the real, pi-confirmed `turnAccepted`/`turnRejected` signal, rather than
 *  treating "the bytes were written to the container's stdin" alone as acceptance. `message`
 *  already carries the `<!--nexttime:turn_id=...-->` marker
 *  (`packages/kernel/src/application/host-bridge/turn-started-consumer.ts` prefixes it before
 *  `AgentHostRuntime.startTurn` is ever called — this module receives `input.prompt` already
 *  marked and forwards it verbatim).
 *
 *  C-005 AT3: `images` — the images the message gives the model (the `startTurn` frame's
 *  `images`), forwarded as pi's own `prompt` `images` (`docs/rpc-commands.md` "prompt",
 *  `ImageContent` items) in the same order; pi fits each to the model before keeping it in the
 *  session. Named only when there is one, so a prompt without images is written as before. */
export function buildPromptCommand(
  turnId: string,
  message: string,
  images?: readonly AgentHostPromptImage[],
): Record<string, unknown> {
  return {
    type: 'prompt',
    id: turnId,
    message,
    ...(images !== undefined && images.length > 0 ? { images: [...images] } : {}),
  };
}

/** The `switch_session` RPC command (`docs/rpc.md` "switch_session" — "Load a different session
 *  file. Can be cancelled by a `session_before_switch` extension event handler."):
 *  `{"type": "switch_session", "sessionPath": "/path/to/session.jsonl"}`, answered with
 *  `{"type":"response","command":"switch_session","success":true,"data":{"cancelled":false}}`
 *  (`data.cancelled: true` when an extension vetoed the switch; `success:false` plus `error` when
 *  it failed outright). A `sessionPath` that does not exist yet starts a new session there, which
 *  is what makes "one pi session file per chat" a decision `host.ts` can make on its own — see its
 *  module doc comment. `docs/rpc.md`'s own `switch_session` example omits the optional `id`, but
 *  every command accepts one and every response echoes it (pi 0.84.4's — and, unchanged, 0.87.1's
 *  — `dist/modes/rpc/rpc-mode.js`: `case "switch_session": ... return success(id, "switch_session",
 *  result)`, the same `success(id, ...)` helper the documented `prompt` echo goes through; 0.87.1's
 *  `docs/rpc.md` now states the id echo as the general rule, "Correlate commands and responses",
 *  and moved the per-command reference to `docs/rpc-commands.md`) — so
 *  `host.ts` correlates its own switch the same way it already correlates a `prompt`. */
export function buildSwitchSessionCommand(
  id: string,
  sessionPath: string,
): Record<string, unknown> {
  return { type: 'switch_session', id, sessionPath };
}

/** The `abort` RPC command (`docs/rpc.md` "abort" — "Abort the current agent operation"). */
export function buildAbortCommand(): Record<string, unknown> {
  return { type: 'abort' };
}
