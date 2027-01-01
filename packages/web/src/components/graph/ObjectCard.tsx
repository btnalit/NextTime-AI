import type { ObjectWire } from '@nexttime/shared';
import type { ReactNode } from 'react';
import {
  formatDateTime,
  formatDay,
  formatSeen,
  formatTime,
  shortId,
  zhJoin,
} from '../../lib/format.js';
import { objectDisplayName } from '../../lib/graph-view.js';
import { useT } from '../../lib/i18n.js';
import { CatalogRow } from '../catalog/CatalogLayout.js';
import { FreshnessChip } from './FreshnessChip.js';

export interface ObjectCardProps {
  readonly object: ObjectWire;
  /** The ObjectType's declared identity keys (`list_types`), for the display name. */
  readonly identityKeys?: readonly string[];
  /** The instant freshness is judged against (ms). */
  readonly asOf: number;
  readonly testId?: string;
}

/** A row of the search results: the name and its freshness, and under them the type and when the
 *  Object was last seen. An Object nothing observes says when it last changed instead. */
export function ObjectRow({
  object,
  identityKeys,
  asOf,
  onOpen,
  selected,
  testId,
}: ObjectCardProps & { readonly onOpen: (objectId: string) => void; readonly selected: boolean }) {
  const t = useT();
  const observed = object.lastObservedAt !== null;
  const at = object.lastObservedAt ?? object.updatedAt;
  const when = formatSeen(at, t, asOf);
  return (
    <CatalogRow
      name={objectDisplayName(object, identityKeys) ?? shortId(object.id)}
      mark={
        <FreshnessChip input={{ lastObservedAt: object.lastObservedAt }} asOf={asOf} size="s" />
      }
      line={
        <>
          <span>{object.objectType}</span>
          {/* `data-volatile`: a server time, so the screenshot gate masks it (e2e/lib/
              determinism.ts) — unmasked, the graph baselines drifted a digit a day. */}
          <span className="graph-row-when" title={formatDateTime(at)} data-volatile="">
            {observed
              ? t(zhJoin(when, '观测'), `observed ${when}`)
              : t(zhJoin(when, '更新'), `updated ${when}`)}
          </span>
        </>
      }
      selected={selected}
      onSelect={() => onOpen(object.id)}
      testId={testId ?? 'graph-result-row'}
    />
  );
}

/**
 * components/graph/ObjectCard (docs/console/modules-design-2026-12-24.md 11.6 图谱): the head of
 * the focused Object — its type and freshness, its name, and one line on when it was last seen,
 * when it last changed and what identifies it. `actions` stands at the right end.
 */
export function ObjectCard({
  object,
  identityKeys,
  asOf,
  actions,
  testId,
}: ObjectCardProps & { readonly actions?: ReactNode }) {
  const t = useT();
  const name = objectDisplayName(object, identityKeys);
  const identity = object.identityKey ? Object.entries(object.identityKey) : [];
  const seen = formatSeen(object.lastObservedAt, t, asOf);
  const changed = `${formatDay(object.updatedAt, t, asOf)} ${formatTime(object.updatedAt)}`;
  return (
    <section className="graph-object-card" data-testid={testId} data-object-id={object.id}>
      <div className="graph-object-head">
        <div className="graph-object-marks">
          <span className="tag graph-type-tag">{object.objectType}</span>
          <FreshnessChip
            input={{ lastObservedAt: object.lastObservedAt }}
            asOf={asOf}
            testId="graph-object-freshness"
          />
        </div>
        {actions !== undefined ? <div className="graph-object-tools">{actions}</div> : null}
      </div>
      <h2 className="graph-object-title">{name ?? shortId(object.id)}</h2>
      <p className="graph-object-line">
        <span title={formatDateTime(object.lastObservedAt)} data-volatile="">
          {object.lastObservedAt
            ? t(zhJoin(seen, '观测'), `Observed ${seen}`)
            : t('没有观测过', 'Never observed')}
        </span>
        <span title={formatDateTime(object.updatedAt)} data-volatile="">
          {t(`${changed} 更新`, `updated ${changed}`)}
        </span>
        {identity.length > 0 ? (
          <span data-testid="graph-object-identity">
            {t('身份', 'identity')}{' '}
            {identity.map(([key, value], index) => (
              <span key={key} className="mono">
                {index > 0 ? ', ' : ''}
                {key} = {String(value)}
              </span>
            ))}
          </span>
        ) : null}
      </p>
    </section>
  );
}
