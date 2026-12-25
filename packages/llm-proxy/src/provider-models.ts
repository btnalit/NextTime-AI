import {
  LlmModelContextWindowWireSchema,
  LlmModelOutputLimitWireSchema,
  type LlmProviderDiscoveredModelWire,
  LlmProviderModelIdInputWireSchema,
  type ModelLimits,
  isRedirectStatus,
} from '@nexttime/shared';
import type { ProviderApiKind } from './config.js';
import { readUpstreamJson } from './http-util.js';
import { checkProviderKey } from './provider-keys.js';
import {
  UNUSABLE_KEY_MESSAGE,
  describeFailure,
  describeUpstreamRedirect,
  scrubUpstreamText,
} from './provider-test.js';

/**
 * provider-models: `POST /admin/model-discovery` (admin-api.ts) — "从供应商获取模型". One
 * `GET <upstream>/v1/models` with the provider's auth header, so the console can offer the
 * provider's real model ids instead of making the administrator type them and find out at test
 * time that one was wrong. The listing shape is the same for the three api kinds this proxy speaks:
 * OpenAI's `{data: [{id}]}` (also what OpenAI-compatible relays answer) and Anthropic's
 * `{data: [{id, display_name}]}` (`anthropic-version` required; `limit` raised to its maximum so
 * one page covers every current model).
 *
 * Some lists also say how long a conversation and an answer may be (legacy 1193, `reportedLimits`).
 * There is no common name for either, so the known ones are read; most providers say neither.
 *
 * Same posture as provider-test.ts: a fixed request (no caller-supplied path, query or body), a
 * redirect is a failure rather than a second destination for the key (R-23), the key never
 * appears in a result or error (`scrubUpstreamText`), and the caller (admin-api.ts) decides which
 * credential may go to which upstream and audit-logs the call.
 */

export interface ListUpstreamModelsOptions {
  readonly api: ProviderApiKind;
  readonly upstreamBaseUrl: string;
  readonly authHeader: 'authorization' | 'x-api-key';
  readonly realKey: string;
  readonly timeoutMs: number;
  readonly fetchImpl?: typeof fetch;
}

export type ListUpstreamModelsResult =
  | {
      readonly ok: true;
      readonly models: readonly LlmProviderDiscoveredModelWire[];
      readonly truncated: boolean;
      /** The limits of every model in the list that has any, the ones cut from `models` included. */
      readonly limits: ReadonlyMap<string, ModelLimits>;
    }
  | {
      readonly ok: false;
      /** `upstream_status`: the upstream answered non-2xx; `unreachable`: no answer (DNS, TLS,
       *  timeout) or a redirect, which is never followed (`status` is then the 3xx, legacy 221);
       *  `invalid_response`: 2xx without a model list. */
      readonly reason: 'upstream_status' | 'unreachable' | 'invalid_response';
      readonly status: number | null;
      /** Sanitized, key-scrubbed, bounded. */
      readonly message: string;
    };

/** The most ids returned to the console — far above any real provider's list, low enough that a
 *  misbehaving upstream cannot bloat the response. */
export const MAX_DISCOVERED_MODELS = 500;

/** The most of a model list the proxy reads (STATUS leftover 138). Large aggregators list a few
 *  hundred models with descriptions and pricing — around a megabyte or two; the cap leaves room
 *  for that and stops an upstream that streams without end. */
export const MAX_MODEL_LIST_BYTES = 8 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The smallest of `values` that could be such a limit; the rest is as good as not said. */
function readLimit(
  schema: typeof LlmModelContextWindowWireSchema,
  values: readonly unknown[],
): number | undefined {
  const usable = values.flatMap((value) => {
    if (typeof value !== 'number') return [];
    const parsed = schema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
  return usable.length > 0 ? Math.min(...usable) : undefined;
}

/** What one entry of a model list says of the model's limits. The names are the ones in use by the
 *  providers and relays that publish them; `max_tokens` is the whole window for some of them, so a
 *  value that is not below the window is not taken for an output limit. */
function reportedLimits(item: Record<string, unknown>): ModelLimits {
  const top = isRecord(item.top_provider) ? item.top_provider : {};
  const contextWindowTokens = readLimit(LlmModelContextWindowWireSchema, [
    item.context_window,
    item.context_length,
    item.max_context_length,
    item.max_model_len,
    item.max_input_tokens,
    top.context_length,
  ]);
  const outputLimitTokens = readLimit(LlmModelOutputLimitWireSchema, [
    item.max_output_tokens,
    item.max_completion_tokens,
    item.max_tokens,
    top.max_completion_tokens,
  ]);
  return {
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(outputLimitTokens !== undefined &&
    outputLimitTokens < (contextWindowTokens ?? Number.POSITIVE_INFINITY)
      ? { outputLimitTokens }
      : {}),
  };
}

export async function listUpstreamModels(
  options: ListUpstreamModelsOptions,
): Promise<ListUpstreamModelsResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.upstreamBaseUrl.replace(/\/+$/, '');
  const url =
    options.api === 'anthropic-messages' ? `${base}/v1/models?limit=1000` : `${base}/v1/models`;
  const headers = new Headers({ accept: 'application/json' });
  if (options.api === 'anthropic-messages') headers.set('anthropic-version', '2023-06-01');
  const keyCheck = checkProviderKey(options.realKey);
  if (keyCheck.kind !== 'ok') {
    return {
      ok: false,
      reason: 'unreachable',
      status: null,
      message: keyCheck.kind === 'invalid' ? UNUSABLE_KEY_MESSAGE : 'no key to list models with',
    };
  }
  headers.set(
    options.authHeader,
    options.authHeader === 'authorization' ? `Bearer ${keyCheck.key}` : keyCheck.key,
  );

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error('upstream timeout')),
    options.timeoutMs,
  );
  timeout.unref?.();
  let status: number;
  let body: unknown;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
      redirect: 'manual',
    });
    status = res.status;
    if (isRedirectStatus(status)) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        reason: 'unreachable',
        status,
        message: describeUpstreamRedirect(`GET ${new URL(url).pathname}`, res, url, keyCheck.key),
      };
    }
    const read = await readUpstreamJson(res, MAX_MODEL_LIST_BYTES);
    if (read.tooLarge) {
      return {
        ok: false,
        reason: res.ok ? 'invalid_response' : 'upstream_status',
        status,
        message: `the upstream answered with more than ${MAX_MODEL_LIST_BYTES / (1024 * 1024)} MiB, which was not read`,
      };
    }
    body = read.body;
    if (!res.ok) {
      return {
        ok: false,
        reason: 'upstream_status',
        status,
        message: describeFailure(status, body, keyCheck.key),
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: 'unreachable',
      status: null,
      message: scrubUpstreamText(String(err), keyCheck.key),
    };
  } finally {
    clearTimeout(timeout);
  }

  const data = isRecord(body) ? body.data : undefined;
  if (!Array.isArray(data)) {
    return {
      ok: false,
      reason: 'invalid_response',
      status,
      message: 'the upstream answered without a model list (no `data` array)',
    };
  }
  const seen = new Set<string>();
  const models: LlmProviderDiscoveredModelWire[] = [];
  const limits = new Map<string, ModelLimits>();
  for (const item of data) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    // Only an id a write would take — offering one the save then refuses helps nobody.
    if (!LlmProviderModelIdInputWireSchema.safeParse(id).success || seen.has(id)) continue;
    seen.add(id);
    const name =
      typeof item.display_name === 'string' && item.display_name.trim().length > 0
        ? item.display_name.trim().slice(0, 120)
        : null;
    const limit = reportedLimits(item);
    if (Object.keys(limit).length > 0) limits.set(id, limit);
    models.push({
      id,
      displayName: name,
      contextWindowTokens: limit.contextWindowTokens ?? null,
      outputLimitTokens: limit.outputLimitTokens ?? null,
    });
  }
  // Upstream order is kept: Anthropic lists newest first, which is the order an administrator
  // wants to pick from; the console filters, it does not need a sorted list.
  return {
    ok: true,
    models: models.slice(0, MAX_DISCOVERED_MODELS),
    truncated: models.length > MAX_DISCOVERED_MODELS,
    limits,
  };
}
