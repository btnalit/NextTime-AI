import { loginWithPassword, reachLoginForm } from './auth-helpers.js';
import { openRow } from './lib/master-detail.js';
import { clickNav, navLink, userMenuButton } from './lib/nav.js';
import { type Page, expect, test } from './lib/test.js';

/**
 * e2e/modules.spec.ts: the P-B2b acceptance flow (docs/development-tasks.md §5d S7-D; design
 * §9 P-B e2e "模块页把 ops-assets v2 装进第二个工作区") — the platform 模块 page lists the
 * checked-in `ops-assets` module, an administrator creates a second workspace (owned by
 * themselves — this file needs no separate owner login, unlike `workspaces.spec.ts`'s P-A2
 * delegation flow, which this one does not re-test), and installs `ops-assets` into it from the
 * workspace's own 能力包 page (S11 P1-C: it replaced the 模块 tab — a module is a pack with one
 * ontology part; its own nav item since console redesign batch 4b): not installed → v2 (the
 * pack's latest version, reviewed in the install confirm first — `install_pack` always targets the
 * latest directly, never v1 first); the platform 模块 page's own "installed in n workspaces" count
 * reflects it afterward. S11 P1-B: the part's 查看安装记录 link then opens the install record in
 * 能力包's 安装记录 tab, whose 撤销 rolls the install back (preview inside the confirm first) and
 * the pack reads 未安装 again. S11 P1-E: the install verifies itself as it finishes, so the record
 * reads 已核验 by then.
 *
 * Both scenarios run as **one** `test()` (not split further): Playwright gives every `test()` a
 * fresh browser context (no persisted cookies, no persisted `session.memberships` client state)
 * — `workspaces.spec.ts`'s own serial group re-authenticates at the top of *each* of its tests for
 * exactly this reason. This file's own steps 2–4 depend on the "just switched into workspace B"
 * client session state, which is materially more awkward to re-derive per test than to keep in one
 * continuous session — see that file's doc comment for the alternative this one deliberately does
 * not take.
 *
 * Requires `WEB_E2E_BASE_URL`, `WEB_E2E_ADMIN_LOGIN`/`WEB_E2E_ADMIN_INITIAL_PASSWORD` — the same
 * pre-created platform administrator `workspaces.spec.ts`/`integrations.spec.ts` use.
 */

const ADMIN_LOGIN = process.env.WEB_E2E_ADMIN_LOGIN;
const ADMIN_INITIAL_PASSWORD = process.env.WEB_E2E_ADMIN_INITIAL_PASSWORD;

const BAD_CREDENTIALS_MESSAGE = '登录名或密码不正确';

/** Same shape as `integrations.spec.ts`'s own copy (see that file's doc comment for why this is
 *  a per-file copy, not a shared helper): tolerates both password states the admin account can be
 *  in across a serial run of every e2e spec file. */
async function signInAsAdmin(page: Page): Promise<void> {
  const login = ADMIN_LOGIN as string;
  const initialPassword = ADMIN_INITIAL_PASSWORD as string;
  const changedPassword = `${initialPassword}-changed`;

  const changePasswordHeading = page.getByTestId('change-password-title');
  const shell = userMenuButton(page);
  const badCredentials = page.getByText(BAD_CREDENTIALS_MESSAGE);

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
    await page.locator('#cp-current-password').fill(initialPassword);
    await page.locator('#cp-new-password').fill(changedPassword);
    await page.locator('#cp-confirm-password').fill(changedPassword);
    await page.getByTestId('change-password-submit').click();
  }

  await expect(shell).toBeVisible({ timeout: 15_000 });
}

test.describe('P-B2b acceptance: platform modules page, install ops-assets into a second workspace', () => {
  test.skip(
    !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
    'set WEB_E2E_BASE_URL, WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD to run this suite (see README.md)',
  );

  test('platform modules page lists ops-assets with its two versions', async ({ page }) => {
    await signInAsAdmin(page);

    await clickNav(page, '模块');
    await expect(page.getByTestId('platform-modules-page')).toBeVisible({ timeout: 15_000 });
    const row = page.getByTestId('module-row-ops-assets');
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText('v2');

    await row.getByTestId('module-expand-ops-assets').click();
    const versions = page.getByTestId('module-versions-ops-assets');
    await expect(versions).toBeVisible();
    await expect(versions).toContainText('v1');
    await expect(versions).toContainText('v2');

    // S11 AA5d-3: below the modules, the packs this deployment adds. The CI stack starts with
    // none; journeys/14-pack-lifecycle.spec.ts (which runs first) puts the pack it exports there.
    // Either way, none is left out, and an extra pack is never listed as a module.
    const extra = page.getByTestId('extra-packs');
    await expect(extra).toBeVisible();
    await expect(
      extra
        .getByTestId('extra-packs-none')
        .or(extra.getByTestId('extra-packs-not-configured'))
        .or(extra.getByTestId('extra-packs-list')),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('module-row-ci-admin-journey')).toHaveCount(0);
    await expect(extra.getByTestId('extra-packs-skipped')).toHaveCount(0);
    await expect(extra.getByTestId('extra-packs-unreadable')).toHaveCount(0);
  });

  test('create a second workspace, switch into it, and install ops-assets (lands on v2, its latest)', async ({
    page,
  }) => {
    test.slow();
    await signInAsAdmin(page);
    const workspaceName = `modules-e2e-${Date.now().toString(36)}`;

    // --- baseline: ops-assets' current "installed in n workspaces" count -------------------
    await clickNav(page, '模块');
    await expect(page.getByTestId('platform-modules-page')).toBeVisible({ timeout: 15_000 });
    const modulesRow = page.getByTestId('module-row-ops-assets');
    await expect(modulesRow).toBeVisible({ timeout: 15_000 });
    const baselineText = await modulesRow.locator('td').nth(2).textContent();
    const baselineInstalledCount = Number(baselineText?.trim() ?? '0');
    expect(Number.isNaN(baselineInstalledCount)).toBe(false);

    // --- create workspace B, owned by admin itself ------------------------------------------
    await clickNav(page, '工作区');
    await expect(page.getByTestId('platform-workspaces-page')).toBeVisible({ timeout: 15_000 });

    await page.getByTestId('new-workspace').click();
    const createDrawer = page.getByTestId('create-workspace-drawer');
    await expect(createDrawer.getByTestId('create-workspace-form')).toBeVisible();
    await createDrawer.locator('#cw-name').fill(workspaceName);

    // UserPicker is one searchable list (legacy 153 ①): typing the login re-asks `list_users`,
    // and the option reads `<login> — <displayName>`.
    const ownerBox = createDrawer.getByTestId('create-workspace-owner');
    // The default owner's name lands in this box when the directory's first read answers: let it
    // arrive, so the form is settled before the new owner is typed.
    await expect(ownerBox).not.toHaveValue(/^(正在读取…)?$/, { timeout: 15_000 });
    await ownerBox.fill(ADMIN_LOGIN as string);
    const ownerOption = createDrawer
      .getByRole('option')
      .filter({ hasText: `${ADMIN_LOGIN as string} — ` });
    await expect(ownerOption).toHaveCount(1);
    await ownerOption.click();
    await expect(ownerBox).toHaveValue(new RegExp(`^${ADMIN_LOGIN as string} — `));

    await createDrawer.getByRole('button', { name: /创建/ }).click();
    await expect(createDrawer).toBeHidden({ timeout: 20_000 });

    const drawer = page.getByTestId('workspace-drawer');
    await expect(drawer.getByTestId('workspace-detail')).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // `session.memberships` was fetched at sign-in, before this workspace existed — reload so
    // `GET /api/auth/me` refreshes it and `onOpenWorkspaceConfig` (gated on membership,
    // `PlatformWorkspacesPage`'s own `memberOf`) is offered for the workspace just created.
    await page.goto('/');
    await expect(userMenuButton(page)).toBeVisible({ timeout: 15_000 });
    await clickNav(page, '工作区');
    await expect(page.getByTestId('platform-workspaces-page')).toBeVisible({ timeout: 15_000 });

    const wsRow = page
      .getByTestId('platform-workspaces-table')
      .locator('tbody tr')
      .filter({ hasText: workspaceName });
    await wsRow.click();
    const detailDrawer = page.getByTestId('workspace-drawer');
    await expect(detailDrawer.getByTestId('workspace-detail')).toBeVisible({ timeout: 15_000 });
    await detailDrawer.getByTestId('open-workspace-config').click();
    await expect(navLink(page, '能力目录')).toBeVisible({ timeout: 15_000 });

    // --- workspace 能力包 page: not installed → v2 (the latest), reviewed first -----------------
    // `install_pack` always targets a pack's own **latest** version directly (one publish, never
    // stepping through v1 first) — see `application/packs/install.ts`. ops-assets v2 declares no
    // action type, so its review has no authority-boundary change to tick.
    //
    // Sidebar click (client-side hash navigation, `lib/router.ts`'s `navigate`)
    // — never `page.goto` here: a full reload re-mounts the session from `GET /api/auth/me`,
    // which re-derives `selectedWorkspaceId` and would drop back out of workspace B (admin now
    // has 2+ memberships, so the "auto-select the only one" rule this file's own comment on
    // `signInAsAdmin` relies on no longer applies once B exists).
    // Batch 4b: 能力包 is its own nav item. Batch 14b: it opens on 已安装; a pack not installed is
    // listed under 可安装.
    await clickNav(page, '能力包');
    await page.getByRole('tab', { name: /^可安装/ }).click();
    const catalogRow = page
      .getByRole('list', { name: '可安装的能力包', exact: true })
      .getByRole('button', { name: /^ops-assets/ });
    await expect(catalogRow).toBeVisible({ timeout: 15_000 });

    await openRow(catalogRow);
    const packDetail = page.getByTestId('catalog-pack-detail');
    await expect(packDetail).toBeVisible({ timeout: 15_000 });
    await packDetail.getByTestId('catalog-pack-install-trigger').click();
    const installConfirm = page.getByTestId('catalog-pack-install-confirm');
    const review = installConfirm.getByTestId('catalog-pack-preview');
    await expect(review).toBeVisible({ timeout: 15_000 });
    await expect(review.getByTestId('catalog-pack-item-1')).toContainText('未安装 → 新的一版');
    await installConfirm.getByRole('button', { name: '安装', exact: true }).click();
    await expect(packDetail.getByTestId('catalog-pack-installed')).toContainText('已装上 v2', {
      timeout: 15_000,
    });
    // S11 P1-E: the install verifies itself right away; ops-assets names no system it needs.
    await expect(packDetail.getByTestId('catalog-pack-installed-verification')).toHaveText(
      '装完已核验：通过。',
    );
    await expect(packDetail.getByTestId('catalog-pack-status')).toHaveText('已是最新', {
      timeout: 15_000,
    });
    // It is listed under 已安装 now, and its page stayed open.
    await expect(page.getByTestId('packs-tab-installed')).toHaveAttribute('aria-selected', 'true');

    // --- back on the platform 模块 page: installed-in count went up by one -----------------
    await clickNav(page, '模块');
    const finalRow = page.getByTestId('module-row-ops-assets');
    await expect(finalRow).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(
        async () => {
          const text = await finalRow.locator('td').nth(2).textContent();
          return Number(text?.trim() ?? '0');
        },
        { timeout: 15_000 },
      )
      .toBe(baselineInstalledCount + 1);

    // --- S11 P1-B: the install left an install record; roll it back from 安装记录 ----------
    // Same client-side navigation as above: the govern sidebar stays while workspace B is in scope.
    await clickNav(page, '能力包');
    await openRow(
      page
        .getByRole('list', { name: '已安装的能力包', exact: true })
        .getByRole('button', { name: /^ops-assets/ }),
    );
    const provenanceLink = page.getByTestId('catalog-pack-provenance-link-ops-assets');
    await expect(provenanceLink).toBeVisible({ timeout: 15_000 });
    await provenanceLink.click();
    const recordDetail = page.getByTestId('catalog-change-detail');
    await expect(recordDetail).toContainText('能力包 ops-assets v2', { timeout: 15_000 });
    await expect(recordDetail.getByTestId('catalog-change-status')).toHaveText('已核验');
    await expect(recordDetail.getByTestId('catalog-change-verification-result')).toContainText(
      '安装后自动核验',
    );

    await recordDetail.getByTestId('catalog-change-rollback-trigger').click();
    const rollbackConfirm = page.getByTestId('catalog-change-rollback-confirm');
    await expect(rollbackConfirm.getByTestId('catalog-change-preview')).toBeVisible({
      timeout: 15_000,
    });
    await rollbackConfirm.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(recordDetail.getByTestId('catalog-change-status')).toHaveText('已撤销', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('catalog-change-rolled-back')).toBeVisible();

    await page.getByRole('tab', { name: /^可安装/ }).click();
    await expect(catalogRow).toBeVisible({ timeout: 15_000 });
  });
});
