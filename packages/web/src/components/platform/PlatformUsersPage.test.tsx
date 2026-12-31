// @vitest-environment jsdom
import type { PlatformSettingsWire, UserWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { envAdminTitle } from '../../lib/platform-errors.js';
import { tipOf } from '../kit/info-tip.test-helpers.js';
import { openRowMenu, pickRowAction } from '../kit/row-menu.test-helpers.js';
import { ToastProvider } from '../ui/Toast.js';
import { PlatformUsersPage } from './PlatformUsersPage.js';

afterEach(cleanup);

/** `PlatformUsersPage` renders under the default `LangProvider` context (zh-CN, no explicit
 *  provider in this file's `renderPage`) — `envAdminTitle`'s zh half is what the DOM carries. */
const ENV_ADMIN_TITLE = envAdminTitle((zh) => zh);

/** The header's counts, on every page here: only the test about them scripts its own. */
const DEFAULTS: Record<string, () => unknown> = {
  platform_overview: () => ({ counts: { users: 2, pendingActivationUsers: 1 } }),
};

/** A `CapabilityCaller` whose named answers are scripted; unscripted names throw loudly instead
 *  of silently resolving `undefined` (the convention every page test in this package uses). */
function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = name in handlers ? handlers[name] : DEFAULTS[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function renderPage(http: CapabilityCaller, ownUserId: string | null = null) {
  return render(
    <PermissionsProvider>
      <ToastProvider>
        <PlatformUsersPage http={http} ownUserId={ownUserId} />
      </ToastProvider>
    </PermissionsProvider>,
  );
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
    monthlyTokenBudget: null,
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

function settings(overrides: Partial<PlatformSettingsWire> = {}): PlatformSettingsWire {
  return {
    siteName: 'NextTime',
    announcement: '',
    instanceInstructions: '',
    defaultWorkspaceId: 'ws-1',
    defaultEntryModel: null,
    defaultDailyCallLimit: 100,
    defaultMonthlyTokenBudget: null,
    defaultPlatformRole: 'user',
    passwordMinLength: 12,
    activeRuntimeImage: null,
    defaultModules: [],
    triggersEnabled: false,
    triggerMinIntervalMinutes: 15,
    triggerActiveLimitPerPerson: 5,
    triggerPromptBudget: {
      maxTokens: 200_000,
      maxSteps: 3,
      maxRevisions: 0,
      maxWallClockSeconds: 1800,
    },
    attachmentsEnabled: false,
    attachmentImagesEnabled: false,
    attachmentDocumentsEnabled: false,
    attachmentLimits: {
      maxFileBytes: 20 * 1024 * 1024,
      maxImageBytes: 5 * 1024 * 1024,
      maxFilesPerMessage: 5,
      maxImagesPerMessage: 4,
      maxBytesPerMessage: 40 * 1024 * 1024,
      inlineMaxChars: 8000,
    },
    attachmentRetentionDaysAfterArchive: 30,
    envAdmins: [],
    version: 3,
    updatedAt: '2026-09-09T00:00:00.000Z',
    ...overrides,
  };
}

describe('PlatformUsersPage', () => {
  it('lists users with a derived 待激活', async () => {
    const http = scriptedHttp({
      list_users: () => ({
        items: [
          user(),
          user({
            id: 'u-2',
            login: 'legacy',
            displayName: 'Legacy key',
            hasPassword: false,
            lastLoginAt: null,
            dailyCallLimit: 20,
            memberships: [
              {
                workspaceId: 'ws-2',
                workspaceName: 'Beta',
                workspacePurpose: 'standard',
                workspaceStatus: 'active',
                principalId: 'p-2',
                role: 'operator',
                disabled: true,
              },
            ],
          }),
        ],
      }),
      get_platform_settings: () => settings(),
    });
    renderPage(http);

    const table = await screen.findByTestId('platform-users-table');
    const rows = within(table).getAllByTestId('platform-user-row');
    expect(rows).toHaveLength(2);

    const statuses = within(table).getAllByTestId('platform-user-status');
    // S6-A0 / C17: rendered through the shared userStatus StatusChip (bilingual labels).
    expect(statuses[0]?.textContent).toBe('正常');
    expect(statuses[1]?.textContent).toBe('待激活');

    const workspaces = within(table).getAllByTestId('platform-user-workspace');
    expect(workspaces[0]?.textContent).toBe('Acme · 成员');
    // A disabled membership is greyed rather than hidden, and says so.
    expect(workspaces[1]?.textContent).toBe('Beta · 操作员（已移出）');
    expect(workspaces[1]?.className).toContain('text-3');

    // One 账户 column: the name, then the login it signs in with.
    expect(rows[1]?.querySelector('td')?.textContent).toBe('Legacy keylegacy');
    // A limit that is not set follows the platform's, a set one shows the number.
    expect(rows[0]?.textContent).toContain('默认');
    expect(rows[1]?.textContent).toContain('20 次 / 天');
    expect(rows[1]?.textContent).toContain('从未');

    // A6: the default view hides acceptance residue.
    expect(http.calls[0]).toEqual({
      name: 'list_users',
      params: { limit: 50, hideResidual: true },
    });
  });

  it('the row’s 「⋯」 is its last cell, under a header only a screen reader hears', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [user()] }),
      get_platform_settings: () => settings(),
    });
    renderPage(http);

    const table = await screen.findByTestId('platform-users-table');
    const menu = within(table).getByTestId('platform-user-menu');
    expect(menu.closest('td')).toBe(menu.closest('tr')?.lastElementChild);
    const header = within(table).getByRole('columnheader', { name: '操作' });
    expect(header.querySelector('.visually-hidden')).not.toBeNull();
  });

  it('the header counts the accounts and the ones pending; unread, it says what the page is', async () => {
    const base = {
      list_users: () => ({ items: [user()] }),
      get_platform_settings: () => settings(),
    };
    const { unmount } = renderPage(scriptedHttp(base));
    expect(await screen.findByText('2 个账户 · 1 个待激活')).toBeTruthy();
    unmount();

    renderPage(
      scriptedHttp({
        ...base,
        platform_overview: () => Promise.reject(new HttpError('capability_error', 'down')),
      }),
    );
    await screen.findByTestId('platform-users-table');
    expect(screen.getByText('谁能登录、属于哪些工作区、预算多少。')).toBeTruthy();
  });

  it('平台角色 reads every page and narrows here, since list_users cannot filter by it', async () => {
    const admin = user({ id: 'u-9', login: 'root', displayName: 'Root', platformRole: 'admin' });
    const http = scriptedHttp({
      list_users: (params) =>
        (params as { cursor?: string }).cursor === undefined
          ? { items: [user()], nextCursor: 'c-2' }
          : { items: [admin] },
      get_platform_settings: () => settings(),
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');
    fireEvent.change(screen.getByLabelText('平台角色'), { target: { value: 'admin' } });

    await waitFor(() =>
      expect(
        screen.getAllByTestId('platform-user-row').map((row) => row.getAttribute('data-login')),
      ).toEqual(['root']),
    );
    expect(http.calls.filter((call) => call.name === 'list_users').slice(1)).toEqual([
      { name: 'list_users', params: { limit: 200, hideResidual: true } },
      { name: 'list_users', params: { limit: 200, hideResidual: true, cursor: 'c-2' } },
    ]);

    // 重置 clears it with the rest.
    fireEvent.click(screen.getByRole('button', { name: /重置/ }));
    await waitFor(() =>
      expect((screen.getByLabelText('平台角色') as HTMLSelectElement).value).toBe('all'),
    );
  });

  it('平台角色: a page that could not be read is said, never passed off as 「没有匹配」', async () => {
    renderPage(
      scriptedHttp({
        list_users: (params) =>
          (params as { cursor?: string }).cursor === undefined
            ? { items: [user()], nextCursor: 'c-2' }
            : Promise.reject(new HttpError('capability_error', 'down')),
        get_platform_settings: () => settings(),
      }),
    );
    await screen.findByTestId('platform-users-table');
    fireEvent.change(screen.getByLabelText('平台角色'), { target: { value: 'admin' } });
    const error = await screen.findByTestId('platform-users-load-more-error');
    expect(error.textContent).toContain('只在前 1 个账户里筛选了平台角色，其余的没读到');
    expect(screen.queryByTestId('platform-users-empty')).toBeNull();
    expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy();
  });

  it('「⋯」 names what can be done to the account, and what never can with why', async () => {
    const root = user({ id: 'u-root', login: 'root', displayName: 'Root', platformRole: 'admin' });
    const pending = user({ id: 'u-3', login: 'new', displayName: 'New', hasPassword: false });
    renderPage(
      scriptedHttp({
        list_users: () => ({ items: [user(), root, pending] }),
        get_platform_settings: () => settings({ envAdmins: ['root'] }),
      }),
      'u-1',
    );
    await screen.findByTestId('platform-users-table');
    await screen.findByTestId('platform-user-env-admin');
    const [alice, env, fresh] = screen.getAllByTestId('platform-user-row') as HTMLElement[];
    const names = (row: HTMLElement | undefined) => {
      const menu = openRowMenu(row as HTMLElement, 'platform-user-menu');
      const items = within(menu).getAllByRole('menuitem');
      const seen = items.map((item) => item.textContent ?? '');
      const last = items.at(-1) as HTMLElement;
      const refused = last.getAttribute('aria-disabled') === 'true';
      fireEvent.keyDown(menu, { key: 'Escape' });
      return { seen, refused };
    };
    const own = names(alice);
    expect(own.seen.slice(0, -1)).toEqual(['打开详情', '成员资格', '个人预算', '重置密码']);
    expect(own.refused).toBe(true);
    expect(own.seen.at(-1)).toContain('这是你自己的账户');
    // Only an account nobody has signed in to can be merged away.
    expect(names(fresh)).toEqual({
      seen: ['打开详情', '成员资格', '个人预算', '重置密码', '合并到另一个账户…', '停用…'],
      refused: false,
    });
    const refused = names(env);
    expect(refused.refused).toBe(true);
    expect(refused.seen.at(-1)).toContain(ENV_ADMIN_TITLE);
    expect(refused.seen).toContain(`重置密码${ENV_ADMIN_TITLE}`);
  });

  it('「停用…」 in the menu opens the drawer at its question; 启用 acts at once', async () => {
    const gone = user({ id: 'u-2', login: 'bob', displayName: 'Bob', status: 'disabled' });
    const http = scriptedHttp({
      list_users: () => ({ items: [user(), gone] }),
      get_platform_settings: () => settings(),
      list_workspaces: () => ({ items: [] }),
      set_user_status: (params) => {
        expect(params).toEqual({ userId: 'u-2', status: 'active' });
        return { ...gone, status: 'active' };
      },
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');
    const [alice, bob] = screen.getAllByTestId('platform-user-row') as HTMLElement[];

    pickRowAction(bob as HTMLElement, 'platform-user-menu', 'platform-user-enable');
    expect(await screen.findByText('已启用 Bob')).toBeTruthy();
    await waitFor(() =>
      expect(within(bob as HTMLElement).getByTestId('platform-user-status').textContent).toBe(
        '正常',
      ),
    );
    expect(screen.queryByTestId('user-detail')).toBeNull();

    pickRowAction(alice as HTMLElement, 'platform-user-menu', 'platform-user-disable');
    await screen.findByTestId('user-disable-confirm');
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('user-disable-cancel')),
    );
    expect(http.calls.filter((call) => call.name === 'set_user_status')).toHaveLength(1);
  });

  it('启用 the kernel refuses says so, and the row stays disabled', async () => {
    const gone = user({ id: 'u-2', login: 'bob', displayName: 'Bob', status: 'disabled' });
    renderPage(
      scriptedHttp({
        list_users: () => ({ items: [gone] }),
        get_platform_settings: () => settings(),
        set_user_status: () => Promise.reject(new HttpError('capability_error', 'pool exhausted')),
      }),
    );
    await screen.findByTestId('platform-users-table');
    const row = screen.getByTestId('platform-user-row');
    pickRowAction(row, 'platform-user-menu', 'platform-user-enable');
    expect(await screen.findByText('没能启用 Bob')).toBeTruthy();
    // What the kernel said is in the toast, not pointed at somewhere it is not.
    const toast = screen.getByTestId('toast');
    expect(toast.textContent).toContain('pool exhausted');
    expect(within(row).getByTestId('platform-user-status').textContent).toBe('已停用');
  });

  it('启用 refused for a reason the console words: the toast says it in those words', async () => {
    const gone = user({ id: 'u-2', login: 'bob', displayName: 'Bob', status: 'disabled' });
    renderPage(
      scriptedHttp({
        list_users: () => ({ items: [gone] }),
        get_platform_settings: () => settings(),
        set_user_status: () =>
          Promise.reject(new HttpError('capability_error', 'no such user', 'user_not_found')),
      }),
    );
    await screen.findByTestId('platform-users-table');
    pickRowAction(
      screen.getByTestId('platform-user-row'),
      'platform-user-menu',
      'platform-user-enable',
    );
    expect((await screen.findByTestId('toast')).textContent).toContain('找不到该用户');
  });

  it('a long workspace name does not cut the role off', async () => {
    const name = '平台可靠性与变更管理（华东二区生产环境）';
    const at = (disabled: boolean) => ({
      workspaceId: 'ws-1',
      workspaceName: name,
      workspacePurpose: 'standard' as const,
      workspaceStatus: 'active' as const,
      principalId: 'p-1',
      role: 'operator' as const,
      disabled,
    });
    renderPage(
      scriptedHttp({
        list_users: () => ({
          items: [
            user({ memberships: [at(false)] }),
            user({ id: 'u-2', login: 'bob', memberships: [at(true)] }),
          ],
        }),
        get_platform_settings: () => settings(),
      }),
    );
    await screen.findByTestId('platform-users-table');
    const cells = screen.getAllByTestId('platform-user-workspace');
    expect(cells.map((cell) => cell.querySelector('.truncate')?.textContent)).toEqual([name, name]);
    expect(cells.map((cell) => cell.querySelector('.shrink-0')?.textContent)).toEqual([
      ' · 操作员',
      ' · 操作员（已移出）',
    ]);
  });

  it('legacy 596: a membership of a trial workspace reads 「（试验）」 in the 工作区 column', async () => {
    const http = scriptedHttp({
      list_users: () => ({
        items: [
          user({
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
              {
                workspaceId: 'ws-9',
                workspaceName: 'UX914 试验区',
                workspacePurpose: 'admin_trial',
                workspaceStatus: 'active',
                principalId: 'p-9',
                role: 'owner',
                disabled: false,
              },
            ],
          }),
        ],
      }),
      get_platform_settings: () => settings(),
    });
    renderPage(http);
    const table = await screen.findByTestId('platform-users-table');
    expect(within(table).getByTestId('platform-user-workspace').textContent).toBe('Acme · 成员');
    expect(within(table).getByTestId('platform-user-workspace-more').title).toBe(
      'UX914 试验区（试验） · 所有者',
    );
  });

  it('a row shows its first workspace and 「+N」, which names the rest', async () => {
    const http = scriptedHttp({
      list_users: () => ({
        items: [
          user({
            memberships: ['A', 'B', 'C', 'D', 'E'].map((name) => ({
              workspaceId: `ws-${name}`,
              workspaceName: name,
              workspaceStatus: 'active',
              workspacePurpose: 'standard',
              principalId: `p-${name}`,
              role: 'member',
              disabled: name === 'E',
            })),
          }),
        ],
      }),
      get_platform_settings: () => settings(),
    });
    renderPage(http);
    const table = await screen.findByTestId('platform-users-table');
    expect(within(table).getAllByTestId('platform-user-workspace')).toHaveLength(1);
    const more = within(table).getByTestId('platform-user-workspace-more');
    expect(more.querySelector('[aria-hidden]')?.textContent).toBe('+4');
    expect(more.querySelector('.visually-hidden')?.textContent).toBe(
      '另有 B · 成员、C · 成员、D · 成员、E · 成员（已移出）',
    );
  });

  it('A6: the residual toggle re-queries without hideResidual', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [user()] }),
      get_platform_settings: () => settings(),
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');

    fireEvent.click(screen.getByTestId('platform-users-hide-residual'));
    await waitFor(() =>
      expect(http.calls.filter((call) => call.name === 'list_users').at(-1)?.params).toEqual({
        limit: 50,
      }),
    );
    fireEvent.click(screen.getByTestId('platform-users-hide-residual'));
    await waitFor(() =>
      expect(http.calls.filter((call) => call.name === 'list_users').at(-1)?.params).toEqual({
        limit: 50,
        hideResidual: true,
      }),
    );
  });

  it('re-queries list_users when the status filter and the search box change', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [user()] }),
      get_platform_settings: () => settings(),
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');

    fireEvent.change(screen.getByLabelText(/状态/), { target: { value: 'disabled' } });
    await waitFor(() =>
      expect(
        http.calls.some(
          (call) =>
            call.name === 'list_users' &&
            (call.params as Record<string, unknown>).status === 'disabled' &&
            (call.params as Record<string, unknown>).hideResidual === true,
        ),
      ).toBe(true),
    );

    // No 应用 to press: the search asks by itself once typing pauses, and not for each letter.
    const search = screen.getByRole('searchbox');
    for (const value of ['a', 'al', ' ali ']) fireEvent.change(search, { target: { value } });
    expect(screen.queryByRole('button', { name: '应用' })).toBeNull();
    await waitFor(() =>
      expect(
        http.calls.some(
          (call) =>
            call.name === 'list_users' && (call.params as Record<string, unknown>).query === 'ali',
        ),
      ).toBe(true),
    );
    const queries = http.calls.map(
      (call) => (call.params as { query?: string } | undefined)?.query,
    );
    expect(queries).not.toContain('a');
    expect(queries).not.toContain('al');

    // 重置 shows once a filter differs from the page's own default, and puts all of them back.
    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    expect((search as HTMLInputElement).value).toBe('');
    expect(document.activeElement).toBe(search);
    expect(screen.queryByRole('button', { name: '重置' })).toBeNull();
    await waitFor(() =>
      expect(http.calls.filter((call) => call.name === 'list_users').at(-1)?.params).toEqual({
        limit: 50,
        hideResidual: true,
      }),
    );
  });

  it('create user → the temporary password is shown exactly once, then the list refreshes', async () => {
    let listCalls = 0;
    const created = user({ id: 'u-3', login: 'carol', displayName: 'Carol' });
    const http = scriptedHttp({
      list_users: () => {
        listCalls += 1;
        return { items: listCalls === 1 ? [user()] : [user(), created] };
      },
      get_platform_settings: () => settings(),
      create_user: (params) => {
        expect(params).toEqual({
          login: 'carol',
          displayName: 'Carol',
          platformRole: 'user',
          role: 'member',
        });
        return { user: created, temporaryPassword: 'tmp-once-fixture' };
      },
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');

    fireEvent.click(screen.getByRole('button', { name: /新建用户/ }));
    const form = await screen.findByTestId('create-user-form');
    fireEvent.change(within(form).getByLabelText(/登录名/), { target: { value: 'carol' } });
    fireEvent.change(within(form).getByLabelText(/显示名/), {
      target: { value: 'Carol' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '创建' }));

    const dialog = await screen.findByTestId('temporary-password-dialog');
    expect(within(dialog).getByTestId('temporary-password-value').textContent).toBe(
      'tmp-once-fixture',
    );

    fireEvent.click(within(dialog).getByRole('button', { name: '我已保存' }));
    await waitFor(() => expect(screen.queryByTestId('temporary-password-dialog')).toBeNull());
    // Shown once: the password is nowhere in the DOM after the dialog is acknowledged.
    expect(screen.queryByText('tmp-once-fixture')).toBeNull();
    await waitFor(() => expect(screen.getAllByTestId('platform-user-row')).toHaveLength(2));
  });

  it('rejects a login that does not match the kernel pattern before calling create_user', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [user()] }),
      get_platform_settings: () => settings(),
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');

    fireEvent.click(screen.getByRole('button', { name: /新建用户/ }));
    const form = await screen.findByTestId('create-user-form');
    fireEvent.change(within(form).getByLabelText(/登录名/), { target: { value: 'Ab' } });
    expect(within(form).getByText(/登录名格式不合法/)).toBeTruthy();
    expect(within(form).getByRole('button', { name: '创建' }).hasAttribute('disabled')).toBe(true);
    expect(http.calls.some((call) => call.name === 'create_user')).toBe(false);
  });

  it('disabling a user takes a confirm step and calls set_user_status', async () => {
    const alice = user();
    const http = scriptedHttp({
      list_users: () => ({ items: [alice] }),
      get_platform_settings: () => settings(),
      set_user_status: (params) => {
        expect(params).toEqual({ userId: 'u-1', status: 'disabled' });
        return { ...alice, status: 'disabled' };
      },
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');

    fireEvent.click(screen.getByTestId('platform-user-row'));
    const drawer = await screen.findByTestId('user-detail');

    fireEvent.click(within(drawer).getByRole('button', { name: '停用' }));
    await within(drawer).findByTestId('user-disable-confirm');
    expect(http.calls.some((call) => call.name === 'set_user_status')).toBe(false);

    fireEvent.click(within(drawer).getByRole('button', { name: '确认停用' }));
    await waitFor(() =>
      expect(within(drawer).getByTestId('user-detail-status').textContent).toBe('已停用'),
    );
  });

  it('maps a kernel error code to its bilingual message', async () => {
    const admin = user({ platformRole: 'admin' });
    const http = scriptedHttp({
      list_users: () => ({ items: [admin] }),
      get_platform_settings: () => settings(),
      update_user: () =>
        Promise.reject(new HttpError('capability_error', 'last active admin', 'last_admin')),
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');

    fireEvent.click(screen.getByTestId('platform-user-row'));
    const drawer = await screen.findByTestId('user-detail');
    fireEvent.change(within(drawer).getByLabelText(/平台角色/), {
      target: { value: 'user' },
    });
    fireEvent.click(within(drawer).getByRole('button', { name: '保存' }));

    await within(drawer).findByText(/至少要留一位/);
  });

  it('an environment administrator cannot be disabled or demoted', async () => {
    const root = user({ id: 'u-root', login: 'root', displayName: 'Root', platformRole: 'admin' });
    const http = scriptedHttp({
      list_users: () => ({ items: [root] }),
      get_platform_settings: () => settings({ envAdmins: ['root'] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');
    expect(tipOf(screen.getByTestId('platform-user-env-admin'))).toBe(ENV_ADMIN_TITLE);

    fireEvent.click(screen.getByTestId('platform-user-row'));
    const drawer = await screen.findByTestId('user-detail');
    await within(drawer).findByTestId('user-detail-env-admin');

    const disable = within(drawer).getByRole('button', { name: '停用' });
    expect(disable.hasAttribute('disabled')).toBe(true);
    expect(within(drawer).getByTestId('user-disable-missing').textContent).toBe(ENV_ADMIN_TITLE);

    const roleSelect = within(drawer).getByLabelText(/平台角色/);
    expect(roleSelect.hasAttribute('disabled')).toBe(true);
  });

  it('the memberships drawer adds a membership and re-reads the directory', async () => {
    const alice = user();
    const bob = user({
      id: 'u-2',
      login: 'bob',
      displayName: 'Bob',
      memberships: [
        {
          workspaceId: 'ws-2',
          workspaceName: 'Beta',
          workspacePurpose: 'standard',
          workspaceStatus: 'active',
          principalId: 'p-2',
          role: 'member',
          disabled: false,
        },
      ],
    });
    let listCalls = 0;
    const http = scriptedHttp({
      list_users: () => {
        listCalls += 1;
        return { items: [alice, bob] };
      },
      get_platform_settings: () => settings(),
      list_workspaces: () => ({
        items: [
          {
            id: 'ws-1',
            name: 'Acme',
            status: 'active',
            entryModel: null,
            allowedModels: [],
            ontologyEnforcement: 'reject',
            purpose: 'standard',
            expiresAt: null,
            disabledAt: null,
            purgeable: false,
            isDefault: false,
            memberCount: 1,
            owners: [],
            createdAt: '2026-09-01T00:00:00.000Z',
          },
        ],
      }),
      add_membership: (params) => {
        expect(params).toEqual({ userId: 'u-2', workspaceId: 'ws-1', role: 'operator' });
        return {
          workspaceId: 'ws-1',
          workspaceName: 'Acme',
          workspaceStatus: 'active',
          principalId: 'p-3',
          role: 'operator',
          disabled: false,
        };
      },
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');

    fireEvent.click(screen.getAllByTestId('platform-user-row')[1] as HTMLElement);
    const detail = await screen.findByTestId('user-detail');
    fireEvent.click(within(detail).getByRole('button', { name: /管理成员资格/ }));

    const memberships = await screen.findByTestId('user-memberships');
    await within(memberships).findByRole('option', { name: 'Acme' });
    fireEvent.change(within(memberships).getByLabelText(/加入工作区/), {
      target: { value: 'ws-1' },
    });
    // Two "角色 Role" labels are on screen (the existing membership's own role select and the
    // add form's) — name the add form's control by id.
    fireEvent.change(within(memberships).getByLabelText(/^角色/, { selector: '#um-role' }), {
      target: { value: 'operator' },
    });
    fireEvent.click(within(memberships).getByRole('button', { name: '加入' }));

    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
    // The drawer survives the re-read: the row is re-derived from the refreshed list, never from
    // a snapshot, and the re-read keeps the cached page on screen while it is in flight.
    expect(screen.getByTestId('user-memberships')).toBeTruthy();
  });

  it('a search that applies after a drawer was opened leaves what is being done in it alone', async () => {
    let answer: (list: { items: UserWire[] }) => void = () => {};
    const http = scriptedHttp({
      list_users: (params) =>
        (params as { query?: string }).query === undefined
          ? { items: [user()] }
          : new Promise((resolve) => {
              answer = resolve;
            }),
      get_platform_settings: () => settings(),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);
    const row = await screen.findByTestId('platform-user-row');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ali' } });
    pickRowAction(row, 'platform-user-menu', 'platform-user-memberships');
    fireEvent.click(await screen.findByRole('button', { name: '移出' }));
    const confirm = screen.getByRole('button', { name: '确认移出' });

    await waitFor(() =>
      expect(http.calls.at(-1)).toMatchObject({ name: 'list_users', params: { query: 'ali' } }),
    );
    // The same button, not a drawer put back at its first step: unread, and once read.
    expect(screen.getByRole('button', { name: '确认移出' })).toBe(confirm);
    answer({ items: [user({ login: 'alice.li' })] });
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('alice.li'));
    expect(screen.getByRole('button', { name: '确认移出' })).toBe(confirm);
  });

  it('a write that ends while the list is being read shows in the drawer, and the list is read again', async () => {
    const answers: Array<(list: { items: UserWire[] }) => void> = [];
    const http = scriptedHttp({
      list_users: (params) =>
        (params as { query?: string }).query === undefined
          ? { items: [user()] }
          : new Promise((resolve) => {
              answers.push(resolve);
            }),
      get_platform_settings: () => settings(),
      set_user_status: () => user({ status: 'disabled' }),
    });
    renderPage(http);
    const row = await screen.findByTestId('platform-user-row');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ali' } });
    pickRowAction(row, 'platform-user-menu', 'platform-user-disable');
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: '确认停用' }));

    const shown = () => screen.getByTestId('user-detail-status').textContent;
    await waitFor(() => expect(shown()).toBe('已停用'));
    expect(answers).toHaveLength(2);
    // The first read may have been answered before the write: only the second one counts.
    answers[0]?.({ items: [user()] });
    answers[1]?.({ items: [user({ status: 'disabled' })] });
    const listed = await screen.findByTestId('platform-user-status');
    expect([listed.textContent, shown()]).toEqual(['已停用', '已停用']);
  });

  it('C10: disabling yourself surfaces the mapped self_disable copy', async () => {
    const me = user({ platformRole: 'admin' });
    const http = scriptedHttp({
      list_users: () => ({ items: [me] }),
      get_platform_settings: () => settings(),
      set_user_status: () =>
        Promise.reject(
          new HttpError('capability_error', 'you cannot disable your own account', 'self_disable'),
        ),
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');

    fireEvent.click(screen.getByTestId('platform-user-row'));
    const drawer = await screen.findByTestId('user-detail');
    fireEvent.click(within(drawer).getByRole('button', { name: '停用' }));
    fireEvent.click(within(drawer).getByRole('button', { name: '确认停用' }));

    const error = await within(drawer).findByText(/不能停用自己/);
    expect(error.closest('[data-error-code]')?.getAttribute('data-error-code')).toBe(
      'self_disable',
    );
    expect(within(drawer).getByTestId('user-detail-status').textContent).toBe('正常');
  });

  it('A6: 清理待激活用户', async () => {
    const pendingA = user({
      id: 'u-a',
      login: 'alice-s3',
      displayName: 'alice',
      hasPassword: false,
      lastLoginAt: null,
      memberships: [],
    });
    const pendingB = user({
      id: 'u-b',
      login: 'bob-s3',
      displayName: 'bob',
      hasPassword: false,
      lastLoginAt: null,
      memberships: [
        {
          workspaceId: 'ws-9',
          workspaceName: 'accept-s3',
          workspacePurpose: 'standard',
          workspaceStatus: 'active',
          principalId: 'p-b',
          role: 'operator',
          disabled: false,
        },
      ],
    });
    const listCalls: unknown[] = [];
    const http = scriptedHttp({
      list_users: (params) => {
        listCalls.push(params);
        const p = params as Record<string, unknown>;
        if (p.pendingOnly === true) return { items: [pendingA, pendingB] };
        return { items: [user()] };
      },
      get_platform_settings: () => settings(),
      purge_user: (params) => {
        expect(params).toEqual({ userIds: ['u-a', 'u-b'] });
        return {
          outcomes: [
            { userId: 'u-a', login: 'alice-s3', status: 'purged' },
            {
              userId: 'u-b',
              login: 'bob-s3',
              status: 'skipped',
              reason: 'active_membership',
              detail: 'accept-s3',
            },
          ],
          purgedCount: 1,
        };
      },
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');

    fireEvent.click(screen.getByTestId('purge-users-open'));
    const dialog = await screen.findByTestId('purge-users-dialog');
    const candidates = await within(dialog).findAllByTestId('purge-user-candidate');
    expect(candidates).toHaveLength(2);
    expect(listCalls.at(-1)).toEqual({ pendingOnly: true, limit: 200 });
    // S8 W1-A10: the role half is bilingual via roleLabel() now; default zh-CN renders zh.
    expect(candidates[1]?.textContent).toContain('accept-s3@操作员');

    // Nothing chosen → the batch button is disabled; select all → "清理 2 个".
    const next = within(dialog).getByTestId('purge-users-continue');
    expect(next.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(dialog).getByTestId('purge-users-select-all'));
    expect(next.textContent).toContain('2');
    fireEvent.click(next);

    // Tier irreversible (S8 W1-A7 — a hard delete, no single name to retype): the logins are
    // listed; the list drawer is gone while the tier is open; the danger button stays disabled
    // until the acknowledgement is checked (no typed-name field — there is no single target).
    const confirm = await screen.findByTestId('purge-users-confirm');
    expect(screen.queryByTestId('purge-users-dialog')).toBeNull();
    expect(within(confirm).queryByTestId('confirm-typed-name')).toBeNull();
    const impact = within(confirm).getByTestId('confirm-impact');
    expect(impact.textContent).toContain('alice-s3');
    expect(impact.textContent).toContain('bob-s3');
    expect(http.calls.some((call) => call.name === 'purge_user')).toBe(false);
    const confirmButton = within(confirm).getByTestId('confirm-button') as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);
    fireEvent.click(within(confirm).getByTestId('confirm-acknowledge'));
    expect(confirmButton.disabled).toBe(false);
    fireEvent.click(confirmButton);

    // Outcomes per user, bilingual reason for the skipped one; the directory is re-read.
    const results = await screen.findByTestId('purge-users-results');
    const outcomes = within(results).getAllByTestId('purge-user-outcome');
    expect(outcomes[0]?.getAttribute('data-outcome')).toBe('purged');
    expect(outcomes[1]?.getAttribute('data-outcome')).toBe('skipped');
    expect(outcomes[1]?.textContent).toContain('仍有未停用的成员资格');
    expect(outcomes[1]?.textContent).toContain('accept-s3');
    expect(results.textContent).toContain('已清理 1 / 2');
    await waitFor(() =>
      expect(
        listCalls.filter((p) => (p as Record<string, unknown>).hideResidual === true),
      ).toHaveLength(2),
    );
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('已清理 1 个用户');

    fireEvent.click(within(results).getByTestId('purge-users-done'));
    await waitFor(() => expect(screen.queryByTestId('purge-users-results')).toBeNull());
  });

  it('A6: cancelling the confirm returns to the candidate list with the selection kept', async () => {
    const pending = user({ id: 'u-a', login: 'alice-s3', hasPassword: false, memberships: [] });
    const http = scriptedHttp({
      list_users: (params) =>
        (params as Record<string, unknown>).pendingOnly === true
          ? { items: [pending] }
          : { items: [user()] },
      get_platform_settings: () => settings(),
    });
    renderPage(http);
    await screen.findByTestId('platform-users-table');
    fireEvent.click(screen.getByTestId('purge-users-open'));
    const dialog = await screen.findByTestId('purge-users-dialog');
    const box = (await within(dialog).findByTestId('purge-user-candidate')).querySelector(
      'input',
    ) as HTMLInputElement;
    fireEvent.click(box);
    fireEvent.click(within(dialog).getByTestId('purge-users-continue'));
    const confirm = await screen.findByTestId('purge-users-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-cancel'));
    const back = await screen.findByTestId('purge-users-dialog');
    expect(
      (within(back).getByTestId('purge-user-candidate').querySelector('input') as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(http.calls.some((call) => call.name === 'purge_user')).toBe(false);
  });
});
