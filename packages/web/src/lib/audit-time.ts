import { isoToLocalInput } from './graph-view.js';
import type { Translate } from './i18n.js';

/**
 * lib/audit-time (C-021): the part of an audit list's address that says when — one of the recent
 * spans below, or a stretch with a start, an end, or both. Both audits read it alike
 * (`audit_query`, `platform_audit_query`: `createdFrom` inclusive, `createdBefore` exclusive).
 *
 * The address keeps a span as a span, so a kept filter of 「最近 7 天」 is about the last seven days
 * whenever it is opened, and a start or an end as an instant (UTC), so a link says the same stretch
 * to a reader in another time zone. What it holds that is neither is as if it were not there: the
 * filter then reads 「全部」 and so does the list.
 */
export interface AuditTime {
  /** One of `AUDIT_SPANS`; `from` / `to` go before it. */
  readonly within?: string;
  readonly from?: string;
  readonly to?: string;
}

const HOUR = 60 * 60_000;
const AUDIT_SPANS = { '1h': HOUR, '24h': 24 * HOUR, '7d': 168 * HOUR, '30d': 720 * HOUR } as const;
export type AuditSpan = keyof typeof AUDIT_SPANS;
export const AUDIT_SPAN_VALUES = Object.keys(AUDIT_SPANS) as readonly AuditSpan[];

export function auditSpanLabel(span: AuditSpan, t: Translate): string {
  switch (span) {
    case '1h':
      return t('最近 1 小时', 'Last hour');
    case '24h':
      return t('最近 24 小时', 'Last 24 hours');
    case '7d':
      return t('最近 7 天', 'Last 7 days');
    case '30d':
      return t('最近 30 天', 'Last 30 days');
  }
}

/** `time` as it is understood: a stretch, or else a span, or nothing. */
export function readAuditTime(time: AuditTime): {
  readonly within?: AuditSpan;
  readonly from?: string;
  readonly to?: string;
} {
  const from = instant(time.from);
  const to = instant(time.to);
  if (from !== undefined || to !== undefined) {
    return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) };
  }
  const { within } = time;
  return within !== undefined && Object.hasOwn(AUDIT_SPANS, within)
    ? { within: within as AuditSpan }
    : {};
}

function instant(text: string | undefined): string | undefined {
  // With its offset, as the address is written: a bare local time would mean another instant to
  // every reader.
  if (text === undefined || !/T.*(Z|[+-]\d\d:\d\d)$/.test(text)) return undefined;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

export function isAuditTimeSet(time: AuditTime): boolean {
  return Object.keys(readAuditTime(time)).length > 0;
}

/** A stretch that ends before it starts holds nothing. */
export function isAuditTimeBackwards(time: AuditTime): boolean {
  const { from, to } = readAuditTime(time);
  return from !== undefined && to !== undefined && Date.parse(to) <= Date.parse(from);
}

/** The query's own parameters. `now` is when the span was asked for, held by the page: it must not
 *  move with every render, or each would be another question. */
export function auditTimeParams(
  time: AuditTime,
  now: number,
): { readonly createdFrom?: string; readonly createdBefore?: string } {
  const { within, from, to } = readAuditTime(time);
  if (within !== undefined) {
    return { createdFrom: new Date(now - AUDIT_SPANS[within]).toISOString() };
  }
  return {
    ...(from !== undefined ? { createdFrom: from } : {}),
    ...(to !== undefined ? { createdBefore: to } : {}),
  };
}

/** Where 「指定时间」 starts: today, from midnight in the reader's time zone. */
export function startOfToday(now: number = Date.now()): string {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.toISOString();
}

/** What a `datetime-local` field holds, once it is a time someone may mean: while a year is typed
 *  the field goes through the years 2, 20 and 202. `null`: emptied. `undefined`: not yet. */
export function typedInstant(value: string): string | null | undefined {
  if (value === '') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) || new Date(ms).getFullYear() < 2000
    ? undefined
    : new Date(ms).toISOString();
}

export const localInput = (iso: string | undefined): string =>
  iso === undefined ? '' : isoToLocalInput(iso);
