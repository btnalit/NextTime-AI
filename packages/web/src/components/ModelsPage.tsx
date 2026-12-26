import type { PolicyWire, QuotaListEntryWire } from '@nexttime/shared';
import { useEffect, useState } from 'react';
import { useCapability, useCapabilityList } from '../hooks/useCapability.js';
import { useRoleCan } from '../hooks/useRoleCan.js';
import type { AgentPolicy } from '../lib/agent-profile.js';
import type { CapabilityCaller } from '../lib/clients.js';
import type { ModelRow, SkillRow } from '../lib/governance.js';
import { useT } from '../lib/i18n.js';
import { breadcrumbFor } from '../lib/nav.js';
import { type ModelsTab as TabName, hrefs, navigate, readModelsTab } from '../lib/router.js';
import { useGatekeeperDirectory } from './approvals/useDirectoryNames.js';
import { PoliciesTab } from './governance/PoliciesTab.js';
import { QuotasTab } from './governance/QuotasTab.js';
import { PageHeader } from './kit/page-header.js';
import { type TabOption, Tabs } from './kit/tabs.js';
import { AgentPolicyTab } from './models/AgentPolicyTab.js';
import { ModelsTab } from './models/ModelsTab.js';
import { useToast } from './ui/Toast.js';

export interface ModelsPageProps {
  readonly http: CapabilityCaller;
}

/**
 * components/ModelsPage: 模型与配额 Models & Quotas (`/govern/models`) — which models the
 * workspace's agents may use, what they may spend, and which actions wait for a person. Console
 * redesign batch 9b (design 7cf6e227): one long page became four tabs, each in the address
 * (`?tab=`, `hrefs.modelsTab`), with the page's old address on 模型.
 *
 * Who sees what follows the capabilities, not a role name: `list_models` and `get_agent_policy`
 * are a member's reads; `list_quotas` and `list_policies` are operator reads, so a member has two
 * tabs and is never asked for the others; the writes (`set_quota`, `set_policy`,
 * `set_agent_policy`) are the owner's, and each tab offers its own only to who holds it (D9).
 *
 * The reads belong to the page, so a tab opened again shows what it had. 智能体策略 stays mounted
 * once opened: its form saves at the end, and a look at another tab must not drop what was typed.
 */
export function ModelsPage({ http }: ModelsPageProps) {
  const t = useT();
  const toast = useToast();
  const can = useRoleCan(http);

  const models = useCapabilityList<ModelRow>(http, 'list_models');
  // A picker inside AgentPolicyForm, not a browsable list — autoLoadAll (S8 W1-C #243 made
  // list_skills keyset-paginated; a missing Skill past page one would be a correctness bug here).
  const skills = useCapabilityList<SkillRow>(http, 'list_skills', {}, { autoLoadAll: true });
  const gatekeepers = useGatekeeperDirectory(http);
  const agentPolicy = useCapability<AgentPolicy>(http, 'get_agent_policy');
  // Operator/owner reads, held until the role is known: a role that may not make them is neither
  // asked nor shown the tab.
  const quotas = useCapabilityList<QuotaListEntryWire>(http, 'list_quotas', undefined, {
    enabled: can('list_quotas') === true,
  });
  const policies = useCapabilityList<PolicyWire>(http, 'list_policies', undefined, {
    enabled: can('list_policies') === true,
  });

  const [tab, setTabState] = useState<TabName>(
    () => readModelsTab(window.location.hash) ?? 'models',
  );
  useEffect(() => {
    const follow = () => setTabState(readModelsTab(window.location.hash) ?? 'models');
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const options: readonly TabOption<TabName>[] = [
    { value: 'models', label: t('模型', 'Models'), testId: 'models-tab-models' },
    ...(can('list_quotas') !== false
      ? [{ value: 'quotas', label: t('配额', 'Quotas'), testId: 'models-tab-quotas' } as const]
      : []),
    ...(can('list_policies') !== false
      ? [
          {
            value: 'policies',
            label: t('审批策略', 'Approval rules'),
            testId: 'models-tab-policies',
          } as const,
        ]
      : []),
    { value: 'agent', label: t('智能体策略', 'Agent policy'), testId: 'models-tab-agent' },
  ];
  // A link to a tab this reader's role has no part in lands on the first.
  const shown: TabName = options.some((option) => option.value === tab) ? tab : 'models';
  const [agentOpened, setAgentOpened] = useState(shown === 'agent');
  if (shown === 'agent' && !agentOpened) setAgentOpened(true);

  function handlePolicySaved(saved: PolicyWire): void {
    policies.mutate((data) => ({
      ...data,
      items: data.items.some((row) => row.id === saved.id)
        ? data.items.map((row) => (row.id === saved.id ? saved : row))
        : [saved, ...data.items],
    }));
    toast.push({ tone: 'ok', title: t('审批规则已保存', 'Approval rule saved') });
  }

  function handleQuotaSaved(saved: QuotaListEntryWire): void {
    quotas.mutate((data) => ({
      ...data,
      // `set_quota` answers with the limit alone: what was spent, and when it resets, stay as read.
      items: data.items.map((row) => (row.key === saved.key ? { ...row, ...saved } : row)),
    }));
    toast.push({ tone: 'ok', title: t('配额已保存', 'Quota saved') });
  }

  function handleAgentPolicySaved(saved: AgentPolicy): void {
    agentPolicy.mutate(() => saved);
    toast.push({ tone: 'ok', title: t('智能体策略已保存', 'Agent policy saved') });
  }

  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('models', t)}
        title={t('模型与配额', 'Models & Quotas')}
        description={t(
          '智能体能用哪些模型、能花多少、哪些动作要人批准。',
          'Which models agents may use, what they may spend, and which actions need approval.',
        )}
      />
      <Tabs<TabName>
        variant="page"
        ariaLabel={t('模型与配额', 'Models & Quotas')}
        value={shown}
        onChange={(next) => {
          setTabState(next);
          navigate(hrefs.modelsTab(next));
        }}
        options={options}
      />
      {shown === 'models' ? (
        <ModelsTab http={http} models={models} agentPolicy={agentPolicy} />
      ) : null}
      {shown === 'quotas' ? (
        <QuotasTab
          http={http}
          quotas={quotas}
          models={models.state.status === 'ready' ? models.state.data.items : []}
          onSaved={handleQuotaSaved}
        />
      ) : null}
      {shown === 'policies' ? (
        <PoliciesTab
          http={http}
          policies={policies}
          gatekeepers={gatekeepers}
          onSaved={handlePolicySaved}
        />
      ) : null}
      {agentOpened ? (
        <div hidden={shown !== 'agent'}>
          <AgentPolicyTab
            http={http}
            agentPolicy={agentPolicy}
            models={models}
            skills={skills}
            gatekeepers={gatekeepers}
            onSaved={handleAgentPolicySaved}
          />
        </div>
      ) : null}
    </div>
  );
}
