import {
  ATTACHMENT_SHEET_NAME_MAX_CHARS,
  type AttachmentLocator,
  type AttachmentParseUnit,
  type AttachmentParserCategory,
  type AttachmentSummaryWire,
  attachmentSheetOrdinalRef,
  readAttachmentSheetRef,
} from '@nexttime/shared';
import { shownFreeText } from '../../governance/redaction/index.js';
import type { ScreeningPlaces } from './screening.js';
import { type AttachmentSegment, lineStarts } from './text.js';

/**
 * application/attachment/units (C-005 AT4c; docs/attachment-parser-design-2026-12-11.md §3, 7.2
 * item 3, 7.3): a parsed file's text and its units — pure, no database.
 *
 * **The text.** The parser's answer is not trusted (I-AP3) and counts no lines (I-AP4): each unit's
 * text is normalized here — every `\r\n` and lone `\r` written `\n`, every C0 control character but
 * tab and line feed dropped and DEL with them, a lone surrogate written U+FFFD (the database could
 * not keep it as it is, and the text screened must be the text stored), and a `\n` added to one that
 * is not empty and does not end in one — and the units joined in order into one string. From there
 * it is a text file's text: lines (`lineStarts`), screening, segments. Each unit's text ends in a
 * line break, so no line runs from one unit into the next; one that already ended in a break before
 * keeps the empty line after it as its own (a document ending in an empty paragraph).
 *
 * **A unit.** A PDF's page or a table's worksheet (a document has none: its text is one body):
 * its place (from 1), its name (a worksheet's), the global line its text starts on and how many
 * lines it holds — 0 for an empty page or worksheet, starting where the next one does. Units follow
 * one another and cover every line of the text, and no segment holds lines of two of them
 * ({@link unitsCover}): reading by page or by row is only a shift of line numbers.
 */

/** A unit as `attachment_units` keeps it. */
export interface AttachmentUnit {
  readonly ordinal: number;
  readonly kind: 'page' | 'sheet';
  /** A worksheet's name (content: its uploader's alone, I-AP5); `null` for a page. */
  readonly name: string | null;
  readonly firstLine: number;
  readonly lineCount: number;
}

/** A parsed file's text, its lines (`lineStarts`) and its units (none for a document). */
export interface ParsedText {
  readonly text: string;
  readonly starts: number[];
  readonly units: readonly AttachmentUnit[];
}

/** Every C0 control character but tab (U+0009) and line feed (U+000A), and DEL. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are the point.
const DROPPED_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** A UTF-16 surrogate with no partner (code units: no `u` flag). */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** A unit's text as the kernel keeps it (see the module comment). */
export function normalizedUnitText(text: string): string {
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(DROPPED_CONTROLS, '')
    .replace(LONE_SURROGATE, '\ufffd');
  return normalized === '' || normalized.endsWith('\n') ? normalized : `${normalized}\n`;
}

/** How many of the first `lines` line starts come before `offset`. */
function linesBefore(starts: readonly number[], lines: number, offset: number): number {
  let low = 0;
  let high = lines;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((starts[middle] as number) < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The text of a parsed file's units, its lines and its units (see the module comment). The
 *  units are the answer's, checked (`attachmentParseResultSchemaFor`): one kind, in order. */
export function parsedTextOf(units: readonly AttachmentParseUnit[]): ParsedText {
  const parts = units.map((unit) => normalizedUnitText(unit.text));
  const offsets: number[] = [];
  let length = 0;
  for (const part of parts) {
    offsets.push(length);
    length += part.length;
  }
  offsets.push(length);
  const text = parts.join('');
  const starts = lineStarts(text);
  const lines = starts.length - 1;
  const kept: AttachmentUnit[] = [];
  for (const [index, unit] of units.entries()) {
    if (unit.kind === 'body') continue;
    const before = linesBefore(starts, lines, offsets[index] as number);
    const through = linesBefore(starts, lines, offsets[index + 1] as number);
    kept.push({
      ordinal: index + 1,
      kind: unit.kind,
      name: unit.kind === 'sheet' ? unit.name : null,
      firstLine: before + 1,
      lineCount: through - before,
    });
  }
  return { text, starts, units: kept };
}

/** The lines (from 1) units start on — where a segment must end before (`segmentsOf`). */
export function unitBreaks(units: readonly AttachmentUnit[]): number[] {
  return units.map((unit) => unit.firstLine);
}

/**
 * Whether `units` follow one another from line 1 and cover all `lineCount` lines, in place order,
 * with no segment holding lines of two of them (the module comment). A document's (no units) only
 * has nothing to cover. False is the kernel's own defect: the processing fails the file and
 * writes nothing (design 7.3).
 */
export function unitsCover(
  units: readonly AttachmentUnit[],
  lineCount: number,
  segments: readonly Pick<AttachmentSegment, 'from' | 'to'>[],
): boolean {
  if (units.length === 0) return true;
  let next = 1;
  for (const [index, unit] of units.entries()) {
    if (unit.ordinal !== index + 1 || unit.firstLine !== next || unit.lineCount < 0) return false;
    next += unit.lineCount;
  }
  if (next !== lineCount + 1) return false;
  return segments.every((segment) => {
    const unit = unitOfLine(units, segment.from);
    return unit !== null && segment.to <= unit.firstLine + unit.lineCount - 1;
  });
}

/** The unit holding global line `line`, or `null` when none does. */
export function unitOfLine(units: readonly AttachmentUnit[], line: number): AttachmentUnit | null {
  let low = 0;
  let high = units.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const unit = units[middle] as AttachmentUnit;
    if (line < unit.firstLine) high = middle - 1;
    else if (line >= unit.firstLine + unit.lineCount) low = middle + 1;
    else return unit;
  }
  return null;
}

/**
 * Where global line `line` of a `category` file is, as a location others may read (design 7.4
 * item 2): a document's line; a PDF's page; a table's worksheet by its place (`#<ordinal>`, never
 * its name) and the row within it.
 */
export function locationOfLine(
  category: AttachmentParserCategory,
  units: readonly AttachmentUnit[],
  line: number,
): AttachmentLocator {
  const unit = category === 'document' ? null : unitOfLine(units, line);
  if (unit === null) return { kind: 'lines', from: line, to: line };
  if (unit.kind === 'page') return { kind: 'pages', from: unit.ordinal, to: unit.ordinal };
  const row = line - unit.firstLine + 1;
  return { kind: 'rows', sheet: attachmentSheetOrdinalRef(unit.ordinal), from: row, to: row };
}

/** Where a worksheet's name is, as a location others may read: the worksheet by its place. */
export function locationOfSheetName(ordinal: number): AttachmentLocator {
  return { kind: 'rows', sheet: attachmentSheetOrdinalRef(ordinal), from: 1, to: 1 };
}

/**
 * How a worksheet is named to its uploader and their agent — the prompt's list, a read's answer and
 * `next`, a Turn's `usedAttachments` (design 7.4 items 3, 4): by its name when that reads back as
 * itself — nothing in it the credential rule in force now finds or a reader cannot see
 * (`shownFreeText` leaves it as it is), no longer than a locator holds, not written like a place —
 * else by its place, `#<ordinal>`, which a read takes as well. A name the rule finds is never shown.
 */
export function shownSheetRef(unit: Pick<AttachmentUnit, 'ordinal' | 'name'>): string {
  const name = unit.name;
  return name !== null &&
    name.length <= ATTACHMENT_SHEET_NAME_MAX_CHARS &&
    readAttachmentSheetRef(name).kind === 'name' &&
    shownFreeText(name) === name
    ? name
    : attachmentSheetOrdinalRef(unit.ordinal);
}

/** What screening a parsed `category` file takes beside its text (`screenAttachmentText`): where
 *  its lines are, and its worksheets' names to screen. */
export function screeningPlacesOf(
  category: AttachmentParserCategory,
  parsed: ParsedText,
): ScreeningPlaces {
  return {
    locationOfLine: (line) => locationOfLine(category, parsed.units, line),
    sheets: parsed.units.flatMap((unit) =>
      unit.kind === 'sheet' && unit.name !== null
        ? [
            {
              ordinal: unit.ordinal,
              name: unit.name,
              firstLine: unit.firstLine,
              lineCount: unit.lineCount,
            },
          ]
        : [],
    ),
    locationOfSheetName,
  };
}

/** What reading a `category` file found (design 7.3 摘要): a document's characters and lines; a
 *  PDF's and its pages; a table's characters, worksheets and rows (its worksheets' lines together —
 *  a table's lines are its rows). */
export function parsedSummary(
  category: AttachmentParserCategory,
  parsed: ParsedText,
): AttachmentSummaryWire {
  const lines = parsed.starts.length - 1;
  return {
    chars: parsed.text.length,
    lines: category === 'table' ? null : lines,
    pages: category === 'pdf' ? parsed.units.length : null,
    sheets: category === 'table' ? parsed.units.length : null,
    rows: category === 'table' ? lines : null,
    width: null,
    height: null,
    ocr: false,
  };
}
