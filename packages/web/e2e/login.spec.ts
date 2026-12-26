import type { Page } from '@playwright/test';
import { loginWithPassword, reachLoginForm } from './auth-helpers.js';
import { loginAsAdmin } from './lib/auth.js';
import { clickNav, signOut, userMenuButton } from './lib/nav.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/login.spec.ts: the P-A1 acceptance flow (docs/platform-admin-design.md §4/§5) — admin first
 * login (forced password change → lands on the platform overview) → owner password login →
 * temporary-password forced change → account lockout. Opt-in only, same convention as every other
 * spec in this directory.
 *
 * `playwright.config.ts` runs this file *last*, as its own `chromium-login` project that depends on
 * the `chromium` project holding every other spec (P-A2: alphabetical order alone would put
 * `workspaces.spec.ts` after this file, whose final test locks `admin` for five minutes). The
 * `admin` user already exists (the kernel pre-creates it on startup, docs/platform-admin-design.md
 * §4); `workspaces.spec.ts` logs in as `admin` before this file, so the first test below normally
 * takes its "password already changed" branch.
 *
 * Requires: `WEB_E2E_BASE_URL`, `WEB_E2E_ADMIN_LOGIN`/`WEB_E2E_ADMIN_INITIAL_PASSWORD` (the
 * pre-created platform administrator's random temporary password, read from
 * `${NEXTTIME_DATA}/secrets/setup/initial-admin-password` before any bootstrap step runs — see
 * docs/runbooks/web-console.md's "CI（Playwright）" section), `WEB_E2E_OWNER_LOGIN`/
 * `WEB_E2E_OWNER_PASSWORD` (a workspace owner with a permanent console password) and
 * `WEB_E2E_TEMP_LOGIN`/`WEB_E2E_TEMP_PASSWORD` (a second principal with a temporary one, i.e.
 * `must_change_password`) — both set up by `bootstrap.js set-password` in CI, see that workflow's
 * "Set console passwords" step.
 *
 * Test order within this file matters and is NOT alphabetical — Playwright runs a file's own
 * tests in declaration order. "5 wrong passwords lock the account" is declared last on purpose:
 * it locks the `admin` account itself for 5 minutes, and nothing else in this suite (this file's
 * own earlier tests included, all idempotent for a CI retry) or after it needs `admin` again.
 */

const ADMIN_LOGIN = process.env.WEB_E2E_ADMIN_LOGIN;
const ADMIN_INITIAL_PASSWORD = process.env.WEB_E2E_ADMIN_INITIAL_PASSWORD;
const OWNER_LOGIN = process.env.WEB_E2E_OWNER_LOGIN;
const OWNER_PASSWORD = process.env.WEB_E2E_OWNER_PASSWORD;
const TEMP_LOGIN = process.env.WEB_E2E_TEMP_LOGIN;
const TEMP_PASSWORD = process.env.WEB_E2E_TEMP_PASSWORD;

const BAD_CREDENTIALS_MESSAGE = '登录名或密码不正确';

/** A capability as the signed-in user (cookie), from Node: what is set up around the page under test. */
async function callCap<T>(page: Page, name: string, data: unknown): Promise<T> {
  const res = await page.request.post(`/api/cap/${name}`, {
    headers: { 'x-requested-with': 'nexttime' },
    data,
  });
  const body = (await res.json()) as { ok: boolean; result?: T; error?: { message: string } };
  if (!body.ok) throw new Error(`capability ${name} failed: ${body.error?.message}`);
  return body.result as T;
}

/** One sign-in that is turned down: what the kernel answered, and what the page then says. */
async function turnedDown(page: Page, login: string, password: string) {
  const answer = page.waitForResponse((r) => r.url().endsWith('/api/auth/login'));
  await loginWithPassword(page, login, password);
  const status = (await answer).status();
  // The form is usable again once the page has taken the answer in; until then it shows the last one.
  await expect(page.locator('#login-password')).toBeFocused();
  return { status, says: await page.getByTestId('login-refused').innerHTML() };
}

test.describe('P-A1 acceptance: admin first login, password login, forced change, lockout', () => {
  test.skip(
    !ADMIN_LOGIN ||
      !ADMIN_INITIAL_PASSWORD ||
      !OWNER_LOGIN ||
      !OWNER_PASSWORD ||
      !TEMP_LOGIN ||
      !TEMP_PASSWORD,
    'set WEB_E2E_BASE_URL, WEB_E2E_ADMIN_LOGIN/ADMIN_INITIAL_PASSWORD, WEB_E2E_OWNER_LOGIN/PASSWORD and WEB_E2E_TEMP_LOGIN/PASSWORD to run this suite (see README.md)',
  );

  test('admin: first login -> forced change -> platform overview -> open Users -> sign out (idempotent for CI retry)', async ({
    page,
  }) => {
    const adminLogin = ADMIN_LOGIN as string;
    const initialPassword = ADMIN_INITIAL_PASSWORD as string;
    const changedPassword = `${initialPassword}-changed`;

    const changePasswordHeading = page.getByTestId('change-password-title');
    const overviewHeading = page.getByRole('heading', { name: '概览', exact: true });
    // The user menu's button: in both shells, wherever this admin lands (batch 1, D1).
    const shell = userMenuButton(page);
    const badCredentials = page.getByText(BAD_CREDENTIALS_MESSAGE);

    // `.first()` on every `.or()` chain below: `overviewHeading` (the page `<h1>`) and
    // `shell` (the user menu's button) are designed to be on screen *together* once the
    // admin is past the change-password screen — a bare `expect(a.or(b)).toBeVisible()` would hit
    // Playwright's strict-mode "resolved to 2 elements" error the instant both match, unlike
    // `changePasswordHeading`/`wsStatus` elsewhere in this file, which never co-occur.
    await page.goto('/');
    await reachLoginForm(page);
    await loginWithPassword(page, adminLogin, initialPassword);
    await expect(
      changePasswordHeading.or(overviewHeading).or(shell).or(badCredentials).first(),
    ).toBeVisible({ timeout: 15_000 });

    if (await badCredentials.isVisible().catch(() => false)) {
      // A previous (retried) run already changed the password away from the initial one — try
      // the deterministic changed password instead.
      await page.locator('#login-password').fill(changedPassword);
      await page.getByTestId('login-submit').click();
      await expect(changePasswordHeading.or(overviewHeading).or(shell).first()).toBeVisible({
        timeout: 15_000,
      });
    }

    if (await changePasswordHeading.isVisible().catch(() => false)) {
      await page.locator('#cp-current-password').fill(initialPassword);
      await page.locator('#cp-new-password').fill(changedPassword);
      await page.locator('#cp-confirm-password').fill(changedPassword);
      await page.getByTestId('change-password-submit').click();
    }

    await expect(overviewHeading.or(shell).first()).toBeVisible({
      timeout: 15_000,
    });
    if (!(await overviewHeading.isVisible().catch(() => false))) {
      await clickNav(page, '概览');
      await expect(overviewHeading).toBeVisible({ timeout: 15_000 });
    }

    await clickNav(page, '用户');
    await expect(page.getByRole('heading', { name: '用户', exact: true })).toBeVisible({
      timeout: 15_000,
    });

    await signOut(page);
    await expect(page.getByTestId('login-submit')).toBeVisible();
  });

  test('owner: password login -> shell -> sign out -> GET /api/auth/me is 401', async ({
    page,
  }) => {
    const ownerLogin = OWNER_LOGIN as string;
    const ownerPassword = OWNER_PASSWORD as string;

    await page.goto('/');
    await reachLoginForm(page);
    await loginWithPassword(page, ownerLogin, ownerPassword);
    await expect(page.getByTestId('ws-status')).toHaveAttribute('data-status', 'connected', {
      timeout: 15_000,
    });
    // Batch 1b (D7): the console opens on 今天.
    await expect(page.getByTestId('today-page')).toBeVisible();

    // R-15: the console shows the login form at once and revokes the cookie in the background, so
    // the check below waits for that revoke to answer; asking /me before it lands races it.
    const loggedOut = page.waitForResponse(
      (r) => r.url().endsWith('/api/auth/logout') && r.request().method() === 'POST',
    );
    await signOut(page);
    await expect(page.getByTestId('login-submit')).toBeVisible();
    expect((await loggedOut).status()).toBe(200);

    const res = await page.request.get('/api/auth/me');
    expect(res.status()).toBe(401);
  });

  test('temporary password: forced change -> shell -> sign out -> log in with the new password -> shell', async ({
    page,
  }) => {
    const tempLogin = TEMP_LOGIN as string;
    const oldPassword = TEMP_PASSWORD as string;
    const newPassword = `${oldPassword}-changed`;

    const wsStatus = page.getByTestId('ws-status');
    const changePasswordHeading = page.getByTestId('change-password-title');
    const badCredentials = page.getByText(BAD_CREDENTIALS_MESSAGE);

    await page.goto('/');
    await reachLoginForm(page);
    await loginWithPassword(page, tempLogin, oldPassword);
    await expect(changePasswordHeading.or(wsStatus).or(badCredentials)).toBeVisible({
      timeout: 15_000,
    });

    if (await badCredentials.isVisible().catch(() => false)) {
      // A previous (retried) run already changed the password away from the original temporary
      // one — try the deterministic new one instead.
      await page.locator('#login-password').fill(newPassword);
      await page.getByTestId('login-submit').click();
      await expect(changePasswordHeading.or(wsStatus)).toBeVisible({ timeout: 15_000 });
    }

    if (await changePasswordHeading.isVisible().catch(() => false)) {
      // Wrong current password -> inline error, no state change.
      await page.locator('#cp-current-password').fill('definitely-wrong');
      await page.locator('#cp-new-password').fill(newPassword);
      await page.locator('#cp-confirm-password').fill(newPassword);
      await page.getByTestId('change-password-submit').click();
      await expect(page.getByText('当前密码不正确')).toBeVisible();

      await page.locator('#cp-current-password').fill(oldPassword);
      await page.getByTestId('change-password-submit').click();
    }
    await expect(wsStatus).toHaveAttribute('data-status', 'connected', { timeout: 15_000 });

    await signOut(page);
    await expect(page.getByTestId('login-submit')).toBeVisible();

    // Sign in again with the NEW password.
    await reachLoginForm(page);
    await loginWithPassword(page, tempLogin, newPassword);
    await expect(wsStatus).toHaveAttribute('data-status', 'connected', { timeout: 15_000 });
  });

  test('no workspace yet: copies the login to hand over; once added, a reload opens the console', async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(90_000);
    const login = `nows${Date.now().toString(36)}`;
    const admin = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' });
    const adminPage = await admin.newPage();
    try {
      await loginAsAdmin(adminPage);
      const created = await callCap<{ user: { id: string }; temporaryPassword: string }>(
        adminPage,
        'create_user',
        { login, displayName: 'No Workspace Yet', workspaceId: null },
      );
      const newPassword = `${created.temporaryPassword}-1`;

      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.goto('/');
      await reachLoginForm(page);
      await loginWithPassword(page, login, created.temporaryPassword);
      await expect(page.getByTestId('change-password-title')).toBeVisible({ timeout: 15_000 });
      await page.getByLabel(/当前密码/).fill(created.temporaryPassword);
      await page.getByLabel(/^新密码/).fill(newPassword);
      await page.getByLabel(/确认新密码/).fill(newPassword);
      await page.getByRole('button', { name: '更改密码' }).click();

      await expect(page.getByRole('heading', { name: '你还不属于任何工作区' })).toBeVisible();
      await page.getByRole('button', { name: '复制我的登录名' }).click();
      await expect(page.getByRole('button', { name: '已复制' })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(login);

      // The person it was handed to adds them; the page says a reload is all that is left to do.
      const { items } = await callCap<{ items: { id: string; status: string }[] }>(
        adminPage,
        'list_workspaces',
        {},
      );
      const workspace = items.find((item) => item.status === 'active');
      await callCap(adminPage, 'add_membership', {
        userId: created.user.id,
        workspaceId: workspace?.id,
        role: 'member',
      });
      await page.reload();
      await expect(page.getByTestId('ws-status')).toHaveAttribute('data-status', 'connected', {
        timeout: 15_000,
      });
    } finally {
      await admin.close();
    }
  });

  test('5 wrong passwords lock the admin account, and the page never says so: a locked account and one that does not exist read the same', async ({
    page,
  }) => {
    const adminLogin = ADMIN_LOGIN as string;
    // The current password by this point in the run: the first test above changes it to this one.
    const currentPassword = `${ADMIN_INITIAL_PASSWORD as string}-changed`;

    await page.goto('/');
    await reachLoginForm(page);

    const wrong = await turnedDown(page, adminLogin, 'definitely-the-wrong-password');
    // Tolerant of an account already locked by a retried run of this same test.
    expect([401, 423]).toContain(wrong.status);
    for (let attempt = 1; attempt < 5; attempt++) {
      await turnedDown(page, adminLogin, 'definitely-the-wrong-password');
    }

    // Even the right password is refused now, and the page still says what it said at first.
    const locked = await turnedDown(page, adminLogin, currentPassword);
    expect(locked.status).toBe(423);
    expect(locked.says).toBe(wrong.says);
    await expect(page.getByText(BAD_CREDENTIALS_MESSAGE)).toBeVisible();
    await expect(page.getByTestId('login-refused')).toContainText('过几分钟再来');

    // Nor does it read any differently for a login nobody has.
    const nobody = await turnedDown(page, `nobody${Date.now().toString(36)}`, 'wrong-password');
    expect(nobody.says).toBe(locked.says);
  });
});
