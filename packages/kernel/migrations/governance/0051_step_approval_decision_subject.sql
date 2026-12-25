-- module: governance, version: 0051
--
-- 0051_step_approval_decision_subject (GO19a-1, docs/procedure-steps-in-goals-design-2026-12-22.md
-- §12): what a person decided at a goal's checkpoint is about that goal. `decision_subject`
-- (governance 0028) learns the Activity kind `goal.step_approval_decision`, so its Decision carries
-- `goal_run_id` and reads as an outcome Decision does — the workspace owner on the human channel and
-- the goal's requester (`substrate/epistemic/decision-visibility.ts`). A Decision with no subject
-- would read to the whole workspace; and because the rule is the column's, a release that knows
-- nothing of checkpoints applies it too.
--
-- Only the function changes, and only by that kind; no Decision of it exists yet, so nothing is
-- backfilled.
--
-- Rolling back (docs/runbooks/release.md §6): code only. To remove the schema as well, only while no
-- Decision rests on such an Activity: restore `decision_subject` as in governance 0028, then
-- `delete from schema_migrations where module = 'governance' and version = 51`.
--
-- Cross-process bootstrap lock: same governance-module advisory lock key as every other file in
-- this module.
select pg_advisory_xact_lock(7241000201);

create or replace function decision_subject(
  p_workspace_id uuid,
  p_activity_id uuid,
  p_rationale jsonb,
  out chat_id uuid,
  out goal_run_id uuid,
  out action_request_id uuid,
  out conflict_id uuid,
  out subject_unresolved boolean,
  out activity_found boolean
)
language plpgsql stable
set search_path = public, pg_temp
as $$
declare
  activity_kind text;
  activity_metadata jsonb;
  reference text;
  reference_id uuid;
begin
  subject_unresolved := false;
  select a.kind, a.metadata, a.chat_id
    into activity_kind, activity_metadata, chat_id
    from activities a
   where a.workspace_id = p_workspace_id and a.id = p_activity_id;
  activity_found := found;

  reference := case activity_kind
    when 'governance.approval_decision' then activity_metadata ->> 'actionRequestId'
    when 'governance.reconcile_decision' then activity_metadata ->> 'actionRequestId'
    when 'goal.outcome_decision' then activity_metadata ->> 'goalRunId'
    when 'goal.step_approval_decision' then activity_metadata ->> 'goalRunId'
    when 'epistemic.conflict_resolution' then activity_metadata ->> 'conflictId'
  end;
  -- Only a uuid-shaped value is looked up; anything else resolves nothing.
  if reference ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    reference_id := reference::uuid;
  end if;

  if activity_kind in ('governance.approval_decision', 'governance.reconcile_decision') then
    select ar.id, case when activity_kind = 'governance.reconcile_decision' then sr.goal_run_id end
      into action_request_id, goal_run_id
      from action_requests ar
      left join step_runs sr on sr.workspace_id = ar.workspace_id and sr.id = ar.step_run_id
     where ar.workspace_id = p_workspace_id and ar.id = reference_id;
    subject_unresolved := action_request_id is null;
  elsif activity_kind in ('goal.outcome_decision', 'goal.step_approval_decision') then
    select g.id into goal_run_id
      from goal_runs g
     where g.workspace_id = p_workspace_id and g.id = reference_id;
    subject_unresolved := goal_run_id is null;
  elsif activity_kind = 'epistemic.conflict_resolution' then
    select c.id into conflict_id
      from conflicts c
     where c.workspace_id = p_workspace_id and c.id = reference_id;
    subject_unresolved := conflict_id is null;
  end if;

  -- A rationale naming a subject while none resolved: the conservative reading (header §1).
  if not subject_unresolved
     and goal_run_id is null and action_request_id is null and conflict_id is null
     and jsonb_typeof(p_rationale) = 'object'
     and p_rationale ?| array['actionRequestId', 'goalRunId', 'conflictId'] then
    subject_unresolved := true;
  end if;
end
$$;
