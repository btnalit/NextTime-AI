import { describe, expect, it } from 'vitest';
import type { ReadTaskHandoffResult, TaskHandoffJudgment } from '../task/index.js';
import {
  HANDOFF_JUDGMENT_OVERDUE_MS,
  HANDOFF_PENDING_RECHECK_MS,
  type StepContinuationInput,
  chainStalled,
  decideStepContinuation,
} from './continuation.js';

/**
 * application/goal/continuation (legacy 967 stage 3, W3-2; docs/tool-result-and-budget-design-
 * 2026-11-27.md §4.6 「目标里的步骤」): what the advancer does with an attempt that completed with
 * a clear effect, given its handoff. The kernel's judgment decides, never the report: a report
 * with `unfinished` that is judged not near is delivered as it is.
 */

const reportedAt = new Date('2026-12-12T10:00:00.000Z');
const judgment = (nearLine: boolean): TaskHandoffJudgment => ({
  taskId: 't1',
  workerRunId: 'r1',
  reportedAt,
  judgedAt: new Date(reportedAt.getTime() + 10_000),
  tokenBudget: 100_000,
  tokensCounted: nearLine ? 90_000 : 10_000,
  recentCounted: [2_000],
  shareThresholdPermille: 300,
  recentMultiple: 6,
  nearLine,
  reason: nearLine ? 'budget_share' : 'not_near',
});
const judged = (nearLine: boolean): ReadTaskHandoffResult => ({
  state: 'judged',
  judgment: judgment(nearLine),
});

const base: StepContinuationInput = {
  handoff: judged(true),
  hasOutputSchema: false,
  hasOutput: false,
  attemptCount: 1,
  maxAttempts: 3,
  continuationsSoFar: 0,
  maxContinuations: 3,
  sameUnfinished: false,
  noProgress: false,
  now: reportedAt.getTime() + 20_000,
};

describe('decideStepContinuation', () => {
  it('continues an attempt judged near its budget, under both limits', () => {
    expect(decideStepContinuation(base)).toEqual({ kind: 'continue' });
    expect(decideStepContinuation({ ...base, hasOutputSchema: true })).toEqual({
      kind: 'continue',
    });
    // A handoff that also carries an output is still continued: the output was not the end.
    expect(decideStepContinuation({ ...base, hasOutputSchema: true, hasOutput: true })).toEqual({
      kind: 'continue',
    });
  });

  it('delivers an attempt with no handoff, as before', () => {
    expect(decideStepContinuation({ ...base, handoff: { state: 'none' } })).toEqual({
      kind: 'deliver',
      notContinued: null,
    });
    expect(
      decideStepContinuation({
        ...base,
        handoff: { state: 'none' },
        hasOutputSchema: true,
        hasOutput: true,
      }),
    ).toEqual({ kind: 'deliver', notContinued: null });
  });

  it('delivers a handoff judged not near: the report is not the reason to continue', () => {
    expect(decideStepContinuation({ ...base, handoff: judged(false) })).toEqual({
      kind: 'deliver',
      notContinued: 'not_near',
    });
  });

  it('counts a continuation against the step’s attempts: the last attempt is not continued', () => {
    expect(decideStepContinuation({ ...base, attemptCount: 3, maxAttempts: 3 })).toEqual({
      kind: 'deliver',
      notContinued: 'attempts',
    });
    expect(decideStepContinuation({ ...base, attemptCount: 2, maxAttempts: 3 })).toEqual({
      kind: 'continue',
    });
  });

  it('stops at task.max_continuations along the chain; 0 turns continuation off', () => {
    expect(
      decideStepContinuation({
        ...base,
        attemptCount: 3,
        maxAttempts: 5,
        continuationsSoFar: 2,
        maxContinuations: 2,
      }),
    ).toEqual({ kind: 'deliver', notContinued: 'continuations' });
    expect(decideStepContinuation({ ...base, maxContinuations: 0 })).toEqual({
      kind: 'deliver',
      notContinued: 'continuations',
    });
    expect(decideStepContinuation({ ...base, continuationsSoFar: 1, maxContinuations: 2 })).toEqual(
      { kind: 'continue' },
    );
  });

  it('W3-3b: ends a chain that goes round — the same unfinished list as the attempt before, or no progress over the chain — after the step’s limits', () => {
    const spinning = { ...base, attemptCount: 2, continuationsSoFar: 1 };
    expect(decideStepContinuation({ ...spinning, sameUnfinished: true })).toEqual({
      kind: 'deliver',
      notContinued: 'same_unfinished',
    });
    expect(decideStepContinuation({ ...spinning, noProgress: true })).toEqual({
      kind: 'deliver',
      notContinued: 'no_progress',
    });
    // The report's list is read first: it can only stop a chain early.
    expect(decideStepContinuation({ ...spinning, sameUnfinished: true, noProgress: true })).toEqual(
      { kind: 'deliver', notContinued: 'same_unfinished' },
    );
    // The step's limits before either.
    expect(decideStepContinuation({ ...spinning, noProgress: true, maxAttempts: 2 })).toEqual({
      kind: 'deliver',
      notContinued: 'attempts',
    });
    expect(decideStepContinuation({ ...spinning, noProgress: true, maxContinuations: 1 })).toEqual({
      kind: 'deliver',
      notContinued: 'continuations',
    });
    // A handoff judged not near is delivered whatever the chain did.
    expect(
      decideStepContinuation({ ...spinning, handoff: judged(false), noProgress: true }),
    ).toEqual({ kind: 'deliver', notContinued: 'not_near' });
    // Without the output its step asks for.
    expect(
      decideStepContinuation({ ...spinning, hasOutputSchema: true, noProgress: true }),
    ).toEqual({ kind: 'no_output', notContinued: 'no_progress' });
    expect(chainStalled('no_progress')).toBe(true);
    expect(chainStalled('same_unfinished')).toBe(true);
    for (const reason of [
      'not_near',
      'attempts',
      'continuations',
      'judgment_overdue',
      null,
    ] as const) {
      expect(chainStalled(reason)).toBe(false);
    }
  });

  it('counts an attempt that handed off without the output its step asks for, and was not continued, as without a result', () => {
    for (const [input, why] of [
      [{ handoff: judged(false) }, 'not_near'],
      [{ attemptCount: 3 }, 'attempts'],
      [{ maxContinuations: 0 }, 'continuations'],
      [{ handoff: { state: 'none' } as const }, null],
    ] as const) {
      expect(decideStepContinuation({ ...base, hasOutputSchema: true, ...input })).toEqual({
        kind: 'no_output',
        notContinued: why,
      });
    }
    // With an output it is delivered whatever the judgment.
    expect(
      decideStepContinuation({
        ...base,
        handoff: judged(false),
        hasOutputSchema: true,
        hasOutput: true,
      }),
    ).toEqual({ kind: 'deliver', notContinued: 'not_near' });
  });

  it('waits for a pending judgment: first until its delay has passed, then a short re-check', () => {
    const pending: ReadTaskHandoffResult = { state: 'pending', reportedAt };
    // Reported a second ago: not before the judgment is due (10 s), plus a second.
    expect(
      decideStepContinuation({ ...base, handoff: pending, now: reportedAt.getTime() + 1_000 }),
    ).toEqual({ kind: 'wait', until: reportedAt.getTime() + 11_000 });
    // Due and not judged yet: look again shortly.
    const late = reportedAt.getTime() + 30_000;
    expect(decideStepContinuation({ ...base, handoff: pending, now: late })).toEqual({
      kind: 'wait',
      until: late + HANDOFF_PENDING_RECHECK_MS,
    });
  });

  it('stops waiting for a judgment that never came, and does not continue: the bounded side', () => {
    const pending: ReadTaskHandoffResult = { state: 'pending', reportedAt };
    const overdue = reportedAt.getTime() + HANDOFF_JUDGMENT_OVERDUE_MS;
    expect(decideStepContinuation({ ...base, handoff: pending, now: overdue })).toEqual({
      kind: 'deliver',
      notContinued: 'judgment_overdue',
    });
    expect(
      decideStepContinuation({ ...base, handoff: pending, now: overdue, hasOutputSchema: true }),
    ).toEqual({ kind: 'no_output', notContinued: 'judgment_overdue' });
    expect(decideStepContinuation({ ...base, handoff: pending, now: overdue - 1 }).kind).toBe(
      'wait',
    );
  });
});
