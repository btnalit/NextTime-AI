import type { PoolClient } from 'pg';
import { REFUSED_USAGE_STATUS } from './service.js';

/** What was used: calls, tokens of each of the four kinds, and money — whole micro-USD, so that a
 *  sum of them is exact. */
export interface GoalUsage {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costMicroUsd: number;
  /** The calls whose cost is not known, which `costMicroUsd` leaves out. */
  readonly unknownCostCalls: number;
}

/** The calls made for one goal to one model of one provider. */
export interface GoalModelUsage extends GoalUsage {
  readonly goalRunId: string;
  readonly provider: string;
  readonly model: string;
}

/**
 * governance/llm-usage/goals (RS4-3, docs/goal-stats-read-models-design-2027-01-01.md §3.5): the model
 * calls made for `goalRunIds`, by goal and model; a goal without one is left out. A call is a goal's
 * by the rule `daily.ts` splits the days by scheduled task with, read from the other end: it was
 * metered under the session of a WorkerRun of any of the goal's Tasks.
 *
 * A refused call reached no model and is not read. A call without a cost is one whose cost is not
 * known (its model has no price, its answer gave no usage), but for one the provider failed without
 * a token recorded: every rate limit met on the way leaves such a row, and it cost nothing. An answer
 * that broke off before a provider that gives its usage last had given it leaves the same row, and is
 * taken for nothing too.
 *
 * Only what was metered since the first of the goals was proposed is read — five minutes less, for
 * that is llm-proxy's clock. The time is a parameter, not a subquery: only so is the index on
 * `started_at` used.
 */
export async function readGoalModelUsage(
  client: PoolClient,
  workspaceId: string,
  goalRunIds: readonly string[],
): Promise<GoalModelUsage[]> {
  if (goalRunIds.length === 0) return [];
  const since = await client.query<{ since: Date | null }>(
    `select min(created_at) - interval '5 minutes' as since from goal_runs
      where workspace_id = $1 and id = any($2::uuid[])`,
    [workspaceId, goalRunIds],
  );
  const { rows } = await client.query<Record<string, string>>(
    `select s.goal_run_id, u.provider, u.model,
            count(*)::text as calls,
            sum(u.input_tokens)::text as input_tokens,
            sum(u.output_tokens)::text as output_tokens,
            sum(coalesce(u.cache_read_tokens, 0))::text as cache_read_tokens,
            sum(coalesce(u.cache_write_tokens, 0))::text as cache_write_tokens,
            coalesce(sum(round(u.cost_usd * 1000000)), 0)::bigint::text as cost_micro_usd,
            count(*) filter (
              where u.cost_usd is null
                and not (u.status = 'error' and u.input_tokens + u.output_tokens
                         + coalesce(u.cache_read_tokens, 0) + coalesce(u.cache_write_tokens, 0) = 0)
            )::text as unknown_cost_calls
       from (select distinct on (w.session_id) w.session_id, t.goal_run_id::text as goal_run_id
               from tasks t
               join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.id
              where t.workspace_id = $1 and t.goal_run_id = any($2::uuid[])
              order by w.session_id, t.goal_run_id) s
       join llm_usage u on u.workspace_id = $1 and u.session_id = s.session_id
      where u.status <> $3
        and u.started_at >= $4
      group by s.goal_run_id, u.provider, u.model`,
    [workspaceId, goalRunIds, REFUSED_USAGE_STATUS, since.rows[0]?.since ?? null],
  );
  return rows.map((row) => ({
    goalRunId: row.goal_run_id ?? '',
    provider: row.provider ?? '',
    model: row.model ?? '',
    calls: Number(row.calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cacheReadTokens: Number(row.cache_read_tokens),
    cacheWriteTokens: Number(row.cache_write_tokens),
    costMicroUsd: Number(row.cost_micro_usd),
    unknownCostCalls: Number(row.unknown_cost_calls),
  }));
}
