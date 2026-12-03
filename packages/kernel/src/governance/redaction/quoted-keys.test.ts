import { describe, expect, it } from 'vitest';
import { createSecretStreamScrubber, scrubSecretValues } from './index.js';

/**
 * governance/redaction/quoted-keys.test (pure, no DB) — redaction boundary stage 2, the second item
 * (`docs/redaction-boundary-design-2026-11-27.md` §7; legacies 938 and 943): the tail check reads a
 * quoted key whole, its escapes in it, where the key holds more than a name — the way encoders
 * write such keys. Before, it read only the key's last run of name characters (`v2` in
 * `"db_password\\v2"`), and every rule showed the value. Each line here is hidden as written, the
 * whole text and the stream alike, at every cut, and read again unchanged. FAKE values only.
 */
const K = 'FAKEabcdefghijklmnopqrstuvwxyz';
const R = '[redacted]';

/** [text, whole text scrubbed]. */
const HIDDEN: readonly (readonly [string, string])[] = [
  // A `\` in the key, written `\\` (legacy 943).
  [`{"password\\\\k": "${K}"}`, `{"password\\\\k": "${R}"}`],
  [`{"db_password\\\\v2":"${K}","x":"y"}`, `{"db_password\\\\v2":"${R}","x":"y"}`],
  [
    `{"HKLM\\\\SOFTWARE\\\\App\\\\Password\\\\old": "${K}"}`,
    `{"HKLM\\\\SOFTWARE\\\\App\\\\Password\\\\old": "${R}"}`,
  ],
  // What is not ASCII, written `\uXXXX` (Python's `json.dumps`).
  [
    `{"access_token\\uff08\\u65e7\\uff09": "${K}"}`,
    `{"access_token\\uff08\\u65e7\\uff09": "${R}"}`,
  ],
  // `/` written `\/` (PHP's `json_encode`).
  [`{"oauth\\/token\\/v2": "${K}"}`, `{"oauth\\/token\\/v2": "${R}"}`],
  // Pretty-printed, a pair before it.
  [
    `{\n  "user": "app",\n  "secret\\\\v2": "${K}"\n}`,
    `{\n  "user": "app",\n  "secret\\\\v2": "${R}"\n}`,
  ],
  // Inside a string: every escape of the key written once more.
  [
    `{"body":"{\\"db_password\\\\\\\\v2\\":\\"${K}\\"}"}`,
    `{"body":"{\\"db_password\\\\\\\\v2\\":\\"${R}\\"}"}`,
  ],
  [
    `request payload="{\\"token\\\\uff08\\\\u65e7\\\\uff09\\":\\"${K}\\"}" status=200`,
    `request payload="{\\"token\\\\uff08\\\\u65e7\\\\uff09\\":\\"${R}\\"}" status=200`,
  ],
  // The key's last run of name characters is read as before: `handle` alone is a secret's name to
  // the field rule, `session\handle` is not.
  [`{"session\\\\handle": "${K}"}`, `{"session\\\\handle": "${R}"}`],
  // The examples legacy 943 lists; the second and third were hidden by that last run already.
  [`{"path\\\\to\\\\passwordx": "${K}"}`, `{"path\\\\to\\\\passwordx": "${R}"}`],
  [`{"db\\\\password": "${K}"}`, `{"db\\\\password": "${R}"}`],
];

/** Legacy 938's example, a key opened by a plain quote and closed by an escaped one: hidden since
 *  the tail check (stage 1b), from the value after `API_KEY=` to the end of the line. And keys only
 *  their last run of name characters makes a secret's name, closed by more backslashes than opened
 *  them: read whole, such a key ends with the extra ones, and `handle` is still read before them
 *  (review #493 on #1648; main read it there by the second form). */
const MIXED_QUOTES: readonly (readonly [string, string])[] = [
  [`API_KEY="password\\" = \\"${K}`, `API_KEY=${R}`],
  [`{"body":"\\"token": "${K}\\""}`, `{"body":"\\"token": "${R}"}`],
  ...[
    `{"session\\\\handle\\": "${K}"}`,
    `{"session\\\\handle\\\\": "${K}"}`,
    `{"session\\\\handle\\\\\\": "${K}"}`,
    `{\\"session\\\\handle\\\\": \\"${K}\\"}`,
    `{\\"session\\\\handle\\\\\\": \\"${K}\\"}`,
    `{\\\\"session\\\\handle\\\\\\": \\\\"${K}\\\\"}`,
    `payload="{\\"oauth\\/handle\\\\\\":\\"${K}\\"}"`,
  ].map((text) => [text, text.replace(K, R)] as const),
];

/** Keys with escapes that name no secret: their values show. */
const SHOWN: readonly string[] = [
  '{"user\\\\name": "alice"}',
  '{"a":"b","c\\\\d":"e"}',
  '{"paths\\/home": "/srv/app"}',
  'say "x\\\\y": hi',
];

/** `pieces` streamed and flushed. */
function streamed(pieces: readonly string[]): string {
  const scrubber = createSecretStreamScrubber();
  let out = '';
  for (const piece of pieces) out += scrubber.push(piece).value;
  return out + scrubber.flush().value;
}

describe('stage 2: a quoted key is read whole, its escapes in it', () => {
  it.each(HIDDEN)('%s', (text, expected) => {
    const whole = scrubSecretValues(text);
    expect(whole.value).toBe(expected);
    expect(whole.value).not.toContain(K);
    expect(whole.redactedValues).toBe(1);
    expect(whole.redactedTails ?? 0).toBe(0);
    expect(scrubSecretValues(whole.value).value).toBe(whole.value);
  });

  it.each(MIXED_QUOTES)('legacy 938: %s', (text, expected) => {
    const whole = scrubSecretValues(text);
    expect(whole.value).toBe(expected);
    expect(whole.value).not.toContain(K);
    expect(scrubSecretValues(whole.value).value).toBe(whole.value);
  });

  it('known limit: an ASCII letter written `\\uXXXX` in a key is not decoded', () => {
    // No common encoder writes `pass\u0077ord` for `password`; read as the text is written, the
    // key names no secret and the value shows. Pinned so that a change to it shows.
    const text = `{"pass\\u0077ord": "${K}"}`;
    expect(scrubSecretValues(text)).toMatchObject({ value: text, redactedValues: 0 });
  });

  it('no quotes around a key whose last run names a secret leave its value showing', () => {
    // Every pair of quotes from none to three backslashes and a `'`, around keys only their last
    // run of name characters names (`handle`, which the field rule reads alone) and one the key
    // whole names, with each separator and value: none of the value shows, the whole text, the
    // stream cut in the middle and a character at a time alike. Before the review's fix, 810 such
    // rows of a wider sweep showed the value, every one a key closed by more backslashes than
    // opened it.
    const quotes = ['', '"', '\\"', '\\\\"', '\\\\\\"', "'"];
    const keys = ['session\\\\handle', 'oauth\\/handle', 'HKLM\\\\App\\\\handle', 'db\\\\password'];
    const shown: string[] = [];
    for (const prefix of ['{', 'API_KEY=']) {
      for (const open of quotes) {
        for (const close of quotes) {
          for (const key of keys) {
            for (const sep of [': ', ':', ' = ', '=', ' => ']) {
              for (const value of [`"${K}"`, `\\"${K}\\"`, K]) {
                const text = `${prefix}${open}${key}${close}${sep}${value} next`;
                const whole = scrubSecretValues(text).value;
                const mid = Math.floor(text.length / 2);
                const cut = streamed([text.slice(0, mid), text.slice(mid)]);
                if (whole.includes(K) || cut !== whole || streamed([...text]) !== whole) {
                  shown.push(text);
                }
              }
            }
          }
        }
      }
    }
    expect(shown).toEqual([]);
  }, 60_000);

  it.each(SHOWN)('names no secret: %s', (text) => {
    expect(scrubSecretValues(text)).toMatchObject({ value: text, redactedValues: 0 });
  });

  it.each([...HIDDEN, ...MIXED_QUOTES, ...SHOWN.map((text) => [text, text] as const)])(
    'streamed in two at every offset and a character at a time: %s',
    (text, expected) => {
      for (let at = 0; at <= text.length; at += 1) {
        const got = streamed([text.slice(0, at), text.slice(at)]);
        if (got !== expected) expect({ at, got }).toEqual({ at, got: expected });
      }
      expect(streamed([...text])).toBe(expected);
    },
  );
});
