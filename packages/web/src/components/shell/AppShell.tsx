import { ROLE_VALUES, type Role } from '@nexttime/shared';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import {
  AdminProposalCountProvider,
  useAdminProposalCount,
} from '../../hooks/useAdminProposalCount.js';
import { useCapability } from '../../hooks/useCapability.js';
import { DecisionsProvider, useDecisions } from '../../hooks/useDecisions.js';
import { NotificationsProvider, useNotifications } from '../../hooks/useNotifications.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import { useWsStatus } from '../../hooks/useWsStatus.js';
import type { WireMembership, WireUser } from '../../lib/auth-api.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import type { WorkspaceInfo } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { workspaceNameWithPurpose } from '../../lib/labels.js';
import { breadcrumbFor, navItemOf, surfaceOf } from '../../lib/nav.js';
import { rememberWorkspace } from '../../lib/recent-workspaces.js';
import { navHrefFor } from '../../lib/route-access.js';
import { type NavSection, hrefs } from '../../lib/router.js';
import { loadSidebarCollapsed, saveSidebarCollapsed } from '../../lib/shortcuts.js';
import { useApiKeyDraftBoundary } from '../../session/useApiKeyDraftBoundary.js';
import { useToast } from '../kit/toast.js';
import { ConnectionBar, useConnectionDown } from './ConnectionBar.js';
import { MobileTopBar, NavDrawer, Sidebar, scopedWorkspacePurpose } from './Sidebar.js';
import { ShellActionsProvider } from './shell-actions.js';
import { TopBarSlotsProvider } from './top-bar-slots.js';
import { useKernelVersion } from './useKernelVersion.js';
import { useNarrowViewport } from './useNarrowViewport.js';
import { useShellCommands } from './useShellCommands.js';

/** ≤960px: `MobileTopBar` + `NavDrawer` replace `Sidebar` (S8 W1-A3, audit S2). Above it the
 *  sidebar is full or the icon rail: `data-rail` on `.shell` and `.sidebar` (styles/shell.css). */
const NARROW_BREAKPOINT_PX = 960;
/** At or below this width the sidebar is the icon rail whatever the reader chose (no room). */
const RAIL_BREAKPOINT_PX = 1100;

/** The 「已回到今天」 notice a workspace switch owes the reader once the other workspace is open.
 *  Kept outside the component: `App` keys the session's tree by its generation, so a switch that
 *  opens replaces this shell with a new one, and a ref would not outlive it (external review
 *  2026-12-05 X1). Each switch clears it first. */
let pendingSwitchNotice: { readonly workspaceId: string; readonly text: string } | null = null;

export interface AppShellProps {
  readonly active: NavSection;
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
  /** `session.ws`: the header's 新对话 and the palette's recent chats (chat-group calls). Without
   *  it the shell offers neither. */
  readonly chatClient?: CapabilityCaller;
  readonly authMode: 'apiKey' | 'cookie';
  readonly onLogout: () => void;
  /** Cookie-mode only (S4.1) — see `Sidebar`'s own doc comment on the workspace switcher. */
  readonly memberships?: readonly WireMembership[];
  readonly selectedWorkspaceId?: string | null;
  /** `destination`: where to land once the new workspace is open (`useSessionMachine`). */
  readonly onSwitchWorkspace?: (workspaceId: string, destination?: string) => void;
  /** A switch is in flight — the Sidebar disables its switcher so a second pick cannot race. */
  readonly switchingWorkspace?: boolean;
  /** P-A1: `session.user?.platformRole` — `undefined` for an apiKey session. Threaded straight to
   *  the Sidebar, which uses it to gate the 平台 group. */
  readonly platformRole?: 'admin' | 'user';
  /** S6-A0: the signed-in cookie user (`session.user`) for the footer's "current user" line. An
   *  apiKey session has none — the shell then falls back to `get_workspace.caller.displayName`. */
  readonly user?: WireUser | null;
  readonly children: ReactNode;
}

/** components/shell/AppShell: sidebar + main. Pages render inside `main` and own their `.page`.
 *  S6-A0 (§5.9 "壳与导航"): also resolves the footer's kernel version (admin only —
 *  `useKernelVersion`) and current user for the Sidebar. S8 W1-A3 (audit S2): ≤960px swaps
 *  `Sidebar` for `MobileTopBar` + `NavDrawer` — same nav props, forwarded to whichever renders. */
export function AppShell({
  active,
  http,
  pushes,
  chatClient,
  authMode,
  onLogout,
  memberships,
  selectedWorkspaceId,
  onSwitchWorkspace,
  switchingWorkspace,
  platformRole,
  user,
  children,
}: AppShellProps) {
  // S11 AA4e: admin proposals waiting for this workspace's owner — the 能力目录 badge here, and the
  // pages under the shell read the same number (`useAdminProposalCountValue`).
  const adminProposalCount = useAdminProposalCount(http, pushes);
  const wsStatus = useWsStatus(pushes);
  const disconnected = useConnectionDown(wsStatus);
  const { workspaceName, role, principalId } = useWorkspaceIdentity(http);
  // Console redesign batch 1b (D10): 「等你决定」, read once here — the bell, 今天 and 审批中心's
  // badge (its action approvals, until the approvals center holds every kind) read this result.
  const decisions = useDecisions(http, pushes, principalId, adminProposalCount);
  // CB7 (C-007): the reader's own notifications — the bell's 通知, read once here too.
  const notifications = useNotifications(http, pushes);
  // Batch 3 (D3): 审批中心 is 审批中心 — its badge counts every tab: the actions, the connection
  // requests and the admin proposals (`decisionCounts`'s 审批 figure). Without the actions queue
  // (a role that does not read it) there is no badge, as before.
  const pendingCount = decisions.actionCount === null ? null : decisions.counts.approvals;
  // Legacy 658: an API-key session learns who it is here; drafts another principal left on this
  // tab go (session/useApiKeyDraftBoundary, C-004).
  useApiKeyDraftBoundary(authMode, principalId);
  const kernelVersion = useKernelVersion(http, platformRole === 'admin');
  // A second read of the same key as `useWorkspaceIdentity`'s `get_workspace` — served warm from
  // hooks/useCapability's per-caller cache while it refreshes, so the footer never flashes, but
  // still one extra request per shell mount. `caller.displayName` is the apiKey session's only
  // source of "who am I"; exposing it from `useWorkspaceIdentity` (hooks/, another lane) would
  // remove this read.
  const workspace = useCapability<WorkspaceInfo>(http, 'get_workspace');
  const currentUser = user
    ? { displayName: user.displayName, login: user.login }
    : workspace.state.status === 'ready'
      ? { displayName: workspace.state.data.caller.displayName }
      : null;
  const t = useT();
  const isNarrow = useNarrowViewport(NARROW_BREAKPOINT_PX);
  // Batch 6 (D8): above 1100px the reader can collapse the sidebar to the icon rail (⌘\, the
  // button at its top, ⌘K) and the choice is kept in this browser; (960px, 1100px] is always the
  // rail and ≤960px the drawer, so there it cannot be toggled.
  const forcedRail = useNarrowViewport(RAIL_BREAKPOINT_PX);
  const [collapsed, setCollapsed] = useState(loadSidebarCollapsed);
  const toggleSidebar = useCallback(() => {
    setCollapsed((current) => {
      saveSidebarCollapsed(!current);
      return !current;
    });
  }, []);
  const rail = !isNarrow && (forcedRail || collapsed);
  const canToggleSidebar = !isNarrow && !forcedRail;
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Batch 13c: an open chat's title and menu stand in the ≤960px top bar.
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null);
  const [endSlot, setEndSlot] = useState<HTMLElement | null>(null);
  const topBarSlots = useMemo(
    () => (titleSlot !== null && endSlot !== null ? { title: titleSlot, end: endSlot } : null),
    [titleSlot, endSlot],
  );
  // Closes the drawer on navigation (kit/sheet's own doc comment on `NavDrawer`) when `active`
  // changes; a click on the current section's own link changes nothing here, so `NavDrawer` also
  // closes itself on any nav link click.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only `active` should retrigger this
  useEffect(() => setDrawerOpen(false), [active]);
  const pageTitle = breadcrumbFor(active, t).at(-1)?.label ?? '';
  // Batch 1b (design review P2-5): a switch keeps the reader on this page when their role in the
  // other workspace opens it (at the page's own start: an item open here is not there), and
  // otherwise lands on 今天 and says why, once the new workspace is open (`pendingSwitchNotice`).
  const toast = useToast();
  const switchTo = useCallback(
    (workspaceId: string) => {
      if (onSwitchWorkspace === undefined) return;
      const target = memberships?.find((m) => m.workspaceId === workspaceId);
      const item = navItemOf(active);
      const targetRole = (ROLE_VALUES as readonly string[]).includes(target?.role ?? '')
        ? (target?.role as Role)
        : null;
      pendingSwitchNotice = null;
      const itemHref =
        item !== undefined && targetRole !== null ? navHrefFor(targetRole, item) : null;
      let destination = hrefs.today();
      if (item !== undefined && surfaceOf(active) === 'platform') {
        destination = item.href;
      } else if (itemHref !== null) {
        destination = itemHref;
      } else if (item !== undefined && item.section !== 'today' && target !== undefined) {
        const name = workspaceNameWithPurpose(target.workspaceName, target.workspacePurpose, t);
        const page = t(item.label, item.sub);
        pendingSwitchNotice = {
          workspaceId,
          text: t(
            `你在「${name}」里打不开「${page}」，已回到今天`,
            `You cannot open ${page} in ${name}, so you are on Today`,
          ),
        };
      }
      onSwitchWorkspace(workspaceId, destination);
    },
    [onSwitchWorkspace, memberships, active, t],
  );
  // Batch 2: 设置's 「返回…」 goes back to the last page outside it — kept as the reader moves.
  const [settingsReturn, setSettingsReturn] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (surfaceOf(active) !== 'settings') setSettingsReturn(window.location.hash || undefined);
  }, [active]);
  // The workspace in use is the most recent one (the palette's 切换工作区 order).
  // Legacy 1024: the signed-in user's own list; an API-key session (no user) keeps none.
  const userId = user?.id;
  useEffect(() => {
    if (selectedWorkspaceId && userId !== undefined) rememberWorkspace(userId, selectedWorkspaceId);
  }, [selectedWorkspaceId, userId]);
  useEffect(() => {
    const notice = pendingSwitchNotice;
    if (notice !== null && notice.workspaceId === selectedWorkspaceId) {
      pendingSwitchNotice = null;
      toast.push({ tone: 'info', title: notice.text });
    }
  }, [selectedWorkspaceId, toast]);
  // Batch 1b: 新对话, ⌘K, 切换工作区…, 快捷键 — for the header, the user menu and the keyboard.
  const isAdmin = platformRole === 'admin';
  const shell = useShellCommands({
    http,
    chatClient,
    active,
    role,
    authMode,
    memberships,
    selectedWorkspaceId,
    userId,
    onSwitchWorkspace: onSwitchWorkspace !== undefined ? switchTo : undefined,
    isAdmin,
    onPlatform: isAdmin && surfaceOf(active) === 'platform',
    sidebar: canToggleSidebar ? { collapsed, toggle: toggleSidebar } : null,
  });
  const sidebarProps = {
    active,
    pendingCount,
    goalCount: decisions.counts.goals,
    workspaceName,
    role,
    authMode,
    onLogout,
    memberships,
    selectedWorkspaceId,
    onSwitchWorkspace: onSwitchWorkspace !== undefined ? switchTo : undefined,
    switchingWorkspace,
    platformRole,
    kernelVersion,
    currentUser,
    userId,
    settingsReturn,
  };
  return (
    <DecisionsProvider value={decisions}>
      <NotificationsProvider value={notifications}>
        <ShellActionsProvider value={shell.actions}>
          <div
            className="shell"
            data-rail={rail || undefined}
            data-disconnected={disconnected || undefined}
          >
            {isNarrow ? (
              <MobileTopBar
                pageTitle={pageTitle}
                workspaceName={workspaceName}
                workspacePurpose={scopedWorkspacePurpose(memberships, selectedWorkspaceId)}
                role={role}
                onOpenMenu={() => setDrawerOpen(true)}
                inWorkspace={surfaceOf(active) === 'workspace'}
                onPlatform={isAdmin && surfaceOf(active) === 'platform'}
                titleSlotRef={setTitleSlot}
                endSlotRef={setEndSlot}
              />
            ) : (
              <Sidebar
                {...sidebarProps}
                rail={rail}
                onToggleRail={canToggleSidebar ? toggleSidebar : undefined}
              />
            )}
            <main className="main">
              <ConnectionBar status={wsStatus} down={disconnected} />
              <AdminProposalCountProvider value={adminProposalCount}>
                <TopBarSlotsProvider value={topBarSlots}>{children}</TopBarSlotsProvider>
              </AdminProposalCountProvider>
            </main>
          </div>
          {isNarrow ? (
            <NavDrawer open={drawerOpen} onOpenChange={setDrawerOpen} {...sidebarProps} />
          ) : null}
          {shell.overlays}
        </ShellActionsProvider>
      </NotificationsProvider>
    </DecisionsProvider>
  );
}
