import {
  ATTACHMENT_IMAGE_MAX_PIXELS,
  ATTACHMENT_SOURCE_KIND,
  type AttachmentErrorWire,
  type AttachmentSummaryWire,
  type AttachmentWire,
  type PlatformStatusAttachmentProcessingWire,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import type { PoolLike } from '../../adapters/db/pool.js';
import { withWorkspace } from '../../adapters/db/pool.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { registerPrivateSource } from '../../substrate/epistemic/sources.js';
import { type SealCheck, loadSealCheck } from '../eval-seal/index.js';
import { getOrCreateKernelServicePrincipal } from '../task/planning-task.js';
import { imageSize, imageSummary } from './image.js';
import { screenAttachmentText, yieldToEventLoop } from './screening.js';
import { pushAttachment } from './service.js';
import {
  type AttachmentRow,
  insertSegments,
  readAttachment,
  readContentBytes,
  toAttachmentWire,
  updateAttachmentRow,
} from './store.js';
import {
  type AttachmentSegment,
  decodeAttachmentText,
  lineStarts,
  segmentsOf,
  textSummary,
} from './text.js';

/**
 * application/attachment/processing (C-005 AT2; docs/console-backend-followup-design-2026-12-03.md
 * §4.4, §4.14): an uploaded attachment leaves `processing` — screened, then read — once, by the
 * platform, after its upload committed.
 *
 *   - **Screened first** (I-AT5): the text an agent would read (`text.ts`) is screened for
 *     suspected credentials and evaluation content (`screening.ts`). Either refuses it:
 *     `rejected`, with the line of the first suspected credential (never the value), or without a
 *     location for evaluation content; its content is released in the same transaction
 *     (`attachments_release_content`, I-AT7).
 *   - **Then read**: its lines, cut into segments (`attachment_segments`), what reading it found
 *     (`summary`), and its Source registered (`kind = 'attachment'`, private to its uploader,
 *     named by the attachment's id) — `ready`, in one transaction. The Source is what a Turn's
 *     reads of it are Observations of (`reads.ts`). Its metadata names the attachment, its Chat,
 *     its file name and category, never the content's fingerprint (I-AT2): a Source can be made
 *     workspace-visible later (§4.8), a fingerprint never should.
 *   - **An image** (AT3) has no text to screen or read until text is recognized in it (AT5, design
 *     D1): its size is read from its header (`image.ts`) and it is `ready` — no segments, its
 *     Source registered as a text's is. A header that gives no size, or a picture of more than
 *     `ATTACHMENT_IMAGE_MAX_PIXELS`, fails it. Its content stays: it is what the model is given.
 *   - **Anything else fails it**: bytes that are not UTF-8 after all, a category this platform does
 *     not read yet, an error while reading — `failed` (`parse_failed`), its content released; the
 *     person uploads it again.
 *
 * Who: the reads and writes run as its uploader (`withWorkspace`), so the content's RLS (I-AT1)
 * needs no opening for the platform; the audit row of a refusal names the workspace's kernel
 * Principal `__attachment_processing__` (`attachment.reject`, `attachment.fail`: its Chat, file
 * name, uploader, code and location — never a fragment of the text, I-AT6 / §4.3 rule 6). Reaching
 * `ready` writes no audit row: the Source it registers is its record.
 *
 * When: no call waits on it. The upload's route asks the installed processor
 * (`kickAttachmentProcessing`); the processor also sweeps every attachment still `processing` when
 * it starts and on an interval (`processPendingAttachments`), so one the kernel stopped in the middle
 * of is processed after a restart. Processing is serial within the process — one attachment at a
 * time, each read in parts that give the event loop back (`screening.ts`) — and an attachment
 * already being processed is not taken again. Reading happens with no transaction open: the first
 * transaction reads the row and its content, the last one settles it under `for update`, after
 * checking it is still `processing` (two processes reading it at once both compute, one settles).
 */

/** The workspace's kernel Principal a processing refusal's audit row names. */
export const ATTACHMENT_PROCESSING_PRINCIPAL_DISPLAY_NAME = '__attachment_processing__';

/** One attachment to process: where it is and who uploaded it (the identity it is read as). */
export interface ProcessingCandidate {
  readonly workspaceId: string;
  readonly attachmentId: string;
  readonly uploadedBy: string;
}

type ProcessingOutcome =
  | {
      readonly kind: 'ready';
      readonly segments: readonly AttachmentSegment[];
      readonly summary: AttachmentSummaryWire;
    }
  | { readonly kind: 'rejected'; readonly error: AttachmentErrorWire }
  | { readonly kind: 'failed'; readonly reason: string };

export interface ProcessAttachmentOptions {
  /** Gives the event loop back between parts (tests may pass a no-op). */
  readonly pause?: () => Promise<void>;
  /** Called with a failure's cause — its class and a message the kernel wrote, never the text. */
  readonly onFailure?: (candidate: ProcessingCandidate, reason: string) => void;
}

/** What one attachment's text is found to be. Throws for nothing: a failure is an outcome. */
async function outcomeOf(
  row: AttachmentRow,
  bytes: Buffer | null,
  seal: SealCheck | null,
  pause: () => Promise<void>,
): Promise<ProcessingOutcome> {
  if (bytes === null) return { kind: 'failed', reason: 'its content is not stored' };
  if (row.category === 'image') return imageOutcome(row, bytes);
  if (row.category !== 'text') {
    return { kind: 'failed', reason: `${row.category} files are not read on this platform yet` };
  }
  let text: string;
  try {
    text = decodeAttachmentText(bytes);
  } catch {
    return { kind: 'failed', reason: 'its bytes are not UTF-8' };
  }
  await pause();
  const starts = lineStarts(text);
  await pause();
  const verdict = await screenAttachmentText(text, starts, seal, pause);
  if (!verdict.passed) return { kind: 'rejected', error: verdict.error };
  const segments = segmentsOf(text, starts);
  return { kind: 'ready', segments, summary: textSummary(text, starts) };
}

/** An image's outcome (AT3): its size from its header (`image.ts`) — no text to screen (design D1,
 *  until AT5), no segments. A header that gives no size, or more than `ATTACHMENT_IMAGE_MAX_PIXELS`,
 *  fails it. */
function imageOutcome(row: AttachmentRow, bytes: Buffer): ProcessingOutcome {
  const size = imageSize(bytes, row.mediaType);
  if (size === null) return { kind: 'failed', reason: 'its header does not give its size' };
  if (size.width * size.height > ATTACHMENT_IMAGE_MAX_PIXELS) {
    return {
      kind: 'failed',
      reason: `it has more than ${ATTACHMENT_IMAGE_MAX_PIXELS} pixels (${size.width}×${size.height})`,
    };
  }
  return { kind: 'ready', segments: [], summary: imageSummary(size) };
}

/**
 * Processes one attachment (see the module comment): `null` when it was no longer `processing` —
 * settled meanwhile, or never there — otherwise the attachment as it ended, pushed to its Chat.
 */
export async function processAttachment(
  pool: PoolLike,
  candidate: ProcessingCandidate,
  options: ProcessAttachmentOptions = {},
): Promise<AttachmentWire | null> {
  const pause = options.pause ?? yieldToEventLoop;
  const identity = { workspaceId: candidate.workspaceId, principalId: candidate.uploadedBy };
  const read = await withWorkspace(pool, identity, async (client) => {
    const row = await readAttachment(client, candidate.workspaceId, candidate.attachmentId);
    if (row === null || row.status !== 'processing') return null;
    const bytes = await readContentBytes(client, candidate.workspaceId, row);
    const seal = await loadSealCheck(client, candidate.workspaceId);
    return { row, bytes, seal };
  });
  if (read === null) return null;

  let outcome: ProcessingOutcome;
  try {
    outcome = await outcomeOf(read.row, read.bytes, read.seal, pause);
  } catch (err) {
    outcome = {
      kind: 'failed',
      reason: `reading it failed (${err instanceof Error ? err.name : typeof err})`,
    };
  }
  if (outcome.kind === 'failed') options.onFailure?.(candidate, outcome.reason);

  const settled = await withWorkspace(pool, identity, (client) =>
    settle(client, candidate.workspaceId, candidate.attachmentId, outcome),
  );
  if (settled !== null) pushAttachment(settled);
  return settled;
}

async function settle(
  client: PoolClient,
  workspaceId: string,
  attachmentId: string,
  outcome: ProcessingOutcome,
): Promise<AttachmentWire | null> {
  const row = await readAttachment(client, workspaceId, attachmentId, { forUpdate: true });
  if (row === null || row.status !== 'processing') return null;

  if (outcome.kind === 'ready') {
    await insertSegments(client, workspaceId, row, outcome.segments);
    const ready = await updateAttachmentRow(
      client,
      workspaceId,
      row.id,
      `status = 'ready', stage = null, summary = $3::jsonb`,
      [JSON.stringify(outcome.summary)],
    );
    await registerPrivateSource(client, workspaceId, {
      kind: ATTACHMENT_SOURCE_KIND,
      ownerPrincipalId: row.uploadedBy,
      name: row.id,
      metadata: {
        attachmentId: row.id,
        chatId: row.chatId,
        filename: row.filename,
        category: row.category,
      },
    });
    return toAttachmentWire(ready);
  }

  const error: AttachmentErrorWire =
    outcome.kind === 'rejected'
      ? outcome.error
      : { code: 'parse_failed', location: null, reason: null };
  const ended = await updateAttachmentRow(
    client,
    workspaceId,
    row.id,
    'status = $3, stage = null, error_code = $4, error_location = $5::jsonb',
    [outcome.kind, error.code, error.location === null ? null : JSON.stringify(error.location)],
  );
  const processingPrincipalId = await getOrCreateKernelServicePrincipal(
    client,
    workspaceId,
    ATTACHMENT_PROCESSING_PRINCIPAL_DISPLAY_NAME,
  );
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: processingPrincipalId,
    action: outcome.kind === 'rejected' ? 'attachment.reject' : 'attachment.fail',
    resourceType: 'attachment',
    resourceId: ended.id,
    payload: {
      chatId: ended.chatId,
      filename: ended.filename,
      uploadedBy: ended.uploadedBy,
      code: error.code,
      ...(error.location !== null ? { location: error.location } : {}),
    },
  });
  return toAttachmentWire(ended);
}

// -------------------------------------------------------------------------------------------
// The processor: serial, one per process
// -------------------------------------------------------------------------------------------

export interface AttachmentProcessor {
  /** Queues one attachment (after its upload committed); one queued or in hand already is not
   *  queued again. */
  kick(candidate: ProcessingCandidate): void;
  /** Queues every attachment still `processing`, in every workspace; resolves with how many it
   *  queued. */
  sweep(): Promise<number>;
  /** Resolves once everything queued so far has been processed. */
  idle(): Promise<void>;
  /** What its last sweep found waiting — how many, since when the oldest, when it looked
   *  (`platform_status` `attachmentProcessing`, AT4a design 7.6); `null` before its first. */
  lastSweep(): PlatformStatusAttachmentProcessingWire | null;
}

export interface AttachmentProcessorOptions extends ProcessAttachmentOptions {
  /** Called when processing one attachment throws (its transactions, not its content). */
  readonly onError?: (candidate: ProcessingCandidate, error: unknown) => void;
}

/**
 * A processor over `pool` (see the module comment). The sweep scans on the kernel's own login, as
 * the retention sweep does, and each attachment is then read as its uploader.
 */
export function createAttachmentProcessor(
  pool: PoolLike,
  options: AttachmentProcessorOptions = {},
): AttachmentProcessor {
  const queued = new Set<string>();
  let tail: Promise<void> = Promise.resolve();
  let lastSweep: PlatformStatusAttachmentProcessingWire | null = null;
  const keyOf = (candidate: ProcessingCandidate) =>
    `${candidate.workspaceId}:${candidate.attachmentId}`;

  const kick = (candidate: ProcessingCandidate): void => {
    const key = keyOf(candidate);
    if (queued.has(key)) return;
    queued.add(key);
    tail = tail.then(async () => {
      try {
        await processAttachment(pool, candidate, options);
      } catch (err) {
        options.onError?.(candidate, err);
      } finally {
        queued.delete(key);
      }
    });
  };

  return {
    kick,
    async sweep() {
      const scanClient = await pool.connect();
      let rows: { workspace_id: string; id: string; uploaded_by: string; created_at: Date }[];
      const observedAt = new Date().toISOString();
      try {
        const result = await scanClient.query<{
          workspace_id: string;
          id: string;
          uploaded_by: string;
          created_at: Date;
        }>(
          `select workspace_id, id, uploaded_by, created_at from attachments
            where status = 'processing'
            order by created_at, id`,
        );
        rows = result.rows;
      } finally {
        scanClient.release();
      }
      // A count and a time, nothing about any one file: the readout is a platform's, across
      // every workspace.
      lastSweep = {
        processing: rows.length,
        oldestCreatedAt: rows[0]?.created_at.toISOString() ?? null,
        observedAt,
      };
      for (const row of rows) {
        kick({ workspaceId: row.workspace_id, attachmentId: row.id, uploadedBy: row.uploaded_by });
      }
      return rows.length;
    },
    idle() {
      return tail;
    },
    lastSweep() {
      return lastSweep;
    },
  };
}

let installedProcessor: AttachmentProcessor | undefined;

/** The kernel's background services install the process's processor (and take it away when they
 *  stop); without one — a test that starts no background services — nothing is processed on its
 *  own. */
export function setAttachmentProcessor(processor: AttachmentProcessor): void {
  installedProcessor = processor;
}

/** Takes `processor` away, if it is the one installed (services that stopped never take away
 *  another's). */
export function unsetAttachmentProcessor(processor: AttachmentProcessor): void {
  if (installedProcessor === processor) installedProcessor = undefined;
}

/** What the installed processor's last sweep found waiting (`platform_status`, AT4a); `null`
 *  with none installed or before its first sweep. Read from memory: `platform_status` takes no
 *  connection of its own for it, and the sweep already reads every workspace on the kernel's own
 *  login, which a platform transaction (under RLS, as no uploader) could not. */
export function attachmentProcessingReadout(): PlatformStatusAttachmentProcessingWire | null {
  return installedProcessor?.lastSweep() ?? null;
}

/** After an upload committed: queue it with the installed processor, if any. */
export function kickAttachmentProcessing(candidate: ProcessingCandidate): void {
  installedProcessor?.kick(candidate);
}
