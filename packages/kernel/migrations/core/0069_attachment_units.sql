-- module: core, version: 0069
--
-- 0069_attachment_units (C-005 AT4c; docs/attachment-parser-design-2026-12-11.md §3, §7.2, §7.3,
-- §9). Documents, tables and PDFs are read by the attachment parser, a service of their own; the
-- kernel keeps three more things about them:
--
--   attachment_units           a file's own divisions — a PDF's pages, a table's worksheets — each
--                              with the global lines it holds (`first_line`, `line_count`) and a
--                              worksheet's name. A projection of what was read, derived with the
--                              segments and released with them (I-AT7). A document has none of its
--                              own: Word's pages are layout, not in the file.
--   attachments.error_reason   why a file could not be read (`AttachmentErrorWire.reason`), only
--                              with `parse_failed`, so a person knows whether to save it again,
--                              split it or upload it later.
--   attachments.parse_attempts how many times the kernel handed this file to the parser (design
--                              7.2 items 2, 6, 7): counted before each hand-off, given back when the
--                              parser was not reached, kept when it was reached and gave no
--                              answer. A file handed out twice with no answer is not handed out
--                              again. The processing's own bookkeeping: never on the wire.
--
-- What must hold, beyond 0067's:
--
--   I-P5   a worksheet's name is its uploader's alone: `attachment_units` has the RLS of
--          `attachment_segments` (owner read and insert, forced), and a name is never written to
--          an error's location or the audit (the kernel writes a worksheet as `#<place>`).
--   units  written only by its uploader, to their own attachment while it is still `processing`
--          (the transaction that makes it ready), a `page` only of a PDF and a `sheet` only of a
--          table; a name exactly for a sheet, 1 to 255 characters (the parser's `sheetNameChars`)
--          with no control character. That units follow each other and cover every line is the
--          kernel's assertion in the same transaction (`processing.ts`), not a row's.
--   counts `parse_attempts` starts at 0, never goes below it, is counted only for a category the
--          parser reads, and changes only while the attachment stays `processing`; once it has
--          ended it is final with the rest (the guard below, 0067's rule extended).
--
-- `attachments_guard` and `attachments_release_content` are 0067's, redefined: the guard keeps the
-- two new columns final once an attachment ended and holds `parse_attempts` to its rules; the
-- release deletes the units with the segments.
--
-- Pure addition: code without this migration never reads the new table or columns. The workspace
-- purge finds `attachment_units` by its `workspace_id` column (`discoverWorkspaceScopedSchema`); its
-- foreign keys carry `workspace_id`; nothing references `users`. The stored-text scrub reads every
-- text column by the catalog, a worksheet's name among them.
-- Rolling back (docs/runbooks/release.md §6). The previous release never names the new table or
-- columns, and what it writes passes the redefined guard (a new row's `parse_attempts` is its
-- default 0; `parse_failed` without a reason is allowed), so code alone may roll back. To remove
-- the migration as well: `drop table attachment_units`, `alter table attachments drop column
-- parse_attempts, drop column error_reason`, then 0067's two functions as 0067 wrote them, then
-- `delete from schema_migrations where module = 'core' and version = 69`. What that loses: the worksheets and pages of ready documents (the previous release does not
-- read them: it has no parser), why failed files failed, and the hand-off counts of files still
-- processing (counted again from 0).
--
-- Cross-process bootstrap lock: the core module's key (core/0001).
select pg_advisory_xact_lock(7241000101);

-- ---------------------------------------------------------------------------------------------
-- attachments: why a file could not be read, and how often it was handed to the parser
-- ---------------------------------------------------------------------------------------------

alter table attachments
  add column if not exists error_reason text
    constraint attachments_error_reason_values
      check (error_reason in ('damaged', 'over_limit', 'timed_out', 'unavailable'))
    constraint attachments_reason_when_parse_failed
      check (error_reason is null or error_code = 'parse_failed');

alter table attachments
  add column if not exists parse_attempts integer not null default 0
    constraint attachments_parse_attempts_counted check (parse_attempts >= 0)
    constraint attachments_parse_attempts_for_parsed_categories
      check (parse_attempts = 0 or category in ('document', 'table', 'pdf'));

-- ---------------------------------------------------------------------------------------------
-- attachment_units: a PDF's pages, a table's worksheets. Read only by the attachment's uploader
-- (I-AT1, I-P5); its owner is repeated here so the policy needs no join.
-- ---------------------------------------------------------------------------------------------

create table if not exists attachment_units (
  workspace_id uuid not null,
  attachment_id uuid not null,
  -- From 1, in the file's order: a page's number, a worksheet's place among the ones read.
  ordinal integer not null check (ordinal >= 1),
  owner_id uuid not null,
  kind text not null check (kind in ('page', 'sheet')),
  -- A worksheet's name as the file writes it (content: I-P5).
  name text
    check (name is null or (char_length(name) between 1 and 255 and name !~ '[[:cntrl:]]')),
  -- The global line (from 1) the unit's first line is, and how many it holds: units follow each
  -- other, so a unit of 0 lines (an empty page or worksheet) starts where the next one does.
  first_line integer not null check (first_line >= 1),
  line_count integer not null check (line_count >= 0),
  primary key (workspace_id, attachment_id, ordinal),
  foreign key (workspace_id, attachment_id) references attachments (workspace_id, id),
  foreign key (workspace_id, owner_id) references principals (workspace_id, id),
  constraint attachment_units_name_for_sheets check ((name is not null) = (kind = 'sheet'))
);

-- ---------------------------------------------------------------------------------------------
-- Guard (0067's, extended): the two new columns are final once the attachment ended, and the
-- hand-off count starts at 0 and changes only while it stays processing.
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
    if new.parse_attempts <> 0 then
      raise exception 'attachments: a new attachment was handed to the parser 0 times, not %',
        new.parse_attempts;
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
    if row(new.status, new.stage, new.error_code, new.error_location, new.error_reason,
           new.summary, new.message_id, new.removed_at, new.removed_by, new.parse_attempts)
       is distinct from
       row(old.status, old.stage, old.error_code, old.error_location, old.error_reason,
           old.summary, old.message_id, old.removed_at, old.removed_by, old.parse_attempts) then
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
  -- Counted before a hand-off and given back when the parser was not reached — both while it
  -- stays processing. The transaction that ends it keeps the count as it is.
  if new.parse_attempts is distinct from old.parse_attempts
     and not (old.status = 'processing' and new.status = 'processing') then
    raise exception 'attachments: attachment % counts its hand-offs to the parser only while processing',
      old.id;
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

-- I-AT7 (0067's, extended): the move to a terminal status deletes what was read from it — its
-- segments and its units — and its content when no other live attachment of its uploader names
-- it. `security definer` for 0067's reasons: no role holds DELETE on these tables.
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
    delete from attachment_units u
     where u.workspace_id = new.workspace_id and u.attachment_id = new.id;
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

-- ---------------------------------------------------------------------------------------------
-- Row-level security: `attachment_segments`' policies, and a unit is written only while the
-- attachment is still processing, of the kind its category has.
-- ---------------------------------------------------------------------------------------------

alter table attachment_units enable row level security;
alter table attachment_units force row level security;

drop policy if exists attachment_units_owner_read on attachment_units;
create policy attachment_units_owner_read on attachment_units
  for select using (workspace_id = app_workspace() and owner_id = app_principal());
drop policy if exists attachment_units_owner_insert on attachment_units;
create policy attachment_units_owner_insert on attachment_units
  for insert with check (
    workspace_id = app_workspace()
    and owner_id = app_principal()
    and exists (
      select 1 from attachments a
       where a.workspace_id = attachment_units.workspace_id
         and a.id = attachment_units.attachment_id
         and a.uploaded_by = attachment_units.owner_id
         and a.status = 'processing'
         and a.category = case attachment_units.kind when 'page' then 'pdf' when 'sheet' then 'table' end));

-- No update, no delete: what was read never changes, and only `attachments_release_content`
-- deletes it.
grant select, insert on attachment_units to nexttime_app;
