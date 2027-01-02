import type { MyActionRequestWire } from '@nexttime/shared';
import { useMemo, useState } from 'react';
import { useAnsweredFilter } from '../../hooks/useAnsweredFilter.js';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { decidersText } from '../../lib/action-deciders.js';
import { chatTitle } from '../../lib/chat-lifecycle.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { decisionReasonText } from '../../lib/decision-reason.js';
import { isInvalidParamsError } from '../../lib/errors.js';
import {
  actionKindLabel,
  actionKindRaw,
  actionKindTagText,
  formatDateTime,
  formatRelative,
  shortId,
} from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import {
  MY_REQUEST_VIEWS,
  type MyRequestView,
  askedText,
  endedAt,
  waitsForText,
} from '../../lib/my-requests.js';
import { approvalNudgeText, approvalPageUrl } from '../../lib/nudge.js';
import { type NavigateOptions, hrefs } from '../../lib/router.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { KeyValue, type KeyValueItem } from '../kit/key-value.js';
import { List, ListRow } from '../kit/list-row.js';
import { MasterDetail, nothingToPick } from '../kit/master-detail.js';
import { Notice } from '../kit/notice.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { RefChip } from '../kit/ref-chip.js';
import { RouteLink } from '../kit/route-link.js';
import { SameNameId } from '../kit/same-name-id.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { Tabs } from '../kit/tabs.js';
import { ActionFailureLine, ActionFailureNotice } from './ActionFailure.js';
import { ActionWaitingLine, ActionWaitingNotice } from './ActionWaiting.js';
import { NudgeButton } from './NudgeButton.js';
import { RequestOrigin } from './RequestOrigin.js';
import { nameOf, useGatekeeperDirectory } from './useDirectoryNames.js';

export interface MyRequestsTabProps {
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
  /** The request open in the detail pane (`#/work/approvals/mine/<id>`). */
  readonly itemId: string | undefined;
  readonly onSelectItem: (id: string | null, options?: NavigateOptions) => void;
}

const PAGE_SIZE = 50;
const LIVE = ['actionPending', 'actionUpdated'] as const;

/**
 * components/approvals/MyRequestsTab (C-017): 审批中心's 「我发起的」 — what the reader asked for, by
 * themselves or through an agent working for them, and where each stands: who it waits for, since
 * when, what was decided and why, and the conversation, goal or scheduled task it came from. To
 * follow, never to decide: no approval control, and no parameters (the read carries none). The
 * kernel answers with the caller's own requests whatever their role (`list_my_action_requests`),
 * so an operator's part here is theirs too, not the queue beside it.
 */
export function MyRequestsTab({ http, pushes, itemId, onSelectItem }: MyRequestsTabProps) {
  const t = useT();
  const can = useRoleCan(http);
  const reads = can('list_my_action_requests') === true;
  // Whoever gives grants and adds owners: 「nobody can approve it」 is theirs to change.
  const mendsIt = can('grant_capability') === true && can('add_member') === true;
  const [view, setView] = useState<MyRequestView>('open');
  const params = useMemo(() => ({ status: MY_REQUEST_VIEWS[view], limit: PAGE_SIZE }), [view]);
  const list = useCapabilityList<MyActionRequestWire>(http, 'list_my_action_requests', params, {
    pushes,
    reloadOn: LIVE,
    enabled: reads,
  });
  const rows = list.state.status === 'ready' ? list.state.data.items : [];
  const answered = useAnsweredFilter(view, list.state);
  // A link to a request that is not among the rows read so far (it ended, it is older, or the list
  // could not be read): read by its id. Someone else's id answers nothing.
  const inList = itemId === undefined ? undefined : rows.find((row) => row.id === itemId);
  const oneParams = useMemo(() => ({ actionRequestId: itemId }), [itemId]);
  const one = useCapabilityList<MyActionRequestWire>(http, 'list_my_action_requests', oneParams, {
    pushes,
    reloadOn: LIVE,
    enabled:
      reads && itemId !== undefined && inList === undefined && list.state.status !== 'loading',
  });
  const selected =
    inList ??
    (one.state.status === 'ready'
      ? one.state.data.items.find((row) => row.id === itemId)
      : undefined);
  const gatekeepers = useGatekeeperDirectory(http);
  const showView = (next: MyRequestView) => {
    if (next === view) return;
    setView(next);
    if (itemId !== undefined) onSelectItem(null, { replace: true });
  };

  if (can('list_my_action_requests') === false) {
    return (
      <EmptyState
        title={t('你的角色没有「我发起的」', 'Your role has no requests of its own')}
        body={t(
          '这里列的是一个人自己请求过的动作，和它们走到了哪一步。你的角色只查看，不请求动作。',
          'Here people follow the actions they asked for. Your role only reads and asks for none.',
        )}
        testId="my-requests-forbidden"
      />
    );
  }

  return (
    <>
      <div className="approvals-toolbar">
        <Tabs<MyRequestView>
          ariaLabel={t('筛选我发起的请求', 'Filter my requests')}
          value={view}
          onChange={showView}
          options={[
            { value: 'open', label: t('进行中', 'In progress'), testId: 'my-requests-open' },
            { value: 'over', label: t('已结束', 'Ended'), testId: 'my-requests-over' },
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
          <MyRequestList
            view={view}
            list={list}
            selectedId={itemId}
            onSelect={onSelectItem}
            systems={gatekeepers}
          />
        }
        detail={
          selected !== undefined ? (
            <MyRequestDetail
              key={selected.id}
              row={selected}
              http={http}
              systemName={nameOf(gatekeepers.names, selected.gatekeeperId)}
              sameNames={gatekeepers.same}
              mendsIt={mendsIt}
            />
          ) : itemId !== undefined ? (
            one.state.status === 'error' && !isInvalidParamsError(one.state.error) ? (
              <ErrorBanner
                error={one.state.error}
                title={t('无法加载该请求', 'Could not load this request')}
                onRetry={() => void one.reload()}
              />
            ) : one.state.status === 'error' ||
              (one.state.status === 'ready' && !one.state.refreshing) ? (
              // The id is all this read was given: one the kernel cannot read as an id names nothing.
              <EmptyState
                title={t('你发起的请求里没有这一条', 'This is not one of your requests')}
                body={t(
                  '它可能是别人发起的，或者链接不完整。',
                  'Someone else may have asked for it, or the link is incomplete.',
                )}
                testId="my-request-missing"
              />
            ) : (
              <SkeletonRows count={2} label={t('正在读取这条请求…', 'Loading this request…')} />
            )
          ) : nothingToPick(list.state.status, rows.length, itemId) ? null : (
            <EmptyState
              title={t('还没有选择请求', 'No request selected yet')}
              body={t(
                '选择左侧一条请求，看它走到哪一步、在等谁。',
                'Pick a request on the left to see where it stands and who it waits for.',
              )}
            />
          )
        }
        open={itemId !== undefined}
        onClose={() => onSelectItem(null)}
        sheetTitle={t('我发起的请求', 'My request')}
        detailTestId="my-request-drawer"
      />
    </>
  );
}

interface MyRequestListProps {
  readonly view: MyRequestView;
  readonly list: ReturnType<typeof useCapabilityList<MyActionRequestWire>>;
  readonly selectedId: string | undefined;
  readonly onSelect: (id: string | null) => void;
  readonly systems: ReturnType<typeof useGatekeeperDirectory>;
}

function MyRequestList({ view, list, selectedId, onSelect, systems }: MyRequestListProps) {
  const t = useT();
  if (list.state.status === 'loading') {
    return (
      <SkeletonRows
        count={4}
        label={t('正在读取你发起的请求…', 'Loading your requests…')}
        testId="my-requests-loading"
      />
    );
  }
  if (list.state.status === 'error') {
    return (
      <ErrorBanner
        error={list.state.error}
        title={t('无法加载你发起的请求', 'Could not load your requests')}
        onRetry={() => void list.reload()}
        testId="my-requests-error"
      />
    );
  }
  const { items, nextCursor } = list.state.data;
  if (items.length === 0) {
    return view === 'open' ? (
      <EmptyState
        title={t('没有进行中的请求', 'None of your requests is in progress')}
        body={t(
          '你的智能体要改动某个系统时会先提交请求，在这里能看到它在等谁批准。',
          'When your agent wants to change a system it files a request first; here you see who it waits for.',
        )}
        testId="my-requests-empty"
      />
    ) : (
      <EmptyState
        title={t('还没有结束的请求', 'None of your requests has ended yet')}
        testId="my-requests-empty"
      />
    );
  }
  return (
    <div className="stack-s">
      {list.state.refreshError ? (
        <ErrorBanner error={list.state.refreshError} onRetry={() => void list.reload()} />
      ) : null}
      <List
        ariaLabel={t('我发起的请求', 'My requests')}
        testId="my-requests-list"
        className="approval-list [&>li]:border-b-0"
      >
        {items.map((row) => (
          <ListRow
            key={row.id}
            testId="my-request-row"
            selected={row.id === selectedId}
            onSelect={() => onSelect(row.id)}
            className={`rounded-m border border-l px-3 ${
              row.id === selectedId
                ? 'border-text border-l-text bg-surface-1 shadow-raised'
                : 'border-transparent'
            }`}
          >
            <span className="approval-row-line">
              <span className="approval-row-name">{actionKindLabel(row.actionKindTag)}</span>
              {row.status === 'pending_approval' ? (
                <time className="approval-row-time" title={formatDateTime(row.requestedAt)}>
                  {askedText(row.requestedAt, t)}
                </time>
              ) : (
                <time className="approval-row-time" title={formatDateTime(endedAt(row))}>
                  {formatRelative(endedAt(row), t)}
                </time>
              )}
            </span>
            <span className="approval-row-line">
              <span className="approval-row-origin" data-gatekeeper-id={row.gatekeeperId}>
                {nameOf(systems.names, row.gatekeeperId) ?? shortId(row.gatekeeperId)}
                <SameNameId id={row.gatekeeperId} same={systems.same} />
              </span>
              <StatusChip
                machine="actionRequest"
                status={row.status}
                size="s"
                testId="my-request-status"
              />
              <StatusChip machine="blastRadius" status={row.blastRadius} size="s" />
            </span>
            {row.deciders !== null ? (
              <span className="text-small text-3" data-testid="my-request-waits-for">
                {waitsForText(row.deciders, t)}
              </span>
            ) : null}
            <ActionWaitingLine row={row} testId="my-request-queued" />
            <ActionFailureLine row={row} testId="my-request-failure" />
          </ListRow>
        ))}
      </List>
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
          title={t('无法加载更多请求', 'Could not load more requests')}
        />
      ) : null}
    </div>
  );
}

/** One request, for the person it was made for. */
function MyRequestDetail({
  row,
  http,
  systemName,
  sameNames,
  mendsIt,
}: {
  readonly row: MyActionRequestWire;
  readonly http: CapabilityCaller;
  readonly systemName: string | null;
  readonly sameNames: ReadonlySet<string>;
  readonly mendsIt: boolean;
}) {
  const t = useT();
  const waits = row.status === 'pending_approval';
  const ended = MY_REQUEST_VIEWS.over.includes(row.status);
  const facts: KeyValueItem[] = [
    {
      key: 'system',
      label: t('系统', 'System'),
      value: (
        <span>
          {systemName ?? shortId(row.gatekeeperId)}
          <SameNameId id={row.gatekeeperId} same={sameNames} />
        </span>
      ),
    },
    {
      key: 'from',
      label: t('来源', 'Source'),
      value: <MyRequestSource row={row} />,
    },
    {
      key: 'requestedAt',
      label: t('请求于', 'Requested'),
      value: <time>{formatDateTime(row.requestedAt)}</time>,
    },
    ...(row.executedAt !== null
      ? [
          {
            key: 'executedAt',
            label: t('执行于', 'Executed'),
            value: <time>{formatDateTime(row.executedAt)}</time>,
          },
        ]
      : []),
    ...(row.failedAt !== null
      ? [
          {
            key: 'failedAt',
            label: t('失败于', 'Failed'),
            value: <time>{formatDateTime(row.failedAt)}</time>,
          },
        ]
      : []),
    {
      key: 'id',
      label: t('请求编号', 'Request'),
      value: (
        <RefChip kind="actionRequest" id={row.id} name={t('本请求', 'This request')} size="s" />
      ),
    },
  ];
  return (
    <div
      className="approval-detail"
      data-testid="my-request-detail"
      data-action-request-id={row.id}
    >
      <header className="stack-s">
        <div className="approval-detail-top">
          <StatusChip
            machine="actionRequest"
            status={row.status}
            size="s"
            testId="my-request-detail-status"
          />
          <StatusChip machine="blastRadius" status={row.blastRadius} size="s" />
          {waits ? (
            <time className="text-3 text-small" title={formatDateTime(row.requestedAt)}>
              {askedText(row.requestedAt, t)}
            </time>
          ) : null}
        </div>
        <h2 className="approval-detail-title">{actionKindLabel(row.actionKindTag)}</h2>
        <p className="approval-detail-code">
          <span className="mono">{actionKindRaw(row.actionKindTag)}</span>
        </p>
      </header>
      {row.deciders !== null ? (
        <WhoDecides row={row} deciders={row.deciders} systemName={systemName} mendsIt={mendsIt} />
      ) : null}
      {/* The queue's words for an unknown outcome are for whoever reconciles it. */}
      {row.status === 'executing' && row.outcomeInDoubt !== null ? (
        <Notice tone="warn" testId="my-request-in-doubt">
          <span className="stack-s">
            <span className="font-medium">
              {t('还不知道有没有执行成功', 'Whether it ran is not known yet')}
            </span>
            <span>
              {t(
                '请求发给系统之后没有收到答复，它可能已经执行了。平台会自己去查，查到就在这里更新，不会重新执行。先别再让智能体做一遍。',
                'The system gave no answer after the call was sent, so it may have run. The platform finds out by itself and updates this; it never runs it again. Do not ask for it again yet.',
              )}
            </span>
          </span>
        </Notice>
      ) : (
        <ActionWaitingNotice row={row} testId="my-request-waiting" />
      )}
      <ActionFailureNotice
        row={row}
        check={{ system: systemName, action: actionKindTagText(row.actionKindTag) }}
        testId="my-request-outcome"
      />
      {row.decidedBy !== null || ended ? (
        <section className="approval-section" data-testid="my-request-decision">
          <h3 className="approval-section-title">{t('谁决定的', 'Who decided')}</h3>
          {row.decidedBy !== null ? (
            <span className="row-wrap">
              <RefChip
                kind="principal"
                id={row.decidedBy}
                http={http}
                size="s"
                testId="my-request-decided-by"
              />
              {row.decidedAt !== null ? (
                <time className="text-3" title={formatDateTime(row.decidedAt)}>
                  {formatRelative(row.decidedAt, t)}
                </time>
              ) : null}
            </span>
          ) : (
            <span className="text-3">{nobodyDecided(row, t)}</span>
          )}
          {row.decisionReason !== null ? (
            <span className="pre-wrap" data-testid="my-request-reason">
              {decisionReasonText(row.decisionReason, t).text}
            </span>
          ) : null}
          <RedactedNote value={row.decisionReason} testId="my-request-reason-redacted" />
        </section>
      ) : null}
      <KeyValue className="approval-facts" items={facts} />
    </div>
  );
}

/** Who a waiting request waits for, and what the reader can do about it. */
function WhoDecides({
  row,
  deciders,
  systemName,
  mendsIt,
}: {
  readonly row: MyActionRequestWire;
  readonly deciders: NonNullable<MyActionRequestWire['deciders']>;
  readonly systemName: string | null;
  readonly mendsIt: boolean;
}) {
  const t = useT();
  const canOpen = useCanOpen();
  const others = decidersText(deciders, t);
  const approval = hrefs.approval(row.id);
  if (others === null && !deciders.requesterMayDecide) {
    return (
      <Notice tone="warn" testId="my-request-nobody">
        {mendsIt ? (
          <span className="stack-s">
            <span>
              {t(
                '现在没有人能批准它：策略不让你批准自己的请求，工作区里没有别的所有者，也没有持有这个系统授权的运维。没人处理的话，到了策略规定的时间会自动过期。你可以给一位运维授权，或者再添一位所有者。',
                'Nobody can approve it now: the policy does not let you approve your own request, the workspace has no other owner, and no operator holds a grant on this system. If nobody handles it, it expires after the time the policy sets. You can grant an operator access, or add another owner.',
              )}
            </span>
            <span className="row-wrap">
              <RouteLink href={hrefs.systems()} className="link-inline" testId="my-request-grant">
                {t('去系统与授权', 'Open Systems & access')}
              </RouteLink>
              <RouteLink
                href={hrefs.members()}
                className="link-inline"
                testId="my-request-add-owner"
              >
                {t('去成员', 'Open Members')}
              </RouteLink>
            </span>
          </span>
        ) : (
          t(
            '现在没有人能批准它：工作区里没有别的所有者，也没有持有这个系统授权的运维。没人处理的话，到了策略规定的时间会自动过期。需要工作区所有者给一位运维授权，或者再添一位所有者。',
            'Nobody can approve it now: the workspace has no other owner, and no operator holds a grant on this system. If nobody handles it, it expires after the time the policy sets. A workspace owner can grant an operator access, or add another owner.',
          )
        )}
      </Notice>
    );
  }
  return (
    <section className="approval-section">
      <h3 className="approval-section-title">{t('在等谁批准', 'Who can approve it')}</h3>
      <p className="approval-sentence" data-testid="my-request-deciders">
        {others !== null
          ? t(`${others}，任何一位批准就行。`, `${others}. One approval is enough.`)
          : t('只有你自己能批准它。', 'Only you can approve it.')}
        {others !== null && deciders.requesterMayDecide
          ? t('你自己也可以批准。', ' You may approve it yourself too.')
          : null}
      </p>
      <p className="text-small text-3 m-0">
        {t(
          '没人处理的话，到了策略规定的时间会自动过期，不会被执行。',
          'If nobody handles it, it expires after the time the policy sets and never runs.',
        )}
      </p>
      <div className="row-wrap">
        {deciders.requesterMayDecide && canOpen(approval) !== false ? (
          <Button variant="secondary" size="s" asChild>
            <a href={approval} data-testid="my-request-open-approval">
              {t('去审批', 'Review it')}
            </a>
          </Button>
        ) : null}
        {others !== null ? (
          <NudgeButton
            text={approvalNudgeText(
              {
                kindText: actionKindTagText(row.actionKindTag),
                target: systemName,
                url: approvalPageUrl(row.id),
              },
              t,
            )}
            testId="my-request-nudge"
          />
        ) : null}
      </div>
    </section>
  );
}

/** Why no person's decision is on a request that ended. */
function nobodyDecided(row: MyActionRequestWire, t: ReturnType<typeof useT>): string {
  switch (row.status) {
    case 'denied':
      return t(
        '策略不允许这个动作，没有送到人手里。',
        'The policy forbids it; no person was asked.',
      );
    case 'expired':
      return t('规定时间内没有人决定，已过期，没有执行。', 'Nobody decided in time. It never ran.');
    case 'withdrawn':
      return t('没有人决定过它。', 'Nobody decided it.');
    default:
      return t('没有人工决定：按策略自动批准。', 'No human decision: auto-approved by policy.');
  }
}

/** The conversation, goal step or scheduled task a request came from. */
function MyRequestSource({ row }: { readonly row: MyActionRequestWire }) {
  const t = useT();
  const { chat, fromGoalStep, fromTrigger } = row;
  if (chat === null && fromGoalStep === undefined && fromTrigger === undefined) {
    return <span className="text-3">{t('没有对应的对话', 'No conversation')}</span>;
  }
  return (
    <span className="stack-s">
      {chat !== null ? (
        <RouteLink
          href={hrefs.chat(chat.id)}
          className="link-inline wrap-anywhere"
          testId="my-request-chat"
        >
          {t(`对话「${chatTitle(chat, t)}」`, `The chat “${chatTitle(chat, t)}”`)}
        </RouteLink>
      ) : null}
      <RequestOrigin
        {...(fromGoalStep ? { fromGoalStep } : {})}
        {...(fromTrigger ? { fromTrigger } : {})}
        opensGoal
      />
    </span>
  );
}
