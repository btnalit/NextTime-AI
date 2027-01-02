import {
  type ApprovalPlanStep,
  DEFAULT_ACTION_APPROVAL_TIMEOUT_SECONDS,
  type GoalPlan,
  type PlanHint,
  isWorkerPlanStep,
  longestApprovalWait,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  NO_ACTIONS,
  type PlanActionForecasts,
  stepsToApprove,
  unseenBindingHints,
} from './action-hints.js';
import { waitsFor } from './approval-step-changes.js';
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
 *     wall-clock budget, a goal whose every answer comes in time can still run out of it. GO19b: an
 *     action a person has to approve is waited for like a checkpoint, and counts like one;
 *   - `approval_unseen_binding` (GO19b) — a checkpoint's decider does not see a value that an action
 *     behind it will be called with (`action-hints.ts` `unseenBindingHints`);
 *   - `approval_not_waited_for` (GO19b) — steps that start whatever a checkpoint is answered, where
 *     the plan reads as if they waited ({@link notWaitedForHints}).
 *
 * Hints, worked out whenever they are read, as `precheck.ts`'s are: who may decide is a state of the
 * world, and the budget may change with the next revision.
 */

const isApproval = (step: GoalPlan['steps'][number]): step is ApprovalPlanStep =>
  step.kind === 'approval';

/** Since when a goal's time has run, and how long its checkpoints and actions that wait for an answer
 *  may still wait, by step key: whole seconds of the database's clock, which sets when a request
 *  expires. */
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
      where a.workspace_id = $1 and a.goal_run_id = $2 and a.status = 'pending'
     union all
     select s.step_key,
            greatest(0, ceil(extract(epoch from
              r.requested_at + make_interval(secs => $3) - clock_timestamp())))::int as seconds
       from step_runs s
       join action_requests r on r.workspace_id = s.workspace_id and r.id = s.action_request_id
      where s.workspace_id = $1 and s.goal_run_id = $2 and s.status = 'waiting'
        and r.status = 'pending_approval'`,
    [workspaceId, goalRunId, DEFAULT_ACTION_APPROVAL_TIMEOUT_SECONDS],
  );
  return {
    usedSeconds: used.rows[0]?.seconds ?? 0,
    waiting: new Map(waiting.rows.map((row) => [row.step_key, row.seconds])),
  };
}

/**
 * The checkpoints of `asking` that steps under `ahead` do not wait for where a reader may think they
 * do. In any plan: one no step waits for, unless every other comes before it (a last look). In a plan
 * made from a Procedure, whose order is its author's, also each step written after it that does not
 * wait for it, directly or through others: while operation and approval steps were closed, a step that
 * named what it waits for could not name the checkpoint.
 */
function notWaitedForHints(
  plan: GoalPlan,
  asking: readonly ApprovalPlanStep[],
  ahead: ReadonlySet<string>,
  fromProcedure: boolean,
): readonly PlanHint[] {
  const before = waitsFor(plan);
  const keys = plan.steps.map((step) => step.key);
  return asking.flatMap(({ key }) => {
    const holdsNothing = !keys.some((other) => before(other).has(key));
    const unheldKeys = keys
      .filter((_other, index) => holdsNothing || (fromProcedure && index > keys.indexOf(key)))
      .filter((other) => other !== key && ahead.has(other))
      .filter((other) => !before(key).has(other) && !before(other).has(key));
    if (unheldKeys.length === 0) return [];
    const names = `"${unheldKeys.join('", "')}"`;
    const they = unheldKeys.length === 1 ? 'step' : 'steps';
    const [wait, start] = unheldKeys.length === 1 ? ['does', 'starts'] : ['do', 'start'];
    return [
      {
        code: 'approval_not_waited_for' as const,
        message: `${they} ${names} ${wait} not wait for checkpoint "${key}" and ${start} whatever it is answered — to have it hold a step back, put "${key}" in that step's dependsOn`,
        stepKey: key,
        unheldKeys,
      },
    ];
  });
}

/** The hints on `toAsk` — the keys of `plan`'s steps that have yet to be answered; those of a Worker
 *  are passed over. `actions`: what the operation steps among them would meet. `goalRunId`: of a goal
 *  already there, whose time may run and whose checkpoints and actions may wait for an answer: those
 *  count for what they have left, under `toAsk` or not. */
export async function planApprovalHints(
  client: PoolClient,
  workspaceId: string,
  goal: {
    readonly requesterId: string;
    readonly maxWallClockSeconds: number;
    readonly goalRunId?: string;
    /** Whether `plan` was made from a Procedure: the order of its steps is the author's then. */
    readonly fromProcedure: boolean;
    /** The keys that keep their StepRun, when `plan` is not in force yet: a question that waits
     *  under any other key is asked afresh once it is. */
    readonly keptKeys?: ReadonlySet<string>;
  },
  plan: GoalPlan,
  toAsk: ReadonlySet<string>,
  actions: PlanActionForecasts = NO_ACTIONS,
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
  hints.push(...unseenBindingHints(plan, actions, new Set(asking.map((step) => step.key))));
  hints.push(...notWaitedForHints(plan, asking, toAsk, goal.fromProcedure));
  if (plan.steps.every(isWorkerPlanStep)) return hints;
  const { usedSeconds, waiting } =
    goal.goalRunId === undefined
      ? { usedSeconds: 0, waiting: undefined }
      : await readTimes(client, workspaceId, goal.goalRunId);
  const kept = new Map([...(waiting ?? [])].filter(([key]) => goal.keptKeys?.has(key) ?? true));
  const waitSeconds = longestApprovalWait(plan.steps, toAsk, kept, stepsToApprove(actions));
  const leftSeconds = Math.max(0, goal.maxWallClockSeconds - usedSeconds);
  if (waitSeconds > leftSeconds) {
    hints.push({
      code: 'approval_outlasts_budget',
      message: `the people it asks may take ${waitSeconds} seconds in all to answer, one after another, and the goal has ${usedSeconds > 0 ? `${leftSeconds} left of its ${goal.maxWallClockSeconds}` : leftSeconds}: waiting counts as time, so it may run out of it before everyone has answered — give the goal more time, or the steps less`,
      waitSeconds,
    });
  }
  return hints;
}
