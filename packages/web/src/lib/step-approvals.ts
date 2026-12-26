import type {
  GoalDetailWire,
  PreviousStepApprovalWire,
  StepApprovalPersonWire,
  StepApprovalPromptAuthor,
  StepApprovalWire,
  StepRunWire,
} from '@nexttime/shared';
import { excerpt, formatDateTime, formatRelative, shortId } from './format.js';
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
  return excerpt(prompt.trim().replace(/\s*\n\s*/g, ' '), 120);
}

/** Who decides it, as part of a sentence. */
export function approverPhrase(
  approval: Pick<StepApprovalWire, 'approver' | 'requester'>,
  readerId: string | null,
  t: Translate,
): string {
  const { approver, requester } = approval;
  if (approver.kind === 'requester') {
    return requester.id === readerId
      ? t('你（目标的请求人）', 'you, the goal’s requester')
      : t(`请求人 ${personName(requester)}`, `its requester, ${personName(requester)}`);
  }
  const gate = approver.gatekeeperName ?? shortId(approver.gatekeeperId);
  return approver.requesterMayDecide
    ? t(
        `能审批门「${gate}」动作的人（请求人也可以）`,
        `anyone who may approve actions on gate “${gate}”, the requester included`,
      )
    : t(
        `请求人以外、能审批门「${gate}」动作的人`,
        `anyone but the requester who may approve actions on gate “${gate}”`,
      );
}

const PROMPT_AUTHOR: Readonly<Record<StepApprovalPromptAuthor, readonly [string, string]>> = {
  requester: ['问题由请求人写', 'Written by the requester'],
  entry_agent: ['问题由入口智能体写', 'Written by the entry agent'],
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
