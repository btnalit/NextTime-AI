-- module: llm-usage, version: 0006
--
-- What a model call was for, when it was not the agent working in a Turn (E4-1b,
-- docs/e4-entry-memory-plan-2026-12-10.md §5.3). The entry agent's long-term memory learns in the
-- background with model calls of its own. Until now such a call was credited to whichever Turn was
-- running, or had just ended, when it started (application/host-bridge/turn-attribution.ts), so a
-- conversation would have read as costing what the learning cost. The call now says what it is for
-- (`x-nexttime-purpose`, packages/shared/src/model-call-purpose.ts), llm-proxy copies that into the
-- usage record, and the kernel stores it here.
--
--   `purpose` — `memory` (`LLM_USAGE_PURPOSE_VALUES`, packages/shared/src/enums.ts), or null for
--   every other call: the agent's own in a Turn, a Worker's, an admin agent's.
--
-- What holds:
--   - a call with a purpose is no Turn's (`llm_usage_purpose`: `turn_id` is null);
--   - only an `entry` session's call has one. `recordUsage` (governance/llm-usage/service.ts)
--     ignores the field on any other session's record; a CHECK cannot read another table.
-- It is a label the agent's container puts on its own call, so no budget, quota or refusal reads
-- it: the workspace's daily sums add these rows up like any other.
--
-- Lock: the runner applies this file in one transaction (adapters/db/migrate.ts
-- `applyMigrationFile`). Adding the nullable column without a default is catalog-only but takes
-- ACCESS EXCLUSIVE on `llm_usage`, held to commit; validating the CHECK then reads the table once
-- under it (as in 0004). Migrations run before `up`, while the previous stack still serves: its
-- inserts into `llm_usage` and its budget sums wait for that one scan. The column is null in every
-- stored row, so the validation holds on every one.
--
-- Rolling back (docs/runbooks/release.md §6). Code alone may roll back, and the column stays: the
-- previous release's kernel inserts without it, and its sums count the rows that have a purpose as
-- they count any call outside a Turn. Roll llm-proxy back with the kernel (the two always ship in
-- one release): the previous kernel's strict usage schema does not know the field, so it would hold
-- each such record, answering its workspace `retry` for up to a day, and then drop it
-- (interfaces/http/internal/llm-usage.ts). To remove the schema as well, with the kernel stopped:
-- `alter table llm_usage drop column purpose` (the CHECK goes with it), then `delete from
-- schema_migrations where module = 'llm-usage' and version = 6`; which calls were for memory is
-- lost, their tokens and cost are not.
--
-- Runner ordering / advisory lock: same module (`llm-usage`), same key as 0001–0005.
select pg_advisory_xact_lock(7241000301);

alter table llm_usage add column if not exists purpose text;

alter table llm_usage drop constraint if exists llm_usage_purpose;
alter table llm_usage add constraint llm_usage_purpose check (
  purpose is null or (purpose in ('memory') and turn_id is null)
) not valid;
alter table llm_usage validate constraint llm_usage_purpose;
