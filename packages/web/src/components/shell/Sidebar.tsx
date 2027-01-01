import { type ReactNode, type Ref, useEffect, useRef, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import type { WireMembership } from '../../lib/auth-api.js';
import { type Translate, useLang, useT } from '../../lib/i18n.js';
import { workspaceNameWithPurpose } from '../../lib/labels.js';
import { loadNavGroupsOpen, saveNavGroupOpen } from '../../lib/nav-drawer-state.js';
import type { NavGroup, NavItem } from '../../lib/nav.js';
import {
  NAV_GROUPS,
  type NavSurface,
  PLATFORM_SHELL_TITLE,
  SETTINGS_SHELL_TITLE,
  surfaceOf,
} from '../../lib/nav.js';
import { type WorkspaceRole, isProvenMember } from '../../lib/role.js';
import { navHrefFor } from '../../lib/route-access.js';
import { type NavSection, hrefs, routeFromHash, sectionOf } from '../../lib/router.js';
import { modLabel } from '../../lib/shortcuts.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../kit/dropdown-menu.js';
import { Icon, type IconName } from '../kit/icon.js';
import { TipPopover } from '../kit/info-tip.js';
import { Sheet, SheetClose, SheetContent, SheetTitle } from '../kit/sheet.js';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../kit/tooltip.js';
import { DecisionsBell } from './DecisionsBell.js';
import { ShellScope, WorkspaceScope, roleText, trialWorkspaceText } from './ScopeHeader.js';
import { useShellActions } from './shell-actions.js';
import { useNarrowViewport } from './useNarrowViewport.js';

export interface SidebarProps {
  readonly active: NavSection;
  readonly pendingCount: number | null;
  /** Batch 7b (D10): the goals that wait on this person — 目标's count, from the bell's data. */
  readonly goalCount?: number;
  readonly workspaceName: string;
  readonly role: WorkspaceRole;
  /** S4.1: which credential this session is signed in with — governs the user menu's sign-out
   *  item ("清除密钥 Forget key" for `apiKey`, "登出 Sign out" for `cookie`, both `t()`; e2e
   *  selects by the zh-CN default text) and whether the workspace switcher below can ever render. */
  readonly authMode: 'apiKey' | 'cookie';
  readonly onLogout: () => void;
  /** Cookie-mode only: every active membership the signed-in user holds. The header row is the
   *  switcher's button only when there is more than one — a single membership has nothing to
   *  switch to. */
  readonly memberships?: readonly WireMembership[];
  readonly selectedWorkspaceId?: string | null;
  readonly onSwitchWorkspace?: (workspaceId: string) => void;
  readonly switchingWorkspace?: boolean;
  /** P-A1: the signed-in user's platform role (`WireUser.platformRole`) — `undefined` for an
   *  apiKey session (no platform user) or before a cookie session's user is known. `'admin'`
   *  opens the platform shell on a platform page and offers 「平台管理」 in the user menu. */
  readonly platformRole?: 'admin' | 'user';
  /** S6-A0 footer: the kernel version (`useKernelVersion`; admin sessions only) — omitted when
   *  unknown. */
  readonly kernelVersion?: string | null;
  /** S6-A0 footer: who is signed in — the cookie user's display name, or for an apiKey session
   *  the caller Principal's (`get_workspace.caller.displayName`). Omitted when unknown. */
  readonly currentUser?: { readonly displayName: string; readonly login?: string } | null;
  /** The signed-in cookie user's id: whose recent workspaces the switcher lists first. */
  readonly userId?: string;
  /** The ≤960px drawer (`NavDrawer`): its groups fold, its header has a close button, and 新对话,
   *  搜索 and the bell are the top bar's. */
  readonly drawer?: boolean;
  /** Design review P2-9: the (960px, 1100px] icon rail, where the labels are visually hidden — each
   *  nav item then names itself in a tooltip on hover *and* keyboard focus, not a bare `title`.
   *  `Sidebar` sets it from the viewport (inside its own `TooltipProvider`); the drawer never does. */
  readonly rail?: boolean;
  /** Batch 2: where 设置's 「返回…」 goes — the last page outside 设置 (`AppShell` keeps it), else
   *  今天, or the platform overview for an admin with no workspace. */
  readonly settingsReturn?: string;
  /** Batch 6 (D8): collapses the sidebar to the icon rail and back — the button at the header's
   *  right end, above the avatar on the rail. `AppShell` passes it only above 1100px, where the reader has the choice. */
  readonly onToggleRail?: () => void;
}

/**
 * components/shell/Sidebar: the scope header — the workspace and the reader's role (the switcher,
 * for someone with several), or, on a platform page, 「平台管理 · 全平台」 — then 新对话, 搜索 and the
 * bell, the nav, and the user menu at the bottom.
 *
 * Console redesign batch 1 (docs/console/refactor-plan-2026-11-28.md §4, decisions D1, D8, D9):
 * the workspace console groups pages by what a person is doing — 工作, 审批, 能力, 管理 — and a
 * platform page opens the platform shell, its own groups only, with 「返回 <工作区>」 at the top.
 * The user menu (the footer's identity row) holds the interface language, sign-out and the way
 * between the two shells. What a person cannot use is not shown at all (D9): a group renders only
 * when something under it applies. The icon rail hides labels, titles and the user's name
 * (styles/shell.css) — tooltips and accessible names keep every control nameable; **≤960px this
 * component is not rendered at all** (S8 W1-A3, audit S2): `AppShell` swaps it for `MobileTopBar` +
 * `NavDrawer`, which render the same `SidebarContent` in a drawer (D8: the same items in all three
 * forms). Visibility rules are the runbook's (web-console.md 「角色与可见性」).
 *
 * Batch 7b (docs/console/design-gap-2026-12-23.md §9.6): no product row and no connection line — a
 * live connection says nothing, a dropped one is `ConnectionBar`'s, and the version is the user
 * menu's last line.
 */
export function Sidebar(props: SidebarProps) {
  // AppShell renders this component only above 960px and says whether it is the icon rail (at or
  // below 1100px, or collapsed by the reader, D8); rendered alone, the width decides.
  const narrow = useNarrowViewport(1100);
  const rail = props.rail ?? narrow;
  return (
    <aside className="sidebar" data-rail={rail || undefined}>
      <TooltipProvider delayDuration={150}>
        <SidebarContent {...props} rail={rail} />
      </TooltipProvider>
    </aside>
  );
}

/**
 * components/shell/SidebarContent (S8 W1-A3): the scope header, the nav groups and footer that
 * `Sidebar` renders inside `<aside class="sidebar">` for the wide/rail layouts and `NavDrawer`
 * renders inside a `kit/sheet` for the ≤960px drawer — same props, same testids, same markup;
 * only the wrapping element differs (a fragment here, never its own DOM node, so neither caller's
 * existing structure/tests changed by this split).
 */
export function SidebarContent({
  active,
  pendingCount,
  goalCount = 0,
  workspaceName,
  role,
  authMode,
  onLogout,
  memberships,
  selectedWorkspaceId,
  onSwitchWorkspace,
  switchingWorkspace,
  platformRole,
  kernelVersion,
  currentUser,
  userId,
  drawer = false,
  rail = false,
  settingsReturn,
  onToggleRail,
}: SidebarProps) {
  const t = useT();
  const badges: NavBadges = { approvals: pendingCount, goals: goalCount };
  const isAdmin = platformRole === 'admin';
  // The user menu's 「平台管理」 is an in-app link like any other: it asks the route table (#541 N2).
  const canOpen = useCanOpen();
  // Console redesign batch 1 (refactor plan §4.1, D1): a platform page opens the platform shell —
  // its own groups only, no workspace header — and the user menu is the way between the two.
  const onPlatform = isAdmin && surfaceOf(active) === 'platform';
  // Batch 2 (refactor plan §4.3): 设置 is a third shell — its five groups, 「返回…」 at the top.
  const onSettings = surfaceOf(active) === 'settings';
  const hasWorkspace = authMode === 'apiKey' || selectedWorkspaceId != null;
  const surface: NavSurface = onPlatform ? 'platform' : onSettings ? 'settings' : 'workspace';
  const groups = visibleNavGroups(surface, {
    role,
    authMode,
    selectedWorkspaceId,
    isAdmin,
  });
  const settingsBack =
    settingsReturn ??
    (!hasWorkspace && isAdmin && canOpen(hrefs.platformOverview()) !== false
      ? hrefs.platformOverview()
      : hrefs.today());
  const settingsBackLabel =
    surfaceOf(sectionOf(routeFromHash(settingsBack))) === 'platform'
      ? t('返回平台管理', 'Back to platform admin')
      : t('返回工作区', 'Back to workspace');
  const showSwitcher = authMode === 'cookie' && memberships !== undefined && memberships.length > 1;
  // The name of the workspace to go back to — from the membership while `get_workspace` is on its
  // way; without either the link says 「返回工作区」.
  const backTo =
    role.kind === 'known'
      ? workspaceName
      : memberships?.find((m) => m.workspaceId === selectedWorkspaceId)?.workspaceName;
  // Legacy 596: inside a trial workspace (`admin_trial`, the admin agent's sandbox) the header says
  // so — an amber 「试验」 chip before the role. Known from the
  // membership (cookie sessions); an apiKey session has none and shows no chip.
  const inTrialWorkspace =
    scopedWorkspacePurpose(memberships, selectedWorkspaceId) === 'admin_trial';
  // Legacy 1023 (#1665): the footer's 「name · role」 never ends in 「—」. A platform admin with no
  // workspace (设置, or anywhere outside a workspace) is 「平台管理员」 as in the platform shell; a
  // role not read yet and not inferable says nothing rather than a dash.
  // Batch 7b: in a workspace an admin reads both, 「所有者 · 平台管理员」.
  const workspaceRole =
    onPlatform ||
    (isAdmin && !hasWorkspace) ||
    (role.kind === 'inferred' && role.role === 'unknown')
      ? null
      : roleText(role, t);
  const footerRole =
    [workspaceRole, isAdmin ? t('平台管理员', 'Platform admin') : null]
      .filter((part) => part !== null)
      .join(' · ') || null;
  const navRef = useRef<HTMLElement>(null);
  // Design review follow-up (platform-overview-1440.png): with an owner who is also platform
  // admin, ~21 nav items cannot all fit inside a 900px-tall sidebar even at the tightened row
  // pitch — `.sidebar-nav`'s own `overflow-y: auto` keeps every item reachable, but the *active*
  // one can still render below the fold on mount or after a route change. Scroll it into view
  // whenever `active` changes; `scrollIntoView` is unimplemented in some jsdom versions (an
  // outright missing method, not a no-op), so this is guarded rather than called unconditionally.
  // biome-ignore lint/correctness/useExhaustiveDependencies: active is the deliberate re-run key even though the effect reads the DOM, not the prop, directly
  useEffect(() => {
    const activeLink = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (activeLink && typeof activeLink.scrollIntoView === 'function') {
      activeLink.scrollIntoView({ block: 'nearest' });
    }
  }, [active]);
  return (
    <>
      <div className="sidebar-head">
        {onSettings ? (
          // Batch 2 (design review P2-7): 我的智能体 and 连接 are this workspace's — it is named.
          <ShellScope
            tone="settings"
            name={t(SETTINGS_SHELL_TITLE.zh, SETTINGS_SHELL_TITLE.en)}
            caption={hasWorkspace ? workspaceName : t('你的账户', 'Your account')}
            testId="sidebar-settings-block"
          />
        ) : onPlatform ? (
          <ShellScope
            tone="platform"
            name={t(PLATFORM_SHELL_TITLE.zh, PLATFORM_SHELL_TITLE.en)}
            caption={t('全平台', 'Platform-wide')}
            testId="sidebar-platform-block"
          />
        ) : (
          <WorkspaceScope
            workspaceName={workspaceName}
            role={role}
            trial={inTrialWorkspace}
            memberships={memberships}
            selectedWorkspaceId={selectedWorkspaceId}
            userId={userId}
            onSwitch={showSwitcher ? onSwitchWorkspace : undefined}
            switching={switchingWorkspace === true}
            rail={rail}
            drawer={drawer}
          />
        )}
        {onToggleRail !== undefined && !rail ? (
          <RailToggle rail={false} onToggle={onToggleRail} />
        ) : null}
        {drawer ? (
          <SheetClose
            className="sidebar-icon-button"
            aria-label={t('关闭导航', 'Close navigation')}
          >
            <Icon name="close" size="s" />
          </SheetClose>
        ) : null}
      </div>

      {/* S11 AA4c-3 (the AA4 plan F10-7): the icon rail (961–1100px, or wider once the reader
       *  collapses the sidebar, batch 6) keeps only the header's square, so a trial workspace has
       *  one mark there — an amber flask that opens to say what that means. Hidden
       *  whenever the full sidebar shows (the header itself says 「试验」 there). */}
      {inTrialWorkspace ? (
        <>
          <TipPopover
            tip={trialWorkspaceText(t)}
            side="right"
            trigger={(props) => (
              <button
                type="button"
                {...props}
                className="sidebar-rail-trial"
                aria-label={t('试验工作区', 'Trial workspace')}
                aria-describedby="sidebar-rail-trial-text"
                data-testid="sidebar-rail-trial"
              >
                <Icon name="flask" size="s" />
              </button>
            )}
          />
          <span id="sidebar-rail-trial-text" hidden>
            {trialWorkspaceText(t)}
          </span>
        </>
      ) : null}

      {onSettings ? null : (
        <SidebarActions
          onPlatform={onPlatform}
          rail={rail}
          drawer={drawer}
          back={
            onPlatform && hasWorkspace
              ? {
                  href: hrefs.today(),
                  label:
                    backTo === undefined
                      ? t('返回工作区', 'Back to workspace')
                      : t(`返回 ${backTo}`, `Back to ${backTo}`),
                }
              : null
          }
        />
      )}

      <nav className="sidebar-nav" aria-label="Sections" ref={navRef}>
        {onSettings
          ? withRailTip(
              <a
                href={settingsBack}
                className="nav-item nav-item-back"
                data-testid="nav-back-from-settings"
              >
                <Icon name="arrow-left" />
                <span className="nav-label truncate">{settingsBackLabel}</span>
              </a>,
              settingsBackLabel,
              rail,
              'back-from-settings',
            )
          : null}
        {groups.map(({ group, items }) => {
          const title =
            group.titleZh !== null && group.titleEn !== null
              ? t(group.titleZh, group.titleEn)
              : null;
          const testId = `nav-section-${group.id}`;
          const links = items.map((item) => renderNavItem(item, active, badges, t, rail));
          // The drawer folds a group behind its title; a group of one is that one item.
          return drawer && title !== null && items.length > 1 ? (
            <FoldingNavGroup
              key={group.id}
              id={group.id}
              title={title}
              testId={testId}
              holdsActive={items.some((item) => item.section === active)}
              count={items.reduce((sum, item) => sum + badgeOf(item, badges), 0)}
            >
              {links}
            </FoldingNavGroup>
          ) : (
            <NavSectionGroup key={group.id} title={drawer ? null : title} testId={testId}>
              {links}
            </NavSectionGroup>
          );
        })}
      </nav>

      <div className="sidebar-footer">
        {onToggleRail !== undefined && rail ? <RailToggle rail onToggle={onToggleRail} /> : null}
        <UserMenu
          currentUser={currentUser ?? null}
          roleText={footerRole}
          workspaceText={onPlatform || !hasWorkspace ? null : workspaceName}
          kernelVersion={kernelVersion ?? null}
          authMode={authMode}
          onLogout={onLogout}
          platformLink={
            isAdmin && !onPlatform && canOpen(hrefs.platformOverview()) !== false
              ? hrefs.platformOverview()
              : null
          }
          workspaceLink={onPlatform && hasWorkspace ? hrefs.today() : null}
        />
      </div>
    </>
  );
}

/** 能力 and 管理 keep 治理's rule (D2): not for a proven member, and only with a workspace. */
function governVisible(
  role: WorkspaceRole,
  authMode: 'apiKey' | 'cookie',
  selectedWorkspaceId: string | null | undefined,
): boolean {
  return !isProvenMember(role) && (authMode === 'apiKey' || selectedWorkspaceId != null);
}

/**
 * The nav groups a shell shows this reader, each with the items they can open — the sidebar's
 * list and the command palette's pages are this one answer (D9: what cannot be used is not
 * offered). A page the known role cannot open is left out (`lib/route-access`, the same table
 * every in-app link asks); until the role is known every item shows. A group with nothing in it is
 * left out (batch 5: Explorer, which kept 工作 when it was otherwise empty, is 图谱's header link).
 */
export function visibleNavGroups(
  surface: NavSurface,
  reader: {
    readonly role: WorkspaceRole;
    readonly authMode: 'apiKey' | 'cookie';
    readonly selectedWorkspaceId?: string | null;
    readonly isAdmin: boolean;
  },
): readonly { readonly group: NavGroup; readonly items: readonly NavItem[] }[] {
  const { role, authMode, selectedWorkspaceId, isAdmin } = reader;
  const showGovern = governVisible(role, authMode, selectedWorkspaceId);
  const forRole = (items: readonly NavItem[]): readonly NavItem[] =>
    role.kind !== 'known'
      ? items
      : items.flatMap((item) => {
          const href = navHrefFor(role.role, item);
          return href === null ? [] : [href === item.href ? item : { ...item, href }];
        });
  const hasWorkspace = authMode === 'apiKey' || selectedWorkspaceId != null;
  const groupItems = (group: NavGroup): readonly NavItem[] => {
    if (group.surface === 'platform') return isAdmin ? group.items : [];
    // Batch 2: 我的智能体 and 连接 are a workspace's — not offered with none in scope.
    if (group.surface === 'settings') {
      return forRole(
        group.items.filter(
          (item) => hasWorkspace || (item.section !== 'agent' && item.section !== 'connections'),
        ),
      );
    }
    if ((group.id === 'capability' || group.id === 'manage') && !showGovern) return [];
    return forRole(group.items);
  };
  return NAV_GROUPS.filter((group) => group.surface === surface)
    .map((group) => ({ group, items: groupItems(group) }))
    .filter(({ items }) => items.length > 0);
}

/**
 * The shell board's header row (batch 1b): 新对话, 搜索 (⌘K) and the 「等你决定」 bell, under the
 * scope header. The platform shell has 「返回 <工作区>」 in 新对话's place, then 搜索. On the icon rail
 * each is an icon with its name in a tooltip. The ≤960px drawer keeps only the way back: the other
 * three are in the top bar, on screen with the drawer closed.
 */
function SidebarActions({
  onPlatform,
  rail,
  drawer,
  back,
}: {
  readonly onPlatform: boolean;
  readonly rail: boolean;
  readonly drawer: boolean;
  /** 「返回 <工作区>」 in the platform shell (for someone with a workspace): it takes the row 新对话
   *  takes in the workspace console, so the platform groups start one row higher (legacy 1023,
   *  nav-fold — with it on its own row the last group sat under the fold at 900px tall). */
  readonly back: { readonly href: string; readonly label: string } | null;
}) {
  const t = useT();
  const { newChat, creatingChat, openPalette, singleKeys } = useShellActions();
  const searchName = t(`搜索（${modLabel()}K）`, `Search (${modLabel()}K)`);
  if (drawer && back === null) return null;
  return (
    <div className="sidebar-actions">
      {back !== null
        ? withRailTip(
            <a href={back.href} className="sidebar-back" data-testid="nav-back-to-workspace">
              <Icon name="arrow-left" size="s" />
              <span className="sidebar-action-label">{back.label}</span>
            </a>,
            back.label,
            rail,
            'back-to-workspace',
          )
        : null}
      {newChat !== null && !onPlatform && !drawer
        ? withRailTip(
            // ux-lint-allow-disabled: a new chat is being created; it opens when it is.
            <button
              type="button"
              className="sidebar-new-chat"
              onClick={newChat}
              disabled={creatingChat}
              aria-busy={creatingChat || undefined}
              aria-keyshortcuts={singleKeys ? 'N' : undefined}
              data-testid="sidebar-new-chat"
            >
              <Icon name="plus" size="s" />
              <span className="sidebar-action-label">{t('新对话', 'New chat')}</span>
              {singleKeys ? (
                <span className="kbd sidebar-action-kbd" aria-hidden="true">
                  N
                </span>
              ) : null}
            </button>,
            t('新对话', 'New chat'),
            rail,
            'new-chat',
          )
        : null}
      {drawer
        ? null
        : withRailTip(
            <button
              type="button"
              className="sidebar-icon-button"
              aria-label={searchName}
              aria-keyshortcuts="Meta+K Control+K"
              onClick={() => openPalette()}
              data-testid="sidebar-search"
            >
              <Icon name="search" size="s" />
            </button>,
            searchName,
            rail,
            'search',
          )}
      {onPlatform || drawer ? null : <DecisionsBell />}
    </div>
  );
}

/** Batch 6 (D8): the sidebar's collapse toggle, at the end of the header row (above the avatar on
 *  the rail). Its name says what a press does; the tooltip adds the shortcut. */
function RailToggle({ rail, onToggle }: { readonly rail: boolean; readonly onToggle: () => void }) {
  const t = useT();
  const name = rail ? t('展开侧栏', 'Expand sidebar') : t('收起侧栏', 'Collapse sidebar');
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="sidebar-icon-button sidebar-rail-toggle"
          aria-label={name}
          aria-keyshortcuts={'Meta+\\ Control+\\'}
          onClick={onToggle}
          data-testid="sidebar-rail-toggle"
        >
          <Icon name="sidebar" size="s" />
        </button>
      </TooltipTrigger>
      <TooltipContent side={rail ? 'right' : 'bottom'}>
        {t(`${name}（${modLabel()} \\）`, `${name} (${modLabel()} \\)`)}
      </TooltipContent>
    </Tooltip>
  );
}

/** Legacy 596: the purpose of the workspace in scope, from the signed-in user's memberships
 *  (cookie sessions) — `undefined` for an apiKey session, which has none. */
export function scopedWorkspacePurpose(
  memberships: readonly WireMembership[] | undefined,
  selectedWorkspaceId: string | null | undefined,
): WireMembership['workspacePurpose'] | undefined {
  return memberships?.find((m) => m.workspaceId === selectedWorkspaceId)?.workspacePurpose;
}

export interface MobileTopBarProps {
  /** The current page's own name (`lib/nav.ts` `breadcrumbFor(active, t)`'s last crumb) — `AppShell`
   *  resolves this; kept a plain string here so this file need not import `lib/router.ts`'s
   *  `NavSection` just to re-derive it. */
  readonly pageTitle: string;
  readonly workspaceName: string;
  /** Legacy 596: the scoped workspace's purpose (`scopedWorkspacePurpose`) — a trial workspace
   *  reads 「名字（试验）」 here, the only place it shows at this width while the drawer is shut. */
  readonly workspacePurpose?: WireMembership['workspacePurpose'];
  readonly role: WorkspaceRole;
  /** Opens `NavDrawer`. `AppShell` owns the open/close state (both components are siblings, not
   *  parent/child) so a route change can close the drawer without this component knowing about
   *  routing. */
  readonly onOpenMenu: () => void;
  /** 新对话 and the 「等你决定」 bell — the workspace console's, not the platform's or 设置's (the
   *  sidebar's rule). 搜索 is everywhere. */
  readonly inWorkspace?: boolean;
  /** A platform admin on a platform page: the identity line says 「平台管理 · 全平台」 as the wide
   *  sidebar's header does, not the workspace the reader came from (D1: the shell says the scope). */
  readonly onPlatform?: boolean;
  /** Where an open page puts its own title and its 「⋯」 (`shell/top-bar-slots`). */
  readonly titleSlotRef?: Ref<HTMLDivElement>;
  readonly endSlotRef?: Ref<HTMLDivElement>;
}

/** Legacy 572: a workspace may be named after the product itself; the top bar then says it once,
 *  not 「NextTime AI · NextTime AI」. */
const PRODUCT_NAME = 'NextTime AI';

/**
 * components/shell/MobileTopBar (S8 W1-A3, audit S2 "≤960 侧栏收成 21 个无文字图标"): the ≤960px
 * replacement for the sidebar — a single sticky row with the menu button that opens `NavDrawer`
 * (`data-testid="nav-open"`, the hook Playwright/journey helpers use to reach the full nav at this
 * width), the current page's title as the prominent line, a second, smaller line carrying the
 * identity (product, workspace, role), and, batch 7b, the shell's three fixed actions: 新对话, 搜索
 * and the bell. An open page may put its own title over the page's and its menu after the bell
 * (`shell/top-bar-slots`). Rendered by `AppShell` in place of `Sidebar` — never both at once, so there is
 * exactly one `nav-<section>` set of testids in the DOM at any given viewport.
 */
export function MobileTopBar({
  pageTitle,
  workspaceName,
  workspacePurpose,
  role,
  onOpenMenu,
  inWorkspace = true,
  onPlatform = false,
  titleSlotRef,
  endSlotRef,
}: MobileTopBarProps) {
  const t = useT();
  const { newChat, creatingChat, openPalette } = useShellActions();
  const scopeName =
    workspacePurpose === undefined
      ? workspaceName
      : workspaceNameWithPurpose(workspaceName, workspacePurpose, t);
  const identity = onPlatform
    ? [PRODUCT_NAME, t('平台管理', 'Platform admin'), t('全平台', 'Platform-wide')]
    : [PRODUCT_NAME, scopeName, roleText(role, t)].filter(
        (part, index) => index === 0 || part !== PRODUCT_NAME,
      );
  return (
    <header className="mobile-topbar">
      <button
        type="button"
        className="sidebar-icon-button"
        aria-label={t('打开导航菜单', 'Open navigation menu')}
        data-testid="nav-open"
        onClick={onOpenMenu}
      >
        <Icon name="menu" />
      </button>
      <div className="mobile-topbar-slot" ref={titleSlotRef} />
      <div className="mobile-topbar-text mobile-topbar-page">
        <span className="mobile-topbar-title truncate">{pageTitle}</span>
        <span className="mobile-topbar-sub truncate">{identity.join(' · ')}</span>
      </div>
      {inWorkspace && newChat !== null ? (
        // ux-lint-allow-disabled: a new chat is being created; it opens when it is.
        <button
          type="button"
          className="sidebar-icon-button"
          aria-label={t('新对话', 'New chat')}
          onClick={newChat}
          disabled={creatingChat}
          aria-busy={creatingChat || undefined}
          data-testid="topbar-new-chat"
        >
          <Icon name="plus" />
        </button>
      ) : null}
      <button
        type="button"
        className="sidebar-icon-button"
        aria-label={t('搜索', 'Search')}
        onClick={() => openPalette()}
        data-testid="topbar-search"
      >
        <Icon name="search" />
      </button>
      {inWorkspace ? <DecisionsBell /> : null}
      <div className="mobile-topbar-slot-end" ref={endSlotRef} />
    </header>
  );
}

export interface NavDrawerProps extends SidebarProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/**
 * components/shell/NavDrawer (S8 W1-A3, audit S2): the ≤960px drawer `MobileTopBar`'s menu button
 * opens — `kit/sheet` (Radix Dialog under the hood: focus trap, Esc, overlay-click-closes and
 * focus-returns-to-trigger all come from the primitive, none hand-rolled here) holding the exact
 * same `SidebarContent` the wide sidebar renders, so the workspace switcher, every item, the
 * current user and sign-out are all present and labelled; its groups fold (`FoldingNavGroup`). `AppShell`
 * closes it on navigation (an effect keyed on `active`) — Radix's own auto-focus-on-close then
 * returns focus to whatever had it before open, which is always the top bar's menu button here
 * since nothing else can open this drawer.
 */
export function NavDrawer({ open, onOpenChange, ...sidebarProps }: NavDrawerProps) {
  const t = useT();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {/* Any nav link click closes the drawer — including the current page's own link, which
       *  changes no route (so `AppShell`'s close-on-`active`-change never fires) and would otherwise
       *  leave the drawer covering the page it just "navigated" to. */}
      <SheetContent
        side="left"
        className="nav-drawer bg-surface-2"
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('a.nav-item, a.sidebar-back')) {
            onOpenChange(false);
          }
        }}
      >
        <SheetTitle className="visually-hidden">{t('导航', 'Navigation')}</SheetTitle>
        <SidebarContent {...sidebarProps} drawer />
      </SheetContent>
    </Sheet>
  );
}

/** The counts nav items carry: what waits on 审批中心 — actions, connection requests and admin
 *  proposals alike (batch 3, D3). Admin proposals were counted on 能力目录 before (S11 AA4e); they
 *  are 审批中心's now (batch 4b), so 能力目录 carries no count. */
interface NavBadges {
  readonly approvals: number | null;
  /** The goals that wait on this person (D10): on the bell and 今天 too, never in 审批中心. */
  readonly goals: number;
}

function badgeOf(item: NavItem, badges: NavBadges): number {
  if (item.section === 'approvals') return badges.approvals ?? 0;
  return item.section === 'goals' ? badges.goals : 0;
}

/** On the icon rail, a nav link names itself in a tooltip (hover and keyboard focus alike); at
 *  every other width the visible label does, and the link is returned as it is. */
function withRailTip(link: JSX.Element, tip: string, rail: boolean, key: string): ReactNode {
  if (!rail) return link;
  return (
    <Tooltip key={key}>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="right">{tip}</TooltipContent>
    </Tooltip>
  );
}

function renderNavItem(
  item: NavItem,
  active: NavSection,
  badges: NavBadges,
  t: Translate,
  rail: boolean,
): ReactNode {
  const count = badgeOf(item, badges);
  const badge = count > 0;
  // Design review P2-9: the count is part of the item's accessible name (the badge's own label,
  // read after the item's label), in the console's language. Batch 3 (D3): 审批中心's count —
  // actions, connection requests and admin proposals.
  const badgeLabel = t(`${count} 件等你决定`, `${count} waiting for your decision`);
  const label = t(item.label, item.sub);
  const link = (
    <a
      key={item.section}
      href={item.href}
      className="nav-item"
      aria-current={item.section === active ? 'page' : undefined}
      data-testid={`nav-${item.section}`}
    >
      {/* A plain string on NavItem: `lib/nav` imports no component. */}
      <Icon name={item.icon as IconName} />
      <span className="nav-label truncate">{label}</span>
      {badge ? (
        <span
          className="nav-badge"
          aria-label={badgeLabel}
          data-testid={`nav-${item.section}-badge`}
        >
          {count > 99 ? '99+' : count}
        </span>
      ) : null}
    </a>
  );
  return withRailTip(link, badge ? `${label} · ${badgeLabel}` : label, rail, item.section);
}

function NavSectionGroup({
  title,
  testId,
  children,
}: {
  /** The group's title in the current language; `null` for a group shown without a title row
   *  (the platform shell's 概览). Console redesign batch 1: one shell per scope (D1), so the old
   *  「本工作区」/「全平台」 scope note next to the title is gone — the shell itself says it. */
  readonly title: string | null;
  readonly testId: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="nav-section" data-testid={testId}>
      {title !== null ? (
        <div className="nav-section-title">
          <span className="nav-section-title-label">{title}</span>
        </div>
      ) : null}
      {children}
    </div>
  );
}

/** The drawer's group (design-gap 2026-12-23, batch 7b): folded behind its title, except the one
 *  holding the page the reader is on. What they open or close is kept in this browser. A folded
 *  group carries its items' count, so nothing waiting is hidden. */
function FoldingNavGroup({
  id,
  title,
  testId,
  holdsActive,
  count,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly testId: string;
  readonly holdsActive: boolean;
  readonly count: number;
  readonly children: ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(() => holdsActive || loadNavGroupsOpen().has(id));
  useEffect(() => {
    if (holdsActive) setOpen(true);
  }, [holdsActive]);
  const listId = `nav-group-${id}`;
  return (
    <div className="nav-section" data-testid={testId}>
      <button
        type="button"
        className="nav-item nav-group-toggle"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => {
          setOpen(!open);
          saveNavGroupOpen(id, !open);
        }}
      >
        <span className="nav-label truncate">{title}</span>
        {!open && count > 0 ? (
          <span
            className="nav-badge"
            aria-label={t(`${count} 件等你决定`, `${count} waiting for your decision`)}
          >
            {count > 99 ? '99+' : count}
          </span>
        ) : null}
        <Icon name="chevron-down" size="s" className="nav-group-chevron" />
      </button>
      <div id={listId} className="nav-group-items" hidden={!open}>
        {children}
      </div>
    </div>
  );
}

interface UserMenuProps {
  readonly currentUser: { readonly displayName: string; readonly login?: string } | null;
  /** The footer's second line, under the name — `null` when there is no role worth saying. */
  readonly roleText: string | null;
  /** The workspace in scope, named in the menu's identity rows — `null` in the platform shell and
   *  without a workspace. */
  readonly workspaceText: string | null;
  /** The kernel's version, the menu's last line (admin sessions only; `null` when unknown). */
  readonly kernelVersion: string | null;
  readonly authMode: 'apiKey' | 'cookie';
  readonly onLogout: () => void;
  /** Where 「平台管理」 goes — only for a platform admin in the workspace console. */
  readonly platformLink: string | null;
  /** Where 「返回工作区」 goes — only in the platform shell, for someone with a workspace. */
  readonly workspaceLink: string | null;
}

/**
 * The user menu (console redesign batch 1, refactor plan §4.1: the one new global control): the
 * footer's identity row opens it. It holds what used to sit loose in the footer — the interface
 * language and sign-out (or, for an API key session, 「清除密钥」) — plus the way between the two
 * shells: 「平台管理」 for a platform admin in the workspace console, 「返回工作区」 in the platform
 * shell. Batch 2 adds 设置 and the identity rows, in the design review's order (P1-2). Radix
 * Dropdown Menu supplies focus, roving, Escape and outside-click; at the icon-rail width only the
 * avatar shows and the button keeps its full name.
 */
function UserMenu({
  currentUser,
  roleText: role,
  workspaceText,
  kernelVersion,
  authMode,
  onLogout,
  platformLink,
  workspaceLink,
}: UserMenuProps) {
  const t = useT();
  const { lang, setLang } = useLang();
  const { canSwitchWorkspace, openPalette, openShortcuts, singleKeys } = useShellActions();
  const name = currentUser?.displayName ?? null;
  const identity = name !== null && role !== null ? `${name} · ${role}` : name;
  // Legacy 1023 (#1662, WCAG 2.5.3 label in name): the button's name holds the whole visible line,
  // role included — 「账户菜单：Ada · 所有者」, not 「账户菜单：Ada」 over 「所有者」.
  const triggerName =
    identity !== null
      ? t(`账户菜单：${identity}`, `Account menu: ${identity}`)
      : t('账户菜单', 'Account menu');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="sidebar-user-trigger"
          aria-label={triggerName}
          title={
            currentUser?.login !== undefined && name !== null
              ? `${name} (${currentUser.login})`
              : (name ?? undefined)
          }
        >
          <span className="sidebar-user-avatar" aria-hidden>
            {name !== null ? name.charAt(0).toUpperCase() : <Icon name="user" size="s" />}
          </span>
          <span className="sidebar-user-text">
            <span
              className="sidebar-user-name truncate"
              data-testid={name !== null ? 'current-user' : undefined}
            >
              {name ?? t('账户', 'Account')}
            </span>
            {name !== null && role !== null ? (
              <span className="sidebar-user-role truncate">{role}</span>
            ) : null}
          </span>
          <Icon name="more" size="s" className="sidebar-user-more" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="min-w-56">
        {/* Design review P1-2: the standard menu — who, then 切换工作区…, 设置, the language, the
         *  way between shells, 快捷键, and sign-out. */}
        <div className="user-menu-identity" data-testid="user-menu-identity">
          <span className="user-menu-name truncate">{name ?? t('账户', 'Account')}</span>
          <span className="user-menu-meta truncate">
            {[currentUser?.login, workspaceText, role]
              .filter((part): part is string => typeof part === 'string' && part !== '')
              .join(' · ')}
          </span>
        </div>
        <DropdownMenuSeparator />
        {canSwitchWorkspace ? (
          <DropdownMenuItem onSelect={() => openPalette('workspaces')}>
            <Icon name="grid" size="s" />
            {t('切换工作区…', 'Switch workspace…')}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem asChild>
          <a href={hrefs.account()}>
            <Icon name="settings" size="s" />
            {t('设置', 'Settings')}
          </a>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t('界面语言', 'Interface language')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={lang}
          onValueChange={(value) => setLang(value === 'en' ? 'en' : 'zh-CN')}
        >
          {/* Each language is named in itself, so either reader finds theirs. */}
          <DropdownMenuRadioItem value="zh-CN" lang="zh-CN">
            简体中文
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="en" lang="en">
            English
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {platformLink !== null ? (
          <DropdownMenuItem asChild>
            <a href={platformLink}>
              <Icon name="cpu" size="s" />
              {t('平台管理', 'Platform admin')}
            </a>
          </DropdownMenuItem>
        ) : null}
        {workspaceLink !== null ? (
          <DropdownMenuItem asChild>
            <a href={workspaceLink}>
              <Icon name="arrow-left" size="s" />
              {t('返回工作区', 'Back to workspace')}
            </a>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={openShortcuts}>
          <Icon name="keyboard" size="s" />
          {t('快捷键', 'Keyboard shortcuts')}
          {singleKeys ? (
            <span className="kbd ml-auto" aria-hidden="true">
              ?
            </span>
          ) : null}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onLogout}>
          <Icon name="logout" size="s" />
          {authMode === 'cookie' ? t('登出', 'Sign out') : t('清除密钥', 'Forget key')}
        </DropdownMenuItem>
        {kernelVersion !== null ? (
          <div className="user-menu-version" data-testid="user-menu-version">
            NextTime AI{' '}
            <span className="mono" data-testid="kernel-version">
              {kernelVersion}
            </span>
          </div>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
