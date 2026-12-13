-- module: task, version: 0021
--
-- A Task records the Task it continues (legacy 967 stage 3, wave W3-2;
-- docs/tool-result-and-budget-design-2026-11-27.md §4.6 「续作是什么」「能看见」).
--
-- A segment that stopped near its token budget with work left (its report listed `unfinished` and
-- its handoff was judged near the line, task/0020) is continued by a new Task: a new run with a
-- fresh context, whose input is the original task and the previous segment's handoff. In this wave
-- only a goal step continues, as the step's next attempt (application/goal/advance.ts); a top-level
-- delegation outside a goal follows in W3-3 on the same column.
--
--   - `continued_from`: the Task this one continues; null for a Task that continues nothing.
--
-- What holds:
--   - a Task is continued at most once: one successor per Task (`tasks_continued_from_uidx`), so an
--     event delivered twice never starts two segments;
--   - a continuation follows only a segment that completed and was judged near the line with work
--     left, acts for the same person, and stays on the same step, as its next attempt
--     (`tasks_continued_from_guard`): the judgment is the kernel's (task/0020), never anything the
--     container said;
--   - what a Task continues never changes.
--
-- A chain is read by following `continued_from` back; its length bounds the continuations
-- (`task.max_continuations`, application/task/quotas.ts).
--
-- Rolling back (docs/runbooks/release.md §6). Code alone may roll back, and the column stays: the
-- previous release's kernel never names it and continues nothing. To remove the schema as well,
-- with the kernel stopped: `drop trigger tasks_continued_from_guard on tasks; drop function
-- tasks_continued_from_guard(); drop index tasks_continued_from_uidx; alter table tasks drop
-- constraint tasks_continued_from_fkey, drop column continued_from;`, then
-- `delete from schema_migrations where module = 'task' and version = 21`.
--
-- Runner ordering / advisory lock: same module (`task`), same key as 0001–0020.
select pg_advisory_xact_lock(7241000401);

alter table tasks add column if not exists continued_from uuid;

alter table tasks drop constraint if exists tasks_continued_from_fkey;
alter table tasks add constraint tasks_continued_from_fkey
  foreign key (workspace_id, continued_from) references tasks (workspace_id, id);

create unique index if not exists tasks_continued_from_uidx
  on tasks (workspace_id, continued_from) where continued_from is not null;

create or replace function tasks_continued_from_guard() returns trigger
  language plpgsql as $$
declare
  previous record;
begin
  if tg_op = 'UPDATE' then
    if new.continued_from is distinct from old.continued_from then
      raise exception 'tasks: the Task a Task continues never changes';
    end if;
    return new;
  end if;
  if new.continued_from is null then
    return new;
  end if;
  select t.status, t.on_behalf_of, t.step_run_id, t.step_attempt
    into previous
    from tasks t
   where t.workspace_id = new.workspace_id and t.id = new.continued_from;
  if not found then
    raise exception 'tasks: a Task continues a Task of its own workspace';
  end if;
  if previous.status <> 'completed' then
    raise exception 'tasks: only a completed Task is continued, not a % one', previous.status;
  end if;
  if not exists (
       select 1 from task_handoff_judgments j
        where j.workspace_id = new.workspace_id and j.task_id = new.continued_from
          and j.near_line
     ) then
    raise exception 'tasks: only a Task judged near its token budget with work left is continued';
  end if;
  if new.on_behalf_of is distinct from previous.on_behalf_of then
    raise exception 'tasks: a continuation acts for the person the Task it continues acted for';
  end if;
  if new.step_run_id is distinct from previous.step_run_id then
    raise exception 'tasks: a continuation stays on the step of the Task it continues';
  end if;
  if new.step_run_id is not null and new.step_attempt is distinct from previous.step_attempt + 1 then
    raise exception 'tasks: a step''s continuation is its next attempt (% after %)',
      new.step_attempt, previous.step_attempt;
  end if;
  return new;
end;
$$;

drop trigger if exists tasks_continued_from_guard on tasks;
create trigger tasks_continued_from_guard
  before insert or update of continued_from on tasks
  for each row execute function tasks_continued_from_guard();
