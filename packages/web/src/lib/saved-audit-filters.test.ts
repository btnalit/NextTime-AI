// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SAVED_FILTERS_MAX,
  loadSavedAuditFilters,
  removeSavedAuditFilter,
  saveAuditFilter,
} from './saved-audit-filters.js';

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('saved audit filters (console batch 9d)', () => {
  it('keeps a set as the address of the filtered list, and saving the name again replaces it', () => {
    expect(saveAuditFilter('p-1', '改角色', { action: 'set_principal_role' })).toBe(true);
    expect(loadSavedAuditFilters('p-1')).toEqual([
      { name: '改角色', href: '#/govern/audit?action=set_principal_role' },
    ]);
    saveAuditFilter('p-1', '改角色', { action: 'disable_principal', reads: '1' });
    expect(loadSavedAuditFilters('p-1')).toEqual([
      { name: '改角色', href: '#/govern/audit?action=disable_principal&reads=1' },
    ]);
    removeSavedAuditFilter('p-1', '改角色');
    expect(loadSavedAuditFilters('p-1')).toEqual([]);
  });

  it('one person’s sets are not another’s on the same browser (legacy 1024)', () => {
    saveAuditFilter('p-1', 'a', { action: 'x' });
    saveAuditFilter('p-2', 'b', { action: 'y' });
    expect(loadSavedAuditFilters('p-1').map((set) => set.name)).toEqual(['a']);
    expect(loadSavedAuditFilters('p-2').map((set) => set.name)).toEqual(['b']);
    expect(loadSavedAuditFilters('constructor')).toEqual([]);
  });

  it('the oldest gives way past the limit', () => {
    for (let i = 0; i <= SAVED_FILTERS_MAX; i += 1)
      saveAuditFilter('p-1', `n${i}`, { action: 'x' });
    const names = loadSavedAuditFilters('p-1').map((set) => set.name);
    expect(names).toHaveLength(SAVED_FILTERS_MAX);
    expect(names[0]).toBe('n1');
  });

  it('what else storage holds never becomes a link elsewhere, and junk reads as nothing', () => {
    window.localStorage.setItem(
      'nexttime.audit.filters',
      JSON.stringify({
        'p-1': [
          { name: 'bad', href: 'https://evil.example/' },
          { name: 'more', href: '#/govern/audit?action=x&other=1' },
          { name: 3 },
          null,
        ],
        'p-2': 'no',
      }),
    );
    expect(loadSavedAuditFilters('p-1')).toEqual([
      { name: 'bad', href: '#/govern/audit' },
      { name: 'more', href: '#/govern/audit?action=x' },
    ]);
    expect(loadSavedAuditFilters('p-2')).toEqual([]);
    window.localStorage.setItem('nexttime.audit.filters', '{');
    expect(loadSavedAuditFilters('p-1')).toEqual([]);
  });

  it('says so when this browser stores nothing', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    expect(saveAuditFilter('p-1', 'a', { action: 'x' })).toBe(false);
  });
});
