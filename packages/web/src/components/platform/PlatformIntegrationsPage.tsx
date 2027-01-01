import type {
  ConnectorModeWire,
  ConnectorWire,
  ExternalRuntimeWire,
  GateInstanceWire,
  SelfConnectionWire,
} from '@nexttime/shared';
import { SessionKindSchema, isGenericConnector } from '@nexttime/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { addressText } from '../../lib/connections.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { connectorModeLabel, principalShownName, transportKindLabel } from '../../lib/labels.js';
import { launcherStepsText } from '../../lib/launcher-steps.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { type IntegrationsTab, hrefs, navigate, readIntegrationsTab } from '../../lib/router.js';
import { deriveGateInstanceStatus, deriveSelfConnectionStatus } from '../../lib/status-tone.js';
import { ConnectSystemLauncher } from '../connect/ConnectSystemLauncher.js';
import { distinctShortIds, sessionKindLabel } from '../handles/HandlesList.js';
import { Confirm } from '../kit/confirm.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { FilterBar, FilterSelect } from '../kit/filter-bar.js';
import { LearnMore } from '../kit/learn-more.js';
import { PageHeader } from '../kit/page-header.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { RowMenu, type RowMenuItem } from '../kit/row-menu.js';
import { Tabs } from '../kit/tabs.js';
import { Button } from '../ui/Button.js';
import { Drawer } from '../ui/Drawer.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { Field, Input, describedBy } from '../ui/Field.js';
import { Notice } from '../ui/Notice.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { StatusChip } from '../ui/StatusChip.js';
import { awaitingWorkspaceCount, awaitingWorkspacesBadge } from './AwaitingWorkspaces.js';
import { CreateGateInstanceForm } from './CreateGateInstanceForm.js';
import { changesBlocked, changesBlockedBadge } from './GateChangeScope.js';
import { GateInstanceDetailPanel } from './GateInstanceDetailPanel.js';
import { PlatformError } from './PlatformError.js';
import { GateAddressChangeHistory } from './integrations/GateAddressChangeHistory.js';
import { GateAddressChanges } from './integrations/GateAddressChanges.js';
import {
  canBePlatformPreset,
  hiddenFromWorkspaces,
  hiddenInstanceBadge,
  useConnectorsByName,
} from './integrations/connector-visibility.js';
import { useConnectorDenyList } from './integrations/useConnectorDenyList.js';
import { useConnectorMode } from './integrations/useConnectorMode.js';
import { useGateInstancesPanel } from './integrations/useGateInstancesPanel.js';
import { useRevokeRuntime } from './integrations/useRevokeRuntime.js';
import {
  SUSPENSION_REASON_MAX,
  useSelfConnectionSuspension,
} from './integrations/useSelfConnectionSuspension.js';

const CONNECTOR_MODE_VALUES: readonly ConnectorModeWire[] = [
  'disabled',
  'self_serve',
  'platform_preset',
];

type Tab = IntegrationsTab;

/** The tab a bare `#/platform/integrations[?tab=…]` names; `null` on an instance's own URL. */
function tabInHash(): Tab | null {
  const hash = window.location.hash;
  if (hash.split('?')[0] !== hrefs.platformIntegrations()) return null;
  return readIntegrationsTab(hash) ?? 'connectors';
}

export interface PlatformIntegrationsPageProps {
  readonly http: CapabilityCaller;
  /** S6-C: `#/platform/integrations/<gateId>` — opens the 门实例 tab with that instance's drawer
   *  (the deep link the workspace page's "平台实例" chip uses). Needs `lib/router.ts` to parse the
   *  trailing segment (another lane's file; the exact route lines are in the S6-C report). */
  readonly selectedGateId?: string;
  readonly onSelectGate?: (gateId: string | null) => void;
}

/**
 * components/platform/PlatformIntegrationsPage: 集成 Integrations (`/platform/integrations`,
 * docs/platform-admin-design.md §6.3 集成) — P-B1's platform-scope half: the connector catalog
 * (three-state mode + a per-connector Operation deny-list), every gate instance that has
 * announced itself (rename / enable-disable / MCP trust / test connection), the gates workspaces
 * connected themselves (P0b: the platform's per-connection 暂停 / 恢复 cut-off for them — the
 * connector mode only gates new connections), and the inventory of external runtimes (Claude
 * Code, a local pi over `/mcp`, a collector) across every workspace.
 * The workspace-side "enable from platform catalog" and "issue a service Handle" halves live on
 * `ConnectionsPage`/`AccessPage` instead — they need a workspace and a Principal, which this
 * platform-scope page has neither of (design §6.3's own split, `development-tasks.md` §P-B
 * "拆分与决定").
 *
 * S6-C (docs/console-completion-plan.md §5.6): the page's one primary action is "接入一个系统
 * Connect a system" — the same `ConnectSystemLauncher` the workspace 系统接入 page opens, mounted
 * here with `origin: 'platform'` (the workspace steps link to 系统接入). The 门实例 tab keeps its
 * own 新建门宿主实例 button as the quick path.
 *
 * Each tab's own state/business logic (console redesign P1) moved to `platform/integrations/use*`
 * hooks — none of them render anything or need `components/ui/*`. The tabs' JSX itself stays here:
 * it renders `Button`/`Drawer`/`EmptyState`/`ErrorBanner`/`Notice`/`SkeletonRows`/
 * `StatusChip`, none of which have an identical-rendering `components/kit/*` replacement yet
 * (`scripts/guards/legacy-ui-importers.json`).
 */
export function PlatformIntegrationsPage({
  http,
  selectedGateId,
  onSelectGate,
}: PlatformIntegrationsPageProps) {
  const t = useT();
  const [tab, setTab] = useState<Tab>(
    selectedGateId !== undefined ? 'instances' : (tabInHash() ?? 'connectors'),
  );
  // Legacy 380: the tab is in the URL — a change writes it, and back / forward reads it again.
  function changeTab(next: Tab): void {
    setTab(next);
    navigate(hrefs.platformIntegrationsTab(next));
  }
  useEffect(() => {
    const follow = () => {
      const fromHash = tabInHash();
      if (fromHash !== null) setTab(fromHash);
    };
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const [launcherOpen, setLauncherOpen] = useState(false);
  // The 自己接入的门 tab's connector filter — set from a connector row's count, or the tab's own select.
  const [selfConnector, setSelfConnector] = useState<string | null>(null);
  // The instance drawer to open: the route's (deep link) or, until `lib/router.ts` carries that
  // segment, a local one the launcher's finish sets — so "finish → see the instance" works either way.
  const [localGateId, setLocalGateId] = useState<string | undefined>(undefined);
  const openGateId = selectedGateId ?? localGateId;
  // A deep link that arrives after mount (the hash changing under an already-rendered page) still
  // lands on the instances tab.
  useEffect(() => {
    if (selectedGateId !== undefined) setTab('instances');
  }, [selectedGateId]);
  function selectGate(gateId: string | null): void {
    setLocalGateId(gateId ?? undefined);
    onSelectGate?.(gateId);
  }

  return (
    <div className="page" data-testid="platform-integrations-page">
      <PageHeader
        title={t('集成', 'Integrations')}
        description={t(
          '智能体能连哪些系统，从这里接入、放开和切断。',
          'Which systems agents can reach: connect, open up and cut off from here.',
        )}
        more={t(
          '平台的集成目录：接入包、已公布的门实例、工作区自己接入的门，以及正在使用它们的外部运行时。',
          "The platform's integration catalog: connectors, the gate instances that announced themselves, the gates workspaces connected themselves, and the external runtimes using them.",
        )}
        breadcrumb={breadcrumbFor('platformIntegrations', t)}
        primaryAction={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => setLauncherOpen(true)}
            data-testid="connect-system-button"
          >
            {t('接入一个系统', 'Connect a system')}
          </Button>
        }
      />

      <Drawer
        open={launcherOpen}
        onClose={() => setLauncherOpen(false)}
        title={t('接入一个系统', 'Connect a system')}
        subtitle={launcherStepsText(t)}
        wide
        testId="connect-system-drawer"
      >
        {launcherOpen ? (
          <ConnectSystemLauncher
            http={http}
            origin="platform"
            onCancel={() => setLauncherOpen(false)}
            onFinished={(result) => {
              setLauncherOpen(false);
              if (result.gateId) {
                // `selectGate` writes the instance's own URL.
                setTab('instances');
                selectGate(result.gateId);
              }
            }}
          />
        ) : null}
      </Drawer>

      <Tabs<Tab>
        variant="page"
        ariaLabel="Integrations tabs"
        value={tab}
        onChange={changeTab}
        options={[
          {
            value: 'connectors',
            label: t('接入包', 'Connectors'),
            testId: 'integrations-tab-connectors',
          },
          {
            value: 'instances',
            label: t('门实例', 'Gate instances'),
            testId: 'integrations-tab-instances',
          },
          {
            value: 'self',
            label: t('自己接入的门', 'Self-connected gates'),
            testId: 'integrations-tab-self',
          },
          {
            value: 'runtimes',
            label: t('外部运行时', 'External runtimes'),
            testId: 'integrations-tab-runtimes',
          },
        ]}
      />

      {tab === 'connectors' ? (
        <ConnectorsTab
          http={http}
          onShowSelfConnections={(connector) => {
            setSelfConnector(connector);
            changeTab('self');
          }}
        />
      ) : null}
      {tab === 'instances' ? (
        <GateInstancesTab
          http={http}
          selectedGateId={openGateId}
          onSelectGate={selectGate}
          onShowConnectors={() => {
            selectGate(null);
            changeTab('connectors');
          }}
        />
      ) : null}
      {tab === 'self' ? (
        <SelfConnectionsTab
          http={http}
          connector={selfConnector}
          onConnectorChange={setSelfConnector}
          onShowInstance={(gateId) => {
            setTab('instances');
            selectGate(gateId);
          }}
        />
      ) : null}
      {tab === 'runtimes' ? <ExternalRuntimesTab http={http} /> : null}
    </div>
  );
}

// -------------------------------------------------------------------------------------------
// 接入包 Connectors
// -------------------------------------------------------------------------------------------

function ConnectorsTab({
  http,
  onShowSelfConnections,
}: {
  readonly http: CapabilityCaller;
  /** Opens 自己接入的门 filtered to one connector (its row's count). */
  readonly onShowSelfConnections: (connector: string) => void;
}) {
  const t = useT();
  const connectors = useCapabilityList<ConnectorWire>(http, 'list_connectors', {});
  const rows = connectors.state.status === 'ready' ? connectors.state.data.items : [];
  // UX acceptance of #538 (out of scope there): which connectors have enabled instances — those
  // vanish from every workspace's catalog unless the connector is platform preset. A failed read
  // just leaves the hint out.
  const instances = useCapabilityList<GateInstanceWire>(http, 'list_gate_instances', ALL_INSTANCES);
  const enabledByConnector = new Map<string, number>();
  if (instances.state.status === 'ready') {
    for (const instance of instances.state.data.items) {
      if (instance.status !== 'enabled') continue;
      enabledByConnector.set(
        instance.connector,
        (enabledByConnector.get(instance.connector) ?? 0) + 1,
      );
    }
  }

  // The connector whose 「允许调用的操作」 is open in the drawer.
  const [openName, setOpenName] = useState<string | null>(null);
  const open = rows.find((row) => row.name === openName);

  function replace(updated: ConnectorWire): void {
    connectors.mutate((data) => ({
      ...data,
      items: data.items.map((row) => (row.name === updated.name ? updated : row)),
    }));
  }

  /** Under the row it is about: too long for a cell, and nothing else on this page says it. */
  function hiddenNote(connector: ConnectorWire) {
    const count = enabledByConnector.get(connector.name) ?? 0;
    if (connector.mode === 'platform_preset' || count === 0) return null;
    return (
      <p
        className="m-0 text-12 text-text-2"
        data-testid={`connector-hidden-instances-${connector.name}`}
      >
        {t(
          `${count} 个已启用的实例不会出现在工作区的「待启用的平台实例」里（不是「平台预置」），还没启用它们的工作区看不到，也启用不了；已经启用的工作区照常使用。`,
          `${count} enabled instance(s) do not show up in a workspace's “Platform instances pending enable” (not platform preset): a workspace that has not enabled them can neither see nor enable them; workspaces that already did keep using them.`,
        )}
      </p>
    );
  }

  return (
    <div className="stack" data-testid="integrations-connectors">
      {connectors.state.status === 'loading' ? (
        <SkeletonRows
          count={3}
          label={t('正在加载接入包…', 'Loading connectors')}
          testId="connectors-loading"
        />
      ) : connectors.state.status === 'error' ? (
        <ErrorBanner
          error={connectors.state.error}
          title={t('无法加载接入包目录', 'Could not load the connector catalog')}
          onRetry={() => void connectors.reload()}
          testId="connectors-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="grid"
          title={t('还没有接入包', 'No connectors yet')}
          testId="connectors-empty"
        />
      ) : (
        <DataTable
          columns={connectorColumns(onShowSelfConnections, t)}
          rowActions={(row) => (
            <ConnectorActions
              http={http}
              connector={row}
              enabledInstanceCount={enabledByConnector.get(row.name) ?? 0}
              onChanged={replace}
              onOpen={() => setOpenName(row.name)}
            />
          )}
          rowDetail={(row) => hiddenNote(row)}
          onRowClick={(row) => setOpenName(row.name)}
          data={rows}
          getRowId={(row) => row.name}
          ariaLabel={t('接入包', 'Connectors')}
          testId="connectors-table"
          rowTestId={(row) => `connector-row-${row.name}`}
        />
      )}

      <Drawer
        open={open !== undefined}
        onClose={() => setOpenName(null)}
        title={open?.name ?? t('接入包', 'Connector')}
        subtitle={
          open
            ? `${transportKindLabel(open.kind, t)} · ${connectorOriginLabel(open, t)} · ${connectorModeLabel(open.mode, t)}`
            : undefined
        }
        testId="connector-drawer"
      >
        {open ? (
          <ConnectorDenyList key={open.name} http={http} connector={open} onChanged={replace} />
        ) : null}
      </Drawer>
    </div>
  );
}

/** R-41 (review 2026-10-02, maintainer decision D-19(a)): what a mode switch actually does — the
 *  mode is catalog visibility plus the gate on NEW connections (`enable_gate_instance`, and for the
 *  generic kinds `create_connection` / `request_connection`, R-40); it never touches a workspace
 *  that already enabled the connector. The real cut-off for those is the Operation deny list, which
 *  the same confirm offers (`useConnectorMode`'s `alsoDisableOperations`). A gate a workspace
 *  connected itself is outside both; P0b gave it its own cut-off (自己接入的门 → 暂停). */
function connectorModeDescription(
  pendingMode: ConnectorModeWire | null,
  catalogOnly: boolean,
  t: Translate,
  hidesEnabled = 0,
): string {
  // Leaving platform preset takes its enabled instances out of every workspace's catalog — said
  // first, with the count (UX acceptance of #538: nothing said so).
  const hides =
    hidesEnabled > 0
      ? t(
          `这个接入包有 ${hidesEnabled} 个已启用的实例，切换后它们会从各工作区的「待启用的平台实例」里消失，工作区也不能再启用它们。`,
          `This connector has ${hidesEnabled} enabled instance(s); after the switch they disappear from every workspace's “Platform instances pending enable” and can no longer be enabled there. `,
        )
      : '';
  return `${hides}${connectorModeDescriptionBody(pendingMode, catalogOnly, t)}`;
}

/** `catalogOnly`: not one of the generic connectors, so its mode never reaches a workspace's own
 *  connections (R-40 reads only the connector named by the connection's kind). */
function connectorModeDescriptionBody(
  pendingMode: ConnectorModeWire | null,
  catalogOnly: boolean,
  t: Translate,
): string {
  if (pendingMode === 'disabled') {
    return catalogOnly
      ? t(
          '禁用只拦新的：目录里不再列出它，工作区不能再启用它的实例。已经启用它的工作区照常可以调用——要立即切断，勾选下面的「同时禁用全部 Operation」。',
          'Disabling only stops new use: the catalog stops listing it and workspaces can no longer enable its instances. Workspaces that already enabled it keep calling it — to cut them off now, tick "Also disable all operations" below.',
        )
      : t(
          '禁用只拦新的：目录里不再列出它，工作区不能再启用它的实例，也不能再自己连这一类系统。已经启用它的工作区照常可以调用——要立即切断，勾选下面的「同时禁用全部 Operation」。工作区此前自己连的同类系统不受接入包状态影响；要切断其中某一个，到「自己接入的门」里暂停它。',
          'Disabling only stops new use: the catalog stops listing it, and workspaces can no longer enable its instances or connect this kind of system themselves. Workspaces that already enabled it keep calling it — to cut them off now, tick "Also disable all operations" below. Systems of this kind a workspace already connected itself are not affected by the connector state; to cut one of them off, suspend it under "Self-connected gates".',
        );
  }
  if (pendingMode === 'platform_preset' && !catalogOnly) {
    return t(
      '切到平台预置后，工作区只能从目录启用它的实例，不能再自己连这一类系统；已经建立的连接不受影响。唯一的例外是试验工作区：平台管理员在那里仍可以自己连这一类系统，每次都单独记一条审计。改错了可以随时再切回来。',
      'As a platform preset, workspaces can only enable its instances from the catalog and can no longer connect this kind of system themselves; existing connections are unaffected. The one exception is a trial workspace: a platform administrator can still connect this kind of system there, and each time is audited on its own. Switch it back at any time if this was a mistake.',
    );
  }
  return t(
    '新模式对这个接入包往后的启用/展示生效，已经建立的连接不受影响；改错了可以随时再切回来。',
    "The new mode governs this connector's enable/visibility from here on; existing connections are unaffected. Switch it back at any time if this was a mistake.",
  );
}

/** The connector table's 来源 column: a packaged gate's, a generic kind, or one an administrator
 *  named for a system's gate-host instances (P1, `create_gate_instance`'s `connector`). Legacy 398:
 *  「打包的门」, the console's word for a packaged gate elsewhere — 「预置」 read as the 模式
 *  column's 「平台预置」 next to it, which means something else. */
function connectorOriginLabel(connector: ConnectorWire, t: Translate): string {
  if (connector.packaged) return t('打包的门', 'Packaged gate');
  if (isGenericConnector(connector.name)) return t('通用', 'Generic');
  return t('门宿主', 'Gate host');
}

function connectorColumns(
  onShowSelfConnections: (connector: string) => void,
  t: Translate,
): readonly DataTableColumn<ConnectorWire>[] {
  return [
    {
      id: 'name',
      header: t('名称', 'Name'),
      priority: 'primary',
      cell: (connector) => <span className="mono">{connector.name}</span>,
    },
    {
      id: 'kind',
      header: t('种类', 'Kind'),
      cell: (connector) => transportKindLabel(connector.kind, t),
    },
    {
      id: 'origin',
      header: t('来源', 'Origin'),
      cell: (connector) => connectorOriginLabel(connector, t),
    },
    {
      id: 'mode',
      header: t('模式', 'Mode'),
      cell: (connector) => (
        <StatusChip
          machine="connectorMode"
          status={connector.mode}
          size="s"
          testId={`connector-mode-${connector.name}`}
        />
      ),
    },
    {
      id: 'instances',
      header: t('实例', 'Instances'),
      cell: (connector) => <span className="tabular-nums">{connector.instanceCount}</span>,
    },
    {
      id: 'self',
      header: t('工作区自接', 'Self-connected'),
      cell: (connector) =>
        !isGenericConnector(connector.name) ? (
          // `create_connection` takes only the four generic kinds — no other connector has any.
          <span className="text-3">—</span>
        ) : connector.selfConnectionCount === 0 ? (
          <span className="tabular-nums">0</span>
        ) : (
          <Button
            variant="ghost"
            size="s"
            onClick={() => onShowSelfConnections(connector.name)}
            data-testid={`connector-self-connections-${connector.name}`}
          >
            {connector.suspendedSelfConnectionCount > 0
              ? t(
                  `${connector.selfConnectionCount} 个（${connector.suspendedSelfConnectionCount} 个已暂停）`,
                  `${connector.selfConnectionCount} (${connector.suspendedSelfConnectionCount} suspended)`,
                )
              : t(`${connector.selfConnectionCount} 个`, `${connector.selfConnectionCount}`)}
          </Button>
        ),
    },
    {
      id: 'operations',
      header: 'Operation',
      cell: (connector) => (
        <span className="tabular-nums">
          {connector.operationCount}
          {connector.disabledOperations.length > 0 ? (
            <span className="text-3">
              {t(
                ` · 停用 ${connector.disabledOperations.length}`,
                ` · ${connector.disabledOperations.length} off`,
              )}
            </span>
          ) : null}
        </span>
      ),
    },
  ];
}

/** One connector row's 「⋯」: what it lets agents call, and the two modes it is not in. Batch 10c:
 *  the mode was a native select in the row; a menu item says what it does. Either way the switch is
 *  asked about first, and 取消 has the focus: Enter held on the item would confirm it. */
function ConnectorActions({
  http,
  connector,
  enabledInstanceCount,
  onChanged,
  onOpen,
}: {
  readonly http: CapabilityCaller;
  readonly connector: ConnectorWire;
  /** Instances of this connector the platform has enabled (`list_gate_instances`). */
  readonly enabledInstanceCount: number;
  readonly onChanged: (connector: ConnectorWire) => void;
  readonly onOpen: () => void;
}) {
  const t = useT();
  const mode = useConnectorMode(http, connector, onChanged);
  const { instanceCount, operationCount } = connector;

  function modeItem(value: ConnectorModeWire): RowMenuItem {
    const refused = value === 'platform_preset' && !canBePlatformPreset(connector.name);
    return {
      id: value,
      label: t(
        `改为「${connectorModeLabel(value, t)}」`,
        `Switch to “${connectorModeLabel(value, t)}”`,
      ),
      danger: value === 'disabled',
      disabled: refused,
      note: refused
        ? t('平台没有这一类的门宿主', 'The platform has no gate host for this kind')
        : undefined,
      onSelect: () => mode.requestModeChange(value),
      testId: `connector-set-${value}`,
    };
  }

  return (
    <Confirm
      tier="medium"
      open={mode.modeConfirmOpen}
      onOpenChange={mode.onModeConfirmOpenChange}
      anchor={
        <RowMenu
          rowName={connector.name}
          items={[
            {
              id: 'operations',
              label: t('允许调用的操作', 'Operations agents may call'),
              onSelect: onOpen,
              testId: 'connector-open',
            },
            ...CONNECTOR_MODE_VALUES.filter((value) => value !== connector.mode).map(modeItem),
          ]}
          busy={mode.savingMode}
          testId={`connector-menu-${connector.name}`}
        />
      }
      title={`${t('切换模式为', 'Switch mode to')} ${connectorModeLabel(mode.pendingMode ?? connector.mode, t)}`}
      description={connectorModeDescription(
        mode.pendingMode,
        !isGenericConnector(connector.name),
        t,
        connector.mode === 'platform_preset' && mode.pendingMode !== 'platform_preset'
          ? enabledInstanceCount
          : 0,
      )}
      target={connector.name}
      impact={[
        t(`${instanceCount} 个门实例`, `${instanceCount} gate instance(s)`),
        t(`${operationCount} 个 Operation`, `${operationCount} operation(s)`),
      ]}
      confirmLabel={t('切换', 'Switch')}
      danger={mode.pendingMode === 'disabled'}
      focusCancel
      onConfirm={() => (mode.pendingMode ? mode.changeMode(mode.pendingMode) : undefined)}
      testId={`connector-mode-confirm-${connector.name}`}
    >
      {mode.disablingInUse ? (
        <label className="checkbox" data-testid={`connector-mode-deny-all-${connector.name}`}>
          <input
            type="checkbox"
            checked={mode.alsoDisableOperations}
            onChange={(event) => mode.setAlsoDisableOperations(event.target.checked)}
            disabled={mode.savingMode}
            data-testid={`connector-mode-deny-all-checkbox-${connector.name}`}
          />
          <span>
            {t(
              `同时禁用全部 ${operationCount} 个 Operation：已从目录启用它的工作区下一次调用即被拒绝，这才是真正的切断。以后新上报的 Operation 不在其中；可以在「允许调用的操作」里逐个恢复。`,
              `Also disable all ${operationCount} operation(s): workspaces that enabled it from the catalog are refused on their next call — this is the actual cut-off. Operations announced later are not included; re-allow them one by one under "Operations agents may call".`,
            )}
          </span>
        </label>
      ) : null}
    </Confirm>
  );
}

/** The per-Operation allow checklist for one connector — mounted only while its drawer is open
 *  (the `UserPicker` lazy-read shape), since `list_gate_instances{connector}` is otherwise a read
 *  no page needs until an administrator actually opens it.
 *
 *  Production incident 2026-09-26: checked now means "the agent may call it" (default all checked)
 *  — the old checklist rendered checked = disabled, which reads backwards next to every other
 *  checklist in this console and invites exactly the mistake that caused the incident. The wire
 *  payload is unchanged (`set_connector_mode`'s `disabledOperations` still names what is refused);
 *  only this component's own rendering inverts (`useConnectorDenyList`'s own doc comment has the
 *  full reasoning). Unchecking something a linked workspace could already call needs a confirm
 *  naming exactly what would newly stop working — re-checking something back on needs none. */
function ConnectorDenyList({
  http,
  connector,
  onChanged,
}: {
  readonly http: CapabilityCaller;
  readonly connector: ConnectorWire;
  readonly onChanged: (connector: ConnectorWire) => void;
}) {
  const t = useT();
  const denyList = useConnectorDenyList(http, connector, onChanged);
  const { instances } = denyList;
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLowerCase();
  const shown =
    needle === ''
      ? denyList.names
      : denyList.names.filter((name) => name.toLowerCase().includes(needle));
  const allowedCount = denyList.names.filter((name) => !denyList.disabled.includes(name)).length;

  // The list and 「保存」 are disabled while it saves, which drops the focus. Once it is over (the
  // confirm closed too), a failure goes back to 「保存」; saved, that stays disabled and the heading
  // takes it.
  const heading = useRef<HTMLElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const wasBusy = useRef(false);
  const busy = denyList.saving || denyList.confirmOpen;
  useEffect(() => {
    if (busy || !wasBusy.current) {
      wasBusy.current = busy;
      return;
    }
    wasBusy.current = false;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    (denyList.dirty ? saveButton : heading).current?.focus();
  }, [busy, denyList.dirty]);

  return (
    <div
      className="stack-s"
      data-testid={`connector-disabled-ops-${connector.name}`}
      // Closing the drawer now would drop them, and look like they had been saved.
      data-unsaved={denyList.dirty ? '' : undefined}
      style={{ padding: '8px 0' }}
    >
      <strong ref={heading} tabIndex={-1}>
        {t('允许调用的操作', 'Operations agents may call')}
      </strong>
      <Notice>
        {t(
          '取消勾选会在下一次调用即被拒绝，对每一个启用了这个接入包实例的工作区都生效；已经在运行的入口 agent 会被立即刷新，而不是等到它自己重新签发凭证。',
          'Unchecking takes effect on the very next call, in every workspace that enabled an instance of this connector — running entry agents are refreshed immediately rather than waiting for their own credentials to reissue.',
        )}
      </Notice>
      {instances.state.status === 'loading' ? (
        <SkeletonRows count={2} label="Loading instances" />
      ) : instances.state.status === 'error' ? (
        <ErrorBanner
          error={instances.state.error}
          title={t('无法读取实例', "Could not load this connector's instances")}
          onRetry={() => void instances.reload()}
        />
      ) : denyList.names.length === 0 ? (
        <p className="text-3">{t('还没有已知的 Operation', 'No known Operations yet')}</p>
      ) : (
        <>
          {/* field-inventory #10: a connector can announce dozens of Operations — find one by
           *  name, and allow / refuse everything the filter shows in one click. */}
          <div className="row-wrap">
            <Input
              aria-label={t('筛选操作', 'Filter operations')}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder={t('按名称筛选…', 'Filter by name…')}
              mono
              data-testid={`connector-ops-filter-${connector.name}`}
            />
            <Button
              variant="ghost"
              size="s"
              onClick={() => denyList.setAllowed(shown, true)}
              loading={denyList.saving}
              data-testid={`connector-ops-allow-all-${connector.name}`}
            >
              {needle === '' ? t('全部允许', 'Allow all') : t('允许筛出的', 'Allow shown')}
            </Button>
            <Button
              variant="ghost"
              size="s"
              onClick={() => denyList.setAllowed(shown, false)}
              loading={denyList.saving}
              data-testid={`connector-ops-deny-all-${connector.name}`}
            >
              {needle === '' ? t('全部停用', 'Disable all') : t('停用筛出的', 'Disable shown')}
            </Button>
            <span
              className="text-3 text-small"
              data-testid={`connector-ops-count-${connector.name}`}
            >
              {t(
                `允许 ${allowedCount} / ${denyList.names.length} 个`,
                `${allowedCount} of ${denyList.names.length} allowed`,
              )}
            </span>
          </div>
          {shown.length === 0 ? (
            <p className="text-3 text-small">
              {t('没有名称匹配的操作。', 'No operation name matches.')}
            </p>
          ) : (
            shown.map((name) => (
              <label className="checkbox" key={name}>
                <input
                  type="checkbox"
                  checked={!denyList.disabled.includes(name)}
                  onChange={() => denyList.toggle(name)}
                  disabled={denyList.saving}
                />
                <span className="mono">{name}</span>
              </label>
            ))
          )}
        </>
      )}
      <PlatformError error={denyList.error} title={t('无法保存', 'Could not save')} />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <Confirm
          tier="medium"
          open={denyList.confirmOpen}
          onOpenChange={denyList.onConfirmOpenChange}
          anchor={
            // ux-lint-allow-disabled: nothing changed yet — the list shows the saved entries.
            <Button
              ref={saveButton}
              variant="secondary"
              onClick={() => denyList.requestSave()}
              loading={denyList.saving}
              disabled={!denyList.dirty}
            >
              {t('保存', 'Save')}
            </Button>
          }
          title={t('停用这些操作？', 'Disable these operations?')}
          description={t(
            '取消勾选的操作会在下一次调用即被拒绝，对每一个启用了这个接入包实例的工作区都生效；已经在运行的入口 agent 会被刷新。',
            'Unchecked operations refuse the very next call, in every workspace that enabled an instance of this connector — running entry agents are refreshed.',
          )}
          impact={[
            t(
              `${denyList.newlyDisabled.length} 个操作：${denyList.newlyDisabled.join('、')}`,
              `${denyList.newlyDisabled.length} operation(s): ${denyList.newlyDisabled.join(', ')}`,
            ),
            t(
              `${denyList.enabledWorkspaceCount} 个已启用的工作区`,
              `${denyList.enabledWorkspaceCount} enabled workspace(s)`,
            ),
          ]}
          confirmLabel={t('停用', 'Disable')}
          danger
          onConfirm={() => denyList.confirmSave()}
          testId={`connector-deny-list-confirm-${connector.name}`}
        />
      </div>
    </div>
  );
}

// -------------------------------------------------------------------------------------------
// 门实例 Gate instances
// -------------------------------------------------------------------------------------------

function GateInstancesTab({
  http,
  selectedGateId,
  onSelectGate,
  onShowConnectors,
}: {
  readonly http: CapabilityCaller;
  readonly selectedGateId?: string;
  readonly onSelectGate?: (gateId: string | null) => void;
  /** Leaves the instance drawer for the 接入包 tab, where a connector's mode is switched. */
  readonly onShowConnectors: () => void;
}) {
  const t = useT();
  const panel = useGateInstancesPanel(http, selectedGateId, onSelectGate);
  const { instances, rows, open, setPanel } = panel;
  const connectors = useConnectorsByName(http);

  return (
    <div className="stack" data-testid="integrations-instances">
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {/* S8 W1-A11 (audit L2): secondary, not primary — the page header's "接入一个系统" is
         *  this view's one ink primary action, and both buttons are visible together whenever
         *  this tab is open. */}
        <Button
          variant="secondary"
          size="s"
          icon="plus"
          onClick={() => setPanel({ kind: 'create' })}
          data-testid="new-gate-instance"
        >
          {t('新建门宿主实例', 'Create gate-host instance')}
        </Button>
      </div>

      {instances.state.status === 'loading' ? (
        <SkeletonRows
          count={3}
          label={t('正在加载门实例…', 'Loading gate instances')}
          testId="gate-instances-loading"
        />
      ) : instances.state.status === 'error' ? (
        <ErrorBanner
          error={instances.state.error}
          title={t('无法加载门实例', 'Could not load gate instances')}
          onRetry={() => void instances.reload()}
          testId="gate-instances-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="connections"
          title={t('还没有门实例公布过自己', 'No gate instance has announced itself yet')}
          testId="gate-instances-empty"
        />
      ) : (
        <DataTable
          columns={gateInstanceColumns(connectors, t)}
          rowActions={(row) => (
            <Button
              variant="ghost"
              size="s"
              onClick={() => setPanel({ kind: 'gate', gateId: row.gateId })}
              data-testid={`gate-instance-open-${row.gateId}`}
            >
              {t('详情', 'Details')}
            </Button>
          )}
          onRowClick={(row) => setPanel({ kind: 'gate', gateId: row.gateId })}
          data={rows}
          getRowId={(row) => row.gateId}
          ariaLabel={t('门实例', 'Gate instances')}
          testId="gate-instances-table"
          rowTestId={(row) => `gate-instance-row-${row.gateId}`}
        />
      )}

      <Drawer
        open={panel.panel.kind === 'create'}
        onClose={() => setPanel({ kind: 'closed' })}
        title={t('新建门宿主实例', 'Create gate-host instance')}
        subtitle={t(
          'cli/ssh 由管理员部署；http/mcp 由门宿主接管并导入它的 Operation。',
          'administrator, http/mcp; the gate host takes it over and imports its Operations.',
        )}
        testId="create-gate-instance-drawer"
      >
        {panel.panel.kind === 'create' ? (
          <CreateGateInstanceForm
            http={http}
            initialPreset={panel.panel.preset}
            onCreated={panel.handleCreated}
            onCancel={() => setPanel({ kind: 'closed' })}
          />
        ) : null}
      </Drawer>

      <Drawer
        open={open !== undefined}
        onClose={() => setPanel({ kind: 'closed' })}
        title={open?.displayName ?? t('门实例', 'Gate instance')}
        subtitle={open ? <span className="mono">{open.gateId}</span> : undefined}
        testId="gate-instance-drawer"
      >
        {open ? (
          <GateInstanceDetailPanel
            key={open.gateId}
            http={http}
            instance={open}
            connector={connectors?.get(open.connector)}
            onShowConnectors={onShowConnectors}
            onChanged={panel.replace}
            onDeleted={panel.handleDeleted}
          />
        ) : null}
      </Drawer>
    </div>
  );
}

function gateInstanceColumns(
  connectors: ReadonlyMap<string, ConnectorWire> | null,
  t: Translate,
): readonly DataTableColumn<GateInstanceWire>[] {
  return [
    {
      id: 'name',
      header: t('名称', 'Name'),
      priority: 'primary',
      cell: (instance) => (
        <div className="whitespace-normal">
          <span className="row-wrap">
            <span>{instance.displayName}</span>
            {instance.hosted ? (
              <span className="tag" data-testid="gate-hosted-badge">
                {t('宿主', 'hosted')}
              </span>
            ) : null}
            {/* Its non-destructive, idempotent operations may run with no one approving them. */}
            {instance.trust === 'vetted' ? (
              <span className="tag" data-testid="gate-instance-vetted-badge">
                vetted
              </span>
            ) : null}
            {/* Legacy K (UX acceptance of #538): a held manifest is visible from the
             *  list, and says when calls are already refused because of it. */}
            {instance.pendingManifest ? (
              <span className="chip chip-s chip-warn" data-testid="gate-pending-manifest-badge">
                {instance.pendingManifest.refusedOperations.length > 0
                  ? t('新清单待采用 · 调用被拒', 'New manifest to adopt · calls refused')
                  : t('新清单待采用', 'New manifest to adopt')}
              </span>
            ) : null}
            {/* Legacy 223: adopted, but some workspaces still publish the old
             *  definitions — the gate refuses those calls until they align. */}
            {awaitingWorkspaceCount(instance) > 0 ? (
              <span className="chip chip-s chip-warn" data-testid="gate-awaiting-workspaces-badge">
                {awaitingWorkspacesBadge(awaitingWorkspaceCount(instance), t)}
              </span>
            ) : null}
            {/* Legacy 1153: no compose projects set yet — the gate refuses every
             *  change until an administrator sets them. */}
            {changesBlocked(instance) !== null ? (
              <span className="chip chip-s chip-warn" data-testid="gate-changes-blocked-badge">
                {changesBlockedBadge(instance, t)}
              </span>
            ) : null}
            {hiddenFromWorkspaces(instance, connectors) !== null ? (
              <span
                className="chip chip-s chip-warn"
                data-testid="gate-hidden-from-workspaces-badge"
              >
                {hiddenInstanceBadge(instance, t)}
              </span>
            ) : null}
          </span>
          <div className="mono text-3 text-small font-normal">{instance.gateId}</div>
        </div>
      ),
    },
    {
      id: 'connector',
      header: t('接入包', 'Connector'),
      cell: (instance) => (
        <>
          <span className="mono">{instance.connector}</span>
          <span className="text-3">
            {' · '}
            <span>{transportKindLabel(instance.transportKind, t)}</span>
          </span>
        </>
      ),
    },
    {
      id: 'status',
      header: t('状态', 'Status'),
      cell: (instance) => (
        <StatusChip
          machine="gateInstance"
          status={deriveGateInstanceStatus(instance)}
          size="s"
          testId="gate-instance-status"
        />
      ),
    },
    {
      id: 'health',
      header: t('健康', 'Health'),
      cell: (instance) => (
        <StatusChip
          machine="gateHealth"
          status={instance.health}
          size="s"
          testId="gate-instance-health"
        />
      ),
    },
    {
      id: 'seen',
      header: t('最近心跳', 'Last seen'),
      cell: (instance) =>
        instance.lastSeenAt === null ? (
          t('从未', 'Never')
        ) : (
          <time title={formatDateTime(instance.lastSeenAt)}>
            {formatRelative(instance.lastSeenAt, t)}
          </time>
        ),
    },
    {
      id: 'operations',
      header: 'Operation',
      cell: (instance) => <span className="tabular-nums">{instance.operationCount}</span>,
    },
    {
      id: 'workspaces',
      header: t('启用的工作区', 'Workspaces'),
      cell: (instance) => <span className="tabular-nums">{instance.enabledWorkspaceCount}</span>,
    },
  ];
}

const ALL_INSTANCES: Readonly<Record<string, unknown>> = {};

// -------------------------------------------------------------------------------------------
// 自己接入的门 Self-connected gates (P0b, STATUS leftover 118 remainder ①)
// -------------------------------------------------------------------------------------------

const ALL_SELF_CONNECTIONS: Readonly<Record<string, unknown>> = {};

/** Every gate a workspace connected itself (`create_connection` in 系统与授权), and the platform's
 *  cut-off for one of them: 暂停 refuses every Operation of it from the next call until 恢复. The
 *  connector's mode only gates new connections and its deny list only reaches gates enabled from
 *  the catalog, so before this an administrator had no way to stop one that was already running.
 *  The connector filter is chosen, never typed: its options are the connectors in the list.
 *  Legacy 701: the moves to a new address waiting for approval sit above it
 *  (`integrations/GateAddressChanges`); legacy 717: the ones that ended, collapsed, below it
 *  (`integrations/GateAddressChangeHistory`). */
function SelfConnectionsTab({
  http,
  connector,
  onConnectorChange,
  onShowInstance,
}: {
  readonly http: CapabilityCaller;
  readonly connector: string | null;
  readonly onConnectorChange: (connector: string | null) => void;
  /** Opens a platform gate instance's drawer (a self connection at that instance's address). */
  readonly onShowInstance: (gateId: string) => void;
}) {
  const t = useT();
  const connections = useCapabilityList<SelfConnectionWire>(
    http,
    'list_self_connections',
    ALL_SELF_CONNECTIONS,
  );
  const all = connections.state.status === 'ready' ? connections.state.data.items : [];
  const connectorOptions = [
    ...new Set([...all.map((row) => row.connector), ...(connector ? [connector] : [])]),
  ].sort();
  const rows = connector === null ? all : all.filter((row) => row.connector === connector);
  // Legacy 717: proposals approved or rejected above, so an opened history reads again.
  const [decided, setDecided] = useState(0);

  function replace(updated: SelfConnectionWire): void {
    connections.mutate((data) => ({
      ...data,
      items: data.items.map((row) =>
        row.workspaceId === updated.workspaceId && row.gatekeeperId === updated.gatekeeperId
          ? updated
          : row,
      ),
    }));
  }

  return (
    <div className="stack" data-testid="integrations-self-connections">
      {/* UX acceptance of #620 (P2-2): what a suspension does and does not cover is said here,
          once, so the 暂停 confirm keeps to what happens next and still fits its popover. */}
      <LearnMore
        lead={t(
          '要切断某一个正在用的门，在这里暂停它：它的全部 Operation 从下一次调用起被拒绝。',
          'To cut off a gate in use, suspend it here: every Operation of it is refused from the next call.',
        )}
      >
        <p>
          {t(
            '这些是工作区在「系统与授权」里自己接入的门。接入包的模式只管新的接入；暂停管正在用的：智能体的调用、成员的读取和已排队的执行都一样被拒绝；连接、Operation 和历史都保留，恢复后照常可用。',
            'These are the gates workspaces connected themselves in Systems & access. A connector’s mode only governs new connections; a suspension governs one in use: agent calls, members’ reads and queued executions are refused alike, while the connection, its Operations and their history stay, and resuming it brings them back.',
          )}
        </p>
        <p>
          {t(
            '暂停只管这一条连接：暂停期间工作区不能自己解除、删除它或重新接入同一地址，但换个主机名或 IP 接入算新连接；要让工作区不能再自己接入这类门，在「接入包」里改它的模式。目标与门地址这里只显示协议、主机和端口，路径和参数只有工作区自己看得到。',
            'A suspension covers this one connection: while it lasts the workspace cannot lift it, delete it or connect the same address again, but the gate under another host name or IP is a new connection; to stop workspaces connecting this kind of gate themselves, change its mode under Connectors. Targets and gate addresses show their scheme, host and port only; the path and parameters are visible to the workspace alone.',
          )}
        </p>
      </LearnMore>
      <GateAddressChanges
        http={http}
        onApplied={() => void connections.reload()}
        onDecided={() => setDecided((n) => n + 1)}
      />
      <FilterBar onReset={connector !== null ? () => onConnectorChange(null) : undefined}>
        <FilterSelect
          label={t('接入包', 'Connector')}
          value={connector ?? ''}
          onChange={(value) => onConnectorChange(value || null)}
          data-testid="self-connections-connector-filter"
        >
          <option value="">{t('全部', 'All')}</option>
          {connectorOptions.map((name) => (
            <option key={name} value={name}>
              {transportKindLabel(name, t)}
            </option>
          ))}
        </FilterSelect>
        <Button
          variant="ghost"
          icon="refresh"
          onClick={() => void connections.reload()}
          loading={connections.state.status === 'ready' && connections.state.refreshing}
        >
          {t('刷新', 'Refresh')}
        </Button>
      </FilterBar>

      {connections.state.status === 'loading' ? (
        <SkeletonRows
          count={2}
          label={t('正在加载工作区自己接入的门…', 'Loading self-connected gates')}
          testId="self-connections-loading"
        />
      ) : connections.state.status === 'error' ? (
        <ErrorBanner
          error={connections.state.error}
          title={t('无法加载工作区自己接入的门', 'Could not load the self-connected gates')}
          onRetry={() => void connections.reload()}
          testId="self-connections-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="link"
          title={
            connector === null
              ? t('还没有工作区自己接入的门', 'No self-connected gates yet')
              : t(
                  `没有经「${transportKindLabel(connector, t)}」自己接入的门`,
                  `No gates self-connected through “${transportKindLabel(connector, t)}”`,
                )
          }
          body={t(
            '工作区所有者在「系统与授权」里用通用接入包（HTTP、MCP、命令行、SSH）接入自己的门后，会出现在这里。',
            'A gate shows up here once a workspace owner connects it in Systems & access through a generic connector (HTTP, MCP, CLI, SSH).',
          )}
          testId="self-connections-empty"
        />
      ) : (
        // UX acceptance of #620 (P2-1): at ≤ 768px each row is one card — the system and its
        // 暂停 / 恢复 in its header, workspace, kind, connection and status under it — instead of a
        // six-column table whose status and action sat off-screen to the right.
        <DataTable
          columns={selfConnectionColumns(onShowInstance, t)}
          rowActions={(connection) => (
            <SelfConnectionAction http={http} connection={connection} onChanged={replace} />
          )}
          data={rows}
          getRowId={(row) => `${row.workspaceId}:${row.gatekeeperId}`}
          ariaLabel={t('工作区自己接入的门', 'Self-connected gates')}
          testId="self-connections-table"
          rowTestId={(row) => `self-connection-row-${row.gatekeeperId}`}
        />
      )}
      <GateAddressChangeHistory http={http} revision={decided} />
    </div>
  );
}

/** The 自己接入的门 table's columns (`kit/data-table`): the system is the card title and the
 *  row's action, 暂停 / 恢复, is at its top right (`SelfConnectionAction`); workspace, kind, connection and status become label /
 *  value pairs at ≤ 768px. Cells that can run long wrap instead of being cut (`whitespace-normal` —
 *  a card's title and values are single-line by default). */
function selfConnectionColumns(
  onShowInstance: (gateId: string) => void,
  t: Translate,
): readonly DataTableColumn<SelfConnectionWire>[] {
  return [
    {
      id: 'workspace',
      header: t('工作区', 'Workspace'),
      cell: (connection) => connection.workspaceName,
    },
    {
      id: 'system',
      header: t('系统', 'System'),
      priority: 'primary',
      cell: (connection) => (
        <div className="whitespace-normal">
          <div>{addressText(connection.target, t)}</div>
          <div className="mono text-3 text-small font-normal">
            {addressText(connection.endpoint, t)}
          </div>
          {connection.catalogGateId !== null ? (
            <p
              className="text-3 text-small font-normal"
              style={{ margin: 0 }}
              data-testid={`self-connection-catalog-${connection.gatekeeperId}`}
            >
              {t(
                `地址与平台门实例「${connection.catalogGateId}」相同（在这项检查出现之前接入的）：调用会用平台给这个实例的凭证。工作区从目录启用该实例后，它会改由实例接入；不该这样用时，暂停它。`,
                `Same address as platform gate instance “${connection.catalogGateId}” (connected before that check existed): calls to it use the credential the platform holds for that instance. Once the workspace enables that instance from the catalog it comes from the instance instead; if it should not be used this way, suspend it.`,
              )}{' '}
              <Button
                variant="ghost"
                size="s"
                onClick={() => onShowInstance(connection.catalogGateId ?? '')}
                data-testid={`self-connection-show-instance-${connection.gatekeeperId}`}
              >
                {t('查看实例', 'View instance')}
              </Button>
            </p>
          ) : null}
        </div>
      ),
    },
    {
      id: 'kind',
      header: t('种类', 'Kind'),
      cell: (connection) => transportKindLabel(connection.connector, t),
    },
    {
      id: 'connected',
      header: t('接入', 'Connected'),
      cell: (connection) => (
        <div className="whitespace-normal">
          <div>
            {connection.connectedByName ?? (
              <span className="text-3">
                {t('升级前接入，未记录接入人', 'Before this list; not recorded')}
              </span>
            )}
          </div>
          <time className="text-3 text-small" title={formatDateTime(connection.connectedAt)}>
            {formatRelative(connection.connectedAt, t)}
          </time>
        </div>
      ),
    },
    {
      id: 'status',
      header: t('状态', 'Status'),
      cell: (connection) => (
        <div className="whitespace-normal">
          <StatusChip machine="selfConnection" status={deriveSelfConnectionStatus(connection)} />
          {connection.suspendedAt !== null ? (
            <div
              className="text-3 text-small"
              data-testid={`self-connection-suspension-${connection.gatekeeperId}`}
            >
              <div>
                {connection.suspendedByLogin ?? t('平台管理员', 'A platform administrator')}
                {' · '}
                <time title={formatDateTime(connection.suspendedAt)}>
                  {formatRelative(connection.suspendedAt, t)}
                </time>
              </div>
              {connection.suspensionReason !== null ? (
                <div style={{ overflowWrap: 'anywhere' }}>
                  {t('原因：', 'Reason: ')}
                  {connection.suspensionReason}
                </div>
              ) : null}
              <RedactedNote
                value={connection.suspensionReason}
                testId={`self-connection-suspension-redacted-${connection.gatekeeperId}`}
              />
            </div>
          ) : null}
        </div>
      ),
    },
  ];
}

/** One row's 暂停 / 恢复 and its confirm — a component, not a cell function, because it owns the
 *  row's confirm state (`useSelfConnectionSuspension`). */
function SelfConnectionAction({
  http,
  connection,
  onChanged,
}: {
  readonly http: CapabilityCaller;
  readonly connection: SelfConnectionWire;
  readonly onChanged: (updated: SelfConnectionWire) => void;
}) {
  const t = useT();
  const suspension = useSelfConnectionSuspension(http, connection, onChanged);
  const suspended = connection.suspendedAt !== null;
  const rowId = connection.gatekeeperId;
  const reasonId = `self-connection-reason-${rowId}`;
  // Legacy 412: an old address the kernel masked whole reads as hidden, not as `[redacted]`.
  const targetText = addressText(connection.target, t);

  return (
    <Confirm
      tier="medium"
      open={suspension.confirmOpen}
      onOpenChange={suspension.onConfirmOpenChange}
      anchor={
        <Button
          variant={suspended ? 'secondary' : 'danger'}
          size="s"
          onClick={() => suspension.onConfirmOpenChange(true)}
          data-testid={`self-connection-${suspended ? 'resume' : 'suspend'}-${rowId}`}
        >
          {suspended ? t('恢复', 'Resume') : t('暂停', 'Suspend')}
        </Button>
      }
      title={
        suspended
          ? t(`恢复「${targetText}」`, `Resume “${targetText}”`)
          : t(`暂停「${targetText}」`, `Suspend “${targetText}”`)
      }
      // UX acceptance of #620 (P2-2): only what happens next — what a suspension covers is in the
      // tab's own introduction, so the confirm button stays in view at 1440×900.
      description={
        suspended
          ? t(
              '它已发布的 Operation 从下一次调用起恢复可调用，这个工作区的入口智能体凭证会重新签发。',
              'Its published Operations run again from the next call, and this workspace’s entry-agent Handles are re-issued.',
            )
          : t(
              '从下一次调用起，这个门的全部 Operation 都被拒绝，这个工作区的入口智能体凭证会重新签发。连接、它的 Operation 和历史都保留，随时可以恢复。',
              'From the next call on, every Operation of this gate is refused, and this workspace’s entry-agent Handles are re-issued. The connection, its Operations and their history stay; you can resume it at any time.',
            )
      }
      target={`${connection.workspaceName} · ${targetText}`}
      impact={[addressText(connection.endpoint, t)]}
      confirmLabel={suspended ? t('恢复', 'Resume') : t('暂停', 'Suspend')}
      danger={!suspended}
      onConfirm={suspension.apply}
      testId={`self-connection-confirm-${rowId}`}
    >
      {suspended ? null : (
        <Field
          id={reasonId}
          label={t('原因（可选）', 'Reason (optional)')}
          // Legacy 674: the workspace's owner reads it too, in 系统与授权.
          hint={t(
            '记在这次暂停上，这个列表、平台审计和这个工作区的「系统与授权」里都能看到。',
            'Kept with this suspension; shown in this list, in the platform audit and to this workspace under Systems & access.',
          )}
        >
          <Input
            id={reasonId}
            value={suspension.reason}
            maxLength={SUSPENSION_REASON_MAX}
            onChange={(event) => suspension.setReason(event.target.value)}
            aria-describedby={describedBy(reasonId, true, false)}
            data-testid={`self-connection-reason-input-${rowId}`}
          />
        </Field>
      )}
    </Confirm>
  );
}

// -------------------------------------------------------------------------------------------
// 外部运行时 External runtimes
// -------------------------------------------------------------------------------------------

function ExternalRuntimesTab({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const runtimes = useCapabilityList<ExternalRuntimeWire>(http, 'list_external_runtimes', {});
  const rows = runtimes.state.status === 'ready' ? runtimes.state.data.items : [];
  const shortIds = useMemo(() => distinctShortIds(rows), [rows]);
  const root = useRef<HTMLDivElement>(null);
  const focusAfterRender = useFocusAfterRender();

  function removeRow(sessionId: string): void {
    // The row goes, and its 「吊销」 with it: focus lands on the tab this list belongs to.
    focusAfterRender(() =>
      root.current
        ?.closest('.page')
        ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'),
    );
    runtimes.mutate((data) => ({
      ...data,
      items: data.items.filter((row) => row.sessionId !== sessionId),
    }));
  }

  return (
    <div className="stack" data-testid="integrations-runtimes" ref={root}>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <Button
          variant="ghost"
          size="s"
          icon="refresh"
          onClick={() => void runtimes.reload()}
          loading={runtimes.state.status === 'ready' && runtimes.state.refreshing}
        >
          {t('刷新', 'Refresh')}
        </Button>
      </div>

      {runtimes.state.status === 'loading' ? (
        <SkeletonRows
          count={2}
          label={t('正在加载外部运行时…', 'Loading external runtimes')}
          testId="external-runtimes-loading"
        />
      ) : runtimes.state.status === 'error' ? (
        <ErrorBanner
          error={runtimes.state.error}
          title={t('无法加载外部运行时', 'Could not load external runtimes')}
          onRetry={() => void runtimes.reload()}
          testId="external-runtimes-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="link"
          title={t('还没有外部运行时', 'No external runtimes yet')}
          body={t(
            'Claude Code、通过 /mcp 连接的本机 pi，或一个 collector 在签发 Handle 并建立会话后会出现在这里。',
            'Claude Code, a local pi connected over /mcp, or a collector shows up here once it holds an issued Handle and has an open session.',
          )}
          testId="external-runtimes-empty"
        />
      ) : (
        <DataTable
          columns={externalRuntimeColumns(shortIds, t)}
          rowActions={(row) => (
            <RevokeRuntime
              http={http}
              runtime={row}
              shortId={shortIds.get(row.sessionId) ?? row.sessionShortId}
              onRevoked={() => removeRow(row.sessionId)}
            />
          )}
          data={rows}
          getRowId={(row) => row.sessionId}
          ariaLabel={t('外部运行时', 'External runtimes')}
          testId="external-runtimes-table"
          rowTestId={(row) => `external-runtime-row-${row.sessionId}`}
        />
      )}
    </div>
  );
}

/** The words 「会话凭证」 uses for this kind; a kind this console doesn't know shows as sent. */
function externalRuntimeKindText(kind: string, t: Translate): string {
  const known = SessionKindSchema.safeParse(kind);
  return known.success ? sessionKindLabel(known.data, t) : kind;
}

function externalRuntimeColumns(
  /** How each row names its session — longer than 8 digits when another row shares those. */
  shortIds: ReadonlyMap<string, string>,
  t: Translate,
): readonly DataTableColumn<ExternalRuntimeWire>[] {
  return [
    {
      id: 'workspace',
      header: t('工作区', 'Workspace'),
      priority: 'primary',
      cell: (runtime) => runtime.workspaceName,
    },
    {
      id: 'member',
      header: t('所属成员', 'Member'),
      cell: (runtime) =>
        principalShownName(runtime.displayName, t) ?? (
          <span className="mono text-3">{runtime.principalId}</span>
        ),
    },
    {
      id: 'session',
      header: t('会话', 'Session'),
      cell: (runtime) => (
        // Legacy 904: the short id and note `list_handles` shows, so two sessions of one kind
        // and member can be told apart before one is revoked.
        <div className="whitespace-normal">
          <div data-testid={`external-runtime-kind-${runtime.sessionId}`}>
            {externalRuntimeKindText(runtime.sessionKind, t)}
          </div>
          <div
            className="whitespace-nowrap text-3 text-small"
            data-testid={`external-runtime-short-${runtime.sessionId}`}
          >
            {t('会话 ', 'Session ')}
            {/* Derived from the session id, so it differs run to run (masked in screenshots). */}
            <span className="mono" data-volatile="">
              {shortIds.get(runtime.sessionId) ?? runtime.sessionShortId}
            </span>
          </div>
          {runtime.sessionNote !== null ? (
            <div
              className="text-2 text-small"
              data-testid={`external-runtime-note-${runtime.sessionId}`}
            >
              {t('备注：', 'Note: ')}
              {runtime.sessionNote}
            </div>
          ) : null}
        </div>
      ),
    },
    {
      id: 'created',
      header: t('创建时间', 'Created'),
      cell: (runtime) => (
        <time title={formatDateTime(runtime.createdAt)}>
          {formatRelative(runtime.createdAt, t)}
        </time>
      ),
    },
    {
      id: 'expires',
      header: t('过期', 'Expires'),
      cell: (runtime) =>
        runtime.expiresAt === null ? (
          '—'
        ) : (
          <time title={formatDateTime(runtime.expiresAt)}>
            {formatRelative(runtime.expiresAt, t)}
          </time>
        ),
    },
  ];
}

/** What revoking does, and what is left to do. A client's or a service's credential is issued by
 *  hand. A `web` session here is a service account's (`list_external_runtimes` lists no person's
 *  sign-in), opened by its API key, which revoking leaves alone. Any other kind has nothing to
 *  promise. */
function revokeRuntimeEffect(kind: string, t: Translate): string {
  if (kind === 'web') {
    return t(
      '只结束这一个会话。它是用 API key 打开的，key 还能用，下一次请求会再开一个会话。要停掉它，请工作区所有者在「成员」里轮换它的 API key，或者停用这个服务账号。',
      'This ends this one session only. An API key opened it, and the key still works: its next request opens another session. To stop it, ask a workspace owner to rotate its API key or disable the service account under Members.',
    );
  }
  if (kind === 'mcp_session' || kind === 'service') {
    return t(
      '它的会话凭证从下一次调用起被拒绝，不能恢复；还要用，就重新签发一份。',
      'Its session credential is refused from the next call and cannot be restored; issue a new one to use it again.',
    );
  }
  return t(
    '它的会话凭证从下一次调用起被拒绝，不能恢复。',
    'Its session credential is refused from the next call and cannot be restored.',
  );
}

function RevokeRuntime({
  http,
  runtime,
  shortId,
  onRevoked,
}: {
  readonly http: CapabilityCaller;
  readonly runtime: ExternalRuntimeWire;
  readonly shortId: string;
  readonly onRevoked: () => void;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);

  const revoke = useRevokeRuntime(http, runtime, onRevoked);

  return (
    <Confirm
      tier="medium"
      open={confirming}
      onOpenChange={setConfirming}
      anchor={
        <Button
          variant="danger"
          size="s"
          onClick={() => setConfirming(true)}
          data-testid={`external-runtime-revoke-${runtime.sessionId}`}
        >
          {t('吊销', 'Revoke')}
        </Button>
      }
      title={t('吊销这个外部运行时', 'Revoke this external runtime')}
      description={revokeRuntimeEffect(runtime.sessionKind, t)}
      target={[
        runtime.workspaceName,
        principalShownName(runtime.displayName, t) ?? runtime.principalId,
        `${externalRuntimeKindText(runtime.sessionKind, t)} ${shortId}`,
      ].join(' · ')}
      confirmLabel={t('吊销', 'Revoke')}
      danger
      onConfirm={revoke}
      testId={`external-runtime-revoke-confirm-${runtime.sessionId}`}
    />
  );
}
