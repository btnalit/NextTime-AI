import { describe, expect, it } from 'vitest';
import {
  HIGH_CONFIDENCE_SECRET_PATTERNS,
  STORED_REWRITE_SECRET_PATTERNS,
  createSecretStreamScrubber,
  scrubSecretValues,
} from './index.js';

/**
 * governance/redaction/escaped-lines.test (pure, no DB) — legacy 1016, slice 2a
 * (docs/redaction-write-entry-design-2027-01-01.md §3): a line written inside a string is read as
 * the line itself is. What stands before it there is an escape (`AFTER_JSON_ESCAPE` in
 * substrate/redaction/separators.ts), which the value rules, the tail check and the stream each
 * take for a start, or none does. The rows are lines times the ways of writing one inside a string;
 * every line is also read on its own, so a line no reader hides proves nothing here. FAKE values
 * only.
 */
const K = 'FAKEq7Lm2Xv9Kp4Rt8Wn3Yb';
const BASIC = Buffer.from(`user:${K}`).toString('base64');
/** As long as the flag rule reads one (64 characters after its dashes). */
const LONG_FLAG = `--${'k'.repeat(55)}-password`;

/** A line, and what in it must not show (`K` unless given). */
type Line = readonly [line: string, secret?: string];
/** Lines a value rule reads. */
const RULE_LINES: readonly Line[] = [
  [`Bearer ${K}`],
  [`bearer ${K}`],
  [`Basic ${BASIC}`, BASIC],
  [`--password ${K}`],
  [`--password=${K}`],
  [`--api-key '${K}'`],
  [`${LONG_FLAG} ${K}`],
  [`Authorization: token ${K}`],
  [`Authorization: Bearer ${K}`],
  [`Proxy-Authorization: Negotiate ${K}`],
  [`Cookie: theme=dark; sid=${K}`],
  [`cookie : theme=dark; sid=${K}`],
  [`Set-Cookie: theme=dark; sid=${K}; Path=/`],
  [`API_TOKEN=${K}`],
  [`PGPASSWORD=${K}`],
  [`WORKER_HANDLE=${K}`],
  [`postgres://app:${K}@db.example.invalid/orders`],
];
/** Lines whose name runs on from the escape's own letter: the tail check's to read. */
const NAME_LINES: readonly Line[] = [
  [`password: ${K}`],
  [`token = ${K}`],
  [`handle: ${K}`],
  [`capabilityHandle=${K}`],
  [`cookie=${K}`],
  [`WORKER_HANDLE: ${K}`],
  [`--password: ${K} next`],
];
/** Lines whose value closes no quote, or has more after the quote that closes it: the tail check's. */
const TAIL_LINES: readonly Line[] = [
  [`--token 'note :'${K}' x`],
  [`--password 'a'b.note:'x =${K} y'`],
  [`--password "'&note:${K}`],
];
const LINES = [...RULE_LINES, ...NAME_LINES, ...TAIL_LINES];

/** `line` as a string's characters write it. */
const inString = (line: string): string => JSON.stringify(line).slice(1, -1);
const ESCAPES = ['\\n', '\\t', '\\r', '\\b', '\\f', '\\u000a', '\\uFF1A'];
const WRITTEN: readonly (readonly [name: string, write: (line: string) => string])[] = [
  ...ESCAPES.map(
    (before) =>
      [
        `after ${before}`,
        (line: string) => `up\n{"level":"info","msg":"sent${before}${inString(line)}"}\ndone`,
      ] as const,
  ),
  [
    'in a string twice over',
    (line) => `out ${JSON.stringify({ log: JSON.stringify({ msg: `sent\n${line}` }) })} end`,
  ],
  ['outside JSON', (line) => `level=info msg="sent\\n${inString(line)}"`],
];

/** `pieces` streamed and flushed. */
function streamed(pieces: readonly string[]): string {
  const scrubber = createSecretStreamScrubber();
  let out = '';
  for (const piece of pieces) out += scrubber.push(piece).value;
  return out + scrubber.flush().value;
}

/** The rows of `lines` whose secret `read` hides on a line of its own and shows inside a string. */
function shownInAString(lines: readonly Line[], read: (text: string) => string): string[] {
  const shown: string[] = [];
  for (const [line, secret = K] of lines) {
    if (read(`sent\n${line}\ndone`).includes(secret)) continue;
    for (const [name, write] of WRITTEN) {
      if (read(write(line)).includes(secret)) shown.push(`${name}: ${line}`);
    }
  }
  return shown;
}

describe('a line written inside a string is read as the line itself is (legacy 1016, slice 2a)', () => {
  const whole = (text: string) => scrubSecretValues(text).value;

  it('every line here is hidden on its own, so each row below says something', () => {
    for (const [line, secret = K] of LINES)
      expect(whole(`sent\n${line}\ndone`)).not.toContain(secret);
  });

  it('the whole text', () => {
    expect(shownInAString(LINES, whole)).toEqual([]);
  });

  it('the stored rewrite, which has no tail check: the lines a value rule reads', () => {
    const stored = (text: string) =>
      scrubSecretValues(text, { patterns: STORED_REWRITE_SECRET_PATTERNS }).value;
    expect(shownInAString(RULE_LINES, stored)).toEqual([]);
  });

  it('the patterns that refuse: as many lines as they read on their own', () => {
    const refusing = (text: string) =>
      scrubSecretValues(text, { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS }).value;
    const own = LINES.filter(([line, secret = K]) => !refusing(`sent\n${line}`).includes(secret));
    expect(own.length).toBeGreaterThan(4);
    expect(shownInAString(LINES, refusing)).toEqual([]);
  });

  it(
    'streamed: the whole text at every cut, and a character at a time',
    { timeout: 60_000 },
    () => {
      const wrong: string[] = [];
      for (const [line] of LINES) {
        for (const [, write] of WRITTEN) {
          const text = write(line);
          const expected = whole(text);
          for (let at = 1; at < text.length; at += 1) {
            if (streamed([text.slice(0, at), text.slice(at)]) !== expected)
              wrong.push(`${text} at ${at}`);
          }
          if (streamed([...text]) !== expected) wrong.push(`${text} a character at a time`);
        }
      }
      expect(wrong.slice(0, 5)).toEqual([]);
    },
  );

  it('read again unchanged', () => {
    for (const [line] of LINES) {
      for (const [, write] of WRITTEN) {
        const once = whole(write(line));
        expect(whole(once)).toBe(once);
      }
    }
  });

  it('a word that only ends in such a letter starts nothing', () => {
    for (const text of [
      `unBearer ${K}`,
      `tab--password ${K}`,
      `u000aBearer ${K}`,
      `nhandle: ${K}`,
      `nWORKER_HANDLE=${K}`,
    ]) {
      expect(whole(`see ${text} there`)).toBe(`see ${text} there`);
    }
  });
});
