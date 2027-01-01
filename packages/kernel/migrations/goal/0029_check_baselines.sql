-- module: goal, version: 0029
--
-- 0029_check_baselines (RS2-1, docs/pre-work-baseline-design-2026-12-23.md §3, §4, §6): the platform
-- makes a goal's own checks once before the goal's work starts, by the same call and the same rule
-- it will judge the goal by — a baseline. A check says what it expects of that look (`intent` in the
-- plan): `change`, the default — it does not hold yet; `hold` — it holds already. A goal is achieved
-- by such a check only when the baseline is as it says; otherwise a goal whose check held all along
-- would be recorded as achieved with nothing done.
--
--   `goal_runs.baselines_required` — whether the run was confirmed by a release that takes
--     baselines. False on every run there is and on every run an earlier release confirms: the rules
--     below do not touch those, and a read says of them that nothing was recorded. Written once, by
--     the confirmation (I-BL5, `goal_runs_status_guard`, restated here from goal/0023).
--   `goal_check_baselines` — one row per time the platform takes a check's baseline (`take`: 1, then
--     one more per retake). A check is the goal's own `observe_predicate` or `fact_predicate`, named
--     by its key, its kind and its body (`observation_check` / `fact_check`, copied from the plan in
--     force). `application/goal/check-baselines.ts` opens the takes once the run is running, before
--     any step starts, again for a check whose body a revision changed, and again on the
--     requester's resume for one that was not as its check says. A take settles once: `satisfied`
--     or `unsatisfied` (what the look showed; `last_error` says when it could not be judged, or that
--     there was no Fact), `unavailable` (the platform could not look, or a Fact holds that is no
--     evidence — `fact_not_admissible`) or `superseded` (the run stopped running, or the plan no
--     longer makes that check). A row says what was seen; whether that is what the check expects is
--     worked out from the plan in force, whose `intent` a revision may change.
--     `after_steps_started` — whether an attempt of any step had started when the take settled: what
--     it shows is then not the time before the work.
--   I-BL1, I-BL2 — on `goal_acceptance_checks`, for a run with the mark: such a check passes only
--     when its latest settled baseline (superseded ones not counted) is older than the evidence it
--     passes on and `unsatisfied` for `change`, `satisfied` for `hold`. Its own trigger, beside the
--     table's guard, as I-AB1's is (goal/0012), so a later redefinition of that guard cannot drop it.
--
-- An absence check (`observe_absent`) keeps its own baselines (goal/0012, I-AB1).
--
-- No backfill: every run there is stays without the mark.
--
-- Rolling back (docs/runbooks/release.md §6): code only, no further than the release that reads a
-- check's `intent` (v0.75.0; the floor is later for other reasons). The previous release neither
-- reads nor writes the new table, and confirms runs without the mark, which end as before. A run
-- with the mark whose baselines had settled as its checks say is not affected. One whose baseline is
-- still pending — or whose check is revised while rolled back — has no baseline to pass on. The
-- first stays `running` untouched, since nothing sets it due; once paused and resumed, the previous
-- release starts its steps, and then its check cannot pass, so after its last try the run pauses for
-- the requester. The previous release's observation compaction refuses to run on the new foreign key
-- into `observations` (its fail-closed guard, reversibility-deltas.json).
--
-- To take the schema out (kernel stopped, no plan with `intent: "hold"`): drop the trigger
-- `goal_acceptance_checks_baseline`, the table `goal_check_baselines`, the functions
-- `goal_acceptance_checks_baseline`, `goal_check_baselines_guard`, `goal_check_baseline_supports`
-- and `goal_steps_started`, run goal/0023's `goal_runs_status_guard` again, then drop the column.
--
-- Cross-process bootstrap lock: the goal module's key (goal/0001).
select pg_advisory_xact_lock(7241000701);

alter table goal_runs add column if not exists baselines_required boolean not null default false;

-- goal/0023's guard, with `baselines_required` (I-BL5) in three places: the insert, the columns
-- that may change, and the one move that may write it.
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
    -- goal/0029 (I-BL5): whether the platform looks before the work is written by the confirmation.
    if new.baselines_required then
      raise exception 'goal_runs: baselines_required is set by the confirmation, never on a proposal (I-BL5)';
    end if;
    return new;
  end if;

  changed := goal_changed_columns(to_jsonb(new), to_jsonb(old), array[
    'status', 'pause_reason', 'cleanup_pending', 'outcome', 'outcome_basis', 'current_revision',
    'budget_max_tokens', 'budget_max_steps', 'budget_max_revisions',
    'budget_max_wall_clock_seconds', 'updated_at', 'confirmed_at', 'ended_at', 'next_tick_at',
    'paused_by', 'paused_by_authority', 'advance_failures', 'outcome_decision_id',
    'baselines_required']);
  if changed is not null then
    raise exception 'goal_runs: the requester, the originating turn, the statement and created_at never change (%)',
      changed;
  end if;
  -- goal/0029 (I-BL5): `baselines_required` is written once, by the confirmation (`proposed` to
  -- `running`); a run confirmed without it — by a release that takes no baselines — never gets it.
  if new.baselines_required is distinct from old.baselines_required
     and not (new.baselines_required and old.status = 'proposed' and new.status = 'running') then
    raise exception 'goal_runs: baselines_required is set by the confirmation and never changes (I-BL5)';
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

create table if not exists goal_check_baselines (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  goal_run_id uuid not null,
  check_key text not null,
  take int not null,
  kind text not null,
  observation_check jsonb,
  fact_check jsonb,
  status text not null default 'pending',
  attempts int not null default 0,
  first_attempt_at timestamptz,
  next_attempt_at timestamptz not null default now(),
  lease_until timestamptz,
  observation_id uuid,
  fact_id uuid,
  fact_confirmed_at timestamptz,
  after_steps_started boolean,
  last_error text,
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  primary key (workspace_id, id),
  foreign key (workspace_id, goal_run_id) references goal_runs (workspace_id, id),
  foreign key (workspace_id, observation_id) references observations (workspace_id, id),
  foreign key (workspace_id, fact_id) references links (workspace_id, id),
  constraint goal_check_baselines_check_key
    check (check_key ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'),
  constraint goal_check_baselines_take check (take >= 1),
  -- What is checked is there exactly for the kind that makes it; `is true`: a missing field is a
  -- refusal, not an unknown.
  constraint goal_check_baselines_body check ((
    case kind
      when 'observe_predicate' then
        fact_check is null and jsonb_typeof(observation_check) = 'object'
        and jsonb_typeof(observation_check -> 'gatekeeperId') = 'string'
        and jsonb_typeof(observation_check -> 'operation') = 'string'
        and observation_check ? 'expect'
      when 'fact_predicate' then
        observation_check is null and jsonb_typeof(fact_check) = 'object'
      else false
    end) is true
  ),
  constraint goal_check_baselines_status check (
    status in ('pending', 'satisfied', 'unsatisfied', 'unavailable', 'superseded')
  ),
  constraint goal_check_baselines_attempts check (attempts >= 0),
  constraint goal_check_baselines_first_attempt check ((attempts = 0) = (first_attempt_at is null)),
  constraint goal_check_baselines_settled check ((status = 'pending') = (settled_at is null)),
  constraint goal_check_baselines_lease check (status = 'pending' or lease_until is null),
  -- What the look showed rests on what it saw: an observation's always, a fact check's when there
  -- was a Fact — `satisfied` never without one.
  constraint goal_check_baselines_evidence check (
    case kind
      when 'observe_predicate' then
        fact_id is null and (status in ('satisfied', 'unsatisfied')) = (observation_id is not null)
      else
        observation_id is null
        and (status <> 'satisfied' or fact_id is not null)
        and (status in ('satisfied', 'unsatisfied') or fact_id is null)
    end
  ),
  constraint goal_check_baselines_fact_confirmed
    check ((fact_id is null) = (fact_confirmed_at is null)),
  constraint goal_check_baselines_after_steps check (
    (status in ('satisfied', 'unsatisfied', 'unavailable')) = (after_steps_started is not null)
  ),
  constraint goal_check_baselines_unavailable_reason
    check (status <> 'unavailable' or last_error is not null),
  constraint goal_check_baselines_last_error
    check (last_error is null or char_length(last_error) <= 200)
);

-- One row per take of a check.
create unique index if not exists goal_check_baselines_take_idx
  on goal_check_baselines (workspace_id, goal_run_id, check_key, take);

-- The executor's scan: due pending baselines, oldest first.
create index if not exists goal_check_baselines_due_idx
  on goal_check_baselines (next_attempt_at)
  where status = 'pending';

-- The observation compaction's reference probe (application/platform/compact-observations.ts,
-- condition (a)): an Observation a baseline rests on is never deleted.
create index if not exists goal_check_baselines_observation_idx
  on goal_check_baselines (workspace_id, observation_id)
  where observation_id is not null;

alter table goal_check_baselines enable row level security;
drop policy if exists goal_check_baselines_workspace_isolation on goal_check_baselines;
create policy goal_check_baselines_workspace_isolation on goal_check_baselines
  for all
  using (workspace_id = app_workspace())
  with check (workspace_id = app_workspace());

-- No delete grant, like goal_runs: a baseline's history stays with its run.
grant select, insert, update on goal_check_baselines to nexttime_app;

-- Whether an attempt of any step of the run has started, an approval step's among them.
create or replace function goal_steps_started(p_workspace_id uuid, p_goal_run_id uuid)
returns boolean
language sql stable as $$
  select exists (
    select 1 from step_runs s
     where s.workspace_id = p_workspace_id and s.goal_run_id = p_goal_run_id
       and s.attempt_count > 0)
$$;

create or replace function goal_check_baselines_guard() returns trigger
language plpgsql as $$
declare
  goal record;
  latest record;
begin
  select g.status, g.current_revision, g.baselines_required into goal
    from goal_runs g
   where g.workspace_id = new.workspace_id and g.id = new.goal_run_id;

  if tg_op = 'INSERT' then
    if new.status <> 'pending' or new.attempts <> 0 or new.lease_until is not null
       or new.observation_id is not null or new.fact_id is not null
       or new.last_error is not null then
      raise exception 'goal_check_baselines: a baseline is created pending and untried';
    end if;
    if goal.status is distinct from 'running' or goal.current_revision is null then
      raise exception 'goal_check_baselines: a baseline is taken while its goal run is running';
    end if;
    if not goal.baselines_required then
      raise exception 'goal_check_baselines: a baseline is taken only for a goal run confirmed with baselines required';
    end if;
    if not exists (
      select 1
        from jsonb_array_elements(coalesce(
               goal_declared_acceptance(new.workspace_id, new.goal_run_id, goal.current_revision),
               '[]'::jsonb)) d
       where d ->> 'key' = new.check_key and d ->> 'kind' = new.kind
         and case new.kind when 'observe_predicate' then d -> 'check' = new.observation_check
                           else d -> 'fact' = new.fact_check end) then
      raise exception 'goal_check_baselines: a baseline is of a check the plan in force declares for the goal, as it declares it';
    end if;
    select max(b.take) as take,
           count(*) filter (where b.status = 'pending') as pending
      into latest
      from goal_check_baselines b
     where b.workspace_id = new.workspace_id and b.goal_run_id = new.goal_run_id
       and b.check_key = new.check_key;
    if new.take <> coalesce(latest.take, 0) + 1 then
      raise exception 'goal_check_baselines: a check''s next baseline is take %', coalesce(latest.take, 0) + 1;
    end if;
    if latest.pending > 0 then
      raise exception 'goal_check_baselines: a check is retaken only once its last baseline settled';
    end if;
    return new;
  end if;

  if (new.workspace_id, new.id, new.goal_run_id, new.check_key, new.take, new.kind,
      new.observation_check, new.fact_check, new.created_at)
     is distinct from
     (old.workspace_id, old.id, old.goal_run_id, old.check_key, old.take, old.kind,
      old.observation_check, old.fact_check, old.created_at) then
    raise exception 'goal_check_baselines: which check a baseline is of never changes';
  end if;
  if old.status <> 'pending' then
    raise exception 'goal_check_baselines: a settled baseline is not changed';
  end if;
  if new.attempts < old.attempts then
    raise exception 'goal_check_baselines: attempts only grow';
  end if;
  if old.first_attempt_at is not null
     and new.first_attempt_at is distinct from old.first_attempt_at then
    raise exception 'goal_check_baselines: when the first attempt was made never changes';
  end if;

  -- A fact check's baseline is older than its round by this time alone (I-BL1).
  if new.status <> 'pending' and new.settled_at is distinct from now() then
    raise exception 'goal_check_baselines: a baseline settles now, not at a time its writer names';
  end if;
  if new.status in ('satisfied', 'unsatisfied', 'unavailable') then
    if goal.status is distinct from 'running' then
      raise exception 'goal_check_baselines: a baseline settles while its goal run is running';
    end if;
    if new.after_steps_started is distinct from
       goal_steps_started(new.workspace_id, new.goal_run_id) then
      raise exception 'goal_check_baselines: a baseline says whether a step had started when it settled';
    end if;
  end if;
  if new.kind = 'observe_predicate' and new.status in ('satisfied', 'unsatisfied') and not exists (
    select 1 from observations o
     where o.workspace_id = new.workspace_id and o.id = new.observation_id
       and o.content ->> 'purpose' = 'check_baseline'
       and o.content ->> 'goalRunId' = new.goal_run_id::text
       and o.content ->> 'checkKey' = new.check_key
       and o.content ->> 'take' = new.take::text
       and o.content ->> 'gatekeeperId' = new.observation_check ->> 'gatekeeperId'
       and o.content ->> 'operation' = new.observation_check ->> 'operation'
       and o.content ? 'expect'
       and (o.content ->> 'outcome' = 'satisfied') = (new.status = 'satisfied')
  ) then
    raise exception 'goal_check_baselines: a baseline settles on an Observation of its own take, as that Observation came out';
  end if;
  if new.kind = 'fact_predicate' and new.status = 'satisfied' and not coalesce(goal_fact_admissible(
       new.workspace_id, new.goal_run_id, new.fact_id, new.fact_check, '-infinity'::timestamptz),
       false) then
    raise exception 'goal_check_baselines: a baseline is satisfied only on a Fact that may serve as evidence — the one its check names, not by this goal''s own doing';
  end if;
  if new.kind = 'fact_predicate' and new.status = 'unsatisfied' and new.fact_id is not null
     and not goal_fact_is(new.workspace_id, new.fact_id, new.fact_check) then
    raise exception 'goal_check_baselines: a baseline rests on a Fact of the Link its check names';
  end if;
  return new;
end;
$$;

create or replace trigger goal_check_baselines_guard
  before insert or update on goal_check_baselines
  for each row execute function goal_check_baselines_guard();

-- ----- I-BL1, I-BL2 ---------------------------------------------------------------------------

-- Whether the latest settled baseline of a goal's check (its key, kind and body; superseded takes
-- are not counted) is what a check of `p_intent` passes on: not held before (`change`) or held
-- before (`hold`), seen before the evidence — for an observation, its Observation is older than
-- `p_observation_id`; for a fact check, it settled before `p_checked_from`, when the check's round
-- opened (the Fact it passes on is confirmed since then, goal/0007).
create or replace function goal_check_baseline_supports(
  p_workspace_id uuid, p_goal_run_id uuid, p_check_key text, p_kind text, p_body jsonb,
  p_intent text, p_observation_id uuid, p_checked_from timestamptz
) returns boolean
language sql stable as $$
  select coalesce((
    select b.status = case p_intent when 'hold' then 'satisfied' else 'unsatisfied' end
           and case p_kind
                 when 'observe_predicate' then exists (
                   select 1 from observations seen, observations evidence
                    where seen.workspace_id = p_workspace_id and seen.id = b.observation_id
                      and evidence.workspace_id = p_workspace_id and evidence.id = p_observation_id
                      and seen.created_at < evidence.created_at)
                 else b.settled_at < p_checked_from
               end
      from goal_check_baselines b
     where b.workspace_id = p_workspace_id and b.goal_run_id = p_goal_run_id
       and b.check_key = p_check_key and b.kind = p_kind
       and coalesce(b.observation_check, b.fact_check) = p_body
       and b.status in ('satisfied', 'unsatisfied', 'unavailable')
     order by b.take desc
     limit 1), false)
$$;

create or replace function goal_acceptance_checks_baseline() returns trigger
language plpgsql as $$
declare
  goal record;
  intent text;
begin
  select g.baselines_required, g.current_revision into goal
    from goal_runs g
   where g.workspace_id = new.workspace_id and g.id = new.goal_run_id;
  if not coalesce(goal.baselines_required, false) then
    return new;
  end if;
  select coalesce(d ->> 'intent', 'change') into intent
    from jsonb_array_elements(coalesce(
           goal_declared_acceptance(new.workspace_id, new.goal_run_id, goal.current_revision),
           '[]'::jsonb)) d
   where d ->> 'key' = new.check_key;
  if not goal_check_baseline_supports(
       new.workspace_id, new.goal_run_id, new.check_key, new.kind,
       coalesce(new.observation_check, new.fact_check), coalesce(intent, 'change'),
       new.observation_id, new.created_at) then
    raise exception 'goal_acceptance_checks: % passes only on an earlier baseline of the same check that %',
      case when intent = 'hold' then 'a check that is to hold' else 'a check that expects a change' end,
      case when intent = 'hold' then 'held (I-BL2)' else 'did not hold (I-BL1)' end;
  end if;
  return new;
end;
$$;

create or replace trigger goal_acceptance_checks_baseline
  before update on goal_acceptance_checks
  for each row
  when (new.status = 'passed' and new.kind in ('observe_predicate', 'fact_predicate'))
  execute function goal_acceptance_checks_baseline();
