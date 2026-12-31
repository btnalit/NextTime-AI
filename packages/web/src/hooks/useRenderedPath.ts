import { createContext, useCallback, useContext } from 'react';

/**
 * hooks/useRenderedPath: the address the page on screen was rendered for. The browser's address
 * moves at once and the page follows on the later `hashchange` event; whatever is committed in
 * between (a list that has just been read) still shows the page the reader is already leaving.
 * `null` (a page rendered without the console around it) is never behind.
 */
export const RenderedPathContext = createContext<string | null>(null);

/** The hash without its query: a page that keeps its filters in the query rewrites that in place,
 *  which fires no `hashchange`. */
export function hashPath(hash: string): string {
  return hash.split('?')[0] ?? '';
}

/** Whether the address has moved on from the page on screen, asked when it matters (not at render).
 *  Its identity changes when the page has caught up, so an effect that held back runs again. */
export function useAddressMoved(): () => boolean {
  const rendered = useContext(RenderedPathContext);
  return useCallback(
    () => rendered !== null && hashPath(window.location.hash) !== rendered,
    [rendered],
  );
}
