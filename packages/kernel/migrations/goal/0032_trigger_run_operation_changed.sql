-- module: goal, version: 0032
--
-- 0032_trigger_run_operation_changed (GO19b-3: docs/procedure-steps-in-goals-design-2026-12-22.md
-- §9.10, §11). A run of a scheduled task may fail to start because an Operation its Procedure calls is
-- no longer published in the definition the Procedure's version was published with (I-G13):
--
--   `trigger_runs.failure` also takes `operation_changed`. It used to be `plan_refused`, as every
--   plan the kernel refuses is; this one has one way out — a new version of the Procedure, which the
--   task then names — and no later run starts before it, so the creator is told which it is.
--
-- Widening a CHECK, no backfill: no run so far was refused for it (no Procedure with an operation step
-- makes a goal).
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release never writes the value
-- and could not show a run that has it, but none is written before a Procedure with an operation step
-- can be scheduled, which this release refuses too. To narrow the CHECK again: first make sure
-- `select count(*) from trigger_runs where failure = 'operation_changed'` is 0, then add the CHECK of
-- goal/0021 back, then `delete from schema_migrations where module = 'goal' and version = 32`.
--
-- Cross-process bootstrap lock: the goal module's key (goal/0001).
select pg_advisory_xact_lock(7241000701);

alter table trigger_runs drop constraint if exists trigger_runs_failure_check;
alter table trigger_runs add constraint trigger_runs_failure_check
  check (failure in ('plan_refused', 'operation_changed', 'internal_error'));
