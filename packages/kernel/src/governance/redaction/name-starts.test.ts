import { describe, expect, it } from 'vitest';
import { createSecretStreamScrubber, scrubSecretValues } from './index.js';

/**
 * governance/redaction/name-starts.test (pure, no DB) — legacy 990 (review #501 on #1639): the tail
 * check starts a name where the value rules start one. The value rules read a `--flag` after a `.`
 * or a `_`, and an upper-case env name after a `.` or a `-`; the tail check did not, so where the
 * value rules' bare value stopped at a quote, nothing read on, and the rest of the value showed in
 * the shape the stored rewrite's repair reads (`[redacted]"<密钥>\"`). Each line here is hidden as
 * written, the whole text and the stream alike, at every cut, and read again unchanged; and no
 * character before any of these names shows the value in that shape. With a `--flag` after a `.` or
 * a `_`, a run of name characters before it and blanks before its `=` make one longer name, from
 * the run: a stream cut before the `=` holds from where that name may start, not from the flag
 * (review #493 on #1650). FAKE values only.
 */
const K = 'FAKEabcdefghijklmnopqrstuvwxyz';
const R = '[redacted]';

/** [text, whole text scrubbed]: the four rows of the seat's probe, written with `K`, and the same
 *  starts with the other separators and names. */
const HIDDEN: readonly (readonly [string, string])[] = [
  [`.--password x"${K}\\"|password = 'b'`, `.--password ${R}`],
  [`token = 'a'.--token x"${K}\\"=`, `token = '${R}'.--token ${R}`],
  [`.--token=a\\\\"${K}\\":`, `.--token=${R}`],
  [`.--token \\\\"\\\\ ${K}\\"}`, `.--token ${R}`],
  [`run _--password=x"${K}\\" done`, `run _--password=${R}`],
  [`say .--api-key x"${K}\\" done`, `say .--api-key ${R}`],
  [`-API_TOKEN=x"${K}\\" y`, `-API_TOKEN=${R}`],
  [`cfg .DB_PASSWORD=x"${K}\\" y`, `cfg .DB_PASSWORD=${R}`],
  // An env name after a `.` or a `-` that ends a longer key: the env-line rule reads it there, by
  // its own words, though the key whole is no secret's name by its last word (review #501 on #1650).
  [`a.X_HANDLE=x"${K}\\" y`, `a.X_HANDLE=${R}`],
  [`note-SESSION_HANDLE=x"${K}\\" y`, `note-SESSION_HANDLE=${R}`],
  [`"a.b.X_HANDLE=x"${K}\\" y`, `"a.b.X_HANDLE=${R}`],
];

/** Values that close cleanly after such a name: hidden, and what follows shows, as after any name. */
const CLEAN: readonly (readonly [string, string])[] = [
  [`.--password ${K} done`, `.--password ${R} done`],
  [`_--token=${K} next`, `_--token=${R} next`],
  [`-API_TOKEN="${K}" next`, `-API_TOKEN="${R}" next`],
  // An outer string's closing quote after the value, as before: the shape stays, holding no value.
  ['-e "PW_TOKEN=FAKEvalue" img \\"x\\"', `-e "PW_TOKEN=${R}" img \\"x\\"`],
];

/** A run of name characters, a `.` or a `_`, a `--flag` and blanks before its `=` or `:`: the seat's
 *  rows and the same with a quote or an escaped quote before the run. Once the `=` comes, the
 *  value rules read the flag with a blank as its separator and the `=` as its value, and the tail
 *  check hides what follows; a stream that held only from the flag let the run's longer name pass. */
const RUN_FLAGS: readonly (readonly [string, string])[] = [
  [`a.--password = x"${K}\\" y`, `a.--password ${R} ${R}`],
  [`note.--token = x"${K}\\" y`, `note.--token ${R} ${R}`],
  [`cfg_--api-key = x"${K}\\" y`, `cfg_--api-key ${R} ${R}`],
  [`\\"cfg_--password = x"${K}\\" y`, `\\"cfg_--password ${R} ${R}`],
  [`a.--password = ${K} y`, `a.--password ${R} ${R}`],
];

/** No name before these: a flag's or an env name's own character stands before it. */
const NO_NAME: readonly string[] = [`a--password x"${K}\\" y`, '0-API_TOKEN x', '_API_TOKEN x'];

/** The shape the stored rewrite's repair reads (`SPLIT_QUOTED_MASK` in secret-values.ts). */
const SPLIT_QUOTED_MASK = /(?<=[=: \t])\[redacted\]"(?:[^"\\]|\\[^"])*\\"/g;

/** `pieces` streamed and flushed. */
function streamed(pieces: readonly string[]): string {
  const scrubber = createSecretStreamScrubber();
  let out = '';
  for (const piece of pieces) out += scrubber.push(piece).value;
  return out + scrubber.flush().value;
}

/** Every text made of one part from each list, in order. */
function combinations(lists: readonly (readonly string[])[]): string[] {
  return lists.reduce<string[]>(
    (texts, list) => texts.flatMap((text) => list.map((part) => text + part)),
    [''],
  );
}

describe('legacy 990: the tail check starts a name where the value rules do', () => {
  it.each(HIDDEN)('%s', (text, expected) => {
    const whole = scrubSecretValues(text);
    expect(whole.value).toBe(expected);
    expect(whole.value).not.toContain(K);
    expect(whole.redactedTails ?? 0).toBeGreaterThan(0);
    expect(scrubSecretValues(whole.value).value).toBe(whole.value);
  });

  it.each(CLEAN)('closed cleanly: %s', (text, expected) => {
    const whole = scrubSecretValues(text);
    expect(whole.value).toBe(expected);
    expect(whole.redactedTails ?? 0).toBe(0);
  });

  it.each(NO_NAME)('no name: %s', (text) => {
    expect(scrubSecretValues(text)).toMatchObject({ value: text, redactedValues: 0 });
  });

  it.each([...HIDDEN, ...CLEAN])(
    'streamed in two at every offset and a character at a time: %s',
    (text, expected) => {
      for (let at = 0; at <= text.length; at += 1) {
        const got = streamed([text.slice(0, at), text.slice(at)]);
        if (got !== expected) expect({ at, got }).toEqual({ at, got: expected });
      }
      expect(streamed([...text])).toBe(expected);
    },
  );

  it.each(RUN_FLAGS)('a run before the flag: %s', (text, expected) => {
    const whole = scrubSecretValues(text);
    expect(whole.value).toBe(expected);
    expect(scrubSecretValues(whole.value).value).toBe(whole.value);
    for (let at = 0; at <= text.length; at += 1) {
      const got = streamed([text.slice(0, at), text.slice(at)]);
      if (got !== expected) expect({ at, got }).toEqual({ at, got: expected });
    }
    expect(streamed([...text])).toBe(expected);
  });

  it('a run before the flag, every combination: the stream is the whole text at every cut', () => {
    const texts = combinations([
      ['', 'say ', '"', '\\"'],
      ['a.', 'note.', 'cfg_', 'a.b.'],
      ['--password', '--token', '--api-key'],
      [' = ', '  :  ', ' ', '\t= '],
      [`x"${K}\\" y`, `${K} y`, `v.--token=${K} y`],
    ]);
    const wrong: string[] = [];
    for (const text of texts) {
      const whole = scrubSecretValues(text).value;
      if (whole.includes(K)) wrong.push(`shown: ${text}`);
      if (scrubSecretValues(whole).value !== whole) wrong.push(`read again: ${text}`);
      for (let at = 1; at < text.length; at += 1) {
        const got = streamed([text.slice(0, at), text.slice(at)]);
        if (got !== whole) wrong.push(`at ${at}: ${text}`);
      }
      if (streamed([...text]) !== whole) wrong.push(`a character at a time: ${text}`);
    }
    expect(wrong).toEqual([]);
    expect(texts).toHaveLength(576);
  }, 60_000);

  it('no character before a name the value rules read leaves its value in the repair’s shape', () => {
    // Every printable ASCII character before each kind of name the value rules read, each value
    // cut at a quote by their bare run: wherever they hid a value there, none of it shows, the
    // whole text and a character at a time.
    const names = [
      '--password ',
      '--password=',
      'password=',
      'password: ',
      'API_TOKEN=',
      'token = ',
    ];
    const values = [`x"${K}\\" y`, `a\\\\"${K}\\" y`, `\\\\"\\\\ ${K}\\"}`];
    const shown: string[] = [];
    let read = 0;
    for (let code = 0x21; code < 0x7f; code += 1) {
      for (const name of names) {
        for (const value of values) {
          const head = `say ${String.fromCharCode(code)}${name}`;
          const text = `${head}${value}`;
          const whole = scrubSecretValues(text).value;
          if (!whole.startsWith(`${head}${R}`)) continue;
          read += 1;
          const stream = streamed([...text]);
          for (const out of [whole, stream]) {
            const left = [...out.matchAll(SPLIT_QUOTED_MASK)].some((m) => m[0].includes(K));
            if (left || out.includes(K)) shown.push(text);
          }
        }
      }
    }
    expect(shown).toEqual([]);
    // The sweep reads names after most characters: a check that it still tries what it should.
    expect(read).toBeGreaterThan(1_000);
  });
});
