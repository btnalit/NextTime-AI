-- module: governance, version: 0052
--
-- 0052_platform_action_requests (GO19b-2, docs/procedure-steps-in-goals-design-2026-12-22.md §5, §6,
-- §9.2, §12): an ActionRequest may come from the platform itself, for a goal step its requester
-- confirmed — no Worker, no Handle. This file says what such a request is, whoever writes it.
--
--   `actor_runtime` has a new value, `platform`, beside `human` and `pi` (a Worker or an MCP client,
--     on a Handle). The column stays free text here: the tests of the last release write other values
--     into it, and the reversibility probe runs them on this schema. The list is closed by a later
--     file, once a release carries tests that do not.
--   `step_attempt` — which attempt of the step the request was made for. A platform request always
--     names its step and the attempt, and no WorkerRun; no other request names an attempt (a Worker's
--     may be one of several of its attempt, and its WorkerRun says which).
--   `action_requests_platform_guard` (I-G11, I-G13), before a platform request is inserted: it locks
--     the goal run, then the step — the order of every path that locks both — and refuses unless the
--     run is `running` and not read-only, the request is made for the run's requester, and the step is
--     an operation step, `ready`, about to start exactly this attempt; and unless gate, Operation and
--     the definition's digest are the ones the step's plan entry names. Whether the requester may act
--     on the gate now is `application/gates/governed-request.ts`'s to check, as for every request.
--   `action_requests_step_attempt_uidx` (I-G12) — one platform request per attempt.
--   `action_requests_step_run_immutable` (governance/0022) — keeps the attempt, the origin and, of a
--     platform request, whom it is made for, as it keeps the step.
--
-- No backfill: `step_attempt` stays null on every request there is.
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release writes `human` and `pi`
-- and never names the new column. A platform request already approved or waiting for approval is
-- executed by it like any other — the executor reads the request's own row — and the step it was
-- made for waits for the newer kernel, its goal paused for a person. To remove the schema as well,
-- with the kernel stopped and only while no platform request exists: `drop trigger
-- action_requests_platform_guard on action_requests`, `drop function action_requests_platform_guard()`,
-- `drop index action_requests_step_attempt_uidx`, run governance/0022's function and trigger
-- `action_requests_step_run_immutable` again, drop the constraints `action_requests_platform_origin`
-- and `action_requests_step_attempt_origin`, `alter table action_requests drop column step_attempt`, then
-- `delete from schema_migrations where module = 'governance' and version = 52` — before goal/0031's
-- own steps.
--
-- Runner ordering: `goal` sorts before `governance`, so `step_runs.kind` and `goal_runs.read_only`
-- exist when this runs.
-- Cross-process bootstrap lock: same governance-module advisory lock key as every other file in
-- this module.
select pg_advisory_xact_lock(7241000201);

alter table action_requests add column if not exists step_attempt int;

alter table action_requests drop constraint if exists action_requests_platform_origin;
alter table action_requests add constraint action_requests_platform_origin check (
  actor_runtime <> 'platform'
  or (step_run_id is not null and step_attempt is not null and parent_worker_run_id is null)
);

alter table action_requests drop constraint if exists action_requests_step_attempt_origin;
alter table action_requests add constraint action_requests_step_attempt_origin check (
  step_attempt is null or (actor_runtime = 'platform' and step_attempt > 0)
);

create unique index if not exists action_requests_step_attempt_uidx
  on action_requests (workspace_id, step_run_id, step_attempt)
  where actor_runtime = 'platform';

create or replace function action_requests_platform_guard() returns trigger
language plpgsql as $$
declare
  goal record;
  step record;
  entry jsonb;
begin
  select g.id, g.status, g.read_only, g.on_behalf_of into goal
    from goal_runs g
   where g.workspace_id = new.workspace_id
     and g.id = (select s.goal_run_id from step_runs s
                  where s.workspace_id = new.workspace_id and s.id = new.step_run_id)
     for no key update;
  select s.kind, s.status, s.attempt_count, s.step_key, s.introduced_in_revision into step
    from step_runs s
   where s.workspace_id = new.workspace_id and s.id = new.step_run_id
     for no key update;

  if goal.status is distinct from 'running' then
    raise exception 'action_requests: the platform acts only for a running goal run, not % (I-G11)',
      coalesce(goal.status, 'none');
  end if;
  if goal.read_only then
    raise exception 'action_requests: a read-only goal run takes no action (I-G11)';
  end if;
  if new.on_behalf_of is distinct from goal.on_behalf_of then
    raise exception 'action_requests: the platform acts for the goal run''s requester, nobody else (I-G11)';
  end if;
  if step.kind is distinct from 'operation' then
    raise exception 'action_requests: the platform acts only for an operation step, not % (I-G11)',
      coalesce(step.kind, 'none');
  end if;
  if step.status is distinct from 'ready' or new.step_attempt is distinct from step.attempt_count + 1 then
    raise exception 'action_requests: the platform acts for the attempt its step is about to start, not attempt % of a % step with % made (I-G12)',
      new.step_attempt, step.status, step.attempt_count;
  end if;

  select e into entry
    from plan_revisions pr
   cross join lateral jsonb_array_elements(pr.plan -> 'steps') as e
   where pr.workspace_id = new.workspace_id and pr.goal_run_id = goal.id
     and pr.revision = step.introduced_in_revision and e ->> 'key' = step.step_key;
  if new.gatekeeper_id::text is distinct from lower(entry #>> '{operation,gatekeeperId}')
     or new.action_kind is distinct from entry #>> '{operation,name}'
     or new.operation_digest is null
     or new.operation_digest is distinct from entry #>> '{operation,digest}' then
    raise exception 'action_requests: the platform requests the Operation its step''s plan entry names, in the definition confirmed there (I-G13)';
  end if;
  return new;
end;
$$;

create or replace trigger action_requests_platform_guard
  before insert on action_requests
  for each row
  when (new.actor_runtime = 'platform')
  execute function action_requests_platform_guard();

create or replace function action_requests_step_run_immutable() returns trigger
language plpgsql as $$
begin
  if new.step_run_id is distinct from old.step_run_id
     or new.step_attempt is distinct from old.step_attempt then
    raise exception 'action_requests: the step a request was raised in never changes';
  end if;
  if new.actor_runtime is distinct from old.actor_runtime then
    raise exception 'action_requests: where a request came from never changes';
  end if;
  if old.actor_runtime = 'platform' and new.on_behalf_of is distinct from old.on_behalf_of then
    raise exception 'action_requests: whom the platform requested for never changes (I-G11)';
  end if;
  return new;
end;
$$;

create or replace trigger action_requests_step_run_immutable
  before update of step_run_id, step_attempt, actor_runtime, on_behalf_of on action_requests
  for each row execute function action_requests_step_run_immutable();
