import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { namesASecretField } from '../secret-field-name.js';
import {
  CUT_LOOKAHEAD_CHARS,
  FLOOR_EXCEPTIONS,
  HIGH_CONFIDENCE_SECRET_PATTERNS,
  MAX_ENCODED_JSON_DEPTH,
  MAX_SECRET_LITERALS,
  OMITTED,
  PLATFORM_API_KEY_PREFIX,
  PLATFORM_KEY_SHAPE_PATTERNS,
  REDACTED,
  SECRET_VALUE_PATTERNS,
  STORED_REWRITE_SECRET_PATTERNS,
  type Scrubbed,
  type SecretPattern,
  endsAQuotedValue,
  floorOf,
  floorReadSpans,
  placeIn,
  platformApiKeys,
  platformKeyShapes,
  redactSecretFieldsInJsonText,
  redactSecrets,
  repairSplitQuotedMasks,
  scrubOutsideSpans,
  scrubSecretLiterals,
  scrubSecretLiteralsIn,
  scrubSecretValues,
  scrubbedCut,
  secretFieldLiterals,
  withFloor,
  withTailCounts,
} from './index.js';
import * as released from './secret-values-v0.70.0.js';
import { tailChecked } from './tail-check.js';

/** A Handle-shaped compact JWT. Synthetic — `.gitleaks.toml` allows this signature segment, and
 *  every other fixture here spells out `abcdefghijklmnopqrstuvwxyz`, which it allows too. */
const HANDLE = 'eyJhbGciOiJFZERTQSJ9.eyJ3cyI6IndzMSIsIm9ibyI6InAxIn0.c2lnbmF0dXJlLWJ5dGVzLWhlcmU';
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
/** A platform API key's shape (`generateApiKey`: 43 base64url characters). Synthetic — spells out
 *  `abcdefghijklmnopqrstuvwxyz` too. */
const PLATFORM_KEY = 'FAKE0123456789abcdefghijklmnopqrstuvwxyzXYZ';
/** 32 bytes in standard base64 — 43 characters, the last one's low bits zero, then `=` — the
 *  shape of a WireGuard public key. Synthetic. */
const WIREGUARD_KEY = 'FAKE0123456789abcdefghijklmnopqrstuvwxyzXYQ=';

/** The rules of secret-values.ts read alone: a list of patterns a caller passes has no floor of
 *  v0.70.0's under it (legacy 939). What every case here pins is what they read; where v0.70.0 hid
 *  more, what is returned hides that too (`expectFloored`, and the floor's own cases below). */
const OWN_READING: readonly SecretPattern[] = [...SECRET_VALUE_PATTERNS];
const readOwn = (text: string): Scrubbed<string> =>
  scrubSecretValues(text, { patterns: OWN_READING });
const fakesIn = (text: string): number => text.split(FAKE).length - 1;

/** What the value rules read (with their floor) — what the cases from legacy 921 on pin. Since
 *  stage 1b of the redaction boundary design (`docs/redaction-boundary-design-2026-11-27.md`
 *  §4.3), `scrubSecretValues` returns that reading composed with the tail check, which the rules'
 *  cases do not pin; each read here checks the composition on the way: every stretch it shows is
 *  one the rules show, in order (I-R1), and the check reads it as it is (a fixed point). A call
 *  with options is `scrubSecretValues`'s own: no composition there. */
function readByRules(
  text: string,
  options?: Parameters<typeof scrubSecretValues>[1],
): Scrubbed<string> {
  if (options !== undefined) return scrubSecretValues(text, options);
  const rules = withFloor(text, SECRET_VALUE_PATTERNS, released.SECRET_VALUE_PATTERNS, 0);
  expectComposedOver(text, rules.value);
  return rules;
}

/** `scrubSecretValues(text)` shows only what `rules` shows, in its order, and the tail check
 *  leaves it as it is. */
function expectComposedOver(text: string, rules: string): void {
  const composed = scrubSecretValues(text).value;
  let from = 0;
  for (const part of composed.split(REDACTED)) {
    const at = rules.indexOf(part, from);
    expect(
      at,
      `${JSON.stringify(part)} of ${JSON.stringify(composed)} in ${JSON.stringify(rules)}`,
    ).not.toBe(-1);
    from = at + part.length;
  }
  expect(tailChecked(composed).value).toBe(composed);
}
/** What is returned shows `FAKE` no more often than the rules' own reading does, nor v0.70.0's. */
function expectFloored(text: string): void {
  const shown = fakesIn(scrubSecretValues(text).value);
  expect(shown).toBeLessThanOrEqual(fakesIn(readOwn(text).value));
  expect(shown).toBeLessThanOrEqual(fakesIn(released.scrubSecretValues(text).value));
}

describe('scrubSecretValues — the common ways a secret is written down', () => {
  it.each([
    ['a quoted .env line', `export API_TOKEN="${FAKE}"`, `export API_TOKEN="${REDACTED}"`],
    // The rest of its line too: a line's first pair whose value is bare reads to the end of the
    // line (the tail check, redaction boundary design §4.2).
    ['an unquoted env line', `PGPASSWORD=${FAKE} psql`, `PGPASSWORD=${REDACTED}`],
    ['a YAML env entry', `POSTGRES_PASSWORD: ${FAKE}`, `POSTGRES_PASSWORD: ${REDACTED}`],
    ['a YAML key', `  password: '${FAKE}'`, `  password: '${REDACTED}'`],
    ['an ini line', `aws_secret_access_key = ${FAKE}`, `aws_secret_access_key = ${REDACTED}`],
    ['a camelCase key', `clientSecret=${FAKE}`, `clientSecret=${REDACTED}`],
    ['an API key header', `X-Api-Key: ${FAKE}`, `X-Api-Key: ${REDACTED}`],
    ['a cookie header', `Cookie: nt_session=${FAKE}; theme=dark`, `Cookie: ${REDACTED}`],
    ['an Authorization header', `Authorization: Bearer ${HANDLE}`, `Authorization: ${REDACTED}`],
    ['a flag with a space', `psql --password ${FAKE} -h db`, `psql --password ${REDACTED} -h db`],
    ['a flag with =', `--api-key=${FAKE}`, `--api-key=${REDACTED}`],
    ['a Stripe key', `sk_live_${FAKE}`, REDACTED],
    [
      'a query string',
      `/cb?code=1&access_token=${FAKE}&x=1`,
      `/cb?code=1&access_token=${REDACTED}&x=1`,
    ],
    ['JSON text', `{"refreshToken": "${FAKE}", "n": 1}`, `{"refreshToken": "${REDACTED}", "n": 1}`],
    ['a Basic credential', 'Basic dXNlcjpwYXNzd29yZA==', `Basic ${REDACTED}`],
    ['a Handle after CJK text', `我的 Handle 是${HANDLE}。`, `我的 Handle 是${REDACTED}。`],
  ])('replaces %s', (_label, input, expected) => {
    expect(scrubSecretValues(input).value).toBe(expected);
  });

  describe('in JSON text and URL encoding (review #501 on #1571)', () => {
    const certain = (text: string) =>
      redactSecrets(text, { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS });
    const stored = (text: string) =>
      scrubSecretValues(text, { patterns: STORED_REWRITE_SECRET_PATTERNS });

    // A tool's result is JSON text: a secret alone on its line of output follows `\n`, and the
    // letter or digit ending an escape or a URL-encoded byte is not the end of another word.
    it.each([
      [
        'a Handle on its own line',
        JSON.stringify({ stdout: `line1\n${HANDLE}\n` }),
        JSON.stringify({ stdout: `line1\n${REDACTED}\n` }),
      ],
      ['a Handle after \\uXXXX', `"\\uff1a${HANDLE}"`, `"\\uff1a${REDACTED}"`],
      ['a Handle in a query string', `q=my%20${HANDLE}`, `q=my%20${REDACTED}`],
      [
        'a vendor key on its own line',
        JSON.stringify(`a\nsk_live_${FAKE}`),
        JSON.stringify(`a\n${REDACTED}`),
      ],
      [
        'a vendor key after \\t',
        JSON.stringify(`a\tghp_${FAKE}`),
        JSON.stringify(`a\t${REDACTED}`),
      ],
      ['a vendor key URL-encoded', `keys%2Fsk-proj-${FAKE}`, `keys%2F${REDACTED}`],
      // Where a platform key is found, a vendor's is (legacy 1016, slice 2a).
      ['a vendor key after `_` in a longer run', `call_ghp_${FAKE}`, `call_${REDACTED}`],
    ])('hides %s — in every set', (_label, text, expected) => {
      expect(scrubSecretValues(text)).toEqual({ value: expected, redactedValues: 1 });
      expect(certain(text)).toMatchObject({ value: expected, redactedValues: 1 });
      expect(stored(text)).toEqual({ value: expected, redactedValues: 1 });
    });

    it.each([
      ['a Handle after a backslash and a letter that is no JSON escape', `\\a${HANDLE}`],
      ['a vendor prefix ending another word', `ask_live_${FAKE}`],
      ['a vendor prefix ending another word after `_`', `my_task-${FAKE}`],
      ['a vendor prefix after % and one hex digit', `a%2sk_live_${FAKE}`],
    ])('leaves %s', (_label, text) => {
      expect(scrubSecretValues(text)).toEqual({ value: text, redactedValues: 0 });
      expect(certain(text)).toMatchObject({ value: text, redactedValues: 0 });
    });
  });

  // Found by the stream's split-everywhere property test: the stream redacted these, the whole
  // text did not — a pair whose name is not a secret's took the secret's pair as its value.
  it.each([
    ['after a prose label', `I don't know: token=${FAKE} ok`, `I don't know: token=${REDACTED} ok`],
    ['in a non-secret value', `note: password=${FAKE}`, `note: password=${REDACTED}`],
    ['in a JSON string', `{"note": "token=${FAKE}"}`, `{"note": "token=${REDACTED}"}`],
    [
      'in a URL value',
      `url: https://x/?token=${FAKE}&y=1`,
      `url: https://x/?token=${REDACTED}&y=1`,
    ],
    ['after a flag', `--user --password ${FAKE}`, `--user --password ${REDACTED}`],
    ['in an env value', `X=PGPASSWORD=${FAKE}`, `X=PGPASSWORD=${REDACTED}`],
    ['after a JSON string', `{"a": "token": "x y"}`, `{"a": "token": "${REDACTED}"}`],
  ])('replaces a secret pair %s', (_label, input, expected) => {
    expect(scrubSecretValues(input).value).toBe(expected);
  });

  it.each([
    'max_tokens=1024 and tokenCount: 3',
    'Basic configuration comes first; a Bearer instrument is a bond.',
    'HOME=/workspace\nPWD=/workspace\nKERNEL_URL=http://kernel:8080',
    'https://example.test/path?page=2&sort=name',
    'the depends_on edge: kernel → postgres',
    '{"tokensUsed": 1234, "name": "list_facts"}',
  ])('leaves ordinary text alone: %s', (text) => {
    expect(scrubSecretValues(text)).toEqual({ value: text, redactedValues: 0 });
  });

  // Legacy 420: every read shows free text scrubbed, and the console may send a scrubbed text back
  // (an Operation description's edit dialog prefills it) to a write that refuses a credential.
  it.each([
    `Authorization: Bearer ${HANDLE}`,
    `Authorization:   token ${FAKE}`,
    `Cookie: nt_session=${FAKE}`,
    `PGPASSWORD=${FAKE} psql`,
    `  password: '${FAKE}'`,
    `psql --password ${FAKE} -h db`,
    `see https://ops:${FAKE}@db.example/x`,
    `{"refreshToken": "${FAKE}"}`,
  ])('finds nothing to replace in its own output: %s', (text) => {
    const once = scrubSecretValues(text).value;
    expect(scrubSecretValues(once)).toEqual({ value: once, redactedValues: 0 });
  });

  // …but a header whose value only starts with the mark still hides the rest of its line.
  it.each([
    [`Cookie: [redacted]; sid=${FAKE}`, 'Cookie: [redacted]'],
    [`Authorization: [redacted] token ${FAKE}`, 'Authorization: [redacted]'],
    [`Authorization: [redacted] ${FAKE}\nnext line`, 'Authorization: [redacted]\nnext line'],
  ])('replaces what follows the mark on a header line: %s', (text, expected) => {
    expect(scrubSecretValues(text)).toEqual({ value: expected, redactedValues: 1 });
  });

  it('cannot see an encoded secret — the reason the fix is the Handle itself, not this', () => {
    const encoded = Buffer.from(HANDLE).toString('base64');
    expect(scrubSecretValues(encoded).value).toBe(encoded);
    expect(scrubSecretValues([...HANDLE].join(' ')).redactedValues).toBe(0);
  });
});

/** A vendor key's prefix where its rule starts (`sk-`, `ghp_`, …: `VENDOR_KEY` in
 *  secret-values.ts). */
const VENDOR_PREFIX =
  /(?<![A-Za-z0-9])(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA|AIza|hf_)/;

/**
 * A random value, drawn again while it spells out a vendor key's prefix where its rule starts
 * (`VENDOR_PREFIX`). A digest that does is taken by the vendor rule, by that prefix and not by its
 * shape — rarely, but often enough across 2,000 draws to fail a run now and then (review #501 on
 * #1571: about 2% of runs).
 */
function drawWithoutVendorPrefix(draw: () => string): string {
  for (;;) {
    const value = draw();
    if (!VENDOR_PREFIX.test(value)) return value;
  }
}

describe('a platform API key standing alone, minted before the prefix (legacy 168, 906 step 2)', () => {
  const certain = (text: string) =>
    redactSecrets(text, { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS });

  it.each([
    ['in a sentence', `my key is ${PLATFORM_KEY}, keep it`, `my key is ${REDACTED}, keep it`],
    ['alone', PLATFORM_KEY, REDACTED],
    ['in quotes', `"${PLATFORM_KEY}"`, `"${REDACTED}"`],
    ['after a colon in CJK text', `密钥：${PLATFORM_KEY}。`, `密钥：${REDACTED}。`],
    ['with - and _ only', `${PLATFORM_KEY.slice(0, 41)}-_`, REDACTED],
    ['in a JSON string', `{"k":"${PLATFORM_KEY}"}`, `{"k":"${REDACTED}"}`],
    ['in parentheses, before a comma', `(${PLATFORM_KEY}),`, `(${REDACTED}),`],
    // A tool's result is JSON text: a key on its own line of output follows `\n` (review #493 on
    // #1571), and Python's json.dumps writes `密钥：` as `\u5bc6\u94a5\uff1a`.
    [
      'on its own line of JSON text',
      JSON.stringify({ stdout: `line1\n${PLATFORM_KEY}\n` }),
      JSON.stringify({ stdout: `line1\n${REDACTED}\n` }),
    ],
    ['after a \\uXXXX escape', `"\\uff1a${PLATFORM_KEY}"`, `"\\uff1a${REDACTED}"`],
  ])(
    'is kept %s — no set hides it since legacy 906 step 2, and v0.70.0 did',
    (_label, text, expected) => {
      expect(scrubSecretValues(text)).toEqual({ value: text, redactedValues: 0 });
      expect(certain(text)).toMatchObject({ value: text, redactedValues: 0 });
      // The floor would hide it; the floor leaves the shape out by name (`FLOOR_EXCEPTIONS`).
      expect(released.scrubSecretValues(text)).toEqual({ value: expected, redactedValues: 1 });
      expect(platformKeyShapes(text)).toEqual([expect.any(String)]);
    },
  );

  it('a minted key always has the shape, bar about one in 7,500 that lacks a digit, - and _', () => {
    // generateApiKey's own recipe before the prefix: 32 random bytes, base64url.
    let missed = 0;
    for (let i = 0; i < 2_000; i += 1) {
      const key = randomBytes(32).toString('base64url');
      expect(key).toHaveLength(43);
      if (platformKeyShapes(`key ${key}`).length !== 1) missed += 1;
    }
    // Expected about 0.27 misses in 2,000; more than 5 has odds of about 4 in 10 million.
    expect(missed).toBeLessThanOrEqual(5);
  });

  it.each([
    ['one character short', PLATFORM_KEY.slice(0, 42)],
    ['one character long', `${PLATFORM_KEY}x`],
    ['inside a longer run', `a-${PLATFORM_KEY}`],
    ['all lower case (a word run, a hex digest)', 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopq'],
    ['letters only, no digit, - or _', 'AbcdefghijklmnopqrstuvwxyzAbcdefghijklmnopq'],
    ['a sha-256 hex digest', `sha256:${'0123456789abcdef'.repeat(4)}`],
    ['lower case and digits, no upper case', 'abcdefghijklmnopqrstuvwxyz0123456789abcdefg'],
    // 32 bytes in standard base64 are 43 characters and `=`: the next character is the padding.
    ['a WireGuard public key in a config line', `PublicKey = ${WIREGUARD_KEY}`],
    ['a SHA-256 digest header', `Digest: SHA-256=${WIREGUARD_KEY}`],
    ['a 32-byte value in standard base64, alone', WIREGUARD_KEY],
    ['between a + and a / in a longer base64 run', `QUJD+${PLATFORM_KEY}/REVG`],
    ['after a / in a base64 run', `QUJD/${PLATFORM_KEY}`],
    ['before a + in a base64 run', `${PLATFORM_KEY}+REVG`],
    // A URL-encoded byte may stand for `/` or `+`, which this shape is not taken after.
    ['after a URL-encoded /', `keys%2F${PLATFORM_KEY}`],
  ])('is not matched %s', (_label, text) => {
    expect(scrubSecretValues(text)).toEqual({ value: text, redactedValues: 0 });
    expect(certain(text)).toMatchObject({ value: text, redactedValues: 0 });
    expect(platformKeyShapes(text)).toEqual([]);
  });

  it('a 32-byte value in standard base64 (a WireGuard key, a SHA-256= digest) is never one', () => {
    for (let i = 0; i < 2_000; i += 1) {
      const value = randomBytes(32).toString('base64');
      expect(value).toHaveLength(44);
      for (const text of [
        value,
        `PublicKey = ${value}`,
        `Digest: SHA-256=${value}, sent`,
        JSON.stringify(`[Peer]\nPublicKey =\n${value}`),
      ]) {
        expect(scrubSecretValues(text).redactedValues).toBe(0);
        expect(certain(text).redactedValues).toBe(0);
      }
    }
  });

  it('any 32 bytes in base64url (a SHA-256 digest, a JWK public key) is neither hidden nor refused', () => {
    // The same shape as a key minted before the prefix: hidden until legacy 906 step 2 (the
    // over-redaction it was kept for while such keys were issued), and never refused.
    const jwk = `{"kty":"OKP","crv":"Ed25519","x":"${PLATFORM_KEY}"}`;
    expect(scrubSecretValues(jwk)).toEqual({ value: jwk, redactedValues: 0 });
    for (let i = 0; i < 2_000; i += 1) {
      const digest = drawWithoutVendorPrefix(() =>
        createHash('sha256').update(randomBytes(16)).digest('base64url'),
      );
      const x = drawWithoutVendorPrefix(() => randomBytes(32).toString('base64url'));
      for (const text of [
        digest,
        `eventId ${digest}`,
        `sha256-${digest}`,
        `{"kty":"OKP","crv":"Ed25519","x":"${x}"}`,
      ]) {
        expect(certain(text).redactedValues).toBe(0);
        expect(scrubSecretValues(text).redactedValues).toBe(0);
      }
    }
  });

  it('a rewrite of stored rows leaves the shape, as the full set does, and counts it (legacy 168 review)', () => {
    const stored = `digest ${PLATFORM_KEY}, then CAPABILITY_HANDLE=${HANDLE}`;
    for (const patterns of [SECRET_VALUE_PATTERNS, STORED_REWRITE_SECRET_PATTERNS]) {
      expect(scrubSecretValues(stored, { patterns })).toEqual({
        value: `digest ${PLATFORM_KEY}, then CAPABILITY_HANDLE=${REDACTED}`,
        redactedValues: 1,
      });
    }
    expect(
      scrubSecretValues(stored, { patterns: PLATFORM_KEY_SHAPE_PATTERNS }).redactedValues,
    ).toBe(1);
    // No set that hides holds the shape (legacy 906 step 2).
    for (const set of [
      SECRET_VALUE_PATTERNS,
      STORED_REWRITE_SECRET_PATTERNS,
      HIGH_CONFIDENCE_SECRET_PATTERNS,
    ]) {
      expect(PLATFORM_KEY_SHAPE_PATTERNS.filter((shape) => set.includes(shape))).toEqual([]);
    }
    // Every other pattern is kept, in order; the name rules read as they do, and one thing more
    // (legacy 937: a mask an earlier release left with more of its word).
    expect(STORED_REWRITE_SECRET_PATTERNS).toHaveLength(SECRET_VALUE_PATTERNS.length);
    const [named, ...others] = SECRET_VALUE_PATTERNS.filter(
      (p) => !STORED_REWRITE_SECRET_PATTERNS.includes(p),
    );
    expect(others).toEqual([]);
    expect(named !== undefined && 'together' in named).toBe(true);
    expect(
      STORED_REWRITE_SECRET_PATTERNS.filter((p) => !SECRET_VALUE_PATTERNS.includes(p)),
    ).toEqual([expect.objectContaining({ together: expect.any(Array) })]);
  });

  it('platformKeyShapes gives the values the shape-only scrub replaces, as written and in order', () => {
    const other = `${PLATFORM_KEY.slice(0, 40)}-_Q`;
    const text = `first ${PLATFORM_KEY}, then {"x":"${other}"}; not ${WIREGUARD_KEY} nor a-${PLATFORM_KEY}`;
    expect(platformKeyShapes(text)).toEqual([PLATFORM_KEY, other]);
    expect(scrubSecretValues(text, { patterns: PLATFORM_KEY_SHAPE_PATTERNS }).redactedValues).toBe(
      2,
    );
    expect(platformKeyShapes(`Bearer ${PLATFORM_KEY}`)).toEqual([PLATFORM_KEY]);
    expect(platformKeyShapes(WIREGUARD_KEY)).toEqual([]);
    // Minted keys, alone and in text: as many as the scrub counts, each the key itself.
    for (let i = 0; i < 500; i += 1) {
      const key = randomBytes(32).toString('base64url');
      const sample = `k=${key} ${randomBytes(32).toString('base64')} (${key})`;
      const found = platformKeyShapes(sample);
      expect(found).toHaveLength(
        scrubSecretValues(sample, { patterns: PLATFORM_KEY_SHAPE_PATTERNS }).redactedValues,
      );
      for (const shape of found) expect(shape).toBe(key);
    }
  });

  it('no stretch of a 4 KB standard base64 block is one — on one line or folded as PEM', () => {
    const pemOf = (block: string) =>
      [
        '-----BEGIN CERTIFICATE-----',
        ...(block.match(/.{1,64}/g) ?? []),
        '-----END CERTIFICATE-----',
      ].join('\n');
    for (let i = 0; i < 300; i += 1) {
      // Legacy 1027: a block where `AKIA` or `AIza` starts a word — after `+` or `/`, or at the
      // start of a PEM line — is drawn again. Those are a known over-mask (the test below), not a
      // finding of this one; about one run in 770 drew one. Read as PEM, every place a block's
      // stretch can start a word is a word start, a JSON `\n` escape's included.
      const pem = drawWithoutVendorPrefix(() => pemOf(randomBytes(3_072).toString('base64')));
      const block = pem.split('\n').slice(1, -1).join('');
      expect(block).toHaveLength(4_096);
      for (const text of [
        block,
        `data:application/octet-stream;base64,${block}`,
        pem,
        JSON.stringify({ stdout: pem }),
      ]) {
        expect(scrubSecretValues(text).value).toBe(text);
        expect(certain(text).value).toBe(text);
      }
    }
  });

  it('legacy 1027 (known over-mask): `AIza` or `AKIA` after a `+` or `/` inside base64 is hidden as a vendor key', () => {
    // `VENDOR_KEY` starts at `\b` and reads `AIza` on for 30 or more characters, `AKIA` for 16:
    // in standard base64 that starts after `+` or `/` and runs to the next one. Kept as it is: the
    // floor (v0.70.0's copy, `withFloor`) has the same rule, and a floor exception that would end
    // it can let a real key go unhidden in some places (coordinator 2026-12-18). It is fixed
    // together with retiring the v0.70.0 copy; this test then turns to `toBe(text)`.
    const run = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlq';
    for (const [prefix, left] of [
      ['AIza', ''], // all 40 characters after it, up to the `/`
      ['AKIA', 'Q'.repeat(24)], // the 16 after it
    ] as const) {
      const text = `${run}+${prefix}${'Q'.repeat(40)}/${run}`;
      const hidden = `${run}+${REDACTED}${left}/${run}`;
      expect(scrubSecretValues(text).value).toBe(hidden);
      expect(certain(text).value).toBe(hidden);
    }
  });
});

describe('a platform API key with its prefix (legacy 906)', () => {
  const certain = (text: string) =>
    redactSecrets(text, { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS });
  const stored = (text: string) =>
    scrubSecretValues(text, { patterns: STORED_REWRITE_SECRET_PATTERNS });
  const KEY = `ntk_${PLATFORM_KEY}`;

  it.each([
    ['alone', KEY, REDACTED],
    ['in a sentence', `my key is ${KEY}, keep it`, `my key is ${REDACTED}, keep it`],
    ['in a JSON string', `{"k":"${KEY}"}`, `{"k":"${REDACTED}"}`],
    ['after CJK text', `密钥：${KEY}。`, `密钥：${REDACTED}。`],
    ['after `_` in a longer run', `call_${KEY}`, `call_${REDACTED}`],
    ['after `/` in a URL path', `/keys/${KEY}/x`, `/keys/${REDACTED}/x`],
    ['after `-`', `x-${KEY}`, `x-${REDACTED}`],
    ['with more after it', `${KEY}tail`, `${REDACTED}tail`],
    ['all lower case after the prefix', `ntk_${'a'.repeat(43)}`, REDACTED],
    // A letter or a digit that ends a JSON escape or a URL-encoded byte stands for what precedes
    // the key (review #493 on #1571): a tool's result is JSON text, a key on its own line of
    // output follows `\n`, and Python's json.dumps writes `密钥：` as `\u5bc6\u94a5\uff1a`.
    [
      'on its own line of JSON text',
      JSON.stringify({ stdout: `line1\n${KEY}\n` }),
      JSON.stringify({ stdout: `line1\n${REDACTED}\n` }),
    ],
    ['after \\t in JSON text', JSON.stringify(`a\t${KEY}`), JSON.stringify(`a\t${REDACTED}`)],
    ['after \\r in JSON text', JSON.stringify(`a\r${KEY}`), JSON.stringify(`a\r${REDACTED}`)],
    ['after \\b in JSON text', JSON.stringify(`a\b${KEY}`), JSON.stringify(`a\b${REDACTED}`)],
    ['after \\f in JSON text', JSON.stringify(`a\f${KEY}`), JSON.stringify(`a\f${REDACTED}`)],
    [
      'after \\uXXXX escapes',
      `"\\u5bc6\\u94a5\\uff1a${KEY}"`,
      `"\\u5bc6\\u94a5\\uff1a${REDACTED}"`,
    ],
    ['after a URL-encoded space', `q=my%20${KEY}`, `q=my%20${REDACTED}`],
    ['after a URL-encoded /', `keys%2F${KEY}`, `keys%2F${REDACTED}`],
  ])(
    'is hidden %s — by the full set, refused by the high-confidence set, rewritten in stored rows',
    (_label, text, expected) => {
      expect(scrubSecretValues(text)).toEqual({ value: expected, redactedValues: 1 });
      expect(certain(text)).toMatchObject({ value: expected, redactedValues: 1 });
      expect(stored(text)).toEqual({ value: expected, redactedValues: 1 });
    },
  );

  it.each([
    ['one character short', `ntk_${PLATFORM_KEY.slice(0, 42)}`],
    ['after a letter, the end of another word', `agentk_${PLATFORM_KEY}`],
    ['after a digit', `2ntk_${PLATFORM_KEY}`],
    ['in upper case', `NTK_${PLATFORM_KEY}`],
    ['after a backslash and a letter that is no JSON escape', `\\antk_${PLATFORM_KEY}`],
    ['after a \\u escape one hex digit short', `x\\u4e2ntk_${PLATFORM_KEY}`],
    ['after % and one hex digit', `a%2ntk_${PLATFORM_KEY}`],
  ])('is not matched %s', (_label, text) => {
    expect(scrubSecretValues(text)).toEqual({ value: text, redactedValues: 0 });
    expect(certain(text)).toMatchObject({ value: text, redactedValues: 0 });
  });

  it('a minted key always has it, never the bare shape, and is the key platformApiKeys gives', () => {
    // generateApiKey's own recipe (application/gateway/auth.ts).
    for (let i = 0; i < 2_000; i += 1) {
      const key = `${PLATFORM_API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
      expect(key).toHaveLength(47);
      for (const scrub of [scrubSecretValues, certain, stored]) {
        expect(scrub(`key ${key}.`)).toMatchObject({
          value: `key ${REDACTED}.`,
          redactedValues: 1,
        });
      }
      expect(platformKeyShapes(key)).toEqual([]);
      expect(platformApiKeys(`k=${key} (${key})`)).toEqual([key, key]);
    }
  });

  it('is hidden whole when its body spells a vendor key (`-sk-` and 16 more; review #501 on #1571)', () => {
    // 43 characters, upper and lower case and digits: the vendor rule alone would take `sk-…XY`.
    const body = 'FAKE-sk-abcdefghijklmnopqrstuvwxyz0123456XY';
    expect(body).toHaveLength(43);
    for (const scrub of [scrubSecretValues, certain, stored]) {
      expect(scrub(`key ntk_${body}.`)).toMatchObject({
        value: `key ${REDACTED}.`,
        redactedValues: 1,
      });
    }
    // The shape minted before the prefix: no rule reads it since legacy 906 step 2, and the
    // vendor rule takes the `sk-…` it spells.
    expect(scrubSecretValues(`key ${body}.`)).toEqual({
      value: `key FAKE-${REDACTED}.`,
      redactedValues: 1,
    });
  });

  it('platformApiKeys gives prefixed keys and pre-prefix shapes as written, in order', () => {
    const text = `old ${PLATFORM_KEY}, new ${KEY}; call_${KEY} not ${WIREGUARD_KEY} nor agentk_${PLATFORM_KEY}`;
    expect(platformApiKeys(text)).toEqual([PLATFORM_KEY, KEY, KEY]);
    expect(platformKeyShapes(text)).toEqual([PLATFORM_KEY]);
    expect(platformApiKeys('nothing here')).toEqual([]);
    const json = JSON.stringify({ stdout: `${PLATFORM_KEY}\n${KEY}\n` });
    expect(platformApiKeys(json)).toEqual([PLATFORM_KEY, KEY]);
    expect(platformKeyShapes(json)).toEqual([PLATFORM_KEY]);
  });
});

describe('scrubSecretValues — linear time on adversarial input', () => {
  /** 200 KB of `unit` repeated. Each shape below took the previous patterns seconds (the review's
   *  probes: `a.` 26 s at 200 KB); a linear pattern does any of them in a few milliseconds. */
  const SIZE = 200_000;
  const repeat = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);

  it.each([
    'a.',
    'ab-',
    '-eyJ',
    'eyJaaaaaaa.',
    'X_TOKEN',
    'A="',
    'A=a ',
    '"a":"',
    '"token',
    'password=',
    'password: "x" ',
    '--password ',
    'a: ',
    '--a ',
    '"a": ',
    'note: password=',
    'a://b:',
    'sk-',
    'Basic ',
    'Bearer aaaaaaa ',
    'authorization ',
    '-----BEGIN RSA PRIVATE KEY-----',
    'Ab1',
    `${'Ab1'.repeat(14)}A `,
    'ntk_',
    '_ntk_a',
    `ntk_${'a'.repeat(42)} `,
    '\\n',
    '\\nntk_',
    '\\u00e9ntk_',
    '%2Fntk_',
    `\\n${'Ab1'.repeat(15)}`,
    '\\neyJ',
    '%20eyJaaaaaa.',
    '\\nsk-',
    '%2Fsk_live_',
    'A=\\"',
    'A=\\"a',
    'A=\\"a\\"',
    'password: \\"x\\" ',
    '--password \\"',
    'password=\\"a b ',
    'A=\\\\\\"',
    'A=\\\\\\"a\\"',
    'A=\\\\',
    'A=\\\\\\\\\\\\\\"a ',
    'password: \\\\\\"x\\\\\\" ',
    '\\"password\\":',
    '\\"password\\": \\"',
    '{\\"password\\":\\"\\\\',
    '{\\"password\\":\\"a\\\\\\"',
    '\\"a\\": \\"',
    'A="a ',
    "password: 'a ",
    '{"session cookie": "a ',
    '{\\"session cookie\\": \\"a ',
    'A=a\\\\\\',
    'A=\\\\"a ',
    'password: \\\\\\"a\\',
    'password: "\\"',
    'A="a\\',
    '"password":"a\\\\',
    'password: "a\\" ',
    'password="a\\" token=" ',
    'API_TOKEN="\\" "k" : "',
    'password="\\" a, --b ',
    // The next pair's '…' value looked into for a quote (legacy 926), and an escaped key's `=`.
    'password="a token=\'"',
    'token: "a\\" --token \'"',
    'password=\\"a --token \'"',
    'A=\\"a API_TOKEN=\'"b\\"',
    'password="a\\" token=\'b',
    'token=\'" ',
    '\\"password\\" = \\"',
    // Pairs read together that cross, a bare value that stops before the next pair, and a secret
    // key after `\"` (legacy 928, 929).
    '"api_key": "\'.API_TOKEN="',
    '--token "a API_TOKEN="',
    '--token "a API_TOKEN="b --token "',
    "password='a API_TOKEN='",
    'token=x,api_key="',
    'token=A_TOKEN="',
    '--token x,--password "',
    'token: \\"password":',
    'token: \\"password" = ',
    // A next pair's name against a bare value, and a pattern that reads on from where a match
    // ended before one crossed it (review #493 on #1586).
    '--password=a--api-key="',
    'token=;a',
    "--token TOKEN='token':",
    "TOKEN='t':",
    // A quoted value read on to the end of its word, short of a key's quote, a name, or another
    // quote (legacy 937).
    'TOKEN=""a',
    "token='x'x",
    'token="x"x,"a": ',
    'token="x"xtoken=',
    'token=""a"b',
  ])('%j × 200 KB within 1 s', (unit) => {
    const text = repeat(unit);
    scrubSecretValues(text.slice(0, 1_000));
    const started = performance.now();
    scrubSecretValues(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  // One long run, not a short unit repeated: a closing run read back from each place in a line
  // of backslashes, as long as the run that opened it (review #501 on #1577: 1.9 s at 200 KB).
  const run = (length: number) => '\\'.repeat(length);
  it.each([
    ['a run, a quote and a run twice as long', `password: ${run(66_667)}"${run(133_334)}`],
    ['an env line', `API_TOKEN=${run(66_667)}"${run(133_334)}`],
    ['a --password flag', `--password ${run(66_667)}"${run(133_334)}`],
    ['a closing run one short', `password: ${run(50_001)}"${run(50_000)}"${'x'.repeat(100_000)}`],
    ['JSON text in a string', `{\\"password\\":\\"${run(199_970)}`],
    // A next pair's '…' value read to the line's end for its closing quote, once (legacy 926).
    ["a next pair's value never closed", `password="a\\" token='"${'x'.repeat(199_970)}`],
    ['many next pairs, one value', `password="a${` token='"${'x'.repeat(30)}`.repeat(5_000)}`],
    // Pairs inside the value of the pair they cross, each read on from where it ends (legacy 928).
    ['pairs inside a value they cross', `password="a${' API_TOKEN="x'.repeat(16_000)}"`],
    [
      '--flags inside a value they cross',
      `--token "a${' API_TOKEN="x --password "y'.repeat(7_000)}"`,
    ],
    // The blanks before the end of a value not closed, read once (review #501 on #1583).
    ['blanks in a value not closed', `token: \\"a${' \t'.repeat(99_000)}x`],
    // Matches left out inside one that crossed, each read on from where it ended before.
    ["'…' values that cross a --flag's", `--token ${"TOKEN='t':".repeat(20_000)}`],
    // The rest of a word, read once to its end, or to a key's quote far on (legacy 937).
    ['the rest of a word', `TOKEN=""${'x'.repeat(199_990)}`],
    ["the rest of a word up to a key's quote", `TOKEN=""${'x'.repeat(199_980)}": `],
  ])('%s × 200 KB within 1 s', (_name, text) => {
    scrubSecretValues(text.slice(0, 1_000));
    const started = performance.now();
    scrubSecretValues(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('a quoted value written inside a string: \\"…\\" (legacy 918)', () => {
  it.each([
    ['a shell command', `sh -c "export API_TOKEN=\\"${FAKE}\\" && run"`],
    ['a compose command', `command: "PGPASSWORD=\\"${FAKE} x\\" psql"`],
    ['source code', `const s = "password: \\"${FAKE} x\\"";`],
    ['a --password flag', `run --password \\"${FAKE} x\\" now`],
    ['a --api-key= flag', `run --api-key=\\"${FAKE}\\" now`],
    ['a Makefile line', `\tAPI_KEY=\\"${FAKE}\\" ./build`],
    ['a header', `-H "X-Api-Key: \\"${FAKE}\\""`],
  ])('hides the value whole, its quotes kept: %s', (_label, text) => {
    const once = scrubSecretValues(text);
    expect(once.redactedValues).toBe(1);
    expect(once.value).not.toContain(FAKE);
    expect(once.value).toBe(text.replace(/\\"[^"]*\\"/, `\\"${REDACTED}\\"`));
    expect(scrubSecretValues(once.value)).toEqual({ value: once.value, redactedValues: 0 });
  });

  it('takes the value to the next \\" on its line, as "…" to the next "', () => {
    expect(scrubSecretValues(`API_TOKEN=\\"${FAKE}\\" and \\"note\\"`).value).toBe(
      `API_TOKEN=\\"${REDACTED}\\" and \\"note\\"`,
    );
    expect(scrubSecretValues('note=\\"a b\\" API_TOKEN=\\"\\"')).toEqual({
      value: `note=\\"a b\\" API_TOKEN=\\"${REDACTED}\\"`,
      redactedValues: 1,
    });
  });

  it('stops at its line and at the first quote not escaped (review #493, #501 on #1575)', () => {
    // No closing \" on its line: read as before, the next line kept.
    expect(readByRules('API_TOKEN=\\"a b\nrun \\"x\\"').value).toContain('\nrun \\"x\\"');
    expect(readByRules('export API_TOKEN=\\"a" b && echo \\"done\\"').value).toContain(
      ' b && echo \\"done\\"',
    );
    // The tail check reads no quote in a `\"…\"` value: the rest of that line hidden, the next
    // line kept.
    expect(scrubSecretValues('export API_TOKEN=\\"a" b && echo \\"done\\"').value).toBe(
      `export API_TOKEN=${REDACTED}`,
    );
    expect(scrubSecretValues('API_TOKEN=\\"a b\nrun \\"x\\"').value).toBe(
      `API_TOKEN=${REDACTED}\nrun \\"x\\"`,
    );
  });

  it('leaves a name that is not a secret, and a value already hidden, as it is', () => {
    for (const text of [
      'note=\\"a b\\" max_tokens: \\"1024\\"',
      `API_TOKEN=\\"${REDACTED}\\" --password \\"${REDACTED}\\"`,
    ]) {
      expect(scrubSecretValues(text)).toEqual({ value: text, redactedValues: 0 });
    }
  });
});

describe('a value written inside a string twice over, and JSON text inside a string (review #501 on #1575)', () => {
  it.each([
    [
      'a JSON string printed in a log',
      `"cmd": "export API_TOKEN=\\\\\\"${FAKE}\\\\\\""`,
      `"cmd": "export API_TOKEN=\\\\\\"${REDACTED}\\\\\\""`,
    ],
    [
      'spaces in it',
      `"cmd": "run --password \\\\\\"${FAKE} x\\\\\\" now"`,
      `"cmd": "run --password \\\\\\"${REDACTED}\\\\\\" now"`,
    ],
    [
      'a YAML key',
      `"line": "password: \\\\\\"${FAKE}\\\\\\""`,
      `"line": "password: \\\\\\"${REDACTED}\\\\\\""`,
    ],
    [
      'three times over',
      `API_TOKEN=\\\\\\\\\\\\\\"${FAKE}\\\\\\\\\\\\\\" b`,
      `API_TOKEN=\\\\\\\\\\\\\\"${REDACTED}\\\\\\\\\\\\\\" b`,
    ],
    [
      'a JSON body in a log',
      `payload={\\"password\\":\\"${FAKE}\\",\\"x\\":\\"y\\"}`,
      `payload={\\"password\\":\\"${REDACTED}\\",\\"x\\":\\"y\\"}`,
    ],
    [
      'a key in words, escapes of the inner text in the value',
      `{\\"client secret\\" : \\"a b\\\\\\"c\\\\\\\\ d\\\\n${FAKE}\\"}`,
      `{\\"client secret\\" : \\"${REDACTED}\\"}`,
    ],
    [
      'after a quoted value of another key',
      `{\\"note\\":\\"say \\\\\\"hi\\\\\\"\\",\\"token\\":\\"${FAKE}\\"}`,
      `{\\"note\\":\\"say \\\\\\"hi\\\\\\"\\",\\"token\\":\\"${REDACTED}\\"}`,
    ],
  ])('hides the value whole, its quotes kept: %s', (_label, text, hidden) => {
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 1 });
    expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });

  it('takes a value to the next quote, which the run it opened with closes', () => {
    expect(scrubSecretValues(`API_TOKEN=\\\\\\"a b\\\\\\" c \\\\\\"d\\\\\\"`).value).toBe(
      `API_TOKEN=\\\\\\"${REDACTED}\\\\\\" c \\\\\\"d\\\\\\"`,
    );
    expect(scrubSecretValues(`{\\"password\\":\\"a\\",\\"b\\":\\"c\\"}`).value).toBe(
      `{\\"password\\":\\"${REDACTED}\\",\\"b\\":\\"c\\"}`,
    );
  });

  it('leaves a key that is not a secret, a value already hidden, and a key with no value', () => {
    for (const text of [
      `{\\"user\\":\\"bob\\",\\"max_tokens\\":\\"1024\\"}`,
      `{\\"password\\":\\"${REDACTED}\\"} API_TOKEN=\\\\\\"${REDACTED}\\\\\\"`,
      `\\"password\\" and \\"x\\"`,
    ]) {
      expect(scrubSecretValues(text)).toEqual({ value: text, redactedValues: 0 });
    }
  });
});

describe('a quoted value whose closing quote is not on its line (legacy 921)', () => {
  it.each([
    [
      'tool output cut short',
      `export API_TOKEN=\\"${FAKE} and the rest`,
      `export API_TOKEN=\\"${REDACTED}`,
    ],
    [
      'written inside a string',
      `sh -c "export API_TOKEN=\\\"${FAKE} x`,
      `sh -c "export API_TOKEN=\\\"${REDACTED}`,
    ],
    ['twice over', `API_TOKEN=\\\\\\"${FAKE} x`, `API_TOKEN=\\\\\\"${REDACTED}`],
    ['a --password flag', `run --password \\"${FAKE}`, `run --password \\"${REDACTED}`],
    [
      'closed after a carriage return',
      `API_TOKEN=\\"${FAKE}\r\\" b`,
      `API_TOKEN=\\"${REDACTED}\r\\" b`,
    ],
    [
      'going on to the next line',
      `password=\\"${FAKE} a\n b\\" c`,
      `password=\\"${REDACTED}\n b\\" c`,
    ],
    [
      'inside a JSON string, to its quote',
      `{"cmd":"PASSWORD=\\"${FAKE}","x":1}`,
      `{"cmd":"PASSWORD=\\"${REDACTED}","x":1}`,
    ],
    [
      'JSON text cut short',
      `{"user":"bob","password": "${FAKE} a`,
      `{"user":"bob","password": "${REDACTED}`,
    ],
    [
      'a JSON key in words, a backslash last',
      `{"session cookie": "${FAKE} a\\`,
      `{"session cookie": "${REDACTED}\\`,
    ],
    [
      'JSON text inside a string, cut short',
      `payload={\\"session cookie\\":\\"${FAKE} a`,
      `payload={\\"session cookie\\":\\"${REDACTED}`,
    ],
    [
      'JSON text inside a string, to an unescaped quote',
      `log "{\\"client secret\\":\\"${FAKE}" x`,
      `log "{\\"client secret\\":\\"${REDACTED}" x`,
    ],
  ])(
    'hides it to the end of its line, with no closing quote written: %s',
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 1 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a name',
      `API_TOKEN=\\"abc password="${FAKE}"`,
      `API_TOKEN=\\"${REDACTED} password="${REDACTED}"`,
    ],
    [
      'a --flag',
      `run --password \\"abc --token "${FAKE}"`,
      `run --password \\"${REDACTED} --token "${REDACTED}"`,
    ],
    [
      'a --flag after a dot',
      `my.token=\\".--password="${FAKE}"`,
      `my.token=\\"${REDACTED}--password="${REDACTED}"`,
    ],
    [
      'an env name',
      `PASSWORD=\\"abc API_TOKEN="${FAKE}"`,
      `PASSWORD=\\"${REDACTED} API_TOKEN="${REDACTED}"`,
    ],
    [
      'a quoted key',
      `token=\\"abc 'password': "${FAKE}"`,
      `token=\\"${REDACTED} 'password': "${REDACTED}"`,
    ],
    [
      'a tab and spaces',
      `token=\\"abc \t password = "${FAKE}"`,
      `token=\\"${REDACTED} \t password = "${REDACTED}"`,
    ],
  ])(
    'ends before the next pair, whose value it read on to and kept (after legacy 921): %s',
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it('reads on past what no value rule takes for a name, to its first quote, as it did', () => {
    expect(readByRules(`token=\\"a _k: "b ${FAKE}`).value).toBe(`token=\\"${REDACTED}"b ${FAKE}`);
    expect(readByRules(`token=\\"a note: c ${FAKE}`).value).toBe(`token=\\"${REDACTED}`);
  });

  it('still writes the closing quote of a value closed on its line', () => {
    expect(readByRules(`password="${FAKE}" b="c`).value).toBe(`password="${REDACTED}" b="c`);
    expect(readByRules(`{"session cookie": "${FAKE}", "a": ""}`).value).toBe(
      `{"session cookie": "${REDACTED}", "a": ""}`,
    );
    expect(readByRules('{"session cookie": "", "password": ""}').value).toBe(
      `{"session cookie": "${REDACTED}", "password": "${REDACTED}"}`,
    );
  });

  it('never takes into a bare value the \\ of a \\" that ends it, but a pair of its own', () => {
    for (const [text, hidden] of [
      [`-e \\"API_TOKEN=${FAKE}\\" -e`, `-e \\"API_TOKEN=${REDACTED}\\" -e`],
      [`-e \\"API_TOKEN=${FAKE}\\\\\\" -e`, `-e \\"API_TOKEN=${REDACTED}\\" -e`],
      [`{"cmd":"PASSWORD=${FAKE}\\\\","x":1}`, `{"cmd":"PASSWORD=${REDACTED}","x":1}`],
      [`password=${FAKE}\\\\\\x`, `password=${REDACTED}`],
      [`export API_TOKEN=${FAKE}\\x${FAKE}`, `export API_TOKEN=${REDACTED}`],
      [`{"cmd":"run --password ${FAKE}\\\\","x":1}`, `{"cmd":"run --password ${REDACTED}","x":1}`],
      [`sh -c \\"run --password ${FAKE}\\" x`, `sh -c \\"run --password ${REDACTED}\\" x`],
    ] as const) {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 1 });
    }
  });

  it('leaves a quote with nothing after it on its line', () => {
    for (const text of [
      'password="',
      "API_TOKEN='\nb",
      'API_TOKEN=\\"\r\n',
      '{"client secret": "',
      '{\\"client secret\\": \\"\nb',
    ]) {
      expect(readByRules(text)).toEqual({ value: text, redactedValues: 0 });
    }
  });

  // A `"` or `'` with no close on its line is no value: here it closes a prompt or a label that
  // ends with a name and its separator (review #501 on #1577), and the stored rewrite would cut
  // the rows for good.
  it('leaves a name quoted in code or a prompt, the quote after it one that closes', () => {
    for (const text of [
      'pw = input("Password:")',
      'read -sp "Password:" PW',
      'console.log("Password:", value);',
      '  "loginPrompt": "Enter password: ",',
      '{"label":"Password:"}',
      'The field labeled "API token:" is required.',
      "prompt('New secret: ');",
      '<input placeholder="Password:">',
      'msg="Password:" retry=3',
      'echo "API_TOKEN=" >> .env',
      "VALUES ('api_key=');",
    ]) {
      expect(readByRules(text)).toEqual({ value: text, redactedValues: 0 });
    }
  });

  it('ends a value opened with backslashes where its string does, that \\ of a \\" kept', () => {
    for (const [text, hidden] of [
      [
        `{"cmd":"{\\"env\\":\\"password: \\\\\\"${FAKE}\\"}"}`,
        `{"cmd":"{\\"env\\":\\"password: \\\\\\"${REDACTED}\\"}"}`,
      ],
      [`password: \\\\\\"${FAKE}\\" b\\\\\\" c`, `password: \\\\\\"${REDACTED}\\" b\\\\\\" c`],
      [`password: \\\\\\"${FAKE}\\\\" b`, `password: \\\\\\"${REDACTED}" b`],
      [
        `password: ${'\\'.repeat(9)}"${FAKE}${'\\'.repeat(9)}" b`,
        `password: ${'\\'.repeat(9)}"${REDACTED}\\" b`,
      ],
    ] as const) {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 1 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    }
  });
});

describe('a quoted value with escaped quotes inside it (review #501 on #1577)', () => {
  it.each([
    ['JSON text', `{"password": "a \\"b ${FAKE}"}`, `{"password": "${REDACTED}"}`],
    [
      'a JSON key the name rule reads, more pairs after it',
      `{"api_key":"x\\"${FAKE}","user":"bob"}`,
      `{"api_key":"${REDACTED}","user":"bob"}`,
    ],
    ['a YAML key', `password: "a \\"b ${FAKE}"`, `password: "${REDACTED}"`],
    [
      'a shell string',
      `export PASSWORD="a\\"${FAKE}" && run`,
      `export PASSWORD="${REDACTED}" && run`,
    ],
    [
      'a --password flag',
      `run --password "a \\"b ${FAKE}" now`,
      `run --password "${REDACTED}" now`,
    ],
    [
      'escaped backslashes and a quote escaped once more',
      `{"user":"bob","password":"a\\\\\\"b ${FAKE}\\\\","x":1}`,
      `{"user":"bob","password":"${REDACTED}","x":1}`,
    ],
    [
      'a line break escaped before it (#493 on #1579)',
      `{"password": "a\\nb \\"c ${FAKE}"}`,
      `{"password": "${REDACTED}"}`,
    ],
  ])('hides it to the quote no backslash escapes: %s', (_label, text, hidden) => {
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 1 });
    expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });

  it('ends at an escaped backslash before its quote, and leaves what follows', () => {
    expect(readByRules(`{"password": "a \\\\", "x": "${FAKE}"}`).value).toBe(
      `{"password": "${REDACTED}", "x": "${FAKE}"}`,
    );
  });

  // And reads on past that quote the rest of the word written right against it, as after any
  // value's closing quote (legacy 948: v0.70.0 and main kept the `b`).
  it('closes at the first quote, as before, when no quote no backslash escapes is on its line', () => {
    expect(readByRules('password="C:\\dir\\" x').value).toBe(`password="${REDACTED}" x`);
    expect(readByRules('password="a\\"b\nc" d').value).toBe(
      `password="${REDACTED}"${REDACTED}\nc" d`,
    );
  });

  it.each([' ', '\t', '\n', ',', ';', '}', ')', ']', '&', '.', "'", '|', '<', '>', ''])(
    'is closed by a quote what ends a value follows: %j',
    (after) => {
      expect(readByRules(`password="a\\"b ${FAKE}"${after}`).value).toBe(
        `password="${REDACTED}"${after}`,
      );
    },
  );

  // Closed by a quote that more of its word is written right against, it is read with that word:
  // read to the first quote, as it was, it ended at the `\"`, and the rest of it was kept, the word
  // too (legacy 948).
  it('is closed by a quote more of its word is written right against, and hides that word', () => {
    expect(readByRules('password="a\\"b"c').value).toBe(`password="${REDACTED}"${REDACTED}`);
  });

  it('is not closed by the quote of a JSON key, its colon after it (#501 on #1579)', () => {
    expect(readByRules(`API_TOKEN="a \\"b \\"password":${FAKE}`).value).not.toContain(FAKE);
  });

  it.each([
    [
      'a name',
      `password="C:\\dir\\" token="${FAKE}"`,
      `password="${REDACTED}" token="${REDACTED}"`,
    ],
    [
      'a --password flag',
      `--password "C:\\dir\\" --token "${FAKE}"`,
      `--password "${REDACTED}" --token "${REDACTED}"`,
    ],
    [
      'an env line',
      `PASSWORD="C:\\dir\\" API_TOKEN="${FAKE}" x`,
      `PASSWORD="${REDACTED}" API_TOKEN="${REDACTED}" x`,
    ],
  ])(
    'hides the next pair after a value that ends with a backslash before its quote (#493 on #1579): %s',
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
    },
  );

  it.each([
    `password="C:\\dir\\" token="${FAKE}"`,
    `run --password "C:\\k\\" --token "${FAKE}"`,
    `$env:GOOGLE_APPLICATION_CREDENTIALS="C:\\keys\\"; $env:API_TOKEN="${FAKE}"`,
    `export DB_PASSWORD="ab\\" API_TOKEN="${FAKE}"`,
    `password: "a\\" token: "${FAKE}"`,
    `<x password="C:\\d\\" token="${FAKE}">`,
    `user=bob password="p\\" api_key="${FAKE}" ok`,
    `API_TOKEN="a \\"b \\"password":${FAKE}`,
    // Not closed by a quote a backslash follows: the next value opens with one (`\n`, `\\host`).
    `password="C:\\dir\\" token="\\n${FAKE}"`,
  ])(
    'hides the next value, as main does, after one read on to its quote (#501 on #1579): %s',
    (text) => {
      expect(readByRules(text).value).not.toContain(FAKE);
    },
  );

  it.each([
    ['a name', `password="C:\\dir\\" token=" ${FAKE}"`],
    ['a --password flag', `--password "C:\\dir\\" --token " ${FAKE}"`],
    ['an env line', `PASSWORD="C:\\dir\\" API_TOKEN=" ${FAKE}" x`],
    ['a JSON key', `{"password": "C:\\dir\\", "api_key": " ${FAKE}"}`],
    ['a & first', `password="C:\\dir\\"&token=" ${FAKE}"`],
    ['a ; first', `password="C:\\dir\\";token=" ${FAKE}"`],
    ['a single-quoted key', `{'password': "C:\\dir\\", 'token': " ${FAKE}"}`],
    ['PowerShell', `$env:PASSWORD="C:\\k\\"; $env:API_TOKEN=" ${FAKE}"`],
    ['a YAML key, a comma first', `password: "a\\" token: ",${FAKE}"`],
    ['an attribute, a > first', `<x password="C:\\d\\" token=">${FAKE}">`],
    ['a single-quoted value, a quote first', `password="C:\\dir\\" token='" ${FAKE}'`],
    ['an escaped quote that opens the value', `"token": "\\"a && password: " ${FAKE}"`],
    ['a pair with a bare value between', `api_key = "a\\" API_TOKEN = b client_secret: " ${FAKE}"`],
    ['spaces around the separator', `password = "C:\\dir\\" token = " ${FAKE}"`],
    ['a quoted key after a dot (#493 on #1581)', `password="a\\".'token' = " ${FAKE}"`],
    ['a name right after a quote', `password="a\\"API_TOKEN = " ${FAKE}"`],
    ['a flag right after a dot', `password="a\\".--token " ${FAKE}"`],
    ['a flag right after an apostrophe', `password="a\\" x'--token " ${FAKE}"`],
    ['a --flag= (#501 on #1581)', `run --password="C:\\k\\" --token=" ${FAKE}"`],
    ['a name with a dot in it', `password="C:\\dir\\" my.token=" ${FAKE}"`],
    ['an env name right after a dot', `PASSWORD="C:\\dir\\".API_TOKEN=" ${FAKE}"`],
    ['an env name longer than a name', `PASSWORD="C:\\dir\\" ${'A'.repeat(100)}_TOKEN=" ${FAKE}"`],
    ['two spaces before the colon', `API_TOKEN="a \\"b \\"api_key"  : "${FAKE}"`],
    ['a key and `=` (#501 on 05f9be71)', `API_TOKEN="a \\"b \\"api_key" = " ${FAKE}"`],
    ['a key, a tab and `=`', `API_TOKEN="a \\"b \\"api_key"\t=\t" ${FAKE}"`],
    ['spaces before the colon (#501 on #1579)', `API_TOKEN="a \\"b \\"api_key" : "${FAKE}"`],
    ['a tab before the colon', `API_TOKEN="a \\"b \\"api_key"\t:\t"${FAKE}"`],
  ])(
    'never closes at the opening quote of the next pair, its value opening with a space or what ends one (legacy 924): %s',
    (_label, text) => {
      expect(readByRules(text).value).not.toContain(FAKE);
    },
  );

  it('a quote that blanks and a colon follow closes no value, read where the stream cuts (#501, #493 on #1581)', () => {
    expect(endsAQuotedValue('  : 1')).toBe(false);
    expect(endsAQuotedValue('\t:')).toBe(false);
    expect(endsAQuotedValue(':')).toBe(false);
    expect(endsAQuotedValue('  = 1')).toBe(false);
    expect(endsAQuotedValue('  x')).toBe(true);
    expect(endsAQuotedValue('')).toBe(false);
  });

  it.each([
    ['a word no name rule takes', 'password="a\\"b _k: " x'],
    ['a flag after a letter', 'password="a\\"b x--k " x'],
    ['an env name after `_`', 'password="a\\"b _API=" x'],
    ['a name after a dot', 'password="a\\"b _.k: " x'],
    ['a word whose value no rule hides (legacy 926)', 'password="a \\"b note: " x'],
  ])(
    'a quote after what no value rule takes for a name still closes the value: %s',
    (_label, text) => {
      expect(readByRules(text).value).toBe(`password="${REDACTED}" x`);
    },
  );

  // And the rest of its word after it, as after any value's closing quote (legacy 948).
  it("reads a value whose last word is a secret's name and its separator to its first quote, as v0.69.2 does", () => {
    expect(readByRules('password="a \\"b token: " x').value).toBe(
      `password="${REDACTED}"${REDACTED} token: " x`,
    );
  });

  /** Pins the next line only: a plain quote with no close on its line is no value (main). */
  it.each([
    ['a name', 'password="a\\\nb" c', '\nb" c'],
    ['an env line', 'PASSWORD="a\\\r\nb" c', '\r\nb" c'],
    ['a JSON pair', '{"password": "a\\\nb", "x": "y"}', '\nb", "x": "y"}'],
  ])('reads no escape past the end of its line: %s', (_label, text, nextLine) => {
    expect(readByRules(text).value).toContain(nextLine);
  });
});

describe('a value read with escapes, and the next pair (legacy 926)', () => {
  it.each([
    [
      'a --flag, a YAML value before it',
      `token: "a\\" --token 'x", ${FAKE}'`,
      `token: "${REDACTED}"${REDACTED}'`,
    ],
    [
      'a --flag, a path before it',
      `password="C:\\dir\\" --token 'x", ${FAKE}'`,
      `password="${REDACTED}"${REDACTED}'`,
    ],
    ['a name', `password="C:\\dir\\" token='x" ${FAKE}'`, `password="${REDACTED}"${REDACTED}'`],
    [
      'an env line',
      `export PGPASSWORD="C:\\pg\\" API_TOKEN='x"; ${FAKE}'`,
      `export PGPASSWORD="${REDACTED}"${REDACTED}'`,
    ],
    [
      'an upper-case --flag',
      `password="C:\\dir\\" --PASSWORD 'x" ${FAKE}'`,
      `password="${REDACTED}"${REDACTED}'`,
    ],
    [
      'a camel-cased name',
      `password="C:\\dir\\" myToken='x" ${FAKE}'`,
      `password="${REDACTED}"${REDACTED}'`,
    ],
    [
      'a camel-cased --flag',
      `password="C:\\dir\\" --myToken 'x" ${FAKE}'`,
      `password="${REDACTED}"${REDACTED}'`,
    ],
  ])(
    "reads a \"…\" value on past the next pair whose '…' value holds the quote it closes at, which crosses it: both hidden, and that pair's name with them (review #501 on #1591): %s",
    (_label, text, hidden) => {
      // Ended before that pair (#501 on #1581), it ended at the `\"` before it and the rest of
      // the string was kept: `password:"\"a TOKEN='"'<密钥>"`.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a \\"…\\" value',
      `API_TOKEN=\\"a --token 'b\\" ${FAKE}'`,
      `API_TOKEN=\\"${REDACTED} --token '${REDACTED}'`,
    ],
    [
      'a \\"… value not closed',
      `password=\\"abc --token 'x" ${FAKE}'`,
      `password=\\"${REDACTED} --token '${REDACTED}'`,
    ],
    [
      'an env name only the env rule takes',
      `API_TOKEN=\\"a PGPASSWORD='x" ${FAKE}'`,
      `API_TOKEN=\\"${REDACTED} PGPASSWORD='${REDACTED}'`,
    ],
  ])(
    "ends before the next pair whose '…' value holds the quote it would have closed at (review #501 on #1581): %s",
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    ['its value holds no quote', `password="a\\" token='b' ${FAKE}"`, `password="${REDACTED}"`],
    ['its value is empty', `API_TOKEN=\\"a API_TOKEN='' ${FAKE}\\"`, `API_TOKEN=\\"${REDACTED}\\"`],
    ['its value is not closed', `password="a\\" token=' ${FAKE}"`, `password="${REDACTED}"`],
    ['a value not closed either', `password=\\"a token='b' ${FAKE}`, `password=\\"${REDACTED}`],
  ])(
    "reads on, as main does, past a next pair whose '…' value it covers: %s",
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 1 });
    },
  );

  it('leaves the blanks at the end of its line out of a value not closed, as text cut there reads it', () => {
    expect(readByRules('API_TOKEN=\\"a  \nnext').value).toBe(`API_TOKEN=\\"${REDACTED}  \nnext`);
    expect(readByRules('API_TOKEN=\\"a \r\nnext').value).toBe(`API_TOKEN=\\"${REDACTED} \r\nnext`);
    expect(readByRules('API_TOKEN=\\"a  ').value).toBe(`API_TOKEN=\\"${REDACTED}  `);
  });

  it.each([
    // Seed 8 of #501's run on #1581: main kept the last value.
    `API_TOKEN=note: "}"API_TOKEN = " ' ${FAKE}\\\\\\", token: '\\\\";password="${FAKE}\\"${FAKE}'\\\\"\t:\t`,
    // main kept the second value, v0.69.2 the second and the fourth (#501 on #1581).
    `"secret": "${FAKE}=\\" \\"secret" = \\" k: ${FAKE} : 'password': "${FAKE}"|PASSWORD=\\"${FAKE}`,
  ])('hides every value of the lines #501 found: %s', (text) => {
    expect(readByRules(text).value).not.toContain(FAKE);
  });
});

describe('an escaped JSON key and `=` (review #501 on #1581)', () => {
  it.each([
    ['spaces around it', `\\"password\\" = \\"${FAKE}\\"`, `\\"password\\" = \\"${REDACTED}\\"`],
    ['none', `\\"password\\"=\\"${FAKE}\\"`, `\\"password\\"=\\"${REDACTED}\\"`],
    [
      'a PowerShell hash table in a command',
      `pwsh -c "Invoke-X -Body @{\\"Password\\" = \\"${FAKE}\\"}"`,
      `pwsh -c "Invoke-X -Body @{\\"Password\\" = \\"${REDACTED}\\"}"`,
    ],
  ])('hides the value, as with a colon: %s', (_label, text, hidden) => {
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 1 });
  });

  it.each([
    ['a key that names no secret', '\\"user\\" = \\"bob\\"'],
    ['a comparison', 'if (\\"password\\" == \\"x\\")'],
  ])('keeps what is no secret pair: %s', (_label, text) => {
    expect(readByRules(text)).toEqual({ value: text, redactedValues: 0 });
  });
});

describe('the name rules read together, each on the text as it is written (legacy 928)', () => {
  it.each([
    [
      "a --flag's '…' value an escaped key and `=` end inside",
      `--token='\\${FAKE}":api_key=\\"'\\"`,
      `--token='${REDACTED}'\\"`,
    ],
    [
      "a --flag's '…' value an escaped JSON pair ends inside",
      `--api-key='${FAKE}x"note: "\t:\tx"v|\\"secret" : "\\"a${FAKE}='"`,
      `--api-key='${REDACTED}'"`,
    ],
    [
      "a YAML '…' value an env line ends inside",
      `note: API_TOKEN: '${FAKE}} .API_TOKEN=\\"x'`,
      `note: API_TOKEN: '${REDACTED}'`,
    ],
  ])(
    "hides a '…' value whose closing quote the rule read before it hid, as v0.69.2 did: %s",
    (_label, text, hidden) => {
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: 1 });
      expectFloored(text);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a JSON value and an env line',
      `"api_key": "'.API_TOKEN="${FAKE}'"`,
      `"api_key": "${REDACTED}"${REDACTED}"`,
    ],
    [
      'a --flag and an env line',
      `--token "a API_TOKEN="${FAKE} b"`,
      `--token "${REDACTED}"${REDACTED}"`,
    ],
    [
      'a name and an env line',
      `password='a API_TOKEN='${FAKE} b'`,
      `password='${REDACTED}'${REDACTED}'`,
    ],
  ])(
    'hides both values of pairs that cross, the rest of the second after the first, as main does: %s',
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a name and a --flag, whose value v0.69.2 and main kept',
      `api_key = a}.--token '${FAKE} x'`,
      `api_key = ${REDACTED} '${REDACTED}'`,
    ],
    [
      'a name and a --flag with an escaped quote, whose value v0.69.2 and main kept',
      `password= --token \\"${FAKE}"&`,
      `password= ${REDACTED} \\"${REDACTED}"&`,
    ],
    [
      'a --flag and a name, as main does',
      `--token ;password: '${FAKE} x'`,
      `--token ${REDACTED} '${REDACTED}'`,
    ],
    [
      'a name and an env line whose value starts where the name ends, as main does',
      `password=|API_TOKEN=\\"${FAKE}\\" x`,
      `password=${REDACTED}\\"${REDACTED}\\" x`,
    ],
  ])(
    "keeps what stands between a value and the value of the pair it crosses, and that value's opening quote: %s",
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    ['an env line', `--token "a API_TOKEN="b API_TOKEN="${FAKE} c"`, `--token "${REDACTED}"`],
    ['a --flag', `api_key="a.--token "b --password "${FAKE} c"`, `api_key="${REDACTED}"`],
  ])(
    'reads a pair inside the rest of a value that crosses, from where the pair it crossed ended (v0.69.2 and main kept the last value): %s',
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({
        value: `${hidden}${REDACTED}"${REDACTED}"`,
        redactedValues: 3,
      });
    },
  );

  it.each([
    [
      'a name after it, no blank between',
      `token=x,api_key="${FAKE} y"`,
      `token=${REDACTED}api_key="${REDACTED}"`,
    ],
    [
      'an env name',
      `API_TOKEN=x,password="${FAKE} y"`,
      `API_TOKEN=${REDACTED}password="${REDACTED}"`,
    ],
    ['a --flag', `--token x,--password "${FAKE} y"`, `--token ${REDACTED}--password "${REDACTED}"`],
    ['a name after a `;`', `token=x;api_key="${FAKE} y"`, `token=${REDACTED}api_key="${REDACTED}"`],
    ['a name after a `|`', `token=x|api_key="${FAKE} y"`, `token=${REDACTED}api_key="${REDACTED}"`],
    [
      'an env name after a `&`, which only the env rule reads (review #501 on #1586)',
      `API_TOKEN=x&TOKEN_VALUE="${FAKE} y"`,
      `API_TOKEN=${REDACTED}TOKEN_VALUE="${REDACTED}"`,
    ],
  ])(
    'ends a bare value before the next pair, whose value v0.69.2 and main kept: %s',
    (_label, text, hidden) => {
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: 2 });
      expectFloored(text);
    },
  );

  it.each([
    [
      'a JSON key',
      `token=x,password: "api_key": ${FAKE}`,
      `token=${REDACTED} "${REDACTED}": ${REDACTED}`,
    ],
    [
      'a key after the same name',
      `token=x,token: "password": ${FAKE}`,
      `token=${REDACTED} "${REDACTED}": ${REDACTED}`,
    ],
    [
      "a '…' value",
      `"token" = a,token:  "api_key": '${FAKE}'`,
      `"token" = ${REDACTED}  "${REDACTED}": '${REDACTED}'`,
    ],
    [
      'a `;`',
      `token=x;password: "api_key": "${FAKE}"`,
      `token=${REDACTED} "${REDACTED}": "${REDACTED}"`,
    ],
    [
      'a TOML key after a `|`',
      `token=x|password: "api_key" = ${FAKE}`,
      `token=${REDACTED} "${REDACTED}" = ${REDACTED}`,
    ],
  ])(
    "reads a bare value on past a next pair whose value is a secret's key, as v0.70.0 does, and that key's pair crosses it: the key hidden with the values (review #501 on #1586, #493 on #1591; main kept it): %s",
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 3 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it('still ends a bare value before a next pair whose value is a key no rule hides', () => {
    // Read on there, no rule would hide that pair's value.
    expect(readOwn('token=x,password: "note": y')).toEqual({
      value: `token=${REDACTED}password: "${REDACTED}": y`,
      redactedValues: 2,
    });
    expectFloored('token=x,password: "note": y');
  });

  it.each([
    ['a --flag', `--password=${FAKE}--api-key="abc"`, `--password=${REDACTED}"${REDACTED}"`],
    ['an env name', `token=A_TOKEN="${FAKE} x"`, `token=${REDACTED}"${REDACTED}"`],
    ['an env line', `API_TOKEN=note${FAKE}API_TOKEN="x"`, `API_TOKEN=${REDACTED}"${REDACTED}"`],
    ['a `;` first', `token=;${FAKE}clientSecret--token : "x"`, `token=${REDACTED} : "${REDACTED}"`],
    ['a `,` first', `token=,${FAKE}clientSecret--token : "x"`, `token=${REDACTED} : "${REDACTED}"`],
    ['a `|` first', `token=|${FAKE}clientSecret--token : "x"`, `token=${REDACTED} : "${REDACTED}"`],
    ['an `=` first', `API_TOKEN==${FAKE}--token :"x"`, `API_TOKEN=${REDACTED} :"${REDACTED}"`],
  ])(
    "hides a bare value a next pair's name is written against, as v0.69.2 and main do, and that pair's value, which they kept (review #493 on #1586; legacy 934): %s",
    (_label, text, hidden) => {
      // The pair that starts inside the bare value and goes on past it is read from where that
      // value starts, as its rule reads on there (`readTogether`).
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      "a '…' value",
      `--token TOKEN='token':${FAKE}`,
      `--token ${REDACTED}'${REDACTED}':${REDACTED}`,
    ],
    [
      "a --flag's value",
      `--password=I_TOKEN='token':${FAKE}`,
      `--password=${REDACTED}'${REDACTED}':${REDACTED}`,
    ],
    [
      'a "…" value',
      `--token "TOKEN="x apikey":${FAKE};`,
      `--token "${REDACTED}"${REDACTED}":${REDACTED}`,
    ],
    [
      'an escaped quote',
      `--token TOKEN=\\"token:\\":${FAKE}`,
      `--token ${REDACTED}\\"${REDACTED}\\"${REDACTED}`,
    ],
    [
      'a name after an escaped quote (review #501 on #1586)',
      `--token "a TOKEN=\\"b secret = \\" ${FAKE}`,
      `--token "${REDACTED}"${REDACTED}\\"${REDACTED}`,
    ],
  ])(
    'reads on from where a match ended before one crossed it, whichever rule comes first at one place (review #493 on #1586; v0.69.2 and main kept the last value): %s',
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 3 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  // With text right against the escaped quote, that text is the rest of the first value's word
  // since legacy 948, and the pair in it hidden with it: one value, the text the same. With a `,`
  // there, no word goes on, and the pair crosses the first value as before.
  it.each([
    ['a name', `token:"TOKEN=\\"${FAKE}`, `token:"${REDACTED}"${REDACTED}`, 1],
    ['a --flag', `--token "TOKEN=\\"${FAKE}`, `--token "${REDACTED}"${REDACTED}`, 1],
    [
      'a name, a `,` after the quote',
      `token:"TOKEN=\\",${FAKE}`,
      `token:"${REDACTED}"${REDACTED}`,
      2,
    ],
    [
      'a --flag, a `,` after the quote',
      `--token "TOKEN=\\",${FAKE}`,
      `--token "${REDACTED}"${REDACTED}`,
      2,
    ],
  ])(
    'adds no closing quote to the rest of a value it crosses that was never closed, as main does (review #501 on #1586): %s',
    (_label, text, hidden, values) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a bare --flag value',
      `token:--token I_TOKEN="token:\\"${FAKE}`,
      `token:${REDACTED} ${REDACTED}"${REDACTED}"${REDACTED}`,
    ],
    [
      'a quoted --flag value',
      `token=--password="I_TOKEN="apikey:\\"${FAKE}`,
      `token=${REDACTED}"${REDACTED}"${REDACTED}"${REDACTED}`,
    ],
  ])(
    'reads on from where a match ended before the last one crossed it, in a run crossed twice (v0.69.2 and main kept the last value): %s',
    (_label, text, hidden) => {
      // Three since legacy 948: the text after the escaped quote is the rest of the last value's
      // word, and the pair in it is hidden with it.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 3 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it('reads on from its own end inside a match no match crossed (review #501 on #1586; v0.70.0 and v0.69.2 kept the value)', () => {
    // The env rule takes `API_KEY=x&secret:`, the name rule, whose value stops at the `&`,
    // `API_KEY=x` inside it: read on from where the env match ends, it skipped `secret: '…'`.
    const hidden = `API_KEY=${REDACTED} '${REDACTED}'`;
    expect(readByRules(`API_KEY=x&secret: '${FAKE}'`)).toEqual({
      value: hidden,
      redactedValues: 2,
    });
    expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });

  it('counts a pair inside the value of the one it starts in once, with that value', () => {
    expect(readByRules(`token="a PASSWORD=${FAKE} b"`)).toEqual({
      value: `token="${REDACTED}"`,
      redactedValues: 1,
    });
    // Two masks that meet are one: the rest of a value read on past the `&` the first stops at.
    expect(readByRules(`--TOKEN=${FAKE}&${FAKE}`)).toEqual({
      value: `--TOKEN=${REDACTED}`,
      redactedValues: 1,
    });
  });
});

describe('a secret key after an escaped quote is no value (legacy 929)', () => {
  it.each([
    ['a colon', `token: \\"password":${FAKE}`, `token: \\"password":${REDACTED}`],
    ['a colon and a blank', `token: \\"password": ${FAKE}`, `token: \\"password": ${REDACTED}`],
    ['an `=`', `token: \\"password" = ${FAKE}`, `token: \\"password" = ${REDACTED}`],
    ["a '…' value", `token:  \\"password" = '${FAKE} x'`, `token:  \\"password" = '${REDACTED}'`],
    ['a camel-cased key', `token: \\"myApiKey": ${FAKE}`, `token: \\"myApiKey": ${REDACTED}`],
    [
      'a camel-cased key and `=`',
      `token: \\"userPassword" = ${FAKE}`,
      `token: \\"userPassword" = ${REDACTED}`,
    ],
    ['a dotted key', `token: \\"my.api_key": ${FAKE}`, `token: \\"my.api_key": ${REDACTED}`],
  ])("hides the key's value, which main kept: %s", (_label, text, hidden) => {
    expect(readOwn(text)).toEqual({ value: hidden, redactedValues: 1 });
    expectFloored(text);
  });
});

describe('a value read with escapes and the next pair (review #493, #501 on #1583)', () => {
  it("ends before a next pair's name and quote, not a `'` before it", () => {
    expect(readByRules(`password="a\\" x ${FAKE} --token '"}`)).toEqual({
      value: `password="${REDACTED}"}`,
      redactedValues: 1,
    });
  });

  it.each([
    ['YAML', `password: "a\\"${FAKE}token: " x`, `password: "${REDACTED}" x`],
    ['JSON', `{"password": "p\\"w${FAKE}token: "}`, `{"password": "${REDACTED}"}`],
  ])('reads on past a name right after its text, no blank between: %s', (_label, text, hidden) => {
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 1 });
  });

  it.each([40, 58])('ends before a next pair whose name is %i characters and _token', (length) => {
    const name = `${'x'.repeat(length)}_token`;
    expect(readByRules(`password=\\"a ${name}='b" ${FAKE}'`)).toEqual({
      value: `password=\\"${REDACTED} ${name}='${REDACTED}'`,
      redactedValues: 2,
    });
  });
});

describe('a pair that starts inside a value and goes on past it (legacy 934)', () => {
  // Where text is written right against a value's closing quote, the counts here are one fewer
  // since legacy 937, the text the same: that text is the rest of the value's word, one mask with
  // it (`'[redacted]'[redacted]`, `restOfTheWord`), where it was a value of its own, hidden by the
  // v0.70.0 floor or by a pair read from it. Read without the rest of the word, each counts as before.
  it.each([
    [
      'a name in a "…" value after a `,`',
      `TOKEN=x,token="apikey:"${FAKE}"`,
      `TOKEN=${REDACTED}token="${REDACTED}"${REDACTED}"`,
      2,
    ],
    [
      'a name and `=`',
      `apikey=x,apikey="Secret="${FAKE}"`,
      `apikey=${REDACTED}apikey="${REDACTED}"${REDACTED}"`,
      2,
    ],
    // Two since legacy 948: the text after the escaped quote is the rest of the word too.
    [
      'an escaped quote',
      `TOKEN=x,I_TOKEN="password:\\"${FAKE}`,
      `TOKEN=${REDACTED}I_TOKEN="${REDACTED}"${REDACTED}`,
      2,
    ],
    // The quote that closed the first value is inside the value of the pair that crossed it: the
    // first value goes on to its next quote (review #501 on #1589).
    [
      'a \'…\' value in a "…" value',
      `password:"TOKEN='"'${FAKE}"`,
      `password:"${REDACTED}"'${REDACTED}"`,
      2,
    ],
    [
      'a "…" value in a \'…\' value',
      `token='TOKEN="'"${FAKE}'`,
      `token='${REDACTED}'"${REDACTED}'`,
      2,
    ],
    ['a --flag', `--apikey='password:"'"${FAKE}'`, `--apikey='${REDACTED}'"${REDACTED}'`, 2],
    [
      'to the end of the line',
      `password:"TOKEN='"'${FAKE}\nx`,
      `password:"${REDACTED}"'${REDACTED}\nx`,
      2,
    ],
    // A value read as no value where the next pair starts at its first character, the pair took
    // the quote after its own for its value; read in, the value goes on to its own quote.
    [
      'a pair at the first character of a `\\"…\\"` value',
      `--token \\"TOKEN='\\"'${FAKE}\\"`,
      `--token \\"${REDACTED}\\"'${REDACTED}\\"`,
      2,
    ],
    [
      'a pair at the first character of a `\\"…` value',
      `api_key: \\"TOKEN='\\"'${FAKE} y;`,
      `api_key: \\"${REDACTED}\\"'${REDACTED}`,
      2,
    ],
    // A value that stopped, not closed, before the next pair, past blanks: the pair is inside it,
    // and it goes on past the pair to its own quote, as v0.70.0 read it to the line's end.
    [
      'a pair after a `\\"…` value cut short',
      `--token \\"xa TOKEN='\\"'${FAKE} y':`,
      `--token \\"${REDACTED} TOKEN='${REDACTED}'${REDACTED}`,
      2,
    ],
    [
      'a pair whose value holds no `\\"`',
      `apikey=\\"a TOKEN='"'${FAKE}`,
      `apikey=\\"${REDACTED} TOKEN='${REDACTED}'${REDACTED}`,
      2,
    ],
    [
      'a tab before the pair',
      `apikey:\\"'\tTOKEN='"'${FAKE}`,
      `apikey:\\"${REDACTED}\tTOKEN='${REDACTED}'${REDACTED}`,
      2,
    ],
  ])(
    'hides the value of a pair that starts inside a value and goes on past it, which main kept and v0.70.0 hid: %s',
    (_label, text, hidden, values) => {
      // Its rule reads on from where the value it starts in starts (`readTogether`).
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expectFloored(text);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a pair after a `"…` value',
      `api_key: "xa TOKEN='"'${FAKE} y';`,
      `api_key: "${REDACTED}"'${REDACTED}`,
      2,
    ],
    [
      'a pair right after a `\\"` value cut short',
      `TOKEN=\\";passwd=""${FAKE}`,
      `TOKEN=\\"${REDACTED}passwd="${REDACTED}"${REDACTED}`,
      2,
    ],
    [
      "a pair at the first character of a `\\\"…` value in a '…' value",
      `token='a password=\\"secret': "${FAKE}"`,
      `token='${REDACTED}'${REDACTED}`,
      2,
    ],
    [
      "a secret's key whose opening quote is escaped",
      `--token "passwd='"'\\"secret"=""${FAKE}`,
      `--token "${REDACTED}"'${REDACTED}secret"="${REDACTED}"${REDACTED}`,
      3,
    ],
    // Its value stopped, not closed, where the value of the pair that crossed it opens, not inside
    // it: it ends with that value, and the pair after it is read by its own rule.
    [
      'a `\\"…` value stopped where the value of the pair that crossed it opens',
      `apikey=\\"token=token='apikey="'\\"'${FAKE}`,
      `apikey=\\"${REDACTED}'${REDACTED}'${REDACTED}"${REDACTED}`,
      4,
    ],
  ])(
    'hides the value of a pair that starts inside a value and goes on past it, which main and v0.70.0 kept: %s',
    (_label, text, hidden, values) => {
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expectFloored(text);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    // Its value stopped, not closed, at a quote inside the value of the pair that crossed it: it
    // goes on to its own quote, or to the end of its line.
    ['a `\\"…` value', `password:\\"TOKEN='"'${FAKE}`, `password:\\"${REDACTED}'${REDACTED}`, 1],
    [
      'a `\\"…\\"` value',
      `--token \\"TOKEN='"'${FAKE}\\"`,
      `--token \\"${REDACTED}'${REDACTED}\\"`,
      1,
    ],
    [
      'a name after it',
      `api_key: \\"TOKEN='"'${FAKE} y;`,
      `api_key: \\"${REDACTED}'${REDACTED}`,
      1,
    ],
    // A `"…"` value with escapes in it, read on past a pair whose `'…'` value holds its quote.
    ['a `"…"` value', `password:"\\"a TOKEN='"'${FAKE}"`, `password:"${REDACTED}"'${REDACTED}"`, 2],
    ['the value first', `password:"\\"${FAKE} TOKEN='"'"`, `password:"${REDACTED}"'"`, 1],
    // Never read past a pair whose value opens with `"`, which it would take in: that pair's value
    // goes on past the value it is in, and the next value with it.
    [
      'not past a pair whose value opens with `"`',
      `"password":'note: ;$env:API_TOKEN="\\"|$env:API_TOKEN="' ${FAKE}"&`,
      `"password":'${REDACTED}'${REDACTED}"${REDACTED}`,
      3,
    ],
    // A pair at the first character of a value hidden inside another: read from there.
    [
      'a pair at the first character of a value inside another',
      `--token='token: \\"api_key="'${FAKE}"`,
      `--token='${REDACTED}'${REDACTED}"`,
      1,
    ],
  ])(
    'hides the value of a pair that starts inside a value and goes on past it, which main kept and v0.70.0 hid (review #501, #493 on #1591): %s',
    (_label, text, hidden, values) => {
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expectFloored(text);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    // Takes the quote of the pair that crossed it, whose value then goes on to that quote.
    [
      'the quote of the pair that crossed it',
      `TOKEN=password:"TOKEN='"'${FAKE}`,
      `TOKEN=${REDACTED}"${REDACTED}"'${REDACTED}`,
      3,
    ],
    [
      'no further than a `\\r`',
      `password:"TOKEN='"'${FAKE}\rnext: "x" done`,
      `password:"${REDACTED}"'${REDACTED}\rnext: "x" done`,
      2,
    ],
    [
      'no pair on the next line',
      `api_key: \\"a\nTOKEN="${FAKE}" user=alice`,
      `api_key: \\"${REDACTED}\nTOKEN="${REDACTED}" user=alice`,
      2,
    ],
  ])(
    'goes on with a value as far as its line (review #501 on #1591): %s',
    (_label, text, hidden, values) => {
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expectFloored(text);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it('writes one mask for a value that goes on from where it ends hidden', () => {
    // `password`'s value goes on past the one that crossed it, which runs to the line's end.
    expect(readOwn(`password:'a TOKEN=\\"x' ${FAKE}  `)).toEqual({
      value: `password:'${REDACTED}'${REDACTED}`,
      redactedValues: 2,
    });
    expectFloored(`password:'a TOKEN=\\"x' ${FAKE}  `);
    // Written right against its quote, the rest is of `password`'s value, a word (legacy 937),
    // and the pair inside it is read with it.
    expect(readOwn(`password:'a TOKEN=\\"x'${FAKE}  `)).toEqual({
      value: `password:'${REDACTED}'${REDACTED}`,
      redactedValues: 1,
    });
    expectFloored(`password:'a TOKEN=\\"x'${FAKE}  `);
  });

  it('reads no pair into a value cut short where other text stands between them, as main and v0.70.0 do', () => {
    expect(readByRules(`api_key: \\"a"b TOKEN='\\"' c`)).toEqual({
      value: `api_key: \\"${REDACTED}"b TOKEN='${REDACTED}' c`,
      redactedValues: 2,
    });
  });

  it.each([
    ['a name', `token: "password": ${FAKE}`, `token: "${REDACTED}": ${REDACTED}`, 2],
    ['a JSON key', `"token": "password": "${FAKE}"`, `"token": "${REDACTED}": "${REDACTED}"`, 2],
    [
      'after a crossed value',
      `--token "TOKEN="apikey":${FAKE};`,
      `--token "${REDACTED}"${REDACTED}":${REDACTED}`,
      3,
    ],
    [
      'after a crossed value, with no comma',
      `--token "Secret":""apikey":"${FAKE}`,
      `--token "${REDACTED}":"${REDACTED}"apikey":"${REDACTED}`,
      3,
    ],
    // A value that ends like a key, which v0.70.0 and main kept as no value there.
    [
      'a value that ends like a key',
      `token="abc${FAKE}Secret" = 1`,
      `token="${REDACTED}" = ${REDACTED}`,
      2,
    ],
    [
      'an env name',
      `I_TOKEN="${FAKE}myToken" = password`,
      `I_TOKEN="${REDACTED}" = ${REDACTED}`,
      2,
    ],
    ['a key with a dot', `api_key = "${FAKE}.api_key" :`, `api_key = "${REDACTED}" :`, 1],
    // Inside a value taken before it: the key's pair crosses that value too.
    [
      'inside a value',
      `--token='x,api_key="api_key":'${FAKE}' :`,
      `--token='${REDACTED}'${REDACTED}' :`,
      2,
    ],
    [
      'inside a value, with blanks',
      `"api_key" = 'a;api_key = "secret"\t='${FAKE}'`,
      `"api_key" = '${REDACTED}'${REDACTED}'`,
      1,
    ],
  ])(
    'reads a "…" value that is a secret\'s key and its quote as a value, which that key\'s pair crosses: the key hidden with both values, whose own v0.70.0 kept (review #493 on #1591): %s',
    (_label, text, hidden, values) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'after a pair',
      `token=password: "api_key": "${FAKE}`,
      `token=${REDACTED} "${REDACTED}": "${REDACTED}`,
      3,
    ],
    [
      'after a value it crosses',
      `: token=API_TOKEN: "myToken": "${FAKE}:  token`,
      `: token=${REDACTED} "${REDACTED}": "${REDACTED}`,
      3,
    ],
    [
      'with blanks',
      `"password" = {API_TOKEN = "password"  :  "${FAKE}`,
      `"password" = ${REDACTED} = "${REDACTED}"  :  "${REDACTED}`,
      3,
    ],
    [
      'with no blank before it',
      `token=token="myToken": "my.api_key ${FAKE}`,
      `token=${REDACTED}"${REDACTED}": "${REDACTED}`,
      3,
    ],
    [
      'after a --flag',
      `token=--token "clientSecret": "${FAKE}`,
      `token=${REDACTED} "${REDACTED}": "${REDACTED}`,
      3,
    ],
    // Which v0.70.0 and main kept.
    ['first', `token: "password": "${FAKE}`, `token: "${REDACTED}": "${REDACTED}`, 2],
    [
      'words after it',
      `password: "clientSecret": "${FAKE} x`,
      `password: "${REDACTED}": "${REDACTED}`,
      2,
    ],
    ['a JSON key', `"token": "password": "${FAKE}`, `"token": "${REDACTED}": "${REDACTED}`, 2],
    ['a --flag', `--token "api_key": "${FAKE}`, `--token "${REDACTED}": "${REDACTED}`, 2],
    ['a key of words', `token: "my api_key": "${FAKE}`, `token: "${REDACTED}": "${REDACTED}`, 2],
    [
      'a key with a name in it',
      `secret"=apikey='passwd":"'${FAKE}`,
      `secret"=${REDACTED}'${REDACTED}'${REDACTED}`,
      2,
    ],
    // Tried after `PLAIN_QUOTED`: closed on its line, it is a "…" value, which the pair whose key it
    // is crosses. Which main and v0.70.0 kept too.
    [
      'closed on its line',
      `TOKEN='"passwd":"token":'${FAKE}'`,
      `TOKEN='${REDACTED}'${REDACTED}'`,
      1,
    ],
    [
      'after an escaped quote',
      `password=\\"password: x.--token": ":&${FAKE}`,
      `password=\\"${REDACTED} ${REDACTED}": "${REDACTED}`,
      3,
    ],
  ])(
    'reads a "… not closed on its line after a key in quotes and a `:` as the JSON rule reads it, so the pair crosses the value before it that its key is, and all are hidden (review #493 on #1591): %s',
    (_label, text, hidden, values) => {
      // Read by the JSON rule alone, after the name rules hid the key as a value, it was kept.
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expectFloored(text);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    // A value left out inside the one taken, which stopped, not closed, where the pair that crosses
    // that one has its value: it goes on to its own quote.
    [
      'a --flag',
      `--password 'Password:\\"TOKEN='"'${FAKE}`,
      `--password '${REDACTED}'${REDACTED}'${REDACTED}`,
      2,
    ],
    [
      'a name with a dot',
      `--apikey='x.apikey:\\"TOKEN='"'${FAKE}`,
      `--apikey='${REDACTED}'${REDACTED}'${REDACTED}`,
      2,
    ],
    [
      'with blanks before the pair',
      `--password 'Password:\\"a TOKEN='"'${FAKE}`,
      `--password '${REDACTED}'${REDACTED}'${REDACTED}`,
      2,
    ],
    [
      'to its own quote',
      `--password 'Password:\\"TOKEN='"'${FAKE}\\"`,
      `--password '${REDACTED}'${REDACTED}'${REDACTED}\\"`,
      2,
    ],
    // Which main and v0.70.0 kept too: the value left out stopped before the crossing pair's.
    [
      'after another pair',
      `APIKEY=\\"Secret="\\"x\\""&TOKEN='a TOKEN=\\"'\\"'${FAKE} y`,
      `APIKEY=\\"${REDACTED}"${REDACTED}"&TOKEN='${REDACTED}'\\"${REDACTED}`,
      4,
    ],
    [
      'stopped where the pair starts',
      `--password 'Secret:\\";--apikey='"'${FAKE}`,
      `--password '${REDACTED}'${REDACTED}'${REDACTED}`,
      2,
    ],
    // Which v0.70.0 kept too.
    [
      'a name',
      `token='Password:\\"TOKEN='"'${FAKE}`,
      `token='${REDACTED}'${REDACTED}'${REDACTED}`,
      2,
    ],
    // A "…" closed by an escaped quote, right before a pair whose '…' value holds a ".
    [
      'closed by an escaped quote',
      `--password "\\"secret:'"='${FAKE}"`,
      `--password "${REDACTED}"secret:'${REDACTED}'${REDACTED}"`,
      2,
    ],
    [
      'not closed after it',
      `--password "\\"secret:'"='${FAKE}`,
      `--password "${REDACTED}"secret:'${REDACTED}'${REDACTED}`,
      2,
    ],
    [
      'after a name',
      `password: "\\"secret:'"='${FAKE}"`,
      `password: "${REDACTED}"secret:'${REDACTED}'${REDACTED}"`,
      2,
    ],
  ])(
    'goes on past a pair that crosses or follows a value with an escaped quote, as v0.70.0 read it (review #501 on #1591): %s',
    (_label, text, hidden, values) => {
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expectFloored(text);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    // Closed by a quote no backslash escapes, or before a pair whose value holds no "…" to close it.
    [
      'a closed value',
      `password="a" token='x"y' z`,
      `password="${REDACTED}" token='${REDACTED}' z`,
    ],
    [
      'a path, then a "…"',
      `password="C:\\dir\\" token="x" y`,
      `password="${REDACTED}" token="${REDACTED}" y`,
    ],
    [
      "a path, then a '…'",
      `password="C:\\dir\\" token='x' y`,
      `password="${REDACTED}" token='${REDACTED}' y`,
    ],
    [
      'a backslash that a backslash escapes',
      `password="a\\\\" token='x"y' z`,
      `password="${REDACTED}" token='${REDACTED}' z`,
    ],
    [
      "a '…' that a backslash ends",
      `password='a\\' token='x"y' z`,
      `password='${REDACTED}' token='${REDACTED}' z`,
    ],
    // A value left out inside one that a pair crossed is not carried on to the next crossing.
    [
      'past a crossing',
      `API_TOKEN=\\"a,apikey:api_key" = "${FAKE}" x`,
      `API_TOKEN=\\"${REDACTED}" = "${REDACTED}" x`,
    ],
    // A value not closed after a JSON key ends with its line.
    ['a carriage return', `"api_key": "${FAKE}\rnext line`, `"api_key": "${REDACTED}\rnext line`],
  ])('reads on no further than that: %s', (_label, text, hidden) => {
    expect(readByRules(text).value).toBe(hidden);
  });

  it.each([
    [
      'an escaped quote',
      `token: \\"password\\": \\"${FAKE}\\"`,
      `token: \\"${REDACTED}\\": \\"${REDACTED}\\"`,
    ],
    ['`=`', `token=\\"secret\\" = \\"${FAKE}\\"`, `token=\\"${REDACTED}\\" = \\"${REDACTED}\\"`],
    [
      'a tab',
      `my.token=\\"apiKey\\"\t:\\"${FAKE}\\"`,
      `my.token=\\"${REDACTED}\\"\t:\\"${REDACTED}\\"`,
    ],
    [
      'a --flag',
      `--token \\"apiKey\\"\t:\\"${FAKE}\\"`,
      `--token \\"${REDACTED}\\"\t:\\"${REDACTED}\\"`,
    ],
    [
      'an escaped JSON key',
      `\\"token\\": \\"password\\": \\"${FAKE}\\"`,
      `\\"token\\": \\"${REDACTED}\\": \\"${REDACTED}\\"`,
    ],
    [
      'JSON text',
      `{\\"token\\":\\"password\\":\\"${FAKE}\\"}`,
      `{\\"token\\":\\"${REDACTED}\\":\\"${REDACTED}\\"}`,
    ],
    [
      'an escape in the value',
      `token: \\"password\\": \\"a\\\\\\"b${FAKE}\\"`,
      `token: \\"${REDACTED}\\": \\"${REDACTED}\\"`,
    ],
    [
      'a value not closed',
      `token: \\"password\\": \\"${FAKE}`,
      `token: \\"${REDACTED}\\": \\"${REDACTED}`,
    ],
    [
      'a key a secret word starts',
      `token: \\"passwordx\\": \\"${FAKE}\\"`,
      `token: \\"${REDACTED}\\": \\"${REDACTED}\\"`,
    ],
    // A key that starts with no letter, as no name does; one escaped more deeply than it is closed.
    [
      'a key that starts with `_`',
      `token: \\"_password\\": \\"${FAKE}\\"`,
      `token: \\"${REDACTED}\\": \\"${REDACTED}\\"`,
    ],
    [
      'a key that starts with a digit, and `=`',
      `token=\\"1token\\" = \\"${FAKE}\\"`,
      `token=\\"${REDACTED}\\" = \\"${REDACTED}\\"`,
    ],
    [
      'escaped more deeply than closed',
      `--token \\\\\\"Password\\"=\\"${FAKE}\\"`,
      `--token \\\\\\"${REDACTED}\\"=\\"${REDACTED}\\"`,
    ],
    // A key with `-` in it, and one of more than 16 characters (review #493 on #1591).
    [
      'a key with `-`',
      `token: \\"my-api-key\\": \\"${FAKE}\\"`,
      `token: \\"${REDACTED}\\": \\"${REDACTED}\\"`,
    ],
    [
      'a key of 18 characters',
      `token: \\"service_password_2\\": \\"${FAKE}\\"`,
      `token: \\"${REDACTED}\\": \\"${REDACTED}\\"`,
    ],
  ])(
    "crosses a value that is a secret's key and its escaped quote with the key's own pair, whose value main and v0.70.0 kept: %s",
    (_label, text, hidden) => {
      // The key's pair is read with the name rules, and crosses the value it is: both are hidden.
      // Read as no value, the value before it was kept (review #493 on #1591); read after them
      // alone, as the value before it, the key's own value was kept (legacy 930).
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      '`=`',
      `\\"token"=\\"\\"'apiKey\\":\\"${FAKE}`,
      `\\"token"=\\"${REDACTED}\\"'apiKey\\":\\"${REDACTED}`,
    ],
    [
      '`:`',
      `\\"TOKEN":\\"\\"'TOKEN\\":\\"${FAKE}`,
      `\\"TOKEN":\\"${REDACTED}\\"'TOKEN\\":\\"${REDACTED}`,
    ],
    // The next key's name is read as the rest of the word the value before it is closed right
    // against (legacy 948), as a key with a blank in it is after a `"…"` value: its blank ends
    // the look for its quote and `=` (`restOfTheWord`). Only more is hidden.
    [
      'a blank in the next key',
      `\\"token":\\"\\"token \\"=\\"${FAKE}`,
      `\\"token":\\"${REDACTED}\\"${REDACTED} \\"=\\"${REDACTED}`,
    ],
  ])(
    'reads a key with an escaped opening quote and a plain closing one apart from the escaped JSON pair, as main and v0.70.0 do: %s',
    (_label, text, hidden) => {
      // Read with the name rules as that pair, its rule wrote the key's closing quote escaped, and
      // the escaped pair after it was then read from that quote and kept (a mutant, review #493 on
      // #1591).
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    ['a camel-cased name', `password=\\"${FAKE}myToken\\": 1`, `password=\\"${REDACTED}\\": 1`],
    ['the line ending there', `password=\\"${FAKE}myToken\\":`, `password=\\"${REDACTED}\\":`],
    ['`=`', `token=\\"abc${FAKE}Secret\\" = 1`, `token=\\"${REDACTED}\\" = 1`],
    ['a dotted name', `api_key: \\"${FAKE}.api_key\\" :`, `api_key: \\"${REDACTED}\\" :`],
    [
      'a --flag name',
      `token=\\"max_tokens${FAKE}--password\\" = note: ;`,
      `token=\\"${REDACTED}\\" = note: ;`,
    ],
    [
      'escaped twice',
      `password=\\\\\\"${FAKE}myToken\\\\\\": 1`,
      `password=\\\\\\"${REDACTED}\\\\\\": 1`,
    ],
    [
      'an escaped JSON key',
      `\\"password\\": \\"${FAKE}myToken\\": 1`,
      `\\"password\\": \\"${REDACTED}\\": 1`,
    ],
  ])(
    "hides a value with an escaped quote that ends with a secret's name, as main and v0.70.0 do: %s",
    (_label, text, hidden) => {
      // Read as no value, as if it were a secret's key and its escaped quote, it was kept since
      // the key's quote was guarded (review #493 on #1591).
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 1 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a name',
      `{\\"api_key=${FAKE}&token\\": \\"x\\"}`,
      `{\\"api_key=${REDACTED}&token\\": \\"${REDACTED}\\"}`,
      2,
    ],
    [
      'a JSON key',
      `"api_key": "\\\\"\\"&API_TOKEN=${FAKE}'\\":\\"password\\": ""`,
      `"api_key": "${REDACTED}"\\"&API_TOKEN=${REDACTED}'\\":\\"${REDACTED}\\": ""`,
      3,
    ],
    [
      'a pair whose value ends with a name',
      `api_key='',\\"api_key\\" = \\"note''x'|.token = apiKey'\t = \\"${FAKE}\\"\t:\t`,
      `api_key='${REDACTED}',\\"api_key\\" = \\"${REDACTED}\\"${REDACTED}\\"${REDACTED}`,
      5,
    ],
  ])(
    'reads a pair inside the key of JSON text written inside a string as its own: %s',
    (_label, text, hidden, values) => {
      // Read with the name rules, that key is a name: a key that may hold anything held a pair
      // whose value it then kept (review #493 on #1591).
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a pair whose value is a name',
      `\\"password\\": \\"token: apiKey' = \\"${FAKE}\\"`,
      `\\"password\\": \\"${REDACTED}\\"${REDACTED}\\"`,
    ],
    [
      'after a word',
      `\\"api_key\\": \\"x token = apiKey' = \\"${FAKE}\\"`,
      `\\"api_key\\": \\"${REDACTED}\\"`,
    ],
    [
      'no blanks',
      `\\"password\\": \\"note token=apiKey'=\\"${FAKE}\\"`,
      `\\"password\\": \\"${REDACTED}\\"`,
    ],
  ])(
    'reads a pair inside the value of JSON text written inside a string, and on from its value, as main and v0.70.0 did not: %s',
    (_label, text, hidden) => {
      // That value stops before the pair, which is read as its own; covered by that value, it was
      // read on from where it ended, and the pair in its value kept its own (review #493 on #1591).
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 3 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    ['a key with a quote in it', `"TOKEN'":"passwd":"${FAKE}`, `"TOKEN'":"passwd":"${REDACTED}`, 1],
    [
      'after a value with escapes',
      `"--token \\\\":"apikey":"${FAKE}`,
      `"--token ${REDACTED}":"apikey":"${REDACTED}`,
      2,
    ],
  ])(
    "the JSON rule reads no value that is a secret's key and its quote, whose value main and v0.70.0 kept: %s",
    (_label, text, hidden, values) => {
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expectFloored(text);
      // Not with the floor: in what is hidden, v0.70.0 reads the key in front as a JSON pair's.
      expect(readOwn(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'an escaped JSON key',
      `"password":\\"&token: "\\\\"\\\\\\" : \\"password\\": \\",${FAKE}\\"`,
      `"password":\\"${REDACTED}token: "${REDACTED}"${REDACTED}\\"password\\": \\"${REDACTED}\\"`,
      4,
    ],
    [
      'a JSON key',
      `--token '\\";"API_TOKEN = \\"'C:'\t:\t"password":"${FAKE}'x'|`,
      `--token '${REDACTED}'${REDACTED}"password":"${REDACTED}`,
      3,
    ],
  ])(
    "goes on to a value's own quote no further than a secret's key, which its JSON rule reads, as main and v0.70.0 do: %s",
    (_label, text, hidden, values) => {
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expectFloored(text);
    },
  );

  it.each([
    [
      'a colon',
      `apikey:passwd="\\"apiKey\\":\\"${FAKE}`,
      `apikey:${REDACTED}"${REDACTED}"apiKey\\":\\"${REDACTED}`,
      3,
    ],
    [
      '`=`',
      `TOKEN=token="\\"TOKEN\\"=\\"${FAKE}`,
      `TOKEN=${REDACTED}"${REDACTED}"TOKEN\\"=\\"${REDACTED}`,
      3,
    ],
    [
      "a '…' value",
      `apikey:passwd:'\\"Passwd\\"=\\"'${FAKE}`,
      `apikey:${REDACTED}'${REDACTED}'${REDACTED}`,
      2,
    ],
    [
      'a key as the name',
      `: token=api_key:"\\"api_key\\":\\"${FAKE}`,
      `: token=${REDACTED}"${REDACTED}"api_key\\":\\"${REDACTED}`,
      3,
    ],
  ])(
    'hides the value of an escaped JSON key the name rules read as a value, as main and v0.70.0 do (legacy 930): %s',
    (_label, text, hidden, values) => {
      // That key's pair is read with the name rules now, and crosses the value it is (review
      // #493 on #1591). Known failures here before.
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expectFloored(text);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a key whose last word is no secret word',
      `apikey=passwd:"apikeye":"${FAKE}`,
      `apikey=${REDACTED}"${REDACTED}":"${REDACTED}`,
      3,
    ],
    [
      'after a `--flag` (kept since #1586)',
      `APIKEY=--apikey="passwordx":"${FAKE}"`,
      `APIKEY=${REDACTED}"${REDACTED}":"${REDACTED}"`,
      3,
    ],
    [
      'after a name (kept since #1591)',
      `APIKEY=password:"passwordx":"${FAKE}"`,
      `APIKEY=${REDACTED}"${REDACTED}":"${REDACTED}"`,
      3,
    ],
    [
      'a key with a `,` in it',
      `APIKEY=password:"x,passwordx":"${FAKE}"`,
      `APIKEY=${REDACTED}"${REDACTED}":"${REDACTED}"`,
      3,
    ],
    [
      'after an escaped JSON value',
      `{\\"token\\": \\"passwordx": "${FAKE}"`,
      `{\\"token\\": \\"${REDACTED}": "${REDACTED}"`,
      2,
    ],
    [
      'a key that starts with `_`',
      `\\"token\\":\\"_password": "${FAKE}"`,
      `\\"token\\":\\"${REDACTED}": "${REDACTED}"`,
      2,
    ],
    [
      'a key with a blank in it',
      `token: "token: "x passwordx": "${FAKE}"`,
      `token: "${REDACTED}"${REDACTED}": "${REDACTED}"`,
      3,
    ],
    [
      'a key with a blank and a `--` in it',
      `token: "token: "x --passwordx": "${FAKE}"`,
      `token: "${REDACTED}"${REDACTED}": "${REDACTED}"`,
      3,
    ],
    [
      'an escaped key with a blank in it',
      `token: \\"token: \\"x passwordx\\": \\"${FAKE}\\"`,
      `token: \\"${REDACTED}\\"${REDACTED}\\": \\"${REDACTED}\\"`,
      3,
    ],
    [
      'blanks before its colon',
      `token=x,api_key: \\"passwordx"  :  "${FAKE}"`,
      `token=${REDACTED} \\"${REDACTED}"  :  "${REDACTED}"`,
      3,
    ],
    [
      'an escaped key with a `,` in it',
      `--token --token \\",passwd\\"=\\"${FAKE}`,
      `--token ${REDACTED} \\"${REDACTED}\\"=\\"${REDACTED}`,
      3,
    ],
    [
      "an escaped key with a `'` in it",
      `\\"password\\":\\" token:x"\\"'apikey\\":\\"${FAKE}`,
      `\\"password\\":\\"${REDACTED}\\"'apikey\\":\\"${REDACTED}`,
      4,
    ],
  ])(
    "crosses a value that reads in a JSON key the name rule reads no name at the end of with the key's own pair, as v0.70.0 did (legacy 930): %s",
    (_label, text, hidden, values) => {
      // That pair is read with the name rules, on the text as it is written. Read after them alone,
      // on the text they rewrote, it found its key hidden as the value before it, and kept its own.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'a name',
      `token='token="'"apikey":""${FAKE}`,
      `token='${REDACTED}'"apikey":"${REDACTED}"${REDACTED}`,
      2,
    ],
    [
      'a name after a `,`',
      `token='token="'"x,apikey":""${FAKE}`,
      `token='${REDACTED}'"${REDACTED}apikey":"${REDACTED}"${REDACTED}`,
      3,
    ],
  ])(
    'reads a JSON key that ends with a name the name rule reads as that rule reads it, as main does (legacy 930): %s',
    (_label, text, hidden, values) => {
      // Read as a JSON pair too, from the key's opening quote, it crossed the value before it one
      // character sooner than the name does, and kept what the name rule hid.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
    },
  );

  it.each([
    ['escaped', `token:\\"--passwd\\":\\"${FAKE}`, `token:\\"${REDACTED}\\":\\"${REDACTED}`],
    [
      'escaped, after a name',
      `token:\\"max_tokens--passwd\\":\\"${FAKE}`,
      `token:\\"${REDACTED}\\":\\"${REDACTED}`,
    ],
    ['unescaped', `token:"--passwd":"${FAKE}`, `token:"${REDACTED}":"${REDACTED}`],
  ])(
    "crosses a value that reads in a JSON key with a `--` in it and no blank after that flag's name with the key's own pair (legacy 930): %s",
    (_label, text, hidden) => {
      // No pair can be written in such a key (`KEY_WITH_NO_PAIR_IN_IT`). main read the escaped ones
      // so; v0.70.0 kept their values, and both kept the unescaped one's.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'after a name',
      `APIKEY=password:"${'a'.repeat(56)}passwordx": "${FAKE}"`,
      `APIKEY=${REDACTED}"${REDACTED}": "${REDACTED}"`,
    ],
    [
      'in a value',
      `token: "token: "${'a'.repeat(56)}passwordx": "${FAKE}"`,
      `token: "${REDACTED}"${REDACTED}": "${REDACTED}"`,
    ],
    [
      'escaped',
      `token: \\"token: \\"${'a'.repeat(56)}passwordx\\": \\"${FAKE}\\"`,
      `token: \\"${REDACTED}\\"${REDACTED}\\": \\"${REDACTED}\\"`,
    ],
    [
      'of 128 characters',
      `APIKEY=password:"${'a'.repeat(119)}passwordx": "${FAKE}"`,
      `APIKEY=${REDACTED}"${REDACTED}": "${REDACTED}"`,
    ],
  ])(
    "crosses a value that reads in a JSON key longer than 64 characters with the key's own pair, as v0.70.0 did (review #493 on #1593): %s",
    (_label, text, hidden) => {
      // A key is read with the name rules as long as the JSON rule reads one. Read so only up to
      // 64 characters, a longer one was left to that rule alone, on the text the value before it
      // rewrote, and kept its value; main too.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 3 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    ['`=`', `{"api_key=${FAKE}&tokenx": "x"}`, `{"api_key=${REDACTED}&tokenx": "${REDACTED}"}`],
    [':', `{"api_key:${FAKE}&tokenx": "x"}`, `{"api_key:${REDACTED}&tokenx": "${REDACTED}"}`],
    [
      '`--`',
      `{"--token ${FAKE} passwordx": "x"}`,
      `{"--token ${REDACTED} passwordx": "${REDACTED}"}`,
    ],
    [
      '`--`, escaped',
      `{\\"--token ${FAKE} passwordx\\": \\"x\\"}`,
      `{\\"--token ${REDACTED} passwordx\\": \\"${REDACTED}\\"}`,
    ],
    [
      '`--` after a blank',
      `{"x --token ${FAKE}": "x"}`,
      `{"x --token ${REDACTED}": "${REDACTED}"}`,
    ],
    ['`--` and a tab', `{"x --token\t${FAKE}": "x"}`, `{"x --token\t${REDACTED}": "${REDACTED}"}`],
  ])(
    'hides the value of a pair written in a JSON key, which is read with the name rules only where no pair can be written in it (legacy 930): %s',
    (_label, text, hidden) => {
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 2 });
    },
  );

  it.each([
    [
      'after a pair in it',
      `\\"token\\":\\"'apikey=x&\\\\\\"'${FAKE}`,
      `\\"token\\":\\"${REDACTED}`,
      3,
    ],
    [
      'crossed by a pair before it',
      `password=\\"\\"password\\"=\\"\\\\\\"${FAKE}Token:`,
      `password=\\"${REDACTED}\\"password\\"=\\"${REDACTED}`,
      3,
    ],
  ])(
    'reads a `\\\\\\"` in an escaped JSON value as a quote of its own, not its close, as v0.70.0 did (review #501 on #1591): %s',
    (_label, text, hidden, values) => {
      // Read as any `\"` value is, it closed at the `\"` of that `\\\"`, and kept the rest.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'the rest of it, after a value before it',
      `token='\\"password\\": \\"x' ${FAKE}\\\\\\"`,
      `token='${REDACTED}'${REDACTED}`,
      2,
    ],
    [
      'a value left out inside the value a pair crossed',
      `password='\\"token\\": \\"a TOKEN='x'\\\\\\" ${FAKE}\\" z`,
      `password='${REDACTED}'${REDACTED}'${REDACTED}\\" z`,
      2,
    ],
  ])(
    'reads a `\\\\\\"` in an escaped JSON value a pair crossed as a quote of its own (legacy 930): %s',
    (_label, text, hidden, values) => {
      // main read that `\"` as the value's close: it wrote it after the mask (the first), or
      // went on to it and no further, and kept what came after it (the second, as v0.70.0 did).
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it('goes on with an escaped JSON value a pair crossed to its close, short of the next pair in it (review #501 on #1593)', () => {
    // Read on past that pair to a `\"` in it, the value hid that pair and kept what came after
    // that quote; v0.70.0 kept that pair's value.
    const text = `\\"token\\":\\"'token:${FAKE}\\"token\\":\\"\\"|${FAKE}`;
    const hidden = `\\"token\\":\\"${REDACTED}\\"token\\":\\"${REDACTED}\\"${REDACTED}`;
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 5 });
    expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });

  it.each([
    ['after a pair in it', `"passwordx": "a token: x\\" ${FAKE}"`, `"passwordx": "${REDACTED}"`],
    [
      "after a pair in it, in a `'…'`",
      `"passwordx":"'apikey=x&\\"'${FAKE}"`,
      `"passwordx":"${REDACTED}"`,
    ],
    [
      'after a pair in it, not closed',
      `"_password":" token:x\\"'${FAKE}`,
      `"_password":"${REDACTED}`,
    ],
    [
      'crossed by a pair before it',
      `token=""passwordx":"\\"${FAKE}Secret:`,
      `token="${REDACTED}"passwordx":"${REDACTED}`,
    ],
    [
      'crossed by a `--flag` before it',
      `--password=""_password":"\\"${FAKE}Secret:`,
      `--password="${REDACTED}"_password":"${REDACTED}`,
    ],
    [
      'after a pair in it, its key read as a value',
      `token: "passwordx": "a token: x\\" ${FAKE}"`,
      `token: "${REDACTED}": "${REDACTED}token: ${REDACTED}"`,
    ],
  ])(
    'reads a `\\"` in a JSON value read with the name rules as a quote of its own, not its close (review #501 on #1593): %s',
    (_label, text, hidden) => {
      // Read as any `"` value is, it closed at the `"` of that `\"`, and kept the rest: the first
      // five main and v0.70.0 hid, the last every version kept.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 3 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    ['a JSON value', `"passwordx":"\\"token:x"${FAKE}`, `"passwordx":"${REDACTED}`],
    [
      'an escaped JSON value',
      `\\"passwordx\\":\\"\\\\\\"token:x\\"${FAKE}`,
      `\\"passwordx\\":\\"${REDACTED}`,
    ],
  ])(
    'reads a JSON value that stops short of a pair right after a quote of its own as open, and goes on with it (review #493 on #1593): %s',
    (_label, text, hidden) => {
      // It ends with a quote of its own (`\"`, `\\\"`), not its close: read as closed there, it
      // went on no further, and kept what follows that pair's value; so did main and v0.70.0.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 3 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'then a pair',
      `"passwordx": "\\\\"token: "tokenValue": "${FAKE}"`,
      `"passwordx": "${REDACTED}"token: "${REDACTED}": "${REDACTED}"`,
    ],
    [
      'then a value that ends with a name',
      `"passwordx":"\\\\"token:="tokenValue":"${FAKE}Secret:"`,
      `"passwordx":"${REDACTED}"token:${REDACTED}"tokenValue":"${REDACTED}"`,
    ],
  ])(
    'closes a JSON value at a quote after two backslashes (review #493 on #1593): %s',
    (_label, text, hidden) => {
      // `\\` is a backslash of the value's own, and the quote after it closes the value. Read as a
      // quote of its own, the value went on past the pair after it and read in that pair's key,
      // which the JSON rule then no longer found (the second kept the key's value).
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 3 });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'then a key a pair can be written in',
      `{"passwordx": "a token: ", "password:k": " ${FAKE}"}`,
      `{"passwordx": "${REDACTED}", "password:${REDACTED}": "${REDACTED}"}`,
      3,
    ],
    [
      'then a value that ends with a name',
      `{"passwordx": "a token: ", "passwordx": "${FAKE}API_TOKEN="}`,
      `{"passwordx": "${REDACTED}", "passwordx": "${REDACTED}"}`,
      2,
    ],
    [
      // The next key as long as the JSON rule reads one (review #493 on 339705af, its P5).
      'then a long key',
      `{"passwordx": "a token: ", "service_${'x'.repeat(50)}_password": "${FAKE}Secret:"}`,
      `{"passwordx": "${REDACTED}", "service_${'x'.repeat(50)}_password": "${REDACTED}"}`,
      2,
    ],
    [
      'then a key of 128 characters',
      `{"passwordx": "a token: ", "service_${'x'.repeat(111)}_password": "${FAKE}Secret:"}`,
      `{"passwordx": "${REDACTED}", "service_${'x'.repeat(111)}_password": "${REDACTED}"}`,
      2,
    ],
    [
      'after a --flag',
      `{"passwordx": "a --token ", "password:k": " ${FAKE}"}`,
      `{"passwordx": "${REDACTED}", "password:${REDACTED}": "${REDACTED}"}`,
      3,
    ],
    [
      'then a member of no secret',
      `{"passwordx": "a token: ", "note": "x", "password:k": " ${FAKE}"}`,
      `{"passwordx": "${REDACTED}", "note": "x", "password:${REDACTED}": "${REDACTED}"}`,
      3,
    ],
    [
      'at the end of an object',
      `{"a": {"passwordx": "a token: " }, "password:k": " ${FAKE}"}`,
      `{"a": {"passwordx": "${REDACTED}" }, "password:${REDACTED}": "${REDACTED}"}`,
      3,
    ],
    [
      'then the next object of an array',
      `[[{"passwordx": "a token: "}],\t[{"password:k": " ${FAKE}"}]]`,
      `[[{"passwordx": "${REDACTED}"}],\t[{"password:${REDACTED}": "${REDACTED}"}]]`,
      3,
    ],
    [
      // Only blanks between them (review #501 on #1593).
      'then the next object after blanks',
      `{"passwordx": "a token: "} {"password:k": " ${FAKE}"}`,
      `{"passwordx": "${REDACTED}"} {"password:${REDACTED}": "${REDACTED}"}`,
      3,
    ],
    [
      'then the next array after blanks',
      `[{"passwordx": "a token: "}] [{"password:k": " ${FAKE}"}]`,
      `[{"passwordx": "${REDACTED}"}] [{"password:${REDACTED}": "${REDACTED}"}]`,
      3,
    ],
    [
      'written in a string',
      `{\\"passwordx\\": \\"a token: \\", \\"password:k\\": \\" ${FAKE}\\"}`,
      `{\\"passwordx\\": \\"${REDACTED}\\", \\"password:${REDACTED}\\": \\"${REDACTED}\\"}`,
      3,
    ],
    [
      'written in a string, then the next object',
      `{\\"passwordx\\": \\"a token: \\"}, {\\"password:k\\": \\" ${FAKE}\\"}`,
      `{\\"passwordx\\": \\"${REDACTED}\\"}, {\\"password:${REDACTED}\\": \\"${REDACTED}\\"}`,
      3,
    ],
    [
      'written in a string, then the next object after blanks',
      `{\\"passwordx\\": \\"a token: \\"} {\\"password:k\\": \\" ${FAKE}\\"}`,
      `{\\"passwordx\\": \\"${REDACTED}\\"} {\\"password:${REDACTED}\\": \\"${REDACTED}\\"}`,
      3,
    ],
    [
      // The next key as long as the JSON rule reads one, written in a string (review #501 on #1593).
      'written in a string, then a long key',
      `{\\"passwordx\\": \\"a token: \\", \\"service_${'x'.repeat(50)}_password\\": \\"${FAKE}\\"}`,
      `{\\"passwordx\\": \\"${REDACTED}\\", \\"service_${'x'.repeat(50)}_password\\": \\"${REDACTED}\\"}`,
      2,
    ],
    [
      'written in a string, then the end of that string',
      `{"log": "{\\"passwordx\\": \\"a token: \\"}", "password:k": " ${FAKE}"}`,
      `{"log": "{\\"passwordx\\": \\"${REDACTED}\\"}", "password:${REDACTED}": "${REDACTED}"}`,
      3,
    ],
    [
      // main and the reading before this one kept the secret; v0.70.0 hid it.
      'written in a string after one a quoted value crossed, then the end of that string',
      `{"log": "{\\"_password\\":\\"password: Secret:'\\",\\"x'passwordx\\":\\" a=${FAKE}API_TOKEN=\\"}"}`,
      `{"log": "{\\"_password\\":\\"${REDACTED}\\":\\"${REDACTED}\\"}"}`,
      4,
    ],
    [
      'written in a string after one a quoted value crossed, then the end of that string and of its line',
      `{"log": "{\\"_password\\":\\"password: Secret:'\\",\\"x'passwordx\\":\\" a=${FAKE}API_TOKEN=\\"}"}\n{"log": "x"}`,
      `{"log": "{\\"_password\\":\\"${REDACTED}\\":\\"${REDACTED}\\"}"}\n{"log": "x"}`,
      4,
    ],
  ])(
    'closes a JSON value short of a pair whose value starts at its closing quote, where JSON goes on (review #501 on #1593): %s',
    (_label, text, hidden, redactedValues) => {
      // The pair's name is a word of the string's, hidden with it. Gone on past that pair, the
      // value read in the next key, which the JSON rule then no longer found; main and v0.70.0 did
      // not read the value together, and kept the key (but the one written in a string, on main).
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues });
      expectFloored(text);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  it.each([
    [
      'after the end of an object',
      `{"passwordx": "a token: "} and ${FAKE}"`,
      `{"passwordx": "${REDACTED}"${REDACTED}"`,
      3,
    ],
    [
      'after a `,`',
      `{"passwordx": "a token: ", and ${FAKE}"}`,
      `{"passwordx": "${REDACTED}"${REDACTED}"${REDACTED}`,
      4,
    ],
    [
      'in what is no key',
      `{"passwordx": "a token: ", "${FAKE}"}`,
      `{"passwordx": "${REDACTED}"${REDACTED}"${REDACTED}"}`,
      3,
    ],
    [
      'a key straight after the end of an object',
      `{"passwordx": "a token: "} "note": "${FAKE}"}`,
      `{"passwordx": "${REDACTED}"${REDACTED}"${REDACTED}"}`,
      4,
    ],
    [
      'the next object straight after the value',
      `{"passwordx": "a token: " {"note": "${FAKE}"}`,
      `{"passwordx": "${REDACTED}"${REDACTED}"${REDACTED}"}`,
      4,
    ],
    [
      'a key with a backslash in it',
      `{"passwordx": "a token: ", "password\\\\k": "${FAKE}"}`,
      `{"passwordx": "${REDACTED}"${REDACTED}"${REDACTED}"}`,
      4,
    ],
    [
      'a key with a backslash in it, written in a string',
      `{\\"passwordx\\": \\"a token: \\", \\"password\\\\\\\\k\\": \\"${FAKE}\\"}`,
      `{\\"passwordx\\": \\"${REDACTED}\\"${REDACTED}\\"${REDACTED}\\"}`,
      4,
    ],
  ])(
    'goes on with a JSON value past a pair whose value starts at its closing quote, where other text follows (review #501 on #1593): %s',
    (_label, text, hidden, redactedValues) => {
      // No JSON goes on there: `token: "} and <密钥>"` may be a pair, as main and v0.70.0 read it.
      // Nor at a key straight after a `}` or an object straight after the value, or at a key with a
      // backslash in it, which the JSON rule does not read: closed there, short of the pair, the
      // string kept the value after that key.
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues });
    },
  );

  it('closes no JSON value short of a pair on the line after it (review #501 on #1593)', () => {
    // A JSON string ends with its line: one stopped there is not closed at a quote of the next
    // line, which would hide the line's end with it; the pair there is read on its own, as main
    // and v0.70.0 read it.
    for (const [text, hidden] of [
      [
        `{"passwordx": "a\ntoken: ", "password:k": " ${FAKE}"}`,
        `{"passwordx": "${REDACTED}\ntoken: "${REDACTED}"password:${REDACTED}": "${REDACTED}"}`,
      ],
      [
        `{"passwordx": "\\"x\n"_password":"}\n{"a": 1}`,
        `{"passwordx": "${REDACTED}\n"_password":"${REDACTED}\n{"a": 1}`,
      ],
    ] as const) {
      expect(readByRules(text).value).toBe(hidden);
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    }
  });

  it('compares the quote a JSON value goes on to with the one of its JSON string (review #501 on #1593)', () => {
    // A JSON value read on past a value left out inside it may stop at a `\"` there while it is a
    // JSON string written in one string: going on from that, it goes on to its next `\"`, not to
    // the quote that closes its string, and kept what follows; so did main and v0.70.0.
    const text = `"passwordx":"\\"password\\":\\""_password":" token:""" ${FAKE}`;
    const hidden = `"passwordx":"${REDACTED}"_password":"${REDACTED}token:"${REDACTED}"${REDACTED}`;
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 4 });
  });

  it('closes a JSON value short of a pair only where it is open at the quote of its JSON string (review #501 on #1593)', () => {
    // Open at a `\"` in it, a JSON value is no string that quote of its JSON string closes: closed
    // there, short of the pair after `token:`, it read `"note"` as the next key and kept the value
    // after it; main and v0.70.0 kept it too.
    const text = `"passwordx":"\\"password\\":\\""_password":" token:", "note": "${FAKE}"`;
    const hidden = `"passwordx":"${REDACTED}"_password":"${REDACTED}token:"${REDACTED}"${REDACTED}`;
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: 4 });
  });
});

describe('a bare value that runs into the next pair other than after `,;&|` (legacy 932)', () => {
  // Legacy 932 listed where a bare value stops only after `,`, `;`, `&` or `|` and the next pair
  // runs into it: an empty value right before it, a `}` or `:` before its name, and text written
  // against its name after a `;`. In the first ones the next pair starts inside the bare value and
  // goes on past it, so the two are read together (legacy 934): the rules alone hide both values,
  // with no floor and no tail check under them. v0.70.0 showed the next value there.
  it.each([
    [
      'an empty value, the next pair right after a `;`',
      `api_key=;password="${FAKE}\\"`,
      `api_key=${REDACTED}"${REDACTED}"`,
      'api_key=',
    ],
    [
      'the same, its quote closed plainly',
      `api_key=;password="${FAKE}" y`,
      `api_key=${REDACTED}"${REDACTED}" y`,
      'api_key=',
    ],
    [
      'a `}` before the next name',
      `token: x}api_key="${FAKE}" y`,
      `token: ${REDACTED}"${REDACTED}" y`,
      'token: ',
    ],
    [
      'a `:` before the next name',
      `token: x:api_key="${FAKE}" y`,
      `token: ${REDACTED}"${REDACTED}" y`,
      'token: ',
    ],
    [
      "a `)` before the next name, its value in '…'",
      `token: x)password='${FAKE}' y`,
      `token: ${REDACTED}'${REDACTED}' y`,
      'token: ',
    ],
  ] as const)('%s', (_label, text, byRules, lineStart) => {
    expect(readOwn(text)).toEqual({ value: byRules, redactedValues: 2 });
    expect(readByRules(text)).toEqual({ value: byRules, redactedValues: 2 });
    // The tail check hides the rest of the line on top: the value after the first name did not
    // close cleanly.
    const scrubbed = scrubSecretValues(text);
    expect(scrubbed.value).toBe(`${lineStart}${REDACTED}`);
    expect(scrubbed.redactedTails).toBe(1);
    expect(scrubSecretValues(scrubbed.value).value).toBe(scrubbed.value);
    expect(fakesIn(released.scrubSecretValues(text).value)).toBe(1);
  });

  it('text written against the next name after a `;`: the rules take it for that name, and the floor and the tail check hide it', () => {
    // Known limit of the rules (review #493 on #1586): a name takes in what is written against it.
    // They read on past a `;` only where it is the value's first character (`a ; first` above);
    // after `x;` the bare value stops, and `ab<FAKE>API_TOKEN` is the next pair's name. Read on
    // there instead, `token=x,api_key="…"` kept the next value. v0.70.0 read on, and as the floor
    // it hides the text; the tail check hides the line from the first value on as well, so
    // nothing that is returned shows it.
    const text = `token=x;ab${FAKE}API_TOKEN="v" y`;
    expect(readOwn(text)).toEqual({
      value: `token=${REDACTED}ab${FAKE}API_TOKEN="${REDACTED}" y`,
      redactedValues: 2,
    });
    expect(fakesIn(readByRules(text).value)).toBe(0);
    expect(fakesIn(scrubSecretValues(text, { tailCheck: false }).value)).toBe(0);
    const scrubbed = scrubSecretValues(text);
    expect(scrubbed.value).toBe(`token=${REDACTED}`);
    expect(scrubbed.redactedTails).toBe(1);
    expectFloored(text);
  });
});

describe('a quoted value closed right against more of its word (legacy 937)', () => {
  // Read to the quote that closed it, a value was its `"…"` or `'…'` alone, and the text written
  // right against that quote was kept, in main, in v0.70.0 and before (`TOKEN="[redacted]"<密钥>`).
  // That text is the rest of the value's word, read as a bare run reads it, to a blank or a quote;
  // the two are written as they stand, each masked.
  it.each([
    ['an empty "…" value', `TOKEN=""${FAKE}""`, `TOKEN="${REDACTED}"${REDACTED}""`, 1],
    ['a "…" value', `TOKEN="x"${FAKE}`, `TOKEN="${REDACTED}"${REDACTED}`, 1],
    ["a '…' value, to a blank", `token='x'${FAKE} y`, `token='${REDACTED}'${REDACTED} y`, 1],
    ['a name', `token: ""${FAKE}`, `token: "${REDACTED}"${REDACTED}`, 1],
    ['a --flag', `--token "x"${FAKE}`, `--token "${REDACTED}"${REDACTED}`, 1],
    ['to a `&`', `password="a"${FAKE}&x=1`, `password="${REDACTED}"${REDACTED}&x=1`, 1],
    ['to the next quote', `password="x"${FAKE}" y`, `password="${REDACTED}"${REDACTED}" y`, 1],
    // A key's quote has at most eight blanks before its `:` (`restOfTheWord`, as `wordToComeAt` in
    // secret-stream.ts holds the cut for): with nine, the quote is no key's (review #493 on #1597).
    [
      'to a quote nine blanks before a `:`',
      `TOKEN=""${FAKE}"         : 1`,
      `TOKEN="${REDACTED}"${REDACTED}"         : 1`,
      1,
    ],
    // The way it was found: the pair inside a `\"…\"` value, whose `\"…` stopped at its quote.
    [
      'inside a `\\"…\\"` value',
      `APIKEY=\\"TOKEN=""${FAKE}""\\"`,
      `APIKEY=\\"${REDACTED}"${REDACTED}"${REDACTED}""\\"`,
      2,
    ],
  ])(
    'hides the rest of the word, which main and v0.70.0 kept: %s',
    (_label, text, hidden, values) => {
      expect(fakesIn(released.scrubSecretValues(text).value)).toBe(1);
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  // Where it reads on no further: past a blank; into a pair's name, that pair read by its own
  // rule; at a `\`, which may start an escape of the string the value is written in (`\n`); and
  // into text up to a key's quote and its `:`, a JSON key, whose value the JSON rule reads.
  it.each([
    ['a blank', `see token="x" ok`, `see token="${REDACTED}" ok`, 1],
    ['a name', `token="x"token=${FAKE}`, `token="${REDACTED}"token=${REDACTED}`, 2],
    [
      'a backslash',
      `{"cmd":"token=\\"x\\"\\nnext"}`,
      `{"cmd":"token=\\"${REDACTED}\\"\\nnext"}`,
      1,
    ],
    [
      'a key',
      `token="x"x,passwordx": "${FAKE}"`,
      `token="${REDACTED}"x,passwordx": "${REDACTED}"`,
      2,
    ],
    [
      "a '…' key",
      `token='x'x,api_key': '${FAKE}'`,
      `token='${REDACTED}'x,api_key': '${REDACTED}'`,
      2,
    ],
    [
      'a JSON key after it',
      `token="x"x,"api_key": "${FAKE}"`,
      `token="${REDACTED}"${REDACTED}"api_key": "${REDACTED}"`,
      2,
    ],
    // What closes a code span or a phrase of Chinese text right after the quote is not read on:
    // read on, the mask took it, and the rest of a message read as code.
    [
      'the backtick that closes a code span',
      `set \`API_TOKEN="${FAKE}"\` first, then \`password='${FAKE}'\`.`,
      `set \`API_TOKEN="${REDACTED}"\` first, then \`password='${REDACTED}'\`.`,
      2,
    ],
    [
      'full-width punctuation',
      `把 API_TOKEN="${FAKE}"，password='${FAKE}'。写进去`,
      `把 API_TOKEN="${REDACTED}"，password='${REDACTED}'。写进去`,
      2,
    ],
  ])('reads on no further than its word: %s', (_label, text, hidden, values) => {
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
    expectFloored(text);
    expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });

  // Each of these reads otherwise with one guard taken away (review #501 on #1597): a JSON string's
  // value has no rest of a word to read, and read with one, the value after it was kept, which
  // main hid; a backslash is in the word, and the rest of it after one was kept; and a value a pair
  // in it crosses goes on past that pair's closing quote only when it is before the value's end.
  it.each([
    [
      "a JSON string's value",
      `"passwordx":"\\"${FAKE} token:e"${FAKE}`,
      `"passwordx":"${REDACTED}`,
      3,
    ],
    ['a backslash in the word', `token="x"a\\b${FAKE}`, `token="${REDACTED}"${REDACTED}`, 1],
    [
      "a pair in it, the word after it up to a `'`",
      `token="token:x"${FAKE}'`,
      `token="${REDACTED}"${REDACTED}'`,
      1,
    ],
  ])('reads the rest of its word only where it is one: %s', (_label, text, hidden, values) => {
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
    expectFloored(text);
    expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });

  it('writes the quote that closed it where it stands, for the JSON rule that reads the text after it', () => {
    // The JSON rule reads the text the name rules rewrote. Written `"[redacted]` for `""x`, one
    // quote for two, the key's opening quote was read as the one that closed the mask, and a key
    // only the JSON rule reads, of more than 64 characters, was kept with its value.
    const key = `service_${'x'.repeat(50)}_password`;
    for (const text of [
      `{"token": ""x"password": "${FAKE}"}`,
      `{"token": ""x"${key}": "${FAKE}"}`,
    ]) {
      const written = text.includes(key) ? key : 'password';
      expect(readByRules(text)).toEqual({
        value: `{"token": "${REDACTED}"${REDACTED}"${written}": "${REDACTED}"}`,
        redactedValues: 2,
      });
    }
  });

  describe('in rows already stored (review #493 on #1597)', () => {
    const stored = (text: string) =>
      readByRules(text, { patterns: STORED_REWRITE_SECRET_PATTERNS });

    // An earlier release hid the quoted part and kept the rest of the word as written
    // (`TOKEN="[redacted]"<密钥>`). The rewrite of stored rows at each upgrade reads that mask
    // again as the value it is, and writes it as the rules write that value now. The rules for
    // what is written from now on read it as before: only rows an earlier release wrote hold it.
    it.each([
      `TOKEN=""${FAKE}""`,
      `TOKEN="x"${FAKE}`,
      `token='x'${FAKE} y`,
      `token: ""${FAKE}`,
      `--token "x"${FAKE}`,
      `password="a"${FAKE}&x=1`,
      `TOKEN="a"b&${FAKE}`,
      `{"token": "x"${FAKE}}`,
      `TOKEN=""${FAKE}"         : 1`,
      `APIKEY=\\"TOKEN=""${FAKE}""\\"`,
    ])('hides the rest of the word an earlier release kept: %s', (text) => {
      const written = released.scrubSecretValues(text).value;
      expect(written).toMatch(/\[redacted\]["']/);
      expect(fakesIn(written)).toBe(1);
      expect(fakesIn(readByRules(written).value)).toBe(1);
      const now = readByRules(text);
      expect(stored(written)).toEqual(now);
      expect(stored(now.value)).toEqual({ value: now.value, redactedValues: 0 });
    });

    // Where the rules read no rest of the word, or read it and wrote it a mask too, a row written
    // from now on is not rewritten again at the next upgrade.
    it.each([
      `see token="x" ok`,
      `token="x"token=${FAKE}`,
      `token="x"x,passwordx": "${FAKE}"`,
      `token='x'x,api_key': '${FAKE}'`,
      `token="x"x,"api_key": "${FAKE}"`,
      `token="x"api_key: ${FAKE}`,
      `set \`API_TOKEN="${FAKE}"\` first`,
      `把 API_TOKEN="${FAKE}"，写进去`,
      `token="x"a&${FAKE}`,
      `TOKEN=""${FAKE}""`,
      `token='x'${FAKE} y`,
    ])('leaves a row written from now on as it is: %s', (text) => {
      const now = readByRules(text).value;
      expect(stored(now)).toEqual({ value: now, redactedValues: 0 });
    });

    // A value closed by a quote a backslash escapes, text right against that quote
    // (`password="a\"b"c`): read to that quote, as main and v0.70.0 read it, the backslash went
    // with it, and what was left read as an earlier release's mask for `password="x"b"c`, whose
    // `b` it kept: that `b` was hidden once more at the next upgrade. Read with its word now, it
    // is written as any word is, and not rewritten (legacy 948). A row an earlier release
    // wrote for it is rewritten once, as before.
    it('leaves a value closed by an escaped quote as it is written now, and rewrites the row an earlier release wrote once', () => {
      const text = `password="a\\"b"c ok`;
      const now = readByRules(text).value;
      expect(now).toBe(`password="${REDACTED}"${REDACTED} ok`);
      expect(stored(now)).toEqual({ value: now, redactedValues: 0 });
      const written = released.scrubSecretValues(text).value;
      expect(written).toBe(`password="${REDACTED}"b"c ok`);
      const once = `password="${REDACTED}"${REDACTED}"c ok`;
      expect(stored(written)).toEqual({ value: once, redactedValues: 1 });
      expect(stored(once)).toEqual({ value: once, redactedValues: 0 });
    });
  });
});

describe('a value with an escaped quote closed right against more of its word (legacy 948)', () => {
  const stored = (text: string) => readByRules(text, { patterns: STORED_REWRITE_SECRET_PATTERNS });

  // A `\"…\"` value, a `"…"` one with `\"` in it, and one closed by a quote a backslash escapes:
  // read to that quote and no further, the text written right against it was kept, in main, in
  // v0.70.0 and before. It is the rest of the value's word, read as after a `"…"` or `'…'` value
  // (legacy 937), and written the same way: the quoted part and the word each masked, the quotes
  // where they stand. A row written so is not rewritten at the next upgrade.
  it.each([
    [
      'the pair inside a `\\"…\\"` value, in JSON text',
      `{"cmd":"APIKEY=\\"TOKEN=\\"\\"${FAKE}\\"\\"\\""}`,
      `{"cmd":"APIKEY=\\"${REDACTED}\\"\\"${REDACTED}\\"\\"\\""}`,
      2,
    ],
    ['a `\\"…\\"` value', `token=\\"x\\"${FAKE} y`, `token=\\"${REDACTED}\\"${REDACTED} y`, 1],
    [
      'a `\\\\\\"…\\\\\\"` value',
      `token=\\\\\\"x\\\\\\"${FAKE} y`,
      `token=\\\\\\"${REDACTED}\\\\\\"${REDACTED} y`,
      1,
    ],
    [
      'a `\\"` in a "…" value',
      `password="a\\"b"${FAKE} y`,
      `password="${REDACTED}"${REDACTED} y`,
      1,
    ],
    [
      'an escaped backslash before the quote',
      `token="a\\\\"${FAKE} y`,
      `token="${REDACTED}"${REDACTED} y`,
      1,
    ],
    [
      'a "…" value closed by an escaped quote',
      `password="a\\"${FAKE} y`,
      `password="${REDACTED}"${REDACTED} y`,
      1,
    ],
    [
      "a '…' value closed by a quote after a backslash",
      `password: '\\'a${FAKE} y`,
      `password: '${REDACTED}'${REDACTED} y`,
      1,
    ],
    [
      'a `\\"` in a "…" value a pair crosses, its quote kept where that pair leaves off',
      `api_key='password="a\\"b'"${FAKE}`,
      `api_key='${REDACTED}'"${REDACTED}`,
      2,
    ],
    [
      'a key written in a "…" value with an escaped quote, its value ending inside it',
      `token="\\"api_key\\": x"${FAKE} y`,
      `token="${REDACTED}"${REDACTED} y`,
      1,
    ],
    [
      "a secret's name and an escaped quote, the closing quote right after it",
      `api_key: "apikey:\\""${FAKE} y`,
      `api_key: "${REDACTED}"${REDACTED} y`,
      1,
    ],
    [
      'a key written in a "…" value with an escaped quote, its own value a "…" one',
      `I_TOKEN="x.api_key\\"\t:\t"${FAKE} ,k: v`,
      `I_TOKEN="${REDACTED}"${REDACTED} ,k: v`,
      1,
    ],
    [
      'a key written in a "…" value with an escaped quote, its own "…" value with a blank in it',
      `my.token="secret\\"  :"${FAKE} y";`,
      `my.token="${REDACTED}"${REDACTED} y";`,
      1,
    ],
    [
      'a key written in a "…" value with an escaped quote, its `\\"…\\"` value with a blank in it',
      `password="\\"api_key\\": \\"a b\\""${FAKE} y`,
      `password="${REDACTED}"${REDACTED} y`,
      1,
    ],
    [
      'a key written with an escaped quote before the first one, its value with a blank in it',
      `token="x api_key\\"=\\"a b\\""${FAKE} y`,
      `token="${REDACTED}"${REDACTED} y`,
      1,
    ],
    [
      'a name right after a backslash, past the first escaped quote',
      `token:"\\"x\\token:e"${FAKE} y`,
      `token:"${REDACTED}"${REDACTED} y`,
      1,
    ],
    [
      'a key written in a "…" value with an escaped quote, its `\\"…\\"` value with no blank in it',
      `password="\\"api_key\\":\\"ab\\""${FAKE} y`,
      `password="${REDACTED}"${REDACTED} y`,
      1,
    ],
    [
      'a `\\\\\\"…\\\\\\"` value a JSON string crosses, what is left of its quote kept',
      `"api_key": "token=\\\\\\"a\\\\\\"${FAKE}`,
      `"api_key": "${REDACTED}"${REDACTED}\\"${REDACTED}`,
      2,
    ],
  ])(
    'hides the rest of the word, which main and v0.70.0 kept: %s',
    (_label, text, hidden, values) => {
      expect(fakesIn(released.scrubSecretValues(text).value)).toBe(1);
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
      expect(stored(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  // Where it reads on no further after a `\"`: as after a `"` (`restOfTheWord`), a key's escaped
  // quote and its `:` after the text (`token=\"x\"x,passwordx\": …`), whose own pair is read by its
  // rule, and what may follow a value.
  it.each([
    [
      'a key',
      `token=\\"x\\"x,passwordx\\": \\"${FAKE}\\"`,
      `token=\\"${REDACTED}\\"x,passwordx\\": \\"${REDACTED}\\"`,
      2,
    ],
    ['a `,`', `token=\\"x\\",x`, `token=\\"${REDACTED}\\",x`, 1],
  ])('reads on no further than its word: %s', (_label, text, hidden, values) => {
    expect(readByRules(text)).toEqual({ value: hidden, redactedValues: values });
    expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });

  // After a `"…"` or `'…'` value, the backslashes of its word are read two at a time, as main reads
  // them; a run is read whole only after a `\"…\"` one (`moreOfTheEscapedWord`; review #493 on #1600).
  it('reads the backslashes of the word after a "…" value as main reads them', () => {
    const hidden = `TOKEN="${REDACTED}"${REDACTED}\\"& y`;
    expect(readByRules(`TOKEN=""C:\\\\\\"& y`)).toEqual({ value: hidden, redactedValues: 1 });
    expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });

  // Read on to a blank, the value ends where a value inside it, not closed, stopped before blanks
  // and the next pair. Read to its quote, that value had crossed it and gone on past that pair
  // (`readTogether`), which it now does from where the value ends: read on no further, the pair
  // after the blanks was read on its own, and the rest of what main hid was kept.
  it.each([
    [
      'a `\\"…` value inside it',
      `{password:\\"x--apikey='${FAKE}, api_key: \\"a --apikey="\\""\\"${FAKE}""\\"|`,
      `{password:\\"${REDACTED}\\"${REDACTED} --apikey="${REDACTED}"${REDACTED}\\"|`,
      3,
    ],
    [
      'a name after a "…" value closed by an escaped quote',
      `run APIKEY="api_key: '${FAKE}':token=\\"a token=""\\"${FAKE}" : `,
      `run APIKEY="${REDACTED}"${REDACTED} token="${REDACTED}"${REDACTED}`,
      3,
    ],
  ])(
    'goes on past the next pair as the value inside it does: %s',
    (_label, text, hidden, values) => {
      expect(fakesIn(released.scrubSecretValues(text).value)).toBeGreaterThan(0);
      expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
      expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
    },
  );

  // Where reading on would cross a pair no more: read to the first `"` or its own quote, as main
  // reads it, a pair crosses the value there, and both are hidden, as in main. A `"…"` value with a
  // next pair inside it (`NEXT_SECRET_PAIR`) that `QUOTED` reads past, whose `'…'` value holds the
  // closing quote, read on to the end of its word, was crossed by no such pair (`quotedValue`); a
  // `"…\"` read on, its word closed short of no pair (`closedShortOfAPair`); and a `'…'` value
  // closed by its own quote, where one inside it stopped, reads no pair after it as inside that one
  // (`endsWhereALeftOutValueStopped`). Each kept what main hid, found by the generators. So too
  // with a backslash right before that pair's name, read as an escape with it (`\password=…`), and
  // a run of backslashes the word stopped in, which left a quote that closed the JSON string it is
  // written in, though not an even run of them before a quote, read whole as main reads it; and
  // with a secret's name past the first `\"` in it, where main closed it (review #501 on #1600).
  // After a `"…"` or `'…'` value a run is read two at a time, as main reads it: read whole, an odd
  // one ended in a `\\\"` that closed the value around it (review #493 on #1600).
  it.each([
    [
      "a pair inside it, its '…' value holding the closing quote",
      `apikey="TOKEN='\\"'"x'${FAKE}`,
      `apikey="${REDACTED}"'${REDACTED}`,
      2,
    ],
    [
      "a pair inside it, its '…' value holding the closing quote, then a quote",
      `token:"password='\\"'"n'${FAKE}`,
      `token:"${REDACTED}"'${REDACTED}`,
      2,
    ],
    [
      'a pair right after a word closed by an escaped quote',
      `--passwd "\\"a,TOKEN='"TOKEN:'"'${FAKE}`,
      `--passwd "${REDACTED}"${REDACTED}TOKEN='${REDACTED}'${REDACTED}'${REDACTED}`,
      3,
    ],
    [
      "a pair after a '…' value closed where a value inside it stopped",
      `apikey:'token=\\"' password:'TOKEN="'\\"'${FAKE}`,
      `apikey:'${REDACTED}' password:'${REDACTED}'${REDACTED}"${REDACTED}`,
      4,
    ],
    [
      "a pair inside it right after a backslash, its '…' value holding the closing quote",
      `token:"\\password='\\"'"n'${FAKE}`,
      `token:"${REDACTED}"'${REDACTED}`,
      2,
    ],
    [
      'a pair inside it right after a backslash in a path',
      `apikey="C:\\TOKEN='\\"'"x'${FAKE} y`,
      `apikey="${REDACTED}"'${REDACTED}`,
      2,
    ],
    [
      'a run of backslashes more of the word is written up to, two strings deep',
      `\\"password\\":\\"APIKEY=TOKEN=\\\\\\"\\\\\\"y\\\\\\"${FAKE}`,
      `\\"password\\":\\"${REDACTED}`,
      2,
    ],
    [
      'an even run of backslashes more of the word is written up to, then a quote',
      `"password":\\"'}my.token="--token "x\\\\",${FAKE}', y`,
      `"password":\\"${REDACTED}my.token="${REDACTED}"${REDACTED}`,
      2,
    ],
    [
      'an even run of backslashes after an empty value, then a quote',
      `api_key = \\"x', --password=""C:\\\\"' "${FAKE}.`,
      `api_key = \\"${REDACTED} --password="${REDACTED}"${REDACTED}`,
      2,
    ],
    [
      "an odd run of backslashes after a '…' value, before a quote",
      `{"cmd": "--passwd \\\\\\"TOKEN='\\\\\\\\\\\\\\"'x\\\\\\\\\\\\\\"'${FAKE} y"}`,
      `{"cmd": "--passwd \\\\\\"${REDACTED}\\\\\\"'${REDACTED}`,
      2,
    ],
    [
      "an odd run of backslashes after a '…' value, two strings deep",
      `{"log": "{\\"cmd\\": \\"token: \\\\\\"TOKEN='\\\\\\\\\\\\\\"'x\\\\\\\\\\\\\\"'${FAKE} y\\"}"}`,
      `{"log": "{\\"cmd\\": \\"token: \\\\\\"${REDACTED}\\\\\\"'${REDACTED}`,
      2,
    ],
    [
      "an odd run of backslashes after a '…' value, before a '&'",
      `{"log": "{\\"cmd\\": \\"--passwd \\\\\\"TOKEN='\\\\\\\\\\\\\\"'x\\\\\\\\\\\\\\"&${FAKE}'\\"}"}`,
      `{"log": "{\\"cmd\\": \\"--passwd \\\\\\"${REDACTED}\\\\\\"'${REDACTED}`,
      2,
    ],
    [
      'a key written with an escaped quote, its value with a blank in it',
      `token: "a b\\"'x.api_key\\" = \\"x y token: x' \\"TOKEN\\" = "note: ${FAKE} token: x"\\"}`,
      `token: "${REDACTED}"'x.api_key\\" = \\"${REDACTED}token: ${REDACTED}\\"}`,
      3,
    ],
    [
      'a key written with an escaped quote at the start, its value with a blank in it',
      `token:"\\"apikey\\"=\\" token:="e ${FAKE}`,
      `token:"${REDACTED}"apikey\\"=\\"${REDACTED}token:${REDACTED}`,
      3,
    ],
    [
      'a key written with an escaped quote, its `\\"…\\"` value closed by an escaped quote',
      `token:"\\"apikey\\"=\\" token:N\\""x ${FAKE}`,
      `token:"${REDACTED}"apikey\\"=\\"${REDACTED}token:${REDACTED}`,
      3,
    ],
    [
      'a key written with an escaped quote, its `\\"…\\"` value closed by two escaped quotes',
      `token:"\\"apikey\\"=\\" token:N\\"\\""x ${FAKE}`,
      `token:"${REDACTED}"apikey\\"=\\"${REDACTED}token:${REDACTED}`,
      3,
    ],
    [
      'a name past an escaped quote, its bare value run into the closing quote',
      `token:"\\"apikey,\\"=\\" token:="e ${FAKE}`,
      `token:"${REDACTED}"apikey,\\"=\\"${REDACTED}token:${REDACTED}`,
      3,
    ],
    [
      'a name past an escaped quote, its bare value with an escape in it',
      `token:"\\"apikey\\"=\\" token:N\\'"x ${FAKE}`,
      `token:"${REDACTED}"apikey\\"=\\"${REDACTED}token:${REDACTED}`,
      3,
    ],
    [
      'a `--flag` past an escaped quote, its value with a blank in it',
      `api_key: "\\"secretx\\": \\"a --token x y"x ${FAKE}`,
      `api_key: "${REDACTED}"secretx\\": \\"${REDACTED}--token ${REDACTED}`,
      3,
    ],
    [
      'a key written with an escaped quote, two strings deep',
      `"token": "x\\"api-key\\" = \\"note: y token: x, "TOKEN\\""x ${FAKE}\\"\\": 1`,
      `"token": "${REDACTED}"api-key\\" = \\"${REDACTED}token: ${REDACTED}`,
      3,
    ],
    [
      'a pair right after a backslash past the first escaped quote (review #493 on #1600)',
      `token: " api_key=\\\\\\"C:\\TOKEN='\\"'"x'\\\\\\"x${FAKE} y`,
      `token: "${REDACTED}"${REDACTED}TOKEN='${REDACTED}'${REDACTED}`,
      3,
    ],
  ])('hides what main hides where a pair crosses it: %s', (_label, text, hidden, values) => {
    expect(fakesIn(released.scrubSecretValues(text).value)).toBe(1);
    expect(readOwn(text)).toEqual({ value: hidden, redactedValues: values });
    expect(fakesIn(readByRules(text).value)).toBe(0);
    expect(readByRules(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });

  // An earlier release wrote `TOKEN=\"[redacted]\"<密钥>` for such a value: the rewrite of stored
  // rows reads that mask again with the rest of its word, as it does `"[redacted]"<密钥>` (legacy 937).
  it.each([
    [`TOKEN=\\"x\\"${FAKE}`, `TOKEN=\\"${REDACTED}\\"${REDACTED}`],
    [`TOKEN=\\\\\\"x\\\\\\"${FAKE} y`, `TOKEN=\\\\\\"${REDACTED}\\\\\\"${REDACTED} y`],
    [
      `TOKEN=\\\\\\\\\\"x\\\\\\\\\\"${FAKE} y`,
      `TOKEN=\\\\\\\\\\"${REDACTED}\\\\\\\\\\"${REDACTED} y`,
    ],
    [
      `TOKEN=\\\\\\\\\\\\\\"x\\\\\\\\\\\\\\"${FAKE} y`,
      `TOKEN=\\\\\\\\\\\\\\"${REDACTED}\\\\\\\\\\\\\\"${REDACTED} y`,
    ],
    [
      `{"cmd":"TOKEN=\\\\\\\\\\"x\\\\\\\\\\"${FAKE} y"}`,
      `{"cmd":"TOKEN=\\\\\\\\\\"${REDACTED}\\\\\\\\\\"${REDACTED} y"}`,
    ],
  ])('hides the rest of the word an earlier release kept: %s', (text, hidden) => {
    const written = released.scrubSecretValues(text).value;
    expect(fakesIn(written)).toBe(1);
    expect(fakesIn(readByRules(written).value)).toBe(1);
    expect(stored(written)).toEqual({ value: hidden, redactedValues: 1 });
    expect(stored(hidden)).toEqual({ value: hidden, redactedValues: 0 });
  });
});

describe('v0.70.0 read under every text: a floor (legacy 939)', () => {
  const TAB = '\t';
  const CROSSING = `token:token:"password:k"${TAB}:"a''${FAKE}"`;

  // What the rules here read alone, what v0.70.0 read, and what is returned: what either hid. A
  // stretch only v0.70.0 hid counts one value more; one with a mask of the rules here in it counts
  // as that mask's value did.
  it.each([
    [
      'a secret key the rules here read as a value, and v0.70.0 the value after it',
      CROSSING,
      `token:${REDACTED}"${REDACTED}"${TAB}:"a''${FAKE}"`,
      `token:${REDACTED}"password:${REDACTED}"${TAB}:"${REDACTED}"`,
      { value: `token:${REDACTED}"${REDACTED}"${TAB}:"${REDACTED}"`, redactedValues: 3 },
    ],
    [
      'the text after a quoted value, which v0.70.0 read on past its quote',
      String.raw`.--token=\" : .'token' = '\\"x${FAKE}"}password=',${FAKE}"|`,
      String.raw`.--token=\"${REDACTED}'token' = '${REDACTED}',${FAKE}"|`,
      String.raw`.--token=\"${REDACTED}"|`,
      { value: String.raw`.--token=\"${REDACTED}"|`, redactedValues: 2 },
    ],
    [
      'each hiding what the other shows, side by side',
      'token=x,password: "note": ',
      `token=${REDACTED}password: "${REDACTED}": `,
      `token=${REDACTED} "note": `,
      { value: `token=${REDACTED} "${REDACTED}": `, redactedValues: 2 },
    ],
  ])('%s', (_label, text, own, old, floored) => {
    expect(readOwn(text).value).toBe(own);
    expect(released.scrubSecretValues(text).value).toBe(old);
    expect(readByRules(text)).toEqual(floored);
  });

  it('is under both lists v0.70.0 had, wherever they read', () => {
    const floored = readByRules(CROSSING);
    expect(floored.value).not.toContain(FAKE);
    expect(scrubSecretValues(CROSSING, { patterns: STORED_REWRITE_SECRET_PATTERNS })).toEqual(
      floored,
    );
    // The walk reads each string as `scrubSecretValues` does: the floor, then the tail check.
    const composed = scrubSecretValues(CROSSING);
    expect(redactSecrets({ note: CROSSING })).toEqual({
      ...composed,
      value: { note: composed.value },
      omitted: false,
    });
  });

  it('is under no list of a caller’s own: a copy of either list reads as the rules here do', () => {
    expect(scrubSecretValues(CROSSING, { patterns: [...SECRET_VALUE_PATTERNS] }).value).toContain(
      FAKE,
    );
    expect(
      scrubSecretValues(CROSSING, { patterns: [...STORED_REWRITE_SECRET_PATTERNS] }).value,
    ).toContain(FAKE);
  });

  it('needs none under the high-confidence list, which reads as v0.70.0’s did', () => {
    for (const text of [
      CROSSING,
      `Authorization: Bearer ${FAKE}`,
      `Authorization: token ${FAKE}`,
      `curl -H "Authorization: Basic ${Buffer.from('user:pass').toString('base64')}"`,
      `handle ${HANDLE} key ${PLATFORM_KEY} url https://user:${FAKE}@example.invalid/`,
      `${PLATFORM_API_KEY_PREFIX}${PLATFORM_KEY}`,
    ]) {
      expect(scrubSecretValues(text, { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS })).toEqual(
        released.scrubSecretValues(text, { patterns: released.HIGH_CONFIDENCE_SECRET_PATTERNS }),
      );
    }
  });

  it('shows nothing either reading hid, on texts drawn at random; where v0.70.0 hid nothing more, is the rules’ own reading', () => {
    // mulberry32, as the stream's random cuts are drawn.
    let seed = 939;
    const random = (below: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * below);
    };
    const pick = <T>(list: readonly T[]): T => list[random(list.length)] as T;
    const B = '\\';
    const NAMES = ['token:', 'token=', 'password: ', 'API_TOKEN=', '--token ', 'api_key = '];
    const QUOTES = ['', '"', "'", `${B}"`];
    const KEYS = ['password', 'password:k', 'note', 'passwordx', 'x,passwordx', 'a=passwordx'];
    const VALUES = ['', 'a', "a''", 'x', 'a token: x', ' token:x', 'note: '];
    const TAILS = ['', '"', ' y', `${B}"`, 'myToken": 1', '"}', ',', `, "password": "${FAKE}"`];
    const draw = (): string => {
      let text = '';
      for (let part = 1 + random(2); part > 0; part -= 1) {
        text += pick([...NAMES, 'x.secret=', '"api_key": ', 'note: ', '']) + pick(QUOTES);
        text += `${pick(['', 'x', 'a '])}"${pick(KEYS)}"${pick([':', ': ', ' : ', `${TAB}:`])}`;
        text += pick(QUOTES) + pick(VALUES) + pick(QUOTES) + FAKE + pick(TAILS);
      }
      return text;
    };
    const wrong: string[] = [];
    let readPastTheRules = 0;
    for (let round = 0; round < 4_000; round += 1) {
      const text = draw();
      const own = readOwn(text);
      const old = released.scrubSecretValues(text);
      const floored = readByRules(text);
      if (old.value === text || old.value === own.value) {
        if (floored.value !== own.value || floored.redactedValues !== own.redactedValues) {
          wrong.push(JSON.stringify(text));
        }
        continue;
      }
      if (floored.value !== own.value) readPastTheRules += 1;
      const shown = fakesIn(floored.value);
      if (
        shown > fakesIn(own.value) ||
        shown > fakesIn(old.value) ||
        floored.redactedValues < own.redactedValues
      ) {
        wrong.push(JSON.stringify(text));
      }
    }
    expect(wrong).toEqual([]);
    // Not a property of nothing: v0.70.0 read some of them past what the rules here hide.
    expect(readPastTheRules).toBeGreaterThanOrEqual(10);
  });

  it('places the text a replacement keeps where it came from, between its masks', () => {
    const MASK = { at: -1, length: REDACTED.length };
    expect(placeIn('x,password:', REDACTED)).toEqual([MASK]);
    expect(placeIn('token: "abc" more', `token: "${REDACTED}" more`)).toEqual([
      { at: 0, length: 8 },
      MASK,
      { at: 11, length: 6 },
    ]);
    expect(placeIn('a"b"c', `${REDACTED}"${REDACTED}"${REDACTED}`)).toEqual([
      MASK,
      { at: 1, length: 1 },
      MASK,
      { at: 3, length: 1 },
      MASK,
    ]);
  });

  // What no rule here writes yet: a replacement that is not the text it replaced, in order,
  // between its masks. Only what it starts and ends with as that text does is placed; the rest is
  // written (`at` -2).
  it('places only the ends of a replacement that is not its text in order', () => {
    // Its last part would start inside its first.
    expect(placeIn('ab', `ab${REDACTED}b`)).toEqual([
      { at: 0, length: 2 },
      { at: -2, length: REDACTED.length + 1 },
    ]);
    expect(placeIn('abc', 'xbc')).toEqual([
      { at: -2, length: 1 },
      { at: 1, length: 2 },
    ]);
    // Text dropped, with no mask written for it.
    expect(placeIn('a-b', 'ab')).toEqual([
      { at: 0, length: 1 },
      { at: 2, length: 1 },
    ]);
  });

  const rule = (pattern: RegExp, replacement: string) => ({ pattern, redact: () => replacement });

  it('hides what a reading wrote that is not the text it replaced, though v0.70.0 hid nothing more', () => {
    expect(
      withFloor('abc z', [rule(/abc/g, 'cba'), rule(/z/g, REDACTED)], [rule(/z/g, REDACTED)], 0),
    ).toEqual({ value: `${REDACTED} ${REDACTED}`, redactedValues: 3 });
  });

  // Where a stream must not cut: each of v0.70.0's matches, where it lies in the text as given,
  // one that reads over what an earlier pass wrote on to the end of what that pass replaced.
  it('finds where each match v0.70.0 reads lies in the text, over what an earlier one wrote', () => {
    const token = `ghp_${FAKE}`;
    expect(floorReadSpans(`secret==${token}`)).toEqual([
      { start: 8, end: 8 + token.length },
      { start: 0, end: 8 + token.length },
    ]);
  });

  it('keeps apart two stretches a reading kept, with text it dropped between them', () => {
    expect(withFloor('xa-by', [rule(/a-b/g, 'ab')], [rule(/b/g, REDACTED)], 0)).toEqual({
      value: `xa${REDACTED}y`,
      redactedValues: 2,
    });
  });
});

describe('the floor leaves out only what it names (legacy 906 step 2, coordinator 2026-11-28)', () => {
  // Each exception is a decision of its own: one added here, or a rule left out of a floor another
  // way, turns this red, and the change to it is in the diff a review reads.
  it("names one exception: v0.70.0's bare shape of a platform API key minted before the prefix", () => {
    expect(FLOOR_EXCEPTIONS).toHaveLength(1);
    expect(released.PLATFORM_KEY_SHAPE_PATTERNS).toHaveLength(1);
    expect(FLOOR_EXCEPTIONS[0]).toBe(released.PLATFORM_KEY_SHAPE_PATTERNS[0]);
  });

  it.each([
    ['SECRET_VALUE_PATTERNS', SECRET_VALUE_PATTERNS, released.SECRET_VALUE_PATTERNS, 1],
    [
      'STORED_REWRITE_SECRET_PATTERNS',
      STORED_REWRITE_SECRET_PATTERNS,
      released.STORED_REWRITE_SECRET_PATTERNS,
      0,
    ],
  ] as const)("reads %s with v0.70.0's list in order, less only that", (_n, own, then, left) => {
    const floor = floorOf(own);
    expect(floor).toBeDefined();
    const kept = then.filter((p) => floor?.includes(p));
    expect(floor).toHaveLength(kept.length);
    floor?.forEach((p, at) => expect(p).toBe(kept[at]));
    const out = then.filter((p) => !floor?.includes(p));
    expect(out).toHaveLength(left);
    for (const p of out) expect(p).toBe(FLOOR_EXCEPTIONS[0]);
  });

  it("has no floor for a list of a caller's own", () => {
    expect(floorOf(HIGH_CONFIDENCE_SECRET_PATTERNS)).toBeUndefined();
    expect(floorOf([...SECRET_VALUE_PATTERNS])).toBeUndefined();
  });

  it("so a key's bare shape v0.70.0 hid is kept, and the rest of what it hid is hidden", () => {
    const text = `digest ${PLATFORM_KEY}; PGPASSWORD=${FAKE}`;
    expect(released.scrubSecretValues(text).value).toBe(
      `digest ${REDACTED}; PGPASSWORD=${REDACTED}`,
    );
    expect(scrubSecretValues(text)).toEqual({
      value: `digest ${PLATFORM_KEY}; PGPASSWORD=${REDACTED}`,
      redactedValues: 1,
    });
    expect(floorReadSpans(`digest ${PLATFORM_KEY}`)).toEqual([]);
  });
});

describe('repairSplitQuotedMasks — a \\"…\\" value an earlier release split, stored', () => {
  /** What the value patterns wrote before they read `\\"…\\"` as one value: the `\\` alone hidden. */
  const split = (text: string) => text.replace(/\\"([^"]*)\\"/, `${REDACTED}"$1\\"`);

  it.each([
    ['an env line', `export API_TOKEN=\\"${FAKE} x\\" && run`],
    ['a YAML key', `command: "password: \\"${FAKE}\\""`],
    ['a header, no space', `-H X-Api-Key:\\"${FAKE}\\"`],
    ['a --password flag', `run --password \\"${FAKE}\\" now`],
    ['a tab', `password:\t\\"${FAKE}\\"`],
    ['in JSON text', JSON.stringify({ stdout: `a\nAPI_TOKEN="${FAKE}" b` })],
  ])('writes it as the value patterns write it now, once: %s', (_label, text) => {
    const stored = split(text);
    expect(stored).toContain(`${REDACTED}"${FAKE}`);
    const now = scrubSecretValues(text).value;
    expect(repairSplitQuotedMasks(stored)).toEqual({ value: now, redactedValues: 1 });
    expect(repairSplitQuotedMasks(now)).toEqual({ value: now, redactedValues: 0 });
  });

  it('writes a value written inside a string twice over with its own run (review #501 on #1575)', () => {
    // As written before: the bare run took the whole opening `\\\\\\"`.
    const text = `"cmd": "export API_TOKEN=\\\\\\"${FAKE} x\\\\\\" && run"`;
    const now = `"cmd": "export API_TOKEN=\\\\\\"${REDACTED}\\\\\\" && run"`;
    expect(scrubSecretValues(text).value).toBe(now);
    expect(
      repairSplitQuotedMasks(`"cmd": "export API_TOKEN=${REDACTED}"${FAKE} x\\\\\\" && run"`),
    ).toEqual({ value: now, redactedValues: 1 });
    expect(repairSplitQuotedMasks(now)).toEqual({ value: now, redactedValues: 0 });
  });

  it('leaves the mask written whole alone, a quote before it (review #493, #501 on #1573)', () => {
    for (const text of [
      `TOKEN="${REDACTED}" and later \\"x\\"`,
      `[INFO] password="${REDACTED}" msg=\\"x\\"`,
      `{"a":"${REDACTED}","note":"say \\"hi\\""}`,
      `["${REDACTED}",1,"a\\"b"]`,
      // A line break between: the value was quoted to the next \" on its line.
      `export TOKEN=${REDACTED}"\nrun \\"done\\"`,
      // A separator before the mask, and then (review #501 on #1573): a quote that is not
      // escaped; the end of the text; a line break before the \".
      `{"a":"password: ${REDACTED}","note":"say \\"hi\\""}`,
      `{"a":"password: ${REDACTED}"}`,
      `{"a":"password: ${REDACTED}"}\nlog \\"x\\"`,
      `password: ${REDACTED}" and "later" \\"x\\"`,
    ]) {
      expect(repairSplitQuotedMasks(text)).toEqual({ value: text, redactedValues: 0 });
    }
  });

  // The text up to the next \" is taken for the value. The value patterns still write this one,
  // and the stored rewrite runs at each upgrade: a row written from now on is rewritten once too.
  it('cannot tell a bare value cut by a quote, a \\" later on its line, from a split one: rewritten once', () => {
    const text = `-e "PW_TOKEN=${FAKE}" img \\"x\\"`;
    const written = `-e "PW_TOKEN=${REDACTED}" img \\"x\\"`;
    const rewritten = `-e "PW_TOKEN=\\"${REDACTED}\\"x\\"`;
    expect(readByRules(text)).toEqual({ value: written, redactedValues: 1 });
    expect(repairSplitQuotedMasks(written)).toEqual({ value: rewritten, redactedValues: 1 });
    expect(repairSplitQuotedMasks(rewritten)).toEqual({ value: rewritten, redactedValues: 0 });
    expect(readByRules(rewritten)).toEqual({ value: rewritten, redactedValues: 0 });
  });

  // Review #501 on #1575: the bare run took the \ of the \" that closes the string, and wrote
  // `[redacted]"`. It no longer does, so only rows stored before are read wrong, once.
  it('writes a name and its bare value inside \\"…\\" with its \\" kept, which it leaves', () => {
    const text = `docker run -e \\"API_TOKEN=${FAKE}\\" -e \\"DEBUG=1\\" img`;
    const written = `docker run -e \\"API_TOKEN=${REDACTED}\\" -e \\"DEBUG=1\\" img`;
    expect(scrubSecretValues(text)).toEqual({ value: written, redactedValues: 1 });
    expect(repairSplitQuotedMasks(written)).toEqual({ value: written, redactedValues: 0 });
    const stored = `docker run -e \\"API_TOKEN=${REDACTED}" -e \\"DEBUG=1\\" img`;
    const rewritten = `docker run -e \\"API_TOKEN=\\"${REDACTED}\\"DEBUG=1\\" img`;
    expect(repairSplitQuotedMasks(stored)).toEqual({ value: rewritten, redactedValues: 1 });
    expect(repairSplitQuotedMasks(rewritten)).toEqual({ value: rewritten, redactedValues: 0 });
  });

  it.each([
    ['masks and quotes', `${`=${REDACTED}"x`.repeat(15_000)}`],
    ['a mask, then text', `=${REDACTED}"${'x'.repeat(200_000)}`],
    ['split masks', `${`=${REDACTED}"x\\" `.repeat(12_000)}`],
    ['a long run of backslashes', `=${REDACTED}"${'\\'.repeat(199_999)}"`],
  ])('%s × 200 KB within 1 s', (_name, text) => {
    repairSplitQuotedMasks(text.slice(0, 1_000));
    const started = performance.now();
    repairSplitQuotedMasks(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('HIGH_CONFIDENCE_SECRET_PATTERNS — a credential itself, never text about one', () => {
  const certain = (text: string) =>
    redactSecrets(text, { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS });
  /** A `Basic` value, built at run time from the synthetic `FAKE`. */
  const BASIC = Buffer.from(`ops:${FAKE}`).toString('base64');

  it.each([
    ['a JWT', `token ${HANDLE}`, `token ${REDACTED}`],
    ['a vendor key', `key sk-ant-${FAKE}`, `key ${REDACTED}`],
    [
      'a literal Bearer token',
      `Authorization: Bearer ${FAKE}`,
      `Authorization: Bearer ${REDACTED}`,
    ],
    [
      'a URL’s literal password',
      `postgres://ops:${FAKE}@db/app`,
      `postgres://ops:${REDACTED}@db/app`,
    ],
    [
      'a PEM private key',
      `-----BEGIN PRIVATE KEY-----\n${FAKE}\n-----END PRIVATE KEY-----`,
      REDACTED,
    ],
    ['a Basic user:password', `Authorization: Basic ${BASIC}`, `Authorization: Basic ${REDACTED}`],
    ['a bare Basic user:password', `Basic ${BASIC}`, `Basic ${REDACTED}`],
    [
      'the token scheme of an Authorization header',
      `Authorization: token ${FAKE}`,
      `Authorization: token ${REDACTED}`,
    ],
  ])('replaces %s — as the full pattern set does', (_label, text, expected) => {
    expect(certain(text)).toMatchObject({ value: expected, redactedValues: 1 });
    expect(scrubSecretValues(text).redactedValues).toBe(1);
  });

  it.each([
    '{app="api"} |= "Authorization: failed"',
    'level=error msg="invalid token=expired"',
    'curl -H "Authorization: Bearer $TOKEN" https://api.example.invalid',
    'curl -H "Authorization: Bearer ${TOKEN}" https://api.example.invalid',
    'mysql --password=$MYSQL_PWD -h db',
    'postgres://ops:$PGPASS@db/app',
    'postgres://ops:${PGPASS}@db/app',
    'WWW-Authenticate: Bearer authentication_failed_for_user',
    'Authorization: token ****',
    'WWW-Authenticate: Basic realm="api"',
    'msg="Basic auth failed for user=bob"',
    `invalid token ${FAKE}`,
    `Basic ${FAKE}`,
    `PGPASSWORD=${FAKE} psql`,
    `{"apiKey": "${FAKE}"}`,
    `--password ${FAKE}`,
    `https://api.example.invalid/items?page_token=${FAKE}`,
  ])('leaves text the other patterns hit: %s', (text) => {
    expect(certain(text)).toMatchObject({ value: text, redactedValues: 0 });
  });

  const SIZE = 200_000;
  const repeat = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  it.each([
    'Bearer ',
    'Bearer aaaaaaaaaaaaaaaaaaaaaaaaa ',
    'a://b:',
    'a://b:$',
    'a://b:${',
    'sk-',
    'eyJaaaaaaa.',
    'Basic YWFhYWFh',
    'Basic YWFhYWFhOmE= ',
    'authorization: token ',
    'authorization:token aaaaaaaaaaaaaaaaaaaaa1 ',
    'authorization',
  ])('%j × 200 KB within 1 s', (unit) => {
    const text = repeat(unit);
    certain(text.slice(0, 1_000));
    const started = performance.now();
    certain(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('scrubSecretValues — a Basic credential', () => {
  it('replaces a short Basic value that decodes to user:password, not the next word', () => {
    const short = Buffer.from('user:pass').toString('base64');
    expect(scrubSecretValues(`Basic ${short}`)).toEqual({
      value: `Basic ${REDACTED}`,
      redactedValues: 1,
    });
    expect(scrubSecretValues('Basic configuration').redactedValues).toBe(0);
    expect(scrubSecretValues('Basic realm="api"').redactedValues).toBe(0);
  });
});

describe('redactSecrets — structured values', () => {
  it('scrubs every string and keeps the shape; only declared keys are replaced whole', () => {
    expect(
      redactSecrets(
        { summary: `found ${HANDLE}`, findings: ['ok', `PGPASSWORD=${FAKE}`], n: 1, token: 'x' },
        { maxNodes: Number.POSITIVE_INFINITY },
      ),
    ).toEqual({
      value: {
        summary: `found ${REDACTED}`,
        findings: ['ok', `PGPASSWORD=${REDACTED}`],
        n: 1,
        token: 'x',
      },
      redactedValues: 2,
      omitted: false,
    });
  });

  it('within maxChars, cuts the string that crosses it and leaves the rest out', () => {
    expect(redactSecrets(['abcd', 'efgh', 'ijkl'], { maxChars: 6 })).toEqual({
      value: ['abcd', 'ef…', OMITTED],
      redactedValues: 0,
      omitted: true,
    });
  });
});

describe('redactSecrets — a bounded walk reads no further than its bound (legacy 237)', () => {
  /** An object whose every property read is counted — what the walk read, not what it kept. */
  function countingObject(keys: number): { readonly value: object; reads(): number } {
    let reads = 0;
    const value = {};
    for (let i = 0; i < keys; i += 1) {
      Object.defineProperty(value, `k${i}`, {
        enumerable: true,
        get: () => {
          reads += 1;
          return i;
        },
      });
    }
    return { value, reads: () => reads };
  }

  it('charges keys to maxChars and, once it is spent, leaves the rest of the object out as one entry', () => {
    const object = countingObject(10_000);
    const redacted = redactSecrets(object.value, { maxChars: 30 });
    // `k0`…`k9` and their values (2 + 1 characters each) spend the budget; the rest is one `[…]`
    // entry, unread.
    expect(redacted.value).toEqual({
      ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, i])),
      [OMITTED]: OMITTED,
    });
    expect(redacted.omitted).toBe(true);
    expect(object.reads()).toBe(10);
  });

  it('cuts a key past the budget like a string, and keeps a real `[…]` key apart from the marker', () => {
    expect(
      redactSecrets({ [OMITTED]: 'kept', later: 1 }, { maxChars: OMITTED.length + 3 }),
    ).toEqual({
      value: { [OMITTED]: 'kep…', [`${OMITTED} (2)`]: OMITTED },
      redactedValues: 0,
      omitted: true,
    });
    // `ab` and `1` leave 2 characters for the next key; cutting it spends the rest.
    expect(redactSecrets({ ab: 1, longkey: 2, c: 3 }, { maxChars: 5 })).toEqual({
      value: { ab: 1, 'lo…': 2, [OMITTED]: OMITTED },
      redactedValues: 0,
      omitted: true,
    });
  });

  it('once the budget is spent, leaves the rest of an array out as one item, unread', () => {
    let reads = 0;
    const items = new Proxy(['abcd', 'efgh', ...Array.from({ length: 10_000 }, (_, i) => i)], {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    expect(redactSecrets(items, { maxChars: 6 })).toEqual({
      value: ['abcd', 'ef…', OMITTED],
      redactedValues: 0,
      omitted: true,
    });
    expect(reads).toBe(2);
  });

  it('charges a number’s characters too: an array of numbers is read only up to the bound', () => {
    let reads = 0;
    const numbers = new Proxy(
      Array.from({ length: 10_000 }, (_, i) => i),
      {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1;
          return Reflect.get(target, property, receiver);
        },
      },
    );
    expect(redactSecrets(numbers, { maxChars: 5 }).value).toEqual([0, 1, 2, 3, 4, OMITTED]);
    expect(reads).toBe(5);
  });

  /** `items` behind a Proxy that counts the items read. */
  function countingArray(items: unknown[]): { readonly value: unknown[]; reads(): number } {
    let reads = 0;
    const value = new Proxy(items, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    return { value, reads: () => reads };
  }

  it('charges an empty string one character: an array of them is read only up to the bound', () => {
    const empties = countingArray(Array.from({ length: 10_000 }, () => ''));
    expect(redactSecrets(empties.value, { maxChars: 5 })).toEqual({
      value: ['', '', '', '', '', OMITTED],
      redactedValues: 0,
      omitted: true,
    });
    expect(empties.reads()).toBe(5);
  });

  it('charges a secret field’s value what replaces it: an array of them is read only up to the bound', () => {
    const tokens = countingArray(Array.from({ length: 10_000 }, () => 'x'));
    // `token` (5) leaves 25: three `[redacted]` (10 each) spend it.
    const redacted = redactSecrets(
      { token: tokens.value },
      { maxChars: 30, isSecretKey: (key) => key === 'token' },
    );
    expect(redacted.value).toEqual({ token: [REDACTED, REDACTED, REDACTED, OMITTED] });
    expect(redacted.omitted).toBe(true);
    expect(tokens.reads()).toBe(3);
  });

  it('a bounded walk that runs out of nodes reads no further either', () => {
    const value = Array.from({ length: 10 }, () => ({}));
    expect(redactSecrets(value, { maxChars: 1000, maxNodes: 3 })).toEqual({
      value: [{}, {}, OMITTED, OMITTED],
      redactedValues: 0,
      omitted: true,
    });
  });

  it('without maxChars, the walk is as before: keys uncut, every item and entry visited', () => {
    const object = countingObject(1_000);
    const redacted = redactSecrets(
      { list: Array.from({ length: 5 }, () => ({})), object: object.value },
      { maxNodes: 3 },
    );
    expect(redacted.value).toEqual({
      list: [{}, OMITTED, OMITTED, OMITTED, OMITTED],
      object: OMITTED,
    });
    const unbounded = redactSecrets(object.value, { maxNodes: Number.POSITIVE_INFINITY });
    expect(Object.keys(unbounded.value as object)).toHaveLength(1_000);
    expect(unbounded.omitted).toBe(false);
  });
});

describe('redactSecrets — object keys (legacy 444)', () => {
  it('scrubs a key the way it scrubs a value, counts it, and keeps the value under it', () => {
    const paths: string[] = [];
    expect(
      redactSecrets(
        {
          [`Bearer ${FAKE}`]: 1,
          note: 'ok',
          nested: [{ [HANDLE]: { [`PGPASSWORD=${FAKE}`]: 'v' } }],
        },
        { maxNodes: Number.POSITIVE_INFINITY, onRedacted: (path) => paths.push(path) },
      ),
    ).toEqual({
      value: {
        [`Bearer ${REDACTED}`]: 1,
        note: 'ok',
        nested: [{ [REDACTED]: { [`PGPASSWORD=${REDACTED}`]: 'v' } }],
      },
      redactedValues: 3,
      omitted: false,
    });
    // Each place by the key as shown — never the original.
    expect(paths).toEqual([
      `Bearer ${REDACTED}`,
      `nested[0].${REDACTED}`,
      `nested[0].${REDACTED}.PGPASSWORD=${REDACTED}`,
    ]);
    expect(paths.join(' ')).not.toContain(FAKE);
  });

  it('keeps two keys that scrub to the same spelling as two fields, never merging their values', () => {
    const other = 'zyxwvutsrqponmlkjihgfedcba9876';
    const { value, redactedValues } = redactSecrets({
      [`Bearer ${FAKE}`]: 'first',
      [`Bearer ${other}`]: 'second',
      [`Bearer ${REDACTED} (2)`]: 'third',
    });
    expect(value).toEqual({
      [`Bearer ${REDACTED}`]: 'first',
      [`Bearer ${REDACTED} (2)`]: 'second',
      [`Bearer ${REDACTED} (2) (2)`]: 'third',
    });
    expect(redactedValues).toBe(2);
  });

  it('numbers the keys that scrub to the same spelling as if each were counted from 2', () => {
    const tokens = Array.from({ length: 6 }, (_, at) => `Bearer ${FAKE}${at}`);
    const shown = `Bearer ${REDACTED}`;
    // Spellings that take a number before it is given out, or that are numbered themselves.
    const spelled = [shown, `${shown} (2)`, `${shown} (4)`, `${shown} (2) (2)`, 'note'];
    const all = [...tokens, ...spelled];
    // Every rotation, in both directions, of the eleven keys.
    for (const keys of [all, [...all].reverse()])
      for (let from = 0; from < keys.length; from += 1) {
        const order = [...keys.slice(from), ...keys.slice(0, from)];
        const expected: string[] = [];
        for (const key of order) {
          const scrubbed = tokens.includes(key) ? shown : key;
          let name = scrubbed;
          for (let n = 2; expected.includes(name); n += 1) name = `${scrubbed} (${n})`;
          expected.push(name);
        }
        const { value } = redactSecrets(Object.fromEntries(order.map((key) => [key, key.length])));
        expect(Object.keys(value as object)).toEqual(expected);
      }
  });

  it('looks up a key that scrubs to a spelling already taken a bounded number of times', () => {
    // Counted, not timed: how often the copy's fields are asked for a name.
    const lookups = (fields: number): number => {
      const object = Object.fromEntries(
        Array.from({ length: fields }, (_, at) => [`Bearer ${FAKE}${at}`, at]),
      );
      const has = vi.spyOn(Map.prototype, 'has');
      try {
        const { value } = redactSecrets(object);
        expect(Object.keys(value as object).at(-1)).toBe(`Bearer ${REDACTED} (${fields})`);
        return has.mock.calls.filter(([key]) => String(key).startsWith(`Bearer ${REDACTED}`))
          .length;
      } finally {
        has.mockRestore();
      }
    };
    expect(lookups(50)).toBeLessThanOrEqual(2 * 50);
    expect(lookups(400)).toBeLessThanOrEqual(2 * 400);
  });

  it('keeps a "__proto__" key as a field of the copy, never its prototype', () => {
    // A key read from JSON (a call's arguments, a gate's output, an upload's name checked as
    // text) is the input's to choose.
    const input = JSON.parse(`{"__proto__": {"polluted": "Bearer ${FAKE}"}, "a": 1}`) as unknown;
    const { value, redactedValues } = redactSecrets(input);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.keys(value as object)).toEqual(['__proto__', 'a']);
    expect(Object.hasOwn(value as object, '__proto__')).toBe(true);
    expect((value as { polluted?: unknown }).polluted).toBeUndefined();
    expect(JSON.stringify(value)).toBe(`{"__proto__":{"polluted":"Bearer ${REDACTED}"},"a":1}`);
    expect(redactedValues).toBe(1);
  });

  it('leaves ordinary keys, secret-named ones included, as they are', () => {
    const input = {
      password: 'x',
      apiKey: 'y',
      maxTokens: 3,
      'x-request-id': 'z',
      __proto__key: 1,
    };
    expect(redactSecrets(input).value).toEqual(input);
    expect(redactSecrets(input).redactedValues).toBe(0);
  });

  it('is idempotent: a key already shown is not counted again on a second read', () => {
    const once = redactSecrets({ [`Bearer ${FAKE}`]: 1, [`Authorization: Basic ${FAKE}`]: 2 });
    expect(once.redactedValues).toBe(2);
    const twice = redactSecrets(once.value);
    expect(twice.value).toEqual(once.value);
    expect(twice.redactedValues).toBe(0);
  });

  it('runs the high-confidence patterns over keys too (what a refusal reads)', () => {
    const found = redactSecrets(
      { [HANDLE]: 1, 'token=expired': 2 },
      { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS },
    );
    expect(found.redactedValues).toBe(1);
    expect(found.value).toEqual({ [REDACTED]: 1, 'token=expired': 2 });
  });
});

/** `redactSecretFieldsInJsonText`'s text and count (its `decodedSpans` are tested apart). */
function fieldsIn(
  text: string,
  isSecretKey: (key: string) => boolean,
  scrubValue?: (value: string) => Scrubbed<string>,
): Scrubbed<string> {
  const { value, redactedValues } = redactSecretFieldsInJsonText(text, isSecretKey, scrubValue);
  return { value, redactedValues };
}

describe('redactSecretFieldsInJsonText — the field rule over JSON text (legacy 185)', () => {
  const mask = (text: string) => fieldsIn(text, namesASecretField);

  it('hides, at any depth, every string and number under a secret-named key, as redactSecrets does', () => {
    const value = {
      id: 'ar-1',
      params: {
        password: 12345,
        credentials: { user: 'svc', pass: FAKE, nested: [FAKE, 7] },
        apiKey0: FAKE,
        maxTokens: 1024,
        tokenCount: 3,
        passwordRequired: true,
        token: '',
        secret: null,
      },
    };
    for (const text of [JSON.stringify(value), JSON.stringify(value, null, 2)]) {
      const masked = mask(text);
      const structured = redactSecrets(value, {
        isSecretKey: namesASecretField,
        maxNodes: Number.POSITIVE_INFINITY,
      });
      expect(JSON.parse(masked.value)).toEqual(structured.value);
      expect(masked.redactedValues).toBe(structured.redactedValues);
      expect(masked.redactedValues).toBe(6);
    }
  });

  it('keeps the text as it was written around what it replaces', () => {
    const text = '{\n  "user": "svc",\n  "password": "hunter2",\n  "n": 1\n}';
    expect(mask(text)).toEqual({
      value: `{\n  "user": "svc",\n  "password": "${REDACTED}",\n  "n": 1\n}`,
      redactedValues: 1,
    });
  });

  it('reads a key the way JSON does (escapes, a quote inside a value)', () => {
    expect(mask('{"api\\u004bey":"x","note":"say \\"password\\": no"}')).toEqual({
      value: `{"api\\u004bey":"${REDACTED}","note":"say \\"password\\": no"}`,
      redactedValues: 1,
    });
  });

  it('hides a value the text ends inside, and leaves a runtime note after the JSON alone', () => {
    expect(mask('{"a": 1, "token": "abcdef')).toEqual({
      value: `{"a": 1, "token": "${REDACTED}"`,
      redactedValues: 1,
    });
    expect(mask('{"a": 1, "tok')).toEqual({ value: '{"a": 1, "tok', redactedValues: 0 });
    const cut = '{"items": [{"secret": "s1"}, {"secret": "s2"'; // cut by the runtime
    expect(mask(`${cut}\n\n[... 900 more characters omitted ...]`).value).toBe(
      `{"items": [{"secret": "${REDACTED}"}, {"secret": "${REDACTED}"\n\n[... 900 more characters omitted ...]`,
    );
  });

  it('leaves text that is not JSON, and stops where the JSON ends', () => {
    for (const text of ['password: hunter2', 'ok', '', '  "password": "x"']) {
      expect(mask(text)).toEqual({ value: text, redactedValues: 0 });
    }
    expect(mask('{"a":1} {"password":"x"}')).toEqual({
      value: '{"a":1} {"password":"x"}',
      redactedValues: 0,
    });
  });

  it('leaves a value that is already the mask alone, so a second pass changes and counts nothing', () => {
    const once = mask('{"password":"hunter2-plain-word","token":"[redacted]"}');
    expect(once).toEqual({
      value: `{"password":"${REDACTED}","token":"${REDACTED}"}`,
      redactedValues: 1,
    });
    expect(mask(once.value)).toEqual({ value: once.value, redactedValues: 0 });
  });

  it('takes the key rule it is given (a capability’s declared keys)', () => {
    expect(fieldsIn('{"connectionSecret":"x","pin":4321}', (key) => key === 'pin')).toEqual({
      value: `{"connectionSecret":"x","pin":"${REDACTED}"}`,
      redactedValues: 1,
    });
  });

  it.each([
    ['deep nesting', '['.repeat(200_000)],
    ['deep secret nesting', `{"password":${'['.repeat(199_000)}`],
    ['many keys', '{"a":1,'.repeat(30_000)],
    ['many secret pairs', '{"token":"x",'.repeat(15_000)],
    ['one long key', `{"${'a'.repeat(200_000)}`],
    ['escapes', `{"password":"${'\\\\'.repeat(100_000)}`],
    ['long numbers', `{"password":${'9'.repeat(200_000)}`],
  ])('%s × 200 KB within 1 s', (_name, text) => {
    mask(text.slice(0, 1_000));
    const started = performance.now();
    mask(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('secret literals — a secret param value quoted back in free text (legacy 185/187)', () => {
  const params = {
    host: 'db-1',
    user: 'bob',
    password: 'hunter2-not-a-pattern',
    nested: { apiKey: 98765432, list: [{ token: 'tok-quoted-back' }], pin: 'abc' },
    tokenCount: 12,
    secretRef: '   ',
  };

  it('collects every string and number under a secret-named key, longest first, skipping short and blank ones', () => {
    expect(secretFieldLiterals(params, namesASecretField)).toEqual([
      'hunter2-not-a-pattern',
      'tok-quoted-back',
      '98765432',
    ]);
    expect(secretFieldLiterals({ password: 'x'.repeat(5_000) }, namesASecretField)).toEqual([]);
    expect(secretFieldLiterals('hunter2', namesASecretField)).toEqual([]);
  });

  it('collects at most MAX_SECRET_LITERALS', () => {
    const many = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`password${i}`, `value-${i}-long`]),
    );
    expect(secretFieldLiterals(many, namesASecretField)).toHaveLength(MAX_SECRET_LITERALS);
  });

  it('hides each literal wherever free text repeats it, and counts each occurrence', () => {
    const literals = secretFieldLiterals(params, namesASecretField);
    expect(
      scrubSecretLiterals(
        "mysql -ubob -phunter2-not-a-pattern db-1: Access denied for 'bob' (hunter2-not-a-pattern); retry 98765432",
        literals,
      ),
    ).toEqual({
      value: `mysql -ubob -p${REDACTED} db-1: Access denied for 'bob' (${REDACTED}); retry ${REDACTED}`,
      redactedValues: 3,
    });
    expect(scrubSecretLiterals('nothing here', literals)).toEqual({
      value: 'nothing here',
      redactedValues: 0,
    });
  });

  it('never hides a literal shorter than four characters, or one inside the mask itself', () => {
    expect(scrubSecretLiterals('abc on red', ['abc', 'on', 'redacted', 'acte'])).toEqual({
      value: 'abc on red',
      redactedValues: 0,
    });
  });

  it('hides literals in every string of a JSON value, keeping keys and shape', () => {
    const literals = secretFieldLiterals(params, namesASecretField);
    expect(
      scrubSecretLiteralsIn(
        { stdout: 'created bob / hunter2-not-a-pattern', code: 0, lines: ['tok-quoted-back'] },
        literals,
      ),
    ).toEqual({
      value: { stdout: `created bob / ${REDACTED}`, code: 0, lines: [REDACTED] },
      redactedValues: 2,
    });
    expect(scrubSecretLiteralsIn(undefined, literals)).toEqual({
      value: undefined,
      redactedValues: 0,
    });
    const same = { a: 'x' };
    expect(scrubSecretLiteralsIn(same, []).value).toBe(same);
  });
});

/**
 * Legacy 819: where a bounded walk stops reading inside a string or a key, its copy never ends in
 * the start of a secret. A value pattern recognizes only a whole secret, so before this a cut inside
 * one kept its start as it was.
 */
describe('a cut never ends in the start of a secret (legacy 819)', () => {
  // Each with the part of it that is the secret.
  const SECRETS: readonly (readonly [string, string])[] = [
    ['password: "correct horse battery staple" done', 'correct horse battery staple'],
    ['{"apiToken": "correct horse battery staple"}', 'correct horse battery staple'],
    ['PGPASSWORD="correct horse battery staple" psql', 'correct horse battery staple'],
    [`postgres://ops:${FAKE}@db/app`, FAKE],
    [`Authorization: Bearer ${FAKE} next`, FAKE],
    [`key sk-ant-${FAKE} next`, `sk-ant-${FAKE}`],
    [`token ${HANDLE} next`, HANDLE],
    [`-----BEGIN PRIVATE KEY-----\n${FAKE}\n-----END PRIVATE KEY-----`, FAKE],
  ];

  it.each(SECRETS)(
    'cut anywhere, %j keeps no part of its secret — as a string and as a key',
    (text, secret) => {
      const start = secret.slice(0, 3);
      for (let length = 1; length < text.length; length += 1) {
        const asString = redactSecrets([text], { maxChars: length });
        expect(asString.omitted).toBe(true);
        expect(String((asString.value as unknown[])[0])).not.toContain(start);
        const asKey = redactSecrets({ [text]: 1 }, { maxChars: length });
        expect(Object.keys(asKey.value as object)[0]).not.toContain(start);
      }
    },
  );

  it('reads far enough past the cut for a secret as long as any replaced whole (a 3 KB JWT)', () => {
    // Claims of ~3 KB (a Handle is well under 2k, a PEM RSA-4096 key ~3.3k): cut short of its
    // end, it would no longer be a JWT to the value patterns.
    const claims = Buffer.from(JSON.stringify({ sub: 'a', pad: 'p'.repeat(2_300) }));
    const jwt = `${HANDLE.split('.')[0]}.${claims.toString('base64url')}.${HANDLE.split('.')[2]}`;
    expect(jwt.length).toBeGreaterThan(3_000);
    const text = `token ${jwt} next`;
    const kept = String((redactSecrets([text], { maxChars: 20 }).value as unknown[])[0]);
    expect(kept).toBe(`${`token ${REDACTED} next`.slice(0, 20)}…`);
  });

  it('a string with nothing to replace is cut exactly where reading stops, however long', () => {
    const text = 'a'.repeat(3 * CUT_LOOKAHEAD_CHARS);
    expect(redactSecrets([text], { maxChars: 1000 }).value).toEqual([`${'a'.repeat(1000)}…`]);
  });

  it('a secret reading stopped in is left out, however much the replacements before it shortened the copy', () => {
    // Handles replaced by `[redacted]` before the cut, then a long password that the read past the
    // cut (`CUT_LOOKAHEAD_CHARS`) stops 1500 characters inside: its start is all the patterns see
    // of it, and the replacements shortened what was read to less than the lookahead.
    const length = 2_000;
    const handles = `${HANDLE} `.repeat(35);
    const password = `password: "qz7 ${'w'.repeat(3_000)}" done`;
    const stop = length + CUT_LOOKAHEAD_CHARS;
    const text = `${handles}${' '.repeat(stop - 1_500 - handles.length)}${password}`;
    expect(text.indexOf(password)).toBe(stop - 1_500);

    const cut = redactSecrets([text], { maxChars: length });
    const kept = String((cut.value as unknown[])[0]);
    expect(kept).not.toContain('qz7');
    expect(kept).not.toContain(HANDLE.slice(0, 10));
    expect(kept.length).toBeLessThan(length);
    expect(cut.omitted).toBe(true);
  });

  it('scrubbedCut keeps at most the cut, and never the last lookahead of a read that stopped short of the end', () => {
    // A scrub that shortens every `secret ` by one character.
    const scrub = (read: string) => read.replaceAll('secret', 'secre');
    const text = 'secret '.repeat(2_000);
    const read = scrub(text.slice(0, 3_000 + CUT_LOOKAHEAD_CHARS));
    expect(read.length - CUT_LOOKAHEAD_CHARS).toBeLessThan(3_000);
    expect(scrubbedCut(text, 3_000, scrub)).toBe(read.slice(0, read.length - CUT_LOOKAHEAD_CHARS));
    // Without replacements, exactly the cut.
    expect(scrubbedCut(text, 3_000, (part) => part)).toBe(text.slice(0, 3_000));
    // A read that reaches the end of the text keeps up to the cut.
    expect(scrubbedCut('secret secret', 4, scrub)).toBe('secr');
  });

  it('a cut never leaves half of an emoji: it ends before the pair instead (legacy 834)', () => {
    const EMOJI = '\u{1F600}';
    const text = `${'a'.repeat(999)}${EMOJI}${'b'.repeat(10_000)}`;
    // Read to the end, and short of it.
    expect(scrubbedCut(`${'a'.repeat(999)}${EMOJI}`, 1_000, (read) => read)).toBe('a'.repeat(999));
    expect(scrubbedCut(text, 1_000, (read) => read)).toBe('a'.repeat(999));
    expect(scrubbedCut(text, 1_001, (read) => read)).toBe(`${'a'.repeat(999)}${EMOJI}`);
    // The walk's cut of a string, and of a key.
    const [value] = redactSecrets([text], { maxChars: 1_000 }).value as string[];
    expect(value).toBe(`${'a'.repeat(999)}…`);
    const keys = Object.keys(redactSecrets({ [text]: 1 }, { maxChars: 1_000 }).value as object);
    expect(keys[0]).toBe(`${'a'.repeat(999)}…`);
  });
});

/** Plain prose: what a read of a shape is held against, besides the wall clock. */
const PROSE = 'The run wrote 3 files to the log; see step 2 for the details of each one.\n';
/** How long `read` takes, in milliseconds. */
const timed = (read: () => unknown): number => {
  const started = performance.now();
  read();
  return performance.now() - started;
};

describe('redactSecretFieldsInJsonText — its escaped strings scrubbed decoded (legacy 916)', () => {
  const scrub = (text: string) => fieldsIn(text, namesASecretField, scrubSecretValues);
  /** As the callers use it: then the value patterns over the rest of the text as it is, the
   *  tails of every part read counted (`scrubResultText`). */
  const scrubAll = (text: string): Scrubbed<string> => {
    let tails = 0;
    let tailChars = 0;
    const scrub = (part: string): Scrubbed<string> => {
      const scrubbed = scrubSecretValues(part);
      tails += scrubbed.redactedTails ?? 0;
      tailChars += scrubbed.redactedTailChars ?? 0;
      return scrubbed;
    };
    const fields = redactSecretFieldsInJsonText(text, namesASecretField, scrub);
    const rest = scrubOutsideSpans(fields.value, fields.decodedSpans, scrub);
    return withTailCounts(
      { value: rest.value, redactedValues: fields.redactedValues + rest.redactedValues },
      tails,
      tailChars,
    );
  };
  /** A tool's JSON result carrying `stdout` (and nothing else to hide). */
  const result = (stdout: string) => JSON.stringify({ stdout, code: 0 });

  // A line of output reaches the value patterns as `…\nNAME=…`: the `n` of the escape reads as
  // the end of another word, and the name is passed over.
  it.each([
    [
      'an env line',
      `HOME=/workspace\nPGPASSWORD=${FAKE}\n`,
      `HOME=/workspace\nPGPASSWORD=${REDACTED}\n`,
    ],
    ['a Basic credential', 'ok\nBasic dXNlcjpwYXNzd29yZA==', `ok\nBasic ${REDACTED}`],
    [
      'a --password flag',
      `$ psql\n--password ${FAKE} -h db`,
      `$ psql\n--password ${REDACTED} -h db`,
    ],
    ['a YAML key', `db:\npassword: '${FAKE}'`, `db:\npassword: '${REDACTED}'`],
    // Stage 1b: a bare value at the head of a line with more text after it is read to the end.
    ['a query string', `GET\napi_key=${FAKE}&x=1`, `GET\napi_key=${REDACTED}`],
    ['after a tab', `a\tPGPASSWORD=${FAKE}`, `a\tPGPASSWORD=${REDACTED}`],
  ])('hides %s that follows an escape', (_label, stdout, expected) => {
    expect(scrub(result(stdout))).toEqual({ value: result(expected), redactedValues: 1 });
  });

  // Since legacy 1016's slice 2a the rules start after an escape as written too, so the name here is
  // one only decoding spells: a letter of it is an escape.
  it('is needed: the value patterns over the text as written pass a name with an escape in it', () => {
    const text = result(`HOME=/workspace\nWORKER_HANDLE=${FAKE}`).replace('HAND', 'H\\u0041ND');
    expect(scrubSecretValues(text)).toEqual({ value: text, redactedValues: 0 });
    expect(scrub(text)).toEqual({
      value: result(`HOME=/workspace\nWORKER_HANDLE=${REDACTED}`),
      redactedValues: 1,
    });
  });

  it('keeps a string it leaves byte for byte, and writes one it changes as JSON.stringify does', () => {
    const text = `{"a":"\\u4e2d\\/x\\n","b":"\\u4e2d\\nPGPASSWORD=${FAKE}"}`;
    expect(scrub(text)).toEqual({
      value: `{"a":"\\u4e2d\\/x\\n","b":${JSON.stringify(`中\nPGPASSWORD=${REDACTED}`)}}`,
      redactedValues: 1,
    });
  });

  it('leaves keys, strings without an escape and strings that do not decode to the text pass', () => {
    for (const text of [
      '{"x\\nBasic dXNlcjpwYXNzd29yZA==":1}',
      `{"a":"PGPASSWORD=${FAKE}"}`,
      `{"a":"\\x\\nPGPASSWORD=${FAKE}"}`,
    ]) {
      expect(scrub(text)).toEqual({ value: text, redactedValues: 0 });
      expect(
        redactSecretFieldsInJsonText(text, namesASecretField, scrubSecretValues).decodedSpans,
      ).toEqual([]);
    }
  });

  // Review #493 on #1573: the text pass read `\"` as a value starting with `\` — before this PR
  // the value itself was kept; after the decoded pass it broke the JSON and counted twice.
  it.each([
    ['an env line', `API_TOKEN="${FAKE}"`, `API_TOKEN="${REDACTED}"`],
    ['an export', `export X_TOKEN="${FAKE}"`, `export X_TOKEN="${REDACTED}"`],
    ['a YAML key', `password: "${FAKE}"`, `password: "${REDACTED}"`],
    ['a --password flag', `--password "${FAKE}"`, `--password "${REDACTED}"`],
    ['a query string', `api_key="${FAKE}"`, `api_key="${REDACTED}"`],
  ])('hides %s with a quoted value once, the text still JSON', (_label, line, expected) => {
    for (const stdout of [`a ${line} b`, `a\n${line}\n`]) {
      const hidden = scrubAll(result(stdout));
      expect(hidden).toEqual({ value: result(stdout.replace(line, expected)), redactedValues: 1 });
      expect(scrubAll(hidden.value)).toEqual({ value: hidden.value, redactedValues: 0 });
    }
  });

  // Review #501 on #1577: JSON text a tool printed is a string here, decoded and read as plain
  // text, and its value ended at the escaped quote inside it.
  it.each([
    ['a JSON value', `{"password": "a \\"b ${FAKE}"}`, `{"password": "${REDACTED}"}`],
    [
      'a JSON key the name rule reads, more pairs after it',
      `{"api_key":"x\\"${FAKE}","user":"bob"}`,
      `{"api_key":"${REDACTED}","user":"bob"}`,
    ],
  ])(
    'hides %s with an escaped quote in it, written inside a string, to its end',
    (_label, stdout, expected) => {
      const hidden = scrubAll(result(stdout));
      expect(hidden).toEqual({ value: result(expected), redactedValues: 1 });
      expect(scrubAll(hidden.value)).toEqual({ value: hidden.value, redactedValues: 0 });
    },
  );

  it('skips what it read, rewritten or kept, in a pass over the text: the spans', () => {
    // `\r\n` after the separator: no value decoded, the line breaks there. (A lone `\r` no longer
    // does: the tail check reads it as part of the line, and hides from it on, stage 1b.)
    const kept = '"\\u4e2d\\nAPI_TOKEN=\\r\\nx"';
    const text = `{"a":${kept},"b":"x\\nPGPASSWORD=${FAKE}","c":"plain","d":${kept}}`;
    const fields = redactSecretFieldsInJsonText(text, namesASecretField, scrubSecretValues);
    const rewritten = JSON.stringify(`x\nPGPASSWORD=${REDACTED}`);
    expect(fields.value).toBe(`{"a":${kept},"b":${rewritten},"c":"plain","d":${kept}}`);
    const at = (part: string) => fields.value.indexOf(part);
    const last = fields.value.lastIndexOf(kept);
    expect(fields.decodedSpans).toEqual([
      [at(kept), at(kept) + kept.length],
      [at(rewritten), at(rewritten) + rewritten.length],
      [last, last + kept.length],
    ]);
    // Read over as it is, the kept string's `\r\n` reads as the start of a value.
    expect(scrubSecretValues(kept).redactedValues).toBe(1);
    expect(scrubAll(text)).toEqual({ value: fields.value, redactedValues: 1 });
  });

  it('decodes a string the text ends inside, an escape the cut left unfinished kept after it', () => {
    const open = `{"stdout":"a\\nPGPASSWORD=${FAKE}\\nmore`;
    const hidden = `{"stdout":"a\\nPGPASSWORD=${REDACTED}\\nmore`;
    for (const partial of ['', '\\', '\\u', '\\u4', '\\u4e2']) {
      const fields = redactSecretFieldsInJsonText(
        open + partial,
        namesASecretField,
        scrubSecretValues,
      );
      expect({ value: fields.value, redactedValues: fields.redactedValues }).toEqual({
        value: hidden + partial,
        redactedValues: 1,
      });
      expect(fields.decodedSpans).toEqual([[hidden.indexOf('"a'), hidden.length + partial.length]]);
    }
    // An escaped backslash is a whole escape, not a cut one.
    expect(scrub(`${open}\\\\`).value).toBe(`${hidden}\\\\`);
    expect(scrub(`${open}\\\\u4`).value).toBe(`${hidden}\\\\u4`);
  });

  it('reads a string the text ends inside to its first raw control character, a note after the cut apart (review #501 on #1629)', () => {
    const open = `{"stdout":"a\\nPGPASSWORD=${FAKE}\\nmore`;
    const hidden = `{"stdout":"a\\nPGPASSWORD=${REDACTED}\\nmore`;
    // The runtime notes a cut used to append (platform-extension before legacy 967), and others.
    const notes = [
      '\n\n[... 500 more characters omitted — the full result is not shown ...]',
      '\r\n…',
      '\r…',
    ];
    for (const note of notes) {
      for (const partial of ['', '\\', '\\u4e']) {
        const fields = redactSecretFieldsInJsonText(
          open + partial + note,
          namesASecretField,
          scrubSecretValues,
        );
        expect({ value: fields.value, redactedValues: fields.redactedValues }).toEqual({
          value: hidden + partial + note,
          redactedValues: 1,
        });
        expect(fields.decodedSpans).toEqual([
          [hidden.indexOf('"a'), hidden.length + partial.length],
        ]);
      }
    }
    // Kept as written: the span still ends at the note, which the pass over the text reads.
    const kept = `{"stdout":"a\\nb\n\npassword=${FAKE}`;
    expect(
      redactSecretFieldsInJsonText(kept, namesASecretField, scrubSecretValues).decodedSpans,
    ).toEqual([[kept.indexOf('"a'), kept.indexOf('\n')]]);
    expect(scrubAll(kept)).toEqual({
      value: `{"stdout":"a\\nb\n\npassword=${REDACTED}`,
      redactedValues: 1,
    });
  });

  // Review #501 on #1631: a cut is only at a line break with no key block open before it. At a
  // tab (a name before it, its value after) or with a key block open across the break, the two
  // sides read apart would show what the whole text hides: the string is left to the pass over
  // the text as it is, as before legacy 982.
  it('takes only a line break with no key block open before it for the cut', () => {
    const KEY = `${FAKE}${FAKE}`;
    // The markers spelled from a word, so that the secret scan does not take the test for a key.
    const mark = (edge: 'BEGIN' | 'END') => `-----${edge} RSA PRIVATE KEY-----`;
    const apart = [
      `{"out": "echo \\"x\\"; PASSWORD=\t${FAKE} more`,
      `{"out": "cfg \\"a\\" password:\t${FAKE}`,
      `{"out": "key \\"id\\": ${mark('BEGIN')}\n${KEY}\n${mark('END')}`,
      `{"out": "key \\"id\\": ${mark('BEGIN')}\r\n${KEY}`,
      `{"stdout":"a\\nPGPASSWORD=${FAKE}\\nmore\t`,
      `{"stdout":"a\\nPGPASSWORD=${FAKE}\\nmore\u000b…`,
    ];
    for (const text of apart) {
      const fields = redactSecretFieldsInJsonText(text, namesASecretField, scrubSecretValues);
      expect({ value: fields.value, spans: fields.decodedSpans }).toEqual({
        value: text,
        spans: [],
      });
      expect(scrubAll(text)).toEqual(scrubSecretValues(text));
    }
    // The first four hide every secret, as v0.70.1 did. The last two v0.70.1 showed, the escaped
    // letter against the name left as written (legacy 916): the cost the review took, as no cut
    // today has anything but a line break after it. Since redaction stage 2 the tail check reads
    // `nPGPASSWORD` by the field rule (`password` in it) and hides them too, to the end of the line.
    for (const text of apart) {
      expect(scrubAll(text).value).not.toContain(FAKE);
    }
    // A key block closed before the break is no reason: the string read to there is still cut.
    const closedBlock = `{"out": "k \\"id\\": ${mark('BEGIN')}\\n${KEY}\\n${mark('END')} PGPASSWORD=${FAKE}\n\n[... cut ...]`;
    const read = redactSecretFieldsInJsonText(closedBlock, namesASecretField, scrubSecretValues);
    expect(read.decodedSpans).toHaveLength(1);
    expect(scrubAll(closedBlock).value).not.toContain(FAKE);
  });

  it('still replaces a secret-named field whole, and counts each once; a second pass changes nothing', () => {
    const text = `{"password":"a\\nb","items":["x\\nPGPASSWORD=${FAKE}"]}`;
    const once = scrub(text);
    expect(once).toEqual({
      value: `{"password":"${REDACTED}","items":[${JSON.stringify(`x\nPGPASSWORD=${REDACTED}`)}]}`,
      redactedValues: 2,
    });
    expect(scrub(once.value)).toEqual({ value: once.value, redactedValues: 0 });
  });

  it('without scrubValue, strings are left to the text pass as before', () => {
    const text = result(`x\nPGPASSWORD=${FAKE}`);
    expect(fieldsIn(text, namesASecretField)).toEqual({
      value: text,
      redactedValues: 0,
    });
  });

  it.each([
    ['one long escaped string', `{"a":"${'\\nPGPASSWORD=x'.repeat(14_000)}"}`],
    ['many escaped strings', `[${'"\\nPGPASSWORD=x",'.repeat(10_000)}"y"]`],
    ['escapes only', `{"a":"${'\\n'.repeat(100_000)}"}`],
    ['quoted values', `{"a":"${'API_TOKEN=\\"x\\" '.repeat(12_000)}"}`],
    ['a string cut open', `{"a":"${'\\nPGPASSWORD=x'.repeat(14_000)}\\u4`],
    ['many kept strings', `[${'"\\n",'.repeat(40_000)}"y"]`],
  ])('%s × 200 KB within 1 s, or within 20 times plain prose of its length', (_name, text) => {
    // Against plain prose read in the same process as well, not a wall clock alone: a loaded
    // runner slows both (review #493 on #1631). What it holds is that these shapes read in time
    // linear in their length, as prose does; a read gone quadratic is thousands of times slower.
    const plain = PROSE.repeat(Math.ceil(text.length / PROSE.length)).slice(0, text.length);
    scrubAll(text.slice(0, 1_000));
    scrubAll(plain.slice(0, 1_000));
    const took = timed(() => scrubAll(text));
    expect(took).toBeLessThan(Math.max(1_000, 20 * timed(() => scrubAll(plain))));
  });
});

describe('redactSecretFieldsInJsonText — JSON text inside a string, read as JSON in turn (legacy 917)', () => {
  /** As the callers use it: the field rule and decoded strings, then the value patterns over the
   *  rest of the text as it is (`scrubResultText`). */
  const scrubAll = (text: string): Scrubbed<string> => {
    const fields = redactSecretFieldsInJsonText(text, namesASecretField, scrubSecretValues);
    const rest = scrubOutsideSpans(fields.value, fields.decodedSpans, scrubSecretValues);
    return { value: rest.value, redactedValues: fields.redactedValues + rest.redactedValues };
  };
  /** A tool's JSON output with `stdout`, put in a string field of another `levels` times, as a
   *  tool that returns another tool's output writes it. */
  const nested = (stdout: string, levels: number): string => {
    let level: unknown = { stdout, code: 0 };
    for (let n = 0; n < levels; n += 1) level = { output: JSON.stringify(level), status: 'done' };
    return JSON.stringify(level);
  };
  const BASIC = Buffer.from(`app:${FAKE}`).toString('base64');
  const LINES: readonly [string, string, string][] = [
    ['an env line', `PGPASSWORD=${FAKE}`, `PGPASSWORD=${REDACTED}`],
    ['a Bearer credential', `Bearer ${FAKE}`, `Bearer ${REDACTED}`],
    ['a Basic credential', `Basic ${BASIC}`, `Basic ${REDACTED}`],
    ['a --password flag', `psql --password ${FAKE}`, `psql --password ${REDACTED}`],
    ['a YAML key', `password: ${FAKE}`, `password: ${REDACTED}`],
    ['a quoted value', `API_TOKEN="${FAKE}"`, `API_TOKEN="${REDACTED}"`],
  ];
  const output = (line: string) => `HOME=/workspace\n${line}\nnext line\ndone`;

  // Read once decoded only, the string still holds `…\nBearer …` with its escape: the `n` reads as
  // the end of a word and the line passes the value patterns by; an env line read to the end of
  // that string took the lines after it.
  it.each(
    LINES.flatMap(([label, line, hidden]) =>
      [1, 2, 3].map((levels) => [label, levels, line, hidden] as const),
    ),
  )(
    'hides %s in output encoded %i more times, and only that value',
    (_label, levels, line, hidden) => {
      expect(scrubAll(nested(output(line), levels))).toEqual({
        value: nested(output(hidden), levels),
        redactedValues: 1,
      });
    },
  );

  // The key rule, the decoded strings and the value patterns each read the inner text as they read
  // a tool's JSON result itself: what is hidden is the same, written back as JSON.stringify does.
  it('reads the JSON text inside a string as it reads that text given alone', () => {
    const inners = [
      { user: 'svc', credentials: { pass: FAKE, pin: 1234 }, note: 'kept' },
      { user: 'svc', password: FAKE, pin: 1234, note: 'kept\nx' },
      [{ stdout: `ok\nBearer ${FAKE}\nnext` }, { headers: { authorization: `Basic ${BASIC}` } }],
    ];
    for (const inner of inners) {
      for (const indent of [undefined, 2]) {
        const alone = scrubAll(JSON.stringify(inner, null, indent));
        expect(alone.value).not.toContain(FAKE);
        expect(scrubAll(JSON.stringify({ output: JSON.stringify(inner, null, indent) }))).toEqual({
          value: JSON.stringify({ output: alone.value }),
          redactedValues: alone.redactedValues,
        });
      }
    }
  });

  it('reads the strings of each level once: a second pass changes nothing, and counts nothing', () => {
    for (const [, line] of LINES) {
      for (const levels of [1, 3]) {
        const once = scrubAll(nested(output(line), levels));
        expect(scrubAll(once.value)).toEqual({ value: once.value, redactedValues: 0 });
      }
    }
  });

  it('reads a string that starts as JSON but is not as one string, as before', () => {
    for (const stdout of [`{oops\nBearer ${FAKE}`, `[1, 2\nPGPASSWORD=${FAKE}\nnext line`]) {
      const text = JSON.stringify({ stdout });
      const read = scrubAll(text);
      expect(read.value).not.toContain(FAKE);
      expect(JSON.parse(read.value).stdout).toBe(scrubSecretValues(stdout).value);
    }
  });

  it(`reads JSON text ${MAX_ENCODED_JSON_DEPTH} strings deep, and a string deeper as one string`, () => {
    const seen = (levels: number): string[] => {
      const read: string[] = [];
      redactSecretFieldsInJsonText(
        nested(output(`Bearer ${FAKE}`), levels),
        namesASecretField,
        (part) => {
          read.push(part);
          return scrubSecretValues(part);
        },
      );
      return read;
    };
    // At the cap the output is still read as JSON: its `stdout` reaches scrubValue decoded.
    expect(seen(MAX_ENCODED_JSON_DEPTH)).toContain(output(`Bearer ${FAKE}`));
    // One level more, the output's JSON text is handed over as one string, as every string was
    // before legacy 917: the read stays bounded however deep the text nests.
    const deeper = seen(MAX_ENCODED_JSON_DEPTH + 1);
    expect(deeper).not.toContain(output(`Bearer ${FAKE}`));
    expect(deeper.some((part) => part.startsWith('{"stdout":'))).toBe(true);
  });

  it.each([
    ['one string nested six deep', () => nested(`\nPGPASSWORD=x${'\\n"y" '.repeat(1_500)}`, 6)],
    [
      'many strings that are JSON text',
      () => `[${`"{\\"a\\":\\"\\\\nPGPASSWORD=x\\"}",`.repeat(6_000)}"y"]`,
    ],
    [
      'many strings that start as JSON and are not',
      () => `[${'"{\\nPGPASSWORD=x",'.repeat(10_000)}"y"]`,
    ],
  ])('%s within 1 s, or within 20 times plain prose of its length', (_name, make) => {
    const text = make();
    expect(text.length).toBeGreaterThan(150_000);
    const plain = PROSE.repeat(Math.ceil(text.length / PROSE.length)).slice(0, text.length);
    scrubAll(text.slice(0, 1_000));
    scrubAll(plain.slice(0, 1_000));
    const took = timed(() => scrubAll(text));
    expect(took).toBeLessThan(Math.max(1_000, 20 * timed(() => scrubAll(plain))));
  });
});

describe('redactSecretFieldsInJsonText — a value that holds nothing, under a secret name (legacy 1174)', () => {
  /** As the callers use it: the field rule and decoded strings, then the value patterns over the
   *  rest of the text as it is (`scrubResultText`). */
  const scrubAll = (text: string, isSecretKey = namesASecretField): Scrubbed<string> => {
    const fields = redactSecretFieldsInJsonText(text, isSecretKey, scrubSecretValues);
    const rest = scrubOutsideSpans(fields.value, fields.decodedSpans, scrubSecretValues);
    return { value: rest.value, redactedValues: fields.redactedValues + rest.redactedValues };
  };
  /** The same text with no value skipped for holding nothing: what a read without them hides. */
  const scrubAllReadingNothings = (text: string): string => {
    const fields = redactSecretFieldsInJsonText(text, namesASecretField, scrubSecretValues);
    const strings = fields.decodedSpans.filter(([start]) => fields.value[start] === '"');
    return scrubOutsideSpans(fields.value, strings, scrubSecretValues).value;
  };
  const NOTHINGS = ['null', 'true', 'false', '[]', '{}', '[ ]', '{ \t}'];
  // The markers spelled from a word, so that the secret scan does not take the tests for a key.
  const mark = (edge: 'BEGIN' | 'END') => `-----${edge} PRIVATE KEY-----`;

  it.each(NOTHINGS)('shows %s, and the rest of the line as it reads it', (nothing) => {
    const text = `{"host":"db-1","password":${nothing},"port":5432,"token": ${nothing} ,"tags":["a","b"]}`;
    expect(scrubAll(text)).toEqual({ value: text, redactedValues: 0 });
    // Last in its object, in an array, over lines, and with a value to hide after it.
    for (const [before, after] of [
      [`[{"password":${nothing}},{"host":"db-1"}]`, undefined],
      [`{"at":[{"api_key":${nothing} }],"host":"db-1"}`, undefined],
      [`{\n  "password": ${nothing},\n  "host": "db-1"\n}`, undefined],
      [
        `{"token":${nothing},"password":"${FAKE}","host":"db-1"}`,
        `{"token":${nothing},"password":"${REDACTED}","host":"db-1"}`,
      ],
      [
        `{"token":${nothing},"run":"psql --password ${FAKE}","host":"db-1"}`,
        `{"token":${nothing},"run":"psql --password ${REDACTED}","host":"db-1"}`,
      ],
    ] as const) {
      expect(scrubAll(before)).toEqual({
        value: after ?? before,
        redactedValues: after === undefined ? 0 : 1,
      });
    }
  });

  it('finds it in the text as rewritten: a value hidden before it, a string read decoded around it', () => {
    const lines = (secret: string) => `ok\nPGPASSWORD=${secret}\n"next"`;
    const row = (secret: string) =>
      JSON.stringify({ password: secret, run: lines(secret), token: null, host: 'db-1' });
    expect(scrubAll(row(FAKE))).toEqual({ value: row(REDACTED), redactedValues: 2 });
    const runLast = (secret: string) =>
      JSON.stringify({ password: secret, token: null, run: lines(secret), host: 'db-1' });
    expect(scrubAll(runLast(FAKE))).toEqual({ value: runLast(REDACTED), redactedValues: 2 });
    // What a string read decoded hides to the end of its own line ends with the string.
    const open = JSON.stringify({ run: "a\npassword: 'x", token: null, host: 'db-1' });
    expect(scrubAll(open).value).toContain('"token":null,"host":"db-1"}');
  });

  it('takes only one under a secret name for it', () => {
    const text = '{"host":null,"tags":[],"password":null,"list":[null,{}]}';
    const { value, decodedSpans } = redactSecretFieldsInJsonText(
      text,
      namesASecretField,
      scrubSecretValues,
    );
    expect(decodedSpans.map(([start, end]) => value.slice(0, start) + value.slice(end))).toEqual([
      text.replace('"password":null', '"password":'),
    ]);
  });

  it('reads it in JSON text a read bound cut, and in JSON text inside a string', () => {
    for (const text of [
      '{"host":"db-1","password":null',
      '{"token":[],"password":false,"ho',
      '{"password":{},"host":"db',
    ]) {
      expect(scrubAll(text)).toEqual({ value: text, redactedValues: 0 });
    }
    const inner = `{"password":null,"token":"${FAKE}","host":"db-1"}`;
    expect(scrubAll(JSON.stringify({ stdout: inner, code: 0 }))).toEqual({
      value: JSON.stringify({ stdout: inner.replace(FAKE, REDACTED), code: 0 }),
      redactedValues: 1,
    });
  });

  // The text pass names more keys than a caller's rule may: what decides is the name it reads.
  it('reads it under a name the text pass takes for a secret, whatever the key rule names', () => {
    const text = '{"password":null,"host":"db-1"}';
    expect(scrubAll(text, () => false)).toEqual({ value: text, redactedValues: 0 });
  });

  it('hides a number under a name only the text pass takes for a secret', () => {
    const { value } = scrubAll('{"password":4815162342,"host":"db-1"}', () => false);
    expect(value).toBe(`{"password":${REDACTED}`);
  });

  it.each([
    ['a string in an array', `["${FAKE}"]`],
    ['a string in an object', `{"user":"${FAKE}"}`],
    ['a number in an array', '[4815162342]'],
    ['a number', '4815162342'],
    ['null in an array', `[null,"${FAKE}"]`],
    ['an empty array in an array', `[[],"${FAKE}"]`],
  ])('hides %s under a secret name, as before', (_name, value) => {
    const { value: shown, redactedValues } = scrubAll(`{"password":${value},"host":"db-1"}`);
    expect(shown).not.toContain(FAKE);
    expect(shown).not.toContain('4815162342');
    expect(redactedValues).toBeGreaterThan(0);
  });

  // What follows the value (after a blank) is read as before too: hidden or not.
  it.each([
    'nullable',
    'null_0',
    'trueish',
    'falsey',
    `null ${FAKE}`,
    `null"${FAKE}"`,
    `[] ${FAKE}`,
    `{}${FAKE}`,
    'NULL',
    'None',
  ])('hides %s, which only starts as one', (value) => {
    const text = `{"host":"db-1","password":${value},"port":5432}`;
    const { value: shown } = scrubAll(text);
    expect(shown).toContain(`{"host":"db-1","password":${REDACTED}`);
    expect(shown).toBe(scrubAllReadingNothings(text));
  });

  // The rest of a line that is hidden because of a value before the nothing on it stays hidden.
  it.each([
    ['an open quote before it', `{"note":"password: '","token":null,"next":"${FAKE}"}`],
    ['and a second one after it', `{"note":"password: '","token":null,"key":[],"next":"${FAKE}"}`],
    ['an open key block before it', `{"note":"${mark('BEGIN')}","token":null,"next":"${FAKE}"}`],
    [
      'an open key block lines before it, its end cut',
      `{"pem":"${mark('BEGIN')}",\n"a":"${mark('END').slice(0, -5)}",\n"token":null,\n"next":"${FAKE}",\n"b":"${mark('END')}"}`,
    ],
    ['JSON broken after it', `{"token":null,"note" "x","password" = '${FAKE}`],
    [
      'JSON broken after it, where that is hidden',
      `{"token":null,"a":"password: 'x" "b":"${FAKE}"}`,
    ],
    [
      'a line that starts inside a string',
      `{"a\nx_token":"b","api_key":null,"run":"password=x","next":"${FAKE}"}`,
    ],
  ])('does not end there what was hidden: %s', (_name, text) => {
    const { value } = scrubAll(text);
    expect(value).not.toContain(FAKE);
    expect(value).toBe(scrubAllReadingNothings(text));
  });

  // A caller's literals are hidden first, matched whole, and what a mask leaves reads differently
  // than what it hid: what is skipped is decided on what they leave.
  describe('and the literals a caller hides', () => {
    const held = '{"user":"bob","token":null,"port":1234}';
    const read = (text: string, literals: readonly string[] = [held]) =>
      redactSecrets(text, { isSecretKey: namesASecretField, jsonTextFields: true, literals }).value;

    it.each([
      ['the text', held, REDACTED],
      ['a value in it', `{"api_key":[],"data":${held}}`, undefined],
      ['a string in it, as JSON text', JSON.stringify({ out: held }), `{"out":"${REDACTED}"}`],
      ['part of it', `[${held.slice(1, -1)}]`, undefined],
    ])('hides one that is %s', (_name, text, shown) => {
      const literals = [held, held.slice(1, -1)];
      const value = read(text, literals);
      expect(value).toContain(REDACTED);
      expect(value).not.toContain('bob');
      expect(value).not.toContain('1234');
      if (shown !== undefined) expect(value).toBe(shown);
    });

    it('hides the rest of a line where one in it leaves a value that does not close', () => {
      const line = `{"note":"password=${FAKE}-x y","token":null,"pin":"4471"}`;
      expect(read(line, [])).toContain('"token":null,"pin":"4471"');
      expect(read(line, [FAKE])).toBe(`{"note":"password=${REDACTED}`);
      expect(read(JSON.stringify({ out: line }), [FAKE])).toBe(
        JSON.stringify({ out: `{"note":"password=${REDACTED}` }),
      );
    });

    it('skips a nothing beside one, and hides it', () => {
      const text = `{"password":null,"host":"${FAKE}","token":[],"port":5432}`;
      expect(read(text, [FAKE])).toBe(text.replace(FAKE, REDACTED));
      expect(read(text, [held])).toBe(text);
    });

    it('skips none where one leaves no JSON', () => {
      const text = `{"password":null,"next":"${FAKE}"}`;
      expect(read(text, ['"next"'])).toBe(`{"password":${REDACTED}`);
    });
  });

  // The tail check is what sees a value that did not close: a pass without it decides with it too.
  it('is decided with the tail check for a pass that leaves it out', () => {
    const read = (text: string) =>
      redactSecrets(text, { jsonTextFields: namesASecretField, tailCheck: false }).value;
    const open = `{"note":"password: '","token":null,"next":"${FAKE}'"}`;
    expect(read(open)).not.toContain(FAKE);
    const text = '{"password":null,"host":"db-1"}';
    expect(read(text)).toBe(text);
  });

  it('hides whole a container under a secret name with one in it', () => {
    for (const inner of ['{"password":null,"host":"db-1"}', '[{"token":[],"host":"db-1"}]']) {
      expect(scrubAll(`{"credentials":${inner},"port":1}`).value).toBe(
        `{"credentials":${REDACTED},"port":1}`,
      );
    }
    // Over lines, only the container's open bracket is hidden with its name (stage 1b); one in it,
    // at any depth, reads as before.
    for (const inner of [{ password: null }, { at: [{ password: null, token: [] }] }]) {
      const text = JSON.stringify({ credentials: inner, port: 1 }, null, 2);
      expect(scrubAll(text).value).toBe(scrubAllReadingNothings(text));
      expect(scrubAll(text).value).not.toContain('null');
    }
  });

  // All of them or none: where the pass over the text leaves no JSON whatever is skipped, a second
  // read would read it as before, and hide what the first one showed.
  it.each([
    ['a line hidden to its end', `{"note":"password: 'x","token":null,\n"password":null,"a":1}`],
    [
      'a container over lines before it',
      JSON.stringify({ credentials: { user: 'bob' }, password: null, a: 1 }, null, 2),
    ],
    [
      'a container over lines after it',
      JSON.stringify({ password: null, a: 1, credentials: { user: 'bob' } }, null, 2),
    ],
  ])('shows none where %s leaves no JSON', (_name, text) => {
    expect(scrubAll(text).value).toBe(scrubAllReadingNothings(text));
  });

  it('shows one before a line hidden to the end of the text, and none in what is hidden', () => {
    expect(scrubAll(`{"token":null,"a":1,"note":"password: 'x","password":null}`).value).toBe(
      `{"token":null,"a":1,"note":"password: ${REDACTED}`,
    );
  });

  it('reads the same a second time: nothing more is hidden, or counted', () => {
    for (const text of [
      `{"credentials":{"user":"bob"},"token":null,"password":"${FAKE}","host":"db-1"}`,
      `{"token":[],"run":"ok\\nPGPASSWORD=${FAKE}","secret":{"a":[1,null]},"password":null}`,
      `[{"api_key":4815162342,"token":false},{"password":{},"note":"password: '${FAKE}"}]`,
    ]) {
      const once = scrubAll(text).value;
      expect(once).toMatch(/"token":(?:null|\[\]|false)/);
      expect(scrubAll(once)).toEqual({ value: once, redactedValues: 0 });
    }
  });

  it('is only for JSON read by its fields: the value patterns alone read the text as before', () => {
    const text = '{"password":null,"host":"db-1"}';
    expect(scrubSecretValues(text).value).toBe(`{"password":${REDACTED}`);
    expect(redactSecretFieldsInJsonText(text, namesASecretField).decodedSpans).toEqual([]);
  });

  const rows = (name: string, indent?: number, note = 'ok') =>
    JSON.stringify(
      Array.from({ length: 5_000 }, (_, id) => ({ id, note, [name]: null, host: 'db-1' })),
      null,
      indent,
    );
  it.each([
    ['on a line', (name: string) => rows(name), true],
    ['over lines', (name: string) => rows(name, 2), true],
    [
      'on a line hidden from its start',
      (name: string) => `{"a":"password: 'b","c":${rows(name)}}`,
      false,
    ],
    [
      'on lines each hidden from its start',
      (name: string) => rows(name, undefined, "password: 'b").replaceAll('},{', '},\n{'),
      false,
    ],
  ])('reads many %s in time linear in the text', (_name, make, asIs) => {
    const text = make('password');
    const plain = make('passwerd');
    scrubAll(text.slice(0, 1_000));
    const took = timed(() => scrubAll(text));
    if (asIs) expect(scrubAll(text)).toEqual({ value: text, redactedValues: 0 });
    expect(took).toBeLessThan(Math.max(1_000, 20 * timed(() => scrubAll(plain))));
  });
});

describe('redactSecrets — jsonTextFields: the key rule over strings that are JSON text', () => {
  // The value patterns alone take only the token after `"credentials": ` (here the `{`); the tail
  // check takes the container when it closes on the same line (stage 1b).
  const text = '{"name": "db-1", "credentials": {"user": "bob", "pin": 1234}}';
  const shown = (options: Parameters<typeof redactSecrets>[1]) => {
    const redacted = redactSecrets({ text }, options);
    return { text: (redacted.value as { text: string }).text, count: redacted.redactedValues };
  };

  it('hides every value under a secret-named key of a string that is JSON, and counts it', () => {
    const fields = shown({ isSecretKey: namesASecretField, jsonTextFields: true });
    expect(fields.text).not.toContain('bob');
    expect(fields.text).not.toContain('1234');
    expect(fields.text).toContain('"name": "db-1"');
    expect(fields.count).toBe(shown({ isSecretKey: namesASecretField }).count + 2);
  });

  // Stage 1b: the tail check reads a container balanced on its line as the value and hides it
  // whole; spread over lines, only the value patterns run over the text and take the `{`.
  // Without isSecretKey the JSON text is read for its strings alone (legacy 1011): this one has
  // no escape, so the text pass reads it all, as without jsonTextFields.
  it('without it (or without isSecretKey), the text pass alone: the container on its line, the `{` over lines', () => {
    const pretty = JSON.stringify(JSON.parse(text), null, 2);
    for (const options of [{ isSecretKey: namesASecretField }, { jsonTextFields: true }]) {
      expect(shown(options)).toEqual({
        text: '{"name": "db-1", "credentials": [redacted]}',
        count: 1,
      });
      const spread = redactSecrets({ text: pretty }, options).value as { text: string };
      expect(spread.text).toContain(
        '"credentials": [redacted]\n    "user": "bob",\n    "pin": 1234',
      );
    }
  });

  it('a key rule of its own: that rule over its keys, whatever the walk’s (legacy 1011)', () => {
    const dump = JSON.stringify({ stdout: `a\nBearer ${FAKE}\nb`, handle: 4321 });
    const redacted = redactSecrets(
      { text: dump, handle: 4321 },
      { jsonTextFields: namesASecretField },
    );
    expect(redacted.value).toEqual({
      text: JSON.stringify({ stdout: `a\nBearer ${REDACTED}\nb`, handle: REDACTED }),
      handle: 4321,
    });
    expect(redacted.redactedValues).toBe(2);
  });

  it('without isSecretKey, its escaped strings decoded all the same — no key rule (legacy 1011)', () => {
    // A scheme only decoding spells: the rules start after the `\n` as written too.
    const dump = JSON.stringify({ stdout: `a\nBearer ${FAKE}\nb`, handle: 4321 }).replace(
      'Bear',
      'Be\\u0061r',
    );
    for (const jsonTextFields of [false, true]) {
      const redacted = redactSecrets({ text: dump }, { jsonTextFields });
      const text = (redacted.value as { text: string }).text;
      if (jsonTextFields) {
        expect(text).toBe(JSON.stringify({ stdout: `a\nBearer ${REDACTED}\nb`, handle: 4321 }));
        expect(redacted.redactedValues).toBe(1);
      } else expect(text).toContain(FAKE);
    }
  });

  it('scrubs its escaped strings decoded too — the literals and the patterns (legacy 916)', () => {
    const dump = JSON.stringify({ stdout: `HOME=/w\nPGPASSWORD=${FAKE}\nNOTE=hunter2-plain-word` });
    const redacted = redactSecrets(
      { text: dump },
      { isSecretKey: namesASecretField, jsonTextFields: true, literals: ['hunter2-plain-word'] },
    );
    expect((redacted.value as { text: string }).text).toBe(
      JSON.stringify({ stdout: `HOME=/w\nPGPASSWORD=${REDACTED}\nNOTE=${REDACTED}` }),
    );
    expect(redacted.redactedValues).toBe(2);
  });
});
