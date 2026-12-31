import { useResolveRefs } from '../../components/kit/ref-chip.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { principalShownName } from '../../lib/labels.js';
import { RefChip } from '../kit/ref-chip.js';
import { SameNameId } from '../kit/same-name-id.js';

/**
 * components/governance/PlainNames (console redesign batch 9b): who and which system in the tables
 * and lines of 模型与配额, as text. The column already says 「系统」 or 「上次修改」, so a framed chip
 * with its kind and a copy button on every row is only noise. An id nobody could name keeps the
 * chip: the short id is all there is, and it can be copied.
 */

export function MemberName({ http, id }: { readonly http: CapabilityCaller; readonly id: string }) {
  const t = useT();
  const { get } = useResolveRefs(http, [id]);
  const name = principalShownName(get(id)?.name, t);
  return name ? (
    <span data-ref-kind="principal" data-ref-id={id}>
      {name}
    </span>
  ) : (
    <RefChip kind="principal" id={id} http={http} size="s" />
  );
}

export interface ChangedByProps {
  readonly http: CapabilityCaller;
  readonly by: string;
  readonly at: string;
}

/** Who set it and when, with the exact time on hover. */
export function ChangedBy({ http, by, at }: ChangedByProps) {
  return (
    <span className="changed-by">
      <MemberName http={http} id={by} />
      <ChangedAt at={at} />
    </span>
  );
}

export function ChangedAt({ at }: { readonly at: string }) {
  const t = useT();
  return (
    <time dateTime={at} title={formatDateTime(at)}>
      {formatRelative(at, t)}
    </time>
  );
}

export interface SystemNameProps {
  readonly id: string;
  readonly name: string | null;
  /** The systems that share their name with another one (`lib/same-name`). */
  readonly same: ReadonlySet<string>;
  readonly testId?: string;
}

export function SystemName({ id, name, same, testId }: SystemNameProps) {
  if (!name) return <RefChip kind="gatekeeper" id={id} size="s" testId={testId} />;
  return (
    <span className="system-name" data-testid={testId} data-ref-kind="gatekeeper" data-ref-id={id}>
      {name}
      <SameNameId id={id} same={same} />
    </span>
  );
}
