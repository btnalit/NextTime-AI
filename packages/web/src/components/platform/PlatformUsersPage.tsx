import type {
  CreateUserResultWire,
  PlatformOverviewWire,
  PlatformRoleWire,
  PlatformSettingsWire,
  PurgeUsersResultWire,
  UserStatusWire,
  UserWire,
} from '@nexttime/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  invalidateCapability,
  useCapability,
  useCapabilityList,
} from '../../hooks/useCapability.js';
import { useDebounced } from '../../lib/audit-id-picker.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { errorToast } from '../../lib/errors.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { platformRoleLabel, roleLabel, workspaceNameWithPurpose } from '../../lib/labels.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { envAdminTitle, platformErrorMessage } from '../../lib/platform-errors.js';
import { deriveUserStatus } from '../../lib/status-tone.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { FilterBar, FilterCheckbox, FilterSearch, FilterSelect } from '../kit/filter-bar.js';
import { FirstOfMany } from '../kit/first-of-many.js';
import { InfoLabel, InfoTip } from '../kit/info-tip.js';
import { PageHeader } from '../kit/page-header.js';
import { RowMenu, type RowMenuItem } from '../kit/row-menu.js';
import { Button } from '../ui/Button.js';
import { Drawer } from '../ui/Drawer.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { StatusChip } from '../ui/StatusChip.js';
import { useToast } from '../ui/Toast.js';
import { CreateUserForm } from './CreateUserForm.js';
import { PurgeUsersDialog } from './PurgeUsersDialog.js';
import { TemporaryPasswordDialog } from './TemporaryPasswordDialog.js';
import { UserDetailPanel, type UserDetailStart } from './UserDetailPanel.js';
import { UserMembershipsPanel } from './UserMembershipsPanel.js';

export interface PlatformUsersPageProps {
  readonly http: CapabilityCaller;
  /** The signed-in user's id (`session.user.id`; `null` for an apiKey session) — the kernel
   *  refuses `self_disable`, so that row's drawer offers no 「停用」. */
  readonly ownUserId?: string | null;
}

const PAGE_SIZE = 50;
/** The most `list_users` answers in one page: used when every page is read anyway. */
const FULL_PAGE_SIZE = 200;

const SEARCH_DEBOUNCE_MS = 300;

type StatusFilter = 'all' | UserStatusWire;
type RoleFilter = 'all' | PlatformRoleWire;

/**
 * Exactly one panel is open at a time. `user`/`memberships` carry only the row's **id** — the
 * `UserWire` itself is re-derived from the live list on every render, so a mutation that answers
 * with a fresh row (or a reload after one that does not, like `add_membership`) is reflected in
 * the open drawer without a second copy of the row going stale behind it.
 */
type Panel =
  | { readonly kind: 'closed' }
  | { readonly kind: 'create' }
  /** `start`: the part of the drawer the row's menu was asked for. */
  | { readonly kind: 'user'; readonly userId: string; readonly start?: UserDetailStart }
  | { readonly kind: 'memberships'; readonly userId: string }
  | { readonly kind: 'password'; readonly login: string; readonly password: string }
  | { readonly kind: 'purgeUsers' };

/**
 * components/platform/PlatformUsersPage: 用户 Users (`/platform/users`, design doc §5/§6.1) — the
 * platform user directory and every row action on it: `list_users` (status + query filters,
 * cursor-paged), `create_user`, `update_user`, `set_user_status`, `reset_user_password`,
 * `set_user_budget`, `add_membership` / `set_membership_role` / `remove_membership`, `merge_user`.
 * Console redesign batch 10a: one 账户 column, and a row's 「⋯」 names what can be done to it — each
 * entry opens the drawer at that part. `list_users` does not filter by platform role, so 平台角色
 * reads every page and narrows here, and says so when a page is missing.
 * Reachable only for `platformRole === 'admin'` (gated in `App.tsx`'s `Routed`); every capability
 * here is `scope: 'platform'` and ignores the workspace header, so a platform-only session (an
 * admin with zero memberships) works exactly the same.
 *
 * `get_platform_settings` is read alongside the list but never gates it: it only supplies
 * `envAdmins` (the `NEXTTIME_PLATFORM_ADMINS` logins that can be neither disabled nor demoted,
 * design §6.6), `defaultWorkspaceId` and `defaultPlatformRole` for the create dialog. A settings
 * read that fails leaves the directory fully usable.
 *
 * S6-A A6 (docs/console-completion-plan.md §5.2 "列表默认过滤", §4 "User 与 Principal"): the
 * default view sends `hideResidual: true` — the users awaiting activation whose every membership
 * is in a disabled or ephemeral workspace (or was removed) are acceptance residue, hidden until
 * the toggle shows them. The "清理待激活用户" entry (`PurgeUsersDialog`) lists the `pendingOnly`
 * candidates and hands a selection to `purge_user`; the directory is re-read afterwards.
 */
export function PlatformUsersPage({ http, ownUserId = null }: PlatformUsersPageProps) {
  const t = useT();
  const toast = useToast();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [hideResidual, setHideResidual] = useState(true);
  const [queryInput, setQueryInput] = useState('');
  // Applies once the typing pauses: the list is the kernel's to search, one read per pause.
  const appliedQuery = useDebounced(queryInput.trim(), SEARCH_DEBOUNCE_MS);
  const [panel, setPanel] = useState<Panel>({ kind: 'closed' });
  const [enabling, setEnabling] = useState<string | null>(null);

  // `list_users`'s `query` is `min(1)` — an empty box omits the field rather than sending `''`;
  // `hideResidual` is only ever sent as `true` (omitted = shown, the kernel's default).
  const params = useMemo(() => {
    const next: Record<string, unknown> = {
      limit: roleFilter === 'all' ? PAGE_SIZE : FULL_PAGE_SIZE,
    };
    if (statusFilter !== 'all') next.status = statusFilter;
    if (appliedQuery !== '') next.query = appliedQuery;
    if (hideResidual) next.hideResidual = true;
    return next;
  }, [statusFilter, appliedQuery, hideResidual, roleFilter]);

  const users = useCapabilityList<UserWire>(http, 'list_users', params, {
    autoLoadAll: roleFilter !== 'all',
  });
  const settings = useCapability<PlatformSettingsWire>(http, 'get_platform_settings');
  const overview = useCapability<PlatformOverviewWire>(http, 'platform_overview');
  const counts = overview.state.status === 'ready' ? overview.state.data.counts : null;

  const loaded = users.state.status === 'ready' ? users.state.data.items : [];
  const rows =
    roleFilter === 'all' ? loaded : loaded.filter((row) => row.platformRole === roleFilter);
  const nextCursor = users.state.status === 'ready' ? users.state.data.nextCursor : undefined;
  const settingsData = settings.state.status === 'ready' ? settings.state.data : null;
  const envAdmins = settingsData?.envAdmins ?? [];
  const defaultWorkspaceId = settingsData?.defaultWorkspaceId ?? null;

  const openUserId =
    panel.kind === 'user' || panel.kind === 'memberships' ? panel.userId : undefined;
  // Looked up in the last list that was read, not in `loaded`: a search typed just before the row
  // was opened applies once the drawer is up, and its read would unmount what is being done there.
  const lastRead = useRef(loaded);
  if (users.state.status === 'ready') lastRead.current = loaded;
  // For what a drawer calls when its write ends: by then the search may have moved on.
  const latestUsers = useRef(users);
  latestUsers.current = users;
  const openUser =
    openUserId === undefined ? undefined : lastRead.current.find((row) => row.id === openUserId);

  // A row can disappear under an open drawer — `merge_user` deletes the source, and a re-read
  // with a narrower filter can drop it too. Close rather than render a drawer with no subject.
  // Only once the list is `ready` again: mid-read there is legitimately nothing to find.
  useEffect(() => {
    if (openUserId !== undefined && openUser === undefined && users.state.status === 'ready') {
      setPanel({ kind: 'closed' });
    }
  }, [openUserId, openUser, users.state.status]);

  /** Re-read the directory while a drawer is open — `reload()` alone keeps the cached page on
   *  screen (`refreshing: true`) so the open drawer's subject stays resolvable for the whole
   *  round trip. Used by every mutation that answers with something other than a `UserWire`
   *  (`add_membership`, `set_membership_role`, `remove_membership`). */
  function reloadList(): void {
    void latestUsers.current.reload();
  }

  /** The header's 「N 个账户 · M 个待激活」, after an account was added, merged or purged. */
  function refreshCounts(): void {
    void overview.reload();
  }

  /** Re-read the directory after a row was added or removed, dropping the cache with it so a
   *  remount cannot flash the pre-mutation page (the convention `MembersPage` established). Safe
   *  to empty `rows` for a frame here: both callers close the drawer first. */
  function refreshList(): void {
    invalidateCapability(http, 'list_users');
    void latestUsers.current.reload();
    refreshCounts();
  }

  function replaceUser(updated: UserWire): void {
    const list = latestUsers.current;
    // A write that ends while the list is being read has no row to change, and that read may be
    // older than the write: show what the write answered, and read again.
    if (list.state.status !== 'ready') {
      lastRead.current = lastRead.current.map((row) => (row.id === updated.id ? updated : row));
      void list.reload();
      return;
    }
    list.mutate((data) => ({
      ...data,
      items: data.items.map((row) => (row.id === updated.id ? updated : row)),
    }));
  }

  function handleCreated(result: CreateUserResultWire): void {
    setPanel({
      kind: 'password',
      login: result.user.login,
      password: result.temporaryPassword,
    });
    refreshList();
  }

  /** The dialog stays open on its results view; the directory (every cached `list_users` page,
   *  the dialog's own `pendingOnly` read included) is re-read underneath it. */
  function handlePurgedUsers(result: PurgeUsersResultWire): void {
    const skipped = result.outcomes.length - result.purgedCount;
    toast.push({
      tone: result.purgedCount > 0 ? 'ok' : 'warn',
      title: t(`已清理 ${result.purgedCount} 个用户`, `Purged ${result.purgedCount} users`),
      description:
        skipped > 0
          ? t(`${skipped} 个被跳过 — 原因见对话框`, `${skipped} skipped — see the dialog`)
          : undefined,
      key: 'purge-users',
    });
    refreshList();
  }

  /** 启用 acts from the menu: it takes nothing away, so it asks nothing. */
  async function enableUser(user: UserWire): Promise<void> {
    if (enabling !== null) return;
    setEnabling(user.id);
    try {
      replaceUser(
        await http.call<UserWire>('set_user_status', { userId: user.id, status: 'active' }),
      );
      toast.push({
        tone: 'ok',
        title: t(`已启用 ${user.displayName}`, `Enabled ${user.displayName}`),
        key: `enable-user:${user.id}`,
      });
    } catch (error) {
      const known = platformErrorMessage(error, t);
      toast.push({
        tone: 'danger',
        title: t(`没能启用 ${user.displayName}`, `Could not enable ${user.displayName}`),
        ...errorToast(error, t),
        ...(known === null ? {} : { description: known }),
        key: `enable-user:${user.id}`,
      });
    } finally {
      setEnabling(null);
    }
  }

  function rowMenu(user: UserWire): readonly RowMenuItem[] {
    const openAt = (start?: UserDetailStart) => () =>
      setPanel({ kind: 'user', userId: user.id, start });
    // What the kernel always refuses is said here, not found out in the drawer.
    const cannotDisable = envAdmins.includes(user.login)
      ? envAdminTitle(t)
      : ownUserId !== null && user.id === ownUserId
        ? t('这是你自己的账户，请另一位管理员来停用', 'Your own account: ask another administrator')
        : undefined;
    const cannotReset =
      envAdmins.includes(user.login) && user.id !== ownUserId ? envAdminTitle(t) : undefined;
    return [
      { id: 'open', label: t('打开详情', 'Open details'), onSelect: openAt() },
      {
        id: 'memberships',
        label: t('成员资格', 'Memberships'),
        onSelect: () => setPanel({ kind: 'memberships', userId: user.id }),
        testId: 'platform-user-memberships',
      },
      { id: 'budget', label: t('个人预算', 'Personal budget'), onSelect: openAt('budget') },
      {
        id: 'password',
        label: t('重置密码', 'Reset password'),
        disabled: cannotReset !== undefined,
        note: cannotReset,
        onSelect: openAt('password'),
        testId: 'platform-user-password',
      },
      // `merge_user` takes only an account nobody has signed in to as its source.
      ...(user.hasPassword
        ? []
        : [
            {
              id: 'merge',
              label: t('合并到另一个账户…', 'Merge into another account…'),
              onSelect: openAt('merge'),
            },
          ]),
      user.status === 'disabled'
        ? {
            id: 'enable',
            label: t('启用', 'Enable'),
            onSelect: () => void enableUser(user),
            testId: 'platform-user-enable',
          }
        : {
            id: 'disable',
            label: t('停用…', 'Disable…'),
            danger: cannotDisable === undefined,
            disabled: cannotDisable !== undefined,
            note: cannotDisable,
            onSelect: openAt('disable'),
            testId: 'platform-user-disable',
          },
    ];
  }

  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('platformUsers', t)}
        title={t('用户', 'Users')}
        description={
          counts === null
            ? t(
                '谁能登录、属于哪些工作区、预算多少。',
                'Who can sign in, which workspaces they belong to, and their budgets.',
              )
            : t(
                `${counts.users} 个账户 · ${counts.pendingActivationUsers} 个待激活`,
                `${counts.users} ${counts.users === 1 ? 'account' : 'accounts'} · ${counts.pendingActivationUsers} pending activation`,
              )
        }
        primaryAction={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => setPanel({ kind: 'create' })}
            data-testid="new-user"
          >
            {t('新建用户', 'Create user')}
          </Button>
        }
        actions={
          <Button
            variant="secondary"
            icon="users"
            onClick={() => setPanel({ kind: 'purgeUsers' })}
            data-testid="purge-users-open"
          >
            {t('清理待激活…', 'Clean up pending…')}
          </Button>
        }
      />

      <FilterBar
        testId="platform-users-filter-form"
        onReset={
          statusFilter !== 'all' || roleFilter !== 'all' || queryInput !== '' || !hideResidual
            ? () => {
                setStatusFilter('all');
                setRoleFilter('all');
                setQueryInput('');
                setHideResidual(true);
              }
            : undefined
        }
      >
        <FilterSearch
          id="platform-users-query"
          label={t('搜索用户', 'Search users')}
          placeholder={t('登录名或显示名', 'Login or display name')}
          value={queryInput}
          onChange={setQueryInput}
        />
        <FilterSelect
          id="platform-users-status"
          label={t('状态', 'Status')}
          value={statusFilter}
          onChange={(value) => setStatusFilter(value as StatusFilter)}
        >
          <option value="all">{t('全部', 'All')}</option>
          <option value="active">{t('正常', 'Active')}</option>
          <option value="disabled">{t('已停用', 'Disabled')}</option>
        </FilterSelect>
        <FilterSelect
          id="platform-users-role"
          label={t('平台角色', 'Platform role')}
          value={roleFilter}
          onChange={(value) => setRoleFilter(value as RoleFilter)}
        >
          <option value="all">{t('全部', 'All')}</option>
          <option value="user">{platformRoleLabel('user', t)}</option>
          <option value="admin">{platformRoleLabel('admin', t)}</option>
        </FilterSelect>
        <span className="with-info-tip">
          <FilterCheckbox
            label={t('隐藏验收残留', 'Hide residue')}
            checked={hideResidual}
            onChange={setHideResidual}
            data-testid="platform-users-hide-residual"
          />
          <InfoTip topic={t('验收残留', 'Residue')} className="field-info">
            {t(
              '待激活，而且成员资格全在已停用或临时的工作区里的账户。',
              'Accounts pending activation whose memberships are all in disabled or temporary workspaces.',
            )}
          </InfoTip>
        </span>
      </FilterBar>

      {users.state.status === 'loading' ? (
        <SkeletonRows
          count={5}
          label={t('正在加载用户…', 'Loading users')}
          testId="platform-users-loading"
        />
      ) : users.state.status === 'error' ? (
        <ErrorBanner
          error={users.state.error}
          title={t('无法加载用户目录', 'Could not load the user directory')}
          onRetry={() => void users.reload()}
          testId="platform-users-error"
        />
      ) : rows.length === 0 && roleFilter !== 'all' && nextCursor !== undefined ? (
        users.loadMoreError === null ? (
          <SkeletonRows count={3} label={t('正在读取其余账户…', 'Reading the other accounts')} />
        ) : null
      ) : rows.length === 0 ? (
        <EmptyState
          icon="users"
          title={t('没有匹配的用户', 'No matching users')}
          testId="platform-users-empty"
        />
      ) : (
        <DataTable
          columns={userColumns(envAdmins, t)}
          rowActions={(user) => (
            <RowMenu
              rowName={user.displayName}
              items={rowMenu(user)}
              busy={enabling === user.id}
              testId="platform-user-menu"
            />
          )}
          onRowClick={(user) => setPanel({ kind: 'user', userId: user.id })}
          data={rows}
          getRowId={(row) => row.id}
          ariaLabel={t('用户', 'Users')}
          testId="platform-users-table"
          rowTestId={() => 'platform-user-row'}
          rowDataAttrs={(row) => ({ 'data-login': row.login })}
        />
      )}

      {rows.length > 0 &&
      roleFilter !== 'all' &&
      nextCursor !== undefined &&
      users.loadMoreError === null ? (
        <output className="text-3 text-small" data-testid="platform-users-still-reading">
          {t(
            `还在读其余账户，已读 ${loaded.length} 个`,
            `Reading the other accounts, ${loaded.length} so far`,
          )}
        </output>
      ) : null}

      {users.state.status === 'ready' &&
      nextCursor !== undefined &&
      (roleFilter === 'all' || users.loadMoreError !== null) ? (
        <div className="row" style={{ justifyContent: 'center' }}>
          <Button
            variant="secondary"
            loading={users.loadingMore}
            onClick={() => void users.loadMore()}
          >
            {t('加载更多', 'Load more')}
          </Button>
        </div>
      ) : null}
      {users.loadMoreError !== null ? (
        <ErrorBanner
          error={users.loadMoreError}
          title={
            roleFilter === 'all'
              ? t('无法加载更多用户', 'Could not load more users')
              : t(
                  `只在前 ${loaded.length} 个账户里筛选了平台角色，其余的没读到`,
                  `Filtered by platform role among the first ${loaded.length} accounts only; the rest could not be read`,
                )
          }
          testId="platform-users-load-more-error"
        />
      ) : null}

      <Drawer
        open={panel.kind === 'create'}
        onClose={() => setPanel({ kind: 'closed' })}
        title={t('新建用户', 'Create user')}
        subtitle={t(
          '会生成一个临时密码，只显示一次。',
          'A temporary password is generated and shown once.',
        )}
        testId="create-user-drawer"
      >
        {panel.kind === 'create' ? (
          <CreateUserForm
            http={http}
            defaultWorkspaceId={defaultWorkspaceId}
            defaultPlatformRole={settingsData?.defaultPlatformRole ?? 'user'}
            onCreated={handleCreated}
            onCancel={() => setPanel({ kind: 'closed' })}
          />
        ) : null}
      </Drawer>

      <Drawer
        open={panel.kind === 'user' && openUser !== undefined}
        onClose={() => setPanel({ kind: 'closed' })}
        title={openUser?.displayName ?? t('用户', 'User')}
        subtitle={openUser ? <span className="mono">{openUser.login}</span> : undefined}
        testId="user-drawer"
      >
        {panel.kind === 'user' && openUser ? (
          <UserDetailPanel
            key={openUser.id}
            http={http}
            user={openUser}
            start={panel.start}
            envAdmins={envAdmins}
            isSelf={ownUserId !== null && openUser.id === ownUserId}
            onChanged={replaceUser}
            onMerged={() => {
              setPanel({ kind: 'closed' });
              refreshList();
            }}
            onTemporaryPassword={(login, password) =>
              setPanel({ kind: 'password', login, password })
            }
            onOpenMemberships={() => setPanel({ kind: 'memberships', userId: openUser.id })}
          />
        ) : null}
      </Drawer>

      <Drawer
        open={panel.kind === 'memberships' && openUser !== undefined}
        onClose={() => setPanel({ kind: 'closed' })}
        title={t('成员资格', 'Memberships')}
        subtitle={openUser ? <span className="mono">{openUser.login}</span> : undefined}
        testId="user-memberships-drawer"
      >
        {panel.kind === 'memberships' && openUser ? (
          <UserMembershipsPanel
            key={openUser.id}
            http={http}
            user={openUser}
            onChanged={reloadList}
            onBack={() => setPanel({ kind: 'user', userId: openUser.id })}
          />
        ) : null}
      </Drawer>

      {panel.kind === 'password' ? (
        <TemporaryPasswordDialog
          login={panel.login}
          password={panel.password}
          onClose={() => setPanel({ kind: 'closed' })}
        />
      ) : null}

      {panel.kind === 'purgeUsers' ? (
        <PurgeUsersDialog
          http={http}
          onClose={() => setPanel({ kind: 'closed' })}
          onPurged={handlePurgedUsers}
        />
      ) : null}
    </div>
  );
}

function membershipWorkspace(membership: UserWire['memberships'][number], t: Translate): string {
  return workspaceNameWithPurpose(membership.workspaceName, membership.workspacePurpose, t);
}

/** The role, and 「（已移出）」 where the user was removed: grey alone does not say it. */
function membershipRole(membership: UserWire['memberships'][number], t: Translate): string {
  return ` · ${roleLabel(membership.role, t)}${membership.disabled ? t('（已移出）', ' (removed)') : ''}`;
}

/** The user's own limits on calls and tokens, a line each; one that is not set follows the
 *  platform's. */
function budgetLines(user: UserWire, t: Translate): readonly string[] {
  const { dailyCallLimit: calls, monthlyTokenBudget: tokens } = user;
  return [
    ...(calls === null
      ? []
      : [t(`${groupDigits(calls)} 次 / 天`, `${groupDigits(calls)} calls / day`)]),
    ...(tokens === null
      ? []
      : [t(`${groupDigits(tokens)} token / 月`, `${groupDigits(tokens)} tokens / month`)]),
  ];
}

function groupDigits(value: number): string {
  return value.toLocaleString('en-US');
}

/** The table's columns: who, what they may do on the platform, whether they can sign in, where. */
function userColumns(
  envAdmins: readonly string[],
  t: Translate,
): readonly DataTableColumn<UserWire>[] {
  return [
    {
      id: 'account',
      header: t('账户', 'Account'),
      priority: 'primary',
      cellClassName: 'account-cell',
      cell: (user) => (
        <span className="account-line">
          <span className="account-name">{user.displayName}</span>
          {/* Per-run in CI (`owner-<random>`): masked in the screenshot gate (legacy 154). */}
          <span className="mono text-3 text-small account-login" data-volatile="">
            {user.login}
          </span>
          {envAdmins.includes(user.login) ? (
            <InfoLabel className="tag" tip={envAdminTitle(t)} testId="platform-user-env-admin">
              env
            </InfoLabel>
          ) : null}
        </span>
      ),
    },
    {
      id: 'platformRole',
      header: t('平台角色', 'Platform role'),
      cellClassName: 'whitespace-nowrap',
      cell: (user) => platformRoleLabel(user.platformRole, t),
    },
    {
      id: 'status',
      header: t('状态', 'Status'),
      priority: 'high',
      // `待激活` is derived (`deriveUserStatus`), never a value `list_users` filters on.
      cell: (user) => (
        <StatusChip
          machine="userStatus"
          status={deriveUserStatus(user)}
          size="s"
          testId="platform-user-status"
        />
      ),
    },
    {
      id: 'workspaces',
      header: t('所属工作区', 'Workspaces'),
      // The first one and 「+N」; 「⋯」 → 成员资格 lists them all.
      cell: (user) => (
        <FirstOfMany
          items={user.memberships}
          text={(membership) =>
            `${membershipWorkspace(membership, t)}${membershipRole(membership, t)}`
          }
          render={(membership) => (
            <span
              className={`flex max-w-full max-sm:flex-wrap ${membership.disabled ? 'text-3' : ''}`}
              title={`${membershipWorkspace(membership, t)}${membershipRole(membership, t)}`}
              data-testid="platform-user-workspace"
            >
              <span className="truncate">{membershipWorkspace(membership, t)}</span>
              {/* Outside the ellipsis: a long workspace name must not cut the role off. On a phone it
                  may take a line of its own. */}
              <span className="shrink-0 whitespace-pre max-sm:shrink max-sm:whitespace-pre-wrap">
                {membershipRole(membership, t)}
              </span>
            </span>
          )}
          moreTestId="platform-user-workspace-more"
        />
      ),
    },
    {
      id: 'budget',
      header: t('个人预算', 'Personal budget'),
      cell: (user) => {
        const lines = budgetLines(user, t);
        return lines.length === 0 ? (
          <span className="text-3">{t('默认', 'Default')}</span>
        ) : (
          <span className="budget-cell">
            {lines.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </span>
        );
      },
    },
    {
      id: 'lastLogin',
      header: t('最近登录', 'Last login'),
      cellClassName: 'whitespace-nowrap',
      cell: (user) =>
        user.lastLoginAt === null ? (
          <span className="text-3">{t('从未', 'Never')}</span>
        ) : (
          <time title={formatDateTime(user.lastLoginAt)}>
            {formatRelative(user.lastLoginAt, t)}
          </time>
        ),
    },
  ];
}
