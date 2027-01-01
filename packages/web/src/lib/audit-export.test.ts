import { describe, expect, it } from 'vitest';
import { auditCsv, csvCell } from './audit-export.js';
import type { AuditRecordRow } from './audit.js';

const zh = <T>(text: T) => text;
const audit = (over: Partial<AuditRecordRow> = {}): AuditRecordRow => ({
  id: 'audit-1',
  actorPrincipalId: 'p-1',
  action: 'set_principal_role',
  resourceType: 'principal',
  resourceId: 'p-2',
  payload: {},
  createdAt: '2026-12-26T10:00:00.000Z',
  actingThrough: null,
  actingName: null,
  ...over,
});

describe('csvCell (console batch 9d)', () => {
  it('quotes what CSV would split on', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
  });

  it('a value a spreadsheet would run as a formula is text', () => {
    for (const start of ['=', '+', '-', '@', '\t', '\r']) {
      expect(csvCell(`${start}1`).replace(/^"/, '').startsWith("'")).toBe(true);
    }
    expect(csvCell('=HYPERLINK("https://x.example","go")')).toBe(
      '"\'=HYPERLINK(""https://x.example"",""go"")"',
    );
  });
});

describe('auditCsv', () => {
  const names: Readonly<Record<string, string>> = { 'p-1': 'Alice', 'p-2': '=Bob' };

  it('one line per row under the page’s own columns, then the raw values', () => {
    const csv = auditCsv([audit(), audit({ id: 'audit-2' })], (id) => names[id], zh);
    // The byte order mark first, or a spreadsheet reads the Chinese in its own code page.
    expect(csv.startsWith('\uFEFF时间,谁,经由,')).toBe(true);
    const lines = csv.trimEnd().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('2026-12-26T10:00:00.000Z,Alice,');
    expect(lines[1]).toContain(",'=Bob,成功,");
    expect(lines[1]).toContain('set_principal_role,p-1,principal,p-2,audit-1,{}');
  });

  it('says whether an account was turned off or on, as the page does', () => {
    const csv = auditCsv(
      [audit({ action: 'set_user_status', payload: { params: { status: 'disabled' } } })],
      () => undefined,
      zh,
    );
    expect(csv).toContain(',停用用户,');
  });

  it('masks a secret-named field as the page does, and says why a call was refused', () => {
    const csv = auditCsv(
      [
        audit({
          payload: {
            password: 'hunter2-hunter2',
            outcome: 'refused',
            refusal: { code: 'role_insufficient', status: 403 },
          },
        }),
      ],
      () => undefined,
      zh,
    );
    expect(csv).not.toContain('hunter2');
    expect(csv).toContain('被拦下,role_insufficient,');
  });
});
