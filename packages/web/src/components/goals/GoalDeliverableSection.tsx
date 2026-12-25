import { type GoalDetailWire, visibleLines, visibleText } from '@nexttime/shared';
import { useState } from 'react';
import { deliverableName, goalDeliverable } from '../../lib/goal-deliverable.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import { Button } from '../kit/button.js';
import { ReadableText } from '../kit/markdown-reader.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { DashboardCard } from '../kit/section.js';
import { StatusChip } from '../kit/status-chip.js';

/** What a text that is there does not mean yet: nobody accepted the goal it is from. */
function notAccepted(status: GoalDetailWire['status'], t: Translate): string {
  switch (status) {
    case 'cancelling':
      return t(
        '目标正在取消，这份结果没有验收完。',
        'The goal is being cancelled; this was never fully accepted.',
      );
    case 'cancelled':
      return t(
        '目标已经取消，这份结果没有验收完。',
        'The goal was cancelled; this was never fully accepted.',
      );
    case 'failed':
      return t(
        '目标中途失败了，这份结果没有验收完。',
        'The goal failed; this was never fully accepted.',
      );
    default:
      return t(
        '目标还没有验收完，这份结果可能还会重写。',
        'The goal is not accepted yet, so this may still be rewritten.',
      );
  }
}

/**
 * components/goals/GoalDeliverableSection (A3, docs/plan-2026-12-23.md §5.1): what the goal hands
 * its requester, at the top of its page — the text its plan names (`plan.deliverable`), read as the
 * document it is, copied or downloaded. Before the step writes it, where that step stands. A plan
 * that names none shows nothing here: its steps' outputs stay readable on the steps. Having the text
 * does not make the goal achieved; the section says so while the goal is not.
 */
export function GoalDeliverableSection({ goal }: { readonly goal: GoalDetailWire }) {
  const t = useT();
  const [open, setOpen] = useState(true);
  const view = goalDeliverable(goal);
  if (view === null) return null;
  const step = visibleText(view.declared.step);
  const run = view.step?.run ?? null;
  return (
    <DashboardCard
      title={t('交付物', 'Deliverable')}
      titleInfo={infoTip('goalDeliverable', t)}
      actions={
        view.state === 'ready' ? (
          <Button
            variant="ghost"
            size="s"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            data-testid="goal-deliverable-toggle"
          >
            {open ? t('收起', 'Collapse') : t('展开', 'Expand')}
          </Button>
        ) : undefined
      }
      data-testid="goal-deliverable"
      data-state={view.state}
    >
      <div className="stack-s">
        <span className="row-wrap text-small text-3">
          <span>
            {t(
              `来自${deliverableName(view.declared, t)}`,
              `From ${deliverableName(view.declared, t)}`,
            )}
          </span>
          {view.state !== 'ready' && run ? (
            <StatusChip machine="stepRun" status={run.status} size="s" />
          ) : null}
        </span>
        {view.state === 'waiting' ? (
          <span>
            {t(
              `步骤「${step}」做完后，这份结果会显示在这里。`,
              `It shows here once step ${step} is done.`,
            )}
          </span>
        ) : null}
        {view.state === 'none' ? (
          <span>
            {t(
              `步骤「${step}」没有交出这份结果。原因看下面的「步骤」。`,
              `Step ${step} did not hand it over. Steps below says why.`,
            )}
          </span>
        ) : null}
        {view.state === 'unfinished' ? (
          <span>
            {t(
              `目标在步骤「${step}」做完之前就结束了，没有这份结果。`,
              `The goal ended before step ${step} was done, so there is no result.`,
            )}
          </span>
        ) : null}
        {view.state === 'empty' ? (
          <span>
            {t(
              `步骤「${step}」做完了，但这份结果是空的。`,
              `Step ${step} is done, but it handed over an empty text.`,
            )}
          </span>
        ) : null}
        {view.state === 'ready' && goal.status !== 'completed' ? (
          <span className="text-small text-3" data-testid="goal-deliverable-open">
            {notAccepted(goal.status, t)}
          </span>
        ) : null}
        {view.state === 'ready' && goal.outcome === 'not_achieved' ? (
          <span className="text-small text-warn" data-testid="goal-deliverable-not-achieved">
            {t(
              '这个目标没有达成：验收没有通过。',
              'The goal was not achieved: its acceptance did not pass.',
            )}
          </span>
        ) : null}
        {view.state === 'ready' && open ? (
          <ReadableText
            item={{ path: view.declared.field, text: visibleLines(view.text) }}
            fileName={view.declared.step}
          />
        ) : null}
        {view.state === 'ready' ? (
          <RedactedNote value={view.text} testId="goal-deliverable-redacted" />
        ) : null}
      </div>
    </DashboardCard>
  );
}
