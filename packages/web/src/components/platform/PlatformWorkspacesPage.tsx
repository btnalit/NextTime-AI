import type {
  PlatformWorkspaceWire,
  PurgeWorkspaceResultWire,
  WorkspacePurposeWire,
  WorkspaceStatusWire,
} from '@nexttime/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { invalidateCapability, useCapabilityList } from '../../hooks/useCapability.js';
import { byData, useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import type { WireMembership } from '../../lib/auth-api.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { ModelRow } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import {
  WORKSPACE_PURGE_RETENTION_DAYS,
  isResidueWorkspace,
  purgeRetention,
  readResiduePreset,
} from '../../lib/platform-workspaces.js';
import { hrefs, navigate, readCreateWorkspacePreset } from '../../lib/router.js';
import { sameNameIds, withSameNameId } from '../../lib/same-name.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { FilterBar, FilterCheckbox, FilterSelect } from '../kit/filter-bar.js';
import { FirstOfMany } from '../kit/first-of-many.js';
import { PageHeader } from '../kit/page-header.js';
import { RowMenu, type RowMenuItem } from '../kit/row-menu.js';
import { SameNameId } from '../kit/same-name-id.js';
import { Button } from '../ui/Button.js';
import { Drawer } from '../ui/Drawer.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { StatusChip } from '../ui/StatusChip.js';
import { useToast } from '../ui/Toast.js';
import { CreateWorkspaceForm } from './CreateWorkspaceForm.js';
import { PurgeWorkspaceDrawer } from './PurgeWorkspaceDrawer.js';
import {
  WorkspaceDetailPanel,
  WorkspaceLifecycle,
  WorkspaceStatusChip,
} from './WorkspaceDetailPanel.js';

export interface PlatformWorkspacesPageProps {
  readonly http: CapabilityCaller;
  /** The signed-in administrator's own workspace memberships — the only workspaces whose own
   *  (`scope:'workspace'`) configuration pages they can actually open. */
  readonly memberships: readonly WireMembership[];
  /** Switch the session to `workspaceId` and land on its 成员 page. */
  readonly onOpenWorkspaceConfig: (workspaceId: string) => void;
  /** The signed-in administrator's user id — the new-workspace form's default owner. */
  readonly currentUserId?: string;
  /** R-64: owners were delegated or a workspace created — either may have added the signed-in
   *  administrator to a workspace, and `memberships` is otherwise a login-time snapshot, so the
   *  session re-reads `/api/auth/me` (the "打开工作区配置" entry and the switcher follow at once). */
  readonly onMembershipsChanged?: () => void;
  /** The location hash at mount (defaults to `window.location.hash`) — the overview banner's
   *  `?residue=1` preselects the residue view (`lib/platform-workspaces.ts`). */
  readonly initialHash?: string;
}

/**
 * Exactly one panel is open at a time. `workspace` / `purge` carry only the row's **id** — the
 * `PlatformWorkspaceWire` is re-derived from the live list on every render, so every mutation that
 * answers with a fresh row is reflected in the open drawer without a second copy going stale
 * behind it (the shape `PlatformUsersPage` established). `purge` is its own panel kind rather
 * than a state inside the detail panel: `PurgeWorkspaceDrawer` (and the `ConfirmTier` inside it)
 * is a `Drawer`, and two open drawers would fight over one focus trap.
 */
type Panel =
  | { readonly kind: 'closed' }
  | { readonly kind: 'create' }
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'purge'; readonly workspaceId: string };

type StatusFilter = 'all' | WorkspaceStatusWire;
type PurposeFilter = 'all' | WorkspacePurposeWire;

interface Filters {
  readonly status: StatusFilter;
  readonly purpose: PurposeFilter;
  /** `list_workspaces{includeExpired}`: `false` drops expired ephemeral workspaces. */
  readonly includeExpired: boolean;
  /** Client-side: only rows `isResidueWorkspace` — disabled ∪ expired ephemeral, the exact
   *  complement of the default view. Reads everything (`{}`) and filters here, since the kernel's
   *  filters cannot express the union. */
  readonly residueOnly: boolean;
}

/** S6-A A1 (§5.2 "列表默认过滤"): hide `disabled` and expired `ephemeral` workspaces. */
const DEFAULT_FILTERS: Filters = {
  status: 'active',
  purpose: 'all',
  includeExpired: false,
  residueOnly: false,
};

/** The overview banner's preset: everything, narrowed client-side to residue. */
const RESIDUE_FILTERS: Filters = {
  status: 'all',
  purpose: 'all',
  includeExpired: true,
  residueOnly: true,
};

function sameFilters(a: Filters, b: Filters): boolean {
  return (
    a.status === b.status &&
    a.purpose === b.purpose &&
    a.includeExpired === b.includeExpired &&
    a.residueOnly === b.residueOnly
  );
}

/** The `list_workspaces` params for a filter state — the default view is exactly
 *  `{status:'active', includeExpired:false}` (the registry's own description of it). */
function listParams(filters: Filters): Readonly<Record<string, unknown>> {
  if (filters.residueOnly) return {};
  const params: Record<string, unknown> = {};
  if (filters.status !== 'all') params.status = filters.status;
  if (filters.purpose !== 'all') params.purpose = filters.purpose;
  if (!filters.includeExpired) params.includeExpired = false;
  return params;
}

/**
 * components/platform/PlatformWorkspacesPage: 工作区 Workspaces (`/platform/workspaces`,
 * docs/platform-admin-design.md §2 "工作区配置归管理面", §5 "工作区配置" row) — the platform's list
 * of workspaces and everything P-A2 added to it: `list_workspaces`, `create_workspace`,
 * `update_workspace`, `set_workspace_status`, `set_allowed_models`, plus owner delegation through
 * `add_membership` / `set_membership_role`. Reachable only for `platformRole === 'admin'` (gated in
 * `App.tsx`'s `Routed`); every capability here is `scope: 'platform'` and ignores the workspace
 * header, so a platform-only session (an admin with zero memberships) configures workspaces it has
 * no data access to — which is the point of the design's "管理权与数据权是两层".
 *
 * S6-A A1 (docs/console-completion-plan.md §5.2, §5.9 "页面对照原型 — 工作区"): the list defaults
 * to `{status:'active', includeExpired:false}` — acceptance residue (disabled, expired ephemeral)
 * is hidden until the status / purpose / include-expired controls or the overview banner's
 * `?residue=1` preset ask for it; `purpose`, expiry and disabled-at are columns; and a `purgeable`
 * row (never the platform default) carries the 清除 Purge entry that opens
 * `PurgeWorkspaceDrawer` (preview → irreversible confirm → `purge_workspace{confirm:true}`).
 *
 * `list_platform_models` is the llm-proxy catalog as the platform plane reads it: an administrator
 * configuring a workspace they are not a member of cannot use the workspace-scoped `list_models`.
 * The per-workspace configuration pages themselves (成员, 访问, 能力目录 …) are unchanged
 * `scope:'workspace'` pages — reaching them still means *being* in the workspace, so the drawer
 * offers the switch only when the administrator is already a member (P-A2 deliberately does not
 * implement acting in a workspace without a membership).
 */
export function PlatformWorkspacesPage({
  http,
  memberships,
  onOpenWorkspaceConfig,
  onMembershipsChanged,
  initialHash,
  currentUserId,
}: PlatformWorkspacesPageProps) {
  const t = useT();
  const toast = useToast();
  // S11 AA4c-3: `?create=admin_trial` (the 管理员智能体 page's 新建试验工作区) opens 新建工作区 on
  // 试验 — at mount, or on a `hashchange` while the page is already open.
  const [createPurpose, setCreatePurpose] = useState<'standard' | 'admin_trial'>(
    () => readCreateWorkspacePreset(initialHash ?? window.location.hash) ?? 'standard',
  );
  const [panel, setPanel] = useState<Panel>(() =>
    readCreateWorkspacePreset(initialHash ?? window.location.hash) !== null
      ? { kind: 'create' }
      : { kind: 'closed' },
  );
  const [filters, setFilters] = useState<Filters>(() =>
    readResiduePreset(initialHash ?? window.location.hash) ? RESIDUE_FILTERS : DEFAULT_FILTERS,
  );

  // The banner link can also land while this page is already mounted (same route kind — no
  // remount), so the preset is applied on `hashchange` too; the plain route never resets it.
  useEffect(() => {
    // UX P3-6 on #943: `?create=` is dropped once read (as `useGateInstancesPanel` drops its
    // preset), so closing 新建工作区 and reloading does not open it again.
    function dropCreatePreset(): void {
      const hash = window.location.hash;
      if (readCreateWorkspacePreset(hash) !== null) {
        window.history.replaceState(null, '', withoutQueryParam(hash, 'create'));
      }
    }
    function onHashChange(): void {
      if (readResiduePreset(window.location.hash)) setFilters(RESIDUE_FILTERS);
      const purpose = readCreateWorkspacePreset(window.location.hash);
      if (purpose !== null) {
        setCreatePurpose(purpose);
        setPanel({ kind: 'create' });
        dropCreatePreset();
      }
    }
    dropCreatePreset();
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const page = useRef<HTMLDivElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const params = useMemo(() => listParams(filters), [filters]);
  const workspaces = useCapabilityList<PlatformWorkspaceWire>(http, 'list_workspaces', params);
  const models = useCapabilityList<ModelRow>(http, 'list_platform_models');

  const loaded = workspaces.state.status === 'ready' ? workspaces.state.data.items : [];
  const rows = useMemo(
    () => (filters.residueOnly ? loaded.filter((row) => isResidueWorkspace(row)) : loaded),
    [loaded, filters.residueOnly],
  );
  const same = useMemo(
    () =>
      sameNameIds(
        loaded,
        (row) => row.id,
        (row) => row.name,
      ),
    [loaded],
  );
  const catalog = models.state.status === 'ready' ? models.state.data.items : [];

  const openWorkspace =
    panel.kind === 'workspace' || panel.kind === 'purge'
      ? loaded.find((row) => row.id === panel.workspaceId)
      : undefined;
  const memberOf = new Set(memberships.map((membership) => membership.workspaceId));

  /** In place, never a `reload()`: under the default filter a row just disabled would vanish on
   *  the re-read, taking the open drawer (and its 启用 Enable button) with it. It stays until the
   *  next read, showing its new status and retention clock. */
  function replaceWorkspace(updated: PlatformWorkspaceWire): void {
    workspaces.mutate((data) => ({
      ...data,
      items: data.items.map((row) => (row.id === updated.id ? updated : row)),
    }));
  }

  /** The new row is written into the loaded page before the re-read so the drawer this opens has
   *  a subject for the whole round trip (`reload()` keeps the cached page on screen).
   *
   *  S11 AA4e (journey ⑨, UX P2-1 on #945): a trial workspace created from the 管理员智能体 page's
   *  新建试验工作区 (`?create=admin_trial` — the only way `createPurpose` is 试验) goes back there, on
   *  its own card, where its targets are chosen and its chat opened; its status is read again so
   *  the card is there. Kept on 试验 by the reader; a workspace they switched to 标准 stays here. */
  function handleCreated(created: PlatformWorkspaceWire): void {
    // S11 AA4e (#501 P3 on #947): only back to 管理员智能体 when the reader is an owner of what
    // was made — the page lists the reader's own memberships, and the first owner can be someone
    // else; a trial workspace made for another person opens here like any other.
    if (
      createPurpose === 'admin_trial' &&
      created.purpose === 'admin_trial' &&
      isOwner(created, currentUserId)
    ) {
      invalidateCapability(http, 'get_admin_agent_status');
      onMembershipsChanged?.();
      toast.push({
        tone: 'ok',
        title: t(`已建好试验工作区 ${created.name}`, `Created trial workspace ${created.name}`),
        description: t(
          '回到管理员智能体：先给它选目标工作区，再打开管理员对话。',
          'Back on the admin agent: choose its target workspaces, then open the admin chat.',
        ),
        key: `create-trial-workspace:${created.id}`,
      });
      navigate(hrefs.platformAdminAgent(created.id));
      return;
    }
    workspaces.mutate((data) => ({ ...data, items: [...data.items, created] }));
    setPanel({ kind: 'workspace', workspaceId: created.id });
    void workspaces.reload();
    onMembershipsChanged?.();
  }

  function handlePurged(result: PurgeWorkspaceResultWire): void {
    workspaces.mutate((data) => ({
      ...data,
      items: data.items.filter((row) => row.id !== result.workspaceId),
    }));
    setPanel({ kind: 'closed' });
    // Its row is gone, and with it every control that led here.
    focusAfterRender(() => {
      const title = page.current?.querySelector('h1');
      title?.setAttribute('tabindex', '-1');
      return title;
    });
    const users =
      result.purgedUsers.length > 0
        ? t(
            `，随之删除 ${result.purgedUsers.length} 个用户`,
            `; ${result.purgedUsers.length} user(s) deleted`,
          )
        : '';
    toast.push({
      tone: 'ok',
      title: t(`已清除工作区 ${result.name}`, `Purged ${result.name}`),
      description: t(
        `${result.totalRows} 行 · ${result.activeHandles} 个会话凭证已吊销${users}`,
        `${result.totalRows} rows · ${result.activeHandles} session credential(s) revoked${users}`,
      ),
      key: `purge-workspace:${result.workspaceId}`,
    });
  }

  function patchFilters(patch: Partial<Filters>): void {
    setFilters((current) => ({ ...current, residueOnly: false, ...patch }));
  }

  /** 「清除…」 is in the menu of every disabled workspace; one still too early says how long. */
  function rowMenu(workspace: PlatformWorkspaceWire): readonly RowMenuItem[] {
    const { daysRemaining } = purgeRetention(workspace.disabledAt);
    return [
      {
        id: 'configure',
        label: t('配置', 'Configure'),
        onSelect: () => setPanel({ kind: 'workspace', workspaceId: workspace.id }),
      },
      {
        id: 'purge',
        label: t('清除…', 'Purge…'),
        danger: workspace.purgeable,
        disabled: !workspace.purgeable,
        note: workspace.purgeable
          ? undefined
          : t(
              `停用满 ${WORKSPACE_PURGE_RETENTION_DAYS} 天才能清除，还差 ${daysRemaining} 天`,
              `Only once disabled for ${WORKSPACE_PURGE_RETENTION_DAYS} days: ${daysRemaining} to go`,
            ),
        onSelect: () => setPanel({ kind: 'purge', workspaceId: workspace.id }),
        testId: 'workspace-purge',
      },
    ];
  }

  const filtered =
    filters.residueOnly ||
    filters.status !== 'all' ||
    filters.purpose !== 'all' ||
    !filters.includeExpired;

  return (
    <div className="page" data-testid="platform-workspaces-page" ref={page}>
      <PageHeader
        breadcrumb={breadcrumbFor('platformWorkspaces', t)}
        title={t('工作区', 'Workspaces')}
        description={t(
          '每个工作区给一组人用：能用哪些模型、由谁配置。',
          'Each workspace serves one group of people: the models it may use and who configures it.',
        )}
        actions={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => {
              setCreatePurpose('standard');
              setPanel({ kind: 'create' });
            }}
            data-testid="new-workspace"
          >
            {t('新建工作区', 'Create workspace')}
          </Button>
        }
      />

      <FilterBar
        testId="platform-workspaces-filter-form"
        onReset={
          sameFilters(filters, DEFAULT_FILTERS) ? undefined : () => setFilters(DEFAULT_FILTERS)
        }
      >
        <FilterSelect
          id="platform-workspaces-status"
          label={t('状态', 'Status')}
          value={filters.status}
          onChange={(value) => patchFilters({ status: value as StatusFilter })}
        >
          <option value="active">{t('启用', 'Enabled')}</option>
          <option value="disabled">{t('已停用', 'Disabled')}</option>
          <option value="all">{t('全部', 'All')}</option>
        </FilterSelect>
        <FilterSelect
          id="platform-workspaces-purpose"
          label={t('用途', 'Purpose')}
          value={filters.purpose}
          onChange={(value) => patchFilters({ purpose: value as PurposeFilter })}
        >
          <option value="all">{t('全部', 'All')}</option>
          <option value="standard">{t('常规', 'standard')}</option>
          <option value="ephemeral">{t('临时', 'temporary')}</option>
          <option value="admin_trial">{t('试验', 'trial')}</option>
        </FilterSelect>
        <FilterCheckbox
          label={t('含已到期的临时工作区', 'Include expired temporary')}
          checked={filters.includeExpired}
          onChange={(checked) => patchFilters({ includeExpired: checked })}
          data-testid="platform-workspaces-include-expired"
        />
        <FilterCheckbox
          label={t('只看验收残留（已停用或已到期）', 'Residue only (disabled or expired)')}
          checked={filters.residueOnly}
          onChange={(checked) => setFilters(checked ? RESIDUE_FILTERS : DEFAULT_FILTERS)}
          data-testid="platform-workspaces-residue-only"
        />
      </FilterBar>

      {models.state.status === 'error' ? (
        <ErrorBanner
          error={models.state.error}
          title={t('无法加载模型目录', 'Could not load the model catalog')}
          onRetry={() => void models.reload()}
          testId="platform-models-error"
        />
      ) : null}

      {workspaces.state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载工作区…', 'Loading workspaces')}
          testId="platform-workspaces-loading"
        />
      ) : workspaces.state.status === 'error' ? (
        <ErrorBanner
          error={workspaces.state.error}
          title={t('无法加载工作区列表', 'Could not load the workspace list')}
          onRetry={() => void workspaces.reload()}
          testId="platform-workspaces-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="grid"
          title={
            filtered
              ? t('没有匹配的工作区', 'No matching workspaces')
              : t('还没有工作区', 'No workspaces yet')
          }
          body={
            filtered
              ? t(
                  '默认视图隐藏已停用与已到期的临时工作区；改上面的筛选可查看。',
                  'The default view hides disabled and expired temporary workspaces — widen the filters above.',
                )
              : undefined
          }
          testId="platform-workspaces-empty"
        />
      ) : (
        <DataTable
          columns={workspaceColumns(t, same)}
          rowActions={(workspace) =>
            !workspace.isDefault && (workspace.purgeable || workspace.status === 'disabled') ? (
              <RowMenu
                rowName={withSameNameId(workspace.name, workspace.id, same)}
                testId="workspace-actions"
                items={rowMenu(workspace)}
              />
            ) : (
              <Button
                variant="ghost"
                size="s"
                onClick={() => setPanel({ kind: 'workspace', workspaceId: workspace.id })}
                aria-label={t(
                  `配置 ${withSameNameId(workspace.name, workspace.id, same)}`,
                  `Configure ${withSameNameId(workspace.name, workspace.id, same)}`,
                )}
              >
                {t('配置', 'Configure')}
              </Button>
            )
          }
          data={rows}
          getRowId={(row) => row.id}
          ariaLabel={t('工作区', 'Workspaces')}
          testId="platform-workspaces-table"
          onRowClick={(row) => setPanel({ kind: 'workspace', workspaceId: row.id })}
          rowTestId={(row) => `workspace-row-${row.id}`}
          rowDataAttrs={(row) => ({ 'data-workspace-id': row.id })}
        />
      )}
      {rows.some((row) => isResidueWorkspace(row)) ? (
        <p className="text-3 text-small" data-testid="workspaces-purge-rule">
          {t(
            `只能清除停用满 ${WORKSPACE_PURGE_RETENTION_DAYS} 天的工作区，和已到期的临时工作区。清除前要键入工作区名确认，清除后不能恢复。`,
            `Only a workspace disabled for ${WORKSPACE_PURGE_RETENTION_DAYS} days, or a temporary one past its expiry, can be purged. You retype its name to confirm, and it cannot be brought back.`,
          )}
        </p>
      ) : null}

      <Drawer
        open={panel.kind === 'create'}
        onClose={() => setPanel({ kind: 'closed' })}
        title={t('新建工作区', 'Create workspace')}
        subtitle={t(
          '再建一张共享图，并指定它的第一个所有者。',
          'A second shared graph, with its first owner.',
        )}
        testId="create-workspace-drawer"
      >
        {panel.kind === 'create' ? (
          <CreateWorkspaceForm
            http={http}
            models={catalog}
            defaultOwnerUserId={currentUserId}
            defaultPurpose={createPurpose}
            // A preset arriving while the form is already open starts it again on that purpose.
            key={createPurpose}
            onCreated={handleCreated}
            onCancel={() => setPanel({ kind: 'closed' })}
          />
        ) : null}
      </Drawer>

      <Drawer
        open={panel.kind === 'workspace' && openWorkspace !== undefined}
        onClose={() => {
          setPanel({ kind: 'closed' });
          // 停用 in the drawer turned the row's 「配置」, which had opened it, into 「⋯」.
          focusAfterRender(() =>
            document.activeElement === document.body && openWorkspace !== undefined
              ? byData(
                  page.current,
                  'tr',
                  'workspaceId',
                  openWorkspace.id,
                )?.querySelector<HTMLElement>('button')
              : null,
          );
        }}
        title={openWorkspace?.name ?? t('工作区', 'Workspace')}
        subtitle={openWorkspace ? <span className="mono">{openWorkspace.id}</span> : undefined}
        testId="workspace-drawer"
      >
        {panel.kind === 'workspace' && openWorkspace ? (
          <WorkspaceDetailPanel
            key={openWorkspace.id}
            http={http}
            workspace={openWorkspace}
            readerIsMember={memberOf.has(openWorkspace.id) || isOwner(openWorkspace, currentUserId)}
            models={catalog}
            modelsReady={models.state.status === 'ready'}
            onChanged={replaceWorkspace}
            onDelegated={() => {
              void workspaces.reload();
              onMembershipsChanged?.();
            }}
            onOpenWorkspaceConfig={
              memberOf.has(openWorkspace.id)
                ? () => onOpenWorkspaceConfig(openWorkspace.id)
                : undefined
            }
            onPurge={() => setPanel({ kind: 'purge', workspaceId: openWorkspace.id })}
          />
        ) : null}
      </Drawer>

      {panel.kind === 'purge' && openWorkspace ? (
        <PurgeWorkspaceDrawer
          key={openWorkspace.id}
          http={http}
          workspace={openWorkspace}
          sameName={same.has(openWorkspace.id)}
          onClose={() => setPanel({ kind: 'workspace', workspaceId: openWorkspace.id })}
          onPurged={handlePurged}
        />
      ) : null}
    </div>
  );
}

/**
 * The table's columns (console redesign batch 10a, design round 4 page 7). What a workspace is for
 * is a tag by its name, on the ones that are not ordinary; when it can be purged stands under its
 * status. The rest is in the drawer the row opens.
 */
function workspaceColumns(
  t: Translate,
  same: ReadonlySet<string>,
): readonly DataTableColumn<PlatformWorkspaceWire>[] {
  return [
    {
      id: 'name',
      header: t('工作区', 'Workspace'),
      priority: 'primary',
      cellClassName: 'account-cell',
      cell: (workspace) => (
        <span className="account-line">
          <span className="account-name">
            <span data-testid="workspace-name">{workspace.name}</span>
            <SameNameId id={workspace.id} same={same} />
          </span>
          {workspace.isDefault ? (
            <span className="tag" data-testid="workspace-default-badge">
              {t('默认', 'Default')}
            </span>
          ) : null}
          {workspace.purpose === 'standard' ? null : (
            <StatusChip
              machine="workspacePurpose"
              status={workspace.purpose}
              size="s"
              testId="workspace-purpose"
            />
          )}
        </span>
      ),
    },
    {
      id: 'status',
      header: t('状态', 'Status'),
      priority: 'high',
      cell: (workspace) => (
        <span className="workspace-status-cell">
          <WorkspaceStatusChip workspace={workspace} testId="workspace-status" />
          <WorkspaceLifecycle workspace={workspace} />
        </span>
      ),
    },
    {
      id: 'memberCount',
      header: t('成员', 'Members'),
      headerClassName: 'whitespace-nowrap',
      cellClassName: 'tabular-nums',
      cell: (workspace) => workspace.memberCount,
    },
    {
      id: 'owners',
      header: t('所有者', 'Owners'),
      cell: (workspace) => (
        <FirstOfMany
          items={workspace.owners}
          text={(owner) => owner.login}
          render={(owner) => (
            <span title={owner.displayName} data-testid="workspace-owner-login" data-volatile="">
              {owner.login}
            </span>
          )}
        />
      ),
    },
    {
      id: 'models',
      header: t('模型', 'Models'),
      cell: (workspace) => (
        <span className="workspace-models-cell">
          {workspace.entryModel === null ? (
            <span>{t('平台默认', 'Platform default')}</span>
          ) : (
            <span className="mono">{workspace.entryModel}</span>
          )}
          <span className="text-3 text-small">
            {workspace.allowedModels.length === 0
              ? t('全部模型可选', 'Every model allowed')
              : t(
                  `${workspace.allowedModels.length} 个模型可选`,
                  `${workspace.allowedModels.length} ${workspace.allowedModels.length === 1 ? 'model' : 'models'} allowed`,
                )}
          </span>
        </span>
      ),
    },
  ];
}

/** `hash` without one query parameter (the rest kept as they were). */
function withoutQueryParam(hash: string, name: string): string {
  const query = hash.indexOf('?');
  if (query === -1) return hash;
  const params = new URLSearchParams(hash.slice(query + 1));
  params.delete(name);
  const rest = params.toString();
  return rest === '' ? hash.slice(0, query) : `${hash.slice(0, query)}?${rest}`;
}

/** S11 AA4e (#501 P3 on #947): the reader is one of `workspace`'s owners — known from the row
 *  itself, so it holds for a workspace just made, before `memberships` is read again. */
function isOwner(workspace: PlatformWorkspaceWire, userId: string | undefined): boolean {
  return userId !== undefined && workspace.owners.some((owner) => owner.userId === userId);
}
