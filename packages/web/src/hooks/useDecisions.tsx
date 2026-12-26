import type {
  ActionRequestWire,
  ConnectionRequestWire,
  GoalRunWire,
  StepApprovalWire,
} from '@nexttime/shared';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { CapabilityCaller, PushSource } from '../lib/clients.js';
import {
  type DecisionCounts,
  type DecisionItem,
  actionDecisions,
  adminProposalDecisions,
  checkpointDecisions,
  connectionRequestDecisions,
  decisionCounts,
  goalDecisions,
  sortDecisions,
  waitsOnSomeoneElse,
} from '../lib/decisions.js';
import { useT } from '../lib/i18n.js';
import { hrefs } from '../lib/router.js';
import { useCanOpen } from './useCanOpen.js';
import { useRefreshingRead } from './useRefreshingRead.js';
import { useRoleCan } from './useRoleCan.js';

interface ListPage<T> {
  readonly items: readonly T[];
}

const NO_ROWS: ListPage<never> = { items: [] };

export interface Decisions {
  /** Oldest first. */
  readonly items: readonly DecisionItem[];
  readonly counts: DecisionCounts;
  /** Action requests pending this person's approval — 审批中心's badge until the approvals center
   *  takes in the other two kinds (batch 3); `null` for a role that does not read the queue. */
  readonly actionCount: number | null;
  /** What the goals page's link counts; `null` while the goals have not been read. */
  readonly goalCount: number | null;
  /** `false` until every read this person makes has answered or failed once. */
  readonly ready: boolean;
  /** Part of it could not be read (legacy 1232): `items` and the counts may leave something out,
   *  so nothing may say that nothing waits. */
  readonly incomplete: boolean;
  /** Asks every read again. */
  readonly refresh: () => void;
  /** Whether this person can decide anything at all here — the bell and 今天's list are not
   *  shown to one who cannot (D9). */
  readonly applies: boolean;
}

/**
 * hooks/useDecisions: 「等你决定」 for the signed-in person (decision D10; `lib/decisions.ts` says
 * what counts). Reads only what this role may decide — `list_pending` (operator, owner),
 * `list_connection_requests` (owner), the goals they asked for (`list_goals{onBehalfOf}`), the
 * checkpoints of goals they may answer (`list_step_approvals`) — and
 * takes the admin-proposal count `AppShell` already reads. Asked again on approval pushes, after a
 * WS reconnect (pushes sent while it was down are lost), when the reader moves in the console and
 * when they come back to the tab: goals and connection requests have no push of their own — but a
 * goal that comes to wait on its requester tells them (a goal notification, legacy 1065), and one
 * that stops marks that read (`notification.read`, legacy 1036), so goals are read again on both,
 * and checkpoints, which tell whoever may decide them the same way.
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
  // Everyone but an auditor (the capability's own minimum role).
  const readsCheckpoints = can('list_step_approvals') === true;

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
        // Legacy 1065: a verifying one may wait for its requester's word (`goalWait`).
        status: ['proposed', 'paused', 'verifying'],
        limit: 50,
      }),
    [http, principalId],
  );

  const readCheckpoints = useCallback(
    () =>
      can('list_step_approvals') === true
        ? http.call<ListPage<StepApprovalWire>>('list_step_approvals', {
            view: 'to_decide',
            limit: 50,
          })
        : Promise.resolve(NO_ROWS as ListPage<StepApprovalWire>),
    [http, can],
  );

  const [pending, refreshPending, , pendingFailed] = useRefreshingRead(
    readsQueue,
    readPending,
    'list_pending',
  );
  const [requests, refreshRequests, , requestsFailed] = useRefreshingRead(
    readsRequests,
    readRequests,
    'list_connection_requests',
  );
  const [goals, refreshGoals, , goalsFailed] = useRefreshingRead(
    readsGoals,
    readGoals,
    'list_goals',
  );
  const [checkpoints, refreshCheckpoints, , checkpointsFailed] = useRefreshingRead(
    readsCheckpoints,
    readCheckpoints,
    'list_step_approvals',
  );

  const refreshers = useRef({
    refreshPending,
    refreshRequests,
    refreshGoals,
    refreshCheckpoints,
  });
  refreshers.current = { refreshPending, refreshRequests, refreshGoals, refreshCheckpoints };

  const all = useCallback(() => {
    refreshers.current.refreshPending();
    refreshers.current.refreshRequests();
    refreshers.current.refreshGoals();
    refreshers.current.refreshCheckpoints();
  }, []);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') all();
    };
    const unsubPending = pushes.onActionPending(() => refreshers.current.refreshPending());
    const unsubUpdated = pushes.onActionUpdated(() => refreshers.current.refreshPending());
    const unsubCreated = pushes.onNotificationCreated(({ notification }) => {
      if (notification.subject.type === 'goal_run') refreshers.current.refreshGoals();
      if (notification.subject.type === 'step_approval') refreshers.current.refreshCheckpoints();
    });
    const unsubRead = pushes.onNotificationRead(() => {
      refreshers.current.refreshGoals();
      refreshers.current.refreshCheckpoints();
    });
    const unsubResynced = pushes.onResynced(all);
    window.addEventListener('hashchange', all);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsubPending();
      unsubUpdated();
      unsubCreated();
      unsubRead();
      unsubResynced();
      window.removeEventListener('hashchange', all);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [pushes, all]);

  return useMemo(() => {
    // The kernel gives an owner the whole queue, the requests made on their own behalf included;
    // one the policy will not let them decide waits on someone else (lib/decisions).
    const decidable = (pending?.items ?? []).filter((row) => !waitsOnSomeoneElse(row, principalId));
    const items = sortDecisions([
      ...actionDecisions(decidable, t, canOpen),
      ...checkpointDecisions(checkpoints?.items ?? [], principalId, t, canOpen),
      ...connectionRequestDecisions(requests?.items ?? [], t, canOpen),
      ...adminProposalDecisions(adminProposalCount, t, canOpen),
      ...goalDecisions(goals?.items ?? [], t, canOpen),
    ]);
    const ready =
      (!readsQueue || pending !== null || pendingFailed) &&
      (!readsRequests || requests !== null || requestsFailed) &&
      (!readsGoals || goals !== null || goalsFailed) &&
      (!readsCheckpoints || checkpoints !== null || checkpointsFailed);
    const counts = decisionCounts(items, adminProposalCount, canOpen(hrefs.approvals()) !== false);
    return {
      items,
      counts,
      goalCount: readsGoals && goals === null ? null : counts.goals,
      actionCount: readsQueue && pending !== null ? decidable.length : null,
      ready,
      incomplete: pendingFailed || requestsFailed || goalsFailed || checkpointsFailed,
      refresh: all,
      applies:
        readsQueue ||
        readsRequests ||
        readsGoals ||
        readsCheckpoints ||
        adminProposalCount !== null,
    };
  }, [
    pending,
    requests,
    goals,
    checkpoints,
    pendingFailed,
    requestsFailed,
    goalsFailed,
    checkpointsFailed,
    all,
    adminProposalCount,
    readsQueue,
    readsRequests,
    readsGoals,
    readsCheckpoints,
    principalId,
    t,
    canOpen,
  ]);
}

const EMPTY: Decisions = {
  items: [],
  counts: { approvals: 0, goals: 0, total: 0 },
  actionCount: null,
  goalCount: null,
  ready: false,
  incomplete: false,
  refresh: () => {},
  applies: false,
};

const DecisionsContext = createContext<Decisions>(EMPTY);

/** `AppShell` provides the one result it reads. */
export const DecisionsProvider = DecisionsContext.Provider;

/** The decisions `AppShell` read — empty and not ready outside it. */
export function useDecisionsValue(): Decisions {
  return useContext(DecisionsContext);
}
