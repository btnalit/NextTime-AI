import { ATTACHMENT_READ_MAX_CHARS, type AttachmentParseUnit } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { ATTACHMENT_LINE_MAX_CHARS, segmentsOf } from './text.js';
import {
  type AttachmentUnit,
  locationOfLine,
  locationOfSheetName,
  normalizedUnitText,
  parsedSummary,
  parsedTextOf,
  unitBreaks,
  unitOfLine,
  unitsCover,
} from './units.js';

/**
 * application/attachment/units (C-005 AT4c, design 7.2 item 3, 7.3): a parsed file's units are
 * normalized and joined into one text whose lines never run from one unit into the next; each unit
 * holds a run of global lines (0 for an empty one), the runs follow one another and cover the text,
 * and a segment never holds lines of two units. Where a line is, others read as a line, a page, or
 * a worksheet by its place — never its name.
 */

const page = (number: number, text: string): AttachmentParseUnit => ({
  kind: 'page',
  number,
  text,
});
const sheet = (ordinal: number, name: string, text: string): AttachmentParseUnit => ({
  kind: 'sheet',
  ordinal,
  name,
  text,
});

describe('normalizedUnitText', () => {
  it('writes \\r\\n and a lone \\r as \\n, and ends a text that is not empty in one', () => {
    expect(normalizedUnitText('a\r\nb\rc')).toBe('a\nb\nc\n');
    expect(normalizedUnitText('a\n')).toBe('a\n');
    expect(normalizedUnitText('')).toBe('');
    // A document ending in an empty paragraph keeps that empty line as its own.
    expect(normalizedUnitText('a\n\n')).toBe('a\n\n');
  });

  it('drops every C0 control character but tab and line feed, and DEL; keeps the rest', () => {
    const controls = Array.from({ length: 0x20 }, (_, code) => String.fromCharCode(code)).join('');
    // Tab and line feed stay; carriage return is a line break (above); the rest go.
    expect(normalizedUnitText(`a${controls}\u007fb`)).toBe('a\t\n\nb\n');
    // NUL alone is no text, so no line.
    expect(normalizedUnitText('\u0000')).toBe('');
    // C1, line and paragraph separators, a bidi override: text, as in a text file.
    expect(normalizedUnitText('\u0085 ‮')).toBe('\u0085 ‮\n');
  });

  it('writes a lone surrogate U+FFFD and keeps a pair', () => {
    expect(normalizedUnitText('a\ud800b\udc00')).toBe('a�b�\n');
    expect(normalizedUnitText('😀')).toBe('😀\n');
  });
});

describe('parsedTextOf', () => {
  it('joins pages into one text, each page a run of global lines, an empty page 0 lines', () => {
    const parsed = parsedTextOf([page(1, 'one\ntwo'), page(2, ''), page(3, 'three\r\n')]);
    expect(parsed.text).toBe('one\ntwo\nthree\n');
    expect(parsed.starts.length - 1).toBe(3);
    expect(parsed.units).toEqual([
      { ordinal: 1, kind: 'page', name: null, firstLine: 1, lineCount: 2 },
      { ordinal: 2, kind: 'page', name: null, firstLine: 3, lineCount: 0 },
      { ordinal: 3, kind: 'page', name: null, firstLine: 3, lineCount: 1 },
    ]);
  });

  it('a unit whose text does not end in a line break never shares its last line with the next', () => {
    const parsed = parsedTextOf([sheet(1, 'A', 'x\ty'), sheet(2, 'B', 'z')]);
    expect(parsed.text).toBe('x\ty\nz\n');
    expect(parsed.units.map((unit) => [unit.name, unit.firstLine, unit.lineCount])).toEqual([
      ['A', 1, 1],
      ['B', 2, 1],
    ]);
  });

  it('an empty unit at the end starts past the last line', () => {
    const parsed = parsedTextOf([sheet(1, 'Data', 'a\nb\n'), sheet(2, 'Empty', '')]);
    expect(parsed.units[1]).toEqual({
      ordinal: 2,
      kind: 'sheet',
      name: 'Empty',
      firstLine: 3,
      lineCount: 0,
    });
    expect(unitsCover(parsed.units, 2, segmentsOf(parsed.text, parsed.starts))).toBe(true);
  });

  it('a PDF with no text layer reads as no text, every page 0 lines', () => {
    const parsed = parsedTextOf([page(1, ''), page(2, '\u0000')]);
    expect(parsed.text).toBe('');
    expect(parsed.units.map((unit) => [unit.firstLine, unit.lineCount])).toEqual([
      [1, 0],
      [1, 0],
    ]);
    expect(unitsCover(parsed.units, 0, [])).toBe(true);
  });

  it('a document is one body and has no units', () => {
    const parsed = parsedTextOf([{ kind: 'body', text: 'para\r\n\tcell' }]);
    expect(parsed.text).toBe('para\n\tcell\n');
    expect(parsed.units).toEqual([]);
  });

  it('a line longer than a read counts as several lines inside its own unit', () => {
    const long = 'x'.repeat(ATTACHMENT_LINE_MAX_CHARS * 2 + 5);
    const parsed = parsedTextOf([page(1, 'a'), page(2, long), page(3, 'b')]);
    expect(parsed.units.map((unit) => [unit.firstLine, unit.lineCount])).toEqual([
      [1, 1],
      [2, 3],
      [5, 1],
    ]);
  });
});

describe('segments close at a unit boundary', () => {
  it('a segment never holds lines of two units, though they would fit in one', () => {
    const parsed = parsedTextOf([page(1, 'a\nb'), page(2, ''), page(3, 'c'), page(4, 'd\ne')]);
    const segments = segmentsOf(parsed.text, parsed.starts, unitBreaks(parsed.units));
    expect(segments.map((segment) => [segment.from, segment.to, segment.text])).toEqual([
      [1, 2, 'a\nb\n'],
      [3, 3, 'c\n'],
      [4, 5, 'd\ne\n'],
    ]);
    expect(segments.map((segment) => segment.seq)).toEqual([0, 1, 2]);
    expect(unitsCover(parsed.units, 5, segments)).toBe(true);
    // Without the breaks one segment holds them all — which the cover check refuses.
    const merged = segmentsOf(parsed.text, parsed.starts);
    expect(merged).toHaveLength(1);
    expect(unitsCover(parsed.units, 5, merged)).toBe(false);
  });

  it('a unit longer than a read is cut as a text is, inside the unit', () => {
    const line = `${'y'.repeat(999)}\n`;
    const pageText = line.repeat(Math.ceil(ATTACHMENT_READ_MAX_CHARS / line.length) + 1);
    const parsed = parsedTextOf([page(1, pageText), page(2, 'tail')]);
    const segments = segmentsOf(parsed.text, parsed.starts, unitBreaks(parsed.units));
    const pageOne = parsed.units[0] as AttachmentUnit;
    expect(segments.length).toBe(3);
    expect(segments[1]?.to).toBe(pageOne.lineCount);
    expect(segments[2]).toMatchObject({ from: pageOne.lineCount + 1, text: 'tail\n' });
    expect(unitsCover(parsed.units, pageOne.lineCount + 1, segments)).toBe(true);
  });
});

describe('unitsCover', () => {
  const units: AttachmentUnit[] = [
    { ordinal: 1, kind: 'page', name: null, firstLine: 1, lineCount: 2 },
    { ordinal: 2, kind: 'page', name: null, firstLine: 3, lineCount: 1 },
  ];
  const segments = [
    { from: 1, to: 2 },
    { from: 3, to: 3 },
  ];

  it('holds for units that follow one another and cover every line', () => {
    expect(unitsCover(units, 3, segments)).toBe(true);
    expect(unitsCover([], 7, [{ from: 1, to: 7 }])).toBe(true);
  });

  it('refuses a gap, an overlap, a short or long cover, places out of order, a segment across', () => {
    const second = units[1] as AttachmentUnit;
    expect(unitsCover([units[0] as AttachmentUnit, { ...second, firstLine: 4 }], 4, segments)).toBe(
      false,
    );
    expect(unitsCover([units[0] as AttachmentUnit, { ...second, firstLine: 2 }], 2, segments)).toBe(
      false,
    );
    expect(unitsCover(units, 4, segments)).toBe(false);
    expect(unitsCover(units, 2, segments)).toBe(false);
    expect(unitsCover([units[0] as AttachmentUnit, { ...second, ordinal: 3 }], 3, segments)).toBe(
      false,
    );
    expect(unitsCover([{ ...(units[0] as AttachmentUnit), firstLine: 2 }], 2, [])).toBe(false);
    expect(unitsCover(units, 3, [{ from: 2, to: 3 }])).toBe(false);
    expect(unitsCover(units, 3, [{ from: 4, to: 4 }])).toBe(false);
  });
});

describe('where a line is, as others read it', () => {
  const pdf = parsedTextOf([page(1, 'a\nb'), page(2, ''), page(3, 'c')]);
  const table = parsedTextOf([sheet(1, 'Q4 layoffs', 'h\nr'), sheet(2, 'Keys', 'k\nv\nw')]);

  it('a PDF line is on its page; a table line is a row of a worksheet by its place', () => {
    expect(locationOfLine('pdf', pdf.units, 2)).toEqual({ kind: 'pages', from: 1, to: 1 });
    expect(locationOfLine('pdf', pdf.units, 3)).toEqual({ kind: 'pages', from: 3, to: 3 });
    expect(locationOfLine('table', table.units, 4)).toEqual({
      kind: 'rows',
      sheet: '#2',
      from: 2,
      to: 2,
    });
    expect(locationOfLine('document', [], 9)).toEqual({ kind: 'lines', from: 9, to: 9 });
    expect(locationOfSheetName(2)).toEqual({ kind: 'rows', sheet: '#2', from: 1, to: 1 });
  });

  it('never names a worksheet', () => {
    for (let line = 1; line <= 5; line += 1) {
      expect(JSON.stringify(locationOfLine('table', table.units, line))).not.toMatch(/Q4|Keys/);
    }
  });

  it('finds the unit of a line, never an empty one', () => {
    expect(unitOfLine(pdf.units, 3)?.ordinal).toBe(3);
    expect(unitOfLine(pdf.units, 4)).toBe(null);
    expect(unitOfLine(pdf.units, 0)).toBe(null);
  });
});

describe('parsedSummary', () => {
  it('a document says lines; a PDF lines and pages; a table worksheets and rows', () => {
    const document = parsedTextOf([{ kind: 'body', text: 'a\nb' }]);
    expect(parsedSummary('document', document)).toEqual({
      chars: 4,
      lines: 2,
      pages: null,
      sheets: null,
      rows: null,
      width: null,
      height: null,
      ocr: false,
    });
    const pdf = parsedTextOf([page(1, 'a'), page(2, '')]);
    expect(parsedSummary('pdf', pdf)).toMatchObject({ chars: 2, lines: 1, pages: 2, sheets: null });
    const table = parsedTextOf([sheet(1, 'A', 'h\nr'), sheet(2, 'B', '')]);
    expect(parsedSummary('table', table)).toMatchObject({
      chars: 4,
      lines: null,
      pages: null,
      sheets: 2,
      rows: 2,
    });
  });
});
