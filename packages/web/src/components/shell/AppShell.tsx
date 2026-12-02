import { type ReactNode, useEffect, useState } from 'react';
import {
  AdminProposalCountProvider,
  useAdminProposalCount,
} from '../../hooks/useAdminProposalCount.js';
import { useCapability } from '../../hooks/useCapability.js';
import { DecisionsProvider, useDecisions } from '../../hooks/useDecisions.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import { useWsStatus } from '../../hooks/useWsStatus.js';
import type { WireMembership, WireUser } from '../../lib/auth-api.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { keepDraftsOf } from '../../lib/drafts.js';
import { useExplorerAvailable } from '../../lib/explorer-probe.js';
import type { WorkspaceInfo } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor, surfaceOf } from '../../lib/nav.js';
import type { NavSection } from '../../lib/router.js';
import { MobileTopBar, NavDrawer, Sidebar, scopedWorkspacePurpose } from './Sidebar.js';
import { ShellActionsProvider } from './shell-actions.js';
import { useKernelVersion } from './useKernelVersion.js';
import { useNarrowViewport } from './useNarrowViewport.js';
import { useShellCommands } from './useShellCommands.js';

/** ≤960px: `MobileTopBar` + `NavDrawer` replace `Sidebar` (S8 W1-A3, audit S2). Above it nothing
 *  changes — the icon rail in the (960px, 1100px] range is `Sidebar`'s own CSS, untouched here. */
const NARROW_BREAKPOINT_PX = 960;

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
  readonly onSwitchWorkspace?: (workspaceId: string) => void;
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
  const { workspaceName, role, principalId } = useWorkspaceIdentity(http);
  // Console redesign batch 1b (D10): 「等你决定」, read once here — the bell, 今天 and 待我审批's
  // badge (its action approvals, until the approvals center holds every kind) read this result.
  const decisions = useDecisions(http, pushes, principalId, adminProposalCount);
  const pendingCount = decisions.actionCount;
  // Legacy 658 (#501 P3-1 on #1023): an API-key session learns who it is here; drafts another
  // principal left on this tab go. A cookie session does it at sign-in (`useSessionMachine`).
  useEffect(() => {
    if (authMode === 'apiKey' && principalId !== null) keepDraftsOf([principalId]);
  }, [authMode, principalId]);
  const kernelVersion = useKernelVersion(http, platformRole === 'admin');
  // S6-C (§5.7): hide the third-party Explorer link while caddy serves the "bundle not built"
  // placeholder; the native 图谱 page is always there.
  const explorerAvailable = useExplorerAvailable();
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
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Closes the drawer on navigation (kit/sheet's own doc comment on `NavDrawer`) when `active`
  // changes; a click on the current section's own link changes nothing here, so `NavDrawer` also
  // closes itself on any nav link click.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only `active` should retrigger this
  useEffect(() => setDrawerOpen(false), [active]);
  const pageTitle = breadcrumbFor(active, t).at(-1)?.label ?? '';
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
    onSwitchWorkspace,
    isAdmin,
    onPlatform: isAdmin && surfaceOf(active) === 'platform',
  });
  const sidebarProps = {
    active,
    pendingCount,
    adminProposalCount,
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
    explorerAvailable,
    kernelVersion,
    currentUser,
  };
  return (
    <DecisionsProvider value={decisions}>
      <ShellActionsProvider value={shell.actions}>
        <div className="shell">
          {isNarrow ? (
            <MobileTopBar
              pageTitle={pageTitle}
              workspaceName={workspaceName}
              workspacePurpose={scopedWorkspacePurpose(memberships, selectedWorkspaceId)}
              role={role}
              wsStatus={wsStatus}
              onOpenMenu={() => setDrawerOpen(true)}
              showBell={surfaceOf(active) !== 'platform'}
            />
          ) : (
            <Sidebar {...sidebarProps} />
          )}
          <main className="main">
            <AdminProposalCountProvider value={adminProposalCount}>
              {children}
            </AdminProposalCountProvider>
          </main>
        </div>
        {isNarrow ? (
          <NavDrawer open={drawerOpen} onOpenChange={setDrawerOpen} {...sidebarProps} />
        ) : null}
        {shell.overlays}
      </ShellActionsProvider>
    </DecisionsProvider>
  );
}
