import type {
  PreviewGateInstanceEnableResultWire,
  RefreshOperationGovernanceResultWire,
} from '@nexttime/shared';
import { useEffect, useRef, useState } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import { useFocusWhenLost } from '../../hooks/useFocusWhenLost.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { governanceChangeSummary } from '../connect/GovernanceChange.js';
import {
  RefreshOperationGovernanceConfirm,
  governanceDriftOf,
} from '../connect/RefreshOperationGovernanceConfirm.js';
import { Notice } from '../kit/notice.js';

/** How many of a platform gate's deployed Operations are classified otherwise than the manifest the
 *  platform adopted — the mark on its row in the list, so an owner sees it without opening the
 *  system. `undefined` for a gate with nothing to compare, or a reader who may not align. Zero
 *  while it loads or when it cannot be read, as the notice says nothing then either. */
export function useGovernanceDriftCount(
  http: CapabilityCaller,
  platformGateId: string | undefined,
  /** Changes when an align ran: the preview is read again. */
  revision: number,
): number {
  const can = useRoleCan(http);
  const reads = platformGateId !== undefined && can('preview_gate_instance_enable') === true;
  const preview = useCapability<PreviewGateInstanceEnableResultWire>(
    http,
    'preview_gate_instance_enable',
    { gateId: platformGateId ?? '' },
    { enabled: reads },
  );
  const { reload } = preview;
  const readRevision = useRef(revision);
  useEffect(() => {
    if (readRevision.current === revision) return;
    readRevision.current = revision;
    void reload();
  }, [revision, reload]);
  return reads && preview.state.status === 'ready'
    ? governanceDriftOf(preview.state.data).length
    : 0;
}

/**
 * components/systems/GovernanceDriftNotice (legacy 456): a platform gate whose deployed Operations
 * are classified otherwise than the manifest the platform adopted says so at the top of its detail
 * in 系统与授权 (and is marked in the list). Adopting a new manifest never changes what a workspace deployed
 * (R-18): until the owner aligns, a tightened Operation still runs under its old classification —
 * the first case was RAGFlow's `document.parse` (#726), still auto-approved until aligned. The
 * align is offered right here, over the same preview this notice was read from
 * (`RefreshOperationGovernanceConfirm`, `preview`), so the confirm shows exactly what was listed.
 *
 * Read only by whoever may align (`preview_gate_instance_enable` and `refresh_operation_governance`
 * are both the owner's); nothing shows while it loads or when it cannot be read — 「动作」's
 * own 「已部署 Operation 的治理字段」 stays the way in.
 */
export function GovernanceDriftNotice({
  http,
  gatekeeperId,
  platformGateId,
  gateDisplayName,
  platformAdmin,
  onAligned,
}: {
  readonly http: CapabilityCaller;
  /** The workspace's own Gatekeeper Object id (`refresh_operation_governance`'s target). */
  readonly gatekeeperId: string;
  /** The platform gate instance id the adopted manifest is read from. */
  readonly platformGateId: string;
  readonly gateDisplayName: string;
  readonly platformAdmin?: boolean;
  /** The align ran — the page reloads what it derives from Operation governance fields. */
  readonly onAligned: () => void;
}) {
  const t = useT();
  const can = useRoleCan(http);
  const reads = can('preview_gate_instance_enable') === true;
  const preview = useCapability<PreviewGateInstanceEnableResultWire>(
    http,
    'preview_gate_instance_enable',
    { gateId: platformGateId },
    { enabled: reads },
  );
  // UX P3 on #733: once aligned the notice goes away; what was done is said in its place, and
  // focus — dropped to the page when the confirm closed — lands on it.
  const [aligned, setAligned] = useState<RefreshOperationGovernanceResultWire | null>(null);
  const drift =
    reads && preview.state.status === 'ready' ? governanceDriftOf(preview.state.data) : [];
  // Said once the notice is gone (the preview read again), not while it still shows.
  const shownAligned = drift.length === 0 ? aligned : null;
  const alignedRef = useFocusWhenLost<HTMLDivElement>(shownAligned);
  const done =
    shownAligned !== null ? (
      <div ref={alignedRef} tabIndex={-1}>
        <Notice testId="gatekeeper-governance-aligned">
          {t(
            `已对齐 ${shownAligned.refreshed.length} 个 Operation 的分类，现在按平台最新清单执行。`,
            `Aligned the classification of ${shownAligned.refreshed.length} operation(s); they now follow the platform’s latest manifest.`,
          )}
          {shownAligned.revisionDrafts.length > 0
            ? t(
                `另开了 ${shownAligned.revisionDrafts.length} 个修订草稿，到能力目录发布后生效。`,
                ` ${shownAligned.revisionDrafts.length} revision draft(s) were opened; they take effect once published in the catalog.`,
              )
            : null}
        </Notice>
      </div>
    ) : null;
  if (drift.length === 0) return done;
  const items = drift.map((op) => ({
    name: op.name,
    before: op.existing,
    after: op.announced,
    direction: op.direction,
  }));
  const tightens = drift.some((op) => op.direction === 'tightened' || op.direction === 'mixed');
  return (
    <div className="stack-s" data-testid="gatekeeper-governance-drift">
      <Notice tone="warn" testId="gatekeeper-governance-drift-notice">
        <span className="stack-s">
          <span>
            {t(
              `${drift.length} 个已部署的 Operation 分类与平台最新清单不一致，需对齐：`,
              `${drift.length} deployed operation(s) are classified otherwise than the platform’s latest manifest and need aligning:`,
            )}
          </span>
          <ul className="stack-s" data-testid="gatekeeper-governance-drift-items">
            {items.map((item) => (
              <li key={item.name} className="text-small">
                {governanceChangeSummary(item, t)}
              </li>
            ))}
          </ul>
          <span>
            {tightens
              ? t(
                  '对齐之前，这个工作区仍按旧分类执行，收紧的部分还没有生效。',
                  'Until aligned, this workspace still runs them under the old classification; what was tightened is not in effect yet.',
                )
              : t(
                  '对齐会按平台的清单放宽这些分类；确认时会列出放宽后谁能做什么。',
                  'Aligning loosens them to the platform’s manifest; the confirm lists what that lets whom do.',
                )}
          </span>
        </span>
      </Notice>
      {/* A row, so the 「对齐」 button keeps its own width. */}
      <div className="row">
        <RefreshOperationGovernanceConfirm
          http={http}
          gatekeeperId={gatekeeperId}
          platformGateId={platformGateId}
          gateDisplayName={gateDisplayName}
          platformAdmin={platformAdmin}
          preview={preview.state.status === 'ready' ? preview.state.data : undefined}
          label={t('对齐', 'Align')}
          onRefreshed={(result) => {
            setAligned(result);
            void preview.reload();
            onAligned();
          }}
          testId="gatekeeper-governance-drift-align"
        />
      </div>
    </div>
  );
}
