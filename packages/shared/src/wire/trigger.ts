import { z } from 'zod';
import {
  GoalRunStatusSchema,
  TriggerPauseAuthoritySchema,
  TriggerPauseReasonSchema,
  TriggerRevisionAuthorSchema,
  TriggerRevisionStatusSchema,
  TriggerRunCauseSchema,
  TriggerRunFailureSchema,
  TriggerRunOutcomeSchema,
  TriggerRunSkipReasonSchema,
  TriggerStatusSchema,
} from '../enums.js';
import { GoalBudgetSchema } from '../goal-plan.js';
import { TriggerScheduleSchema } from '../trigger.js';

/**
 * wire/trigger (C-006, TR1 contract; docs/console-backend-followup-design-2026-12-03.md §5, §5.12):
 * a scheduled task (Trigger), its revisions and its runs, as every read returns them and the
 * `trigger.updated` / `trigger.run` pushes carry them (`events.ts`). Plus `fromTrigger`, the
 * reference a GoalRun, a Task or an ActionRequest started by a Trigger carries back to it.
 *
 * A Trigger holds no credential and no Handle (I-T2): `createdBy` is whose authority each run has —
 * checked as it is at the time of each run, never stored as a grant.
 */

/**
 * What a Trigger starts, as reads show it — the revision's action with what the platform resolved:
 *   - `procedure`: the pinned Procedure version, its name as it reads now, and the parameters
 *     (suspected credentials masked as a step's input is; `null`: none given).
 *   - `prompt`: the sentence, and the read-only Worker version that carries it — pinned when the
 *     Trigger was activated (`null` while it is only proposed).
 */
export const TriggerActionWireSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('procedure'),
      procedureId: z.string(),
      version: z.number().int().positive(),
      procedureName: z.string(),
      parameters: z.record(z.string(), z.unknown()).nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('prompt'),
      text: z.string(),
      workerDefinitionId: z.string().nullable(),
      workerVersion: z.number().int().positive().nullable(),
    })
    .strict(),
]);
export type TriggerActionWire = z.infer<typeof TriggerActionWireSchema>;

/** What a revision holds — the group I-T4 makes a person confirm as one. */
const triggerDefinitionWire = {
  name: z.string(),
  schedule: TriggerScheduleSchema,
  action: TriggerActionWireSchema,
  readOnly: z.boolean(),
  budget: GoalBudgetSchema,
  pauseAfterFailures: z.number().int().positive(),
};

/**
 * One revision of a Trigger. A person's change is `confirmed` as it is made; an entry agent's
 * proposal waits for its person (`proposed`, until `expiresAt`) and is then `confirmed`,
 * `rejected` or `expired`. `decidedAt`: when it was confirmed, rejected or expired (`null` while
 * proposed).
 */
export const TriggerRevisionWireSchema = z
  .object({
    revision: z.number().int().positive(),
    status: TriggerRevisionStatusSchema,
    ...triggerDefinitionWire,
    author: TriggerRevisionAuthorSchema,
    createdAt: z.string(),
    expiresAt: z.string().nullable(),
    decidedAt: z.string().nullable(),
  })
  .strict();
export type TriggerRevisionWire = z.infer<typeof TriggerRevisionWireSchema>;

/**
 * A Trigger as lists show it. The definition fields are its revision in force (`revision`); for a
 * `proposed` Trigger, which has none yet, they are the proposal's and `revision` is `null`.
 *
 * - `createdBy`: the person it runs for — every run's requester (I-T2).
 * - `pendingRevision`: a revision an entry agent proposed and its person has not decided (`null`:
 *   none). For a `proposed` Trigger, the proposal itself.
 * - `revision` is also what `update_trigger` sends back: a change made on a revision that is no
 *   longer the one in force is refused (409 `trigger_changed`).
 * - `pauseReason`: set exactly while `paused`. `pausedBy` / `pausedByAuthority`: the person who
 *   paused it, or who holds it, and with what authority — `owner`: a workspace owner holds it, and
 *   its creator can neither resume it nor run it now until an owner lifts the hold
 *   (`release_trigger_hold`); `null` when only the platform paused it, and once an owner has lifted
 *   the hold. A hold placed on a Trigger the platform paused keeps the platform's `pauseReason`.
 * - `chatId`: the conversation the platform made for it, where each run's goal card and report
 *   are written (§5.8 "结果去向"); `null` while only proposed.
 * - `nextRunAt`: its next scheduled time while `active`; `null` otherwise.
 * - `consecutiveFailures`: failures in a row under the revision in force since its last run that
 *   did not fail — a change sets it back to 0, a resume does not.
 * - `lastRun`: its latest run, in short — with why it was skipped or failed to start, so a list can
 *   say so without reading its runs.
 */
export const TriggerWireSchema = z
  .object({
    id: z.string(),
    status: TriggerStatusSchema,
    pauseReason: TriggerPauseReasonSchema.nullable(),
    pausedBy: z.string().nullable(),
    pausedByAuthority: TriggerPauseAuthoritySchema.nullable(),
    createdBy: z.string(),
    revision: z.number().int().positive().nullable(),
    pendingRevision: z.number().int().positive().nullable(),
    ...triggerDefinitionWire,
    chatId: z.string().nullable(),
    nextRunAt: z.string().nullable(),
    consecutiveFailures: z.number().int().nonnegative(),
    lastRun: z
      .object({
        id: z.string(),
        scheduledFor: z.string(),
        outcome: TriggerRunOutcomeSchema,
        skipReason: TriggerRunSkipReasonSchema.nullable(),
        failure: TriggerRunFailureSchema.nullable(),
        goalRunId: z.string().nullable(),
      })
      .strict()
      .nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    endedAt: z.string().nullable(),
  })
  .strict();
export type TriggerWire = z.infer<typeof TriggerWireSchema>;

/** `get_trigger`: the Trigger and every revision of it, newest first. */
export const TriggerDetailWireSchema = TriggerWireSchema.extend({
  revisions: z.array(TriggerRevisionWireSchema),
}).strict();
export type TriggerDetailWire = z.infer<typeof TriggerDetailWireSchema>;

/**
 * One time a Trigger came due, or was run by hand (§5.3 TriggerRun) — every one is recorded, a
 * skipped one too (§5.10). At most one per Trigger and scheduled time (I-T6).
 *
 * - `revision`: the revision it ran under.
 * - `scheduledFor`: the time it was due (for a `manual` run, when it was asked for); `firedAt`:
 *   when the platform took it up.
 * - `skipReason`: set exactly when `outcome` is `skipped`; `failure`: exactly when `failed`.
 * - `goalRunId`: the GoalRun it started (only when `started`), and `goalStatus` that run's status
 *   as of this read.
 */
export const TriggerRunWireSchema = z
  .object({
    id: z.string(),
    triggerId: z.string(),
    revision: z.number().int().positive(),
    cause: TriggerRunCauseSchema,
    scheduledFor: z.string(),
    firedAt: z.string(),
    outcome: TriggerRunOutcomeSchema,
    skipReason: TriggerRunSkipReasonSchema.nullable(),
    failure: TriggerRunFailureSchema.nullable(),
    goalRunId: z.string().nullable(),
    goalStatus: GoalRunStatusSchema.nullable(),
  })
  .strict();
export type TriggerRunWire = z.infer<typeof TriggerRunWireSchema>;

/** `preview_trigger_schedule`: the next times a schedule fires, as ISO 8601 UTC instants, and the
 *  platform's shortest allowed interval. Fewer than asked when a `once` or `endsAt` schedule has
 *  fewer left. */
export const TriggerSchedulePreviewWireSchema = z
  .object({
    nextRunsAt: z.array(z.string()),
    minIntervalMinutes: z.number().int().positive(),
    /** TR3b: a `prompt` Trigger's budget for each run — the platform's default, and the most one may
     *  name, field by field (`PlatformSettingsWire.triggerPromptBudget`), for the form to show. */
    promptBudget: GoalBudgetSchema,
  })
  .strict();
export type TriggerSchedulePreviewWire = z.infer<typeof TriggerSchedulePreviewWireSchema>;

/** `propose_trigger`: the Trigger the proposal is for — a new, `proposed` one, or the existing one
 *  it would change — and the proposed revision, which waits for its person. */
export const ProposeTriggerResultWireSchema = z
  .object({
    trigger: TriggerWireSchema,
    proposal: TriggerRevisionWireSchema,
  })
  .strict();
export type ProposeTriggerResultWire = z.infer<typeof ProposeTriggerResultWireSchema>;

/**
 * Where a GoalRun, a Task or an ActionRequest came from when a Trigger started it (§5.3: a
 * TriggerRun `started` a GoalRun, and that run's Tasks and requests carry the same reference).
 * Absent on everything else. `triggerName` as the Trigger is named now; `chatId` its own
 * conversation, where each run's goal card and report land (§5.8) — every Trigger that started a
 * run has one (goal/0021), `null` only were that ever not so. Only its creator may open it.
 *
 * Not called `origin`: that word already has one meaning on the wire — which channel drafted a
 * version (docs/wire-contract-conventions.md §1).
 */
export const FromTriggerWireSchema = z
  .object({
    triggerId: z.string(),
    triggerName: z.string(),
    triggerRunId: z.string(),
    chatId: z.string().nullable(),
  })
  .strict();
export type FromTriggerWire = z.infer<typeof FromTriggerWireSchema>;
