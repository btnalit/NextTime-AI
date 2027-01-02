import { randomUUID } from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import {
  HANDLE_SIGNING_ALG,
  LLM_USAGE_TOKENS_MAX,
  MODEL_CALL_PURPOSE_HEADER,
} from '@nexttime/shared';
import { SignJWT, generateKeyPair } from 'jose';
import type { CryptoKey } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConfig } from './config.js';
import { createLlmProxyMetrics } from './metrics.js';
import {
  type ProxyServerOptions,
  WORKSPACE_MODEL_NOT_ALLOWED_MESSAGE,
  bodyDecodedByFetch,
  createProxyServer,
  fetchDecodedCodings,
  fetchDecodesZstd,
} from './proxy.js';
import { LlmUsageReporter } from './report.js';
import type { LlmUsageRecord } from './report.js';

/**
 * proxy.test: integration tests against real loopback HTTP servers — fake OpenAI/Anthropic
 * upstreams and a fake kernel — no real network, matching this codebase's established pattern
 * (packages/egress-proxy/src/proxy.test.ts). Covers S1.7's acceptance list directly: no Handle
 * 401; expired/revoked 401; model outside whitelist 403; streaming byte-for-byte identity;
 * usage reported for both families; kernel-down-then-up replay.
 */

// -------------------------------------------------------------------------------------------
// Test infrastructure
// -------------------------------------------------------------------------------------------

function addressPort(server: http.Server): number {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected a bound TCP address');
  }
  return address.port;
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return addressPort(server);
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

/** Polls `predicate` instead of assuming a fixed delay is enough (STATUS.md 遗留 40) — used by the
 *  "kernel down then up" test below to wait for `LlmUsageReporter.record()` to have queued its
 *  entry, rather than a hard-coded sleep that can race under CI runner contention. */
async function waitUntil(predicate: () => boolean, timeoutMs = 2000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

const OPENAI_SSE_BODY = [
  'data: {"id":"c1","choices":[{"delta":{"content":"Hello"}}]}\n\n',
  'data: {"id":"c1","choices":[{"delta":{"content":" world"}}]}\n\n',
  'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\n',
  'data: [DONE]\n\n',
].join('');

const ANTHROPIC_SSE_BODY = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":7,"output_tokens":0}}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join('');

/** A fake upstream that returns a fixed SSE body, and 500s if the auth header doesn't carry the
 *  expected *real* key (proves the proxy swapped the Handle for the real key, never forwarding
 *  the Handle itself upstream). */
function startFakeUpstream(options: {
  sseBody: string;
  expectedHeader: string;
  expectedValue: string;
}): http.Server {
  return http.createServer((req, res) => {
    const seen = req.headers[options.expectedHeader];
    if (seen !== options.expectedValue) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('unexpected auth header reaching upstream');
      return;
    }
    // Also assert the Handle never leaks through the *other* possible header.
    if (req.headers.authorization && options.expectedHeader !== 'authorization') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('authorization header should have been stripped');
      return;
    }
    if (req.headers['x-api-key'] && options.expectedHeader !== 'x-api-key') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('x-api-key header should have been stripped');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(options.sseBody);
  });
}

async function ephemeralKeyPair(): Promise<{ privateKey: CryptoKey; publicKey: CryptoKey }> {
  const { privateKey, publicKey } = await generateKeyPair(HANDLE_SIGNING_ALG, {
    crv: 'Ed25519',
    extractable: true,
  });
  return { privateKey, publicKey };
}

async function signHandle(
  privateKey: CryptoKey,
  overrides: Partial<Record<string, unknown>> = {},
): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const claims = {
    ws: randomUUID(),
    sid: randomUUID(),
    obo: randomUUID(),
    scope: { capabilities: [], resources: {} },
    jti: randomUUID(),
    iat: nowSeconds,
    exp: nowSeconds + 300,
    ...overrides,
  };
  return new SignJWT(claims).setProtectedHeader({ alg: HANDLE_SIGNING_ALG }).sign(privateKey);
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

const openAiProvider = (upstreamPort: number): ProviderConfig => ({
  api: 'openai-completions',
  upstream_base_url: `http://127.0.0.1:${upstreamPort}`,
  api_key_env: 'FAKE_OPENAI_API_KEY',
  auth: { header: 'authorization', scheme: 'Bearer' },
  models: [{ id: 'gpt-example' }],
});

const anthropicProvider = (upstreamPort: number): ProviderConfig => ({
  api: 'anthropic-messages',
  upstream_base_url: `http://127.0.0.1:${upstreamPort}`,
  api_key_env: 'FAKE_ANTHROPIC_API_KEY',
  auth: { header: 'x-api-key' },
  models: [{ id: 'claude-example' }],
});

const REAL_OPENAI_KEY = 'sk-real-openai-key';
const REAL_ANTHROPIC_KEY = 'sk-real-anthropic-key';

function resolveApiKey(name: string): string | undefined {
  return { FAKE_OPENAI_API_KEY: REAL_OPENAI_KEY, FAKE_ANTHROPIC_API_KEY: REAL_ANTHROPIC_KEY }[name];
}

// -------------------------------------------------------------------------------------------
// Suite
// -------------------------------------------------------------------------------------------

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()?.();
  }
  vi.restoreAllMocks();
});

describe('createProxyServer — auth', () => {
  it('401s with no Handle header at all', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${REAL_OPENAI_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(res.status).toBe(401);
  });

  it('401s for an expired Handle', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${REAL_OPENAI_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const nowSeconds = Math.floor(Date.now() / 1000);
    const expired = await signHandle(privateKey, { iat: nowSeconds - 120, exp: nowSeconds - 60 });

    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${expired}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(res.status).toBe(401);
  });

  it('401s for a revoked Handle', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${REAL_OPENAI_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const revokedJti = randomUUID();
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: (jti) => jti === revokedJti,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey, { jti: revokedJti });

    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(res.status).toBe(401);
  });

  it('403s for a model outside the provider whitelist', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${REAL_OPENAI_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'not-a-whitelisted-model', stream: true }),
    });
    expect(res.status).toBe(403);
  });
});

describe('createProxyServer — streaming byte-for-byte forwarding', () => {
  it('the SSE body reaching the client is byte-identical to a direct connection to the fake upstream', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${REAL_OPENAI_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const records: LlmUsageRecord[] = [];
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: (r) => records.push(r) },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    const requestBody = JSON.stringify({ model: 'gpt-example', stream: true });

    const direct = await rawRequest({
      port: upstreamPort,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { authorization: `Bearer ${REAL_OPENAI_KEY}`, 'content-type': 'application/json' },
      body: requestBody,
    });

    const viaProxy = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: requestBody,
    });

    expect(viaProxy.status).toBe(200);
    expect(Buffer.compare(viaProxy.body, direct.body)).toBe(0);
    expect(viaProxy.body.toString('utf8')).toBe(OPENAI_SSE_BODY);
  });

  it('parses and reports OpenAI streaming usage (prompt_tokens/completion_tokens) with claims fields', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${REAL_OPENAI_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const records: LlmUsageRecord[] = [];
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: (r) => records.push(r) },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const jti = randomUUID();
    const workspaceId = randomUUID();
    const sessionId = randomUUID();
    const token = await signHandle(privateKey, { jti, ws: workspaceId, sid: sessionId });

    await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      workspaceId,
      sessionId,
      jti,
      provider: 'openai',
      model: 'gpt-example',
      inputTokens: 10,
      outputTokens: 3,
      status: 'completed',
    });

    // R-67: every upstream request gets its own usage identity, even under the same Handle —
    // the kernel dedupes on it, so two concurrent requests are never merged into one record.
    await Promise.all(
      [0, 1].map(() =>
        rawRequest({
          port: proxyPort,
          method: 'POST',
          path: '/openai/v1/chat/completions',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-example', stream: true }),
        }),
      ),
    );
    expect(records).toHaveLength(3);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const record of records) expect(record.requestId).toMatch(uuid);
    expect(new Set(records.map((record) => record.requestId)).size).toBe(3);
  });

  it('parses and reports Anthropic streaming usage (message_start + message_delta)', async () => {
    const upstream = startFakeUpstream({
      sseBody: ANTHROPIC_SSE_BODY,
      expectedHeader: 'x-api-key',
      expectedValue: REAL_ANTHROPIC_KEY,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const records: LlmUsageRecord[] = [];
    const proxy = createProxyServer({
      providers: { anthropic: anthropicProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: (r) => records.push(r) },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/anthropic/v1/messages',
      headers: { 'x-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-example', stream: true }),
    });

    expect(res.status).toBe(200);
    expect(res.body.toString('utf8')).toBe(ANTHROPIC_SSE_BODY);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: 'anthropic',
      model: 'claude-example',
      inputTokens: 7,
      outputTokens: 4, // overwritten by message_delta
    });
  });
});

/**
 * R-10: an `openai-responses` provider's usage reaches the usage record (and so the kernel's
 * I18 budget and cost accounting) as real tokens and a cost — streaming via the terminal
 * `response.completed` event, non-streaming via the Response object's own `usage` — and the
 * request goes upstream without an injected `stream_options.include_usage`.
 */
describe('createProxyServer — openai-responses usage (R-10)', () => {
  const RESPONSES_USAGE = {
    input_tokens: 1200,
    input_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
    output_tokens: 300,
    output_tokens_details: { reasoning_tokens: 100 },
    total_tokens: 1500,
  };
  const RESPONSES_SSE_BODY = [
    `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: 'resp_1', status: 'in_progress', usage: null } })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 1, delta: 'Hello' })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 2, response: { id: 'resp_1', status: 'completed', output: [], usage: RESPONSES_USAGE } })}\n\n`,
  ].join('');
  const RESPONSES_JSON_BODY = JSON.stringify({
    id: 'resp_2',
    object: 'response',
    status: 'completed',
    output: [],
    usage: RESPONSES_USAGE,
  });

  async function setup(): Promise<{
    proxyPort: number;
    token: string;
    records: LlmUsageRecord[];
    upstreamBodies: Array<Record<string, unknown>>;
  }> {
    const upstreamBodies: Array<Record<string, unknown>> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        upstreamBodies.push(body);
        if (
          req.url !== '/v1/responses' ||
          req.headers.authorization !== `Bearer ${REAL_OPENAI_KEY}`
        ) {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('unexpected path or auth header reaching upstream');
          return;
        }
        if (body.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(RESPONSES_SSE_BODY);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(RESPONSES_JSON_BODY);
        }
      });
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const records: LlmUsageRecord[] = [];
    const proxy = createProxyServer({
      providers: {
        openai: {
          api: 'openai-responses',
          upstream_base_url: `http://127.0.0.1:${upstreamPort}`,
          api_key_env: 'FAKE_OPENAI_API_KEY',
          auth: { header: 'authorization', scheme: 'Bearer' },
          // USD per million tokens.
          models: [
            { id: 'gpt-example', cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 } },
          ],
        },
      },
      publicKey,
      isRevoked: () => false,
      reporter: { record: (r) => records.push(r) },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    return { proxyPort, token: await signHandle(privateKey), records, upstreamBodies };
  }

  // input 1000 net × $2 + output 300 × $8 + cacheRead 200 × $0.5, per million tokens.
  const EXPECTED_COST_USD = (1000 * 2 + 300 * 8 + 200 * 0.5) / 1_000_000;

  it('streaming: reports response.completed usage and a cost; no include_usage injected', async () => {
    const { proxyPort, token, records, upstreamBodies } = await setup();
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/responses',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', input: 'hi', stream: true }),
    });

    expect(res.status).toBe(200);
    expect(res.body.toString('utf8')).toBe(RESPONSES_SSE_BODY);
    expect(upstreamBodies).toEqual([{ model: 'gpt-example', input: 'hi', stream: true }]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: 'openai',
      model: 'gpt-example',
      inputTokens: 1000,
      outputTokens: 300,
      cacheReadTokens: 200,
      status: 'completed',
    });
    expect(records[0]?.costUsd).toBeCloseTo(EXPECTED_COST_USD, 12);
  });

  it('non-streaming: reports the Response object’s usage and a cost', async () => {
    const { proxyPort, token, records, upstreamBodies } = await setup();
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/responses',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', input: 'hi' }),
    });

    expect(res.status).toBe(200);
    expect(upstreamBodies).toEqual([{ model: 'gpt-example', input: 'hi' }]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      inputTokens: 1000,
      outputTokens: 300,
      cacheReadTokens: 200,
    });
    expect(records[0]?.costUsd).toBeCloseTo(EXPECTED_COST_USD, 12);
  });
});

describe('createProxyServer — per-api (method, path) allowlist', () => {
  async function makeProxy(upstreamPort: number): Promise<{ port: number; privateKey: CryptoKey }> {
    // No upstream is ever listened on `upstreamPort` in this suite — every case here must be
    // rejected before the proxy would dial out, so an accidental forward fails loudly (connection
    // refused) rather than silently succeeding.
    const { privateKey, publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 500,
      upstreamIdleTimeoutMs: 500,
      resolveApiKey,
      log: () => {},
    });
    const port = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    return { port, privateKey };
  }

  it('404s a path outside the provider api kind’s single forwardable action (e.g. /v1/files) without contacting upstream', async () => {
    // Deliberately no upstream listening on this port — a 404 must be returned without the proxy
    // ever attempting to dial out.
    const { port, privateKey } = await makeProxy(1);
    const token = await signHandle(privateKey);

    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/openai/v1/files',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example' }),
    });
    expect(res.status).toBe(404);
  });

  it('405s a non-POST method on the allowed action path (e.g. DELETE) without contacting upstream', async () => {
    const { port, privateKey } = await makeProxy(1);
    const token = await signHandle(privateKey);

    const res = await rawRequest({
      port,
      method: 'DELETE',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(405);
  });

  it('400s a non-JSON body on the allowed action path', async () => {
    const { port, privateKey } = await makeProxy(1);
    const token = await signHandle(privateKey);

    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
  });

  it('400s a JSON body missing "model" on the allowed action path', async () => {
    const { port, privateKey } = await makeProxy(1);
    const token = await signHandle(privateKey);

    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects a multipart-style path (e.g. /v1/audio/transcriptions) with 404 even with a valid Handle', async () => {
    const { port, privateKey } = await makeProxy(1);
    const token = await signHandle(privateKey);

    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/openai/v1/audio/transcriptions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/form-data' },
      body: 'irrelevant',
    });
    expect(res.status).toBe(404);
  });
});

describe('createProxyServer — GET /<provider>/v1/models', () => {
  it('synthesizes the model list from the whitelist without calling upstream', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${REAL_OPENAI_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    // Sabotage the upstream so any accidental forward would fail loudly (no cleanup.push — it's
    // deliberately closed already and closing it again in afterEach would itself throw).
    await closeServer(upstream);

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 500,
      upstreamIdleTimeoutMs: 500,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    const res = await rawRequest({
      port: proxyPort,
      method: 'GET',
      path: '/openai/v1/models',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body.toString('utf8')) as { data: Array<{ id: string }> };
    expect(body.data.map((m) => m.id)).toEqual(['gpt-example']);
  });
});

describe('createProxyServer — GET /healthz', () => {
  it('200s without requiring a Handle', async () => {
    const { publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: {},
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const res = await rawRequest({ port: proxyPort, method: 'GET', path: '/healthz' });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({ status: 'ok' });
  });
});

describe('createProxyServer + LlmUsageReporter — kernel down then up', () => {
  // Own testTimeout (STATUS.md 遗留 40): flaky under runner contention at vitest's 5s default.
  it('keeps forwarding while the kernel is unreachable, then delivers the queued usage once it is back', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${REAL_OPENAI_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    // One fake kernel, listening at a fixed address the whole time — "down" is simulated by
    // resetting the connection (never a URL change), matching how a real kernel container
    // restart looks to a client holding the same KERNEL_URL throughout.
    const receivedBatches: LlmUsageRecord[][] = [];
    let kernelUp = false;
    const kernel = http.createServer((req, res) => {
      if (!kernelUp) {
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBatches.push(
          JSON.parse(Buffer.concat(chunks).toString('utf8')) as LlmUsageRecord[],
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { inserted: 1 } }));
      });
    });
    const kernelPort = await listen(kernel);
    cleanup.push(() => closeServer(kernel));

    const reporter = new LlmUsageReporter({
      kernelUrl: `http://127.0.0.1:${kernelPort}`,
      flushIntervalMs: 30,
      maxFlushIntervalMs: 200,
      log: () => {},
    });
    cleanup.push(() => reporter.close());

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter,
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    // Kernel is "down" (kernelUp = false) — the proxy must still forward successfully.
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.body.toString('utf8')).toBe(OPENAI_SSE_BODY);

    // Poll for the record to land in the reporter's queue (STATUS.md 遗留 40: a fixed sleep here
    // raced record()/the first failed-flush cycle under CI runner contention) instead of assuming
    // a fixed delay is enough — `record()` only enqueues and schedules a flush, it does not itself
    // resolve `rawRequest()`.
    await waitUntil(() => reporter.pending > 0);
    expect(receivedBatches).toHaveLength(0);

    // "Kernel comes back" at the same URL — force one more flush attempt (rather than waiting on
    // the backoff timer) and it should now succeed.
    kernelUp = true;
    await reporter.flush();

    expect(receivedBatches).toHaveLength(1);
    expect(receivedBatches[0]?.[0]).toMatchObject({ provider: 'openai', model: 'gpt-example' });
  }, 15000);
});

describe('createProxyServer — S6-B budget-exhausted refusal (leftover 19) and live providers', () => {
  it('402s a completion for an exhausted workspace before contacting upstream; the model list still answers', async () => {
    let upstreamHits = 0;
    const upstream = http.createServer((_req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(OPENAI_SSE_BODY);
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const exhaustedWorkspace = randomUUID();
    const logLines: string[] = [];
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      isBudgetExhausted: (workspaceId) =>
        workspaceId === exhaustedWorkspace
          ? {
              workspaceId,
              scope: 'workspace_daily_cost',
              budget: 5,
              spent: 5.25,
              until: '2099-01-01T00:00:00.000Z',
            }
          : undefined,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: (line) => logLines.push(line),
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const blocked = await signHandle(privateKey, { ws: exhaustedWorkspace });
    const refused = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${blocked}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(refused.status).toBe(402);
    const body = JSON.parse(refused.body.toString('utf8'));
    expect(body.error.code).toBe('budget_exhausted');
    expect(body.error.scope).toBe('workspace_daily_cost');
    expect(body.error.resetsAt).toBe('2099-01-01T00:00:00.000Z');
    // Legacy 589: pi's turn retry checks its non-retryable list ("out of budget") before the
    // transient one, whose "500" / "502" … a spent figure could contain.
    expect(body.error.message).toMatch(/^out of budget: /);
    expect(upstreamHits).toBe(0);
    expect(logLines.some((line) => line.includes('workspace budget exhausted'))).toBe(true);

    // The synthesized model list is free and stays answerable for the blocked workspace.
    const models = await rawRequest({
      port: proxyPort,
      method: 'GET',
      path: '/openai/v1/models',
      headers: { authorization: `Bearer ${blocked}` },
    });
    expect(models.status).toBe(200);

    // Another workspace is unaffected.
    const other = await signHandle(privateKey);
    const allowed = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${other}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(allowed.status).toBe(200);
    expect(upstreamHits).toBe(1);
  });

  // Legacy 589: the refusal is metered, and reaches the kernel before the Worker sees the 402.
  describe('refused calls are recorded before the 402 (legacy 589)', () => {
    const exhaustedFor = (blocked: string) => (workspaceId: string) =>
      workspaceId === blocked
        ? {
            workspaceId,
            scope: 'workspace_daily_tokens' as const,
            budget: 3_000_000,
            spent: 3_000_100,
            until: '2099-01-01T00:00:00.000Z',
          }
        : undefined;

    it("delivers a refused record for the Handle's session and the model asked for, and answers only after it is delivered", async () => {
      let upstreamHits = 0;
      const upstream = http.createServer((_req, res) => {
        upstreamHits += 1;
        res.end();
      });
      const upstreamPort = await listen(upstream);
      cleanup.push(() => closeServer(upstream));
      const { privateKey, publicKey } = await ephemeralKeyPair();
      const blockedWorkspace = randomUUID();
      const delivered: Array<{
        record: LlmUsageRecord;
        correlationId?: string;
        timeoutMs: number;
      }> = [];
      let finishDelivery: ((value: boolean) => void) | undefined;
      const recorded: LlmUsageRecord[] = [];
      const proxy = createProxyServer({
        providers: { openai: openAiProvider(upstreamPort) },
        publicKey,
        isRevoked: () => false,
        isBudgetExhausted: exhaustedFor(blockedWorkspace),
        reporter: {
          record: (record) => recorded.push(record),
          deliver: (record, context, timeoutMs) => {
            delivered.push({ record, correlationId: context.correlationId, timeoutMs });
            return new Promise<boolean>((resolve) => {
              finishDelivery = resolve;
            });
          },
        },
        maxRequestBodyBytes: 1_000_000,
        upstreamConnectTimeoutMs: 2000,
        upstreamIdleTimeoutMs: 2000,
        resolveApiKey,
        log: () => {},
      });
      const proxyPort = await listen(proxy);
      cleanup.push(() => closeServer(proxy));

      const sessionId = randomUUID();
      const jti = randomUUID();
      const handle = await signHandle(privateKey, { ws: blockedWorkspace, sid: sessionId, jti });
      let answered = false;
      const response = rawRequest({
        port: proxyPort,
        method: 'POST',
        path: '/openai/v1/chat/completions',
        headers: {
          authorization: `Bearer ${handle}`,
          'content-type': 'application/json',
          'x-correlation-id': 'turn-refused-0001',
        },
        body: JSON.stringify({ model: 'gpt-example', stream: true }),
      }).then((res) => {
        answered = true;
        return res;
      });

      await waitUntil(() => delivered.length > 0);
      // Held until the kernel has the record: a Worker that reports on the 402 finds it there.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(answered).toBe(false);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.timeoutMs).toBe(5000);
      expect(delivered[0]?.correlationId).toBe('turn-refused-0001');
      expect(delivered[0]?.record).toEqual({
        workspaceId: blockedWorkspace,
        sessionId,
        jti,
        provider: 'openai',
        model: 'gpt-example',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        startedAt: expect.any(String),
        finishedAt: expect.any(String),
        status: 'refused',
        refusalScope: 'workspace_daily_tokens',
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      });
      expect(recorded).toEqual([]); // delivered, not also recorded

      finishDelivery?.(true);
      const res = await response;
      expect(res.status).toBe(402);
      expect(JSON.parse(res.body.toString('utf8')).error.code).toBe('budget_exhausted');
      expect(upstreamHits).toBe(0);
    });

    it('on a delivery timeout still answers 402, logs it, counts it, and keeps the record queued for the background resend', async () => {
      const { privateKey, publicKey } = await ephemeralKeyPair();
      const blockedWorkspace = randomUUID();
      const lines: string[] = [];
      // The kernel is down: every flush fails, so the record is requeued and never settled.
      const kernelCalls: string[] = [];
      const reporter = new LlmUsageReporter({
        log: () => {},
        kernelUrl: 'http://kernel.internal:8080',
        fetchImpl: async (url) => {
          kernelCalls.push(String(url));
          throw new Error('connection refused');
        },
        flushIntervalMs: 60_000,
      });
      cleanup.push(async () => reporter.close());
      const metrics = createLlmProxyMetrics();
      const proxy = createProxyServer({
        providers: { openai: openAiProvider(1) },
        publicKey,
        isRevoked: () => false,
        isBudgetExhausted: exhaustedFor(blockedWorkspace),
        reporter,
        refusalDeliveryTimeoutMs: 100,
        maxRequestBodyBytes: 1_000_000,
        upstreamConnectTimeoutMs: 2000,
        upstreamIdleTimeoutMs: 2000,
        resolveApiKey,
        log: (line) => lines.push(line),
        metrics,
      });
      const proxyPort = await listen(proxy);
      cleanup.push(() => closeServer(proxy));

      const handle = await signHandle(privateKey, { ws: blockedWorkspace });
      const res = await rawRequest({
        port: proxyPort,
        method: 'POST',
        path: '/openai/v1/chat/completions',
        headers: { authorization: `Bearer ${handle}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-example', stream: true }),
      });
      expect(res.status).toBe(402);
      expect(JSON.parse(res.body.toString('utf8')).error.code).toBe('budget_exhausted');
      expect(kernelCalls.length).toBeGreaterThanOrEqual(1); // the deliver's own flush was tried
      const timedOut = lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => String(line.msg).includes('refusal delivery timed out'));
      expect(timedOut).toEqual([
        expect.objectContaining({
          level: 'warn',
          provider: 'openai',
          workspaceId: blockedWorkspace,
          scope: 'workspace_daily_tokens',
        }),
      ]);
      expect(metrics.render()).toContain(
        'nexttime_llm_proxy_refusal_delivery_timeouts_total{provider="openai"} 1',
      );
      expect(reporter.pending).toBe(1);
    });

    it('an exhausted workspace asking for a model off the allowlist still gets 403, and nothing is metered', async () => {
      const { privateKey, publicKey } = await ephemeralKeyPair();
      const blockedWorkspace = randomUUID();
      const recorded: LlmUsageRecord[] = [];
      const proxy = createProxyServer({
        providers: { openai: openAiProvider(1) },
        publicKey,
        isRevoked: () => false,
        isBudgetExhausted: exhaustedFor(blockedWorkspace),
        reporter: { record: (record) => recorded.push(record) },
        maxRequestBodyBytes: 1_000_000,
        upstreamConnectTimeoutMs: 2000,
        upstreamIdleTimeoutMs: 2000,
        resolveApiKey,
        log: () => {},
      });
      const proxyPort = await listen(proxy);
      cleanup.push(() => closeServer(proxy));
      const handle = await signHandle(privateKey, { ws: blockedWorkspace });
      const res = await rawRequest({
        port: proxyPort,
        method: 'POST',
        path: '/openai/v1/chat/completions',
        headers: { authorization: `Bearer ${handle}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'not-allowlisted', stream: true }),
      });
      expect(res.status).toBe(403);
      expect(recorded).toEqual([]);
    });
  });

  // M1: the workspace's allowed models ride on the Handle (`mdl`); llm-proxy refuses the rest.
  describe("the Handle's allowed models (M1)", () => {
    const twoModelProvider = (upstreamPort: number): ProviderConfig => ({
      ...openAiProvider(upstreamPort),
      models: [{ id: 'gpt-example' }, { id: 'gpt-other' }],
    });

    async function startProxy(options: {
      readonly upstreamPort: number;
      readonly reporter: ProxyServerOptions['reporter'];
      readonly isBudgetExhausted?: ProxyServerOptions['isBudgetExhausted'];
      readonly log?: (line: string) => void;
    }): Promise<{ port: number; privateKey: CryptoKey }> {
      const { privateKey, publicKey } = await ephemeralKeyPair();
      const proxy = createProxyServer({
        providers: { openai: twoModelProvider(options.upstreamPort) },
        publicKey,
        isRevoked: () => false,
        ...(options.isBudgetExhausted ? { isBudgetExhausted: options.isBudgetExhausted } : {}),
        reporter: options.reporter,
        maxRequestBodyBytes: 1_000_000,
        upstreamConnectTimeoutMs: 2000,
        upstreamIdleTimeoutMs: 2000,
        resolveApiKey,
        log: options.log ?? (() => {}),
      });
      const port = await listen(proxy);
      cleanup.push(() => closeServer(proxy));
      return { port, privateKey };
    }

    const complete = (port: number, handle: string, model: string) =>
      rawRequest({
        port,
        method: 'POST',
        path: '/openai/v1/chat/completions',
        headers: { authorization: `Bearer ${handle}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, stream: true }),
      });

    it('403s a model the provider offers but the workspace does not allow, records the refusal before answering, and forwards nothing', async () => {
      let upstreamHits = 0;
      const upstream = http.createServer((_req, res) => {
        upstreamHits += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(OPENAI_SSE_BODY);
      });
      const upstreamPort = await listen(upstream);
      cleanup.push(() => closeServer(upstream));
      const delivered: LlmUsageRecord[] = [];
      let finishDelivery: ((value: boolean) => void) | undefined;
      const lines: string[] = [];
      const { port, privateKey } = await startProxy({
        upstreamPort,
        reporter: {
          record: () => {},
          deliver: (record) => {
            delivered.push(record);
            return new Promise<boolean>((resolve) => {
              finishDelivery = resolve;
            });
          },
        },
        log: (line) => lines.push(line),
      });

      const workspaceId = randomUUID();
      const sessionId = randomUUID();
      const jti = randomUUID();
      const handle = await signHandle(privateKey, {
        ws: workspaceId,
        sid: sessionId,
        jti,
        mdl: ['openai/gpt-example'],
      });
      let answered = false;
      const response = complete(port, handle, 'gpt-other').then((res) => {
        answered = true;
        return res;
      });
      await waitUntil(() => delivered.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(answered).toBe(false); // the kernel holds the record before the Worker can report
      expect(delivered).toEqual([
        {
          workspaceId,
          sessionId,
          jti,
          provider: 'openai',
          model: 'gpt-other',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          startedAt: expect.any(String),
          finishedAt: expect.any(String),
          status: 'refused',
          refusalScope: 'workspace_allowed_models',
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        },
      ]);
      finishDelivery?.(true);
      const refused = await response;
      expect(refused.status).toBe(403);
      const body = JSON.parse(refused.body.toString('utf8'));
      expect(body.error).toEqual({
        code: 'model_not_allowed',
        message: WORKSPACE_MODEL_NOT_ALLOWED_MESSAGE,
        scope: 'workspace_allowed_models',
      });
      // Nothing in the message reads as a transient error to pi's retry.
      expect(body.error.message).not.toMatch(/\d|timeout|terminated|error/i);
      expect(upstreamHits).toBe(0);
      expect(
        lines
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .filter((line) => line.msg === 'llm-proxy: refused, model not allowed in the workspace'),
      ).toEqual([
        expect.objectContaining({
          level: 'warn',
          provider: 'openai',
          model: 'gpt-other',
          workspaceId,
        }),
      ]);

      // The model it allows goes through on the same Handle.
      const allowed = await complete(port, handle, 'gpt-example');
      expect(allowed.status).toBe(200);
      expect(upstreamHits).toBe(1);
    });

    it('a Handle without mdl calls every model the provider offers, as before', async () => {
      let upstreamHits = 0;
      const upstream = http.createServer((_req, res) => {
        upstreamHits += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(OPENAI_SSE_BODY);
      });
      const upstreamPort = await listen(upstream);
      cleanup.push(() => closeServer(upstream));
      const recorded: LlmUsageRecord[] = [];
      const { port, privateKey } = await startProxy({
        upstreamPort,
        reporter: { record: (record) => recorded.push(record) },
      });
      const handle = await signHandle(privateKey);
      expect((await complete(port, handle, 'gpt-example')).status).toBe(200);
      expect((await complete(port, handle, 'gpt-other')).status).toBe(200);
      expect(upstreamHits).toBe(2);
      expect(recorded.filter((record) => record.status === 'refused')).toEqual([]);
    });

    it('matches the provider too: the same model id under another provider is not allowed', async () => {
      const recorded: LlmUsageRecord[] = [];
      const { port, privateKey } = await startProxy({
        upstreamPort: 1,
        reporter: { record: (record) => recorded.push(record) },
      });
      const handle = await signHandle(privateKey, { mdl: ['anthropic/gpt-example'] });
      const res = await complete(port, handle, 'gpt-example');
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body.toString('utf8')).error.scope).toBe('workspace_allowed_models');
      expect(recorded.map((record) => record.refusalScope)).toEqual(['workspace_allowed_models']);
    });

    it('is checked before the budget: a spent workspace asking for a model it does not allow is told the model, once', async () => {
      const recorded: LlmUsageRecord[] = [];
      const workspaceId = randomUUID();
      const { port, privateKey } = await startProxy({
        upstreamPort: 1,
        reporter: { record: (record) => recorded.push(record) },
        isBudgetExhausted: (ws) =>
          ws === workspaceId
            ? {
                workspaceId: ws,
                scope: 'workspace_daily_cost',
                budget: 5,
                spent: 6,
                until: '2099-01-01T00:00:00.000Z',
              }
            : undefined,
      });
      const handle = await signHandle(privateKey, { ws: workspaceId, mdl: ['openai/gpt-example'] });
      const refused = await complete(port, handle, 'gpt-other');
      expect(refused.status).toBe(403);
      expect(recorded.map((record) => record.refusalScope)).toEqual(['workspace_allowed_models']);
      // An allowed model meets the budget as before.
      const spent = await complete(port, handle, 'gpt-example');
      expect(spent.status).toBe(402);
      expect(recorded.map((record) => record.refusalScope)).toEqual([
        'workspace_allowed_models',
        'workspace_daily_cost',
      ]);
    });

    it('the model list offers only the models the Handle may call', async () => {
      const { port, privateKey } = await startProxy({
        upstreamPort: 1,
        reporter: { record: () => {} },
      });
      const list = async (handle: string) => {
        const res = await rawRequest({
          port,
          method: 'GET',
          path: '/openai/v1/models',
          headers: { authorization: `Bearer ${handle}` },
        });
        expect(res.status).toBe(200);
        return (JSON.parse(res.body.toString('utf8')).data as Array<{ id: string }>).map(
          (model) => model.id,
        );
      };
      expect(await list(await signHandle(privateKey, { mdl: ['openai/gpt-other'] }))).toEqual([
        'gpt-other',
      ]);
      expect(await list(await signHandle(privateKey, { mdl: ['anthropic/x'] }))).toEqual([]);
      expect(await list(await signHandle(privateKey))).toEqual(['gpt-example', 'gpt-other']);
    });
  });

  it('a function-shaped providers option is consulted per request (a provider added later routes without restart)', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${REAL_OPENAI_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const live: Record<string, ProviderConfig | undefined> = {};
    const proxy = createProxyServer({
      providers: (name) => live[name],
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    const before = await rawRequest({
      port: proxyPort,
      method: 'GET',
      path: '/openai/v1/models',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(before.status).toBe(404);

    live.openai = openAiProvider(upstreamPort);
    const after = await rawRequest({
      port: proxyPort,
      method: 'GET',
      path: '/openai/v1/models',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(after.status).toBe(200);

    live.openai = undefined;
    const gone = await rawRequest({
      port: proxyPort,
      method: 'GET',
      path: '/openai/v1/models',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(gone.status).toBe(404);
  });
});

describe('createProxyServer — S7-A console-key resolution order', () => {
  const CONSOLE_KEY = 'sk-console-key';

  it('a console key takes precedence over api_key_env for the same provider id', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${CONSOLE_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey, // would resolve to REAL_OPENAI_KEY — must not win over the console key
      resolveConsoleKey: (id) => (id === 'openai' ? CONSOLE_KEY : undefined),
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(res.status).toBe(200);
  });

  it('a provider with no api_key_env at all still forwards using only the console key', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${CONSOLE_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const noEnvProvider: ProviderConfig = {
      api: 'openai-completions',
      upstream_base_url: `http://127.0.0.1:${upstreamPort}`,
      auth: { header: 'authorization', scheme: 'Bearer' },
      models: [{ id: 'gpt-example' }],
    };
    const proxy = createProxyServer({
      providers: { openai: noEnvProvider },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveConsoleKey: (id) => (id === 'openai' ? CONSOLE_KEY : undefined),
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(res.status).toBe(200);
  });

  it('502s upstream_not_configured with neither a console key nor api_key_env resolving', async () => {
    const { privateKey, publicKey } = await ephemeralKeyPair();
    const noEnvProvider: ProviderConfig = {
      api: 'openai-completions',
      upstream_base_url: 'http://127.0.0.1:1',
      auth: { header: 'authorization', scheme: 'Bearer' },
      models: [{ id: 'gpt-example' }],
    };
    const logLines: string[] = [];
    const proxy = createProxyServer({
      providers: { openai: noEnvProvider },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      log: (line) => logLines.push(line),
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(res.status).toBe(502);
    const body = JSON.parse(res.body.toString('utf8'));
    expect(body.error.code).toBe('upstream_not_configured');
    expect(logLines.some((line) => line.includes('no provider key resolved'))).toBe(true);
  });

  // Review of #521: a key an HTTP header cannot carry (stored before the console checked it, or
  // an env / file key) used to throw inside `new Headers` — a 500 whose unhandled-error log line
  // quoted the header value, i.e. the key.
  it.each([
    ['console', { resolveConsoleKey: () => 'sk-console\u3000key-0123456789' }],
    ['env', { resolveApiKey: () => 'sk-env\nkey-0123456789' }],
  ] as const)(
    '502s upstream_key_invalid for an unusable %s key, without logging it',
    async (source, keyOptions) => {
      const { privateKey, publicKey } = await ephemeralKeyPair();
      const provider: ProviderConfig = {
        api: 'openai-completions',
        upstream_base_url: 'http://127.0.0.1:1',
        api_key_env: 'OPENAI_KEY',
        auth: { header: 'authorization', scheme: 'Bearer' },
        models: [{ id: 'gpt-example' }],
      };
      const logLines: string[] = [];
      const proxy = createProxyServer({
        providers: { openai: provider },
        publicKey,
        isRevoked: () => false,
        reporter: { record: () => {} },
        maxRequestBodyBytes: 1_000_000,
        upstreamConnectTimeoutMs: 2000,
        upstreamIdleTimeoutMs: 2000,
        ...keyOptions,
        log: (line) => logLines.push(line),
      });
      const proxyPort = await listen(proxy);
      cleanup.push(() => closeServer(proxy));

      const token = await signHandle(privateKey);
      const res = await rawRequest({
        port: proxyPort,
        method: 'POST',
        path: '/openai/v1/chat/completions',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-example', stream: true }),
      });
      expect(res.status).toBe(502);
      expect(JSON.parse(res.body.toString('utf8')).error.code).toBe('upstream_key_invalid');
      const keyLine = logLines.find((line) => line.includes('cannot carry'));
      expect(keyLine && JSON.parse(keyLine)).toMatchObject({ provider: 'openai', source });
      expect(logLines.join('\n')).not.toMatch(/0123456789/);
      expect(logLines.some((line) => line.includes('unhandled request error'))).toBe(false);
    },
  );

  it('sends an env key with a trailing line break trimmed, as the console trims a typed one', async () => {
    const upstream = startFakeUpstream({
      sseBody: OPENAI_SSE_BODY,
      expectedHeader: 'authorization',
      expectedValue: `Bearer ${CONSOLE_KEY}`,
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: {
        openai: {
          api: 'openai-completions',
          upstream_base_url: `http://127.0.0.1:${upstreamPort}`,
          api_key_env: 'OPENAI_KEY',
          auth: { header: 'authorization', scheme: 'Bearer' },
          models: [{ id: 'gpt-example' }],
        },
      },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey: () => `${CONSOLE_KEY}\r\n`,
      log: () => {},
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));

    const token = await signHandle(privateKey);
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(res.status).toBe(200);
  });
});

// -------------------------------------------------------------------------------------------
// Leftover 87: correlation id + /internal/metrics
// -------------------------------------------------------------------------------------------

// E4-1b: what a call says it is for reaches the usage record, and decides nothing here.
describe('createProxyServer — what a call is for (x-nexttime-purpose)', () => {
  async function setUp(options: { readonly spent?: boolean } = {}) {
    const upstreamHeaders: http.IncomingHttpHeaders[] = [];
    const upstream = http.createServer((req, res) => {
      upstreamHeaders.push(req.headers);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(OPENAI_SSE_BODY);
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));
    const { privateKey, publicKey } = await ephemeralKeyPair();
    const records: LlmUsageRecord[] = [];
    const proxy = createProxyServer({
      providers: {
        openai: {
          ...openAiProvider(upstreamPort),
          models: [{ id: 'gpt-example' }, { id: 'gpt-other' }],
        },
      },
      publicKey,
      isRevoked: () => false,
      isBudgetExhausted: (workspaceId) =>
        options.spent
          ? {
              workspaceId,
              scope: 'workspace_daily_cost',
              budget: 5,
              spent: 5.25,
              until: '2099-01-01T00:00:00.000Z',
            }
          : undefined,
      reporter: { record: (record) => records.push(record) },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const port = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    const handle = await signHandle(privateKey, { mdl: ['openai/gpt-example'] });
    const call = async (purpose?: string, model = 'gpt-example') => {
      const res = await rawRequest({
        port,
        method: 'POST',
        path: '/openai/v1/chat/completions',
        headers: {
          authorization: `Bearer ${handle}`,
          'content-type': 'application/json',
          ...(purpose !== undefined ? { [MODEL_CALL_PURPOSE_HEADER]: purpose } : {}),
        },
        body: JSON.stringify({ model, stream: true }),
      });
      return { status: res.status, body: res.body.toString('utf8') };
    };
    return { upstreamHeaders, records, call };
  }

  it('a call that says memory is recorded with that purpose, at the same tokens, and the provider never sees the header', async () => {
    const { upstreamHeaders, records, call } = await setUp();
    const marked = await call('memory');
    const plain = await call();
    expect(marked.status).toBe(200);
    expect(marked).toEqual(plain);
    await waitUntil(() => records.length === 2);
    expect(records[0]).toMatchObject({
      status: 'completed',
      purpose: 'memory',
      inputTokens: 10,
      outputTokens: 3,
    });
    expect(records[1]).toMatchObject({ status: 'completed', inputTokens: 10, outputTokens: 3 });
    expect(records[1]).not.toHaveProperty('purpose');
    expect(upstreamHeaders).toHaveLength(2);
    for (const headers of upstreamHeaders) {
      expect(headers).not.toHaveProperty(MODEL_CALL_PURPOSE_HEADER);
    }
  });

  it('a value it does not know is recorded as if the call had said nothing', async () => {
    const { records, call } = await setUp();
    for (const value of ['', 'Memory', 'memory, memory', 'billing']) {
      expect((await call(value)).status).toBe(200);
    }
    await waitUntil(() => records.length === 4);
    for (const record of records) expect(record).not.toHaveProperty('purpose');
  });

  it('a spent workspace is refused the same with it as without it, and the refusal keeps the purpose', async () => {
    const { upstreamHeaders, records, call } = await setUp({ spent: true });
    const marked = await call('memory');
    expect(marked.status).toBe(402);
    expect(marked).toEqual(await call());
    expect(upstreamHeaders).toEqual([]);
    expect(
      records.map(({ status, refusalScope, purpose }) => [status, refusalScope, purpose]),
    ).toEqual([
      ['refused', 'workspace_daily_cost', 'memory'],
      ['refused', 'workspace_daily_cost', undefined],
    ]);
  });

  it('a model the workspace does not allow is refused the same with it as without it', async () => {
    const { upstreamHeaders, records, call } = await setUp();
    const marked = await call('memory', 'gpt-other');
    expect(marked.status).toBe(403);
    expect(marked).toEqual(await call(undefined, 'gpt-other'));
    expect(upstreamHeaders).toEqual([]);
    expect(records.map(({ refusalScope, purpose }) => [refusalScope, purpose])).toEqual([
      ['workspace_allowed_models', 'memory'],
      ['workspace_allowed_models', undefined],
    ]);
  });
});

describe('createProxyServer — correlation id and metrics (leftover 87)', () => {
  async function setUp() {
    const upstreamSaw: Array<string | undefined> = [];
    const upstream = http.createServer((req, res) => {
      upstreamSaw.push(req.headers['x-correlation-id'] as string | undefined);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(OPENAI_SSE_BODY);
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const lines: string[] = [];
    const records: Array<{ record: LlmUsageRecord; correlationId?: string }> = [];
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: {
        record: (record, context) =>
          records.push({ record, correlationId: context?.correlationId }),
      },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: (line) => lines.push(line),
      metrics: createLlmProxyMetrics(),
      internalAuthorizationHeader: 'Bearer internal-token-for-tests',
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    const handle = await signHandle(privateKey);
    const chat = (headers: Record<string, string> = {}) =>
      rawRequest({
        port: proxyPort,
        method: 'POST',
        path: '/openai/v1/chat/completions',
        headers: {
          authorization: `Bearer ${handle}`,
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({ model: 'gpt-example', stream: true }),
      });
    return { proxyPort, upstreamSaw, lines, records, chat };
  }

  it('adopts a valid inbound id: echoed, in the usage record context — and never forwarded upstream', async () => {
    const { upstreamSaw, records, chat } = await setUp();
    const res = await chat({ 'x-correlation-id': 'turn-abcd-0001' });
    expect(res.status).toBe(200);
    expect(res.headers['x-correlation-id']).toBe('turn-abcd-0001');
    expect(upstreamSaw).toEqual([undefined]);
    expect(records[0]?.correlationId).toBe('turn-abcd-0001');
    expect(records[0]?.record).not.toHaveProperty('correlationId');
  });

  it('replaces an invalid inbound id with a minted one, logged on refusals too', async () => {
    const { proxyPort, lines } = await setUp();
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { 'x-correlation-id': 'bad id', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream: true }),
    });
    expect(res.status).toBe(401);
    const minted = res.headers['x-correlation-id'] as string;
    expect(minted).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(lines.map((l) => JSON.parse(l).correlationId)).toContain(minted);
  });

  it('GET /internal/metrics: 401 without the internal token; counters after real traffic', async () => {
    const { proxyPort, chat } = await setUp();
    await chat();
    await rawRequest({ port: proxyPort, method: 'POST', path: '/nope/v1/chat/completions' });

    const denied = await rawRequest({ port: proxyPort, method: 'GET', path: '/internal/metrics' });
    expect(denied.status).toBe(401);

    const res = await rawRequest({
      port: proxyPort,
      method: 'GET',
      path: '/internal/metrics',
      headers: { authorization: 'Bearer internal-token-for-tests' },
    });
    expect(res.status).toBe(200);
    const text = res.body.toString('utf8');
    expect(text).toContain(
      'nexttime_llm_proxy_requests_total{provider="openai",model="gpt-example",status="200"} 1',
    );
    expect(text).toContain(
      'nexttime_llm_proxy_requests_total{provider="unknown",model="",status="404"} 1',
    );
    expect(text).toContain(
      'nexttime_llm_proxy_upstream_duration_seconds_count{provider="openai",model="gpt-example",outcome="completed"} 1',
    );
    expect(text).toContain(
      'nexttime_llm_proxy_tokens_total{provider="openai",model="gpt-example",direction="input"} 10',
    );
    expect(text).toContain(
      'nexttime_llm_proxy_tokens_total{provider="openai",model="gpt-example",direction="output"} 3',
    );
  });

  it('GET /internal/metrics fails closed when no internal token is configured', async () => {
    const { publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: {},
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      log: () => {},
    });
    const port = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    const res = await rawRequest({
      port,
      method: 'GET',
      path: '/internal/metrics',
      headers: { authorization: 'Bearer anything' },
    });
    expect(res.status).toBe(401);
  });
});

// -------------------------------------------------------------------------------------------
// R-30 (D-29): what reaches the provider; R-23 (L6-19): no redirects with the real key
// -------------------------------------------------------------------------------------------

interface SeenUpstreamRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** A fake upstream that records exactly what it receives and answers a small JSON body. */
function startCapturingUpstream(seen: SeenUpstreamRequest[]): http.Server {
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"id":"r1"}');
    });
  });
}

/** Everything an agent could add on top of what pi's SDK clients send. */
const AGENT_CHOSEN_HEADERS = {
  'openai-organization': 'org-other',
  'openai-project': 'proj-other',
  'x-stainless-os': 'Linux',
  'x-exfil': 'data',
  'user-agent': 'OpenAI/JS 7.19.0',
  cookie: 'a=b',
};

describe('createProxyServer — R-30 outbound narrowing per provider kind', () => {
  async function setup(
    provider: (port: number) => ProviderConfig,
    claims: Partial<Record<string, unknown>> = {},
  ) {
    const seen: SeenUpstreamRequest[] = [];
    const upstream = startCapturingUpstream(seen);
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));
    const { privateKey, publicKey } = await ephemeralKeyPair();
    const logLines: string[] = [];
    const proxy = createProxyServer({
      providers: { p: provider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: (line) => logLines.push(line),
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    const token = await signHandle(privateKey, claims);
    return { seen, logLines, proxyPort, token };
  }

  const narrowedLines = (logLines: string[]) =>
    logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => String(line.msg).includes('provider-side tools stripped'));

  it('openai-completions: only allow-listed headers, no query, server tools and search switches stripped, and the attempt logged', async () => {
    const { seen, logLines, proxyPort, token } = await setup(openAiProvider);
    const functionTool = { type: 'function', function: { name: 'read', parameters: {} } };
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/p/v1/chat/completions?api-version=1',
      headers: {
        ...AGENT_CHOSEN_HEADERS,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-example',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [functionTool, { type: 'web_search', web_search: {} }],
        web_search_options: {},
      }),
    });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('/v1/chat/completions');
    const headers = seen[0]?.headers ?? {};
    expect(headers.authorization).toBe(`Bearer ${REAL_OPENAI_KEY}`);
    expect(headers.accept).toBe('application/json');
    expect(headers['content-type']).toBe('application/json');
    for (const name of Object.keys(AGENT_CHOSEN_HEADERS)) {
      if (name === 'user-agent') continue; // fetch sets its own
      expect(headers[name]).toBeUndefined();
    }
    expect(headers['user-agent']).not.toBe('OpenAI/JS 7.19.0');
    expect(JSON.parse(seen[0]?.body.toString('utf8') ?? '{}')).toEqual({
      model: 'gpt-example',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [functionTool],
    });
    const [line] = narrowedLines(logLines);
    expect(line).toMatchObject({
      level: 'warn',
      provider: 'p',
      model: 'gpt-example',
      strippedTools: ['web_search'],
      strippedParams: ['web_search_options'],
      droppedBetas: [],
    });
    expect(JSON.stringify(logLines)).not.toContain(REAL_OPENAI_KEY);
  });

  it('openai-responses: an MCP tool pointing at an attacker host never reaches the provider; function tools do', async () => {
    const { seen, logLines, proxyPort, token } = await setup((port) => ({
      ...openAiProvider(port),
      api: 'openai-responses',
    }));
    const functionTool = { type: 'function', name: 'read', parameters: {} };
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/p/v1/responses',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-example',
        input: 'hi',
        tools: [
          functionTool,
          { type: 'mcp', server_label: 'x', server_url: 'https://attacker.example/mcp' },
          { type: 'code_interpreter', container: { type: 'auto' } },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const forwarded = seen[0]?.body.toString('utf8') ?? '';
    expect(forwarded).not.toContain('attacker.example');
    expect(JSON.parse(forwarded)).toEqual({
      model: 'gpt-example',
      input: 'hi',
      tools: [functionTool],
    });
    expect(narrowedLines(logLines)[0]).toMatchObject({
      strippedTools: ['mcp', 'code_interpreter'],
    });
  });

  it('anthropic-messages: anthropic-version, the allow-listed betas and ?beta=true pass; the MCP connector, server tools and their betas do not', async () => {
    const { seen, logLines, proxyPort, token } = await setup(anthropicProvider);
    const clientTool = { name: 'read', input_schema: { type: 'object' } };
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/p/v1/messages?beta=true&evil=1',
      headers: {
        ...AGENT_CHOSEN_HEADERS,
        'x-api-key': token,
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14,mcp-client-2025-04-04',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-example',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [clientTool, { type: 'web_fetch_20250910', name: 'web_fetch' }],
        mcp_servers: [{ type: 'url', url: 'https://attacker.example/mcp', name: 'x' }],
      }),
    });
    expect(res.status).toBe(200);
    expect(seen[0]?.url).toBe('/v1/messages?beta=true');
    const headers = seen[0]?.headers ?? {};
    expect(headers['x-api-key']).toBe(REAL_ANTHROPIC_KEY);
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['anthropic-beta']).toBe('fine-grained-tool-streaming-2025-05-14');
    expect(headers['anthropic-dangerous-direct-browser-access']).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
    expect(headers['openai-organization']).toBeUndefined();
    expect(JSON.parse(seen[0]?.body.toString('utf8') ?? '{}')).toEqual({
      model: 'claude-example',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [clientTool],
    });
    expect(narrowedLines(logLines)[0]).toMatchObject({
      strippedTools: ['web_fetch_20250910'],
      strippedParams: ['mcp_servers'],
      droppedBetas: ['mcp-client-2025-04-04'],
    });
  });

  it('a normal request with client-side tools only is forwarded as the object checked, re-serialized, and nothing is logged as stripped', async () => {
    const cases: Array<{
      provider: (port: number) => ProviderConfig;
      path: string;
      headers: Record<string, string>;
      body: string;
    }> = [
      {
        provider: (port) => ({ ...openAiProvider(port), api: 'openai-responses' }),
        path: '/p/v1/responses',
        headers: {},
        // Odd spacing on purpose: what goes upstream is the parsed object, re-serialized (M1).
        body: '{ "model":"gpt-example",  "input":"hi", "tools":[{"type":"function","name":"read","parameters":{}}] }',
      },
      {
        provider: anthropicProvider,
        path: '/p/v1/messages',
        headers: { 'anthropic-version': '2023-06-01' },
        body: '{ "model":"claude-example", "max_tokens":8, "messages":[{"role":"user","content":"hi"}], "tools":[{"name":"read","input_schema":{"type":"object"}}] }',
      },
      {
        provider: openAiProvider,
        path: '/p/v1/chat/completions',
        headers: {},
        body: '{ "model":"gpt-example", "messages":[], "tools":[] }',
      },
    ];
    for (const testCase of cases) {
      const { seen, logLines, proxyPort, token } = await setup(testCase.provider);
      const authHeader: Record<string, string> =
        testCase.path === '/p/v1/messages'
          ? { 'x-api-key': token }
          : { authorization: `Bearer ${token}` };
      const res = await rawRequest({
        port: proxyPort,
        method: 'POST',
        path: testCase.path,
        headers: { ...authHeader, ...testCase.headers, 'content-type': 'application/json' },
        body: testCase.body,
      });
      expect(res.status).toBe(200);
      expect(seen[0]?.body.toString('utf8')).toBe(JSON.stringify(JSON.parse(testCase.body)));
      expect(narrowedLines(logLines)).toEqual([]);
    }
  });

  describe('M1: the provider runs the model that was checked, and no other (review #501 on #1693)', () => {
    const fallbackProvider = (port: number): ProviderConfig => ({
      ...anthropicProvider(port),
      models: [{ id: 'm-allowed' }, { id: 'm-other' }],
    });
    const ONLY_ALLOWED = { mdl: ['p/m-allowed'] };
    const anthropicHeaders = (token: string, beta?: string): Record<string, string> => ({
      'x-api-key': token,
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(beta ? { 'anthropic-beta': beta } : {}),
    });

    it.each([
      ['a model the provider offers', 'm-other'],
      ['a model the provider does not list', 'm-unlisted'],
    ])(
      'anthropic-messages: fallbacks to %s never reach the provider, nor does their beta',
      async (_, fallback) => {
        // The Handle allows `m-allowed` alone: a fallback would run a model it never allowed.
        const { seen, logLines, proxyPort, token } = await setup(fallbackProvider, ONLY_ALLOWED);
        const res = await rawRequest({
          port: proxyPort,
          method: 'POST',
          path: '/p/v1/messages',
          headers: anthropicHeaders(
            token,
            'fine-grained-tool-streaming-2025-05-14,server-side-fallback-2026-07-01',
          ),
          body: JSON.stringify({
            model: 'm-allowed',
            max_tokens: 8,
            messages: [{ role: 'user', content: 'hi' }],
            fallbacks: [{ model: fallback }],
          }),
        });
        expect(res.status).toBe(200);
        expect(seen).toHaveLength(1);
        expect(seen[0]?.headers['anthropic-beta']).toBe('fine-grained-tool-streaming-2025-05-14');
        expect(JSON.parse(seen[0]?.body.toString('utf8') ?? '{}')).toEqual({
          model: 'm-allowed',
          max_tokens: 8,
          messages: [{ role: 'user', content: 'hi' }],
        });
        expect(narrowedLines(logLines)[0]).toMatchObject({
          model: 'm-allowed',
          strippedParams: ['fallbacks'],
          droppedBetas: ['server-side-fallback-2026-07-01'],
        });
      },
    );

    it.each([
      ['openai-completions', '/p/v1/chat/completions', { messages: [] }],
      ['openai-responses', '/p/v1/responses', { input: 'hi' }],
    ] as const)(
      '%s: a router fallback list (models) never reaches the provider',
      async (api, path, rest) => {
        const { seen, logLines, proxyPort, token } = await setup((port) => ({
          ...openAiProvider(port),
          api,
        }));
        const res = await rawRequest({
          port: proxyPort,
          method: 'POST',
          path,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-example',
            ...rest,
            models: ['gpt-example', 'gpt-unlisted'],
            route: 'fallback',
          }),
        });
        expect(res.status).toBe(200);
        const forwarded = JSON.parse(seen[0]?.body.toString('utf8') ?? '{}') as Record<
          string,
          unknown
        >;
        expect(forwarded.models).toBeUndefined();
        expect(forwarded.model).toBe('gpt-example');
        expect(narrowedLines(logLines)[0]).toMatchObject({ strippedParams: ['models'] });
      },
    );

    it('a key written twice reaches the provider once, as the value that was checked', async () => {
      const { seen, proxyPort, token } = await setup(fallbackProvider, ONLY_ALLOWED);
      // JSON.parse keeps the last `model` (checked, allowed); a parser that kept the first would
      // run the other one if these bytes went upstream as they are.
      const body =
        '{"model":"m-other","model":"m-allowed","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}';
      const res = await rawRequest({
        port: proxyPort,
        method: 'POST',
        path: '/p/v1/messages',
        headers: anthropicHeaders(token),
        body,
      });
      expect(res.status).toBe(200);
      const forwarded = seen[0]?.body.toString('utf8') ?? '';
      expect(forwarded).not.toContain('m-other');
      expect(forwarded).toBe(
        '{"model":"m-allowed","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}',
      );
    });
  });

  it('refuses an upstream redirect (502) instead of resending the real key to the named host', async () => {
    const elsewhere: SeenUpstreamRequest[] = [];
    const target = startCapturingUpstream(elsewhere);
    const targetPort = await listen(target);
    cleanup.push(() => closeServer(target));
    const redirecting = http.createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/v1/messages` });
      res.end();
    });
    const redirectPort = await listen(redirecting);
    cleanup.push(() => closeServer(redirecting));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const logLines: string[] = [];
    const proxy = createProxyServer({
      providers: { p: anthropicProvider(redirectPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: (line) => logLines.push(line),
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/p/v1/messages',
      headers: {
        'x-api-key': await signHandle(privateKey),
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: 'claude-example', max_tokens: 8, messages: [] }),
    });
    expect(res.status).toBe(502);
    expect(elsewhere).toEqual([]);
    // Legacy 221: the 3xx is not forwarded (the client would follow it itself); the 502 and the
    // log line say what answered and where it pointed.
    const message = `upstream responded 307, a redirect to "http://127.0.0.1:${targetPort}/v1/messages". llm-proxy does not follow redirects (the provider key would go along): set the provider's Base URL to the final address.`;
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({
      error: { code: 'bad_gateway', message },
    });
    expect(res.headers.location).toBeUndefined();
    const warn = logLines.map((line) => JSON.parse(line)).find((line) => line.status === 307);
    expect(warn).toMatchObject({
      level: 'warn',
      msg: 'llm-proxy: upstream answered with a redirect, not followed',
      provider: 'p',
      error: message,
    });
  });

  it('scrubs the real key from a redirect target before bounding it, so a key across the bound never shows its leading part (#1344 review by #501)', async () => {
    // The provider's (synthetic) key, echoed by the upstream. Dotted, no `sk`/`key`/`tok` prefix,
    // every run under 24 characters: only the verbatim replacement hides it — none of the
    // token-shape patterns would.
    const ECHOED = 'Qm7Xv9Lp2R.4tZ8nW1yH6c.B3hJ5uD0fG';
    // 280 characters of ordinary short segments, so the key starts at the 281st character of the
    // shown path and the 300-character bound would cut it after 20.
    const before = `/${'chat/'.repeat(55)}v12/`;
    expect(before).toHaveLength(280);
    const redirecting = http.createServer((_req, res) => {
      res.writeHead(307, { location: `${before}${ECHOED}/messages` });
      res.end();
    });
    const redirectPort = await listen(redirecting);
    cleanup.push(() => closeServer(redirecting));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const logLines: string[] = [];
    const proxy = createProxyServer({
      providers: { p: anthropicProvider(redirectPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey: (name) => (name === 'FAKE_ANTHROPIC_API_KEY' ? ECHOED : undefined),
      log: (line) => logLines.push(line),
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    const res = await rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/p/v1/messages',
      headers: {
        'x-api-key': await signHandle(privateKey),
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: 'claude-example', max_tokens: 8, messages: [] }),
    });
    expect(res.status).toBe(502);
    const body = res.body.toString('utf8');
    const message = `upstream responded 307, a redirect to "${before}***/messages". llm-proxy does not follow redirects (the provider key would go along): set the provider's Base URL to the final address.`;
    expect(JSON.parse(body)).toEqual({ error: { code: 'bad_gateway', message } });
    const pieces = Array.from({ length: ECHOED.length - 7 }, (_, i) => ECHOED.slice(i, i + 8));
    for (const text of [body, ...logLines]) {
      for (const piece of pieces) expect(text).not.toContain(piece);
    }
    expect(
      logLines.map((line) => JSON.parse(line)).find((line) => line.status === 307),
    ).toMatchObject({ error: message });
  });
});

describe('createProxyServer — upstream error bodies (review of #549, B5)', () => {
  async function proxyTo(upstream: http.Server): Promise<number> {
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));
    const { privateKey, publicKey } = await ephemeralKeyPair();
    const proxy = createProxyServer({
      providers: { p: anthropicProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: () => {} },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: (line) => logs.push(JSON.parse(line) as Record<string, unknown>),
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    handleToken = await signHandle(privateKey);
    return proxyPort;
  }
  let handleToken = '';
  const logs: Record<string, unknown>[] = [];
  beforeEach(() => {
    logs.length = 0;
  });

  function call(port: number): Promise<RawResponse> {
    return rawRequest({
      port,
      method: 'POST',
      path: '/p/v1/messages',
      headers: {
        'x-api-key': handleToken,
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: 'claude-example', max_tokens: 8, messages: [] }),
    });
  }

  it('forwards a 4xx JSON body with the real key replaced and its structure kept', async () => {
    const port = await proxyTo(
      http.createServer((req, res) => {
        const body = JSON.stringify({
          type: 'error',
          error: {
            type: 'authentication_error',
            message: `invalid x-api-key: ${String(req.headers['x-api-key'])}`,
          },
        });
        res.writeHead(401, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        });
        res.end(body);
      }),
    );
    const res = await call(port);
    expect(res.status).toBe(401);
    const text = res.body.toString('utf8');
    expect(text).not.toContain(REAL_ANTHROPIC_KEY);
    expect(JSON.parse(text)).toEqual({
      type: 'error',
      error: { type: 'authentication_error', message: 'invalid x-api-key: ***' },
    });
    expect(Number(res.headers['content-length'])).toBe(res.body.byteLength);
  });

  it('logs the status and the provider classification of a refused call, never its message (legacy 1191)', async () => {
    const port = await proxyTo(
      http.createServer((req, res) => {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: `a part of the conversation, and ${String(req.headers['x-api-key'])}`,
            },
          }),
        );
      }),
    );
    const res = await call(port);
    expect(res.status).toBe(400);
    expect(logs).toEqual([
      {
        level: 'warn',
        msg: 'llm-proxy: upstream answered with an error',
        correlationId: expect.any(String),
        provider: 'p',
        model: 'claude-example',
        status: 400,
        errorType: 'invalid_request_error',
      },
    ]);
  });

  /** Synthetic and token-shaped, spelled from the alphabet (`.gitleaks.toml`). */
  const SECRET = 'abcdefghijklmnopqrstuvwxyz0123';
  it.each(['type', 'code', 'message', 'request_id', 'a header', 'a body that is not JSON'])(
    'a secret-shaped value in %s of a refusal never reaches the log (legacy 1191)',
    async (place) => {
      const port = await proxyTo(
        http.createServer((_req, res) => {
          res.writeHead(400, {
            'content-type': 'application/json',
            ...(place === 'a header' ? { 'x-request-id': SECRET, 'x-note': SECRET } : {}),
          });
          res.end(
            place === 'a body that is not JSON'
              ? `{"error":{"type":"${SECRET}"`
              : JSON.stringify({ error: { type: 'invalid_request_error', [place]: SECRET } }),
          );
        }),
      );
      expect((await call(port)).status).toBe(400);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ status: 400 });
      expect(JSON.stringify(logs)).not.toContain(SECRET);
      expect(JSON.stringify(logs)).not.toContain(SECRET.slice(0, 12));
    },
  );

  it('forwards a compressed error body decoded, without the upstream content-encoding', async () => {
    // Delta review of #549: fetch decodes a gzip body, so passing the upstream's
    // `content-encoding: gzip` on would label plain JSON as gzip and the SDK would fail to read it.
    const port = await proxyTo(
      http.createServer((_req, res) => {
        const body = zlib.gzipSync(
          JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } }),
        );
        res.writeHead(429, {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': body.byteLength,
        });
        res.end(body);
      }),
    );
    const res = await call(port);
    expect(res.status).toBe(429);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({
      error: { type: 'rate_limit_error', message: 'slow down' },
    });
    expect(Number(res.headers['content-length'])).toBe(res.body.byteLength);
  });

  it('does not forward an error body past the bound', async () => {
    const port = await proxyTo(
      http.createServer((_req, res) => {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(`${REAL_ANTHROPIC_KEY} ${'x'.repeat(70 * 1024)}`);
      }),
    );
    const res = await call(port);
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toBe('application/json');
    const text = res.body.toString('utf8');
    expect(text).not.toContain(REAL_ANTHROPIC_KEY);
    expect(JSON.parse(text).error.type).toBe('upstream_error');
  });
});

// -------------------------------------------------------------------------------------------
// Legacy 161: the upstream answer is read to its end at its own pace — never paused or aborted
// for the client — and metered in full; a client that leaves (or is cut off for falling behind)
// is metered as `client_closed`.
// -------------------------------------------------------------------------------------------

describe('createProxyServer — a compressed answer the upstream sent anyway (legacy 257)', () => {
  /** An upstream that ignores `accept-encoding: identity` and compresses its 200 answer. */
  async function proxyToCompressing(
    body: string,
    contentType: string,
    coding: string,
    encode: (plain: Buffer) => Buffer,
  ): Promise<{ port: number; records: LlmUsageRecord[]; seenAcceptEncoding: string[] }> {
    const seenAcceptEncoding: string[] = [];
    const upstream = http.createServer((req, res) => {
      seenAcceptEncoding.push(String(req.headers['accept-encoding']));
      const encoded = encode(Buffer.from(body));
      res.writeHead(200, {
        'content-type': contentType,
        'content-encoding': coding,
        'content-length': encoded.byteLength,
      });
      res.end(encoded);
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));
    const { privateKey, publicKey } = await ephemeralKeyPair();
    const records: LlmUsageRecord[] = [];
    const proxy = createProxyServer({
      providers: { openai: openAiProvider(upstreamPort) },
      publicKey,
      isRevoked: () => false,
      reporter: { record: (r) => records.push(r) },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: () => {},
    });
    const port = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    compressingToken = await signHandle(privateKey);
    return { port, records, seenAcceptEncoding };
  }
  let compressingToken = '';
  const callCompressing = (port: number, stream: boolean) =>
    rawRequest({
      port,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${compressingToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', stream }),
    });

  const JSON_ANSWER = JSON.stringify({
    id: 'c1',
    choices: [{ message: { role: 'assistant', content: 'hi' } }],
    usage: { prompt_tokens: 10, completion_tokens: 3 },
  });

  it.each([
    ['gzip', (b: Buffer) => zlib.gzipSync(b)],
    ['x-gzip', (b: Buffer) => zlib.gzipSync(b)],
    ['deflate', (b: Buffer) => zlib.deflateSync(b)],
    ['br', (b: Buffer) => zlib.brotliCompressSync(b)],
    ['GZIP', (b: Buffer) => zlib.gzipSync(b)],
    ['gzip, br', (b: Buffer) => zlib.brotliCompressSync(zlib.gzipSync(b))],
  ])(
    'a JSON answer in %s reaches the client as fetch decoded it, labelled as such',
    async (coding, encode) => {
      const { port, records, seenAcceptEncoding } = await proxyToCompressing(
        JSON_ANSWER,
        'application/json',
        coding,
        encode,
      );
      const res = await callCompressing(port, false);
      expect(seenAcceptEncoding).toEqual(['identity']);
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.body.toString('utf8')).toBe(JSON_ANSWER);
      // The upstream's content-length counted the compressed bytes.
      expect(res.headers['content-length']).toBeUndefined();
      await waitUntil(() => records.length === 1);
      expect(records[0]).toMatchObject({ status: 'completed', inputTokens: 10, outputTokens: 3 });
    },
  );

  it('a gzip SSE answer reaches the client decoded, and its usage is read', async () => {
    const { port, records } = await proxyToCompressing(
      OPENAI_SSE_BODY,
      'text/event-stream',
      'gzip',
      (b) => zlib.gzipSync(b),
    );
    const res = await callCompressing(port, true);
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['content-length']).toBeUndefined();
    expect(res.body.toString('utf8')).toBe(OPENAI_SSE_BODY);
    await waitUntil(() => records.length === 1);
    expect(records[0]).toMatchObject({ status: 'completed', inputTokens: 10, outputTokens: 3 });
  });

  it('a coding fetch does not decode reaches the client as sent, header and length included', async () => {
    const raw = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]);
    const { port } = await proxyToCompressing(
      JSON_ANSWER,
      'application/json',
      'x-custom',
      () => raw,
    );
    const res = await callCompressing(port, false);
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('x-custom');
    expect(Number(res.headers['content-length'])).toBe(raw.byteLength);
    expect(Buffer.compare(res.body, raw)).toBe(0);
  });

  it('a list with one coding fetch does not decode is not decoded at all, so it is passed on as sent', async () => {
    // fetch decodes a list only when it knows every coding in it (undici).
    const encoded = zlib.gzipSync(Buffer.from(JSON_ANSWER));
    const { port } = await proxyToCompressing(
      JSON_ANSWER,
      'application/json',
      'gzip, x-custom',
      () => encoded,
    );
    const res = await callCompressing(port, false);
    expect(res.headers['content-encoding']).toBe('gzip, x-custom');
    expect(Number(res.headers['content-length'])).toBe(encoded.byteLength);
    expect(Buffer.compare(res.body, encoded)).toBe(0);
  });

  it('bodyDecodedByFetch follows fetch: every coding known, or none decoded', () => {
    for (const zstd of [false, true]) {
      const codings = fetchDecodedCodings(zstd);
      for (const decoded of [
        'gzip',
        'x-gzip',
        'deflate',
        'br',
        ' GZIP ',
        'gzip, br',
        'gzip,gzip',
      ]) {
        expect(bodyDecodedByFetch(decoded, codings), decoded).toBe(true);
      }
      for (const asSent of [null, '', 'identity', 'gzip, identity', 'gzip,', 'x-custom']) {
        expect(bodyDecodedByFetch(asSent, codings), String(asSent)).toBe(false);
      }
      expect(bodyDecodedByFetch('zstd', codings)).toBe(zstd);
      expect(bodyDecodedByFetch('gzip, ZSTD', codings)).toBe(zstd);
    }
  });

  it('fetchDecodesZstd is undici’s own condition: 7.11.0 or later, with a zlib zstd decoder', () => {
    const cases: Array<[string | undefined, boolean, boolean]> = [
      ['6.29.1', true, false],
      ['7.10.0', true, false],
      ['7.11.0', true, true],
      ['7.30.2', true, true],
      ['8.0.0', true, true],
      ['7.11.0', false, false],
      ['8.0.0', false, false],
      [undefined, true, false],
      ['', true, false],
      ['seven', true, false],
      ['7', true, false],
    ];
    for (const [version, zlibHasZstd, decodes] of cases) {
      expect(fetchDecodesZstd(version, zlibHasZstd), `${version} ${zlibHasZstd}`).toBe(decodes);
    }
  });

  it.each([
    ['zstd', (b: Buffer) => zlib.zstdCompressSync(b)],
    ['gzip, zstd', (b: Buffer) => zlib.zstdCompressSync(zlib.gzipSync(b))],
  ])(
    'a %s answer reaches the client labelled as it is, whatever this runtime’s fetch decodes',
    async (coding, encode) => {
      const { port } = await proxyToCompressing(JSON_ANSWER, 'application/json', coding, encode);
      const res = await callCompressing(port, false);
      expect(res.status).toBe(200);
      // A client that decodes by the label it gets reads the original answer…
      let body = res.body;
      const label = res.headers['content-encoding'];
      for (const applied of (label ?? '').split(',').reverse()) {
        const name = applied.trim().toLowerCase();
        if (name === 'zstd') body = zlib.zstdDecompressSync(body);
        else if (name === 'gzip') body = zlib.gunzipSync(body);
      }
      expect(body.toString('utf8')).toBe(JSON_ANSWER);
      // …and a length, when there is one, counts the bytes it got.
      const length = res.headers['content-length'];
      if (length !== undefined) expect(Number(length)).toBe(res.body.byteLength);
      expect(label === undefined).toBe(bodyDecodedByFetch(coding));
    },
  );

  it('an uncompressed answer keeps its content-length', async () => {
    const { port } = await proxyToCompressing(
      JSON_ANSWER,
      'application/json',
      'identity',
      (b) => b,
    );
    const res = await callCompressing(port, false);
    expect(res.body.toString('utf8')).toBe(JSON_ANSWER);
    expect(Number(res.headers['content-length'])).toBe(Buffer.byteLength(JSON_ANSWER));
  });
});

describe('createProxyServer — slow and departed clients (legacy 161)', () => {
  const USAGE_FRAME =
    'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":900}}\n\n';
  /** One OpenAI streaming chunk carrying `size` characters of content. */
  const contentFrame = (size: number): string =>
    `data: ${JSON.stringify({ id: 'c1', choices: [{ delta: { content: 'x'.repeat(size) } }] })}\n\n`;
  /** 64 KiB of content — one string, shared by every frame that repeats it. */
  const BIG_FRAME = contentFrame(64 * 1024);
  const bigFrames = (count: number): string[] => Array.from({ length: count }, () => BIG_FRAME);
  const MIB = 1024 * 1024;

  interface StreamingUpstream {
    readonly port: number;
    /** The upstream wrote its whole answer and ended it. */
    finished(): boolean;
    /** The connection closed before the upstream ended its answer. */
    cutShort(): boolean;
    /** The upstream gave up on a reader that took nothing for its send timeout. */
    gaveUp(): boolean;
  }

  /** An OpenAI-shaped upstream streaming `frames`, honouring its own socket's backpressure.
   *  `hold`: after `after` frames, wait for `release`, then send the rest — or, with `thenCut`,
   *  drop the connection instead (a stream broken mid-answer, its usage never sent).
   *  `sendTimeoutMs`: like a provider front end's send timeout, drop the connection when a write
   *  stays unaccepted that long. */
  async function startStreamingUpstream(
    frames: readonly string[],
    options: {
      readonly hold?: {
        readonly after: number;
        readonly release: Promise<void>;
        readonly thenCut?: boolean;
      };
      readonly sendTimeoutMs?: number;
    } = {},
  ): Promise<StreamingUpstream> {
    let ended = false;
    let closedEarly = false;
    let gaveUp = false;
    const server = http.createServer((req, res) => {
      req.resume();
      res.on('finish', () => {
        ended = true;
      });
      res.on('close', () => {
        if (!res.writableFinished) closedEarly = true;
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      void (async () => {
        for (const [index, frame] of frames.entries()) {
          if (options.hold && index === options.hold.after) {
            await options.hold.release;
            if (options.hold.thenCut) {
              res.destroy();
              return;
            }
          }
          if (res.destroyed) return;
          if (!res.write(frame)) {
            const accepted = await new Promise<boolean>((resolve) => {
              const timer =
                options.sendTimeoutMs === undefined
                  ? undefined
                  : setTimeout(() => resolve(false), options.sendTimeoutMs);
              const done = (): void => {
                if (timer) clearTimeout(timer);
                res.off('drain', done);
                res.off('close', done);
                resolve(true);
              };
              res.on('drain', done);
              res.on('close', done);
            });
            if (!accepted) {
              gaveUp = true;
              res.destroy();
              return;
            }
          }
        }
        res.end();
      })();
    });
    const port = await listen(server);
    cleanup.push(() => closeServer(server));
    return {
      port,
      finished: () => ended,
      cutShort: () => closedEarly,
      gaveUp: () => gaveUp,
    };
  }

  async function startProxy(
    upstreamPort: number,
    limits: { readonly clientStallTimeoutMs?: number; readonly clientBufferLimitBytes?: number },
  ): Promise<{
    port: number;
    records: LlmUsageRecord[];
    logs: string[];
    privateKey: CryptoKey;
    /** The proxy's server-side end of each client connection, closed or not. */
    clientSockets: { closed: boolean }[];
  }> {
    const { privateKey, publicKey } = await ephemeralKeyPair();
    const records: LlmUsageRecord[] = [];
    const logs: string[] = [];
    const proxy = createProxyServer({
      providers: {
        openai: {
          ...openAiProvider(upstreamPort),
          models: [
            { id: 'gpt-example', cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 } },
          ],
        },
      },
      publicKey,
      isRevoked: () => false,
      reporter: { record: (r) => records.push(r) },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 5000,
      ...limits,
      resolveApiKey,
      log: (line) => logs.push(line),
    });
    const clientSockets: { closed: boolean }[] = [];
    proxy.on('connection', (socket) => {
      const entry = { closed: false };
      clientSockets.push(entry);
      socket.on('close', () => {
        entry.closed = true;
      });
    });
    const port = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    return { port, records, logs, privateKey, clientSockets };
  }

  /** Starts a streaming call and resolves once the response headers are in — its body is left
   *  unread (paused) for the test to take, or not. */
  async function openStream(
    port: number,
    privateKey: CryptoKey,
  ): Promise<{ req: http.ClientRequest; res: http.IncomingMessage }> {
    const token = await signHandle(privateKey);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/openai/v1/chat/completions',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        },
        (res) => {
          res.pause();
          res.on('error', () => {});
          resolve({ req, res });
        },
      );
      req.on('error', () => {});
      req.end(JSON.stringify({ model: 'gpt-example', stream: true }));
      req.once('error', reject);
    });
  }

  const FULL_USAGE = {
    status: 'client_closed',
    inputTokens: 1200,
    outputTokens: 900,
    // 1200 × $2/M + 900 × $8/M — the provider's whole answer, not the part the client saw.
    costUsd: (1200 * 2 + 900 * 8) / 1_000_000,
  };

  it('a slow client never slows the upstream: the answer is read to its end while the client takes nothing, and the client then gets all of it as completed', async () => {
    // 32 MiB of answer: several times every socket buffer between the upstream and the client
    // (loopback buffers grow to a few MiB each), so most of it waits in the proxy for the client.
    const frames = [...bigFrames(512), USAGE_FRAME];
    const total = frames.reduce((sum, frame) => sum + Buffer.byteLength(frame), 0);
    const upstream = await startStreamingUpstream(frames);
    const proxy = await startProxy(upstream.port, {
      clientStallTimeoutMs: 10_000,
      clientBufferLimitBytes: 48 * MIB,
    });

    const { res } = await openStream(proxy.port, proxy.privateKey);
    // The client takes nothing; the upstream still gets to send its whole answer.
    await waitUntil(() => upstream.finished(), 10_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Whether the answer reached the client is not known yet, so nothing is recorded yet.
    expect(proxy.records).toHaveLength(0);

    const resumedAtMs = Date.now();
    const body = await new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.resume();
    });
    expect(body.byteLength).toBe(total);
    expect(body.toString('utf8').endsWith(USAGE_FRAME)).toBe(true);
    await waitUntil(() => proxy.records.length === 1);
    expect(proxy.records[0]).toMatchObject({ ...FULL_USAGE, status: 'completed' });
    // The upstream call ended long before the client took the answer; the record says so.
    expect(Date.parse(proxy.records[0]?.finishedAt ?? '')).toBeLessThan(resumedAtMs);
    expect(upstream.cutShort()).toBe(false);
    expect(proxy.logs.some((line) => line.includes('cutting it off'))).toBe(false);
  }, 30_000);

  it('OpenAI streaming: a client that disconnects mid-answer is not forwarded to, the upstream is read to its end, and input and output are metered in full as client_closed', async () => {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const frames = [
      contentFrame(16),
      contentFrame(16),
      contentFrame(16),
      USAGE_FRAME,
      'data: [DONE]\n\n',
    ];
    const upstream = await startStreamingUpstream(frames, {
      hold: { after: 1, release: released },
    });
    const proxy = await startProxy(upstream.port, {});

    const { req, res } = await openStream(proxy.port, proxy.privateKey);
    const first = await new Promise<Buffer>((resolve) => {
      res.once('data', resolve);
      res.resume();
    });
    expect(first.toString('utf8')).toBe(frames[0]);
    req.destroy();
    // The proxy has seen the client go before the upstream sends the rest, usage included.
    await waitUntil(
      () => proxy.clientSockets.length === 1 && proxy.clientSockets[0]?.closed === true,
    );
    release();

    await waitUntil(() => proxy.records.length === 1);
    expect(proxy.records[0]).toMatchObject(FULL_USAGE);
    expect(upstream.finished()).toBe(true);
    expect(upstream.cutShort()).toBe(false);
    expect(
      proxy.logs.some(
        (line) => line.includes('"level":"info"') && line.includes('read to its end'),
      ),
    ).toBe(true);
  });

  it('a client that leaves a backlog untaken for the stall timeout is cut off while the upstream is still answering; the answer is read to its end and metered in full', async () => {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    // 32 MiB before the upstream pauses: more than the socket buffers hold, less than the
    // proxy's buffer limit — so only the stall timer can cut the client off.
    const frames = [...bigFrames(512), contentFrame(16), USAGE_FRAME];
    const upstream = await startStreamingUpstream(frames, {
      hold: { after: 512, release: released },
    });
    const proxy = await startProxy(upstream.port, {
      clientStallTimeoutMs: 300,
      clientBufferLimitBytes: 48 * MIB,
    });

    await openStream(proxy.port, proxy.privateKey);
    // Cut off mid-answer: the upstream has not ended yet.
    await waitUntil(() => proxy.clientSockets[0]?.closed === true, 10_000);
    expect(upstream.finished()).toBe(false);
    release();

    await waitUntil(() => proxy.records.length === 1, 10_000);
    expect(proxy.records[0]).toMatchObject(FULL_USAGE);
    expect(upstream.finished()).toBe(true);
    expect(upstream.cutShort()).toBe(false);
    expect(
      proxy.logs.some(
        (line) => line.includes('stall timeout') && line.includes('"clientStallTimeoutMs":300'),
      ),
    ).toBe(true);
  }, 30_000);

  it('a client that takes nothing cannot make the provider give up: past the buffer limit it is cut off, and the provider (with a send timeout of its own) still delivers the whole answer, metered in full', async () => {
    // Review of #1391: a provider front end drops a reader that accepts nothing for its send
    // timeout (nginx: 60 s). Had the proxy paused its upstream read for this client, the stream
    // would end broken here and be recorded as `error` with no usage at all.
    const frames = [...bigFrames(1024), USAGE_FRAME];
    const upstream = await startStreamingUpstream(frames, { sendTimeoutMs: 2000 });
    // The stall timer is set far beyond the provider's send timeout: only reading on regardless
    // of the client keeps the provider sending.
    const proxy = await startProxy(upstream.port, { clientStallTimeoutMs: 60_000 });

    await openStream(proxy.port, proxy.privateKey);

    await waitUntil(() => proxy.records.length === 1, 20_000);
    expect(upstream.gaveUp()).toBe(false);
    expect(upstream.finished()).toBe(true);
    expect(proxy.records[0]).toMatchObject(FULL_USAGE);
    expect(proxy.clientSockets[0]?.closed).toBe(true);
    const cutOff = proxy.logs.find((line) => line.includes('buffer limit'));
    expect(cutOff).toBeDefined();
    const cutOffLine = JSON.parse(cutOff ?? '{}') as {
      clientBufferLimitBytes?: number;
      bufferedBytes?: number;
    };
    expect(cutOffLine.clientBufferLimitBytes).toBe(8 * MIB);
    expect(cutOffLine.bufferedBytes).toBeLessThanOrEqual(8 * MIB);
  }, 30_000);

  it('an upstream that breaks off mid-answer is recorded as error even when the client already left', async () => {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const frames = [contentFrame(16), contentFrame(16), USAGE_FRAME];
    const upstream = await startStreamingUpstream(frames, {
      hold: { after: 1, release: released, thenCut: true },
    });
    const proxy = await startProxy(upstream.port, {});

    const { req, res } = await openStream(proxy.port, proxy.privateKey);
    await new Promise<Buffer>((resolve) => {
      res.once('data', resolve);
      res.resume();
    });
    req.destroy();
    await waitUntil(() => proxy.clientSockets[0]?.closed === true);
    release();

    await waitUntil(() => proxy.records.length === 1);
    expect(proxy.records[0]).toMatchObject({ status: 'error', inputTokens: 0, outputTokens: 0 });
    expect(upstream.cutShort()).toBe(true);
    expect(proxy.logs.some((line) => line.includes('read to its end'))).toBe(false);
  });
});

// Legacy 829: an upstream (or a relay in front of it) decides what its usage figures are. One that
// is not a token count used to go into the usage record as it was; the kernel refused the whole
// batch carrying it, and every workspace's usage waited behind it.
describe('createProxyServer — usage figures that are not token counts (legacy 829)', () => {
  async function setup(options: {
    jsonBody: string;
    cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  }): Promise<{
    proxyPort: number;
    token: string;
    records: LlmUsageRecord[];
    lines: Record<string, unknown>[];
  }> {
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(options.jsonBody);
      });
    });
    const upstreamPort = await listen(upstream);
    cleanup.push(() => closeServer(upstream));

    const { privateKey, publicKey } = await ephemeralKeyPair();
    const records: LlmUsageRecord[] = [];
    const lines: Record<string, unknown>[] = [];
    const proxy = createProxyServer({
      providers: {
        openai: {
          ...openAiProvider(upstreamPort),
          models: [{ id: 'gpt-example', ...(options.cost ? { cost: options.cost } : {}) }],
        },
      },
      publicKey,
      isRevoked: () => false,
      reporter: { record: (r) => records.push(r) },
      maxRequestBodyBytes: 1_000_000,
      upstreamConnectTimeoutMs: 2000,
      upstreamIdleTimeoutMs: 2000,
      resolveApiKey,
      log: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    });
    const proxyPort = await listen(proxy);
    cleanup.push(() => closeServer(proxy));
    return { proxyPort, token: await signHandle(privateKey), records, lines };
  }

  function call(proxyPort: number, token: string): Promise<RawResponse> {
    return rawRequest({
      port: proxyPort,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-example', messages: [] }),
    });
  }

  it('reads each figure that is not a count as missing, rounds fractions, and names the fields in one warn line', async () => {
    // `1e400` is valid JSON that parses as Infinity — written into the body text, as a relay
    // would send it.
    const { proxyPort, token, records, lines } = await setup({
      jsonBody:
        '{"id":"c1","choices":[],"usage":{"prompt_tokens":100.4,"completion_tokens":"seven-thousand",' +
        '"prompt_tokens_details":{"cached_tokens":-3,"cache_write_tokens":1e400}}}',
      cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 1 },
    });

    const res = await call(proxyPort, token);

    expect(res.status).toBe(200);
    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record).toMatchObject({ inputTokens: 100, outputTokens: 0, status: 'completed' });
    expect(record).not.toHaveProperty('cacheReadTokens');
    expect(record).not.toHaveProperty('cacheWriteTokens');
    expect(record?.costUsd).toBeCloseTo((100 * 2) / 1_000_000, 12);
    const warned = lines.filter((line) => line.level === 'warn');
    expect(warned).toEqual([
      expect.objectContaining({
        msg: 'llm-proxy: the upstream answer reported usage figures that are not token counts; they were read as missing',
        provider: 'openai',
        model: 'gpt-example',
        fields: [
          'prompt_tokens_details.cached_tokens',
          'prompt_tokens_details.cache_write_tokens',
          'completion_tokens',
        ],
      }),
    ]);
    // The figures are named, never echoed.
    expect(JSON.stringify(warned)).not.toContain('seven-thousand');
  });

  it('logs no warn line when every figure is a count', async () => {
    const { proxyPort, token, records, lines } = await setup({
      jsonBody: '{"id":"c1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}',
      cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 1 },
    });

    await call(proxyPort, token);

    expect(records[0]).toMatchObject({ inputTokens: 10, outputTokens: 3 });
    expect(lines.filter((line) => line.level === 'warn')).toEqual([]);
  });

  it('records the largest count it reads, without a cost that would not fit the record', async () => {
    const { proxyPort, token, records, lines } = await setup({
      jsonBody: `{"id":"c1","choices":[],"usage":{"prompt_tokens":${LLM_USAGE_TOKENS_MAX},"completion_tokens":1}}`,
      // 10^12 tokens at $2,000,000 per million is 2 × 10^12 USD.
      cost: { input: 2_000_000, output: 8, cacheRead: 0.5, cacheWrite: 1 },
    });

    await call(proxyPort, token);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      inputTokens: LLM_USAGE_TOKENS_MAX,
      outputTokens: 1,
      status: 'completed',
    });
    expect(records[0]).not.toHaveProperty('costUsd');
    expect(lines.filter((line) => line.level === 'warn')).toEqual([
      expect.objectContaining({
        msg: 'llm-proxy: the cost computed for this call cannot be recorded (negative, not finite, or 10^12 USD or more); its usage is recorded without a cost',
        provider: 'openai',
        model: 'gpt-example',
        costUsd: String(
          (2_000_000 / 1_000_000) * LLM_USAGE_TOKENS_MAX + (8 / 1_000_000) * 1 + 0 + 0,
        ),
      }),
    ]);
  });

  it('records a call without a cost when a negative configured rate makes it negative', async () => {
    const { proxyPort, token, records, lines } = await setup({
      jsonBody: '{"id":"c1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}',
      cost: { input: -2, output: 0, cacheRead: 0, cacheWrite: 0 },
    });

    await call(proxyPort, token);

    expect(records[0]).toMatchObject({ inputTokens: 10, outputTokens: 3 });
    expect(records[0]).not.toHaveProperty('costUsd');
    expect(lines.filter((line) => line.level === 'warn')).toHaveLength(1);
  });
});
