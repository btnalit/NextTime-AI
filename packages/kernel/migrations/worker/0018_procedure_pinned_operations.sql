-- module: worker, version: 0018
--
-- 0018_procedure_pinned_operations (GO19b-3: docs/procedure-steps-in-goals-design-2026-12-22.md §11,
-- I-G13). A Procedure's `operation` step becomes a step of a goal's plan that the platform calls
-- itself. What it calls is the definition its publisher published the Procedure with, never one
-- published since:
--
--   * `procedures.pinned_operations` — written once, by publishing: for each `operation` step, its
--     place among the steps (`stepIndex`, from 0), the `version` and `mode` its Operation was then
--     published with, and the `digest` of that definition (the one a goal's plan and its request are
--     held to). A column of its own, not a field of `steps`: the content is what the publisher
--     reviewed, and its digest (`draftDigest`) does not change under them. NULL: no operation step,
--     a draft, or a version published before this — whose goal is refused ("publish a new version"),
--     as it was before.
--   * `procedures_pinned_operations_published` — a list, and only a published (or later deprecated)
--     version has one.
--   * `procedures_block_published_mutation` — the immutability trigger (worker/0002, restated from
--     0005) holds the column too: nothing pins a version after it was published, nor pins it again.
--
-- Nullable, no backfill: which definition an older version was published with is not recorded, and
-- the one published now may be another.
--
-- Rolling back (docs/runbooks/release.md §6). The previous release never reads or writes the column:
-- a Procedure it publishes has NULL and makes no goal once this release is back, until it has a new
-- version. Code alone may roll back and keep the column. To remove it as well: run
-- `procedures_block_published_mutation` of worker/0005 again, then
-- `alter table procedures drop column pinned_operations` (its check goes with it), then
-- `delete from schema_migrations where module = 'worker' and version = 18`.
--
-- Advisory lock: same module key as 0001–0017.
select pg_advisory_xact_lock(7241000501);

alter table procedures add column if not exists pinned_operations jsonb;

alter table procedures drop constraint if exists procedures_pinned_operations_published;
alter table procedures add constraint procedures_pinned_operations_published
  check (
    pinned_operations is null
    or (jsonb_typeof(pinned_operations) = 'array' and status <> 'draft')
  );

create or replace function procedures_block_published_mutation() returns trigger
language plpgsql as $$
begin
  if old.status in ('published', 'deprecated') then
    if new.name is distinct from old.name
       or new.description is distinct from old.description
       or new.steps is distinct from old.steps
       or new.parameters is distinct from old.parameters
       or new.pinned_operations is distinct from old.pinned_operations then
      raise exception 'procedures: content is immutable once published (I12)';
    end if;
  end if;

  if old.status = 'published' then
    if new.status is distinct from old.status and new.status <> 'deprecated' then
      raise exception 'procedures: a published row may only transition to deprecated (I12)';
    end if;
  elsif old.status = 'deprecated' then
    if new.status is distinct from old.status then
      raise exception 'procedures: a deprecated row is terminal (I12)';
    end if;
  end if;

  return new;
end;
$$;
