import { useCanOpen } from '../../hooks/useCanOpen.js';
import type { ActionRequestOriginFields } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';

export interface RequestOriginProps extends ActionRequestOriginFields {
  /** The reader may open the goal: its requester or the workspace owner (the kernel's
   *  `goalVisibleTo`, D-21). Anyone else reads its statement as text — never a link to a page that
   *  would answer "not found". */
  readonly opensGoal: boolean;
}

/**
 * components/approvals/RequestOrigin (legacy 1052, C-006 TR4b): under an approval's header, where
 * the request came from — 「来自目标「…」的步骤 key · 定时任务「…」」 — for an approver who may
 * not open the goal or its Task and would otherwise see only the parameters.
 *
 * The statement is the kernel's (`fromGoalStep.statement`): one line, credentials masked, cut at
 * `GOAL_STEP_STATEMENT_MAX_CHARS`; `statementTruncated` says something was left out, and the line
 * ends in `…` once either way (the kernel adds it only where it cut a line short, not where it kept
 * the first of several). The scheduled task opens for every approver: approving is operator+, and
 * operators see every scheduled task.
 */
export function RequestOrigin({ fromGoalStep, fromTrigger, opensGoal }: RequestOriginProps) {
  const t = useT();
  const canOpen = useCanOpen();
  if (!fromGoalStep && !fromTrigger) return null;

  let step = null;
  if (fromGoalStep) {
    const { goalRunId, statement, statementTruncated, stepKey } = fromGoalStep;
    const shown = statementTruncated && !statement.endsWith('…') ? `${statement}…` : statement;
    const quoted = t(`「${shown}」`, `“${shown}”`);
    const href = hrefs.goal(goalRunId);
    const goal =
      opensGoal && canOpen(href) !== false ? (
        <a href={href} data-testid="approval-from-goal">
          {quoted}
        </a>
      ) : (
        <span data-testid="approval-from-goal">{quoted}</span>
      );
    const key = (
      <span className="mono" data-testid="approval-from-step">
        {stepKey}
      </span>
    );
    step = t(
      <span>
        {'来自目标'}
        {goal}
        {'的步骤 '}
        {key}
      </span>,
      <span>
        {'From step '}
        {key}
        {' of the goal '}
        {goal}
      </span>,
    );
  }

  let trigger = null;
  if (fromTrigger) {
    const name = t(
      `定时任务「${fromTrigger.triggerName}」`,
      `the scheduled task “${fromTrigger.triggerName}”`,
    );
    const href = hrefs.trigger(fromTrigger.triggerId);
    trigger =
      canOpen(href) !== false ? (
        <a href={href} data-testid="approval-from-trigger">
          {name}
        </a>
      ) : (
        <span data-testid="approval-from-trigger">{name}</span>
      );
  }

  return (
    <div className="row-wrap text-3" data-testid="approval-origin">
      {step}
      {step && trigger ? <span className="meta-sep" /> : null}
      {trigger && !step ? <span>{t('来自', 'From')}</span> : null}
      {trigger}
    </div>
  );
}
