import type { PolicyWire } from '@nexttime/shared';

/** What an approval rule does with a request now — what the table and its filter call 处理方式. */
export type PolicyHandling = 'each_time' | 'always_allow' | 'suspended';

/** Legacy 218: an 「总是允许」 given for another definition, or with none on record. Its requests go
 *  back through approval until someone confirms the version in force. */
export function isSuspended(policy: PolicyWire): boolean {
  return policy.autoApprove && policy.autoApproveConsent !== 'current';
}

/** Review #501 on #592 (P2-2): suspended, and the system no longer publishes the action at all —
 *  nothing to reconfirm, only to turn off. */
export function isOrphaned(policy: PolicyWire): boolean {
  return (
    isSuspended(policy) && policy.gatekeeperId !== null && policy.publishedOperationVersion === null
  );
}

export function policyHandling(policy: PolicyWire): PolicyHandling {
  if (!policy.autoApprove) return 'each_time';
  return isSuspended(policy) ? 'suspended' : 'always_allow';
}

/** The rule changed last, or `undefined` when there is none. */
export function lastChanged<T extends { readonly updatedAt: string | null }>(
  rows: readonly T[],
): (T & { readonly updatedAt: string }) | undefined {
  let last: (T & { readonly updatedAt: string }) | undefined;
  for (const row of rows) {
    if (row.updatedAt === null) continue;
    if (last === undefined || Date.parse(row.updatedAt) > Date.parse(last.updatedAt)) {
      last = { ...row, updatedAt: row.updatedAt };
    }
  }
  return last;
}
