import { loginWithApiKey, reachLoginForm } from './auth-helpers.js';
import { expectControlsAligned } from './lib/alignment.js';
import { OWNER_API_KEY } from './lib/auth.js';
import { clickNav } from './lib/nav.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/chat-list-collapse.spec.ts — beside an open chat the reader folds the chat list away and
 * back, like the sidebar (D8): by keyboard too, the choice is kept in this browser, and the chats
 * route itself always shows the list. At or below 960px one pane shows at a time and there is
 * nothing to fold.
 */

test('the chat list folds away beside an open chat, stays so after a reload, and comes back', async ({
  page,
}) => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_API_KEY');
  // The width of a laptop at 150% zoom: sidebar, list and conversation at their tightest.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, OWNER_API_KEY as string);
  await clickNav(page, '对话');
  const search = page.getByRole('searchbox', { name: '搜索对话' });
  await expect(search).toBeVisible();
  // No chat open: the list is the page, so it cannot be folded.
  await expect(page.getByRole('button', { name: '收起对话列表' })).toHaveCount(0);

  await page.locator('header').getByRole('button', { name: '新对话' }).click();
  const collapse = page.getByRole('button', { name: '收起对话列表' });
  const expand = page.getByRole('button', { name: '展开对话列表' });
  await expect(collapse).toBeVisible();
  await expectControlsAligned(page, 'an open chat');

  await collapse.press('Enter');
  await expect(search).toBeHidden();
  await expect(expand).toBeFocused();
  await expectControlsAligned(page, 'an open chat, its list folded');

  await page.reload();
  await expect(expand).toBeVisible({ timeout: 15_000 });
  await expect(search).toBeHidden();

  // 返回对话列表 goes to the list, folded or not; opening a chat folds it again.
  await page.getByRole('button', { name: '返回对话列表' }).click();
  await expect(search).toBeVisible();
  await page.goBack();
  await expect(expand).toBeVisible();

  // One pane at a time: nothing to fold, and the way back to the list still works.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(expand).toHaveCount(0);
  await page.getByRole('button', { name: '返回对话列表' }).click();
  await expect(search).toBeVisible();
  await page.goBack();
  await page.setViewportSize({ width: 1280, height: 720 });

  await expand.press('Space');
  await expect(search).toBeVisible();
  await expect(collapse).toBeFocused();
});
