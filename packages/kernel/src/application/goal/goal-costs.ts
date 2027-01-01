import {
  type GoalCostFiguresWire,
  type GoalCostWire,
  type GoalGroupCostWire,
  type GoalModelCostWire,
  type GoalOriginCostStatsWire,
  STATS_MINIMUM_SAMPLE,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  type GoalModelUsage,
  type GoalUsage,
  readGoalModelUsage,
} from '../../governance/llm-usage/index.js';
import { type StatsPeriod, inPeriodSql } from '../task/index.js';
import { type GoalViewer, getGoalRunVisibleTo } from './views.js';

/**
 * application/goal/goal-costs (RS4-3, docs/goal-stats-read-models-design-2027-01-01.md §3.5): what
 * goals spent on model calls, added up when read — `@nexttime/shared` `wire/goal-costs.ts` has every
 * rule.
 */

function added(rows: readonly GoalUsage[]): GoalUsage {
  const sum = (figure: (row: GoalUsage) => number) =>
    rows.reduce((total, row) => total + figure(row), 0);
  return {
    calls: sum((row) => row.calls),
    inputTokens: sum((row) => row.inputTokens),
    outputTokens: sum((row) => row.outputTokens),
    cacheReadTokens: sum((row) => row.cacheReadTokens),
    cacheWriteTokens: sum((row) => row.cacheWriteTokens),
    costMicroUsd: sum((row) => row.costMicroUsd),
    unknownCostCalls: sum((row) => row.unknownCostCalls),
  };
}

function figuresOf(rows: readonly GoalUsage[]): GoalCostFiguresWire {
  const { costMicroUsd, ...counts } = added(rows);
  return { ...counts, costUsd: costMicroUsd / 1_000_000 };
}

function groupedBy(
  rows: readonly GoalModelUsage[],
  key: (row: GoalModelUsage) => string,
): GoalModelUsage[][] {
  const groups = new Map<string, GoalModelUsage[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return [...groups.values()];
}

/** `rows` by model, the one that cost most first. `goals`: how many of them called it. */
function modelCosts(rows: readonly GoalModelUsage[]): (GoalModelCostWire & { goals: number })[] {
  return groupedBy(rows, (row) => JSON.stringify([row.provider, row.model]))
    .flatMap((group) => {
      const [first] = group;
      if (!first) return [];
      const { provider, model } = first;
      return [{ provider, model, goals: group.length, ...figuresOf(group) }];
    })
    .sort(
      (a, b) =>
        b.costUsd - a.costUsd ||
        b.calls - a.calls ||
        (JSON.stringify([a.provider, a.model]) < JSON.stringify([b.provider, b.model]) ? -1 : 1),
    );
}

/** The value at `share` of the sorted `values`, in between two where it falls there — as
 *  `percentile_cont`, which the decision times are read with. */
function percentile(values: readonly number[], share: number): number {
  const at = (values.length - 1) * share;
  const below = values[Math.floor(at)] ?? 0;
  const above = values[Math.ceil(at)] ?? below;
  return below + (above - below) * (at - Math.floor(at));
}

function groupCost(goals: number, rows: readonly GoalModelUsage[]): GoalGroupCostWire {
  return {
    goals,
    withCalls: new Set(rows.map((row) => row.goalRunId)).size,
    totals: figuresOf(rows),
  };
}

interface EndedGoal {
  readonly id: string;
  readonly completed: boolean;
  readonly scheduled: boolean;
}

/** The costs of `goals`, their calls among `usage`. */
function originCosts(
  goals: readonly EndedGoal[],
  usage: readonly GoalModelUsage[],
): GoalOriginCostStatsWire {
  const completed = new Set(goals.flatMap((goal) => (goal.completed ? [goal.id] : [])));
  const others = new Set(goals.flatMap((goal) => (goal.completed ? [] : [goal.id])));
  const ofCompleted = usage.filter((row) => completed.has(row.goalRunId));
  const ofOthers = usage.filter((row) => others.has(row.goalRunId));
  const known = groupedBy(ofCompleted, (row) => row.goalRunId)
    .map(added)
    .filter((goal) => goal.unknownCostCalls === 0)
    .map((goal) => goal.costMicroUsd)
    .sort((a, b) => a - b);
  const costAt = (share: number) =>
    known.length < STATS_MINIMUM_SAMPLE ? null : percentile(known, share) / 1_000_000;
  return {
    completed: groupCost(completed.size, ofCompleted),
    notCompleted: groupCost(others.size, ofOthers),
    perCompletedGoal: { goals: known.length, medianUsd: costAt(0.5), p90Usd: costAt(0.9) },
    models: modelCosts([...ofCompleted, ...ofOthers]),
  };
}

/** `get_goal_cost_stats`: over the goals `get_goal_stats` counts for the same period. */
export async function readGoalCostStats(
  client: PoolClient,
  workspaceId: string,
  period: StatsPeriod,
): Promise<{ requested: GoalOriginCostStatsWire; scheduled: GoalOriginCostStatsWire }> {
  const { rows: goals } = await client.query<EndedGoal>(
    `select g.id, g.status = 'completed' as completed, g.trigger_id is not null as scheduled
       from goal_runs g
      where g.workspace_id = $1 and g.confirmed_at is not null and g.ended_at is not null
        and ${inPeriodSql('g.ended_at', 2, 3)}`,
    [workspaceId, period.from ?? null, period.before ?? null],
  );
  const usage = await readGoalModelUsage(
    client,
    workspaceId,
    goals.map((goal) => goal.id),
  );
  return {
    requested: originCosts(
      goals.filter((goal) => !goal.scheduled),
      usage,
    ),
    scheduled: originCosts(
      goals.filter((goal) => goal.scheduled),
      usage,
    ),
  };
}

/** `get_goal_cost`. Throws `GoalRunNotFoundError` as `get_goal` does. */
export async function readGoalCost(
  client: PoolClient,
  workspaceId: string,
  viewer: GoalViewer,
  goalRunId: string,
): Promise<GoalCostWire> {
  const goal = await getGoalRunVisibleTo(client, workspaceId, viewer, goalRunId);
  const usage = await readGoalModelUsage(client, workspaceId, [goal.id]);
  return {
    goalRunId: goal.id,
    totals: figuresOf(usage),
    models: modelCosts(usage).map(({ goals: _goals, ...model }) => model),
  };
}
