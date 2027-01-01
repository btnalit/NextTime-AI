import type { AdminAgentStatusWire } from '@nexttime/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAskForAccess } from '../hooks/useAskForAccess.js';
import { useCanOpen } from '../hooks/useCanOpen.js';
import { useCapability, useCapabilityList } from '../hooks/useCapability.js';
import { useFocusWhenKeyLost } from '../hooks/useFocusWhenLost.js';
import { useRoleCan } from '../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../hooks/useWorkspaceIdentity.js';
import { auditTimeParams, isAuditTimeBackwards, isAuditTimeSet } from '../lib/audit-time.js';
import {
  type AuditEntry,
  type AuditRecordRow,
  auditEntryFromHash,
  auditFilterFromEntry,
  auditHref,
  auditListEntry,
  auditShowsReads,
  isEmptyFilter,
} from '../lib/audit.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { isForbiddenError } from '../lib/errors.js';
import { useT } from '../lib/i18n.js';
import { infoTip } from '../lib/info-tips.js';
import { principalShownName } from '../lib/labels.js';
import { breadcrumbFor } from '../lib/nav.js';
import { capabilityHolders } from '../lib/role-holders.js';
import { hrefs, navigate } from '../lib/router.js';
import { useGatekeeperNames, usePrincipalDirectory } from './approvals/useDirectoryNames.js';
import { ApprovalContext } from './audit/ApprovalContext.js';
import { AuditAdvanced } from './audit/AuditAdvanced.js';
import { HistoryDrawer, ProvenanceDrawer } from './audit/AuditDrawers.js';
import { AuditExportDialog } from './audit/AuditExportDialog.js';
import { AuditFilters } from './audit/AuditFilters.js';
import { adminProposalBreakerTarget } from './audit/AuditPayloadNotes.js';
import { AuditRowDetail } from './audit/AuditRowDetail.js';
import { AuditTable } from './audit/AuditTable.js';
import {
  SaveAuditFilterButton,
  SavedAuditFilterList,
  useSavedAuditFilters,
} from './audit/SavedAuditFilters.js';
import { Button } from './kit/button.js';
import { EmptyState } from './kit/empty-state.js';
import { ErrorBanner } from './kit/error-banner.js';
import { Notice } from './kit/notice.js';
import { PageHeader } from './kit/page-header.js';
import { useResolveRefs } from './kit/ref-chip.js';
import { SkeletonRows } from './kit/skeleton.js';

export interface AuditPageProps {
  readonly http: CapabilityCaller;
}

const PAGE_SIZE = 50;

/**
 * components/AuditPage: 审计 (`/govern/audit`; console redesign batch 9d, design round 4 page 5) —
 * the workspace's audit log first: one row of filters over one table, each row opening to its
 * approval, its raw record and where to go from it.
 *
 * The page's state is its address (`lib/audit.ts` `AuditEntry`): the filters, and which drawer is
 * open. The three ways in from other pages are three uses of it: `?nodeId=` opens 溯源 over the
 * list (a fact in a chat, a decision), `?resourceType=&resourceId=` (or `actorPrincipalId`,
 * `action`) filters it, and `?actionRequestId=` filters it to one approval with that request above
 * the table. A filter replaces the address, a drawer adds to it, so going back closes the drawer
 * and then leaves the page.
 *
 * The reads are left out by the kernel (`filter.excludeReads`, a refused read kept: legacy 628,
 * 669), before paging, so a page of writes and decisions is a whole page.
 */
export function AuditPage({ http }: AuditPageProps) {
  const t = useT();
  const canOpen = useCanOpen(http);
  const canReadRequest = useRoleCan(http)('get_action');
  const ask = useAskForAccess(http);
  const { principalId } = useWorkspaceIdentity(http);
  const [entry, setEntry] = useAuditEntry();
  const principals = usePrincipalDirectory(http);
  const gatekeeperNames = useGatekeeperNames(http);
  const saved = useSavedAuditFilters(principalId);
  const [exporting, setExporting] = useState(false);
  const showReadsToggle = useRef<HTMLInputElement>(null);

  const filter = auditFilterFromEntry(entry);
  const showReads = auditShowsReads(entry);
  const list = auditListEntry(entry);
  // C-021: a span counts back from when it was asked for, not from each render.
  const { within, from, to } = entry;
  const time = useMemo(() => auditTimeParams({ within, from, to }, Date.now()), [within, from, to]);
  const params = {
    ...(showReads
      ? isEmptyFilter(filter)
        ? {}
        : { filter }
      : { filter: { ...filter, excludeReads: true } }),
    ...time,
    limit: PAGE_SIZE,
  };
  const audit = useCapabilityList<AuditRecordRow>(http, 'audit_query', params);
  const ready = audit.state.status === 'ready' ? audit.state.data : null;
  const rows = ready?.items ?? [];
  const more = ready?.nextCursor !== undefined;
  // The last page takes 「加载更多」 away: focus goes to the count beside it.
  const loaded = useRef<HTMLSpanElement>(null);
  useFocusWhenKeyLost(ready === null ? null : String(more), (before) =>
    before === 'true' ? loaded.current : null,
  );
  // 「只看这个对象的记录」 goes away as it is followed, and a drawer another page's link opened has
  // nothing to hand focus back to: both leave it on the list, which stands while its rows reload.
  const section = useRef<HTMLElement>(null);
  const focusList = () => section.current?.focus();
  useFocusWhenKeyLost(auditHref(list), () => section.current);
  const forbidden = audit.state.status === 'error' && isForbiddenError(audit.state.error);

  // Names: the member directory where the reader has it, `resolve_refs` for the rest (an auditor
  // reads no member list, and an object has no directory here).
  const unnamed = [
    ...new Set(
      [
        ...rows.flatMap((row) => [row.actorPrincipalId, row.resourceId]),
        filter.actorPrincipalId,
        filter.resourceId,
        entry.historyOf,
      ].filter((id): id is string => typeof id === 'string' && !principals.names.has(id)),
    ),
  ];
  const refs = useResolveRefs(http, unnamed);
  const nameOf = useCallback(
    (id: string): string | undefined => {
      const member = principals.names.get(id);
      if (member !== undefined) return principalShownName(member, t) ?? member;
      const ref = refs.get(id);
      if (!ref?.name) return undefined;
      return ref.kind === 'principal' ? (principalShownName(ref.name, t) ?? ref.name) : ref.name;
    },
    [principals.names, refs, t],
  );

  // S11 AA5a-2 (#956 UX P2-1): a row the rejection breaker refused names its target workspace,
  // from the administrator's own admin agent targets — read only when such a row is loaded and the
  // reader is a platform administrator (no one else reads them); a short id otherwise.
  const adminAgent = useCapability<AdminAgentStatusWire>(
    http,
    'get_admin_agent_status',
    undefined,
    {
      enabled:
        canOpen(hrefs.platformAdminAgent()) === true &&
        rows.some((row) => adminProposalBreakerTarget(row.payload) !== undefined),
    },
  );
  const workspaceNames = useMemo(
    () =>
      new Map(
        adminAgent.state.status === 'ready'
          ? adminAgent.state.data.workspaces.flatMap((trial) =>
              trial.targets.map((target) => [target.workspaceId, target.name] as const),
            )
          : [],
      ),
    [adminAgent.state],
  );

  const open = (over: Pick<AuditEntry, 'nodeId' | 'historyOf'>) =>
    navigate(auditHref({ ...list, ...over }));
  const closeDrawer = () => setEntry(list);

  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('audit', t)}
        title={t('审计', 'Audit')}
        titleInfo={infoTip('auditAppendOnly', t)}
        description={t(
          '本工作区的每一次写操作和被拒的请求。',
          'Every write in this workspace, and every refused request.',
        )}
        more={t(
          '任务、审批和对话里的「查看审计」会带着筛选到这里。只读的调用默认不列出，勾选「显示读操作」一起看。这里只能看和导出，任何人都不能修改或删除审计记录。',
          '“View audit” on a task, an approval or a chat comes here with its filter set. Reads are not listed until “Show reads” is checked. Records can be read and exported here; nobody can change or delete one.',
        )}
        actions={
          rows.length > 0 ? (
            <Button onClick={() => setExporting(true)} data-testid="audit-export">
              {t('导出当前结果…', 'Export these results…')}
            </Button>
          ) : undefined
        }
      />
      {entry.actionRequestId && canReadRequest === false ? (
        // #541 acceptance (coordinator's decision): an auditor may not read an ActionRequest
        // (`get_action` is operator) — say so instead of a 「无法加载」; the log below is already
        // filtered to this request's rows.
        <Notice testId="approval-context-unavailable">
          {t(
            `审批请求本身只有${capabilityHolders('get_action', t)}能打开；下面的审计记录已按这条请求筛选。`,
            `Only ${capabilityHolders('get_action', t, 'or')} can open the request itself; the audit records below are already filtered to it.`,
          )}
        </Notice>
      ) : entry.actionRequestId && canReadRequest === true ? (
        <ApprovalContext
          key={entry.actionRequestId}
          http={http}
          actionRequestId={entry.actionRequestId}
          principalNames={principals.names}
          gatekeeperNames={gatekeeperNames}
          onExplain={(nodeId) => open({ nodeId })}
        />
      ) : null}

      <section
        ref={section}
        tabIndex={-1}
        className="section audit-log"
        aria-label={t('审计记录', 'Audit records')}
        data-testid="audit-log"
      >
        {forbidden ? (
          <EmptyState
            title={t(
              '审计记录只有审计员和工作区所有者能看',
              'Only auditors and the workspace owner see the audit log',
            )}
            body={ask('auditor', 'see')}
            testId="audit-query-forbidden"
          />
        ) : (
          <>
            <AuditFilters
              http={http}
              entry={entry}
              onChange={setEntry}
              principals={principals.rows}
              principalsUnavailable={principals.failed}
              nameOf={nameOf}
              showReadsRef={showReadsToggle}
            >
              {principalId !== null && (!isEmptyFilter(filter) || isAuditTimeSet(entry)) ? (
                <SaveAuditFilterButton
                  sets={saved.sets}
                  onSave={(name) => saved.save(name, savedEntry(entry))}
                />
              ) : null}
            </AuditFilters>
            <SavedAuditFilterList
              sets={saved.sets}
              current={savedEntry(entry)}
              onRemove={saved.remove}
            />
            {audit.state.status === 'loading' ? (
              <SkeletonRows
                count={5}
                label={t('正在加载审计记录…', 'Loading audit records')}
                testId="audit-loading"
              />
            ) : audit.state.status === 'error' ? (
              <ErrorBanner
                error={audit.state.error}
                title={t('审计记录没有加载出来', 'Could not load the audit log')}
                onRetry={() => void audit.reload()}
                testId="audit-query-error"
              />
            ) : rows.length === 0 ? (
              <EmptyState
                title={t('没有匹配的审计记录', 'No matching audit records')}
                // A stretch that ends before it starts holds no reads either; the filters say so.
                {...(showReads || isAuditTimeBackwards(entry)
                  ? {}
                  : {
                      body: t(
                        '读操作默认不列出；勾选「显示读操作」可一并查看。',
                        'Reads are not listed by default; check “Show reads” to include them.',
                      ),
                      action: (
                        <Button
                          size="s"
                          data-testid="audit-empty-show-reads"
                          onClick={() => {
                            setEntry({ ...entry, reads: '1' });
                            // Legacy 479 (same class): this button goes away as the reads show;
                            // focus lands on the toggle that now says they are shown.
                            showReadsToggle.current?.focus();
                          }}
                        >
                          {t('显示读操作', 'Show reads')}
                        </Button>
                      ),
                    })}
                testId="audit-empty"
              />
            ) : (
              <>
                {audit.state.refreshError ? (
                  <ErrorBanner
                    error={audit.state.refreshError}
                    onRetry={() => void audit.reload()}
                  />
                ) : null}
                <AuditTable
                  rows={rows}
                  nameOf={nameOf}
                  workspaceNames={workspaceNames}
                  detail={(row) => (
                    <AuditRowDetail
                      http={http}
                      row={row}
                      entry={entry}
                      nameOf={nameOf}
                      canReadRequest={canReadRequest}
                      canOpen={canOpen}
                    />
                  )}
                />
                <div className="audit-more">
                  <span
                    ref={loaded}
                    tabIndex={-1}
                    className="text-3 text-small"
                    aria-live="polite"
                    data-testid="audit-count"
                  >
                    {more
                      ? t(
                          `已加载 ${rows.length} 条，从新到旧`,
                          `${rows.length} loaded, newest first`,
                        )
                      : t(`共 ${rows.length} 条，从新到旧`, `${rows.length} in all, newest first`)}
                  </span>
                  {more ? (
                    <Button
                      onClick={() => void audit.loadMore()}
                      aria-busy={audit.loadingMore}
                      data-testid="audit-load-more"
                    >
                      {audit.loadingMore ? t('正在加载…', 'Loading…') : t('加载更多', 'Load more')}
                    </Button>
                  ) : null}
                </div>
                {audit.loadMoreError !== null ? (
                  <ErrorBanner
                    error={audit.loadMoreError}
                    title={t('更早的记录没有加载出来', 'Could not load older records')}
                    testId="audit-load-more-error"
                  />
                ) : null}
              </>
            )}
          </>
        )}
      </section>

      <AuditAdvanced
        http={http}
        onExplain={(nodeId) => open({ nodeId })}
        onHistory={(historyOf) => open({ historyOf })}
      />

      <ProvenanceDrawer
        http={http}
        nodeId={entry.nodeId}
        list={list}
        principalNames={principals.names}
        onClose={closeDrawer}
        onFocusLost={focusList}
      />
      <HistoryDrawer
        http={http}
        objectId={entry.nodeId === undefined ? entry.historyOf : undefined}
        nameOf={nameOf}
        onClose={closeDrawer}
        onFocusLost={focusList}
      />
      {exporting ? (
        <AuditExportDialog
          rows={rows}
          filter={{ ...filter, ...time }}
          readsShown={showReads}
          more={more}
          nameOf={nameOf}
          onClose={() => setExporting(false)}
        />
      ) : null}
    </div>
  );
}

/** What a kept set holds: the filters as filters, so one kept from an approval's page still says
 *  which request it is about. */
function savedEntry(entry: AuditEntry): AuditEntry {
  const { reads, within, from, to } = entry;
  return { ...auditFilterFromEntry(entry), reads, within, from, to };
}

/** The page's state from its address, followed as links change it; setting it replaces the
 *  address, which fires no `hashchange`. */
function useAuditEntry(): readonly [AuditEntry, (next: AuditEntry) => void] {
  const [entry, setEntry] = useState<AuditEntry>(() => auditEntryFromHash(window.location.hash));
  useEffect(() => {
    const sync = () => {
      const { hash } = window.location;
      if (hash.split('?')[0] === hrefs.audit()) setEntry(auditEntryFromHash(hash));
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const replace = useCallback((next: AuditEntry) => {
    const href = auditHref(next);
    window.history.replaceState(window.history.state, '', href);
    setEntry(auditEntryFromHash(href));
  }, []);
  return [entry, replace];
}
