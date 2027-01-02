import { canonicalJson } from '@nexttime/gatekeeper-base';
import type { GoalPlan } from '@nexttime/shared';

/**
 * application/goal/approval-step-changes (GO19a-1,
 * docs/procedure-steps-in-goals-design-2026-12-22.md §9.8): what a revision does to the checkpoints
 * of the plan in force. A person's revision may do any of it, and its audit record says so
 * (`revise.ts`); the goal planner's is then a major one, the requester's to decide
 * (`revision-class.ts`) — a no is never got round on the platform's own word.
 *
 * Getting round one need not touch it: a step that waited for a checkpoint, directly or through
 * others, and that the revision takes out or no longer makes wait for it, was held back by it and is
 * not any more — unless the checkpoint has been passed, or the step itself has ended.
 */

export interface ApprovalStepChanges {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
  /** The steps of the plan in force that stop waiting for a checkpoint it keeps. */
  readonly released: readonly string[];
}

/** What `candidate`, as a revision of `base`, does to its checkpoints. `ended`: whether the step of
 *  `base` under a key has ended. */
export function approvalStepChanges(
  base: GoalPlan,
  candidate: GoalPlan,
  ended: (stepKey: string) => boolean,
): ApprovalStepChanges {
  const before = new Map(base.steps.map((step) => [step.key, step]));
  const after = new Map(candidate.steps.map((step) => [step.key, step]));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const step of candidate.steps) {
    if (step.kind === 'approval' && before.get(step.key)?.kind !== 'approval') added.push(step.key);
  }
  const kept = new Set<string>();
  for (const step of base.steps) {
    if (step.kind !== 'approval') continue;
    const now = after.get(step.key);
    if (now?.kind !== 'approval') removed.push(step.key);
    else if (canonicalJson(now) !== canonicalJson(step)) changed.push(step.key);
    if (now?.kind === 'approval' && !ended(step.key)) kept.add(step.key);
  }
  const waitedFor = waitsFor(base);
  const waitsNow = waitsFor(candidate);
  const released = base.steps
    .filter((step) => !ended(step.key))
    .filter((step) =>
      [...waitedFor(step.key)].some((key) => kept.has(key) && !waitsNow(step.key).has(key)),
    )
    .map((step) => step.key);
  return { added, changed, removed, released };
}

export function changesApprovalSteps(changes: ApprovalStepChanges): boolean {
  return Object.values(changes).some((keys) => keys.length > 0);
}

/** Every step a step of `plan` waits for, directly or through others; none for a key it does not
 *  have. A validated plan has no cycle (`parsePlan`). */
export function waitsFor(plan: GoalPlan): (stepKey: string) => ReadonlySet<string> {
  const steps = new Map(plan.steps.map((step) => [step.key, step]));
  const known = new Map<string, ReadonlySet<string>>();
  const all = (stepKey: string): ReadonlySet<string> => {
    const found = known.get(stepKey);
    if (found) return found;
    const direct = steps.get(stepKey)?.dependsOn ?? [];
    const keys = new Set(direct.flatMap((key) => [key, ...all(key)]));
    known.set(stepKey, keys);
    return keys;
  };
  return all;
}
