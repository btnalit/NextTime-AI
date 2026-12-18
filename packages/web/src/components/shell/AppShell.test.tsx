// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { WireUser } from '../../lib/auth-api.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { HttpClient, HttpError } from '../../lib/http-client.js';
import { LangProvider } from '../../lib/i18n.js';
import { rememberWorkspace } from '../../lib/recent-workspaces.js';
import { resetThemeForTests } from '../../lib/theme.js';
// `App` mounts `components/ui/Toast`'s provider, not this one: what the reader sees of the shell's
// toasts is pinned through `App` itself (`App.test.tsx`, external review 2026-12-05 X1).
import { ToastProvider } from '../kit/toast.js';
import { AppShell, type AppShellProps } from './AppShell.js';

afterEach(cleanup);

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

function workspace(role: string) {
  return {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 1,
    caller: { id: 'p-1', role, displayName: 'Alice (principal)', kind: 'human' },
  };
}

const ADMIN: WireUser = {
  id: 'u-1',
  login: 'admin',
  displayName: 'Platform Admin',
  platformRole: 'admin',
  mustChangePassword: false,
};

/** The three reads the shell makes for every session, scripted to a plain owner. */
function baseHandlers(role = 'owner') {
  return {
    get_workspace: () => workspace(role),
    list_pending: () => ({ items: [{ id: 'ar-1' }, { id: 'ar-2' }] }),
    platform_overview: () => ({ version: { kernel: '0.13.2 (0fa5a1e)' } }),
  };
}

function renderShell(http: CapabilityCaller, overrides: Partial<AppShellProps> = {}) {
  return render(
    <PermissionsProvider>
      <AppShell
        active="chats"
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        authMode="cookie"
        onLogout={vi.fn()}
        selectedWorkspaceId="ws-1"
        {...overrides}
      >
        <div data-testid="page-body">page</div>
      </AppShell>
    </PermissionsProvider>,
  );
}

/** C22 (docs/console-completion-plan.md §2b, §5.9 "壳与导航"): the shell wires the sidebar's
 *  groups (console redesign batch 1: 工作 / 审批 / 能力 / 管理 / 我的, the platform in its own
 *  shell), the footer version / user, and the pending badge from its own reads. */
describe('AppShell', () => {
  it('admin cookie session: the workspace groups here, the platform pages in their own shell', async () => {
    const http = scriptedHttp(baseHandlers());
    const view = renderShell(http, { platformRole: 'admin', user: ADMIN });

    expect(screen.getByTestId('page-body')).toBeTruthy();
    expect(screen.getByTestId('nav-section-work')).toBeTruthy();
    expect(screen.getByTestId('nav-section-capability')).toBeTruthy();
    expect(screen.getByTestId('nav-section-manage')).toBeTruthy();
    // D1: no platform page in the workspace console — the user menu leads there.
    expect(screen.queryByTestId('nav-platformWorkspaces')).toBeNull();

    const version = await screen.findByTestId('kernel-version');
    expect(version.textContent).toBe('0.13.2 (0fa5a1e)');
    expect(http.calls.some((call) => call.name === 'platform_overview')).toBe(true);

    // The cookie user wins over the principal's display name.
    const user = screen.getByTestId('current-user');
    expect(user.textContent).toContain('Platform Admin');
    expect(
      screen.getByRole('button', { name: /^账户菜单：Platform Admin · / }).getAttribute('title'),
    ).toBe('Platform Admin (admin)');

    // The workspace name and the authoritative role badge come from get_workspace.
    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    // S8 W1-A10: the role StatusChip is bilingual now; default zh-CN renders '所有者'.
    expect(screen.getByTestId('role-badge').textContent).toContain('所有者');
    // Pending badge from list_pending.
    await waitFor(() =>
      expect(within(screen.getByTestId('nav-approvals')).getByText('2')).toBeTruthy(),
    );

    // A platform page: the platform shell, its groups, and the way back.
    view.rerender(
      <PermissionsProvider>
        <AppShell
          active="platformWorkspaces"
          http={http}
          pushes={SILENT_PUSH_SOURCE}
          authMode="cookie"
          onLogout={vi.fn()}
          selectedWorkspaceId="ws-1"
          platformRole="admin"
          user={ADMIN}
        >
          <div data-testid="page-body">page</div>
        </AppShell>
      </PermissionsProvider>,
    );
    expect(screen.getByTestId('sidebar-platform-block')).toBeTruthy();
    expect(screen.getByTestId('nav-section-tenants')).toBeTruthy();
    expect(screen.getByTestId('nav-platformWorkspaces').getAttribute('aria-current')).toBe('page');
    expect(screen.queryByTestId('nav-chats')).toBeNull();
    expect(screen.getByTestId('nav-back-to-workspace')).toBeTruthy();
  });

  it('non-admin user: no platform shell, no 平台管理', async () => {
    const http = scriptedHttp(baseHandlers('operator'));
    renderShell(http, {
      platformRole: 'user',
      user: { ...ADMIN, login: 'bob', displayName: 'Bob', platformRole: 'user' },
    });
    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    expect(screen.queryByTestId('sidebar-platform-block')).toBeNull();
    expect(screen.queryByTestId('nav-platformOverview')).toBeNull();
    expect(screen.getByTestId('nav-section-manage')).toBeTruthy();
    expect(screen.queryByTestId('kernel-version')).toBeNull();
    expect(http.calls.some((call) => call.name === 'platform_overview')).toBe(false);
    expect(screen.getByTestId('current-user').textContent).toContain('Bob');
  });

  it('proven member: no 能力, no 管理', async () => {
    const http = scriptedHttp(baseHandlers('member'));
    renderShell(http, { platformRole: 'user' });
    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    expect(screen.queryByTestId('nav-section-capability')).toBeNull();
    expect(screen.queryByTestId('nav-section-manage')).toBeNull();
    expect(screen.getByTestId('nav-section-work')).toBeTruthy();
  });

  it('apiKey session: the footer falls back to the caller principal name and offers 清除密钥', async () => {
    const http = scriptedHttp(baseHandlers());
    renderShell(http, { authMode: 'apiKey', selectedWorkspaceId: undefined });
    const user = await screen.findByTestId('current-user');
    expect(user.textContent).toContain('Alice (principal)');
    const trigger = screen.getByRole('button', { name: /^账户菜单：Alice \(principal\) · / });
    expect(trigger.getAttribute('title')).toBe('Alice (principal)');
    fireEvent.pointerDown(trigger, { button: 0 });
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '清除密钥' })).toBeTruthy();
    // apiKey always has a workspace in scope: 管理 shows for an owner.
    expect(screen.getByTestId('nav-section-manage')).toBeTruthy();
  });

  it('a failed platform_overview read leaves the footer without a version line', async () => {
    const http = scriptedHttp({
      ...baseHandlers(),
      platform_overview: () =>
        Promise.reject(new HttpError('capability_error', 'not permitted', 'forbidden')),
    });
    renderShell(http, { platformRole: 'admin', user: ADMIN });
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'platform_overview')).toBe(true),
    );
    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    expect(screen.queryByTestId('kernel-version')).toBeNull();
  });

  /** S8 W1-A3 (audit S2): ≤960px `useNarrowViewport` reports `true` and `AppShell` swaps
   *  `Sidebar` for `MobileTopBar` + `NavDrawer`. `window.matchMedia` does not exist in jsdom by
   *  default (`useNarrowViewport`'s own doc comment) — stub it to force the narrow branch. */
  describe('narrow viewport (S8 W1-A3, audit S2)', () => {
    const originalMatchMedia = window.matchMedia;

    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    function stubNarrow(): void {
      window.matchMedia = ((query: string) => ({
        matches: query.includes('960'),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia;
    }

    it('renders MobileTopBar (not the wide aside) and opens the drawer from nav-open', async () => {
      stubNarrow();
      const http = scriptedHttp(baseHandlers());
      renderShell(http);
      // MobileTopBar's identity line combines product/workspace/role into one text node
      // ("NextTime AI · Acme · 所有者") — a regex matches the substring where an exact string
      // wouldn't (the wide Sidebar's `.sidebar-workspace-name` span, by contrast, holds only the
      // name).
      await waitFor(() => expect(screen.getByText(/Acme/)).toBeTruthy());

      expect(document.querySelector('aside.sidebar')).toBeNull();
      expect(screen.queryByTestId('nav-section-work')).toBeNull();
      const opener = screen.getByTestId('nav-open');
      expect(opener).toBeTruthy();
      expect(screen.getByText('对话')).toBeTruthy(); // pageTitle for active="chats"
      // S8 W1-A3 follow-up (audit S2, journey ③ narrow-screen fix): ws-status must stay visible
      // at this width even though the sidebar that used to carry it is gone — SILENT_PUSH_SOURCE
      // (this test's PushSource) reports 'closed', i.e. `data-status="closed"` (S8 W3 F1: the
      // visible text is now bilingual via `t()`, so the attribute is the stable selector).
      expect(screen.getByTestId('ws-status').getAttribute('data-status')).toBe('closed');

      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(opener);
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByTestId('nav-chats')).toBeTruthy();
      expect(within(dialog).getByTestId('nav-section-work')).toBeTruthy();
      // Still exactly one — the drawer's own connection line renders (visually complete) but
      // does not carry the testid a second time (NavDrawer's `wsStatusTestId={false}`).
      expect(screen.getAllByTestId('ws-status')).toHaveLength(1);
    });

    // Legacy 611 / 572: the top bar's page title is the nav's own name, in the console's language.
    it('titles the page in English in the English console', async () => {
      stubNarrow();
      localStorage.setItem('nexttime.lang', 'en');
      try {
        const http = scriptedHttp(baseHandlers());
        render(
          <LangProvider>
            <PermissionsProvider>
              <AppShell
                active="approvals"
                http={http}
                pushes={SILENT_PUSH_SOURCE}
                authMode="cookie"
                onLogout={vi.fn()}
                selectedWorkspaceId="ws-1"
              >
                <div data-testid="page-body">page</div>
              </AppShell>
            </PermissionsProvider>
          </LangProvider>,
        );
        await waitFor(() => expect(screen.getByText(/Acme/)).toBeTruthy());
        expect(document.querySelector('.mobile-topbar-title')?.textContent).toBe('Approvals');
      } finally {
        localStorage.removeItem('nexttime.lang');
      }
    });

    it("closes the drawer on a click on the current page's own nav link (no route change)", async () => {
      stubNarrow();
      const http = scriptedHttp(baseHandlers());
      renderShell(http);
      await waitFor(() => expect(screen.getByText(/Acme/)).toBeTruthy());
      fireEvent.click(screen.getByTestId('nav-open'));
      const dialog = await screen.findByRole('dialog');
      // active="chats": the link points at the page already shown, so `active` never changes.
      fireEvent.click(within(dialog).getByTestId('nav-chats'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('closes the drawer when `active` changes (a simulated navigation)', async () => {
      stubNarrow();
      const http = scriptedHttp(baseHandlers());
      const { rerender } = renderShell(http);
      await waitFor(() => expect(screen.getByText(/Acme/)).toBeTruthy());
      fireEvent.click(screen.getByTestId('nav-open'));
      await screen.findByRole('dialog');

      rerender(
        <PermissionsProvider>
          <AppShell
            active="tasks"
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            authMode="cookie"
            onLogout={vi.fn()}
            selectedWorkspaceId="ws-1"
          >
            <div data-testid="page-body">page</div>
          </AppShell>
        </PermissionsProvider>,
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });
  });
});

describe('AppShell follows a role change without a reload (#541 review M2)', () => {
  it('a member promoted to builder gets 能力 as soon as any get_workspace read sees it', async () => {
    let role = 'member';
    const fetchImpl = vi.fn(async (url: string) => {
      const name = url.replace('/api/cap/', '');
      const result =
        name === 'get_workspace'
          ? workspace(role)
          : name === 'platform_overview'
            ? { version: { kernel: '1' } }
            : { items: [] };
      return new Response(JSON.stringify({ ok: true, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const http = new HttpClient({
      auth: { kind: 'apiKey', apiKey: 'sk-test' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      roleGate: true,
    });
    renderShell(http, { authMode: 'apiKey' });
    // Legacy sweep (console batch, 2026-10-16): the tooltip names the role in words (zh by
    // default); the raw role is on `data-role`.
    await waitFor(() =>
      expect(screen.getByTestId('role-badge').getAttribute('data-role')).toBe('member'),
    );
    expect(screen.getByTestId('role-badge').getAttribute('title')).toBe('角色：成员');
    expect(screen.queryByTestId('nav-section-capability')).toBeNull();

    role = 'builder';
    // Some page's own read (or the request layer's re-read) — not the shell's.
    await http.call('get_workspace', {});
    await waitFor(() => expect(screen.getByTestId('nav-section-capability')).toBeTruthy());
    expect(screen.getByTestId('role-badge').getAttribute('data-role')).toBe('builder');
    expect(screen.getByTestId('role-badge').getAttribute('title')).toBe('角色：构建者');
    expect(screen.getByTestId('nav-catalog')).toBeTruthy();
    // 成员与授权 reads list_principals: still not a builder's page.
    expect(screen.queryByTestId('nav-members')).toBeNull();
  });
});

// Legacy 658 (#501 P3-1 on #1023): an API-key session keeps only its own chat drafts on this tab.
describe('AppShell: drafts another principal left on this tab', () => {
  const DRAFTS = { 'p-1/chat-a': 'mine', 'p-9/chat-b': 'the last person’s' };

  afterEach(() => sessionStorage.clear());

  it('an API-key session drops them once it knows who it is', async () => {
    sessionStorage.setItem('nexttime.drafts', JSON.stringify(DRAFTS));
    renderShell(scriptedHttp(baseHandlers()), { authMode: 'apiKey' });
    await waitFor(() =>
      expect(JSON.parse(sessionStorage.getItem('nexttime.drafts') ?? '{}')).toEqual({
        'p-1/chat-a': 'mine',
      }),
    );
  });

  it('a cookie session leaves that to sign-in, which knows all its memberships', async () => {
    sessionStorage.setItem('nexttime.drafts', JSON.stringify(DRAFTS));
    const http = scriptedHttp(baseHandlers());
    renderShell(http);
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'get_workspace')).toBe(true),
    );
    expect(JSON.parse(sessionStorage.getItem('nexttime.drafts') ?? '{}')).toEqual(DRAFTS);
  });
});

/** Console redesign batch 1b: the header's 新对话 and 搜索, the ⌘K palette, the single keys and
 *  the user menu's 切换工作区…. */
describe('AppShell shell commands', () => {
  afterEach(() => {
    window.location.hash = '';
    window.localStorage.clear();
    resetThemeForTests();
  });

  function chatClient() {
    return scriptedHttp({
      new_chat: () => ({ id: 'c-7' }),
      list_chats: () => ({
        items: [
          { id: 'c-1', title: '周报', lastActivityAt: '2026-12-01T00:00:00Z', archivedAt: null },
        ],
      }),
    });
  }

  it('⌘K opens the palette with the pages this reader can open; Enter goes there', async () => {
    renderShell(scriptedHttp(baseHandlers('member')), { chatClient: chatClient() });
    await waitFor(() =>
      expect(screen.getByTestId('role-badge').getAttribute('data-role')).toBe('member'),
    );
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = await screen.findByTestId('command-palette');
    const box = within(palette).getByRole('combobox');
    // A member opens neither 成员与授权 nor 审计 (D9): not offered.
    expect(within(palette).queryByRole('option', { name: /成员与授权/ })).toBeNull();
    expect(within(palette).queryByRole('option', { name: /审计/ })).toBeNull();
    expect(await within(palette).findByRole('option', { name: /周报/ })).toBeTruthy();
    fireEvent.change(box, { target: { value: '目标' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(window.location.hash).toBe('#/work/goals'));
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });

  it('D6: the palette offers the two themes the reader is not on, and switching one pins it', async () => {
    renderShell(scriptedHttp(baseHandlers()), { chatClient: chatClient() });
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = await screen.findByTestId('command-palette');
    expect(within(palette).queryByRole('option', { name: /主题跟随系统/ })).toBeNull();
    expect(within(palette).getByRole('option', { name: /浅色主题/ })).toBeTruthy();
    fireEvent.click(within(palette).getByRole('option', { name: /深色主题/ }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const again = await screen.findByTestId('command-palette');
    expect(within(again).queryByRole('option', { name: /深色主题/ })).toBeNull();
    fireEvent.click(within(again).getByRole('option', { name: /主题跟随系统/ }));
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });

  it('新对话 in the header and the N key start a chat and open it; N in a field types', async () => {
    const chats = chatClient();
    renderShell(scriptedHttp(baseHandlers()), { chatClient: chats });
    fireEvent.click(await screen.findByTestId('sidebar-new-chat'));
    await waitFor(() => expect(window.location.hash).toBe('#/work/chats/c-7'));
    window.location.hash = '';

    const field = document.createElement('input');
    document.body.append(field);
    fireEvent.keyDown(field, { key: 'n' });
    expect(chats.calls.filter((c) => c.name === 'new_chat')).toHaveLength(1);
    field.remove();

    fireEvent.keyDown(document.body, { key: 'n' });
    await waitFor(() => expect(chats.calls.filter((c) => c.name === 'new_chat')).toHaveLength(2));
  });

  it('? lists the shortcuts; turned off there, N and ? do nothing', async () => {
    const chats = chatClient();
    renderShell(scriptedHttp(baseHandlers()), { chatClient: chats });
    fireEvent.keyDown(document.body, { key: '?', shiftKey: true });
    const dialog = await screen.findByTestId('shortcuts-dialog');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /单键快捷键/ }));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('shortcuts-dialog')).toBeNull());
    fireEvent.keyDown(document.body, { key: 'n' });
    fireEvent.keyDown(document.body, { key: '?', shiftKey: true });
    expect(chats.calls.filter((c) => c.name === 'new_chat')).toHaveLength(0);
    expect(screen.queryByTestId('shortcuts-dialog')).toBeNull();
    expect(screen.getByTestId('sidebar-new-chat').textContent).not.toContain('N');
  });

  it('切换工作区… lists the reader’s workspaces; choosing one switches to it', async () => {
    const onSwitchWorkspace = vi.fn();
    renderShell(scriptedHttp(baseHandlers()), {
      chatClient: chatClient(),
      user: { ...ADMIN, platformRole: 'user', displayName: 'Ada' },
      onSwitchWorkspace,
      memberships: [
        {
          workspaceId: 'ws-1',
          workspaceName: '运维中心',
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
      ],
    });
    fireEvent.pointerDown(screen.getByRole('button', { name: /^账户菜单/ }), { button: 0 });
    fireEvent.click(await screen.findByRole('menuitem', { name: '切换工作区…' }));
    const palette = await screen.findByTestId('command-palette');
    const listed = within(palette).getAllByRole('option');
    expect(listed.map((o) => o.textContent)).toEqual(['运维中心所有者当前', '数据平台构建者']);
    fireEvent.click(listed[1] as HTMLElement);
    // A builder opens 对话 too: the switch keeps the reader there.
    expect(onSwitchWorkspace).toHaveBeenCalledWith('ws-2', '#/work/chats');
  });

  it('legacy 1024: 切换工作区… orders by the signed-in user’s own recent workspaces, never the last user’s on this browser', async () => {
    const memberships = [
      {
        workspaceId: 'ws-1',
        workspaceName: '运维中心',
        workspacePurpose: 'standard' as const,
        principalId: 'p-1',
        role: 'owner',
      },
      {
        workspaceId: 'ws-2',
        workspaceName: '数据平台',
        workspacePurpose: 'standard' as const,
        principalId: 'p-2',
        role: 'builder',
      },
      {
        workspaceId: 'ws-3',
        workspaceName: '安全审计',
        workspacePurpose: 'standard' as const,
        principalId: 'p-3',
        role: 'member',
      },
    ];
    const listed = async (user: WireUser) => {
      const view = renderShell(scriptedHttp(baseHandlers()), {
        chatClient: chatClient(),
        user,
        onSwitchWorkspace: vi.fn(),
        memberships,
      });
      fireEvent.pointerDown(screen.getByRole('button', { name: /^账户菜单/ }), { button: 0 });
      fireEvent.click(await screen.findByRole('menuitem', { name: '切换工作区…' }));
      const palette = await screen.findByTestId('command-palette');
      const names = within(palette)
        .getAllByRole('option')
        .map((option) => /^(运维中心|数据平台|安全审计)/.exec(option.textContent ?? '')?.[1]);
      view.unmount();
      return names;
    };
    const ada = { ...ADMIN, platformRole: 'user' as const, displayName: 'Ada' };
    // Ada was in 数据平台, then 安全审计; she is in 运维中心 now.
    rememberWorkspace(ada.id, 'ws-2');
    rememberWorkspace(ada.id, 'ws-3');
    expect(await listed(ada)).toEqual(['运维中心', '安全审计', '数据平台']);
    // Bob on the same browser, with the same three: their own order, nothing of Ada's.
    const bob = { ...ada, id: 'u-bob', login: 'bob', displayName: 'Bob' };
    expect(await listed(bob)).toEqual(['运维中心', '数据平台', '安全审计']);
    expect(window.localStorage.getItem('nexttime.workspaces.recent')).toBe(
      JSON.stringify({ user: 'u-bob', workspaces: ['ws-1'] }),
    );
  });

  it('a page the reader’s role there cannot open: the switch lands on 今天 and says why', async () => {
    const onSwitchWorkspace = vi.fn();
    const memberships = [
      {
        workspaceId: 'ws-1',
        workspaceName: '运维中心',
        workspacePurpose: 'standard' as const,
        principalId: 'p-1',
        role: 'owner',
      },
      {
        workspaceId: 'ws-2',
        workspaceName: '数据平台',
        workspacePurpose: 'standard' as const,
        principalId: 'p-2',
        role: 'member',
      },
    ];
    const props = {
      active: 'members' as const,
      chatClient: chatClient(),
      user: { ...ADMIN, platformRole: 'user' as const, displayName: 'Ada' },
      onSwitchWorkspace,
      memberships,
    };
    const http = scriptedHttp({ ...baseHandlers(), list_principals: () => ({ items: [] }) });
    const view = render(
      <ToastProvider>
        <PermissionsProvider>
          <AppShell
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            authMode="cookie"
            onLogout={vi.fn()}
            selectedWorkspaceId="ws-1"
            {...props}
          >
            <div />
          </AppShell>
        </PermissionsProvider>
      </ToastProvider>,
    );
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const palette = await screen.findByTestId('command-palette');
    fireEvent.click(within(palette).getByRole('option', { name: /数据平台/ }));
    expect(onSwitchWorkspace).toHaveBeenCalledWith('ws-2', '#/work/today');
    view.rerender(
      <ToastProvider>
        <PermissionsProvider>
          <AppShell
            http={http}
            pushes={SILENT_PUSH_SOURCE}
            authMode="cookie"
            onLogout={vi.fn()}
            selectedWorkspaceId="ws-2"
            {...props}
          >
            <div />
          </AppShell>
        </PermissionsProvider>
      </ToastProvider>,
    );
    expect(
      await screen.findByText('你在「数据平台」里打不开「成员与授权」，已回到今天'),
    ).toBeTruthy();
  });
});

describe('AppShell: the sidebar collapses to its icon rail (batch 6, D8)', () => {
  const originalMatchMedia = window.matchMedia;
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    window.localStorage.clear();
  });

  function stubWidth(maxWidthsThatMatch: readonly number[]): void {
    window.matchMedia = ((query: string) => ({
      matches: maxWidthsThatMatch.some((px) => query === `(max-width: ${px}px)`),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
  }

  it('the toggle and ⌘\\ collapse and expand it, and the choice survives a remount', async () => {
    const view = renderShell(scriptedHttp(baseHandlers()));
    const shell = view.container.querySelector('.shell') as HTMLElement;
    expect(shell.hasAttribute('data-rail')).toBe(false);

    fireEvent.click(await screen.findByRole('button', { name: '收起侧栏' }));
    expect(shell.hasAttribute('data-rail')).toBe(true);
    expect(view.container.querySelector('.sidebar')?.hasAttribute('data-rail')).toBe(true);
    expect(screen.getByRole('button', { name: '展开侧栏' })).toBeTruthy();
    // On the rail every nav item keeps its name.
    expect(screen.getByRole('link', { name: /对话/ })).toBeTruthy();

    fireEvent.keyDown(window, { key: '\\', ctrlKey: true });
    expect(shell.hasAttribute('data-rail')).toBe(false);
    fireEvent.keyDown(window, { key: '\\', metaKey: true });
    expect(shell.hasAttribute('data-rail')).toBe(true);

    view.unmount();
    const again = renderShell(scriptedHttp(baseHandlers()));
    expect(again.container.querySelector('.shell')?.hasAttribute('data-rail')).toBe(true);
    expect(await screen.findByRole('button', { name: '展开侧栏' })).toBeTruthy();
  });

  it('(960px, 1100px] is always the rail: no toggle, and ⌘\\ does nothing', async () => {
    stubWidth([1100]);
    const view = renderShell(scriptedHttp(baseHandlers()));
    const shell = view.container.querySelector('.shell') as HTMLElement;
    expect(shell.hasAttribute('data-rail')).toBe(true);
    await screen.findByRole('link', { name: /对话/ });
    expect(screen.queryByRole('button', { name: /侧栏/ })).toBeNull();
    fireEvent.keyDown(window, { key: '\\', ctrlKey: true });
    expect(shell.hasAttribute('data-rail')).toBe(true);
  });

  it('≤960px has the drawer, not the rail', () => {
    stubWidth([960, 1100]);
    window.localStorage.setItem('nexttime.sidebar.collapsed', '1');
    const view = renderShell(scriptedHttp(baseHandlers()));
    expect(view.container.querySelector('.shell')?.hasAttribute('data-rail')).toBe(false);
    expect(view.container.querySelector('.sidebar')).toBeNull();
  });
});
