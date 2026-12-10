import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type Api,
  type AssistantMessage,
  type Model,
  type StreamFunction,
  normalizeContext,
} from '@earendil-works/pi-ai';
import { stream as anthropicMessages } from '@earendil-works/pi-ai/api/anthropic-messages';
import { stream as openaiCompletions } from '@earendil-works/pi-ai/api/openai-completions';
import { stream as openaiResponses } from '@earendil-works/pi-ai/api/openai-responses';
import {
  type TurnModelRefusal,
  UNBOUND_SOURCE_CODE,
  UNBOUND_SOURCE_MESSAGE,
} from '@nexttime/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { modelRefusalOf } from './bridge.js';

/**
 * Legacy 900 / 1066: `modelRefusalOf` reads why a model call did not answer from pi's error text,
 * and that text is the provider SDK's, composed by pi-ai — nothing in this package's own fixtures
 * (bridge.test.ts) can notice when a pi upgrade changes it. This probe runs the pinned pi-ai
 * (`devDependencies`, kept equal to `pi.version` by scripts/check-pi-version-consistency.sh) for
 * each provider API llm-proxy serves against a local server that answers the way llm-proxy does
 * (its error bodies, its statuses, and a provider's 429 / 5xx passed through), and feeds the
 * assistant message pi-ai ends with to `modelRefusalOf` as the RPC `message_end` line carries it.
 *
 * It drives pi-ai's API streams directly, not a pi session: the error text is pi-ai's, and pi's
 * agent loop puts that message on `message_end` unchanged. pi's own retry of a 429 / 5xx (pi-
 * coding-agent `isRetryableAssistantError`) happens before the last `message_end`, which is the one
 * `host.ts` keeps. A failure here after a pi upgrade means its error text changed shape: fix
 * `httpStatusOf` in bridge.ts, not this test (docs/runbooks/pi-upgrade.md §5).
 */

interface Reply {
  readonly status: number;
  readonly body?: unknown;
}

/** `null`: drop the connection with no answer at all. */
let reply: Reply | null = null;

const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if (reply === null) {
      req.socket.destroy();
      return;
    }
    if (reply.body === undefined) {
      res.writeHead(reply.status);
      res.end();
      return;
    }
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
});

let baseUrl = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** llm-proxy's own refusal body (proxy.ts `sendJson`). */
const proxyError = (code: string, message: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message, ...extra },
});

const CASES: readonly { name: string; reply: Reply | null; expected: TurnModelRefusal }[] = [
  {
    name: 'llm-proxy 401 unbound_source',
    reply: { status: 401, body: proxyError(UNBOUND_SOURCE_CODE, UNBOUND_SOURCE_MESSAGE) },
    expected: 'unbound_source',
  },
  {
    name: 'llm-proxy 401 unauthorized',
    reply: { status: 401, body: proxyError('unauthorized', 'unauthorized') },
    expected: 'refused',
  },
  {
    name: 'llm-proxy 403 model_not_allowed',
    reply: { status: 403, body: proxyError('model_not_allowed', 'model not allowed') },
    expected: 'refused',
  },
  {
    name: 'llm-proxy 402 budget_exhausted',
    reply: {
      status: 402,
      body: proxyError('budget_exhausted', 'out of budget: the daily token budget is spent', {
        scope: 'workspace_daily_tokens',
      }),
    },
    expected: 'refused',
  },
  {
    name: 'llm-proxy 413 body_too_large',
    reply: { status: 413, body: proxyError('body_too_large', 'request body too large') },
    expected: 'refused',
  },
  {
    name: "a provider's 429, passed through",
    reply: {
      status: 429,
      body: { type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } },
    },
    expected: 'rate_limited',
  },
  { name: 'a 429 with no body', reply: { status: 429 }, expected: 'rate_limited' },
  {
    name: 'llm-proxy 500 internal_error',
    reply: { status: 500, body: proxyError('internal_error', 'internal error') },
    expected: 'upstream_error',
  },
  {
    name: 'llm-proxy 502 bad_gateway',
    reply: { status: 502, body: proxyError('bad_gateway', 'upstream request failed') },
    expected: 'upstream_error',
  },
  { name: 'a 503 with no body', reply: { status: 503 }, expected: 'upstream_error' },
  { name: 'a connection dropped with no answer', reply: null, expected: 'upstream_error' },
];

/** The three provider APIs llm-proxy serves (llm-proxy config.ts `ProviderApiKind`), with the
 *  base URL shape gen-models-json.ts gives each. */
const APIS: readonly { api: Api; stream: StreamFunction; path: string }[] = [
  { api: 'anthropic-messages', stream: anthropicMessages as StreamFunction, path: '' },
  { api: 'openai-completions', stream: openaiCompletions as StreamFunction, path: '/v1' },
  { api: 'openai-responses', stream: openaiResponses as StreamFunction, path: '/v1' },
];

async function lastAssistantMessage(
  api: Api,
  stream: StreamFunction,
  path: string,
): Promise<AssistantMessage> {
  const model: Model<Api> = {
    id: 'probe-model',
    name: 'Probe model',
    api,
    provider: 'probe-provider',
    baseUrl: `${baseUrl}${path}`,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 256,
  };
  const context = normalizeContext({
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  });
  // Synthetic: the local server never reads it.
  return stream(model, context, { apiKey: 'synthetic-test-key' }).result();
}

describe.each(APIS)('modelRefusalOf on the pinned pi-ai: $api', ({ api, stream, path }) => {
  it.each(CASES)('$name → $expected', async ({ reply: answer, expected }) => {
    reply = answer;
    const message = await lastAssistantMessage(api, stream, path);
    expect(message.stopReason).toBe('error');
    // As the RPC line carries it: JSON, then parsed.
    const line = JSON.parse(JSON.stringify({ type: 'message_end', message }));
    expect(modelRefusalOf(line), message.errorMessage).toBe(expected);
  });
});
