import type { PoolClient } from 'pg';
import { actingStepKeys } from './plan-acts.js';
import { type GoalPlan, type PlanHint, declaresNoAcceptance, planHints } from './plan.js';
import type { GoalRunRow } from './types.js';

/**
 * C-006 TR3b (design §5.4, goal/0023): whether `goal`, every step of `plan` (a stored
 * `plan_revisions.plan`) done, is reported rather than verified — read-only, started by a
 * scheduled task, `plan` declaring no acceptance check, and never verified before (a round of an
 * earlier stay in `verifying` stays its record; such a run is verified again). The advancer ends
 * the run by it (`advance.ts`), a read words the run by it (`runPlanHints`); the database checks
 * the same (goal/0023).
 */
export async function endsReported(
  client: PoolClient,
  workspaceId: string,
  goal: Pick<GoalRunRow, 'id' | 'fromTrigger' | 'readOnly'>,
  plan: unknown,
): Promise<boolean> {
  if (goal.fromTrigger === null || !goal.readOnly) return false;
  if (!declaresNoAcceptance(plan)) return false;
  const rounds = await client.query(
    'select 1 from goal_acceptance_checks where workspace_id = $1 and goal_run_id = $2 limit 1',
    [workspaceId, goal.id],
  );
  return rounds.rowCount === 0;
}

/** {@link planHints} of `plan` as a revision of `goal` — but for a run that {@link endsReported},
 *  no `requester_confirm_only`: nothing is left to the requester's word there, the run is reported
 *  and judged by no one (C-006 TR3b, UX on #1721). */
export async function runPlanHints(
  client: PoolClient,
  workspaceId: string,
  goal: Pick<GoalRunRow, 'id' | 'fromTrigger' | 'readOnly'>,
  plan: GoalPlan,
): Promise<readonly PlanHint[]> {
  const acting = await actingStepKeys(client, workspaceId, plan, { readOnly: goal.readOnly });
  const hints = planHints(plan, { acts: acting.length > 0 });
  if (!hints.some((hint) => hint.code === 'requester_confirm_only')) return hints;
  if (!(await endsReported(client, workspaceId, goal, plan))) return hints;
  return hints.filter((hint) => hint.code !== 'requester_confirm_only');
}
