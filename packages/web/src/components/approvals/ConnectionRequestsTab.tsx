import { useCallback, useMemo } from 'react';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type ConnectionRequestRow, requestTargetText } from '../../lib/connections.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { transportKindLabel } from '../../lib/labels.js';
import { hrefs } from '../../lib/router.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon } from '../kit/icon.js';
import { RefChip } from '../kit/ref-chip.js';
import { RouteLink } from '../kit/route-link.js';
import { SkeletonRows } from '../kit/skeleton.js';

/**
 * components/approvals/ConnectionRequestsTab (console redesign batch 3, D3): 审批中心's 连接申请 —
 * the requests waiting for this workspace's owner to connect a system, or to enable a platform one
 * here, oldest first. The queue only: each request is answered where it always was, in 系统与授权
 * (`?complete=<id>` opens 完成连接 on it; a platform instance is enabled from its row), so the
 * connection forms and the credentials they take stay in one place. The full history, filters and
 * cancelling are there too.
 */
export function ConnectionRequestsTab({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const can = useRoleCan(http);
  const reads = can('list_connection_requests');
  const load = useCallback(
    (): Promise<readonly ConnectionRequestRow[]> =>
      reads === true
        ? http
            .call<{ items: readonly ConnectionRequestRow[] }>('list_connection_requests', {})
            .then((result) => result.items)
        : reads === false
          ? Promise.resolve([])
          : new Promise<never>(() => undefined),
    [http, reads],
  );
  const requests = useResource(load);
  const open = useMemo(
    () =>
      requests.state.status === 'ready'
        ? [...requests.state.data]
            .filter((row) => row.status === 'requested')
            .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
        : [],
    [requests.state],
  );

  if (requests.state.status === 'loading') {
    return (
      <SkeletonRows count={3} label={t('正在读取连接申请…', 'Loading connection requests…')} />
    );
  }
  if (requests.state.status === 'error') {
    return (
      <ErrorBanner
        error={requests.state.error}
        title={t('读不到连接申请', 'Could not read the connection requests')}
        onRetry={() => void requests.reload()}
      />
    );
  }
  if (open.length === 0) {
    return (
      <EmptyState
        title={t('没有等你处理的连接申请', 'No connection requests are waiting for you')}
        body={
          <RouteLink href={hrefs.systems()}>
            {t('在系统与授权里看全部申请', 'See every request in Systems & access')}
          </RouteLink>
        }
        testId="approvals-requests-empty"
      />
    );
  }
  return (
    <ul className="approval-requests" aria-label={t('连接申请', 'Connection requests')}>
      {open.map((row) => {
        const subject =
          row.gateInstance !== undefined
            ? requestTargetText(row, t)
            : `${transportKindLabel(row.kind, t)} · ${requestTargetText(row, t)}`;
        return (
          <li key={row.id} className="approval-request" data-testid="approvals-request-row">
            <span className="approval-request-mark" aria-hidden="true">
              <Icon name="connections" size="s" />
            </span>
            <span className="approval-request-text">
              <span className="approval-request-subject">{subject}</span>
              <span className="approval-request-meta">
                {t('申请人', 'Asked by')}{' '}
                <RefChip kind="principal" id={row.requestedBy} http={http} size="s" /> ·{' '}
                <time dateTime={row.requestedAt} title={formatDateTime(row.requestedAt)}>
                  {formatRelative(row.requestedAt, t)}
                </time>
              </span>
            </span>
            <RouteLink
              href={
                row.gateInstance !== undefined
                  ? hrefs.systems()
                  : hrefs.completeConnectionRequest(row.id)
              }
              testId={`approvals-request-open-${row.id}`}
            >
              {row.gateInstance !== undefined
                ? t('去启用', 'Enable it')
                : t('去完成连接', 'Complete it')}
            </RouteLink>
          </li>
        );
      })}
    </ul>
  );
}
