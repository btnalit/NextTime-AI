import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { Icon } from '../kit/icon.js';
import {
  splitByUsable,
  useExecutionReadiness,
  useReadinessGateHealth,
} from '../readiness/useExecutionReadiness.js';

/**
 * components/chat/CannotActHint (batch 14a, docs/console/modules-design-2026-12-24.md §11.5 rule
 * 3): one line over an entry chat's message box, while the reader's agent cannot act at all — no
 * system it can use, or no published Worker. With some systems usable it says nothing: which ones
 * are missing is on 今天, where 看原因 leads. Nothing while the reads run or when they fail.
 */
export function CannotActHint({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  // A role that may not read its readiness (an auditor) never asks, and sees no line.
  const can = useRoleCan(http);
  const allowed = can('execution_readiness') === true;
  const readiness = useExecutionReadiness(http, { enabled: allowed });
  const health = useReadinessGateHealth(http, { enabled: allowed });
  if (!allowed || readiness.state.status !== 'ready') return null;
  const { gates, missing } = readiness.state.data;
  const noSystem = splitByUsable(gates, health).usable.length === 0;
  const noWorker = missing.some((item) => item.code === 'no_published_worker');
  if (!noSystem && !noWorker) return null;
  return (
    <p className="composer-cannot-act" data-testid="chat-cannot-act">
      <Icon name="alert" size="s" />
      <span>
        {noSystem
          ? t(
              '智能体现在只能回答问题，还不能在系统里动手。',
              'Your agent can only answer questions for now; it cannot act in any system yet.',
            )
          : t(
              '智能体现在只能查看系统，还没有 Worker 替它动手。',
              'Your agent can only look at systems for now; there is no Worker to act for it yet.',
            )}
      </span>
      <a href={hrefs.today()} className="link-inline">
        {t('看原因', 'See why')}
      </a>
    </p>
  );
}
