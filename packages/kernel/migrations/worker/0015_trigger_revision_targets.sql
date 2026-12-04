-- module: worker, version: 0015
--
-- 0015_trigger_revision_targets (C-006 TR2: docs/console-backend-followup-design-2026-12-03.md
-- §5.2–§5.4). The foreign keys goal/0021 leaves to this module, which sorts after `goal`: a
-- scheduled task's revision pins what each of its runs starts —
--   * a `procedure` revision, an existing version of a Procedure (`procedure_id`,
--     `procedure_version`). Only published versions are ever pinned (`create_trigger` resolves
--     `status = 'published'`), and worker/0003's trigger lets the application role delete only
--     drafts, so the key never blocks a discard — as worker/0005's key on plan_revisions;
--   * a `prompt` revision, an existing version of the read-only WorkerDefinition that carries it
--     (`worker_definition_id`, `worker_version`; pinned from TR3b on).
-- A version deprecated after it was pinned stays referenced: the Trigger pauses
-- (`procedure_unpublished`, TR3) and its runs and revisions keep saying what they ran.
--
-- Rolling back (docs/runbooks/release.md §6): code only, as goal/0021.
--
-- Advisory lock: the worker module's key, as 0001–0014.
select pg_advisory_xact_lock(7241000501);

alter table trigger_revisions drop constraint if exists trigger_revisions_procedure_fk;
alter table trigger_revisions add constraint trigger_revisions_procedure_fk
  foreign key (workspace_id, procedure_id, procedure_version)
  references procedures (workspace_id, id, version);

alter table trigger_revisions drop constraint if exists trigger_revisions_worker_fk;
alter table trigger_revisions add constraint trigger_revisions_worker_fk
  foreign key (workspace_id, worker_definition_id, worker_version)
  references worker_definitions (workspace_id, id, version);

create index if not exists trigger_revisions_procedure_idx
  on trigger_revisions (workspace_id, procedure_id, procedure_version)
  where procedure_id is not null;

create index if not exists trigger_revisions_worker_idx
  on trigger_revisions (workspace_id, worker_definition_id, worker_version)
  where worker_definition_id is not null;
