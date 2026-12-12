import {
  ATTACHMENT_READ_MAX_CHARS,
  type AttachmentLocator,
  type AttachmentParserCategory,
  readAttachmentSheetRef,
} from '@nexttime/shared';
import {
  type LinesRead,
  type RequestedLines,
  UnreadableLocatorError,
  lineStarts,
  requestedLines,
} from './text.js';
import type { AttachmentUnit } from './units.js';

/**
 * application/attachment/unit-reads (C-005 AT4c-2; docs/attachment-parser-design-2026-12-11.md
 * 7.3, 7.4 item 4): what a `read_attachment` locator asks for of a parsed file, as a run of global
 * lines, and the answer written back in the locator's own terms — pure, no database. A file's units
 * follow one another and cover its text (`unitsCover`, asserted when it was processed), so a page
 * or a worksheet's rows are a shift of line numbers, and the read itself is a text's (`readLines`).
 *
 *   - **document**: `lines`, or the whole, as a text file.
 *   - **pdf**: `pages`, `lines`, or the whole. A `pages` read gives the whole pages that fit in one
 *     read, never part of one; when not even its first page fits, the lines of that page's start
 *     that do, as `lines`, with `next` the rest of that page. An empty page reads as nothing, in its
 *     place. A read of several pages is their text joined: nothing in it marks where a page ends.
 *   - **table**: `rows` of one worksheet, counted from 1 as the worksheet counts them, an empty row
 *     in its place; the worksheet by `#<place>` or exactly by its name (`readAttachmentSheetRef`).
 *     The whole when it fits in one read, else the rows of its first worksheet that has any. `next`
 *     goes on to the next worksheet that has rows, so following `next` reaches the end of the file.
 *
 * A locator its category has no parts of is refused (400 `invalid_params`), as `pages` is of a
 * text. A refusal never names a worksheet (design 7.4 item 5): the caller wrote the name, and the
 * refusal is read beyond its uploader. How the answer names one is the caller's to say
 * ({@link SheetRefOf}, `reads.ts`).
 */

/** How an answer names a worksheet: by its name when that reads back as itself, else by place. */
export type SheetRefOf = (unit: AttachmentUnit) => string;

/** What a locator asks for of a parsed file: the global lines, and what to answer in. */
export type UnitRequest =
  | { readonly kind: 'lines'; readonly requested: RequestedLines }
  | {
      readonly kind: 'pages';
      readonly from: number;
      readonly to: number;
      readonly requested: RequestedLines;
    }
  | { readonly kind: 'rows'; readonly sheet: AttachmentUnit; readonly requested: RequestedLines };

const CATEGORY_NAME: Readonly<Record<AttachmentParserCategory, string>> = {
  document: 'a document',
  pdf: 'a PDF',
  table: 'a table',
};

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

/** The last line (global) a unit holds; one before its first for an empty unit. */
function lastLineOf(unit: AttachmentUnit): number {
  return unit.firstLine + unit.lineCount - 1;
}

/** The worksheet `sheet` names among `units`, or `undefined` (see the module comment). */
function sheetNamed(units: readonly AttachmentUnit[], sheet: string): AttachmentUnit | undefined {
  const ref = readAttachmentSheetRef(sheet);
  if (ref.kind === 'ordinal') {
    return ref.ordinal === null
      ? undefined
      : units.find((unit) => unit.kind === 'sheet' && unit.ordinal === ref.ordinal);
  }
  return units.find((unit) => unit.kind === 'sheet' && unit.name === ref.name);
}

function rowsOf(sheet: AttachmentUnit, from: number, to: number): UnitRequest {
  if (from > sheet.lineCount) {
    throw new UnreadableLocatorError(
      `the worksheet has ${plural(sheet.lineCount, 'row')}: row ${from} is past its end`,
    );
  }
  return {
    kind: 'rows',
    sheet,
    requested: {
      from: sheet.firstLine + from - 1,
      to: sheet.firstLine + Math.min(to, sheet.lineCount) - 1,
      whole: false,
    },
  };
}

/**
 * What `locator` asks for of a parsed `category` file of `lineCount` lines and `chars` characters
 * whose units are `units` (see the module comment). Throws `UnreadableLocatorError` for a locator
 * the category has no parts of, a page, worksheet or row past the end, and a worksheet it has not.
 */
export function requestedUnitPart(
  category: AttachmentParserCategory,
  locator: AttachmentLocator | undefined,
  units: readonly AttachmentUnit[],
  lineCount: number,
  chars: number,
): UnitRequest {
  const kind = locator?.kind ?? 'whole';
  if (category === 'document' && (kind === 'pages' || kind === 'rows')) {
    throw new UnreadableLocatorError(`${CATEGORY_NAME.document} is read by lines, not ${kind}`);
  }
  if (category === 'pdf') {
    if (locator?.kind === 'rows') {
      throw new UnreadableLocatorError(`${CATEGORY_NAME.pdf} is read by pages or lines, not rows`);
    }
    if (locator?.kind === 'pages') {
      const pageCount = units.length;
      if (locator.from > pageCount) {
        throw new UnreadableLocatorError(
          `the file has ${plural(pageCount, 'page')}: page ${locator.from} is past its end`,
        );
      }
      const to = Math.min(locator.to, pageCount);
      const first = units[locator.from - 1] as AttachmentUnit;
      const last = units[to - 1] as AttachmentUnit;
      return {
        kind: 'pages',
        from: locator.from,
        to,
        requested: { from: first.firstLine, to: lastLineOf(last), whole: false },
      };
    }
  }
  if (category === 'table') {
    if (locator?.kind === 'lines' || locator?.kind === 'pages') {
      throw new UnreadableLocatorError(
        `${CATEGORY_NAME.table} is read by rows of a worksheet, not ${locator.kind}`,
      );
    }
    if (locator?.kind === 'rows') {
      const sheet = sheetNamed(units, locator.sheet);
      if (sheet === undefined) {
        throw new UnreadableLocatorError(
          `the file has no such worksheet (it has ${units.length}): name one exactly as listed, or by "#" and its place`,
        );
      }
      return rowsOf(sheet, locator.from, locator.to);
    }
    // The whole: a table's answer is never `lines` (it is not read by them), so one too long for a
    // read starts at its first worksheet with rows.
    const first = units.find((unit) => unit.lineCount > 0);
    if (chars > ATTACHMENT_READ_MAX_CHARS && first !== undefined) {
      return rowsOf(first, 1, first.lineCount);
    }
  }
  return { kind: 'lines', requested: requestedLines(locator, lineCount) };
}

/** The last line `read` holds. */
function lastReadLine(read: LinesRead, lineCount: number): number {
  return read.locator.kind === 'lines' ? read.locator.to : lineCount;
}

/**
 * The answer to `request` (see the module comment), from `read` — `readLines` of
 * `request.requested`, or `null` when that holds no line (empty pages alone).
 */
export function answeredUnitPart(
  request: UnitRequest,
  read: LinesRead | null,
  units: readonly AttachmentUnit[],
  lineCount: number,
  sheetRefOf: SheetRefOf,
): LinesRead {
  if (request.kind === 'lines') {
    return read ?? { locator: { kind: 'whole' }, text: '', next: null };
  }
  if (request.kind === 'pages') return answeredPages(request, read, units, lineCount);
  if (read === null) throw new Error('answeredUnitPart: a worksheet read holds a row');
  const { sheet, requested } = request;
  const name = sheetRefOf(sheet);
  const last = lastReadLine(read, lineCount);
  const span = requested.to - requested.from + 1;
  const lastRow = last - sheet.firstLine + 1;
  let next: AttachmentLocator | null = null;
  if (last < lastLineOf(sheet)) {
    next = {
      kind: 'rows',
      sheet: name,
      from: lastRow + 1,
      to: Math.min(sheet.lineCount, lastRow + span),
    };
  } else {
    const following = units.find((unit) => unit.ordinal > sheet.ordinal && unit.lineCount > 0);
    if (following !== undefined) {
      next = {
        kind: 'rows',
        sheet: sheetRefOf(following),
        from: 1,
        to: Math.min(following.lineCount, span),
      };
    }
  }
  return {
    locator: {
      kind: 'rows',
      sheet: name,
      from: requested.from - sheet.firstLine + 1,
      to: lastRow,
    },
    text: read.text,
    next,
  };
}

function answeredPages(
  request: Extract<UnitRequest, { kind: 'pages' }>,
  read: LinesRead | null,
  units: readonly AttachmentUnit[],
  lineCount: number,
): LinesRead {
  const { from, to, requested } = request;
  const span = to - from + 1;
  const nextAfter = (page: number): AttachmentLocator | null =>
    page < units.length
      ? { kind: 'pages', from: page + 1, to: Math.min(units.length, page + span) }
      : null;
  if (read === null) return { locator: { kind: 'pages', from, to }, text: '', next: nextAfter(to) };
  const last = lastReadLine(read, lineCount);
  let through = from - 1;
  for (let page = from; page <= to; page++) {
    if (lastLineOf(units[page - 1] as AttachmentUnit) > last) break;
    through = page;
  }
  if (through >= from) {
    // Whole pages only: the lines read past the last whole one are not given.
    const kept = lastLineOf(units[through - 1] as AttachmentUnit) - requested.from + 1;
    const starts = lineStarts(read.text);
    return {
      locator: { kind: 'pages', from, to: through },
      text: read.text.slice(0, starts[Math.max(0, kept)]),
      next: nextAfter(through),
    };
  }
  // Not even the first page fits: the lines of its start that do, then the rest of it.
  return {
    locator: { kind: 'lines', from: requested.from, to: last },
    text: read.text,
    next: {
      kind: 'lines',
      from: last + 1,
      to: lastLineOf(units[from - 1] as AttachmentUnit),
    },
  };
}
