import type {
  AcceptanceCheck,
  ActionFailureCode,
  ActionRequestDecidersWire,
  ActionRequestFailureKind,
  ActionRequestReconciliation,
  CitedGoalPrecedentWire,
  FactCheck,
  FactObjectRef,
  GoalAbsenceBaselineWire,
  GoalAcceptanceCheckKind,
  GoalAcceptanceCheckWire,
  GoalDetailWire,
  GoalOutcome,
  GoalOutcomeBasis,
  GoalPlan,
  GoalRefutationCause,
  GoalRunChange,
  GoalRunPauseReason,
  GoalRunStatus,
  GoalRunWire,
  GoalStepKind,
  ObjectiveOutcome,
  ObservationAbsenceCheck,
  ObservationCheck,
  ObserveCompareCheck,
  OperationPlanStep,
  OutputJsonValue,
  OutputSchema,
  OutputSchemaType,
  PlanHint,
  PlanSourceProcedureWire,
  PlanStep,
  PlanningRoundWire,
  Predicate,
  PredicateJsonValue,
  StepAcceptanceState,
  StepBinding,
  StepRemoval,
  StepRunFailureCategory,
  StepRunWaitingReason,
  StepRunWire,
  UnavailableBinding,
  UnresolvedGoalActionWire,
  WorkerPlanStep,
  WorkerSpec,
  WorkerStepAcceptanceCheck,
} from '@nexttime/shared';
import {
  CACHE_READ_PERMILLE,
  EVALUATION_START_REFUSAL_VALUES,
  type EvaluationStartRefusal,
  GOAL_PLANNER_NO_PROGRESS_LIMIT,
  PLAN_HINT_ADMISSION,
  isStepCheckMade,
  isWorkerPlanStep,
  stepAcceptance,
  visibleText,
} from '@nexttime/shared';
import { decidersText } from './action-deciders.js';
import { actionLabel } from './capability-labels.js';
import { baselinePause } from './check-baselines.js';
import { clipMiddle, redactSensitive, shortId } from './format.js';
import {
  currentPlanningConclusion,
  plannerRoundsUsedUpText,
  planningOutcomeText,
} from './goal-planner.js';
import { REVIEW_UNAVAILABLE_TEXT, inPlanOrder } from './goal-review.js';
import { pendingTrialStepKeys } from './goal-trials.js';
import { isUuidLike } from './graph-view.js';
import type { Translate } from './i18n.js';
import { dailyBudgetsResetText } from './model-refused.js';
import type { GoalStatusFilter } from './router.js';

/**
 * lib/goals (S11 GO6): what the console's goal pages (`components/goals/*`) read out of the
 * `goal` capability group's one wire shape (`wire/goal.ts`) — the sentences for its sub-states, a
 * plan's predicates, its budget, and the difference between two plan revisions. No capability
 * calls and no React: the pages call and render. What a person may do to a goal is
 * `lib/goal-actions.ts`'s, so nothing here names a button.
 *
 * Words follow the design (plan §9 "语义一致"): 目标 is the GoalRun, 步骤 a StepRun, 任务 a Task one
 * attempt of a step ran as; 执行状态 (how far it ran) and 目标结果 (whether it was achieved) stay
 * apart; 请求人 is the principal the goal acts for.
 */

/** Legacy 470: 「名字 · 类型」 by Object id (`useObjectLabels`). */
export type ObjectNames = ReadonlyMap<string, string>;

const NO_NAMES: ObjectNames = new Map();

const TERMINAL_GOAL_STATUSES: ReadonlySet<GoalRunStatus> = new Set([
  'completed',
  'cancelled',
  'failed',
]);

export function isTerminalGoalStatus(status: GoalRunStatus): boolean {
  return TERMINAL_GOAL_STATUSES.has(status);
}

/** Whether a goal is in a tab of the 目标 list. `waitsOnReader` is asked of the caller, who knows the
 *  reader; a goal being cancelled is still at work until it has ended. */
export function goalMatchesStatus(
  goal: Pick<GoalRunWire, 'status'>,
  filter: GoalStatusFilter,
  waitsOnReader: boolean,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'waiting':
      return waitsOnReader;
    case 'proposed':
    case 'paused':
    case 'completed':
      return goal.status === filter;
    case 'active':
      return (
        goal.status === 'running' || goal.status === 'verifying' || goal.status === 'cancelling'
      );
    case 'ended':
      return goal.status === 'cancelled' || goal.status === 'failed';
  }
}

/** The one budget reading a row of the 目标 list has room for: tokens — or, when the goal stopped on
 *  its budget with tokens left, the dimension that ran out, so the bar never contradicts the pause. */
export function goalBudgetReading(goal: GoalRunWire, t: Translate, now?: number): BudgetRow {
  const rows = goalBudgetRows(goal, t, now);
  const [tokens] = rows as readonly [BudgetRow, ...BudgetRow[]];
  if (goal.pauseReason !== 'budget_exhausted' || tokens.used >= tokens.max) return tokens;
  return exhaustedBudget(rows)[0] ?? tokens;
}

/** Steps of the plan in force that have finished, of all of them (superseded ones left out). */
export function goalStepProgress(goal: GoalRunWire): {
  readonly done: number;
  readonly total: number;
} {
  const counts = goal.stepCounts;
  const total =
    counts.pending +
    counts.ready +
    counts.running +
    counts.waiting +
    counts.succeeded +
    counts.failed +
    counts.cancelled +
    counts.skipped;
  return { done: counts.succeeded + counts.skipped, total };
}

const PAUSE_REASON: Readonly<Record<GoalRunPauseReason, readonly [string, string]>> = {
  requested: ['有人暂停了它', 'Someone paused it'],
  budget_exhausted: ['预算用完', 'Budget used up'],
  no_progress: ['连续没有进展', 'No progress'],
  authority_lost: ['请求人缺少授权', 'Requester lacks authority'],
  needs_decision: ['需要人决定', 'Needs a decision'],
  awaiting_reconcile: ['等人核对', 'Waiting for a check'],
  model_refused: ['模型调用被平台拒绝', 'Model calls refused'],
};

/** Why a goal is paused, in a few words (the list row, the chip beside the status). */
export function goalPauseReasonLabel(reason: GoalRunPauseReason, t: Translate): string {
  const [zh, en] = PAUSE_REASON[reason];
  return t(zh, en);
}

const WAITING_REASON: Readonly<Record<StepRunWaitingReason, readonly [string, string]>> = {
  approval: ['等动作审批或执行', 'Waiting on an action’s approval or run'],
  reconcile: ['等核对动作是否生效', 'Waiting to learn whether an action took effect'],
  external: ['等平台之外的事', 'Waiting on something outside the platform'],
  acceptance: ['平台正在验收这一步', 'The platform is checking this step'],
  acceptance_unavailable: [
    '无法验收：检查做不了，等人决定',
    'Could not be checked: waits on a person',
  ],
  step_approval: ['等人决定这个检查点', 'Waiting for a person to decide this checkpoint'],
};

/** GO19: what a step of a plan is. An approval step reads 「检查点」, not 「审批」: it approves no
 *  action (design §8.4). */
const STEP_KIND: Readonly<Record<GoalStepKind, readonly [string, string]>> = {
  worker: ['Worker 步', 'Worker step'],
  operation: ['动作步', 'Action step'],
  approval: ['检查点', 'Checkpoint'],
};

export function stepKindLabel(kind: GoalStepKind, t: Translate): string {
  const [zh, en] = STEP_KIND[kind];
  return t(zh, en);
}

export function stepWaitingReasonLabel(reason: StepRunWaitingReason, t: Translate): string {
  const [zh, en] = WAITING_REASON[reason];
  return t(zh, en);
}

const FAILURE: Readonly<
  Record<
    StepRunFailureCategory,
    { readonly short: readonly [string, string]; readonly detail: readonly [string, string] }
  >
> = {
  transient: {
    short: ['运行出错', 'Run error'],
    detail: [
      '任务没能运行或中途退出，或动作没有送达；平台会在尝试次数内自动重试。',
      'The task could not run or died, or an action was not delivered; the platform retries within the attempt limit.',
    ],
  },
  authority_lost: {
    short: ['缺少授权', 'Authority lost'],
    detail: [
      '请求人已经没有这一步需要的授权，需要人决定。',
      'The requester no longer holds what this step needs; a person decides.',
    ],
  },
  contract_violation: {
    short: ['结果不合约定', 'Result broke its contract'],
    detail: [
      'Worker 没有交回平台接受的结果：输出始终不符合这一步的输出约定，或没有报告结果。第一次平台会自动返工一次，并把被拒的原因告诉 Worker；返工后仍是这样，需要人决定。',
      'The Worker never handed back a result the platform accepted: its output never met the step’s output contract, or it reported none. The first time, the platform redoes the step once and tells the Worker what was refused; if the rework ends the same way, a person decides.',
    ],
  },
  verification_failed: {
    short: ['验收没通过', 'Verification failed'],
    detail: [
      '这一步的验收检查做了，结果不符合期望。重试会重做这一步的工作，所以只由人重试。',
      'A check of this step was made and did not pass. A retry redoes the work, so only a person retries it.',
    ],
  },
  outcome_unknown: {
    short: ['结果不明', 'Outcome unknown'],
    detail: [
      '动作可能已经执行，核对也没能确认，平台不会自动重试。',
      'An action may have run and the check could not tell; never retried on its own.',
    ],
  },
  action_refused: {
    short: ['动作被拒', 'Action refused'],
    detail: [
      '动作被门或目标系统拒绝、被审批人拒绝、过期或被策略否决；原样再提也会得到同样的答复。',
      'An action was refused by the gate or its target, rejected, expired or denied; asking again unchanged gets the same answer.',
    ],
  },
  not_approved: {
    short: ['检查点没有通过', 'Checkpoint not passed'],
    detail: [
      '有人在这个检查点选了不继续，或者没人在限期内决定；平台不会自己再问一次。',
      'Someone said no at this checkpoint, or nobody decided in time; the platform does not ask again on its own.',
    ],
  },
};

/** Legacy 515: why the evaluation seal refused to start a step's Worker — the Task's own failure
 *  reason, one of the shared `EvaluationStartRefusal` values (an entry Turn's
 *  `system.turn_not_started` names the same ones). The step fails `transient`, but the platform
 *  does not retry it (a retry is refused the same way) and the run pauses `needs_decision`, so the
 *  category's words do not fit. */
export type SealRefusedReason = EvaluationStartRefusal;

/** The seal's refusal that ended `run`'s latest attempt, or `null` (also while it is not failed). */
export function sealRefusedReasonOf(
  run: Pick<StepRunWire, 'status' | 'attempts'>,
): SealRefusedReason | null {
  if (run.status !== 'failed') return null;
  let latest: StepRunWire['attempts'][number] | undefined;
  for (const attempt of run.attempts) {
    if (latest === undefined || attempt.attempt > latest.attempt) latest = attempt;
  }
  const reason = latest?.status === 'failed' ? latest.failureReason : null;
  return reason !== null && (EVALUATION_START_REFUSAL_VALUES as readonly string[]).includes(reason)
    ? (reason as SealRefusedReason)
    : null;
}

const SEAL_REFUSED_FAILURE: Readonly<
  Record<
    SealRefusedReason,
    { readonly short: readonly [string, string]; readonly detail: readonly [string, string] }
  >
> = {
  evaluation_withheld: {
    short: ['含评测保留的内容', 'Reserved for evaluation'],
    detail: [
      'Worker 没有启动：它要读的内容（这一步的输入、Worker 的系统提示词、平台的附加指令或挂载的 Skill）里有评测用例集留作测试的部分。重试沿用这次的 Worker 版本和 Skill，会被同样拦下，所以平台不自动重试；要修订计划或取消目标。在平台的附加指令里的话，平台管理员可以在「平台设置」里修改，之后再重试这一步。',
      'The Worker was not started: what it would read (the step’s input, the Worker’s system prompt, the platform’s appended instructions or a mounted Skill) holds text an evaluation suite keeps for testing. A retry keeps this attempt’s Worker version and Skills and is refused the same way, so the platform does not retry it; revise the plan or cancel the goal. If it is in the platform’s appended instructions, a platform administrator can change them in Platform settings, and then the step can be retried.',
    ],
  },
  evaluation_paused: {
    short: ['智能体已暂停', 'Agents paused'],
    detail: [
      'Worker 没有启动：评测防泄漏暂停了代请求人行动的智能体。平台不自动重试；工作区所有者在「评测」解除暂停后，可以重试这一步。',
      'The Worker was not started: the evaluation seal has paused the agents acting for the requester. The platform does not retry it; once a workspace owner releases the pause under Evaluation, the step can be retried.',
    ],
  },
};

/** GO19b: who said no to an action that did not run — the four ways into `action_refused`. */
export type ActionNotRun = 'rejected' | 'expired' | 'denied' | 'refused';

const ACTION_NOT_RUN: Readonly<
  Record<
    ActionNotRun,
    { readonly short: readonly [string, string]; readonly detail: readonly [string, string] }
  >
> = {
  rejected: {
    short: ['动作没有获批', 'Action not approved'],
    detail: [
      '审批的人拒绝了它，没有执行；理由在动作的页面上。重试这一步会重新请人审批，也可以先修订计划。',
      'Whoever decides its approval said no, so it did not run; the reason is on the action’s page. Retrying the step asks for approval again; or revise the plan first.',
    ],
  },
  expired: {
    short: ['没人及时审批', 'Nobody approved in time'],
    detail: [
      '审批过期了，动作没有执行，没有人说不行。重试这一步会重新请人审批；先看看能批的人在不在。',
      'Its approval expired, so it did not run; nobody said no. Retrying the step asks again — see first that someone who can approve is around.',
    ],
  },
  denied: {
    short: ['审批规则不允许', 'Not allowed by the rules'],
    detail: [
      '审批规则不许这个请求人执行这个动作，没有执行，也没有问人。规则或授权不变，重试还是一样；工作区所有者可以改，或者修订计划。',
      'The approval rules do not let this requester run it, so it did not run and nobody was asked. Unless the rules or the grant change, a retry ends the same way; a workspace owner can change them, or revise the plan.',
    ],
  },
  refused: {
    short: ['门拒绝执行', 'Refused by the gate'],
    detail: [
      '门或它背后的系统拒绝了这次调用，没有执行；原因写在这个动作后面。原样再试也会得到同样的答复，先按原因处理，或者修订计划。',
      'The gate, or the system behind it, refused the call, so it did not run; the reason is beside the action. The same call gets the same answer: deal with the reason first, or revise the plan.',
    ],
  },
};

/** How the action a step failed `action_refused` over came not to run: its latest one that ended
 *  without running. `null` for any other failure, or where no such action is shown. */
export function actionNotRunOf(
  run: Pick<StepRunWire, 'failureCategory' | 'actions'>,
): ActionNotRun | null {
  if (run.failureCategory !== 'action_refused') return null;
  for (const { status, failureKind } of [...run.actions].reverse()) {
    if (status === 'rejected' || status === 'expired' || status === 'denied') return status;
    if (failureKind === 'refused') return 'refused';
  }
  return null;
}

/** A failed step's category as a short label and one sentence — or, when the evaluation seal
 *  refused its latest attempt's start (`sealRefusedReasonOf`), that refusal's; or, where it failed
 *  over an action that did not run, how that came about (`actionNotRunOf`). */
export function stepFailureText(
  category: StepRunFailureCategory,
  t: Translate,
  sealRefused: SealRefusedReason | null = null,
  notRun: ActionNotRun | null = null,
): { readonly short: string; readonly detail: string } {
  const entry =
    sealRefused !== null
      ? SEAL_REFUSED_FAILURE[sealRefused]
      : notRun !== null
        ? ACTION_NOT_RUN[notRun]
        : FAILURE[category];
  return { short: t(entry.short[0], entry.short[1]), detail: t(entry.detail[0], entry.detail[1]) };
}

/** The first step of the plan in force whose latest attempt the evaluation seal refused to start,
 *  with the refusal and the attempt in words — `null` when none did. */
function sealRefusedStep(
  steps: readonly StepRunWire[] | undefined,
  t: Translate,
): {
  readonly step: StepRunWire;
  readonly reason: SealRefusedReason;
  readonly attempt: string;
} | null {
  for (const step of steps ?? []) {
    if (step.supersededInRevision !== null) continue;
    const reason = sealRefusedReasonOf(step);
    if (reason === null) continue;
    const attempt = t(
      `步骤「${step.stepKey}」第 ${step.attemptCount} 次尝试`,
      `step ${step.stepKey}’s attempt ${step.attemptCount}`,
    );
    return { step, reason, attempt };
  }
  return null;
}

/** Legacy 515 (UX acceptance of #1486): a `needs_decision` pause at a step whose start the
 *  evaluation seal refused — which step, why, and what a person does next, since a retry is
 *  refused the same way. `agentsPaused` is get_goal's `requesterAgentsPaused` (UX P2 on #1486):
 *  `false` once the owner released the pause that refused it, so the step can be retried now;
 *  `undefined` when not read. `null` when no step of the plan in force failed so. */
function sealRefusedPauseText(
  steps: readonly StepRunWire[] | undefined,
  agentsPaused: boolean | undefined,
  t: Translate,
  toRequester = false,
): string | null {
  const refused = sealRefusedStep(steps, t);
  if (refused === null) return null;
  const { reason, attempt } = refused;
  const [whoZh, whoEn] = requesterNamed(toRequester);
  if (reason === 'evaluation_paused' && agentsPaused === false) {
    return t(
      `需要人决定：${attempt}没有启动，因为当时评测防泄漏暂停了代${whoZh}行动的智能体。这个暂停已经解除，可以重试这一步，也可以修订计划或取消目标。`,
      `A person must decide: ${attempt} did not start, because the evaluation seal had paused the agents acting for ${whoEn}. That pause has been released: the step can be retried now, or revise the plan or cancel the goal.`,
    );
  }
  return reason === 'evaluation_paused'
    ? t(
        `需要人决定：${attempt}没有启动，因为评测防泄漏暂停了代${whoZh}行动的智能体。工作区所有者在「评测」查看并解除暂停后，可以重试这一步；在此之前重试也会被拒。也可以取消目标。`,
        `A person must decide: ${attempt} did not start, because the evaluation seal has paused the agents acting for ${whoEn}. Once a workspace owner reviews and releases the pause under Evaluation, the step can be retried; until then a retry is refused too. You can also cancel the goal.`,
      )
    : t(
        `需要人决定：${attempt}没有启动，因为 Worker 要读的内容（这一步的输入、Worker 的系统提示词、平台的附加指令或挂载的 Skill）里有评测用例集留作测试的部分。重试会被同样拦下，因为重试沿用这次的 Worker 版本和 Skill。请修订计划，去掉这一步输入里的那段，或让这一步改用不含它的 Worker 版本（由工作区所有者或构建者发布）；在平台的附加指令里的话，平台管理员可以在「平台设置」里修改，之后再重试这一步；也可以取消目标。`,
        `A person must decide: ${attempt} did not start, because what its Worker would read (the step’s input, the Worker’s system prompt, the platform’s appended instructions or a mounted Skill) holds text an evaluation suite keeps for testing. A retry is refused the same way, since it keeps this attempt’s Worker version and Skills. Revise the plan so the step’s input leaves it out, or so the step uses a Worker version without it (a workspace owner or builder publishes one); if it is in the platform’s appended instructions, a platform administrator can change them in Platform settings, then retry the step; or cancel the goal.`,
      );
}

/** UX P2 on #1486: a `needs_decision` pause while the evaluation seal pauses the requester's
 *  agents (get_goal's `requesterAgentsPaused`) — no step starts, and a resumed run stops again,
 *  until the workspace owner releases it. Names the step whose start it refused when one of the
 *  plan in force did; a step refused for content reserved for evaluation needs a revision too. */
function agentsPausedPauseText(
  steps: readonly StepRunWire[] | undefined,
  t: Translate,
  toRequester = false,
): string {
  const refused = sealRefusedStep(steps, t);
  const [whoZh, whoEn] = requesterNamed(toRequester);
  const where = refused
    ? t(`${refused.attempt}没有启动。`, `${refused.attempt} did not start. `)
    : '';
  const withheld =
    refused?.reason === 'evaluation_withheld'
      ? t(
          '另外，这一步的 Worker 要读的内容里有评测用例集留作测试的部分，解除暂停后直接重试也会被同样拦下，怎么处理见下面这一步的说明。',
          ' Besides, what this step’s Worker would read holds text an evaluation suite keeps for testing, so even after the release a plain retry is refused the same way: see the step’s note below for what to do.',
        )
      : '';
  return t(
    `需要人决定：${where}评测防泄漏暂停了代${whoZh}行动的智能体，暂停解除之前这个目标的步骤都不会启动，按「继续」也会再停下。工作区所有者在「评测」查看并解除暂停后才能继续；也可以修订计划或结束目标。${withheld}`,
    `A person must decide: ${where}The evaluation seal has paused the agents acting for ${whoEn}: until the pause is released no step of this goal starts, and resuming it only stops it again. It can go on once a workspace owner reviews and releases the pause under Evaluation; you can also revise the plan or end the goal.${withheld}`,
  );
}

/** UX P2 on #1486: the same pause, said of a run that has not stopped for it yet. */
function agentsPausedAhead(t: Translate, toRequester: boolean): string {
  const [whoZh, whoEn] = requesterNamed(toRequester);
  return t(
    `评测防泄漏暂停了代${whoZh}行动的智能体：暂停解除之前，这个目标的步骤都不会启动，目标会停下等人决定。工作区所有者在「评测」查看并解除暂停。`,
    `The evaluation seal has paused the agents acting for ${whoEn}: until the pause is released no step of this goal starts, and the goal stops for a person to decide. A workspace owner reviews and releases it under Evaluation.`,
  );
}

/** UX P3 on #1749: the person a goal acts for, as a note names them after a verb or 代 — 「你」 /
 *  "you" when the reader is that person. A sentence that starts with them, or whose verb agrees
 *  with them, is written out for each reader instead. */
function requesterNamed(toRequester: boolean): readonly [string, string] {
  return toRequester ? ['你', 'you'] : ['请求人', 'the requester'];
}

// ---------------------------------------------------------------------------------------------
// A step's output contract, and the inputs it takes from earlier steps (S11 GO5d-1)
// ---------------------------------------------------------------------------------------------

/** 「输入 host 来自步骤 scan 输出的 hosts[0]」 — one of a step's bindings, as a sentence. */
export function bindingSentence(
  binding: StepBinding,
  t: Translate,
  fills: BindingFills = 'input',
): string {
  return t(
    `${fills === 'params' ? '参数' : '输入'} ${binding.to} 来自步骤 ${binding.from} 输出的 ${binding.path}`,
    `${fills === 'params' ? 'Param' : 'Input'} ${binding.to} comes from ${binding.path} of step ${binding.from}’s output`,
  );
}

/** What a step's bindings fill: a Worker's input, or an action's params (GO19b). */
export type BindingFills = 'input' | 'params';

/** S11 GO14: the earlier steps whose files a step reads (`filesFrom`) — mounted read-only for
 *  its Worker at `/upstream/<step>`. */
export function filesFromSentence(keys: readonly string[], t: Translate): string {
  return t(
    `读取步骤 ${keys.join('、')} 留下的文件`,
    `Reads the files left by step${keys.length > 1 ? 's' : ''} ${keys.length > 1 ? `${keys.slice(0, -1).join(', ')} and ${keys.at(-1)}` : keys.join('')}`,
  );
}

const OUTPUT_TYPE: Readonly<Record<OutputSchemaType, readonly [string, string]>> = {
  string: ['文本', 'text'],
  integer: ['整数', 'integer'],
  number: ['数字', 'number'],
  boolean: ['是/否', 'yes/no'],
  object: ['对象', 'object'],
  array: ['列表', 'list'],
  null: ['空值', 'null'],
};

const typeWord = (name: string, t: Translate): string => {
  const pair = Object.hasOwn(OUTPUT_TYPE, name) ? OUTPUT_TYPE[name as OutputSchemaType] : undefined;
  return pair ? t(pair[0], pair[1]) : name;
};

/** What `@nexttime/shared` `validateOutput` / `outputContractProblems` say of one place, each
 *  message a fixed English template, put in Chinese. The English stays as sent — it is what the
 *  Worker read — and a message no template matches is shown as sent in either language. */
const OUTPUT_PROBLEM_ZH: readonly (readonly [
  RegExp,
  (match: RegExpExecArray, t: Translate) => string,
])[] = [
  [
    /^expected (.+), got (\w+)$/,
    (m, t) =>
      `应为${(m[1] ?? '')
        .split(' or ')
        .map((type) => typeWord(type, t))
        .join('或')}，实际是${typeWord(m[2] ?? '', t)}`,
  ],
  [/^must be one of (.+)$/s, (m) => `应为其中之一：${m[1]}`],
  [/^must be (.+)$/s, (m) => `应为 ${m[1]}`],
  [/^shorter than (\d+) characters$/, (m) => `少于 ${m[1]} 个字符`],
  [/^longer than (\d+) characters$/, (m) => `多于 ${m[1]} 个字符`],
  [/^less than (\S+)$/, (m) => `小于下限 ${m[1]}`],
  [/^greater than (\S+)$/, (m) => `大于上限 ${m[1]}`],
  [/^fewer than (\d+) items$/, (m) => `少于 ${m[1]} 项`],
  [/^more than (\d+) items$/, (m) => `多于 ${m[1]} 项`],
  [/^required, missing$/, () => '必填，但没有'],
  [
    /^not declared by the schema \(additionalProperties is false\)$/,
    () => '约定里没有这个字段，且约定不允许多出的字段',
  ],
  [/^too large to check: more than (\d+) values$/, (m) => `太大，无法检查：超过 ${m[1]} 个值`],
  [
    /^missing: this step declares an output schema/,
    () => '没有带 output：这一步声明了输出约定，结果要放在 output 里',
  ],
];

/** One output-contract problem's message for the reader — see {@link OUTPUT_PROBLEM_ZH}. */
export function outputProblemText(message: string, t: Translate): string {
  for (const [pattern, zh] of OUTPUT_PROBLEM_ZH) {
    const match = pattern.exec(message);
    if (match) return t(zh(match, t), message);
  }
  return message;
}

/** How many of an `enum`'s values a field's kind spells out before 「等 N 个」. */
const ENUM_SHOWN = 5;

function enumValue(value: OutputJsonValue): string {
  return clipMiddle(JSON.stringify(value) ?? 'null', 40);
}

/** What one node of an output schema asks for, in a few words: 「文本列表」, 「整数」,
 *  「取值之一："fast"、"safe"」. Its bounds and nested fields are in the schema itself. */
export function outputKindText(schema: OutputSchema, t: Translate): string {
  if (schema.const !== undefined) {
    return t(`固定为 ${enumValue(schema.const)}`, `always ${enumValue(schema.const)}`);
  }
  if (schema.enum !== undefined) {
    const shown = schema.enum.slice(0, ENUM_SHOWN).map(enumValue);
    const more = schema.enum.length - shown.length;
    return more > 0
      ? t(
          `取值之一：${shown.join('、')} 等 ${schema.enum.length} 个`,
          `one of ${shown.join(', ')} and ${more} more`,
        )
      : t(`取值之一：${shown.join('、')}`, `one of ${shown.join(', ')}`);
  }
  const types =
    schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length === 0) return t('任意值', 'any value');
  return types
    .map((type: OutputSchemaType) => {
      if (type === 'array' && schema.items !== undefined) {
        const inner = outputKindText(schema.items, t);
        return t(`列表（每项：${inner}）`, `list of ${inner}`);
      }
      const [zh, en] = OUTPUT_TYPE[type];
      return t(zh, en);
    })
    .join(t(' 或 ', ' or '));
}

export interface OutputField {
  readonly name: string;
  readonly kind: string;
  readonly required: boolean;
  readonly description: string | null;
}

/** The fields an output contract (or a Procedure's parameters) asks for — the root is always an
 *  object (`StepOutputSchemaSchema`) — the required ones first, each part by name: the schema's
 *  own order does not survive storage (jsonb orders an object's keys its own way). */
export function outputContractFields(schema: OutputSchema, t: Translate): readonly OutputField[] {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {})
    .map(([name, node]) => ({
      name,
      kind: outputKindText(node, t),
      required: required.has(name),
      description: node.description ?? null,
    }))
    .sort((a, b) =>
      a.required === b.required ? a.name.localeCompare(b.name) : a.required ? -1 : 1,
    );
}

const OUTCOME_BASIS: Readonly<Record<GoalOutcomeBasis, readonly [string, string]>> = {
  verified_by_check: ['依据平台验收检查', 'Based on the platform’s checks'],
  requester: ['依据请求人确认', 'On the requester’s word'],
  reviewer_assessed: ['依据独立评审', 'Based on an independent review'],
};

export function outcomeBasisLabel(basis: GoalOutcomeBasis, t: Translate): string {
  const [zh, en] = OUTCOME_BASIS[basis];
  return t(zh, en);
}

const REFUTATION_CAUSES: Readonly<
  Record<
    GoalRefutationCause,
    { readonly label: readonly [string, string]; readonly hint: readonly [string, string] }
  >
> = {
  wrong_at_completion: {
    label: ['结束时就不对', 'It was already wrong when it ended'],
    hint: [
      '目标结束的时候，结果就没有达到要求。',
      'The result did not meet the goal when the goal ended.',
    ],
  },
  surfaced_later: {
    label: ['当时是对的，后来出了问题', 'It was right then; a problem came up later'],
    hint: [
      '结束时结果没问题，之后又坏了或失效了。',
      'The result held when the goal ended, and broke or stopped holding afterwards.',
    ],
  },
  not_by_this_run: {
    label: ['结果是对的，但不是这个目标做成的', 'The result is right, but not this goal’s doing'],
    hint: [
      '比如中间有人手工处理好了，或者开始之前就已经是这样。',
      'Someone fixed it by hand meanwhile, for example, or it already held before the goal started.',
    ],
  },
};

/** RS3: why the requester marked an achieved goal as not achieved, and what each reason covers. */
export function refutationCauseText(
  cause: GoalRefutationCause,
  t: Translate,
): { readonly label: string; readonly hint: string } {
  const { label, hint } = REFUTATION_CAUSES[cause];
  return { label: t(label[0], label[1]), hint: t(hint[0], hint[1]) };
}

/**
 * S11 GO17b: how a precedent a plan was written from ended, short enough to follow its statement
 * in 「参考了先例」 — by its polarity (`goalPrecedentPolarity` in `@nexttime/shared`): achieved with
 * the platform's checks passing; achieved over checks the requester overrode, or not achieved; or
 * achieved on the requester's word or a review alone. RS3: a precedent its requester has said since
 * was not achieved (`refutedAt`) says that first — it reads `negative` whatever its checks said.
 */
export function citedPrecedentOutcomeText(
  precedent: Pick<CitedGoalPrecedentWire, 'outcome' | 'outcomeBasis' | 'polarity' | 'refutedAt'>,
  t: Translate,
): string {
  if (precedent.outcome === 'not_achieved') return t('未达成', 'not achieved');
  if (precedent.refutedAt) {
    return t('达成，事后被标为没达成', 'achieved, later marked as not achieved');
  }
  if (precedent.polarity === 'positive') {
    return t('达成，平台检查通过', 'achieved, the platform’s checks passed');
  }
  if (precedent.polarity === 'negative') {
    return t('达成，但覆盖了没通过的检查', 'achieved over checks that did not pass');
  }
  return precedent.outcomeBasis === 'reviewer_assessed'
    ? t('达成，依据独立评审', 'achieved on a review')
    : t('达成，只有请求人确认', 'achieved on the requester’s word');
}

// ---------------------------------------------------------------------------------------------
// A goal's milestone in the chat it was proposed from (S11 GO5e-2)
// ---------------------------------------------------------------------------------------------

/** The fields of a `system.goal_update` message a milestone line reads (`lib/system-status`). */
export interface GoalMilestone {
  readonly change: GoalRunChange | null;
  readonly status: GoalRunStatus;
  readonly pauseReason: GoalRunPauseReason | null;
  readonly heldByOwner: boolean;
  readonly outcome: GoalOutcome | null;
  readonly outcomeBasis: GoalOutcomeBasis | null;
  readonly cleanupPending: boolean;
  readonly revision: number | null;
}

/**
 * One goal milestone, in a sentence the chat's reader — the goal's requester, whose chat it is —
 * reads beside the status chip. Built from the message's fields, never its kernel text (English)
 * and never the goal's statement (free text, read masked with `get_goal`).
 */
export function goalMilestoneText(milestone: GoalMilestone, t: Translate): string {
  const reason = milestone.pauseReason ? goalPauseReasonLabel(milestone.pauseReason, t) : null;
  switch (milestone.change) {
    case 'propose':
      return t('目标已提出，等你确认后才开始', 'Goal proposed; it starts once you confirm it');
    case 'confirm':
      return t('目标已确认，开始执行', 'Goal confirmed; its steps are starting');
    case 'reject':
      return t('目标在开始前被拒绝', 'Goal rejected before it started');
    case 'pause':
      return reason
        ? t(`目标已暂停：${reason}`, `Goal paused: ${reason}`)
        : t('目标已暂停', 'Goal paused');
    case 'hold':
      return t(
        '目标被工作区所有者锁定：所有者解除之后才能继续',
        'A workspace owner holds the goal: it can resume only once an owner lifts the hold',
      );
    case 'release_hold':
      // Lifting the hold leaves the pause it took over: say why it is still paused, so nobody
      // resumes a goal that would stop again at once (#737 UX P3-1).
      return reason
        ? t(
            `锁定已解除；目标仍暂停：${reason}`,
            `The hold was lifted; the goal is still paused: ${reason}`,
          )
        : t('锁定已解除，你可以继续这个目标', 'The hold was lifted; you can resume the goal');
    case 'resume':
      return t('目标已继续', 'Goal resumed');
    case 'revise':
      return milestone.revision
        ? t(
            `目标计划已修订为第 ${milestone.revision} 版，继续之前仍是暂停`,
            `Goal plan revised to revision ${milestone.revision}; it stays paused until resumed`,
          )
        : t('目标计划已修订，继续之前仍是暂停', 'Goal plan revised; it stays paused until resumed');
    case 'verify':
      return t('所有步骤都已完成，平台正在验收', 'Every step is done; the platform is checking it');
    case 'ask_confirmation':
      // Legacy 1065: every check the platform makes passed (or there is none) — the run waits for
      // this reader's word alone, which the goal's page asks for.
      return t(
        '验收只等你确认：到目标页确认达成，或按未达成结束它',
        'The checks wait for your word alone: confirm it achieved on the goal’s page, or end it as not achieved',
      );
    case 'complete': {
      // Worded as the goal's page words it (`goalStateNote`): an end "not achieved" is never
      // "completed" (#737 UX P2-1); the line's outcome chip carries the colour.
      const basis = milestone.outcomeBasis ? outcomeBasisLabel(milestone.outcomeBasis, t) : null;
      if (milestone.outcome === 'achieved') {
        return basis
          ? t(`目标已达成 · ${basis}`, `Goal achieved · ${basis}`)
          : t('目标已达成', 'Goal achieved');
      }
      if (milestone.outcome === 'not_achieved') {
        return basis
          ? t(`目标按未达成结束 · ${basis}`, `Goal ended as not achieved · ${basis}`)
          : t('目标按未达成结束', 'Goal ended as not achieved');
      }
      return t('目标已结束', 'Goal ended');
    }
    case 'report':
      // C-006 TR3b: a scheduled task's read-only run ends when its steps are done, with nothing
      // checked — what they found is its report, in this chat.
      return t(
        '已汇报：所有步骤都已完成，没有验收，不判达成与否',
        'Reported: every step is done; nothing was checked, so it is neither achieved nor not achieved',
      );
    case 'cancel':
      return t(
        '目标正在取消：不再开始新步骤，正在停止运行中的步骤',
        'Goal being cancelled: no new step starts, running ones are being stopped',
      );
    case 'finish_cancel':
      return milestone.cleanupPending
        ? t(
            '目标已取消，还有遗留要清理',
            'Goal cancelled; some of what it started is left to clean up',
          )
        : t('目标已取消', 'Goal cancelled');
    case 'cleanup_finished':
      return t('已取消目标的遗留已清理完', 'What the cancelled goal left behind is cleaned up');
    case 'fail':
      return t('目标因平台错误停止', 'Goal stopped on a platform error');
    case null:
      return reason
        ? t(`目标状态有变化：${reason}`, `Goal status changed: ${reason}`)
        : t('目标状态有变化', 'Goal status changed');
  }
}

const CHECK_KIND: Readonly<Record<GoalAcceptanceCheckKind, readonly [string, string]>> = {
  observe_predicate: ['平台观察', 'Platform observation'],
  observe_absent: ['平台确认不存在', 'Platform confirms it is not there'],
  fact_predicate: ['事实判定', 'Fact check'],
  requester_confirm: ['请求人确认', 'Requester confirms'],
  review: ['独立评审', 'Independent review'],
  observe_compare: ['读数对照', 'Reading comparison'],
};

/** Legacy 454: the Procedure a goal's plan was made from — revision 1's, the only one that can be
 *  (a later revision is the requester's own edit); `null` for a plan written as it is. */
export function goalPlanSource(
  revisions: readonly {
    readonly revision: number;
    readonly fromProcedure: PlanSourceProcedureWire | null;
  }[],
): PlanSourceProcedureWire | null {
  return revisions.find((revision) => revision.revision === 1)?.fromProcedure ?? null;
}

/** Legacy 454: the start parameters a plan was made with, as `name = value` rows (a value that is
 *  not text as JSON); none when none were kept. Values come masked from the read. Legacy 474:
 *  each with its `description` from the Procedure's parameters schema, when `descriptions` has
 *  one (`useProcedureParameterDescriptions`). */
export function planSourceParameters(
  source: PlanSourceProcedureWire | null,
  descriptions: ReadonlyMap<string, string> = NO_NAMES,
): readonly { readonly name: string; readonly value: string; readonly description?: string }[] {
  return source?.parameters ? parameterRows(source.parameters, descriptions) : [];
}

/** {@link planSourceParameters} of `parameters` as they are given, nothing masked. */
export function parameterRows(
  parameters: Readonly<Record<string, unknown>>,
  descriptions: ReadonlyMap<string, string> = NO_NAMES,
): readonly { readonly name: string; readonly value: string; readonly description?: string }[] {
  return Object.entries(parameters).map(([name, value]) => {
    const description = descriptions.get(name);
    return {
      name,
      value: typeof value === 'string' ? value : JSON.stringify(value),
      ...(description !== undefined ? { description } : {}),
    };
  });
}

/** A start parameter as one line of text: 「说明（name） = value」 when it has a description. Each
 *  stands on its own line. A longer one than `max` loses its middle; what a reader cannot see is
 *  shown as `\u{XXXX}`. */
export function planSourceParameterText(
  row: { readonly name: string; readonly value: string; readonly description?: string },
  t: Translate,
  max = Number.POSITIVE_INFINITY,
): string {
  const text =
    row.description === undefined
      ? `${row.name} = ${row.value}`
      : t(
          `${row.description}（${row.name}） = ${row.value}`,
          `${row.description} (${row.name}) = ${row.value}`,
        );
  return visibleText(clipMiddle(text, max));
}

/** Legacy 454: where the requester's confirmation check of a plan made from a Procedure came
 *  from — the Procedure's `verify` steps without a check of their own — or `null` for any other
 *  check (or a plan not made from one). */
export function confirmCheckOrigin(
  source: PlanSourceProcedureWire | null,
  checkKey: string,
  t: Translate,
): string | null {
  const confirm = source?.confirmCheck;
  if (!confirm || confirm.key !== checkKey) return null;
  const steps = confirm.procedureSteps.join(t('、', ', '));
  return t(
    `来自流程第 ${steps} 步（没有自带检查的验证步骤）`,
    `From Procedure step${confirm.procedureSteps.length > 1 ? 's' : ''} ${steps} (verify steps without a check of their own)`,
  );
}

export function checkKindLabel(kind: GoalAcceptanceCheckKind, t: Translate): string {
  const [zh, en] = CHECK_KIND[kind];
  return t(zh, en);
}

const STEP_ACCEPTANCE: Readonly<Record<StepAcceptanceState, readonly [string, string]>> = {
  verifying: ['验收中', 'Verifying'],
  unavailable: ['无法验收', 'Could not check'],
  failed: ['验收未通过', 'Failed its checks'],
  passed: ['验收通过', 'Passed its checks'],
};

export function stepAcceptanceLabel(state: StepAcceptanceState, t: Translate): string {
  const [zh, en] = STEP_ACCEPTANCE[state];
  return t(zh, en);
}

/** What a step's hint (S11 GO5c) says would happen — the run pauses at the step for a person.
 *  S11 GO8a: a step of a paused run waiting to be tried again would not be tried again (UX on
 *  #853 — the pause note says the same, `heldWording`). */
const STEP_HINT_CONSEQUENCE = {
  first: [
    '这一步不会开始，目标会停在这里等人处理。',
    'the step would not start, and the goal would pause there for a person.',
  ],
  retried: [
    '这一步不会再试，目标会停在这里等人处理。',
    'the step would not be tried again, and the goal would pause there for a person.',
  ],
} as const satisfies Record<string, readonly [string, string]>;

/** Where a plan hint is read: on the card that confirms a proposal, or under a revision the
 *  requester made, which is in force already and has nothing to turn down. */
export type PlanHintContext = 'proposal' | 'revision';

/** What to do about a missing grant: the hints do not stop confirming or revising, so each says
 *  what comes next — get it granted first, or turn the plan down for another (a proposal), or
 *  revise it again without the step (a revision). */
const GRANT_NEXT_STEP: Readonly<Record<PlanHintContext, readonly [string, string]>> = {
  proposal: [
    '可以由工作区所有者在「成员」给请求人开通，或者驳回，让智能体换个做法。',
    'A workspace owner can grant it in Members, or turn the plan down so the agent tries another way.',
  ],
  revision: [
    '可以由工作区所有者在「成员」给请求人开通，或者再修订计划，换掉或移除这一步。',
    'A workspace owner can grant it in Members, or revise the plan again to change or remove the step.',
  ],
};

/** Legacy 513: what to do about an account the requester has not connected — only they can
 *  connect it (「录入我的凭证」 on the gate's row in Systems & access); then confirm, or turn the plan
 *  down (a proposal), or revise it again (a revision). */
const ACCOUNT_NEXT_STEP: Readonly<Record<PlanHintContext, readonly [string, string]>> = {
  proposal: [
    '请求人可以先在「系统与授权」里给这个门「录入我的凭证」再确认，或者驳回，让智能体换个做法。',
    'The requester can first use “Enter my credential” for the gate in Systems & access and then confirm, or turn the plan down so the agent tries another way.',
  ],
  revision: [
    '请求人可以在「系统与授权」里给这个门「录入我的凭证」，或者再修订计划，换掉或移除这一步。',
    'The requester can use “Enter my credential” for the gate in Systems & access, or revise the plan again to change or remove the step.',
  ],
};

/** A list in a sentence: each name in 「」 joined by 、 (zh), in quotes joined by commas (en). */
function namesIn(names: readonly string[]): readonly [string, string] {
  return [
    names.map((name) => `「${name}」`).join('、'),
    names.map((name) => `“${name}”`).join(', '),
  ];
}

/** Where a goal stands, for what can still be done about how its plan is verified: a proposal is
 *  turned down, a paused run revised, a running one paused first, an ended one left as it is. */
export type GoalHintStage = 'proposed' | 'running' | 'paused' | 'ended';

export function goalHintStage(status: GoalRunStatus): GoalHintStage {
  if (status === 'proposed' || status === 'paused') return status;
  return status === 'cancelling' || isTerminalGoalStatus(status) ? 'ended' : 'running';
}

/** Legacy 1182: the steps a review cannot see — one sentence for all of them — and what to do
 *  about it now; for an ended goal the fact alone (UX on #1956). */
function reviewInputUnseen(
  steps: readonly string[],
  stage: GoalHintStage,
): readonly [string, string] {
  const [zh, en] = namesIn(steps);
  const one = steps.length === 1;
  const those = one ? zh : '这几步';
  const them = one ? en : 'these steps';
  const next: Readonly<Record<GoalHintStage, readonly [string, string]>> = {
    proposed: [
      `要评这一点，可以驳回，让智能体把${those}也选进评审。`,
      ` To have that judged, turn the plan down and ask the agent to have ${them} reviewed too.`,
    ],
    running: [
      `要评这一点，先暂停目标，再在「修订计划…」的「评审哪些步骤的产出」里勾上${those}。`,
      ` To have that judged, pause the goal, then tick ${them} under “Whose output it reviews” in “Revise plan…”.`,
    ],
    paused: [
      `要评这一点，在「修订计划…」的「评审哪些步骤的产出」里勾上${those}。`,
      ` To have that judged, tick ${them} under “Whose output it reviews” in “Revise plan…”.`,
    ],
    ended: ['', ''],
  };
  return [
    `评审看不到步骤${zh}的产出，判断不了它评的步骤有没有漏掉或写错其中的内容。${next[stage][0]}`,
    `The review cannot see what ${one ? 'step' : 'steps'} ${en} produced, so it cannot tell whether the steps it scores left out or got wrong any of it.${next[stage][1]}`,
  ];
}

interface PlanHintArgs {
  readonly step: string;
  /** RS2: the acceptance checks an `acceptance_change_without_execution` hint is about. */
  readonly checks: readonly string[];
  /** RS2: whether a step of the plan can act (`planActs`). */
  readonly acts: boolean;
  /** Where the hint is read: a proposal can be turned down, a revision is in force already. */
  readonly context: PlanHintContext;
  /** What to do about a missing grant, where the hint is read. */
  readonly next: readonly [string, string];
  /** What to do about an account the requester has not connected, where the hint is read. */
  readonly accountNext: readonly [string, string];
  /** The gates a `step_gate_not_held` step needs, by name where known. */
  readonly gates: readonly string[];
  /** The execute permissions a `step_capability_not_held` step needs, by their console names. */
  readonly capabilities: readonly (readonly [string, string])[];
  /** S11 GO8a: the Skills a `step_skill_draft` / `step_skill_deprecated` step names, as shown;
   *  legacy 544, the Skill versions a `step_skill_version_unavailable` step would mount again. */
  readonly skills: readonly string[];
  /** S11 GO8a: the model a `step_model_not_offered` / `step_model_not_allowed` step sets. */
  readonly model: string;
  /** What would happen to the step: it would not start, or not be tried again. */
  readonly consequence: readonly [string, string];
  /** S11 GO8b: whether a `step_skill_draft` step has one trial a person may approve (`trial`). */
  readonly trial: boolean;
  /** S11 GO13: where a `step_input_mismatch` step's input does not match its Worker's input
   *  contract — the places below the input (`host`, `target.zone`), never the values — and how
   *  many there are. */
  readonly inputPlaces: readonly (readonly [string, string])[];
  readonly inputProblemCount: number;
  /** GO19a: how long an `approval_outlasts_budget` plan's checkpoints may still wait in all. */
  readonly wait: readonly [string, string];
  /** Legacy 1216: the values a `step_binding_unavailable` step cannot take, and why. */
  readonly unavailableBindings: readonly UnavailableBinding[];
  /** GO19b: the Operation the step calls itself; `null` on a hint about a Worker's step. */
  readonly operation: string | null;
  /** GO19b: how many could approve the step's action now. */
  readonly deciders: ActionRequestDecidersWire | null;
  /** GO19b: the checkpoints before the step, and the steps it takes values from that are not known
   *  yet. */
  readonly checkpoints: readonly string[];
  readonly sources: readonly string[];
  /** GO19b: those of `checkpoints` that can be made to wait for `sources`, and the sources whose
   *  values the kernel left unread. */
  readonly movable: readonly string[];
  readonly unread: readonly string[];
  /** GO19b: the steps that start whatever an `approval_not_waited_for` checkpoint is answered. */
  readonly unheld: readonly string[];
  /** GO19b: every step the line is about, `step` first (`sameActionsOnce`), and whether the reader
   *  is the person the goal runs for. */
  readonly steps: readonly string[];
  readonly own: boolean;
}

/** GO19b: 「步骤「x」要在门「g」上执行 restart」 — what an operation step does, as a hint about it
 *  begins. */
function stepActs({
  step,
  steps = [],
  gates,
  operation,
}: Pick<PlanHintArgs, 'step' | 'gates' | 'operation'> &
  Partial<Pick<PlanHintArgs, 'steps'>>): readonly [string, string] {
  const [zh, en] = namesIn(gates);
  if (steps.length > 1) {
    const [stepsZh, stepsEn] = namesIn(steps);
    return [
      `步骤${stepsZh}各要在门${zh}上执行一次 ${operation ?? ''}`,
      `Steps ${stepsEn} each run ${operation ?? ''} once on gate ${en}`,
    ];
  }
  return [
    `步骤「${step}」要在门${zh}上执行 ${operation ?? ''}`,
    `Step “${step}” runs ${operation ?? ''} on gate ${en}`,
  ];
}

/** GO19b: who could approve a step's action, as a list: 「所有者 1 人、请求人自己」. */
function approversOf({
  deciders,
  own,
}: Pick<PlanHintArgs, 'deciders' | 'own'>): readonly [string, string] {
  if (deciders === null) return ['', ''];
  const list = (t: Translate, requester: string, and: string) =>
    [decidersText(deciders, t), deciders.requesterMayDecide ? requester : null]
      .filter((part): part is string => part !== null)
      .join(and);
  return [
    list(inZh, own ? '你自己' : '请求人自己', '、'),
    list(inEn, own ? 'you' : 'the requester themselves', ', or '),
  ];
}

/** Legacy 1216: the reasons a value is held back by the credential review — it was found, and is
 *  not handed on; for the others there is no value. */
const CREDENTIAL_REASONS: ReadonlySet<UnavailableBinding['reason']> = new Set([
  'credential_redacted',
  'credential_suspected',
  'credential_field',
]);

/** Legacy 1216: whether the credential review holds back any value of a `step_binding_unavailable`
 *  hint. */
function holdsCredential(hint: Pick<PlanHint, 'unavailableBindings'>): boolean {
  return (hint.unavailableBindings ?? []).some(({ reason }) => CREDENTIAL_REASONS.has(reason));
}

/** Why one value cannot be taken, after 「步骤 x 输出的 y」 — never what the value is. */
const BINDING_UNAVAILABLE: Readonly<
  Record<UnavailableBinding['reason'], readonly [string, string]>
> = {
  source_skipped: ['那一步被跳过了，没有输出', 'that step was skipped and has no output'],
  no_output: ['那一步没有交回输出', 'that step handed back no output'],
  nothing_selected: ['输出里没有这一项', 'its output has nothing there'],
  value_too_long: ['取到的内容太长', 'what is there is too long to hand on'],
  credential_redacted: [
    '里面有疑似密钥的内容，交回时已经遮住',
    'it holds a suspected credential, masked when that step reported it',
  ],
  credential_suspected: ['取到的内容疑似密钥', 'what is there looks like a credential'],
  credential_field: [
    '取到的内容来自名字像密钥的字段',
    'what is there comes from a field named for a credential',
  ],
};

/** The values listed in a `step_binding_unavailable` hint, at most. */
const UNAVAILABLE_BINDINGS_SHOWN = 3;

/** S11 GO8a: how the plan changes when what a step's WorkerSpec names cannot be used — a proposal
 *  is turned down for another; a revision is revised again under 「修订计划…」, where — S11 GO15b —
 *  the step's adjustments to its Worker change (they stayed as they were there before, UX on #853),
 *  or the step goes. Legacy 544: a Worker version no longer published is swapped there too. */
const CHANGE_PLAN: Readonly<Record<PlanHintContext, readonly [string, string]>> = {
  proposal: ['驳回，让智能体换个做法', 'turn the plan down so the agent tries another way'],
  revision: [
    '在「修订计划…」里改这一步对 Worker 的调整把它换掉，或者移除这一步',
    'change the step’s adjustments to its Worker under “Revise plan…” to replace it, or remove the step there',
  ],
};
const CHANGE_WORKER: readonly [string, string] = [
  '在「修订计划…」里给这一步换一个已发布的 Worker 版本，或者移除这一步',
  'pick a published Worker version for the step under “Revise plan…”, or remove the step there',
];

/** RS2 (§5.3): what a plan that can act gives up when the platform makes none of its checks. */
const ACTS_UNCHECKED: readonly [string, string] = [
  '它会动手，平台不在开工前核对现状。',
  ' Its steps can act, and the platform does not check how things are before the work.',
];

/**
 * A plan hint as a sentence. `requester_confirm_only` is about the plan; the S11 GO5c codes are the
 * confirmation card's check of the requester's authority, worked out whenever the proposal is read:
 * what would stop a step, and what to do about it.
 */
const PLAN_HINT: Readonly<
  Record<PlanHint['code'], (args: PlanHintArgs) => readonly [string, string]>
> = {
  requester_confirm_only: ({ acts }) => [
    `这个计划没有平台能做的验收检查：目标是否达成只凭请求人确认。${acts ? ACTS_UNCHECKED[0] : ''}`,
    `No check the platform makes: the goal is achieved only on the requester’s word.${acts ? ACTS_UNCHECKED[1] : ''}`,
  ],
  // S11 GO18 (independent review N4): reviews alone decide.
  review_only: ({ acts }) => [
    `这个计划没有平台能做的验收检查，也不请请求人确认：评审打分过线，目标就算达成，只凭模型的打分。${acts ? ACTS_UNCHECKED[0] : ''}`,
    `No check the platform makes and no confirmation asked of the requester: the goal is achieved once its reviews pass, on a model’s scores alone.${acts ? ACTS_UNCHECKED[1] : ''}`,
  ],
  // S11 GO18 (UX acceptance of #1102): reviews and the requester's word — a review below its line
  // fails the goal, whatever the requester would say.
  review_and_confirm: ({ acts }) => [
    `这个计划没有平台能做的验收检查：评审打分过线、再由请求人确认，目标才算达成。${acts ? ACTS_UNCHECKED[0] : ''}`,
    `No check the platform makes: the goal is achieved only when its reviews pass and the requester then confirms it.${acts ? ACTS_UNCHECKED[1] : ''}`,
  ],
  // RS2: advice — such a goal pauses before its first step when what it only looks at holds already.
  acceptance_change_without_execution: ({ checks, context }) => {
    const [zh, en] = namesIn(checks);
    const one = checks.length === 1;
    // One that holds already is enough to stop the goal. A plan in force may have steps behind it,
    // so nothing is said there of the time before the work.
    const holds = one
      ? ['已经成立的话', 'if it holds already']
      : ['有一条已经成立的话', 'if any of them holds already'];
    const [whatZh, whatEn] =
      context === 'proposal'
        ? [
            `平台会在开工前先看一次，${holds[0]}，目标在第一步之前就停下。只是要确认现状的话，可以驳回，让智能体把${one ? '它' : '它们'}写成「要求保持」。`,
            `the platform looks before the work, and the goal stops before its first step ${holds[1]}. If the goal only confirms how things are, turn the plan down so the agent has ${one ? 'it' : 'them'} say “must stay so”.`,
          ]
        : [
            `平台会先看一次，${holds[0]}，目标会停下来，等请求人决定。`,
            `the platform looks first: ${holds[1]}, the goal stops for the requester to decide.`,
          ];
    return [
      `这个计划的步骤都不能动手，验收检查${zh}却期望目标带来变化：${whatZh}`,
      `No step of this plan can act, yet acceptance ${one ? 'check' : 'checks'} ${en} ${one ? 'expects' : 'expect'} the goal to change something: ${whatEn}`,
    ];
  },
  // Legacy 1182: the reviewer is given what its subjects produced, nothing they were given.
  review_input_unseen: ({ step, context }) =>
    reviewInputUnseen([step], context === 'proposal' ? 'proposed' : 'paused'),
  requester_cannot_start_workers: () => [
    '请求人现在不能启动 Worker（角色不允许，或已被停用）：这个计划的步骤都不会开始，目标会在第一步就停下等人处理。可以由工作区所有者在「成员」查看请求人的角色和状态。',
    'The requester cannot start Workers now (their role, or they are disabled): no step of this plan would start, and the goal would pause at its first step for a person. A workspace owner can check the requester’s role and status in Members.',
  ],
  step_gate_not_held: ({ step, gates, next, consequence, operation }) => {
    const [zh, en] = namesIn(gates);
    if (operation !== null) {
      // GO19b: an owner may act on every gate themselves; what the platform does for them goes by
      // their Grants, like what their agents do.
      const [actsZh, actsEn] = stepActs({ step, gates, operation });
      return [
        `${actsZh}，请求人现在没有这个门的权限：${consequence[0]}这种步骤由平台代请求人执行，按给请求人的授权来，工作区所有者也要有这个授权。${next[0]}`,
        `${actsEn}, which the requester has no grant for now — ${consequence[1]} The platform runs such a step for the requester by the grants they hold, and a workspace owner needs one too. ${next[1]}`,
      ];
    }
    return [
      `步骤「${step}」的 Worker 要操作门${zh}，请求人现在没有${gates.length === 1 ? '这个门' : '这些门'}的权限：${consequence[0]}${next[0]}`,
      `Step “${step}”: its Worker acts on ${gates.length === 1 ? 'gate' : 'gates'} ${en}, which the requester cannot act on now — ${consequence[1]} ${next[1]}`,
    ];
  },
  step_capability_not_held: ({ step, capabilities, next, consequence }) => {
    if (capabilities.length === 0) {
      return [
        `步骤「${step}」的 Worker 需要请求人现在没有的执行权限：${consequence[0]}${next[0]}`,
        `Step “${step}”: its Worker needs an execute permission the requester does not hold now — ${consequence[1]} ${next[1]}`,
      ];
    }
    const [zh] = namesIn(capabilities.map(([name]) => name));
    const [, en] = namesIn(capabilities.map(([, name]) => name));
    return [
      `步骤「${step}」的 Worker 需要执行权限${zh}，请求人现在没有：${consequence[0]}${next[0]}`,
      `Step “${step}”: its Worker needs the execute ${capabilities.length === 1 ? 'permission' : 'permissions'} ${en}, which the requester does not hold now — ${consequence[1]} ${next[1]}`,
    ];
  },
  step_definition_excluded: ({ step, consequence }) => [
    `请求人的智能体设置排除了步骤「${step}」的 Worker：${consequence[0]}请求人可以在「我的智能体」里调整设置。`,
    `The requester’s agent profile excludes the Worker of step “${step}” — ${consequence[1]} The requester can change it in My Agent.`,
  ],
  // Legacy 513: asked of the gate when a person reads the proposal — the step would start, and the
  // gate would refuse its calls for want of the requester's own credential.
  step_account_not_connected: ({ step, gates, accountNext }) => {
    const [zh, en] = namesIn(gates);
    return [
      `步骤「${step}」要用请求人自己的账户操作门${zh}，请求人还没有在${gates.length === 1 ? '这个门' : '这些门'}上连接账户：这一步开始后，门会因为没有可用凭证拒绝它的调用，批准也改变不了。${accountNext[0]}`,
      `Step “${step}” acts on ${gates.length === 1 ? 'gate' : 'gates'} ${en} with the requester’s own account, which they have not connected there: once the step starts, the gate refuses its calls for want of a credential, and no approval changes that. ${accountNext[1]}`,
    ];
  },
  // S11 GO8a: what the admission of a step's WorkerSpec says. A draft waits for a person: publishing
  // the Skill or changing the plan moves it — and, S11 GO8b, approving one trial of the step.
  step_skill_draft: ({ step, skills, context, consequence, trial }) => {
    const [zh, en] = namesIn(skills);
    const one = skills.length === 1;
    const [changeZh, changeEn] = CHANGE_PLAN[context];
    if (trial) {
      return [
        `步骤「${step}」的 Worker 要用 Skill${zh}，${one ? '它' : '它们'}还只是草稿，没有发布：没人批准的话，${consequence[0]}能发布${one ? '它' : '它们'}的人（提议者或工作区所有者）可以在「步骤」里这一步的提示下批准试用，只让这一步用草稿试一次；也可以先在「能力目录」发布，或者${changeZh}。`,
        `Step “${step}”: its Worker uses ${one ? 'Skill' : 'Skills'} ${en}, ${one ? 'which is only a draft' : 'which are only drafts'}, not published — unless someone approves, ${consequence[1]} Someone who may publish ${one ? 'it' : 'them'} (the proposer or a workspace owner) can approve a trial from the step’s note in Steps, for this step to try the ${one ? 'draft' : 'drafts'} once; or publish in Catalog first, or ${changeEn}.`,
      ];
    }
    return [
      `步骤「${step}」的 Worker 要用 Skill${zh}，${one ? '它' : '它们'}还只是草稿，没有发布：${consequence[0]}这一步没法只批准试用一次（一个引用对上了不止一份草稿，或者草稿和已发布的 Skill 同名）。有发布权的人可以先在「能力目录」发布${one ? '它' : '它们'}${context === 'proposal' ? '再确认' : ''}，或者${changeZh}。`,
      `Step “${step}”: its Worker uses ${one ? 'Skill' : 'Skills'} ${en}, ${one ? 'which is only a draft' : 'which are only drafts'}, not published — ${consequence[1]} No single trial of it can be approved (a reference matches more than one draft, or a draft is named like a published Skill). Someone who may publish ${one ? 'it' : 'them'} can do so in Catalog${context === 'proposal' ? ' before you confirm' : ''}, or ${changeEn}.`,
    ];
  },
  step_skill_deprecated: ({ step, skills, context, consequence }) => {
    const [zh, en] = namesIn(skills);
    const one = skills.length === 1;
    return [
      `步骤「${step}」的 Worker 要用的 Skill${zh}已经弃用，没有能用的版本：${consequence[0]}${context === 'proposal' ? '可以驳回，让智能体换一个已发布的 Skill。' : '可以在「修订计划…」里改这一步对 Worker 的调整，换一个已发布的 Skill，或者移除这一步。'}`,
      `Step “${step}”: its Worker uses ${one ? 'Skill' : 'Skills'} ${en}, deprecated with no version left to use — ${consequence[1]} ${context === 'proposal' ? 'Turn the plan down so the agent picks a published Skill.' : 'Under “Revise plan…”, change the step’s adjustments to its Worker to a published Skill, or remove the step.'}`,
    ];
  },
  // Legacy 544: the Worker version a step is pinned to is no longer published — a plan naming it
  // does not validate, so a proposal cannot be confirmed and a revision has to change or drop it.
  step_worker_unavailable: ({ step, context, consequence }) => {
    if (context === 'proposal') {
      return [
        `步骤「${step}」用的 Worker 版本已经不再发布（弃用了，或者不存在）：现在确认会被拒绝。可以驳回，让智能体换一个已发布的 Worker。`,
        `Step “${step}” uses a Worker version that is no longer published (deprecated, or not there) — confirming would be refused now. Turn the plan down so the agent picks a published Worker.`,
      ];
    }
    const [changeZh, changeEn] = CHANGE_WORKER;
    return [
      `步骤「${step}」用的 Worker 版本已经不再发布（弃用了，或者不存在）：${consequence[0]}可以${changeZh}。`,
      `Step “${step}” uses a Worker version that is no longer published (deprecated, or not there) — ${consequence[1]} You can ${changeEn}.`,
    ];
  },
  // Legacy 544: a step tried again mounts the Skill versions its last attempt did — one gone since
  // (deprecated, or a trial's draft changed, discarded or deprecated) holds it until the plan
  // changes the step, which then starts afresh with the Skills as they are now.
  step_skill_version_unavailable: ({ step, skills, consequence }) => {
    const [zh, en] = namesIn(skills);
    const one = skills.length === 1;
    return [
      `步骤「${step}」上一次尝试用的 Skill${zh}现在不能再用了（已弃用，或者试用的草稿改过、被丢弃或弃用）。重试要用同一个版本，所以${consequence[0]}在「修订计划…」里改动这一步（比如改它对 Worker 的调整），它会按现在的 Skill 重新开始；或者移除这一步。`,
      `Step “${step}”: ${one ? 'the Skill version' : 'the Skill versions'} ${en} its last attempt used can no longer be used (deprecated, or a trial’s draft changed, discarded or deprecated). A retry uses the same ${one ? 'version' : 'versions'}, so ${consequence[1]} Under “Revise plan…”, change the step (its adjustments to its Worker, say), which then starts afresh with the Skills as they are now; or remove the step there.`,
    ];
  },
  // A plan is validated against the catalog when proposed, confirmed or revised: the hint says the
  // catalog dropped the model since — confirming the proposal would be refused (UX on #853).
  step_model_not_offered: ({ step, model, context, consequence }) => {
    if (context === 'proposal') {
      return [
        `步骤「${step}」给 Worker 设定的模型「${model}」已经不在模型目录里：现在确认会被拒绝。平台管理员可以在「平台 → 模型与供应商」里重新提供它再确认，或者驳回，让智能体换个做法。`,
        `Step “${step}” sets its Worker’s model to “${model}”, which the model catalog no longer offers — confirming would be refused now. A platform administrator can offer it again under Platform → Models & providers before you confirm, or turn the plan down so the agent tries another way.`,
      ];
    }
    const [changeZh, changeEn] = CHANGE_PLAN[context];
    return [
      `步骤「${step}」给 Worker 设定的模型「${model}」已经不在模型目录里：${consequence[0]}平台管理员可以在「平台 → 模型与供应商」里重新提供它，或者${changeZh}。`,
      `Step “${step}” sets its Worker’s model to “${model}”, which the model catalog no longer offers — ${consequence[1]} A platform administrator can offer it again under Platform → Models & providers, or ${changeEn}.`,
    ];
  },
  step_model_not_allowed: ({ step, model, context, consequence }) => {
    const [changeZh, changeEn] = CHANGE_PLAN[context];
    return [
      `步骤「${step}」给 Worker 设定的模型「${model}」不在这个工作区允许的模型里：${consequence[0]}平台管理员可以在「平台 → 工作区」里允许它，或者${changeZh}。`,
      `Step “${step}” sets its Worker’s model to “${model}”, which this workspace does not allow — ${consequence[1]} A platform administrator can allow it under Platform → Workspaces, or ${changeEn}.`,
    ];
  },
  // S11 GO13: advice about a step and its Worker's contract — the step starts as the plan says.
  step_output_contract_unused: ({ step, context }) => [
    `步骤「${step}」的 Worker 声明了输出约定，这一步没有设置：它的输出不会被检查，后面的步骤也不能绑定它的输出。这只是提示，步骤照常开始。${context === 'proposal' ? '要用这个约定，可以驳回，让智能体给这一步设置同样的输出约定。' : '要用这个约定，在「修订计划…」里给这一步沿用 Worker 的输出约定。'}`,
    `Step “${step}”: its Worker declares an output contract the step does not set — its output is not checked and no later step can bind to it. This is only a note; the step starts as planned. ${context === 'proposal' ? 'To use the contract, turn the plan down so the agent sets the same output contract on the step.' : 'To use the contract, copy the Worker’s output contract onto the step under “Revise plan…”.'}`,
  ],
  step_input_mismatch: ({ step, context, inputPlaces, inputProblemCount }) => {
    const shown = inputPlaces.slice(0, 3);
    const more = inputProblemCount > shown.length;
    const zh = shown.map(([place]) => place).join('、');
    const en = shown.map(([, place]) => place).join(', ');
    return [
      `步骤「${step}」的输入和它的 Worker 声明的输入约定对不上（${inputProblemCount} 处：${zh}${more ? ' 等' : ''}）：Worker 可能做不了这一步要它做的事。这只是提示，步骤照常开始；${context === 'proposal' ? '可以驳回，让智能体按约定改输入或换一个 Worker。' : '可以在「修订计划…」里按约定改输入，或者换一个 Worker。'}`,
      `Step “${step}”: its input does not match its Worker’s input contract (${inputProblemCount} ${inputProblemCount === 1 ? 'place' : 'places'}: ${en}${more ? ', and more' : ''}) — the Worker may not do what the step asks. This is only a note; the step starts as planned. ${context === 'proposal' ? 'Turn the plan down so the agent fixes the input or picks another Worker.' : 'Under “Revise plan…”, fix the input to the contract or pick another Worker.'}`,
    ];
  },
  // GO19a: what a checkpoint would run into.
  step_approval_no_approver: ({ step, gates, context }) => {
    if (gates.length === 0) {
      return [
        `检查点「${step}」要由请求人决定，请求人现在是停用状态：目标会停在这里等人处理。`,
        `Checkpoint “${step}” is the requester’s to decide, and they are disabled now: the goal would pause there for a person.`,
      ];
    }
    const [zh, en] = namesIn(gates);
    const [changeZh, changeEn] =
      context === 'proposal'
        ? [
            '驳回，让智能体改由请求人决定',
            'turn the plan down so the agent asks the requester instead',
          ]
        : [
            '在「修订计划…」里改这个检查点，或者移除它',
            'change the checkpoint under “Revise plan…”, or remove it there',
          ];
    return [
      `检查点「${step}」要由能审批门${zh}动作的人决定，计划没写明「请求人也可以」时请求人自己不算，现在没有这样的人：目标会停在这里等人处理。工作区所有者可以给另一位成员这个权限，或者${changeZh}。`,
      `Checkpoint “${step}” is for whoever may approve actions on gate ${en} — not the requester, unless the plan says they may too — and there is nobody now: the goal would pause there for a person. A workspace owner can give another member that right, or ${changeEn}.`,
    ];
  },
  approval_outlasts_budget: ({ wait, context }) => [
    `计划里的检查点和要审批的动作一个接一个最多可能等 ${wait[0]}，${context === 'proposal' ? '比目标的用时上限长' : '超过目标还剩的用时'}。等人决定的时间也算用时，所以目标可能在大家决定之前就用完时间停下来。${context === 'proposal' ? '可以驳回，让智能体把用时上限放宽，或者缩短检查点的等待时间。' : '可以在「修订计划…」里放宽用时上限，或者缩短检查点的等待时间。'}`,
    `Its checkpoints and the actions that need approval may wait up to ${wait[1]} one after another, longer than ${context === 'proposal' ? 'the goal’s wall-clock limit' : 'the time the goal has left'}. Waiting for a decision counts as time, so the goal may run out of it before everyone has decided. ${context === 'proposal' ? 'Turn the plan down so the agent allows more time or shorter waits.' : 'Under “Revise plan…”, allow more time or shorter waits.'}`,
  ],
  // Legacy 1216: what an earlier step handed back cannot go into this step's input. That output does
  // not change and the editor keeps a step's bindings as they are, so the ways on are to replace the
  // step or to end the goal.
  step_binding_unavailable: ({ step, unavailableBindings, consequence }) => {
    const shown = unavailableBindings.slice(0, UNAVAILABLE_BINDINGS_SHOWN);
    const rest = unavailableBindings.length - shown.length;
    const zh = shown.map(
      ({ from, path, reason }) =>
        `步骤「${from}」输出的「${path}」（${BINDING_UNAVAILABLE[reason][0]}）`,
    );
    const en = shown.map(
      ({ from, path, reason }) =>
        `“${path}” of step “${from}”’s output (${BINDING_UNAVAILABLE[reason][1]})`,
    );
    const credential = holdsCredential({ unavailableBindings: [...unavailableBindings] });
    const sources = [
      ...new Set(
        unavailableBindings
          .filter(({ reason }) => CREDENTIAL_REASONS.has(reason))
          .map(({ from }) => from),
      ),
    ];
    const [sourcesZh, sourcesEn] = namesIn(sources);
    return [
      `步骤「${step}」的输入取不到${zh.join('、')}${rest > 0 ? `，另有 ${rest} 项` : ''}：${credential ? '平台不把疑似密钥的内容交给下一步，' : ''}${consequence[0]}只按「继续」还会停在同一处，直接改这一步的输入也没有用。可以结束这个目标，在对话里让智能体重新提一个${credential ? `，说明步骤${sourcesZh}交回的结果里不要带密钥` : ''}；也可以在「修订计划…」里移除这一步，换一个不取${unavailableBindings.length > 1 ? '这些内容' : '这项内容'}的新步骤。`,
      `Step “${step}” cannot take into its input ${en.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}${credential ? '; the platform hands no suspected credential on' : ''} — ${consequence[1]} Resuming alone pauses it there again, and so does changing the step’s own input. End this goal and ask the agent in a chat for a new one${credential ? `, with no credential in what step ${sourcesEn} hands back` : ''}; or remove the step under “Revise plan…” and add one that does not take ${unavailableBindings.length > 1 ? 'these values' : 'this value'}.`,
    ];
  },
  // GO19b: what an operation step would meet when the platform asks for its action. Like a Worker
  // version no longer published, a definition that is gone or changed refuses the confirmation.
  step_operation_changed: (args) => {
    const [zh, en] = stepActs(args);
    return args.context === 'proposal'
      ? [
          `${zh}，它的定义在提出计划之后换过：现在确认会被拒绝。可以驳回，让智能体按现在的定义重新提。`,
          `${en}, whose definition was replaced after the plan was proposed — confirming would be refused now. Turn the plan down so the agent proposes it again with the definition published now.`,
        ]
      : [
          `${zh}，它的定义在计划定下之后换过：${args.consequence[0]}可以在「修订计划…」里让这一步改用现在的定义，或者移除它。`,
          `${en}, whose definition was replaced after the plan was made — ${args.consequence[1]} Under “Revise plan…”, have the step use the definition published now, or remove it.`,
        ];
  },
  step_operation_unavailable: (args) => {
    const [zh, en] = stepActs(args);
    return args.context === 'proposal'
      ? [
          `${zh}，它现在用不了（没有发布、被平台停用，或者门不再接入这个工作区）：现在确认会被拒绝。可以在「系统与授权」里查看原因，等它能用了再确认；或者驳回，让智能体换个做法。`,
          `${en}, which cannot be used now (not published, disabled by the platform, or its gate is no longer connected to this workspace) — confirming would be refused now. See why under Systems & access and confirm once it can be used, or turn the plan down so the agent tries another way.`,
        ]
      : [
          `${zh}，它现在用不了（没有发布、被平台停用，或者门不再接入这个工作区）：${args.consequence[0]}可以在「系统与授权」里查看原因，等它能用了再按「继续」；或者在「修订计划…」里移除这一步。`,
          `${en}, which cannot be used now (not published, disabled by the platform, or its gate is no longer connected to this workspace) — ${args.consequence[1]} See why under Systems & access and resume once it can be used, or remove the step under “Revise plan…”.`,
        ];
  },
  step_action_needs_approval: (args) => {
    const [zh, en] = stepActs(args);
    const [whoZh, whoEn] = approversOf(args);
    const many = args.steps.length > 1;
    return [
      `${zh}：按现在的规则，${many ? '轮到每一步时都' : '执行到这一步'}会停下来等审批，能批的人：${whoZh}。`,
      `${en}: by the rules in force now, ${many ? 'each stops' : 'it stops there'} and waits for approval. Who may give it: ${whoEn}.`,
    ];
  },
  step_action_no_other_approver: (args) => {
    const [zh, en] = stepActs(args);
    return [
      `${zh}：按现在的规则，这个动作要有人批准，但现在没有人能批，${args.own ? '你' : '请求人'}自己也不能：执行到这一步会一直等到审批过期，目标停在这里。工作区所有者可以先给另一位运维开通这个门的授权${args.context === 'proposal' ? '，再确认' : ''}。`,
      `${en}: by the rules in force now, somebody has to approve it and nobody can, ${args.own ? 'you' : 'the requester'} included — it would wait until the approval expires, and the goal would pause there. ${args.context === 'proposal' ? 'Before you confirm, a' : 'A'} workspace owner can grant this gate to another operator.`,
    ];
  },
  step_action_unasked: (args) => {
    const [zh, en] = stepActs(args);
    const [fromZh, fromEn] = namesIn(args.sources);
    const one = args.sources.length === 1;
    const [unreadZh, unreadEn] = namesIn(args.unread);
    const many = args.steps.length > 1;
    return [
      `${zh}：按现在的规则，${many ? '轮到每一步时都' : '执行到这一步'}会直接执行，不再问人。${args.sources.length > 0 ? `它用的参数有的取自步骤${fromZh}的结果，现在还不知道是什么。` : ''}${args.unread.length > 0 ? `取自步骤${unreadZh}的参数，因为整个计划要取的值太多，这里没有读，不知道取不取得到。` : ''}`,
      `${en}: by the rules in force now, ${many ? 'each' : 'it'} runs as soon as the plan gets there, and nobody is asked again.${args.sources.length > 0 ? ` Some of its parameters come from what ${one ? 'step' : 'steps'} ${fromEn} will find, not known yet.` : ''}${args.unread.length > 0 ? ` The plan takes too many values to read the ones from ${args.unread.length === 1 ? 'step' : 'steps'} ${unreadEn} here, so they may be missing.` : ''}`,
    ];
  },
  approval_not_waited_for: ({ step, unheld, context }) => {
    const [zh, en] = namesIn(unheld);
    const one = unheld.length === 1;
    return [
      `步骤${zh}不等检查点「${step}」：不管检查点怎么回答，${one ? '它' : '它们'}都会照常开始。要让检查点把关，${context === 'proposal' ? '可以驳回，让智能体' : '在「修订计划…」里'}把该等的步骤排在它之后。`,
      `${one ? 'Step' : 'Steps'} ${en} ${one ? 'does' : 'do'} not wait for checkpoint “${step}” and ${one ? 'starts' : 'start'} whatever it is answered. To have it hold a step back, ${context === 'proposal' ? 'turn the plan down so the agent puts that step' : 'put that step, under “Revise plan…”,'} after the checkpoint.`,
    ];
  },
  approval_unseen_binding: ({ step, checkpoints, sources, movable, context }) => {
    const [askedZh, askedEn] = namesIn(checkpoints);
    const [fromZh, fromEn] = namesIn(sources);
    const one = checkpoints.length === 1;
    const oneSource = sources.length === 1;
    // A checkpoint those steps wait for cannot wait for them: another one has to, before the action.
    const [moveZh, moveEn] = namesIn(movable.slice(0, 1));
    const [fixZh, fixEn] =
      movable.length > 0
        ? [`把检查点${moveZh}排在步骤${fromZh}之后`, `checkpoint ${moveEn} after ${fromEn}`]
        : [
            `在步骤${fromZh}和步骤「${step}」之间再加一个检查点`,
            `another checkpoint between ${fromEn} and “${step}”`,
          ];
    return [
      `回答检查点${askedZh}的人看不到步骤「${step}」要用的全部参数：有的取自步骤${fromZh}的结果，检查点没有等${oneSource ? '它' : '它们'}，而这个动作执行时不再问人。${context === 'proposal' ? '可以驳回，让智能体' : '可以在「修订计划…」里'}${fixZh}。`,
      `Whoever answers ${one ? 'checkpoint' : 'checkpoints'} ${askedEn} does not see every parameter of step “${step}”: some come from ${oneSource ? 'step' : 'steps'} ${fromEn}, which the ${one ? 'checkpoint does' : 'checkpoints do'} not wait for, and nobody is asked again when the action runs. ${context === 'proposal' ? 'Turn the plan down so the agent puts' : 'Under “Revise plan…”, put'} ${fixEn}.`,
    ];
  },
};

/** S11 GO13: an input problem's place below the step's input, as the hint names it — a field by
 *  its path (`input.target.zone` as 「target.zone」), the input itself as a whole. */
function inputPlace(path: string): readonly [string, string] {
  if (path === 'input') return ['整个输入', 'the whole input'];
  const place = path.startsWith('input.') ? path.slice('input.'.length) : path;
  return [`「${place}」`, `“${place}”`];
}

/** S11 GO13 (UX on #880): each place once, with what is wrong there when the validator's words
 *  say it in a way the hint can repeat — a field the contract requires is missing, or a value of
 *  another type than the contract's. Never the value itself. */
function inputPlacesOf(
  problems: readonly { readonly path: string; readonly message: string }[],
): readonly (readonly [string, string])[] {
  const seen = new Set<string>();
  const places: (readonly [string, string])[] = [];
  for (const problem of problems) {
    if (seen.has(problem.path)) continue;
    seen.add(problem.path);
    const [zh, en] = inputPlace(problem.path);
    const reason = inputReason(problem.message);
    places.push(reason === null ? [zh, en] : [`${zh}${reason[0]}`, `${en} ${reason[1]}`]);
  }
  return places;
}

const INPUT_TYPE_NAME: Readonly<Record<string, readonly [string, string]>> = {
  string: ['文本', 'text'],
  integer: ['整数', 'an integer'],
  number: ['数字', 'a number'],
  boolean: ['是或否', 'true or false'],
  object: ['对象', 'an object'],
  array: ['列表', 'a list'],
  null: ['空值', 'null'],
};

/** What `validateOutput` (`@nexttime/shared` output-schema.ts) found at a place, in the hint's
 *  words — `null` for what it says another way (the place alone is shown then). */
function inputReason(message: string): readonly [string, string] | null {
  if (message === 'required, missing') return ['缺少（必填）', 'is missing (required)'];
  if (message.startsWith('not declared by the schema')) {
    return ['约定里没有这个字段', 'is not a field of the contract'];
  }
  const expected = /^expected (.+), got \w+$/.exec(message);
  if (expected === null) return null;
  const names = (expected[1] ?? '').split(' or ').map((type) => INPUT_TYPE_NAME[type]);
  if (names.length === 0 || names.some((name) => name === undefined)) return null;
  const known = names as (readonly [string, string])[];
  return [
    `应为${known.map(([zh]) => zh).join('或')}`,
    `should be ${known.map(([, en]) => en).join(' or ')}`,
  ];
}

const inZh: Translate = (zh) => zh;
const inEn: Translate = (_, en) => en;

/** `retried`: the hint is about a step of a paused run waiting to be tried again
 *  (`retriedStepKeys`) — it would not be tried again, rather than not start. */
export function planHintText(
  hint: PlanHint,
  t: Translate,
  gateNames: ReadonlyMap<string, string> = new Map(),
  context: PlanHintContext = 'proposal',
  retried = false,
  { steps = [], own = false }: Partial<Pick<PlanHintArgs, 'steps' | 'own'>> = {},
): string {
  const entry = PLAN_HINT[hint.code];
  if (!entry) return hint.message;
  const [zh, en] = entry({
    step: hint.stepKey ?? '',
    checks: hint.checkKeys ?? [],
    acts: hint.planActs === true,
    context,
    next: GRANT_NEXT_STEP[context],
    accountNext: ACCOUNT_NEXT_STEP[context],
    gates: (hint.gatekeeperIds ?? []).map((id) => gateNames.get(id) ?? shortId(id)),
    capabilities: (hint.capabilityNames ?? []).map(
      (name) => [actionLabel(name, inZh), actionLabel(name, inEn)] as const,
    ),
    skills: hintSkillsShown(hint),
    model: hint.model ?? '',
    consequence: STEP_HINT_CONSEQUENCE[retried ? 'retried' : 'first'],
    trial: hint.trial !== undefined,
    inputPlaces: inputPlacesOf(hint.inputProblems ?? []),
    inputProblemCount: hint.inputProblemCount ?? hint.inputProblems?.length ?? 0,
    wait: [durationText(hint.waitSeconds ?? 0, inZh), durationText(hint.waitSeconds ?? 0, inEn)],
    unavailableBindings: hint.unavailableBindings ?? [],
    operation: hint.operationName ?? null,
    deciders: hint.deciders ?? null,
    checkpoints: hint.approvalKeys ?? [],
    sources: hint.sourceKeys ?? [],
    movable: hint.movableKeys ?? [],
    unread: hint.unreadSourceKeys ?? [],
    unheld: hint.unheldKeys ?? [],
    steps,
    own,
  });
  return t(zh, en);
}

export interface PlanHintLine {
  readonly key: string;
  readonly code: PlanHint['code'];
  readonly text: string;
  readonly tone: 'warn' | 'info';
}

/** GO19b: what the steps that call the same action and come to the same have in common: said once,
 *  where the first of them stands, with the keys of all (UX on #2066). Any other hint by itself. */
export function sameActionsOnce(
  hints: readonly PlanHint[],
): readonly { readonly hint: PlanHint; readonly steps: readonly string[] }[] {
  const lines = new Map<string, { readonly hint: PlanHint; readonly steps: string[] }>();
  for (const hint of hints) {
    const { code, stepKey, operationName, gatekeeperIds, deciders, sourceKeys } = hint;
    const merges =
      (code === 'step_action_needs_approval' || code === 'step_action_unasked') &&
      hint.unreadSourceKeys === undefined;
    const key = merges
      ? JSON.stringify([code, operationName, gatekeeperIds, deciders, sourceKeys])
      : planHintKey(hint);
    const line = lines.get(key);
    if (line === undefined) {
      lines.set(key, { hint, steps: stepKey === undefined ? [] : [stepKey] });
    } else if (merges && stepKey !== undefined) line.steps.push(stepKey);
    else lines.set(`${key}#${lines.size}`, { hint, steps: [] });
  }
  return [...lines.values()];
}

/** The plan hints as lines to show, in their order: each its own (`planHintText`), but the steps a
 *  review cannot see are one line, where the first of them stands (UX on #1956), and so are those
 *  that call the same action and come to the same (`sameActionsOnce`). `own`: the reader is the
 *  person the goal runs for. */
export function planHintLines(
  hints: readonly PlanHint[],
  t: Translate,
  gateNames: ReadonlyMap<string, string>,
  stage: GoalHintStage,
  own = false,
): readonly PlanHintLine[] {
  const unseen = stepKeysOf(hints.filter((hint) => hint.code === 'review_input_unseen'));
  const context = stage === 'proposed' ? 'proposal' : 'revision';
  let said = false;
  return sameActionsOnce(hints).flatMap(({ hint, steps }): PlanHintLine[] => {
    if (hint.code !== 'review_input_unseen') {
      return [
        {
          key: planHintKey(hint),
          code: hint.code,
          text: planHintText(hint, t, gateNames, context, false, { steps, own }),
          tone: stepHintTone(hint),
        },
      ];
    }
    if (said) return [];
    said = true;
    const [zh, en] = reviewInputUnseen(unseen, stage);
    return [{ key: hint.code, code: hint.code, text: t(zh, en), tone: 'warn' }];
  });
}

/** GO19b: what becomes of an operation step's action as things are: each action of a plan a person
 *  decides on, or of a paused run, that has not started has one of these. */
const ACTION_HINTS: ReadonlySet<PlanHint['code']> = new Set([
  'step_operation_changed',
  'step_operation_unavailable',
  'step_action_needs_approval',
  'step_action_no_other_approver',
  'step_action_unasked',
]);

export function isActionHint(hint: PlanHint): boolean {
  return ACTION_HINTS.has(hint.code);
}

/** GO19b: 「3 个动作：1 个直接执行，2 个执行前还要审批」 — what the actions of a proposed plan come to
 *  by the rules in force now, from its hints, and whether any runs with nobody asked. `null`: no
 *  step of it acts itself. `starting`: of a revision, the steps accepting it would start
 *  (`checkedStepKeys`) — what the others did, or wait for, is not decided here. */
export function planActionsSentence(
  plan: GoalPlan,
  hints: readonly PlanHint[],
  t: Translate,
  starting?: readonly string[],
): { readonly text: string; readonly unasked: boolean } | null {
  const total = plan.steps.filter(
    (step) => step.kind === 'operation' && (starting === undefined || starting.includes(step.key)),
  ).length;
  if (total === 0) return null;
  const count = (...codes: readonly PlanHint['code'][]) =>
    hints.filter((hint) => codes.includes(hint.code)).length;
  const unasked = count('step_action_unasked');
  const asked = count('step_action_needs_approval', 'step_action_no_other_approver');
  const held = total - unasked - asked;
  const zh = [
    ...(unasked > 0 ? [`${unasked} 个直接执行，不再问人`] : []),
    ...(asked > 0 ? [`${asked} 个执行前还要审批`] : []),
    ...(held > 0 ? [`${held} 个按现在的情况不会开始`] : []),
  ];
  const en = [
    ...(unasked > 0 ? [`${unasked} ${unasked === 1 ? 'runs' : 'run'} without asking anyone`] : []),
    ...(asked > 0 ? [`${asked} ${asked === 1 ? 'waits' : 'wait'} for approval first`] : []),
    ...(held > 0 ? [`${held} would not start as things are`] : []),
  ];
  const [whatZh, whatEn] =
    starting === undefined
      ? ['计划里有', 'The plan has']
      : ['这一版还要执行', 'This version still takes'];
  return {
    text: t(
      `${whatZh} ${total} 个动作：${zh.join('；')}`,
      `${whatEn} ${total} ${total === 1 ? 'action' : 'actions'}: ${en.join('; ')}`,
    ),
    unasked: unasked > 0,
  };
}

/** GO19b: an action of a plan in one line, for a confirm: where it acts, what with, and what of that
 *  an earlier step gives — secret-named params masked, though the kernel has masked them already. */
export function planActionSentence(
  step: OperationPlanStep,
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
): string {
  const { gatekeeperId, name } = step.operation;
  const gate = gateNames.get(gatekeeperId) ?? shortId(gatekeeperId);
  const params = observeParamsText(step);
  const taken = (step.bindings ?? []).map((binding) => bindingSentence(binding, t, 'params'));
  const withZh = params === null ? '不带参数' : `参数 ${params}`;
  const withEn = params === null ? 'without params' : `with ${params}`;
  return t(
    `步骤 ${step.key} 会在门「${gate}」上执行 ${name}，${[withZh, ...taken].join('；')}`,
    `Step ${step.key} runs ${name} on gate “${gate}”, ${[withEn, ...taken].join('; ')}`,
  );
}

/** GO19b: an action a revision adds, as {@link planActionSentence}, and what it comes after: one that
 *  waits for no step is asked for as soon as the goal goes on, a checkpoint in the plan or not. */
export function addedActionSentence(
  step: OperationPlanStep,
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
): string {
  const after = step.dependsOn ?? [];
  const when =
    after.length > 0
      ? t(`排在 ${after.join('、')} 之后`, `after ${after.join(', ')}`)
      : t(
          '不等别的步骤，目标继续后就发起',
          'waiting for no other step: asked for as soon as the goal goes on',
        );
  return `${planActionSentence(step, gateNames, t)}${t('；', '; ')}${when}`;
}

/** S11 GO8a: why confirming a proposal was refused, when its read already said so — a model the
 *  catalog no longer offers (`step_model_not_offered`): offered again, it can be confirmed (UX on
 *  #853); legacy 544, a step's Worker version no longer published (`step_worker_unavailable`),
 *  which no one can bring back for this proposal; GO19b, the Operation a step runs, replaced by
 *  another definition or not usable. `null` otherwise: the plan's other problems are under technical
 *  details. */
export function confirmRefusedText(hints: readonly PlanHint[], t: Translate): string | null {
  const workerSteps = stepKeysOf(hints.filter((hint) => hint.code === 'step_worker_unavailable'));
  if (workerSteps.length > 0) {
    const [zh, en] = namesIn(workerSteps);
    const one = workerSteps.length === 1;
    return t(
      `步骤${zh}用的 Worker 版本已经不再发布，确认没有通过，这个提议不能再确认了。驳回它，或者在对话里让智能体重新提一个目标。`,
      `${one ? 'Step' : 'Steps'} ${en} ${one ? 'uses a Worker version' : 'use Worker versions'} no longer published, so confirming was refused and this proposal cannot be confirmed any more. Turn it down, or ask the agent in a chat for a new goal.`,
    );
  }
  // A step keeps the definition it was proposed with: one that was replaced stays refused.
  const replaced = stepKeysOf(hints.filter((hint) => hint.code === 'step_operation_changed'));
  if (replaced.length > 0) {
    const [zh, en] = namesIn(replaced);
    const one = replaced.length === 1;
    return t(
      `步骤${zh}要执行的动作换过定义，确认没有通过，这个提议不能再确认了。驳回它，或者在对话里让智能体重新提一个目标。`,
      `The definition of the action ${one ? 'step' : 'steps'} ${en} ${one ? 'runs' : 'run'} was replaced, so confirming was refused and this proposal cannot be confirmed any more. Turn it down, or ask the agent in a chat for a new goal.`,
    );
  }
  const unusable = stepKeysOf(hints.filter((hint) => hint.code === 'step_operation_unavailable'));
  if (unusable.length > 0) {
    const [zh, en] = namesIn(unusable);
    const one = unusable.length === 1;
    return t(
      `步骤${zh}要执行的动作现在用不了，确认没有通过。可以在「系统与授权」里查看原因，等它能用了再确认；或者驳回，让智能体换个做法。`,
      `The action ${one ? 'step' : 'steps'} ${en} ${one ? 'runs' : 'run'} cannot be used now, so confirming was refused. See why under Systems & access and confirm again once it can be used, or turn the plan down so the agent tries another way.`,
    );
  }
  const models = [
    ...new Set(
      hints.flatMap((hint) =>
        hint.code === 'step_model_not_offered' && hint.model !== undefined ? [hint.model] : [],
      ),
    ),
  ];
  if (models.length === 0) return null;
  const [zh, en] = namesIn(models);
  const one = models.length === 1;
  return t(
    `计划用到的模型${zh}现在不在模型目录里，确认没有通过。平台管理员在「平台 → 模型与供应商」里重新提供${one ? '它' : '它们'}之后，可以再确认；也可以驳回，让智能体换个做法。`,
    `The plan sets ${one ? 'model' : 'models'} ${en}, which the model catalog does not offer now, so confirming was refused. Once a platform administrator offers ${one ? 'it' : 'them'} again under Platform → Models & providers, confirm again; or turn the plan down so the agent tries another way.`,
  );
}

/** S11 GO8a: the keys of a run's steps waiting to be tried again — `ready` after an attempt, in the
 *  revision in force; a paused run's read hints them as a later attempt is admitted (`views.ts`). */
export function retriedStepKeys(goal: Partial<Pick<GoalDetailWire, 'steps'>>): ReadonlySet<string> {
  return new Set(
    (goal.steps ?? [])
      .filter(
        (step) =>
          step.status === 'ready' && step.attemptCount > 0 && step.supersededInRevision === null,
      )
      .map((step) => step.stepKey),
  );
}

/** S11 GO13: a hint about a step and its Worker's contract — advice; the step starts as planned. */
export function isStepContractHint(hint: PlanHint): boolean {
  return hint.code === 'step_output_contract_unused' || hint.code === 'step_input_mismatch';
}

/** Whether a plan hint is about how a step would start — the requester's authority over it (S11
 *  GO5c), what it names — or, GO19b, what would come of its action: the steps card shows those; `requester_confirm_only`, `review_only`, `review_and_confirm` (S11 GO18) and
 *  `review_input_unseen` (legacy 1182), about how the goal is verified, stay with acceptance; a
 *  contract hint (S11 GO13) is advice the steps card shows apart. */
export function isStepAuthorityHint(hint: PlanHint): boolean {
  return PLAN_HINT_ADMISSION[hint.code] !== 'plan' && !isStepContractHint(hint);
}

/** How much a step's hint asks for attention: advice, and an action somebody is asked about before
 *  it runs, are told quietly; what stops the step, and an action nobody is asked about again, stand
 *  out (GO19b, design §14). */
export function stepHintTone(hint: PlanHint): 'info' | 'warn' {
  return isStepContractHint(hint) || hint.code === 'step_action_needs_approval' ? 'info' : 'warn';
}

/** The chip a step row carries for its own authority hint. */
export function stepHintChipLabel(hint: PlanHint, t: Translate): string | null {
  switch (hint.code) {
    case 'step_gate_not_held':
    case 'step_capability_not_held':
      return t('请求人无权限', 'Requester lacks access');
    case 'step_definition_excluded':
      return t('智能体设置已排除', 'Excluded by agent settings');
    case 'step_account_not_connected':
      return t('请求人未连接账户', 'Requester’s account not connected');
    case 'step_skill_draft':
      return t('Skill 还是草稿', 'Draft Skill');
    case 'step_skill_deprecated':
      return t('Skill 已弃用', 'Skill deprecated');
    case 'step_model_not_offered':
      return t('模型不在目录里', 'Model not in catalog');
    case 'step_model_not_allowed':
      return t('模型不允许', 'Model not allowed');
    case 'step_worker_unavailable':
      return t('Worker 已不再发布', 'Worker no longer published');
    case 'step_skill_version_unavailable':
      return t('上次的 Skill 版本不可用', 'Last Skill version gone');
    case 'step_output_contract_unused':
      return t('未用输出约定', 'Output contract unused');
    case 'step_input_mismatch':
      return t('输入与约定不符', 'Input off contract');
    case 'step_approval_no_approver':
      return t('没有人能决定', 'Nobody can decide');
    case 'step_binding_unavailable':
      return holdsCredential(hint)
        ? t('输入里有疑似密钥', 'Suspected credential in input')
        : t('取不到输入', 'Input not available');
    case 'step_operation_changed':
      return t('动作的定义换过', 'Action definition replaced');
    case 'step_operation_unavailable':
      return t('动作用不了', 'Action not available');
    case 'step_action_needs_approval':
      return t('会等审批', 'Will wait for approval');
    case 'step_action_no_other_approver':
      return t('没有人能批', 'Nobody can approve');
    case 'step_action_unasked':
      return t('直接执行，不再问人', 'Runs without asking');
    case 'approval_not_waited_for':
      return t('有步骤不等它', 'Steps do not wait for it');
    case 'approval_unseen_binding':
      return t('检查点看不到参数', 'Parameters unseen at checkpoint');
    default:
      return null;
  }
}

/** S11 GO8a: a Skill as a WorkerSpec names it — a name as written, an id cut short (never bare). */
export function skillRefShown(ref: string): string {
  return isUuidLike(ref) ? shortId(ref) : ref;
}

/** Legacy 544: a pinned Skill version as the kernel names it, 「name v<version>」 — its name part
 *  shown as {@link skillRefShown} shows a reference (an id when the version's row is gone). */
export function skillVersionShown(ref: string): string {
  const match = /^(.*) v(\d+)$/.exec(ref);
  return match ? `${skillRefShown(match[1] ?? '')} v${match[2]}` : skillRefShown(ref);
}

/** A hint's Skills as shown: references as a WorkerSpec names them, or pinned versions. */
function hintSkillsShown(hint: PlanHint): readonly string[] {
  return (hint.skillRefs ?? []).map(
    hint.code === 'step_skill_version_unavailable' ? skillVersionShown : skillRefShown,
  );
}

/** S11 GO8a: what a step's WorkerSpec sets differently from its Worker, in the order a reader
 *  takes it in — the fields set, each named as the console names it. */
const WORKER_SPEC_FIELD: Readonly<Record<keyof WorkerSpec, readonly [string, string]>> = {
  instructions: ['职责说明', 'Responsibility'],
  skills: ['Skill', 'Skills'],
  gates: ['门', 'Gates'],
  capabilities: ['能力范围', 'Capabilities'],
  model: ['模型', 'Model'],
  observeScope: ['读取范围', 'Read scope'],
  tokenBudget: ['每次尝试的 Token 上限', 'Token cap per attempt'],
};
const WORKER_SPEC_FIELD_ORDER = Object.keys(WORKER_SPEC_FIELD) as readonly (keyof WorkerSpec)[];

export function workerSpecFields(spec: WorkerSpec): readonly (keyof WorkerSpec)[] {
  return WORKER_SPEC_FIELD_ORDER.filter((field) => spec[field] !== undefined);
}

export function workerSpecFieldLabel(field: keyof WorkerSpec, t: Translate): string {
  const [zh, en] = WORKER_SPEC_FIELD[field];
  return t(zh, en);
}

/** 「这一步对 Worker 的调整：职责说明、Skill」 — what a step's WorkerSpec sets, in a line. */
export function workerSpecSummary(spec: WorkerSpec, t: Translate): string {
  const fields = workerSpecFields(spec).map((field) => workerSpecFieldLabel(field, t));
  return t(
    `这一步对 Worker 的调整：${fields.join('、')}`,
    `Set differently for this step: ${fields.join(', ')}`,
  );
}

/** The fields a WorkerSpec replaces outright, as a sentence names them (en). */
const REPLACED_FIELD_EN: Readonly<Partial<Record<keyof WorkerSpec, string>>> = {
  skills: 'the Skills',
  gates: 'the gates',
  capabilities: 'the capabilities',
  model: 'the model',
};

/** S11 GO8a (UX on #853 P3-1): how what a step's WorkerSpec sets combines with its Worker — said
 *  only of the fields it sets. */
export function workerSpecCombination(spec: WorkerSpec, t: Translate): string {
  const fields = workerSpecFields(spec);
  const replaced = fields.filter((field) => REPLACED_FIELD_EN[field] !== undefined);
  const zh: string[] = [];
  const en: string[] = [];
  if (replaced.length > 0) {
    const listedZh = replaced.map((field) => WORKER_SPEC_FIELD[field][0]).join('、');
    // A Latin word before Chinese takes a space (「Skill 替换」), as the console writes it elsewhere.
    zh.push(`${listedZh}${/[A-Za-z]$/.test(listedZh) ? ' ' : ''}替换 Worker 原有的设定`);
    const names = replaced.map((field) => REPLACED_FIELD_EN[field] as string);
    const listed =
      names.length === 1
        ? (names[0] as string)
        : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    en.push(
      `${listed} ${replaced.length === 1 && replaced[0] === 'model' ? 'replaces' : 'replace'} the Worker’s own`,
    );
  }
  if (spec.instructions !== undefined) {
    zh.push('职责说明加在 Worker 原有的系统提示之后');
    en.push('the responsibility is added after the Worker’s system prompt');
  }
  if (spec.observeScope !== undefined) {
    zh.push('读取范围限定这一步的任务能读取哪些门');
    en.push('the observation scope is the gatekeepers this step’s task may read through');
  }
  if (spec.gates !== undefined || spec.capabilities !== undefined) {
    zh.push('这一步能做的不会超出 Worker 能有的上限和请求人现在的权限');
    en.push(
      'what the step may do never goes past what a Worker may hold and what the requester holds now',
    );
  }
  if (spec.tokenBudget !== undefined) {
    zh.push('Token 上限取代 Worker 自己的预算，不超出工作区设的上限和目标剩下的预算');
    en.push(
      'its token cap takes the place of the Worker’s own budget, never past the workspace’s cap or what is left of the goal’s budget',
    );
  }
  const sentence = en.join('; ');
  return t(`${zh.join('；')}。`, `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`);
}

/** A key for a plan hint in a list: a step's hints share their code. */
export function planHintKey(hint: PlanHint): string {
  return hint.stepKey === undefined ? hint.code : `${hint.code}:${hint.stepKey}`;
}

/** A removed step's fate in a revision (`removals`; a removed step not listed was terminated). */
export function stepRemovalText(removal: StepRemoval | undefined, t: Translate): string {
  if (removal === undefined || removal.mode === 'terminate') {
    return t('停止它的任务，撤回它未执行的动作', 'Its task stopped, its pending actions withdrawn');
  }
  const released = removal.release?.length ?? 0;
  return released > 0
    ? t(
        `让它跑完，结果只记录，不再推进后面的步骤；放行 ${released} 条已提交的动作`,
        `Let it finish: its result is recorded, and nothing after it moves on; ${released} submitted action(s) released`,
      )
    : t(
        '让它跑完，结果只记录，不再推进后面的步骤',
        'Let it finish: its result is recorded, and nothing after it moves on',
      );
}

// ---------------------------------------------------------------------------------------------
// Budget (I-G6)
// ---------------------------------------------------------------------------------------------

export interface BudgetRow {
  readonly key: 'tokens' | 'steps' | 'revisions' | 'wallClock';
  readonly label: string;
  readonly used: number;
  readonly max: number;
  readonly usedText: string;
  readonly maxText: string;
  /** A line under the bar, when the amount beside the limit is not all that was used: the token
   *  row of a goal that counted cache re-reads at a fraction names the full amount and the weight
   *  there (legacy 967 stage 2). */
  readonly note?: string;
}

export function durationText(seconds: number, t: Translate): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return t(`${s} 秒`, `${s}s`);
  const m = Math.floor(s / 60);
  if (m < 60) return t(`${m} 分钟`, `${m} min`);
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h < 48)
    return rest > 0 ? t(`${h} 小时 ${rest} 分`, `${h} h ${rest} min`) : t(`${h} 小时`, `${h} h`);
  return t(`${Math.floor(h / 24)} 天`, `${Math.floor(h / 24)} d`);
}

/** `durationText` with the hours past two days, for two lengths that are read against each other. */
function durationToTheHour(seconds: number, t: Translate): string {
  const h = Math.floor(seconds / 3600);
  if (h < 48 || h % 24 === 0) return durationText(seconds, t);
  return t(`${Math.floor(h / 24)} 天 ${h % 24} 小时`, `${Math.floor(h / 24)} d ${h % 24} h`);
}

/** GO19a-2: what the plan editor says when the draft's checkpoints may wait longer than what the
 *  goal has left (`wallClockShort`). Two lengths that read the same are not both given. */
export function waitPastLeftText(waitSeconds: number, leftSeconds: number, t: Translate): string {
  const wait = durationToTheHour(waitSeconds, t);
  if (leftSeconds <= 0) {
    return t(
      `检查点一个接一个最多可能等 ${wait}，而目标的用时已经用完。等人决定也算用时，不放宽上限，目标会在大家决定之前停下来。`,
      `The checkpoints may wait up to ${wait} one after another, and the goal has no time left. Waiting counts as time, so without a higher limit the goal stops before everyone has decided.`,
    );
  }
  const left = durationToTheHour(leftSeconds, t);
  const against =
    left === wait
      ? t('超过目标还剩的用时', 'longer than the time the goal has left')
      : t(`目标的用时只剩 ${left}`, `and the goal has ${left} left`);
  return t(
    `检查点一个接一个最多可能等 ${wait}，${against}。等人决定也算用时，目标可能在大家决定之前就用完时间停下来。`,
    `The checkpoints may wait up to ${wait} one after another, ${against}. Waiting counts as time, so the goal may run out of it before everyone has decided.`,
  );
}

/** The token row's amount: what the goal counted against its budget. S11 GO10: the goal planner's
 *  share is part of the full amount (it is not counted apart), named only when it spent any.
 *  Legacy 967 stage 2 (#1785 UX P3): when the goal counted less than it used, the amount beside
 *  the limit is the counted one alone, as on a Task, and the note under the bar names the full
 *  amount, the planner's share of it and the weight. The goal's wire carries no weight of its own:
 *  the console ships with the kernel, so the shared constant is the one the kernel counted at. */
function goalTokensAmount(
  usage: GoalRunWire['usage'],
  t: Translate,
): Pick<BudgetRow, 'usedText' | 'note'> {
  const full = usage.tokens.toLocaleString();
  const planner = usage.plannerTokens.toLocaleString();
  if (usage.tokensCounted === usage.tokens) {
    return {
      usedText:
        usage.plannerTokens > 0
          ? t(`${full}（其中规划器 ${planner}）`, `${full} (planner ${planner})`)
          : full,
    };
  }
  const used =
    usage.plannerTokens > 0
      ? t(`实际用量 ${full}（其中规划器 ${planner}）`, `${full} used in full (planner ${planner})`)
      : t(`实际用量 ${full}`, `${full} used in full`);
  const percent = CACHE_READ_PERMILLE / 10;
  return {
    usedText: usage.tokensCounted.toLocaleString(),
    note: t(
      `${used}；缓存重读按 ${percent}% 计入预算`,
      `${used}; cache re-reads count ${percent}% against the budget`,
    ),
  };
}

/** What the goal has spent of each budget dimension. Wall clock runs from confirmation to the end
 *  (or now); before confirmation it is 0. */
export function goalBudgetRows(
  goal: GoalRunWire,
  t: Translate,
  now: number = Date.now(),
): readonly BudgetRow[] {
  const { budget, usage } = goal;
  const start = goal.confirmedAt ? Date.parse(goal.confirmedAt) : null;
  const end = goal.endedAt ? Date.parse(goal.endedAt) : now;
  const wallSeconds = start === null ? 0 : Math.max(0, (end - start) / 1000);
  return [
    {
      key: 'tokens',
      label: 'Token',
      // Legacy 967 stage 2: the budget is judged on what the goal counted (a cache re-read at a
      // fraction), so that is the row's amount; the full amount is in the note when it differs.
      used: usage.tokensCounted,
      max: budget.maxTokens,
      ...goalTokensAmount(usage, t),
      maxText: budget.maxTokens.toLocaleString(),
    },
    {
      key: 'steps',
      label: t('步骤尝试', 'Step attempts'),
      used: usage.steps,
      max: budget.maxSteps,
      usedText: String(usage.steps),
      maxText: String(budget.maxSteps),
    },
    {
      key: 'revisions',
      label: t('计划修订', 'Plan revisions'),
      used: usage.revisions,
      max: budget.maxRevisions,
      usedText: String(usage.revisions),
      maxText: String(budget.maxRevisions),
    },
    {
      key: 'wallClock',
      label: t('用时', 'Wall clock'),
      used: wallSeconds,
      max: budget.maxWallClockSeconds,
      usedText: durationText(wallSeconds, t),
      maxText: durationText(budget.maxWallClockSeconds, t),
    },
  ];
}

/** S11 GO10 (coordinator on #870): the goal planner's rounds — rounds that started a planning
 *  Task, whatever they came to — against `maxRevisions`, a row of the budget card beside the plan
 *  revisions: two counts, one limit. Not a budget dimension of {@link goalBudgetRows} (reaching it
 *  stops the planner, it does not pause the goal `budget_exhausted`). `null` for a goal its
 *  requester did not let the planner near and that never ran one. */
export interface PlannerRoundsRow extends Omit<BudgetRow, 'key'> {
  readonly key: 'plannerRounds';
}

export function plannerRoundsRow(goal: GoalDetailWire, t: Translate): PlannerRoundsRow | null {
  if (goal.planner === null && goal.usage.plannerRounds === 0) return null;
  return {
    key: 'plannerRounds',
    label: t('规划器轮数', 'Planner rounds'),
    used: goal.usage.plannerRounds,
    max: goal.budget.maxRevisions,
    usedText: String(goal.usage.plannerRounds),
    maxText: String(goal.budget.maxRevisions),
  };
}

/** The budget dimensions used up (`used ≥ max`; a revision budget of 0 is not "used up" — it only
 *  means no revision is allowed). */
export function exhaustedBudget(rows: readonly BudgetRow[]): readonly BudgetRow[] {
  return rows.filter((row) => row.max > 0 && row.used >= row.max);
}

// ---------------------------------------------------------------------------------------------
// Predicates, observations, Fact checks — read as sentences (plan §4.6 "可读句子")
// ---------------------------------------------------------------------------------------------

const OPS: Readonly<Record<string, readonly [string, string]>> = {
  eq: ['等于', 'equals'],
  ne: ['不等于', 'does not equal'],
  gt: ['大于', 'is greater than'],
  gte: ['不小于', 'is at least'],
  lt: ['小于', 'is less than'],
  lte: ['不大于', 'is at most'],
  contains: ['包含', 'contains'],
};

/** A predicate's comparison as the sentences say it (`exists`: 有值). */
export function predicateOpLabel(op: string, t: Translate): string {
  if (op === 'exists') return t('有值', 'is present');
  const [zh, en] = OPS[op] ?? [op, op];
  return t(zh, en);
}

function jsonValue(value: PredicateJsonValue): string {
  return JSON.stringify(value);
}

/** A predicate as one sentence: `status 等于 "running"`, `以下全部成立：…；…`. */
export function predicateSentence(predicate: Predicate, t: Translate): string {
  if ('all' in predicate) {
    return t(
      `以下全部成立：${predicate.all.map((p) => predicateSentence(p, t)).join('；')}`,
      `all of: ${predicate.all.map((p) => predicateSentence(p, t)).join('; ')}`,
    );
  }
  if ('any' in predicate) {
    return t(
      `以下任一成立：${predicate.any.map((p) => predicateSentence(p, t)).join('；')}`,
      `any of: ${predicate.any.map((p) => predicateSentence(p, t)).join('; ')}`,
    );
  }
  if ('not' in predicate) {
    const inner = predicateSentence(predicate.not, t);
    return t(`并非（${inner}）`, `not (${inner})`);
  }
  if (predicate.op === 'exists') return t(`${predicate.path} 有值`, `${predicate.path} is present`);
  const op = OPS[predicate.op] ?? [predicate.op, predicate.op];
  return t(
    `${predicate.path} ${op[0]} ${jsonValue(predicate.value)}`,
    `${predicate.path} ${op[1]} ${jsonValue(predicate.value)}`,
  );
}

/** An observation check as a sentence; `gateName` is the gatekeeper's name when known. An absence
 *  check (S11 「门确认不存在」 B, no predicate) passes only when the gate answers that the thing
 *  looked up does not exist — which answers mean that is the Operation's (`AbsenceBasis`). */
export function observationSentence(
  check: ObservationCheck | ObservationAbsenceCheck,
  gateName: string | null,
  t: Translate,
): string {
  const gate = gateName ?? shortId(check.gatekeeperId);
  const params = observeParamsText(check);
  if (!('expect' in check)) {
    return params === null
      ? t(
          `在门「${gate}」上调用 ${check.operation}，门回答“要查的东西不存在”才算通过`,
          `Call ${check.operation} on gate “${gate}”; passes only when the gate answers that the thing looked up does not exist`,
        )
      : t(
          `在门「${gate}」上以参数 ${params} 调用 ${check.operation}，门回答“要查的东西不存在”才算通过`,
          `Call ${check.operation} with ${params} on gate “${gate}”; passes only when the gate answers that the thing looked up does not exist`,
        );
  }
  const expect = predicateSentence(check.expect, t);
  return params === null
    ? t(
        `在门「${gate}」上观察 ${check.operation}，期望 ${expect}`,
        `Observe ${check.operation} on gate “${gate}”, expecting ${expect}`,
      )
    : t(
        `在门「${gate}」上以参数 ${params} 观察 ${check.operation}，期望 ${expect}`,
        `Observe ${check.operation} with ${params} on gate “${gate}”, expecting ${expect}`,
      );
}

/** Two checks of one operation differ only in their params, so a sentence names them —
 *  secret-named fields masked, though the kernel has masked them already. */
export function observeParamsText(
  check: { readonly params?: Record<string, unknown> | undefined },
  max = OBSERVE_PARAMS_MAX,
): string | null {
  return check.params && Object.keys(check.params).length > 0
    ? visibleText(clipMiddle(JSON.stringify(redactSensitive(check.params)), max))
    : null;
}

/** A step's reconcile declaration check (S11 GO3d), read as what the platform looks at when the
 *  action's outcome is unknown. A predicate reads as any observation; an absence call (S11
 *  「门确认不存在」 reconcile) says what it asks — not the acceptance check's "passes only when":
 *  what "not there" counts for is the note under it (#799 UX P3-2). */
export function reconcileCheckSentence(
  check: ObservationCheck | ObservationAbsenceCheck,
  gateName: string | null,
  t: Translate,
): string {
  if ('expect' in check) return observationSentence(check, gateName, t);
  const gate = gateName ?? shortId(check.gatekeeperId);
  const params = observeParamsText(check);
  return params === null
    ? t(
        `在门「${gate}」上调用 ${check.operation}，看要查的东西还在不在`,
        `Call ${check.operation} on gate “${gate}” to see whether the thing looked up is still there`,
      )
    : t(
        `在门「${gate}」上以参数 ${params} 调用 ${check.operation}，看要查的东西还在不在`,
        `Call ${check.operation} with ${params} on gate “${gate}” to see whether the thing looked up is still there`,
      );
}

/** How long the params of an observation may read inline before they are clipped. */
const OBSERVE_PARAMS_MAX = 160;

const CHECK_ERROR: Readonly<Record<string, readonly [string, string]>> = {
  predicate_unsatisfied: ['结果不符合期望', 'The result did not meet the expectation'],
  predicate_undetermined: [
    '结果里没有要检查的值，判断不了',
    'The result lacked the value to check, so it could not be judged',
  ],
  attempts_exhausted: ['试满了次数仍没有结论', 'Ran out of attempts without an answer'],
  fact_not_observed: [
    '没看到能作证据的事实：要在这一轮开始之后观察到，而且不是这个目标自己造成的',
    'No fact that can serve as evidence was seen: it must be observed after this round began, and not be this goal’s own doing',
  ],
  requester_may_not_read_facts: [
    '请求人读不到图谱里的事实',
    'The requester cannot read facts in the graph',
  ],
  // S11 「门确认不存在」 B: an absence check's.
  target_still_present: [
    '它还在：门返回了它，而不是回答它不存在',
    'It is still there: the gate returned it rather than answering that it does not exist',
  ],
  absence_not_declared: [
    '这个动作现在的版本没有声明哪些回答表示不存在，检查做不了',
    'The action’s version in force declares no answer that means “not there”, so the check cannot be made',
  ],
  absence_not_reviewed: [
    '这个动作现在的版本发布时没有人确认门用的凭证看得到要查的东西，它的“不存在”证明不了什么，检查不做',
    'Nobody confirmed, when the action’s version in force was published, that the gate’s credentials can see what it looks up; its “not there” proves nothing, so the check is not made',
  ],
  // A gate call that got no answer, or a refusal (#786 UX P3: said, not shown as a code).
  gate_unreachable: ['连不上门', 'The gate could not be reached'],
  gate_connection_lost: [
    '和门的连接断了，没收到回答',
    'The connection to the gate dropped before it answered',
  ],
  operation_refused: ['门拒绝了这次调用', 'The gate refused the call'],
  // Legacy 507: a look before the work whose answer did not show the thing.
  presence_not_confirmed: [
    '门回答了，但回答里看不出它在（空结果，或者不符合动作声明的结果映射）',
    'The gate answered, but its answer does not show the thing there (an empty result, or not the shape the action’s result mapping declares)',
  ],
  // S11 「门确认不存在」 B-c.
  never_seen_present: [
    '平台用同样的调用没有一次看到过它在：现在它不在，证明不了是这个目标删掉的，检查不做',
    'No look of the platform’s with the same call ever saw it there: its absence now does not show this goal removed it, so the check is not made',
  ],
  // S11 GO18b: why a review has no verdict — a closed list of codes (`lib/goal-review.ts`).
  ...REVIEW_UNAVAILABLE_TEXT,
};

/** What went wrong at a check's last attempt (`lastError`, a short code the kernel keeps): the
 *  common ones in words, any other as its code. */
export function checkErrorLabel(code: string, t: Translate): string {
  const known = CHECK_ERROR[code];
  if (known) return t(known[0], known[1]);
  const shown = visibleText(code);
  return t(`上次没成功（代码 ${shown}）`, `The last attempt did not succeed (code ${shown})`);
}

/** Why a try did not succeed, for a sentence that already says it did not (#786 UX P3): the
 *  label of a known code — a gate answers a check with the codes it answers an action with — else
 *  just the code, not 「上次没成功」 again. */
export function checkErrorReason(code: string, t: Translate): string {
  const known = CHECK_ERROR[code];
  if (known) return t(known[0], known[1]);
  const answered = (
    ACTION_FAILURE_CODE as Readonly<Record<string, readonly [string, string] | undefined>>
  )[code];
  // Those stand as sentences of their own elsewhere.
  if (answered) {
    const [zh, en] = answered;
    return t(zh, `${en.charAt(0).toLowerCase()}${en.slice(1)}`);
  }
  const shown = visibleText(code);
  return t(`代码 ${shown}`, `code ${shown}`);
}

/** Legacy 470: an end given as an Object already in the graph reads as `objectNames`' 「名字 ·
 *  类型」 for it (`useObjectLabels`), as the editor shows it; only one not read (yet) falls back to
 *  its short id. */
function objectRefText(ref: FactObjectRef, t: Translate, objectNames: ObjectNames): string {
  if ('objectId' in ref) {
    const name = objectNames.get(ref.objectId);
    if (name !== undefined) return name;
    return t(`对象 ${shortId(ref.objectId)}`, `object ${shortId(ref.objectId)}`);
  }
  const identity = Object.entries(ref.identity)
    .map(([key, value]) => `${key}=${jsonValue(value as PredicateJsonValue)}`)
    .join(', ');
  return `${ref.objectType}（${identity}）`;
}

/** The Objects a Fact check names by id, for `useObjectLabels`. */
export function factCheckObjectIds(fact: FactCheck | null | undefined): string[] {
  if (!fact) return [];
  return [fact.source, fact.target].flatMap((ref) => ('objectId' in ref ? [ref.objectId] : []));
}

/** The Objects a goal's checks name by id — the plan's, every acceptance round's and every
 *  step's — for `useObjectLabels`. */
export function goalCheckObjectIds(detail: GoalDetailWire): string[] {
  const ids = new Set<string>();
  const add = (fact: FactCheck | null | undefined) => {
    for (const id of factCheckObjectIds(fact)) ids.add(id);
  };
  for (const check of detail.planRevision.plan.acceptance ?? []) {
    if (check.kind === 'fact_predicate') add(check.fact);
  }
  for (const round of detail.acceptance.rounds) for (const check of round.checks) add(check.fact);
  for (const step of detail.planRevision.plan.steps) {
    for (const check of stepAcceptance(step)) if (check.kind === 'fact_predicate') add(check.fact);
  }
  return [...ids];
}

/** A Fact check as a sentence. */
export function factCheckSentence(
  fact: FactCheck,
  t: Translate,
  objectNames: ObjectNames = NO_NAMES,
): string {
  const source = objectRefText(fact.source, t, objectNames);
  const target = objectRefText(fact.target, t, objectNames);
  if (fact.expect === undefined) {
    return t(
      `图谱里出现从 ${source} 到 ${target} 的「${fact.linkType}」事实`,
      `A “${fact.linkType}” fact from ${source} to ${target} appears in the graph`,
    );
  }
  const expect = predicateSentence(fact.expect, t);
  return t(
    `图谱里出现从 ${source} 到 ${target} 的「${fact.linkType}」事实，且 ${expect}`,
    `A “${fact.linkType}” fact from ${source} to ${target} appears in the graph, with ${expect}`,
  );
}

/** OC-0: a reading-compare check as a sentence — the value the platform takes from its own look, and
 *  the one the step reports. */
function compareSentence(
  { reading, observe, relation }: ObserveCompareCheck,
  gateName: string | null,
  t: Translate,
): string {
  const gate = gateName ?? shortId(observe.gatekeeperId);
  const params = observeParamsText(observe);
  const seen = visibleText(observe.path);
  const reported = visibleText(reading.path);
  const same = relation === 'same_set';
  return t(
    `在门「${gate}」上${params === null ? '' : `以参数 ${params} `}观察 ${observe.operation}，取 ${seen}，要和这一步报告的 ${reported} ${same ? '是同一组' : '相等'}`,
    `Observe ${observe.operation}${params === null ? '' : ` with ${params}`} on gate “${gate}”: its ${seen} must ${same ? 'be the same set as' : 'equal'} the ${reported} the step reports`,
  );
}

/** A check of the plan as a sentence; `gateNames` names the gatekeepers known so far. */
export function planCheckSentence(
  check: AcceptanceCheck | WorkerStepAcceptanceCheck,
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
  objectNames: ObjectNames = NO_NAMES,
): string {
  switch (check.kind) {
    case 'observe_predicate':
    case 'observe_absent':
      return observationSentence(check.check, gateNames.get(check.check.gatekeeperId) ?? null, t);
    case 'fact_predicate':
      return factCheckSentence(check.fact, t, objectNames);
    case 'observe_compare':
      return compareSentence(check, gateNames.get(check.observe.gatekeeperId) ?? null, t);
    case 'requester_confirm':
      return check.prompt;
    // S11 GO18: what the review scores and its line; its criteria are on the goal's detail. The
    // row's kind label already says 「独立评审」 (UX acceptance of #1102).
    case 'review':
      return reviewSentence(check, t);
  }
}

/** A review check in one line: whose output it scores, on how many criteria, and its line. */
function reviewSentence(
  review: {
    readonly subjects: readonly string[];
    readonly criteria: readonly unknown[];
    readonly passAt: number;
  },
  t: Translate,
  stepOrder?: readonly string[],
): string {
  const subjects = stepOrder ? inPlanOrder(review.subjects, stepOrder) : review.subjects;
  return t(
    `给 ${subjects.join('、')} 的产出打分：${review.criteria.length} 条标准，得分达到 ${review.passAt}% 才算通过`,
    `Scores what ${subjects.join(', ')} produced: ${review.criteria.length} criteria, passing at ${review.passAt}% of the points`,
  );
}

/** S11 GO18b: whose output a review scores, alone — where its criteria and line are shown beside it
 *  (`ReviewDeclaration`), so they are not said twice (UX acceptance of #1111). In the plan's step
 *  order. */
export function reviewSubjectsSentence(
  subjects: readonly string[],
  stepOrder: readonly string[],
  t: Translate,
): string {
  const ordered = inPlanOrder(subjects, stepOrder);
  return t(`给 ${ordered.join('、')} 的产出打分`, `Scores what ${ordered.join(', ')} produced`);
}

/** An absence check of the plan in force (S11 「门确认不存在」 B) — the goal's (`stepKey` null) or
 *  a step's. */
export interface AbsenceCheckRef {
  readonly key: string;
  readonly stepKey: string | null;
  readonly check: ObservationAbsenceCheck;
}

/** The plan's absence checks, the goal's first and then each step's in plan order. */
export function planAbsenceChecks(plan: GoalPlan): AbsenceCheckRef[] {
  const found: AbsenceCheckRef[] = [];
  for (const check of plan.acceptance ?? []) {
    if (check.kind === 'observe_absent') {
      found.push({ key: check.key, stepKey: null, check: check.check });
    }
  }
  for (const step of plan.steps) {
    for (const check of stepAcceptance(step)) {
      if (check.kind === 'observe_absent') {
        found.push({ key: check.key, stepKey: step.key, check: check.check });
      }
    }
  }
  return found;
}

/** S11 「门确认不存在」 B-c: the platform's latest look, before the work it judges, for the absence
 *  check `checkKey` of the goal (`stepKey` null) or of step `stepKey` — get_goal lists only looks
 *  with the call the plan in force makes. */
export function absenceBaselineOf(
  detail: Pick<GoalDetailWire, 'acceptance'>,
  stepKey: string | null,
  checkKey: string,
): GoalAbsenceBaselineWire | undefined {
  return detail.acceptance.absenceBaselines.find(
    (baseline) => baseline.stepKey === stepKey && baseline.checkKey === checkKey,
  );
}

/** S11 「门确认不存在」 reconcile: the absence check whose look a step's reconcile declaration goes
 *  by when its check is an absence call — the step's own `observe_absent` check with the same call,
 *  else the goal's (the kernel refuses a plan with neither) — or `null` for a declaration with a
 *  predicate, or none found. */
export function reconcileAbsenceCheckOf(
  goalAcceptance: readonly AcceptanceCheck[],
  stepAcceptance: readonly {
    readonly kind: string;
    readonly key: string;
    readonly check?: unknown;
  }[],
  check: ObservationCheck | ObservationAbsenceCheck,
): { readonly key: string; readonly ofGoal: boolean } | null {
  if ('expect' in check) return null;
  const same = (candidate: { readonly kind: string; readonly check?: unknown }) =>
    candidate.kind === 'observe_absent' && canonicalJson(candidate.check) === canonicalJson(check);
  const own = stepAcceptance.find(same);
  if (own) return { key: own.key, ofGoal: false };
  const goal = goalAcceptance.find(same);
  return goal ? { key: goal.key, ofGoal: true } : null;
}

/** `value` as JSON with object keys sorted — two calls compare equal whatever order their params
 *  were written in, as the kernel compares them. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** S11 「门确认不存在」 B-c (#786 review #501): when the run's first attempt started — of any step,
 *  superseded ones too — or `null` while none has. A look made after it came once the work had
 *  begun (a revision changed the check), so a thing it did not see may be an earlier step's doing. */
export function goalFirstAttemptAt(detail: Pick<GoalDetailWire, 'steps'>): string | null {
  let first: string | null = null;
  for (const step of detail.steps) {
    for (const attempt of step.attempts) {
      if (first === null || Date.parse(attempt.createdAt) < Date.parse(first)) {
        first = attempt.createdAt;
      }
    }
  }
  return first;
}

/** The key the Operation an absence check calls is read under (`useAbsenceOperations`). */
export function absenceOperationKey(
  check: Pick<ObservationAbsenceCheck, 'gatekeeperId' | 'operation'>,
): string {
  return `${check.gatekeeperId}::${check.operation}`;
}

/** A check of an acceptance round as a sentence. */
export function roundCheckSentence(
  check: GoalAcceptanceCheckWire,
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
  objectNames: ObjectNames = NO_NAMES,
  /** S11 GO18b: the plan's step keys, to list a review's steps in their order. */
  stepOrder?: readonly string[],
): string {
  if (check.check) {
    return observationSentence(check.check, gateNames.get(check.check.gatekeeperId) ?? null, t);
  }
  if (check.fact) return factCheckSentence(check.fact, t, objectNames);
  // S11 GO18b: a review check as its round made it.
  if (check.review) return reviewSentence(check.review, t, stepOrder);
  return check.prompt ?? '';
}

// ---------------------------------------------------------------------------------------------
// Steps and revisions
// ---------------------------------------------------------------------------------------------

export interface StepView {
  readonly key: string;
  /** The step as the plan in force defines it — `null` for a StepRun no longer in that plan. */
  readonly planStep: PlanStep | null;
  /** The step's live StepRun — `null` until the goal is confirmed. */
  readonly run: StepRunWire | null;
}

/** The plan in force's steps in plan order, each with its live StepRun, and the StepRuns a
 *  revision replaced (oldest first). */
export function goalSteps(detail: GoalDetailWire): {
  readonly current: readonly StepView[];
  readonly superseded: readonly StepRunWire[];
} {
  const live = new Map<string, StepRunWire>();
  const superseded: StepRunWire[] = [];
  for (const run of detail.steps) {
    if (run.supersededInRevision === null) live.set(run.stepKey, run);
    else superseded.push(run);
  }
  const current: StepView[] = detail.planRevision.plan.steps.map((step) => ({
    key: step.key,
    planStep: step,
    run: live.get(step.key) ?? null,
  }));
  // A live StepRun whose key the plan in force does not name (should not happen): still shown.
  const named = new Set(detail.planRevision.plan.steps.map((step) => step.key));
  for (const run of live.values()) {
    if (!named.has(run.stepKey)) current.push({ key: run.stepKey, planStep: null, run });
  }
  return { current, superseded };
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

export interface PlanDiff {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  readonly acceptanceChanged: boolean;
  /** A3: the plan names another deliverable, or one where it named none, or none any more. */
  readonly deliverableChanged: boolean;
}

/** What a revision changed against the one it was based on: steps added, removed or redefined
 *  (by key), and whether the goal's acceptance checks or its deliverable changed. */
export function planDiff(before: GoalPlan, after: GoalPlan): PlanDiff {
  const beforeSteps = new Map(before.steps.map((step) => [step.key, stableJson(step)]));
  const afterSteps = new Map(after.steps.map((step) => [step.key, stableJson(step)]));
  const added = [...afterSteps.keys()].filter((key) => !beforeSteps.has(key));
  const removed = [...beforeSteps.keys()].filter((key) => !afterSteps.has(key));
  const changed = [...afterSteps.entries()]
    .filter(([key, json]) => beforeSteps.has(key) && beforeSteps.get(key) !== json)
    .map(([key]) => key);
  return {
    added,
    removed,
    changed,
    acceptanceChanged: stableJson(before.acceptance ?? []) !== stableJson(after.acceptance ?? []),
    deliverableChanged:
      stableJson(before.deliverable ?? null) !== stableJson(after.deliverable ?? null),
  };
}

/** UX P2-1 on #866: how a revision changed the goal's acceptance checks, check by check (by key):
 *  the ones it added, the ones it dropped, and the ones it kept the key of but changed. */
export interface AcceptanceDiff {
  readonly added: readonly AcceptanceCheck[];
  readonly removed: readonly AcceptanceCheck[];
  readonly changed: readonly {
    readonly before: AcceptanceCheck;
    readonly after: AcceptanceCheck;
  }[];
}

export function acceptanceDiff(before: GoalPlan, after: GoalPlan): AcceptanceDiff {
  const old = new Map((before.acceptance ?? []).map((check) => [check.key, check]));
  const next = new Map((after.acceptance ?? []).map((check) => [check.key, check]));
  const changed: { before: AcceptanceCheck; after: AcceptanceCheck }[] = [];
  for (const [key, check] of next) {
    const was = old.get(key);
    if (was && stableJson(was) !== stableJson(check)) changed.push({ before: was, after: check });
  }
  return {
    added: [...next.values()].filter((check) => !old.has(check.key)),
    removed: [...old.values()].filter((check) => !next.has(check.key)),
    changed,
  };
}

// ---------------------------------------------------------------------------------------------
// The goal's state, in a sentence or two
// ---------------------------------------------------------------------------------------------

export interface GoalStateNote {
  readonly tone: 'info' | 'warn' | 'danger';
  readonly text: string;
  /** C-006 TR3b: a last sentence pointing to a conversation — a scheduled task's own, where a
   *  reported run's results are (`chatId`, `null` if it has none). The page makes it a link for
   *  whoever may open that conversation: the requester, who made the task (UX on #1721). */
  readonly chat?: { readonly chatId: string | null; readonly text: string };
  /** What can be done about it, a line each under the text. */
  readonly ways?: readonly string[];
}

/** S11 GO10b: the goal's verification round a planning round was for, when it was for one (the
 *  goal's acceptance did not pass); `null` for a step's round or none. */
function acceptanceRoundOf(round: PlanningRoundWire | undefined): number | null {
  return round?.point === 'goal_acceptance' ? round.acceptanceRound : null;
}

/**
 * What the goal is doing or waiting on, for the top of its page. `unresolved` is
 * `list_goal_unresolved_actions` when it was read (`undefined` while loading or refused): with it,
 * a goal paused for a check whose findings are all recorded says it can go on. With the run's
 * `acceptance` (get_goal), a goal paused because the platform's look before its work did not see
 * what an absence check removes says so (S11 「门确认不存在」 B-c), and one paused because the goal's
 * own checks were not as the plan says before the work says which, and what can be done (RS2). With
 * its `planRevision`, a goal paused at a step that would not start says which step and why (S11
 * GO8a: a paused run's read carries the hints of its steps that have not started).
 * `readerIsRequester`: the reader is the person the goal acts for, who alone confirms or ends it —
 * a wait on them is said to them.
 */
export function goalStateNote(
  goal: GoalRunWire &
    Partial<
      Pick<
        GoalDetailWire,
        | 'acceptance'
        | 'steps'
        | 'planRevision'
        | 'trialApprovals'
        | 'revisions'
        | 'planningRounds'
        | 'requesterAgentsPaused'
        | 'planner'
      >
    >,
  unresolved: readonly UnresolvedGoalActionWire[] | undefined,
  budget: readonly BudgetRow[],
  t: Translate,
  { readerIsRequester = false }: { readonly readerIsRequester?: boolean } = {},
): GoalStateNote | null {
  const [whoZh, whoEn] = requesterNamed(readerIsRequester);
  switch (goal.status) {
    case 'proposed': {
      const later = goal.planRevision !== undefined && hasLaterVersionCheck(goal.planRevision.plan);
      return {
        tone: 'warn',
        text: `${
          later
            ? t(
                `计划里有这个版本的平台不做的读数对照检查：等平台升级后${whoZh}才能确认，现在只能驳回。`,
                `The plan has a check that compares readings, which this version of the platform does not make: ${whoEn} can confirm it once the platform is upgraded; until then it can only be rejected.`,
              )
            : t(
                `等${whoZh}确认计划、验收检查和预算；确认之后才开始。`,
                `Waiting for ${whoEn} to confirm the plan, its checks and budget; nothing starts before that.`,
              )
        }${
          goal.requesterAgentsPaused === true
            ? t(
                `另外，评测防泄漏暂停了代${whoZh}行动的智能体：确认之后步骤也不会启动，要等工作区所有者在「评测」解除暂停。`,
                ` Besides, the evaluation seal has paused the agents acting for ${whoEn}: even once confirmed, no step starts until a workspace owner releases the pause under Evaluation.`,
              )
            : ''
        }`,
      };
    }
    case 'running':
      // UX P2 on #1486: the next step's start will be refused, and the run stop for it.
      return goal.requesterAgentsPaused === true
        ? { tone: 'warn', text: agentsPausedAhead(t, readerIsRequester) }
        : null;
    case 'verifying':
      // Legacy 1065: once every check the platform makes passed, nothing moves until the requester
      // says whether it was achieved — said as a wait on them, not as the platform still checking.
      // UX P3 on #1749: to the requester it is theirs, with the two buttons only they have; anyone
      // else is told whose word it waits for.
      return goal.awaitingConfirmation
        ? {
            tone: 'warn',
            text: readerIsRequester
              ? t(
                  '平台能做的验收检查都已通过（或没有），只等你确认是否达成：用「确认达成」，或用「结束目标…」按未达成结束。',
                  'Every check the platform makes passed (or there is none); only your word is left: Confirm achieved, or End goal… as not achieved.',
                )
              : t(
                  '平台能做的验收检查都已通过（或没有），只等请求人确认是否达成。',
                  'Every check the platform makes passed (or there is none); only the requester’s word is left.',
                ),
          }
        : {
            tone: 'info',
            text: t(
              '所有步骤都已完成，平台正在做目标的验收检查。',
              'Every step is done; the platform is making the goal’s acceptance checks.',
            ),
          };
    case 'paused':
      return pausedNote(goal, unresolved, budget, t, readerIsRequester);
    case 'cancelling':
      return {
        tone: 'warn',
        text: t(
          '正在取消：不再开始新的步骤，等仍在运行的任务和执行中的动作结束。',
          'Cancelling: no new step starts; waiting for running tasks and executing actions to end.',
        ),
      };
    case 'cancelled':
      return goal.cleanupPending
        ? {
            tone: 'warn',
            text: t(
              '已取消，但有残留：取消时还有任务或动作在运行，动作执行了就撤不回，它们会自己结束。下面列出了它们。',
              'Cancelled with leftovers: tasks or actions were still running when it was cancelled; an executing action cannot be taken back and ends on its own. They are listed below.',
            ),
          }
        : null;
    case 'completed':
      return completedNote(goal, t);
    case 'failed':
      return {
        tone: 'danger',
        text: t(
          '平台推进这个目标时出了无法恢复的错误，目标失败。已执行的动作和写入的事实不受影响。',
          'The platform hit an error it could not recover from while advancing this goal. Actions already run and facts written stay.',
        ),
      };
  }
}

function pausedNote(
  goal: GoalRunWire &
    Partial<
      Pick<
        GoalDetailWire,
        | 'acceptance'
        | 'steps'
        | 'planRevision'
        | 'trialApprovals'
        | 'revisions'
        | 'planningRounds'
        | 'requesterAgentsPaused'
        | 'planner'
      >
    >,
  unresolved: readonly UnresolvedGoalActionWire[] | undefined,
  budget: readonly BudgetRow[],
  t: Translate,
  toRequester: boolean,
): GoalStateNote {
  const [whoZh] = requesterNamed(toRequester);
  switch (goal.pauseReason) {
    case 'requested':
      return goal.pausedByAuthority === 'owner'
        ? {
            tone: 'warn',
            text: t(
              `这个目标已被工作区所有者锁定（谁锁定的见概览里的「暂停人」）：${whoZh}要等所有者解除锁定才能继续，在此之前仍可以改计划、结束或取消它。`,
              `A workspace owner holds this goal (who, under Paused by in the overview): ${toRequester ? 'you' : 'its requester'} can resume it once an owner lifts the hold, and can still revise, end or cancel it meanwhile.`,
            ),
          }
        : {
            tone: 'info',
            text: toRequester
              ? t(
                  '你暂停了这个目标，继续之前不会开始新的步骤。',
                  'You paused this goal; no step starts until you resume it.',
                )
              : t(
                  '请求人暂停了这个目标，继续之前不会开始新的步骤。',
                  'The requester paused this goal; no step starts until it resumes.',
                ),
          };
    case 'budget_exhausted': {
      const spent = exhaustedBudget(budget)
        .map((row) => row.label)
        .join(t('、', ', '));
      return {
        tone: 'warn',
        text: spent
          ? t(
              `预算用完（${spent}），目标暂停了，这不是失败。`,
              `Budget used up (${spent}); the goal is paused, not failed.`,
            )
          : t(
              '预算用完，目标暂停了，这不是失败。',
              'Budget used up; the goal is paused, not failed.',
            ),
      };
    }
    case 'model_refused':
      return {
        tone: 'warn',
        text: `${t(
          '工作区当天的模型预算用完了，平台拒绝了这一步 Worker 的每一次模型调用，目标暂停了，这不是失败。',
          'The workspace’s daily model budget was spent, so the platform refused every model call of this step’s Worker and the goal is paused, not failed. ',
        )}${dailyBudgetsResetText(t)}${t('之后继续这个目标即可。', ' Then resume the goal.')}`,
      };
    case 'no_progress': {
      // S11 GO10: the goal planner's latest rounds that ran — the ones the platform's breaker
      // counted — name the steps they were for.
      const stalled = (goal.planningRounds ?? [])
        .filter((round) => round.kind === 'autonomous' && round.taskId !== null)
        .slice(-GOAL_PLANNER_NO_PROGRESS_LIMIT);
      // An autonomous round is always a step's (S11 GO10b: I-PL6).
      const keys = [
        ...new Set(stalled.flatMap((round) => (round.stepKey === null ? [] : [round.stepKey]))),
      ];
      if (keys.length > 0) {
        const [zh, en] = namesIn(keys);
        return {
          tone: 'warn',
          text: t(
            `目标规划器连续 ${stalled.length} 轮换路（针对步骤${zh}），都没让任何一步成功，平台把目标暂停了，等你决定：可以重试步骤、修订计划或结束目标。`,
            `The goal planner tried ${stalled.length} times in a row (for ${keys.length === 1 ? 'step' : 'steps'} ${en}) and no step succeeded, so the platform paused the goal for you to decide: retry a step, revise the plan or end the goal.`,
          ),
        };
      }
      return {
        tone: 'warn',
        text: t(
          '连续几次推进都没有进展，平台把它暂停了，需要人决定下一步。',
          'Several rounds made no progress, so the platform paused it; a person decides what next.',
        ),
      };
    }
    case 'authority_lost': {
      const hints = pauseHints(goal, AUTHORITY_PAUSE_HINTS);
      if (hints.some((hint) => hint.code === 'requester_cannot_start_workers')) {
        return {
          tone: 'warn',
          text: toRequester
            ? t(
                '你现在不能启动 Worker（角色不允许，或已被停用），目标暂停了。可以由工作区所有者在「成员」查看你的角色和状态；恢复之后才能继续。',
                'You cannot start Workers now (your role, or your account is disabled), so the goal is paused. A workspace owner can check your role and status in Members; it goes on once that is back.',
              )
            : t(
                '请求人现在不能启动 Worker（角色不允许，或已被停用），目标暂停了。可以由工作区所有者在「成员」查看请求人的角色和状态；恢复之后才能继续。',
                'The requester cannot start Workers now (their role, or they are disabled), so the goal is paused. A workspace owner can check their role and status in Members; it goes on once that is back.',
              ),
        };
      }
      const steps = stepKeysOf(hints);
      if (steps.length > 0) {
        const [zh, en] = namesIn(steps);
        const one = steps.length === 1;
        const held = heldWording(goal, steps);
        return {
          tone: 'warn',
          text: t(
            `${whoZh}现在没有步骤${zh}需要的授权，${one ? '这一步' : '这些步骤'}${held.zh}，目标暂停了。有了授权或改计划之后才能继续，见下面「步骤」里的说明。`,
            `${toRequester ? 'You do not hold' : 'The requester does not hold'} what ${one ? 'step' : 'steps'} ${en} ${one ? 'needs, so it' : 'need, so they'} ${held.en(!one)} and the goal is paused until that authority is there or the plan changes. See the notes under Steps.`,
          ),
        };
      }
      return {
        tone: 'warn',
        text: t(
          `${whoZh}现在没有下一步需要的授权，目标暂停了。有了授权或改计划之后才能继续。`,
          `${toRequester ? 'You do not hold' : 'The requester does not hold'} what the next step needs; the goal is paused until that authority is there or the plan changes.`,
        ),
      };
    }
    case 'needs_decision': {
      // UX P2 on #1486: while the evaluation seal pauses the requester's agents, nothing goes on
      // whatever else is decided here — no step, no planner round starts — so that comes first.
      if (goal.requesterAgentsPaused === true) {
        return { tone: 'warn', text: agentsPausedPauseText(goal.steps, t, toRequester) };
      }
      // UX P2-1 on #864: the planner's work on this pause is where the decision is made.
      const proposal = goal.revisions?.find(
        (revision) =>
          revision.proposer === 'planner' &&
          revision.status === 'proposed' &&
          revision.basedOnRevision === goal.currentRevision,
      );
      if (proposal) {
        // S11 GO10b: for the goal's own acceptance not passing, the round names it.
        const verification = acceptanceRoundOf(
          goal.planningRounds?.find((round) => round.revision === proposal.revision),
        );
        return {
          tone: 'info',
          text:
            verification !== null
              ? t(
                  `需要人决定：目标第 ${verification} 轮验收没通过，目标规划器为此提了第 ${proposal.revision} 版修订，在下面「目标规划器」里决定接受还是拒绝。`,
                  `A person must decide: the goal’s verification round ${verification} did not pass and the goal planner proposed v${proposal.revision} for it; accept or reject it under Goal planner below.`,
                )
              : t(
                  `需要人决定：目标规划器为这次失败提了第 ${proposal.revision} 版修订，在下面「目标规划器」里决定接受还是拒绝。`,
                  `A person must decide: the goal planner proposed v${proposal.revision} for this failure; accept or reject it under Goal planner below.`,
                ),
        };
      }
      // Legacy 515 (UX acceptance of #1486): the evaluation seal refused a step's start — say so,
      // rather than the planner's round (which the seal may refuse too) or the general sentence.
      const sealRefused = sealRefusedPauseText(
        goal.steps,
        goal.requesterAgentsPaused,
        t,
        toRequester,
      );
      if (sealRefused) return { tone: 'warn', text: sealRefused };
      const running = goal.planningRounds?.find((round) => round.status === 'running');
      if (running) {
        const verification = acceptanceRoundOf(running);
        return {
          tone: 'info',
          text:
            verification !== null
              ? t(
                  `需要人决定：目标第 ${verification} 轮验收没通过，目标规划器正在看为什么，准备提一个修订，结果会出现在下面「目标规划器」里。`,
                  `A person must decide: the goal’s verification round ${verification} did not pass; the goal planner is looking at why, to propose a revision, which shows under Goal planner below.`,
                )
              : t(
                  '需要人决定：目标规划器正在看这次失败，准备提一个修订，结果会出现在下面「目标规划器」里。',
                  'A person must decide: the goal planner is looking at this failure to propose a revision; it shows under Goal planner below.',
                ),
        };
      }
      // S11 GO10 (UX P2-1 on #870): the planner's round for this failure stopped without a
      // revision — the pause is about that, in the planner card's words (the planner rounds used
      // up, with their count), not the general sentence below.
      const conclusion =
        goal.planningRounds && goal.steps
          ? currentPlanningConclusion({
              ...goal,
              planningRounds: goal.planningRounds,
              steps: goal.steps,
            })
          : null;
      if (conclusion?.status === 'failed' && goal.planningRounds) {
        const rounds = { planningRounds: goal.planningRounds, budget: goal.budget };
        const verification = acceptanceRoundOf(conclusion);
        const attempt = t(
          `步骤「${conclusion.stepKey}」第 ${conclusion.stepAttempt} 次尝试`,
          `step ${conclusion.stepKey}’s attempt ${conclusion.stepAttempt}`,
        );
        // S11 GO10b: what is left to do after the goal's acceptance did not pass, or a step failed.
        const next =
          verification !== null
            ? t(
                '可以继续以再验收一次、自己修订计划或结束目标',
                'Resume to verify again, revise the plan yourself or end the goal',
              )
            : t(
                '可以重试步骤、自己修订计划或结束目标',
                'Retry the step, revise the plan yourself or end the goal',
              );
        const usedUp = plannerRoundsUsedUpText(rounds, conclusion, t);
        if (usedUp) {
          // Mid-sentence after the colon in English: "the planner rounds…", not "The…".
          const usedUpMid = usedUp.charAt(0).toLowerCase() + usedUp.slice(1);
          return {
            tone: 'warn',
            text:
              verification !== null
                ? t(
                    `需要人决定：${usedUp}，目标第 ${verification} 轮验收没通过，平台不再为它运行规划器。${next}。`,
                    `A person must decide: ${usedUpMid}, so no planner runs for the goal’s verification round ${verification}, which did not pass. ${next}.`,
                  )
                : t(
                    `需要人决定：${usedUp}，平台不再为${attempt}的失败运行规划器。${next}。`,
                    `A person must decide: ${usedUpMid}, so no planner runs for the failure of ${attempt}. ${next}.`,
                  ),
          };
        }
        const outcome = planningOutcomeText(conclusion, t, rounds);
        if (outcome) {
          return {
            tone: 'warn',
            text:
              verification !== null
                ? t(
                    `需要人决定：目标第 ${verification} 轮验收没通过，目标规划器这次没有给出修订：${outcome}${next}，见下面「目标规划器」。`,
                    `A person must decide: the goal’s verification round ${verification} did not pass and the goal planner gave no revision this time: ${outcome} ${next}; see Goal planner below.`,
                  )
                : t(
                    `需要人决定：${attempt}失败了，目标规划器这次没有给出修订：${outcome}${next}，见下面「目标规划器」。`,
                    `A person must decide: ${attempt} failed and the goal planner gave no revision this time: ${outcome} ${next}; see Goal planner below.`,
                  ),
          };
        }
      }
      // UX P3-1 on #872: the planner looked at the verification round that did not pass and found
      // no workable revision — the pause is about that, not the general sentence below.
      if (conclusion?.status === 'no_revision') {
        const verification = acceptanceRoundOf(conclusion);
        if (verification !== null) {
          return {
            tone: 'warn',
            text: t(
              `需要人决定：目标第 ${verification} 轮验收没通过，目标规划器看过后没有可行的修订。可以继续以再验收一次、自己修订计划或结束目标，见下面「目标规划器」。`,
              `A person must decide: the goal’s verification round ${verification} did not pass, and the goal planner found no workable revision. Resume to verify again, revise the plan yourself or end the goal; see Goal planner below.`,
            ),
          };
        }
      }
      const absenceUnseen = goal.acceptance?.absenceBaselines.some(
        (baseline) => baseline.status === 'never_seen_present' || baseline.status === 'unavailable',
      );
      // RS2: what the platform saw of the goal's own checks is not what the plan says of them.
      const baselines = baselinePause(goal, t, toRequester);
      if (baselines !== null) {
        const besides = absenceUnseen
          ? t(
              '另外，某条“不存在”检查要删的东西也没看到它在（或者没能看），见下面标出的检查。',
              ' Besides, what an absence check removes was not seen there (or could not be looked for); see the checks marked below.',
            )
          : '';
        const can = t(
          `${toRequester ? '你' : '请求人'}可以：`,
          ` ${toRequester ? 'You' : 'The requester'} can:`,
        );
        return { tone: 'warn', text: `${baselines.why}${besides}${can}`, ways: baselines.ways };
      }
      if (absenceUnseen) {
        return {
          tone: 'warn',
          text: t(
            '需要人决定：平台事先看某条“不存在”检查要删的东西时，没看到它在（或者没能看），所以目标没有往下做。见下面验收和步骤里标出的检查。',
            'A person must decide: when the platform looked first for what an absence check removes, it did not see it there (or could not look), so the goal did not go on. See the checks marked under Acceptance and Steps.',
          ),
        };
      }
      // #780 UX P3-5: the goal's own checks did not pass, and no step failed — nothing is marked
      // among the steps; what is marked is under Acceptance.
      if (
        goal.acceptance?.rounds
          .at(-1)
          ?.checks.some((check) => check.status === 'failed' || check.status === 'unavailable') &&
        !aStepFailed(goal)
      ) {
        return {
          tone: 'warn',
          text: t(
            '需要人决定：目标的验收检查没通过，或者做不了。见下面「验收」里标出的检查。',
            'A person must decide: the goal’s acceptance checks did not pass, or could not be made. See the checks marked under Acceptance.',
          ),
        };
      }
      // S11 GO8a: a step that would not start as the plan has it — what its WorkerSpec names cannot
      // be used, or the requester's agent settings exclude its Worker — while no step failed.
      if (!aStepFailed(goal)) {
        const admission = admissionPauseText(
          goal,
          pauseHints(goal, ADMISSION_PAUSE_HINTS),
          t,
          toRequester,
        );
        if (admission) return { tone: 'warn', text: admission };
        // S11 GO8b: nothing stops the step any more but the pause — approving never resumes.
        const approved = pendingTrialStepKeys(goal);
        if (approved.length > 0) {
          const [zh, en] = namesIn(approved);
          return {
            tone: 'info',
            text: t(
              `步骤${zh}的 Skill 草稿已批准试用。目标不会自己继续：${whoZh}按「继续」后，${approved.length === 1 ? '这一步' : '这些步骤'}用批准的草稿开始。`,
              `The trial of step ${en}’s draft Skills is approved. The goal does not go on by itself: once ${toRequester ? 'you resume' : 'the requester resumes'} it, ${approved.length === 1 ? 'the step starts' : 'the steps start'} with the drafts approved.`,
            ),
          };
        }
      }
      // OC-0: the run stopped at a check this version does not make.
      const unchecked = aStepFailed(goal)
        ? failedLaterCheckText(goal, t)
        : laterCheckPauseText(goal, t);
      if (unchecked) return { tone: 'warn', text: unchecked };
      const checkpoint = checkpointPauseText(
        goal,
        pauseHints(goal, CHECKPOINT_PAUSE_HINTS),
        t,
        toRequester,
      );
      if (checkpoint) return { tone: 'warn', text: checkpoint };
      // S11 GO14: a step the advancer tried to start reads earlier steps' files it cannot be
      // handed — say which, rather than the general sentence below, which marks nothing.
      const files = !aStepFailed(goal) ? stepFilesPauseText(goal, t) : null;
      if (files) return { tone: 'warn', text: files };
      // Legacy 579: no step of the plan in force failed — e.g. a revision replaced the one that
      // did — so the general sentence below would point at steps marked below, and none is.
      if (goal.steps !== undefined && !aStepFailed(goal)) {
        const revision = goal.planRevision?.revision ?? goal.currentRevision;
        return {
          tone: 'warn',
          text:
            revision !== null && revision !== undefined && revision > 1
              ? t(
                  `需要人决定：现在没有失败的步骤要处理，计划在用第 ${revision} 版。按「继续」照这一版往下做，也可以再修订计划或结束目标。`,
                  `A person must decide: no step has failed now, and the plan in force is v${revision}. Resume to go on with it, or revise the plan again or end the goal.`,
                )
              : t(
                  '需要人决定：现在没有失败的步骤要处理。可以继续、修订计划或结束目标。',
                  'A person must decide: no step has failed now. Resume, revise the plan or end the goal.',
                ),
        };
      }
      return {
        tone: 'warn',
        text: t(
          '需要人决定：验收没通过、动作被拒绝或过期、检查点没有通过，或核对发现动作没生效。见下面标出的步骤。',
          'A person must decide: a check did not pass, an action was rejected or expired, a checkpoint did not pass, or a check found an action did not take effect. See the steps marked below.',
        ),
      };
    }
    case 'awaiting_reconcile': {
      const findingsLeft = unresolved?.filter((action) => action.needs === 'finding').length;
      if (findingsLeft === 0) {
        return {
          tone: 'info',
          text: t('核对已记录，可以继续。', 'The checks are recorded; the goal can go on.'),
        };
      }
      return {
        tone: 'warn',
        text: t(
          '有动作结果不明：要先有人去目标系统核对它是否生效，其他步骤才会继续。见下面的「待核对的动作」。',
          'An action’s outcome is unknown: someone has to check the target system first, before anything else runs. See “Actions to check” below.',
        ),
      };
    }
    default:
      return { tone: 'warn', text: t('目标已暂停。', 'The goal is paused.') };
  }
}

/** GO19a-2: the hints a pause at a checkpoint names. */
const CHECKPOINT_PAUSE_HINTS: ReadonlySet<PlanHint['code']> = new Set([
  'step_approval_no_approver',
]);

/** The hints a pause of `authority_lost` names (S11 GO8a): the requester's authority over a step. */
const AUTHORITY_PAUSE_HINTS: ReadonlySet<PlanHint['code']> = new Set([
  'requester_cannot_start_workers',
  'step_gate_not_held',
  'step_capability_not_held',
]);

/** The hints a pause of `needs_decision` names (S11 GO8a): a step that would not start as it is. */
const ADMISSION_PAUSE_HINTS: ReadonlySet<PlanHint['code']> = new Set([
  'step_skill_draft',
  'step_skill_deprecated',
  'step_model_not_offered',
  'step_model_not_allowed',
  'step_definition_excluded',
  'step_worker_unavailable',
  'step_skill_version_unavailable',
  'step_binding_unavailable',
  'step_operation_changed',
  'step_operation_unavailable',
]);

/** Legacy 1216: the step a resumed run would pause at again because a value it takes from an earlier
 *  step cannot go into its input — the run paused for a person, no step failed. `null` otherwise. */
export function bindingPauseStep(
  goal: Partial<Pick<GoalDetailWire, 'status' | 'pauseReason' | 'steps' | 'planRevision'>>,
): string | null {
  if (goal.status !== 'paused' || goal.pauseReason !== 'needs_decision') return null;
  if (aStepFailed(goal)) return null;
  return stepKeysOf(pauseHints(goal, new Set(['step_binding_unavailable'])))[0] ?? null;
}

/** Why a step did not go on, as a pause note lists several reasons of one step (UX on #853 P3-2):
 *  the step's chip (zh) and a clause (en). */
const ADMISSION_REASON: Readonly<Partial<Record<PlanHint['code'], readonly [string, string]>>> = {
  step_skill_draft: ['Skill 还是草稿', 'a Skill is still a draft'],
  step_skill_deprecated: ['Skill 已弃用', 'a Skill was deprecated'],
  step_model_not_offered: ['模型不在目录里', 'its model is not in the catalog'],
  step_model_not_allowed: ['模型不允许', 'its model is not allowed'],
  step_definition_excluded: ['智能体设置已排除', 'the agent settings exclude its Worker'],
  step_worker_unavailable: ['Worker 已不再发布', 'its Worker is no longer published'],
  step_skill_version_unavailable: [
    '上次用的 Skill 版本不可用',
    'a Skill version its last attempt used is gone',
  ],
  step_binding_unavailable: [
    '取不到要用的输入',
    'a value it takes from an earlier step cannot be had',
  ],
  step_operation_changed: ['动作的定义换过', 'the definition of its action was replaced'],
  step_operation_unavailable: ['动作用不了', 'its action cannot be used'],
};

/** How a pause note says the steps it names were held: before their first attempt (`没有开始`),
 *  or before being tried again (`没有再试` — a later attempt is admitted too, its authority and
 *  its model; `views.ts` hints those steps). */
function heldWording(
  goal: Partial<Pick<GoalDetailWire, 'steps'>>,
  stepKeys: readonly string[],
): { readonly zh: string; readonly en: (plural: boolean) => string } {
  const tried = stepKeys.map(
    (key) =>
      (goal.steps ?? []).find((step) => step.stepKey === key && step.supersededInRevision === null)
        ?.attemptCount ?? 0,
  );
  if (tried.every((count) => count === 0)) {
    return { zh: '没有开始', en: () => 'did not start' };
  }
  if (tried.every((count) => count > 0)) {
    return {
      zh: '没有再试',
      en: (plural) => (plural ? 'were not tried again' : 'was not tried again'),
    };
  }
  return { zh: '没有往下做', en: () => 'did not go on' };
}

/** Legacy 582: the status a step of a paused run shows when the advancer tried to start it and
 *  something held it back — `ready` in the revision in force, with a hint about whether it may
 *  start (the requester's authority, a draft Skill, a model, its Worker; not a contract hint, which
 *  is advice). Its status alone reads 「可以开始」 while the pause says it did not start, so it says
 *  what the pause says: 「没有开始」 before its first attempt, 「没有再试」 before another, held back.
 *  `null` for any other step, while the run is not paused (the hints are read for a paused run
 *  only), and when it paused for another reason than those two, which name held steps. */
export function stepHeldLabel(
  goal: Partial<
    Pick<
      GoalDetailWire,
      'status' | 'pauseReason' | 'steps' | 'planRevision' | 'requesterAgentsPaused'
    >
  >,
  stepKey: string,
  t: Translate,
): string | null {
  // UX P3-1 on #1473: only when the advancer itself stopped there — a run paused by a person (or
  // for its budget) did not start the step because it was paused, whatever its hints say.
  if (
    goal.status !== 'paused' ||
    (goal.pauseReason !== 'needs_decision' && goal.pauseReason !== 'authority_lost')
  ) {
    return null;
  }
  const run = (goal.steps ?? []).find(
    (step) => step.stepKey === stepKey && step.supersededInRevision === null,
  );
  if (run === undefined) return null;
  // UX P2 on #1486: the evaluation seal pausing the requester's agents holds back every start.
  const held =
    (run.status === 'ready' &&
      goal.pauseReason === 'needs_decision' &&
      goal.requesterAgentsPaused === true) ||
    (goal.planRevision?.hints ?? []).some(
      (hint) =>
        hint.stepKey === stepKey &&
        isStepAuthorityHint(hint) &&
        PLAN_HINT_ADMISSION[hint.code] !== 'note' &&
        holdsBackNow(goal, hint, stepKey),
    );
  if (!held) return null;
  return run.attemptCount > 0
    ? t('没有再试（被拦下）', 'Not tried again (held back)')
    : t('没有开始（被拦下）', 'Not started (held back)');
}

/** OC-0: whether a step of the plan is accepted by a check only a later version of the platform
 *  makes. */
export function hasLaterVersionCheck(plan: GoalPlan): boolean {
  return plan.steps.some(hasLaterCheck);
}

function hasLaterCheck(step: PlanStep): boolean {
  return stepAcceptance(step).some((check) => !isStepCheckMade(check));
}

/** OC-0: every step that failed has a check this version does not make: tried again, the run would
 *  only pause there. `null` when none failed, or one failed that can be tried again here. */
function failedLaterCheckText(
  goal: Partial<Pick<GoalDetailWire, 'steps' | 'planRevision'>>,
  t: Translate,
): string | null {
  const failed = (goal.steps ?? []).filter(
    (run) => run.status === 'failed' && run.supersededInRevision === null,
  );
  const later = new Set(
    (goal.planRevision?.plan.steps ?? []).filter(hasLaterCheck).map((step) => step.key),
  );
  if (failed.length === 0 || !failed.every((run) => later.has(run.stepKey))) return null;
  const [zh, en] = namesIn(failed.map((run) => run.stepKey));
  return t(
    `需要人决定：步骤${zh}失败了，它的验收里有读数对照检查，这个版本的平台不做这种检查，现在重试只会再停在这里。平台升级到能做它的版本后按「继续」重试，或者结束目标。`,
    `A person must decide: ${failed.length === 1 ? 'step' : 'steps'} ${en} failed and is checked by comparing readings, which this version of the platform does not do, so trying again would only stop here. Resume and retry once the platform runs a version that does, or end the goal.`,
  );
}

/** OC-0: a plan a later version made may hold a step with an acceptance check this one does not make:
 *  the run pauses when it gets there. `null` when it stopped at none. */
function laterCheckPauseText(
  goal: Partial<Pick<GoalDetailWire, 'steps' | 'planRevision'>>,
  t: Translate,
): string | null {
  // One whose Worker still runs has not come to its checks.
  const unchecked = goal.planRevision?.plan.steps.find(
    (entry) =>
      hasLaterCheck(entry) &&
      goal.steps?.some(
        (run) =>
          run.stepKey === entry.key &&
          run.supersededInRevision === null &&
          (run.status === 'ready' || run.status === 'waiting'),
      ),
  );
  return unchecked === undefined
    ? null
    : t(
        `需要人决定：步骤「${unchecked.key}」的验收里有读数对照检查，这个版本的平台不做这种检查。平台升级到能做它的版本后按「继续」，或者取消目标。`,
        `A person must decide: step “${unchecked.key}” is checked by comparing readings, which this version of the platform does not do. Resume once the platform runs a version that does, or cancel the goal.`,
      );
}

/** GO19a-2: a run that stopped at a checkpoint — one nobody may decide now, or one that did not
 *  pass and is all that failed. `null` when it stopped for something else. */
function checkpointPauseText(
  goal: Partial<Pick<GoalDetailWire, 'steps'>>,
  noApprover: readonly PlanHint[],
  t: Translate,
  toRequester: boolean,
): string | null {
  const current = (goal.steps ?? []).filter((step) => step.supersededInRevision === null);
  const failed = current.filter((step) => step.status === 'failed');
  if (failed.length === 0) {
    const asked = current.find(
      (step) =>
        step.kind === 'approval' &&
        step.status === 'ready' &&
        noApprover.some((hint) => hint.stepKey === step.stepKey),
    );
    return asked
      ? t(
          `需要人决定：轮到检查点「${asked.stepKey}」，但现在没有人能决定它，原因见下面「步骤」里的说明。有人能决定之后按「继续」，也可以修订计划或结束目标。`,
          `A person must decide: checkpoint “${asked.stepKey}” is next, but nobody may decide it now; the note under Steps says why. Resume once someone may, or revise the plan or end the goal.`,
        )
      : null;
  }
  if (!failed.every((step) => step.kind === 'approval' && step.failureCategory === 'not_approved'))
    return null;
  const [zh, en] = namesIn(failed.map((step) => step.stepKey));
  return toRequester
    ? t(
        `需要人决定：检查点${zh}没有通过，计划停在这里。你可以在下面的「步骤」里再问一次、修订计划，或者结束目标。`,
        `A person must decide: ${failed.length === 1 ? 'checkpoint' : 'checkpoints'} ${en} did not pass, so the plan stopped there. You can ask again under Steps below, revise the plan or end the goal.`,
      )
    : t(
        `需要人决定：检查点${zh}没有通过，计划停在这里。请求人可以再问一次、修订计划，或者结束目标。`,
        `A person must decide: ${failed.length === 1 ? 'checkpoint' : 'checkpoints'} ${en} did not pass, so the plan stopped there. Its requester can ask again, revise the plan or end the goal.`,
      );
}

/** S11 GO14: the first step of the plan in force that reads earlier steps' files (`filesFrom`)
 *  and that the advancer tried to start (`ready`, not superseded) — where a run paused
 *  `needs_decision` with no step failed stopped for those files. */
function stepFilesReaderEntry(
  goal: Partial<Pick<GoalDetailWire, 'steps' | 'planRevision'>>,
): WorkerPlanStep | undefined {
  const ready = new Set(
    (goal.steps ?? [])
      .filter((step) => step.supersededInRevision === null && step.status === 'ready')
      .map((step) => step.stepKey),
  );
  return (goal.planRevision?.plan.steps ?? [])
    .filter(isWorkerPlanStep)
    .find((entry) => (entry.filesFrom ?? []).length > 0 && ready.has(entry.key));
}

/** S11 GO14 (UX P3-3 on #884): the step a resumed run would pause at again if the files it reads
 *  still cannot be handed on — the run paused for a person, no step failed, and a step that reads
 *  files is the one waiting to start. `null` otherwise. */
export function stepFilesPauseStep(
  goal: Partial<Pick<GoalDetailWire, 'status' | 'pauseReason' | 'steps' | 'planRevision'>>,
): string | null {
  if (goal.status !== 'paused' || goal.pauseReason !== 'needs_decision') return null;
  if (aStepFailed(goal)) return null;
  return stepFilesReaderEntry(goal)?.key ?? null;
}

/**
 * S11 GO14: why a run paused `needs_decision` at a step that reads earlier steps' files (`filesFrom`)
 * — the first such step the advancer tried to start (`ready`, in the revision in force). A source
 * step skipped or not succeeded left no files, which the steps say; once every source succeeded,
 * what the platform found (the files gone, or not this goal's) is only in the audit log, and the
 * next move is the same either way: revise the plan to run that step again, or end the goal. A step
 * that stopped on a value it takes from an earlier step (`bindings`) has a hint of its own, said
 * before this (legacy 1216). `null` when no such step is ready.
 */
function stepFilesPauseText(
  goal: Partial<Pick<GoalDetailWire, 'steps' | 'planRevision'>>,
  t: Translate,
): string | null {
  const live = new Map(
    (goal.steps ?? [])
      .filter((step) => step.supersededInRevision === null)
      .map((step) => [step.stepKey, step] as const),
  );
  const entry = stepFilesReaderEntry(goal);
  if (entry) {
    const filesFrom = entry.filesFrom ?? [];
    const skipped = filesFrom.filter((key) => live.get(key)?.status === 'skipped');
    const unfinished = filesFrom.filter(
      (key) => !skipped.includes(key) && live.get(key)?.status !== 'succeeded',
    );
    const step = entry.key;
    const by = (keys: readonly string[], en: string) => `step${keys.length > 1 ? 's' : ''} ${en}`;
    // An ended step does not run again: the way on is a revision that adds a step making the files
    // anew and has this one read that step's instead (its 「读取这些步骤留下的文件」 ticks) — or
    // reads none.
    const way = t(
      `修订计划：加一步重新生成这些文件，让「${step}」改读那一步的（或者不再读），或者结束目标。`,
      `Revise the plan: add a step that makes the files again and have “${step}” read that one’s instead (or none), or end the goal.`,
    );
    if (skipped.length > 0) {
      const [zh, en] = namesIn(skipped);
      return t(
        `需要人决定：步骤「${step}」要读步骤${zh}留下的文件，但${skipped.length === 1 ? '那一步' : '这些步骤'}被跳过了，没有留下文件。${way}`,
        `A person must decide: step “${step}” reads the files left by ${by(skipped, en)}, but ${skipped.length === 1 ? 'it was' : 'they were'} skipped and left none. ${way}`,
      );
    }
    if (unfinished.length > 0) {
      const [zh, en] = namesIn(unfinished);
      return t(
        `需要人决定：步骤「${step}」要读步骤${zh}留下的文件，但${unfinished.length === 1 ? '那一步' : '这些步骤'}没有成功，没有可交的文件。修订计划，或者结束目标。`,
        `A person must decide: step “${step}” reads the files left by ${by(unfinished, en)}, but ${unfinished.length === 1 ? 'it has' : 'they have'} not succeeded, so there are none to hand on. Revise the plan, or end the goal.`,
      );
    }
    const [zh, en] = namesIn(filesFrom);
    return t(
      `需要人决定：步骤「${step}」要读步骤${zh}留下的文件，平台现在交不出去（文件不在了，或不能确认属于这个目标）。${way}`,
      `A person must decide: step “${step}” reads the files left by ${by(filesFrom, en)}, and the platform cannot hand them on now (they are gone, or not known to be this goal’s). ${way}`,
    );
  }
  return null;
}

/** Whether a step of the plan in force failed — not one a revision replaced since, which keeps its
 *  status and has nothing left to decide (legacy 579). */
function aStepFailed(goal: Partial<Pick<GoalDetailWire, 'steps'>>): boolean {
  return (goal.steps ?? []).some((step) => step.status === 'failed' && !step.supersededInRevision);
}

/** The hints of `codes` that say why the run paused: of the steps the advancer tried to start —
 *  `ready`, in the revision in force — or about the requester as a whole. A step still pending
 *  waits for others first: its hint is in the steps card, not the reason for this pause — but for a
 *  value it cannot take, once nothing is left to wait for ({@link waitsForNothing}). */
function pauseHints(
  goal: Partial<Pick<GoalDetailWire, 'steps' | 'planRevision'>>,
  codes: ReadonlySet<PlanHint['code']>,
): readonly PlanHint[] {
  return (goal.planRevision?.hints ?? []).filter(
    (hint) =>
      codes.has(hint.code) &&
      (hint.stepKey === undefined || holdsBackNow(goal, hint, hint.stepKey)),
  );
}

/** Whether `hint` is what holds its step back now: the advancer tried to start the step (`ready`).
 *  For a value it cannot take also while it is still `pending` with every step before it done —
 *  succeeded or skipped, what lets the advancer move it on. A revision's new step is read like that
 *  right after it, and the page does not read the goal again when the step moves (UX on #1962). */
function holdsBackNow(
  goal: Partial<Pick<GoalDetailWire, 'steps' | 'planRevision'>>,
  hint: PlanHint,
  stepKey: string,
): boolean {
  const live = new Map(
    (goal.steps ?? [])
      .filter((step) => step.supersededInRevision === null)
      .map((step) => [step.stepKey, step.status] as const),
  );
  const status = live.get(stepKey);
  if (status === 'ready') return true;
  if (status !== 'pending' || hint.code !== 'step_binding_unavailable') return false;
  const entry = goal.planRevision?.plan.steps.find((step) => step.key === stepKey);
  return (
    entry !== undefined &&
    (entry.dependsOn ?? []).every((key) => {
      const before = live.get(key);
      return before === 'succeeded' || before === 'skipped';
    })
  );
}

function stepKeysOf(hints: readonly PlanHint[]): readonly string[] {
  return [...new Set(hints.flatMap((hint) => (hint.stepKey === undefined ? [] : [hint.stepKey])))];
}

/** Why a step did not start (or was not tried again) as the plan has it, for a run paused
 *  `needs_decision` (S11 GO8a): the one step and its reason, every reason when it has several. */
function admissionPauseText(
  goal: Partial<Pick<GoalDetailWire, 'steps'>>,
  hints: readonly PlanHint[],
  t: Translate,
  toRequester: boolean,
): string | null {
  const [whoZh] = requesterNamed(toRequester);
  const steps = stepKeysOf(hints);
  if (steps.length === 0) return null;
  const [hint] = hints;
  if (steps.length > 1 || hint === undefined) {
    const [zh, en] = namesIn(steps);
    return t(
      `需要人决定：步骤${zh}不能照计划往下做。见下面「步骤」里的说明。`,
      `A person must decide: steps ${en} cannot go on as the plan has them. See the notes under Steps.`,
    );
  }
  const step = hint.stepKey ?? '';
  if (hints.length > 1) {
    const reasons = hints.flatMap((each) => {
      const reason = ADMISSION_REASON[each.code];
      return reason ? [reason] : [];
    });
    return t(
      `需要人决定：步骤「${step}」不能照计划往下做：${reasons.map(([zh]) => zh).join('、')}。见下面「步骤」里的说明。`,
      `A person must decide: step “${step}” cannot go on as the plan has it: ${reasons.map(([, en]) => en).join(', ')}. See the notes under Steps.`,
    );
  }
  const held = heldWording(goal, [step]);
  const heldEn = held.en(false);
  const [skillsZh, skillsEn] = namesIn(hintSkillsShown(hint));
  switch (hint.code) {
    case 'step_skill_draft':
      return hint.trial !== undefined
        ? t(
            `需要人决定：步骤「${step}」的 Worker 要用的 Skill${skillsZh}还只是草稿，这一步${held.zh}。能发布它的人可以在下面「步骤」里这一步的提示下批准试用，之后${whoZh}按「继续」；也可以在「能力目录」发布之后按「继续」，或者在「修订计划…」里改这一步对 Worker 的调整把它换掉。`,
            `A person must decide: the Worker of step “${step}” uses Skill ${skillsEn}, still a draft, so the step ${heldEn}. Someone who may publish it can approve a trial from the step’s note under Steps, and ${toRequester ? 'you then resume' : 'the requester then resumes'}; or publish it in Catalog and resume, or change the step’s adjustments to its Worker under “Revise plan…” to replace it.`,
          )
        : t(
            `需要人决定：步骤「${step}」的 Worker 要用的 Skill${skillsZh}还只是草稿，这一步${held.zh}。在「能力目录」发布之后按「继续」，或者在「修订计划…」里改这一步对 Worker 的调整把它换掉，见下面「步骤」里的说明。`,
            `A person must decide: the Worker of step “${step}” uses Skill ${skillsEn}, still a draft, so the step ${heldEn}. Once it is published in Catalog, resume the goal, or change the step’s adjustments to its Worker under “Revise plan…” to replace it. See the note under Steps.`,
          );
    case 'step_skill_deprecated':
      return t(
        `需要人决定：步骤「${step}」的 Worker 要用的 Skill${skillsZh}已经弃用，这一步${held.zh}。在「修订计划…」里改这一步对 Worker 的调整，换一个已发布的 Skill 之后才能继续，见下面「步骤」里的说明。`,
        `A person must decide: the Worker of step “${step}” uses Skill ${skillsEn}, which was deprecated, so the step ${heldEn}. It goes on once the step’s adjustments to its Worker are changed to a published Skill under “Revise plan…”. See the note under Steps.`,
      );
    case 'step_worker_unavailable':
      return t(
        `需要人决定：步骤「${step}」用的 Worker 版本已经不再发布，这一步${held.zh}。在「修订计划…」里给这一步换一个已发布的 Worker 版本，或者移除这一步，见下面「步骤」里的说明。`,
        `A person must decide: step “${step}” uses a Worker version that is no longer published, so the step ${heldEn}. Pick a published Worker version for the step under “Revise plan…”, or remove the step there. See the note under Steps.`,
      );
    case 'step_skill_version_unavailable':
      return t(
        `需要人决定：步骤「${step}」上一次尝试用的 Skill${skillsZh}现在不能再用了，重试要用同一个版本，所以这一步${held.zh}。在「修订计划…」里改动这一步（比如改它对 Worker 的调整），它会按现在的 Skill 重新开始；或者移除这一步，见下面「步骤」里的说明。`,
        `A person must decide: the Skill ${skillsEn} the last attempt of step “${step}” used can no longer be used, and a retry uses the same version, so the step ${heldEn}. Under “Revise plan…”, change the step (its adjustments to its Worker, say), which then starts afresh with the Skills as they are now; or remove the step there. See the note under Steps.`,
      );
    case 'step_model_not_offered':
      return t(
        `需要人决定：步骤「${step}」给 Worker 设定的模型「${hint.model ?? ''}」已经不在模型目录里，这一步${held.zh}。见下面「步骤」里的说明。`,
        `A person must decide: step “${step}” sets its Worker’s model to “${hint.model ?? ''}”, which the model catalog no longer offers, so the step ${heldEn}. See the note under Steps.`,
      );
    case 'step_model_not_allowed':
      return t(
        `需要人决定：步骤「${step}」给 Worker 设定的模型「${hint.model ?? ''}」不在这个工作区允许的模型里，这一步${held.zh}。见下面「步骤」里的说明。`,
        `A person must decide: step “${step}” sets its Worker’s model to “${hint.model ?? ''}”, which this workspace does not allow, so the step ${heldEn}. See the note under Steps.`,
      );
    case 'step_binding_unavailable': {
      const sources = [...new Set((hint.unavailableBindings ?? []).map(({ from }) => from))];
      const [sourcesZh, sourcesEn] = namesIn(sources);
      return holdsCredential(hint)
        ? t(
            `需要人决定：步骤「${step}」${held.zh}。它要取步骤${sourcesZh}交回的结果，里面有疑似密钥的内容，平台不把这样的内容交给下一步。只按「继续」还会停在这里；可以怎么做，见下面「步骤」里的说明。`,
            `A person must decide: step “${step}” ${heldEn}. It takes what step ${sourcesEn} handed back, which holds a suspected credential, and the platform hands none on. Resuming alone pauses it here again; see the note under Steps for what you can do.`,
          )
        : t(
            `需要人决定：步骤「${step}」${held.zh}。它要取步骤${sourcesZh}交回的结果，但要的内容取不到。只按「继续」还会停在这里；可以怎么做，见下面「步骤」里的说明。`,
            `A person must decide: step “${step}” ${heldEn}. It takes what step ${sourcesEn} handed back, and what it needs cannot be had. Resuming alone pauses it here again; see the note under Steps for what you can do.`,
          );
    }
    case 'step_operation_changed':
      return t(
        `需要人决定：步骤「${step}」要执行的 ${hint.operationName ?? ''}，定义在计划定下之后换过，这一步${held.zh}。按「继续」还会停在这里；可以怎么做，见下面「步骤」里的说明。`,
        `A person must decide: the definition of ${hint.operationName ?? ''}, which step “${step}” runs, was replaced after the plan was made, so the step ${heldEn}. Resuming alone pauses it here again; see the note under Steps for what you can do.`,
      );
    case 'step_operation_unavailable':
      return t(
        `需要人决定：步骤「${step}」要执行的 ${hint.operationName ?? ''} 现在用不了，这一步${held.zh}。等它能用了再按「继续」，或者改计划，见下面「步骤」里的说明。`,
        `A person must decide: ${hint.operationName ?? ''}, which step “${step}” runs, cannot be used now, so the step ${heldEn}. Resume once it can be used, or change the plan; see the note under Steps.`,
      );
    default:
      return t(
        `需要人决定：${whoZh}的智能体设置排除了步骤「${step}」的 Worker，这一步${held.zh}。见下面「步骤」里的说明。`,
        `A person must decide: ${toRequester ? 'your' : 'the requester’s'} agent settings exclude the Worker of step “${step}”, so the step ${heldEn}. See the note under Steps.`,
      );
  }
}

/**
 * C-006 TR3b: whether the run is reported rather than verified once its steps are done — read-only,
 * a scheduled task's, its plan declaring no acceptance check, never verified before (the kernel's
 * `endsReported`, `application/goal/reported.ts`) — or already ended so. Nothing is left to the
 * requester's word on such a run; the acceptance section says so instead of asking them.
 */
export function goalEndsReported(
  detail: Pick<
    GoalDetailWire,
    'outcome' | 'readOnly' | 'fromTrigger' | 'planRevision' | 'acceptance'
  >,
): boolean {
  if (detail.outcome === 'reported') return true;
  return (
    detail.outcome === null &&
    detail.readOnly &&
    detail.fromTrigger !== undefined &&
    (detail.planRevision.plan.acceptance ?? []).length === 0 &&
    detail.acceptance.rounds.length === 0
  );
}

function completedNote(goal: GoalRunWire, t: Translate): GoalStateNote | null {
  if (goal.outcome === null) return null;
  if (goal.outcome === 'reported') {
    // C-006 TR3b: the end of a scheduled task's read-only run that declared no check.
    return {
      tone: 'info',
      text: t(
        '已汇报：定时任务的只读运行，步骤都已完成；没有验收，不判达成与否。',
        'Reported — a scheduled task’s read-only run: its steps are done; nothing was checked, so it is neither achieved nor not achieved.',
      ),
      chat: {
        chatId: goal.fromTrigger?.chatId ?? null,
        text: t('结果见定时任务的对话。', 'Its results are in the scheduled task’s chat.'),
      },
    };
  }
  const basis = goal.outcomeBasis ? outcomeBasisLabel(goal.outcomeBasis, t) : null;
  if (goal.outcome === 'achieved' && goal.refutation !== null) {
    // RS3: the outcome stands as recorded, so the note says both.
    return {
      tone: 'warn',
      text: basis
        ? t(
            `目标结束时记为达成，${basis}；请求人事后标为没达成。原来的结论不变，但它不再算作成功的先例。`,
            `Recorded as achieved when it ended — ${basis.toLowerCase()}; its requester has marked it as not achieved since. The recorded outcome stays, but the goal no longer counts as a success to learn from.`,
          )
        : t(
            '目标结束时记为达成；请求人事后标为没达成。原来的结论不变，但它不再算作成功的先例。',
            'Recorded as achieved when it ended; its requester has marked it as not achieved since. The recorded outcome stays, but the goal no longer counts as a success to learn from.',
          ),
    };
  }
  if (goal.outcome === 'achieved') {
    return {
      tone: 'info',
      text: basis
        ? t(`目标已达成，${basis}。`, `Achieved — ${basis.toLowerCase()}.`)
        : t('目标已达成。', 'Achieved.'),
    };
  }
  return {
    tone: 'warn',
    text: basis
      ? t(`目标按未达成结束，${basis}。`, `Ended as not achieved — ${basis.toLowerCase()}.`)
      : t('目标按未达成结束。', 'Ended as not achieved.'),
  };
}

/** What one unresolved action still needs, and — when its step declared one — where the
 *  platform's own check of it stands. `paused`: the goal is paused or held, so no check runs
 *  (GO3d: a pending check waits for the goal to go on). */
/** The line under an unresolved action's check sentence naming the platform check's last error —
 *  none where that sentence already says what the code means: `never_seen_present` there is the
 *  runner not asking the gate at all, which the acceptance-check label would contradict (#799 UX
 *  P2-2). */
export function unresolvedCheckErrorText(
  action: UnresolvedGoalActionWire,
  t: Translate,
): string | null {
  const code = action.platformCheck?.lastError;
  if (!code || code === 'never_seen_present') return null;
  return checkErrorLabel(code, t);
}

export function unresolvedActionText(
  action: UnresolvedGoalActionWire,
  paused: boolean,
  t: Translate,
): { readonly needs: string; readonly check: string } {
  const needs =
    action.needs === 'finding'
      ? t(
          '要有人去目标系统核对：它生效了吗？',
          'Someone has to check the target system: did it take effect?',
        )
      : t(
          '已核对为没有生效：要决定重新执行，或者改计划。',
          'Found not to have taken effect: decide to run it again, or change the plan.',
        );
  const check = action.platformCheck;
  if (check === null) {
    return {
      needs,
      check: t(
        '这一步没有为它声明平台核对，只能由人核对。删除这类动作也能交给平台核对：在这一步加一条核对声明，用门查“不存在”的调用；计划里还要有同一个调用的“不存在”验收检查，平台在动作之前用它看到过它在，之后门回答不在才算生效。',
        'This step declared no platform check for it, so only a person can check it. A removal can be checked by the platform too: give this step a reconcile declaration that asks the gate whether the thing is gone, and give the plan an absence check with the same call. The platform looks with that check before the action, and the gate answering "not there" counts as the action having taken effect only if that look saw the thing there.',
      ),
    };
  }
  switch (check.status) {
    case 'pending':
      return {
        needs,
        check: paused
          ? t('核对已暂停，继续后再核对。', 'Checking is paused; it resumes when the goal goes on.')
          : t(
              `平台核对中（已试 ${check.attempts} 次）；核对出结果会自己记下，不用人做。`,
              `The platform is checking (${check.attempts} attempt(s) so far); a result is recorded on its own.`,
            ),
      };
    case 'seen':
      return { needs, check: t('平台已看到效果。', 'The platform saw the effect.') };
    case 'not_seen':
      return {
        needs,
        check: t(
          '平台没看到效果：要有人核对后记下结果，平台不会自己重新执行。',
          'The platform did not see the effect: a person records what they find; it never runs again on its own.',
        ),
      };
    case 'unavailable':
      return {
        needs,
        check:
          check.lastError === 'never_seen_present'
            ? t(
                '平台核对不了：动作之前平台没有看到过它在，就算门回答它不在，也证明不了是这个动作删掉的，所以平台没有去问门。要有人核对后记下结果。',
                'The platform could not check: it never saw the thing there before the action, so even the gate answering that it is not there would not show this action removed it, and the platform did not ask the gate. A person records what they find.',
              )
            : t(
                '平台核对不了（观察被拒绝或一直没有答复）：要有人核对后记下结果。',
                'The platform could not check (the observation was refused or never answered): a person records what they find.',
              ),
      };
    case 'preempted':
      return { needs, check: t('已由人核对。', 'A person recorded a finding first.') };
  }
}

const ACTION_FAILURE: Readonly<Record<ActionRequestFailureKind, readonly [string, string]>> = {
  not_delivered: ['没有送达，没执行', 'Not delivered — nothing ran'],
  refused: ['被拒绝', 'Refused'],
  outcome_unknown: ['结果不明', 'Outcome unknown'],
};

/** How an action of a step failed (`StepActionWire.failureKind`). */
export function actionFailureLabel(kind: ActionRequestFailureKind, t: Translate): string {
  const [zh, en] = ACTION_FAILURE[kind];
  return t(zh, en);
}

/** Legacy 513: why a step's action was refused or not delivered, by its code
 *  (`StepActionWire.failureCode`) — the reason's text stays with the request (its approval page). */
const ACTION_FAILURE_CODE: Readonly<Record<ActionFailureCode, readonly [string, string]>> = {
  gate_unreachable: ['连不上门', 'The gate could not be reached'],
  gate_token_unavailable: [
    '平台没有调用这个门的凭证',
    'The platform holds no token to call this gate',
  ],
  connection_secret_missing: [
    '这个门还没有连接密钥，所有者可以在门的详情里签发',
    'The gate has no connection secret yet; an owner can issue one on the gate’s page',
  ],
  gate_not_found: ['门的地址上没有这个门', 'No gate answered at its address'],
  apply_not_received: ['门上没有它执行过的记录', 'The gate has no record of running it'],
  operation_disabled: [
    '这个动作被平台停用了，或者工作区已经断开这个系统',
    'The action is disabled on the platform, or the workspace disconnected the system',
  ],
  operation_definition_unavailable: ['没有批准过的定义', 'No approved definition'],
  // Legacy 700: the usual case since legacy 413 is a gate connected at http:// to the public
  // internet — the step has only the code, so the remedy for that case is said here.
  target_refused: [
    '门的地址不是平台允许调用的目标，调用没有发出。最常见的是门的地址用 http:// 连公网：工作区所有者要在「系统与授权」用门的 https:// 地址重新接入它',
    'The gate’s address is not a target the platform calls, so nothing was sent. Most often it uses http:// to the public internet: a workspace owner connects the gate again at its https:// address under Systems & access',
  ],
  redirect_refused: [
    '门要求跳转到别处，平台不跟随',
    'The gate answered with a redirect the platform does not follow',
  ],
  unauthorized: ['门不接受平台的身份', 'The gate did not accept the platform’s credentials'],
  operation_not_found: ['门上没有这个动作', 'The gate has no such action'],
  invalid_params: ['门认为参数不对', 'The gate found the parameters invalid'],
  invalid_operation_schema: ['动作的参数定义无效', 'The action’s parameter schema is invalid'],
  operation_definition_mismatch: [
    '门运行的定义和批准的不一样',
    'The gate runs another definition than the approved one',
  ],
  operation_refused: ['门拒绝了这次调用', 'The gate refused the call'],
  credential_unavailable: [
    '门上没有这次调用可用的凭证：按成员连接账户的门，是请求人还没有在「系统与授权」里「录入我的凭证」',
    'The gate holds no credential for this call: on a gate where members connect their own account, the requester has not used “Enter my credential” in Systems & access yet',
  ],
};

/** Why a step's action was refused or not delivered, as a sentence. */
export function actionFailureCodeText(code: ActionFailureCode, t: Translate): string {
  const [zh, en] = ACTION_FAILURE_CODE[code];
  return t(zh, en);
}

const RECONCILIATION: Readonly<Record<ActionRequestReconciliation, readonly [string, string]>> = {
  effect_seen: ['核对：已生效', 'Checked: took effect'],
  effect_absent: ['核对：未见效果', 'Checked: no effect found'],
};

/** What a check found about an action whose outcome was unknown (`reconciliation`). */
export function reconciliationLabel(finding: ActionRequestReconciliation, t: Translate): string {
  const [zh, en] = RECONCILIATION[finding];
  return t(zh, en);
}
