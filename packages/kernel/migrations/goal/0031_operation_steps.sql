-- module: goal, version: 0031
--
-- 0031_operation_steps (GO19b-2, docs/procedure-steps-in-goals-design-2026-12-22.md §5, §6, §9.2,
-- §9.3, §12): an operation step of a goal — one the platform runs itself, with no Worker — knows
-- which request each of its attempts acts through.
--
--   `step_runs.action_request_id` — the ActionRequest of the step's current attempt, recorded in the
--     move that starts it (`ready -> running`). The step is judged by this row alone. An attempt does
--     not always have a row of its own: when the action already ran in an earlier attempt (its
--     acceptance failed and a person asked again), the request of that attempt is given back (I-G4),
--     and it carries the earlier attempt's number — which is why the step records the id instead of
--     looking for its own number. Null on every other kind of step, and before the first start.
--   `step_runs_status_guard` (restated here from goal/0025) lets a move change the column;
--   `step_runs_operation_guard` says to what:
--     - only the start of an attempt records a request, and every start of an operation step records
--       one: a request the platform made for this step, in this attempt or an earlier one;
--     - an operation step succeeds only once that request ran: `executed` or `verified`, or failed
--       with an unknown outcome whose effect somebody then saw. Withdrawn, refused, rejected, expired
--       and in flight are none of these.
--
-- The column has no foreign key: `action_requests.step_run_id` already points here, and a second
-- constraint the other way would make the two tables depend on each other. The guard holds more than
-- one could (whose step, which attempt), and no request is ever deleted on its own.
--
-- No backfill: no release before this one starts an operation step, so there is none with an attempt.
-- `goal-invariant-checks.ts` reports a step whose recorded request is not its own.
--
-- Rolling back (docs/runbooks/release.md §6): code only, to v0.75.0 or later, as goal/0028. That
-- release names neither the column nor the trigger and starts no operation step, so the guard never
-- refuses it anything. To remove the schema as well, with the kernel stopped: undo governance/0052
-- first, then `drop trigger step_runs_operation_guard on step_runs`, `drop function
-- step_runs_operation_guard()`, run `step_runs_status_guard` of goal/0025 again, `alter table
-- step_runs drop column action_request_id`, then `delete from schema_migrations where module = 'goal'
-- and version = 31`. That loses which request each attempt acted through; the requests keep their
-- step.
--
-- Runner ordering: `goal` sorts before `governance`. The guard reads `action_requests.step_attempt`
-- (governance/0052) when it runs, not when it is created.
-- Cross-process bootstrap lock: the goal module's key (goal/0001).
select pg_advisory_xact_lock(7241000701);

alter table step_runs add column if not exists action_request_id uuid;

alter table step_runs drop constraint if exists step_runs_action_request_kind;
alter table step_runs add constraint step_runs_action_request_kind
  check (action_request_id is null or kind = 'operation');

-- step_runs_status_guard as in goal/0025, with `action_request_id` among the columns a move may
-- change (what it may change to is `step_runs_operation_guard`'s).
create or replace function step_runs_status_guard() returns trigger
language plpgsql as $$
declare
  goal_status text;
  current_rev int;
  changed text;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'pending' then
      raise exception 'step_runs: a step run is created pending, not %', new.status;
    end if;
    if new.attempt_count <> 0 then
      raise exception 'step_runs: a step run is created with no attempts, not % (I-G1)', new.attempt_count;
    end if;
    select g.status, g.current_revision into goal_status, current_rev
      from goal_runs g
     where g.workspace_id = new.workspace_id and g.id = new.goal_run_id
       for no key update;
    if goal_status not in ('running', 'paused') then
      raise exception 'step_runs: a % goal run takes no new step', goal_status;
    end if;
    if new.introduced_in_revision is distinct from current_rev then
      raise exception 'step_runs: step % is introduced in revision %, but the current revision is % (I-G2)',
        new.step_key, new.introduced_in_revision, coalesce(current_rev::text, 'none');
    end if;
    if not exists (
         select 1
           from plan_revisions pr, jsonb_array_elements(pr.plan -> 'steps') as step
          where pr.workspace_id = new.workspace_id
            and pr.goal_run_id = new.goal_run_id
            and pr.revision = new.introduced_in_revision
            and pr.status = 'accepted'
            and step ->> 'key' = new.step_key
       ) then
      raise exception 'step_runs: step % is not in accepted revision % of this goal run',
        new.step_key, new.introduced_in_revision;
    end if;
    return new;
  end if;

  changed := goal_changed_columns(to_jsonb(new), to_jsonb(old), array[
    'status', 'waiting_reason', 'failure_category', 'attempt_count', 'superseded_in_revision',
    'updated_at', 'ended_at', 'continues_task_id', 'action_request_id']);
  if changed is not null then
    raise exception 'step_runs: a step run''s identity never changes (%)', changed;
  end if;
  if new.status is distinct from old.status
     and not step_run_transition_allowed(old.status, new.status) then
    raise exception 'step_runs: illegal transition % -> %', old.status, new.status;
  end if;

  if old.status in ('succeeded', 'superseded', 'cancelled', 'skipped') then
    changed := goal_changed_columns(to_jsonb(new), to_jsonb(old), array['updated_at']);
    if changed is not null then
      raise exception 'step_runs: a % step run is final; % cannot change', old.status, changed;
    end if;
    return new;
  end if;

  if old.status = 'waiting' and new.status = 'waiting'
     and new.waiting_reason is distinct from old.waiting_reason then
    raise exception 'step_runs: the waiting reason is set by the transition into waiting (% -> %)',
      old.waiting_reason, new.waiting_reason;
  end if;
  if old.status = 'failed' and new.status = 'failed'
     and new.failure_category is distinct from old.failure_category then
    raise exception 'step_runs: the failure category is set by the transition into failed (% -> %)',
      old.failure_category, new.failure_category;
  end if;
  if old.status = 'ready' and new.status = 'running' then
    if new.attempt_count <> old.attempt_count + 1 then
      raise exception 'step_runs: each start (ready -> running) is one new attempt, not % -> % (I-G1)',
        old.attempt_count, new.attempt_count;
    end if;
  elsif new.attempt_count <> old.attempt_count then
    raise exception 'step_runs: attempts are counted only when a step starts (ready -> running), not % -> % (I-G1)',
      old.attempt_count, new.attempt_count;
  end if;

  if new.status is distinct from old.status
     and new.status in ('ready', 'running', 'waiting', 'superseded') then
    select g.status, g.current_revision into goal_status, current_rev
      from goal_runs g
     where g.workspace_id = new.workspace_id and g.id = new.goal_run_id
       for no key update;
    if new.status = 'ready' and goal_status not in ('running', 'paused') then
      raise exception 'step_runs: a step becomes ready only while its goal run is running or paused, not %',
        goal_status;
    end if;
    if old.status = 'ready' and new.status = 'running' and goal_status <> 'running' then
      raise exception 'step_runs: an attempt starts only while its goal run is running, not %', goal_status;
    end if;
    if new.status in ('running', 'waiting') and goal_status in ('cancelling', 'completed', 'cancelled', 'failed') then
      raise exception 'step_runs: a step of a % goal run only ends', goal_status;
    end if;
    if new.status = 'superseded' and new.superseded_in_revision is distinct from current_rev then
      raise exception 'step_runs: a step is superseded by the current revision %, not by % (I-G2)',
        coalesce(current_rev::text, 'none'), coalesce(new.superseded_in_revision::text, 'none');
    end if;
  end if;

  return new;
end;
$$;

create or replace function step_runs_operation_guard() returns trigger
language plpgsql as $$
declare
  request record;
begin
  if old.status = 'ready' and new.status = 'running' then
    if not exists (
         select 1 from action_requests a
          where a.workspace_id = new.workspace_id and a.id = new.action_request_id
            and a.step_run_id = new.id and a.actor_runtime = 'platform'
            and a.step_attempt <= new.attempt_count
       ) then
      raise exception 'step_runs: an attempt of an operation step starts with a request the platform made for that step, not % (I-G12)',
        coalesce(new.action_request_id::text, 'none');
    end if;
  elsif new.action_request_id is distinct from old.action_request_id then
    raise exception 'step_runs: the request of an attempt is recorded when the attempt starts (% -> %)',
      old.status, new.status;
  end if;

  if new.status = 'succeeded' and old.status <> 'succeeded' then
    select a.status, a.failure_kind, a.reconciliation into request
      from action_requests a
     where a.workspace_id = new.workspace_id and a.id = new.action_request_id;
    if not coalesce(
         request.status in ('executed', 'verified')
         or (request.status = 'failed' and request.failure_kind = 'outcome_unknown'
             and request.reconciliation = 'effect_seen'), false) then
      raise exception 'step_runs: an operation step succeeds only once its request ran, not % (I-G12)',
        coalesce(request.status, 'none');
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists step_runs_operation_guard on step_runs;
create trigger step_runs_operation_guard
  before update on step_runs
  for each row
  when (new.kind = 'operation')
  execute function step_runs_operation_guard();
