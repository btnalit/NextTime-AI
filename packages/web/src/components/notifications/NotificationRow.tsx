import type { NotificationWire } from '@nexttime/shared';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import {
  type NotificationSubjectKind,
  notificationHref,
  notificationLine,
  notificationSubjectLabel,
} from '../../lib/notifications.js';
import { Button } from '../kit/button.js';
import type { StatTileDeco } from '../kit/data-panel.js';
import { Icon, type IconName } from '../kit/icon.js';

/** Each subject's mark: an icon in a decorative tile, as 「等你决定」's rows (`DecisionList`). */
const SUBJECT_MARK: Readonly<
  Record<NotificationSubjectKind, { icon: IconName; deco: StatTileDeco }>
> = {
  action_request: { icon: 'approvals', deco: 'violet' },
  task: { icon: 'tasks', deco: 'cyan' },
  goal_run: { icon: 'flag', deco: 'blue' },
  step_approval: { icon: 'user', deco: 'violet' },
  workspace: { icon: 'sparkle', deco: 'indigo' },
  trigger: { icon: 'clock', deco: 'pink' },
};

export interface NotificationRowProps {
  readonly notification: NotificationWire;
  /** The scheduled task's name, when the row is about one and its name was read (legacy 1035). */
  readonly triggerName: string | null;
  /** Marks it read: on opening it, and from 标为已读 where the row offers it. */
  readonly onMarkRead: (id: string) => void;
  /** Runs when the row is opened (the bell's popover closes). */
  readonly onOpen?: () => void;
  /** 通知 page: every row has an action column, where an unread one offers 标为已读 (one it
   *  cannot open has no other way). */
  readonly markButton?: boolean;
  /** Its mark is on its way: 标为已读 waits. */
  readonly pending?: boolean;
}

/**
 * components/notifications/NotificationRow (CB7, C-007): one of the reader's notifications — the
 * line (`notificationLine`), what it is about and when, an unread mark, and a link to what it is
 * about when the reader may open it; opening an unread one marks it read. The bell's popover and
 * 通知 page show the same rows; the page adds 标为已读 on an unread one.
 */
export function NotificationRow({
  notification,
  triggerName,
  onMarkRead,
  onOpen,
  markButton = false,
  pending = false,
}: NotificationRowProps) {
  const t = useT();
  const canOpen = useCanOpen();
  const unread = notification.readAt === null;
  const href = notificationHref(notification, canOpen);
  const mark = SUBJECT_MARK[notification.subject.type];
  const line = notificationLine(notification, t);
  const body = (
    <>
      <span className={`decision-mark dp-deco-${mark.deco}`} aria-hidden="true">
        <Icon name={mark.icon} size="s" />
      </span>
      <span className="decision-text">
        <span className="decision-title">{line}</span>
        <span className="decision-meta">
          {notificationSubjectLabel(notification, t, triggerName)}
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
  const offersMark = markButton && unread;
  return (
    <li
      className={markButton ? 'decision-row notification-row-with-action' : 'decision-row'}
      data-kind={notification.kind}
      data-unread={unread || undefined}
      data-testid="notification-row"
    >
      {href !== null ? (
        <a
          href={href}
          className="decision-link"
          onClick={() => {
            if (unread) onMarkRead(notification.id);
            onOpen?.();
          }}
        >
          {body}
        </a>
      ) : (
        <span className="decision-link">{body}</span>
      )}
      {markButton ? (
        // A column of its own on every row of the page, so the unread marks and the chevrons line
        // up whether or not a row offers 标为已读 (UX on #1719).
        <span className="notification-action">
          {offersMark ? (
            <Button
              variant="ghost"
              size="s"
              // With its time: two notifications may say the same thing (UX on #1719).
              aria-label={t(
                `标为已读：${line}，${formatDateTime(notification.createdAt)}`,
                `Mark read: ${line}, ${formatDateTime(notification.createdAt)}`,
              )}
              aria-busy={pending}
              disabled={pending}
              onClick={() => onMarkRead(notification.id)}
              data-testid="notification-mark-read"
            >
              {t('标为已读', 'Mark read')}
            </Button>
          ) : null}
        </span>
      ) : null}
    </li>
  );
}
