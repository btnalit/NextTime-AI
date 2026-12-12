import {
  ATTACHMENT_READ_MAX_CHARS,
  type AttachmentLocator,
  type AttachmentSummaryWire,
} from '@nexttime/shared';

/**
 * application/attachment/text (C-005 AT2; docs/console-backend-followup-design-2026-12-03.md §4.7,
 * §4.14): what a text file reads as — pure, no database.
 *
 * **The text.** The bytes as UTF-8 (the upload judged them valid, `sniff.ts`), a leading byte-order
 * mark dropped, every line break (`\r\n`, a lone `\r`) written `\n`. This one string is what is
 * screened (`screening.ts`), cut into segments, read back, inlined and counted: an agent reads
 * exactly what was screened.
 *
 * **A line.** A line of the text, its `\n` included (the last one may have none). A line longer
 * than {@link ATTACHMENT_LINE_MAX_CHARS} characters, its `\n` aside, counts as several lines: the
 * first {@link ATTACHMENT_LINE_MAX_CHARS} characters, the next as many, and so on — never splitting
 * a surrogate pair — the last one keeping the `\n`. So no line is longer than
 * `ATTACHMENT_READ_MAX_CHARS` and every read returns at least one whole line; a file written as one
 * line (minified JSON) still reads in parts. In a file whose lines are ordinary, a line number is
 * the one an editor shows. Characters are UTF-16 code units, as every other character limit on the
 * wire counts them.
 *
 * **A segment.** Consecutive lines, as many as fit in `ATTACHMENT_READ_MAX_CHARS` characters
 * (`attachment_segments`, one row each, in order). Every line is in exactly one segment, so a read
 * of at most `ATTACHMENT_READ_MAX_CHARS` characters touches at most two of them.
 */

/** The longest line, its `\n` aside (see the module comment). */
export const ATTACHMENT_LINE_MAX_CHARS = ATTACHMENT_READ_MAX_CHARS - 1;

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/** The text of a text file's bytes (see the module comment). Throws on bytes that are not UTF-8. */
export function decodeAttachmentText(bytes: Uint8Array): string {
  return decoder.decode(bytes).replace(/\r\n?/g, '\n');
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/**
 * Where each line of `text` starts, and then where the text ends: line `n` (from 1) is
 * `text.slice(starts[n - 1], starts[n])`, and there are `starts.length - 1` lines. Cutting from a
 * line's start gives the same lines again: a segment's text, cut by this, gives back its own lines.
 */
export function lineStarts(text: string): number[] {
  const starts: number[] = [];
  const end = text.length;
  let at = 0;
  while (at < end) {
    const newline = text.indexOf('\n', at);
    const contentEnd = newline === -1 ? end : newline;
    while (contentEnd - at > ATTACHMENT_LINE_MAX_CHARS) {
      let cut = at + ATTACHMENT_LINE_MAX_CHARS;
      if (isHighSurrogate(text.charCodeAt(cut - 1)) && isLowSurrogate(text.charCodeAt(cut))) {
        cut -= 1;
      }
      starts.push(at);
      at = cut;
    }
    starts.push(at);
    at = newline === -1 ? end : newline + 1;
  }
  starts.push(end);
  return starts;
}

/** The line (from 1) the character at `offset` is on. */
export function lineOfOffset(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 2;
  if (high < 0) return 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] as number) <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

export interface AttachmentSegment {
  readonly seq: number;
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/** The text's segments, in order (see the module comment); none for an empty text. A segment
 *  ends before each line of `breaks` — where a parsed file's units start (`units.ts`, AT4c), so no
 *  segment holds lines of two pages or worksheets. */
export function segmentsOf(
  text: string,
  starts: readonly number[],
  breaks: readonly number[] = [],
): AttachmentSegment[] {
  const segments: AttachmentSegment[] = [];
  const lines = starts.length - 1;
  const breakLines = new Set(breaks);
  let first = 1;
  while (first <= lines) {
    const begin = starts[first - 1] as number;
    let last = first;
    while (
      last < lines &&
      !breakLines.has(last + 1) &&
      (starts[last + 1] as number) - begin <= ATTACHMENT_READ_MAX_CHARS
    ) {
      last += 1;
    }
    segments.push({
      seq: segments.length,
      from: first,
      to: last,
      text: text.slice(begin, starts[last] as number),
    });
    first = last + 1;
  }
  return segments;
}

/** What reading a text found (`AttachmentSummaryWire`). */
export function textSummary(text: string, starts: readonly number[]): AttachmentSummaryWire {
  return {
    chars: text.length,
    lines: starts.length - 1,
    pages: null,
    sheets: null,
    rows: null,
    width: null,
    height: null,
    ocr: false,
  };
}

/** The lines `read_attachment` asks for, as a range: `whole` (or nothing) is every line. */
export interface RequestedLines {
  readonly from: number;
  readonly to: number;
  readonly whole: boolean;
}

/** Why a locator cannot be read from a text: a kind a text has no parts of, or a range that starts
 *  past its last line. */
export class UnreadableLocatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnreadableLocatorError';
  }
}

/** The lines `locator` asks for in a text of `lineCount` lines. */
export function requestedLines(
  locator: AttachmentLocator | undefined,
  lineCount: number,
): RequestedLines {
  if (locator === undefined || locator.kind === 'whole') {
    return { from: 1, to: lineCount, whole: true };
  }
  if (locator.kind !== 'lines') {
    throw new UnreadableLocatorError(`a text has lines, not ${locator.kind}`);
  }
  if (locator.from > lineCount) {
    throw new UnreadableLocatorError(
      `the text has ${lineCount} line${lineCount === 1 ? '' : 's'}: line ${locator.from} is past its end`,
    );
  }
  return { from: locator.from, to: Math.min(locator.to, lineCount), whole: false };
}

export interface LinesRead {
  readonly locator: AttachmentLocator;
  readonly text: string;
  readonly next: AttachmentLocator | null;
}

/**
 * The lines `requested` asks for, out of `segments` (in order, the first holding line
 * `requested.from`): as many whole lines as fit in `ATTACHMENT_READ_MAX_CHARS` characters.
 * `locator` is what came back — `whole` when the whole text was asked for and fits; `next` the
 * lines right after it, as many as were asked for, up to the last line (`null` past it).
 */
export function readLines(
  segments: readonly Pick<AttachmentSegment, 'from' | 'to' | 'text'>[],
  requested: RequestedLines,
  lineCount: number,
): LinesRead {
  if (lineCount === 0) return { locator: { kind: 'whole' }, text: '', next: null };
  const parts: string[] = [];
  let length = 0;
  let last = requested.from - 1;
  outer: for (const segment of segments) {
    if (segment.to < requested.from) continue;
    const starts = lineStarts(segment.text);
    for (let line = Math.max(segment.from, requested.from); line <= segment.to; line++) {
      if (line > requested.to) break outer;
      const index = line - segment.from;
      const piece = segment.text.slice(starts[index], starts[index + 1]);
      if (length + piece.length > ATTACHMENT_READ_MAX_CHARS) break outer;
      parts.push(piece);
      length += piece.length;
      last = line;
    }
  }
  if (last < requested.from) {
    // Every line fits a read (the module comment): only segments that do not hold the line asked
    // for get here.
    throw new Error(`readLines: no segment holds line ${requested.from}`);
  }
  const span = requested.to - requested.from + 1;
  const locator: AttachmentLocator =
    requested.whole && last === lineCount
      ? { kind: 'whole' }
      : { kind: 'lines', from: requested.from, to: last };
  const next: AttachmentLocator | null =
    last >= lineCount
      ? null
      : { kind: 'lines', from: last + 1, to: Math.min(lineCount, last + span) };
  return { locator, text: parts.join(''), next };
}
