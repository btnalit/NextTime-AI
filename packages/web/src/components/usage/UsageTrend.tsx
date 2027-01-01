import type { LlmUsageFiguresWire } from '@nexttime/shared';
import { useRef, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapability } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type Lang, type Translate, useLang, useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import {
  type UsageDailyWire,
  type UsageGroupWire,
  type UsageMetric,
  callsTick,
  costTick,
  formatCost,
  formatCount,
  formatTokens,
  metricValue,
  rankedGroups,
  usageGroupKey,
  usageGroupName,
  utcDayLabel,
  utcDayTick,
  windowIsEmpty,
  windowTotals,
} from '../../lib/usage-daily.js';
import { DailyBars, niceCeiling } from '../kit/daily-bars.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon } from '../kit/icon.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { Tabs } from '../kit/tabs.js';

/** Which read: the workspace's (`get_llm_usage_daily`, its owner's) or every workspace's
 *  (`platform_llm_usage_daily`, a platform administrator's). Only how a read may be split differs. */
export type UsageScope = 'workspace' | 'platform';

type Days = '7' | '30' | '90';
type Split = 'none' | 'member' | 'model' | 'trigger' | 'workspace';

export interface UsageTrendProps {
  readonly http: CapabilityCaller;
  readonly scope: UsageScope;
  /** The block's; its parts take `<testId>-…`. */
  readonly testId: string;
}

/**
 * components/usage/UsageTrend (CB8-2, C-029 on 模型与配额, C-031 on 平台概览): model usage per UTC
 * day over the last 7, 30 or 90 days — the cost of the priced calls or the number of calls, one
 * column a day — and, split by person, model, scheduled task (TR4c, the owner's only) or workspace,
 * which of them it went to.
 *
 * The controls sit in one row above everything they scope (window, what the columns measure, how
 * to split), and the readout, the chart, the ranking and the table of days all read the same
 * response, so their numbers always agree. The readout shows the window's totals, or the day the
 * pointer or the keyboard is on; it is a live region, so a screen reader hears the day too. Every
 * figure is also in the table of days (a disclosure under the chart), so nothing is only in the
 * chart. While a new window or split loads, the previous one stays in place, stepped back, with no
 * skeleton and no jump.
 */
export function UsageTrend({ http, scope, testId }: UsageTrendProps) {
  const t = useT();
  const { lang } = useLang();
  const [days, setDays] = useState<Days>('30');
  const [metric, setMetric] = useState<UsageMetric>('cost');
  const [split, setSplit] = useState<Split>('none');
  // The day the pointer is on, with the window it was picked in.
  const [pointed, setPointed] = useState<{ window: string; day: string } | null>(null);

  const params = { days: Number(days), ...(split !== 'none' ? { groupBy: split } : {}) };
  // Each read by its own name (the capability matrix guard looks for the literal call); only the
  // one for this scope is ever sent.
  const workspaceRead = useCapability<UsageDailyWire>(http, 'get_llm_usage_daily', params, {
    enabled: scope === 'workspace',
  });
  const platformRead = useCapability<UsageDailyWire>(http, 'platform_llm_usage_daily', params, {
    enabled: scope === 'platform',
  });
  const read = scope === 'workspace' ? workspaceRead : platformRead;

  // The last read that arrived, kept on screen while the next one loads.
  const shown = useRef<UsageDailyWire | null>(null);
  if (read.state.status === 'ready') shown.current = read.state.data;
  const data = shown.current;
  const refetching = read.state.status === 'loading' && data !== null;

  // A day from the previous window is not a day of this one. Worked out on each render, not reset
  // by an effect: an effect still pending from the render that brought the window would undo a
  // pointer that arrived just after it.
  const windowKey = data ? `${data.from}:${data.to}` : '';
  const active = pointed?.window === windowKey ? pointed.day : null;
  const setActive = (day: string | null) =>
    setPointed(day === null ? null : { window: windowKey, day });

  const splitOptions =
    scope === 'workspace'
      ? [
          { value: 'none' as const, label: t('不拆分', 'Total') },
          { value: 'member' as const, label: t('按人', 'By person') },
          { value: 'model' as const, label: t('按模型', 'By model') },
          { value: 'trigger' as const, label: t('按定时任务', 'By scheduled task') },
        ]
      : [
          { value: 'none' as const, label: t('不拆分', 'Total') },
          { value: 'workspace' as const, label: t('按工作区', 'By workspace') },
          { value: 'model' as const, label: t('按模型', 'By model') },
        ];

  return (
    <div className="stack" data-testid={testId}>
      <div className="row-wrap" data-testid={`${testId}-controls`}>
        <Tabs<Days>
          ariaLabel={t('时间范围', 'Window')}
          value={days}
          onChange={setDays}
          options={(['7', '30', '90'] as const).map((value) => ({
            value,
            label: t(`近 ${value} 天`, `${value} days`),
            testId: `${testId}-days-${value}`,
          }))}
        />
        <Tabs<UsageMetric>
          ariaLabel={t('柱子表示', 'Columns show')}
          value={metric}
          onChange={setMetric}
          options={[
            { value: 'cost', label: t('费用', 'Cost'), testId: `${testId}-metric-cost` },
            { value: 'calls', label: t('调用次数', 'Calls'), testId: `${testId}-metric-calls` },
          ]}
        />
        <Tabs<Split>
          ariaLabel={t('拆分', 'Split')}
          value={split}
          onChange={setSplit}
          options={splitOptions.map((option) => ({
            ...option,
            testId: `${testId}-split-${option.value}`,
          }))}
        />
      </div>

      {data === null ? (
        read.state.status === 'error' ? (
          <ErrorBanner
            error={read.state.error}
            title={t('无法加载用量', 'Could not load usage')}
            onRetry={() => void read.reload()}
            testId={`${testId}-error`}
          />
        ) : (
          <SkeletonRows
            count={3}
            label={t('正在加载用量…', 'Loading usage')}
            testId={`${testId}-loading`}
          />
        )
      ) : (
        <div
          className={refetching ? 'stack dp-refetching' : 'stack'}
          aria-busy={refetching || undefined}
          data-testid={`${testId}-body`}
        >
          {read.state.status === 'error' ? (
            <ErrorBanner
              error={read.state.error}
              title={t('无法加载用量', 'Could not load usage')}
              onRetry={() => void read.reload()}
              testId={`${testId}-error`}
            />
          ) : null}
          <UsageBody
            data={data}
            metric={metric}
            active={active}
            onActiveChange={setActive}
            testId={testId}
            t={t}
            lang={lang}
          />
        </div>
      )}
    </div>
  );
}

function UsageBody({
  data,
  metric,
  active,
  onActiveChange,
  testId,
  t,
  lang,
}: {
  readonly data: UsageDailyWire;
  readonly metric: UsageMetric;
  readonly active: string | null;
  readonly onActiveChange: (key: string | null) => void;
  readonly testId: string;
  readonly t: Translate;
  readonly lang: Lang;
}) {
  const totals = windowTotals(data);
  // Nothing here mentions it until there is some. The label is the entry container's own word
  // (E4 plan §5.3), so memory being off does not by itself rule it out.
  const withMemory = totals.memoryCalls > 0;
  const activeDay = active !== null ? data.days.find((day) => day.date === active) : undefined;
  const top = niceCeiling(Math.max(0, ...data.days.map((day) => metricValue(day, metric))));

  return (
    <>
      <div aria-live="polite" data-testid={`${testId}-readout`}>
        <div className="text-3 text-small" data-testid={`${testId}-readout-when`}>
          {activeDay ? (
            <>
              <DayTime date={activeDay.date} lang={lang} />
              {t('（UTC）', ' (UTC)')}
            </>
          ) : (
            <>
              {t(`近 ${data.days.length} 天合计（`, `Last ${data.days.length} days (`)}
              <DayTime date={data.from} lang={lang} />
              {t(' 到 ', ' to ')}
              <DayTime date={data.to} lang={lang} />
              {t('，UTC）', ', UTC)')}
            </>
          )}
        </div>
        <Figures
          figures={activeDay ?? totals}
          withMemory={withMemory}
          testId={`${testId}-figures`}
          t={t}
          lang={lang}
        />
      </div>
      {withMemory ? (
        <p className="text-3 text-small" data-testid={`${testId}-memory-note`}>
          {t(
            '记忆学习是入口智能体在后台整理长期记忆时的模型调用：不算在任何一轮对话里，已包含在上面的费用和调用里，也计入日成本上限。',
            'Memory learning is the model calls entry agents make in the background to build their long-term memory. They belong to no chat turn; the cost and calls above include them, and so does the daily cost limit.',
          )}
        </p>
      ) : null}

      {windowIsEmpty(data) ? (
        <EmptyState
          icon={<Icon name="cpu" size="s" />}
          title={t(
            `近 ${data.days.length} 天没有模型调用`,
            `No model calls in the last ${data.days.length} days`,
          )}
          variant="inline"
          testId={`${testId}-empty`}
        />
      ) : (
        <DailyBars
          testId={`${testId}-chart`}
          label={
            metric === 'cost'
              ? t('每天的费用', 'Cost per day')
              : t('每天的调用次数', 'Calls per day')
          }
          formatTick={(value) =>
            metric === 'cost' ? costTick(value, top) : callsTick(value, lang)
          }
          active={active}
          onActiveChange={onActiveChange}
          bars={data.days.map((day) => ({
            key: day.date,
            value: metricValue(day, metric),
            tick: utcDayTick(day.date),
            description: t(
              `${utcDayLabel(day.date, lang)}：费用 ${formatCost(day.costUsd)}，调用 ${formatCount(day.calls, lang)} 次`,
              `${utcDayLabel(day.date, lang)}: cost ${formatCost(day.costUsd)}, ${formatCount(day.calls, lang)} calls`,
            ),
          }))}
        />
      )}

      {data.groups.length > 0 ? (
        <Ranking data={data} metric={metric} testId={`${testId}-groups`} t={t} lang={lang} />
      ) : null}

      {windowIsEmpty(data) ? null : (
        <details className="text-small" data-testid={`${testId}-table`}>
          <summary>{t('每天的数字', 'Figures per day')}</summary>
          <DataTable
            frame="none"
            ariaLabel={t('每天的模型用量', 'Model usage per day')}
            data={[...data.days].reverse()}
            getRowId={(day) => day.date}
            rowTestId={(day) => `${testId}-day-${day.date}`}
            columns={dayColumns(t, lang, withMemory)}
          />
        </details>
      )}
    </>
  );
}

/** A UTC day as the readout and the table write it (「12月3日」), in a `<time>` — the days move with
 *  the real clock, which the screenshot gate masks (e2e/lib/determinism.ts MASK_SELECTORS). */
function DayTime({ date, lang }: { readonly date: string; readonly lang: Lang }) {
  return <time dateTime={date}>{utcDayLabel(date, lang)}</time>;
}

/** The readout's figures: cost first (with how many calls had no price), then calls, the calls the
 *  platform stopped before any model saw them (a spent daily budget, a model the workspace does not
 *  allow: 「平台拦下」, not a model refusing a request, #1758 UX P3) and tokens. Values lead, in the
 *  text ink. `withMemory` (E4-1b): the window has background memory learning, so what it took of the
 *  cost and the calls is a figure too — on every day of the window, so the chart under the readout
 *  stays where it is as the pointer moves over it. */
function Figures({
  figures,
  withMemory,
  testId,
  t,
  lang,
}: {
  readonly figures: LlmUsageFiguresWire;
  readonly withMemory: boolean;
  readonly testId: string;
  readonly t: Translate;
  readonly lang: Lang;
}) {
  return (
    <>
      <dl className="usage-figures" data-testid={testId}>
        <div>
          <dt>{t('费用', 'Cost')}</dt>
          <dd data-testid={`${testId}-cost`}>{formatCost(figures.costUsd)}</dd>
        </div>
        <div>
          <dt>{t('调用', 'Calls')}</dt>
          <dd data-testid={`${testId}-calls`}>{formatCount(figures.calls, lang)}</dd>
        </div>
        <div>
          <dt>{t('平台拦下', 'Stopped by the platform')}</dt>
          <dd data-testid={`${testId}-refused`}>{formatCount(figures.refusedCalls, lang)}</dd>
        </div>
        <div>
          <dt>{t('输入 / 输出 tokens', 'Input / output tokens')}</dt>
          <dd data-testid={`${testId}-tokens`}>
            {formatTokens(figures.inputTokens, lang)} / {formatTokens(figures.outputTokens, lang)}
          </dd>
        </div>
        {withMemory ? (
          <div>
            <dt>{t('其中记忆学习', 'Of which memory learning')}</dt>
            <dd data-testid={`${testId}-memory`}>{memoryFigure(figures, t, lang)}</dd>
          </div>
        ) : null}
      </dl>
      {figures.unpricedCalls > 0 ? (
        <p className="usage-figures-note text-3 text-small" data-testid={`${testId}-unpriced`}>
          {t(
            `其中 ${formatCount(figures.unpricedCalls, lang)} 次调用的模型没有配置价格，费用只算了有价格的部分。`,
            `${formatCount(figures.unpricedCalls, lang)} of the calls were to a model with no price set; the cost counts only the priced ones.`,
          )}
        </p>
      ) : null}
    </>
  );
}

/** Who or what the window's usage went to, most first by the figure the chart shows (the kernel
 *  orders by cost; `rankedGroups` re-sorts by calls); the share follows the same figure. */
function Ranking({
  data,
  metric,
  testId,
  t,
  lang,
}: {
  readonly data: UsageDailyWire;
  readonly metric: UsageMetric;
  readonly testId: string;
  readonly t: Translate;
  readonly lang: Lang;
}) {
  const canOpen = useCanOpen();
  const total = data.groups.reduce((sum, group) => sum + metricValue(group, metric), 0);
  const columns: DataTableColumn<UsageGroupWire>[] = [
    {
      id: 'name',
      header:
        data.groupBy === 'member'
          ? t('人', 'Person')
          : data.groupBy === 'workspace'
            ? t('工作区', 'Workspace')
            : data.groupBy === 'trigger'
              ? t('定时任务', 'Scheduled task')
              : t('模型', 'Model'),
      priority: 'primary',
      // Its own line on a narrow card, wrapping rather than clipped (#1758 UX P3): the share and
      // the cost are `low`, so they sit under it as labelled figures, never beside a long name.
      cell: (group) => (
        <span className="usage-group-label">
          <GroupName group={group} canOpen={canOpen} t={t} />
          {group.kind === 'member' && group.internal ? (
            <span className="tag" data-testid="usage-group-internal">
              {t('平台内部', 'Platform internal')}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'share',
      header: metric === 'cost' ? t('费用占比', 'Share of cost') : t('调用占比', 'Share of calls'),
      cell: (group) => {
        const share = total > 0 ? metricValue(group, metric) / total : 0;
        return (
          <span className="usage-share" data-testid="usage-group-share">
            <span className="usage-share-track" aria-hidden="true">
              <span
                className="usage-share-fill"
                style={{ width: `${(share * 100).toFixed(2)}%` }}
              />
            </span>
            <span>{Math.round(share * 100)}%</span>
          </span>
        );
      },
    },
    {
      id: 'cost',
      header: t('费用', 'Cost'),
      cellClassName: 'tabular-nums',
      cell: (group) => <span data-testid="usage-group-cost">{formatCost(group.costUsd)}</span>,
    },
    {
      id: 'calls',
      header: t('调用', 'Calls'),
      cellClassName: 'tabular-nums',
      cell: (group) => formatCount(group.calls, lang),
    },
    {
      id: 'tokens',
      header: t('输入 / 输出 tokens', 'Input / output tokens'),
      priority: 'low',
      cellClassName: 'tabular-nums',
      cell: (group) =>
        `${formatTokens(group.inputTokens, lang)} / ${formatTokens(group.outputTokens, lang)}`,
    },
  ];
  return (
    <>
      <DataTable
        frame="none"
        ariaLabel={t('用量去向', 'Where the usage went')}
        data={rankedGroups(data.groups, metric)}
        getRowId={usageGroupKey}
        rowTestId={() => 'usage-group-row'}
        columns={columns}
        testId={testId}
      />
      {data.groupBy === 'trigger' ? (
        <p className="text-3 text-small" data-testid={`${testId}-note`}>
          {t(
            '定时任务一行算的是它发起的目标里的模型调用；其余的调用（对话、手动发起的目标、评测等）都在「不是定时任务发起的」里。',
            'A scheduled task’s row counts the model calls made in the goals it started; every other call (chats, goals started by hand, evaluations…) is under “Not from a scheduled task”.',
          )}
        </p>
      ) : null}
    </>
  );
}

/** A group's name; a scheduled task's opens its page (the owner, who alone reads this split, sees
 *  every one, deleted ones too), asked of the route like every in-app link. */
function GroupName({
  group,
  canOpen,
  t,
}: {
  readonly group: UsageGroupWire;
  readonly canOpen: (href: string) => boolean | null;
  readonly t: Translate;
}) {
  const name = usageGroupName(group, t);
  if (group.kind === 'trigger') {
    const href = hrefs.trigger(group.triggerId);
    if (canOpen(href) !== false) {
      return (
        <a href={href} data-testid="usage-group-name">
          {name}
        </a>
      );
    }
  }
  return (
    <span className={group.kind === 'model' ? 'mono' : undefined} data-testid="usage-group-name">
      {name}
    </span>
  );
}

/** What memory learning took: 「$0.12 · 3 次」. */
function memoryFigure(figures: LlmUsageFiguresWire, t: Translate, lang: Lang): string {
  const cost = formatCost(figures.memoryCostUsd);
  const calls = formatCount(figures.memoryCalls, lang);
  return t(
    `${cost} · ${calls} 次`,
    `${cost} · ${calls} ${figures.memoryCalls === 1 ? 'call' : 'calls'}`,
  );
}

function dayColumns(
  t: Translate,
  lang: Lang,
  withMemory: boolean,
): readonly DataTableColumn<UsageDailyWire['days'][number]>[] {
  return [
    {
      id: 'date',
      header: t('日期（UTC）', 'Day (UTC)'),
      priority: 'primary',
      cell: (day) => <DayTime date={day.date} lang={lang} />,
    },
    {
      id: 'cost',
      header: t('费用', 'Cost'),
      priority: 'high',
      cellClassName: 'tabular-nums',
      cell: (day) => formatCost(day.costUsd),
    },
    {
      id: 'calls',
      header: t('调用', 'Calls'),
      priority: 'high',
      cellClassName: 'tabular-nums',
      cell: (day) => formatCount(day.calls, lang),
    },
    {
      id: 'refused',
      header: t('平台拦下', 'Stopped by the platform'),
      cellClassName: 'tabular-nums',
      cell: (day) => formatCount(day.refusedCalls, lang),
    },
    {
      id: 'tokens',
      header: t('输入 / 输出 tokens', 'Input / output tokens'),
      cellClassName: 'tabular-nums',
      cell: (day) =>
        `${formatTokens(day.inputTokens, lang)} / ${formatTokens(day.outputTokens, lang)}`,
    },
    {
      id: 'unpriced',
      header: t('没价格的调用', 'Unpriced calls'),
      priority: 'low',
      cellClassName: 'tabular-nums',
      cell: (day) => formatCount(day.unpricedCalls, lang),
    },
    ...(withMemory
      ? [
          {
            id: 'memory',
            header: t('其中记忆学习', 'Of which memory learning'),
            priority: 'low' as const,
            cellClassName: 'tabular-nums',
            cell: (day: UsageDailyWire['days'][number]) => memoryFigure(day, t, lang),
          },
        ]
      : []),
  ];
}
