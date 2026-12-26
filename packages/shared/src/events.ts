import { z } from 'zod';
import { ActionKindSchema } from './action-description.js';
import {
  ActionRequestStatusSchema,
  EpistemicStatusSchema,
  GoalRunStatusSchema,
  LlmRefusalScopeSchema,
  StepApprovalStatusSchema,
  StepRunStatusSchema,
  TaskNotContinuedReasonSchema,
  TaskStatusSchema,
  TriggerPauseReasonSchema,
  WorkerRunStatusSchema,
} from './enums.js';
import { GOAL_RUN_CHANGE_VALUES } from './transitions.js';
import { AttachmentWireSchema } from './wire/attachment.js';
import { ActionRequestWireSchema } from './wire/governance.js';
import { NotificationWireSchema } from './wire/notification.js';
import { TaskWireSchema } from './wire/task.js';
import { TriggerRunWireSchema, TriggerWireSchema } from './wire/trigger.js';

/**
 * Platform event vocabulary (design doc §7.10 domain/outbox events; §9.4 chat WebSocket push
 * events). Two families share one discriminated union so a single `PlatformEventSchema` can
 * validate anything crossing a module or transport boundary:
 *
 * - Domain events (§7.10): written to `outbox` in the same transaction as the state transition
 *   that caused them; other kernel modules subscribe instead of importing internals or querying
 *   another module's tables. `chat`/`web` may only consume these, never `approval`/`task` directly.
 * - Chat WS push events (§9.4): what `chat.ws` sends over `/ws` to a subscribed browser client.
 *   `chat.stream` itself carries one of five sub-kinds (`textDelta`/`toolCallStarted`/
 *   `toolCallEnded`/`workerSpawned`/`taskUpdated`), modeled as a nested discriminated union.
 *
 * Domain `TaskUpdated`/`ActionRequestUpdated` and WS `task.updated`/`action.updated` are
 * deliberately distinct variants — one is an internal bus event, the other a wire notification —
 * per their separate listings in §7.10 and §9.4.
 */

// ---------------------------------------------------------------------------------------------
// §7.10 domain event vocabulary — kept name- and shape-compatible with the pre-existing
// PLATFORM_EVENT_NAMES export (previously in index.ts).
// ---------------------------------------------------------------------------------------------

export const PLATFORM_EVENT_NAMES = [
  'TurnStarted',
  'TurnCompleted',
  'TaskUpdated',
  'WorkerRunUpdated',
  'ActionRequestPending',
  'ActionRequestUpdated',
  'ConnectionRequested',
  'ConnectionCreated',
  'GatekeeperAddressChanged',
  'FactAsserted',
  'EgressObserved',
  'BudgetWarning',
  'GoalRunUpdated',
  'StepRunUpdated',
  'TriggerUpdated',
  'TaskHandoffReported',
  'TaskNotContinued',
  'StepApprovalUpdated',
] as const;

export type PlatformEventName = (typeof PLATFORM_EVENT_NAMES)[number];

export const PlatformEventNameSchema = z.enum(PLATFORM_EVENT_NAMES);

const TurnStartedEvent = z.object({
  type: z.literal('TurnStarted'),
  workspaceId: z.string(),
  chatId: z.string(),
  turnId: z.string(),
  principalId: z.string(),
  // S1.4 addition (docs/development-tasks.md S1.4, design doc §7.10 "outbox domain events are
  // the coupling mechanism"): `application/chat` and `application/host-bridge` never import each
  // other (.dependency-cruiser.cjs forbids chat/host-bridge -> application/task, and by
  // convention neither reaches into the other's module internals either) — this event is the
  // only channel between them.
  //
  // `chatMessageId` (lane-1 P2 fix, replacing the original `prompt: z.string()` field): a
  // reference into `chat_messages` (RLS-scoped the same as the Chat itself, §5.6), not the
  // message text inline. The full prompt previously lived in `outbox.payload` under
  // workspace-only RLS and was never pruned — readable by any workspace member, indefinitely,
  // regardless of the originating Chat's own visibility. `application/host-bridge`'s TurnStarted
  // consumer resolves this id back to text (under the originating principal's own RLS context)
  // immediately before handing it to `AgentRuntime.startTurn` — see
  // `packages/kernel/src/index.ts`'s `resolveTurnPrompt` wiring.
  chatMessageId: z.string(),
  // S11 AA4c (migrations/core/0053): an admin agent's Chat names its agent and the `admin_agent`
  // session the Turn runs through (the one its Activity records, core 0052) — the runtime issues
  // that session's Handle and starts the admin agent's own container. Absent: the entry agent.
  agentKind: z.literal('admin_agent').optional(),
  sessionId: z.string().optional(),
  // Legacy 1180: which start of the Turn this is (1 for its first). A Turn an agent refused as busy
  // goes back to the queue and is started again, under a new event; delivery is at least once, so
  // the consumer starts a Turn only for the event of its current start. Absent: 1 (a row written
  // before the field).
  startAttempt: z.number().int().positive().optional(),
});

const TurnCompletedEvent = z.object({
  type: z.literal('TurnCompleted'),
  workspaceId: z.string(),
  chatId: z.string(),
  turnId: z.string(),
  status: z.enum(['completed', 'interrupted', 'failed']),
});

const TaskUpdatedEvent = z.object({
  type: z.literal('TaskUpdated'),
  workspaceId: z.string(),
  taskId: z.string(),
  status: TaskStatusSchema,
});

/** S2.7 addition (docs/development-tasks.md S2.7 "add TaskUpdated/WorkerRunUpdated events in the
 *  existing style if absent" — TaskUpdated already existed, this is the sibling that did not).
 *  Emitted by `application/task` on every WorkerRun transition (provisioning/running/suspended/
 *  terminated), same "domain bus event, not a wire notification" role `TaskUpdated` already
 *  plays. */
const WorkerRunUpdatedEvent = z.object({
  type: z.literal('WorkerRunUpdated'),
  workspaceId: z.string(),
  workerRunId: z.string(),
  taskId: z.string(),
  status: WorkerRunStatusSchema,
});

const ActionRequestPendingEvent = z.object({
  type: z.literal('ActionRequestPending'),
  workspaceId: z.string(),
  actionRequestId: z.string(),
  gatekeeperId: z.string(),
  actionKindTag: z.string(),
  resourceScope: z.string().optional(),
  // S2.3 addition (design doc §7.10 "审批路由是 approval 发事件、chat 订阅后写各持有者的系统消息",
  // §8.5 "卡片出现的位置：进入每个持有范围者自己的对话...与审批队列"): the principal ids I14's routing
  // resolved as holders of this ActionRequest's `action_kind × resource_scope` (every active
  // capability_grants match plus the workspace owner(s), governance/approval/routing.ts) — not
  // necessarily including the requester. `chat`/`web` (S2.11/S2.10, out of this task's scope) read
  // this list to know whose Chat/queue gets a system message; `approval` itself never imports
  // `chat` (.dependency-cruiser.cjs), so this event is the only channel carrying that fan-out list.
  holderPrincipalIds: z.array(z.string()),
});

const ActionRequestUpdatedEvent = z.object({
  type: z.literal('ActionRequestUpdated'),
  workspaceId: z.string(),
  actionRequestId: z.string(),
  status: ActionRequestStatusSchema,
});

/** S2.13 addition (docs/development-tasks.md S2.13 deliverable 1: "emit a ConnectionRequested
 *  outbox event so S2.11's linkage/chat can surface a card later"): the "建立" step's proposal
 *  half — `request_connection` produces this the moment a connection request card is created,
 *  before any human has filled in an endpoint or credential. `ConnectionCreated` below remains
 *  the event for when that request is actually resolved into a registered Gatekeeper. No
 *  `application/linkage` consumer is added by this task (out of scope — see PR body); this is
 *  the event shape a future task wires a consumer for. */
const ConnectionRequestedEvent = z.object({
  type: z.literal('ConnectionRequested'),
  workspaceId: z.string(),
  connectionRequestId: z.string(),
  kind: z.enum(['http', 'mcp', 'cli', 'ssh']),
  target: z.string(),
  requestedBy: z.string(),
});

const ConnectionCreatedEvent = z.object({
  type: z.literal('ConnectionCreated'),
  workspaceId: z.string(),
  gatekeeperId: z.string(),
  kind: z.enum(['http', 'mcp', 'cli', 'ssh']),
  target: z.string(),
});

/** Legacy 701: a gate a workspace connected itself moved to a new address
 *  (`approve_gate_address_change`). Its id — and every Operation, Grant, auto-approval, Procedure
 *  and WorkerDefinition naming it — is unchanged; whatever the kernel remembers about its old host
 *  is not (the member-account presence answers, `credential-presence.ts`). */
const GatekeeperAddressChangedEvent = z.object({
  type: z.literal('GatekeeperAddressChanged'),
  workspaceId: z.string(),
  gatekeeperId: z.string(),
  gateAddressChangeId: z.string(),
});

const FactAssertedEvent = z.object({
  type: z.literal('FactAsserted'),
  workspaceId: z.string(),
  factId: z.string(),
  objectId: z.string().optional(),
  epistemicStatus: EpistemicStatusSchema,
});

const EgressObservedEvent = z.object({
  type: z.literal('EgressObserved'),
  workspaceId: z.string(),
  activityId: z.string(),
  domain: z.string(),
  bytes: z.number().int().nonnegative().optional(),
});

/** `budget` (M2) says which of a `workspace_daily` warning's two budgets crossed 80%: the daily
 *  token sum (`LLM_DAILY_TOKEN_BUDGET`) or the daily cost quota (`task.daily_cost_budget_usd`) —
 *  the same names llm-proxy's refusal at 100% carries (`LLM_REFUSAL_SCOPE_VALUES`). Absent on a
 *  `task` / `turn` warning, and on a `workspace_daily` one written before it (always tokens). */
const BudgetWarningEvent = z.object({
  type: z.literal('BudgetWarning'),
  workspaceId: z.string(),
  scope: z.enum(['task', 'turn', 'workspace_daily']),
  budget: LlmRefusalScopeSchema.optional(),
  taskId: z.string().optional(),
  turnId: z.string().optional(),
  percent: z.number().min(0).max(100),
});

/** Legacy 967 stage 3 (W3-1, design §4.6): a Task completed with a handoff (its result lists what
 *  is still to do) and waits for the kernel to judge whether it stopped near its budget. Written in
 *  the transaction that accepts the result, to be delivered no sooner than a short delay later, by
 *  which time the run's last model calls have been counted (`application/task/handoff.ts`). The
 *  Task id only: the judgment reads everything else from the rows. */
const TaskHandoffReportedEvent = z.object({
  type: z.literal('TaskHandoffReported'),
  workspaceId: z.string(),
  taskId: z.string(),
});

/** Legacy 967 stage 3 (W3-3c, design §4.6): the platform did not continue a top-level delegation
 *  that handed off near its budget, and why. Written in the transaction that records the
 *  `task.not_continued` audit (`application/task/continuation.ts`), once per Task; the linkage
 *  module tells the Task's requester and the workspace's owners when the chain went round
 *  (`task_no_progress`). */
const TaskNotContinuedEvent = z.object({
  type: z.literal('TaskNotContinued'),
  workspaceId: z.string(),
  taskId: z.string(),
  reason: TaskNotContinuedReasonSchema,
});

/** S11 GO2 (plan §4.2 item 5): every GoalRun transition — written by `application/goal` in the
 *  transaction that moves the row, with its audit record. Ids, the change and the resulting status
 *  only: what a consumer (the console, a milestone message) shows is read back from the row under
 *  the reader's own RLS, never carried in the outbox. `change` (S11 GO5e-2, `GoalRunChange`) says
 *  which change it was — `status` alone does not tell a confirmation from a resume, or a hold from
 *  the pause it took over; absent on an event written before it. `actorPrincipalId` (GO19a): on a
 *  `pause` a person's act made — their own pause, or their no to a checkpoint, which is not on the
 *  row (`goal_runs.paused_by` is a person's pause alone); absent when the advancer paused it. */
const GoalRunUpdatedEvent = z.object({
  type: z.literal('GoalRunUpdated'),
  workspaceId: z.string(),
  goalRunId: z.string(),
  status: GoalRunStatusSchema,
  change: z.enum(GOAL_RUN_CHANGE_VALUES).optional(),
  actorPrincipalId: z.string().optional(),
});

/** S11 GO2: every StepRun transition, same shape and rules as {@link GoalRunUpdatedEvent}. */
const StepRunUpdatedEvent = z.object({
  type: z.literal('StepRunUpdated'),
  workspaceId: z.string(),
  goalRunId: z.string(),
  stepRunId: z.string(),
  status: StepRunStatusSchema,
});

/** GO19a: a StepApproval made (`pending`) or settled — written by `application/goal` in the
 *  transaction that writes the row, with its audit record. Ids and the status only: the question,
 *  who may decide it and what they said are read back from the row. */
const StepApprovalUpdatedEvent = z.object({
  type: z.literal('StepApprovalUpdated'),
  workspaceId: z.string(),
  goalRunId: z.string(),
  stepRunId: z.string(),
  stepApprovalId: z.string(),
  status: StepApprovalStatusSchema,
});

/**
 * C-006 TR3: something its creator should hear of happened to a scheduled task (Trigger) — written
 * by `application/trigger` in the transaction that made it happen:
 *   - `run_skipped`: a scheduled run started nothing, and it is the first of a row of skips for
 *     that reason (the run says which, `trigger_runs.skip_reason`);
 *   - `run_failed`: starting a scheduled run's goal was refused (`trigger_runs.failure`);
 *   - `auto_paused`: the platform paused it (`pauseReason`, never `requested`) — at a run, or when
 *     the goal of one failed and made the row of failures as long as it allows.
 * Ids and closed values only, like {@link GoalRunUpdatedEvent}: `application/linkage` reads the
 * Trigger and the run back under its creator's RLS and writes their notification. Not the
 * `trigger.updated` push below, which carries the Trigger whole to a connected console.
 */
const TriggerUpdatedDomainEvent = z.object({
  type: z.literal('TriggerUpdated'),
  workspaceId: z.string(),
  triggerId: z.string(),
  /** The run it is about — for `auto_paused`, the run that paused it or whose goal did. */
  triggerRunId: z.string(),
  notice: z.enum(['run_skipped', 'run_failed', 'auto_paused']),
  /** With `auto_paused` only. */
  pauseReason: TriggerPauseReasonSchema.optional(),
});

// ---------------------------------------------------------------------------------------------
// §9.4 chat WebSocket push events
// ---------------------------------------------------------------------------------------------

const ChatMessageEvent = z.object({
  type: z.literal('chat.message'),
  chatId: z.string(),
  message: z.object({
    id: z.string(),
    // S1.4 addition: `tool` (migrations/core/0008_chat_messages.sql `chat_messages.role` CHECK,
    // docs/development-tasks.md S1.4 deliverable 1) — a persisted tool-result message, distinct
    // from the ephemeral `chat.stream` toolCallStarted/toolCallEnded deltas.
    role: z.enum(['user', 'assistant', 'tool', 'system']),
    text: z.string(),
    createdAt: z.string(),
    // S1.4 addition: the `chat_messages.sequence` cursor this message was persisted at
    // (migrations/core/0008_chat_messages.sql). §9.4's subscribe_chat(chatId, startAfter) needs
    // this on every pushed `chat.message` to replay-then-dedupe against live delivery without
    // gaps or duplicates (docs/development-tasks.md S1.4 acceptance criterion).
    sequence: z.number(),
    // S2.11 addition (docs/development-tasks.md S2.11 deliverable 1), generalized by a review fix
    // (code-review finding "chat.message payload drift"): `kind` is the stored `chat_messages`
    // row's own `content.kind` (kernel's `chatMessageKind`, application/chat/service.ts), and
    // `content` is that row's `content` verbatim — derived the same way, by every producer, for
    // every role, not only the three `role='system'` shapes `application/linkage` writes
    // (`chat-message-content.ts`'s `SystemMessageKind`). In practice `kind` is still `undefined`
    // for an ordinary user/assistant/tool message today (its `content` has no `kind` field of its
    // own), but a client no longer has to special-case *which producer* a message came from
    // (live push vs. `get_chat_history`/`subscribe_chat` replay) to decide whether `kind` might be
    // present — before this fix, only the live system-message push set it; the same row loaded
    // from history did not. `content` stays a bare record here (not the stricter
    // `SystemMessageContent` union) so this file need not import chat-message-content.ts's own
    // type — a consumer that cares can re-validate with `SystemMessageContentSchema` itself.
    kind: z.string().optional(),
    content: z.record(z.string(), z.unknown()).optional(),
    // S10 E1: the message's Turn (`ChatMessageWire.turnId`) — set by the producers that know it
    // (agent replies, history replay); absent or `null` for a system card and the user's own push.
    turnId: z.string().nullable().optional(),
  }),
});

const ChatStreamTextDelta = z.object({
  streamKind: z.literal('textDelta'),
  delta: z.string(),
  // Legacy 162: the kernel's live-text scrubber (governance/redaction/secret-stream.ts) held back
  // more than its bound while waiting to see whether the text was a secret, so it dropped what it
  // held: this delta ends with the one `[redacted]` that stands for it, and no more of the Turn's
  // text streams until its next event. The Turn's stored reply, scrubbed, replaces the live text
  // when it arrives. Absent on every other delta — a `[redacted]` without it is one value scrubbed.
  paused: z.literal(true).optional(),
});
const ChatStreamToolCallStarted = z.object({
  streamKind: z.literal('toolCallStarted'),
  toolCallId: z.string(),
  name: z.string(),
  args: z.unknown().optional(),
});
const ChatStreamToolCallEnded = z.object({
  streamKind: z.literal('toolCallEnded'),
  toolCallId: z.string(),
  result: z.unknown().optional(),
  // W7: forwarded from the agent runtime's `toolCallEnded.isError` (agent-host-protocol.ts) so a
  // chat client — and the acceptance driver counting tool outcomes under a real model — can tell
  // a failed tool call from a successful one without parsing `result`. Optional, additive.
  isError: z.boolean().optional(),
});
const ChatStreamWorkerSpawned = z.object({
  streamKind: z.literal('workerSpawned'),
  taskId: z.string(),
  workerRunId: z.string(),
  definitionId: z.string(),
});
const ChatStreamTaskUpdated = z.object({
  streamKind: z.literal('taskUpdated'),
  taskId: z.string(),
  status: TaskStatusSchema,
});

const ChatStreamPayload = z.discriminatedUnion('streamKind', [
  ChatStreamTextDelta,
  ChatStreamToolCallStarted,
  ChatStreamToolCallEnded,
  ChatStreamWorkerSpawned,
  ChatStreamTaskUpdated,
]);

const ChatStreamEvent = z.object({
  type: z.literal('chat.stream'),
  chatId: z.string(),
  turnId: z.string(),
  payload: ChatStreamPayload,
});

const ChatMetadataEvent = z.object({
  type: z.literal('chat.metadata'),
  chatId: z.string(),
  metadata: z.record(z.string(), z.unknown()),
});

// C-005 (AT0 contract; docs/console-backend-followup-design-2026-12-03.md §4.4, §4.10): one of the
// Chat's attachments changed — it moved on while being checked and read (`stage`), became ready,
// was refused or failed (with why), was carried by a message, was removed or expired. Pushed to the
// Chat's subscribers, the attachment whole — the same `AttachmentWire` the reads return
// (metadata only, never its content), so a client shows a file's progress without polling. Sent
// from AT1 on.
const ChatAttachmentEvent = z.object({
  type: z.literal('chat.attachment'),
  chatId: z.string(),
  attachment: AttachmentWireSchema,
});

const ActionPendingEvent = z.object({
  type: z.literal('action.pending'),
  actionRequestId: z.string(),
  gatekeeperId: z.string(),
  title: z.string(),
  description: z.string(),
  // S3.7 wire fix (docs/wire-contract-conventions.md §1/§5): reuses `ActionKindSchema`
  // (action-description.ts) — the vocabulary table's own definition of `actionKind` — rather than
  // an equivalent inline `{tag,label}` shape defined a second time here.
  actionKind: ActionKindSchema,
  awaitDecision: z.boolean(),
  simulated: z.unknown().optional(),
});

// `action.updated`/`task.updated` carry no display data beyond id+status — an exact subset of the
// corresponding resource object (docs/wire-contract-conventions.md §3, 2026-09-08 decision:
// "服务端推送事件的 payload 与对应资源对象同形...不另造形状"), so the primary key field is `id`, same as
// the resource itself, not a bespoke `actionRequestId`/`taskId`. `action.pending` (above) is
// different — a synthesized notification card with its own display fields (title/description/
// actionKind) no ActionRequest wire object carries, so `actionRequestId` there is a genuine
// `<resource>Id` cross-reference, not a same-shape subset; left unchanged.
// S3.7 wire fix (docs/wire-contract-conventions.md §3, 2026-09-08 decision: "服务端推送事件的
// payload 与对应资源对象同形"): `.pick()`'d directly off the same `ActionRequestWireSchema`/
// `TaskWireSchema` the `get_action`/`approve`/`reject`/`get_task` capability results use
// (`packages/shared/src/capabilities.ts`, `./wire/*.ts`) — a literal same-shape subset, not a
// second, independently-typed `{id, status}` guess.
const ActionUpdatedEvent = z.object({
  type: z.literal('action.updated'),
  ...ActionRequestWireSchema.pick({ id: true, status: true }).shape,
});

const TaskUpdatedPushEvent = z.object({
  type: z.literal('task.updated'),
  ...TaskWireSchema.pick({ id: true, status: true }).shape,
});

// CB7 (C-007): a notification was written for the person this connection is (`application/linkage`,
// after its transaction commits). Like `chat.message`, the resource rides whole under its own key —
// the same `NotificationWire` `list_notifications` returns, never a second shape. Nothing is pushed
// when a person marks theirs read: the caller already has `mark_notifications_read`'s answer.
const NotificationCreatedEvent = z.object({
  type: z.literal('notification.created'),
  notification: NotificationWireSchema,
});

// Legacy 1036: the platform marked some of this person's notifications read — ones that asked them
// to decide something that no longer waits for them (an action request someone decided, or that
// expired; a goal that no longer waits for their confirmation). By id only: a reader refreshes with
// `list_notifications`.
const NotificationReadEvent = z.object({
  type: z.literal('notification.read'),
  ids: z.array(z.string()),
});

// C-006 (TR1 contract; docs/console-backend-followup-design-2026-12-03.md §5.9): a scheduled task
// changed — created, confirmed, revised, paused (by a person or the platform), resumed, ended or
// deleted — or one of its runs was recorded (started, skipped or failed) or its GoalRun ended.
// Pushed to its creator's connected sessions, the resource whole under its own key — the same
// `TriggerWire` / `TriggerRunWire` the reads return. Anyone else who may read it (an operator, an
// owner) refreshes with `list_triggers` / `list_trigger_runs`. Sent from TR2 on.
const TriggerUpdatedEvent = z.object({
  type: z.literal('trigger.updated'),
  trigger: TriggerWireSchema,
});

const TriggerRunEvent = z.object({
  type: z.literal('trigger.run'),
  run: TriggerRunWireSchema,
});

/** Discriminated union of every event that crosses a module, WS, or MCP boundary in the platform. */
export const PlatformEventSchema = z.discriminatedUnion('type', [
  TurnStartedEvent,
  TurnCompletedEvent,
  TaskUpdatedEvent,
  WorkerRunUpdatedEvent,
  ActionRequestPendingEvent,
  ActionRequestUpdatedEvent,
  ConnectionRequestedEvent,
  ConnectionCreatedEvent,
  GatekeeperAddressChangedEvent,
  FactAssertedEvent,
  EgressObservedEvent,
  BudgetWarningEvent,
  TaskHandoffReportedEvent,
  TaskNotContinuedEvent,
  StepApprovalUpdatedEvent,
  GoalRunUpdatedEvent,
  StepRunUpdatedEvent,
  TriggerUpdatedDomainEvent,
  ChatMessageEvent,
  ChatStreamEvent,
  ChatMetadataEvent,
  ChatAttachmentEvent,
  ActionPendingEvent,
  ActionUpdatedEvent,
  TaskUpdatedPushEvent,
  NotificationCreatedEvent,
  NotificationReadEvent,
  TriggerUpdatedEvent,
  TriggerRunEvent,
]);

export type PlatformEvent = z.infer<typeof PlatformEventSchema>;
export type ChatStreamPayload = z.infer<typeof ChatStreamPayload>;
