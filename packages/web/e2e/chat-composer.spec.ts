import { loginWithApiKey, reachLoginForm } from './auth-helpers.js';
import { OWNER_API_KEY } from './lib/auth.js';
import { expectNoSidewaysScroll, openNewChat } from './lib/chat-stand-ins.js';
import { chatWithTurn } from './lib/chat-turn.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/chat-composer.spec.ts — batch 13c (docs/console/chat-design-2026-12-24.md §10.4): an empty
 * chat's openings are written into the message box and not sent; while a Turn runs the next message
 * can be written but not sent, and 停止 stands where 发送 was and hands the focus back to the box;
 * on a phone the chat's title and menu are in the top bar.
 */

// `packages/kernel/src/application/host-bridge/fake-runtime.ts`'s `FAKE_SLOW_MARKER`: it answers
// a few seconds later.
const FAKE_SLOW_MARKER = '__nexttime_fake_slow__';

test('an opening is written, not sent; the next message waits for the Turn; 停止 gives the box back', async ({
  page,
}) => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_API_KEY');
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, OWNER_API_KEY as string);
  await openNewChat(page);

  const box = page.getByPlaceholder('输入消息…');
  await page.getByRole('button', { name: '把一件事拆成目标' }).click();
  await expect(box).toHaveValue('帮我把这件事拆成目标：');
  await expect(box).toBeFocused();
  await expect(page.locator('.message-user')).toHaveCount(0);

  await box.fill(`${FAKE_SLOW_MARKER} composer-${Date.now()}`);
  await box.press('Enter');
  await expect(chatWithTurn(page, 'running')).toBeVisible();
  await expect(page.getByTestId('chat-header-status')).toHaveText('正在回复');
  // The list hears of the Turn and of the title the message gave the chat.
  const row = page.locator('[data-testid="chat-row"][aria-current="true"]');
  await expect(row).toContainText('正在回复');
  await expect(row).toContainText(FAKE_SLOW_MARKER);
  await expect(page.getByRole('button', { name: '发送' })).toHaveCount(0);
  await box.fill('写着下一条');
  await box.press('Enter');
  await expect(box).toHaveValue('写着下一条');
  await expect(page.locator('.message-user')).toHaveCount(1);

  await page.getByRole('button', { name: '停止这一轮' }).press('Enter');
  await expect(chatWithTurn(page, 'interrupted')).toBeVisible({ timeout: 15_000 });
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('写着下一条');
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
  await expect(page.getByTestId('chat-header-status')).toBeEmpty();
  await expect(row).not.toContainText('正在回复');
});

test('on a phone the title and the menu are in the top bar, and the box is one row', async ({
  page,
}) => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_API_KEY');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, OWNER_API_KEY as string);
  await openNewChat(page);

  const bar = page.locator('.mobile-topbar');
  await expect(bar.getByTestId('chat-title')).toHaveText('新对话');
  await expect(page.locator('.chat-header')).toHaveCount(0);
  for (const name of ['附加文件', '发送', '返回对话列表', '更多操作']) {
    const button = page.getByRole('button', { name });
    // A new chat is still reading what may be attached: a button can be drawn again while measured.
    await expect(async () => {
      const size = await button.boundingBox();
      expect(size?.height).toBeGreaterThanOrEqual(40);
      expect(size?.width).toBeGreaterThanOrEqual(40);
    }).toPass({ timeout: 15_000 });
  }
  await expectNoSidewaysScroll(page);

  await bar.getByRole('button', { name: '更多操作' }).click();
  await page.getByRole('menuitem', { name: '改名' }).click();
  const title = page.getByRole('textbox', { name: '对话标题' });
  await title.fill('手机上改的名字');
  await title.press('Enter');
  await expect(bar.getByTestId('chat-title')).toHaveText('手机上改的名字');
  await bar.getByRole('button', { name: '返回对话列表' }).click();
  await expect(page.getByRole('searchbox', { name: '搜索对话' })).toBeVisible();
  await expect(bar.getByTestId('chat-title')).toHaveCount(0);
});

test('archived with no messages, a chat asks nothing; 恢复 and 归档 hand the focus on', async ({
  page,
}) => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_API_KEY');
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, OWNER_API_KEY as string);
  await openNewChat(page);
  const row = page.locator('[data-testid="chat-row"][aria-current="true"]');
  await expect(row).toBeVisible();
  const other = await row.getAttribute('data-chat-id');
  await openNewChat(page);
  await expect(page.getByTestId('chat-empty')).toContainText('今天要处理什么？');

  await page.getByRole('main').getByRole('button', { name: '更多操作' }).click();
  await page.getByRole('menuitem', { name: '归档' }).click();
  await expect(page.getByTestId('chat-empty')).toHaveText('这个对话里没有消息。');
  const restore = page.getByTestId('chat-archived-notice').getByRole('button', { name: '恢复' });
  await restore.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Message')).toBeFocused();

  await row.getByRole('button', { name: '归档' }).focus();
  await page.keyboard.press('Enter');
  await expect(row).toHaveCount(0);
  await expect(page.locator(`[data-chat-id="${other}"]`)).toBeFocused();
});
