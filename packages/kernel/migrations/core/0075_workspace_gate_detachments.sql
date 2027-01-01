-- module: core, version: 0075
--
-- C-011 (docs/console/backend-requests.md §7.7): a workspace owner detaches a gate the workspace
-- no longer needs, and can reattach it.
--
-- A gate reaches a workspace as a Gatekeeper Object with exactly one origin record (0045):
-- `workspace_gate_links` or `workspace_self_connections`. Neither can be taken back from the
-- workspace side, on purpose — no workspace-side delete may leave a Gatekeeper out of the
-- platform's sight — and every published Operation, ActionRequest, Worker, Procedure and audit row
-- names the Gatekeeper by id. So detaching deletes nothing and touches neither origin table. It is
-- a period of its own: one row per time the gate was detached, open (`reattached_at` null) while it
-- is. `readGatekeeperPlatformPolicy` (application/gates/store.ts) reads the open row beside the
-- origin, and while there is one every Operation of that Gatekeeper is refused on every call path.
--
--   * `workspace_gate_detachments` belongs_to Workspace and Gatekeeper (`objects`); `detached_by`
--     and `reattached_by` Principal. At most one open row per Gatekeeper (partial unique index).
--   * A row is written once and closed once. The application role may insert an open row and set the
--     two `reattached_*` columns of an open one: the column grant and the update policy below leave
--     it nothing else to change, and it has no delete.
--
-- The platform's own cut-off (`workspace_self_connections.suspended_at`) is another record with
-- another owner: a reattached gate the platform suspended stays suspended.
--
-- Rolling back (docs/runbooks/release.md §6): code only, and it reopens something. The previous
-- release does not read this table, so a gate detached under this release answers again in it:
-- observation needs no Grant, so its observe-class Operations are readable by the workspace's
-- agents again. Its Grants and auto-approval rules stay revoked — they were revoked in their own
-- tables — so no action runs without a person granting and approving it again. Upgrading again
-- detaches it again: the open row is still there.
--
-- Runner ordering / advisory lock: same module (`core`), same key as every other core migration.
select pg_advisory_xact_lock(7241000101);

create table if not exists workspace_gate_detachments (
  workspace_id uuid not null references workspaces (id),
  id uuid not null default gen_random_uuid(),
  gatekeeper_object_id uuid not null,
  detached_by uuid not null,
  detached_at timestamptz not null default now(),
  reattached_by uuid,
  reattached_at timestamptz,
  primary key (workspace_id, id),
  foreign key (workspace_id, gatekeeper_object_id) references objects (workspace_id, id),
  foreign key (workspace_id, detached_by) references principals (workspace_id, id),
  foreign key (workspace_id, reattached_by) references principals (workspace_id, id),
  constraint workspace_gate_detachments_closed check (
    (reattached_at is null) = (reattached_by is null)
    and (reattached_at is null or reattached_at >= detached_at)
  )
);

create unique index if not exists workspace_gate_detachments_open
  on workspace_gate_detachments (workspace_id, gatekeeper_object_id) where reattached_at is null;

alter table workspace_gate_detachments enable row level security;
alter table workspace_gate_detachments force row level security;

drop policy if exists workspace_gate_detachments_read on workspace_gate_detachments;
create policy workspace_gate_detachments_read on workspace_gate_detachments
  for select using (workspace_id = app_workspace());
drop policy if exists workspace_gate_detachments_detach on workspace_gate_detachments;
create policy workspace_gate_detachments_detach on workspace_gate_detachments
  for insert with check (workspace_id = app_workspace() and reattached_at is null);
drop policy if exists workspace_gate_detachments_reattach on workspace_gate_detachments;
create policy workspace_gate_detachments_reattach on workspace_gate_detachments
  for update using (workspace_id = app_workspace() and reattached_at is null)
  with check (workspace_id = app_workspace() and reattached_at is not null);

grant select, insert on workspace_gate_detachments to nexttime_app;
grant update (reattached_by, reattached_at) on workspace_gate_detachments to nexttime_app;
