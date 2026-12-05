import { ATTACHMENT_READ_MAX_CHARS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_LINE_MAX_CHARS,
  UnreadableLocatorError,
  decodeAttachmentText,
  lineOfOffset,
  lineStarts,
  readLines,
  requestedLines,
  segmentsOf,
  textSummary,
} from './text.js';

/**
 * C-005 AT2 — what a text file reads as (`text.ts`): its text, its lines, its segments, and a
 * read of a range of lines. Pure; the database half is attachment-reads.integration.test.ts.
 */

/** Every line of `text`, as `lineStarts` cuts it. */
function linesOf(text: string): string[] {
  const starts = lineStarts(text);
  return starts.slice(0, -1).map((start, index) => text.slice(start, starts[index + 1]));
}

/** A deterministic generator of texts: lines of mixed lengths, a few far past a read. */
function* texts(): Generator<string> {
  let seed = 7;
  const next = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed;
  };
  for (let round = 0; round < 12; round++) {
    const lines: string[] = [];
    const count = 1 + (next() % 400);
    for (let i = 0; i < count; i++) {
      const roll = next() % 100;
      const length = roll < 3 ? 20_000 + (next() % 50_000) : roll < 30 ? next() % 400 : next() % 60;
      lines.push(`${'x'.repeat(length)}`);
    }
    yield lines.join('\n') + (round % 2 === 0 ? '\n' : '');
  }
}

describe('decodeAttachmentText', () => {
  it('drops a leading byte-order mark and writes every line break as \\n', () => {
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('one\r\ntwo\rthree\nfour', 'utf8'),
    ]);
    expect(decodeAttachmentText(bytes)).toBe('one\ntwo\nthree\nfour');
  });

  it('keeps a byte-order mark that is not the first character', () => {
    expect(decodeAttachmentText(Buffer.from('a﻿b', 'utf8'))).toBe('a﻿b');
  });

  it('throws on bytes that are not UTF-8', () => {
    expect(() => decodeAttachmentText(Buffer.from([0x61, 0xff, 0x62]))).toThrow();
  });
});

describe('lineStarts', () => {
  it('an empty text has no lines; a last line may have no \\n', () => {
    expect(lineStarts('')).toEqual([0]);
    expect(linesOf('a\nbc')).toEqual(['a\n', 'bc']);
    expect(linesOf('a\nbc\n')).toEqual(['a\n', 'bc\n']);
    expect(linesOf('\n\n')).toEqual(['\n', '\n']);
  });

  it('a line longer than the most a line holds counts as several, the last keeping the \\n', () => {
    const long = 'y'.repeat(ATTACHMENT_LINE_MAX_CHARS * 2 + 5);
    expect(linesOf(`${long}\nz`).map((line) => line.length)).toEqual([
      ATTACHMENT_LINE_MAX_CHARS,
      ATTACHMENT_LINE_MAX_CHARS,
      6,
      1,
    ]);
    // Exactly the most: one line, its \n aside.
    const exact = 'y'.repeat(ATTACHMENT_LINE_MAX_CHARS);
    expect(linesOf(`${exact}\n`)).toEqual([`${exact}\n`]);
  });

  it('never splits a surrogate pair where it cuts a long line', () => {
    const pair = '\u{1F600}';
    const text = `${'y'.repeat(ATTACHMENT_LINE_MAX_CHARS - 1)}${pair}tail`;
    const lines = linesOf(text);
    expect(lines[0]).toBe('y'.repeat(ATTACHMENT_LINE_MAX_CHARS - 1));
    expect(lines[1]?.startsWith(pair)).toBe(true);
    expect(lines.join('')).toBe(text);
  });

  it('no line is longer than a read, and the lines are the text', () => {
    for (const text of texts()) {
      const lines = linesOf(text);
      expect(lines.join('')).toBe(text);
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(
        ATTACHMENT_READ_MAX_CHARS,
      );
    }
  });
});

describe('lineOfOffset', () => {
  it('names the line a character is on', () => {
    const starts = lineStarts('ab\ncd\n\nef');
    expect([0, 1, 2, 3, 5, 6, 7, 8].map((offset) => lineOfOffset(starts, offset))).toEqual([
      1, 1, 1, 2, 2, 3, 4, 4,
    ]);
    expect(lineOfOffset(lineStarts(''), 0)).toBe(1);
  });
});

describe('segmentsOf', () => {
  it('every line in exactly one segment, in order, each at most a read long', () => {
    for (const text of texts()) {
      const starts = lineStarts(text);
      const segments = segmentsOf(text, starts);
      expect(segments.map((segment) => segment.text).join('')).toBe(text);
      expect(segments.map((segment) => segment.seq)).toEqual(segments.map((_, index) => index));
      let expected = 1;
      for (const segment of segments) {
        expect(segment.from).toBe(expected);
        expect(segment.to).toBeGreaterThanOrEqual(segment.from);
        expect(segment.text.length).toBeLessThanOrEqual(ATTACHMENT_READ_MAX_CHARS);
        expect(linesOf(segment.text)).toEqual(linesOf(text).slice(segment.from - 1, segment.to));
        expected = segment.to + 1;
      }
      expect(expected - 1).toBe(starts.length - 1);
    }
    expect(segmentsOf('', lineStarts(''))).toEqual([]);
  });

  it('fills a segment while the next line still fits', () => {
    const line = `${'a'.repeat(9_999)}\n`;
    const text = line.repeat(5);
    expect(segmentsOf(text, lineStarts(text)).map((s) => [s.from, s.to])).toEqual([
      [1, 2],
      [3, 4],
      [5, 5],
    ]);
  });
});

describe('textSummary', () => {
  it('counts characters and lines, nothing else', () => {
    expect(textSummary('ab\nc', lineStarts('ab\nc'))).toEqual({
      chars: 4,
      lines: 2,
      pages: null,
      sheets: null,
      rows: null,
      width: null,
      height: null,
      ocr: false,
    });
  });
});

describe('requestedLines', () => {
  it('nothing or whole is every line; a range is cut to the last line', () => {
    expect(requestedLines(undefined, 7)).toEqual({ from: 1, to: 7, whole: true });
    expect(requestedLines({ kind: 'whole' }, 7)).toEqual({ from: 1, to: 7, whole: true });
    expect(requestedLines({ kind: 'lines', from: 3, to: 99 }, 7)).toEqual({
      from: 3,
      to: 7,
      whole: false,
    });
  });

  it('refuses a range past the last line, and parts a text has none of', () => {
    expect(() => requestedLines({ kind: 'lines', from: 8, to: 9 }, 7)).toThrow(
      new UnreadableLocatorError('the text has 7 lines: line 8 is past its end'),
    );
    expect(() => requestedLines({ kind: 'pages', from: 1, to: 1 }, 7)).toThrow(
      UnreadableLocatorError,
    );
    expect(() => requestedLines({ kind: 'rows', sheet: 'a', from: 1, to: 1 }, 7)).toThrow(
      'a text has lines, not rows',
    );
  });
});

describe('readLines', () => {
  const read = (text: string, locator?: Parameters<typeof requestedLines>[0]) => {
    const starts = lineStarts(text);
    const lineCount = starts.length - 1;
    return readLines(segmentsOf(text, starts), requestedLines(locator, lineCount), lineCount);
  };

  it('a whole text that fits comes back whole, with nothing after it', () => {
    expect(read('a\nb\n')).toEqual({ locator: { kind: 'whole' }, text: 'a\nb\n', next: null });
    expect(read('')).toEqual({ locator: { kind: 'whole' }, text: '', next: null });
  });

  it('a whole text that does not fit: the lines that do, and the next as many', () => {
    const line = `${'a'.repeat(4_999)}\n`;
    const text = line.repeat(9);
    const first = read(text);
    expect(first.locator).toEqual({ kind: 'lines', from: 1, to: 4 });
    expect(first.text).toBe(line.repeat(4));
    expect(first.next).toEqual({ kind: 'lines', from: 5, to: 9 });
  });

  it('a range: its lines, then the next range of as many lines', () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}\n`).join('');
    expect(read(text, { kind: 'lines', from: 4, to: 6 })).toEqual({
      locator: { kind: 'lines', from: 4, to: 6 },
      text: 'line 4\nline 5\nline 6\n',
      next: { kind: 'lines', from: 7, to: 9 },
    });
    expect(read(text, { kind: 'lines', from: 28, to: 40 })).toEqual({
      locator: { kind: 'lines', from: 28, to: 30 },
      text: 'line 28\nline 29\nline 30\n',
      next: null,
    });
    expect(read(text, { kind: 'lines', from: 26, to: 28 }).next).toEqual({
      kind: 'lines',
      from: 29,
      to: 30,
    });
  });

  it('reading on from next reads every line once, in order, whatever the text', () => {
    for (const text of texts()) {
      let locator: Parameters<typeof requestedLines>[0] = undefined;
      const parts: string[] = [];
      for (let reads = 0; reads < 10_000; reads++) {
        const part = read(text, locator);
        expect(part.text.length).toBeLessThanOrEqual(ATTACHMENT_READ_MAX_CHARS);
        expect(part.text.length).toBeGreaterThan(0);
        parts.push(part.text);
        if (part.next === null) break;
        locator = part.next;
      }
      expect(parts.join('')).toBe(text);
    }
  });

  it('from a segment that does not hold the line asked for: an error, never a silent empty read', () => {
    expect(() =>
      readLines([{ from: 5, to: 6, text: 'e\nf\n' }], { from: 1, to: 2, whole: false }, 6),
    ).toThrow('no segment holds line 1');
  });
});
