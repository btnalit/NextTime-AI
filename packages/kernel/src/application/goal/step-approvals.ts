import {
  type ApprovalPlanStep,
  DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS,
  STEP_APPROVAL_TRANSITIONS,
  type StepApprovalEvent,
  type StepApprovalStatus,
  type StepApprover,
  transition,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { computeActionRequestHolders } from '../../governance/approval/index.js';
import { GATEKEEPER_GRANT_CAPABILITY } from '../../governance/capability/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { enqueue } from '../../substrate/outbox/index.js';
import type { GoalRunRow, StepRunRow } from './types.js';

/**
 * application/goal/step-approvals (GO19a-1, docs/procedure-steps-in-goals-design-2026-12-22.md §7.3,
 * §7.4, §8.3): the StepApproval an approval step — a checkpoint — waits on. One per attempt of the
 * step: what is asked, whom, until when. The advancer makes it as the step starts
 * ({@link openStepApproval}) and expires it ({@link expireStepApproval}); a person decides it
 * ({@link recordStepApprovalAnswer}, `step-approval-decisions.ts`); a step that a revision or a cancel
 * ends first withdraws it ({@link withdrawStepApproval}, `moves.ts`). The step moves with it in the
 * same transaction, and the database holds the two together (goal/0028).
 *
 * It is a checkpoint of the plan, not a control: it approves no action (I-G14) — nothing here reads
 * or writes an ActionRequest — and is no evidence of the goal's outcome (I-G16).
 *
 * Every write is the caller's under the GoalRun's and the StepRun's locks, and leaves an audit
 * record `step_approval.<what>` and a `StepApprovalUpdated` event. The prompt and the reason stay out
 * of both: the row has them.
 */

export interface StepApprovalRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly goalRunId: string;
  readonly stepRunId: string;
  readonly stepAttempt: number;
  readonly status: StepApprovalStatus;
  /** As the plan says it: masked where a person reads it. */
  readonly prompt: string;
  readonly approver: StepApprover;
  readonly requesterId: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly decidedBy: string | null;
  readonly decisionId: string | null;
  /** The decider's words, as written: masked where a person reads them. */
  readonly rejectReason: string | null;
  readonly settledAt: Date | null;
}

export const STEP_APPROVAL_ROW_COLUMNS =
  'workspace_id, id, goal_run_id, step_run_id, step_attempt, status, prompt, approver_kind, ' +
  'gatekeeper_id, requester_may_decide, requester_id, created_at, expires_at, decided_by, ' +
  'decision_id, reject_reason, settled_at';

export interface StepApprovalDbRow {
  workspace_id: string;
  id: string;
  goal_run_id: string;
  step_run_id: string;
  step_attempt: number;
  status: StepApprovalStatus;
  prompt: string;
  approver_kind: StepApprover['kind'];
  gatekeeper_id: string | null;
  requester_may_decide: boolean;
  requester_id: string;
  created_at: Date;
  expires_at: Date;
  decided_by: string | null;
  decision_id: string | null;
  reject_reason: string | null;
  settled_at: Date | null;
}

export function mapStepApprovalRow(row: StepApprovalDbRow): StepApprovalRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    goalRunId: row.goal_run_id,
    stepRunId: row.step_run_id,
    stepAttempt: row.step_attempt,
    status: row.status,
    prompt: row.prompt,
    // `gatekeeper_id` is there exactly for `gate` (goal/0028 `step_approvals_approver`).
    approver:
      row.approver_kind === 'gate' && row.gatekeeper_id !== null
        ? {
            kind: 'gate',
            gatekeeperId: row.gatekeeper_id,
            requesterMayDecide: row.requester_may_decide,
          }
        : { kind: 'requester' },
    requesterId: row.requester_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedBy: row.decided_by,
    decisionId: row.decision_id,
    rejectReason: row.reject_reason,
    settledAt: row.settled_at,
  };
}

/**
 * Everyone who may decide what `approver` asks for a goal of `requesterId`, now (design §8.3): the
 * requester themselves, or — a gate's — whoever may approve actions on that whole gate, by the one
 * predicate the approval of an action goes by (I14: an owner, or a grant on the gate and a role
 * `approve` takes), the requester only when the plan says so. Active people only. Empty: nobody can,
 * so asking would only wait for the time to run out.
 */
export async function listStepApprovalDeciders(
  client: PoolClient,
  workspaceId: string,
  approver: StepApprover,
  requesterId: string,
): Promise<readonly string[]> {
  const candidates =
    approver.kind === 'requester'
      ? [requesterId]
      : (
          await computeActionRequestHolders(client, workspaceId, {
            actionKind: GATEKEEPER_GRANT_CAPABILITY,
            resourceScope: approver.gatekeeperId,
          })
        ).filter((id) => id !== requesterId || approver.requesterMayDecide === true);
  if (candidates.length === 0) return [];
  const active = await client.query<{ id: string }>(
    `select id from principals
      where workspace_id = $1 and id = any($2::uuid[]) and kind = 'human' and disabled_at is null
      order by id`,
    [workspaceId, candidates],
  );
  return active.rows.map((row) => row.id);
}

/** The request of attempt `attempt` of step `stepRunId`, or `null`. */
export async function readStepApproval(
  client: PoolClient,
  workspaceId: string,
  stepRunId: string,
  attempt: number,
): Promise<StepApprovalRow | null> {
  const result = await client.query<StepApprovalDbRow>(
    `select ${STEP_APPROVAL_ROW_COLUMNS} from step_approvals
      where workspace_id = $1 and step_run_id = $2 and step_attempt = $3`,
    [workspaceId, stepRunId, attempt],
  );
  const row = result.rows[0];
  return row ? mapStepApprovalRow(row) : null;
}

/** The request `id`, as the caller's row-level security lets them read it (goal/0028), or `null`. */
export async function getStepApproval(
  client: PoolClient,
  workspaceId: string,
  id: string,
): Promise<StepApprovalRow | null> {
  const result = await client.query<StepApprovalDbRow>(
    `select ${STEP_APPROVAL_ROW_COLUMNS} from step_approvals where workspace_id = $1 and id = $2`,
    [workspaceId, id],
  );
  const row = result.rows[0];
  return row ? mapStepApprovalRow(row) : null;
}

/** Asks what the plan entry `entry` of `step` asks, for the attempt `step` has just started. Its
 *  time runs from now, on the database's clock, in whole milliseconds — what a tick can fall due on. */
export async function openStepApproval(
  client: PoolClient,
  goal: GoalRunRow,
  step: StepRunRow,
  entry: ApprovalPlanStep,
): Promise<StepApprovalRow> {
  const { approver } = entry;
  const result = await client.query<StepApprovalDbRow>(
    `insert into step_approvals (
       workspace_id, goal_run_id, step_run_id, step_attempt, prompt, approver_kind, gatekeeper_id,
       requester_may_decide, requester_id, created_at, expires_at)
     select $1, $2, $3, $4, $5, $6, $7, $8, $9, clock.at, clock.at + make_interval(secs => $10)
       from (select date_trunc('milliseconds', clock_timestamp()) as at) clock
     returning ${STEP_APPROVAL_ROW_COLUMNS}`,
    [
      goal.workspaceId,
      goal.id,
      step.id,
      step.attemptCount,
      entry.prompt,
      approver.kind,
      approver.kind === 'gate' ? approver.gatekeeperId : null,
      approver.kind === 'requester' || approver.requesterMayDecide === true,
      goal.onBehalfOf,
      entry.timeoutSeconds ?? DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('openStepApproval: INSERT ... RETURNING produced no row');
  const approval = mapStepApprovalRow(row);
  await recordStepApproval(client, approval, 'create', goal.onBehalfOf, {
    by: 'advancer',
    stepKey: step.stepKey,
    approver,
    expiresAt: approval.expiresAt.toISOString(),
  });
  return approval;
}

/** The time of `approval` ran out: nobody answered. The step fails with it (the caller's move). */
export async function expireStepApproval(
  client: PoolClient,
  approval: StepApprovalRow,
  actorPrincipalId: string,
): Promise<void> {
  await settleUndecided(client, approval, 'expire', actorPrincipalId, { by: 'advancer' });
}

/** Withdraws what attempt `step.attemptCount` of an approval step still asks — before the move that
 *  ends the step without an answer. Returns the request's id, or `null` when nothing was pending. */
export async function withdrawStepApproval(
  client: PoolClient,
  step: StepRunRow,
  actor: { readonly principalId: string; readonly by: 'advancer' | 'person' },
  reason: 'step_cancelled' | 'step_superseded',
): Promise<string | null> {
  const approval = await readStepApproval(client, step.workspaceId, step.id, step.attemptCount);
  if (approval?.status !== 'pending') return null;
  await settleUndecided(client, approval, 'withdraw', actor.principalId, { by: actor.by, reason });
  return approval.id;
}

/** `step_approvals_guard` (goal/0028) reads the clock once more, just after the UPDATE's own
 *  condition has: a request whose time ran out between the two. The transaction is over with it, and
 *  the caller refuses the answer. */
const isPastItsTime = (err: unknown): boolean =>
  (err as { code?: unknown } | null)?.code === 'P0001' &&
  err instanceof Error &&
  err.message.startsWith('step_approvals: a request past its time is not decided');

/** `decidedBy` answers `approval` on the word of the Decision `decisionId`, having read the card
 *  `cardDigest` is of. The step moves with it (the caller's move). `null`: its time is up — by the
 *  database's clock, which is the one `step_approvals_guard` holds an answer to. */
export async function recordStepApprovalAnswer(
  client: PoolClient,
  approval: StepApprovalRow,
  answer: {
    readonly event: Extract<StepApprovalEvent, 'approve' | 'reject'>;
    readonly decidedBy: string;
    readonly decisionId: string;
    readonly cardDigest: string;
    /** Given exactly to reject. */
    readonly rejectReason: string | null;
  },
): Promise<StepApprovalRow | null> {
  const to = transition(STEP_APPROVAL_TRANSITIONS, approval.status, answer.event);
  const result = await client
    .query<StepApprovalDbRow>(
      `update step_approvals
        set status = $3, settled_at = clock_timestamp(), decided_by = $5, decision_id = $6,
            card_digest = $7, reject_reason = $8
      where workspace_id = $1 and id = $2 and status = $4 and expires_at > clock_timestamp()
      returning ${STEP_APPROVAL_ROW_COLUMNS}`,
      [
        approval.workspaceId,
        approval.id,
        to,
        approval.status,
        answer.decidedBy,
        answer.decisionId,
        answer.cardDigest,
        answer.rejectReason,
      ],
    )
    .catch((err: unknown) => {
      if (isPastItsTime(err)) return null;
      throw err;
    });
  const row = result?.rows[0];
  if (!row) return null;
  const settled = mapStepApprovalRow(row);
  await recordStepApproval(client, settled, answer.event, answer.decidedBy, {
    by: 'person',
    decisionId: answer.decisionId,
    cardDigest: answer.cardDigest,
  });
  return settled;
}

async function settleUndecided(
  client: PoolClient,
  approval: StepApprovalRow,
  event: Extract<StepApprovalEvent, 'expire' | 'withdraw'>,
  actorPrincipalId: string,
  audit: Record<string, unknown>,
): Promise<void> {
  const to = transition(STEP_APPROVAL_TRANSITIONS, approval.status, event);
  const result = await client.query(
    `update step_approvals set status = $3, settled_at = clock_timestamp()
      where workspace_id = $1 and id = $2 and status = $4`,
    [approval.workspaceId, approval.id, to, approval.status],
  );
  if ((result.rowCount ?? 0) === 0) {
    throw new Error(`step approval ${approval.id} is no longer ${approval.status}`);
  }
  await recordStepApproval(client, { ...approval, status: to }, event, actorPrincipalId, audit);
}

async function recordStepApproval(
  client: PoolClient,
  approval: StepApprovalRow,
  what: 'create' | StepApprovalEvent,
  actorPrincipalId: string,
  extra: Record<string, unknown>,
): Promise<void> {
  await writeAudit(client, {
    workspaceId: approval.workspaceId,
    actorPrincipalId,
    action: `step_approval.${what}`,
    resourceType: 'step_approval',
    resourceId: approval.id,
    payload: {
      resultingStatus: approval.status,
      goalRunId: approval.goalRunId,
      stepRunId: approval.stepRunId,
      attempt: approval.stepAttempt,
      ...extra,
    },
  });
  await enqueue(client, {
    type: 'StepApprovalUpdated',
    workspaceId: approval.workspaceId,
    goalRunId: approval.goalRunId,
    stepRunId: approval.stepRunId,
    stepApprovalId: approval.id,
    status: approval.status,
  });
}
