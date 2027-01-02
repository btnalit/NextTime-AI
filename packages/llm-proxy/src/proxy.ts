import { randomUUID } from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import {
  CORRELATION_ID_HEADER,
  type HandleClaims,
  type LlmUsageRefusalScope,
  type LlmUsageStatus,
  MODEL_CALL_PURPOSE_HEADER,
  SOURCE_BOUND_CAPABILITY_HANDLE,
  UNBOUND_SOURCE_CODE,
  UNBOUND_SOURCE_MESSAGE,
  handleAllowsModel,
  handleHolderOf,
  isRedirectStatus,
  modelCallPurpose,
  resolveCorrelationId,
} from '@nexttime/shared';
import type { CryptoKey } from 'jose';
import type { ExhaustedBudgetRow } from './budget-sync.js';
import { deliverToClient } from './client-delivery.js';
import { CLIENT_STALL_TIMEOUT_MS, type ProviderApiKind, type ProviderConfig } from './config.js';
import { HandleAuthError, extractHandleToken, verifyInboundHandle } from './handle-auth.js';
import { BodyTooLargeError, readBufferedBody, sendJson } from './http-util.js';
import { type LlmProxyMetrics, createLlmProxyMetrics, respondMetrics } from './metrics.js';
import {
  type ServerToolStripResult,
  buildOutboundHeaders,
  buildOutboundSearch,
  stripProviderServerTools,
} from './outbound-policy.js';
import { checkProviderKey } from './provider-keys.js';
import { describeUpstreamRedirect } from './provider-test.js';
import type { LlmUsageRecord, LlmUsageRecordContext } from './report.js';
import { type ProxySourceBinding, socketPeerAddress } from './source-binding.js';
import {
  UPSTREAM_ERROR_BODY_MAX_BYTES,
  oversizedUpstreamErrorBody,
  scrubUpstreamErrorBody,
  upstreamErrorClassification,
} from './upstream-error-body.js';
import {
  MAX_USAGE_SCAN_CHARS,
  computeCostUsd,
  createStreamUsageAccumulator,
  isRecordableCostUsd,
  parseUsageFromJsonBody,
} from './usage.js';

/**
 * proxy: the per-provider passthrough HTTP server (design doc §7.7; docs/development-tasks.md
 * S1.7). One route family per provider name: `/<provider>/v1/*` (OpenAI-compatible — chat/
 * completions, responses, models) and `/<provider>/v1/messages` (Anthropic) — see config.ts's
 * `ProviderConfigSchema.upstream_base_url` doc comment for exactly how an inbound path maps onto
 * the upstream URL (strip only the leading `/<provider>` segment, forward the rest verbatim).
 *
 * Request flow: parse `<provider>` from the path → verify the Handle — from the provider's
 * configured header, or, for an agent container on the `workers` network, the one bound to its
 * address (source-binding.ts) — (401 on missing/invalid/expired/revoked, and on a container-held
 * Handle presented anywhere but at its own container's address) → for `GET .../v1/models`,
 * synthesize the response from the provider's whitelist without ever calling upstream (never
 * leaks a non-whitelisted model id) → otherwise check the request against `ACTION_PATH_BY_API`
 * (design/review lane-6 P1-2): exactly one (method, path) per provider `api` kind is forwardable
 * — anything else (multipart uploads, files, fine-tuning, batches, DELETE, any other path) is
 * rejected with 404/405 **without ever contacting upstream** — then buffer the request body
 * (capped), require it to parse as a JSON object with a non-empty string `model` (400 otherwise —
 * this proxy is JSON-only, no passthrough for opaque/non-JSON bodies), 403 if `model` is not
 * whitelisted, and apply the two deliberate body mutations: provider-side tools are removed (R-30,
 * outbound-policy.ts), and for an `openai-completions` streaming request
 * `stream_options.include_usage: true` is forced so the final chunk carries usage (S1.7 task
 * brief; an `openai-responses` stream carries it in `response.completed` unasked, R-10) → build
 * the upstream headers from an allow-list (R-30: never the inbound `authorization` / `x-api-key`,
 * so a Handle cannot reach the provider through either name, and no other agent-chosen header) and
 * set the provider's configured header to the real key (console key, else
 * `process.env[api_key_env]`) → forward to `upstream_base_url`, redirects refused (R-23) → stream
 * a successful response back **byte-for-byte untouched** while a parallel, non-mutating read
 * extracts usage (usage.ts) → report the parsed usage (report.ts).
 *
 * A successful response's bytes are never altered, streaming or not. The one exception is an
 * error response (4xx / 5xx), which can quote the request and so the real key: it is read whole
 * (bounded) and forwarded as a scrubbed copy with its JSON structure kept (upstream-error-body.ts,
 * review of #549). Otherwise only the outbound *request* is ever narrowed or mutated, as above.
 *
 * Legacy 161: the upstream answer is always read to its end at the upstream's own pace — never
 * slowed down for the client, never aborted for it — and metered in full. Pausing the upstream
 * read for a slow client would let the provider's own send timeout cut the stream first (review
 * of #1391), and aborting it would leave the record short (the OpenAI-shaped APIs report usage
 * only at the very end): either way a client could make itself metered at next to nothing, past
 * the workspace's daily budget. What the client has not taken yet waits in this request's own
 * buffer, bounded by `clientBufferLimitBytes`; a client that falls further behind than that, or
 * leaves a backlog untaken for `clientStallTimeoutMs`, is cut off. A client that goes away or is
 * cut off is not forwarded to any more; its call is metered as `client_closed`. The cost is that
 * the provider finishes an answer nobody reads, bounded as before by the request's `max_tokens`
 * and the upstream idle timeout.
 *
 * Leftover 87: every request gets a correlation id — the caller's `x-correlation-id` when valid
 * (the platform extension sends the Turn id / the Worker's inherited id on every model call), else
 * a minted one — echoed back, written into each log line and the usage line, and **stripped**
 * before anything goes upstream (an internal id never reaches a third-party provider). `GET
 * /internal/metrics` (metrics.ts) is answered before any provider routing, internal-token guarded.
 *
 * E4-1b: a request may say what it is for (`MODEL_CALL_PURPOSE_HEADER`: the entry agent's background
 * memory learning). That goes into the call's usage record and nowhere else: nothing here decides by
 * it, and like every other agent-chosen header it never reaches the provider.
 */

/**
 * The single forwardable (method, path) pair per provider `api` kind — everything else 404/405s
 * before the request body is even read, let alone forwarded. `remainderPath` is the inbound path
 * with the leading `/<provider>` segment already stripped (see `handleRequest` below), so this is
 * exactly the suffix `gen-models-json.ts`'s `baseUrl` composition implies each `api` kind's SDK
 * appends: `openai`'s SDK appends `/chat/completions` or `/responses` onto a `baseUrl` already
 * ending in `/v1`; `@anthropic-ai/sdk` appends `/v1/messages` onto a bare origin. Multipart/file/
 * batch/fine-tuning endpoints and any HTTP verb other than POST for these paths (e.g. DELETE) are
 * deliberately absent — this proxy exists to forward one chat-completion shape per provider, not
 * to be a general passthrough for whatever the provider account can otherwise do.
 */
const ACTION_PATH_BY_API: Readonly<Record<ProviderApiKind, string>> = {
  'openai-completions': '/v1/chat/completions',
  'openai-responses': '/v1/responses',
  'anthropic-messages': '/v1/messages',
};

const STRIPPED_RESPONSE_HEADERS = new Set(['transfer-encoding', 'connection']);
const REWRITTEN_BODY_STRIPPED_HEADERS: ReadonlySet<string> = new Set(['content-encoding']);
/** A body fetch decoded no longer matches the upstream's `content-encoding`, nor its
 *  `content-length`, which counted the compressed bytes (legacy 257). */
const DECODED_BODY_STRIPPED_HEADERS: ReadonlySet<string> = new Set([
  'content-encoding',
  'content-length',
]);

/**
 * Whether fetch decodes `zstd` on a runtime (#1413 review by #501): undici's own condition, from
 * 7.11.0 on, is a zlib with `createZstdDecompress`. So CI's Node 22 (undici 6) passes a zstd body
 * on as sent, and the image's Node 24 (undici 7.11 or later) decodes it.
 */
export function fetchDecodesZstd(undiciVersion: string | undefined, zlibHasZstd: boolean): boolean {
  if (!zlibHasZstd || undiciVersion === undefined) return false;
  const [major = Number.NaN, minor = Number.NaN] = undiciVersion
    .split('.')
    .map((part) => Number.parseInt(part, 10));
  return major > 7 || (major === 7 && minor >= 11);
}

/** The content codings fetch decodes: gzip, x-gzip, deflate and br on every runtime, and zstd
 *  where `fetchDecodesZstd` says so. */
export function fetchDecodedCodings(zstd: boolean): ReadonlySet<string> {
  return new Set(['gzip', 'x-gzip', 'deflate', 'br', ...(zstd ? ['zstd'] : [])]);
}

/** This runtime's, for the global fetch the proxy calls upstreams with. */
const FETCH_DECODED_CODINGS = fetchDecodedCodings(
  fetchDecodesZstd(process.versions.undici, typeof zlib.createZstdDecompress === 'function'),
);

/**
 * Whether fetch handed this proxy the body already decoded (legacy 257). The proxy asks for
 * `accept-encoding: identity`, but an upstream can compress anyway. fetch then decodes the body
 * when it knows every coding in the list, and otherwise decodes none of it (undici's rule) — so a
 * decoded body goes on without the upstream's `content-encoding` and `content-length`, and any
 * other is passed on exactly as sent, labelled as sent.
 */
export function bodyDecodedByFetch(
  contentEncoding: string | null,
  decodedCodings: ReadonlySet<string> = FETCH_DECODED_CODINGS,
): boolean {
  if (contentEncoding === null) return false;
  const codings = contentEncoding.split(',').map((coding) => coding.trim().toLowerCase());
  return codings.every((coding) => decodedCodings.has(coding));
}

/** `response`'s body as text, read until it ends or passes `maxBytes` (then `tooLarge`, the rest
 *  cancelled unread). `onChunk` runs per chunk (the idle timeout); a read error ends it early. */
async function readBoundedBody(
  response: Response,
  maxBytes: number,
  onChunk: () => void,
): Promise<{ text: string; tooLarge: boolean; error: unknown }> {
  if (!response.body) return { text: '', tooLarge: false, error: undefined };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { text: '', tooLarge: true, error: undefined };
      }
      text += decoder.decode(value, { stream: true });
    }
    return { text: text + decoder.decode(), tooLarge: false, error: undefined };
  } catch (err) {
    return { text: text + decoder.decode(), tooLarge: false, error: err };
  }
}

function upstreamHeadersToNodeHeaders(
  headers: Headers,
  alsoStripped: ReadonlySet<string> = new Set(),
): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {};
  headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (!STRIPPED_RESPONSE_HEADERS.has(name) && !alsoStripped.has(name)) result[key] = value;
  });
  return result;
}

/**
 * Synthesizes an OpenAI-shaped `/v1/models` list from the provider's own whitelist, instead of
 * forwarding to upstream (S1.7 dispatch note: forwarding would leak every model the real
 * provider account can see, not just the ones this Handle is allowed to use).
 */
/** The provider's models this Handle may call — every one the provider offers, narrowed to the
 *  workspace's allowed models when the Handle carries them (M1, `handleAllowsModel`), so the list a
 *  client reads never offers a model the next call would be refused for. */
function respondModelsList(
  res: http.ServerResponse,
  providerName: string,
  provider: ProviderConfig,
  claims: HandleClaims,
): void {
  sendJson(res, 200, {
    object: 'list',
    data: provider.models
      .filter((model) => handleAllowsModel(claims, `${providerName}/${model.id}`))
      .map((model) => ({
        id: model.id,
        object: 'model',
        created: 0,
        owned_by: providerName,
      })),
  });
}

interface ParsedRequestBody {
  /** The bytes to forward upstream: the object checked below, re-serialized. */
  readonly outboundBody: Buffer;
  readonly modelId: string;
  /** R-30: what `stripProviderServerTools` removed (both lists empty = nothing). */
  readonly stripped: ServerToolStripResult;
}

export class InvalidRequestBodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRequestBodyError';
  }
}

/** Parses the buffered request body as JSON — this proxy is JSON-only for the one forwardable
 *  action route per provider (see `ACTION_PATH_BY_API`); an empty body, non-JSON content, a
 *  non-object body, or a missing/empty `model` field all throw `InvalidRequestBodyError` (400),
 *  never silently pass through to upstream. Applies the two deliberate mutations once the body is
 *  known-valid: provider-side tools and model switches are removed (R-30 and M1,
 *  outbound-policy.ts), and for `openai-completions` with `stream: true`,
 *  `stream_options.include_usage = true` is forced.
 *
 *  What goes upstream is always the parsed object, re-serialized — never the inbound bytes (M1,
 *  review #501 on #1693). `JSON.parse` keeps the last of a key written twice; a provider whose
 *  parser keeps the first would otherwise run the `model` (or tool `type`) this proxy never
 *  checked. Re-serializing keeps every key in order and every value; a number past 2^53 loses
 *  precision, which no request parameter this proxy forwards carries. */
function parseAndMaybeMutateBody(raw: Buffer, provider: ProviderConfig): ParsedRequestBody {
  let parsed: unknown;
  try {
    parsed = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : undefined;
  } catch {
    throw new InvalidRequestBodyError('request body must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidRequestBodyError('request body must be a JSON object');
  }

  const obj = parsed as Record<string, unknown>;
  const modelId = obj.model;
  if (typeof modelId !== 'string' || modelId.length === 0) {
    throw new InvalidRequestBodyError('request body must set a non-empty string "model"');
  }
  const isStreaming = obj.stream === true;
  const stripped = stripProviderServerTools(provider.api, obj);

  // R-10: Chat Completions only. The Responses API reports usage in its terminal stream event
  // unasked, and its `stream_options` has no `include_usage` (official reference: only
  // `include_obfuscation`) — injecting an undocumented field there only risks a 400 for a valid
  // request.
  if (provider.api === 'openai-completions' && isStreaming) {
    const existingStreamOptions =
      typeof obj.stream_options === 'object' && obj.stream_options !== null
        ? (obj.stream_options as Record<string, unknown>)
        : {};
    obj.stream_options = { ...existingStreamOptions, include_usage: true };
  }

  return { outboundBody: Buffer.from(JSON.stringify(obj), 'utf8'), modelId, stripped };
}

export interface ProxyServerOptions {
  /** The routing table. A plain record (S1.7 shape, still what most tests pass) is read as-is;
   *  a function is consulted per request — S6-B's `ProviderCatalog.getRoutable`, so a provider
   *  the administrator just created, edited or disabled through the admin API is honoured by the
   *  very next request with no restart (catalog.ts "hot reload"). A disabled provider is
   *  `undefined` here, i.e. 404 `unknown_provider` — indistinguishable from a name that never
   *  existed, by design. */
  readonly providers:
    | Readonly<Record<string, ProviderConfig>>
    | ((name: string) => ProviderConfig | undefined);
  readonly publicKey: CryptoKey;
  readonly isRevoked: (jti: string) => boolean;
  /** Source binding (source-binding.ts; `HANDLE_BINDINGS_FILE` + `NEXTTIME_SUBNET_WORKERS`): a
   *  `workers`-network peer is authenticated by the Handle bound to its address and reaches only
   *  the model routes and `/healthz`. Absent (tests, a dev proxy) → every peer presents its Handle
   *  in the header, and a container-held Handle is refused from all of them. */
  readonly sourceBinding?: ProxySourceBinding;
  /** S6-B leftover 19 (budget-sync.ts): consulted after Handle verification, before anything is
   *  forwarded. A row means "answer 402 `budget_exhausted` for this workspace" — see
   *  `BUDGET_EXHAUSTED_STATUS` below for why 402 and not 429. Optional: absent (tests, a kernel-
   *  less proxy) means never exhausted. */
  readonly isBudgetExhausted?: (workspaceId: string) => ExhaustedBudgetRow | undefined;
  /** S6-B (admin-api.ts): handles every request whose first path segment is `admin` — the
   *  provider-management endpoints caddy exposes as `/api/llm-admin/*`. Optional: absent means
   *  404 like any other unknown provider name (`admin` is reserved either way, config.ts). */
  readonly adminHandler?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    remainderPath: string,
  ) => Promise<void>;
  readonly reporter: {
    record(record: LlmUsageRecord, context?: LlmUsageRecordContext): void;
    /** Legacy 589 (report.ts `LlmUsageReporter.deliver`): records and resolves once the kernel
     *  holds the record, `false` after `timeoutMs`. Absent (tests): a refusal is only `record`ed. */
    deliver?(
      record: LlmUsageRecord,
      context: LlmUsageRecordContext,
      timeoutMs: number,
    ): Promise<boolean>;
  };
  /** Legacy 589: how long a budget refusal waits for its `refused` record to reach the kernel
   *  before answering the 402 anyway. Default {@link REFUSAL_DELIVERY_TIMEOUT_MS}. */
  readonly refusalDeliveryTimeoutMs?: number;
  readonly maxRequestBodyBytes: number;
  /** Ceiling for establishing the upstream connection / receiving response headers. */
  readonly upstreamConnectTimeoutMs: number;
  /** Ceiling for the gap between successive response chunks once streaming has started — kept
   *  generous by default (config.ts), since a thinking model can stall for tens of seconds
   *  mid-stream. */
  readonly upstreamIdleTimeoutMs: number;
  /** Legacy 161: how long a client may leave a backlog of the answer untaken — from the moment
   *  its connection stops accepting more (or the answer has ended unflushed) until it has taken
   *  it — before it is cut off and its call metered as `client_closed`. The upstream read is
   *  never paused meanwhile. Default {@link CLIENT_STALL_TIMEOUT_MS} (config.ts, overridable
   *  with the `CLIENT_STALL_TIMEOUT_MS` variable). */
  readonly clientStallTimeoutMs?: number;
  /** Legacy 161: the most of an answer this process holds for one client that has not taken it
   *  yet; a client further behind is cut off (as above). Default
   *  {@link CLIENT_BUFFER_LIMIT_BYTES}. */
  readonly clientBufferLimitBytes?: number;
  /** Resolves `api_key_env` to the real provider key. Defaults to `process.env[name]` — injected
   *  in tests. */
  readonly resolveApiKey?: (envVarName: string) => string | undefined;
  /** S7-A: the console-written key for a provider id (key-store.ts `KeyStore.get`), consulted
   *  *before* `resolveApiKey`/`api_key_env` for every forwarded request — "console overrides env"
   *  holds even for a file/yaml provider. Absent (no key store configured) or returning
   *  `undefined` falls through to `resolveApiKey` exactly as before S7-A. */
  readonly resolveConsoleKey?: (providerId: string) => string | undefined;
  readonly fetchImpl?: typeof fetch;
  /** Defaults to `console.log`; overridable for tests. Never receives a key, a Handle, or a
   *  request/response body — see the calls below. */
  readonly log?: (line: string) => void;
  /** Leftover 87: this process's metric set; omitted (tests) → a fresh one. */
  readonly metrics?: LlmProxyMetrics;
  /** Leftover 87: the internal-plane `Authorization` value (`Bearer <internal_token>`) that
   *  `GET /internal/metrics` requires; `undefined` (no kernel configured) → that route always 401s. */
  readonly internalAuthorizationHeader?: string;
}

/**
 * S6-B leftover 19: the status for a budget-exhausted workspace. 402 rather than 429 on purpose:
 * both official SDKs pi wraps (`openai`, `@anthropic-ai/sdk`) retry a 429 automatically with
 * backoff before surfacing it, which would turn a hard "no more spend today" into several
 * seconds of silent retries and then the same error; neither retries a 402, so the agent sees
 * the structured `budget_exhausted` body on the first attempt and can relay it (design doc I18:
 * "入口 agent 得知"). The body keeps the `{error: {code, message}}` shape every other refusal
 * here uses, plus the scope / numbers the kernel reported so the message is concrete.
 *
 * The message opens with "out of budget" (legacy 589): pi's own turn retry classifies a failed
 * call by substrings of its error text (pi-ai `isRetryableAssistantError`), and "500", "502",
 * "503", "504", "520" or "524" inside a spent or budget figure would read as a transient server
 * error and retry a call that can only be refused again — each retry one more refused usage row,
 * and a call answered after a mid-retry budget raise would follow a refusal in the same session.
 * "out of budget" is on pi's non-retryable list, which it checks first.
 */
export const BUDGET_EXHAUSTED_STATUS = 402;

/**
 * M1: the status for a model the workspace does not allow (the Handle's `mdl`,
 * `handleAllowsModel`) — the same 403 `model_not_allowed` a model outside the provider's own list
 * gets, told apart by `scope: 'workspace_allowed_models'` in the body. Neither SDK pi wraps
 * retries a 403.
 */
export const MODEL_NOT_ALLOWED_STATUS = 403;

/** M1: the message of that 403. It names no model, so nothing in it reads as a transient error to
 *  pi's retry (see the check in `handleRequest`). */
export const WORKSPACE_MODEL_NOT_ALLOWED_MESSAGE =
  "model not allowed: this workspace does not allow the model; the workspace's administrator sets which models it may use";

/**
 * Legacy 589: the longest a budget refusal waits for its `refused` usage record to reach the
 * kernel before the 402 goes out. The kernel fails a Task whose every model call was refused
 * (`model_refused`) by reading those records when the Worker reports — which it does as soon as
 * it sees the 402 — so the record has to be there first. Past this the 402 is answered anyway, a
 * `refusal delivery timed out` warn line and `nexttime_llm_proxy_refusal_delivery_timeouts_total`
 * say so, and the record is resent in the background; a report that beats it is judged without
 * the refusal (the kernel's earlier behaviour: the run's result is taken as it is).
 */
export const REFUSAL_DELIVERY_TIMEOUT_MS = 5000;

/**
 * Legacy 161: default for {@link ProxyServerOptions.clientBufferLimitBytes} — per request, on top
 * of the kernel's own socket buffers. It bounds the backlog, not the answer: a client that reads
 * keeps up with the model's generation (tens of KiB a second), so its backlog stays near zero
 * however long the answer runs. Only a client that stops reading while the upstream sends fast
 * reaches it; one that stops while the model is still generating meets the stall timeout first.
 */
export const CLIENT_BUFFER_LIMIT_BYTES = 8 * 1024 * 1024;

export function createProxyServer(options: ProxyServerOptions): http.Server {
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveApiKey = options.resolveApiKey ?? ((name: string) => process.env[name]);
  const log = options.log ?? ((line: string) => console.log(line));
  const providersOption = options.providers;
  const lookupProvider: (name: string) => ProviderConfig | undefined =
    typeof providersOption === 'function'
      ? providersOption
      : (name: string) => providersOption[name];
  const isBudgetExhausted = options.isBudgetExhausted ?? (() => undefined);
  const metrics = options.metrics ?? createLlmProxyMetrics();
  const sourceBinding = options.sourceBinding;
  const verifyOptions = { publicKey: options.publicKey, isRevoked: options.isRevoked };

  /** A peer off the `workers` network: the Handle comes from the provider's configured header,
   *  and must not be a container-held one (a copy that left its container). */
  async function authenticateBearer(
    req: http.IncomingMessage,
    provider: ProviderConfig,
  ): Promise<HandleClaims> {
    const claims = await verifyInboundHandle(
      extractHandleToken(req.headers, provider.auth),
      verifyOptions,
    );
    if (handleHolderOf(claims) === 'container') {
      throw new HandleAuthError(
        'presentation_refused',
        'a container-held handle is only accepted from its own container',
      );
    }
    return claims;
  }

  /** A `workers`-network peer: the Handle worker-supervisor bound to its address. The header may
   *  only carry the `source-bound` marker pi's SDK sends for `$CAPABILITY_HANDLE`. */
  async function authenticateBoundSource(
    req: http.IncomingMessage,
    provider: ProviderConfig,
    binding: ProxySourceBinding,
    peerAddress: string,
  ): Promise<HandleClaims> {
    if (req.headers[provider.auth.header] !== undefined) {
      const presented = extractHandleToken(req.headers, provider.auth);
      if (presented !== SOURCE_BOUND_CAPABILITY_HANDLE) {
        throw new HandleAuthError(
          'credential_from_bound_source',
          'a request from an agent container must not carry a handle of its own',
        );
      }
    }
    const bound = await binding.reader.lookup(peerAddress, { waitForRegistration: true });
    if (!bound) {
      throw new HandleAuthError('unbound_source', 'no handle is bound to this address');
    }
    const claims = await verifyInboundHandle(bound.handle, verifyOptions);
    if (handleHolderOf(claims) !== 'container') {
      throw new HandleAuthError(
        'presentation_refused',
        'the handle bound to this address is not container-held',
      );
    }
    return claims;
  }

  async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    correlationId: string,
  ): Promise<void> {
    const startedAt = new Date();
    const url = new URL(req.url ?? '/', 'http://llm-proxy.internal');

    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    // Source binding (source-binding.ts): an agent container reaches the model routes only —
    // `/internal/*` and `/admin/*` (both reserved provider names, config.ts) answer 403 before
    // any credential is looked at.
    const peer = socketPeerAddress(req.socket.remoteAddress);
    const fromWorkersNetwork =
      sourceBinding !== undefined && peer !== undefined && sourceBinding.isFromWorkersNetwork(peer);
    const firstSegment = url.pathname.split('/').find((segment) => segment.length > 0);
    if (fromWorkersNetwork && (firstSegment === 'internal' || firstSegment === 'admin')) {
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: workers-network peer refused outside the model routes',
          correlationId,
          route: firstSegment,
        }),
      );
      sendJson(res, 403, { error: { code: 'forbidden', message: 'forbidden' } });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/internal/metrics') {
      respondMetrics(req, res, {
        authorizationHeader: options.internalAuthorizationHeader,
        render: metrics.render,
      });
      return;
    }

    const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
    const providerName = segments[0];
    const remainderPath = `/${segments.slice(1).join('/')}`;

    // S6-B: `/admin/*` is the provider-management API (admin-api.ts), authenticated by its own
    // 5-minute platform JWT — never by a Handle. `admin` is a reserved provider name (config.ts).
    if (providerName === 'admin' && options.adminHandler) {
      await options.adminHandler(req, res, `${remainderPath}${url.search}`);
      return;
    }

    const provider = providerName ? lookupProvider(providerName) : undefined;
    // Leftover 87: one `requests_total` sample per model-traffic request, labelled only with a
    // configured provider id and (once validated below) an allowlisted model — never raw input.
    const observed = { provider: provider && providerName ? providerName : 'unknown', model: '' };
    res.once('finish', () =>
      metrics.recordRequest(observed.provider, observed.model, res.statusCode),
    );
    if (!providerName || !provider) {
      sendJson(res, 404, { error: { code: 'unknown_provider', message: 'unknown provider' } });
      return;
    }

    let claims: HandleClaims;
    try {
      claims =
        fromWorkersNetwork && sourceBinding && peer !== undefined
          ? await authenticateBoundSource(req, provider, sourceBinding, peer)
          : await authenticateBearer(req, provider);
    } catch (err) {
      if (err instanceof HandleAuthError) {
        log(
          JSON.stringify({
            level: 'warn',
            msg: 'llm-proxy: handle auth failed',
            correlationId,
            provider: providerName,
            reason: err.reason,
          }),
        );
        // Legacy 168: an agent container nothing is bound to is told so — the platform is
        // reconnecting it (agent-host turns this into the chat's reason the Turn has no answer).
        // Every other refusal stays a generic `unauthorized`.
        sendJson(
          res,
          401,
          err.reason === 'unbound_source'
            ? { error: { code: UNBOUND_SOURCE_CODE, message: UNBOUND_SOURCE_MESSAGE } }
            : { error: { code: 'unauthorized', message: 'unauthorized' } },
        );
        return;
      }
      throw err;
    }

    // The model list is synthesized locally and costs nothing: it stays answerable whatever the
    // workspace's budget (the refusal below comes after it).
    if (req.method === 'GET' && remainderPath === '/v1/models') {
      respondModelsList(res, providerName, provider, claims);
      return;
    }

    // Allowlist: exactly one (method, path) is forwardable for this provider's `api` kind.
    // Everything else — multipart uploads, files, fine-tuning, batches, DELETE, any other path —
    // 404/405s here, before the body is even read, let alone forwarded upstream (P1-2).
    const actionPath = ACTION_PATH_BY_API[provider.api];
    if (remainderPath !== actionPath) {
      sendJson(res, 404, { error: { code: 'not_found', message: 'not found' } });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, {
        error: { code: 'method_not_allowed', message: 'method not allowed' },
      });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBufferedBody(req, options.maxRequestBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, {
          error: { code: 'body_too_large', message: 'request body too large' },
        });
        return;
      }
      throw err;
    }

    let outboundBody: Buffer;
    let modelId: string;
    let stripped: ServerToolStripResult;
    try {
      ({ outboundBody, modelId, stripped } = parseAndMaybeMutateBody(rawBody, provider));
    } catch (err) {
      if (err instanceof InvalidRequestBodyError) {
        sendJson(res, 400, { error: { code: 'invalid_request_body', message: err.message } });
        return;
      }
      throw err;
    }

    if (!provider.models.some((model) => model.id === modelId)) {
      sendJson(res, 403, { error: { code: 'model_not_allowed', message: 'model not allowed' } });
      return;
    }
    observed.model = modelId;

    // E4-1b: for the usage record only, a refused call's included (see the module doc comment).
    const purpose = modelCallPurpose(req.headers[MODEL_CALL_PURPOSE_HEADER]);

    /** Legacy 589: records a call refused before anything was forwarded — no tokens, no cost —
     *  and waits for the kernel to hold the record before the refusal is answered: a Worker
     *  reports as soon as it sees the refusal, and the kernel judges the report by these records
     *  (`REFUSAL_DELIVERY_TIMEOUT_MS`). */
    const recordRefusal = async (
      scope: LlmUsageRefusalScope,
      answeredStatus: number,
    ): Promise<void> => {
      const refusal: LlmUsageRecord = {
        workspaceId: claims.ws,
        sessionId: claims.sid,
        jti: claims.jti,
        provider: providerName,
        model: modelId,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        status: 'refused',
        refusalScope: scope,
        ...(purpose !== undefined ? { purpose } : {}),
        requestId: randomUUID(),
      };
      if (!options.reporter.deliver) {
        options.reporter.record(refusal, { correlationId });
        return;
      }
      const delivered = await options.reporter.deliver(
        refusal,
        { correlationId },
        options.refusalDeliveryTimeoutMs ?? REFUSAL_DELIVERY_TIMEOUT_MS,
      );
      if (!delivered) {
        metrics.recordRefusalDeliveryTimeout(providerName);
        log(
          JSON.stringify({
            level: 'warn',
            msg: `llm-proxy: refusal delivery timed out; answering ${answeredStatus}, the record is resent in the background`,
            correlationId,
            provider: providerName,
            workspaceId: claims.ws,
            scope,
          }),
        );
      }
    };

    // M1 (docs/ai-native-architecture-review-2026-12-03.md §5.2): the workspace's allowed models,
    // carried on the Handle (`mdl`, minted by the kernel from AgentPolicy `allowedModels`). A model
    // the provider offers but the workspace does not allow is refused here, before anything is
    // forwarded, and recorded like a budget refusal. Checked before the budget: the model would be
    // refused whatever the budget, and a "resets at midnight" answer would mislead. The message
    // names no model: pi retries a call whose error text holds "500", "timeout" and the like
    // anywhere (pi-ai `isRetryableAssistantError`), and a model id may.
    if (!handleAllowsModel(claims, `${providerName}/${modelId}`)) {
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: refused, model not allowed in the workspace',
          correlationId,
          provider: providerName,
          model: modelId,
          workspaceId: claims.ws,
        }),
      );
      await recordRefusal('workspace_allowed_models', MODEL_NOT_ALLOWED_STATUS);
      sendJson(res, MODEL_NOT_ALLOWED_STATUS, {
        error: {
          code: 'model_not_allowed',
          message: WORKSPACE_MODEL_NOT_ALLOWED_MESSAGE,
          scope: 'workspace_allowed_models',
        },
      });
      return;
    }

    // S6-B leftover 19 (design doc I18 "到 100% 时 llm-proxy 返回预算耗尽错误"): refused after the
    // Handle is verified (an unauthenticated caller learns nothing about a workspace's budget) and
    // before anything is forwarded — no upstream spend at all. Legacy 589: after the model is
    // known and allowlisted, so the refusal is recorded against the model that was asked for, and
    // recorded *before* the 402 goes out (`REFUSAL_DELIVERY_TIMEOUT_MS`).
    const exhausted = isBudgetExhausted(claims.ws);
    if (exhausted) {
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: refused, workspace budget exhausted',
          correlationId,
          provider: providerName,
          workspaceId: claims.ws,
          scope: exhausted.scope,
        }),
      );
      await recordRefusal(exhausted.scope, BUDGET_EXHAUSTED_STATUS);
      sendJson(res, BUDGET_EXHAUSTED_STATUS, {
        error: {
          code: 'budget_exhausted',
          message: `out of budget: workspace budget exhausted (${exhausted.scope}: ${exhausted.spent} of ${exhausted.budget}); resets at ${exhausted.until}`,
          scope: exhausted.scope,
          budget: exhausted.budget,
          spent: exhausted.spent,
          resetsAt: exhausted.until,
        },
      });
      return;
    }

    // S7-A resolution order: a console key for this provider id, then the env var named by
    // `api_key_env` (now optional — a store provider may have none), else no key at all.
    const consoleKey = options.resolveConsoleKey?.(providerName);
    const keyCheck = checkProviderKey(
      consoleKey ?? (provider.api_key_env ? resolveApiKey(provider.api_key_env) : undefined),
    );
    if (keyCheck.kind === 'invalid') {
      // A console key stored before the form checked its characters, or an env / file key the
      // schema never saw. Putting it in a header would throw a TypeError quoting the value — and
      // the unhandled-error log line below would carry it. The value is never logged.
      log(
        JSON.stringify({
          level: 'error',
          msg: 'llm-proxy: the provider key contains a character an HTTP header cannot carry — re-enter it in the console, or fix the key file / env var',
          correlationId,
          provider: providerName,
          source: consoleKey !== undefined ? 'console' : 'env',
          envVar: consoleKey !== undefined ? null : (provider.api_key_env ?? null),
        }),
      );
      sendJson(res, 502, {
        error: { code: 'upstream_key_invalid', message: 'upstream key is not usable' },
      });
      return;
    }
    if (keyCheck.kind === 'missing') {
      log(
        JSON.stringify({
          level: 'error',
          msg: 'llm-proxy: no provider key resolved (no console key, and api_key_env is unset or its env var is empty)',
          correlationId,
          provider: providerName,
          envVar: provider.api_key_env ?? null,
        }),
      );
      sendJson(res, 502, {
        error: { code: 'upstream_not_configured', message: 'upstream not configured' },
      });
      return;
    }

    const { headers: outboundHeaders, droppedBetas } = buildOutboundHeaders(
      req.headers,
      provider,
      keyCheck.key,
    );
    if (outboundBody.length > 0) {
      outboundHeaders.set('content-length', String(outboundBody.length));
    }
    // R-30: the trail for a narrowed request — which provider-side tools, parameters and beta
    // values this agent asked for and the provider never saw (outbound-policy.ts); since M1 also
    // the parameters that would run another model than the one checked (`fallbacks`, `models`).
    if (
      stripped.strippedTools.length > 0 ||
      stripped.strippedParams.length > 0 ||
      droppedBetas.length > 0
    ) {
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: provider-side tools stripped from the request (tool types, parameters or beta values that would reach the network from the provider, outside egress-proxy, or run a model other than the one checked)',
          correlationId,
          provider: providerName,
          model: modelId,
          workspaceId: claims.ws,
          sessionId: claims.sid,
          jti: claims.jti,
          strippedTools: stripped.strippedTools,
          strippedParams: stripped.strippedParams,
          droppedBetas,
        }),
      );
    }

    const upstreamUrl = `${provider.upstream_base_url}${remainderPath}${buildOutboundSearch(provider.api, url.searchParams)}`;

    const controller = new AbortController();
    let timeoutHandle: NodeJS.Timeout | undefined;
    const armTimeout = (ms: number): void => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      timeoutHandle = setTimeout(() => controller.abort(new Error('upstream timeout')), ms);
      timeoutHandle.unref?.();
    };
    armTimeout(options.upstreamConnectTimeoutMs);

    const upstreamStartedMs = Date.now();
    // R-67: this upstream request's usage identity — minted here, never taken from the caller,
    // so the kernel tells concurrent requests under one Handle apart (their `startedAt` can be
    // the same millisecond) and still recognizes a replay of this record.
    const requestId = randomUUID();
    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(upstreamUrl, {
        method: req.method,
        headers: outboundHeaders,
        body: outboundBody.length > 0 ? outboundBody : undefined,
        signal: controller.signal,
        // R-23 (L6-19): 'follow' would resend the real key to whatever host a 3xx names (`x-api-key`
        // is not one of the headers fetch drops cross-origin). A redirect is a failed upstream call;
        // 'manual' hands it back so the failure can say where it pointed (legacy 221).
        redirect: 'manual',
      });
    } catch {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      metrics.observeUpstream(
        providerName,
        modelId,
        'error',
        (Date.now() - upstreamStartedMs) / 1000,
      );
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: upstream request failed',
          correlationId,
          provider: providerName,
          model: modelId,
        }),
      );
      sendJson(res, 502, { error: { code: 'bad_gateway', message: 'upstream request failed' } });
      return;
    }

    if (isRedirectStatus(upstreamRes.status)) {
      // Never forwarded either: the client would follow it itself.
      if (timeoutHandle) clearTimeout(timeoutHandle);
      await upstreamRes.body?.cancel().catch(() => {});
      metrics.observeUpstream(
        providerName,
        modelId,
        'error',
        (Date.now() - upstreamStartedMs) / 1000,
      );
      const message = describeUpstreamRedirect('upstream', upstreamRes, upstreamUrl, keyCheck.key);
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: upstream answered with a redirect, not followed',
          correlationId,
          provider: providerName,
          model: modelId,
          status: upstreamRes.status,
          error: message,
        }),
      );
      sendJson(res, 502, { error: { code: 'bad_gateway', message } });
      return;
    }

    armTimeout(options.upstreamIdleTimeoutMs);

    const contentType = upstreamRes.headers.get('content-type') ?? '';
    const isSse = upstreamRes.ok && contentType.includes('text/event-stream');
    const usageAccumulator = isSse ? createStreamUsageAccumulator(provider.api) : undefined;
    const decoder = new TextDecoder();
    let nonSseText = '';
    let nonSseTooLarge = false;
    let streamError: unknown;

    if (!upstreamRes.ok) {
      // Review of #549 (B5): an error body can quote the request, the real key included — read it
      // whole (bounded) and forward the scrubbed copy, its structure kept (upstream-error-body.ts).
      const read = await readBoundedBody(upstreamRes, UPSTREAM_ERROR_BODY_MAX_BYTES, () =>
        armTimeout(options.upstreamIdleTimeoutMs),
      );
      streamError = read.error;
      const body = read.tooLarge
        ? oversizedUpstreamErrorBody()
        : scrubUpstreamErrorBody(read.text, keyCheck.key);
      // Legacy 1191: the metrics and the usage record say that a call failed, only this says how.
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: upstream answered with an error',
          correlationId,
          provider: providerName,
          model: modelId,
          status: upstreamRes.status,
          ...(read.tooLarge ? {} : upstreamErrorClassification(read.text, keyCheck.key)),
        }),
      );
      // The body is this proxy's own plain re-serialization (fetch already decoded whatever the
      // upstream compressed), so the upstream's content-encoding no longer describes it.
      const headers = upstreamHeadersToNodeHeaders(
        upstreamRes.headers,
        REWRITTEN_BODY_STRIPPED_HEADERS,
      );
      headers['content-length'] = Buffer.byteLength(body);
      if (read.tooLarge) headers['content-type'] = 'application/json';
      res.writeHead(upstreamRes.status, headers);
      res.end(body);
    } else {
      res.writeHead(
        upstreamRes.status,
        upstreamHeadersToNodeHeaders(
          upstreamRes.headers,
          bodyDecodedByFetch(upstreamRes.headers.get('content-encoding'))
            ? DECODED_BODY_STRIPPED_HEADERS
            : undefined,
        ),
      );
    }
    // Legacy 161: a successful answer goes to the client without the upstream read ever waiting
    // for it (client-delivery.ts); a client too far or too long behind is cut off.
    const delivery = upstreamRes.ok
      ? deliverToClient(res, {
          stallTimeoutMs: options.clientStallTimeoutMs ?? CLIENT_STALL_TIMEOUT_MS,
          bufferLimitBytes: options.clientBufferLimitBytes ?? CLIENT_BUFFER_LIMIT_BYTES,
          onCutOff: (cutOff) =>
            log(
              JSON.stringify({
                level: 'warn',
                msg:
                  cutOff.reason === 'stalled'
                    ? 'llm-proxy: client left the answer untaken for the stall timeout; cutting it off, the upstream answer is still read to its end'
                    : 'llm-proxy: client fell further behind than the buffer limit; cutting it off, the upstream answer is still read to its end',
                correlationId,
                provider: providerName,
                model: modelId,
                ...(cutOff.reason === 'stalled'
                  ? { clientStallTimeoutMs: cutOff.stallTimeoutMs }
                  : {
                      clientBufferLimitBytes: cutOff.bufferLimitBytes,
                      bufferedBytes: cutOff.bufferedBytes,
                    }),
              }),
            ),
        })
      : undefined;

    if (upstreamRes.ok && upstreamRes.body) {
      const reader = upstreamRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          delivery?.forward(value);
          armTimeout(options.upstreamIdleTimeoutMs);
          if (isSse) {
            usageAccumulator?.push(decoder.decode(value, { stream: true }));
          } else if (!nonSseTooLarge) {
            nonSseText += decoder.decode(value, { stream: true });
            if (nonSseText.length > MAX_USAGE_SCAN_CHARS) {
              nonSseTooLarge = true;
              nonSseText = '';
            }
          }
        }
      } catch (err) {
        streamError = err;
      }
    }
    // The upstream call ends here, whatever the client is still doing (review of #1391): its
    // duration and the record's `finishedAt` never include the wait for the client below.
    const finishedAt = new Date();
    if (timeoutHandle) clearTimeout(timeoutHandle);
    // Legacy 161: whether the whole answer reached the client decides `completed` against
    // `client_closed`, so the record waits until it has (at most the client stall timeout).
    await delivery?.end();

    let parsedUsage = isSse ? usageAccumulator?.result() : undefined;
    if (nonSseTooLarge) {
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: response too large to read usage from; recorded without tokens',
          provider: providerName,
          model: modelId ?? 'unknown',
          limitChars: MAX_USAGE_SCAN_CHARS,
        }),
      );
    }
    if (!isSse && !streamError && nonSseText.length > 0) {
      try {
        parsedUsage = parseUsageFromJsonBody(provider.api, JSON.parse(nonSseText));
      } catch {
        // Not JSON (or malformed) — no usage to report for this response.
      }
    }

    if (parsedUsage?.invalidFields) {
      // Legacy 829: the figures are named, never echoed — the answer decides what is in them.
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: the upstream answer reported usage figures that are not token counts; they were read as missing',
          correlationId,
          provider: providerName,
          model: modelId,
          fields: parsedUsage.invalidFields,
        }),
      );
    }

    const upstreamOutcome = streamError || !upstreamRes.ok ? 'error' : 'completed';
    // Legacy 161: an upstream failure is `error` whether or not the client stayed; a full answer
    // the client left before receiving whole is `client_closed`, metered in full like `completed`.
    const usageStatus: LlmUsageStatus =
      upstreamOutcome === 'completed' && delivery?.gone() ? 'client_closed' : upstreamOutcome;
    if (usageStatus === 'client_closed') {
      log(
        JSON.stringify({
          level: 'info',
          msg: 'llm-proxy: client went away before the whole answer reached it; the upstream answer was read to its end and is metered in full',
          correlationId,
          provider: providerName,
          model: modelId,
        }),
      );
    }
    metrics.observeUpstream(
      providerName,
      modelId,
      upstreamOutcome,
      (finishedAt.getTime() - upstreamStartedMs) / 1000,
    );
    metrics.recordTokens(
      providerName,
      modelId,
      parsedUsage?.inputTokens ?? 0,
      parsedUsage?.outputTokens ?? 0,
    );
    const modelConfig = modelId ? provider.models.find((m) => m.id === modelId) : undefined;
    const costUsd =
      parsedUsage && modelConfig?.cost ? computeCostUsd(modelConfig.cost, parsedUsage) : undefined;
    const recordableCost = costUsd !== undefined && isRecordableCostUsd(costUsd);
    if (costUsd !== undefined && !recordableCost) {
      log(
        JSON.stringify({
          level: 'warn',
          msg: 'llm-proxy: the cost computed for this call cannot be recorded (negative, not finite, or 10^12 USD or more); its usage is recorded without a cost',
          correlationId,
          provider: providerName,
          model: modelId,
          costUsd: String(costUsd),
        }),
      );
    }
    options.reporter.record(
      {
        workspaceId: claims.ws,
        sessionId: claims.sid,
        jti: claims.jti,
        provider: providerName,
        model: modelId ?? 'unknown',
        inputTokens: parsedUsage?.inputTokens ?? 0,
        outputTokens: parsedUsage?.outputTokens ?? 0,
        ...(parsedUsage?.cacheReadTokens !== undefined
          ? { cacheReadTokens: parsedUsage.cacheReadTokens }
          : {}),
        ...(parsedUsage?.cacheWriteTokens !== undefined
          ? { cacheWriteTokens: parsedUsage.cacheWriteTokens }
          : {}),
        ...(recordableCost ? { costUsd } : {}),
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        status: usageStatus,
        ...(purpose !== undefined ? { purpose } : {}),
        requestId,
      },
      { correlationId },
    );
  }

  const server = http.createServer((req, res) => {
    const correlationId = resolveCorrelationId(req.headers[CORRELATION_ID_HEADER]);
    res.setHeader(CORRELATION_ID_HEADER, correlationId);
    void handleRequest(req, res, correlationId).catch((err: unknown) => {
      log(
        JSON.stringify({
          level: 'error',
          msg: 'llm-proxy: unhandled request error',
          correlationId,
          error: String(err),
        }),
      );
      if (!res.headersSent) {
        sendJson(res, 500, { error: { code: 'internal_error', message: 'internal error' } });
      } else {
        res.end();
      }
    });
  });

  return server;
}
