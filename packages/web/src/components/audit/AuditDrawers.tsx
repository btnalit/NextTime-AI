import type { ExplainResultWire, FactWire, ObjectWire } from '@nexttime/shared';
import { type ReactNode, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapability } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { auditTime } from '../../lib/audit-result.js';
import {
  type AuditEntry,
  type AuditRecordRow,
  auditRefusal,
  explainView,
  isReadAuditAction,
} from '../../lib/audit.js';
import { recordActionLabel } from '../../lib/capability-labels.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { decisionNotFoundText } from '../../lib/decision-visibility.js';
import { isForbiddenError } from '../../lib/errors.js';
import { prettyJsonVisible, redactSensitive, shortId } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import { auditResourceTypeLabel } from '../../lib/labels.js';
import { capabilityHolders } from '../../lib/role-holders.js';
import { DrawerClose } from '../kit/drawer-close.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { FilterCheckbox } from '../kit/filter-bar.js';
import { InfoTip } from '../kit/info-tip.js';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '../kit/sheet.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { AuditResultChip } from './AuditResultChip.js';
import { ExportProv } from './AuditRowDetail.js';
import { ExplainResultView } from './ExplainResultView.js';

function AuditDrawer({
  open,
  title,
  subtitle,
  onClose,
  onFocusLost,
  testId,
  footer,
  children,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly subtitle?: ReactNode;
  readonly onClose: () => void;
  /** It closed with nothing to hand focus back to: a link from another page opened it. */
  readonly onFocusLost: () => void;
  readonly testId: string;
  readonly footer?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SheetContent
        size="wide"
        className="audit-drawer"
        data-testid={testId}
        aria-describedby={subtitle === undefined ? undefined : `${testId}-about`}
        onCloseAutoFocus={() => {
          // After the sheet has handed focus back to what opened it, if anything did.
          queueMicrotask(() => {
            const active = document.activeElement;
            if (active === null || active === document.body) onFocusLost();
          });
        }}
      >
        <SheetHeader>
          <div className="drawer-title-row">
            <SheetTitle>{title}</SheetTitle>
            <DrawerClose onClose={onClose} />
          </div>
          {subtitle !== undefined ? (
            <SheetDescription id={`${testId}-about`}>{subtitle}</SheetDescription>
          ) : null}
        </SheetHeader>
        {children}
        {footer !== undefined ? <SheetFooter>{footer}</SheetFooter> : null}
      </SheetContent>
    </Sheet>
  );
}

/**
 * components/audit/AuditDrawers (console redesign batch 9d, design round 4 page 5 note 3): what
 * opens over the audit list: 「溯源」 (`explain`: a fact, a decision or an activity, and the chain
 * behind it) and 「对象的历史」 (`reconstruct`). Each is in the address, so a link from a chat, a
 * task or the graph opens the same drawer, and going back closes it.
 */
export function ProvenanceDrawer({
  http,
  nodeId,
  list,
  principalNames,
  onClose,
  onFocusLost,
}: {
  readonly http: CapabilityCaller;
  readonly nodeId: string | undefined;
  /** The list it stands over: a link to another node keeps it. */
  readonly list: AuditEntry;
  readonly principalNames?: ReadonlyMap<string, string>;
  readonly onClose: () => void;
  readonly onFocusLost: () => void;
}) {
  const t = useT();
  const canOpen = useCanOpen(http);
  const canExport = useRoleCan(http)('export_prov');
  const explain = useCapability<ExplainResultWire>(
    http,
    'explain',
    { nodeId },
    { enabled: nodeId !== undefined },
  );
  const result = explain.state.status === 'ready' ? explain.state.data : null;
  const view = result !== null ? explainView(result) : null;
  return (
    <AuditDrawer
      open={nodeId !== undefined}
      title={t('溯源', 'Provenance')}
      subtitle={t('谁让谁做的，依据从哪里来', 'Who had whom do it, and what it rests on')}
      onClose={onClose}
      onFocusLost={onFocusLost}
      testId="audit-provenance"
      footer={
        nodeId === undefined || view === null ? undefined : canExport !== false ? (
          <span className="with-info-tip">
            <ExportProv
              button
              http={http}
              nodeId={nodeId}
              nodeKind={view.nodeType === 'decision' ? 'decision' : 'other'}
            />
            <InfoTip topic={infoTip('provExport', t).topic} className="field-info">
              {infoTip('provExport', t).text}
            </InfoTip>
          </span>
        ) : (
          <span className="text-3 text-small" data-testid="audit-export-prov-refused">
            {t(
              `导出溯源只有${capabilityHolders('export_prov', t)}能做。`,
              `Only ${capabilityHolders('export_prov', t)} can export provenance.`,
            )}
          </span>
        )
      }
    >
      {explain.state.status === 'error' ? (
        <ErrorBanner
          error={explain.state.error}
          title={t('这一条的溯源没有读到', 'Could not load this provenance')}
          // Legacy 421: a Decision the reader may not see answers exactly like a missing one.
          overrides={{ not_found: decisionNotFoundText(t) }}
          onRetry={() => void explain.reload()}
          testId="explain-error"
        />
      ) : view === null ? (
        <SkeletonRows
          count={4}
          label={t('正在读取溯源', 'Loading provenance')}
          testId="explain-loading"
        />
      ) : (
        <ExplainResultView
          http={http}
          view={view}
          raw={result}
          list={list}
          principalNames={principalNames}
          canOpen={canOpen}
        />
      )}
    </AuditDrawer>
  );
}

interface Reconstructed {
  readonly object: ObjectWire | null;
  readonly facts: readonly FactWire[];
  readonly auditRecords: readonly AuditRecordRow[];
}

export function HistoryDrawer({
  http,
  objectId,
  nameOf,
  onClose,
  onFocusLost,
}: {
  readonly http: CapabilityCaller;
  readonly objectId: string | undefined;
  readonly nameOf: (id: string) => string | undefined;
  readonly onClose: () => void;
  readonly onFocusLost: () => void;
}) {
  const t = useT();
  const history = useCapability<Reconstructed>(
    http,
    'reconstruct',
    { entityId: objectId },
    { enabled: objectId !== undefined },
  );
  const data = history.state.status === 'ready' ? history.state.data : null;
  const error = history.state.status === 'error' ? history.state.error : null;
  const kind = data?.auditRecords[0]?.resourceType;
  return (
    <AuditDrawer
      open={objectId !== undefined}
      title={t('对象的历史', 'Object history')}
      subtitle={
        objectId !== undefined ? (
          <span data-volatile="">
            {[kind ? auditResourceTypeLabel(kind, t) : '', nameOf(objectId) ?? shortId(objectId)]
              .filter(Boolean)
              .join(' ')}
          </span>
        ) : undefined
      }
      onClose={onClose}
      onFocusLost={onFocusLost}
      testId="audit-history"
    >
      {error !== null ? (
        isForbiddenError(error) ? (
          <EmptyState
            title={t(
              `重建历史只有${capabilityHolders('reconstruct', t)}能做`,
              `Only ${capabilityHolders('reconstruct', t)} can rebuild a history`,
            )}
            testId="reconstruct-forbidden"
          />
        ) : (
          <ErrorBanner
            error={error}
            title={t('这个对象的历史没有读到', 'Could not rebuild this history')}
            onRetry={() => void history.reload()}
            testId="reconstruct-error"
          />
        )
      ) : data === null ? (
        <SkeletonRows
          count={4}
          label={t('正在重建历史', 'Rebuilding the history')}
          testId="reconstruct-loading"
        />
      ) : (
        <div className="stack" data-testid="reconstruct-result">
          <p className="text-small">
            {data.object !== null
              ? t(
                  `图谱里现在有这个对象（${data.object.objectType}），连着 ${data.facts.length} 条有效的事实。`,
                  `The graph holds this object (${data.object.objectType}) with ${data.facts.length} current fact(s).`,
                )
              : t(
                  '它不是图谱里的对象，历史就是下面这些审计记录。',
                  'It is not an object of the graph; its history is the audit records below.',
                )}
          </p>
          <HistoryRecords key={objectId} records={data.auditRecords} nameOf={nameOf} />
          <details className="platform-audit-payload">
            <summary>{t('原始数据', 'Raw data')}</summary>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrolls in its own box. */}
            <pre className="code-block pre-wrap" tabIndex={0} data-testid="reconstruct-raw">
              {prettyJsonVisible(redactSensitive(data))}
            </pre>
          </details>
        </div>
      )}
    </AuditDrawer>
  );
}

/** `reconstruct` answers the newest records only (the kernel's `MAX_RECONSTRUCT_AUDIT_RECORDS`),
 *  and its result does not say when it stopped there. */
const HISTORY_RECORDS_MAX = 1000;

/** What was done to the object, newest first. Looking at it is not its history: the reads are left
 *  out until asked for, a refused one kept, as in the list. */
function HistoryRecords({
  records,
  nameOf,
}: {
  readonly records: readonly AuditRecordRow[];
  readonly nameOf: (id: string) => string | undefined;
}) {
  const t = useT();
  const [showReads, setShowReads] = useState(false);
  const isRead = (record: AuditRecordRow) =>
    isReadAuditAction(record.action) && auditRefusal(record.payload) === null;
  const reads = records.filter(isRead).length;
  const shown = showReads ? records : records.filter((record) => !isRead(record));
  return (
    <>
      {reads > 0 ? (
        <FilterCheckbox
          label={t(`显示读操作（${reads} 条）`, `Show reads (${reads})`)}
          checked={showReads}
          onChange={setShowReads}
          data-testid="reconstruct-show-reads"
        />
      ) : null}
      {records.length >= HISTORY_RECORDS_MAX ? (
        <p className="text-3 text-small" data-testid="reconstruct-capped">
          {t(
            `只取了最近的 ${HISTORY_RECORDS_MAX} 条记录，更早的不在这里。`,
            `Only the newest ${HISTORY_RECORDS_MAX} records were read; older ones are not here.`,
          )}
        </p>
      ) : null}
      {shown.length === 0 ? (
        <p className="text-3 text-small" data-testid="reconstruct-empty">
          {reads >= HISTORY_RECORDS_MAX
            ? t(
                `这 ${HISTORY_RECORDS_MAX} 条里都是读操作。`,
                `All ${HISTORY_RECORDS_MAX} are reads.`,
              )
            : reads > 0
              ? t('没有改动过它的记录，只有读操作。', 'Nothing changed it; there are only reads.')
              : t('没有直接改过它的审计记录。', 'No audit record names it directly.')}
        </p>
      ) : (
        <ol className="audit-history-list" data-testid="reconstruct-records">
          {shown.map((record) => (
            <li key={record.id}>
              <time className="audit-time text-3" dateTime={record.createdAt} data-volatile="">
                {auditTime(record.createdAt).text}
              </time>
              <span>
                {nameOf(record.actorPrincipalId) ?? shortId(record.actorPrincipalId)}{' '}
                {recordActionLabel(record, t)}
              </span>
              <AuditResultChip row={record} />
            </li>
          ))}
        </ol>
      )}
    </>
  );
}
