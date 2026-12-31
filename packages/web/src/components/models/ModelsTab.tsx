import type { CapabilityListResult } from '../../hooks/useCapability.js';
import type { Resource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { AgentPolicy } from '../../lib/agent-profile.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { ModelRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { ModelsTable } from '../ModelsTable.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { AgentPolicyLastChange } from './AgentPolicyTab.js';
import { ModelScopeChain } from './ModelScopeChain.js';

export interface ModelsTabProps {
  readonly http: CapabilityCaller;
  readonly models: CapabilityListResult<ModelRow>;
  readonly agentPolicy: Resource<AgentPolicy>;
}

/** components/models/ModelsTab: 模型与配额 · 模型 (console redesign batch 9b) — where a model comes
 *  from, layer by layer, then the platform's catalog, read-only here (「只选不配」: providers are
 *  connected on 平台 · 模型与供应商). */
export function ModelsTab({ http, models, agentPolicy }: ModelsTabProps) {
  const t = useT();
  const can = useRoleCan(http);
  const catalog = models.state;
  const policy = agentPolicy.state;
  return (
    <div className="models-tab" data-testid="models-tab">
      <ModelScopeChain
        models={
          catalog.status === 'ready'
            ? catalog.data.items
            : catalog.status === 'error'
              ? null
              : undefined
        }
        policy={
          policy.status === 'ready' ? policy.data : policy.status === 'error' ? null : undefined
        }
        setsWorkspace={can('set_agent_policy')}
      />
      <DashboardCard title={t('平台接入的模型', 'Models on the platform')}>
        {catalog.status === 'loading' ? (
          <SkeletonRows
            count={3}
            label={t('正在加载模型清单…', 'Loading models')}
            testId="models-loading"
          />
        ) : catalog.status === 'error' ? (
          <ErrorBanner
            error={catalog.error}
            title={t('无法加载模型清单', 'Could not load models')}
            onRetry={() => void models.reload()}
            testId="models-error"
          />
        ) : (
          <ModelsTable models={catalog.data.items} />
        )}
      </DashboardCard>
      {policy.status === 'ready' ? (
        <AgentPolicyLastChange http={http} policy={policy.data} />
      ) : null}
    </div>
  );
}
