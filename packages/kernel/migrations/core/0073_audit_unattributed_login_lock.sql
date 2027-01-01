-- module: core, version: 0073
--
-- Legacy 1248: an account that wrong passwords lock (`checkPassword`,
-- packages/kernel/src/application/identity/users.ts) leaves one platform audit row,
-- `user.login_locked`: which account, until when, and whether it was signing in or changing the
-- password. Nobody is its actor. The platform locks the account, and whoever typed the passwords is
-- not known to be the account's own person, so the row must not name them: `actor_user_id` null,
-- `payload.attributedActor` the JSON boolean `false`, `acting_through` `system`.
--
-- This widens `audit_records_actor_shape` (0043) by exactly `user.login_locked`, under the same
-- marker; every other actor-less platform row is still rejected. Widening only: every existing row
-- satisfies the 0043 constraint, so it satisfies this one.
--
-- `not valid`, as core 0054 and 0066 added theirs: the CHECK holds every row written from here on
-- (and no row is ever updated, 0004) and does not re-read the table under an ACCESS EXCLUSIVE lock.
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release writes none of the
-- new action, and reads such a row as it reads any other.
--
-- Cross-process bootstrap lock: see 0001_identity.sql — the first statement of every file in this
-- module.
select pg_advisory_xact_lock(7241000101);

alter table audit_records drop constraint if exists audit_records_actor_shape;
alter table audit_records add constraint audit_records_actor_shape check (
  (workspace_id is not null and actor_principal_id is not null)
  or (workspace_id is null and actor_principal_id is null
      and (actor_user_id is not null
           or (action in ('platform.workspace_purged',
                          'cli.workspace_created',
                          'cli.principal_added',
                          'cli.service_handle_issued',
                          'cli.platform_admin_created',
                          'cli.password_set',
                          'cli.observations_compacted',
                          'cli.raw_secrets_scrubbed',
                          'user.login_locked')
               and (payload -> 'attributedActor') is not distinct from 'false'::jsonb)))
) not valid;
