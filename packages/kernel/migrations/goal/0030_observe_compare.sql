-- module: goal, version: 0030
--
-- 0030_observe_compare (OC-1, docs/reading-compare-check-design-2026-12-31.md §4, §5.2, §7): a step's
-- acceptance check may hold a value its Worker reported to one the platform observes for itself
-- (`observe_compare`). A third kind of evidence beside a predicate and an absence, so its rules are
-- its own:
--
--   `step_acceptance_checks.compare_check` — what the check says, as the plan does (the entry without
--     `kind` and `key`): where the reading is in the step's output (`reading.path`), what the platform
--     asks and where the other value is in the answer (`observe`), and what the two must be to each
--     other (`relation`). Copied as the round opens, then frozen.
--   `step_acceptance_checks.reading` — the value the Worker reported, written as the check settles
--     `passed` or `failed`, and only then: a check that could not be made says why by its code alone.
--     It is on the row and not on the Observation, which belongs to the gate's Source and is read by
--     other people than the step's output is (I-OC8). The platform's value is on the Observation.
--   `goal_compared_agree` — whether two values are what a relation says: `null` when it does not take
--     them, told before they are compared (`'["a"]' @> '"a"'` is true).
--   `step_acceptance_checks_guard` (as in goal/0011) — takes a check as its step declares it, and
--     settles it `passed` or `failed` only on an Observation of this check's own: this round's look
--     for this attempt of this step, by the declared call and path (I-OC1, I-OC2), with no predicate,
--     absence or reading in it, whose value and the row's reading agree when it passed and do not
--     when it failed (I-OC4). Both ways: `failed` says that the report and the gate differ, and a
--     person acts on it.
--
-- Nothing else changes: a step still succeeds only with every check of its latest round passed
-- (`step_runs_acceptance_guard`, goal/0006), and the goal's own checks never are of this kind.
--
-- No backfill: every row there is has neither column.
--
-- Rolling back (docs/runbooks/release.md §6): code only, no further than the release that reads such
-- a check (OC-0) — an older one cannot read a plan that holds it, of a finished goal either. That
-- release makes none: a goal it meets one in pauses for a person, and is verified again in a new
-- round once this release is back.
--
-- To take the schema out (kernel stopped, no plan with such a check): delete no row — there is none —
-- run goal/0011's `step_acceptance_checks_guard` and its two constraints `step_acceptance_checks_kind`
-- and `step_acceptance_checks_shape` again, then drop `goal_compared_agree` and the two columns.
--
-- Cross-process bootstrap lock: the goal module's key (goal/0001).
select pg_advisory_xact_lock(7241000701);

alter table step_acceptance_checks add column if not exists compare_check jsonb;
alter table step_acceptance_checks add column if not exists reading jsonb;

alter table step_acceptance_checks
  drop constraint if exists step_acceptance_checks_kind,
  add constraint step_acceptance_checks_kind
    check (kind in ('observe_predicate', 'observe_absent', 'fact_predicate', 'observe_compare'));

alter table step_acceptance_checks
  drop constraint if exists step_acceptance_checks_shape,
  add constraint step_acceptance_checks_shape check (
    case kind
      when 'observe_predicate' then
        observation_check is not null and jsonb_typeof(observation_check) = 'object'
        and observation_check ? 'expect'
        and fact_check is null and fact_id is null
        and compare_check is null and reading is null
      when 'observe_absent' then
        observation_check is not null and jsonb_typeof(observation_check) = 'object'
        and not (observation_check ? 'expect')
        and fact_check is null and fact_id is null
        and compare_check is null and reading is null
      when 'observe_compare' then
        compare_check is not null and jsonb_typeof(compare_check) = 'object'
        and (reading is not null) = (status in ('passed', 'failed'))
        and observation_check is null and fact_check is null and fact_id is null
      else
        fact_check is not null and jsonb_typeof(fact_check) = 'object'
        and observation_check is null and observation_id is null
        and compare_check is null and reading is null
    end
  );

-- `equals`: a string, a number or a boolean on each side, the same as JSON. `same_set`: a list of
-- strings and numbers on each side, each holding what the other does. The types come first, in
-- nested cases: only those are evaluated in order.
create or replace function goal_compared_agree(
  p_relation text, p_reading jsonb, p_observed jsonb
) returns boolean
language sql immutable as $$
  select case p_relation
    when 'equals' then
      case when jsonb_typeof(p_reading) in ('string', 'number', 'boolean')
                and jsonb_typeof(p_observed) in ('string', 'number', 'boolean')
           then p_reading = p_observed end
    when 'same_set' then
      case when jsonb_typeof(p_reading) = 'array' and jsonb_typeof(p_observed) = 'array' then
        case when not exists (
                    select 1 from jsonb_array_elements(p_reading || p_observed) e
                     where jsonb_typeof(e) not in ('string', 'number'))
             then p_reading @> p_observed and p_observed @> p_reading end
      end
  end
$$;

-- goal/0011's guard, with `observe_compare` in three places: the declaration a new row is, the
-- columns that never change, and what it settles on.
create or replace function step_acceptance_checks_guard() returns trigger
language plpgsql as $$
declare
  step record;
  goal_status text;
  latest_round int;
  open boolean;
  seen jsonb;
  agree boolean;
begin
  select s.goal_run_id, s.step_key, s.status, s.waiting_reason, s.attempt_count,
         s.introduced_in_revision
    into step
    from step_runs s
   where s.workspace_id = new.workspace_id and s.id = new.step_run_id;
  select g.status into goal_status
    from goal_runs g
   where g.workspace_id = new.workspace_id and g.id = new.goal_run_id;
  select max(c.round) into latest_round
    from step_acceptance_checks c
   where c.workspace_id = new.workspace_id and c.step_run_id = new.step_run_id;
  -- Whether the step's verification at this attempt is open: the step waits on it, at the
  -- attempt the row verifies, in a running run.
  open := step.status = 'waiting' and step.waiting_reason = 'acceptance'
          and step.attempt_count = new.step_attempt and goal_status = 'running';

  if tg_op = 'INSERT' then
    if new.status <> 'pending' or new.attempts <> 0 or new.lease_until is not null
       or new.observation_id is not null or new.fact_id is not null
       or new.last_error is not null then
      raise exception 'step_acceptance_checks: a check is created pending and untried';
    end if;
    if not coalesce(open, false) then
      raise exception 'step_acceptance_checks: a round is opened while its step waits on its acceptance, at its current attempt, in a running goal run';
    end if;
    if new.plan_revision is distinct from step.introduced_in_revision
       or not exists (
         select 1
           from jsonb_array_elements(step_declared_acceptance(
                  new.workspace_id, new.goal_run_id, step.introduced_in_revision, step.step_key)) d
          where d ->> 'key' = new.check_key and d ->> 'kind' = new.kind
            and (case new.kind
                   when 'fact_predicate' then d -> 'fact' = new.fact_check
                   when 'observe_compare' then d - 'kind' - 'key' = new.compare_check
                   else d -> 'check' = new.observation_check
                 end)) then
      raise exception 'step_acceptance_checks: a check is one of its step''s declared acceptance checks, as declared';
    end if;
    if latest_round is not null and new.round < latest_round then
      raise exception 'step_acceptance_checks: no check is added to a round older than round %', latest_round;
    end if;
    return new;
  end if;

  if (new.workspace_id, new.goal_run_id, new.step_run_id, new.step_attempt, new.round,
      new.check_key, new.plan_revision, new.kind, new.observation_check, new.fact_check,
      new.compare_check, new.created_at)
     is distinct from
     (old.workspace_id, old.goal_run_id, old.step_run_id, old.step_attempt, old.round,
      old.check_key, old.plan_revision, old.kind, old.observation_check, old.fact_check,
      old.compare_check, old.created_at) then
    raise exception 'step_acceptance_checks: what a check verifies, and for which round, never changes';
  end if;
  if old.status <> 'pending' then
    raise exception 'step_acceptance_checks: a settled check is not changed';
  end if;
  if new.attempts < old.attempts then
    raise exception 'step_acceptance_checks: attempts only grow';
  end if;
  if old.first_attempt_at is not null
     and new.first_attempt_at is distinct from old.first_attempt_at then
    raise exception 'step_acceptance_checks: when the first attempt was made never changes';
  end if;

  if new.status = 'superseded' then
    if coalesce(open, false) and new.round >= latest_round then
      raise exception 'step_acceptance_checks: a check of the current round is superseded only once its round ended';
    end if;
  elsif new.status <> 'pending' then
    if not coalesce(open, false) or new.round < latest_round then
      raise exception 'step_acceptance_checks: a check settles only in the current round of a step waiting on its acceptance';
    end if;
  end if;

  if new.status = 'passed' and new.kind = 'observe_predicate' and not exists (
    select 1 from observations o
     where o.workspace_id = new.workspace_id and o.id = new.observation_id
       and o.content ->> 'purpose' = 'step_acceptance_check'
       and o.content ->> 'goalRunId' = new.goal_run_id::text
       and o.content ->> 'stepRunId' = new.step_run_id::text
       and o.content ->> 'round' = new.round::text
       and o.content ->> 'checkKey' = new.check_key
       and o.content ->> 'outcome' = 'satisfied'
       and o.content ? 'expect' and not (o.content ? 'absent')
  ) then
    raise exception 'step_acceptance_checks: a check passes only on an Observation of this check that satisfied its predicate';
  end if;
  if new.status = 'passed' and new.kind = 'observe_absent' and not exists (
    select 1 from observations o
     where o.workspace_id = new.workspace_id and o.id = new.observation_id
       and o.content ->> 'purpose' = 'step_acceptance_check'
       and o.content ->> 'goalRunId' = new.goal_run_id::text
       and o.content ->> 'stepRunId' = new.step_run_id::text
       and o.content ->> 'round' = new.round::text
       and o.content ->> 'checkKey' = new.check_key
       and o.content ->> 'outcome' = 'satisfied'
       and o.content ? 'absent' and not (o.content ? 'expect')
       and o.content ->> 'gatekeeperId' = new.observation_check ->> 'gatekeeperId'
       and o.content ->> 'operation' = new.observation_check ->> 'operation'
       and jsonb_typeof(o.content #> '{absentAnswersReview,reviewedBy}') = 'string'
       and jsonb_typeof(o.content #> '{absentAnswersReview,reviewedAt}') = 'string'
       and o.content #>> '{absentAnswersReview,reviewedBy}' <> ''
       and o.content #>> '{absentAnswersReview,reviewedAt}' <> ''
  ) then
    raise exception 'step_acceptance_checks: an absence check passes only on an Observation of this check in which the gate confirmed the thing is not there, under an Operation version whose answers a person confirmed';
  end if;
  if new.status in ('passed', 'failed') and new.kind = 'observe_compare' then
    select o.content into seen from observations o
     where o.workspace_id = new.workspace_id and o.id = new.observation_id
       and o.content ->> 'purpose' = 'step_acceptance_check'
       and o.content ->> 'goalRunId' = new.goal_run_id::text
       and o.content ->> 'stepRunId' = new.step_run_id::text
       and o.content ->> 'stepAttempt' = new.step_attempt::text
       and o.content ->> 'round' = new.round::text
       and o.content ->> 'checkKey' = new.check_key
       and o.content ->> 'gatekeeperId' = new.compare_check #>> '{observe,gatekeeperId}'
       and o.content ->> 'operation' = new.compare_check #>> '{observe,operation}'
       and o.content ->> 'path' = new.compare_check #>> '{observe,path}'
       and not (o.content ?| array['expect', 'absent', 'reading']);
    if seen is null then
      raise exception 'step_acceptance_checks: a reading is held only to what the platform saw for this check — an Observation of this round and attempt, by the declared call and path';
    end if;
    agree := goal_compared_agree(new.compare_check ->> 'relation', new.reading, seen -> 'value');
    if agree is null then
      raise exception 'step_acceptance_checks: a reading and what the platform saw are compared only when the relation takes both';
    end if;
    if agree is distinct from (new.status = 'passed') then
      raise exception 'step_acceptance_checks: a reading passes only when it is to what the platform saw as the plan says, and fails only when it is not';
    end if;
  end if;
  if new.status = 'passed' and new.kind = 'fact_predicate' and not coalesce(goal_fact_admissible(
       new.workspace_id, new.goal_run_id, new.fact_id, new.fact_check, new.created_at), false) then
    raise exception 'step_acceptance_checks: a fact check passes only on a Fact that may serve as its evidence — the one it names, observed since its round opened, not by this goal''s own doing';
  end if;
  if new.status = 'failed' and new.kind = 'fact_predicate'
     and not coalesce(goal_fact_is(new.workspace_id, new.fact_id, new.fact_check), false) then
    raise exception 'step_acceptance_checks: a fact check fails only on a Fact it saw of the Link it names';
  end if;
  return new;
end;
$$;
