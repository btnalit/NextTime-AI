import { type DecisionTimesWire, STATS_MINIMUM_SAMPLE } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type StatsPeriod, inPeriodSql } from '../task/index.js';

/**
 * application/goal/decision-times (RS4, docs/goal-stats-read-models-design-2027-01-01.md §3.2): how
 * people answered what the platform asked them — an action's approval, a goal's checkpoint — and how
 * long they took. Only a person's answers: a policy that allows an action answers nothing, and a
 * service's key may decide a low-risk one. Who answered is never read out.
 *
 * The times are not counts: with few answers they are some person's own, so below
 * `STATS_MINIMUM_SAMPLE` they are not given at all.
 */

interface TimesRow {
  readonly approved: number;
  readonly rejected: number;
  readonly expired: number;
  readonly seconds: readonly [number, number] | null;
}

/** The aggregate over `asked`, a subquery of `(answer, seconds)`: `answer` is `approved`,
 *  `rejected` or `expired`, `seconds` from asking to the answer (null on `expired`). */
function timesSql(asked: string): string {
  return `select count(*) filter (where answer = 'approved')::int as approved,
                 count(*) filter (where answer = 'rejected')::int as rejected,
                 count(*) filter (where answer = 'expired')::int as expired,
                 percentile_cont(array[0.5, 0.9]) within group (order by seconds)
                   filter (where answer <> 'expired') as seconds
            from (${asked}) asked`;
}

function timesWire(row: TimesRow | undefined): DecisionTimesWire {
  if (!row) throw new Error('decision times: an aggregate returned no row');
  const [median, p90] =
    row.seconds && row.approved + row.rejected >= STATS_MINIMUM_SAMPLE ? row.seconds : [null, null];
  return {
    approved: row.approved,
    rejected: row.rejected,
    expired: row.expired,
    medianSeconds: median,
    p90Seconds: p90,
  };
}

/** The actions that needed an approval, by when it was asked. An approved one is approved whatever
 *  became of it since. */
export async function readActionApprovalTimes(
  client: PoolClient,
  workspaceId: string,
  period: StatsPeriod,
): Promise<DecisionTimesWire> {
  const result = await client.query<TimesRow>(
    timesSql(
      `select case when d.id is null then 'expired'
                   when a.status = 'rejected' then 'rejected' else 'approved' end as answer,
              extract(epoch from d.decided_at - a.requested_at)::float8 as seconds
         from action_requests a
         left join decisions d on d.workspace_id = a.workspace_id and d.id = a.approval_decision_id
         left join principals p on p.workspace_id = d.workspace_id and p.id = d.decided_by
        where a.workspace_id = $1 and a.policy_decision = 'require_approval'
          and (p.kind = 'human' or (d.id is null and a.status = 'expired'))
          and ${inPeriodSql('a.requested_at', 2, 3)}`,
    ),
    [workspaceId, period.from ?? null, period.before ?? null],
  );
  return timesWire(result.rows[0]);
}

/** The checkpoints of goals, by when they were asked. Read from the audit records of the approval
 *  step's own moves and of the request: `step_approvals` shows a reader who is not the owner only
 *  some of its rows (goal/0028), and these counts are the workspace's whoever asks. */
export async function readCheckpointTimes(
  client: PoolClient,
  workspaceId: string,
  period: StatsPeriod,
): Promise<DecisionTimesWire> {
  const result = await client.query<TimesRow>(
    timesSql(
      `select answered.payload ->> 'stepApproval' as answer,
              extract(epoch from answered.created_at - asked.created_at)::float8 as seconds
         from step_runs s
         join audit_records answered
           on answered.workspace_id = s.workspace_id and answered.resource_id = s.id
          and answered.action in ('step_run.succeed', 'step_run.fail')
          and answered.payload ->> 'stepApproval' in ('approved', 'rejected', 'expired')
         join audit_records asked
           on asked.workspace_id = s.workspace_id
          and asked.resource_id = (answered.payload ->> 'stepApprovalId')::uuid
          and asked.action = 'step_approval.create'
        where s.workspace_id = $1 and s.kind = 'approval'
          and ${inPeriodSql('asked.created_at', 2, 3)}`,
    ),
    [workspaceId, period.from ?? null, period.before ?? null],
  );
  return timesWire(result.rows[0]);
}
