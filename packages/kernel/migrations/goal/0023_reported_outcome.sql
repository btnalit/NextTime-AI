-- module: goal, version: 0023
--
-- 0023_reported_outcome (C-006 TR3b: docs/console-backend-followup-design-2026-12-03.md §5.4,
-- §5.12 「不判达成的结束」). A read-only run a scheduled task (Trigger) started, whose plan has no
-- acceptance check at all, ends when its steps are done: `reported` (已汇报) — nobody judged
-- whether it was achieved. Without this it would wait in `verifying` for the implicit requester
-- confirmation (`roundAcceptance`), and every later time of its Trigger would be skipped as an
-- overlap (I-T5).
--
-- Stored as a completed run with no outcome and no basis: the honest record of "no verdict", and
-- what every reader of an outcome already counts nowhere — the statistics (`stats-read.ts`, `outcome
-- is not null`), precedents (`outcome_basis is not null`), the notifications (`goal_completed` only
-- with an outcome). The wire names it (`GoalRun.outcome: 'reported'`, `@nexttime/shared`
-- `GOAL_OUTCOME_VALUES`), mapped from exactly this state. The previous release reads such a row the
-- same way — it never assumed a completed run's outcome outside the CHECK changed here — which is
-- why it is not a third value of the column: the previous release's statistics would throw on an
-- outcome with no basis.
--
--   1. `goal_runs_outcome` (goal/0001): a completed run may have no outcome; an outcome still only
--      on a completed run, and an outcome exactly with its basis — as before.
--   2. `goal_runs_reported`: a completed run with no outcome is a read-only Trigger's run.
--   3. `goal_run_transition_allowed` (goal/0001): one more edge, `running -> completed`
--      (`@nexttime/shared` `GOAL_RUN_EDGES`, event `report`).
--   4. `goal_runs_status_guard` (goal/0019) gains two checks, nothing else changed: that edge
--      carries no outcome (a run with one completes only out of `verifying` or `paused`); a run
--      completes with none only out of `running`, read-only, from a Trigger's run, with no
--      acceptance check in any round and none declared by its plan in force, every step done.
--   5. `plan_revisions_cited_precedents_guard` (goal/0018): a precedent is a completed goal with
--      an outcome — a reported one is never cited (`application/goal/cited-precedents.ts` reads a
--      cited goal's outcome and basis).
--
-- `achieved` is unchanged: it still rests only on the platform's checks, the requester's word or
-- a review (I-G5). The kernel's audit checker (`substrate/audit/goal-invariant-checks.ts`, I-G5
-- `reported`) asks the same of every reported run at rest.
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release writes no run without
-- an outcome; one this release reported reads as a completed goal with no outcome (no statistic,
-- precedent or notification counts it), and its own checks hold. Undoing the schema change, with
-- the kernel stopped and no completed run without an outcome left (`select count(*) from goal_runs
-- where status = 'completed' and outcome is null` is 0 — they cannot be changed, so otherwise
-- keep the schema): restore goal/0019's `goal_runs_status_guard`, goal/0018's
-- `plan_revisions_cited_precedents_guard` and goal/0001's `goal_run_transition_allowed` and
-- `goal_runs_outcome`, drop `goal_runs_reported`, then delete the `schema_migrations` row of goal 23.
--
-- Cross-process bootstrap lock: the goal module's key, as goal/0001–0022.
select pg_advisory_xact_lock(7241000701);

alter table goal_runs drop constraint if exists goal_runs_outcome;
alter table goal_runs add constraint goal_runs_outcome check (
  (outcome is null or status = 'completed')
  and (outcome is null) = (outcome_basis is null)
);

alter table goal_runs drop constraint if exists goal_runs_reported;
alter table goal_runs add constraint goal_runs_reported check (
  status <> 'completed' or outcome is not null or (trigger_run_id is not null and read_only)
);

create or replace function goal_run_transition_allowed(from_status text, to_status text)
returns boolean language sql immutable as $$
  select exists (
    select 1
      from (values
        ('proposed', 'running'),
        ('proposed', 'cancelled'),
        ('running', 'paused'),
        ('verifying', 'paused'),
        ('paused', 'running'),
        ('running', 'verifying'),
        ('verifying', 'completed'),
        ('paused', 'completed'),
        ('running', 'completed'),
        ('running', 'cancelling'),
        ('paused', 'cancelling'),
        ('verifying', 'cancelling'),
        ('cancelling', 'cancelled'),
        ('proposed', 'failed'),
        ('running', 'failed'),
        ('paused', 'failed'),
        ('verifying', 'failed'),
        ('cancelling', 'failed')
      ) as edge (from_status, to_status)
     where edge.from_status = $1 and edge.to_status = $2
  )
$$;

create or replace function goal_runs_status_guard() returns trigger
language plpgsql as $$
declare
  changed text;
  new_base int;
  latest_round int;
  declared jsonb;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'proposed' then
      raise exception 'goal_runs: a goal run is created proposed, not %', new.status;
    end if;
    return new;
  end if;

  changed := goal_changed_columns(to_jsonb(new), to_jsonb(old), array[
    'status', 'pause_reason', 'cleanup_pending', 'outcome', 'outcome_basis', 'current_revision',
    'budget_max_tokens', 'budget_max_steps', 'budget_max_revisions',
    'budget_max_wall_clock_seconds', 'updated_at', 'confirmed_at', 'ended_at', 'next_tick_at',
    'paused_by', 'paused_by_authority', 'advance_failures', 'outcome_decision_id']);
  if changed is not null then
    raise exception 'goal_runs: the requester, the originating turn, the statement and created_at never change (%)',
      changed;
  end if;
  if new.status is distinct from old.status
     and not goal_run_transition_allowed(old.status, new.status) then
    raise exception 'goal_runs: illegal transition % -> %', old.status, new.status;
  end if;
  -- goal/0023 (C-006 TR3b): `running -> completed` is only a report — no outcome. A run with an
  -- outcome completes out of `verifying` or `paused`, as before (I-G5).
  if old.status = 'running' and new.status = 'completed' and new.outcome is not null then
    raise exception 'goal_runs: illegal transition % -> % with an outcome: only a report ends a running run, and it carries none (I-G5)',
      old.status, new.status;
  end if;

  if old.status in ('completed', 'cancelled', 'failed') then
    changed := goal_changed_columns(to_jsonb(new), to_jsonb(old), array['updated_at', 'cleanup_pending']);
    if changed is not null then
      raise exception 'goal_runs: a % goal run is final; % cannot change', old.status, changed;
    end if;
    if new.cleanup_pending and not old.cleanup_pending then
      raise exception 'goal_runs: cleanup_pending is set by the transition into cancelled and only clears afterwards';
    end if;
    return new;
  end if;

  if old.status = 'paused' and new.status = 'paused'
     and new.pause_reason is distinct from old.pause_reason then
    raise exception 'goal_runs: the pause reason is set by the transition into paused (% -> %)',
      old.pause_reason, new.pause_reason;
  end if;

  -- goal/0004: while paused, who paused changes only to place a workspace owner's hold or to lift
  -- one; a run an owner holds does not resume until an owner lifts the hold. (`is not distinct
  -- from`: an advancer's pause names nobody, and a null must not make a refusal pass.)
  if old.status = 'paused' and new.status = 'paused'
     and (new.paused_by, new.paused_by_authority) is distinct from (old.paused_by, old.paused_by_authority)
     and not (new.paused_by_authority is not distinct from 'owner'
              and old.paused_by_authority is distinct from 'owner')
     and not (old.paused_by_authority is not distinct from 'owner' and new.paused_by is null) then
    raise exception 'goal_runs: while paused, who paused changes only to place an owner''s hold or to lift it (% -> %)',
      coalesce(old.paused_by_authority, 'advancer'), coalesce(new.paused_by_authority, 'advancer');
  end if;
  if old.status = 'paused' and new.status = 'running' and old.paused_by_authority = 'owner' then
    raise exception 'goal_runs: a workspace owner holds this goal run; it resumes only after an owner lifts the hold';
  end if;

  if new.current_revision is distinct from old.current_revision then
    if new.current_revision is null or new.current_revision < old.current_revision then
      raise exception 'goal_runs: the current revision never goes back (% -> %) (I-G2)',
        old.current_revision, new.current_revision;
    end if;
    if old.status not in ('proposed', 'running', 'paused') or new.status not in ('running', 'paused') then
      raise exception 'goal_runs: a revision takes effect only while the goal run is proposed, running or paused (% -> %)',
        old.status, new.status;
    end if;
    select pr.based_on_revision into new_base
      from plan_revisions pr
     where pr.workspace_id = new.workspace_id
       and pr.goal_run_id = new.id
       and pr.revision = new.current_revision
       and pr.status = 'accepted';
    if not found then
      raise exception 'goal_runs: revision % is not an accepted revision of this goal run (I-G2)',
        new.current_revision;
    end if;
    if new_base is distinct from old.current_revision then
      raise exception 'goal_runs: revision % is based on %, not on the current revision % (I-G3)',
        new.current_revision, coalesce(new_base::text, 'none'), coalesce(old.current_revision::text, 'none');
    end if;
  end if;

  if old.confirmed_at is not null and new.confirmed_at is distinct from old.confirmed_at then
    raise exception 'goal_runs: confirmed_at is written once';
  end if;

  if (new.budget_max_tokens, new.budget_max_steps, new.budget_max_revisions, new.budget_max_wall_clock_seconds)
       is distinct from
     (old.budget_max_tokens, old.budget_max_steps, old.budget_max_revisions, old.budget_max_wall_clock_seconds)
     and old.status <> 'proposed'
     and new.current_revision is not distinct from old.current_revision then
    raise exception 'goal_runs: the budget changes before confirmation or with the revision that takes effect (I-G6)';
  end if;

  -- goal/0005: what a completed run's objective outcome rests on (I-G5). `achieved` by check only
  -- out of `verifying`, with every acceptance check of the run's latest round passed — at least
  -- one of them a check the platform made, an observation (goal/0011: an absence too) or a Fact
  -- (goal/0007), and (goal/0019) none of them a review — on the current
  -- plan, and none it declares missing from that round (goal/0007); any outcome on the
  -- requester's word only with their own Decision saying so; goal/0019: `achieved` on a review
  -- (`reviewer_assessed`) likewise out of `verifying`, every check of the latest round passed, at
  -- least one of them a review and none the requester's confirmation (with one, the outcome rests
  -- on their word: `requester`). A missing or unknown basis is left to the CHECKs
  -- (`goal_runs_outcome`, the column's own).
  if new.outcome_decision_id is distinct from old.outcome_decision_id
     and not (new.status = 'completed' and old.status <> 'completed') then
    raise exception 'goal_runs: the outcome decision is written with the outcome, once';
  end if;
  if new.status = 'completed' and old.status <> 'completed' then
    -- goal/0023 (C-006 TR3b, 「不判达成的结束」): a completed run with no outcome was reported
    -- (已汇报) — nobody judged it. Only out of `running`; only a read-only run a scheduled task
    -- started; with no acceptance check at all — none in a round, none its plan in force declares
    -- (no implicit confirmation is added for it); once every step of its plan is done.
    if new.outcome is null then
      if old.status <> 'running' then
        raise exception 'goal_runs: only a running run is reported; out of % a run completes with an outcome (I-G5)',
          old.status;
      end if;
      if new.trigger_run_id is null or not new.read_only then
        raise exception 'goal_runs: only a read-only run a scheduled task started is reported, with no outcome (I-G5)';
      end if;
      if exists (
        select 1 from goal_acceptance_checks c
         where c.workspace_id = new.workspace_id and c.goal_run_id = new.id) then
        raise exception 'goal_runs: a run with acceptance checks is verified, never reported (I-G5)';
      end if;
      if not exists (
        select 1 from plan_revisions p
         where p.workspace_id = new.workspace_id and p.goal_run_id = new.id
           and p.revision = new.current_revision and p.status = 'accepted'
           and (coalesce(jsonb_typeof(p.plan -> 'acceptance'), 'null') = 'null'
                or (jsonb_typeof(p.plan -> 'acceptance') = 'array'
                    and jsonb_array_length(p.plan -> 'acceptance') = 0))) then
        raise exception 'goal_runs: a run whose plan in force declares acceptance checks is verified, never reported (I-G5)';
      end if;
      if exists (
           select 1 from step_runs s
            where s.workspace_id = new.workspace_id and s.goal_run_id = new.id
              and s.status not in ('succeeded', 'skipped', 'superseded'))
         or not exists (
           select 1 from step_runs s
            where s.workspace_id = new.workspace_id and s.goal_run_id = new.id
              and s.status in ('succeeded', 'skipped')) then
        raise exception 'goal_runs: a run is reported only once every step of its plan is done';
      end if;
    end if;
    if new.outcome_basis = 'verified_by_check' then
      if new.outcome <> 'achieved' or old.status <> 'verifying' or new.outcome_decision_id is not null then
        raise exception 'goal_runs: only verification achieves a goal by check — out of verifying, with no person''s decision (I-G5)';
      end if;
      select max(c.round) into latest_round
        from goal_acceptance_checks c
       where c.workspace_id = new.workspace_id and c.goal_run_id = new.id;
      if latest_round is null
         or exists (
           select 1 from goal_acceptance_checks c
            where c.workspace_id = new.workspace_id and c.goal_run_id = new.id
              and c.round = latest_round
              and (c.status <> 'passed' or c.plan_revision is distinct from new.current_revision))
         or not exists (
           select 1 from goal_acceptance_checks c
            where c.workspace_id = new.workspace_id and c.goal_run_id = new.id
              and c.round = latest_round
              and c.kind in ('observe_predicate', 'observe_absent', 'fact_predicate'))
         or exists (
           select 1 from goal_acceptance_checks c
            where c.workspace_id = new.workspace_id and c.goal_run_id = new.id
              and c.round = latest_round and c.kind = 'review') then
        raise exception 'goal_runs: achieved by check needs every acceptance check of the latest round passed on the current plan, at least one of them observed by the platform and none of them a review (I-G5)';
      end if;
      declared := goal_declared_acceptance(new.workspace_id, new.id, new.current_revision);
      if declared is null or exists (
        select 1 from jsonb_array_elements(declared) d
         where not exists (
           select 1 from goal_acceptance_checks c
            where c.workspace_id = new.workspace_id and c.goal_run_id = new.id
              and c.round = latest_round and c.check_key = d ->> 'key')) then
        raise exception 'goal_runs: achieved by check needs a check of the latest round for every acceptance check the current plan declares (I-G5)';
      end if;
    elsif new.outcome_basis = 'requester' then
      if new.outcome_decision_id is null or not exists (
        select 1 from decisions d
         where d.workspace_id = new.workspace_id and d.id = new.outcome_decision_id
           and d.decided_by = new.on_behalf_of and d.status = 'approved'
           and d.rationale ->> 'decision' = 'goal_outcome'
           and d.rationale ->> 'goalRunId' = new.id::text
           and d.rationale ->> 'outcome' = new.outcome) then
        raise exception 'goal_runs: an outcome on the requester''s word rests on their own decision saying so (I-G5)';
      end if;
    elsif new.outcome_basis = 'reviewer_assessed' then
      if new.outcome <> 'achieved' or old.status <> 'verifying' or new.outcome_decision_id is not null then
        raise exception 'goal_runs: only verification achieves a goal on a review — out of verifying, with no person''s decision (I-G5)';
      end if;
      select max(c.round) into latest_round
        from goal_acceptance_checks c
       where c.workspace_id = new.workspace_id and c.goal_run_id = new.id;
      if latest_round is null
         or exists (
           select 1 from goal_acceptance_checks c
            where c.workspace_id = new.workspace_id and c.goal_run_id = new.id
              and c.round = latest_round
              and (c.status <> 'passed' or c.plan_revision is distinct from new.current_revision
                   or c.kind = 'requester_confirm'))
         or not exists (
           select 1 from goal_acceptance_checks c
            where c.workspace_id = new.workspace_id and c.goal_run_id = new.id
              and c.round = latest_round and c.kind = 'review') then
        raise exception 'goal_runs: achieved on a review needs every acceptance check of the latest round passed on the current plan, at least one of them a review and none the requester''s confirmation (I-G5)';
      end if;
      declared := goal_declared_acceptance(new.workspace_id, new.id, new.current_revision);
      if declared is null or exists (
        select 1 from jsonb_array_elements(declared) d
         where not exists (
           select 1 from goal_acceptance_checks c
            where c.workspace_id = new.workspace_id and c.goal_run_id = new.id
              and c.round = latest_round and c.check_key = d ->> 'key')) then
        raise exception 'goal_runs: achieved on a review needs a check of the latest round for every acceptance check the current plan declares (I-G5)';
      end if;
    end if;
  end if;

  return new;
end;
$$;

create or replace function plan_revisions_cited_precedents_guard() returns trigger
language plpgsql as $$
declare
  requester goal_runs.on_behalf_of%type;
  refused uuid;
begin
  -- Nothing to read; or a shape `plan_revisions_cited_precedents_shape` refuses, which Postgres
  -- checks after this trigger — let it name the row's own fault.
  if new.cited_precedents is null
     or array_ndims(new.cited_precedents) is distinct from 1
     or cardinality(new.cited_precedents) not between 1 and 10
     or array_position(new.cited_precedents, null) is not null
     or new.goal_run_id = any (new.cited_precedents) then
    return new;
  end if;
  if cardinality(new.cited_precedents)
     <> (select count(distinct cited.goal_id) from unnest(new.cited_precedents) as cited(goal_id)) then
    raise exception 'plan_revisions: a revision cites each precedent once (plan_revisions_cited_precedents)';
  end if;
  select g.on_behalf_of into requester
    from goal_runs g
   where g.workspace_id = new.workspace_id and g.id = new.goal_run_id;
  select cited.goal_id into refused
    from unnest(new.cited_precedents) as cited(goal_id)
   where not exists (
           select 1 from goal_runs p
            where p.workspace_id = new.workspace_id
              and p.id = cited.goal_id
              and p.status = 'completed'
              and p.outcome is not null
              and p.on_behalf_of = requester
         )
   limit 1;
  if refused is not null then
    raise exception 'plan_revisions: precedent % is not a completed goal of the same requester, judged achieved or not (plan_revisions_cited_precedents)',
      refused;
  end if;
  return new;
end;
$$;
