import {
  ACTION_REQUEST_FAILURE_KIND_VALUES,
  ACTION_REQUEST_STATUS_VALUES,
  visibleLines,
} from '@nexttime/shared';
import type { ActionRequestFailureKind, ActionRequestStatus } from '@nexttime/shared';
import { useEffect, useMemo, useState } from 'react';
import { useAdminProposalCountValue } from '../hooks/useAdminProposalCount.js';
import { useAnsweredFilter } from '../hooks/useAnsweredFilter.js';
import { useAskForAccess } from '../hooks/useAskForAccess.js';
import { useCapabilityList } from '../hooks/useCapability.js';
import { useDecisionsValue } from '../hooks/useDecisions.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useRoleCan } from '../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller, PushSource } from '../lib/clients.js';
import { isForbiddenError } from '../lib/errors.js';
import {
  actionKindLabel,
  actionKindRaw,
  formatDateTime,
  formatRelative,
  shortId,
} from '../lib/format.js';
import type { ActionRequestRow } from '../lib/governance.js';
import { type Translate, useT } from '../lib/i18n.js';
import { actorRuntimeLabel } from '../lib/labels.js';
import { breadcrumbFor } from '../lib/nav.js';
import { capabilityHolders } from '../lib/role-holders.js';
import type { NavigateOptions } from '../lib/router.js';
import type { ApprovalsTab } from '../lib/router.js';
import { labelText, statusChipStyle } from '../lib/status-tone.js';
import { ActionFailureLine } from './approvals/ActionFailure.js';
import { ActionWaitingLine } from './approvals/ActionWaiting.js';
import { ApprovalDetail } from './approvals/ApprovalDetail.js';
import { ConnectionRequestsTab } from './approvals/ConnectionRequestsTab.js';
import { useApprovalQueue } from './approvals/useApprovalQueue.js';
import {
  nameOf,
  resourceScopeLabel,
  useGatekeeperDirectory,
  usePrincipalDirectory,
} from './approvals/useDirectoryNames.js';
import { AdminProposalsTab } from './catalog/AdminProposalsTab.js';
import { CheckpointsTab } from './checkpoints/CheckpointsTab.js';
import { Button } from './kit/button.js';
import { EmptyState } from './kit/empty-state.js';
import { ErrorBanner } from './kit/error-banner.js';
import { FilterBar, FilterSelect } from './kit/filter-bar.js';
import { List, ListRow } from './kit/list-row.js';
import { MasterDetail, nothingToPick } from './kit/master-detail.js';
import { PageHeader } from './kit/page-header.js';
import { RedactedNote } from './kit/redacted-note.js';
import { SameNameId } from './kit/same-name-id.js';
import { SkeletonRows } from './kit/skeleton.js';
import { StatusChip } from './kit/status-chip.js';
import { Tabs } from './kit/tabs.js';
// `useToast` stays on `components/ui/Toast` — `App.tsx` mounts that provider (not
// `kit/toast`'s own, separate context), so `kit/toast`'s hook would make the queue's
// 已批准 / 已拒绝 toasts a silent no-op (same reason as `AgentProfilePage.tsx`).
import { useToast } from './ui/Toast.js';

/** What each 审批中心 tab holds, for the page's own description (batch 4b). */
const SECTION_KIND: Readonly<
  Record<
    ApprovalsTab,
    {
      readonly shortZh: string;
      readonly shortEn: string;
      readonly zh: string;
      readonly en: string;
    }
  >
> = {
  actions: {
    shortZh: '动作',
    shortEn: 'actions',
    zh: 'Worker 提出的执行类动作（批准后由门执行）',
    en: 'execute-class actions Workers propose (approving lets the Gatekeeper run them)',
  },
  checkpoints: {
    shortZh: '检查点',
    shortEn: 'checkpoints',
    zh: '目标计划里的检查点（你同意了，计划才往下走）',
    en: 'checkpoints of goals (the plan goes on once you agree)',
  },
  proposals: {
    shortZh: '管理员提案',
    shortEn: 'admin proposals',
    zh: '管理员提案里本工作区的部分',
    en: 'this workspace’s part of admin proposals',
  },
  requests: {
    shortZh: '连接申请',
    shortEn: 'connection requests',
    zh: '成员的连接申请',
    en: 'members’ connection requests',
  },
};

/** 「动作、管理员提案和连接申请」: the last one joined by `last`, the others by `between`. */
function listOf(words: readonly string[], between: string, last: string): string {
  return words.length < 2
    ? words.join('')
    : `${words.slice(0, -1).join(between)}${last}${words[words.length - 1]}`;
}

export interface ApprovalQueuePageProps {
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
  /** The ActionRequest whose detail is open (`#/work/approvals/<id>`), if any — rendered in the
   *  wide layout's own detail pane, or in a `kit/sheet` at narrower widths. */
  readonly selectedId?: string;
  readonly onSelect: (actionRequestId: string | null, options?: NavigateOptions) => void;
  /** Console redesign batch 3 (D3): which of 审批中心's tabs is open — 动作 by default — and the
   *  admin proposal or checkpoint open in it (`hrefs.approvalsTab`). */
  readonly section?: ApprovalsTab;
  readonly sectionItemId?: string | null;
  readonly onSection?: (tab: ApprovalsTab, itemId?: string, options?: NavigateOptions) => void;
  /** `session.user?.platformRole === 'admin'`, for 管理员提案 (`AdminProposalsTab`'s own prop). */
  readonly platformAdmin?: boolean;
}

type Filter = 'pending' | 'history';
type HistoryStatusFilter = 'all' | ActionRequestStatus;
/** Legacy 331: the history narrowed to one kind of failure (`list_action_requests{failureKind}`). */
type HistoryFailureFilter = 'all' | ActionRequestFailureKind;

/** The failure kinds as a person would sort them — the same words `failureReading` uses. */
function failureKindOptionText(kind: ActionRequestFailureKind, t: Translate): string {
  switch (kind) {
    case 'not_delivered':
      return t('没发出（什么都没执行）', 'Not sent (nothing ran)');
    case 'refused':
      return t('被拒绝或执行失败', 'Refused or failed');
    case 'outcome_unknown':
      return t('结果不明（需要核对）', 'Outcome unknown (check it)');
  }
}

const HISTORY_PAGE_SIZE = 50;

/** "等待 N 分钟" / "等待 N 小时" / "等待 N 天" — a pending row's own elapsed-wait framing (distinct
 *  from `formatRelative`'s "N 分钟前", which reads as "in the past" rather than "still waiting"). */
function waitingLabel(iso: string | undefined, t: Translate): string {
  if (!iso) return t('刚刚提出', 'Just requested');
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 60_000) return t('刚刚提出', 'Just requested');
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return t(`等待 ${minutes} 分钟`, `Waiting ${minutes}m`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(`等待 ${hours} 小时`, `Waiting ${hours}h`);
  const days = Math.floor(hours / 24);
  return t(`等待 ${days} 天`, `Waiting ${days}d`);
}

/**
 * components/ApprovalQueuePage: 审批中心 Approvals — the caller's own I14-scoped queue
 * (`list_pending`, design doc §7.6/§8.5) as a master-detail layout (console redesign P3-4, V6):
 * a list pane (or, ≤1179px, a list-only page) and a detail pane/`kit/sheet` for one selected
 * ActionRequest. The queue's own state and decision handling live in `components/approvals/
 * useApprovalQueue` (console redesign P1) — it doesn't render anything.
 *
 * Selection stays URL-driven exactly as before (`selectedId`/`onSelect`, `#/work/approvals/<id>`)
 * — no auto-select. In the wide layout, nothing selected renders a `kit/empty-state` naming the
 * object instead of a blank pane.
 */
export function ApprovalQueuePage({
  http,
  pushes,
  selectedId,
  onSelect,
  section = 'actions',
  sectionItemId = null,
  onSection,
  platformAdmin = false,
}: ApprovalQueuePageProps) {
  const t = useT();
  const adminProposals = useAdminProposalCountValue();
  const decisions = useDecisionsValue();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const { principalId, role } = useWorkspaceIdentity(http);
  const ask = useAskForAccess(http);
  const toast = useToast();
  const principals = usePrincipalDirectory(http);
  const gatekeepers = useGatekeeperDirectory(http);
  const principalNames = principals.names;
  const gatekeeperNames = gatekeepers.names;
  // Member and gate ids whose name another member / gate also has: the rows show their short id.
  const sameNames = useMemo(
    () => new Set([...principals.same, ...gatekeepers.same]),
    [principals.same, gatekeepers.same],
  );
  const [filter, setFilter] = useState<Filter>('pending');
  const history = useApprovalHistory(http, filter === 'history');
  // A request is on one of the two lists: the open one goes with the list it was picked from.
  const showList = (next: Filter) => {
    if (next === filter) return;
    setFilter(next);
    if (selectedId !== undefined) onSelect(null, { replace: true });
  };
  const queue = useApprovalQueue({ http, pushes, selectedId, permissions, toast, t });
  const { pending, rows, pendingCount, forbidden, selectedRow, detailError } = queue;

  // D3: the tabs this reader's role reads, each with what waits in it.
  const showsCheckpoints = can('list_step_approvals') === true;
  const showsProposals = can('list_admin_proposal_segments') === true;
  const showsRequests = can('list_connection_requests') === true;
  const requestCount = decisions.items.filter((item) => item.kind === 'connectionRequest').length;
  const checkpointCount = decisions.items.filter((item) => item.kind === 'checkpoint').length;
  const sections: { value: ApprovalsTab; label: string; count?: number; testId: string }[] = [
    {
      value: 'actions',
      label: t('动作', 'Actions'),
      count: pendingCount > 0 ? pendingCount : undefined,
      testId: 'approvals-section-actions',
    },
    ...(showsCheckpoints
      ? [
          {
            value: 'checkpoints' as const,
            label: t('检查点', 'Checkpoints'),
            count: checkpointCount > 0 ? checkpointCount : undefined,
            testId: 'approvals-section-checkpoints',
          },
        ]
      : []),
    ...(showsProposals
      ? [
          {
            value: 'proposals' as const,
            label: t('管理员提案', 'Admin proposals'),
            count: adminProposals !== null && adminProposals > 0 ? adminProposals : undefined,
            testId: 'approvals-section-proposals',
          },
        ]
      : []),
    ...(showsRequests
      ? [
          {
            value: 'requests' as const,
            label: t('连接申请', 'Connection requests'),
            count: requestCount > 0 ? requestCount : undefined,
            testId: 'approvals-section-requests',
          },
        ]
      : []),
  ];
  const shownSection: ApprovalsTab = sections.some((option) => option.value === section)
    ? section
    : 'actions';
  // Batch 4b: the header says what the whole center holds for this reader — the kinds of tab they
  // are shown, not only the actions queue — so it still fits on 管理员提案 or 连接申请.
  const shownKinds = sections.map((option) => SECTION_KIND[option.value]);
  const more =
    sections.length > 1
      ? t(
          `等你决定的事：${shownKinds.map((kind) => kind.zh).join('、')}。`,
          `What waits for your decision: ${shownKinds.map((kind) => kind.en).join('; ')}.`,
        )
      : t(
          'Worker 在你的授权范围内提出的执行类动作；批准后由门执行。',
          'Execute-class actions Workers proposed within your scope. Approving lets the Gatekeeper run them.',
        );

  const detailContent = (
    <ApprovalDetailContent
      t={t}
      selectedId={selectedId}
      selectedRow={selectedRow}
      detailError={detailError}
      principalNames={principalNames}
      gatekeeperNames={gatekeeperNames}
      canAlwaysAllow={can('set_auto_approved_action_kind') !== false}
      callerPrincipalId={principalId}
      callerIsOwner={role.kind === 'known' && role.role === 'owner'}
      onApprove={queue.handleApprove}
      onReject={queue.handleReject}
      decisionError={selectedRow ? (queue.decision[selectedRow.id]?.error ?? null) : null}
      pendingConfirm={queue.pendingConfirm}
      onPendingChange={queue.setPendingConfirm}
    />
  );

  return (
    <div className="page approvals-page">
      <PageHeader
        breadcrumb={breadcrumbFor('approvals', t)}
        title={t('审批中心', 'Approvals')}
        description={t(
          `等你决定的${listOf(
            shownKinds.map((kind) => kind.shortZh),
            '、',
            '和',
          )}。`,
          `The ${listOf(
            shownKinds.map((kind) => kind.shortEn),
            ', ',
            ' and ',
          )} waiting for your decision.`,
        )}
        more={more}
        actions={
          shownSection === 'actions' && filter === 'pending' ? (
            <Button
              variant="ghost"
              aria-busy={pending.state.status === 'ready' && pending.state.refreshing}
              disabled={pending.state.status === 'ready' && pending.state.refreshing}
              onClick={() => void pending.reload()}
            >
              {t('刷新', 'Refresh')}
            </Button>
          ) : undefined
        }
      />

      {/* Console redesign batch 3 (refactor plan §4.2, D3): 审批中心 — everything waiting for the
          reader's decision, side by side: the actions queue, the checkpoints of goals (GO19a-2),
          the admin proposals for this workspace's owner (S11 AA4e — they used to be a note pointing
          at 能力目录), and the connection requests. Each tab shows only to a role that reads it; one tab, no strip. */}
      {sections.length > 1 ? (
        <Tabs<ApprovalsTab>
          variant="page"
          ariaLabel={t('审批中心', 'Approval center')}
          value={shownSection}
          onChange={(tab) => onSection?.(tab)}
          options={sections}
        />
      ) : null}

      {shownSection === 'proposals' ? (
        <AdminProposalsTab
          http={http}
          itemId={sectionItemId ?? undefined}
          onSelectItem={(itemId, options) => onSection?.('proposals', itemId ?? undefined, options)}
          platformAdmin={platformAdmin}
        />
      ) : shownSection === 'checkpoints' ? (
        <CheckpointsTab
          http={http}
          pushes={pushes}
          readerId={principalId}
          itemId={sectionItemId ?? undefined}
          onSelectItem={(itemId, options) =>
            onSection?.('checkpoints', itemId ?? undefined, options)
          }
        />
      ) : shownSection === 'requests' ? (
        <ConnectionRequestsTab http={http} />
      ) : (
        <>
          <div className="page-toolbar">
            <Tabs<Filter>
              ariaLabel="Filter approvals"
              value={filter}
              onChange={showList}
              options={[
                { value: 'pending', label: t('待处理', 'Pending'), count: pendingCount },
                { value: 'history', label: t('历史', 'History') },
              ]}
            />
          </div>

          <MasterDetail
            // A role that may not read the history gets no filters for a list it cannot see
            // (#559 acceptance P3).
            filters={
              filter === 'history' && !history.forbidden ? (
                <ApprovalHistoryFilters history={history} />
              ) : undefined
            }
            autoSelect={{
              firstId: filter === 'pending' ? rows[0]?.id : history.rows[0]?.id,
              selectedId,
              select: onSelect,
              filter:
                filter === 'history'
                  ? { key: history.filterKey, answered: history.answered }
                  : { key: 'pending', answered: true },
            }}
            list={
              filter === 'pending' ? (
                <PendingList
                  t={t}
                  ask={ask}
                  pending={pending}
                  rows={rows}
                  forbidden={forbidden}
                  selectedId={selectedId}
                  onSelect={onSelect}
                  principalNames={principalNames}
                  gatekeeperNames={gatekeeperNames}
                  sameNames={sameNames}
                />
              ) : (
                <ApprovalHistoryTab
                  http={http}
                  history={history}
                  selectedId={selectedId}
                  onSelect={onSelect}
                  principalNames={principalNames}
                  gatekeeperNames={gatekeeperNames}
                  sameNames={sameNames}
                />
              )
            }
            footer={
              filter === 'pending' && rows.length > 0 ? (
                <div className="md-pane-footer">
                  {t(
                    '未处理的请求会在策略规定时间后自动过期，不会被执行。',
                    'Unhandled requests automatically expire after a policy-defined window and are never executed.',
                  )}
                </div>
              ) : undefined
            }
            detail={
              (
                filter === 'pending'
                  ? nothingToPick(pending.state.status, rows.length, selectedId)
                  : nothingToPick(history.list.state.status, history.rows.length, selectedId)
              )
                ? null
                : detailContent
            }
            open={selectedId !== undefined}
            onClose={() => onSelect(null)}
            // Generic on purpose: the detail's own h2 already names the action and target, so a
            // specific sheet title would repeat it one line above (P3-4 screenshot review).
            sheetTitle={t('审批详情', 'Approval detail')}
            detailTestId="approval-drawer"
          />
        </>
      )}
    </div>
  );
}

interface ApprovalDetailContentProps {
  readonly t: Translate;
  readonly selectedId: string | undefined;
  readonly selectedRow: ActionRequestRow | undefined;
  readonly detailError: unknown | null;
  readonly principalNames: ReadonlyMap<string, string>;
  readonly gatekeeperNames: ReadonlyMap<string, string>;
  readonly callerPrincipalId: string | null;
  readonly callerIsOwner: boolean;
  readonly canAlwaysAllow: boolean;
  readonly onApprove: Parameters<typeof ApprovalDetail>[0]['onApprove'];
  readonly onReject: Parameters<typeof ApprovalDetail>[0]['onReject'];
  readonly decisionError: unknown | null;
  readonly pendingConfirm: Parameters<typeof ApprovalDetail>[0]['pending'];
  readonly onPendingChange: Parameters<typeof ApprovalDetail>[0]['onPendingChange'];
}

/** The detail pane's (wide layout) / sheet's (narrow layout) shared content — one selected
 *  ActionRequest, an error, a loading skeleton, or (nothing selected) the "pick one" empty state.
 *  The last of those is only reachable in the wide layout — the narrow layout's `Sheet` only opens
 *  once `selectedId` is set. */
function ApprovalDetailContent({
  t,
  selectedId,
  selectedRow,
  detailError,
  principalNames,
  gatekeeperNames,
  canAlwaysAllow,
  callerPrincipalId,
  callerIsOwner,
  onApprove,
  onReject,
  decisionError,
  pendingConfirm,
  onPendingChange,
}: ApprovalDetailContentProps) {
  if (selectedRow) {
    return (
      <ApprovalDetail
        key={selectedRow.id}
        row={selectedRow}
        principalNames={principalNames}
        gatekeeperNames={gatekeeperNames}
        canAlwaysAllow={canAlwaysAllow}
        callerPrincipalId={callerPrincipalId}
        callerIsOwner={callerIsOwner}
        onApprove={onApprove}
        onReject={onReject}
        error={decisionError}
        pending={pendingConfirm}
        onPendingChange={onPendingChange}
      />
    );
  }
  if (detailError) {
    return (
      <ErrorBanner error={detailError} title={t('无法加载该请求', 'Could not load this request')} />
    );
  }
  if (selectedId !== undefined) {
    return <SkeletonRows count={2} label="Loading request" />;
  }
  return (
    <EmptyState
      title={t('还没有选择审批请求', 'No approval request selected yet')}
      body={t(
        '选择左侧一条审批请求，查看动作、目标与策略。',
        'Pick a request on the left to see its action, target and policy.',
      )}
      testId="approval-drawer-empty"
    />
  );
}

interface PendingListProps {
  readonly t: Translate;
  readonly ask: ReturnType<typeof useAskForAccess>;
  readonly pending: ReturnType<typeof useApprovalQueue>['pending'];
  readonly rows: readonly ActionRequestRow[];
  readonly forbidden: boolean;
  readonly selectedId: string | undefined;
  readonly onSelect: (id: string | null) => void;
  readonly principalNames: ReadonlyMap<string, string>;
  readonly gatekeeperNames: ReadonlyMap<string, string>;
  readonly sameNames: ReadonlySet<string>;
}

function PendingList({
  t,
  ask,
  pending,
  rows,
  forbidden,
  selectedId,
  onSelect,
  principalNames,
  gatekeeperNames,
  sameNames,
}: PendingListProps) {
  if (pending.state.status === 'loading') {
    return <SkeletonRows count={4} label="Loading approvals" testId="approvals-loading" />;
  }
  if (pending.state.status === 'error') {
    if (forbidden) {
      return (
        <EmptyState
          title={t(
            `审批由${capabilityHolders('list_pending', t)}处理`,
            `Approvals are handled by ${capabilityHolders('list_pending', t)}`,
          )}
          body={`${t('你的角色看不到审批队列。', 'Your role does not see the approval queue. ')}${ask(
            'operator',
            'approve',
          )}`}
          testId="approvals-forbidden"
        />
      );
    }
    return (
      <ErrorBanner
        error={pending.state.error}
        title={t('无法加载审批队列', 'Could not load approvals')}
        onRetry={() => void pending.reload()}
        testId="approvals-error"
      />
    );
  }
  if (rows.length === 0) {
    return (
      <EmptyState
        title={t('没有等待你审批的请求', 'Nothing pending your approval')}
        body={t(
          'Worker 提出策略路由给你的执行类动作时，请求会立刻出现在这里。',
          'Requests appear here the moment a Worker proposes an execute-class action that policy routes to you.',
        )}
        testId="approvals-empty"
      />
    );
  }
  return (
    <div className="stack-s">
      {pending.state.refreshError ? (
        <ErrorBanner error={pending.state.refreshError} onRetry={() => void pending.reload()} />
      ) : null}
      <List ariaLabel="Approval requests" testId="approvals-list">
        {rows.map((row) => {
          const gateName = nameOf(gatekeeperNames, row.gatekeeperId) ?? shortId(row.gatekeeperId);
          const scopeLabel = resourceScopeLabel(row, gatekeeperNames);
          const principalName = row.onBehalfOf
            ? (nameOf(principalNames, row.onBehalfOf) ?? shortId(row.onBehalfOf))
            : null;
          return (
            <ListRow
              key={row.id}
              testId="approval-row"
              selected={row.id === selectedId}
              onSelect={() => onSelect(row.id)}
              accent={
                row.blastRadius === 'high'
                  ? 'danger'
                  : row.blastRadius === 'medium'
                    ? 'warn'
                    : undefined
              }
            >
              <span className="row-wrap" style={{ justifyContent: 'space-between' }}>
                <StatusChip
                  machine="blastRadius"
                  status={row.blastRadius}
                  size="s"
                  testId="approval-row-impact"
                />
                <time className="text-3" title={formatDateTime(row.requestedAt)}>
                  {waitingLabel(row.requestedAt, t)}
                </time>
              </span>
              {/* `data-gatekeeper-id`: how a test finds a gate-scoped row now that its scope is no
                  longer printed as text (L8a-10) — an attribute, never visible copy. */}
              <span className="wrap-anywhere" data-gatekeeper-id={row.gatekeeperId}>
                <span>{gateName}</span>
                <SameNameId id={row.gatekeeperId} same={sameNames} />
                <span className="meta-sep" />
                <span title={actionKindRaw(row.actionKindTag)}>
                  {actionKindLabel(row.actionKindTag)}
                </span>
                {scopeLabel ? (
                  <>
                    {' → '}
                    <span className="mono">{scopeLabel}</span>
                  </>
                ) : null}
              </span>
              <span className="row-wrap text-3">
                {row.actorRuntime ? (
                  <>
                    <span>{t('提出者', 'Proposed by')}</span>
                    <span className="tag">{actorRuntimeLabel(row.actorRuntime, t)}</span>
                  </>
                ) : null}
                {principalName ? (
                  <>
                    <span>{t('代表', 'on behalf of')}</span>
                    <span className="truncate">{principalName}</span>
                    {row.onBehalfOf ? <SameNameId id={row.onBehalfOf} same={sameNames} /> : null}
                  </>
                ) : null}
                {row.awaitDecision && row.status === 'pending_approval' ? (
                  <span className="chip chip-warn chip-s">{t('阻塞中', 'Blocking')}</span>
                ) : null}
                {row.suspectedSecretValues !== undefined && row.suspectedSecretValues > 0 ? (
                  <span
                    className="chip chip-warn chip-s"
                    data-testid="approval-row-credentials"
                    title={t(
                      `参数里有 ${row.suspectedSecretValues} 处疑似凭据，批准前需要核对确认`,
                      `${row.suspectedSecretValues} suspected credential value(s) in the parameters; approving needs a confirmation`,
                    )}
                  >
                    {t('含凭据', 'Credentials')}
                  </span>
                ) : null}
              </span>
            </ListRow>
          );
        })}
      </List>
    </div>
  );
}

type ApprovalHistory = ReturnType<typeof useApprovalHistory>;

/** 历史's rows and filters, held by the page: its filters sit above both panes, its rows in the
 *  list pane, and the page asks what there is to pick. Read only while the tab is open. */
function useApprovalHistory(http: CapabilityCaller, enabled: boolean) {
  const [status, setStatus] = useState<HistoryStatusFilter>('all');
  const [failure, setFailure] = useState<HistoryFailureFilter>('all');
  const params = useMemo(() => {
    const next: Record<string, unknown> = { limit: HISTORY_PAGE_SIZE };
    if (status !== 'all') next.status = status;
    if (failure !== 'all') next.failureKind = failure;
    return next;
  }, [status, failure]);
  const list = useCapabilityList<ActionRequestRow>(http, 'list_action_requests', params, {
    enabled,
  });
  const filterKey = `${status} ${failure}`;
  return {
    status,
    setStatus,
    failure,
    filterKey,
    answered: useAnsweredFilter(filterKey, list.state),
    setFailure,
    list,
    rows: list.state.status === 'ready' ? list.state.data.items : [],
    forbidden: list.state.status === 'error' && isForbiddenError(list.state.error),
  };
}

function ApprovalHistoryFilters({ history }: { readonly history: ApprovalHistory }) {
  const t = useT();
  const { status, setStatus, failure, setFailure, list } = history;
  // A failure kind is only on a failed or compensated row: any other status with a kind is an
  // empty list, so choosing a kind clears such a status rather than leaving a dead combination.
  const canFail = (value: HistoryStatusFilter) =>
    value === 'all' || value === 'failed' || value === 'compensated';
  const refreshing = list.state.status === 'ready' && list.state.refreshing;
  return (
    <FilterBar
      testId="approval-history-toolbar"
      onReset={
        status !== 'all' || failure !== 'all'
          ? () => {
              setStatus('all');
              setFailure('all');
            }
          : undefined
      }
    >
      <FilterSelect
        id="approval-history-status"
        label={t('状态', 'Status')}
        value={status}
        onChange={(value) => {
          const next = value as HistoryStatusFilter;
          setStatus(next);
          if (!canFail(next)) setFailure('all');
        }}
      >
        <option value="all">{t('全部', 'All statuses')}</option>
        {ACTION_REQUEST_STATUS_VALUES.map((value) => (
          <option key={value} value={value}>
            {labelText(statusChipStyle('actionRequest', value), t)}
          </option>
        ))}
      </FilterSelect>
      <FilterSelect
        id="approval-history-failure-kind"
        label={t('失败类别', 'Failure kind')}
        value={failure}
        onChange={(value) => {
          const next = value as HistoryFailureFilter;
          setFailure(next);
          if (next !== 'all' && !canFail(status)) setStatus('all');
        }}
        data-testid="approval-history-failure-kind"
      >
        <option value="all">{t('全部', 'Any')}</option>
        {ACTION_REQUEST_FAILURE_KIND_VALUES.map((kind) => (
          <option key={kind} value={kind}>
            {failureKindOptionText(kind, t)}
          </option>
        ))}
      </FilterSelect>
      <Button
        variant="ghost"
        aria-busy={refreshing}
        disabled={refreshing}
        onClick={() => void list.reload()}
      >
        {t('刷新', 'Refresh')}
      </Button>
    </FilterBar>
  );
}

interface ApprovalHistoryTabProps {
  readonly http: CapabilityCaller;
  readonly history: ApprovalHistory;
  readonly selectedId?: string;
  readonly onSelect: (actionRequestId: string | null, options?: NavigateOptions) => void;
  readonly principalNames: ReadonlyMap<string, string>;
  readonly gatekeeperNames: ReadonlyMap<string, string>;
  readonly sameNames: ReadonlySet<string>;
}

/**
 * `list_action_requests` (S5.5 leftover 21) — every ActionRequest regardless of status, same I14
 * visibility as `list_pending`/Pending above, status-filterable, keyset-paginated via
 * `useCapabilityList`'s `loadMore`. Its own component so the capability call only fires while this
 * tab is actually selected.
 */
function ApprovalHistoryTab({
  http,
  history,
  selectedId,
  onSelect,
  principalNames,
  gatekeeperNames,
  sameNames,
}: ApprovalHistoryTabProps) {
  const t = useT();
  const ask = useAskForAccess(http);
  const { list, rows, forbidden } = history;
  const nextCursor = list.state.status === 'ready' ? list.state.data.nextCursor : undefined;

  return (
    <div className="stack">
      {list.state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载审批历史…', 'Loading approval history')}
          testId="approval-history-loading"
        />
      ) : list.state.status === 'error' ? (
        forbidden ? (
          <EmptyState
            title={t(
              `审批历史只有${capabilityHolders('list_action_requests', t)}能看`,
              `Only ${capabilityHolders('list_action_requests', t)} see the approval history`,
            )}
            body={ask('operator', 'see')}
            testId="approval-history-forbidden"
          />
        ) : (
          <ErrorBanner
            error={list.state.error}
            title={t('无法加载审批历史', 'Could not load approval history')}
            onRetry={() => void list.reload()}
            testId="approval-history-error"
          />
        )
      ) : rows.length === 0 ? (
        <EmptyState
          title={t('还没有审批历史', 'No approval history yet')}
          body={t(
            '已决定、已执行的请求会出现在这里。',
            'Decided and executed ActionRequests will appear here.',
          )}
          testId="approval-history-empty"
        />
      ) : (
        <>
          {list.state.refreshError ? (
            <ErrorBanner error={list.state.refreshError} onRetry={() => void list.reload()} />
          ) : null}
          <List ariaLabel="Approval history" testId="approval-history-list">
            {rows.map((row) => {
              const decidedBy = row.decidedBy ?? null;
              const gateName =
                nameOf(gatekeeperNames, row.gatekeeperId) ?? shortId(row.gatekeeperId);
              const scopeLabel = resourceScopeLabel(row, gatekeeperNames);
              const principalName = row.onBehalfOf
                ? (nameOf(principalNames, row.onBehalfOf) ?? shortId(row.onBehalfOf))
                : null;
              return (
                <ListRow
                  key={row.id}
                  testId="approval-history-row"
                  selected={row.id === selectedId}
                  onSelect={() => onSelect(row.id)}
                  accent={
                    row.blastRadius === 'high'
                      ? 'danger'
                      : row.blastRadius === 'medium'
                        ? 'warn'
                        : undefined
                  }
                >
                  <span className="row-wrap" style={{ justifyContent: 'space-between' }}>
                    <span className="row-wrap">
                      <StatusChip
                        machine="blastRadius"
                        status={row.blastRadius}
                        size="s"
                        testId="approval-row-impact"
                      />
                      <StatusChip
                        machine="actionRequest"
                        status={row.status}
                        size="s"
                        testId="approval-row-status"
                      />
                    </span>
                    <time className="text-3" title={formatDateTime(row.requestedAt)}>
                      {formatRelative(row.decidedAt ?? row.requestedAt, t)}
                    </time>
                  </span>
                  <ActionWaitingLine row={row} testId="approval-history-waiting" />
                  <ActionFailureLine row={row} testId="approval-history-failure" />
                  <span className="wrap-anywhere" data-gatekeeper-id={row.gatekeeperId}>
                    <span>{gateName}</span>
                    <SameNameId id={row.gatekeeperId} same={sameNames} />
                    <span className="meta-sep" />
                    <span title={actionKindRaw(row.actionKindTag)}>
                      {actionKindLabel(row.actionKindTag)}
                    </span>
                    {scopeLabel ? (
                      <>
                        {' → '}
                        <span className="mono">{scopeLabel}</span>
                      </>
                    ) : null}
                  </span>
                  <span className="row-wrap text-3">
                    {row.actorRuntime ? (
                      <>
                        <span>{t('提出者', 'Proposed by')}</span>
                        <span className="tag">{actorRuntimeLabel(row.actorRuntime, t)}</span>
                      </>
                    ) : null}
                    {principalName ? (
                      <>
                        <span>{t('代表', 'on behalf of')}</span>
                        <span className="truncate">{principalName}</span>
                        {row.onBehalfOf ? (
                          <SameNameId id={row.onBehalfOf} same={sameNames} />
                        ) : null}
                      </>
                    ) : null}
                  </span>
                  {decidedBy ? (
                    <span className="row-wrap text-3">
                      <span>{t('决定', 'decided by')}</span>
                      {/* A plain reference, not `kit/ref-chip`: that chip's own copy button is a
                          real `<button>`, and this whole row already is one (`kit/list-row`) —
                          nesting a second interactive `<button>` inside it is invalid HTML and
                          confuses both click handling and screen readers. The full chip (with
                          copy) lives in the detail pane instead. */}
                      <span
                        className="truncate"
                        data-ref-kind="principal"
                        data-ref-id={decidedBy}
                        data-testid="approval-history-decided-by"
                      >
                        {nameOf(principalNames, decidedBy) ?? shortId(decidedBy)}
                      </span>
                      {row.decidedAt ? (
                        <time title={formatDateTime(row.decidedAt)}>
                          {formatRelative(row.decidedAt, t)}
                        </time>
                      ) : null}
                      {row.decisionReason ? (
                        <span
                          className="truncate"
                          title={visibleLines(row.decisionReason)}
                          data-testid="approval-history-reason"
                        >
                          “{visibleLines(row.decisionReason)}”
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </ListRow>
              );
            })}
          </List>
          {/* Legacy 420: a reason reads masked in the row; the line says what `[redacted]` is. */}
          <RedactedNote
            value={rows.map((row) => row.decisionReason ?? null)}
            testId="approval-history-reason-redacted"
          />
          {nextCursor !== undefined ? (
            <div className="row" style={{ justifyContent: 'center' }}>
              <Button
                variant="secondary"
                aria-busy={list.loadingMore}
                disabled={list.loadingMore}
                onClick={() => void list.loadMore()}
              >
                {t('加载更多', 'Load more')}
              </Button>
            </div>
          ) : null}
          {list.loadMoreError !== null ? (
            <ErrorBanner
              error={list.loadMoreError}
              title={t('无法加载更多审批历史', 'Could not load more approval history')}
              testId="approval-history-load-more-error"
            />
          ) : null}
        </>
      )}
    </div>
  );
}
