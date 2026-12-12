-- module: llm-usage, version: 0005
--
-- Each model call stores the amount it counts against a budget (legacy 967 stage 2,
-- docs/tool-result-and-budget-design-2026-11-27.md §4.3 N3). A call's full amount (input + output
-- + cache read + cache write) stays what it used and what is shown; the amount it counts against
-- the Task's, the goal's and the workspace's daily token budgets reads a cache re-read at one
-- tenth: input + output + cache write + ceil(cache read × 100 / 1000)
-- (packages/shared/src/token-budget.ts `countedTokens`, `CACHE_READ_PERMILLE`). The kernel works
-- it out once, when it inserts the record (governance/llm-usage/service.ts `recordUsage`), and
-- stores it here, so a later change of the weight never changes what a stored call counted.
--
-- What holds:
--   - `counted_tokens` is never null. A row inserted without it (a writer that predates this
--     column: the previous release's kernel after a code-only rollback, or a test inserting a row
--     by hand) counts in full: the trigger below fills the full amount, what such a writer counted
--     before this release;
--   - a row never counts less than its new tokens (input + output + cache write) nor more than its
--     full amount (`llm_usage_counted_tokens`). Weight 0 and weight 1000 are the two ends;
--   - every row stored before this migration counts in full, what it counted when it was written.
--     A workspace's daily sum today therefore counts calls made before the upgrade in full and
--     calls made after it at the new weight.
--
-- Lock: the runner applies this file in one transaction (adapters/db/migrate.ts
-- `applyMigrationFile`). Adding the column takes ACCESS EXCLUSIVE on `llm_usage`, held to commit;
-- the backfill writes every row once, and setting NOT NULL and adding the CHECK each read the
-- table once more under the same lock. Migrations run before `up`, while the previous stack still
-- serves: its inserts into `llm_usage` and its budget sums wait for these passes. The work is
-- linear in the table's rows (one row per model call since install).
--
-- Rolling back (docs/runbooks/release.md §6). Code alone may roll back, and the column stays:
-- the previous release's kernel inserts without the column, the trigger counts its rows in full,
-- and it sums the four figures itself, as it did before. Calls recorded by this release keep the
-- amount they counted; the previous code does not read it. To remove the schema as well, with the
-- kernel stopped: `drop trigger llm_usage_counted_tokens_default on llm_usage; drop function
-- llm_usage_counted_tokens_default(); alter table llm_usage drop column counted_tokens;`, then
-- `delete from schema_migrations where module = 'llm-usage' and version = 5`. Re-applying then
-- counts every stored row in full, those this release had counted at the new weight included.
--
-- Runner ordering / advisory lock: same module (`llm-usage`), same key as 0001–0004.
select pg_advisory_xact_lock(7241000301);

alter table llm_usage add column if not exists counted_tokens bigint;

update llm_usage
   set counted_tokens = input_tokens + output_tokens + coalesce(cache_read_tokens, 0)
                        + coalesce(cache_write_tokens, 0)
 where counted_tokens is null;

create or replace function llm_usage_counted_tokens_default() returns trigger
  language plpgsql as $$
begin
  if new.counted_tokens is null then
    new.counted_tokens := new.input_tokens + new.output_tokens
                          + coalesce(new.cache_read_tokens, 0) + coalesce(new.cache_write_tokens, 0);
  end if;
  return new;
end;
$$;

drop trigger if exists llm_usage_counted_tokens_default on llm_usage;
create trigger llm_usage_counted_tokens_default
  before insert on llm_usage
  for each row execute function llm_usage_counted_tokens_default();

alter table llm_usage alter column counted_tokens set not null;

alter table llm_usage drop constraint if exists llm_usage_counted_tokens;
alter table llm_usage add constraint llm_usage_counted_tokens check (
  counted_tokens >= input_tokens + output_tokens + coalesce(cache_write_tokens, 0)
  and counted_tokens <= input_tokens + output_tokens + coalesce(cache_write_tokens, 0)
                        + coalesce(cache_read_tokens, 0)
);
