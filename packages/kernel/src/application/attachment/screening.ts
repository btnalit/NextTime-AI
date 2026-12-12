import {
  type AttachmentErrorWire,
  type AttachmentLocator,
  SECRET_FIELD_MASK,
} from '@nexttime/shared';
import { redactSuspectedSecrets } from '../../governance/redaction/index.js';
import type { SealCheck } from '../eval-seal/index.js';
import { lineOfOffset } from './text.js';

/**
 * application/attachment/screening (C-005 AT2, I-AT5 检查先于可读): whether a text may be read by
 * an agent — before any of it is (`processing.ts`). Two checks, the ones every other way text
 * reaches an agent passes:
 *
 *   1. **Credentials** — `findSuspectedSecrets`' rule (`redactSuspectedSecrets`, a document's: no
 *      field-name rule), the one durable free text is refused by (`refuseCredentialText`).
 *      Over-refusing is the accepted failure mode there and here: a line that only looks like
 *      `name=value` or `Authorization: …` is refused, and the person edits it and uploads again.
 *      The refusal names the line of the first value found (`location`), never the value.
 *   2. **Evaluation content** — the evaluation seal (`application/eval-seal`'s `SealCheck`): a
 *      suite's canary, or a verbatim run of a holdout case's text. No location (I-E4: it would let
 *      someone find held-back text line by line).
 *
 * A file may be tens of millions of characters, and the kernel's event loop answers everyone, so
 * the text is read in parts and the loop is given back between them (`pause`). The credential
 * rule reads parts of whole lines (`credentialParts`), each with whole lines before it read again
 * — at least {@link CREDENTIAL_PART_OVERLAP_CHARS} characters of them. Today every value pattern
 * fires on the line that holds the value's name or a block's first line (`Authorization: Bearer`
 * with the token on the next line, `password: |`, `-----BEGIN … KEY-----`), so a part's edge
 * already never hides one; the overlap keeps that true for a rule that reads across lines. A text of at most {@link CREDENTIAL_PART_CHARS} characters is read in
 * one part, exactly as `findSuspectedSecrets` reads any other text; a longer one is read the same
 * way part by part, so the rule's reading of a whole document as JSON text applies to each part
 * that is JSON text from its start (a part that is not is read as text, by the value patterns,
 * which read `"password": "…"` as well).
 */

/** The most of a text the credential rule reads at a time. */
export const CREDENTIAL_PART_CHARS = 65_536;
/** How much of the text before a part is read again with it. */
export const CREDENTIAL_PART_OVERLAP_CHARS = 8192;

export type ScreeningVerdict =
  | { readonly passed: true }
  | { readonly passed: false; readonly error: AttachmentErrorWire };

/** A worksheet whose name is screened with the text (AT4c): its place, its name, and the run of
 *  global lines its rows are. */
export interface ScreenedSheet {
  readonly ordinal: number;
  readonly name: string;
  readonly firstLine: number;
  readonly lineCount: number;
}

/**
 * What screening a parsed file takes beside its text (C-005 AT4c, docs/attachment-parser-design-
 * 2026-12-11.md 7.3, 7.4): where a line is, as a location others may read (a page; a worksheet by
 * its place, never its name), and a table's worksheets, whose names are content but not in the
 * text. Where a worksheet's name is, is that worksheet by its place.
 */
export interface ScreeningPlaces {
  readonly locationOfLine: (line: number) => AttachmentLocator;
  readonly sheets: readonly ScreenedSheet[];
  readonly locationOfSheetName: (ordinal: number) => AttachmentLocator;
}

/**
 * A worksheet's name as the credential rule reads it (design 7.4 item 1): the name as a line, then
 * its worksheet's opening whole lines — at least {@link CREDENTIAL_PART_OVERLAP_CHARS} characters
 * of them, or all of them — so a name that is a value's name with the value in A1 is read as one.
 * The name only takes part in the check: it is never in the text handed out.
 */
export function sheetNameScreenedText(
  sheet: ScreenedSheet,
  text: string,
  starts: readonly number[],
): string {
  const begin = starts[sheet.firstLine - 1] ?? text.length;
  const lastLine = sheet.firstLine + sheet.lineCount - 1;
  let through = sheet.firstLine - 1;
  while (
    through < lastLine &&
    (starts[through] as number) - begin < CREDENTIAL_PART_OVERLAP_CHARS
  ) {
    through += 1;
  }
  return `${sheet.name}\n${text.slice(begin, starts[through] ?? text.length)}`;
}

/** The place of the first worksheet whose name the credential rule finds something in, read as
 *  {@link sheetNameScreenedText}, or `null`. */
async function firstSheetNameWithCredential(
  sheets: readonly ScreenedSheet[],
  text: string,
  starts: readonly number[],
  pause: () => Promise<void>,
): Promise<number | null> {
  for (const sheet of sheets) {
    if (redactSuspectedSecrets(sheetNameScreenedText(sheet, text, starts)).count > 0) {
      return sheet.ordinal;
    }
    await pause();
  }
  return null;
}

/** The first character `redacted` changed of `original`, or `null` when it changed none. */
function firstChange(original: string, redacted: string): number | null {
  const shorter = Math.min(original.length, redacted.length);
  for (let at = 0; at < shorter; at++) {
    if (original.charCodeAt(at) !== redacted.charCodeAt(at)) return at;
  }
  return original.length === redacted.length ? null : shorter;
}

/** One part the credential rule reads: `[start, end)` of the text, whole lines — the lines
 *  `fresh` onwards read for the first time, those before it read again. */
export interface CredentialPart {
  readonly start: number;
  readonly fresh: number;
  readonly end: number;
}

/** The parts of a text with lines `starts` (`text.ts`): consecutive runs of whole lines of at
 *  most {@link CREDENTIAL_PART_CHARS} characters read for the first time (a line is never longer),
 *  each with the whole lines before it until at least {@link CREDENTIAL_PART_OVERLAP_CHARS}
 *  characters, or the text's start, are read again. */
export function* credentialParts(starts: readonly number[]): Generator<CredentialPart> {
  const lines = starts.length - 1;
  let first = 1;
  while (first <= lines) {
    const begin = starts[first - 1] as number;
    let last = first;
    while (last < lines && (starts[last + 1] as number) - begin <= CREDENTIAL_PART_CHARS) last += 1;
    let readFrom = first;
    while (
      readFrom > 1 &&
      begin - (starts[readFrom - 1] as number) < CREDENTIAL_PART_OVERLAP_CHARS
    ) {
      readFrom -= 1;
    }
    yield { start: starts[readFrom - 1] as number, fresh: begin, end: starts[last] as number };
    first = last + 1;
  }
}

/** Where the first suspected credential of `text` starts, or `null` when it holds none. */
export async function firstSuspectedCredential(
  text: string,
  starts: readonly number[],
  pause: () => Promise<void>,
): Promise<number | null> {
  for (const { start, end } of credentialParts(starts)) {
    const part = text.slice(start, end);
    const redacted = redactSuspectedSecrets(part);
    if (redacted.count > 0) {
      const changed = firstChange(part, String(redacted.value));
      return start + (changed ?? 0);
    }
    await pause();
  }
  return null;
}

/**
 * The verdict on `text` (its lines `starts`, `text.ts`): a suspected credential first — its line —
 * then evaluation content. `seal` is the workspace's (`loadSealCheck`), `null` when it has no
 * suite. A parsed file's `places` (AT4c) say where a line is, and give its worksheets' names to
 * screen: credentials in the text, then in the names; then evaluation content in the text, then in
 * the names.
 */
export async function screenAttachmentText(
  text: string,
  starts: readonly number[],
  seal: SealCheck | null,
  pause: () => Promise<void>,
  places?: ScreeningPlaces,
): Promise<ScreeningVerdict> {
  const credentialAt = await firstSuspectedCredential(text, starts, pause);
  if (credentialAt !== null) {
    const line = lineOfOffset(starts, credentialAt);
    return credentialSuspected(
      places?.locationOfLine(line) ?? { kind: 'lines', from: line, to: line },
    );
  }
  const sheets = places?.sheets ?? [];
  const sheetAt = await firstSheetNameWithCredential(sheets, text, starts, pause);
  if (sheetAt !== null && places !== undefined) {
    return credentialSuspected(places.locationOfSheetName(sheetAt));
  }
  if (seal !== null) {
    const withheld =
      (await seal.withholdsLongText(text, pause)) ||
      (sheets.length > 0 &&
        (await seal.withholdsLongText(sheets.map((sheet) => sheet.name).join('\n'), pause)));
    if (withheld) {
      return {
        passed: false,
        error: { code: 'evaluation_content_withheld', location: null, reason: null },
      };
    }
  }
  return { passed: true };
}

function credentialSuspected(location: AttachmentLocator): ScreeningVerdict {
  return { passed: false, error: { code: 'credential_suspected', location, reason: null } };
}

/**
 * A read of a file's text as the platform hands it out — a `read_attachment` part, and the prompt's
 * whole text or first lines (`reads.ts`) — under the credential rule in force now, as every other
 * stored free text reads (`substrate/redaction/shown-text`). `text` is whole lines; `before` is the
 * whole lines right before them, at least {@link CREDENTIAL_PART_OVERLAP_CHARS} characters of them
 * or every one from the first line (`''` for a read from the first line), so the rule reads the two
 * together as the screening reads each of its parts (`credentialParts`). The file was screened
 * once, when it was processed: a rule added since may find something in it.
 *
 * When the rule finds nothing, `text` reads as it is stored. When it finds anything, the read is
 * withheld: every line of `text` reads `[redacted]` (an empty one stays empty), its line breaks
 * kept, so line numbers and a read's `next` stay those of the stored text and the reader can go on
 * past it. Withheld, not masked value by value: a rule may fire on the line that names a value —
 * `Authorization: Bearer` with the token on the next line, YAML's `password: |` — and change only
 * that line, leaving the value as it is; and that line may be before the read. Withholding covers
 * the value wherever it is from what the rule found. Over-withholding is the accepted failure mode
 * here, as over-refusing is at processing; and a file processed under today's rule passed it, so
 * every read of it is as stored.
 *
 * `screened`, when given, is what the rule reads in place of `before + text`: a table's, with each
 * worksheet's name as a line before its first row (AT4c-2, design 7.4 item 1, `reads.ts`).
 */
export function shownAttachmentText(text: string, before = '', screened?: string): string {
  return attachmentTextWithheld(screened ?? before + text) ? withheldAttachmentText(text) : text;
}

/** Whether the credential rule in force now finds anything in `screened` — a part of a file's
 *  text and what it is read with ({@link shownAttachmentText}). */
export function attachmentTextWithheld(screened: string): boolean {
  return redactSuspectedSecrets(screened).count > 0;
}

/** `text` withheld ({@link shownAttachmentText}): every line `[redacted]`, an empty one empty,
 *  its line breaks kept. */
export function withheldAttachmentText(text: string): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? '' : SECRET_FIELD_MASK))
    .join('\n');
}

/** Gives the event loop back: whatever else is waiting runs before the next part is read. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
