import {
  type GoalDetailWire,
  type GoalLeftoversWire,
  type UnresolvedGoalActionWire,
  visibleLines,
} from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { MOVES_ON_MS } from '../../hooks/useGoalRefresh.js';
import { useResource } from '../../hooks/useResource.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import { auditHref } from '../../lib/audit.js';
import { unexpectedBaselines } from '../../lib/check-baselines.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { draftScope, forgetDraft, loadDraftValue } from '../../lib/drafts.js';
import { describeError } from '../../lib/errors.js';
import { actionKindTagText, excerpt, formatDateTime, formatRelative } from '../../lib/format.js';
import { goalOperations, isRequester } from '../../lib/goal-actions.js';
import { plannerNeedsAttention } from '../../lib/goal-planner.js';
import {
  goalBudgetRows,
  goalCheckObjectIds,
  goalPauseReasonLabel,
  goalPlanSource,
  goalStateNote,
  outcomeBasisLabel,
  planAbsenceChecks,
  planSourceParameters,
  plannerRoundsRow,
} from '../../lib/goals.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs, readGoalAcceptance } from '../../lib/router.js';
import { deriveGoalRunStatus, labelText, statusChipStyle } from '../../lib/status-tone.js';
import { checkpointsToDecide } from '../../lib/step-approvals.js';
import { ProxyOutcomeNote } from '../ProxyOutcomeNote.js';
import { useGatekeeperNames } from '../approvals/useDirectoryNames.js';
import { useObjectLabels } from '../graph/useObjectLabels.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { KeyValue, type KeyValueItem } from '../kit/key-value.js';
import { Notice } from '../kit/notice.js';
import { PageHeader } from '../kit/page-header.js';
import { RefChip } from '../kit/ref-chip.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { ActionChip } from './ActionChip.js';
import { GoalAcceptanceSection } from './GoalAcceptanceSection.js';
import { GoalCostCard } from './GoalCosts.js';
import { GoalDeliverableSection } from './GoalDeliverableSection.js';
import {
  type GoalMark,
  type GoalOperationOutcome,
  GoalOperationsBar,
} from './GoalOperationsBar.js';
import { GoalPlanEditor, goalRevisionDraftTarget } from './GoalPlanEditor.js';
import { GoalPlannerSection } from './GoalPlannerSection.js';

import { infoTip } from '../../lib/info-tips.js';
import { GoalCheckpointWaits } from '../checkpoints/GoalCheckpointWaits.js';
import { GoalCheckpointsSection } from '../checkpoints/GoalCheckpointsSection.js';
import { GoalReconcileControls } from './GoalReconcileControls.js';
import { GoalRefutationSection, RefutedMark } from './GoalRefutation.js';
import { GoalRevisionsSection } from './GoalRevisionsSection.js';
import { GoalStepsSection } from './GoalStepsSection.js';
import { GoalUnresolvedSection } from './GoalUnresolvedSection.js';
import { PlanSource, PlanSourceParameters } from './PlanSource.js';
import { useAbsenceOperations } from './useAbsenceOperations.js';

export interface GoalDetailPageProps {
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
  readonly goalRunId: string;
}

/**
 * components/goals/GoalDetailPage (S11 GO6, read-only part): one goal (`get_goal`) on its own page
 * — what it is doing or waiting on, who asked for it, what it spent of its budget, its steps,
 * its acceptance, the actions still waiting for a person (`list_goal_unresolved_actions`), what a
 * cancel left behind, and its plan revisions, headed by the text it hands its requester when its
 * plan names one (`GoalDeliverableSection`) — and what the reader may do to it now
 * (`GoalOperationsBar`, GO5b; for a proposal, the confirm card: the plan, checks and budget below
 * with 确认并开始 / 驳回) and about each action to check (`GoalReconcileControls`), and — S11
 * GO9a — what the goal planner is doing and the revision it proposed (`GoalPlannerSection`). Revising the
 * plan (修订计划…) swaps the page's sections for the plan editor (`GoalPlanEditor`).
 *
 * A goal the reader may not see reads exactly like one that does not exist (the kernel's 404 for
 * both); the page says so without guessing which. No goal pushes exist yet: an update of one of
 * its Tasks or actions, a notification to the reader about a goal or a checkpoint, or a reconnect
 * re-reads it. A checkpoint the reader may decide (GO19a-2) stands above the overview, like the
 * page's other decisions (`GoalCheckpointsSection`); one that waits for someone else is said under
 * the status (`GoalCheckpointWaits`).
 */
export function GoalDetailPage({ http, pushes, goalRunId }: GoalDetailPageProps) {
  const t = useT();
  const loadDetail = useCallback(
    () => http.call<GoalDetailWire>('get_goal', { goalRunId }),
    [http, goalRunId],
  );
  const loadUnresolved = useCallback(async () => {
    const page = await http.call<{ items: readonly UnresolvedGoalActionWire[] }>(
      'list_goal_unresolved_actions',
      { goalRunId },
    );
    return page.items;
  }, [http, goalRunId]);
  const detail = useResource(loadDetail);
  const unresolved = useResource(loadUnresolved);
  // Console batch 11d: the check of the 验收 a link came for; read once, the page is keyed by goal.
  const [acceptanceTarget] = useState(() => readGoalAcceptance(window.location.hash));
  const gateNames = useGatekeeperNames(http);
  const identity = useWorkspaceIdentity(http);
  const viewer = {
    principalId: identity.principalId,
    isOwner: identity.role.kind === 'known' && identity.role.role === 'owner',
  };

  const reloadAll = useCallback(() => {
    void detail.reload();
    void unresolved.reload();
  }, [detail.reload, unresolved.reload]);
  // What the reader's last operation did, said on the page (the operation re-reads the goal).
  const [done, setDone] = useState<GoalOperationOutcome | null>(null);
  // The plan editor (`revise_goal`) in place of the page's sections, until it is sent or left.
  const [revising, setRevising] = useState(false);
  // Legacy 662: a revision this caller had in progress here when a session expired under it (or
  // they left the page) opens again, with what they had changed (`GoalPlanEditor`) — while the
  // goal can still be revised by them; one that no longer can drops what was kept.
  const reopenCheckedFor = useRef<string | null>(null);
  const loadedGoal = detail.state.status === 'ready' ? detail.state.data : null;
  useEffect(() => {
    const principalId = identity.principalId;
    if (principalId === null || loadedGoal === null) return;
    if (reopenCheckedFor.current === goalRunId) return;
    reopenCheckedFor.current = goalRunId;
    const scope = draftScope(principalId, goalRevisionDraftTarget(goalRunId));
    if (loadDraftValue(scope) === null) return;
    const { revise } = goalOperations(loadedGoal, { principalId, isOwner: viewer.isOwner }, t);
    // OC-0: one that waits for the platform's upgrade stays kept until then.
    if (!revise) forgetDraft(scope);
    else if (revise.disabledReason === null) setRevising(true);
  }, [identity.principalId, viewer.isOwner, loadedGoal, goalRunId, t]);
  // The goal as it was read before an operation that takes its own button away (`takesFocus`).
  const [focusOnceReread, setFocusOnceReread] = useState<GoalDetailWire | null>(null);
  const loadedGoalRef = useRef(loadedGoal);
  loadedGoalRef.current = loadedGoal;
  const onDone = useCallback(
    (outcome: GoalOperationOutcome) => {
      setDone(outcome);
      setFocusOnceReread(
        outcome.kind === 'done' && outcome.takesFocus === true ? loadedGoalRef.current : null,
      );
      setRevising(false);
      reloadAll();
      if (outcome.kind === 'done') setMovedAt(Date.now());
    },
    [reloadAll],
  );
  // GO19a-2: what an operation sets going — the next step after a checkpoint, the question asked
  // again — is the platform's next move, moments later, and no push names it: the page is read
  // again twice, then waits for pushes as before.
  const [movedAt, setMovedAt] = useState<number | null>(null);
  useEffect(() => {
    if (movedAt === null) return;
    const timers = MOVES_ON_MS.map((ms) => setTimeout(reloadAll, ms));
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [movedAt, reloadAll]);
  // Leaving the editor replaces the page under the reader's focus: it moves to what the page says
  // about the revision, so a keyboard or screen reader user hears the page changed.
  const doneRef = useRef<HTMLOutputElement>(null);
  const [focusDone, setFocusDone] = useState(false);
  const onRevised = useCallback(
    (outcome: GoalOperationOutcome) => {
      onDone(outcome);
      setFocusDone(true);
    },
    [onDone],
  );
  useEffect(() => {
    if (!focusDone || revising || doneRef.current === null) return;
    doneRef.current.focus();
    setFocusDone(false);
  });

  // Only when the button that went away had it: a reader who has moved on keeps their place.
  useEffect(() => {
    if (focusOnceReread === null || loadedGoal === focusOnceReread) return;
    // Not before the dialog has closed: a quick answer can come while it still holds the focus.
    const timer = setTimeout(() => {
      setFocusOnceReread(null);
      if (document.activeElement === document.body) doneRef.current?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [focusOnceReread, loadedGoal]);

  const data = detail.state.status === 'ready' ? detail.state.data : undefined;
  // Legacy 470: the Objects the goal's checks name by id, by name and type.
  const objectNames = useObjectLabels(http, data ? goalCheckObjectIds(data) : []);
  // S11 「门确认不存在」 B: what each absence check's "not there" rests on, beside it and on the
  // confirm card.
  const absenceOperations = useAbsenceOperations(
    http,
    data ? planAbsenceChecks(data.planRevision.plan).map((ref) => ref.check) : [],
  );
  // The Tasks and actions this goal ran, read when a push arrives rather than captured by the
  // subscription: subscribed once, a push landing between a read and the next subscription is
  // still matched against the goal as last read.
  const owned = useRef<{ tasks: ReadonlySet<string>; actions: ReadonlySet<string> }>({
    tasks: new Set(),
    actions: new Set(),
  });
  owned.current = useMemo(
    () => ({
      tasks: new Set(data?.steps.flatMap((step) => step.attempts.map((a) => a.taskId)) ?? []),
      actions: new Set(
        data?.steps.flatMap((step) => step.actions.map((a) => a.actionRequestId)) ?? [],
      ),
    }),
    [data],
  );
  useEffect(
    () =>
      pushes.onTaskUpdated((event) => {
        if (!owned.current.tasks.has(event.id)) return;
        reloadAll();
        // The step after it, a checkpoint included, starts moments later.
        setMovedAt(Date.now());
      }),
    [pushes, reloadAll],
  );
  useEffect(
    () =>
      pushes.onActionUpdated((event) => {
        if (owned.current.actions.has(event.id)) reloadAll();
      }),
    [pushes, reloadAll],
  );
  // GO19a-2: a checkpoint has no push of its own either: whoever may decide it is told, and that
  // notice is marked read when it stops waiting; the requester is told what came of it.
  const [checkpointsRead, setCheckpointsRead] = useState(0);
  const reloadCheckpoints = useCallback(() => {
    reloadAll();
    setCheckpointsRead((n) => n + 1);
  }, [reloadAll]);
  const showsCheckpoint = useRef(false);
  showsCheckpoint.current =
    data?.steps.some((step) => step.approval?.status === 'pending') === true;
  useEffect(
    () =>
      pushes.onNotificationCreated(({ notification }) => {
        const { type, id } = notification.subject;
        if (type === 'step_approval' || (type === 'goal_run' && id === goalRunId))
          reloadCheckpoints();
      }),
    [pushes, reloadCheckpoints, goalRunId],
  );
  useEffect(
    () =>
      pushes.onNotificationRead(() => {
        if (showsCheckpoint.current) reloadCheckpoints();
      }),
    [pushes, reloadCheckpoints],
  );
  useEffect(() => pushes.onResynced(reloadCheckpoints), [pushes, reloadCheckpoints]);

  const breadcrumb = breadcrumbFor('goals', t).map((crumb, index, all) =>
    index === all.length - 1 ? { ...crumb, href: hrefs.goals() } : crumb,
  );
  const refreshing = detail.state.status === 'ready' && detail.state.refreshing;
  const [refreshes, setRefreshes] = useState(0);
  const refresh = () => {
    reloadAll();
    setRefreshes((n) => n + 1);
  };
  /** `name` once the goal is read: the title, and the trail's last crumb after the list's. */
  const header = (name: string | null) => (
    <PageHeader
      breadcrumb={name === null ? breadcrumb : [...breadcrumb, { label: name }]}
      title={name ?? t('目标', 'Goal')}
      actions={
        <Button variant="ghost" aria-busy={refreshing} disabled={refreshing} onClick={refresh}>
          {t('刷新', 'Refresh')}
        </Button>
      }
    />
  );

  if (detail.state.status === 'loading') {
    return (
      <div className="page goal-page">
        {header(null)}
        <SkeletonRows count={6} label="Loading goal" testId="goal-loading" />
      </div>
    );
  }
  if (detail.state.status === 'error') {
    const notFound = describeError(detail.state.error).code === 'not_found';
    return (
      <div className="page goal-page">
        {header(null)}
        {notFound ? (
          <EmptyState
            title={t('找不到这个目标', 'Goal not found')}
            body={t(
              '它不存在，或者你看不到它：除了工作区所有者，每个人只能看到自己发起的目标。',
              'It does not exist, or you may not see it: apart from the workspace owner, everyone sees only the goals they asked for.',
            )}
            action={
              <Button variant="secondary" asChild>
                <a href={hrefs.goals()}>{t('回到目标列表', 'Back to goals')}</a>
              </Button>
            }
            testId="goal-not-found"
          />
        ) : (
          <ErrorBanner
            error={detail.state.error}
            title={t('无法加载目标', 'Could not load the goal')}
            onRetry={reloadAll}
            testId="goal-error"
          />
        )}
      </div>
    );
  }

  const goal = detail.state.data;
  const unresolvedItems = unresolved.state.status === 'ready' ? unresolved.state.data : undefined;
  const budget = goalBudgetRows(goal, t);
  const note = goalStateNote(goal, unresolvedItems, budget, t, {
    readerIsRequester: isRequester(goal, viewer),
  });
  const stoppedAgain =
    done?.kind === 'done' &&
    done.wentOnFrom !== undefined &&
    goal.status === 'paused' &&
    goal.updatedAt !== done.wentOnFrom.updatedAt;
  // S11 GO10 (coordinator on #870): the planner rounds, right after the plan revisions they share
  // a limit with — a count of their own on the card, not a budget dimension.
  const plannerRounds = plannerRoundsRow(goal, t);
  const budgetCard = plannerRounds
    ? budget.flatMap((row) => (row.key === 'revisions' ? [row, plannerRounds] : [row]))
    : budget;
  if (revising) {
    return (
      <div className="page goal-page stack" data-testid="goal-detail" data-goal-id={goal.id}>
        {header(excerpt(goal.statement, 80) ?? null)}
        {detail.state.refreshError ? (
          <ErrorBanner error={detail.state.refreshError} onRetry={reloadAll} />
        ) : null}
        <GoalPlanEditor
          goal={goal}
          http={http}
          gateNames={gateNames}
          objectNames={objectNames}
          onCancel={() => setRevising(false)}
          onDone={onRevised}
        />
      </div>
    );
  }
  const plannerFirst = plannerNeedsAttention(goal);
  const planner = (
    <GoalPlannerSection
      goal={goal}
      viewer={viewer}
      http={http}
      gateNames={gateNames}
      onDone={onDone}
    />
  );
  const refutations = (
    <GoalRefutationSection goal={goal} viewer={viewer} http={http} onDone={onDone} />
  );
  return (
    <div className="page goal-page stack" data-testid="goal-detail" data-goal-id={goal.id}>
      {header(excerpt(goal.statement, 80) ?? null)}
      {detail.state.refreshError ? (
        <ErrorBanner error={detail.state.refreshError} onRetry={reloadAll} />
      ) : null}

      <div className="row-wrap" data-testid="goal-status">
        <StatusChip machine="goalRun" status={deriveGoalRunStatus(goal)} />
        {goal.status === 'running' && checkpointsToDecide(goal).length > 0 ? (
          <span className="goal-row-waits" data-testid="goal-status-waits">
            {t('等你决定', 'Waits on you')}
          </span>
        ) : null}
        {goal.pauseReason ? (
          <span className="text-warn">
            {goalPauseReasonLabel(goal.pauseReason, t)}
            {goal.pausedByAuthority === 'owner' ? t('（所有者锁定）', ' (owner hold)') : ''}
          </span>
        ) : null}
        {goal.outcome ? <StatusChip machine="goalOutcome" status={goal.outcome} /> : null}
        {goal.refutation ? <RefutedMark testId="goal-refuted" /> : null}
        {goal.outcome && goal.outcomeBasis ? (
          <span className="text-3">{outcomeBasisLabel(goal.outcomeBasis, t)}</span>
        ) : null}
        {goal.outcome && goal.outcomeBasis ? <ProxyOutcomeNote basis={goal.outcomeBasis} /> : null}
      </div>
      {note ? (
        <Notice tone={note.tone} testId="goal-state-note">
          {note.text}
          {note.ways ? (
            <ul className="goal-ways">
              {note.ways.map((way) => (
                <li key={way}>{way}</li>
              ))}
            </ul>
          ) : null}
          {note.chat ? (
            <>
              {t('', ' ')}
              {/* C-006 TR3b (UX on #1721): only the requester, who made the scheduled task, may
                  open its conversation (as on the task's own page). */}
              {note.chat.chatId !== null && viewer.principalId === goal.onBehalfOf ? (
                <a href={hrefs.chat(note.chat.chatId)} data-testid="goal-trigger-chat-link">
                  {note.chat.text}
                </a>
              ) : (
                note.chat.text
              )}
            </>
          ) : null}
        </Notice>
      ) : null}
      <GoalCheckpointWaits
        goal={goal}
        readerId={viewer.principalId}
        http={http}
        refreshKey={checkpointsRead}
      />
      <GoalOperationsBar
        goal={goal}
        viewer={viewer}
        http={http}
        gateNames={gateNames}
        objectNames={objectNames}
        absenceOperations={absenceOperations}
        onRevise={() => {
          setDone(null);
          setRevising(true);
        }}
        onDone={onDone}
        onReread={detail.reload}
        onButtonGone={() => setFocusDone(true)}
      />
      <output className="stack-s" aria-live="polite" ref={doneRef} tabIndex={-1}>
        {/* After a 409, only once the goal is read again: a failed re-read keeps the old goal
            (its error banner above), from which nothing can be said about where it stands. */}
        {done && !(done.kind === 'stale' && (refreshing || detail.state.refreshError)) ? (
          stoppedAgain ? (
            unexpectedBaselines(goal).length > 0 ? (
              <Notice tone="warn" testId="goal-op-stopped">
                {t(
                  '目标停下了：平台先看了验收检查，和计划说的对不上，原因写在上面。',
                  'The goal stopped: the platform looked at its acceptance checks first, and they are not as the plan says. The note above says why.',
                )}
              </Notice>
            ) : null
          ) : (
            <Notice tone={done.kind === 'stale' ? 'warn' : 'info'} testId="goal-op-done">
              {done.kind === 'done'
                ? done.message
                : (done.message ?? staleText(done.before, goal, t))}
            </Notice>
          )
        ) : null}
        {done?.kind === 'done'
          ? done.notes?.map((note) => (
              <Notice key={note.text} tone={note.tone} testId="goal-op-note">
                {note.text}
              </Notice>
            ))
          : null}
      </output>
      {/* S11 GO9a: the planner's proposal is a decision the requester makes now — above the
          overview, next to the page's other decisions; with nothing to act on, below it. */}
      <GoalCheckpointsSection
        goal={goal}
        readerId={viewer.principalId}
        http={http}
        refreshKey={checkpointsRead}
        onDone={onDone}
      />
      {plannerFirst ? planner : null}
      {goal.refutation !== null ? refutations : null}

      <GoalDeliverableSection goal={goal} />
      <DashboardCard title={t('概览', 'Overview')} data-testid="goal-overview">
        <KeyValue items={overviewItems(goal, http, t)} />
      </DashboardCard>
      {plannerFirst ? null : planner}

      <DashboardCard
        title={t('预算', 'Budget')}
        titleInfo={infoTip('goalBudget', t)}
        data-testid="goal-budget"
      >
        <KeyValue
          items={budgetCard.map((row) => {
            const pct = row.max > 0 ? Math.min(100, Math.round((row.used / row.max) * 100)) : 0;
            return {
              key: row.key,
              label: row.label,
              value: (
                <div className="stack-s" data-testid={`goal-budget-${row.key}`}>
                  <span className="tabular" data-testid={`goal-budget-${row.key}-amount`}>
                    {row.usedText} / {row.maxText}
                  </span>
                  {row.max > 0 ? (
                    <span className={`quota-bar${pct >= 80 ? ' quota-bar-warn' : ''}`}>
                      <span style={{ width: `${pct}%` }} />
                    </span>
                  ) : null}
                  {row.note === undefined ? null : (
                    <span className="text-2 text-small" data-testid={`goal-budget-${row.key}-note`}>
                      {row.note}
                    </span>
                  )}
                </div>
              ),
            };
          })}
        />
      </DashboardCard>
      <GoalCostCard http={http} goal={goal} refreshes={refreshes} />

      <GoalUnresolvedSection
        state={
          unresolved.state.status === 'ready'
            ? { status: 'ready', items: unresolved.state.data }
            : unresolved.state.status === 'error'
              ? { status: 'error', error: unresolved.state.error }
              : { status: 'loading' }
        }
        paused={goal.status === 'paused'}
        controls={(action) => (
          <GoalReconcileControls
            goal={goal}
            action={action}
            viewer={viewer}
            http={http}
            onDone={onDone}
          />
        )}
        http={http}
        onRetry={() => void unresolved.reload()}
      />

      {goal.leftovers ? <Leftovers leftovers={goal.leftovers} http={http} t={t} /> : null}

      <GoalStepsSection
        detail={goal}
        http={http}
        gateNames={gateNames}
        objectNames={objectNames}
        absenceOperations={absenceOperations}
        viewer={viewer}
        onDone={onDone}
      />
      <GoalAcceptanceSection
        detail={goal}
        http={http}
        gateNames={gateNames}
        objectNames={objectNames}
        absenceOperations={absenceOperations}
        // Not before the card above has settled: one that appears later would push it away.
        target={unresolved.state.status === 'loading' ? null : acceptanceTarget}
      />
      {/* RS3: marks taken back are history, after the checks the outcome rests on. */}
      {goal.refutation === null ? refutations : null}
      <GoalRevisionsSection detail={goal} http={http} gateNames={gateNames} />
    </div>
  );
}

function overviewItems(goal: GoalDetailWire, http: CapabilityCaller, t: Translate): KeyValueItem[] {
  const items: KeyValueItem[] = [
    {
      key: 'statement',
      label: t('目标', 'Goal'),
      value: <p className="pre-wrap">{visibleLines(goal.statement)}</p>,
    },
    {
      key: 'requester',
      label: t('请求人', 'Requester'),
      value: (
        <RefChip
          kind="principal"
          id={goal.onBehalfOf}
          http={http}
          size="s"
          testId="goal-requester"
        />
      ),
    },
  ];
  // C-006: a goal a scheduled task started says which one, and opens it.
  if (goal.fromTrigger) {
    items.push({
      key: 'fromTrigger',
      label: t('来自', 'Started by'),
      value: <FromTriggerLink from={goal.fromTrigger} t={t} />,
    });
  }
  if (goal.pausedBy) {
    items.push({
      key: 'pausedBy',
      label: t('暂停人', 'Paused by'),
      value: (
        <span className="row-wrap">
          <RefChip
            kind="principal"
            id={goal.pausedBy}
            http={http}
            size="s"
            testId="goal-paused-by"
          />
          {goal.pausedByAuthority === 'owner' ? (
            <span className="text-3 text-small">
              {t('以工作区所有者身份锁定', 'A hold, as workspace owner')}
            </span>
          ) : null}
        </span>
      ),
    });
  }
  items.push(
    { key: 'createdAt', label: t('提出', 'Proposed'), value: <When iso={goal.createdAt} /> },
    {
      key: 'confirmedAt',
      label: t('确认', 'Confirmed'),
      value: goal.confirmedAt ? (
        <When iso={goal.confirmedAt} />
      ) : (
        <span className="text-3">{t('还没确认', 'Not yet')}</span>
      ),
    },
  );
  if (goal.endedAt)
    items.push({ key: 'endedAt', label: t('结束', 'Ended'), value: <When iso={goal.endedAt} /> });
  // S11 GO5d-2: a plan made from a Procedure says which version — revision 1's, the only one that
  // can be; a later revision is the requester's own edit of it.
  const source = goalPlanSource(goal.revisions);
  items.push({
    key: 'revision',
    label: t('计划', 'Plan'),
    value: (
      <span className="row-wrap">
        <span>
          {goal.currentRevision !== null
            ? t(`第 ${goal.currentRevision} 版生效中`, `v${goal.currentRevision} in force`)
            : t('第 1 版，等确认', 'v1, awaiting confirmation')}
        </span>
        {source ? (
          <span className="text-small text-3">
            {goal.currentRevision !== null && goal.currentRevision > 1 ? t('第 1 版', 'v1:') : null}{' '}
            <PlanSource source={source} testId="goal-plan-source" />
          </span>
        ) : null}
      </span>
    ),
  });
  // Legacy 454: what the plan was made with — the Procedure's start parameters, as given.
  if (planSourceParameters(source).length > 0) {
    items.push({
      key: 'parameters',
      label: t('启动参数', 'Start parameters'),
      value: <PlanSourceParameters http={http} source={source} testId="goal-plan-parameters" />,
    });
  }
  items.push({
    key: 'provenance',
    label: t('溯源', 'Provenance'),
    value: <ProvenanceLink goalRunId={goal.id} t={t} />,
  });
  return items;
}

function When({ iso }: { readonly iso: string }) {
  const t = useT();
  return (
    <>
      <time title={formatDateTime(iso)}>{formatRelative(iso, t)}</time>
      <span className="text-3"> · {formatDateTime(iso)}</span>
    </>
  );
}

function FromTriggerLink({
  from,
  t,
}: {
  readonly from: NonNullable<GoalDetailWire['fromTrigger']>;
  readonly t: Translate;
}) {
  const canOpen = useCanOpen();
  const name = t(`定时任务「${from.triggerName}」`, `The scheduled task “${from.triggerName}”`);
  if (canOpen(hrefs.trigger(from.triggerId)) === false) {
    return <span data-testid="goal-from-trigger">{name}</span>;
  }
  return (
    <a href={hrefs.trigger(from.triggerId)} data-testid="goal-from-trigger">
      {name}
    </a>
  );
}

function ProvenanceLink({ goalRunId, t }: { readonly goalRunId: string; readonly t: Translate }) {
  const canOpen = useCanOpen();
  const href = auditHref({ resourceType: 'goal_run', resourceId: goalRunId });
  if (canOpen(href) === false) {
    return (
      <span className="text-3">
        {t('你的角色看不到审计记录。', 'Your role does not see the audit log.')}
      </span>
    );
  }
  return (
    <a href={href} data-testid="goal-provenance-link">
      {t(
        '在审计里查看这个目标本身的状态变化',
        'See the changes of this goal’s own state in the audit log',
      )}
    </a>
  );
}

function Leftovers({
  leftovers,
  http,
  t,
}: {
  readonly leftovers: GoalLeftoversWire;
  readonly http: CapabilityCaller;
  readonly t: Translate;
}) {
  return (
    <DashboardCard
      title={t('取消后还在运行的', 'Still running after the cancel')}
      data-testid="goal-leftovers"
    >
      <div className="stack-s">
        <span className="text-small text-3">
          {t(
            '这些任务和动作在取消时还在运行。执行中的动作撤不回，会按原来的方式结束，结果照常进审计。',
            'These tasks and actions were still running at the cancel. An executing action cannot be taken back; it ends as it would have, and its outcome is audited as usual.',
          )}
        </span>
        {leftovers.liveTaskIds.length === 0 && leftovers.executingActions.length === 0 ? (
          <span className="text-small">{t('现在没有了。', 'None left now.')}</span>
        ) : null}
        {leftovers.liveTaskIds.map((taskId) => (
          <span key={taskId} className="row-wrap" data-testid="goal-leftover-task">
            <RefChip kind="task" id={taskId} http={http} href={hrefs.task(taskId)} size="s" />
          </span>
        ))}
        {leftovers.executingActions.map((action) => (
          <span
            key={action.actionRequestId}
            className="row-wrap"
            data-testid="goal-leftover-action"
          >
            <ActionChip
              actionRequestId={action.actionRequestId}
              name={actionKindTagText(action.actionKindTag)}
              http={http}
            />
            <RefChip kind="gatekeeper" id={action.gatekeeperId} http={http} size="s" />
          </span>
        ))}
      </div>
    </DashboardCard>
  );
}

/** After a 409: whether the goal itself had moved on (read again, its status or version differs
 *  from what the operation found), or the refusal was about something of it — a step still
 *  running or waiting, a Task still live, an action in flight or of unknown outcome (review #501
 *  on #697). */
function staleText(before: GoalMark, goal: GoalDetailWire, t: Translate): string {
  const now = labelText(statusChipStyle('goalRun', goal.status), t);
  if (before.status !== goal.status || before.updatedAt !== goal.updatedAt) {
    return t(
      `目标的状态刚变了，刚才的操作没有执行。页面已经刷新：它现在是「${now}」。`,
      `The goal had just moved on, so that was not done. The page has been refreshed: it is now ${now}.`,
    );
  }
  return t(
    `刚才的操作此刻不能执行，什么也没改；目标仍是「${now}」。通常是还有步骤在运行或等待、任务还没结束，或者有动作在进行或结果不明：先看下面的「步骤」和「待核对的动作」。`,
    `That cannot be done right now, and nothing changed; the goal is still ${now}. Usually a step still runs or waits, a task is still live, or an action is in flight or of unknown outcome: see Steps and Actions to check below.`,
  );
}
