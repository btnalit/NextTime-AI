-- module: task, version: 0023
--
-- 0023_goal_step_tasks (GO19a-1, docs/procedure-steps-in-goals-design-2026-12-22.md §6 I-G10): only a
-- Worker's step of a goal has Tasks. An approval step asks a person and an operation step makes one
-- governed request; neither starts a Task, a container or a model call. The advancer never creates
-- one for them; this refuses whatever else would — an attempt Task or a nested child Task naming
-- such a step (`step_runs.kind`, goal/0028).
--
-- Rolling back (docs/runbooks/release.md §6): code only; earlier releases create Tasks for Worker
-- steps alone. To remove the schema as well: `drop trigger tasks_goal_step_kind on tasks`, `drop
-- function tasks_goal_step_kind()`, then `delete from schema_migrations where module = 'task' and
-- version = 23`.
--
-- Runner ordering: `goal` sorts before `task`, so goal/0028's column exists when this runs.
-- Cross-process bootstrap lock: same `task`-module key as every other file in this module.
select pg_advisory_xact_lock(7241000401);

create or replace function tasks_goal_step_kind() returns trigger
language plpgsql as $$
declare
  step_kind text;
begin
  select s.kind into step_kind
    from step_runs s
   where s.workspace_id = new.workspace_id and s.id = new.step_run_id;
  -- A step that does not exist is the foreign key's to refuse (task/0007).
  if step_kind is not null and step_kind <> 'worker' then
    raise exception 'tasks: only a Worker''s step of a goal has Tasks, and this one is % (I-G10)', step_kind;
  end if;
  return new;
end;
$$;

drop trigger if exists tasks_goal_step_kind on tasks;
create trigger tasks_goal_step_kind
  before insert on tasks
  for each row when (new.step_run_id is not null)
  execute function tasks_goal_step_kind();
