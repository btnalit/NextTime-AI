-- module: governance, version: 0050
--
-- Legacy 1139: a service's session lives exactly as long as the one Handle it was opened for, as a
-- member's client session has since review 2026-10-02 R-12. `issue_service_handle` and the operator
-- CLI (`issue-service-handle`) recorded no `expires_at` on the session, so the platform's
-- external-runtime inventory went on listing it, `active` and with no end, after its Handle had
-- expired. From this release on both write it (governance/capability/handles.ts,
-- `endSessionWithHandle`); this fills it in for the sessions opened before.
--
-- Backfill: every `active` service session with no `expires_at` gets the latest `expires_at` of the
-- Handles issued under it. A child attenuated from a Handle never outlives it (0008), so that is
-- the end of the Handle the session was opened for; a Handle still valid is never cut short,
-- because a Handle is judged on its own row and not on its session's `expires_at`. Left as they
-- are: a revoked session (whose end is its revocation), and a session with no Handle at all, which
-- has no end to copy. (`capability_handles.expires_at` is not null, so a Handle always has one.)
--
-- To count what this fills and what it leaves, before or after, read only:
--
--   select count(*) filter (where h.session_id is not null) as filled,
--          count(*) filter (where h.session_id is null) as left_without_handle
--     from sessions s
--     left join (select distinct workspace_id, session_id from capability_handles) h
--       on h.workspace_id = s.workspace_id and h.session_id = s.id
--    where s.kind = 'service' and s.status = 'active' and s.expires_at is null;
--
-- No audit record: nobody's authority changes. Each Handle ends when it always did.
--
-- Rolling back: code alone. The previous release reads the column already (the inventory filters on
-- it) and only leaves it unset on the sessions it opens, which are then listed without an end, as
-- before; the filled rows need no undoing.
--
-- Runner ordering / advisory lock: same module (`governance`), same key as every other governance
-- migration.
select pg_advisory_xact_lock(7241000201);

update sessions s
   set expires_at = h.expires_at
  from (
    select workspace_id, session_id, max(expires_at) as expires_at
      from capability_handles
     group by workspace_id, session_id
  ) h
 where h.workspace_id = s.workspace_id
   and h.session_id = s.id
   and s.kind = 'service'
   and s.status = 'active'
   and s.expires_at is null;
