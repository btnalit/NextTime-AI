import { OWNER_API_KEY, loginAsOwner } from '../lib/auth.js';
import { expect, test } from '../lib/test.js';
import { VIEWPORT_HEIGHT } from './surfaces.js';

/**
 * e2e/00-gates/nav-fold.spec.ts (legacy 1023, `topic=nav-fold` on #1662 and #1673): at the
 * screenshot gate's two wide widths and its 900px height, an owner's workspace nav — the most
 * groups and items any workspace reader gets — fits without scrolling. Twice a new nav item pushed
 * 管理 → 审计 under the fold, and a page low in the list then scrolled the nav so 今天 left the
 * top (evaluation-1280); the screenshots showed it, nothing failed. A nav item added now either
 * fits or makes this fail, and the shell's density is decided then rather than found later.
 *
 * Only reads the page (no state changes), so the screenshot gate's "empty chat list" precondition
 * for its later `chats` surface is untouched.
 */

const WIDE_WIDTHS = [1440, 1280] as const;

test.describe('workspace nav fits a 900px-tall window', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY (see README.md)');

  test('an owner sees every nav item without scrolling, 今天 still at the top on the last page', async ({
    page,
  }) => {
    await page.setViewportSize({ width: WIDE_WIDTHS[0], height: VIEWPORT_HEIGHT });
    await loginAsOwner(page);
    // The last item: opening it is what scrolled the list when it did not fit.
    await page.goto('/#/govern/audit');
    await expect(page.getByRole('heading', { level: 1, name: '审计' })).toBeVisible({
      timeout: 20_000,
    });
    const nav = page.getByRole('navigation', { name: 'Sections' });
    for (const width of WIDE_WIDTHS) {
      await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))),
      );
      const box = await nav.evaluate((element) => ({
        overflow: element.scrollHeight - element.clientHeight,
        scrolled: element.scrollTop,
      }));
      expect
        .soft(box.overflow, `${width}×${VIEWPORT_HEIGHT}: the nav is taller than its column`)
        .toBeLessThanOrEqual(0);
      expect.soft(box.scrolled, `${width}×${VIEWPORT_HEIGHT}: 今天 scrolled off the top`).toBe(0);
    }
  });
});
