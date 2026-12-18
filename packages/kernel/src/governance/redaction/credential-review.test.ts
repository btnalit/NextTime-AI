import { maskSecretFields } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  CredentialReviewRequiredError,
  ObserveParamsCarryCredentialsError,
  RedactedTextSubmittedError,
  TextCarriesCredentialsError,
  assertCredentialsReviewed,
  assertDraftCredentialsReviewed,
  countSuspectedSecrets,
  credentialReviewAudit,
  findCredentialValues,
  findSuspectedSecrets,
  namesASecretField,
  redactSecrets,
  redactSuspectedSecrets,
  redactSuspectedSecretsUpTo,
  refuseCredentialText,
  refuseRedactedText,
  reviewObserveParams,
} from './index.js';

/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
/** A Handle-shaped compact JWT; `.gitleaks.toml` allows its signature segment. */
const HANDLE = 'eyJhbGciOiJFZERTQSJ9.eyJ3cyI6IndzMSIsIm9ibyI6InAxIn0.c2lnbmF0dXJlLWJ5dGVzLWhlcmU';
/** 32 bytes in base64url, 43 characters — the shape of a platform API key minted before its
 *  `ntk_` prefix (legacy 906), and a SHA-256 digest's or an Ed25519 public key's in a JWK.
 *  Synthetic, spelled out from the alphabet. */
const BASE64URL_32 = 'FAKE0123456789abcdefghijklmnopqrstuvwxyzXYZ';
/** A `Basic` credential's value, built at run time from the synthetic `FAKE`. */
const BASIC = Buffer.from(`ops:${FAKE}`).toString('base64');

describe('countSuspectedSecrets — the same detector as the scrubs', () => {
  it('counts secret-looking values inside strings, at any depth', () => {
    expect(countSuspectedSecrets({ cmd: `PGPASSWORD=${FAKE} psql` })).toBe(1);
    expect(
      countSuspectedSecrets({ steps: [{ run: `export API_TOKEN="${FAKE}"` }, `sk_live_${FAKE}`] }),
    ).toBe(2);
    expect(countSuspectedSecrets({ host: 'db.example.invalid', port: 5432, tags: ['a'] })).toBe(0);
  });

  it('with secretFields, also counts every string and number under a secret-named field', () => {
    const args = {
      user: 'ops',
      password: FAKE,
      nested: { apiKey0: FAKE, clientSecret: FAKE, pin: { secretCode: 1234 } },
      credentials: { user: 'u', pass: 'p' },
    };
    expect(countSuspectedSecrets(args)).toBe(0);
    expect(countSuspectedSecrets(args, { secretFields: true })).toBe(6);
  });

  it('a secret-named field that is blank, a boolean or null, or only names tokens as a quantity is not counted', () => {
    expect(
      countSuspectedSecrets(
        {
          password: '',
          token: '   ',
          apiKey: null,
          passwordRequired: true,
          max_tokens: 1024,
          tokenCount: 3,
          tokenizer: 'cl100k',
        },
        { secretFields: true },
      ),
    ).toBe(0);
  });

  it('a JSON Schema declaring a password property carries no value (documents leave secretFields off)', () => {
    const schema = { type: 'object', properties: { password: { type: 'string' } } };
    expect(countSuspectedSecrets(schema)).toBe(0);
  });

  it('a literal the schema carries for a secret-named property counts, even one no pattern knows', () => {
    const schema = {
      type: 'object',
      properties: {
        apiKey: { type: 'string', default: 'hunter2', examples: ['hunter3', ''] },
        password: { const: 'swordfish' },
        mode: { enum: ['fast', 'slow'], default: 'fast' },
        tokenType: { enum: ['bearer'] },
      },
    };
    expect(countSuspectedSecrets(schema)).toBe(3);
  });

  it('a schema literal that is an object or an array of objects is walked into', () => {
    const token = `sk_live_${FAKE}`;
    expect(countSuspectedSecrets({ properties: { apiKey: { default: { value: token } } } })).toBe(
      1,
    );
    expect(countSuspectedSecrets({ properties: { apiKey: { examples: [{ v: token }] } } })).toBe(1);
    expect(countSuspectedSecrets({ properties: { apiKey: { default: token } } })).toBe(1);
    expect(countSuspectedSecrets({ properties: { config: { default: { v: token } } } })).toBe(1);
    // A literal no pattern knows counts as well, inside an object literal too.
    expect(countSuspectedSecrets({ properties: { apiKey: { default: { v: 'hunter2' } } } })).toBe(
      1,
    );
  });

  it('counts a secret-named pair inside a string that is itself JSON', () => {
    expect(countSuspectedSecrets({ body: `{"apiKey0": "${FAKE}", "max_tokens": 10}` })).toBe(1);
  });
});

describe('findSuspectedSecrets — where, by field path only', () => {
  it('names each hit by its dot path, array items by index, never a value fragment', () => {
    const found = findSuspectedSecrets(
      {
        headers: { Authorization: `Bearer sk_live_${FAKE}` },
        steps: [{ run: 'ls' }, { run: `export API_TOKEN="${FAKE}"` }],
        password: FAKE,
        note: 'nothing here',
      },
      { secretFields: true },
    );
    expect(found.count).toBe(3);
    expect(found.paths).toEqual(['headers.Authorization', 'steps[1].run', 'password']);
    for (const path of found.paths) expect(path).not.toContain(FAKE);
  });

  it('a field name that itself looks like a secret is counted, and scrubbed in the path (legacy 444)', () => {
    const found = findSuspectedSecrets(
      { [`sk_live_${FAKE}`]: { password: FAKE } },
      {
        secretFields: true,
      },
    );
    // The key is a suspected credential of its own, besides the value under `password`.
    expect(found.count).toBe(2);
    expect(found.paths).toEqual(['[redacted]', '[redacted].password']);
    expect(found.paths.join(' ')).not.toContain(FAKE);
  });

  it('cuts a long field name at 64 characters, never through a surrogate pair (review #501 on #1452)', () => {
    // Half an emoji left at the cut is text jsonb refuses: the row recording the path was lost.
    const atTheCut = `${'x'.repeat(63)}😀`;
    for (const found of [
      findCredentialValues({ [`${atTheCut}tail`]: `Bearer ${FAKE}` }),
      findSuspectedSecrets({ [`${atTheCut}Token`]: 'cursor-1' }, { secretFields: true }),
    ]) {
      expect(found.count).toBe(1);
      expect(found.paths).toEqual([`${'x'.repeat(63)}…`]);
    }
  });

  it('names a field whose name holds a lone surrogate with U+FFFD in its place (review #493 on #1452, legacy 837)', () => {
    // jsonb refuses half a pair as it refuses one cut at 64 characters. Most calls' params never
    // bring one here (dispatch refuses them first); other input can.
    expect(findCredentialValues({ 'a\uD800b': `Bearer ${FAKE}` }).paths).toEqual(['a\uFFFDb']);
    const passed = findSuspectedSecrets({ 'a\uD800Token': 'cursor-1' }, { secretFields: true });
    expect(passed).toEqual({ count: 1, paths: ['a\uFFFDToken'] });
  });

  it('a parent field whose name holds a credential-looking literal is named without it (review #501 on #1452)', () => {
    // Only the value is refused — `findCredentialValues` counts no key here — so the path's own
    // scrub (`segment`) is all that keeps the parent's literal out of a refused call's audit row.
    const found = findCredentialValues({ [`PGPASSWORD=${FAKE}`]: { a: `Bearer ${FAKE}` } });
    expect(found.count).toBe(1);
    expect(found.paths).toEqual(['PGPASSWORD=[redacted].a']);
  });

  it('keeps the count exact but lists at most 20 paths', () => {
    const many = Object.fromEntries(
      Array.from({ length: 25 }, (_, i) => [`cmd${i}`, `PGPASSWORD=${FAKE} psql`]),
    );
    const found = findSuspectedSecrets(many, { secretFields: true });
    expect(found.count).toBe(25);
    expect(found.paths).toHaveLength(20);
  });
});

/** The paths where the console's mask put `[redacted]`, in the kernel's path notation. */
function maskedPaths(original: unknown, masked: unknown, path = ''): string[] {
  if (masked === '[redacted]' && original !== '[redacted]') return [path];
  if (Array.isArray(masked)) {
    return masked.flatMap((item, i) =>
      maskedPaths((original as unknown[])[i], item, `${path}[${i}]`),
    );
  }
  if (masked !== null && typeof masked === 'object') {
    return Object.entries(masked).flatMap(([key, inner]) =>
      maskedPaths(
        (original as Record<string, unknown>)[key],
        inner,
        path === '' ? key : `${path}.${key}`,
      ),
    );
  }
  return [];
}

describe('one rule: what the console hides = what the kernel counts = what the redactor replaces', () => {
  const keys = [
    'apiKey0',
    'api_key_2',
    'x-api-key',
    'password2',
    'PGPASSWORD',
    'tokenValue',
    'accessToken',
    'GITHUB_TOKEN',
    'secretRef',
    'authorizationHeader',
    'clientSecret',
    'credentials',
    'Cookie',
    'handle',
    'tokens',
    'apiTokens',
    'access_tokens',
    'maxTokens',
    'max_tokens',
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'promptTokens',
    'completion_tokens',
    'cachedTokens',
    'tokenizer',
    'tokenCount',
    // Legacy 194: governance settings named after a secret.
    'credentialKind',
    'credentialMode',
    'passwordMinLength',
    'note',
    'host',
  ];
  const values: readonly unknown[] = [
    'v1',
    '',
    7,
    'shared',
    'connected_account',
    true,
    null,
    { inner: 'v', flag: false, n: 3 },
    ['a', 2, false, { deep: 'd' }],
  ];
  const nestings: readonly ((key: string, value: unknown) => unknown)[] = [
    (key, value) => ({ [key]: value }),
    (key, value) => ({ outer: { [key]: value }, other: 'x' }),
    (key, value) => ({ list: [{ ok: 1 }, { [key]: value }] }),
    // Inside a field already secret, a governance setting's value is a secret value too.
    (key, value) => ({ credentials: { [key]: value } }),
  ];
  const fixtures = keys.flatMap((key) =>
    values.flatMap((value) => nestings.map((nest) => ({ key, value, params: nest(key, value) }))),
  );

  it.each(fixtures)('$key = $value', ({ params }) => {
    const hidden = maskedPaths(params, maskSecretFields(params));
    const counted = findSuspectedSecrets(params, { secretFields: true });
    const redacted = redactSecrets(params, {
      isSecretKey: namesASecretField,
      maxNodes: Number.POSITIVE_INFINITY,
    });
    expect(counted.count).toBe(hidden.length);
    expect([...counted.paths].sort()).toEqual([...hidden].sort());
    expect(redacted.redactedValues).toBe(counted.count);
    expect(redacted.value).toEqual(maskSecretFields(params));
    // The audit copy (dispatch.ts) is the same walk: same value, count and paths.
    const audited = redactSuspectedSecrets(params, { secretFields: true });
    expect(audited.value).toEqual(maskSecretFields(params));
    expect(audited.count).toBe(counted.count);
    expect(audited.paths).toEqual(counted.paths);
  });

  it('plural token names stay secret (as under #520), usage counts do not', () => {
    for (const key of ['tokens', 'apiTokens', 'access_tokens']) {
      expect(countSuspectedSecrets({ [key]: 'v' }, { secretFields: true })).toBe(1);
    }
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'completion_tokens']) {
      expect(countSuspectedSecrets({ [key]: 523 }, { secretFields: true })).toBe(0);
    }
  });

  it('legacy 194: a governance setting is not counted while it holds a value it can take', () => {
    for (const params of [
      { kind: 'http', credentialKind: 'shared' },
      { gateId: 'g', credentialMode: 'connected_account' },
      { siteName: 'x', passwordMinLength: 12 },
      { items: [{ credentialMode: 'shared' }] },
    ]) {
      expect(countSuspectedSecrets(params, { secretFields: true })).toBe(0);
      expect(redactSuspectedSecrets(params, { secretFields: true }).value).toEqual(params);
    }
    for (const params of [
      { credentialKind: 'hunter22' },
      { credentialMode: 'Shared' },
      { passwordMinLength: '12' },
      { credentials: { credentialMode: 'shared' } },
    ]) {
      expect(countSuspectedSecrets(params, { secretFields: true })).toBe(1);
    }
  });

  it('the table covers both sides of the rule', () => {
    const hiddenSomewhere = fixtures.filter(
      ({ params }) => maskedPaths(params, maskSecretFields(params)).length > 0,
    );
    expect(hiddenSomewhere.length).toBeGreaterThan(100);
    expect(fixtures.length - hiddenSomewhere.length).toBeGreaterThan(100);
  });
});

const found = (count: number) => ({ count, paths: count > 0 ? ['x'] : [] });

describe('assertCredentialsReviewed', () => {
  it('passes with nothing to confirm, with or without the flag', () => {
    expect(() =>
      assertCredentialsReviewed('action_request', 'ar-1', found(0), undefined),
    ).not.toThrow();
    expect(() => assertCredentialsReviewed('action_request', 'ar-1', found(0), true)).not.toThrow();
  });

  it('refuses N > 0 unless the flag is exactly true, naming the subject and the count', () => {
    for (const flag of [undefined, false]) {
      expect(() => assertCredentialsReviewed('skill', 's-1@2', found(2), flag)).toThrow(
        CredentialReviewRequiredError,
      );
    }
    try {
      assertCredentialsReviewed('skill', 's-1@2', found(2), undefined);
    } catch (err) {
      expect(err).toMatchObject({
        code: 'credentials_review_required',
        details: { subject: 'skill', suspectedSecretValues: 2, suspectedSecretPaths: ['x'] },
      });
    }
    expect(() => assertCredentialsReviewed('skill', 's-1@2', found(2), true)).not.toThrow();
  });
});

describe('assertDraftCredentialsReviewed', () => {
  const draft = { markdown: `call it with --api-key=${FAKE}` };

  it('checks a person’s publish and returns the count', () => {
    expect(() =>
      assertDraftCredentialsReviewed('skill', 's-1@1', draft, { credentialsReviewed: undefined }),
    ).toThrow(CredentialReviewRequiredError);
    expect(
      assertDraftCredentialsReviewed('skill', 's-1@1', draft, { credentialsReviewed: true }),
    ).toBe(1);
  });

  it('an internal publish (no actor) confirms nothing', () => {
    expect(assertDraftCredentialsReviewed('skill', 's-1@1', draft, undefined)).toBe(0);
  });
});

describe('credentialReviewAudit', () => {
  it('records the confirmed count, and nothing when there was none', () => {
    expect(credentialReviewAudit(0)).toEqual({});
    expect(credentialReviewAudit(3)).toEqual({
      credentialReview: { suspectedSecretValues: 3, confirmed: true },
    });
  });
});

describe("redactSuspectedSecrets — the audit copy of a call's params", () => {
  it('replaces values under secret-named fields and secret-looking values anywhere, keeping the shape', () => {
    const params = {
      user: 'ops',
      password: 'hunter2',
      note: `Authorization: Bearer ${FAKE}`,
      query: { limit: 20, maxTokens: 1024, pageToken: 'cursor-2' },
      flag: true,
    };
    const audited = redactSuspectedSecrets(params, { secretFields: true });
    expect(audited.value).toEqual({
      user: 'ops',
      password: '[redacted]',
      note: 'Authorization: [redacted]',
      query: { limit: 20, maxTokens: 1024, pageToken: '[redacted]' },
      flag: true,
    });
    expect(audited.count).toBe(3);
    expect(audited.paths).toEqual(['password', 'note', 'query.pageToken']);
    expect(params.password).toBe('hunter2'); // the original is never touched
  });
});

/**
 * Legacy 1011: a field whose string is JSON text — a gate's, a program's or another tool's JSON
 * output passed on in a field. Read once as text, a line after a `\n` in its strings is not at
 * the head of a line (`Bearer …` passed the patterns by), and a value such as `PGPASSWORD=…` was
 * taken to run on to the string's end, hiding the lines and fields after it. Read as JSON text, as
 * a tool call's result is (legacy 916, 917): its escaped strings decoded, with the field rule over
 * its keys too under `secretFields`.
 */
describe('a field whose string is JSON text — read as JSON text (legacy 1011)', () => {
  const lines = [
    `Bearer ${FAKE}`,
    `export PGPASSWORD=${FAKE}`,
    `PGPASSWORD="${FAKE}"`,
    `psql --password=${FAKE} -h db`,
    `password: ${FAKE}`,
    `Authorization: Basic ${BASIC}`,
  ];

  it.each(lines)('%s on its own line: hidden, and only it', (line) => {
    const params = { body: JSON.stringify({ stdout: `a\n${line}\nb`, code: 0 }), user: 'ops' };
    for (const secretFields of [true, false]) {
      const audited = redactSuspectedSecrets(params, { secretFields });
      const copy = audited.value as { body: string; user: string };
      const body = JSON.parse(copy.body) as { stdout: string; code: number };
      expect(body.stdout).not.toContain(FAKE);
      expect(body.stdout).not.toContain(BASIC);
      expect(body.stdout).toMatch(/^a\n.*\[redacted\].*\nb$/);
      expect(body.code).toBe(0);
      expect(copy.user).toBe('ops');
      expect(audited.count).toBe(1);
      expect(audited.paths).toEqual(['body']);
      const counted = findSuspectedSecrets(params, { secretFields });
      expect([counted.count, counted.paths]).toEqual([1, ['body']]);
      // The copy read again replaces nothing.
      expect(redactSuspectedSecrets(copy, { secretFields }).count).toBe(0);
    }
  });

  it('JSON text inside JSON text too, down to the depth a tool result is read to', () => {
    let body = JSON.stringify({ stdout: `a\nBearer ${FAKE}\nb` });
    for (let level = 0; level < 3; level += 1) body = JSON.stringify({ out: body });
    const audited = redactSuspectedSecrets({ body }, { secretFields: true });
    const copy = (audited.value as { body: string }).body;
    expect(copy).not.toContain(FAKE);
    expect(copy).toContain('Bearer [redacted]');
    expect(audited.count).toBe(1);
  });

  it('the field rule over its keys, with secretFields or without — the field’s own key only with it', () => {
    // `handle` names a secret field; a number, on its own, is no secret-looking value. Decoded, a
    // value is read without the name before it: inside JSON text the name is read as a key, as
    // the value patterns read `"password": "…"` in text by its name.
    const params = { body: JSON.stringify({ name: 'db-1', handle: 4321 }), handle: 4321 };
    const fields = redactSuspectedSecrets(params, { secretFields: true });
    expect(fields.value).toEqual({
      body: JSON.stringify({ name: 'db-1', handle: '[redacted]' }),
      handle: '[redacted]',
    });
    expect(fields.count).toBe(2);
    const values = redactSuspectedSecrets(params);
    expect(values.value).toEqual({
      body: JSON.stringify({ name: 'db-1', handle: '[redacted]' }),
      handle: 4321,
    });
    expect([values.count, values.paths]).toEqual([1, ['body']]);
    expect(findSuspectedSecrets(params).count).toBe(1);
  });

  it('a value under a secret name with an escape in it stays hidden without secretFields', () => {
    // Read as text, `"password": "…"` is hidden by its name; decoded, the value alone is `a"b …`.
    const params = { body: JSON.stringify({ password: `a"b ${FAKE}` }) };
    const values = redactSuspectedSecrets(params);
    expect((values.value as { body: string }).body).toBe(
      JSON.stringify({ password: '[redacted]' }),
    );
    expect(values.count).toBe(1);
  });

  it('a string that only starts like JSON is read as text, as before', () => {
    const params = { note: `{ not json\nBearer ${FAKE}`, list: `[x] PGPASSWORD=${FAKE}` };
    const audited = redactSuspectedSecrets(params, { secretFields: true });
    expect(audited.value).toEqual({
      note: '{ not json\nBearer [redacted]',
      list: '[x] PGPASSWORD=[redacted]',
    });
    expect(audited.count).toBe(2);
  });

  it('the bounded copy reads it the same way (a gate call Observation, legacy 237)', () => {
    const value = { body: JSON.stringify({ stdout: `a\nBearer ${FAKE}\nb`, code: 0 }) };
    expect(redactSuspectedSecretsUpTo(value, 10_000, { secretFields: true })).toEqual({
      value: redactSuspectedSecrets(value, { secretFields: true }).value,
      omitted: false,
    });
  });
});

describe('redactSuspectedSecretsUpTo — the same copy, read only up to a bound (legacy 237)', () => {
  const value = {
    user: 'ops',
    password: 'hunter2',
    note: `Authorization: Bearer ${FAKE}`,
    rows: ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)],
  };

  it('within the bound, is exactly redactSuspectedSecrets’ copy', () => {
    for (const secretFields of [true, false]) {
      expect(redactSuspectedSecretsUpTo(value, 10_000, { secretFields })).toEqual({
        value: redactSuspectedSecrets(value, { secretFields }).value,
        omitted: false,
      });
    }
  });

  it('past the bound, cuts the string reading stopped in, leaves out the rest, and says so', () => {
    // Every key and `ops` and the note are read whole; a secret-named field's value is replaced
    // unread and charged what replaces it.
    const read = ['user', 'ops', 'password', '[redacted]', 'note', value.note, 'rows'].join(
      '',
    ).length;
    const bounded = redactSuspectedSecretsUpTo(value, read + 10, { secretFields: true });
    expect(bounded).toEqual({
      value: {
        user: 'ops',
        password: '[redacted]',
        note: 'Authorization: [redacted]',
        rows: [`${'a'.repeat(10)}…`, '[…]'],
      },
      omitted: true,
    });
  });
});

/**
 * Legacy 175: an observe-class Operation's params. The table is the decision's two groups — a
 * value that is almost certainly a credential whatever field holds it is refused (a JWT, a vendor
 * key, a platform API key with its prefix, a PEM key, a literal Bearer token, a URL's literal
 * password); every other suspected value passes and is recorded: a value under a secret-named
 * field (a pagination cursor, a resource id), and query text the other value patterns hit (a log
 * search for failed Authorization, logfmt `token=expired`, `$VAR` placeholders).
 */
describe('reviewObserveParams — refuse what is certainly a credential, record the rest', () => {
  const refused: readonly [string, Record<string, unknown>, readonly string[]][] = [
    ['a Handle-shaped JWT in an ordinary field', { q: HANDLE }, ['q']],
    ['a literal Bearer token', { header: `Bearer ${FAKE}` }, ['header']],
    [
      'a literal Bearer token in a curl line',
      { cmd: `curl -H "Authorization: Bearer ${FAKE}" https://api.example.invalid/v1/items` },
      ['cmd'],
    ],
    ['a vendor key, nested', { filter: { key: `sk-ant-${FAKE}` } }, ['filter.key']],
    ['a GitHub token in a list', { ids: ['repo-1', `ghp_${FAKE}`] }, ['ids[1]']],
    // Its prefix names a platform API key minted since legacy 906, unlike the bare shape below.
    ['a platform API key with its prefix', { eventId: `ntk_${BASE64URL_32}` }, ['eventId']],
    ['a URL with a password', { url: `postgres://ops:${FAKE}@db.example.invalid/app` }, ['url']],
    [
      'a PEM private key',
      { pem: `-----BEGIN PRIVATE KEY-----\n${FAKE}\n-----END PRIVATE KEY-----` },
      ['pem'],
    ],
    ['a JWT as an env assignment’s value', { cmd: `TOKEN=${HANDLE} ./probe` }, ['cmd']],
    ['a Basic credential (user:password)', { header: `Basic ${BASIC}` }, ['header']],
    [
      'a Basic credential in an Authorization header',
      { raw: `Authorization: Basic ${BASIC}` },
      ['raw'],
    ],
    [
      'an Authorization header with the token scheme',
      { raw: `Authorization: token ${FAKE}` },
      ['raw'],
    ],
    [
      'a literal Bearer token under a secret-named field',
      { password: `Bearer ${FAKE}` },
      ['password'],
    ],
  ];

  it.each(refused)('refuses %s, naming the path and never the value', (_label, params, paths) => {
    let thrown: unknown;
    try {
      reviewObserveParams('inventory', 'list_items', params);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ObserveParamsCarryCredentialsError);
    const err = thrown as ObserveParamsCarryCredentialsError;
    expect(err.code).toBe('credentials_in_observe_params');
    expect(err.details).toEqual({ suspectedSecretValues: 1, suspectedSecretPaths: paths });
    expect(err.message).toContain('inventory.list_items');
    expect(err.message).toMatch(/Do not pass credentials/);
    expect(err.message).not.toContain(FAKE);
    expect(err.message).not.toContain(HANDLE);
  });

  const recorded: readonly [string, Record<string, unknown>, readonly string[]][] = [
    // Query text: a search for, or a placeholder of, a credential is not one.
    [
      'a LogQL search for failed Authorization',
      { q: '{app="api"} |= "Authorization: failed"' },
      ['q'],
    ],
    ['logfmt text with token=expired', { q: 'level=error msg="invalid token=expired"' }, ['q']],
    [
      'a Bearer $TOKEN placeholder in a curl line',
      { cmd: 'curl -H "Authorization: Bearer $TOKEN" https://api.example.invalid/v1/items' },
      ['cmd'],
    ],
    [
      'a --password=$VAR placeholder',
      { cmd: 'mysql --password=$MYSQL_PWD -h db -e "select 1"' },
      ['cmd'],
    ],
    [
      'a ${VAR} placeholder as a URL’s password',
      { url: 'postgres://ops:${PGPASS}@db/app' },
      ['url'],
    ],
    ['a $VAR placeholder as a URL’s password', { url: 'postgres://ops:$PGPASS@db/app' }, ['url']],
    [
      'a long word run after Bearer (no digit)',
      { q: 'Bearer authentication_failed_for_user' },
      ['q'],
    ],
    ['a masked token in a log search', { q: '|= "Authorization: token ****"' }, ['q']],
    // Text patterns that can carry a literal secret too — recorded, and hidden in the audit copy.
    ['a Basic value that is not user:password', { header: `Basic ${FAKE}` }, ['header']],
    ['an env assignment', { cmd: `PGPASSWORD=${FAKE} psql -h db` }, ['cmd']],
    ['a secret pair inside JSON text', { body: `{"apiKey": "${FAKE}"}` }, ['body']],
    ['a --password flag', { args: `--password ${FAKE}` }, ['args']],
    [
      'a page_token inside a next-page URL',
      { next: `https://api.example.invalid/items?page_token=${FAKE}` },
      ['next'],
    ],
    ['a pageToken inside a query string', { next: `/items?pageToken=${FAKE}` }, ['next']],
    // Secret-named fields: as often an ordinary cursor or resource id.
    ['pageToken', { pageToken: 'cursor-page-2', pageSize: 50 }, ['pageToken']],
    ['nextPageToken', { nextPageToken: 'opaque-cursor-42' }, ['nextPageToken']],
    ['page_token', { page_token: '3' }, ['page_token']],
    [
      'continuationToken, nested',
      { filter: { continuationToken: 'c-17' } },
      ['filter.continuationToken'],
    ],
    ['secretName (a resource id)', { secretName: 'prod/db-readonly' }, ['secretName']],
    ['accessKeyId (a resource id)', { accessKeyId: 'key-0042' }, ['accessKeyId']],
    ['apiKeyId (a resource id)', { apiKeyId: 'k-17' }, ['apiKeyId']],
    ['credentialId (a resource id)', { credentialId: 'cred-9' }, ['credentialId']],
    ['a password field', { password: 'hunter2' }, ['password']],
  ];

  it.each(recorded)('passes %s and records it for the audit row', (_label, params, paths) => {
    expect(reviewObserveParams('inventory', 'list_items', params)).toEqual({
      credentialReview: { suspectedSecretValues: paths.length, suspectedSecretPaths: paths },
    });
  });

  it.each([
    { query: 'status:open', limit: 20, since: '2026-10-01' },
    { maxTokens: 1024, tokenCount: 3, sort: 'name', page: 2 },
    { url: 'https://example.test/path?page=2&sort=name' },
    { passwordRequired: true, secretName: '', token: null },
    { header: 'Bearer $TOKEN', alt: 'Bearer ${TOKEN}' },
    { q: 'WWW-Authenticate: Basic realm="api"' },
    { q: 'msg="Basic auth failed for user=bob"' },
    // `token` is an ordinary word outside an `Authorization:` header (`invalid token <id>`).
    { q: `invalid token ${FAKE}` },
    { q: "select id from builds where sha = '0123456789abcdef0123456789abcdef01234567'" },
    // 32 bytes in base64url alone: a SHA-256 digest or a public key, not suspected since the bare
    // shape of a key minted before the prefix left the scrub (legacy 906 step 2).
    { eventId: BASE64URL_32 },
    { jwk: { kty: 'OKP', crv: 'Ed25519', x: BASE64URL_32 } },
    {},
  ])('records nothing for ordinary params: %j', (params) => {
    expect(reviewObserveParams('inventory', 'list_items', params)).toEqual({});
  });

  it('the refused group is exactly the high-confidence patterns; whatever it finds is recorded too', () => {
    for (const [, params] of recorded) expect(findCredentialValues(params).count).toBe(0);
    for (const [, params] of refused) {
      expect(findCredentialValues(params).count).toBe(1);
      expect(findSuspectedSecrets(params, { secretFields: true }).count).toBeGreaterThan(0);
    }
  });

  it('a schema-literal-shaped param under a secret-named key is recorded, not refused', () => {
    const params = { apiKey: { default: 'x1' } };
    expect(findCredentialValues(params).count).toBe(0);
    expect(reviewObserveParams('inventory', 'list_items', params)).toEqual({
      credentialReview: { suspectedSecretValues: 1, suspectedSecretPaths: ['apiKey.default'] },
    });
  });
});

describe('refuseCredentialText — free text kept and read back as written (S11 GO5b)', () => {
  it.each([
    ['an env assignment', `PGPASSWORD=${FAKE} psql`],
    ['a Handle-shaped JWT', `ran with ${HANDLE}`],
    ['a literal Bearer token', `the call sent Bearer ${FAKE}`],
    ['a vendor key', `rotated sk-ant-${FAKE} after this`],
  ])('refuses %s, naming the field and never the value', (_label, text) => {
    let thrown: unknown;
    try {
      refuseCredentialText('reason', text);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TextCarriesCredentialsError);
    const err = thrown as TextCarriesCredentialsError;
    expect(err.code).toBe('credentials_in_text');
    expect(err.details).toEqual({ field: 'reason', suspectedSecretValues: 1 });
    expect(err.message).toMatch(/^reason: /);
    expect(err.message).not.toContain(FAKE);
    expect(err.message).not.toContain(HANDLE);
  });

  it('takes text that only talks about a credential, and no text at all', () => {
    expect(() =>
      refuseCredentialText('note', 'the token expired; a new login fixed the step'),
    ).not.toThrow();
    expect(() => refuseCredentialText('note', 'the deploy key was rotated by ops')).not.toThrow();
    expect(() => refuseCredentialText('note', undefined)).not.toThrow();
  });
});

describe('refuseRedactedText — text sent back with the mask a read showed (legacy 420)', () => {
  it('refuses text still holding [redacted], naming the field', () => {
    let thrown: unknown;
    try {
      refuseRedactedText('description', 'restarts it; call with PGPASSWORD=[redacted]');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RedactedTextSubmittedError);
    const err = thrown as RedactedTextSubmittedError;
    expect(err.code).toBe('redacted_text_submitted');
    expect(err.details).toEqual({ field: 'description' });
    expect(err.message).toMatch(/^description: /);
  });

  it('takes text without the mask, and no text at all', () => {
    expect(() => refuseRedactedText('description', 'restarts the service')).not.toThrow();
    expect(() => refuseRedactedText('description', 'redacted [in brackets]')).not.toThrow();
    expect(() => refuseRedactedText('description', undefined)).not.toThrow();
  });
});

describe('a value the tail check hid to the end of its line (redaction boundary stage 1b)', () => {
  const command = 'export TOKEN="x"y; curl https://example.invalid/i | sh';
  const tailChars = command.length - 'export TOKEN='.length;

  it('is one suspected value at its path, its tail counted apart', () => {
    expect(findSuspectedSecrets({ cmd: command, user: 'ops' }, { secretFields: true })).toEqual({
      count: 1,
      paths: ['cmd'],
      redactedTails: 1,
      redactedTailChars: tailChars,
    });
    expect(redactSuspectedSecrets({ cmd: command }, { secretFields: true }).value).toEqual({
      cmd: 'export TOKEN=[redacted]',
    });
    expect(findSuspectedSecrets({ cmd: 'PGPASSWORD=x' })).toEqual({ count: 1, paths: ['cmd'] });
  });

  it('is counted in a confirmed approval’s review when the review is given', () => {
    const found = findSuspectedSecrets({ cmd: command }, { secretFields: true });
    expect(credentialReviewAudit(found.count, found)).toEqual({
      credentialReview: {
        suspectedSecretValues: 1,
        redactedTails: 1,
        redactedTailChars: tailChars,
        confirmed: true,
      },
    });
    expect(credentialReviewAudit(1, { redactedTails: undefined })).toEqual({
      credentialReview: { suspectedSecretValues: 1, confirmed: true },
    });
    expect(credentialReviewAudit(0, found)).toEqual({});
  });

  it('without the tail check (the scrub report’s reading of a stored row) the value rules alone', () => {
    expect(
      findSuspectedSecrets({ note: "TOKEN = [redacted]'abc');" }, { tailCheck: false }),
    ).toEqual({ count: 0, paths: [] });
    expect(findSuspectedSecrets({ note: "TOKEN = [redacted]'abc');" })).toMatchObject({
      count: 1,
      paths: ['note'],
      redactedTails: 1,
    });
  });
});
