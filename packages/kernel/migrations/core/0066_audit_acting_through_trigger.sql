-- module: core, version: 0066
--
-- 0066_audit_acting_through_trigger (C-006 TR3; docs/console-backend-followup-design-2026-12-03.md
-- §5.7 I-T9, §5.12). What an audit row's act came through gains `trigger`: a person's scheduled task
-- (Trigger) starting a run for them — the platform's scheduler acting under the standing
-- confirmation its creator gave (I-T4), answerable to that creator. `@nexttime/shared`'s
-- `AUDIT_ACTING_THROUGH_VALUES` has had the value since the TR1 contract; TR3 is the first code
-- that writes it (`application/trigger/fire.ts`: the GoalRun a run starts, its confirmation, its
-- steps, and the platform's own pause of a Trigger), so the CHECK of core 0054 takes it now.
--
-- A `trigger` row names no session (`audit_records_acting_session_shape`, core 0054, already
-- refuses a session on every value but the five a Handle is issued under): its payload names the
-- Trigger and the run (`fromTrigger`, written by `writeAudit` from the acting context), and a read
-- names the Trigger (`actingName`, application/gateway/acting-names.ts).
--
-- `not valid`, as core 0054 added it: the CHECK holds every row written from here on and does not
-- re-read the table, whose every existing row already passes it (the new value only widens it).
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release writes none of the
-- new value and reads the column as text; rows a scheduled run wrote under this release keep it.
-- A release with TR1 lists `trigger` on the wire and names it in the console; v0.70.1, before TR1,
-- passes the value through as it is (no wire check in production) and its console shows a value
-- it does not know as itself. Undoing the schema change is re-adding core 0054's constraint, which
-- then refuses nothing old but those rows.
--
-- Cross-process bootstrap lock: the core module's key (core/0001).
select pg_advisory_xact_lock(7241000101);

alter table audit_records drop constraint if exists audit_records_acting_through_check;
alter table audit_records add constraint audit_records_acting_through_check
  check (
    acting_through is null
    or acting_through in (
      'person',
      'admin_agent_session',
      'entry_agent',
      'worker_handle',
      'service_handle',
      'member_handle',
      'system',
      'trigger'
    )
  ) not valid;
