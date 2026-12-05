import type { CapabilityName } from '@nexttime/shared';

/**
 * application/gateway/contract-only: capabilities registered ahead of their implementation — the
 * "contract first" order of docs/console/handoff.md §6.8, where the core side merges the contract
 * (the registry rows, the wire, the push events) before the code behind it, so the console can
 * build against it. Each names the task whose PR adds its handler. Until then `dispatch.ts`
 * answers it 501 (`CapabilityNotImplementedError`), as it does for any registered name with no
 * handler.
 *
 * dispatch.test.ts holds the list to the code both ways: every registered capability has a handler
 * or is named here, and none named here has one — so a handler's PR takes its name off, and the
 * list only shrinks. The repeat-call walk (repeat-call.integration.test.ts) starts exercising a
 * capability's declared `repeat` the moment it leaves this list.
 */
export const CONTRACT_ONLY_CAPABILITIES: Readonly<Partial<Record<CapabilityName, string>>> = {
  // Empty: the last of C-005's attachment capabilities (`read_attachment`) landed with AT2.
};

export function isContractOnly(name: string): boolean {
  return Object.hasOwn(CONTRACT_ONLY_CAPABILITIES, name);
}
