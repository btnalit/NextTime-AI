import {
  ATTACHMENT_IMAGE_MAX_PIXELS,
  ATTACHMENT_PARSER_CATEGORY_VALUES,
  ATTACHMENT_SOURCE_KIND,
  type AttachmentCategory,
  type AttachmentErrorWire,
  type AttachmentFailureReason,
  type AttachmentParseResult,
  type AttachmentParserCategory,
  type AttachmentSummaryWire,
  type AttachmentWire,
  type PlatformStatusAttachmentProcessingWire,
  type ServiceHealthWire,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import type {
  AttachmentParseAttempt,
  AttachmentParserPort,
} from '../../adapters/attachment-parser/index.js';
import type { PoolLike } from '../../adapters/db/pool.js';
import { withWorkspace } from '../../adapters/db/pool.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { registerPrivateSource } from '../../substrate/epistemic/sources.js';
import { type SealCheck, loadSealCheck } from '../eval-seal/index.js';
import { readPlatformSettings } from '../platform/settings.js';
import { getOrCreateKernelServicePrincipal } from '../task/planning-task.js';
import { imageSize, imageSummary } from './image.js';
import { screenAttachmentText, yieldToEventLoop } from './screening.js';
import { pushAttachment } from './service.js';
import {
  type AttachmentRow,
  insertSegments,
  insertUnits,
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
import {
  type AttachmentUnit,
  parsedSummary,
  parsedTextOf,
  screeningPlacesOf,
  unitBreaks,
  unitsCover,
} from './units.js';

/**
 * application/attachment/processing (C-005 AT2, AT4c;
 * docs/console-backend-followup-design-2026-12-03.md §4.4, §4.14;
 * docs/attachment-parser-design-2026-12-11.md §7.2): an uploaded attachment leaves `processing` —
 * screened, then read — once, by the platform, after its upload committed.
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
 *   - **A document, a table or a PDF** (AT4c) is read by the attachment parser, a service of its
 *     own (`adapters/attachment-parser`): handed over — counted first (`parse_attempts`), its stage
 *     `parsing` — and its answer taken as untrusted (I-AP3). `parsed`: its units (a PDF's pages, a
 *     table's worksheets, a document's body) are joined into one text (`units.ts`) and screened as
 *     a text is, a worksheet's name with its rows — a suspected credential's location a page, or a
 *     worksheet by place (`#2`) and a row, never its name (I-AP5) — then cut into segments that
 *     never hold two units, and the units written with them. `encrypted` is refused; `unreadable`
 *     fails with the parser's reason. Not reached (no parser, documents turned off, no
 *     connection, a status other than 200): the count is given back and it stays processing,
 *     until it waited `ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS` since its upload
 *     (`unavailable`). No answer (the connection lost, or past the read time): the count stays —
 *     the file may be what brought the parser down — and at `ATTACHMENT_PARSE_MAX_ATTEMPTS` it
 *     fails `damaged`, as an answer that is too large, not JSON or not the protocol does at once.
 *   - **Anything else fails it**: bytes that are not UTF-8 after all, an image header that gives no
 *     size, an error while reading — `failed` (`parse_failed`, with why when there is one:
 *     `AttachmentErrorWire.reason`), its content released; the person uploads it again.
 *
 * Who: the reads and writes run as its uploader (`withWorkspace`), so the content's RLS (I-AT1)
 * needs no opening for the platform; the audit row of a refusal names the workspace's kernel
 * Principal `__attachment_processing__` (`attachment.reject`, `attachment.fail`: its Chat, file
 * name, uploader, code, location and why — never a fragment of the text, I-AT6 / §4.3 rule 6).
 * Reaching `ready` writes no audit row: the Source it registers is its record.
 *
 * When: no call waits on it. The upload's route asks the installed processor
 * (`kickAttachmentProcessing`); the processor also sweeps every attachment still `processing` when
 * it starts and on an interval (`sweep`), so one the kernel stopped in the middle of — or one the
 * parser could not be reached for — is processed again. Processing is serial on each of two queues
 * within the process: what the kernel reads itself, and what it hands to the parser, so a file the
 * parser takes a minute over never holds up a text. One attachment at a time on each, read in parts
 * that give the event loop back (`screening.ts`); one queued or in hand is not queued again.
 * Reading happens with no transaction open: the first transaction reads the row and its content,
 * the last one settles it under `for update`, after checking it is still `processing` (two
 * processes reading it at once both compute, one settles).
 *
 * When processing one attachment throws — its own transactions, not what it read: the database
 * refusing what was read from it, say — it stays processing for the next sweep; once the database
 * has refused what was read from it `ATTACHMENT_PROCESSING_MAX_ERRORS` times in a row in this
 * process ({@link refusedWhatWasRead}), it is failed, nothing read again (legacy 1059: otherwise it
 * stays processing for good, cannot be removed, holds its quota and is read again every minute).
 * Any other error — a connection lost, a deadlock, a shutdown, one with no SQLSTATE — says nothing
 * of the file: it is not counted and does not clear the count, so a database that comes and goes
 * never fails a healthy file and releases its content, which cannot be undone.
 */

/** The workspace's kernel Principal a processing refusal's audit row names. */
export const ATTACHMENT_PROCESSING_PRINCIPAL_DISPLAY_NAME = '__attachment_processing__';

/** How often a file is handed to the parser with no answer before it fails (`damaged`, design 7.2
 *  item 7): a file that brings the parser down takes the queue twice, not every minute. */
export const ATTACHMENT_PARSE_MAX_ATTEMPTS = 2;

/** How many times in a row the database may refuse what was read from one attachment in one
 *  process before the processor fails it (legacy 1059): a database that refuses what was read from
 *  it refuses it every time. Counted in memory, so a kernel that restarts counts afresh — still at
 *  most this many tries for each start. */
export const ATTACHMENT_PROCESSING_MAX_ERRORS = 3;

/** The SQLSTATE classes of the database refusing what was read from a file: a data exception
 *  (`22…`: a value too long, a character it does not take), a constraint (`23…`), a program limit
 *  (`54…`: an index row too large). */
const REFUSED_WHAT_WAS_READ = /^(?:22|23|54)[0-9A-Z]{3}$/;

/** Whether an error thrown while processing an attachment is the database refusing what was read
 *  from it (legacy 1059, kernel and credentials review of #1815): the same file is refused every
 *  time, so it counts towards failing it. Any other — no SQLSTATE, a connection lost (`08…`), a
 *  deadlock (`40…`), too many connections (`53…`), a shutdown (`57…`), a query the code got wrong
 *  (`42…`) — is the database's or the code's, not the file's. */
export function refusedWhatWasRead(error: unknown): boolean {
  const { code } = processingErrorLogFields(error);
  return code !== undefined && REFUSED_WHAT_WAS_READ.test(code);
}

/** How long a file waits for a parser it cannot reach before it fails (`unavailable`, design 7.2
 *  item 6), counted from its upload. */
export const ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS = 30 * 60_000;

/** One attachment to process: where it is and who uploaded it (the identity it is read as). */
export interface ProcessingCandidate {
  readonly workspaceId: string;
  readonly attachmentId: string;
  readonly uploadedBy: string;
}

/** One attachment queued with the processor: its category says which of its two queues. */
export interface QueuedAttachment extends ProcessingCandidate {
  readonly category: AttachmentCategory;
}

type ProcessingOutcome =
  | {
      readonly kind: 'ready';
      readonly segments: readonly AttachmentSegment[];
      readonly units: readonly AttachmentUnit[];
      readonly summary: AttachmentSummaryWire;
    }
  | { readonly kind: 'rejected'; readonly error: AttachmentErrorWire }
  | {
      readonly kind: 'failed';
      /** What the kernel says in its log — its own words, never the file's or the parser's. */
      readonly reason: string;
      /** What the person is told to do next (`AttachmentErrorWire.reason`). */
      readonly failureReason: AttachmentFailureReason | null;
    }
  /** Not settled: it stays `processing`, for the next sweep (the parser not reached yet, or no
   *  answer the first time) — or it was no longer processing. */
  | { readonly kind: 'left' };

const failed = (
  reason: string,
  failureReason: AttachmentFailureReason | null = null,
): ProcessingOutcome => ({ kind: 'failed', reason, failureReason });

const LEFT: ProcessingOutcome = { kind: 'left' };

export interface ProcessAttachmentOptions {
  /** Gives the event loop back between parts (tests may pass a no-op). */
  readonly pause?: () => Promise<void>;
  /** Called with a failure's cause — its class and a message the kernel wrote, never the text. */
  readonly onFailure?: (candidate: ProcessingCandidate, reason: string) => void;
  /** The parser (AT4c); without one a document, table or PDF is not reached: it stays processing,
   *  and fails `unavailable` once it waited too long. */
  readonly parser?: AttachmentParserPort | null;
  /** Called when the parser's answer is too large, not JSON or not the protocol — with that kind
   *  alone, never a word of the answer (I-AP6): an error log line. */
  readonly onBadAnswer?: (
    candidate: ProcessingCandidate,
    why: Extract<AttachmentParseAttempt, { kind: 'bad_answer' }>['why'],
  ) => void;
  /** The clock the wait for the parser is measured with (tests move it). */
  readonly now?: () => Date;
}

const PARSER_CATEGORIES: ReadonlySet<AttachmentCategory> = new Set(
  ATTACHMENT_PARSER_CATEGORY_VALUES,
);

/** Whether `category` is read by the parser (a document, a table, a PDF) — not by the kernel. */
export function isParsedCategory(
  category: AttachmentCategory,
): category is AttachmentParserCategory {
  return PARSER_CATEGORIES.has(category);
}

/** What one attachment's text is found to be. Throws for nothing: a failure is an outcome. */
async function outcomeOf(
  row: AttachmentRow,
  bytes: Buffer | null,
  seal: SealCheck | null,
  pause: () => Promise<void>,
): Promise<ProcessingOutcome> {
  if (bytes === null) return failed('its content is not stored');
  if (row.category === 'image') return imageOutcome(row, bytes);
  if (row.category !== 'text') {
    return failed(`${row.category} files are not read in the kernel`);
  }
  let text: string;
  try {
    text = decodeAttachmentText(bytes);
  } catch {
    return failed('its bytes are not UTF-8', 'damaged');
  }
  await pause();
  const starts = lineStarts(text);
  await pause();
  const verdict = await screenAttachmentText(text, starts, seal, pause);
  if (!verdict.passed) return { kind: 'rejected', error: verdict.error };
  const segments = segmentsOf(text, starts);
  return { kind: 'ready', segments, units: [], summary: textSummary(text, starts) };
}

/** An image's outcome (AT3): its size from its header (`image.ts`) — no text to screen (design D1,
 *  until AT5), no segments. A header that gives no size, or more than `ATTACHMENT_IMAGE_MAX_PIXELS`,
 *  fails it. */
function imageOutcome(row: AttachmentRow, bytes: Buffer): ProcessingOutcome {
  const size = imageSize(bytes, row.mediaType);
  if (size === null) return failed('its header does not give its size', 'damaged');
  if (size.width * size.height > ATTACHMENT_IMAGE_MAX_PIXELS) {
    return failed(
      `it has more than ${ATTACHMENT_IMAGE_MAX_PIXELS} pixels (${size.width}×${size.height})`,
      'over_limit',
    );
  }
  return { kind: 'ready', segments: [], units: [], summary: imageSummary(size) };
}

/** What one attachment read, before anything is decided: its row, its content, the workspace's
 *  seal, and whether documents are turned on. */
interface ProcessingRead {
  readonly row: AttachmentRow;
  readonly bytes: Buffer | null;
  readonly seal: SealCheck | null;
  readonly documentsTurnedOn: boolean;
}

/**
 * A document's, table's or PDF's outcome (AT4c, design 7.2): handed to the parser — counted first,
 * its stage `parsing` — unless it was handed over twice already with no answer (`damaged`), or the
 * parser cannot be reached now (documents turned off, no parser configured, not reached): then it
 * stays processing, until it waited {@link ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS} (then
 * `unavailable`). Not reached gives the count back; no answer keeps it.
 */
async function parsedOutcome(
  pool: PoolLike,
  candidate: ProcessingCandidate,
  read: ProcessingRead,
  options: ProcessAttachmentOptions,
  pause: () => Promise<void>,
): Promise<ProcessingOutcome> {
  const { row, bytes } = read;
  const category = row.category as AttachmentParserCategory;
  if (row.parseAttempts >= ATTACHMENT_PARSE_MAX_ATTEMPTS) {
    return failed(
      `the parser gave no answer the ${row.parseAttempts} times it was handed over`,
      'damaged',
    );
  }
  const now = options.now ?? (() => new Date());
  const unreached = (why: string): ProcessingOutcome =>
    now().getTime() - row.createdAt.getTime() >= ATTACHMENT_PARSER_UNREACHED_FAILS_AFTER_MS
      ? failed(`the parser could not be reached for 30 minutes (${why})`, 'unavailable')
      : LEFT;
  const parser = options.parser ?? null;
  // Before its content is looked at: it was not read for these two (`processAttachment`).
  if (!read.documentsTurnedOn) return unreached('documents are turned off');
  if (parser === null) return unreached('no parser is configured');
  if (bytes === null) return failed('its content is not stored');

  const identity = { workspaceId: candidate.workspaceId, principalId: candidate.uploadedBy };
  const handedOver = await withWorkspace(pool, identity, (client) =>
    countHandOver(client, candidate.workspaceId, row.id, +1),
  );
  if (handedOver === null) return LEFT;
  if (handedOver.stageMoved) pushAttachment(toAttachmentWire(handedOver.row));

  const attempt = await parser.parse(category, bytes);
  switch (attempt.kind) {
    case 'not_reached': {
      await withWorkspace(pool, identity, (client) =>
        countHandOver(client, candidate.workspaceId, row.id, -1),
      );
      return unreached(
        attempt.why === 'status'
          ? `it answered ${attempt.status}`
          : attempt.why === 'not_taken'
            ? 'connected, but it did not take the file'
            : 'not connected',
      );
    }
    case 'no_answer':
      return handedOver.row.parseAttempts >= ATTACHMENT_PARSE_MAX_ATTEMPTS
        ? failed(
            `the parser gave no answer the ${handedOver.row.parseAttempts} times it was handed over (${attempt.why})`,
            'damaged',
          )
        : LEFT;
    case 'bad_answer':
      options.onBadAnswer?.(candidate, attempt.why);
      return failed(`the parser's answer was ${attempt.why}`, 'damaged');
    case 'answered':
      return answeredOutcome(category, attempt.result, read.seal, pause);
  }
}

/**
 * Counts one hand-over to the parser (`step` +1, its stage moved from `screening` to `parsing`
 * the first time), or gives one back (`step` -1) — while it is still processing, under `for
 * update`. `null` when it no longer is.
 */
async function countHandOver(
  client: PoolClient,
  workspaceId: string,
  attachmentId: string,
  step: 1 | -1,
): Promise<{ readonly row: AttachmentRow; readonly stageMoved: boolean } | null> {
  const row = await readAttachment(client, workspaceId, attachmentId, { forUpdate: true });
  if (row === null || row.status !== 'processing') return null;
  if (step === -1 && row.parseAttempts === 0) return { row, stageMoved: false };
  const stageMoved = step === 1 && row.stage === 'screening';
  const counted = await updateAttachmentRow(
    client,
    workspaceId,
    attachmentId,
    `parse_attempts = parse_attempts + $3${stageMoved ? `, stage = 'parsing'` : ''}`,
    [step],
  );
  return { row: counted, stageMoved };
}

/**
 * The parser's answer, as the kernel takes it (design 7.2 items 3–5): `encrypted` is refused;
 * `unreadable` fails with its reason; `parsed` is joined into one text (`units.ts`), screened as a
 * text file is — its worksheets' names with it, a suspected credential's location a page, or a
 * worksheet by place and a row — and cut into segments that never hold two units. Units that do
 * not cover the text are the kernel's own defect: it fails, and nothing is written.
 */
async function answeredOutcome(
  category: AttachmentParserCategory,
  result: AttachmentParseResult,
  seal: SealCheck | null,
  pause: () => Promise<void>,
): Promise<ProcessingOutcome> {
  if (result.outcome === 'encrypted') {
    return { kind: 'rejected', error: { code: 'encrypted', location: null, reason: null } };
  }
  if (result.outcome === 'unreadable') {
    return failed(`the parser could not read it (${result.reason})`, result.reason);
  }
  const parsed = parsedTextOf(result.units);
  await pause();
  const verdict = await screenAttachmentText(
    parsed.text,
    parsed.starts,
    seal,
    pause,
    screeningPlacesOf(category, parsed),
  );
  if (!verdict.passed) return { kind: 'rejected', error: verdict.error };
  const segments = segmentsOf(parsed.text, parsed.starts, unitBreaks(parsed.units));
  if (!unitsCover(parsed.units, parsed.starts.length - 1, segments)) {
    return failed('its units do not cover its text (a kernel defect)');
  }
  return {
    kind: 'ready',
    segments,
    units: parsed.units,
    summary: parsedSummary(category, parsed),
  };
}

/**
 * Processes one attachment (see the module comment): `null` when it was no longer `processing` —
 * settled meanwhile, or never there — or when it stays processing for now (the parser not reached
 * yet, or no answer the first time); otherwise the attachment as it ended, pushed to its Chat.
 */
export async function processAttachment(
  pool: PoolLike,
  candidate: ProcessingCandidate,
  options: ProcessAttachmentOptions = {},
): Promise<AttachmentWire | null> {
  const pause = options.pause ?? yieldToEventLoop;
  const identity = { workspaceId: candidate.workspaceId, principalId: candidate.uploadedBy };
  const read = await withWorkspace(
    pool,
    identity,
    async (client): Promise<ProcessingRead | null> => {
      const row = await readAttachment(client, candidate.workspaceId, candidate.attachmentId);
      if (row === null || row.status !== 'processing') return null;
      const { settings } = await readPlatformSettings(client);
      const documentsTurnedOn = settings.attachmentsEnabled && settings.attachmentDocumentsEnabled;
      // A document, table or PDF that will not be handed over now (documents turned off, no
      // parser) is not read: its content is up to 50 MiB, and each minute's sweep comes back to it.
      if (isParsedCategory(row.category) && !(documentsTurnedOn && (options.parser ?? null))) {
        return { row, bytes: null, seal: null, documentsTurnedOn };
      }
      const bytes = await readContentBytes(client, candidate.workspaceId, row);
      const seal = await loadSealCheck(client, candidate.workspaceId);
      return { row, bytes, seal, documentsTurnedOn };
    },
  );
  if (read === null) return null;

  let outcome: ProcessingOutcome;
  try {
    outcome = isParsedCategory(read.row.category)
      ? await parsedOutcome(pool, candidate, read, options, pause)
      : await outcomeOf(read.row, read.bytes, read.seal, pause);
  } catch (err) {
    outcome = failed(`reading it failed (${err instanceof Error ? err.name : typeof err})`);
  }
  if (outcome.kind === 'left') return null;
  if (outcome.kind === 'failed') options.onFailure?.(candidate, outcome.reason);

  const settled = await withWorkspace(pool, identity, (client) =>
    settle(client, candidate.workspaceId, candidate.attachmentId, outcome),
  );
  if (settled !== null) pushAttachment(settled);
  return settled;
}

/**
 * Fails one attachment that processing kept throwing on (legacy 1059): the settle alone, as any
 * other failure settles — `failed` (`parse_failed`), its content released, `attachment.fail`
 * audited — with nothing read again. `null` when it was no longer `processing`. `reason` goes to
 * `onFailure` (the log), never to the person or the audit row.
 */
export async function failAttachmentAfterErrors(
  pool: PoolLike,
  candidate: ProcessingCandidate,
  reason: string,
  options: Pick<ProcessAttachmentOptions, 'onFailure'> = {},
): Promise<AttachmentWire | null> {
  const identity = { workspaceId: candidate.workspaceId, principalId: candidate.uploadedBy };
  const outcome = { kind: 'failed', reason, failureReason: null } as const;
  const settled = await withWorkspace(pool, identity, (client) =>
    settle(client, candidate.workspaceId, candidate.attachmentId, outcome),
  );
  if (settled !== null) {
    options.onFailure?.(candidate, reason);
    pushAttachment(settled);
  }
  return settled;
}

async function settle(
  client: PoolClient,
  workspaceId: string,
  attachmentId: string,
  outcome: Exclude<ProcessingOutcome, { kind: 'left' }>,
): Promise<AttachmentWire | null> {
  const row = await readAttachment(client, workspaceId, attachmentId, { forUpdate: true });
  if (row === null || row.status !== 'processing') return null;

  if (outcome.kind === 'ready') {
    await insertUnits(client, workspaceId, row, outcome.units);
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
      : { code: 'parse_failed', location: null, reason: outcome.failureReason };
  const ended = await updateAttachmentRow(
    client,
    workspaceId,
    row.id,
    'status = $3, stage = null, error_code = $4, error_location = $5::jsonb, error_reason = $6',
    [
      outcome.kind,
      error.code,
      error.location === null ? null : JSON.stringify(error.location),
      error.reason,
    ],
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
      ...(error.reason !== null ? { reason: error.reason } : {}),
    },
  });
  return toAttachmentWire(ended);
}

// -------------------------------------------------------------------------------------------
// The processor: serial, one per process
// -------------------------------------------------------------------------------------------

export interface AttachmentProcessor {
  /** Queues one attachment (after its upload committed) on its category's queue; one queued or
   *  in hand already, on either queue, is not queued again. */
  kick(candidate: QueuedAttachment): void;
  /** Queues every attachment still `processing`, in every workspace; resolves with how many it
   *  queued. */
  sweep(): Promise<number>;
  /** Resolves once everything queued so far, on both queues, has been processed. */
  idle(): Promise<void>;
  /** What its last sweep found waiting — how many, since when the oldest, when it looked
   *  (`platform_status` `attachmentProcessing`, AT4a design 7.6); `null` before its first. */
  lastSweep(): PlatformStatusAttachmentProcessingWire | null;
  /** Whether it hands documents, tables and PDFs to a parser (`ATTACHMENT_PARSER_SOCKET`): what
   *  says whether they may be uploaded at all (design 7.1, `attachmentCategoryAvailability`). */
  parserConfigured(): boolean;
  /** Asks its parser's `/healthz` once (design 7.6: every 30 seconds, from the background
   *  services) and keeps the answer; never throws. Nothing without a parser. */
  probeParser(): Promise<void>;
  /** Its parser as a service of `platform_status`' `health`, from its last probe; `null` without a
   *  parser (not listed). */
  parserHealth(): ServiceHealthWire | null;
}

/** The parser's name in `platform_status`' `health` (its compose service). */
export const ATTACHMENT_PARSER_SERVICE = 'attachment-parser';

/** The parser's last probe (`AttachmentProcessor.probeParser`). */
export interface AttachmentParserProbe {
  readonly healthy: boolean;
  readonly observedAt: string;
}

/**
 * The parser as `platform_status` lists it (design 7.6): `unknown` before the first probe, `ok`
 * when its `/healthz` answered 200, `down` when it did not (refused, gone, timed out, any other
 * status). Down is not a refusal of uploads: a file is taken and waits for it (design 7.1). One
 * that keeps restarting shows as probes going up and down while the count waiting
 * (`attachmentProcessing`) does not fall.
 */
export function attachmentParserServiceHealth(
  probe: AttachmentParserProbe | null,
): ServiceHealthWire {
  if (probe === null) {
    return {
      service: ATTACHMENT_PARSER_SERVICE,
      status: 'unknown',
      detail: 'not probed yet: the kernel asks its health check every 30 seconds',
    };
  }
  return probe.healthy
    ? {
        service: ATTACHMENT_PARSER_SERVICE,
        status: 'ok',
        detail: `answered its health check at ${probe.observedAt}`,
      }
    : {
        service: ATTACHMENT_PARSER_SERVICE,
        status: 'down',
        detail: `did not answer its health check at ${probe.observedAt}: documents, tables and PDFs are still taken, and one it has not read half an hour after its upload fails`,
      };
}

/** What a processing error leaves in the log: its kind and where in the code, never a word of the
 *  row or the message. */
export interface ProcessingErrorLogFields {
  /** The error's class (`error` for a database error), or what was thrown when not an Error. */
  readonly name: string;
  /** A SQLSTATE (`23514`) or a Node error code (`ECONNRESET`, `ERR_…`). */
  readonly code?: string;
  /** The database's own names for where a constraint failed: identifiers, not values. */
  readonly table?: string;
  readonly column?: string;
  readonly constraint?: string;
  /** The stack's `at` lines, after its message's lines. */
  readonly frames?: string;
}

const LOGGED_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const LOGGED_CODE = /^(?:[0-9A-Z]{5}|E[A-Z0-9_]{2,40}|ERR_[A-Z0-9_]{1,60})$/;

/**
 * What `main()` logs of an error thrown while processing an attachment (credentials review of
 * #1774). A constraint that fails while a parsed file is settled carries the row in the database
 * error's `detail` ("Failing row contains (…)") — a worksheet's name or a segment's text among it —
 * and `where`, `hint` and the message can quote SQL with its values; the kernel's stdout log is
 * readable from inside the platform (`container.logs_tail`). So it keeps the error's class, its
 * code, the table, column and constraint names when they are identifiers, and the stack's frames:
 * enough to find the failing statement in the code, nothing of what was in the file.
 */
export function processingErrorLogFields(error: unknown): ProcessingErrorLogFields {
  if (!(error instanceof Error)) return { name: error === null ? 'null' : typeof error };
  const own = error as unknown as Readonly<Record<string, unknown>>;
  const fields: { -readonly [K in keyof ProcessingErrorLogFields]: ProcessingErrorLogFields[K] } = {
    name: LOGGED_IDENTIFIER.test(error.name) ? error.name : 'Error',
  };
  if (typeof own.code === 'string' && LOGGED_CODE.test(own.code)) fields.code = own.code;
  for (const key of ['table', 'column', 'constraint'] as const) {
    const value = own[key];
    if (typeof value === 'string' && LOGGED_IDENTIFIER.test(value)) fields[key] = value;
  }
  const headLines = `${error.name}: ${error.message}`.split('\n').length;
  const frames = (error.stack ?? '')
    .split('\n')
    .slice(headLines)
    .filter((line) => /^\s+at /.test(line))
    .join('\n');
  if (frames !== '') fields.frames = frames;
  return fields;
}

/** What `main()` logs when processing one attachment throws: which file, in which workspace —
 *  ids, never its uploader or its content — and the error's kind ({@link processingErrorLogFields}).
 *  A sweep's own scan has no attachment: the kind alone. */
export interface ProcessingErrorLogEntry {
  readonly workspaceId?: string;
  readonly attachmentId?: string;
  readonly error: ProcessingErrorLogFields;
}

export function processingErrorLogEntry(
  error: unknown,
  candidate?: ProcessingCandidate,
): ProcessingErrorLogEntry {
  const fields = processingErrorLogFields(error);
  return candidate === undefined
    ? { error: fields }
    : { workspaceId: candidate.workspaceId, attachmentId: candidate.attachmentId, error: fields };
}

export interface AttachmentProcessorOptions extends ProcessAttachmentOptions {
  /** Called when processing one attachment throws (its transactions, not its content). */
  readonly onError?: (candidate: ProcessingCandidate, error: unknown) => void;
}

/**
 * A processor over `pool` (see the module comment). Two queues, each serial (design 7.2 item 1):
 * what the kernel reads itself (a text, an image), and what it hands to the parser (a document, a
 * table, a PDF) — a file the parser takes a minute over never holds up a text, and the parser gets
 * one file at a time (I-AP2). One set of what is queued or in hand spans both. The sweep scans on
 * the kernel's own login, as the retention sweep does, and each attachment is then read as its
 * uploader.
 */
export function createAttachmentProcessor(
  pool: PoolLike,
  options: AttachmentProcessorOptions = {},
): AttachmentProcessor {
  const queued = new Set<string>();
  /** Legacy 1059: how many times in a row the database refused what was read from each attachment
   *  ({@link refusedWhatWasRead}), and the kind of the last refusal (`processingErrorLogFields`: its
   *  class and code, nothing of the file). */
  const thrown = new Map<string, { readonly times: number; readonly last: string }>();
  const tails = { kernel: Promise.resolve(), parser: Promise.resolve() };
  let lastSweep: PlatformStatusAttachmentProcessingWire | null = null;
  const parser = options.parser ?? null;
  let parserProbe: AttachmentParserProbe | null = null;
  const keyOf = (candidate: ProcessingCandidate) =>
    `${candidate.workspaceId}:${candidate.attachmentId}`;

  const kick = (candidate: QueuedAttachment): void => {
    const key = keyOf(candidate);
    if (queued.has(key)) return;
    queued.add(key);
    const queue = isParsedCategory(candidate.category) ? 'parser' : 'kernel';
    const processing: ProcessingCandidate = {
      workspaceId: candidate.workspaceId,
      attachmentId: candidate.attachmentId,
      uploadedBy: candidate.uploadedBy,
    };
    tails[queue] = tails[queue].then(async () => {
      try {
        await processOrFail(key, processing);
      } finally {
        queued.delete(key);
      }
    });
  };

  /** Processes one attachment; once the database has refused what was read from it
   *  `ATTACHMENT_PROCESSING_MAX_ERRORS` times in a row, fails it instead (legacy 1059). A try that
   *  ends without throwing clears the count; an error that is not such a refusal leaves it as it
   *  is. Never throws: every error goes to `onError`. */
  const processOrFail = async (key: string, candidate: ProcessingCandidate): Promise<void> => {
    const before = thrown.get(key);
    if (before === undefined || before.times < ATTACHMENT_PROCESSING_MAX_ERRORS) {
      try {
        await processAttachment(pool, candidate, options);
        thrown.delete(key);
        return;
      } catch (err) {
        options.onError?.(candidate, err);
        if (!refusedWhatWasRead(err)) return;
        const fields = processingErrorLogFields(err);
        const times = (before?.times ?? 0) + 1;
        thrown.set(key, { times, last: `${fields.name} ${fields.code}` });
        if (times < ATTACHMENT_PROCESSING_MAX_ERRORS) return;
      }
    }
    const errors = thrown.get(key) as { readonly times: number; readonly last: string };
    try {
      await failAttachmentAfterErrors(
        pool,
        candidate,
        `the database refused what was read from it ${errors.times} times in a row (the last: ${errors.last})`,
        options,
      );
      thrown.delete(key);
    } catch (err) {
      // Not even the failure settles: kept, so the next sweep tries this again, not the reading.
      options.onError?.(candidate, err);
    }
  };

  return {
    kick,
    async sweep() {
      const scanClient = await pool.connect();
      let rows: {
        workspace_id: string;
        id: string;
        uploaded_by: string;
        category: AttachmentCategory;
        created_at: Date;
      }[];
      const observedAt = new Date().toISOString();
      try {
        const result = await scanClient.query<(typeof rows)[number]>(
          `select workspace_id, id, uploaded_by, category, created_at from attachments
            where status = 'processing'
            order by created_at, id`,
        );
        rows = result.rows;
      } finally {
        scanClient.release();
      }
      // A count and a time, nothing about any one file: the readout is a platform's, across
      // every workspace.
      // An attachment no longer processing is not tried again: nothing to count for it.
      const waiting = new Set(rows.map((row) => `${row.workspace_id}:${row.id}`));
      for (const key of thrown.keys()) if (!waiting.has(key)) thrown.delete(key);
      lastSweep = {
        processing: rows.length,
        oldestCreatedAt: rows[0]?.created_at.toISOString() ?? null,
        observedAt,
      };
      for (const row of rows) {
        kick({
          workspaceId: row.workspace_id,
          attachmentId: row.id,
          uploadedBy: row.uploaded_by,
          category: row.category,
        });
      }
      return rows.length;
    },
    async idle() {
      await Promise.all([tails.kernel, tails.parser]);
    },
    lastSweep() {
      return lastSweep;
    },
    parserConfigured() {
      return parser !== null;
    },
    async probeParser() {
      if (parser === null) return;
      const healthy = await parser.healthy().catch(() => false);
      parserProbe = { healthy, observedAt: new Date().toISOString() };
    },
    parserHealth() {
      return parser === null ? null : attachmentParserServiceHealth(parserProbe);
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

/** Whether the installed processor hands documents, tables and PDFs to a parser; `false` with none
 *  installed (a kernel that processes nothing takes none of them, design 7.1). */
export function attachmentParserConfigured(): boolean {
  return installedProcessor?.parserConfigured() ?? false;
}

/** The installed processor's parser as `platform_status` lists it, from memory (its last probe);
 *  `null` with none installed or no parser — then it is not listed (design 7.6). */
export function attachmentParserHealth(): ServiceHealthWire | null {
  return installedProcessor?.parserHealth() ?? null;
}

/** After an upload committed: queue it with the installed processor, if any. */
export function kickAttachmentProcessing(candidate: QueuedAttachment): void {
  installedProcessor?.kick(candidate);
}
