import type { WebSocketRoute } from '@playwright/test';
import { loginWithApiKey, reachLoginForm } from './auth-helpers.js';
import { OWNER_API_KEY } from './lib/auth.js';
import { clickNav, navLink } from './lib/nav.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/sidebar-rail.spec.ts — console batch 6, decision D8: on a wide screen the reader collapses
 * the sidebar to its icon rail (the button in its header, or ⌘\ / Ctrl+\), the choice is kept in this
 * browser, and every nav item still has its name — the screenshot gate never collapses it. At
 * (960px, 1100px] the rail is the only layout and there is nothing to toggle.
 */

test('D8: Ctrl+\\ collapses the sidebar to the rail and back; the rail keeps names and survives a reload', async ({
  page,
}) => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_API_KEY');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, OWNER_API_KEY as string);
  await clickNav(page, '对话');
  await expect(page.getByRole('heading', { level: 1, name: '对话' })).toBeVisible();

  const nav = page.getByRole('navigation', { name: 'Sections' });
  const toggle = page.getByRole('button', { name: '收起侧栏' });
  await expect(toggle).toBeVisible();
  const wide = await nav.boundingBox();

  await page.keyboard.press('Control+Backslash');
  await expect(page.getByRole('button', { name: '展开侧栏' })).toBeVisible();
  const rail = await nav.boundingBox();
  expect(rail?.width ?? 0).toBeLessThan((wide?.width ?? 0) / 2);
  // On the rail every item keeps its name — the label is hidden visually only.
  await nav.getByRole('link', { name: '目标' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '目标' })).toBeVisible();
  // And says it to someone who only sees the icons: the tip is on top at its own middle, not cut
  // off by the list that scrolls under it.
  await nav.getByRole('link', { name: '审计' }).hover();
  const tip = page.locator('[data-radix-popper-content-wrapper]').filter({ hasText: '审计' });
  await expect(tip).toBeVisible();
  const railRight = (rail?.x ?? 0) + (rail?.width ?? 0);
  expect((await tip.boundingBox())?.x ?? 0).toBeGreaterThanOrEqual(railRight - 12);
  expect(
    await tip.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return el.contains(hit);
    }),
  ).toBe(true);

  await page.reload();
  await expect(page.getByRole('button', { name: '展开侧栏' })).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: '展开侧栏' }).click();
  await expect(page.getByRole('button', { name: '收起侧栏' })).toBeVisible();

  // Too narrow for labels: always the rail, nothing to toggle.
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(page.getByRole('button', { name: /侧栏$/ })).toHaveCount(0);
  await page.keyboard.press('Control+Backslash');
  await expect(page.getByRole('button', { name: /侧栏$/ })).toHaveCount(0);
});

/** Batch 7b (docs/console/design-gap-2026-12-23.md §9.6): on a short window — a laptop with the
 *  browser's own bars — an owner sees the whole navigation without scrolling, or all of it but the
 *  last two items of 管理. */
test('at 1280×560 an owner’s navigation shows at least eleven of its thirteen items', async ({
  page,
}) => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_API_KEY');
  await page.setViewportSize({ width: 1280, height: 560 });
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, OWNER_API_KEY as string);
  await clickNav(page, '目标');
  await expect(navLink(page, '审计')).toHaveCount(1);
  const cut = await page.getByRole('navigation', { name: 'Sections' }).evaluate((nav) => {
    const floor = nav.getBoundingClientRect().bottom;
    return [...nav.querySelectorAll('a')]
      .filter((link) => link.getBoundingClientRect().bottom > floor)
      .map((link) => link.getAttribute('data-testid'));
  });
  expect(cut.filter((id) => id !== 'nav-models' && id !== 'nav-audit')).toEqual([]);
});

/** Batch 7b: a dropped live connection is one line across the top of the content within two
 *  seconds, and gone once it is back. */
test('a dropped connection shows a bar within 2 s, gone when it is back', async ({ page }) => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_API_KEY');
  let cut = false;
  const open = new Set<WebSocketRoute>();
  await page.routeWebSocket(/\/ws(\?|$)/, (socket) => {
    if (cut) {
      void socket.close();
      return;
    }
    socket.connectToServer();
    open.add(socket);
  });
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, OWNER_API_KEY as string);
  await expect(page.getByTestId('ws-status')).toHaveAttribute('data-status', 'connected');
  const bar = page.getByTestId('connection-bar');
  await expect(bar).toHaveCount(0);

  cut = true;
  for (const socket of open) await socket.close();
  await expect(bar).toHaveText('连接已断开，正在重连 · 数据可能过时', { timeout: 2_000 });
  cut = false;
  await expect(page.getByTestId('ws-status')).toHaveAttribute('data-status', 'connected', {
    timeout: 30_000,
  });
  await expect(bar).toHaveCount(0);
});
