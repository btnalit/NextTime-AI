-- module: goal, version: 0024
--
-- 0024_trigger_proposals (C-006 TR3c: docs/console-backend-followup-design-2026-12-03.md §5.5,
-- §5.12, the TR3c row of §7.2's acceptance). An entry agent proposes a scheduled task (Trigger) for
-- its person, or a change to one of theirs (`propose_trigger`): a revision `proposed` by
-- `entry_agent`, which waits for that person until it expires (goal/0021 holds its shape). This
-- migration holds what a proposal may not become:
--
--   1. `trigger_revisions_one_waiting`: a Trigger has at most one proposal waiting — a second one
--      while the first waits is refused (`application/trigger` answers it 409
--      `trigger_proposal_pending` first).
--   2. `trigger_revisions_guard` (goal/0021) gains one check, nothing else changed: a person's
--      revision is not written while a proposal of the same Trigger waits. A proposal is a whole
--      definition written against the revision in force when it was made; once the person writes
--      a newer one, confirming it would silently undo their change. The kernel marks the waiting
--      proposal `expired` first (`update_trigger`, `delete_trigger`), in the same transaction.
--   3. `trigger_revisions_adopted` (goal/0021): a confirmed revision is adopted as the revision in
--      force by the end of its transaction — `=`, not `>=`. With `>=`, a proposal older than the
--      revision in force could be marked confirmed and never take effect; now it cannot be
--      confirmed at all.
--   4. `trigger_revisions_turned_down`: a proposal turned down or expired before its Trigger was
--      ever in force leaves that Trigger discarded by the end of the transaction — a `proposed`
--      Trigger with nothing left waiting would sit forever, never firing, never final.
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release writes no proposal
-- (`propose_trigger` answers 501 there), and every revision it writes holds 2 and 3: a person's
-- revision with none waiting, adopted in its transaction. Proposals this release made stay as rows;
-- before rolling back, decide or expire the waiting ones (§6 row), or the previous release's
-- `update_trigger` on such a Trigger is refused by 2.
--
-- Cross-process bootstrap lock: the goal module's key, as goal/0001–0023.
select pg_advisory_xact_lock(7241000701);

-- 1. At most one proposal waiting per Trigger.
create unique index if not exists trigger_revisions_one_waiting
  on trigger_revisions (workspace_id, trigger_id)
  where status = 'proposed';

-- 2. goal/0021's guard, with the one check above added on INSERT.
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
    -- goal/0024: a person's revision supersedes a proposal only once that proposal is decided.
    if new.status = 'confirmed' and exists (
         select 1 from trigger_revisions r
          where r.workspace_id = new.workspace_id
            and r.trigger_id = new.trigger_id
            and r.status = 'proposed'
       ) then
      raise exception 'trigger_revisions: revision % is written while a proposal of this trigger still waits; decide or expire it first',
        new.revision;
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

-- 3. A confirmed revision is the revision in force at commit — exactly.
create or replace function trigger_revisions_adopted() returns trigger
language plpgsql as $$
begin
  if not exists (
       select 1 from triggers t
        where t.workspace_id = new.workspace_id
          and t.id = new.trigger_id
          and t.revision = new.revision
     ) then
    raise exception 'trigger_revisions: revision % was confirmed, but its trigger did not adopt it in the same transaction',
      new.revision;
  end if;
  return null;
end;
$$;

-- 4. A proposal turned down or expired before its Trigger was in force discards that Trigger.
create or replace function trigger_revisions_turned_down() returns trigger
language plpgsql as $$
begin
  if exists (
       select 1 from triggers t
        where t.workspace_id = new.workspace_id
          and t.id = new.trigger_id
          and t.revision is null
          and t.status <> 'discarded'
     ) then
    raise exception 'trigger_revisions: revision % was %, but its trigger, never in force, was not discarded in the same transaction',
      new.revision, new.status;
  end if;
  return null;
end;
$$;

-- A constraint trigger cannot be created `or replace`.
drop trigger if exists trigger_revisions_turned_down on trigger_revisions;
create constraint trigger trigger_revisions_turned_down
  after update of status on trigger_revisions
  deferrable initially deferred
  for each row
  when (new.status in ('rejected', 'expired'))
  execute function trigger_revisions_turned_down();
