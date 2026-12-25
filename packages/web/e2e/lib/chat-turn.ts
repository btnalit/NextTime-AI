import type { Locator, Page } from '@playwright/test';

/** The open chat, once its Turn is in this state. The header names only a Turn that runs or waits
 *  (`TurnStatusBadge`); how one ended is said in its reply, so tests read it off the thread. */
export function chatWithTurn(
  page: Page,
  status: 'running' | 'queued' | 'completed' | 'failed' | 'interrupted',
): Locator {
  return page.locator(`[data-testid="chat-thread"][data-turn-status="${status}"]`);
}
