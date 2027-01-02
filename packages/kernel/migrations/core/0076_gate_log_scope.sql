-- module: core, version: 0076
--
-- Which of the platform's own services a gate may read the log of (legacy 1164). Reading through a
-- gate takes no grant — every member of a workspace that enabled it may — and the Docker gate hands
-- out the log of any container but an agent's, the platform's own services included. What those log
-- belongs to no workspace, so from here on the gate reads one only while a platform administrator
-- has named that service on the gate instance.
--
--   log_scope_announced  what the gate reports with each heartbeat: the kind of name it lists and
--                        the platform's services on its host. NULL for a gate that reports none,
--                        which is one that holds its log reads to no list.
--   log_scope_allowed    the services whose log may be read (`update_gate_instance`
--                        `logScopeAllowed`). NULL: nobody has set it. The gate refuses for NULL as
--                        for an empty list; NULL is told apart so the console can say that a
--                        decision is still owed.
--
-- Both are nullable with no default and nothing is filled in, as with the change scope (0071): an
-- existing Docker gate instance reads "not set" after the upgrade, and a platform service's log is
-- refused, with the reason, until an administrator names the service. Naming them all here would
-- make that decision for them, and no record could later tell a service somebody chose from one
-- nobody looked at. release.md carries the host step.
--
-- The previous release names its columns on this table and neither reads nor writes these two, so
-- it runs on with them in place.
--
-- `nexttime_app` already holds select / insert / update on `gate_instances` (0023), and the table's
-- RLS policies are per-row, so they cover the new columns unchanged.
--
-- Runner ordering / advisory lock: same module (`core`), same key as every other core migration
-- (see 0001_identity.sql's own comment for the rationale).
select pg_advisory_xact_lock(7241000101);

alter table gate_instances add column if not exists log_scope_announced jsonb;
alter table gate_instances add column if not exists log_scope_allowed text[];
