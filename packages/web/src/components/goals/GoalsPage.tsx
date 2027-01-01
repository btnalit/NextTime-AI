import type { GoalRunWire, StepApprovalWire } from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import { useDecisionsValue } from '../../hooks/useDecisions.js';
import { useGoalRefresh } from '../../hooks/useGoalRefresh.js';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { goalWait } from '../../lib/decisions.js';
import { excerpt, formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import {
  goalBudgetReading,
  goalMatchesStatus,
  goalPauseReasonLabel,
  goalStepProgress,
  isTerminalGoalStatus,
  outcomeBasisLabel,
} from '../../lib/goals.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import {
  type GoalListFilter,
  type GoalResultsPeriod,
  type GoalStatusFilter,
  NO_GOAL_FILTER,
  hrefs,
  readGoalListFilter,
  readGoalResults,
} from '../../lib/router.js';
import { sameNameIds, withSameNameId } from '../../lib/same-name.js';
import { deriveGoalRunStatus } from '../../lib/status-tone.js';
import { checkpointWaitText, goalsWaitingOnOthers } from '../../lib/step-approvals.js';
import { usePrincipalNames } from '../approvals/useDirectoryNames.js';
import { DecisionsIncomplete } from '../decisions/DecisionsIncomplete.js';
import { Button } from '../kit/button.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { FilterBar, FilterSelect } from '../kit/filter-bar.js';
import { PageHeader } from '../kit/page-header.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { Tabs } from '../kit/tabs.js';
import { GoalResults } from './GoalResults.js';
import { type HeaderRefresh, useHeaderRefresh } from './useHeaderRefresh.js';

export interface GoalsPageProps {
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
  readonly onOpen: (goalRunId: string) => void;
}

/** `list_step_approvals`' ceiling: the reader's newest checkpoints, among them the ones that wait. */
const CHECKPOINTS_READ = 200;

/** The requester filter's "everyone" value — not a principal id. */
const ANY_REQUESTER = '';

const statusFilterLabel: Readonly<Record<GoalStatusFilter, (t: Translate) => string>> = {
  all: (t) => t('全部', 'All'),
  waiting: (t) => t('等我决定', 'Waits on me'),
  proposed: (t) => t('待确认', 'To confirm'),
  active: (t) => t('进行中', 'In progress'),
  paused: (t) => t('已暂停', 'Paused'),
  completed: (t) => t('已结束', 'Completed'),
  ended: (t) => t('取消或失败', 'Cancelled or failed'),
};

/** The list's filter, kept in the address (`hrefs.goals`): a choice replaces the entry, so going
 *  back leaves the page, and a link into a filtered list followed from here is taken up. */
function useGoalListFilter(): readonly [GoalListFilter, (next: GoalListFilter) => void] {
  const [filter, setFilter] = useState(() => readGoalListFilter(window.location.hash));
  useEffect(() => {
    const sync = () => {
      const { hash } = window.location;
      if (hash.split('?')[0] === hrefs.goals() && readGoalResults(hash) === null) {
        setFilter(readGoalListFilter(hash));
      }
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const choose = useCallback((next: GoalListFilter) => {
    window.history.replaceState(window.history.state, '', hrefs.goals(next));
    setFilter(next);
  }, []);
  return [filter, choose];
}

type GoalsView = 'list' | 'results';

/** The period 成效 is on, `null` on the list — read from the address, which a tab or a period changes,
 *  so a refresh and a shared link keep it and going back goes back. */
function useGoalResultsPeriod(): GoalResultsPeriod | null {
  const [period, setPeriod] = useState(() => readGoalResults(window.location.hash));
  useEffect(() => {
    const sync = () => {
      const { hash } = window.location;
      if (hash.split('?')[0] === hrefs.goals()) setPeriod(readGoalResults(hash));
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  return period;
}

/**
 * components/goals/GoalsPage: 目标 — the list of goals (`GoalList`) and, for a reader the kernel
 * gives `get_goal_stats` (a builder or the owner), 成效 beside it (`GoalResults`, RS4-1). Anyone else
 * has no second tab, and a link to it shows them the list.
 */
export function GoalsPage({ http, pushes, onOpen }: GoalsPageProps) {
  const t = useT();
  const seesResults = useRoleCan(http)('get_goal_stats');
  const period = useGoalResultsPeriod();
  const [filter, setFilter] = useGoalListFilter();
  const view: GoalsView = period !== null && seesResults !== false ? 'results' : 'list';
  const [refresh, setRefresh] = useState<HeaderRefresh | null>(null);
  return (
    <div className="page goals-page">
      <PageHeader
        breadcrumb={breadcrumbFor('goals', t)}
        title={t('目标', 'Goals')}
        description={t(
          '分几步做、带验收和预算的事。',
          'Work done in several steps, with checks and a budget.',
        )}
        more={t(
          '多步的工作：计划、每一步的进展、验收和花费。目标由入口智能体提出，请求人确认后才开始。',
          'Multi-step work: its plan, how each step is going, its checks and what it spent. The entry agent proposes a goal; it starts once the requester confirms it.',
        )}
        actions={
          <Button
            variant="ghost"
            aria-busy={refresh?.busy === true}
            disabled={refresh?.busy === true}
            onClick={() => refresh?.run()}
          >
            {t('刷新', 'Refresh')}
          </Button>
        }
      />
      {seesResults === true ? (
        <Tabs<GoalsView>
          variant="page"
          ariaLabel={t('目标', 'Goals')}
          value={view}
          onChange={(next) => {
            window.location.hash = next === 'results' ? hrefs.goalResults() : hrefs.goals(filter);
          }}
          options={[
            { value: 'list', label: t('列表', 'List'), testId: 'goals-view-list' },
            { value: 'results', label: t('成效', 'Results'), testId: 'goals-view-results' },
          ]}
        />
      ) : null}
      {view === 'results' && period !== null ? (
        <GoalResults http={http} period={period} offerRefresh={setRefresh} />
      ) : (
        <GoalList
          http={http}
          pushes={pushes}
          onOpen={onOpen}
          filter={filter}
          setFilter={setFilter}
          offerRefresh={setRefresh}
        />
      )}
    </div>
  );
}

interface GoalListProps extends GoalsPageProps {
  readonly filter: GoalListFilter;
  readonly setFilter: (next: GoalListFilter) => void;
  readonly offerRefresh: (refresh: HeaderRefresh) => void;
}

/**
 * The table, console batch 11b (S11 GO6): the GoalRuns the
 * reader may see (`list_goals`): a member their own, a workspace owner every goal in the
 * workspace. One table: what the goal is, where it stands (one chip, and under it why it is paused
 * or what its outcome rests on), how many steps are done, what it spent of its budget, who asked
 * and from where, and when its status last changed. A row opens the goal's own page
 * (`GoalDetailPage`). Like `TasksPage`, it walks every page of the list (the tabs promise the
 * whole history) and filters on the client.
 *
 * 等我决定 is what 今天 and the bell say waits for this reader: their own goals (`goalWait`) and
 * any goal held at a checkpoint they may answer (`useDecisionsValue`), someone else's included.
 * When part of that could not be read it never says that none waits (legacy 1232). 我的 / 全工作区
 * is offered to a reader who sees other people's goals and can have some of their own (an owner),
 * the requester filter when the goals shown have more than one requester; its options are those
 * requesters, never a typed id. No goal pushes exist yet: the list is read again on what is pushed
 * around a goal (`useGoalRefresh`), and 刷新 does on demand.
 *
 * A goal of the reader's own held at a checkpoint someone else decides says whom it waits for (legacy
 * 1234). Someone else's does not: no read lists other people's checkpoints; its page says it.
 */
function GoalList({ http, pushes, onOpen, filter, setFilter, offerRefresh }: GoalListProps) {
  const t = useT();
  const can = useRoleCan(http);
  const { principalId } = useWorkspaceIdentity(http);
  const { items: decisions, incomplete } = useDecisionsValue();
  const load = useCallback(async () => {
    let items: readonly GoalRunWire[] = [];
    let cursor: string | undefined;
    do {
      const page = await http.call<{ items: readonly GoalRunWire[]; nextCursor?: string }>(
        'list_goals',
        cursor ? { cursor } : {},
      );
      items = [...items, ...page.items];
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return items;
  }, [http]);
  const goals = useResource(load);
  const principalNames = usePrincipalNames(http);

  const allRows = goals.state.status === 'ready' ? goals.state.data : [];
  // An auditor asks for no goal: nothing of theirs to pick out, and none waits on them.
  const hasOwn = principalId !== null && can('confirm_goal') === true;
  const mine = (goal: GoalRunWire) => hasOwn && goal.onBehalfOf === principalId;
  const requested = useCapability<{ items: readonly StepApprovalWire[] }>(
    http,
    'list_step_approvals',
    { view: 'requested', limit: CHECKPOINTS_READ },
    {
      enabled:
        can('list_step_approvals') === true &&
        allRows.some((goal) => mine(goal) && goal.status === 'running'),
    },
  );
  const waitingOnOthers = goalsWaitingOnOthers(
    requested.state.status === 'ready' ? requested.state.data.items : [],
  );
  const reloadAll = useCallback(() => {
    void goals.reload();
    void requested.reload();
  }, [goals.reload, requested.reload]);
  useHeaderRefresh(
    offerRefresh,
    goals.state.status === 'ready' && goals.state.refreshing,
    reloadAll,
  );
  useGoalRefresh(pushes, reloadAll, {
    anyOpen: allRows.some((goal) => !isTerminalGoalStatus(goal.status)),
  });

  const offersScope = hasOwn && allRows.some((goal) => !mine(goal));
  const atCheckpoint = new Set(decisions.flatMap((item) => item.goalRunId ?? []));
  const waitsOnReader = (goal: GoalRunWire) =>
    (mine(goal) && goalWait(goal) !== null) || atCheckpoint.has(goal.id);

  const inScope =
    offersScope && filter.scope === 'mine' ? allRows.filter((goal) => mine(goal)) : allRows;
  const requesters = useMemo(() => [...new Set(inScope.map((goal) => goal.onBehalfOf))], [inScope]);
  const byRequester =
    filter.requester === null
      ? inScope
      : inScope.filter((goal) => goal.onBehalfOf === filter.requester);
  const inStatus = (status: GoalStatusFilter) =>
    byRequester.filter((goal) => goalMatchesStatus(goal, status, waitsOnReader(goal)));
  const requesterSame = sameNameIds(
    requesters,
    (id) => id,
    (id) => principalNames.get(id) ?? shortId(id),
  );
  const statusFilters: readonly GoalStatusFilter[] = [
    'all',
    ...(hasOwn || filter.status === 'waiting' ? (['waiting'] as const) : []),
    'proposed',
    'active',
    'paused',
    'completed',
    'ended',
  ];

  return (
    <>
      <FilterBar
        // The reset hands focus to the bar's select, which is there exactly while one is picked.
        onReset={filter.requester === null ? undefined : () => setFilter(NO_GOAL_FILTER)}
      >
        {offersScope ? (
          <Tabs<GoalListFilter['scope']>
            ariaLabel={t('谁的目标', 'Whose goals')}
            value={filter.scope}
            onChange={(scope) => setFilter({ ...filter, scope, requester: null })}
            options={[
              { value: 'mine', label: t('我的', 'Mine'), testId: 'goals-scope-mine' },
              { value: 'all', label: t('全工作区', 'Workspace'), testId: 'goals-scope-all' },
            ]}
          />
        ) : null}
        <Tabs<GoalStatusFilter>
          ariaLabel={t('按状态筛选目标', 'Filter goals by status')}
          value={filter.status}
          onChange={(status) => setFilter({ ...filter, status })}
          options={statusFilters.map((status) => ({
            value: status,
            label: statusFilterLabel[status](t),
            // A list that did not load has no goals to count, rather than none; nor is none known
            // to wait when part of what waits did not load.
            count:
              goals.state.status === 'error' ||
              (status === 'waiting' && incomplete && inStatus(status).length === 0)
                ? undefined
                : inStatus(status).length,
            testId: `goals-status-${status}`,
          }))}
        />
        {requesters.length > 1 || filter.requester !== null ? (
          <FilterSelect
            label={t('请求人', 'Requester')}
            aria-label={t('按请求人筛选', 'Filter by requester')}
            value={filter.requester ?? ANY_REQUESTER}
            onChange={(id) => setFilter({ ...filter, requester: id === ANY_REQUESTER ? null : id })}
            data-testid="goals-requester-filter"
          >
            <option value={ANY_REQUESTER}>{t('全部', 'All')}</option>
            {[...new Set([...requesters, ...(filter.requester ? [filter.requester] : [])])].map(
              (id) => (
                <option key={id} value={id}>
                  {withSameNameId(principalNames.get(id) ?? shortId(id), id, requesterSame)}
                </option>
              ),
            )}
          </FilterSelect>
        ) : null}
      </FilterBar>

      <GoalsList
        state={goals.state}
        rows={inStatus(filter.status)}
        mayMissRows={filter.status === 'waiting' && incomplete}
        total={allRows.length}
        principalNames={principalNames}
        waitsOnReader={waitsOnReader}
        waitsOnOther={(goal) => {
          const waiting = goal.status === 'running' ? waitingOnOthers.get(goal.id) : undefined;
          return waiting === undefined ? null : checkpointWaitText(waiting, principalId, t);
        }}
        onRetry={() => void goals.reload()}
        onOpen={onOpen}
        chats={can('confirm_goal') !== false}
      />
    </>
  );
}

interface GoalsListProps {
  readonly state: ReturnType<typeof useResource<readonly GoalRunWire[]>>['state'];
  readonly rows: readonly GoalRunWire[];
  /** Goals this filter is for may be left out of `rows`: what tells them apart was not all read. */
  readonly mayMissRows: boolean;
  readonly total: number;
  readonly principalNames: ReadonlyMap<string, string>;
  readonly waitsOnReader: (goal: GoalRunWire) => boolean;
  /** Whom a goal at a checkpoint waits for, in words — `null` when it is not known to. */
  readonly waitsOnOther: (goal: GoalRunWire) => string | null;
  readonly onRetry: () => void;
  readonly onOpen: (goalRunId: string) => void;
  /** The reader's agent proposes goals for them to confirm (not an auditor's). */
  readonly chats: boolean;
}

function GoalsList({
  state,
  rows,
  mayMissRows,
  total,
  principalNames,
  waitsOnReader,
  waitsOnOther,
  onRetry,
  onOpen,
  chats,
}: GoalsListProps) {
  const t = useT();
  if (state.status === 'loading') {
    return <SkeletonRows count={4} label="Loading goals" testId="goals-loading" />;
  }
  if (state.status === 'error') {
    return (
      <ErrorBanner
        error={state.error}
        title={t('无法加载目标', 'Could not load goals')}
        onRetry={onRetry}
        testId="goals-error"
      />
    );
  }
  if (rows.length === 0 && mayMissRows) {
    return <DecisionsIncomplete testId="goals-waiting-incomplete" />;
  }
  if (rows.length === 0) {
    return (
      <EmptyState
        title={
          total === 0
            ? t('还没有目标', 'No goals yet')
            : t('没有符合筛选的目标', 'No goals match this filter')
        }
        // Design review P3-9: an auditor hands the agent nothing, so it is not told to.
        body={
          total > 0
            ? t('换一个状态或请求人看看。', 'Try another status or requester.')
            : chats
              ? t(
                  '在对话里把一件多步、跨系统或要等待的事交给入口智能体，它会提出一个目标。提出后目标就出现在这里，等你看过计划再确认。',
                  'Hand the entry agent something multi-step, cross-system or long-waiting in a chat and it proposes a goal. The goal shows up here as soon as it is proposed, for you to read its plan and confirm it.',
                )
              : t(
                  '成员在对话里交给入口智能体的多步任务会成为目标，出现在这里。',
                  'Multi-step work members hand their entry agent in a chat becomes a goal and shows up here.',
                )
        }
        testId="goals-empty"
      />
    );
  }
  return (
    <div className="stack-s">
      {state.refreshError ? <ErrorBanner error={state.refreshError} onRetry={onRetry} /> : null}
      <DataTable
        ariaLabel={t('目标', 'Goals')}
        testId="goals-list"
        rowTestId={() => 'goal-row'}
        data={rows}
        getRowId={(goal) => goal.id}
        onRowClick={(goal) => onOpen(goal.id)}
        columns={goalColumns(t, principalNames, waitsOnReader, waitsOnOther)}
      />
      {mayMissRows ? <DecisionsIncomplete testId="goals-waiting-incomplete" /> : null}
    </div>
  );
}

function goalColumns(
  t: Translate,
  principalNames: ReadonlyMap<string, string>,
  waitsOnReader: (goal: GoalRunWire) => boolean,
  waitsOnOther: (goal: GoalRunWire) => string | null,
): readonly DataTableColumn<GoalRunWire>[] {
  return [
    {
      id: 'statement',
      header: t('目标', 'Goal'),
      priority: 'primary',
      cell: (goal) => (
        // The row itself is the tab stop; the link is for a new tab and for screen readers.
        <a className="goal-row-title" href={hrefs.goal(goal.id)} tabIndex={-1}>
          {excerpt(goal.statement, 160)}
        </a>
      ),
    },
    {
      id: 'status',
      header: t('状态', 'Status'),
      priority: 'high',
      cell: (goal) => (
        <GoalStanding
          goal={goal}
          waits={waitsOnReader(goal)}
          waitsOnOther={waitsOnOther(goal)}
          t={t}
        />
      ),
    },
    {
      id: 'progress',
      header: t('进度', 'Progress'),
      cellClassName: 'goal-row-nowrap',
      cell: (goal) => {
        const { done, total } = goalStepProgress(goal);
        return (
          <span className="tabular" data-testid="goal-row-progress">
            {total === 0 ? '—' : t(`${done} / ${total} 步`, `${done} / ${total} steps`)}
          </span>
        );
      },
    },
    {
      id: 'budget',
      header: t('预算用量', 'Budget used'),
      cell: (goal) => <GoalBudget goal={goal} t={t} />,
    },
    {
      id: 'requester',
      header: t('请求人与来源', 'Requester, source'),
      cell: (goal) => (
        <span className="goal-row-requester">
          {principalNames.get(goal.onBehalfOf) ?? shortId(goal.onBehalfOf)}
          {goal.fromTrigger ? (
            <span className="text-3" data-testid="goal-row-from-trigger">
              {' · '}
              {t(
                `定时任务「${excerpt(goal.fromTrigger.triggerName, 40)}」`,
                `Scheduled task “${excerpt(goal.fromTrigger.triggerName, 40)}”`,
              )}
            </span>
          ) : goal.turnId !== null ? (
            <>
              {' '}
              <span className="text-3 goal-row-nowrap">· {t('对话', 'Chat')}</span>
            </>
          ) : null}
        </span>
      ),
    },
    {
      id: 'updatedAt',
      // `goal_runs.updated_at` moves with the goal's status and revision, not with every step.
      header: t('状态更新', 'Status changed'),
      sortable: true,
      sortValue: (goal) => goal.updatedAt,
      cellClassName: 'goal-row-nowrap',
      cell: (goal) => (
        <time className="text-3" title={formatDateTime(goal.updatedAt)}>
          {formatRelative(goal.updatedAt, t)}
        </time>
      ),
    },
  ];
}

/** Where a goal stands: one chip — how it ended once it has an outcome, its status before that —
 *  and in words what a reader would open it to learn. */
function GoalStanding({
  goal,
  waits,
  waitsOnOther,
  t,
}: {
  readonly goal: GoalRunWire;
  readonly waits: boolean;
  readonly waitsOnOther: string | null;
  readonly t: Translate;
}) {
  return (
    <span className="goal-row-standing">
      {goal.status === 'completed' && goal.outcome ? (
        <StatusChip machine="goalOutcome" status={goal.outcome} size="s" />
      ) : (
        <StatusChip machine="goalRun" status={deriveGoalRunStatus(goal)} size="s" />
      )}
      {goal.pauseReason ? (
        <span className="text-2" data-testid="goal-row-pause-reason">
          {goalPauseReasonLabel(goal.pauseReason, t)}
          {goal.pausedByAuthority === 'owner' ? t('（所有者锁定）', ' (owner hold)') : ''}
        </span>
      ) : null}
      {waits ? (
        <span className="goal-row-waits" data-testid="goal-row-waits">
          {t('等你决定', 'Waits on you')}
        </span>
      ) : waitsOnOther !== null ? (
        <span className="text-2 wrap-anywhere" data-testid="goal-row-checkpoint-waits">
          {waitsOnOther}
        </span>
      ) : null}
      {goal.refutation ? (
        <span className="text-warn" data-testid="goal-row-refuted">
          {t('事后标为没达成', 'Marked as not achieved afterwards')}
        </span>
      ) : goal.outcomeBasis ? (
        <span className="text-3">{outcomeBasisLabel(goal.outcomeBasis, t)}</span>
      ) : null}
      {goal.cleanupPending ? <span className="text-warn">{t('有残留', 'Leftovers')}</span> : null}
    </span>
  );
}

function GoalBudget({ goal, t }: { readonly goal: GoalRunWire; readonly t: Translate }) {
  const row = goalBudgetReading(goal, t);
  const percent = row.max > 0 ? Math.min(100, Math.round((row.used / row.max) * 100)) : 0;
  return (
    <span className="goal-row-budget" data-testid="goal-row-budget" data-dimension={row.key}>
      <span className={`quota-bar${percent >= 80 ? ' quota-bar-warn' : ''}`} aria-hidden="true">
        <span style={{ width: `${percent}%` }} />
      </span>
      <span className="text-3 tabular">
        {row.key === 'tokens'
          ? `${row.usedText} / ${row.maxText} Token`
          : `${row.label} ${row.usedText} / ${row.maxText}`}
      </span>
    </span>
  );
}
