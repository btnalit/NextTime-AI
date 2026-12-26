import type { CapabilityName } from '@nexttime/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isForbiddenError } from '../lib/errors.js';
import { usePermissions } from './usePermissions.js';

/**
 * hooks/useRefreshingRead: a read that is asked again on its triggers, at most one at a time: a
 * refresh asked for while one is in flight runs once more when it settles (the in-flight read may
 * predate the change that asked, L7a-16). `null` until the first answer; a failure keeps the last
 * answer (the pages themselves show load errors — a count is a hint, not a second error channel),
 * and a refusal records the denial and stops asking.
 *
 * The third element changes the held answer in place — for a write whose answer says what changed
 * (`mark_notifications_read`), before the refresh that follows it settles.
 * The fourth is `true` from a failed read until one succeeds: the answer held is then old, or there
 * is none. A refusal is not a failure: the role reads nothing there.
 * `useDecisions` (「等你决定」) and `useNotifications` (the bell's 通知) read this way.
 */
export function useRefreshingRead<T>(
  enabled: boolean,
  read: () => Promise<T>,
  capability: CapabilityName,
): readonly [T | null, () => void, (change: (held: T) => T) => void, boolean] {
  const [value, setValue] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const permissions = usePermissions();
  const inFlight = useRef(false);
  const again = useRef(false);
  const refresh = useCallback(async () => {
    if (!enabled) return;
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    try {
      do {
        again.current = false;
        try {
          setValue(await read());
          setFailed(false);
        } catch (err) {
          if (isForbiddenError(err)) {
            permissions.markDenied(capability);
            again.current = false;
          } else {
            setFailed(true);
          }
        }
      } while (again.current);
    } finally {
      inFlight.current = false;
    }
  }, [enabled, read, capability, permissions]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const change = useCallback(
    (update: (held: T) => T) => setValue((held) => (held === null ? held : update(held))),
    [],
  );
  return [enabled ? value : null, () => void refresh(), change, enabled && failed] as const;
}
