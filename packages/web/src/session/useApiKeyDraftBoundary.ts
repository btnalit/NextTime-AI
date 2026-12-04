import { useEffect } from 'react';
import { keepDraftsOf } from '../lib/drafts.js';

/**
 * session/useApiKeyDraftBoundary: legacy 658 (#501 P3-1 on #1023) — an API-key session learns who
 * it is only once `get_workspace` answers (`useWorkspaceIdentity`'s `principalId`), so this is
 * where drafts another principal left on this tab go (`lib/drafts`'s `keepDraftsOf`). A cookie
 * session draws the same line at sign-in (`useSessionMachine`).
 *
 * Moved here from `components/shell/AppShell.tsx` (docs/console/backlog.md C-004): it is the same
 * boundary as `lib/session` — which person's drafts survive on this browser — and `session/**` is
 * on `docs/state/review-map.json`'s credentials rule, the shell is not.
 */
export function useApiKeyDraftBoundary(
  authMode: 'apiKey' | 'cookie',
  principalId: string | null,
): void {
  useEffect(() => {
    if (authMode === 'apiKey' && principalId !== null) keepDraftsOf([principalId]);
  }, [authMode, principalId]);
}
