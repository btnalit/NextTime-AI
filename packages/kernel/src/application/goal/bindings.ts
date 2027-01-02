import { isDeepStrictEqual } from 'node:util';
import {
  type BindingUnavailableReason,
  OUTPUT_MAX_CHARS,
  type OperationPlanStep,
  type PlanHint,
  SECRET_FIELD_MASK,
  type StepBinding,
  type UnavailableBinding,
  type WorkerPlanStep,
  maskSecretFields,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  type SuspectedSecrets,
  findSuspectedSecrets,
  redactedValuesIn,
  shownFreeText,
} from '../../governance/redaction/index.js';
import { pathVisits, pathWeighsValues, selectPath } from '../../substrate/epistemic/index.js';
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
 * rule a written input is held to when the plan is accepted, `refusePlanCredentials`), a value
 * redacted whole when its step reported it (`takesRedactedWhole`), and a value that comes from a
 * field of the output named for a credential (legacy 192, `takesFromSecretField`: where it would sit
 * in the input, only the name it is given there is left to judge by) or says something of one
 * (`weighsSecretField`). The advancer then pauses the run for a person (`needs_decision`), naming
 * the binding and never the value: the step's Worker would otherwise start without its input, or
 * carry a credential no plan may. Legacy 1216: a read of the paused run says so to the requester
 * ({@link planBindingHints}).
 *
 * Legacy 1215: text in which a credential was redacted, and which says more than that (a log with an
 * `Authorization: [redacted]` line), is bound as it is: the credential is gone from it and a Worker
 * reads the rest. The audit of the step's start names where (`redactedInput`). Of a Worker step
 * only — the params of an operation go to an external system as they are, and would write the mark
 * there as if it were the value.
 *
 * GO19b: an operation step's bindings put their values in its `params` by the same rules; what the
 * params then hold of a redacted value refuses the request itself (`raiseGovernedRequest`).
 */

export type AssembledInput =
  | {
      readonly kind: 'ready';
      readonly input: unknown;
      /** Legacy 1215: the redacted values the text of `input` holds, how many and where; absent when
       *  it holds none. */
      readonly redacted?: Pick<SuspectedSecrets, 'count' | 'paths'>;
    }
  /** Why the attempt cannot start — the pause's detail, naming the binding, never a value. */
  | { readonly kind: 'blocked'; readonly detail: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A binding as a pause names it: `bindings[0] (input.host from step "a", hosts[0])`. */
function described(
  step: WorkerPlanStep | OperationPlanStep,
  binding: StepBinding,
  index: number,
): string {
  const field = step.kind === 'operation' ? 'params' : 'input';
  return `step ${step.key}: bindings[${index}] (${field}.${binding.to} from step ${binding.from}, ${binding.path})`;
}

/** A step's accepted output as the bindings that take from it are judged — made once per step,
 *  however many do. */
interface StepOutput {
  readonly output: unknown;
  /** What evaluating `path` on it takes, as {@link Judging} counts: by how many values it holds
   *  and, for a path that goes through text, how long it is — both as a read of it shows it. */
  readonly takes: (path: string) => number;
  /** What a read of it shows: every value under a field named for a credential masked
   *  (`maskSecretFields`). */
  readonly masked: unknown;
  /**
   * Whether `path` weighs a value a read hides — a filter, a comparison or a function reads it —
   * without handing it on: what it selects then says something of that value, which
   * {@link takesFromSecretField} cannot see. Asked before what the path selects, so the answer is
   * the same whatever the value is.
   */
  readonly weighsSecretField: (path: string) => boolean;
  /** Legacy 1215: a copy with every value redacted whole made another ({@link takesRedactedWhole}). */
  readonly altered: () => unknown;
}

function stepOutput(output: unknown): StepOutput {
  const masked = maskSecretFields(output);
  let read = false;
  let values = 0;
  const count = (value: unknown): void => {
    values += 1;
    if (value !== null && typeof value === 'object') Object.values(value).forEach(count);
  };
  count(masked);
  const chars = JSON.stringify(masked).length;
  /** `value` whose hidden places note that they were read. */
  const watched = (value: unknown, shown: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    const copy: object = Array.isArray(value) ? new Array(value.length) : {};
    for (const [key, inner] of Object.entries(value)) {
      const shownInner = (shown as Record<string, unknown>)[key];
      const nested = watched(inner, shownInner);
      const hidden = nested === inner && inner !== shownInner;
      Object.defineProperty(copy, key, {
        enumerable: true,
        configurable: true,
        get: () => {
          if (hidden) read = true;
          return nested;
        },
      });
    }
    return copy;
  };
  let copy: { readonly value: unknown } | null = null;
  let altered: { readonly value: unknown } | null = null;
  return {
    output,
    takes: (path) => {
      // `reverse` takes a text apart; what else reads one goes over it far faster.
      const text = pathWeighsValues(path) ? chars / (path.includes('reverse') ? 16 : 128) : 0;
      return Math.ceil(pathVisits(path) * (values / 4 + text));
    },
    masked,
    weighsSecretField: (path) => {
      if (!pathWeighsValues(path)) return false;
      copy ??= { value: watched(output, masked) };
      read = false;
      selectPath(copy.value, path);
      return read;
    },
    altered: () => {
      altered ??= { value: alteredWhereRedacted(output) };
      return altered.value;
    },
  };
}

/**
 * Whether what a path selects of an output comes from a field named for a credential (legacy 192):
 * the same path over what a read of the output shows (`shown`) selects something else. Judged by
 * the value and not by the names in the path, so a path that names no field on its way
 * (`values(db)`, `db.*`) is judged alike, and one that only passes near one
 * (`users[?state=='up'].name`) is not refused.
 */
function takesFromSecretField(shown: ReturnType<typeof selectPath>, selected: unknown): boolean {
  return !shown.found || !isDeepStrictEqual(shown.value, selected);
}

/** The longest value a binding hands on, as JSON: a path may repeat a part of the output, not
 *  without end. */
const BOUND_VALUE_MAX_CHARS = 4 * OUTPUT_MAX_CHARS;

/** The length of `value` as JSON, counted until it is past `max`: the parts a path repeats are one
 *  value until something writes them out. */
function jsonChars(value: unknown, max: number): number {
  if (value === null || typeof value !== 'object') return (JSON.stringify(value) ?? '').length;
  let chars = 2;
  for (const [key, inner] of Object.entries(value)) {
    if (chars > max) break;
    chars += Array.isArray(value) ? 1 : JSON.stringify(key).length + 2;
    chars += jsonChars(inner, max - chars);
  }
  return chars;
}

/** Whether `text` says anything apart from the marks a scrub left in it. */
const saysMore = (text: string): boolean =>
  /[\p{L}\p{N}]/u.test(text.replaceAll(SECRET_FIELD_MASK, ''));

function parsedJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether a string of an output, or a value inside it where the string is JSON text (legacy 1172),
 *  was redacted whole: nothing is left of it, or of a field name, but the mark. An explicit stack:
 *  the depth of JSON text is its author's. */
function redactedWhole(text: string): boolean {
  const left: unknown[] = [text];
  while (left.length > 0) {
    const next = left.pop();
    if (typeof next === 'string') {
      if (!next.includes(SECRET_FIELD_MASK)) continue;
      if (!saysMore(next)) return true;
      left.push(parsedJsonText(next));
    } else if (next !== null && typeof next === 'object') {
      for (const [key, inner] of Object.entries(next)) {
        if (key.includes(SECRET_FIELD_MASK)) return true;
        left.push(inner);
      }
    }
  }
  return false;
}

/** `value` with each string {@link redactedWhole} finds, and each field name with a mark in it, made
 *  another. */
function alteredWhereRedacted(value: unknown): unknown {
  if (typeof value === 'string') return redactedWhole(value) ? `${value}?` : value;
  if (Array.isArray(value)) return value.map(alteredWhereRedacted);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key.includes(SECRET_FIELD_MASK) ? `${key}?` : key,
      alteredWhereRedacted(inner),
    ]),
  );
}

/**
 * Whether what `path` selects of an output takes a value redacted whole when its step reported it
 * (legacy 1215), so that the next step would not get what the binding is there for: the same path
 * over a copy with every such value altered (`StepOutput.altered`) selects something else — judged
 * as {@link takesFromSecretField} judges, so a value put into a longer text on the way
 * (`join(' ', ['key', apiKey])`) is judged alike.
 */
function takesRedactedWhole(altered: unknown, path: string, selected: unknown): boolean {
  const other = selectPath(altered, path);
  return !other.found || !isDeepStrictEqual(other.value, selected);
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

/** The outputs the bindings judged together take from, and how much judging them took so far. */
export interface Judging {
  /** The run's StepRuns, superseded ones included: a binding takes from the live one of its key. */
  readonly steps: readonly StepRunRow[];
  /** The accepted output of a step's current attempt — `null` when it reported none — read once
   *  per step. */
  readonly outputOf: (step: StepRunRow) => Promise<StepOutput | null>;
  /** What one read found of each binding, so that it judges none twice. */
  readonly taken: Map<StepBinding, TakenValue>;
  /** In characters checked for credentials, or what selecting them takes in as many
   *  (`StepOutput.takes`). By what a read shows, so that where a read stops judging says nothing of
   *  a value it hides. */
  chars: number;
}

/** `steps`: none for a plan nobody confirmed. One read of a goal judges by one of these, however many
 *  of its steps and of their bindings it tells of ({@link READ_JUDGED_MAX_CHARS}). */
export function judging(
  client: PoolClient,
  workspaceId: string,
  steps: readonly StepRunRow[],
): Judging {
  const read = new Map<string, Promise<StepOutput | null>>();
  return {
    steps,
    taken: new Map(),
    chars: 0,
    outputOf: (step) => {
      const output =
        read.get(step.id) ??
        readStepAttemptOutput(client, workspaceId, step.id, step.attemptCount).then((found) =>
          found.found ? stepOutput(found.output) : null,
        );
      read.set(step.id, output);
      return output;
    },
  };
}

const liveSource = ({ steps }: Judging, { from }: StepBinding): StepRunRow | undefined =>
  steps.find((step) => step.stepKey === from && step.status !== 'superseded');

async function takeValue(judged: Judging, binding: StepBinding): Promise<TakenValue> {
  const none = (reason: BindingUnavailableReason | null, why: string): TakenValue => ({
    kind: 'none',
    reason,
    why,
  });
  const from = liveSource(judged, binding);
  if (!from || from.status !== 'succeeded') {
    const skipped = from?.status === 'skipped';
    return none(
      skipped ? 'source_skipped' : null,
      `step ${binding.from} ${skipped ? 'was skipped' : 'has not succeeded'}, so there is no output to take the value from — revise the plan or cancel`,
    );
  }
  const output = await judged.outputOf(from);
  if (output === null) {
    return none(
      'no_output',
      `attempt ${from.attemptCount} of step ${binding.from} reported no output — revise the plan or cancel`,
    );
  }
  judged.chars += output.takes(binding.path);
  const refused = "a step's input does not carry credentials; revise the plan or cancel";
  const fromSecretField = () =>
    none('credential_field', `the value comes from a field named for a credential — ${refused}`);
  if (output.weighsSecretField(binding.path)) return fromSecretField();
  const selected = selectPath(output.output, binding.path);
  if (!selected.found) {
    return none(
      'nothing_selected',
      `selects nothing of the output of step ${binding.from}${selected.error ? ` (${selected.error})` : ''} — revise the plan or cancel`,
    );
  }
  // Too long by what a read shows, so that saying so says nothing of a value it hides.
  const shown = selectPath(output.masked, binding.path);
  const shownChars = shown.found ? jsonChars(shown.value, BOUND_VALUE_MAX_CHARS) : 0;
  judged.chars += Math.min(shownChars, BOUND_VALUE_MAX_CHARS);
  if (shownChars > BOUND_VALUE_MAX_CHARS) {
    return none(
      'value_too_long',
      `selects more of the output of step ${binding.from} than a step takes (${BOUND_VALUE_MAX_CHARS} characters) — revise the plan or cancel`,
    );
  }
  // Before what the value itself looks like: what is said of it then says nothing a read hides.
  if (takesFromSecretField(shown, selected.value)) return fromSecretField();
  // The value where it would sit in the input: under a field named like a secret, the
  // call-argument rule counts what it would not count bare.
  const placed = placeAt({}, binding.to.split('.'), selected.value);
  const suspected = findSuspectedSecrets(placed, { secretFields: true }).count;
  if (
    redactedValuesIn(selected.value).count > 0 &&
    takesRedactedWhole(output.altered(), binding.path, selected.value)
  ) {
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
  return { kind: 'value', value: selected.value };
}

/**
 * The input attempt of `entry`'s step starts with — an operation step's params — see the module
 * comment. `steps` are the run's StepRuns (superseded ones included); the one a binding takes from
 * is the live StepRun of its key.
 */
export async function assembleStepInput(
  client: PoolClient,
  workspaceId: string,
  entry: WorkerPlanStep | OperationPlanStep,
  steps: readonly StepRunRow[],
): Promise<AssembledInput> {
  const bindings = entry.bindings ?? [];
  const written = entry.kind === 'operation' ? (entry.params ?? {}) : entry.input;
  if (bindings.length === 0) return { kind: 'ready', input: written };
  let input: Record<string, unknown> = isRecord(written) ? written : {};
  const judged = judging(client, workspaceId, steps);
  for (const [index, binding] of bindings.entries()) {
    const taken = await takeValue(judged, binding);
    if (taken.kind === 'none') {
      return { kind: 'blocked', detail: `${described(entry, binding, index)}: ${taken.why}` };
    }
    input = placeAt(input, binding.to.split('.'), taken.value);
  }
  const redacted = redactedValuesIn(input);
  return { kind: 'ready', input, ...(redacted.count > 0 ? { redacted } : {}) };
}

/** {@link takeValue} as an attempt of `entry` would end up with it. An operation step's params go to
 *  the gate as they are, so its request is not made with the mark a redaction left anywhere in them
 *  (`application/gates`' `governed-request.ts`); a Worker reads past one inside other text. */
async function takeValueFor(
  entry: WorkerPlanStep | OperationPlanStep,
  judged: Judging,
  binding: StepBinding,
): Promise<TakenValue> {
  const taken = await takeValue(judged, binding);
  if (entry.kind !== 'operation' || taken.kind === 'none') return taken;
  if (redactedValuesIn(taken.value).count === 0) return taken;
  return {
    kind: 'none',
    reason: 'credential_redacted',
    why: `part of the value was redacted as a suspected credential when step ${binding.from} reported it, and the gate would take the mark for the value itself — revise the plan or cancel`,
  };
}

/** How much one read judges, as {@link Judging} counts it (about 0.2 s of the kernel's event loop):
 *  a plan may hold 800 bindings, and a paused goal's page reads them all again each time. */
export const READ_JUDGED_MAX_CHARS = 8 * OUTPUT_MAX_CHARS;

/** {@link takeValueFor} as a read asks it: each binding judged once, and `null` for one whose step
 *  has ended with a result when the read has judged its share already. */
async function takeWithinRead(
  entry: WorkerPlanStep | OperationPlanStep,
  judged: Judging,
  binding: StepBinding,
): Promise<TakenValue | null> {
  const known = judged.taken.get(binding);
  if (known) return known;
  if (judged.chars > READ_JUDGED_MAX_CHARS && liveSource(judged, binding)?.status === 'succeeded') {
    return null;
  }
  const taken = await takeValueFor(entry, judged, binding);
  judged.taken.set(binding, taken);
  return taken;
}

/** GO19b: an operation step's params as far as a read knows them. */
export interface ParamsNow {
  /** The ones the plan writes, with the value of every binding that has one put in. */
  readonly params: Record<string, unknown>;
  /** The bindings without one there: what it takes from has not ended yet (`later`); it gives none,
   *  and the attempt does not start either (`unavailable`); or the read stopped before it, and says
   *  neither (`unread`, {@link READ_JUDGED_MAX_CHARS}). */
  readonly open: readonly {
    readonly binding: StepBinding;
    readonly state: 'later' | 'unavailable' | 'unread';
  }[];
}

/** {@link ParamsNow} of `entry`, by the rules an attempt of it is assembled by
 *  ({@link assembleStepInput}). */
export async function operationParamsNow(
  judged: Judging,
  entry: OperationPlanStep,
): Promise<ParamsNow> {
  let params: Record<string, unknown> = entry.params ?? {};
  const open: ParamsNow['open'][number][] = [];
  for (const binding of entry.bindings ?? []) {
    const taken = await takeWithinRead(entry, judged, binding);
    if (taken === null) open.push({ binding, state: 'unread' });
    else if (taken.kind === 'value') params = placeAt(params, binding.to.split('.'), taken.value);
    else open.push({ binding, state: taken.reason === null ? 'later' : 'unavailable' });
  }
  return { params, open };
}

/**
 * Legacy 1216: the steps of `checked` whose next attempt {@link assembleStepInput} would stop, one
 * hint each, naming every binding without a value and why — never the value. The pause itself says
 * so in the audit log alone, and nothing among the steps shows it: the step stays `ready` and none
 * has failed. Worked out on every read, by the check the attempt itself makes, so a revision that
 * takes the binding out clears it. `judged.steps`: the StepRuns the run keeps under the revision
 * read — a binding whose earlier step is not among them, or has not ended yet, is not judged.
 *
 * Past {@link READ_JUDGED_MAX_CHARS} the steps left are `notJudged`: this read does not say whether
 * they would start, and the attempt checks them as ever. The steps the run tried to start go
 * first: they are what a pause is about.
 */
export async function planBindingHints(
  judged: Judging,
  checked: readonly (WorkerPlanStep | OperationPlanStep)[],
): Promise<{ readonly hints: readonly PlanHint[]; readonly notJudged: ReadonlySet<string> }> {
  const hints = new Map<string, PlanHint>();
  const notJudged = new Set<string>();
  const ready = new Set(
    judged.steps.filter((step) => step.status === 'ready').map((step) => step.stepKey),
  );
  const bound = checked.filter((entry) => (entry.bindings ?? []).length > 0);
  for (const entry of [
    ...bound.filter((step) => ready.has(step.key)),
    ...bound.filter((step) => !ready.has(step.key)),
  ]) {
    const unavailable: UnavailableBinding[] = [];
    const details: string[] = [];
    for (const [index, binding] of (entry.bindings ?? []).entries()) {
      const taken = await takeWithinRead(entry, judged, binding);
      if (taken === null) {
        // The others are still looked at: one that is not to be had is known without reading.
        notJudged.add(entry.key);
        continue;
      }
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
    // One is enough to say the step does not start.
    notJudged.delete(entry.key);
    hints.set(entry.key, {
      code: 'step_binding_unavailable',
      message: shownFreeText(
        `${details.join('. ')} — the step does not start, and resuming the goal pauses it there again`,
      ),
      stepKey: entry.key,
      unavailableBindings: unavailable,
    });
  }
  return { hints: checked.flatMap((entry) => hints.get(entry.key) ?? []), notJudged };
}
