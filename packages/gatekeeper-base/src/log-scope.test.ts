import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LogScopeUnavailableError, createLogScopeReader } from './log-scope.js';

/** Legacy 1164. What the two lists share (no identity, no credential, no kernel) is
 *  `change-scope.test.ts`'s subject; here, what is this list's own. */

const dir = mkdtempSync(join(tmpdir(), 'gate-log-scope-'));
const tokenFile = join(dir, 'internal_token');
const TOKEN = 'log-scope-test-internal-token-0123456789abcdef0123456789abcd';
writeFileSync(tokenFile, `${TOKEN}\n`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const env: NodeJS.ProcessEnv = {
  GATE_ID: 'gate-a',
  KERNEL_URL: 'http://kernel:8080/',
  GATE_INTERNAL_TOKEN_FILE: tokenFile,
};

function reader(answers: ReadonlyArray<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const left = [...answers];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = left.shift();
    if (next === undefined) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(next.body), { status: next.status });
  }) as typeof fetch;
  return { read: createLogScopeReader({ env, fetchImpl }), calls };
}
const listing = (allowed: unknown, gateId = 'gate-a') => ({
  status: 200,
  body: { ok: true, result: { gateId, allowed } },
});

describe('gatekeeper-base log-scope reader (legacy 1164)', () => {
  it('asks the kernel for this gate’s own log list, every time, and tells "never set" from "none"', async () => {
    const { read, calls } = reader([listing(['kernel']), listing(null), listing([])]);
    await expect(read()).resolves.toEqual(['kernel']);
    await expect(read()).resolves.toBeNull();
    await expect(read()).resolves.toEqual([]);
    expect(calls.map((c) => c.url)).toEqual(
      Array(3).fill('http://kernel:8080/internal/gates/gate-a/log-scope'),
    );
    expect(calls[0]?.init?.headers).toEqual({ authorization: `Bearer ${TOKEN}` });
  });

  it('is unavailable, saying why and without the token, whenever there is no answer to trust', async () => {
    for (const [answer, why] of [
      // A kernel from before this list answers 404 too: never "no restriction".
      [{ status: 404, body: { message: 'Route GET:/… not found' } }, 'older than this gate'],
      [{ status: 404, body: { ok: false, error: { code: 'gate_not_found' } } }, 'knows no gate'],
      [{ status: 401, body: { ok: false } }, 'status 401'],
      [{ status: 200, body: { ok: true } }, 'cannot read'],
      [listing(['kernel', '*']), 'cannot read'],
      [listing(['kernel'], 'gate-b'), 'cannot read'],
      [undefined, 'could not be reached'],
    ] as const) {
      const { read } = reader(answer === undefined ? [] : [answer]);
      const err = await read().catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(LogScopeUnavailableError);
      expect((err as Error).message).toContain(why);
      expect((err as Error).message).not.toContain(TOKEN);
    }
  });
});
