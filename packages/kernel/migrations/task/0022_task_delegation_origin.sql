-- module: task, version: 0022
--
-- A Task records the grant it was started under, when that grant can be taken back (legacy 1118;
-- docs/tool-result-and-budget-design-2026-11-27.md §4.6 N7 「授权被收回链就停」).
--
-- The platform starts more work on a person's standing authority with no request of theirs in hand:
-- a crash retry (application/task/lifecycle.ts) and a continuation (continuation.ts). Each must stop
-- once the person took back the grant the work was started under. The Handle the work runs on does
-- not say which grant that was: a continuation's and a retry's Handle are issued on the person's role,
-- and the API key a human-channel call came with is not on any Handle row. So the Task carries it:
--
--   - `origin_session_id`: the session of the MCP client or service (`sessions.kind` `mcp_session`
--     or `service`) whose Handle called `invoke_worker`. Taken back when the session is revoked
--     (`revoke_handle`; the platform also revokes a person's client sessions on a role or password
--     change).
--   - `origin_api_key_id`: the id (core 0070's `principals.api_key_id`) of the API key a
--     human-channel `invoke_worker` was authenticated with — the id, never the key nor its hash, so
--     no Task row keeps a key's hash once the key is replaced. Taken back once the person's key is
--     no longer that one: cleared (a disable, a reset, a password change) or replaced
--     (`rotate_api_key`), each of which gives the Principal another id or none.
--
-- Both null when the work was started under a grant that is not taken back per piece of work: the
-- entry agent's sessions (the container holds them and they turn over), a console session (a
-- sign-out or an expiry ends a login, not a grant), and what the platform starts itself (a goal
-- step, a planner, reviewer or evaluation Task).
--
-- What holds:
--   - at most one of the two (`tasks_delegation_origin_one_kind`);
--   - a client session origin names an MCP client's or a service's session acting for the Task's
--     person (`tasks_delegation_origin_guard`);
--   - the origin is written when the Task is created and never changes, and a continuation carries
--     the origin of the Task it continues (`tasks_delegation_origin_guard`);
--   - a Task a Worker starts carries the origin of the Task of the run that started it
--     (`worker_runs_delegation_origin_inherited`), so a whole tree and chain answers to its head's.
--
-- Backfill: a client session origin is read back for the Tasks already there — a top-level Task
-- whose first run's Handle is the child of a Handle of an MCP client's or a service's session, then
-- every Task its Workers started and every Task continuing one, down the tree. An API key origin
-- cannot be read back (the key was never recorded): a Task started with an API key before this
-- release and still running across the upgrade is retried or continued without that check.
--
-- Rolling back (docs/runbooks/release.md §6). Code alone may roll back: the previous release names
-- its columns on every insert and select of `tasks` and never writes these; its Tasks carry no
-- origin and are never refused for it. A Task this release started with an origin cannot have its
-- Workers start Workers under the previous release (`worker_runs_delegation_origin_inherited`
-- refuses it: fail closed). To remove the schema as well, with the kernel stopped:
-- `drop trigger worker_runs_delegation_origin_inherited on worker_runs; drop function
-- worker_runs_delegation_origin_inherited(); drop trigger tasks_delegation_origin_guard on tasks;
-- drop function tasks_delegation_origin_guard(); alter table tasks drop column origin_session_id,
-- drop column origin_api_key_id;` (drops their constraints too), then
-- `delete from schema_migrations where module = 'task' and version = 22`.
--
-- Runner ordering / advisory lock: same module (`task`), same key as 0001–0021.
select pg_advisory_xact_lock(7241000401);

alter table tasks add column if not exists origin_session_id uuid;
alter table tasks add column if not exists origin_api_key_id uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'tasks_origin_session_fk') then
    alter table tasks add constraint tasks_origin_session_fk
      foreign key (workspace_id, origin_session_id) references sessions (workspace_id, id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'tasks_delegation_origin_one_kind') then
    alter table tasks add constraint tasks_delegation_origin_one_kind
      check (origin_session_id is null or origin_api_key_id is null);
  end if;
end
$$;

-- Backfill, before the guards below (which refuse a change of origin): the client session a
-- top-level Task's first run was started from, then down the tree its Workers started and along
-- the chain continuing it.
with recursive origin(workspace_id, task_id, session_id) as (
  select w.workspace_id, w.task_id, s.id
    from worker_runs w
    join capability_handles h on h.workspace_id = w.workspace_id and h.session_id = w.session_id
    join capability_handles p on p.workspace_id = h.workspace_id and p.jti = h.parent_jti
    join sessions s on s.workspace_id = p.workspace_id and s.id = p.session_id
   where w.parent_worker_run_id is null
     and w.attempt = 1
     and s.kind in ('mcp_session', 'service')
  union
  select origin.workspace_id, next.task_id, origin.session_id
    from origin
    join lateral (
      select child.task_id
        from worker_runs parent
        join worker_runs child
          on child.workspace_id = parent.workspace_id and child.parent_worker_run_id = parent.id
       where parent.workspace_id = origin.workspace_id and parent.task_id = origin.task_id
      union
      select t.id
        from tasks t
       where t.workspace_id = origin.workspace_id and t.continued_from = origin.task_id
    ) next on true
)
update tasks t
   set origin_session_id = origin.session_id
  from origin
 where t.workspace_id = origin.workspace_id
   and t.id = origin.task_id
   and t.origin_session_id is null;

create or replace function tasks_delegation_origin_guard() returns trigger
  language plpgsql as $$
declare
  previous record;
begin
  if tg_op = 'UPDATE' then
    if new.origin_session_id is distinct from old.origin_session_id
       or new.origin_api_key_id is distinct from old.origin_api_key_id then
      raise exception 'tasks: the grant a Task was started under is written when it is created and never changes'
        using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.origin_session_id is not null and not exists (
       select 1 from sessions s
        where s.workspace_id = new.workspace_id
          and s.id = new.origin_session_id
          and s.kind in ('mcp_session', 'service')
          and s.on_behalf_of = new.on_behalf_of
     ) then
    raise exception 'tasks: origin_session_id names an MCP client''s or a service''s session acting for the Task''s on_behalf_of'
      using errcode = 'check_violation';
  end if;
  if new.continued_from is not null then
    select t.origin_session_id, t.origin_api_key_id
      into previous
      from tasks t
     where t.workspace_id = new.workspace_id and t.id = new.continued_from;
    if found and (
         new.origin_session_id is distinct from previous.origin_session_id
         or new.origin_api_key_id is distinct from previous.origin_api_key_id
       ) then
      raise exception 'tasks: a continuation carries the grant the Task it continues was started under'
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists tasks_delegation_origin_guard on tasks;
create trigger tasks_delegation_origin_guard
  before insert or update of origin_session_id, origin_api_key_id on tasks
  for each row execute function tasks_delegation_origin_guard();

-- A WorkerRun started by another WorkerRun (a Worker's `invoke_worker`) runs a Task started under
-- the grant of the Task of the run that started it. Checked on every insert and on any change of
-- the two columns that tie a run to its Task and its parent, as `worker_runs_observe_scope_inherited`
-- (task/0010).
create or replace function worker_runs_delegation_origin_inherited() returns trigger
  language plpgsql as $$
declare
  parent_origin record;
  child_origin record;
begin
  if new.parent_worker_run_id is null then
    return new;
  end if;
  select t.origin_session_id, t.origin_api_key_id
    into parent_origin
    from worker_runs w
    join tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id
   where w.workspace_id = new.workspace_id and w.id = new.parent_worker_run_id;
  select t.origin_session_id, t.origin_api_key_id
    into child_origin
    from tasks t
   where t.workspace_id = new.workspace_id and t.id = new.task_id;
  if parent_origin.origin_session_id is distinct from child_origin.origin_session_id
     or parent_origin.origin_api_key_id is distinct from child_origin.origin_api_key_id then
    raise exception 'worker_runs: a Worker started by a Worker runs a Task started under the grant of its caller''s Task'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists worker_runs_delegation_origin_inherited on worker_runs;
create trigger worker_runs_delegation_origin_inherited
  before insert or update of parent_worker_run_id, task_id on worker_runs
  for each row execute function worker_runs_delegation_origin_inherited();
