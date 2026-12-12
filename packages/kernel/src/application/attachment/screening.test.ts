import { describe, expect, it } from 'vitest';
import { sealCheckOf } from '../eval-seal/seal.js';
import { SealSpanIndex } from '../eval-seal/span-index.js';
import {
  CREDENTIAL_PART_CHARS,
  CREDENTIAL_PART_OVERLAP_CHARS,
  type ScreenedSheet,
  credentialParts,
  screenAttachmentText,
  sheetNameScreenedText,
  shownAttachmentText,
} from './screening.js';
import { lineOfOffset, lineStarts } from './text.js';
import { parsedTextOf, screeningPlacesOf } from './units.js';

/**
 * C-005 AT2 (I-AT5) — the screening of an attachment's text (`screening.ts`): a suspected
 * credential is refused with its line and never its value; evaluation content without a location.
 * Every value here is fake.
 */

const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
/** A key block's first or last line, spelled from a word: the repository's secret scan reads the
 *  source, and a block written out would read to it as a key. */
const marker = (edge: 'BEGIN' | 'END') => `-----${edge} PRIVATE KEY-----`;
const noPause = async () => {};

/** A text of ordinary lines, about `chars` characters long. */
function filler(chars: number): string {
  const line = 'the quick brown fox jumps over the lazy dog\n';
  return line.repeat(Math.ceil(chars / line.length));
}

async function screen(text: string, seal: Parameters<typeof screenAttachmentText>[2] = null) {
  return screenAttachmentText(text, lineStarts(text), seal, noPause);
}

describe('screenAttachmentText — credentials', () => {
  it('passes an ordinary text', async () => {
    expect(await screen('notes\nnothing secret here\n')).toEqual({ passed: true });
    expect(await screen('')).toEqual({ passed: true });
  });

  it('refuses one with a suspected credential, naming its line and not its value', async () => {
    const text = `first\nsecond\ntoken: ghp_${FAKE}\nfourth\n`;
    const verdict = await screen(text);
    expect(verdict).toEqual({
      passed: false,
      error: {
        code: 'credential_suspected',
        location: { kind: 'lines', from: 3, to: 3 },
        reason: null,
      },
    });
    expect(JSON.stringify(verdict)).not.toContain(FAKE);
  });

  it('names the first of several', async () => {
    const text = `a\nAuthorization: Bearer ${FAKE}\nb\nghp_${FAKE}\n`;
    expect(await screen(text)).toMatchObject({
      error: { location: { kind: 'lines', from: 2, to: 2 } },
    });
  });

  it('finds one far into a long text, read in parts', async () => {
    const before = filler(CREDENTIAL_PART_CHARS * 3);
    const linesBefore = lineStarts(before).length - 1;
    const text = `${before}key ghp_${FAKE}\n${filler(5000)}`;
    let pauses = 0;
    const verdict = await screenAttachmentText(text, lineStarts(text), null, async () => {
      pauses += 1;
    });
    expect(verdict).toMatchObject({
      error: { location: { kind: 'lines', from: linesBefore + 1, to: linesBefore + 1 } },
    });
    // It gave the event loop back between parts.
    expect(pauses).toBeGreaterThanOrEqual(3);
  });

  it('a value on the line after its name, or a PEM block, is refused from the line it starts on', async () => {
    for (const [head, body] of [
      ['Authorization: Bearer\n', `  ${FAKE}\n`],
      ['password: |\n', `  ${FAKE}\n`],
      [`${marker('BEGIN')}\n`, `${FAKE}\n${marker('END')}\n`],
    ] as const) {
      // The first part ends after the head (exactly a part long): what follows is the next part's.
      const lines = filler(CREDENTIAL_PART_CHARS - head.length - 200);
      const pad = `${'y'.repeat(CREDENTIAL_PART_CHARS - head.length - lines.length - 1)}\n`;
      const cut = lines.length + pad.length;
      const text = `${lines}${pad}${head}${body}${filler(1000)}`;
      const starts = lineStarts(text);
      const [firstPart] = credentialParts(starts);
      expect(firstPart?.end, head).toBe(CREDENTIAL_PART_CHARS);
      expect(await screen(text), head).toMatchObject({
        error: { location: { from: lineOfOffset(starts, cut) } },
      });
    }
  });

  it('a long text holding none passes, part after part', async () => {
    expect(await screen(filler(CREDENTIAL_PART_CHARS * 4))).toEqual({ passed: true });
  });
});

describe('credentialParts', () => {
  it('every line read, in parts of whole lines, each reading again the lines before it', () => {
    expect(CREDENTIAL_PART_OVERLAP_CHARS).toBeGreaterThan(0);
    let seed = 11;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed;
    };
    for (let round = 0; round < 20; round++) {
      const lines: string[] = [];
      const count = 1 + (next() % 2000);
      for (let i = 0; i < count; i++) {
        const roll = next() % 100;
        lines.push('x'.repeat(roll < 2 ? 19_000 : roll < 20 ? next() % 3000 : next() % 80));
      }
      const text = lines.join('\n');
      const starts = lineStarts(text);
      const parts = [...credentialParts(starts)];
      const atLineStart = new Set(starts);
      let read = 0;
      for (const part of parts) {
        expect(part.fresh).toBe(read);
        expect(part.end).toBeGreaterThan(part.fresh);
        expect(part.end - part.fresh).toBeLessThanOrEqual(CREDENTIAL_PART_CHARS);
        for (const edge of [part.start, part.fresh, part.end]) {
          expect(atLineStart.has(edge), String(edge)).toBe(true);
        }
        // Again: at least the overlap's worth of whole lines, or everything from the start.
        expect(part.start === 0 || part.fresh - part.start >= CREDENTIAL_PART_OVERLAP_CHARS).toBe(
          true,
        );
        // And not a whole line more than it needs.
        const lineAfterStart = starts[starts.indexOf(part.start) + 1] as number;
        expect(
          part.start === part.fresh || part.fresh - lineAfterStart < CREDENTIAL_PART_OVERLAP_CHARS,
        ).toBe(true);
        read = part.end;
      }
      expect(read).toBe(text.length);
    }
    expect([...credentialParts(lineStarts(''))]).toEqual([]);
  });
});

describe('screenAttachmentText — evaluation content', () => {
  const holdout = 'the held back question asks which of the three routers drops packets first';
  const spans = new SealSpanIndex();
  spans.add(holdout);
  const canary = `NTEVAL-${'0123456789abcdef'.repeat(2)}`;
  const seal = sealCheckOf(new Set([canary.toLowerCase()]), spans);

  it('refuses a verbatim run of a holdout case, with no location (I-E4)', async () => {
    expect(await screen(`intro\n${holdout.toUpperCase()}\n`, seal)).toEqual({
      passed: false,
      error: { code: 'evaluation_content_withheld', location: null, reason: null },
    });
  });

  it("refuses a suite's canary", async () => {
    expect(await screen(`see ${canary} here\n`, seal)).toMatchObject({
      error: { code: 'evaluation_content_withheld' },
    });
  });

  it('a credential is named first, with its line', async () => {
    expect(await screen(`${holdout}\nghp_${FAKE}\n`, seal)).toMatchObject({
      error: { code: 'credential_suspected', location: { from: 2 } },
    });
  });

  it('passes text that only shares words with it, and anything when the workspace has no suite', async () => {
    expect(await screen('which of the routers drops packets? none\n', seal)).toEqual({
      passed: true,
    });
    expect(await screen(`${holdout}\n`, null)).toEqual({ passed: true });
  });
});

describe("shownAttachmentText: a file's text as it is handed out", () => {
  const lines = (text: string) => text.split('\n').length;
  /** A read withheld: each of its lines `[redacted]`, an empty one empty. */
  const withheld = (text: string) =>
    text
      .split('\n')
      .map((line) => (line === '' ? '' : '[redacted]'))
      .join('\n');

  it('hands out text the rule finds nothing in as it is stored, with or without lines before it', () => {
    const text = 'first line\n  the second, indented\n\nfourth\n';
    expect(shownAttachmentText(text)).toBe(text);
    expect(shownAttachmentText(text, filler(CREDENTIAL_PART_OVERLAP_CHARS))).toBe(text);
  });

  it('withholds a read the rule finds a value in (a rule added since), keeping its lines', () => {
    const text = `first\ntoken: ghp_${FAKE}\n\nthird\n`;
    const shown = shownAttachmentText(text);
    expect(shown).not.toContain(FAKE);
    expect(shown).toBe(withheld(text));
    expect(shown.split('\n')).toEqual(['[redacted]', '[redacted]', '', '[redacted]', '']);
    expect(lines(shown)).toBe(lines(text));
  });

  it('withholds the value on the line after its name, which the rule leaves as it is', () => {
    // The rule fires on the name line (`Bearer` reads as the value) and leaves the token: masking
    // value by value would hand the token out.
    const token = `${FAKE}${FAKE}`;
    const text = `call it with\nAuthorization: Bearer\n${token}\nthen\n`;
    expect(shownAttachmentText(text)).not.toContain(token);
    expect(shownAttachmentText(text)).toBe(withheld(text));
  });

  it("withholds a read whose value's name is in the lines before it", () => {
    const token = `${FAKE}${FAKE}`;
    // The read starts at the token: alone, the rule finds nothing in it.
    expect(shownAttachmentText(`${token}\nnext\n`)).toBe(`${token}\nnext\n`);
    expect(shownAttachmentText(`${token}\nnext\n`, 'Authorization: Bearer\n')).toBe(
      '[redacted]\n[redacted]\n',
    );
    const value = `    hunter2-${FAKE}\n  user: x\n`;
    expect(shownAttachmentText(value, 'db:\n  password: |\n')).toBe(withheld(value));
  });

  it('withholds a read inside a block whose first line is before it, and one of a split pair', () => {
    const rest = `${FAKE}\n${marker('END')}\nafter\n`;
    const shown = shownAttachmentText(rest, `a\n${marker('BEGIN')}\n${FAKE}\n`);
    expect(shown).not.toContain(FAKE);
    expect(shown).toBe(withheld(rest));
    const pair = ` "hunter2-${FAKE}"}\nok\n`;
    expect(shownAttachmentText(pair, '{"password":\n')).toBe(withheld(pair));
  });

  it('withholds a read that continues a cut line whose name is in the lines before it', () => {
    // A line longer than a read is cut into several (`text.ts`): the read starts mid-line.
    const rest = `er2-${FAKE}\nnext\n`;
    expect(shownAttachmentText(rest, 'x\npassword: hunt')).toBe(withheld(rest));
  });

  it('withholds a read when the value is in the lines before it alone (over-withholding)', () => {
    // What it finds may be anywhere in the two; the read after a value is withheld with it.
    const before = `token: ghp_${FAKE}\n${filler(CREDENTIAL_PART_OVERLAP_CHARS)}`;
    expect(shownAttachmentText('plain\n', before)).toBe('[redacted]\n');
  });
});

describe('screenAttachmentText — a parsed file: pages, worksheets and their names (AT4c)', () => {
  const page = (number: number, text: string) => ({ kind: 'page' as const, number, text });
  const sheet = (ordinal: number, name: string, text: string) => ({
    kind: 'sheet' as const,
    ordinal,
    name,
    text,
  });
  type Unit = ReturnType<typeof page> | ReturnType<typeof sheet>;

  async function screenParsed(
    category: 'pdf' | 'table',
    units: Unit[],
    seal: Parameters<typeof screenAttachmentText>[2] = null,
  ) {
    const parsed = parsedTextOf(units);
    return screenAttachmentText(
      parsed.text,
      parsed.starts,
      seal,
      noPause,
      screeningPlacesOf(category, parsed),
    );
  }

  it('a PDF credential is refused with its page; a table one with its row of a worksheet by place', async () => {
    expect(
      await screenParsed('pdf', [page(1, 'intro'), page(2, `a\nghp_${FAKE}`), page(3, 'end')]),
    ).toEqual({
      passed: false,
      error: {
        code: 'credential_suspected',
        location: { kind: 'pages', from: 2, to: 2 },
        reason: null,
      },
    });
    const verdict = await screenParsed('table', [
      sheet(1, 'Plan', 'a\tb'),
      sheet(2, 'Q4 layoffs', `h\tv\nr\t1\nx\tghp_${FAKE}`),
    ]);
    expect(verdict).toMatchObject({
      error: { location: { kind: 'rows', sheet: '#2', from: 3, to: 3 } },
    });
    expect(JSON.stringify(verdict)).not.toMatch(/Q4|Plan/);
  });

  it('a value whose name ends one page and starts the next is refused from the page it starts on', async () => {
    expect(
      await screenParsed('pdf', [
        page(1, 'a'),
        page(2, 'b'),
        page(3, 'text\nAuthorization: Bearer'),
        page(4, `  ${FAKE}\nmore`),
      ]),
    ).toMatchObject({ error: { location: { kind: 'pages', from: 3, to: 3 } } });
  });

  it('a credential in a worksheet name is refused with the worksheet by place, never its name', async () => {
    const verdict = await screenParsed('table', [
      sheet(1, 'ok', 'a'),
      sheet(2, `ghp_${FAKE}`, 'b'),
    ]);
    expect(verdict).toEqual({
      passed: false,
      error: {
        code: 'credential_suspected',
        location: { kind: 'rows', sheet: '#2', from: 1, to: 1 },
        reason: null,
      },
    });
    expect(JSON.stringify(verdict)).not.toContain(FAKE);
  });

  it('a name that is a value’s name, with the value in A1, is read as one', async () => {
    const units = [sheet(1, 'notes', 'a'), sheet(2, 'Authorization: Bearer', `${FAKE}\tx`)];
    expect(await screenParsed('table', units)).toMatchObject({
      error: { location: { kind: 'rows', sheet: '#2', from: 1, to: 1 } },
    });
    // The same value under an ordinary name passes: it is the name that made it one.
    expect(
      await screenParsed('table', [sheet(1, 'notes', 'a'), sheet(2, 'tokens', `${FAKE}\tx`)]),
    ).toEqual({ passed: true });
  });

  it('a credential in the text is named before one in a name; a name before evaluation content', async () => {
    expect(
      await screenParsed('table', [sheet(1, `ghp_${FAKE}`, 'a'), sheet(2, 'b', `ghp_${FAKE}`)]),
    ).toMatchObject({ error: { location: { kind: 'rows', sheet: '#2', from: 1, to: 1 } } });
    const holdout = 'the held back question asks which of the three routers drops packets first';
    const spans = new SealSpanIndex();
    spans.add(holdout);
    const seal = sealCheckOf(new Set(), spans);
    expect(
      await screenParsed('table', [sheet(1, holdout, 'a'), sheet(2, `ghp_${FAKE}`, 'b')], seal),
    ).toMatchObject({ error: { code: 'credential_suspected' } });
  });

  it('evaluation content in a worksheet name is withheld with no location', async () => {
    const holdout = 'the held back question asks which of the three routers drops packets first';
    const spans = new SealSpanIndex();
    spans.add(holdout);
    const seal = sealCheckOf(new Set(), spans);
    expect(await screenParsed('table', [sheet(1, 'a', 'x'), sheet(2, holdout, 'y')], seal)).toEqual(
      {
        passed: false,
        error: { code: 'evaluation_content_withheld', location: null, reason: null },
      },
    );
  });

  it('a name is read with its own worksheet’s opening lines only, at least the overlap of them', () => {
    const parsed = parsedTextOf([
      sheet(1, 'one', 'previous\n'),
      sheet(2, 'two', filler(CREDENTIAL_PART_OVERLAP_CHARS * 3)),
      sheet(3, 'three', 'next'),
    ]);
    const [, second, third] = screeningPlacesOf('table', parsed).sheets;
    const read = sheetNameScreenedText(second as ScreenedSheet, parsed.text, parsed.starts);
    expect(read.startsWith('two\nthe quick')).toBe(true);
    expect(read).not.toContain('previous');
    expect(read.length - 'two\n'.length).toBeGreaterThanOrEqual(CREDENTIAL_PART_OVERLAP_CHARS);
    expect(read.length - 'two\n'.length).toBeLessThan(CREDENTIAL_PART_OVERLAP_CHARS + 100);
    expect(read.endsWith('\n')).toBe(true);
    // The last worksheet's read stops at the text's end; an empty one is its name alone.
    expect(sheetNameScreenedText(third as ScreenedSheet, parsed.text, parsed.starts)).toBe(
      'three\nnext\n',
    );
    const empty = parsedTextOf([sheet(1, 'blank', ''), sheet(2, 'b', 'x')]);
    const [blank] = screeningPlacesOf('table', empty).sheets;
    expect(sheetNameScreenedText(blank as ScreenedSheet, empty.text, empty.starts)).toBe('blank\n');
  });
});
