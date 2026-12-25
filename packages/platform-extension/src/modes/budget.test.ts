import { BUDGET_HINT_CALLS, countedTokens } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  BUDGET_HINT_TEXT,
  BudgetTracker,
  HINT_CALLS,
  chargedTokens,
  compactionEstimate,
} from './budget.js';

/** pi's `Usage` for one call. */
function usage(input: number, output: number, cacheRead = 0, cacheWrite = 0) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

describe('chargedTokens (what the kernel counts against a Task’s budget for one call)', () => {
  it('counts a cache re-read at the weight get_task gives, new tokens in full, as the kernel stores it (legacy 967 stage 2)', () => {
    // 100 + 20 + 400 new, 3000 re-read at one tenth.
    expect(chargedTokens(usage(100, 20, 3000, 400), 100)).toBe(820);
    // The weight of a kernel that counts in full: the four counts.
    expect(chargedTokens(usage(100, 20, 3000, 400), 1000)).toBe(3520);
    // A re-read rounds up per call, as countedTokens does.
    expect(chargedTokens(usage(0, 0, 1), 100)).toBe(1);
  });

  it('reads a missing, negative or non-numeric count as 0, a fraction rounded up, and anything not an object as no usage', () => {
    expect(
      chargedTokens({ input: 10, output: -5, cacheRead: Number.NaN, cacheWrite: '9' }, 100),
    ).toBe(10);
    expect(chargedTokens({ input: 10.2, output: 0 }, 100)).toBe(11);
    expect(chargedTokens({ input: Number.MAX_VALUE, output: 1 }, 100)).toBe(1e12 + 1);
    expect(chargedTokens(undefined, 100)).toBe(0);
    expect(chargedTokens([1, 2], 100)).toBe(0);
  });
});

describe('compactionEstimate (a compaction pi reports no usage for)', () => {
  it('is the context before compaction plus the summary call’s output cap', () => {
    expect(
      compactionEstimate({
        tokensBefore: 150_000,
        isSplitTurn: false,
        messagesToSummarize: [{}],
        turnPrefixMessages: [],
        settings: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 20_000 },
      }),
    ).toBe(158_000);
  });

  it('counts two calls for a split turn that also summarizes history, one when only the turn prefix is', () => {
    const split = {
      tokensBefore: 1000,
      isSplitTurn: true,
      turnPrefixMessages: [{}],
      settings: { reserveTokens: 1000 },
    };
    expect(compactionEstimate({ ...split, messagesToSummarize: [{}] })).toBe(2 * 1800);
    expect(compactionEstimate({ ...split, messagesToSummarize: [] })).toBe(1800);
  });

  it('caps the summary at the model’s own output limit (legacy 1193)', () => {
    const early = { tokensBefore: 600_000, settings: { reserveTokens: 400_000 } };
    expect(compactionEstimate(early, 16_384)).toBe(616_384);
    // A reserve that allows less still counts as before, and so does a model that says nothing.
    expect(compactionEstimate({ ...early, settings: { reserveTokens: 10_000 } }, 16_384)).toBe(
      608_000,
    );
    expect(compactionEstimate(early)).toBe(920_000);
  });

  it('takes pi’s default reserve when the settings carry none', () => {
    expect(compactionEstimate({ tokensBefore: 0 })).toBe(Math.floor(0.8 * 16_384));
    expect(compactionEstimate(undefined)).toBe(0);
  });
});

describe('BudgetTracker', () => {
  it('gives no notice without a budget, or when get_task’s numbers cannot be read', () => {
    for (const task of [
      { tokenBudget: null, tokensUsed: 0 },
      { tokenBudget: 1000 },
      { tokenBudget: 1000, tokensUsed: -1 },
      { tokenBudget: 0, tokensUsed: 0 },
      { tokenBudget: '1000', tokensUsed: 0 },
      {},
    ]) {
      const tracker = new BudgetTracker();
      tracker.start(task);
      tracker.recordCall(usage(5000, 5000));
      expect(tracker.shouldHint()).toBe(false);
      expect(tracker.limit).toBeUndefined();
    }
    const unread = new BudgetTracker();
    unread.recordCall(usage(5000, 5000));
    expect(unread.shouldHint()).toBe(false);
  });

  it(`starts from the kernel’s count and gives the notice once less than ${HINT_CALLS} times the last call’s charge is left`, () => {
    const tracker = new BudgetTracker();
    tracker.start({ tokenBudget: 10_000, tokensUsed: 4000 });
    expect(tracker.shouldHint()).toBe(false);
    tracker.recordCall(usage(500, 100, 400, 0)); // 1000: 5000 left, 3 × 1000 = 3000
    expect(tracker.charged).toBe(5000);
    expect(tracker.shouldHint()).toBe(false);
    tracker.recordCall(usage(500, 100, 1200, 200)); // 2000: 3000 left, 3 × 2000 = 6000
    expect(tracker.charged).toBe(7000);
    expect(tracker.shouldHint()).toBe(true);
  });

  it('is exactly at the line: left equal to three calls is still no notice', () => {
    const tracker = new BudgetTracker();
    tracker.start({ tokenBudget: 4000, tokensUsed: 0 });
    tracker.recordCall(usage(1000, 0));
    expect(tracker.shouldHint()).toBe(false);
    tracker.recordCall(usage(0, 1));
    // The last call that carried usage sets the size: 1 token now, so 2999 left is plenty.
    expect(tracker.shouldHint()).toBe(false);
  });

  it('keeps the notice on once given, whatever is counted after', () => {
    const tracker = new BudgetTracker();
    tracker.start({ tokenBudget: 1000, tokensUsed: 900 });
    tracker.recordCall(usage(50, 0));
    expect(tracker.shouldHint()).toBe(true);
    tracker.recordCall(usage(1, 0));
    expect(tracker.shouldHint()).toBe(true);
  });

  it('gives the notice when the kernel’s count is already at the budget, before any call of this run', () => {
    const tracker = new BudgetTracker();
    tracker.start({ tokenBudget: 1000, tokensUsed: 1000 });
    expect(tracker.shouldHint()).toBe(true);
  });

  it('a call without usage (an error, an abort) adds nothing and leaves the last call’s size as it was', () => {
    const tracker = new BudgetTracker();
    tracker.start({ tokenBudget: 10_000, tokensUsed: 0 });
    tracker.recordCall(usage(2000, 0));
    tracker.recordCall(usage(0, 0));
    expect(tracker.charged).toBe(2000);
    tracker.recordCall(usage(1000, 0)); // 7000 left; the size is 1000 now
    expect(tracker.shouldHint()).toBe(false);
  });

  it('counts calls made before get_task was read on top of the kernel’s count (an earlier notice, never a later one)', () => {
    const tracker = new BudgetTracker();
    tracker.recordCall(usage(1000, 0));
    tracker.start({ tokenBudget: 5000, tokensUsed: 1000 });
    expect(tracker.charged).toBe(2000);
  });

  it('counts a compaction by its usage when pi has it, by the estimate when it has none or fails', () => {
    const preparation = { tokensBefore: 5000, settings: { reserveTokens: 1000 } };
    const withUsage = new BudgetTracker();
    withUsage.start({ tokenBudget: 1_000_000, tokensUsed: 0 });
    withUsage.compactionStarting(preparation);
    withUsage.compactionEnded(usage(4000, 300));
    expect(withUsage.charged).toBe(4300);

    const without = new BudgetTracker();
    without.start({ tokenBudget: 1_000_000, tokensUsed: 0 });
    without.compactionStarting(preparation);
    without.compactionEnded(undefined);
    expect(without.charged).toBe(5800);
    without.compactionStarting(preparation);
    without.compactionEnded(usage(0, 0));
    expect(without.charged).toBe(11_600);

    const failed = new BudgetTracker();
    failed.start({ tokenBudget: 1_000_000, tokensUsed: 0 });
    failed.compactionStarting(preparation);
    failed.compactionFailed();
    expect(failed.charged).toBe(5800);
    // A failure pi reports with no compaction started (nothing to compact) adds nothing.
    failed.compactionFailed();
    expect(failed.charged).toBe(5800);
  });

  it('counts a compaction’s usage at the weight get_task gives, as it does a model call (legacy 967 stage 2)', () => {
    const tracker = new BudgetTracker();
    tracker.start({
      tokenBudget: 1_000_000,
      tokensUsed: 0,
      tokensCounted: 0,
      cacheReadPermille: 100,
    });
    tracker.compactionStarting({ tokensBefore: 50_000, settings: { reserveTokens: 1000 } });
    // The summarizing call re-reads the whole context: 400 + 300 new, 40,000 re-read at one tenth.
    tracker.compactionEnded(usage(400, 300, 40_000));
    expect(tracker.charged).toBe(4700);
  });

  it('a compaction is not the size of the next call: the notice still goes by the last model call', () => {
    const tracker = new BudgetTracker();
    tracker.start({ tokenBudget: 100_000, tokensUsed: 0 });
    tracker.recordCall(usage(1000, 0));
    tracker.compactionStarting({ tokensBefore: 50_000, settings: { reserveTokens: 1000 } });
    tracker.compactionEnded(undefined);
    // 100,000 − 51,800 = 48,200 left; three calls of 1000 fit.
    expect(tracker.shouldHint()).toBe(false);
  });

  it('starts from what the kernel counted and counts this run’s calls at the weight get_task gives (legacy 967 stage 2)', () => {
    const tracker = new BudgetTracker();
    // The Task used 9000, of which it counted 4000 against its budget.
    tracker.start({
      tokenBudget: 10_000,
      tokensUsed: 9000,
      tokensCounted: 4000,
      cacheReadPermille: 100,
    });
    expect(tracker.charged).toBe(4000);
    // 100 + 50 new, 6000 re-read at one tenth: 750.
    tracker.recordCall(usage(100, 50, 6000));
    expect(tracker.charged).toBe(4750);
    expect(tracker.shouldHint()).toBe(false);
    // 5250 left is less than three calls of 1750: the notice.
    tracker.recordCall(usage(1000, 150, 6000));
    expect(tracker.charged).toBe(6500);
    expect(tracker.shouldHint()).toBe(true);
  });

  it('counts in full, from tokensUsed, when get_task gives no counted amount or weight it can read (a kernel before stage 2)', () => {
    for (const task of [
      { tokenBudget: 10_000, tokensUsed: 4000 },
      { tokenBudget: 10_000, tokensUsed: 4000, tokensCounted: 1000 },
      { tokenBudget: 10_000, tokensUsed: 4000, cacheReadPermille: 100 },
      { tokenBudget: 10_000, tokensUsed: 4000, tokensCounted: 1000, cacheReadPermille: 1001 },
      { tokenBudget: 10_000, tokensUsed: 4000, tokensCounted: -1, cacheReadPermille: 100 },
      { tokenBudget: 10_000, tokensUsed: 4000, tokensCounted: 1000, cacheReadPermille: '100' },
    ]) {
      const tracker = new BudgetTracker();
      tracker.start(task);
      tracker.recordCall(usage(100, 50, 6000));
      expect(tracker.charged).toBe(4000 + 6150);
      expect(tracker.shouldHint()).toBe(true);
    }
  });

  it('counts a cache-warming refresh as the kernel counts the replay on a warm cache: the cached prompt re-read at get_task’s weight, the uncached input in full, one output token', () => {
    // A kernel before stage 2 counts everything in full, so the replay is the whole prompt.
    const tracker = new BudgetTracker();
    tracker.start({ tokenBudget: 100_000, tokensUsed: 0 });
    tracker.warmingRefresh();
    expect(tracker.charged).toBe(1);
    tracker.recordCall(usage(100, 50, 3000, 200));
    tracker.warmingRefresh();
    expect(tracker.charged).toBe(1 + 3350 + 3301);
    // At the kernel's weight the call counts 650, and so does its replay as llm-proxy reports it:
    // what the call read from the cache and what it wrote there are both read back (3200 at a
    // tenth), the input after the cache mark is sent again (100), and one token comes out.
    const counted = new BudgetTracker();
    counted.start({
      tokenBudget: 100_000,
      tokensUsed: 0,
      tokensCounted: 0,
      cacheReadPermille: 100,
    });
    counted.recordCall(usage(100, 50, 3000, 200));
    counted.warmingRefresh();
    expect(counted.charged).toBe(
      650 +
        countedTokens(
          { inputTokens: 100, outputTokens: 1, cacheReadTokens: 3200, cacheWriteTokens: 0 },
          100,
        ),
    );
    expect(counted.charged).toBe(650 + 421);
  });

  it('gives its notice on what the kernel counts, refreshes included: a run with refreshes is not told to wrap up early (pi seat on #1789)', () => {
    // A 400k budget, a conversation that grows by 6k a call, a refresh after every fourth call
    // (a long tool call): the kernel counts each call and each replay from llm-proxy's usage.
    const tracker = new BudgetTracker();
    tracker.start({
      tokenBudget: 400_000,
      tokensUsed: 0,
      tokensCounted: 0,
      cacheReadPermille: 100,
    });
    let kernelCount = 0;
    let context = 4_000;
    let notice: { readonly left: number; readonly last: number } | undefined;
    let lastCharge = 0;
    for (let call = 1; call <= 400 && notice === undefined; call += 1) {
      if (tracker.shouldHint()) {
        notice = { left: 400_000 - kernelCount, last: lastCharge };
        break;
      }
      const used = usage(500, 800, context, 6_000);
      tracker.recordCall(used);
      lastCharge = countedTokens(
        { inputTokens: 500, outputTokens: 800, cacheReadTokens: context, cacheWriteTokens: 6_000 },
        100,
      );
      kernelCount += lastCharge;
      context += 6_000;
      if (call % 4 === 0) {
        tracker.warmingRefresh();
        kernelCount += countedTokens(
          { inputTokens: 500, outputTokens: 1, cacheReadTokens: context, cacheWriteTokens: 0 },
          100,
        );
      }
      expect(tracker.charged, `after call ${call}`).toBe(kernelCount);
    }
    // The notice came, and on the kernel's own numbers: less than three of the last call left.
    expect(notice).toBeDefined();
    expect(notice?.left).toBeLessThan(BUDGET_HINT_CALLS * (notice?.last ?? 0));
  });

  it('the notice is one fixed text that names report_result and unfinished and carries no number', () => {
    expect(BUDGET_HINT_TEXT).toContain('report_result');
    // Legacy 967 stage 3 (W3-1): what is still to do goes in the handoff field, not findings.
    expect(BUDGET_HINT_TEXT).toContain('unfinished');
    // W3-3d (W3-2 review, pi seat): whoever continues the work reads only the report.
    expect(BUDGET_HINT_TEXT).toContain('findings');
    expect(BUDGET_HINT_TEXT).not.toMatch(/\d/);
  });

  it('gives the notice at the multiple the kernel’s near-line judgment is set against', () => {
    expect(HINT_CALLS).toBe(BUDGET_HINT_CALLS);
  });
});
