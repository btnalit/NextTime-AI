import { type ReactNode, useEffect, useRef } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import type { WireMembership } from '../../lib/auth-api.js';
import { type Translate, useLang, useT } from '../../lib/i18n.js';
import { roleLabel, workspaceNameWithPurpose } from '../../lib/labels.js';
import type { NavGroup, NavItem } from '../../lib/nav.js';
import {
  NAV_GROUPS,
  type NavSurface,
  PLATFORM_SHELL_TITLE,
  SETTINGS_SHELL_TITLE,
  surfaceOf,
} from '../../lib/nav.js';
import type { InferredRole, WorkspaceRole } from '../../lib/role.js';
import { inferredRoleLabel, isProvenMember } from '../../lib/role.js';
import { roleMayOpen } from '../../lib/route-access.js';
import { type NavSection, hrefs, routeFromHash, sectionOf } from '../../lib/router.js';
import { modLabel } from '../../lib/shortcuts.js';
import type { WsConnectionStatus } from '../../lib/ws-client.js';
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
import { Sheet, SheetContent, SheetTitle } from '../kit/sheet.js';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../kit/tooltip.js';
import { Button } from '../ui/Button.js';
import { Select } from '../ui/Field.js';
import { Icon, type IconName } from '../ui/Icon.js';
import { StatusChip } from '../ui/StatusChip.js';
import { DecisionsBell } from './DecisionsBell.js';
import { useShellActions } from './shell-actions.js';
import { useNarrowViewport } from './useNarrowViewport.js';

/** S8 W3 F1 (leftover 85): bilingual now — the connection dot's own text used to be English-only
 *  regardless of language, one of leftover 85's mixed-language screenshots. The `data-status`
 *  attribute on the rendered `<span>` (its value is always the raw `WsConnectionStatus`, e.g.
 *  `"connected"`) keeps the value machine-readable for tests/e2e now that the visible text is
 *  bilingual and no longer a stable selector. */
const STATUS_LABEL: Readonly<
  Record<WsConnectionStatus, { readonly zh: string; readonly en: string }>
> = {
  connecting: { zh: '连接中', en: 'Connecting' },
  connected: { zh: '已连接', en: 'Connected' },
  reconnecting: { zh: '重连中', en: 'Reconnecting' },
  closed: { zh: '已断开', en: 'Disconnected' },
};

const ROLE_BADGE_CLASS: Readonly<Record<InferredRole, string>> = {
  owner: 'role-badge-owner',
  'operator+': 'role-badge-operator',
  member: 'role-badge-member',
  unknown: 'role-badge-member',
};

export interface SidebarProps {
  readonly active: NavSection;
  readonly pendingCount: number | null;
  readonly wsStatus: WsConnectionStatus;
  readonly workspaceName: string;
  readonly role: WorkspaceRole;
  /** S4.1: which credential this session is signed in with — governs the user menu's sign-out
   *  item ("清除密钥 Forget key" for `apiKey`, "登出 Sign out" for `cookie`, both `t()`; e2e
   *  selects by the zh-CN default text) and whether the workspace switcher below can ever render. */
  readonly authMode: 'apiKey' | 'cookie';
  readonly onLogout: () => void;
  /** Cookie-mode only: every active membership the signed-in user holds. The switcher (a `<select>`
   *  next to the workspace name) only renders when there is more than one — a single membership
   *  has nothing to switch to, same as `showGovern`'s "nothing to show, don't show it"
   *  rule. */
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
  /** S8 W1-A3 follow-up (audit S2, journey ③ narrow-screen fix): `false` omits the
   *  `data-testid="ws-status"` attribute from this render's own connection-status line (the dot
   *  and label still render — only the testid is dropped). `NavDrawer` passes `false`: at ≤960px
   *  `MobileTopBar` — always mounted, unlike the drawer's `SidebarContent`, which only exists in
   *  the DOM while open — already carries the one canonical `ws-status` element every spec's
   *  `loginWithApiKey`/journey waits on; a second one inside the (occasionally also open) drawer
   *  would make `getByTestId('ws-status')` ambiguous. Defaults `true` (`Sidebar`'s own render,
   *  the sole copy above 960px, is unaffected). */
  readonly wsStatusTestId?: boolean;
  /** Design review P2-9: the (960px, 1100px] icon rail, where the labels are visually hidden — each
   *  nav item then names itself in a tooltip on hover *and* keyboard focus, not a bare `title`.
   *  `Sidebar` sets it from the viewport (inside its own `TooltipProvider`); the drawer never does. */
  readonly rail?: boolean;
  /** Batch 1b: the 「等你决定」 bell in the header row under the workspace block. The ≤960px drawer passes `false` — the top
   *  bar carries it there. */
  readonly bell?: boolean;
  /** Batch 2: where 设置's 「返回…」 goes — the last page outside 设置 (`AppShell` keeps it), else
   *  今天, or the platform overview for an admin with no workspace. */
  readonly settingsReturn?: string;
  /** Batch 6 (D8): collapses the sidebar to the icon rail and back — the button at the top of the
   *  sidebar. `AppShell` passes it only above 1100px, where the reader has the choice. */
  readonly onToggleRail?: () => void;
}

/**
 * components/shell/Sidebar: product mark, then the scope block — the workspace (name or switcher,
 * role badge) or, on a platform page, 「平台管理 · 全平台」 — then the nav, and the footer: the WS
 * connection dot, the kernel version and the user menu.
 *
 * Console redesign batch 1 (docs/console/refactor-plan-2026-11-28.md §4, decisions D1, D8, D9):
 * the workspace console groups pages by what a person is doing — 工作, 审批, 能力, 管理, and 我的
 * until the settings page takes it over — and a platform page opens the platform shell, its own
 * groups only, with 「返回工作区」 at the top. The user menu (the footer's identity row) holds the
 * interface language, sign-out and the way between the two shells. What a person cannot use is
 * not shown at all (D9): a group renders only when something under it applies. The (960px, 1100px]
 * icon rail hides labels, titles and footer lines (styles/shell.css) — the `title`/`aria-label`s
 * keep every control nameable; **≤960px this component is not rendered at all** (S8 W1-A3, audit
 * S2): `AppShell` swaps it for `MobileTopBar` + `NavDrawer`, which render the same
 * `SidebarContent` in a drawer (D8: the same items in all three forms). Visibility rules are the
 * runbook's (web-console.md 「角色与可见性」), unchanged by the regrouping.
 *
 * Role badge: a `{kind:'known'}` role (`get_workspace.caller.role`, the authoritative source as of
 * the S3.11 coordination addendum) renders as the same `StatusChip machine="role"` the Members
 * page already uses for every principal's own role chip — one color vocabulary, not two. A
 * `{kind:'inferred'}` role (the pre-existing 403/200 fallback, `lib/role.ts`) keeps its own
 * bucket-label badge (所有者 / 操作员及以上 / 成员 / —, legacy 354) — those are honest uncertainty ranges, not
 * real `Role` enum values, so they never borrow the enum-backed chip's vocabulary.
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
 * components/shell/SidebarContent (S8 W1-A3): the brand row, the nav groups and footer that
 * `Sidebar` renders inside `<aside class="sidebar">` for the wide/rail layouts and `NavDrawer`
 * renders inside a `kit/sheet` for the ≤960px drawer — same props, same testids, same markup;
 * only the wrapping element differs (a fragment here, never its own DOM node, so neither caller's
 * existing structure/tests changed by this split).
 */
export function SidebarContent({
  active,
  pendingCount,
  wsStatus,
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
  wsStatusTestId = true,
  rail = false,
  bell = true,
  settingsReturn,
  onToggleRail,
}: SidebarProps) {
  const t = useT();
  const badges: NavBadges = { approvals: pendingCount };
  const isAdmin = platformRole === 'admin';
  // The user menu's 「平台管理」 is an in-app link like any other: it asks the route table (#541 N2).
  const canOpen = useCanOpen();
  // Console redesign batch 1 (refactor plan §4.1, D1): a platform page opens the platform shell —
  // its five groups only, no workspace block — and the user menu is the way between the two.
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
  // Legacy 596: inside a trial workspace (`admin_trial`, the admin agent's sandbox) the block says
  // so — an amber 「试验」 chip in the caption, 「工作区 · 试验 · 所有者」. Known from the
  // membership (cookie sessions); an apiKey session has none and shows no chip.
  const inTrialWorkspace =
    scopedWorkspacePurpose(memberships, selectedWorkspaceId) === 'admin_trial';
  // Legacy 1023 (#1665): the footer's 「name · role」 never ends in 「—」. A platform admin with no
  // workspace (设置, or anywhere outside a workspace) is 「平台管理员」 as in the platform shell; a
  // role not read yet and not inferable says nothing rather than a dash.
  const footerRole =
    onPlatform || (isAdmin && !hasWorkspace)
      ? t('平台管理员', 'Platform admin')
      : role.kind === 'inferred' && role.role === 'unknown'
        ? null
        : roleText(role, t);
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
      <div className="sidebar-brand">
        <div className="sidebar-mark" aria-hidden>
          N
        </div>
        <span className="sidebar-product truncate">NextTime AI</span>
        {onToggleRail !== undefined ? <RailToggle rail={rail} onToggle={onToggleRail} /> : null}
      </div>

      {/* S11 AA4c-3 (the AA4 plan F10-7): the icon rail (961–1100px, or wider once the reader
       *  collapses the sidebar, batch 6) hides the workspace block below, so a trial workspace keeps
       *  one mark there — an amber flask, said in full in its title and accessible name. Hidden
       *  whenever the full sidebar shows (the block itself says 「试验」 there). */}
      {inTrialWorkspace ? (
        <span
          className="sidebar-rail-trial"
          role="img"
          aria-label={t('试验工作区', 'Trial workspace')}
          title={t(
            '试验工作区：管理员智能体在这里试做，结果要经人审阅、应用管理员提案后才进入正式工作区',
            'Trial workspace: the admin agent tries things here; results reach a regular workspace only once a person reviews and applies an admin proposal',
          )}
          data-testid="sidebar-rail-trial"
        >
          <Icon name="flask" size="s" />
        </span>
      ) : null}

      {/* S8/P3-1 (console redesign V1): a bordered block distinct from the brand row — the name
       *  (or, with >1 membership, the `workspace-switcher` select) plus a "工作区 · 角色" caption.
       *  Previously the workspace name/switcher and role badge lived inside `.sidebar-brand-text`,
       *  a plain text row under the product name that read as a small pill rather than the
       *  console's own primary scope selector — screenshot review of the P3 design artboards. */}
      {onSettings ? (
        // Batch 2 (design review P2-7): 我的智能体 and 连接 are this workspace's — the block names it.
        <div className="sidebar-workspace-block" data-testid="sidebar-settings-block">
          <span className="sidebar-workspace-name">
            {t(SETTINGS_SHELL_TITLE.zh, SETTINGS_SHELL_TITLE.en)}
          </span>
          <span className="sidebar-workspace-caption">
            <span className="truncate" title={hasWorkspace ? workspaceName : undefined}>
              {hasWorkspace ? workspaceName : t('你的账户', 'Your account')}
            </span>
          </span>
        </div>
      ) : onPlatform ? (
        <div className="sidebar-workspace-block" data-testid="sidebar-platform-block">
          <span className="sidebar-workspace-name">
            {t(PLATFORM_SHELL_TITLE.zh, PLATFORM_SHELL_TITLE.en)}
          </span>
          <span className="sidebar-workspace-caption">
            <span>{t('全平台', 'Platform-wide')}</span>
          </span>
        </div>
      ) : (
        <div className="sidebar-workspace-block">
          {showSwitcher ? (
            <Select
              aria-label={t('切换工作区', 'Switch workspace')}
              data-testid="workspace-switcher"
              className="sidebar-workspace-select"
              value={selectedWorkspaceId ?? ''}
              disabled={switchingWorkspace === true}
              onChange={(event) => onSwitchWorkspace?.(event.target.value)}
            >
              {(memberships ?? []).map((m) => (
                <option key={m.workspaceId} value={m.workspaceId}>
                  {`${workspaceNameWithPurpose(m.workspaceName, m.workspacePurpose, t)} (${roleLabel(m.role, t)})`}
                </option>
              ))}
            </Select>
          ) : (
            <span className="sidebar-workspace-name" title={workspaceName}>
              {workspaceName}
            </span>
          )}
          <span className="sidebar-workspace-caption">
            <span>{t('工作区', 'Workspace')}</span>
            <span aria-hidden>·</span>
            {inTrialWorkspace ? (
              <>
                <span
                  title={t(
                    '试验工作区：管理员智能体在这里试做，结果要经人审阅、应用管理员提案后才进入正式工作区',
                    'Trial workspace: the admin agent tries things here; results reach a regular workspace only once a person reviews and applies an admin proposal',
                  )}
                >
                  <StatusChip
                    machine="workspacePurpose"
                    status="admin_trial"
                    size="s"
                    testId="sidebar-workspace-trial"
                  />
                </span>
                <span aria-hidden>·</span>
              </>
            ) : null}
            {role.kind === 'known' ? (
              // Legacy sweep (console batch, 2026-10-16): the tooltip names the role in words; the
              // raw value stays machine-readable on `data-role` (e2e journey ⑧ keys on it).
              <span
                data-testid="role-badge"
                data-role={role.role}
                title={t(`角色：${roleLabel(role.role, t)}`, `Role: ${roleLabel(role.role, t)}`)}
              >
                <StatusChip machine="role" status={role.role} size="s" />
              </span>
            ) : (
              <span
                className={`role-badge ${ROLE_BADGE_CLASS[role.role]}`}
                data-testid="role-badge"
                title={t(
                  `推断的角色：${inferredRoleLabel(role.role, t)}（工作区信息还没读到）`,
                  `Inferred role: ${inferredRoleLabel(role.role, t)} (workspace details not read yet)`,
                )}
              >
                {inferredRoleLabel(role.role, t)}
              </span>
            )}
          </span>
        </div>
      )}

      {onSettings ? null : (
        <SidebarActions
          bell={bell && !onPlatform}
          onPlatform={onPlatform}
          rail={rail}
          back={
            onPlatform && hasWorkspace
              ? { href: hrefs.today(), label: t('返回工作区', 'Back to workspace') }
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
        {groups.map(({ group, items }) => (
          <NavSectionGroup
            key={group.id}
            title={
              group.titleZh !== null && group.titleEn !== null
                ? t(group.titleZh, group.titleEn)
                : null
            }
            testId={`nav-section-${group.id}`}
          >
            {items.map((item) => renderNavItem(item, active, badges, t, rail))}
          </NavSectionGroup>
        ))}
      </nav>

      <div className="sidebar-footer">
        <div className="conn-status" title={`Kernel connection: ${STATUS_LABEL[wsStatus].en}`}>
          <span className={`conn-dot conn-dot-${wsStatus}`} aria-hidden />
          <span
            className="conn-status-label"
            data-status={wsStatus}
            data-testid={wsStatusTestId ? 'ws-status' : undefined}
          >
            {t(STATUS_LABEL[wsStatus].zh, STATUS_LABEL[wsStatus].en)}
          </span>
          {kernelVersion ? (
            <span
              className="sidebar-version mono"
              title={`Kernel version ${kernelVersion}`}
              data-testid="kernel-version"
            >
              {kernelVersion}
            </span>
          ) : null}
        </div>
        <UserMenu
          currentUser={currentUser ?? null}
          roleText={footerRole}
          workspaceText={onPlatform || !hasWorkspace ? null : workspaceName}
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
  const roleSeesItem = (item: NavItem) =>
    role.kind !== 'known' || roleMayOpen(role.role, item.href);
  const hasWorkspace = authMode === 'apiKey' || selectedWorkspaceId != null;
  const groupItems = (group: NavGroup): readonly NavItem[] => {
    if (group.surface === 'platform') return isAdmin ? group.items : [];
    // Batch 2: 我的智能体 and 连接 are a workspace's — not offered with none in scope.
    if (group.surface === 'settings') {
      return group.items.filter(
        (item) =>
          (hasWorkspace || (item.section !== 'agent' && item.section !== 'connections')) &&
          roleSeesItem(item),
      );
    }
    if ((group.id === 'capability' || group.id === 'manage') && !showGovern) return [];
    return group.items.filter(roleSeesItem);
  };
  return NAV_GROUPS.filter((group) => group.surface === surface)
    .map((group) => ({ group, items: groupItems(group) }))
    .filter(({ items }) => items.length > 0);
}

/**
 * The shell board's header row (batch 1b): 新对话, 搜索 (⌘K) and the 「等你决定」 bell, under the
 * workspace block. The platform shell has 「返回工作区」 in 新对话's place, then 搜索. On the icon rail each is an icon with its
 * name in a tooltip; the ≤960px drawer leaves the bell to the top bar, which shows it with the
 * drawer closed.
 */
function SidebarActions({
  bell,
  onPlatform,
  rail,
  back,
}: {
  readonly bell: boolean;
  readonly onPlatform: boolean;
  readonly rail: boolean;
  /** 「返回工作区」 in the platform shell (for someone with a workspace): it takes the row 新对话
   *  takes in the workspace console, so the platform groups start one row higher (legacy 1023,
   *  nav-fold — with it on its own row the last group sat under the fold at 900px tall). */
  readonly back: { readonly href: string; readonly label: string } | null;
}) {
  const t = useT();
  const { newChat, creatingChat, openPalette, singleKeys } = useShellActions();
  const searchName = t(`搜索（${modLabel()}K）`, `Search (${modLabel()}K)`);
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
      {newChat !== null && !onPlatform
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
      {withRailTip(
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
      {bell ? <DecisionsBell /> : null}
    </div>
  );
}

/** Batch 6 (D8): the sidebar's collapse toggle, at the end of the brand row (under the mark on the
 *  rail). Its name says what a press does; the tooltip adds the shortcut. */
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
  /** The WS connection dot + `data-testid="ws-status"` label — a product gap the S8 W1-A3 follow-up
   *  closed, not a testing convenience: at ≤960px the wide `<aside>` (the only place this used to
   *  render) is gone, so without it here the connection state was invisible on a narrow screen
   *  whenever the drawer is closed, which is most of the time. This is the sole `ws-status` in the
   *  DOM at this width — `NavDrawer` suppresses its own copy's testid (`SidebarContent`'s
   *  `wsStatusTestId={false}`) so opening the drawer never makes the testid ambiguous. */
  readonly wsStatus: WsConnectionStatus;
  /** Opens `NavDrawer`. `AppShell` owns the open/close state (both components are siblings, not
   *  parent/child) so a route change can close the drawer without this component knowing about
   *  routing. */
  readonly onOpenMenu: () => void;
  /** Batch 1b: the 「等你决定」 bell — not on a platform page (the sidebar's rule). */
  readonly showBell?: boolean;
  /** A platform admin on a platform page: the identity line says 「平台管理 · 全平台」 as the wide
   *  sidebar's header does, not the workspace the reader came from (D1: the shell says the scope). */
  readonly onPlatform?: boolean;
}

/** Legacy 572: a workspace may be named after the product itself; the top bar then says it once,
 *  not 「NextTime AI · NextTime AI」. */
const PRODUCT_NAME = 'NextTime AI';

function roleText(role: WorkspaceRole, t: Translate): string {
  return role.kind === 'known' ? roleLabel(role.role, t) : inferredRoleLabel(role.role, t);
}

/**
 * components/shell/MobileTopBar (S8 W1-A3, audit S2 "≤960 侧栏收成 21 个无文字图标"): the ≤960px
 * replacement for the icon rail — a single sticky row with the menu button that opens `NavDrawer`
 * (`data-testid="nav-open"`, the hook Playwright/journey helpers use to reach the full nav at this
 * width), the current page's title as the prominent line, a second, smaller line carrying the
 * three pieces of identity the old rail dropped entirely (product name, workspace name, role), and
 * the WS connection indicator (see `MobileTopBarProps.wsStatus`'s own doc comment — a follow-up
 * fix, not part of the original S2 cut). Rendered by `AppShell` in place of `Sidebar` — never both
 * at once, so there is exactly one `nav-<section>` set of testids in the DOM at any given viewport
 * (the wide `<aside>`'s, or once opened, the drawer's).
 */
export function MobileTopBar({
  pageTitle,
  workspaceName,
  workspacePurpose,
  role,
  wsStatus,
  onOpenMenu,
  showBell = true,
  onPlatform = false,
}: MobileTopBarProps) {
  const t = useT();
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
      <Button
        variant="ghost"
        size="s"
        icon="menu"
        iconOnly
        aria-label={t('打开导航菜单', 'Open navigation menu')}
        data-testid="nav-open"
        onClick={onOpenMenu}
      />
      <div className="mobile-topbar-text">
        <span className="mobile-topbar-title truncate">{pageTitle}</span>
        <span className="mobile-topbar-sub truncate">{identity.join(' · ')}</span>
      </div>
      {showBell ? <DecisionsBell /> : null}
      <div className="conn-status" title={`Kernel connection: ${STATUS_LABEL[wsStatus].en}`}>
        <span className={`conn-dot conn-dot-${wsStatus}`} aria-hidden />
        <span className="conn-status-label" data-status={wsStatus} data-testid="ws-status">
          {t(STATUS_LABEL[wsStatus].zh, STATUS_LABEL[wsStatus].en)}
        </span>
      </div>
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
 * same `SidebarContent` the wide sidebar renders, so every group title, the workspace switcher,
 * the current user and sign-out that the icon rail hid are all present and labelled. `AppShell`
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
        {/* wsStatusTestId={false}: MobileTopBar (always mounted at this width, unlike this
         *  drawer) already carries the DOM's one `ws-status` testid — see its own doc comment. */}
        <SidebarContent {...sidebarProps} wsStatusTestId={false} bell={false} />
      </SheetContent>
    </Sheet>
  );
}

/** The counts nav items carry: what waits on 待我审批 — actions, connection requests and admin
 *  proposals alike (batch 3, D3). Admin proposals were counted on 能力目录 before (S11 AA4e); they
 *  are 审批中心's now (batch 4b), so 能力目录 carries no count. */
interface NavBadges {
  readonly approvals: number | null;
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
  const count = item.section === 'approvals' ? badges.approvals : null;
  const badge = count !== null && count > 0;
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
      {/* item.icon is a plain string on NavItem (lib/nav.ts — that file must not import
       *  components/ui/Icon.js itself, scripts/guards/legacy-ui-importers.json only shrinks); cast
       *  back to IconName at this one render call. */}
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

interface UserMenuProps {
  readonly currentUser: { readonly displayName: string; readonly login?: string } | null;
  /** The footer's second half, 「name · role」 — `null` when there is no role worth saying. */
  readonly roleText: string | null;
  /** The workspace in scope, named in the menu's identity rows — `null` in the platform shell and
   *  without a workspace. */
  readonly workspaceText: string | null;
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
  // role included — 「账户菜单：Ada · 所有者」, not 「账户菜单：Ada」 beside 「Ada · 所有者」.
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
          {name !== null ? (
            <span className="sidebar-user-name truncate" data-testid="current-user">
              {identity}
            </span>
          ) : (
            <span className="sidebar-user-name truncate">{t('账户', 'Account')}</span>
          )}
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
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
