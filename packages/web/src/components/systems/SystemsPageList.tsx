import type {
  AvailableGateInstanceWire,
  EnableGateInstanceResultWire,
  ExecutionReadinessGateWire,
} from '@nexttime/shared';
import type { ReactNode } from 'react';
import type { CapabilityCaller } from '../../lib/clients.js';
import { shortId } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { EnableGateConfirm } from '../connect/EnableGateConfirm.js';
import { EmptyState } from '../kit/empty-state.js';
import { FilterSearch } from '../kit/filter-bar.js';
import { List, ListRow } from '../kit/list-row.js';
import { RouteLink } from '../kit/route-link.js';
import { StatusChip } from '../kit/status-chip.js';
import { gateHealthDown } from '../readiness/useExecutionReadiness.js';
import { useGovernanceDriftCount } from './GovernanceDriftNotice.js';
import type { SystemAccessHealth } from './SystemAccessDetail.js';
import type { SystemAccessDirectory } from './SystemAccessGrants.js';
import { downNow, gateStatusLabel, gateSuspendedLabel } from './SystemAccessReachability.js';

export interface SystemsPageListProps {
  readonly http: CapabilityCaller;
  readonly gates: readonly ExecutionReadinessGateWire[];
  /** The search, held by the page: the open system follows it (`systemsNamed`). */
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly selectedId: string | undefined;
  readonly onSelect: (gatekeeperId: string) => void;
  readonly healthOf: (gatekeeperId: string) => SystemAccessHealth;
  readonly directoryOf: (gatekeeperId: string) => SystemAccessDirectory;
  /** Legacy 716: gates whose move to a new address awaits a platform administrator (owners only). */
  readonly movePending: ReadonlySet<string>;
  /** The reader may align a gate's Operations — then the list marks the ones that need it. */
  readonly readsDrift: boolean;
  /** Changes when an align ran, so those marks are read again. */
  readonly driftRevision: number;
  /** Platform instances this workspace has not enabled yet. */
  readonly notEnabled: readonly AvailableGateInstanceWire[];
  readonly canEnable: boolean;
  readonly platformAdmin: boolean;
  readonly onEnabled: (
    row: AvailableGateInstanceWire,
    result: EnableGateInstanceResultWire,
  ) => void;
}

/** With fewer systems than this the whole list is in view, and a search box only takes room. */
const SEARCH_FROM = 6;
/** How many instances waiting to be enabled the list names before pointing to 「可启用」. */
const NOT_ENABLED_SHOWN = 3;

/** The systems whose name holds `query`; all of them for an empty one. */
export function systemsNamed(
  gates: readonly ExecutionReadinessGateWire[],
  query: string,
): readonly ExecutionReadinessGateWire[] {
  const wanted = query.trim().toLowerCase();
  return wanted === '' ? gates : gates.filter((g) => g.name.toLowerCase().includes(wanted));
}

/**
 * components/systems/SystemsPageList: the systems of this workspace, beside the open one's detail
 * (round-4 design, 系统与授权). A row is a name, whether the system answers, how much it offers and
 * how many are granted it; what needs someone (refused calls, a classification to align, a move
 * awaiting approval, a system the reader cannot use) is marked under them, on a line of its own
 * that wraps, so a long name or two marks at once never squeeze the row (legacy 1240). Platform
 * instances not enabled here yet follow, with 「启用…」 in place for an owner.
 */
export function SystemsPageList({
  http,
  gates,
  query,
  onQuery,
  selectedId,
  onSelect,
  healthOf,
  directoryOf,
  movePending,
  readsDrift,
  driftRevision,
  notEnabled,
  canEnable,
  platformAdmin,
  onEnabled,
}: SystemsPageListProps) {
  const t = useT();
  const shown = systemsNamed(gates, query);
  const named = new Map<string, number>();
  for (const gate of gates) named.set(gate.name, (named.get(gate.name) ?? 0) + 1);
  return (
    <div className="systems-list">
      {gates.length >= SEARCH_FROM ? (
        <FilterSearch
          label={t('按名称找系统', 'Find a system by name')}
          placeholder={t('找系统…', 'Find a system…')}
          value={query}
          onChange={onQuery}
          data-testid="systems-search"
        />
      ) : null}
      {shown.length === 0 ? (
        <EmptyState
          variant="inline"
          title={t('没有叫这个名字的系统', 'No system by that name')}
          testId="systems-search-empty"
        />
      ) : (
        <List ariaLabel={t('已接入的系统', 'Connected systems')} className="systems-rows">
          {shown.map((gate) => (
            <SystemRow
              key={gate.gateId}
              http={http}
              gate={gate}
              sameName={(named.get(gate.name) ?? 0) > 1}
              healthInfo={healthOf(gate.gateId)}
              directory={directoryOf(gate.gateId)}
              movePending={movePending.has(gate.gateId)}
              readsDrift={readsDrift}
              driftRevision={driftRevision}
              selected={gate.gateId === selectedId}
              onSelect={() => onSelect(gate.gateId)}
            />
          ))}
        </List>
      )}
      {notEnabled.length > 0 ? (
        <section className="systems-waiting" aria-labelledby="systems-waiting-title">
          <h2 id="systems-waiting-title" className="systems-waiting-title">
            {t('平台已提供、本工作区还没启用', 'Provided by the platform, not enabled here yet')}
          </h2>
          <ul className="systems-waiting-list">
            {notEnabled.slice(0, NOT_ENABLED_SHOWN).map((row) => (
              <li
                key={row.gateId}
                className="systems-waiting-row"
                data-testid="systems-waiting-row"
              >
                <span className="systems-row-name">{row.displayName}</span>
                {/* The same conditions as the row in 「可启用」, which says why an instance cannot be
                    enabled; here it only has no button. */}
                {canEnable && row.status === 'enabled' && row.operationCount > 0 ? (
                  <EnableGateConfirm
                    http={http}
                    gateId={row.gateId}
                    gateDisplayName={row.displayName}
                    label={t('启用…', 'Enable…')}
                    variant="secondary"
                    platformAdmin={platformAdmin}
                    onEnabled={(result) => onEnabled(row, result)}
                    testId={`systems-enable-${row.gateId}`}
                  />
                ) : null}
              </li>
            ))}
          </ul>
          <RouteLink href={hrefs.systemsTab('available')} testId="systems-waiting-more">
            {notEnabled.length > NOT_ENABLED_SHOWN
              ? t(`查看全部 ${notEnabled.length} 个`, `See all ${notEnabled.length}`)
              : t('在「可启用」里查看', 'See them under Available')}
          </RouteLink>
        </section>
      ) : null}
    </div>
  );
}

function SystemRow({
  http,
  gate,
  sameName,
  healthInfo,
  directory,
  movePending,
  readsDrift,
  driftRevision,
  selected,
  onSelect,
}: {
  readonly http: CapabilityCaller;
  readonly gate: ExecutionReadinessGateWire;
  /** Another system has this name too: the row says its short id, as the detail does. */
  readonly sameName: boolean;
  readonly healthInfo: SystemAccessHealth;
  readonly directory: SystemAccessDirectory;
  readonly movePending: boolean;
  readonly readsDrift: boolean;
  readonly driftRevision: number;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const t = useT();
  const drift = useGovernanceDriftCount(
    http,
    readsDrift && gate.reason !== 'detached' ? healthInfo.platformGateId : undefined,
    driftRevision,
  );
  const suspended = gate.reason === 'suspended_by_platform';
  const detached = gate.reason === 'detached';
  // When every call is refused the row already reads 「你：用不了」 for that reason.
  const refused =
    gate.reason === 'definition_mismatch' || detached ? 0 : gate.definitionMismatch.length;
  const marks: ReactNode[] = [];
  if (refused > 0) {
    marks.push(
      <span
        key="refused"
        className="chip chip-s chip-warn"
        data-testid="gatekeeper-refused-operations"
      >
        {t(`${refused} 个动作被拒`, `${refused} action${refused === 1 ? '' : 's'} refused`)}
      </span>,
    );
  }
  if (drift > 0) {
    marks.push(
      <span key="drift" className="chip chip-s chip-warn" data-testid="gatekeeper-drift-mark">
        {t(`${drift} 个分类待对齐`, `${drift} to align`)}
      </span>,
    );
  }
  if (movePending) {
    marks.push(
      <span
        key="move"
        className="chip chip-s chip-info"
        data-testid="gatekeeper-address-change-pending-label"
      >
        {t('换地址待审批', 'Move awaiting approval')}
      </span>,
    );
  }
  // Legacy 872: a gate that does not answer is down for everyone, which its health already says.
  if (
    gate.status === 'unreachable' &&
    !suspended &&
    !detached &&
    !gateHealthDown(healthInfo.health)
  ) {
    marks.push(
      <span key="me" className="chip chip-s chip-warn" data-testid="gatekeeper-row-unusable">
        {t(`你：${gateStatusLabel(gate.status, t)}`, `You: ${gateStatusLabel(gate.status, t)}`)}
      </span>,
    );
  }
  return (
    <ListRow
      testId="gatekeeper-card"
      data={{ 'data-gatekeeper-id': gate.gateId }}
      selected={selected}
      onSelect={onSelect}
      className="systems-row"
    >
      <span className="systems-row-line">
        <span className="systems-row-name" title={gate.name}>
          {gate.name}
        </span>
        {suspended ? (
          // Legacy 675: said in the list itself; the detail says when, why and who lifts it.
          <span className="chip chip-s chip-warn" data-testid="gatekeeper-platform-suspended-tag">
            {gateSuspendedLabel(t)}
          </span>
        ) : detached ? (
          // C-011: nobody here can call it, and nothing is wrong with it — so not a warning.
          <span className="chip chip-s chip-neutral" data-testid="gatekeeper-detached-tag">
            {t('已断开', 'Disconnected')}
          </span>
        ) : healthInfo.health !== undefined ? (
          <StatusChip
            machine="gateHealth"
            status={healthInfo.health}
            size="s"
            testId="gatekeeper-card-health"
          />
        ) : null}
      </span>
      <span className="systems-row-meta" data-testid="gatekeeper-ops-summary">
        {rowMeta(gate, healthInfo.health, directory, t)}
        {sameName ? (
          <>
            {' · '}
            <span className="mono" data-volatile="">
              {shortId(gate.gateId)}
            </span>
          </>
        ) : null}
      </span>
      {marks.length > 0 ? <span className="systems-row-marks">{marks}</span> : null}
    </ListRow>
  );
}

/** 「22 个动作 · 6 人已授权」. The second half only once it is known: a list of grants still loading,
 *  or one that could not be read, is not "no one". */
function rowMeta(
  gate: ExecutionReadinessGateWire,
  health: string | undefined,
  directory: SystemAccessDirectory,
  t: Translate,
): string {
  const count = gate.observeOperationCount + gate.executeOperationCount;
  const parts = [t(`${count} 个动作`, count === 1 ? '1 action' : `${count} actions`)];
  // A disconnected system has no grant and nobody can use it: its tag says so.
  if (gate.reason === 'detached') return parts.join(' · ');
  if (directory.status === 'ready') {
    parts.push(
      directory.rows.length === 0
        ? t('还没有人被授权', 'no one granted yet')
        : t(`${directory.rows.length} 人已授权`, `${directory.rows.length} granted`),
    );
  } else if (directory.status === 'error') {
    parts.push(t('授权没读到', 'grants not read'));
  } else if (
    // A gate that is down now is not usable whatever the access reads; its health is on the row.
    directory.status === 'self' &&
    gate.status !== 'unreachable' &&
    downNow(gate.status, health) === undefined
  ) {
    parts.push(
      t(`你：${gateStatusLabel(gate.status, t)}`, `you: ${gateStatusLabel(gate.status, t)}`),
    );
  }
  return parts.join(' · ');
}
