/**
 * lib/recent-workspaces: the workspaces this browser was last in, newest first — the command
 * palette's 切换工作区 lists them in this order (design review P2-5: 「最近」). Browser storage
 * only, a convenience: without it the list keeps the memberships' own order.
 */
const STORAGE_KEY = 'nexttime.workspaces.recent';
const KEEP = 10;

export function loadRecentWorkspaces(): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Puts `workspaceId` first. */
export function rememberWorkspace(workspaceId: string): void {
  try {
    const next = [workspaceId, ...loadRecentWorkspaces().filter((id) => id !== workspaceId)];
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next.slice(0, KEEP)));
  } catch {
    // Storage refused: the order is the memberships' own.
  }
}

/** `items` ordered by how recently their workspace was used; the rest keep their order. */
export function byRecency<T>(items: readonly T[], idOf: (item: T) => string): T[] {
  const recent = loadRecentWorkspaces();
  const rank = (item: T) => {
    const index = recent.indexOf(idOf(item));
    return index === -1 ? recent.length : index;
  };
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
    .map(({ item }) => item);
}
