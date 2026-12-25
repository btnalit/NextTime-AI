import { describe, expect, it } from 'vitest';
import {
  MAX_DISCOVERED_MODELS,
  MAX_MODEL_LIST_BYTES,
  listUpstreamModels,
} from './provider-models.js';

/** provider-models.test: the fixed `GET /v1/models` request per api kind, the parsed list, and
 *  every failure shape — with the key scrubbed out of anything that comes back. */

function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; init: RequestInit }>;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return respond(url, init ?? {});
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('listUpstreamModels', () => {
  it('OpenAI kinds: Bearer auth, GET <base>/v1/models, ids in upstream order, deduplicated', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      json(200, { data: [{ id: 'gpt-b' }, { id: 'gpt-a' }, { id: 'gpt-b' }, { nope: 1 }] }),
    );
    const result = await listUpstreamModels({
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.example.invalid/',
      authHeader: 'authorization',
      realKey: 'sk-real',
      timeoutMs: 1000,
      fetchImpl,
    });
    expect(result).toEqual({
      ok: true,
      models: [
        { id: 'gpt-b', displayName: null, contextWindowTokens: null, outputLimitTokens: null },
        { id: 'gpt-a', displayName: null, contextWindowTokens: null, outputLimitTokens: null },
      ],
      truncated: false,
      limits: new Map(),
    });
    expect(calls[0]?.url).toBe('https://api.example.invalid/v1/models');
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get('authorization')).toBe('Bearer sk-real');
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.redirect).toBe('manual');
  });

  it('offers only ids a write would take (legacy 151): 1–200 characters, no control character or unpaired surrogate', async () => {
    const longest = 'm'.repeat(200);
    const { fetchImpl } = fakeFetch(() =>
      json(200, {
        data: [
          { id: 'ok-a' },
          { id: '   ' },
          { id: `${longest}m` },
          { id: longest },
          { id: 'nul\u0000id' },
          { id: 'lone\ud800id' },
          { id: 'tab\tid' },
          { id: '模型-😀' },
        ],
      }),
    );
    const result = await listUpstreamModels({
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.example.invalid',
      authHeader: 'authorization',
      realKey: 'sk-real',
      timeoutMs: 1000,
      fetchImpl,
    });
    expect(result).toMatchObject({ ok: true, truncated: false });
    expect(result.ok && result.models.map((m) => m.id)).toEqual(['ok-a', longest, '模型-😀']);
  });

  it('Anthropic: x-api-key + anthropic-version, display_name kept', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      json(200, { data: [{ id: 'claude-x', display_name: 'Claude X' }], has_more: false }),
    );
    const result = await listUpstreamModels({
      api: 'anthropic-messages',
      upstreamBaseUrl: 'https://api.anthropic.example.invalid',
      authHeader: 'x-api-key',
      realKey: 'sk-ant-real',
      timeoutMs: 1000,
      fetchImpl,
    });
    expect(result).toEqual({
      ok: true,
      models: [
        {
          id: 'claude-x',
          displayName: 'Claude X',
          contextWindowTokens: null,
          outputLimitTokens: null,
        },
      ],
      truncated: false,
      limits: new Map(),
    });
    expect(calls[0]?.url).toBe('https://api.anthropic.example.invalid/v1/models?limit=1000');
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get('x-api-key')).toBe('sk-ant-real');
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(headers.get('authorization')).toBeNull();
  });

  describe('the limits a list names (legacy 1193)', () => {
    async function limitsOf(...items: Record<string, unknown>[]) {
      const { fetchImpl } = fakeFetch(() =>
        json(200, { data: items.map((item, index) => ({ id: `m-${index}`, ...item })) }),
      );
      const result = await listUpstreamModels({
        api: 'openai-completions',
        upstreamBaseUrl: 'https://api.example.invalid',
        authHeader: 'authorization',
        realKey: 'sk-real',
        timeoutMs: 1000,
        fetchImpl,
      });
      if (!result.ok) throw new Error(result.message);
      return result;
    }

    it.each([
      [{ context_window: 1_000_000, max_output_tokens: 384_000 }, 1_000_000, 384_000],
      [{ context_length: 262_144 }, 262_144, undefined],
      [{ max_context_length: 131_072 }, 131_072, undefined],
      [{ max_model_len: 32_768 }, 32_768, undefined],
      [{ max_input_tokens: 200_000, max_tokens: 64_000 }, 200_000, 64_000],
      // A relay's own offer of the model can be shorter than the model is.
      [
        {
          context_length: 1_000_000,
          top_provider: { context_length: 400_000, max_completion_tokens: 32_000 },
        },
        400_000,
        32_000,
      ],
      // Some lists have the whole window under `max_tokens`.
      [{ context_length: 131_072, max_tokens: 131_072 }, 131_072, undefined],
      [{ max_completion_tokens: 8_192 }, undefined, 8_192],
    ])('%j', async (item, contextWindowTokens, outputLimitTokens) => {
      const { models, limits } = await limitsOf(item);
      expect(limits.get('m-0')).toEqual({
        ...(contextWindowTokens ? { contextWindowTokens } : {}),
        ...(outputLimitTokens ? { outputLimitTokens } : {}),
      });
      expect(models[0]).toMatchObject({
        contextWindowTokens: contextWindowTokens ?? null,
        outputLimitTokens: outputLimitTokens ?? null,
      });
    });

    it('anything that is not a whole number a model could have is not taken', async () => {
      const values = [0, -1, 1.5, 12, 1e12, '200000', null, {}, [200_000], true];
      const { limits } = await limitsOf(
        ...values.map((value) => ({ context_window: value, max_output_tokens: value })),
        { top_provider: 'no', context_length: 'no' },
      );
      expect(limits).toEqual(new Map());
    });

    it('covers the models past the ones that are offered', async () => {
      const { models, limits, truncated } = await limitsOf(
        ...Array.from({ length: MAX_DISCOVERED_MODELS + 1 }, () => ({ context_length: 64_000 })),
      );
      expect(truncated).toBe(true);
      expect(models).toHaveLength(MAX_DISCOVERED_MODELS);
      expect(limits.has(`m-${MAX_DISCOVERED_MODELS}`)).toBe(true);
    });
  });

  it('a non-2xx is upstream_status with the key scrubbed from the message', async () => {
    const { fetchImpl } = fakeFetch(() =>
      json(401, { error: { message: 'Incorrect API key provided: sk-real-secret-value' } }),
    );
    const result = await listUpstreamModels({
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.example.invalid',
      authHeader: 'authorization',
      realKey: 'sk-real-secret-value',
      timeoutMs: 1000,
      fetchImpl,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('upstream_status');
    expect(result.status).toBe(401);
    expect(result.message).toMatch(/^HTTP 401: Incorrect API key provided: \*\*\*/);
    expect(result.message).not.toContain('sk-real-secret-value');
  });

  it('a redirect is never followed: unreachable, with its status and where it pointed (legacy 221)', async () => {
    const { fetchImpl, calls } = fakeFetch(
      () =>
        new Response('moved', {
          status: 301,
          headers: { location: 'https://other.example.invalid/sk-real-secret-value/models?k=v' },
        }),
    );
    const result = await listUpstreamModels({
      api: 'anthropic-messages',
      upstreamBaseUrl: 'https://api.example.invalid',
      authHeader: 'x-api-key',
      realKey: 'sk-real-secret-value',
      timeoutMs: 1000,
      fetchImpl,
    });
    expect(calls).toHaveLength(1);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unreachable');
    expect(result.status).toBe(301);
    expect(result.message).toBe(
      `GET /v1/models responded 301, a redirect to "https://other.example.invalid/***/models". llm-proxy does not follow redirects (the provider key would go along): set the provider's Base URL to the final address.`,
    );
  });

  it('a thrown fetch is unreachable; a 2xx without data is invalid_response', async () => {
    const thrown = await listUpstreamModels({
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.example.invalid',
      authHeader: 'authorization',
      realKey: 'sk-k',
      timeoutMs: 1000,
      fetchImpl: fakeFetch(() => {
        throw new Error('getaddrinfo ENOTFOUND api.example.invalid');
      }).fetchImpl,
    });
    expect(thrown).toMatchObject({ ok: false, reason: 'unreachable', status: null });

    const shapeless = await listUpstreamModels({
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.example.invalid',
      authHeader: 'authorization',
      realKey: 'sk-k',
      timeoutMs: 1000,
      fetchImpl: fakeFetch(() => json(200, { object: 'list' })).fetchImpl,
    });
    expect(shapeless).toMatchObject({ ok: false, reason: 'invalid_response', status: 200 });
  });

  it('caps the list', async () => {
    const data = Array.from({ length: MAX_DISCOVERED_MODELS + 5 }, (_, i) => ({ id: `m-${i}` }));
    const result = await listUpstreamModels({
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.example.invalid',
      authHeader: 'authorization',
      realKey: 'sk-k',
      timeoutMs: 1000,
      fetchImpl: fakeFetch(() => json(200, { data })).fetchImpl,
    });
    expect(result).toMatchObject({ ok: true, truncated: true });
    if (result.ok) expect(result.models).toHaveLength(MAX_DISCOVERED_MODELS);
  });

  it('stops reading a model list larger than the cap (STATUS leftover 138)', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
      },
    });
    const result = await listUpstreamModels({
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.example.invalid',
      authHeader: 'authorization',
      realKey: 'sk-k',
      timeoutMs: 5000,
      fetchImpl: fakeFetch(() => new Response(endless, { status: 200 })).fetchImpl,
    });
    expect(result).toMatchObject({ ok: false, reason: 'invalid_response', status: 200 });
    expect(pulled).toBeLessThanOrEqual(MAX_MODEL_LIST_BYTES / (1024 * 1024) + 2);

    const declared = await listUpstreamModels({
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.example.invalid',
      authHeader: 'authorization',
      realKey: 'sk-k',
      timeoutMs: 1000,
      fetchImpl: fakeFetch(
        () =>
          new Response('{}', {
            status: 500,
            headers: { 'content-length': String(MAX_MODEL_LIST_BYTES + 1) },
          }),
      ).fetchImpl,
    });
    expect(declared).toMatchObject({ ok: false, reason: 'upstream_status', status: 500 });
  });

  it('a key an HTTP header cannot carry is a result, not a 500, and is never echoed', async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { data: [] }));
    const result = await listUpstreamModels({
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.example.invalid',
      authHeader: 'authorization',
      realKey: 'sk-全角-key',
      timeoutMs: 1000,
      fetchImpl,
    });
    expect(result).toMatchObject({ ok: false, reason: 'unreachable', status: null });
    expect(JSON.stringify(result)).not.toContain('全角');
    expect(calls).toEqual([]);
  });
});
