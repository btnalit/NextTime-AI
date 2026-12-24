import { z } from 'zod';

/**
 * agent-host-protocol: the wire contract between the kernel and `@nexttime/agent-host` over the
 * kernel's `/internal/agent-host` WebSocket (design doc §7.2 "agent-host 只做事件桥", §7.10 "运行时
 * 适配层"; docs/development-tasks.md S1.5, second half). Shared the same way `handle-token.ts` is
 * shared between the kernel and `llm-proxy` (S1.7 "共享 Handle-token 原语") — one schema, so the
 * kernel's `application/host-bridge/agent-host-runtime.ts` (which validates every inbound frame
 * against it) and `@nexttime/agent-host`'s own `kernel-link.ts` (which constructs every outbound
 * frame against it) can never drift on shape.
 *
 * Trust boundary: the WebSocket handshake carries agent-host's own internal-plane credential
 * (`Authorization: Bearer …`; since R-03 each internal caller holds its own credential, derived
 * from the kernel's root secret, and `/internal/agent-host` admits only `agent-host` — see the
 * kernel's `interfaces/internal-auth`), the same guard `/internal/llm-usage` and
 * `/internal/handle-revocations` sit behind. Frames carry no credential of their own, and the
 * channel is additionally reachable only on the compose `control` network (design doc §11
 * "内核不发布端口"; defence in depth, no longer the sole boundary). The one secret that *does* cross this channel
 * — a freshly issued entry Capability Handle, carried inside a `startTurn` command — travels only
 * kernel → agent-host → the spawned container's env (`worker-supervisor`'s `/resident/spawn`
 * request body); agent-host must never log it (see agent-host's own kernel-link.ts doc comment).
 *
 * `AgentRuntimeEventWireSchema` mirrors (deliberately does not import — this package cannot depend
 * on `@nexttime/kernel`, and `@nexttime/kernel`'s own `application/host-bridge/agent-runtime.ts`
 * doc comment is explicit that the platform event vocabulary is "designed to be the one place chat
 * ... sees" — this schema is that same vocabulary's *wire* projection, kept shape-compatible by
 * hand, the same way `packages/shared/src/events.ts`'s existing `ChatStreamPayload` schema already
 * mirrors a subset of it) the four event-specific variants plus the four correlation fields every
 * `AgentRuntimeEvent` carries (`workspaceId`/`chatId`/`turnId`/`principalId`). Deliberately does
 * **not** carry a free-form `reason` string on the `turnEnded` variant — see the kernel-side
 * runtime's own doc comment on `agent-host-runtime.ts` for why (keeping this schema exactly
 * shape-compatible with the pre-existing `AgentRuntimeEventFields` type, rather than widening a
 * foundational S1.4 type for this task's sake). The one thing it does say about why is a closed
 * set, `modelRefusal` (legacy 168), mirrored on the kernel's `AgentRuntimeEvent` the same way.
 */

/** agent-host's budget for one worker-supervisor `/resident/spawn` call (its supervisor client's
 *  default timeout) — the first part of starting a Turn. */
export const AGENT_HOST_SPAWN_TIMEOUT_MS = 30_000;

/** What a Turn gets after the spawn returns, before agent-host can send `turnAccepted`: attach to
 *  the container, a cold pi process booting, the `switch_session` round trip and pi's answer to the
 *  `prompt`. The kernel's accept timeout is the spawn budget plus this (2026-10-02 review R-55:
 *  both used to be 30 s, so a slow spawn that succeeded still had its Turn marked `failed`). */
export const AGENT_HOST_TURN_STARTUP_MS = 30_000;

const CorrelationFieldsSchema = {
  workspaceId: z.string(),
  chatId: z.string(),
  turnId: z.string(),
  principalId: z.string(),
};

const AgentRuntimeEventTextDeltaSchema = z
  .object({
    type: z.literal('textDelta'),
    delta: z.string(),
    ...CorrelationFieldsSchema,
  })
  .strict();

const AgentRuntimeEventToolCallStartedSchema = z
  .object({
    type: z.literal('toolCallStarted'),
    toolCallId: z.string(),
    name: z.string(),
    args: z.unknown().optional(),
    ...CorrelationFieldsSchema,
  })
  .strict();

const AgentRuntimeEventToolCallEndedSchema = z
  .object({
    type: z.literal('toolCallEnded'),
    toolCallId: z.string(),
    // pi's `tool_execution_end.toolName`. Optional and additive like `isError`: the kernel names a
    // persisted tool-call record from it when it never saw the call's `toolCallStarted`.
    name: z.string().optional(),
    result: z.unknown().optional(),
    // W7: pi's own `tool_execution_end.isError` — whether the tool threw / returned an error
    // result to the model. Optional and additive: a runtime that does not know (older agent-host,
    // FakeAgentRuntime) simply omits it, and every consumer treats "absent" as "not known".
    isError: z.boolean().optional(),
    ...CorrelationFieldsSchema,
  })
  .strict();

const AgentRuntimeEventMessageSchema = z
  .object({
    type: z.literal('message'),
    role: z.enum(['assistant', 'tool']),
    content: z.record(z.string(), z.unknown()),
    ...CorrelationFieldsSchema,
  })
  .strict();

/**
 * Legacy 1066 (#1740 R3): how the entry agent's last model call in a Turn ended when it ended in an
 * error, other than llm-proxy's `unbound_source` (`TURN_MODEL_REFUSAL_VALUES`):
 *   - `refused`: answered with a 4xx other than 429 — llm-proxy refused the request (the model is
 *     not allowed, the workspace budget is spent, the body is too large or malformed) or the
 *     provider did;
 *   - `rate_limited`: answered 429;
 *   - `upstream_error`: anything else — a 5xx from llm-proxy or the provider, a connection that
 *     failed or was lost, or the provider ending the answer with an error of its own.
 * The kernel tells the chat with one message for all three (`system.model_call_failed`).
 */
export const MODEL_CALL_FAILURE_VALUES = ['refused', 'rate_limited', 'upstream_error'] as const;
export type ModelCallFailure = (typeof MODEL_CALL_FAILURE_VALUES)[number];

/**
 * Legacy 168, widened by legacy 1066: why the entry agent's last model call in a Turn did not
 * answer, when agent-host could tell from pi's own record of it — a closed set, never the
 * provider's error text. `unbound_source`: llm-proxy refused it because no Handle is bound to the
 * container's address (`UNBOUND_SOURCE_CODE`, handle-binding.ts) while the platform reconnects the
 * agent; the rest are `MODEL_CALL_FAILURE_VALUES`. The name predates the widening: `upstream_error`
 * is not a refusal.
 *
 * Legacy 901: what the agent's own runtime recorded about its call, as agent-host read it from
 * pi's error text in the container — not checked against llm-proxy's records of the call (its
 * usage rows, its refusals), which stay the authority on what llm-proxy did.
 */
export const TURN_MODEL_REFUSAL_VALUES = ['unbound_source', ...MODEL_CALL_FAILURE_VALUES] as const;
export const TurnModelRefusalSchema = z.enum(TURN_MODEL_REFUSAL_VALUES);
export type TurnModelRefusal = z.infer<typeof TurnModelRefusalSchema>;

const AgentRuntimeEventTurnEndedSchema = z
  .object({
    type: z.literal('turnEnded'),
    status: z.enum(['completed', 'interrupted', 'failed']),
    // Legacy 168 / 1066: set when the Turn's last model call did not answer (`TurnModelRefusal`) —
    // the kernel then ends a `completed` Turn as `failed` and tells its chat. Optional and additive:
    // an older agent-host never sends it. A value this side does not know reads as absent rather
    // than refusing the frame (`.catch`): the frame carries the Turn's end, which must not be lost
    // to a newer agent-host's new refusal.
    modelRefusal: TurnModelRefusalSchema.optional().catch(undefined),
    ...CorrelationFieldsSchema,
  })
  .strict();

/** Wire projection of `@nexttime/kernel`'s `AgentRuntimeEvent` (application/host-bridge/
 *  agent-runtime.ts) — see this module's own doc comment for why it is a hand-kept mirror rather
 *  than an import. */
export const AgentRuntimeEventWireSchema = z.discriminatedUnion('type', [
  AgentRuntimeEventTextDeltaSchema,
  AgentRuntimeEventToolCallStartedSchema,
  AgentRuntimeEventToolCallEndedSchema,
  AgentRuntimeEventMessageSchema,
  AgentRuntimeEventTurnEndedSchema,
]);
export type AgentRuntimeEventWire = z.infer<typeof AgentRuntimeEventWireSchema>;

// ---------------------------------------------------------------------------------------------
// agent-host -> kernel frames
//
// Replay (2026-10-02 review R-56; design doc §13 "事件桥重连并从最后确认的事件续读"): every frame but
// `hello` carries `seq`, a number agent-host assigns in sending order, starting at 1, once per
// *process* (it resets only with a new `instanceId`). agent-host keeps each frame until the kernel
// acknowledges it (`ack`, below) and, after the `hello` of every new connection, sends the
// unacknowledged ones again in order. The kernel processes a frame only if its `seq` is above the
// highest it has processed for that `instanceId`, so a frame sent twice is handled once. A frame
// sent into a half-open socket, or while no link was up, therefore still arrives — that is how a
// Turn's final message and `turnEnded` survive a WebSocket flap. agent-host bounds what it keeps
// per Turn (its `kernel-link.ts`); `seq` is optional so a frame without one is still accepted.
// ---------------------------------------------------------------------------------------------

const seqField = { seq: z.number().int().positive().optional() };

/** Sent once, immediately after the WebSocket opens. `instanceId` is a fresh `randomUUID()`
 *  generated once per agent-host *process* (not per connection) — it lets the kernel tell a mere
 *  reconnect of the same still-running agent-host process (same `instanceId`, e.g. a network
 *  blip — design doc §13 "agent-host 重启 | 入口容器不受影响...事件桥重连...对话在 Postgres 无损")
 *  apart from a genuine process restart (a new `instanceId` — agent-host's own in-memory turn
 *  bookkeeping and attached container streams did not survive, so nothing will ever report on
 *  whatever Turns the kernel still considers active from before). See agent-host-runtime.ts's
 *  `handleFrame` for exactly how the kernel acts on this distinction. */
export const AgentHostHelloFrameSchema = z
  .object({
    type: z.literal('hello'),
    instanceId: z.string(),
  })
  .strict();

/** Acknowledges a `startTurn` command: agent-host has durably taken ownership of this Turn (the
 *  entry container is spawned/reused and the `prompt` frame has been written to its stdin) — not
 *  that the Turn has *finished*. Resolves the kernel-side `AgentRuntime.startTurn()` promise. */
export const AgentHostTurnAcceptedFrameSchema = z
  .object({
    type: z.literal('turnAccepted'),
    turnId: z.string(),
    ...seqField,
  })
  .strict();

/** Reports that agent-host could not even start the Turn (e.g. the entry container failed to
 *  spawn). The kernel turns this into a `turnEnded {status:'failed'}` event through the sink —
 *  same as a `turnAccepted` timeout — rather than ever leaving a Turn hanging. */
export const AgentHostTurnRejectedFrameSchema = z
  .object({
    type: z.literal('turnRejected'),
    turnId: z.string(),
    reason: z.string(),
    /** Legacy 1180: refused because this resident is still on another Turn, and which — the one
     *  refusal after which the same Turn can start later. The kernel puts it back in the queue
     *  rather than ending it, and stops `busyTurnId` when it has already ended that Turn itself. */
    busyTurnId: z.string().optional(),
    ...seqField,
  })
  .strict();

/** One `AgentRuntimeEvent`, translated from pi's own RPC event vocabulary by agent-host's
 *  `bridge.ts` (the one place that translation happens — see that file's own doc comment) and
 *  forwarded verbatim. */
export const AgentHostRuntimeEventFrameSchema = z
  .object({
    type: z.literal('runtimeEvent'),
    event: AgentRuntimeEventWireSchema,
    ...seqField,
  })
  .strict();

/** R-56: agent-host's answer to a `stopTurn` for a Turn it has no record of (it already ended, or
 *  agent-host never received it). The kernel ends a Turn it still tracks `interrupted` on this —
 *  otherwise it would wait forever for a `turnEnded` agent-host will never send, and the chat
 *  would stay wedged. */
export const AgentHostTurnUnknownFrameSchema = z
  .object({
    type: z.literal('turnUnknown'),
    turnId: z.string(),
    ...seqField,
  })
  .strict();

export const AgentHostToKernelFrameSchema = z.discriminatedUnion('type', [
  AgentHostHelloFrameSchema,
  AgentHostTurnAcceptedFrameSchema,
  AgentHostTurnRejectedFrameSchema,
  AgentHostRuntimeEventFrameSchema,
  AgentHostTurnUnknownFrameSchema,
]);
export type AgentHostToKernelFrame = z.infer<typeof AgentHostToKernelFrameSchema>;

// ---------------------------------------------------------------------------------------------
// kernel -> agent-host frames
// ---------------------------------------------------------------------------------------------

/** Begins a Turn. `handle` is a freshly issued (or reissued, once <10% of its ttl remains) entry
 *  Capability Handle (design doc §5.1.4, S1.9 `issueHandle`/`entryScope`) — never logged by
 *  either side; it travels from here straight into the spawned container's env
 *  (`worker-supervisor`'s `/resident/spawn` request body) and nowhere else. `kernelLlmUrl` is
 *  what agent-host passes through as the same request's `llmUrl` (worker-supervisor's own
 *  `/resident/spawn` contract, docs/runbooks/host-worker-runtime.md §9) — the kernel is the one
 *  process that already knows the configured `KERNEL_LLM_URL`; agent-host does not need its own
 *  opinion about it. */
/** One Skill mounted by *content*, not a host path — the same `skillsInline` shape S2.14's Task
 *  path already established (`worker-supervisor`'s `config.ts` `TaskSkillInlineSchema`; this
 *  package cannot import that package's schema directly, so the shape is re-declared here,
 *  structurally identical). `files` keys are relative filenames under `<agentDir>/skills/<name>/`
 *  (`"SKILL.md"` at minimum). The kernel resolves this from the caller's `effective.enabledSkills`
 *  (S3.13) on every `startTurn`, the same way `systemPrompt`/`model`/`egressDeny` below are already
 *  resolved fresh each time. */
const AgentHostSkillInlineSchema = z
  .object({
    name: z.string().min(1),
    files: z.record(z.string(), z.string()),
  })
  .strict();

/** The media types an image attachment can have (the kernel's sniffing, C-005 AT1/AT3) — the ones
 *  an image given to the model with a prompt is. */
export const AGENT_HOST_PROMPT_IMAGE_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

/**
 * C-005 AT3: one image the person attached to the message a Turn starts from, given to the model
 * with the prompt — pi 1.1.0's RPC `prompt` `images` item (`docs/rpc-commands.md` "prompt":
 * `ImageContent`, `{"type": "image", "data": "<base64>", "mimeType": "image/png"}`), forwarded by
 * agent-host as it is. `data` is the parts of the attachment's stored file that draw the picture —
 * its text (comments, Exif, XMP, a colour profile) left out by the kernel (design 4.16) — base64,
 * not re-encoded or decoded: the runtime fits an image to its model itself (the model's
 * `inputLimits.images.resize`, legacy 1012) before keeping it in the conversation. Like the prompt
 * text, it travels kernel → agent-host → the container's pi and nowhere else: never logged, never
 * in an audit row or outbox event.
 */
export const AgentHostPromptImageSchema = z
  .object({
    type: z.literal('image'),
    data: z.string().min(1),
    mimeType: z.enum(AGENT_HOST_PROMPT_IMAGE_MEDIA_TYPES),
  })
  .strict();
export type AgentHostPromptImage = z.infer<typeof AgentHostPromptImageSchema>;

export const KernelStartTurnCommandSchema = z
  .object({
    type: z.literal('startTurn'),
    workspaceId: z.string(),
    chatId: z.string(),
    turnId: z.string(),
    principalId: z.string(),
    prompt: z.string(),
    handle: z.string(),
    kernelLlmUrl: z.string(),
    /** S2.6: the workspace's published `kind='entry'` WorkerDefinition's `systemPrompt`, resolved
     *  by `AgentHostRuntime.startTurn` right before sending this frame — replaces
     *  `deploy/worker-runtime/entrypoint.sh`'s S1 stopgap default (that script now only writes its
     *  static text when this is never provided, e.g. no published entry definition yet). Optional
     *  so a workspace with nothing published still starts a Turn — the entrypoint's write-if-
     *  missing fallback covers that case; this frame never fails a Turn on a missing definition. */
    systemPrompt: z.string().optional(),
    /** S2.6: `<provider>/<id>` from that same definition, when the workspace has set one
     *  (`create-workspace --entry-model`, or a later published version) — becomes the entry
     *  container's CMD (`worker-supervisor`'s `spawn-spec.ts`: `['--model', model]`,
     *  `entrypoint.sh`'s own `"$@"` passthrough). Omitted leaves pi's own default model
     *  selection in place. */
    model: z.string().optional(),
    /** feat/egress-definition-lists: the same published `kind='entry'` WorkerDefinition's own
     *  `egressDeny` (`packages/shared/src/worker-definition.ts`), resolved fresh alongside
     *  `systemPrompt`/`model` on every `startTurn` — forwarded by agent-host as `/resident/spawn`'s
     *  own `egressDeny`, which worker-supervisor writes into the spawned/reused container's
     *  `SOURCE_MAP_FILE` entry (`egress-map.ts`'s `deny`) so `@nexttime/egress-proxy`'s existing
     *  per-source deny check (`policy.ts`) narrows that entry session's own egress on top of the
     *  platform's fixed deny list. Omitted (no definition published, or none set) leaves the
     *  existing/no per-source deny list untouched — never a widening either way. */
    egressDeny: z.array(z.string()).optional(),
    /** S3.13: the caller's own `effective.enabledSkills`, resolved and rendered by the kernel
     *  (`application/gateway`'s `resolvePublishedSkills`/`renderSkillMarkdownFile`, the same
     *  functions `application/task/definition-content.ts`'s `resolveSkillsInline` already uses for
     *  the Task path) — forwarded by agent-host as `/resident/spawn`'s own `skillsInline`, which
     *  worker-supervisor writes to the entry container's `<agentDir>/skills/<name>/` before
     *  (re)creating it. Omitted/empty means no Skill is mounted — never a widening. */
    skillsInline: z.array(AgentHostSkillInlineSchema).optional(),
    /** S7-E (P-C §6.5 决定 E1): the platform's active runtime image (`PlatformSettings.
     *  activeRuntimeImage`), resolved by the kernel fresh on every `startTurn` — forwarded by
     *  agent-host as `/resident/spawn`'s own `image`, validated by worker-supervisor against the
     *  same `WORKER_IMAGE_ALLOWLIST` `/task/spawn` already enforces (403 `image_not_allowed`).
     *  Omitted = worker-supervisor's own `WORKER_IMAGE` env default applies, unchanged from before
     *  this field existed. A changed value forces `resident-service.ts`'s `spawn()` to recreate the
     *  entry container (spec-drift rebuild, same mechanism `skillsInline`/Handle rotation use).
     *  `min(1)` (P3 hotfix, post-v0.16.0 review): an empty string is not a valid image reference —
     *  matches worker-supervisor's own `config.ts` `SpawnRequestSchema.image`
     *  (`z.string().min(1).optional()`), which this frame's `image` ultimately becomes
     *  `/resident/spawn`'s own `image`. */
    image: z.string().min(1).optional(),
    /** S11 AA4c-2 (the AA4c plan's D8): `admin_agent` — the Turn of the person's admin agent in a
     *  trial workspace, run in a container of its own (`/resident/spawn`'s `agentKind`), never the
     *  person's entry container. Absent: the entry agent's, as before; the kernel names the field
     *  only for an admin agent's Turn, so an agent-host from before it refuses only those. */
    agentKind: z.literal('admin_agent').optional(),
    /** C-005 AT3: the images the Turn's message gives the model, in the order its attachment list
     *  names them (`image 1`, `image 2`, …) — forwarded by agent-host as pi's `prompt` `images`.
     *  The kernel names the field only when there is one, so an agent-host from before it refuses
     *  only such a Turn. */
    images: z.array(AgentHostPromptImageSchema).min(1).optional(),
  })
  .strict();

/** Requests that a running Turn stop (§9.4 `stop_agent`). `principalId` is included because
 *  agent-host indexes its attached container streams by principal, not by turn — the kernel
 *  already knows which principal a `turnId` belongs to from its own `startTurn` bookkeeping. */
export const KernelStopTurnCommandSchema = z
  .object({
    type: z.literal('stopTurn'),
    turnId: z.string(),
    principalId: z.string(),
    /** S11 AA4c-2: the stopped Turn's kind, as its `startTurn` named it — agent-host keeps one Turn
     *  per person and agent kind. Absent: the entry agent's. */
    agentKind: z.literal('admin_agent').optional(),
  })
  .strict();

/** R-56: the kernel has received every agent-host frame up to and including `seq` (see the replay
 *  note above the agent-host -> kernel frames); agent-host may forget them. */
export const KernelAckFrameSchema = z
  .object({
    type: z.literal('ack'),
    seq: z.number().int().positive(),
  })
  .strict();

export const KernelToAgentHostFrameSchema = z.discriminatedUnion('type', [
  KernelStartTurnCommandSchema,
  KernelStopTurnCommandSchema,
  KernelAckFrameSchema,
]);
export type KernelToAgentHostFrame = z.infer<typeof KernelToAgentHostFrameSchema>;
