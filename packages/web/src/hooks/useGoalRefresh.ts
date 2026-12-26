import { useEffect, useRef } from 'react';
import type { PushSource } from '../lib/clients.js';

/** How long after a Task update, or an operation on a goal, to look again at what the goal did
 *  next: starting the next step is the platform's own move, moments later, and no push names it. */
export const MOVES_ON_MS = [2_000, 6_000] as const;

export interface GoalRefreshOptions {
  /** One of the goals read is still open: a Task update can move it on. */
  readonly anyOpen: boolean;
  /** Also read again this often while a goal is open and the page is in view: another person, or
   *  another window, can move a goal without anything being pushed to this reader. */
  readonly everyMs?: number;
}

/**
 * hooks/useGoalRefresh: reads a list of goals again when they may have moved. No push names a goal,
 * so it goes by what is pushed around one — a Task update while a goal is open (now, and again after
 * {@link MOVES_ON_MS}), a notification about a goal or a checkpoint, or that one is over, a
 * reconnect — and by the reader coming back to the window.
 */
export function useGoalRefresh(
  pushes: PushSource,
  reload: () => unknown,
  { anyOpen, everyMs }: GoalRefreshOptions,
): void {
  // Read when they are needed: a page's `reload` changes with what it reads, and subscribing again
  // would drop the later re-reads a Task update asked for.
  const latest = useRef({ reload, anyOpen });
  latest.current = { reload, anyOpen };
  useEffect(() => {
    let timers: ReturnType<typeof setTimeout>[] = [];
    const refresh = () => void latest.current.reload();
    const stopTimers = () => {
      for (const timer of timers) clearTimeout(timer);
      timers = [];
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    const stops = [
      pushes.onTaskUpdated(() => {
        if (!latest.current.anyOpen) return;
        refresh();
        stopTimers();
        timers = MOVES_ON_MS.map((ms) => setTimeout(refresh, ms));
      }),
      pushes.onNotificationCreated(({ notification: { subject } }) => {
        if (subject.type === 'goal_run' || subject.type === 'step_approval') refresh();
      }),
      pushes.onNotificationRead(refresh),
      pushes.onResynced(refresh),
    ];
    return () => {
      stopTimers();
      document.removeEventListener('visibilitychange', onVisible);
      for (const stop of stops) stop();
    };
  }, [pushes]);
  useEffect(() => {
    if (everyMs === undefined || !anyOpen) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void latest.current.reload();
    }, everyMs);
    return () => clearInterval(timer);
  }, [anyOpen, everyMs]);
}
