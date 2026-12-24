import {
  createFreshWorkspace,
  selectOwnedWorkspace,
  signInAsFreshOwner,
} from './journeys/helpers.js';
import { ADMIN_INITIAL_PASSWORD, ADMIN_LOGIN } from './lib/auth.js';
import { openNavDrawer, openUserMenu, signOut, unfoldNavGroups } from './lib/nav.js';
import { expect, test } from './lib/test.js';
import { expectWorkspace, workspaceOptions, workspaceSwitcher } from './lib/workspace-switcher.js';

/**
 * e2e/nav-drawer.spec.ts (legacies 596 and 610, UX acceptance of #924): a person in a trial
 * workspace can see that they are in one at every width, and at a phone's width the navigation
 * drawer is a working navigation — labelled items, the workspace block and its switcher — not the
 * icon rail the ≤1100px rules once made it (they were not scoped to the wide sidebar).
 *
 * A fresh owner of a fresh trial workspace also belongs to the platform default workspace
 * (`selectOwnedWorkspace`'s own doc comment), so the switcher renders with two memberships: the
 * trial one and a standard one. Layout is asserted, not screenshotted: the drawer and the caption
 * fit their width (`scrollWidth <= clientWidth`), which is what the screenshot gate cannot see —
 * its baselines have no trial workspace and never open the drawer.
 */

test.describe('legacies 596 / 610: a trial workspace marked, and the drawer at 390px', () => {
  test.skip(
    !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
    'set WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD (see README.md)',
  );

  test('the sidebar caption fits in English, the top bar says trial, the drawer is labelled and switches', async ({
    page,
  }) => {
    test.slow();
    await page.setViewportSize({ width: 1440, height: 900 });
    const { workspaceName, ownerLogin, ownerTemporaryPassword } = await createFreshWorkspace(page, {
      purpose: 'admin_trial',
    });
    await signOut(page);
    await expect(page.getByTestId('login-submit')).toBeVisible();
    await signInAsFreshOwner(page, ownerLogin, ownerTemporaryPassword);
    await selectOwnedWorkspace(page);

    // --- 1440: the caption 「试验 所有者」, and in English it stays inside its row --------------
    const sidebar = page.locator('aside.sidebar');
    await expect(sidebar.getByTestId('sidebar-workspace-trial')).toBeVisible({ timeout: 15_000 });
    // Batch 1: the interface language is in the user menu, each language named in itself.
    await openUserMenu(page);
    await page.getByRole('menuitemradio', { name: 'English' }).click();
    const caption = sidebar.locator('.scope-caption');
    await expect(caption).toContainText('Owner');
    expect(await caption.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(
      await caption.evaluate((el) => {
        const right = el.getBoundingClientRect().right + 0.5;
        return [...el.children].every((child) => child.getBoundingClientRect().right <= right);
      }),
    ).toBe(true);
    await openUserMenu(page);
    await page.getByRole('menuitemradio', { name: '简体中文' }).click();
    await expect(caption).toContainText('所有者');

    // --- 390: the top bar names the trial workspace; nothing scrolls sideways -----------------
    await page.setViewportSize({ width: 390, height: 844 });
    const topBarIdentity = page.locator('.mobile-topbar-sub');
    await expect(topBarIdentity).toContainText(`${workspaceName}（试验）`);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);

    // --- 390: the drawer is labelled and carries the workspace header and its switcher --------
    await openNavDrawer(page);
    const drawer = page.locator('.nav-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('nav-chats').locator('.nav-label')).toBeVisible();
    await expect(drawer.getByTestId('nav-chats')).toContainText('对话');
    await expect(drawer.getByTestId('nav-section-work')).toBeVisible();
    await expect(drawer.getByTestId('sidebar-workspace-trial')).toBeVisible();
    // D8: the same items as the wide sidebar — the user menu included.
    await expect(drawer.getByRole('button', { name: /^账户菜单/ })).toBeVisible();
    // Batch 7b: every row a finger presses is at least 44px tall, folded groups included; the
    // groups open, and nothing in them is smaller.
    await unfoldNavGroups(page);
    const heights = await drawer
      .locator('a:visible, button:visible')
      .evaluateAll((nodes) =>
        nodes.map((node) => [node.textContent, node.getBoundingClientRect().height] as const),
      );
    expect(heights.length).toBeGreaterThan(13);
    expect(heights.filter(([, height]) => height < 44)).toEqual([]);
    expect(await drawer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    // --- 390: switching from the drawer works — to the standard membership and back ------------
    await workspaceSwitcher(page).click();
    const options = workspaceOptions(page);
    await expect(options.filter({ hasText: `${workspaceName}（试验）` })).toHaveCount(1);
    const standard = options.filter({ hasNotText: '（试验）' });
    await expect(standard).toHaveCount(1);
    const standardId = (await standard.getAttribute('data-workspace-id')) ?? '';
    expect(standardId).not.toBe('');
    await standard.click();
    await expect(topBarIdentity).not.toContainText('（试验）', { timeout: 15_000 });
    // The switch stays on this page or lands on 今天; whether that closed the drawer depends on it,
    // so close it (a no-op when already shut) and open it again to read the switcher afresh.
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await openNavDrawer(page);
    await expectWorkspace(page, standardId);
    await expect(drawer.getByTestId('sidebar-workspace-trial')).toHaveCount(0);
  });
});
