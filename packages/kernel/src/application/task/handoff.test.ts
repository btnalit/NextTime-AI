import { BUDGET_HINT_CALLS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  NEAR_LINE_RECENT_CALLS,
  NEAR_LINE_RECENT_MULTIPLE,
  NEAR_LINE_SHARE_PERMILLE,
  judgeNearLine,
} from './handoff.js';

/**
 * Legacy 967 stage 3, W3-1 (`docs/tool-result-and-budget-design-2026-11-27.md` §4.6 「到线由内核判」):
 * the kernel judges from its own counts whether a Task that reported a handoff stopped near its
 * token budget. The property the design asks for: a report made after the platform extension's
 * notice is always judged near the line, on the settled numbers, including when the last calls'
 * usage arrives in a later batch and when a compaction happened after the notice.
 */

describe('judgeNearLine', () => {
  it('is near the line when less than 30% of the budget is left, whatever the calls cost', () => {
    expect(NEAR_LINE_SHARE_PERMILLE).toBe(300);
    expect(
      judgeNearLine({ tokenBudget: 100_000, tokensCounted: 70_001, recentCounted: [1] }),
    ).toEqual({ nearLine: true, reason: 'budget_share' });
    // Exactly 30% left is not less than 30%; the recent calls decide.
    expect(
      judgeNearLine({ tokenBudget: 100_000, tokensCounted: 70_000, recentCounted: [1] }),
    ).toEqual({ nearLine: false, reason: 'not_near' });
    // Past the budget (usage counted after the report) is near.
    expect(
      judgeNearLine({ tokenBudget: 100_000, tokensCounted: 100_500, recentCounted: [] }),
    ).toEqual({ nearLine: true, reason: 'budget_share' });
  });

  it('is near the line when what is left is less than six times the largest of the run’s last three calls', () => {
    expect(NEAR_LINE_RECENT_CALLS).toBe(3);
    expect(NEAR_LINE_RECENT_MULTIPLE).toBe(6);
    // 50,000 left; the largest of the last three is 9,000: 54,000 > 50,000.
    expect(
      judgeNearLine({
        tokenBudget: 100_000,
        tokensCounted: 50_000,
        recentCounted: [2_000, 9_000, 4_000],
      }),
    ).toEqual({ nearLine: true, reason: 'recent_calls' });
    // The largest, not the last: the last to arrive may be an earlier, smaller call.
    expect(
      judgeNearLine({
        tokenBudget: 100_000,
        tokensCounted: 50_000,
        recentCounted: [9_000, 2_000, 4_000],
      }),
    ).toEqual({ nearLine: true, reason: 'recent_calls' });
    // The third latest is read too.
    expect(
      judgeNearLine({
        tokenBudget: 100_000,
        tokensCounted: 50_000,
        recentCounted: [2_000, 4_000, 9_000],
      }),
    ).toEqual({ nearLine: true, reason: 'recent_calls' });
    // 6 × 8,000 = 48,000 < 50,000.
    expect(
      judgeNearLine({ tokenBudget: 100_000, tokensCounted: 50_000, recentCounted: [8_000, 2_000] }),
    ).toEqual({ nearLine: false, reason: 'not_near' });
    // Only the last three count: a fourth, larger call further back is not read.
    expect(
      judgeNearLine({
        tokenBudget: 100_000,
        tokensCounted: 50_000,
        recentCounted: [1_000, 1_000, 1_000, 40_000],
      }),
    ).toEqual({ nearLine: false, reason: 'not_near' });
  });

  it('is never near the line without a budget, nor with no calls and most of it left', () => {
    expect(
      judgeNearLine({ tokenBudget: null, tokensCounted: 10_000_000, recentCounted: [1] }),
    ).toEqual({ nearLine: false, reason: 'no_budget' });
    expect(judgeNearLine({ tokenBudget: 100_000, tokensCounted: 0, recentCounted: [] })).toEqual({
      nearLine: false,
      reason: 'not_near',
    });
  });

  it('stays exact at budgets far past what floating point multiplies exactly', () => {
    const tokenBudget = 3_000_000_000_000_000;
    // Exactly 30% left: not less than 30%.
    expect(
      judgeNearLine({
        tokenBudget,
        tokensCounted: tokenBudget - 900_000_000_000_000,
        recentCounted: [],
      }),
    ).toEqual({ nearLine: false, reason: 'not_near' });
    expect(
      judgeNearLine({
        tokenBudget,
        tokensCounted: tokenBudget - 900_000_000_000_000 + 1,
        recentCounted: [],
      }),
    ).toEqual({ nearLine: true, reason: 'budget_share' });
  });

  it('is set against the extension’s notice: its multiple is at least twice the notice’s', () => {
    expect(NEAR_LINE_RECENT_MULTIPLE).toBeGreaterThanOrEqual(2 * BUDGET_HINT_CALLS);
  });
});

/** A small seeded generator (mulberry32), so a failing case can be replayed from its seed. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimulatedRun {
  readonly tokenBudget: number;
  /** Every model call's counted amount, in the order it started; the last is the reporting call. */
  readonly calls: readonly number[];
  /** What the kernel had counted for the Task before this run. */
  readonly startingCount: number;
}

/**
 * How the run ends once the notice is in:
 * - `report`: the call that carries the notice reports;
 * - `compaction`: pi compacts the conversation right after the notice, and the report comes in the
 *   first call after it, on the shortened context;
 * - `extra-call-and-compaction`: the model makes one more working call before it reports, and a
 *   compaction runs between that call and the report. The call that set the notice off is then no
 *   longer among the run's latest three, which is where the kernel's multiple needs its margin
 *   over the extension's.
 */
type WrapUp = 'report' | 'compaction' | 'extra-call-and-compaction';

/**
 * One Worker run as the extension sees it, on the counts the kernel settles on: before each model
 * call it checks whether the budget left is less than `BUDGET_HINT_CALLS` times its last call's
 * charge (`BudgetTracker`, packages/platform-extension/src/modes/budget.ts); once it is, the next
 * call carries the notice. A working call, the reporting one included, re-reads the conversation
 * so far, much of it from the cache, which counts one tenth, so its charge varies between a tenth
 * of its context and all of it; a compaction reads the whole context afresh and writes a summary.
 * Returns undefined for a run the kernel's hard stop ends before the report (no handoff to
 * judge).
 */
function simulateRun(next: () => number, wrapUp: WrapUp): SimulatedRun | undefined {
  const tokenBudget = 20_000 + Math.floor(next() * 2_000_000);
  const startingCount = Math.floor(next() * 0.6 * tokenBudget);
  const system = 2_000 + Math.floor(next() * 20_000);
  const growth = 200 + Math.floor(next() * 20_000);
  const calls: number[] = [];
  let counted = startingCount;
  let context = system;
  let last = 0;
  const call = (charge: number): boolean => {
    calls.push(charge);
    counted += charge;
    return counted < tokenBudget;
  };
  const working = () =>
    Math.max(1, Math.floor(context * (0.1 + next() * 0.9)) + Math.floor(next() * 3_000));
  for (let i = 0; i < 500; i += 1) {
    const left = tokenBudget - counted;
    if (left < BUDGET_HINT_CALLS * last) {
      if (wrapUp === 'extra-call-and-compaction') {
        if (!call(working())) return undefined;
        context += growth;
      }
      if (wrapUp === 'report') {
        // The reporting call re-reads the conversation like any working call.
        if (!call(working())) return undefined;
        return { tokenBudget, calls, startingCount };
      }
      // The compaction's prompt is not the conversation's, so it reads the whole context afresh.
      if (!call(context + Math.floor(next() * 13_000))) return undefined;
      // The reporting call: the summary, read afresh, and a short answer.
      context = system + Math.floor(next() * 4_000);
      if (!call(context + 100 + Math.floor(next() * 2_000))) return undefined;
      return { tokenBudget, calls, startingCount };
    }
    const charge = working();
    if (!call(charge)) return undefined;
    last = charge;
    context += growth + Math.floor(next() * growth);
  }
  return undefined;
}

describe('judgeNearLine — a report after the extension’s notice is always near the line', () => {
  for (const wrapUp of ['report', 'compaction', 'extra-call-and-compaction'] as const) {
    it(`over many generated runs, ending with ${wrapUp}`, () => {
      let judged = 0;
      for (let seed = 1; seed <= 5_000; seed += 1) {
        const run = simulateRun(generator(seed), wrapUp);
        if (!run) continue;
        judged += 1;
        const tokensCounted = run.startingCount + run.calls.reduce((sum, call) => sum + call, 0);
        // The run's latest calls first, as the kernel reads them (`started_at desc`).
        const recentCounted = [...run.calls].reverse().slice(0, NEAR_LINE_RECENT_CALLS);
        const verdict = judgeNearLine({
          tokenBudget: run.tokenBudget,
          tokensCounted,
          recentCounted,
        });
        expect(verdict.nearLine, `seed ${seed}`).toBe(true);
      }
      // The generator has to produce enough runs that reach the notice for this to mean anything.
      expect(judged).toBeGreaterThan(1_000);
    });
  }
});
