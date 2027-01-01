import { useLayoutEffect, useRef } from 'react';

/** What the page header's 刷新 does now, and whether it is under way. */
export interface HeaderRefresh {
  readonly busy: boolean;
  readonly run: () => void;
}

/** Hands the header of 目标 the refresh of the view under it. The header and its tabs stay put while
 *  the view changes: drawn by each view, they would be made anew on every switch, and a keyboard
 *  reader's focus would be lost with the tab it was on. */
export function useHeaderRefresh(
  offer: (refresh: HeaderRefresh) => void,
  busy: boolean,
  run: () => void,
): void {
  const latest = useRef(run);
  latest.current = run;
  useLayoutEffect(() => {
    offer({ busy, run: () => latest.current() });
  }, [offer, busy]);
}
