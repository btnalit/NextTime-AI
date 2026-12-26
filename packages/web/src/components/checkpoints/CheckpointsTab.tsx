import type { StepApprovalView, StepApprovalWire } from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAnsweredFilter } from '../../hooks/useAnsweredFilter.js';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { excerpt, formatDateTime, formatRelative } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import type { NavigateOptions } from '../../lib/router.js';
import { expiresInText, personName, promptLine, soonestFirst } from '../../lib/step-approvals.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { List, ListRow } from '../kit/list-row.js';
import { MasterDetail, nothingToPick } from '../kit/master-detail.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { Tabs } from '../kit/tabs.js';
import { CheckpointCard } from './CheckpointCard.js';

export interface CheckpointsTabProps {
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
  readonly readerId: string | null;
  /** The checkpoint open in the detail pane (`hrefs.approvalsTab('checkpoints', id)`). */
  readonly itemId: string | undefined;
  readonly onSelectItem: (id: string | null, options?: NavigateOptions) => void;
}

const PAGE_SIZE = 50;

/**
 * components/checkpoints/CheckpointsTab (GO19a-2, design §14): 审批中心's 检查点 — the checkpoints
 * of goals the reader may decide now (their own goals' and other people's), the ones their goals
 * asked, and the ones they decided (`list_step_approvals`). A checkpoint lets a plan go on and
 * approves no action, so it is a tab of its own beside 动作, never a row among them.
 */
export function CheckpointsTab({
  http,
  pushes,
  readerId,
  itemId,
  onSelectItem,
}: CheckpointsTabProps) {
  const t = useT();
  const [view, setView] = useState<StepApprovalView>('to_decide');
  const params = useMemo(() => ({ view, limit: PAGE_SIZE }), [view]);
  const can = useRoleCan(http);
  const list = useCapabilityList<StepApprovalWire>(http, 'list_step_approvals', params, {
    enabled: can('list_step_approvals') === true,
  });
  const { reload } = list;
  const answered = useAnsweredFilter(view, list.state);
  const rows = list.state.status === 'ready' ? inOrder(view, list.state.data.items) : [];
  // No push of its own: one that comes to wait tells whoever may decide it, and marks that read
  // when it stops waiting (GO19a-1).
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = useCallback(() => {
    void reload();
    setRefreshKey((n) => n + 1);
  }, [reload]);
  useEffect(() => {
    const unsubscribe = [
      pushes.onNotificationCreated(({ notification }) => {
        if (notification.subject.type === 'step_approval') refresh();
      }),
      pushes.onNotificationRead(refresh),
      pushes.onResynced(refresh),
    ];
    return () => {
      for (const stop of unsubscribe) stop();
    };
  }, [pushes, refresh]);
  // One is on the list it was picked from: it closes with that list.
  const showView = (next: StepApprovalView) => {
    if (next === view) return;
    setView(next);
    if (itemId !== undefined) onSelectItem(null, { replace: true });
  };

  return (
    <>
      <div className="page-toolbar">
        <Tabs<StepApprovalView>
          ariaLabel={t('筛选检查点', 'Filter checkpoints')}
          value={view}
          onChange={showView}
          options={[
            {
              value: 'to_decide',
              label: t('等我决定', 'Waiting on me'),
              testId: 'checkpoints-to_decide',
            },
            {
              value: 'requested',
              label: t('我的目标里的', 'From my goals'),
              testId: 'checkpoints-requested',
            },
            {
              value: 'decided',
              label: t('我决定过的', 'Decided by me'),
              testId: 'checkpoints-decided',
            },
          ]}
        />
      </div>
      <MasterDetail
        autoSelect={{
          firstId: rows[0]?.id,
          selectedId: itemId,
          select: onSelectItem,
          filter: { key: view, answered },
        }}
        list={
          <CheckpointList view={view} list={list} selectedId={itemId} onSelect={onSelectItem} />
        }
        detail={
          itemId !== undefined ? (
            <CheckpointCard
              key={itemId}
              http={http}
              stepApprovalId={itemId}
              readerId={readerId}
              refreshKey={refreshKey}
              onDecided={() => void reload()}
              onStale={() => void reload()}
            />
          ) : nothingToPick(list.state.status, rows.length, itemId) ? null : (
            <EmptyState
              title={t('还没有选择检查点', 'No checkpoint selected yet')}
              body={t(
                '选择左侧一个检查点，看它问什么、由谁决定。',
                'Pick a checkpoint on the left to see what it asks and who decides.',
              )}
            />
          )
        }
        open={itemId !== undefined}
        onClose={() => onSelectItem(null)}
        sheetTitle={t('检查点', 'Checkpoint')}
        detailTestId="checkpoint-detail"
      />
    </>
  );
}

/** What waits for the reader, by when its time runs out (legacy 1234); the rest as read, newest first. */
function inOrder(
  view: StepApprovalView,
  items: readonly StepApprovalWire[],
): readonly StepApprovalWire[] {
  return view === 'to_decide' ? soonestFirst(items) : items;
}

function CheckpointList({
  view,
  list,
  selectedId,
  onSelect,
}: {
  readonly view: StepApprovalView;
  readonly list: ReturnType<typeof useCapabilityList<StepApprovalWire>>;
  readonly selectedId: string | undefined;
  readonly onSelect: (id: string) => void;
}) {
  const t = useT();
  if (list.state.status === 'loading') {
    return <SkeletonRows count={4} label={t('正在读取检查点…', 'Loading checkpoints…')} />;
  }
  if (list.state.status === 'error') {
    return (
      <ErrorBanner
        error={list.state.error}
        title={t('读不到检查点', 'Could not read the checkpoints')}
        onRetry={() => void list.reload()}
      />
    );
  }
  const { nextCursor } = list.state.data;
  const items = inOrder(view, list.state.data.items);
  if (items.length === 0) {
    const [title, body] = EMPTY[view](t);
    return <EmptyState title={title} body={body} testId="checkpoints-empty" />;
  }
  return (
    <div className="stack-s">
      {list.state.refreshError ? (
        <ErrorBanner error={list.state.refreshError} onRetry={() => void list.reload()} />
      ) : null}
      <List ariaLabel={t('检查点', 'Checkpoints')} testId="checkpoints-list">
        {items.map((row) => (
          <ListRow
            key={row.id}
            testId="checkpoint-row"
            selected={row.id === selectedId}
            onSelect={() => onSelect(row.id)}
          >
            <span className="row-wrap" style={{ justifyContent: 'space-between' }}>
              <StatusChip machine="stepApproval" status={row.status} size="s" />
              <RowTime row={row} t={t} />
            </span>
            <span className="wrap-anywhere">{promptLine(row.prompt)}</span>
            <span className="text-3 wrap-anywhere">
              {personName(row.requester)}
              <span className="meta-sep" />
              {excerpt(row.statement, 80)}
            </span>
          </ListRow>
        ))}
      </List>
      {list.loadMoreError !== null ? (
        <ErrorBanner
          error={list.loadMoreError}
          title={t('无法加载更多检查点', 'Could not load more checkpoints')}
          onRetry={() => void list.loadMore()}
        />
      ) : nextCursor !== undefined ? (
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
    </div>
  );
}

/** Until when it waits, or when it ended. */
function RowTime({ row, t }: { readonly row: StepApprovalWire; readonly t: Translate }) {
  const waits = row.status === 'pending';
  const at = waits ? row.expiresAt : (row.settledAt ?? row.createdAt);
  return (
    <time className="text-3" dateTime={at} title={formatDateTime(at)}>
      {waits ? expiresInText(at, t) : formatRelative(at, t)}
    </time>
  );
}

const EMPTY: Readonly<
  Record<StepApprovalView, (t: Translate) => readonly [title: string, body: string]>
> = {
  to_decide: (t) => [
    t('没有等你决定的检查点', 'No checkpoint is waiting for you'),
    t(
      '目标走到一个要你决定的检查点时，它会出现在这里，也会通知你。',
      'When a goal reaches a checkpoint that is yours to decide, it shows here and you are notified.',
    ),
  ],
  requested: (t) => [
    t('你的目标还没有问过检查点', 'Your goals have asked no checkpoint yet'),
    t(
      '计划里带检查点的目标走到那一步，就会列在这里，包括已经有结果的。',
      'When a goal of yours with a checkpoint in its plan gets there, it is listed here, also once it has a result.',
    ),
  ],
  decided: (t) => [
    t('你还没有决定过检查点', 'You have decided no checkpoint yet'),
    t('你回答过的检查点会列在这里。', 'The checkpoints you answered are listed here.'),
  ],
};
