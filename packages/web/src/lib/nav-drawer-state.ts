/**
 * lib/nav-drawer-state: which groups of the ≤960px navigation drawer the reader left open, in this
 * browser. A convenience only: without storage every group but the current page's starts folded.
 */
const STORAGE_KEY = 'nexttime.nav-drawer.open-groups';

export function loadNavGroupsOpen(): ReadonlySet<string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id): id is string => typeof id === 'string'));
  } catch {
    return new Set();
  }
}

export function saveNavGroupOpen(id: string, open: boolean): void {
  try {
    const next = new Set(loadNavGroupsOpen());
    if (open) next.add(id);
    else next.delete(id);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
  } catch {
    // Storage refused: the choice holds while the drawer is open.
  }
}
