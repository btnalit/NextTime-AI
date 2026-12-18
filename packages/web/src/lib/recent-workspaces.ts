/**
 * lib/recent-workspaces: the workspaces the signed-in user was last in on this browser, newest
 * first — the command palette's 切换工作区 lists them in this order (design review P2-5: 「最近」).
 * Browser storage only, a convenience: without it the list keeps the memberships' own order.
 *
 * Legacy 1024: `localStorage` outlives a sign-out and is shared by everyone who uses this
 * browser, so the list is one user's — stored with their id, read only for that user, gone from
 * storage when they sign out (`clearRecentWorkspaces`) or when someone else signs in
 * (`keepRecentWorkspacesOf`). An entry with no owner (written before this change) is nobody's.
 */
const STORAGE_KEY = 'nexttime.workspaces.recent';
const KEEP = 10;

interface Stored {
  readonly user: string;
  readonly workspaces: readonly string[];
}

function readStored(): Stored | null {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const { user, workspaces } = parsed as Record<string, unknown>;
    if (typeof user !== 'string' || !Array.isArray(workspaces)) return null;
    return { user, workspaces: workspaces.filter((id): id is string => typeof id === 'string') };
  } catch {
    return null;
  }
}

/** `userId`'s recent workspaces, newest first; none for anyone else's list. */
export function loadRecentWorkspaces(userId: string): readonly string[] {
  const stored = readStored();
  return stored !== null && stored.user === userId ? stored.workspaces : [];
}

/** Puts `workspaceId` first in `userId`'s list; another user's list it replaces. */
export function rememberWorkspace(userId: string, workspaceId: string): void {
  try {
    const next = [workspaceId, ...loadRecentWorkspaces(userId).filter((id) => id !== workspaceId)];
    const stored: Stored = { user: userId, workspaces: next.slice(0, KEEP) };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Storage refused: the order is the memberships' own.
  }
}

/** Gone from this browser — an explicit sign-out or "forget key". */
export function clearRecentWorkspaces(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage refused: nothing it could have kept either.
  }
}

/** `userId` signed in: anyone else's list left here by a session that expired goes. */
export function keepRecentWorkspacesOf(userId: string): void {
  if (readStored()?.user !== userId) clearRecentWorkspaces();
}

/** `items` ordered by how recently `userId` used their workspace; the rest keep their order. */
export function byRecency<T>(userId: string, items: readonly T[], idOf: (item: T) => string): T[] {
  const recent = loadRecentWorkspaces(userId);
  const rank = (item: T) => {
    const index = recent.indexOf(idOf(item));
    return index === -1 ? recent.length : index;
  };
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
    .map(({ item }) => item);
}
