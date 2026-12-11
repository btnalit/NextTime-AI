import type { NotificationWire } from '@nexttime/shared';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { CapabilityCaller, PushSource } from '../lib/clients.js';
import { NOTIFICATIONS_SHOWN } from '../lib/notifications.js';
import { useNotificationTriggerNames } from './useNotificationTriggerNames.js';
import { useRefreshingRead } from './useRefreshingRead.js';
import { useRoleCan } from './useRoleCan.js';

interface NotificationsPage {
  readonly items: readonly NotificationWire[];
  readonly nextCursor?: string;
  readonly unread: number;
}

const NO_NOTIFICATIONS: NotificationsPage = { items: [], unread: 0 };

interface MarkResult {
  readonly marked: number;
  readonly unread: number;
}

export interface Notifications {
  /** The newest few, newest first (`NOTIFICATIONS_SHOWN`). */
  readonly items: readonly NotificationWire[];
  /** How many of the reader's notifications are unread — all of them, not only those shown. */
  readonly unread: number;
  /** `false` until the first read answered. */
  readonly ready: boolean;
  /** Whether the reader has notifications here at all (a role that may read them). */
  readonly applies: boolean;
  /** Marks these read — the ones still unread among them; nothing is asked when none is. */
  readonly markRead: (ids: readonly string[]) => void;
  /** Marks every one up to the newest shown read; one that arrives after stays unread. */
  readonly markAllRead: () => void;
  /** The name of each scheduled task the shown ones are about, by id, once read (legacy 1035). */
  readonly triggerNames: ReadonlyMap<string, string>;
  /** Reads them again — after 通知 page marked one read, which the bell's rows may not include. */
  readonly refresh: () => void;
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * hooks/useNotifications (CB7, C-007): the reader's own notifications in this workspace — the
 * newest few and the unread count (`list_notifications`), read again when one is pushed
 * (`notification.created`), when the platform marked some read (`notification.read`, legacy 1036:
 * shown read at once), after a WS reconnect (pushes sent while it was down are lost) and when the
 * reader comes back to the tab (one they marked read elsewhere has no push). Marking read
 * (`mark_notifications_read`) changes the rows it named at once and reads again.
 *
 * `AppShell` calls it once and provides the result ({@link NotificationsProvider}); the bell reads
 * it there.
 */
export function useNotifications(http: CapabilityCaller, pushes: PushSource): Notifications {
  const can = useRoleCan(http);
  const reads = can('list_notifications') === true;
  // Asks only when the role may read them (an auditor may not); `useRefreshingRead` is not run
  // for one who may not either.
  const read = useCallback(
    () =>
      can('list_notifications') === true
        ? http.call<NotificationsPage>('list_notifications', { limit: NOTIFICATIONS_SHOWN })
        : Promise.resolve(NO_NOTIFICATIONS),
    [http, can],
  );
  const [page, refresh, change] = useRefreshingRead(reads, read, 'list_notifications');
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const changeRef = useRef(change);
  changeRef.current = change;

  useEffect(() => {
    const again = () => refreshRef.current();
    const onVisible = () => {
      if (document.visibilityState === 'visible') again();
    };
    const unsubCreated = pushes.onNotificationCreated(again);
    // Legacy 1036: every id was unread; the read after it says where the rest stand.
    const unsubRead = pushes.onNotificationRead(({ ids }) => {
      const named = new Set(ids);
      const readAt = new Date().toISOString();
      changeRef.current((held) => ({
        ...held,
        unread: Math.max(0, held.unread - named.size),
        items: held.items.map((n) => (n.readAt === null && named.has(n.id) ? { ...n, readAt } : n)),
      }));
      again();
    });
    const unsubResynced = pushes.onResynced(again);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsubCreated();
      unsubRead();
      unsubResynced();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [pushes]);

  const mark = useCallback(
    async (params: { ids: readonly string[] } | { throughId: string }) => {
      if (can('mark_notifications_read') === false) return;
      try {
        const result = await http.call<MarkResult>('mark_notifications_read', params);
        const readAt = new Date().toISOString();
        change((held) => {
          const through =
            'throughId' in params ? held.items.findIndex((n) => n.id === params.throughId) : -1;
          const named = 'ids' in params ? new Set(params.ids) : null;
          return {
            ...held,
            unread: result.unread,
            items: held.items.map((n, index) =>
              n.readAt === null &&
              (named !== null ? named.has(n.id) : through >= 0 && index >= through)
                ? { ...n, readAt }
                : n,
            ),
          };
        });
      } catch {
        // A mark that failed leaves the rows unread; the read below says where they stand.
      }
      refreshRef.current();
    },
    [http, can, change],
  );

  const items = page?.items;
  // Legacy 1035: the name of each scheduled task the shown ones are about.
  const triggerNames = useNotificationTriggerNames(http, pushes, items);

  const markRead = useCallback(
    (ids: readonly string[]) => {
      const unread = new Set((items ?? []).filter((n) => n.readAt === null).map((n) => n.id));
      const asked = ids.filter((id) => unread.has(id));
      if (asked.length > 0) void mark({ ids: asked });
    },
    [items, mark],
  );
  const markAllRead = useCallback(() => {
    const newest = items?.[0];
    if (newest !== undefined) void mark({ throughId: newest.id });
  }, [items, mark]);
  const again = useCallback(() => refreshRef.current(), []);

  return useMemo(
    () => ({
      items: items ?? [],
      unread: page?.unread ?? 0,
      ready: page !== null,
      applies: reads,
      markRead,
      markAllRead,
      triggerNames,
      refresh: again,
    }),
    [items, page, reads, markRead, markAllRead, triggerNames, again],
  );
}

const EMPTY: Notifications = {
  items: [],
  unread: 0,
  ready: false,
  applies: false,
  markRead: () => undefined,
  markAllRead: () => undefined,
  triggerNames: NO_NAMES,
  refresh: () => undefined,
};

const NotificationsContext = createContext<Notifications>(EMPTY);

/** `AppShell` provides the one result it reads. */
export const NotificationsProvider = NotificationsContext.Provider;

/** The notifications `AppShell` read — empty and not applying outside it. */
export function useNotificationsValue(): Notifications {
  return useContext(NotificationsContext);
}
