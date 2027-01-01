// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WireMembership, WireUser } from '../../lib/auth-api.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { THEME_STORAGE_KEY, resetThemeForTests } from '../../lib/theme.js';
import { type ShellActions, ShellActionsProvider } from '../shell/shell-actions.js';
import { SettingsAccountPage } from './SettingsAccountPage.js';
import { SettingsAppearancePage } from './SettingsAppearancePage.js';
import { SettingsConnectionsPage } from './SettingsConnectionsPage.js';
import { SettingsSecurityPage } from './SettingsSecurityPage.js';

afterEach(cleanup);

function workspace(role: string) {
  return {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 1,
    caller: { id: 'p-1', role, displayName: 'Ada', kind: 'human' },
  };
}

function scriptedHttp(
  role: string,
  handlers: Record<string, (params: unknown) => unknown> = {},
): CapabilityCaller & { readonly calls: string[] } {
  const calls: string[] = [];
  const base: Record<string, (params: unknown) => unknown> = {
    get_workspace: () => workspace(role),
    list_gatekeepers: () => ({ items: [] }),
    list_handles: () => ({ items: [] }),
    list_available_gate_instances: () => ({ items: [] }),
    ...handlers,
  };
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push(name);
      const handler = base[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

const USER: WireUser = {
  id: 'u1',
  login: 'ada',
  displayName: 'Ada',
  platformRole: 'admin',
  mustChangePassword: false,
};

const MEMBERSHIPS: readonly WireMembership[] = [
  {
    workspaceId: 'ws-1',
    workspaceName: 'Acme',
    workspacePurpose: 'standard',
    principalId: 'p-1',
    role: 'owner',
  },
  {
    workspaceId: 'ws-2',
    workspaceName: '数据平台',
    workspacePurpose: 'standard',
    principalId: 'p-2',
    role: 'builder',
  },
];

function actions(overrides: Partial<ShellActions> = {}): ShellActions {
  return {
    openPalette: vi.fn(),
    openShortcuts: vi.fn(),
    newChat: null,
    creatingChat: false,
    canSwitchWorkspace: true,
    switchWorkspace: vi.fn(),
    workspaces: [],
    singleKeys: true,
    ...overrides,
  };
}

function gate(
  gateId: string,
  displayName: string,
  gatekeeperId: string | null,
  status = 'enabled',
  credentialMode: 'connected_account' | 'shared' | null = 'connected_account',
) {
  return {
    gateId,
    connector: 'gitlab',
    displayName,
    transportKind: 'http',
    target: 'https://gate.example',
    status,
    trust: 'vetted',
    health: 'ok',
    operationCount: 3,
    gatekeeperId,
    credentialMode,
  };
}

describe('设置 · 账户', () => {
  it('shows the profile — display name form, login and platform role read-only', () => {
    render(
      <SettingsAccountPage
        user={USER}
        memberships={MEMBERSHIPS}
        selectedWorkspaceId="ws-1"
        onUserChanged={vi.fn()}
      />,
    );
    expect(screen.getByRole('heading', { level: 1, name: '账户' })).toBeTruthy();
    expect(screen.getByLabelText(/显示名/)).toHaveProperty('value', 'Ada');
    expect(screen.getByTestId('settings-platform-role').textContent).toBe('平台管理员');
    expect(screen.getAllByText('ada').length).toBeGreaterThan(0);
  });

  it('lists each workspace with the role there; the current one says so, another switches in place', () => {
    const shell = actions();
    render(
      <ShellActionsProvider value={shell}>
        <SettingsAccountPage
          user={USER}
          memberships={MEMBERSHIPS}
          selectedWorkspaceId="ws-1"
          onUserChanged={vi.fn()}
        />
      </ShellActionsProvider>,
    );
    const current = screen.getByTestId('settings-workspace-ws-1');
    expect(within(current).getByText('当前')).toBeTruthy();
    expect(within(current).queryByRole('button')).toBeNull();
    const other = screen.getByTestId('settings-workspace-ws-2');
    expect(other.textContent).toContain('构建者');
    fireEvent.click(within(other).getByRole('button', { name: '切换到「数据平台」' }));
    expect(shell.switchWorkspace).toHaveBeenCalledWith('ws-2');
  });

  it('with nothing to switch to, another workspace has no button', () => {
    render(
      <ShellActionsProvider value={actions({ switchWorkspace: null, canSwitchWorkspace: false })}>
        <SettingsAccountPage
          user={USER}
          memberships={MEMBERSHIPS}
          selectedWorkspaceId="ws-1"
          onUserChanged={vi.fn()}
        />
      </ShellActionsProvider>,
    );
    expect(within(screen.getByTestId('settings-workspace-ws-2')).queryByRole('button')).toBeNull();
  });

  it('an API-key session sets a password here instead of a profile', () => {
    render(<SettingsAccountPage user={null} memberships={[]} onUserChanged={vi.fn()} apiKey="k" />);
    expect(screen.getByTestId('settings-claim')).toBeTruthy();
    expect(screen.queryByTestId('settings-profile')).toBeNull();
    expect(screen.getByRole('button', { name: '设置密码' })).toBeTruthy();
  });
});

describe('设置 · 外观', () => {
  afterEach(() => {
    window.localStorage.clear();
    resetThemeForTests();
  });

  it('holds the theme and the interface language', () => {
    render(<SettingsAppearancePage />);
    // Legacy 1023: the section is named for what it holds, not 「外观」 a second time.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('外观');
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('主题与语言');
    expect(screen.getByRole('radiogroup', { name: '主题' })).toBeTruthy();
    expect(screen.getByRole('tablist', { name: '界面语言' })).toBeTruthy();
  });

  it('D6: follows the system until the reader pins a theme, and remembers the choice', () => {
    render(<SettingsAppearancePage />);
    const group = screen.getByRole('radiogroup', { name: '主题' });
    expect(within(group).getByRole('radio', { name: '跟随系统' })).toHaveProperty('checked', true);
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);

    fireEvent.click(within(group).getByRole('radio', { name: '深色' }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(within(group).getByRole('radio', { name: '深色' })).toHaveProperty('checked', true);

    fireEvent.click(within(group).getByRole('radio', { name: '浅色' }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    fireEvent.click(within(group).getByRole('radio', { name: '跟随系统' }));
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it('D6: each preview is drawn by the theme it names', () => {
    render(<SettingsAppearancePage />);
    const themesIn = (option: string) =>
      [...screen.getByTestId(`theme-option-${option}`).querySelectorAll('[data-theme]')].map(
        (pane) => pane.getAttribute('data-theme'),
      );
    expect(themesIn('system')).toEqual(['light', 'dark']);
    expect(themesIn('light')).toEqual(['light']);
    expect(themesIn('dark')).toEqual(['dark']);
  });
});

describe('设置 · 安全', () => {
  it('opens the password form from its row, and closes it again', () => {
    render(<SettingsSecurityPage authMode="cookie" onLogout={vi.fn()} />);
    expect(screen.queryByLabelText(/当前密码/)).toBeNull();
    const open = screen.getByRole('button', { name: '修改密码' });
    expect(open.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(open);
    expect(screen.getByLabelText(/当前密码/)).toBeTruthy();
    const close = screen.getByRole('button', { name: '收起' });
    expect(close.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(close);
    expect(screen.queryByLabelText(/当前密码/)).toBeNull();
  });

  it('offers binding an API key only when the session can take it, and signs out of this browser', () => {
    const onLogout = vi.fn();
    render(<SettingsSecurityPage authMode="cookie" onLogout={onLogout} onBound={vi.fn()} />);
    expect(screen.getByTestId('settings-bind-api-key')).toBeTruthy();
    fireEvent.click(screen.getByTestId('settings-sign-out'));
    expect(onLogout).toHaveBeenCalledTimes(1);
    cleanup();
    render(<SettingsSecurityPage authMode="apiKey" onLogout={vi.fn()} />);
    expect(screen.queryByTestId('settings-sign-in')).toBeNull();
    expect(screen.getByTestId('settings-sign-out').textContent).toBe('清除密钥');
  });

  it('lists the Handles acting for the reader in this workspace', async () => {
    const http = scriptedHttp('member');
    render(<SettingsSecurityPage authMode="cookie" onLogout={vi.fn()} http={http} />);
    expect(await screen.findByTestId('settings-handles')).toBeTruthy();
    await waitFor(() => expect(http.calls).toContain('list_handles'));
  });
});

describe('设置 · 连接', () => {
  it('a member enters their own credential on each system this workspace enabled — and issues no Handle', async () => {
    const http = scriptedHttp('member', {
      list_available_gate_instances: () => ({
        items: [gate('g-1', 'GitLab', 'gk-1'), gate('g-2', '工单系统', null)],
      }),
    });
    render(<SettingsConnectionsPage http={http} />);
    const row = await screen.findByTestId('settings-system-g-1');
    expect(within(row).getByRole('button', { name: '录入我的凭证' })).toBeTruthy();
    // Not enabled in this workspace: nothing to enter a credential for here.
    expect(screen.queryByTestId('settings-system-g-2')).toBeNull();
    expect(screen.queryByTestId('settings-claude-code')).toBeNull();
    expect(http.calls).not.toContain('issue_handle');
    expect(screen.getByTestId('settings-workspace-context').textContent).toContain('Acme');
  });

  it('legacy 1025: a system on a shared platform credential, or a packaged gate’s, is not one to enter a credential for', async () => {
    const http = scriptedHttp('member', {
      list_available_gate_instances: () => ({
        items: [
          gate('g-1', 'GitLab', 'gk-1'),
          gate('g-2', '知识库', 'gk-2', 'enabled', 'shared'),
          gate('g-3', 'Docker', 'gk-3', 'enabled', null),
          gate('g-4', '旧知识库', 'gk-4', 'disabled', 'shared'),
        ],
      }),
    });
    render(<SettingsConnectionsPage http={http} />);
    const row = await screen.findByTestId('settings-system-g-1');
    // Legacy 1131: the page says the others run on a shared credential or the gate's own, as a
    // packaged gate (`credentialMode: null`) does.
    expect(document.body.textContent).toContain('有的用平台配置的共享凭证或门自己的凭证');
    expect(row.textContent).toContain('用你自己的账户执行');
    expect(within(row).getByRole('button', { name: '录入我的凭证' })).toBeTruthy();
    // Batch 14d: the others are listed, so nobody looks for them, and say there is nothing to do.
    const shared = screen.getByTestId('settings-system-g-2');
    expect(shared.textContent).toContain('用平台配置的共享凭证，不需要你录入');
    expect(screen.getByTestId('settings-system-g-3').textContent).toContain(
      '用门自己的凭证，不需要你录入',
    );
    expect(within(shared).queryByRole('button')).toBeNull();
    expect(screen.getByTestId('settings-system-g-4').textContent).toContain('平台已停用这个系统。');
    expect(screen.getAllByRole('button', { name: '录入我的凭证' })).toHaveLength(1);
  });

  it('legacy 1025: when every system here is on a shared credential it says there is nothing to enter', async () => {
    const http = scriptedHttp('member', {
      list_available_gate_instances: () => ({
        items: [
          gate('g-2', '知识库', 'gk-2', 'enabled', 'shared'),
          gate('g-3', 'Docker', 'gk-3', 'enabled', null),
          gate('g-4', '工单系统', null),
        ],
      }),
    });
    render(<SettingsConnectionsPage http={http} />);
    // Legacy 1131: a packaged gate runs on its own credential, not one the platform shares.
    expect((await screen.findByTestId('settings-system-g-3')).textContent).toContain(
      '门自己的凭证',
    );
    expect(screen.getByTestId('settings-system-g-2').textContent).toContain('共享凭证');
    // Not enabled in this workspace.
    expect(screen.queryByTestId('settings-system-g-4')).toBeNull();
    expect(screen.queryByTestId('settings-no-systems')).toBeNull();
    expect(screen.queryByRole('button', { name: '录入我的凭证' })).toBeNull();
  });

  it('batch 14d: the header says only what this reader finds on the page', async () => {
    render(<SettingsConnectionsPage http={scriptedHttp('member')} />);
    await screen.findByTestId('settings-no-systems');
    expect(screen.getByTestId('page-header-more').querySelector('summary')?.textContent).toContain(
      '你在各个系统上的账户。',
    );
    cleanup();
    render(<SettingsConnectionsPage http={scriptedHttp('owner')} />);
    await screen.findByTestId('settings-claude-code');
    expect(screen.getByTestId('page-header-more').querySelector('summary')?.textContent).toContain(
      '和给本机客户端用的凭证。',
    );
  });

  it('batch 14d: the workspace is a menu in the header, and picking another switches to it', async () => {
    const shell = actions({
      workspaces: [
        { id: 'ws-1', name: 'Acme', role: '所有者', current: true },
        { id: 'ws-2', name: '数据平台', role: '构建者', current: false },
      ],
    });
    render(
      <ShellActionsProvider value={shell}>
        <SettingsConnectionsPage http={scriptedHttp('owner')} />
      </ShellActionsProvider>,
    );
    const open = async () =>
      fireEvent.pointerDown(await screen.findByRole('button', { name: /^工作区：\s*Acme/ }), {
        button: 0,
      });
    await open();
    const here = await screen.findByRole('menuitemradio', { name: /Acme/ });
    expect(here.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(here);
    expect(shell.switchWorkspace).not.toHaveBeenCalled();
    await open();
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /数据平台.*构建者/ }));
    expect(shell.switchWorkspace).toHaveBeenCalledWith('ws-2');
    // The switch mounts the page anew: the keyboard is back on the menu's button, not at the top.
    cleanup();
    render(
      <ShellActionsProvider
        value={actions({
          workspaces: shell.workspaces.map((w) => ({ ...w, current: w.id === 'ws-2' })),
        })}
      >
        <SettingsConnectionsPage http={scriptedHttp('owner')} />
      </ShellActionsProvider>,
    );
    await waitFor(() =>
      expect(document.activeElement?.className).toContain('settings-workspace-switch'),
    );
  });

  it('a system the platform turned off says so and offers no entry', async () => {
    const http = scriptedHttp('member', {
      list_available_gate_instances: () => ({ items: [gate('g-1', 'GitLab', 'gk-1', 'disabled')] }),
    });
    render(<SettingsConnectionsPage http={http} />);
    const row = await screen.findByTestId('settings-system-g-1');
    expect(row.textContent).toContain('平台已停用这个系统');
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('with no system enabled here it says so; an owner also gets 签发凭证', async () => {
    const http = scriptedHttp('owner');
    render(<SettingsConnectionsPage http={http} />);
    expect(await screen.findByTestId('settings-no-systems')).toBeTruthy();
    expect(await screen.findByTestId('settings-claude-code')).toBeTruthy();
  });

  it('a refused read shows the error with a retry', async () => {
    const http = scriptedHttp('member', {
      list_available_gate_instances: () => {
        throw new HttpError('capability_error', 'boom', 'internal');
      },
    });
    render(<SettingsConnectionsPage http={http} />);
    expect(await screen.findByRole('button', { name: /重试/ })).toBeTruthy();
  });
});
