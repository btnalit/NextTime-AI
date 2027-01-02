import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  GATE_CREDENTIAL_MODE_VALUES,
  type GateCredentialMode,
  type Operation,
  isGateCredentialMode,
} from '@nexttime/shared';
import { createAnnouncer } from './announce.js';
import {
  ConnectedAccountCredentialResolver,
  ConnectedAccountStore,
  SharedEnvCredentialResolver,
} from './credentials/index.js';
import type { CredentialResolver } from './credentials/index.js';
import { resolveGateDataDir } from './data-dir.js';
import { loadGateKernelToken } from './gate-auth.js';
import { GatekeeperBase } from './gatekeeper-base.js';
import { startGateHost } from './host.js';
import { JsonFileIdempotencyStore } from './idempotency-store.js';
import {
  CliTransport,
  HttpTransport,
  McpTransport,
  SshPolicyTableSchema,
  SshTransport,
} from './kinds/index.js';
import type { SshPolicyRule, SshTarget, Transport } from './kinds/index.js';
import { parseManifestJson } from './manifest.js';
import { createGatekeeperServer } from './server.js';
import { assertTlsNotDisabled, buildTlsFetch, gateTlsOptionsFromEnv } from './tls.js';

/**
 * @nexttime/gatekeeper-base — protocol, four transport kinds (http/mcp/cli/ssh), manifest model,
 * credential resolution, idempotent apply storage (design doc §7.5). A concrete Gatekeeper
 * instance (S2.5's `gatekeepers/docker`/`gatekeepers/ragflow`, or a future S2.13-registered
 * instance) is this package's own `main()` for the common `http`/`cli` cases below, driven
 * entirely by env vars and a manifest file — no per-system code required, matching this task's own
 * "门不是逐系统写的代码" goal. A gate needing `mcp`/`ssh` transports, or non-file-based manifest
 * loading, constructs `GatekeeperBase`/`createGatekeeperServer` directly instead of using `main()`.
 */
export const VERSION = '0.1.0';

export { GatekeeperBase } from './gatekeeper-base.js';
export {
  CONNECTOR_NAME_PATTERN,
  GATE_ID_PATTERN,
  buildAnnounceBody,
  createAnnouncer,
} from './announce.js';
export type { AnnounceBody, Announcer, AnnouncerOptions } from './announce.js';
export { ChangeScopeUnavailableError, createChangeScopeReader } from './change-scope.js';
export type { ChangeScopeReader, ChangeScopeReaderOptions } from './change-scope.js';
export { LogScopeUnavailableError, createLogScopeReader } from './log-scope.js';
export type { LogScopeReader, LogScopeReaderOptions } from './log-scope.js';
export {
  assertTlsNotDisabled,
  buildTlsFetch,
  gateTlsOptionsFromEnv,
  insecureTlsEnvWarning,
} from './tls.js';
export type { GateTlsOptions } from './tls.js';
export type {
  ApplyResult,
  GatekeeperBaseCallContext,
  GatekeeperBaseOptions,
  HealthResult,
  ObserveResult,
  RevertResult,
  SimulateResult,
} from './gatekeeper-base.js';

export { createGatekeeperServer, mapGatekeeperError, registerGateRoutes } from './server.js';
export type {
  CreateGatekeeperServerOptions,
  CredentialRouteContext,
  GateRouteContext,
  RegisterGateRoutesOptions,
} from './server.js';
export { createGateHost, startGateHost, GATE_HOST_DEFAULT_PORT } from './host.js';
export type { GateHost, GateHostOptions } from './host.js';

export {
  GATE_KERNEL_TOKEN_FILE_ENV,
  createGateAuthGuard,
  loadGateKernelToken,
  registerGateAuthGuard,
  resolveGateKernelTokenFile,
} from './gate-auth.js';
export type { GateAuthGuard } from './gate-auth.js';

export {
  DEFAULT_GATE_TOKEN_FILE,
  GATE_TOKEN_MIN_LENGTH,
  GateTokenError,
  gateAuthorizationHeader,
  normalizeGateToken,
} from './gate-token.js';

export {
  ApplyLookupRequestSchema,
  ApplyRequestSchema,
  CredentialPresenceRequestSchema,
  CredentialPresenceResponseSchema,
  DescribeOperationsRequestSchema,
  DescribeOperationsResponseSchema,
  HealthResponseSchema,
  ObservedFactCandidateSchema,
  ObserveRequestSchema,
  ObserveResponseSchema,
  RevertRequestSchema,
  RevertResponseSchema,
  SimulateRequestSchema,
  SimulateResponseSchema,
} from './protocol.js';
export type {
  ApplyLookupRequest,
  ApplyRequest,
  ApplyResponse,
  CredentialPresenceRequest,
  CredentialPresenceResponse,
  DescribeOperationsRequest,
  DescribeOperationsResponse,
  HealthResponse,
  ObservedFactCandidate,
  ObserveRequest,
  ObserveResponse,
  RevertRequest,
  RevertResponse,
  SimulateRequest,
  SimulateResponse,
} from './protocol.js';

export * from './errors.js';

export { networkFailureCode, networkFailureDelivery } from './network-failure.js';
export type { NetworkFailureDelivery } from './network-failure.js';
export { failedAfterAnswer, failedBeforeAnswer } from './kinds/call-failure.js';

export {
  canonicalBinding,
  canonicalJson,
  operationDefinition,
  operationDefinitionDigest,
  shortOperationDigest,
} from './operation-digest.js';

export { resolveGateDataDir } from './data-dir.js';

export { ResponseBodyTooLargeError, readBodyWithin } from './bounded-body.js';

export { parseManifestJson } from './manifest.js';

export { assertParamsValid } from './params-validation.js';

export { applyResultMapping } from './result-mapping.js';

export {
  JsonFileIdempotencyStore,
  InMemoryIdempotencyStore,
} from './idempotency-store.js';
export type { IdempotencyLookupResult, IdempotencyStore } from './idempotency-store.js';

export {
  HostedCredentialResolver,
  SharedEnvCredentialResolver,
  ConnectedAccountStore,
  ConnectedAccountCredentialResolver,
} from './credentials/index.js';
export type { CredentialResolver, ResolvedCredential } from './credentials/index.js';

export {
  HttpTransport,
  encodePathSegment,
  gateOwnedParamsOf,
  importOpenApi,
  isGateOwnedHeader,
  isGateOwnedQueryParam,
  MAX_OPENAPI_DOCUMENT_BYTES,
  readOpenApiDocument,
  resolveBindingUrl,
  MAX_MCP_TOOLS_LIST_BYTES,
  McpTransport,
  importMcpTools,
  CliTransport,
  renderCommandTemplate,
  SshTransport,
  classifyCommand,
  NO_REDIRECTS,
  isRedirectStatus,
  redirectRefusalMessage,
  redirectTargetForDisplay,
  refuseRedirect,
  UNCHECKED_ANSWER,
  credentialEchoLine,
  injectedCredentialMask,
} from './kinds/index.js';
export type {
  Transport,
  TransportKind,
  TransportInvokeContext,
  TransportInvokeResult,
  GateOwnedParam,
  GateOwnedParamLocation,
  HttpTransportOptions,
  OpenApiDocumentLike,
  McpTransportOptions,
  McpToolLike,
  McpToolsListResult,
  RedirectAdvice,
  InjectedCredentialMask,
  CliTransportOptions,
  ExecFileFn,
  SshTransportOptions,
  SshTarget,
  SshPolicyRule,
  SshClassification,
  SshExecFn,
} from './kinds/index.js';

// -------------------------------------------------------------------------------------------
// main() — env-driven bootstrap for the common http/cli/ssh single-transport case.
// -------------------------------------------------------------------------------------------

async function loadManifest(path: string | undefined): Promise<Operation[]> {
  if (!path) return [];
  const raw = await readFile(path, 'utf8');
  return parseManifestJson(raw, path);
}

/**
 * S2.13: also returns the `ConnectedAccountStore` instance itself (`undefined` in shared mode) —
 * `startGatekeeperServer` below passes it to `createGatekeeperServer` so `POST`/
 * `DELETE /gate/connected-accounts` can write to the *same* store `observe`/`apply` read
 * credentials from, rather than constructing (and discarding) a second one.
 *
 * `GATE_STORE_KEY_FILE` (review lane 5, P2-6) — the AES key protecting every credential
 * `ConnectedAccountStore` holds at rest — deserves the same provisioning as `handle_key`/
 * `internal_token`/`gate_token`: a compose `secrets:` entry (0640, group 10001, never a plain
 * bind-mounted data-volume file an operator might back up or copy alongside less sensitive
 * config). This function only reads the env var name a deployment points at it; it is the
 * deploying compose service's own job to mount it as a secret (see `connected-account.ts`'s class
 * doc comment for the same note at the store itself).
 */
function buildCredentialResolver(
  mode: GateCredentialMode,
  dataDir: string,
  env: NodeJS.ProcessEnv,
): { resolver: CredentialResolver; connectedAccountStore: ConnectedAccountStore | undefined } {
  if (mode === 'connected_account') {
    const keyFilePath = env.GATE_STORE_KEY_FILE;
    if (!keyFilePath) {
      throw new Error('GATE_CREDENTIAL_MODE=connected_account requires GATE_STORE_KEY_FILE');
    }
    const store = new ConnectedAccountStore({ dataDir, keyFilePath });
    return {
      resolver: new ConnectedAccountCredentialResolver(store),
      connectedAccountStore: store,
    };
  }
  return { resolver: new SharedEnvCredentialResolver({ env }), connectedAccountStore: undefined };
}

/** Validates `GATE_CREDENTIAL_MODE` (legacy 764): one of the platform's credential modes
 *  (`GATE_CREDENTIAL_MODE_VALUES`). Anything else — `connected-account`, `Shared` — refuses to start,
 *  where it used to come up as a shared gate with no word of why. Unset or empty → `shared`. */
export function parseGateCredentialMode(raw: string | undefined): GateCredentialMode {
  if (raw === undefined || raw === '') return 'shared';
  if (!isGateCredentialMode(raw)) {
    throw new Error(
      `GATE_CREDENTIAL_MODE must be ${GATE_CREDENTIAL_MODE_VALUES.join(' | ')} (got "${raw}")`,
    );
  }
  return raw;
}

/** Validates `GATE_SSH_PORT` (review lane 5, P3 batch — `Number(raw)` on a non-numeric value
 *  silently produced `NaN`, which `sshConnectionArgs` then stringified into a broken `-p NaN`
 *  argument instead of failing at startup). `undefined` → ssh's own default port. */
export function parseSshPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`GATE_SSH_PORT must be an integer in 1..65535 (got "${raw}")`);
  }
  return port;
}

/**
 * `GATE_SSH_POLICY_FILE` (review lane 5, P3 batch): a *file path* to the policy table's JSON, read
 * from disk — the env var name always implied a path, but the implementation only ever
 * `JSON.parse`d the env var's own value directly, so it could never actually hold a file path.
 * Kept backward compatible with every existing deployment that already sets it to inline JSON
 * (`docker-compose.yml`'s `accept-s2-ssh-gate`: `GATE_SSH_POLICY_FILE: "[]"`): a value whose first
 * non-whitespace character is `[` is parsed as inline JSON directly; anything else is treated as a
 * path and read from disk.
 */
export async function loadSshPolicyTable(raw: string | undefined): Promise<SshPolicyRule[]> {
  if (!raw) return [];
  const trimmed = raw.trim();
  let table: unknown;
  try {
    table = JSON.parse(trimmed.startsWith('[') ? trimmed : await readFile(raw, 'utf8'));
  } catch (err) {
    // Which variable, and only that: Node's own message may repeat what the file holds.
    const problem =
      err instanceof SyntaxError
        ? 'not valid JSON'
        : `the file could not be read (${(err as NodeJS.ErrnoException).code ?? 'unknown'})`;
    throw new Error(`GATE_SSH_POLICY_FILE: ${problem}`);
  }
  const parsed = SshPolicyTableSchema.safeParse(table);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => {
    const [index, ...field] = issue.path;
    const where = index === undefined ? 'the table' : `rule ${Number(index) + 1}`;
    return `${where}${field.length > 0 ? ` ${field.join('.')}` : ''}: ${issue.message}`;
  });
  throw new Error(`GATE_SSH_POLICY_FILE: ${problems.join('; ')}`);
}

async function buildTransport(kind: string, env: NodeJS.ProcessEnv): Promise<Transport> {
  // GATE_TLS_CA_FILE / GATE_TLS_SERVERNAME (tls.ts): only the two fetch-based transports have a
  // TLS client to configure; `undefined` keeps the plain global fetch.
  const tls = gateTlsOptionsFromEnv(env);
  const fetchImpl = tls ? buildTlsFetch(tls) : undefined;
  if (kind === 'http') {
    const baseUrl = env.GATE_TARGET_BASE_URL;
    if (!baseUrl) throw new Error('GATE_TRANSPORT_KIND=http requires GATE_TARGET_BASE_URL');
    return new HttpTransport({ baseUrl, ...(fetchImpl ? { fetchImpl } : {}) });
  }
  if (kind === 'mcp') {
    const endpoint = env.GATE_TARGET_ENDPOINT;
    if (!endpoint) throw new Error('GATE_TRANSPORT_KIND=mcp requires GATE_TARGET_ENDPOINT');
    return new McpTransport({ endpoint, ...(fetchImpl ? { fetchImpl } : {}) });
  }
  if (kind === 'cli') {
    return new CliTransport();
  }
  if (kind === 'ssh') {
    const host = env.GATE_SSH_HOST;
    const user = env.GATE_SSH_USER;
    if (!host || !user) {
      throw new Error('GATE_TRANSPORT_KIND=ssh requires GATE_SSH_HOST and GATE_SSH_USER');
    }
    const strict = env.GATE_SSH_STRICT_HOST_KEY_CHECKING;
    if (strict !== undefined && strict !== 'yes' && strict !== 'accept-new' && strict !== 'no') {
      throw new Error(
        `GATE_SSH_STRICT_HOST_KEY_CHECKING must be yes | accept-new | no (got "${strict}")`,
      );
    }
    const target: SshTarget = {
      host,
      user,
      port: parseSshPort(env.GATE_SSH_PORT),
      identityFile: env.GATE_SSH_IDENTITY_FILE,
      // Host-key policy (kinds/ssh.ts): production gates pin the target's key in a known_hosts
      // file (`yes` + GATE_SSH_KNOWN_HOSTS_FILE); test fixtures may use `no`. Unset → OpenSSH's
      // own default, which under BatchMode fails closed on an unknown host.
      strictHostKeyChecking: strict,
      knownHostsFile: env.GATE_SSH_KNOWN_HOSTS_FILE,
    };
    const policyTable = await loadSshPolicyTable(env.GATE_SSH_POLICY_FILE);
    return new SshTransport({ target, policyTable });
  }
  throw new Error(`unknown GATE_TRANSPORT_KIND "${kind}" (expected http/mcp/cli/ssh)`);
}

export async function startGatekeeperServer(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ app: ReturnType<typeof createGatekeeperServer>; close(): Promise<void> }> {
  // Loaded first, synchronously, before any other IO (matches `loadGateKernelToken`'s own doc
  // comment: a gate refuses to start without a readable, valid token file, review lane 5, P1-1).
  const token = loadGateKernelToken(env);
  // Also before any other IO — a gate must never come up with certificate verification silently
  // disabled (review lane 5, P3 batch; tls.ts's own doc comment).
  assertTlsNotDisabled(env);
  const dataDir = resolveGateDataDir(env);
  const manifest = await loadManifest(env.GATE_MANIFEST_FILE);
  const transport = await buildTransport(env.GATE_TRANSPORT_KIND ?? 'http', env);
  const { resolver: credentialResolver, connectedAccountStore } = buildCredentialResolver(
    parseGateCredentialMode(env.GATE_CREDENTIAL_MODE),
    dataDir,
    env,
  );
  const idempotencyStore = new JsonFileIdempotencyStore(dataDir);

  const gate = new GatekeeperBase({ manifest, transport, credentialResolver, idempotencyStore });
  const app = createGatekeeperServer({ gate, logger: true, connectedAccountStore, token });

  const port = Number(env.GATE_PORT ?? 8090);
  const host = env.GATE_BIND_ADDR ?? '0.0.0.0';
  await app.listen({ port, host });

  // P-B1: self-registration with the kernel (announce.ts) — a no-op unless GATE_ID etc. are set.
  const unusableOperations = gate.unusableOperations();
  if (unusableOperations.length > 0) {
    console.error(
      JSON.stringify({
        level: 'warn',
        msg: 'gate: these Operations are refused whatever their params are — no rule of GATE_SSH_POLICY_FILE lets them run (docs/runbooks/add-gatekeeper.md §4b)',
        unusableOperations,
      }),
    );
  }
  const announcer = createAnnouncer({ env, manifest, unusableOperations });
  announcer.start();

  return {
    app,
    close: async () => {
      announcer.stop();
      await app.close();
    },
  };
}

export function main(): void {
  // P-B2a: `GATE_MODE=host` runs the generic multi-instance gate host (host.ts) instead of the
  // single-transport gate; everything else about the container (image, secrets, data dir) is shared.
  const start: Promise<unknown> =
    process.env.GATE_MODE === 'host' ? startGateHost() : startGatekeeperServer();
  start.catch((err: unknown) => {
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'gatekeeper-base: failed to start',
        error: String(err),
      }),
    );
    process.exitCode = 1;
  });
}

const isMainModule =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  main();
}
