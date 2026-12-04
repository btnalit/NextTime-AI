import { loginWithApiKey, reachLoginForm } from './auth-helpers.js';
import { OWNER_API_KEY } from './lib/auth.js';
import { clickNav } from './lib/nav.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/sidebar-rail.spec.ts — console batch 6, decision D8: on a wide screen the reader collapses
 * the sidebar to its icon rail (the button at its top, or ⌘\ / Ctrl+\), the choice is kept in this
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
