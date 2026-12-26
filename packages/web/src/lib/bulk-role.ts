import type { Role } from '@nexttime/shared';
import type { PrincipalRow } from './governance.js';
import { roleChangeTier } from './role-change.js';

/** Why a chosen member is left out of a role change for several people. */
export type BulkRoleSkip =
  | 'same_role'
  | 'self'
  | 'last_owner'
  /** A service credential made owner needs its own irreversible confirm (`roleChangeTier`). */
  | 'needs_own_confirm';

export interface BulkRoleEntry {
  readonly principal: PrincipalRow;
  readonly skip: BulkRoleSkip | null;
}

/**
 * lib/bulk-role (console redesign batch 9a, design round 4 page 6 §02 「批量改角色」): who changes and
 * who is skipped when `chosen` all take the role `to`. The kernel refuses the same things one by
 * one (`last_owner`); saying it first is so the reader sees the outcome before confirming.
 *
 * `activeHumanOwners` is `null` while part of the list is unread: then no one is claimed to be the
 * last owner, and the kernel decides.
 */
export function planBulkRoleChange(
  chosen: readonly PrincipalRow[],
  to: Role,
  context: {
    readonly selfId: string | null;
    readonly activeHumanOwners: readonly PrincipalRow[] | null;
  },
): readonly BulkRoleEntry[] {
  let ownersLeft = context.activeHumanOwners?.length ?? Number.POSITIVE_INFINITY;
  return chosen.map((principal) => {
    if (principal.id === context.selfId) return { principal, skip: 'self' };
    if (principal.role === to) return { principal, skip: 'same_role' };
    if (roleChangeTier(principal.kind, principal.role, to, false) === 'irreversible') {
      return { principal, skip: 'needs_own_confirm' };
    }
    if (principal.kind === 'human' && principal.role === 'owner') {
      if (ownersLeft <= 1) return { principal, skip: 'last_owner' };
      ownersLeft -= 1;
    }
    return { principal, skip: null };
  });
}
