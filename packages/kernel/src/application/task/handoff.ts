import {
  type ActionRequestFailureKind,
  type ActionRequestReconciliation,
  type ActionRequestStatus,
  type ActionTarget,
  CHAIN_ACTION_REQUESTS_SHOWN,
  type HandoffJudgmentReason,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { enqueue } from '../../substrate/outbox/index.js';

/**
 * application/task/handoff: whether a Task that reported unfinished work stopped near its token
 * budget (legacy 967 stage 3, wave W3-1; docs/tool-result-and-budget-design-2026-11-27.md §4.6
 * 「到线由内核判」, migrations/task/0020_task_handoff_judgments.sql).
 *
 * The kernel judges this from its own counts, never from anything a Worker's container says: any
 * process in the container can call `report_task_result` with any field (N9). A report with
 * `unfinished` for a Task the platform would continue is recorded pending in the transaction that
 * accepts it ({@link recordTaskHandoff}); the judgment waits {@link HANDOFF_JUDGMENT_DELAY_MS} for
 * the usage of the run's last calls, then locks the Task row and is written once with the numbers
 * it used ({@link judgeTaskHandoff}). A goal step's attempt judged near is continued by the
 * advancer (application/goal/continuation.ts, W3-2), a top-level delegation by the same event's
 * consumer (continuation.ts, W3-3).
 *
 * Usage that arrives after the Task ended still adds to `tokens_counted`, so a later judgment only
 * sees less left: a judgment that errs, errs toward not near, the side whose cost is bounded (an
 * honest wrap-up is delivered as it is, with what is left listed).
 *
 * The budget judged against is the Task row's `token_budget` at the judgment: after what it lent
 * children still running (child-budget.ts), the line the usage hook stops it at. What such a child
 * was lent never comes back to a caller that has ended, so it was never this segment's to spend
 * (W3-1 review, kernel seat).
 */

/** How long after the report the judgment is made: longer than llm-proxy's 2-second usage batch
 *  plus one failed retry, so the usage of the last calls has landed. */
export const HANDOFF_JUDGMENT_DELAY_MS = 10_000;

/** Near the line when what is left is less than this share of the budget, in thousandths: the main
 *  condition, independent of how large each call is. */
export const NEAR_LINE_SHARE_PERMILLE = 300;

/** How many of the run's latest calls the second condition reads. The largest of them, not the
 *  last to arrive: the last usage record may be an earlier, smaller call. */
export const NEAR_LINE_RECENT_CALLS = 3;

/** Near the line when what is left is less than this many times the largest of the run's latest
 *  calls. The platform extension gives its notice once what is left is less than
 *  `BUDGET_HINT_CALLS` times its last call's charge, and on a normal wrap-up that call is among the
 *  three the kernel reads, so the notice's own multiple would do on numbers both sides agree on
 *  (handoff.test.ts). Twice it leaves room for a call the extension charged more than the kernel
 *  counts: pi's usage against llm-proxy's, an estimate for a compaction pi gave no usage for. */
export const NEAR_LINE_RECENT_MULTIPLE = 6;

/** The verdict's reason, one list for the kernel and the wire (`HANDOFF_JUDGMENT_REASON_VALUES`). */
export type { HandoffJudgmentReason };

export interface NearLineInput {
  readonly tokenBudget: number | null;
  readonly tokensCounted: number;
  /** The counted amounts of the run's latest calls, latest first; only the first
   *  {@link NEAR_LINE_RECENT_CALLS} are read. */
  readonly recentCounted: readonly number[];
}

export interface NearLineVerdict {
  readonly nearLine: boolean;
  readonly reason: HandoffJudgmentReason;
}

/** The judgment itself, on whole numbers and exact past 2^53. The same rule is checked again by
 *  the table's guard (0020), on the numbers the row records. */
export function judgeNearLine(input: NearLineInput): NearLineVerdict {
  if (input.tokenBudget === null) return { nearLine: false, reason: 'no_budget' };
  const budget = BigInt(input.tokenBudget);
  const left = budget - BigInt(input.tokensCounted);
  if (left * 1000n < budget * BigInt(NEAR_LINE_SHARE_PERMILLE)) {
    return { nearLine: true, reason: 'budget_share' };
  }
  let largest = 0n;
  for (const counted of input.recentCounted.slice(0, NEAR_LINE_RECENT_CALLS)) {
    const value = BigInt(counted);
    if (value > largest) largest = value;
  }
  if (left < BigInt(NEAR_LINE_RECENT_MULTIPLE) * largest) {
    return { nearLine: true, reason: 'recent_calls' };
  }
  return { nearLine: false, reason: 'not_near' };
}

export interface RecordTaskHandoffInput {
  readonly taskId: string;
  /** The run that reported. */
  readonly workerRunId: string;
  readonly unfinished: readonly string[] | undefined;
}

/**
 * In the transaction that accepted the report and completed the Task: when the report lists
 * unfinished items and the Task is one the platform would continue — a delegation the entry agent
 * or a person started, or a goal step's attempt, not a child a Worker started with `invoke_worker`
 * (its caller decides what to do with the rest, §4.6) and not a goal's planner, reviewer or an
 * evaluation (`purpose`) — records the handoff pending and enqueues its delayed judgment. Returns
 * whether it recorded one.
 */
export async function recordTaskHandoff(
  client: PoolClient,
  workspaceId: string,
  input: RecordTaskHandoffInput,
): Promise<boolean> {
  if (!input.unfinished || input.unfinished.length === 0) return false;
  const inserted = await client.query(
    `insert into task_handoff_judgments (workspace_id, task_id, worker_run_id)
     select t.workspace_id, t.id, w.id
       from tasks t
       join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.id
      where t.workspace_id = $1 and t.id = $2 and w.id = $3
        and t.purpose is null
        and w.parent_worker_run_id is null
     on conflict (workspace_id, task_id) do nothing`,
    [workspaceId, input.taskId, input.workerRunId],
  );
  if ((inserted.rowCount ?? 0) === 0) return false;
  await enqueue(
    client,
    { type: 'TaskHandoffReported', workspaceId, taskId: input.taskId },
    { delayMs: HANDOFF_JUDGMENT_DELAY_MS },
  );
  return true;
}

export interface TaskHandoffJudgment extends NearLineVerdict {
  readonly taskId: string;
  readonly workerRunId: string;
  readonly reportedAt: Date;
  readonly judgedAt: Date;
  readonly tokenBudget: number | null;
  readonly tokensCounted: number;
  readonly recentCounted: readonly number[];
  readonly shareThresholdPermille: number;
  readonly recentMultiple: number;
}

interface JudgmentRow {
  task_id: string;
  worker_run_id: string;
  reported_at: Date;
  judged_at: Date | null;
  token_budget: string | null;
  tokens_counted: string | null;
  recent_counted: string[] | null;
  share_threshold_permille: number | null;
  recent_multiple: number | null;
  near_line: boolean | null;
  reason: HandoffJudgmentReason | null;
}

const JUDGMENT_COLUMNS = `task_id, worker_run_id, reported_at, judged_at, token_budget,
  tokens_counted, recent_counted, share_threshold_permille, recent_multiple, near_line, reason`;

function toJudgment(row: JudgmentRow): TaskHandoffJudgment | null {
  if (
    row.judged_at === null ||
    row.tokens_counted === null ||
    row.recent_counted === null ||
    row.share_threshold_permille === null ||
    row.recent_multiple === null ||
    row.near_line === null ||
    row.reason === null
  ) {
    return null;
  }
  return {
    taskId: row.task_id,
    workerRunId: row.worker_run_id,
    reportedAt: row.reported_at,
    judgedAt: row.judged_at,
    tokenBudget: row.token_budget === null ? null : Number(row.token_budget),
    tokensCounted: Number(row.tokens_counted),
    recentCounted: row.recent_counted.map(Number),
    shareThresholdPermille: row.share_threshold_permille,
    recentMultiple: row.recent_multiple,
    nearLine: row.near_line,
    reason: row.reason,
  };
}

export type ReadTaskHandoffResult =
  | { readonly state: 'none' }
  | { readonly state: 'pending'; readonly reportedAt: Date }
  | { readonly state: 'judged'; readonly judgment: TaskHandoffJudgment };

/** Reads a Task's handoff: none, pending, or judged with the numbers its judgment used. Anything
 *  that needs the verdict reads it here and never works it out again. */
export async function readTaskHandoff(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<ReadTaskHandoffResult> {
  const result = await client.query<JudgmentRow>(
    `select ${JUDGMENT_COLUMNS} from task_handoff_judgments
      where workspace_id = $1 and task_id = $2`,
    [workspaceId, taskId],
  );
  const row = result.rows[0];
  if (!row) return { state: 'none' };
  const judgment = toJudgment(row);
  return judgment
    ? { state: 'judged', judgment }
    : { state: 'pending', reportedAt: row.reported_at };
}

/**
 * Judges a pending handoff, once. Locks the Task row first — the lock usage recording
 * (`recordWorkerRunUsage`) and child budget lending take — so the counts it reads are settled
 * against any usage record being written; then reads the reporting run's latest calls and writes
 * the numbers and the verdict into the pending row. A handoff already judged, or none, is left as
 * it is (the outbox delivers at least once). Returns the judgment, or null when there was nothing
 * to judge.
 */
export async function judgeTaskHandoff(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<TaskHandoffJudgment | null> {
  const task = await client.query<{ token_budget: string | null; tokens_counted: string }>(
    `select token_budget, tokens_counted from tasks
      where workspace_id = $1 and id = $2
      for no key update`,
    [workspaceId, taskId],
  );
  const taskRow = task.rows[0];
  if (!taskRow) return null;
  const pending = await client.query<{ worker_run_id: string }>(
    `select worker_run_id from task_handoff_judgments
      where workspace_id = $1 and task_id = $2 and judged_at is null
      for update`,
    [workspaceId, taskId],
  );
  const pendingRow = pending.rows[0];
  if (!pendingRow) return null;

  // The run's own session's latest calls, latest first. A call llm-proxy refused counts nothing
  // and is no call of the model's. The lower bound on `started_at` lets the per-workspace time
  // index narrow the read; an hour's margin covers any clock difference with llm-proxy.
  const recent = await client.query<{ counted_tokens: string }>(
    `select u.counted_tokens
       from worker_runs w
       join llm_usage u on u.workspace_id = w.workspace_id and u.session_id = w.session_id
      where w.workspace_id = $1 and w.id = $2
        and u.status <> 'refused'
        and u.started_at >= w.started_at - interval '1 hour'
      order by u.started_at desc, u.id desc
      limit $3`,
    [workspaceId, pendingRow.worker_run_id, NEAR_LINE_RECENT_CALLS],
  );
  const tokenBudget = taskRow.token_budget === null ? null : Number(taskRow.token_budget);
  const tokensCounted = Number(taskRow.tokens_counted);
  const recentCounted = recent.rows.map((row) => Number(row.counted_tokens));
  const verdict = judgeNearLine({ tokenBudget, tokensCounted, recentCounted });

  const judged = await client.query<JudgmentRow>(
    `update task_handoff_judgments
        set judged_at = now(),
            token_budget = $3,
            tokens_counted = $4,
            recent_counted = $5::bigint[],
            share_threshold_permille = $6,
            recent_multiple = $7,
            near_line = $8,
            reason = $9
      where workspace_id = $1 and task_id = $2 and judged_at is null
      returning ${JUDGMENT_COLUMNS}`,
    [
      workspaceId,
      taskId,
      taskRow.token_budget,
      taskRow.tokens_counted,
      recent.rows.map((row) => row.counted_tokens),
      NEAR_LINE_SHARE_PERMILLE,
      NEAR_LINE_RECENT_MULTIPLE,
      verdict.nearLine,
      verdict.reason,
    ],
  );
  const row = judged.rows[0];
  return row ? toJudgment(row) : null;
}

/** Legacy 967 stage 3 (W3-2): how many continuations led to `taskId` — the Tasks before it along
 *  `continued_from` (task/0021). 0 for a Task that continues nothing. The chain is acyclic: a Task
 *  only ever continues one that existed before it, and the column never changes. */
export async function countContinuationsBefore(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<number> {
  const result = await client.query<{ count: string }>(
    `with recursive chain (id, continued_from, depth) as (
       select id, continued_from, 0 from tasks where workspace_id = $1 and id = $2
       union all
       select t.id, t.continued_from, c.depth + 1
         from chain c
         join tasks t on t.workspace_id = $1 and t.id = c.continued_from
     )
     select coalesce(max(depth), 0) as count from chain`,
    [workspaceId, taskId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** Legacy 967 stage 3 (W3-2): what a continued Task handed off — its id and its stored result's
 *  `summary`, `findings` and `unfinished` (scrubbed at write) — for the Task that continues it
 *  (`get_task`'s `continuationOf`). `null` when there is no such Task or its result does not read
 *  as a handoff. W3-3d: and the result's `output`, when it gave one. */
export interface ContinuationOf {
  readonly taskId: string;
  readonly summary: string;
  readonly findings?: readonly string[];
  readonly unfinished: readonly string[];
  readonly output?: Readonly<Record<string, unknown>>;
}

/** {@link ContinuationOf} as `get_task` shows it (W3-3d): with the execute requests of the chain
 *  that led to it ({@link readChainActionRequests}). */
export interface ContinuationContext extends ContinuationOf {
  readonly actionRequests: readonly ChainActionRequest[];
  readonly moreActionRequests?: number;
}

/** Legacy 967 stage 3 (W3-3d, design §4.6 「执行类请求」): an execute request a segment of a
 *  continuation chain raised — its Task's Worker or a Worker of a Task it delegated to (`taskId`
 *  names the Task that raised it) — and where it stands. Its target as the request records it (the
 *  instance it acts on); never its params, which the person decides on in the approval card and
 *  the continuation does not need to tell one request from another. */
export interface ChainActionRequest {
  readonly id: string;
  readonly taskId: string;
  readonly gatekeeperId: string;
  readonly operation: string;
  readonly status: ActionRequestStatus;
  readonly failureKind: ActionRequestFailureKind | null;
  readonly target: { readonly objectType: string; readonly identity: (string | number)[] } | null;
  readonly reconciliation?: {
    readonly verdict: ActionRequestReconciliation;
    readonly reexecute: boolean;
  };
}

/** The handoff stored in a Task's result, or `null` when it does not read as one. */
function handoffIn(stored: unknown, taskId: string): ContinuationOf | null {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const { summary, findings, unfinished } = stored as Record<string, unknown>;
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) && value.every((item) => typeof item === 'string')
      ? (value as string[])
      : undefined;
  const unfinishedItems = strings(unfinished);
  if (typeof summary !== 'string' || unfinishedItems === undefined) return null;
  const findingItems = strings(findings);
  return {
    taskId,
    summary,
    ...(findingItems !== undefined ? { findings: findingItems } : {}),
    unfinished: unfinishedItems,
  };
}

async function readStoredResult(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<unknown> {
  const result = await client.query<{ result: unknown }>(
    'select result from tasks where workspace_id = $1 and id = $2',
    [workspaceId, taskId],
  );
  return result.rows[0]?.result;
}

export async function readContinuationOf(
  client: PoolClient,
  workspaceId: string,
  continuedFrom: string,
): Promise<ContinuationOf | null> {
  const stored = await readStoredResult(client, workspaceId, continuedFrom);
  const handoff = handoffIn(stored, continuedFrom);
  if (handoff === null) return null;
  // W3-3d: what the work so far gave, carried on — `report_task_result` accepts only a JSON object
  // here (`WorkerResultOutputSchema`).
  const output = (stored as Record<string, unknown>).output;
  return output !== null && typeof output === 'object' && !Array.isArray(output)
    ? { ...handoff, output: output as Record<string, unknown> }
    : handoff;
}

/**
 * Legacy 967 stage 3 (W3-3d): the WorkerRuns of a chain's segments, from a `chain (id)` of its
 * Tasks — each Task's runs and, along `worker_runs.parent_worker_run_id`, those of the Tasks they
 * delegated to, with the Task each run is of (`runs (id, task_id)`). A segment is its Task and the
 * Tasks its Workers started, as W3-3b's progress (`progress.ts`) counts it; a chain's Tasks are
 * top-level (`recordTaskHandoff` records a handoff only for a run with no parent), so no run is in
 * two segments.
 */
const SEGMENT_RUNS_SQL = `runs (id, task_id) as (
       select w.id, w.task_id
         from chain c
         join worker_runs w on w.workspace_id = $1 and w.task_id = c.id
       union all
       select w.id, w.task_id
         from runs
         join worker_runs w on w.workspace_id = $1 and w.parent_worker_run_id = runs.id
     )`;

/**
 * Legacy 967 stage 3 (W3-3d): the execute requests the chain ending at `continuedFrom` raised —
 * that Task and every one it continues, along `continued_from` (task/0021: one person's, acyclic,
 * never changed) — from the WorkerRuns of each segment ({@link SEGMENT_RUNS_SQL}: its Task's, and
 * those of the Tasks they delegated to, as W3-3b's progress counts a segment). The newest
 * {@link CHAIN_ACTION_REQUESTS_SHOWN}, oldest first, and how many older ones are left out.
 */
export async function readChainActionRequests(
  client: PoolClient,
  workspaceId: string,
  continuedFrom: string,
): Promise<{ readonly requests: readonly ChainActionRequest[]; readonly more: number }> {
  const result = await client.query<{
    id: string;
    task_id: string;
    gatekeeper_id: string;
    action_kind: string;
    status: ActionRequestStatus;
    failure_kind: ActionRequestFailureKind | null;
    target: ActionTarget | null;
    reconciliation: ActionRequestReconciliation | null;
    reexecute_decision_id: string | null;
    total: string;
  }>(
    `with recursive chain (id) as (
       select id from tasks where workspace_id = $1 and id = $2
       union all
       select t.continued_from
         from chain c
         join tasks t on t.workspace_id = $1 and t.id = c.id
        where t.continued_from is not null
     ),
     ${SEGMENT_RUNS_SQL}
     select r.id, runs.task_id, r.gatekeeper_id, r.action_kind, r.status, r.failure_kind, r.target,
            r.reconciliation, r.reexecute_decision_id, count(*) over () as total
       from runs
       join action_requests r on r.workspace_id = $1 and r.parent_worker_run_id = runs.id
      order by r.requested_at desc, r.id desc
      limit $3`,
    [workspaceId, continuedFrom, CHAIN_ACTION_REQUESTS_SHOWN],
  );
  const requests = result.rows
    .map(
      (row): ChainActionRequest => ({
        id: row.id,
        taskId: row.task_id,
        gatekeeperId: row.gatekeeper_id,
        operation: row.action_kind,
        status: row.status,
        failureKind: row.failure_kind,
        target: row.target
          ? { objectType: row.target.type, identity: [...row.target.identity] }
          : null,
        ...(row.reconciliation !== null
          ? {
              reconciliation: {
                verdict: row.reconciliation,
                reexecute: row.reexecute_decision_id !== null,
              },
            }
          : {}),
      }),
    )
    .reverse();
  const total = Number(result.rows[0]?.total ?? 0);
  return { requests, more: total - requests.length };
}

/**
 * Legacy 967 stage 3 (W3-3d): the WorkerRuns of the segments before the one WorkerRun
 * `workerRunId` is part of — that run's segment is the Task at the top of its delegation tree
 * (along `parent_worker_run_id`) and the Tasks it started; the segments before it are every Task
 * that Task continues, along `continued_from` (task/0021), each with the Tasks it started
 * ({@link SEGMENT_RUNS_SQL}). A request of that run is given back what they asked
 * (`governance/approval`'s `requestAction`, `continuation`); the same runs
 * {@link readChainActionRequests} lists. Empty when that segment continues nothing.
 */
export async function readEarlierSegmentWorkerRuns(
  client: PoolClient,
  workspaceId: string,
  workerRunId: string,
): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    `with recursive up (id, task_id, parent) as (
       select w.id, w.task_id, w.parent_worker_run_id from worker_runs w
        where w.workspace_id = $1 and w.id = $2
       union all
       select w.id, w.task_id, w.parent_worker_run_id
         from up
         join worker_runs w on w.workspace_id = $1 and w.id = up.parent
     ),
     chain (id) as (
       select t.continued_from
         from up
         join tasks t on t.workspace_id = $1 and t.id = up.task_id
        where up.parent is null and t.continued_from is not null
       union all
       select t.continued_from
         from chain c
         join tasks t on t.workspace_id = $1 and t.id = c.id
        where t.continued_from is not null
     ),
     ${SEGMENT_RUNS_SQL}
     select id from runs`,
    [workspaceId, workerRunId],
  );
  return result.rows.map((row) => row.id);
}

/** What `get_task` shows a continuation of the Task it continues (W3-2), with the chain's execute
 *  requests (W3-3d). `null` as {@link readContinuationOf}. */
export async function readContinuationContext(
  client: PoolClient,
  workspaceId: string,
  continuedFrom: string,
): Promise<ContinuationContext | null> {
  const handoff = await readContinuationOf(client, workspaceId, continuedFrom);
  if (handoff === null) return null;
  const { requests, more } = await readChainActionRequests(client, workspaceId, continuedFrom);
  return {
    ...handoff,
    actionRequests: requests,
    ...(more > 0 ? { moreActionRequests: more } : {}),
  };
}

/** Legacy 967 stage 3 (W3-3b): whether Task `taskId` handed off the same `unfinished` items as
 *  `continuedFrom`, the Task it continues — in any order, a list reordered is no new list. What the
 *  container reports only ever stops a chain early (N9): the same list twice is no new segment's
 *  worth, whatever the kernel's own records say. */
export async function handsOffSameUnfinished(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
  continuedFrom: string,
): Promise<boolean> {
  const own = await readContinuationOf(client, workspaceId, taskId);
  const before = await readContinuationOf(client, workspaceId, continuedFrom);
  if (own === null || before === null) return false;
  if (own.unfinished.length !== before.unfinished.length) return false;
  const left = [...own.unfinished].sort();
  const right = [...before.unfinished].sort();
  return left.every((item, index) => item === right[index]);
}
