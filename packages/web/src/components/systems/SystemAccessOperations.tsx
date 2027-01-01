import {
  actionKindRaw,
  actionKindTagText,
  formatDateTime,
  formatRelative,
} from '../../lib/format.js';
import type { GatekeeperDetail, GatekeeperDetailOperation } from '../../lib/governance.js';
import { sentenceGap, useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { gateOwnedParamsText } from '../connect/GateOwnedParams.js';
import { EmptyState } from '../kit/empty-state.js';
import { InfoLabel } from '../kit/info-tip.js';
import { Notice } from '../kit/notice.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { RouteLink } from '../kit/route-link.js';
import { StatusChip } from '../kit/status-chip.js';

/** Legacy 383: what the readiness read says of this gate — its published read and write counts,
 *  which this list repeats, and the published Operations the platform disabled. `get_gatekeeper`
 *  leaves those out of its list while the counts include them, so they are named here. */
export interface SystemOperationCounts {
  readonly observeOperationCount: number;
  readonly executeOperationCount: number;
  readonly disabledOperations: readonly string[];
}

/** Legacy 674: a gate the workspace connected itself that the platform suspended says so first —
 *  when, the reason given, that nothing here lifts it and who does. Its Operations stay listed:
 *  they are kept, and refused on every call until it is resumed. */
export function GateSuspensionNotice({
  suspension,
}: {
  readonly suspension: NonNullable<GatekeeperDetail['platformSuspension']>;
}) {
  const t = useT();
  return (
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
      <RedactedNote value={suspension.reason} testId="gatekeeper-platform-suspension-redacted" />
      <p className="text-small">
        {t(
          '暂停期间，它的每个 Operation 都会被拒绝，智能体也调用不了；连接、Operation 和历史都保留。工作区里没有办法解除。',
          'While it is suspended, every Operation on it is refused, agents included; the connection, its Operations and their history are kept. Nothing in this workspace lifts it.',
        )}
        {sentenceGap(t)}
        <RouteLink
          href={hrefs.platformIntegrationsTab('self')}
          className="link-inline"
          testId="gatekeeper-platform-suspension-resume"
          refused={t('请平台管理员恢复它。', 'Ask a platform administrator to resume it.')}
        >
          {t('去「平台 · 集成」恢复它', 'Resume it in Platform · Integrations')}
        </RouteLink>
      </p>
    </Notice>
  );
}

/**
 * components/systems/SystemAccessOperations: a system's Operations as `get_gatekeeper` lists them,
 * in 「动作」, with the manifest they came from.
 *
 * Legacy 383: the count row counts the way the tab does — published read and write Operations —
 * then the drafts and the old versions, so the two never read as different numbers for one gate.
 * Published Operations the platform disabled are not in `get_gatekeeper`'s list but are in the
 * count: they are named, with who can turn them back on.
 *
 * Legacy 215: whether the gate says it checks each call against the definition the platform
 * approved — 「未声明校验摘要」 when it does not, with the two kinds of gate that can mean and who
 * changes it. Nothing is refused for it, and such a gate may well check, so it is a warning, not an
 * error.
 */
export function SystemAccessOperations({
  gate,
  counts,
}: {
  readonly gate: GatekeeperDetail;
  /** From the readiness read; absent for a gate that read does not list, whose published ones are
   *  counted as listed. */
  readonly counts?: SystemOperationCounts;
}) {
  const t = useT();
  // Review #501 on #577 ② (the drawer's case of legacy 281): the gate's published and deprecated
  // versions of one name are listed side by side, so where a name repeats each row says its
  // version — and the row key carries it, so React never sees two rows under one key.
  const nameCounts = new Map<string, number>();
  for (const operation of gate.operations) {
    nameCounts.set(operation.name, (nameCounts.get(operation.name) ?? 0) + 1);
  }

  const hiddenDisabled = (counts?.disabledOperations ?? []).filter((name) => !nameCounts.has(name));
  const one = hiddenDisabled.length === 1;

  return (
    <div className="stack" data-testid="gatekeeper-detail">
      <dl className="definition-list">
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
        <dt>{t('清单版本', 'Manifest version')}</dt>
        <dd>{gate.manifestVersion ?? '—'}</dd>
        <dt>{t('操作', 'Operation')}</dt>
        <dd data-testid="gatekeeper-op-counts">
          {operationCountsText(gate.operations, counts, hiddenDisabled.length, t)}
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
              `平台停用了这个门上已发布的 ${hiddenDisabled.length} 个 Operation：${hiddenDisabled.map(actionKindTagText).join('、')}。${one ? '它' : '它们'}不在下面列出，工作区里谁都调用不了，智能体也不行；上面的已发布数包括${one ? '它' : '它们'}。`,
              `The platform disabled ${hiddenDisabled.length === 1 ? 'a published Operation' : `${hiddenDisabled.length} published Operations`} on this gate: ${hiddenDisabled.map(actionKindTagText).join(', ')}. ${hiddenDisabled.length === 1 ? 'It is' : 'They are'} not listed below, and nobody in this workspace can call ${hiddenDisabled.length === 1 ? 'it' : 'them'}, agents included; the published counts above include ${hiddenDisabled.length === 1 ? 'it' : 'them'}.`,
            )}
            {sentenceGap(t)}
            <RouteLink
              href={hrefs.platformIntegrationsTab('connectors')}
              className="link-inline"
              testId="gatekeeper-platform-disabled-enable"
              refused={t(
                '要再用的话，请平台管理员重新启用。',
                'To use them again, ask a platform administrator to enable them.',
              )}
            >
              {t(
                '去「平台 · 集成 → 接入包」重新启用',
                'Enable them again in Platform · Integrations → Connectors',
              )}
            </RouteLink>
          </p>
        </Notice>
      ) : null}

      {gate.operations.length === 0 ? (
        <EmptyState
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
        <ul className="gatekeeper-ops" aria-label={t('动作', 'Actions')}>
          {gate.operations.map((operation, index) => (
            <li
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
              {/* A status every published action shares is not a mark; the rest say theirs. */}
              {operation.status === 'published' ? null : (
                <StatusChip machine="publishable" status={operation.status} size="s" />
              )}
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
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Legacy 383: the Operation count, split the way the readiness read splits it — its published
 *  read and write counts (which include the published ones the platform disabled, left out of the
 *  list below, said after them) — then the drafts and the old versions still listed. Without that
 *  read, the published ones listed are counted. */
function operationCountsText(
  operations: readonly GatekeeperDetailOperation[],
  counts: SystemOperationCounts | undefined,
  hiddenDisabled: number,
  t: ReturnType<typeof useT>,
): string {
  const published = operations.filter((op) => op.status === 'published');
  const listedWrite = published.filter((op) => op.mode === 'execute').length;
  const write = counts?.executeOperationCount ?? listedWrite;
  const read = counts?.observeOperationCount ?? published.length - listedWrite;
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
