import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createHandleBindingReader, internalAuthorizationHeader } from '@nexttime/shared';
import type { KernelAuditEvent } from './admin-api.js';
import { createAdminApi } from './admin-api.js';
import { removeStaleTempFiles } from './atomic-file.js';
import type { BudgetSync } from './budget-sync.js';
import { startBudgetSync } from './budget-sync.js';
import { ProviderCatalog } from './catalog.js';
import type { LlmProxyConfig } from './config.js';
import { loadConfig, loadInternalToken, loadProvidersFile } from './config.js';
import {
  buildModelsJsonFromCatalog,
  serializeModelsJson,
  writeModelsJsonAtomic,
} from './gen-models-json.js';
import { loadHandlePublicKey } from './handle-auth.js';
import { KeyStore } from './key-store.js';
import { ModelLimitsStore, modelLimitsFile } from './model-limits.js';
import {
  ProviderHealthWriteError,
  buildProviderHealthFile,
  providerHealthOutFile,
  refreshProviderHealthFile,
} from './provider-health-file.js';
import {
  createProviderKeyResolver,
  currentProviderKey,
  loadProviderKeyFiles,
  providerCredentialFacts,
  reportUnusableProviderKeys,
} from './provider-keys.js';
import { listUpstreamModels } from './provider-models.js';
import { ProviderStore } from './provider-store.js';
import { runProviderTest } from './provider-test.js';
import { createProxyServer } from './proxy.js';
import { LlmUsageReporter } from './report.js';
import type { RevocationSync } from './revocation.js';
import { startRevocationSync } from './revocation.js';
import type { ProxySourceBinding } from './source-binding.js';
import { createFileHandleBindingReader, createProxySourceBinding } from './source-binding.js';
import { TestedKeys, testedKeysFile } from './tested-keys.js';

/**
 * @nexttime/llm-proxy — per-provider passthrough proxy (design doc §7.7; docs/development-
 * tasks.md S1.7): verifies kernel-issued Handle signatures locally (`@nexttime/shared`'s
 * `handle-token` primitive, `handle-auth.ts`), syncs revocations out-of-band (`revocation.ts`),
 * injects real provider keys (`proxy.ts`), whitelists models, streams SSE byte-for-byte, and
 * reports usage back to the kernel with a bounded replay queue (`report.ts`). Stateless across
 * restarts (design doc §13): the revocation set and the usage-report queue are both in-memory
 * only — a restart just means "resync from the kernel" and "any not-yet-flushed usage rows are
 * lost", both accepted trade-offs the design already calls out for this proxy.
 *
 * fix/internal-plane-auth (2026-09): both `/internal/*` calls above (revocation sync, usage
 * reporting) now carry `Authorization: Bearer <internal-plane token>` — `config.ts`'s
 * `loadInternalToken`, called here only when `config.kernelUrl` is configured. An unreadable or
 * unusable token file fails `startLlmProxy` outright in that case (this proxy cannot function
 * without reporting/revocation once a kernel is configured); with no `kernelUrl` at all, the token
 * is never loaded, matching every other kernel-optional behavior in this file.
 *
 * S6-B (docs/console-completion-plan.md §5.4): the one exception to "stateless" is the console-
 * managed provider store (`provider-store.ts`, `/data/state/providers.json`) — merged over the
 * operator's yaml by `catalog.ts` and edited through the admin API (`admin-api.ts`, `/admin/*`,
 * caddy `/api/llm-admin/*`). Two more kernel round trips join the internal plane: the budget-
 * exhausted poll (`budget-sync.ts`, leftover 19) and the per-mutation platform audit row
 * (`postKernelAudit` below → `POST /internal/llm-admin-audit`), both under the same internal
 * token. `models.json` is rewritten only after an admin mutation — never at startup (see
 * `LlmProxyConfig.modelsJsonOutFile`); a mismatch found at startup is logged instead.
 *
 * S7-A: a second small store joins the state mount — `key-store.ts`'s `keys.json`, the console-
 * written provider secrets (docs/STATUS.md 维护者决定 2026-09-22 ①). Loaded at startup like
 * `store`; consulted by both `createAdminApi` (credential state, the `/secret` routes, the test
 * route's real key) and `createProxyServer` (`resolveConsoleKey`, ahead of `resolveApiKey`).
 */
export const VERSION = '0.1.0';

export interface LlmProxyApp {
  readonly server: Server;
  readonly reporter: LlmUsageReporter;
  readonly revocationSync: RevocationSync;
  readonly budgetSync: BudgetSync;
  readonly catalog: ProviderCatalog;
  close(): Promise<void>;
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

/** S6-B: one kernel platform audit row per admin mutation (design line "隔离与审计只增不减":
 *  the kernel's `platform_audit_query` shows provider changes next to every other administrator
 *  action, keyed by the token `jti` `issue_llm_admin_token` audited). Best-effort, one attempt —
 *  the proxy's own `level: 'audit'` line is written first and unconditionally. */
function makeKernelAuditPoster(
  kernelUrl: string,
  authorizationHeader: string,
  fetchImpl: typeof fetch = fetch,
): (event: KernelAuditEvent) => Promise<void> {
  return async (event) => {
    const res = await fetchImpl(`${kernelUrl}/internal/llm-admin-audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authorizationHeader },
      body: JSON.stringify(event),
    });
    if (!res.ok) throw new Error(`kernel responded ${res.status}`);
  };
}

/** Source binding (source-binding.ts): with `NEXTTIME_SUBNET_WORKERS` set, an agent container is
 *  authenticated by the Handle bound to its address in `HANDLE_BINDINGS_FILE`. Without the file
 *  every such request is refused (fail closed) — said once here, since no agent can call a model
 *  then. A malformed subnet throws: a startup failure, never a guard that turned itself off. */
function buildSourceBinding(
  config: LlmProxyConfig,
  log: (line: string) => void,
): ProxySourceBinding | undefined {
  if (!config.workersSubnet) return undefined;
  if (!config.handleBindingsFile) {
    log(
      JSON.stringify({
        level: 'error',
        msg: 'llm-proxy: NEXTTIME_SUBNET_WORKERS is set but HANDLE_BINDINGS_FILE is not — every agent-container request will be refused',
      }),
    );
  }
  return createProxySourceBinding({
    workersSubnet: config.workersSubnet,
    reader: config.handleBindingsFile
      ? createFileHandleBindingReader(config.handleBindingsFile, (err) =>
          log(JSON.stringify({ level: 'error', msg: err.message, reason: err.reason })),
        )
      : createHandleBindingReader({ source: { version: () => undefined, read: () => '{}' } }),
  });
}

/**
 * Loads config and `llm-providers.yaml`, imports the kernel's Handle public key, starts the
 * revocation sync and usage reporter, and binds the proxy server on all interfaces (reachable
 * from both `control` and `workers` docker networks, design doc §10.2 compose block) at
 * `config.port`. Callers that only want the pieces for a test without binding a real port should
 * construct them directly instead (see proxy.test.ts).
 */
export async function startLlmProxy(config: LlmProxyConfig = loadConfig()): Promise<LlmProxyApp> {
  const providersFile = await loadProvidersFile(config.providersFile);
  const publicKey = await loadHandlePublicKey(config.handlePublicKeyFile);
  // fix/internal-plane-auth (2026-09): only loaded when there is a kernel to reach — see
  // loadInternalToken's own doc comment for why this mirrors kernelUrl's existing "unset disables
  // the feature" posture rather than always requiring the token file.
  const authorizationHeader = config.kernelUrl
    ? internalAuthorizationHeader(await loadInternalToken())
    : undefined;

  // #530 review: a crash between creating a temp file and renaming it leaves the temp file in the
  // state or models directory — for keys.json, a copy of every console-set key. This process
  // has written nothing yet, so every leftover is a crashed writer's (atomic-file.ts).
  for (const file of [
    config.providerStoreFile,
    config.keyStoreFile,
    testedKeysFile(config.keyStoreFile),
    modelLimitsFile(config.providerStoreFile),
    config.modelsJsonOutFile,
    providerHealthOutFile(config.modelsJsonOutFile),
  ]) {
    const removed = await removeStaleTempFiles(file);
    if (removed.length > 0) {
      console.log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: removed temp files an interrupted write left behind',
          file,
          removed,
        }),
      );
    }
  }

  const store = new ProviderStore(config.providerStoreFile);
  await store.load();
  // S7-A: the console-written provider secrets — same read-write state mount as `store` above,
  // a separate file so a key never rides along in providers.json (key-store.ts).
  const keyStore = new KeyStore(config.keyStoreFile);
  await keyStore.load();
  const log = (line: string) => console.log(line);
  // R-24: `api_key_env` reads a key file first, the env var only as a deprecated fallback
  // (provider-keys.ts) — the same resolver for the proxy and the admin API, so the console's
  // credential source never disagrees with what the proxy sends.
  const resolveApiKey = createProviderKeyResolver({
    files: config.providerKeysDir
      ? await loadProviderKeyFiles(config.providerKeysDir, log)
      : new Map(),
    log,
  });
  // Legacy 202 / 203: which key each recorded test ran with, so a key rotated by this restart (or
  // changed while a test ran) leaves the old result unshown (tested-keys.ts).
  const testedKeys = new TestedKeys(testedKeysFile(config.keyStoreFile), log);
  await testedKeys.load();
  // Legacy 1193: how long each model's conversations and answers may be (model-limits.ts).
  const modelLimits = new ModelLimitsStore(modelLimitsFile(config.providerStoreFile), log);
  await modelLimits.load();
  const catalog = new ProviderCatalog(
    providersFile.providers,
    store,
    {
      store: testedKeys,
      currentKey: (id, apiKeyEnv) =>
        currentProviderKey(id, apiKeyEnv, (providerId) => keyStore.get(providerId), resolveApiKey),
    },
    modelLimits,
  );

  // A provider whose saved base URL breaks the bare-base rule is loaded but never used
  // (catalog.ts `unsafeBaseUrls`) — say so at startup, once per provider.
  for (const { id, problem } of catalog.unsafeBaseUrls()) {
    log(
      JSON.stringify({
        level: 'warn',
        msg: `llm-proxy: provider "${id}" is not routed — its upstream base URL ${problem}; edit it in the console`,
        providerId: id,
      }),
    );
  }

  // A key no HTTP header can carry fails every call — say so at startup, once per provider,
  // without the value (provider-keys.ts `reportUnusableProviderKeys`). Never blocks startup.
  reportUnusableProviderKeys(
    catalog.resolve().map((provider) => ({
      id: provider.id,
      apiKeyEnv: provider.config.api_key_env,
    })),
    (providerId) => keyStore.get(providerId),
    resolveApiKey,
    log,
  );

  // Provider health (provider-health-file.ts): written now — the env / key-file credentials are
  // only known to this process — and after every admin change. Best effort: a failure is logged.
  const providerHealthFile = providerHealthOutFile(config.modelsJsonOutFile);
  const writeProviderHealth = () =>
    refreshProviderHealthFile(providerHealthFile, () =>
      buildProviderHealthFile(catalog, (provider) =>
        providerCredentialFacts(
          provider.id,
          provider.config.api_key_env,
          (id) => keyStore.get(id),
          resolveApiKey,
        ),
      ),
    );
  await writeProviderHealth().catch((err: unknown) => {
    const stale = err instanceof ProviderHealthWriteError && err.invalidation === 'stale';
    log(
      JSON.stringify({
        level: stale ? 'error' : 'warn',
        msg: stale
          ? 'llm-proxy: provider-health.json not writable at startup and the previous file could not be removed or emptied — the console may show stale provider health; the models directory must be writable by the llm-proxy user (uid 10001)'
          : 'llm-proxy: provider-health.json not writable at startup — the console shows every model provider as status unknown until it is; the models directory must be writable by the llm-proxy user (uid 10001)',
        providerHealthFile,
        error:
          err instanceof ProviderHealthWriteError
            ? err.code
            : ((err as NodeJS.ErrnoException | undefined)?.code ?? String(err).slice(0, 200)),
        previousFile: err instanceof ProviderHealthWriteError ? err.invalidation : undefined,
      }),
    );
  });

  // Report (never fix) a stale models.json at startup — see the module doc comment.
  const desired = serializeModelsJson(
    buildModelsJsonFromCatalog(catalog, { llmProxyPort: config.port }),
  );
  const current = await readFile(config.modelsJsonOutFile, 'utf8').catch(() => undefined);
  if (current !== desired) {
    log(
      JSON.stringify({
        level: current === undefined ? 'info' : 'warn',
        msg:
          current === undefined
            ? 'llm-proxy: models.json not readable at startup (fine on a dev machine); it is written after the first admin mutation or by `make gen-models`'
            : 'llm-proxy: models.json differs from the merged provider catalog — run `make gen-models`, or save any provider in the console, to regenerate it',
        modelsJsonOutFile: config.modelsJsonOutFile,
        storeProviders: store.entries().length,
      }),
    );
  }

  const revocationSync = startRevocationSync({
    kernelUrl: config.kernelUrl,
    authorizationHeader,
    intervalMs: config.revocationSyncIntervalMs,
    overlapMs: config.revocationSyncOverlapMs,
  });

  const budgetSync = startBudgetSync({
    kernelUrl: config.kernelUrl,
    authorizationHeader,
    intervalMs: config.budgetSyncIntervalMs,
  });

  const reporter = new LlmUsageReporter({
    kernelUrl: config.kernelUrl,
    authorizationHeader,
    flushIntervalMs: config.usageFlushIntervalMs,
    maxFlushIntervalMs: config.usageMaxFlushIntervalMs,
    maxQueueSize: config.usageMaxQueueSize,
  });

  const adminHandler = createAdminApi({
    catalog,
    store,
    keyStore,
    modelLimits,
    publicKey,
    writeProviderHealth,
    writeModelsJson: () =>
      writeModelsJsonAtomic(
        config.modelsJsonOutFile,
        buildModelsJsonFromCatalog(catalog, { llmProxyPort: config.port }),
      ),
    kernelAudit:
      config.kernelUrl && authorizationHeader
        ? makeKernelAuditPoster(config.kernelUrl, authorizationHeader)
        : undefined,
    runTest: (provider, model, realKey) =>
      runProviderTest({ provider, model, realKey, timeoutMs: config.providerTestTimeoutMs }),
    listModels: (request) =>
      listUpstreamModels({ ...request, timeoutMs: config.providerTestTimeoutMs }),
    maxRequestBodyBytes: config.maxRequestBodyBytes,
    log,
    resolveApiKey,
  });

  const server = createProxyServer({
    providers: (name) => catalog.getRoutable(name),
    publicKey,
    isRevoked: (jti: string) => revocationSync.isRevoked(jti),
    sourceBinding: buildSourceBinding(config, log),
    isBudgetExhausted: (workspaceId: string) => budgetSync.isExhausted(workspaceId),
    adminHandler,
    reporter,
    maxRequestBodyBytes: config.maxRequestBodyBytes,
    upstreamConnectTimeoutMs: config.upstreamConnectTimeoutMs,
    upstreamIdleTimeoutMs: config.upstreamIdleTimeoutMs,
    clientStallTimeoutMs: config.clientStallTimeoutMs,
    resolveConsoleKey: (providerId: string) => keyStore.get(providerId),
    resolveApiKey,
    // Leftover 87: `GET /internal/metrics` requires the same internal-plane token this process
    // presents to the kernel (none configured → the route always 401s).
    internalAuthorizationHeader: authorizationHeader,
  });

  await listen(server, config.port, '0.0.0.0');

  return {
    server,
    reporter,
    revocationSync,
    budgetSync,
    catalog,
    async close(): Promise<void> {
      revocationSync.close();
      budgetSync.close();
      reporter.close();
      await closeServer(server);
    },
  };
}

export function main(): void {
  startLlmProxy().catch((err: unknown) => {
    console.error(
      JSON.stringify({ level: 'error', msg: 'llm-proxy: failed to start', error: String(err) }),
    );
    process.exitCode = 1;
  });
}

const isMainModule =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  main();
}
