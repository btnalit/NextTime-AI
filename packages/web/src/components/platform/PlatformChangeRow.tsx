import type { PlatformOverviewWire } from '@nexttime/shared';
import { recordActionLabel } from '../../lib/capability-labels.js';
import { formatAuditActor, formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { AuditFailedAfterCommitChip } from '../audit/AuditFailedAfterCommitChip.js';
import { AuditRefusedChip } from '../audit/AuditRefusedChip.js';
import { AuditUnchangedChip } from '../audit/AuditUnchangedChip.js';

type PlatformAuditRow = PlatformOverviewWire['recentAudit'][number];

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** What a platform change was made to, by the name its own record carries (a user, workspace,
 *  gate or model provider); null when the record has only a generated id — 平台审计 shows that. */
export function changedName(payload: PlatformAuditRow['payload']): string | null {
  const params = (payload as { readonly params?: unknown }).params;
  for (const from of [params, payload]) {
    if (typeof from !== 'object' || from === null) continue;
    const { displayName, name, login, providerId, gateId } = from as Record<string, unknown>;
    const found =
      text(displayName) ?? text(name) ?? text(login) ?? text(providerId) ?? text(gateId);
    if (found !== null) return found;
  }
  return null;
}

/**
 * components/platform/PlatformChangeRow (console redesign batch 10b, design page 10 §04): the two
 * lines of one of 最近平台改动's rows, the same on 概览 and 运行状态 — what was done and to what,
 * then who did it and how long ago.
 */
export function PlatformChangeTitle({ row }: { readonly row: PlatformAuditRow }) {
  const t = useT();
  const name = changedName(row.payload);
  return (
    <>
      <span>
        {recordActionLabel(row, t)}
        {name === null ? null : (
          <span className="wrap-anywhere" data-volatile="" data-testid="platform-change-name">
            {t(`「${name}」`, ` “${name}”`)}
          </span>
        )}
      </span>
      <AuditRefusedChip payload={row.payload} detailsBelow={false} />
      <AuditFailedAfterCommitChip payload={row.payload} detailsBelow={false} />
      <AuditUnchangedChip payload={row.payload} />
    </>
  );
}

export function PlatformChangeMeta({ row }: { readonly row: PlatformAuditRow }) {
  const t = useT();
  return (
    <span data-volatile="">
      {formatAuditActor(row, t)}
      {' · '}
      <time dateTime={row.createdAt} title={formatDateTime(row.createdAt)}>
        {formatRelative(row.createdAt, t)}
      </time>
    </span>
  );
}
