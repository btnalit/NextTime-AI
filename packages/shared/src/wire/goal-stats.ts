import { z } from 'zod';
import {
  GoalAcceptanceCheckKindSchema,
  GoalOutcomeBasisSchema,
  GoalRefutationCauseSchema,
} from '../enums.js';
import { AcceptanceCheckIntentSchema } from '../goal-plan.js';

/**
 * wire/goal-stats (RS4 and AN5, docs/goal-stats-read-models-design-2027-01-01.md): how the
 * workspace's goals have done — `get_goal_stats`. A projection read when asked (no table of its
 * own), never a new truth: every number traces to `goal_runs`, `plan_revisions`,
 * `goal_acceptance_checks`, the baselines, `goal_refutations`, `action_requests`, `skills`, `tasks`
 * and the audit records of what people did.
 *
 * Numbers only, as `get_procedure_stats`: no goal, Turn, Task or principal id, no free text, and of
 * a check only what it looks at (the gate, the Operation, the link type) — never its parameters or
 * the values it expects. Counts, never shares: whether a count is enough to give as a share is
 * `sampleShare`'s to say (`goal-stats.ts`). What is not a count (a median, a percentile) is `null`
 * below the same sample: with few, it is one person's time.
 *
 * Which goals: those confirmed and ended. What people asked for and what a scheduled task started
 * are kept apart (`requested`, `scheduled`): a daily schedule is thirty near-identical goals a
 * month, and would otherwise be the workspace's number.
 */

const count = z.number().int().nonnegative();

/** The goals, by how they ended. `reported`: a scheduled read-only run nobody judges. Only
 *  `achieved` and `notAchieved` are in any share. */
export const GoalEndCountsWireSchema = z
  .object({
    ended: count,
    achieved: count,
    notAchieved: count,
    reported: count,
    cancelled: count,
    failed: count,
  })
  .strict();
export type GoalEndCountsWire = z.infer<typeof GoalEndCountsWireSchema>;

/** Why a goal with an outcome is not one the platform could check — the first that applies, in this
 *  order, so that these and `GoalPlatformCheckedWire.total` add up to the goals with an outcome. */
export const GoalNotCheckableWireSchema = z
  .object({
    /** The plan has no check the platform makes, and a step that can act. */
    noPlatformCheckActing: count,
    /** The plan has no check the platform makes, and no step that can act. */
    noPlatformCheck: count,
    /** Each check the platform makes says `hold`: it comes out the same had nothing been done. */
    holdOnly: count,
    /** A check that expects a change held before the work. */
    alreadyTrue: count,
    /** A check that says `hold` did not hold before the work: this plan could not pass. */
    holdBroken: count,
    /** A check confirmed before the platform looked at its kind beforehand. */
    notRecorded: count,
    /** The platform looked at a check beforehand and could not see it. */
    notSeen: count,
    /** The goal ended before the platform had looked at a check as the plan makes it: at once, or
     *  after a revision of the check that nothing ran on. */
    notLookedAt: count,
  })
  .strict();
export type GoalNotCheckableWire = z.infer<typeof GoalNotCheckableWireSchema>;

/**
 * 「经平台检查的达成率」: of the goals the platform could check, how many it saw achieved. It could
 * check a goal when the plan in force at the end has a check the platform makes that expects a
 * change, and the look each of the platform's checks went by was as it expects
 * (`checkBaselineVerdict`, the rule a check may pass by). Every goal in `achieved` is a positive
 * precedent (`goalPrecedentPolarity`); not the other way round, for a precedent asks nothing of the
 * time before the work. Of the others, the first that applies:
 * `total = achieved + notAchieved + refuted + onRequesterWord + notConfirmed`.
 */
export const GoalPlatformCheckedWireSchema = z
  .object({
    total: count,
    achieved: count,
    notAchieved: count,
    /** Recorded achieved, and the requester said since that it was not. */
    refuted: count,
    /** Recorded achieved on the requester's word over a check that did not pass. */
    onRequesterWord: count,
    /** Recorded achieved with nothing overridden, before its last round of checks was through. */
    notConfirmed: count,
    /** Of `total`, those with a check looked at only once a step had started (a revision added it):
     *  it was seen as it expects, but not before all the work. */
    lookedAtLate: count,
    notCheckable: GoalNotCheckableWireSchema,
  })
  .strict();
export type GoalPlatformCheckedWire = z.infer<typeof GoalPlatformCheckedWireSchema>;

const GoalActCountWireSchema = z
  .object({
    acts: count,
    /** The goals with at least one. */
    goals: count,
  })
  .strict();

/**
 * 「每个目标人介入的次数」: what people did to the goals between confirming them and their end — the
 * opening confirmation and the requester's confirmation of the result left out, as every goal has
 * them. One act is one call that had an effect, of the one kind its capability is. The kinds are not
 * added up: answering a gate is what gates are for, steering is a plan that needed help.
 */
export const GoalInterventionsWireSchema = z
  .object({
    /** Every confirmed goal that ended, however it did: cancelled and failed ones too. */
    goals: count,
    goalsWithNone: count,
    /** Answering an action's approval or a checkpoint, allowing a step's trial of a draft. */
    gate: GoalActCountWireSchema,
    /** Revising the plan, answering the planner's revision, resuming, lifting a hold, settling or
     *  running again an action whose outcome was unknown. */
    steer: GoalActCountWireSchema,
    /** Pausing, holding, cancelling, ending the goal early. */
    stop: GoalActCountWireSchema,
  })
  .strict();
export type GoalInterventionsWire = z.infer<typeof GoalInterventionsWireSchema>;

/** 「事后反证率」: of the goals recorded achieved, those whose requester has since said they were not
 *  (a refutation taken back does not count). A lower bound: nobody saying so is not anybody having
 *  looked. */
export const GoalRefutationStatsWireSchema = z
  .object({
    achieved: count,
    refuted: count,
    byBasis: z.array(
      z.object({ basis: GoalOutcomeBasisSchema, achieved: count, refuted: count }).strict(),
    ),
    byCause: z.array(z.object({ cause: GoalRefutationCauseSchema, refuted: count }).strict()),
  })
  .strict();
export type GoalRefutationStatsWire = z.infer<typeof GoalRefutationStatsWireSchema>;

export const GoalOriginStatsWireSchema = z
  .object({
    goals: GoalEndCountsWireSchema,
    platformChecked: GoalPlatformCheckedWireSchema,
    interventions: GoalInterventionsWireSchema,
    refutations: GoalRefutationStatsWireSchema,
  })
  .strict();
export type GoalOriginStatsWire = z.infer<typeof GoalOriginStatsWireSchema>;

/**
 * How often a check was used, and what came of it. One use is one goal's check (its key) in one
 * shape, however often it was looked at: a check a revision made `hold`, or to look at something
 * else, is another use from then on. `before` is the first look at that shape before the work
 * (`held` there is not `alreadyTrue`, which goes by the look the plan went by); `after` is the last
 * round and `overridden` the requester's word over it, of the shape in force at the end. `before`
 * and `after` each add up to `uses`.
 */
export const checkTallyShape = {
  uses: count,
  before: z
    .object({
      held: count,
      notHeld: count,
      /** The answer had nothing the predicate reads. */
      undetermined: count,
      /** There was no Fact to judge. */
      noFact: count,
      /** The platform looked and could not see: the gate refused or did not answer. */
      notSeen: count,
      /** No look settled before the first step started. */
      notLookedAt: count,
      notRecorded: count,
    })
    .strict(),
  after: z.object({ passed: count, notPassed: count, notReached: count }).strict(),
  /** The requester recorded the goal achieved over it. */
  overridden: count,
  /** It passed, and the requester has since said the goal had not been achieved then, or not by
   *  this run. */
  passedThenRefuted: count,
};

/** The checks the platform made of goals no Procedure's version was the plan of, grouped by what
 *  they look at. A Procedure's own are in `get_procedure_stats`. */
export const GoalCheckShapeStatsWireSchema = z
  .object({
    kind: GoalAcceptanceCheckKindSchema,
    intent: AcceptanceCheckIntentSchema,
    /** An observation's gate and Operation; `gateName` `null`: the gate is no longer there. */
    gatekeeperId: z.string().nullable(),
    gateName: z.string().nullable(),
    operation: z.string().nullable(),
    /** A fact check's link type, when the workspace's ontology declares it: a plan may name any, in its
     *  author's own words. `null` on a fact check: one it does not. */
    linkType: z.string().nullable(),
    ...checkTallyShape,
  })
  .strict();
export type GoalCheckShapeStatsWire = z.infer<typeof GoalCheckShapeStatsWireSchema>;

/** How people answered one kind of question. Seconds from asking to the answer, `null` below
 *  `STATS_MINIMUM_SAMPLE` answers. */
export const DecisionTimesWireSchema = z
  .object({
    approved: count,
    rejected: count,
    expired: count,
    medianSeconds: z.number().nonnegative().nullable(),
    p90Seconds: z.number().nonnegative().nullable(),
  })
  .strict();
export type DecisionTimesWire = z.infer<typeof DecisionTimesWireSchema>;

/** Skill versions published, by what the evaluation the publish named had found. */
export const SkillPublishStatsWireSchema = z
  .object({
    published: count,
    /** The evaluation the publish named had settled nothing (`inconclusive`). */
    inconclusive: count,
    /** Published with no evaluation of that content finished. */
    noEvaluation: count,
    /** The publish says nothing of evaluations: before they were recorded, or not a person's. */
    notRecorded: count,
    /** Since deprecated. */
    deprecated: count,
  })
  .strict();
export type SkillPublishStatsWire = z.infer<typeof SkillPublishStatsWireSchema>;

/**
 * AN5: what the entry agents handed straight to a Worker (`invoke_worker` in a Turn), beside what
 * went through a goal. A Task a Worker starts, and one that continues another, is part of the one it
 * came from; the admin agent's trials are in none of these.
 */
export const DelegationStatsWireSchema = z
  .object({
    direct: count,
    /** Those whose Workers asked for an action on a gate. */
    directActing: count,
    /** Steps given to a Worker, of the goals a Turn proposed. */
    goalSteps: count,
    goalStepsActing: count,
    /** Work of no goal that no Turn started: a person's own client, or the console. */
    withoutTurn: count,
    /** Turns with a direct delegation. */
    turns: count,
    /** Of them, those with two or more. */
    turnsWithSeveral: count,
  })
  .strict();
export type DelegationStatsWire = z.infer<typeof DelegationStatsWireSchema>;

/** The period asked for, in whole UTC days (`null`: open at that end). A goal is in it by when it ended; an approval by
 *  when it was asked; a Skill version by when it was published; a delegation or a goal's step by
 *  when it was first given to a Worker. */
export const GoalStatsWireSchema = z
  .object({
    from: z.string().nullable(),
    before: z.string().nullable(),
    requested: GoalOriginStatsWireSchema,
    scheduled: GoalOriginStatsWireSchema,
    /** Most used first. */
    checkShapes: z.array(GoalCheckShapeStatsWireSchema),
    actionApprovals: DecisionTimesWireSchema,
    checkpoints: DecisionTimesWireSchema,
    skillPublishes: SkillPublishStatsWireSchema,
    delegation: DelegationStatsWireSchema,
  })
  .strict();
export type GoalStatsWire = z.infer<typeof GoalStatsWireSchema>;
