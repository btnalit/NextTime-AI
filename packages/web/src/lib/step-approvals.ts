import { type ApprovalPlanStep, DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS } from '@nexttime/shared';
import type {
  GoalDetailWire,
  PreviousStepApprovalWire,
  StepApprovalActionWire,
  StepApprovalFollowingWire,
  StepApprovalPersonWire,
  StepApprovalPromptAuthor,
  StepApprovalWire,
  StepRunWire,
} from '@nexttime/shared';
import { excerpt, formatDateTime, formatRelative, shortId } from './format.js';
import { durationText } from './goals.js';
import type { Translate } from './i18n.js';

/**
 * lib/step-approvals (GO19a-2, docs/procedure-steps-in-goals-design-2026-12-22.md §8.3, §8.4, §14):
 * a checkpoint of a goal in words. A checkpoint decides whether a plan goes on; it approves no
 * action, so a person here agrees or disagrees and the checkpoint passes or does not — 「批准」 and
 * 「拒绝」 are an action's words (UX seat on #1959).
 */

/** A person a checkpoint names: their name, or the short id of one without. */
export function personName(person: StepApprovalPersonWire): string {
  return person.displayName ?? shortId(person.id);
}

/** The question on one line, for a row: its own line breaks are no hidden characters to point out. */
export function promptLine(prompt: string): string | undefined {
  return excerpt(oneLine(prompt), 120);
}

function oneLine(prompt: string): string {
  return prompt.trim().replace(/\s*\n\s*/g, ' ');
}

/** Whether {@link promptLine} leaves the end of the question out. */
export function promptGoesOn(prompt: string): boolean {
  return promptLine(prompt) !== wholeLine(prompt);
}

/** The question as {@link promptLine} shows it, not cut. */
function wholeLine(prompt: string): string {
  return excerpt(oneLine(prompt), Number.POSITIVE_INFINITY) ?? '';
}

/** A question before and after a change, each on one line. Where the change is past what the line
 *  shows, both start shortly before it: the same words twice would read as nothing changed. */
export function promptChange(before: string, after: string): readonly [string, string] {
  const lines = [promptLine(before) ?? '', promptLine(after) ?? ''] as const;
  if (lines[0] !== lines[1]) return lines;
  // As shown: a character that cannot be seen takes several places here, and must not push the change
  // out of the line.
  const [was, is] = [Array.from(wholeLine(before)), Array.from(wholeLine(after))];
  const at = was.findIndex((char, index) => char !== is[index]);
  const from = Math.max((at === -1 ? was.length : at) - 20, 0);
  const rest = (chars: readonly string[]) => `…${excerpt(chars.slice(from).join(''), 120) ?? ''}`;
  return [rest(was), rest(is)];
}

/** Who decides it, as part of a sentence. */
export function approverPhrase(
  approval: Pick<StepApprovalWire, 'approver' | 'requester'>,
  readerId: string | null,
  t: Translate,
): string {
  const { approver, requester } = approval;
  const own = requester.id === readerId;
  if (approver.kind === 'requester') {
    return own
      ? t('你（目标的请求人）', 'you, the goal’s requester')
      : t(`请求人 ${personName(requester)}`, `its requester, ${personName(requester)}`);
  }
  return gateApproverPhrase(
    approver.gatekeeperName ?? shortId(approver.gatekeeperId),
    approver.requesterMayDecide,
    t,
    requesterWords(own),
  );
}

/** The requester, in a sentence they read themselves (`own`) or someone else does. */
function requesterWords(own: boolean): readonly [string, string] {
  return own ? ['你', 'you'] : ['请求人', 'the requester'];
}

/** `requesterMayDecide` lifts the rule that the requester is not asked; it gives no right on the
 *  gate, so a requester without one is told they still need it (UX seat on #1970). */
function gateApproverPhrase(
  gate: string,
  requesterMayDecide: boolean,
  t: Translate,
  [zh, en]: readonly [string, string],
): string {
  return requesterMayDecide
    ? t(
        `能审批门「${gate}」动作的人（${zh}有这个权限的话也算）`,
        `anyone who may approve actions on gate “${gate}” (${en} too, with that right)`,
      )
    : t(
        `${zh}以外、能审批门「${gate}」动作的人`,
        `anyone but ${en} who may approve actions on gate “${gate}”`,
      );
}

/** Who decides a checkpoint, as the plan has it — `toRequester`: said to the goal's requester. */
export function planApproverPhrase(
  approver: ApprovalPlanStep['approver'],
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
  toRequester = false,
): string {
  const requester = requesterWords(toRequester);
  if (approver.kind === 'requester') return t(requester[0], requester[1]);
  return gateApproverPhrase(
    gateNames.get(approver.gatekeeperId) ?? shortId(approver.gatekeeperId),
    approver.requesterMayDecide === true,
    t,
    requester,
  );
}

/** How long a checkpoint waits at most. */
export function planWaitText(step: Pick<ApprovalPlanStep, 'timeoutSeconds'>, t: Translate): string {
  return durationText(step.timeoutSeconds ?? DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS, t);
}

/** A checkpoint of a plan its requester is about to confirm or to send, on one line: what it asks,
 *  who decides and how long it waits. */
export function planCheckpointSentence(
  step: ApprovalPlanStep,
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
): string {
  const who = planApproverPhrase(step.approver, gateNames, t, true);
  const wait = planWaitText(step, t);
  const prompt = promptLine(step.prompt) ?? '';
  return t(
    `检查点 ${step.key} 会问「${prompt}」，由${who}决定，最多等 ${wait}`,
    `Checkpoint ${step.key} asks “${prompt}”, decided by ${who}, within ${wait}`,
  );
}

const PROMPT_AUTHOR: Readonly<Record<StepApprovalPromptAuthor, readonly [string, string]>> = {
  requester: ['问题由请求人写', 'Written by the requester'],
  entry_agent: ['问题由智能体写', 'Written by the agent'],
  planner: ['问题由目标规划器写', 'Written by the goal planner'],
};

/** Who wrote the question: an agent's words read otherwise than the requester's own. */
export function promptAuthorText(author: StepApprovalPromptAuthor, t: Translate): string {
  const [zh, en] = PROMPT_AUTHOR[author];
  return t(zh, en);
}

function when(iso: string, t: Translate): string {
  const at = formatDateTime(iso);
  const ago = formatRelative(iso, t);
  return t(`${at}（${ago}）`, `${at} (${ago})`);
}

/** How long it still waits, as a few words: 「3 小时后到期」. */
export function expiresInText(expiresAt: string, t: Translate, now: number = Date.now()): string {
  const left = new Date(expiresAt).getTime() - now;
  if (left <= 0) return t('已到期', 'its time ran out');
  // `formatRelative` says 「刚刚」 of anything within a minute, also of what is still to come.
  if (left <= 60_000) return t('马上到期', 'about to run out');
  const relative = formatRelative(expiresAt, t, now);
  // 「明天 14:30 到期」, 「3 小时后到期」.
  return t(`${relative}${/\d$/.test(relative) ? ' ' : ''}到期`, `runs out ${relative}`);
}

/** Until when it waits. */
export function expiryText(expiresAt: string, t: Translate): string {
  const at = formatDateTime(expiresAt);
  const left = expiresInText(expiresAt, t);
  return t(`${at}（${left}）`, `${at} (${left})`);
}

/** What came of it and who said so — `null` while it waits. The reason of a no is shown apart: it
 *  is a person's own words. */
export function outcomeSentence(
  approval: PreviousStepApprovalWire,
  readerId: string | null,
  t: Translate,
): string | null {
  const { status, decidedBy, settledAt } = approval;
  const at = settledAt === null ? '' : when(settledAt, t);
  // A name of any script is set off from the Chinese after it.
  const who =
    decidedBy === null
      ? t('有人', 'Someone')
      : decidedBy.id === readerId
        ? t('你', 'You')
        : t(`${personName(decidedBy)} `, personName(decidedBy));
  switch (status) {
    case 'pending':
      return null;
    case 'approved':
      return t(`${who}同意继续 · ${at}`, `${who} agreed to go on · ${at}`);
    case 'rejected':
      return t(`${who}不同意继续 · ${at}`, `${who} disagreed with going on · ${at}`);
    case 'expired':
      return t(`到期没有人决定 · ${at}`, `Nobody decided in time · ${at}`);
    case 'withdrawn':
      return t(
        `步骤被取消或被修订替换，不再需要决定 · ${at}`,
        `The step was cancelled or replaced by a revision, so there is nothing left to decide · ${at}`,
      );
  }
}

/** The checkpoints of `detail` its reader may decide now, in the plan's order — with `alsoId`, one
 *  they are in the middle of answering, whatever became of it. */
export function checkpointsToDecide(
  detail: GoalDetailWire,
  alsoId: string | null = null,
): StepApprovalWire[] {
  const order = new Map(detail.planRevision.plan.steps.map((step, index) => [step.key, index]));
  return detail.steps
    .filter(
      ({ approval, supersededInRevision }) =>
        approval &&
        ((supersededInRevision === null && approval.mayDecide) || approval.id === alsoId),
    )
    .sort((a, b) => (order.get(a.stepKey) ?? 0) - (order.get(b.stepKey) ?? 0))
    .flatMap((step) => (step.approval ? [step.approval] : []));
}

/** The checkpoints of `detail` that wait for someone other than its reader, the first to run out
 *  first, as everywhere else they are listed. */
export function checkpointsOfOthers(detail: GoalDetailWire): readonly StepApprovalWire[] {
  return soonestFirst(
    detail.steps
      .flatMap(({ approval, supersededInRevision }) =>
        approval && supersededInRevision === null ? [approval] : [],
      )
      .filter((approval) => approval.status === 'pending' && !approval.mayDecide),
  );
}

/** Whom a checkpoint waits for: 「检查点在等…决定」, with `stepKey` naming which one. */
export function checkpointWaitText(
  approval: Pick<StepApprovalWire, 'approver' | 'requester'>,
  readerId: string | null,
  t: Translate,
  stepKey?: string,
): string {
  const phrase = approverPhrase(approval, readerId, t);
  // A name of any script is set off from the Chinese after it.
  const named = approval.approver.kind === 'requester' && approval.requester.id !== readerId;
  const who = named ? t(`${phrase} `, `${phrase},`) : phrase;
  return stepKey === undefined
    ? t(`检查点在等${who}决定`, `A checkpoint waits for ${who} to decide`)
    : t(`检查点「${stepKey}」在等${who}决定`, `Checkpoint “${stepKey}” waits for ${who} to decide`);
}

/** Nobody may decide it any more (`deciderCount` 0): what that means, and the ways on. */
export function nobodyDecidesText(
  approval: Pick<StepApprovalWire, 'approver' | 'requester'>,
  readerId: string | null,
  t: Translate,
): string {
  if (approval.approver.kind === 'requester') {
    return t(
      '请求人现在是停用状态，没有人能决定它：到期后目标会停下来。',
      'The requester is disabled now, so nobody can decide it: the goal stops once its time runs out.',
    );
  }
  const [zh, en] =
    approval.requester.id === readerId
      ? ['或者先暂停目标', 'pause the goal']
      : ['或者由请求人先暂停目标', 'have the requester pause the goal'];
  return t(
    `现在没有这样的人，到期后目标会停下来。工作区所有者可以给一位成员这个权限，${zh}，再在「修订计划…」里改掉或移除这个检查点。`,
    `There is nobody like that now, so the goal stops once its time runs out. A workspace owner can give a member that right; or ${en}, then change or remove the checkpoint under “Revise plan…”.`,
  );
}

/** By goal, the reader's own checkpoint that waits for someone else and runs out first
 *  (`list_step_approvals{view: 'requested'}`). */
export function goalsWaitingOnOthers(
  requested: readonly StepApprovalWire[],
): ReadonlyMap<string, StepApprovalWire> {
  const byGoal = new Map<string, StepApprovalWire>();
  for (const row of soonestFirst(requested)) {
    if (row.status !== 'pending' || row.mayDecide || row.goalRunId === null) continue;
    if (!byGoal.has(row.goalRunId)) byGoal.set(row.goalRunId, row);
  }
  return byGoal;
}

/** The checkpoints whose time runs out first come first. */
export function soonestFirst(rows: readonly StepApprovalWire[]): readonly StepApprovalWire[] {
  return [...rows].sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
}

/** Whether `run` is a checkpoint that did not pass and can be asked again (`resume_goal`'s
 *  `retrySteps`). */
export function canBeAskedAgain(run: StepRunWire): boolean {
  return (
    run.kind === 'approval' &&
    run.supersededInRevision === null &&
    run.status === 'failed' &&
    run.failureCategory === 'not_approved'
  );
}

/** An action behind a checkpoint, by name: 「restart（cert-gate）」, with its step where given. */
export function followingActionName(
  action: Pick<StepApprovalActionWire, 'gatekeeperId' | 'gatekeeperName' | 'operationName'>,
  t: Translate,
  stepKey?: string,
): string {
  const gate = action.gatekeeperName ?? shortId(action.gatekeeperId);
  const [zh, en] = stepKey === undefined ? ['', ''] : [`，步骤 ${stepKey}`, `, step ${stepKey}`];
  return t(`${action.operationName}（${gate}${zh}）`, `${action.operationName} (${gate}${en})`);
}

/** GO19b: where a value an action behind a checkpoint takes from an earlier step comes from, and
 *  whether who answers sees it. */
export function followingBindingText(
  { to, from, path, value }: StepApprovalActionWire['bindings'][number],
  t: Translate,
): string {
  const source = [
    `参数 ${to} 取自步骤 ${from} 交回的 ${path}`,
    `Parameter ${to} is ${path} of what step ${from} hands back`,
  ] as const;
  switch (value) {
    case 'known':
      return t(source[0], source[1]);
    case 'later':
      return t(
        `${source[0]}：执行时才知道，现在看不到`,
        `${source[1]}: known only when it runs, so you cannot see it now`,
      );
    case 'unavailable':
      return t(
        `${source[0]}：那里取不到，这一步不会开始`,
        `${source[1]}: there is nothing to take, so this step would not start`,
      );
    case 'unread':
      return t(
        `${source[0]}：这个检查点后面要取的值太多，这里没有读，不知道取不取得到`,
        `${source[1]}: too many values are taken behind this checkpoint, so this one was not read and may be missing`,
      );
  }
}

/** A line about what agreeing at a checkpoint does; one with a `tone` stands out. */
export interface AgreeingLine {
  readonly key:
    | 'unasked'
    | 'unasked_later'
    | 'elsewhere'
    | 'would_not_start'
    | 'approval'
    | 'otherwise';
  readonly text: string;
  readonly tone?: 'warn';
}

/**
 * GO19b (design §8.4, §14): what agreeing does to the actions behind the checkpoint, each kind in one
 * line — first those nobody is asked about again, for which this answer is the last word: the ones
 * that run at once, then the ones other steps come before. Of actions the card does not describe it
 * says that it does not say. An answer approves no action (I-G12); where the card lists none that is
 * asked about, that is said of whatever comes later in the plan.
 */
export function agreeingLines(
  following: StepApprovalFollowingWire | null,
  t: Translate,
): readonly AgreeingLine[] {
  const actions = following?.actions ?? [];
  const elsewhere = following?.elsewhere ?? 0;
  const names = actions.map((action) => followingActionName(action, (zh) => zh));
  /** Two steps that call the same action are told apart by their keys. */
  const called = (action: StepApprovalActionWire, name: Translate): string => {
    const own = followingActionName(action, (zh) => zh);
    const twice = names.filter((other) => other === own).length > 1;
    return followingActionName(action, name, twice ? action.stepKey : undefined);
  };
  const named = (
    asks: StepApprovalActionWire['asks'],
    afterOthers?: boolean,
  ): readonly [string, string, number] => {
    const own = actions.filter(
      (action) =>
        action.asks === asks && (afterOthers === undefined || action.afterOthers === afterOthers),
    );
    return [
      own.map((action) => `「${called(action, (zh) => zh)}」`).join('、'),
      own.map((action) => `“${called(action, (_zh, en) => en)}”`).join(', '),
      own.length,
    ];
  };
  const [unaskedZh, unaskedEn, unasked] = named('nobody', false);
  const [laterZh, laterEn, later] = named('nobody', true);
  const [approvalZh, approvalEn, approval] = named('approval');
  const [stoppedZh, stoppedEn, stopped] = named('would_not_start');
  return [
    ...(unasked > 0
      ? [
          {
            key: 'unasked' as const,
            tone: 'warn' as const,
            text: t(
              `${unaskedZh}按现在的规则不需要审批：同意之后会直接执行，不再问人`,
              `${unaskedEn} ${unasked === 1 ? 'needs' : 'need'} no approval by the rules in force now: once you agree, ${unasked === 1 ? 'it runs' : 'they run'} and nobody is asked again`,
            ),
          },
        ]
      : []),
    ...(later > 0
      ? [
          {
            key: 'unasked_later' as const,
            tone: 'warn' as const,
            text: t(
              `${laterZh}按现在的规则${unasked > 0 ? '也' : ''}不需要审批：同意之后，计划走到那一步就直接执行，不再问人`,
              `${laterEn} ${later === 1 ? 'needs' : 'need'} no approval by the rules in force now${unasked > 0 ? ' either' : ''}: once you agree, ${later === 1 ? 'it runs' : 'they run'} when the plan gets there, and nobody is asked again`,
            ),
          },
        ]
      : []),
    ...(elsewhere > 0
      ? [
          {
            key: 'elsewhere' as const,
            text: t(
              `${actions.length > 0 ? '另有' : '后面有'} ${elsewhere} 个动作在你不能审批的门上，执行前还问不问人，这里不写`,
              `${elsewhere} ${actions.length > 0 ? 'more ' : ''}${elsewhere === 1 ? 'action is' : 'actions are'} on gates whose actions you may not approve; whether anybody is asked before ${elsewhere === 1 ? 'it runs' : 'they run'} is not said here`,
            ),
          },
        ]
      : []),
    ...(stopped > 0
      ? [
          {
            key: 'would_not_start' as const,
            text: t(
              `${stoppedZh}按现在的情况不会开始：目标会停在那一步等人处理`,
              `${stoppedEn} would not start as things are: the goal would pause at that step for a person`,
            ),
          },
        ]
      : []),
    approval > 0
      ? {
          key: 'approval' as const,
          text: t(
            `同意只让计划往下走，不批准任何动作：${approvalZh}执行时还要单独审批`,
            `Agreeing only lets the plan go on and approves no action: ${approvalEn} still ${approval === 1 ? 'needs its own approval' : 'need their own approval'} when the plan gets there`,
          ),
        }
      : {
          key: 'otherwise' as const,
          text: t(
            '同意只让计划往下走，不批准任何动作；后面的动作要不要审批，按审批规则决定',
            'Agreeing only lets the plan go on and approves no action; the approval rules decide which of the later actions need approval',
          ),
        },
  ];
}
