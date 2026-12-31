import type { OperationSummaryWire, PolicyWire } from '@nexttime/shared';
import { useRef, useState } from 'react';
import type { CapabilityListResult } from '../../hooks/useCapability.js';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { isForbiddenError } from '../../lib/errors.js';
import { actionKindTagText, shortId } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import { sameNameIds, withSameNameId } from '../../lib/same-name.js';
import { type GatekeeperDirectory, nameOf } from '../approvals/useDirectoryNames.js';
import { Button } from '../kit/button.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { FilterBar, FilterSearch, FilterSelect } from '../kit/filter-bar.js';
import { Icon } from '../kit/icon.js';
import { InfoLabel, WithInfoTip } from '../kit/info-tip.js';
import { Notice } from '../kit/notice.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { AlwaysAllowList } from './AlwaysAllowList.js';
import { ChangedBy, SystemName } from './PlainNames.js';
import { PolicyEditSheet, suspendedText } from './PolicyEditSheet.js';
import { RecentChange } from './RecentChange.js';
import {
  type ActionDescriptions,
  RuleAction,
  actionDescriptions,
  publishedImpact,
} from './RuleAction.js';
import {
  type PolicyHandling,
  isOrphaned,
  isSuspended,
  lastChanged,
  policyHandling,
} from './policy-rules.js';

const ALL = 'all';
/** The 系统 filter's value for the rules that name no one system. */
const EVERY_SYSTEM = 'every_system';

export interface PoliciesTabProps {
  readonly http: CapabilityCaller;
  readonly policies: CapabilityListResult<PolicyWire>;
  readonly gatekeepers: GatekeeperDirectory;
  readonly onSaved: (policy: PolicyWire) => void;
}

/**
 * components/governance/PoliciesTab: 模型与配额 · 审批策略 (console redesign batch 9b, design
 * 7cf6e227 §01 and §03) — which actions wait for a person. The rules in one table with a search
 * and two filters, each edited in a drawer (`PolicyEditSheet`, unchanged in what it decides); under
 * it every 「总是允许」 with 「收回…」; at the end, the last change. An operator reads all of it and
 * is offered none of the edits (D9), without a line saying so.
 */
export function PoliciesTab({ http, policies, gatekeepers, onSaved }: PoliciesTabProps) {
  const t = useT();
  const can = useRoleCan(http);
  const canSet = can('set_policy') === true;
  const [editor, setEditor] = useState<
    { readonly kind: 'new' } | { readonly kind: 'edit'; readonly row: PolicyWire } | null
  >(null);
  // What each action does, in its system's own words. The rules read well enough without it, so a
  // failed read takes nothing away.
  const operations = useCapabilityList<OperationSummaryWire>(
    http,
    'list_operations',
    {},
    { autoLoadAll: true },
  );
  const published = operations.state.status === 'ready' ? operations.state.data.items : undefined;
  const describe = actionDescriptions(published);

  const state = policies.state;
  const newRule = canSet ? (
    <Button variant="primary" onClick={() => setEditor({ kind: 'new' })} data-testid="policy-new">
      <Icon name="plus" size="s" />
      {t('新增规则', 'New rule')}
    </Button>
  ) : null;

  return (
    <div className="models-tab" data-testid="policies-tab">
      <Notice icon={<Icon name="info" />} testId="policies-how">
        {t(
          <>
            {'没有规则的动作'}
            <strong>{'都要逐次审批'}</strong>
            {
              '（系统标明可以自动批准的低影响动作除外，「智能体策略」或个人可以关掉）。针对某个系统的规则优先于针对所有系统的：前者可以放宽为「总是允许」，后者只能要求审批。高影响动作不能设为「总是允许」。'
            }
          </>,
          <>
            {'An action with no rule '}
            <strong>{'needs approval every time'}</strong>
            {
              ' (except a low-impact one its system marks as safe to auto-approve, which the agent policy or a person can turn off). A rule for one system comes before a rule for every system: the first may loosen to “Always allow”, the second can only require approval. A high-impact action can never be always allowed.'
            }
          </>,
        )}
      </Notice>

      {state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载审批规则…', 'Loading approval rules')}
          testId="policies-loading"
        />
      ) : state.status === 'error' ? (
        isForbiddenError(state.error) ? (
          <EmptyState
            icon={<Icon name="shield" size="l" />}
            title={t('需要所有者或操作员权限', 'Requires the owner or operator role')}
            body={t(
              '审批规则只对工作区所有者和操作员可见。',
              'Approval rules are visible only to the workspace owner and operators.',
            )}
            testId="policies-forbidden"
          />
        ) : (
          <ErrorBanner
            error={state.error}
            title={t('无法加载审批规则', 'Could not load approval rules')}
            onRetry={() => void policies.reload()}
            testId="policies-error"
          />
        )
      ) : state.data.items.length === 0 ? (
        <EmptyState
          icon={<Icon name="shield" size="l" />}
          title={t('还没有审批规则', 'No approval rules yet')}
          body={t(
            '现在按上面的默认办法处理。要单独放宽或收紧某个动作时，新增一条规则。',
            'Every action follows the default above. Add a rule to loosen or tighten one of them.',
          )}
          action={newRule ?? undefined}
          testId="policies-empty"
        />
      ) : (
        <>
          <SuspendedPoliciesNotice items={state.data.items} canReconfirm={canSet} />
          <PolicyRules
            http={http}
            items={state.data.items}
            gatekeepers={gatekeepers}
            describe={describe}
            action={newRule}
            onEdit={canSet ? (row) => setEditor({ kind: 'edit', row }) : undefined}
          />
          <AlwaysAllowList
            http={http}
            policies={state.data.items}
            gatekeepers={gatekeepers}
            describe={describe}
            impactNow={publishedImpact(published)}
            onSaved={onSaved}
          />
          <LastRuleChange http={http} items={state.data.items} />
        </>
      )}

      {/* Mounted only while a rule is chosen: a fresh instance per edit, so its fields start from
       *  that rule rather than the one before it. */}
      {canSet && editor !== null ? (
        <PolicyEditSheet
          http={http}
          open
          onOpenChange={(open) => !open && setEditor(null)}
          editing={editor.kind === 'edit' ? editor.row : undefined}
          gatekeepers={gatekeepers.rows ?? []}
          onSaved={onSaved}
        />
      ) : null}
    </div>
  );
}

function PolicyRules({
  http,
  items,
  gatekeepers,
  describe,
  action,
  onEdit,
}: {
  readonly http: CapabilityCaller;
  readonly items: readonly PolicyWire[];
  readonly gatekeepers: GatekeeperDirectory;
  readonly describe: ActionDescriptions;
  readonly action: React.ReactNode;
  /** Absent for a reader who may not change a rule: the table has no action column then. */
  readonly onEdit: ((policy: PolicyWire) => void) | undefined;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [system, setSystem] = useState(ALL);
  const [handling, setHandling] = useState<PolicyHandling | typeof ALL>(ALL);
  const filtered = query !== '' || system !== ALL || handling !== ALL;
  const needle = query.trim().toLowerCase();

  const same = sameNameIds(
    gatekeepers.rows,
    (row) => row.id,
    (row) => row.name,
  );
  /** The systems some rule names, by name: what the filter offers. */
  const systems = [...new Set(items.flatMap((row) => row.gatekeeperId ?? []))]
    .map((id) => {
      const name = nameOf(gatekeepers.names, id);
      return { id, name: name === null ? shortId(id) : withSameNameId(name, id, same) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const rows = items.filter(
    (row) =>
      (system === ALL ||
        (system === EVERY_SYSTEM ? row.gatekeeperId === null : row.gatekeeperId === system)) &&
      (handling === ALL || policyHandling(row) === handling) &&
      (needle === '' ||
        row.actionKindTag.toLowerCase().includes(needle) ||
        (describe(row.gatekeeperId, row.actionKindTag) ?? '').toLowerCase().includes(needle)),
  );
  function reset(): void {
    setQuery('');
    setSystem(ALL);
    setHandling(ALL);
  }
  const toolbar = useRef<HTMLDivElement>(null);

  return (
    <div className="stack">
      <div className="policy-toolbar" ref={toolbar}>
        <FilterBar
          onReset={filtered ? reset : undefined}
          testId="policies-filter"
          resetTestId="policies-filter-reset"
          count={
            filtered
              ? t(`${rows.length} / ${items.length} 条`, `${rows.length} of ${items.length}`)
              : undefined
          }
        >
          <FilterSearch
            label={t('搜索动作', 'Search actions')}
            placeholder={t('搜索动作', 'Search actions')}
            value={query}
            onChange={setQuery}
            data-testid="policies-search"
          />
          <FilterSelect
            label={t('系统', 'System')}
            value={system}
            onChange={setSystem}
            data-testid="policies-filter-system"
          >
            <option value={ALL}>{t('全部', 'All')}</option>
            {items.some((row) => row.gatekeeperId === null) ? (
              <option value={EVERY_SYSTEM}>
                {t('针对所有系统的规则', 'Rules for every system')}
              </option>
            ) : null}
            {systems.map((gate) => (
              <option key={gate.id} value={gate.id}>
                {gate.name}
              </option>
            ))}
          </FilterSelect>
          <FilterSelect
            label={t('处理方式', 'Handling')}
            value={handling}
            onChange={(value) => setHandling(value as PolicyHandling | typeof ALL)}
            data-testid="policies-filter-handling"
          >
            <option value={ALL}>{t('全部', 'All')}</option>
            <option value="each_time">{t('逐次审批', 'Approve every time')}</option>
            <option value="always_allow">{t('总是允许', 'Always allow')}</option>
            <option value="suspended">{t('总是允许 · 已暂停', 'Always allow · suspended')}</option>
          </FilterSelect>
        </FilterBar>
        {action}
      </div>

      {rows.length === 0 ? (
        <EmptyState
          title={t('没有符合筛选条件的规则', 'No rule matches these filters')}
          action={
            <Button
              variant="secondary"
              onClick={() => {
                reset();
                // This button goes with the empty state: the focus moves to the search box, as it
                // does after the bar's own 「重置」.
                toolbar.current?.querySelector('input')?.focus();
              }}
              data-testid="policies-no-match-reset"
            >
              {t('重置', 'Reset')}
            </Button>
          }
          testId="policies-no-match"
        />
      ) : (
        <DataTable
          columns={policyColumns(t, { http, gatekeepers, same, describe })}
          rowActions={
            onEdit
              ? (policy) => (
                  <Button
                    variant={isSuspended(policy) ? 'secondary' : 'ghost'}
                    size="s"
                    onClick={() => onEdit(policy)}
                    data-testid={`policy-edit-${policy.id}`}
                  >
                    {isOrphaned(policy)
                      ? t('停用', 'Turn off')
                      : isSuspended(policy)
                        ? t('重新确认', 'Reconfirm')
                        : t('编辑', 'Edit')}
                  </Button>
                )
              : undefined
          }
          data={rows}
          getRowId={(policy) => policy.id}
          ariaLabel={t('审批规则', 'Approval rules')}
          testId="policies-table"
          rowTestId={(policy) => `policy-row-${policy.id}`}
          rowDataAttrs={(policy) => ({ 'data-policy-id': policy.id })}
        />
      )}
    </div>
  );
}

function policyColumns(
  t: Translate,
  {
    http,
    gatekeepers,
    same,
    describe,
  }: {
    readonly http: CapabilityCaller;
    readonly gatekeepers: GatekeeperDirectory;
    readonly same: ReadonlySet<string>;
    readonly describe: ActionDescriptions;
  },
): readonly DataTableColumn<PolicyWire>[] {
  return [
    {
      id: 'actionKind',
      header: t('动作', 'Action'),
      priority: 'primary',
      cell: (policy) => (
        <RuleAction
          tag={policy.actionKindTag}
          description={describe(policy.gatekeeperId, policy.actionKindTag)}
          testId="policy-action-kind"
        />
      ),
    },
    {
      // R-20 / D-15: a rule is for one system's action (the only kind 「总是允许」 writes) or for
      // the name on every system, which can only require approval.
      id: 'system',
      header: t('系统', 'System'),
      cell: (policy) =>
        policy.gatekeeperId === null ? (
          <span className="text-3" data-testid="policy-scope">
            {t('所有系统', 'Every system')}
          </span>
        ) : (
          <SystemName
            id={policy.gatekeeperId}
            name={nameOf(gatekeepers.names, policy.gatekeeperId)}
            same={same}
            testId="policy-scope"
          />
        ),
    },
    {
      id: 'blastRadius',
      header: t('影响级别', 'Impact'),
      cell: (policy) =>
        policy.blastRadius ? (
          <StatusChip machine="blastRadius" status={policy.blastRadius} size="s" />
        ) : (
          <span className="text-3">{t('任意', 'Any')}</span>
        ),
    },
    {
      id: 'handling',
      header: t('处理方式', 'Handling'),
      priority: 'high',
      cell: (policy) => <Handling policy={policy} />,
    },
    {
      id: 'requester',
      header: (
        <WithInfoTip
          topic={t('请求人自批', 'Requester may approve')}
          tip={infoTip('requesterSelfApprove', t).text}
        >
          <span className="policy-requester-head">{t('请求人自批', 'Requester may approve')}</span>
        </WithInfoTip>
      ),
      cell: (policy) =>
        policy.requesterCanApprove === null ? (
          <span className="text-3 policy-requester">{t('跟随默认', 'Default')}</span>
        ) : policy.requesterCanApprove ? (
          t('允许', 'Allowed')
        ) : (
          t('不允许', 'Not allowed')
        ),
    },
    {
      id: 'changed',
      header: t('上次修改', 'Last changed'),
      cell: (policy) => <ChangedBy http={http} by={policy.setBy} at={policy.updatedAt} />,
    },
  ];
}

/** Legacy 218: an 「总是允许」 covers the definition it was given for; one given for an earlier
 *  version (or before that was recorded) is suspended until someone reconfirms it. */
function Handling({ policy }: { readonly policy: PolicyWire }) {
  const t = useT();
  if (isSuspended(policy)) {
    return (
      <InfoLabel
        className="chip chip-s chip-warn"
        tip={suspendedText(policy, t)}
        testId="policy-auto-approve"
        data={{ 'data-consent': policy.autoApproveConsent }}
      >
        {isOrphaned(policy)
          ? t('已暂停 · 已不再发布', 'suspended · no longer published')
          : policy.autoApproveConsent === 'not_recorded'
            ? t('已暂停 · 待确认版本', 'suspended · version unconfirmed')
            : t('已暂停 · 定义已变', 'suspended · definition changed')}
      </InfoLabel>
    );
  }
  const allowed = policy.operationVersion !== null ? `v${policy.operationVersion}` : null;
  return (
    <span
      className={policy.autoApprove ? 'chip chip-s chip-ok' : undefined}
      data-testid="policy-auto-approve"
      data-consent={policy.autoApproveConsent}
    >
      {policy.autoApprove
        ? allowed !== null
          ? t(`总是允许 · 仅 ${allowed}`, `Always allow · ${allowed} only`)
          : t('总是允许', 'Always allow')
        : t('逐次审批', 'Approve every time')}
    </span>
  );
}

function LastRuleChange({
  http,
  items,
}: { readonly http: CapabilityCaller; readonly items: readonly PolicyWire[] }) {
  const t = useT();
  const last = lastChanged(items);
  if (last === undefined) return null;
  const name = actionKindTagText(last.actionKindTag);
  const now = !last.autoApprove
    ? t('逐次审批', 'approval every time')
    : last.operationVersion !== null
      ? t(`总是允许（v${last.operationVersion}）`, `always allow (v${last.operationVersion})`)
      : t('总是允许', 'always allow');
  return (
    <RecentChange http={http} by={last.setBy} at={last.updatedAt} resourceType="policy">
      {t(`改了 ${name} 的规则，现在是${now}`, `changed the rule for ${name}, now ${now}`)}
    </RecentChange>
  );
}

/** Legacy 218: how many 「总是允许」 rules are suspended because the definition they were given for
 *  is no longer the one published (or was never recorded), and who can reconfirm them. */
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
              `有 ${count} 条「总是允许」已暂停：它们允许的版本已不是系统上现在发布的版本，所以不再起作用。有针对所有系统的规则就按那条处理，没有就按上面的默认办法。看过新版本后，点该行的「重新确认」。`,
              `${count} “Always allow” rule(s) are suspended: the version they allow is no longer the one the system publishes, so they no longer apply. The rule for every system does, or the default above where there is none. Once you have looked at the new version, use “Reconfirm” on the row.`,
            )
          : t(
              `有 ${count} 条「总是允许」已暂停：它们允许的版本已不是系统上现在发布的版本，所以不再起作用。有针对所有系统的规则就按那条处理，没有就按上面的默认办法。需要工作区所有者重新确认；在那个系统上有审批权的人，批准新版本的请求时也可以再选「总是允许」。`,
              `${count} “Always allow” rule(s) are suspended: the version they allow is no longer the one the system publishes, so they no longer apply. The rule for every system does, or the default above where there is none. The workspace owner can reconfirm them; whoever may approve on that system can also choose “Always allow” again when approving a request under the new version.`,
            )
        : null}
      {count > 0 && orphaned > 0 ? ' ' : null}
      {orphaned > 0
        ? canReconfirm
          ? t(
              `有 ${orphaned} 条「总是允许」对应的动作已不再发布，无法重新确认：点该行的「停用」，把它改为要求审批。`,
              `${orphaned} “Always allow” rule(s) name an action that is no longer published, so they cannot be reconfirmed: use “Turn off” on the row to make them require approval.`,
            )
          : t(
              `有 ${orphaned} 条「总是允许」对应的动作已不再发布，已失效；工作区所有者可以停用它们。`,
              `${orphaned} “Always allow” rule(s) name an action that is no longer published and no longer apply; the workspace owner can turn them off.`,
            )
        : null}
    </Notice>
  );
}
