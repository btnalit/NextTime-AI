import { loginWithPassword, reachLoginForm } from './auth-helpers.js';
import { clickNav, signOut } from './lib/nav.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/explorer.spec.ts: CI smoke coverage for the Explorer's cookie-based auth (S4.1 rewrite —
 * the old `POST /api/explorer/session` key-exchange, `lib/explorer-session.ts`, is gone). The
 * Explorer (`packages/kernel/src/interfaces/explorer-contract`) now reads the same console
 * session cookie the workspace console itself uses plus the `nexttime_workspace` selector cookie
 * `lib/auth-api.ts` `setWorkspaceCookie` sets — an API-key session has neither, so this suite must
 * log in with a password, not an API key (unlike every other spec in this directory).
 *
 * Requires: `WEB_E2E_BASE_URL`, `WEB_E2E_OWNER_LOGIN`/`WEB_E2E_OWNER_PASSWORD` (a workspace owner
 * with a permanent console password — see `login.spec.ts`'s own doc comment for how CI sets this
 * up) and a kernel started with a Handle signing key configured (`docs/runbooks/`).
 */

const OWNER_LOGIN = process.env.WEB_E2E_OWNER_LOGIN;
const OWNER_PASSWORD = process.env.WEB_E2E_OWNER_PASSWORD;

async function login(
  page: import('@playwright/test').Page,
  loginName: string,
  password: string,
): Promise<void> {
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithPassword(page, loginName, password);
  // Not a URL/hash assertion — see chat.spec.ts's own doc comment on why: a bare `/` load has no
  // `location.hash`, and `routeFromHash('')` resolves straight to the default `chats` route. The
  // signed-in shell (Sidebar's connection indicator) is the reliable "we're past the login
  // screen" signal instead.
  await expect(page.getByTestId('ws-status')).toHaveAttribute('data-status', 'connected', {
    timeout: 15_000,
  });
}

test.describe('S4.1: Explorer cookie auth', () => {
  test.skip(
    !OWNER_LOGIN || !OWNER_PASSWORD,
    'set WEB_E2E_BASE_URL, WEB_E2E_OWNER_LOGIN and WEB_E2E_OWNER_PASSWORD to run this suite against a running kernel (see README.md)',
  );

  test('no credentials -> 401', async ({ request }) => {
    // `request` is a fresh context with no cookies — no console login has happened on it.
    const res = await request.get('/api/graph/nodes');
    expect(res.status()).toBe(401);
    const body = await res.json();
    expect(typeof body.detail).toBe('string');
  });

  test('password login installs the console + workspace-selector cookies; the same browser context reaches the graph', async ({
    page,
  }) => {
    const ownerLogin = OWNER_LOGIN as string; // guarded by test.skip above
    const ownerPassword = OWNER_PASSWORD as string;
    await login(page, ownerLogin, ownerPassword);

    // `page.request` shares the page's own cookie jar, so both cookies App.tsx's login installed
    // (the server-set `nexttime_console_session`, and `lib/auth-api.ts` `setWorkspaceCookie`'s
    // `nexttime_workspace`) are sent here too.
    const res = await page.request.get('/api/graph/nodes');
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.nodes)).toBe(true);
  });

  test('S6-C / batch 5: 图谱’s header links to the Explorer only while its bundle is built', async ({
    page,
  }) => {
    // The link left the sidebar for 图谱's header (console redesign batch 5); its visibility
    // follows the placeholder probe exactly (`lib/explorer-probe.ts`). CI does not build the
    // bundle, so there it is absent; a deployment with a real bundle shows it.
    const ownerLogin = OWNER_LOGIN as string;
    const ownerPassword = OWNER_PASSWORD as string;
    await login(page, ownerLogin, ownerPassword);
    await clickNav(page, '图谱');
    await expect(page.getByRole('heading', { level: 1, name: '图谱' })).toBeVisible();
    await expect(page.getByTestId('nav-explorer')).toHaveCount(0);
    const explorerBody = await (await page.request.get('/explorer/')).text();
    const bundleBuilt = !explorerBody.includes('Explorer bundle not built');
    const explorerLink = page.getByTestId('graph-open-explorer');
    if (bundleBuilt) {
      await expect(explorerLink).toHaveAttribute('href', '/explorer/');
      await expect(explorerLink).toHaveAttribute('target', '_blank');
    } else {
      // The probe answers once per page load: wait for 图谱's own reads, then the link is absent.
      await expect(page.getByTestId('graph-open-types')).toBeVisible();
      await expect(explorerLink).toHaveCount(0);
    }
  });

  test('Sign out clears both cookies -> 401 again', async ({ page }) => {
    const ownerLogin = OWNER_LOGIN as string;
    const ownerPassword = OWNER_PASSWORD as string;
    await login(page, ownerLogin, ownerPassword);
    expect((await page.request.get('/api/graph/nodes')).status()).toBe(200);

    await signOut(page);
    await expect(page.getByTestId('login-submit')).toBeVisible();

    await expect
      .poll(async () => (await page.request.get('/api/graph/nodes')).status(), { timeout: 10_000 })
      .toBe(401);
  });
});
