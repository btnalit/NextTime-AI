import {
  type ApprovalPlanStep,
  type GoalPlan,
  type PlanHint,
  longestApprovalWait,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { listStepApprovalDeciders } from './step-approvals.js';

/**
 * application/goal/approval-hints (GO19a-1, docs/procedure-steps-in-goals-design-2026-12-22.md
 * §9.1): the dead ends a plan's checkpoints would run into, said while it is still to be confirmed.
 *
 *   - `step_approval_no_approver` — nobody may decide it now: the run would pause when it gets there
 *     (`advance.ts`, by the same `listStepApprovalDeciders`);
 *   - `approval_outlasts_budget` — people may take longer to answer than the goal has left. Waiting
 *     counts as time (I-G6), so the checkpoints one after another on the plan's longest line of
 *     dependencies are added up, one that is waiting for what it has left: past what remains of the
 *     wall-clock budget, a goal whose every answer comes in time can still run out of it.
 *
 * Hints, worked out whenever they are read, as `precheck.ts`'s are: who may decide is a state of the
 * world, and the budget may change with the next revision.
 */

const isApproval = (step: GoalPlan['steps'][number]): step is ApprovalPlanStep =>
  step.kind === 'approval';

/** Since when a goal's time has run, and how long its checkpoints that wait for an answer may still
 *  wait, by step key: whole seconds of the database's clock, which sets when a request expires. */
async function readTimes(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
): Promise<{ readonly usedSeconds: number; readonly waiting: ReadonlyMap<string, number> }> {
  const used = await client.query<{ seconds: number }>(
    `select greatest(0, floor(extract(epoch from clock_timestamp() - confirmed_at)))::int as seconds
       from goal_runs where workspace_id = $1 and id = $2 and confirmed_at is not null`,
    [workspaceId, goalRunId],
  );
  const waiting = await client.query<{ step_key: string; seconds: number }>(
    `select s.step_key,
            greatest(0, ceil(extract(epoch from a.expires_at - clock_timestamp())))::int as seconds
       from step_approvals a
       join step_runs s on s.workspace_id = a.workspace_id and s.id = a.step_run_id
      where a.workspace_id = $1 and a.goal_run_id = $2 and a.status = 'pending'`,
    [workspaceId, goalRunId],
  );
  return {
    usedSeconds: used.rows[0]?.seconds ?? 0,
    waiting: new Map(waiting.rows.map((row) => [row.step_key, row.seconds])),
  };
}

/** The hints on `toAsk` — the keys of `plan`'s steps that have yet to be answered; other kinds are
 *  passed over. `goalRunId`: of a goal already there, whose time may run and whose checkpoints may
 *  wait for an answer: those count for what they have left, under `toAsk` or not. */
export async function planApprovalHints(
  client: PoolClient,
  workspaceId: string,
  goal: {
    readonly requesterId: string;
    readonly maxWallClockSeconds: number;
    readonly goalRunId?: string;
    /** The keys that keep their StepRun, when `plan` is not in force yet: a question that waits
     *  under any other key is asked afresh once it is. */
    readonly keptKeys?: ReadonlySet<string>;
  },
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
  if (!plan.steps.some(isApproval)) return hints;
  const { usedSeconds, waiting } =
    goal.goalRunId === undefined
      ? { usedSeconds: 0, waiting: undefined }
      : await readTimes(client, workspaceId, goal.goalRunId);
  const kept = new Map([...(waiting ?? [])].filter(([key]) => goal.keptKeys?.has(key) ?? true));
  const waitSeconds = longestApprovalWait(plan.steps, toAsk, kept);
  const leftSeconds = Math.max(0, goal.maxWallClockSeconds - usedSeconds);
  if (waitSeconds > leftSeconds) {
    hints.push({
      code: 'approval_outlasts_budget',
      message: `its approval steps may wait ${waitSeconds} seconds in all, one after another, and the goal has ${usedSeconds > 0 ? `${leftSeconds} left of its ${goal.maxWallClockSeconds}` : leftSeconds}: waiting counts as time, so it may run out of it before everyone has answered — give the goal more time, or the steps less`,
      waitSeconds,
    });
  }
  return hints;
}
