import { describe, expect, it } from 'vitest';
import { planBulkRoleChange } from './bulk-role.js';
import type { PrincipalRow } from './governance.js';

const row = (id: string, patch: Partial<PrincipalRow> = {}): PrincipalRow => ({
  id,
  kind: 'human',
  role: 'member',
  displayName: id,
  createdAt: '2026-09-01T00:00:00.000Z',
  hasApiKey: false,
  ...patch,
});

const skips = (...args: Parameters<typeof planBulkRoleChange>) =>
  planBulkRoleChange(...args).map((entry) => entry.skip);

describe('planBulkRoleChange (console batch 9a)', () => {
  it('leaves out the reader, whoever has the role, and a service credential made owner', () => {
    const chosen = [
      row('me', { role: 'owner' }),
      row('a', { role: 'owner' }),
      row('b'),
      row('svc', { kind: 'service' }),
    ];
    const context = { selfId: 'me', activeHumanOwners: chosen.slice(0, 2) };
    expect(skips(chosen, 'owner', context)).toEqual([
      'self',
      'same_role',
      null,
      'needs_own_confirm',
    ]);
  });

  it('keeps one active owner when every owner is chosen, and claims nothing on an unread list', () => {
    const owners = [row('a', { role: 'owner' }), row('b', { role: 'owner' })];
    expect(skips(owners, 'member', { selfId: null, activeHumanOwners: owners })).toEqual([
      null,
      'last_owner',
    ]);
    expect(skips(owners, 'member', { selfId: null, activeHumanOwners: null })).toEqual([
      null,
      null,
    ]);
  });
});
