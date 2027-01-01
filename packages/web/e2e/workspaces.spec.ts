import { loginWithPassword, reachLoginForm } from './auth-helpers.js';
import { clickNav, navLink, signOut as signOutFromMenu, userMenuButton } from './lib/nav.js';
import { type Page, expect, test } from './lib/test.js';
import { switchWorkspace, workspaceSwitcher } from './lib/workspace-switcher.js';

/**
 * e2e/workspaces.spec.ts: the P-A2 acceptance flow (docs/development-tasks.md "### P-A2" 完成标准,
 * design §9) — the administrator creates a second workspace W2 for a department, gives it an entry
 * model and an allow-list of exactly one model, delegates it to a freshly created user as its
 * owner; that owner logs in and sees, under 管理, only W2's own 工作区配置 pages (no 用户 /
 * 平台设置 / 概览 / 平台审计 / 工作区), and 我的智能体's model picker offers only the allowed model.
 * Finally the administrator disables and re-enables W2. Opt-in only, same convention as every
 * other spec in this directory.
 *
 * Requires: `WEB_E2E_BASE_URL`, `WEB_E2E_ADMIN_LOGIN`/`WEB_E2E_ADMIN_INITIAL_PASSWORD` (the
 * pre-created platform administrator and its random temporary password — see login.spec.ts's own
 * doc comment and docs/runbooks/web-console.md's "CI（Playwright）" section) and a model catalog
 * with both `fake/fake-echo` and `fake/fake-echo-alt` in it
 * (`config/llm-providers.fake.example.yaml`, which the e2e workflow copies into
 * `${NEXTTIME_DATA}/config/llm-providers.yaml`) — one model cannot show an allow-list *narrowing*
 * anything. No new environment variable: every user, workspace and password this file needs it
 * creates itself. The last test (S6-A A1) opens the residue preset and, when the stack holds a
 * `purgeable` workspace, walks the purge flow (preview → retype name → executed); on a clean
 * stack it asserts the empty residue view instead — it never creates a purgeable row itself
 * (that would mean waiting out the 7-day retention or an ephemeral TTL).
 *
 * **Runs before login.spec.ts, and that ordering is load-bearing**: login.spec.ts's last test
 * deliberately locks the `admin` account for `LOGIN_LOCK_MINUTES` (5) minutes, and this file signs
 * in as `admin` twice. Playwright discovers spec files alphabetically (`workspaces` > `login`), so
 * the order is pinned in playwright.config.ts instead — a `chromium` project that ignores
 * login.spec.ts plus a `chromium-login` project that `dependencies`-waits for it.
 *
 * Idempotent for a CI retry in the strong sense: every name is suffixed with a per-run value
 * generated in the *first* test, and the group runs in `serial` mode, so Playwright retries all
 * four tests together and the retry creates its own user and its own workspace rather than
 * colliding with the leftovers of the attempt that failed. The administrator's own password is
 * handled the way login.spec.ts handles it (initial, or `-changed` from an earlier attempt).
 */

const ADMIN_LOGIN = process.env.WEB_E2E_ADMIN_LOGIN;
const ADMIN_INITIAL_PASSWORD = process.env.WEB_E2E_ADMIN_INITIAL_PASSWORD;

const BAD_CREDENTIALS_MESSAGE = '登录名或密码不正确';
/** The two models `config/llm-providers.fake.example.yaml` puts in the CI stack's catalog. */
const ALLOWED_MODEL = 'fake/fake-echo';
const EXCLUDED_MODEL = 'fake/fake-echo-alt';

/** Assigned by the first test of the serial group below and read by the three after it — a retry
 *  re-runs the whole group, so these are always written before they are read. */
let ownerLogin = '';
let ownerTemporaryPassword = '';
let workspaceName = '';

/**
 * Signs `admin` in through the password form, tolerating both states the account can be in: still
 * on its initial temporary password (a fresh stack) or already on the deterministic
 * `${initial}-changed` one (this file's own earlier test, or a retried run). Deliberately a local
 * helper rather than one in `auth-helpers.ts`: that file holds only the steps that are
 * byte-identical everywhere (see its doc comment), and this one — like every spec's own `login()`
 * wrapper — differs in what it asserts around them.
 */
async function signInAsAdmin(page: Page): Promise<void> {
  const login = ADMIN_LOGIN as string;
  const initialPassword = ADMIN_INITIAL_PASSWORD as string;
  const changedPassword = `${initialPassword}-changed`;

  const changePasswordHeading = page.getByTestId('change-password-title');
  // The platform 工作区 nav item: rendered by `Sidebar` for `platformRole === 'admin'` whatever
  // route the admin lands on (including the platform-only session an admin with zero workspace
  // memberships gets), so it is the one "we are past the login screen" signal that always holds.
  const shell = userMenuButton(page);
  const badCredentials = page.getByText(BAD_CREDENTIALS_MESSAGE);

  await page.goto('/');
  await reachLoginForm(page);
  await loginWithPassword(page, login, initialPassword);
  await expect(changePasswordHeading.or(shell).or(badCredentials).first()).toBeVisible({
    timeout: 15_000,
  });

  if (await badCredentials.isVisible().catch(() => false)) {
    // A previous (retried) run already changed the password away from the initial one — try the
    // deterministic changed password instead, exactly as login.spec.ts does.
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

async function signOut(page: Page): Promise<void> {
  await signOutFromMenu(page);
  await expect(page.getByTestId('login-submit')).toBeVisible();
}

/** The 工作区 list's `<tr>` for the workspace named `name`. */
function workspaceRow(page: Page, name: string) {
  return page
    .getByTestId('platform-workspaces-table')
    .locator('tbody tr')
    .filter({ hasText: name });
}

test.describe('P-A2 acceptance: a second workspace, delegated to its own owner', () => {
  // Serial, not merely ordered: every test after the first reads the login/password/name the first
  // one generated, so a mid-group failure has to retry the *group* (with a fresh suffix) rather
  // than one test against state that no longer exists.
  test.describe.configure({ mode: 'serial' });

  test.skip(
    !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
    'set WEB_E2E_BASE_URL, WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD to run this suite (see README.md)',
  );

  test('admin: create the user who will own the second workspace', async ({ page }) => {
    test.slow();
    // Base36 keeps the suffix short and inside the kernel's own login pattern (lowercase
    // alphanumerics). Generated here, not at module scope: a serial-group retry re-runs this test
    // first, so the retry gets a fresh user even if Playwright reused the worker process.
    const suffix = Date.now().toString(36);
    ownerLogin = `w2owner${suffix}`;
    workspaceName = `dept-${suffix}`;

    await signInAsAdmin(page);

    await clickNav(page, '用户');
    await expect(page.getByRole('heading', { name: '用户', exact: true })).toBeVisible({
      timeout: 15_000,
    });

    await page.getByRole('button', { name: /新建用户/ }).click();
    const drawer = page.getByTestId('create-user-drawer');
    await expect(drawer.getByTestId('create-user-form')).toBeVisible();
    await drawer.locator('#cu-login').fill(ownerLogin);
    await drawer.locator('#cu-display-name').fill(`W2 owner ${suffix}`);
    // 工作区 is left at 默认工作区 (`create_user` with no `workspaceId`): the user joins the
    // platform default workspace as a `member`, which is what puts the workspace switcher on
    // screen for them in the third test once they also own the new workspace.
    await drawer.getByRole('button', { name: /创建/ }).click();

    // Shown exactly once (TemporaryPasswordDialog.tsx) — capture it before the dialog is closed.
    const password = page.getByTestId('temporary-password-value');
    await expect(password).toBeVisible({ timeout: 15_000 });
    ownerTemporaryPassword = (await password.textContent())?.trim() ?? '';
    expect(ownerTemporaryPassword.length).toBeGreaterThan(0);

    await page.getByRole('button', { name: /我已保存/ }).click();
    await expect(page.getByTestId('temporary-password-dialog')).toBeHidden();
  });

  test('admin: the default workspace cannot be disabled; create W2 and delegate it', async ({
    page,
  }) => {
    test.slow();
    await signInAsAdmin(page);

    await clickNav(page, '工作区');
    await expect(page.getByTestId('platform-workspaces-page')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('platform-workspaces-table')).toBeVisible({ timeout: 15_000 });

    // The platform default workspace: badged in the list, and its 停用 button is disabled with the
    // reason spelled out, rather than offered as something that could only fail with
    // `default_workspace`.
    const defaultRow = page
      .getByTestId('platform-workspaces-table')
      .locator('tbody tr')
      .filter({ has: page.getByTestId('workspace-default-badge') });
    await expect(defaultRow).toHaveCount(1);
    await defaultRow.click();
    const defaultDrawer = page.getByTestId('workspace-drawer');
    await expect(defaultDrawer.getByTestId('workspace-detail')).toBeVisible({ timeout: 15_000 });
    await expect(defaultDrawer.getByTestId('workspace-status-toggle')).toBeDisabled();
    await expect(defaultDrawer.getByTestId('workspace-default-undisablable')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(defaultDrawer).toBeHidden();

    // --- 新建工作区 -------------------------------------------------------------------------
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
    await ownerBox.fill(ownerLogin);
    const ownerOption = createDrawer.getByRole('option').filter({ hasText: `${ownerLogin} — ` });
    await expect(ownerOption).toHaveCount(1);
    await ownerOption.click();
    await expect(ownerBox).toHaveValue(new RegExp(`^${ownerLogin} — `));

    // Allow-list first, entry model second: CreateWorkspaceForm narrows the entry-model options to
    // the ticked models, so this order also proves that narrowing.
    const allowed = createDrawer.getByTestId('workspace-allowed-models');
    await expect(allowed.getByRole('checkbox')).toHaveCount(2);
    await allowed.getByLabel(ALLOWED_MODEL, { exact: true }).check();
    const entryModel = createDrawer.getByTestId('workspace-entry-model');
    await expect(entryModel.locator('option')).toHaveCount(2); // 平台默认 + the one ticked model
    await entryModel.selectOption(ALLOWED_MODEL);

    await createDrawer.getByRole('button', { name: /创建/ }).click();
    await expect(createDrawer).toBeHidden({ timeout: 20_000 });

    // PlatformWorkspacesPage opens the new workspace's own drawer as soon as `create_workspace`
    // answers.
    const drawer = page.getByTestId('workspace-drawer');
    await expect(drawer.getByTestId('workspace-detail')).toBeVisible({ timeout: 15_000 });
    await expect(drawer.getByTestId('workspace-entry-model')).toHaveValue(ALLOWED_MODEL);
    await expect(
      drawer.getByTestId('workspace-allowed-models').getByRole('checkbox', { checked: true }),
    ).toHaveCount(1);

    // S5.1 rollout switch: new workspaces default to reject; warn and back, same drawer.
    const ontologyEnforcement = drawer.getByTestId('workspace-ontology-enforcement');
    await expect(ontologyEnforcement).toHaveValue('reject');
    await ontologyEnforcement.selectOption('warn');
    await expect(ontologyEnforcement).toHaveValue('warn');
    await ontologyEnforcement.selectOption('reject');
    await expect(ontologyEnforcement).toHaveValue('reject');

    await expect(
      drawer.getByTestId('workspace-owners').getByTestId('workspace-owner-chip'),
    ).toHaveText(ownerLogin);
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    const row = workspaceRow(page, workspaceName);
    await expect(row).toHaveCount(1);
    await expect(row.getByTestId('workspace-owner-login')).toHaveText(ownerLogin);
    // S6-A0 / C17: the status cell is the shared StatusChip — bilingual text, raw value on
    // `data-status`.
    await expect(row.getByTestId('workspace-status')).toHaveAttribute('data-status', 'active');

    await signOut(page);
  });

  test('owner: temporary password -> forced change -> only W2 under 管理, narrowed model picker', async ({
    page,
  }) => {
    test.slow();
    const newPassword = `${ownerTemporaryPassword}-changed`;

    const wsStatus = page.getByTestId('ws-status');
    const changePasswordHeading = page.getByTestId('change-password-title');
    const badCredentials = page.getByText(BAD_CREDENTIALS_MESSAGE);

    await page.goto('/');
    await reachLoginForm(page);
    await loginWithPassword(page, ownerLogin, ownerTemporaryPassword);
    await expect(changePasswordHeading.or(wsStatus).or(badCredentials)).toBeVisible({
      timeout: 15_000,
    });

    if (await badCredentials.isVisible().catch(() => false)) {
      // A previous (retried) run already changed the password away from the temporary one — try
      // the deterministic new one instead, exactly as login.spec.ts does.
      await page.locator('#login-password').fill(newPassword);
      await page.getByTestId('login-submit').click();
      await expect(changePasswordHeading.or(wsStatus)).toBeVisible({ timeout: 15_000 });
    }

    if (await changePasswordHeading.isVisible().catch(() => false)) {
      await page.locator('#cp-current-password').fill(ownerTemporaryPassword);
      await page.locator('#cp-new-password').fill(newPassword);
      await page.locator('#cp-confirm-password').fill(newPassword);
      await page.getByTestId('change-password-submit').click();
    }
    await expect(wsStatus).toHaveAttribute('data-status', 'connected', { timeout: 15_000 });

    // This user is a `member` of the platform default workspace *and* the owner of W2, so the
    // Sidebar renders its switcher and the session may have opened on either one. 管理 is hidden
    // outright for a proven member, so W2 has to be the workspace in scope before anything below
    // means what it says.
    if (
      await workspaceSwitcher(page)
        .isVisible()
        .catch(() => false)
    ) {
      // The switcher itself is the only reliable completion signal (`expectWorkspace`).
      // `ws-status` is not: App.tsx hands the live socket over to the new session rather than
      // closing it, so it can stay "Connected" throughout. Nor is `nav-members`: the role is
      // `unknown` until `get_workspace` answers, and 管理 is shown for an unknown role — so it can
      // be on screen for the *default* workspace for a moment.
      await switchWorkspace(page, workspaceName);
    }

    // 管理 → 工作区配置 for W2 …
    await expect(navLink(page, '成员')).toBeVisible({ timeout: 15_000 });
    // … and nothing from the platform plane: no 工作区 list, no 用户/平台设置, no 维护 group.
    for (const platformNav of ['工作区', '用户', '平台设置', '概览', '平台审计'] as const) {
      await expect(navLink(page, platformNav)).toHaveCount(0);
    }

    await clickNav(page, '我的智能体');
    await expect(page.getByTestId('agent-profile-effective')).toBeVisible({ timeout: 15_000 });
    const modelSelect = page.locator('#ap-model');
    await expect(modelSelect).toBeVisible();
    // The total is asserted first on purpose: `#ap-model` renders as soon as `list_models` answers,
    // which can be before `get_agent_policy` supplies the allow-list it is narrowed by — a bare
    // "alt has count 0" would pass against that intermediate state as happily as against the
    // narrowed one. 继承工作区默认 + `fake/fake-echo`, and nothing else.
    await expect(modelSelect.locator('option')).toHaveCount(2);
    await expect(modelSelect.locator(`option[value="${ALLOWED_MODEL}"]`)).toHaveCount(1);
    await expect(modelSelect.locator(`option[value="${EXCLUDED_MODEL}"]`)).toHaveCount(0);

    await signOut(page);
  });

  test('admin: disable W2, then re-enable it', async ({ page }) => {
    test.slow();
    await signInAsAdmin(page);

    await clickNav(page, '工作区');
    await expect(page.getByTestId('platform-workspaces-page')).toBeVisible({ timeout: 15_000 });
    const row = workspaceRow(page, workspaceName);
    await expect(row).toHaveCount(1);
    await row.click();

    const drawer = page.getByTestId('workspace-drawer');
    await expect(drawer.getByTestId('workspace-detail')).toBeVisible({ timeout: 15_000 });
    await drawer.getByTestId('workspace-status-toggle').click();
    await expect(drawer.getByTestId('workspace-disable-confirm')).toBeVisible();
    await drawer.getByRole('button', { name: /确认停用/ }).click();
    // The row is updated in place (never re-read here — the page's default filter would drop a
    // disabled row on a re-read), so it stays on screen with its new status and retention clock.
    await expect(row.getByTestId('workspace-status')).toHaveAttribute('data-status', 'disabled', {
      timeout: 15_000,
    });
    await expect(row.getByTestId('workspace-status')).toHaveText('今天停用');
    await expect(row.getByTestId('workspace-purge-when')).toHaveText('再过 7 天才能清除');
    await expect(drawer.getByTestId('workspace-purge-retention')).toBeVisible();

    // Just disabled: inside the 7-day retention, 「清除…」 in the row's menu does nothing and says
    // how long is left (S6-A A1).
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await row.getByRole('button', { name: /的操作$/ }).click();
    const purgeItem = page.getByRole('menuitem', { name: /^清除…/ });
    await expect(purgeItem).toHaveAttribute('aria-disabled', 'true');
    await expect(purgeItem).toContainText('停用满 7 天才能清除，还差 7 天');
    await page.getByRole('menuitem', { name: '配置' }).click();
    await expect(drawer.getByTestId('workspace-detail')).toBeVisible({ timeout: 15_000 });

    // Back to `active` before this test ends — the same toggle, now labelled 启用 Enable. A CI
    // retry of this group creates its own workspace, but re-enabling keeps the one this attempt
    // made usable (and its owner able to sign in) for anyone reading the stack afterwards.
    await drawer.getByTestId('workspace-status-toggle').click();
    await expect(row.getByTestId('workspace-status')).toHaveAttribute('data-status', 'active', {
      timeout: 15_000,
    });

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await signOut(page);
  });

  // S11 AA3a (plan §3.1 "试验工作区", I-A6): 用途 试验 makes a trial workspace — the only kind an
  // admin agent acts in — for good. The administrator is its first owner (the form's default); it
  // reads 试验 in the list and behind the 用途 filter, and the platform settings list it as the
  // default workspace's option without letting it be picked. Screenshots at 1440 and 390 are
  // written to the run's output for UX acceptance; they are not a screenshot gate.
  test('admin: a trial workspace (用途 试验) is created for good and never offered as the default (S11 AA3a)', async ({
    page,
  }, testInfo) => {
    test.slow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await signInAsAdmin(page);
    const trialName = `${workspaceName}-trial`;

    await clickNav(page, '工作区');
    await expect(page.getByTestId('platform-workspaces-page')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('new-workspace').click();
    const createDrawer = page.getByTestId('create-workspace-drawer');
    await expect(createDrawer.getByTestId('create-workspace-form')).toBeVisible();
    await createDrawer.locator('#cw-name').fill(trialName);
    await expect(createDrawer.getByTestId('create-workspace-owner')).toHaveValue(
      new RegExp(`^${ADMIN_LOGIN} — `),
      { timeout: 15_000 },
    );
    const purpose = createDrawer.getByTestId('create-workspace-purpose');
    await expect(purpose).toHaveValue('standard');
    await purpose.selectOption('admin_trial');
    await expect(createDrawer.locator('#cw-purpose-hint')).toContainText('不能设为默认工作区');
    for (const width of [1440, 390] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({
        path: testInfo.outputPath(`create-trial-workspace-${width}.png`),
        fullPage: true,
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await createDrawer.getByRole('button', { name: /创建/ }).click();
    await expect(createDrawer).toBeHidden({ timeout: 20_000 });

    const drawer = page.getByTestId('workspace-drawer');
    await expect(drawer.getByTestId('workspace-detail-purpose')).toHaveAttribute(
      'data-status',
      'admin_trial',
      { timeout: 15_000 },
    );
    await expect(drawer.getByTestId('workspace-detail-purpose')).toHaveText('试验');
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // 用途 → 试验 narrows the list to trial workspaces: W2 (常规) drops out.
    await page.locator('#platform-workspaces-purpose').selectOption('admin_trial');
    const trialRow = workspaceRow(page, trialName);
    await expect(trialRow).toHaveCount(1, { timeout: 15_000 });
    await expect(trialRow.getByTestId('workspace-purpose')).toHaveAttribute(
      'data-status',
      'admin_trial',
    );
    await expect(workspaceRow(page, workspaceName).filter({ hasNotText: trialName })).toHaveCount(
      0,
    );
    for (const width of [1440, 390] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({
        path: testInfo.outputPath(`trial-workspaces-list-${width}.png`),
        fullPage: true,
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // 平台设置 → 默认工作区: listed, not pickable (`update_platform_settings` refuses it).
    await page.goto('/#/platform/settings');
    const picker = page.getByTestId('platform-settings-form').locator('#ps-default-workspace');
    const trialOption = picker.locator('option', { hasText: trialName });
    await expect(trialOption).toHaveCount(1, { timeout: 15_000 });
    await expect(trialOption).toHaveText(`${trialName}（试验工作区，不能设为默认）`);
    await expect(trialOption).toBeDisabled();

    await signOut(page);
  });

  test('admin: the default view hides residue; the residue preset and the purge flow (S6-A A1)', async ({
    page,
  }) => {
    test.slow();
    await signInAsAdmin(page);

    // The overview banner is the entry point when residue exists; it may legitimately be absent on
    // a clean stack, so the residue preset is reached by its hash directly.
    await page.goto('/#/platform/workspaces?residue=1');
    await expect(page.getByTestId('platform-workspaces-page')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('platform-workspaces-residue-only')).toBeChecked();

    // Purge is offered only on rows the kernel flags `purgeable` (disabled ≥ 7 days, or an
    // expired ephemeral workspace) and never on the default workspace — a CI stack that has just
    // created W2 has none, so the flow is exercised only when such a row exists.
    // Those rows say 「可以清除了」 under their status; one disabled too recently says how long.
    await expect(
      page
        .getByTestId('platform-workspaces-empty')
        .or(page.getByTestId('platform-workspaces-table')),
    ).toBeVisible({ timeout: 15_000 });
    const purgeable = page.getByTestId('workspace-purge-when').filter({ hasText: '可以清除了' });
    if ((await purgeable.count()) === 0) {
      await signOut(page);
      return;
    }
    const target = page
      .getByTestId('platform-workspaces-table')
      .locator('tbody tr')
      .filter({ has: page.getByText('可以清除了') })
      .first();
    const targetName = ((await target.getByTestId('workspace-name').textContent()) ?? '').trim();
    expect(targetName.length).toBeGreaterThan(0);

    await target.getByRole('button', { name: /的操作$|^Actions for / }).click();
    await page.getByRole('menuitem', { name: /^(清除|Purge)/ }).click();
    const preview = page.getByTestId('purge-workspace-drawer');
    await expect(preview).toBeVisible();
    // Step 1: the dry run — nothing deleted; counts and reason on screen.
    await expect(preview.getByTestId('purge-preview-reason')).toBeVisible({ timeout: 15_000 });
    await expect(preview.getByTestId('purge-preview-total')).toBeVisible();
    await preview.getByTestId('purge-workspace-continue').click();

    // Step 2: irreversible — the danger button stays disabled until the name is retyped and the
    // acknowledgement ticked (§5.9 principle 4).
    const confirm = page.getByTestId('purge-workspace-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm.getByTestId('confirm-button')).toBeDisabled();
    await confirm.getByTestId('confirm-typed-name').fill(targetName);
    await confirm.getByTestId('confirm-acknowledge').check();
    await expect(confirm.getByTestId('confirm-button')).toBeEnabled();
    // Legacy 347: the confirm's buttons are in view without scrolling it.
    await expect(confirm.getByTestId('confirm-button')).toBeInViewport({ ratio: 1 });
    await confirm.getByTestId('confirm-button').click();

    await expect(confirm).toBeHidden({ timeout: 15_000 });
    await expect(target).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: targetName })).toBeVisible();

    await signOut(page);
  });
});
