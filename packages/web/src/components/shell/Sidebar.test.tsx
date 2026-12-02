// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { WireMembership } from '../../lib/auth-api.js';
import { LangProvider, useLang } from '../../lib/i18n.js';
import type { WorkspaceRole } from '../../lib/role.js';
import { MobileTopBar, NavDrawer, Sidebar } from './Sidebar.js';

afterEach(cleanup);

const INFERRED_UNKNOWN: WorkspaceRole = { kind: 'inferred', role: 'unknown' };
const INFERRED_OWNER: WorkspaceRole = { kind: 'inferred', role: 'owner' };
const INFERRED_OPERATOR_PLUS: WorkspaceRole = { kind: 'inferred', role: 'operator+' };
const INFERRED_MEMBER: WorkspaceRole = { kind: 'inferred', role: 'member' };
const KNOWN_OWNER: WorkspaceRole = { kind: 'known', role: 'owner' };
const KNOWN_MEMBER: WorkspaceRole = { kind: 'known', role: 'member' };

/** The footer's identity row opens the user menu. `DropdownMenuTrigger` opens on `onPointerDown`,
 *  not `onClick` (the Radix primitive's own handler; `kit/dropdown-menu.test.tsx`). */
function openUserMenu(name?: string): void {
  fireEvent.pointerDown(
    screen.getByRole('button', { name: name === undefined ? '账户菜单' : `账户菜单：${name}` }),
    { button: 0 },
  );
}

describe('Sidebar', () => {
  it('S11 AA4e: 能力目录 carries how many admin proposals wait for the owner, none when there are none', () => {
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        adminProposalCount={3}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    const badge = screen.getByTestId('nav-catalog-badge');
    expect(badge.textContent).toBe('3');
    expect(badge.getAttribute('aria-label')).toBe('3 份管理员提案等你处理');
    expect(badge.getAttribute('title')).toBe('3 份管理员提案等你处理');
    expect(screen.getByTestId('nav-catalog').contains(badge)).toBe(true);
    cleanup();
    for (const adminProposalCount of [0, null]) {
      render(
        <Sidebar
          active="chats"
          pendingCount={null}
          adminProposalCount={adminProposalCount}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="apiKey"
          onLogout={vi.fn()}
        />,
      );
      expect(screen.queryByTestId('nav-catalog-badge')).toBeNull();
      cleanup();
    }
  });

  it('#541 acceptance: hides a 治理 page the known role cannot load at all (审计 for an operator)', () => {
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={{ kind: 'known', role: 'operator' }}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('nav-audit')).toBeNull();
    expect(screen.getByTestId('nav-members')).toBeTruthy();
    expect(screen.getByTestId('nav-systems')).toBeTruthy();
    cleanup();
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={{ kind: 'known', role: 'auditor' }}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    expect(screen.getByTestId('nav-audit')).toBeTruthy();
    expect(screen.queryByTestId('nav-members')).toBeNull();
  });

  it('#541 acceptance P2: 待我审批 shows only for a role that reads the queue (operator, owner)', () => {
    for (const [role, shown] of [
      ['owner', true],
      ['operator', true],
      ['builder', false],
      ['member', false],
      ['auditor', false],
    ] as const) {
      render(
        <Sidebar
          active="chats"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={{ kind: 'known', role }}
          authMode="apiKey"
          onLogout={vi.fn()}
        />,
      );
      expect(screen.queryByTestId('nav-approvals') !== null, role).toBe(shown);
      expect(screen.getByTestId('nav-chats')).toBeTruthy();
      cleanup();
    }
  });

  it('shows 治理', () => {
    for (const role of [INFERRED_UNKNOWN, INFERRED_OWNER, INFERRED_OPERATOR_PLUS, KNOWN_OWNER]) {
      const { unmount } = render(
        <Sidebar
          active="chats"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={role}
          authMode="apiKey"
          onLogout={vi.fn()}
        />,
      );
      expect(screen.getByTestId('nav-members')).toBeTruthy();
      expect(screen.getByTestId('nav-audit')).toBeTruthy();
      const explorerLink = screen.getByTestId('nav-explorer');
      expect(explorerLink.getAttribute('href')).toBe('/explorer/');
      // Legacy 612: the label says what it opens.
      expect(explorerLink.textContent).toMatch(/^打开 Explorer$/);
      expect(explorerLink.getAttribute('target')).toBe('_blank');
      unmount();
    }

    for (const role of [INFERRED_MEMBER, KNOWN_MEMBER]) {
      const { unmount } = render(
        <Sidebar
          active="chats"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={role}
          authMode="apiKey"
          onLogout={vi.fn()}
        />,
      );
      expect(screen.queryByTestId('nav-members')).toBeNull();
      expect(screen.queryByTestId('nav-audit')).toBeNull();
      expect(screen.queryByTestId('nav-explorer')).toBeNull();
      // 对话 is always visible; 我的智能体 and 我的账户 are in 设置 since batch 2.
      expect(screen.getByTestId('nav-chats')).toBeTruthy();
      expect(screen.queryByTestId('nav-agent')).toBeNull();
      expect(screen.queryByTestId('nav-account')).toBeNull();
      unmount();
    }
  });

  it('S6-C / S6-D: 图谱 is always in 工作; the third-party Explorer link hides once the probe says the bundle is not built', () => {
    const { unmount } = render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="apiKey"
        onLogout={vi.fn()}
        explorerAvailable={false}
      />,
    );
    expect(screen.getByTestId('nav-graph').getAttribute('href')).toBe('#/work/graph');
    expect(screen.queryByTestId('nav-explorer')).toBeNull();
    unmount();
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="apiKey"
        onLogout={vi.fn()}
        explorerAvailable={null}
      />,
    );
    // Still probing → shown (fail open, same as `true`).
    expect(screen.getByTestId('nav-explorer').getAttribute('href')).toBe('/explorer/');
  });

  it('hides 能力 and 管理 when no workspace is in scope', () => {
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="cookie"
        onLogout={vi.fn()}
        selectedWorkspaceId={undefined}
      />,
    );
    expect(screen.queryByTestId('nav-members')).toBeNull();
    expect(screen.queryByTestId('nav-audit')).toBeNull();
    expect(screen.queryByTestId('nav-explorer')).toBeNull();
    // A group renders only when something under it applies (D9: what a person cannot use is not
    // shown at all).
    expect(screen.queryByTestId('nav-section-capability')).toBeNull();
    expect(screen.queryByTestId('nav-section-manage')).toBeNull();
    expect(screen.queryByTestId('nav-platformWorkspaces')).toBeNull();
    expect(screen.getByTestId('nav-section-work')).toBeTruthy();
  });

  it('groups the workspace console by what a person is doing: 今天 and 对话, then 工作 / 审批 / 能力 / 管理 (refactor plan §4.2, D7)', () => {
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    const groups = Array.from(document.querySelectorAll('.nav-section'));
    expect(groups.map((group) => group.getAttribute('data-testid'))).toEqual([
      'nav-section-home',
      'nav-section-work',
      'nav-section-approve',
      'nav-section-capability',
      'nav-section-manage',
    ]);
    expect(groups.map((group) => group.querySelector('.nav-section-title')?.textContent)).toEqual([
      undefined,
      '工作',
      '审批',
      '能力',
      '管理',
    ]);
    const linksIn = (testId: string) =>
      Array.from(screen.getByTestId(testId).querySelectorAll('a')).map((a) =>
        a.getAttribute('data-testid'),
      );
    expect(linksIn('nav-section-home')).toEqual(['nav-today', 'nav-chats']);
    expect(linksIn('nav-section-work')).toEqual([
      'nav-goals',
      'nav-tasks',
      'nav-graph',
      'nav-explorer',
    ]);
    expect(linksIn('nav-section-capability')).toEqual(['nav-catalog', 'nav-evaluation']);
    expect(linksIn('nav-section-manage')).toEqual([
      'nav-members',
      'nav-systems',
      'nav-models',
      'nav-audit',
    ]);
    // One shell per scope (D1): no 「本工作区」 scope note next to a title any more.
    expect(screen.queryByText('本工作区')).toBeNull();
  });

  it('D9: a group a role cannot use is not rendered at all — 审批 for a builder, 管理 for a member', () => {
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={{ kind: 'known', role: 'builder' }}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('nav-section-approve')).toBeNull();
    expect(screen.getByTestId('nav-section-work')).toBeTruthy();
    cleanup();
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_MEMBER}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('nav-section-approve')).toBeNull();
    expect(screen.queryByTestId('nav-section-capability')).toBeNull();
    expect(screen.queryByTestId('nav-section-manage')).toBeNull();
    expect(screen.getByTestId('nav-section-home')).toBeTruthy();
  });

  it('D1: a platform admin reaches 平台管理 from the user menu; the workspace console lists no platform page', async () => {
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="cookie"
        onLogout={vi.fn()}
        selectedWorkspaceId="ws-1"
        platformRole="admin"
        currentUser={{ displayName: 'Ada', login: 'ada' }}
      />,
    );
    expect(screen.queryByTestId('nav-platformOverview')).toBeNull();
    expect(screen.queryByTestId('sidebar-platform-block')).toBeNull();
    expect(screen.queryByTestId('nav-back-to-workspace')).toBeNull();
    openUserMenu('Ada');
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '平台管理' }).getAttribute('href')).toBe(
      '#/platform/overview',
    );
    expect(within(menu).queryByRole('menuitem', { name: '返回工作区' })).toBeNull();
  });

  it('batch 2 (§4.3): a settings page opens 设置 — its five groups, the workspace it is about, and a way back', () => {
    render(
      <Sidebar
        active="security"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="cookie"
        onLogout={vi.fn()}
        selectedWorkspaceId="ws-1"
        currentUser={{ displayName: 'Ada', login: 'ada' }}
        settingsReturn="#/govern/members"
      />,
    );
    expect(screen.getByTestId('sidebar-settings-block').textContent).toBe('设置Acme');
    expect(screen.queryByTestId('workspace-switcher')).toBeNull();
    // 设置 is a focus mode: no 新对话 / 搜索 / bell row, no workspace page.
    expect(screen.queryByTestId('sidebar-search')).toBeNull();
    expect(screen.queryByTestId('nav-chats')).toBeNull();
    const links = Array.from(
      screen.getByRole('navigation', { name: 'Sections' }).querySelectorAll('a'),
    ).map((a) => a.getAttribute('data-testid'));
    expect(links).toEqual([
      'nav-back-from-settings',
      'nav-account',
      'nav-appearance',
      'nav-agent',
      'nav-connections',
      'nav-security',
    ]);
    const back = screen.getByTestId('nav-back-from-settings');
    expect(back.getAttribute('href')).toBe('#/govern/members');
    expect(back.textContent).toBe('返回工作区');
    expect(screen.getByTestId('nav-security').getAttribute('aria-current')).toBe('page');
  });

  it('batch 2 (D9): 设置 offers 我的智能体 and 连接 only with a workspace, and 连接 not to an auditor', () => {
    render(
      <Sidebar
        active="account"
        pendingCount={null}
        wsStatus="connected"
        workspaceName=""
        role={INFERRED_UNKNOWN}
        authMode="cookie"
        onLogout={vi.fn()}
        platformRole="admin"
        currentUser={{ displayName: 'Ada', login: 'ada' }}
        settingsReturn="#/platform/users"
      />,
    );
    expect(screen.getByTestId('sidebar-settings-block').textContent).toBe('设置你的账户');
    expect(screen.queryByTestId('nav-agent')).toBeNull();
    expect(screen.queryByTestId('nav-connections')).toBeNull();
    expect(screen.getByTestId('nav-security')).toBeTruthy();
    // Back to the platform page the admin came from.
    const back = screen.getByTestId('nav-back-from-settings');
    expect(back.getAttribute('href')).toBe('#/platform/users');
    expect(back.textContent).toBe('返回平台管理');
    cleanup();
    render(
      <Sidebar
        active="account"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={{ kind: 'known', role: 'auditor' }}
        authMode="cookie"
        onLogout={vi.fn()}
        selectedWorkspaceId="ws-1"
      />,
    );
    expect(screen.getByTestId('nav-agent')).toBeTruthy();
    expect(screen.queryByTestId('nav-connections')).toBeNull();
    // With nowhere remembered, back goes to 今天.
    expect(screen.getByTestId('nav-back-from-settings').getAttribute('href')).toBe('#/work/today');
  });

  it('design review P1-2: the user menu says who and where, then 设置, the language, 快捷键 and sign-out', async () => {
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="cookie"
        onLogout={vi.fn()}
        selectedWorkspaceId="ws-1"
        platformRole="admin"
        currentUser={{ displayName: 'Ada', login: 'ada' }}
      />,
    );
    openUserMenu('Ada');
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByTestId('user-menu-identity').textContent).toBe(
      'Adaada · Acme · 所有者',
    );
    expect(within(menu).getByRole('menuitem', { name: '设置' }).getAttribute('href')).toBe(
      '#/settings/account',
    );
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['设置', '平台管理', '快捷键', '登出']);
  });

  it('D1: a platform page opens the platform shell — its own block, six groups, a way back', async () => {
    const props = {
      pendingCount: null,
      wsStatus: 'connected' as const,
      workspaceName: 'Acme',
      role: KNOWN_MEMBER,
      authMode: 'cookie' as const,
      onLogout: vi.fn(),
      platformRole: 'admin' as const,
      currentUser: { displayName: 'Ada', login: 'ada' },
    };
    render(<Sidebar active="platformWorkspaces" {...props} selectedWorkspaceId="ws-1" />);
    expect(screen.getByTestId('sidebar-platform-block').textContent).toBe('平台管理全平台');
    expect(screen.queryByTestId('workspace-switcher')).toBeNull();
    expect(screen.queryByTestId('role-badge')).toBeNull();
    // No workspace page in this shell...
    expect(screen.queryByTestId('nav-chats')).toBeNull();
    expect(screen.queryByTestId('nav-account')).toBeNull();
    // ...the platform pages in their groups, 概览 first and without a title row...
    const groups = Array.from(document.querySelectorAll('.nav-section'));
    expect(groups.map((group) => group.getAttribute('data-testid'))).toEqual([
      'nav-section-platformHome',
      'nav-section-tenants',
      'nav-section-connect',
      'nav-section-adminAgent',
      'nav-section-operate',
      'nav-section-platformGovern',
    ]);
    expect(groups[0]?.querySelector('.nav-section-title')).toBeNull();
    expect(groups[0]?.querySelector('a')?.getAttribute('data-testid')).toBe('nav-platformOverview');
    expect(groups[1]?.querySelector('.nav-section-title')?.textContent).toBe('租户');
    expect(screen.getByTestId('nav-platformWorkspaces').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('nav-platformIntegrations').getAttribute('href')).toBe(
      '#/platform/integrations',
    );
    expect(screen.getByTestId('nav-platformAudit')).toBeTruthy();
    // ...and the way back to 今天 (D7), at the top of the nav and in the user menu.
    expect(screen.getByTestId('nav-back-to-workspace').getAttribute('href')).toBe('#/work/today');
    openUserMenu('Ada');
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '返回工作区' }).getAttribute('href')).toBe(
      '#/work/today',
    );
    expect(within(menu).queryByRole('menuitem', { name: '平台管理' })).toBeNull();
    // The footer says which role this shell is for.
    expect(screen.getByTestId('current-user').textContent).toBe('Ada · 平台管理员');
    cleanup();

    // A platform-only admin (no workspace membership) has no workspace to go back to.
    render(<Sidebar active="platformOverview" {...props} selectedWorkspaceId={undefined} />);
    expect(screen.getByTestId('sidebar-platform-block')).toBeTruthy();
    expect(screen.queryByTestId('nav-back-to-workspace')).toBeNull();
  });

  it('shows no platform-admin items for a non-admin platformRole, or an apiKey session (no platform user)', async () => {
    for (const platformRole of ['user', undefined] as const) {
      // Even on a platform hash (the router never serves one to them), the shell stays the
      // workspace console.
      for (const active of ['chats', 'platformUsers'] as const) {
        const { unmount } = render(
          <Sidebar
            active={active}
            pendingCount={null}
            wsStatus="connected"
            workspaceName="Acme"
            role={KNOWN_OWNER}
            authMode="apiKey"
            onLogout={vi.fn()}
            platformRole={platformRole}
          />,
        );
        expect(screen.queryByTestId('nav-platformUsers')).toBeNull();
        expect(screen.queryByTestId('nav-platformIntegrations')).toBeNull();
        expect(screen.queryByTestId('nav-platformSettings')).toBeNull();
        expect(screen.queryByTestId('sidebar-platform-block')).toBeNull();
        // P-A2's platform 工作区 list is admin-only too — the owner pages are not.
        expect(screen.queryByTestId('nav-platformWorkspaces')).toBeNull();
        // 管理 still shows — an apiKey session always has an implicit workspace.
        expect(screen.getByTestId('nav-section-manage')).toBeTruthy();
        expect(screen.getByTestId('nav-members')).toBeTruthy();
        unmount();
      }
    }
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="cookie"
        onLogout={vi.fn()}
        selectedWorkspaceId="ws-1"
        platformRole="user"
      />,
    );
    openUserMenu();
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: '平台管理' })).toBeNull();
  });

  it('shows the workspace name and an inferred-role bucket badge while the role is not yet known', () => {
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme Workspace"
        role={INFERRED_OWNER}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    expect(screen.getByText('Acme Workspace')).toBeTruthy();
    const badge = screen.getByTestId('role-badge');
    // Legacy 354: in the viewer's language, like the known role's chip.
    expect(badge.textContent).toBe('所有者');
    expect(badge.getAttribute('title')).toBe('推断的角色：所有者（工作区信息还没读到）');
  });

  it('shows the exact role from get_workspace.caller once it is known, via the shared role StatusChip', () => {
    render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme Workspace"
        role={{ kind: 'known', role: 'auditor' }}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    const badge = screen.getByTestId('role-badge');
    // S8 W1-A10: the role StatusChip is bilingual now; default zh-CN renders '审计员'.
    expect(badge.textContent).toBe('审计员');
    // Legacy sweep (console batch, 2026-10-16): so does its tooltip, never the raw role.
    expect(badge.getAttribute('title')).toBe('角色：审计员');
    expect(badge.getAttribute('title')).not.toContain('auditor');
  });

  it('renders the kernel version and current user in the footer only when known (S6-A0)', () => {
    const { rerender } = render(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="cookie"
        onLogout={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('kernel-version')).toBeNull();
    expect(screen.queryByTestId('current-user')).toBeNull();
    // `ws-status` keeps its exact `data-status` (S8 W3 F1: the visible text is now bilingual via
    // `t()`, no longer a stable selector) — e2e keys on the attribute instead.
    expect(screen.getByTestId('ws-status').getAttribute('data-status')).toBe('connected');

    rerender(
      <Sidebar
        active="chats"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="cookie"
        onLogout={vi.fn()}
        kernelVersion="0.13.2"
        currentUser={{ displayName: 'Ada', login: 'ada' }}
      />,
    );
    expect(screen.getByTestId('kernel-version').textContent).toBe('0.13.2');
    // Console redesign batch 1: the identity row is the user menu's trigger — the avatar initial,
    // then "name · role"; the login is on the trigger's title.
    expect(screen.getByTestId('current-user').textContent).toBe('Ada · 所有者');
    const trigger = screen.getByRole('button', { name: /^账户菜单：Ada$/ });
    expect(trigger.getAttribute('title')).toBe('Ada (ada)');
    expect(trigger.contains(screen.getByTestId('current-user'))).toBe(true);
  });

  it('marks the active section current for a11y/highlight', () => {
    render(
      <Sidebar
        active="catalog"
        pendingCount={null}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    expect(screen.getByTestId('nav-catalog').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('nav-chats').getAttribute('aria-current')).toBeNull();
  });

  /** Design review follow-up (platform-overview-1440.png): ~21 nav items cannot all fit inside a
   *  900px sidebar for an owner who is also platform admin, so the active item scrolls into view
   *  on mount / when `active` changes — jsdom does not implement `Element.scrollIntoView` at all
   *  (an outright missing method, not a no-op), so it is stubbed here the same way this suite
   *  already stubs `window.matchMedia` (`AppShell.test.tsx`) for the same gap. */
  describe('scrolls the active nav item into view (design review follow-up)', () => {
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    let scrollIntoView: Mock<typeof HTMLElement.prototype.scrollIntoView>;

    beforeEach(() => {
      scrollIntoView = vi.fn();
      HTMLElement.prototype.scrollIntoView = scrollIntoView;
    });

    afterEach(() => {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    });

    it('on mount, and again after `active` changes', () => {
      const { rerender } = render(
        <Sidebar
          active="catalog"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="apiKey"
          onLogout={vi.fn()}
        />,
      );
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });
      // Called on the currently-active link, not just any nav item (`this` at call time).
      expect(scrollIntoView.mock.instances[0]).toBe(screen.getByTestId('nav-catalog'));

      rerender(
        <Sidebar
          active="audit"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="apiKey"
          onLogout={vi.fn()}
        />,
      );
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      expect(scrollIntoView.mock.instances[1]).toBe(screen.getByTestId('nav-audit'));
    });
  });

  it('shows the pending-approvals badge only on the Approvals item, and only when > 0', () => {
    const { rerender } = render(
      <Sidebar
        active="chats"
        pendingCount={0}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    expect(screen.queryByLabelText(/审批请求等你处理/)).toBeNull();

    rerender(
      <Sidebar
        active="chats"
        pendingCount={3}
        wsStatus="connected"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        authMode="apiKey"
        onLogout={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('3 个审批请求等你处理').textContent).toBe('3');
    // Design review P2-9: the count is part of the item's accessible name.
    expect(screen.getByRole('link', { name: /^待我审批\s*3 个审批请求等你处理$/ })).toBeTruthy();
  });

  describe('design review P2-9: the icon rail names each item on hover and keyboard focus', () => {
    const originalMatchMedia = window.matchMedia;
    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    function stubRail(): void {
      window.matchMedia = ((query: string) => ({
        matches: query === '(max-width: 1100px)',
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof window.matchMedia;
    }

    it('keeps the label as the accessible name and shows it in a tooltip when the item is focused', async () => {
      stubRail();
      render(
        <Sidebar
          active="chats"
          pendingCount={2}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="apiKey"
          onLogout={vi.fn()}
        />,
      );
      const approvals = screen.getByRole('link', { name: /^待我审批/ });
      // No bilingual `title` any more: the tooltip is the one hint.
      expect(approvals.getAttribute('title')).toBeNull();
      fireEvent.focus(approvals);
      const tip = await screen.findByRole('tooltip');
      expect(tip.textContent).toContain('待我审批 · 2 个审批请求等你处理');
    });

    it('renders no tooltip outside the rail', () => {
      render(
        <Sidebar
          active="chats"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="apiKey"
          onLogout={vi.fn()}
        />,
      );
      fireEvent.focus(screen.getByTestId('nav-chats'));
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });

  describe('S4.1: sign-out label + workspace switcher', () => {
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
        workspaceName: 'Beta',
        workspacePurpose: 'standard',
        principalId: 'p-2',
        role: 'member',
      },
    ];

    it('the user menu labels sign-out "清除密钥" in apiKey mode and "登出" in cookie mode', async () => {
      const onLogout = vi.fn();
      render(
        <Sidebar
          active="chats"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="apiKey"
          onLogout={onLogout}
        />,
      );
      // Nothing loose in the footer any more: sign-out lives in the menu.
      expect(screen.queryByRole('button', { name: '清除密钥' })).toBeNull();
      openUserMenu();
      let menu = await screen.findByRole('menu');
      expect(within(menu).getByRole('menuitem', { name: '清除密钥' })).toBeTruthy();
      expect(within(menu).queryByRole('menuitem', { name: '登出' })).toBeNull();
      cleanup();

      render(
        <Sidebar
          active="chats"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="cookie"
          onLogout={onLogout}
          currentUser={{ displayName: 'Ada' }}
        />,
      );
      openUserMenu('Ada');
      menu = await screen.findByRole('menu');
      fireEvent.click(within(menu).getByRole('menuitem', { name: '登出' }));
      expect(onLogout).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    });

    it('the user menu switches the interface language, each language named in itself', async () => {
      function LangProbe() {
        return <span data-testid="lang-probe">{useLang().lang}</span>;
      }
      render(
        <LangProvider>
          <Sidebar
            active="chats"
            pendingCount={null}
            wsStatus="connected"
            workspaceName="Acme"
            role={KNOWN_OWNER}
            authMode="apiKey"
            onLogout={vi.fn()}
          />
          <LangProbe />
        </LangProvider>,
      );
      openUserMenu();
      const menu = await screen.findByRole('menu');
      expect(within(menu).getByText('界面语言')).toBeTruthy();
      const zh = within(menu).getByRole('menuitemradio', { name: '简体中文' });
      const en = within(menu).getByRole('menuitemradio', { name: 'English' });
      expect(zh.getAttribute('aria-checked')).toBe('true');
      expect(en.getAttribute('lang')).toBe('en');
      fireEvent.click(en);
      expect(screen.getByTestId('lang-probe').textContent).toBe('en');
      // The trigger follows the new language.
      expect(screen.getByRole('button', { name: 'Account menu' })).toBeTruthy();
    });

    it('renders no workspace switcher for apiKey mode or a single membership', () => {
      const { rerender } = render(
        <Sidebar
          active="chats"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="cookie"
          onLogout={vi.fn()}
          memberships={[MEMBERSHIPS[0] as WireMembership]}
          selectedWorkspaceId="ws-1"
        />,
      );
      expect(screen.queryByTestId('workspace-switcher')).toBeNull();

      rerender(
        <Sidebar
          active="chats"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="apiKey"
          onLogout={vi.fn()}
          memberships={MEMBERSHIPS}
          selectedWorkspaceId="ws-1"
        />,
      );
      expect(screen.queryByTestId('workspace-switcher')).toBeNull();
    });

    it('renders a switcher listing every membership when there is more than one, in cookie mode', () => {
      const onSwitchWorkspace = vi.fn();
      render(
        <Sidebar
          active="chats"
          pendingCount={null}
          wsStatus="connected"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          authMode="cookie"
          onLogout={vi.fn()}
          memberships={MEMBERSHIPS}
          selectedWorkspaceId="ws-1"
          onSwitchWorkspace={onSwitchWorkspace}
        />,
      );
      const select = screen.getByTestId('workspace-switcher') as HTMLSelectElement;
      expect(select.value).toBe('ws-1');
      fireEvent.change(select, { target: { value: 'ws-2' } });
      expect(onSwitchWorkspace).toHaveBeenCalledWith('ws-2');
    });

    it('legacy 596: marks a trial workspace 「（试验）」 in the switcher and with an amber chip in the caption while it is the one in scope', () => {
      const memberships: readonly WireMembership[] = [
        ...MEMBERSHIPS,
        {
          workspaceId: 'ws-3',
          workspaceName: 'Sandbox',
          workspacePurpose: 'admin_trial',
          principalId: 'p-3',
          role: 'owner',
        },
      ];
      const props = {
        active: 'chats' as const,
        pendingCount: null,
        wsStatus: 'connected' as const,
        role: KNOWN_OWNER,
        authMode: 'cookie' as const,
        onLogout: vi.fn(),
        memberships,
      };
      const { rerender } = render(
        <Sidebar {...props} workspaceName="Acme" selectedWorkspaceId="ws-1" />,
      );
      const options = Array.from(
        (screen.getByTestId('workspace-switcher') as HTMLSelectElement).options,
      ).map((option) => option.textContent);
      expect(options).toEqual(['Acme (所有者)', 'Beta (成员)', 'Sandbox（试验） (所有者)']);
      // An ordinary workspace in scope: no chip.
      expect(screen.queryByTestId('sidebar-workspace-trial')).toBeNull();
      expect(screen.queryByTestId('sidebar-rail-trial')).toBeNull();

      rerender(<Sidebar {...props} workspaceName="Sandbox" selectedWorkspaceId="ws-3" />);
      const chip = screen.getByTestId('sidebar-workspace-trial');
      expect(chip.textContent).toBe('试验');
      expect(chip.getAttribute('data-tone')).toBe('warn');
      // 「工作区 · 试验 · 所有者」: the chip sits between the caption's word and the role.
      const caption = chip.closest('.sidebar-workspace-caption');
      expect(caption?.textContent).toBe('工作区·试验·所有者');
      // S11 AA4c-3: the icon rail (≤1100px) hides the caption, so a trial workspace keeps a
      // marker there too, named for screen readers.
      const rail = screen.getByTestId('sidebar-rail-trial');
      expect(rail.getAttribute('role')).toBe('img');
      expect(rail.getAttribute('aria-label')).toBe('试验工作区');

      // A single trial membership (no switcher) still shows the chip.
      rerender(
        <Sidebar
          {...props}
          memberships={[memberships[2] as WireMembership]}
          workspaceName="Sandbox"
          selectedWorkspaceId="ws-3"
        />,
      );
      expect(screen.queryByTestId('workspace-switcher')).toBeNull();
      expect(screen.getByTestId('sidebar-workspace-trial')).toBeTruthy();
    });
  });
});

/** S8 W1-A3 (audit S2): the ≤960px replacement for the icon rail — `MobileTopBar` (the sticky row
 *  with the menu button) and `NavDrawer` (the `kit/sheet` holding `SidebarContent`, the same body
 *  `Sidebar` wraps in `<aside>`). */
describe('MobileTopBar', () => {
  it('renders the menu button (nav-open), the page title and workspace + role, and opens the drawer on click', () => {
    const onOpenMenu = vi.fn();
    render(
      <MobileTopBar
        pageTitle="对话"
        workspaceName="Acme"
        role={{ kind: 'known', role: 'owner' }}
        wsStatus="connected"
        onOpenMenu={onOpenMenu}
      />,
    );
    expect(screen.getByText('对话')).toBeTruthy();
    // S8 W1-A10: a known role is bilingual via roleLabel() now; default zh-CN renders '所有者'.
    expect(screen.getByText(/NextTime AI · Acme · 所有者/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('nav-open'));
    expect(onOpenMenu).toHaveBeenCalledTimes(1);
  });

  // Legacy 572: a workspace named after the product is said once, not 「NextTime AI · NextTime AI」.
  it('says the product name once when the workspace carries the same name', () => {
    render(
      <MobileTopBar
        pageTitle="对话"
        workspaceName="NextTime AI"
        role={KNOWN_OWNER}
        wsStatus="connected"
        onOpenMenu={vi.fn()}
      />,
    );
    expect(document.querySelector('.mobile-topbar-sub')?.textContent).toBe('NextTime AI · 所有者');
  });

  it('falls back to the inferred-role label when the role is not yet known', () => {
    render(
      <MobileTopBar
        pageTitle="对话"
        workspaceName="Acme"
        role={{ kind: 'inferred', role: 'operator+' }}
        wsStatus="connected"
        onOpenMenu={vi.fn()}
      />,
    );
    // Legacy 354: in the viewer's language.
    expect(screen.getByText('NextTime AI · Acme · 操作员及以上')).toBeTruthy();
  });

  // Legacy 596 (UX on #924, P2-1): at this width the top bar is the only place the workspace shows
  // while the drawer is shut, so a trial workspace says so there too; a standard one, or an apiKey
  // session's (no membership, so no purpose), reads as before.
  it('marks a trial workspace in the identity line, and nothing else', () => {
    const { rerender } = render(
      <MobileTopBar
        pageTitle="对话"
        workspaceName="Sandbox"
        workspacePurpose="admin_trial"
        role={KNOWN_OWNER}
        wsStatus="connected"
        onOpenMenu={vi.fn()}
      />,
    );
    expect(screen.getByText('NextTime AI · Sandbox（试验） · 所有者')).toBeTruthy();
    for (const purpose of ['standard', undefined] as const) {
      rerender(
        <MobileTopBar
          pageTitle="对话"
          workspaceName="Sandbox"
          workspacePurpose={purpose}
          role={KNOWN_OWNER}
          wsStatus="connected"
          onOpenMenu={vi.fn()}
        />,
      );
      expect(screen.getByText('NextTime AI · Sandbox · 所有者')).toBeTruthy();
    }
  });

  // S8 W1-A3 follow-up (audit S2, journey ③ narrow-screen fix): ws-status is invisible at ≤960px
  // unless MobileTopBar carries its own copy — every spec's login helper and this suite's own
  // AppShell.test.tsx both wait on it.
  it('carries the sole ws-status testid at this width, reflecting the live connection state', () => {
    const { rerender } = render(
      <MobileTopBar
        pageTitle="对话"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        wsStatus="connected"
        onOpenMenu={vi.fn()}
      />,
    );
    expect(screen.getByTestId('ws-status').getAttribute('data-status')).toBe('connected');

    rerender(
      <MobileTopBar
        pageTitle="对话"
        workspaceName="Acme"
        role={KNOWN_OWNER}
        wsStatus="reconnecting"
        onOpenMenu={vi.fn()}
      />,
    );
    expect(screen.getByTestId('ws-status').getAttribute('data-status')).toBe('reconnecting');
  });
});

const NAV_DRAWER_BASE = {
  active: 'chats' as const,
  pendingCount: null,
  wsStatus: 'connected' as const,
  workspaceName: 'Acme',
  role: KNOWN_OWNER,
  authMode: 'cookie' as const,
  selectedWorkspaceId: 'ws-1',
  onLogout: vi.fn(),
  kernelVersion: '0.16.2',
  currentUser: { displayName: 'Ada', login: 'ada' },
};

describe('NavDrawer', () => {
  it('renders nothing until open, then the full labelled nav — groups, workspace, current user, sign-out', async () => {
    const { rerender } = render(
      <NavDrawer open={false} onOpenChange={vi.fn()} {...NAV_DRAWER_BASE} />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('nav-chats')).toBeNull();

    rerender(<NavDrawer open onOpenChange={vi.fn()} {...NAV_DRAWER_BASE} />);
    expect(screen.getByRole('dialog')).toBeTruthy();
    // D8: the drawer holds the same groups as the wide sidebar.
    expect(screen.getByTestId('nav-section-work')).toBeTruthy();
    expect(screen.getByTestId('nav-section-manage')).toBeTruthy();
    expect(screen.getByTestId('nav-chats')).toBeTruthy();
    expect(screen.getByText('Acme')).toBeTruthy();
    expect(screen.getByTestId('current-user').textContent).toContain('Ada');
    // ...and the user menu, where sign-out is.
    openUserMenu('Ada');
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '登出' })).toBeTruthy();
  });

  /** The real ≤960px pairing — `MobileTopBar` always mounted, `NavDrawer` toggled by its own
   *  `nav-open` button — the way `AppShell` actually renders them. */
  function TopBarPlusDrawer() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <MobileTopBar
          pageTitle="对话"
          workspaceName="Acme"
          role={KNOWN_OWNER}
          wsStatus="connected"
          onOpenMenu={() => setOpen(true)}
        />
        <NavDrawer open={open} onOpenChange={setOpen} {...NAV_DRAWER_BASE} />
      </>
    );
  }

  // Focus-return-to-trigger on close is Radix Dialog's own built-in behavior (NavDrawer doesn't
  // hand-roll any focus management — `kit/sheet`'s doc comment); it is not asserted here by
  // `document.activeElement` equality because it depends on `document.hasFocus()`, which jsdom
  // always reports `false` (verified: `new JSDOM(...).window.document.hasFocus()` → `false`,
  // independent of this component), so Radix's own restoration never fires under vitest/jsdom
  // regardless of correct usage — real-browser behavior is unaffected. What *is* testable here:
  // Escape closes the drawer.
  it('closes on Escape', async () => {
    render(<TopBarPlusDrawer />);
    fireEvent.click(screen.getByTestId('nav-open'));
    await screen.findByRole('dialog');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('closes when the caller flips `open` to false (AppShell does this on navigation)', async () => {
    const { rerender } = render(<NavDrawer open onOpenChange={vi.fn()} {...NAV_DRAWER_BASE} />);
    await screen.findByRole('dialog');
    rerender(<NavDrawer open={false} onOpenChange={vi.fn()} {...NAV_DRAWER_BASE} />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  // S8 W1-A3 follow-up (audit S2): the coordinator's own success criterion — a duplicate
  // `ws-status` would make `getByTestId('ws-status')` ambiguous for every journey/login helper
  // that waits on it, at exactly the width (≤960px) that drawer opens.
  it('never duplicates the ws-status testid — MobileTopBar keeps the sole one, open or closed', async () => {
    render(<TopBarPlusDrawer />);
    expect(screen.getAllByTestId('ws-status')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('nav-open'));
    await screen.findByRole('dialog');
    // Open: MobileTopBar's copy is still the only *testid*-carrying one — the drawer's own
    // connection line (SidebarContent's footer) still renders visually (`wsStatusTestId={false}`
    // drops only the attribute), so this also proves it didn't just vanish.
    expect(screen.getAllByTestId('ws-status')).toHaveLength(1);
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('.conn-status-label')?.getAttribute('data-status')).toBe(
      'connected',
    );
  });
});
