-- module: goal, version: 0022
--
-- 0022_goal_runs_from_trigger (C-006 TR3: docs/console-backend-followup-design-2026-12-03.md §5.7,
-- §5.8, §5.14). A GoalRun a scheduled task (Trigger) started knows which one, by which run, and
-- whether its steps may only observe:
--
--   * `goal_runs.trigger_id` — the Trigger (a foreign key: `triggers` references no goal table, so
--     no cycle);
--   * `goal_runs.trigger_run_id` — the TriggerRun that started it. A plain value, not a foreign key:
--     `trigger_runs.goal_run_id` already references `goal_runs`, and keys both ways would form a
--     cycle the workspace purge computes no deletion order for (goal/0021's header). Instead each
--     side is checked against the other when the transaction that writes them commits (below);
--   * `goal_runs.read_only` — the run's steps get a Handle with no execute-class capability
--     (`application/task/step-attempt.ts`), so an action is refused, never queued (I-T3). Copied
--     from the Trigger revision the run started under, and from nothing else.
--
-- All three are written with the GoalRun and never change: goal/0019's `goal_runs_status_guard`
-- lets only the columns it lists change, and these are not among them. A GoalRun no Trigger
-- started has none of them (`read_only` false).
--
-- Also an index for the scheduler's claim, which reads due Triggers across workspaces
-- (`application/trigger/timer.ts`), and one for "is the previous run's goal still going" (I-T5).
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release never reads these
-- columns and writes none of them (its inserts take the defaults, which pass every check here);
-- the checks below run only for a GoalRun or a TriggerRun that names the other, which it never
-- writes. Undoing the schema change: drop the two constraint triggers and their functions, the
-- constraints, the indexes, then the three columns.
--
-- Cross-process bootstrap lock: the goal module's key, as goal/0001–0021.
select pg_advisory_xact_lock(7241000701);

alter table goal_runs add column if not exists trigger_id uuid;
alter table goal_runs add column if not exists trigger_run_id uuid;
alter table goal_runs add column if not exists read_only boolean not null default false;

alter table goal_runs drop constraint if exists goal_runs_trigger_fk;
alter table goal_runs add constraint goal_runs_trigger_fk
  foreign key (workspace_id, trigger_id) references triggers (workspace_id, id);

-- Both or neither; only a Trigger's run is read-only (the one source of a read-only goal today).
alter table goal_runs drop constraint if exists goal_runs_from_trigger;
alter table goal_runs add constraint goal_runs_from_trigger check (
  (trigger_id is null) = (trigger_run_id is null)
  and (not read_only or trigger_id is not null)
);

create index if not exists goal_runs_by_trigger
  on goal_runs (workspace_id, trigger_id, created_at desc)
  where trigger_id is not null;

create index if not exists triggers_due
  on triggers (next_run_at)
  where status = 'active';

-- A GoalRun that names a TriggerRun is the one that run says it started, under the Trigger it
-- names, read-only exactly when the revision the run ran under is — checked at commit, since the
-- GoalRun is written before the run that references it.
create or replace function goal_runs_trigger_run_recorded() returns trigger
language plpgsql as $$
begin
  if new.trigger_run_id is null then
    return null;
  end if;
  if not exists (
       select 1
         from trigger_runs r
         join trigger_revisions v
           on v.workspace_id = r.workspace_id
          and v.trigger_id = r.trigger_id
          and v.revision = r.revision
        where r.workspace_id = new.workspace_id
          and r.id = new.trigger_run_id
          and r.trigger_id = new.trigger_id
          and r.goal_run_id = new.id
          and v.read_only = new.read_only
     ) then
    raise exception 'goal_runs: goal run % names trigger run % of trigger %, which did not start it (or not read-only as it is)',
      new.id, new.trigger_run_id, new.trigger_id;
  end if;
  return null;
end;
$$;

-- A constraint trigger cannot be created `or replace`.
drop trigger if exists goal_runs_trigger_run_recorded on goal_runs;
create constraint trigger goal_runs_trigger_run_recorded
  after insert on goal_runs
  deferrable initially deferred
  for each row
  execute function goal_runs_trigger_run_recorded();

-- A TriggerRun that started a GoalRun is the one that GoalRun names, under the same Trigger.
create or replace function trigger_runs_goal_recorded() returns trigger
language plpgsql as $$
begin
  if new.goal_run_id is null then
    return null;
  end if;
  if not exists (
       select 1
         from goal_runs g
        where g.workspace_id = new.workspace_id
          and g.id = new.goal_run_id
          and g.trigger_id = new.trigger_id
          and g.trigger_run_id = new.id
     ) then
    raise exception 'trigger_runs: trigger run % started goal run %, which does not name it',
      new.id, new.goal_run_id;
  end if;
  return null;
end;
$$;

drop trigger if exists trigger_runs_goal_recorded on trigger_runs;
create constraint trigger trigger_runs_goal_recorded
  after insert on trigger_runs
  deferrable initially deferred
  for each row
  execute function trigger_runs_goal_recorded();
