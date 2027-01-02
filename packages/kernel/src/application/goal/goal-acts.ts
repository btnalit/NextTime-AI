import type { PoolClient } from 'pg';

/**
 * application/goal/goal-acts (RS4, docs/goal-stats-read-models-design-2027-01-01.md §2.2): what
 * people did to goals between confirming them and their end, read from the audit log — pausing,
 * resuming and settling leave no row of their own anywhere else.
 *
 * One act is one call a person made that moved something of the goal: the dispatcher writes one
 * record under the capability's name in the call's own transaction, and the move writes the domain's
 * (`goal_run.pause`) at the same transaction time. The first says what the person did — refusing a
 * checkpoint also pauses the goal, ending one early also turns its proposed revision down, and each
 * is one act of one kind. The second says it had an effect: a second click on pause has only the
 * first, and so has a refused call's record.
 *
 * Who is a person: `acting_through = 'person'`, the dispatcher's word, and a human Principal — the
 * advancer's own moves name the requester as their actor, and a service Principal's API key reaches
 * the human channel too. Of a record only its columns are read, never its payload.
 */

export const GOAL_ACT_KIND_VALUES = ['gate', 'steer', 'stop'] as const;
export type GoalActKind = (typeof GOAL_ACT_KIND_VALUES)[number];

/** Every capability by which a person changes a goal or decides on its actions, and the kind of act
 *  it is; `null`: none between confirming a goal and its end. `goal-acts.test.ts` holds it to the
 *  registry, so a new one has to say which it is. */
export const GOAL_ACT_CAPABILITIES: Readonly<Record<string, GoalActKind | null>> = {
  approve: 'gate',
  reject: 'gate',
  decide_step_approval: 'gate',
  approve_step_trial: 'gate',
  revise_goal: 'steer',
  decide_plan_revision: 'steer',
  resume_goal: 'steer',
  release_goal_hold: 'steer',
  reconcile_goal_action: 'steer',
  pause_goal: 'stop',
  end_goal: 'stop',
  cancel_goal: 'stop',
  // The opening and the closing confirmation: every goal has them.
  propose_goal: null,
  confirm_goal: null,
  reject_goal: null,
  confirm_goal_acceptance: null,
  // After the end.
  refute_goal: null,
  withdraw_goal_refutation: null,
};

/** The acts on each of `goalRunIds` (confirmed and ended), after it was confirmed and up to its end
 *  — ending a goal early is at the very instant it ended. A goal nobody touched is absent. */
export async function readGoalActs(
  client: PoolClient,
  workspaceId: string,
  goalRunIds: readonly string[],
): Promise<ReadonlyMap<string, readonly GoalActKind[]>> {
  if (goalRunIds.length === 0) return new Map();
  const counted = Object.keys(GOAL_ACT_CAPABILITIES).filter((name) => GOAL_ACT_CAPABILITIES[name]);
  const result = await client.query<{ goal_run_id: string; capability: string }>(
    `with subject as (
       select g.id as goal_run_id, g.id as resource_id
         from goal_runs g where g.workspace_id = $1 and g.id = any($2::uuid[])
       union all
       select r.goal_run_id, r.id
         from plan_revisions r where r.workspace_id = $1 and r.goal_run_id = any($2::uuid[])
       union all
       select s.goal_run_id, s.id
         from step_runs s where s.workspace_id = $1 and s.goal_run_id = any($2::uuid[])
       union all
       select s.goal_run_id, a.id
         from step_runs s
         join action_requests a on a.workspace_id = s.workspace_id and a.step_run_id = s.id
        where s.workspace_id = $1 and s.goal_run_id = any($2::uuid[])
     ),
     moved as (
       select distinct subject.goal_run_id, m.actor_principal_id, m.created_at
         from subject
         join goal_runs g on g.workspace_id = $1 and g.id = subject.goal_run_id
         join audit_records m on m.workspace_id = $1 and m.resource_id = subject.resource_id
         join principals p on p.workspace_id = $1 and p.id = m.actor_principal_id
        where m.acting_through = 'person' and p.kind = 'human' and strpos(m.action, '.') > 0
          and m.created_at > g.confirmed_at and m.created_at <= g.ended_at
     )
     select moved.goal_run_id, act.action as capability
       from moved
       join audit_records act
         on act.workspace_id = $1 and act.created_at = moved.created_at
        and act.actor_principal_id = moved.actor_principal_id
      where act.acting_through = 'person' and act.action = any($3::text[])`,
    [workspaceId, goalRunIds, counted],
  );
  const acts = new Map<string, GoalActKind[]>();
  for (const row of result.rows) {
    const kind = GOAL_ACT_CAPABILITIES[row.capability];
    if (!kind) continue;
    const ofGoal = acts.get(row.goal_run_id);
    if (ofGoal) ofGoal.push(kind);
    else acts.set(row.goal_run_id, [kind]);
  }
  return acts;
}
