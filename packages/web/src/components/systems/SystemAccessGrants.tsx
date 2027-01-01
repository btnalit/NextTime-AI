import type {
  AvailableGateInstanceWire,
  ExecutionReadinessGateWire,
  ExecutionReadinessWire,
  OperationSummaryWire,
  Role,
} from '@nexttime/shared';
import { useEffect, useRef, useState } from 'react';
import type { ResourceState } from '../../hooks/useResource.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import {
  actionKindRaw,
  actionKindTagText,
  formatDateTime,
  formatRelative,
} from '../../lib/format.js';
import { type GateRefusal, gateGrantMakesApprover, operationKey } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { roleLabel } from '../../lib/labels.js';
import { hrefs } from '../../lib/router.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { InfoLabel } from '../kit/info-tip.js';
import { Notice } from '../kit/notice.js';
import { RefChip } from '../kit/ref-chip.js';
import { RouteLink } from '../kit/route-link.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { Tabs } from '../kit/tabs.js';
import { MemberReachability } from './SystemAccessReachability.js';
import { plural } from './plural.js';

/** One member who holds a grant on the system. */
export interface SystemAccessGranteeRow {
  readonly grantId: string;
  readonly principalId: string;
  readonly principalName?: string;
  /** Drives the R-39 approver disclosure (`gateGrantMakesApprover`): an operator grantee is also an
   *  approver of every action on this gate. */
  readonly principalRole?: Role;
  readonly grantedBy: string;
  readonly grantedByName?: string;
  readonly createdAt: string;
}

/** Who is granted this system, as far as this reader may know it. `self`: the role reads no grants
 *  (`list_grants` is an operator's), so only their own access is known. A read that failed is
 *  `error`, never "no one". */
export type SystemAccessDirectory =
  | { readonly status: 'self' }
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly error: unknown; readonly retry: () => void }
  | { readonly status: 'ready'; readonly rows: readonly SystemAccessGranteeRow[] };

/** The other members' own reachability (`useMemberReachability`). */
export interface SystemAccessMembers {
  readonly byPrincipal: ReadonlyMap<string, ExecutionReadinessWire>;
  readonly loading: boolean;
  readonly failed: ReadonlySet<string>;
  readonly retry: () => void;
}

export interface SystemAccessGrantsProps {
  readonly http: CapabilityCaller;
  readonly gate: ExecutionReadinessGateWire;
  readonly health: string | undefined;
  /** Legacy 1185: how much of the gate its own configuration refuses, and which Operations. */
  readonly refusal: GateRefusal | undefined;
  readonly refusedOperations: readonly string[] | undefined;
  readonly directory: SystemAccessDirectory;
  readonly members: SystemAccessMembers;
  /** The workspace's Operations (`list_operations`) — 「按动作」 lists this gate's published ones. */
  readonly operations: ResourceState<readonly OperationSummaryWire[]>;
  readonly onRetryOperations: () => void;
  readonly credentialMode: AvailableGateInstanceWire['credentialMode'] | undefined;
  readonly canManage: boolean;
  readonly selfPrincipalId: string | null;
  readonly onGrant: () => void;
  /** May throw — `Confirm` (`medium` tier) keeps its popover open and renders the error inline. */
  readonly onRevoke: (grantId: string) => Promise<void>;
}

type GrantsBy = 'member' | 'action';

/**
 * components/systems/SystemAccessGrants: a system's 「授权」 — who may do what on it, by member or by
 * action (round-4 design, 系统与授权). A grant covers the whole system: it lets a member's agent
 * request its write Operations through a Worker. Reads need none, so 「按动作」 says so on each read
 * instead of listing everyone.
 */
export function SystemAccessGrants(props: SystemAccessGrantsProps) {
  const { gate, credentialMode, canManage, directory, onGrant } = props;
  const t = useT();
  const [chosen, setBy] = useState<GrantsBy>('member');
  // Without the directory there is no list of members to show, only what each action takes.
  const byMember = directory.status !== 'self';
  const by = byMember ? chosen : 'action';
  // A revoked member's row goes, and the button that had the focus with it: 「授权…」 takes it, as
  // the one control of this list that is always there.
  const grantButton = useRef<HTMLButtonElement>(null);
  const revoked = useRef<string | null>(null);
  const rows = directory.status === 'ready' ? directory.rows : undefined;
  useEffect(() => {
    if (revoked.current === null || rows === undefined) return;
    if (rows.some((row) => row.grantId === revoked.current)) return;
    revoked.current = null;
    grantButton.current?.focus();
  }, [rows]);
  async function revoke(grantId: string): Promise<void> {
    revoked.current = grantId;
    try {
      await props.onRevoke(grantId);
    } catch (error) {
      revoked.current = null;
      throw error;
    }
  }
  return (
    <div className="stack" data-testid="system-access-grants">
      <div className="access-toolbar">
        {byMember ? (
          <Tabs<GrantsBy>
            ariaLabel={t('授权的看法', 'How grants are listed')}
            value={by}
            onChange={setBy}
            options={[
              {
                value: 'member',
                label: t('按成员', 'By member'),
                testId: 'system-access-by-member',
              },
              {
                value: 'action',
                label: t('按动作', 'By action'),
                testId: 'system-access-by-action',
              },
            ]}
          />
        ) : null}
        <p className="access-toolbar-hint">
          {t(
            '授权决定谁能请求写操作，批不批仍按审批策略；只读操作不需要授权。',
            'A grant decides who may request writes; whether one runs still follows the approval policy. Reads need no grant.',
          )}
        </p>
        {canManage ? (
          <Button
            variant="secondary"
            size="s"
            ref={grantButton}
            onClick={onGrant}
            data-testid="gatekeeper-grant-button"
          >
            {t('授权…', 'Grant…')}
          </Button>
        ) : null}
      </div>
      {by === 'member' ? (
        <GrantsByMember {...props} onRevoke={revoke} />
      ) : (
        <GrantsByAction {...props} />
      )}
      {credentialMode === 'connected_account' ? (
        // Which members entered theirs is not readable here (backend request C-046).
        <p className="field-hint" data-testid="system-access-credential-note">
          {byMember
            ? t(
                '这个系统用每个成员自己的账号调用：有了授权，成员还要录入自己的凭证才用得了。谁录过了，这里还看不到。',
                'This system is called with each member’s own account: besides a grant, a member has to enter their own credential. Who has done so is not shown here yet.',
              )
            : t(
                '这个系统用你自己的账号调用：有了授权，还要录入你自己的凭证才用得了。',
                'This system is called with your own account: besides a grant, you have to enter your own credential.',
              )}{' '}
          <RouteLink href={hrefs.gateCredential(gate.gateId)}>
            {t('去录入我的凭证', 'Enter my credential')}
          </RouteLink>
        </p>
      ) : null}
      {directory.status === 'self' ? (
        <p className="field-hint" data-testid="system-access-self-only">
          {t(
            '你的角色只看得到自己能不能用；谁被授权，由工作区所有者管理。',
            'Your role sees only your own access; a workspace owner manages who is granted.',
          )}
        </p>
      ) : null}
    </div>
  );
}

function GrantsByMember({
  http,
  gate,
  health,
  refusal,
  directory,
  members,
  canManage,
  selfPrincipalId,
  onRevoke,
}: SystemAccessGrantsProps) {
  const t = useT();
  if (directory.status === 'self') return null;
  if (directory.status === 'loading') {
    return (
      <SkeletonRows
        count={3}
        label={t('正在加载授权…', 'Loading grants')}
        testId="system-access-loading"
      />
    );
  }
  if (directory.status === 'error') {
    return (
      <ErrorBanner
        error={directory.error}
        title={t('没能读取谁被授权', 'Could not read who is granted')}
        onRetry={directory.retry}
        testId="system-access-error"
      />
    );
  }
  const { rows } = directory;
  if (rows.length === 0) {
    return (
      <EmptyState
        variant="inline"
        title={t('还没有成员被授权', 'No one is granted yet')}
        body={
          refusal === 'all' || refusal === 'reads'
            ? t(
                '成员的智能体现在用不了这个系统：它的只读操作都被门自己的配置拒绝，见上方的提示。',
                'Members’ agents cannot use this system for now: the gate’s own configuration refuses all of its reads — see the notice above.',
              )
            : t(
                '成员的智能体现在只能用这个系统的只读操作。',
                'Members’ agents can only use this system’s reads for now.',
              )
        }
        testId="system-access-empty"
      />
    );
  }
  const unread = rows.filter((row) => members.failed.has(row.principalId)).length;
  const columns: DataTableColumn<SystemAccessGranteeRow>[] = [
    {
      id: 'member',
      header: t('成员', 'Member'),
      priority: 'primary',
      cell: (row) => (
        <span className="row-wrap">
          {row.principalName ? (
            <span className="access-member">
              <span className="access-avatar" aria-hidden>
                {Array.from(row.principalName)[0]?.toUpperCase()}
              </span>
              <span className="access-member-name">{row.principalName}</span>
            </span>
          ) : (
            <RefChip kind="principal" id={row.principalId} http={http} size="s" />
          )}
          {row.principalId === selfPrincipalId ? (
            <span className="tag">{t('你', 'You')}</span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'role',
      header: t('角色', 'Role'),
      cell: (row) => (
        <span className="row-wrap">
          {row.principalRole !== undefined ? roleLabel(row.principalRole, t) : '—'}
          {isApprover(row) ? (
            <InfoLabel
              className="tag access-approver"
              testId="system-access-approver-tag"
              tip={t(
                '授权给操作员时，这位成员同时成为这个系统上所有动作的审批者，能批准或驳回其他成员的写操作；所有者本来就能审批一切。',
                'A grant to an operator also makes them an approver of every action on this system: they can approve or reject other members’ writes. Owners can approve everything anyway.',
              )}
            >
              {t('也是审批者', 'Also an approver')}
            </InfoLabel>
          ) : null}
        </span>
      ),
    },
    {
      id: 'reachability',
      header: t('现在能不能用', 'Usable now'),
      cell: (row) => (
        <MemberReachability
          http={http}
          readiness={members.byPrincipal.get(row.principalId)}
          pending={members.loading && !members.byPrincipal.has(row.principalId)}
          gateId={gate.gateId}
          health={health}
          refusal={refusal}
          isSelf={row.principalId === selfPrincipalId}
        />
      ),
    },
    {
      id: 'granted',
      header: t('授权人 · 日期', 'Granted by · on'),
      headerClassName: 'access-granted-head',
      cell: (row) => (
        <span className="access-granted">
          <span>
            {row.grantedByName ?? (
              <RefChip kind="principal" id={row.grantedBy} http={http} size="s" />
            )}
          </span>
          <time className="text-3" title={formatDateTime(row.createdAt)} data-volatile="">
            {formatRelative(row.createdAt, t)}
          </time>
        </span>
      ),
    },
  ];
  return (
    <>
      <DataTable
        frame="none"
        ariaLabel={t(`${gate.name} 的授权，按成员`, `Grants on ${gate.name}, by member`)}
        columns={columns}
        data={rows}
        getRowId={(row) => row.grantId}
        testId="system-access-list"
        rowTestId={() => 'system-access-row'}
        rowDataAttrs={(row) => ({ 'data-principal-id': row.principalId })}
        rowActions={canManage ? (row) => <RevokeGrant row={row} onRevoke={onRevoke} /> : undefined}
      />
      {unread > 0 ? (
        <Notice tone="warn" testId="system-access-members-unread">
          <span className="row-wrap">
            {t(
              `有 ${unread} 位成员现在能不能用没读到，不等于用不了。`,
              `Could not read whether ${plural(unread, 'member')} can use it now; that does not mean they cannot.`,
            )}
            <Button variant="secondary" size="s" onClick={members.retry}>
              {t('重试', 'Retry')}
            </Button>
          </span>
        </Notice>
      ) : null}
    </>
  );
}

function isApprover(row: SystemAccessGranteeRow): boolean {
  return row.principalRole !== undefined && gateGrantMakesApprover(row.principalRole);
}

function RevokeGrant({
  row,
  onRevoke,
}: {
  readonly row: SystemAccessGranteeRow;
  readonly onRevoke: (grantId: string) => Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={setOpen}
      anchor={
        <Button
          variant="ghost"
          size="s"
          onClick={() => setOpen(true)}
          aria-label={t(
            `撤销 ${row.principalName ?? row.principalId} 的授权`,
            `Revoke ${row.principalName ?? row.principalId}’s grant`,
          )}
          data-testid={`gatekeeper-revoke-${row.grantId}`}
        >
          {t('撤销…', 'Revoke…')}
        </Button>
      }
      title={t('撤销授权', 'Revoke this grant')}
      target={row.principalName}
      description={
        isApprover(row)
          ? t(
              '该成员将不能再经 Worker 对这个系统执行写操作，也不再是这个门上动作的审批者；只读操作不需要授权，不受影响。',
              'This member will no longer be able to act on this system through a Worker, and is no longer an approver of actions on this gate; read operations need no grant and are unaffected.',
            )
          : t(
              '该成员将不能再经 Worker 对这个系统执行写操作；只读操作不需要授权，不受影响。',
              'This member will no longer be able to act on this system through a Worker; read operations need no grant and are unaffected.',
            )
      }
      danger
      confirmLabel={t('撤销', 'Revoke')}
      onConfirm={() => onRevoke(row.grantId)}
      testId={`gatekeeper-revoke-confirm-${row.grantId}`}
    />
  );
}

function GrantsByAction({
  gate,
  refusedOperations,
  directory,
  operations,
  onRetryOperations,
}: SystemAccessGrantsProps) {
  const t = useT();
  if (operations.status === 'loading') {
    return (
      <SkeletonRows
        count={3}
        label={t('正在加载动作…', 'Loading actions')}
        testId="system-access-actions-loading"
      />
    );
  }
  if (operations.status === 'error') {
    return (
      <ErrorBanner
        error={operations.error}
        title={t('没能读取这个系统的动作', 'Could not read this system’s actions')}
        onRetry={onRetryOperations}
        testId="system-access-actions-error"
      />
    );
  }
  // Writes first: they are what a grant is about.
  const rows = operations.data
    .filter((op) => op.gatekeeperId === gate.gateId && op.status === 'published')
    .sort((a, b) =>
      a.mode === b.mode ? a.name.localeCompare(b.name) : a.mode === 'execute' ? -1 : 1,
    );
  if (rows.length === 0) {
    return (
      <EmptyState
        variant="inline"
        title={t('还没有已发布的动作', 'No published action yet')}
        body={t(
          '清单里的动作发布后，才能被请求。',
          'Actions in the manifest can be requested once they are published.',
        )}
        testId="system-access-actions-empty"
      />
    );
  }
  const columns: DataTableColumn<OperationSummaryWire>[] = [
    {
      id: 'operation',
      header: t('动作', 'Action'),
      priority: 'primary',
      cell: (op) => (
        <RouteLink href={hrefs.catalog('operations', operationKey(op))}>
          <span className="wrap-anywhere" title={actionKindRaw(op.name)}>
            {actionKindTagText(op.name)}
          </span>
        </RouteLink>
      ),
    },
    {
      id: 'mode',
      header: t('类别', 'Kind'),
      priority: 'high',
      cell: (op) => <StatusChip machine="operationMode" status={op.mode} size="s" />,
    },
    {
      id: 'blast',
      header: t('影响范围', 'Blast radius'),
      cell: (op) => <StatusChip machine="blastRadius" status={op.blastRadius} size="s" />,
    },
    {
      id: 'who',
      header: t('谁能请求', 'Who may request it'),
      cell: (op) => (
        <span className="access-who">
          {whoMayRequest(op, gate, refusedOperations, directory, t)}
        </span>
      ),
    },
  ];
  return (
    <DataTable
      frame="none"
      ariaLabel={t(`${gate.name} 的授权，按动作`, `Grants on ${gate.name}, by action`)}
      columns={columns}
      data={rows}
      getRowId={(op) => op.name}
      testId="system-access-actions"
      rowTestId={() => 'system-access-action-row'}
      rowDataAttrs={(op) => ({ 'data-operation': op.name })}
    />
  );
}

/** One action's 「谁能请求」. What refuses every caller comes first: no grant changes it. */
function whoMayRequest(
  op: OperationSummaryWire,
  gate: ExecutionReadinessGateWire,
  refusedOperations: readonly string[] | undefined,
  directory: SystemAccessDirectory,
  t: Translate,
): string {
  if (gate.reason === 'suspended_by_platform') {
    return t('平台暂停了这个系统，谁都请求不了', 'The platform suspended this system; no one can');
  }
  if (gate.disabledOperations.includes(op.name)) {
    return t('平台停用了它，谁都请求不了', 'The platform disabled it; no one can request it');
  }
  if (gate.definitionMismatch.some((entry) => entry.operation === op.name)) {
    return t('门现在拒绝它，谁都调用不了', 'The gate refuses it now; no one can call it');
  }
  if (refusedOperations?.includes(op.name)) {
    return t(
      '门自己的配置不放行它，谁都调用不了',
      'The gate’s own configuration refuses it; no one can call it',
    );
  }
  if (op.mode === 'observe') return t('成员都可以，不需要授权', 'Every member; no grant needed');
  switch (directory.status) {
    case 'self':
      return gate.granted
        ? t('你有授权', 'You are granted')
        : t('你没有授权', 'You are not granted');
    case 'loading':
      return t('正在加载…', 'Loading…');
    case 'error':
      return t('没读到授权', 'Grants could not be read');
    case 'ready': {
      const names = directory.rows.map((row) => row.principalName ?? row.principalId.slice(0, 8));
      if (names.length === 0) return t('还没有人被授权', 'No one is granted yet');
      const shown = names.slice(0, 3);
      return names.length > shown.length
        ? t(
            `${shown.join('、')} 等 ${names.length} 人`,
            `${shown.join(', ')} and ${names.length - shown.length} more`,
          )
        : t(shown.join('、'), shown.join(', '));
    }
  }
}
