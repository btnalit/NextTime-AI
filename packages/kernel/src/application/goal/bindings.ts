import { isDeepStrictEqual } from 'node:util';
import {
  type BindingUnavailableReason,
  type PlanHint,
  type StepBinding,
  type UnavailableBinding,
  type WorkerPlanStep,
  maskSecretFields,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  findSuspectedSecrets,
  redactedPathsIn,
  shownFreeText,
} from '../../governance/redaction/index.js';
import { selectPath } from '../../substrate/epistemic/index.js';
import { readStepAttemptOutput } from '../task/index.js';
import type { StepRunRow } from './types.js';

/**
 * application/goal/bindings (S11 GO5d-1; plan §4.5 "步骤之间的数据交接"): the input an attempt of a
 * step starts with — the plan entry's `input` with the values its `bindings` take put in, each from
 * the output the step it names reported with its accepted result (`report_task_result` held that
 * output to the step's `outputSchema`; the Task keeps it in `result.output`). The plan checked
 * the bindings when it was accepted (`plan.ts` `bindingProblems`): each names a step this one
 * depends on, so that step has succeeded or was skipped before this one is ready.
 *
 * Read from the database at the start of every attempt, never from a Worker's message: what an
 * attempt starts with is what the kernel accepted, and a rework (`advance.ts`) binds the same
 * values again. A binding that finds no value — the step it takes from was skipped, or reported no
 * output, or its path selects nothing (JMESPath's `null`) — stops the attempt from starting; so
 * does a value that the credential review counts where it would sit in the input (the call-argument
 * rule a written input is held to when the plan is accepted, `refusePlanCredentials`; a value
 * redacted when its step reported it included), and a value that comes from a field of the output
 * named for a credential (legacy 192, `takesFromSecretField`: where it would sit in the input, only
 * the name it is given there is left to judge by). The advancer then pauses the run for a person
 * (`needs_decision`), naming the binding and never the value: the step's Worker would otherwise
 * start without its input, or carry a credential no plan may. Legacy 1216: a read of the paused
 * run says so to the requester ({@link planBindingHints}).
 */

export type AssembledInput =
  | { readonly kind: 'ready'; readonly input: unknown }
  /** Why the attempt cannot start — the pause's detail, naming the binding, never a value. */
  | { readonly kind: 'blocked'; readonly detail: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A binding as a pause names it: `bindings[0] (input.host from step "a", hosts[0])`. */
function described(step: WorkerPlanStep, binding: StepBinding, index: number): string {
  return `step ${step.key}: bindings[${index}] (input.${binding.to} from step ${binding.from}, ${binding.path})`;
}

/**
 * Whether what `path` selects of `output` comes from a field named for a credential (legacy 192):
 * the same path over a copy with every such field masked (`maskSecretFields`, what a read of the
 * output hides) selects something else. Judged by the value and not by the names in the path, so a
 * path that names no field on its way (`values(db)`, `db.*`) is judged alike, and one that only
 * passes near one (`users[?hasPassword].name`) is not refused.
 */
function takesFromSecretField(output: unknown, path: string, selected: unknown): boolean {
  const masked = selectPath(maskSecretFields(output), path);
  return !masked.found || !isDeepStrictEqual(masked.value, selected);
}

/** `target` with `value` at the dotted `to`, the objects on the way made (or copied) as needed.
 *  Own properties only, so no field name reaches a prototype (the plan refuses the reserved ones
 *  as well). Also how a plan made from a Procedure puts its parameters in (`from-procedure.ts`). */
export function placeAt(
  target: Record<string, unknown>,
  to: readonly string[],
  value: unknown,
): Record<string, unknown> {
  const [field, ...rest] = to as [string, ...string[]];
  const inner = Object.hasOwn(target, field) ? target[field] : undefined;
  const placed = rest.length === 0 ? value : placeAt(isRecord(inner) ? inner : {}, rest, value);
  const copy: Record<string, unknown> = { ...target };
  Object.defineProperty(copy, field, {
    value: placed,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return copy;
}

/** What one binding gives: the value, or why there is none — `reason` is `null` while the step it
 *  takes from has not ended with a result yet, which says nothing about the binding. */
type TakenValue =
  | { readonly kind: 'value'; readonly value: unknown }
  | {
      readonly kind: 'none';
      readonly reason: BindingUnavailableReason | null;
      readonly why: string;
    };

type OutputOf = (step: StepRunRow) => ReturnType<typeof readStepAttemptOutput>;

/** The accepted output of a step's current attempt, read once per step however many bindings take
 *  from it. */
function outputsRead(client: PoolClient, workspaceId: string): OutputOf {
  const read = new Map<string, ReturnType<OutputOf>>();
  return (step) => {
    const output =
      read.get(step.id) ?? readStepAttemptOutput(client, workspaceId, step.id, step.attemptCount);
    read.set(step.id, output);
    return output;
  };
}

async function takeValue(
  outputOf: OutputOf,
  binding: StepBinding,
  steps: readonly StepRunRow[],
): Promise<TakenValue> {
  const none = (reason: BindingUnavailableReason | null, why: string): TakenValue => ({
    kind: 'none',
    reason,
    why,
  });
  const from = steps.find((step) => step.stepKey === binding.from && step.status !== 'superseded');
  if (!from || from.status !== 'succeeded') {
    const skipped = from?.status === 'skipped';
    return none(
      skipped ? 'source_skipped' : null,
      `step ${binding.from} ${skipped ? 'was skipped' : 'has not succeeded'}, so there is no output to take the value from — revise the plan or cancel`,
    );
  }
  const output = await outputOf(from);
  if (!output.found) {
    return none(
      'no_output',
      `attempt ${from.attemptCount} of step ${binding.from} reported no output — revise the plan or cancel`,
    );
  }
  const selected = selectPath(output.output, binding.path);
  if (!selected.found) {
    return none(
      'nothing_selected',
      `selects nothing of the output of step ${binding.from}${selected.error ? ` (${selected.error})` : ''} — revise the plan or cancel`,
    );
  }
  // The value where it would sit in the input: under a field named like a secret, the
  // call-argument rule counts what it would not count bare.
  const placed = placeAt({}, binding.to.split('.'), selected.value);
  const suspected = findSuspectedSecrets(placed, { secretFields: true }).count;
  const refused = "a step's input does not carry credentials; revise the plan or cancel";
  if (redactedPathsIn(selected.value).length > 0) {
    return none(
      'credential_redacted',
      `the value was redacted as a suspected credential when step ${binding.from} reported it — ${refused}`,
    );
  }
  if (suspected > 0) {
    return none(
      'credential_suspected',
      `the value looks like a credential (${suspected} suspected) — ${refused}`,
    );
  }
  if (takesFromSecretField(output.output, binding.path, selected.value)) {
    return none(
      'credential_field',
      `the value comes from a field named for a credential — ${refused}`,
    );
  }
  return { kind: 'value', value: selected.value };
}

/**
 * The input attempt of `entry`'s step starts with — see the module comment. `steps` are the run's
 * StepRuns (superseded ones included); the one a binding takes from is the live StepRun of its key.
 */
export async function assembleStepInput(
  client: PoolClient,
  workspaceId: string,
  entry: WorkerPlanStep,
  steps: readonly StepRunRow[],
): Promise<AssembledInput> {
  const bindings = entry.bindings ?? [];
  if (bindings.length === 0) return { kind: 'ready', input: entry.input };
  let input: Record<string, unknown> = isRecord(entry.input) ? entry.input : {};
  const outputOf = outputsRead(client, workspaceId);
  for (const [index, binding] of bindings.entries()) {
    const taken = await takeValue(outputOf, binding, steps);
    if (taken.kind === 'none') {
      return { kind: 'blocked', detail: `${described(entry, binding, index)}: ${taken.why}` };
    }
    input = placeAt(input, binding.to.split('.'), taken.value);
  }
  return { kind: 'ready', input };
}

/**
 * Legacy 1216: the steps of `checked` whose next attempt {@link assembleStepInput} would stop, one
 * hint each, naming every binding without a value and why — never the value. The pause itself says
 * so in the audit log alone, and nothing among the steps shows it: the step stays `ready` and none
 * has failed. Worked out on every read, by the check the attempt itself makes, so a revision that
 * takes the binding out clears it. `steps`: the StepRuns the run keeps under the revision read —
 * a binding whose earlier step is not among them, or has not ended yet, is not judged.
 */
export async function planBindingHints(
  client: PoolClient,
  workspaceId: string,
  checked: readonly WorkerPlanStep[],
  steps: readonly StepRunRow[],
): Promise<readonly PlanHint[]> {
  const hints: PlanHint[] = [];
  const outputOf = outputsRead(client, workspaceId);
  for (const entry of checked) {
    const unavailable: UnavailableBinding[] = [];
    const details: string[] = [];
    for (const [index, binding] of (entry.bindings ?? []).entries()) {
      const taken = await takeValue(outputOf, binding, steps);
      if (taken.kind === 'value' || taken.reason === null) continue;
      const { to, from, path } = binding;
      unavailable.push({
        reason: taken.reason,
        to: shownFreeText(to),
        from,
        path: shownFreeText(path),
      });
      details.push(`${described(entry, binding, index)}: ${taken.why}`);
    }
    if (unavailable.length === 0) continue;
    hints.push({
      code: 'step_binding_unavailable',
      message: shownFreeText(
        `${details.join('. ')} — the step does not start, and resuming the goal pauses it there again`,
      ),
      stepKey: entry.key,
      unavailableBindings: unavailable,
    });
  }
  return hints;
}
