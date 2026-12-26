import type { PolicyWire } from '@nexttime/shared';
import { useEffect, useRef, useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { actionKindTagText, formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { nameOf } from '../approvals/useDirectoryNames.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { EmptyState } from '../kit/empty-state.js';
import { InfoLabel } from '../kit/info-tip.js';
import { RefChip } from '../kit/ref-chip.js';
import { DashboardCard } from '../kit/section.js';
import { suspendedText } from './PolicyEditSheet.js';
import { type ActionDescriptions, RuleAction } from './RuleAction.js';
import { isOrphaned, isSuspended } from './policy-rules.js';

export interface AlwaysAllowListProps {
  readonly http: CapabilityCaller;
  /** Every rule; the list keeps those that let an action run without approval, or would again
   *  once reconfirmed. */
  readonly policies: readonly PolicyWire[];
  readonly gateNames: ReadonlyMap<string, string>;
  readonly describe: ActionDescriptions;
  readonly onSaved: (policy: PolicyWire) => void;
}

/**
 * components/governance/AlwaysAllowList (console redesign batch 9b, design 7cf6e227 §03): every
 * 「总是允许」 in one place, with the version each was given for and 「收回…」. Taking one back is
 * `set_policy` with `autoApprove: false` on the same rule — there is no capability that deletes a
 * rule, and a rule that says 逐次审批 is what stops the action from running on its own. It is a
 * tightening, so it asks at the `medium` tier.
 */
export function AlwaysAllowList({
  http,
  policies,
  gateNames,
  describe,
  onSaved,
}: AlwaysAllowListProps) {
  const t = useT();
  const can = useRoleCan(http);
  const [asking, setAsking] = useState<string | null>(null);
  const rows = policies.filter((policy) => policy.autoApprove);
  // The rule's row goes once it is taken back, and the button that had the focus with it: the
  // list itself takes it, so a keyboard reader stays where the change shows.
  const listRef = useRef<HTMLElement>(null);
  const takenBack = useRef<string | null>(null);
  useEffect(() => {
    if (takenBack.current === null) return;
    const row = policies.find((policy) => policy.id === takenBack.current);
    if (row?.autoApprove === true) return;
    takenBack.current = null;
    listRef.current?.focus();
  }, [policies]);

  async function takeBack(policy: PolicyWire): Promise<void> {
    // The rule's own impact goes back with it: left out, the kernel would take the published
    // action's instead. 请求人自批 is left out, which keeps it as it is.
    const saved = await http.call<PolicyWire>('set_policy', {
      policy: {
        actionKindTag: policy.actionKindTag,
        ...(policy.gatekeeperId !== null ? { gatekeeperId: policy.gatekeeperId } : {}),
        ...(policy.blastRadius !== null ? { blastRadius: policy.blastRadius } : {}),
        autoApprove: false,
      },
    });
    takenBack.current = policy.id;
    onSaved(saved);
  }

  function systemName(policy: PolicyWire): string {
    if (policy.gatekeeperId === null) return t('所有系统', 'every system');
    return nameOf(gateNames, policy.gatekeeperId) ?? shortId(policy.gatekeeperId);
  }

  const columns: readonly DataTableColumn<PolicyWire>[] = [
    {
      id: 'actionKind',
      header: t('动作', 'Action'),
      priority: 'primary',
      cell: (policy) => (
        <RuleAction
          tag={policy.actionKindTag}
          description={describe(policy.gatekeeperId, policy.actionKindTag)}
        />
      ),
    },
    {
      id: 'system',
      header: t('系统', 'System'),
      cell: (policy) =>
        policy.gatekeeperId === null ? (
          <span className="text-3">{t('所有系统', 'Every system')}</span>
        ) : (
          <RefChip
            kind="gatekeeper"
            id={policy.gatekeeperId}
            name={nameOf(gateNames, policy.gatekeeperId)}
            size="s"
          />
        ),
    },
    {
      id: 'version',
      header: t('版本', 'Version'),
      cell: (policy) => <AllowedVersion policy={policy} />,
    },
    {
      id: 'setBy',
      header: t('设置人', 'Set by'),
      cell: (policy) => (
        <span className="changed-by">
          <RefChip kind="principal" id={policy.setBy} http={http} size="s" />
          <time dateTime={policy.updatedAt} title={formatDateTime(policy.updatedAt)}>
            {formatRelative(policy.updatedAt, t)}
          </time>
        </span>
      ),
    },
  ];

  return (
    <section
      ref={listRef}
      tabIndex={-1}
      className="always-allow"
      aria-label={t('「总是允许」清单', 'Always allow list')}
      data-testid="always-allow"
    >
      <DashboardCard
        title={t('「总是允许」清单', 'Always allow')}
        actions={
          rows.length > 0 ? (
            <span className="text-small text-3" data-testid="always-allow-count">
              {t(
                `${rows.length} 条 · 只认设置时的版本`,
                `${rows.length} · each covers only the version it was given for`,
              )}
            </span>
          ) : undefined
        }
        padded={rows.length === 0}
      >
        {rows.length === 0 ? (
          <EmptyState
            variant="inline"
            title={t('没有设为「总是允许」的动作', 'No action is always allowed')}
            body={t(
              '批准一次请求时可以选「总是允许」，设过的都列在这里。',
              'Choose “Always allow” while approving a request; every one of them is listed here.',
            )}
            testId="always-allow-empty"
          />
        ) : (
          <DataTable
            columns={columns}
            data={rows}
            getRowId={(policy) => policy.id}
            ariaLabel={t('「总是允许」清单', 'Always allow list')}
            frame="none"
            testId="always-allow-table"
            rowTestId={(policy) => `always-allow-row-${policy.id}`}
            rowActions={
              can('set_policy') === true
                ? (policy) => (
                    <Confirm
                      tier="medium"
                      open={asking === policy.id}
                      onOpenChange={(open) => setAsking(open ? policy.id : null)}
                      anchor={
                        <Button
                          variant="secondary"
                          size="s"
                          className="text-danger"
                          onClick={() => setAsking(policy.id)}
                          data-testid={`always-allow-take-back-${policy.id}`}
                        >
                          {t('收回…', 'Take back…')}
                        </Button>
                      }
                      title={t('收回「总是允许」', 'Take back “Always allow”')}
                      description={t(
                        `收回后，${systemName(policy)}上的 ${actionKindTagText(policy.actionKindTag)} 回到逐次审批，对所有人生效。`,
                        `${actionKindTagText(policy.actionKindTag)} on ${systemName(policy)} goes back to approval every time, for everyone.`,
                      )}
                      confirmLabel={t('收回', 'Take back')}
                      danger
                      onConfirm={() => takeBack(policy)}
                      testId="always-allow-confirm"
                    />
                  )
                : undefined
            }
          />
        )}
      </DashboardCard>
    </section>
  );
}

/** 「v3 · 当前 v3」, or the version it was given for and why that no longer lets anything through. */
function AllowedVersion({ policy }: { readonly policy: PolicyWire }) {
  const t = useT();
  const given =
    policy.operationVersion === null
      ? t('没有记录版本', 'no version on record')
      : `v${policy.operationVersion}`;
  if (!isSuspended(policy)) {
    return (
      <span className="allowed-version" data-testid="always-allow-version">
        <span className="tabular-nums">{given}</span>
        {policy.publishedOperationVersion !== null ? (
          <span className="text-3 tabular-nums">
            {t(
              `当前 v${policy.publishedOperationVersion}`,
              `current v${policy.publishedOperationVersion}`,
            )}
          </span>
        ) : null}
      </span>
    );
  }
  const moved =
    policy.operationVersion !== null &&
    policy.publishedOperationVersion !== null &&
    policy.operationVersion !== policy.publishedOperationVersion;
  return (
    <span className="allowed-version" data-testid="always-allow-version">
      <span className="tabular-nums">{given}</span>
      <InfoLabel className="chip chip-s chip-warn" tip={suspendedText(policy, t)}>
        {isOrphaned(policy)
          ? t('动作已不再发布，不再生效', 'action no longer published')
          : (moved
              ? t(
                  `已有 v${policy.publishedOperationVersion}，`,
                  `v${policy.publishedOperationVersion} is out: `,
                )
              : '') +
            // A suspended rule has no say, so the default applies: approval every time, except that a
            // low-impact action may still go through on its own (`governance/policy/engine.ts`).
            (policy.blastRadius === 'low'
              ? t('这条已暂停', 'suspended')
              : t('已回到逐次审批', 'approval every time again'))}
      </InfoLabel>
    </span>
  );
}
