import {
  type HandoffJudgmentReason,
  TASK_CHAIN_SEGMENTS_READ,
  type TaskNotContinuedReason,
  type TaskStatus,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';

/**
 * application/task/chain: a chain as a reader sees it (legacy 967 stage 3, W3-4;
 * docs/tool-result-and-budget-design-2026-11-27.md §4.6 「能看见」: 控制台把一条链显示成一个任务的几段,
 * 每段的用量、计入量、为什么续或为什么停都能看到).
 *
 * A chain is a Task that handed off near its budget, the Task that continued it, and so on
 * (`tasks.continued_from`, task/0021: one successor at most, the same person throughout). It is read
 * the same from whichever segment, first to last, each segment with what it used, counted and was
 * given; the kernel's judgment of its handoff (task/0020, read as written, never worked out again);
 * and what came after it — the segment that continues it, or the platform's decision not to
 * (`task.not_continued`, the audit `application/task/continuation.ts` writes once per Task, which
 * is also what that consumer reads to know it has decided). A goal step's attempts chain the same
 * way; whether one is continued is its goal's decision, read on the goal, so after one that is not
 * continued nothing is said here.
 *
 * Nothing here decides anything: it reads the records the decisions left.
 */

export type ChainSegmentHandoff =
  | { readonly state: 'pending' }
  | {
      readonly state: 'judged';
      readonly nearLine: boolean;
      readonly reason: HandoffJudgmentReason;
    };

export type ChainSegmentNext =
  | { readonly kind: 'continued'; readonly taskId: string }
  | {
      readonly kind: 'not_continued';
      readonly reason: TaskNotContinuedReason;
      /** For `continuations`: the limit it ran into, as audited — 0 is continuations turned off. */
      readonly maxContinuations?: number;
    };

export interface ChainSegment {
  readonly taskId: string;
  readonly status: TaskStatus;
  readonly tokenBudget: number | null;
  readonly tokensUsed: number;
  readonly tokensCounted: number;
  readonly createdAt: Date;
  /** Absent while it has reported no unfinished items. */
  readonly handoff?: ChainSegmentHandoff;
  /** Absent while nothing is decided after it. */
  readonly next?: ChainSegmentNext;
}

interface SegmentRow {
  id: string;
  status: TaskStatus;
  token_budget: string | null;
  tokens_used: string;
  tokens_counted: string;
  created_at: Date;
  reported: boolean;
  near_line: boolean | null;
  judgment_reason: HandoffJudgmentReason | null;
  continued_by: string | null;
  not_continued: TaskNotContinuedReason | null;
  max_continuations: number | null;
}

/**
 * Reads the chain `taskId` belongs to, first segment to last — at most
 * {@link TASK_CHAIN_SEGMENTS_READ} on either side of it, more than `task.max_continuations` allows.
 * `null` when the Task is no chain to speak of: it continues none, nothing continues it, and it
 * reported no handoff. A Task that reported one and was not continued is a chain of one, so a
 * reader learns why.
 */
export async function readTaskChain(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<{ readonly segments: readonly ChainSegment[] } | null> {
  const result = await client.query<SegmentRow>(
    `with recursive
       earlier(id, depth) as (
         select t.continued_from, 1 from tasks t
          where t.workspace_id = $1 and t.id = $2 and t.continued_from is not null
         union all
         select t.continued_from, e.depth + 1 from tasks t join earlier e on t.id = e.id
          where t.workspace_id = $1 and t.continued_from is not null and e.depth < $3
       ),
       later(id, depth) as (
         select t.id, 1 from tasks t where t.workspace_id = $1 and t.continued_from = $2
         union all
         select t.id, l.depth + 1 from tasks t join later l on t.continued_from = l.id
          where t.workspace_id = $1 and l.depth < $3
       ),
       chain(id, position) as (
         select id, -depth from earlier
         union all select $2::uuid, 0
         union all select id, depth from later
       )
     select t.id, t.status, t.token_budget, t.tokens_used, t.tokens_counted, t.created_at,
            j.task_id is not null as reported, j.near_line, j.reason as judgment_reason,
            s.id as continued_by,
            n.reason as not_continued, n.max_continuations
       from chain c
       join tasks t on t.workspace_id = $1 and t.id = c.id
       left join task_handoff_judgments j on j.workspace_id = $1 and j.task_id = t.id
       left join tasks s on s.workspace_id = $1 and s.continued_from = t.id
       left join lateral (
         select a.payload->>'reason' as reason,
                case when jsonb_typeof(a.payload->'maxContinuations') = 'number'
                     then (a.payload->>'maxContinuations')::int end as max_continuations
           from audit_records a
          where a.workspace_id = $1 and a.resource_id = t.id
            and a.action = 'task.not_continued' and a.resource_type = 'task'
          order by a.created_at limit 1
       ) n on true
      order by c.position`,
    [workspaceId, taskId, TASK_CHAIN_SEGMENTS_READ],
  );
  const rows = result.rows;
  if (rows.length === 0) return null;
  if (rows.length === 1 && !rows[0]?.reported) return null;
  return { segments: rows.map(toSegment) };
}

function toSegment(row: SegmentRow): ChainSegment {
  const handoff: ChainSegmentHandoff | undefined = !row.reported
    ? undefined
    : row.near_line === null || row.judgment_reason === null
      ? { state: 'pending' }
      : { state: 'judged', nearLine: row.near_line, reason: row.judgment_reason };
  const next: ChainSegmentNext | undefined =
    row.continued_by !== null
      ? { kind: 'continued', taskId: row.continued_by }
      : row.not_continued !== null
        ? {
            kind: 'not_continued',
            reason: row.not_continued,
            ...(row.not_continued === 'continuations' && row.max_continuations !== null
              ? { maxContinuations: row.max_continuations }
              : {}),
          }
        : undefined;
  return {
    taskId: row.id,
    status: row.status,
    tokenBudget: row.token_budget === null ? null : Number(row.token_budget),
    tokensUsed: Number(row.tokens_used),
    tokensCounted: Number(row.tokens_counted),
    createdAt: row.created_at,
    ...(handoff ? { handoff } : {}),
    ...(next ? { next } : {}),
  };
}

/** For a page of Tasks, the Task that continues each one that is continued (task/0021: one at
 *  most) — `list_tasks` names it on the row, so a reader shows a chain as one piece of work. */
export async function readContinuedByOfTasks(
  client: PoolClient,
  workspaceId: string,
  taskIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (taskIds.length === 0) return new Map();
  const result = await client.query<{ continued_from: string; id: string }>(
    `select continued_from, id from tasks
      where workspace_id = $1 and continued_from = any($2::uuid[])`,
    [workspaceId, taskIds],
  );
  return new Map(result.rows.map((row) => [row.continued_from, row.id]));
}
