import type { ExportProvResult } from '@nexttime/shared';
import { useState } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import {
  type AuditEntry,
  type AuditRecordRow,
  auditHref,
  auditListEntry,
  downloadJson,
  downloadName,
  resourceHref,
} from '../../lib/audit.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { decisionReasonText } from '../../lib/decision-reason.js';
import { decisionNotFoundText } from '../../lib/decision-visibility.js';
import {
  actionKindTagText,
  auditPayloadShown,
  formatDateTime,
  formatRelative,
  prettyJsonVisible,
  shortId,
} from '../../lib/format.js';
import type { ActionRequestRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { auditResourceTypeLabel } from '../../lib/labels.js';
import { capabilityHolders } from '../../lib/role-holders.js';
import { Button } from '../kit/button.js';
import { CopyButton } from '../kit/copy-button.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { InlineError } from '../kit/inline-error.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { RefChip } from '../kit/ref-chip.js';
import { RouteLink } from '../kit/route-link.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { useToast } from '../kit/toast.js';

export interface AuditRowDetailProps {
  readonly http: CapabilityCaller;
  readonly row: AuditRecordRow;
  /** Where the page is now: 「看溯源」 opens over the same filtered list. */
  readonly entry: AuditEntry;
  readonly nameOf: (id: string) => string | undefined;
  /** `get_action`: an auditor reads a request's audit records, never the request. */
  readonly canReadRequest: boolean | null;
  readonly canOpen: (href: string) => boolean | null;
}

/** The kinds `explain` and `export_prov` take. */
const TRACEABLE: ReadonlySet<string> = new Set(['fact', 'decision', 'activity']);

/**
 * components/audit/AuditRowDetail (console redesign batch 9d, design round 4 page 5 note 3): what an
 * open audit row says beyond the table: for a request, how it was decided and carried out; for every
 * row, its raw names and payload; and where to go from it: who made it so (`explain`), the object's
 * whole history (`reconstruct`), its provenance graph as a file (`export_prov`). An action the row
 * has nothing for is not drawn.
 */
export function AuditRowDetail({
  http,
  row,
  entry,
  nameOf,
  canReadRequest,
  canOpen,
}: AuditRowDetailProps) {
  const t = useT();
  const isRequest = row.resourceType === 'action_request' && row.resourceId !== null;
  const request = useCapability<ActionRequestRow>(
    http,
    'get_action',
    { actionRequestId: row.resourceId },
    { enabled: isRequest && canReadRequest === true },
  );
  const loaded = isRequest && request.state.status === 'ready' ? request.state.data : null;
  const nodeId =
    row.resourceId !== null && row.resourceType !== null && TRACEABLE.has(row.resourceType)
      ? row.resourceId
      : (loaded?.approvalDecisionId ?? null);
  const list = auditListEntry(entry);
  const objectHref = resourceHref(row.resourceType, row.resourceId, canOpen, row.payload);
  const narrowed =
    entry.resourceId === row.resourceId ||
    (row.resourceType === 'action_request' && entry.actionRequestId === row.resourceId);

  return (
    <>
      <div className="audit-detail-top">
        <div className="audit-detail-facts">
          {isRequest && canReadRequest === true ? (
            request.state.status === 'error' ? (
              <ErrorBanner
                error={request.state.error}
                title={t('这条请求没有读到', 'Could not load this request')}
                onRetry={() => void request.reload()}
                testId="audit-request-error"
              />
            ) : loaded === null ? (
              <SkeletonRows
                count={2}
                label={t('正在读取这条请求', 'Loading this request')}
                testId="audit-request-loading"
              />
            ) : (
              <RequestFacts request={loaded} nameOf={nameOf} />
            )
          ) : null}
          <dl className="audit-facts">
            <dt>{t('时间', 'Time')}</dt>
            <dd data-volatile="">
              {formatDateTime(row.createdAt)} · {formatRelative(row.createdAt, t)}
            </dd>
            <dt>{t('动作名', 'Action name')}</dt>
            <dd className="mono">{row.action}</dd>
            <dt>{t('谁', 'Who')}</dt>
            <dd>
              <RefChip
                kind="principal"
                id={row.actorPrincipalId}
                name={nameOf(row.actorPrincipalId)}
                size="s"
              />
            </dd>
            {row.resourceId !== null ? (
              <>
                <dt>{t('对象', 'Object')}</dt>
                <dd>
                  <span className="audit-object">
                    {row.resourceType !== null ? (
                      <span>{auditResourceTypeLabel(row.resourceType, t)}</span>
                    ) : null}
                    {nameOf(row.resourceId) !== undefined ? (
                      <span>{nameOf(row.resourceId)}</span>
                    ) : (
                      <span className="mono text-3" data-volatile="">
                        {shortId(row.resourceId)}
                      </span>
                    )}
                    <CopyButton value={row.resourceId} label={t('对象的编号', 'the object’s id')} />
                  </span>
                </dd>
              </>
            ) : null}
          </dl>
          {isRequest && canReadRequest === false ? (
            <p className="text-3 text-small" data-testid="audit-request-not-readable">
              {t(
                `请求本身只有${capabilityHolders('get_action', t)}能打开。`,
                `Only ${capabilityHolders('get_action', t, 'or')} can open the request itself.`,
              )}
            </p>
          ) : null}
        </div>
        <ul className="audit-detail-links" data-testid="audit-row-links">
          {nodeId !== null ? (
            <li>
              <RouteLink href={auditHref({ ...list, nodeId })} testId="audit-row-explain">
                {t('看溯源（谁让谁做的）', 'Provenance: who had whom do it')}
              </RouteLink>
            </li>
          ) : null}
          {row.resourceId !== null ? (
            <li>
              <RouteLink
                href={auditHref({ ...list, historyOf: row.resourceId })}
                testId="audit-row-history"
              >
                {t('重建这个对象的历史', 'Rebuild this object’s history')}
              </RouteLink>
            </li>
          ) : null}
          {nodeId !== null ? (
            <li>
              <ExportProv
                http={http}
                nodeId={nodeId}
                nodeKind={loaded !== null || row.resourceType === 'decision' ? 'decision' : 'other'}
              />
            </li>
          ) : null}
          {row.resourceId !== null && row.resourceType !== null && !narrowed ? (
            <li>
              <RouteLink
                href={auditHref({ resourceType: row.resourceType, resourceId: row.resourceId })}
                testId="audit-row-only"
              >
                {t('只看这个对象的记录', 'Only this object’s records')}
              </RouteLink>
            </li>
          ) : null}
          {objectHref !== undefined ? (
            <li>
              <RouteLink href={objectHref} testId="audit-row-open">
                {t('打开这个对象', 'Open this object')}
              </RouteLink>
            </li>
          ) : null}
        </ul>
      </div>
      <div className="audit-payload">
        <span className="text-3 text-small">{t('负载', 'Payload')}</span>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a long payload scrolls in its own box,
            and the keyboard must reach it (axe: scrollable-region-focusable). */}
        <pre className="code-block pre-wrap" tabIndex={0} data-testid="audit-payload">
          {prettyJsonVisible(auditPayloadShown(row.payload))}
        </pre>
      </div>
    </>
  );
}

/** The request behind the row, as it stands now. */
function RequestFacts({
  request,
  nameOf,
}: {
  readonly request: ActionRequestRow;
  readonly nameOf: (id: string) => string | undefined;
}) {
  const t = useT();
  const person = (id: string) => nameOf(id) ?? t('未知账号', 'Unknown account');
  return (
    <dl className="audit-facts" data-testid="audit-request-facts">
      <dt>{t('请求的动作', 'Requested action')}</dt>
      <dd>{actionKindTagText(request.actionKindTag)}</dd>
      <dt>{t('现在', 'Now')}</dt>
      <dd>
        <StatusChip machine="actionRequest" status={request.status} size="s" />
      </dd>
      <dt>{t('影响级别', 'Impact')}</dt>
      <dd>
        <StatusChip machine="blastRadius" status={request.blastRadius} size="s" />
      </dd>
      {request.onBehalfOf !== undefined ? (
        <>
          <dt>{t('请求来自', 'Requested for')}</dt>
          <dd>
            {person(request.onBehalfOf)} · {formatDateTime(request.requestedAt)}
          </dd>
        </>
      ) : null}
      {request.decidedBy ? (
        <>
          <dt>{t('决定者', 'Decided by')}</dt>
          <dd>
            {person(request.decidedBy)}
            {request.decidedAt ? ` · ${formatDateTime(request.decidedAt)}` : null}
          </dd>
        </>
      ) : null}
      {request.decisionReason ? (
        <>
          <dt>{t('理由', 'Reason')}</dt>
          <dd>
            <span className="pre-wrap">{decisionReasonText(request.decisionReason, t).text}</span>
            <RedactedNote value={request.decisionReason} testId="audit-request-reason-redacted" />
          </dd>
        </>
      ) : null}
      {request.executedAt || request.failedAt ? (
        <>
          <dt>{t('执行', 'Execution')}</dt>
          <dd>
            {request.failedAt
              ? t(
                  `${formatDateTime(request.failedAt)} 失败`,
                  `Failed at ${formatDateTime(request.failedAt)}`,
                )
              : t(
                  `${formatDateTime(request.executedAt)} 完成`,
                  `Done at ${formatDateTime(request.executedAt)}`,
                )}
          </dd>
        </>
      ) : null}
    </dl>
  );
}

/** One node's provenance graph as a PROV-JSON file: the kernel builds it, and audits that it did. */
export function ExportProv({
  http,
  nodeId,
  nodeKind,
  button = false,
}: {
  readonly http: CapabilityCaller;
  readonly nodeId: string;
  readonly nodeKind: 'decision' | 'other' | 'unknown';
  /** In a drawer's footer, where it is the thing to do. */
  readonly button?: boolean;
}) {
  const t = useT();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);

  async function run(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await http.call<ExportProvResult>('export_prov', { nodeId });
      const saved = downloadJson(downloadName('provenance', nodeId), result);
      toast.push({
        tone: saved ? 'ok' : 'warn',
        title: saved
          ? t('已导出 PROV-JSON', 'Exported PROV-JSON')
          : t('浏览器不支持下载', 'Download not supported in this browser'),
      });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {button ? (
        <Button
          size="s"
          onClick={() => void run()}
          aria-busy={busy}
          data-testid="audit-export-prov"
        >
          {t('导出 PROV', 'Export PROV')}
        </Button>
      ) : (
        <button
          type="button"
          className="audit-link"
          onClick={() => void run()}
          aria-busy={busy}
          data-testid="audit-export-prov"
        >
          {t('导出 PROV', 'Export PROV')}
        </button>
      )}
      {error !== null ? (
        <InlineError
          error={error}
          // Legacy 430: a Decision the reader may not see answers exactly like a missing one.
          overrides={{ not_found: decisionNotFoundText(t, nodeKind) }}
          testId="audit-export-prov-error"
        />
      ) : null}
    </>
  );
}
