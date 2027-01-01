import { isDeepStrictEqual } from 'node:util';
import {
  type AcceptanceCheck,
  AcceptanceCheckSchema,
  type ApprovalPlanStep,
  DEFAULT_MAX_ATTEMPTS,
  type FactCheck,
  type FactObjectRef,
  type GoalAcceptanceCheckKind,
  type GoalDeliverable,
  type GoalPlan,
  GoalPlanSchema,
  type GoalStepKind,
  GoalStepKindSchema,
  MAX_ACCEPTANCE_PROMPT_CHARS,
  MAX_PLAN_ACCEPTANCE_CHECKS,
  MAX_PLAN_BYTES,
  MAX_PLAN_REVIEW_CHECKS,
  MAX_PLAN_STEPS,
  MAX_STEP_ACCEPTANCE_CHECKS,
  MAX_STEP_ATTEMPTS,
  MAX_STEP_RECONCILE_DECLARATIONS,
  type ObservationAbsenceCheck,
  type ObservationCheck,
  type ObserveCompareCheck,
  type ObserveCompareDeclaration,
  type ObserveCompareRelation,
  type OperationPlanStep,
  type PlanHint,
  type PlanStep,
  PlanStepSchema,
  type Predicate,
  type ProcedureStep,
  STEP_KEY_PATTERN,
  type StepAcceptanceCheck,
  StepAcceptanceCheckSchema,
  type StepBinding,
  type StepReconcile,
  StepReconcileSchema,
  type WorkerPlanStep,
  type WorkerSpec,
  type WorkerStepAcceptanceCheck,
  boundedEcho,
  isWorkerPlanStep,
  namesASecretField,
  operationAbsentAnswers,
  quotedName,
  visibleText,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { WORKER_CEILING_CAPABILITIES, seesEveryDraft } from '../../governance/capability/index.js';
import {
  existingGatekeeperIds,
  getGatekeeper,
  getPublishedOperation,
  operationRecordDigestOrNull,
} from '../../governance/gatekeepers/index.js';
import {
  RedactedTextSubmittedError,
  type SuspectedSecrets,
  TextCarriesCredentialsError,
  findSuspectedSecrets,
  redactSuspectedSecrets,
  redactedPathsIn,
  reviewObserveParams,
  shownFreeTextIn,
} from '../../governance/redaction/index.js';
import {
  PREDICATE_LINT_PLAN_WORK,
  type PredicateLintBudget,
  bindingPathProblems,
  bindingSchemaProblems,
  comparePathProblems,
  lintPredicate,
  pathRootFields,
  pathSchemaTypes,
  pathSelects,
  pathVisits,
  predicateLiterals,
} from '../../substrate/epistemic/index.js';
import { type GraphReadViewer, operationDraftHiddenSql } from '../../substrate/graph/index.js';
import { getType } from '../../substrate/ontology/index.js';
import {
  NO_OBSERVE_EXCLUSIONS,
  observeRefusal,
  operationPlatformStatus,
  readGatekeeperPlatformPolicy,
} from '../gates/index.js';
import {
  findGoalPlannerFamily,
  findGoalReviewerFamily,
  requesterAllowedModels,
} from '../task/index.js';
import { type DraftViewer, classifySkillRefs, getWorkerDefinition } from '../worker/index.js';
import { pathCredentialProblems } from './compare.js';
import { actingStepKeys } from './plan-acts.js';

/**
 * application/goal/plan (S11 GO2; plan §4.3, I-G3): what a step of a plan is, and the checks a plan
 * passes before a revision holding it may be created. The database relies only on "an object with
 * a `steps` array whose elements carry a unique `key`" (goal/0001); everything else about a step is
 * this module's.
 *
 * A step (W1):
 *   - `key` — the step's name in the plan, unique; a StepRun carries it (`step_runs.step_key`);
 *   - `worker` — a published `kind='worker'` WorkerDefinition version, pinned (the attempt's
 *     configuration snapshot records what that version resolved to, §4.4);
 *   - `input` — passed to the Worker as the Task's input, as is, with the values its `bindings` take
 *     put in;
 *   - `dependsOn` — keys of steps that must have succeeded first; the graph is acyclic;
 *   - `nested` — refused (legacy 981): a step's Worker runs in worker mode, which has no
 *     `invoke_worker` or `find_workers` tool, so a step cannot start Workers of its own and its
 *     Handle never carries either (`application/task/step-attempt.ts`). The field stays in the
 *     schema so a plan stored before can still be read, and `false` is accepted. Teams are the
 *     advancer's, so budgets and dependencies have one manager (§4.4);
 *   - `maxAttempts` — attempts before a transient failure needs a person (default
 *     {@link DEFAULT_MAX_ATTEMPTS});
 *   - `reconcile` (S11 GO3d, plan §4.7) — for an action the step may raise, how the platform checks
 *     whether it took effect when its outcome is unknown: `action` names the action by its business
 *     identity (I-G4: Gatekeeper, Operation, params — the step's request matches only when all
 *     three are the same, `request-action.ts`'s `stepIdempotencyKey`), `check` an observe-class
 *     Operation, its params and a predicate over its result (`@nexttime/shared`
 *     `ObservationCheck`) — or, for an action that removes something (S11 「门确认不存在」), an
 *     absence call with no predicate (`ObservationAbsenceCheck`), met only when the gate confirms the
 *     thing is not there, as an `observe_absent` check is. A satisfied check records `effect_seen`
 *     for the action and the step goes on; anything else leaves the finding to a person
 *     (`reconcile-check.ts`). One declaration per action identity. An absence call must be the call
 *     of an `observe_absent` acceptance check of the step or of the goal: "not there" shows the
 *     removal took effect only against that check's baseline — the platform saw the thing there
 *     before the action (I-AB1; the database holds the platform's `effect_seen` to it,
 *     governance/0029);
 *   - `acceptance` (S11 GO4b, plan §4.5, §4.6) — what has to hold once the step's work is done
 *     before the step succeeds and the steps after it may start: `observe_predicate`,
 *     `observe_absent` and `fact_predicate` checks (the goal's kinds, below; a step's acceptance
 *     never waits on a person), keys unique within the step. The platform makes them after each
 *     attempt whose work is done (`advance.ts` phase A, `acceptance-check.ts`). Changing them
 *     changes the step's entry, so a revision that does redefines the step (I-G2), like any other
 *     change to it. A Worker step's may be one kind more, `observe_compare` (OC-1,
 *     docs/reading-compare-check-design-2026-12-31.md): a value of its own declared output held to
 *     one the platform observes for itself ({@link compareShapeProblems}) — no other step has an
 *     output to read, and no goal's own check is one (I-OC7);
 *   - `outputSchema` (S11 GO5d-1, plan §4.5) — what the step's Worker reports as its structured
 *     `output` (`@nexttime/shared` `output-schema.ts`, a bounded JSON Schema subset whose root is an
 *     object). `report_task_result` refuses a result that does not meet it, naming each place, and
 *     an attempt that never reports one that does ends without a result — reworked once, then a
 *     person (`advance.ts`);
 *   - `bindings` (S11 GO5d-1, plan §4.5) — fields of the input taken from earlier steps' outputs:
 *     `to` the field (dots for depth), `from` a step this one depends on that declares an
 *     `outputSchema`, `path` a JMESPath expression over that step's output ({@link
 *     bindingProblems}). The advancer puts the values in when an attempt starts
 *     (`bindings.ts`): a value that is not there, or that the credential review counts, pauses the
 *     run for a person rather than start the Worker without it;
 *   - `filesFrom` (S11 GO14) — the steps this one reads the files of: steps it depends on
 *     ({@link filesFromProblems}). Their Workers' handoff directories (`/workspace/out`) are
 *     mounted read-only into this step's Worker at `/upstream/<step>` (`step-files.ts`); a
 *     directory that is not there pauses the run for a person rather than start the Worker
 *     without it.
 * Unknown fields are refused rather than ignored: a field this version does not act on must not
 * look like it is in force.
 *
 * `kind` (GO19, docs/procedure-steps-in-goals-design-2026-12-22.md): the above is a `worker` step,
 * what an entry that names no kind is. An `approval` step (GO19a) is a checkpoint: `prompt` is asked
 * of `approver` — the requester, or whoever may approve actions on a gate, which must be there — and
 * the steps that depend on it start once they approve (`step-approvals.ts`). It hands nothing on, so
 * no binding, `filesFrom`, review or deliverable names one.
 *
 * An `operation` step (GO19b) is one call the platform makes itself, as an ActionRequest of the
 * goal's requester (`application/gates` `raiseGovernedRequest`): a published execute-class Operation
 * of an enabled gate, its `params` with the values its `bindings` take put in, and — as for a Worker
 * step — `maxAttempts`, `acceptance` and a `reconcile.check`, whose action is the step's own. It hands
 * nothing on either. `operation.digest` is the definition the plan was made against (I-G13):
 * {@link validatePlan} writes the one published now where the entry names none, and refuses an entry
 * that names another; the step starts only while that definition is still the published one. In a
 * revision the entries it leaves alone keep theirs, whatever was published since. Neither
 * `propose_goal`, `revise_goal` (`ProposedPlanStepSchema`) nor the goal planner
 * ({@link newOperationStepProblems}) takes one yet.
 *
 * The plan's `acceptance` (S11 GO4a, plan §4.6, I-G5) — what has to hold before the goal is
 * achieved, checked once every step is done (`advance.ts` phase V, `acceptance-check.ts`); each
 * check has a `key`, unique among them:
 *   - `observe_predicate` — `check` is an observe-class Operation, its params and a predicate over
 *     its result (`ObservationCheck`, the same shape and the same lint and credential review as a
 *     reconcile check's), observed by the platform for the requester;
 *   - `observe_absent` (S11 「门确认不存在」 B) — `check` is an observe-class Operation and its
 *     params, and no predicate (`ObservationAbsenceCheck`): met only when the gate answers the call
 *     that the thing looked up does not exist, in an answer the Operation's published definition
 *     declares means so (`binding.absent_statuses` / `absent_exit_codes`, part A; the kernel takes
 *     the answer only through `gateAbsenceOf`). Nothing in a result can say a thing is not there,
 *     so data back is never met: the thing is still there. For a goal or step that deletes or
 *     removes something. The Operation must declare such answers, and its published version must
 *     carry its publisher's confirmation that the gate's credentials can see what it looks up
 *     (`absentAnswersReview`, B-a: a 404 for something those credentials cannot see proves
 *     nothing), when the plan is validated, and still must when the check is made
 *     (`platform-observation.ts`); the same params review as any observation's;
 *   - `fact_predicate` (S11 GO4c) — `fact` is a Fact of the graph, the Link of a type from one
 *     Object to another (each by id, or by ObjectType and identity), and optionally a predicate
 *     over its own properties (`FactCheck`; the same lint and credential review, and no identity
 *     value that looks like a credential). No gate is called: the platform reads the graph as the
 *     requester and takes as evidence only a Fact observed since the round opened and not by the
 *     goal's own doing (`fact-check.ts`, goal/0007). A gate's observed Facts carry no properties,
 *     so on those only the Fact being there can be checked;
 *   RS2: the goal's own `observe_predicate` and `fact_predicate` checks say their `intent` —
 *   `change` (left out): it does not hold before the work and holds after it; `hold`: it holds
 *   before and still does after. The platform looks before any step starts (`check-baselines.ts`).
 *   A plan that can act has a check that expects a change ({@link holdOnlyProblems}, I-BL3);
 *   `observe_absent` always is one;
 *   - `requester_confirm` — `prompt` is what the requester is asked to confirm; asked once every
 *     check the platform makes passed. At most one, and no prompt that looks like it carries a
 *     credential;
 *   - `review` (S11 GO18, the goal's acceptance only) — an independent reviewer the platform
 *     starts once every check it makes passed, scoring `criteria` (keys unique, descriptions free
 *     of credentials) over the accepted output and files of `subjects` (steps of the plan, each
 *     once); it passes on the platform's arithmetic over the scores against `passAt`
 *     (`review.ts`). `model`, when set, is one the llm-proxy catalog offers and the requester's
 *     workspace allows. At most {@link MAX_PLAN_REVIEW_CHECKS}. A proxy indicator: the goal is then
 *     achieved on `reviewer_assessed`, or on the requester's word when the plan also asks them.
 * A plan without any is allowed: its goal is achieved only on the requester's word (an implicit
 * `requester_confirm` whose prompt is the goal statement) — {@link planHints} says so, for the
 * confirmation card to show.
 *
 * The plan's `deliverable` (A3) — which step's which output field is the text the goal hands its
 * requester to read ({@link deliverableProblems}). It decides nothing of how the goal runs or
 * whether it is achieved.
 *
 * `validatePlan` checks what a plan refers to as of now — keys unique, dependencies known and
 * acyclic, every worker a published worker-kind version; every reconcile declaration's action a
 * published execute-class Operation and its check a published observe-class one the platform does
 * not cut off (an operation step's own Operation likewise), with params that carry no credential and a predicate the lint accepts
 * (`substrate/epistemic`'s `lintPredicate`: one that would pass without the observation showing the
 * target is refused here, before any person is asked to confirm it) and whose literals carry no
 * suspected credential ({@link predicateCredentialProblems}); the last two are `parsePlan`'s. Every
 * acceptance observation — the goal's and the steps' — is held to what a reconcile check is, and an
 * absence check's Operation must declare which answers mean "does not exist", confirmed when it was
 * published; a fact check's predicate to the same lint and review, and an Object it names by id
 * must exist. A
 * version deprecated later is caught when an attempt would start (the advancer's snapshot check),
 * not here; an observation the requester can no longer make is caught when it runs.
 */

// The plan's shape lives in `@nexttime/shared` (`goal-plan.ts`, S11 GO5a) — the wire and the
// console type plans with it; this module adds the checks beyond the shape. Re-exported so the
// kernel keeps one import path.
export {
  AcceptanceCheckSchema,
  DEFAULT_MAX_ATTEMPTS,
  GoalPlanSchema,
  MAX_ACCEPTANCE_PROMPT_CHARS,
  MAX_PLAN_ACCEPTANCE_CHECKS,
  MAX_PLAN_BYTES,
  MAX_PLAN_STEPS,
  MAX_STEP_ACCEPTANCE_CHECKS,
  MAX_STEP_ATTEMPTS,
  MAX_STEP_RECONCILE_DECLARATIONS,
  PlanStepSchema,
  STEP_KEY_PATTERN,
  StepAcceptanceCheckSchema,
  StepReconcileSchema,
};
export type { AcceptanceCheck, GoalPlan, PlanHint, PlanStep, StepAcceptanceCheck, StepReconcile };

/** A step a plan may hold (GO19): a Worker's, the platform's own, or a person's to decide. */
export type RunnablePlanStep = WorkerPlanStep | OperationPlanStep | ApprovalPlanStep;

/** A plan this version runs. */
export type RunnablePlan = Omit<GoalPlan, 'steps'> & { readonly steps: RunnablePlanStep[] };

export class GoalPlanValidationError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`goal plan: ${problems.join('; ')}`);
    this.name = 'GoalPlanValidationError';
    this.problems = problems;
  }
}

/**
 * The plan's shape alone (`GoalPlanSchema`) — no other check, no database; the plan a check that
 * must come before the plan's other problems reads ({@link refusePlanCredentials}). Throws
 * {@link GoalPlanValidationError} naming each schema issue at its path in the plan
 * (`steps.0.key: …`).
 *
 * Every problem a plan is refused with names where it is, so an editor can put it next to the
 * part it is about (S11 GO5c, agreed with the console's plan editor): a schema issue by its path
 * (`steps.<i>.…`), a step's problem with `step "<key>": `, the plan's own acceptance checks with
 * `acceptance[<i>] "<key>": `; only the plan's size is about no part of it.
 */
export function planShape(plan: unknown): GoalPlan {
  const parsed = GoalPlanSchema.safeParse(plan);
  if (!parsed.success) {
    throw new GoalPlanValidationError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || 'plan'}: ${issue.message}`),
    );
  }
  return parsed.data;
}

/** Why a step that says `nested` is refused (legacy 981): said where the plan is written, so the
 *  step does not run believing it can start a team. */
export function nestedProblem(key: string): string {
  return `step "${key}": nested is not supported — a step's Worker has no invoke_worker or find_workers tool, so it cannot start Workers of its own; leave nested out and add the work as steps of the plan`;
}

/** RS2: `check` but for its `intent`. */
function withoutIntent<T extends object>(check: T): T {
  if (!('intent' in check)) return check;
  const { intent, ...rest } = check;
  return rest as T;
}

/** RS2: a check that says `change` is the check that says no `intent`, and is stored as it. */
function withoutDefaultIntent(check: AcceptanceCheck): AcceptanceCheck {
  return 'intent' in check && check.intent === 'change' ? withoutIntent(check) : check;
}

/** {@link planShape}, then the plan's size, step kinds, step graph and declarations — no database.
 *  Throws {@link GoalPlanValidationError} naming every problem found, each where it is.
 *
 *  Every plan a revision stores is what this returns, so no stored Worker step says its `kind`,
 *  though it may be submitted with one (GO19, design §12): the version before GO19 could not read
 *  it. No stored check says `intent: 'change'` either (RS2): it is what one that says none is. */
export function parsePlan(plan: unknown): RunnablePlan {
  const shaped = planShape(plan);
  const problems: string[] = [];
  if (Buffer.byteLength(JSON.stringify(shaped), 'utf8') > MAX_PLAN_BYTES) {
    problems.push(`the plan is larger than ${MAX_PLAN_BYTES} bytes`);
  }
  const keys = new Set<string>();
  for (const step of shaped.steps) {
    if (keys.has(step.key)) problems.push(`step "${step.key}": the key appears more than once`);
    keys.add(step.key);
    if (step.kind === 'approval') problems.push(...approvalPromptProblems(step));
    else if (step.kind !== 'operation' && step.nested === true) {
      problems.push(nestedProblem(step.key));
    }
  }
  for (const step of shaped.steps) {
    for (const dependency of step.dependsOn ?? []) {
      if (dependency === step.key) problems.push(`step "${step.key}": depends on itself`);
      else if (!keys.has(dependency)) {
        problems.push(`step "${step.key}": depends on "${dependency}", which is not in the plan`);
      }
    }
  }
  if (problems.length === 0) {
    const cycle = findCycle(shaped.steps);
    if (cycle) {
      problems.push(`step "${cycle[0]}": the dependencies form a cycle: ${cycle.join(' -> ')}`);
    }
  }
  const lintBudget: PredicateLintBudget = { remaining: PREDICATE_LINT_PLAN_WORK };
  const byStepKey = new Map(shaped.steps.map((step) => [step.key, step]));
  for (const step of shaped.steps) {
    if (step.kind === 'approval') continue;
    problems.push(...bindingProblems(step, byStepKey));
    if (isWorkerPlanStep(step)) problems.push(...filesFromProblems(step, byStepKey));
    problems.push(...reconcileShapeProblems(step, shaped.acceptance ?? [], lintBudget));
    problems.push(
      ...acceptanceShapeProblems(step.acceptance ?? [], lintBudget, `step "${step.key}": `),
      ...(isWorkerPlanStep(step) ? compareShapeProblems(step, lintBudget) : []),
    );
  }
  problems.push(...acceptanceShapeProblems(shaped.acceptance ?? [], lintBudget, ''));
  problems.push(...reviewShapeProblems(shaped.acceptance ?? [], byStepKey));
  problems.push(...deliverableProblems(shaped.deliverable, byStepKey));
  if (problems.length > 0) throw new GoalPlanValidationError(problems);
  return {
    ...shaped,
    steps: shaped.steps.map((step): RunnablePlanStep => {
      if (!isWorkerPlanStep(step)) return step;
      const { kind, ...entry } = step;
      return entry;
    }),
    ...(shaped.acceptance ? { acceptance: shaped.acceptance.map(withoutDefaultIntent) } : {}),
  };
}

/** GO19a: an approval step's question carries nothing the credential review counts — whoever may
 *  decide it reads it, and it stays with the goal — as a confirmation's prompt does not. */
function approvalPromptProblems(step: ApprovalPlanStep): readonly string[] {
  const found = findSuspectedSecrets(step.prompt);
  return found.count === 0
    ? []
    : [
        `step "${step.key}": the prompt looks like it carries a credential (${found.count} suspected) — a plan does not carry credentials`,
      ];
}

/** The acceptance checks of the plan, or of one step (`prefix` names it): keys unique, at most one
 *  `requester_confirm`, whose prompt carries nothing the credential review counts (people read it
 *  on the goal and in every revision after it, and it is asked as written — review #493 on #680),
 *  every predicate — an observation's, a fact check's — accepted by the lint
 *  (spending from the plan's `lintBudget`, which the reconcile declarations share) and free of
 *  suspected credentials — the rules a reconcile check's predicate is under, for the same reasons —
 *  and no identity a fact check names an Object by carrying one ({@link factSelectorProblems}). */
function acceptanceShapeProblems(
  acceptance: readonly (AcceptanceCheck | WorkerStepAcceptanceCheck)[],
  lintBudget: PredicateLintBudget,
  prefix: string,
): readonly string[] {
  const problems: string[] = [];
  const keys = new Set<string>();
  let confirmations = 0;
  acceptance.forEach((check, index) => {
    const where = `${prefix}acceptance[${index}] "${check.key}"`;
    if (keys.has(check.key)) problems.push(`${where}: the key appears more than once`);
    keys.add(check.key);
    if (check.kind === 'requester_confirm') {
      confirmations += 1;
      if (confirmations === 2) {
        problems.push(`${where}: a plan asks the requester to confirm at most once`);
      }
      const found = findSuspectedSecrets(check.prompt);
      if (found.count > 0) {
        problems.push(
          `${where}: the prompt looks like it carries a credential (${found.count} suspected) — a plan does not carry credentials`,
        );
      }
      return;
    }
    // GO18: a review's own rules are `reviewShapeProblems`'s.
    if (check.kind === 'review') return;
    // OC-1: a reading-compare check's are `compareShapeProblems`'s.
    if (check.kind === 'observe_compare') return;
    if (check.kind === 'fact_predicate') {
      for (const problem of factSelectorProblems(check.fact)) problems.push(`${where}: ${problem}`);
    }
    // An absence check has no predicate: the gate's answer is the check.
    const expect =
      check.kind === 'fact_predicate'
        ? check.fact.expect
        : check.kind === 'observe_predicate'
          ? check.check.expect
          : undefined;
    if (!expect) return;
    for (const problem of lintPredicate(expect, lintBudget)) {
      problems.push(`${where}: ${problem}`);
    }
    for (const problem of predicateCredentialProblems(expect)) {
      problems.push(`${where}: ${problem}`);
    }
  });
  return problems;
}

/**
 * OC-1 (docs/reading-compare-check-design-2026-12-31.md §6.2): what a step's reading-compare checks
 * may say, before anything they refer to is looked up. The step declares an `outputSchema`: a
 * reading is a field of an output its Worker is held to report. Both paths are ones a value may be
 * taken by (`comparePathProblems`, spending from the plan's `lintBudget`) and carry no credential
 * among their literals; the reading's starts at properties the schema declares at its top and
 * selects nothing it rules out, as a binding's. Neither certainly selects what the relation does not
 * take — one value for `equals`, a list of them for `same_set`: such a check could only say, once the
 * step's work is done, that it cannot be made.
 */
function compareShapeProblems(
  step: WorkerPlanStep,
  lintBudget: PredicateLintBudget,
): readonly string[] {
  const problems: string[] = [];
  (step.acceptance ?? []).forEach((check, index) => {
    if (check.kind !== 'observe_compare') return;
    const where = `step "${step.key}": acceptance[${index}] "${check.key}"`;
    const { outputSchema: schema } = step;
    if (!schema) {
      problems.push(
        `${where}: the step declares no outputSchema — a reading is taken only from a declared output`,
      );
    }
    for (const problem of readingPathProblems(check, schema, lintBudget)) {
      problems.push(`${where}: reading: ${problem}`);
    }
    for (const problem of observedPathProblems(check, lintBudget)) {
      problems.push(`${where}: observe: ${problem}`);
    }
  });
  return problems;
}

function readingPathProblems(
  { reading: { path }, relation }: ObserveCompareCheck,
  schema: WorkerPlanStep['outputSchema'],
  lintBudget: PredicateLintBudget,
): readonly string[] {
  const problems = [
    ...comparePathProblems(path, 'output', lintBudget),
    ...pathCredentialProblems(path),
  ];
  if (problems.length > 0 || !schema) return problems;
  const undeclared = pathRootFields(path).filter(
    (field) => !Object.hasOwn(schema.properties ?? {}, field),
  );
  if (undeclared.length > 0) {
    return [
      `path "${path}" starts at ${undeclared.map((field) => quotedName(field)).join(', ')}, which the outputSchema does not declare at its top level`,
    ];
  }
  const ruledOut = bindingSchemaProblems(path, schema);
  if (ruledOut.length > 0) return ruledOut;
  const types = pathSchemaTypes(path, schema);
  const items = pathSchemaTypes(`${path}[0]`, schema);
  const takes = (said: readonly string[] | null, taken: readonly string[]) =>
    said === null || said.some((type) => taken.includes(type));
  const fits =
    relation === 'equals'
      ? takes(types, ['string', 'number', 'integer', 'boolean'])
      : takes(types, ['array']) && takes(items, ['string', 'number', 'integer']);
  return fits ? relationProblems(path, relation) : [notTaken(path, relation)];
}

function observedPathProblems(
  { observe: { path }, relation }: ObserveCompareCheck,
  lintBudget: PredicateLintBudget,
): readonly string[] {
  const problems = [
    ...comparePathProblems(path, 'answer', lintBudget),
    ...pathCredentialProblems(path),
  ];
  return problems.length > 0 ? problems : relationProblems(path, relation);
}

/** Whether `path` says by its own form that it selects what `relation` does not take. */
function relationProblems(path: string, relation: ObserveCompareRelation): readonly string[] {
  const selects = pathSelects(path);
  return selects === null || (selects === 'one') === (relation === 'equals')
    ? []
    : [notTaken(path, relation)];
}

const notTaken = (path: string, relation: ObserveCompareRelation): string =>
  relation === 'equals'
    ? `path "${path}" does not select one value — "equals" holds a text, a number or a boolean to another; compare lists with "same_set"`
    : `path "${path}" does not select a list of texts or numbers — "same_set" holds one such list to another; compare one value with "equals"`;

/** S11 GO18: the plan's reviews — at most {@link MAX_PLAN_REVIEW_CHECKS}, each reviewing steps of
 *  the plan (`stepKeys`) once each and scoring criteria whose keys are unique and whose
 *  descriptions carry nothing the credential review counts (the reviewer and every person reading
 *  the plan read them as written). */
function reviewShapeProblems(
  acceptance: readonly AcceptanceCheck[],
  steps: ReadonlyMap<string, PlanStep>,
): readonly string[] {
  const problems: string[] = [];
  let reviews = 0;
  acceptance.forEach((check, index) => {
    if (check.kind !== 'review') return;
    const where = `acceptance[${index}] "${check.key}"`;
    reviews += 1;
    if (reviews === MAX_PLAN_REVIEW_CHECKS + 1) {
      problems.push(`${where}: a plan has at most ${MAX_PLAN_REVIEW_CHECKS} review checks`);
    }
    const subjects = new Set<string>();
    for (const subject of check.subjects) {
      const reviewed = steps.get(subject);
      if (subjects.has(subject)) {
        problems.push(`${where}: reviews step "${subject}" more than once`);
      } else if (!reviewed) {
        problems.push(`${where}: reviews step "${subject}", which is not in the plan`);
      } else if (!isWorkerPlanStep(reviewed)) {
        problems.push(
          `${where}: reviews step "${subject}", an ${reviewed.kind} step — it produces nothing to review`,
        );
      }
      subjects.add(subject);
    }
    const criteria = new Set<string>();
    check.criteria.forEach((criterion, at) => {
      const named = `${where}: criteria[${at}] "${criterion.key}"`;
      if (criteria.has(criterion.key)) problems.push(`${named}: the key appears more than once`);
      criteria.add(criterion.key);
      const found = findSuspectedSecrets(criterion.description);
      if (found.count > 0) {
        problems.push(
          `${named}: the description looks like it carries a credential (${found.count} suspected) — a plan does not carry credentials`,
        );
      }
    });
  });
  return problems;
}

/** The credential review of the Objects a fact check names (S11 GO4c): no identity value may carry
 *  what the credential review counts — the plan is read by people and kept in every revision after
 *  it, and an identity is matched as written, so a credential there would also have to sit in the
 *  graph. Run with the plan and again before every check (`fact-check.ts`). */
export function factSelectorProblems(fact: FactCheck): readonly string[] {
  const problems: string[] = [];
  for (const [end, ref] of [
    ['source', fact.source],
    ['target', fact.target],
  ] as const) {
    if (!('identity' in ref)) continue;
    const found = findSuspectedSecrets(ref.identity, { secretFields: true });
    if (found.count > 0) {
      problems.push(
        `the ${end}'s identity looks like it carries a credential (${found.count} suspected) — a plan does not carry credentials`,
      );
    }
  }
  return problems;
}

/** The hints a valid plan carries — for the confirmation card (GO6), recorded with the revision's
 *  validation (`PlanHint`, `@nexttime/shared`). `acts`: a step of it can act (`plan-acts.ts`). */
export function planHints(
  plan: GoalPlan,
  { acts }: { readonly acts: boolean },
): readonly PlanHint[] {
  return [
    ...decidedByHints(plan).map((hint) => (acts ? { ...hint, planActs: true } : hint)),
    ...(acts ? [] : changeWithoutExecutionHints(plan)),
    ...reviewInputHints(plan),
  ];
}

/** RS2 (§5.3): the goal's own checks that expect a change of a plan in which no step can act. */
function changeWithoutExecutionHints(plan: GoalPlan): readonly PlanHint[] {
  const checkKeys = (plan.acceptance ?? [])
    .filter((check) => check.kind === 'observe_predicate' || check.kind === 'fact_predicate')
    .filter((check) => check.intent !== 'hold')
    .map((check) => check.key);
  if (checkKeys.length === 0) return [];
  return [
    {
      code: 'acceptance_change_without_execution',
      checkKeys,
      message: `no step of the plan can act on anything outside the platform, but ${checkKeys.map((key) => `acceptance check "${key}"`).join(', ')} must not hold before the work and must hold after it: if one holds already, the goal pauses before its first step — a goal that only looks says intent "hold" on the checks that hold already`,
    },
  ];
}

/** Legacy 1182: the steps whose output or files a reviewed step works from and that review does not
 *  name — its reviewer reads what its subjects produced and nothing else (`review.ts`
 *  `reviewerInput`), so a report scored alone is scored on its own word. In the plan's order. */
function reviewInputHints(plan: GoalPlan): readonly PlanHint[] {
  const unseen = new Set<string>();
  for (const check of plan.acceptance ?? []) {
    if (check.kind !== 'review') continue;
    for (const step of plan.steps) {
      if (!check.subjects.includes(step.key)) continue;
      const sources = [
        ...('bindings' in step ? (step.bindings ?? []).map((binding) => binding.from) : []),
        ...('filesFrom' in step ? (step.filesFrom ?? []) : []),
      ];
      for (const source of sources) if (!check.subjects.includes(source)) unseen.add(source);
    }
  }
  return plan.steps
    .filter((step) => unseen.has(step.key))
    .map((step) => ({
      code: 'review_input_unseen',
      stepKey: step.key,
      message: `a review scores a step that works from what step "${step.key}" produced, but does not name "${step.key}" in its subjects: its reviewer cannot see it, so it cannot tell what the scored step left out or got wrong — add "${step.key}" to the subjects when a criterion compares the two`,
    }));
}

/** Who decides, when no check the platform makes does. */
function decidedByHints(plan: GoalPlan): readonly PlanHint[] {
  const acceptance = plan.acceptance ?? [];
  if (acceptance.some((check) => isPlatformAcceptanceCheck(check.kind))) return [];
  // S11 GO18 (independent review N4: a hint, no confirmation added): reviews and
  // nothing else — no observation of the real state, no person — achieve the goal on a model's
  // scores alone, and whoever confirms the plan should know it.
  const reviewed = acceptance.some((check) => check.kind === 'review');
  const confirmed = acceptance.some((check) => check.kind === 'requester_confirm');
  if (reviewed && !confirmed) {
    return [
      {
        code: 'review_only',
        message:
          'the plan has no check the platform makes and asks no confirmation of the requester: the goal is achieved once its reviews pass, on a model’s scores alone',
      },
    ];
  }
  // S11 GO18 (UX acceptance of #1102): reviews and the requester's word — not the requester's
  // word alone: they confirm only once every review has passed (`confirm_goal_acceptance`), and
  // a review below its line fails the goal whatever they would say.
  if (reviewed) {
    return [
      {
        code: 'review_and_confirm',
        message:
          'the plan has no check the platform makes: the goal is achieved only when its reviews pass and the requester then confirms it',
      },
    ];
  }
  return [
    {
      code: 'requester_confirm_only',
      message:
        'the plan has no check the platform makes: the goal is achieved only when the requester confirms it',
    },
  ];
}

/** Whether an acceptance check of `kind` is one the platform makes — an observation (an absence
 *  the gate confirms among them) or a Fact it judges — rather than a person's word (I-G5: a goal
 *  achieved by check rests on at least one; goal/0011's `goal_runs_status_guard` counts the same
 *  kinds). */
export function isPlatformAcceptanceCheck(kind: GoalAcceptanceCheckKind): boolean {
  return kind === 'observe_predicate' || kind === 'observe_absent' || kind === 'fact_predicate';
}

/** RS2 (§5.3): whether the platform makes checks of the goal's own and each says `hold`: they would
 *  come out the same had the goal done nothing. */
export function expectsNoChange(acceptance: readonly AcceptanceCheck[]): boolean {
  const made = acceptance.filter((check) => isPlatformAcceptanceCheck(check.kind));
  return made.length > 0 && made.every((check) => 'intent' in check && check.intent === 'hold');
}

/** RS2 (§5.3, I-BL3): why a plan whose `acting` steps can act is refused when each check the platform
 *  makes says `hold`, at the first of them. */
function holdOnlyProblems(
  acceptance: readonly AcceptanceCheck[],
  acting: readonly string[],
): readonly string[] {
  if (acting.length === 0 || !expectsNoChange(acceptance)) return [];
  const index = acceptance.findIndex((check) => isPlatformAcceptanceCheck(check.kind));
  const steps = acting.map((key) => `step "${key}"`).join(', ');
  return [
    `acceptance[${index}] "${acceptance[index]?.key}": every check the platform makes says intent "hold", so none can tell whether the work was done, and ${steps} can act on something outside the platform — add a check that does not hold yet and that the work makes hold (one without intent), or, if ${acting.length === 1 ? 'that step only looks' : 'those steps only look'}, give ${acting.length === 1 ? 'it' : 'them'} spec.capabilities that execute nothing`,
  ];
}

/** The key and prompt of the implicit `requester_confirm` of a plan without acceptance checks. */
export const IMPLICIT_CONFIRM_KEY = 'requester_confirm';

/** Whether `plan` (a stored `plan_revisions.plan`) is valid and declares no acceptance check — the
 *  plan of a run that may be reported (C-006 TR3b): {@link roundAcceptance} would add the implicit
 *  confirmation to it, which a reported run never gets. */
export function declaresNoAcceptance(plan: unknown): boolean {
  const parsed = GoalPlanSchema.safeParse(plan);
  return parsed.success && (parsed.data.acceptance ?? []).length === 0;
}

/** The acceptance checks a verification round of `plan` (a stored `plan_revisions.plan`) is made
 *  of: its `acceptance`, or — without any — one `requester_confirm` asking about `statement`.
 *  `null` when the stored plan is not a valid plan. */
export function roundAcceptance(
  plan: unknown,
  statement: string,
): readonly AcceptanceCheck[] | null {
  const parsed = GoalPlanSchema.safeParse(plan);
  if (!parsed.success) return null;
  const acceptance = parsed.data.acceptance ?? [];
  if (acceptance.length > 0) return acceptance;
  return [{ kind: 'requester_confirm', key: IMPLICIT_CONFIRM_KEY, prompt: statement }];
}

/** What the paths of a step's bindings may do together ({@link pathVisits}): two that each do as
 *  much as one may. */
const MAX_STEP_PATH_VISITS = 256;

/**
 * S11 GO5d-1 (plan §4.5): a step's input bindings. Each takes from another step of the plan
 * (checked first, legacy 455), one it depends on (so that step has succeeded when an attempt
 * starts) and that declares an `outputSchema` (a binding takes
 * only from what a Worker is held to report); its `path` compiles and reads something
 * (`bindingPathProblems`), and selects nothing the upstream schema rules out
 * (`bindingSchemaProblems`: a field it closes off, a field of what is not an object, a position in
 * what is not a list). Where they put values: the input is an object, no two bindings put theirs at
 * the same field or one inside the other, and none where the written input already has a value —
 * one of them would silently win. Together their paths do no more than
 * {@link MAX_STEP_PATH_VISITS}: they are evaluated one after another when an attempt starts.
 *
 * GO19b: an operation step's bindings fill its `params` by the same rules.
 */
function bindingProblems(
  step: WorkerPlanStep | OperationPlanStep,
  steps: ReadonlyMap<string, PlanStep>,
): readonly string[] {
  const bindings = step.bindings ?? [];
  if (bindings.length === 0) return [];
  const problems: string[] = [];
  const [input, filled]: [unknown, string] =
    step.kind === 'operation' ? [step.params, 'params'] : [step.input, 'input'];
  if (input !== undefined && !isRecord(input)) {
    problems.push(
      `step "${step.key}": the input must be an object when the step has bindings — a binding fills a field of it`,
    );
  }
  const dependsOn = new Set(step.dependsOn ?? []);
  bindings.forEach((binding, index) => {
    const where = `step "${step.key}": bindings[${index}]`;
    const upstream = steps.get(binding.from);
    const reported = upstream && isWorkerPlanStep(upstream) ? upstream.outputSchema : undefined;
    // Whether the step it names exists comes first (legacy 455): "add it to dependsOn" cannot fix a
    // binding from a step the plan does not have, or from the step itself.
    if (binding.from === step.key) {
      problems.push(
        `${where}: takes from this step itself — a binding takes from a step this one depends on`,
      );
    } else if (!upstream) {
      problems.push(`${where}: takes from step "${binding.from}", which is not in the plan`);
    } else if (!dependsOn.has(binding.from)) {
      problems.push(
        `${where}: takes from step "${binding.from}", which this step does not depend on — add it to dependsOn`,
      );
    } else if (!reported) {
      problems.push(
        `${where}: step "${binding.from}" declares no outputSchema — a binding takes only from a declared output`,
      );
    }
    const pathProblems = bindingPathProblems(binding.path);
    for (const problem of pathProblems) problems.push(`${where}: ${problem}`);
    if (pathProblems.length === 0 && reported) {
      for (const problem of bindingSchemaProblems(binding.path, reported)) {
        problems.push(`${where}: ${problem} of step "${binding.from}"`);
      }
    }
    const earlier = bindings.findIndex(
      (other, j) => j < index && bindingTargetsOverlap(other, binding),
    );
    if (earlier !== -1) {
      problems.push(
        `${where}: puts its value at "${binding.to}", where bindings[${earlier}] puts its own at "${bindings[earlier]?.to}"`,
      );
    }
    const written = isRecord(input) ? writtenValueAt(input, binding.to) : null;
    if (written !== null) {
      problems.push(
        `${where}: the ${filled} already ${filled === 'params' ? 'have' : 'has'} a value at "${written}" — take it out of the ${filled}, or bind another field`,
      );
    }
  });
  const visits = bindings
    .filter((binding) => bindingPathProblems(binding.path).length === 0)
    .reduce((sum, binding) => sum + pathVisits(binding.path), 0);
  if (visits > MAX_STEP_PATH_VISITS) {
    problems.push(
      `step "${step.key}": its bindings together do too much on what they read — take fewer values, or simpler paths`,
    );
  }
  return problems;
}

/**
 * A3: the goal's deliverable, against the output its step declares — a field the step's Worker has to
 * report, and as text: a property at the top of the step's `outputSchema`, of type string alone,
 * that the schema requires. So a goal whose steps are done has something there to show. Every read
 * hides what a field with a secret's name holds, and shows a name with a character nobody sees
 * otherwise than the output's own key: neither is a deliverable.
 */
function deliverableProblems(
  deliverable: GoalDeliverable | undefined,
  steps: ReadonlyMap<string, PlanStep>,
): readonly string[] {
  if (deliverable === undefined) return [];
  const { field } = deliverable;
  const name = quotedName(field);
  const named = steps.get(deliverable.step);
  const step = `step "${deliverable.step}"`;
  if (!named) return [`deliverable: names ${step}, which is not in the plan`];
  if (!isWorkerPlanStep(named)) {
    return [`deliverable: names ${step}, an ${named.kind} step — it produces nothing to hand over`];
  }
  const schema = named.outputSchema;
  if (!schema) {
    return [
      `deliverable: ${step} declares no outputSchema — the deliverable is a field of a declared output`,
    ];
  }
  const property = Object.hasOwn(schema.properties ?? {}, field)
    ? schema.properties?.[field]
    : undefined;
  if (!property) {
    return [
      `deliverable: the outputSchema of ${step} declares no property ${name} at its top level`,
    ];
  }
  const problems: string[] = [];
  const types = [property.type ?? []].flat();
  if (types.length !== 1 || types[0] !== 'string') {
    problems.push(
      `deliverable: ${name} of ${step} is not declared as text — the deliverable is a text a person reads (type string)`,
    );
  }
  if (!(schema.required ?? []).includes(field)) {
    problems.push(
      `deliverable: the outputSchema of ${step} does not require ${name} — list it in required, so that the step cannot end without it`,
    );
  }
  if (namesASecretField(field)) {
    problems.push(
      `deliverable: every read hides what a field named ${name} holds — give the field another name`,
    );
  }
  if (visibleText(field) !== field) {
    problems.push(
      `deliverable: the name ${name} holds a character nobody sees — give the field a name without it`,
    );
  }
  return problems;
}

/**
 * S11 GO14: the steps whose files a step reads (`filesFrom`). Each is another step of the plan
 * (checked first, as a binding's `from`), one this step depends on — so it has ended before an
 * attempt of this one starts — and named once. What a step may read is what the run's current
 * revision says: the requester confirmed it, revised it, or — `filesFrom` being a minor change
 * (F4-A) — let the goal planner change it under `apply_minor`. The advancer mounts only these
 * steps' handoff directories, of this goal run (`step-files.ts`).
 */
function filesFromProblems(
  step: WorkerPlanStep,
  steps: ReadonlyMap<string, PlanStep>,
): readonly string[] {
  const filesFrom = step.filesFrom ?? [];
  if (filesFrom.length === 0) return [];
  const problems: string[] = [];
  const dependsOn = new Set(step.dependsOn ?? []);
  const seen = new Set<string>();
  filesFrom.forEach((from, index) => {
    const where = `step "${step.key}": filesFrom[${index}]`;
    const source = steps.get(from);
    if (seen.has(from)) {
      problems.push(`${where}: names step "${from}" again — name each step once`);
      return;
    }
    seen.add(from);
    if (from === step.key) {
      problems.push(
        `${where}: names this step itself — a step reads the files of a step it depends on`,
      );
    } else if (!source) {
      problems.push(`${where}: names step "${from}", which is not in the plan`);
    } else if (!dependsOn.has(from)) {
      problems.push(
        `${where}: names step "${from}", which this step does not depend on — add it to dependsOn`,
      );
    } else if (!isWorkerPlanStep(source)) {
      problems.push(`${where}: names step "${from}", an ${source.kind} step — it has no files`);
    }
  });
  return problems;
}

/** Whether two bindings put their values at the same field, or one inside the other's. */
export function bindingTargetsOverlap(
  a: Pick<StepBinding, 'to'>,
  b: Pick<StepBinding, 'to'>,
): boolean {
  return a.to === b.to || a.to.startsWith(`${b.to}.`) || b.to.startsWith(`${a.to}.`);
}

/** Where the written `input` already has a value that a binding to `to` would replace — `to`
 *  itself, or a field on the way to it that is not an object — or `null`. */
export function writtenValueAt(input: Record<string, unknown>, to: string): string | null {
  const fields = to.split('.');
  let at: Record<string, unknown> = input;
  for (const [i, field] of fields.entries()) {
    if (!Object.hasOwn(at, field)) return null;
    const value = at[field];
    if (i === fields.length - 1 || !isRecord(value)) return fields.slice(0, i + 1).join('.');
    at = value;
  }
  return null;
}

/** A step's reconcile declarations: one per action identity, each predicate accepted by the lint
 *  (spending from the plan's `lintBudget`); an absence call (no predicate) only as the call of an
 *  `observe_absent` acceptance check of the step or of the goal (`goalAcceptance`), whose baseline
 *  is what its "not there" is weighed against. An operation step (GO19b) declares its check alone:
 *  the action is its own. */
function reconcileShapeProblems(
  step: WorkerPlanStep | OperationPlanStep,
  goalAcceptance: readonly AcceptanceCheck[],
  lintBudget: PredicateLintBudget,
): readonly string[] {
  const problems: string[] = [];
  const check = (declared: StepReconcile['check'], where: string) => {
    for (const problem of reconcileCheckShapeProblems(
      declared,
      [...(step.acceptance ?? []), ...goalAcceptance],
      lintBudget,
    )) {
      problems.push(`${where}: ${problem}`);
    }
  };
  if (step.kind === 'operation') {
    if (step.reconcile) check(step.reconcile.check, `step "${step.key}": reconcile`);
    return problems;
  }
  const declarations = step.reconcile ?? [];
  declarations.forEach((declaration, index) => {
    const where = `step "${step.key}": reconcile[${index}]`;
    const same = declarations.findIndex(
      (other) =>
        other.action.gatekeeperId === declaration.action.gatekeeperId &&
        other.action.operation === declaration.action.operation &&
        isDeepStrictEqual(other.action.params ?? {}, declaration.action.params ?? {}),
    );
    if (same !== index) problems.push(`${where}: declares the same action as reconcile[${same}]`);
    check(declaration.check, where);
  });
  return problems;
}

/** One reconcile check; `accepted`: the acceptance checks whose baselines it may rest on. */
function reconcileCheckShapeProblems(
  check: StepReconcile['check'],
  accepted: readonly (AcceptanceCheck | WorkerStepAcceptanceCheck)[],
  lintBudget: PredicateLintBudget,
): readonly string[] {
  if (!('expect' in check)) {
    // S11 「门确认不存在」 reconcile: "not there" shows the removal took effect only if the platform
    // saw the thing there before the action (I-AB1) — the baseline of an absence acceptance check
    // with the same call, taken before the step starts (`absence-baselines.ts`, governance/0029).
    return accepted.some(
      (one) => one.kind === 'observe_absent' && isDeepStrictEqual(one.check, check),
    )
      ? []
      : [
          'an absence check shows the action took effect only if the platform saw the thing there before it — make the same call (Gatekeeper, Operation and params) in an observe_absent acceptance check of this step or of the goal: the platform looks with it before the step starts',
        ];
  }
  return [...lintPredicate(check.expect, lintBudget), ...predicateCredentialProblems(check.expect)];
}

/**
 * The credential review of a reconcile check's predicate (review #493 on #649): no literal it
 * compares with — a comparison's `value` or a literal in its path — may carry a value the
 * credential review counts (`governance/redaction`'s `findSuspectedSecrets`, call-argument rule:
 * what an approval asks a person to confirm and every audit copy redacts). Refused outright, not
 * confirmed with 「已核对凭据」 as an approval is: the check judges the result with exactly those
 * values redacted (`reconcile-check.ts`, `redactSuspectedSecrets`, the same rule), so such a
 * literal could never be matched — `eq` would never hold, `ne` always would — and it would sit
 * in the plan a person confirms and in every revision after it; there is nothing for a tick to
 * make work. Run with the plan and again before every check (`reconcile-check.ts`), so a value
 * the review learns to suspect later stops the check rather than quietly failing to match.
 */
export function predicateCredentialProblems(predicate: Predicate): readonly string[] {
  const problems: string[] = [];
  for (const literal of predicateLiterals(predicate)) {
    const found = findSuspectedSecrets(literal.value, { secretFields: true });
    if (found.count > 0) {
      problems.push(
        `a value compared at path "${literal.path}" looks like a credential (${found.count} suspected) — the check judges the result with such values redacted, so it could never match; a plan does not carry credentials`,
      );
    }
  }
  return problems;
}

/** At most this many places go into a refusal's details — the count stays exact. */
export const MAX_REFUSAL_PATHS = 20;

/** Call arguments a plan holds, as every read shows them: each suspected credential replaced by
 *  `[redacted]` (`redactSuspectedSecrets`, the call-argument rule `get_task` applies to a Task's
 *  input, legacy 184), with where (paths within `params`). */
export function paramsAsRead<T>(params: T): SuspectedSecrets & { readonly value: T } {
  const redacted = redactSuspectedSecrets(params, { secretFields: true });
  return { value: redacted.value as T, count: redacted.count, paths: redacted.paths };
}

type MapParams = <T>(params: T, at: string) => T;

/** `map` over the call arguments of what holds them in a plan or a Procedure: an Operation call's
 *  `params`, and an acceptance observation's (`at`: the holder's own path). */
function paramsMappers(map: MapParams) {
  const withParams = <V extends { readonly params?: Record<string, unknown> }>(
    value: V,
    at: string,
  ): V =>
    value.params === undefined ? value : { ...value, params: map(value.params, `${at}.params`) };
  const observation = <C extends AcceptanceCheck | WorkerStepAcceptanceCheck>(
    check: C,
    at: string,
  ): C =>
    check.kind === 'observe_predicate' || check.kind === 'observe_absent'
      ? { ...check, check: withParams(check.check, `${at}.check`) }
      : check.kind === 'observe_compare'
        ? { ...check, observe: withParams(check.observe, `${at}.observe`) }
        : check;
  /** What a step says as `acceptance`: each observation's `params` mapped, or nothing. */
  const acceptanceOf = <C extends WorkerStepAcceptanceCheck>(
    step: { readonly acceptance?: readonly C[] },
    at: string,
  ): { acceptance?: C[] } =>
    step.acceptance === undefined
      ? {}
      : {
          acceptance: step.acceptance.map((check, j) =>
            observation(check, `${at}.acceptance[${j}]`),
          ),
        };
  return { withParams, observation, acceptanceOf };
}

/** `plan` with each of its call arguments — a step's `input` (an operation step's `params`), a
 *  reconcile declaration's action and check `params`, every acceptance observation's `params` —
 *  mapped by `map` (`at`: its path in the plan); the rest as it is. */
function mapPlanParams(plan: GoalPlan, map: MapParams): GoalPlan {
  const { withParams, observation, acceptanceOf } = paramsMappers(map);
  const mapStep = (step: PlanStep, at: string): PlanStep => {
    if (step.kind === 'approval') return step;
    if (step.kind === 'operation') {
      return {
        ...withParams(step, at),
        ...(step.reconcile !== undefined
          ? { reconcile: { check: withParams(step.reconcile.check, `${at}.reconcile.check`) } }
          : {}),
        ...acceptanceOf(step, at),
      };
    }
    return {
      ...step,
      ...(step.input !== undefined ? { input: map(step.input, `${at}.input`) } : {}),
      ...(step.reconcile !== undefined
        ? {
            reconcile: step.reconcile.map((declaration, j) => ({
              ...declaration,
              action: withParams(declaration.action, `${at}.reconcile[${j}].action`),
              check: withParams(declaration.check, `${at}.reconcile[${j}].check`),
            })),
          }
        : {}),
      ...acceptanceOf(step, at),
    };
  };
  return {
    ...plan,
    steps: plan.steps.map((step, i) => mapStep(step, `steps[${i}]`)),
    ...(plan.acceptance !== undefined
      ? { acceptance: plan.acceptance.map((check, j) => observation(check, `acceptance[${j}]`)) }
      : {}),
  };
}

/**
 * The plan as every read shows its call arguments (`views.ts`, the module comment there): a step's
 * `input` (an operation step's `params`), a reconcile declaration's action and check `params`, every acceptance observation's
 * `params` — each under {@link paramsAsRead} — with how many values were replaced and where
 * (paths within the plan). The rest of the plan is read as a stored document ({@link planAsRead}).
 */
export function planParamsAsRead(plan: GoalPlan): {
  readonly plan: GoalPlan;
  readonly found: SuspectedSecrets;
} {
  let count = 0;
  const paths: string[] = [];
  const shown = mapPlanParams(plan, (params, at) => {
    const read = paramsAsRead(params);
    count += read.count;
    for (const path of read.paths) paths.push(path === '' ? at : `${at}.${path}`);
    return read.value;
  });
  return { plan: shown, found: { count, paths: paths.slice(0, MAX_REFUSAL_PATHS) } };
}

/**
 * The plan as every read shows it — its call arguments under {@link planParamsAsRead}, the rest as
 * a stored document (`shownFreeTextIn`: a suspected credential masked, an invisible character
 * spelled out, legacy 420). The one definition: `views.ts` reads a revision with it, and
 * {@link reviewRevisedPlan} compares a revision written from such a read against it.
 */
export function planAsRead(plan: GoalPlan): GoalPlan {
  return shownFreeTextIn(planParamsAsRead(plan).plan) as GoalPlan;
}

/** Legacy 454: a goal's Procedure start parameters as every read shows them — masked the way
 *  {@link planAsRead} masks the step inputs they were merged into. */
export function procedureParametersAsRead(
  parameters: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return shownFreeTextIn(paramsAsRead(parameters).value) as Record<string, unknown>;
}

/** Legacy 1175: a Procedure's steps as `find_procedures` shows them to an agent — read as a plan is
 *  ({@link planAsRead}): a worker step's `input`, an operation step's `params` and every observation's
 *  `params` as call arguments, the rest as a stored document. Publishing had a person confirm each
 *  suspected credential in them; a read an agent gets still never carries one. */
export function procedureStepsAsRead(steps: readonly ProcedureStep[]): ProcedureStep[] {
  const { withParams, observation, acceptanceOf } = paramsMappers(
    (params) => paramsAsRead(params).value,
  );
  const shown = steps.map((step): ProcedureStep => {
    switch (step.kind) {
      case 'worker':
        return {
          ...step,
          ...(step.input !== undefined ? { input: paramsAsRead(step.input).value } : {}),
          ...acceptanceOf(step, ''),
        };
      case 'operation':
        return {
          ...withParams(step, ''),
          ...(step.reconcile !== undefined
            ? { reconcile: { check: withParams(step.reconcile.check, '') } }
            : {}),
          ...acceptanceOf(step, ''),
        };
      case 'verify':
        return step.check === undefined ? step : { ...step, check: observation(step.check, '') };
      case 'approval':
        return step;
    }
  });
  return shownFreeTextIn(shown) as ProcedureStep[];
}

/** A place in a document a refusal names, from the document's own name: dot-separated, array
 *  items by their 0-based index (`steps[0].input.host` → `plan.steps.0.input.host`) — the form the
 *  console's plan editor finds the field by. */
export function refusalPlace(document: string, path: string): string {
  const dotted = path.replace(/\[(\d+)\]/g, '.$1');
  return dotted === '' ? document : `${document}.${dotted}`;
}

function planPlace(path: string): string {
  return refusalPlace('plan', path);
}

/**
 * S11 GO5c: a plan written by `propose_goal` or `revise_goal` carries nothing a read of it masks —
 * no suspected credential in its call arguments ({@link planParamsAsRead}) or anywhere else in it
 * (`findSuspectedSecrets`, the document rule every read shows the rest with: an acceptance prompt,
 * a predicate's literal), and no `[redacted]` mark copied from a read (`redactedPathsIn`). A gate
 * authenticates with the credentials configured on it; a plan is read by people on the
 * confirmation card and in every revision after it, and is kept as written. So what a plan says
 * reads back as written, and an editor opened on a read of it (GO6) loses nothing. Run on the
 * plan's shape ({@link planShape}) before its other problems, so a credential anywhere is refused
 * the one way. Throws `RedactedTextSubmittedError` or {@link TextCarriesCredentialsError}: `field`
 * the first place, `paths` / `suspectedSecretPaths` every place ({@link planPlace}). A plan stored
 * before this check keeps reading masked.
 */
export function refusePlanCredentials(plan: GoalPlan): void {
  const place = planPlace;
  const redacted = redactedPathsIn(plan).map(place);
  if (redacted.length > 0) throw new RedactedTextSubmittedError(redacted[0] as string, redacted);
  const { found } = planParamsAsRead(plan);
  // The rest of the plan, its call arguments left out: the call-argument rule already counted
  // every value in them the document rule would (review #493 on #704: a schema literal under a
  // secret-named key was counted again as its `[redacted]` copy).
  const rest = findSuspectedSecrets(mapPlanParams(plan, <T>() => ({}) as T));
  const count = found.count + rest.count;
  if (count === 0) return;
  const refused = [...new Set([...found.paths, ...rest.paths].map(place))].slice(
    0,
    MAX_REFUSAL_PATHS,
  );
  throw new TextCarriesCredentialsError(refused[0] ?? 'plan', count, refused);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A part of a revision as sent ({@link reviewRevisedPlan}): what to keep, and what its writer
 *  wrote of it — the part the checks read. */
interface Reviewed<T> {
  readonly value: T;
  readonly written: T;
}

/** What a writer wrote of a call sent exactly as read: nothing the read showed differently from
 *  what is stored (`original`, the same shape) — each such value left out (`null`), the shape
 *  kept for the checks to read the plan by. What the read shows as stored stays: it is the same
 *  value, and the checks find nothing in it but a `[redacted]` mark stored before they ran. A key
 *  the read showed differently — a credential written as a field name, masked (legacy 444) — is
 *  left out with all under it: the writer wrote none of it. */
function writtenOfRead(shown: unknown, original: unknown): unknown {
  if (Array.isArray(shown) && Array.isArray(original)) {
    return shown.map((item, i) => writtenOfRead(item, original[i]));
  }
  if (isRecord(shown) && isRecord(original)) {
    // `fromEntries` defines own properties, so a `"__proto__"` key stays a field.
    return Object.fromEntries(
      Object.entries(shown).flatMap(([key, inner]) =>
        Object.hasOwn(original, key) ? [[key, writtenOfRead(inner, original[key])]] : [],
      ),
    );
  }
  return isDeepStrictEqual(shown, original) ? shown : null;
}

/** One call of the plan sent against its read (`shown`) and what is stored (`original`) at the
 *  same place: sent exactly as read, it is the stored call; changed anywhere, or new, it is as
 *  sent — every value in it, a `[redacted]` left in it included. */
function reviewCall<T>(sent: T, shown: T | undefined, original: T | undefined): Reviewed<T> {
  if (shown === undefined || original === undefined || !isDeepStrictEqual(sent, shown)) {
    return { value: sent, written: sent };
  }
  return { value: original, written: writtenOfRead(shown, original) as T };
}

type Stored<T> = ReadonlyMap<string, { readonly original: T; readonly shown: T }>;

/** `originals` by key, each with its read (`shown`, in the same order). */
function byKey<T extends { readonly key: string }>(
  originals: readonly T[] | undefined,
  shown: readonly T[] | undefined,
): Stored<T> {
  return new Map(
    (originals ?? []).flatMap((original, i) => {
      const entry = shown?.[i];
      return entry === undefined ? [] : [[original.key, { original, shown: entry }] as const];
    }),
  );
}

/** Acceptance checks sent, each a call matched by key with the stored one. What a check says of the
 *  time before the work (RS2, `intent`) is no part of the call: it is as sent, whatever the rest. */
function reviewChecks<T extends { readonly key: string }>(
  sent: readonly T[],
  stored: Stored<T>,
): Reviewed<T[]> {
  const reviewed = sent.map((check) => {
    const match = stored.get(check.key);
    const call = reviewCall(
      withoutIntent(check),
      match && withoutIntent(match.shown),
      match && withoutIntent(match.original),
    );
    const intent = 'intent' in check ? { intent: check.intent } : {};
    return { value: { ...call.value, ...intent }, written: { ...call.written, ...intent } };
  });
  return {
    value: reviewed.map((check) => check.value),
    written: reviewed.map((check) => check.written),
  };
}

/** A step sent against the stored step of its key: each of its calls on its own. A step that is not
 *  a Worker's (GO19), on either side, is one call. */
function reviewStep(
  step: PlanStep,
  match: { readonly original: PlanStep; readonly shown: PlanStep } | undefined,
): Reviewed<PlanStep> {
  if (match === undefined) return { value: step, written: step };
  const { original, shown } = match;
  if (!isWorkerPlanStep(step) || !isWorkerPlanStep(original) || !isWorkerPlanStep(shown)) {
    return reviewCall(step, shown, original);
  }
  const value: Record<string, unknown> = { ...step };
  const written: Record<string, unknown> = { ...step };
  // Its Worker with its input: another Worker would get the stored input.
  if (step.input !== undefined && isDeepStrictEqual(step.worker, shown.worker)) {
    const input = reviewCall(step.input, shown.input, original.input);
    value.input = input.value;
    written.input = input.written;
  }
  // Each reconcile action and check by its place — kept only while the list is as long as read,
  // so a declaration taken out or added lines up none after it.
  if (
    step.reconcile !== undefined &&
    step.reconcile.length === shown.reconcile?.length &&
    step.reconcile.length === original.reconcile?.length
  ) {
    const declarations = step.reconcile.map((declaration, j) => {
      const action = reviewCall(
        declaration.action,
        shown.reconcile?.[j]?.action,
        original.reconcile?.[j]?.action,
      );
      const check = reviewCall(
        declaration.check,
        shown.reconcile?.[j]?.check,
        original.reconcile?.[j]?.check,
      );
      return {
        value: { ...declaration, action: action.value, check: check.value },
        written: { ...declaration, action: action.written, check: check.written },
      };
    });
    value.reconcile = declarations.map((declaration) => declaration.value);
    written.reconcile = declarations.map((declaration) => declaration.written);
  }
  // Its acceptance checks by key, as the plan's are.
  if (step.acceptance !== undefined) {
    const checks = reviewChecks(step.acceptance, byKey(original.acceptance, shown.acceptance));
    value.acceptance = checks.value;
    written.acceptance = checks.written;
  }
  // GO5d-1: its output schema and its bindings, each one call — free text a read spells out
  // differently (an invisible character in a property name or a path) stays as stored unless the
  // writer changed it.
  if (step.outputSchema !== undefined) {
    const schema = reviewCall(step.outputSchema, shown.outputSchema, original.outputSchema);
    value.outputSchema = schema.value;
    written.outputSchema = schema.written;
  }
  if (step.bindings !== undefined) {
    const bindings = reviewCall(step.bindings, shown.bindings, original.bindings);
    value.bindings = bindings.value;
    written.bindings = bindings.written;
  }
  // S11 GO8a: its WorkerSpec, one call — its instructions are free text a read spells out
  // differently, kept as stored unless the writer changed the WorkerSpec.
  if (step.spec !== undefined) {
    const spec = reviewCall(step.spec, shown.spec, original.spec);
    value.spec = spec.value;
    written.spec = spec.written;
  }
  return { value: value as PlanStep, written: written as PlanStep };
}

/**
 * S11 GO5c (decisions on #704; review #501 on #702 §2; review #493 on #704): a revision written in
 * an editor opened on a read of the plan holds what it did not touch as the read showed it
 * ({@link planAsRead}, the one definition `get_goal` reads a revision with: a credential masked,
 * an invisible character spelled out) — not what is stored, and not what
 * {@link refusePlanCredentials} passes. What is left as read keeps what is stored, call by call:
 *
 * - a step and one of the plan's own acceptance checks are matched by key with the entry of that
 *   key in `stored` (the revision it is based on);
 * - in it, each call — a step's Worker with its input, one reconcile action or check (by its place,
 *   only while the step's reconcile list is as long as read), one acceptance check (the step's by
 *   key too) — sent exactly as read is the stored call; changed anywhere, every value in it is as
 *   sent. The read shows every masked value as the same `[redacted]`, so a value given back on
 *   its own would follow a row or a declaration deleted or moved, or go to another host, gate or
 *   Worker; a `[redacted]` left in a changed call is refused at its place. A step's `outputSchema`
 *   and its `bindings` are each one call too (GO5d-1), and so is its WorkerSpec (GO8a).
 *
 * Fields outside the calls (`dependsOn`, `nested`, `maxAttempts`, RS2 a check's `intent`) are as
 * sent and decide nothing here. Then {@link refusePlanCredentials} checks only what this writer wrote, at its place in the
 * submitted plan. Nothing stored is revealed, and nothing moves between keys. Returns the plan to
 * validate, compare with the revisions before it (`samePlanEntry`) and store. The requester
 * revises, and — S11 GO9a — the goal planner proposes for them (`planner.ts`): it reads the plan as
 * read too and is held to this same rule, so a stored value it gives back stays in the call it was
 * stored in, unchanged, and what it proposes runs only once the requester accepts it
 * (`decide.ts`). Were others to write revisions (an admin agent), this rule needs another look — a
 * stored value given back in a new context would carry it there.
 *
 * A3: the plan's `deliverable` is one call too.
 */
export function reviewRevisedPlan(submitted: GoalPlan, stored: GoalPlan): GoalPlan {
  const read = planAsRead(stored);
  const storedSteps = byKey(stored.steps, read.steps);
  const steps = submitted.steps.map((step) => reviewStep(step, storedSteps.get(step.key)));
  const acceptance =
    submitted.acceptance === undefined
      ? undefined
      : reviewChecks(submitted.acceptance, byKey(stored.acceptance, read.acceptance));
  const deliverable =
    submitted.deliverable === undefined
      ? undefined
      : reviewCall(submitted.deliverable, read.deliverable, stored.deliverable);
  refusePlanCredentials({
    steps: steps.map((step) => step.written),
    ...(acceptance !== undefined ? { acceptance: acceptance.written } : {}),
    ...(deliverable !== undefined ? { deliverable: deliverable.written } : {}),
  });
  return {
    steps: steps.map((step) => step.value),
    ...(acceptance !== undefined ? { acceptance: acceptance.value } : {}),
    ...(deliverable !== undefined ? { deliverable: deliverable.value } : {}),
  };
}

/** A dependency cycle as the keys along it (first key repeated at the end), or null. */
function findCycle(steps: readonly PlanStep[]): readonly string[] | null {
  const dependsOn = new Map(steps.map((step) => [step.key, step.dependsOn ?? []]));
  const state = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];
  const visit = (key: string): readonly string[] | null => {
    const seen = state.get(key);
    if (seen === 'done') return null;
    if (seen === 'visiting') return [...path.slice(path.indexOf(key)), key];
    state.set(key, 'visiting');
    path.push(key);
    for (const next of dependsOn.get(key) ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    path.pop();
    state.set(key, 'done');
    return null;
  };
  for (const step of steps) {
    const cycle = visit(step.key);
    if (cycle) return cycle;
  }
  return null;
}

/** What plan validation reads beyond the workspace's own rows. */
export interface PlanReferenceSources {
  /** The model ids a step's WorkerSpec `model` may name (the llm-proxy catalog, as legacy 302's
   *  publish check reads it); read only when one sets a model. Absent: not checked. */
  readonly modelCatalog?: () => Promise<ReadonlySet<string>>;
}

export interface PlanValidationOptions extends PlanReferenceSources {
  /** The steps of the run only observe, whatever they declare (`GoalRunRow.readOnly`, I-T3). Left
   *  out: they may act. */
  readonly readOnly?: boolean;
  /** The plan in force, when this one revises it. */
  readonly base?: GoalPlan;
}

/** {@link parsePlan}, then every approval step's gate must be there, every operation step's Operation
 *  one it can call ({@link pinnedOperation}), and every other step's worker a
 *  published `kind='worker'` version in the
 *  workspace — what `invoke_worker` would accept today. `requester` (legacy 492): the goal's
 *  requester, whom the problems are for — another principal's WorkerDefinition draft does not
 *  exist for them (I16), so neither its status nor its kind is named.
 *
 *  S11 GO8a: a step's WorkerSpec names only what is there ({@link workerSpecProblems}) — what the
 *  requester may hold of it, and whether its Skills are published, is its admission's
 *  (`application/task/step-attempt.ts`): hints on the confirmation card, a pause when it starts.
 *
 *  RS2 (I-BL3): a plan that can act has a check that expects a change among those the platform makes
 *  ({@link holdOnlyProblems}). One with no such check at all is taken: whoever confirms it decides,
 *  and its hints say so.
 *
 *  GO19b (I-G13): the plan returned names, in each operation step, the definition it is pinned to. An
 *  entry `base` holds just so is left as it is, whatever became of its Operation since: a gate that
 *  refreshes its interface would otherwise let nobody revise a plan that used it, not even its
 *  budget, and naming the new definition on a step that already acted makes it another step, which
 *  would act again. One that has not started is held to its definition when it does. */
export async function validatePlan(
  client: PoolClient,
  workspaceId: string,
  plan: unknown,
  requester: string,
  options: PlanValidationOptions = {},
): Promise<RunnablePlan> {
  const { readOnly = false, base, ...sources } = options;
  const parsed = parsePlan(plan);
  const problems: string[] = [];
  const steps: RunnablePlanStep[] = [];
  /** Steps whose definition is not there for the requester: nothing else is said of it. */
  const unseen = new Set<string>();
  let viewer: DraftViewer | null | undefined;
  // S11 GO9a: the goal planner's family is the platform's, for planning rounds only — its Worker
  // reads a planning Task's input, so as a step it could do nothing useful.
  const plannerFamily = await findGoalPlannerFamily(client, workspaceId);
  // S11 GO18: so is the goal reviewer's, for review checks only.
  const reviewerFamily = await findGoalReviewerFamily(client, workspaceId);
  for (const step of parsed.steps) {
    if (step.kind === 'approval') {
      // Who may decide depends on the gate, never on how it is reached: any gate the console lists
      // may be named.
      const { approver } = step;
      if (
        approver.kind === 'gate' &&
        (await existingGatekeeperIds(client, workspaceId, [approver.gatekeeperId])).size === 0
      ) {
        problems.push(
          `step "${step.key}": approver: Gatekeeper ${approver.gatekeeperId} is not enabled in this workspace`,
        );
      }
      steps.push(step);
      continue;
    }
    if (step.kind === 'operation') {
      const where = `step "${step.key}"`;
      if (readOnly) {
        problems.push(`${where}: a read-only run takes no action — leave its operation steps out`);
      }
      const pinned =
        base !== undefined && samePlanEntry(base, parsed, step.key)
          ? { operation: step.operation }
          : await pinnedOperation(client, workspaceId, step.operation);
      if ('problem' in pinned) problems.push(`${where}: operation: ${pinned.problem}`);
      else steps.push({ ...step, operation: pinned.operation });
      if (step.reconcile) {
        for (const problem of await observationCheckProblems(
          client,
          workspaceId,
          step.reconcile.check,
        )) {
          problems.push(`${where}: reconcile: check: ${problem}`);
        }
      }
      problems.push(...(await stepAcceptanceProblems(client, workspaceId, requester, step)));
      continue;
    }
    steps.push(step);
    const definition = await getWorkerDefinition(client, workspaceId, step.worker);
    const ref = `${step.worker.definitionId}@${step.worker.version}`;
    if (!definition || (definition.status === 'draft' && definition.proposedBy !== requester)) {
      problems.push(`step "${step.key}": WorkerDefinition ${ref} does not exist`);
      unseen.add(step.key);
    } else if (step.worker.definitionId === plannerFamily) {
      problems.push(
        `step "${step.key}": WorkerDefinition ${ref} is the goal planner's; it plans goals and does not run a step`,
      );
    } else if (step.worker.definitionId === reviewerFamily) {
      problems.push(
        `step "${step.key}": WorkerDefinition ${ref} is the goal reviewer's; it reviews goals and does not run a step`,
      );
    } else if (definition.kind !== 'worker') {
      problems.push(`step "${step.key}": WorkerDefinition ${ref} is ${definition.kind}-kind`);
    } else if (definition.status !== 'published') {
      problems.push(`step "${step.key}": WorkerDefinition ${ref} is ${definition.status}`);
    }
    if (step.spec !== undefined) {
      viewer ??= await planViewer(client, workspaceId, requester);
      for (const problem of await workerSpecProblems(
        client,
        workspaceId,
        viewer,
        step.spec,
        sources,
      )) {
        problems.push(`step "${step.key}": spec: ${problem}`);
      }
    }
    for (const [index, declaration] of (step.reconcile ?? []).entries()) {
      const where = `step "${step.key}": reconcile[${index}]`;
      for (const problem of await reconcileReferenceProblems(client, workspaceId, declaration)) {
        problems.push(`${where}: ${problem}`);
      }
    }
    problems.push(...(await stepAcceptanceProblems(client, workspaceId, requester, step)));
  }
  for (const [index, check] of (parsed.acceptance ?? []).entries()) {
    const where = `acceptance[${index}] "${check.key}"`;
    const found =
      check.kind === 'review'
        ? await reviewModelProblems(client, workspaceId, requester, check.model, sources)
        : await acceptanceReferenceProblems(client, workspaceId, requester, check);
    for (const problem of found) problems.push(`${where}: ${problem}`);
  }
  const acting = await actingStepKeys(client, workspaceId, parsed, { readOnly });
  problems.push(
    ...holdOnlyProblems(
      parsed.acceptance ?? [],
      acting.filter((key) => !unseen.has(key)),
    ),
  );
  if (problems.length > 0) throw new GoalPlanValidationError(problems);
  return { ...parsed, steps };
}

/** What a step's acceptance checks refer to ({@link acceptanceReferenceProblems}). */
async function stepAcceptanceProblems(
  client: PoolClient,
  workspaceId: string,
  requester: string,
  step: { readonly key: string; readonly acceptance?: readonly WorkerStepAcceptanceCheck[] },
): Promise<readonly string[]> {
  const problems: string[] = [];
  for (const [index, check] of (step.acceptance ?? []).entries()) {
    const where = `step "${step.key}": acceptance[${index}] "${check.key}"`;
    for (const problem of await acceptanceReferenceProblems(
      client,
      workspaceId,
      requester,
      check,
    )) {
      problems.push(`${where}: ${problem}`);
    }
  }
  return problems;
}

/** GO19b (I-G13): the Operation an operation step calls, with the definition published now — or why it
 *  cannot be one: its gate not enabled, no published Operation of that name, one the platform cut
 *  off or one that only observes, or the entry names a definition that is not the published one. What
 *  the requester may do on the gate is theirs to lose at any time, and is asked when the step starts
 *  (`raiseGovernedRequest`). */
async function pinnedOperation(
  client: PoolClient,
  workspaceId: string,
  operation: OperationPlanStep['operation'],
): Promise<{ readonly operation: OperationPlanStep['operation'] } | { readonly problem: string }> {
  const { gatekeeperId, name, digest } = operation;
  const named = JSON.stringify(name);
  if (!(await getGatekeeper(client, workspaceId, gatekeeperId))) {
    return { problem: `Gatekeeper ${gatekeeperId} is not enabled in this workspace` };
  }
  const published = await getPublishedOperation(client, workspaceId, gatekeeperId, name);
  if (!published) return { problem: `${named} is not a published Operation of its Gatekeeper` };
  const { mode } = published.operation;
  if (mode !== 'execute') {
    return {
      problem: `${named} is ${mode}-class — an operation step acts; what only looks is an acceptance check, or a Worker's step`,
    };
  }
  const policy = await readGatekeeperPlatformPolicy(client, workspaceId, gatekeeperId);
  const cutOff = operationPlatformStatus(policy, name);
  if (cutOff.disabled) {
    return {
      problem:
        cutOff.reason === 'gatekeeper_detached'
          ? `${named}: its Gatekeeper is detached from this workspace`
          : `${named} is disabled by the platform`,
    };
  }
  const live = operationRecordDigestOrNull(published);
  if (live === null) return { problem: `the published definition of ${named} is unreadable` };
  if (digest !== undefined && digest !== live) {
    return {
      problem: `${named} is not published in the definition the step names (digest) — leave digest out to take the one published now`,
    };
  }
  return { operation: { ...operation, digest: live } };
}

/** GO19b: why the goal planner's `candidate` is refused for an operation step `base` does not hold just
 *  so. It may keep one or take it out; whoever adds or changes one is a person, until the
 *  proposals' own schema takes them (GO19b-4, design §12). */
export function newOperationStepProblems(base: GoalPlan, candidate: GoalPlan): readonly string[] {
  return candidate.steps
    .filter((step) => step.kind === 'operation' && !samePlanEntry(base, candidate, step.key))
    .map(
      (step) =>
        `step "${step.key}": a planner adds or changes no operation step — keep the one of the plan in force as it is, take it out, or do the work in a Worker's step`,
    );
}

/** Who reads the Skill registry for the plan's requester (`null`: they are not a principal of the
 *  workspace — every Skill a WorkerSpec names then reads as not there). */
async function planViewer(
  client: PoolClient,
  workspaceId: string,
  requester: string,
): Promise<DraftViewer | null> {
  const result = await client.query<{ role: DraftViewer['role'] }>(
    'select role from principals where workspace_id = $1 and id = $2',
    [workspaceId, requester],
  );
  const role = result.rows[0]?.role;
  return role === undefined ? null : { principalId: requester, role };
}

const WORKER_CEILING: ReadonlySet<string> = new Set(WORKER_CEILING_CAPABILITIES);

/**
 * S11 GO8a: what a step's WorkerSpec names that is not there, field by field — refused with the
 * plan (400), the way legacy 302 refuses a WorkerDefinition that names what is not there:
 *   - `capabilities`: a name a Worker can never hold (outside the Worker ceiling);
 *   - `gates`, `observeScope`: a Gatekeeper this workspace does not have;
 *   - `skills`: a Skill not there for the requester — none by that name or id, or a draft someone
 *     else proposed (I16; a draft they may see, or a deprecated Skill, is the admission's);
 *   - `model`: a model the llm-proxy catalog does not offer, when `sources` reads it.
 * Its `instructions` are free text the plan's credential review already reads
 * (`refusePlanCredentials`).
 */
export async function workerSpecProblems(
  client: PoolClient,
  workspaceId: string,
  viewer: DraftViewer | null,
  spec: WorkerSpec,
  sources: PlanReferenceSources = {},
): Promise<readonly string[]> {
  const problems: string[] = [];
  const quoted = (values: readonly string[]) =>
    values.map((value) => JSON.stringify(value)).join(', ');
  const outside = [...new Set(spec.capabilities ?? [])].filter((name) => !WORKER_CEILING.has(name));
  if (outside.length > 0) {
    problems.push(`capabilities a Worker can never hold: ${quoted(outside)}`);
  }
  const gateRefs = [...new Set([...(spec.gates ?? []), ...(spec.observeScope ?? [])])];
  const gatekeepers = await existingGatekeeperIds(client, workspaceId, gateRefs);
  for (const field of ['gates', 'observeScope'] as const) {
    const missing = [...new Set(spec[field] ?? [])].filter((id) => !gatekeepers.has(id));
    if (missing.length > 0) {
      problems.push(`${field} — Gatekeepers this workspace does not have: ${quoted(missing)}`);
    }
  }
  if (spec.skills !== undefined) {
    const missing =
      viewer === null
        ? [...new Set(spec.skills)]
        : (await classifySkillRefs(client, workspaceId, viewer, spec.skills)).missing;
    if (missing.length > 0) problems.push(`skills that are not there: ${quoted(missing)}`);
  }
  if (spec.model !== undefined && sources.modelCatalog) {
    const offered = await sources.modelCatalog();
    if (!offered.has(spec.model)) {
      problems.push(`model — one the llm-proxy catalog does not offer: ${quoted([spec.model])}`);
    }
  }
  return problems;
}

/** S11 GO18: a review's `model`, when it names one — offered by the llm-proxy catalog (when
 *  `sources` reads it) and allowed by the requester's workspace (AgentPolicy `allowedModels`).
 *  Checked again when the review starts (`review.ts`): either can change. */
async function reviewModelProblems(
  client: PoolClient,
  workspaceId: string,
  requester: string,
  model: string | undefined,
  sources: PlanReferenceSources,
): Promise<readonly string[]> {
  if (model === undefined) return [];
  const problems: string[] = [];
  if (sources.modelCatalog && !(await sources.modelCatalog()).has(model)) {
    problems.push(`model — one the llm-proxy catalog does not offer: ${JSON.stringify(model)}`);
  }
  const allowed = await requesterAllowedModels(client, workspaceId, requester);
  if (allowed.length > 0 && !allowed.includes(model)) {
    problems.push(`model — one this workspace does not allow: ${JSON.stringify(model)}`);
  }
  return problems;
}

/** What an acceptance check refers to, as of now: an observation's what
 *  {@link observationCheckProblems} accepts — an absence check's Operation declaring, besides,
 *  which answers mean "does not exist" (without, nothing it answers could meet the check); a fact
 *  check's Objects named by id exist in the workspace for its requester (legacy 704: an Operation
 *  draft they may not see does not), and one named by identity is one an identity
 *  could ever name ({@link factIdentityProblems}; it may be created by the goal's own work; a link
 *  type is not checked against the ontology here). */
async function acceptanceReferenceProblems(
  client: PoolClient,
  workspaceId: string,
  requester: string,
  check: AcceptanceCheck | WorkerStepAcceptanceCheck,
): Promise<readonly string[]> {
  if (check.kind === 'requester_confirm' || check.kind === 'review') return [];
  if (check.kind === 'observe_compare') {
    return (await observationCheckProblems(client, workspaceId, check.observe)).map(
      (problem) => `observe: ${problem}`,
    );
  }
  if (check.kind === 'observe_predicate' || check.kind === 'observe_absent') {
    return (await observationCheckProblems(client, workspaceId, check.check)).map(
      (problem) => `check: ${problem}`,
    );
  }
  const problems: string[] = [];
  const viewer = await factCheckViewer(client, workspaceId, requester);
  for (const [end, ref] of [
    ['source', check.fact.source],
    ['target', check.fact.target],
  ] as const) {
    if (!('objectId' in ref)) {
      for (const problem of await factIdentityProblems(
        client,
        workspaceId,
        requester,
        viewer,
        ref,
      )) {
        problems.push(`fact: the ${end}'s ${problem}`);
      }
      continue;
    }
    if (!(await objectExists(client, workspaceId, viewer, ref))) {
      problems.push(`fact: the ${end} Object ${ref.objectId} does not exist in this workspace`);
    }
  }
  return problems;
}

/** How many of an ObjectType's Objects {@link factIdentityProblems} reads to see how the type's
 *  identities are written (which fields, which JSON types) — bounded, so a large type costs a
 *  proposal no more than this. */
const IDENTITY_SAMPLE = 1000;

/** JSON's name for a value's type, as Postgres `jsonb_typeof` gives it. */
function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value === 'object' ? 'object' : typeof value;
}

/**
 * Legacy 466: why a fact check's Object named by ObjectType and identity could never be the one
 * the check means. Such an Object is matched as written — `objects.identity_key` equal to the
 * identity, as jsonb (`fact-check.ts`, and goal/0007's `goal_fact_endpoint_is` in the database) —
 * so `"3"` is not `3`, and a field more or fewer is another identity: a wrong one used to leave the
 * check waiting forever for evidence that could not exist, with nothing said.
 *
 * An Object of that type with exactly this identity already in the workspace settles it: the
 * check names something that is there. Otherwise the identity must be one such an Object could be
 * written with:
 *   - **its fields** are the ObjectType's `identityKey`, no more and no fewer, when the requester's
 *     ontology declares one — unless an Object of the type in the workspace is identified by
 *     exactly these fields: a gate's observe and a Worker's result write identities as they come,
 *     not held to the ontology (`submit_observations` is), so a shape the graph already holds is
 *     one its writers use;
 *   - **each value's JSON type** is one the type's Objects in the workspace store that field with,
 *     when they store it at all — the ontology declares no property types, so what the graph holds
 *     is the only evidence of them.
 * Both read at most {@link IDENTITY_SAMPLE} of the type's Objects. An ObjectType the ontology does
 * not declare has no key to check (an `observed` Link reaches anything a gate observes), only its
 * stored types. Nothing here reads a Fact or a property. Every read is the requester's
 * (`viewer`, legacy 704): an Operation draft they may not see neither settles it nor shapes it.
 */
async function factIdentityProblems(
  client: PoolClient,
  workspaceId: string,
  requester: string,
  viewer: GraphReadViewer,
  ref: Extract<FactObjectRef, { objectType: string }>,
): Promise<readonly string[]> {
  const exact = await client.query(
    `select 1 from objects o
      where o.workspace_id = $1 and o.object_type = $2 and o.identity_key = $3::jsonb
        and not ${operationDraftHiddenSql('o', '$4', '$5')}
      limit 1`,
    [
      workspaceId,
      ref.objectType,
      JSON.stringify(ref.identity),
      viewer.seesEveryDraft,
      viewer.principalId,
    ],
  );
  if ((exact.rowCount ?? 0) > 0) return [];

  const problems: string[] = [];
  const type = quotedName(ref.objectType);
  const fields = Object.keys(ref.identity);
  const declared = await getType(client, workspaceId, requester, ref.objectType);
  const identityKey = declared?.kind === 'object' ? declared.identityKey : undefined;
  if (identityKey && identityKey.length > 0) {
    const missing = identityKey.filter((field) => !fields.includes(field));
    const extra = fields.filter((field) => !identityKey.includes(field));
    if (
      (missing.length > 0 || extra.length > 0) &&
      !(await someObjectIdentifiedBy(client, workspaceId, viewer, ref.objectType, fields))
    ) {
      const names = (list: readonly string[]) => list.map((field) => quotedName(field)).join(', ');
      const parts = [
        missing.length > 0 ? `${names(missing)} missing` : '',
        extra.length > 0 ? `${names(extra)} not part of it` : '',
      ].filter((part) => part !== '');
      problems.push(
        `identity does not have the fields of ObjectType ${type}'s identityKey (${names(identityKey)}): ${parts.join('; ')} — and no ${type} Object in this workspace is identified by these fields, so none could match`,
      );
    }
  }

  const stored = await client.query<{ field: string; types: string[] }>(
    `select e.key as field,
            array_agg(distinct jsonb_typeof(e.value) order by jsonb_typeof(e.value)) as types
       from (select s.identity_key from objects s
              where s.workspace_id = $1 and s.object_type = $2
                and jsonb_typeof(s.identity_key) = 'object'
                and not ${operationDraftHiddenSql('s', '$5', '$6')}
              limit $4) o
       cross join lateral jsonb_each(o.identity_key) e
      where e.key = any($3::text[])
      group by e.key`,
    [
      workspaceId,
      ref.objectType,
      fields,
      IDENTITY_SAMPLE,
      viewer.seesEveryDraft,
      viewer.principalId,
    ],
  );
  const storedTypes = new Map(stored.rows.map((row) => [row.field, row.types]));
  for (const field of fields) {
    const types = storedTypes.get(field);
    const value = ref.identity[field];
    const written = jsonTypeOf(value);
    if (!types || types.includes(written)) continue;
    problems.push(
      `identity field ${quotedName(field)} is a ${written} (${boundedEcho(JSON.stringify(value))}), but the ${type} Objects in this workspace store it as ${types.length === 1 ? 'a ' : ''}${types.join(' or ')} — an identity is matched as written`,
    );
  }
  return problems;
}

/** Whether one of the first {@link IDENTITY_SAMPLE} `objectType` Objects in the workspace is
 *  identified by exactly `fields` (jsonb keys are unique, as are an object's own keys: holding all
 *  of them and as many is the same set). */
async function someObjectIdentifiedBy(
  client: PoolClient,
  workspaceId: string,
  viewer: GraphReadViewer,
  objectType: string,
  fields: readonly string[],
): Promise<boolean> {
  const found = await client.query(
    `select 1
       from (select s.identity_key from objects s
              where s.workspace_id = $1 and s.object_type = $2
                and jsonb_typeof(s.identity_key) = 'object'
                and not ${operationDraftHiddenSql('s', '$5', '$6')}
              limit $4) o
      where o.identity_key ?& $3::text[]
        and (select count(*) from jsonb_object_keys(o.identity_key)) = cardinality($3::text[])
      limit 1`,
    [workspaceId, objectType, fields, IDENTITY_SAMPLE, viewer.seesEveryDraft, viewer.principalId],
  );
  return (found.rowCount ?? 0) > 0;
}

async function objectExists(
  client: PoolClient,
  workspaceId: string,
  viewer: GraphReadViewer,
  ref: Extract<FactObjectRef, { objectId: string }>,
): Promise<boolean> {
  const result = await client.query(
    `select 1 from objects o
      where o.workspace_id = $1 and o.id = $2
        and not ${operationDraftHiddenSql('o', '$3', '$4')}`,
    [workspaceId, ref.objectId, viewer.seesEveryDraft, viewer.principalId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Legacy 704: who a fact check's Objects are read for — its requester, as every graph read is
 * narrowed for a viewer (`substrate/graph/operation-draft-visibility.ts`): an Operation draft they
 * may not see is not there, at proposal ({@link validatePlan}: neither "does not exist" nor an
 * identity's shape or stored types may tell one apart) and when the check is judged
 * (`fact-check.ts`). A requester who is no principal of the workspace sees no draft.
 */
export async function factCheckViewer(
  client: PoolClient,
  workspaceId: string,
  requester: string,
): Promise<GraphReadViewer> {
  const viewer = await planViewer(client, workspaceId, requester);
  return {
    principalId: requester,
    seesEveryDraft: viewer !== null && seesEveryDraft(viewer.role),
  };
}

/** What a reconcile declaration refers to, as of now: its action a published execute-class
 *  Operation of a registered Gatekeeper; its check what {@link observationCheckProblems} accepts. */
async function reconcileReferenceProblems(
  client: PoolClient,
  workspaceId: string,
  declaration: StepReconcile,
): Promise<readonly string[]> {
  const problems: string[] = [];
  const { action, check } = declaration;
  const actionGate = await getGatekeeper(client, workspaceId, action.gatekeeperId);
  const actionOperation = actionGate
    ? await getPublishedOperation(client, workspaceId, action.gatekeeperId, action.operation)
    : null;
  if (!actionGate) {
    problems.push(`action: Gatekeeper ${action.gatekeeperId} is not enabled in this workspace`);
  } else if (!actionOperation) {
    problems.push(`action: "${action.operation}" is not a published Operation of its Gatekeeper`);
  } else if (actionOperation.operation.mode !== 'execute') {
    problems.push(`action: "${action.operation}" is ${actionOperation.operation.mode}-class`);
  }

  for (const problem of await observationCheckProblems(client, workspaceId, check)) {
    problems.push(`check: ${problem}`);
  }
  return problems;
}

/** What an observation the platform makes for the requester — a reconcile check, an acceptance
 *  check — refers to, as of now: what `observe_operation` would let anyone in the workspace call
 *  (`observeRefusal` without a member's own exclusions — the requester's are applied when the
 *  observation is made, `platform-observation.ts`), with params the credential review lets
 *  through; for an absence check (no predicate, nor the path of a value to compare), an Operation
 *  whose published definition declares which answers mean "does not exist"
 *  (`operationAbsentAnswers`, part A) and whose publisher confirmed the gate's credentials can see
 *  what it looks up (`absentAnswersReview`, B-a). */
async function observationCheckProblems(
  client: PoolClient,
  workspaceId: string,
  check: ObservationCheck | ObservationAbsenceCheck | ObserveCompareDeclaration['observe'],
): Promise<readonly string[]> {
  const gatekeeper = await getGatekeeper(client, workspaceId, check.gatekeeperId);
  const published = await getPublishedOperation(
    client,
    workspaceId,
    check.gatekeeperId,
    check.operation,
  );
  const refusal = observeRefusal(NO_OBSERVE_EXCLUSIONS, {
    gatekeeperId: check.gatekeeperId,
    gateEnabled: gatekeeper !== null,
    operationName: check.operation,
    publishedMode: published?.operation.mode,
    platformPolicy: await readGatekeeperPlatformPolicy(client, workspaceId, check.gatekeeperId),
  });
  if (refusal) return [`"${check.operation}" cannot be observed (${refusal.reason})`];
  if (!('expect' in check) && !('path' in check) && published) {
    if (!operationAbsentAnswers(published.operation)) {
      return [
        `"${check.operation}" declares no answer that means the thing looked up does not exist (binding absent_statuses / absent_exit_codes), so nothing it answers could meet an absence check`,
      ];
    }
    // B-a: what such an answer proves rests on the publisher's confirmation that the gate's
    // credentials can see what it looks up — a version published without one is not asked.
    if (!published.absentAnswersReview) {
      return [
        `"${check.operation}" was published without a person confirming that the gate's credentials can see what it looks up, so its "not there" answer proves nothing — publish a version of it with that confirmation (publish_operation absentAnswersReviewed)`,
      ];
    }
  }
  if (gatekeeper) {
    try {
      reviewObserveParams(gatekeeper.name, check.operation, check.params ?? {});
    } catch (err) {
      return [err instanceof Error ? err.message : String(err)];
    }
  }
  return [];
}

/** The plan entry with `key`, read from a stored plan (`plan_revisions.plan`) — `null` when the
 *  plan has no such step or the entry is not a valid step. */
export function planStep(plan: unknown, key: string): PlanStep | null {
  const entry = rawPlanEntry(plan, key);
  if (entry === undefined) return null;
  const parsed = PlanStepSchema.safeParse(entry);
  return parsed.success ? parsed.data : null;
}

/** GO19: the kind of the plan entry with `key` in a stored plan — `worker` when the entry does not
 *  say, as every one written before there were others does not. */
export function storedStepKind(plan: unknown, key: string): GoalStepKind {
  const entry = rawPlanEntry(plan, key) as { readonly kind?: unknown } | undefined;
  const kind = GoalStepKindSchema.safeParse(entry?.kind);
  return kind.success ? kind.data : 'worker';
}

function rawPlanEntry(plan: unknown, key: string): unknown {
  if (!plan || typeof plan !== 'object') return undefined;
  const steps = (plan as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return undefined;
  return steps.find(
    (step) => step && typeof step === 'object' && (step as { key?: unknown }).key === key,
  );
}

/** Whether `key`'s entry is the same in both plans — the whole entry, compared as JSON values, as
 *  the I-G2 monitor compares them (`goal-invariant-checks.ts`: equality, not containment). The
 *  advancer re-checks this before it marks a step ready (a StepRun's definition is its entry in the
 *  revision that introduced it; if the current plan dropped or changed it, the step is not part of
 *  the current plan, whatever its row says). */
export function samePlanEntry(introducedIn: unknown, current: unknown, key: string): boolean {
  const before = rawPlanEntry(introducedIn, key);
  const now = rawPlanEntry(current, key);
  return before !== undefined && now !== undefined && isDeepStrictEqual(before, now);
}
