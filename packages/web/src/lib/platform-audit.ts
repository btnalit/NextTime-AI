import { type AuditTime, auditTimeParams } from './audit-time.js';
import { type AuditRecordRow, isReadAuditAction } from './audit.js';
import { hrefs } from './router.js';

/** What 平台审计 is filtered by, as its address carries it: `platform_audit_query`'s own params,
 *  plus when (`lib/audit-time.ts`) and whether the reads are asked for. */
export interface PlatformAuditEntry extends AuditTime {
  readonly actorUserId?: string;
  readonly action?: string;
  readonly targetUserId?: string;
  readonly targetWorkspaceId?: string;
  readonly actingThrough?: string;
  /** `1` shows the reads, `0` hides them; unset follows the action asked for. */
  readonly reads?: string;
}

const KEYS = [
  'actorUserId',
  'action',
  'targetUserId',
  'targetWorkspaceId',
  'actingThrough',
  'within',
  'from',
  'to',
  'reads',
] as const satisfies readonly (keyof PlatformAuditEntry)[];

export function platformAuditHref(entry: PlatformAuditEntry): string {
  const params = new URLSearchParams();
  for (const key of KEYS) {
    const value = entry[key];
    if (value !== undefined && value !== '') params.set(key, value);
  }
  const query = params.toString();
  return query === '' ? hrefs.platformAudit() : `${hrefs.platformAudit()}?${query}`;
}

/** Inverse of `platformAuditHref`; empty for any other hash. */
export function platformAuditEntryFromHash(hash: string): PlatformAuditEntry {
  if (!isPlatformAuditHash(hash)) return {};
  const params = new URLSearchParams(hash.split('?')[1] ?? '');
  const entry: { -readonly [K in keyof PlatformAuditEntry]: PlatformAuditEntry[K] } = {};
  for (const key of KEYS) {
    const value = params.get(key);
    if (value !== null && value !== '') entry[key] = value;
  }
  return entry;
}

export function isPlatformAuditHash(hash: string): boolean {
  return hash.split('?')[0] === hrefs.platformAudit();
}

/** Reads are hidden until asked for; asking for a read by its name asks for it. */
export function platformAuditShowsReads(entry: PlatformAuditEntry): boolean {
  if (entry.reads !== undefined) return entry.reads === '1';
  return entry.action !== undefined && isReadAuditAction(entry.action);
}

/** `platform_audit_query`'s filter params. `now`: see `auditTimeParams`. */
export function platformAuditFilter(
  { reads: _reads, within, from, to, ...filter }: PlatformAuditEntry,
  now: number,
): Omit<PlatformAuditEntry, 'reads' | keyof AuditTime> & ReturnType<typeof auditTimeParams> {
  return { ...filter, ...auditTimeParams({ within, from, to }, now) };
}

/** Whose membership a row is about: its object is the Principal, which only the workspace knows by
 *  name; the user is in the call's params (`targetUserId` when a merge brought it back). */
export function platformAuditMemberUserId(
  row: Pick<AuditRecordRow, 'resourceType' | 'payload'>,
): string | undefined {
  if (row.resourceType !== 'principal') return undefined;
  const params = row.payload?.params;
  if (typeof params !== 'object' || params === null) return undefined;
  const { userId, targetUserId } = params as Record<string, unknown>;
  const id = userId ?? targetUserId;
  return typeof id === 'string' ? id : undefined;
}

/** Who a row with no actor that acts through `system` is under; never a user's id, which is a uuid. */
export const PLATFORM_ITSELF = 'system';

/** A platform row as the audit table reads one: its actor is a platform user, not a Principal, and
 *  `''` when it has none (an operator's command on the host), or `PLATFORM_ITSELF` when the platform
 *  did it on its own (an account's lock, legacy 1248). */
export function platformAuditRow(
  row: Omit<AuditRecordRow, 'actorPrincipalId'> & { readonly actorUserId: string | null },
): AuditRecordRow {
  const { actorUserId, ...rest } = row;
  return {
    ...rest,
    actorPrincipalId: actorUserId ?? (row.actingThrough === 'system' ? PLATFORM_ITSELF : ''),
  };
}
