import { type Page, expect } from '@playwright/test';
import { loginWithApiKey, loginWithPassword, reachLoginForm } from '../auth-helpers.js';
import { userMenuButton } from './nav.js';

/**
 * e2e/lib/auth.ts: the two session-establishing flows the S8 W1-B gates (`e2e/00-gates/`) and
 * journeys (`e2e/journeys/`) both need, factored out once rather than re-derived per file the way
 * every pre-existing spec's own local `login()`/`signInAsAdmin()` does (see e.g.
 * workspaces.spec.ts's own doc comment on why *that* file keeps a local copy — those predate this
 * one and are left alone, S8 W1-B does not touch other spec files). `auth-helpers.ts` stays the
 * single place for the byte-identical low-level form interactions; this module adds the
 * higher-level "get me a signed-in owner/admin session" wrappers on top, shared by every file
 * under `00-gates/` and `journeys/`.
 */

export const OWNER_API_KEY = process.env.WEB_E2E_API_KEY;
export const ADMIN_LOGIN = process.env.WEB_E2E_ADMIN_LOGIN;
export const ADMIN_INITIAL_PASSWORD = process.env.WEB_E2E_ADMIN_INITIAL_PASSWORD;
/** The same workspace owner as `OWNER_API_KEY`'s, with a permanent console password (CI's "Set
 *  console passwords" step) — for the pages a password session shows differently. */
export const OWNER_LOGIN = process.env.WEB_E2E_OWNER_LOGIN;
export const OWNER_PASSWORD = process.env.WEB_E2E_OWNER_PASSWORD;

/** Workspace owner, apiKey session — same shape as every existing spec's own `login()` helper
 *  (chat.spec.ts, governance.spec.ts, …). */
export async function loginAsOwner(
  page: Page,
  apiKey: string = OWNER_API_KEY as string,
): Promise<void> {
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithApiKey(page, apiKey);
}

/** Workspace owner, password (cookie) session — legacy 1022: 设置 · 账户 and 安全 show their profile,
 *  workspaces, password and API key rows only to a password session. The owner belongs to one
 *  workspace, which the console selects on sign-in. */
export async function loginAsOwnerWithPassword(
  page: Page,
  login: string = OWNER_LOGIN as string,
  password: string = OWNER_PASSWORD as string,
): Promise<void> {
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithPassword(page, login, password);
  await expect(userMenuButton(page)).toBeVisible({ timeout: 15_000 });
}

/**
 * Platform administrator, cookie session — copied from workspaces.spec.ts's `signInAsAdmin`
 * (identical reasoning: tolerate both "still on the kernel-issued initial temporary password" and
 * "already forced through a change by an earlier attempt/run" so a CI retry of a gate test is
 * idempotent). `00-gates/` runs before every other spec file (its directory is prefixed `00-` on
 * purpose — see that directory's own README/doc comment), so in an un-retried run `admin` is
 * always still on its initial password here; the fallback exists only for a retried gate test.
 */
export async function loginAsAdmin(
  page: Page,
  login: string = ADMIN_LOGIN as string,
  initialPassword: string = ADMIN_INITIAL_PASSWORD as string,
): Promise<void> {
  const changedPassword = `${initialPassword}-changed`;
  const changePasswordHeading = page.getByTestId('change-password-title');
  const shell = userMenuButton(page);
  const badCredentials = page.getByText('登录名或密码不正确');

  await page.goto('/');
  await reachLoginForm(page);
  await loginWithPassword(page, login, initialPassword);
  await expect(changePasswordHeading.or(shell).or(badCredentials).first()).toBeVisible({
    timeout: 15_000,
  });

  if (await badCredentials.isVisible().catch(() => false)) {
    await page.locator('#login-password').fill(changedPassword);
    await page.getByTestId('login-submit').click();
    await expect(changePasswordHeading.or(shell).first()).toBeVisible({ timeout: 15_000 });
  }

  if (await changePasswordHeading.isVisible().catch(() => false)) {
    // By id, not getByLabel — see auth-helpers.ts's loginWithPassword doc comment (same
    // required-field accessible-name issue affects ChangePasswordPage's fields too).
    await page.locator('#cp-current-password').fill(initialPassword);
    await page.locator('#cp-new-password').fill(changedPassword);
    await page.locator('#cp-confirm-password').fill(changedPassword);
    await page.getByTestId('change-password-submit').click();
  }

  await expect(shell).toBeVisible({ timeout: 15_000 });
}

/**
 * The signed-in owner's id, read off the real `get_workspace` as the page makes it. Wrapped in an
 * object: an async function returning the bare promise would adopt it, and awaiting the route
 * set-up would then wait for a request the page has not made yet.
 */
export async function signedInOwner(page: Page): Promise<{ id: Promise<string> }> {
  let resolve: (id: string) => void = () => undefined;
  const owner = new Promise<string>((done) => {
    resolve = done;
  });
  // Only the first read that names the caller is looked into; every later one goes on as it is.
  // One the page makes as a test ends (a click that opens another page) used to be fetched here
  // and then lose its response to the closing context — "Response has been disposed" thrown from
  // this handler failed a test whose every step had passed.
  let known = false;
  await page.route('**/api/cap/get_workspace', async (route) => {
    if (known) {
      await route.fallback();
      return;
    }
    try {
      const response = await route.fetch();
      const body = (await response.json()) as { result?: { caller?: { id?: string } } };
      const id = body.result?.caller?.id;
      if (id) {
        known = true;
        resolve(id);
      }
      await route.fulfill({ response });
    } catch (error) {
      // The context closed while this read was out: nobody waits for its answer any more.
      if (!String(error).includes('has been disposed')) throw error;
      await route.fallback().catch(() => undefined);
    }
  });
  return { id: owner };
}
