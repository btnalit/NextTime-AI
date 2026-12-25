import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettingsManager } from '@earendil-works/pi-coding-agent';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  compactionReserveTokens,
  compactAtTokens as lineFor,
} from '@nexttime/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compactionOverrides, writePiSettings } from './pi-settings.js';

/** `models.json` as llm-proxy writes it, cut down to what is read here. */
function modelsJson(...models: Record<string, unknown>[]): string {
  return JSON.stringify({ providers: { acme: { api: 'openai-completions', models } } });
}

/** A model with the line llm-proxy would give it. */
function model(id: string, contextWindow: number, line?: number) {
  return { id, contextWindow, maxTokens: 1024, compactAtTokens: lineFor(contextWindow, line) };
}

describe('the settings in the image, as pi reads them', () => {
  it.each(['pi-settings.json', 'pi-settings-read-only.json'])('%s', (file) => {
    const path = join(import.meta.dirname, '../../../deploy/worker-runtime', file);
    const settings = SettingsManager.inMemory(JSON.parse(readFileSync(path, 'utf8')));
    expect(settings.getDefaultProjectTrust()).toBe('never');
    // pi's default (1.5.1) lets it call the model on its own between two runs.
    expect(settings.getCacheWarmingMode()).toBe('off');
  });
});

describe('compactionOverrides', () => {
  it('puts pi’s threshold on the line models.json gives', () => {
    const overrides = compactionOverrides(
      modelsJson(model('long', 1_000_000), model('vendor/short', 32_000)),
    );
    expect(overrides).toEqual({
      'acme/long': { reserveTokens: 400_000 },
      'acme/vendor/short': { reserveTokens: 8_000 },
    });
  });

  it('gives a model with the default context window what pi does on its own', () => {
    const { reserveTokens } = SettingsManager.inMemory({}).getCompactionSettings();
    expect(compactionOverrides(modelsJson(model('m', DEFAULT_CONTEXT_WINDOW_TOKENS)))).toEqual({
      'acme/m': { reserveTokens },
    });
  });

  it.each([8_193, 16_001, 32_767, 65_535, 65_537, 131_071, 1_048_575])(
    'writes values pi takes for a context window of %i',
    (contextWindow) => {
      const settings = SettingsManager.inMemory({
        compaction: { modelOverrides: compactionOverrides(modelsJson(model('m', contextWindow))) },
      });
      const asked = settings.getCompactionSettings({ provider: 'acme', id: 'm' } as never);
      expect(asked.reserveTokens).toBe(
        compactionReserveTokens(contextWindow) + over(contextWindow),
      );
    },
  );

  it.each([
    ['no line (an llm-proxy from before)', { id: 'm', contextWindow: 200_000 }],
    ['no context window', { id: 'm', compactAtTokens: 100_000 }],
    ['a line at the window', { id: 'm', contextWindow: 100_000, compactAtTokens: 100_000 }],
    ['a fraction', { id: 'm', contextWindow: 100_000, compactAtTokens: 50_000.5 }],
    ['a string', { id: 'm', contextWindow: '100000', compactAtTokens: 50_000 }],
    ['no id', { contextWindow: 100_000, compactAtTokens: 50_000 }],
  ])('leaves a model with %s to pi’s defaults', (_what, entry) => {
    expect(compactionOverrides(modelsJson(entry))).toEqual({});
  });

  it.each(['', '{', 'null', '[]', '{"providers":[]}', '{"providers":{"acme":{"models":{}}}}'])(
    'reads nothing from %j',
    (text) => {
      expect(compactionOverrides(text)).toEqual({});
    },
  );
});

/** How much further from the window than the reserve the default line of 600,000 is. */
function over(contextWindow: number): number {
  return Math.max(0, contextWindow - compactionReserveTokens(contextWindow) - 600_000);
}

describe('writePiSettings', () => {
  let dir: string;
  const path = (name: string) => join(dir, name);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pi-settings-'));
    writeFileSync(path('image.json'), '{"defaultTools":["read"],"compaction":{"enabled":true}}\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds the lines to the image’s settings and changes nothing else', () => {
    writeFileSync(path('models.json'), modelsJson(model('m', 1_000_000, 200_000)));
    expect(writePiSettings(path('image.json'), path('models.json'), path('out.json'))).toBe(1);
    expect(JSON.parse(readFileSync(path('out.json'), 'utf8'))).toEqual({
      defaultTools: ['read'],
      compaction: {
        enabled: true,
        modelOverrides: { 'acme/m': { reserveTokens: 800_000 } },
      },
    });
  });

  it.each(['a models.json without lines', 'no models.json'])(
    'copies the image’s settings as they are for %s',
    (what) => {
      if (what !== 'no models.json') writeFileSync(path('models.json'), modelsJson({ id: 'm' }));
      expect(writePiSettings(path('image.json'), path('models.json'), path('out.json'))).toBe(0);
      expect(readFileSync(path('out.json'), 'utf8')).toBe(readFileSync(path('image.json'), 'utf8'));
    },
  );

  it('fails without the image’s settings', () => {
    writeFileSync(path('models.json'), modelsJson(model('m', 1_000_000)));
    expect(() =>
      writePiSettings(path('missing.json'), path('models.json'), path('out.json')),
    ).toThrow(/ENOENT/);
  });
});
