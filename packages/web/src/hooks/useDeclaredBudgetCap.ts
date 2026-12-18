import type { QuotaListEntryWire } from '@nexttime/shared';
import type { CapabilityCaller } from '../lib/clients.js';
import { useCapabilityList } from './useCapability.js';
import { useRoleCan } from './useRoleCan.js';

/**
 * hooks/useDeclaredBudgetCap: the workspace's cap on a declared token budget
 * (`task.max_token_budget`), as `list_quotas` gives it — legacy 1123 (#1809 UX). The kernel starts
 * a Task with `min(declared, cap)`, so where a Worker definition's declared budget is shown, the
 * console says when the cap is what a Task actually gets.
 *
 * A number is the cap; `null` is no cap (the quota set empty); `undefined` is not known — the
 * reader's role may not read the quotas (an operator or owner read), or the read has not
 * answered — and nothing is said.
 */
export function useDeclaredBudgetCap(http: CapabilityCaller): number | null | undefined {
  const can = useRoleCan(http);
  const quotas = useCapabilityList<QuotaListEntryWire>(http, 'list_quotas', undefined, {
    enabled: can('list_quotas') === true,
  });
  if (quotas.state.status !== 'ready') return undefined;
  return quotas.state.data.items.find((entry) => entry.key === 'task.max_token_budget')?.value;
}
