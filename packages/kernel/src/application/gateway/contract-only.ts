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
  // C-006 scheduled tasks (TR1 contract; docs/console-backend-followup-design-2026-12-03.md §7.2).
  list_triggers: 'TR2',
  get_trigger: 'TR2',
  list_trigger_runs: 'TR2',
  preview_trigger_schedule: 'TR2',
  create_trigger: 'TR2',
  update_trigger: 'TR2',
  pause_trigger: 'TR2',
  resume_trigger: 'TR2',
  release_trigger_hold: 'TR2',
  delete_trigger: 'TR2',
  run_trigger_now: 'TR3',
  propose_trigger: 'TR3c',
  confirm_trigger: 'TR3c',
  reject_trigger: 'TR3c',
};

export function isContractOnly(name: string): boolean {
  return Object.hasOwn(CONTRACT_ONLY_CAPABILITIES, name);
}
