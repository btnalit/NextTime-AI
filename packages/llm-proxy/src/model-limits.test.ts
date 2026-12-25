import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MODEL_LIMITS_FILE_NAME,
  ModelLimitsStore,
  NO_PROVIDER_LIMITS,
  modelLimitsInEffect,
} from './model-limits.js';
import { ProviderStoreError } from './provider-store.js';

const UPSTREAM = 'https://acme.example.invalid';

describe('modelLimitsInEffect', () => {
  const limits = (set: object, reported: object, compactAtTokens?: number) =>
    modelLimitsInEffect('m', {
      set: new Map([['m', set]]),
      reported: new Map([['m', reported]]),
      ...(compactAtTokens === undefined ? {} : { compactAtTokens }),
    });

  it('nobody said anything: what pi took for every model before', () => {
    expect(modelLimitsInEffect('m')).toEqual({
      contextWindow: { tokens: 128_000, source: 'default', reportedTokens: null },
      outputLimit: { tokens: 16_384, source: 'default', reportedTokens: null },
      effectiveCompactAtTokens: 128_000 - 16_384,
    });
  });

  it.each([
    // window, line asked for, line in effect
    [1_000_000, undefined, 600_000],
    [1_000_000, 40_000, 40_000],
    [1_000_000, 2_000_000, 1_000_000 - 16_384],
    [200_000, undefined, 200_000 - 16_384],
    [65_536, undefined, 65_536 - 16_384],
    // Too small for pi's own reserve: a quarter is kept free, a whole number.
    [32_000, undefined, 24_000],
    [8_193, undefined, 8_193 - 2_048],
  ])('a window of %d with a line of %s compacts at %d', (window, line, expected) => {
    expect(limits({}, { contextWindowTokens: window }, line).effectiveCompactAtTokens).toBe(
      expected,
    );
  });
});

describe('ModelLimitsStore', () => {
  let dir: string;
  let file: string;
  let lines: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nexttime-model-limits-'));
    file = join(dir, MODEL_LIMITS_FILE_NAME);
    lines = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function open(): Promise<ModelLimitsStore> {
    const store = new ModelLimitsStore(file, (line) => lines.push(line));
    await store.load();
    return store;
  }

  it('keeps both sides over a restart, neither replacing the other', async () => {
    const store = await open();
    await store.configure('acme', UPSTREAM, {
      compactAtTokens: 300_000,
      set: new Map([['m', { contextWindowTokens: 200_000 }]]),
    });
    expect(
      await store.report('acme', `${UPSTREAM}/`, new Map([['m', { outputLimitTokens: 8_192 }]])),
    ).toBe(true);
    await store.configure('acme', UPSTREAM, { set: new Map([['m', {}]]) });
    const again = (await open()).get('acme', UPSTREAM);
    expect(again.compactAtTokens).toBeUndefined();
    expect(again.set).toEqual(new Map());
    expect(again.reported).toEqual(new Map([['m', { outputLimitTokens: 8_192 }]]));
    expect(lines).toEqual([]);
  });

  it('an entry is for one upstream', async () => {
    const store = await open();
    await store.report('acme', UPSTREAM, new Map([['m', { contextWindowTokens: 200_000 }]]));
    expect(store.get('acme', 'https://elsewhere.example.invalid')).toBe(NO_PROVIDER_LIMITS);
  });

  it('a late answer of the upstream before does not touch what was set for the new one', async () => {
    const store = await open();
    const set = new Map([['m', { contextWindowTokens: 200_000 }]]);
    await store.configure('acme', 'https://new.example.invalid', { set });
    expect(
      await store.report('acme', UPSTREAM, new Map([['m', { contextWindowTokens: 9_000 }]])),
    ).toBe(false);
    expect(store.get('acme', 'https://new.example.invalid').set).toEqual(set);
  });

  it('says whether an answer is news', async () => {
    const store = await open();
    const reported = new Map([['m', { contextWindowTokens: 200_000 }]]);
    expect(await store.report('acme', UPSTREAM, reported)).toBe(true);
    expect(await store.report('acme', UPSTREAM, reported)).toBe(false);
    expect(await store.report('acme', UPSTREAM, new Map())).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).providers).toEqual({});
  });

  it('model and provider ids are data: a name of Object.prototype is only a name', async () => {
    const store = await open();
    expect(store.get('constructor', UPSTREAM)).toBe(NO_PROVIDER_LIMITS);
    const reported = new Map([['__proto__', { contextWindowTokens: 200_000 }]]);
    await store.report('acme', UPSTREAM, reported);
    const read = (await open()).get('acme', UPSTREAM);
    expect(read.reported).toEqual(reported);
    expect(modelLimitsInEffect('toString', read).contextWindow.source).toBe('default');
  });

  it.each([
    ['not json', 'invalid_json'],
    ['{"version":2,"providers":{}}', 'invalid_shape'],
    [
      `{"version":1,"providers":{"acme":{"upstream":"${UPSTREAM}","set":[{"id":1}],"reported":[]}}}`,
      'invalid_shape',
    ],
  ])('a file it cannot use is said once and read as empty: %s', async (content, reason) => {
    writeFileSync(file, content);
    const store = await open();
    expect(store.get('acme', UPSTREAM)).toBe(NO_PROVIDER_LIMITS);
    expect(lines.map((line) => JSON.parse(line).reason)).toEqual([reason]);
  });

  it('a number out of the range it has now is not set, which is said, and everything else stays', async () => {
    const other = { upstream: UPSTREAM, set: [{ id: 'n', context_window_tokens: 9_000 }] };
    const acme = {
      upstream: UPSTREAM,
      compact_at_tokens: 39_999,
      set: [{ id: 'm', context_window_tokens: 1.5, output_limit_tokens: 8_192 }],
    };
    const providers = { acme: { ...acme, reported: [] }, other: { ...other, reported: [] } };
    writeFileSync(file, JSON.stringify({ version: 1, providers }));
    const store = await open();
    expect(store.get('acme', UPSTREAM).compactAtTokens).toBeUndefined();
    expect(store.get('acme', UPSTREAM).set).toEqual(new Map([['m', { outputLimitTokens: 8_192 }]]));
    expect(lines.map((line) => JSON.parse(line).numbers)).toEqual([
      ['acme compact_at_tokens', 'acme set m context_window_tokens'],
    ]);
    // The next write is of the whole file.
    await store.report('acme', UPSTREAM, new Map([['m', { contextWindowTokens: 200_000 }]]));
    expect((await open()).get('other', UPSTREAM).set).toEqual(
      new Map([['n', { contextWindowTokens: 9_000 }]]),
    );
  });

  it('a file that cannot be written leaves the values as they were', async () => {
    const store = new ModelLimitsStore(join(dir, 'missing', MODEL_LIMITS_FILE_NAME), () => {});
    await expect(
      store.configure('acme', UPSTREAM, { compactAtTokens: 300_000, set: new Map() }),
    ).rejects.toThrow(ProviderStoreError);
    expect(store.get('acme', UPSTREAM)).toBe(NO_PROVIDER_LIMITS);
  });
});
