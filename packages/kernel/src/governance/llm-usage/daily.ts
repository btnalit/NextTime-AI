import {
  LLM_USAGE_DAILY_MAX_GROUPS,
  type LlmUsageFiguresWire,
  type LlmUsagePurpose,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { REFUSED_USAGE_STATUS } from './service.js';

/**
 * governance/llm-usage/daily (CB8, C-029 and C-031; docs/console-backend-followup-design-2026-12-03.md
 * §3.1): model calls added up per UTC day, for one workspace — the one read model both
 * `get_llm_usage_daily` (a workspace) and `platform_llm_usage_daily` (every workspace, one after
 * another under each one's RLS context) are built from.
 *
 * Counted straight from `llm_usage` (indexed on `(workspace_id, started_at)`, kept with no
 * retention): there is no rollup table to keep in step. The day is the UTC day — the same
 * boundary `sumTodayCostUsd` (the daily cost budget) uses, so today's cost here is the budget's.
 *
 * Costs are added up in millionths of a dollar (`llm_usage.cost_usd` is `numeric(18, 6)`), as
 * integers, so a day's groups add up to the day exactly; `toFigures` turns them into dollars.
 */

const MEMORY_PURPOSE = 'memory' satisfies LlmUsagePurpose;

/** What one read splits a workspace's days by: the person each call was made for (its Handle's
 *  `on_behalf_of`, which governance 0001 keeps from changing), provider and model, the scheduled
 *  task whose run started the goal the call worked for (C-006 TR4c), or nothing. */
export type DailyUsageSplit = 'member' | 'model' | 'trigger' | null;

/** One day's figures, costs in millionths of a dollar. */
export interface DailyUsageCounts {
  readonly calls: number;
  readonly refusedCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicroUsd: number;
  readonly unpricedCalls: number;
  /** E4-1b: how much of `calls` and `costMicroUsd` was the entry agents' background memory
   *  learning (`llm_usage.purpose`). */
  readonly memoryCalls: number;
  readonly memoryCostMicroUsd: number;
}

/** One `(day, group)` cell as `readDailyUsageRows` reads it. The identity columns are those of
 *  the split it was read with (`null` otherwise); split by `trigger`, `triggerId` is `null` for the
 *  calls no scheduled task's run made. */
export interface DailyUsageRow extends DailyUsageCounts {
  readonly day: string;
  readonly principalId: string | null;
  readonly principalKind: string | null;
  readonly principalName: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly triggerId: string | null;
}

interface DailyUsageSqlRow {
  day: string;
  principal_id: string | null;
  principal_kind: string | null;
  principal_name: string | null;
  provider: string | null;
  model: string | null;
  trigger_id: string | null;
  calls: string;
  refused_calls: string;
  input_tokens: string;
  output_tokens: string;
  cost_micro_usd: string;
  unpriced_calls: string;
  memory_calls: string;
  memory_cost_micro_usd: string;
}

/** The window's first and last UTC day for `days` days ending today, by the database's clock
 *  (the one `llm_usage.started_at` and the budget read are compared with). */
export async function readDailyUsageWindow(
  client: PoolClient,
  days: number,
): Promise<{ from: string; to: string }> {
  const result = await client.query<{ from_day: string; to_day: string }>(
    `select to_char((now() at time zone 'utc')::date - ($1::int - 1), 'YYYY-MM-DD') as from_day,
            to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD') as to_day`,
    [days],
  );
  const row = result.rows[0];
  if (!row) throw new Error('readDailyUsageWindow: the window query returned no row');
  return { from: row.from_day, to: row.to_day };
}

const SPLIT_COLUMNS: Record<
  'member' | 'model' | 'trigger' | 'none',
  { select: string; joins: string; group: string }
> = {
  member: {
    select: `h.on_behalf_of::text as principal_id, p.kind as principal_kind,
             p.display_name as principal_name, null::text as provider, null::text as model,
             null::text as trigger_id`,
    // Every `llm_usage` row names a Handle (a foreign key), so the join loses none; the Handle
    // names its Principal (another).
    joins: `join capability_handles h on h.workspace_id = u.workspace_id and h.jti = u.jti
            join principals p on p.workspace_id = h.workspace_id and p.id = h.on_behalf_of`,
    group: ', h.on_behalf_of, p.kind, p.display_name',
  },
  model: {
    select: `null::text as principal_id, null::text as principal_kind, null::text as principal_name,
             u.provider, u.model, null::text as trigger_id`,
    joins: '',
    group: ', u.provider, u.model',
  },
  // C-006 TR4c: a call is a scheduled task's when the session it was metered under is a WorkerRun's
  // (the Handle a Worker holds is issued for its run's session) whose Task works for a goal that
  // Trigger's run started — any Task of the goal: its step attempts, the child Tasks they invoked,
  // the planner's and the reviewers' (all carry `goal_run_id`, task/0007). The WorkerRun is found
  // as `recordWorkerRunUsage` finds it for the Task's token count, by session; `limit 1` keeps one
  // call one row even if two runs ever shared a session. Every other call — a conversation, a goal
  // a person started, a Worker outside any goal — has no Trigger.
  trigger: {
    select: `null::text as principal_id, null::text as principal_kind, null::text as principal_name,
             null::text as provider, null::text as model, src.trigger_id::text as trigger_id`,
    joins: `left join lateral (
              select g.trigger_id
                from worker_runs w
                join tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id
                join goal_runs g on g.workspace_id = t.workspace_id and g.id = t.goal_run_id
               where w.workspace_id = u.workspace_id and w.session_id = u.session_id
               limit 1
            ) src on true`,
    group: ', src.trigger_id',
  },
  none: {
    select: `null::text as principal_id, null::text as principal_kind, null::text as principal_name,
             null::text as provider, null::text as model, null::text as trigger_id`,
    joins: '',
    group: '',
  },
};

/**
 * One workspace's calls from `from` to `to` (UTC days, both included), one row per day and group
 * that has any. The caller runs inside the workspace's RLS context (`llm_usage` is workspace-only
 * under it). A call stamped outside the window — before it, or after today by a clock ahead of
 * the database's — is not read (`sumTodayCostUsd` has no upper end and would count the latter
 * today: the two agree whenever no call is stamped in the future).
 */
export async function readDailyUsageRows(
  client: PoolClient,
  workspaceId: string,
  window: { readonly from: string; readonly to: string },
  split: DailyUsageSplit,
): Promise<DailyUsageRow[]> {
  const columns = SPLIT_COLUMNS[split ?? 'none'];
  const result = await client.query<DailyUsageSqlRow>(
    `select to_char((u.started_at at time zone 'utc')::date, 'YYYY-MM-DD') as day,
            ${columns.select},
            count(*) filter (where u.status <> $4)::text as calls,
            count(*) filter (where u.status = $4)::text as refused_calls,
            coalesce(sum(u.input_tokens), 0)::text as input_tokens,
            coalesce(sum(u.output_tokens), 0)::text as output_tokens,
            coalesce(sum(round(u.cost_usd * 1000000)), 0)::bigint::text as cost_micro_usd,
            count(*) filter (where u.status <> $4 and u.cost_usd is null)::text as unpriced_calls,
            count(*) filter (where u.status <> $4 and u.purpose = $5)::text as memory_calls,
            coalesce(sum(round(u.cost_usd * 1000000)) filter (where u.purpose = $5), 0)::bigint::text
              as memory_cost_micro_usd
       from llm_usage u
       ${columns.joins}
      where u.workspace_id = $1
        and u.started_at >= ($2::date)::timestamp at time zone 'utc'
        and u.started_at < ($3::date + 1)::timestamp at time zone 'utc'
      group by 1${columns.group}`,
    [workspaceId, window.from, window.to, REFUSED_USAGE_STATUS, MEMORY_PURPOSE],
  );
  return result.rows.map((row) => ({
    day: row.day,
    principalId: row.principal_id,
    principalKind: row.principal_kind,
    principalName: row.principal_name,
    provider: row.provider,
    model: row.model,
    triggerId: row.trigger_id,
    calls: Number(row.calls),
    refusedCalls: Number(row.refused_calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    costMicroUsd: Number(row.cost_micro_usd),
    unpricedCalls: Number(row.unpriced_calls),
    memoryCalls: Number(row.memory_calls),
    memoryCostMicroUsd: Number(row.memory_cost_micro_usd),
  }));
}

// -------------------------------------------------------------------------------------------
// Assembling the read
// -------------------------------------------------------------------------------------------

/** One cell to assemble: its day, the key of its group (`null` when the read is not split) and
 *  what that group is, as the wire names it (without figures). */
export interface DailyUsageCell<G> {
  readonly day: string;
  readonly key: string | null;
  readonly group: G | null;
  readonly counts: DailyUsageCounts;
}

const ZERO: DailyUsageCounts = {
  calls: 0,
  refusedCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  costMicroUsd: 0,
  unpricedCalls: 0,
  memoryCalls: 0,
  memoryCostMicroUsd: 0,
};

function add(a: DailyUsageCounts, b: DailyUsageCounts): DailyUsageCounts {
  return {
    calls: a.calls + b.calls,
    refusedCalls: a.refusedCalls + b.refusedCalls,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costMicroUsd: a.costMicroUsd + b.costMicroUsd,
    unpricedCalls: a.unpricedCalls + b.unpricedCalls,
    memoryCalls: a.memoryCalls + b.memoryCalls,
    memoryCostMicroUsd: a.memoryCostMicroUsd + b.memoryCostMicroUsd,
  };
}

export function toFigures(counts: DailyUsageCounts): LlmUsageFiguresWire {
  return {
    calls: counts.calls,
    refusedCalls: counts.refusedCalls,
    inputTokens: counts.inputTokens,
    outputTokens: counts.outputTokens,
    costUsd: counts.costMicroUsd / 1_000_000,
    unpricedCalls: counts.unpricedCalls,
    memoryCalls: counts.memoryCalls,
    memoryCostUsd: counts.memoryCostMicroUsd / 1_000_000,
  };
}

/** Every UTC day from `from` to `to`, both included, oldest first. */
export function daysOf(from: string, to: string): string[] {
  const days: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let at = Date.parse(`${from}T00:00:00Z`); at <= end; at += 86_400_000) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

export interface AssembledDailyUsage<G> {
  readonly days: {
    readonly date: string;
    readonly totals: DailyUsageCounts;
    readonly groups: readonly { readonly group: number; readonly counts: DailyUsageCounts }[];
  }[];
  /** The named groups with their window totals, then — when more than
   *  `LLM_USAGE_DAILY_MAX_GROUPS` had calls — the rest added up (`others`). */
  readonly groups: readonly (
    | { readonly kind: 'named'; readonly group: G; readonly totals: DailyUsageCounts }
    | { readonly kind: 'others'; readonly groupCount: number; readonly totals: DailyUsageCounts }
  )[];
}

/**
 * Lays `cells` out as the wire does: every day of the window (a day with no cell is all 0), and
 * when the cells carry groups, the groups that cost most over the window — then made the most
 * calls, then by key, so the order never depends on how the rows came back — at most
 * `maxGroups`, the rest added up as one. A day's group entries add up to the day's totals.
 *
 * `alwaysNamed` (C-006 TR4c: the calls no scheduled task made) is a key never added up into the
 * rest: when it has calls it takes one of the `maxGroups` slots whatever its rank, and sits in its
 * place by rank among the named.
 */
export function assembleDailyUsage<G>(
  window: { readonly from: string; readonly to: string },
  cells: readonly DailyUsageCell<G>[],
  maxGroups: number = LLM_USAGE_DAILY_MAX_GROUPS,
  alwaysNamed?: string,
): AssembledDailyUsage<G> {
  const windowTotals = new Map<string, { group: G; totals: DailyUsageCounts }>();
  for (const cell of cells) {
    if (cell.key === null || cell.group === null) continue;
    const seen = windowTotals.get(cell.key);
    windowTotals.set(cell.key, {
      group: seen?.group ?? cell.group,
      totals: add(seen?.totals ?? ZERO, cell.counts),
    });
  }
  const ranked = [...windowTotals.entries()].sort(
    ([keyA, a], [keyB, b]) =>
      b.totals.costMicroUsd - a.totals.costMicroUsd ||
      b.totals.calls - a.totals.calls ||
      (keyA < keyB ? -1 : keyA > keyB ? 1 : 0),
  );
  const kept = alwaysNamed !== undefined && windowTotals.has(alwaysNamed) ? alwaysNamed : undefined;
  const room = kept === undefined ? maxGroups : maxGroups - 1;
  const named: typeof ranked = [];
  const rest: typeof ranked = [];
  let taken = 0;
  for (const entry of ranked) {
    if (entry[0] === kept) named.push(entry);
    else if (taken < room) {
      named.push(entry);
      taken += 1;
    } else rest.push(entry);
  }
  const indexOf = new Map<string, number>(named.map(([key], index) => [key, index]));
  const othersIndex = rest.length > 0 ? named.length : undefined;

  const byDay = new Map<
    string,
    { totals: DailyUsageCounts; groups: Map<number, DailyUsageCounts> }
  >();
  for (const cell of cells) {
    const day = byDay.get(cell.day) ?? { totals: ZERO, groups: new Map() };
    day.totals = add(day.totals, cell.counts);
    if (cell.key !== null) {
      const index = indexOf.get(cell.key) ?? othersIndex;
      if (index !== undefined)
        day.groups.set(index, add(day.groups.get(index) ?? ZERO, cell.counts));
    }
    byDay.set(cell.day, day);
  }

  return {
    days: daysOf(window.from, window.to).map((date) => {
      const day = byDay.get(date);
      return {
        date,
        totals: day?.totals ?? ZERO,
        groups: day
          ? [...day.groups.entries()]
              .sort(([a], [b]) => a - b)
              .map(([group, counts]) => ({ group, counts }))
          : [],
      };
    }),
    groups: [
      ...named.map(([, entry]) => ({
        kind: 'named' as const,
        group: entry.group,
        totals: entry.totals,
      })),
      ...(rest.length > 0
        ? [
            {
              kind: 'others' as const,
              groupCount: rest.length,
              totals: rest.reduce((sum, [, entry]) => add(sum, entry.totals), ZERO),
            },
          ]
        : []),
    ],
  };
}
