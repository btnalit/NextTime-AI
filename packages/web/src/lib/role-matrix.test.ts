import { CAPABILITY_REGISTRY, roleMayUseCapability } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { MATRIX_ROLES, roleMatrix } from './role-matrix.js';

const rows = roleMatrix((zh) => zh);
const row = (id: string) => {
  const found = rows.find((each) => each.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};
const kinds = (id: string) =>
  Object.fromEntries(row(id).cells.map((cell) => [cell.role, cell.kind]));

describe('role matrix (console batch 9a)', () => {
  it('tells every capability a workspace role may hold, once, as the kernel’s own predicate has it', () => {
    const told = rows.flatMap((each) => each.capabilities.map(({ name }) => name));
    expect(new Set(told).size).toBe(told.length);
    // Left out: the platform administrator's, an admin agent's, and the `<gate>.<operation>`
    // patterns. Everything else has a row, so a new registry group cannot go missing here.
    const expected = CAPABILITY_REGISTRY.filter(
      (capability) =>
        !['platform', 'platform_state', 'admin_proposal'].includes(capability.group) &&
        capability.adminAgentOnly !== true &&
        !capability.name.includes('<'),
    );
    expect([...told].sort()).toEqual(expected.map(({ name }) => name).sort());
    for (const capability of expected) {
      const shown = rows
        .flatMap((each) => each.capabilities)
        .find(({ name }) => name === capability.name);
      expect([...(shown?.roles ?? [])]).toEqual(
        MATRIX_ROLES.filter((role) => roleMayUseCapability(role, capability)),
      );
    }
  });

  it('reads as the design’s table where the registry agrees with it', () => {
    expect(kinds('approve')).toMatchObject({ member: 'none', operator: 'all', owner: 'all' });
    expect(kinds('audit')).toMatchObject({ member: 'none', auditor: 'all', owner: 'all' });
    expect(kinds('manage')).toMatchObject({ member: 'none', operator: 'read', owner: 'all' });
    expect(kinds('graph')).toMatchObject({ member: 'all', auditor: 'read' });
    expect(rows.every((each) => each.cells.at(-1)?.kind === 'all')).toBe(true);
  });

  it('counts what a partly held row lets the role use', () => {
    for (const each of rows) {
      for (const cell of each.cells) {
        const held = each.capabilities.filter(({ roles }) => roles.has(cell.role)).length;
        expect(cell.allowed).toBe(held);
      }
    }
  });
});
