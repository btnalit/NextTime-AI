import { z } from 'zod';

/**
 * wire/goal-costs (RS4-3, docs/goal-stats-read-models-design-2027-01-01.md §3.5): what goals spent on
 * model calls. A call is a goal's when a Worker of one of its Tasks made it — its steps' attempts and
 * the child Tasks they handed on, the planner's and the reviewers'; the conversation that proposed the
 * goal is not among them. A call llm-proxy refused reached no model and is not counted.
 *
 * Not the figures of `get_llm_usage_daily` under another name: tokens are of all four kinds, as a
 * goal's `usage.tokens` counts them, and a call without a cost is counted only when its cost is not
 * known. Nor do the two add up to the same over a period: a goal's whole cost is read where the goal
 * ended, a day's calls on the day they were made.
 */

const count = z.number().int().nonnegative();
const usd = z.number().nonnegative();

export const GoalCostFiguresWireSchema = z
  .object({
    calls: count,
    inputTokens: count,
    outputTokens: count,
    cacheReadTokens: count,
    cacheWriteTokens: count,
    costUsd: usd,
    /** The calls whose cost is not known — the model has no price, or the answer gave no usage. Above
     *  0, `costUsd` is a lower bound. A call the provider failed without a token recorded is not one. */
    unknownCostCalls: count,
  })
  .strict();
export type GoalCostFiguresWire = z.infer<typeof GoalCostFiguresWireSchema>;

/** The calls to one model of one provider. */
export const GoalModelCostWireSchema = GoalCostFiguresWireSchema.extend({
  provider: z.string(),
  model: z.string(),
}).strict();
export type GoalModelCostWire = z.infer<typeof GoalModelCostWireSchema>;

/** `get_goal_cost`: one goal's, so far when it has not ended. */
export const GoalCostWireSchema = z
  .object({
    goalRunId: z.string(),
    totals: GoalCostFiguresWireSchema,
    /** By cost, most first; they add up to `totals`. */
    models: z.array(GoalModelCostWireSchema),
  })
  .strict();
export type GoalCostWire = z.infer<typeof GoalCostWireSchema>;

/** What a number of goals spent together. */
export const GoalGroupCostWireSchema = z
  .object({
    goals: count,
    /** Of `goals`, those that made a model call. */
    withCalls: count,
    totals: GoalCostFiguresWireSchema,
  })
  .strict();
export type GoalGroupCostWire = z.infer<typeof GoalGroupCostWireSchema>;

/** The goals of one origin that were confirmed and ended in the period. */
export const GoalOriginCostStatsWireSchema = z
  .object({
    /** Those that ran to their end, achieved or not. */
    completed: GoalGroupCostWireSchema,
    /** Those that failed or were cancelled. */
    notCompleted: GoalGroupCostWireSchema,
    /** What one completed goal cost, over those that made a model call and whose every call has a
     *  known cost (`goals` of them); `null` below `STATS_MINIMUM_SAMPLE`. */
    perCompletedGoal: z
      .object({ goals: count, medianUsd: usd.nullable(), p90Usd: usd.nullable() })
      .strict(),
    /** Completed or not, by cost, most first: with how many of the goals called the model. */
    models: z.array(GoalModelCostWireSchema.extend({ goals: count }).strict()),
  })
  .strict();
export type GoalOriginCostStatsWire = z.infer<typeof GoalOriginCostStatsWireSchema>;

/** `get_goal_cost_stats`. */
export const GoalCostStatsWireSchema = z
  .object({
    /** The period, as asked for: UTC days, `from` included and `before` not. */
    from: z.string().nullable(),
    before: z.string().nullable(),
    requested: GoalOriginCostStatsWireSchema,
    scheduled: GoalOriginCostStatsWireSchema,
  })
  .strict();
export type GoalCostStatsWire = z.infer<typeof GoalCostStatsWireSchema>;
