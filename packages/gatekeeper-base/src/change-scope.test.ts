import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ChangeScopeUnavailableError, createChangeScopeReader } from './change-scope.js';

const dir = mkdtempSync(join(tmpdir(), 'gate-change-scope-'));
const tokenFile = join(dir, 'internal_token');
const TOKEN = 'change-scope-test-internal-token-0123456789abcdef0123456789';
writeFileSync(tokenFile, `${TOKEN}\n`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const env: NodeJS.ProcessEnv = {
  GATE_ID: 'gate-a',
  KERNEL_URL: 'http://kernel:8080/',
  GATE_INTERNAL_TOKEN_FILE: tokenFile,
};

function answering(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { impl, calls };
}

async function unavailable(read: () => Promise<unknown>): Promise<string> {
  const err = await read().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(err).toBeInstanceOf(ChangeScopeUnavailableError);
  const { message } = err as Error;
  expect(message).not.toContain(TOKEN);
  return message;
}

describe('gatekeeper-base change-scope reader (legacy 1153)', () => {
  it('asks the kernel for this gate’s list with the credential it announces with, every time', async () => {
    const { impl, calls } = answering(200, {
      ok: true,
      result: { gateId: 'gate-a', allowed: ['app', 'media'] },
    });
    const read = createChangeScopeReader({ env, fetchImpl: impl });
    await expect(read()).resolves.toEqual(['app', 'media']);
    await expect(read()).resolves.toEqual(['app', 'media']);
    expect(calls.map((c) => c.url)).toEqual([
      'http://kernel:8080/internal/gates/gate-a/change-scope',
      'http://kernel:8080/internal/gates/gate-a/change-scope',
    ]);
    expect(calls[0]?.init?.headers).toEqual({ authorization: `Bearer ${TOKEN}` });
  });

  it('tells "never set" from "nothing allowed"', async () => {
    const read = (allowed: unknown) =>
      createChangeScopeReader({
        env,
        fetchImpl: answering(200, { ok: true, result: { gateId: 'gate-a', allowed } }).impl,
      })();
    await expect(read(null)).resolves.toBeNull();
    await expect(read([])).resolves.toEqual([]);
  });

  it('is unavailable, saying why, whenever there is no answer to trust', async () => {
    const reading = (status: number, body: unknown) =>
      createChangeScopeReader({ env, fetchImpl: answering(status, body).impl });
    expect(await unavailable(reading(404, { ok: false }))).toContain('knows no gate instance');
    expect(await unavailable(reading(401, { ok: false }))).toContain('status 401');
    expect(await unavailable(reading(503, 'busy'))).toContain('status 503');
    for (const body of [
      'not json',
      { ok: true },
      { ok: true, result: { gateId: 'gate-a' } },
      { ok: true, result: { gateId: 'gate-a', allowed: 'app' } },
      { ok: true, result: { gateId: 'gate-a', allowed: ['app', '*'] } },
      { ok: true, result: { gateId: 'gate-b', allowed: ['app'] } },
    ]) {
      expect(await unavailable(reading(200, body))).toContain('cannot read');
    }
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(await unavailable(createChangeScopeReader({ env, fetchImpl: down }))).toContain(
      'could not be reached',
    );
  });

  it('is unavailable without an identity or a credential, and asks nobody', async () => {
    const { impl, calls } = answering(200, {});
    expect(await unavailable(createChangeScopeReader({ env: {}, fetchImpl: impl }))).toContain(
      'not registered with the platform',
    );
    expect(
      await unavailable(
        createChangeScopeReader({
          env: { ...env, GATE_INTERNAL_TOKEN_FILE: join(dir, 'missing') },
          fetchImpl: impl,
        }),
      ),
    ).toContain('cannot read the credential');
    expect(calls).toEqual([]);
  });
});
