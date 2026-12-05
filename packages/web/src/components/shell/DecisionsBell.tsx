import type { NotificationWire } from '@nexttime/shared';
import { useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useDecisionsValue } from '../../hooks/useDecisions.js';
import { useNotificationsValue } from '../../hooks/useNotifications.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import {
  type NotificationSubjectKind,
  notificationHref,
  notificationLine,
  notificationSubjectLabel,
} from '../../lib/notifications.js';
import { hrefs } from '../../lib/router.js';
import { DecisionList } from '../decisions/DecisionList.js';
import type { StatTileDeco } from '../kit/data-panel.js';
import { Icon, type IconName } from '../kit/icon.js';
import { Popover, PopoverContent, PopoverTrigger } from '../kit/popover.js';
import { Tabs } from '../kit/tabs.js';

/** How many rows the bell shows; 今天 lists them all. */
export const BELL_ROWS = 6;

type BellView = 'decisions' | 'notifications';

/**
 * components/shell/DecisionsBell (console redesign batch 1b, decision D10): the shell's bell —
 * 「等你决定」, everything waiting on the signed-in person, as a count on the bell and the oldest
 * few in a popover. The footer opens where each kind is decided. Nothing renders for a reader
 * who can decide none of it and has no notifications (D9: what cannot be used is not shown).
 *
 * CB7 (C-007): its second tab is 通知 — what happened to the reader's own things while they were
 * away (`useNotifications`). The count on the bell stays 「等你决定」's (D10: the bell, 今天 and the
 * nav badge are one number); unread notifications add a dot beside it, and the popover opens on
 * 通知 when nothing waits but something is unread.
 *
 * Reads `AppShell`'s results (`useDecisionsValue`, `useNotificationsValue`), so the bell, 今天 and
 * the nav badge move together. The footer's 「待我审批」 carries the nav badge's number
 * (`counts.approvals`: the actions the reader can decide plus the connection requests), not the
 * actions alone — two numbers under one name on the same screen read as a miscount (legacy 1023).
 */
export function DecisionsBell() {
  const t = useT();
  const decisions = useDecisionsValue();
  const notifications = useNotificationsValue();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<BellView>('decisions');
  const decides = decisions.applies;
  const notifies = notifications.applies;
  if (!decides && !notifies) return null;
  const total = decisions.counts.total;
  const unread = notifies ? notifications.unread : 0;
  const both = decides && notifies;
  const shown: BellView = !decides ? 'notifications' : !notifies ? 'decisions' : view;
  const close = () => setOpen(false);
  const onOpenChange = (next: boolean) => {
    // Opens where something is: 「等你决定」 unless nothing waits and a notification is unread.
    if (next) setView(total === 0 && unread > 0 ? 'notifications' : 'decisions');
    setOpen(next);
  };
  const decisionsTitle = t('等你决定', 'Waiting on you');
  const notificationsTitle = t('通知', 'Notifications');
  const decisionsName = decides
    ? total > 0
      ? t(`等你决定：${total} 件`, `Waiting on you: ${total}`)
      : decisionsTitle
    : null;
  const unreadName = unread > 0 ? t(`${unread} 条未读通知`, `${unread} unread`) : null;
  const name =
    decisionsName === null
      ? unreadName === null
        ? notificationsTitle
        : t(`通知：${unreadName}`, `Notifications: ${unreadName}`)
      : unreadName === null
        ? decisionsName
        : t(`${decisionsName}，${unreadName}`, `${decisionsName}, ${unreadName}`);
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="decisions-bell"
          aria-label={name}
          data-testid="decisions-bell"
          data-count={decisions.ready ? total : undefined}
          data-unread={notifies && notifications.ready ? unread : undefined}
        >
          <Icon name="bell" />
          {total > 0 ? (
            <span className="decisions-bell-count" aria-hidden="true">
              {total > 99 ? '99+' : total}
            </span>
          ) : null}
          {unread > 0 ? (
            <span
              className="decisions-bell-dot"
              aria-hidden="true"
              data-testid="notifications-dot"
            />
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        className="decisions-popover"
        aria-label={shown === 'decisions' ? decisionsTitle : notificationsTitle}
        data-testid="decisions-popover"
      >
        {both ? (
          <div className="bell-tabs">
            <Tabs
              ariaLabel={t('等你决定与通知', 'Waiting on you and notifications')}
              value={view}
              onChange={setView}
              options={[
                {
                  value: 'decisions',
                  label: decisionsTitle,
                  count: decisions.ready && total > 0 ? total : undefined,
                  testId: 'bell-tab-decisions',
                },
                {
                  value: 'notifications',
                  label: notificationsTitle,
                  count: unread > 0 ? unread : undefined,
                  testId: 'bell-tab-notifications',
                },
              ]}
            />
          </div>
        ) : null}
        {shown === 'decisions' ? (
          <DecisionsPane title={decisionsTitle} onOpen={close} />
        ) : (
          <NotificationsPane title={notificationsTitle} onOpen={close} />
        )}
      </PopoverContent>
    </Popover>
  );
}

interface PaneProps {
  readonly title: string;
  /** Runs when a row or a link is opened — the popover closes. */
  readonly onOpen: () => void;
}

function DecisionsPane({ title, onOpen }: PaneProps) {
  const t = useT();
  const canOpen = useCanOpen();
  const { items, counts, actionCount, ready } = useDecisionsValue();
  const total = counts.total;
  const shown = items.slice(0, BELL_ROWS);
  const more = items.length - shown.length;
  const approvalsHref = hrefs.approvals();
  const goalsHref = hrefs.goals();
  const todayHref = hrefs.today();
  return (
    <>
      <div className="decisions-popover-head">
        <span className="decisions-popover-title">{title}</span>
        {ready && total > 0 ? (
          <span className="decisions-popover-total">{t(`${total} 件`, `${total}`)}</span>
        ) : null}
      </div>
      {!ready ? (
        <p className="decisions-popover-note">{t('正在读取…', 'Loading…')}</p>
      ) : items.length === 0 ? (
        <div className="decisions-empty" data-testid="decisions-empty">
          <span className="decisions-empty-mark" aria-hidden="true">
            <Icon name="check" size="s" />
          </span>
          <span className="decisions-empty-title">
            {t('现在没有等你决定的事', 'Nothing is waiting on you')}
          </span>
          <span className="decisions-empty-sub">
            {t(
              '有审批、连接申请或目标需要你决定时，会出现在这里。',
              'Approvals, connection requests and goals that need you show up here.',
            )}
          </span>
        </div>
      ) : (
        <DecisionList items={shown} label={title} onOpen={onOpen} testId="decisions-list" />
      )}
      {more > 0 && canOpen(todayHref) !== false ? (
        <a href={todayHref} className="decisions-more" onClick={onOpen}>
          {t(`还有 ${more} 件，在「今天」看全部`, `${more} more — see them all on Today`)}
        </a>
      ) : null}
      <div className="decisions-popover-foot">
        {actionCount !== null && canOpen(approvalsHref) !== false ? (
          <a href={approvalsHref} onClick={onOpen}>
            {t('待我审批', 'My approvals')}
            <b>{counts.approvals}</b>
          </a>
        ) : null}
        {canOpen(goalsHref) !== false ? (
          <a href={goalsHref} onClick={onOpen}>
            {t('目标', 'Goals')}
            <b>{counts.goals}</b>
          </a>
        ) : null}
      </div>
    </>
  );
}

/** Each subject's mark: an icon in a decorative tile, as 「等你决定」's rows (`DecisionList`). */
const SUBJECT_MARK: Readonly<
  Record<NotificationSubjectKind, { icon: IconName; deco: StatTileDeco }>
> = {
  action_request: { icon: 'approvals', deco: 'violet' },
  task: { icon: 'tasks', deco: 'cyan' },
  goal_run: { icon: 'flag', deco: 'blue' },
  workspace: { icon: 'sparkle', deco: 'indigo' },
  trigger: { icon: 'clock', deco: 'pink' },
};

function NotificationsPane({ title, onOpen }: PaneProps) {
  const t = useT();
  const { items, unread, ready, markAllRead } = useNotificationsValue();
  return (
    <>
      <div className="decisions-popover-head">
        <span className="decisions-popover-title">{title}</span>
        {ready && unread > 0 ? (
          <button
            type="button"
            className="notifications-mark-all"
            onClick={markAllRead}
            data-testid="notifications-mark-all"
          >
            {t('全部标为已读', 'Mark all read')}
          </button>
        ) : null}
      </div>
      {!ready ? (
        <p className="decisions-popover-note">{t('正在读取…', 'Loading…')}</p>
      ) : items.length === 0 ? (
        <div className="decisions-empty" data-testid="notifications-empty">
          <span className="decisions-empty-mark" aria-hidden="true">
            <Icon name="check" size="s" />
          </span>
          <span className="decisions-empty-title">{t('还没有通知', 'No notifications yet')}</span>
          <span className="decisions-empty-sub">
            {t(
              '你的任务失败、目标结束或暂停、动作请求有了结果、定时任务被跳过或暂停时，会出现在这里。',
              'When your task fails, your goal ends or pauses, your action request is decided, or your scheduled task is skipped or paused, it shows up here.',
            )}
          </span>
        </div>
      ) : (
        <ul className="decision-list notification-list" aria-label={title}>
          {items.map((notification) => (
            <NotificationRow key={notification.id} notification={notification} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </>
  );
}

function NotificationRow({
  notification,
  onOpen,
}: {
  readonly notification: NotificationWire;
  readonly onOpen: () => void;
}) {
  const t = useT();
  const canOpen = useCanOpen();
  const { markRead, triggerNames } = useNotificationsValue();
  const unread = notification.readAt === null;
  const href = notificationHref(notification, canOpen);
  const mark = SUBJECT_MARK[notification.subject.type];
  const body = (
    <>
      <span className={`decision-mark dp-deco-${mark.deco}`} aria-hidden="true">
        <Icon name={mark.icon} size="s" />
      </span>
      <span className="decision-text">
        <span className="decision-title">{notificationLine(notification, t)}</span>
        <span className="decision-meta">
          {notificationSubjectLabel(
            notification,
            t,
            notification.subject.type === 'trigger'
              ? (triggerNames.get(notification.subject.id) ?? null)
              : null,
          )}
          <span aria-hidden="true"> · </span>
          <time dateTime={notification.createdAt} title={formatDateTime(notification.createdAt)}>
            {formatRelative(notification.createdAt, t)}
          </time>
        </span>
      </span>
      {unread ? (
        <span className="notification-unread" data-testid="notification-unread">
          <span className="visually-hidden">{t('未读', 'Unread')}</span>
        </span>
      ) : null}
      {href !== null ? <Icon name="chevron-right" size="s" className="decision-chevron" /> : null}
    </>
  );
  return (
    <li
      className="decision-row"
      data-kind={notification.kind}
      data-unread={unread || undefined}
      data-testid="notification-row"
    >
      {href !== null ? (
        <a
          href={href}
          className="decision-link"
          onClick={() => {
            if (unread) markRead([notification.id]);
            onOpen();
          }}
        >
          {body}
        </a>
      ) : (
        <span className="decision-link">{body}</span>
      )}
    </li>
  );
}
