import {
  type AcceptanceCheck,
  type AcceptanceCheckIntent,
  type ApprovalPlanStep,
  DEFAULT_MAX_ATTEMPTS,
  type GoalBudget,
  type GoalDetailWire,
  type GoalPlan,
  MAX_ACCEPTANCE_PROMPT_CHARS,
  MAX_PLAN_ACCEPTANCE_CHECKS,
  MAX_PLAN_REVIEW_CHECKS,
  MAX_REVIEW_CRITERIA,
  MAX_REVIEW_CRITERION_CHARS,
  MAX_REVIEW_SUBJECTS,
  MAX_REVISION_REASON_CHARS,
  MAX_STEP_FILES_FROM,
  MAX_WORKER_SPEC_INSTRUCTIONS_CHARS,
  MAX_WORKER_SPEC_LIST,
  MAX_WORKER_SPEC_TOKEN_BUDGET,
  type OperationPlanStep,
  type OutputSchema,
  type PlanStep,
  type ProposedGoalPlan,
  type ProposedPlanStep,
  type ProposedWorkerPlanStep,
  type ReviewCheck,
  SECRET_FIELD_MASK,
  STEP_KEY_PATTERN,
  type StepRemoval,
  type StepRunWire,
  type WorkerPlanStep,
  type WorkerSpec,
  isWorkerPlanStep,
  longestApprovalWait,
  validateOutput,
} from '@nexttime/shared';
import { workerContractOf } from './catalog.js';
import {
  type IntentCheck,
  checkIntent,
  holdOnlyProblemText,
  isIntentCheck,
} from './check-baselines.js';
import { createUidCounter } from './client-uids.js';
import {
  type ActionDraft,
  type ActionField,
  EMPTY_ACTION_DRAFT,
  actionDraftOf,
  actionParams,
  actionProblemField,
  actionProblems,
  actionStepOf,
} from './goal-action-draft.js';
import {
  type CheckpointDraft,
  type CheckpointField,
  EMPTY_CHECKPOINT_DRAFT,
  checkpointDraftOf,
  checkpointProblemField,
  checkpointProblems,
  checkpointStepOf,
} from './goal-checkpoint-draft.js';
import { deliverableFields } from './goal-deliverable.js';
import { goalBudgetRows, planDiff, skillRefShown, stableJson } from './goals.js';
import type { SkillRow } from './governance.js';
import type { Translate } from './i18n.js';
import type { WorkerDefinitionSummary } from './tasks.js';

/**
 * lib/goal-plan-draft (S11 GO6, plan editor): a revision of a GoalRun's plan as the console edits
 * it (`revise_goal`, GO5b) — seeded from the plan in force as the page read it, so nothing the
 * person did not touch changes: a step keeps every field the editor does not offer (its reconcile
 * declarations, its own acceptance checks, `nested`), an input left as it was keeps its value, an
 * unchanged dependency list keeps its order. What the editor offers is chosen where it can be (a
 * Worker and its version from the published ones, dependencies from the plan's own steps, attempts
 * within the platform's limit); only a new step's key, its input and the texts are typed.
 *
 * The kernel decides (400 `invalid_params` with `details.problems`, 409 for a stale base or a step
 * that cannot change); `draftProblems` only keeps a revision the kernel would certainly refuse
 * from being sent, and says where. Every problem — the editor's and the kernel's — is keyed by
 * the field it is about (`FieldKey`), so it shows on that field.
 *
 * The draft is made against one revision — the one the page showed when the editor opened — and
 * stays made against it: a re-read of the goal while editing moves the steps' states, never the
 * base (`basedOnRevision`), so a newer revision meanwhile is refused (409) rather than overwritten.
 *
 * S11 GO15b: a step's WorkerSpec — what it sets differently from its Worker — is edited here too,
 * field by field (`SpecDraft`): each list, the model and the observation scope either keep the
 * Worker's (「沿用定义」) or are picked from the directories; only the step's responsibility is
 * typed, and the token cap is a number.
 *
 * S11 GO18b: an independent review (a `review` check) is added and edited here too
 * (`ReviewDraft`): the steps it reviews are ticked from the plan's, each criterion is described and
 * weighted from a select, the pass line and the model are picked, and the criteria's keys are made
 * up here — nothing that can be chosen is typed.
 *
 * GO19a-2: a checkpoint is added and edited here too (`lib/goal-checkpoint-draft.ts`). It is a step
 * like the others — a key, the steps it comes after, the steps that come after it — with no Worker:
 * nothing reads its files, reviews it or takes its text as the deliverable.
 *
 * GO19b: so is an action, one call the platform makes itself (`lib/goal-action-draft.ts`): like a
 * checkpoint it has no Worker and hands nothing on.
 */

/** S11 GO15b: the WorkerSpec fields the editor offers (all of them). */
export const SPEC_FIELDS = [
  'instructions',
  'skills',
  'gates',
  'capabilities',
  'model',
  'observeScope',
  'tokenBudget',
] as const satisfies readonly (keyof WorkerSpec)[];
export type SpecField = (typeof SPEC_FIELDS)[number];

/** Where a problem shows: one field of the editor, or the plan as a whole. */
export type FieldKey =
  | `step:${string}:${'key' | 'worker' | 'dependsOn' | 'filesFrom' | 'maxAttempts' | 'input'}`
  | `step:${string}:spec.${SpecField}`
  | `step:${string}:checkpoint.${CheckpointField}`
  | `step:${string}:action.${ActionField}`
  | `step:${string}`
  | `check:${string}:${'prompt' | 'subjects' | 'criteria' | 'passAt' | 'model'}`
  | `check:${string}:criterion:${string}`
  | `check:${string}`
  | `budget:${keyof GoalBudget}`
  | 'deliverable'
  | 'acceptance'
  | 'reason'
  | 'plan';

export interface StepDraft {
  /** Stable across renames: the React key and the problems' anchor. */
  readonly uid: string;
  /** The step as the plan in force has it; `null` for a step this revision adds. */
  readonly original: PlanStep | null;
  /** GO19a-2: what a checkpoint asks, whom and for how long; `null` for any other step. */
  readonly checkpoint: CheckpointDraft | null;
  /** GO19b: the call an action makes; `null` for any other step. Of the fields below `dependsOn` only
   *  `maxAttempts` means anything for an action, and none for a checkpoint. */
  readonly action: ActionDraft | null;
  readonly key: string;
  readonly definitionId: string;
  /** The version as the select holds it (`''` until a definition is picked). */
  readonly version: string;
  readonly dependsOn: readonly string[];
  /** S11 GO14: the steps whose handoff files it reads — always among `dependsOn` (the editor drops
   *  a step from here when its tick there goes). */
  readonly filesFrom: readonly string[];
  /** `''`: the platform's default. */
  readonly maxAttempts: string;
  /** The input as JSON text; `''`: no input. */
  readonly inputText: string;
  /** S11 GO13: the output contract this revision gives a step that has none — its Worker's, taken
   *  by 「沿用 Worker 的输出约定」; `null` when none is taken (the step keeps what it has). */
  readonly adoptedOutputSchema: OutputSchema | null;
  /** S11 GO13 (UX on #880): a contract this revision had adopted was let go because the step's
   *  Worker or version changed (it was the old version's) — the editor says so until the step
   *  adopts again. Editor state only; never part of the plan. */
  readonly adoptionDropped: boolean;
  /** S11 GO15b: what the step sets differently from its Worker. */
  readonly spec: SpecDraft;
  readonly removed: boolean;
}

/**
 * S11 GO15b: a step's WorkerSpec as the editor holds it. A list, the model and the observation
 * scope are `null` while the step keeps what its Worker has (the model: `''`; the scope: no limit);
 * a list set is what replaces the Worker's — empty is a list too (no Skill, no gate). The
 * responsibility and the token cap are typed (`''`: none).
 */
export interface SpecDraft {
  readonly instructions: string;
  readonly skills: readonly string[] | null;
  readonly gates: readonly string[] | null;
  readonly capabilities: readonly string[] | null;
  readonly model: string;
  readonly observeScope: readonly string[] | null;
  readonly tokenBudget: string;
}

export const EMPTY_SPEC_DRAFT: SpecDraft = {
  instructions: '',
  skills: null,
  gates: null,
  capabilities: null,
  model: '',
  observeScope: null,
  tokenBudget: '',
};

export function specDraftOf(spec: WorkerSpec | undefined): SpecDraft {
  if (spec === undefined) return EMPTY_SPEC_DRAFT;
  return {
    instructions: spec.instructions ?? '',
    skills: spec.skills ?? null,
    gates: spec.gates ?? null,
    capabilities: spec.capabilities ?? null,
    model: spec.model ?? '',
    observeScope: spec.observeScope ?? null,
    tokenBudget: spec.tokenBudget === undefined ? '' : String(spec.tokenBudget),
  };
}

/** The fields a spec draft sets (in `SPEC_FIELDS` order). */
export function specFieldsSet(spec: SpecDraft): readonly SpecField[] {
  return SPEC_FIELDS.filter((field) => {
    const value = spec[field];
    return typeof value === 'string' ? value !== '' : value !== null;
  });
}

/**
 * The WorkerSpec a draft stands for — `undefined` when it sets nothing (the step runs its Worker as
 * it is). A list with the same items as the plan in force has keeps that list's order, and a draft
 * that comes back to the plan's WorkerSpec is that very object: the kernel takes a WorkerSpec sent
 * as read as unchanged (one call, GO5c), keeping what a read only showed of its responsibility.
 * `null` while the token cap is not a whole number (`draftProblems` says so).
 */
export function specOf(
  spec: SpecDraft,
  original: WorkerSpec | undefined,
): WorkerSpec | undefined | null {
  if (spec.tokenBudget !== '' && !/^\d+$/.test(spec.tokenBudget.trim())) return null;
  const next: Record<string, unknown> = {};
  for (const field of SPEC_FIELDS) {
    const value = spec[field];
    if (value === null || value === '') continue;
    if (field === 'tokenBudget') next[field] = Number(spec.tokenBudget.trim());
    else if (typeof value === 'string') next[field] = value;
    else {
      const before = original?.[field];
      next[field] = Array.isArray(before) && sameSet(value, before) ? before : [...value];
    }
  }
  if (Object.keys(next).length === 0) return undefined;
  if (original !== undefined && sameSpec(next, original)) return original;
  return next as WorkerSpec;
}

function sameSpec(a: WorkerSpec, b: WorkerSpec): boolean {
  return SPEC_FIELDS.every((field) => {
    const x = a[field];
    const y = b[field];
    if (Array.isArray(x) && Array.isArray(y)) {
      return x.length === y.length && x.every((item, i) => item === y[i]);
    }
    return x === y;
  });
}

/** A Worker's step as the plan in force has it; `null` for a new one, and for a checkpoint. */
export function workerOriginal(step: StepDraft): WorkerPlanStep | null {
  return step.original !== null && isWorkerPlanStep(step.original) ? step.original : null;
}

/** A checkpoint as the plan in force has it; `null` for a new one, and for a Worker's step. */
function checkpointOriginal(step: StepDraft): ApprovalPlanStep | null {
  return step.original?.kind === 'approval' ? step.original : null;
}

/** An action as the plan in force has it; `null` for a new one, and for any other step. */
export function actionOriginal(step: StepDraft): OperationPlanStep | null {
  return step.original?.kind === 'operation' ? step.original : null;
}

/** Whether a Worker runs the step: the one kind that reports, leaves files and can be reviewed. */
export function isWorkerDraft(step: StepDraft): boolean {
  return step.checkpoint === null && step.action === null;
}

/** Whether a step of the plan in force now sets its WorkerSpec differently (a new step: no). */
export function specChanged(step: StepDraft): boolean {
  const original = workerOriginal(step);
  return original !== null && specOf(step.spec, original.spec) !== original.spec;
}

export interface CheckDraft {
  readonly uid: string;
  /** The check as the plan in force has it; `null` for a confirmation or a review this revision
   *  adds. */
  readonly original: AcceptanceCheck | null;
  readonly key: string;
  /** A `requester_confirm` check's prompt. */
  readonly prompt: string;
  /** S11 GO18b: a `review` check as the editor holds it — `null` for every other kind. Besides a
   *  confirmation's prompt, the only check the editor changes. */
  readonly review: ReviewDraft | null;
  /** RS2: what a check the platform looks at before the work says of that time (`isIntentCheck`) —
   *  `null` for every other kind. The rest of such a check is the entry agent's to change. */
  readonly intent: AcceptanceCheckIntent | null;
  readonly removed: boolean;
}

/** S11 GO18b: one criterion of a review as the editor holds it. Its key is the plan's, kept as it
 *  was, or one the editor makes up for a criterion this revision adds (`c1`, `c2`…): never typed. */
export interface ReviewCriterionDraft {
  readonly uid: string;
  readonly key: string;
  readonly description: string;
  /** `'1'` to `'5'` (`REVIEW_WEIGHT_MAX`), as the select holds it. */
  readonly weight: string;
}

/** S11 GO18b: an independent review as the editor holds it — the steps it reviews (ticked from the
 *  plan's), its criteria, its pass line (picked, percent) and its model (picked from the catalog;
 *  `''`: the requester's). */
export interface ReviewDraft {
  readonly subjects: readonly string[];
  readonly criteria: readonly ReviewCriterionDraft[];
  readonly passAt: string;
  readonly model: string;
}

/** The pass lines the editor offers, in percent of the most a review can score; a check's own line
 *  stays offered too. */
export const REVIEW_PASS_AT_CHOICES: readonly number[] = [50, 60, 70, 75, 80, 85, 90, 100];
/** A new review's line. */
export const DEFAULT_REVIEW_PASS_AT = 75;

/** RS2: what a check of the plan in force says of the time before the work, as the editor holds it. */
export function intentDraftOf(check: AcceptanceCheck): AcceptanceCheckIntent | null {
  return isIntentCheck(check) ? (check.intent ?? 'change') : null;
}

/** RS2 (I-BL3): what 「要求保持」 of the check `uid` comes to where the plan acts, as the draft stands
 *  now: nothing while another check kept in it expects a change; otherwise the revision is refused —
 *  already, or once this one says so too. `null` for a check that says no intent. */
export function holdRefusedAt(
  acceptance: readonly CheckDraft[],
  uid: string,
): 'now' | 'if_set' | null {
  const own = acceptance.find((check) => check.uid === uid);
  if (own === undefined || own.removed || own.intent === null) return null;
  const others = acceptance.some(
    (check) =>
      check.uid !== uid &&
      !check.removed &&
      (check.intent ?? (check.original && checkIntent(check.original))) === 'change',
  );
  if (others) return null;
  return own.intent === 'hold' ? 'now' : 'if_set';
}

/** RS2: a check of the plan with the intent the draft says — the plan's own object when that is what
 *  it says already. `change` is the check that names none, as the kernel stores it. */
function intentCheckOf(original: IntentCheck, intent: AcceptanceCheckIntent): IntentCheck {
  if (intentDraftOf(original) === intent) return original;
  const { intent: _was, ...check } = original;
  return (intent === 'hold' ? { ...check, intent } : check) as IntentCheck;
}

/** Budget fields as typed; wall clock in minutes. */
export interface BudgetDraft {
  readonly maxTokens: string;
  readonly maxSteps: string;
  readonly maxRevisions: string;
  readonly maxWallClockMinutes: string;
}

export interface PlanDraft {
  readonly steps: readonly StepDraft[];
  readonly acceptance: readonly CheckDraft[];
  /** A3: the plan's deliverable — the step by its `uid`, so it follows a new key. It goes with its
   *  step when that one is removed. Absent: the plan names none. */
  readonly deliverable?: { readonly uid: string; readonly field: string };
  readonly budget: BudgetDraft;
  readonly reason: string;
  /** Per live step this revision removes or changes: terminate (absent) or let it finish. */
  readonly removals: Readonly<Record<string, StepRemoval>>;
}

/** Statuses of a step after which its definition cannot change (the kernel's `ENDED`). */
const ENDED_STEP_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'superseded',
  'cancelled',
  'skipped',
]);

/** Step statuses with a Task that may still be running — where terminating or letting it finish
 *  differ. */
const TASK_LIVE_STEP_STATUSES: ReadonlySet<string> = new Set(['running', 'waiting']);

/** A step's requests a revision letting it finish may release (the kernel's withdrawable set). */
const RELEASABLE_ACTION_STATUSES: ReadonlySet<string> = new Set([
  'pending_approval',
  'approved',
  'auto_approved',
]);

export function prettyInput(input: unknown): string {
  return input === undefined ? '' : JSON.stringify(input, null, 2);
}

function minutesText(seconds: number): string {
  return String(Math.round((seconds / 60) * 100) / 100);
}

const uidCounter = createUidCounter();
export function newUid(prefix: string): string {
  return `${prefix}-${uidCounter.next()}`;
}

export function draftFromDetail(detail: GoalDetailWire): PlanDraft {
  const plan = detail.planRevision.plan;
  // A plan with a check this version does not make (OC-0) is not revised here (`goalOperations`).
  const steps = plan.steps.map((step): StepDraft => {
    const { key, dependsOn = [] } = step;
    if (step.kind === 'approval') {
      const checkpoint = checkpointDraftOf(step);
      return { ...emptyStep(), original: step, checkpoint, key, dependsOn };
    }
    const maxAttempts = step.maxAttempts === undefined ? '' : String(step.maxAttempts);
    if (step.kind === 'operation') {
      const action = actionDraftOf(step);
      return { ...emptyStep(), original: step, action, key, dependsOn, maxAttempts };
    }
    return {
      ...emptyStep(),
      original: step,
      key,
      definitionId: step.worker.definitionId,
      version: String(step.worker.version),
      dependsOn,
      filesFrom: step.filesFrom ?? [],
      maxAttempts,
      inputText: prettyInput(step.input),
      spec: specDraftOf(step.spec),
    };
  });
  const delivers = steps.find((step) => step.key === plan.deliverable?.step);
  return {
    steps,
    ...(plan.deliverable && delivers
      ? { deliverable: { uid: delivers.uid, field: plan.deliverable.field } }
      : {}),
    acceptance: (plan.acceptance ?? []).map((check) => ({
      uid: newUid('check'),
      original: check,
      key: check.key,
      prompt: check.kind === 'requester_confirm' ? check.prompt : '',
      review: check.kind === 'review' ? reviewDraftOf(check) : null,
      intent: intentDraftOf(check),
      removed: false,
    })),
    budget: {
      maxTokens: String(detail.budget.maxTokens),
      maxSteps: String(detail.budget.maxSteps),
      maxRevisions: String(detail.budget.maxRevisions),
      maxWallClockMinutes: minutesText(detail.budget.maxWallClockSeconds),
    },
    reason: '',
    removals: {},
  };
}

export function emptyStep(): StepDraft {
  return {
    uid: newUid('step'),
    original: null,
    checkpoint: null,
    action: null,
    key: '',
    definitionId: '',
    version: '',
    dependsOn: [],
    filesFrom: [],
    maxAttempts: '',
    inputText: '',
    adoptedOutputSchema: null,
    adoptionDropped: false,
    spec: EMPTY_SPEC_DRAFT,
    removed: false,
  };
}

/** GO19a-2: a checkpoint this revision adds, under a key no step has or had (`checkpoint`,
 *  `checkpoint-2`…) — asked of the requester until someone else is picked. */
export function emptyCheckpoint(draft: Pick<PlanDraft, 'steps'>): StepDraft {
  return { ...emptyStep(), key: freeKey(draft, 'checkpoint'), checkpoint: EMPTY_CHECKPOINT_DRAFT };
}

/** GO19b: an action this revision adds (`action`, `action-2`…). */
export function emptyAction(draft: Pick<PlanDraft, 'steps'>): StepDraft {
  return { ...emptyStep(), key: freeKey(draft, 'action'), action: EMPTY_ACTION_DRAFT };
}

function freeKey(draft: Pick<PlanDraft, 'steps'>, name: string): string {
  const taken = new Set(draft.steps.map((step) => step.key));
  let key = name;
  for (let n = 2; taken.has(key); n += 1) key = `${name}-${n}`;
  return key;
}

export function requesterConfirmDraft(draft: PlanDraft): CheckDraft {
  const taken = new Set(draft.acceptance.map((check) => check.key));
  let key = 'requester-confirm';
  for (let n = 2; taken.has(key); n += 1) key = `requester-confirm-${n}`;
  return {
    uid: newUid('check'),
    original: null,
    key,
    prompt: '',
    review: null,
    intent: null,
    removed: false,
  };
}

/** Whether a check is the requester's confirmation (one the plan has, or one this revision adds). */
export function isConfirmDraft(check: CheckDraft): boolean {
  return (
    check.review === null &&
    (check.original === null || check.original.kind === 'requester_confirm')
  );
}

/** Whether the draft holds a `requester_confirm` check that stays (a plan has at most one). */
export function hasRequesterConfirm(draft: PlanDraft): boolean {
  return draft.acceptance.some((check) => !check.removed && isConfirmDraft(check));
}

/** S11 GO18b: a review check of the plan as the editor holds it. */
export function reviewDraftOf(check: ReviewCheck): ReviewDraft {
  return {
    subjects: check.subjects,
    criteria: check.criteria.map((criterion) => ({
      uid: newUid('criterion'),
      key: criterion.key,
      description: criterion.description,
      weight: String(criterion.weight),
    })),
    passAt: String(check.passAt),
    model: check.model ?? '',
  };
}

/** S11 GO18b: a criterion a review gets in this revision — weight 1, with a key none of the
 *  review's criteria has or had (`c1`, `c2`…). */
export function newReviewCriterion(
  review: ReviewDraft,
  original: AcceptanceCheck | null,
): ReviewCriterionDraft {
  const taken = new Set([
    ...review.criteria.map((criterion) => criterion.key),
    ...(original?.kind === 'review' ? original.criteria.map((criterion) => criterion.key) : []),
  ]);
  let n = 1;
  while (taken.has(`c${n}`)) n += 1;
  return { uid: newUid('criterion'), key: `c${n}`, description: '', weight: '1' };
}

/** S11 GO18b: a review this revision adds (key `review`, `review-2`…): of the steps the plan ends
 *  with — those no kept step comes after — with one criterion to describe, passing at
 *  {@link DEFAULT_REVIEW_PASS_AT}%, on the requester's model. */
export function reviewCheckDraft(draft: PlanDraft): CheckDraft {
  const taken = new Set(draft.acceptance.map((check) => check.key));
  let key = 'review';
  for (let n = 2; taken.has(key); n += 1) key = `review-${n}`;
  const kept = draft.steps.filter(
    (step) => !step.removed && isWorkerDraft(step) && STEP_KEY_PATTERN.test(step.key),
  );
  const last = kept.filter((step) => !kept.some((other) => other.dependsOn.includes(step.key)));
  const review: ReviewDraft = {
    subjects: last.slice(0, MAX_REVIEW_SUBJECTS).map((step) => step.key),
    criteria: [],
    passAt: String(DEFAULT_REVIEW_PASS_AT),
    model: '',
  };
  return {
    uid: newUid('check'),
    original: null,
    key,
    prompt: '',
    review: { ...review, criteria: [newReviewCriterion(review, null)] },
    intent: null,
    removed: false,
  };
}

/** S11 GO18b: whether one more review may be added — under the plan's limits on reviews and on
 *  checks. */
export function canAddReview(draft: PlanDraft): boolean {
  const kept = draft.acceptance.filter((check) => !check.removed);
  return (
    kept.length < MAX_PLAN_ACCEPTANCE_CHECKS &&
    kept.filter((check) => check.review !== null).length < MAX_PLAN_REVIEW_CHECKS
  );
}

/** S11 GO18b: the review check a review draft stands for. Subjects ticked off and on again keep the
 *  plan's order; left as the plan has it, the review is the plan's own object (`planOf`), so what a
 *  read only showed of it goes back as stored (`reviewRevisedPlan`). */
function reviewCheckOf(check: CheckDraft, review: ReviewDraft): ReviewCheck {
  const original = check.original?.kind === 'review' ? check.original : null;
  const next: ReviewCheck = {
    kind: 'review',
    key: check.key,
    subjects:
      original !== null && sameSet(review.subjects, original.subjects)
        ? original.subjects
        : [...review.subjects],
    criteria: review.criteria.map((criterion) => ({
      key: criterion.key,
      description: criterion.description,
      weight: Number(criterion.weight),
    })),
    passAt: Number(review.passAt),
  };
  if (review.model !== '') next.model = review.model;
  return original !== null && sameReview(next, original) ? original : next;
}

function sameReview(a: ReviewCheck, b: ReviewCheck): boolean {
  return (
    a.key === b.key &&
    a.passAt === b.passAt &&
    a.model === b.model &&
    a.subjects.length === b.subjects.length &&
    a.subjects.every((subject, index) => b.subjects[index] === subject) &&
    a.criteria.length === b.criteria.length &&
    a.criteria.every((criterion, index) => {
      const other = b.criteria[index];
      return (
        other !== undefined &&
        other.key === criterion.key &&
        other.description === criterion.description &&
        other.weight === criterion.weight
      );
    })
  );
}

/** S11 GO18b: whether a review of the plan in force changes in this revision (one added: yes). */
export function reviewChanged(check: CheckDraft): boolean {
  if (check.review === null) return false;
  return check.original === null || reviewCheckOf(check, check.review) !== check.original;
}

/** The live StepRun of each key of the plan in force. */
export function liveRuns(detail: GoalDetailWire): ReadonlyMap<string, StepRunWire> {
  return new Map(
    detail.steps
      .filter((run) => run.supersededInRevision === null)
      .map((run) => [run.stepKey, run] as const),
  );
}

/** Whether a step's Task may still be running — where terminating or letting it finish differ. */
export function taskLive(run: StepRunWire | undefined): boolean {
  return run !== undefined && TASK_LIVE_STEP_STATUSES.has(run.status);
}

/** Whether a step of the plan in force has ended — its definition is then fixed (it may only be
 *  dropped, staying as history). */
export function stepEnded(run: StepRunWire | undefined): boolean {
  return run !== undefined && ENDED_STEP_STATUSES.has(run.status);
}

/** The requests of a step a revision letting it finish may release. */
export function releasableActions(run: StepRunWire | undefined): readonly string[] {
  return (run?.actions ?? [])
    .filter((action) => RELEASABLE_ACTION_STATUSES.has(action.status))
    .map((action) => action.actionRequestId);
}

/** S11 GO13 (UX on #880): what the revision does with its steps' Worker contracts, by step key —
 *  for the confirmation, before anything is sent. */
export interface PlanContractNotes {
  /** Steps this revision gives their Worker version's output contract (「沿用」). */
  readonly adopted: readonly string[];
  /** `step_output_contract_unused` on the revised plan: the Worker declares an output contract,
   *  the step sets none. */
  readonly unused: readonly string[];
  /** `step_input_mismatch` on the revised plan: an unbound step's input does not meet the
   *  Worker's input contract. */
  readonly inputMismatch: readonly string[];
}

/**
 * The kernel's two contract hints (`application/goal/contract-hints.ts`), by the same rule, on the
 * plan this draft would send — advice only, as there: neither stops the revision nor a step.
 * Read from the listed Worker versions (`definitions`); a step whose version is not among them
 * is left out (its own hint, `step_worker_unavailable`, is the kernel's). A step whose input shows
 * the read's mask is left out of the input check: the kernel puts back what the read masked, so
 * the text here is not the input it checks. Steps in `ended` (`endedKeptSteps`) are left out of
 * both hints, as the kernel leaves them out.
 */
export function planContractNotes(
  draft: PlanDraft,
  plan: GoalPlan,
  definitions: readonly WorkerDefinitionSummary[] | undefined,
  ended: ReadonlySet<string> = new Set(),
): PlanContractNotes {
  const adopted = draft.steps
    .filter((step) => !step.removed && step.adoptedOutputSchema !== null)
    .map((step) => step.key);
  const unused: string[] = [];
  const inputMismatch: string[] = [];
  for (const step of plan.steps.filter(isWorkerPlanStep)) {
    // Legacy 571: a kept step that ended never starts again, so its contract is no longer advice
    // for anything — the kernel leaves it out of the revision's hints the same way (`revise.ts`,
    // `endedKeys`), and the goal page's read hints only steps still to start.
    if (ended.has(step.key)) continue;
    const row = definitions?.find(
      (definition) =>
        definition.kind === 'worker' &&
        definition.id === step.worker.definitionId &&
        definition.version === step.worker.version,
    );
    if (row === undefined) continue;
    const contract = workerContractOf(row.definition);
    if (contract.outputSchema !== undefined && step.outputSchema === undefined) {
      unused.push(step.key);
    }
    if (
      contract.inputSchema !== undefined &&
      (step.bindings ?? []).length === 0 &&
      !showsMask(step.input) &&
      validateOutput(contract.inputSchema, step.input, 'input').problems.length > 0
    ) {
      inputMismatch.push(step.key);
    }
  }
  return { adopted, unused, inputMismatch };
}

/** Whether a JSON value shows the `[redacted]` mark anywhere — in a key too: a read masks a
 *  credential written as a field name (legacy 444), and the kernel refuses that mark sent back in a
 *  changed call wherever it stands. */
export function showsMask(value: unknown): boolean {
  return someString(value, (text) => text.includes(SECRET_FIELD_MASK), { keys: true });
}

/** How a read shows a character nobody can see (`visibleLines`: a zero-width joiner, a soft hyphen,
 *  a lone carriage return…) — as the literal text `\u{XXXX}`. */
const SHOWN_ESCAPE = /\\u\{[0-9A-F]{1,6}\}/;

/** Whether a JSON value shows an unseen character the way a read writes it, anywhere. */
export function showsEscape(value: unknown): boolean {
  return someString(value, (text) => SHOWN_ESCAPE.test(text));
}

/** What in a value only stands for its original as a read showed it, which sent back would
 *  replace the original: the `[redacted]` mark, or a `\u{XXXX}` an unseen character was shown as.
 *  `null` when neither. */
export function shownOnly(value: unknown): 'mask' | 'escape' | null {
  if (showsMask(value)) return 'mask';
  if (showsEscape(value)) return 'escape';
  return null;
}

/** Whether any string in a JSON value passes `test` — with `keys`, an object's keys too. A read
 *  spells out unseen characters only in values, so only the mark is looked for in keys. */
function someString(
  value: unknown,
  test: (text: string) => boolean,
  options: { readonly keys?: boolean } = {},
): boolean {
  if (typeof value === 'string') return test(value);
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((inner) => someString(inner, test, options));
  return Object.entries(value).some(
    ([key, inner]) => (options.keys === true && test(key)) || someString(inner, test, options),
  );
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item) => b.includes(item));
}

/** The output contract a step of the draft would have: the one this revision adopts, else its own. */
export function draftOutputSchema(step: StepDraft): OutputSchema | undefined {
  return step.adoptedOutputSchema ?? workerOriginal(step)?.outputSchema;
}

/** The plan the draft stands for — `null` while an input is not JSON, an action's params are no JSON
 *  object or a WorkerSpec's token cap is not a whole number (`draftProblems` says where). */
export function planOf(draft: PlanDraft): ProposedGoalPlan | null {
  const steps: ProposedPlanStep[] = [];
  for (const step of draft.steps) {
    if (step.removed) continue;
    const dependsOn = dependsOnOf(step);
    if (step.checkpoint !== null) {
      const { key, checkpoint } = step;
      steps.push(checkpointStepOf({ key, dependsOn }, checkpoint, checkpointOriginal(step)));
      continue;
    }
    if (step.action !== null) {
      const action = actionStep(step);
      if (action === null) return null;
      steps.push(action);
      continue;
    }
    const original = workerOriginal(step);
    // A field set to `undefined` is left out: on the wire (JSON) and in `planDiff` alike.
    const next: Record<string, unknown> = { ...(original ?? {}) };
    next.key = step.key;
    next.worker = { definitionId: step.definitionId, version: Number(step.version) };
    next.dependsOn = dependsOn;
    const originalFiles = original?.filesFrom ?? [];
    if (step.filesFrom.length === 0) next.filesFrom = undefined;
    else
      next.filesFrom = sameSet(step.filesFrom, originalFiles) ? originalFiles : [...step.filesFrom];
    if (step.maxAttempts === '') next.maxAttempts = undefined;
    else next.maxAttempts = Number(step.maxAttempts);
    if (step.inputText !== prettyInput(original?.input)) {
      if (step.inputText.trim() === '') next.input = undefined;
      else {
        const parsed = parseJson(step.inputText);
        if (!parsed.ok) return null;
        next.input = parsed.value;
      }
    }
    if (step.adoptedOutputSchema !== null) next.outputSchema = step.adoptedOutputSchema;
    const spec = specOf(step.spec, original?.spec);
    if (spec === null) return null;
    next.spec = spec;
    steps.push(next as ProposedWorkerPlanStep);
  }
  const acceptance: AcceptanceCheck[] = draft.acceptance
    .filter((check) => !check.removed)
    .map((check) =>
      check.review !== null
        ? reviewCheckOf(check, check.review)
        : check.original === null
          ? { kind: 'requester_confirm', key: check.key, prompt: check.prompt }
          : check.original.kind === 'requester_confirm'
            ? { ...check.original, prompt: check.prompt }
            : isIntentCheck(check.original) && check.intent !== null
              ? intentCheckOf(check.original, check.intent)
              : check.original,
    );
  const original = draft.acceptance.some((check) => check.original !== null);
  const delivers = draft.steps.find((step) => step.uid === draft.deliverable?.uid && !step.removed);
  return {
    steps,
    ...(draft.deliverable && delivers
      ? { deliverable: { step: delivers.key, field: draft.deliverable.field } }
      : {}),
    ...(acceptance.length > 0 || original ? { acceptance } : {}),
  };
}

/** What a step waits for, as the plan in force writes it while it names the same steps. */
function dependsOnOf(step: StepDraft): readonly string[] | undefined {
  const original = step.original?.dependsOn;
  if (sameSet(step.dependsOn, original ?? [])) return original;
  return step.dependsOn.length === 0 ? undefined : [...step.dependsOn];
}

/** GO19b: the step an action of the draft stands for — `null` while its params are no JSON object,
 *  and for any other step. */
function actionStep(step: StepDraft): OperationPlanStep | null {
  if (step.action === null) return null;
  const maxAttempts = step.maxAttempts === '' ? undefined : Number(step.maxAttempts);
  const place = { key: step.key, dependsOn: dependsOnOf(step), maxAttempts };
  return actionStepOf(place, step.action, actionOriginal(step));
}

/** The budget the draft brings — `null` when it is the current one (none is sent). */
export function budgetOf(draft: PlanDraft, current: GoalBudget): GoalBudget | null {
  const minutes = draft.budget.maxWallClockMinutes;
  const budget: GoalBudget = {
    maxTokens: Number(draft.budget.maxTokens),
    maxSteps: Number(draft.budget.maxSteps),
    maxRevisions: Number(draft.budget.maxRevisions),
    maxWallClockSeconds:
      minutes === minutesText(current.maxWallClockSeconds)
        ? current.maxWallClockSeconds
        : Math.round(Number(minutes) * 60),
  };
  const same =
    budget.maxTokens === current.maxTokens &&
    budget.maxSteps === current.maxSteps &&
    budget.maxRevisions === current.maxRevisions &&
    budget.maxWallClockSeconds === current.maxWallClockSeconds;
  return same ? null : budget;
}

/** The live steps (a Task may still run) this revision removes or changes — the ones a person
 *  decides about: terminate, or let finish and release some of their requests. */
export function supersededLiveSteps(draft: PlanDraft, detail: GoalDetailWire): readonly string[] {
  return supersededLive(draft, detail)
    .filter((run) => run.kind === 'worker')
    .map((run) => run.stepKey);
}

/** GO19b: the actions this revision removes or changes before they ran, asked for already: a person
 *  decides whether each is withdrawn (the default) or goes its way on its own. One its gate has
 *  already leaves nothing to decide. */
export function supersededAskedActions(
  draft: PlanDraft,
  detail: GoalDetailWire,
): readonly string[] {
  return supersededLive(draft, detail)
    .filter((run) => run.kind === 'operation' && releasableActions(run).length > 0)
    .map((run) => run.stepKey);
}

/** GO19a-2: the checkpoints this revision removes or changes while they wait for an answer. There is
 *  nothing to choose for them: what they ask is withdrawn. */
export function withdrawnCheckpoints(draft: PlanDraft, detail: GoalDetailWire): readonly string[] {
  return supersededLive(draft, detail)
    .filter((run) => run.kind === 'approval')
    .map((run) => run.stepKey);
}

function supersededLive(draft: PlanDraft, detail: GoalDetailWire): readonly StepRunWire[] {
  const plan = planOf(draft);
  if (plan === null) return [];
  const diff = planDiff(detail.planRevision.plan, plan);
  const runs = liveRuns(detail);
  return [...diff.removed, ...diff.changed].flatMap((key) => {
    const run = runs.get(key);
    return run !== undefined && taskLive(run) ? [run] : [];
  });
}

/** GO19a-2: how long the draft's checkpoints yet to be answered may wait in all, in seconds, as the
 *  kernel adds them up for its `approval_outlasts_budget` hint: one the draft keeps while it waits,
 *  for what it has left. `0` while the draft is no plan. */
export function checkpointWait(
  draft: PlanDraft,
  detail: GoalDetailWire,
  now: number = Date.now(),
): number {
  const plan = planOf(draft);
  if (plan === null) return 0;
  const diff = planDiff(detail.planRevision.plan, plan);
  const afresh = new Set([...diff.added, ...diff.changed]);
  const runs = liveRuns(detail);
  const waiting = new Map<string, number>();
  const toAsk = new Set<string>();
  // GO19b: the actions kept as they are that the kernel said a person has to approve. Of one added
  // or changed here it is not known before the revision is sent.
  const approved = new Set(
    detail.planRevision.hints
      .filter((hint) => hint.code === 'step_action_needs_approval')
      .map((hint) => hint.stepKey),
  );
  const toApprove = new Set<string>();
  for (const { key, kind } of plan.steps) {
    const run = afresh.has(key) ? undefined : runs.get(key);
    if (stepEnded(run)) continue;
    if (kind === 'operation') {
      if (!afresh.has(key) && approved.has(key)) toApprove.add(key);
      continue;
    }
    if (run?.status === 'waiting' && run.approval !== undefined) {
      waiting.set(key, Math.max(0, Math.ceil((Date.parse(run.approval.expiresAt) - now) / 1000)));
    } else toAsk.add(key);
  }
  return longestApprovalWait(plan.steps, toAsk, waiting, toApprove);
}

/** What a goal with no time left gets for its steps besides the wait. */
const STEPS_TIME_SECONDS = 3600;

/** GO19a-2: that the draft's checkpoints may wait longer than what the goal has left of its
 *  wall-clock limit: `left` seconds, and the limit, in whole minutes, that takes in that wait and
 *  leaves the steps the time they have now — an hour when there is none. `null` while the limit is
 *  no number, or takes in that wait already. `usedSeconds`: since the goal was confirmed (I-G6). */
export function wallClockShort(
  draft: PlanDraft,
  waitSeconds: number,
  usedSeconds: number,
): { readonly left: number; readonly raised: Pick<BudgetDraft, 'maxWallClockMinutes'> } | null {
  const limit = Number(draft.budget.maxWallClockMinutes) * 60;
  const left = Math.max(0, limit - usedSeconds);
  if (!(limit > 0) || waitSeconds <= left) return null;
  const forSteps = left > 0 ? limit : usedSeconds + STEPS_TIME_SECONDS;
  return {
    left,
    raised: { maxWallClockMinutes: String(Math.ceil((forSteps + waitSeconds) / 60)) },
  };
}

/** Legacy 571: the steps of the plan in force that ended and that this revision keeps as they are
 *  — they never start again (the kernel's `endedKeys`, `revise.ts`). A step this revision changes
 *  starts again on its new definition, so it is not one of them. */
export function endedKeptSteps(draft: PlanDraft, detail: GoalDetailWire): ReadonlySet<string> {
  const plan = planOf(draft);
  if (plan === null) return new Set();
  const diff = planDiff(detail.planRevision.plan, plan);
  const changed = new Set([...diff.added, ...diff.changed]);
  const runs = liveRuns(detail);
  return new Set(
    plan.steps
      .map((step) => step.key)
      .filter((key) => !changed.has(key) && stepEnded(runs.get(key))),
  );
}

/** The removals to send: only the steps let to finish (terminate is the default), and only
 *  steps this revision does supersede. */
export function removalsOf(
  draft: PlanDraft,
  detail: GoalDetailWire,
): Record<string, StepRemoval> | null {
  const live = new Set([
    ...supersededLiveSteps(draft, detail),
    ...supersededAskedActions(draft, detail),
  ]);
  const entries = Object.entries(draft.removals).filter(
    ([key, removal]) => live.has(key) && removal.mode === 'let_finish',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

const positiveInt = (text: string) => /^\d+$/.test(text.trim()) && Number(text) > 0;

/**
 * What would certainly be refused, by field: a key that is not one or is taken, no Worker or
 * version, a dependency on a step that is not (or no longer) in the plan, a cycle, an input that
 * is not JSON, a blank or too long text, a budget that is not a positive number or allows no
 * further revision — and a text the person changed that still holds what a read only showed in
 * place of the original (`shownOnly`: the `[redacted]` mark, a `\u{XXXX}`). A text left as it was
 * read is sent as it is: the kernel takes a call (a Worker with its input) or a text equal to its
 * stored one as shown as unchanged and keeps the original (GO5c) — so an input left as read under
 * a changed Worker counts as written anew.
 */
export function draftProblems(
  draft: PlanDraft,
  detail: GoalDetailWire,
  t: Translate,
  /** The Skill directory, once read in full (`list_skills`, every page) — `null` until then: a
   *  Skill a step names is checked against it only when it is whole. */
  skills: readonly SkillRow[] | null = null,
): ReadonlyMap<FieldKey, string> {
  const problems = new Map<FieldKey, string>();
  const rewrite = (kind: 'mask' | 'escape'): string =>
    kind === 'mask'
      ? t(
          `此处原文已遮蔽，请重新填写：${SECRET_FIELD_MASK} 是读出时遮住的疑似凭据，原文不会再显示；改了这一项，就要把它整段改成不带凭据的写法。`,
          `The original here was masked; write it again: ${SECRET_FIELD_MASK} stands for what looked like a credential when it was read, and the original is never shown again. Once this is changed, write it whole, without the credential.`,
        )
      : t(
          '这里有读出时显示成 \\u{…} 的看不见的字符（比如零宽字符、软连字符）：改了这一项，就要把它们删掉或换成真正的字符，原样提交会把这串字面文字存进去。',
          'This holds characters nobody can see, shown as \\u{…} when read (a zero-width or soft-hyphen character, say): once this is changed, delete them or type the real character; sent as it is, the literal text would be stored.',
        );
  const kept = draft.steps.filter((step) => !step.removed);
  const keys = new Map<string, number>();
  for (const step of kept) keys.set(step.key, (keys.get(step.key) ?? 0) + 1);
  if (kept.length === 0) {
    problems.set('plan', t('计划至少要有一个步骤。', 'A plan needs at least one step.'));
  }
  const delivers = kept.find((step) => step.uid === draft.deliverable?.uid);
  if (
    draft.deliverable &&
    delivers &&
    !deliverableFields(draftOutputSchema(delivers)).includes(draft.deliverable.field)
  ) {
    problems.set(
      'deliverable',
      t(
        '这个步骤的输出约定里没有这个必填的文本字段了，换一个，或选「不声明」。',
        'This step’s output contract no longer declares that required text field: pick another, or None.',
      ),
    );
  }
  const runs = liveRuns(detail);
  for (const step of kept) {
    const at = (field: 'key' | 'worker' | 'dependsOn' | 'filesFrom' | 'maxAttempts' | 'input') =>
      `step:${step.uid}:${field}` as const;
    const input = workerOriginal(step)?.input;
    if (!STEP_KEY_PATTERN.test(step.key)) {
      problems.set(
        at('key'),
        t(
          '步骤名用字母或数字开头，只含字母、数字、. _ -，最长 64 个字符。',
          'A step key starts with a letter or digit and holds only letters, digits, . _ - (at most 64).',
        ),
      );
    } else if ((keys.get(step.key) ?? 0) > 1) {
      problems.set(at('key'), t('和另一个步骤同名。', 'Another step has this key.'));
    } else if (
      step.original === null &&
      detail.planRevision.plan.steps.some((other) => other.key === step.key) &&
      stepEnded(runs.get(step.key))
    ) {
      problems.set(
        at('key'),
        t(
          '已结束的步骤名不能复用：换一个新名字。',
          'An ended step’s key cannot be reused: pick a new one.',
        ),
      );
    }
    if (isWorkerDraft(step) && (step.definitionId === '' || step.version === '')) {
      problems.set(at('worker'), t('选一个 Worker 和版本。', 'Pick a Worker and its version.'));
    }
    const missing = step.dependsOn.filter(
      (dep) => !kept.some((other) => other.key === dep && other.uid !== step.uid),
    );
    if (missing.length > 0) {
      problems.set(
        at('dependsOn'),
        t(
          `依赖的步骤不在计划里了：${missing.join('、')}。取消勾选，或者恢复那一步。`,
          `Depends on steps no longer in the plan: ${missing.join(', ')}. Untick them, or restore the step.`,
        ),
      );
    }
    if (step.checkpoint !== null) {
      for (const [field, problem] of checkpointProblems(step.checkpoint, t)) {
        problems.set(`step:${step.uid}:checkpoint.${field}`, problem);
      }
      // One call, as the kernel takes it: changed anywhere, its question counts as written anew.
      const shown = shownOnly(step.checkpoint.prompt);
      if (shown !== null && checkpointChanged(step)) {
        problems.set(`step:${step.uid}:checkpoint.prompt`, rewrite(shown));
      }
      continue;
    }
    if (step.action !== null) {
      for (const [field, problem] of actionProblems(step.action, t)) {
        problems.set(`step:${step.uid}:action.${field}`, problem);
      }
      // A value taken from a step this one does not wait for, or that the plan no longer has.
      const ahead = step.action.bindings.find(({ from }) => !step.dependsOn.includes(from));
      if (ahead !== undefined && actionChanged(step) && !problems.has(at('dependsOn'))) {
        problems.set(
          at('dependsOn'),
          kept.some((other) => other.key === ahead.from)
            ? t(
                `参数 ${ahead.to} 取自步骤 ${ahead.from} 的结果，要先等它：勾上它，或者把这个参数改为自己填。`,
                `Param ${ahead.to} is taken from the result of step ${ahead.from}, which has to come first: tick it, or fill the param in instead.`,
              )
            : t(
                `参数 ${ahead.to} 取自步骤 ${ahead.from} 的结果，计划里已经没有这一步：恢复它，或者把这个参数改为自己填。`,
                `Param ${ahead.to} is taken from the result of step ${ahead.from}, which the plan no longer has: restore it, or fill the param in instead.`,
              ),
        );
      }
      // One call as well: changed anywhere, its params count as written anew.
      const shown = shownOnly(actionParams(step.action.paramsText)?.params);
      if (shown !== null && actionChanged(step)) {
        problems.set(`step:${step.uid}:action.params`, rewrite(shown));
      }
      continue;
    }
    // S11 GO14: a step reads files only of steps it depends on (the editor drops a step from
    // `filesFrom` when its tick under 「在这些步骤之后」 goes), at most MAX_STEP_FILES_FROM.
    const gone = step.filesFrom.filter(
      (key) => !kept.some((other) => other.key === key && other.uid !== step.uid),
    );
    const unticked = step.filesFrom.filter(
      (key) => !gone.includes(key) && !step.dependsOn.includes(key),
    );
    if (gone.length > 0) {
      problems.set(
        at('filesFrom'),
        t(
          `这一步读取步骤 ${gone.join('、')} 留下的文件，那一步不在计划里了：恢复那一步，或者在下面取消读取它的文件。`,
          `This step reads the files left by step${gone.length > 1 ? 's' : ''} ${gone.join(', ')}, which ${gone.length > 1 ? 'are' : 'is'} no longer in the plan: restore ${gone.length > 1 ? 'them' : 'it'}, or untick reading ${gone.length > 1 ? 'their' : 'its'} files below.`,
        ),
      );
    } else if (unticked.length > 0) {
      problems.set(
        at('filesFrom'),
        t(
          `这一步读取步骤 ${unticked.join('、')} 留下的文件，必须排在它之后：在上面把它勾回来，或者取消读取它的文件。`,
          `This step reads the files left by step${unticked.length > 1 ? 's' : ''} ${unticked.join(', ')}, so it must come after ${unticked.length > 1 ? 'them' : 'it'}: tick ${unticked.length > 1 ? 'them' : 'it'} again above, or untick reading ${unticked.length > 1 ? 'their' : 'its'} files.`,
        ),
      );
    } else if (step.filesFrom.length > MAX_STEP_FILES_FROM) {
      problems.set(
        at('filesFrom'),
        t(
          `一步最多读取 ${MAX_STEP_FILES_FROM} 个步骤留下的文件。`,
          `A step reads the files of at most ${MAX_STEP_FILES_FROM} steps.`,
        ),
      );
    }
    if (step.inputText !== prettyInput(input) && step.inputText.trim() !== '') {
      const parsed = parseJson(step.inputText);
      if (!parsed.ok) {
        problems.set(
          at('input'),
          t(`输入不是合法的 JSON：${parsed.error}`, `The input is not valid JSON: ${parsed.error}`),
        );
      } else {
        const shown = shownOnly(parsed.value);
        if (shown !== null) problems.set(at('input'), rewrite(shown));
      }
    } else if (step.inputText.trim() !== '' && workerChanged(step)) {
      // The Worker and its input are one call: with the Worker changed, the input left as read is
      // taken as written anew, so what a read only showed must be written again (GO5c).
      const shown = shownOnly(input);
      if (shown !== null) {
        problems.set(
          at('input'),
          // The person changed the Worker, not the input: say what to do with the input only.
          `${t(
            '换了 Worker 或版本，这一步的输入就按新写的算，读出时的遮蔽不会再换回原文。',
            'With the Worker or its version changed, the input counts as written anew, and what the read masked is no longer put back.',
          )}${
            shown === 'mask'
              ? t(
                  '请把这一段重新写成不带凭据的输入。',
                  ' Write this input again, without the credential.',
                )
              : t(
                  '请把显示成 \\u{…} 的字符删掉或换成真正的字符。',
                  ' Delete the characters shown as \\u{…}, or type the real ones.',
                )
          }`,
        );
      }
    }
    for (const [field, problem] of specProblems(step, rewrite, t, skills)) {
      problems.set(`step:${step.uid}:spec.${field}`, problem);
    }
  }
  const cycle = dependencyCycle(kept);
  if (cycle !== null) {
    const first = kept.find((step) => step.key === cycle[0]);
    if (first) {
      problems.set(
        `step:${first.uid}:dependsOn`,
        t(
          `依赖成环：${cycle.join(' → ')}。去掉其中一条依赖。`,
          `The dependencies form a cycle: ${cycle.join(' → ')}. Drop one of them.`,
        ),
      );
    }
  }
  let reviews = 0;
  for (const check of draft.acceptance) {
    if (check.removed || check.review === null) continue;
    reviews += 1;
    if (reviews > MAX_PLAN_REVIEW_CHECKS) {
      problems.set(
        `check:${check.uid}`,
        t(
          `一个计划最多 ${MAX_PLAN_REVIEW_CHECKS} 条独立评审：移除这一条或另一条。`,
          `A plan has at most ${MAX_PLAN_REVIEW_CHECKS} reviews: remove this one or another.`,
        ),
      );
    }
    for (const [key, problem] of reviewProblems(check, check.review, kept, rewrite, t)) {
      problems.set(key, problem);
    }
  }
  for (const check of draft.acceptance) {
    if (check.removed || !isConfirmDraft(check)) continue;
    const at = `check:${check.uid}:prompt` as const;
    if (check.prompt.trim() === '') {
      problems.set(at, t('写上要请求人确认什么。', 'Say what the requester confirms.'));
    } else if (check.prompt.length > MAX_ACCEPTANCE_PROMPT_CHARS) {
      problems.set(
        at,
        t(
          `最多 ${MAX_ACCEPTANCE_PROMPT_CHARS} 个字符。`,
          `At most ${MAX_ACCEPTANCE_PROMPT_CHARS} characters.`,
        ),
      );
    } else if (check.prompt !== originalPrompt(check)) {
      const shown = shownOnly(check.prompt);
      if (shown !== null) problems.set(at, rewrite(shown));
    }
  }
  if (draft.reason.length > MAX_REVISION_REASON_CHARS) {
    problems.set(
      'reason',
      t(
        `最多 ${MAX_REVISION_REASON_CHARS} 个字符。`,
        `At most ${MAX_REVISION_REASON_CHARS} characters.`,
      ),
    );
  } else {
    const shown = shownOnly(draft.reason);
    if (shown !== null) problems.set('reason', rewrite(shown));
  }
  const { budget } = draft;
  const notPositive = t('填一个大于 0 的整数。', 'A whole number above 0.');
  // A limit at or under what is already used stops the goal the moment it resumes and a step is
  // to start (the kernel takes it, and checks the budget only before starting steps): the editor
  // holds it on the field then. A revision leaving only ended steps — the goal goes straight to its
  // checks — is not held: removing what is left of a goal that ran out of budget is how it ends.
  const toStart = kept.some((step) => step.original === null || !stepEnded(runs.get(step.key)));
  const used = new Map(
    (toStart ? goalBudgetRows(detail, t) : []).map((row) => [row.key, row] as const),
  );
  const spent = (key: 'tokens' | 'steps' | 'wallClock') => {
    const text = used.get(key)?.usedText ?? '—';
    // Legacy 967 stage 2: the token row is what the goal counted against its budget.
    return key === 'tokens'
      ? t(
          `已计入预算 ${text}，上限要比它大，否则一按「继续」目标就因预算用尽停下。`,
          `${text} counted against the budget already; the limit must be above it, or the goal stops for its budget as soon as it resumes.`,
        )
      : t(
          `已用 ${text}，上限要比它大，否则一按「继续」目标就因预算用尽停下。`,
          `${text} used already; the limit must be above it, or the goal stops for its budget as soon as it resumes.`,
        );
  };
  if (!positiveInt(budget.maxTokens)) problems.set('budget:maxTokens', notPositive);
  else if (toStart && Number(budget.maxTokens) <= (used.get('tokens')?.used ?? 0)) {
    problems.set('budget:maxTokens', spent('tokens'));
  }
  if (!positiveInt(budget.maxSteps)) problems.set('budget:maxSteps', notPositive);
  else if (toStart && Number(budget.maxSteps) <= (used.get('steps')?.used ?? 0)) {
    problems.set('budget:maxSteps', spent('steps'));
  }
  if (!(Number(budget.maxWallClockMinutes) > 0)) {
    problems.set('budget:maxWallClockSeconds', t('填一个大于 0 的数。', 'A number above 0.'));
  } else if (
    toStart &&
    Number(budget.maxWallClockMinutes) * 60 <= (used.get('wallClock')?.used ?? 0)
  ) {
    problems.set('budget:maxWallClockSeconds', spent('wallClock'));
  }
  const needed = detail.usage.revisions + 1;
  if (!/^\d+$/.test(budget.maxRevisions.trim())) {
    problems.set('budget:maxRevisions', t('填一个整数。', 'A whole number.'));
  } else if (Number(budget.maxRevisions) < needed) {
    problems.set(
      'budget:maxRevisions',
      t(
        `这是第 ${needed} 次修订，上限至少要 ${needed}。`,
        `This is revision ${needed}; the limit must be at least ${needed}.`,
      ),
    );
  }
  return problems;
}

/**
 * S11 GO15b: what in a step's WorkerSpec would certainly be refused (`WorkerSpecSchema`): a token cap
 * that is not a whole number above 0 or is over the limit, a responsibility that says nothing or is
 * too long, a list longer than the limit — and the responsibility as read holding what a read only
 * showed (`shownOnly`): the WorkerSpec is one call (GO5c), so with any of its fields changed the
 * responsibility left as read counts as written anew, and changed it is held to the same rule.
 */
function specProblems(
  step: StepDraft,
  rewrite: (kind: 'mask' | 'escape') => string,
  t: Translate,
  skills: readonly SkillRow[] | null,
): ReadonlyMap<SpecField, string> {
  const problems = new Map<SpecField, string>();
  const { spec } = step;
  // UX P2-1 on #889: a WorkerSpec that names a Skill with no published version and no draft the
  // person may see (deprecated, gone) keeps the step from starting (`step_skill_deprecated`) — the
  // definition's own Skills mount best effort, the WorkerSpec's are held to. Checked only for a
  // WorkerSpec sent as written (a new step's, or one changed here): one kept as read is the
  // kernel's to hint, and holding the plan to it would block every other change.
  if (skills !== null && spec.skills !== null && (step.original === null || specChanged(step))) {
    const unusable = spec.skills.filter((ref) => skillRefUse(skills, ref) === 'unusable');
    if (unusable.length > 0) {
      const names = unusable.map(skillRefShown);
      problems.set(
        'skills',
        t(
          `${names.join('、')} 已弃用或不在了：这一步点名它就不会开始。取消勾选，或者勾「沿用定义」。`,
          `${names.join(', ')}: deprecated or gone — a step naming it does not start. Untick it, or tick "As the definition has it".`,
        ),
      );
    }
  }
  const cap = spec.tokenBudget.trim();
  if (cap !== '') {
    if (!/^\d+$/.test(cap) || Number(cap) <= 0) {
      problems.set(
        'tokenBudget',
        t('填一个大于 0 的整数，或者清空。', 'A whole number above 0, or blank.'),
      );
    } else if (Number(cap) > MAX_WORKER_SPEC_TOKEN_BUDGET) {
      problems.set(
        'tokenBudget',
        t(
          `最多 ${MAX_WORKER_SPEC_TOKEN_BUDGET.toLocaleString()}。`,
          `At most ${MAX_WORKER_SPEC_TOKEN_BUDGET.toLocaleString()}.`,
        ),
      );
    }
  }
  for (const field of ['skills', 'gates', 'capabilities', 'observeScope'] as const) {
    if ((spec[field]?.length ?? 0) > MAX_WORKER_SPEC_LIST) {
      problems.set(
        field,
        t(`最多选 ${MAX_WORKER_SPEC_LIST} 个。`, `Pick at most ${MAX_WORKER_SPEC_LIST}.`),
      );
    }
  }
  const original = workerOriginal(step)?.spec?.instructions ?? '';
  if (spec.instructions !== '' && spec.instructions.trim() === '') {
    problems.set(
      'instructions',
      t(
        '只有空白：写上这一步的说明，或者清空。',
        'Only blanks: say what the step does, or clear it.',
      ),
    );
  } else if (spec.instructions.length > MAX_WORKER_SPEC_INSTRUCTIONS_CHARS) {
    problems.set(
      'instructions',
      t(
        `最多 ${MAX_WORKER_SPEC_INSTRUCTIONS_CHARS} 个字符。`,
        `At most ${MAX_WORKER_SPEC_INSTRUCTIONS_CHARS} characters.`,
      ),
    );
  } else if (spec.instructions !== original) {
    const shown = shownOnly(spec.instructions);
    if (shown !== null) problems.set('instructions', rewrite(shown));
  } else if (spec.instructions !== '' && specChanged(step)) {
    const shown = shownOnly(original);
    if (shown !== null) {
      problems.set(
        'instructions',
        // The person changed another field of the WorkerSpec: say what to do with this one only.
        `${t(
          '改了这一步对 Worker 的调整，这一段说明就按新写的算，读出时的遮蔽不会再换回原文。',
          'With the step’s adjustments to its Worker changed, this text counts as written anew, and what the read masked is no longer put back.',
        )}${
          shown === 'mask'
            ? t('请把它重新写成不带凭据的说明。', ' Write it again, without the credential.')
            : t(
                '请把显示成 \\u{…} 的字符删掉或换成真正的字符。',
                ' Delete the characters shown as \\u{…}, or type the real ones.',
              )
        }`,
      );
    }
  }
  return problems;
}

/** What a Skill reference (a name or an id, as a WorkerSpec names it) is in the console's Skill
 *  directory (`list_skills`: each family's latest version — published, or a draft the viewer may
 *  see, which carries the family's published version as `inUse`), in the order the kernel classes
 *  it when a step starts (`classifySkillRefs`): `published` — a published version, what a run
 *  mounts; `draft` — only a draft, a step naming it waits for a trial to be approved; `unusable` —
 *  neither (its versions deprecated, or gone): a step naming it does not start. */
export type SkillRefUse = 'published' | 'draft' | 'unusable';

export function skillRefUse(
  rows: readonly Pick<SkillRow, 'id' | 'name' | 'status' | 'inUse'>[],
  ref: string,
): SkillRefUse {
  const seen = new Set<string>();
  for (const row of rows) {
    for (const version of row.inUse ? [row, row.inUse] : [row]) {
      if (version.id === ref || version.name === ref) seen.add(version.status);
    }
  }
  return seen.has('published') ? 'published' : seen.has('draft') ? 'draft' : 'unusable';
}

/** Whether a step of the plan in force now names another Worker or version (a new step: no). */
export function workerChanged(step: StepDraft): boolean {
  const original = workerOriginal(step);
  return (
    original !== null &&
    (step.definitionId !== original.worker.definitionId ||
      step.version !== String(original.worker.version))
  );
}

/** GO19a-2: whether a checkpoint is not the plan in force's as it is (one added: yes). */
function checkpointChanged(step: StepDraft): boolean {
  const original = checkpointOriginal(step);
  if (original === null || step.checkpoint === null) return true;
  const place = { key: step.key, dependsOn: dependsOnOf(step) };
  return checkpointStepOf(place, step.checkpoint, original) !== original;
}

/** GO19b: whether an action is not the plan in force's as it is (one added: yes). */
export function actionChanged(step: StepDraft): boolean {
  const original = actionOriginal(step);
  return original === null || actionStep(step) !== original;
}

/** GO19b: whether what the action of the plan in force calls changes: its gate, its Operation, what
 *  it is called with. The step's own checks go by what it called before. */
export function actionCallChanged(step: StepDraft): boolean {
  const original = actionOriginal(step);
  if (original === null) return false;
  const made = actionStep(step);
  const call = ({ operation: { gatekeeperId, name }, params, bindings }: OperationPlanStep) =>
    stableJson([gatekeeperId, name, params ?? null, bindings ?? []]);
  return made === null || call(made) !== call(original);
}

/** S11 GO18b: what keeps a review the editor holds from being sent — the kernel's own rules
 *  (`ReviewCheckSchema`, `reviewShapeProblems`) that the editor can tell: steps of the plan, each
 *  once, at most {@link MAX_REVIEW_SUBJECTS}; 1 to {@link MAX_REVIEW_CRITERIA} criteria, each
 *  saying something, within {@link MAX_REVIEW_CRITERION_CHARS}; and, once the review changes, no
 *  criterion still as a read only showed it (the review is one call: changed anywhere, every
 *  criterion counts as written anew). Whether a description carries a credential, and whether the
 *  model is offered and allowed, the kernel says. */
function reviewProblems(
  check: CheckDraft,
  review: ReviewDraft,
  kept: readonly StepDraft[],
  rewrite: (kind: 'mask' | 'escape') => string,
  t: Translate,
): ReadonlyMap<FieldKey, string> {
  const problems = new Map<FieldKey, string>();
  const missing = review.subjects.filter((subject) => !kept.some((step) => step.key === subject));
  if (review.subjects.length === 0) {
    problems.set(
      `check:${check.uid}:subjects`,
      t('勾选要评审的步骤，至少一步。', 'Tick the steps to review, at least one.'),
    );
  } else if (missing.length > 0) {
    problems.set(
      `check:${check.uid}:subjects`,
      t(
        `要评审的步骤不在计划里了：${missing.join('、')}。取消勾选，或者恢复那一步。`,
        `Reviews steps no longer in the plan: ${missing.join(', ')}. Untick them, or restore the step.`,
      ),
    );
  } else if (review.subjects.length > MAX_REVIEW_SUBJECTS) {
    problems.set(
      `check:${check.uid}:subjects`,
      t(
        `一条评审最多评 ${MAX_REVIEW_SUBJECTS} 个步骤。`,
        `A review reviews at most ${MAX_REVIEW_SUBJECTS} steps.`,
      ),
    );
  }
  if (review.criteria.length === 0 || review.criteria.length > MAX_REVIEW_CRITERIA) {
    problems.set(
      `check:${check.uid}:criteria`,
      t(
        `一条评审有 1 到 ${MAX_REVIEW_CRITERIA} 条标准。`,
        `A review has 1 to ${MAX_REVIEW_CRITERIA} criteria.`,
      ),
    );
  }
  const changed = reviewChanged(check);
  for (const criterion of review.criteria) {
    const at = `check:${check.uid}:criterion:${criterion.uid}` as const;
    if (criterion.description.trim() === '') {
      problems.set(
        at,
        t(
          '写上这条标准：好的产出在这一点上是什么样。',
          'Say what this criterion asks: what good output looks like on this point.',
        ),
      );
    } else if (criterion.description.length > MAX_REVIEW_CRITERION_CHARS) {
      problems.set(
        at,
        t(
          `最多 ${MAX_REVIEW_CRITERION_CHARS} 个字符。`,
          `At most ${MAX_REVIEW_CRITERION_CHARS} characters.`,
        ),
      );
    } else if (changed) {
      const shown = shownOnly(criterion.description);
      if (shown !== null) problems.set(at, rewrite(shown));
    }
  }
  return problems;
}

/** A confirmation's prompt as the plan in force has it (`''` for one this revision adds). */
export function originalPrompt(check: CheckDraft): string {
  return check.original?.kind === 'requester_confirm' ? check.original.prompt : '';
}

/** A cycle among the kept steps' dependencies, as keys, the first repeated at the end; `null`
 *  when none. */
export function dependencyCycle(steps: readonly StepDraft[]): string[] | null {
  const deps = new Map(steps.map((step) => [step.key, step.dependsOn] as const));
  const state = new Map<string, 'open' | 'done'>();
  const path: string[] = [];
  const visit = (key: string): string[] | null => {
    if (state.get(key) === 'done') return null;
    if (state.get(key) === 'open') return [...path.slice(path.indexOf(key)), key];
    state.set(key, 'open');
    path.push(key);
    for (const dep of deps.get(key) ?? []) {
      if (!deps.has(dep)) continue;
      const found = visit(dep);
      if (found) return found;
    }
    path.pop();
    state.set(key, 'done');
    return null;
  };
  for (const step of steps) {
    const found = visit(step.key);
    if (found) return found;
  }
  return null;
}

/**
 * The field a refusal's `details.field` names (GO5c's `credentials_in_text` /
 * `redacted_text_submitted` on `revise_goal`, and each of their listed paths): `reason`,
 * `plan.steps.<i>…` (the i-th step sent: `…input…` its input, anything else in it — reconcile
 * declarations, its own checks — the step), `plan.acceptance.<i>…` (the i-th check sent:
 * `…prompt` its prompt, else the check). Anything else: the plan.
 */
export function fieldOfRefusal(field: string, draft: PlanDraft): FieldKey {
  if (field === 'reason') return 'reason';
  const step = /^(?:plan\.)?steps(?:\.|\[)(\d+)\]?(?:\.(.*))?$/.exec(field);
  if (step) {
    const sent = draft.steps.filter((item) => !item.removed)[Number(step[1])];
    if (sent === undefined) return 'plan';
    const rest = step[2] ?? '';
    if (rest.startsWith('input')) return `step:${sent.uid}:input`;
    if (rest === 'key') return `step:${sent.uid}:key`;
    if (rest.startsWith('filesFrom')) return `step:${sent.uid}:filesFrom`;
    if (sent.checkpoint !== null) return checkpointFieldOf(sent, rest);
    if (sent.action !== null) return actionFieldOf(sent, rest);
    // S11 GO15b: a WorkerSpec field (`spec.instructions`, `spec.skills.0`) lands on its field.
    const spec = rest.startsWith('spec.') ? specFieldOf(rest) : null;
    if (spec !== null) return `step:${sent.uid}:spec.${spec}`;
    return `step:${sent.uid}`;
  }
  if (/^(?:plan\.)?deliverable\b/.test(field)) return 'deliverable';
  const check = /^(?:plan\.)?acceptance(?:\.|\[)(\d+)\]?(?:\.(.*))?$/.exec(field);
  if (check) {
    const sent = draft.acceptance.filter((item) => !item.removed)[Number(check[1])];
    if (sent === undefined) return 'plan';
    return checkFieldOf(sent, check[2] ?? '');
  }
  return 'plan';
}

/** The field of a checkpoint a path below it, or a problem's wording, names — else the step. */
function checkpointFieldOf(step: StepDraft, what: string): FieldKey {
  const field = checkpointProblemField(what);
  return field === null ? `step:${step.uid}` : `step:${step.uid}:checkpoint.${field}`;
}

/** GO19b: the field of an action a path below it, or a problem's wording, names — else the step. */
function actionFieldOf(step: StepDraft, what: string): FieldKey {
  const field = actionProblemField(what);
  return field === null ? `step:${step.uid}` : `step:${step.uid}:action.${field}`;
}

/** The field of a check a path below it names (`prompt`; a review's `subjects…`,
 *  `criteria.<i>…`, `passAt`, `model`), else the check. */
function checkFieldOf(check: CheckDraft, path: string): FieldKey {
  if (path.startsWith('prompt')) return `check:${check.uid}:prompt`;
  if (check.review === null) return `check:${check.uid}`;
  const criterion = /^criteria(?:\.|\[)(\d+)/.exec(path);
  if (criterion) {
    const found = check.review.criteria[Number(criterion[1])];
    return found ? `check:${check.uid}:criterion:${found.uid}` : `check:${check.uid}:criteria`;
  }
  if (path.startsWith('criteria')) return `check:${check.uid}:criteria`;
  if (path.startsWith('subjects')) return `check:${check.uid}:subjects`;
  if (path === 'passAt') return `check:${check.uid}:passAt`;
  if (path === 'model') return `check:${check.uid}:model`;
  return `check:${check.uid}`;
}

/** S11 GO18b: the field of a review one of the kernel's plan problems is about
 *  (`reviewShapeProblems`, `reviewModelProblems`: `… "<key>": <what>`), else the check. */
function reviewProblemField(check: CheckDraft, what: string): FieldKey {
  if (check.review === null) return `check:${check.uid}`;
  const criterion = /^criteria\[(\d+)\] "([^"]+)"/.exec(what);
  if (criterion) {
    const found =
      check.review.criteria.find((item) => item.key === criterion[2]) ??
      check.review.criteria[Number(criterion[1])];
    return found ? `check:${check.uid}:criterion:${found.uid}` : `check:${check.uid}:criteria`;
  }
  if (/^reviews step "/.test(what)) return `check:${check.uid}:subjects`;
  if (/^model\b/.test(what)) return `check:${check.uid}:model`;
  return `check:${check.uid}`;
}

/** The WorkerSpec field a path below a step names (`spec.model`, `spec.skills.0`), or a bare field
 *  name; `null` for anything else. */
function specFieldOf(path: string): SpecField | null {
  const name = path.startsWith('spec.') ? (path.slice('spec.'.length).split('.')[0] ?? '') : path;
  return (SPEC_FIELDS as readonly string[]).includes(name) ? (name as SpecField) : null;
}

/** Where one of the kernel's plan problems (`details.problems`, `path: message`) belongs: the
 *  step or check its path or wording names, else the plan. */
export function fieldOfProblem(problem: string, draft: PlanDraft): FieldKey {
  const path = /^(?:plan\.)?((?:steps|acceptance)\.\d+(?:\.[\w.]+)?):/.exec(problem);
  if (path?.[1]) return fieldOfRefusal(path[1], draft);
  // RS2: what the checks say together, though the kernel words it at the first of them.
  if (holdOnlyProblemText(problem, (_zh, en) => en) !== null) return 'acceptance';
  // A plan-level check: `acceptance[<i>] "<key>": …` (a step's own checks carry the step prefix).
  const check = /^acceptance\[(\d+)\] "([^"]+)": /.exec(problem);
  if (check) {
    const sent = draft.acceptance.filter((item) => !item.removed);
    const found = sent.find((item) => item.key === check[2]) ?? sent[Number(check[1])];
    return found ? reviewProblemField(found, problem.slice(check[0].length)) : 'plan';
  }
  // A3: `deliverable: …` names a step too, but is about which text is the goal's deliverable.
  if (problem.startsWith('deliverable: ')) return 'deliverable';
  const named = /step "([^"]+)"/.exec(problem);
  if (named) {
    const step = draft.steps.find((item) => !item.removed && item.key === named[1]);
    // S11 GO14: `step "<key>": filesFrom[<i>] …` is about what the step reads.
    if (step && /^step "[^"]+": filesFrom\[/.test(problem)) return `step:${step.uid}:filesFrom`;
    // S11 GO15b: `step "<key>": spec: <field> …` (`workerSpecProblems`) is about that field.
    const spec = /^step "[^"]+": spec: (\w+)/.exec(problem);
    const field = spec?.[1] === undefined ? null : specFieldOf(spec[1]);
    if (step && field !== null) return `step:${step.uid}:spec.${field}`;
    const what = problem.replace(/^.*?step "[^"]+": /, '');
    if (step && step.checkpoint !== null) return checkpointFieldOf(step, what);
    if (step && step.action !== null) return actionFieldOf(step, what);
    if (step) return `step:${step.uid}`;
  }
  return 'plan';
}

/** The plan's default attempts per step, for the select's first option. */
export const DEFAULT_ATTEMPTS = DEFAULT_MAX_ATTEMPTS;
