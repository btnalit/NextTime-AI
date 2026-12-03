import type {
  ActionRequestWire,
  CapabilityName,
  ConnectionRequestWire,
  GoalRunWire,
} from '@nexttime/shared';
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
import {
  type DecisionCounts,
  type DecisionItem,
  actionDecisions,
  adminProposalDecisions,
  connectionRequestDecisions,
  decisionCounts,
  goalDecisions,
  sortDecisions,
  waitsOnSomeoneElse,
} from '../lib/decisions.js';
import { isForbiddenError } from '../lib/errors.js';
import { useT } from '../lib/i18n.js';
import { useCanOpen } from './useCanOpen.js';
import { usePermissions } from './usePermissions.js';
import { useRoleCan } from './useRoleCan.js';

interface ListPage<T> {
  readonly items: readonly T[];
}

const NO_ROWS: ListPage<never> = { items: [] };

/**
 * A read that is asked again on its triggers, at most one at a time: a refresh asked for while one
 * is in flight runs once more when it settles (the in-flight read may predate the change that asked,
 * L7a-16). `null` until the first answer; a failure keeps the last answer (the
 * pages themselves show load errors — a count is a hint, not a second error channel), and a
 * refusal records the denial and stops asking.
 */
function useRefreshingRead<T>(
  enabled: boolean,
  read: () => Promise<T>,
  capability: CapabilityName,
): readonly [T | null, () => void] {
  const [value, setValue] = useState<T | null>(null);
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
        } catch (err) {
          if (isForbiddenError(err)) {
            permissions.markDenied(capability);
            again.current = false;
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
  return [enabled ? value : null, () => void refresh()] as const;
}

export interface Decisions {
  /** Oldest first. */
  readonly items: readonly DecisionItem[];
  readonly counts: DecisionCounts;
  /** Action requests pending this person's approval — 待我审批's badge until the approvals center
   *  takes in the other two kinds (batch 3); `null` for a role that does not read the queue. */
  readonly actionCount: number | null;
  /** `false` until every read this person makes has answered once. */
  readonly ready: boolean;
  /** Whether this person can decide anything at all here — the bell and 今天's list are not
   *  shown to one who cannot (D9). */
  readonly applies: boolean;
}

/**
 * hooks/useDecisions: 「等你决定」 for the signed-in person (decision D10; `lib/decisions.ts` says
 * what counts). Reads only what this role may decide — `list_pending` (operator, owner),
 * `list_connection_requests` (owner), the goals they asked for (`list_goals{onBehalfOf}`) — and
 * takes the admin-proposal count `AppShell` already reads. Asked again on approval pushes, after a
 * WS reconnect (pushes sent while it was down are lost), when the reader moves in the console and
 * when they come back to the tab: goals and connection requests have no push of their own.
 *
 * `AppShell` calls it once and provides the result ({@link DecisionsProvider}); the bell, 今天 and
 * the nav badge read the same object, so a decision taken anywhere moves all three together.
 */
export function useDecisions(
  http: CapabilityCaller,
  pushes: PushSource,
  principalId: string | null,
  adminProposalCount: number | null,
): Decisions {
  const t = useT();
  const canOpen = useCanOpen(http);
  const can = useRoleCan(http);
  const readsQueue = can('list_pending') === true;
  const readsRequests = can('list_connection_requests') === true;
  // Goals count for one who can confirm them: an auditor reads goals but has none to confirm (D9).
  const readsGoals =
    principalId !== null && can('list_goals') !== false && can('confirm_goal') !== false;

  // Each read asks only when the role may make it (`useRoleCan`);
  // `useRefreshingRead` is not run for one it may not.
  const readPending = useCallback(
    () =>
      can('list_pending') === true
        ? http.call<ListPage<ActionRequestWire>>('list_pending')
        : Promise.resolve(NO_ROWS as ListPage<ActionRequestWire>),
    [http, can],
  );
  const readRequests = useCallback(
    () =>
      can('list_connection_requests') === true
        ? http.call<ListPage<ConnectionRequestWire>>('list_connection_requests', {
            status: 'requested',
          })
        : Promise.resolve(NO_ROWS as ListPage<ConnectionRequestWire>),
    [http, can],
  );
  const readGoals = useCallback(
    () =>
      http.call<ListPage<GoalRunWire>>('list_goals', {
        onBehalfOf: principalId,
        status: ['proposed', 'paused'],
        limit: 50,
      }),
    [http, principalId],
  );

  const [pending, refreshPending] = useRefreshingRead(readsQueue, readPending, 'list_pending');
  const [requests, refreshRequests] = useRefreshingRead(
    readsRequests,
    readRequests,
    'list_connection_requests',
  );
  const [goals, refreshGoals] = useRefreshingRead(readsGoals, readGoals, 'list_goals');

  const refreshers = useRef({ refreshPending, refreshRequests, refreshGoals });
  refreshers.current = { refreshPending, refreshRequests, refreshGoals };

  useEffect(() => {
    const all = () => {
      refreshers.current.refreshPending();
      refreshers.current.refreshRequests();
      refreshers.current.refreshGoals();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') all();
    };
    const unsubPending = pushes.onActionPending(() => refreshers.current.refreshPending());
    const unsubUpdated = pushes.onActionUpdated(() => refreshers.current.refreshPending());
    const unsubResynced = pushes.onResynced(all);
    window.addEventListener('hashchange', all);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsubPending();
      unsubUpdated();
      unsubResynced();
      window.removeEventListener('hashchange', all);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [pushes]);

  return useMemo(() => {
    // The kernel gives an owner the whole queue, the requests made on their own behalf included;
    // one the policy will not let them decide waits on someone else (lib/decisions).
    const decidable = (pending?.items ?? []).filter((row) => !waitsOnSomeoneElse(row, principalId));
    const items = sortDecisions([
      ...actionDecisions(decidable, t, canOpen),
      ...connectionRequestDecisions(requests?.items ?? [], t, canOpen),
      ...adminProposalDecisions(adminProposalCount, t, canOpen),
      ...goalDecisions(goals?.items ?? [], t, canOpen),
    ]);
    const ready =
      (!readsQueue || pending !== null) &&
      (!readsRequests || requests !== null) &&
      (!readsGoals || goals !== null);
    return {
      items,
      counts: decisionCounts(items, adminProposalCount),
      actionCount: readsQueue && pending !== null ? decidable.length : null,
      ready,
      applies: readsQueue || readsRequests || readsGoals || adminProposalCount !== null,
    };
  }, [
    pending,
    requests,
    goals,
    adminProposalCount,
    readsQueue,
    readsRequests,
    readsGoals,
    principalId,
    t,
    canOpen,
  ]);
}

const EMPTY: Decisions = {
  items: [],
  counts: { approvals: 0, goals: 0, total: 0 },
  actionCount: null,
  ready: false,
  applies: false,
};

const DecisionsContext = createContext<Decisions>(EMPTY);

/** `AppShell` provides the one result it reads. */
export const DecisionsProvider = DecisionsContext.Provider;

/** The decisions `AppShell` read — empty and not ready outside it. */
export function useDecisionsValue(): Decisions {
  return useContext(DecisionsContext);
}
