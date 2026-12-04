-- module: linkage, version: 0004
--
-- CB7 (C-007; docs/console-backend-followup-design-2026-12-03.md §3): in-app notifications. One row
-- per (person, domain event that concerns them) — an ActionRequest waiting for their decision, their
-- own request decided, their Task failed, their goal completed, failed or paused, the workspace near
-- a daily budget. `application/linkage`'s outbox consumers write the rows in the transaction that
-- already writes the event's chat message and context item (`notifications.ts`); `list_notifications`
-- and `mark_notifications_read` are the only other readers and writers.
--
-- A notification is a pointer, never the source of truth: `subject_type` / `subject_id` name the
-- resource a reader opens (its own read decides what they see of it), and `data` holds a few closed
-- values to say what happened in one line. What must hold:
--
--   I-N1  only the recipient reads or changes a row — RLS on `recipient_id = app_principal()`, forced;
--         the producer writes under the recipient's own principal, so not even it can write a row
--         for anyone else;
--   I-N2  one row per recipient per source event — unique (workspace, recipient, outbox id), so an
--         event delivered twice (application/outbox/dispatcher.ts's own doc comment) writes once;
--   I-N3  no free text — `data` is a JSON object whose values the wire schema per kind holds to
--         enums, numbers and booleans (packages/shared/src/wire/notification.ts); nothing a gate, a
--         Worker or a person wrote is copied in, so nothing here needs redacting, now or later;
--   I-N4  a row is written once and only ever marked read: the trigger refuses any other change, and
--         `read_at` goes from null to a time once;
--   I-N5  the producer never notifies the person whose own act caused the change (their own pause,
--         their own decision, their own confirmation) — application code, not checkable here.
--
-- `created_at` is kept to whole milliseconds (default and CHECK): the keyset cursor carries it as an
-- ISO string, which holds milliseconds, so a page boundary never falls between two rows that would
-- compare equal in JavaScript and differ in Postgres.
--
-- `subject_id` is not a foreign key: it names a row of one of four tables (`action_requests`,
-- `tasks`, `goal_runs`, `workspaces`) depending on `subject_type`, and one column cannot reference
-- four tables (`tasks` is not even there yet when this module migrates: core < goal < governance <
-- linkage < llm-usage < task) — the same reason 0001 gives for `pending_context_items.subject_id`.
-- None of the four is ever deleted except by the workspace purge, which deletes the notifications
-- too, so a notification never names a row that is gone.
--
-- Pure addition: code without this migration never reads or writes the table. The workspace purge
-- finds it by its `workspace_id` column (`discoverWorkspaceScopedSchema`). Rolling back:
-- `drop table notifications`, `drop function notifications_guard()`, then
-- `delete from schema_migrations where module = 'linkage' and version = 4`.
--
-- Cross-process bootstrap lock: same `linkage`-module key as 0001–0003.
select pg_advisory_xact_lock(7241000601);

create table if not exists notifications (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  recipient_id uuid not null,
  kind text not null,
  subject_type text not null,
  subject_id uuid not null,
  data jsonb not null default '{}'::jsonb,
  -- The outbox row (`outbox.id`) this notification was produced from: I-N2's dedupe key.
  source_outbox_id bigint not null,
  created_at timestamptz not null default date_trunc('milliseconds', now()),
  read_at timestamptz,
  primary key (workspace_id, id),
  foreign key (workspace_id, recipient_id) references principals (workspace_id, id),
  constraint notifications_data_object check (jsonb_typeof(data) = 'object'),
  constraint notifications_created_ms check (created_at = date_trunc('milliseconds', created_at)),
  constraint notifications_read_after_created check (read_at is null or read_at >= created_at),
  -- Each kind has one subject type (packages/shared's NOTIFICATION_KIND_SUBJECT_TYPE); an unknown
  -- kind matches no branch and is refused.
  constraint notifications_kind_subject check (
    case kind
      when 'action_request_pending' then subject_type = 'action_request'
      when 'action_request_decided' then subject_type = 'action_request'
      when 'task_failed' then subject_type = 'task'
      when 'goal_completed' then subject_type = 'goal_run'
      when 'goal_failed' then subject_type = 'goal_run'
      when 'goal_paused' then subject_type = 'goal_run'
      when 'budget_warning' then subject_type = 'workspace'
      else false
    end
  )
);

create unique index if not exists notifications_dedupe_uidx
  on notifications (workspace_id, recipient_id, source_outbox_id);

-- `list_notifications`' page order: newest first, id breaking ties.
create index if not exists notifications_recipient_created_idx
  on notifications (workspace_id, recipient_id, created_at desc, id desc);

-- The unread count every `list_notifications` and `mark_notifications_read` answers with.
create index if not exists notifications_unread_idx
  on notifications (workspace_id, recipient_id)
  where read_at is null;

-- I-N4: written once, then only marked read, once. A read row's `read_at` stays the first time.
create or replace function notifications_guard() returns trigger
  language plpgsql
as $$
begin
  if new.workspace_id is distinct from old.workspace_id
     or new.id is distinct from old.id
     or new.recipient_id is distinct from old.recipient_id
     or new.kind is distinct from old.kind
     or new.subject_type is distinct from old.subject_type
     or new.subject_id is distinct from old.subject_id
     or new.data is distinct from old.data
     or new.source_outbox_id is distinct from old.source_outbox_id
     or new.created_at is distinct from old.created_at then
    raise exception 'notifications: a notification is only ever marked read (CB7 I-N4)';
  end if;
  if old.read_at is not null then
    raise exception 'notifications: notification % was read at % and stays read (CB7 I-N4)',
      old.id, old.read_at;
  end if;
  if new.read_at is null then
    raise exception 'notifications: an update marks notification % read (CB7 I-N4)', old.id;
  end if;
  return new;
end;
$$;

drop trigger if exists notifications_guard on notifications;
create trigger notifications_guard
  before update on notifications
  for each row execute function notifications_guard();

alter table notifications enable row level security;
alter table notifications force row level security;

drop policy if exists notifications_recipient_read on notifications;
create policy notifications_recipient_read on notifications
  for select using (workspace_id = app_workspace() and recipient_id = app_principal());
drop policy if exists notifications_recipient_insert on notifications;
create policy notifications_recipient_insert on notifications
  for insert with check (workspace_id = app_workspace() and recipient_id = app_principal());
drop policy if exists notifications_recipient_mark_read on notifications;
create policy notifications_recipient_mark_read on notifications
  for update
  using (workspace_id = app_workspace() and recipient_id = app_principal() and read_at is null)
  with check (workspace_id = app_workspace() and recipient_id = app_principal());

grant select, insert, update on notifications to nexttime_app;
