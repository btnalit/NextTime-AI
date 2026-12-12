import { createHash } from 'node:crypto';
import {
  ATTACHMENT_CATEGORY_VALUES,
  ATTACHMENT_FILENAME_MAX_CHARS,
  ATTACHMENT_LIST_DEFAULT_LIMIT,
  ATTACHMENT_LIST_MAX_LIMIT,
  type AttachmentCategory,
  type AttachmentCategoryAvailabilityWire,
  type AttachmentLimitsWire,
  type AttachmentUploadResultWire,
  type AttachmentWire,
  type ListEnvelope,
  type Role,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import type { PoolLike } from '../../adapters/db/pool.js';
import { withWorkspace } from '../../adapters/db/pool.js';
import { refuseCredentialText, refuseRedactedText } from '../../governance/redaction/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { publishChatPushEvent } from '../chat/push.js';
import { type PlatformSettings, readPlatformSettings } from '../platform/settings.js';
import { getOrCreateKernelServicePrincipal } from '../task/planning-task.js';
import { resolveQuotas } from '../task/quotas.js';
import {
  AttachmentError,
  type AttachmentErrorDetails,
  AttachmentUploadError,
  type AttachmentUploadErrorCode,
  attachmentNotFound,
} from './errors.js';
import { entryAgentSeesImages } from './model.js';
import { judgeFile } from './sniff.js';
import {
  ATTACHMENT_COLUMNS,
  type AttachmentDbRow,
  type AttachmentRow,
  findLiveDuplicate,
  hasContent,
  insertAttachment,
  insertContent,
  lockWorkspaceAttachments,
  mapAttachmentRow,
  readAttachment,
  readContentBytes,
  toAttachmentWire,
  updateAttachmentRow,
  workspaceAttachmentBytes,
} from './store.js';

/**
 * application/attachment/service (C-005 AT1; docs/console-backend-followup-design-2026-12-03.md
 * §4.4–§4.6, §4.12): a person's files in their own Chat — the upload, the metadata reads, the
 * download of the original, the removal and the platform's retention sweep. The database holds
 * what must always be true (core 0067: who reads content, the edges, the release of content on a
 * terminal status); this module decides who may ask for what and answers in the contract's codes.
 *
 * An upload is judged by its bytes (`sniff.ts`) and stored `processing` while it waits to be
 * screened: screening and reading a text, and only then `ready`, are `processing.ts`'s (AT2,
 * I-AT5: no check, no read); what an agent reads of it is `reads.ts`'s.
 *
 * Who (§4.12 "谁能做什么"):
 *   - the upload, the download and the removal are a person's (the human channel); the metadata
 *     reads are on both channels;
 *   - a person reads the metadata of the attachments of a Chat they may read — a workspace owner
 *     every Chat's —, an agent only those of its person's own Chats (`AttachmentViewer`);
 *   - the content is its uploader's alone (I-AT1: the database's RLS on the content table, and
 *     403 here for anyone else who can see the metadata);
 *   - a removal is the uploader's or a workspace owner's.
 * Anything the caller may not see is 404 `not_found`, as an id that does not exist.
 */

// -------------------------------------------------------------------------------------------
// Who is asking
// -------------------------------------------------------------------------------------------

/** Who reads metadata: a person (any Chat they may read), or an agent for its person — `obo`, own
 *  Chats only. */
export interface AttachmentViewer {
  readonly principalId: string;
  readonly ownChatsOnly: boolean;
}

/** The person removing an attachment, with their role in the workspace. */
export interface AttachmentActor {
  readonly principalId: string;
  readonly role: Role;
}

// -------------------------------------------------------------------------------------------
// What may be uploaded now
// -------------------------------------------------------------------------------------------

/** The categories the kernel reads itself: a text (AT1), an image (AT3). A document, a table and a
 *  PDF are read by the attachment parser (AT4c): taken only where one is configured. */
const KERNEL_READ_CATEGORIES: ReadonlySet<AttachmentCategory> = new Set(['text', 'image']);

type AttachmentSwitches = Pick<
  PlatformSettings,
  'attachmentsEnabled' | 'attachmentImagesEnabled' | 'attachmentDocumentsEnabled'
>;

/** Whether the platform takes images now: both switches on (design D1). Also whether it gives an
 *  image to the model (`attachmentPromptFor`). */
export function imagesTurnedOn(settings: AttachmentSwitches): boolean {
  return settings.attachmentsEnabled && settings.attachmentImagesEnabled;
}

/**
 * Every category, in contract order, and whether it may be uploaded now: none while the platform
 * switch is off (`turned_off`). A text always; an image only while its own switch is on too
 * (`turned_off`), and then only when the uploader's entry agent's model can see it
 * (`modelSeesImages`, `model.ts`; `model_no_vision`) — the switch is said before the model. A
 * document, a table and a PDF (design 7.1, in this order): only while their own switch is on
 * (`turned_off`), and only in a kernel with a parser configured (`parserConfigured`,
 * `ATTACHMENT_PARSER_SOCKET`; `not_supported_yet`). A parser that cannot be reached for now does
 * not make them unavailable: a file is taken and waits for it (design 7.2 item 6).
 */
export function attachmentCategoryAvailability(
  settings: AttachmentSwitches,
  modelSeesImages: boolean,
  parserConfigured: boolean,
): AttachmentCategoryAvailabilityWire[] {
  return ATTACHMENT_CATEGORY_VALUES.map((category) => {
    if (!settings.attachmentsEnabled) {
      return { category, available: false, unavailableReason: 'turned_off' as const };
    }
    if (!KERNEL_READ_CATEGORIES.has(category)) {
      if (!settings.attachmentDocumentsEnabled) {
        return { category, available: false, unavailableReason: 'turned_off' as const };
      }
      if (!parserConfigured) {
        return { category, available: false, unavailableReason: 'not_supported_yet' as const };
      }
      return { category, available: true, unavailableReason: null };
    }
    if (category === 'image' && !settings.attachmentImagesEnabled) {
      return { category, available: false, unavailableReason: 'turned_off' as const };
    }
    if (category === 'image' && !modelSeesImages) {
      return { category, available: false, unavailableReason: 'model_no_vision' as const };
    }
    return { category, available: true, unavailableReason: null };
  });
}

/** Whether `principalId`'s entry agent's model sees images — asked only while images are turned on
 *  (otherwise nothing depends on it, and the model catalog is not read). */
async function modelSeesImagesIfAsked(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  settings: AttachmentSwitches,
): Promise<boolean> {
  return imagesTurnedOn(settings) && entryAgentSeesImages(client, workspaceId, principalId);
}

/** `get_attachment_limits` for `principalId`: the platform's limits, what they may upload now
 *  (an image depends on their entry agent's model; a document, table or PDF on whether this kernel
 *  has a parser, `parserConfigured`) and the workspace's quota with what its attachments hold. */
export async function getAttachmentLimits(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  parserConfigured: boolean,
): Promise<AttachmentLimitsWire> {
  const { settings } = await readPlatformSettings(client);
  const seesImages = await modelSeesImagesIfAsked(client, workspaceId, principalId, settings);
  const quotas = await resolveQuotas(client, workspaceId);
  return {
    limits: settings.attachmentLimits,
    retentionDaysAfterArchive: settings.attachmentRetentionDaysAfterArchive,
    categories: attachmentCategoryAvailability(settings, seesImages, parserConfigured),
    storage: {
      usedBytes: await workspaceAttachmentBytes(client, workspaceId),
      limitBytes: quotas.attachmentStorageBytes,
    },
  };
}

// -------------------------------------------------------------------------------------------
// Upload
// -------------------------------------------------------------------------------------------

/** A file name the platform keeps: 1 to 255 characters, no control character, no path separator
 *  — the shape core 0067's CHECK holds `attachments.filename` to. */
export function isAttachmentFilename(filename: string): boolean {
  const length = [...filename].length;
  return (
    length >= 1 &&
    length <= ATTACHMENT_FILENAME_MAX_CHARS &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
    !/[\u0000-\u001f\u007f-\u009f/\\]/.test(filename)
  );
}

export interface UploadAttachmentInput {
  readonly chatId: string;
  readonly filename: string;
  readonly bytes: Buffer;
}

/** What the kernel taking an upload can read (not the uploader's to say): whether it has a parser
 *  for documents, tables and PDFs (`attachmentParserConfigured`, design 7.1). */
export interface UploadKernel {
  readonly parserConfigured: boolean;
}

export interface UploadAttachmentResult extends AttachmentUploadResultWire {
  /** Whether this upload added a row — the one to push and audit. A duplicate added nothing. */
  readonly created: boolean;
}

function refuseUpload(
  code: AttachmentUploadErrorCode,
  message: string,
  details?: AttachmentErrorDetails,
): never {
  throw new AttachmentUploadError(code, message, details);
}

/**
 * `POST /api/attachments` for `uploaderId`, in the caller's own transaction (`withWorkspace` as
 * the uploader). Refused, storing nothing:
 *   - `unsupported_type` (415) while the platform switch is off, for what is no category at all,
 *     and for a category not taken now (`details.category`, `details.reason`) — an image while the
 *     image switch is off too; a document, table or PDF while theirs is, or in a kernel with no
 *     parser (`kernel.parserConfigured`, `not_supported_yet`);
 *   - `model_no_vision` (409) for an image the uploader's entry agent's model could not see
 *     (`model.ts`; `details.category`);
 *   - `credentials_in_text` / `redacted_text_submitted` (400) for a file name holding a suspected
 *     credential, or the mark a read puts where one stood (`details.field` is `filename`);
 *   - `not_found` (404) for a Chat that is not the uploader's own, and for an admin agent's
 *     (AT2: the admin agent reads no attachments, and the platform's work needs none of a person's
 *     files); `chat_archived` (409) for an archived one;
 *   - `too_large` (413) over the file's limit (`details.limitBytes`);
 *   - `quota_exceeded` (409) when the content would take the workspace past its quota
 *     (`details.usedBytes`, `details.limitBytes`).
 * The same content uploaded again by the same person into the same Chat, while the first is still
 * processing or ready, answers that one with `duplicate: true` and adds nothing (I-AT2). Otherwise
 * one row, `processing` (screening), and — unless the uploader holds this content already, in
 * another Chat — the content once, counted against the quota under the workspace's attachment
 * lock. Audit: `attachment.upload`.
 */
export async function uploadAttachment(
  client: PoolClient,
  workspaceId: string,
  uploaderId: string,
  input: UploadAttachmentInput,
  kernel: UploadKernel,
): Promise<UploadAttachmentResult> {
  const { settings } = await readPlatformSettings(client);
  if (!settings.attachmentsEnabled) {
    refuseUpload('unsupported_type', 'attachments are turned off on this platform', {
      reason: 'turned_off',
    });
  }
  if (!isAttachmentFilename(input.filename)) {
    // The route checks the name first (400); a caller that reaches here with another is a bug.
    throw new Error('uploadAttachment: a file name the platform does not keep');
  }
  // The name is free text kept for good and shown to the Chat's readers, a workspace owner, the
  // entry agent: written under the rule every such text is (400, nothing stored), shown on read
  // as every such text is (`toAttachmentWire`).
  refuseRedactedText('filename', input.filename);
  refuseCredentialText('filename', input.filename);

  const chat = await client.query<{ archived_at: Date | null }>(
    `select archived_at from chats
      where workspace_id = $1 and id = $2 and owner_principal_id = $3 and agent_kind = 'entry'`,
    [workspaceId, input.chatId, uploaderId],
  );
  const chatRow = chat.rows[0];
  if (chatRow === undefined) return refuseUpload('not_found', `chat ${input.chatId} not found`);
  if (chatRow.archived_at !== null) {
    refuseUpload('chat_archived', `chat ${input.chatId} is archived — unarchive it to upload`);
  }

  const file = judgeFile(input.bytes, input.filename);
  if (file === null) {
    return refuseUpload('unsupported_type', 'the platform does not take this kind of file');
  }
  const seesImages =
    file.category === 'image' &&
    (await modelSeesImagesIfAsked(client, workspaceId, uploaderId, settings));
  const availability = attachmentCategoryAvailability(
    settings,
    seesImages,
    kernel.parserConfigured,
  ).find((entry) => entry.category === file.category);
  if (availability?.unavailableReason === 'model_no_vision') {
    refuseUpload('model_no_vision', "your agent's model cannot see images", {
      category: file.category,
    });
  }
  if (!availability?.available) {
    refuseUpload('unsupported_type', `${file.category} files cannot be uploaded now`, {
      category: file.category,
      reason: availability?.unavailableReason ?? 'not_supported_yet',
    });
  }
  const limitBytes =
    file.category === 'image'
      ? settings.attachmentLimits.maxImageBytes
      : settings.attachmentLimits.maxFileBytes;
  if (input.bytes.length > limitBytes) {
    refuseUpload('too_large', `the file is larger than ${limitBytes} bytes`, { limitBytes });
  }

  const fingerprint = createHash('sha256').update(input.bytes).digest('hex');
  await lockWorkspaceAttachments(client, workspaceId);
  const duplicate = await findLiveDuplicate(
    client,
    workspaceId,
    input.chatId,
    uploaderId,
    fingerprint,
  );
  if (duplicate !== null) {
    return { attachment: toAttachmentWire(duplicate), duplicate: true, created: false };
  }

  const contentHeld = await hasContent(client, workspaceId, uploaderId, fingerprint);
  if (!contentHeld) {
    const usedBytes = await workspaceAttachmentBytes(client, workspaceId);
    const quota = (await resolveQuotas(client, workspaceId)).attachmentStorageBytes;
    if (usedBytes + input.bytes.length > quota) {
      refuseUpload(
        'quota_exceeded',
        `the workspace's attachments would hold more than its quota (${quota} bytes)`,
        { usedBytes, limitBytes: quota },
      );
    }
    await insertContent(client, workspaceId, uploaderId, fingerprint, input.bytes);
  }
  const row = await insertAttachment(client, workspaceId, {
    chatId: input.chatId,
    uploadedBy: uploaderId,
    filename: input.filename,
    category: file.category,
    mediaType: file.mediaType,
    sizeBytes: input.bytes.length,
    fingerprint,
  });
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: uploaderId,
    action: 'attachment.upload',
    resourceType: 'attachment',
    resourceId: row.id,
    payload: {
      chatId: row.chatId,
      filename: row.filename,
      category: row.category,
      mediaType: row.mediaType,
      sizeBytes: row.sizeBytes,
      contentStored: !contentHeld,
    },
  });
  return { attachment: toAttachmentWire(row), duplicate: false, created: true };
}

/** After an upload or a change committed: the attachment to its Chat's subscribers. */
export function pushAttachment(attachment: AttachmentWire): void {
  publishChatPushEvent({ type: 'chat.attachment', chatId: attachment.chatId, attachment });
}

// -------------------------------------------------------------------------------------------
// Metadata reads
// -------------------------------------------------------------------------------------------

/** Whether `viewer` may read the attachments of `chatId`: an agent its person's own Chats, a
 *  person any Chat they may read (a workspace owner every one) — `attachment_chat_readable`,
 *  the predicate the table's RLS uses. */
async function chatReadable(
  client: PoolClient,
  workspaceId: string,
  viewer: AttachmentViewer,
  chatId: string,
): Promise<boolean> {
  if (viewer.ownChatsOnly) {
    const own = await client.query(
      'select 1 from chats where workspace_id = $1 and id = $2 and owner_principal_id = $3',
      [workspaceId, chatId, viewer.principalId],
    );
    return (own.rowCount ?? 0) > 0;
  }
  const readable = await client.query<{ readable: boolean }>(
    'select attachment_chat_readable($1, $2) as readable',
    [workspaceId, chatId],
  );
  return readable.rows[0]?.readable === true;
}

/** One attachment `viewer` may read the metadata of; 404 otherwise. */
export async function visibleAttachment(
  client: PoolClient,
  workspaceId: string,
  viewer: AttachmentViewer,
  attachmentId: string,
): Promise<AttachmentRow> {
  const row = await readAttachment(client, workspaceId, attachmentId);
  if (row === null || !(await chatReadable(client, workspaceId, viewer, row.chatId))) {
    throw attachmentNotFound(attachmentId);
  }
  return row;
}

/** `get_attachment`. */
export async function getAttachment(
  client: PoolClient,
  workspaceId: string,
  viewer: AttachmentViewer,
  attachmentId: string,
): Promise<AttachmentWire> {
  return toAttachmentWire(await visibleAttachment(client, workspaceId, viewer, attachmentId));
}

function encodeCursor(row: AttachmentRow): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, 'utf8').toString('base64url');
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeCursor(cursor: string): { readonly at: string; readonly id: string } | null {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const sep = decoded.lastIndexOf('|');
  if (sep < 0) return null;
  const at = decoded.slice(0, sep);
  const id = decoded.slice(sep + 1);
  if (Number.isNaN(Date.parse(at)) || !UUID_PATTERN.test(id)) return null;
  return { at, id };
}

export interface ListAttachmentsInput {
  readonly chatId: string;
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * `list_chat_attachments`: the Chat's attachments, oldest first, every status. Keyset on
 * (`created_at`, `id`); a cursor that is not one this returned starts from the beginning, as
 * `list_triggers`' does.
 */
export async function listChatAttachments(
  client: PoolClient,
  workspaceId: string,
  viewer: AttachmentViewer,
  input: ListAttachmentsInput,
): Promise<ListEnvelope<AttachmentWire>> {
  if (!(await chatReadable(client, workspaceId, viewer, input.chatId))) {
    throw new AttachmentError('not_found', `chat ${input.chatId} not found`);
  }
  const requested = input.limit ?? ATTACHMENT_LIST_DEFAULT_LIMIT;
  const limit = Math.min(Math.max(requested, 1), ATTACHMENT_LIST_MAX_LIMIT);
  const after = input.cursor === undefined ? null : decodeCursor(input.cursor);
  const result = await client.query<AttachmentDbRow>(
    `select ${ATTACHMENT_COLUMNS} from attachments
      where workspace_id = $1 and chat_id = $2
        and ($3::timestamptz is null or (created_at, id) > ($3::timestamptz, $4::uuid))
      order by created_at, id
      limit $5`,
    [workspaceId, input.chatId, after?.at ?? null, after?.id ?? null, limit + 1],
  );
  const rows = result.rows.map(mapAttachmentRow);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toAttachmentWire),
    ...(rows.length > limit && last !== undefined ? { nextCursor: encodeCursor(last) } : {}),
    ...(requested > ATTACHMENT_LIST_MAX_LIMIT ? { truncated: true as const } : {}),
  };
}

// -------------------------------------------------------------------------------------------
// The original
// -------------------------------------------------------------------------------------------

/** A ready attachment's status refusals, shared by the download, a message carrying it and
 *  `read_attachment`. */
export function assertReady(row: AttachmentRow): void {
  if (row.status === 'removed' || row.status === 'expired') {
    throw new AttachmentError('attachment_removed', `attachment ${row.id} is ${row.status}`, {
      attachmentId: row.id,
    });
  }
  if (row.status !== 'ready') {
    throw new AttachmentError('attachment_not_ready', `attachment ${row.id} is ${row.status}`, {
      attachmentId: row.id,
    });
  }
}

export interface AttachmentContent {
  readonly attachment: AttachmentWire;
  readonly bytes: Buffer;
}

/**
 * `GET /api/attachments/:id/content`: the original, to its uploader alone (I-AT1) — 403 for
 * anyone else who can see the attachment, 404 for anyone who cannot; 409 `attachment_not_ready`
 * until it is ready (screening first, I-AT5), 409 `attachment_removed` once removed or expired.
 * Audit: `attachment.download` (I-AT6).
 */
export async function downloadAttachment(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  attachmentId: string,
): Promise<AttachmentContent> {
  const row = await visibleAttachment(
    client,
    workspaceId,
    { principalId, ownChatsOnly: false },
    attachmentId,
  );
  if (row.uploadedBy !== principalId) {
    throw new AttachmentError('forbidden', `only its uploader downloads attachment ${row.id}`);
  }
  assertReady(row);
  const bytes = await readContentBytes(client, workspaceId, row);
  if (bytes === null) {
    throw new Error(`downloadAttachment: ready attachment ${row.id} has no content`);
  }
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: principalId,
    action: 'attachment.download',
    resourceType: 'attachment',
    resourceId: row.id,
    payload: { chatId: row.chatId, filename: row.filename, sizeBytes: row.sizeBytes },
  });
  return { attachment: toAttachmentWire(row), bytes };
}

// -------------------------------------------------------------------------------------------
// A message carrying attachments (AT2)
// -------------------------------------------------------------------------------------------

/**
 * `send_chat_message`'s `attachmentIds` (§4.3, I-AT3), checked before anything is sent, in the
 * sender's transaction: each a `ready` attachment of this Chat that the sender uploaded and no
 * message carries yet, together within the platform's per-message limits. Refused, in this order:
 *   - 400 `too_many_files`: more ids than `maxFilesPerMessage`;
 *   - per id, in the order given: 404 `not_found` for one the sender did not upload into this Chat
 *     (or that does not exist); 409 `attachment_not_ready` while it is `processing`, or once it was
 *     refused (`rejected`, `failed`); 409 `attachment_removed` once removed or expired; 409
 *     `attachment_already_sent` for one an earlier message carries (`details.messageId`);
 *   - 400 `too_many_files`: more images than `maxImagesPerMessage`;
 *   - 400 `too_large`: their sizes together over `maxBytesPerMessage` (`details.limitBytes`).
 * The rows are locked (`for update`) until the sender's transaction ends, so a removal, or another
 * message naming the same one, waits for this one and then sees it carried. The platform switch is
 * not read: it stops new uploads only (§4.12). Returns the rows, in the order given.
 */
export async function claimMessageAttachments(
  client: PoolClient,
  workspaceId: string,
  senderId: string,
  chatId: string,
  attachmentIds: readonly string[],
): Promise<AttachmentRow[]> {
  const { settings } = await readPlatformSettings(client);
  const limits = settings.attachmentLimits;
  if (attachmentIds.length > limits.maxFilesPerMessage) {
    throw new AttachmentError(
      'too_many_files',
      `a message carries at most ${limits.maxFilesPerMessage} files`,
      { maxFilesPerMessage: limits.maxFilesPerMessage },
    );
  }
  const rows: AttachmentRow[] = [];
  for (const attachmentId of attachmentIds) {
    const row = await readAttachment(client, workspaceId, attachmentId, { forUpdate: true });
    if (row === null || row.chatId !== chatId || row.uploadedBy !== senderId) {
      throw attachmentNotFound(attachmentId);
    }
    assertReady(row);
    if (row.messageId !== null) {
      throw new AttachmentError(
        'attachment_already_sent',
        `attachment ${row.id} was sent with an earlier message`,
        { attachmentId: row.id, messageId: row.messageId },
      );
    }
    rows.push(row);
  }
  const images = rows.filter((row) => row.category === 'image').length;
  if (images > limits.maxImagesPerMessage) {
    throw new AttachmentError(
      'too_many_files',
      `a message carries at most ${limits.maxImagesPerMessage} images`,
      { maxImagesPerMessage: limits.maxImagesPerMessage },
    );
  }
  const totalBytes = rows.reduce((sum, row) => sum + row.sizeBytes, 0);
  if (totalBytes > limits.maxBytesPerMessage) {
    throw new AttachmentError(
      'too_large',
      `the files of a message are at most ${limits.maxBytesPerMessage} bytes together`,
      { limitBytes: limits.maxBytesPerMessage },
    );
  }
  return rows;
}

/** The attachments `claimMessageAttachments` checked, now carried by `messageId` (written once,
 *  core 0067's guard) — to push once the message committed. */
export async function carryAttachments(
  client: PoolClient,
  workspaceId: string,
  rows: readonly AttachmentRow[],
  messageId: string,
): Promise<AttachmentWire[]> {
  const carried: AttachmentWire[] = [];
  for (const row of rows) {
    const updated = await updateAttachmentRow(client, workspaceId, row.id, 'message_id = $3', [
      messageId,
    ]);
    carried.push(toAttachmentWire(updated));
  }
  return carried;
}

/** The ids of the attachments `messageId` carries, sorted (a resent message's check). */
export async function attachmentIdsOfMessage(
  client: PoolClient,
  workspaceId: string,
  messageId: string,
): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    'select id from attachments where workspace_id = $1 and message_id = $2 order by id',
    [workspaceId, messageId],
  );
  return result.rows.map((row) => row.id);
}

// -------------------------------------------------------------------------------------------
// Removal
// -------------------------------------------------------------------------------------------

export interface AttachmentChange {
  readonly attachment: AttachmentWire;
  readonly changed: boolean;
}

/**
 * `remove_attachment`: `ready → removed`, by its uploader or a workspace owner (403 for anyone else
 * who can see it). The content and the text read from it go in the same transaction
 * (`attachments_release_content`, I-AT7). Already removed or expired: unchanged. Processing or
 * refused: 409 `illegal_transition`. Audit: `attachment.remove`.
 */
export async function removeAttachment(
  client: PoolClient,
  workspaceId: string,
  actor: AttachmentActor,
  attachmentId: string,
): Promise<AttachmentChange> {
  const seen = await visibleAttachment(
    client,
    workspaceId,
    { principalId: actor.principalId, ownChatsOnly: false },
    attachmentId,
  );
  if (seen.uploadedBy !== actor.principalId && actor.role !== 'owner') {
    throw new AttachmentError(
      'forbidden',
      `only its uploader or a workspace owner removes attachment ${seen.id}`,
    );
  }
  // Locked only now: `for update` also needs the change policy, which a reader who may not
  // remove it does not pass — they were answered 403 above, not 404.
  const row = await readAttachment(client, workspaceId, attachmentId, { forUpdate: true });
  if (row === null) throw attachmentNotFound(attachmentId);
  if (row.status === 'removed' || row.status === 'expired') {
    return { attachment: toAttachmentWire(row), changed: false };
  }
  if (row.status !== 'ready') {
    throw new AttachmentError(
      'illegal_transition',
      `attachment ${row.id} is ${row.status}: only a ready attachment is removed`,
      { status: row.status },
    );
  }
  const updated = await client.query<AttachmentDbRow>(
    `update attachments
        set status = 'removed', removed_at = now(), removed_by = $3
      where workspace_id = $1 and id = $2
      returning ${ATTACHMENT_COLUMNS}`,
    [workspaceId, row.id, actor.principalId],
  );
  const removedRow = updated.rows[0];
  if (removedRow === undefined) throw new Error('removeAttachment: UPDATE returned no row');
  const removed = mapAttachmentRow(removedRow);
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: actor.principalId,
    action: 'attachment.remove',
    resourceType: 'attachment',
    resourceId: removed.id,
    payload: {
      chatId: removed.chatId,
      filename: removed.filename,
      uploadedBy: removed.uploadedBy,
    },
  });
  return { attachment: toAttachmentWire(removed), changed: true };
}

// -------------------------------------------------------------------------------------------
// Retention
// -------------------------------------------------------------------------------------------

/** The kernel's own Principal the retention sweep's audit rows name (`application/task`'s
 *  kernel service Principals). */
export const ATTACHMENT_RETENTION_PRINCIPAL_DISPLAY_NAME = '__attachment_retention__';

export interface ExpireAttachmentsOnceOptions {
  /** Injectable clock, for tests. */
  readonly now?: () => Date;
}

interface ExpiryCandidateRow {
  readonly workspace_id: string;
  readonly id: string;
  readonly uploaded_by: string;
}

/**
 * The retention sweep (§4.4 `ready → expired`): a ready attachment whose Chat was archived longer
 * ago than the platform's `attachmentRetentionDaysAfterArchive` expires — its content and text
 * are released with it (I-AT7). One scan across every workspace on the kernel's own login, then
 * one transaction per candidate as its uploader (`expireDraftsOnce`'s shape), which re-reads the
 * Chat: one restored meanwhile, or an attachment removed meanwhile, is left alone. Audit:
 * `attachment.expire`, by the workspace's retention Principal.
 */
export async function expireAttachmentsOnce(
  pool: PoolLike,
  options: ExpireAttachmentsOnceOptions = {},
): Promise<{ readonly expired: number }> {
  const now = (options.now ?? (() => new Date()))();
  const scanClient = await pool.connect();
  let candidates: readonly ExpiryCandidateRow[];
  let cutoff: Date;
  try {
    const { settings } = await readPlatformSettings(scanClient);
    cutoff = new Date(now.getTime() - settings.attachmentRetentionDaysAfterArchive * 86_400_000);
    const result = await scanClient.query<ExpiryCandidateRow>(
      `select a.workspace_id, a.id, a.uploaded_by
         from attachments a
         join chats c on c.workspace_id = a.workspace_id and c.id = a.chat_id
        where a.status = 'ready' and c.archived_at is not null and c.archived_at <= $1`,
      [cutoff.toISOString()],
    );
    candidates = result.rows;
  } finally {
    scanClient.release();
  }

  let expired = 0;
  for (const candidate of candidates) {
    const attachment = await withWorkspace(
      pool,
      { workspaceId: candidate.workspace_id, principalId: candidate.uploaded_by },
      (client) => expireOne(client, candidate, cutoff),
    );
    if (attachment !== null) {
      expired += 1;
      pushAttachment(attachment);
    }
  }
  return { expired };
}

async function expireOne(
  client: PoolClient,
  candidate: ExpiryCandidateRow,
  cutoff: Date,
): Promise<AttachmentWire | null> {
  const updated = await client.query<AttachmentDbRow>(
    `update attachments a
        set status = 'expired', removed_at = now()
       from chats c
      where a.workspace_id = $1 and a.id = $2 and a.status = 'ready'
        and c.workspace_id = a.workspace_id and c.id = a.chat_id
        and c.archived_at is not null and c.archived_at <= $3
      returning ${ATTACHMENT_COLUMNS.split(',')
        .map((column) => `a.${column.trim()}`)
        .join(', ')}`,
    [candidate.workspace_id, candidate.id, cutoff.toISOString()],
  );
  const row = updated.rows[0];
  if (row === undefined) return null;
  const expiredRow = mapAttachmentRow(row);
  const retentionPrincipalId = await getOrCreateKernelServicePrincipal(
    client,
    candidate.workspace_id,
    ATTACHMENT_RETENTION_PRINCIPAL_DISPLAY_NAME,
  );
  await writeAudit(client, {
    workspaceId: candidate.workspace_id,
    actorPrincipalId: retentionPrincipalId,
    action: 'attachment.expire',
    resourceType: 'attachment',
    resourceId: expiredRow.id,
    payload: {
      chatId: expiredRow.chatId,
      filename: expiredRow.filename,
      uploadedBy: expiredRow.uploadedBy,
      reason: 'retention',
    },
  });
  return toAttachmentWire(expiredRow);
}
