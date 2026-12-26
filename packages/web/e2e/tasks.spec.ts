import { loginWithApiKey, reachLoginForm } from './auth-helpers.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/tasks.spec.ts (S6-A C22 / B6 — console-completion-plan §9 "补齐今天零覆盖的任务 … e2e"):
 * CI smoke coverage for the 任务 Tasks page. A freshly bootstrapped workspace has no Task, so
 * the empty state is the expected outcome; the list is accepted too when an earlier scenario in
 * the same run delegated work. Requires `WEB_E2E_BASE_URL` + `WEB_E2E_API_KEY` (owner) — see
 * governance.spec.ts for the shared conventions.
 */

const API_KEY = process.env.WEB_E2E_API_KEY;

async function login(page: import('@playwright/test').Page, apiKey: string): Promise<void> {
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, apiKey);
}

test.describe('CI smoke: tasks page', () => {
  test.skip(
    !API_KEY,
    'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite against a running kernel (see README.md)',
  );

  test('tasks: list renders (empty state is fine) with the bilingual header and filters', async ({
    page,
  }) => {
    await login(page, API_KEY as string);
    await page.goto('/#/work/tasks');
    await expect(page.getByTestId('tasks-empty').or(page.getByTestId('tasks-list'))).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole('heading', { name: /任务/ })).toBeVisible();
    await expect(page.getByRole('tab', { name: /进行中/ })).toBeVisible();
  });

  test('tasks: a list that could not be loaded is said on the page, not in a card down to the bottom', async ({
    page,
  }) => {
    await login(page, API_KEY as string);
    await page.route('**/api/cap/list_tasks', (route) =>
      route.fulfill({ status: 500, json: { ok: false, error: { code: 'internal_error' } } }),
    );
    await page.goto('/#/work/tasks');
    const banner = page.getByTestId('tasks-error');
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner.getByRole('button', { name: '重试' })).toBeVisible();
    const pane = page.locator('.md-pane').filter({ has: banner });
    await expect(pane).toHaveCSS('border-top-width', '0px');
    const heights = await Promise.all([pane.boundingBox(), banner.boundingBox()]);
    expect(heights[0]?.height).toBe(heights[1]?.height);
  });

  test('tasks: a deep link to an unknown task shows the drawer without crashing', async ({
    page,
  }) => {
    await login(page, API_KEY as string);
    await page.goto('/#/work/tasks/00000000-0000-0000-0000-000000000000');
    // `get_task` answers 404 for an unknown id; the drawer stays on its skeleton / the list
    // reloads — either way the page itself must still be there. Console redesign P3-4 part B made
    // Tasks a `kit/master-detail` layout (same as Approvals/V6): at this suite's default
    // 1280×720 viewport (≥1180px, the wide layout) `task-drawer` is the always-mounted detail
    // pane, not a modal Escape can dismiss — clearing the id (not Escape) is what returns to the
    // plain list, and the pane itself stays visible throughout, now showing its own empty state.
    await expect(page.getByTestId('task-drawer')).toBeVisible({ timeout: 15_000 });
    await page.goto('/#/work/tasks');
    await expect(page.getByTestId('tasks-empty').or(page.getByTestId('tasks-list'))).toBeVisible();
    // Wide layout: with tasks, the detail pane falls back to its placeholder; with none (this
    // CI workspace), there is no detail pane at all — either way no task detail is shown.
    await expect(page.getByTestId('task-detail')).toHaveCount(0);
  });
});
