import type { NotificationWire } from '@nexttime/shared';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { useNotificationTriggerNames } from '../../hooks/useNotificationTriggerNames.js';
import { useNotificationsValue } from '../../hooks/useNotifications.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import {
  NOTIFICATION_SUBJECT_FILTERS,
  type NotificationSubjectKind,
  notificationKindsAbout,
  notificationSubjectFilterLabel,
} from '../../lib/notifications.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { PageHeader } from '../kit/page-header.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { Tabs } from '../kit/tabs.js';
import { NotificationRow } from './NotificationRow.js';

export interface NotificationsPageProps {
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
}

type SubjectFilter = 'all' | NotificationSubjectKind;

const NONE: ReadonlySet<string> = new Set();

/**
 * components/notifications/NotificationsPage (C-036, UX on #1713): 通知 — every one of the
 * reader's notifications in this workspace, newest first (`list_notifications`), where the bell
 * shows the newest 20. Narrowed by what they are about (the kernel filters by `kind`; each subject
 * is a set of kinds, `notificationKindsAbout`) and to the unread ones, a page at a time (加载更多).
 * The rows are the bell's: opening one marks it read; here an unread one also offers 标为已读,
 * the only way to mark one the reader cannot open. 全部标为已读 is the bell's, through its newest.
 *
 * Opened from the bell's 查看全部通知, not the nav. Follows the bell's unread count
 * (`useNotificationsValue`): when it moves — a new notification pushed, one marked read in the
 * popover or another tab, a reconnect — the loaded pages are read again (`useCapabilityList`
 * re-walks as many rows as were loaded).
 */
export function NotificationsPage({ http, pushes }: NotificationsPageProps) {
  const t = useT();
  const can = useRoleCan(http);
  const bell = useNotificationsValue();
  const [subject, setSubject] = useState<SubjectFilter>('all');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const params = useMemo(
    () => ({
      ...(subject !== 'all' ? { kind: notificationKindsAbout(subject) } : {}),
      ...(unreadOnly ? { unread: true } : {}),
    }),
    [subject, unreadOnly],
  );
  const list = useCapabilityList<NotificationWire>(http, 'list_notifications', params, {
    enabled: can('list_notifications') === true,
  });
  const items = list.state.status === 'ready' ? list.state.data.items : undefined;
  const triggerNames = useNotificationTriggerNames(http, pushes, items);

  // Read again when the bell's unread count moves (not on its first read).
  const reload = list.reload;
  const seenUnread = useRef<number | null>(null);
  useEffect(() => {
    if (!bell.ready) return;
    if (seenUnread.current !== null && seenUnread.current !== bell.unread) void reload();
    seenUnread.current = bell.unread;
  }, [bell.ready, bell.unread, reload]);

  const [marking, setMarking] = useState<ReadonlySet<string>>(NONE);
  const [markError, setMarkError] = useState<unknown | null>(null);
  const mutate = list.mutate;
  const refreshBell = bell.refresh;
  const markRead = useCallback(
    async (id: string) => {
      if (can('mark_notifications_read') === false) return;
      setMarking((held) => new Set(held).add(id));
      setMarkError(null);
      try {
        await http.call('mark_notifications_read', { ids: [id] });
        const readAt = new Date().toISOString();
        mutate((data) => ({
          ...data,
          items: data.items.map((n) => (n.id === id && n.readAt === null ? { ...n, readAt } : n)),
        }));
      } catch (error) {
        setMarkError(error);
      } finally {
        setMarking((held) => {
          const next = new Set(held);
          next.delete(id);
          return next;
        });
        // The bell's count and rows follow; its count moving reads this page again.
        refreshBell();
      }
    },
    [http, can, mutate, refreshBell],
  );

  const refreshing = list.state.status === 'ready' && list.state.refreshing;
  const filtered = subject !== 'all' || unreadOnly;
  const unread = bell.ready ? bell.unread : null;
  const header = (actions?: ReactNode) => (
    <PageHeader
      breadcrumb={breadcrumbFor('notifications', t)}
      title={t('通知', 'Notifications')}
      description={t(
        '和你有关的进展：任务、目标、审批和预算。只有你自己看得到。',
        'News that concerns you: tasks, goals, approvals and budgets. Only you see it.',
      )}
      more={t(
        '与你有关的事：你的任务失败、目标结束或暂停、动作请求有了结果或等你审批、目标的检查点有了结果或等你决定、定时任务被跳过或暂停，以及工作区的预算提醒。只有你看得到自己的通知。',
        'What concerns you: your task failed, your goal ended or paused, an action request was decided or awaits your approval, a goal’s checkpoint was decided or awaits your decision, your scheduled task was skipped or paused, or the workspace neared its budget. Only you see your notifications.',
      )}
      actions={actions}
    />
  );

  // A role the kernel sends no notifications (an auditor): the list is never read, so say why
  // rather than wait (UX on #1719).
  if (can('list_notifications') === false) {
    return (
      <div className="page notifications-page">
        {header()}
        <EmptyState
          title={t('你的角色不收通知', 'Your role receives no notifications')}
          body={t(
            '通知发给成员及以上的角色：他们的任务、目标、检查点、动作请求和定时任务有了变化时会收到。',
            'Notifications go to members and above: they get one when their task, goal, checkpoint, action request or scheduled task changes.',
          )}
          testId="notifications-page-no-role"
        />
      </div>
    );
  }

  return (
    <div className="page notifications-page">
      {header(
        <>
          {/* The bell's: every one of the reader's notifications, whatever this page shows. Under a
              subject it would mark the other subjects' too, so it is offered only on 全部 (UX on
              #1719; the kernel marks by ids or up to the newest, not by kind). It comes and goes
              with new notifications and cannot be undone: it stands before 刷新, never in the place
              刷新 had. */}
          {unread !== null && unread > 0 && subject === 'all' ? (
            <Button
              variant="secondary"
              onClick={bell.markAllRead}
              data-testid="notifications-page-mark-all"
            >
              {t('全部标为已读', 'Mark all read')}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            aria-busy={refreshing}
            disabled={refreshing}
            onClick={() => void list.reload()}
          >
            {t('刷新', 'Refresh')}
          </Button>
        </>,
      )}

      <div className="page-toolbar row-wrap">
        <Tabs<SubjectFilter>
          ariaLabel={t('按对象筛选通知', 'Filter notifications by what they are about')}
          value={subject}
          onChange={setSubject}
          options={[
            { value: 'all', label: t('全部', 'All') },
            ...NOTIFICATION_SUBJECT_FILTERS.map((value) => ({
              value,
              label: notificationSubjectFilterLabel(value, t),
            })),
          ]}
        />
        <label className="checkbox">
          <input
            type="checkbox"
            checked={unreadOnly}
            onChange={(event) => setUnreadOnly(event.currentTarget.checked)}
            data-testid="notifications-unread-only"
          />
          <span>{t('只看未读', 'Unread only')}</span>
        </label>
        {unread !== null ? (
          <span className="text-3" data-testid="notifications-unread-count">
            {unread > 0 ? t(`${unread} 条未读`, `${unread} unread`) : t('全部已读', 'All read')}
          </span>
        ) : null}
      </div>

      {list.state.status === 'loading' ? (
        <SkeletonRows
          count={5}
          label={t('正在加载通知…', 'Loading notifications')}
          testId="notifications-loading"
        />
      ) : list.state.status === 'error' ? (
        <ErrorBanner
          error={list.state.error}
          title={t('无法加载通知', 'Could not load notifications')}
          onRetry={() => void list.reload()}
          testId="notifications-error"
        />
      ) : list.state.data.items.length === 0 ? (
        <EmptyState
          title={
            !filtered
              ? t('还没有通知', 'No notifications yet')
              : unreadOnly && subject === 'all'
                ? t('没有未读通知', 'No unread notifications')
                : t('没有符合筛选的通知', 'No notifications match this filter')
          }
          body={
            filtered
              ? undefined
              : t(
                  '你的任务失败、目标结束或暂停、检查点等你决定或有了结果、动作请求有了结果、定时任务被跳过或暂停时，会出现在这里。',
                  'When your task fails, your goal ends or pauses, a checkpoint waits for you or is decided, your action request is decided, or your scheduled task is skipped or paused, it shows up here.',
                )
          }
          testId="notifications-page-empty"
        />
      ) : (
        <div className="stack-s">
          {list.state.refreshError ? (
            <ErrorBanner error={list.state.refreshError} onRetry={() => void list.reload()} />
          ) : null}
          {markError !== null ? (
            <ErrorBanner
              error={markError}
              title={t('没能标为已读', 'Could not mark it read')}
              testId="notifications-mark-error"
            />
          ) : null}
          <DashboardCard padded={false}>
            <ul
              className="decision-list notification-page-list"
              aria-label={t('通知', 'Notifications')}
              data-testid="notifications-page-list"
            >
              {list.state.data.items.map((notification) => (
                <NotificationRow
                  key={notification.id}
                  notification={notification}
                  triggerName={
                    notification.subject.type === 'trigger'
                      ? (triggerNames.get(notification.subject.id) ?? null)
                      : null
                  }
                  onMarkRead={(id) => void markRead(id)}
                  markButton={can('mark_notifications_read') !== false}
                  pending={marking.has(notification.id)}
                />
              ))}
            </ul>
          </DashboardCard>
          {list.state.data.nextCursor !== undefined ? (
            <Button
              variant="secondary"
              size="s"
              aria-busy={list.loadingMore}
              disabled={list.loadingMore}
              onClick={() => void list.loadMore()}
              data-testid="notifications-more"
            >
              {t('加载更多', 'Load more')}
            </Button>
          ) : null}
          {list.loadMoreError ? (
            <ErrorBanner
              error={list.loadMoreError}
              title={t('无法加载更多通知', 'Could not load more notifications')}
              onRetry={() => void list.loadMore()}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
