import type { CapabilityListResult } from '../../hooks/useCapability.js';
import type { Resource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { AgentPolicy } from '../../lib/agent-profile.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { isForbiddenError } from '../../lib/errors.js';
import type { ModelRow, SkillRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { AgentPolicyForm } from '../AgentPolicyForm.js';
import type { GatekeeperDirectory } from '../approvals/useDirectoryNames.js';
import { nameOf } from '../approvals/useDirectoryNames.js';
import { RecentChange } from '../governance/RecentChange.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon } from '../kit/icon.js';
import { Notice } from '../kit/notice.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';

export interface AgentPolicyTabProps {
  readonly http: CapabilityCaller;
  readonly agentPolicy: Resource<AgentPolicy>;
  readonly models: CapabilityListResult<ModelRow>;
  readonly skills: CapabilityListResult<SkillRow>;
  readonly gatekeepers: GatekeeperDirectory;
  readonly onSaved: (policy: AgentPolicy) => void;
}

/**
 * components/models/AgentPolicyTab: 模型与配额 · 智能体策略 (console redesign batch 9b, design
 * 7cf6e227 §02) — the workspace-wide ceiling every `/me/agent` profile is narrowed against. Every
 * member may read it (`get_agent_policy`); whoever may write it gets the form (`AgentPolicyForm`),
 * and everyone else the same facts as text, with no edit and no line about one (D9).
 */
export function AgentPolicyTab({
  http,
  agentPolicy,
  models,
  skills,
  gatekeepers,
  onSaved,
}: AgentPolicyTabProps) {
  const t = useT();
  const can = useRoleCan(http);
  const state = agentPolicy.state;
  return (
    <div className="models-tab" data-testid="agent-policy-tab">
      {state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载智能体策略…', 'Loading the agent policy')}
          testId="agent-policy-loading"
        />
      ) : state.status === 'error' ? (
        isForbiddenError(state.error) ? (
          <EmptyState
            icon={<Icon name="shield" size="l" />}
            title={t('读不到智能体策略', 'Cannot read the agent policy')}
            testId="agent-policy-forbidden"
          />
        ) : (
          <ErrorBanner
            error={state.error}
            title={t('无法加载智能体策略', 'Could not load the agent policy')}
            onRetry={() => void agentPolicy.reload()}
            testId="agent-policy-error"
          />
        )
      ) : (
        <>
          {can('set_agent_policy') === true ? (
            <>
              <UnreadChoices models={models} skills={skills} />
              <AgentPolicyForm
                http={http}
                policy={state.data}
                models={models.state.status === 'ready' ? models.state.data.items : []}
                skills={skills.state.status === 'ready' ? skills.state.data.items : []}
                gatekeepers={gatekeepers.rows ?? []}
                onSaved={onSaved}
              />
            </>
          ) : (
            <AgentPolicySummary
              policy={state.data}
              skills={skills.state.status === 'ready' ? skills.state.data.items : undefined}
              gateNames={gatekeepers.names}
            />
          )}
          <AgentPolicyLastChange http={http} policy={state.data} />
        </>
      )}
    </div>
  );
}

/** The form offers what these reads returned; with one missing, its list would look empty rather
 *  than unread, so this says which and reads it again. */
function UnreadChoices({ models, skills }: Pick<AgentPolicyTabProps, 'models' | 'skills'>) {
  const t = useT();
  const unread = [
    ...(models.state.status === 'error' ? [t('模型', 'models')] : []),
    ...(skills.state.status === 'error' ? ['Skill'] : []),
  ];
  if (unread.length === 0) return null;
  return (
    <Notice tone="warn" testId="agent-policy-unread">
      <span className="row-wrap">
        <span>
          {t(
            `没读到可选的${unread.join('和 ')}，下面对应的清单不全，先别改那一项。`,
            `The available ${unread.join(' and ')} could not be read, so the matching list below is incomplete. Leave it as it is for now.`,
          )}
        </span>
        <Button
          variant="secondary"
          size="s"
          onClick={() => {
            if (models.state.status === 'error') void models.reload();
            if (skills.state.status === 'error') void skills.reload();
          }}
        >
          {t('重试', 'Retry')}
        </Button>
      </span>
    </Notice>
  );
}

function AgentPolicySummary({
  policy,
  skills,
  gateNames,
}: {
  readonly policy: AgentPolicy;
  /** `undefined` while they are not read: an id then stands for itself. */
  readonly skills: readonly SkillRow[] | undefined;
  readonly gateNames: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const unrestricted = t('不限制', 'Unrestricted');
  const list = (ids: readonly string[], nameFor: (id: string) => string): string =>
    ids.length === 0 ? unrestricted : ids.map(nameFor).join(t('、', ', '));
  const yes = t('可以', 'Yes');
  const no = t('不可以', 'No');
  return (
    <DashboardCard
      title={t('所有成员的智能体都按这份策略', 'Every member’s agent follows this policy')}
      data-testid="agent-policy-readonly"
    >
      <dl className="definition-list definition-list-stack">
        <dt>{t('默认模型', 'Default model')}</dt>
        <dd className={policy.defaultModel ? 'mono' : undefined}>
          {policy.defaultModel ?? t('未设置', 'Not set')}
        </dd>
        <dt>{t('可选模型', 'Allowed models')}</dt>
        <dd>{list(policy.allowedModels, (id) => id)}</dd>
        <dt>{t('可选 Skill', 'Allowed Skills')}</dt>
        <dd>
          {list(policy.allowedSkills, (id) => skills?.find((skill) => skill.id === id)?.name ?? id)}
        </dd>
        <dt>{t('可选系统', 'Allowed systems')}</dt>
        <dd>{list(policy.allowedGatekeepers, (id) => nameOf(gateNames, id) ?? id)}</dd>
        <dt>{t('成员改自己的智能体配置', 'Members edit their own agent profile')}</dt>
        <dd>{policy.memberCanEditProfile ? yes : no}</dd>
        <dt>{t('低影响动作自动批准', 'Auto-approve low-impact actions')}</dt>
        <dd>{policy.allowMemberAutoApproveLow ? yes : no}</dd>
        <dt>{t('给智能体的附加说明', 'Extra instructions to an agent')}</dt>
        <dd>
          {t(
            `最长 ${policy.maxPromptAddendumChars} 字`,
            `Up to ${policy.maxPromptAddendumChars} characters`,
          )}
        </dd>
      </dl>
    </DashboardCard>
  );
}

/** The policy's own setter and time; nothing when no one has changed it since the workspace
 *  began. A change by a platform administrator (`set_allowed_models`) names no member. */
export function AgentPolicyLastChange({
  http,
  policy,
}: { readonly http: CapabilityCaller; readonly policy: AgentPolicy }) {
  const t = useT();
  if (policy.updatedAt === null) return null;
  return (
    <RecentChange
      http={http}
      by={policy.updatedBy}
      at={policy.updatedAt}
      resourceType="agent_policy"
    >
      {policy.updatedBy === null
        ? t('改了本工作区的模型范围', 'changed the models this workspace may use')
        : t('改了智能体策略', 'changed the agent policy')}
    </RecentChange>
  );
}
