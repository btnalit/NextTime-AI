import type {
  DecisionTimesWire,
  DelegationStatsWire,
  GoalCheckShapeStatsWire,
  GoalCostStatsWire,
  GoalInterventionsWire,
  GoalOriginStatsWire,
  GoalStatsWire,
  SkillPublishStatsWire,
} from '@nexttime/shared';
import { useCapability } from '../../hooks/useCapability.js';
import type { Resource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { checkIntentLabel } from '../../lib/check-baselines.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import {
  type CountLine,
  checkShapeKey,
  checkShapeName,
  decisionsMade,
  endedText,
  goalStatsParams,
  noGoalsEnded,
  notCheckableLines,
  platformCheckedLines,
  shareFigure,
  sumLines,
} from '../../lib/goal-results.js';
import { durationText, outcomeBasisLabel, refutationCauseText } from '../../lib/goals.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { GOAL_RESULTS_PERIODS, type GoalResultsPeriod, hrefs } from '../../lib/router.js';
import { StatTile, type StatTileDeco, Wells } from '../kit/data-panel.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon, type IconName } from '../kit/icon.js';
import { InfoTip } from '../kit/info-tip.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { Tabs } from '../kit/tabs.js';
import { GoalCostStatsCard } from './GoalCosts.js';
import { type HeaderRefresh, useHeaderRefresh } from './useHeaderRefresh.js';

/**
 * components/goals/GoalResults (RS4-1, docs/goal-stats-read-models-design-2027-01-01.md): 目标 → 成效 —
 * how the workspace's goals have done, from `get_goal_stats` (counted when read; what each figure
 * counts is in `@nexttime/shared` `wire/goal-stats.ts`).
 *
 * The three figures at the top are of the goals people asked for; those a scheduled task started
 * have the same three in a card of their own, never added in. Under each figure is what it is made
 * of: the classes add up to it, the goals the platform could not check included, so a reader can
 * see what a percentage leaves out. Below ten there is no percentage (`sampleShare`) and no time.
 * The kinds of intervention are never one sum: answering a gate is not steering.
 *
 * Counts only, builders and the owner; what the goals cost (RS4-3, `GoalCosts`) the owner alone.
 * Nothing on this page is acted on by itself.
 */
export function GoalResults({
  http,
  period,
  offerRefresh,
}: {
  readonly http: CapabilityCaller;
  readonly period: GoalResultsPeriod;
  readonly offerRefresh: (refresh: HeaderRefresh) => void;
}) {
  const t = useT();
  const can = useRoleCan(http);
  const stats = useCapability<GoalStatsWire>(http, 'get_goal_stats', goalStatsParams(period), {
    enabled: can('get_goal_stats') === true,
  });
  const seesCosts = can('get_goal_cost_stats') === true;
  const costs = useCapability<GoalCostStatsWire>(
    http,
    'get_goal_cost_stats',
    goalStatsParams(period),
    { enabled: seesCosts },
  );
  const { state } = stats;
  useHeaderRefresh(offerRefresh, state.status === 'ready' && state.refreshing, () => {
    void stats.reload();
    if (seesCosts) void costs.reload();
  });
  return (
    <>
      <div className="row-wrap goal-results-period">
        <Tabs<GoalResultsPeriod>
          ariaLabel={t('时间范围', 'Period')}
          value={period}
          onChange={(next) => {
            window.location.hash = hrefs.goalResults(next);
          }}
          options={GOAL_RESULTS_PERIODS.map((value) => ({
            value,
            label: value === 'all' ? t('全部', 'All') : t(`近 ${value} 天`, `${value} days`),
            testId: `goal-results-period-${value}`,
          }))}
        />
        <span className="text-3 text-small">
          {t(
            '统计整个工作区。目标按结束那天算，一天从 UTC 零点开始。',
            'Counts the whole workspace. A goal counts on the day it ended; days start at midnight UTC.',
          )}
        </span>
      </div>
      {state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载成效…', 'Loading results')}
          testId="goal-results-loading"
        />
      ) : state.status === 'error' ? (
        <ErrorBanner
          error={state.error}
          title={t('无法加载成效', 'Could not load the results')}
          onRetry={() => void stats.reload()}
          testId="goal-results-error"
        />
      ) : (
        <>
          {state.refreshError ? (
            <ErrorBanner error={state.refreshError} onRetry={() => void stats.reload()} />
          ) : null}
          <ResultsBody stats={state.data} costs={seesCosts ? costs : null} period={period} t={t} />
        </>
      )}
    </>
  );
}

function ResultsBody({
  stats,
  costs,
  period,
  t,
}: {
  readonly stats: GoalStatsWire;
  /** `null` for who may not read them. */
  readonly costs: Resource<GoalCostStatsWire> | null;
  readonly period: GoalResultsPeriod;
  readonly t: Translate;
}) {
  const { requested, scheduled } = stats;
  return (
    <div className="stack" data-testid="goal-results-body">
      {noGoalsEnded(stats) ? (
        <EmptyState
          title={
            period === 'all'
              ? t('还没有结束的目标', 'No goal has ended yet')
              : t(`近 ${period} 天没有结束的目标`, `No goal ended in the last ${period} days`)
          }
          body={
            period === 'all'
              ? t(
                  '目标结束后，这里会算出它们做得怎么样。',
                  'Once goals end, this page counts how they did.',
                )
              : t('换一个更长的时间范围看看。', 'Try a longer period.')
          }
          testId="goal-results-empty"
        />
      ) : (
        <>
          <section
            className="stack-s"
            aria-label={t('人发起的目标', 'Goals people asked for')}
            data-testid="goal-results-requested"
          >
            <h2 className="section-title">{t('人发起的目标', 'Goals people asked for')}</h2>
            <EndedLine origin={requested} t={t} testId="goal-results-requested-ended" />
            {requested.goals.ended > 0 ? <Headline origin={requested} t={t} /> : null}
          </section>
          {requested.goals.ended > 0 ? (
            <>
              {/* In the tiles' order: what each figure is made of sits under it. */}
              <div className="goal-results-grid goal-results-breakdown">
                <CheckedCard origin={requested} t={t} />
                <InterventionsCard interventions={requested.interventions} t={t} />
                <RefutationsCard origin={requested} t={t} />
              </div>
              <UncheckedCard origin={requested} t={t} />
            </>
          ) : null}
          {scheduled.goals.ended > 0 ? <ScheduledCard origin={scheduled} t={t} /> : null}
          {costs ? <GoalCostStatsCard costs={costs} /> : null}
        </>
      )}
      {stats.checkShapes.length > 0 ? <ChecksCard shapes={stats.checkShapes} t={t} /> : null}
      <div className="goal-results-grid">
        <DecisionsCard approvals={stats.actionApprovals} checkpoints={stats.checkpoints} t={t} />
        <DelegationCard delegation={stats.delegation} t={t} />
        <PublishesCard publishes={stats.skillPublishes} t={t} />
      </div>
    </div>
  );
}

function EndedLine({
  origin: { goals },
  t,
  testId,
}: {
  readonly origin: GoalOriginStatsWire;
  readonly t: Translate;
  readonly testId: string;
}) {
  return (
    <p className="text-3 text-small" data-testid={testId}>
      {goals.ended === 0
        ? t('这段时间里没有结束的。', 'None ended in this period.')
        : t(
            `结束了 ${goals.ended} 个：${endedText(goals, t)}`,
            `${goals.ended} ended: ${endedText(goals, t)}`,
          )}
    </p>
  );
}

/** The figures exit criterion 4 asks for, as the tiles and the scheduled card both show them. */
function figuresOf(origin: GoalOriginStatsWire, t: Translate) {
  const { platformChecked, interventions, refutations } = origin;
  return {
    checked: shareFigure(
      platformChecked.achieved,
      platformChecked.total,
      {
        of: [
          '平台核对得了的目标',
          'goal the platform could check',
          'goals the platform could check',
        ],
        none: ['没有平台核对得了的目标', 'No goal the platform could check'],
      },
      t,
    ),
    untouched: shareFigure(
      interventions.goalsWithNone,
      interventions.goals,
      {
        of: ['结束的目标', 'goal that ended', 'goals that ended'],
        none: ['没有结束的目标', 'No goal ended'],
      },
      t,
    ),
    refuted: shareFigure(
      refutations.refuted,
      refutations.achieved,
      {
        of: ['记为达成的目标', 'goal recorded achieved', 'goals recorded achieved'],
        none: ['没有记为达成的目标', 'No goal recorded achieved'],
      },
      t,
    ),
  };
}

const FIGURES: readonly {
  readonly key: 'checked' | 'untouched' | 'refuted';
  readonly label: readonly [string, string];
  readonly tip: readonly [string, string];
  readonly icon: IconName;
  readonly deco: StatTileDeco;
}[] = [
  {
    key: 'checked',
    label: ['平台核对过的达成率', 'Achieved, checked by the platform'],
    tip: [
      '平台开工前看到还没成立，结束时自己看到成立了，才算达成。',
      'Counts as achieved when the platform saw it did not hold before the work and saw it hold at the end.',
    ],
    icon: 'shield',
    deco: 'blue',
  },
  {
    key: 'untouched',
    label: ['确认后没人介入', 'Nobody stepped in'],
    tip: [
      '开头的确认和最后确认结果不算介入，每个目标都有。',
      'Confirming the goal and confirming its result are left out: every goal has them.',
    ],
    icon: 'user',
    deco: 'violet',
  },
  {
    key: 'refuted',
    label: ['事后标为没达成', 'Marked not achieved afterwards'],
    tip: [
      '只是下限：没人标记，不等于有人核对过。',
      'A lower bound: nobody marking a goal does not mean that anybody looked.',
    ],
    icon: 'flag',
    deco: 'pink',
  },
];

function Headline({ origin, t }: { readonly origin: GoalOriginStatsWire; readonly t: Translate }) {
  const figures = figuresOf(origin, t);
  return (
    <div className="goal-results-tiles">
      {FIGURES.map(({ key, label, tip, icon, deco }) => (
        <StatTile
          key={key}
          label={t(label[0], label[1])}
          labelAddon={
            <InfoTip topic={t(label[0], label[1])} className="field-info">
              {t(tip[0], tip[1])}
            </InfoTip>
          }
          value={figures[key].value}
          sub={figures[key].sub}
          icon={<Icon name={icon} size="s" />}
          deco={deco}
          testId={`goal-results-${key}`}
        />
      ))}
    </div>
  );
}

/** Classes of goals with how many are in each, and a bar for its part of `total`. */
function CountList({
  lines,
  total,
  label,
  testId,
  quiet = false,
}: {
  readonly lines: readonly CountLine[];
  readonly total: number;
  readonly label: string;
  readonly testId: string;
  /** Classes outside a figure: their bars step back. */
  readonly quiet?: boolean;
}) {
  return (
    <ul
      className={quiet ? 'goal-results-counts is-quiet' : 'goal-results-counts'}
      aria-label={label}
      data-testid={testId}
    >
      {lines.map((line) => (
        <li key={line.key} data-testid={`${testId}-${line.key}`}>
          <span className="goal-results-count-text">
            <span>{line.label}</span>
            {line.hint !== undefined ? (
              <span className="text-3 text-small">{line.hint}</span>
            ) : null}
          </span>
          <span className="goal-results-count-number">{line.count}</span>
          <span className="usage-share-track goal-results-count-bar" aria-hidden="true">
            <span
              className="usage-share-fill"
              style={{ width: `${((line.count / total) * 100).toFixed(2)}%` }}
            />
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The goals the platform could check, by what came of them: what the first figure is made of. */
function CheckedCard({
  origin: { platformChecked },
  t,
}: {
  readonly origin: GoalOriginStatsWire;
  readonly t: Translate;
}) {
  const { total, lookedAtLate } = platformChecked;
  const judged = total + sumLines(notCheckableLines(platformChecked.notCheckable, t));
  return (
    <DashboardCard
      title={t(`平台核对得了的 ${total} 个`, `${total} the platform could check`)}
      data-testid="goal-results-checked-card"
    >
      <div className="stack">
        <p className="text-3 text-small" data-testid="goal-results-checked-sum">
          {judged === 0
            ? t(
                '没有判过结果的目标，所以没有要核对的。',
                'No goal was judged achieved or not, so there was nothing to check.',
              )
            : t(
                `判过结果的目标共 ${judged} 个。核对得了：开工前平台看到还没成立，结束时能再看一次。`,
                `Of ${judged} goals with an outcome. Could check: the platform saw it did not hold before the work, and could look again at the end.`,
              )}
        </p>
        {total > 0 ? (
          <CountList
            lines={platformCheckedLines(platformChecked, t)}
            total={total}
            label={t('平台核对得了的目标，按结果', 'Goals the platform could check, by result')}
            testId="goal-results-checkable"
          />
        ) : null}
        {lookedAtLate > 0 ? (
          <p className="text-3 text-small" data-testid="goal-results-late">
            {t(
              `其中 ${lookedAtLate} 个的检查是中途加的，平台第一次看时已有步骤开工。`,
              `${lookedAtLate} of them had a check added midway: some step had started by the platform’s first look.`,
            )}
          </p>
        ) : null}
      </div>
    </DashboardCard>
  );
}

/** The goals with an outcome the first figure leaves out, and why. */
function UncheckedCard({
  origin: { platformChecked },
  t,
}: {
  readonly origin: GoalOriginStatsWire;
  readonly t: Translate;
}) {
  const lines = notCheckableLines(platformChecked.notCheckable, t);
  const total = sumLines(lines);
  if (total === 0) return null;
  return (
    <DashboardCard
      title={t(`核对不了的 ${total} 个，为什么`, `${total} it could not check, and why`)}
      data-testid="goal-results-unchecked-card"
    >
      <CountList
        lines={lines}
        total={total}
        label={t('平台核对不了的目标，按原因', 'Goals the platform could not check, by reason')}
        testId="goal-results-unchecked"
        quiet
      />
    </DashboardCard>
  );
}

function InterventionsCard({
  interventions,
  t,
}: {
  readonly interventions: GoalInterventionsWire;
  readonly t: Translate;
}) {
  const kinds = [
    {
      key: 'gate' as const,
      label: t('把关', 'Answering a gate'),
      what: t(
        '答复审批和检查点，允许试用草稿',
        'Approvals, checkpoints, allowing a trial of a draft',
      ),
    },
    {
      key: 'steer' as const,
      label: t('纠偏', 'Steering'),
      what: t(
        '改计划、让它继续、解除锁定、认定结果不明的动作',
        'Changing the plan, resuming, lifting a hold, settling an action of unknown outcome',
      ),
    },
    {
      key: 'stop' as const,
      label: t('停下', 'Stopping'),
      what: t('暂停、锁定、取消、提前结束', 'Pausing, holding, cancelling, ending early'),
    },
  ];
  return (
    <DashboardCard title={t('人介入了几次', 'How often people stepped in')}>
      <dl className="goal-results-facts" data-testid="goal-results-interventions">
        {kinds.map(({ key, label, what }) => {
          const { acts, goals } = interventions[key];
          return (
            <div key={key} data-testid={`goal-results-act-${key}`}>
              <dt>
                <span>{label}</span>
                <span className="text-3 text-small">{what}</span>
              </dt>
              <dd>
                <span>{t(`${acts} 次`, `${acts}`)}</span>
                {goals > 0 ? (
                  <span className="text-3 text-small">
                    {t(`涉及 ${goals} 个目标`, `in ${goals} ${goals === 1 ? 'goal' : 'goals'}`)}
                  </span>
                ) : null}
              </dd>
            </div>
          );
        })}
      </dl>
    </DashboardCard>
  );
}

function RefutationsCard({
  origin: { refutations },
  t,
}: {
  readonly origin: GoalOriginStatsWire;
  readonly t: Translate;
}) {
  const bases = refutations.byBasis.filter(({ achieved }) => achieved > 0);
  const causes = refutations.byCause.filter(({ refuted }) => refuted > 0);
  return (
    <DashboardCard title={t('记为达成的，凭什么', 'What the achieved ones rest on')}>
      <div className="stack">
        {bases.length === 0 ? (
          <p className="text-3">{t('没有记为达成的目标。', 'No goal was recorded achieved.')}</p>
        ) : (
          <dl className="goal-results-facts" data-testid="goal-results-bases">
            {bases.map(({ basis, achieved, refuted }) => (
              <div key={basis} data-testid={`goal-results-basis-${basis}`}>
                <dt>{outcomeBasisLabel(basis, t)}</dt>
                <dd>
                  <span>{t(`${achieved} 个`, `${achieved}`)}</span>
                  <span className="text-3 text-small">
                    {refuted === 0
                      ? t('没有标为没达成的', 'none marked afterwards')
                      : t(
                          `其中 ${refuted} 个事后标为没达成`,
                          `${refuted} marked as not achieved afterwards`,
                        )}
                  </span>
                </dd>
              </div>
            ))}
          </dl>
        )}
        {causes.length > 0 ? (
          <p className="text-3 text-small" data-testid="goal-results-causes">
            {t('标为没达成的原因：', 'Why they were marked: ')}
            {causes
              .map(({ cause, refuted }) =>
                t(
                  `${refutationCauseText(cause, t).label} ${refuted} 个`,
                  `${refutationCauseText(cause, t).label} (${refuted})`,
                ),
              )
              .join(t('；', '; '))}
          </p>
        ) : null}
      </div>
    </DashboardCard>
  );
}

function ScheduledCard({
  origin,
  t,
}: {
  readonly origin: GoalOriginStatsWire;
  readonly t: Translate;
}) {
  const figures = figuresOf(origin, t);
  return (
    <DashboardCard
      title={t('定时任务发起的目标', 'Goals scheduled tasks started')}
      data-testid="goal-results-scheduled"
    >
      <div className="stack-s">
        <EndedLine origin={origin} t={t} testId="goal-results-scheduled-ended" />
        <Wells
          items={FIGURES.map(({ key, label }) => ({
            key,
            label: t(label[0], label[1]),
            value: figures[key].value,
            sub: figures[key].sub,
            testId: `goal-results-scheduled-${key}`,
          }))}
        />
        <p className="text-3 text-small">
          {t(
            '单独算，不加进上面的数：每天跑一次的任务，一个月就是三十个几乎一样的目标。',
            'Counted apart, never added to the figures above: a daily task makes thirty near-identical goals a month.',
          )}
        </p>
      </div>
    </DashboardCard>
  );
}

function checkColumns(t: Translate): readonly DataTableColumn<GoalCheckShapeStatsWire>[] {
  const number = (
    id: string,
    header: string,
    of: (shape: GoalCheckShapeStatsWire) => number,
  ): DataTableColumn<GoalCheckShapeStatsWire> => ({
    id,
    header,
    cellClassName: 'tabular-nums',
    cell: (shape) => of(shape),
  });
  return [
    {
      id: 'check',
      header: t('检查看什么', 'What it looks at'),
      priority: 'primary',
      cell: (shape) => {
        const { name, code, on } = checkShapeName(shape, t);
        return (
          <span className="goal-results-check">
            <span className={code ? 'mono wrap-anywhere' : undefined}>{name}</span>
            <span className="text-3 text-small">{on}</span>
            {shape.before.undetermined > 0 && (
              <span className="text-3 text-small">
                {t(
                  `其中 ${shape.before.undetermined} 次，第一次看的答复里没有它要看的内容`,
                  `In ${shape.before.undetermined} of them the first answer did not have what it reads`,
                )}
              </span>
            )}
          </span>
        );
      },
    },
    {
      id: 'intent',
      header: t('要求', 'Expects'),
      cell: (shape) => checkIntentLabel(shape.intent, t),
    },
    number('uses', t('用过几次', 'Times used'), (shape) => shape.uses),
    number('held', t('第一次看就已成立', 'Held at the first look'), (shape) => shape.before.held),
    number('unseen', t('第一次没看成', 'Not seen at the first look'), (s) => s.before.notSeen),
    number('passed', t('最后通过', 'Passed at the end'), (shape) => shape.after.passed),
    number('overridden', t('没过仍记达成', 'Overridden'), (shape) => shape.overridden),
    number('refuted', t('过了又标为没达成', 'Passed, then marked'), (s) => s.passedThenRefuted),
  ];
}

function ChecksCard({
  shapes,
  t,
}: {
  readonly shapes: readonly GoalCheckShapeStatsWire[];
  readonly t: Translate;
}) {
  return (
    <DashboardCard
      title={t('用了哪些检查', 'The checks that were used')}
      data-testid="goal-results-checks"
    >
      <p className="text-3 text-small">
        {t(
          '只算不是由流程做出来的目标，定时任务发起的也在内。一个目标里的一条检查算用过一次，看了几次都一样。',
          'Only goals no Procedure was the plan of, those of scheduled tasks included. One check of one goal is one use, however often it was looked at.',
        )}
      </p>
      <DataTable
        frame="none"
        ariaLabel={t('用了哪些检查', 'The checks that were used')}
        testId="goal-results-checks-table"
        rowTestId={() => 'goal-results-check'}
        data={shapes}
        getRowId={checkShapeKey}
        columns={checkColumns(t)}
      />
    </DashboardCard>
  );
}

/** An action is approved or rejected; a checkpoint is agreed to or not (the console's words). */
interface DecisionWords {
  readonly yes: readonly [zh: string, en: string];
  readonly no: readonly [zh: string, en: string];
}

const DECISION_WORDS: Readonly<Record<'approvals' | 'checkpoints', DecisionWords>> = {
  approvals: { yes: ['批准', 'approved'], no: ['拒绝', 'rejected'] },
  checkpoints: { yes: ['同意', 'agreed'], no: ['不同意', 'refused'] },
};

/** How many were answered each way, and how long an answer took once there are enough. */
function decisionFact(
  times: DecisionTimesWire,
  words: DecisionWords,
  t: Translate,
): { value: string; sub: string } {
  const answered = times.approved + times.rejected;
  const parts = [
    t(`${words.yes[0]} ${times.approved}`, `${times.approved} ${words.yes[1]}`),
    t(`${words.no[0]} ${times.rejected}`, `${times.rejected} ${words.no[1]}`),
    ...(times.expired > 0 ? [t(`过期 ${times.expired}`, `${times.expired} expired`)] : []),
  ];
  if (times.medianSeconds === null || times.p90Seconds === null) {
    return {
      value: parts.join(' · '),
      sub: t(
        `答了 ${answered} 个，不到 10 个不算用时`,
        `${answered} answered; no time is given below 10`,
      ),
    };
  }
  return {
    value: parts.join(' · '),
    sub: t(
      `一半在 ${durationText(times.medianSeconds, t)}内答复，九成在 ${durationText(times.p90Seconds, t)}内`,
      `Half answered within ${durationText(times.medianSeconds, t)}, nine in ten within ${durationText(times.p90Seconds, t)}`,
    ),
  };
}

function DecisionsCard({
  approvals,
  checkpoints,
  t,
}: {
  readonly approvals: DecisionTimesWire;
  readonly checkpoints: DecisionTimesWire;
  readonly t: Translate;
}) {
  const rows = [
    { key: 'approvals', label: t('动作的审批', 'Approvals of actions'), times: approvals },
    { key: 'checkpoints', label: t('计划里的检查点', 'Checkpoints in plans'), times: checkpoints },
  ] as const;
  return (
    <DashboardCard title={t('等人决定的事', 'What people decided')}>
      <div className="stack-s">
        <dl className="goal-results-facts is-stacked" data-testid="goal-results-decisions">
          {rows.map(({ key, label, times }) => {
            const fact =
              decisionsMade(times) > 0 ? decisionFact(times, DECISION_WORDS[key], t) : null;
            return (
              <div key={key} data-testid={`goal-results-${key}`}>
                <dt>{label}</dt>
                <dd>
                  {fact === null ? (
                    <span className="text-3">{t('这段时间没有', 'None in this period')}</span>
                  ) : (
                    <>
                      <span>{fact.value}</span>
                      <span className="text-3 text-small">{fact.sub}</span>
                    </>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
        <p className="text-3 text-small">
          {t(
            '按提出那天算。按策略自动放行的不算；用时只算有人答复的。',
            'Counted by the day they were asked. What a policy let through is left out; the times are of what people answered.',
          )}
        </p>
      </div>
    </DashboardCard>
  );
}

function DelegationCard({
  delegation,
  t,
}: {
  readonly delegation: DelegationStatsWire;
  readonly t: Translate;
}) {
  const acting = (count: number) => t(`其中 ${count} 件请求过动作`, `${count} asked for an action`);
  const none = delegation.direct + delegation.goalSteps + delegation.withoutTurn === 0;
  return (
    <DashboardCard
      title={t('活是怎么交给 Worker 的', 'How work reached a Worker')}
      data-testid="goal-results-delegation"
    >
      <div className="stack-s">
        {none ? (
          <p className="text-3">
            {t(
              '这段时间没有从对话、外部客户端或控制台交给 Worker 的活。',
              'No work reached a Worker from a chat, an external client or the console in this period.',
            )}
          </p>
        ) : (
          <dl className="goal-results-facts is-stacked">
            <div data-testid="goal-results-direct">
              <dt>{t('对话里直接交办', 'Handed over straight from a chat')}</dt>
              <dd>
                <span>{t(`${delegation.direct} 件`, `${delegation.direct}`)}</span>
                {delegation.direct > 0 && (
                  <span className="text-3 text-small">{acting(delegation.directActing)}</span>
                )}
              </dd>
            </div>
            <div data-testid="goal-results-goal-steps">
              <dt>{t('作为目标的步骤', 'As a step of a goal')}</dt>
              <dd>
                <span>{t(`${delegation.goalSteps} 件`, `${delegation.goalSteps}`)}</span>
                {delegation.goalSteps > 0 && (
                  <span className="text-3 text-small">{acting(delegation.goalStepsActing)}</span>
                )}
              </dd>
            </div>
            {delegation.withoutTurn > 0 ? (
              <div data-testid="goal-results-without-turn">
                <dt>{t('不是从对话里来的', 'Not from a chat')}</dt>
                <dd>
                  <span>{t(`${delegation.withoutTurn} 件`, `${delegation.withoutTurn}`)}</span>
                  <span className="text-3 text-small">
                    {t('外部客户端或控制台', 'An external client, or the console')}
                  </span>
                </dd>
              </div>
            ) : null}
          </dl>
        )}
        {delegation.turnsWithSeveral > 0 ? (
          <p className="text-small" data-testid="goal-results-several">
            {t(
              `有 ${delegation.turnsWithSeveral} 轮对话一次直接交办了两件以上，这样的活多半该做成目标。`,
              `${delegation.turnsWithSeveral} conversation ${delegation.turnsWithSeveral === 1 ? 'turn' : 'turns'} handed over two or more at once; such work is mostly better as a goal.`,
            )}
          </p>
        ) : null}
        <p className="text-3 text-small">
          {t(
            '按第一次交给 Worker 那天算。定时任务发起的目标不在内。',
            'Counted by the day a Worker first got it. Goals a schedule started are left out.',
          )}
        </p>
      </div>
    </DashboardCard>
  );
}

function PublishesCard({
  publishes,
  t,
}: {
  readonly publishes: SkillPublishStatsWire;
  readonly t: Translate;
}) {
  const evaluated =
    publishes.published - publishes.inconclusive - publishes.noEvaluation - publishes.notRecorded;
  const lines: readonly CountLine[] = [
    { key: 'evaluated', label: t('评测过，有结论', 'Evaluated, with a verdict'), count: evaluated },
    {
      key: 'inconclusive',
      label: t('评测过，没有定论', 'Evaluated, inconclusive'),
      count: publishes.inconclusive,
    },
    { key: 'noEvaluation', label: t('没有评测', 'Not evaluated'), count: publishes.noEvaluation },
    {
      key: 'notRecorded',
      label: t('没有记录评测情况', 'Nothing recorded about evaluation'),
      count: publishes.notRecorded,
    },
  ].filter((line) => line.count > 0);
  return (
    <DashboardCard
      title={t('发布的 Skill，评测说了什么', 'Skills published, by their evaluation')}
      data-testid="goal-results-publishes"
    >
      {publishes.published === 0 ? (
        <p className="text-3">
          {t('这段时间没有发布 Skill。', 'No Skill was published in this period.')}
        </p>
      ) : (
        <div className="stack-s">
          <CountList
            lines={lines}
            total={publishes.published}
            label={t('发布的 Skill 版本，按评测结论', 'Skill versions published, by evaluation')}
            testId="goal-results-publish"
          />
          {publishes.deprecated > 0 ? (
            <p className="text-3 text-small" data-testid="goal-results-deprecated">
              {t(
                `${publishes.published} 个版本里，${publishes.deprecated} 个后来弃用了。`,
                `Of ${publishes.published} versions, ${publishes.deprecated} ${publishes.deprecated === 1 ? 'was' : 'were'} deprecated since.`,
              )}
            </p>
          ) : null}
          <p className="text-3 text-small">
            {t('按发布那天算。', 'Counted by the day they were published.')}
          </p>
        </div>
      )}
    </DashboardCard>
  );
}
