import { loginWithPassword, reachLoginForm } from './auth-helpers.js';
import {
  createFreshWorkspace,
  selectOwnedWorkspace,
  signInAsFreshOwner,
} from './journeys/helpers.js';
import { ADMIN_INITIAL_PASSWORD, ADMIN_LOGIN } from './lib/auth.js';
import { clickNav } from './lib/nav.js';
import { type Page, expect, test } from './lib/test.js';

/**
 * e2e/settings-account.spec.ts — console redesign batch 0 (docs/console/refactor-plan-2026-11-28.md
 * §5.3): the safety net under 我的账户 and 我的智能体 before batch 2 moves them into 设置. Until
 * now these pages had only the screenshot / axe / copy gates and one "the model list loads" check
 * (docs/console/inventory.md §2.1 「用户设置」): nothing saved a display name, changed a password,
 * issued or revoked one's own Handle, or saved the agent profile through the console.
 *
 * The display-name, password and Handle cards render only for a password (cookie) session
 * (`AccountPage` with a `user`), so the suite signs in as a fresh workspace owner of its own
 * (`journeys/helpers.ts`'s `createFreshWorkspace`) rather than the shared API-key owner — and so
 * the password it changes is no one else's. The tests share that owner and run in order.
 *
 * Requires: `WEB_E2E_BASE_URL`, `WEB_E2E_ADMIN_LOGIN`, `WEB_E2E_ADMIN_INITIAL_PASSWORD` (the
 * platform administrator creates the owner; README "End-to-end (Playwright)").
 */

const RUN = Date.now().toString(36);
const DISPLAY_NAME = `批次零 ${RUN}`;
const HANDLE_NOTE = `e2e-batch0-${RUN}`;
const PROMPT_ADDENDUM = `回答先给结论（e2e ${RUN}）`;

let owner = { login: '', password: '' };

async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: '登出', exact: true }).click();
  await expect(page.getByRole('button', { name: '登录', exact: true }).first()).toBeVisible();
}

async function signInAsOwner(page: Page): Promise<void> {
  await page.goto('/');
  await reachLoginForm(page);
  await loginWithPassword(page, owner.login, owner.password);
  await selectOwnedWorkspace(page);
}

test.describe
  .serial('batch 0: 我的账户 and 我的智能体 write through the console', () => {
    test.skip(
      !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
      'set WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD (see README.md)',
    );

    test('a new owner changes their display name and password on 我的账户, then signs in with the new password', async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const fresh = await createFreshWorkspace(page);
      await signOut(page);
      const password = await signInAsFreshOwner(
        page,
        fresh.ownerLogin,
        fresh.ownerTemporaryPassword,
      );
      await selectOwnedWorkspace(page);

      await clickNav(page, '我的账户');
      await expect(page.getByRole('heading', { level: 1, name: '我的账户' })).toBeVisible({
        timeout: 15_000,
      });

      // --- display name: saved (`PATCH /api/auth/me`), and still there after a reload ---
      const nameForm = page.locator('form').filter({ has: page.getByLabel('显示名') });
      await nameForm.getByLabel('显示名').fill(DISPLAY_NAME);
      await nameForm.getByRole('button', { name: '保存', exact: true }).click();
      await expect(nameForm.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15_000 });
      await page.reload();
      await expect(page.getByLabel('显示名')).toHaveValue(DISPLAY_NAME, { timeout: 15_000 });

      // --- password: changed (`POST /api/auth/password`) ---
      const newPassword = `${password}-2`;
      const passwordForm = page.locator('form').filter({ has: page.getByLabel('当前密码') });
      await passwordForm.getByLabel('当前密码').fill(password);
      // Anchored: 「确认新密码」 contains 「新密码」 too.
      await passwordForm.getByLabel(/^新密码/).fill(newPassword);
      await passwordForm.getByLabel('确认新密码').fill(newPassword);
      await passwordForm.getByRole('button', { name: '更改密码' }).click();
      await expect(passwordForm.getByText('密码已更改', { exact: true })).toBeVisible({
        timeout: 15_000,
      });

      // --- the new password is the one that signs in ---
      owner = { login: fresh.ownerLogin, password: newPassword };
      await signOut(page);
      await signInAsOwner(page);
    });

    test('the owner issues a Handle for their own client on 我的账户, sees it listed, and revokes it', async ({
      page,
    }) => {
      test.skip(owner.login === '', 'the previous test did not set the owner up');
      await signInAsOwner(page);
      await clickNav(page, '我的账户');

      // --- issue (`issue_handle`): shown once, in its own dialog ---
      const issue = page.getByTestId('issue-own-handle-section');
      await expect(issue).toBeVisible({ timeout: 15_000 });
      await issue.getByLabel('备注（可选）').fill(HANDLE_NOTE);
      await issue.getByRole('button', { name: '签发', exact: true }).click();
      const issued = page.getByRole('dialog', { name: '你的 Handle' });
      await expect(issued).toBeVisible({ timeout: 15_000 });
      await expect(issued.getByTestId('issue-own-handle-token')).not.toHaveText('');
      await issued.getByRole('button', { name: '我已保存' }).click();
      await expect(issued).toBeHidden();

      // --- 会话凭证 lists it at once (legacy 168), by the note it was issued with ---
      const session = page
        .getByTestId('handles-self')
        .getByRole('listitem')
        .filter({ hasText: HANDLE_NOTE });
      await expect(session).toHaveCount(1, { timeout: 15_000 });

      // --- revoke (`revoke_handle`) through its confirm: it leaves the list ---
      await session.getByRole('button', { name: '撤销', exact: true }).click();
      const confirm = page.getByRole('dialog', { name: /^撤销/ });
      await expect(confirm).toBeVisible();
      await confirm.getByRole('button', { name: '撤销', exact: true }).click();
      await expect(session).toHaveCount(0, { timeout: 15_000 });
    });

    test('the owner saves their agent profile on 我的智能体, and it is still there after a reload', async ({
      page,
    }) => {
      test.skip(owner.login === '', 'the first test did not set the owner up');
      await signInAsOwner(page);
      await clickNav(page, '我的智能体');
      await expect(page.getByTestId('agent-profile-effective')).toBeVisible({ timeout: 15_000 });

      // --- `set_agent_profile` with a changed prompt addendum ---
      const form = page.getByTestId('agent-profile-form');
      await form.getByLabel('提示词附加').fill(PROMPT_ADDENDUM);
      await form.getByRole('button', { name: '保存', exact: true }).click();
      await expect(page.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15_000 });

      await page.reload();
      await expect(page.getByTestId('agent-profile-form').getByLabel('提示词附加')).toHaveValue(
        PROMPT_ADDENDUM,
        { timeout: 15_000 },
      );
    });
  });
