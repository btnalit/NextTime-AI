import { describe, expect, it } from 'vitest';
import { createSecretStreamScrubber, scrubSecretValues } from './index.js';

/**
 * governance/redaction/field-rule-names.test (pure, no DB) — redaction boundary stage 2, first
 * item (`docs/redaction-boundary-design-2026-11-27.md` §7, I-R4): the tail check reads a name by
 * one rule, quoted or not — the field rule or the value rules, whichever reads it
 * (`namesASecretInText`). Before, a name the value rules did not read showed its value in full
 * unless it was quoted (`passphrase: <密钥>`, design §1.4 «词表缺的名字»). Each line here is
 * hidden as written, the whole text and the stream alike, at every cut, and read again unchanged.
 * FAKE values only.
 */
const K = 'FAKEabcdefghijklmnopqrstuvwxyz';
const R = '[redacted]';

/** [text, whole text scrubbed, values replaced]. */
const HIDDEN: readonly (readonly [string, string, number])[] = [
  [`passphrase: ${K}`, `passphrase: ${R}`, 1],
  [`  key_passphrase: "${K}"`, `  key_passphrase: "${R}"`, 1],
  [`export KEY_PASSPHRASE='${K}'`, `export KEY_PASSPHRASE='${R}'`, 1],
  [
    `curl -d password_confirmation=${K}&commit=Save https://x.invalid`,
    `curl -d password_confirmation=${R}&commit=Save https://x.invalid`,
    1,
  ],
  [`password2 = ${K}`, `password2 = ${R}`, 1],
  [`db_password_old: ${K}`, `db_password_old: ${R}`, 1],
  [`secret_key_base: ${K}`, `secret_key_base: ${R}`, 1],
  [`api_key_live=${K}`, `api_key_live=${R}`, 1],
  [`tokenValue: '${K}',`, `tokenValue: '${R}',`, 1],
  [`gpg --batch --passphrase ${K} -d x.gpg`, `gpg --batch --passphrase ${R} -d x.gpg`, 1],
  [`ssh-keygen --passphrase="${K}" -f k`, `ssh-keygen --passphrase="${R}" -f k`, 1],
  [`:passphrase => '${K}',`, `:passphrase => '${R}',`, 1],
];

/** A boolean or null under a name the field rule reads is no secret; the value rules still hide
 *  one under a name they read. [text, whole text scrubbed]. */
const SCALARS: readonly (readonly [string, string])[] = [
  ['passwordRequired: true', 'passwordRequired: true'],
  ['  passphrase: null', '  passphrase: null'],
  ['{"passwordRequired": true}', '{"passwordRequired": true}'],
  ['token: true', `token: ${R}`],
  ['password = false', `password = ${R}`],
];

/** `pieces` streamed and flushed. */
function streamed(pieces: readonly string[]): string {
  const scrubber = createSecretStreamScrubber();
  let out = '';
  for (const piece of pieces) out += scrubber.push(piece).value;
  return out + scrubber.flush().value;
}

describe('stage 2: a name only the field rule reads hides its value, quoted or not', () => {
  it.each(HIDDEN)('%s', (text, expected, redactedValues) => {
    const whole = scrubSecretValues(text);
    expect(whole.value).toBe(expected);
    expect(whole.value).not.toContain(K);
    expect(whole.redactedValues).toBe(redactedValues);
    expect(whole.redactedTails ?? 0).toBe(0);
    expect(scrubSecretValues(whole.value).value).toBe(whole.value);
  });

  it.each([...HIDDEN, ...SCALARS].map(([text, expected]) => [text, expected]))(
    'streamed in two at every offset and a character at a time: %s',
    (text, expected) => {
      for (let at = 0; at <= text.length; at += 1) {
        const got = streamed([text.slice(0, at), text.slice(at)]);
        if (got !== expected) expect({ at, got }).toEqual({ at, got: expected });
      }
      expect(streamed([...text])).toBe(expected);
    },
  );

  it.each(SCALARS)('a boolean or null: %s', (text, expected) => {
    expect(scrubSecretValues(text).value).toBe(expected);
  });
});
