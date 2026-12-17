import { HANDOFF_JUDGMENT_DELAY_MS, type ReadTaskHandoffResult } from '../task/index.js';

/**
 * application/goal/continuation: what the advancer does with a step's attempt that completed with
 * a clear effect, given its handoff (legacy 967 stage 3, wave W3-2;
 * docs/tool-result-and-budget-design-2026-11-27.md §4.6 「目标里的步骤」).
 *
 * The kernel's judgment decides (application/task/handoff.ts), never the report: an attempt whose
 * report listed `unfinished` is continued only when the kernel judged it stopped near its token
 * budget. A continuation is the step's next attempt — a fresh run on the step's input that reads
 * the attempt's handoff (`tasks.continued_from`, `get_task`'s `continuationOf`) — and it counts
 * against the step's `maxAttempts` and against `task.max_continuations` along its chain. It does
 * not go through the step's acceptance: the attempt it continues is not the step's result.
 *
 * An attempt that is not continued is the step's result as it is: delivered (an honest wrap-up,
 * with what is left listed), or — when its step asks for an `output` and the handoff left it out —
 * counted as an attempt without an accepted result (`contract_violation`), like one that never
 * reported.
 *
 * W3-3b: an attempt that continues another is judged on what it did beside the attempts of its
 * chain before it, as a top-level segment is (application/task/progress.ts): the same `unfinished`
 * list as the attempt it continues (`same_unfinished`), or no gate call and no observed Fact the
 * chain had not made before (`no_progress`), ends the chain — after the step's limits, which are
 * read first. Either says the Worker is going round, so the advancer does not take it as an honest
 * wrap-up: whatever becomes of the step, the goal waits for a person ({@link chainStalled}).
 */

/** How long the advancer waits for a handoff's judgment before it gives up on it and does not
 *  continue: the outbox retries a failed judgment, and this bounds how long a step waits on it. Not
 *  continuing is the bounded side (the work is delivered as it is). */
export const HANDOFF_JUDGMENT_OVERDUE_MS = 5 * 60_000;

/** How soon the advancer looks again at a judgment that is due and not written yet. */
export const HANDOFF_PENDING_RECHECK_MS = 2_000;

/** Why an attempt that handed off is not continued. */
export type NotContinuedReason =
  | 'not_near'
  | 'attempts'
  | 'continuations'
  | 'judgment_overdue'
  | 'same_unfinished'
  | 'no_progress';

/** W3-3b: the reasons that say the chain went round rather than ran out — the goal waits for a
 *  person on them, whether or not the attempt's result is taken as the step's. */
export function chainStalled(reason: NotContinuedReason | null): boolean {
  return reason === 'same_unfinished' || reason === 'no_progress';
}

export type StepContinuationDecision =
  /** The attempt's result is the step's, as before (its acceptance, if any, follows). */
  | { readonly kind: 'deliver'; readonly notContinued: NotContinuedReason | null }
  /** The step asks for an `output` the attempt left out, and it is not continued. */
  | { readonly kind: 'no_output'; readonly notContinued: NotContinuedReason | null }
  /** The step's next attempt continues this one. */
  | { readonly kind: 'continue' }
  /** The handoff waits for its judgment: look again at `until`. */
  | { readonly kind: 'wait'; readonly until: number };

export interface StepContinuationInput {
  readonly handoff: ReadTaskHandoffResult;
  readonly hasOutputSchema: boolean;
  readonly hasOutput: boolean;
  /** The step's attempts so far, this one included. */
  readonly attemptCount: number;
  readonly maxAttempts: number;
  /** How many continuations led to this attempt along its chain (0 for one that continues none). */
  readonly continuationsSoFar: number;
  /** `task.max_continuations`. */
  readonly maxContinuations: number;
  /** W3-3b, for an attempt that continues another (false otherwise): it handed off the same
   *  `unfinished` items as that attempt, and it made no progress over its chain
   *  (application/task/progress.ts). */
  readonly sameUnfinished: boolean;
  readonly noProgress: boolean;
  readonly now: number;
}

export function decideStepContinuation(input: StepContinuationInput): StepContinuationDecision {
  const asItIs = (notContinued: NotContinuedReason | null): StepContinuationDecision =>
    input.hasOutputSchema && !input.hasOutput
      ? { kind: 'no_output', notContinued }
      : { kind: 'deliver', notContinued };
  const { handoff } = input;
  if (handoff.state === 'none') return asItIs(null);
  if (handoff.state === 'pending') {
    const reported = handoff.reportedAt.getTime();
    if (input.now >= reported + HANDOFF_JUDGMENT_OVERDUE_MS) return asItIs('judgment_overdue');
    const due = reported + HANDOFF_JUDGMENT_DELAY_MS + 1_000;
    return {
      kind: 'wait',
      until: input.now < due ? due : input.now + HANDOFF_PENDING_RECHECK_MS,
    };
  }
  if (!handoff.judgment.nearLine) return asItIs('not_near');
  if (input.attemptCount >= input.maxAttempts) return asItIs('attempts');
  if (input.continuationsSoFar >= input.maxContinuations) return asItIs('continuations');
  if (input.sameUnfinished) return asItIs('same_unfinished');
  if (input.noProgress) return asItIs('no_progress');
  return { kind: 'continue' };
}
