import type { TriggerDetailWire, TriggerRevisionWire, TriggerRunWire } from '@nexttime/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapability, useCapabilityList } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { auditHref } from '../../lib/audit.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { describeError } from '../../lib/errors.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs } from '../../lib/router.js';
import {
  actionText,
  budgetText,
  formatInZone,
  proposalRevision,
  readOnlyText,
  revisionInForce,
  scheduleText,
  triggerHeld,
  triggerPauseText,
  triggerRunCauseLabel,
  triggerRunNote,
} from '../../lib/triggers.js';
import { usePrincipalNames } from '../approvals/useDirectoryNames.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { WithInfoTip } from '../kit/info-tip.js';
import { KeyValue, type KeyValueItem } from '../kit/key-value.js';
import { Notice } from '../kit/notice.js';
import { PageHeader } from '../kit/page-header.js';
import { RefChip } from '../kit/ref-chip.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { EachRun, type SeenProcedures, useSeenProcedures } from './ProcedureRuns.js';
import { type TriggerOperationOutcome, TriggerOperationsBar } from './TriggerOperationsBar.js';
import {
  TriggerProposalActions,
  TriggerProposalSummary,
  proposalAwaits,
} from './TriggerProposal.js';
import { useTriggerReader } from './useTriggerReader.js';

export interface TriggerDetailPageProps {
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
  readonly triggerId: string;
}

/** Runs shown per page of 运行记录. */
const RUNS_PAGE = 20;

/**
 * components/triggers/TriggerDetailPage (S11 TR2b, C-006): one scheduled task (`get_trigger`) on its
 * own page — whether it is on and why it is paused, what it starts and when, each run's bounds,
 * what the reader may do to it now (`TriggerOperationsBar`), every time it came due or was run by
 * hand with what that did (`list_trigger_runs`, the skipped ones too) and every revision of it.
 *
 * Its creator's page follows it live (`trigger.updated`, `trigger.run`); anyone else's — an owner
 * looking at someone else's — on 刷新 or a reconnect. One the reader may not see reads exactly like
 * one that does not exist (the kernel's 404 for both).
 */
export function TriggerDetailPage({ http, pushes, triggerId }: TriggerDetailPageProps) {
  const t = useT();
  const can = useRoleCan(http);
  const reader = useTriggerReader(http);
  const principalNames = usePrincipalNames(http);
  const detail = useCapability<TriggerDetailWire>(
    http,
    'get_trigger',
    { triggerId },
    {
      enabled: can('get_trigger') === true,
      pushes,
      reloadOn: ['triggerUpdated', 'triggerRun'],
    },
  );
  const runs = useCapabilityList<TriggerRunWire>(
    http,
    'list_trigger_runs',
    { triggerId, limit: RUNS_PAGE },
    { enabled: can('list_trigger_runs') === true, pushes, reloadOn: ['triggerRun'] },
  );
  const read = detail.state.status === 'ready' ? detail.state.data : null;
  const waiting =
    read !== null && read.pendingRevision !== null
      ? proposalRevision(read, read.pendingRevision)
      : undefined;
  const procedures = useSeenProcedures(
    http,
    [read, waiting].flatMap((shown) => (shown ? [shown.action] : [])),
  );
  const reloadAll = useCallback(() => {
    void detail.reload();
    void runs.reload();
    procedures.reload();
  }, [detail.reload, runs.reload, procedures.reload]);

  // What the reader's last operation did, said on the page (the operation re-reads it).
  const [done, setDone] = useState<TriggerOperationOutcome | null>(null);
  const doneRef = useRef<HTMLOutputElement>(null);
  const onDone = useCallback(
    (outcome: TriggerOperationOutcome) => {
      setDone(outcome);
      reloadAll();
    },
    [reloadAll],
  );
  useEffect(() => {
    if (done !== null) doneRef.current?.focus();
  }, [done]);

  const canOpen = useCanOpen();
  // The reader opened this route, so they may open the list; asked anyway, at the link.
  const listHref = canOpen(hrefs.triggers()) !== false ? hrefs.triggers() : undefined;
  const breadcrumb = [
    ...breadcrumbFor('tasks', t),
    { label: t('定时任务', 'Scheduled tasks'), href: listHref },
  ];
  const refreshing = detail.state.status === 'ready' && detail.state.refreshing;
  /** `name` once the scheduled task is read: the title, and the trail's last crumb. */
  const header = (name: string | null) => (
    <PageHeader
      breadcrumb={name === null ? breadcrumb : [...breadcrumb, { label: name }]}
      title={name ?? t('定时任务', 'Scheduled task')}
      actions={
        <Button variant="ghost" aria-busy={refreshing} disabled={refreshing} onClick={reloadAll}>
          {t('刷新', 'Refresh')}
        </Button>
      }
    />
  );

  if (detail.state.status === 'loading') {
    return (
      <div className="page trigger-page">
        {header(null)}
        <SkeletonRows
          count={6}
          label={t('正在加载定时任务…', 'Loading scheduled task')}
          testId="trigger-loading"
        />
      </div>
    );
  }
  if (detail.state.status === 'error') {
    const notFound = describeError(detail.state.error).code === 'not_found';
    return (
      <div className="page trigger-page">
        {header(null)}
        {notFound ? (
          <EmptyState
            title={t('找不到这个定时任务', 'Scheduled task not found')}
            body={t(
              '它不存在，或者你看不到它：除了工作区所有者和运维，每个人只能看到自己建的定时任务。',
              'It does not exist, or you may not see it: apart from workspace owners and operators, everyone sees only the scheduled tasks they made.',
            )}
            action={
              listHref !== undefined ? (
                <Button variant="secondary" asChild>
                  <a href={listHref}>{t('回到定时任务列表', 'Back to scheduled tasks')}</a>
                </Button>
              ) : undefined
            }
            testId="trigger-not-found"
          />
        ) : (
          <ErrorBanner
            error={detail.state.error}
            title={t('无法加载定时任务', 'Could not load the scheduled task')}
            onRetry={reloadAll}
            testId="trigger-error"
          />
        )}
      </div>
    );
  }

  const trigger = detail.state.data;
  const held = triggerHeld(trigger);
  const creator = reader.principalId === trigger.createdBy;
  const pauseText = triggerPauseText(
    trigger,
    reader.principalId,
    (id) => principalNames.get(id) ?? null,
    t,
  );
  // A person's hold names who holds it in `pauseText`; what it means for its creator still shows.
  const holdNamed = held && trigger.pauseReason === 'requested';
  const { timezone } = trigger.schedule;
  const overview: KeyValueItem[] = [
    {
      key: 'creator',
      label: (
        <WithInfoTip
          topic={infoTip('triggerCreator', t).topic}
          tip={infoTip('triggerCreator', t).text}
        >
          {t('创建人', 'Creator')}
        </WithInfoTip>
      ),
      value: (
        <RefChip
          kind="principal"
          id={trigger.createdBy}
          http={http}
          size="s"
          testId="trigger-creator"
        />
      ),
    },
    {
      key: 'action',
      label: t('每次运行', 'Each run'),
      value: (
        <EachRun
          http={http}
          action={trigger.action}
          seen={procedures.of(trigger.action)}
          own={creator}
          advice={creator && trigger.status === 'proposed'}
          testId="trigger-action"
        />
      ),
    },
    ...(trigger.action.kind === 'prompt'
      ? [
          {
            key: 'worker',
            label: t('由谁来做', 'Carried by'),
            value:
              trigger.action.workerDefinitionId !== null ? (
                <span className="row-wrap" data-testid="trigger-worker">
                  <RefChip
                    kind="workerDefinition"
                    id={trigger.action.workerDefinitionId}
                    http={http}
                    size="s"
                  />
                  <span className="text-3">
                    {t(
                      `v${trigger.action.workerVersion ?? ''} · 工作区的只读 Worker，不是你的智能体：只能读和报告`,
                      `v${trigger.action.workerVersion ?? ''} · the workspace’s read-only Worker, not your agent: it can only read and report`,
                    )}
                  </span>
                </span>
              ) : (
                <span className="text-3" data-testid="trigger-worker">
                  {t(
                    '生效时会钉住工作区里的一个只读 Worker 来做',
                    'A read-only Worker of the workspace is pinned when it is made active',
                  )}
                </span>
              ),
          },
        ]
      : []),
    {
      key: 'schedule',
      label: t('时间表', 'Schedule'),
      value: <span data-testid="trigger-schedule">{scheduleText(trigger.schedule, t)}</span>,
    },
    {
      key: 'next',
      label: t('下次运行', 'Next run'),
      value: trigger.nextRunAt ? (
        <span data-testid="trigger-next">{formatInZone(trigger.nextRunAt, timezone)}</span>
      ) : (
        <span className="text-3">
          {trigger.status === 'active'
            ? t('没有了：时间表已经走完', 'None: the schedule has run out')
            : t('它没有在生效，不会运行', 'It is not active, so it does not run')}
        </span>
      ),
    },
    {
      key: 'readOnly',
      label: t('只读', 'Read-only'),
      value: readOnlyText(trigger.readOnly, t),
    },
    // Legacy 1050: the form's sentence, for one made before the kernel denied its runs.
    {
      key: 'internet',
      label: t('公网', 'Public internet'),
      value: (
        <span data-testid="trigger-no-internet">
          {t(
            '不能直接访问：每次运行只能通过门访问已连接的系统',
            'Not reachable directly: each run reaches connected systems only through their gates',
          )}
        </span>
      ),
    },
    {
      key: 'budget',
      label: t('每次预算', 'Budget of each run'),
      value: budgetText(trigger.budget, t),
    },
    {
      key: 'failures',
      label: t('连续失败', 'Failures in a row'),
      value: t(
        `${trigger.consecutiveFailures} 次（连续 ${trigger.pauseAfterFailures} 次后平台暂停它）`,
        `${trigger.consecutiveFailures} (the platform pauses it after ${trigger.pauseAfterFailures})`,
      ),
    },
    {
      key: 'revision',
      label: t('版本', 'Revision'),
      value:
        trigger.revision !== null
          ? t(`第 ${trigger.revision} 版`, `Revision ${trigger.revision}`)
          : t('还没有确认的版本', 'None confirmed yet'),
    },
    {
      key: 'created',
      label: t('创建于', 'Created'),
      value: <When iso={trigger.createdAt} />,
    },
    ...(creator && trigger.chatId !== null
      ? [
          {
            key: 'chat',
            label: t('对话', 'Conversation'),
            value: (
              <a href={hrefs.chat(trigger.chatId)} data-testid="trigger-chat-link">
                {t('每次的目标卡片和报告写在这里', 'Each run’s goal card and report are here')}
              </a>
            ),
          },
        ]
      : []),
    {
      key: 'provenance',
      label: t('来源', 'Provenance'),
      value: <ProvenanceLink triggerId={trigger.id} />,
    },
  ];

  return (
    <div className="page trigger-page">
      {header(trigger.name)}
      <div className="row-wrap" data-testid="trigger-state">
        <StatusChip machine="trigger" status={trigger.status} testId="trigger-status" />
        {pauseText !== null ? (
          <span className="text-small text-warn" data-testid="trigger-pause-reason">
            {pauseText}
          </span>
        ) : null}
        {held && (creator || !holdNamed) ? (
          <span className="text-small text-warn" data-testid="trigger-held">
            {creator
              ? holdNamed
                ? t(
                    '你不能恢复或立即运行，要等所有者解除锁定',
                    'You can neither resume nor run it until an owner lifts the hold',
                  )
                : t(
                    '工作区所有者锁定了它：你不能恢复或立即运行，要等所有者解除',
                    'A workspace owner holds it: you can neither resume nor run it until an owner lifts the hold',
                  )
              : t('所有者锁定', 'Owner hold')}
          </span>
        ) : null}
        {held && !holdNamed && trigger.pausedBy !== null ? (
          <RefChip
            kind="principal"
            id={trigger.pausedBy}
            http={http}
            size="s"
            testId="trigger-paused-by"
          />
        ) : null}
      </div>

      {done !== null ? (
        <output
          ref={doneRef}
          tabIndex={-1}
          aria-live="polite"
          className="block"
          data-testid="trigger-op-done"
        >
          <Notice tone={done.kind === 'stale' ? 'warn' : 'info'}>
            {done.kind === 'done'
              ? done.message
              : t(
                  '它在你打开之后变了，页面已经刷新，上面是它现在的样子。',
                  'It changed after you opened it; the page has been refreshed and shows it as it is now.',
                )}
          </Notice>
        </output>
      ) : null}

      <TriggerOperationsBar trigger={trigger} viewer={reader} http={http} onDone={onDone} />

      <WaitingProposal
        trigger={trigger}
        procedures={procedures}
        viewerId={reader.principalId}
        http={http}
        onDone={onDone}
      />

      <DashboardCard title={t('概览', 'Overview')}>
        <KeyValue items={overview} testId="trigger-overview" className="definition-list-stack" />
      </DashboardCard>

      <DashboardCard title={t('运行记录', 'Runs')} data-testid="trigger-runs">
        <TriggerRuns
          runs={runs}
          timezone={timezone}
          actionKind={trigger.action.kind}
          onRetry={() => void runs.reload()}
        />
      </DashboardCard>

      <DashboardCard title={t('版本', 'Revisions')} data-testid="trigger-revisions">
        <TriggerRevisions revisions={trigger.revisions} />
      </DashboardCard>
    </div>
  );
}

function TriggerRuns({
  runs,
  timezone,
  actionKind,
  onRetry,
}: {
  readonly runs: ReturnType<typeof useCapabilityList<TriggerRunWire>>;
  readonly timezone: string;
  readonly actionKind: TriggerDetailWire['action']['kind'];
  readonly onRetry: () => void;
}) {
  const t = useT();
  if (runs.state.status === 'loading') {
    return <SkeletonRows count={3} label="Loading runs" testId="trigger-runs-loading" />;
  }
  if (runs.state.status === 'error') {
    return (
      <ErrorBanner
        error={runs.state.error}
        title={t('无法加载运行记录', 'Could not load its runs')}
        onRetry={onRetry}
      />
    );
  }
  const items = runs.state.data.items;
  if (items.length === 0) {
    return (
      <p className="text-3" data-testid="trigger-runs-empty">
        {t(
          '还没有运行过：到点或点「立即运行」后，每一次都记在这里，跳过的也记。',
          'No runs yet: each time it comes due or is run by hand is recorded here, skipped ones too.',
        )}
      </p>
    );
  }
  return (
    <div className="stack-s">
      <ul className="stack-s" aria-label={t('运行记录', 'Runs')}>
        {items.map((run) => {
          const note = triggerRunNote(run, t, actionKind);
          return (
            <li key={run.id} className="row-wrap" data-testid="trigger-run">
              <StatusChip machine="triggerRun" status={run.outcome} size="s" />
              <span className="tabular">{formatInZone(run.scheduledFor, timezone)}</span>
              <span className="text-3">{triggerRunCauseLabel(run.cause, t)}</span>
              <span className="text-3">{t(`第 ${run.revision} 版`, `rev. ${run.revision}`)}</span>
              {note !== null ? <span className="text-small text-warn">{note}</span> : null}
              {run.goalRunId !== null ? (
                <span className="row-wrap">
                  <a href={hrefs.goal(run.goalRunId)} data-testid="trigger-run-goal">
                    {t('它建的目标', 'The goal it started')}
                  </a>
                  {run.goalStatus !== null ? (
                    <StatusChip machine="goalRun" status={run.goalStatus} size="s" />
                  ) : null}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {runs.state.data.nextCursor !== undefined ? (
        <Button
          variant="secondary"
          size="s"
          aria-busy={runs.loadingMore}
          disabled={runs.loadingMore}
          onClick={() => void runs.loadMore()}
          data-testid="trigger-runs-more"
        >
          {t('更多', 'More')}
        </Button>
      ) : null}
      {runs.loadMoreError ? (
        <ErrorBanner error={runs.loadMoreError} onRetry={() => void runs.loadMore()} />
      ) : null}
    </div>
  );
}

/** The proposal waiting for its person, if any: for a new one (`proposed`), its next times and
 *  when it lapses — the overview below already holds what it is; for a change, what it changes. */
function WaitingProposal({
  trigger,
  procedures,
  viewerId,
  http,
  onDone,
}: {
  readonly trigger: TriggerDetailWire;
  readonly procedures: SeenProcedures;
  readonly viewerId: string | null;
  readonly http: CapabilityCaller;
  readonly onDone: (outcome: TriggerOperationOutcome) => void;
}) {
  const t = useT();
  if (trigger.pendingRevision === null) return null;
  const proposal = proposalRevision(trigger, trigger.pendingRevision);
  if (proposal === undefined) return null;
  const awaits = proposalAwaits(trigger, proposal, viewerId);
  if (awaits === null) return null;
  const isNew = trigger.status === 'proposed';
  return (
    <DashboardCard
      title={
        isNew
          ? t('智能体提议的定时任务', 'Proposed by the agent')
          : t(
              `智能体提议的改动 · 第 ${proposal.revision} 版`,
              `Change proposed by the agent · revision ${proposal.revision}`,
            )
      }
      data-testid="trigger-proposal"
    >
      <div className="stack-s">
        <p className="text-small" data-testid="trigger-proposal-intro">
          {awaits === 'viewer'
            ? isNew
              ? t(
                  '它还没有生效，也不会运行，等你确认。下面的「概览」就是它提议的内容。',
                  'It is not active and does not run until you confirm it. The overview below is what it proposes.',
                )
              : t(
                  '这份改动等你确认；在那之前，正在生效的版本照常运行。',
                  'This change waits for you to confirm it; until then the revision in force keeps running.',
                )
            : t(
                '它等创建人确认：只有提议所代表的那个人能确认或拒绝。',
                'It waits for its creator: only the person it was proposed for can confirm or turn it down.',
              )}
        </p>
        <TriggerProposalSummary
          http={http}
          proposal={proposal}
          inForce={isNew ? undefined : revisionInForce(trigger)}
          procedures={procedures}
          own={awaits === 'viewer'}
          onlyChanges
          testId="trigger-proposal-summary"
        />
        <TriggerProposalActions
          http={http}
          trigger={trigger}
          proposal={proposal}
          procedures={procedures}
          viewerId={viewerId}
          onDone={onDone}
        />
      </div>
    </DashboardCard>
  );
}

function TriggerRevisions({ revisions }: { readonly revisions: readonly TriggerRevisionWire[] }) {
  const t = useT();
  if (revisions.length === 0) return <p className="text-3">—</p>;
  return (
    <ul className="stack-s" aria-label={t('版本', 'Revisions')}>
      {revisions.map((revision) => (
        <li key={revision.revision} className="stack-s" data-testid="trigger-revision">
          <span className="row-wrap">
            <span className="font-medium">
              {t(`第 ${revision.revision} 版`, `Revision ${revision.revision}`)}
            </span>
            <StatusChip machine="triggerRevision" status={revision.status} size="s" />
            <span className="text-3">
              {revision.author === 'person'
                ? t('本人写的', 'Written by its person')
                : t('智能体提议的', 'Proposed by the agent')}
            </span>
            <time className="text-3" title={formatDateTime(revision.createdAt)}>
              {formatRelative(revision.createdAt, t)}
            </time>
            {revision.status === 'proposed' && revision.expiresAt !== null ? (
              <span className="text-small text-warn" data-testid="trigger-revision-expires">
                {t(
                  `${formatDateTime(revision.expiresAt)} 前不确认就作废`,
                  `lapses unless confirmed by ${formatDateTime(revision.expiresAt)}`,
                )}
              </span>
            ) : null}
          </span>
          <span className="text-small text-3">
            {revision.name} · {scheduleText(revision.schedule, t)} ·{' '}
            {actionText(revision.action, t)}
          </span>
        </li>
      ))}
    </ul>
  );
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

function ProvenanceLink({ triggerId }: { readonly triggerId: string }) {
  const t = useT();
  const canOpen = useCanOpen();
  const href = auditHref({ resourceType: 'trigger', resourceId: triggerId });
  if (canOpen(href) === false) {
    return (
      <span className="text-3">
        {t('你的角色看不到审计记录。', 'Your role does not see the audit log.')}
      </span>
    );
  }
  return (
    <a href={href} data-testid="trigger-provenance-link">
      {t('在审计里查看它的每一次改动', 'See each change to it in the audit log')}
    </a>
  );
}
