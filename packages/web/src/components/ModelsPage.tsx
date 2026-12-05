import {
  ATTACHMENT_STORAGE_QUOTA_KEY,
  type PolicyWire,
  type QuotaListEntryWire,
} from '@nexttime/shared';
import { useState } from 'react';
import { useCapability, useCapabilityList } from '../hooks/useCapability.js';
import { useRoleCan } from '../hooks/useRoleCan.js';
import type { AgentPolicy } from '../lib/agent-profile.js';
import { formatFileSize } from '../lib/attachments.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { isForbiddenError } from '../lib/errors.js';
import { actionKindRaw, formatDateTime, formatRelative } from '../lib/format.js';
import type { ModelRow, SkillRow } from '../lib/governance.js';
import { type Translate, useT } from '../lib/i18n.js';
import { breadcrumbFor } from '../lib/nav.js';
import { QUOTA_KEY_INFO, type QuotaKey } from '../lib/quotas.js';
import { capabilityHolders } from '../lib/role-holders.js';
import { AgentPolicyForm } from './AgentPolicyForm.js';
import { ModelsTable } from './ModelsTable.js';
import { nameOf, useGatekeeperDirectory } from './approvals/useDirectoryNames.js';
import { PolicyEditSheet, suspendedText } from './governance/PolicyEditSheet.js';
import { QuotaEditSheet } from './governance/QuotaEditSheet.js';
import { Button } from './kit/button.js';
import { DataTable, type DataTableColumn } from './kit/data-table.js';
import { PageHeader } from './kit/page-header.js';
import { RefChip } from './kit/ref-chip.js';
import { DashboardCard } from './kit/section.js';
import { ModelScopeChain } from './models/ModelScopeChain.js';
import { EmptyState } from './ui/EmptyState.js';
import { ErrorBanner } from './ui/ErrorBanner.js';
import { Notice } from './ui/Notice.js';
import { SkeletonRows } from './ui/Skeleton.js';
import { StatusChip } from './ui/StatusChip.js';
import { useToast } from './ui/Toast.js';

/** An unknown key (a future I18 axis this console build predates) falls back to the raw key so
 *  nothing is hidden. */
function quotaLabel(key: string, t: Translate): string {
  const info = QUOTA_KEY_INFO[key as QuotaKey];
  return info ? t(info.zh, info.en) : key;
}

function quotaValue(row: QuotaListEntryWire, t: Translate): string {
  if (row.value === null) return t('不限', 'unlimited');
  // C-005: a size reads as one (2.0 GB), not as a count of bytes.
  if (row.key === ATTACHMENT_STORAGE_QUOTA_KEY) return formatFileSize(row.value);
  const unit = QUOTA_KEY_INFO[row.key as QuotaKey]?.unit ?? '';
  return unit ? `${row.value} ${unit}` : String(row.value);
}

/** S8 W1-A4 (audit S3, "配额 808" — the Quotas table overflows horizontally at 768); S8 W1-A10
 *  turned this from a module-level array into a `t`-taking factory (i18n remainder) — every cell
 *  is still pure display, no row-level callback or component-state closure to capture beyond `t`.
 *  `key` is the row's own primary key ("配额 Quota", not a human name), so it is `primary`; the
 *  effective value reads as the row's "status" here. */
function quotaColumns(
  t: Translate,
  options: {
    readonly canManage: boolean;
    readonly onEdit: (row: QuotaListEntryWire) => void;
    readonly http: CapabilityCaller;
  },
): readonly DataTableColumn<QuotaListEntryWire>[] {
  return [
    {
      id: 'key',
      header: t('配额', 'Quota'),
      priority: 'primary',
      cell: (row) => (
        <>
          <div>{quotaLabel(row.key, t)}</div>
          <div className="mono text-3 text-small">{row.key}</div>
        </>
      ),
    },
    {
      id: 'value',
      header: t('生效值', 'Effective value'),
      priority: 'high',
      cellClassName: 'mono',
      cell: (row) => <span data-testid="quota-value">{quotaValue(row, t)}</span>,
    },
    {
      id: 'source',
      header: t('来源', 'Source'),
      cell: (row) => (
        <span className="tag" data-testid="quota-source">
          {row.isDefault ? t('默认', 'default') : t('工作区覆盖', 'override')}
        </span>
      ),
    },
    {
      id: 'updatedBy',
      header: t('设置人', 'Set by'),
      // Legacy 313 sweep: who set it, by name (self-resolving), never a bare id.
      cell: (row) =>
        row.updatedBy ? (
          <RefChip kind="principal" id={row.updatedBy} http={options.http} size="s" />
        ) : (
          '—'
        ),
    },
    {
      id: 'updatedAt',
      header: t('更新', 'Updated'),
      cell: (row) =>
        row.updatedAt ? (
          <time title={formatDateTime(row.updatedAt)}>{formatRelative(row.updatedAt, t)}</time>
        ) : (
          '—'
        ),
    },
    ...(options.canManage
      ? [
          {
            id: 'actions',
            header: t('操作', 'Actions'),
            priority: 'high' as const,
            cell: (row: QuotaListEntryWire) => (
              <Button
                variant="secondary"
                size="s"
                onClick={() => options.onEdit(row)}
                data-testid={`quota-edit-${row.key}`}
              >
                {t('编辑', 'Edit')}
              </Button>
            ),
          },
        ]
      : []),
  ];
}

/** S8 W1-A4 (audit S3, same page as `quotaColumns`); S8 W1-A10 turned this into a `t`-taking
 *  factory too. `actionKindTag` is the row's own identity (§1 wire vocabulary — "actionKind" is
 *  only the `{tag,label}` display object, this is the bare tag), so it is `primary`; `blastRadius`
 *  reads as the row's "status". */
function policyColumns(
  t: Translate,
  options: {
    readonly canManage: boolean;
    readonly onEdit: (row: PolicyWire) => void;
    readonly gateNames: ReadonlyMap<string, string>;
    readonly http: CapabilityCaller;
  },
): readonly DataTableColumn<PolicyWire>[] {
  return [
    {
      id: 'actionKind',
      header: t('动作种类', 'Action kind'),
      priority: 'primary',
      cellClassName: 'mono',
      cell: (policy) => (
        <span data-testid="policy-action-kind">{actionKindRaw(policy.actionKindTag)}</span>
      ),
    },
    {
      // R-20 / D-15: a rule is either for one gate's action kind ("Always allow" writes only
      // these) or for the name on every gate — which can only require approval.
      id: 'gate',
      header: t('适用范围', 'Applies to'),
      priority: 'high',
      cell: (policy) =>
        policy.gatekeeperId === null ? (
          <span className="text-3" data-testid="policy-scope">
            {t('所有门（只能收紧）', 'Every gate (tighten only)')}
          </span>
        ) : (
          <RefChip
            kind="gatekeeper"
            id={policy.gatekeeperId}
            name={nameOf(options.gateNames, policy.gatekeeperId)}
            size="s"
            testId="policy-scope"
          />
        ),
    },
    {
      id: 'blastRadius',
      header: t('影响', 'Blast radius'),
      priority: 'high',
      cell: (policy) =>
        policy.blastRadius ? (
          <StatusChip machine="blastRadius" status={policy.blastRadius} size="s" />
        ) : (
          <span className="text-3">{t('任意', 'any')}</span>
        ),
    },
    {
      // Legacy 218: an "always allow" covers the definition it was given for; one given for an
      // earlier version (or written before that was recorded) is suspended until reconfirmed.
      id: 'autoApprove',
      header: t('自动批准', 'Auto-approve'),
      cell: (policy) => {
        if (policy.autoApprove && policy.autoApproveConsent !== 'current') {
          return (
            <span
              className="chip chip-s chip-warn"
              title={suspendedText(policy, t)}
              data-testid="policy-auto-approve"
              data-consent={policy.autoApproveConsent}
            >
              {isOrphaned(policy)
                ? t('已暂停 · 已不再发布', 'suspended · no longer published')
                : policy.autoApproveConsent === 'not_recorded'
                  ? t('已暂停 · 待确认版本', 'suspended · version unconfirmed')
                  : t('已暂停 · 定义已变', 'suspended · definition changed')}
            </span>
          );
        }
        return (
          <span
            className={`chip chip-s ${policy.autoApprove ? 'chip-ok' : 'chip-warn'}`}
            title={
              policy.autoApprove && policy.operationVersion !== null
                ? t(
                    `对门上发布的 v${policy.operationVersion} 自动批准`,
                    `Auto-approves v${policy.operationVersion} as published on the gate`,
                  )
                : undefined
            }
            data-testid="policy-auto-approve"
            data-consent={policy.autoApproveConsent}
          >
            {policy.autoApprove
              ? policy.operationVersion !== null
                ? t(`自动批准 · v${policy.operationVersion}`, `auto · v${policy.operationVersion}`)
                : t('自动批准', 'auto')
              : t('需审批', 'requires approval')}
          </span>
        );
      },
    },
    {
      id: 'requesterCanApprove',
      header: t('申请人可自批', 'Requester may approve'),
      cell: (policy) =>
        policy.requesterCanApprove === null
          ? '—'
          : policy.requesterCanApprove
            ? t('是', 'yes')
            : t('否', 'no'),
    },
    {
      id: 'setBy',
      header: t('设置人', 'Set by'),
      cell: (policy) => <RefChip kind="principal" id={policy.setBy} http={options.http} size="s" />,
    },
    {
      id: 'updatedAt',
      header: t('更新', 'Updated'),
      cell: (policy) => (
        <time title={formatDateTime(policy.updatedAt)}>{formatRelative(policy.updatedAt, t)}</time>
      ),
    },
    ...(options.canManage
      ? [
          {
            id: 'actions',
            header: t('操作', 'Actions'),
            priority: 'high' as const,
            cell: (policy: PolicyWire) => (
              <Button
                variant={isSuspended(policy) && !isOrphaned(policy) ? 'primary' : 'secondary'}
                size="s"
                onClick={() => options.onEdit(policy)}
                data-testid={`policy-edit-${policy.id}`}
              >
                {isOrphaned(policy)
                  ? t('停用', 'Turn off')
                  : isSuspended(policy)
                    ? t('重新确认', 'Reconfirm')
                    : t('编辑', 'Edit')}
              </Button>
            ),
          },
        ]
      : []),
  ];
}

/** Legacy 218: an "always allow" given for another definition (or none on record). */
function isSuspended(policy: PolicyWire): boolean {
  return policy.autoApprove && policy.autoApproveConsent !== 'current';
}

/** Review #501 on #592 (P2-2): suspended, and the gate no longer publishes the Operation at all —
 *  nothing to reconfirm, only to turn off. */
function isOrphaned(policy: PolicyWire): boolean {
  return (
    isSuspended(policy) && policy.gatekeeperId !== null && policy.publishedOperationVersion === null
  );
}

/** Legacy 218: how many "always allow" rules are suspended because the definition they were
 *  given for is no longer the one published (or was never recorded), and who can reconfirm them. */
function SuspendedPoliciesNotice({
  items,
  canReconfirm,
}: {
  readonly items: readonly PolicyWire[];
  readonly canReconfirm: boolean;
}) {
  const t = useT();
  const suspended = items.filter(isSuspended);
  const orphaned = suspended.filter(isOrphaned).length;
  const count = suspended.length - orphaned;
  if (suspended.length === 0) return null;
  return (
    <Notice tone="warn" testId="policies-suspended">
      {count > 0
        ? canReconfirm
          ? t(
              `有 ${count} 条「始终允许」已暂停：它们允许的版本已不是门上现在发布的版本，相关请求重新走审批。看过新版本后，点该行的「重新确认」。`,
              `${count} “Always allow” rule(s) are suspended: the version they allow is no longer the one the gate publishes, so those requests go back through approval. Once you have looked at the new version, use “Reconfirm” on the row.`,
            )
          : t(
              `有 ${count} 条「始终允许」已暂停：它们允许的版本已不是门上现在发布的版本，相关请求重新走审批。需要工作区所有者重新确认；在那个门上有审批权的人，批准新版本的请求时也可以再选「始终允许」。`,
              `${count} “Always allow” rule(s) are suspended: the version they allow is no longer the one the gate publishes, so those requests go back through approval. The workspace owner can reconfirm them; whoever may approve on that gate can also choose “Always allow” again when approving a request under the new version.`,
            )
        : null}
      {count > 0 && orphaned > 0 ? ' ' : null}
      {orphaned > 0
        ? canReconfirm
          ? t(
              `有 ${orphaned} 条「始终允许」对应的 Operation 已不再发布，无法重新确认：点该行的「停用」，把它改为要求审批。`,
              `${orphaned} “Always allow” rule(s) name an Operation that is no longer published, so they cannot be reconfirmed: use “Turn off” on the row to make them require approval.`,
            )
          : t(
              `有 ${orphaned} 条「始终允许」对应的 Operation 已不再发布，已失效；工作区所有者可以停用它们。`,
              `${orphaned} “Always allow” rule(s) name an Operation that is no longer published and no longer apply; the workspace owner can turn them off.`,
            )
        : null}
    </Notice>
  );
}

export interface ModelsPageProps {
  readonly http: CapabilityCaller;
}

/**
 * components/ModelsPage: 模型与配额 Models & Quotas (`/govern/models`, S3.11's "目录" group —
 * `list_models` is `minRole: 'member'` per the design doc's own minRole table, S3.11 background
 * note — visible to every signed-in principal; `list_quotas`/`list_policies` sit in the
 * "审批与配额查看"/"成员/授权/策略" groups (operator/owner) so their sections degrade to a 403
 * explanation independently of the models table above them).
 *
 * S3.13 deliverable 2: the AgentPolicy editor sits between the (still read-only) Models table and
 * the pre-existing Quotas/Policies tables — it is the workspace-wide ceiling every `/me/agent`
 * AgentProfile is narrowed against, so it reads naturally right after the model allow-list it
 * itself narrows. `get_agent_policy` is `member`-readable (every signed-in principal can *see* the
 * policy), but only an owner gets the editable form (`AgentPolicyForm`, `set_agent_policy` is
 * owner-only) — everyone else sees a read-only summary instead of a form that can only 403 on
 * submit. B6: the S3.11 / S3.13 "该能力尚未上线" branches are gone — every capability this page
 * reads has shipped, so a `not_found` is an ordinary error.
 *
 * C29 (S6-B, console-completion-plan.md §2b / §5.4): `list_quotas` and `list_policies` do have
 * public row structures — `QuotaListEntryWireSchema` / `PolicyWireSchema` in `@nexttime/shared`
 * wire/governance.ts, `.strict()`, enforced on the kernel by `KERNEL_VALIDATE_RESULTS=1` — so
 * the two sections render real columns (quota: key / effective value / default-or-override /
 * who / when; policy: action kind tag / blast radius / auto-approve / requester-can-approve /
 * set by / when) instead of the pre-S6 key/value table and redacted JSON dump. The models table
 * above stays the read-only projection of the platform catalog (`#/platform/models` is where
 * providers are managed; the workspace only picks from it, "只选不配").
 */
export function ModelsPage({ http }: ModelsPageProps) {
  const t = useT();
  const toast = useToast();
  const can = useRoleCan(http);
  // Legacy 246 e: each edit control asks for its own capability — never "is the owner", so a role
  // the registry lets write one of them gets that control, and none it may not use.
  const canSetAgentPolicy = can('set_agent_policy') === true;
  const canSetQuota = can('set_quota') === true;
  const canSetPolicy = can('set_policy') === true;

  const models = useCapabilityList<ModelRow>(http, 'list_models');
  // A picker inside AgentPolicyForm, not a browsable list — autoLoadAll (S8 W1-C #243 made
  // list_skills keyset-paginated; a missing Skill past page one would be a correctness bug here).
  const skills = useCapabilityList<SkillRow>(http, 'list_skills', {}, { autoLoadAll: true });
  // G7 (closing wave C6): the shared directory (`useDirectoryNames.tsx`) — was its own
  // `useCapabilityList<GatekeeperListRow>(http, 'list_gatekeepers')`.
  const gatekeepers = useGatekeeperDirectory(http);
  const agentPolicy = useCapability<AgentPolicy>(http, 'get_agent_policy');
  // Operator/owner reads, held until the role is known: a role that may not make them is neither
  // asked nor shown the section.
  const quotas = useCapabilityList<QuotaListEntryWire>(http, 'list_quotas', undefined, {
    enabled: can('list_quotas') === true,
  });
  const policies = useCapabilityList<PolicyWire>(http, 'list_policies', undefined, {
    enabled: can('list_policies') === true,
  });

  // S8 W4 item 1 (leftover 12 界面缺口 "set_policy/set_quota — 模型页只读，owner 改不了"): both
  // `set_policy`/`set_quota` are owner-only, same gate `AgentPolicyForm` above already uses.
  const [policyEditor, setPolicyEditor] = useState<
    { readonly kind: 'new' } | { readonly kind: 'edit'; readonly row: PolicyWire } | null
  >(null);
  const [quotaEditor, setQuotaEditor] = useState<QuotaListEntryWire | null>(null);

  function handlePolicySaved(saved: PolicyWire): void {
    policies.mutate((data) => {
      const exists = data.items.some((row) => row.id === saved.id);
      return {
        ...data,
        items: exists
          ? data.items.map((row) => (row.id === saved.id ? saved : row))
          : [saved, ...data.items],
      };
    });
    toast.push({ tone: 'ok', title: t('策略已保存', 'Policy saved') });
  }

  function handleQuotaSaved(saved: QuotaListEntryWire): void {
    quotas.mutate((data) => ({
      ...data,
      items: data.items.map((row) => (row.key === saved.key ? saved : row)),
    }));
    toast.push({ tone: 'ok', title: t('配额已保存', 'Quota saved') });
  }

  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('models', t)}
        title={t('模型与配额', 'Models & Quotas')}
        description={t(
          '模型清单、工作区策略、配额与策略规则。',
          'Models, the workspace policy, quotas, and policy rules.',
        )}
      />
      {/* Batch 5 (refactor plan §4.5): which models a person can use, and who decides. */}
      <ModelScopeChain />

      <DashboardCard title={t('模型', 'Models')}>
        {models.state.status === 'loading' ? (
          <SkeletonRows count={3} label="Loading models" testId="models-loading" />
        ) : models.state.status === 'error' ? (
          <ErrorBanner
            error={models.state.error}
            title={t('无法加载模型清单', 'Could not load models')}
            onRetry={() => void models.reload()}
            testId="models-error"
          />
        ) : (
          <ModelsTable models={models.state.data.items} />
        )}
      </DashboardCard>

      <DashboardCard title={t('工作区策略', 'Workspace policy')}>
        {agentPolicy.state.status === 'loading' ? (
          <SkeletonRows
            count={3}
            label={t('正在加载工作区策略…', 'Loading workspace policy')}
            testId="agent-policy-loading"
          />
        ) : agentPolicy.state.status === 'error' ? (
          isForbiddenError(agentPolicy.state.error) ? (
            <EmptyState
              icon="shield"
              title={t('读不到工作区策略', 'Cannot read the workspace policy')}
              testId="agent-policy-forbidden"
            />
          ) : (
            <ErrorBanner
              error={agentPolicy.state.error}
              title={t('无法加载工作区策略', 'Could not load the workspace policy')}
              onRetry={() => void agentPolicy.reload()}
              testId="agent-policy-error"
            />
          )
        ) : canSetAgentPolicy ? (
          <AgentPolicyForm
            http={http}
            policy={agentPolicy.state.data}
            models={models.state.status === 'ready' ? models.state.data.items : []}
            skills={skills.state.status === 'ready' ? skills.state.data.items : []}
            gatekeepers={gatekeepers.rows ?? []}
            onSaved={(saved) => {
              agentPolicy.mutate(() => saved);
              toast.push({ tone: 'ok', title: t('策略已保存', 'Policy saved') });
            }}
          />
        ) : (
          <div className="stack-s" data-testid="agent-policy-readonly">
            <Notice testId="agent-policy-owner-only">
              {t(
                `修改这份策略需要${capabilityHolders('set_agent_policy', t, 'or')}的权限。`,
                `Only ${capabilityHolders('set_agent_policy', t, 'or')} can edit this policy.`,
              )}
            </Notice>
            <dl className="definition-list">
              <dt>{t('默认模型', 'Default model')}</dt>
              <dd className={agentPolicy.state.data.defaultModel ? 'mono' : undefined}>
                {agentPolicy.state.data.defaultModel ?? t('未设置', 'Not set')}
              </dd>
              <dt>{t('成员可编辑自己的配置', 'Member can edit own profile')}</dt>
              <dd>
                {agentPolicy.state.data.memberCanEditProfile ? t('是', 'Yes') : t('否', 'No')}
              </dd>
              <dt>{t('提示词附加字数上限', 'Prompt addendum character limit')}</dt>
              <dd>{agentPolicy.state.data.maxPromptAddendumChars}</dd>
              <dt>
                {t('允许成员自动批准低影响', 'Allow members to auto-approve low-impact actions')}
              </dt>
              <dd>
                {agentPolicy.state.data.allowMemberAutoApproveLow ? t('是', 'Yes') : t('否', 'No')}
              </dd>
            </dl>
          </div>
        )}
      </DashboardCard>

      {can('list_quotas') !== false ? (
        <DashboardCard title={t('配额', 'Quotas')}>
          {quotas.state.status === 'loading' ? (
            <SkeletonRows count={2} label="Loading quotas" testId="quotas-loading" />
          ) : quotas.state.status === 'error' ? (
            isForbiddenError(quotas.state.error) ? (
              <EmptyState
                icon="shield"
                title={t('需要所有者或操作员权限', 'Requires the owner or operator role')}
                body={t(
                  '配额列表只对工作区所有者和操作员可见。',
                  'The quota list is visible only to the workspace owner and operators.',
                )}
                testId="quotas-forbidden"
              />
            ) : (
              <ErrorBanner
                error={quotas.state.error}
                title={t('无法加载配额', 'Could not load quotas')}
                onRetry={() => void quotas.reload()}
                testId="quotas-error"
              />
            )
          ) : quotas.state.data.items.length === 0 ? (
            <EmptyState
              icon="cpu"
              title={t('还没有配额设置', 'No quotas set')}
              testId="quotas-empty"
            />
          ) : (
            <DataTable
              columns={quotaColumns(t, { canManage: canSetQuota, onEdit: setQuotaEditor, http })}
              data={quotas.state.data.items}
              getRowId={(row) => row.key}
              ariaLabel="Quotas"
              testId="quotas-table"
              rowTestId={(row) => `quota-row-${row.key}`}
            />
          )}
        </DashboardCard>
      ) : null}

      {can('list_policies') !== false ? (
        <DashboardCard
          title={t('策略', 'Policies')}
          actions={
            canSetPolicy ? (
              // A card's own action: secondary — the page's one primary is the workspace policy's
              // 保存策略 (visual spec V7; the #1678 review's kit-aware check found two).
              <Button
                variant="secondary"
                size="s"
                onClick={() => setPolicyEditor({ kind: 'new' })}
                data-testid="policy-new"
              >
                {t('新增策略', 'New policy')}
              </Button>
            ) : undefined
          }
        >
          {policies.state.status === 'loading' ? (
            <SkeletonRows count={2} label="Loading policies" testId="policies-loading" />
          ) : policies.state.status === 'error' ? (
            isForbiddenError(policies.state.error) ? (
              <EmptyState
                icon="shield"
                title={t('需要所有者或操作员权限', 'Requires the owner or operator role')}
                body={t(
                  '策略列表只对工作区所有者和操作员可见。',
                  'The policy list is visible only to the workspace owner and operators.',
                )}
                testId="policies-forbidden"
              />
            ) : (
              <ErrorBanner
                error={policies.state.error}
                title={t('无法加载策略', 'Could not load policies')}
                onRetry={() => void policies.reload()}
                testId="policies-error"
              />
            )
          ) : policies.state.data.items.length === 0 ? (
            <EmptyState
              icon="cpu"
              title={t('还没有策略规则', 'No policy rules set')}
              testId="policies-empty"
            />
          ) : (
            <>
              <SuspendedPoliciesNotice
                items={policies.state.data.items}
                canReconfirm={canSetPolicy}
              />
              <DataTable
                columns={policyColumns(t, {
                  canManage: canSetPolicy,
                  onEdit: (row) => setPolicyEditor({ kind: 'edit', row }),
                  gateNames: gatekeepers.names,
                  http,
                })}
                data={policies.state.data.items}
                getRowId={(policy) => policy.id}
                ariaLabel="Policies"
                testId="policies-table"
                rowTestId={(policy) => `policy-row-${policy.id}`}
                rowDataAttrs={(policy) => ({ 'data-policy-id': policy.id })}
              />
            </>
          )}
        </DashboardCard>
      ) : null}

      {/* Mounted only while a target is chosen (never kept around with `open=false`) — a fresh
       *  instance per edit means each one's `useState(editing/row)` initializer runs against the
       *  right data, instead of whatever was current the one time an always-mounted instance
       *  would have first initialized. */}
      {canSetPolicy && policyEditor !== null ? (
        <PolicyEditSheet
          http={http}
          open
          onOpenChange={(open) => !open && setPolicyEditor(null)}
          editing={policyEditor.kind === 'edit' ? policyEditor.row : undefined}
          gatekeepers={gatekeepers.rows ?? []}
          onSaved={handlePolicySaved}
        />
      ) : null}

      {canSetQuota && quotaEditor !== null ? (
        <QuotaEditSheet
          http={http}
          open
          onOpenChange={(open) => !open && setQuotaEditor(null)}
          row={quotaEditor}
          onSaved={handleQuotaSaved}
        />
      ) : null}
    </div>
  );
}
