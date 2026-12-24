import type {
  GoalDetailWire,
  PlanRevisionSummaryWire,
  PlannerRevisionClassReasonWire,
  PlannerRevisionMajorReason,
  PlanningRoundOutcomeReason,
  PlanningRoundWire,
} from '@nexttime/shared';
import { actionLabel } from './capability-labels.js';
import { shortId } from './format.js';
import type { GoalViewer } from './goal-actions.js';
import type { Translate } from './i18n.js';

/**
 * lib/goal-planner (S11 GO9a): what the goal page shows of a run's goal planner — the leave its
 * requester gave it, its rounds, and the revision it proposed that waits for them
 * (`decide_plan_revision`). The kernel decides every part of it again (`application/goal/
 * decide.ts`); this only keeps the console from offering a decision its reader would be refused.
 */

/** The planner's proposal the requester may decide now: proposed by the planner, still
 *  `proposed`, based on the revision in force, on a paused run (UX P2-5 on #864: only a pause
 *  waits for it). At most one (a new round opens only once none waits); `null` when there is
 *  none. */
export function pendingPlannerProposal(goal: GoalDetailWire): PlanRevisionSummaryWire | null {
  if (goal.status !== 'paused') return null;
  return (
    goal.revisions.find(
      (revision) =>
        revision.proposer === 'planner' &&
        revision.status === 'proposed' &&
        revision.basedOnRevision === goal.currentRevision,
    ) ?? null
  );
}

/** The round running now, if any (at most one per run). */
export function runningPlanningRound(goal: GoalDetailWire): PlanningRoundWire | null {
  return goal.planningRounds.find((round) => round.status === 'running') ?? null;
}

/** Whether the reader decides the planner's proposal: only the requester, only while the run is
 *  paused (the kernel's rule — the planner acts for them, so nobody else puts its plan in force). */
export function mayDecidePlannerProposal(goal: GoalDetailWire, viewer: GoalViewer): boolean {
  return (
    viewer.principalId !== null &&
    viewer.principalId === goal.onBehalfOf &&
    goal.status === 'paused'
  );
}

const OUTCOME: Readonly<Record<PlanningRoundOutcomeReason, readonly [string, string]>> = {
  revision_budget_exhausted: [
    '这个目标的修订次数已经用完，规划器不再提修订。',
    'The goal has used every revision its budget allows, so the planner proposes none.',
  ],
  token_budget_exhausted: [
    '目标剩下的 token 不够规划器跑一轮。',
    'What is left of the goal’s tokens is too little for a planner round.',
  ],
  planner_unavailable: [
    '工作区现在没有可用的目标规划器（所有者停用了它的 Worker 定义）。',
    'The workspace has no goal planner to run now (a workspace owner deprecated its Worker definition).',
  ],
  requester_cannot_start: [
    '请求人现在不能启动 Worker（账号停用、角色不允许、评测封存或当日额度用完），规划器没能开始。',
    'The requester cannot start a Worker now (disabled, a role that does not, the evaluation seal or a daily quota), so the planner could not start.',
  ],
  task_failed: [
    '规划器的任务没有交回可用的结果。',
    'The planner’s task ended without a usable result.',
  ],
  invalid_revision: [
    '规划器提的修订没通过平台的复查，没有留下。',
    'What the planner proposed did not pass the platform’s checks, so it was not kept.',
  ],
  run_left_pause: [
    '目标已经不在这次暂停里（继续、结束、取消或被所有者锁定），这一轮作废。',
    'The goal left the pause this round was for (resumed, ended, cancelled or held by an owner), so the round was dropped.',
  ],
  run_not_running: [
    '目标已经不在运行（被暂停、锁定或取消），这一轮作废。',
    'The goal stopped running (paused, held or cancelled), so the round was dropped.',
  ],
  step_keeps_failing: [
    '平台已经替你改过这一步两次，它还是失败；这次不再自动换路，等你决定。',
    'The platform already changed this step twice for you and it still fails, so it does not try another way on its own this time: it waits for your decision.',
  ],
  plan_revised: [
    '计划已经换成另一个版本，这一轮作废。',
    'Another revision was put in force, so the round was dropped.',
  ],
};

/** What the planner-round helpers read of a goal. */
type RoundsOfGoal = Pick<GoalDetailWire, 'planningRounds' | 'budget'>;

/** S11 GO10 (UX P2-1 on #870): whether `round` was recorded `revision_budget_exhausted` because
 *  the planner rounds ran out, not the plan revisions. The kernel checks the rounds first: a round
 *  that started no planner, opened once as many rounds before it as `maxRevisions` allows had
 *  started one. */
export function plannerRoundsRanOut(goal: RoundsOfGoal, round: PlanningRoundWire): boolean {
  return plannerRoundsBefore(goal, round) !== null;
}

/** The planner rounds run before `round` when they had run out by it ({@link
 *  plannerRoundsRanOut}); `null` otherwise. */
function plannerRoundsBefore(goal: RoundsOfGoal, round: PlanningRoundWire): number | null {
  if (round.outcomeReason !== 'revision_budget_exhausted' || round.taskId !== null) return null;
  const index = goal.planningRounds.findIndex((candidate) => candidate.id === round.id);
  const before = goal.planningRounds
    .slice(0, index < 0 ? goal.planningRounds.length : index)
    .filter((candidate) => candidate.taskId !== null).length;
  return before >= goal.budget.maxRevisions ? before : null;
}

/** S11 GO10 (coordinator on #870): "规划器轮数已用完（x/上限）" for a round the planner rounds
 *  running out stopped — the same words on the planner card and atop the page; `null` for any
 *  other round. */
export function plannerRoundsUsedUpText(
  goal: RoundsOfGoal,
  round: PlanningRoundWire,
  t: Translate,
): string | null {
  const before = plannerRoundsBefore(goal, round);
  if (before === null) return null;
  return t(
    `规划器轮数已用完（${before}/${goal.budget.maxRevisions}）`,
    `The planner rounds are used up (${before}/${goal.budget.maxRevisions})`,
  );
}

/** Why a round ended the way it did, in a sentence — `null` for a round that has no reason (one
 *  running, one that proposed, one that found nothing to change). Given its `goal`, a round the
 *  planner rounds running out stopped says so, with the count (UX P2-1 on #870), not that the
 *  revisions ran out. */
export function planningOutcomeText(
  round: PlanningRoundWire,
  t: Translate,
  goal?: RoundsOfGoal,
): string | null {
  if (round.outcomeReason === null) return null;
  const usedUp = goal ? plannerRoundsUsedUpText(goal, round, t) : null;
  if (usedUp)
    return t(`${usedUp}，这一轮没有运行规划器。`, `${usedUp}, so this round ran no planner.`);
  const entry = OUTCOME[round.outcomeReason];
  return t(entry[0], entry[1]);
}

const MAJOR_REASON: Readonly<Record<PlannerRevisionMajorReason, readonly [string, string]>> = {
  approval_step_changed: [
    '改了、去掉了或绕开了一个检查点',
    'It changes, drops or goes around a checkpoint',
  ],
  deliverable_changed: [
    '改了或去掉了目标最后交付的结果',
    'It changes or drops the result the goal delivers',
  ],
  goal_acceptance_changed: ['改了目标的验收', 'It changes what the goal is accepted on'],
  step_acceptance_changed: ['去掉或放宽了一步的验收', 'It drops or loosens a check of a step'],
  execution_step: [
    '新增或改动的步骤能执行动作，或能让别的 Worker 替它做事',
    'A step it adds or changes can act or start Workers of its own',
  ],
  gate_added: [
    '新增或改动的步骤用到了原来这一步没有的 gate，哪怕只是读取',
    'A step it adds or changes reaches a gate the step did not, even only to read',
  ],
  admission_blocked: [
    '新增或改动的步骤要有人批准才能开始',
    'A step it adds or changes would need a person before it starts',
  ],
  stops_live_work: ['会停下还在运行的工作', 'It would stop work that is still running'],
  unresolvable: [
    '平台判断不了新增或改动的步骤能做什么',
    'The platform could not work out what a step it adds or changes could do',
  ],
};

/** S11 GO9b: why the platform left a planner revision for the requester to decide, one line per
 *  reason, naming the step a reason is about and (UX P2-1 on #866) what in it the reason is: the
 *  execute-class capabilities its Worker would get, the gates it newly reaches (by name where
 *  read). */
export function majorReasonTexts(
  reasons: readonly PlannerRevisionClassReasonWire[],
  t: Translate,
  gateNames: ReadonlyMap<string, string> = new Map(),
): readonly string[] {
  return reasons.map((reason) => {
    const entry = MAJOR_REASON[reason.code];
    const text = t(entry[0], entry[1]);
    const details: string[] = [];
    if (reason.stepKey !== null)
      details.push(t(`步骤 ${reason.stepKey}`, `step ${reason.stepKey}`));
    if (reason.capabilities && reason.capabilities.length > 0)
      details.push(
        t(
          `执行类能力：${reason.capabilities.map((name) => actionLabel(name, t)).join('、')}`,
          `execute-class capabilities: ${reason.capabilities.map((name) => actionLabel(name, t)).join(', ')}`,
        ),
      );
    if (reason.gates && reason.gates.length > 0) {
      const names = reason.gates.map((id) => gateNames.get(id) ?? shortId(id));
      details.push(t(`gate：${names.join('、')}`, `gates: ${names.join(', ')}`));
    }
    return details.length === 0
      ? text
      : t(`${text}（${details.join('；')}）`, `${text} (${details.join('; ')})`);
  });
}

/** UX P2-1 on #866: the reasons of a major revision that are about `stepKey`, for the step's own
 *  definition to say what in it made the revision major. */
export function stepMajorReasons(
  reasons: readonly PlannerRevisionClassReasonWire[],
  stepKey: string,
): readonly PlannerRevisionClassReasonWire[] {
  return reasons.filter((reason) => reason.stepKey === stepKey);
}

/** UX P2-2 on #866: the round whose revision the platform adopted for the requester and that is
 *  the plan in force now — what they find changed when they come back. `null` once a later
 *  revision (theirs or the platform's) replaced it. */
export function adoptedRoundInForce(goal: GoalDetailWire): PlanningRoundWire | null {
  return (
    goal.planningRounds.find(
      (round) => round.status === 'applied' && round.revision === goal.currentRevision,
    ) ?? null
  );
}

/** S11 GO9b: the round that proposed `revision`, if a planning round did. */
export function roundOfRevision(goal: GoalDetailWire, revision: number): PlanningRoundWire | null {
  return goal.planningRounds.find((round) => round.revision === revision) ?? null;
}

/** UX P2-1 on #864: what a person's own resume, revision or cancel does to the planner's work —
 *  a proposal waiting is rejected (the planner proposes nothing more for that failure), a round
 *  running is dropped and its planning Task stopped. Empty when nothing of the planner's is in
 *  flight. */
export function plannerWorkDropped(goal: GoalDetailWire, t: Translate): string[] {
  const lines: string[] = [];
  const proposal = pendingPlannerProposal(goal);
  if (proposal) {
    // S11 GO10b: a proposal for a verification round the goal did not pass is for that round.
    lines.push(
      roundOfRevision(goal, proposal.revision)?.point === 'goal_acceptance'
        ? t(
            `规划器提的第 ${proposal.revision} 版修订会被拒绝，规划器不会再为这一轮验收提修订`,
            `The planner’s proposed v${proposal.revision} is rejected, and the planner proposes nothing more for this verification round`,
          )
        : t(
            `规划器提的第 ${proposal.revision} 版修订会被拒绝，规划器不会再为这次失败提修订`,
            `The planner’s proposed v${proposal.revision} is rejected, and the planner proposes nothing more for this failure`,
          ),
    );
  }
  if (runningPlanningRound(goal)) {
    lines.push(
      t(
        '正在进行的这一轮规划会作废，它的规划任务会停下',
        'The planning round under way is dropped, and its planning task stopped',
      ),
    );
  }
  return lines;
}

/** UX P2-2 on #864: the planner's last word on the pause the run is in, when it proposed nothing —
 *  the latest round, ended without a proposal, on the revision in force, while the run is paused.
 *  `null` otherwise (a round running or a proposal waiting say so themselves). */
export function currentPlanningConclusion(
  goal: Pick<GoalDetailWire, 'status' | 'currentRevision' | 'planningRounds' | 'steps'> &
    Partial<Pick<GoalDetailWire, 'acceptance'>>,
): PlanningRoundWire | null {
  if (goal.status !== 'paused') return null;
  const latest = goal.planningRounds.at(-1);
  if (!latest) return null;
  if (latest.status !== 'no_revision' && latest.status !== 'failed') return null;
  if (latest.basedOnRevision !== goal.currentRevision) return null;
  // S11 GO10b: the pause it answered is its verification round's, while that is still the goal's
  // latest (resuming verifies again, in a new round).
  if (latest.point === 'goal_acceptance') {
    return goal.acceptance?.rounds.at(-1)?.round === latest.acceptanceRound ? latest : null;
  }
  // The pause it answered: its step still failed on the attempt it planned for (a retry since, or a
  // later failure the planner did not get to, is another pause).
  const step = goal.steps.find((candidate) => candidate.id === latest.stepRunId);
  return step && step.status === 'failed' && step.attemptCount === latest.stepAttempt
    ? latest
    : null;
}

/** Whether the planner's card holds something to act on or read first — a round running, a
 *  proposal waiting, or a conclusion about this pause: the page shows it above the overview then,
 *  and below it otherwise (UX P3-7 on #864). */
export function plannerNeedsAttention(goal: GoalDetailWire): boolean {
  return (
    runningPlanningRound(goal) !== null ||
    pendingPlannerProposal(goal) !== null ||
    currentPlanningConclusion(goal) !== null
  );
}

/** UX P3-3 on #864: whether a settled round's `detail` is worth showing — the platform's own note
 *  on a planning Task that failed only repeats its outcome, in the kernel's words; so does its note
 *  on a budget used up (UX P2-1 on #870: the outcome and the budget card say it, with the count). */
export function showsRoundDetail(round: PlanningRoundWire): boolean {
  return (
    round.detail !== null &&
    !(
      round.status === 'failed' &&
      (round.outcomeReason === 'task_failed' || round.outcomeReason === 'revision_budget_exhausted')
    )
  );
}
