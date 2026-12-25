import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, loadProvidersFile } from './config.js';
import { VISION_IMAGE_RESIZE, buildModelsJson, generateModelsJson } from './gen-models-json.js';

const EXAMPLE_YAML = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'config',
  'llm-providers.example.yaml',
);

const FAKE_YAML = path.resolve(path.dirname(EXAMPLE_YAML), 'llm-providers.fake.example.yaml');

describe('buildModelsJson', () => {
  it('C-005 AT3: the CI stack’s fake provider takes images on fake-echo-alt only', async () => {
    const modelsJson = buildModelsJson(await loadProvidersFile(FAKE_YAML), { llmProxyPort: 8082 });
    const models = modelsJson.providers.fake?.models ?? [];
    expect(models.map((m) => [m.id, m.input])).toEqual([
      ['fake-echo', undefined],
      ['fake-echo-alt', ['text', 'image']],
    ]);
  });

  it('derives the pi models.json shape from config/llm-providers.example.yaml', async () => {
    const providersFile = await loadProvidersFile(EXAMPLE_YAML);
    const modelsJson = buildModelsJson(providersFile, { llmProxyPort: 8082 });

    expect(Object.keys(modelsJson.providers)).toEqual(['example-openai', 'example-anthropic']);

    const openai = modelsJson.providers['example-openai'];
    expect(openai?.api).toBe('openai-completions');
    // openai-completions/openai-responses: baseUrl ends in /v1 (the `openai` SDK does not append
    // it itself — see gen-models-json.ts's doc comment).
    expect(openai?.baseUrl).toBe('http://llm-proxy:8082/example-openai/v1');
    expect(openai?.apiKey).toBe('$CAPABILITY_HANDLE');
    expect(openai?.models.map((m) => m.id)).toEqual(['example-gpt-large', 'example-gpt-small']);
    expect(openai?.models[0]?.cost).toEqual({
      input: 2.5,
      output: 10,
      cacheRead: 0.25,
      cacheWrite: 3.75,
    });
    expect(openai?.models[1]?.cost).toBeUndefined();
    // Legacy 1012: only a model marked `vision` gets pi's input kinds and the image limits.
    expect(openai?.models.map((m) => m.input)).toEqual([undefined, undefined]);
    expect(openai?.models.map((m) => m.inputLimits)).toEqual([undefined, undefined]);

    const anthropic = modelsJson.providers['example-anthropic'];
    expect(anthropic?.api).toBe('anthropic-messages');
    // anthropic-messages: baseUrl does NOT end in /v1 (@anthropic-ai/sdk appends /v1/messages
    // itself).
    expect(anthropic?.baseUrl).toBe('http://llm-proxy:8082/example-anthropic');
    expect(anthropic?.models[0]).toMatchObject({
      id: 'example-claude-large',
      input: ['text', 'image'],
      inputLimits: { images: { resize: VISION_IMAGE_RESIZE } },
    });
  });

  it('writes the image limits pi reads: whole pixels and bytes, the encoded image well under the proxy’s body limit (legacy 1012)', () => {
    const { input, inputLimits } =
      buildModelsJson({
        providers: {
          p: {
            api: 'anthropic-messages',
            upstream_base_url: 'https://x.invalid',
            api_key_env: 'X',
            auth: { header: 'x-api-key' },
            models: [
              { id: 'sees', vision: true },
              { id: 'plain', vision: false },
            ],
          },
        },
      }).providers.p?.models[0] ?? {};
    expect(input).toEqual(['text', 'image']);
    const resize = inputLimits?.images.resize;
    for (const value of [resize?.maxWidth, resize?.maxHeight, resize?.maxBytes]) {
      expect(Number.isInteger(value) && (value ?? 0) >= 1).toBe(true);
    }
    // pi sends a chat's earlier images again with every request: several must fit in one body.
    expect((resize?.maxBytes ?? Number.POSITIVE_INFINITY) * 8).toBeLessThan(
      loadConfig({}).maxRequestBodyBytes,
    );
    const plain = buildModelsJson({
      providers: {
        p: {
          api: 'anthropic-messages',
          upstream_base_url: 'https://x.invalid',
          api_key_env: 'X',
          auth: { header: 'x-api-key' },
          models: [{ id: 'plain', vision: false }],
        },
      },
    }).providers.p?.models[0];
    expect(plain).not.toHaveProperty('input');
    expect(plain).not.toHaveProperty('inputLimits');
  });

  it('never leaks upstream_base_url, api_key_env, or auth into the output', async () => {
    const providersFile = await loadProvidersFile(EXAMPLE_YAML);
    const modelsJson = buildModelsJson(providersFile);
    const serialized = JSON.stringify(modelsJson);
    expect(serialized).not.toContain('api_key_env');
    expect(serialized).not.toContain('upstream_base_url');
    expect(serialized).not.toContain('example-openai-compatible.invalid');
  });

  it('respects a custom host/port/env-var-name', () => {
    const modelsJson = buildModelsJson(
      {
        providers: {
          p: {
            api: 'openai-responses',
            upstream_base_url: 'https://x.invalid',
            api_key_env: 'X',
            auth: { header: 'authorization', scheme: 'Bearer' },
            models: [{ id: 'm' }],
          },
        },
      },
      { llmProxyHost: 'custom-host', llmProxyPort: 9999, capabilityHandleEnvVar: 'MY_HANDLE' },
    );
    expect(modelsJson.providers.p?.baseUrl).toBe('http://custom-host:9999/p/v1');
    expect(modelsJson.providers.p?.apiKey).toBe('$MY_HANDLE');
  });
});

describe('generateModelsJson', () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('reads the example yaml and writes a valid models.json file', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'nexttime-gen-models-json-test-'));
    const outFile = path.join(dir, 'models.json');

    const result = await generateModelsJson({
      providersFile: EXAMPLE_YAML,
      outFile,
      llmProxyPort: 8082,
    });

    const written = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(written).toEqual(result);
    expect(Object.keys(written.providers)).toEqual(['example-openai', 'example-anthropic']);
  });
});
