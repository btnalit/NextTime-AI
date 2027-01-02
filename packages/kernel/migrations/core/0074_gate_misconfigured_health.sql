-- module: core, version: 0074
--
-- A gate that runs but whose own configuration refuses some of the Operations it lists (legacy
-- 1185). An ssh gate started without its policy file answers every heartbeat and refuses every
-- read, and until now it read as healthy.
--
--   health 'misconfigured'  the gate answers, and says so of itself.
--   unusable_operations     the names of those Operations, as the gate last reported them. Kept
--                           while the gate is `lost`; empty for a gate that reports none.
--
-- The check ties the two: 'misconfigured' always names at least one Operation. The other way is
-- not held to: a gate that is `unreachable` keeps the names it last reported, and the previous
-- release writes 'ok' without touching them.
--
-- Nothing is filled in here. Every running gate announces itself within a minute of the upgrade,
-- and one built before this migration reports no names, so it stays 'ok'.
--
-- `nexttime_app` already holds select / insert / update on `gate_instances` (0023), and the table's
-- RLS policies are per-row, so they cover the new column unchanged.
--
-- Runner ordering / advisory lock: same module (`core`), same key as every other core migration
-- (see 0001_identity.sql's own comment for the rationale).
select pg_advisory_xact_lock(7241000101);

alter table gate_instances
  add column if not exists unusable_operations text[] not null default '{}';

alter table gate_instances drop constraint if exists gate_instances_health_check;
alter table gate_instances add constraint gate_instances_health_check
  check (health in ('ok', 'misconfigured', 'unreachable', 'unauthorized', 'unknown'));

alter table gate_instances drop constraint if exists gate_instances_misconfigured_names_operations;
alter table gate_instances add constraint gate_instances_misconfigured_names_operations
  check (health <> 'misconfigured' or cardinality(unusable_operations) > 0);
