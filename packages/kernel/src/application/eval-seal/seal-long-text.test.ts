import { describe, expect, it } from 'vitest';
import { LONG_TEXT_PART_CHARS, normalizeLongSealText, sealCheckOf } from './seal.js';
import { SEAL_SPAN_CHARS, SealSpanIndex, normalizeSealText } from './span-index.js';

/**
 * C-005 AT2 — the seal over one long text (`seal.ts`'s `SealCheck`), read in parts so a file of
 * millions of characters never holds the event loop: it gives the same normalized text as the
 * whole read at once, and finds every window and canary wherever the parts are cut.
 */

const noPause = async () => {};

/** A deterministic text over an alphabet chosen for what normalization does at a cut: a sigma
 *  that is final or not, full-width and ligature forms, combining marks, Hangul jamo that compose,
 *  surrogate pairs, every kind of whitespace and the punctuation a part may end before. */
function fuzzText(length: number, seed: number): string {
  const alphabet = [
    'a',
    'b',
    'Σ',
    'σ',
    'ς',
    'Ａ',
    'ﬁ',
    'é',
    '́',
    'ᄀ',
    'ᅡ',
    '\u{1F600}',
    'İ',
    ' ',
    '  ',
    '\t',
    '\n',
    ' ',
    '　',
    '1',
    '-',
    ',',
    '.',
    "'",
    ':',
  ];
  let state = seed;
  const parts: string[] = [];
  let total = 0;
  while (total < length) {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    const piece = alphabet[state % alphabet.length] as string;
    parts.push(piece);
    total += piece.length;
  }
  return parts.join('');
}

describe('normalizeLongSealText', () => {
  it('gives what normalizeSealText gives the whole text', async () => {
    for (const [length, seed] of [
      [10, 1],
      [LONG_TEXT_PART_CHARS - 1, 2],
      [LONG_TEXT_PART_CHARS * 3 + 17, 3],
      [LONG_TEXT_PART_CHARS * 5, 4],
    ] as const) {
      const text = fuzzText(length, seed);
      expect(await normalizeLongSealText(text, noPause)).toBe(normalizeSealText(text));
    }
  });

  it('at a cut: a final sigma, whitespace on both sides of it, a full-width form after it', async () => {
    const before = 'x'.repeat(LONG_TEXT_PART_CHARS - 3);
    for (const text of [
      `${before}ΑΣ  　 ΣΑ`,
      `${before}ab   cd`,
      `${before}ab1Ａ`,
      `${before}ΑΣ,ΑΣ`,
      ` ${before}ΑΣ \n`,
    ]) {
      expect(await normalizeLongSealText(text, noPause)).toBe(normalizeSealText(text));
    }
  });

  it('a run of letters past a part with nothing to cut before: cut where it must, never inside a surrogate pair', async () => {
    const pair = '\u{1F600}';
    const text = `${'q'.repeat(LONG_TEXT_PART_CHARS - 1)}${pair}${'q'.repeat(100)}`;
    expect(await normalizeLongSealText(text, noPause)).toBe(normalizeSealText(text));
    const plain = 'q'.repeat(LONG_TEXT_PART_CHARS * 2 + 3);
    expect(await normalizeLongSealText(plain, noPause)).toBe(normalizeSealText(plain));
  });

  it('gives the event loop back between parts', async () => {
    let pauses = 0;
    await normalizeLongSealText('word '.repeat(LONG_TEXT_PART_CHARS), async () => {
      pauses += 1;
    });
    expect(pauses).toBeGreaterThanOrEqual(5);
  });
});

describe('sealCheckOf — withholdsLongText', () => {
  const holdout = 'which of the three routers drops packets first when the uplink flaps twice';
  const spans = new SealSpanIndex();
  spans.add(holdout);
  const canary = `nteval-${'fedcba9876543210'.repeat(2)}`;
  const check = sealCheckOf(new Set([canary]), spans);

  it('finds a window or a canary across every place a slice of the normalized text ends', async () => {
    for (const offset of [0, 1, SEAL_SPAN_CHARS - 1, SEAL_SPAN_CHARS, SEAL_SPAN_CHARS + 1]) {
      const at = LONG_TEXT_PART_CHARS - offset;
      const pad = (n: number) => 'z'.repeat(n);
      // Lengths in normalized characters: the padding is letters, already normalized.
      const window = holdout.slice(0, SEAL_SPAN_CHARS);
      expect(
        await check.withholdsLongText(`${pad(at)}${window}${pad(LONG_TEXT_PART_CHARS)}`, noPause),
        `window at ${at}`,
      ).toBe(true);
      expect(
        await check.withholdsLongText(
          `${pad(at)} ${canary.toUpperCase()} ${pad(LONG_TEXT_PART_CHARS)}`,
          noPause,
        ),
        `canary at ${at}`,
      ).toBe(true);
    }
  });

  it('finds a re-cased, re-spaced, full-width copy deep in a long text', async () => {
    const copy = holdout.toUpperCase().replace(/ /g, '\n\t ').replace('ROUTERS', 'ＲＯＵＴＥＲＳ');
    const text = `${'filler words, '.repeat(LONG_TEXT_PART_CHARS / 2)}${copy}`;
    expect(await check.withholdsLongText(text, noPause)).toBe(true);
  });

  it('answers what one check of the whole text would, for text that holds none', async () => {
    const text = `${'filler words, '.repeat(LONG_TEXT_PART_CHARS / 2)}${holdout.slice(0, SEAL_SPAN_CHARS - 1)}`;
    expect(await check.withholdsLongText(text, noPause)).toBe(false);
    expect(spans.holdsWindowOf(normalizeSealText(text))).toBe(false);
  });
});
