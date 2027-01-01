import { ROLE_VALUES, type Role } from '@nexttime/shared';
import { lazy, useCallback, useEffect, useState } from 'react';
import { RouteBoundary } from './components/RouteBoundary.js';
import { SettingsAccountPage } from './components/settings/SettingsAccountPage.js';
import { SettingsAppearancePage } from './components/settings/SettingsAppearancePage.js';
import { SettingsSecurityPage } from './components/settings/SettingsSecurityPage.js';
import { AppShell } from './components/shell/AppShell.js';
import { scopedWorkspacePurpose } from './components/shell/Sidebar.js';
import { EmptyState } from './components/ui/EmptyState.js';
import { useToast } from './components/ui/Toast.js';
import { RouteAccessProvider, useCanOpen } from './hooks/useCanOpen.js';
import { usePushToasts } from './hooks/usePushToasts.js';
import { hashPath } from './hooks/useRenderedPath.js';
import { useWorkspaceIdentity } from './hooks/useWorkspaceIdentity.js';
import type { MeResult, SessionResult, WireUser } from './lib/auth-api.js';
import { describeError, errorToast } from './lib/errors.js';
import { type Translate, useT } from './lib/i18n.js';
import { roleMayOpen } from './lib/route-access.js';
import {
  type Route,
  hrefs,
  isPackTab,
  navigate,
  readApprovalsTab,
  readCheckpoint,
  routeFromHash,
  sectionOf,
} from './lib/router.js';
import { reloadIntoWorkspace } from './lib/session.js';
import type { Session } from './session/types.js';
import type { WorkspaceSwitchFailure } from './session/useSessionMachine.js';

/**
 * Every page below `AccountPage` is `React.lazy` (S8 W1-A5, leftover 49: the main JS chunk was
 * 806 kB raw / 228 kB gzip with all of them imported eagerly here — `MessageBody.tsx`'s own doc
 * comment on `react-markdown` set the precedent this follows). `AccountPage` is the one exception:
 * it is also reachable from `App.tsx`'s *unauthenticated* `noWorkspace` state (a cookie admin with
 * no workspace membership can still reach `#/me/account`), so it stays a static import — same as
 * `LoginPage`/`ChangePasswordPage`/`NoWorkspacePage`, kept eager there for fast first paint — and
 * both call sites share the same module/chunk rather than one static and one dynamic copy of it.
 *
 * `vite.config.ts`'s `manualChunks` groups every `components/platform/*` module (this file's nine
 * `platform*Page` imports) into one `platform` output chunk — the platform section is one admin
 * flow a reader moves through page to page, so bundling it as one fetch avoids a chunk-per-click
 * waterfall; the ten-way split still exists as separate `React.lazy` boundaries (so visiting only
 * `#/platform/overview` never pays for `PlatformAuditPage`'s *own* code needed once its chunk is
 * fetched, cases below just share the one physical file). `react`/`react-dom` go into their own
 * stable `vendor-react` chunk in the same config, so a page chunk's content hash does not change
 * (and its cache does not invalidate) on a release that only touched page code, or only bumped a
 * dependency version — `vendor-react` is already part of the eager initial load (needed to boot
 * at all) so this adds no extra request. The same config also carves out a `vendor-radix` chunk
 * for every `@radix-ui/*` module; nothing on this branch imports one yet (`components/kit/button`,
 * `dialog`, `sheet`, `tooltip` are primitives built ahead of their consumers, W1-A0) — the rule is
 * there so the next kit component that lands in a page (W1-A3 wires tooltip; more will follow)
 * gets its Radix code split from that page's own chunk instead of inflating it, per-page, forever.
 */
const MemberAgentPage = lazy(() =>
  import('./components/members/MemberAgentPage.js').then((m) => ({ default: m.MemberAgentPage })),
);
const AgentProfilePage = lazy(() =>
  import('./components/AgentProfilePage.js').then((m) => ({ default: m.AgentProfilePage })),
);
const ApprovalQueuePage = lazy(() =>
  import('./components/ApprovalQueuePage.js').then((m) => ({ default: m.ApprovalQueuePage })),
);
const AuditPage = lazy(() =>
  import('./components/AuditPage.js').then((m) => ({ default: m.AuditPage })),
);
const CatalogPage = lazy(() =>
  import('./components/CatalogPage.js').then((m) => ({ default: m.CatalogPage })),
);
const PacksPage = lazy(() =>
  import('./components/catalog/PacksPage.js').then((m) => ({ default: m.PacksPage })),
);
const EvaluationPage = lazy(() =>
  import('./components/evaluation/EvaluationPage.js').then((m) => ({ default: m.EvaluationPage })),
);
// Console redesign batch 2 (refactor plan §4.3): 设置's groups. 账户 and 安全 stay in the main chunk
// with `AccountPage`, whose forms they reuse; the others are their own chunks.
const SettingsConnectionsPage = lazy(() =>
  import('./components/settings/SettingsConnectionsPage.js').then((m) => ({
    default: m.SettingsConnectionsPage,
  })),
);
// Console redesign batch 1b (D7): 今天, where the console opens.
const TodayPage = lazy(() =>
  import('./components/today/TodayPage.js').then((m) => ({ default: m.TodayPage })),
);
const ChatListPage = lazy(() =>
  import('./components/ChatListPage.js').then((m) => ({ default: m.ChatListPage })),
);
const ChatPage = lazy(() =>
  import('./components/ChatPage.js').then((m) => ({ default: m.ChatPage })),
);
const SystemsPage = lazy(() =>
  import('./components/systems/SystemsPage.js').then((m) => ({ default: m.SystemsPage })),
);
const MembersPage = lazy(() =>
  import('./components/MembersPage.js').then((m) => ({ default: m.MembersPage })),
);
const ModelsPage = lazy(() =>
  import('./components/ModelsPage.js').then((m) => ({ default: m.ModelsPage })),
);
const GoalsPage = lazy(() =>
  import('./components/goals/GoalsPage.js').then((m) => ({ default: m.GoalsPage })),
);
const CheckpointLanding = lazy(() =>
  import('./components/checkpoints/CheckpointLanding.js').then((m) => ({
    default: m.CheckpointLanding,
  })),
);
const GoalDetailPage = lazy(() =>
  import('./components/goals/GoalDetailPage.js').then((m) => ({ default: m.GoalDetailPage })),
);
const NotificationsPage = lazy(() =>
  import('./components/notifications/NotificationsPage.js').then((m) => ({
    default: m.NotificationsPage,
  })),
);
const TasksPage = lazy(() =>
  import('./components/TasksPage.js').then((m) => ({ default: m.TasksPage })),
);
const TriggersPage = lazy(() =>
  import('./components/triggers/TriggersPage.js').then((m) => ({ default: m.TriggersPage })),
);
const TriggerDetailPage = lazy(() =>
  import('./components/triggers/TriggerDetailPage.js').then((m) => ({
    default: m.TriggerDetailPage,
  })),
);
const TriggerFormPage = lazy(() =>
  import('./components/triggers/TriggerFormPage.js').then((m) => ({
    default: m.TriggerFormPage,
  })),
);
const GraphPage = lazy(() =>
  import('./components/graph/GraphPage.js').then((m) => ({ default: m.GraphPage })),
);
const PlatformAuditPage = lazy(() =>
  import('./components/platform/PlatformAuditPage.js').then((m) => ({
    default: m.PlatformAuditPage,
  })),
);
const PlatformIntegrationsPage = lazy(() =>
  import('./components/platform/PlatformIntegrationsPage.js').then((m) => ({
    default: m.PlatformIntegrationsPage,
  })),
);
const PlatformModelsPage = lazy(() =>
  import('./components/platform/PlatformModelsPage.js').then((m) => ({
    default: m.PlatformModelsPage,
  })),
);
const PlatformAdminProposalsPage = lazy(() =>
  import('./components/platform/PlatformAdminProposalsPage.js').then((m) => ({
    default: m.PlatformAdminProposalsPage,
  })),
);
const PlatformAdminAgentPage = lazy(() =>
  import('./components/platform/PlatformAdminAgentPage.js').then((m) => ({
    default: m.PlatformAdminAgentPage,
  })),
);
const PlatformModulesPage = lazy(() =>
  import('./components/platform/PlatformModulesPage.js').then((m) => ({
    default: m.PlatformModulesPage,
  })),
);
const PlatformOverviewPage = lazy(() =>
  import('./components/platform/PlatformOverviewPage.js').then((m) => ({
    default: m.PlatformOverviewPage,
  })),
);
const PlatformResiduePage = lazy(() =>
  import('./components/platform/PlatformResiduePage.js').then((m) => ({
    default: m.PlatformResiduePage,
  })),
);
const PlatformRuntimePage = lazy(() =>
  import('./components/platform/PlatformRuntimePage.js').then((m) => ({
    default: m.PlatformRuntimePage,
  })),
);
const PlatformSettingsPage = lazy(() =>
  import('./components/platform/PlatformSettingsPage.js').then((m) => ({
    default: m.PlatformSettingsPage,
  })),
);
const PlatformStatusPage = lazy(() =>
  import('./components/platform/PlatformStatusPage.js').then((m) => ({
    default: m.PlatformStatusPage,
  })),
);
const PlatformUsersPage = lazy(() =>
  import('./components/platform/PlatformUsersPage.js').then((m) => ({
    default: m.PlatformUsersPage,
  })),
);
const PlatformWorkspacesPage = lazy(() =>
  import('./components/platform/PlatformWorkspacesPage.js').then((m) => ({
    default: m.PlatformWorkspacesPage,
  })),
);

/**
 * routes: the route table — which page a `Route` (lib/router.ts) renders inside the shell for a
 * published `Session` (C23 split of App.tsx, console-completion-plan §5.8). Hash routing is
 * unchanged: `lib/router.ts` parses the hash into a `Route`, `useHashRoute` below keeps that in
 * React state, and `Routed`'s `switch` maps it to a page.
 *
 * **Add new pages here**: (1) add the `Route` variant, its `NavSection` and its `hrefs` entry in
 * `lib/router.ts`; (2) add a `case` to `Routed`'s `switch` below (wrap it in `requireAdmin` for a
 * `#/platform/*` page and list its kind in `isPlatformRoute`); (3) add the nav item in
 * `components/shell/Sidebar.tsx`. Session-level concerns (sign-in, workspace switch, logout)
 * stay in `session/useSessionMachine.ts` — a page only ever receives `session.http` /
 * `session.ws` and navigation callbacks.
 */

/** The current hash route in React state, plus `syncRoute` — a synchronous re-read for the one
 *  caller that cannot wait for the asynchronous `hashchange` event (`useSessionMachine`'s
 *  `proceedAfterCookieAuth`, which publishes a session right after navigating). `renderedPath` is
 *  the address the route was read from, for `RenderedPathContext`: one state with the route, so no
 *  render ever sees the one without the other. */
export function useHashRoute(): {
  readonly route: Route;
  readonly renderedPath: string;
  readonly syncRoute: () => void;
} {
  const [current, setCurrent] = useState(readHash);
  const syncRoute = useCallback((): void => {
    setCurrent(readHash());
  }, []);
  useEffect(() => {
    window.addEventListener('hashchange', syncRoute);
    return () => window.removeEventListener('hashchange', syncRoute);
  }, [syncRoute]);
  return { ...current, syncRoute };
}

function readHash(): { readonly route: Route; readonly renderedPath: string } {
  const hash = window.location.hash;
  return { route: routeFromHash(hash), renderedPath: hashPath(hash) };
}

export interface RoutedProps {
  readonly session: Session;
  readonly route: Route;
  readonly onLogout: () => void;
  readonly onSwitchWorkspace: (workspaceId: string, destination?: string) => void;
  readonly switchingWorkspace: boolean;
  /** R-64: the last switch that failed — the current session stayed; announced once per failure. */
  readonly workspaceSwitchFailure?: WorkspaceSwitchFailure | null;
  /** R-64: re-read the signed-in user's own memberships (`/api/auth/me`). */
  readonly onMembershipsChanged?: () => void;
  readonly onUserChanged: (user: WireUser) => void;
  readonly onKeyBound: (result: MeResult) => void;
  readonly onClaimed: (result: SessionResult) => void;
}

/** R-64: a failed workspace switch keeps the current session; this says so, once per failure (the
 *  toast replaces itself by key), with the kernel's own reason. */
function useWorkspaceSwitchFailureToast(
  failure: WorkspaceSwitchFailure | null,
  generation: number,
  t: Translate,
): void {
  const toast = useToast();
  // biome-ignore lint/correctness/useExhaustiveDependencies: one toast per failure (`seq`), not per re-render or language switch.
  useEffect(() => {
    if (!failure || failure.generation !== generation) return;
    const name = failure.workspaceName ?? failure.workspaceId;
    // Legacy 649: the kernel never refused this one — the browser could not reach the platform
    // (a page left open across an upgrade). Only a reload cures that, so the notice offers it,
    // straight into the workspace asked for, and stays until it is used or dismissed.
    const transport = describeError(failure.error).code === 'connection_closed';
    const failed = transport ? null : errorToast(failure.error, t);
    toast.push({
      tone: 'danger',
      key: 'workspace-switch-failed',
      title: t(`没能切换到工作区「${name}」`, `Could not switch to workspace "${name}"`),
      // UX review of #1003: with the button there, "reload the page" would send the reader to F5,
      // which lands back in the current workspace — the description points at the button instead.
      description: failed
        ? `${t('仍在当前工作区。', 'You are still in the current workspace. ')}${failed.description}`
        : t(
            '仍在当前工作区。和平台的连接断了，点下面的按钮刷新页面并直接进入它。',
            'You are still in the current workspace. The connection to the platform closed — use the button below to reload straight into it.',
          ),
      ...(failed?.details ? { details: failed.details } : {}),
      ...(transport
        ? {
            action: {
              label: t(`刷新页面并进入「${name}」`, `Reload and open "${name}"`),
              onClick: () => reloadIntoWorkspace(failure.workspaceId, failure.destination),
            },
            durationMs: 0,
          }
        : { durationMs: 10_000 }),
    });
  }, [failure?.seq]);
}

/** The signed-in shell: `AppShell` around the page `route` selects. */
export function Routed({
  session,
  route,
  onLogout,
  onSwitchWorkspace,
  switchingWorkspace,
  workspaceSwitchFailure,
  onMembershipsChanged,
  onUserChanged,
  onKeyBound,
  onClaimed,
}: RoutedProps) {
  const t = useT();
  const active = sectionOf(route);
  usePushToasts(session.ws, active, session.http);
  useWorkspaceSwitchFailureToast(workspaceSwitchFailure ?? null, session.generation, t);
  // #541 review N2: an entry into an approval is only offered to a reader who can open one.
  const canOpen = useCanOpen(session.http);
  const openApproval =
    canOpen(hrefs.approvals()) !== false ? (id: string) => navigate(hrefs.approval(id)) : undefined;
  const openTask = (id: string) => navigate(hrefs.task(id));

  // A stray `#/login` while already signed in (a leftover tab, a manually-typed hash) has nowhere
  // sensible to render — redirect to the default work view, same as an unmatched hash
  // (`lib/router.ts`'s own fallback).
  useEffect(() => {
    if (route.kind === 'login') navigate(hrefs.today());
  }, [route.kind]);

  // A platform-only session (`useSessionMachine`'s `openPlatformOnlySession` — a cookie admin with
  // zero workspace memberships, `selectedWorkspaceId` undefined) has no workspace to render any
  // workspace-scoped route against. 设置's 账户, 外观 and 安全 are let through (batch 2; they make no
  // capability call without a workspace — what `#/me/account` alone allowed before) — every other
  // non-platform route redirects to `#/platform/overview`, covering both a
  // fresh landing and a reload on a stale workspace hash. Computed before either early `return`
  // below so both `useEffect` calls above always run in the same order (Rules of Hooks).
  const platformOnly = session.authMode === 'cookie' && session.selectedWorkspaceId === undefined;
  const platformOnlyBlocked =
    platformOnly && !isPlatformRoute(route.kind) && !SETTINGS_WITHOUT_WORKSPACE.has(route.kind);
  useEffect(() => {
    if (platformOnlyBlocked) navigate(hrefs.platformOverview());
  }, [platformOnlyBlocked]);

  // Console redesign batch 1b (D7): an auditor's console opens on 审计, the page their role is
  // for; everyone else's on 今天. Only a landing moves — an explicit `#/work/today` stays.
  const { role } = useWorkspaceIdentity(session.http);
  const auditorLanding =
    route.kind === 'today' &&
    role.kind === 'known' &&
    role.role === 'auditor' &&
    isDefaultLanding(window.location.hash);
  useEffect(() => {
    if (auditorLanding) navigate(hrefs.audit());
  }, [auditorLanding]);

  if (route.kind === 'login') return null;
  if (platformOnlyBlocked) return null;

  // S11 AA4c-3: a platform administrator in a trial workspace may start 管理员智能体 chats there
  // (the kernel decides; the list offers 新管理员对话 and says why when it is refused).
  const trialWorkspaceHere =
    scopedWorkspacePurpose(session.memberships, session.selectedWorkspaceId) === 'admin_trial';
  const adminAgentHere = session.user?.platformRole === 'admin' && trialWorkspaceHere;

  let page: JSX.Element;
  switch (route.kind) {
    case 'chat':
      page = (
        <ChatPage
          key={route.chatId}
          client={session.ws}
          http={session.http}
          chatId={route.chatId}
          onBack={() => navigate(hrefs.chats())}
          onSelectChat={(id) => navigate(hrefs.chat(id))}
          adminAgent={adminAgentHere}
          onOpenApproval={openApproval}
          onOpenTask={openTask}
          onOpenGoal={(id) => navigate(hrefs.goal(id))}
          attachments={session.http}
        />
      );
      break;
    case 'approvals': {
      const approvalsTab = readApprovalsTab(window.location.hash);
      page = (
        <ApprovalQueuePage
          http={session.http}
          pushes={session.ws}
          selectedId={route.actionRequestId}
          onSelect={(id, options) => navigate(id ? hrefs.approval(id) : hrefs.approvals(), options)}
          // Console redesign batch 3 (D3): 审批中心's tab, from the address.
          section={approvalsTab.tab}
          sectionItemId={approvalsTab.itemId}
          onSection={(tab, itemId, options) => navigate(hrefs.approvalsTab(tab, itemId), options)}
          platformAdmin={session.user?.platformRole === 'admin'}
        />
      );
      break;
    }
    case 'myActionRequests':
      page = (
        <ApprovalQueuePage
          http={session.http}
          pushes={session.ws}
          onSelect={(id, options) => navigate(id ? hrefs.approval(id) : hrefs.approvals(), options)}
          section="mine"
          sectionItemId={route.actionRequestId}
          onSection={(tab, itemId, options) => navigate(hrefs.approvalsTab(tab, itemId), options)}
          platformAdmin={session.user?.platformRole === 'admin'}
        />
      );
      break;
    case 'goals': {
      const checkpointId = readCheckpoint(window.location.hash);
      page =
        route.goalRunId === undefined && checkpointId !== null ? (
          <CheckpointLanding key={checkpointId} http={session.http} stepApprovalId={checkpointId} />
        ) : route.goalRunId !== undefined ? (
          <GoalDetailPage
            key={route.goalRunId}
            http={session.http}
            pushes={session.ws}
            goalRunId={route.goalRunId}
          />
        ) : (
          <GoalsPage
            http={session.http}
            pushes={session.ws}
            onOpen={(id) => navigate(hrefs.goal(id))}
          />
        );
      break;
    }
    case 'tasks':
      page = (
        <TasksPage
          http={session.http}
          pushes={session.ws}
          selectedId={route.taskId}
          onSelect={(id, options) => navigate(id ? hrefs.task(id) : hrefs.tasks(), options)}
          onOpenApproval={openApproval}
        />
      );
      break;
    case 'triggers':
      page =
        route.mode === 'new' ? (
          <TriggerFormPage
            http={session.http}
            onSaved={(trigger) => navigate(hrefs.trigger(trigger.id))}
          />
        ) : route.triggerId !== undefined && route.mode === 'edit' ? (
          <TriggerFormPage
            key={`edit-${route.triggerId}`}
            http={session.http}
            triggerId={route.triggerId}
            onSaved={(trigger) => navigate(hrefs.trigger(trigger.id))}
          />
        ) : route.triggerId !== undefined ? (
          <TriggerDetailPage
            key={route.triggerId}
            http={session.http}
            pushes={session.ws}
            triggerId={route.triggerId}
          />
        ) : (
          <TriggersPage
            http={session.http}
            pushes={session.ws}
            onOpen={(id) => navigate(hrefs.trigger(id))}
          />
        );
      break;
    case 'notifications':
      page = <NotificationsPage http={session.http} pushes={session.ws} />;
      break;
    case 'today':
      page = (
        <TodayPage
          http={session.http}
          client={session.ws}
          pushes={session.ws}
          onOpenChat={(id) => navigate(hrefs.chat(id))}
          trialWorkspace={adminAgentHere}
        />
      );
      break;
    case 'chats':
      page = (
        <ChatListPage
          client={session.ws}
          onSelectChat={(id) => navigate(hrefs.chat(id))}
          adminAgent={adminAgentHere}
        />
      );
      break;
    case 'agent':
      page = <AgentProfilePage http={session.http} />;
      break;
    case 'account':
      // C1: an API-key session needs its key for the claim form (console-completion-plan §2b C1).
      page = (
        <SettingsAccountPage
          user={session.user ?? null}
          memberships={session.memberships ?? []}
          selectedWorkspaceId={session.selectedWorkspaceId}
          onUserChanged={onUserChanged}
          apiKey={session.apiKey}
          onClaimed={onClaimed}
          // Only with a real workspace in scope: a platform-only admin's session has none.
          http={platformOnly ? undefined : session.http}
        />
      );
      break;
    case 'appearance':
      page = <SettingsAppearancePage />;
      break;
    case 'connections':
      page = <SettingsConnectionsPage http={session.http} />;
      break;
    case 'security':
      // C1: a cookie session needs the bind handler for 「绑定 API key」.
      page = (
        <SettingsSecurityPage
          authMode={session.authMode}
          onLogout={onLogout}
          onBound={session.authMode === 'cookie' ? onKeyBound : undefined}
          http={platformOnly ? undefined : session.http}
        />
      );
      break;
    case 'members':
      page = (
        <MembersPage
          http={session.http}
          platformAdmin={session.user?.platformRole === 'admin'}
          principalId={route.principalId}
          onSelectPrincipal={(id) => navigate(hrefs.members(id ?? undefined))}
        />
      );
      break;
    // Batch 5 (refactor plan §4.2): an owner's view of another member's agent.
    case 'memberAgent':
      page = <MemberAgentPage http={session.http} principalId={route.principalId} />;
      break;
    // Console redesign P2: 访问 and 系统接入 merged into one page (`components/systems/
    // SystemsPage.tsx`, docs/console-redesign-plan-2026-09-25.md §4) — `#/govern/access` keeps
    // working (a bookmark, or `hrefs.access()`'s own callers) by rendering the same page; only
    // the `systems` route carries an optional `gatekeeperId` deep link.
    case 'access':
    case 'systems':
      page = (
        <SystemsPage
          http={session.http}
          selectedGatekeeperId={route.kind === 'systems' ? route.gatekeeperId : undefined}
          onSelectGatekeeper={(id, options) =>
            navigate(id ? hrefs.gatekeeper(id) : hrefs.systems(), options)
          }
          platformAdmin={session.user?.platformRole === 'admin'}
          trialWorkspace={trialWorkspaceHere}
        />
      );
      break;
    case 'catalog': {
      // Batch 4b (refactor plan §4.2): every `#/govern/catalog/<tab>` still opens — the four kinds
      // of definition on 能力目录, 能力包 and 安装记录 on 能力包, and an old 管理员提案 link in
      // 审批中心, where the proposals are now.
      const { tab, itemId } = route;
      if (tab === 'proposals') {
        // `replace`, not a navigation: back skips the old address instead of bouncing on it.
        page = <ReplaceHash to={hrefs.approvalsTab('proposals', itemId)} />;
      } else if (isPackTab(tab)) {
        page = (
          <PacksPage
            http={session.http}
            tab={tab}
            onTabChange={(next) => navigate(hrefs.catalog(next))}
            itemId={itemId}
            // A pack's address is `packs/<name>` whether it is installed or not: what opens it
            // from elsewhere need not know, and installing it does not move it.
            onSelectItem={(id, options) =>
              navigate(
                id !== null && tab === 'installed'
                  ? hrefs.catalog('packs', id)
                  : hrefs.catalog(tab, id ?? undefined),
                options,
              )
            }
            platformAdmin={session.user?.platformRole === 'admin'}
          />
        );
      } else {
        page = (
          <CatalogPage
            http={session.http}
            tab={tab}
            onTabChange={(next) => navigate(hrefs.catalog(next))}
            itemId={itemId}
            onSelectItem={(id, options) => navigate(hrefs.catalog(tab, id ?? undefined), options)}
          />
        );
      }
      break;
    }
    case 'evaluation':
      page = (
        <EvaluationPage
          http={session.http}
          tab={route.tab}
          itemId={route.itemId}
          onNavigate={(tab, id, options) =>
            navigate(hrefs.evaluation(tab, id ?? undefined), options)
          }
        />
      );
      break;
    case 'models':
      page = <ModelsPage http={session.http} />;
      break;
    case 'audit':
      page = <AuditPage http={session.http} />;
      break;
    // S6-D: no `key` on purpose — the focus trail and the frozen `sessionAt` are component state a
    // hash-keyed element would reset on every 展开 (GraphPage's own doc comment).
    case 'graph':
      page = <GraphPage http={session.http} />;
      break;
    case 'platformOverview':
      page = requireAdmin(
        session,
        <PlatformOverviewPage http={session.http} onKeyBound={onKeyBound} />,
        t,
      );
      break;
    case 'platformUsers':
      page = requireAdmin(
        session,
        <PlatformUsersPage http={session.http} ownUserId={session.user?.id ?? null} />,
        t,
      );
      break;
    case 'platformWorkspaces':
      page = requireAdmin(
        session,
        <PlatformWorkspacesPage
          http={session.http}
          memberships={session.memberships ?? []}
          currentUserId={session.user?.id}
          onMembershipsChanged={onMembershipsChanged}
          onOpenWorkspaceConfig={(workspaceId) => {
            // The governance page the admin's role there opens (#541 review N2: the members page
            // only for a role that reads it, by the route table) — already in it (the switcher
            // would no-op), just go there.
            const destination = workspaceConfigHref(
              session.memberships?.find((m) => m.workspaceId === workspaceId)?.role,
            );
            if (workspaceId === session.selectedWorkspaceId) navigate(destination);
            else onSwitchWorkspace(workspaceId, destination);
          }}
        />,
        t,
      );
      break;
    case 'platformIntegrations':
      page = requireAdmin(
        session,
        <PlatformIntegrationsPage
          http={session.http}
          selectedGateId={route.gateId}
          onSelectGate={(id) =>
            // Legacy 380: closing an instance stays on 门实例.
            navigate(
              id ? hrefs.platformGateInstance(id) : hrefs.platformIntegrationsTab('instances'),
            )
          }
        />,
        t,
      );
      break;
    case 'platformAdminProposals':
      page = requireAdmin(
        session,
        <PlatformAdminProposalsPage
          http={session.http}
          tab={route.tab}
          itemId={route.itemId}
          onNavigate={(tab, id, options) =>
            navigate(hrefs.platformAdminProposals(tab, id ?? undefined), options)
          }
        />,
        t,
      );
      break;
    case 'platformAdminAgent':
      page = requireAdmin(
        session,
        <PlatformAdminAgentPage
          http={session.http}
          focusWorkspaceId={route.workspaceId}
          openTargets={route.targets === true}
          onOpenChats={(workspaceId, mode) => {
            // 对话 in the trial workspace: switched to first unless already in it.
            const destination = mode === 'open' ? hrefs.chatsOpenAdminAgent() : hrefs.chats();
            if (workspaceId === session.selectedWorkspaceId) navigate(destination);
            else onSwitchWorkspace(workspaceId, destination);
          }}
        />,
        t,
      );
      break;
    case 'platformModules':
      page = requireAdmin(session, <PlatformModulesPage http={session.http} />, t);
      break;
    case 'platformModels':
      page = requireAdmin(session, <PlatformModelsPage http={session.http} />, t);
      break;
    case 'platformSettings':
      page = requireAdmin(session, <PlatformSettingsPage http={session.http} />, t);
      break;
    case 'platformRuntime':
      page = requireAdmin(session, <PlatformRuntimePage http={session.http} />, t);
      break;
    case 'platformStatus':
      page = requireAdmin(session, <PlatformStatusPage http={session.http} />, t);
      break;
    case 'platformAudit':
      page = requireAdmin(session, <PlatformAuditPage http={session.http} />, t);
      break;
    case 'platformResidue':
      page = requireAdmin(session, <PlatformResiduePage http={session.http} />, t);
      break;
  }

  return (
    // The route table wraps the shell too: the sidebar's and the bell's links ask it like the
    // page's do.
    <RouteAccessProvider http={session.http} platformAdmin={session.user?.platformRole === 'admin'}>
      <AppShell
        active={active}
        http={session.http}
        pushes={session.ws}
        chatClient={session.ws}
        authMode={session.authMode}
        onLogout={onLogout}
        memberships={session.memberships}
        selectedWorkspaceId={session.selectedWorkspaceId}
        onSwitchWorkspace={onSwitchWorkspace}
        switchingWorkspace={switchingWorkspace}
        platformRole={session.user?.platformRole}
        user={session.user}
      >
        <RouteBoundary key={route.kind}>{page}</RouteBoundary>
      </AppShell>
    </RouteAccessProvider>
  );
}

/** Batch 4b: an address whose page moved — swapped for the new one in place (`location.replace`,
 *  so Back does not return to the old address and bounce here again). */
function ReplaceHash({ to }: { readonly to: string }) {
  useEffect(() => {
    window.location.replace(to);
  }, [to]);
  return null;
}

/**
 * True when the current hash names no deliberate destination: empty (a fresh load), a bare `#`/
 * `#/`, a stale `#/login`, or anything unknown that `routeFromHash` had to fall back to the
 * default `today` route for. An explicit `#/work/today` — or any other real route — *is* a
 * destination and is left alone, so a reload never moves the reader off the page they were on.
 */
export function isDefaultLanding(hash: string): boolean {
  if (hash === '' || hash === '#' || hash === '#/' || hash === hrefs.login()) return true;
  // UX P3-5 on #943: the path decides — `#/work/chats?open=admin_agent` (a bookmark, a new tab)
  // names the chats page as much as `#/work/chats` does; its query is the page's.
  const query = hash.indexOf('?');
  const path = query === -1 ? hash : hash.slice(0, query);
  return routeFromHash(hash).kind === 'today' && path !== hrefs.today();
}

/** 设置's groups that need no workspace (batch 2): a platform-only admin opens them too. 我的智能体
 *  and 连接 are a workspace's. */
const SETTINGS_WITHOUT_WORKSPACE: ReadonlySet<Route['kind']> = new Set<Route['kind']>([
  'account',
  'appearance',
  'security',
]);

/** True for every `#/platform/*` route kind — used by `Routed`'s platform-only redirect. */
export function isPlatformRoute(kind: Route['kind']): boolean {
  return (
    kind === 'platformOverview' ||
    kind === 'platformUsers' ||
    kind === 'platformWorkspaces' ||
    kind === 'platformIntegrations' ||
    kind === 'platformAdminProposals' ||
    kind === 'platformAdminAgent' ||
    kind === 'platformModules' ||
    kind === 'platformModels' ||
    kind === 'platformSettings' ||
    kind === 'platformRuntime' ||
    kind === 'platformStatus' ||
    kind === 'platformAudit' ||
    kind === 'platformResidue'
  );
}

/** Gates a `#/platform/*` page on `platformRole === 'admin'` (design doc §7 "scope:'platform'" —
 *  cookie session + admin only; an apiKey session has no `user` at all here, same denial). A
 *  non-admin who navigates here directly (a stale link, a manually-typed hash) sees a short
 *  explanation rather than a capability call that can only 403. */
function requireAdmin(session: Session, page: JSX.Element, t: Translate): JSX.Element {
  if (session.user?.platformRole === 'admin') return page;
  return (
    <div className="page">
      <EmptyState
        icon="shield"
        title={t('需要管理员', 'Administrator only')}
        testId="platform-admin-required"
      />
    </div>
  );
}

/** Where "configure this workspace" lands for the admin's role in it: 成员 when that role
 *  may open it (`lib/route-access`), else 系统与授权 (every member opens it). */
function workspaceConfigHref(role: string | undefined): string {
  return role !== undefined &&
    (ROLE_VALUES as readonly string[]).includes(role) &&
    roleMayOpen(role as Role, hrefs.members())
    ? hrefs.members()
    : hrefs.systems();
}
