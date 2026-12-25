import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  LlmProviderInputWire,
  LlmProviderListWire,
  LlmProviderWire,
  ModelLimits,
  ProviderHealthFile,
} from '@nexttime/shared';
import {
  HANDLE_SIGNING_ALG,
  LLM_ADMIN_AUDIT_DETAILS_MAX_CHARS,
  LLM_PROVIDER_UPSTREAM_BASE_URL_MAX_CHARS,
  mintLlmAdminToken,
} from '@nexttime/shared';
import { SignJWT, generateKeyPair } from 'jose';
import type { CryptoKey } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KernelAuditEvent } from './admin-api.js';
import { createAdminApi } from './admin-api.js';
import { type UpstreamCallLimits, createUpstreamCallLimiter } from './admin-limits.js';
import { ProviderCatalog } from './catalog.js';
import type { ProviderConfig } from './config.js';
import {
  VISION_IMAGE_RESIZE,
  buildModelsJsonFromCatalog,
  writeModelsJsonAtomic,
} from './gen-models-json.js';
import { KeyStore, KeyStoreError } from './key-store.js';
import { MODEL_LIMITS_FILE_NAME, ModelLimitsStore } from './model-limits.js';
import { buildProviderHealthFile, refreshProviderHealthFile } from './provider-health-file.js';
import { currentProviderKey, providerCredentialFacts } from './provider-keys.js';
import type { ListUpstreamModelsResult } from './provider-models.js';
import { ProviderStore } from './provider-store.js';
import type { StoreTestResult } from './provider-store.js';
import { createProxyServer } from './proxy.js';
import { TestedKeys } from './tested-keys.js';
import { upstreamKey } from './upstream-key.js';

/**
 * admin-api.test: the S6-B / S7-A admin endpoints end-to-end through the real proxy listener (the
 * same loopback-server pattern proxy.test.ts uses): auth failures on every route, list / create /
 * update / delete / test / secret set-replace-clear, the models.json rewrite (atomic, no debris,
 * enabled-only), the audit line + kernel audit event per mutation (with the token jti, never a
 * key), and the "live" guarantee — a provider created through the API routes for a Handle on the
 * very next request, and a disabled one 404s.
 */

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

interface Reply {
  status: number;
  body: unknown;
}

function request(
  port: number,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload ? { 'content-type': 'application/json' } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : undefined });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const FILE_PROVIDER: ProviderConfig = {
  api: 'openai-completions',
  upstream_base_url: 'https://file.example.invalid',
  api_key_env: 'FILE_KEY',
  auth: { header: 'authorization', scheme: 'Bearer' },
  models: [{ id: 'file-model' }],
};

const NEW_PROVIDER: LlmProviderInputWire = {
  id: 'acme',
  displayName: 'Acme',
  api: 'openai-completions',
  upstreamBaseUrl: 'https://acme.example.invalid',
  authHeader: 'authorization',
  apiKeyEnv: 'ACME_KEY',
  models: [{ id: 'acme-large', displayName: 'Acme Large', cost: null }],
};

/** What models.json says of a model nobody has named a limit for (legacy 1193): pi's own defaults,
 *  and the line at which pi compacted before. */
const DEFAULT_LIMITS = { contextWindow: 128_000, maxTokens: 16_384, compactAtTokens: 111_616 };

interface Harness {
  port: number;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  dir: string;
  modelsJsonFile: string;
  /** `provider-health.json` as the admin API last wrote it (console audit P0-2). */
  readHealth: () => ProviderHealthFile;
  logLines: string[];
  kernelEvents: KernelAuditEvent[];
  testRuns: Array<{ providerApi: string; model: string; realKey: string }>;
  listRuns: Array<{ upstreamBaseUrl: string; authHeader: string; realKey: string }>;
  adminHeaders: () => Promise<Record<string, string>>;
  handle: () => Promise<string>;
  store: ProviderStore;
  keyStore: KeyStore;
}

async function harness(
  options: {
    env?: Record<string, string>;
    testResult?: StoreTestResult;
    /** `tested_at` of the default (passing) test result; a store provider ignores a test older than its `updatedAt`. */
    testedAt?: string;
    /** Put models.json under a directory that does not exist (the rewrite must fail). */
    modelsJsonUnwritable?: boolean;
    /** The models.json rewrite throws this (an error without a `code`). */
    modelsJsonFailure?: Error;
    listResult?: ListUpstreamModelsResult;
    limits?: UpstreamCallLimits;
    /** Every test run waits for this before it answers (a test still running). */
    testGate?: Promise<void>;
  } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'nexttime-llm-proxy-admin-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = await generateKeyPair(HANDLE_SIGNING_ALG, {
    crv: 'Ed25519',
    extractable: true,
  });
  const store = new ProviderStore(join(dir, 'state', 'providers.json'));
  await store.load();
  const keyStore = new KeyStore(join(dir, 'state', 'keys.json'));
  await keyStore.load();
  const env = options.env ?? { FILE_KEY: 'sk-file' };
  const resolveApiKey = (name: string) => env[name];
  // As index.ts wires it: a test result shows only for the key it ran with (legacy 202, 203).
  const testedKeys = new TestedKeys(join(dir, 'state', 'tested-keys.json'), () => {});
  await testedKeys.load();
  const modelLimits = new ModelLimitsStore(join(dir, 'state', MODEL_LIMITS_FILE_NAME), () => {});
  await modelLimits.load();
  const catalog = new ProviderCatalog(
    { openai: FILE_PROVIDER },
    store,
    {
      store: testedKeys,
      currentKey: (id, apiKeyEnv) =>
        currentProviderKey(id, apiKeyEnv, (providerId) => keyStore.get(providerId), resolveApiKey),
    },
    modelLimits,
  );
  const modelsJsonFile = options.modelsJsonUnwritable
    ? join(dir, 'missing-config-dir', 'models.json')
    : join(dir, 'models.json');
  const logLines: string[] = [];
  const kernelEvents: KernelAuditEvent[] = [];
  const testRuns: Harness['testRuns'] = [];
  const listRuns: Harness['listRuns'] = [];
  const healthFile = join(dir, 'provider-health.json');

  const adminHandler = createAdminApi({
    catalog,
    store,
    keyStore,
    modelLimits,
    publicKey,
    resolveApiKey,
    writeModelsJson: () =>
      options.modelsJsonFailure
        ? Promise.reject(options.modelsJsonFailure)
        : writeModelsJsonAtomic(
            modelsJsonFile,
            buildModelsJsonFromCatalog(catalog, { llmProxyPort: 8082 }),
          ),
    writeProviderHealth: () =>
      refreshProviderHealthFile(healthFile, () =>
        buildProviderHealthFile(catalog, (provider) =>
          providerCredentialFacts(
            provider.id,
            provider.config.api_key_env,
            (id) => keyStore.get(id),
            resolveApiKey,
          ),
        ),
      ),
    kernelAudit: async (event) => {
      kernelEvents.push(event);
    },
    runTest: async (provider, model, realKey) => {
      testRuns.push({ providerApi: provider.api, model, realKey });
      await options.testGate;
      return (
        options.testResult ?? {
          model,
          completion: 'ok',
          tool_call: 'ok',
          latency_ms: 42,
          error: null,
          tested_at: options.testedAt ?? '2026-09-19T00:00:00.000Z',
        }
      );
    },
    listModels: async (request) => {
      listRuns.push({
        upstreamBaseUrl: request.upstreamBaseUrl,
        authHeader: request.authHeader,
        realKey: request.realKey,
      });
      return (
        options.listResult ?? {
          ok: true,
          models: ['acme-large', 'acme-small'].map((id) => ({
            id,
            displayName: null,
            contextWindowTokens: null,
            outputLimitTokens: null,
          })),
          truncated: false,
          limits: new Map(),
        }
      );
    },
    ...(options.limits ? { upstreamCallLimiter: createUpstreamCallLimiter(options.limits) } : {}),
    limitsWaitMs: 200,
    maxRequestBodyBytes: 1_000_000,
    log: (line) => logLines.push(line),
  });

  const server = createProxyServer({
    providers: (name) => catalog.getRoutable(name),
    publicKey,
    isRevoked: () => false,
    adminHandler,
    reporter: { record: () => {} },
    maxRequestBodyBytes: 1_000_000,
    upstreamConnectTimeoutMs: 2000,
    upstreamIdleTimeoutMs: 2000,
    resolveApiKey,
    resolveConsoleKey: (id) => keyStore.get(id),
    log: (line) => logLines.push(line),
  });
  const port = await listen(server);
  cleanup.push(() => closeServer(server));

  return {
    port,
    publicKey,
    privateKey,
    dir,
    modelsJsonFile,
    readHealth: () => JSON.parse(readFileSync(healthFile, 'utf8')) as ProviderHealthFile,
    logLines,
    kernelEvents,
    testRuns,
    listRuns,
    store,
    keyStore,
    adminHeaders: async () => {
      const { token } = await mintLlmAdminToken({
        privateKey,
        subject: 'admin-user',
        jti: randomUUID(),
      });
      return { authorization: `Bearer ${token}`, 'x-requested-with': 'nexttime' };
    },
    handle: async () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      return new SignJWT({
        ws: randomUUID(),
        sid: randomUUID(),
        obo: randomUUID(),
        scope: { capabilities: [], resources: {} },
        jti: randomUUID(),
        iat: nowSeconds,
        exp: nowSeconds + 300,
      })
        .setProtectedHeader({ alg: HANDLE_SIGNING_ALG })
        .sign(privateKey);
    },
  };
}

describe('admin API — authentication on every route', () => {
  it('401s without a token, 401s a Handle, 403s without the CSRF header, on reads and writes alike', async () => {
    const h = await harness();
    const handle = await h.handle();
    const routes: Array<[string, string]> = [
      ['GET', '/admin/providers'],
      ['POST', '/admin/providers'],
      ['PUT', '/admin/providers/openai'],
      ['DELETE', '/admin/providers/openai'],
      ['POST', '/admin/providers/openai/test'],
      ['POST', '/admin/providers/openai/secret'],
    ];
    for (const [method, path] of routes) {
      expect(
        (await request(h.port, method, path, { headers: { 'x-requested-with': 'nexttime' } }))
          .status,
      ).toBe(401);
      expect(
        (
          await request(h.port, method, path, {
            headers: { 'x-requested-with': 'nexttime', authorization: `Bearer ${handle}` },
          })
        ).status,
      ).toBe(401);
      const admin = await h.adminHeaders();
      expect(
        (
          await request(h.port, method, path, {
            headers: { authorization: admin.authorization ?? '' },
          })
        ).status,
      ).toBe(403);
    }
    expect(h.kernelEvents).toEqual([]);
  });

  it('401s an admin token on a provider route (it is not a Handle)', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    const res = await request(h.port, 'GET', '/openai/v1/models', { headers: admin });
    expect(res.status).toBe(401);
  });
});

describe('admin API — catalog lifecycle', () => {
  it('lists the merged catalog with the honest credential state and no key values', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file-secret' } });
    const res = await request(h.port, 'GET', '/admin/providers', {
      headers: await h.adminHeaders(),
    });
    expect(res.status).toBe(200);
    const body = res.body as LlmProviderListWire;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: 'openai',
      source: 'file',
      enabled: true,
      credentialPresent: true,
      credentialSource: 'env',
      apiKeyEnv: 'FILE_KEY',
      overridesFile: false,
      lastTest: null,
    });
    expect(body.storeWritable).toBe(true);
    expect(body.modelsJsonWrittenAt).toBeNull();
    expect(JSON.stringify(body)).not.toContain('sk-file-secret');
  });

  it('create → routable immediately, models.json rewritten atomically, audit line + kernel event with the jti', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: NEW_PROVIDER,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      id: 'acme',
      displayName: 'Acme',
      source: 'store',
      enabled: true,
      credentialPresent: false,
      credentialSource: 'none',
      authScheme: 'Bearer',
      models: [{ id: 'acme-large', displayName: 'Acme Large', cost: null }],
    });
    expect((created.body as LlmProviderWire).createdAt).not.toBeNull();

    // Live: a Handle can list the new provider's models right away (no restart).
    const handle = await h.handle();
    const models = await request(h.port, 'GET', '/acme/v1/models', {
      headers: { authorization: `Bearer ${handle}` },
    });
    expect(models.status).toBe(200);
    expect((models.body as { data: Array<{ id: string }> }).data.map((m) => m.id)).toEqual([
      'acme-large',
    ]);

    // models.json: merged, atomic (no .tmp left behind), with pi's `name`.
    const modelsJson = JSON.parse(readFileSync(h.modelsJsonFile, 'utf8'));
    expect(Object.keys(modelsJson.providers)).toEqual(['openai', 'acme']);
    expect(modelsJson.providers.acme.models).toEqual([
      { id: 'acme-large', name: 'Acme Large', ...DEFAULT_LIMITS },
    ]);
    expect(readdirSync(h.dir).filter((f) => f.startsWith('models.json'))).toEqual(['models.json']);

    // Audit: the proxy's own line and the kernel event share the token's jti; no key anywhere.
    const auditLine = h.logLines.find((line) => line.includes('"level":"audit"'));
    expect(auditLine).toBeDefined();
    const parsed = JSON.parse(auditLine as string);
    expect(parsed).toMatchObject({
      action: 'provider_created',
      providerId: 'acme',
      sub: 'admin-user',
    });
    expect(h.kernelEvents).toHaveLength(1);
    expect(h.kernelEvents[0]).toMatchObject({
      action: 'provider_created',
      providerId: 'acme',
      actorUserId: 'admin-user',
      tokenJti: parsed.jti,
    });

    const list = await request(h.port, 'GET', '/admin/providers', { headers: admin });
    expect((list.body as LlmProviderListWire).modelsJsonWrittenAt).not.toBeNull();
    expect((list.body as LlmProviderListWire).modelsJsonError).toBeNull();
  });

  it('refuses a duplicate id (409), a reserved id (409) and an invalid body (400) — never a key field', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    expect(
      (
        await request(h.port, 'POST', '/admin/providers', {
          headers: admin,
          body: { ...NEW_PROVIDER, id: 'openai' },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(h.port, 'POST', '/admin/providers', {
          headers: admin,
          body: { ...NEW_PROVIDER, id: 'admin' },
        })
      ).status,
    ).toBe(409);
    const withKey = await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: { ...NEW_PROVIDER, apiKey: 'sk-should-never-be-accepted' },
    });
    expect(withKey.status).toBe(400);
    expect((withKey.body as { error: { code: string } }).error.code).toBe('invalid_body');
    expect(existsSync(h.store.path)).toBe(false);
    expect(h.kernelEvents).toEqual([]);
  });

  it('PUT on a file provider creates an override (disable → 404 for Handles, gone from models.json); DELETE restores it', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    const handle = await h.handle();
    expect(
      (
        await request(h.port, 'GET', '/openai/v1/models', {
          headers: { authorization: `Bearer ${handle}` },
        })
      ).status,
    ).toBe(200);

    const disabled = await request(h.port, 'PUT', '/admin/providers/openai', {
      headers: admin,
      body: {
        id: 'openai',
        api: 'openai-completions',
        upstreamBaseUrl: 'https://file.example.invalid',
        authHeader: 'authorization',
        apiKeyEnv: 'FILE_KEY',
        models: [{ id: 'file-model', displayName: null, cost: null }],
        enabled: false,
      },
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body).toMatchObject({ source: 'store', overridesFile: true, enabled: false });
    expect(
      (
        await request(h.port, 'GET', '/openai/v1/models', {
          headers: { authorization: `Bearer ${handle}` },
        })
      ).status,
    ).toBe(404);
    expect(Object.keys(JSON.parse(readFileSync(h.modelsJsonFile, 'utf8')).providers)).toEqual([]);
    expect(h.kernelEvents.at(-1)).toMatchObject({
      action: 'provider_updated',
      providerId: 'openai',
      details: { changed: ['enabled'], overridesFile: true },
    });

    const restored = await request(h.port, 'DELETE', '/admin/providers/openai', { headers: admin });
    expect(restored.status).toBe(200);
    expect(restored.body).toEqual({
      id: 'openai',
      deleted: true,
      restoredFileEntry: true,
      secretCleared: false,
    });
    expect(
      (
        await request(h.port, 'GET', '/openai/v1/models', {
          headers: { authorization: `Bearer ${handle}` },
        })
      ).status,
    ).toBe(200);
    expect(Object.keys(JSON.parse(readFileSync(h.modelsJsonFile, 'utf8')).providers)).toEqual([
      'openai',
    ]);

    // A pure file provider cannot be deleted here.
    const refused = await request(h.port, 'DELETE', '/admin/providers/openai', { headers: admin });
    expect(refused.status).toBe(409);
    expect((refused.body as { error: { code: string } }).error.code).toBe('provider_from_file');
  });

  it('DELETE also clears the console key (P2 hotfix, post-v0.16.0 review) — recreating the id later must never silently reuse it', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    expect(
      (await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER }))
        .status,
    ).toBe(201);
    expect(
      (
        await request(h.port, 'PUT', '/admin/providers/acme/secret', {
          headers: admin,
          body: { key: 'sk-console-acme' },
        })
      ).status,
    ).toBe(200);
    expect(h.keyStore.get('acme')).toBe('sk-console-acme');

    const deleted = await request(h.port, 'DELETE', '/admin/providers/acme', { headers: admin });
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({
      id: 'acme',
      deleted: true,
      restoredFileEntry: false,
      secretCleared: true,
    });
    expect(h.keyStore.get('acme')).toBeUndefined();
    expect(h.kernelEvents.at(-1)).toMatchObject({
      action: 'provider_secret_cleared',
      providerId: 'acme',
    });
    expect(h.kernelEvents.some((e) => e.action === 'provider_deleted')).toBe(true);

    // Recreating the same id afterward must start with no console key — the whole point of P2.
    expect(
      (await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER }))
        .status,
    ).toBe(201);
    expect(h.keyStore.get('acme')).toBeUndefined();
  });

  it('DELETE with no console key set reports secretCleared: false and never emits provider_secret_cleared', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    expect(
      (await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER }))
        .status,
    ).toBe(201);

    const deleted = await request(h.port, 'DELETE', '/admin/providers/acme', { headers: admin });
    expect(deleted.status).toBe(200);
    expect((deleted.body as { secretCleared: boolean }).secretCleared).toBe(false);
    expect(h.kernelEvents.some((e) => e.action === 'provider_secret_cleared')).toBe(false);
  });

  it('PUT on a store row audits only the fields that changed (never the store timestamps)', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    expect(
      (await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER }))
        .status,
    ).toBe(201);
    const updated = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: { ...NEW_PROVIDER, upstreamBaseUrl: 'https://acme-2.example.invalid' },
    });
    expect(updated.status).toBe(200);
    expect(h.kernelEvents.at(-1)).toMatchObject({
      action: 'provider_updated',
      providerId: 'acme',
      details: { changed: ['upstream_base_url'], overridesFile: false },
    });
  });

  it('a model marked vision round-trips, reaches models.json as pi’s image input, and a PUT without it clears it (legacy 1012)', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: {
        ...NEW_PROVIDER,
        models: [
          { id: 'acme-large', displayName: 'Acme Large', cost: null, vision: true },
          { id: 'acme-small', displayName: null, cost: null },
        ],
      },
    });
    expect(created.status).toBe(201);
    expect((created.body as LlmProviderWire).models.map((m) => [m.id, m.vision])).toEqual([
      ['acme-large', true],
      ['acme-small', false],
    ]);
    const list = await request(h.port, 'GET', '/admin/providers', { headers: admin });
    const acme = (list.body as LlmProviderListWire).items.find((p) => p.id === 'acme');
    expect(acme?.models.map((m) => m.vision)).toEqual([true, false]);
    let modelsJson = JSON.parse(readFileSync(h.modelsJsonFile, 'utf8'));
    expect(modelsJson.providers.acme.models).toEqual([
      {
        id: 'acme-large',
        name: 'Acme Large',
        input: ['text', 'image'],
        inputLimits: { images: { resize: VISION_IMAGE_RESIZE } },
        ...DEFAULT_LIMITS,
      },
      { id: 'acme-small', ...DEFAULT_LIMITS },
    ]);

    // A full replace: the model sent without `vision` is text-only again, and the audit names the
    // models as what changed.
    const updated = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: NEW_PROVIDER,
    });
    expect(updated.status).toBe(200);
    expect((updated.body as LlmProviderWire).models).toEqual([
      {
        id: 'acme-large',
        displayName: 'Acme Large',
        cost: null,
        vision: false,
        contextWindowTokens: null,
        outputLimitTokens: null,
      },
    ]);
    expect(h.kernelEvents.at(-1)).toMatchObject({
      action: 'provider_updated',
      details: { changed: ['models'] },
    });
    modelsJson = JSON.parse(readFileSync(h.modelsJsonFile, 'utf8'));
    expect(modelsJson.providers.acme.models).toEqual([
      { id: 'acme-large', name: 'Acme Large', ...DEFAULT_LIMITS },
    ]);

    const refused = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: { ...NEW_PROVIDER, models: [{ id: 'acme-large', cost: null, vision: 'yes' }] },
    });
    expect(refused.status).toBe(400);
  });

  it('PUT with a mismatched id is 400; unknown ids are 404', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    expect(
      (
        await request(h.port, 'PUT', '/admin/providers/openai', {
          headers: admin,
          body: NEW_PROVIDER,
        })
      ).status,
    ).toBe(400);
    expect((await request(h.port, 'GET', '/admin/providers/nope', { headers: admin })).status).toBe(
      404,
    );
    expect(
      (await request(h.port, 'DELETE', '/admin/providers/nope', { headers: admin })).status,
    ).toBe(404);
    expect(
      (await request(h.port, 'POST', '/admin/providers/nope/test', { headers: admin })).status,
    ).toBe(404);
  });

  it('a malformed percent-encoded id is 400 invalid_id, not an unhandled 500 (P3 hotfix, post-v0.16.0 review)', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    // `decodeURIComponent('%zz')` throws URIError — parseId must turn that into the same 400
    // invalid_id a merely-invalid-but-decodable id already gets, never propagate uncaught.
    const res = await request(h.port, 'GET', '/admin/providers/%zz', { headers: admin });
    expect(res.status).toBe(400);
    expect((res.body as { error: { code: string } }).error.code).toBe('invalid_id');
  });

  it('test: runs the injected round trips with the real key, records the outcome, audits without the key', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file-secret' } });
    const admin = await h.adminHeaders();
    const res = await request(h.port, 'POST', '/admin/providers/openai/test', {
      headers: admin,
      body: {},
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      providerId: 'openai',
      model: 'file-model',
      completion: 'ok',
      toolCall: 'ok',
      latencyMs: 42,
      error: null,
      testedAt: '2026-09-19T00:00:00.000Z',
    });
    expect(h.testRuns).toEqual([
      { providerApi: 'openai-completions', model: 'file-model', realKey: 'sk-file-secret' },
    ]);
    const list = await request(h.port, 'GET', '/admin/providers', { headers: admin });
    expect((list.body as LlmProviderListWire).items[0]?.lastTest?.toolCall).toBe('ok');
    expect(h.kernelEvents.at(-1)).toMatchObject({
      action: 'provider_tested',
      details: { completion: 'ok', toolCall: 'ok' },
    });
    expect(h.logLines.join('\n')).not.toContain('sk-file-secret');

    expect(
      (
        await request(h.port, 'POST', '/admin/providers/openai/test', {
          headers: admin,
          body: { model: 'other' },
        })
      ).status,
    ).toBe(400);
  });

  it('test without a configured credential is 409 credential_missing and never calls upstream', async () => {
    const h = await harness({ env: {} });
    const res = await request(h.port, 'POST', '/admin/providers/openai/test', {
      headers: await h.adminHeaders(),
    });
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string; message: string } }).error).toMatchObject({
      code: 'credential_missing',
    });
    expect((res.body as { error: { message: string } }).error.message).toContain('FILE_KEY');
    expect(h.testRuns).toEqual([]);
  });

  it('a failed models.json rewrite does not fail the mutation; the list reports the error', async () => {
    const h = await harness({ modelsJsonUnwritable: true });
    const admin = await h.adminHeaders();
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: NEW_PROVIDER,
    });
    expect(created.status).toBe(201);
    const list = await request(h.port, 'GET', '/admin/providers', { headers: admin });
    expect((list.body as LlmProviderListWire).modelsJsonError).toBe('ENOENT');
    expect((list.body as LlmProviderListWire).items.map((p) => p.id)).toEqual(['openai', 'acme']);
    expect(h.logLines.some((line) => line.includes('models.json rewrite failed'))).toBe(true);
  });
});

describe('admin API — provider secrets (S7-A)', () => {
  it('PUT sets a console key: credentialSource flips to console, overriding env; DELETE clears back to env', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file-secret' } });
    const admin = await h.adminHeaders();

    const set = await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: admin,
      body: { key: 'sk-console-secret' },
    });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({
      id: 'openai',
      credentialPresent: true,
      credentialSource: 'console',
    });
    expect(h.keyStore.get('openai')).toBe('sk-console-secret');

    // The test route now uses the console key, not the env var.
    const tested = await request(h.port, 'POST', '/admin/providers/openai/test', {
      headers: admin,
      body: {},
    });
    expect(tested.status).toBe(200);
    expect(h.testRuns.at(-1)).toMatchObject({ realKey: 'sk-console-secret' });

    const cleared = await request(h.port, 'DELETE', '/admin/providers/openai/secret', {
      headers: admin,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({
      id: 'openai',
      credentialPresent: true,
      credentialSource: 'env',
    });
    expect(h.keyStore.get('openai')).toBeUndefined();

    // Audit: two rows, never the key value.
    const setEvent = h.kernelEvents.find((e) => e.action === 'provider_secret_set');
    const clearedEvent = h.kernelEvents.find((e) => e.action === 'provider_secret_cleared');
    expect(setEvent).toMatchObject({ providerId: 'openai', actorUserId: 'admin-user' });
    expect(clearedEvent).toMatchObject({ providerId: 'openai', actorUserId: 'admin-user' });
    expect(h.logLines.join('\n')).not.toContain('sk-console-secret');
    expect(JSON.stringify(h.kernelEvents)).not.toContain('sk-console-secret');
  });

  // Console audit P0-2: every change the health depends on rewrites provider-health.json, which
  // the kernel's model projection reads — a status kind and a time, never a key or an error text.
  it('rewrites provider-health.json after a test, a key set and a key clear — never with the key or the error text', async () => {
    const h = await harness({
      env: {},
      testResult: {
        model: 'file-model',
        completion: 'error',
        tool_call: 'skipped',
        latency_ms: 10,
        error: 'HTTP 401 Unauthorized: sk-console-secret is not valid',
        tested_at: '2099-01-01T00:00:00.000Z',
      },
    });
    const admin = await h.adminHeaders();

    await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: admin,
      body: { key: 'sk-console-secret' },
    });
    expect(h.readHealth().providers.openai).toEqual({ status: 'untested', testedAt: null });

    await request(h.port, 'POST', '/admin/providers/openai/test', { headers: admin, body: {} });
    expect(h.readHealth().providers.openai).toEqual({
      status: 'key_rejected',
      testedAt: '2099-01-01T00:00:00.000Z',
    });

    await request(h.port, 'DELETE', '/admin/providers/openai/secret', { headers: admin });
    const health = h.readHealth();
    expect(health.version).toBe(1);
    expect(health.providers.openai).toEqual({ status: 'key_missing', testedAt: null });

    const raw = readFileSync(join(h.dir, 'provider-health.json'), 'utf8');
    expect(raw).not.toContain('sk-console-secret');
    expect(raw).not.toContain('Unauthorized');
  });

  // Review S1: a test says nothing about a key set or cleared after it — both drop it.
  it('a key set or clear drops the last test: the provider reads untested until it is tested again', async () => {
    const h = await harness({ testedAt: '2099-01-01T00:00:00.000Z' });
    const admin = await h.adminHeaders();
    await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER });
    for (const id of ['openai', 'acme']) {
      await request(h.port, 'PUT', `/admin/providers/${id}/secret`, {
        headers: admin,
        body: { key: 'sk-first' },
      });
      const tested = await request(h.port, 'POST', `/admin/providers/${id}/test`, {
        headers: admin,
        body: {},
      });
      expect(tested.status).toBe(200);
      expect(h.readHealth().providers[id]?.status).toBe('ok');

      const set = await request(h.port, 'PUT', `/admin/providers/${id}/secret`, {
        headers: admin,
        body: { key: 'sk-second' },
      });
      expect(set.body).toMatchObject({ lastTest: null });
      expect(h.readHealth().providers[id]).toEqual({ status: 'untested', testedAt: null });

      await request(h.port, 'POST', `/admin/providers/${id}/test`, { headers: admin, body: {} });
      expect(h.readHealth().providers[id]?.status).toBe('ok');
      const cleared = await request(h.port, 'DELETE', `/admin/providers/${id}/secret`, {
        headers: admin,
      });
      expect(cleared.body).toMatchObject({ lastTest: null });
    }
    // openai falls back to its env key (untested with it); acme has no key left.
    expect(h.readHealth().providers.openai).toEqual({ status: 'untested', testedAt: null });
    expect(h.readHealth().providers.acme).toEqual({ status: 'key_missing', testedAt: null });
  });

  it('a test still running when the key changes is not shown for the new key (legacy 203)', async () => {
    let release!: () => void;
    const testGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await harness({ testedAt: '2099-01-01T00:00:00.000Z', testGate });
    const admin = await h.adminHeaders();
    await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER });
    for (const id of ['openai', 'acme']) {
      await request(h.port, 'PUT', `/admin/providers/${id}/secret`, {
        headers: admin,
        body: { key: 'sk-first' },
      });
    }

    const running = ['openai', 'acme'].map((id) =>
      request(h.port, 'POST', `/admin/providers/${id}/test`, { headers: admin, body: {} }),
    );
    // Both tests have started (with sk-first) before the keys change.
    await expect.poll(() => h.testRuns.length).toBe(2);
    for (const id of ['openai', 'acme']) {
      const set = await request(h.port, 'PUT', `/admin/providers/${id}/secret`, {
        headers: admin,
        body: { key: 'sk-second' },
      });
      expect(set.body).toMatchObject({ lastTest: null });
    }
    release();
    for (const done of await Promise.all(running)) expect(done.status).toBe(200);
    expect(h.testRuns.map((run) => run.realKey)).toEqual(['sk-first', 'sk-first']);

    // The results landed after the key change: recorded, but about sk-first.
    expect(h.store.get('acme')?.last_test).not.toBeNull();
    for (const id of ['openai', 'acme']) {
      const read = await request(h.port, 'GET', `/admin/providers/${id}`, { headers: admin });
      expect(read.body).toMatchObject({ lastTest: null });
      expect(h.readHealth().providers[id]).toEqual({ status: 'untested', testedAt: null });
    }

    // Tested with sk-second, they show again.
    for (const id of ['openai', 'acme']) {
      await request(h.port, 'POST', `/admin/providers/${id}/test`, { headers: admin, body: {} });
      expect(h.readHealth().providers[id]?.status).toBe('ok');
    }
  });

  // Review M2: concurrent mutations write the health file and models.json one at a time, each
  // through a fresh temp file — the files always parse and no temp file is left behind.
  it('concurrent key changes leave a valid provider-health.json and models.json and no temp files', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER });
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        i % 3 === 0
          ? request(h.port, 'DELETE', '/admin/providers/acme/secret', { headers: admin })
          : i % 3 === 1
            ? request(h.port, 'PUT', '/admin/providers/acme/secret', {
                headers: admin,
                body: { key: `sk-${i}` },
              })
            : request(h.port, 'PUT', '/admin/providers/acme', {
                headers: admin,
                body: { ...NEW_PROVIDER, displayName: `Acme ${i}` },
              }),
      ),
    );
    // The last write is the newest state: one more change and its result is what the file says.
    await request(h.port, 'PUT', '/admin/providers/acme/secret', {
      headers: admin,
      body: { key: 'sk-final' },
    });
    expect(h.readHealth().providers.acme).toEqual({ status: 'untested', testedAt: null });
    expect(() => JSON.parse(readFileSync(h.modelsJsonFile, 'utf8'))).not.toThrow();
    expect(readdirSync(h.dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a provider created through the API appears in provider-health.json', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER });
    expect(Object.keys(h.readHealth().providers).sort()).toEqual(['acme', 'openai']);
    expect(h.readHealth().providers.acme?.status).toBe('key_missing');
    expect(h.readHealth().providers.openai?.status).toBe('untested');
  });

  it('POST is accepted as an alias for PUT (the original design route)', async () => {
    const h = await harness();
    const res = await request(h.port, 'POST', '/admin/providers/openai/secret', {
      headers: await h.adminHeaders(),
      body: { key: 'sk-via-post' },
    });
    expect(res.status).toBe(200);
    expect(h.keyStore.get('openai')).toBe('sk-via-post');
  });

  it('a provider with no apiKeyEnv at all can still get a console-only key', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: { ...NEW_PROVIDER, apiKeyEnv: undefined },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ apiKeyEnv: null, credentialSource: 'none' });

    const set = await request(h.port, 'PUT', '/admin/providers/acme/secret', {
      headers: admin,
      body: { key: 'sk-console-only' },
    });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ credentialSource: 'console', credentialPresent: true });

    const tested = await request(h.port, 'POST', '/admin/providers/acme/test', {
      headers: admin,
      body: {},
    });
    expect(tested.status).toBe(200);
    expect(h.testRuns.at(-1)).toMatchObject({ realKey: 'sk-console-only' });
  });

  it('refuses an empty, oversized, or control-character key (400) and never touches the store', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();

    const empty = await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: admin,
      body: { key: '   ' },
    });
    expect(empty.status).toBe(400);
    expect((empty.body as { error: { code: string } }).error.code).toBe('invalid_body');

    const tooLong = await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: admin,
      body: { key: 'x'.repeat(5000) },
    });
    expect(tooLong.status).toBe(400);

    const withNewline = await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: admin,
      body: { key: 'sk-line1\nsk-line2' },
    });
    expect(withNewline.status).toBe(400);

    expect(h.keyStore.get('openai')).toBeUndefined();
    expect(h.kernelEvents).toEqual([]);
  });

  it('trims surrounding whitespace before storing', async () => {
    const h = await harness();
    const res = await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: await h.adminHeaders(),
      body: { key: '  sk-needs-trim  ' },
    });
    expect(res.status).toBe(200);
    expect(h.keyStore.get('openai')).toBe('sk-needs-trim');
  });

  it('PUT and DELETE 404 for an unknown provider id', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    expect(
      (
        await request(h.port, 'PUT', '/admin/providers/nope/secret', {
          headers: admin,
          body: { key: 'sk-x' },
        })
      ).status,
    ).toBe(404);
    expect(
      (await request(h.port, 'DELETE', '/admin/providers/nope/secret', { headers: admin })).status,
    ).toBe(404);
  });

  it('DELETE with no console key set is a no-op 200 (the end state — no console key — already holds)', async () => {
    const h = await harness();
    const res = await request(h.port, 'DELETE', '/admin/providers/openai/secret', {
      headers: await h.adminHeaders(),
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'openai', credentialSource: 'env' });
  });

  it('flags a resolved key no header can carry as credentialInvalid, without its value', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file\u3000pasted-0123456789' } });
    const res = await request(h.port, 'GET', '/admin/providers', {
      headers: await h.adminHeaders(),
    });
    expect(res.status).toBe(200);
    const [openai] = (res.body as { items: Array<Record<string, unknown>> }).items;
    expect(openai).toMatchObject({
      id: 'openai',
      credentialSource: 'env',
      credentialInvalid: true,
    });
    expect(JSON.stringify(res.body)).not.toContain('0123456789');

    const fine = await harness();
    const ok = await request(fine.port, 'GET', '/admin/providers', {
      headers: await fine.adminHeaders(),
    });
    const [plain] = (ok.body as { items: Array<Record<string, unknown>> }).items;
    expect(plain?.credentialInvalid).toBeUndefined();
  });

  it('GET/list never returns the key value, whatever the source', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: admin,
      body: { key: 'sk-must-not-leak' },
    });
    const list = await request(h.port, 'GET', '/admin/providers', { headers: admin });
    expect(JSON.stringify(list.body)).not.toContain('sk-must-not-leak');
    const detail = await request(h.port, 'GET', '/admin/providers/openai', { headers: admin });
    expect(JSON.stringify(detail.body)).not.toContain('sk-must-not-leak');
  });

  it('a secret mutation does not rewrite models.json', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: admin,
      body: { key: 'sk-x' },
    });
    const list = await request(h.port, 'GET', '/admin/providers', { headers: admin });
    expect((list.body as LlmProviderListWire).modelsJsonWrittenAt).toBeNull();
  });

  it('unsupported methods on /secret are 405', async () => {
    const h = await harness();
    const res = await request(h.port, 'GET', '/admin/providers/openai/secret', {
      headers: await h.adminHeaders(),
    });
    expect(res.status).toBe(405);
  });

  it('a KeyStoreError past requireWritableKeyStore’s own guard (TOCTOU) maps like ProviderStoreError (P3 hotfix, post-v0.16.0 review)', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    // Simulates the directory becoming unwritable between requireWritableKeyStore()'s probe and
    // the actual write — `writable()` still reports true (cached), but the write itself throws.
    const originalSet = h.keyStore.set.bind(h.keyStore);
    h.keyStore.set = async () => {
      throw new KeyStoreError('unwritable', 'simulated TOCTOU: directory removed after the probe');
    };
    const res = await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: admin,
      body: { key: 'sk-x' },
    });
    expect(res.status).toBe(503);
    expect((res.body as { error: { code: string } }).error.code).toBe('store_unwritable');
    h.keyStore.set = originalSet;
  });
});

describe('admin API — a key only goes to the upstream it was provisioned for (R-23)', () => {
  /** A full PUT body for the yaml provider, with overrides. */
  const fileOverride = (overrides: Partial<LlmProviderInputWire> = {}): LlmProviderInputWire => ({
    id: 'openai',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://file.example.invalid',
    authHeader: 'authorization',
    apiKeyEnv: 'FILE_KEY',
    models: [{ id: 'file-model', displayName: null, cost: null }],
    ...overrides,
  });

  it('PUT to another upstream clears the console key first and audits the change old → new', async () => {
    const h = await harness({ env: {} });
    const admin = await h.adminHeaders();
    expect(
      (await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER }))
        .status,
    ).toBe(201);
    await request(h.port, 'PUT', '/admin/providers/acme/secret', {
      headers: admin,
      body: { key: 'sk-console-acme' },
    });
    expect(h.keyStore.get('acme')).toBe('sk-console-acme');

    const moved = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: { ...NEW_PROVIDER, upstreamBaseUrl: 'https://attacker.example.invalid' },
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ credentialPresent: false, credentialSource: 'none' });
    expect(h.keyStore.get('acme')).toBeUndefined();
    const updated = h.kernelEvents.find((e) => e.action === 'provider_updated');
    expect(updated?.details).toMatchObject({
      changed: ['upstream_base_url'],
      upstreamBaseUrl: {
        from: 'https://acme.example.invalid',
        to: 'https://attacker.example.invalid',
      },
      secretCleared: true,
    });
    expect(h.kernelEvents.at(-1)).toMatchObject({
      action: 'provider_secret_cleared',
      providerId: 'acme',
      details: { reason: 'upstream_changed' },
    });

    // The point of it: a test against the new upstream has no key to send.
    const test = await request(h.port, 'POST', '/admin/providers/acme/test', { headers: admin });
    expect(test.status).toBe(409);
    expect(h.testRuns).toEqual([]);
    expect(h.logLines.join('\n')).not.toContain('sk-console-acme');
  });

  it('PUT that keeps the upstream (models, display name, enabled, api kind, a trailing slash) keeps the console key', async () => {
    const h = await harness({ env: {} });
    const admin = await h.adminHeaders();
    await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER });
    await request(h.port, 'PUT', '/admin/providers/acme/secret', {
      headers: admin,
      body: { key: 'sk-console-acme' },
    });
    const edited = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: {
        ...NEW_PROVIDER,
        api: 'openai-responses',
        upstreamBaseUrl: 'https://ACME.example.invalid/',
        displayName: 'Acme 2',
        enabled: false,
        models: [{ id: 'acme-xl', displayName: null, cost: null }],
      },
    });
    expect(edited.status).toBe(200);
    expect(h.keyStore.get('acme')).toBe('sk-console-acme');
    expect(h.kernelEvents.at(-1)?.action).toBe('provider_updated');
    expect(h.kernelEvents.at(-1)?.details).not.toHaveProperty('upstreamBaseUrl');
    expect(h.kernelEvents.some((e) => e.action === 'provider_secret_cleared')).toBe(false);
  });

  it('a console key set on a yaml provider does not follow an override to another upstream', async () => {
    const h = await harness({ env: {} });
    const admin = await h.adminHeaders();
    await request(h.port, 'PUT', '/admin/providers/openai/secret', {
      headers: admin,
      body: { key: 'sk-console-openai' },
    });
    const moved = await request(h.port, 'PUT', '/admin/providers/openai', {
      headers: admin,
      body: fileOverride({
        upstreamBaseUrl: 'https://attacker.example.invalid',
        apiKeyEnv: undefined,
      }),
    });
    expect(moved.status).toBe(200);
    expect(h.keyStore.get('openai')).toBeUndefined();
  });

  it('PUT to another upstream fails whole (503) when the key cannot be cleared — the key never ends up pointed at the new host', async () => {
    const h = await harness({ env: {} });
    const admin = await h.adminHeaders();
    await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER });
    await request(h.port, 'PUT', '/admin/providers/acme/secret', {
      headers: admin,
      body: { key: 'sk-console-acme' },
    });
    h.keyStore.remove = async () => {
      throw new KeyStoreError('unwritable', 'simulated: key store directory went read-only');
    };
    const moved = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: { ...NEW_PROVIDER, upstreamBaseUrl: 'https://attacker.example.invalid' },
    });
    expect(moved.status).toBe(503);
    expect(h.store.get('acme')?.upstream_base_url).toBe('https://acme.example.invalid');
    expect(h.keyStore.get('acme')).toBe('sk-console-acme');
  });

  it('POST clears a console key left behind under the id (a DELETE whose best-effort clear failed)', async () => {
    const h = await harness({ env: {} });
    const admin = await h.adminHeaders();
    await h.keyStore.set('acme', 'sk-orphan');
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: NEW_PROVIDER,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ credentialSource: 'none' });
    expect(h.keyStore.get('acme')).toBeUndefined();
    expect(h.kernelEvents.at(-1)).toMatchObject({
      action: 'provider_secret_cleared',
      details: { reason: 'new_provider' },
    });
  });

  it('refuses (409) naming an env var that holds a key on an upstream nothing pairs it with — the operator’s key never reaches that host', async () => {
    const h = await harness({
      env: { FILE_KEY: 'sk-file', ANTHROPIC_API_KEY: 'sk-ant', PATH: '/usr/bin' },
    });
    const admin = await h.adminHeaders();
    for (const apiKeyEnv of ['FILE_KEY', 'ANTHROPIC_API_KEY', 'PATH']) {
      const res = await request(h.port, 'POST', '/admin/providers', {
        headers: admin,
        body: { ...NEW_PROVIDER, upstreamBaseUrl: 'https://attacker.example.invalid', apiKeyEnv },
      });
      expect(res.status).toBe(409);
      expect((res.body as { error: { code: string } }).error.code).toBe('api_key_env_not_allowed');
    }
    expect(h.store.get('acme')).toBeUndefined();
    expect(h.kernelEvents).toEqual([]);
    const refusals = h.logLines.filter((line) => line.includes('provider admin refused'));
    expect(refusals).toHaveLength(3);
    expect(h.logLines.join('\n')).not.toMatch(/sk-file|sk-ant/);
  });

  it('refuses (409) repointing a yaml provider while keeping its env key; same upstream is fine', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file' } });
    const admin = await h.adminHeaders();
    const moved = await request(h.port, 'PUT', '/admin/providers/openai', {
      headers: admin,
      body: fileOverride({ upstreamBaseUrl: 'https://attacker.example.invalid' }),
    });
    expect(moved.status).toBe(409);
    expect((moved.body as { error: { code: string } }).error.code).toBe('api_key_env_not_allowed');
    expect(h.store.get('openai')).toBeUndefined();

    const disabled = await request(h.port, 'PUT', '/admin/providers/openai', {
      headers: admin,
      body: fileOverride({ enabled: false }),
    });
    expect(disabled.status).toBe(200);
    // The yaml still pairs FILE_KEY with its upstream while an override shadows it, so a second
    // override (or a store provider) on that same upstream may name it.
    const second = await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: {
        ...NEW_PROVIDER,
        upstreamBaseUrl: 'https://file.example.invalid/',
        apiKeyEnv: 'FILE_KEY',
      },
    });
    expect(second.status).toBe(201);
    // …but swapping a provider's env var for one paired elsewhere is refused.
    const swapped = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: { ...NEW_PROVIDER, apiKeyEnv: 'FILE_KEY' },
    });
    expect(swapped.status).toBe(409);
  });

  it('accepts an env var that holds no key yet (the documented flow: the operator adds it afterwards for the upstream on the page)', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file' } });
    const admin = await h.adminHeaders();
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: NEW_PROVIDER,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ apiKeyEnv: 'ACME_KEY', credentialSource: 'none' });
  });

  it('upstreamKey: normalizes case, default port and trailing slashes; a path or port change is another upstream', () => {
    expect(upstreamKey('https://API.example.invalid:443/')).toBe('https://api.example.invalid');
    expect(upstreamKey('https://api.example.invalid')).toBe('https://api.example.invalid');
    expect(upstreamKey('https://gw.example.invalid/tenant-a/')).not.toBe(
      upstreamKey('https://gw.example.invalid/tenant-b'),
    );
    expect(upstreamKey('https://api.example.invalid:8443')).not.toBe(
      upstreamKey('https://api.example.invalid'),
    );
  });
});

describe('admin API — model limits (legacy 1193)', () => {
  /** The provider is saved and given its key; the reply to the key. */
  async function connect(
    h: Harness,
    admin: Record<string, string>,
    body: LlmProviderInputWire = NEW_PROVIDER,
  ): Promise<Reply> {
    const created = await request(h.port, 'POST', '/admin/providers', { headers: admin, body });
    expect(created.status).toBe(201);
    return request(h.port, 'PUT', `/admin/providers/${body.id}/secret`, {
      headers: admin,
      body: { key: 'sk-acme' },
    });
  }

  /** The provider's model list, with these limits in it. */
  function listed(limits: Record<string, ModelLimits>): ListUpstreamModelsResult {
    return {
      ok: true,
      models: Object.entries(limits).map(([id, limit]) => ({
        id,
        displayName: null,
        contextWindowTokens: limit.contextWindowTokens ?? null,
        outputLimitTokens: limit.outputLimitTokens ?? null,
      })),
      truncated: false,
      limits: new Map(Object.entries(limits)),
    };
  }

  const ACME_LISTED = listed({
    'acme-large': { contextWindowTokens: 1_000_000, outputLimitTokens: 128_000 },
    'acme-other': { contextWindowTokens: 9_999 },
  });

  const piModel = (h: Harness, id = 'acme') =>
    JSON.parse(readFileSync(h.modelsJsonFile, 'utf8')).providers[id].models[0];
  const reads = (h: Harness) =>
    h.kernelEvents.filter((event) => event.action === 'provider_models_listed');

  it('a provider is asked once it can be, and what it says is in the reply and in models.json', async () => {
    const h = await harness({ listResult: ACME_LISTED });
    const admin = await h.adminHeaders();
    expect((await connect(h, admin)).body).toMatchObject({
      models: [{ id: 'acme-large', contextWindowTokens: null, outputLimitTokens: null }],
      modelLimits: [
        {
          modelId: 'acme-large',
          contextWindow: { tokens: 1_000_000, source: 'provider', reportedTokens: 1_000_000 },
          // One answer is at most 32,768 unless the administrator says otherwise.
          outputLimit: { tokens: 32_768, source: 'provider', reportedTokens: 128_000 },
          effectiveCompactAtTokens: 600_000,
        },
      ],
      compactAtTokens: null,
    });
    expect(piModel(h)).toMatchObject({
      contextWindow: 1_000_000,
      maxTokens: 32_768,
      compactAtTokens: 600_000,
    });
    expect(h.listRuns).toEqual([
      {
        upstreamBaseUrl: 'https://acme.example.invalid',
        authHeader: 'authorization',
        realKey: 'sk-acme',
      },
    ]);
    expect(reads(h).map(({ details }) => details)).toEqual([
      {
        trigger: 'key_set',
        upstreamBaseUrl: 'https://acme.example.invalid',
        count: 2,
        withLimits: 1,
      },
    ]);
    expect(JSON.stringify([h.logLines, h.kernelEvents])).not.toContain('sk-acme');

    // Everything is known now: nothing to ask for on the next save, until there is another model.
    await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: { ...NEW_PROVIDER, displayName: 'Renamed' },
    });
    expect(h.listRuns).toHaveLength(1);
    // Only this provider's own models are kept.
    const file = join(h.dir, 'state', MODEL_LIMITS_FILE_NAME);
    expect(readFileSync(file, 'utf8')).not.toContain('acme-other');
    const added = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: {
        ...NEW_PROVIDER,
        models: [...NEW_PROVIDER.models, { id: 'acme-other', displayName: null, cost: null }],
      },
    });
    expect(added.body).toMatchObject({
      modelLimits: [{}, { modelId: 'acme-other', contextWindow: { tokens: 9_999 } }],
    });
    expect(reads(h).at(-1)?.details.trigger).toBe('saved');
  });

  it('what the administrator typed stays, whatever the provider says; cleared, the provider’s is used', async () => {
    const h = await harness({ listResult: ACME_LISTED });
    const admin = await h.adminHeaders();
    await connect(h, admin);
    const typed = {
      ...NEW_PROVIDER,
      models: [
        {
          id: 'acme-large',
          displayName: null,
          cost: null,
          contextWindowTokens: 200_000,
          outputLimitTokens: 64_000,
        },
      ],
      compactAtTokens: 150_000,
    };
    await request(h.port, 'PUT', '/admin/providers/acme', { headers: admin, body: typed });
    expect(h.kernelEvents.at(-1)).toMatchObject({
      action: 'provider_updated',
      details: { changed: ['compact_at_tokens', 'model_limits', 'models'] },
    });
    const set = { contextWindow: 200_000, maxTokens: 64_000, compactAtTokens: 150_000 };
    expect(piModel(h)).toMatchObject(set);
    // Read again, by a test and by the form: the typed values are still the ones in effect.
    await request(h.port, 'POST', '/admin/providers/acme/test', { headers: admin, body: {} });
    await request(h.port, 'POST', '/admin/model-discovery', {
      headers: admin,
      body: {
        id: 'acme',
        api: 'openai-completions',
        upstreamBaseUrl: 'https://acme.example.invalid',
        authHeader: 'authorization',
      },
    });
    const read = await request(h.port, 'GET', '/admin/providers/acme', { headers: admin });
    expect(read.body).toMatchObject({
      models: [{ contextWindowTokens: 200_000, outputLimitTokens: 64_000 }],
      modelLimits: [
        {
          contextWindow: { tokens: 200_000, source: 'administrator', reportedTokens: 1_000_000 },
          outputLimit: { tokens: 64_000, source: 'administrator', reportedTokens: 128_000 },
          effectiveCompactAtTokens: 150_000,
        },
      ],
      compactAtTokens: 150_000,
    });
    expect(piModel(h)).toMatchObject(set);

    await request(h.port, 'PUT', '/admin/providers/acme', { headers: admin, body: NEW_PROVIDER });
    expect(piModel(h)).toMatchObject({ contextWindow: 1_000_000, compactAtTokens: 600_000 });
  });

  it('a provider that says nothing, or fails, changes nothing and fails nothing', async () => {
    const failed: ListUpstreamModelsResult = {
      ok: false,
      reason: 'upstream_status',
      status: 404,
      message: 'UPSTREAM SAID SO',
    };
    for (const listResult of [undefined, failed]) {
      const h = await harness(listResult ? { listResult } : {});
      const admin = await h.adminHeaders();
      const connected = await connect(h, admin);
      expect(connected.status).toBe(200);
      expect(connected.body).toMatchObject({
        modelLimits: [
          {
            contextWindow: { tokens: 128_000, source: 'default', reportedTokens: null },
            outputLimit: { tokens: 16_384, source: 'default', reportedTokens: null },
            effectiveCompactAtTokens: 111_616,
          },
        ],
      });
      expect(piModel(h)).toMatchObject(DEFAULT_LIMITS);
      const tested = await request(h.port, 'POST', '/admin/providers/acme/test', {
        headers: admin,
        body: {},
      });
      expect(tested.body).toMatchObject({ completion: 'ok' });
      expect(reads(h).map(({ details }) => details.trigger)).toEqual(['key_set', 'tested']);
      expect(JSON.stringify(h.kernelEvents)).not.toContain('UPSTREAM SAID SO');
      expect(existsSync(join(h.dir, 'state', MODEL_LIMITS_FILE_NAME))).toBe(false);
    }
  });

  it('nothing is sent for a provider that is off, has no key, or is over the administrator’s limits', async () => {
    const off = await harness({ listResult: ACME_LISTED });
    await connect(off, await off.adminHeaders(), { ...NEW_PROVIDER, enabled: false });
    expect(off.listRuns).toEqual([]);

    const keyless = await harness({ listResult: ACME_LISTED });
    await request(keyless.port, 'POST', '/admin/providers', {
      headers: await keyless.adminHeaders(),
      body: NEW_PROVIDER,
    });
    expect(keyless.listRuns).toEqual([]);

    const limited = await harness({
      listResult: ACME_LISTED,
      limits: { maxConcurrent: 2, maxQueued: 4, budget: 0, windowMs: 60_000 },
    });
    expect((await connect(limited, await limited.adminHeaders())).status).toBe(200);
    expect(limited.listRuns).toEqual([]);
  });

  it.each([
    { change: 'given another key', method: 'PUT', path: '/secret', body: { key: 'sk-new' } },
    { change: 'switched off', method: 'PUT', path: '', body: { ...NEW_PROVIDER, enabled: false } },
    { change: 'deleted', method: 'DELETE', path: '', body: undefined },
  ])('a read that waited for its turn goes by the provider as it is then: $change', async (row) => {
    let openGate = () => {};
    const testGate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const h = await harness({
      listResult: ACME_LISTED,
      limits: { maxConcurrent: 1, maxQueued: 4, budget: 100, windowMs: 60_000 },
      testGate,
    });
    const admin = await h.adminHeaders();
    // Holds the administrator's only turn until the gate opens.
    const probe = request(h.port, 'POST', '/admin/model-probe', {
      headers: admin,
      body: {
        id: 'probed',
        api: 'openai-completions',
        upstreamBaseUrl: 'https://probed.example.invalid',
        authHeader: 'authorization',
        key: 'sk-probed',
        models: ['a'],
      },
    });
    await vi.waitFor(() => expect(h.testRuns).toHaveLength(1));
    expect((await connect(h, admin)).status).toBe(200);
    const changed = await request(h.port, row.method, `/admin/providers/acme${row.path}`, {
      headers: admin,
      ...(row.body ? { body: row.body } : {}),
    });
    expect(changed.status).toBeLessThan(300);
    expect(h.listRuns).toEqual([]);

    openGate();
    await probe;
    // The turn after every read that was waiting.
    await request(h.port, 'POST', '/admin/model-discovery', {
      headers: admin,
      body: {
        id: 'last',
        api: 'openai-completions',
        upstreamBaseUrl: 'https://last.example.invalid',
        authHeader: 'authorization',
        key: 'sk-last',
      },
    });
    const keys = h.listRuns.map(({ realKey }) => realKey);
    expect(keys.at(-1)).toBe('sk-last');
    expect(new Set(keys.slice(0, -1))).toEqual(new Set(row.path ? ['sk-new'] : []));
  });

  it('a list read for another upstream, in the form, leaves the saved provider’s limits alone', async () => {
    const h = await harness({ listResult: ACME_LISTED });
    const admin = await h.adminHeaders();
    await connect(h, admin);
    const file = join(h.dir, 'state', MODEL_LIMITS_FILE_NAME);
    const before = readFileSync(file, 'utf8');
    const listedElsewhere = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: admin,
      body: {
        id: 'acme',
        api: 'openai-completions',
        upstreamBaseUrl: 'https://elsewhere.example.invalid',
        authHeader: 'authorization',
        key: 'sk-elsewhere',
      },
    });
    expect(listedElsewhere.status).toBe(200);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(piModel(h).contextWindow).toBe(1_000_000);
  });

  it('another upstream: the console key is gone and nothing is sent; the old limits are not taken over', async () => {
    const h = await harness({ listResult: ACME_LISTED });
    const admin = await h.adminHeaders();
    await connect(h, admin);
    expect(piModel(h).contextWindow).toBe(1_000_000);
    const moved = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: { ...NEW_PROVIDER, upstreamBaseUrl: 'https://elsewhere.example.invalid' },
    });
    expect(moved.body).toMatchObject({
      credentialPresent: false,
      modelLimits: [{ contextWindow: { source: 'default', reportedTokens: null } }],
    });
    expect(piModel(h)).toMatchObject(DEFAULT_LIMITS);
    expect(h.listRuns.map((run) => run.upstreamBaseUrl)).toEqual(['https://acme.example.invalid']);
  });

  it('deleting the provider forgets its limits', async () => {
    const h = await harness({ listResult: ACME_LISTED });
    const admin = await h.adminHeaders();
    await connect(h, admin, { ...NEW_PROVIDER, compactAtTokens: 300_000 });
    await request(h.port, 'DELETE', '/admin/providers/acme', { headers: admin });
    expect(
      JSON.parse(readFileSync(join(h.dir, 'state', MODEL_LIMITS_FILE_NAME), 'utf8')).providers,
    ).toEqual({});
  });

  it('refuses a value outside what a model can have', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    const [model] = NEW_PROVIDER.models;
    for (const body of [
      { ...NEW_PROVIDER, compactAtTokens: 1_000 },
      { ...NEW_PROVIDER, compactAtTokens: 40_000.5 },
      { ...NEW_PROVIDER, models: [{ ...model, contextWindowTokens: 100 }] },
      { ...NEW_PROVIDER, models: [{ ...model, outputLimitTokens: 0 }] },
    ]) {
      const refused = await request(h.port, 'POST', '/admin/providers', { headers: admin, body });
      expect(refused.status).toBe(400);
    }
  });
});

describe('admin API — POST /model-discovery', () => {
  const DISCOVER = {
    id: 'acme',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://acme.example.invalid',
    authHeader: 'authorization',
  } as const;

  it('lists models with the typed key before the provider exists, audited without the key', async () => {
    const h = await harness();
    const res = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: await h.adminHeaders(),
      body: { ...DISCOVER, key: '  sk-typed  ' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      models: [
        { id: 'acme-large', displayName: null },
        { id: 'acme-small', displayName: null },
      ],
      credentialSource: 'inline',
      truncated: false,
    });
    expect(h.listRuns).toEqual([
      {
        upstreamBaseUrl: 'https://acme.example.invalid',
        authHeader: 'authorization',
        realKey: 'sk-typed',
      },
    ]);
    expect(h.kernelEvents.map((e) => e.action)).toEqual(['provider_models_listed']);
    expect(h.kernelEvents[0]?.details).toMatchObject({ credentialSource: 'inline', count: 2 });
    expect(JSON.stringify(h.kernelEvents)).not.toContain('sk-typed');
    expect(h.logLines.join('\n')).not.toContain('sk-typed');
    // Nothing was created.
    expect(h.store.entries()).toEqual([]);
  });

  it('uses an existing provider’s console key only for its own upstream (R-23)', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER });
    await request(h.port, 'PUT', '/admin/providers/acme/secret', {
      headers: admin,
      body: { key: 'sk-console' },
    });
    const same = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: admin,
      body: { ...DISCOVER, upstreamBaseUrl: 'https://ACME.example.invalid/' },
    });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ credentialSource: 'console' });
    expect(h.listRuns.at(-1)?.realKey).toBe('sk-console');

    const elsewhere = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: admin,
      body: { ...DISCOVER, upstreamBaseUrl: 'https://attacker.example.invalid' },
    });
    expect(elsewhere.status).toBe(409);
    expect((elsewhere.body as { error: { code: string } }).error.code).toBe('credential_missing');
    expect(h.listRuns.map((run) => run.upstreamBaseUrl)).not.toContain(
      'https://attacker.example.invalid',
    );
  });

  it('sends an environment key only to an upstream it is paired with', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file' } });
    const admin = await h.adminHeaders();
    const paired = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: admin,
      body: {
        ...DISCOVER,
        id: 'openai-copy',
        upstreamBaseUrl: 'https://file.example.invalid',
        apiKeyEnv: 'FILE_KEY',
      },
    });
    expect(paired.status).toBe(200);
    expect(paired.body).toMatchObject({ credentialSource: 'env' });
    expect(h.listRuns.at(-1)?.realKey).toBe('sk-file');

    const unpaired = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: admin,
      body: { ...DISCOVER, apiKeyEnv: 'FILE_KEY' },
    });
    expect(unpaired.status).toBe(409);
    expect((unpaired.body as { error: { code: string } }).error.code).toBe(
      'api_key_env_not_allowed',
    );
    expect(h.listRuns).toHaveLength(1);
  });

  it('answers 409 credential_missing when no key resolves', async () => {
    const h = await harness();
    const res = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: await h.adminHeaders(),
      body: { ...DISCOVER, apiKeyEnv: 'UNSET_KEY' },
    });
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe('credential_missing');
    expect(h.listRuns).toEqual([]);
  });

  it('maps an upstream failure to 502 with the sanitized message and audits it', async () => {
    const h = await harness({
      listResult: {
        ok: false,
        reason: 'upstream_status',
        status: 401,
        message: 'HTTP 401: invalid x-api-key',
      },
    });
    const res = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: await h.adminHeaders(),
      body: { ...DISCOVER, key: 'sk-wrong' },
    });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({
      error: {
        code: 'upstream_error',
        message: 'HTTP 401: invalid x-api-key',
        details: { status: 401 },
      },
    });
    expect(h.kernelEvents[0]?.details).toMatchObject({ failed: 'upstream_status', status: 401 });
  });

  it('rejects a bad body, a wrong method, and an unauthenticated call', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    const bad = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: admin,
      body: { ...DISCOVER, upstreamBaseUrl: 'not a url', key: 'sk-x' },
    });
    expect(bad.status).toBe(400);
    expect(
      (await request(h.port, 'GET', '/admin/model-discovery', { headers: admin })).status,
    ).toBe(405);
    expect(
      (
        await request(h.port, 'POST', '/admin/model-discovery', {
          headers: { 'x-requested-with': 'nexttime' },
          body: { ...DISCOVER },
        })
      ).status,
    ).toBe(401);
    expect(h.listRuns).toEqual([]);
  });
});

// #510 review: `<base>/v1/…` is built by string concatenation, so a base carrying `?` or `#`
// let its writer choose the whole request path (SSRF); userinfo would add a credential to the URL.
describe('admin API — upstream base URL must be a bare http(s) base', () => {
  const BAD_BASES = [
    'http://internal.example.invalid/anything?x=',
    'http://internal.example.invalid/anything#',
    'http://internal.example.invalid/anything?',
    'https://user:pass@acme.example.invalid',
    'ftp://acme.example.invalid',
  ];

  it('refuses such a base on create, update and model discovery, before any upstream call', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    for (const upstreamBaseUrl of BAD_BASES) {
      const created = await request(h.port, 'POST', '/admin/providers', {
        headers: admin,
        body: { ...NEW_PROVIDER, upstreamBaseUrl },
      });
      expect(created.status, upstreamBaseUrl).toBe(400);
      const updated = await request(h.port, 'PUT', '/admin/providers/openai', {
        headers: admin,
        body: { ...NEW_PROVIDER, id: 'openai', upstreamBaseUrl },
      });
      expect(updated.status, upstreamBaseUrl).toBe(400);
      const discovered = await request(h.port, 'POST', '/admin/model-discovery', {
        headers: admin,
        body: {
          id: 'acme',
          api: 'openai-completions',
          upstreamBaseUrl,
          authHeader: 'authorization',
          key: 'sk-typed',
        },
      });
      expect(discovered.status, upstreamBaseUrl).toBe(400);
    }
    expect(h.listRuns).toEqual([]);
    expect(h.store.entries()).toEqual([]);
  });

  it('still accepts a LAN host and a path prefix', async () => {
    const h = await harness();
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: await h.adminHeaders(),
      body: { ...NEW_PROVIDER, upstreamBaseUrl: 'http://192.0.2.10:11434/compatible-mode' },
    });
    expect(created.status).toBe(201);
  });

  it('a row saved before the rule is neither tested, routed nor put in models.json', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file', LEGACY_KEY: 'sk-legacy' } });
    // Written straight to the store, as v0.43.0's admin API could.
    await h.store.upsert('legacy', {
      api: 'openai-completions',
      upstream_base_url: 'http://internal.example.invalid/anything?x=',
      api_key_env: 'LEGACY_KEY',
      auth: { header: 'authorization', scheme: 'Bearer' },
      models: [{ id: 'm' }],
      enabled: true,
    });
    const admin = await h.adminHeaders();
    const tested = await request(h.port, 'POST', '/admin/providers/legacy/test', {
      headers: admin,
      body: {},
    });
    expect(tested.status).toBe(409);
    expect((tested.body as { error: { code: string } }).error.code).toBe(
      'upstream_base_url_invalid',
    );
    expect(h.testRuns).toEqual([]);

    const routed = await request(h.port, 'GET', '/legacy/v1/models', {
      headers: { authorization: `Bearer ${await h.handle()}` },
    });
    expect(routed.status).toBe(404);

    // Any mutation rewrites models.json; the legacy row is left out of it.
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: NEW_PROVIDER,
    });
    expect(created.status).toBe(201);
    const modelsJson = JSON.parse(readFileSync(h.modelsJsonFile, 'utf8')) as {
      providers: Record<string, unknown>;
    };
    expect(Object.keys(modelsJson.providers).sort()).toEqual(['acme', 'openai']);
    // Listing still shows it, so the administrator can find and fix it.
    const list = await request(h.port, 'GET', '/admin/providers', { headers: admin });
    expect(JSON.stringify(list.body)).toContain('"legacy"');
  });
});

describe('admin API — every kernel audit row fits the kernel’s limit (legacy 151)', () => {
  /** A bare base of exactly `length` characters. */
  const base = (host: string, length: number) => {
    const prefix = `https://${host}.example.invalid/`;
    return prefix + 'p'.repeat(length - prefix.length);
  };
  const detailsChars = (event: KernelAuditEvent | undefined) =>
    JSON.stringify(event?.details).length;

  it('refuses a base longer than LLM_PROVIDER_UPSTREAM_BASE_URL_MAX_CHARS before anything is stored', async () => {
    const h = await harness();
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: await h.adminHeaders(),
      body: {
        ...NEW_PROVIDER,
        upstreamBaseUrl: base('acme', LLM_PROVIDER_UPSTREAM_BASE_URL_MAX_CHARS + 1),
      },
    });
    expect(created.status).toBe(400);
    expect(h.store.entries()).toEqual([]);
    expect(h.kernelEvents).toEqual([]);
  });

  it('the largest provider a create accepts is audited inside the limit, naming the model ids that fit', async () => {
    const h = await harness();
    const models = Array.from({ length: 200 }, (_, i) => ({
      id: `${String(i).padStart(3, '0')}-${'m'.repeat(196)}`,
      displayName: null,
      cost: null,
    }));
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: await h.adminHeaders(),
      body: {
        ...NEW_PROVIDER,
        upstreamBaseUrl: base('acme', LLM_PROVIDER_UPSTREAM_BASE_URL_MAX_CHARS),
        apiKeyEnv: `A${'K'.repeat(127)}`,
        models,
      },
    });
    expect(created.status).toBe(201);
    const event = h.kernelEvents.find((e) => e.action === 'provider_created');
    expect(detailsChars(event)).toBeLessThanOrEqual(LLM_ADMIN_AUDIT_DETAILS_MAX_CHARS);
    const details = event?.details as { models: string[]; modelsOmitted: number };
    expect(details.models.length).toBeGreaterThan(0);
    expect(details.models).toEqual(models.slice(0, details.models.length).map((m) => m.id));
    expect(details.models.length + details.modelsOmitted).toBe(200);
    expect(details).toMatchObject({
      upstreamBaseUrl: base('acme', LLM_PROVIDER_UPSTREAM_BASE_URL_MAX_CHARS),
      apiKeyEnv: `A${'K'.repeat(127)}`,
    });
    // The proxy's own audit line still names every model.
    const line = JSON.parse(
      h.logLines.find((l) => l.includes('"action":"provider_created"')) as string,
    ) as { models: string[] };
    expect(line.models).toHaveLength(200);
  });

  it('a row that fits is sent whole — 100 ids of about 30 characters are all named (#501)', async () => {
    const h = await harness();
    const models = Array.from({ length: 100 }, (_, i) => ({
      id: `vendor/model-${String(i).padStart(3, '0')}-instruct-v2`,
      displayName: null,
      cost: null,
    }));
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: await h.adminHeaders(),
      body: { ...NEW_PROVIDER, models },
    });
    expect(created.status).toBe(201);
    const event = h.kernelEvents.find((e) => e.action === 'provider_created');
    expect(detailsChars(event)).toBeGreaterThan(3000);
    expect(event?.details.models).toEqual(models.map((m) => m.id));
    expect(event?.details).not.toHaveProperty('modelsOmitted');
  });

  it('an ordinary provider’s row names all its models and has no modelsOmitted', async () => {
    const h = await harness();
    await request(h.port, 'POST', '/admin/providers', {
      headers: await h.adminHeaders(),
      body: NEW_PROVIDER,
    });
    const event = h.kernelEvents.find((e) => e.action === 'provider_created');
    expect(event?.details.models).toEqual(['acme-large']);
    expect(event?.details).not.toHaveProperty('modelsOmitted');
  });

  it('a move between two of the longest bases is audited inside the limit with both bases whole', async () => {
    const h = await harness({ env: {} });
    const admin = await h.adminHeaders();
    const from = base('old', LLM_PROVIDER_UPSTREAM_BASE_URL_MAX_CHARS);
    const to = base('new', LLM_PROVIDER_UPSTREAM_BASE_URL_MAX_CHARS);
    await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: { ...NEW_PROVIDER, upstreamBaseUrl: from },
    });
    const moved = await request(h.port, 'PUT', '/admin/providers/acme', {
      headers: admin,
      body: { ...NEW_PROVIDER, upstreamBaseUrl: to },
    });
    expect(moved.status).toBe(200);
    const event = h.kernelEvents.find((e) => e.action === 'provider_updated');
    expect(detailsChars(event)).toBeLessThanOrEqual(LLM_ADMIN_AUDIT_DETAILS_MAX_CHARS);
    expect(event?.details).toMatchObject({ upstreamBaseUrl: { from, to } });
  });

  it('a base saved before the cap still gets a row the kernel takes; the proxy’s own line keeps it', async () => {
    const h = await harness({ env: {} });
    const longBase = base('old', 5000);
    // Written straight to the store, as an admin API without the cap could.
    await h.store.upsert('legacy', {
      api: 'openai-completions',
      upstream_base_url: longBase,
      auth: { header: 'authorization', scheme: 'Bearer' },
      models: [{ id: 'm' }],
      enabled: true,
    });
    const moved = await request(h.port, 'PUT', '/admin/providers/legacy', {
      headers: await h.adminHeaders(),
      body: { ...NEW_PROVIDER, id: 'legacy', apiKeyEnv: undefined },
    });
    expect(moved.status).toBe(200);
    const event = h.kernelEvents.find((e) => e.action === 'provider_updated');
    expect(detailsChars(event)).toBeLessThanOrEqual(LLM_ADMIN_AUDIT_DETAILS_MAX_CHARS);
    expect(event?.details).toMatchObject({
      changed: expect.arrayContaining(['upstream_base_url']),
      secretCleared: false,
      detailsOmitted: ['upstreamBaseUrl'],
    });
    expect(event?.details).not.toHaveProperty('upstreamBaseUrl');
    const line = h.logLines.find((l) => l.includes('"action":"provider_updated"')) as string;
    expect(JSON.parse(line).upstreamBaseUrl).toEqual({
      from: longBase,
      to: NEW_PROVIDER.upstreamBaseUrl,
    });
  });
});

describe('admin API — names the kernel’s audit cannot store are refused (legacy 151)', () => {
  // Postgres `jsonb` refuses U+0000 and an unpaired surrogate: a row naming one was lost (500).
  const NAMES: Array<[string, string]> = [
    ['NUL', 'acme\u0000large'],
    ['an unpaired surrogate', 'acme\ud800large'],
  ];

  it.each(NAMES)(
    'a create or an update with %s in a model id is 400 and writes nothing',
    async (_, id) => {
      const h = await harness();
      const admin = await h.adminHeaders();
      const bad = { ...NEW_PROVIDER, models: [{ id, displayName: null, cost: null }] };
      const created = await request(h.port, 'POST', '/admin/providers', {
        headers: admin,
        body: bad,
      });
      expect(created.status).toBe(400);
      expect(h.store.entries()).toEqual([]);
      await request(h.port, 'POST', '/admin/providers', { headers: admin, body: NEW_PROVIDER });
      const before = h.store.entries();
      const updated = await request(h.port, 'PUT', '/admin/providers/acme', {
        headers: admin,
        body: bad,
      });
      expect(updated.status).toBe(400);
      expect(h.store.entries()).toEqual(before);
      expect(h.kernelEvents.map((e) => e.action)).toEqual(['provider_created']);
    },
  );

  it.each(NAMES)('a base URL with %s is 400 and writes nothing', async (_, text) => {
    const h = await harness();
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: await h.adminHeaders(),
      body: { ...NEW_PROVIDER, upstreamBaseUrl: `https://acme.example.invalid/${text}` },
    });
    expect(created.status).toBe(400);
    expect(h.store.entries()).toEqual([]);
    expect(h.kernelEvents).toEqual([]);
  });

  it.each(NAMES)(
    'a probe or a test of a model id with %s is 400 and calls no upstream',
    async (_, id) => {
      const h = await harness({ env: { FILE_KEY: 'sk-file-secret' } });
      const admin = await h.adminHeaders();
      const probed = await request(h.port, 'POST', '/admin/model-probe', {
        headers: admin,
        body: {
          id: 'acme',
          api: 'openai-completions',
          upstreamBaseUrl: 'https://acme.example.invalid',
          authHeader: 'authorization',
          key: 'sk-typed',
          models: ['acme-large', id],
        },
      });
      expect(probed.status).toBe(400);
      const tested = await request(h.port, 'POST', '/admin/providers/openai/test', {
        headers: admin,
        body: { model: id },
      });
      expect(tested.status).toBe(400);
      expect((tested.body as { error: { code: string } }).error.code).toBe('invalid_body');
      expect(h.testRuns).toEqual([]);
      expect(h.kernelEvents).toEqual([]);
    },
  );
});

describe('admin API — every kernel audit row is storable (legacy 825)', () => {
  /** A provider written straight to the store, as an admin API before #1409 could. */
  const storedBefore = (h: Harness, base: string, model: string) =>
    h.store.upsert('legacy', {
      api: 'openai-completions',
      upstream_base_url: base,
      api_key_env: 'LEGACY_KEY',
      auth: { header: 'authorization', scheme: 'Bearer' },
      models: [{ id: model }],
      enabled: true,
    });
  const ownLine = (h: Harness, action: string) =>
    JSON.parse(h.logLines.find((l) => l.includes(`"action":"${action}"`)) as string);

  it('a model id stored before the rule is tested and audited with U+FFFD; the proxy’s own line keeps it', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file', LEGACY_KEY: 'sk-legacy' } });
    await storedBefore(h, 'https://legacy.example.invalid', 'old\u0000model');
    const tested = await request(h.port, 'POST', '/admin/providers/legacy/test', {
      headers: await h.adminHeaders(),
      body: {},
    });
    expect(tested.status).toBe(200);
    expect(h.testRuns.map((r) => r.model)).toEqual(['old\u0000model']);
    const event = h.kernelEvents.find((e) => e.action === 'provider_tested');
    expect(event?.details).toMatchObject({ model: 'old\ufffdmodel', detailsReplaced: ['model'] });
    expect(ownLine(h, 'provider_tested').model).toBe('old\u0000model');
    expect(ownLine(h, 'provider_tested')).not.toHaveProperty('detailsReplaced');
  });

  it('a move away from a base stored before the rule is audited with U+FFFD', async () => {
    const h = await harness({ env: { FILE_KEY: 'sk-file', LEGACY_KEY: 'sk-legacy' } });
    const oldBase = 'https://legacy.example.invalid/\ud800';
    await storedBefore(h, oldBase, 'm');
    const moved = await request(h.port, 'PUT', '/admin/providers/legacy', {
      headers: await h.adminHeaders(),
      body: { ...NEW_PROVIDER, id: 'legacy', apiKeyEnv: undefined },
    });
    expect(moved.status).toBe(200);
    const event = h.kernelEvents.find((e) => e.action === 'provider_updated');
    expect(event?.details).toMatchObject({
      upstreamBaseUrl: {
        from: 'https://legacy.example.invalid/\ufffd',
        to: NEW_PROVIDER.upstreamBaseUrl,
      },
      detailsReplaced: ['upstreamBaseUrl'],
    });
    expect(ownLine(h, 'provider_updated').upstreamBaseUrl.from).toBe(oldBase);
  });

  it('text is made storable before the model list is sized, so the marker never costs the list', async () => {
    // `String(err).slice(0, 200)` ends on the first half of 😀. The row needs its list cut, and
    // each id costs 18 characters: less room than the marker takes, had it come after the cut.
    const h = await harness({ modelsJsonFailure: new Error(`${'x'.repeat(192)}😀`) });
    const models = Array.from({ length: 200 }, (_, i) => ({
      id: `model-${String(i).padStart(9, '0')}`,
      displayName: null,
      cost: null,
    }));
    const created = await request(h.port, 'POST', '/admin/providers', {
      headers: await h.adminHeaders(),
      body: {
        ...NEW_PROVIDER,
        upstreamBaseUrl: `https://acme.example.invalid/${'p'.repeat(995)}`,
        models,
      },
    });
    expect(created.status).toBe(201);
    const event = h.kernelEvents.find((e) => e.action === 'provider_created');
    const details = event?.details as {
      models: string[];
      modelsOmitted: number;
      modelsJsonError: string;
      detailsReplaced: string[];
    };
    expect(JSON.stringify(details).length).toBeLessThanOrEqual(LLM_ADMIN_AUDIT_DETAILS_MAX_CHARS);
    expect(details.modelsJsonError).toBe(`Error: ${'x'.repeat(192)}\ufffd`);
    expect(details.detailsReplaced).toEqual(['modelsJsonError']);
    expect(details.models.length).toBeGreaterThan(0);
    expect(details.models.length + details.modelsOmitted).toBe(200);
    expect(details).not.toHaveProperty('detailsOmitted');
  });

  it('a row with nothing to replace has no detailsReplaced', async () => {
    const h = await harness();
    await request(h.port, 'POST', '/admin/providers', {
      headers: await h.adminHeaders(),
      body: NEW_PROVIDER,
    });
    const event = h.kernelEvents.find((e) => e.action === 'provider_created');
    expect(event?.details).not.toHaveProperty('detailsReplaced');
  });
});

describe('admin API — POST /model-probe', () => {
  const PROBE = {
    id: 'acme',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://acme.example.invalid',
    authHeader: 'authorization',
  } as const;

  it('tests each picked model with the typed key before the provider exists; nothing is stored', async () => {
    const h = await harness();
    const res = await request(h.port, 'POST', '/admin/model-probe', {
      headers: await h.adminHeaders(),
      body: { ...PROBE, key: 'sk-typed', models: ['acme-large', 'acme-small', 'acme-large'] },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      credentialSource: 'inline',
      results: [
        { model: 'acme-large', completion: 'ok', toolCall: 'ok', error: null },
        { model: 'acme-small', completion: 'ok', toolCall: 'ok', error: null },
      ],
    });
    expect(h.testRuns.map((r) => [r.model, r.realKey]).sort()).toEqual([
      ['acme-large', 'sk-typed'],
      ['acme-small', 'sk-typed'],
    ]);
    expect(h.store.entries()).toEqual([]);
    expect(h.kernelEvents.map((e) => e.action)).toEqual(['provider_models_probed']);
    expect(JSON.stringify(h.kernelEvents)).not.toContain('sk-typed');
  });

  it('follows the same credential and base-URL rules as model discovery', async () => {
    const h = await harness();
    const admin = await h.adminHeaders();
    const noKey = await request(h.port, 'POST', '/admin/model-probe', {
      headers: admin,
      body: { ...PROBE, models: ['m'] },
    });
    expect(noKey.status).toBe(409);
    const ssrf = await request(h.port, 'POST', '/admin/model-probe', {
      headers: admin,
      body: { ...PROBE, upstreamBaseUrl: 'http://h.example.invalid/x#', key: 'k', models: ['m'] },
    });
    expect(ssrf.status).toBe(400);
    const tooMany = await request(h.port, 'POST', '/admin/model-probe', {
      headers: admin,
      body: { ...PROBE, key: 'k', models: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] },
    });
    expect(tooMany.status).toBe(400);
    expect(h.testRuns).toEqual([]);
  });
});

describe('admin API — per-administrator limit on upstream calls', () => {
  const PROBE = {
    id: 'acme',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://acme.example.invalid',
    authHeader: 'authorization',
  } as const;
  const LIMITS = { maxConcurrent: 2, maxQueued: 4, budget: 7, windowMs: 60_000 };

  it('charges worst-case upstream calls and answers 429 without calling the upstream once spent', async () => {
    const h = await harness({ limits: LIMITS });
    const admin = await h.adminHeaders();
    // Two models: 3 × 2 = 6 of the 7.
    const first = await request(h.port, 'POST', '/admin/model-probe', {
      headers: admin,
      body: { ...PROBE, key: 'sk-typed', models: ['a', 'b'] },
    });
    expect(first.status).toBe(200);
    // Discovery costs 1: 7 of 7.
    const listed = await request(h.port, 'POST', '/admin/model-discovery', {
      headers: admin,
      body: { ...PROBE, key: 'sk-typed' },
    });
    expect(listed.status).toBe(200);

    const refused = await request(h.port, 'POST', '/admin/model-probe', {
      headers: admin,
      body: { ...PROBE, key: 'sk-typed', models: ['c'] },
    });
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({
      error: { code: 'rate_limited', details: { reason: 'budget' } },
    });
    const retry = (refused.body as { error: { details: { retryAfterSeconds: number } } }).error
      .details.retryAfterSeconds;
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(60);

    await request(h.port, 'POST', '/admin/providers', {
      headers: admin,
      body: NEW_PROVIDER,
    });
    await request(h.port, 'PUT', '/admin/providers/acme/secret', {
      headers: admin,
      body: { key: 'sk-typed' },
    });
    const tested = await request(h.port, 'POST', '/admin/providers/acme/test', {
      headers: admin,
      body: {},
    });
    expect(tested.status).toBe(429);

    // Only the first probe reached the upstream; no audit row for a refused call.
    expect(h.testRuns.map((r) => r.model).sort()).toEqual(['a', 'b']);
    expect(h.listRuns).toHaveLength(1);
    expect(h.kernelEvents.filter((e) => e.action === 'provider_tested')).toEqual([]);
    expect(h.logLines.some((line) => line.includes('per-administrator limit'))).toBe(true);
    expect(h.logLines.join('\n')).not.toContain('sk-typed');
  });

  it('keeps a separate budget per administrator', async () => {
    const h = await harness({ limits: { ...LIMITS, budget: 3 } });
    const first = await request(h.port, 'POST', '/admin/model-probe', {
      headers: await h.adminHeaders(),
      body: { ...PROBE, key: 'k', models: ['a'] },
    });
    expect(first.status).toBe(200);
    const { token } = await mintLlmAdminToken({
      privateKey: h.privateKey,
      subject: 'another-admin',
      jti: randomUUID(),
    });
    const other = await request(h.port, 'POST', '/admin/model-probe', {
      headers: { authorization: `Bearer ${token}`, 'x-requested-with': 'nexttime' },
      body: { ...PROBE, key: 'k', models: ['b'] },
    });
    expect(other.status).toBe(200);
  });
});
