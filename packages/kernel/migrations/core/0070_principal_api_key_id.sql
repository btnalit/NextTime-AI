-- module: core, version: 0070
--
-- Legacy 1118: an API key a Principal holds has an id, and the id changes whenever the key does.
--
-- A Task a person started with their API key records which key that was (task/0022's
-- `origin_api_key_id`), so a crash retry or a continuation is not made once the key is no longer
-- theirs. Recording the key's hash there would keep a copy of every replaced key's hash on Task
-- rows forever (#501 review of the 1118 design): today a key's hash lives on `principals` alone and
-- is overwritten when the key is replaced or cleared, and the credential scans
-- (`application/platform/scrub-raw-secrets.ts`) count on that. An id stands for nothing once the
-- key it named is gone.
--
--   - `principals.api_key_id`: null exactly when `api_key_hash` is
--     (`principals_api_key_id_with_hash`).
--   - `principals_rekey_api_key_id` (BEFORE INSERT OR UPDATE): a new id whenever the row gets a key
--     or its key changes, null when the key is cleared; otherwise the id stays what it was, so it
--     is never written directly. It fires on every update, not only `update of api_key_hash`: core
--     0059's `principals_disabled_clears_api_key` clears the key from an `update of disabled_at`,
--     and BEFORE triggers on one table run in name order, so this one, named after it, sees the
--     key it cleared. Were it ever to run first, the constraint refuses the write rather than leave
--     an id on a Principal with no key.
--
-- Backfill: every key already issued gets an id, before the trigger is in place.
--
-- The table is locked for the whole migration first, as core 0059 does: the previous release may
-- still be running while it applies, and a key it sets between the backfill and the constraint
-- would make adding the constraint fail. The writes are one per issued key.
--
-- Rolling back (docs/runbooks/release.md §6): the previous release runs on this schema — it never
-- names the column, and the trigger keeps the id with the key it writes. To remove it:
-- `drop trigger principals_rekey_api_key_id on principals; drop function
-- principals_rekey_api_key_id(); alter table principals drop column api_key_id;` (drops the
-- constraint too), then `delete from schema_migrations where module = 'core' and version = 70`.
--
-- Runner ordering / advisory lock: same module (`core`), same key as every other core migration.
select pg_advisory_xact_lock(7241000101);

lock table principals in access exclusive mode;

alter table principals add column if not exists api_key_id uuid;

-- The backfill first, with the trigger out of the way (it keeps the id of a row whose key does not
-- change, so it would undo it); the lock keeps every other writer out until the trigger is back.
drop trigger if exists principals_rekey_api_key_id on principals;

update principals
   set api_key_id = gen_random_uuid()
 where api_key_hash is not null
   and api_key_id is null;

create or replace function principals_rekey_api_key_id() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'INSERT' or new.api_key_hash is distinct from old.api_key_hash then
    new.api_key_id := case when new.api_key_hash is null then null else gen_random_uuid() end;
  else
    new.api_key_id := old.api_key_id;
  end if;
  return new;
end;
$$;
revoke all on function principals_rekey_api_key_id() from public;

create trigger principals_rekey_api_key_id
  before insert or update on principals
  for each row execute function principals_rekey_api_key_id();

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'principals_api_key_id_with_hash') then
    alter table principals add constraint principals_api_key_id_with_hash
      check ((api_key_hash is null) = (api_key_id is null));
  end if;
end
$$;
