import { describe, expect, it } from 'vitest';
import { createSecretStreamScrubber, scrubSecretValues } from './index.js';

/**
 * governance/redaction/separators.test (pure, no DB) — legacy 994: what stands between a secret's
 * name and its value is written once (substrate/redaction/separators.ts), and the value rules, the
 * tail check and the stream read it alike. A `--flag` with blanks before its `=` (`--token = <密钥>`)
 * or with `:` after it (`--token: <密钥>`) read the `=` or `:` as its value, in every reader, and the
 * value showed. Now its value is read after a name's separator, and a bare one, where more stands
 * after it, runs to the end of the line, as the tail check hid it before. A key with ` := ` or
 * ` => ` is read by the tail check alone (the value rules' key separator stays the frozen `[:=]`)
 * and hidden to the end of the line, as before. The rows are made from the grammar (proposal F1' §11, review #501 on it §4): every
 * printable character before the name, and a run of name characters with `.` or `-` (`a.`,
 * `my.app.`, `cfg-`); each name form, a key's last part an upper-case env name among them; each
 * sign; blanks on either side; a value bare, quoted, or stopping at a quote (`x"<密钥>\"`), which
 * only the tail check reads on from. Three things hold on every row:
 *   1. the value rules and the tail check take the name from the same place: no value shows in the
 *      shape only the stored rewrite's repair reads (`[redacted]"<密钥>\"`);
 *   2. the stream is the whole text, at every cut and a character at a time;
 *   3. the whole text read again is unchanged.
 * Within the grammar (eight blanks at most) and after a character that ends a name, no value shows
 * at all. FAKE values only.
 */
const K = 'FAKEabcdefghijklmnopqrstuvwxyz';
const SHOWN = 'FAKEabc';
/** What only the stored rewrite's repair hid (`SPLIT_QUOTED_MASK` in secret-values.ts). */
const REPAIR_SHAPE = /\[redacted\]"(?:[^"\\]|\\[^"])*FAKEabc/;

const PRINTABLE = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
/** A run of name characters and a `.` or `-` before the name (review #501 on the proposal, §4). */
const RUNS = ['a.', 'my.app.', 'cfg-'];
/** Starts after which every name form below is that name, not part of a longer one (after `cfg-`
 *  a flag's `--` is part of `cfg---token`, which no reader takes for a name). */
const ENDS_A_NAME = ['', 'say ', '"', '\\"', '(', '-e ', ', ', 'a.'];

const KEYS = ['token', 'TOKEN', '"token"', "'token'", '\\"token\\"', 'API_TOKEN', 'my.token'];
const FLAGS = ['--token', '--api-key'];
const SIGNS = ['=', ':', ':=', '=>'];
const VALUES = [K, `"${K}"`, `'${K}'`, `x"${K}\\"`];
/** An env name read by its own words, each spelling of each word (`ENV_SECRET_WORDS`), `=` its one
 *  sign (`X_HANDLE=`; review #501 §4: `HANDLE` is a secret's word only alone in the field rule). */
const ENV_NAMES = [
  'X_TOKEN',
  'X_SECRET',
  'X_PASSWORD',
  'X_PASSWD',
  'X_API_KEY',
  'X_APIKEY',
  'X_PRIVATE_KEY',
  'X_PRIVATEKEY',
  'X_CREDENTIAL',
  'X_CREDENTIALS',
  'X_HANDLE',
];

/** `pieces` streamed and flushed. */
function streamed(pieces: readonly string[]): string {
  const scrubber = createSecretStreamScrubber();
  let out = '';
  for (const piece of pieces) out += scrubber.push(piece).value;
  return out + scrubber.flush().value;
}

type Text = { text: string; within: boolean; ends: boolean };

/** The rows: `start`, a name and its separator, a value, ` y`. */
function rows(starts: readonly string[], blanks: readonly (readonly [string, string])[]): Text[] {
  const out: Text[] = [];
  const add = (start: string, separated: string, within: boolean) => {
    for (const value of VALUES) {
      out.push({
        text: `${start}${separated}${value} y`,
        within,
        ends: ENDS_A_NAME.includes(start),
      });
    }
  };
  for (const start of starts) {
    for (const name of [...KEYS, ...FLAGS]) {
      for (const sign of SIGNS) {
        for (const [before, after] of blanks) {
          add(start, `${name}${before}${sign}${after}`, before.length <= 8 && after.length <= 8);
        }
      }
    }
    // The command line's way: a flag and blanks alone.
    for (const flag of FLAGS)
      for (const gap of [' ', '\t', ' '.repeat(8)]) add(start, `${flag}${gap}`, true);
    for (const env of ENV_NAMES) add(start, `${env}=`, true);
  }
  return out;
}

const pad = (n: number) => ' '.repeat(n);
const WITHIN: readonly (readonly [string, string])[] = [
  ['', ''],
  [' ', ' '],
  ['\t', '\t'],
  [pad(8), ''],
  ['', pad(8)],
  [pad(8), pad(8)],
];
const NINE: readonly (readonly [string, string])[] = [
  [pad(9), ''],
  ['', pad(9)],
];

/** The cuts from the character before the name to three past where the value starts, and a
 *  character at a time: where the stream is not the whole text. */
function streamWrong(text: string, whole: string, from: number, to: number): string[] {
  const wrong: string[] = [];
  for (let at = Math.max(0, from); at <= Math.min(text.length, to); at += 1) {
    if (streamed([text.slice(0, at), text.slice(at)]) !== whole) wrong.push(`${text} at ${at}`);
  }
  if (streamed([...text]) !== whole) wrong.push(`${text} a character at a time`);
  return wrong;
}

describe('legacy 994: one separator grammar, read alike by the value rules, the tail check and the stream', () => {
  it(
    'every printable character and run before each form: same start, read again unchanged',
    { timeout: 60_000 },
    () => {
      const texts = rows([...PRINTABLE, ...RUNS], [...WITHIN, ...NINE]);
      expect(texts.length).toBeGreaterThan(50_000);
      const repairShape: string[] = [];
      const shown: string[] = [];
      const reread: string[] = [];
      for (const { text, within, ends } of texts) {
        const whole = scrubSecretValues(text).value;
        if (REPAIR_SHAPE.test(whole)) repairShape.push(text);
        if (within && ends && whole.includes(SHOWN)) shown.push(text);
        if (scrubSecretValues(whole).value !== whole) reread.push(text);
      }
      expect(repairShape.slice(0, 5)).toEqual([]);
      expect(shown.slice(0, 5)).toEqual([]);
      expect(reread.slice(0, 5)).toEqual([]);
    },
  );

  it(
    'streamed at every cut through the name, its separator and the value, and a character at a time',
    { timeout: 120_000 },
    () => {
      const starts = ['', '\\"', 'a.'];
      const texts = rows(starts, [['', ''], [' ', ' '], [pad(8), pad(8)], ...NINE]);
      expect(texts.length).toBeGreaterThan(1_500);
      const wrong: string[] = [];
      for (const { text } of texts) {
        const whole = scrubSecretValues(text).value;
        const start = starts.find((s) => s !== '' && text.startsWith(s))?.length ?? 0;
        const value =
          text.indexOf(K) - (text.includes(`x"${K}`) ? 2 : text.includes(`"${K}`) ? 1 : 0);
        wrong.push(...streamWrong(text, whole, start - 1, value + 3));
        if (wrong.length > 5) break;
      }
      expect(wrong).toEqual([]);
    },
  );

  it("a flag with a name's separator: its value hidden, and a bare one to the end of the line", () => {
    const R = '[redacted]';
    // Where blanks stand before the sign, the floor (v0.70.0's rules, which only add to what is
    // hidden) still reads the blank as the separator and the sign as the value, and hides it too.
    const lines: readonly (readonly [string, string])[] = [
      // A bare value after a name's separator is not known to end at a blank: to the end of the
      // line, where more stands after it, at a line's start or after a command.
      [`run --token = ${K} next`, `run --token ${R} ${R}`],
      [`run --token: ${K} next`, `run --token: ${R}`],
      [`run --token: ${K}`, `run --token: ${R}`],
      [`run --api-key := ${K} next`, `run --api-key ${R} ${R}`],
      [`run --token\t=\t${K} next`, `run --token\t${R}\t${R}`],
      [`--token = ${K} next`, `--token ${R} ${R}`],
      [`  --token: ${K} next`, `  --token: ${R}`],
      [`--token= ${K} next`, `--token= ${R}`],
      [`--password= k: ${K} next`, `--password= ${R}`],
      // A quoted value closes where its quote does.
      [`run --password => "${K}" next`, `run --password ${R} "${R}" next`],
      [`--password => "${K}" next`, `--password ${R} "${R}" next`],
      // The command line's way, `=` alone or blanks alone: a blank ends the value, as before.
      [`--token ${K} next`, `--token ${R} next`],
      [`--token=${K} next`, `--token=${R} next`],
      [`run --token=${K} next`, `run --token=${R} next`],
    ];
    for (const [text, expected] of lines) {
      expect(scrubSecretValues(text).value, text).toBe(expected);
      expect(streamWrong(text, expected, 0, text.length), text).toEqual([]);
    }
  });

  it('a name as long as the tail check reads, its separator at the end of that reach, at every cut', () => {
    // A quote with seven backslashes, 128 characters of a key, another such quote, eight blanks:
    // the farthest from where a name starts its sign can stand (`NAME_SEPARATOR_REACH`, 152).
    const Q7 = `${'\\'.repeat(7)}"`;
    const key = `${'k'.repeat(122)}_token`;
    const named = `say ${Q7}${key}${Q7}${pad(8)}`;
    expect(named.length - 'say '.length).toBe(152);
    for (const sign of SIGNS) {
      const text = `${named}${sign} x"${K}\\" y`;
      const whole = scrubSecretValues(text).value;
      expect(whole, text).not.toContain(SHOWN);
      expect(streamWrong(text, whole, 0, text.length), text).toEqual([]);
    }
  });
});
