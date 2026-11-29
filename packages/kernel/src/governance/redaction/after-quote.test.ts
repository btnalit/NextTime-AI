import { describe, expect, it } from 'vitest';
import { createSecretStreamScrubber, scrubSecretValues } from './index.js';

/**
 * governance/redaction/after-quote.test (pure, no DB) — the class left after legacy 990 (review
 * #501 on #1650; proposal F1', both seats): a value that stopped at a `"` the tail check reads as
 * the close of an outer string, followed by the shape the stored rewrite's repair reads — no `"`
 * that is not escaped, then a close `C` (an odd run of backslashes and a `"`) with no partner (a
 * `"` after as many backslashes) after it. The check showed the tail; only the repair hid what
 * stood in it. Now the line is hidden from the value on, the whole text and the stream alike, at
 * every cut. A `C` with its partner (`-e "PW_TOKEN=…" img \"x\"`) stays as before, and so do a
 * `"` that is not escaped coming first, and `'`. The check reads `SPLIT_LOOK` (256) characters
 * after the close: both sides of the bound are read here, and a line with every part at its
 * longest, which a stream holds within `STREAM_HOLD_MAX_CHARS` (review #493 on the proposal).
 * FAKE values only.
 */
const K = 'FAKEabcdefghijklmnopqrstuvwxyz';
const R = '[redacted]';
const LOOK = 256;

/** [text, whole text scrubbed]: the shape, unpaired — hidden from the value on. */
const HIDDEN: readonly (readonly [string, string])[] = [
  [`say "token: x" ${K}\\" y`, `say "token: ${R}`],
  // CI's sample's row (`credentials/plainjson`, seed 8): a name whose value has a blank in it.
  [`say "token: x" svc_password = x ${K}\\" y`, `say "token: ${R}`],
  [`say "token: x" ${K}\\\\\\" y`, `say "token: ${R}`],
  [`say "token: x" ${K}\\\\\\\\\\" y`, `say "token: ${R}`],
  // A quote after another run of backslashes is no partner.
  [`say "token: x" ${K}\\" y \\\\\\" z`, `say "token: ${R}`],
  // No partner, no secret: the text after the value is lost as written (review #501: accepted;
  // v0.70.1's repair rewrites these on upgrade, `-e "PW_TOKEN=\"[redacted]\"x`).
  ['-e "PW_TOKEN=x" img \\"x', `-e "PW_TOKEN=${R}`],
  ['run "API_TOKEN=x" then print \\"done', `run "API_TOKEN=${R}`],
];

/** [text, whole text scrubbed]: as before — the value hidden, what follows shown. */
const CLEAN: readonly (readonly [string, string])[] = [
  // `C` and its partner: a string escaped once more, written whole.
  ['-e "PW_TOKEN=x" img \\"x\\"', `-e "PW_TOKEN=${R}" img \\"x\\"`],
  ['sh -c "export API_TOKEN=x" && echo \\"ok\\"', `sh -c "export API_TOKEN=${R}" && echo \\"ok\\"`],
  ['-e "PW_TOKEN=x" img \\\\\\"x\\\\\\"', `-e "PW_TOKEN=${R}" img \\\\\\"x\\\\\\"`],
  ['-e "PW_TOKEN=x" img \\\\\\\\\\"x\\\\\\\\\\"', `-e "PW_TOKEN=${R}" img \\\\\\\\\\"x\\\\\\\\\\"`],
  [
    `-e "PW_TOKEN=x" a \\"${'b'.repeat(200)}\\" c`,
    `-e "PW_TOKEN=${R}" a \\"${'b'.repeat(200)}\\" c`,
  ],
  // A `"` that is not escaped first: not the repair's shape, which has none before `C`.
  ['say "token: x" a"b \\" y', `say "token: ${R}" a"b \\" y`],
  // `'` is not read: an unpaired `\'` is common shell text (review #501 on the proposal).
  ["export TOKEN='x' && echo don\\'t", `export TOKEN='${R}' && echo don\\'t`],
];

const head = 'say "token: x"';
const pad = (n: number) => ' '.repeat(n);

/** A line whose close `C`'s quote stands `at` characters after the outer close (0 right after it),
 *  with `K` before it, and — `partner` — a partner whose quote stands that far after it. */
function bounded(at: number, partner?: number): string {
  const before = ` ${K}`;
  let text = `${head}${before}${pad(at - before.length - 1)}\\"`;
  if (partner !== undefined) text += `${pad(partner - at - 2)}\\"`;
  return `${text} end`;
}

/** `pieces` streamed and flushed, and whether the stream paused at its bound. */
function streamed(pieces: readonly string[]): { value: string; paused: boolean } {
  const scrubber = createSecretStreamScrubber();
  let value = '';
  let paused = false;
  for (const piece of pieces) {
    const out = scrubber.push(piece);
    value += out.value;
    if (out.paused === true) paused = true;
  }
  return { value: value + scrubber.flush().value, paused };
}

/** Each cut in `cuts` streamed in two, and a character at a time: where it is not `expected`. */
function streamWrong(text: string, expected: string, cuts: Iterable<number>): string[] {
  const wrong: string[] = [];
  for (const at of cuts) {
    const got = streamed([text.slice(0, at), text.slice(at)]);
    if (got.value !== expected || got.paused) wrong.push(`at ${at}: ${got.value.slice(-60)}`);
  }
  const each = streamed([...text]);
  if (each.value !== expected || each.paused) wrong.push('a character at a time');
  return wrong;
}

const everyCut = (text: string) => Array.from({ length: text.length + 1 }, (_, at) => at);

describe('the repair shape after an outer close, unpaired, is hidden as written', () => {
  it.each(HIDDEN)('%s', (text, expected) => {
    const whole = scrubSecretValues(text);
    expect(whole.value).toBe(expected);
    expect(whole.redactedTails ?? 0).toBeGreaterThan(0);
    expect(scrubSecretValues(whole.value).value).toBe(whole.value);
  });

  it.each(CLEAN)('as before: %s', (text, expected) => {
    const whole = scrubSecretValues(text);
    expect(whole.value).toBe(expected);
    expect(whole.redactedTails ?? 0).toBe(0);
    expect(scrubSecretValues(whole.value).value).toBe(whole.value);
  });

  it.each([...HIDDEN, ...CLEAN])('streamed at every cut: %s', (text, expected) => {
    expect(streamWrong(text, expected, everyCut(text))).toEqual([]);
  });
});

describe(`the bound: ${LOOK} characters after the outer close`, () => {
  const hidden = `${head.slice(0, -2)}${R}`;
  const rows: readonly (readonly [string, string, string])[] = [
    ['C within, no partner', bounded(LOOK - 1), hidden],
    ['C within, its partner within', bounded(LOOK - 10, LOOK - 1), bounded(LOOK - 10, LOOK - 1)],
    ['C within, its partner one past', bounded(LOOK - 10, LOOK), hidden],
    // The one case the repair hides and this does not: `C` past the bound (review #501 on the
    // proposal — legacy 919 step 2 counts it).
    ['C one past', bounded(LOOK), bounded(LOOK)],
    // Its backslashes within, its quote one past: a `C` is read by its quote.
    [
      'C one past, its backslashes within',
      `${head} ${K}${pad(LOOK - K.length - 4)}\\\\\\" end`,
      '',
    ],
  ];
  it.each(rows)('%s', (_name, text, expected) => {
    const want =
      expected === ''
        ? text.replace(`token: x"`, `token: ${R}"`)
        : expected.replace(`token: x"`, `token: ${R}"`);
    const whole = scrubSecretValues(text).value;
    expect(whole).toBe(want);
    expect(scrubSecretValues(whole).value).toBe(whole);
    expect(streamWrong(text, whole, everyCut(text))).toEqual([]);
  });
});

describe('a line with every part at its longest, held within the stream bound (review #493)', () => {
  const Q7 = `${'\\'.repeat(7)}"`;
  const name = `${'x'.repeat(122)}_token`;
  const opening = `" ${Q7}${name}${Q7}${pad(8)}=>${pad(8)}`;
  // A quoted value whose close starts `TAIL_VALUE_MAX_CHARS` (3,584) after its first character.
  const value = `${Q7}${'A'.repeat(3_584 - Q7.length)}${Q7}`;
  const masks = `${Q7}${R}${Q7}`.repeat(4);
  const start = opening.length + value.length;
  const lines: readonly (readonly [string, string, boolean])[] = [
    ['C near the bound, its partner past it', `"${pad(LOOK - 3)}\\"${pad(10)}x\\" end`, true],
    ['C and its partner within', `"${pad(LOOK - 20)}\\" x\\" end`, false],
  ];
  it.each(lines)('%s', (_name, after, hides) => {
    const text = opening + value + masks + after;
    const whole = scrubSecretValues(text).value;
    expect(whole.endsWith(after)).toBe(!hides);
    expect(whole).not.toContain('AAAA');
    // Every cut from the value's last 64 characters to the end, every 64th before.
    const cuts = everyCut(text).filter((at) => at >= start - 64 || at % 64 === 0);
    expect(streamWrong(text, whole, cuts)).toEqual([]);
  });
});
