import type {
  AvailableGateInstanceWire,
  EnableGateInstanceResultWire,
  GatekeeperListItemWire,
  OperationSummaryWire,
  Role,
} from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invalidateCapability, useCapabilityList } from '../../hooks/useCapability.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import {
  type CancelConnectionRequestResult,
  type ConnectionRequestRow,
  type CreateConnectionResult,
  type DraftAsRead,
  type ManifestPublishPlan,
  addressMasked,
  addressText,
  cancelConnectionRequestOverrides,
  cancelReasonText,
  draftsAsRead,
  gateEnableRequestText,
  manifestPublishPlan,
  requestTargetText,
  targetCutNote,
} from '../../lib/connections.js';
import { describeError, isForbiddenError } from '../../lib/errors.js';
import { formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import type { GrantRow, PrincipalRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { principalShownName, transportKindLabel } from '../../lib/labels.js';
import { launcherStepsText } from '../../lib/launcher-steps.js';
import { breadcrumbFor } from '../../lib/nav.js';
import {
  type SystemsTab,
  hrefs,
  readCompleteConnectionRequest,
  readGateCredentialLink,
  readSystemsTab,
} from '../../lib/router.js';
import { labelText, statusChipStyle, statusValues } from '../../lib/status-tone.js';
import {
  trialRequestNeedsPlatformAdminNote,
  trialSelfConnectApplies,
} from '../../lib/trial-connect.js';
import { AvailableGateInstancesSection } from '../AvailableGateInstancesSection.js';
import { CompleteConnectionForm } from '../CompleteConnectionForm.js';
import { GatekeeperDetailDrawer } from '../GatekeeperDetailDrawer.js';
import { OnboardingWizard } from '../OnboardingWizard.js';
import { RequestConnectionForm } from '../RequestConnectionForm.js';
import { GrantGateDrawer } from '../access/GrantGateDrawer.js';
import { AdminAgentActingMark } from '../audit/AdminAgentActingChip.js';
import { ConnectSystemLauncher } from '../connect/ConnectSystemLauncher.js';
import { EnableGateConfirm } from '../connect/EnableGateConfirm.js';
import { type FirstPublish, firstPublishNeedsConfirm } from '../connect/GovernanceChange.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../kit/dropdown-menu.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Notice } from '../kit/notice.js';
import { PageHeader } from '../kit/page-header.js';
import { RouteLink } from '../kit/route-link.js';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../kit/sheet.js';
import { StatusChip } from '../kit/status-chip.js';
import { Tabs } from '../kit/tabs.js';
import {
  announceReadinessChange,
  useExecutionReadiness,
  useReadinessGateHealth,
} from '../readiness/useExecutionReadiness.js';
import { SystemAccessCard, type SystemAccessGranteeRow } from './SystemAccessCard.js';
import { useMemberReachability } from './useMemberReachability.js';

export interface SystemsPageProps {
  readonly http: CapabilityCaller;
  /** `#/govern/systems/<id>` — deep-links straight into that gate's health/operations drawer
   *  (`hrefs.gatekeeper`, used across the console: catalog rows, My Agent, the platform gate
   *  instance panel, audit resource links). */
  readonly selectedGatekeeperId?: string;
  readonly onSelectGatekeeper?: (gatekeeperId: string | null) => void;
  /** `session.user?.platformRole === 'admin'` — lets the launcher create/enable the platform
   *  instance in place. */
  readonly platformAdmin?: boolean;
  /** S11 AA5b: the workspace in scope is a trial workspace (`scopedWorkspacePurpose`) — its open
   *  `http`/`mcp` requests say who completes them while the kind is a platform preset
   *  (`lib/trial-connect`). */
  readonly trialWorkspace?: boolean;
}

/** S11 AA5b: what 系统与授权 says when it was opened on one connection request
 *  (`hrefs.completeConnectionRequest`) and could not open its 完成连接 drawer. */
type LinkedRequestNote =
  | { readonly kind: 'missing' }
  | { readonly kind: 'not_open'; readonly row: ConnectionRequestRow }
  | { readonly kind: 'not_completable'; readonly row: ConnectionRequestRow };

type RequestFilter = 'requested' | 'all' | 'completed' | 'cancelled';
type DrawerMode =
  | { readonly kind: 'closed' }
  | { readonly kind: 'request' }
  | { readonly kind: 'complete'; readonly request: ConnectionRequestRow | null }
  | { readonly kind: 'wizard' }
  | { readonly kind: 'launcher' };

const REQUEST_FILTERS: readonly RequestFilter[] = [
  'requested',
  'all',
  ...(statusValues('connectionRequest').filter(
    (status) => status !== 'requested',
  ) as RequestFilter[]),
];

const EMPTY_NAMES: ReadonlyMap<string, string> = new Map();
const NO_DRAFTS: readonly DraftAsRead[] = [];
const NO_FIRST_PUBLISHES: readonly FirstPublish[] = [];
const NO_HELD_DRAFTS: readonly string[] = [];

/** A system's card in the list, by its Gatekeeper id (`SystemAccessCard`'s `data-gatekeeper-id`). */
function findGatekeeperCard(gatekeeperId: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="gatekeeper-card"]')].find(
    (element) => element.dataset.gatekeeperId === gatekeeperId,
  );
}

/** The 待启用的平台实例 section, scrolled to from the empty state when it has rows (audit P1-16). */
const AVAILABLE_SECTION_ID = 'systems-available-instances';

/**
 * components/systems/SystemsPage: 系统与授权 Systems & access (`#/govern/systems`, also rendered
 * for `#/govern/access` — routes.tsx). Console redesign P2 (docs/console-redesign-plan-
 * 2026-09-25.md §4): merges 系统接入's registered-system half with 访问's per-member grant half —
 * one card per system in this workspace, who can use it and why not, and which Workers cover it —
 * instead of two pages neither of which answered "can this member's agent use this system".
 *
 * Kept unchanged from the two pages it replaces (secondary sections, reusing their existing
 * components as instructed): connection requests (`list_connection_requests` /
 * `cancel_connection_request` / `RequestConnectionForm` / `CompleteConnectionForm`), the platform
 * catalog's pending-enable instances (`AvailableGateInstancesSection`), the "接入一个系统" launcher
 * (`ConnectSystemLauncher`) and the legacy 接入向导/直接注册门 paths (`OnboardingWizard` /
 * `CompleteConnectionForm`), and the gate health/operations detail drawer
 * (`GatekeeperDetailDrawer`, `#/govern/systems/<id>`).
 *
 * New: the primary card list is driven by `execution_readiness`'s own `gates[]` (every enabled
 * Gatekeeper in the workspace, member-readable) rather than a `search{objectType:'Gatekeeper'}`
 * scan — it already carries the published-operation counts this page's cards need, and it is the
 * one read `M2` of the redesign plan introduced specifically to answer "what can be used, and by
 * whom". Per-member reachability comes from one `execution_readiness{principalId}` call per
 * distinct grantee (`useMemberReachability`) — not batched yet, flagged as a follow-up in the PR
 * report. `execution_readiness`'s `gate.workerDefinitionIds` is itself computed against the
 * *viewing* principal's own granted gates (attenuation — a Worker can only carry a gate the
 * delegating principal already holds), so "哪些 Worker 覆盖" shows coverage from this viewer's own
 * vantage point, not an omniscient union across every member — also noted in the PR report.
 *
 * Role gating follows the established "let the 403 tell you" pattern (`list_grants`/
 * `list_principals` are operator-readable; a plain member's read fails and the page degrades to
 * showing only that member's own row, with no grant/revoke actions) rather than pre-computing a
 * role client-side.
 */
export function SystemsPage({
  http,
  selectedGatekeeperId,
  onSelectGatekeeper,
  platformAdmin = false,
  trialWorkspace = false,
}: SystemsPageProps) {
  const t = useT();
  const permissions = usePermissions();
  const { principalId: selfPrincipalId } = useWorkspaceIdentity(http);
  // #541 acceptance must-fix 2: what this reader's role may do here, by the kernel's predicate.
  const can = useRoleCan(http);
  const [filter, setFilter] = useState<RequestFilter>('requested');
  const [drawer, setDrawer] = useState<DrawerMode>({ kind: 'closed' });
  // Console redesign batch 5 (refactor plan §5.3, 系统与授权分段): the page's three parts are tabs —
  // 已接入, 可启用, 连接申请 — instead of one long scroll. The tab is in the address
  // (`?tab=`, `hrefs.systemsTab`) so it survives a reload and can be linked; a deep link to a
  // request (`?complete=`) or to one's own credential (`?credential=`) lands on its tab.
  const [tab, setTabState] = useState<SystemsTab>(
    () => readSystemsTab(window.location.hash) ?? 'connected',
  );
  useEffect(() => {
    function follow(): void {
      const hash = window.location.hash;
      // A request or credential link is the consumers' below: they pick its tab.
      if (readCompleteConnectionRequest(hash) !== null || readGateCredentialLink(hash) !== null) {
        return;
      }
      setTabState(readSystemsTab(hash) ?? 'connected');
    }
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const setTab = useCallback((next: SystemsTab) => {
    setTabState(next);
    const hash = window.location.hash;
    const path = hash.includes('?') ? hash.slice(0, hash.indexOf('?')) : hash;
    // Only on the page's own address: a gate's drawer (`#/govern/systems/<id>`) keeps its own.
    if (path === hrefs.systems() || path === hrefs.access()) {
      window.history.pushState(null, '', next === 'connected' ? path : `${path}?tab=${next}`);
    }
  }, []);
  const [cancelling, setCancelling] = useState<ConnectionRequestRow | null>(null);
  // S11 AA5b: the admin chat's 「在 系统与授权 完成这个连接」 links here with
  // `?complete=<request id>` (`hrefs.completeConnectionRequest`): that request's 完成连接 drawer opens
  // once the requests and the reader's role are known. The query is dropped once read, so closing
  // the drawer and reloading does not open it again; a link followed while this page is already
  // mounted opens it too.
  const [linkedRequestId, setLinkedRequestId] = useState<string | null>(() =>
    readCompleteConnectionRequest(window.location.hash),
  );
  const [linkedRequestNote, setLinkedRequestNote] = useState<LinkedRequestNote | null>(null);
  useEffect(() => {
    function consume(): void {
      const hash = window.location.hash;
      const requestId = readCompleteConnectionRequest(hash);
      if (requestId === null) return;
      setLinkedRequestId(requestId);
      setTabState('requests');
      window.history.replaceState(null, '', `${hash.slice(0, hash.indexOf('?'))}?tab=requests`);
    }
    consume();
    window.addEventListener('hashchange', consume);
    return () => window.removeEventListener('hashchange', consume);
  }, []);
  // Legacy 520: the approval page's 「去录入我的凭证」 links here with `?credential=<gatekeeper id>`
  // (`hrefs.gateCredential`): that gate's 「录入我的凭证」 under 待启用的平台实例 takes the focus once
  // the instances are read. Dropped from the address once read, as `?complete=` is.
  const [credentialGatekeeperId, setCredentialGatekeeperId] = useState<string | null>(() =>
    readGateCredentialLink(window.location.hash),
  );
  const clearCredentialLink = useCallback(() => setCredentialGatekeeperId(null), []);
  useEffect(() => {
    function consume(): void {
      const hash = window.location.hash;
      const gatekeeperId = readGateCredentialLink(hash);
      if (gatekeeperId === null) return;
      setCredentialGatekeeperId(gatekeeperId);
      setTabState('available');
      window.history.replaceState(null, '', `${hash.slice(0, hash.indexOf('?'))}?tab=available`);
    }
    consume();
    window.addEventListener('hashchange', consume);
    return () => window.removeEventListener('hashchange', consume);
  }, []);

  // ---- Primary content: systems -----------------------------------------------------------
  // Held until the reader's role is known: an auditor may not read it (#541 acceptance).
  const readiness = useExecutionReadiness(http, { enabled: can('execution_readiness') === true });
  // Legacy 253: a gate the workspace connected itself has no catalog instance to carry its health
  // (`available` below) — its card takes the live probe from this read once it is back.
  const gateHealth = useReadinessGateHealth(http, {
    enabled: can('execution_readiness') === true,
  });
  const available = useCapabilityList<AvailableGateInstanceWire>(
    http,
    'list_available_gate_instances',
    {},
  );
  const availableRows = available.state.status === 'ready' ? available.state.data.items : [];
  const operationsList = useCapabilityList<OperationSummaryWire>(
    http,
    'list_operations',
    {},
    { autoLoadAll: true },
  );

  // Legacy 716: an owner's cards mark a gate the workspace connected itself whose move to a new
  // address awaits a platform administrator (`list_gatekeepers`' `addressChangePending`, given to
  // owners only — so the read is held until the role is known, and made by owners alone).
  const gatekeepersList = useCapabilityList<GatekeeperListItemWire>(
    http,
    'list_gatekeepers',
    {},
    { enabled: can('grant_capability') === true },
  );
  const movePendingGates = useMemo(() => {
    const ids = new Set<string>();
    if (gatekeepersList.state.status === 'ready') {
      for (const item of gatekeepersList.state.data.items) {
        if (item.addressChangePending === true) ids.add(item.id);
      }
    }
    return ids;
  }, [gatekeepersList.state]);
  // A proposal is made or withdrawn in the move sheet, or withdrawn in 「健康与操作」: read the
  // marks again when either closes (an administrator's decision shows on the next visit).
  const readsMoves = can('grant_capability') === true;
  const reloadMoves = gatekeepersList.reload;
  const rereadMoves = useCallback(() => {
    if (readsMoves) void reloadMoves();
  }, [readsMoves, reloadMoves]);

  const healthByGate = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly linked: boolean;
        readonly health?: string;
        readonly transportKind?: string;
        readonly platformGateId?: string;
      }
    >();
    for (const row of availableRows) {
      if (row.gatekeeperId) {
        map.set(row.gatekeeperId, {
          linked: true,
          health: row.health,
          transportKind: row.transportKind,
          // G3 (closing wave C6): the platform instance id — distinct from `row.gatekeeperId` —
          // `RefreshOperationGovernanceConfirm` reads the announced manifest from.
          platformGateId: row.gateId,
        });
      }
    }
    return map;
  }, [availableRows]);

  // Review #493 on #592: the drafts each gate's 「发布清单」 publishes, as this read saw them.
  const draftsByGate = useMemo(() => {
    const map = new Map<string, DraftAsRead[]>();
    if (operationsList.state.status === 'ready') {
      const rows = operationsList.state.data.items;
      for (const gatekeeperId of new Set(rows.map((op) => op.gatekeeperId))) {
        map.set(gatekeeperId, draftsAsRead(rows, gatekeeperId));
      }
    }
    return map;
  }, [operationsList.state]);
  // Review #501 on #592 (P3): the count 「发布清单」 shows is what it publishes, not every draft.
  const publishableByGate = useMemo(() => {
    const map = new Map<string, number>();
    if (operationsList.state.status === 'ready') {
      const rows = operationsList.state.data.items;
      for (const gatekeeperId of new Set(rows.map((op) => op.gatekeeperId))) {
        map.set(gatekeeperId, manifestPublishPlan(rows, gatekeeperId).publishable.length);
      }
    }
    return map;
  }, [operationsList.state]);

  // UX acceptance of #1377 (P3): the gate's own drafts 「发布清单」 leaves for a person to publish in
  // the catalog — suspected credentials, or answers that mean "does not exist".
  const heldForAPersonByGate = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    if (operationsList.state.status === 'ready') {
      const rows = operationsList.state.data.items;
      for (const gatekeeperId of new Set(rows.map((op) => op.gatekeeperId))) {
        const plan = manifestPublishPlan(rows, gatekeeperId);
        const held = [...plan.credentials, ...plan.absentAnswers];
        if (held.length > 0) map.set(gatekeeperId, held);
      }
    }
    return map;
  }, [operationsList.state]);

  // Legacy 490: every draft of the gate's own 「发布清单」 leaves unpublished, by why — its confirm
  // names them before the click.
  const heldBackByGate = useMemo(() => {
    const map = new Map<string, ManifestPublishPlan>();
    if (operationsList.state.status === 'ready') {
      const rows = operationsList.state.data.items;
      for (const gatekeeperId of new Set(rows.map((op) => op.gatekeeperId))) {
        map.set(gatekeeperId, manifestPublishPlan(rows, gatekeeperId));
      }
    }
    return map;
  }, [operationsList.state]);

  // Legacy 349: the first versions 「发布清单」 would publish that write or are high impact — the
  // card confirms them first, as the catalog's own Publish does.
  const firstPublishesByGate = useMemo(() => {
    const map = new Map<string, FirstPublish[]>();
    if (operationsList.state.status === 'ready') {
      const rows = operationsList.state.data.items;
      for (const gatekeeperId of new Set(rows.map((op) => op.gatekeeperId))) {
        const publishable = new Set(manifestPublishPlan(rows, gatekeeperId).publishable);
        const first = rows.filter(
          (op) =>
            op.gatekeeperId === gatekeeperId &&
            op.status === 'draft' &&
            publishable.has(op.name) &&
            op.governanceChange === undefined &&
            firstPublishNeedsConfirm(op),
        );
        if (first.length > 0) {
          map.set(
            gatekeeperId,
            first.map((op) => ({
              name: op.name,
              fields: {
                mode: op.mode,
                blastRadius: op.blastRadius,
                autoApprovable: op.autoApprovable,
              },
            })),
          );
        }
      }
    }
    return map;
  }, [operationsList.state]);

  const workerNames = useMemo(() => {
    if (readiness.state.status !== 'ready') return EMPTY_NAMES;
    return new Map(
      readiness.state.data.workers.map((w) => [w.definitionId, w.name ?? w.definitionId]),
    );
  }, [readiness.state]);

  function reloadRegistry(): void {
    void readiness.reload();
    void operationsList.reload();
  }

  // ---- 谁能用: owner/operator directory, degrading to a self-only view on a 403 --------------
  // Both held until the role is known: a builder / member gets the self-only view without asking
  // (#541 review M3).
  const principalsList = useCapabilityList<PrincipalRow>(
    http,
    'list_principals',
    {},
    { autoLoadAll: true, enabled: can('list_principals') === true },
  );
  const grantsList = useCapabilityList<GrantRow>(
    http,
    'list_grants',
    {},
    { autoLoadAll: true, enabled: can('list_grants') === true },
  );
  const directory = principalsList.state.status === 'ready' && grantsList.state.status === 'ready';

  const principalNames = useMemo(() => {
    if (principalsList.state.status !== 'ready') return EMPTY_NAMES;
    return new Map(
      principalsList.state.data.items.map((row) => [
        row.id,
        principalShownName(row.displayName, t) ?? row.displayName,
      ]),
    );
  }, [principalsList.state, t]);
  // R-39: the grantee's role, for the card's "also an approver" disclosure.
  const principalRoles = useMemo(() => {
    if (principalsList.state.status !== 'ready') return new Map<string, Role>();
    return new Map(principalsList.state.data.items.map((row) => [row.id, row.role]));
  }, [principalsList.state]);

  const grantsByGate = useMemo(() => {
    const map = new Map<string, GrantRow[]>();
    if (grantsList.state.status !== 'ready') return map;
    for (const row of grantsList.state.data.items) {
      if (row.status !== 'active' || row.resourceType !== 'gatekeeper' || !row.resourceId) continue;
      const list = map.get(row.resourceId) ?? [];
      list.push(row);
      map.set(row.resourceId, list);
    }
    return map;
  }, [grantsList.state]);

  const distinctPrincipalIds = useMemo(() => {
    const ids = new Set<string>();
    for (const rows of grantsByGate.values()) {
      for (const row of rows) {
        if (row.principalId !== selfPrincipalId) ids.add(row.principalId);
      }
    }
    return [...ids];
  }, [grantsByGate, selfPrincipalId]);

  const memberReadiness = useMemberReachability(http, distinctPrincipalIds);
  const readinessByPrincipal = useMemo(() => {
    const map = new Map(memberReadiness.byPrincipal);
    if (readiness.state.status === 'ready' && selfPrincipalId) {
      map.set(selfPrincipalId, readiness.state.data);
    }
    return map;
  }, [memberReadiness.byPrincipal, readiness.state, selfPrincipalId]);

  function reloadGrants(): void {
    invalidateCapability(http, 'list_grants');
    void grantsList.reload();
  }

  async function handleRevoke(grantId: string): Promise<void> {
    try {
      await http.call('revoke_capability', { grantId });
      announceReadinessChange(http);
      grantsList.mutate((data) => ({
        ...data,
        items: data.items.map((row) =>
          row.id === grantId ? { ...row, status: 'revoked' as const } : row,
        ),
      }));
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('revoke_capability');
      throw err;
    }
  }

  const canManage = can('grant_capability') !== false;

  // ---- 连接申请 Connection requests (ported from ConnectionsPage, unchanged behavior) --------
  // An owner-only read, held until the role is known: a role that may not make it is told so,
  // without asking (#541 review M3).
  const readsRequests = can('list_connection_requests');
  const loadRequests = useCallback(
    (): Promise<readonly ConnectionRequestRow[]> =>
      readsRequests === true
        ? http
            .call<{ items: readonly ConnectionRequestRow[] }>('list_connection_requests', {})
            .then((result) => result.items)
        : readsRequests === false
          ? Promise.resolve([])
          : new Promise<never>(() => undefined),
    [http, readsRequests],
  );
  const requests = useResource(loadRequests);
  const requestsForbidden =
    readsRequests === false ||
    (requests.state.status === 'error' && isForbiddenError(requests.state.error));
  useEffect(() => {
    if (requestsForbidden) permissions.markDenied('list_connection_requests');
  }, [requestsForbidden, permissions]);

  const requestRows = useMemo(() => {
    const rows = requests.state.status === 'ready' ? requests.state.data : [];
    const filtered = filter === 'all' ? rows : rows.filter((row) => row.status === filter);
    return [...filtered].sort((a, b) => {
      if (a.status !== b.status)
        return a.status === 'requested' ? -1 : b.status === 'requested' ? 1 : 0;
      return b.requestedAt.localeCompare(a.requestedAt);
    });
  }, [requests.state, filter]);
  const requestedCount =
    requests.state.status === 'ready'
      ? requests.state.data.filter((row) => row.status === 'requested').length
      : 0;

  // Design review P2-13: a connection someone asked for is not usable by them until it is granted
  // to them — so finishing their request goes straight on to 「授权给成员」 for the new system,
  // with them already chosen. Nothing is granted until the owner says 授予; closing it is fine.
  const [grantAfter, setGrantAfter] = useState<{
    readonly gatekeeper: { readonly id: string; readonly name: string };
    readonly principalId: string;
  } | null>(null);
  function offerGrantFor(row: ConnectionRequestRow | undefined, gatekeeperId: string): boolean {
    if (row === undefined || row.requestedBy === selfPrincipalId || !canManage) return false;
    setGrantAfter({
      gatekeeper: { id: gatekeeperId, name: requestTargetText(row, t) },
      principalId: row.requestedBy,
    });
    return true;
  }

  function handleCompleted(result: CreateConnectionResult): void {
    setDrawer({ kind: 'closed' });
    void requests.reload();
    reloadRegistry();
    const answered =
      requests.state.status === 'ready' && result.connectionRequestId !== null
        ? requests.state.data.find((row) => row.id === result.connectionRequestId)
        : undefined;
    if (offerGrantFor(answered, result.gatekeeperId)) return;
    if (result.gatekeeperId) onSelectGatekeeper?.(result.gatekeeperId);
  }

  // UX acceptance of #620 (P2-3): 「在列表里找到它」 on a refused duplicate connection
  // (`endpoint_already_connected`) — the cards show names, not addresses. The drawer closes, and
  // once it has, the card of the Gatekeeper already at that address scrolls into view, marked as
  // the current row for a few seconds; its ⋯ menu holds 重新读取门的清单 / 重新签发连接密钥. A
  // card not in the list falls back to that Gatekeeper's 健康与操作 drawer.
  const [pointedGatekeeperId, setPointedGatekeeperId] = useState<string | null>(null);
  // The latest callback, read when the effect runs: a caller's inline function would otherwise
  // re-run it on every render, scrolling again and restarting the timer.
  const selectGatekeeper = useRef(onSelectGatekeeper);
  selectGatekeeper.current = onSelectGatekeeper;
  // Legacy 385 (UX acceptance of #620, P3-5): focus moves to that card too, once the drawer has
  // closed — otherwise the drawer hands it back to the button that opened it, and a screen-reader
  // or keyboard user never learns where the page jumped to.
  const focusCardOnClose = useRef<string | null>(null);
  function showGatekeeperCard(gatekeeperId: string): void {
    focusCardOnClose.current = gatekeeperId;
    setDrawer({ kind: 'closed' });
    setPointedGatekeeperId(gatekeeperId);
  }
  /** The drawer's own `onCloseAutoFocus`: it runs once the drawer is gone (its focus trap too), so
   *  focus can land on the card instead of the drawer's trigger. */
  function focusPointedCard(event: Event): void {
    const gatekeeperId = focusCardOnClose.current;
    focusCardOnClose.current = null;
    const card = gatekeeperId === null ? undefined : findGatekeeperCard(gatekeeperId);
    if (!card) return;
    event.preventDefault();
    card.focus({ preventScroll: true });
  }
  useEffect(() => {
    if (pointedGatekeeperId === null || drawer.kind !== 'closed') return;
    const card = findGatekeeperCard(pointedGatekeeperId);
    if (!card) {
      setPointedGatekeeperId(null);
      selectGatekeeper.current?.(pointedGatekeeperId);
      return;
    }
    card.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    const timer = window.setTimeout(() => setPointedGatekeeperId(null), 4000);
    return () => window.clearTimeout(timer);
  }, [pointedGatekeeperId, drawer.kind]);

  async function cancelRequest(row: ConnectionRequestRow): Promise<void> {
    try {
      const cancelled = await http.call<CancelConnectionRequestResult>(
        'cancel_connection_request',
        { connectionRequestId: row.id },
      );
      requests.mutate((rows) => rows.map((item) => (item.id === cancelled.id ? cancelled : item)));
    } catch (err) {
      if (describeError(err).code === 'illegal_transition') void requests.reload();
      // Shown by the confirm with `cancelConnectionRequestOverrides`; the kernel's text stays.
      throw err;
    }
  }

  const cancelOverrides = cancelConnectionRequestOverrides(t);
  /** Legacy 254: a request to enable a platform instance is withdrawn by its requester and
   *  declined by the owner (the kernel records which); a connection request keeps its wording. */
  function cancelCopy(row: ConnectionRequestRow): {
    readonly button: string;
    readonly title: string;
    readonly description: string;
    readonly confirm: string;
  } {
    if (row.gateInstance === undefined) {
      return {
        button: t('取消', 'Cancel'),
        title: t('取消连接申请', 'Cancel this connection request'),
        description: t(
          '申请回到「已取消」；门与已导入的 Operation 不受影响。只能取消自己的申请，所有者可取消任何申请。',
          'The request becomes cancelled; nothing registered is touched. Only your own request — the owner may cancel any.',
        ),
        confirm: t('取消申请', 'Cancel request'),
      };
    }
    if (row.requestedBy === selfPrincipalId) {
      return {
        button: t('撤回', 'Withdraw'),
        title: t('撤回启用申请', 'Withdraw the enable request'),
        description: t(
          '申请标为「申请人撤回」，这个门实例在本工作区仍未启用。',
          'The request is marked withdrawn by the requester; the instance stays not enabled here.',
        ),
        confirm: t('撤回申请', 'Withdraw request'),
      };
    }
    return {
      button: t('拒绝', 'Decline'),
      title: t('拒绝启用申请', 'Decline the enable request'),
      description: t(
        '申请标为「所有者拒绝」，这个门实例在本工作区不启用；申请人以后可以再申请。申请人那里只会重新显示「申请启用」，看不到被拒；需要的话另外告诉对方。',
        'The request is marked declined by the owner and the instance is not enabled here; the requester can ask again later. The requester only sees “Ask to enable” again, not that it was declined; tell them separately if they should know.',
      ),
      confirm: t('拒绝申请', 'Decline request'),
    };
  }

  /** Legacy 254: enabling from a request completes it (and any other open one for that instance);
   *  the queue, the catalog and the system cards read it back. */
  function handleEnabledFromRequest(
    row: ConnectionRequestRow,
    result: EnableGateInstanceResultWire,
  ): void {
    void requests.reload();
    void available.reload();
    reloadRegistry();
    offerGrantFor(row, result.gatekeeperId);
  }
  const createsConnections = can('create_connection');
  const canCreate = createsConnections !== false;
  const canRequest = can('request_connection') !== false;
  // An auditor reads neither its readiness nor the grants: the page says so once, read-only.
  const readsReadiness = can('execution_readiness') !== false;
  // #541 review: enabling a prepared instance is `enable_gate_instance` (owner) — once the reader's
  // role is known, the kernel's own predicate decides; before that, the 403 still tells.
  const canEnable = canCreate && can('enable_gate_instance') !== false;
  // Platform instances this workspace has not enabled yet (an enabled one already carries its
  // gatekeeper and is listed above as a connected system).
  const enableableCount = availableRows.filter((row) => !row.gatekeeperId).length;
  const gates = readiness.state.status === 'ready' ? readiness.state.data.gates : [];

  // S11 AA5b: the linked request (`linkedRequestId` above), once there is something to decide on.
  // A reader who may not read the requests is already told so by the section; nothing more here.
  useEffect(() => {
    if (linkedRequestId === null) return;
    if (requestsForbidden) {
      setLinkedRequestId(null);
      return;
    }
    if (requests.state.status !== 'ready' || createsConnections === null) return;
    const row = requests.state.data.find((item) => item.id === linkedRequestId);
    setLinkedRequestId(null);
    if (row?.status === 'requested' && row.gateInstance !== undefined) {
      // Legacy 254: answered by enabling the instance in its row below, not by completing a
      // connection (the kernel refuses `create_connection` on it).
      setLinkedRequestNote(null);
      document.getElementById('connection-requests-title')?.scrollIntoView?.({ block: 'start' });
      return;
    }
    if (row?.status === 'requested' && createsConnections) {
      setLinkedRequestNote(null);
      setDrawer({ kind: 'complete', request: row });
      return;
    }
    if (row !== undefined && row.status !== 'requested') setFilter('all');
    setLinkedRequestNote(
      row === undefined
        ? { kind: 'missing' }
        : row.status === 'requested'
          ? { kind: 'not_completable', row }
          : { kind: 'not_open', row },
    );
    document.getElementById('connection-requests-title')?.scrollIntoView?.({ block: 'start' });
  }, [linkedRequestId, requests.state, requestsForbidden, createsConnections]);

  // Batch 5: the tabs this reader is shown, each with how many it holds — systems connected here,
  // platform instances not enabled yet, requests waiting. 连接申请 only for a reader who can make
  // or answer one, as the section was.
  const showsRequests = canRequest || canCreate;
  const shownTab: SystemsTab = tab === 'requests' && !showsRequests ? 'connected' : tab;
  const tabOptions: { value: SystemsTab; label: string; count?: number; testId: string }[] = [
    {
      value: 'connected',
      label: t('已接入', 'Connected'),
      count: gates.length > 0 ? gates.length : undefined,
      testId: 'systems-tab-connected',
    },
    {
      value: 'available',
      label: t('可启用', 'Available'),
      count: enableableCount > 0 ? enableableCount : undefined,
      testId: 'systems-tab-available',
    },
    ...(showsRequests
      ? [
          {
            value: 'requests' as const,
            label: t('连接申请', 'Connection requests'),
            count: requestedCount > 0 ? requestedCount : undefined,
            testId: 'systems-tab-requests',
          },
        ]
      : []),
  ];

  return (
    <div className="page">
      <PageHeader
        title={t('系统与授权', 'Systems & access')}
        description={t(
          '每个系统一张卡：谁能用它、用不了差哪一步、哪些 Worker 覆盖它。',
          'One card per system: who can use it, what is missing when they cannot, and which Workers cover it.',
        )}
        breadcrumb={breadcrumbFor('systems', t)}
        primaryAction={
          canRequest ? (
            <Button
              variant="primary"
              onClick={() => setDrawer({ kind: 'launcher' })}
              data-testid="connect-system-button"
            >
              {t('接入一个系统', 'Connect a system')}
            </Button>
          ) : undefined
        }
        actions={
          canCreate ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="s" data-testid="connect-system-more">
                  {t('更多接入方式', 'More ways to connect')}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  data-testid="register-gate-button"
                  onSelect={() => setDrawer({ kind: 'complete', request: null })}
                >
                  {t('直接注册门（不经申请）', 'Register a gate directly (without a request)')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setDrawer({ kind: 'wizard' })}>
                  {t('接入向导', 'Onboarding wizard')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : undefined
        }
      />

      <Tabs<SystemsTab>
        variant="page"
        ariaLabel={t('系统与授权', 'Systems & access')}
        value={shownTab}
        onChange={setTab}
        options={tabOptions}
      />

      {shownTab === 'connected' ? (
        <>
          {!readsReadiness ? (
            <Notice testId="systems-read-only">
              {t(
                '你的角色是只读的：谁能用哪个系统由工作区所有者管理，这里不显示。平台为本工作区准备的系统在「可启用」里；要查某个系统被谁调用过，到「审计」页按资源筛选。',
                'Your role is read-only: who may use which system is managed by a workspace owner and is not shown here. The systems the platform prepared for this workspace are under Available; to see who called a system, filter the Audit page by resource.',
              )}
            </Notice>
          ) : readiness.state.status === 'loading' ? (
            <p className="text-3 text-small" data-testid="systems-loading">
              {t('正在加载系统…', 'Loading systems…')}
            </p>
          ) : readiness.state.status === 'error' ? (
            <ErrorBanner
              error={readiness.state.error}
              title={t('无法加载系统', 'Could not load systems')}
              onRetry={() => void readiness.reload()}
              testId="systems-error"
            />
          ) : gates.length === 0 && enableableCount > 0 ? (
            // Audit P1-16: systems the platform already prepared are one click away below — "nothing
            // connected yet" next to them read as a contradiction. The header's 接入一个系统 stays the
            // one primary button on the page. #541 review: only rows not yet enabled count, and only a
            // reader who can enable them (`canEnable` below) is told to.
            <EmptyState
              title={
                canEnable
                  ? t(
                      `有 ${enableableCount} 个系统已就绪，等待启用`,
                      `${enableableCount} system(s) ready to enable`,
                    )
                  : t(
                      `有 ${enableableCount} 个系统已就绪，等工作区所有者启用`,
                      `${enableableCount} system(s) ready, waiting for a workspace owner to enable`,
                    )
              }
              body={
                canEnable
                  ? t(
                      '平台已经准备好了这些系统，在「可启用」里启用后，就能在这里授权成员使用。',
                      'The platform has prepared these systems; enable one under Available, then grant members access to it here.',
                    )
                  : t(
                      '平台已经准备好了这些系统，需要工作区所有者启用并授权后你才能使用，请联系工作区所有者。',
                      'The platform has prepared these systems; a workspace owner has to enable one and grant you access before you can use it. Ask a workspace owner.',
                    )
              }
              action={
                <Button
                  variant="secondary"
                  onClick={() => setTab('available')}
                  data-testid="systems-empty-see-available"
                >
                  {canEnable
                    ? t('查看待启用的系统', 'See the systems to enable')
                    : t('查看这些系统', 'See these systems')}
                </Button>
              }
              testId="systems-empty"
            />
          ) : gates.length === 0 ? (
            <EmptyState
              title={t('还没有接入任何系统', 'No system connected yet')}
              // Design review P3-9: only what this reader can do.
              body={
                createsConnections === true
                  ? t(
                      '点上方的「接入一个系统」，把第一个系统接到门后面，之后就能在这里授权成员使用它。',
                      'Use "Connect a system" above to bring the first one in behind a gate; you can then grant members access to it here.',
                    )
                  : canRequest
                    ? t(
                        '点上方的「接入一个系统」提出申请；工作区所有者完成接入后，它会出现在这里。',
                        'Use "Connect a system" above to ask for one; it shows up here once a workspace owner connects it.',
                      )
                    : t(
                        '工作区所有者接入系统后，它会出现在这里。',
                        'Systems show up here once a workspace owner connects them.',
                      )
              }
              testId="systems-empty"
            />
          ) : (
            <ul
              className="data-list systems-list"
              aria-label={t('已接入的系统', 'Connected systems')}
            >
              {gates.map((gate) => {
                const rows: readonly SystemAccessGranteeRow[] = directory
                  ? (grantsByGate.get(gate.gateId) ?? []).map((row) => ({
                      grantId: row.id,
                      principalId: row.principalId,
                      principalName: principalNames.get(row.principalId),
                      principalRole: principalRoles.get(row.principalId),
                    }))
                  : selfPrincipalId
                    ? [{ grantId: '', principalId: selfPrincipalId }]
                    : [];
                return (
                  <SystemAccessCard
                    key={gate.gateId}
                    http={http}
                    gate={gate}
                    healthInfo={
                      healthByGate.get(gate.gateId) ?? {
                        linked: false,
                        ...(gateHealth.has(gate.gateId)
                          ? { health: gateHealth.get(gate.gateId) }
                          : {}),
                      }
                    }
                    drafts={draftsByGate.get(gate.gateId) ?? NO_DRAFTS}
                    publishableCount={publishableByGate.get(gate.gateId) ?? 0}
                    firstPublishes={firstPublishesByGate.get(gate.gateId) ?? NO_FIRST_PUBLISHES}
                    heldForAPerson={heldForAPersonByGate.get(gate.gateId) ?? NO_HELD_DRAFTS}
                    heldBack={heldBackByGate.get(gate.gateId)}
                    canPublish={can('publish_manifest') !== false}
                    onPublished={reloadRegistry}
                    workerNames={workerNames}
                    rows={rows}
                    directory={directory}
                    canManage={canManage}
                    readinessByPrincipal={readinessByPrincipal}
                    // The cards below only render once `readiness` (the baseline, self read) is
                    // itself `ready` — so a row's own "pending" state only ever needs to track the
                    // batched per-*other*-member reads; the self row's entry is already in
                    // `readinessByPrincipal` by construction (`readiness.state.status === 'ready'` is
                    // exactly the condition under which `gates` — and this whole branch — renders).
                    readinessLoading={memberReadiness.loading}
                    onOpenDetail={(id) => onSelectGatekeeper?.(id)}
                    onRevoke={handleRevoke}
                    onGranted={reloadGrants}
                    selfPrincipalId={selfPrincipalId}
                    platformAdmin={platformAdmin}
                    current={gate.gateId === pointedGatekeeperId}
                    addressChangePending={movePendingGates.has(gate.gateId)}
                    onAddressChangeClosed={rereadMoves}
                  />
                );
              })}
            </ul>
          )}
        </>
      ) : null}

      {/* --- 连接申请 Connection requests (owner queue; ported unchanged from ConnectionsPage) --- */}
      {shownTab === 'requests' ? (
        <>
          {showsRequests ? (
            <section className="section" aria-labelledby="connection-requests-title">
              <div className="section-header">
                <h2 id="connection-requests-title">{t('连接申请', 'Connection requests')}</h2>
                {!requestsForbidden ? (
                  // Bugfix (PR #324 review): this was a `<fieldset>` of individual `kit/button`
                  // `primary`/`secondary` pairs — a proper segmented control (`kit/tabs`) instead, same
                  // component the rest of the redesign already uses for this exact pattern (e.g.
                  // 能力目录's Skill/Worker tabs).
                  <Tabs
                    ariaLabel={t('筛选连接申请', 'Filter connection requests')}
                    value={filter}
                    onChange={setFilter}
                    options={REQUEST_FILTERS.map((value) => ({
                      value,
                      label:
                        value === 'all'
                          ? t('全部', 'All')
                          : labelText(statusChipStyle('connectionRequest', value), t),
                    }))}
                  />
                ) : null}
              </div>

              {linkedRequestNote !== null ? <LinkedRequestNotice note={linkedRequestNote} /> : null}
              {requestsForbidden ? (
                <Notice testId="requests-forbidden">
                  {t(
                    '只有工作区所有者能看到连接申请列表。你仍可以发起申请，由所有者完成。',
                    'Only the workspace owner can see the connection requests. You can still raise one; the owner completes it.',
                  )}
                </Notice>
              ) : requests.state.status === 'loading' ? (
                <p className="text-3 text-small" data-testid="requests-loading">
                  {t('正在加载连接申请…', 'Loading connection requests')}
                </p>
              ) : requests.state.status === 'error' ? (
                <ErrorBanner
                  error={requests.state.error}
                  title={t('无法加载连接申请', 'Could not load connection requests')}
                  onRetry={() => void requests.reload()}
                  testId="requests-error"
                />
              ) : requestRows.length === 0 ? (
                <EmptyState
                  title={
                    filter === 'requested'
                      ? t('没有待处理的连接申请', 'No open connection requests')
                      : t('没有连接申请', 'No connection requests')
                  }
                  body={t(
                    '智能体（或你自己）可以申请接入一个系统；在这里完成申请，会注册这个门，并把它的 Operation 导入为草稿。',
                    'An agent (or you) can request a system; completing the request here registers the Gatekeeper and imports its Operations as drafts.',
                  )}
                  action={
                    <Button variant="secondary" onClick={() => setDrawer({ kind: 'request' })}>
                      {t('申请连接', 'Request connection')}
                    </Button>
                  }
                  testId="requests-empty"
                />
              ) : (
                <div className="stack-s" data-testid="requests-list">
                  {requestRows.map((row) => (
                    <div className="row-wrap" key={row.id} data-testid="request-row">
                      <StatusChip machine="connectionRequest" status={row.status} size="s" />
                      {/* Legacy 254: a request to enable a platform instance asks for the instance,
                       *  not for a kind of connection — its transport says nothing to the owner. */}
                      {row.gateInstance === undefined ? (
                        <span className="tag" data-testid="request-kind">
                          {transportKindLabel(row.kind, t)}
                        </span>
                      ) : null}
                      <RequestSubject row={row} />
                      {row.status === 'cancelled' && row.cancelReason !== undefined ? (
                        <span className="text-3 text-small" data-testid="request-cancel-reason">
                          {cancelReasonText(row.cancelReason, t)}
                        </span>
                      ) : null}
                      {/* Legacy 247 ②: the requester by name (the page already reads the members). */}
                      <span
                        className="text-3 text-small"
                        title={row.requestedBy}
                        data-testid="request-by"
                      >
                        {t('由', 'by')}{' '}
                        {principalNames.get(row.requestedBy) ?? shortId(row.requestedBy)}
                      </span>
                      {row.adminAgentSessionId !== undefined ? (
                        <AdminAgentActingMark testId="request-admin-agent" explained />
                      ) : null}
                      <time className="text-3 text-small" title={formatDateTime(row.requestedAt)}>
                        {formatRelative(row.requestedAt, t)}
                      </time>
                      {row.gatekeeperId ? (
                        <span className="text-3 text-small" title={row.gatekeeperId}>
                          {t('门', 'gate')} {shortId(row.gatekeeperId)}
                        </span>
                      ) : null}
                      {row.status === 'requested' &&
                      row.gateInstance === undefined &&
                      !platformAdmin &&
                      trialSelfConnectApplies(trialWorkspace, row.kind) ? (
                        <span className="text-3 text-small" data-testid="request-trial-note">
                          {trialRequestNeedsPlatformAdminNote(t)}
                        </span>
                      ) : null}
                      {row.status === 'requested' ? (
                        <span className="row-wrap">
                          {row.gateInstance !== undefined ? (
                            // Legacy 254: the owner answers by enabling the instance — the same
                            // preview and confirm as 「待启用的平台实例」; the enable completes it. An
                            // instance the platform deleted (no name left to read) cannot be
                            // enabled: only 拒绝 is offered.
                            canEnable && row.gateInstance.displayName !== null ? (
                              <EnableGateConfirm
                                key={row.id}
                                http={http}
                                gateId={row.gateInstance.gateId}
                                gateDisplayName={row.gateInstance.displayName}
                                label={t('启用', 'Enable')}
                                platformAdmin={platformAdmin}
                                onEnabled={(result) => handleEnabledFromRequest(row, result)}
                                testId={`enable-request-${row.id}`}
                              />
                            ) : null
                          ) : canCreate ? (
                            <Button
                              variant="secondary"
                              size="s"
                              onClick={() => setDrawer({ kind: 'complete', request: row })}
                            >
                              {t('完成', 'Complete')}
                            </Button>
                          ) : null}
                          <Confirm
                            tier="medium"
                            open={cancelling?.id === row.id}
                            onOpenChange={(open) => setCancelling(open ? row : null)}
                            anchor={
                              <Button
                                variant="ghost"
                                size="s"
                                onClick={() => setCancelling(row)}
                                data-testid={`cancel-request-${row.id}`}
                              >
                                {cancelCopy(row).button}
                              </Button>
                            }
                            title={cancelCopy(row).title}
                            description={cancelCopy(row).description}
                            target={
                              row.gateInstance === undefined
                                ? `${transportKindLabel(row.kind, t)} · ${requestTargetText(row, t)}`
                                : requestTargetText(row, t)
                            }
                            confirmLabel={cancelCopy(row).confirm}
                            cancelLabel={t('保留', 'Keep')}
                            danger
                            onConfirm={() => cancelRequest(row)}
                            errorOverrides={cancelOverrides}
                            testId="cancel-request-confirm"
                          />
                        </span>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </section>
          ) : null}
        </>
      ) : null}

      {/* --- 待启用的平台实例 (unchanged component) ------------------------------------------- */}
      {shownTab === 'available' ? (
        <section className="section" id={AVAILABLE_SECTION_ID}>
          <AvailableGateInstancesSection
            http={http}
            available={available}
            onEnabled={() => {
              reloadRegistry();
              // Legacy 254: the enable completed any open request for that instance.
              void requests.reload();
            }}
            canEnable={canEnable}
            canRequestEnable={can('request_gate_instance_enable') !== false}
            canEnterCredential={can('issue_gate_credential_token') !== false}
            platformAdmin={platformAdmin}
            focusCredentialFor={credentialGatekeeperId}
            onCredentialFocused={clearCredentialLink}
          />
        </section>
      ) : null}

      <Sheet
        open={drawer.kind === 'request'}
        onOpenChange={(open) => !open && setDrawer({ kind: 'closed' })}
      >
        <SheetContent data-testid="request-connection-drawer">
          <SheetHeader>
            <SheetTitle>{t('申请连接', 'Request a connection')}</SheetTitle>
            <SheetDescription>
              {t(
                '为工作区所有者创建一张连接申请卡，由所有者完成它。',
                'Creates a connection-request card for the workspace owner to complete.',
              )}
            </SheetDescription>
          </SheetHeader>
          {drawer.kind === 'request' ? (
            <RequestConnectionForm
              http={http}
              onCancel={() => setDrawer({ kind: 'closed' })}
              onDone={() => {
                setDrawer({ kind: 'closed' });
                void requests.reload();
              }}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      {/* Design review P2-13: right after a request is answered, who may use the system. */}
      <GrantGateDrawer
        http={http}
        open={grantAfter !== null}
        onOpenChange={(open) => {
          if (!open) setGrantAfter(null);
        }}
        lockedGatekeeper={grantAfter?.gatekeeper}
        initialPrincipalId={grantAfter?.principalId}
        description={t(
          '系统已经接好。申请它的人要获得授权才能用：确认人选后点「授予」，也可以先关掉，以后在这个系统的卡片上授权。',
          'The system is connected. Whoever asked for it can use it once it is granted to them: check the member and choose Grant — or close this and grant it later from the system’s card.',
        )}
        onGranted={() => {
          setGrantAfter(null);
          void grantsList.reload();
        }}
      />

      <Sheet
        open={drawer.kind === 'complete'}
        onOpenChange={(open) => !open && setDrawer({ kind: 'closed' })}
      >
        <SheetContent
          size="wide"
          data-testid="complete-connection-drawer"
          onCloseAutoFocus={focusPointedCard}
        >
          <SheetHeader>
            <SheetTitle>
              {drawer.kind === 'complete' && drawer.request
                ? t('完成连接', 'Complete connection')
                : t('直接注册门', 'Register a gate')}
            </SheetTitle>
            <SheetDescription>
              {t(
                '注册一个已在跑的门实例、把清单导入为草稿；凭证只存在门里。',
                'Registers the Gatekeeper, imports its manifest as drafts, and stores the credential in the gate only.',
              )}
              {drawer.kind === 'complete' && !drawer.request
                ? // Legacy 668 (UX acceptance of #1046): the menu's 「不经申请」 says what is left out.
                  t(
                    '结果和「申请连接」后再「完成连接」相同，只是不留申请记录。',
                    ' The result is the same as requesting a connection and then completing it, except that no request is recorded.',
                  )
                : null}
            </SheetDescription>
          </SheetHeader>
          {drawer.kind === 'complete' ? (
            <CompleteConnectionForm
              key={drawer.request?.id ?? 'direct'}
              http={http}
              request={drawer.request}
              requesterName={
                drawer.request ? principalNames.get(drawer.request.requestedBy) : undefined
              }
              onDone={handleCompleted}
              onCancel={() => setDrawer({ kind: 'closed' })}
              onShowGatekeeper={showGatekeeperCard}
              trialWorkspace={trialWorkspace}
              platformAdmin={platformAdmin}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      <Sheet
        open={drawer.kind === 'launcher'}
        onOpenChange={(open) => !open && setDrawer({ kind: 'closed' })}
      >
        <SheetContent size="wide" data-testid="connect-system-drawer">
          <SheetHeader>
            <SheetTitle>{t('接入一个系统', 'Connect a system')}</SheetTitle>
            <SheetDescription>{launcherStepsText(t)}</SheetDescription>
          </SheetHeader>
          {drawer.kind === 'launcher' ? (
            <ConnectSystemLauncher
              http={http}
              origin="workspace"
              platformAdmin={platformAdmin}
              canEnable={canEnable}
              available={availableRows}
              onEnabled={() => {
                void available.reload();
                reloadRegistry();
              }}
              onCancel={() => setDrawer({ kind: 'closed' })}
              onFinished={(result) => {
                setDrawer({ kind: 'closed' });
                void available.reload();
                reloadRegistry();
                if (result.gatekeeperId) onSelectGatekeeper?.(result.gatekeeperId);
              }}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      <Sheet
        open={drawer.kind === 'wizard'}
        onOpenChange={(open) => !open && setDrawer({ kind: 'closed' })}
      >
        <SheetContent
          size="wide"
          data-testid="onboarding-wizard-drawer"
          onCloseAutoFocus={focusPointedCard}
        >
          <SheetHeader>
            <SheetTitle>{t('接入向导', 'Onboarding wizard')}</SheetTitle>
            <SheetDescription>
              {t(
                '类型 → 目标/凭证 → 导入清单 → 复核 Operation → 完成。',
                'Kind → target/credential → import manifest → review operations → done.',
              )}
            </SheetDescription>
          </SheetHeader>
          {drawer.kind === 'wizard' ? (
            <OnboardingWizard
              http={http}
              onCancel={() => setDrawer({ kind: 'closed' })}
              onShowGatekeeper={showGatekeeperCard}
              onFinished={(gatekeeperId) => {
                setDrawer({ kind: 'closed' });
                reloadRegistry();
                void requests.reload();
                onSelectGatekeeper?.(gatekeeperId);
              }}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      <Sheet
        open={selectedGatekeeperId !== undefined}
        onOpenChange={(open) => {
          if (open) return;
          onSelectGatekeeper?.(null);
          rereadMoves();
        }}
      >
        <SheetContent data-testid="gatekeeper-detail-drawer">
          <SheetHeader>
            <SheetTitle>{t('健康与操作', 'Health & operations')}</SheetTitle>
            {selectedGatekeeperId ? (
              <SheetDescription className="mono">{selectedGatekeeperId}</SheetDescription>
            ) : null}
          </SheetHeader>
          {selectedGatekeeperId ? (
            <GatekeeperDetailDrawer
              key={selectedGatekeeperId}
              http={http}
              gatekeeperId={selectedGatekeeperId}
              cardGate={
                readiness.state.status === 'ready'
                  ? readiness.state.data.gates.find((g) => g.gateId === selectedGatekeeperId)
                  : undefined
              }
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}

/** S11 AA5b: 系统与授权 was opened on one connection request (the admin chat's link) and its
 *  完成连接 drawer could not open — why, and what is left to do. */
/** What a request in the owner queue asks for: the address of a system to connect (legacy 247:
 *  masked or cut when it carried a credential), or — legacy 254 — the platform instance to enable,
 *  by name; never an empty address. */
function RequestSubject({ row }: { readonly row: ConnectionRequestRow }) {
  const t = useT();
  const target = row.target;
  if (target === undefined) {
    return row.gateInstance !== undefined ? (
      <span data-testid="request-gate-instance" title={row.gateInstance.gateId}>
        {gateEnableRequestText(row.gateInstance, t)}
      </span>
    ) : null;
  }
  return (
    <>
      {/* Legacy 247 ①: an old request's address can carry a credential; the kernel masks it
       *  (whole, or in place inside a path), and the row says so rather than showing
       *  `[redacted]` as part of an address. */}
      {addressMasked(target) ? (
        <span className="text-small text-warn" data-testid="request-target-masked">
          {addressText(target, t)}
        </span>
      ) : (
        <span className="mono truncate">{target}</span>
      )}
      {/* Legacy 247: the kernel cut a credential out of an old request's address (user info,
       *  query, fragment) and left no mask behind — the row says the address shown is not the
       *  whole one that was asked for. */}
      {row.targetRedacted === true && !addressMasked(target) ? (
        <span className="text-small text-warn" data-testid="request-target-cut">
          {targetCutNote(t)}
        </span>
      ) : null}
    </>
  );
}

function LinkedRequestNotice({ note }: { readonly note: LinkedRequestNote }) {
  const t = useT();
  if (note.kind === 'missing') {
    return (
      <Notice tone="warn" testId="linked-request-note">
        {t(
          '这个工作区里没有你从对话打开的连接申请。它可能是在另一个工作区里提出的：切换到那个工作区，再从对话里打开它。',
          'The connection request you opened from the chat is not in this workspace. It may have been made in another one: switch to that workspace and open it from the chat again.',
        )}
      </Notice>
    );
  }
  if (note.kind === 'not_completable') {
    return (
      <Notice tone="info" testId="linked-request-note">
        {t(
          '你从对话打开的连接申请还在等人完成，但你的角色不能完成连接：请工作区所有者在下面的列表里完成它。',
          'The connection request you opened from the chat is still waiting, but your role cannot complete connections: ask a workspace owner to complete it in the list below.',
        )}
      </Notice>
    );
  }
  const { row } = note;
  return (
    <Notice tone="info" testId="linked-request-note">
      {row.status === 'completed' ? (
        <>
          {t(
            '你从对话打开的连接申请已经完成了。',
            'The connection request you opened from the chat is already complete.',
          )}
          {row.gatekeeperId !== null ? (
            <>
              {' '}
              <RouteLink href={hrefs.gatekeeper(row.gatekeeperId)} testId="linked-request-gate">
                {t('查看接入的系统', 'View the connected system')}
              </RouteLink>
            </>
          ) : null}
        </>
      ) : (
        t(
          '你从对话打开的连接申请已经取消了，什么也没有接入。还需要它的话，请智能体重新申请，或在下面自己申请连接。',
          'The connection request you opened from the chat was cancelled, and nothing was connected. If it is still needed, ask the agent to request it again, or request the connection yourself below.',
        )
      )}
    </Notice>
  );
}
