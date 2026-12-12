-- module: task, version: 0019
--
-- A Worker's child Task records the part of its token budget its caller lent it, and what it gave
-- back when it ended (legacy 971 and 365, docs/tool-result-and-budget-design-2026-11-27.md §4.6,
-- stage 3 wave W3-0).
--
-- A Task that a Worker starts with `invoke_worker` takes its budget out of what its caller has not
-- spent (application/task/child-budget.ts): inside a goal after the goal's free headroom, as since
-- S11 GO3a; outside a goal now too, where every such Task used to take a whole workspace default of
-- its own. The caller's `token_budget` drops by the part it lends, in the transaction that inserts
-- the child. When the child ends, what it did not spend of that part goes back to the caller, if
-- the caller is still running; inside a goal it used to go back to the goal's free headroom only.
--
--   - `budget_lent_by`: the caller's Task; null when nothing was lent (a Task the entry agent or the
--     goal advancer starts, a child of a caller with no budget, a child the goal's headroom covered).
--   - `budget_lent`: how much was lent, fixed when the Task is created.
--   - `budget_returned`: what went back, written once when the Task ends (0 when the caller had
--     ended, or the child spent all of it); null while the Task runs, and always for a Task nothing
--     was lent to.
--
-- What holds:
--   - a Task is lent something exactly when it names a lender, never by itself, and gives back at
--     most what it was lent (`tasks_budget_lent`);
--   - the lender and the amount never change, and what was given back is written once, after the
--     Task ended (`tasks_budget_lent_guard`), so a caller is never paid back twice.
--
-- Rolling back (docs/runbooks/release.md §6). Code alone may roll back, and the columns stay: the
-- previous release's kernel never names them, lends inside goals only, writes nothing here and gives
-- nothing back; a child this release created that ends under it keeps what it did not spend, which
-- only leaves its caller with less. To remove the schema as well, with the kernel stopped:
-- `drop trigger tasks_budget_lent_guard on tasks; drop function tasks_budget_lent_guard(); alter
-- table tasks drop constraint tasks_budget_lent, drop constraint tasks_budget_lent_by_fkey, drop
-- column budget_lent_by, drop column budget_lent, drop column budget_returned;`, then `delete from
-- schema_migrations where module = 'task' and version = 19`.
--
-- Runner ordering / advisory lock: same module (`task`), same key as 0001–0018.
select pg_advisory_xact_lock(7241000401);

alter table tasks add column if not exists budget_lent_by uuid;
alter table tasks add column if not exists budget_lent bigint not null default 0;
alter table tasks add column if not exists budget_returned bigint;

alter table tasks drop constraint if exists tasks_budget_lent_by_fkey;
alter table tasks add constraint tasks_budget_lent_by_fkey
  foreign key (workspace_id, budget_lent_by) references tasks (workspace_id, id);

alter table tasks drop constraint if exists tasks_budget_lent;
alter table tasks add constraint tasks_budget_lent check (
  budget_lent >= 0
  and (budget_lent_by is null) = (budget_lent = 0)
  and (budget_lent_by is null or budget_lent_by <> id)
  and (budget_returned is null or (budget_lent_by is not null and budget_returned between 0 and budget_lent))
);

create or replace function tasks_budget_lent_guard() returns trigger
  language plpgsql as $$
begin
  if new.budget_lent_by is distinct from old.budget_lent_by
     or new.budget_lent is distinct from old.budget_lent then
    raise exception 'tasks: what a Task was lent by its caller never changes after it is created';
  end if;
  if new.budget_returned is distinct from old.budget_returned then
    if old.budget_returned is not null then
      raise exception 'tasks: a Task gives back what it was lent once';
    end if;
    if new.status not in ('completed', 'failed', 'cancelled') then
      raise exception 'tasks: a Task gives back what it was lent after it has ended';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists tasks_budget_lent_guard on tasks;
create trigger tasks_budget_lent_guard
  before update of budget_lent_by, budget_lent, budget_returned on tasks
  for each row execute function tasks_budget_lent_guard();
