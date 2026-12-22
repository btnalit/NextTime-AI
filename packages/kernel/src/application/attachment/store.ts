import type {
  AttachmentCategory,
  AttachmentErrorWire,
  AttachmentFailureReason,
  AttachmentStage,
  AttachmentStatus,
  AttachmentSummaryWire,
  AttachmentWire,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { shownFreeText } from '../../governance/redaction/index.js';
import type { AttachmentUnit } from './units.js';

/**
 * application/attachment/store (C-005 AT1): the rows of core 0067 — `attachments` (metadata),
 * `attachment_contents` (bytes, once per uploader and content) — and the one projection of a row
 * every read, the upload's answer and the `chat.attachment` push share (`toAttachmentWire`), so a
 * push carries exactly what a read returns. The fingerprint stays here: no wire shape carries it.
 */

export const ATTACHMENT_COLUMNS = `id, chat_id, uploaded_by, filename, category, media_type,
  size_bytes, fingerprint, status, stage, error_code, error_location, error_reason, summary,
  message_id, created_at, removed_at, removed_by, parse_attempts`;

export interface AttachmentDbRow {
  id: string;
  chat_id: string;
  uploaded_by: string;
  filename: string;
  category: AttachmentCategory;
  media_type: string;
  size_bytes: string | number;
  fingerprint: string;
  status: AttachmentStatus;
  stage: AttachmentStage | null;
  error_code: AttachmentErrorWire['code'] | null;
  error_location: AttachmentErrorWire['location'];
  error_reason: AttachmentFailureReason | null;
  summary: AttachmentSummaryWire | null;
  message_id: string | null;
  created_at: Date;
  removed_at: Date | null;
  removed_by: string | null;
  parse_attempts: number;
}

export interface AttachmentRow {
  readonly id: string;
  readonly chatId: string;
  readonly uploadedBy: string;
  readonly filename: string;
  readonly category: AttachmentCategory;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly fingerprint: string;
  readonly status: AttachmentStatus;
  readonly stage: AttachmentStage | null;
  readonly error: AttachmentErrorWire | null;
  readonly summary: AttachmentSummaryWire | null;
  readonly messageId: string | null;
  readonly createdAt: Date;
  readonly removedAt: Date | null;
  readonly removedBy: string | null;
  /** How often it was handed to the parser (AT4c, design 7.2 items 2, 6, 7): the processor's own
   *  count, never on the wire. */
  readonly parseAttempts: number;
}

export function mapAttachmentRow(row: AttachmentDbRow): AttachmentRow {
  return {
    id: row.id,
    chatId: row.chat_id,
    uploadedBy: row.uploaded_by,
    filename: row.filename,
    category: row.category,
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    fingerprint: row.fingerprint,
    status: row.status,
    stage: row.stage,
    error:
      row.error_code === null
        ? null
        : {
            code: row.error_code,
            location: row.error_location ?? null,
            reason: row.error_reason ?? null,
          },
    summary: row.summary,
    messageId: row.message_id,
    createdAt: row.created_at,
    removedAt: row.removed_at,
    removedBy: row.removed_by,
    parseAttempts: row.parse_attempts,
  };
}

/** The wire shape of one attachment (`AttachmentWire`): metadata, never content or fingerprint.
 *  The file name is free text, shown as every read shows such text (`shownFreeText`: a suspected
 *  credential masked, a character nobody can see — a bidi override — spelled out). */
export function toAttachmentWire(row: AttachmentRow): AttachmentWire {
  return {
    id: row.id,
    chatId: row.chatId,
    messageId: row.messageId,
    uploadedBy: row.uploadedBy,
    filename: shownFreeText(row.filename),
    category: row.category,
    mediaType: row.mediaType,
    sizeBytes: row.sizeBytes,
    status: row.status,
    stage: row.stage,
    summary: row.summary,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    removedAt: row.removedAt?.toISOString() ?? null,
    removedBy: row.removedBy,
  };
}

/** One attachment row the caller's RLS shows, or `null`. Locked (`forUpdate`, or `forShare` for
 *  a read that must not see its content released halfway), it is one the caller may also update —
 *  its uploader or a workspace owner (core 0067's UPDATE policy): a lock reads through that policy
 *  too. */
export async function readAttachment(
  client: PoolClient,
  workspaceId: string,
  attachmentId: string,
  options: { readonly forUpdate?: boolean; readonly forShare?: boolean } = {},
): Promise<AttachmentRow | null> {
  const lock = options.forUpdate ? ' for update' : options.forShare ? ' for share' : '';
  const result = await client.query<AttachmentDbRow>(
    `select ${ATTACHMENT_COLUMNS} from attachments
      where workspace_id = $1 and id = $2${lock}`,
    [workspaceId, attachmentId],
  );
  const row = result.rows[0];
  return row === undefined ? null : mapAttachmentRow(row);
}

/**
 * The workspace's attachment lock (core 0067's header): taken by every write that adds content or
 * counts what is held, and by `attachments_release_content` before it releases content, so a count
 * and a release never interleave.
 */
export async function lockWorkspaceAttachments(
  client: PoolClient,
  workspaceId: string,
): Promise<void> {
  await client.query(`select pg_advisory_xact_lock(hashtext('attachment:' || $1::text))`, [
    workspaceId,
  ]);
}

/** The bytes the workspace's attachments hold now: every stored content once — a removed,
 *  expired or refused attachment holds none (its content was released with it). Counted as the
 *  table's owner would: the quota is the workspace's, whoever's content it is. */
export async function workspaceAttachmentBytes(
  client: PoolClient,
  workspaceId: string,
): Promise<number> {
  const result = await client.query<{ used: string }>(
    'select attachment_workspace_bytes($1) as used',
    [workspaceId],
  );
  return Number(result.rows[0]?.used ?? 0);
}

/** Whether the uploader holds this content already (under their own RLS). */
export async function hasContent(
  client: PoolClient,
  workspaceId: string,
  ownerId: string,
  fingerprint: string,
): Promise<boolean> {
  const result = await client.query(
    `select 1 from attachment_contents
      where workspace_id = $1 and owner_id = $2 and fingerprint = $3`,
    [workspaceId, ownerId, fingerprint],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function insertContent(
  client: PoolClient,
  workspaceId: string,
  ownerId: string,
  fingerprint: string,
  bytes: Buffer,
): Promise<void> {
  await client.query(
    `insert into attachment_contents (workspace_id, owner_id, fingerprint, size_bytes, bytes)
     values ($1, $2, $3, $4, $5)`,
    [workspaceId, ownerId, fingerprint, bytes.length, bytes],
  );
}

/** The live attachment the same person uploaded with the same content into the same Chat — the
 *  upload's duplicate (I-AT2) — or `null`. */
export async function findLiveDuplicate(
  client: PoolClient,
  workspaceId: string,
  chatId: string,
  uploadedBy: string,
  fingerprint: string,
): Promise<AttachmentRow | null> {
  const result = await client.query<AttachmentDbRow>(
    `select ${ATTACHMENT_COLUMNS} from attachments
      where workspace_id = $1 and chat_id = $2 and uploaded_by = $3 and fingerprint = $4
        and status in ('processing', 'ready')
      order by created_at, id
      limit 1`,
    [workspaceId, chatId, uploadedBy, fingerprint],
  );
  const row = result.rows[0];
  return row === undefined ? null : mapAttachmentRow(row);
}

export interface NewAttachment {
  readonly chatId: string;
  readonly uploadedBy: string;
  readonly filename: string;
  readonly category: AttachmentCategory;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly fingerprint: string;
}

export async function insertAttachment(
  client: PoolClient,
  workspaceId: string,
  input: NewAttachment,
): Promise<AttachmentRow> {
  const result = await client.query<AttachmentDbRow>(
    `insert into attachments
       (workspace_id, chat_id, uploaded_by, filename, category, media_type, size_bytes,
        fingerprint, status, stage)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'processing', 'screening')
     returning ${ATTACHMENT_COLUMNS}`,
    [
      workspaceId,
      input.chatId,
      input.uploadedBy,
      input.filename,
      input.category,
      input.mediaType,
      input.sizeBytes,
      input.fingerprint,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('insertAttachment: INSERT ... RETURNING produced no row');
  return mapAttachmentRow(row);
}

/** The bytes of an attachment's content, read under the caller's RLS — only its uploader's
 *  principal sees a row (I-AT1); `null` for anyone else, or once it was released. */
export async function readContentBytes(
  client: PoolClient,
  workspaceId: string,
  row: AttachmentRow,
): Promise<Buffer | null> {
  const result = await client.query<{ bytes: Buffer }>(
    `select bytes from attachment_contents
      where workspace_id = $1 and owner_id = $2 and fingerprint = $3`,
    [workspaceId, row.uploadedBy, row.fingerprint],
  );
  return result.rows[0]?.bytes ?? null;
}

// -------------------------------------------------------------------------------------------
// AT2: the text read from an attachment (`attachment_segments`) and the end of its processing
// -------------------------------------------------------------------------------------------

/** How many segments one INSERT writes (each at most `ATTACHMENT_READ_MAX_CHARS` characters). */
const SEGMENT_INSERT_BATCH = 50;

/** Writes `segments` of `row` (as its uploader: the table's RLS, I-AT1). */
export async function insertSegments(
  client: PoolClient,
  workspaceId: string,
  row: Pick<AttachmentRow, 'id' | 'uploadedBy'>,
  segments: readonly {
    readonly seq: number;
    readonly from: number;
    readonly to: number;
    readonly text: string;
  }[],
): Promise<void> {
  for (let at = 0; at < segments.length; at += SEGMENT_INSERT_BATCH) {
    const batch = segments.slice(at, at + SEGMENT_INSERT_BATCH);
    await client.query(
      `insert into attachment_segments (workspace_id, attachment_id, seq, owner_id, locator, text)
       select $1, $2, s.seq, $3, s.locator, s.text
         from unnest($4::int[], $5::jsonb[], $6::text[]) as s (seq, locator, text)`,
      [
        workspaceId,
        row.id,
        row.uploadedBy,
        batch.map((segment) => segment.seq),
        batch.map((segment) =>
          JSON.stringify({ kind: 'lines', from: segment.from, to: segment.to }),
        ),
        batch.map((segment) => segment.text),
      ],
    );
  }
}

/** Writes the `units` of `row` — a PDF's pages, a table's worksheets (AT4c, `units.ts`) — as its
 *  uploader (the table's RLS, I-AT1 and I-AP5: a worksheet's name is content). */
export async function insertUnits(
  client: PoolClient,
  workspaceId: string,
  row: Pick<AttachmentRow, 'id' | 'uploadedBy'>,
  units: readonly AttachmentUnit[],
): Promise<void> {
  if (units.length === 0) return;
  await client.query(
    `insert into attachment_units
       (workspace_id, attachment_id, ordinal, owner_id, kind, name, first_line, line_count)
     select $1, $2, u.ordinal, $3, u.kind, u.name, u.first_line, u.line_count
       from unnest($4::int[], $5::text[], $6::text[], $7::int[], $8::int[])
         as u (ordinal, kind, name, first_line, line_count)`,
    [
      workspaceId,
      row.id,
      row.uploadedBy,
      units.map((unit) => unit.ordinal),
      units.map((unit) => unit.kind),
      units.map((unit) => unit.name),
      units.map((unit) => unit.firstLine),
      units.map((unit) => unit.lineCount),
    ],
  );
}

/** The units of `attachmentId` — a PDF's pages, a table's worksheets, in place order (AT4c-2,
 *  `unit-reads.ts`) — under the caller's RLS: its uploader's alone (I-AT1, I-AP5); none for a
 *  document, and none for anyone else. At most `ATTACHMENT_PARSER_LIMITS.pdfPages` rows. */
export async function readUnits(
  client: PoolClient,
  workspaceId: string,
  attachmentId: string,
): Promise<AttachmentUnit[]> {
  const result = await client.query<{
    ordinal: number;
    kind: 'page' | 'sheet';
    name: string | null;
    first_line: number;
    line_count: number;
  }>(
    `select ordinal, kind, name, first_line, line_count from attachment_units
      where workspace_id = $1 and attachment_id = $2
      order by ordinal`,
    [workspaceId, attachmentId],
  );
  return result.rows.map((row) => ({
    ordinal: row.ordinal,
    kind: row.kind,
    name: row.name,
    firstLine: row.first_line,
    lineCount: row.line_count,
  }));
}

/** The segments of `attachmentId` from the one holding line `fromLine` on, at most `limit`, in
 *  order — under the caller's RLS: its uploader's alone (I-AT1). */
export async function readSegmentsFrom(
  client: PoolClient,
  workspaceId: string,
  attachmentId: string,
  fromLine: number,
  limit: number,
): Promise<{ readonly from: number; readonly to: number; readonly text: string }[]> {
  const result = await client.query<{ from_line: number; to_line: number; text: string }>(
    `select (locator->>'from')::int as from_line, (locator->>'to')::int as to_line, text
       from attachment_segments
      where workspace_id = $1 and attachment_id = $2 and (locator->>'to')::int >= $3
      order by seq
      limit $4`,
    [workspaceId, attachmentId, fromLine, limit],
  );
  return result.rows.map((row) => ({ from: row.from_line, to: row.to_line, text: row.text }));
}

/** The segments holding lines before `beforeLine`, the nearest first, at most `limit` of them — the
 *  lines a part of the text is read again with (`reads.ts`). */
export async function readSegmentsBefore(
  client: PoolClient,
  workspaceId: string,
  attachmentId: string,
  beforeLine: number,
  limit: number,
): Promise<{ readonly from: number; readonly to: number; readonly text: string }[]> {
  const result = await client.query<{ from_line: number; to_line: number; text: string }>(
    `select (locator->>'from')::int as from_line, (locator->>'to')::int as to_line, text
       from attachment_segments
      where workspace_id = $1 and attachment_id = $2 and (locator->>'from')::int < $3
      order by seq desc
      limit $4`,
    [workspaceId, attachmentId, beforeLine, limit],
  );
  return result.rows.map((row) => ({ from: row.from_line, to: row.to_line, text: row.text }));
}

/** Updates one attachment row and returns it — the processing's end, a message carrying it. */
export async function updateAttachmentRow(
  client: PoolClient,
  workspaceId: string,
  attachmentId: string,
  assignments: string,
  values: readonly unknown[],
): Promise<AttachmentRow> {
  const result = await client.query<AttachmentDbRow>(
    `update attachments set ${assignments}
      where workspace_id = $1 and id = $2
      returning ${ATTACHMENT_COLUMNS}`,
    [workspaceId, attachmentId, ...values],
  );
  const row = result.rows[0];
  if (row === undefined)
    throw new Error(`updateAttachmentRow: attachment ${attachmentId} not updated`);
  return mapAttachmentRow(row);
}
