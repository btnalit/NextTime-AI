import {
  GOAL_RUN_TRANSITIONS,
  type GoalOutcomeBasis,
  type GoalRunEvent,
  type GoalRunPauseAuthority,
  type GoalRunPauseReason,
  type GoalRunStatus,
  type ObjectiveOutcome,
  STEP_RUN_TRANSITIONS,
  type StepRunEvent,
  type StepRunFailureCategory,
  type StepRunStatus,
  type StepRunWaitingReason,
  transition,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { supersedePendingAbsenceBaselines } from './absence-baselines.js';
import {
  supersedePendingAcceptanceChecks,
  supersedePendingStepAcceptanceChecks,
} from './acceptance-checks.js';
import { supersedePendingCheckBaselines } from './check-baselines.js';
import { withdrawStepApproval } from './step-approvals.js';
import { recordGoalRunTransition, recordStepRunTransition } from './transition-log.js';
import {
  STEP_RUN_ROW_COLUMNS,
  type StepRunDbRow,
  type StepRunRow,
  mapStepRunRow,
} from './types.js';

/**
 * application/goal/moves (S11 GO3a): one GoalRun or StepRun transition — the shared transition
 * table, the status-guarded UPDATE and the transition log (`transition-log.ts`) in one call — for
 * both writers in this module: the advancer (`advance.ts`) and a person's decisions
 * (`control.ts`). The caller holds the GoalRun lock (and the StepRun's), as every writer under a
 * GoalRun does.
 *
 * The actor is the principal the change is made for; `by` tells the advancer's moves from a
 * person's in the audit payload.
 */

export interface GoalMoveActor {
  readonly principalId: string;
  readonly by: 'advancer' | 'person';
}

const FINAL_GOAL_STATUSES: ReadonlySet<GoalRunStatus> = new Set([
  'completed',
  'cancelled',
  'failed',
]);
const FINAL_STEP_STATUSES: ReadonlySet<StepRunStatus> = new Set([
  'succeeded',
  'superseded',
  'cancelled',
  'skipped',
]);

export interface StepMove {
  readonly waitingReason?: StepRunWaitingReason;
  readonly failureCategory?: StepRunFailureCategory;
  /** Required by `supersede`: the revision that removes the step — the GoalRun's current one
   *  once the revision took effect (the step_runs guard checks it). */
  readonly supersededInRevision?: number;
  /** Required by `continue` (legacy 967 stage 3, W3-2): the attempt Task the step's next attempt
   *  continues — its current attempt (`step_runs_continuation_guard`, goal/0025). Every other move
   *  clears it. */
  readonly continuesTaskId?: string;
  /** Required by the `start` of an operation step (GO19b): the ActionRequest the attempt acts
   *  through (`step_runs_operation_guard`, goal/0031). Every other move leaves it as it is. */
  readonly actionRequestId?: string;
  readonly audit?: Record<string, unknown>;
}

/** Moves `step` along `event`; throws when the row is no longer in the status it was read in. A
 *  move of a step waiting on its acceptance supersedes its round's pending checks in the same
 *  transaction (S11 GO4b: a round ends when the step stops waiting on it); one of a step waiting on
 *  a person's decision that ends it without one withdraws the request first (GO19a-1, goal/0028).
 *
 *  A step cancelled or superseded ends at the clock, not at this transaction's start: the person's
 *  transaction may have waited for the lock of an advance that began after it and made the step's
 *  request, and I-G9 would read that request as raised after the step ended. */
export async function moveStepRun(
  client: PoolClient,
  actor: GoalMoveActor,
  step: StepRunRow,
  event: StepRunEvent,
  move: StepMove = {},
): Promise<StepRunRow> {
  const to = transition(STEP_RUN_TRANSITIONS, step.status, event);
  if (to === 'superseded' && move.supersededInRevision === undefined) {
    throw new Error(`superseding step run ${step.id} needs the revision that removes it`);
  }
  if ((event === 'continue') !== (move.continuesTaskId !== undefined)) {
    throw new Error(
      `step run ${step.id}: a continue, and only a continue, names the Task it continues`,
    );
  }
  if ((event === 'start' && step.kind === 'operation') !== (move.actionRequestId !== undefined)) {
    throw new Error(
      `step run ${step.id}: the start of an operation step, and only that, names its request`,
    );
  }
  const withdrawnApproval =
    step.status === 'waiting' &&
    step.waitingReason === 'step_approval' &&
    (to === 'cancelled' || to === 'superseded')
      ? await withdrawStepApproval(client, step, actor, `step_${to}`)
      : null;
  const result = await client.query<StepRunDbRow>(
    `update step_runs
        set status = $3, waiting_reason = $4, failure_category = $5,
            attempt_count = attempt_count + $6, updated_at = now(),
            ended_at = case when $3 in ('cancelled', 'superseded') then clock_timestamp()
                            when $7 then now() else null end,
            superseded_in_revision = coalesce($9, superseded_in_revision),
            continues_task_id = $10, action_request_id = coalesce($11, action_request_id)
      where workspace_id = $1 and id = $2 and status = $8
      returning ${STEP_RUN_ROW_COLUMNS}`,
    [
      step.workspaceId,
      step.id,
      to,
      to === 'waiting' ? (move.waitingReason ?? null) : null,
      to === 'failed' ? (move.failureCategory ?? null) : null,
      event === 'start' ? 1 : 0,
      FINAL_STEP_STATUSES.has(to),
      step.status,
      to === 'superseded' ? move.supersededInRevision : null,
      move.continuesTaskId ?? null,
      move.actionRequestId ?? null,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`step run ${step.id} is no longer ${step.status}`);
  const supersededChecks =
    step.status === 'waiting' && step.waitingReason === 'acceptance'
      ? await supersedePendingStepAcceptanceChecks(client, step.workspaceId, {
          goalRunId: step.goalRunId,
          stepRunId: step.id,
          actorPrincipalId: actor.principalId,
          reason: 'step_moved',
        })
      : 0;
  await recordStepRunTransition(client, step.workspaceId, {
    actorPrincipalId: actor.principalId,
    action: `step_run.${event}`,
    goalRunId: step.goalRunId,
    stepRunId: step.id,
    resultingStatus: to,
    extraAuditPayload: {
      by: actor.by,
      stepKey: step.stepKey,
      ...(to === 'waiting' ? { waitingReason: move.waitingReason } : {}),
      ...(to === 'failed' ? { failureCategory: move.failureCategory } : {}),
      ...(to === 'superseded' ? { supersededInRevision: move.supersededInRevision } : {}),
      ...(event === 'continue' ? { continuesTaskId: move.continuesTaskId } : {}),
      ...(move.actionRequestId !== undefined ? { actionRequestId: move.actionRequestId } : {}),
      ...(supersededChecks > 0 ? { supersededAcceptanceChecks: supersededChecks } : {}),
      ...(withdrawnApproval !== null ? { withdrawnStepApprovalId: withdrawnApproval } : {}),
      ...move.audit,
    },
  });
  return mapStepRunRow(row);
}

export interface GoalMove {
  /** Set exactly while paused (`goal_runs_pause_reason`): required by `pause`, cleared otherwise. */
  readonly pauseReason?: GoalRunPauseReason;
  /** A person's `pause`: who paused and the authority it carries (goal/0004). Absent when the
   *  advancer pauses; cleared by every move out of `paused`. */
  readonly pausedBy?: { readonly principalId: string; readonly authority: GoalRunPauseAuthority };
  /** Only on `finish_cancel` (`goal_runs_cleanup_pending`). */
  readonly cleanupPending?: boolean;
  /** `now`: the run is due at once (a person resumed or cancelled it). Otherwise `next_tick_at`
   *  stays as it is — the advance writes it last — and a final status clears it (goal/0002). */
  readonly due?: 'now';
  /** Only on `complete` (`goal_runs_outcome`): the objective outcome, what it rests on (I-G5) and,
   *  for an outcome on the requester's word, their Decision (goal/0005). Never on `report`
   *  (C-006 TR3b, goal/0023): a reported run completes with no outcome — nobody judged it. */
  readonly outcome?: {
    readonly outcome: ObjectiveOutcome;
    readonly basis: GoalOutcomeBasis;
    readonly decisionId?: string;
  };
  readonly audit?: Record<string, unknown>;
}

/** Moves the GoalRun `goal` (in status `from`) along `event`; returns the new status. A move out of
 *  `verifying` supersedes the round's pending acceptance checks in the same transaction (S11 GO4a:
 *  nothing is observed for a run that is not verifying, and no row of an ended round stays
 *  pending); a move out of `running` its steps' pending ones (S11 GO4b: nothing is observed for a
 *  step of a run that is not running — resuming it verifies the step in a new round) and its
 *  absence checks' pending baselines (S11 「门确认不存在」 B-c: resuming it takes them again). */
export async function moveGoalRun(
  client: PoolClient,
  actor: GoalMoveActor,
  goal: { readonly workspaceId: string; readonly id: string },
  from: GoalRunStatus,
  event: GoalRunEvent,
  move: GoalMove = {},
): Promise<GoalRunStatus> {
  const to = transition(GOAL_RUN_TRANSITIONS, from, event);
  if ((to === 'completed' && event !== 'report') !== (move.outcome !== undefined)) {
    throw new Error(
      `goal run ${goal.id}: an outcome is given exactly when it completes, except by a report`,
    );
  }
  const final = FINAL_GOAL_STATUSES.has(to);
  const result = await client.query(
    `update goal_runs
        set status = $3, pause_reason = $4, cleanup_pending = $5, updated_at = now(),
            ended_at = case when $6 then now() else ended_at end,
            next_tick_at = case when $6 then null when $7 then now() else next_tick_at end,
            paused_by = $9, paused_by_authority = $10,
            advance_failures = case when $11 then 0 else advance_failures end,
            outcome = $12, outcome_basis = $13, outcome_decision_id = $14
      where workspace_id = $1 and id = $2 and status = $8`,
    [
      goal.workspaceId,
      goal.id,
      to,
      to === 'paused' ? (move.pauseReason ?? null) : null,
      move.cleanupPending ?? false,
      final,
      move.due === 'now',
      from,
      to === 'paused' ? (move.pausedBy?.principalId ?? null) : null,
      to === 'paused' ? (move.pausedBy?.authority ?? null) : null,
      // A person's resume gives the run a fresh count of failed advances (legacy 356).
      event === 'resume',
      move.outcome?.outcome ?? null,
      move.outcome?.basis ?? null,
      move.outcome?.decisionId ?? null,
    ],
  );
  if ((result.rowCount ?? 0) === 0) throw new Error(`goal run ${goal.id} is no longer ${from}`);
  const supersededChecks =
    from === 'verifying'
      ? await supersedePendingAcceptanceChecks(client, goal.workspaceId, {
          goalRunId: goal.id,
          actorPrincipalId: actor.principalId,
          reason: 'goal_moved',
        })
      : from === 'running'
        ? await supersedePendingStepAcceptanceChecks(client, goal.workspaceId, {
            goalRunId: goal.id,
            actorPrincipalId: actor.principalId,
            reason: 'goal_moved',
          })
        : 0;
  const supersededBaselines =
    from === 'running'
      ? await supersedePendingAbsenceBaselines(client, goal.workspaceId, {
          goalRunId: goal.id,
          actorPrincipalId: actor.principalId,
          reason: 'goal_moved',
        })
      : 0;
  const supersededCheckBaselines =
    from === 'running'
      ? await supersedePendingCheckBaselines(client, goal.workspaceId, {
          goalRunId: goal.id,
          actorPrincipalId: actor.principalId,
          reason: 'goal_moved',
        })
      : 0;
  await recordGoalRunTransition(client, goal.workspaceId, {
    actorPrincipalId: actor.principalId,
    change: event,
    goalRunId: goal.id,
    resultingStatus: to,
    ...(to === 'paused' && actor.by === 'person' ? { pausedByAct: actor.principalId } : {}),
    extraAuditPayload: {
      by: actor.by,
      ...(to === 'paused' && move.pausedBy ? { pausedByAuthority: move.pausedBy.authority } : {}),
      ...(move.outcome
        ? {
            outcome: move.outcome.outcome,
            outcomeBasis: move.outcome.basis,
            ...(move.outcome.decisionId ? { outcomeDecisionId: move.outcome.decisionId } : {}),
          }
        : {}),
      ...(supersededChecks > 0 ? { supersededAcceptanceChecks: supersededChecks } : {}),
      ...(supersededBaselines > 0 ? { supersededAbsenceBaselines: supersededBaselines } : {}),
      ...(supersededCheckBaselines > 0
        ? { supersededCheckBaselines: supersededCheckBaselines }
        : {}),
      ...move.audit,
    },
  });
  return to;
}
