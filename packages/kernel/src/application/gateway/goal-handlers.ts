import {
  type ActionRequestReconciliation,
  type ApproveStepTrialResultWire,
  type CancelGoalResultWire,
  type ConfirmGoalAcceptanceResultWire,
  type ConfirmGoalResultWire,
  type DecidePlanRevisionResultWire,
  type DecideStepApprovalResultWire,
  type EndGoalResultWire,
  GOAL_LIST_DEFAULT_LIMIT,
  GOAL_LIST_MAX_LIMIT,
  GOAL_PRECEDENT_DEFAULT_LIMIT,
  type GoalAcceptanceCheckWire,
  type GoalAcceptanceRoundWire,
  type GoalAcceptanceWire,
  type GoalDetailWire,
  type GoalFromProcedure,
  type GoalOperationResultWire,
  type GoalPlan,
  type GoalPlannerMode,
  type GoalRefutationCause,
  type GoalRefutationResultWire,
  type GoalRefutationWire,
  type GoalReviewWire,
  type GoalRunStatus,
  type GoalRunWire,
  type ObjectiveOutcome,
  type OutputProblem,
  type PlanHint,
  type PlanRevisionDecision,
  type PlanRevisionSummaryWire,
  type PlanRevisionWire,
  type PlanningRoundWire,
  type ProposeGoalResultWire,
  type ReconcileGoalActionResultWire,
  type ResumeGoalResultWire,
  type ReviseGoalResultWire,
  type StepApprovalDecision,
  type StepApprovalDetailWire,
  type StepApprovalView,
  type StepApprovalWire,
  type StepRemoval,
  type StepRunWire,
  type StepTrialApprovalWire,
  type StepTrialDraft,
  type UnresolvedGoalActionWire,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { currentPrincipalId } from '../../application/chat/index.js';
import {
  type GoalAcceptanceCheckView,
  type GoalAcceptanceRoundView,
  type GoalAcceptanceView,
  type GoalControlActor,
  type GoalRefutationResult,
  type GoalRefutationView,
  type GoalReviewView,
  type GoalRunBudget,
  type GoalRunDetail,
  type GoalRunStepView,
  type GoalRunSummary,
  type GoalViewer,
  type PlanRevisionRead,
  type PlanRevisionView,
  type PlanSourceView,
  type PlanningRoundRow,
  type StepApprovalPerson,
  type StepApprovalReadView,
  type StepTrialApprovalView,
  type UnresolvedGoalAction,
  approveStepTrial,
  cancelGoalRun,
  confirmGoalAcceptance,
  confirmGoalRun,
  createGoalRun,
  decidePlanRevision,
  decideStepApproval,
  endGoalRun,
  findGoalPrecedents,
  getGoalRun,
  getGoalRunVisibleTo,
  getStepApprovalCard,
  goalOutcome,
  listGoalRunUnresolvedActionsVisibleTo,
  listGoalRunsVisibleTo,
  listStepApprovals,
  maxProposedGoalsPerRequester,
  pauseGoalRun,
  readGoalRunDetail,
  readPlanRevisionVisibleTo,
  reconcileGoalAction,
  refuteGoalRun,
  rejectGoalRun,
  releaseGoalRunHold,
  resumeGoalRun,
  reviseGoalRun,
  withdrawGoalRefutation,
} from '../../application/goal/index.js';
import { reportedAsRead } from '../../application/task/index.js';
import { shownFreeText, shownFreeTextIn } from '../../governance/redaction/index.js';
import { hashStableParams, scopeExplicitIdempotencyKey } from './action-executor.js';
import { callingTurnId } from './calling-turn.js';
import type { CapabilityHandler, CapabilityHandlerContext } from './capability-handler.js';
import { servesPerson } from './credential-presence.js';
import { readModelCatalogIds } from './models-catalog-handler.js';

/**
 * application/gateway/goal-handlers (S11 GO5a): the `goal` reads — `get_goal`, `list_goals`,
 * `get_goal_revision`, `list_goal_unresolved_actions` — and their projections onto
 * `@nexttime/shared`'s `wire/goal.ts`. Who may read a run is `application/goal`'s
 * (`views.ts`'s `goalVisibleTo`: the owner and the requester); on the handle channel the viewer is
 * the Handle's `obo`, who sees their own runs only, an owner too (`views.ts`).
 *
 * S11 GO5b: a person's operations on a run — human channel only. Each takes the actor from the
 * authenticated caller, role included (legacy 389: the database's guards do not know the role),
 * first refuses a run the actor cannot read as not found — the 404 `get_goal` gives, so a refusal
 * never tells someone a run exists — and then calls `application/goal`, which decides who may
 * (403), what the run's state allows (409) and what it does, in the dispatch transaction.
 *
 * S11 GO5c: `propose_goal` — the entry agent's way to start a goal (handle channel, the entry
 * ceiling), or a person's own. The requester is the caller: the human channel's Principal, or the
 * Handle's `obo`; nothing runs until they confirm it (`confirm_goal`, human channel). Its stored
 * idempotency key (goal/0008) is the one `request_action` and `invoke_worker` use: an explicit
 * `idempotencyKey` scoped to (requester, sid) by `scopeExplicitIdempotencyKey`, else
 * `auto:<sid|requester>:<hash of statement, plan and budget>`, which dedupes only while that run is
 * still proposed. A proposal made on a Handle during a running Turn records it as the run's
 * origin (`originated_in_turn_id`), as `invoke_worker` records the Turn that generated a Task.
 *
 * S11 GO8b: `approve_step_trial` — a person's approval of one trial of a step's draft Skills
 * (`application/goal/trial-approvals.ts`); a person only, never a service Principal (the registry's
 * `actsForPerson`, this handler, and goal/0013's guard each refuse one).
 *
 * RS3: `refute_goal` and `withdraw_goal_refutation` — the requester's word on a goal that ended
 * achieved, and taking it back (`application/goal/refutations.ts`); a person only, likewise
 * (goal/0027's guard).
 *
 * GO19a: `list_step_approvals`, `get_step_approval` and `decide_step_approval` — the checkpoints of
 * goals (`application/goal/step-approval-views.ts`, `step-approval-decisions.ts`); a person only,
 * likewise (goal/0028's guard). Whoever may decide one need not be able to read its goal, so none of
 * them asks `actorOnVisibleRun`: who may read a checkpoint is that module's.
 */

/** The caller as a goal viewer: the human channel's resolved Principal — every run when it is the
 *  owner — or, on the handle channel, where `principalId` is the Handle's `obo`, that principal
 *  for their own runs only. */
export async function goalViewer(
  client: PoolClient,
  ctx: CapabilityHandlerContext | undefined,
): Promise<GoalViewer> {
  if (ctx?.principal) {
    return { principalId: ctx.principal.id, seesEveryRun: ctx.principal.role === 'owner' };
  }
  return {
    principalId: ctx?.principalId || (await currentPrincipalId(client)),
    seesEveryRun: false,
  };
}

/** S11 GO5b: the caller of a person's operation — the human channel's authenticated Principal.
 *  Every one is `channel: 'human'`, so dispatch has resolved it; a missing one is a wiring bug. */
function goalActor(
  capability: string,
  ctx: CapabilityHandlerContext | undefined,
): GoalControlActor {
  if (!ctx?.principal) {
    throw new Error(
      `${capability}: no resolved human principal in context (this capability is channel:"human"-only)`,
    );
  }
  return { principalId: ctx.principal.id, role: ctx.principal.role };
}

/** The actor of an operation on `goalRunId` — the run not found unless they can read it. */
async function actorOnVisibleRun(
  client: PoolClient,
  workspaceId: string,
  capability: string,
  ctx: CapabilityHandlerContext | undefined,
  goalRunId: string,
): Promise<GoalControlActor> {
  const actor = goalActor(capability, ctx);
  await getGoalRunVisibleTo(
    client,
    workspaceId,
    { principalId: actor.principalId, seesEveryRun: actor.role === 'owner' },
    goalRunId,
  );
  return actor;
}

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

function toWireGoalRun(summary: GoalRunSummary): GoalRunWire {
  const { goal } = summary;
  return {
    id: goal.id,
    status: goal.status,
    pauseReason: goal.pauseReason,
    pausedBy: goal.pausedBy,
    pausedByAuthority: goal.pausedByAuthority,
    cleanupPending: goal.cleanupPending,
    // C-006 TR3b: a completed run nobody judged reads `reported`.
    outcome: goalOutcome(goal),
    outcomeBasis: goal.outcomeBasis,
    outcomeDecisionId: goal.outcomeDecisionId,
    onBehalfOf: goal.onBehalfOf,
    turnId: goal.originatedInTurnId,
    // Legacy 420: free text kept as written, shown as `shownFreeText` shows it. `propose_goal`
    // refuses a suspected credential in it at write (GO5c); this masks any run written before.
    statement: shownFreeText(goal.statement),
    currentRevision: goal.currentRevision,
    budget: { ...goal.budget },
    usage: { ...summary.usage },
    stepCounts: { ...summary.stepCounts },
    createdAt: goal.createdAt.toISOString(),
    updatedAt: goal.updatedAt.toISOString(),
    confirmedAt: iso(goal.confirmedAt),
    endedAt: iso(goal.endedAt),
    // C-006 TR3: present only on a run a scheduled task started.
    ...(summary.fromTrigger ? { fromTrigger: { ...summary.fromTrigger } } : {}),
    readOnly: goal.readOnly,
    // Legacy 1065: the run waits for its requester's word alone.
    awaitingConfirmation: summary.awaitingConfirmation,
    // RS3: `outcome` above stays as recorded; what the requester said of it since stands here.
    refutation: summary.refutation ? toWireRefutation(summary.refutation) : null,
  };
}

/** Its free text comes masked from `application/goal/refutations.ts`. */
function toWireRefutation(view: GoalRefutationView): GoalRefutationWire {
  return {
    id: view.id,
    cause: view.cause,
    reason: view.reason,
    givenBy: view.givenBy,
    givenAt: view.givenAt.toISOString(),
    withdrawnBy: view.withdrawnBy,
    withdrawnAt: iso(view.withdrawnAt),
    withdrawalNote: view.withdrawalNote,
  };
}

/** `source`: the Procedure `row`'s plan was made from (S11 GO5d-2), as the reader got it. */
function toWirePlanRevisionSummary(
  row: PlanRevisionRead,
  source: PlanSourceView | null,
): PlanRevisionSummaryWire {
  return {
    id: row.id,
    goalRunId: row.goalRunId,
    revision: row.revision,
    status: row.status,
    basedOnRevision: row.basedOnRevision,
    proposedBy: row.proposedBy,
    proposer: row.proposer,
    acceptedBy: row.acceptedBy,
    // Legacy 420: as `statement` above (`revise_goal` refuses a credential in it since GO5b).
    reason: shownFreeText(row.reason),
    decidedBy: row.decidedBy,
    decidedAt: iso(row.decidedAt),
    createdAt: row.createdAt.toISOString(),
    removals: Object.fromEntries(
      Object.entries(row.removals).map(([key, removal]) => [
        key,
        {
          mode: removal.mode,
          ...(removal.release !== undefined ? { release: [...removal.release] } : {}),
        },
      ]),
    ),
    // Legacy 420: a Procedure's name is free text, read as every read shows it.
    fromProcedure:
      row.sourceProcedure !== null && source !== null
        ? {
            procedureId: source.procedureId,
            version: source.version,
            name: shownFreeText(source.name),
            parameters: source.parameters,
            confirmCheck: source.confirmCheck
              ? {
                  key: source.confirmCheck.key,
                  procedureSteps: [...source.confirmCheck.procedureSteps],
                }
              : null,
          }
        : null,
    // S11 GO17b: each cited goal's statement read as `statement` above.
    citedPrecedents: row.citedPrecedents.map((precedent) => ({
      goalRunId: precedent.goalRunId,
      statement: precedent.statement,
      outcome: precedent.outcome,
      outcomeBasis: precedent.outcomeBasis,
      polarity: precedent.polarity,
      refutedAt: iso(precedent.refutedAt),
    })),
  };
}

function toWirePlanRevision(view: PlanRevisionView): PlanRevisionWire {
  return {
    ...toWirePlanRevisionSummary(view.revision, view.source),
    // Legacy 420: the plan as every read shows it (`application/goal`'s `planAsRead`) — the plan
    // that runs is the stored one; `revise_goal` takes a value left as this read shows it as
    // unchanged (S11 GO5c, `reviewRevisedPlan`).
    plan: view.plan,
    hints: view.hints.map(toWirePlanHint),
    checkedStepKeys: [...view.checkedStepKeys],
  };
}

/** A plan hint on the wire — S11 GO5c's carry the step and the gates they are about; S11 GO8a's
 *  the Skills or the model its WorkerSpec names (UX on #853: dropped here, the console showed none). */
export function toWirePlanHint(hint: PlanHint): PlanHint {
  return {
    code: hint.code,
    message: hint.message,
    ...(hint.stepKey !== undefined ? { stepKey: hint.stepKey } : {}),
    ...(hint.planActs !== undefined ? { planActs: hint.planActs } : {}),
    ...(hint.checkKeys !== undefined ? { checkKeys: [...hint.checkKeys] } : {}),
    ...(hint.gatekeeperIds !== undefined ? { gatekeeperIds: [...hint.gatekeeperIds] } : {}),
    ...(hint.capabilityNames !== undefined ? { capabilityNames: [...hint.capabilityNames] } : {}),
    ...(hint.skillRefs !== undefined ? { skillRefs: [...hint.skillRefs] } : {}),
    ...(hint.model !== undefined ? { model: hint.model } : {}),
    // S11 GO13: where a step's input does not match its Worker's input contract — places only.
    ...(hint.inputProblems !== undefined
      ? { inputProblems: hint.inputProblems.map((problem) => ({ ...problem })) }
      : {}),
    ...(hint.inputProblemCount !== undefined ? { inputProblemCount: hint.inputProblemCount } : {}),
    // GO19a: how long a plan's checkpoints may wait in all.
    ...(hint.waitSeconds !== undefined ? { waitSeconds: hint.waitSeconds } : {}),
    // GO19b: the action an operation step would ask for, and who could approve it — a count.
    ...(hint.operationName !== undefined ? { operationName: hint.operationName } : {}),
    ...(hint.deciders !== undefined ? { deciders: { ...hint.deciders } } : {}),
    ...(hint.approvalKeys !== undefined ? { approvalKeys: [...hint.approvalKeys] } : {}),
    ...(hint.sourceKeys !== undefined ? { sourceKeys: [...hint.sourceKeys] } : {}),
    ...(hint.movableKeys !== undefined ? { movableKeys: [...hint.movableKeys] } : {}),
    ...(hint.unreadSourceKeys !== undefined
      ? { unreadSourceKeys: [...hint.unreadSourceKeys] }
      : {}),
    ...(hint.unheldKeys !== undefined ? { unheldKeys: [...hint.unheldKeys] } : {}),
    // Legacy 1216: which of a step's bindings have no value, and why — never the value.
    ...(hint.unavailableBindings !== undefined
      ? { unavailableBindings: hint.unavailableBindings.map((binding) => ({ ...binding })) }
      : {}),
    // S11 GO8b: what one trial of the step mounts — what `approve_step_trial` approves.
    ...(hint.trial !== undefined
      ? {
          trial: {
            specDigest: hint.trial.specDigest,
            drafts: hint.trial.drafts.map((draft) => ({
              skillId: draft.skillId,
              version: draft.version,
              name: shownFreeText(draft.name),
              draftDigest: draft.draftDigest,
              proposedBy: draft.proposedBy,
            })),
          },
        }
      : {}),
  };
}

function toWireStepRun(view: GoalRunStepView): StepRunWire {
  const { step } = view;
  return {
    id: step.id,
    stepKey: step.stepKey,
    kind: view.kind,
    introducedInRevision: step.introducedInRevision,
    supersededInRevision: step.supersededInRevision,
    status: step.status,
    waitingReason: step.waitingReason,
    failureCategory: step.failureCategory,
    attemptCount: step.attemptCount,
    createdAt: step.createdAt.toISOString(),
    updatedAt: step.updatedAt.toISOString(),
    endedAt: iso(step.endedAt),
    attempts: view.attempts.map((attempt) => ({
      attempt: attempt.attempt,
      taskId: attempt.taskId,
      status: attempt.status,
      createdAt: attempt.createdAt.toISOString(),
      failureReason: attempt.failureReason,
      rework: attempt.rework,
      // S11 GO5d-1: an output's keys are the Worker's text, read as the Task's result is (legacy
      // 420) — the places only, never the refused output itself (`get_task` shows it).
      outputProblems: attempt.rejectedOutput
        ? (shownFreeTextIn(attempt.rejectedOutput.problems) as OutputProblem[])
        : null,
      outputProblemCount: attempt.rejectedOutput?.problemCount ?? 0,
    })),
    actions: view.actions.map((action) => ({
      actionRequestId: action.id,
      status: action.status,
      failureKind: action.failureKind,
      failureCode: action.failureCode,
      reconciliation: action.reconciliation,
    })),
    output: stepOutput(view),
    ...(view.approval ? { approval: toWireStepApproval(view.approval) } : {}),
  };
}

/** GO19a: its free text comes masked from `application/goal/step-approval-views.ts`. */
function toWireStepApproval(view: StepApprovalReadView): StepApprovalWire {
  return {
    id: view.id,
    status: view.status,
    goalRunId: view.goalRunId,
    statement: view.statement,
    statementTruncated: view.statementTruncated,
    stepKey: view.stepKey,
    attempt: view.attempt,
    prompt: view.prompt,
    promptAuthor: view.promptAuthor,
    requester: view.requester,
    approver: view.approver,
    mayDecide: view.mayDecide,
    createdAt: view.createdAt.toISOString(),
    expiresAt: view.expiresAt.toISOString(),
    settledAt: iso(view.settledAt),
    decidedBy: view.decidedBy,
    decisionId: view.decisionId,
    rejectReason: view.rejectReason,
  };
}

/** S11 GO5d-1: the output the step's current attempt reported with its accepted result, read as
 *  the Task's result is (legacy 192) — what the steps bound to it read once it has succeeded. */
function stepOutput(view: GoalRunStepView): Record<string, unknown> | null {
  const current = view.attempts.find((attempt) => attempt.attempt === view.step.attemptCount);
  return current?.output ? (reportedAsRead(current.output) as Record<string, unknown>) : null;
}

function toWireAcceptanceCheck(check: GoalAcceptanceCheckView): GoalAcceptanceCheckWire {
  return {
    checkKey: check.checkKey,
    kind: check.kind,
    status: check.status,
    // Legacy 420: as the plan they come from reads (`toWirePlanRevision`); the implicit
    // requester confirmation's prompt is the goal statement.
    check: shownFreeTextIn(check.check) as typeof check.check,
    fact: shownFreeTextIn(check.fact) as typeof check.fact,
    prompt: shownFreeText(check.prompt),
    review: toWireReview(check.review),
    attempts: check.attempts,
    lastError: check.lastError,
    observationId: check.observationId,
    factId: check.factId,
    decisionId: check.decisionId,
    nextAttemptAt: iso(check.nextAttemptAt),
    settledAt: iso(check.settledAt),
    overridden: check.overridden,
  };
}

/** S11 GO18: a review check — the criteria a person wrote and the reasons and comment the reviewer
 *  wrote read like the plan's free text (legacy 420); the derivation's numbers as recorded. */
function toWireReview(review: GoalReviewView | null): GoalReviewWire | null {
  if (!review) return null;
  const { declaration, assessment } = review;
  return {
    subjects: [...declaration.subjects],
    criteria: declaration.criteria.map((criterion) => ({
      ...criterion,
      description: shownFreeText(criterion.description),
    })),
    passAt: declaration.passAt,
    model: declaration.model ?? null,
    taskId: review.taskId,
    assessment: assessment
      ? {
          reviewTaskId: assessment.reviewTaskId,
          reviewerModel: assessment.reviewerModel,
          executorModels: assessment.executorModels.map((executor) => ({ ...executor })),
          sameModel: assessment.sameModel,
          lines: assessment.derivation.lines.map((line) => ({
            ...line,
            reason: shownFreeText(line.reason),
          })),
          comment: shownFreeText(assessment.comment),
          points: assessment.derivation.points,
          maxPoints: assessment.derivation.maxPoints,
          passAt: assessment.derivation.passAt,
          unassessed: [...assessment.derivation.unassessed],
          verdict: assessment.derivation.verdict,
          createdAt: assessment.createdAt.toISOString(),
        }
      : null,
  };
}

function toWireAcceptanceRound(round: GoalAcceptanceRoundView): GoalAcceptanceRoundWire {
  return {
    round: round.round,
    planRevision: round.planRevision,
    openedAt: round.openedAt.toISOString(),
    checks: round.checks.map(toWireAcceptanceCheck),
  };
}

function toWireAcceptance(view: GoalAcceptanceView): GoalAcceptanceWire {
  return {
    rounds: view.rounds.map(toWireAcceptanceRound),
    steps: view.steps.map((step) => ({
      stepRunId: step.stepRunId,
      stepKey: step.stepKey,
      attempt: step.attempt,
      state: step.state,
      rounds: step.rounds.map((round) => ({
        ...toWireAcceptanceRound(round),
        stepAttempt: round.stepAttempt,
      })),
    })),
    absenceBaselines: view.absenceBaselines.map((baseline) => ({
      stepKey: baseline.stepKey,
      checkKey: baseline.checkKey,
      take: baseline.take,
      look: baseline.look,
      status: baseline.status,
      attempts: baseline.attempts,
      lastError: baseline.lastError,
      observationId: baseline.observationId,
      createdAt: baseline.createdAt.toISOString(),
      settledAt: iso(baseline.settledAt),
    })),
    baselinesRequired: view.baselinesRequired,
    checkBaselines: view.checkBaselines.map(
      ({ check, baseline, verdict, look, holdMayBeDeclared }) => ({
        checkKey: check.checkKey,
        kind: check.body.kind,
        intent: check.intent,
        take: baseline.take,
        look,
        status: baseline.status,
        verdict,
        afterStepsStarted: baseline.afterStepsStarted,
        attempts: baseline.attempts,
        lastError: baseline.lastError,
        observationId: baseline.observationId,
        factId: baseline.factId,
        factConfirmedAt: iso(baseline.factConfirmedAt),
        holdMayBeDeclared,
        createdAt: baseline.createdAt.toISOString(),
        settledAt: iso(baseline.settledAt),
      }),
    ),
    overriddenChecks: (view.outcome?.overriddenChecks ?? []).map((check) => ({
      checkKey: check.checkKey,
      kind: check.kind,
      round: check.round,
      status: check.status,
      observationId: check.observationId,
      factId: check.factId,
      lastError: check.lastError,
    })),
  };
}

function toWireGoalDetail(detail: GoalRunDetail): GoalDetailWire {
  return {
    ...toWireGoalRun(detail),
    planRevision: toWirePlanRevision(detail.planRevision),
    revisions: detail.revisions.map((row) =>
      toWirePlanRevisionSummary(row, row.sourceProcedure !== null ? detail.planSource : null),
    ),
    steps: detail.steps.map(toWireStepRun),
    acceptance: toWireAcceptance(detail.acceptance),
    leftovers: detail.leftovers
      ? {
          liveTaskIds: [...detail.leftovers.liveTaskIds],
          executingActions: detail.leftovers.executingActions.map((action) => ({
            actionRequestId: action.id,
            stepRunId: action.stepRunId,
            gatekeeperId: action.gatekeeperId,
            actionKindTag: action.actionKind,
          })),
        }
      : null,
    trialApprovals: detail.trialApprovals.map(toWireTrialApproval),
    planner: detail.planner,
    planningRounds: detail.planningRounds.map(toWirePlanningRound),
    requesterAgentsPaused: detail.requesterAgentsPaused,
    refutations: detail.refutations.map(toWireRefutation),
  };
}

/** S11 GO9a: a planning round on the wire. `detail` is what the planner or the platform wrote —
 *  free text, read as every read shows it (legacy 420). */
function toWirePlanningRound(round: PlanningRoundRow): PlanningRoundWire {
  return {
    id: round.id,
    status: round.status,
    kind: round.kind,
    basedOnRevision: round.basedOnRevision,
    point: round.point,
    stepRunId: round.stepRunId,
    stepKey: round.stepKey,
    stepAttempt: round.stepAttempt,
    failureCategory: round.failureCategory,
    acceptanceRound: round.acceptanceRound,
    taskId: round.task?.id ?? null,
    revision: round.revision,
    revisionClass: round.revisionClass,
    classReasons: round.classReasons.map((reason) => ({ ...reason })),
    outcomeReason: round.outcomeReason,
    detail: round.detail === null ? null : shownFreeText(round.detail),
    createdAt: round.createdAt.toISOString(),
    settledAt: iso(round.settledAt),
  };
}

function toWireTrialApproval(view: StepTrialApprovalView): StepTrialApprovalWire {
  return {
    id: view.id,
    stepKey: view.stepKey,
    stepRunId: view.stepRunId,
    planRevision: view.planRevision,
    specDigest: view.specDigest,
    // A draft's name is free text, read as every read shows it (legacy 420).
    drafts: view.drafts.map((draft) => ({
      skillId: draft.skillId,
      version: draft.version,
      name: shownFreeText(draft.name),
      draftDigest: draft.draftDigest,
      proposedBy: draft.proposedBy,
    })),
    approvedBy: view.approvedBy,
    approvedAt: view.approvedAt.toISOString(),
    state: view.state,
    lapsedBecause: view.lapsedBecause,
    usedByTaskId: view.usedByTaskId,
  };
}

function toWireUnresolvedAction(action: UnresolvedGoalAction): UnresolvedGoalActionWire {
  return {
    actionRequestId: action.actionRequestId,
    stepRunId: action.stepRunId,
    stepKey: action.stepKey,
    gatekeeperId: action.gatekeeperId,
    actionKindTag: action.actionKindTag,
    failedAt: iso(action.failedAt),
    needs: action.needs,
    platformCheck: action.platformCheck
      ? {
          status: action.platformCheck.status,
          attempts: action.platformCheck.attempts,
          lastError: action.platformCheck.lastError,
          observationId: action.platformCheck.observationId,
          nextAttemptAt: iso(action.platformCheck.nextAttemptAt),
        }
      : null,
  };
}

export const getGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { goalRunId } = params as { goalRunId: string };
  const viewer = await goalViewer(client, ctx);
  const detail = await readGoalRunDetail(client, workspaceId, viewer, goalRunId, {
    checkAccounts: servesPerson(ctx),
    modelCatalog: hintModelCatalog,
    ...(ctx?.principal?.kind === 'human'
      ? { person: { principalId: ctx.principal.id, role: ctx.principal.role } }
      : {}),
  });
  return { result: toWireGoalDetail(detail), resourceType: 'goal_run', resourceId: goalRunId };
};

export const listGoalsHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const filter = params as {
    status?: GoalRunStatus[];
    onBehalfOf?: string;
    limit?: number;
    cursor?: string;
  };
  const viewer = await goalViewer(client, ctx);
  const page = await listGoalRunsVisibleTo(client, workspaceId, viewer, filter, {
    defaultLimit: GOAL_LIST_DEFAULT_LIMIT,
    maxLimit: GOAL_LIST_MAX_LIMIT,
  });
  return {
    result: {
      items: page.items.map(toWireGoalRun),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(page.truncated !== undefined ? { truncated: page.truncated } : {}),
    },
  };
};

/** S11 GO17: the caller's own earlier goals of the same kind — on a Handle, its obo's; an owner's
 *  too, never anyone else's (`precedents.ts`: an agent never gets other people's plans). */
export const findGoalPrecedentsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { procedureId, workerDefinitionIds, limit } = params as {
    procedureId?: string;
    workerDefinitionIds?: string[];
    limit?: number;
  };
  const { principalId } = await goalViewer(client, ctx);
  const items = await findGoalPrecedents(
    client,
    workspaceId,
    principalId,
    {
      ...(procedureId !== undefined ? { procedureId } : {}),
      ...(workerDefinitionIds !== undefined ? { workerDefinitionIds } : {}),
    },
    limit ?? GOAL_PRECEDENT_DEFAULT_LIMIT,
  );
  return { result: { items } };
};

export const getGoalRevisionHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { goalRunId, revision } = params as { goalRunId: string; revision: number };
  const viewer = await goalViewer(client, ctx);
  const view = await readPlanRevisionVisibleTo(client, workspaceId, viewer, goalRunId, revision, {
    checkAccounts: servesPerson(ctx),
    modelCatalog: hintModelCatalog,
  });
  return { result: toWirePlanRevision(view), resourceType: 'goal_run', resourceId: goalRunId };
};

export const listGoalUnresolvedActionsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { goalRunId } = params as { goalRunId: string };
  const viewer = await goalViewer(client, ctx);
  const actions = await listGoalRunUnresolvedActionsVisibleTo(
    client,
    workspaceId,
    viewer,
    goalRunId,
  );
  return {
    result: { items: actions.map(toWireUnresolvedAction) },
    resourceType: 'goal_run',
    resourceId: goalRunId,
  };
};

// ---------------------------------------------------------------------------------------------
// S11 GO5b — a person's operations (see the module comment).
// ---------------------------------------------------------------------------------------------

const onRun = (goalRunId: string) => ({ resourceType: 'goal_run', resourceId: goalRunId });

/** `propose_goal`'s derived idempotency key (goal/0008): the same statement, plan and budget from
 *  the same session (`sid`, else the requester) collapse onto the run while it is still proposed.
 *  S11 GO5d-2: a plan made from a Procedure counts as its `fromProcedure` — the Procedure, version
 *  and parameters asked for (a written plan's key is as before). */
export function deriveDefaultProposeGoalIdempotencyKey(args: {
  readonly identity: string;
  readonly statement: string;
  readonly plan?: unknown;
  readonly fromProcedure?: GoalFromProcedure;
  readonly budget: GoalRunBudget;
}): string {
  const intentHash = hashStableParams({
    statement: args.statement,
    ...(args.fromProcedure !== undefined
      ? { fromProcedure: args.fromProcedure }
      : { plan: args.plan }),
    budget: args.budget,
  });
  return `auto:${args.identity}:${intentHash}`;
}

export const proposeGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const input = params as {
    statement: string;
    plan?: GoalPlan;
    fromProcedure?: GoalFromProcedure;
    budget: GoalRunBudget;
    idempotencyKey?: string;
    precedents?: readonly string[];
  };
  const requesterId =
    ctx?.principal?.id ?? (ctx?.principalId || (await currentPrincipalId(client)));
  const sid = ctx?.principal ? undefined : ctx?.claims?.sid;
  const idempotencyKey =
    input.idempotencyKey !== undefined
      ? scopeExplicitIdempotencyKey({ onBehalfOf: requesterId, sid, key: input.idempotencyKey })
      : deriveDefaultProposeGoalIdempotencyKey({
          identity: sid ?? requesterId,
          statement: input.statement,
          ...(input.fromProcedure !== undefined
            ? { fromProcedure: input.fromProcedure }
            : { plan: input.plan }),
          budget: input.budget,
        });
  // Legacy 443: only a call through the agent's own session comes from its Turn.
  const originatedInTurnId = await callingTurnId(client, workspaceId, requesterId, ctx);
  const proposed = await createGoalRun(client, workspaceId, {
    requesterId,
    proposedBy: requesterId,
    statement: input.statement,
    ...(input.fromProcedure !== undefined
      ? { fromProcedure: input.fromProcedure }
      : { plan: input.plan }),
    budget: input.budget,
    // S11 GO17b: recorded on revision 1, checked first; not part of the derived key above.
    ...(input.precedents !== undefined ? { precedents: input.precedents } : {}),
    idempotencyKey,
    maxProposed: maxProposedGoalsPerRequester(process.env.GOAL_MAX_PROPOSED_PER_REQUESTER),
    // Legacy 513: an agent proposing through its Handle never learns who connected which account.
    checkAccounts: servesPerson(ctx),
    modelCatalog,
    ...(originatedInTurnId !== undefined ? { originatedInTurnId } : {}),
  });
  const result: ProposeGoalResultWire = {
    goalRunId: proposed.goalRunId,
    status: proposed.status,
    changed: proposed.changed,
    planRevisionId: proposed.planRevisionId,
    hints: proposed.hints.map(toWirePlanHint),
  };
  return {
    result,
    ...onRun(proposed.goalRunId),
    ...withAccountHints(result, proposed.accountHints),
  };
};

/**
 * Legacy 1074 (site 16): a person's result with the hints on the requester's own accounts
 * (legacy 513) — the gates asked once the call has committed (`afterCommit`, dispatch.ts), so
 * neither the requester's proposal lock nor the run's row is held while they answer. The call's
 * own result, which its audit row records, has none of them, and a call the Handle channel serves
 * is never given any (`servesPerson`): only a person's result is completed here.
 */
function withAccountHints<R extends { readonly hints: readonly PlanHint[] }>(
  result: R,
  accountHints: (() => Promise<readonly PlanHint[]>) | null,
): { readonly afterCommit?: () => Promise<R> } {
  if (!accountHints) return {};
  return {
    afterCommit: async () => ({
      ...result,
      hints: [...result.hints, ...(await accountHints()).map(toWirePlanHint)],
    }),
  };
}

/** S11 GO8a: the models a step's WorkerSpec may set — the llm-proxy catalog, read the way legacy
 *  302's publish check reads it (unreadable: 503, never stored unchecked). */
function modelCatalog(): Promise<ReadonlySet<string>> {
  return readModelCatalogIds();
}

/** S11 GO8a: the catalog the hints of a proposal and of a paused run are worked out against — a read, so an unreadable
 *  catalog leaves the model unchecked there instead of failing it (the attempt checks it). */
async function hintModelCatalog(): Promise<ReadonlySet<string> | null> {
  try {
    return await readModelCatalogIds();
  } catch {
    return null;
  }
}

export const confirmGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { goalRunId, revision, planner } = params as {
    goalRunId: string;
    revision: number;
    planner?: GoalPlannerMode;
  };
  const actor = await actorOnVisibleRun(client, workspaceId, 'confirm_goal', ctx, goalRunId);
  const confirmed = await confirmGoalRun(client, workspaceId, {
    goalRunId,
    revision,
    confirmedBy: actor.principalId,
    modelCatalog,
    // S11 GO9a: the leave is the requester's, written once with their confirmation.
    ...(planner !== undefined ? { planner } : {}),
  });
  const result: ConfirmGoalResultWire = {
    goalRunId,
    status: confirmed.status,
    changed: confirmed.changed,
    createdStepRunIds: [...confirmed.createdStepRunIds],
  };
  return { result, ...onRun(goalRunId) };
};

export const rejectGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { goalRunId, revision } = params as { goalRunId: string; revision: number };
  const actor = await actorOnVisibleRun(client, workspaceId, 'reject_goal', ctx, goalRunId);
  const rejected = await rejectGoalRun(client, workspaceId, { goalRunId, revision, actor });
  const result: GoalOperationResultWire = { goalRunId, ...rejected };
  return { result, ...onRun(goalRunId) };
};

export const pauseGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { goalRunId } = params as { goalRunId: string };
  const actor = await actorOnVisibleRun(client, workspaceId, 'pause_goal', ctx, goalRunId);
  const paused = await pauseGoalRun(client, workspaceId, { goalRunId, actor });
  const result: GoalOperationResultWire = { goalRunId, ...paused };
  return { result, ...onRun(goalRunId) };
};

export const resumeGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { goalRunId, retrySteps } = params as { goalRunId: string; retrySteps?: string[] };
  const actor = await actorOnVisibleRun(client, workspaceId, 'resume_goal', ctx, goalRunId);
  const resumed = await resumeGoalRun(client, workspaceId, {
    goalRunId,
    actor,
    ...(retrySteps !== undefined ? { retrySteps } : {}),
  });
  const result: ResumeGoalResultWire = {
    goalRunId,
    status: resumed.status,
    changed: resumed.changed,
    retriedStepRunIds: [...resumed.retriedStepRunIds],
  };
  return { result, ...onRun(goalRunId) };
};

export const cancelGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { goalRunId } = params as { goalRunId: string };
  const actor = await actorOnVisibleRun(client, workspaceId, 'cancel_goal', ctx, goalRunId);
  const cancelled = await cancelGoalRun(client, workspaceId, { goalRunId, actor });
  const result: CancelGoalResultWire = {
    goalRunId,
    status: cancelled.status,
    changed: cancelled.changed,
    cancelledStepRunIds: [...cancelled.cancelledStepRunIds],
    withdrawnActionRequestIds: [...cancelled.withdrawnActionRequestIds],
  };
  return { result, ...onRun(goalRunId) };
};

export const releaseGoalHoldHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { goalRunId } = params as { goalRunId: string };
  const actor = await actorOnVisibleRun(client, workspaceId, 'release_goal_hold', ctx, goalRunId);
  const released = await releaseGoalRunHold(client, workspaceId, { goalRunId, actor });
  const result: GoalOperationResultWire = { goalRunId, ...released };
  return { result, ...onRun(goalRunId) };
};

export const reviseGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const input = params as {
    goalRunId: string;
    basedOnRevision: number;
    plan: GoalPlan;
    reason?: string;
    budget?: GoalRunBudget;
    removals?: Record<string, StepRemoval>;
  };
  const actor = await actorOnVisibleRun(client, workspaceId, 'revise_goal', ctx, input.goalRunId);
  const revised = await reviseGoalRun(client, workspaceId, {
    goalRunId: input.goalRunId,
    actor,
    basedOnRevision: input.basedOnRevision,
    plan: input.plan,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.budget !== undefined ? { budget: input.budget } : {}),
    ...(input.removals !== undefined ? { removals: input.removals } : {}),
    checkAccounts: servesPerson(ctx),
    modelCatalog,
  });
  const result: ReviseGoalResultWire = {
    goalRunId: input.goalRunId,
    // A revision leaves the run paused (`revise.ts`).
    status: 'paused',
    changed: true,
    revision: revised.revision,
    planRevisionId: revised.planRevisionId,
    supersededStepRunIds: [...revised.supersededStepRunIds],
    createdStepRunIds: [...revised.createdStepRunIds],
    withdrawnActionRequestIds: [...revised.withdrawnActionRequestIds],
    releasedActionRequestIds: [...revised.releasedActionRequestIds],
    hints: revised.hints.map(toWirePlanHint),
  };
  return {
    result,
    ...onRun(input.goalRunId),
    ...withAccountHints(result, revised.accountHints),
  };
};

/** S11 GO9a: the requester's decision about the goal planner's proposal (`decide.ts`). */
export const decidePlanRevisionHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const input = params as {
    goalRunId: string;
    revision: number;
    decision: PlanRevisionDecision;
    resume?: boolean;
  };
  const actor = await actorOnVisibleRun(
    client,
    workspaceId,
    'decide_plan_revision',
    ctx,
    input.goalRunId,
  );
  const decided = await decidePlanRevision(client, workspaceId, {
    goalRunId: input.goalRunId,
    revision: input.revision,
    decision: input.decision,
    ...(input.resume !== undefined ? { resume: input.resume } : {}),
    actor,
    checkAccounts: servesPerson(ctx),
    modelCatalog,
  });
  const result: DecidePlanRevisionResultWire = {
    goalRunId: input.goalRunId,
    status: decided.status,
    changed: decided.changed,
    revision: decided.revision,
    planRevisionId: decided.planRevisionId,
    supersededStepRunIds: [...decided.supersededStepRunIds],
    createdStepRunIds: [...decided.createdStepRunIds],
    withdrawnActionRequestIds: [...decided.withdrawnActionRequestIds],
    releasedActionRequestIds: [...decided.releasedActionRequestIds],
    hints: decided.hints.map(toWirePlanHint),
    decision: decided.decision,
    resumed: decided.resumed,
  };
  return {
    result,
    ...onRun(input.goalRunId),
    ...withAccountHints(result, decided.accountHints),
  };
};

export const confirmGoalAcceptanceHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { goalRunId, checkKey, note } = params as {
    goalRunId: string;
    checkKey?: string;
    note?: string;
  };
  const actor = await actorOnVisibleRun(
    client,
    workspaceId,
    'confirm_goal_acceptance',
    ctx,
    goalRunId,
  );
  const confirmed = await confirmGoalAcceptance(client, workspaceId, {
    goalRunId,
    actor,
    ...(checkKey !== undefined ? { checkKey } : {}),
    ...(note !== undefined ? { note } : {}),
  });
  const result: ConfirmGoalAcceptanceResultWire = { goalRunId, ...confirmed };
  return { result, ...onRun(goalRunId) };
};

export const endGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { goalRunId, outcome, note } = params as {
    goalRunId: string;
    outcome: ObjectiveOutcome;
    note?: string;
  };
  const actor = await actorOnVisibleRun(client, workspaceId, 'end_goal', ctx, goalRunId);
  const ended = await endGoalRun(client, workspaceId, {
    goalRunId,
    actor,
    outcome,
    ...(note !== undefined ? { note } : {}),
  });
  const result: EndGoalResultWire = {
    goalRunId,
    status: ended.status,
    changed: ended.changed,
    decisionId: ended.decisionId,
    overriddenChecks: ended.overriddenChecks.map((check) => ({
      checkKey: check.checkKey,
      kind: check.kind,
      round: check.round,
      status: check.status,
      observationId: check.observationId,
      factId: check.factId,
      lastError: check.lastError,
    })),
    skippedStepRunIds: [...ended.skippedStepRunIds],
  };
  return { result, ...onRun(goalRunId) };
};

function toRefutationResult(
  goalRunId: string,
  outcome: GoalRefutationResult,
): GoalRefutationResultWire {
  return {
    goalRunId,
    status: outcome.status,
    changed: outcome.changed,
    refutation: toWireRefutation(outcome.refutation),
  };
}

export const refuteGoalHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { goalRunId, cause, reason } = params as {
    goalRunId: string;
    cause: GoalRefutationCause;
    reason: string;
  };
  const actor = await actorOnVisibleRun(client, workspaceId, 'refute_goal', ctx, goalRunId);
  const refuted = await refuteGoalRun(client, workspaceId, { goalRunId, actor, cause, reason });
  return { result: toRefutationResult(goalRunId, refuted), ...onRun(goalRunId) };
};

export const withdrawGoalRefutationHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { goalRunId, refutationId, note } = params as {
    goalRunId: string;
    refutationId: string;
    note?: string;
  };
  const actor = await actorOnVisibleRun(
    client,
    workspaceId,
    'withdraw_goal_refutation',
    ctx,
    goalRunId,
  );
  const withdrawn = await withdrawGoalRefutation(client, workspaceId, {
    goalRunId,
    actor,
    refutationId,
    ...(note !== undefined ? { note } : {}),
  });
  return { result: toRefutationResult(goalRunId, withdrawn), ...onRun(goalRunId) };
};

export const reconcileGoalActionHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const input = params as {
    goalRunId: string;
    actionRequestId: string;
    verdict?: ActionRequestReconciliation;
    reexecute?: boolean;
    note?: string;
  };
  const actor = await actorOnVisibleRun(
    client,
    workspaceId,
    'reconcile_goal_action',
    ctx,
    input.goalRunId,
  );
  const reconciled = await reconcileGoalAction(client, workspaceId, {
    goalRunId: input.goalRunId,
    actionRequestId: input.actionRequestId,
    // Who decides is read again from `principals` by governance (and by the database guard).
    deciderPrincipalId: actor.principalId,
    ...(input.verdict !== undefined ? { verdict: input.verdict } : {}),
    ...(input.reexecute !== undefined ? { reexecute: input.reexecute } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
  });
  const goal = await getGoalRun(client, workspaceId, input.goalRunId);
  if (!goal) throw new Error(`reconcile_goal_action: goal run ${input.goalRunId} vanished`);
  const action = reconciled.actionRequest;
  const result: ReconcileGoalActionResultWire = {
    goalRunId: input.goalRunId,
    status: goal.status,
    changed: reconciled.changed,
    action: {
      actionRequestId: action.id,
      status: action.status,
      failureKind: action.failureKind,
      reconciliation: action.reconciliation,
      reconciliationDecisionId: action.reconciliationDecisionId,
      reexecuteDecisionId: action.reexecuteDecisionId,
    },
  };
  return { result, ...onRun(input.goalRunId) };
};

export const approveStepTrialHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const input = params as {
    goalRunId: string;
    stepKey: string;
    specDigest: string;
    drafts: StepTrialDraft[];
    credentialsReviewed?: boolean;
  };
  if (ctx?.channel !== 'human' || ctx.principal?.kind !== 'human') {
    // The registry makes it human-channel and `actsForPerson`; reaching here without a person is a
    // wiring bug, not a caller to serve (goal/0013's guard refuses one too).
    throw new Error('approve_step_trial: no person in context (a trial is approved by a person)');
  }
  const actor = await actorOnVisibleRun(
    client,
    workspaceId,
    'approve_step_trial',
    ctx,
    input.goalRunId,
  );
  const approved = await approveStepTrial(client, workspaceId, {
    goalRunId: input.goalRunId,
    stepKey: input.stepKey,
    specDigest: input.specDigest,
    drafts: input.drafts,
    ...(input.credentialsReviewed !== undefined
      ? { credentialsReviewed: input.credentialsReviewed }
      : {}),
    actor,
  });
  const result: ApproveStepTrialResultWire = {
    goalRunId: input.goalRunId,
    status: approved.status,
    changed: approved.changed,
    approvalId: approved.approvalId,
  };
  return { result, ...onRun(input.goalRunId) };
};

/** GO19a: the person a checkpoint is read or decided by. */
function stepApprovalPerson(
  capability: string,
  ctx: CapabilityHandlerContext | undefined,
): StepApprovalPerson {
  if (ctx?.channel !== 'human' || ctx.principal?.kind !== 'human') {
    // The registry makes these human-channel and `actsForPerson`; reaching here without a person is
    // a wiring bug, not a caller to serve.
    throw new Error(`${capability}: no person in context (a checkpoint is a person's to decide)`);
  }
  return { principalId: ctx.principal.id, role: ctx.principal.role };
}

const onStepApproval = (id: string) => ({ resourceType: 'step_approval', resourceId: id });

export const listStepApprovalsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { view, limit, cursor } = params as {
    view?: StepApprovalView;
    limit?: number;
    cursor?: string;
  };
  const person = stepApprovalPerson('list_step_approvals', ctx);
  const page = await listStepApprovals(client, workspaceId, person, {
    view: view ?? 'to_decide',
    limit,
    cursor,
  });
  return {
    result: {
      items: page.items.map(toWireStepApproval),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ...(page.truncated ? { truncated: true } : {}),
    },
  };
};

export const getStepApprovalHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { stepApprovalId } = params as { stepApprovalId: string };
  const person = stepApprovalPerson('get_step_approval', ctx);
  const card = await getStepApprovalCard(client, workspaceId, person, stepApprovalId);
  const result: StepApprovalDetailWire = {
    ...toWireStepApproval(card),
    previous: card.previous ? { ...card.previous, settledAt: iso(card.previous.settledAt) } : null,
    upstream: card.upstream ? [...card.upstream] : null,
    following: card.following && {
      actions: [...card.following.actions],
      elsewhere: card.following.elsewhere,
    },
    deciderCount: card.deciderCount,
    cardDigest: card.cardDigest,
  };
  return { result, ...onStepApproval(stepApprovalId) };
};

export const decideStepApprovalHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { stepApprovalId, decision, cardDigest, reason } = params as {
    stepApprovalId: string;
    decision: StepApprovalDecision;
    cardDigest: string;
    reason?: string;
  };
  const { principalId } = stepApprovalPerson('decide_step_approval', ctx);
  const decided = await decideStepApproval(client, workspaceId, {
    stepApprovalId,
    actorPrincipalId: principalId,
    decision,
    cardDigest,
    ...(reason !== undefined ? { reason } : {}),
  });
  const result: DecideStepApprovalResultWire = {
    stepApproval: toWireStepApproval(decided.stepApproval),
    changed: decided.changed,
  };
  return { result, ...onStepApproval(stepApprovalId) };
};
