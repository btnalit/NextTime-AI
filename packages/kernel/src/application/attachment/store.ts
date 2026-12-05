import type {
  AttachmentCategory,
  AttachmentErrorWire,
  AttachmentStage,
  AttachmentStatus,
  AttachmentSummaryWire,
  AttachmentWire,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { shownFreeText } from '../../governance/redaction/index.js';

/**
 * application/attachment/store (C-005 AT1): the rows of core 0067 — `attachments` (metadata),
 * `attachment_contents` (bytes, once per uploader and content) — and the one projection of a row
 * every read, the upload's answer and the `chat.attachment` push share (`toAttachmentWire`), so a
 * push carries exactly what a read returns. The fingerprint stays here: no wire shape carries it.
 */

export const ATTACHMENT_COLUMNS = `id, chat_id, uploaded_by, filename, category, media_type,
  size_bytes, fingerprint, status, stage, error_code, error_location, summary, message_id,
  created_at, removed_at, removed_by`;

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
  summary: AttachmentSummaryWire | null;
  message_id: string | null;
  created_at: Date;
  removed_at: Date | null;
  removed_by: string | null;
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
        : { code: row.error_code, location: row.error_location ?? null },
    summary: row.summary,
    messageId: row.message_id,
    createdAt: row.created_at,
    removedAt: row.removed_at,
    removedBy: row.removed_by,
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

/** One attachment row the caller's RLS shows, or `null`. */
export async function readAttachment(
  client: PoolClient,
  workspaceId: string,
  attachmentId: string,
  options: { readonly forUpdate?: boolean } = {},
): Promise<AttachmentRow | null> {
  const result = await client.query<AttachmentDbRow>(
    `select ${ATTACHMENT_COLUMNS} from attachments
      where workspace_id = $1 and id = $2${options.forUpdate ? ' for update' : ''}`,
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
