import type { PoolLike } from '../../adapters/db/pool.js';
import type { AcceptanceCheckDeps } from './acceptance-check.js';
import { listDueCheckBaselines, runCheckBaseline } from './check-baseline.js';

/**
 * Test support (RS2): the platform's looks at `goalRunId`'s own checks before its work, taken now
 * with a gate that answers every one of them with `data` — by default nothing a predicate can be
 * judged on, so a check that expects a change goes on, as one does whose target is not there yet.
 * Returns what each came to; the caller advances the run when there was any.
 */
export async function takeCheckBaselines(
  pool: PoolLike,
  goalRunId: string,
  data: unknown = null,
): Promise<readonly string[]> {
  const gatekeeperClient = { observe: async () => ({ data }) };
  const outcomes: string[] = [];
  for (const due of await listDueCheckBaselines(pool, 1000)) {
    if (due.goalRunId !== goalRunId) continue;
    outcomes.push(await runCheckBaseline({ pool, gatekeeperClient } as AcceptanceCheckDeps, due));
  }
  return outcomes;
}
