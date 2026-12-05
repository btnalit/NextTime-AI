import { OWNER_API_KEY, loginAsOwner } from './lib/auth.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/notifications.spec.ts — CB7 (C-007): the bell's 通知 tab against a real kernel. The pending
 * ActionRequests `.github/workflows/e2e.yml` seeds each carry an `outbox` row naming the owner as
 * a holder, so the kernel's linkage consumer has already written the owner one
 * `action_request_pending` notification per row — unread, newest first (`list_notifications`).
 * 查看全部通知 opens the 通知 page (C-036): narrowed to the action requests' unread ones, 标为已读 on
 * one row marks that one alone (`mark_notifications_read {ids}`) and the bell's count drops by one.
 * Back in the bell, 全部标为已读 marks the rest read through the newest shown, the dot on the bell
 * goes, and a reload reads the same.
 *
 * Marks the owner's notifications read for the rest of the run: `00-gates/` (the screenshots) has
 * already run, and no later spec reads them.
 */

const SEED_ACTION_REQUESTS = process.env.WEB_E2E_SEED_ACTION_REQUESTS === '1';

test('CB7: the bell lists the owner’s notifications, the 通知 page marks one read, 全部标为已读 clears the dot', async ({
  page,
}) => {
  test.skip(
    !OWNER_API_KEY || !SEED_ACTION_REQUESTS,
    'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY, seed the pending ActionRequests (README.md), and set WEB_E2E_SEED_ACTION_REQUESTS=1',
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAsOwner(page);

  const bell = page.getByTestId('decisions-bell');
  await expect(bell).toHaveAttribute('data-unread', /^[1-9]\d*$/, { timeout: 15_000 });
  await expect(bell.getByTestId('notifications-dot')).toBeVisible();

  // The bell's name says how many are unread (「…，N 条未读通知」).
  await page.getByRole('button', { name: /条未读通知/ }).click();
  const popover = page.getByTestId('decisions-popover');
  await popover.getByRole('tab', { name: /^通知/ }).click();
  await expect(popover.getByTestId('notification-row').first()).toBeVisible();
  await expect(popover.getByText('有一个动作请求等你审批').first()).toBeVisible();
  await expect(popover.getByTestId('notification-unread').first()).toBeVisible();

  // C-036: every one of them on the 通知 page, narrowed by what they are about and to the unread.
  const before = Number(await bell.getAttribute('data-unread'));
  await popover.getByRole('link', { name: '查看全部通知' }).click();
  await expect(popover).toHaveCount(0);
  await expect(page).toHaveURL(/#\/work\/notifications$/);
  await expect(page.getByRole('heading', { name: '通知', exact: true })).toBeVisible();
  const list = page.getByTestId('notifications-page-list');
  await expect(list.getByTestId('notification-row').first()).toBeVisible();
  await page.getByRole('tab', { name: '动作请求' }).click();
  await page.getByRole('checkbox', { name: '只看未读' }).check();
  const rows = list.getByTestId('notification-row');
  await expect(rows.first()).toHaveAttribute('data-kind', /^action_request_/);
  await expect(page.getByTestId('notifications-unread-count')).toHaveText(`${before} 条未读`);
  await rows
    .first()
    .getByRole('button', { name: /^标为已读：/ })
    .click();
  await expect(bell).toHaveAttribute('data-unread', String(before - 1));
  await expect(page.getByTestId('notifications-unread-count')).toHaveText(`${before - 1} 条未读`);

  await page.getByRole('button', { name: /条未读通知/ }).click();
  await popover.getByRole('tab', { name: /^通知/ }).click();
  await popover.getByRole('button', { name: '全部标为已读' }).click();
  await expect(bell).toHaveAttribute('data-unread', '0');
  await expect(popover.getByTestId('notification-unread')).toHaveCount(0);
  await expect(popover.getByTestId('notifications-mark-all')).toHaveCount(0);
  await expect(bell.getByTestId('notifications-dot')).toHaveCount(0);

  // Read, not only shown read: the kernel answers the same after a reload.
  await page.reload();
  await expect(page.getByTestId('decisions-bell')).toHaveAttribute('data-unread', '0', {
    timeout: 15_000,
  });
});
