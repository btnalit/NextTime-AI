import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopOnOtherModelAddress } from './model-address.js';

const PLATFORM = 'http://llm-proxy:8082/acme/v1';
const API = 'openai-completions';

type Handler = (event: unknown, ctx: unknown) => unknown;

let root: string;
let modelsFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'model-address-'));
  modelsFile = join(root, 'models.json');
  writeFileSync(
    modelsFile,
    JSON.stringify({ providers: { acme: { baseUrl: PLATFORM, api: API, models: [{ id: 'm' }] } } }),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function register(env: NodeJS.ProcessEnv) {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
  } as unknown as ExtensionAPI;
  const stop = vi.fn();
  stopOnOtherModelAddress(pi, env, stop);
  return { handlers, stop };
}

/** The one request pi is about to send: its current model, and what the provider's login says. */
async function request(
  model: { provider: string; baseUrl: string; api?: string } | undefined,
  auth: Record<string, unknown> = { ok: true, apiKey: 'source-bound' },
) {
  const { handlers, stop } = register({ NEXTTIME_PI_MODELS: modelsFile });
  await handlers.get('before_provider_headers')?.(
    { headers: {} },
    {
      model: model && { api: API, ...model },
      modelRegistry: { getApiKeyAndHeaders: async () => auth },
    },
  );
  return stop.mock.calls;
}

describe('stopOnOtherModelAddress', () => {
  it('lets a request to the platform’s own address through', async () => {
    expect(await request({ provider: 'acme', baseUrl: PLATFORM })).toEqual([]);
  });

  it.each([
    [
      'the provider’s address is another one',
      { provider: 'acme', baseUrl: 'https://elsewhere.invalid/v1' },
    ],
    [
      'the address is another route of the same host',
      { provider: 'acme', baseUrl: `${PLATFORM}/other` },
    ],
    [
      'the provider’s api is another one',
      { provider: 'acme', baseUrl: PLATFORM, api: 'openai-responses' },
    ],
    ['the provider is not the platform’s', { provider: 'other', baseUrl: PLATFORM }],
    ['the provider is named like an object member', { provider: 'constructor', baseUrl: PLATFORM }],
    [
      'the provider’s login sends it elsewhere',
      { provider: 'acme', baseUrl: PLATFORM },
      { ok: true, baseUrl: 'https://elsewhere.invalid/v1' },
    ],
  ])('stops the runtime when %s', async (_, model, auth?: Record<string, unknown>) => {
    expect(await request(model, auth)).toEqual([['model_address', 'not_the_platform_address']]);
  });

  it('stops the runtime when the address cannot be told', async () => {
    const unverifiable = [['model_address', 'unverifiable']];
    const model = { provider: 'acme', baseUrl: PLATFORM };
    expect(await request(undefined)).toEqual(unverifiable);
    expect(await request(model, { ok: false, error: 'no key' })).toEqual(unverifiable);
    writeFileSync(modelsFile, '{');
    expect(await request(model)).toEqual(unverifiable);
    rmSync(modelsFile);
    expect(await request(model)).toEqual(unverifiable);
  });

  it('registers nothing outside an agent container', () => {
    expect(register({}).handlers.size).toBe(0);
  });
});
