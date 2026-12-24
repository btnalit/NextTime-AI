import { effectiveModelLimits } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import {
  emptyLimit,
  modelLimitsText,
  readCompactAt,
  readModelLimits,
  tokensOrNull,
} from './provider-limits.js';

const zh: Translate = (zhText) => zhText;

describe('lib/provider-limits', () => {
  it.each([
    ['128000', 128_000],
    [' 128,000 ', 128_000],
    ['128，000', 128_000],
    ['200K', 200_000],
    ['1M', 1_000_000],
    ['1.5m', 1_500_000],
    ['', null],
    ['   ', null],
  ])('reads %j as a number of tokens', (text, tokens) => {
    const { contextWindow } = readModelLimits({ contextWindow: text, outputLimit: '' }, zh);
    expect(contextWindow.kind).toBe(tokens === null ? 'none' : 'set');
    expect(tokensOrNull(contextWindow)).toBe(tokens);
  });

  it.each(['12', '-128000', '1e6', '128 thousand', '1G', '0', '200000000'])(
    'refuses %j',
    (text) => {
      const reading = readModelLimits({ contextWindow: text, outputLimit: text }, zh);
      expect(reading.contextWindow.kind).toBe('invalid');
    },
  );

  it('takes no compaction line an agent could not work under', () => {
    expect(readCompactAt('31999', zh).kind).toBe('invalid');
    expect(readCompactAt('32K', zh)).toEqual({ kind: 'set', tokens: 32_000 });
  });

  it('names the platform’s cap only where it applies', () => {
    const reported = (outputLimitTokens?: number) =>
      effectiveModelLimits({}, outputLimitTokens === undefined ? {} : { outputLimitTokens });
    const empty = (tokens?: number) => emptyLimit('outputLimit', reported(tokens), zh);
    expect(empty(128_000)).toEqual({
      tokens: '32,768',
      hint: '供应商返回 128,000，留空时平台最多用 32,768；要更多就填在这里。',
    });
    expect(empty(8_192)).toEqual({ tokens: '8,192', hint: '供应商返回 8,192，留空就用它。' });
    expect(empty()).toEqual({
      tokens: '16,384',
      hint: '没有从供应商读到，留空就按 16,384 算。',
    });
    expect(modelLimitsText(reported(128_000), zh)).toContain('32,768（平台上限）');
    expect(modelLimitsText(reported(8_192), zh)).toContain('8,192（供应商返回）');
  });

  it('what an empty field means does not depend on what is typed into it', () => {
    const typed = effectiveModelLimits(
      { contextWindowTokens: 64_000 },
      { contextWindowTokens: 200_000 },
    );
    expect(emptyLimit('contextWindow', typed, zh).tokens).toBe('200,000');
  });
});
