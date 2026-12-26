import { useState } from 'react';
import { useCapability } from '../hooks/useCapability.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { actionKindRaw, actionKindTagText, formatDateTime, formatRelative } from '../lib/format.js';
import type { GatekeeperDetail, GatekeeperDetailOperation } from '../lib/governance.js';
import { useT } from '../lib/i18n.js';
import { gateOwnedParamsText } from './connect/GateOwnedParams.js';
import { InfoLabel } from './kit/info-tip.js';
import { RedactedNote } from './kit/redacted-note.js';
import {
  GateAddressChangeOutcome,
  PendingGateAddressChange,
} from './systems/GateAddressChangeSheet.js';
import { EmptyState } from './ui/EmptyState.js';
import { ErrorBanner } from './ui/ErrorBanner.js';
import { Notice } from './ui/Notice.js';
import { SkeletonRows } from './ui/Skeleton.js';
import { StatusChip } from './ui/StatusChip.js';

export interface GatekeeperDetailDrawerProps {
  readonly http: CapabilityCaller;
  readonly gatekeeperId: string;
  /** Legacy 383: what the system card read for this gate (`execution_readiness`'s gate) — its
   *  published read and write counts, which the drawer repeats, and the published Operations the
   *  platform disabled. `get_gatekeeper` leaves those out of its list while the card counts them,
   *  so the drawer names the ones missing from its list. */
  readonly cardGate?: GatekeeperCardCounts;
}

export interface GatekeeperCardCounts {
  readonly observeOperationCount: number;
  readonly executeOperationCount: number;
  readonly disabledOperations: readonly string[];
}

/**
 * components/GatekeeperDetailDrawer: `get_gatekeeper` (S3.11, new) — health + the Operation list,
 * inside the Systems page's (`/govern/systems`) detail drawer. Additive to the existing S2.13
 * `search`-based Gatekeeper/Operation flow (`lib/connections.ts`, `RegisteredSystemsSection.tsx`)
 * that page keeps unchanged — this is the one new read this PR adds to it. `health` is the wire's
 * `'ok' | 'unreachable' | 'unauthorized'`, shown with the `gateHealth` chip the system card and
 * the gate instance lists use, so the drawer and the card never disagree (legacy 271).
 *
 * Legacy 674: a gate the workspace connected itself that the platform suspended says so first —
 * when, the reason given, that nothing here lifts it and who does — above its Operations, which
 * stay listed: they are kept, and refused on every call until it is resumed. The health probe
 * still answers 健康 then (the gate itself is fine), so without the note the page read as working.
 *
 * Legacy 701: a workspace owner also sees the address the kernel calls a gate the workspace
 * connected itself at, and an open proposal to move it (with 撤回) — `get_gatekeeper` gives both
 * to owners only. Legacy 715: and, while none is open, how the last one ended.
 *
 * Legacy 383: the 「Operation」 row counts the way the system card does — published read and write
 * Operations — then the drafts and the old versions, so the two never read as different numbers
 * for one gate. Published Operations the platform disabled are not in `get_gatekeeper`'s list but
 * are in the card's count: the drawer names them and says who can turn them back on.
 *
 * Legacy 215: under the health, whether the gate says it checks each call against the definition
 * the platform approved (the same probe's answer) — 「未声明校验摘要」 when it does not, with the two
 * kinds of gate that can mean and who changes it. Nothing is refused for it, and such a gate may
 * well check, so it is a warning, not an error.
 */
export function GatekeeperDetailDrawer({
  http,
  gatekeeperId,
  cardGate,
}: GatekeeperDetailDrawerProps) {
  const t = useT();
  const detail = useCapability<GatekeeperDetail>(http, 'get_gatekeeper', { gatekeeperId });
  // Review #501 of #1158: a proposal just withdrawn is gone at once, not after the read again.
  const [withdrawnId, setWithdrawnId] = useState<string | null>(null);

  if (detail.state.status === 'loading') {
    return (
      <SkeletonRows
        count={3}
        label={t('正在加载门…', 'Loading gatekeeper')}
        testId="gatekeeper-detail-loading"
      />
    );
  }
  if (detail.state.status === 'error') {
    // B6 (S6-A0): a `get_gatekeeper` not_found is "no such gatekeeper", rendered by the ordinary
    // error banner — the S3.11 "该能力尚未上线" placeholder branch is retired with the rest.
    return (
      <ErrorBanner
        error={detail.state.error}
        title={t('无法加载这个门的健康与操作', "Could not load this gate's health and operations")}
        onRetry={() => void detail.reload()}
        testId="gatekeeper-detail-error"
      />
    );
  }

  const gate = detail.state.data;
  // Review #501 on #577 ② (the drawer's case of legacy 281): the gate's published and deprecated
  // versions of one name are listed side by side, so where a name repeats each row says its
  // version — and the row key carries it, so React never sees two rows under one key.
  const nameCounts = new Map<string, number>();
  for (const operation of gate.operations) {
    nameCounts.set(operation.name, (nameCounts.get(operation.name) ?? 0) + 1);
  }

  const suspension = gate.platformSuspension;
  const hiddenDisabled = (cardGate?.disabledOperations ?? NO_NAMES).filter(
    (name) => !nameCounts.has(name),
  );
  const one = hiddenDisabled.length === 1;

  return (
    <div className="stack" data-testid="gatekeeper-detail">
      {suspension ? (
        <Notice tone="warn" testId="gatekeeper-platform-suspension">
          <strong>
            {t('平台暂停了这个门', 'The platform has suspended this gate')}
            {' · '}
            <time title={formatDateTime(suspension.suspendedAt)}>
              {formatRelative(suspension.suspendedAt, t)}
            </time>
          </strong>
          <p className="text-small wrap-anywhere">
            {suspension.reason
              ? t(`原因：${suspension.reason}`, `Reason: ${suspension.reason}`)
              : t('平台管理员没有写原因。', 'The platform administrator gave no reason.')}
          </p>
          <RedactedNote
            value={suspension.reason}
            testId="gatekeeper-platform-suspension-redacted"
          />
          <p className="text-small">
            {t(
              '暂停期间，它的每个 Operation 都会被拒绝，智能体也调用不了；连接、Operation 和历史都保留。工作区里没有办法解除，请找平台管理员恢复它。',
              'While it is suspended, every Operation on it is refused, agents included; the connection, its Operations and their history are kept. Nothing in this workspace lifts it: ask a platform administrator to resume it.',
            )}
          </p>
        </Notice>
      ) : null}
      {gate.pendingAddressChange && gate.pendingAddressChange.id !== withdrawnId ? (
        <PendingGateAddressChange
          http={http}
          change={gate.pendingAddressChange}
          onWithdrawn={() => {
            setWithdrawnId(gate.pendingAddressChange?.id ?? null);
            void detail.reload();
          }}
        />
      ) : null}
      {/* Legacy 715: how the last proposal ended, while none is open (a proposal just withdrawn
          here is still in this read, so nothing older shows in its place). */}
      {!gate.pendingAddressChange && gate.lastAddressChangeOutcome ? (
        <GateAddressChangeOutcome outcome={gate.lastAddressChangeOutcome} health={gate.health} />
      ) : null}
      <dl className="definition-list">
        <dt>{t('健康', 'Health')}</dt>
        <dd>
          {gate.health !== undefined ? (
            <StatusChip
              machine="gateHealth"
              status={gate.health}
              size="s"
              testId="gatekeeper-health"
            />
          ) : (
            // Legacy 872: the platform suspended it — the kernel does not contact it then, and no
            // call gets through whatever it would answer (the notice above says so).
            <span className="text-3 text-small" data-testid="gatekeeper-health-not-checked">
              {t('平台暂停期间不检查', 'Not checked while the platform suspends it')}
            </span>
          )}
        </dd>
        {gate.operationDigestCheck !== undefined ? (
          <>
            <dt>{t('定义校验', 'Definition check')}</dt>
            <dd data-testid="gatekeeper-digest-check">
              {gate.operationDigestCheck === 'declared' ? (
                t(
                  '门声明会校验摘要：调用带来的定义和门运行的不一致时拒绝执行',
                  'The gate says it checks the digest: it refuses a call whose definition differs from the one it runs',
                )
              ) : (
                <>
                  <span className="tag text-warn">
                    {t('未声明校验摘要', 'Digest check not declared')}
                  </span>{' '}
                  <span className="text-3 text-small">
                    {t(
                      '这个门没有声明会校验摘要，平台分辨不了它是哪一种：用 v0.46.0 起的门基础库（gatekeeper-base）构建、但早于这项声明的门会校验，只是不声明；用更早的基础库构建、或不基于它的门不校验，可能照自己的定义执行，不管平台批准的是哪一版。平台照常调用它；门的维护者用当前版本的基础库重建后，这里会显示为会校验。',
                      'This gate does not declare that it checks the digest, and the platform cannot tell which kind it is: a gate built on the gate library (gatekeeper-base) from v0.46.0 but before this declaration checks without declaring it; one built on an earlier version, or not on that library, does not check and may run its own definition whatever version was approved. The platform still calls it; once its maintainer rebuilds it on the current library, this shows it as checking.',
                    )}
                  </span>
                </>
              )}
            </dd>
          </>
        ) : null}
        {gate.endpoint !== undefined ? (
          <>
            <dt>{t('地址', 'Address')}</dt>
            <dd className="mono wrap-anywhere" data-testid="gatekeeper-endpoint">
              {gate.endpoint}
            </dd>
          </>
        ) : null}
        <dt>{t('清单版本', 'Manifest version')}</dt>
        <dd>{gate.manifestVersion ?? '—'}</dd>
        <dt>{t('操作', 'Operation')}</dt>
        <dd data-testid="gatekeeper-op-counts">
          {operationCountsText(gate.operations, cardGate, hiddenDisabled.length, t)}
        </dd>
        <dt>{t('创建于', 'Created')}</dt>
        <dd>
          <time title={formatDateTime(gate.createdAt)}>{formatRelative(gate.createdAt, t)}</time>
        </dd>
      </dl>

      {hiddenDisabled.length > 0 ? (
        <Notice tone="warn" testId="gatekeeper-platform-disabled">
          <p className="text-small wrap-anywhere">
            {t(
              `平台停用了这个门上已发布的 ${hiddenDisabled.length} 个 Operation：${hiddenDisabled.map(actionKindTagText).join('、')}。${one ? '它' : '它们'}不在下面列出，工作区里谁都调用不了，智能体也不行；上面和系统卡片上的已发布数包括${one ? '它' : '它们'}。要再用${one ? '它' : '它们'}，请找平台管理员。`,
              `The platform disabled ${hiddenDisabled.length === 1 ? 'a published Operation' : `${hiddenDisabled.length} published Operations`} on this gate: ${hiddenDisabled.map(actionKindTagText).join(', ')}. ${hiddenDisabled.length === 1 ? 'It is' : 'They are'} not listed below, and nobody in this workspace can call ${hiddenDisabled.length === 1 ? 'it' : 'them'}, agents included; the published counts above and on the system card include ${hiddenDisabled.length === 1 ? 'it' : 'them'}. To use ${hiddenDisabled.length === 1 ? 'it' : 'them'} again, ask a platform administrator.`,
            )}
          </p>
        </Notice>
      ) : null}

      <div className="divider" />

      {gate.operations.length === 0 ? (
        <EmptyState
          icon="connections"
          title={
            hiddenDisabled.length > 0
              ? t(
                  '没有可列出的 Operation：已发布的都被平台停用了',
                  'Nothing to list: the platform disabled every published operation',
                )
              : t('这个门没有 Operation', 'No operations on this gate')
          }
        />
      ) : (
        <div className="gatekeeper-ops">
          {gate.operations.map((operation, index) => (
            <div
              className="op-item"
              key={`${operation.name}@${operation.version ?? `#${index}`}`}
              title={actionKindRaw(operation.name)}
            >
              <span className="op-name">{actionKindTagText(operation.name)}</span>
              {(nameCounts.get(operation.name) ?? 0) > 1 && operation.version !== undefined ? (
                <span
                  className="text-3 text-small"
                  data-testid={`gatekeeper-op-version-${operation.name}-${operation.version}`}
                >
                  v{operation.version}
                </span>
              ) : null}
              <StatusChip machine="publishable" status={operation.status} size="s" />
              {/* UX acceptance of #567 P3: a draft held back for a gate-owned param is not an
               *  ordinary draft — it cannot be published until the gate's manifest changes. */}
              {operation.status === 'draft' &&
              operation.gateOwnedParams &&
              operation.gateOwnedParams.length > 0 ? (
                <InfoLabel
                  className="chip chip-s chip-warn"
                  tip={t(
                    `声明了只能由门自己设置的参数：${gateOwnedParamsText(operation.gateOwnedParams, t)}`,
                    `Declares params only the gate sets: ${gateOwnedParamsText(operation.gateOwnedParams, t)}`,
                  )}
                  testId={`gatekeeper-op-held-${operation.name}`}
                >
                  {t('发布不了', 'Cannot be published')}
                </InfoLabel>
              ) : null}
              {/* S8 W1-A11 (audit L3): mode through the shared StatusChip machine, not a bare tag. */}
              {operation.mode ? (
                <StatusChip machine="operationMode" status={operation.mode} size="s" />
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const NO_NAMES: readonly string[] = [];

/** Legacy 383: the drawer's Operation count, split the way the system card splits it — the
 *  card's own published read and write counts (which include the published ones the platform
 *  disabled, left out of the list below, said after them) — then the drafts and the old versions
 *  still listed. Without the card's read, the published ones listed are counted. */
function operationCountsText(
  operations: readonly GatekeeperDetailOperation[],
  cardGate: GatekeeperCardCounts | undefined,
  hiddenDisabled: number,
  t: ReturnType<typeof useT>,
): string {
  const published = operations.filter((op) => op.status === 'published');
  const listedWrite = published.filter((op) => op.mode === 'execute').length;
  const write = cardGate?.executeOperationCount ?? listedWrite;
  const read = cardGate?.observeOperationCount ?? published.length - listedWrite;
  const drafts = operations.filter((op) => op.status === 'draft').length;
  const deprecated = operations.filter((op) => op.status === 'deprecated').length;
  let head = t(`已发布 ${read} 个只读 · ${write} 个写`, `Published: ${read} read · ${write} write`);
  if (hiddenDisabled > 0) {
    head += t(
      `；其中 ${hiddenDisabled} 个被平台停用，下面没有列出`,
      `; ${hiddenDisabled} of them disabled by the platform, not listed below`,
    );
  }
  const parts = [head];
  if (drafts > 0) parts.push(t(`${drafts} 个草稿`, `${drafts} draft${drafts === 1 ? '' : 's'}`));
  if (deprecated > 0) {
    parts.push(
      t(
        `${deprecated} 个已弃用的旧版本`,
        `${deprecated} deprecated old version${deprecated === 1 ? '' : 's'}`,
      ),
    );
  }
  return parts.join(' · ');
}
