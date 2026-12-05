import type { NotificationWire, TriggerWire } from '@nexttime/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { CapabilityCaller, PushSource } from '../lib/clients.js';
import { NOTIFICATIONS_SHOWN } from '../lib/notifications.js';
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
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * hooks/useNotifications (CB7, C-007): the reader's own notifications in this workspace — the
 * newest few and the unread count (`list_notifications`), read again when one is pushed
 * (`notification.created`), after a WS reconnect (pushes sent while it was down are lost) and when
 * the reader comes back to the tab (one marked read elsewhere has no push). Marking read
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

  useEffect(() => {
    const again = () => refreshRef.current();
    const onVisible = () => {
      if (document.visibilityState === 'visible') again();
    };
    const unsubCreated = pushes.onNotificationCreated(again);
    const unsubResynced = pushes.onResynced(again);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsubCreated();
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

  // Legacy 1035: a notification about a scheduled task carries only its id (I-N3: no text of its
  // own), so its name is read here — once per scheduled task, and kept up to date by its pushes
  // (`trigger.updated` reaches its creator, the one its notifications are for).
  const [triggerNames, setTriggerNames] = useState<ReadonlyMap<string, string>>(NO_NAMES);
  const namesRef = useRef(triggerNames);
  namesRef.current = triggerNames;
  const triggerIds = useMemo(
    () =>
      [
        ...new Set(
          (items ?? []).flatMap((n) => (n.subject.type === 'trigger' ? [n.subject.id] : [])),
        ),
      ]
        .sort()
        .join(' '),
    [items],
  );
  useEffect(() => {
    if (can('get_trigger') !== true) return;
    const wanted = triggerIds.split(' ').filter((id) => id !== '' && !namesRef.current.has(id));
    if (wanted.length === 0) return;
    let live = true;
    void Promise.all(
      wanted.map((triggerId) =>
        http.call<TriggerWire>('get_trigger', { triggerId }).then(
          (trigger) => [triggerId, trigger.name] as const,
          // One that cannot be read now shows without its name.
          () => null,
        ),
      ),
    ).then((found) => {
      if (!live) return;
      setTriggerNames((held) => {
        const next = new Map(held);
        for (const entry of found) if (entry !== null) next.set(entry[0], entry[1]);
        return next;
      });
    });
    return () => {
      live = false;
    };
  }, [triggerIds, http, can]);
  useEffect(
    () =>
      pushes.onTriggerUpdated(({ trigger }) => {
        if (namesRef.current.get(trigger.id) === undefined) return;
        if (namesRef.current.get(trigger.id) === trigger.name) return;
        setTriggerNames((held) => new Map(held).set(trigger.id, trigger.name));
      }),
    [pushes],
  );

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

  return useMemo(
    () => ({
      items: items ?? [],
      unread: page?.unread ?? 0,
      ready: page !== null,
      applies: reads,
      markRead,
      markAllRead,
      triggerNames,
    }),
    [items, page, reads, markRead, markAllRead, triggerNames],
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
};

const NotificationsContext = createContext<Notifications>(EMPTY);

/** `AppShell` provides the one result it reads. */
export const NotificationsProvider = NotificationsContext.Provider;

/** The notifications `AppShell` read — empty and not applying outside it. */
export function useNotificationsValue(): Notifications {
  return useContext(NotificationsContext);
}
