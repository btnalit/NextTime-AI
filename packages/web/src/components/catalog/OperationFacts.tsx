import type { OperationParamSummaryWire } from '@nexttime/shared';
import { visibleText } from '@nexttime/shared';
import { formatRelative } from '../../lib/format.js';
import type { OperationCatalogRow, OperationStatsRow } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { operationParamTypeLabel } from './OperationParamsField.js';

/**
 * components/catalog/OperationFacts (docs/console/modules-design-2026-12-24.md 11.7, batch 14b):
 * the parts of an action's page that say what the kernel holds in a reader's words: who has to
 * agree, what it takes, and who uses it.
 */

/** Who has to agree before it runs, by the policy engine's own order (`governance/policy/engine`):
 *  a high impact always asks a person, then an action its definition does not let pass by itself. */
export function approvalText(
  row: Pick<OperationCatalogRow, 'mode' | 'blastRadius' | 'autoApprovable'>,
  t: Translate,
): string {
  if (row.mode === 'observe') {
    return t(
      '只读，不改动系统，不用批准。',
      'Read-only: it changes nothing, so nobody approves it.',
    );
  }
  if (row.blastRadius === 'high') {
    return t(
      '高影响：每次都要有人批准，不能自动批准。',
      'High impact: a person approves every request; never automatic.',
    );
  }
  return row.autoApprovable === true
    ? t(
        '可以自动批准：审批策略允许时直接执行，不允许时要有人批准。',
        'May be approved automatically: it runs at once where the approval policy allows, and waits for a person where it does not.',
      )
    : t('每次都要有人批准，不能自动批准。', 'A person approves every request; never automatic.');
}

/** What a call carries. The kernel lists each param's name, type and whether it is required; it
 *  sends no description of one (C-049), so there is no column for it. */
export function OperationParams({
  params,
}: { readonly params: readonly OperationParamSummaryWire[] }) {
  const t = useT();
  if (params.length === 0) {
    return (
      <p className="catalog-detail-text text-3" data-testid="operation-detail-params-none">
        {t('不需要参数。', 'It takes none.')}
      </p>
    );
  }
  return (
    <div className="catalog-params">
      <table data-testid="operation-detail-params">
        <thead>
          <tr>
            <th scope="col">{t('名字', 'Name')}</th>
            <th scope="col">{t('类型', 'Type')}</th>
          </tr>
        </thead>
        <tbody>
          {params.map((param) => {
            const parts = [
              param.type === undefined
                ? t('没有写明', 'Not stated')
                : operationParamTypeLabel(param.type, t),
              param.required ? t('必填', 'required') : null,
              param.gateOwned === true ? t('只能由门设置', 'only the gate sets it') : null,
            ].filter((part) => part !== null);
            return (
              <tr key={`${param.name}:${param.in ?? ''}`}>
                <td className="mono">{visibleText(param.name)}</td>
                <td>{parts.join(' · ')}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A published Worker that may act on the action's system. */
export interface SystemWorker {
  readonly id: string;
  readonly version: number;
  readonly name: string;
}

const WORKERS_NAMED = 5;

/** Who can reach it, and how much it was asked for in the last 30 days (`get_operation_stats`'
 *  default window). A Worker is given a system, not single actions, and the line says it that way. */
export function OperationUsage({
  observe,
  workers,
  usage,
  statsStatus,
}: {
  readonly observe: boolean;
  /** `null`: not read, or not worth saying for this version. */
  readonly workers: readonly SystemWorker[] | null;
  readonly usage: OperationStatsRow | undefined;
  readonly statsStatus: 'loading' | 'ready' | 'error';
}) {
  const t = useT();
  return (
    <div className="stack-s">
      {workers !== null ? (
        <p className="catalog-detail-text" data-testid="operation-detail-workers">
          {workersText(workers, t)}
        </p>
      ) : null}
      <p className="catalog-detail-text" data-testid="catalog-row-usage">
        {usage !== undefined ? (
          <>
            {usageText(usage, observe, t)}
            <span data-volatile="">{formatRelative(usage.lastCalledAt, t)}</span>
          </>
        ) : statsStatus === 'ready' ? (
          t('近 30 天没有调用过。', 'Not called in the last 30 days.')
        ) : statsStatus === 'error' ? (
          <span className="text-3">
            {t('调用次数没有读到。', 'The call counts could not be read.')}
          </span>
        ) : (
          '—'
        )}
      </p>
    </div>
  );
}

function workersText(workers: readonly SystemWorker[], t: Translate): string {
  if (workers.length === 0) {
    return t('还没有 Worker 能用这个系统。', 'No Worker may use this system yet.');
  }
  const shown = workers
    .slice(0, WORKERS_NAMED)
    .map((worker) => `${worker.name} v${worker.version}`)
    .join(t('、', ', '));
  const more = workers.length > WORKERS_NAMED;
  return t(
    `${workers.length} 个 Worker 能用这个系统：${shown}${more ? ' 等' : ''}`,
    `${workers.length} Worker${workers.length === 1 ? '' : 's'} may use this system: ${shown}${more ? ' and others' : ''}`,
  );
}

/** The kernel counts requests by where they are now, not by what was decided on the way: one that
 *  was approved and has run is no longer `approved`. So the line says how many were asked for, how
 *  many ended refused or failed, and how many are approved and still to run; never 「批准 N 次」. */
function usageText(usage: OperationStatsRow, observe: boolean, t: Translate): string {
  const zh = [observe ? `调用 ${usage.calls} 次` : `请求 ${usage.calls} 次`];
  const en = [observe ? `${usage.calls} calls` : `${usage.calls} requests`];
  const waiting = usage.approved + usage.autoApproved;
  if (waiting > 0) {
    zh.push(`${waiting} 次已批准、等着执行`);
    en.push(`${waiting} approved and waiting to run`);
  }
  if (usage.rejected > 0) {
    zh.push(`${usage.rejected} 次被拒绝`);
    en.push(`${usage.rejected} rejected`);
  }
  if (usage.failed > 0) {
    zh.push(`${usage.failed} 次失败`);
    en.push(`${usage.failed} failed`);
  }
  return t(`近 30 天${zh.join('，')} · 最近一次 `, `Last 30 days: ${en.join(', ')} · last `);
}
