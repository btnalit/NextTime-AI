import type { GoalRefutationCause, GoalRunStatus } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { redactedForAudit, shownFreeText } from '../../governance/redaction/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { lockRequesterRun, normalizeNote } from './acceptance.js';
import { GoalRunInputError, GoalRunStateError } from './service.js';
import type { GoalControlActor } from './types.js';

/**
 * application/goal/refutations (RS3; docs/goal-refutation-design-2026-12-23.md): the requester
 * says, after their goal ended `achieved`, that it was not — and may take that back.
 *
 * A record of its own (`goal_refutations`, migration goal/0027), never a change to the GoalRun:
 * the outcome, its basis and its Decision are what happened when it ended (I-G5, I-G17). The run is
 * only locked, so two calls about it take turns. No Decision and no Activity either: a Decision is
 * what an outcome rests on, and the row carries its own provenance — who, when, why. Nobody is
 * notified: whoever would be told is the one saying it.
 *
 *   - {@link refuteGoalRun}: only the requester, only a run `completed` as `achieved`, at any time
 *     after. What it says is never edited (I-G19): the same cause and reason again finds the one in
 *     force; another is refused, so words written later are not silently dropped — withdraw first.
 *   - {@link withdrawGoalRefutation}: whoever gave it takes it back, once; the row stays.
 *   - {@link readLiveRefutations}, {@link readGoalRefutations}: what a reader gets. Reads that take
 *     a goal's outcome for "this worked" go through the one in force (I-G20): here for whole
 *     records, `live-refutation.ts` for a query.
 */

export interface GoalRefutationView {
  readonly id: string;
  readonly goalRunId: string;
  readonly cause: GoalRefutationCause;
  /** The requester's words, with a suspected credential masked as every read of free text does. */
  readonly reason: string;
  readonly givenBy: string;
  readonly givenAt: Date;
  readonly withdrawnBy: string | null;
  readonly withdrawnAt: Date | null;
  readonly withdrawalNote: string | null;
}

/** A refutation that is not this goal's — or is nobody's. */
export class GoalRefutationNotFoundError extends Error {
  constructor(goalRunId: string, refutationId: string) {
    super(`goal run ${goalRunId} has no refutation ${refutationId}`);
    this.name = 'GoalRefutationNotFoundError';
  }
}

interface RefutationRow {
  id: string;
  goal_run_id: string;
  cause: GoalRefutationCause;
  reason: string;
  given_by: string;
  given_at: Date;
  withdrawn_by: string | null;
  withdrawn_at: Date | null;
  withdrawal_note: string | null;
}

const REFUTATION_COLUMNS =
  'id, goal_run_id, cause, reason, given_by, given_at, withdrawn_by, withdrawn_at, withdrawal_note';

function refutationView(row: RefutationRow): GoalRefutationView {
  return {
    id: row.id,
    goalRunId: row.goal_run_id,
    cause: row.cause,
    reason: shownFreeText(row.reason),
    givenBy: row.given_by,
    givenAt: row.given_at,
    withdrawnBy: row.withdrawn_by,
    withdrawnAt: row.withdrawn_at,
    withdrawalNote: row.withdrawal_note === null ? null : shownFreeText(row.withdrawal_note),
  };
}

export interface GoalRefutationResult {
  /** The run's, which neither operation changes. */
  readonly status: GoalRunStatus;
  readonly changed: boolean;
  readonly refutation: GoalRefutationView;
}

const REQUESTER_ONLY = 'only the requester refutes the outcome of a goal run';

export interface RefuteGoalRunInput {
  readonly goalRunId: string;
  readonly actor: GoalControlActor;
  readonly cause: GoalRefutationCause;
  readonly reason: string;
}

/** The requester says a run that ended `achieved` was not — see the module comment. */
export async function refuteGoalRun(
  client: PoolClient,
  workspaceId: string,
  input: RefuteGoalRunInput,
): Promise<GoalRefutationResult> {
  const goal = await lockRequesterRun(
    client,
    workspaceId,
    input.goalRunId,
    input.actor,
    REQUESTER_ONLY,
  );
  if (goal.status !== 'completed' || goal.outcome !== 'achieved') {
    throw new GoalRunStateError(
      `goal run ${goal.id} is ${goal.status}${goal.outcome ? ` (${goal.outcome})` : ''}; only a run that ended achieved is refuted`,
    );
  }
  const reason = normalizeNote(input.reason, 'reason');
  if (reason === undefined) throw new GoalRunInputError('a refutation says why: give a reason');

  const inForce = await client.query<RefutationRow>(
    `select ${REFUTATION_COLUMNS} from goal_refutations
      where workspace_id = $1 and goal_run_id = $2 and withdrawn_at is null`,
    [workspaceId, goal.id],
  );
  const existing = inForce.rows[0];
  if (existing) {
    if (existing.cause !== input.cause || existing.reason !== reason) {
      throw new GoalRunStateError(
        `goal run ${goal.id} is refuted already, for another cause or reason (refutation ${existing.id}); withdraw that one first`,
      );
    }
    return { status: goal.status, changed: false, refutation: refutationView(existing) };
  }

  // The clock's time, not the transaction's start (`now()`): this one may have waited for the run
  // while an earlier refutation was given or withdrawn, and a goal's history reads by it.
  const inserted = await client.query<RefutationRow>(
    `insert into goal_refutations (workspace_id, goal_run_id, cause, reason, given_by, given_at)
     values ($1, $2, $3, $4, $5, clock_timestamp())
     returning ${REFUTATION_COLUMNS}`,
    [workspaceId, goal.id, input.cause, reason, input.actor.principalId],
  );
  const row = inserted.rows[0];
  if (!row) throw new Error('refuteGoalRun: INSERT ... RETURNING produced no row');
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: input.actor.principalId,
    action: 'goal_run.refute',
    resourceType: 'goal_run',
    resourceId: goal.id,
    payload: {
      refutationId: row.id,
      cause: row.cause,
      outcome: goal.outcome,
      outcomeBasis: goal.outcomeBasis,
      ...redactedForAudit({ reason }),
    },
  });
  return { status: goal.status, changed: true, refutation: refutationView(row) };
}

export interface WithdrawGoalRefutationInput {
  readonly goalRunId: string;
  readonly actor: GoalControlActor;
  readonly refutationId: string;
  readonly note?: string;
}

/** The requester takes a refutation back — see the module comment. */
export async function withdrawGoalRefutation(
  client: PoolClient,
  workspaceId: string,
  input: WithdrawGoalRefutationInput,
): Promise<GoalRefutationResult> {
  const goal = await lockRequesterRun(
    client,
    workspaceId,
    input.goalRunId,
    input.actor,
    REQUESTER_ONLY,
  );
  const found = await client.query<RefutationRow>(
    `select ${REFUTATION_COLUMNS} from goal_refutations
      where workspace_id = $1 and goal_run_id = $2 and id = $3`,
    [workspaceId, goal.id, input.refutationId],
  );
  const existing = found.rows[0];
  if (!existing) throw new GoalRefutationNotFoundError(goal.id, input.refutationId);
  if (existing.withdrawn_at !== null) {
    return { status: goal.status, changed: false, refutation: refutationView(existing) };
  }
  const note = normalizeNote(input.note);
  const updated = await client.query<RefutationRow>(
    `update goal_refutations
        set withdrawn_by = $4, withdrawn_at = clock_timestamp(), withdrawal_note = $5
      where workspace_id = $1 and goal_run_id = $2 and id = $3
      returning ${REFUTATION_COLUMNS}`,
    [workspaceId, goal.id, existing.id, input.actor.principalId, note ?? null],
  );
  const row = updated.rows[0];
  if (!row) throw new Error('withdrawGoalRefutation: UPDATE ... RETURNING produced no row');
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: input.actor.principalId,
    action: 'goal_run.withdraw_refutation',
    resourceType: 'goal_run',
    resourceId: goal.id,
    payload: {
      refutationId: row.id,
      cause: row.cause,
      outcome: goal.outcome,
      outcomeBasis: goal.outcomeBasis,
      ...(note ? redactedForAudit({ note }) : {}),
    },
  });
  return { status: goal.status, changed: true, refutation: refutationView(row) };
}

/** The refutation in force of each of `goalRunIds`, by goal; a goal without one is not in it. */
export async function readLiveRefutations(
  client: PoolClient,
  workspaceId: string,
  goalRunIds: readonly string[],
): Promise<ReadonlyMap<string, GoalRefutationView>> {
  if (goalRunIds.length === 0) return new Map();
  const result = await client.query<RefutationRow>(
    `select ${REFUTATION_COLUMNS} from goal_refutations
      where workspace_id = $1 and goal_run_id = any($2::uuid[]) and withdrawn_at is null`,
    [workspaceId, [...new Set(goalRunIds)]],
  );
  return new Map(result.rows.map((row) => [row.goal_run_id, refutationView(row)]));
}

/** Every refutation of a run, withdrawn ones included, oldest first. */
export async function readGoalRefutations(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
): Promise<readonly GoalRefutationView[]> {
  const result = await client.query<RefutationRow>(
    `select ${REFUTATION_COLUMNS} from goal_refutations
      where workspace_id = $1 and goal_run_id = $2
      order by given_at, id`,
    [workspaceId, goalRunId],
  );
  return result.rows.map(refutationView);
}
