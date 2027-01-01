import type { EvalRunSummaryWire, EvalRunWire, EvalTrialWire } from '@nexttime/shared';

/**
 * lib/eval-compare (console batch 14d, design 2026-12-24 §11.3 row 5): what differs between two
 * 试跑 of one case row. No React, no capability calls (`components/evaluation/CompareTrials` does
 * those). The case row is the same for both, so its assertions are the same list, read by index.
 */

export type AssertionOutcome = EvalTrialWire['assertions'][number]['outcome'];

/** `better` / `worse`: it holds in the later run and did not in the earlier, and the reverse.
 *  `changed`: another way of not holding. `null`: one of the two was not scored. */
export type OutcomeChange = 'same' | 'better' | 'worse' | 'changed' | null;

export interface AssertionComparison {
  readonly index: number;
  readonly earlier: AssertionOutcome | null;
  readonly later: AssertionOutcome | null;
  readonly change: OutcomeChange;
}

export function outcomeChange(
  earlier: AssertionOutcome | null,
  later: AssertionOutcome | null,
): OutcomeChange {
  if (earlier === null || later === null) return null;
  if (earlier === later) return 'same';
  if (later === 'satisfied') return 'better';
  if (earlier === 'satisfied') return 'worse';
  return 'changed';
}

export function compareAssertions(
  count: number,
  earlier: EvalTrialWire,
  later: EvalTrialWire,
): AssertionComparison[] {
  const outcomes = (trial: EvalTrialWire) =>
    new Map(trial.assertions.map((result) => [result.index, result.outcome]));
  const before = outcomes(earlier);
  const after = outcomes(later);
  return Array.from({ length: count }, (_, index) => {
    const a = before.get(index) ?? null;
    const b = after.get(index) ?? null;
    return { index, earlier: a, later: b, change: outcomeChange(a, b) };
  });
}

/** The position of the first fixture call the two made differently (another gate, operation,
 *  parameters or answer), or `null` when they made the same calls. */
export function firstDifferentCall(earlier: EvalTrialWire, later: EvalTrialWire): number | null {
  const key = (call: EvalTrialWire['calls'][number] | undefined) =>
    call === undefined
      ? null
      : JSON.stringify([
          call.gatekeeperId,
          call.operation,
          sorted(call.params),
          call.ruleIndex,
          call.answer,
        ]);
  const length = Math.max(earlier.calls.length, later.calls.length);
  for (let i = 0; i < length; i += 1) {
    if (key(earlier.calls[i]) !== key(later.calls[i])) return i;
  }
  return null;
}

/** A value with every object's keys in order, so two written in another order compare equal. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, inner]) => [key, sorted(inner)]),
  );
}

/** What besides the Worker's own behaviour differed, so a changed outcome is not read as the
 *  Worker's doing: the Worker version, the suite version, and what the Worker ran in (`null` when
 *  either run did not say). */
export function runDifferences(
  earlier: EvalRunWire,
  later: EvalRunWire,
): {
  readonly workerVersion: boolean;
  readonly suiteVersion: boolean;
  readonly environment: boolean | null;
} {
  const a = earlier.trials[0]?.environmentDigest ?? null;
  const b = later.trials[0]?.environmentDigest ?? null;
  return {
    workerVersion:
      earlier.workerDefinition.id !== later.workerDefinition.id ||
      earlier.workerDefinition.version !== later.workerDefinition.version,
    suiteVersion: earlier.suiteVersion !== later.suiteVersion,
    environment: a === null || b === null ? null : a !== b,
  };
}

/** The runs that can be compared: every trial of theirs has ended. */
export function endedRuns(runs: readonly EvalRunSummaryWire[]): EvalRunSummaryWire[] {
  return runs.filter((run) => run.status !== 'running' && run.running === 0 && run.queued === 0);
}
