-- module: core, version: 0067
--
-- 0067_attachments (C-005 AT1; docs/console-backend-followup-design-2026-12-03.md §4.3–§4.6, §4.12,
-- AT1 notes). A file a person puts into their own Chat: its metadata (`attachments`), its bytes
-- (`attachment_contents`) and the text read from it (`attachment_segments`, written from AT2) in
-- three tables, so a list never touches content (§4.6). What must hold:
--
--   I-AT1  the content is its uploader's alone — `attachment_contents` and `attachment_segments`
--          carry their owner and are readable and writable only under that principal (RLS on
--          `owner_id = app_principal()`, forced). A Handle call runs as its `on_behalf_of`, so a
--          person's agent reads what its person may and nobody else's. A workspace owner sees the
--          metadata of every attachment and may remove one; never its content.
--   I-AT2  the same content is stored once per uploader: `attachment_contents` is keyed by
--          (workspace, owner, SHA-256 of the bytes), and every attachment row names its content by
--          the same three. Not once per workspace: a member could otherwise tell whether someone
--          else holds a file from whether uploading it grows the workspace's used bytes.
--   I-AT3  only `ready` is readable; the edges are the Attachment machine of `@nexttime/shared`
--          (`attachment_transition_allowed`, compared pair by pair in
--          application/attachment/attachment-schema.integration.test.ts).
--   I-AT7  leaving `processing` or `ready` for a terminal status deletes the text read from it and,
--          when no other live attachment of the same owner names it, the content — in the same
--          transaction, by this table's own trigger (`attachments_release_content`), so no path can
--          end an attachment and keep its bytes.
--   I-AT10 the bytes held count against the workspace's quota (`attachment.storage_bytes`):
--          `attachment_workspace_bytes`, read by the upload under the workspace's attachment lock.
--
-- The workspace's attachment lock, `pg_advisory_xact_lock(hashtext('attachment:' || workspace))`,
-- serializes every write that adds or releases content in one workspace: the upload takes it before
-- it looks for the content and counts the bytes held; `attachments_release_content` takes it before
-- it decides whether any live attachment still names the content.
--
-- `created_at` is kept to whole milliseconds (default and CHECK), as linkage 0004's: the keyset
-- cursor carries it as an ISO string.
--
-- Pure addition: code without this migration never reads or writes the tables. The workspace purge
-- finds them by their `workspace_id` column (`discoverWorkspaceScopedSchema`); every foreign key
-- carries `workspace_id`. Nothing references `users`, so `purge_user` / `merge_user` are unchanged.
-- Rolling back (docs/runbooks/release.md §6): `drop table attachment_segments, attachment_contents,
-- attachments`, then the functions below; the previous release has no attachment code to strand.
-- What that loses is every stored attachment: a restore from the backup taken before the upgrade
-- is the only way back to them.
--
-- Cross-process bootstrap lock: the core module's key (core/0001).
select pg_advisory_xact_lock(7241000101);

-- ---------------------------------------------------------------------------------------------
-- attachments: what a list and every read return (`AttachmentWire`), and the name of its content.
-- ---------------------------------------------------------------------------------------------

create table if not exists attachments (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  chat_id uuid not null,
  uploaded_by uuid not null,
  filename text not null
    check (char_length(filename) between 1 and 255 and filename !~ '[[:cntrl:]/\\]'),
  category text not null check (category in ('text', 'image', 'document', 'table', 'pdf')),
  media_type text not null check (char_length(media_type) between 1 and 100),
  size_bytes bigint not null check (size_bytes >= 0),
  -- SHA-256 of the bytes, lower-case hex: names the content row; never on the wire (I-AT2).
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  status text not null
    check (status in ('processing', 'ready', 'rejected', 'failed', 'removed', 'expired')),
  stage text check (stage in ('screening', 'parsing')),
  error_code text
    check (error_code in
      ('credential_suspected', 'evaluation_content_withheld', 'encrypted', 'parse_failed')),
  error_location jsonb,
  summary jsonb,
  message_id uuid,
  created_at timestamptz not null default date_trunc('milliseconds', now())
    check (created_at = date_trunc('milliseconds', created_at)),
  updated_at timestamptz not null default now(),
  removed_at timestamptz,
  removed_by uuid,
  primary key (workspace_id, id),
  foreign key (workspace_id, chat_id) references chats (workspace_id, id),
  foreign key (workspace_id, uploaded_by) references principals (workspace_id, id),
  foreign key (workspace_id, removed_by) references principals (workspace_id, id),
  foreign key (workspace_id, message_id) references chat_messages (workspace_id, id),
  -- The shape `AttachmentWireSchema` holds the wire to (`wire/attachment.ts`), held here too.
  constraint attachments_stage_while_processing
    check ((stage is not null) = (status = 'processing')),
  constraint attachments_error_when_refused
    check ((error_code is not null) = (status in ('rejected', 'failed'))),
  constraint attachments_parse_failed_when_failed
    check (error_code is null or (status = 'failed') = (error_code = 'parse_failed')),
  constraint attachments_location_for_credentials
    check (error_location is null or error_code = 'credential_suspected'),
  constraint attachments_summary_once_read
    check ((status <> 'ready' or summary is not null)
       and (summary is null or status in ('ready', 'removed', 'expired'))),
  constraint attachments_message_once_ready
    check (message_id is null or status in ('ready', 'removed', 'expired')),
  constraint attachments_removed_at_when_ended
    check ((removed_at is not null) = (status in ('removed', 'expired'))),
  constraint attachments_removed_by_when_removed
    check ((removed_by is not null) = (status = 'removed'))
);

-- A Chat's attachments, oldest first (`list_chat_attachments` keyset).
create index if not exists attachments_chat_created
  on attachments (workspace_id, chat_id, created_at, id);
-- An owner's live attachments naming one content (upload's duplicate check, the release).
create index if not exists attachments_owner_content
  on attachments (workspace_id, uploaded_by, fingerprint)
  where status in ('processing', 'ready');
-- The retention sweep's candidates.
create index if not exists attachments_ready_chat
  on attachments (chat_id) where status = 'ready';

-- ---------------------------------------------------------------------------------------------
-- attachment_contents: the bytes, once per (owner, content). Read only by the owner (I-AT1).
-- ---------------------------------------------------------------------------------------------

create table if not exists attachment_contents (
  workspace_id uuid not null,
  owner_id uuid not null,
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  size_bytes bigint not null check (size_bytes >= 0),
  bytes bytea not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, owner_id, fingerprint),
  foreign key (workspace_id, owner_id) references principals (workspace_id, id),
  constraint attachment_contents_size check (octet_length(bytes) = size_bytes)
);

-- ---------------------------------------------------------------------------------------------
-- attachment_segments: the text read from an attachment, cut by locator (AT2 writes it). Read
-- only by the attachment's uploader (I-AT1); its owner is repeated here so the policy needs no join.
-- ---------------------------------------------------------------------------------------------

create table if not exists attachment_segments (
  workspace_id uuid not null,
  attachment_id uuid not null,
  seq integer not null check (seq >= 0),
  owner_id uuid not null,
  locator jsonb not null,
  text text not null,
  primary key (workspace_id, attachment_id, seq),
  foreign key (workspace_id, attachment_id) references attachments (workspace_id, id),
  foreign key (workspace_id, owner_id) references principals (workspace_id, id)
);

-- ---------------------------------------------------------------------------------------------
-- Transition table (packages/shared transitions.ts ATTACHMENT_EDGES)
-- ---------------------------------------------------------------------------------------------

create or replace function attachment_transition_allowed(from_status text, to_status text)
returns boolean language sql immutable as $$
  select exists (
    select 1
      from (values
        ('processing', 'ready'),
        ('processing', 'rejected'),
        ('processing', 'failed'),
        ('ready', 'removed'),
        ('ready', 'expired')
      ) as edge (from_status, to_status)
     where edge.from_status = $1 and edge.to_status = $2
  )
$$;

-- ---------------------------------------------------------------------------------------------
-- Guard: created `processing` while being screened; moves along an edge only.
--   * Never changes: which Chat, who uploaded it, its name, category, media type, size, content
--     and when it was created.
--   * Changed by its uploader; anyone else only removes it while it is ready.
--   * Final once rejected, failed, removed or expired: nothing changes but `updated_at`.
--   * While processing, the stage only moves forward (screening → parsing).
--   * What reading it found is written once, by the move to `ready`, and kept.
--   * The message that carries it is written once, while it is `ready`.
-- ---------------------------------------------------------------------------------------------

create or replace function attachments_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'processing' or new.stage is distinct from 'screening' then
      raise exception 'attachments: an attachment is created processing (screening), not % (%)',
        new.status, new.stage;
    end if;
    if new.message_id is not null or new.removed_at is not null then
      raise exception 'attachments: a new attachment is carried by no message and not removed';
    end if;
    return new;
  end if;
  new.updated_at := now();
  if new.workspace_id is distinct from old.workspace_id
     or new.id is distinct from old.id
     or new.chat_id is distinct from old.chat_id
     or new.uploaded_by is distinct from old.uploaded_by
     or new.filename is distinct from old.filename
     or new.category is distinct from old.category
     or new.media_type is distinct from old.media_type
     or new.size_bytes is distinct from old.size_bytes
     or new.fingerprint is distinct from old.fingerprint
     or new.created_at is distinct from old.created_at then
    raise exception 'attachments: attachment % keeps its Chat, uploader, file and creation time',
      old.id;
  end if;
  -- Only its uploader moves it (sending it, the platform's processing and the retention sweep all
  -- run as them); anyone else — a workspace owner, as the change policy lets them — only removes a
  -- ready one, as themselves, and changes nothing else with it. A path with no principal is the
  -- kernel's own login outside RLS (the application role without one passes no change policy).
  if app_principal() is not null and app_principal() <> old.uploaded_by
     and not (old.status = 'ready' and new.status = 'removed'
              and new.removed_by is not distinct from app_principal()
              and new.message_id is not distinct from old.message_id) then
    raise exception 'attachments: only its uploader changes attachment %; anyone else only removes it',
      old.id;
  end if;
  if old.status in ('rejected', 'failed', 'removed', 'expired') then
    if row(new.status, new.stage, new.error_code, new.error_location, new.summary, new.message_id,
           new.removed_at, new.removed_by)
       is distinct from
       row(old.status, old.stage, old.error_code, old.error_location, old.summary, old.message_id,
           old.removed_at, old.removed_by) then
      raise exception 'attachments: attachment % is % and final', old.id, old.status;
    end if;
    return new;
  end if;
  if new.status is distinct from old.status
     and not attachment_transition_allowed(old.status, new.status) then
    raise exception 'attachments: illegal transition % -> %', old.status, new.status;
  end if;
  if old.status = 'processing' and new.status = 'processing'
     and old.stage = 'parsing' and new.stage = 'screening' then
    raise exception 'attachments: attachment % was screened already', old.id;
  end if;
  if old.summary is not null and new.summary is distinct from old.summary then
    raise exception 'attachments: what reading attachment % found is written once', old.id;
  end if;
  if old.message_id is not null and new.message_id is distinct from old.message_id then
    raise exception 'attachments: attachment % is carried by one message', old.id;
  end if;
  if old.message_id is null and new.message_id is not null and old.status <> 'ready' then
    raise exception 'attachments: only a ready attachment is carried by a message (%)', old.status;
  end if;
  return new;
end;
$$;

drop trigger if exists attachments_guard on attachments;
create trigger attachments_guard
  before insert or update on attachments
  for each row execute function attachments_guard();

-- I-AT7: the move to a terminal status deletes what was read from it and its content (when no
-- other live attachment of its uploader names that content). `security definer`: a workspace owner
-- removing someone else's attachment may neither read nor delete that person's content rows
-- themselves (I-AT1: no role holds DELETE on either table), and neither may the platform's sweep
-- under a person; the function's owner — the login role that ran this migration, which bypasses
-- row level security, as governance 0038's definer reads of forced tables rely on — may. Its own
-- statements only ever delete, and only the rows of the attachment being moved.
create or replace function attachments_release_content() returns trigger
language plpgsql security definer
set search_path = public, pg_temp
as $$
begin
  if new.status in ('rejected', 'failed', 'removed', 'expired')
     and old.status in ('processing', 'ready') then
    perform pg_advisory_xact_lock(hashtext('attachment:' || new.workspace_id::text));
    delete from attachment_segments s
     where s.workspace_id = new.workspace_id and s.attachment_id = new.id;
    delete from attachment_contents c
     where c.workspace_id = new.workspace_id
       and c.owner_id = new.uploaded_by
       and c.fingerprint = new.fingerprint
       and not exists (
         select 1 from attachments a
          where a.workspace_id = new.workspace_id
            and a.uploaded_by = new.uploaded_by
            and a.fingerprint = new.fingerprint
            and a.id <> new.id
            and a.status in ('processing', 'ready'));
  end if;
  return null;
end;
$$;

drop trigger if exists attachments_release_content on attachments;
create trigger attachments_release_content
  after update of status on attachments
  for each row execute function attachments_release_content();

-- Who may read an attachment's metadata: its uploader; anyone who may read its Chat (a
-- workspace-visible Chat, or one's own); and a workspace owner, every Chat's (§4.12 "谁能做什么").
-- `security definer`: `chats` hides a private Chat from everyone but its owner, workspace owners
-- included, and this answers for one Chat without showing it. False for a Chat that is not there,
-- and for another workspace's (an RLS predicate never raises: core 0042's rule).
create or replace function attachment_chat_readable(p_workspace_id uuid, p_chat_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $$
  select p_workspace_id = app_workspace()
     and exists (
       select 1 from chats c
        where c.workspace_id = p_workspace_id
          and c.id = p_chat_id
          and (c.visibility = 'workspace'
            or c.owner_principal_id = app_principal()
            or exists (
              select 1 from principals p
               where p.workspace_id = p_workspace_id
                 and p.id = app_principal()
                 and p.role = 'owner')))
$$;

grant execute on function attachment_chat_readable(uuid, uuid) to nexttime_app;

-- I-AT10: the bytes the workspace's attachments hold — every stored content once, whoever's it is
-- (the quota is the workspace's). `security definer`, since each person reads their own content
-- rows only; it answers a sum and nothing about any one row, and only for the transaction's own
-- workspace (core 0042's rule for definer helpers: another workspace raises 42501).
create or replace function attachment_workspace_bytes(p_workspace_id uuid)
returns bigint
language plpgsql stable security definer
set search_path = public, pg_temp
as $$
begin
  if p_workspace_id is distinct from app_workspace() then
    raise exception 'attachment_workspace_bytes: workspace % is not this transaction''s',
      p_workspace_id using errcode = '42501';
  end if;
  return (select coalesce(sum(c.size_bytes), 0)::bigint
            from attachment_contents c
           where c.workspace_id = p_workspace_id);
end;
$$;

grant execute on function attachment_workspace_bytes(uuid) to nexttime_app;

-- ---------------------------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------------------------

alter table attachments enable row level security;
alter table attachments force row level security;

drop policy if exists attachments_read on attachments;
create policy attachments_read on attachments
  for select using (
    workspace_id = app_workspace()
    and (uploaded_by = app_principal() or attachment_chat_readable(workspace_id, chat_id)));
-- An upload is its own, into a Chat of its own.
drop policy if exists attachments_upload on attachments;
create policy attachments_upload on attachments
  for insert with check (
    workspace_id = app_workspace()
    and uploaded_by = app_principal()
    and exists (
      select 1 from chats c
       where c.workspace_id = attachments.workspace_id
         and c.id = attachments.chat_id
         and c.owner_principal_id = app_principal()));
-- A change is its uploader's (sending it, the platform's processing under them) or a workspace
-- owner's (removing it); the retention sweep runs as the uploader.
drop policy if exists attachments_change on attachments;
create policy attachments_change on attachments
  for update
  using (
    workspace_id = app_workspace()
    and (uploaded_by = app_principal()
      or exists (
        select 1 from principals p
         where p.workspace_id = attachments.workspace_id
           and p.id = app_principal()
           and p.role = 'owner')))
  with check (workspace_id = app_workspace());

grant select, insert, update on attachments to nexttime_app;

alter table attachment_contents enable row level security;
alter table attachment_contents force row level security;

drop policy if exists attachment_contents_owner_read on attachment_contents;
create policy attachment_contents_owner_read on attachment_contents
  for select using (workspace_id = app_workspace() and owner_id = app_principal());
drop policy if exists attachment_contents_owner_insert on attachment_contents;
create policy attachment_contents_owner_insert on attachment_contents
  for insert with check (workspace_id = app_workspace() and owner_id = app_principal());

-- No update, no delete: content never changes, and only `attachments_release_content` deletes it.
grant select, insert on attachment_contents to nexttime_app;

alter table attachment_segments enable row level security;
alter table attachment_segments force row level security;

drop policy if exists attachment_segments_owner_read on attachment_segments;
create policy attachment_segments_owner_read on attachment_segments
  for select using (workspace_id = app_workspace() and owner_id = app_principal());
drop policy if exists attachment_segments_owner_insert on attachment_segments;
create policy attachment_segments_owner_insert on attachment_segments
  for insert with check (
    workspace_id = app_workspace()
    and owner_id = app_principal()
    and exists (
      select 1 from attachments a
       where a.workspace_id = attachment_segments.workspace_id
         and a.id = attachment_segments.attachment_id
         and a.uploaded_by = attachment_segments.owner_id));

grant select, insert on attachment_segments to nexttime_app;
