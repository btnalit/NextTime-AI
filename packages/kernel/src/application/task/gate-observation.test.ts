import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { redactSuspectedSecrets } from '../../governance/redaction/index.js';
import { gateObservationContent, gatePayloadKeptRaw, keptGatePayload } from './gate-observation.js';

/** A JWT-shaped value, made at run time — never a real credential. */
function syntheticJwt(): string {
  return [
    Buffer.from('{"alg":"HS256"}').toString('base64url'),
    Buffer.from(`{"sub":"${randomUUID()}"}`).toString('base64url'),
    Buffer.from(randomUUID()).toString('base64url'),
  ].join('.');
}

/** What a Worker is shown of one result (legacy 1218) — `platform-extension`'s `tool-result.ts`. */
const KEPT_CHARS = 16_000;
const fullCopy = (payload: unknown): unknown =>
  redactSuspectedSecrets(payload, { secretFields: true }).value;

describe('keptGatePayload (legacy 237)', () => {
  it('keeps a small result whole, as the call-argument rule’s copy', () => {
    const payload = {
      hosts: ['h1'],
      database: { user: 'app', password: `synthetic-${randomUUID()}` },
      note: `deploy with Authorization: Bearer ${syntheticJwt()}`,
    };
    const kept = keptGatePayload(payload);
    expect(kept).toEqual({ value: fullCopy(payload), truncated: false });
    expect(kept.value).toMatchObject({ database: { password: '[redacted]' } });
  });

  it('a result the Worker is shown whole is kept whole (legacy 1218)', () => {
    // An inventory of 39 containers, over 10,000 characters: cut to its first 8,000 until then,
    // about ten of them gone from the record of what the Worker had read in full.
    const containers = Array.from({ length: 39 }, (_, index) => ({
      name: `service-${index}`,
      image: `registry.example/team/service-${index}:1.${index}.0`,
      state: index % 13 === 0 ? 'exited' : 'running',
      health: 'healthy',
      restartPolicy: 'unless-stopped',
      mounts: [`/srv/data/service-${index}:/data`, `/srv/config/service-${index}:/config:ro`],
      labels: { 'com.example.project': 'inventory', 'com.example.service': `service-${index}` },
    }));
    const size = JSON.stringify({ containers }).length;
    expect(size).toBeGreaterThan(10_000);
    expect(size).toBeLessThan(KEPT_CHARS);
    expect(keptGatePayload({ containers })).toEqual({ value: { containers }, truncated: false });

    // Up to the whole length a Worker is shown, and one character past it.
    const upTo = (length: number) => ({ log: 'x'.repeat(length - '{"log":""}'.length) });
    expect(keptGatePayload(upTo(KEPT_CHARS))).toEqual({
      value: upTo(KEPT_CHARS),
      truncated: false,
    });
    expect(keptGatePayload(upTo(KEPT_CHARS + 1)).truncated).toBe(true);
  });

  it('cuts a large result to what is kept, matching the whole copy up to the cut', () => {
    const rows = Array.from({ length: 20_000 }, (_, index) => ({
      host: `h-${index}`,
      note: 'an ordinary inventory row with nothing secret in it',
    }));
    const payload = { rows, database: { password: `synthetic-${randomUUID()}` } };
    const kept = keptGatePayload(payload);
    expect(kept.truncated).toBe(true);
    expect(typeof kept.value).toBe('string');
    const whole = JSON.stringify(fullCopy(payload));
    expect((kept.value as string).slice(0, KEPT_CHARS)).toBe(whole.slice(0, KEPT_CHARS));
    expect(kept.value as string).toMatch(/… \[\d+ more characters omitted\]$/);
  });

  it('a secret the cut crosses was read whole and replaced: no part of it is kept', () => {
    const jwt = syntheticJwt();
    // `{"filler":"` + filler + `","note":"token ` puts the token's first character just before
    // the cut, and its end past it.
    const filler = 'x'.repeat(KEPT_CHARS - 10 - '{"filler":"'.length - '","note":"token '.length);
    const payload = { filler, note: `token ${jwt}` };
    expect(JSON.stringify(payload).indexOf(jwt)).toBe(KEPT_CHARS - 10);

    const kept = keptGatePayload(payload);
    expect(kept.truncated).toBe(true);
    expect(kept.value as string).not.toContain(jwt.slice(0, 10));
  });

  it('the margin covers a secret as long as any replaced whole: a 3 KB token the cut crosses leaves nothing', () => {
    // A JWT whose claims run to ~3 KB (a Handle is well under 2k, a PEM RSA-4096 key ~3.3k): cut
    // short of its end, it would no longer be a JWT to the value patterns.
    const claims = Buffer.from(JSON.stringify({ sub: randomUUID(), pad: 'p'.repeat(2_400) }));
    const jwt = [
      Buffer.from('{"alg":"HS256"}').toString('base64url'),
      claims.toString('base64url'),
      Buffer.from(randomUUID()).toString('base64url'),
    ].join('.');
    expect(jwt.length).toBeGreaterThan(3_000);
    const filler = 'x'.repeat(KEPT_CHARS - 10 - '{"filler":"'.length - '","note":"token '.length);
    const payload = { filler, note: `token ${jwt}` };
    expect(JSON.stringify(payload).indexOf(jwt)).toBe(KEPT_CHARS - 10);

    const kept = keptGatePayload(payload);
    expect(kept.truncated).toBe(true);
    expect(kept.value as string).not.toContain(jwt.slice(0, 10));
  });

  it('only the start of a result is read: a start that redaction shortened below the cut is kept as it is, marked truncated', () => {
    const tokens = Array.from({ length: 800 }, () => syntheticJwt());
    const payload = { notes: tokens.map((token) => `Authorization: Bearer ${token}`) };
    const kept = keptGatePayload(payload);

    // Read whole, its copy would be longer than the cut; read to the bound, it is shorter, and the
    // strings past the bound are left out as one `[…]`.
    expect(JSON.stringify(fullCopy(payload)).length).toBeGreaterThan(KEPT_CHARS);
    expect(JSON.stringify(kept.value).length).toBeLessThan(KEPT_CHARS);
    expect(kept.truncated).toBe(true);
    const notes = (kept.value as { notes: string[] }).notes;
    expect(notes.length).toBeLessThan(tokens.length);
    expect(notes.slice(0, 10)).toEqual(
      (fullCopy(payload) as { notes: string[] }).notes.slice(0, 10),
    );
    expect(notes[0]).toContain('[redacted]');
    expect(notes.at(-1)).toBe('[…]');
    const stored = JSON.stringify(kept.value);
    for (const token of tokens) expect(stored).not.toContain(token.split('.')[1]);
  });

  it('a copy that ends where reading stopped keeps no start of the secret it stopped in (legacy 819)', () => {
    // JWTs replaced by `[redacted]` shorten the copy below the cut, so the copy ends where reading
    // stopped (20 096 characters in) — inside the password.
    const read = KEPT_CHARS + 4_096;
    const tokens = Array.from({ length: 80 }, () => syntheticJwt()).join(' ');
    const password = 'password: "qz7 correct horse battery staple" done';
    const note = `${tokens}${' '.repeat(read - 15 - tokens.length)}${password}${'z'.repeat(5_000)}`;
    expect(note.indexOf(password)).toBe(read - 15);

    const kept = keptGatePayload(note);
    expect(kept.truncated).toBe(true);
    expect(JSON.stringify(kept.value).length).toBeLessThan(KEPT_CHARS);
    expect(JSON.stringify(kept.value)).not.toContain('qz7');
  });

  it('a copy cut where an emoji falls ends before it, never in half of it, and says how much it left out (legacy 834)', () => {
    const EMOJI = '\u{1F600}';
    // `"` + filler puts the emoji's first half last before the cut.
    const note = `${'x'.repeat(KEPT_CHARS - 2)}${EMOJI}${'y'.repeat(100)}`;
    expect(JSON.stringify(note).charCodeAt(KEPT_CHARS - 1)).toBe(0xd83d);

    const kept = keptGatePayload(note);
    expect(kept.truncated).toBe(true);
    const serialized = JSON.stringify(note);
    expect(kept.value).toBe(
      `"${'x'.repeat(KEPT_CHARS - 2)}… [${serialized.length - (KEPT_CHARS - 1)} more characters omitted]`,
    );
  });
});

describe('keptGatePayload — a field that is JSON text (legacy 1011)', () => {
  it('reads it as JSON text: a line after a `\\n` in it hidden, the lines and fields after it kept', () => {
    const jwt = syntheticJwt();
    const output = (line: string) => JSON.stringify({ stdout: `a\n${line}\nb`, code: 0 });
    const payload = { host: 'h1', output: output(`Bearer ${jwt}`) };
    const kept = keptGatePayload(payload);
    expect(kept).toEqual({
      value: { host: 'h1', output: output('Bearer [redacted]') },
      truncated: false,
    });
    expect(gatePayloadKeptRaw({ payload: kept.value })).toBe(false);
    expect(gatePayloadKeptRaw({ payload })).toBe(true);
  });
});

describe('gatePayloadKeptRaw — what the scrub counts (legacy 817)', () => {
  /** No value pattern knows it: only the field it sits under gives it away. */
  const PLAIN = 'hunter2-plain-word';
  /** The cut of a row that old (legacy 1218 raised it to `KEPT_CHARS`). */
  const KEPT_THEN = 8_000;
  /** A row as one written before legacy 237 stored it: the gate's result as it came. */
  const storedBefore = (payload: unknown): Record<string, unknown> => {
    const serialized = JSON.stringify(payload);
    return serialized.length <= KEPT_THEN
      ? { payload, truncated: false }
      : {
          payload: `${serialized.slice(0, KEPT_THEN)}… [${serialized.length - KEPT_THEN} more characters omitted]`,
          truncated: true,
        };
  };
  /** A row as one written now is. */
  const storedNow = (payload: unknown): Record<string, unknown> =>
    gateObservationContent({
      gatekeeperId: randomUUID(),
      gateName: 'g',
      operation: 'op',
      mode: 'observe',
      status: 'ok',
      payload,
    });
  const rows = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      host: `h-${index}`,
      note: 'an ordinary inventory row with nothing secret in it',
    }));

  it('a result kept whole as it came is counted when the rule would hide something in it', () => {
    for (const payload of [
      { database: { user: 'app', password: PLAIN } },
      { cfg: { apiKey: 12_345_678 } },
      { note: `deploy with Authorization: Bearer ${syntheticJwt()}` },
      `export TOKEN=${syntheticJwt()}`,
    ]) {
      expect(gatePayloadKeptRaw(storedBefore(payload)), JSON.stringify(payload)).toBe(true);
    }
    for (const payload of [{ hosts: ['h1'], ok: true }, 'all good', null, { rows: rows(3) }]) {
      expect(gatePayloadKeptRaw(storedBefore(payload)), JSON.stringify(payload)).toBe(false);
    }
  });

  it('a result stored cut, as text, is judged by the field rule over its JSON text', () => {
    // An object under a secret-named field: no value pattern finds what is inside it.
    const before = storedBefore({ secrets: { user: 'svc', value: PLAIN }, rows: rows(400) });
    expect(before.truncated).toBe(true);
    expect(before.payload).toContain(PLAIN);
    expect(gatePayloadKeptRaw(before)).toBe(true);
    // The same text with no field rule over it: the tail check reads the object after the quoted
    // secret's name as its value, whole on its line, and finds it too (redaction boundary stage 1b).
    expect(gatePayloadKeptRaw({ ...before, truncated: false })).toBe(true);

    // The cut lands inside the secret: what is left of it is still found.
    const head = JSON.stringify({ rows: rows(1), pad: '' }).length;
    const cutInside = storedBefore({
      rows: rows(1),
      pad: 'x'.repeat(KEPT_THEN - head - 30),
      secrets: { value: `${PLAIN}-${'y'.repeat(200)}` },
    });
    expect(cutInside.truncated).toBe(true);
    // The secret's string is left open where the cut falls, the note after it.
    expect(cutInside.payload).toMatch(
      /"secrets":\{"value":"hunter2[^"]*… \[\d+ more characters omitted\]$/,
    );
    expect(gatePayloadKeptRaw(cutInside)).toBe(true);
    expect(gatePayloadKeptRaw(storedBefore({ rows: rows(400) }))).toBe(false);
  });

  it('a result stored cut reads its strings decoded: a secret on its own line is found (legacy 916)', () => {
    const log = `start\nPGPASSWORD=${PLAIN}\ndone`;
    const before = storedBefore({ log, rows: rows(400) });
    expect(before.truncated).toBe(true);
    // The text holds the line after `\n`, which the value patterns over it pass.
    expect(before.payload).toContain(`\\nPGPASSWORD=${PLAIN}`);
    expect(gatePayloadKeptRaw(before)).toBe(true);
    // Written now, it is hidden in the kept copy, which is not counted, with or without the marker.
    const { payloadRedacted: _, ...unmarked } = storedNow({ log, rows: rows(400) });
    expect(unmarked.payload).toContain('"log":"start\\nPGPASSWORD=[redacted]\\ndone"');
    expect(gatePayloadKeptRaw(unmarked)).toBe(false);
  });

  it('a result stored cut inside its last string reads that string decoded too', () => {
    const payload = { rows: rows(1), log: `start\nPGPASSWORD=${PLAIN}\n${'x'.repeat(20_000)}` };
    const before = storedBefore(payload);
    expect(before.truncated).toBe(true);
    expect(before.payload).toMatch(/"log":"start\\nPGPASSWORD=hunter2-plain-word\\nx+… \[/);
    expect(gatePayloadKeptRaw(before)).toBe(true);
    const { payloadRedacted: _, ...unmarked } = storedNow(payload);
    expect(gatePayloadKeptRaw(unmarked)).toBe(false);
    // A quoted value the kept copy hid: read as written, its `\\"[redacted]\\"` would change.
    const quoted = { rows: rows(1), log: `export API_TOKEN="${PLAIN}"\n${'x'.repeat(20_000)}` };
    const { payloadRedacted: __, ...kept } = storedNow(quoted);
    expect(kept.payload).toContain('API_TOKEN=\\"[redacted]\\"');
    expect(gatePayloadKeptRaw(kept)).toBe(false);
    expect(gatePayloadKeptRaw(storedBefore(quoted))).toBe(true);
  });

  it('a row written now is marked as the kept copy and never counted', () => {
    for (const payload of [
      { database: { user: 'app', password: PLAIN } },
      { secrets: { user: 'svc', value: PLAIN, port: 5432 }, token: 12_345_678 },
      { note: `deploy with Authorization: Bearer ${syntheticJwt()}` },
      // Cut, as text, where the value patterns read `"credentials":{` as a value given to it.
      { credentials: { value: PLAIN }, rows: rows(400) },
      `export TOKEN=${syntheticJwt()} ${'z'.repeat(20_000)}`,
      { hosts: ['h1'], ok: true },
    ]) {
      const now = storedNow(payload);
      expect(now.payloadRedacted).toBe(true);
      expect(JSON.stringify(now)).not.toContain(PLAIN);
      expect(gatePayloadKeptRaw(now), JSON.stringify(now).slice(0, 120)).toBe(false);
    }
  });

  it('without the marker, the kept copy kept whole is not counted, and one cut can be: an upper bound', () => {
    const unmarked = (payload: unknown) => {
      const { payloadRedacted: _, ...rest } = storedNow(payload);
      return rest;
    };
    // The field rule replaces each `[redacted]` under these again and counts it; the copies are
    // compared, so the copy kept whole is not counted.
    expect(
      gatePayloadKeptRaw(unmarked({ secrets: { user: 'svc', value: PLAIN }, token: 12_345_678 })),
    ).toBe(false);
    const cut = unmarked({ credentials: { value: PLAIN }, rows: rows(400) });
    expect(cut.truncated).toBe(true);
    expect(cut.payload).toContain('"credentials":{"value":"[redacted]"}');
    expect(gatePayloadKeptRaw(cut)).toBe(true);
  });
});
