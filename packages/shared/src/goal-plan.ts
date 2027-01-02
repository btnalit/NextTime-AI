import { z } from 'zod';
import type { GoalCheckBaselineStatus, GoalStepKind } from './enums.js';
import {
  MAX_OUTPUT_PROBLEMS,
  OUTPUT_SCHEMA_MAX_PROPERTY_NAME_CHARS,
  OutputProblemSchema,
  StepOutputSchemaSchema,
} from './output-schema.js';
import {
  FactCheckSchema,
  ObservationAbsenceCheckSchema,
  ObservationCheckSchema,
  PREDICATE_PATH_MAX,
} from './predicate.js';
import { ActionRequestDecidersWireSchema } from './wire/action-deciders.js';
import { MAX_DECLARED_TOKEN_BUDGET } from './worker-definition.js';

/**
 * goal-plan (S11 GO5a; plan §4.3, §4.5–§4.7): the shape of a GoalRun's plan, its budget and what a
 * revision decides about a step it removes — the structure only, shared by the kernel that
 * validates and runs plans and by the wire that shows them (`wire/goal.ts`; the console's goal
 * pages, GO6). What each field means and the checks a plan passes beyond its shape (dependencies
 * acyclic, every reference published, predicates linted, no credentials) are the kernel's
 * `application/goal/plan.ts` — its module comment is the reference. A step is one of three kinds
 * (GO19, `GOAL_STEP_KIND_VALUES`): `worker` and `approval` steps are written and run, an `operation`
 * step is refused in a new plan so far. Unknown fields are refused rather than ignored: a field the platform
 * does not act on must not look like it is in force.
 */

export const STEP_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const MAX_PLAN_STEPS = 50;
export const MAX_STEP_ATTEMPTS = 5;
export const DEFAULT_MAX_ATTEMPTS = 3;
/** The serialized plan, inputs included — a plan is reviewed by a person on a confirmation card. */
export const MAX_PLAN_BYTES = 256 * 1024;
/** Reconcile declarations one step carries at most. */
export const MAX_STEP_RECONCILE_DECLARATIONS = 8;
/** Acceptance checks one plan carries at most. */
export const MAX_PLAN_ACCEPTANCE_CHECKS = 16;
/** Acceptance checks one step carries at most. */
export const MAX_STEP_ACCEPTANCE_CHECKS = 8;
/** The longest prompt a `requester_confirm` check asks with. */
export const MAX_ACCEPTANCE_PROMPT_CHARS = 2000;
/** S11 GO5b: the longest reason a revision records — a sentence or two for the revision timeline. */
export const MAX_REVISION_REASON_CHARS = 2000;
/** S11 GO5b: the longest note a person gives with a goal's outcome or a finding about an action. */
export const MAX_GOAL_NOTE_CHARS = 2000;
/** S11 GO5c: the longest statement a goal is proposed with — what the requester wants, in a few
 *  sentences; the plan carries the detail. */
export const MAX_GOAL_STATEMENT_CHARS = 2000;
/** Legacy 1052 (C-006 TR4b): how much of a goal's statement a request its step made carries
 *  (`ActionRequestWire.fromGoalStep`) — its first line, at most this many characters (code points). */
export const GOAL_STEP_STATEMENT_MAX_CHARS = 200;
/** S11 GO5c: the longest idempotency key `propose_goal` takes. */
export const MAX_GOAL_IDEMPOTENCY_KEY_CHARS = 200;
/** S11 GO10: the autonomous planning rounds a GoalRun opens with no step succeeding and no person
 *  acting in between; at this many the next failure pauses the run `no_progress` for a person
 *  instead of opening another round. A platform constant, not a budget field. */
export const GOAL_PLANNER_NO_PROGRESS_LIMIT = 3;

/** S11 GO18: review checks one plan carries at most — each starts a reviewer Worker. */
export const MAX_PLAN_REVIEW_CHECKS = 4;
/** S11 GO18: steps one review check reviews at most (each one's output, and its files). */
export const MAX_REVIEW_SUBJECTS = 8;
/** S11 GO18: criteria one review check scores at most. */
export const MAX_REVIEW_CRITERIA = 8;
/** S11 GO18: the longest description of what a criterion asks for. */
export const MAX_REVIEW_CRITERION_CHARS = 1000;
/** S11 GO18: the highest weight a criterion carries (the lowest is 1). */
export const REVIEW_WEIGHT_MAX = 5;
/** S11 GO18: the highest score a reviewer gives a criterion (the lowest is 0). */
export const REVIEW_SCORE_MAX = 4;

/** S11 GO5d-1: input bindings one step carries at most. */
export const MAX_STEP_BINDINGS = 16;
/** S11 GO14: earlier steps whose files one step reads, at most — each is one read-only mount. */
export const MAX_STEP_FILES_FROM = 8;
/** S11 GO14: what worker-supervisor finds an earlier step's handoff directory to be for a later
 *  step of the same goal (its `upstream-files.ts` has the checks):
 *   - `kept`: there, the goal's, its Task no longer running — it can be mounted;
 *   - `running`: a container of that Task still runs (it has just reported) — look again shortly;
 *   - `missing`: gone (retention removed it, or the Task ran before the platform kept such files);
 *   - `not_owned`: its owner marker is missing or names another workspace or goal run;
 *   - `not_a_directory`: the handoff directory is a link, a FIFO, a file — not a directory. */
export const STEP_FILES_STATE_VALUES = [
  'kept',
  'running',
  'missing',
  'not_owned',
  'not_a_directory',
] as const;
export type StepFilesState = (typeof STEP_FILES_STATE_VALUES)[number];
/** S11 GO5d-1: where a binding puts its value in the step's input — field names separated by
 *  dots, at most 8 deep (`host`, `target.hosts`). Fields only, no array positions: a binding fills
 *  a field, it does not splice a list. */
export const BINDING_TARGET_PATTERN =
  /^[A-Za-z_][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z_][A-Za-z0-9_-]{0,63}){0,7}$/;
const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const StepKeySchema = z.string().regex(STEP_KEY_PATTERN);

/** S11 GO3d: how the platform reconciles one action of the step. Its check is an observation and
 *  a predicate over the result, or — S11 「门确认不存在」, for an action that removes something — an
 *  absence call with no predicate: the gate confirming the thing is not there shows the removal
 *  took effect. */
export const StepReconcileSchema = z
  .object({
    action: z
      .object({
        gatekeeperId: z.guid(),
        operation: z.string().min(1).max(200),
        params: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    check: z.union([ObservationCheckSchema, ObservationAbsenceCheckSchema]),
  })
  .strict();

export type StepReconcile = z.infer<typeof StepReconcileSchema>;

/** An acceptance check the platform observes: the goal's and a step's (S11 GO4a, GO4b). */
const ObservePredicateCheckSchema = z
  .object({
    kind: z.literal('observe_predicate'),
    key: StepKeySchema,
    check: ObservationCheckSchema,
  })
  .strict();

/** An acceptance check the platform observes to confirm something is not there: the goal's and a
 *  step's (S11 「门确认不存在」 B). */
const ObserveAbsentCheckSchema = z
  .object({
    kind: z.literal('observe_absent'),
    key: StepKeySchema,
    check: ObservationAbsenceCheckSchema,
  })
  .strict();

/** An acceptance check the platform judges on a Fact of the graph: the goal's and a step's (S11
 *  GO4c). */
const FactPredicateCheckSchema = z
  .object({
    kind: z.literal('fact_predicate'),
    key: StepKeySchema,
    fact: FactCheckSchema,
  })
  .strict();

/** S11 GO4b: one acceptance check of a step — never one that waits on a person. */
export const StepAcceptanceCheckSchema = z.discriminatedUnion('kind', [
  ObservePredicateCheckSchema,
  ObserveAbsentCheckSchema,
  FactPredicateCheckSchema,
]);

export type StepAcceptanceCheck = z.infer<typeof StepAcceptanceCheckSchema>;

/** OC-0: what the two values of a reading-compare check are held to — `equals`: one scalar on each
 *  side, equal as JSON; `same_set`: a list of scalars on each side, the same whatever their order
 *  and repeats. */
export const OBSERVE_COMPARE_RELATION_VALUES = ['equals', 'same_set'] as const;
export type ObserveCompareRelation = (typeof OBSERVE_COMPARE_RELATION_VALUES)[number];

const ComparePathSchema = z.string().trim().min(1).max(PREDICATE_PATH_MAX);

/**
 * OC-0 (docs/reading-compare-check-design-2026-12-31.md §6.1): a reading-compare check — a value the
 * step's Worker reported, against one the platform observes for itself. `reading.path` takes the
 * value from the step's own accepted output; `observe` is the observe-class Operation the platform
 * asks, with the `path` that takes the other value from its answer (both JMESPath, the expressions
 * predicates use); `relation` is what the two must be to each other. Only a Worker step has an
 * output to read, so only its acceptance may hold one (I-OC7). This version reads one a later
 * version stored and makes none: see {@link WorkerStepAcceptanceCheckSchema}.
 */
export const ObserveCompareCheckSchema = z
  .object({
    kind: z.literal('observe_compare'),
    key: StepKeySchema,
    reading: z.object({ path: ComparePathSchema }).strict(),
    observe: ObservationAbsenceCheckSchema.extend({ path: ComparePathSchema }).strict(),
    relation: z.enum(OBSERVE_COMPARE_RELATION_VALUES),
  })
  .strict();

export type ObserveCompareCheck = z.infer<typeof ObserveCompareCheckSchema>;

/** One acceptance check of a stored Worker step: {@link StepAcceptanceCheckSchema}, or a
 *  reading-compare check (OC-0). What a plan being written may hold is
 *  {@link StepAcceptanceCheckSchema} alone. */
export const WorkerStepAcceptanceCheckSchema = z.discriminatedUnion('kind', [
  ...StepAcceptanceCheckSchema.options,
  ObserveCompareCheckSchema,
]);

export type WorkerStepAcceptanceCheck = z.infer<typeof WorkerStepAcceptanceCheckSchema>;

/** OC-0: whether this version makes a step's acceptance check — a reading-compare check is a later
 *  version's to make: a plan with one is neither taken nor run here. */
export function isStepCheckMade(check: WorkerStepAcceptanceCheck): check is StepAcceptanceCheck {
  return check.kind !== 'observe_compare';
}

/**
 * S11 GO5d-1 (plan §4.5): one input binding of a step — the value its attempt's input gets at `to`
 * comes from step `from`'s output, read with the JMESPath `path` (the expressions predicates use).
 * The advancer assembles the input when an attempt starts, from the output of `from`'s attempt that
 * succeeded; what the kernel checks of a binding is `application/goal/plan.ts`'s.
 */
export const StepBindingSchema = z
  .object({
    to: z
      .string()
      .regex(BINDING_TARGET_PATTERN, 'must be field names separated by dots, e.g. target.host')
      .refine((to) => !to.split('.').some((field) => RESERVED_FIELD_NAMES.has(field)), {
        message: 'goes through __proto__, constructor or prototype',
      }),
    from: StepKeySchema,
    path: z.string().trim().min(1).max(PREDICATE_PATH_MAX),
  })
  .strict();

export type StepBinding = z.infer<typeof StepBindingSchema>;

/** S11 GO8a: the longest responsibility statement a WorkerSpec adds to its base's prompt. */
export const MAX_WORKER_SPEC_INSTRUCTIONS_CHARS = 8000;
/** S11 GO8a: entries one WorkerSpec list (Skills, gates, capabilities, observation scope) holds at
 *  most. */
export const MAX_WORKER_SPEC_LIST = 64;
/** S11 GO8a: the most tokens a WorkerSpec may declare for one attempt of its step — legacy 967
 *  stage 4: the same bound as a WorkerDefinition's `tokenBudget`. */
export const MAX_WORKER_SPEC_TOKEN_BUDGET = MAX_DECLARED_TOKEN_BUDGET;

const WorkerSpecRefSchema = z.string().trim().min(1).max(200);

/**
 * S11 GO8a (plan §3.1, §4.4, I-G8): the Worker one step wants this time — its plan entry's
 * `worker` (a published WorkerDefinition) as the base, with what this step sets differently. Each
 * field present replaces the base's: `instructions` is added after the base's system prompt (it
 * never replaces it); `skills` (published names or ids, as a WorkerDefinition names them),
 * `gates`, `capabilities` and `model` replace the base's lists and model; `observeScope` is the
 * gates the step's Task may observe (S11 GO11, `tasks.observe_scope`); `tokenBudget` is each
 * attempt's budget in place of the definition's or the workspace default — legacy 967 stage 4:
 * it may be more than the default, never more than the workspace's `task.max_token_budget` nor
 * what is left of the goal's. `capabilities` without `assert_fact` declares a step that writes no
 * Facts, whatever its base says (legacy 1186): the kernel refuses each one its report asserts.
 *
 * A WorkerSpec is never published and never reused: GO16 proposes a combination that kept working
 * as a WorkerDefinition. Whether a step with one may start is the kernel's admission
 * (`application/task/step-attempt.ts`): what it runs with never goes beyond the Worker ceiling and
 * what the requester holds, whatever the WorkerSpec says.
 */
export const WorkerSpecSchema = z
  .object({
    instructions: z
      .string()
      .max(MAX_WORKER_SPEC_INSTRUCTIONS_CHARS)
      .regex(/\S/, 'says nothing')
      .optional(),
    skills: z.array(WorkerSpecRefSchema).max(MAX_WORKER_SPEC_LIST).optional(),
    gates: z.array(z.guid()).max(MAX_WORKER_SPEC_LIST).optional(),
    capabilities: z.array(WorkerSpecRefSchema).max(MAX_WORKER_SPEC_LIST).optional(),
    model: WorkerSpecRefSchema.optional(),
    observeScope: z.array(z.guid()).max(MAX_WORKER_SPEC_LIST).optional(),
    tokenBudget: z.number().int().positive().max(MAX_WORKER_SPEC_TOKEN_BUDGET).optional(),
  })
  .strict()
  .refine((spec) => Object.values(spec).some((value) => value !== undefined), {
    message: 'sets nothing — leave the spec out to run the Worker as it is',
  });

export type WorkerSpec = z.infer<typeof WorkerSpecSchema>;

/** S11 GO16a: the fields a WorkerSpec may set, in the order they are listed — what
 *  `get_worker_definition_stats` names of a combination (never their content). */
export const WORKER_SPEC_FIELD_VALUES = [
  'instructions',
  'skills',
  'gates',
  'capabilities',
  'model',
  'observeScope',
  'tokenBudget',
] as const satisfies readonly (keyof WorkerSpec)[];
export type WorkerSpecField = (typeof WORKER_SPEC_FIELD_VALUES)[number];
export const WorkerSpecFieldSchema = z.enum(WORKER_SPEC_FIELD_VALUES);

/** What `spec` sets, in {@link WORKER_SPEC_FIELD_VALUES} order. */
export function workerSpecFieldsOf(spec: WorkerSpec): WorkerSpecField[] {
  return WORKER_SPEC_FIELD_VALUES.filter((field) => spec[field] !== undefined);
}

/** What the plan of a goal says of a step whose Worker runs it — the kind an entry that does not
 *  say one is (GO19). */
export const WorkerPlanStepSchema = z
  .object({
    key: StepKeySchema,
    kind: z.literal('worker').optional(),
    worker: z
      .object({
        definitionId: z.guid(),
        version: z.number().int().positive(),
      })
      .strict(),
    /** S11 GO8a: what this step's Worker sets differently from `worker`. */
    spec: WorkerSpecSchema.optional(),
    input: z.unknown().optional(),
    dependsOn: z.array(StepKeySchema).max(MAX_PLAN_STEPS).optional(),
    /** Read here so a stored plan that says it still parses; the kernel's plan check refuses
     *  `nested: true` (legacy 981): a step's Worker has no `invoke_worker` tool to act on it. */
    nested: z.boolean().optional(),
    maxAttempts: z.number().int().min(1).max(MAX_STEP_ATTEMPTS).optional(),
    reconcile: z.array(StepReconcileSchema).min(1).max(MAX_STEP_RECONCILE_DECLARATIONS).optional(),
    acceptance: z
      .array(WorkerStepAcceptanceCheckSchema)
      .min(1)
      .max(MAX_STEP_ACCEPTANCE_CHECKS)
      .optional(),
    /** S11 GO5d-1: the structured output the step's Worker reports (`output-schema.ts`). */
    outputSchema: StepOutputSchemaSchema.optional(),
    /** S11 GO5d-1: inputs the step takes from earlier steps' outputs. */
    bindings: z.array(StepBindingSchema).min(1).max(MAX_STEP_BINDINGS).optional(),
    /** S11 GO14: earlier steps whose files this step reads — what each one's Worker left in its
     *  handoff directory (`/workspace/out`), mounted read-only at `/upstream/<key>` for every
     *  attempt of this step. Like `bindings`, only from steps this one depends on; the step does
     *  not start without all of them (the plan's checks: `kernel` `application/goal/plan.ts`). */
    filesFrom: z.array(StepKeySchema).min(1).max(MAX_STEP_FILES_FROM).optional(),
  })
  .strict();

export type WorkerPlanStep = z.infer<typeof WorkerPlanStepSchema>;

/** GO19 (design §7.1): how the platform checks whether an operation step's own action took effect
 *  when its outcome is unknown — a `StepReconcile` whose action is the step itself. */
export const OperationStepReconcileSchema = StepReconcileSchema.pick({ check: true });

/**
 * GO19 (docs/procedure-steps-in-goals-design-2026-12-22.md §7.1): a step that is one call of a
 * published execute-class Operation. The platform raises it for the goal's requester as an
 * ActionRequest: no Worker, no output and no files for a later step to take. Confirming the plan
 * does not approve it — policy and approval decide the request when it is raised. `digest`: the
 * Operation's published definition the plan was made against, written by the kernel. `bindings` put
 * their values in `params`.
 */
export const OperationPlanStepSchema = z
  .object({
    key: StepKeySchema,
    kind: z.literal('operation'),
    operation: z
      .object({
        gatekeeperId: z.guid(),
        name: z.string().min(1).max(200),
        digest: z.string().min(1).max(200).optional(),
      })
      .strict(),
    params: z.record(z.string(), z.unknown()).optional(),
    bindings: z.array(StepBindingSchema).min(1).max(MAX_STEP_BINDINGS).optional(),
    dependsOn: z.array(StepKeySchema).max(MAX_PLAN_STEPS).optional(),
    maxAttempts: z.number().int().min(1).max(MAX_STEP_ATTEMPTS).optional(),
    reconcile: OperationStepReconcileSchema.optional(),
    acceptance: z
      .array(StepAcceptanceCheckSchema)
      .min(1)
      .max(MAX_STEP_ACCEPTANCE_CHECKS)
      .optional(),
  })
  .strict();

export type OperationPlanStep = z.infer<typeof OperationPlanStepSchema>;

/** GO19 (design §19 D1): how long an approval step waits for its person when the plan does not say,
 *  and the bounds of what it may say — five minutes to seven days. */
export const DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS = 24 * 60 * 60;
export const MIN_STEP_APPROVAL_TIMEOUT_SECONDS = 5 * 60;
export const MAX_STEP_APPROVAL_TIMEOUT_SECONDS = 7 * 24 * 60 * 60;

/** GO19 (design §8.3): who may decide an approval step — the goal's requester, or whoever may
 *  approve actions on a gate (the requester themselves only when `requesterMayDecide`). */
export const StepApproverSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('requester') }).strict(),
  z
    .object({
      kind: z.literal('gate'),
      gatekeeperId: z.guid(),
      requesterMayDecide: z.boolean().optional(),
    })
    .strict(),
]);

export type StepApprover = z.infer<typeof StepApproverSchema>;

/**
 * GO19 (design §7.1): a checkpoint — a person answers `prompt` before the steps that depend on it
 * may start. A checkpoint of the plan, not a control: it approves no action, and a plan without it
 * exempts none (design I-G14).
 */
export const ApprovalPlanStepSchema = z
  .object({
    key: StepKeySchema,
    kind: z.literal('approval'),
    prompt: z.string().max(MAX_ACCEPTANCE_PROMPT_CHARS).regex(/\S/, 'says nothing to decide'),
    approver: StepApproverSchema,
    timeoutSeconds: z
      .number()
      .int()
      .min(MIN_STEP_APPROVAL_TIMEOUT_SECONDS)
      .max(MAX_STEP_APPROVAL_TIMEOUT_SECONDS)
      .optional(),
    dependsOn: z.array(StepKeySchema).max(MAX_PLAN_STEPS).optional(),
  })
  .strict();

export type ApprovalPlanStep = z.infer<typeof ApprovalPlanStepSchema>;

/** A step of a stored plan, whichever kind it is — what a plan read back holds. A plan being
 *  written is held to {@link ProposedGoalPlanSchema}. */
export const PlanStepSchema = z.discriminatedUnion('kind', [
  WorkerPlanStepSchema,
  OperationPlanStepSchema,
  ApprovalPlanStepSchema,
]);

export type PlanStep = z.infer<typeof PlanStepSchema>;

/** The kind of a plan's step: `worker` when the entry does not say. */
export function planStepKind(step: Pick<PlanStep, 'kind'>): GoalStepKind {
  return step.kind ?? 'worker';
}

/** Whether a Worker runs `step`: the one kind that has Tasks (GO19, I-G10). */
export function isWorkerPlanStep(step: PlanStep): step is WorkerPlanStep {
  return planStepKind(step) === 'worker';
}

/** GO19b: how long a person has to approve an action before its request expires, in seconds (the
 *  kernel's default, `APPROVAL_TIMEOUT_MS`). */
export const DEFAULT_ACTION_APPROVAL_TIMEOUT_SECONDS = 24 * 60 * 60;

/** GO19a: the most time the people a plan asks can still take, in seconds: a checkpoint — or, GO19b,
 *  an action — under `waiting`, asked already, for the seconds it has left; the other checkpoints
 *  under `toAsk` for as long as they may wait, and the operation steps under `toApprove`, whose
 *  action a person has to approve, for as long as a request of one does. Those one after another on
 *  one line of dependencies are added up, those side by side are not. Waiting counts against the
 *  goal's wall clock (I-G6). A cycle — a plan still being written may hold one — counts once. */
export function longestApprovalWait(
  steps: readonly {
    readonly key: string;
    readonly kind?: PlanStep['kind'];
    readonly dependsOn?: readonly string[] | undefined;
    readonly timeoutSeconds?: number | undefined;
  }[],
  toAsk: ReadonlySet<string>,
  waiting: ReadonlyMap<string, number> = new Map(),
  toApprove: ReadonlySet<string> = new Set(),
): number {
  const byKey = new Map(steps.map((step) => [step.key, step]));
  const known = new Map<string, number>();
  const until = (key: string): number => {
    const found = known.get(key);
    if (found !== undefined) return found;
    known.set(key, 0);
    const step = byKey.get(key);
    const asks =
      step?.kind === 'approval' && toAsk.has(key)
        ? (step.timeoutSeconds ?? DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS)
        : step?.kind === 'operation' && toApprove.has(key)
          ? DEFAULT_ACTION_APPROVAL_TIMEOUT_SECONDS
          : 0;
    const asked = step?.kind === 'approval' || step?.kind === 'operation';
    const own = asked ? (waiting.get(key) ?? asks) : 0;
    const seconds = Math.max(0, ...(step?.dependsOn ?? []).map(until)) + own;
    known.set(key, seconds);
    return seconds;
  };
  return Math.max(0, ...steps.map((step) => until(step.key)));
}

/** The acceptance checks `step` declares; an approval step declares none (GO19). */
export function stepAcceptance(step: PlanStep): readonly WorkerStepAcceptanceCheck[] {
  return step.kind === 'approval' ? [] : (step.acceptance ?? []);
}

/** S11 GO18: one thing a review check scores — what good looks like, and how much it counts. */
export const ReviewCriterionSchema = z
  .object({
    key: StepKeySchema,
    description: z.string().max(MAX_REVIEW_CRITERION_CHARS).regex(/\S/, 'says nothing to score'),
    weight: z.number().int().min(1).max(REVIEW_WEIGHT_MAX),
  })
  .strict();
export type ReviewCriterion = z.infer<typeof ReviewCriterionSchema>;

/**
 * S11 GO18 (plan §4.6; `s11-w4/go18-default-plan.md`): an independent review of what the steps
 * named in `subjects` produced — their accepted output and their files — against `criteria`. The
 * reviewer Worker the platform starts scores each criterion 0–{@link REVIEW_SCORE_MAX} (or says it
 * cannot); the check passes when the weighted points reach `passAt` percent of the most it could
 * score (`goal-review.ts` `reviewDerivation`, the kernel's arithmetic, never the reviewer's word).
 * `model`: the model it reviews with — by default the requester's, like the goal planner's. The
 * goal's own acceptance only (a step's never waits on a review), and the criteria are never shown
 * to the steps' Workers or the goal planner (the kernel's `application/goal/review.ts`).
 */
export const ReviewCheckSchema = z
  .object({
    kind: z.literal('review'),
    key: StepKeySchema,
    subjects: z.array(StepKeySchema).min(1).max(MAX_REVIEW_SUBJECTS),
    criteria: z.array(ReviewCriterionSchema).min(1).max(MAX_REVIEW_CRITERIA),
    passAt: z.number().int().min(1).max(100),
    model: WorkerSpecRefSchema.optional(),
  })
  .strict();
export type ReviewCheck = z.infer<typeof ReviewCheckSchema>;

/**
 * RS2 (docs/pre-work-baseline-design-2026-12-23.md §5.1): what a check of the goal's own says of the
 * time before the work — `change`: it does not hold yet, and the goal makes it hold; `hold`: it holds
 * already and still does afterwards. A check that says neither is `change`.
 */
export const ACCEPTANCE_CHECK_INTENT_VALUES = ['change', 'hold'] as const;
export const AcceptanceCheckIntentSchema = z.enum(ACCEPTANCE_CHECK_INTENT_VALUES);
export type AcceptanceCheckIntent = z.infer<typeof AcceptanceCheckIntentSchema>;

/** RS2: whether a check's baseline is what the check says of the time before the work. */
export const CHECK_BASELINE_VERDICT_VALUES = [
  'pending',
  'as_expected',
  'not_as_expected',
  'not_seen',
] as const;
export const CheckBaselineVerdictSchema = z.enum(CHECK_BASELINE_VERDICT_VALUES);
export type CheckBaselineVerdict = z.infer<typeof CheckBaselineVerdictSchema>;

/** RS2 (§3.1): the verdict on a baseline in `status` for a check of `intent` — `change` wants it not
 *  to have held, `hold` wants it to have. A superseded baseline says nothing: `pending`, for it is
 *  taken again. The database passes a check on the same rule (goal/0029, I-BL1, I-BL2). */
export function checkBaselineVerdict(
  intent: AcceptanceCheckIntent,
  status: GoalCheckBaselineStatus,
): CheckBaselineVerdict {
  switch (status) {
    case 'satisfied':
      return intent === 'hold' ? 'as_expected' : 'not_as_expected';
    case 'unsatisfied':
      return intent === 'hold' ? 'not_as_expected' : 'as_expected';
    case 'unavailable':
      return 'not_seen';
    default:
      return 'pending';
  }
}

/** A check the platform makes, as the goal's own acceptance holds it: a step's, and — `observe_absent`
 *  is always a change — its `intent` (RS2). A plan is stored with `hold` or without one: `change` is
 *  the check that says none (the kernel's `parsePlan`). */
export const GoalPlatformCheckSchema = z.discriminatedUnion('kind', [
  ObservePredicateCheckSchema.extend({ intent: AcceptanceCheckIntentSchema.optional() }),
  ObserveAbsentCheckSchema,
  FactPredicateCheckSchema.extend({ intent: AcceptanceCheckIntentSchema.optional() }),
]);

const RequesterConfirmCheckSchema = z
  .object({
    kind: z.literal('requester_confirm'),
    key: StepKeySchema,
    prompt: z.string().max(MAX_ACCEPTANCE_PROMPT_CHARS).regex(/\S/, 'says nothing to confirm'),
  })
  .strict();

/** S11 GO4a: one acceptance check of the plan. */
export const AcceptanceCheckSchema = z.discriminatedUnion('kind', [
  ...GoalPlatformCheckSchema.options,
  RequesterConfirmCheckSchema,
  ReviewCheckSchema,
]);

export type AcceptanceCheck = z.infer<typeof AcceptanceCheckSchema>;

/**
 * A3 (docs/plan-2026-12-23.md §5.1): the goal's deliverable — the one text it hands its requester to
 * read: what step `step` reported in `field`, a property of its declared output. Of the plan, not of
 * the step: which output is the result is no part of the step's work, so naming another redoes
 * nothing (I-G2). The platform never guesses one from a field's name: a plan that names none has
 * none. What `field` may be is the kernel's `parsePlan`'s to check (`plan.ts` `deliverableProblems`).
 */
export const GoalDeliverableSchema = z
  .object({
    step: StepKeySchema,
    field: z.string().min(1).max(OUTPUT_SCHEMA_MAX_PROPERTY_NAME_CHARS),
  })
  .strict();

export type GoalDeliverable = z.infer<typeof GoalDeliverableSchema>;

export const GoalPlanSchema = z
  .object({
    steps: z.array(PlanStepSchema).min(1).max(MAX_PLAN_STEPS),
    acceptance: z.array(AcceptanceCheckSchema).max(MAX_PLAN_ACCEPTANCE_CHECKS).optional(),
    deliverable: GoalDeliverableSchema.optional(),
  })
  .strict();

export type GoalPlan = z.infer<typeof GoalPlanSchema>;

/** OC-0: a Worker step as it is submitted — its acceptance holds no reading-compare check, which
 *  this version does not make. */
export const ProposedWorkerPlanStepSchema = WorkerPlanStepSchema.extend({
  acceptance: z.array(StepAcceptanceCheckSchema).min(1).max(MAX_STEP_ACCEPTANCE_CHECKS).optional(),
});

export type ProposedWorkerPlanStep = z.infer<typeof ProposedWorkerPlanStepSchema>;

/** GO19: a step of a plan as it is submitted — a Worker's, one action the platform takes itself
 *  (`operation`) or a checkpoint (`approval`). A Worker step may say its kind, and is stored without
 *  it (the kernel's `parsePlan`); an operation step may leave its `operation.digest` out, and is
 *  stored with that of the definition published now (the kernel's `validatePlan`). */
export const ProposedPlanStepSchema = z.discriminatedUnion('kind', [
  ProposedWorkerPlanStepSchema,
  OperationPlanStepSchema,
  ApprovalPlanStepSchema,
]);

export type ProposedPlanStep = z.infer<typeof ProposedPlanStepSchema>;

/**
 * GO19: the plan `propose_goal` and `revise_goal` take — {@link ProposedPlanStepSchema} steps.
 * {@link GoalPlanSchema} is what a stored plan is read with: it knows the rest, so a goal a later
 * version made still reads here.
 */
export const ProposedGoalPlanSchema = GoalPlanSchema.extend({
  steps: z.array(ProposedPlanStepSchema).min(1).max(MAX_PLAN_STEPS),
});

export type ProposedGoalPlan = z.infer<typeof ProposedGoalPlanSchema>;

/**
 * S11 GO8b (I-G8): one draft Skill version a trial of a step mounts — what a person approves
 * (`approve_step_trial`), named by id and version and bound to its content by `draftDigest`
 * (`SkillSummaryWire.draftDigest`: a discarded draft's version is taken again by the next
 * proposal, so the version alone does not name what was read).
 */
export const StepTrialDraftSchema = z
  .object({
    skillId: z.guid(),
    version: z.number().int().positive(),
    draftDigest: z.string().min(1),
  })
  .strict();
export type StepTrialDraft = z.infer<typeof StepTrialDraftSchema>;

/** S11 GO8b: a draft a trial would mount, as a hint names it — with its name and who proposed it
 *  (whoever may publish it may approve its trial: its proposer when a builder, or the workspace
 *  owner). */
export const StepTrialDraftInfoSchema = z
  .object({
    skillId: z.string(),
    version: z.number().int().positive(),
    name: z.string(),
    draftDigest: z.string(),
    proposedBy: z.string(),
  })
  .strict();
export type StepTrialDraftInfo = z.infer<typeof StepTrialDraftInfoSchema>;

/**
 * What a person confirming a plan should know that does not stop it:
 *   - `requester_confirm_only` (the kernel's `planHints`) — no check the platform makes, so the
 *     goal is achieved only on the requester's word;
 *   - S11 GO18, `review_only` (the kernel's `planHints`) — no check the platform makes and no
 *     confirmation asked: the goal is achieved once its reviews pass, on a model's scores alone
 *     (`reviewer_assessed`);
 *   - S11 GO18, `review_and_confirm` (the kernel's `planHints`) — no check the platform makes, and
 *     reviews besides the requester's confirmation: the goal is achieved only when its reviews
 *     pass and the requester then confirms it (a review below its line fails the goal, whatever
 *     the requester would say);
 *   - legacy 1182, `review_input_unseen` (the kernel's `planHints`) — a step a review scores works
 *     from the output or the files of `stepKey`, which that review does not name as a subject: its
 *     reviewer is not given what `stepKey` produced, so it cannot tell what the scored step left
 *     out or got wrong. One hint for each such step, whatever other checks the plan has;
 *   - RS2, `acceptance_change_without_execution` (the kernel's `planHints`) — no step of the plan can
 *     act, yet the checks `checkKeys` expect a change: a goal that only looks usually means `hold`,
 *     and one whose check holds already pauses before its first step;
 *   - S11 GO5c, the confirmation card's check of the requester's authority (the kernel's
 *     `planAuthorityHints`, worked out when it is read, for a proposed run — authority changes):
 *     what would stop a step's first attempt from starting, the goal then pausing for a person
 *     (`authority_lost`, or the step's WorkerDefinition unavailable to them):
 *       - `requester_cannot_start_workers` — the requester (their role, or they are disabled) cannot
 *         start Workers at all; no `stepKey`;
 *       - `step_gate_not_held` — the step's WorkerDefinition declares gates the requester cannot act
 *         on (`gatekeeperIds`);
 *       - `step_capability_not_held` — it declares an execute-class capability the requester's own
 *         scope does not hold (`capabilityNames`);
 *       - `step_definition_excluded` — the requester's AgentProfile excludes the WorkerDefinition;
 *       - legacy 513, `step_account_not_connected` — the step's WorkerDefinition declares gates
 *         that run in `connected_account` mode on which the requester has not connected their own
 *         account (`gatekeeperIds`): the gate would refuse the step's calls
 *         (`credential_unavailable`). Asked of the gate, and only in a read served to a person —
 *         never in a result an agent or a Handle receives;
 *   - S11 GO8a, what the admission of a step's WorkerSpec says (I-G8): `step_gate_not_held` and
 *     `step_capability_not_held` above cover the gates and capabilities its WorkerSpec sets, and
 *     besides:
 *       - `step_skill_draft` — it names Skills that are only drafts (`skillRefs`): the step waits
 *         for approval and does not start. S11 GO8b: `trial` names what a person approves for
 *         one trial of the step (`approve_step_trial`) — the digest of its WorkerSpec and each
 *         draft version — when every draft Skill it names is exactly one draft; a step whose
 *         trial is approved, and still matches, has no such hint;
 *       - `step_skill_deprecated` — it names Skills whose published versions were all deprecated
 *         (`skillRefs`): refused until the plan names others;
 *       - `step_model_not_offered` — the model it sets is not in the llm-proxy catalog any more
 *         (`model`; the plan was validated against it): refused until the catalog offers it again
 *         or the plan names another;
 *       - `step_model_not_allowed` — the model it sets is not one the workspace allows (`model`):
 *         refused until the plan names another.
 *   - legacy 544, what keeps a step from starting (or being tried again) as the plan pins it:
 *       - `step_worker_unavailable` — the WorkerDefinition version the step names is no longer
 *         published (deprecated, or not there): refused until the plan names another;
 *       - `step_skill_version_unavailable` — a step waiting to be tried again: a Skill version its
 *         previous attempt mounted, which a later attempt mounts again, can no longer be (a
 *         published version deprecated since; a draft whose trial was approved changed, discarded
 *         or deprecated since) — `skillRefs` names each as 「name v<version>」: refused until the
 *         plan is revised (the step then starts afresh, admitted as a first attempt).
 *     Worked out on every read like the others: authority and Skills change, and the attempt's own
 *     admission when the step starts decides (`application/task/step-attempt.ts`).
 *   - S11 GO13, what the step's Worker declares as its contract (`WorkerWorkerDefinitionContent`
 *     `inputSchema` / `outputSchema`) and the step does not use or meet. Advice, never what stops a
 *     step: a step starts and is judged as the plan says (fork F1 = A — only the step's own
 *     `outputSchema` is in force):
 *       - `step_output_contract_unused` — the Worker declares an output contract and the step
 *         sets no `outputSchema`: its output is not checked, and no later step can bind to it;
 *       - `step_input_mismatch` — a step with no `bindings` whose `input` does not match the
 *         Worker's `inputSchema`; `inputProblems` names the places (`input.…`, never the values).
 *     Read from the step's pinned WorkerDefinition version, which does not change.
 *   - GO19a, what an approval step would run into (the kernel's `approval-hints.ts`, worked out on
 *     every read like the others):
 *       - `step_approval_no_approver` — nobody may decide it now (`gatekeeperIds`: the gate whose
 *         approvers it asks): the goal would pause when it gets there;
 *       - `approval_outlasts_budget` — the approval steps not answered yet and, GO19b, the actions a
 *         person has to approve, one after another, may wait longer in all (`waitSeconds`) than what
 *         the goal has left of its `maxWallClockSeconds`; no `stepKey`.
 *   - GO19b, what an operation step would meet when the platform asks for its action, were it asked
 *     now (the kernel's `action-hints.ts`): what stops it from asking — `step_gate_not_held` (the
 *     requester has no Grant on its gate: the platform acts by what their agents may do, an owner's
 *     too), `step_account_not_connected` as for a Worker, and
 *       - `step_operation_changed` — the Operation's published definition is no longer the one the
 *         step was proposed with;
 *       - `step_operation_unavailable` — it is not published, not enabled by the platform, or its
 *         gate is detached or gone (`gatekeeperIds`);
 *     and, when it would ask, exactly one of what the rules in force say of the request:
 *       - `step_action_needs_approval` — a person approves it first (`deciders`: who could);
 *       - `step_action_no_other_approver` — a person has to, and there is nobody who may: it would
 *         wait until it expires;
 *       - `step_action_unasked` — it runs, and nobody is asked again (`sourceKeys`: the steps it
 *         takes values from that are not known yet; `unreadSourceKeys`: those whose values this
 *         read left unread, there being too many).
 *     none of the three on a step that lacks a value (`step_binding_unavailable`): it asks nobody.
 *     Rules change until the step is reached: the request itself is judged then. What a value from
 *     an earlier step turns out to be changes none of these: one the credential review holds back
 *     pauses the goal.
 *   - GO19b, `approval_unseen_binding` — an operation step behind a checkpoint (`approvalKeys`)
 *     takes a value from a step (`sourceKeys`) that none of those checkpoints waits for, and nobody
 *     is asked about the action itself: whoever answers the checkpoint does not see the value.
 *     `movableKeys`: the checkpoints that can be made to wait for those steps; absent when those
 *     steps come after every one, and only another checkpoint behind them would show the value.
 *   - GO19b, `approval_not_waited_for` — steps (`unheldKeys`) that start whatever a checkpoint is
 *     answered, where the plan reads as if they waited for it: those side by side with one no step
 *     waits for; in a plan made from a Procedure, also those written after it. One that everything
 *     else comes before is a last look, and is not hinted.
 *   - legacy 1216, `step_binding_unavailable` (the kernel's `planBindingHints`) — a value the step
 *     takes from an earlier step's output (`bindings`) cannot be put in its input, now that the
 *     earlier step has ended: `unavailableBindings` names each such binding and why, never the
 *     value. Refused until the plan is revised: that output does not change, so resuming alone
 *     pauses there again. Only on a run whose earlier step has ended, so never on a proposed one.
 *   Where they appear: every hint but `requester_confirm_only`, `review_only`,
 *   `review_and_confirm`, `review_input_unseen` and `acceptance_change_without_execution` is on the proposal of a run still proposed and — S11 GO8a — on the current revision of a paused run, for
 *   its steps that have not started an attempt, so a pause can say which step would not start and
 *   why.
 */
export const PLAN_HINT_CODE_VALUES = [
  'requester_confirm_only',
  'review_only',
  'review_and_confirm',
  'review_input_unseen',
  'acceptance_change_without_execution',
  'requester_cannot_start_workers',
  'step_gate_not_held',
  'step_capability_not_held',
  'step_definition_excluded',
  'step_account_not_connected',
  'step_skill_draft',
  'step_skill_deprecated',
  'step_model_not_offered',
  'step_model_not_allowed',
  'step_worker_unavailable',
  'step_skill_version_unavailable',
  'step_output_contract_unused',
  'step_input_mismatch',
  'step_approval_no_approver',
  'approval_outlasts_budget',
  'step_binding_unavailable',
  'step_operation_changed',
  'step_operation_unavailable',
  'step_action_needs_approval',
  'step_action_no_other_approver',
  'step_action_unasked',
  'approval_unseen_binding',
  'approval_not_waited_for',
] as const;
export type PlanHintCode = (typeof PLAN_HINT_CODE_VALUES)[number];
export const PlanHintCodeSchema = z.enum(PLAN_HINT_CODE_VALUES);

/** Legacy 1216: why a step's binding has no value to put in its input. The last three are the
 *  credential review's: the value was redacted as a suspected credential when the earlier step
 *  reported it, looks like one where it would sit in the input, or comes from a field named for
 *  one. */
export const BINDING_UNAVAILABLE_REASON_VALUES = [
  'source_skipped',
  'no_output',
  'nothing_selected',
  'value_too_long',
  'credential_redacted',
  'credential_suspected',
  'credential_field',
] as const;
export type BindingUnavailableReason = (typeof BINDING_UNAVAILABLE_REASON_VALUES)[number];

/** A step's binding as the plan has it, and why there is no value for it — never the value. `to`
 *  and `path` are text, not held to a plan's pattern: a read masks them as it does the plan's. */
export const UnavailableBindingSchema = z
  .object({
    reason: z.enum(BINDING_UNAVAILABLE_REASON_VALUES),
    to: z.string(),
    from: StepKeySchema,
    path: z.string(),
  })
  .strict();
export type UnavailableBinding = z.infer<typeof UnavailableBindingSchema>;

export const PlanHintSchema = z
  .object({
    code: PlanHintCodeSchema,
    message: z.string(),
    /** The step the hint is about (the `step_*` codes, `review_input_unseen`). */
    stepKey: StepKeySchema.optional(),
    /** RS2: on the hints of a plan with no check the platform makes, whether a step of it can act —
     *  then nothing is looked at before it does. */
    planActs: z.boolean().optional(),
    /** RS2: the acceptance checks an `acceptance_change_without_execution` hint is about. */
    checkKeys: z.array(StepKeySchema).optional(),
    /** The gates a `step_gate_not_held` step declares and the requester cannot act on; for
     *  `step_account_not_connected`, those on which the requester has not connected an account; for
     *  `step_approval_no_approver`, the gate whose approvers it asks; on the hints of an operation
     *  step (GO19b), the gate it acts on. */
    gatekeeperIds: z.array(z.guid()).optional(),
    /** The execute-class capabilities a `step_capability_not_held` step declares and the
     *  requester does not hold. */
    capabilityNames: z.array(z.string()).optional(),
    /** S11 GO8a: the Skills a `step_skill_draft` / `step_skill_deprecated` step's WorkerSpec names,
     *  as it names them; legacy 544, on `step_skill_version_unavailable`, the Skill versions a
     *  retry would mount and cannot, each 「name v<version>」. */
    skillRefs: z.array(z.string()).optional(),
    /** S11 GO8a: the model a `step_model_not_offered` / `step_model_not_allowed` step's WorkerSpec
     *  sets. */
    model: z.string().optional(),
    /** S11 GO13: on `step_input_mismatch`, where the step's `input` does not match its Worker's
     *  `inputSchema` — places only, never values (`output-schema.ts`). */
    inputProblems: z.array(OutputProblemSchema).min(1).max(MAX_OUTPUT_PROBLEMS).optional(),
    /** S11 GO13: with `inputProblems`, how many places there are in all — exact when more than the
     *  {@link MAX_OUTPUT_PROBLEMS} listed. */
    inputProblemCount: z.number().int().positive().optional(),
    /** GO19a: on `approval_outlasts_budget`, how long the approval steps may wait in all — a
     *  wall-clock budget under it is what the hint is about. */
    waitSeconds: z.number().int().positive().optional(),
    /** GO19b: the Operation an operation step calls, by name — on its hints. */
    operationName: z.string().optional(),
    /** GO19b: on `step_action_needs_approval` and `step_action_no_other_approver`, how many could
     *  approve the action now, never who. */
    deciders: ActionRequestDecidersWireSchema.optional(),
    /** GO19b: on `approval_unseen_binding`, the checkpoints before the step; there and on
     *  `step_action_unasked`, the steps it takes values from that are not known yet. */
    approvalKeys: z.array(StepKeySchema).min(1).optional(),
    sourceKeys: z.array(StepKeySchema).min(1).optional(),
    /** GO19b: on `approval_unseen_binding`, the ones of `approvalKeys` that can be made to wait for
     *  `sourceKeys` without a cycle. */
    movableKeys: z.array(StepKeySchema).min(1).optional(),
    /** GO19b: on `step_action_unasked`, the steps it takes values from that this read left unread. */
    unreadSourceKeys: z.array(StepKeySchema).min(1).optional(),
    /** GO19b: on `approval_not_waited_for`, the steps that start whatever the checkpoint is
     *  answered. */
    unheldKeys: z.array(StepKeySchema).min(1).optional(),
    /** Legacy 1216: on `step_binding_unavailable`, each binding of the step without a value. */
    unavailableBindings: z.array(UnavailableBindingSchema).min(1).max(MAX_STEP_BINDINGS).optional(),
    /** S11 GO8b: on `step_skill_draft`, what one trial of the step would run and a person approves
     *  — the step's WorkerSpec digest and the draft versions it would mount. */
    trial: z
      .object({
        specDigest: z.string(),
        drafts: z.array(StepTrialDraftInfoSchema).min(1),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PlanHint = z.infer<typeof PlanHintSchema>;

/** S11 GO15a: what a plan hint says about the start of the step it names — see
 *  {@link PLAN_HINT_ADMISSION}. */
export type PlanHintAdmission = 'refused' | 'needs_approval' | 'note' | 'plan';

/**
 * S11 GO15a (s11-w2/go15-default-plan.md F3): what each hint says about the admission of the step
 * it names — the one table the console's 「准入」 line reads and the kernel's tests hold the hints
 * it makes to, so the two never class a code differently. The verdict itself stays the kernel's:
 * every `step_*` hint is what its admission and authority check found (`precheck.ts`).
 *   - `refused` — the step would not start: its attempt is refused, and the goal pauses there for
 *     a person (`requester_cannot_start_workers` has no step and stops every one);
 *   - `needs_approval` — it would not start until a person approves one trial of its draft Skills
 *     (GO8b); a `step_skill_draft` hint with no `trial` to approve is `refused`
 *     ({@link stepAdmissionOf});
 *   - `note` — the step starts as the plan says: advice about its Worker's contract, or what
 *     happens once it runs (a gate refuses calls for want of the requester's account, a person is
 *     asked about its action or is not);
 *   - `plan` — about the plan, not a step's start (`requester_confirm_only`, `review_only`,
 *     `review_and_confirm`, `review_input_unseen`, `acceptance_change_without_execution`,
 *     `approval_outlasts_budget`).
 */
export const PLAN_HINT_ADMISSION = {
  requester_confirm_only: 'plan',
  review_only: 'plan',
  review_and_confirm: 'plan',
  review_input_unseen: 'plan',
  acceptance_change_without_execution: 'plan',
  requester_cannot_start_workers: 'refused',
  step_gate_not_held: 'refused',
  step_capability_not_held: 'refused',
  step_definition_excluded: 'refused',
  step_account_not_connected: 'note',
  step_skill_draft: 'needs_approval',
  step_skill_deprecated: 'refused',
  step_model_not_offered: 'refused',
  step_model_not_allowed: 'refused',
  step_worker_unavailable: 'refused',
  step_skill_version_unavailable: 'refused',
  step_output_contract_unused: 'note',
  step_input_mismatch: 'note',
  step_approval_no_approver: 'refused',
  approval_outlasts_budget: 'plan',
  step_binding_unavailable: 'refused',
  step_operation_changed: 'refused',
  step_operation_unavailable: 'refused',
  step_action_needs_approval: 'note',
  step_action_no_other_approver: 'note',
  step_action_unasked: 'note',
  approval_unseen_binding: 'note',
  approval_not_waited_for: 'note',
} as const satisfies Record<PlanHintCode, PlanHintAdmission>;

/** S11 GO15a: what a read of a revision found about one step's start, from its hints — `run` when
 *  none stops it; otherwise the hints that do, `refused` when any would refuse it whatever a person
 *  approves. Only meaningful for a step the read checked (`PlanRevisionWire.checkedStepKeys`). */
export type StepAdmission =
  | { readonly verdict: 'run' }
  | {
      readonly verdict: 'needs_approval' | 'refused';
      /** The hints that stop it, in the order the read gave them. */
      readonly hints: readonly PlanHint[];
    };

/** What `hints` (one read's, of one revision) say about the start of step `stepKey` — see
 *  {@link StepAdmission}. A `step_skill_draft` hint with no trial to approve refuses the step: no
 *  approval lifts it (a reference matches more than one draft, or names a published Skill too). */
export function stepAdmissionOf(hints: readonly PlanHint[], stepKey: string): StepAdmission {
  let refused = false;
  const stopping: PlanHint[] = [];
  for (const hint of hints) {
    const admission: PlanHintAdmission = PLAN_HINT_ADMISSION[hint.code];
    if (admission === 'note' || admission === 'plan') continue;
    const forStep =
      hint.code === 'requester_cannot_start_workers' ? true : hint.stepKey === stepKey;
    if (!forStep) continue;
    stopping.push(hint);
    if (admission === 'refused' || hint.trial === undefined) refused = true;
  }
  if (stopping.length === 0) return { verdict: 'run' };
  return { verdict: refused ? 'refused' : 'needs_approval', hints: stopping };
}

/** A GoalRun's budget (I-G6; goal/0001's `budget_*` columns and their CHECKs): tokens and step
 *  attempts spent, revisions made after the first, wall-clock seconds from confirmation.
 *  S11 GO10: `maxRevisions` also caps the goal planner's rounds (`usage.plannerRounds`, the
 *  planning rounds that started a planning Task) — two counts, each against the same limit: a
 *  person's own revision runs no planner round, a planner round need not make a revision. */
export const GoalBudgetSchema = z
  .object({
    maxTokens: z.number().int().positive(),
    maxSteps: z.number().int().positive(),
    maxRevisions: z.number().int().nonnegative(),
    maxWallClockSeconds: z.number().int().positive(),
  })
  .strict();

export type GoalBudget = z.infer<typeof GoalBudgetSchema>;

/** What a revision decides about one step it removes (goal/0004 `plan_revisions.removals`): its
 *  Task terminated (the default) or let to finish, and — only when let to finish — the requests
 *  awaiting a decision or queued that a person released (they are decided and run as usual). */
export const StepRemovalSchema = z
  .object({
    mode: z.enum(['terminate', 'let_finish']),
    release: z.array(z.guid()).min(1).max(100).optional(),
  })
  .strict();

export type StepRemoval = z.infer<typeof StepRemovalSchema>;

/** A revision's removals, keyed by the removed step's key. A removed step not listed was
 *  terminated. */
export const StepRemovalsSchema = z.record(z.string(), StepRemovalSchema);
