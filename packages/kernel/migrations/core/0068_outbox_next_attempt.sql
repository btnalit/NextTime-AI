-- module: core, version: 0068
--
-- 0068_outbox_next_attempt (legacy 1068; docs/external-reports-digest-check-2026-12-10.md R5). The
-- outbox dispatcher (application/outbox/dispatcher.ts) tried a row whose consumer failed again on
-- its next poll, 200 ms later, and stopped after ten attempts: a consumer that failed for two
-- seconds (a lock wait, a short downstream outage) dead-lettered the row, and an approval's result
-- never took its Task out of `waiting_approval`. The attempts now wait between them.
--
-- `next_attempt_at` (nullable timestamptz): the moment before which the dispatcher does not claim
-- the row again. The dispatcher sets it in the same short transaction that counts an attempt
-- (`attempts + 1`), to `now()` plus a wait that doubles from 2 seconds (capped at ten minutes), and
-- its claim skips a row whose moment has not come. `null` on every row from before this migration
-- and on every row never attempted: claimable at once, as before. The cap (ten attempts), the
-- dead-letter marker (`dispatched_at is null and attempts >= 10`) and the claim order are as they
-- were.
--
-- Additive only: a nullable column without a default, so `add column` changes the catalog and no
-- row. The dispatcher runs on the login role, which owns the table (0035 revoked UPDATE on it
-- from `nexttime_app`), so no grant changes.
--
-- Rolling back (docs/runbooks/release.md §6). The previous release never names the column (its
-- claim and its increment list their columns), so code alone may roll back: its dispatcher ignores
-- the column and retries at poll cadence again. To remove the migration as well: drop the column,
-- then `delete from schema_migrations where module = 'core' and version = 68`.
--
-- Cross-process bootstrap lock: the same `pg_advisory_xact_lock` call is the first statement of
-- every file in this module (0001_identity.sql).
select pg_advisory_xact_lock(7241000101);

alter table outbox add column if not exists next_attempt_at timestamptz;
