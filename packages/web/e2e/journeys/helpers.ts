import { type Page, expect } from '@playwright/test';
import { loginWithPassword, reachLoginForm } from '../auth-helpers.js';
import { loginAsAdmin, loginAsOwner } from '../lib/auth.js';
import { type NavLabel, clickNav, navLink, openNavDrawer } from '../lib/nav.js';

/**
 * e2e/journeys/helpers.ts: shared plumbing for the six S8 F4 journey specs (`journeys/*.spec.ts`)
 * — login as the two roles a journey typically needs, and navigation by the Sidebar's own visible
 * label rather than a hard-coded `#/...` hash (F4's own instruction: a journey narrates what a
 * person clicks, not which route that happens to be — `lib/router.ts`'s hash shape is an
 * implementation detail a journey spec should survive a change to). See `journeys/README.md` for
 * how a journey is specified and what "host read-only smoke" will mean once one of these runs
 * against a real host.
 *
 * Deliberately plain `journeys/`, not directory-ordering-hacked: an earlier version of this file
 * prefixed the directory `01-` (right after `00-gates/`) specifically so it ran *before*
 * `chat.spec.ts` — `chat.spec.ts`'s own first test creates a Chat it never archives, which would
 * otherwise shadow `application/linkage/chat-targets.ts`'s "most recently created Chat" targeting
 * that the seeded ActionRequests actually linked into. That ordering hack traded one bug for
 * another: running *before* `approvals.spec.ts` too meant journey ③'s own approvals landed
 * "approved" status lines in the same Chat that `approvals.spec.ts`'s own (unscoped, `data-
 * status="approved"`) assertion expects to be the only one there. An even later version tried
 * searching the Chat list for the card instead of assuming "most recent" — that avoided both
 * ordering problems, but CI evidence (a committed database snapshot from a failing run) then
 * showed the deeper reason to stop chasing this entirely: a single ActionRequest's `system.
 * action_update` messages can land in more than one Chat across the approved→failed transition —
 * a kernel-side `resolveDefaultChat` behaviour, out of this lane's file scope
 * (`packages/kernel/**`) to change. `journeys/03-approve-action.spec.ts` now reads the decided
 * state from `ApprovalQueuePage`'s own 历史 History tab instead — the authoritative,
 * single-page source `list_action_requests` already is, sidestepping "which Chat" altogether.
 */

export const OWNER_API_KEY = process.env.WEB_E2E_API_KEY;
/** The fake stack's second principal (`.github/workflows/e2e.yml` "Add a second principal") is
 *  seeded as `operator`, not `member` — the closest role the CI stack actually creates. A journey
 *  that specifically needs a *member*-role principal (no operator/owner capability) has no fixture
 *  for that yet; note it in the journey's own header rather than silently substituting operator
 *  for member. */
export const SECOND_PRINCIPAL_API_KEY = process.env.WEB_E2E_API_KEY_B;

export async function asOwner(page: Page): Promise<void> {
  await loginAsOwner(page);
}

export async function asAdmin(page: Page): Promise<void> {
  await loginAsAdmin(page);
}

export async function asSecondPrincipal(page: Page): Promise<void> {
  await loginAsOwner(page, SECOND_PRINCIPAL_API_KEY as string);
}

/** The nav item labelled (in Chinese) `labelZh` — `e2e/lib/nav.ts`, the one place specs reach the
 *  navigation (by its visible label inside the 「Sections」 navigation; see that file for why). */
export function navItem(page: Page, labelZh: NavLabel) {
  return navLink(page, labelZh);
}

/** ≤960px (`components/shell/AppShell.tsx`'s own breakpoint) `Sidebar` is not in the DOM — open
 *  `NavDrawer` via `MobileTopBar`'s menu button (`nav-open`) first, so the `nav-<section>` item
 *  `navItem` looks for actually exists to click. A no-op above 960px (`nav-open` does not exist
 *  there, and is never queried). `page.viewportSize()` is synchronous/local — every journey spec
 *  sets the width once with `page.setViewportSize` before running, so this never races a resize. */
async function openNavDrawerIfNarrow(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  if (viewport !== null && viewport.width > 960) return;
  await openNavDrawer(page);
}

/** Clicks the nav item and waits for the resulting page's own `<h1>` (every page uses
 *  `components/ui/PageHeader.tsx`, one per page) to carry the same label — the generic "did the
 *  click actually navigate" signal every journey step needs without each one restating it.
 *  `level: 1` (not just a `RegExp` name match): some pages nest a second heading whose text also
 *  contains `labelZh` as a substring (e.g. AuditPage's own `<h1>审计 Audit</h1>` plus a nested
 *  `<h2>审计流 Audit log</h2>`) — restricting to `<h1>` is what every page's single PageHeader
 *  actually guarantees, a plain substring match on "heading, any level" does not. */
export async function goToByLabel(page: Page, labelZh: NavLabel): Promise<void> {
  await openNavDrawerIfNarrow(page);
  // `clickNav` moves between the workspace console and the platform shell when it has to.
  await clickNav(page, labelZh);
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(labelZh) })).toBeVisible({
    timeout: 15_000,
  });
}

/**
 * Admin creates a platform user (新建用户) and captures its one-time-shown temporary password —
 * the first half of `workspaces.spec.ts`'s P-A2 acceptance flow, factored out here because both
 * `createFreshWorkspace` below and `06-add-member.spec.ts` need exactly this step and nothing
 * about it differs between them. Assumes the caller is already signed in as admin and stays there
 * — does not itself navigate away afterwards.
 */
export async function createPlatformUser(
  page: Page,
  displayName: string,
): Promise<{ readonly login: string; readonly temporaryPassword: string }> {
  const login = `journey${Date.now().toString(36)}`;
  await goToByLabel(page, '用户');
  await page.getByTestId('new-user').click();
  const userDrawer = page.getByTestId('create-user-drawer');
  await expect(userDrawer.getByTestId('create-user-form')).toBeVisible();
  await userDrawer.locator('#cu-login').fill(login);
  await userDrawer.locator('#cu-display-name').fill(displayName);
  await userDrawer.getByTestId('create-user-submit').click();
  const password = page.getByTestId('temporary-password-value');
  await expect(password).toBeVisible({ timeout: 15_000 });
  const temporaryPassword = (await password.textContent())?.trim() ?? '';
  await page.getByTestId('temporary-password-ack').click();
  await expect(page.getByTestId('temporary-password-dialog')).toBeHidden();
  return { login, temporaryPassword };
}

/**
 * `fresh-workspace fixture` (F4's own wording) — admin creates a platform user (`createPlatformUser`
 * above), then a workspace owned by that user (the exact UI flow `workspaces.spec.ts`'s P-A2
 * acceptance already exercises end to end), returning the new owner's login/temporary password so
 * a journey can sign in as a genuinely empty workspace rather than the shared, ever-accumulating
 * `ci-e2e` one every other spec (and `00-gates/`) also touches. Slow (two drawer round-trips) —
 * only worth it for a journey whose success criteria specifically depend on an empty canvas.
 */
export async function createFreshWorkspace(
  page: Page,
  options: { readonly purpose?: 'admin_trial' } = {},
): Promise<{
  readonly workspaceName: string;
  readonly ownerLogin: string;
  readonly ownerTemporaryPassword: string;
}> {
  const suffix = Date.now().toString(36);
  const workspaceName = `journey-${suffix}`;

  await asAdmin(page);
  const { login: ownerLogin, temporaryPassword: ownerTemporaryPassword } = await createPlatformUser(
    page,
    `Journey owner ${suffix}`,
  );

  await goToByLabel(page, '工作区');
  await page.getByTestId('new-workspace').click();
  const wsDrawer = page.getByTestId('create-workspace-drawer');
  await expect(wsDrawer.getByTestId('create-workspace-form')).toBeVisible();
  await wsDrawer.locator('#cw-name').fill(workspaceName);
  // UserPicker is one searchable list (legacy 153 ①): typing the login re-asks `list_users`.
  const ownerBox = wsDrawer.getByTestId('create-workspace-owner');
  // The default owner's name lands in this box when the directory's first read answers: let it
  // arrive, so the form is settled before the new owner is typed.
  await expect(ownerBox).not.toHaveValue(/^(正在读取…)?$/, { timeout: 15_000 });
  await ownerBox.fill(ownerLogin);
  const ownerOption = wsDrawer.getByRole('option').filter({ hasText: `${ownerLogin} — ` });
  await expect(ownerOption).toHaveCount(1);
  await ownerOption.click();
  await expect(ownerBox).toHaveValue(new RegExp(`^${ownerLogin} — `));
  // Legacy 596 / 610 (`nav-drawer.spec.ts`): a trial workspace, when asked for (用途 试验).
  if (options.purpose !== undefined) {
    await wsDrawer.getByTestId('create-workspace-purpose').selectOption(options.purpose);
  }
  await wsDrawer.getByTestId('create-workspace-submit').click();
  await expect(wsDrawer).toBeHidden({ timeout: 20_000 });
  // `PlatformWorkspacesPage`'s `handleCreated` swaps the same drawer over to the new workspace's
  // own detail panel, so an overlay stays up and intercepts every click outside it (the sidebar's
  // 登出 included) — close it so the caller starts from a page with no drawer open.
  const overlay = page.getByTestId('drawer-overlay');
  await expect(overlay).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);

  return { workspaceName, ownerLogin, ownerTemporaryPassword };
}

/**
 * Signs the freshly created platform user in through the password form (always on the initial
 * temporary password — unlike `loginAsAdmin`'s tolerant retry, this login has never been attempted
 * before) and completes the forced password change every first login requires (P-A1). Assumes the
 * caller is not currently signed in as anyone else (sign out of whichever session created the
 * fresh workspace first — `createFreshWorkspace` leaves the admin session signed in). Returns the
 * new, permanent password, in case a caller needs to sign this owner back in later in the same
 * test. Same field-by-id reasoning as `loginWithPassword`'s own doc comment
 * (`06-add-member.spec.ts`'s step 3 is the byte-identical precedent this is factored out of).
 */
export async function signInAsFreshOwner(
  page: Page,
  login: string,
  temporaryPassword: string,
): Promise<string> {
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithPassword(page, login, temporaryPassword);
  await expect(page.getByTestId('change-password-title')).toBeVisible({
    timeout: 15_000,
  });
  const newPassword = `${temporaryPassword}-1`;
  await page.locator('#cp-current-password').fill(temporaryPassword);
  await page.locator('#cp-new-password').fill(newPassword);
  await page.locator('#cp-confirm-password').fill(newPassword);
  await page.getByTestId('change-password-submit').click();
  return newPassword;
}

/**
 * Picks this signed-in user's own ('所有者') workspace membership from the switcher — needed
 * whenever the caller also belongs to the platform default workspace, which every platform user
 * does unless created with an explicit "不加入任何工作区" choice (`create_user`'s own default,
 * `CreateUserForm.tsx` — `createPlatformUser` above leaves the picker at that default), so a fresh
 * owner has two memberships and the switcher renders. Same pattern `gate-host.spec.ts`/
 * `integrations.spec.ts` each keep as a local `ensureOwnedWorkspaceSelected` (those callers are the
 * platform administrator, not this function's caller, hence not reused directly) —
 * `06-add-member.spec.ts` instead picks its target workspace by name because its new member is not
 * that workspace's owner; this one is.
 */
export async function selectOwnedWorkspace(page: Page): Promise<void> {
  const switcher = page.getByTestId('workspace-switcher');
  await expect(switcher).toBeVisible({ timeout: 15_000 });
  const option = switcher.locator('option', { hasText: '(所有者)' });
  await expect(option).toHaveCount(1);
  const workspaceId = await option.getAttribute('value');
  expect(workspaceId ?? '').not.toBe('');
  await switcher.selectOption(workspaceId as string);
  await expect(switcher).toHaveValue(workspaceId as string, { timeout: 15_000 });
  await expect(switcher).toBeEnabled();
}
