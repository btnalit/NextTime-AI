import type { DelegationStatsWire } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type StatsPeriod, inPeriodSql } from './stats-period.js';

/**
 * application/task/delegation-stats (AN5, docs/goal-stats-read-models-design-2027-01-01.md §3.4): what
 * entry agents handed straight to a Worker, beside what went through a goal — the reading the rule
 * 「多步必须走目标」 (a prompt's, not the system's) is to be judged by.
 *
 * A direct delegation is a Task of ordinary work, of no goal, that an entry agent's Turn started:
 * not one a Worker started (its first run has a parent run), not one that continues another
 * (`continued_from`), not the admin agent's. The same work started outside a Turn — a person's own
 * client (`origin_*`), the console — is counted beside it. Whether it acted is asked of everything that came of it: the Tasks its Workers started and the ones that
 * continued it, however far down.
 *
 * Two or more in one Turn is work of several steps that went around a goal. Which conversation a
 * Turn is of is not asked: a private one's Turns show to its owner only (`activities_visibility`),
 * so a count by conversation would depend on who reads it.
 */

/** Every Task an action was asked for under, once: its own Workers', or those of a Task that came of
 *  it. Joined to, not looked up row by row: the planner does not hash a recursive query's rows. */
const ACTING_TASKS_CTE = `with recursive acting(task_id) as (
   select r.task_id
     from action_requests a
     join worker_runs r on r.workspace_id = a.workspace_id and r.id = a.parent_worker_run_id
    where a.workspace_id = $1
   union
   select origin.task_id
     from acting
     join lateral (
       select parent.task_id
         from worker_runs run
         join worker_runs parent
           on parent.workspace_id = run.workspace_id and parent.id = run.parent_worker_run_id
        where run.workspace_id = $1 and run.task_id = acting.task_id
       union all
       select t.continued_from from tasks t
        where t.workspace_id = $1 and t.id = acting.task_id and t.continued_from is not null
     ) origin on true
 )`;

export async function readDelegationStats(
  client: PoolClient,
  workspaceId: string,
  period: StatsPeriod,
): Promise<DelegationStatsWire> {
  const params = [workspaceId, period.from ?? null, period.before ?? null];
  const direct = await client.query<Omit<DelegationStatsWire, 'goalSteps' | 'goalStepsActing'>>(
    `${ACTING_TASKS_CTE}
     select (coalesce(sum(tasks) filter (where turn_id is not null), 0))::int as direct,
            (coalesce(sum(acting) filter (where turn_id is not null), 0))::int as "directActing",
            (coalesce(sum(tasks) filter (where turn_id is null), 0))::int as "withoutTurn",
            (count(*) filter (where turn_id is not null))::int as turns,
            (count(*) filter (where turn_id is not null and tasks > 1))::int as "turnsWithSeveral"
       from (
         select ours.turn_id, count(*) as tasks, count(acting.task_id) as acting
           from tasks t
           left join acting on acting.task_id = t.id
          cross join lateral (
            select case when t.origin_session_id is null and t.origin_api_key_id is null
                        then t.created_by_activity_id end as turn_id
          ) ours
          where t.workspace_id = $1 and t.goal_run_id is null and t.purpose is null
            and t.continued_from is null and t.admin_agent_session_id is null
            and not exists (select 1 from worker_runs r
                             where r.workspace_id = t.workspace_id and r.task_id = t.id
                               and r.parent_worker_run_id is not null)
            and ${inPeriodSql('t.created_at', 2, 3)}
          group by ours.turn_id
       ) of_turn`,
    params,
  );
  const steps = await client.query<Pick<DelegationStatsWire, 'goalSteps' | 'goalStepsActing'>>(
    `${ACTING_TASKS_CTE}
     select count(*)::int as "goalSteps",
            (count(*) filter (where step.acting))::int as "goalStepsActing"
       from (
         select count(acting.task_id) > 0 as acting
           from tasks t
           left join acting on acting.task_id = t.id
           join goal_runs g on g.workspace_id = t.workspace_id and g.id = t.goal_run_id
          where t.workspace_id = $1 and t.step_attempt is not null and t.purpose is null
            and g.originated_in_turn_id is not null
          group by t.step_run_id
         having ${inPeriodSql('min(t.created_at)', 2, 3)}
       ) step`,
    params,
  );
  const [ofTurns] = direct.rows;
  const [ofSteps] = steps.rows;
  if (!ofTurns || !ofSteps) throw new Error('delegation stats: an aggregate returned no row');
  return { ...ofTurns, ...ofSteps };
}
