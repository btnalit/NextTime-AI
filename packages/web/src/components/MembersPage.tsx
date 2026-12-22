import { useEffect, useState } from 'react';
import { useAskForAccess } from '../hooks/useAskForAccess.js';
import { invalidateCapability, useCapabilityList } from '../hooks/useCapability.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useRoleCan } from '../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { isForbiddenError } from '../lib/errors.js';
import { shortId } from '../lib/format.js';
import { type PrincipalRow, apiKeyStatusLabel } from '../lib/governance.js';
import { useT } from '../lib/i18n.js';
import { infoTip } from '../lib/info-tips.js';
import { principalKindLabel } from '../lib/labels.js';
import { breadcrumbFor } from '../lib/nav.js';
import { capabilityHolders } from '../lib/role-holders.js';
import { AddMemberForm } from './AddMemberForm.js';
import { CreatePrincipalForm } from './CreatePrincipalForm.js';
import { PrincipalDetail } from './PrincipalDetail.js';
import { HandlesList } from './handles/HandlesList.js';
import { Button } from './kit/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './kit/dropdown-menu.js';
import { EmptyState } from './kit/empty-state.js';
import { ErrorBanner } from './kit/error-banner.js';
import { InfoTip } from './kit/info-tip.js';
import { List, ListRow } from './kit/list-row.js';
import { Notice } from './kit/notice.js';
import { PageHeader } from './kit/page-header.js';
import { DashboardCard } from './kit/section.js';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './kit/sheet.js';
import { SkeletonRows } from './kit/skeleton.js';
import { StatusChip } from './kit/status-chip.js';
import { IssueServiceHandleSection } from './members/IssueServiceHandleSection.js';
// `useToast` stays on `components/ui/Toast` — `App.tsx` mounts that provider (not `kit/toast`'s
// own, separate context), so `kit/toast`'s hook would make this page's own add/create toasts a
// silent no-op (same reason as `ApprovalQueuePage.tsx`/`TasksPage.tsx`).
import { useToast } from './ui/Toast.js';

export interface MembersPageProps {
  readonly http: CapabilityCaller;
  /** The signed-in user is a platform administrator: 添加成员 picks from the user directory
   *  (`list_users`) instead of a typed login. */
  readonly platformAdmin?: boolean;
  /** Design review P2-6: the member whose drawer is open, from the address
   *  (`#/govern/members/<id>`). With `onSelectPrincipal`, opening and closing a member's drawer
   *  goes through the address; without it (a test), the page keeps it in its own state. */
  readonly principalId?: string;
  readonly onSelectPrincipal?: (principalId: string | null) => void;
}

type DrawerState =
  | { readonly kind: 'closed' }
  | { readonly kind: 'addMember' }
  /** `returnTo`: opened from the service-Handle form's "create one first" — go back there after. */
  | { readonly kind: 'create'; readonly returnTo?: 'issueHandle' }
  | { readonly kind: 'issueHandle' }
  | { readonly kind: 'detail'; readonly principal: PrincipalRow };

/** A plain "more actions" glyph — this file is not `components/kit/*`, but its own overflow
 *  trigger only needs `kit/button`'s bare label slot, not `components/ui/Icon` (which would add a
 *  fresh `components/ui/*` import this already-migrated page has no other reason to carry — see
 *  `scripts/guards/legacy-ui-importers.json`). Hand-rolled the same way `kit/ref-chip`/`kit/toast`
 *  draw their own icons rather than importing the legacy set (the exact precedent
 *  `systems/SystemAccessCard.tsx`'s own `MoreIcon` set). */
function MoreIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

/**
 * components/MembersPage (console redesign P3-4 part B, on `components/kit/*` only): 成员与授权
 * Members (`/govern/members`, S3.11) — `list_principals`, `add_member`, `create_principal`,
 * `set_principal_role`, `rotate_api_key`, `disable_principal`. All owner-only per the design
 * doc's own minRole table ("成员/授权/策略 = owner"), except `rotate_api_key` ("owner 或本人" — a
 * non-owner rotating their own key would need a `principalId` they cannot discover from this page
 * anyway, since a member never sees `/govern/*` once role is proven — see `Sidebar`), so this
 * page's write affordances hide behind a single `canManage` flag. C9 (console-completion-plan
 * §2b): that flag reads the *authoritative* role first — `get_workspace.caller.role` via
 * `useWorkspaceIdentity`, owner only, the same read the Sidebar badge already makes — and falls
 * back to the 403 inference only while that read is not ready. The inference alone never hid
 * these buttons from an operator: `list_principals` is operator-readable, so an operator's
 * session never learned a denial and could click straight into a guaranteed 403.
 *
 * This page keeps its own list + four form drawers shape — NOT the `kit/master-detail` layout
 * `ApprovalQueuePage`/`TasksPage` use (the drawers are forms, not a persistent detail view of the
 * selected row; the dispatch this migration shipped under is explicit that Members stays as-is
 * here). Each drawer is a `kit/sheet` now (was `ui/Drawer`); the list is `kit/list-row` (was
 * `ui/DataList`/`DataRow`).
 *
 * P-A1 splits the two things "add a member" used to mean (design doc §5): a **person** joins by
 * their platform login (`add_member` — a membership Principal with no API key, they sign in with
 * the password their platform account already has), and a **service credential** (`create_principal`
 * — a `kind: 'service'` Principal and its one-time API key, for scripts and acceptance harnesses).
 * `canManage` still keys off `create_principal`: both writes are owner-only and the kernel denies
 * them together.
 *
 * 控制台产品化重构方案 D3 (docs/console-redesign-plan-2026-09-25.md §7): `IssueServiceHandleSection`
 * ("签发外部运行时凭证", moved off 访问 Access) renders here too, behind the same `canManage` —
 * `issue_service_handle` is owner-only same as everything else this page gates. It reads from this
 * page's own `principals` (unfiltered `items`, not `rows` — the same shape `AccessPage` used to
 * pass it), so a service Principal beyond the first loaded page needs "加载更多" clicked once before
 * it appears in the picker; `AccessPage` fed it a dedicated `autoLoadAll` list, but duplicating that
 * second `list_principals` call here would double the reads this page's own tests already count.
 *
 * Screenshot review of #305: the full form (principal picker, TTL, the whole capability tree) was
 * too heavy to render inline under the member list, so it moved behind a header button
 * ("签发外部运行时凭证", next to 添加成员/服务凭证) opening in its own sheet — the fourth and last
 * one this page owns, same `{drawer.kind === '…' ? <Child .../> : null}` shape as the other three.
 */
export function MembersPage({
  http,
  platformAdmin,
  principalId,
  onSelectPrincipal,
}: MembersPageProps) {
  const t = useT();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const toast = useToast();
  const { principalId: ownPrincipalId, workspaceId } = useWorkspaceIdentity(http);
  const ask = useAskForAccess(http);
  const principals = useCapabilityList<PrincipalRow>(http, 'list_principals');
  const [drawer, setDrawer] = useState<DrawerState>({ kind: 'closed' });
  /** Legacy 168: bumped when a service Handle was issued here — its list reads again. */
  const [handlesRevision, setHandlesRevision] = useState(0);

  const canManage = can('create_principal') !== false;

  function refreshList(): void {
    invalidateCapability(http, 'list_principals');
    void principals.reload();
  }

  function handlePrincipalChanged(updated: PrincipalRow): void {
    principals.mutate((data) => ({
      ...data,
      items: data.items.map((row) => (row.id === updated.id ? updated : row)),
    }));
    if (onSelectPrincipal === undefined) setDrawer({ kind: 'detail', principal: updated });
  }

  function openDetail(row: PrincipalRow): void {
    if (onSelectPrincipal !== undefined) onSelectPrincipal(row.id);
    else setDrawer({ kind: 'detail', principal: row });
  }

  function closeDetail(): void {
    if (onSelectPrincipal !== undefined) onSelectPrincipal(null);
    else setDrawer({ kind: 'closed' });
  }

  // S8 W4 (leftover 88 "内部服务主体...也不能作为普通成员显示"): `__gatekeeper_service__` /
  // `__draft_reaper__` never appear on this page — they are platform plumbing, not a member of
  // this workspace anyone manages.
  const rows =
    principals.state.status === 'ready'
      ? principals.state.data.items.filter((row) => !row.internal)
      : [];
  // Legacy 729: the disabled ones (removed memberships, disabled service accounts) fold away below
  // the active ones, each group in `list_principals`' order.
  const activeRows = rows.filter((row) => !row.disabledAt);
  const disabledRows = rows.filter((row) => row.disabledAt);
  // D3: unfiltered — `IssueServiceHandleSection` does its own `kind === 'service'` (+ internal /
  // disabled) filtering, same as it did fed from `AccessPage`'s own `principals`.
  const allPrincipals = principals.state.status === 'ready' ? principals.state.data.items : [];
  // Console legacy sweep (2026-10-16): the kernel refuses (`last_owner`) demoting or disabling a
  // workspace's last active human owner. Only claimed once the whole list is loaded (no
  // `nextCursor`) — a partial page could hide a second owner, and then the kernel decides.
  const activeHumanOwners =
    principals.state.status === 'ready' && principals.state.data.nextCursor === undefined
      ? allPrincipals.filter(
          (row) => row.kind === 'human' && row.role === 'owner' && !row.disabledAt,
        )
      : null;
  const lastActiveOwnerId =
    activeHumanOwners !== null && activeHumanOwners.length === 1
      ? (activeHumanOwners[0]?.id ?? null)
      : null;
  const forbidden = principals.state.status === 'error' && isForbiddenError(principals.state.error);
  // #1198 UX P2: the open drawer follows the list once it is read again (after a refusal that
  // says the member changed meanwhile), not only the row it was opened with.
  const detailId =
    onSelectPrincipal !== undefined
      ? principalId
      : drawer.kind === 'detail'
        ? drawer.principal.id
        : undefined;
  const detailPrincipal =
    detailId === undefined
      ? null
      : (allPrincipals.find((row) => row.id === detailId) ??
        (drawer.kind === 'detail' && drawer.principal.id === detailId ? drawer.principal : null));
  // Opened from an address that names no member this list has (removed, another workspace, a
  // typo) — only claimed once every page is read.
  const detailMissing =
    detailId !== undefined &&
    detailPrincipal === null &&
    principals.state.status === 'ready' &&
    principals.state.data.nextCursor === undefined;
  // #1670 review P2: a member past the first page (`list_principals` pages by 100) is read on, page
  // by page, until found or the list ends — the list's own 「加载更多」 sits behind the modal drawer.
  // A failed page stops the walk; the drawer says so and offers the retry.
  const detailWaitsOnMore =
    detailId !== undefined &&
    detailPrincipal === null &&
    principals.state.status === 'ready' &&
    principals.state.data.nextCursor !== undefined;
  const { loadMore, loadingMore, loadMoreError } = principals;
  useEffect(() => {
    if (detailWaitsOnMore && !loadingMore && loadMoreError === null) void loadMore();
  }, [detailWaitsOnMore, loadingMore, loadMoreError, loadMore]);

  const renderRow = (row: PrincipalRow) => (
    <ListRow
      key={row.id}
      testId="member-row"
      onSelect={() => openDetail(row)}
      leading={<StatusChip machine="role" status={row.role} size="s" />}
    >
      {/* Row rhythm (console redesign P3-4): role chip leading, then name + 「你」 tag /
       *  kind · id · key state — the id is plain text, never a `kit/ref-chip` (a row is
       *  itself a `<button>`; a chip's own copy control would be a second, nested
       *  interactive element, the exact bug part A found and fixed for the approvals row). */}
      <span className="row-wrap">
        <span className="truncate">{row.displayName}</span>
        {/* S8 W4 (audit S15 "成员页不标你"): the row matching the signed-in caller's own
         *  principal id, once `get_workspace` resolves it. */}
        {ownPrincipalId !== null && row.id === ownPrincipalId ? (
          <span className="tag" data-testid="member-row-you">
            {t('你', 'You')}
          </span>
        ) : null}
        {row.disabledAt ? <span className="tag text-danger">{t('已停用', 'disabled')}</span> : null}
      </span>
      <span className="row-wrap text-3">
        <span>{principalKindLabel(row.kind, t)}</span>
        <span className="meta-sep" />
        <span className="mono" data-volatile="">
          {shortId(row.id)}
        </span>
        <span className="meta-sep" />
        <span>{apiKeyStatusLabel(row, 'list', t)}</span>
      </span>
    </ListRow>
  );

  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('members', t)}
        title={t('成员与授权', 'Members')}
        description={t(
          '谁能进入这个工作区、持有什么角色、API key 的生命周期。',
          'Who can sign in, what role they hold, and their API key lifecycle.',
        )}
        // Console redesign P3-1 (V7 "页头动作"): one ink primary ("添加成员") + the other two
        // owner-only writes behind a "更多操作" overflow menu — was three equal-weight buttons.
        primaryAction={
          canManage ? (
            <Button variant="primary" onClick={() => setDrawer({ kind: 'addMember' })}>
              {t('添加成员', 'Add member')}
            </Button>
          ) : undefined
        }
        actions={
          canManage ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="secondary"
                  aria-label={t('更多操作', 'More actions')}
                  data-testid="members-header-menu"
                >
                  <MoreIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  data-testid="members-service-credential-trigger"
                  onSelect={() => setDrawer({ kind: 'create' })}
                >
                  {t('服务凭证', 'Service credential (API key)')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  data-testid="issue-service-handle-trigger"
                  onSelect={() => setDrawer({ kind: 'issueHandle' })}
                >
                  {t('签发外部运行时凭证', 'Issue a service Handle')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : undefined
        }
      />

      {principals.state.status === 'loading' ? (
        <SkeletonRows count={4} label="Loading members" testId="members-loading" />
      ) : principals.state.status === 'error' ? (
        forbidden ? (
          <EmptyState
            title={t(
              `成员名单只有${capabilityHolders('list_principals', t)}能看`,
              `Only ${capabilityHolders('list_principals', t)} see the member list`,
            )}
            body={ask('operator', 'see')}
            testId="members-forbidden"
          />
        ) : (
          <ErrorBanner
            error={principals.state.error}
            title={t('无法加载成员', 'Could not load members')}
            onRetry={() => void principals.reload()}
            testId="members-error"
          />
        )
      ) : rows.length === 0 ? (
        <EmptyState
          title={t('还没有成员', 'No members yet')}
          // Design review P3-9: only what this reader can do.
          body={
            canManage
              ? t(
                  '先添加一个成员，或创建一个服务凭证。',
                  'Add the first member, or create a service credential.',
                )
              : t(
                  '工作区所有者添加成员后，成员会出现在这里。',
                  'Members show up here once a workspace owner adds them.',
                )
          }
          testId="members-empty"
        />
      ) : (
        <>
          {activeRows.length > 0 ? (
            <DashboardCard padded={false}>
              <List ariaLabel="Members" testId="members-list">
                {activeRows.map(renderRow)}
              </List>
            </DashboardCard>
          ) : null}
          {disabledRows.length > 0 ? (
            // Legacy 729 (#1193 UX): a disabled member is history — a person added back after a
            // removal has a new membership above, and the old one would read as a duplicate of it
            // (same name, another short id). Folded by default, still one click away.
            <details className="disclosure" data-testid="members-disabled">
              <summary>
                {t(
                  `已停用的成员（${disabledRows.length}）`,
                  `Disabled members (${disabledRows.length})`,
                )}
              </summary>
              <div className="stack-s disclosure-body">
                <p className="text-3 text-small">
                  {t(
                    '停用的成员留作审计溯源，不能再改角色，也不会再启用。有人被加回来的话，上面是新的那条成员资格，这里是之前的那条。',
                    'Disabled members are kept for audit lineage: their role cannot change and they are not enabled again. When someone was added back, their new membership is above and the one they had before is here.',
                  )}
                </p>
                <DashboardCard padded={false}>
                  <List ariaLabel="Disabled members" testId="members-disabled-list">
                    {disabledRows.map(renderRow)}
                  </List>
                </DashboardCard>
              </div>
            </details>
          ) : null}
        </>
      )}
      {canManage &&
      principals.state.status === 'ready' &&
      principals.state.data.nextCursor === undefined &&
      activeRows.length > 0 &&
      activeRows.length <= 2 ? (
        // S8 W4 (audit L11 "成员...只有 1-2 行时，下方空白像没做完"): points back at the page's own
        // primary action instead of leaving bare canvas below a short list.
        <Notice testId="members-short-list-hint">
          {t(
            '还可以添加更多成员，或签发服务凭证。',
            'You can add more members, or issue a service credential.',
          )}
        </Notice>
      ) : null}
      {principals.state.status === 'ready' && principals.state.data.nextCursor !== undefined ? (
        <div className="row" style={{ justifyContent: 'center' }}>
          <Button
            variant="secondary"
            aria-busy={principals.loadingMore}
            disabled={principals.loadingMore}
            onClick={() => void principals.loadMore()}
          >
            {t('加载更多', 'Load more')}
          </Button>
        </div>
      ) : null}
      {principals.state.status === 'ready' && principals.state.data.truncated === true ? (
        <p className="text-3 text-small" data-testid="members-truncated">
          {t(
            '已达到单次读取上限，继续点「加载更多」查看其余成员',
            'Reached the per-page limit — keep loading more to see the rest.',
          )}
        </p>
      ) : null}
      {principals.loadMoreError !== null ? (
        <ErrorBanner
          error={principals.loadMoreError}
          title={t('无法加载更多成员', 'Could not load more members')}
          testId="members-load-more-error"
        />
      ) : null}
      {/* Legacy 168: an owner sees the service accounts' live Handles and ends a client's here. */}
      {canManage ? (
        <section className="stack-s" aria-labelledby="members-service-handles-title">
          <h2 className="section-title" id="members-service-handles-title">
            {t('服务账号的会话凭证', 'Service accounts’ Handles')}
          </h2>
          <HandlesList http={http} scope="service" revision={handlesRevision} />
        </section>
      ) : null}

      <Sheet
        open={drawer.kind === 'addMember'}
        onOpenChange={(open) => {
          if (!open) setDrawer({ kind: 'closed' });
        }}
      >
        <SheetContent data-testid="add-member-drawer">
          <SheetHeader>
            <SheetTitle>{t('添加成员', 'Add member')}</SheetTitle>
            <SheetDescription>
              {t(
                '按平台登录名添加；这里不创建账户、不签发 API key。',
                'By platform login — no account is created here and no API key is issued.',
              )}
            </SheetDescription>
          </SheetHeader>
          {drawer.kind === 'addMember' ? (
            <AddMemberForm
              http={http}
              platformAdmin={platformAdmin}
              workspaceId={workspaceId ?? undefined}
              onCancel={() => setDrawer({ kind: 'closed' })}
              onDone={(principal) => {
                setDrawer({ kind: 'closed' });
                toast.push({
                  tone: 'ok',
                  title: t(`已添加 ${principal.displayName}`, `${principal.displayName} added`),
                });
                refreshList();
              }}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      <Sheet
        open={drawer.kind === 'create'}
        onOpenChange={(open) => {
          if (!open) setDrawer({ kind: 'closed' });
        }}
      >
        <SheetContent data-testid="create-principal-drawer">
          <SheetHeader>
            {/* The "!" sits beside the title, not inside it: the sheet is named by its title. */}
            <div className="with-info-tip">
              <SheetTitle>{t('服务凭证', 'Service credential (API key)')}</SheetTitle>
              <InfoTip topic={infoTip('serviceCredential', t).topic} className="field-info">
                {infoTip('serviceCredential', t).text}
              </InfoTip>
            </div>
            <SheetDescription>
              {t(
                '创建一个服务账号及其 API key——给脚本与验收工具，不给人。',
                'Creates a service account and its API key — for scripts and harnesses, never for a person.',
              )}
            </SheetDescription>
          </SheetHeader>
          {drawer.kind === 'create' ? (
            <CreatePrincipalForm
              http={http}
              onCancel={() => setDrawer({ kind: 'closed' })}
              onDone={(principal) => {
                setDrawer(
                  drawer.returnTo === 'issueHandle' ? { kind: 'issueHandle' } : { kind: 'closed' },
                );
                toast.push({
                  tone: 'ok',
                  title: t(`已创建 ${principal.displayName}`, `${principal.displayName} created`),
                });
                refreshList();
              }}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      {/* D3 (moved off 访问 Access) / screenshot review of #305 (too heavy inline): owner-only,
       *  same as every other drawer on this page. */}
      <Sheet
        open={drawer.kind === 'issueHandle'}
        onOpenChange={(open) => {
          if (!open) setDrawer({ kind: 'closed' });
        }}
      >
        <SheetContent data-testid="issue-service-handle-drawer">
          <SheetHeader>
            <SheetTitle>{t('签发外部运行时凭证', 'Issue a service Handle')}</SheetTitle>
          </SheetHeader>
          {drawer.kind === 'issueHandle' ? (
            <IssueServiceHandleSection
              http={http}
              principals={allPrincipals}
              onDone={() => setDrawer({ kind: 'closed' })}
              onIssued={() => setHandlesRevision((revision) => revision + 1)}
              onCreateServiceAccount={() => setDrawer({ kind: 'create', returnTo: 'issueHandle' })}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      <Sheet
        open={detailId !== undefined}
        onOpenChange={(open) => {
          if (!open) closeDetail();
        }}
      >
        <SheetContent data-testid="principal-drawer">
          <SheetHeader>
            <SheetTitle>{detailPrincipal?.displayName ?? t('成员', 'Member')}</SheetTitle>
          </SheetHeader>
          {detailMissing ? (
            <EmptyState
              title={t('这个工作区里没有这个成员', 'No such member in this workspace')}
              body={t(
                '链接里的成员可能属于别的工作区，或者链接不完整。',
                'The member in the link may belong to another workspace, or the link is incomplete.',
              )}
              testId="principal-missing"
            />
          ) : detailWaitsOnMore && loadMoreError !== null ? (
            <ErrorBanner
              error={loadMoreError}
              title={t('无法读取这个成员', 'Could not load this member')}
              onRetry={() => void loadMore()}
              testId="principal-load-error"
            />
          ) : detailId !== undefined && detailPrincipal === null ? (
            <SkeletonRows count={3} label={t('正在读取成员…', 'Loading the member…')} />
          ) : null}
          {detailPrincipal ? (
            <PrincipalDetail
              key={detailPrincipal.id}
              http={http}
              principal={detailPrincipal}
              canManage={canManage}
              isSelf={ownPrincipalId !== null && detailPrincipal.id === ownPrincipalId}
              lastActiveOwner={lastActiveOwnerId === detailPrincipal.id}
              onChanged={handlePrincipalChanged}
              onForbidden={permissions.markDenied}
              onStale={refreshList}
              notify={toast.push}
              onReverted={(updated) =>
                principals.mutate((data) => ({
                  ...data,
                  items: data.items.map((row) => (row.id === updated.id ? updated : row)),
                }))
              }
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
