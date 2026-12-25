import {
  type GoalDeliverable,
  type GoalDetailWire,
  type OutputSchema,
  namesASecretField,
  visibleText,
} from '@nexttime/shared';
import { redactSensitive } from './format.js';
import { type StepView, goalSteps, stableJson } from './goals.js';
import type { Translate } from './i18n.js';

/**
 * lib/goal-deliverable (A3, docs/plan-2026-12-23.md §5.1): the text a goal hands its requester to
 * read, as its plan declares it — which step's which output field. The console never guesses one
 * from a field's name: a plan that declares none has none.
 */
export type DeliverableView = {
  readonly declared: GoalDeliverable;
  readonly step: StepView | null;
} & (
  | { readonly state: 'ready'; readonly text: string }
  /** The step ended with the field there and nothing in it. */
  | { readonly state: 'empty' }
  /** The step has not ended, and the goal may still get to it. */
  | { readonly state: 'waiting' }
  /** The step ended without handing it over; the step says why. */
  | { readonly state: 'none' }
  /** The goal ended — rejected, cancelled, given up — before the step was done: no step failed it. */
  | { readonly state: 'unfinished' }
);

const ENDED_GOAL: ReadonlySet<string> = new Set(['completed', 'cancelling', 'cancelled', 'failed']);
const ENDED_WITHOUT_OUTPUT: ReadonlySet<string> = new Set(['failed', 'skipped']);

/** The deliverable the goal's plan in force declares, and where it stands — `null` when it declares
 *  none. The text is the page's own copy of the step's output, masked as every read is. */
export function goalDeliverable(goal: GoalDetailWire): DeliverableView | null {
  const declared = goal.planRevision.plan.deliverable;
  if (declared === undefined) return null;
  const step = goalSteps(goal).current.find((view) => view.key === declared.step) ?? null;
  const run = step?.run ?? null;
  if (run?.status === 'succeeded' && run.output !== null) {
    const output = redactSensitive(run.output) as Record<string, unknown>;
    // The field by its own name, dots and all — it is not a path.
    const text = Object.hasOwn(output, declared.field) ? output[declared.field] : undefined;
    if (typeof text === 'string') {
      return text.trim() === ''
        ? { declared, step, state: 'empty' }
        : { declared, step, state: 'ready', text };
    }
    return { declared, step, state: 'none' };
  }
  if (run && ENDED_WITHOUT_OUTPUT.has(run.status)) return { declared, step, state: 'none' };
  return { declared, step, state: ENDED_GOAL.has(goal.status) ? 'unfinished' : 'waiting' };
}

/** The fields of a step's declared output that may be the goal's deliverable, by the kernel's rule
 *  (`plan.ts` `deliverableProblems`): at the top, text alone, required, not named like a secret nor
 *  with a character nobody sees. */
export function deliverableFields(schema: OutputSchema | undefined): readonly string[] {
  if (schema === undefined) return [];
  return Object.entries(schema.properties ?? {}).flatMap(([field, property]) => {
    const types = [property.type ?? []].flat();
    return types.length === 1 &&
      types[0] === 'string' &&
      (schema.required ?? []).includes(field) &&
      !namesASecretField(field) &&
      visibleText(field) === field
      ? [field]
      : [];
  });
}

/** 「步骤「report」的 markdown」 — a declared deliverable, in words. */
export function deliverableName(declared: GoalDeliverable, t: Translate): string {
  const step = visibleText(declared.step);
  const field = visibleText(declared.field);
  return t(`步骤「${step}」的 ${field}`, `${field} of step ${step}`);
}

/** What a revision changed about the deliverable, as one line — `null` when it is the same. */
export function deliverableChange(
  before: { readonly deliverable?: GoalDeliverable },
  after: { readonly deliverable?: GoalDeliverable },
  t: Translate,
): string | null {
  if (stableJson(before.deliverable ?? null) === stableJson(after.deliverable ?? null)) return null;
  if (after.deliverable === undefined) {
    return t('不再声明交付物', 'It no longer names a deliverable');
  }
  const next = deliverableName(after.deliverable, t);
  return before.deliverable === undefined
    ? t(`交付物定为${next}`, `The deliverable is now ${next}`)
    : t(
        `交付物从${deliverableName(before.deliverable, t)} 改为${next}`,
        `The deliverable changes from ${deliverableName(before.deliverable, t)} to ${next}`,
      );
}
