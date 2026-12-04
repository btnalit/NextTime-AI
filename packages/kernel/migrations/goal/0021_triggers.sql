-- module: goal, version: 0021
--
-- 0021_triggers (C-006 TR2: docs/console-backend-followup-design-2026-12-03.md §5.3, §5.6–§5.8,
-- §5.12). A scheduled task (Trigger) — a person's standing delegation to start a GoalRun in their
-- name at given times, within a budget — its revisions and its runs. Owned by
-- `application/trigger`: TR2 writes Triggers and their revisions; the runs are written from TR3 on
-- (the timer, the checks before starting, the GoalRun a run starts), and an entry agent's proposals
-- from TR3c.
--
--   * `triggers` — one per scheduled task: its status (and why and by whom it is paused), the
--     revision in force, the conversation each run writes to, its next scheduled time.
--   * `trigger_revisions` — what it does (a published Procedure version and its parameters, or a
--     sentence for a read-only Worker), when (a cron expression in a time zone, or one time), each
--     run's budget, whether its runs may only observe, and after how many failures in a row it
--     pauses: the group a person confirms as one (I-T4). A person's revision is confirmed as it is
--     written; an entry agent's waits for its person (TR3c). Never changes once written, but for
--     that decision.
--   * `trigger_runs` — every time a Trigger came due or was run by hand, the skipped ones too
--     (I-T6: at most one per Trigger and scheduled time), with the revision it ran under and the
--     GoalRun it started. Written once, never changed.
--
-- Relations, all foreign keys with `workspace_id` in them:
--   * Trigger `created_by` Principal — whose authority each run has, checked at each run (I-T2: no
--     credential, no Handle stored); `paused_by` Principal; `chat` Chat (made when it is first made
--     active, owned by its creator).
--   * TriggerRevision `belongs_to` Trigger; a `procedure` one pins a Procedure version and a
--     `prompt` one a WorkerDefinition version — those two keys are worker/0015's, since this module
--     sorts before `worker` (as goal/0009's Procedure key on plan_revisions is worker/0005's).
--   * TriggerRun `belongs_to` Trigger and `ran_under` one of its revisions; `started` GoalRun (0..1,
--     and a GoalRun is started by at most one run).
--   `triggers.revision` — the revision in force — is a number the guards check rather than a
--   foreign key: with keys both ways the two tables would form a cycle, and
--   `application/platform/purge-workspace.ts` computes no deletion order for one (goal_runs'
--   `current_revision`, goal/0001). A GoalRun's reference back to the run that started it (TR3)
--   follows the same rule.
--
-- State machines: packages/shared transitions.ts `TRIGGER_EDGES` and `TRIGGER_REVISION_EDGES`,
-- reproduced as `trigger_transition_allowed` / `trigger_revision_transition_allowed` below (a
-- kernel test compares every pair with the shared tables) and enforced by the guards. Sub-states
-- are columns set exactly while their status holds (CHECKs): `pause_reason` while paused,
-- `next_run_at` while active, `ended_at` once final. Who may make which move — making one active
-- is only ever its creator's (I-T1), a workspace owner's pause of someone else's is a hold — is the
-- kernel's; the database also refuses a hold that names the creator, and a creator's pause that
-- names anyone else.
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release never reads or writes
-- these tables; Triggers made under this release stay as rows nothing reads until it is upgraded
-- again, and none of them fires (TR2 has no timer, and the platform switch is off by default).
--
-- Cross-process bootstrap lock: the goal module's key, as goal/0001–0020.
select pg_advisory_xact_lock(7241000701);

-- ---------------------------------------------------------------------------------------------
-- triggers
-- ---------------------------------------------------------------------------------------------

create table if not exists triggers (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  created_by uuid not null,
  status text not null
    check (status in ('proposed', 'active', 'paused', 'ended', 'deleted', 'discarded')),
  pause_reason text
    check (pause_reason in ('requested', 'consecutive_failures', 'owner_authority_lost', 'procedure_unpublished', 'platform_hold')),
  paused_by uuid,
  paused_by_authority text check (paused_by_authority in ('creator', 'owner')),
  -- The revision in force: the latest confirmed one (checked below). None while only proposed.
  revision int check (revision >= 1),
  chat_id uuid,
  next_run_at timestamptz,
  consecutive_failures int not null default 0 check (consecutive_failures >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  ended_at timestamptz,
  primary key (workspace_id, id),
  foreign key (workspace_id, created_by) references principals (workspace_id, id),
  foreign key (workspace_id, paused_by) references principals (workspace_id, id),
  foreign key (workspace_id, chat_id) references chats (workspace_id, id),
  constraint triggers_pause check (
    (status = 'paused') = (pause_reason is not null)
    and (paused_by is null) = (paused_by_authority is null)
    and (paused_by is null or status = 'paused')
    -- Its creator's own pause, or a workspace owner's hold on someone else's (§5.6).
    and (paused_by is null or (paused_by_authority = 'creator') = (paused_by = created_by))
  ),
  -- In force from the moment it is active; a proposal (TR3c) has none until it is confirmed, and a
  -- discarded one never had one.
  constraint triggers_in_force check (
    (revision is null) = (status in ('proposed', 'discarded'))
    and (chat_id is null) = (revision is null)
  ),
  constraint triggers_next_run check ((status = 'active') = (next_run_at is not null)),
  constraint triggers_ended check ((status in ('ended', 'deleted', 'discarded')) = (ended_at is not null))
);

create index if not exists triggers_by_created
  on triggers (workspace_id, created_at desc, id desc);

create index if not exists triggers_by_creator
  on triggers (workspace_id, created_by, status);

alter table triggers enable row level security;
drop policy if exists triggers_workspace_isolation on triggers;
create policy triggers_workspace_isolation on triggers
  for all
  using (workspace_id = app_workspace())
  with check (workspace_id = app_workspace());

-- No delete grant: a deleted Trigger is a tombstone (status `deleted`); its runs, the goals they
-- started and every audit row stay (§5.6).
grant select, insert, update on triggers to nexttime_app;

-- ---------------------------------------------------------------------------------------------
-- trigger_revisions
-- ---------------------------------------------------------------------------------------------

create table if not exists trigger_revisions (
  workspace_id uuid not null,
  trigger_id uuid not null,
  revision int not null check (revision >= 1),
  status text not null check (status in ('proposed', 'confirmed', 'rejected', 'expired')),
  author text not null check (author in ('person', 'entry_agent')),
  name text not null check (char_length(name) between 1 and 120),
  schedule_kind text not null check (schedule_kind in ('cron', 'once')),
  cron_expression text check (char_length(cron_expression) between 1 and 120),
  ends_at timestamptz,
  once_at timestamptz,
  timezone text not null check (char_length(timezone) between 1 and 64),
  action_kind text not null check (action_kind in ('procedure', 'prompt')),
  procedure_id uuid,
  procedure_version int,
  -- The parameters as given (`null`: none). Never a credential: refused when written (400
  -- credentials_in_text), masked on every read all the same.
  parameters jsonb,
  prompt_text text check (char_length(prompt_text) between 1 and 2000),
  -- The read-only Worker that carries a `prompt` one, pinned when it is made active (TR3b).
  worker_definition_id uuid,
  worker_version int,
  read_only boolean not null,
  budget_max_tokens bigint not null check (budget_max_tokens > 0),
  budget_max_steps int not null check (budget_max_steps > 0),
  budget_max_revisions int not null check (budget_max_revisions >= 0),
  budget_max_wall_clock_seconds int not null check (budget_max_wall_clock_seconds > 0),
  pause_after_failures int not null check (pause_after_failures between 1 and 10),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  decided_at timestamptz,
  primary key (workspace_id, trigger_id, revision),
  foreign key (workspace_id, trigger_id) references triggers (workspace_id, id),
  constraint trigger_revisions_schedule check (
    (schedule_kind = 'cron') = (cron_expression is not null)
    and (schedule_kind = 'once') = (once_at is not null)
    and (ends_at is null or schedule_kind = 'cron')
  ),
  constraint trigger_revisions_action check (
    (action_kind = 'procedure') = (procedure_id is not null)
    and (procedure_id is null) = (procedure_version is null)
    and (parameters is null or action_kind = 'procedure')
    and (parameters is null or jsonb_typeof(parameters) = 'object')
    and (action_kind = 'prompt') = (prompt_text is not null)
    and (worker_definition_id is null) = (worker_version is null)
    and (worker_definition_id is null or action_kind = 'prompt')
  ),
  -- A `prompt` Trigger's runs only ever observe (§5.4, I-T3).
  constraint trigger_revisions_prompt_read_only check (action_kind <> 'prompt' or read_only),
  -- A person's revision is confirmed as it is written; an entry agent's waits for its person until
  -- it expires.
  constraint trigger_revisions_author check (
    (author = 'entry_agent') = (expires_at is not null)
    and (author = 'entry_agent' or status = 'confirmed')
  ),
  constraint trigger_revisions_decided check ((status = 'proposed') = (decided_at is null))
);

alter table trigger_revisions enable row level security;
drop policy if exists trigger_revisions_workspace_isolation on trigger_revisions;
create policy trigger_revisions_workspace_isolation on trigger_revisions
  for all
  using (workspace_id = app_workspace())
  with check (workspace_id = app_workspace());

grant select, insert, update on trigger_revisions to nexttime_app;

-- ---------------------------------------------------------------------------------------------
-- trigger_runs
-- ---------------------------------------------------------------------------------------------

create table if not exists trigger_runs (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  trigger_id uuid not null,
  revision int not null,
  cause text not null check (cause in ('schedule', 'catch_up', 'manual')),
  -- When it was due; for a `manual` run, when it was asked for.
  scheduled_for timestamptz not null,
  fired_at timestamptz not null default now(),
  outcome text not null check (outcome in ('started', 'skipped', 'failed')),
  skip_reason text
    check (skip_reason in ('paused', 'owner_ineligible', 'target_unpublished', 'overlap', 'daily_cap_unset', 'budget', 'agents_paused', 'missed')),
  failure text check (failure in ('plan_refused', 'internal_error')),
  goal_run_id uuid,
  primary key (workspace_id, id),
  foreign key (workspace_id, trigger_id, revision)
    references trigger_revisions (workspace_id, trigger_id, revision),
  foreign key (workspace_id, goal_run_id) references goal_runs (workspace_id, id),
  constraint trigger_runs_outcome check (
    (outcome = 'skipped') = (skip_reason is not null)
    and (outcome = 'failed') = (failure is not null)
    and (outcome = 'started') = (goal_run_id is not null)
  )
);

-- I-T6: a scheduled time starts at most one run, however many timers reach it at once. A run by
-- hand has no scheduled time of its own, so each call records another.
create unique index if not exists trigger_runs_one_per_time
  on trigger_runs (workspace_id, trigger_id, scheduled_for)
  where cause <> 'manual';

create unique index if not exists trigger_runs_one_per_goal
  on trigger_runs (workspace_id, goal_run_id)
  where goal_run_id is not null;

create index if not exists trigger_runs_by_time
  on trigger_runs (workspace_id, trigger_id, scheduled_for desc, id desc);

alter table trigger_runs enable row level security;
drop policy if exists trigger_runs_workspace_isolation on trigger_runs;
create policy trigger_runs_workspace_isolation on trigger_runs
  for all
  using (workspace_id = app_workspace())
  with check (workspace_id = app_workspace());

-- Written once (no update or delete grant): a run is a record of what happened.
grant select, insert on trigger_runs to nexttime_app;

-- ---------------------------------------------------------------------------------------------
-- Transition tables (packages/shared transitions.ts; compared pair by pair in
-- application/trigger/trigger-schema.integration.test.ts)
-- ---------------------------------------------------------------------------------------------

create or replace function trigger_transition_allowed(from_status text, to_status text)
returns boolean language sql immutable as $$
  select exists (
    select 1
      from (values
        ('proposed', 'active'),
        ('proposed', 'discarded'),
        ('active', 'paused'),
        ('paused', 'active'),
        ('active', 'ended'),
        ('active', 'deleted'),
        ('paused', 'deleted'),
        ('ended', 'deleted')
      ) as edge (from_status, to_status)
     where edge.from_status = $1 and edge.to_status = $2
  )
$$;

create or replace function trigger_revision_transition_allowed(from_status text, to_status text)
returns boolean language sql immutable as $$
  select exists (
    select 1
      from (values ('proposed', 'confirmed'), ('proposed', 'rejected'), ('proposed', 'expired'))
        as edge (from_status, to_status)
     where edge.from_status = $1 and edge.to_status = $2
  )
$$;

-- ---------------------------------------------------------------------------------------------
-- Guards (the same parts as goal/0001's; `goal_changed_columns` is goal/0001's)
-- ---------------------------------------------------------------------------------------------

-- triggers: created `proposed` (an entry agent's proposal) or `active` (a person's); moves along an
-- edge only.
--   * Never changes: its creator and created_at.
--   * Final once deleted / discarded: nothing changes but `updated_at`. An ended one only moves to
--     deleted, nothing else changing with it.
--   * `pause_reason` does not change while paused. While it stays paused, who paused it changes
--     only by a workspace owner placing a hold (`paused_by_authority` owner) or lifting one (both
--     null).
--   * The conversation is written once.
--   * The revision in force only moves forward (and is a confirmed revision of this Trigger:
--     `triggers_revision_in_force` below, at commit).
create or replace function triggers_guard() returns trigger
language plpgsql as $$
declare
  changed text;
begin
  if tg_op = 'INSERT' then
    if new.status not in ('proposed', 'active') then
      raise exception 'triggers: a trigger is created proposed or active, not %', new.status;
    end if;
    return new;
  end if;
  changed := goal_changed_columns(to_jsonb(new), to_jsonb(old), array[
    'status', 'pause_reason', 'paused_by', 'paused_by_authority', 'revision', 'chat_id',
    'next_run_at', 'consecutive_failures', 'updated_at', 'ended_at']);
  if changed is not null then
    raise exception 'triggers: its creator and created_at never change (%)', changed;
  end if;
  if new.status is distinct from old.status
     and not trigger_transition_allowed(old.status, new.status) then
    raise exception 'triggers: illegal transition % -> %', old.status, new.status;
  end if;
  if old.status in ('ended', 'deleted', 'discarded') then
    changed := goal_changed_columns(to_jsonb(new), to_jsonb(old), array['updated_at', 'status']);
    if changed is not null then
      raise exception 'triggers: a % trigger is final; % cannot change', old.status, changed;
    end if;
    return new;
  end if;
  if old.status = 'paused' and new.status = 'paused' then
    if new.pause_reason is distinct from old.pause_reason then
      raise exception 'triggers: the pause reason is set by the transition into paused (% -> %)',
        old.pause_reason, new.pause_reason;
    end if;
    if (new.paused_by, new.paused_by_authority) is distinct from (old.paused_by, old.paused_by_authority)
       and new.paused_by is not null and new.paused_by_authority is distinct from 'owner' then
      raise exception 'triggers: while paused, only a workspace owner''s hold is placed or lifted';
    end if;
  end if;
  if old.chat_id is not null and new.chat_id is distinct from old.chat_id then
    raise exception 'triggers: its conversation is written once';
  end if;
  if new.revision is distinct from old.revision
     and (new.revision is null or new.revision < old.revision) then
    raise exception 'triggers: the revision in force never goes back (% -> %)',
      old.revision, new.revision;
  end if;
  return new;
end;
$$;

create or replace trigger triggers_guard
  before insert or update on triggers
  for each row execute function triggers_guard();

-- The revision in force is a confirmed revision of this Trigger, and none of its confirmed
-- revisions is newer — checked at commit, since a Trigger is written before its first revision (a
-- revision belongs to a Trigger) and a confirmed revision before the Trigger adopts it.
create or replace function triggers_revision_in_force() returns trigger
language plpgsql as $$
begin
  if new.revision is null then
    return null;
  end if;
  if not exists (
       select 1 from trigger_revisions r
        where r.workspace_id = new.workspace_id
          and r.trigger_id = new.id
          and r.revision = new.revision
          and r.status = 'confirmed'
     ) then
    raise exception 'triggers: revision % is not a confirmed revision of this trigger', new.revision;
  end if;
  return null;
end;
$$;

-- A constraint trigger cannot be created `or replace`.
drop trigger if exists triggers_revision_in_force on triggers;
create constraint trigger triggers_revision_in_force
  after insert or update of revision on triggers
  deferrable initially deferred
  for each row
  execute function triggers_revision_in_force();

-- trigger_revisions: created `confirmed` (a person's) or `proposed` (an entry agent's), numbered
-- one after its Trigger's last, for a Trigger that is not final; content never changes — only the
-- decision on a proposed one, once (`decided_at` with it). The Trigger's row is locked first (`for
-- no key update`), so two revisions written at once are numbered one after the other and a
-- revision and a final move of its Trigger are serialized.
create or replace function trigger_revisions_guard() returns trigger
language plpgsql as $$
declare
  trigger_status text;
  last_revision int;
  changed text;
begin
  if tg_op = 'INSERT' then
    if new.status not in ('proposed', 'confirmed') then
      raise exception 'trigger_revisions: a revision is created proposed or confirmed, not %', new.status;
    end if;
    select t.status into trigger_status
      from triggers t
     where t.workspace_id = new.workspace_id and t.id = new.trigger_id
       for no key update;
    if trigger_status in ('ended', 'deleted', 'discarded') then
      raise exception 'trigger_revisions: a % trigger takes no new revision', trigger_status;
    end if;
    select max(r.revision) into last_revision
      from trigger_revisions r
     where r.workspace_id = new.workspace_id and r.trigger_id = new.trigger_id;
    if new.revision <> coalesce(last_revision, 0) + 1 then
      raise exception 'trigger_revisions: revision % does not follow the last one (%)',
        new.revision, coalesce(last_revision::text, 'none');
    end if;
    return new;
  end if;
  changed := goal_changed_columns(to_jsonb(new), to_jsonb(old), array['status', 'decided_at']);
  if changed is not null then
    raise exception 'trigger_revisions: a revision''s content never changes (%)', changed;
  end if;
  if new.status is distinct from old.status then
    if not trigger_revision_transition_allowed(old.status, new.status) then
      raise exception 'trigger_revisions: illegal transition % -> %', old.status, new.status;
    end if;
  elsif new.decided_at is distinct from old.decided_at then
    raise exception 'trigger_revisions: a revision is decided once';
  end if;
  return new;
end;
$$;

create or replace trigger trigger_revisions_guard
  before insert or update on trigger_revisions
  for each row execute function trigger_revisions_guard();

-- A confirmed revision takes effect in the transaction that confirms it: by commit its Trigger's
-- revision in force has reached it. With `triggers_revision_in_force`, the revision in force is
-- always the latest confirmed one.
create or replace function trigger_revisions_adopted() returns trigger
language plpgsql as $$
begin
  if not exists (
       select 1 from triggers t
        where t.workspace_id = new.workspace_id
          and t.id = new.trigger_id
          and t.revision >= new.revision
     ) then
    raise exception 'trigger_revisions: revision % was confirmed, but its trigger did not adopt it in the same transaction',
      new.revision;
  end if;
  return null;
end;
$$;

drop trigger if exists trigger_revisions_adopted on trigger_revisions;
create constraint trigger trigger_revisions_adopted
  after insert or update of status on trigger_revisions
  deferrable initially deferred
  for each row
  when (new.status = 'confirmed')
  execute function trigger_revisions_adopted();
