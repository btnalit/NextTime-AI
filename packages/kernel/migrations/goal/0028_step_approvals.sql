-- module: goal, version: 0028
--
-- 0028_step_approvals (GO19a-1, docs/procedure-steps-in-goals-design-2026-12-22.md §6, §7.3, §7.4,
-- §12): a step of a goal may be a checkpoint — a person answers a question before the steps that
-- depend on it start. A checkpoint of the plan, not a control: it approves no action (I-G14) and is
-- no evidence of the goal's outcome (I-G16).
--
--   `step_runs.kind` — what the step's entry in the revision that introduced it says: `worker` (an
--     entry that says none), `operation` or `approval`. Set by `step_runs_kind` on insert, whatever
--     the writer says, so the column and the plan cannot disagree; `step_runs_status_guard`
--     (goal/0025) refuses changing it, as any column it does not name.
--   `step_runs_waiting_reason_values`, `step_runs_failure_category_values` — an approval step waits
--     on `step_approval` and fails `not_approved`, and no other step does either.
--   `step_approvals` — one row per attempt of an approval step: what was asked, who may answer, until
--     when, and what became of it (`@nexttime/shared` `STEP_APPROVAL_TRANSITIONS`; every state but
--     `pending` is final).
--
-- The guards hold what `application/goal/step-approvals.ts` checks first (I-G15):
--   - a request is made for the attempt an approval step has just started, and says what the step's
--     plan entry says;
--   - it is approved or rejected only by an active person, before it expires, while its step waits on
--     it, resting on that person's own Decision of exactly this — and the Decision names the goal
--     (`decisions.goal_run_id`), so that it reads as the goal does. Who may: the requester alone
--     when the plan asks them; when it asks a gate's approvers, never the requester unless the plan
--     says they may. Whether a person holds that gate's scope is the capability's to check, at the
--     time of the decision (I14);
--   - it expires only once its time is up; nobody decided it;
--   - an approval step succeeds only on an approved request of its current attempt, and fails only on
--     a rejected or expired one. It never goes back to `running`.
--   - a pending request does not outlive its step's wait: whatever ends the step without an answer —
--     a revision, a cancelled goal — withdraws it. The application does it first, with its audit
--     record; the trigger is what holds when a release that does not know the table ends the step. It
--     writes as whoever ends the step, so it reaches a request they may read: the requester and an
--     owner, who alone end a goal's steps, always may.
--
-- Read by the goal's requester, a workspace owner, whoever decided the request, and the holders of a
-- grant on its gate. The row-level policy is the outer bound; which grant holders may decide, and so
-- read it, also depends on their role (`approverHasScope`), which the capabilities apply.
--
-- No backfill: no stored plan holds a step of another kind — no release before this one takes one —
-- so every existing step is `worker`, the column's default. `goal-invariant-checks.ts` reports a step
-- whose column and plan entry disagree.
--
-- Rolling back (docs/runbooks/release.md §6): code only, to v0.75.0 or later — an earlier release
-- cannot read a plan with such a step. That release never names the column or the table. A running
-- goal that reaches an approval step, or waits on one, pauses for its requester there; what it asked
-- stays pending, and may be cancelled or revised away (the request is then withdrawn by the trigger).
-- One still pending past its time expires with the first advance after the upgrade. To remove the
-- schema as well, with the kernel stopped and only while no plan holds such a step: undo task/0023
-- first (its trigger reads `step_runs.kind`, and without the column refuses every Task of a goal's
-- step), then `drop table step_approvals`, drop the triggers and functions this file creates, restore
-- `step_runs_waiting_reason_values` as in goal/0006 and `step_runs_failure_category_check` as in
-- goal/0001, `alter table step_runs drop column kind`, then `delete from schema_migrations where
-- module = 'goal' and version = 28`; that loses who approved what (the `step_approval.*` audit
-- records and the Decisions stay).
--
-- Runner ordering: `goal` sorts before `governance`. The functions below read `capability_grants`
-- and `decisions.goal_run_id` when they run, not when they are created.
-- Cross-process bootstrap lock: the goal module's key (goal/0001).
select pg_advisory_xact_lock(7241000701);

-- ---------------------------------------------------------------------------------------------
-- step_runs.kind
-- ---------------------------------------------------------------------------------------------

alter table step_runs add column if not exists kind text not null default 'worker';

alter table step_runs drop constraint if exists step_runs_kind_values;
alter table step_runs add constraint step_runs_kind_values
  check (kind in ('worker', 'operation', 'approval'));

-- A null reason or category passes both (goal/0001's `step_runs_waiting_reason` and
-- `step_runs_failure_category` say when there is one).
alter table step_runs drop constraint if exists step_runs_waiting_reason_values;
alter table step_runs add constraint step_runs_waiting_reason_values check (
  case kind
    when 'approval' then waiting_reason in ('step_approval')
    else waiting_reason in ('approval', 'reconcile', 'external', 'acceptance', 'acceptance_unavailable')
  end
);

alter table step_runs drop constraint if exists step_runs_failure_category_check;
alter table step_runs drop constraint if exists step_runs_failure_category_values;
alter table step_runs add constraint step_runs_failure_category_values check (
  case kind
    when 'approval' then failure_category in ('not_approved')
    else failure_category in ('transient', 'authority_lost', 'contract_violation',
                              'verification_failed', 'outcome_unknown', 'action_refused')
  end
);

create or replace function step_runs_kind() returns trigger
language plpgsql as $$
begin
  new.kind := coalesce((
    select entry ->> 'kind'
      from plan_revisions pr
     cross join lateral jsonb_array_elements(pr.plan -> 'steps') as entry
     where pr.workspace_id = new.workspace_id
       and pr.goal_run_id = new.goal_run_id
       and pr.revision = new.introduced_in_revision
       and entry ->> 'key' = new.step_key
     limit 1), 'worker');
  return new;
end;
$$;

drop trigger if exists step_runs_kind on step_runs;
create trigger step_runs_kind
  before insert on step_runs
  for each row execute function step_runs_kind();

-- ---------------------------------------------------------------------------------------------
-- step_approvals
-- ---------------------------------------------------------------------------------------------

create table if not exists step_approvals (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  goal_run_id uuid not null,
  step_run_id uuid not null,
  -- The attempt of the step this asks for: asking again is another attempt, another row.
  step_attempt int not null check (step_attempt >= 1),
  -- `@nexttime/shared` `STEP_APPROVAL_STATUS_VALUES`.
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'expired', 'withdrawn')),
  -- What the plan entry said when it was asked.
  prompt text not null,
  approver_kind text not null check (approver_kind in ('requester', 'gate')),
  gatekeeper_id uuid,
  requester_may_decide boolean not null,
  requester_id uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  decided_by uuid,
  decision_id uuid,
  -- The decider's words, as written; masked on every read.
  reject_reason text,
  -- What the decider saw when they decided (the digest of their own view of the card).
  card_digest text,
  settled_at timestamptz,
  primary key (workspace_id, id),
  unique (workspace_id, step_run_id, step_attempt),
  foreign key (workspace_id, goal_run_id, step_run_id)
    references step_runs (workspace_id, goal_run_id, id),
  foreign key (workspace_id, requester_id) references principals (workspace_id, id),
  foreign key (workspace_id, decided_by) references principals (workspace_id, id),
  foreign key (workspace_id, decision_id) references decisions (workspace_id, id),
  constraint step_approvals_approver check (
    case approver_kind
      when 'requester' then gatekeeper_id is null and requester_may_decide
      else gatekeeper_id is not null
    end
  ),
  constraint step_approvals_expires check (expires_at > created_at),
  constraint step_approvals_settled check ((status = 'pending') = (settled_at is null)),
  constraint step_approvals_decided check (
    case when status in ('approved', 'rejected')
      then decided_by is not null and decision_id is not null and card_digest is not null
      else decided_by is null and decision_id is null and card_digest is null
    end
  ),
  -- `MAX_GOAL_NOTE_CHARS`, the bound of every note on a goal.
  constraint step_approvals_reject_reason check (
    (status = 'rejected') = (reject_reason is not null)
    and (reject_reason is null or char_length(reject_reason) between 1 and 2000)
  )
);

-- What waits for somebody (`list_step_approvals`), and what a requester or a decider had.
create index if not exists step_approvals_pending_idx
  on step_approvals (workspace_id, expires_at) where status = 'pending';
create index if not exists step_approvals_goal_run_idx
  on step_approvals (workspace_id, goal_run_id, created_at);

-- Whether the caller may read a request at all — see the header.
create or replace function step_approval_readable(
  p_workspace_id uuid,
  p_requester_id uuid,
  p_decided_by uuid,
  p_gatekeeper_id uuid
) returns boolean
language plpgsql stable as $$
begin
  if app_principal() = p_requester_id or app_principal() = p_decided_by then
    return true;
  end if;
  if exists (
    select 1 from principals p
     where p.workspace_id = p_workspace_id and p.id = app_principal()
       and p.kind = 'human' and p.role = 'owner' and p.disabled_at is null) then
    return true;
  end if;
  return p_gatekeeper_id is not null and exists (
    select 1 from capability_grants cg
     where cg.workspace_id = p_workspace_id and cg.principal_id = app_principal()
       and cg.status = 'active' and (cg.expires_at is null or cg.expires_at > now())
       and cg.resource_type = 'gatekeeper'
       and (cg.resource_id is null or cg.resource_id = p_gatekeeper_id));
end;
$$;

grant execute on function step_approval_readable(uuid, uuid, uuid, uuid) to nexttime_app;

alter table step_approvals enable row level security;
drop policy if exists step_approvals_visibility on step_approvals;
create policy step_approvals_visibility on step_approvals
  for all
  using (
    workspace_id = app_workspace()
    and step_approval_readable(workspace_id, requester_id, decided_by, gatekeeper_id)
  )
  with check (workspace_id = app_workspace());

-- No delete grant: who approved what is part of the goal's history.
grant select, insert, update on step_approvals to nexttime_app;

create or replace function step_approval_transition_allowed(from_status text, to_status text)
returns boolean language sql immutable as $$
  select exists (
    select 1
      from (values
        ('pending', 'approved'),
        ('pending', 'rejected'),
        ('pending', 'expired'),
        ('pending', 'withdrawn')
      ) as edge (from_status, to_status)
     where edge.from_status = $1 and edge.to_status = $2
  )
$$;

create or replace function step_approvals_guard() returns trigger
language plpgsql as $$
declare
  step record;
  entry jsonb;
  requester uuid;
  changed text;
begin
  if tg_op = 'DELETE' then
    raise exception 'step_approvals: a request is never deleted';
  end if;

  select s.kind, s.status, s.waiting_reason, s.attempt_count, s.step_key, s.introduced_in_revision
    into step
    from step_runs s
   where s.workspace_id = new.workspace_id and s.id = new.step_run_id;

  if tg_op = 'INSERT' then
    if new.status <> 'pending' then
      raise exception 'step_approvals: a request is made pending, not %', new.status;
    end if;
    if step.kind is distinct from 'approval' then
      raise exception 'step_approvals: only an approval step asks for a person''s decision, not a % step', step.kind;
    end if;
    if step.status is distinct from 'running' or step.attempt_count is distinct from new.step_attempt then
      raise exception 'step_approvals: a request is made for the attempt its step has just started (step %, attempt %)',
        step.status, step.attempt_count;
    end if;
    select g.on_behalf_of into requester
      from goal_runs g
     where g.workspace_id = new.workspace_id and g.id = new.goal_run_id;
    if new.requester_id is distinct from requester then
      raise exception 'step_approvals: a request names the goal run''s requester';
    end if;
    select e into entry
      from plan_revisions pr
     cross join lateral jsonb_array_elements(pr.plan -> 'steps') as e
     where pr.workspace_id = new.workspace_id and pr.goal_run_id = new.goal_run_id
       and pr.revision = step.introduced_in_revision and e ->> 'key' = step.step_key;
    if new.prompt is distinct from entry ->> 'prompt'
       or new.approver_kind is distinct from entry #>> '{approver,kind}'
       or new.gatekeeper_id::text is distinct from lower(entry #>> '{approver,gatekeeperId}')
       or new.requester_may_decide is distinct from (
            entry #>> '{approver,kind}' = 'requester'
            or coalesce((entry #>> '{approver,requesterMayDecide}')::boolean, false)) then
      raise exception 'step_approvals: a request asks what its step''s plan entry says, of whom it says (I-G15)';
    end if;
    return new;
  end if;

  if old.status <> 'pending' then
    raise exception 'step_approvals: a settled request is final, and this one is % (I-G15)', old.status;
  end if;
  changed := goal_changed_columns(to_jsonb(new), to_jsonb(old), array[
    'status', 'decided_by', 'decision_id', 'reject_reason', 'card_digest', 'settled_at']);
  if changed is not null then
    raise exception 'step_approvals: what a request asks never changes (%)', changed;
  end if;
  if new.status = old.status then
    return new;
  end if;
  if not step_approval_transition_allowed(old.status, new.status) then
    raise exception 'step_approvals: illegal transition % -> %', old.status, new.status;
  end if;

  if new.status = 'expired' and clock_timestamp() < old.expires_at then
    raise exception 'step_approvals: a request expires at %, not before (I-G15)', old.expires_at;
  end if;
  if new.status in ('approved', 'rejected') then
    if clock_timestamp() >= old.expires_at then
      raise exception 'step_approvals: a request past its time is not decided (I-G15)';
    end if;
    if step.status is distinct from 'waiting' or step.attempt_count is distinct from old.step_attempt then
      raise exception 'step_approvals: a request is decided while its step waits on it, not % (I-G2)', step.status;
    end if;
    if not exists (
      select 1 from principals p
       where p.workspace_id = new.workspace_id and p.id = new.decided_by
         and p.kind = 'human' and p.disabled_at is null) then
      raise exception 'step_approvals: a request is decided by an active person of the workspace (I-G15)';
    end if;
    if new.decided_by = old.requester_id and not old.requester_may_decide then
      raise exception 'step_approvals: this request is not its requester''s to decide (I-G15)';
    end if;
    if old.approver_kind = 'requester' and new.decided_by <> old.requester_id then
      raise exception 'step_approvals: this request is its requester''s alone to decide (I-G15)';
    end if;
    if not exists (
      select 1 from decisions d
       where d.workspace_id = new.workspace_id and d.id = new.decision_id
         and d.decided_by = new.decided_by and d.goal_run_id = new.goal_run_id
         and d.status = case new.status when 'approved' then 'approved' else 'rejected' end
         and d.rationale ->> 'decision' = 'goal_step_approval'
         and d.rationale ->> 'stepApprovalId' = new.id::text) then
      raise exception 'step_approvals: % rests on the decider''s own Decision of this request, naming its goal run (I-G15)', new.status;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists step_approvals_guard on step_approvals;
create trigger step_approvals_guard
  before insert or update or delete on step_approvals
  for each row execute function step_approvals_guard();

-- ---------------------------------------------------------------------------------------------
-- An approval step moves with its request
-- ---------------------------------------------------------------------------------------------

create or replace function step_runs_approval_guard() returns trigger
language plpgsql as $$
declare
  asked text;
begin
  if new.kind <> 'approval' or new.status = old.status then
    return new;
  end if;
  select a.status into asked
    from step_approvals a
   where a.workspace_id = new.workspace_id and a.step_run_id = new.id
     and a.step_attempt = new.attempt_count;
  if new.status = 'waiting' and asked is distinct from 'pending' then
    raise exception 'step_runs: an approval step waits on a pending request of its attempt, not on % (I-G15)',
      coalesce(asked, 'none');
  end if;
  if new.status = 'succeeded' and (old.status <> 'waiting' or asked is distinct from 'approved') then
    raise exception 'step_runs: an approval step succeeds only once a person approved, from waiting, not % (I-G15)',
      coalesce(asked, 'none');
  end if;
  if new.status = 'failed'
     and (old.status <> 'waiting' or asked is null or asked not in ('rejected', 'expired')) then
    raise exception 'step_runs: an approval step fails only on a rejected or expired request, from waiting, not % (I-G15)',
      coalesce(asked, 'none');
  end if;
  if new.status = 'running' and old.status = 'waiting' then
    raise exception 'step_runs: an approval step does not go back to running';
  end if;
  return new;
end;
$$;

drop trigger if exists step_runs_approval_guard on step_runs;
create trigger step_runs_approval_guard
  before update on step_runs
  for each row execute function step_runs_approval_guard();

create or replace function step_runs_withdraw_approval() returns trigger
language plpgsql as $$
begin
  update step_approvals
     set status = 'withdrawn', settled_at = clock_timestamp()
   where workspace_id = new.workspace_id and step_run_id = new.id and status = 'pending';
  return null;
end;
$$;

drop trigger if exists step_runs_withdraw_approval on step_runs;
create trigger step_runs_withdraw_approval
  after update on step_runs
  for each row
  when (old.kind = 'approval' and old.status = 'waiting' and new.status <> 'waiting')
  execute function step_runs_withdraw_approval();
