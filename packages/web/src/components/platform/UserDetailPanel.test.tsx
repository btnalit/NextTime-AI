// @vitest-environment jsdom
import type { UserWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { envAdminTitle } from '../../lib/platform-errors.js';
import {
  comboboxOptionTexts,
  findComboboxOption,
  pickComboboxOption,
} from '../kit/combobox.test-helpers.js';
import { UserDetailPanel } from './UserDetailPanel.js';

afterEach(cleanup);

/** `UserDetailPanel` renders under the default `LangProvider` context (zh-CN) in this file's
 *  `renderPanel` — `envAdminTitle`'s zh half is what the DOM carries. */
const ENV_ADMIN_TITLE = envAdminTitle((zh) => zh);

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function user(overrides: Partial<UserWire> = {}): UserWire {
  return {
    id: 'u-1',
    login: 'alice',
    displayName: 'Alice',
    platformRole: 'user',
    status: 'active',
    hasPassword: true,
    mustChangePassword: false,
    dailyCallLimit: null,
    monthlyTokenBudget: 5000,
    lastLoginAt: '2026-09-10T00:00:00.000Z',
    createdAt: '2026-09-01T00:00:00.000Z',
    memberships: [
      {
        workspaceId: 'ws-1',
        workspaceName: 'Acme',
        workspacePurpose: 'standard',
        workspaceStatus: 'active',
        principalId: 'p-1',
        role: 'member',
        disabled: false,
      },
    ],
    ...overrides,
  };
}

function renderPanel(
  http: CapabilityCaller,
  row: UserWire,
  overrides: Partial<Parameters<typeof UserDetailPanel>[0]> = {},
) {
  const onChanged = vi.fn();
  const onMerged = vi.fn();
  const onTemporaryPassword = vi.fn();
  const onOpenMemberships = vi.fn();
  const utils = render(
    <UserDetailPanel
      http={http}
      user={row}
      envAdmins={[]}
      onChanged={onChanged}
      onMerged={onMerged}
      onTemporaryPassword={onTemporaryPassword}
      onOpenMemberships={onOpenMemberships}
      {...overrides}
    />,
  );
  return { ...utils, onChanged, onMerged, onTemporaryPassword, onOpenMemberships };
}

/** C22 (docs/console-completion-plan.md §2b): the user drawer body on its own. */
describe('UserDetailPanel', () => {
  it('renders login, id, the derived status chip, budgets and the memberships entry', () => {
    const http = scriptedHttp({});
    const { onOpenMemberships } = renderPanel(http, user());
    const detail = screen.getByTestId('user-detail');
    expect(within(detail).getByText('alice')).toBeTruthy();
    expect(within(detail).getByTestId('user-detail-status').textContent).toBe('正常');
    expect((screen.getByLabelText(/每日调用上限/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/每月 token 预算/) as HTMLInputElement).value).toBe('5000');
    fireEvent.click(screen.getByRole('button', { name: /管理成员资格 \(1\)/ }));
    expect(onOpenMemberships).toHaveBeenCalledTimes(1);
    // A user with a password has no merge section.
    expect(screen.queryByLabelText(/合并到/)).toBeNull();
  });

  it.each([
    ['budget', '每日调用上限'],
    ['password', '重置密码'],
    ['merge', '合并到'],
  ] as const)('opened from the menu at %s, that part has focus', async (start, label) => {
    renderPanel(scriptedHttp({ list_users: () => ({ items: [] }) }), user({ hasPassword: false }), {
      start,
    });
    const field = screen.getByLabelText(new RegExp(label));
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  it('opened at 停用 for a workspace’s only owner: the reason has focus, nothing is asked', async () => {
    const owner = { userId: 'u-1', login: 'alice', displayName: 'Alice', principalId: 'p-1' };
    const http = scriptedHttp({
      list_workspaces: () => ({ items: [{ id: 'ws-1', name: 'Acme', owners: [owner] }] }),
    });
    renderPanel(http, user(), { start: 'disable' });
    await screen.findByTestId('user-sole-owner-no-disable');
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('user-status-section')),
    );
    expect(screen.queryByTestId('user-disable-confirm')).toBeNull();
  });

  it('profile: only the changed fields go to update_user', async () => {
    const row = user();
    const http = scriptedHttp({
      update_user: (params) => {
        expect(params).toEqual({ userId: 'u-1', platformRole: 'admin' });
        return { ...row, platformRole: 'admin' };
      },
    });
    const { onChanged } = renderPanel(http, row);
    const save = screen.getByRole('button', { name: '保存' });
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText(/平台角色/), {
      target: { value: 'admin' },
    });
    fireEvent.click(save);
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ ...row, platformRole: 'admin' }));
  });

  it('#1476 follow-up: a display name saved before the 128 cap saves back unchanged; a new one past it is held', async () => {
    const row = user({ displayName: 'n'.repeat(200) });
    const http = scriptedHttp({
      update_user: (params) => {
        expect(params).toEqual({ userId: 'u-1', platformRole: 'admin' });
        return { ...row, platformRole: 'admin' };
      },
    });
    const { onChanged } = renderPanel(http, row);
    const name = screen.getByLabelText(/显示名/);
    expect(screen.queryByText(/最多 128 个字符/)).toBeNull();
    fireEvent.change(name, { target: { value: 'm'.repeat(130) } });
    expect(screen.getByText('最多 128 个字符，现在多了 2 个。')).toBeTruthy();
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(name, { target: { value: row.displayName } });
    fireEvent.change(screen.getByLabelText(/平台角色/), { target: { value: 'admin' } });
    expect(screen.queryByText(/最多 128 个字符/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ ...row, platformRole: 'admin' }));
  });

  it('budget: validates non-negative integers, empty = inherit (null), then set_user_budget', async () => {
    const row = user();
    const http = scriptedHttp({
      set_user_budget: (params) => {
        expect(params).toEqual({ userId: 'u-1', dailyCallLimit: 20, monthlyTokenBudget: null });
        return { ...row, dailyCallLimit: 20, monthlyTokenBudget: null };
      },
    });
    const { onChanged } = renderPanel(http, row);
    const save = screen.getByRole('button', { name: '保存预算' });
    fireEvent.change(screen.getByLabelText(/每日调用上限/), { target: { value: '-1' } });
    expect(screen.getByText(/不是有效的预算：请填不小于 0 的整数/)).toBeTruthy();
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText(/每日调用上限/), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText(/每月 token 预算/), { target: { value: '' } });
    expect(save.hasAttribute('disabled')).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    // Success feedback, cleared by the next edit.
    expect(await screen.findByTestId('user-budget-saved')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/每日调用上限/), { target: { value: '21' } });
    expect(screen.queryByTestId('user-budget-saved')).toBeNull();
  });

  it('budget: accepts thousands separators and saves the plain number', async () => {
    const row = user();
    const http = scriptedHttp({
      set_user_budget: (params) => {
        expect(params).toEqual({ userId: 'u-1', dailyCallLimit: 20, monthlyTokenBudget: 1000000 });
        return { ...row, dailyCallLimit: 20, monthlyTokenBudget: 1000000 };
      },
    });
    renderPanel(http, row);
    fireEvent.change(screen.getByLabelText(/每日调用上限/), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText(/每月 token 预算/), {
      target: { value: '1,000,000' },
    });
    expect(screen.queryByText(/不是有效的预算/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存预算' }));
    await screen.findByTestId('user-budget-saved');
    expect((screen.getByLabelText(/每月 token 预算/) as HTMLInputElement).value).toBe('1000000');
  });

  it('profile: shows 已保存 after update_user lands', async () => {
    const row = user();
    const http = scriptedHttp({
      update_user: () => ({ ...row, displayName: 'Alice B' }),
    });
    renderPanel(http, row);
    fireEvent.change(screen.getByLabelText(/显示名/), { target: { value: 'Alice B' } });
    fireEvent.click(screen.getAllByRole('button', { name: '保存' })[0] as HTMLElement);
    expect(await screen.findByTestId('user-profile-saved')).toBeTruthy();
  });

  it('reset password: posts reset_user_password (custom password only when typed) and hands the secret up', async () => {
    const http = scriptedHttp({
      reset_user_password: (params) => {
        expect(params).toEqual({ userId: 'u-1', password: 'chosen-by-admin-1' });
        return { userId: 'u-1', temporaryPassword: 'chosen-by-admin-1' };
      },
    });
    const { onTemporaryPassword } = renderPanel(http, user());
    fireEvent.change(screen.getByLabelText(/重置密码/), {
      target: { value: 'chosen-by-admin-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }));
    await waitFor(() =>
      expect(onTemporaryPassword).toHaveBeenCalledWith('alice', 'chosen-by-admin-1'),
    );
    // Cleared after the reset so it is never re-submitted by accident.
    expect((screen.getByLabelText(/重置密码/) as HTMLInputElement).value).toBe('');
  });

  it('reset password on your own account: only with a password you typed, since it signs you out', async () => {
    const http = scriptedHttp({
      reset_user_password: () => ({ userId: 'u-1', temporaryPassword: 'chosen-by-me-1' }),
    });
    renderPanel(http, user(), { isSelf: true, envAdmins: ['alice'] });
    const reset = screen.getByRole('button', { name: '重置密码' }) as HTMLButtonElement;
    expect(reset.disabled).toBe(true);
    expect(screen.getByTestId('user-reset-missing').textContent).toContain('填写新密码');
    expect(screen.getByText(/重置后你会立即退出登录/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/重置密码/), { target: { value: 'chosen-by-me-1' } });
    fireEvent.click(reset);
    await waitFor(() =>
      expect(http.calls.filter((call) => call.name === 'reset_user_password')).toEqual([
        { name: 'reset_user_password', params: { userId: 'u-1', password: 'chosen-by-me-1' } },
      ]),
    );
  });

  it('reset password: an environment administrator’s is theirs alone (the kernel’s protected_admin)', () => {
    renderPanel(scriptedHttp({}), user(), { envAdmins: ['alice'] });
    const reset = screen.getByRole('button', { name: '重置密码' }) as HTMLButtonElement;
    expect(reset.disabled).toBe(true);
    expect(screen.getByTestId('user-reset-missing').textContent).toBe(ENV_ADMIN_TITLE);
  });

  it.each([
    ['your own account', { isSelf: true }],
    ['an environment administrator', { envAdmins: ['alice'] }],
  ])('opened at the disable part on %s: nothing is asked', async (_who, overrides) => {
    const http = scriptedHttp({ list_workspaces: () => ({ items: [] }) });
    renderPanel(http, user(), { start: 'disable', ...overrides });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('user-status-section')),
    );
    expect(screen.queryByTestId('user-disable-confirm')).toBeNull();
  });

  it('console sweep: your own account offers no 「停用」 (the kernel refuses self_disable) and says why', () => {
    const http = scriptedHttp({});
    renderPanel(http, user(), { isSelf: true });
    expect(screen.queryByRole('button', { name: '停用' })).toBeNull();
    expect(screen.getByTestId('user-self-no-disable').textContent).toContain('另一位管理员');
  });

  it('legacy 353: the only owner of a workspace is not offered 停用 — the kernel refuses last_owner', async () => {
    const http = scriptedHttp({
      list_workspaces: () => ({
        items: [
          {
            id: 'ws-1',
            name: 'Acme',
            owners: [{ userId: 'u-1', login: 'alice', displayName: 'Alice', principalId: 'p-1' }],
          },
          { id: 'ws-2', name: 'Beta', owners: [] },
        ],
      }),
    });
    renderPanel(http, user());
    const note = await screen.findByTestId('user-sole-owner-no-disable');
    expect(note.textContent).toContain('「Acme」唯一的所有者');
    expect(note.textContent).not.toContain('Beta');
    expect(note.textContent).toContain('成为这个工作区的所有者');
    expect(screen.queryByRole('button', { name: '停用' })).toBeNull();
  });

  it('disable: a confirm step, then set_user_status; enable acts directly', async () => {
    const row = user();
    const http = scriptedHttp({
      set_user_status: (params) => ({
        ...row,
        status: (params as { status: 'active' | 'disabled' }).status,
      }),
    });
    const { onChanged, unmount } = renderPanel(http, row);
    fireEvent.click(screen.getByRole('button', { name: '停用' }));
    expect(screen.getByTestId('user-disable-confirm')).toBeTruthy();
    expect(http.calls.filter((c) => c.name === 'set_user_status')).toHaveLength(0);
    // Each button goes away with what it does: focus stays in the section.
    expect(document.activeElement).toBe(screen.getByTestId('user-disable-cancel'));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByTestId('user-disable-confirm')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('user-status-section'));
    fireEvent.click(screen.getByRole('button', { name: '停用' }));
    screen.getByRole('button', { name: '确认停用' }).focus();
    fireEvent.click(screen.getByRole('button', { name: '确认停用' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ ...row, status: 'disabled' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('user-status-section')),
    );
    unmount();

    const enabled = renderPanel(http, { ...row, status: 'disabled' });
    fireEvent.click(screen.getByRole('button', { name: '启用' }));
    await waitFor(() =>
      expect(enabled.onChanged).toHaveBeenCalledWith({ ...row, status: 'active' }),
    );
  });

  it('C10: self_disable renders the mapped copy with the kernel message as its detail line', async () => {
    const http = scriptedHttp({
      set_user_status: () =>
        Promise.reject(
          new HttpError('capability_error', 'you cannot disable your own account', 'self_disable'),
        ),
    });
    renderPanel(http, user());
    fireEvent.click(screen.getByRole('button', { name: '停用' }));
    fireEvent.click(screen.getByRole('button', { name: '确认停用' }));
    const error = await screen.findByText(/不能停用自己/);
    const box = error.closest('[data-error-code]');
    expect(box?.getAttribute('data-error-code')).toBe('self_disable');
    expect(box?.textContent).toContain('you cannot disable your own account');
  });

  it('an environment administrator: warning notice, role select and disable button locked', () => {
    const http = scriptedHttp({});
    renderPanel(http, user({ login: 'root', platformRole: 'admin' }), { envAdmins: ['root'] });
    expect(screen.getByTestId('user-detail-env-admin').textContent).toContain(ENV_ADMIN_TITLE);
    const role = screen.getByLabelText(/平台角色/);
    expect(role.hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '停用' }).hasAttribute('disabled')).toBe(true);
  });

  it('R-45: merging a pending user is an irreversible confirm — retype the target login; the impact lists every membership that moves', async () => {
    const source = user({
      hasPassword: false,
      memberships: [
        {
          workspaceId: 'ws-1',
          workspaceName: 'Acme',
          workspacePurpose: 'standard',
          workspaceStatus: 'active',
          principalId: 'p-1',
          role: 'operator',
          disabled: false,
        },
        {
          workspaceId: 'ws-2',
          workspaceName: 'Beta',
          workspacePurpose: 'standard',
          workspaceStatus: 'active',
          principalId: 'p-2',
          role: 'owner',
          disabled: false,
        },
      ],
    });
    const http = scriptedHttp({
      // The merge picker reads the whole directory (`UserPicker` → `list_users`), not just the
      // users page's loaded rows.
      list_users: () => ({
        items: [
          source,
          // No membership where the source has one: two that are not removed would clash.
          user({ id: 'u-2', login: 'bob', displayName: 'Bob', memberships: [] }),
          user({ id: 'u-3', login: 'carol', displayName: 'Carol', status: 'disabled' }),
        ],
      }),
      merge_user: (params) => {
        expect(params).toEqual({ sourceUserId: 'u-1', targetUserId: 'u-2' });
        return user({ id: 'u-2' });
      },
    });
    const { onMerged } = renderPanel(http, source);
    expect(screen.getByTestId('user-detail-status').textContent).toBe('待激活');
    const merge = screen.getByRole('button', { name: '合并' });
    expect(merge.hasAttribute('disabled')).toBe(true);
    const target = screen.getByLabelText(/合并到/);
    // Neither the source itself nor a disabled account is offered as a target.
    await findComboboxOption(target, 'bob — Bob');
    expect(comboboxOptionTexts(target)).toEqual(['bob — Bob']);
    await pickComboboxOption(target, 'bob — Bob');
    fireEvent.click(merge);

    const confirm = await screen.findByTestId('user-merge-confirm');
    expect(confirm.getAttribute('data-tier')).toBe('irreversible');
    const impact = within(confirm).getByTestId('confirm-impact').textContent ?? '';
    expect(impact).toContain('Acme');
    expect(impact).toContain('Beta');
    expect(impact).toContain('→ bob');
    expect(http.calls.filter((call) => call.name === 'merge_user')).toHaveLength(0);

    const button = within(confirm).getByTestId('confirm-button');
    fireEvent.click(within(confirm).getByTestId('confirm-acknowledge'));
    // The source's own login does not unlock it — only the target's does.
    fireEvent.change(within(confirm).getByTestId('confirm-typed-name'), {
      target: { value: 'alice' },
    });
    expect(button.hasAttribute('disabled')).toBe(true);
    fireEvent.change(within(confirm).getByTestId('confirm-typed-name'), {
      target: { value: 'bob' },
    });
    expect(button.hasAttribute('disabled')).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
  });

  it.each([
    { status: 'disabled' as const, removedOnly: false, says: true },
    { status: 'disabled' as const, removedOnly: true, says: false },
    { status: 'active' as const, removedOnly: false, says: false },
  ])(
    'legacy 719: merging a $status source (only removed memberships: $removedOnly) says the memberships are usable again: $says',
    async ({ status, removedOnly, says }) => {
      const source = user({
        status,
        hasPassword: false,
        memberships: [
          {
            workspaceId: 'ws-1',
            workspaceName: 'Acme',
            workspacePurpose: 'standard',
            workspaceStatus: 'active',
            principalId: 'p-1',
            role: 'member',
            disabled: removedOnly,
          },
          {
            workspaceId: 'ws-2',
            workspaceName: 'Beta',
            workspacePurpose: 'standard',
            workspaceStatus: 'active',
            principalId: 'p-2',
            role: 'member',
            disabled: true,
          },
        ],
      });
      const http = scriptedHttp({
        list_users: () => ({
          items: [source, user({ id: 'u-2', login: 'bob', displayName: 'Bob', memberships: [] })],
        }),
      });
      renderPanel(http, source);
      const target = screen.getByLabelText(/合并到/);
      await findComboboxOption(target, 'bob — Bob');
      await pickComboboxOption(target, 'bob — Bob');
      fireEvent.click(screen.getByRole('button', { name: '合并' }));

      const confirm = await screen.findByTestId('user-merge-confirm');
      const impact = within(confirm).getByTestId('confirm-impact').textContent ?? '';
      const line =
        '已停用：合并后，下面没有移出的成员资格会以 bob 的身份恢复可用，平台审计逐条记为「成员身份恢复可用」';
      if (says) expect(impact).toContain(line);
      else expect(impact).not.toContain('恢复可用');
      expect(impact).toContain('Acme');
      expect(impact).toContain('Beta');
    },
  );

  // UX acceptance of #1185 (P2): only two memberships that are not removed clash; a removed one
  // is let go, said in the impact list.
  it('a membership in a workspace the target is also in: a clash is said before the merge, a disabled one is let go', async () => {
    const membership = (
      workspaceId: string,
      workspaceName: string,
      principalId: string,
      disabled: boolean,
    ) => ({
      workspaceId,
      workspaceName,
      workspacePurpose: 'standard' as const,
      workspaceStatus: 'active' as const,
      principalId,
      role: 'member' as const,
      disabled,
    });
    const source = user({
      hasPassword: false,
      memberships: [
        membership('ws-1', 'Acme', 'p-1', true),
        membership('ws-2', 'Beta', 'p-2', false),
        membership('ws-3', 'Gamma', 'p-3', false),
      ],
    });
    const clashing = user({
      id: 'u-2',
      login: 'bob',
      displayName: 'Bob',
      memberships: [membership('ws-3', 'Gamma', 'p-9', false)],
    });
    const fine = user({
      id: 'u-3',
      login: 'carol',
      displayName: 'Carol',
      memberships: [
        membership('ws-1', 'Acme', 'p-7', false),
        membership('ws-2', 'Beta', 'p-8', true),
      ],
    });
    const http = scriptedHttp({ list_users: () => ({ items: [source, clashing, fine] }) });
    renderPanel(http, source);
    const target = screen.getByLabelText(/合并到/);
    const merge = screen.getByRole('button', { name: '合并' });

    await findComboboxOption(target, 'bob — Bob');
    await pickComboboxOption(target, 'bob — Bob');
    expect(merge.hasAttribute('disabled')).toBe(true);
    // Legacy 725 (UX on #1189): and where each one is removed.
    const clashWith = 'bob';
    expect(screen.getByTestId('user-merge-missing').textContent).toBe(
      `两个账户在工作区 Gamma 都有没停用的成员资格：先在那里移出其中一个（alice 的在本页「管理成员资格」里移出，${clashWith} 的在 ${clashWith} 的用户详情里移出）`,
    );
    fireEvent.click(merge);
    expect(screen.queryByTestId('user-merge-confirm')).toBeNull();

    await pickComboboxOption(target, 'carol — Carol');
    expect(merge.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByTestId('user-merge-missing')).toBeNull();
    fireEvent.click(merge);
    const confirm = await screen.findByTestId('user-merge-confirm');
    const impact = within(confirm).getByTestId('confirm-impact').textContent ?? '';
    expect(impact).toContain(
      '工作区 Acme · 成员（已移出）：carol 在这里已有成员资格，这一条不再属于任何账户（平台审计记下它原来属于谁）',
    );
    // Legacy 725 (UX on #1189): the target is a member there again.
    expect(impact).toContain(
      '工作区 Beta · 成员 → carol：carol 曾被移出这里，合并后以这一条的角色重新成为这里的成员；carol 已移出的那条不再属于任何账户（平台审计记下它原来属于谁）',
    );
    const to = 'carol';
    expect(impact).toContain(`工作区 Gamma · 成员 → ${to}`);
  });

  it('merge picker: searches the whole directory and ranks accounts with the same display name first', async () => {
    const source = user({
      id: 'u-9',
      login: 'alice.pending',
      displayName: 'Alice',
      hasPassword: false,
    });
    const http = scriptedHttp({
      list_users: (params) => {
        const query = (params as { query?: string }).query;
        if (query === 'zed')
          return {
            items: [user({ id: 'u-7', login: 'zed', displayName: 'Zed', memberships: [] })],
          };
        return {
          items: [
            user({ id: 'u-2', login: 'bob', displayName: 'Bob' }),
            user({ id: 'u-3', login: 'carol', displayName: 'Carol' }),
            user({ id: 'u-1', login: 'alice', displayName: ' alice ' }),
            // Not yet activated: never a merge target.
            user({ id: 'u-4', login: 'alice2', displayName: 'Alice', hasPassword: false }),
          ],
        };
      },
    });
    renderPanel(http, source);
    const target = screen.getByLabelText(/合并到/);
    await findComboboxOption(target, 'carol');
    expect(comboboxOptionTexts(target)).toEqual(['alice —  alice ', 'bob — Bob', 'carol — Carol']);
    expect(screen.getByTestId('user-merge-same-name').textContent).toContain('alice');
    expect(screen.getByTestId('user-merge-same-name').textContent).not.toContain('alice2');

    // A user outside the first page is one search away.
    fireEvent.change(target, { target: { value: 'zed' } });
    await waitFor(() => expect(comboboxOptionTexts(target)).toEqual(['zed — Zed']));
    await pickComboboxOption(target, 'zed — Zed');
    expect(screen.getByRole('button', { name: '合并' }).hasAttribute('disabled')).toBe(false);
    expect(http.calls.some((call) => (call.params as { query?: string })?.query === 'zed')).toBe(
      true,
    );
  });
});
