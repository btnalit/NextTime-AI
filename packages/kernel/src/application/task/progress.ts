import type { PoolClient } from 'pg';

/**
 * application/task/progress: whether a segment of a continuation chain made progress over the
 * segments before it (legacy 967 stage 3, wave W3-3b; docs/tool-result-and-budget-design-2026-11-
 * 27.md §4.6 「「没有进展」怎么判」). Read for a segment that continues another, once its own
 * handoff is judged near the line: the top-level path (`continuation.ts`) and a goal step's
 * attempts (application/goal/continuation.ts) judge it the same way.
 *
 * Only what the kernel recorded itself counts (N9): nothing the Worker's container sends — its
 * `unfinished` list, its tool-call record (legacy 155), the Facts it asserts in its report — can
 * show progress. Two records:
 *
 *  - The gate calls the segment made: the dispatch audit rows of `observe_operation` and
 *    `request_action` written under one of its sessions (`acting_session_id`, the Worker Handle's
 *    `sid`), refused calls left out (`outcome`). A call is its Gatekeeper, Operation and params as
 *    the row stores them — redacted, so two calls that differ only in a value the audit replaces
 *    are one; jsonb equality, so key order is no difference. The same call through either
 *    capability is one call.
 *  - The observed Facts it wrote: the `observed` links its gate observations created
 *    (`gatekeeper_observe` Activities naming one of its Tasks), by their identity (type, source,
 *    target). Observing again what a gate already reported touches the existing row and writes
 *    none, so a new row is an object that gate had not reported. Facts a Worker asserts itself
 *    (`report_task_result`, `meta.assert_fact`) come from the container and are left out; so are
 *    an execution's (`gatekeeper_apply`): the request it ran is a gate call already.
 *
 * A segment is its Task with every Task its Worker started (nested child Tasks), and the
 * comparison is against every earlier segment of the chain, not only the one before: a third
 * segment that repeats the first segment's calls made none of its own. A call or Fact counts as
 * new when no earlier segment made or wrote one of the same identity — so a segment that only
 * re-reads what the chain read before, or whose reads return nothing the chain had not seen, made
 * no progress. The Observation each gate call also leaves on the WorkerRun's own Source is capped
 * per run (200), and is not read here.
 *
 * Blind spot, by design: a Worker that works only in its container's shell, not through a gate,
 * never shows progress — its first continuation still happens (there is nothing before it to
 * compare), and its chain stops at the second. The strict side: one segment too few rather than a
 * spinning Worker running out the chain.
 */

/** What a segment did through gates, beside what its chain had done before it. */
export interface SegmentProgress {
  /** Distinct gate calls the segment made, and of them those no earlier segment made. */
  readonly gateCalls: number;
  readonly newGateCalls: number;
  /** Distinct observed Facts its gate observations wrote, and of them those no earlier segment
   *  wrote. */
  readonly facts: number;
  readonly newFacts: number;
}

/** Progress is a gate call or an observed Fact the chain had not made before. */
export function madeProgress(progress: SegmentProgress): boolean {
  return progress.newGateCalls > 0 || progress.newFacts > 0;
}

/**
 * The progress of Task `taskId`'s segment over the segments its chain had before it, or `null`
 * when it continues none (a first segment has nothing to compare). Reads the chain through
 * `tasks.continued_from`, each segment's WorkerRuns with their nested children's, their audit
 * rows and their gate observations' links — from the chain's first run on, so the time-ordered
 * indexes bound the scan.
 */
export async function judgeSegmentProgress(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<SegmentProgress | null> {
  const result = await client.query<{
    segments: number;
    gate_calls: number;
    new_gate_calls: number;
    facts: number;
    new_facts: number;
  }>(
    `with recursive chain (task_id, segment) as (
       select t.id, 0 from tasks t where t.workspace_id = $1 and t.id = $2
       union all
       select t.continued_from, chain.segment + 1
         from chain
         join tasks t on t.workspace_id = $1 and t.id = chain.task_id
        where t.continued_from is not null
     ),
     runs (id, task_id, session_id, started_at, segment) as (
       select w.id, w.task_id, w.session_id, w.started_at, chain.segment
         from chain
         join worker_runs w on w.workspace_id = $1 and w.task_id = chain.task_id
       union all
       select w.id, w.task_id, w.session_id, w.started_at, runs.segment
         from runs
         join worker_runs w on w.workspace_id = $1 and w.parent_worker_run_id = runs.id
     ),
     since as (select min(started_at) as at from runs),
     calls (segment, identity) as (
       select distinct runs.segment,
              jsonb_build_array(
                a.payload #> '{params,gatekeeperId}',
                a.payload #> '{params,operation}',
                coalesce(a.payload #> '{params,params}', '{}'::jsonb)
              )
         from audit_records a
         join runs on a.acting_session_id = runs.session_id
        where a.workspace_id = $1
          and a.created_at >= (select at from since)
          and a.action in ('observe_operation', 'request_action')
          and not (a.payload ? 'outcome')
     ),
     facts (segment, identity) as (
       select distinct runs.segment,
              jsonb_build_array(l.link_type, l.source_object_id, l.target_object_id)
         from activities act
         join runs on act.metadata ->> 'triggeredByTaskId' = runs.task_id::text
         join links l on l.workspace_id = act.workspace_id and l.activity_id = act.id
        where act.workspace_id = $1
          and act.kind = 'gatekeeper_observe'
          and act.created_at >= (select at from since)
          and l.recorded_at >= (select at from since)
     )
     select (select count(*) from chain)::int as segments,
            (select count(*) from calls where segment = 0)::int as gate_calls,
            (select count(*) from calls c
              where c.segment = 0
                and not exists (select 1 from calls e where e.segment > 0 and e.identity = c.identity)
            )::int as new_gate_calls,
            (select count(*) from facts where segment = 0)::int as facts,
            (select count(*) from facts f
              where f.segment = 0
                and not exists (select 1 from facts e where e.segment > 0 and e.identity = f.identity)
            )::int as new_facts`,
    [workspaceId, taskId],
  );
  const row = result.rows[0];
  if (!row || row.segments < 2) return null;
  return {
    gateCalls: row.gate_calls,
    newGateCalls: row.new_gate_calls,
    facts: row.facts,
    newFacts: row.new_facts,
  };
}
