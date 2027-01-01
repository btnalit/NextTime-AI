import type { PlatformAuditRecordWire, PlatformWorkspaceWire, UserWire } from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCapabilityList } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import {
  auditPayloadShown,
  formatAuditActor,
  formatDateTime,
  formatRelative,
  prettyJsonVisible,
  shortId,
} from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { auditResourceTypeLabel } from '../../lib/labels.js';
import { breadcrumbFor } from '../../lib/nav.js';
import {
  PLATFORM_ITSELF,
  type PlatformAuditEntry,
  isPlatformAuditHash,
  platformAuditEntryFromHash,
  platformAuditFilter,
  platformAuditHref,
  platformAuditMemberUserId,
  platformAuditRow,
  platformAuditShowsReads,
} from '../../lib/platform-audit.js';
import { AuditExportDialog } from '../audit/AuditExportDialog.js';
import { AuditTable } from '../audit/AuditTable.js';
import { CopyButton } from '../kit/copy-button.js';
import { PageHeader } from '../kit/page-header.js';
import { RouteLink } from '../kit/route-link.js';
import { Button } from '../ui/Button.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { PlatformAuditFilters } from './audit/PlatformAuditFilters.js';

export interface PlatformAuditPageProps {
  readonly http: CapabilityCaller;
}

const PAGE_SIZE = 50;

/**
 * components/platform/PlatformAuditPage: 平台审计 Platform audit (`/platform/audit`, design doc
 * §6.7) — `platform_audit_query`, the `workspace_id is null` audit stream (every platform-scope
 * call, one row each). Reachable only for `platformRole === 'admin'` (gated in `App.tsx`'s
 * `Routed`).
 *
 * Console redesign batch 10c: the workspace audit's table, result chips, notes and export
 * (`components/audit/*`, batch 9d), under the platform's own filters (`PlatformAuditFilters`). The
 * filter is in the address and takes effect as it is chosen. Pure reads are left out by the kernel
 * (`excludeReads`, legacy 669) before paging, so a page of writes is a whole page.
 *
 * A row's actor and object are named from `list_users` and `list_workspaces`; what neither names
 * shows a shortened id, never a whole one.
 */
export function PlatformAuditPage({ http }: PlatformAuditPageProps) {
  const t = useT();
  const [entry, setEntry] = usePlatformAuditEntry();
  const [exporting, setExporting] = useState(false);
  const showReadsToggle = useRef<HTMLInputElement>(null);
  const showReads = platformAuditShowsReads(entry);
  const filtered = Object.keys(platformAuditFilter(entry)).length > 0;

  const params = useMemo(
    () => ({
      limit: PAGE_SIZE,
      ...platformAuditFilter(entry),
      ...(showReads ? {} : { excludeReads: true }),
    }),
    [entry, showReads],
  );
  const audit = useCapabilityList<PlatformAuditRecordWire>(http, 'platform_audit_query', params);
  const workspaces = useCapabilityList<PlatformWorkspaceWire>(http, 'list_workspaces', {});
  const workspaceRows = workspaces.state.status === 'ready' ? workspaces.state.data.items : [];
  const workspaceNames = useMemo(
    () => new Map(workspaceRows.map((row) => [row.id, row.name])),
    [workspaceRows],
  );

  const knownUsers = useRef(new Map<string, string>());
  const [, namesChanged] = useState(0);
  const rememberUsers = useCallback((users: readonly UserWire[]) => {
    for (const user of users) {
      knownUsers.current.set(user.id, `${user.displayName} (${user.login})`);
    }
    namesChanged((n) => n + 1);
  }, []);
  const userName = (id: string) => knownUsers.current.get(id);

  const rows = audit.state.status === 'ready' ? audit.state.data.items : [];
  const more = audit.state.status === 'ready' && audit.state.data.nextCursor !== undefined;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const logins = new Map(
    rows.flatMap((row) =>
      row.actorUserId && row.actorLogin ? [[row.actorUserId, row.actorLogin] as const] : [],
    ),
  );
  const memberUsers = new Map(
    rows.flatMap((row) => {
      const userId = platformAuditMemberUserId(row);
      return row.resourceId && userId ? [[row.resourceId, userId] as const] : [];
    }),
  );
  /** A user's, a member's or a workspace's name; `''` and `PLATFORM_ITSELF` are rows nobody signed. */
  function nameOf(id: string): string | undefined {
    if (id === '' || id === PLATFORM_ITSELF) {
      return formatAuditActor({ actorLogin: null, actorUserId: null, actingThrough: id }, t);
    }
    const userId = memberUsers.get(id) ?? id;
    return userName(userId) ?? logins.get(userId) ?? workspaceNames.get(id);
  }
  const tableRows = rows.map(platformAuditRow);

  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('platformAudit', t)}
        title={t('平台审计', 'Platform audit')}
        description={t(
          '在平台管理里，谁在什么时候改了什么。',
          'Who changed what in platform administration, and when.',
        )}
        more={t(
          '每一次平台范围的调用都有一条，按时间从新到旧；默认隐藏纯读操作，被拦下的读取除外。工作区里发生的事在各工作区自己的「审计」里。',
          'Every platform-scope call has a record, newest first; pure reads are hidden by default, except the refused ones. What happens inside a workspace is in that workspace’s own Audit.',
        )}
        actions={
          rows.length > 0 ? (
            <Button
              variant="secondary"
              onClick={() => setExporting(true)}
              data-testid="platform-audit-export"
            >
              {t('导出当前结果', 'Export these results')}
            </Button>
          ) : undefined
        }
      />

      <PlatformAuditFilters
        http={http}
        entry={entry}
        onChange={setEntry}
        workspaces={workspaceRows}
        userName={userName}
        onUsers={rememberUsers}
        showReadsRef={showReadsToggle}
      />

      {audit.state.status === 'loading' ? (
        <SkeletonRows
          count={5}
          label={t('正在加载平台审计…', 'Loading platform audit')}
          testId="platform-audit-loading"
        />
      ) : audit.state.status === 'error' ? (
        <ErrorBanner
          error={audit.state.error}
          title={t('无法加载平台审计', 'Could not load the platform audit')}
          onRetry={() => void audit.reload()}
          testId="platform-audit-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="search"
          title={t('没有匹配的平台审计记录', 'No matching platform audit rows')}
          {...(showReads
            ? filtered
              ? {
                  body: t(
                    '现在带着筛选条件，可以清除几项再看。',
                    'Filters are on; clear some to see more.',
                  ),
                }
              : {}
            : {
                body: filtered
                  ? t(
                      '现在带着筛选条件，可以清除几项再看；读操作默认也不列出，勾选「显示读操作」可一并查看。',
                      'Filters are on; clear some to see more. Reads are not listed by default either; check “Show reads” to include them.',
                    )
                  : t(
                      '读操作默认不列出；勾选「显示读操作」可一并查看。',
                      'Reads are not listed by default; check “Show reads” to include them.',
                    ),
                action: (
                  <Button
                    variant="secondary"
                    size="s"
                    data-testid="platform-audit-empty-show-reads"
                    onClick={() => {
                      setEntry({ ...entry, reads: '1' });
                      // Legacy 479 (same class): this button goes away as the reads show; focus
                      // lands on the toggle that now says they are shown.
                      showReadsToggle.current?.focus();
                    }}
                  >
                    {t('显示读操作', 'Show reads')}
                  </Button>
                ),
              })}
          testId="platform-audit-empty"
        />
      ) : (
        <AuditTable
          idPrefix="platform-audit"
          rows={tableRows}
          nameOf={nameOf}
          workspaceNames={workspaceNames}
          detail={(row) => {
            const record = byId.get(row.id);
            return record ? (
              <PlatformAuditDetail row={record} nameOf={nameOf} entry={entry} />
            ) : null;
          }}
        />
      )}

      {more ? (
        <div className="audit-more">
          <Button
            variant="secondary"
            loading={audit.loadingMore}
            onClick={() => void audit.loadMore()}
          >
            {t('加载更多', 'Load more')}
          </Button>
        </div>
      ) : null}
      {audit.loadMoreError !== null ? (
        <ErrorBanner
          error={audit.loadMoreError}
          title={t('无法加载更多平台审计记录', 'Could not load more platform audit rows')}
          testId="platform-audit-load-more-error"
        />
      ) : null}
      {exporting ? (
        <AuditExportDialog
          name="platform-audit"
          rows={tableRows}
          records={rows}
          filter={platformAuditFilter(entry)}
          readsShown={showReads}
          more={more}
          nameOf={nameOf}
          onClose={() => setExporting(false)}
        />
      ) : null}
    </div>
  );
}

/** What an open row says beyond the table: its raw names and payload, and the other records about
 *  the same user or workspace. */
function PlatformAuditDetail({
  row,
  nameOf,
  entry,
}: {
  readonly row: PlatformAuditRecordWire;
  readonly nameOf: (id: string) => string | undefined;
  readonly entry: PlatformAuditEntry;
}) {
  const t = useT();
  const related = relatedRecords(row, entry, t);
  return (
    <>
      <div className="audit-detail-top">
        <div className="audit-detail-facts">
          <dl className="audit-facts">
            <dt>{t('时间', 'Time')}</dt>
            <dd data-volatile="">
              {formatDateTime(row.createdAt)} · {formatRelative(row.createdAt, t)}
            </dd>
            <dt>{t('动作名', 'Action name')}</dt>
            <dd className="mono">{row.action}</dd>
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
                    ) : null}
                    <span className="mono text-3" data-volatile="">
                      {shortId(row.resourceId)}
                    </span>
                    <CopyButton value={row.resourceId} label={t('对象的编号', 'the object’s id')} />
                  </span>
                </dd>
              </>
            ) : null}
          </dl>
        </div>
        {related !== null ? (
          <ul className="audit-detail-links">
            <li>
              <RouteLink href={related.href} testId="platform-audit-row-only">
                {related.label}
              </RouteLink>
            </li>
          </ul>
        ) : null}
      </div>
      <div className="audit-payload">
        <span className="text-3 text-small">{t('负载', 'Payload')}</span>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a long payload scrolls in its own box,
            and the keyboard must reach it (axe: scrollable-region-focusable). */}
        <pre className="code-block pre-wrap" tabIndex={0} data-testid="platform-audit-payload">
          {prettyJsonVisible(auditPayloadShown(row.payload))}
        </pre>
      </div>
    </>
  );
}

function relatedRecords(
  row: PlatformAuditRecordWire,
  entry: PlatformAuditEntry,
  t: Translate,
): { readonly href: string; readonly label: string } | null {
  const id = row.resourceId;
  if (id === null) return null;
  const userId = row.resourceType === 'user' ? id : platformAuditMemberUserId(row);
  if (userId !== undefined && entry.targetUserId !== userId) {
    return {
      href: platformAuditHref({ targetUserId: userId }),
      label: t('只看这个用户的记录', 'Only this user’s records'),
    };
  }
  if (row.resourceType === 'workspace' && entry.targetWorkspaceId !== id) {
    return {
      href: platformAuditHref({ targetWorkspaceId: id }),
      label: t('只看这个工作区的记录', 'Only this workspace’s records'),
    };
  }
  return null;
}

/** The page's filter from its address, followed as links change it; setting it replaces the
 *  address, which fires no `hashchange`. */
function usePlatformAuditEntry(): readonly [
  PlatformAuditEntry,
  (next: PlatformAuditEntry) => void,
] {
  const [entry, setEntry] = useState<PlatformAuditEntry>(() =>
    platformAuditEntryFromHash(window.location.hash),
  );
  useEffect(() => {
    const sync = () => {
      const { hash } = window.location;
      if (isPlatformAuditHash(hash)) setEntry(platformAuditEntryFromHash(hash));
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const replace = useCallback((next: PlatformAuditEntry) => {
    const href = platformAuditHref(next);
    window.history.replaceState(window.history.state, '', href);
    setEntry(platformAuditEntryFromHash(href));
  }, []);
  return [entry, replace];
}
