import {
  DECISION_TRANSITIONS,
  type Role,
  type StepApprovalDecision,
  type StepRunEvent,
  transition,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { lockIssuingAuthority } from '../../governance/capability/index.js';
import { endActivity, startActivity } from '../../substrate/epistemic/index.js';
import { normalizeNote } from './acceptance.js';
import { markGoalRunDue } from './advancer.js';
import { type GoalMoveActor, moveGoalRun, moveStepRun } from './moves.js';
import { lockStepRun } from './reads.js';
import {
  GoalRunForbiddenError,
  GoalRunInputError,
  GoalRunStateError,
  lockGoalRun,
} from './service.js';
import {
  StepApprovalNotFoundError,
  type StepApprovalPerson,
  type StepApprovalReadView,
  mayAnswerStepApproval,
  readStepApprovalCard,
  readStepApprovalVisibleTo,
  viewStepApproval,
} from './step-approval-views.js';
import { type StepApprovalRow, recordStepApprovalAnswer } from './step-approvals.js';

/**
 * application/goal/step-approval-decisions (GO19a-1, docs/procedure-steps-in-goals-design-2026-12-22.md
 * §7.4, §8.3, §9.4): a person answers a checkpoint of a goal.
 *
 * One transaction: the Decision, the StepApproval, and the step it holds — `waiting → succeeded` or
 * `failed(not_approved)`. A rejection pauses a running goal for its requester there and then, as the
 * request running out of time does (`advance.ts`). A paused goal takes the answer too, and starts
 * nothing until it is resumed: an answer is not a resume.
 *
 * Who may is asked again once the locks are held: the person's own authority lock first (the
 * repository's order: authorities, then rows), so that a disable or a role change either waits for
 * this or is seen by it; then the GoalRun, then the StepRun. Every other writer of a StepApproval
 * holds the last two, so of two answers one wins and the other finds it settled. While one is
 * `pending` its step waits on it: whatever ends the step withdraws it (goal/0028).
 *
 * What was read is what is decided: the card is read again under the locks, and one that reads
 * otherwise by now ({@link StepApprovalChangedError}) decides nothing. Whether there is still time is
 * the last thing asked, as the answer is written ({@link recordStepApprovalAnswer}).
 */

/** 409 `card_changed`: the card reads otherwise than the one the caller decided by. */
export class StepApprovalChangedError extends Error {
  readonly code = 'card_changed' as const;
  constructor(stepApprovalId: string) {
    super(
      `step approval ${stepApprovalId} reads otherwise than the card that was decided by. Nothing was decided; read it again`,
    );
    this.name = 'StepApprovalChangedError';
  }
}

export interface DecideStepApprovalInput {
  readonly stepApprovalId: string;
  /** The authenticated person; their role is read again under their authority lock. */
  readonly actorPrincipalId: string;
  readonly decision: StepApprovalDecision;
  readonly cardDigest: string;
  /** Required to reject. */
  readonly reason?: string;
}

export interface DecideStepApprovalResult {
  readonly stepApproval: StepApprovalReadView;
  /** `false`: the same person had already given the same answer. */
  readonly changed: boolean;
}

const SETTLED_AS = { approve: 'approved', reject: 'rejected' } as const;
const STEP_MOVE = { approve: 'succeed', reject: 'fail' } as const satisfies Record<
  StepApprovalDecision,
  StepRunEvent
>;

/** `decide_step_approval` — see the module comment. */
export async function decideStepApproval(
  client: PoolClient,
  workspaceId: string,
  input: DecideStepApprovalInput,
): Promise<DecideStepApprovalResult> {
  await lockIssuingAuthority(client, workspaceId, input.actorPrincipalId);
  const person = await readPerson(client, workspaceId, input.actorPrincipalId);
  if (!person) throw new StepApprovalNotFoundError(input.stepApprovalId);
  const seen = await readStepApprovalVisibleTo(client, workspaceId, person, input.stepApprovalId);

  const goal = await lockGoalRun(client, workspaceId, seen.goalRunId);
  const step = await lockStepRun(client, workspaceId, seen.stepRunId);
  if (!goal || !step) throw new Error(`step approval ${seen.id}: its goal's step did not read`);
  // Again: whoever held the locks may have settled it, or taken the gate's grant away.
  const approval = await readStepApprovalVisibleTo(client, workspaceId, person, seen.id);

  const reason = normalizeNote(input.reason, 'reason');
  if (await alreadyAnswered(client, approval, input.decision, person, reason)) {
    return {
      stepApproval: await viewStepApproval(client, workspaceId, person, approval),
      changed: false,
    };
  }
  if (!(await mayAnswerStepApproval(client, workspaceId, person, approval))) {
    throw new GoalRunForbiddenError(
      approval.approver.kind === 'requester'
        ? 'this checkpoint is for the requester of its goal to decide'
        : person.principalId === approval.requesterId
          ? 'this checkpoint is for someone other than the requester of its goal to decide'
          : 'this checkpoint is for whoever may approve actions on its gate to decide',
    );
  }
  if (approval.status !== 'pending') {
    throw new GoalRunStateError(`step approval ${approval.id} is already ${approval.status}`);
  }
  if (input.decision === 'reject' && reason === undefined) {
    throw new GoalRunInputError('a rejection says why: give a reason');
  }
  const card = await readStepApprovalCard(client, workspaceId, person, approval);
  if (card.cardDigest !== input.cardDigest) throw new StepApprovalChangedError(approval.id);

  const decisionId = await writeDecision(client, approval, person, {
    decision: input.decision,
    cardDigest: card.cardDigest,
    reason,
  });
  const settled = await recordStepApprovalAnswer(client, approval, {
    event: input.decision,
    decidedBy: person.principalId,
    decisionId,
    cardDigest: card.cardDigest,
    rejectReason: input.decision === 'reject' ? (reason ?? null) : null,
  });
  if (!settled) {
    throw new GoalRunStateError(
      `step approval ${approval.id} ran out of time at ${approval.expiresAt.toISOString()}`,
    );
  }

  const actor: GoalMoveActor = { principalId: person.principalId, by: 'person' };
  await moveStepRun(client, actor, step, STEP_MOVE[input.decision], {
    ...(input.decision === 'reject' ? { failureCategory: 'not_approved' as const } : {}),
    audit: {
      attempt: step.attemptCount,
      stepApprovalId: approval.id,
      stepApproval: settled.status,
      decisionId,
    },
  });
  if (input.decision === 'reject' && goal.status === 'running') {
    const pauseReason = 'needs_decision';
    await moveGoalRun(client, actor, goal, goal.status, 'pause', {
      pauseReason,
      audit: {
        reason: pauseReason,
        detail: `step ${step.stepKey}: it was not approved — resume retrying the step to ask again, revise the plan or cancel`,
      },
    });
  }
  await markGoalRunDue(client, workspaceId, goal.id);
  return {
    stepApproval: await viewStepApproval(client, workspaceId, person, settled),
    changed: true,
  };
}

/** The person as they are now, or `null`: not a person of the workspace, or disabled. */
async function readPerson(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<StepApprovalPerson | null> {
  const result = await client.query<{ role: Role }>(
    `select role from principals
      where workspace_id = $1 and id = $2 and kind = 'human' and disabled_at is null`,
    [workspaceId, principalId],
  );
  const row = result.rows[0];
  return row ? { principalId, role: row.role } : null;
}

/** Whether `person` had given this very answer, for this very reason: words written later are not
 *  silently dropped. */
async function alreadyAnswered(
  client: PoolClient,
  approval: StepApprovalRow,
  decision: StepApprovalDecision,
  person: StepApprovalPerson,
  reason: string | undefined,
): Promise<boolean> {
  if (approval.status !== SETTLED_AS[decision] || approval.decidedBy !== person.principalId) {
    return false;
  }
  const result = await client.query<{ reason: string | null }>(
    `select rationale ->> 'reason' as reason from decisions where workspace_id = $1 and id = $2`,
    [approval.workspaceId, approval.decisionId],
  );
  return (result.rows[0]?.reason ?? undefined) === reason;
}

/** The person's Decision, about the goal (governance/0051): `step_approvals_guard` lets an answer
 *  rest on nothing else. The reason is kept as written, as every Decision keeps it. */
async function writeDecision(
  client: PoolClient,
  approval: StepApprovalRow,
  person: StepApprovalPerson,
  answer: {
    readonly decision: StepApprovalDecision;
    readonly cardDigest: string;
    readonly reason: string | undefined;
  },
): Promise<string> {
  const { workspaceId } = approval;
  const subject = {
    goalRunId: approval.goalRunId,
    stepRunId: approval.stepRunId,
    stepApprovalId: approval.id,
  };
  // An Activity reads across the workspace, unlike its Decision: it names the goal and no more.
  const activity = await startActivity(client, workspaceId, {
    kind: 'goal.step_approval_decision',
    principalId: person.principalId,
    metadata: { goalRunId: approval.goalRunId },
  });
  await endActivity(client, workspaceId, activity.id, 'completed');
  const result = await client.query<{ id: string }>(
    `insert into decisions (workspace_id, status, activity_id, summary, rationale, decided_by,
       decided_at)
     values ($1, $2, $3, $4, $5::jsonb, $6, now())
     returning id`,
    [
      workspaceId,
      transition(DECISION_TRANSITIONS, 'proposed', answer.decision),
      activity.id,
      `${answer.decision} step approval ${approval.id}`,
      JSON.stringify({
        decision: 'goal_step_approval',
        ...subject,
        answer: answer.decision,
        cardDigest: answer.cardDigest,
        ...(answer.reason !== undefined ? { reason: answer.reason } : {}),
      }),
      person.principalId,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('decideStepApproval: INSERT ... RETURNING produced no row');
  return row.id;
}
