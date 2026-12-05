import { readFile } from 'node:fs/promises';
import {
  HANDLE_BINDINGS_FILE_ENV,
  INTERNAL_TOKEN_FILE_ENV,
  InternalTokenError,
  normalizeInternalToken,
  resolveInternalTokenFile,
} from '@nexttime/shared';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { DEFAULT_PROVIDER_KEYS_DIR } from './provider-keys.js';

/**
 * config: env vars (`loadConfig`) and `${NEXTTIME_DATA}/config/llm-providers.yaml`
 * (`loadProvidersFile`) — the schema design doc §7.7/§9.2 and docs/development-tasks.md S1.7
 * define: "同一份配置生成内核路由表与 models.json" (this file's `ProviderConfigSchema` is that one
 * schema; `gen-models-json.ts` derives pi's `models.json` from it, and `proxy.ts` derives the
 * inbound-route/whitelist/upstream-forwarding table from it directly — no separate copy).
 *
 * Field names in the YAML are snake_case (`upstream_base_url`, `api_key_env`) — these are the
 * exact names the S1.7 task brief specifies for this on-disk config file, unlike this package's
 * JSON wire contracts (report.ts, revocation.ts), which use this codebase's established camelCase
 * convention instead (see report.ts's own doc comment for that distinction).
 */

/** Default `LLM_PROXY_PORT` — also what `gen-models-json.ts` bakes into `models.json`'s
 *  `baseUrl`s, so the two can never drift on which port the proxy actually listens on. */
export const DEFAULT_LLM_PROXY_PORT = 8082;

/** pi-ai's `ModelCost` shape (verified against pi 0.84.4's own schema —
 *  pi-0.84.4/packages/coding-agent/src/core/model-config.ts `ModelCostSchema`): four required
 *  per-token-type USD rates, plus optional volume `tiers`. A model entry's `cost` is optional
 *  (many deployments won't configure pricing at all), but once present every rate is required —
 *  matching pi's own schema exactly, since `gen-models-json.ts` writes this straight through into
 *  `models.json`'s own `cost` field. */
const ModelCostRatesSchema = {
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
};
const ModelCostTierSchema = z
  .object({ inputTokensAbove: z.number(), ...ModelCostRatesSchema })
  .strict();
export const ModelCostSchema = z
  .object({ ...ModelCostRatesSchema, tiers: z.array(ModelCostTierSchema).optional() })
  .strict();
export type ModelCost = z.infer<typeof ModelCostSchema>;

const ProviderModelSchema = z
  .object({
    id: z.string().min(1),
    cost: ModelCostSchema.optional(),
    /** S6-B: optional display name — surfaces in the console and as pi's own optional
     *  `ModelDefinition.name` in `models.json` (verified against pi 0.84.4's
     *  `packages/coding-agent/src/core/model-config.ts` `ModelDefinitionSchema`, where `name` is
     *  `Type.Optional(Type.String())`). Absent = the id is the name. */
    display_name: z.string().min(1).optional(),
    /** Legacy 1012 (C-005 AT3): the model takes images — written to `models.json` as pi's
     *  `input: ["text", "image"]` (`gen-models-json.ts`). Absent = text only, pi's own default for a
     *  model a `models.json` defines. Set by the administrator; nothing discovers it. */
    vision: z.boolean().optional(),
  })
  .strict();
export type ProviderModel = z.infer<typeof ProviderModelSchema>;

/** The header the *inbound* request carries the Handle in — the same header the upstream request
 *  substitutes the real provider key into (S1.7 task brief). Verified against pi 0.84.4's own
 *  provider implementations: `openai-completions`/`openai-responses` send `Authorization: Bearer
 *  <key>` (pi-0.84.4/packages/ai/src/api/openai-completions.ts, .../openai-responses.ts — both
 *  construct `new OpenAI({ baseURL: model.baseUrl, ... })`, the official `openai` SDK's own
 *  Bearer-auth convention); `anthropic-messages` sends `x-api-key: <key>` with no scheme prefix
 *  (pi-0.84.4/packages/ai/src/api/anthropic-messages.ts `new Anthropic({ baseURL: model.baseUrl
 *  })`, the official `@anthropic-ai/sdk`'s own convention). */
const ProviderAuthSchema = z
  .object({
    header: z.enum(['authorization', 'x-api-key']),
    scheme: z.literal('Bearer').optional(),
  })
  .strict();
export type ProviderAuth = z.infer<typeof ProviderAuthSchema>;

/**
 * `upstream_base_url` must be the bare provider origin, e.g. `https://api.openai.com` or
 * `https://api.anthropic.com` — **never** ending in `/v1`. `proxy.ts` forwards an inbound request
 * by stripping only the leading `/<provider>` path segment and appending the remainder verbatim
 * onto this base; the remainder already starts with `/v1` for every supported `api` kind (design
 * doc's own inbound-route naming: `/<provider>/v1/*` for the OpenAI-compatible kinds,
 * `/<provider>/v1/messages` for Anthropic). This one rule works uniformly for both provider
 * families only because the official SDKs disagree on whether their own `baseUrl` config
 * includes `/v1` (verified in pi 0.84.4's source, same files cited on `ProviderAuthSchema` above):
 * `openai`'s `baseURL` already ends in `/v1` and the SDK appends `/chat/completions` or
 * `/responses`; `@anthropic-ai/sdk`'s `baseURL` does **not** end in `/v1` and the SDK appends
 * `/v1/messages` itself. `gen-models-json.ts` bakes the matching convention into each provider's
 * `models.json` `baseUrl` (`/<name>/v1` for the OpenAI kinds, bare `/<name>` for Anthropic) so the
 * inbound path this proxy actually receives is already correct without any per-kind branching
 * here.
 */
export const ProviderConfigSchema = z
  .object({
    api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']),
    upstream_base_url: z.string().url(),
    /** Name of the env var (in this container's own env — `secrets/llm-proxy.env`, design doc
     *  §10.2) holding the real provider key. Never the key itself. Optional as of S7-A
     *  (docs/STATUS.md 维护者决定 2026-09-22 ①): a store provider (admin-api.ts, provider-
     *  store.ts) may omit it entirely and rely purely on a console-written key instead
     *  (key-store.ts) — resolution tries the console key first, then this env var, so a file/yaml
     *  provider keeps `api_key_env` required in practice (the yaml has no console-key concept of
     *  its own) even though the schema allows omitting it there too. */
    api_key_env: z.string().min(1).optional(),
    auth: ProviderAuthSchema,
    models: z.array(ProviderModelSchema).min(1),
    /** S6-B: optional display name for the console; absent = the provider name. */
    display_name: z.string().min(1).optional(),
  })
  .strict();
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

/**
 * S6-B: provider names are the first path segment of every inbound route (`/<provider>/v1/*`),
 * and the admin API (`admin-api.ts`) now lives under `/admin/*` on the same listener — so a
 * provider literally named `admin` would shadow it (and `healthz` already is a route). Refused at
 * load time for the yaml (below) and at write time for the store (provider-store.ts) rather than
 * silently shadowed; the same list is published as `LLM_PROVIDER_RESERVED_IDS` in
 * `@nexttime/shared`'s wire/llm-admin.ts so the console can refuse it before the round trip.
 */
export const RESERVED_PROVIDER_NAMES: ReadonlySet<string> = new Set([
  'admin',
  'healthz',
  'internal',
]);
/** One of the three `api` kinds this proxy understands — verified against pi 0.84.4's own
 *  provider implementations (see `ProviderAuthSchema`'s doc comment above for the exact files). */
export type ProviderApiKind = ProviderConfig['api'];

export const LlmProvidersFileSchema = z
  .object({
    providers: z.record(z.string(), ProviderConfigSchema),
  })
  .strict();
export type LlmProvidersFile = z.infer<typeof LlmProvidersFileSchema>;

export class LlmProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmProxyConfigError';
  }
}

/** Reads and validates `${NEXTTIME_DATA}/config/llm-providers.yaml` (or the example file, in
 *  tests). Loaded once at startup — this package does not hot-reload it (unlike
 *  `egress-proxy`'s `SOURCE_MAP_FILE`); a config change needs a container restart. */
export async function loadProvidersFile(filePath: string): Promise<LlmProvidersFile> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    throw new LlmProxyConfigError(
      `failed to read llm-providers.yaml at "${filePath}": ${String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    throw new LlmProxyConfigError(
      `failed to parse llm-providers.yaml at "${filePath}" as YAML: ${String(err)}`,
    );
  }

  const result = LlmProvidersFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new LlmProxyConfigError(
      `llm-providers.yaml at "${filePath}" does not match the expected schema: ${result.error.message}`,
    );
  }
  for (const name of Object.keys(result.data.providers)) {
    if (RESERVED_PROVIDER_NAMES.has(name)) {
      throw new LlmProxyConfigError(
        `llm-providers.yaml at "${filePath}": provider name "${name}" is reserved for this proxy's own routes`,
      );
    }
  }
  return result.data;
}

/**
 * Reads the internal-plane token file (`NEXTTIME_INTERNAL_TOKEN_FILE`, default
 * `/run/secrets/internal_token` — `@nexttime/shared`'s `internal-token.ts` contract, the same one
 * `packages/kernel/src/interfaces/internal-auth`'s `loadInternalToken` reads on the other end of
 * the wire; deliberately duplicated here rather than shared, since that module is IO-free by
 * design — see its own doc comment). `index.ts`'s `startLlmProxy` calls this only when
 * `config.kernelUrl` is set (fix/internal-plane-auth, 2026-09): with no kernel to reach, the two
 * internal-plane clients below (`LlmUsageReporter`, `RevocationSync`) are already no-ops, and this
 * package must not fail to start over a token it will never present. When `kernelUrl` *is*
 * configured, an unreadable/unusable token file fails startup — this proxy cannot report usage or
 * sync revocations without it, so degrading silently would be worse than not starting.
 */
export async function loadInternalToken(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> {
  const file = resolveInternalTokenFile(env);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'error';
    throw new InternalTokenError(
      `cannot read the internal-plane token file "${file}" (${INTERNAL_TOKEN_FILE_ENV}; ${code}) — llm-proxy refuses to start without it while KERNEL_URL is configured: generate it with scripts/gen-handle-keys.sh and mount it as the compose secret internal_token`,
    );
  }
  return normalizeInternalToken(raw, file);
}

export interface LlmProxyConfig {
  /** All interfaces — reachable from both `control` (kernel-adjacent tooling) and `workers`
   *  (agent containers) networks (design doc §10.2 compose block). */
  readonly port: number;
  /** Base URL for `POST/GET ${kernelUrl}/internal/*`. Unset disables both usage reporting and
   *  revocation sync (fail-open on the latter — see revocation.ts). */
  readonly kernelUrl: string | undefined;
  readonly handlePublicKeyFile: string;
  readonly providersFile: string;
  readonly revocationSyncIntervalMs: number;
  /** How far back of the last successful sync's `now` to re-request on the next poll, to absorb
   *  clock/transaction-commit skew (revocation.ts doc comment). */
  readonly revocationSyncOverlapMs: number;
  readonly usageFlushIntervalMs: number;
  readonly usageMaxFlushIntervalMs: number;
  readonly usageMaxQueueSize: number;
  /** Caps how much of a request body this proxy buffers (it must buffer the whole body to read
   *  `model` and, for one provider kind, mutate it — see proxy.ts). */
  readonly maxRequestBodyBytes: number;
  /** Idle timeout for the upstream connection — generous by default: LLM responses can stall for
   *  tens of seconds mid-stream while the model "thinks". */
  readonly upstreamIdleTimeoutMs: number;
  readonly upstreamConnectTimeoutMs: number;
  /** Legacy 161: `CLIENT_STALL_TIMEOUT_MS` — how long a client may leave a backlog of the answer
   *  untaken before it is cut off (proxy.ts `ProxyServerOptions.clientStallTimeoutMs`). */
  readonly clientStallTimeoutMs: number;
  /** S6-B (docs/console-completion-plan.md §5.4): the console-managed provider store —
   *  `providers.json` in this service's own read-write state mount (`${NEXTTIME_DATA}/llm-proxy`
   *  → `/data/state`, docker-compose.yml). The yaml above stays the operator-managed base; store
   *  entries extend / override it by name (provider-store.ts, catalog.ts). */
  readonly providerStoreFile: string;
  /** S7-A: the console-written provider secrets — `keys.json`, in the *same* read-write state
   *  mount as `providerStoreFile` above (`${NEXTTIME_DATA}/llm-proxy` → `/data/state`), keyed by
   *  provider id (key-store.ts). Never the operator's `secrets/llm-proxy.env` — that file is not
   *  writable by this process and is not this config value. */
  readonly keyStoreFile: string;
  /** S6-B: where the merged catalog is rewritten as pi's `models.json` after every admin mutation
   *  (`.tmp` + rename — the same atomic guarantee `make gen-models` gives). The kernel's
   *  `list_models` / `list_platform_models` and every spawned agent container read this file.
   *  S7-A (docs/STATUS.md 维护者决定 2026-09-22 ⑤: do NOT chown `${NEXTTIME_DATA}/config/`):
   *  moved out of `config/` into its own `${NEXTTIME_DATA}/models/` directory — owned 10001 by
   *  `scripts/host-env-init.sh`, mounted read-write into *only* this service (compose), so the
   *  operator's `config/` never needs to change ownership for this proxy to rewrite the file.
   *  Never written at startup — an acceptance run swaps this service's yaml for the fake provider
   *  file (deploy/accept/docker-compose.fake.yml) and must not clobber the production catalog. */
  readonly modelsJsonOutFile: string;
  /** S6-B leftover 19: poll interval for `GET ${kernelUrl}/internal/llm-budget-exhausted`
   *  (budget-sync.ts) — the I18 "100% 时代理返回预算耗尽错误" signal. */
  readonly budgetSyncIntervalMs: number;
  /** S6-B: ceiling for the two upstream round trips of `POST /admin/providers/:id/test`. */
  readonly providerTestTimeoutMs: number;
  /** R-24: the directory of provider key files, one per `api_key_env` name (provider-keys.ts).
   *  Optional so a hand-built config keeps compiling; `loadConfig` always sets it. */
  readonly providerKeysDir?: string;
  /** Source binding (source-binding.ts): `NEXTTIME_SUBNET_WORKERS`, the agent containers'
   *  network. Unset → no source binding: every peer presents its Handle in a header, and a
   *  container-held Handle is refused from all of them (no agent container can call this proxy). */
  readonly workersSubnet?: string;
  /** `HANDLE_BINDINGS_FILE` — worker-supervisor's bindings file (read-only mount of the
   *  `handle-bindings` tmpfs volume). With `workersSubnet` set and this unset, every
   *  `workers`-network request is refused (fail closed). */
  readonly handleBindingsFile?: string;
}

/**
 * Legacy 161: default for `CLIENT_STALL_TIMEOUT_MS`. Every client (pi in an agent container, the
 * kernel) sits on the same host network as this proxy, so a healthy one takes a socket's worth of
 * answer in milliseconds; 15 s is a client that has stopped reading (a frozen Worker), well inside
 * the send timeouts provider front ends are commonly given (nginx: 60 s), so the proxy never
 * holds a stalled client long enough for the provider to give up on the proxy.
 */
export const CLIENT_STALL_TIMEOUT_MS = 15_000;

function parseIntEnv(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LlmProxyConfig {
  return {
    port: parseIntEnv(env.LLM_PROXY_PORT, DEFAULT_LLM_PROXY_PORT),
    kernelUrl: env.KERNEL_URL,
    handlePublicKeyFile: env.HANDLE_PUBLIC_KEY_FILE ?? '/data/config/handle.pub',
    providersFile: env.LLM_PROVIDERS_FILE ?? '/data/config/llm-providers.yaml',
    revocationSyncIntervalMs: parseIntEnv(env.REVOCATION_SYNC_INTERVAL_MS, 15_000),
    revocationSyncOverlapMs: parseIntEnv(env.REVOCATION_SYNC_OVERLAP_MS, 60_000),
    usageFlushIntervalMs: parseIntEnv(env.USAGE_FLUSH_INTERVAL_MS, 2000),
    usageMaxFlushIntervalMs: parseIntEnv(env.USAGE_MAX_FLUSH_INTERVAL_MS, 60_000),
    usageMaxQueueSize: parseIntEnv(env.USAGE_MAX_QUEUE_SIZE, 1000),
    maxRequestBodyBytes: parseIntEnv(env.MAX_REQUEST_BODY_BYTES, 10 * 1024 * 1024),
    upstreamIdleTimeoutMs: parseIntEnv(env.UPSTREAM_IDLE_TIMEOUT_MS, 300_000),
    upstreamConnectTimeoutMs: parseIntEnv(env.UPSTREAM_CONNECT_TIMEOUT_MS, 10_000),
    clientStallTimeoutMs: parseIntEnv(env.CLIENT_STALL_TIMEOUT_MS, CLIENT_STALL_TIMEOUT_MS),
    providerStoreFile: env.LLM_PROVIDER_STORE_FILE ?? '/data/state/providers.json',
    keyStoreFile: env.LLM_KEY_STORE_FILE ?? '/data/state/keys.json',
    modelsJsonOutFile: env.MODELS_JSON_OUT_FILE ?? '/data/models/models.json',
    budgetSyncIntervalMs: parseIntEnv(env.BUDGET_SYNC_INTERVAL_MS, 15_000),
    providerTestTimeoutMs: parseIntEnv(env.PROVIDER_TEST_TIMEOUT_MS, 30_000),
    providerKeysDir: env.LLM_PROVIDER_KEYS_DIR || DEFAULT_PROVIDER_KEYS_DIR,
    workersSubnet: env.NEXTTIME_SUBNET_WORKERS?.trim() || undefined,
    handleBindingsFile: env[HANDLE_BINDINGS_FILE_ENV]?.trim() || undefined,
  };
}
