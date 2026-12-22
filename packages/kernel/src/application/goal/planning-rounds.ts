import type {
  GoalPlannerMode,
  PlannerRevisionClass,
  PlannerRevisionClassReasonWire,
  PlanningFailureCategory,
  PlanningPoint,
  PlanningRoundKind,
  PlanningRoundOutcomeReason,
  PlanningRoundStatus,
  TaskStatus,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { writeAudit } from '../../substrate/audit/index.js';
import { findGoalPlannerPrincipal } from '../task/index.js';

/**
 * application/goal/planning-rounds (S11 GO9a; plan §4.1, §4.3, I-PL1, I-PL4; migrations/goal/0014):
 * the rows of a GoalRun's planning — the requester's leave (`goal_planner_delegations`), its rounds
 * (`goal_planning_rounds`) and the revisions the planner proposed — and the one rule every person's
 * action on a paused run applies to them: {@link closePlanning}. What opens and settles a round is
 * the advancer's (`planner.ts`, phase P of `advance.ts`).
 *
 * A round belongs to one pause (I-PL4): once the run leaves it — resumed, ended, cancelled, held
 * by a workspace owner — or its plan is revised, a round still running is `abandoned` (its Task is
 * terminated by the next advance, or by the cancelling run's), and a revision the planner proposed
 * that nobody decided is `rejected` on the person's behalf: it was made for a plan and a pause that
 * are no more. Accepting the planner's revision is such an action too, for every other round.
 *
 * S11 GO9b (goal/0015): an `autonomous` round — opened while an `apply_minor` run kept running —
 * belongs to that running the same way: a person's pause, an owner's hold or a cancel abandons it
 * (`run_not_running`).
 */

/** A round as the advancer and the reads use it, with its Task when it has one. */
export interface PlanningRoundRow {
  readonly id: string;
  readonly goalRunId: string;
  readonly basedOnRevision: number;
  /** S11 GO10b (goal/0016): what the round is for — a step's failed attempt (the step fields
   *  set) or a verification round of the goal (`acceptanceRound` set, the step fields `null`). */
  readonly point: PlanningPoint;
  readonly stepRunId: string | null;
  readonly stepKey: string | null;
  readonly stepAttempt: number | null;
  readonly failureCategory: PlanningFailureCategory | null;
  readonly acceptanceRound: number | null;
  /** S11 GO9b: opened under a pause (`proposal`) or while the run kept running (`autonomous`). */
  readonly kind: PlanningRoundKind;
  readonly status: PlanningRoundStatus;
  readonly revision: number | null;
  /** S11 GO9b: how the platform classed the revision it proposed, and why a major one is. */
  readonly revisionClass: PlannerRevisionClass | null;
  readonly classReasons: readonly PlannerRevisionClassReasonWire[];
  readonly outcomeReason: PlanningRoundOutcomeReason | null;
  readonly detail: string | null;
  readonly createdAt: Date;
  readonly settledAt: Date | null;
  readonly task: {
    readonly id: string;
    readonly status: TaskStatus;
    readonly failureReason: string | null;
    readonly result: unknown;
  } | null;
}

interface PlanningRoundDbRow {
  id: string;
  goal_run_id: string;
  based_on_revision: number;
  step_run_id: string | null;
  step_key: string | null;
  step_attempt: number | null;
  failure_category: PlanningFailureCategory | null;
  acceptance_round: number | null;
  kind: PlanningRoundKind;
  status: PlanningRoundStatus;
  revision: number | null;
  revision_class: PlannerRevisionClass | null;
  class_reasons: PlannerRevisionClassReasonWire[] | null;
  outcome_reason: PlanningRoundOutcomeReason | null;
  detail: string | null;
  created_at: Date;
  settled_at: Date | null;
  task_id: string | null;
  task_status: TaskStatus | null;
  task_failure_reason: string | null;
  task_result: unknown;
}

const ROUND_SELECT = `select pr.id, pr.goal_run_id, pr.based_on_revision, pr.step_run_id, s.step_key,
       pr.step_attempt, pr.failure_category, pr.acceptance_round, pr.kind, pr.status, pr.revision,
       pr.revision_class,
       pr.class_reasons, pr.outcome_reason, pr.detail,
       pr.created_at, pr.settled_at, t.id as task_id, t.status as task_status,
       t.failure_reason as task_failure_reason, t.result as task_result
  from goal_planning_rounds pr
  left join step_runs s on s.workspace_id = pr.workspace_id and s.id = pr.step_run_id
  left join tasks t on t.workspace_id = pr.workspace_id and t.planning_round_id = pr.id`;

function mapRound(row: PlanningRoundDbRow): PlanningRoundRow {
  return {
    id: row.id,
    goalRunId: row.goal_run_id,
    basedOnRevision: row.based_on_revision,
    point: row.acceptance_round === null ? 'step_failure' : 'goal_acceptance',
    stepRunId: row.step_run_id,
    stepKey: row.step_key,
    stepAttempt: row.step_attempt,
    failureCategory: row.failure_category,
    acceptanceRound: row.acceptance_round,
    kind: row.kind,
    status: row.status,
    revision: row.revision,
    revisionClass: row.revision_class,
    // What a reason is about (`capabilities`, `gates`) is read back too, where the reason carries
    // it: the console names them (UX on #866).
    classReasons: (row.class_reasons ?? []).map((reason) => ({
      code: reason.code,
      stepKey: reason.stepKey ?? null,
      ...(reason.capabilities !== undefined && reason.capabilities.length > 0
        ? { capabilities: [...reason.capabilities] }
        : {}),
      ...(reason.gates !== undefined && reason.gates.length > 0
        ? { gates: [...reason.gates] }
        : {}),
    })),
    outcomeReason: row.outcome_reason,
    detail: row.detail,
    createdAt: row.created_at,
    settledAt: row.settled_at,
    task:
      row.task_id !== null && row.task_status !== null
        ? {
            id: row.task_id,
            status: row.task_status,
            failureReason: row.task_failure_reason,
            result: row.task_result,
          }
        : null,
  };
}

/** Every round of a GoalRun, oldest first. */
export async function listPlanningRounds(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
): Promise<readonly PlanningRoundRow[]> {
  const result = await client.query<PlanningRoundDbRow>(
    `${ROUND_SELECT}
      where pr.workspace_id = $1 and pr.goal_run_id = $2
      order by pr.created_at, pr.id`,
    [workspaceId, goalRunId],
  );
  return result.rows.map(mapRound);
}

/** The leave the requester gave the planner when they confirmed the run, or `null`. */
export async function readGoalPlannerMode(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
): Promise<GoalPlannerMode | null> {
  const result = await client.query<{ mode: GoalPlannerMode }>(
    'select mode from goal_planner_delegations where workspace_id = $1 and goal_run_id = $2',
    [workspaceId, goalRunId],
  );
  return result.rows[0]?.mode ?? null;
}

/** The planner leave of several runs (a page of `list_goals`): the runs that have one. */
export async function readGoalPlannerModes(
  client: PoolClient,
  workspaceId: string,
  goalRunIds: readonly string[],
): Promise<ReadonlyMap<string, GoalPlannerMode>> {
  if (goalRunIds.length === 0) return new Map();
  const result = await client.query<{ goal_run_id: string; mode: GoalPlannerMode }>(
    `select goal_run_id, mode from goal_planner_delegations
      where workspace_id = $1 and goal_run_id = any($2::uuid[])`,
    [workspaceId, [...goalRunIds]],
  );
  return new Map(result.rows.map((row) => [row.goal_run_id, row.mode]));
}

/**
 * `confirm_goal`'s `planner`: the requester lets the planner propose revisions of this run when one
 * of its steps fails for them (`propose`), or — S11 GO9b — also lets the platform accept the minor
 * ones for them while the run keeps running (`apply_minor`). Written in the confirming
 * transaction, before the run leaves `proposed` (the table's guard), once.
 */
export async function grantGoalPlanner(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
  requesterId: string,
  mode: GoalPlannerMode,
): Promise<void> {
  await client.query(
    `insert into goal_planner_delegations (workspace_id, goal_run_id, mode, granted_by)
     values ($1, $2, $4, $3)
     on conflict (workspace_id, goal_run_id) do nothing`,
    [workspaceId, goalRunId, requesterId, mode],
  );
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: requesterId,
    action: 'goal_run.planner_granted',
    resourceType: 'goal_run',
    resourceId: goalRunId,
    payload: { mode },
  });
}

/** Who settled a round, for its audit row: a person's action or the advancer. */
export interface PlanningActor {
  readonly principalId: string;
  readonly by: 'person' | 'advancer';
}

/** Settles a running round (the database refuses settling one that is not), with its audit row. */
export async function settlePlanningRound(
  client: PoolClient,
  workspaceId: string,
  actor: PlanningActor,
  round: Pick<PlanningRoundRow, 'id' | 'goalRunId'>,
  outcome:
    | {
        readonly status: 'proposed' | 'applied';
        readonly revision: number;
        /** S11 GO9b: how the platform classed it (`applied`: always `minor`). */
        readonly revisionClass?: PlannerRevisionClass;
        readonly classReasons?: readonly PlannerRevisionClassReasonWire[];
      }
    | { readonly status: 'no_revision'; readonly detail: string }
    | {
        readonly status: 'failed' | 'abandoned';
        readonly reason: PlanningRoundOutcomeReason;
        readonly detail?: string;
      },
): Promise<void> {
  const reason = 'reason' in outcome ? outcome.reason : null;
  const detail = 'detail' in outcome && outcome.detail !== undefined ? outcome.detail : null;
  const proposed = outcome.status === 'proposed' || outcome.status === 'applied' ? outcome : null;
  await client.query(
    `update goal_planning_rounds
        set status = $3, revision = $4, outcome_reason = $5, detail = $6, settled_at = now(),
            revision_class = $7, class_reasons = $8::jsonb
      where workspace_id = $1 and id = $2 and status = 'running'`,
    [
      workspaceId,
      round.id,
      outcome.status,
      proposed ? proposed.revision : null,
      reason,
      detail === null ? null : boundDetail(detail),
      proposed?.revisionClass ?? null,
      JSON.stringify(proposed?.classReasons ?? []),
    ],
  );
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: actor.principalId,
    action: 'goal_planning_round.settle',
    resourceType: 'goal_run',
    resourceId: round.goalRunId,
    payload: {
      by: actor.by,
      planningRoundId: round.id,
      status: outcome.status,
      ...(proposed ? { revision: proposed.revision } : {}),
      ...(proposed?.revisionClass ? { revisionClass: proposed.revisionClass } : {}),
      ...(reason !== null ? { reason } : {}),
    },
  });
}

/** The longest `detail` a round keeps (goal/0014's CHECK). */
export const MAX_PLANNING_DETAIL_CHARS = 2000;

/** `detail` cut to {@link MAX_PLANNING_DETAIL_CHARS} characters, an ellipsis marking the cut. */
export function boundDetail(detail: string): string {
  const chars = [...detail];
  return chars.length <= MAX_PLANNING_DETAIL_CHARS
    ? detail
    : `${chars.slice(0, MAX_PLANNING_DETAIL_CHARS - 1).join('')}…`;
}

/** What a round is abandoned for when its run leaves where it was opened (goal/0015). */
export function leftReason(kind: PlanningRoundKind): 'run_left_pause' | 'run_not_running' {
  return kind === 'autonomous' ? 'run_not_running' : 'run_left_pause';
}

/** Why a person's action ends the run's planning: the run left where its rounds were opened
 *  (resumed, paused, held, cancelled — each round is abandoned `run_left_pause` or, an
 *  `autonomous` one, `run_not_running`), or its plan was revised. */
export type ClosePlanningReason = 'run_left' | 'plan_revised';

export interface ClosedPlanning {
  readonly abandonedRoundIds: readonly string[];
  readonly rejectedRevisions: readonly number[];
}

/**
 * A person's action on the run ends its planning — see the module comment. In the caller's
 * transaction, after its GoalRun lock. `keepRevision`: the planner's revision the action accepts
 * (`decide_plan_revision`), which is left to the caller; `rejectProposals: false` (an owner's
 * hold) leaves undecided proposals to the requester, who may still decide them while held.
 */
export async function closePlanning(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
  actorId: string,
  reason: ClosePlanningReason,
  options: { readonly keepRevision?: number; readonly rejectProposals?: boolean } = {},
): Promise<ClosedPlanning> {
  const actor: PlanningActor = { principalId: actorId, by: 'person' };
  const running = await client.query<{ id: string; kind: PlanningRoundKind }>(
    `select id, kind from goal_planning_rounds
      where workspace_id = $1 and goal_run_id = $2 and status = 'running'`,
    [workspaceId, goalRunId],
  );
  for (const row of running.rows) {
    await settlePlanningRound(
      client,
      workspaceId,
      actor,
      { id: row.id, goalRunId },
      {
        status: 'abandoned',
        reason: reason === 'plan_revised' ? 'plan_revised' : leftReason(row.kind),
      },
    );
  }
  const rejected: number[] = [];
  if (options.rejectProposals !== false) {
    const plannerId = await findGoalPlannerPrincipal(client, workspaceId);
    if (plannerId !== null) {
      const proposals = await client.query<{ id: string; revision: number }>(
        `update plan_revisions set status = 'rejected', decided_by = $4, decided_at = now()
          where workspace_id = $1 and goal_run_id = $2 and proposed_by = $3
            and status = 'proposed' and revision is distinct from $5
          returning id, revision`,
        [workspaceId, goalRunId, plannerId, actorId, options.keepRevision ?? null],
      );
      for (const proposal of proposals.rows) {
        await writeAudit(client, {
          workspaceId,
          actorPrincipalId: actorId,
          action: 'plan_revision.reject',
          resourceType: 'plan_revision',
          resourceId: proposal.id,
          payload: { goalRunId, revision: proposal.revision, by: 'person', reason },
        });
        rejected.push(proposal.revision);
      }
    }
  }
  return { abandonedRoundIds: running.rows.map((row) => row.id), rejectedRevisions: rejected };
}
