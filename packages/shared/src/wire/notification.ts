import { z } from 'zod';
import {
  GoalRunPauseReasonSchema,
  LlmRefusalScopeSchema,
  type NotificationKind,
  NotifiedActionRequestDecisionSchema,
  NotifiedStepApprovalStatusSchema,
  ObjectiveOutcomeSchema,
  TaskFailureCategorySchema,
  TaskNoProgressReasonSchema,
  TriggerPauseReasonSchema,
  TriggerRunFailureSchema,
  TriggerRunSkipReasonSchema,
} from '../enums.js';

/**
 * wire/notification (CB7, C-007): one person's notification — what happened (`kind`), what it is
 * about (`subject`, the resource the reader opens), a few closed values to say it in one line
 * (`data`), when, and whether they have read it. One schema per kind, so a reader narrows `data`
 * and `subject.type` by `kind`; the union is what `list_notifications` returns and what the
 * `notification.created` push carries (`events.ts`).
 *
 * No free text anywhere (I-NT3, linkage 0004): every `data` field is an enum, a number or a
 * boolean, so nothing a gate, a Worker or a person wrote reaches a notification. The console
 * words the line itself from `kind` and `data`, and reads the subject for anything more.
 */

const notificationBase = {
  id: z.string(),
  createdAt: z.string(),
  /** `null` while unread; when the recipient marked it read (`mark_notifications_read`) — or,
   *  for one asking them to decide something (`action_request_pending`,
   *  `goal_awaiting_confirmation`, `step_approval_pending`), when the platform found it no longer waits for them (legacy
   *  1036). */
  readAt: z.string().nullable(),
};

function subject<const T extends string>(type: T) {
  return z.object({ type: z.literal(type), id: z.string() }).strict();
}

export const ActionRequestPendingNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('action_request_pending'),
    subject: subject('action_request'),
    data: z.object({}).strict(),
  })
  .strict();

export const ActionRequestDecidedNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('action_request_decided'),
    subject: subject('action_request'),
    data: z.object({ status: NotifiedActionRequestDecisionSchema }).strict(),
  })
  .strict();

export const TaskFailedNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('task_failed'),
    subject: subject('task'),
    /** The closed grouping of the Task's failure reason (`taskFailureCategory`), never the reason
     *  text itself. */
    data: z.object({ failureCategory: TaskFailureCategorySchema }).strict(),
  })
  .strict();

export const GoalCompletedNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('goal_completed'),
    subject: subject('goal_run'),
    data: z.object({ outcome: ObjectiveOutcomeSchema }).strict(),
  })
  .strict();

export const GoalFailedNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('goal_failed'),
    subject: subject('goal_run'),
    data: z.object({}).strict(),
  })
  .strict();

export const GoalPausedNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('goal_paused'),
    subject: subject('goal_run'),
    /** `held`: a workspace owner paused the recipient's run (`pausedByAuthority: owner`) and only
     *  an owner can lift it; `pauseReason` is then `requested`. */
    data: z.object({ pauseReason: GoalRunPauseReasonSchema, held: z.boolean() }).strict(),
  })
  .strict();

/** Legacy 1065: the recipient's run waits for their word on whether it was achieved
 *  (`confirm_goal_acceptance`, or `end_goal` as not achieved). Nothing to carry: the run's own read
 *  (`get_goal`, `awaitingConfirmation`) says what is asked. */
export const GoalAwaitingConfirmationNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('goal_awaiting_confirmation'),
    subject: subject('goal_run'),
    data: z.object({}).strict(),
  })
  .strict();

export const BudgetWarningNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('budget_warning'),
    subject: subject('workspace'),
    /** Which daily budget, and how much of it the workspace has used (80 or more). */
    data: z.object({ budget: LlmRefusalScopeSchema, percent: z.number().min(0).max(100) }).strict(),
  })
  .strict();

// C-006 TR3: what a scheduled task's creator hears of — the platform paused it, or a run of it
// started nothing. The reader opens the Trigger (`get_trigger`, `list_trigger_runs`).

export const TriggerAutoPausedNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('trigger_auto_paused'),
    subject: subject('trigger'),
    /** Why the platform paused it: `consecutive_failures`, `owner_authority_lost` or
     *  `procedure_unpublished` — never `requested`, a person's own pause. */
    data: z.object({ pauseReason: TriggerPauseReasonSchema }).strict(),
  })
  .strict();

export const TriggerRunSkippedNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('trigger_run_skipped'),
    subject: subject('trigger'),
    data: z.object({ skipReason: TriggerRunSkipReasonSchema }).strict(),
  })
  .strict();

export const TriggerRunFailedNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('trigger_run_failed'),
    subject: subject('trigger'),
    data: z.object({ failure: TriggerRunFailureSchema }).strict(),
  })
  .strict();

// Legacy 967 stage 3 (W3-3c): a delegation's chain went round, and the platform did not continue it.
// The reader opens the Task (`get_task`: its handoff, `continuationOf`), whose audit
// (`task.not_continued`) carries what the kernel counted.

export const TaskNoProgressNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('task_no_progress'),
    subject: subject('task'),
    /** Why — the same unfinished items as the segment before, or no gate call and no observed
     *  Fact the chain had not made — and whether the reader is the Task's requester (`false`: a
     *  workspace owner, told because a Worker going round spends the workspace's budget). */
    data: z.object({ reason: TaskNoProgressReasonSchema, requester: z.boolean() }).strict(),
  })
  .strict();

// GO19a: a checkpoint of a goal. The reader opens the StepApproval (`get_step_approval`): whoever
// decides one need not be able to read its goal, so the goal is not named here. What it asks and
// what was said are not carried (I-NT3).

export const StepApprovalPendingNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('step_approval_pending'),
    subject: subject('step_approval'),
    data: z.object({}).strict(),
  })
  .strict();

export const StepApprovalDecidedNotificationWireSchema = z
  .object({
    ...notificationBase,
    kind: z.literal('step_approval_decided'),
    subject: subject('step_approval'),
    data: z.object({ status: NotifiedStepApprovalStatusSchema }).strict(),
  })
  .strict();

export const NotificationWireSchema = z.discriminatedUnion('kind', [
  ActionRequestPendingNotificationWireSchema,
  ActionRequestDecidedNotificationWireSchema,
  TaskFailedNotificationWireSchema,
  GoalCompletedNotificationWireSchema,
  GoalFailedNotificationWireSchema,
  GoalPausedNotificationWireSchema,
  BudgetWarningNotificationWireSchema,
  TriggerAutoPausedNotificationWireSchema,
  TriggerRunSkippedNotificationWireSchema,
  TriggerRunFailedNotificationWireSchema,
  GoalAwaitingConfirmationNotificationWireSchema,
  TaskNoProgressNotificationWireSchema,
  StepApprovalPendingNotificationWireSchema,
  StepApprovalDecidedNotificationWireSchema,
]);
export type NotificationWire = z.infer<typeof NotificationWireSchema>;

/**
 * Each kind's `data` schema, for the one write path (the kernel's `insertNotification`) to hold a
 * row to before it is stored — so I-NT3 rests on a check every row passes, not only on each
 * producer's types (#501 on CB7). `notification.test.ts` holds every field here to a closed value:
 * an enum, a literal, a number or a boolean.
 */
export const NOTIFICATION_DATA_SCHEMAS = {
  action_request_pending: ActionRequestPendingNotificationWireSchema.shape.data,
  action_request_decided: ActionRequestDecidedNotificationWireSchema.shape.data,
  task_failed: TaskFailedNotificationWireSchema.shape.data,
  goal_completed: GoalCompletedNotificationWireSchema.shape.data,
  goal_failed: GoalFailedNotificationWireSchema.shape.data,
  goal_paused: GoalPausedNotificationWireSchema.shape.data,
  budget_warning: BudgetWarningNotificationWireSchema.shape.data,
  trigger_auto_paused: TriggerAutoPausedNotificationWireSchema.shape.data,
  trigger_run_skipped: TriggerRunSkippedNotificationWireSchema.shape.data,
  trigger_run_failed: TriggerRunFailedNotificationWireSchema.shape.data,
  goal_awaiting_confirmation: GoalAwaitingConfirmationNotificationWireSchema.shape.data,
  task_no_progress: TaskNoProgressNotificationWireSchema.shape.data,
  step_approval_pending: StepApprovalPendingNotificationWireSchema.shape.data,
  step_approval_decided: StepApprovalDecidedNotificationWireSchema.shape.data,
} as const satisfies Record<NotificationKind, z.ZodObject>;

/** The `data` of each kind, for the producers (`application/linkage`) to type what they write. */
export type NotificationData<K extends NotificationWire['kind']> = Extract<
  NotificationWire,
  { kind: K }
>['data'];
