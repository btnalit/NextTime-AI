import { z } from 'zod';
import {
  PlatformLlmUsageGroupBySchema,
  PrincipalKindSchema,
  WorkspaceLlmUsageGroupBySchema,
} from '../enums.js';

/**
 * wire/usage (CB8, C-029 and C-031; docs/console-backend-followup-design-2026-12-03.md §3.1): model
 * calls (`llm_usage`, one row per call llm-proxy metered) added up per UTC day — the day the daily
 * cost budget resets on. One shape for a workspace (`get_llm_usage_daily`) and for the platform
 * (`platform_llm_usage_daily`); only what a group can be differs.
 */

/** The longest window a daily usage read covers, in days (today and the days before it). */
export const LLM_USAGE_DAILY_MAX_DAYS = 90;
/** The window when the caller gives none. */
export const LLM_USAGE_DAILY_DEFAULT_DAYS = 30;
/** How many groups a daily usage read names; the rest are added up as one `others` group. */
export const LLM_USAGE_DAILY_MAX_GROUPS = 20;

const count = z.number().int().nonnegative();

/**
 * The figures of one day, one group, or one group over the window. `calls` leaves out refused
 * calls, which never reached a provider (a spent daily budget, a model the workspace does not
 * allow) and are counted in `refusedCalls` alone. `costUsd` adds up the calls that had a price —
 * 0 when there were none; `unpricedCalls` counts the calls whose model has no configured price, so
 * when it is above 0, `costUsd` is a lower bound. `memoryCalls` and `memoryCostUsd` (E4-1b) say how
 * much of `calls` and `costUsd` was the entry agents' background memory learning
 * (`llm_usage.purpose`), which belongs to no Turn; an unpriced call is missing from
 * `memoryCostUsd` as it is from `costUsd`.
 */
export const LlmUsageFiguresWireSchema = z
  .object({
    calls: count,
    refusedCalls: count,
    inputTokens: count,
    outputTokens: count,
    costUsd: z.number().nonnegative(),
    unpricedCalls: count,
    memoryCalls: count,
    memoryCostUsd: z.number().nonnegative(),
  })
  .strict();
export type LlmUsageFiguresWire = z.infer<typeof LlmUsageFiguresWireSchema>;

/** A UTC calendar day, `YYYY-MM-DD`. */
const utcDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * One UTC day: its totals, and — when the read was grouped — one entry per group that had a call
 * that day, `group` being its index in the read's `groups`. A day's group entries add up to the
 * day's totals (the `others` group takes whatever the named groups do not).
 */
export const LlmUsageDayWireSchema = LlmUsageFiguresWireSchema.extend({
  date: utcDate,
  groups: z.array(LlmUsageFiguresWireSchema.extend({ group: count }).strict()),
}).strict();
export type LlmUsageDayWire = z.infer<typeof LlmUsageDayWireSchema>;

/** Calls made for one person — their Handle's `on_behalf_of`, which the database keeps from
 *  changing once issued. `internal`: a service Principal the platform made for itself (an
 *  evaluation's runs are made for one), not a person or a service a workspace added. */
export const LlmUsageMemberGroupWireSchema = LlmUsageFiguresWireSchema.extend({
  kind: z.literal('member'),
  principalId: z.string(),
  principalKind: PrincipalKindSchema,
  name: z.string().nullable(),
  internal: z.boolean(),
}).strict();

/** Calls to one model of one provider. */
export const LlmUsageModelGroupWireSchema = LlmUsageFiguresWireSchema.extend({
  kind: z.literal('model'),
  provider: z.string(),
  model: z.string(),
}).strict();

/** C-006 TR4c: calls made for a goal a scheduled task's run started — any of its Tasks, the
 *  planner's and the reviewers' included — the Trigger named as it reads now. */
export const LlmUsageTriggerGroupWireSchema = LlmUsageFiguresWireSchema.extend({
  kind: z.literal('trigger'),
  triggerId: z.string(),
  name: z.string(),
}).strict();

/** C-006 TR4c: every call no scheduled task's run made — a conversation, a goal a person started,
 *  an evaluation. Named whatever its rank, never added into `others`, so the split always says
 *  what the scheduled tasks did not spend. */
export const LlmUsageNoTriggerGroupWireSchema = LlmUsageFiguresWireSchema.extend({
  kind: z.literal('no_trigger'),
}).strict();

/** Calls in one workspace (platform reads only). */
export const LlmUsageWorkspaceGroupWireSchema = LlmUsageFiguresWireSchema.extend({
  kind: z.literal('workspace'),
  workspaceId: z.string(),
  name: z.string(),
}).strict();

/** Every group past the first `LLM_USAGE_DAILY_MAX_GROUPS`, added up; `groupCount` says how
 *  many. */
export const LlmUsageOthersGroupWireSchema = LlmUsageFiguresWireSchema.extend({
  kind: z.literal('others'),
  groupCount: count,
}).strict();

const dailyBase = {
  /** The first and the last UTC day of the window (the last is today). */
  from: utcDate,
  to: utcDate,
  /** Every day of the window, oldest first, a day without calls included (all 0). */
  days: z.array(LlmUsageDayWireSchema),
  checkedAt: z.string(),
};

/**
 * `get_llm_usage_daily`: one workspace. `groups` is empty unless `groupBy` was given; then it is
 * every group over the window, by `costUsd` and then `calls`, most first — at most
 * `LLM_USAGE_DAILY_MAX_GROUPS` of them and an `others` group last. Split by `trigger`, the
 * `no_trigger` group is always one of them, in its place by cost.
 */
export const WorkspaceLlmUsageDailyWireSchema = z
  .object({
    ...dailyBase,
    groupBy: WorkspaceLlmUsageGroupBySchema.nullable(),
    groups: z.array(
      z.discriminatedUnion('kind', [
        LlmUsageMemberGroupWireSchema,
        LlmUsageModelGroupWireSchema,
        LlmUsageTriggerGroupWireSchema,
        LlmUsageNoTriggerGroupWireSchema,
        LlmUsageOthersGroupWireSchema,
      ]),
    ),
  })
  .strict();
export type WorkspaceLlmUsageDailyWire = z.infer<typeof WorkspaceLlmUsageDailyWireSchema>;

/** `platform_llm_usage_daily`: every workspace, the same way. */
export const PlatformLlmUsageDailyWireSchema = z
  .object({
    ...dailyBase,
    groupBy: PlatformLlmUsageGroupBySchema.nullable(),
    groups: z.array(
      z.discriminatedUnion('kind', [
        LlmUsageWorkspaceGroupWireSchema,
        LlmUsageModelGroupWireSchema,
        LlmUsageOthersGroupWireSchema,
      ]),
    ),
  })
  .strict();
export type PlatformLlmUsageDailyWire = z.infer<typeof PlatformLlmUsageDailyWireSchema>;
