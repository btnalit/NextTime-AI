-- module: goal, version: 0027
--
-- 0027_goal_refutations (RS3, docs/goal-refutation-design-2026-12-23.md): the requester says, after
-- a goal ended `achieved`, that it was not. The goal keeps the outcome it ended with — a historical
-- fact, `completed` is final (I-G5) — and this row stands beside it: who said so, when, the cause
-- they chose and their reason. What reads goals as "this worked" (precedents, attainment figures)
-- goes through the refutation in force; everything else shows the outcome as it was.
--
--   `goal_refutations` — one row per refutation, written by `application/goal/refutations.ts` and
--   never deleted. In force until withdrawn (`withdrawn_at` null); withdrawing stamps the same row
--   once and is final. A goal has at most one in force (`goal_refutations_live_uidx`); after a
--   withdrawal another may be given, a row of its own.
--
-- The guard holds what the capabilities check first:
--   I-G17 — a refutation is of a GoalRun that is `completed` and `achieved`. It never touches
--     `goal_runs`, whose own guard is unchanged.
--   I-G18 — it is given by the goal's requester (`goal_runs.on_behalf_of`), a person of the
--     workspace, and withdrawn by whoever gave it.
--   I-G19 — what was given never changes, a row is never deleted, and it is withdrawn once.
--
-- No backfill: a goal without a row was not refuted.
--
-- Rolling back (docs/runbooks/release.md §6): code only. A release without this migration neither
-- reads nor writes the table, so a refuted goal reads as it ended — a positive precedent, achieved
-- in the statistics — until the release carrying it is applied again; nothing is lost. The foreign
-- keys point at `goal_runs` and `principals` only and nothing points here, so purging a workspace
-- orders it before them. To remove the schema as well: `drop table goal_refutations`,
-- `drop function goal_refutations_guard()`, and
-- `delete from schema_migrations where module = 'goal' and version = 27`; that loses what was said
-- (the `goal_run.refute` audit records stay).
--
-- Cross-process bootstrap lock: the goal module's key (goal/0001).
select pg_advisory_xact_lock(7241000701);

create table if not exists goal_refutations (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  goal_run_id uuid not null,
  -- `@nexttime/shared` `GOAL_REFUTATION_CAUSE_VALUES`.
  cause text not null,
  -- The requester's words, as written; masked on every read, like the goal's statement.
  reason text not null,
  given_by uuid not null,
  given_at timestamptz not null default now(),
  withdrawn_by uuid,
  withdrawn_at timestamptz,
  withdrawal_note text,
  primary key (workspace_id, id),
  foreign key (workspace_id, goal_run_id) references goal_runs (workspace_id, id),
  foreign key (workspace_id, given_by) references principals (workspace_id, id),
  foreign key (workspace_id, withdrawn_by) references principals (workspace_id, id),
  constraint goal_refutations_cause
    check (cause in ('wrong_at_completion', 'surfaced_later', 'not_by_this_run')),
  -- `MAX_GOAL_NOTE_CHARS`, the bound of every note on a goal.
  constraint goal_refutations_reason check (char_length(reason) between 1 and 2000),
  constraint goal_refutations_withdrawal check (
    (withdrawn_by is null) = (withdrawn_at is null)
    and (withdrawal_note is null
         or (withdrawn_at is not null and char_length(withdrawal_note) between 1 and 2000)))
);

-- I-G19: at most one refutation of a goal in force — and the lookup of every read that goes
-- through it, which therefore never multiplies a goal's row.
create unique index if not exists goal_refutations_live_uidx
  on goal_refutations (workspace_id, goal_run_id) where withdrawn_at is null;

-- A goal's whole history, oldest first (`get_goal`).
create index if not exists goal_refutations_goal_run_idx
  on goal_refutations (workspace_id, goal_run_id, given_at);

alter table goal_refutations enable row level security;
drop policy if exists goal_refutations_workspace_isolation on goal_refutations;
create policy goal_refutations_workspace_isolation on goal_refutations
  for all
  using (workspace_id = app_workspace())
  with check (workspace_id = app_workspace());

-- No delete grant: a refutation is part of the goal's history.
grant select, insert, update on goal_refutations to nexttime_app;

create or replace function goal_refutations_guard() returns trigger
language plpgsql as $$
declare
  goal record;
begin
  if tg_op = 'DELETE' then
    raise exception 'goal_refutations: a refutation is never deleted, only withdrawn (I-G19)';
  end if;

  if tg_op = 'INSERT' then
    if new.withdrawn_at is not null then
      raise exception 'goal_refutations: a refutation is in force when given (I-G19)';
    end if;
    select g.status, g.outcome, g.on_behalf_of into goal
      from goal_runs g
     where g.workspace_id = new.workspace_id and g.id = new.goal_run_id;
    if goal.status is distinct from 'completed' or goal.outcome is distinct from 'achieved' then
      raise exception 'goal_refutations: only a goal run completed as achieved is refuted (I-G17)';
    end if;
    if new.given_by is distinct from goal.on_behalf_of then
      raise exception 'goal_refutations: only the requester refutes a goal run''s outcome (I-G18)';
    end if;
    if not exists (
      select 1 from principals p
       where p.workspace_id = new.workspace_id and p.id = new.given_by
         and p.kind = 'human' and p.disabled_at is null) then
      raise exception 'goal_refutations: a refutation is given by a person of the workspace (I-G18)';
    end if;
    return new;
  end if;

  if (new.workspace_id, new.id, new.goal_run_id, new.cause, new.reason, new.given_by, new.given_at)
     is distinct from
     (old.workspace_id, old.id, old.goal_run_id, old.cause, old.reason, old.given_by, old.given_at)
  then
    raise exception 'goal_refutations: what a refutation says never changes (I-G19)';
  end if;
  if old.withdrawn_at is not null then
    raise exception 'goal_refutations: a refutation is withdrawn once (I-G19)';
  end if;
  if new.withdrawn_by is distinct from old.given_by then
    raise exception 'goal_refutations: a refutation is withdrawn by whoever gave it (I-G18)';
  end if;
  return new;
end;
$$;

drop trigger if exists goal_refutations_guard on goal_refutations;
create trigger goal_refutations_guard
  before insert or update or delete on goal_refutations
  for each row execute function goal_refutations_guard();
