import { asAdmin, goToByLabel } from './journeys/helpers.js';
import { expect, test } from './lib/test.js';

/**
 * legacy 1177: a searchable select already showing a name takes what a person clicks into and
 * types as a new search, not as more of that name. In a real browser because the pointer puts a
 * caret after the focus event, which jsdom does not — and key by key, because `fill` replaces the
 * whole value first and never shows the fault. Reads only: the drawer is closed unsaved.
 */
const ADMIN_LOGIN = process.env.WEB_E2E_ADMIN_LOGIN;

test.skip(
  !ADMIN_LOGIN || !process.env.WEB_E2E_ADMIN_INITIAL_PASSWORD,
  'set WEB_E2E_BASE_URL, WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD to run this suite (see README.md)',
);

test('click into the default owner and type: the typed login is searched', async ({ page }) => {
  await asAdmin(page);
  await goToByLabel(page, '工作区');
  await page.getByRole('button', { name: /新建工作区/ }).click();
  const drawer = page.getByTestId('create-workspace-drawer');
  const owner = drawer.getByRole('combobox', { name: /^首位所有者/ });
  const shownName = new RegExp(`^${ADMIN_LOGIN} — `);
  await expect(owner).toHaveValue(shownName, { timeout: 15_000 });

  // Twice: the second click, on a box that already has the focus, puts a caret too.
  for (let clicks = 0; clicks < 2; clicks += 1) await owner.click();
  await page.keyboard.type(ADMIN_LOGIN as string);
  await expect(owner).toHaveValue(ADMIN_LOGIN as string);
  await expect(drawer.getByRole('option').filter({ hasText: shownName })).toHaveCount(1);

  // Leaving the box puts the chosen name back; clicking into it again, once only, selects it too.
  await page.keyboard.press('Tab');
  await expect(owner).toHaveValue(shownName);
  await owner.click();
  await page.keyboard.type('a');
  await expect(owner).toHaveValue('a');

  // Deleting the name puts it straight back; it is still typed over, not typed after.
  await page.keyboard.press('Tab');
  await expect(owner).toHaveValue(shownName);
  await owner.click();
  await page.keyboard.press('Backspace');
  await expect(owner).toHaveValue(shownName);
  await page.keyboard.type(ADMIN_LOGIN as string);
  await expect(owner).toHaveValue(ADMIN_LOGIN as string);

  // Escape closes the list and puts the chosen name back, ready to be typed over again.
  await page.keyboard.press('Escape');
  await expect(owner).toHaveValue(shownName);
  await page.keyboard.type('a');
  await expect(owner).toHaveValue('a');
});
