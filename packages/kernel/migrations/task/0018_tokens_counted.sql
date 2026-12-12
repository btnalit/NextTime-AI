-- module: task, version: 0018
--
-- A Task keeps the amount its calls counted against budgets beside the amount they used (legacy
-- 967 stage 2, docs/tool-result-and-budget-design-2026-11-27.md §4.3 N3). `tokens_used` stays the
-- full amount of every call of the Task's WorkerRuns (input + output + cache read + cache write),
-- shown as before. `tokens_counted` adds each call's `llm_usage.counted_tokens` (llm-usage 0005),
-- which reads a cache re-read at one tenth. Every budget judgment reads `tokens_counted`: the
-- Task's 80% warning and its stop at 100% (application/task/service.ts `recordWorkerRunUsage`),
-- a goal's sum, its headroom and the budget a child is allotted (application/task/goal-step.ts),
-- the advancer's sweep and its step checks (application/goal/), invariant I-G6
-- (substrate/audit/goal-invariant-checks.ts), and the median a Worker's hint gives
-- (application/task/worker-discovery.ts).
--
-- What holds:
--   - `tokens_counted` is never negative and never more than `tokens_used`
--     (`tasks_tokens_counted`): each call adds at most what it used;
--   - a writer that does not know the column counts in full, as for llm-usage 0005: an update
--     that moves `tokens_used` but leaves `tokens_counted` as it was counts the change in full
--     (trigger below). The previous release's kernel during a code-only rollback is such a writer:
--     what its Tasks spend then is counted, so a budget is never judged on less than was spent.
--     A Task is inserted with nothing spent, so the default 0 is its count; a test fixture that
--     inserts one already spent names its count, or it reads 0. This release always moves both
--     together, and at any weight above 0 a call that adds to `tokens_used` adds at least 1 to
--     `tokens_counted` (`countedTokens` rounds a re-read up), so its own updates are never
--     rewritten;
--   - every Task stored before this migration counts what it used, what it counted when it ran;
--     a Task still running counts its earlier calls in full and its later calls at the new weight.
--
-- The other triggers on `tasks` are each declared `before ... update of` the columns they guard,
-- none of them these two, so the backfill below fires none of them.
--
-- Why a default and not an insert trigger as in llm-usage 0005: test fixtures insert Tasks with
-- `session_replication_role = replica`, which runs no trigger, the previous release's among them
-- when its suite runs on this schema (the reversibility probe). A NOT NULL column with no default
-- would refuse them.
--
-- Lock: the runner applies this file in one transaction (adapters/db/migrate.ts
-- `applyMigrationFile`). Adding the column with a constant default takes ACCESS EXCLUSIVE on
-- `tasks` without rewriting it, held to commit; the backfill writes every row once and the CHECK
-- reads the table once more, under the same lock. Migrations run before `up`, while the previous
-- stack still serves: its reads and writes of `tasks` wait for these passes.
--
-- Rolling back (docs/runbooks/release.md §6). Code alone may roll back, and the column stays:
-- the previous release's kernel never names `tokens_counted`, and the trigger adds to it in full
-- what that kernel adds to `tokens_used`; it judges budgets on `tokens_used` as before. To remove
-- the schema as well, with the kernel stopped: `drop trigger tasks_tokens_counted_default on
-- tasks; drop function tasks_tokens_counted_default(); alter table tasks drop column
-- tokens_counted;`, then `delete from schema_migrations where module = 'task' and version = 18`.
-- Re-applying then counts every Task in full, re-reads included.
--
-- Runner ordering / advisory lock: same module (`task`), same key as 0001–0017.
select pg_advisory_xact_lock(7241000401);

alter table tasks add column if not exists tokens_counted bigint not null default 0;

update tasks set tokens_counted = tokens_used where tokens_counted <> tokens_used;

create or replace function tasks_tokens_counted_default() returns trigger
  language plpgsql as $$
begin
  if new.tokens_counted = old.tokens_counted and new.tokens_used <> old.tokens_used then
    -- A writer that moved only `tokens_used`: count the change in full, within 0 and the new
    -- `tokens_used` (a fixture may also set it lower).
    new.tokens_counted := least(
      new.tokens_used,
      greatest(0, old.tokens_counted + (new.tokens_used - old.tokens_used))
    );
  end if;
  return new;
end;
$$;

drop trigger if exists tasks_tokens_counted_default on tasks;
create trigger tasks_tokens_counted_default
  before update of tokens_used on tasks
  for each row execute function tasks_tokens_counted_default();

alter table tasks drop constraint if exists tasks_tokens_counted;
alter table tasks add constraint tasks_tokens_counted check (
  tokens_counted >= 0 and tokens_counted <= tokens_used
);
