import { describe, expect, it } from 'vitest';
import { effectiveModelLimits } from './effective-model-limits.js';

describe('effectiveModelLimits', () => {
  const read = { contextWindowTokens: 200_000, outputLimitTokens: 128_000 };

  it('takes the administrator’s number, then the provider’s, then the default', () => {
    expect(effectiveModelLimits({ contextWindowTokens: 64_000 }, read).contextWindow).toEqual({
      tokens: 64_000,
      source: 'administrator',
      reportedTokens: 200_000,
    });
    expect(effectiveModelLimits({}, read).contextWindow).toEqual({
      tokens: 200_000,
      source: 'provider',
      reportedTokens: 200_000,
    });
    expect(effectiveModelLimits()).toEqual({
      contextWindow: { tokens: 128_000, source: 'default', reportedTokens: null },
      outputLimit: { tokens: 16_384, source: 'default', reportedTokens: null },
      effectiveCompactAtTokens: 128_000 - 16_384,
    });
  });

  it('caps an output limit the provider gave, not one the administrator set', () => {
    expect(effectiveModelLimits({}, read).outputLimit.tokens).toBe(32_768);
    expect(effectiveModelLimits({ outputLimitTokens: 64_000 }, read).outputLimit.tokens).toBe(
      64_000,
    );
  });

  it('compacts at the line, or before the context window ends', () => {
    const at = (window: number, line?: number) =>
      effectiveModelLimits({ contextWindowTokens: window }, {}, line).effectiveCompactAtTokens;
    expect(at(1_000_000)).toBe(600_000);
    expect(at(1_000_000, 40_000)).toBe(40_000);
    expect(at(200_000)).toBe(200_000 - 16_384);
    expect(at(32_000)).toBe(24_000);
  });
});
