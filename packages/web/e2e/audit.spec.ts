import { loginWithApiKey, reachLoginForm } from './auth-helpers.js';
import { expect, test } from './lib/test.js';
import { expectReadableErrors } from './lib/ux-lint.js';

/**
 * e2e/audit.spec.ts (S6-A A4 / C27 — console-completion-plan §5.5, §9): the 审计 Audit page
 * against a real kernel — the audit stream renders for an owner (the role rule lets an owner
 * call every auditor capability), the object selector carries the kernel's enum, a filter applies as
 * it is chosen, a record opens in place, its object's history and an unknown node's coded error
 * open in a drawer, and the `?resourceType=&resourceId=` entry pre-fills and runs the filter. Requires
 * `WEB_E2E_BASE_URL` + `WEB_E2E_API_KEY` (owner).
 */

const API_KEY = process.env.WEB_E2E_API_KEY;

async function login(page: import('@playwright/test').Page, apiKey: string): Promise<void> {
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, apiKey);
}

test.describe('audit page', () => {
  test.skip(
    !API_KEY,
    'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite against a running kernel (see README.md)',
  );

  test('renders the audit stream with structured rows and the filter selectors', async ({
    page,
  }) => {
    await login(page, API_KEY as string);
    await page.goto('/#/govern/audit');
    const settled = page.getByTestId('audit-list').or(page.getByTestId('audit-empty'));
    // Logging in and reading the workspace already wrote audit rows, so the list is expected;
    // the empty state is tolerated for a kernel that audits nothing on reads.
    await expect(settled).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#audit-resource-type option[value="action_request"]')).toHaveCount(
      1,
    );
    await expect(page.getByTestId('audit-actor-select')).toBeVisible();
    // A filter applies as it is chosen, and the address holds it.
    await page.selectOption('#audit-resource-type', 'workspace');
    await expect(page).toHaveURL(/resourceType=workspace/);
    await expect(settled).toBeVisible({ timeout: 15_000 });
  });

  test('legacy 666: every row says what its act came through, and 经由 narrows the stream to it', async ({
    page,
  }) => {
    await login(page, API_KEY as string);
    await page.goto('/#/govern/audit');
    await page.getByLabel('显示读操作').check();
    const through = page.getByLabel('经由', { exact: true });
    // Signing in and opening this page are the person's own calls: the stream has some.
    await through.selectOption({ label: '本人' });
    // A new filter goes through the loading rows, which hold no chip: both are asked at once.
    const chips = page.getByTestId('audit-row').getByTestId('audit-acting-through');
    await expect
      .poll(async () => [...new Set(await chips.allTextContents())], { timeout: 15_000 })
      .toEqual(['本人']);

    // The platform's own background work, in this workspace: only its rows, or none at all.
    await through.selectOption({ label: '平台后台任务' });
    const settled = page.getByTestId('audit-list').or(page.getByTestId('audit-empty'));
    await expect
      .poll(async () => [await settled.count(), await chips.filter({ hasText: '本人' }).count()], {
        timeout: 15_000,
      })
      .toEqual([1, 0]);
  });

  test('C-021: 时间 narrows the stream to a span or a stretch, and the address holds it', async ({
    page,
  }) => {
    await login(page, API_KEY as string);
    // Signing in reads the workspace: there is a record of the last minutes, and none of 2020.
    await page.goto('/#/govern/audit?reads=1');
    await page.getByLabel('时间', { exact: true }).selectOption({ label: '最近 1 小时' });
    await expect(page).toHaveURL(/within=1h/);
    await expect(page.getByTestId('audit-row').first()).toBeVisible({ timeout: 15_000 });

    await page.getByLabel('时间', { exact: true }).selectOption({ label: '指定时间…' });
    await page.getByLabel('从', { exact: true }).fill('2020-01-01T00:00');
    await page.getByLabel('到', { exact: true }).fill('2020-01-02T00:00');
    await expect(page).toHaveURL(/from=2020-01-01.*to=2020-01-02|from=2019-12-31.*to=2020-01-01/);
    await expect(page.getByTestId('audit-empty')).toBeVisible({ timeout: 15_000 });
    // Opened again from its address, the same stretch is asked.
    await page.reload();
    await expect(page.getByLabel('从', { exact: true })).toHaveValue('2020-01-01T00:00', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('audit-empty')).toBeVisible({ timeout: 15_000 });

    // By keyboard, as a person gives it: a date and no time is taken away, and the page says so
    // instead of showing an end the list does not have; typed through, the year stops at four digits.
    const to = page.getByLabel('到', { exact: true });
    await page.goto('/#/govern/audit?reads=1&from=2020-01-01T00:00:00.000Z');
    await expect(to).toHaveValue('', { timeout: 15_000 });
    await to.pressSequentially('12312019');
    await page.getByRole('heading', { level: 1 }).click();
    await expect(page.getByTestId('audit-time-to-dropped')).toContainText('没有填全');
    await expect(page).not.toHaveURL(/to=/);
    await to.pressSequentially('123120190530P');
    await expect(to).toHaveValue('2019-12-31T17:30');
    await expect(page.getByTestId('audit-time-backwards')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('audit-time-to-dropped')).toHaveCount(0);
  });

  test('a record opens in place, and its object’s history opens over the same list', async ({
    page,
  }) => {
    await login(page, API_KEY as string);
    // Signing in reads the workspace, so every stack has a record of it; a new one has no writes.
    await page.goto('/#/govern/audit?resourceType=workspace&reads=1');
    const record = page.getByTestId('audit-row').first();
    await expect(record).toBeVisible({ timeout: 15_000 });
    const toggle = record.getByRole('button', { name: /的详情$/ });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await page
      .getByTestId('audit-row-links')
      .getByRole('link', { name: '重建这个对象的历史' })
      .click();
    const history = page.getByTestId('audit-history');
    await expect(history.getByTestId('reconstruct-result')).toBeVisible({ timeout: 15_000 });
    // Its reads are left out until asked for.
    await history.getByLabel(/^显示读操作/).check();
    await expect(
      history.getByTestId('reconstruct-records').getByRole('listitem').first(),
    ).toBeVisible();
    // Closing it gives the filtered list back.
    await page.keyboard.press('Escape');
    await expect(history).toHaveCount(0);
    await expect(page).toHaveURL(/resourceType=workspace&reads=1$/);
    await expect(page.locator('#audit-resource-type')).toHaveValue('workspace');
  });

  test('explain: an unknown node id shows the coded error banner', async ({ page }) => {
    await login(page, API_KEY as string);
    await page.goto('/#/govern/audit');
    await page.getByTestId('audit-advanced').getByText('高级', { exact: true }).click();
    await page.locator('#explain-node-id').fill('00000000-0000-0000-0000-000000000000');
    // The id box is a combobox (legacy 153 ①): close its suggestion list before the button.
    await page.locator('#explain-node-id').press('Escape');
    await page.getByTestId('explain-form').getByRole('button', { name: '看溯源' }).click();
    const banner = page.getByTestId('audit-provenance').getByTestId('explain-error');
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toHaveAttribute('data-error-code', /not_found|invalid_params/);
    await expectReadableErrors(page);
  });

  test('deep link ?resourceType=workspace pre-fills and runs the filter', async ({ page }) => {
    await login(page, API_KEY as string);
    await page.goto('/#/govern/audit?resourceType=workspace');
    await expect(page.locator('#audit-resource-type')).toHaveValue('workspace', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('audit-list').or(page.getByTestId('audit-empty'))).toBeVisible();
  });
});
