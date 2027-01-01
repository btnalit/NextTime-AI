import type { EvalBudgetWire } from '@nexttime/shared';
import { useCallback } from 'react';
import { type Resource, useResource } from '../../hooks/useResource.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { budgetStanding, formatUsd } from '../../lib/eval-runs.js';
import { formatDateTime } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Notice } from '../kit/notice.js';
import { RouteLink } from '../kit/route-link.js';
import { SkeletonRows } from '../kit/skeleton.js';

/** This UTC month's evaluation budget (`get_eval_budget`). */
export function useEvalBudget(http: CapabilityCaller): Resource<EvalBudgetWire> {
  const load = useCallback(() => http.call<EvalBudgetWire>('get_eval_budget', {}), [http]);
  return useResource(load);
}

/** Whether the reader is the workspace's owner — the one who sets the evaluation budget. */
export function useIsOwner(http: CapabilityCaller): boolean {
  const identity = useWorkspaceIdentity(http);
  return identity.role.kind === 'known' && identity.role.role === 'owner';
}

/** "Spent $x of $y, $z left" — one line; and how much of what is left the trials not ended yet
 *  will take, when any are waiting or running. */
export function budgetLine(budget: EvalBudgetWire, t: Translate): string {
  const standing = budgetStanding(budget);
  const line = t(
    `本月已用 ${formatUsd(budget.spentUsd)} / ${formatUsd(budget.monthlyBudgetUsd)}，剩余 ${formatUsd(standing.remainingUsd)}`,
    `${formatUsd(budget.spentUsd)} of ${formatUsd(budget.monthlyBudgetUsd)} spent this month, ${formatUsd(standing.remainingUsd)} left`,
  );
  if (budget.committedUsd <= 0) return line;
  const committed = formatUsd(budget.committedUsd);
  return (
    line +
    t(
      `，其中约 ${committed} 留给还没跑完的试跑`,
      `, about ${committed} of it held for trials not ended yet`,
    )
  );
}

/** What one trial is estimated to cost, or why there is no estimate yet. */
export function trialEstimateLine(budget: EvalBudgetWire, t: Translate): string {
  return budget.trialCostUsd === null
    ? t(
        '还没有算得出费用的试跑，暂时估不出一次试跑要多少。',
        'No trial with a known cost yet, so there is no estimate of what one costs.',
      )
    : t(
        `按最近试跑的平均，一次试跑约 ${formatUsd(budget.trialCostUsd)}。`,
        `One trial costs about ${formatUsd(budget.trialCostUsd)}, averaged over recent trials.`,
      );
}

/** Why no trial can start once the budget is spent. A budget of $0 is an owner turning evaluation
 *  off, not a month used up, so it says that instead. */
export function budgetSpentText(budget: EvalBudgetWire, t: Translate): string {
  return budget.monthlyBudgetUsd === 0
    ? t(
        '本月评测预算是 $0，不能试跑。',
        'This month’s evaluation budget is $0, so no trial can start.',
      )
    : t(
        '本月的评测预算已经用完，下个月（UTC）重置前不能再试跑。',
        'This month’s evaluation budget is spent; no trial can start until it resets next month (UTC).',
      );
}

/** Where an owner raises the budget, or whom a reader asks. */
export function RaiseBudgetHint({ isOwner }: { readonly isOwner: boolean }) {
  const t = useT();
  return isOwner ? (
    <span>
      {t('可以在', 'Raise it under ')}
      <RouteLink
        href={hrefs.modelsTab('quotas')}
        className="link-inline"
        testId="eval-budget-raise"
      >
        {t('「模型与配额」', 'Models & Quotas')}
      </RouteLink>
      {t('调高「评测月度预算」。', ' (Monthly evaluation budget).')}
    </span>
  ) : (
    <span>
      {t(
        '需要的话，请工作区所有者在「模型与配额」调高「评测月度预算」。',
        'If needed, ask a workspace owner to raise the monthly evaluation budget under Models.',
      )}
    </span>
  );
}

/** "1月1日（UTC）重置": the budget runs by UTC calendar month, so its first day is said in UTC. */
function resetText(budget: EvalBudgetWire, t: Translate): string {
  const at = new Date(budget.periodEnd);
  const month = new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' }).format(at);
  return t(
    `${at.getUTCMonth() + 1}月${at.getUTCDate()}日（UTC）重置`,
    `resets ${month} ${at.getUTCDate()} (UTC)`,
  );
}

/**
 * components/evaluation/EvalBudget (S10 E3-2a; coordinator 2026-10-30; batch 14d, design
 * §11.6): the month's evaluation budget on 能力 → 评测, in one row — spent of
 * `evaluation.monthly_cost_budget_usd`, when the month resets, and where an owner changes it. What
 * qualifies the number follows it only while it is so: how much is held for trials not ended yet,
 * trials whose cost is not in it, and, once it is spent, that nothing more can start (a run is
 * refused before it starts, never stopped part-way). What one trial costs is said where it is
 * spent, on the trial's confirm.
 */
export function EvalBudgetRow({
  budget,
  isOwner,
}: {
  readonly budget: Resource<EvalBudgetWire>;
  readonly isOwner: boolean;
}) {
  const t = useT();
  const state = budget.state;
  return (
    <section
      className="eval-budget"
      aria-label={t('本月评测预算', 'Evaluation budget this month')}
      data-testid="eval-budget"
    >
      {state.status === 'loading' ? (
        <SkeletonRows count={1} label={t('正在读取评测预算', 'Loading the evaluation budget')} />
      ) : state.status === 'error' ? (
        <ErrorBanner
          error={state.error}
          title={t('无法读取评测预算', 'Could not load the evaluation budget')}
          onRetry={() => void budget.reload()}
          testId="eval-budget-error"
        />
      ) : (
        <BudgetBody budget={state.data} isOwner={isOwner} />
      )}
    </section>
  );
}

function BudgetBody({
  budget,
  isOwner,
}: {
  readonly budget: EvalBudgetWire;
  readonly isOwner: boolean;
}) {
  const t = useT();
  const standing = budgetStanding(budget);
  const pct =
    budget.monthlyBudgetUsd > 0
      ? Math.min(100, Math.round((budget.spentUsd / budget.monthlyBudgetUsd) * 100))
      : 100;
  const committed = formatUsd(budget.committedUsd);
  const notes = [
    budget.committedUsd > 0
      ? t(
          `剩下的里面约 ${committed} 留给还没跑完的试跑。`,
          `About ${committed} of what is left is held for trials not ended yet.`,
        )
      : null,
    budget.unpricedTrials > 0
      ? t(
          `本月有 ${budget.unpricedTrials} 次试跑用的模型没有价格，它们的花费不在「已用」里。`,
          `${budget.unpricedTrials} trial(s) this month used a model with no price; their cost is not in what is spent.`,
        )
      : null,
  ].filter((note): note is string => note !== null);
  return (
    <>
      <div className="eval-budget-row">
        <span className="eval-budget-title">
          {t('本月评测预算', 'Evaluation budget this month')}
        </span>
        <span
          className={`quota-bar${pct >= 80 ? ' quota-bar-warn' : ''}`}
          role="img"
          aria-label={t(`已用 ${pct}%`, `${pct}% spent`)}
        >
          <span style={{ width: `${pct}%` }} />
        </span>
        <span className="eval-budget-figures tabular" data-testid="eval-budget-line">
          {t(
            `已用 ${formatUsd(budget.spentUsd)} / ${formatUsd(budget.monthlyBudgetUsd)}`,
            `${formatUsd(budget.spentUsd)} of ${formatUsd(budget.monthlyBudgetUsd)} spent`,
          )}
          {' · '}
          <time dateTime={budget.periodEnd} title={formatDateTime(budget.periodEnd)}>
            {resetText(budget, t)}
          </time>
        </span>
        {isOwner ? (
          <RouteLink
            href={hrefs.modelsTab('quotas')}
            className="link-inline"
            testId="eval-budget-adjust"
          >
            {t('调整', 'Change')}
          </RouteLink>
        ) : null}
      </div>
      {notes.length > 0 ? (
        <p className="eval-budget-notes" data-testid="eval-budget-notes">
          {notes.join(t('', ' '))}
        </p>
      ) : null}
      {standing.exhausted ? (
        <Notice tone="warn" testId="eval-budget-exhausted">
          {budgetSpentText(budget, t)} <RaiseBudgetHint isOwner={isOwner} />
        </Notice>
      ) : null}
    </>
  );
}
