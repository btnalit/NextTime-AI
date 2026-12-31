import { type AuditEntry, type ExplainView, auditHref } from '../../lib/audit.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { decisionStatusLabel } from '../../lib/labels.js';
import { hrefs } from '../../lib/router.js';
import { nameOf } from '../approvals/useDirectoryNames.js';
import { RefChip } from '../kit/ref-chip.js';
import { ProvenanceChain } from '../ui/ProvenanceChain.js';
import { TurnToolCalls } from './TurnToolCalls.js';

/** One `explain` answer: the Decision, the Fact → Activity → Source chain, and what the Activity
 *  names (its Task, Worker run and request). */
export function ExplainResultView({
  http,
  view,
  raw,
  list,
  principalNames,
  canOpen,
}: {
  readonly http: CapabilityCaller;
  readonly view: ExplainView;
  readonly raw: unknown;
  /** The list this stands over: another node opens over the same one. */
  readonly list: AuditEntry;
  readonly principalNames?: ReadonlyMap<string, string>;
  /** `hooks/useCanOpen`: a chip whose route the reader cannot open is not a link. */
  readonly canOpen: (href: string) => boolean | null;
}) {
  const t = useT();
  const { decision, links } = view;
  const hasLinks =
    links.taskId !== undefined ||
    links.workerRunId !== undefined ||
    links.actionRequestId !== undefined ||
    links.onBehalfOf !== undefined;
  return (
    <div className="stack" data-testid="explain-result" data-node-type={view.nodeType}>
      {decision ? (
        <div className="stack-s" data-testid="explain-decision">
          <span className="section-title">{t('决定', 'Decision')}</span>
          <dl className="definition-list">
            <dt>{t('决定', 'Decision')}</dt>
            <dd>
              <RefChip kind="object" id={decision.id} name={decision.summary} size="s" />
            </dd>
            <dt>{t('状态', 'Status')}</dt>
            <dd data-testid="explain-decision-status">{decisionStatusLabel(decision.status, t)}</dd>
            <dt>{t('决定者', 'Decided by')}</dt>
            <dd>
              {decision.decidedByPrincipal ? (
                <RefChip
                  kind="principal"
                  id={decision.decidedByPrincipal.id}
                  name={
                    decision.decidedByPrincipal.displayName ??
                    nameOf(principalNames, decision.decidedByPrincipal.id)
                  }
                  size="s"
                />
              ) : (
                <span className="text-3">—</span>
              )}
            </dd>
          </dl>
        </div>
      ) : null}
      <ProvenanceChain
        fact={view.fact}
        activity={view.activity}
        source={view.source}
        raw={raw}
        hrefFor={(kind, id) =>
          // Only the two explainable segments link (an in-page re-explain); a Source id is
          // neither a Fact nor an Activity, so `explain` would answer 404 for it.
          kind === 'object' && (id === view.fact?.id || id === view.activity?.id)
            ? auditHref({ ...list, nodeId: id })
            : undefined
        }
        testId="explain-chain"
      />
      {hasLinks ? (
        <div className="stack-s" data-testid="explain-links">
          <span className="section-title">{t('关联', 'Links')}</span>
          <dl className="definition-list">
            {links.taskId ? (
              <>
                <dt>{t('任务', 'Task')}</dt>
                <dd>
                  <RefChip
                    kind="task"
                    id={links.taskId}
                    http={http}
                    href={hrefs.task(links.taskId)}
                    size="s"
                    testId="explain-link-task"
                  />
                </dd>
              </>
            ) : null}
            {links.workerRunId ? (
              <>
                <dt>{t('Worker 运行', 'Worker run')}</dt>
                <dd>
                  <RefChip
                    kind="object"
                    id={links.workerRunId}
                    name="WorkerRun"
                    href={links.taskId ? hrefs.task(links.taskId) : undefined}
                    size="s"
                    testId="explain-link-worker-run"
                  />
                </dd>
              </>
            ) : null}
            {links.actionRequestId ? (
              <>
                <dt>{t('动作请求', 'Action request')}</dt>
                <dd>
                  <RefChip
                    kind="actionRequest"
                    id={links.actionRequestId}
                    http={http}
                    href={
                      canOpen(hrefs.approval(links.actionRequestId)) !== false
                        ? hrefs.approval(links.actionRequestId)
                        : undefined
                    }
                    size="s"
                    testId="explain-link-action-request"
                  />
                </dd>
              </>
            ) : null}
            {links.onBehalfOf && !view.activity?.onBehalfOfPrincipal ? (
              <>
                <dt>{t('代表', 'On behalf of')}</dt>
                <dd>
                  <RefChip
                    kind="principal"
                    id={links.onBehalfOf}
                    name={nameOf(principalNames, links.onBehalfOf)}
                    size="s"
                  />
                </dd>
              </>
            ) : null}
          </dl>
        </div>
      ) : null}
      {/* Legacy 255: an agent Turn's chain lists the tool calls the Turn made. */}
      {view.activity?.kind === 'agent_turn' ? (
        <TurnToolCalls key={view.activity.id} http={http} turnId={view.activity.id} />
      ) : null}
    </div>
  );
}
