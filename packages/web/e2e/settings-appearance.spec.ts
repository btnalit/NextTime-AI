import { loginWithApiKey, reachLoginForm } from './auth-helpers.js';
import { OWNER_API_KEY } from './lib/auth.js';
import { clickNav } from './lib/nav.js';
import { type Page, expect, test } from './lib/test.js';

/**
 * e2e/settings-appearance.spec.ts — console batch 6, decision D6: the theme is picked in
 * 设置 · 外观 and kept in this browser. What only the real stack can show: the pinned theme is
 * applied by `public/theme-boot.js` before the bundle runs, through caddy's CSP (`script-src
 * 'self'` — an inline script would be refused), and the tokens follow `data-theme` whatever the
 * system says. Unit tests cover the store and the picker (`lib/theme.test.ts`,
 * `settings-pages.test.tsx`).
 */

/** `--bg` in each theme (`styles/tokens.css`). */
const LIGHT_BG = '#f4f6f9';
const DARK_BG = '#0f1018';

async function pageBackground(page: Page): Promise<string> {
  return page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
  );
}

test('D6: a pinned theme beats the system, is applied before the bundle runs, and 跟随系统 lets go', async ({
  page,
}) => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_API_KEY');
  const cspErrors: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) cspErrors.push(message.text());
  });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, OWNER_API_KEY as string);
  await clickNav(page, '外观');
  await expect(page.getByRole('heading', { level: 1, name: '外观' })).toBeVisible();

  const themes = page.getByRole('radiogroup', { name: '主题' });
  await expect(themes.getByRole('radio', { name: '跟随系统' })).toBeChecked();
  expect(await pageBackground(page)).toBe(LIGHT_BG);

  // Pin dark on a light system.
  await themes.getByText('深色', { exact: true }).click();
  await expect(themes.getByRole('radio', { name: '深色' })).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await pageBackground(page)).toBe(DARK_BG);

  // Reload with every script but the boot script refused: the page is dark before any of the
  // bundle runs, so a pinned dark console never flashes light.
  await page.route(/\.(js|mjs|ts|tsx)(\?.*)?$/, (route) =>
    new URL(route.request().url()).pathname === '/theme-boot.js' ? route.continue() : route.abort(),
  );
  const boot = page.waitForResponse((response) => response.url().endsWith('/theme-boot.js'));
  await page.reload();
  expect((await boot).ok()).toBe(true);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.unroute(/\.(js|mjs|ts|tsx)(\?.*)?$/);

  // The whole console again: still dark, still pinned.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: '外观' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(themes.getByRole('radio', { name: '深色' })).toBeChecked();
  expect(await pageBackground(page)).toBe(DARK_BG);

  // A dark system with light pinned stays light; back on 跟随系统 it follows the system.
  await page.emulateMedia({ colorScheme: 'dark' });
  await themes.getByText('浅色', { exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(await pageBackground(page)).toBe(LIGHT_BG);
  await themes.getByText('跟随系统', { exact: true }).click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.*/);
  expect(await pageBackground(page)).toBe(DARK_BG);

  expect(cspErrors, cspErrors.join('\n')).toEqual([]);
});
