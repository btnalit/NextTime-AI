import {
  type ApprovalPlanStep,
  DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS,
  type GoalPlan,
  type PlanHint,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { listStepApprovalDeciders } from './step-approvals.js';

/**
 * application/goal/approval-hints (GO19a-1, docs/procedure-steps-in-goals-design-2026-12-22.md
 * §9.1): the dead ends a plan's checkpoints would run into, said while it is still to be confirmed.
 *
 *   - `step_approval_no_approver` — nobody may decide it now: the run would pause when it gets there
 *     (`advance.ts`, by the same `listStepApprovalDeciders`);
 *   - `approval_outlasts_budget` — people may take longer to answer than the goal has. Waiting counts
 *     as time (I-G6), so the checkpoints one after another on the plan's longest line of
 *     dependencies are added up: past the wall-clock budget, a goal whose every answer comes in time
 *     can still run out of it.
 *
 * Hints, worked out whenever they are read, as `precheck.ts`'s are: who may decide is a state of the
 * world, and the budget may change with the next revision.
 */

const isApproval = (step: GoalPlan['steps'][number]): step is ApprovalPlanStep =>
  step.kind === 'approval';

/** The hints on `toAsk` — the keys of `plan`'s steps that have yet to ask; other kinds are passed
 *  over. */
export async function planApprovalHints(
  client: PoolClient,
  workspaceId: string,
  goal: { readonly requesterId: string; readonly maxWallClockSeconds: number },
  plan: GoalPlan,
  toAsk: ReadonlySet<string>,
): Promise<readonly PlanHint[]> {
  const asking = plan.steps.filter(isApproval).filter((step) => toAsk.has(step.key));
  const hints: PlanHint[] = [];
  for (const step of asking) {
    const deciders = await listStepApprovalDeciders(
      client,
      workspaceId,
      step.approver,
      goal.requesterId,
    );
    if (deciders.length > 0) continue;
    hints.push({
      code: 'step_approval_no_approver',
      message:
        step.approver.kind === 'gate'
          ? `step "${step.key}": nobody may decide it now — no active person other than the requester may approve actions on gate ${step.approver.gatekeeperId}, so the goal would pause there; ask the requester instead, or have an owner grant that gate to another operator`
          : `step "${step.key}": nobody may decide it now — its requester is not active here, so the goal would pause there`,
      stepKey: step.key,
      ...(step.approver.kind === 'gate' ? { gatekeeperIds: [step.approver.gatekeeperId] } : {}),
    });
  }
  const waitSeconds = longestWait(plan, asking);
  if (waitSeconds > goal.maxWallClockSeconds) {
    hints.push({
      code: 'approval_outlasts_budget',
      message: `its approval steps may wait ${waitSeconds} seconds in all, one after another, and the goal has ${goal.maxWallClockSeconds}: waiting counts as time, so it may run out of it before everyone has answered — give the goal more time, or the steps less`,
      waitSeconds,
    });
  }
  return hints;
}

/** The most time `asking` can take when each waits as long as it may: those one after another on
 *  one line of dependencies are added up, those side by side are not. */
function longestWait(plan: GoalPlan, asking: readonly ApprovalPlanStep[]): number {
  const own = new Map(
    asking.map((step) => [step.key, step.timeoutSeconds ?? DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS]),
  );
  const steps = new Map(plan.steps.map((step) => [step.key, step]));
  const known = new Map<string, number>();
  // A validated plan has no cycle (`parsePlan`).
  const until = (key: string): number => {
    const found = known.get(key);
    if (found !== undefined) return found;
    const before = (steps.get(key)?.dependsOn ?? []).map(until);
    const seconds = Math.max(0, ...before) + (own.get(key) ?? 0);
    known.set(key, seconds);
    return seconds;
  };
  return Math.max(0, ...plan.steps.map((step) => until(step.key)));
}
