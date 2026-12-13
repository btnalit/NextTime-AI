-- module: goal, version: 0025
--
-- A goal step continues its attempt (legacy 967 stage 3, wave W3-2;
-- docs/tool-result-and-budget-design-2026-11-27.md §4.6 「目标里的步骤」).
--
-- An attempt that completed with work left and was judged near its token budget (task/0020) is not
-- the step's result: the advancer starts the step's next attempt from it, a fresh run whose input
-- is the step's and the attempt's handoff. Until now a new attempt came only after a failure
-- (`failed --retry--> ready`); a continuation is not a failure, so it gets its own edge:
--
--   running --continue--> ready,  waiting --continue--> ready
--
-- (`waiting` for an attempt whose step held on an approval or a reconcile that has since cleared.)
-- The step is then started as any ready step is (phase D: the goal's budget, steps and headroom,
-- the requester's quotas), and the attempt counts against the step's `maxAttempts` like a retry.
--
--   - `continues_task_id`: while a step is `ready` after a `continue`, the attempt Task it
--     continues; the start hands it to the new attempt Task (`tasks.continued_from`, task/0021) and
--     clears it. Null otherwise.
--
-- What holds:
--   - `step_runs_continues_task`: a step names an attempt to continue only while it is ready;
--   - `step_runs_continuation_guard`: a step goes back to ready from running or waiting only by
--     continuing, naming the attempt it continues, which is its current attempt and completed; a
--     retry or anything else names none.
--   - `step_runs_status_guard` (goal/0003) is restated with `continues_task_id` among the columns a
--     move may change; nothing else in it changes.
--
-- Rolling back (docs/runbooks/release.md §6). Code alone may roll back: the previous release's
-- advancer never continues a step, and its moves never write the column. A step this release left
-- ready to continue is started by the previous release as a plain attempt that does not get the
-- handoff, and that start is refused while the column still names a Task (its UPDATE leaves the
-- column as it is, `step_runs_continues_task`): before rolling back, clear it with
-- `update step_runs set continues_task_id = null where continues_task_id is not null` (the step
-- stays ready). To remove the schema as well, with the kernel stopped: restore
-- `step_run_transition_allowed` as in goal/0001 and `step_runs_status_guard` as in goal/0003,
-- `drop trigger step_runs_continuation_guard on step_runs; drop function
-- step_runs_continuation_guard(); alter table step_runs drop constraint step_runs_continues_task,
-- drop column continues_task_id;`, then `delete from schema_migrations where module = 'goal' and
-- version = 25`.
--
-- Cross-process bootstrap lock: the goal module's key (goal/0001).
select pg_advisory_xact_lock(7241000701);

create or replace function step_run_transition_allowed(from_status text, to_status text)
returns boolean language sql immutable as $$
  select exists (
    select 1
      from (values
        ('pending', 'ready'),
        ('ready', 'running'),
        ('running', 'waiting'),
        ('waiting', 'running'),
        ('running', 'succeeded'),
        ('waiting', 'succeeded'),
        ('running', 'failed'),
        ('waiting', 'failed'),
        ('running', 'ready'),
        ('waiting', 'ready'),
        ('failed', 'ready'),
        ('pending', 'superseded'),
        ('ready', 'superseded'),
        ('running', 'superseded'),
        ('waiting', 'superseded'),
        ('failed', 'superseded'),
        ('pending', 'cancelled'),
        ('ready', 'cancelled'),
        ('running', 'cancelled'),
        ('waiting', 'cancelled'),
        ('failed', 'cancelled'),
        ('pending', 'skipped'),
        ('ready', 'skipped')
      ) as edge (from_status, to_status)
     where edge.from_status = $1 and edge.to_status = $2
  )
$$;

alter table step_runs add column if not exists continues_task_id uuid;

-- step_runs_status_guard as in goal/0003, with `continues_task_id` among the columns a move may
-- change (what it may change to is `step_runs_continuation_guard`'s).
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
    'updated_at', 'ended_at', 'continues_task_id']);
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


alter table step_runs drop constraint if exists step_runs_continues_task;
alter table step_runs add constraint step_runs_continues_task check (
  continues_task_id is null or status = 'ready'
);

create or replace function step_runs_continuation_guard() returns trigger
  language plpgsql as $$
begin
  if old.status in ('running', 'waiting') and new.status = 'ready' then
    if new.continues_task_id is null then
      raise exception 'step_runs: a step goes back to ready from % only to continue its attempt, naming it', old.status;
    end if;
    if not exists (
         select 1 from tasks t
          where t.workspace_id = new.workspace_id and t.id = new.continues_task_id
            and t.step_run_id = new.id and t.step_attempt = new.attempt_count
            and t.status = 'completed'
       ) then
      raise exception 'step_runs: a step continues its current attempt, completed';
    end if;
    return new;
  end if;
  if new.continues_task_id is distinct from old.continues_task_id
     and new.continues_task_id is not null then
    raise exception 'step_runs: only a continue (running or waiting -> ready) names an attempt to continue, not % -> %',
      old.status, new.status;
  end if;
  return new;
end;
$$;

drop trigger if exists step_runs_continuation_guard on step_runs;
create trigger step_runs_continuation_guard
  before update on step_runs
  for each row execute function step_runs_continuation_guard();
