import type {
  GoalCostFiguresWire,
  GoalCostStatsWire,
  GoalCostWire,
  GoalDetailWire,
  GoalModelCostWire,
  GoalOriginCostStatsWire,
} from '@nexttime/shared';
import { STATS_MINIMUM_SAMPLE } from '@nexttime/shared';
import { useEffect, useRef } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import type { Resource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type Lang, type Translate, useLang, useT } from '../../lib/i18n.js';
import { formatCost, formatCount, formatTokens } from '../../lib/usage-daily.js';
import { Wells } from '../kit/data-panel.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';

/**
 * components/goals/GoalCosts (RS4-3, docs/goal-stats-read-models-design-2027-01-01.md §3.5): what goals
 * spent on models, the owner's alone — over a period on 目标 → 成效 (`get_goal_cost_stats`) and one
 * goal's on its page (`get_goal_cost`). What each figure counts is in `@nexttime/shared`
 * `wire/goal-costs.ts`.
 *
 * A cost some call of which is not known says 「至少」: it is a lower bound, never the cost. Nothing
 * known of it is 「不知道」, never $0.
 */

const tokensOf = (figures: GoalCostFiguresWire) =>
  figures.inputTokens + figures.outputTokens + figures.cacheReadTokens + figures.cacheWriteTokens;

function costText(figures: GoalCostFiguresWire, t: Translate): string {
  const cost = formatCost(figures.costUsd);
  if (figures.unknownCostCalls === 0) return cost;
  return figures.costUsd === 0 ? t('不知道', 'Not known') : t(`至少 ${cost}`, `At least ${cost}`);
}

const goalsText = (goals: number, t: Translate) =>
  t(`${goals} 个`, `${goals} ${goals === 1 ? 'goal' : 'goals'}`);

type ModelRow = GoalModelCostWire & { readonly goals?: number };

function ModelsTable({
  models,
  label,
  testId,
}: {
  readonly models: readonly ModelRow[];
  readonly label: string;
  readonly testId: string;
}) {
  const t = useT();
  const { lang } = useLang();
  return (
    <DataTable
      frame="none"
      ariaLabel={label}
      testId={testId}
      rowTestId={() => `${testId}-model`}
      data={models}
      getRowId={(row) => `${row.provider}|${row.model}`}
      columns={modelColumns(models, t, lang)}
    />
  );
}

function modelColumns(
  models: readonly ModelRow[],
  t: Translate,
  lang: Lang,
): readonly DataTableColumn<ModelRow>[] {
  const number = (
    id: string,
    header: string,
    cell: (row: ModelRow) => string,
  ): DataTableColumn<ModelRow> => ({ id, header, cellClassName: 'tabular-nums', cell });
  return [
    {
      id: 'model',
      header: t('模型', 'Model'),
      priority: 'primary',
      cell: (row) => (
        <span className="goal-results-check">
          <span className="mono wrap-anywhere">{row.model}</span>
          <span className="text-3 text-small">{row.provider}</span>
        </span>
      ),
    },
    number('cost', t('费用', 'Cost'), (row) => costText(row, t)),
    ...(models.some((row) => row.goals !== undefined)
      ? [number('goals', t('用到它的目标', 'Goals'), (row) => formatCount(row.goals ?? 0, lang))]
      : []),
    number('calls', t('调用', 'Calls'), (row) => formatCount(row.calls, lang)),
    number('tokens', t('Token', 'Tokens'), (row) => formatTokens(tokensOf(row), lang)),
    number('cache', t('其中读缓存', 'Of them cache reads'), (row) =>
      formatTokens(row.cacheReadTokens, lang),
    ),
  ];
}

function UnknownCosts({
  calls,
  more,
  testId,
}: {
  readonly calls: number;
  /** What follows from it here. */
  readonly more?: readonly [zh: string, en: string];
  readonly testId: string;
}) {
  const t = useT();
  if (calls === 0) return null;
  return (
    <p className="text-small" data-testid={testId}>
      {t(
        `有 ${calls} 次调用不知道花了多少：模型没有配置价格，或者答复里没带用量。`,
        `What ${calls} ${calls === 1 ? 'call' : 'calls'} cost is not known: the model has no price, or the answer gave no usage.`,
      )}
      {more ? t(more[0], ` ${more[1]}`) : null}
    </p>
  );
}

/** Which goals 「一半」 and 「九成」 are over, and why they are fewer than the completed ones. */
function medianOver(
  { completed, perCompletedGoal: each }: GoalOriginCostStatsWire,
  t: Translate,
): string {
  if (each.medianUsd === null)
    return t(
      `调用过模型、费用也都知道的只有 ${each.goals} 个，不到 ${STATS_MINIMUM_SAMPLE} 个不给`,
      `Only ${each.goals} called a model with every cost known; not given below ${STATS_MINIMUM_SAMPLE}`,
    );
  if (each.goals === completed.goals)
    return t(`按 ${each.goals} 个执行完的算`, `Over ${each.goals} goals that ran to their end`);
  return t(
    `按 ${each.goals} 个执行完的算：只算调用过模型、费用也都知道的`,
    `Over ${each.goals} goals that ran to their end: those that called a model with every cost known`,
  );
}

function OriginCosts({
  origin,
  title,
  testId,
}: {
  readonly origin: GoalOriginCostStatsWire;
  readonly title: string;
  readonly testId: string;
}) {
  const t = useT();
  const { completed, notCompleted, perCompletedGoal: each, models } = origin;
  if (completed.goals + notCompleted.goals === 0) return null;
  const unknownCostCalls = completed.totals.unknownCostCalls + notCompleted.totals.unknownCostCalls;
  return (
    <section className="stack-s" aria-label={title} data-testid={testId}>
      <h3 className="text-small">{title}</h3>
      <Wells
        items={[
          ...(completed.goals === 0
            ? []
            : [
                {
                  key: 'median',
                  label: t('一半目标不超过', 'Half cost at most'),
                  value: each.medianUsd === null ? '—' : formatCost(each.medianUsd),
                  sub: medianOver(origin, t),
                  testId: `${testId}-median`,
                },
              ]),
          ...(each.p90Usd === null
            ? []
            : [
                {
                  key: 'p90',
                  label: t('九成目标不超过', 'Nine in ten cost at most'),
                  value: formatCost(each.p90Usd),
                  testId: `${testId}-p90`,
                },
              ]),
          ...(completed.goals === 0
            ? []
            : [
                {
                  key: 'completed',
                  label: t('执行完的，一共', 'Ran to their end, in all'),
                  value: costText(completed.totals, t),
                  sub: goalsText(completed.goals, t),
                  testId: `${testId}-completed`,
                },
              ]),
          ...(notCompleted.goals === 0
            ? []
            : [
                {
                  key: 'notCompleted',
                  label: t('取消或失败的，一共', 'Cancelled or failed, in all'),
                  value: costText(notCompleted.totals, t),
                  sub: goalsText(notCompleted.goals, t),
                  testId: `${testId}-not-completed`,
                },
              ]),
        ]}
      />
      {models.length > 0 ? (
        <ModelsTable
          models={models}
          label={t(`${title}，按模型`, `${title}, by model`)}
          testId={`${testId}-models`}
        />
      ) : null}
      <UnknownCosts
        calls={unknownCostCalls}
        more={[
          '有这种调用的目标，不算进「一半」和「九成」。',
          'Goals with such a call are left out of the half and the nine in ten.',
        ]}
        testId={`${testId}-unknown`}
      />
    </section>
  );
}

/** 「模型费用」 of 目标 → 成效. Mounted only for who may read it. */
export function GoalCostStatsCard({ costs }: { readonly costs: Resource<GoalCostStatsWire> }) {
  const t = useT();
  const { state } = costs;
  return (
    <DashboardCard title={t('模型费用', 'Model cost')} data-testid="goal-costs">
      {state.status === 'loading' ? (
        <SkeletonRows
          count={2}
          label={t('正在加载模型费用…', 'Loading the model cost')}
          testId="goal-costs-loading"
        />
      ) : state.status === 'error' ? (
        <ErrorBanner
          error={state.error}
          title={t('无法加载模型费用', 'Could not load the model cost')}
          onRetry={() => void costs.reload()}
          testId="goal-costs-error"
        />
      ) : (
        <div className="stack goal-costs-origins">
          {state.refreshError ? (
            <ErrorBanner error={state.refreshError} onRetry={() => void costs.reload()} />
          ) : null}
          <OriginCosts
            origin={state.data.requested}
            title={t('人发起的目标', 'Goals people asked for')}
            testId="goal-costs-requested"
          />
          <OriginCosts
            origin={state.data.scheduled}
            title={t('定时任务发起的目标', 'Goals scheduled tasks started')}
            testId="goal-costs-scheduled"
          />
          <p className="text-3 text-small">
            {t(
              '只有所有者看得到。算的是步骤、它们派出的任务、规划器和评审的调用，不算提出目标的那轮对话。一个目标的费用全算在它结束那天，所以和「模型与配额 → 配额」里的用量趋势对不上。',
              'Only the owner sees this. It counts the calls of the steps, the tasks they handed on, the planner and the reviews, not the conversation that proposed the goal. A goal’s whole cost counts on the day it ended, so it does not match the usage trend under Models & Quotas → Quotas.',
            )}
          </p>
        </div>
      )}
    </DashboardCard>
  );
}

/** 「模型费用」 of one goal's page: nothing for who may not read it, or before it was confirmed. Read
 *  again whenever the goal's own read says it used more or moved on, and when 刷新 was pressed. */
export function GoalCostCard({
  http,
  goal,
  refreshes,
}: {
  readonly http: CapabilityCaller;
  readonly goal: GoalDetailWire;
  /** How often the page's 刷新 was pressed. */
  readonly refreshes: number;
}) {
  const t = useT();
  const { lang } = useLang();
  const shown = useRoleCan(http)('get_goal_cost') === true && goal.confirmedAt !== null;
  const costs = useCapability<GoalCostWire>(
    http,
    'get_goal_cost',
    { goalRunId: goal.id },
    { enabled: shown },
  );
  const { state, reload } = costs;
  const moved = `${goal.status} ${goal.usage.tokens} ${refreshes}`;
  const readAt = useRef(moved);
  useEffect(() => {
    if (!shown || readAt.current === moved) return;
    readAt.current = moved;
    void reload();
  }, [shown, moved, reload]);
  if (!shown) return null;
  return (
    <DashboardCard title={t('模型费用', 'Model cost')} data-testid="goal-cost">
      {state.status === 'loading' ? (
        <SkeletonRows
          count={1}
          label={t('正在加载模型费用…', 'Loading the model cost')}
          testId="goal-cost-loading"
        />
      ) : state.status === 'error' ? (
        <ErrorBanner
          error={state.error}
          title={t('无法加载模型费用', 'Could not load the model cost')}
          onRetry={() => void reload()}
          testId="goal-cost-error"
        />
      ) : (
        <div className="stack-s">
          {state.refreshError ? (
            <ErrorBanner error={state.refreshError} onRetry={() => void reload()} />
          ) : null}
          {state.data.totals.calls === 0 ? (
            <p className="text-3" data-testid="goal-cost-none">
              {t('没有调用过模型。', 'No model was called.')}
            </p>
          ) : (
            <>
              <Wells
                items={[
                  {
                    key: 'cost',
                    label: goal.endedAt === null ? t('到目前为止', 'So far') : t('一共', 'In all'),
                    value: costText(state.data.totals, t),
                    testId: 'goal-cost-total',
                  },
                  {
                    key: 'calls',
                    label: t('调用', 'Calls'),
                    value: formatCount(state.data.totals.calls, lang),
                  },
                  {
                    key: 'tokens',
                    label: t('Token', 'Tokens'),
                    value: formatTokens(tokensOf(state.data.totals), lang),
                  },
                ]}
              />
              <ModelsTable
                models={state.data.models}
                label={t('这个目标的模型费用，按模型', 'What this goal cost, by model')}
                testId="goal-cost-models"
              />
              <UnknownCosts calls={state.data.totals.unknownCostCalls} testId="goal-cost-unknown" />
            </>
          )}
          <p className="text-3 text-small">
            {t(
              '只有所有者看得到。不算提出目标的那轮对话。',
              'Only the owner sees this. The conversation that proposed the goal is not counted.',
            )}
          </p>
        </div>
      )}
    </DashboardCard>
  );
}
