import { z } from 'zod';
import { ATTACHMENT_FILE_BYTES_CEILING, type AttachmentFailureReason } from './attachment.js';
import type { AttachmentCategory } from './enums.js';

/**
 * attachment-parser (C-005, AT4; docs/attachment-parser-design-2026-12-11.md §6.2, §6.3): the
 * protocol between the kernel and the attachment parser — the service that reads documents,
 * tables and PDFs in a container with no network, no credentials and nowhere to write — and the
 * limits it holds a file to. The kernel and the parser take both from here; neither is a
 * capability, so neither is in the wire contract's snapshot.
 *
 * The parser's answer is not trusted (I-P3): the kernel refuses one this schema refuses, then
 * screens and splits the text as it does a text file's (I-P4). Nothing from the answer but the
 * text and its units is used. The kernel never sends the parser a file's name, its uploader or
 * its workspace.
 *
 *   POST /v1/parse           content-type application/octet-stream, content-length required,
 *                            `x-attachment-category: pdf | document | table`, the file's bytes
 *     200 application/json   {@link AttachmentParseResultSchema}
 *     400 / 413 / 503        not about this file: the kernel sent it wrong, it is over
 *                            `requestBytes`, or the parser is busy or starting — the kernel
 *                            treats each as not having reached the parser
 *   GET /healthz → 200       answered by the parser's own process, never queued behind a parse
 *
 * Over HTTP/1.1 on a Unix socket, one request at a time (a second answers 503).
 */

const MIB = 1024 * 1024;

export const ATTACHMENT_PARSER_PROTOCOL_VERSION = 1;

/** The categories the parser reads; text and images stay the kernel's own. */
export const ATTACHMENT_PARSER_CATEGORY_VALUES = [
  'pdf',
  'document',
  'table',
] as const satisfies readonly AttachmentCategory[];
export type AttachmentParserCategory = (typeof ATTACHMENT_PARSER_CATEGORY_VALUES)[number];
export const AttachmentParserCategorySchema = z.enum(ATTACHMENT_PARSER_CATEGORY_VALUES);

export const ATTACHMENT_PARSER_PARSE_PATH = '/v1/parse';
export const ATTACHMENT_PARSER_HEALTH_PATH = '/healthz';
export const ATTACHMENT_PARSER_CATEGORY_HEADER = 'x-attachment-category';

/**
 * What became of a file: `parsed` (its text, unit by unit), `encrypted` (it needs a password to
 * open — never opened), or `unreadable` (with why: {@link ATTACHMENT_PARSE_FAILURE_VALUES}).
 */
export const ATTACHMENT_PARSE_OUTCOME_VALUES = ['parsed', 'encrypted', 'unreadable'] as const;
export type AttachmentParseOutcome = (typeof ATTACHMENT_PARSE_OUTCOME_VALUES)[number];

/**
 * Why the parser could not read a file: `damaged` (broken, or not what its type says — a macro
 * workbook, a template, a `.docx` that is a workbook), `over_limit` (past one of
 * {@link ATTACHMENT_PARSER_LIMITS}), `timed_out` (past the parse time). The kernel's own
 * `unavailable` — it never got an answer — is never the parser's.
 */
export const ATTACHMENT_PARSE_FAILURE_VALUES = [
  'damaged',
  'over_limit',
  'timed_out',
] as const satisfies readonly AttachmentFailureReason[];
export type AttachmentParseFailure = (typeof ATTACHMENT_PARSE_FAILURE_VALUES)[number];

/**
 * A file's own divisions (design §3 单元): a PDF's pages, a table's worksheets (the visible ones,
 * in order, each with its name). A document has none of its own — Word's pages are layout, not
 * in the file — so its text is one `body`.
 */
export const ATTACHMENT_PARSER_UNIT_KIND = {
  pdf: 'page',
  table: 'sheet',
  document: 'body',
} as const satisfies Record<AttachmentParserCategory, string>;

/**
 * What the parser holds a file to (design §6.3). Past any of them the file is `unreadable`, never
 * cut short: an agent given part of a file would answer from it without knowing.
 *   - `requestBytes`: the request body — the largest file the platform settings allow
 *     (`ATTACHMENT_FILE_BYTES_CEILING`); past it the parser answers 413 without reading the body;
 *   - `childHeapMib`: the heap of the process that reads one file;
 *   - `zipEntries`, `partBytes`, `partsTotalBytes`, `xmlDepth`: an Office file's ZIP entries, one
 *     part it reads unpacked, the parts it reads unpacked together, XML nesting (past it: `damaged`);
 *   - `pdfPages`, `sheets` (visible ones): units;
 *   - `sheetNameChars`: a worksheet's name (Excel's own bound is 31; other programs write longer
 *     ones) — past it, as with a name holding a control character or two names alike, `damaged`;
 *   - `textChars`, `lines`: the text extracted, all units together;
 *   - `responseBytes`: the most of an answer the kernel reads (past it: `damaged`, and an error
 *     log line of a fixed kind).
 */
export const ATTACHMENT_PARSER_LIMITS = {
  requestBytes: ATTACHMENT_FILE_BYTES_CEILING,
  childHeapMib: 512,
  zipEntries: 5_000,
  partBytes: 128 * MIB,
  partsTotalBytes: 256 * MIB,
  xmlDepth: 256,
  pdfPages: 2_000,
  sheets: 200,
  sheetNameChars: 255,
  textChars: 10_000_000,
  lines: 2_000_000,
  responseBytes: 64 * MIB,
} as const;

/**
 * The time the parser gives one file (`timed_out` past it): `ATTACHMENT_PARSE_TIMEOUT_MS`, 60
 * seconds unless configured. It depends on the host's CPU, so it is the one limit an operator may
 * set; compose hands the same value to the kernel and the parser, and the kernel waits
 * {@link ATTACHMENT_PARSE_READ_MARGIN_MS} longer ({@link attachmentParseReadTimeoutMs}), so a slow
 * file is the parser's `timed_out`, not a lost answer.
 */
export const ATTACHMENT_PARSE_TIMEOUT_ENV = 'ATTACHMENT_PARSE_TIMEOUT_MS';
export const ATTACHMENT_PARSE_TIMEOUT_DEFAULT_MS = 60_000;
export const ATTACHMENT_PARSE_TIMEOUT_MIN_MS = 1_000;
export const ATTACHMENT_PARSE_TIMEOUT_MAX_MS = 600_000;
export const ATTACHMENT_PARSE_READ_MARGIN_MS = 15_000;

/** The parse time `raw` (the variable's value, unset or empty for the default) configures; throws,
 *  naming the variable, for one that is not a whole number of milliseconds in range. */
export function attachmentParseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw === '') return ATTACHMENT_PARSE_TIMEOUT_DEFAULT_MS;
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (
    !Number.isSafeInteger(value) ||
    value < ATTACHMENT_PARSE_TIMEOUT_MIN_MS ||
    value > ATTACHMENT_PARSE_TIMEOUT_MAX_MS
  ) {
    throw new Error(
      `${ATTACHMENT_PARSE_TIMEOUT_ENV} must be a whole number of milliseconds from ${ATTACHMENT_PARSE_TIMEOUT_MIN_MS} to ${ATTACHMENT_PARSE_TIMEOUT_MAX_MS}`,
    );
  }
  return value;
}

/** How long the kernel waits for the parser's answer to a file given `parseTimeoutMs`. */
export function attachmentParseReadTimeoutMs(parseTimeoutMs: number): number {
  return parseTimeoutMs + ATTACHMENT_PARSE_READ_MARGIN_MS;
}

const unitText = z.string();

/** One unit of a parsed file, its text `\n`-separated. The parser counts no lines and splits
 *  nothing (I-P4); the kernel normalizes the text before it screens it. */
export const AttachmentParseUnitSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('page'), number: z.number().int().min(1), text: unitText }).strict(),
  z
    .object({
      kind: z.literal('sheet'),
      ordinal: z.number().int().min(1),
      name: z.string(),
      text: unitText,
    })
    .strict(),
  z.object({ kind: z.literal('body'), text: unitText }).strict(),
]);
export type AttachmentParseUnit = z.infer<typeof AttachmentParseUnitSchema>;

/** Lines of `text` as the parser's limit counts them: each `\n` ends one, and text after the last
 *  is one more. */
function linesOf(text: string): number {
  let lines = 0;
  let at = text.indexOf('\n');
  while (at !== -1) {
    lines += 1;
    at = text.indexOf('\n', at + 1);
  }
  return text.length > 0 && !text.endsWith('\n') ? lines + 1 : lines;
}

type ParseResultShape = {
  readonly outcome: AttachmentParseOutcome;
  readonly reason: AttachmentParseFailure | null;
  readonly units: readonly AttachmentParseUnit[];
};

/** The protocol's rules across fields (see {@link AttachmentParseResultSchema}); whether `value`
 *  keeps every one. */
function checkParseResult(value: ParseResultShape, ctx: z.RefinementCtx): boolean {
  let kept = true;
  const issue = (path: (string | number)[], message: string) => {
    kept = false;
    ctx.addIssue({ code: 'custom', path, message });
  };
  if ((value.reason !== null) !== (value.outcome === 'unreadable')) {
    issue(['reason'], 'a reason exactly when unreadable');
  }
  if (value.units.length > 0 !== (value.outcome === 'parsed')) {
    issue(['units'], 'units exactly when parsed');
    return false;
  }
  const first = value.units[0];
  if (first === undefined) return kept;
  let chars = 0;
  let lines = 0;
  for (const [index, unit] of value.units.entries()) {
    chars += unit.text.length;
    lines += linesOf(unit.text);
    if (unit.kind !== first.kind) {
      issue(['units', index, 'kind'], 'one kind of unit in an answer');
      continue;
    }
    if (unit.kind === 'body' && index > 0) {
      issue(['units', index], 'a document is one body');
    } else if (unit.kind === 'page' && unit.number !== index + 1) {
      issue(['units', index, 'number'], 'pages numbered from 1, one after another');
    } else if (unit.kind === 'sheet' && unit.ordinal !== index + 1) {
      issue(['units', index, 'ordinal'], 'worksheets numbered from 1, one after another');
    }
  }
  if (chars > ATTACHMENT_PARSER_LIMITS.textChars || lines > ATTACHMENT_PARSER_LIMITS.lines) {
    issue(['units'], 'more text than the parser reads');
  }
  return kept;
}

const parseResultObject = z
  .object({
    protocol: z.literal(ATTACHMENT_PARSER_PROTOCOL_VERSION),
    outcome: z.enum(ATTACHMENT_PARSE_OUTCOME_VALUES),
    reason: z.enum(ATTACHMENT_PARSE_FAILURE_VALUES).nullable(),
    units: z.array(AttachmentParseUnitSchema),
  })
  .strict();

/**
 * The parser's answer to `POST /v1/parse` (200). `reason` exactly when `unreadable`; `units`
 * exactly when `parsed`, at least one then (a PDF has a page, a workbook a visible worksheet; one
 * with none is `damaged`), all of one kind, pages and worksheets numbered from 1 one after another,
 * a document one `body`; their text together within `ATTACHMENT_PARSER_LIMITS.textChars` and
 * `.lines`. Whether the kind is the category's is {@link attachmentParseResultSchemaFor}'s.
 */
export const AttachmentParseResultSchema = parseResultObject.superRefine((value, ctx) => {
  checkParseResult(value, ctx);
});
export type AttachmentParseResult = z.infer<typeof AttachmentParseResultSchema>;

/** {@link AttachmentParseResultSchema} for a file of `category`: its units are that category's
 *  kind ({@link ATTACHMENT_PARSER_UNIT_KIND}). */
export function attachmentParseResultSchemaFor(category: AttachmentParserCategory) {
  const kind = ATTACHMENT_PARSER_UNIT_KIND[category];
  return parseResultObject.superRefine((value, ctx) => {
    if (!checkParseResult(value, ctx)) return;
    const first = value.units[0];
    if (first !== undefined && first.kind !== kind) {
      ctx.addIssue({
        code: 'custom',
        path: ['units', 0, 'kind'],
        message: `a ${category} answer is ${kind} units`,
      });
    }
  });
}
