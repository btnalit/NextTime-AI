import { z } from 'zod';
import { type GoalBudget, GoalBudgetSchema } from './goal-plan.js';
import { GoalFromProcedureSchema } from './procedure.js';

/**
 * trigger (C-006, TR1 contract; docs/console-backend-followup-design-2026-12-03.md §5, §5.12): what
 * a person writes when they make or change a scheduled task (Trigger) — its schedule, its action
 * and its bounds — and the limits on each. The kernel is the authority on every one of them: it
 * parses the cron expression, resolves the time zone, computes the next times
 * (`preview_trigger_schedule`) and checks the Procedure and its parameters; a client composes these
 * shapes and shows what the kernel answers, it never parses a cron expression itself (handoff §6.8
 * item 7).
 */

/** A Trigger's name: what the console lists, the trigger's chat is called and an audit row names. */
export const TRIGGER_NAME_MAX_CHARS = 120;

/** A cron expression: five fields (minute, hour, day of month, month, day of week). */
export const TRIGGER_CRON_EXPRESSION_MAX_CHARS = 120;

/** An IANA time zone name (`Asia/Shanghai`, `America/Los_Angeles`, `UTC`). */
export const TRIGGER_TIMEZONE_MAX_CHARS = 64;

/** A `prompt` Trigger's sentence — what the read-only Worker is asked each time. */
export const TRIGGER_PROMPT_MAX_CHARS = 2000;

/** `pauseAfterFailures`: how many failures in a row pause a Trigger (default 3, §5.8). */
export const TRIGGER_PAUSE_AFTER_FAILURES_DEFAULT = 3;
export const TRIGGER_PAUSE_AFTER_FAILURES_MAX = 10;

/** The platform settings for scheduled tasks (`PlatformSettingsWire`, TR2): the shortest interval
 *  between two times of a schedule (15 minutes unless configured; never under 1, a cron
 *  expression's own resolution) and how many active Triggers one person may have (5 unless
 *  configured, at most 100). Scheduled tasks themselves are off unless an administrator turns them
 *  on (`triggersEnabled`). */
export const TRIGGER_MIN_INTERVAL_DEFAULT_MINUTES = 15;
export const TRIGGER_MIN_INTERVAL_FLOOR_MINUTES = 1;
export const TRIGGER_ACTIVE_LIMIT_DEFAULT = 5;
export const TRIGGER_ACTIVE_LIMIT_CEILING = 100;

/**
 * A `prompt` Trigger's budget for each run (§5.4 "预算不用人填", TR3b): the platform's
 * `triggerPromptBudget` (`PlatformSettingsWire`), this unless an administrator sets another. It is
 * both what a `prompt` Trigger gets when it names none and the most it may name — field by field —
 * so a person can lower it, never raise it. One step's attempts (`maxSteps` counts attempts, so a
 * step that fails is tried again within it), no revisions (a `prompt` run's plan is the platform's
 * one step, never revised), half an hour.
 */
export const TRIGGER_PROMPT_BUDGET_DEFAULT: GoalBudget = {
  maxTokens: 200_000,
  maxSteps: 3,
  maxRevisions: 0,
  maxWallClockSeconds: 1800,
};

/** `propose_trigger` (TR3c): how long a proposal waits for its person before it expires — a new
 *  Trigger proposed is then discarded, a proposed change dropped beside the revision in force. */
export const TRIGGER_PROPOSAL_TTL_DAYS = 7;

/** `preview_trigger_schedule`: how many next times it computes (default 5, at most 20). */
export const TRIGGER_PREVIEW_DEFAULT_COUNT = 5;
export const TRIGGER_PREVIEW_MAX_COUNT = 20;

/** `list_triggers` / `list_trigger_runs`: page size when `limit` is absent, and its ceiling. */
export const TRIGGER_LIST_DEFAULT_LIMIT = 50;
export const TRIGGER_LIST_MAX_LIMIT = 200;

const timezone = z.string().trim().min(1).max(TRIGGER_TIMEZONE_MAX_CHARS);
const instant = z.iso.datetime({ offset: true });

/**
 * When a Trigger fires (§5.8 "时间"): a cron expression in a time zone, until an optional end, or
 * one time. The time zone is required — a Trigger never runs on the kernel's own clock zone. A time
 * skipped by a daylight-saving change runs at the next valid time; a time that occurs twice runs
 * once. The shortest interval between two times is a platform setting (15 minutes unless
 * configured): a schedule that fires more often is refused (400 invalid_params).
 */
export const TriggerScheduleSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('cron'),
      expression: z.string().trim().min(1).max(TRIGGER_CRON_EXPRESSION_MAX_CHARS),
      timezone,
      /** No run is scheduled after it; the Trigger then ends. */
      endsAt: instant.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('once'),
      at: instant,
      timezone,
    })
    .strict(),
]);
export type TriggerSchedule = z.infer<typeof TriggerScheduleSchema>;

/**
 * What a Trigger starts, as a person writes it (§5.2):
 *   - `procedure`: a GoalRun made from a published Procedure, exactly as `propose_goal`'s
 *     `fromProcedure` makes one (its latest published version unless `version` names one —
 *     the Trigger pins the version it resolved), with its parameters. Builder or above.
 *   - `prompt`: a sentence, handed each time to the workspace's read-only Worker as a one-step,
 *     read-only GoalRun (§5.4). Which Worker is the workspace's, pinned when the Trigger is
 *     activated — not something the person names here. Member or above.
 */
export const TriggerActionParamsSchema = z.discriminatedUnion('kind', [
  GoalFromProcedureSchema.extend({ kind: z.literal('procedure') }).strict(),
  z
    .object({
      kind: z.literal('prompt'),
      text: z.string().max(TRIGGER_PROMPT_MAX_CHARS).regex(/\S/, 'says nothing'),
    })
    .strict(),
]);
export type TriggerActionParams = z.infer<typeof TriggerActionParamsSchema>;

/**
 * Everything a revision of a Trigger holds, as `create_trigger` and `propose_trigger` take it — the
 * group I-T4 makes a person confirm as one: what it does, when, with which bounds.
 *
 * - `readOnly`: each run's steps may only observe — an execute request is refused, never queued for
 *   approval (I-T3). A `prompt` Trigger is always read-only (`false` is refused); a `procedure` one
 *   waits for a person's approval wherever a step needs one unless this is `true`.
 * - `budget`: each run's GoalRun budget. Required for `procedure`. For `prompt`, the platform's
 *   default when absent, and never above the platform's ceiling for it (400 invalid_params).
 * - `pauseAfterFailures`: failures in a row before the platform pauses it.
 */
const triggerDefinitionShape = {
  name: z.string().trim().min(1).max(TRIGGER_NAME_MAX_CHARS),
  schedule: TriggerScheduleSchema,
  action: TriggerActionParamsSchema,
  readOnly: z.boolean().optional(),
  budget: GoalBudgetSchema.optional(),
  pauseAfterFailures: z.number().int().min(1).max(TRIGGER_PAUSE_AFTER_FAILURES_MAX).optional(),
};

/** The rules across fields of a Trigger's definition (`TriggerDefinitionParamsSchema`'s, and
 *  `propose_trigger`'s, which adds `triggerId`). */
export function checkTriggerDefinition(
  value: {
    readonly action?: TriggerActionParams;
    readonly readOnly?: boolean;
    readonly budget?: unknown;
  },
  ctx: z.RefinementCtx,
): void {
  if (value.action?.kind === 'prompt' && value.readOnly === false) {
    ctx.addIssue({
      code: 'custom',
      path: ['readOnly'],
      message: 'a prompt trigger is always read-only',
    });
  }
  if (value.action?.kind === 'procedure' && value.budget === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['budget'],
      message: 'a procedure trigger needs a budget',
    });
  }
}

export const TriggerDefinitionParamsSchema = z
  .object(triggerDefinitionShape)
  .strict()
  .superRefine(checkTriggerDefinition);
export type TriggerDefinitionParams = z.infer<typeof TriggerDefinitionParamsSchema>;

/** `update_trigger`: the fields that change, each whole; absent ones stay as they are. At least one. */
export const TriggerChangeParamsSchema = z
  .object({
    name: triggerDefinitionShape.name.optional(),
    schedule: TriggerScheduleSchema.optional(),
    action: TriggerActionParamsSchema.optional(),
    readOnly: z.boolean().optional(),
    budget: GoalBudgetSchema.optional(),
    pauseAfterFailures: triggerDefinitionShape.pauseAfterFailures,
  })
  .strict();

/**
 * `update_trigger`'s rule across fields given together: a pair no revision may hold is refused
 * before the kernel reads the Trigger (a `prompt` action with `readOnly: false`). The kernel then
 * checks the whole revision the change makes — merged with the one in force — as
 * {@link checkTriggerDefinition} checks a new one.
 */
export function checkTriggerChange(
  value: { readonly action?: TriggerActionParams; readonly readOnly?: boolean },
  ctx: z.RefinementCtx,
): void {
  if (value.action?.kind === 'prompt' && value.readOnly === false) {
    ctx.addIssue({
      code: 'custom',
      path: ['readOnly'],
      message: 'a prompt trigger is always read-only',
    });
  }
}
