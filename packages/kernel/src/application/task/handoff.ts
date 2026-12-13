import type { PoolClient } from 'pg';
import { withWorkspace } from '../../adapters/db/pool.js';
import type { PoolLike } from '../../adapters/db/pool.js';
import { type DomainEvent, enqueue } from '../../substrate/outbox/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';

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
 * it used ({@link judgeTaskHandoff}). This wave records the judgment only; nothing reads it to
 * start a next segment yet (W3-2, W3-3).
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

export type HandoffJudgmentReason = 'budget_share' | 'recent_calls' | 'not_near' | 'no_budget';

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
 *  as a handoff. */
export interface ContinuationOf {
  readonly taskId: string;
  readonly summary: string;
  readonly findings?: readonly string[];
  readonly unfinished: readonly string[];
}

export async function readContinuationOf(
  client: PoolClient,
  workspaceId: string,
  continuedFrom: string,
): Promise<ContinuationOf | null> {
  const result = await client.query<{ result: unknown }>(
    'select result from tasks where workspace_id = $1 and id = $2',
    [workspaceId, continuedFrom],
  );
  const stored = result.rows[0]?.result;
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
    taskId: continuedFrom,
    summary,
    ...(findingItems !== undefined ? { findings: findingItems } : {}),
    unfinished: unfinishedItems,
  };
}

type TaskHandoffReportedEvent = Extract<DomainEvent, { type: 'TaskHandoffReported' }>;

export interface TaskHandoffEventSource {
  subscribe(
    eventType: 'TaskHandoffReported',
    consumer: (event: TaskHandoffReportedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

/** Registers the `TaskHandoffReported` consumer: judges the Task's handoff in a transaction of its
 *  own. `tasks` and `task_handoff_judgments` are isolated by workspace only, so the Task's id
 *  stands in as the principal, as other kernel consumers do. Returns an unsubscribe. */
export function registerTaskHandoffConsumer(
  dispatcher: TaskHandoffEventSource,
  deps: { readonly pool: PoolLike },
): () => void {
  return dispatcher.subscribe('TaskHandoffReported', async (event) => {
    await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: event.taskId },
      (client) => judgeTaskHandoff(client, event.workspaceId, event.taskId),
    );
  });
}
