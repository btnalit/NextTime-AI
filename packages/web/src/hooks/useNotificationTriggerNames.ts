import type { NotificationWire, TriggerWire } from '@nexttime/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CapabilityCaller, PushSource } from '../lib/clients.js';
import { useRoleCan } from './useRoleCan.js';

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * hooks/useNotificationTriggerNames (legacy 1035): the name of each scheduled task these
 * notifications are about, by id. A notification carries only its subject's id (I-NT3: no text of
 * its own), so the name is read here (`get_trigger`) — once per scheduled task, and kept up to
 * date by its pushes (`trigger.updated` reaches its creator, the one its notifications are for).
 * One that cannot be read now has no entry; its row shows without the name.
 *
 * The bell (`useNotifications`) and 通知 page (`NotificationsPage`) each read their own rows'.
 */
export function useNotificationTriggerNames(
  http: CapabilityCaller,
  pushes: PushSource,
  items: readonly NotificationWire[] | undefined,
): ReadonlyMap<string, string> {
  const can = useRoleCan(http);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(NO_NAMES);
  const namesRef = useRef(names);
  namesRef.current = names;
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
      setNames((held) => {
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
        setNames((held) => new Map(held).set(trigger.id, trigger.name));
      }),
    [pushes],
  );
  return names;
}
