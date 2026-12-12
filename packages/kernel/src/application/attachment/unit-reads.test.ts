import { ATTACHMENT_READ_MAX_CHARS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { UnreadableLocatorError, lineStarts, readLines, segmentsOf } from './text.js';
import { type UnitRequest, answeredUnitPart, requestedUnitPart } from './unit-reads.js';
import { type AttachmentUnit, parsedTextOf, unitBreaks } from './units.js';

/**
 * application/attachment/unit-reads (C-005 AT4c-2, design 7.3, 7.4 item 4): a `pages` or `rows`
 * locator is a run of global lines, and the answer is written back in its own terms — whole pages
 * that fit (the lines of a page's start when not even the first does), a worksheet's rows counted
 * from 1 with empty rows in place. Following `next` reaches the end of the file. A locator the
 * category has no parts of is refused, and no refusal names a worksheet.
 */

const page = (number: number, text: string) => ({ kind: 'page' as const, number, text });
const sheet = (ordinal: number, name: string, text: string) => ({
  kind: 'sheet' as const,
  ordinal,
  name,
  text,
});
const numbered = (prefix: string, count: number, width = 0) =>
  Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}${'.'.repeat(width)}\n`).join('');

/** A sheet's ref as `reads.ts` would show a name that reads back as itself. */
const byName = (unit: AttachmentUnit) => unit.name ?? `#${unit.ordinal}`;

/** Reads `locator` of the parsed file as `reads.ts` does: its segments, then the answer. */
function read(
  category: 'pdf' | 'table' | 'document',
  units: ReturnType<typeof page | typeof sheet>[],
  locator?: Parameters<typeof requestedUnitPart>[1],
) {
  const parsed = parsedTextOf(units);
  const lineCount = parsed.starts.length - 1;
  const segments = segmentsOf(parsed.text, parsed.starts, unitBreaks(parsed.units));
  const request = requestedUnitPart(category, locator, parsed.units, lineCount, parsed.text.length);
  const lines =
    request.requested.from > request.requested.to
      ? null
      : readLines(segments, request.requested, lineCount);
  return { request, ...answeredUnitPart(request, lines, parsed.units, lineCount, byName) };
}

/** Every part `next` leads to from `locator`, in order, and the text they hold. */
function walk(
  category: 'pdf' | 'table',
  units: ReturnType<typeof page | typeof sheet>[],
  locator: Parameters<typeof requestedUnitPart>[1],
) {
  const parts: unknown[] = [];
  let text = '';
  let at: Parameters<typeof requestedUnitPart>[1] | null = locator;
  for (let guard = 0; at !== null && guard < 1000; guard++) {
    const got = read(category, units, at);
    parts.push(got.locator);
    text += got.text;
    at = got.next as typeof at;
  }
  return { parts, text };
}

describe('requestedUnitPart: what a locator asks for, as global lines', () => {
  it('a PDF: pages from the first line of the first to the last line of the last, past its end refused', () => {
    const units = parsedTextOf([page(1, 'a\nb\n'), page(2, ''), page(3, 'c\nd\ne\n')]).units;
    expect(requestedUnitPart('pdf', { kind: 'pages', from: 1, to: 3 }, units, 5, 10)).toEqual({
      kind: 'pages',
      from: 1,
      to: 3,
      requested: { from: 1, to: 5, whole: false },
    });
    // An empty page holds no line: a request of it alone holds none.
    expect(
      requestedUnitPart('pdf', { kind: 'pages', from: 2, to: 2 }, units, 5, 10).requested,
    ).toEqual({ from: 3, to: 2, whole: false });
    // Past its last page: the last page it has.
    expect(requestedUnitPart('pdf', { kind: 'pages', from: 3, to: 9 }, units, 5, 10)).toMatchObject(
      { from: 3, to: 3, requested: { from: 3, to: 5 } },
    );
    expect(() => requestedUnitPart('pdf', { kind: 'pages', from: 4, to: 4 }, units, 5, 10)).toThrow(
      new UnreadableLocatorError('the file has 3 pages: page 4 is past its end'),
    );
    // Lines, or the whole, as a text's.
    expect(requestedUnitPart('pdf', { kind: 'lines', from: 2, to: 4 }, units, 5, 10)).toEqual({
      kind: 'lines',
      requested: { from: 2, to: 4, whole: false },
    });
    expect(requestedUnitPart('pdf', undefined, units, 5, 10)).toEqual({
      kind: 'lines',
      requested: { from: 1, to: 5, whole: true },
    });
  });

  it('a table: a worksheet by its place or exactly by its name; its rows, empty ones in place', () => {
    const units = parsedTextOf([
      sheet(1, 'Plan', 'h\tv\n\nrow 3\n'),
      sheet(2, '#1', 'x\n'),
      sheet(3, 'Empty', ''),
    ]).units;
    const rows = (sheetRef: string, from: number, to: number) =>
      requestedUnitPart('table', { kind: 'rows', sheet: sheetRef, from, to }, units, 4, 20);
    expect(rows('Plan', 2, 3)).toEqual({
      kind: 'rows',
      sheet: units[0],
      requested: { from: 2, to: 3, whole: false },
    });
    expect(rows('#2', 1, 5)).toMatchObject({ sheet: units[1], requested: { from: 4, to: 4 } });
    // `#1` is always a place: the worksheet named "#1" is found by its own place alone.
    expect(rows('#1', 1, 1)).toMatchObject({ sheet: units[0] });
    // A name matches exactly.
    for (const missing of ['plan', 'Plan ', '#4', '#0', '#01']) {
      expect(() => rows(missing, 1, 1)).toThrow(
        new UnreadableLocatorError(
          'the file has no such worksheet (it has 3): name one exactly as listed, or by "#" and its place',
        ),
      );
    }
    expect(() => rows('Plan', 4, 4)).toThrow(
      new UnreadableLocatorError('the worksheet has 3 rows: row 4 is past its end'),
    );
    expect(() => rows('Empty', 1, 1)).toThrow(
      new UnreadableLocatorError('the worksheet has 0 rows: row 1 is past its end'),
    );
  });

  it('a table read whole: whole when it fits in one read, else the rows of its first worksheet that has any', () => {
    const units = parsedTextOf([sheet(1, 'Empty', ''), sheet(2, 'B', 'x\ny\n')]).units;
    expect(requestedUnitPart('table', undefined, units, 2, 4)).toEqual({
      kind: 'lines',
      requested: { from: 1, to: 2, whole: true },
    });
    expect(
      requestedUnitPart('table', { kind: 'whole' }, units, 2, ATTACHMENT_READ_MAX_CHARS + 1),
    ).toEqual({ kind: 'rows', sheet: units[1], requested: { from: 1, to: 2, whole: false } });
  });

  it('refuses a locator its category has no parts of — never naming a worksheet', () => {
    const pdf = parsedTextOf([page(1, 'a\n')]).units;
    const table = parsedTextOf([sheet(1, 'Secret plan', 'a\n')]).units;
    expect(() =>
      requestedUnitPart('pdf', { kind: 'rows', sheet: 'Secret plan', from: 1, to: 1 }, pdf, 1, 2),
    ).toThrow(new UnreadableLocatorError('a PDF is read by pages or lines, not rows'));
    expect(() =>
      requestedUnitPart('table', { kind: 'lines', from: 1, to: 1 }, table, 1, 2),
    ).toThrow(new UnreadableLocatorError('a table is read by rows of a worksheet, not lines'));
    expect(() =>
      requestedUnitPart('table', { kind: 'pages', from: 1, to: 1 }, table, 1, 2),
    ).toThrow(new UnreadableLocatorError('a table is read by rows of a worksheet, not pages'));
    for (const locator of [
      { kind: 'pages', from: 1, to: 1 } as const,
      { kind: 'rows', sheet: '#1', from: 1, to: 1 } as const,
    ]) {
      expect(() => requestedUnitPart('document', locator, [], 1, 2)).toThrow(
        new UnreadableLocatorError(`a document is read by lines, not ${locator.kind}`),
      );
    }
  });
});

describe('answeredUnitPart: the answer in the locator’s own terms', () => {
  it('pages: the whole pages that fit, never part of one; next the pages after, as many as asked', () => {
    // Pages of about 8,000 characters: two fit in a read, not three.
    const big = (n: number) => page(n, numbered(`p${n}`, 80, 90));
    const units = [big(1), big(2), big(3), big(4)];
    const got = read('pdf', units, { kind: 'pages', from: 1, to: 4 });
    expect(got.locator).toEqual({ kind: 'pages', from: 1, to: 2 });
    expect(got.text).toBe(numbered('p1', 80, 90) + numbered('p2', 80, 90));
    expect(got.next).toEqual({ kind: 'pages', from: 3, to: 4 });
    expect(read('pdf', units, { kind: 'pages', from: 3, to: 3 })).toMatchObject({
      locator: { kind: 'pages', from: 3, to: 3 },
      next: { kind: 'pages', from: 4, to: 4 },
    });
    expect(read('pdf', units, { kind: 'pages', from: 4, to: 4 }).next).toBeNull();
  });

  it('pages: a page longer than a read gives the lines of its start, then the rest of it as lines', () => {
    const long = page(2, numbered('long', 400, 90));
    const units = [page(1, 'one\n'), long, page(3, 'three\n')];
    const first = read('pdf', units, { kind: 'pages', from: 2, to: 3 });
    expect(first.locator).toMatchObject({ kind: 'lines', from: 2 });
    const firstTo = (first.locator as { to: number }).to;
    expect(first.text.length).toBeLessThanOrEqual(ATTACHMENT_READ_MAX_CHARS);
    // Its next is the rest of that page, as lines.
    expect(first.next).toEqual({ kind: 'lines', from: firstTo + 1, to: 401 });
    // Following next reads the rest of that page by lines, and on to the end of the file.
    expect(walk('pdf', units, { kind: 'pages', from: 1, to: 3 }).text).toBe(
      `one\n${numbered('long', 400, 90)}three\n`,
    );
    expect(read('pdf', units, { kind: 'pages', from: 3, to: 3 })).toMatchObject({
      locator: { kind: 'pages', from: 3, to: 3 },
      text: 'three\n',
      next: null,
    });
  });

  it('pages: empty pages read as nothing, in place', () => {
    const units = [page(1, 'a\n'), page(2, ''), page(3, ''), page(4, 'd\n')];
    expect(read('pdf', units, { kind: 'pages', from: 2, to: 3 })).toMatchObject({
      locator: { kind: 'pages', from: 2, to: 3 },
      text: '',
      next: { kind: 'pages', from: 4, to: 4 },
    });
    expect(read('pdf', units, { kind: 'pages', from: 1, to: 4 })).toMatchObject({
      locator: { kind: 'pages', from: 1, to: 4 },
      text: 'a\nd\n',
      next: null,
    });
    // A file whose last pages are empty.
    const trailing = [page(1, 'a\n'), page(2, '')];
    expect(read('pdf', trailing, { kind: 'pages', from: 2, to: 2 })).toMatchObject({
      locator: { kind: 'pages', from: 2, to: 2 },
      text: '',
      next: null,
    });
  });

  it('rows: row numbers as the worksheet shows them, empty rows in place; next goes on to the next worksheet with rows', () => {
    const units = [
      sheet(1, 'Plan', 'h\tv\n\nrow 3\n'),
      sheet(2, 'Empty', ''),
      sheet(3, 'Q4', 'q1\nq2\nq3\n'),
    ];
    expect(read('table', units, { kind: 'rows', sheet: 'Plan', from: 2, to: 3 })).toMatchObject({
      locator: { kind: 'rows', sheet: 'Plan', from: 2, to: 3 },
      text: '\nrow 3\n',
      next: { kind: 'rows', sheet: 'Q4', from: 1, to: 2 },
    });
    expect(read('table', units, { kind: 'rows', sheet: '#3', from: 1, to: 2 })).toMatchObject({
      locator: { kind: 'rows', sheet: 'Q4', from: 1, to: 2 },
      text: 'q1\nq2\n',
      next: { kind: 'rows', sheet: 'Q4', from: 3, to: 3 },
    });
    expect(read('table', units, { kind: 'rows', sheet: 'Q4', from: 3, to: 9 }).next).toBeNull();
    // The answer names the worksheet as `reads.ts` shows it.
    const parsed = parsedTextOf(units);
    const request = requestedUnitPart(
      'table',
      { kind: 'rows', sheet: 'Plan', from: 1, to: 1 },
      parsed.units,
      6,
      parsed.text.length,
    ) as Extract<UnitRequest, { kind: 'rows' }>;
    const segments = segmentsOf(parsed.text, parsed.starts, unitBreaks(parsed.units));
    expect(
      answeredUnitPart(
        request,
        readLines(segments, request.requested, 6),
        parsed.units,
        6,
        (unit) => `#${unit.ordinal}`,
      ).locator,
    ).toEqual({ kind: 'rows', sheet: '#1', from: 1, to: 1 });
  });

  it('rows: a worksheet longer than a read is read in parts that end at its last row', () => {
    const units = [sheet(1, 'A', numbered('a', 300, 90)), sheet(2, 'B', 'b\n')];
    const walked = walk('table', units, { kind: 'rows', sheet: 'A', from: 1, to: 300 });
    expect(walked.text).toBe(`${numbered('a', 300, 90)}b\n`);
    for (const part of walked.parts) expect(part).toMatchObject({ kind: 'rows' });
    expect(walked.parts.at(-1)).toEqual({ kind: 'rows', sheet: 'B', from: 1, to: 1 });
  });

  it('a table read whole that does not fit: its rows from its first worksheet, and next reaches its end', () => {
    const units = [
      sheet(1, 'Empty', ''),
      sheet(2, 'A', numbered('a', 300, 90)),
      sheet(3, 'B', 'b\n'),
    ];
    const first = read('table', units);
    expect(first.locator).toMatchObject({ kind: 'rows', sheet: 'A', from: 1 });
    expect(walk('table', units, undefined).text).toBe(`${numbered('a', 300, 90)}b\n`);
    // One that fits is whole.
    expect(read('table', [sheet(1, 'A', 'a\n'), sheet(2, 'B', 'b\n')])).toMatchObject({
      locator: { kind: 'whole' },
      text: 'a\nb\n',
      next: null,
    });
  });

  it('lines of a PDF and a document read as a text’s', () => {
    const units = [page(1, 'a\nb\n'), page(2, 'c\n')];
    expect(read('pdf', units, { kind: 'lines', from: 2, to: 3 })).toMatchObject({
      locator: { kind: 'lines', from: 2, to: 3 },
      text: 'b\nc\n',
      next: null,
    });
    const doc = read('document', [{ kind: 'body', text: 'x\ny\n' }] as never, undefined);
    expect(doc).toMatchObject({ locator: { kind: 'whole' }, text: 'x\ny\n', next: null });
    expect(lineStarts(doc.text)).toEqual([0, 2, 4]);
  });
});
