import { describe, expect, it } from 'vitest';
import {
  auditTimeParams,
  isAuditTimeBackwards,
  isAuditTimeSet,
  localInput,
  readAuditTime,
  startOfToday,
  typedInstant,
} from './audit-time.js';
import { auditEntryFromHash, auditHref } from './audit.js';

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const FROM = '2026-12-25T07:00:00.000Z';
const TO = '2026-12-25T15:00:00.000Z';

describe('lib/audit-time (C-021)', () => {
  it('asks for a span back from now, or for a stretch with either end', () => {
    expect(auditTimeParams({}, NOW)).toEqual({});
    expect(auditTimeParams({ within: '24h' }, NOW)).toEqual({
      createdFrom: '2026-12-30T12:00:00.000Z',
    });
    expect(auditTimeParams({ from: FROM, to: TO }, NOW)).toEqual({
      createdFrom: FROM,
      createdBefore: TO,
    });
    expect(auditTimeParams({ to: TO }, NOW)).toEqual({ createdBefore: TO });
    expect(auditTimeParams({ within: '7d', from: FROM }, NOW)).toEqual({ createdFrom: FROM });
  });

  it('takes what it cannot read for nothing, in the query as in the filter', () => {
    for (const junk of ['yesterday', '2026-12-25', '2026-12-25T07:00', '__proto__', '']) {
      const time = { within: junk, from: junk, to: junk };
      expect(readAuditTime(time), junk).toEqual({});
      expect(isAuditTimeSet(time), junk).toBe(false);
      expect(auditTimeParams(time, NOW), junk).toEqual({});
    }
    expect(readAuditTime({ from: '2026-12-25T15:00:00+08:00' })).toEqual({ from: FROM });
  });

  it('knows a stretch that holds nothing', () => {
    expect(isAuditTimeBackwards({ from: FROM, to: TO })).toBe(false);
    expect(isAuditTimeBackwards({ from: TO, to: FROM })).toBe(true);
    expect(isAuditTimeBackwards({ from: FROM, to: FROM })).toBe(true);
    expect(isAuditTimeBackwards({ from: TO })).toBe(false);
  });

  it('stands in the address and comes back from it', () => {
    const entry = { action: 'approve', from: FROM, to: TO };
    expect(auditEntryFromHash(auditHref(entry))).toEqual(entry);
    expect(auditEntryFromHash(auditHref({ within: '7d' }))).toEqual({ within: '7d' });
  });

  it('reads a field in the reader’s own time zone, and not a year half typed', () => {
    const local = localInput(FROM);
    expect(typedInstant(local)).toBe(FROM);
    expect(typedInstant('')).toBeNull();
    expect(typedInstant('0202-12-25T07:00')).toBeUndefined();
    expect(localInput(undefined)).toBe('');
    expect(localInput(startOfToday(NOW))).toMatch(/T00:00$/);
  });
});
