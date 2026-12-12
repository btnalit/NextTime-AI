import { describe, expect, it } from 'vitest';
import { CACHE_READ_PERMILLE, countedTokens, usedTokens } from './token-budget.js';

/**
 * token-budget (legacy 967 stage 2, `docs/tool-result-and-budget-design-2026-11-27.md` §4.3): what
 * a model call used is the four counts in full; what it counts toward a token budget takes a cache
 * re-read at a weight, rounded up per call. One function for every caller: the kernel when it
 * stores a usage record, the platform extension's own running count.
 */

describe('usedTokens', () => {
  it('adds the four counts in full, a missing cache count as 0', () => {
    expect(usedTokens({ inputTokens: 100, outputTokens: 50 })).toBe(150);
    expect(
      usedTokens({
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 1000,
        cacheWriteTokens: 7,
      }),
    ).toBe(1157);
    expect(
      usedTokens({
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: null,
        cacheWriteTokens: null,
      }),
    ).toBe(3);
  });
});

describe('countedTokens', () => {
  it('counts a cache re-read at one tenth by default (V1)', () => {
    expect(CACHE_READ_PERMILLE).toBe(100);
    expect(
      countedTokens({
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 1000,
        cacheWriteTokens: 7,
      }),
    ).toBe(257);
  });

  it('counts everything else in full: without a cache re-read it is what the call used', () => {
    for (const usage of [
      { inputTokens: 0, outputTokens: 0 },
      { inputTokens: 120, outputTokens: 0 },
      { inputTokens: 3, outputTokens: 9, cacheWriteTokens: 4000 },
      { inputTokens: 3, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: null },
    ]) {
      expect(countedTokens(usage)).toBe(usedTokens(usage));
    }
  });

  it('rounds the re-read part up, per call, in whole numbers (no floating point drift)', () => {
    // 30 × 0.1 is 3.0000000000000004 in floating point: rounded up that would be 4.
    expect(countedTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 30 })).toBe(3);
    expect(countedTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1 })).toBe(1);
    expect(countedTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 10 })).toBe(1);
    expect(countedTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 11 })).toBe(2);
    expect(countedTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 999_999 })).toBe(
      100_000,
    );
    for (let read = 0; read <= 5000; read += 1) {
      expect(countedTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: read })).toBe(
        Math.floor((read + 9) / 10),
      );
    }
  });

  it('stays exact at the largest count a usage record may carry, and past it', () => {
    expect(countedTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1e12 })).toBe(1e11);
    const read = Number.MAX_SAFE_INTEGER; // 9007199254740991
    expect(countedTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: read }, 1)).toBe(
      9007199254741,
    );
    expect(countedTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: read }, 1000)).toBe(
      read,
    );
  });

  it('takes the weight in thousandths: 0 leaves re-reads out, 1000 counts them in full', () => {
    const usage = { inputTokens: 10, outputTokens: 20, cacheReadTokens: 1234, cacheWriteTokens: 5 };
    expect(countedTokens(usage, 0)).toBe(35);
    expect(countedTokens(usage, 1000)).toBe(usedTokens(usage));
    expect(countedTokens(usage, 250)).toBe(35 + 309);
  });

  it('is never below the new tokens nor above what the call used (the llm_usage CHECK)', () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let i = 0; i < 2000; i += 1) {
      const usage = {
        inputTokens: next() % 100_000,
        outputTokens: next() % 10_000,
        cacheReadTokens: next() % 1_000_000,
        cacheWriteTokens: next() % 50_000,
      };
      const permille = next() % 1001;
      const counted = countedTokens(usage, permille);
      expect(counted).toBeGreaterThanOrEqual(
        usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens,
      );
      expect(counted).toBeLessThanOrEqual(usedTokens(usage));
    }
  });

  it('refuses a count or a weight it cannot count exactly', () => {
    const bad = [
      { inputTokens: -1, outputTokens: 0 },
      { inputTokens: 1.5, outputTokens: 0 },
      { inputTokens: 0, outputTokens: Number.NaN },
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: Number.POSITIVE_INFINITY },
      { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 2 ** 53 },
    ];
    for (const usage of bad) {
      expect(() => countedTokens(usage)).toThrow(RangeError);
      expect(() => usedTokens(usage)).toThrow(RangeError);
    }
    const usage = { inputTokens: 1, outputTokens: 1 };
    for (const permille of [-1, 1001, 0.5, Number.NaN]) {
      expect(() => countedTokens(usage, permille)).toThrow(RangeError);
    }
  });
});
