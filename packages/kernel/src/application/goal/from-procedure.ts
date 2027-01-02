import {
  type GoalDeliverable,
  type GoalFromProcedure,
  type OutputSchema,
  PROCEDURE_PARAMS_SOURCE,
  type ProcedureApprovalStep,
  type ProcedureBinding,
  type ProcedureOperationStep,
  type ProcedureStep,
  type ProcedureWorkerStep,
  type StepBinding,
  procedureDefaultDependsOn,
  saysPlanFields,
  validateOutput,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  RedactedTextSubmittedError,
  TextCarriesCredentialsError,
  findSuspectedSecrets,
  quotedName,
  redactedPathsIn,
  shownFreeText,
} from '../../governance/redaction/index.js';
import {
  bindingPathProblems,
  bindingSchemaProblems,
  selectPath,
} from '../../substrate/epistemic/index.js';
import { type PinnedOperation, getPublishedProcedure } from '../worker/index.js';
import { placeAt } from './bindings.js';
import {
  GoalPlanValidationError,
  MAX_REFUSAL_PATHS,
  bindingTargetsOverlap,
  paramsAsRead,
  parsePlan,
  planShape,
  refusalPlace,
  refusePlanCredentials,
  writtenValueAt,
} from './plan.js';

/**
 * application/goal/from-procedure (S11 GO5d-2; plan §4.3 "Procedure 成为计划模板"): a goal's plan
 * made from a published Procedure (`propose_goal`'s `fromProcedure`) instead of written out. The
 * plan it makes is revision 1's and goes through everything a written plan does — the credential
 * and `[redacted]` refusal, the plan's checks, confirmation by the requester — so coming from a
 * Procedure skips nothing; the revision records which version it came from (goal/0009).
 *
 * What a Procedure makes, step by step (`@nexttime/shared` `procedure.ts`):
 *   - a `worker` step is a plan step: its `key` (else `step-<n>`, n its 1-based place among the
 *     Procedure's steps), its Worker, `input`, `outputSchema`, `maxAttempts`, and `dependsOn` —
 *     else the plan step before it, so a Procedure without template fields runs its steps one
 *     after another, and with it the earlier steps its bindings take from. A binding from another
 *     step stays a binding of the plan step; one from
 *     {@link PROCEDURE_PARAMS_SOURCE} is filled in now: its `path` selects a value of the
 *     parameters the goal is proposed with, which is put in the step's input at `to`, so the plan
 *     stored is concrete; its `deliverable` (A3) names the plan's, by the step's key — one step of a
 *     Procedure at most says it. Its `acceptance` (OC-0) is not taken yet: a Procedure with a step
 *     that says one is neither published nor made a plan of, rather than have the checks left out;
 *   - a `verify` step is an acceptance check of the goal: its `check`, which the platform makes, or
 *     — without one — what the requester confirms. A plan has at most one check the requester
 *     confirms, so every such step goes into one (key `verify`), its descriptions numbered;
 *   - an `operation` step (GO19b-3, design §11) is a plan step the platform runs itself: `key` and
 *     `dependsOn` as a `worker` step's, `bindings` too, which fill its `params`; `reconcile`,
 *     `acceptance` and `maxAttempts` as they are. The definition it calls is the one this version of
 *     the Procedure was published with ({@link PinnedOperation}, I-G13), written into the plan step:
 *     `validatePlan` refuses the plan once another is published, until the Procedure has a new
 *     version. A version published before pins were recorded has none, one published while the
 *     definition could not be read has none for that step, and an Operation that only looks is no
 *     step of a goal: none of them makes a plan;
 *   - an `approval` step is a checkpoint: its `description` is the question, `approver` the requester
 *     unless it names one.
 *
 * The parameters are checked against the Procedure's `parameters` schema with the rules a step's
 * output is (`validateOutput`, places under `fromProcedure.parameters`). Publishing a Procedure
 * that says anything of the plan it makes checks that plan without parameters
 * ({@link procedureTemplateProblems}: the `$params` bindings against the schema instead), so a
 * Procedure that could never make a plan is refused when it is published, not when it is used. A
 * step that cannot be one of a plan and says nothing of one does not stop it: the Procedure is still
 * followed by hand.
 */

/** What a plan is made from: a Procedure version's content. */
export interface ProcedureTemplate {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly steps: readonly ProcedureStep[];
  readonly parameters: OutputSchema | null;
  /** The definitions its operation steps were published with; `null`: none are recorded. */
  readonly pinnedOperations: readonly PinnedOperation[] | null;
}

/** What of a Procedure decides the plan it makes. */
type PlanContent = Pick<ProcedureTemplate, 'steps' | 'parameters' | 'pinnedOperations'>;

/** The key of the one acceptance check the requester confirms for a Procedure's `verify` steps
 *  without a check of their own. */
export const PROCEDURE_CONFIRM_KEY = 'verify';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

type Parameters =
  | { readonly kind: 'values'; readonly values: Record<string, unknown> }
  /** Publishing: no values — the `$params` bindings are checked against the schema only. */
  | { readonly kind: 'lint' };

interface Built {
  readonly plan: {
    readonly steps: unknown[];
    readonly acceptance?: unknown[];
    readonly deliverable?: GoalDeliverable;
  };
  readonly problems: readonly string[];
  /** By plan step key: the Procedure's position of each binding the plan step keeps (those from
   *  other steps), so a plan problem about `bindings[i]` names the binding as the Procedure has it. */
  readonly bindingPositions: ReadonlyMap<string, readonly number[]>;
}

/** What a step's bindings make of the value they fill. */
interface Filled {
  /** What the step writes, with the value of each binding from the parameters put in. */
  readonly value: unknown;
  /** The bindings from other steps: the plan step keeps them. */
  readonly bindings: readonly StepBinding[];
}

/** What is wrong with the path of a binding from `parameters` (`null`: none are declared), each
 *  problem quoting it and its parts — but for one that carries a suspected credential: then said
 *  once, without it (legacy 1202). */
function parameterPathProblems(path: string, parameters: OutputSchema | null): readonly string[] {
  const own = bindingPathProblems(path);
  const problems =
    own.length === 0 && parameters ? bindingSchemaProblems(path, parameters, 'parameters') : own;
  return problems.length > 0 && findSuspectedSecrets(path).count > 0
    ? ['its path cannot be used, and is not quoted: it carries a suspected credential']
    : problems;
}

/** Fills what `step` passes on — a `worker` step's `input`, an `operation` step's `params`, named
 *  `field` in the problems — from the parameters, and sets its bindings from other steps aside. The
 *  problems quote what the step says as a read shows it (legacy 1202). */
function fillFromParameters(
  template: PlanContent,
  step: Pick<ProcedureWorkerStep | ProcedureOperationStep, 'bindings'>,
  key: string,
  passed: { readonly field: 'input' | 'params'; readonly value: unknown },
  parameters: Parameters,
  problems: string[],
  bindingPositions: Map<string, readonly number[]>,
): Filled {
  let { value } = passed;
  const fromSteps: StepBinding[] = [];
  const fromParameters: [number, ProcedureBinding][] = [];
  const kept: number[] = [];
  for (const [index, binding] of (step.bindings ?? []).entries()) {
    if (binding.from === PROCEDURE_PARAMS_SOURCE) fromParameters.push([index, binding]);
    else {
      fromSteps.push(binding as StepBinding);
      kept.push(index);
    }
  }
  bindingPositions.set(key, kept);
  if (fromParameters.length > 0 && value !== undefined && !isRecord(value)) {
    problems.push(
      `step "${shownFreeText(key)}": the input must be an object when the step has bindings — a binding fills a field of it`,
    );
  }
  const written = isRecord(value) ? value : null;
  for (const [position, [index, binding]] of fromParameters.entries()) {
    const where = `step "${shownFreeText(key)}": bindings[${index}]`;
    const to = shownFreeText(binding.to);
    const before = problems.length;
    if (!template.parameters) {
      problems.push(
        `${where}: takes from ${PROCEDURE_PARAMS_SOURCE}, but the Procedure declares no parameters`,
      );
    }
    for (const problem of parameterPathProblems(binding.path, template.parameters)) {
      problems.push(`${where}: ${problem}`);
    }
    const earlier = fromParameters
      .slice(0, position)
      .find(([, other]) => bindingTargetsOverlap(other, binding));
    if (earlier) {
      problems.push(
        `${where}: puts its value at "${to}", where bindings[${earlier[0]}] puts its own at "${shownFreeText(earlier[1].to)}"`,
      );
    }
    const stepBinding = fromSteps.find((other) => bindingTargetsOverlap(other, binding));
    if (stepBinding) {
      problems.push(
        `${where}: puts its value at "${to}", where the binding from step "${shownFreeText(stepBinding.from)}" puts its own at "${shownFreeText(stepBinding.to)}"`,
      );
    }
    const at = written ? writtenValueAt(written, binding.to) : null;
    if (at !== null) {
      const { field } = passed;
      // `at` is where `to` starts: not quoted on its own when it cuts a masked value short.
      problems.push(
        `${where}: the ${field} already ${field === 'params' ? 'have' : 'has'} a value at "${to.startsWith(at) ? at : to}" — take it out of the ${field}, or bind another field`,
      );
    }
    if (parameters.kind === 'lint' || problems.length > before) continue;
    const selected = selectPath(parameters.values, binding.path);
    if (!selected.found) {
      const said = `${where}: selects nothing of fromProcedure.parameters`;
      problems.push(
        findSuspectedSecrets(binding.path).count > 0
          ? said
          : `${said} (${binding.path})${selected.error ? ` — ${selected.error}` : ''}`,
      );
      continue;
    }
    value = placeAt(isRecord(value) ? value : {}, binding.to.split('.'), selected.value);
  }
  return { value, bindings: fromSteps };
}

/** What the plan step `key` waits for: what the Procedure step says, else the plan step before it and
 *  the earlier ones it takes from ({@link procedureDefaultDependsOn}). */
function dependencyOf(
  step: {
    readonly dependsOn?: string[] | undefined;
    readonly bindings?: readonly ProcedureBinding[] | undefined;
  },
  key: string,
  earlier: readonly string[],
): { readonly dependsOn?: string[] } {
  if (step.dependsOn !== undefined) return { dependsOn: step.dependsOn };
  const dependsOn = procedureDefaultDependsOn({ key, bindings: step.bindings }, earlier);
  return dependsOn.length > 0 ? { dependsOn } : {};
}

/** One Procedure `worker` step as the plan step it makes — see the module comment. */
function workerStep(
  template: PlanContent,
  step: ProcedureWorkerStep,
  key: string,
  earlier: readonly string[],
  parameters: Parameters,
  problems: string[],
  bindingPositions: Map<string, readonly number[]>,
): Record<string, unknown> {
  if (step.acceptance !== undefined) {
    problems.push(
      `step "${shownFreeText(key)}": acceptance: this version makes no plan of a Procedure whose worker step says its own`,
    );
  }
  const { value: input, bindings } = fillFromParameters(
    template,
    step,
    key,
    { field: 'input', value: step.input },
    parameters,
    problems,
    bindingPositions,
  );
  return {
    key,
    worker: { definitionId: step.definitionId, version: step.version },
    ...(input !== undefined ? { input } : {}),
    ...dependencyOf(step, key, earlier),
    ...(step.maxAttempts !== undefined ? { maxAttempts: step.maxAttempts } : {}),
    ...(step.outputSchema !== undefined ? { outputSchema: step.outputSchema } : {}),
    ...(bindings.length > 0 ? { bindings } : {}),
  };
}

/** One Procedure `operation` step as the plan step it makes, calling `pinned` — see the module
 *  comment. */
function operationStep(
  template: PlanContent,
  step: ProcedureOperationStep,
  pinned: PinnedOperation,
  key: string,
  earlier: readonly string[],
  parameters: Parameters,
  problems: string[],
  bindingPositions: Map<string, readonly number[]>,
): Record<string, unknown> {
  const { value: params, bindings } = fillFromParameters(
    template,
    step,
    key,
    { field: 'params', value: step.params },
    parameters,
    problems,
    bindingPositions,
  );
  return {
    key,
    kind: 'operation',
    operation: {
      gatekeeperId: step.gatekeeperId,
      name: step.operationName,
      digest: pinned.digest,
    },
    ...(params !== undefined ? { params } : {}),
    ...dependencyOf(step, key, earlier),
    ...(step.maxAttempts !== undefined ? { maxAttempts: step.maxAttempts } : {}),
    ...(bindings.length > 0 ? { bindings } : {}),
    ...(step.reconcile !== undefined ? { reconcile: step.reconcile } : {}),
    ...(step.acceptance !== undefined ? { acceptance: step.acceptance } : {}),
  };
}

/** One Procedure `approval` step as the checkpoint it makes — see the module comment. */
function approvalStep(
  step: ProcedureApprovalStep,
  key: string,
  earlier: readonly string[],
): Record<string, unknown> {
  return {
    key,
    kind: 'approval',
    prompt: step.description,
    approver: step.approver ?? { kind: 'requester' },
    ...dependencyOf(step, key, earlier),
    ...(step.timeoutSeconds !== undefined ? { timeoutSeconds: step.timeoutSeconds } : {}),
  };
}

/** What `step`, the `index`th of `template`, is in a goal's plan: nothing it can be (`refused`:
 *  why), or itself — an operation step with the definition it calls. */
type Place =
  | { readonly refused: string }
  | {
      readonly refused?: undefined;
      readonly pinned?: undefined;
      readonly step: Exclude<ProcedureStep, ProcedureOperationStep>;
    }
  | {
      readonly refused?: undefined;
      readonly pinned: PinnedOperation;
      readonly step: ProcedureOperationStep;
    };

function placeInPlan(template: PlanContent, step: ProcedureStep, index: number): Place {
  if (step.kind !== 'operation') return { step };
  const called = `Procedure step ${index + 1} calls ${quotedName(shownFreeText(step.operationName))}`;
  if (template.pinnedOperations === null) {
    return {
      refused: `${called}, and this version of the Procedure does not record which definition of it — publish a new version of the Procedure`,
    };
  }
  const pinned = template.pinnedOperations.find((pin) => pin.stepIndex === index);
  if (!pinned) {
    return {
      refused: `${called}, and this version of the Procedure records no definition of it, since the published one could not be read — publish a corrected definition of the Operation, then a new version of the Procedure`,
    };
  }
  if (pinned.mode !== 'execute') {
    return {
      refused: `${called}, which is ${pinned.mode}-class — an operation step acts; what only looks is the check of a verify step, or a worker step's`,
    };
  }
  return { step, pinned };
}

function buildPlan(template: PlanContent, parameters: Parameters): Built {
  const problems: string[] = [];
  const bindingPositions = new Map<string, readonly number[]>();
  const steps: unknown[] = [];
  const acceptance: unknown[] = [];
  const confirms: string[] = [];
  let works = false;
  let deliverable: GoalDeliverable | null = null;
  /** The keys of the plan steps made so far. */
  const earlier: string[] = [];
  for (const [index, procedureStep] of template.steps.entries()) {
    const n = index + 1;
    const place = placeInPlan(template, procedureStep, index);
    if (place.refused !== undefined) {
      // Publishing keeps a Procedure with a step that says nothing of a plan: it is still followed
      // by hand (record_procedure_followed).
      if (parameters.kind === 'values' || saysPlanFields(procedureStep)) {
        problems.push(place.refused);
        // What is wrong with the action it has is said: not that it has none.
        works = true;
      }
      continue;
    }
    if (place.pinned !== undefined) {
      const key = place.step.key ?? `step-${n}`;
      steps.push(
        operationStep(
          template,
          place.step,
          place.pinned,
          key,
          earlier,
          parameters,
          problems,
          bindingPositions,
        ),
      );
      earlier.push(key);
      works = true;
      continue;
    }
    const { step } = place;
    if (step.kind === 'verify') {
      if (step.check) acceptance.push(step.check);
      else confirms.push(step.description);
      continue;
    }
    const key = step.key ?? `step-${n}`;
    if (step.kind === 'approval') {
      steps.push(approvalStep(step, key, earlier));
      earlier.push(key);
      continue;
    }
    steps.push(workerStep(template, step, key, earlier, parameters, problems, bindingPositions));
    earlier.push(key);
    works = true;
    if (step.deliverable === undefined) continue;
    if (deliverable !== null) {
      problems.push(
        `Procedure step ${n} says the goal's deliverable is its own, and so does step "${shownFreeText(deliverable.step)}" — a goal has one`,
      );
      continue;
    }
    deliverable = { step: key, field: step.deliverable.field };
  }
  if (!works) {
    problems.push(
      "the Procedure has no step that runs a Worker or takes an action — a goal's plan has at least one",
    );
  }
  if (confirms.length > 0) {
    acceptance.push({
      kind: 'requester_confirm',
      key: PROCEDURE_CONFIRM_KEY,
      prompt:
        confirms.length === 1
          ? confirms[0]
          : confirms.map((description, i) => `${i + 1}. ${description}`).join('\n'),
    });
  }
  return {
    plan: {
      steps,
      ...(acceptance.length > 0 ? { acceptance } : {}),
      ...(deliverable !== null ? { deliverable } : {}),
    },
    problems,
    bindingPositions,
  };
}

/**
 * The plan `template` makes with `parameters` (absent: none given) — see the module comment.
 * Throws {@link GoalPlanValidationError} with every problem of the parameters and of the making;
 * the plan it returns is not checked yet (the caller holds it to everything a written plan is).
 * `at`: where the call carries the Procedure reference, which the problems name
 * (`fromProcedure`; a scheduled task's `action`, C-006 TR2).
 */
export function expandProcedure(
  template: ProcedureTemplate,
  parameters: Record<string, unknown> | undefined,
  at = 'fromProcedure',
): unknown {
  const problems: string[] = [];
  if (template.parameters) {
    const checked = validateOutput(template.parameters, parameters ?? {}, `${at}.parameters`);
    for (const problem of checked.problems) problems.push(`${problem.path}: ${problem.message}`);
    if (checked.problemCount > checked.problems.length) {
      problems.push(`${at}.parameters: and ${checked.problemCount - checked.problems.length} more`);
    }
  } else if (parameters !== undefined && Object.keys(parameters).length > 0) {
    problems.push(
      `${at}.parameters: Procedure ${template.id} version ${template.version} takes no parameters`,
    );
  }
  if (problems.length > 0) throw new GoalPlanValidationError(problems);
  const built = buildPlan(template, { kind: 'values', values: parameters ?? {} });
  if (built.problems.length > 0) throw new GoalPlanValidationError(built.problems);
  return built.plan;
}

/**
 * What publishing `template` is refused for, as a template: the plan it makes, with its `$params`
 * bindings checked against its `parameters` schema instead of filled in, must pass the plan's
 * checks (`parsePlan`) and carry no suspected credential or `[redacted]` mark — a plan never does,
 * so a template that does could never make one. Every problem at once: the making's and, when it
 * made steps at all, the plan's — those prefixed, since their places are of the plan (`step
 * "step-2": …`, the key the plan step has), a binding named by its position in the Procedure step
 * all the same. Empty: nothing stops it.
 */
export function procedureTemplateProblems(template: PlanContent): readonly string[] {
  const built = buildPlan(template, { kind: 'lint' });
  if (built.plan.steps.length === 0) return built.problems;
  const prefix = 'the plan it makes: ';
  const planProblems: string[] = [];
  try {
    // As `propose_goal` does: a suspected credential is refused by its place, before the checks
    // whose words quote the plan.
    refusePlanCredentials(planShape(built.plan));
    parsePlan(built.plan);
  } catch (err) {
    if (err instanceof TextCarriesCredentialsError || err instanceof RedactedTextSubmittedError) {
      planProblems.push(err.message);
    } else if (err instanceof GoalPlanValidationError) {
      // A plan of no valid shape was not looked through for credentials, and a problem may quote it.
      planProblems.push(
        ...err.problems.map((problem) => shownFreeText(asProcedureBinding(problem, built))),
      );
    } else {
      throw err;
    }
  }
  // The making already said it (the input of a step with bindings that is not an object).
  const said = new Set(built.problems);
  return [
    ...built.problems,
    ...planProblems.filter((problem) => !said.has(problem)).map((problem) => `${prefix}${problem}`),
  ];
}

/** Legacy 1175: whether a goal's plan can be made from `template` when the parameters fit — what
 *  `find_procedures` says of a result (`makesGoal`), so its reader knows before it proposes. A
 *  Procedure followed by hand is published all the same, so publishing does not say it. */
export function procedureMakesGoal(template: PlanContent): boolean {
  return (
    template.steps.every(
      (step, index) => placeInPlan(template, step, index).refused === undefined,
    ) && procedureTemplateProblems(template).length === 0
  );
}

/** A plan problem about a step's `bindings[i]` (and the `bindings[j]` it clashes with) with each
 *  index the binding's position in the Procedure step — the plan step keeps only the bindings from
 *  other steps. */
function asProcedureBinding(problem: string, built: Built): string {
  const key = /^step "([^"]+)": bindings\[\d+\]/.exec(problem)?.[1];
  const positions = key === undefined ? undefined : built.bindingPositions.get(key);
  if (!positions) return problem;
  const at = (whole: string, head: string, index: string) => {
    const position = positions[Number(index)];
    return position === undefined ? whole : `${head}${position}]`;
  };
  return problem
    .replace(/^(step "[^"]+": bindings\[)(\d+)\]/, at)
    .replace(/(, where bindings\[)(\d+)\]/, at);
}

/**
 * S11 GO5d-2: the parameters a goal is proposed with carry nothing a read would mask — no
 * suspected credential under the call-argument rule a step's input is held to (they go into one),
 * no `[redacted]` mark copied from a read — refused before anything else, places under
 * `fromProcedure.parameters` (`RedactedTextSubmittedError`, `TextCarriesCredentialsError`), or
 * under `<at>.parameters` for another reference ({@link expandProcedure}'s `at`).
 */
export function refuseProcedureParameters(
  parameters: Record<string, unknown> | undefined,
  at = 'fromProcedure',
): void {
  if (parameters === undefined) return;
  const where = `${at}.parameters`;
  const place = (path: string) => refusalPlace(where, path);
  const redacted = redactedPathsIn(parameters).map(place);
  if (redacted.length > 0) {
    throw new RedactedTextSubmittedError(
      redacted[0] as string,
      redacted.slice(0, MAX_REFUSAL_PATHS),
    );
  }
  const found = paramsAsRead(parameters);
  if (found.count === 0) return;
  const paths = [...new Set(found.paths.map(place))].slice(0, MAX_REFUSAL_PATHS);
  throw new TextCarriesCredentialsError(paths[0] ?? where, found.count, paths);
}

/** The Procedure version a plan is made from, as the revision records it, and the start
 *  parameters it was made with (legacy 454: `null` when none were given). */
export interface PlanSource {
  readonly procedureId: string;
  readonly version: number;
  readonly parameters: Readonly<Record<string, unknown>> | null;
}

/**
 * The plan `fromProcedure` makes: the Procedure's published version it names (else its latest
 * published one) expanded with its parameters ({@link expandProcedure}), and which version that
 * was. A Procedure that is not published — unknown, a draft, deprecated — is a problem of the
 * call, not found the same way whatever it is. `at`: as {@link expandProcedure}'s.
 */
export async function planFromProcedure(
  client: PoolClient,
  workspaceId: string,
  fromProcedure: GoalFromProcedure,
  at = 'fromProcedure',
): Promise<{ readonly plan: unknown; readonly source: PlanSource }> {
  const template = await getPublishedProcedure(client, workspaceId, fromProcedure);
  if (!template) {
    throw new GoalPlanValidationError([
      `${at}: no published Procedure ${fromProcedure.procedureId}${fromProcedure.version !== undefined ? ` version ${fromProcedure.version}` : ''} — find_procedures lists the published ones`,
    ]);
  }
  return {
    plan: expandProcedure(template, fromProcedure.parameters, at),
    source: {
      procedureId: template.id,
      version: template.version,
      parameters: fromProcedure.parameters ?? null,
    },
  };
}

/**
 * Legacy 454: the acceptance check a Procedure version's `verify` steps without a check of their
 * own make (key {@link PROCEDURE_CONFIRM_KEY}, what the requester confirms), and which of its steps
 * (1-based, as the Procedure page numbers them) — or `null` when every `verify` step carries its
 * own check. A fact of the version: its content never changes, and the plan made from it always has
 * this check (`buildPlan`), so a goal's page names it from here, not from its key.
 */
export function procedureConfirmCheck(
  steps: readonly ProcedureStep[],
): { readonly key: string; readonly procedureSteps: readonly number[] } | null {
  const procedureSteps = steps.flatMap((step, index) =>
    step.kind === 'verify' && !step.check ? [index + 1] : [],
  );
  return procedureSteps.length > 0 ? { key: PROCEDURE_CONFIRM_KEY, procedureSteps } : null;
}
