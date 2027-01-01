import {
  DECISION_TRANSITIONS,
  type FactCheck,
  type GoalAcceptanceCheckKind,
  type GoalAcceptanceCheckStatus,
  type GoalOutcomeBasis,
  type GoalRunStatus,
  MAX_GOAL_NOTE_CHARS,
  type ObjectiveOutcome,
  type ObservationAbsenceCheck,
  type ObservationCheck,
  type ObserveCompareDeclaration,
  type ReadingComparisonWire,
  type StepAcceptanceState,
  transition,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { listStepActionOutcomes } from '../../governance/approval/index.js';
import { redactedForAudit, refuseCredentialText } from '../../governance/redaction/index.js';
import { endActivity, startActivity } from '../../substrate/epistemic/index.js';
import { listGoalRunLiveTaskSteps } from '../task/index.js';
import {
  type AbsenceBaselineLook,
  currentAbsenceBaselines,
  declaredAbsenceChecks,
} from './absence-baselines.js';
import {
  type AcceptanceCheckRow,
  listAcceptanceChecks,
  listStepAcceptanceChecks,
  passAcceptanceConfirmation,
  readCurrentAcceptanceRound,
} from './acceptance-checks.js';
import { markGoalRunDue } from './advancer.js';
import {
  type JudgedCheckBaseline,
  currentCheckBaselines,
  declaredBaselineChecks,
  heldAlready,
  holdMayBeDeclared,
  workStarted,
} from './check-baselines.js';
import { readingComparison } from './compare.js';
import { actionDisposition } from './disposition.js';
import { moveGoalRun, moveStepRun } from './moves.js';
import { GoalPlanSchema, isPlatformAcceptanceCheck, roundAcceptance } from './plan.js';
import { closePlanning, listPlanningRounds } from './planning-rounds.js';
import { getGoalRun, getPlanRevision, listStepRuns, lockStepRuns } from './reads.js';
import {
  type ReviewAssessmentView,
  type ReviewDeclaration,
  readRunReviews,
  reviewDeclarationOf,
} from './review.js';
import {
  GoalRunForbiddenError,
  GoalRunInputError,
  GoalRunNotFoundError,
  GoalRunStateError,
  lockGoalRun,
} from './service.js';
import type { GoalControlActor, GoalRunRow } from './types.js';

/**
 * application/goal/acceptance (S11 GO4a; plan §4.6, I-G5, scenario S6): the requester's word on a
 * GoalRun's outcome, and what a person reads about its verification. The capabilities that expose
 * these (`confirm_goal_acceptance`, `end_goal`, S11 GO5b) are the requester's own decisions on the
 * human channel, never in an agent's Handle scope; like `control.ts`, these run in the caller's
 * transaction, GoalRun locked first, and enforce what a capability must not be able to skip. Only
 * the requester gives an outcome: a workspace owner may hold or cancel someone else's run
 * (`control.ts`), not judge it.
 *
 *   - {@link confirmGoalAcceptance}: the requester confirms the round's `requester_confirm` check —
 *     only while the run is `verifying` and only once every check of the round the platform makes
 *     (an observation, a Fact it judges) and every review (S11 GO18, `review.ts`) passed. A
 *     Decision of theirs (`goal_outcome`, `achieved`, naming the run, the round and the check) is
 *     what the row passes on; the run is due, and the advance completes it (`advance.ts` phase V).
 *     A retry once it did names the same Decision, `changed: false` (legacy 682).
 *   - {@link endGoalRun}: the requester ends the run with an outcome, on their word (`requester`
 *     basis, their Decision on the run): `not_achieved` from `verifying` or `paused` (S6: "按未达成
 *     结束"); `achieved` from `paused` only — the round's own way to `achieved` is the confirmation
 *     above, and a verifying run is still checking — and only once a step that does work has
 *     started (RS2, I-BL4: a run that did nothing achieved nothing). An `achieved` that overrides checks — a round
 *     that did not pass on the current plan, or none run on it at all — is never silent: the
 *     Decision, the transition's audit row and {@link readGoalAcceptance} name every overridden
 *     check with its evidence (the Observation it rests on, what went wrong). Nothing of the run
 *     may still run: no step running or waiting, no Task live, no request in flight (one could
 *     still execute after the end — cancel the run instead, which withdraws them), the goal
 *     planner's Task included. Steps not started (`pending`, `ready`) are skipped; a failed step
 *     stays failed — that is what it was. The run's planning ends with it (S11 GO9a,
 *     `planning-rounds.ts` `closePlanning`): a revision the planner proposed is rejected.
 *   - {@link readGoalAcceptance}: the verification rounds and their checks, the baselines its
 *     absence checks go by (S11 「门确认不存在」 B-c), and what the outcome rests on — the read model
 *     the console tells "the platform's checks passed" from "checks did not pass, the requester
 *     declared it achieved" by (GO6), never by parsing a pause's detail.
 */

/** The longest note the requester gives with an outcome (`@nexttime/shared`'s, which the
 *  capabilities' params hold to). */
export const GOAL_OUTCOME_NOTE_MAX = MAX_GOAL_NOTE_CHARS;

/** One acceptance check an `achieved` on the requester's word overrides, with its evidence. */
export interface OverriddenAcceptanceCheck {
  readonly checkKey: string;
  readonly kind: GoalAcceptanceCheckKind;
  /** The round it was checked in — `null` when no round ran on the current plan. */
  readonly round: number | null;
  /** What became of it: `failed`, `unavailable`, `superseded` (the round ended first) or
   *  `not_run` (no round on the current plan). */
  readonly status: Exclude<GoalAcceptanceCheckStatus, 'passed' | 'pending'> | 'not_run';
  /** The Observation it rests on — the evidence a person reads. */
  readonly observationId: string | null;
  /** A fact check's (S11 GO4c): the Fact it saw — the evidence a person reads. */
  readonly factId: string | null;
  readonly lastError: string | null;
}

/** The note as kept — in the outcome Decision's rationale, as written: trimmed, a blank one absent;
 *  refused when too long or when it carries a suspected credential (S11 GO5b). `field`: the param
 *  it was given in — a refutation's `reason` is held to the same rules (`refutations.ts`). */
export function normalizeNote(
  note: string | undefined,
  field: 'note' | 'reason' = 'note',
): string | undefined {
  const trimmed = note?.trim();
  if (!trimmed) return undefined;
  if ([...trimmed].length > GOAL_OUTCOME_NOTE_MAX) {
    throw new GoalRunInputError(`a ${field} is at most ${GOAL_OUTCOME_NOTE_MAX} characters`);
  }
  refuseCredentialText(field, trimmed);
  return trimmed;
}

/** The run, locked, for its requester alone. It does not judge who may read the run: a capability
 *  first refuses one its caller cannot see as not found. */
export async function lockRequesterRun(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
  actor: GoalControlActor,
  refusal = 'only the requester gives a goal run its outcome',
): Promise<GoalRunRow> {
  const goal = await lockGoalRun(client, workspaceId, goalRunId);
  if (!goal) throw new GoalRunNotFoundError(goalRunId);
  if (goal.onBehalfOf !== actor.principalId) {
    throw new GoalRunForbiddenError(refusal);
  }
  return goal;
}

/** The requester's Decision on the run's outcome — the row the database lets an outcome on their
 *  word, or a passed confirmation, rest on (goal/0005). */
async function writeOutcomeDecision(
  client: PoolClient,
  workspaceId: string,
  goal: GoalRunRow,
  rationale: { readonly outcome: ObjectiveOutcome } & Record<string, unknown>,
): Promise<string> {
  const activity = await startActivity(client, workspaceId, {
    kind: 'goal.outcome_decision',
    principalId: goal.onBehalfOf,
    metadata: { goalRunId: goal.id, outcome: rationale.outcome },
  });
  await endActivity(client, workspaceId, activity.id, 'completed');
  const result = await client.query<{ id: string }>(
    `insert into decisions (workspace_id, status, activity_id, summary, rationale, decided_by,
       decided_at)
     values ($1, $2, $3, $4, $5::jsonb, $6, now())
     returning id`,
    [
      workspaceId,
      transition(DECISION_TRANSITIONS, 'proposed', 'approve'),
      activity.id,
      `goal run ${goal.id}: ${rationale.outcome}, on the requester's word`,
      JSON.stringify({ decision: 'goal_outcome', goalRunId: goal.id, ...rationale }),
      goal.onBehalfOf,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('writeOutcomeDecision: INSERT ... RETURNING produced no row');
  return row.id;
}

export interface ConfirmGoalAcceptanceInput {
  readonly goalRunId: string;
  readonly actor: GoalControlActor;
  /** The confirmation's key — optional: a round asks at most once. */
  readonly checkKey?: string;
  readonly note?: string;
}

export interface ConfirmGoalAcceptanceResult {
  readonly status: GoalRunStatus;
  /** `false` when the round's confirmation already passed. */
  readonly changed: boolean;
  readonly decisionId: string | null;
}

/**
 * Legacy 682: the Decision a completed run's `achieved` rests on, when it is the requester's
 * confirmation of the run's last round (`checkKey`, when given, names it) — what a retry of that
 * confirmation finds once the advance completed the run, as it does at once (`markGoalRunDue`).
 * The run ended on that round when its basis is the platform's checks (the advance records no
 * Decision then) or that very Decision; an `achieved` the requester declared by `end_goal` after a
 * hold rests on another Decision of theirs, and the confirmation is no longer what ended it.
 * `null` otherwise.
 */
async function confirmationThatCompleted(
  client: PoolClient,
  workspaceId: string,
  goal: GoalRunRow,
  checkKey: string | undefined,
): Promise<string | null> {
  if (goal.outcome !== 'achieved') return null;
  const checks = await listAcceptanceChecks(client, workspaceId, goal.id);
  const lastRound = Math.max(...checks.map((check) => check.round));
  const confirmation = checks.find(
    (check) =>
      check.round === lastRound &&
      check.kind === 'requester_confirm' &&
      (checkKey === undefined || check.checkKey === checkKey),
  );
  if (confirmation?.status !== 'passed' || confirmation.decisionId === null) return null;
  const restsOnIt =
    goal.outcomeBasis === 'verified_by_check' ||
    (goal.outcomeBasis === 'requester' && goal.outcomeDecisionId === confirmation.decisionId);
  return restsOnIt ? confirmation.decisionId : null;
}

/** The requester confirms the round's `requester_confirm` check — see the module comment. */
export async function confirmGoalAcceptance(
  client: PoolClient,
  workspaceId: string,
  input: ConfirmGoalAcceptanceInput,
): Promise<ConfirmGoalAcceptanceResult> {
  const goal = await lockRequesterRun(client, workspaceId, input.goalRunId, input.actor);
  if (goal.status === 'completed') {
    const confirmed = await confirmationThatCompleted(client, workspaceId, goal, input.checkKey);
    if (confirmed) return { status: goal.status, changed: false, decisionId: confirmed };
  }
  if (goal.status !== 'verifying') {
    throw new GoalRunStateError(
      `goal run ${goal.id} is ${goal.status}; a confirmation is given while it is verifying`,
    );
  }
  const round = await readCurrentAcceptanceRound(client, workspaceId, goal.id, goal.updatedAt);
  const confirmation = round.find(
    (check) =>
      check.kind === 'requester_confirm' &&
      (input.checkKey === undefined || check.checkKey === input.checkKey),
  );
  if (!confirmation) {
    throw new GoalRunStateError(
      `goal run ${goal.id}: the current round asks no confirmation${input.checkKey ? ` "${input.checkKey}"` : ''}`,
    );
  }
  if (confirmation.status === 'passed') {
    return { status: goal.status, changed: false, decisionId: confirmation.decisionId };
  }
  if (confirmation.status !== 'pending') {
    throw new GoalRunStateError(
      `goal run ${goal.id}: confirmation ${confirmation.checkKey} is ${confirmation.status}`,
    );
  }
  // GO18 (F6): a review runs after the platform's checks, and the requester is asked after it.
  const unpassed = round.filter(
    (check) =>
      (isPlatformAcceptanceCheck(check.kind) || check.kind === 'review') &&
      check.status !== 'passed',
  );
  if (unpassed.length > 0) {
    throw new GoalRunStateError(
      `goal run ${goal.id}: the platform's checks${unpassed.some((check) => check.kind === 'review') ? ' and reviews' : ''} have not all passed yet (${unpassed
        .map((check) => `${check.checkKey}: ${check.status}`)
        .join(', ')}); the requester confirms after them`,
    );
  }
  const note = normalizeNote(input.note);
  const decisionId = await writeOutcomeDecision(client, workspaceId, goal, {
    outcome: 'achieved',
    round: confirmation.round,
    checkKey: confirmation.checkKey,
    note: note ?? null,
  });
  await passAcceptanceConfirmation(client, workspaceId, confirmation, decisionId, goal.onBehalfOf);
  await markGoalRunDue(client, workspaceId, goal.id);
  return { status: goal.status, changed: true, decisionId };
}

export interface EndGoalRunInput {
  readonly goalRunId: string;
  readonly actor: GoalControlActor;
  readonly outcome: ObjectiveOutcome;
  readonly note?: string;
}

export interface EndGoalRunResult {
  readonly status: GoalRunStatus;
  /** `false` when the run had already ended with this outcome on the requester's word. */
  readonly changed: boolean;
  readonly decisionId: string | null;
  /** The checks an `achieved` overrides — empty otherwise. */
  readonly overriddenChecks: readonly OverriddenAcceptanceCheck[];
  readonly skippedStepRunIds: readonly string[];
}

/** The requester ends the run with an outcome — see the module comment. */
export async function endGoalRun(
  client: PoolClient,
  workspaceId: string,
  input: EndGoalRunInput,
): Promise<EndGoalRunResult> {
  const goal = await lockRequesterRun(client, workspaceId, input.goalRunId, input.actor);
  if (
    goal.status === 'completed' &&
    goal.outcome === input.outcome &&
    goal.outcomeBasis === 'requester'
  ) {
    return {
      status: goal.status,
      changed: false,
      decisionId: goal.outcomeDecisionId,
      overriddenChecks: [],
      skippedStepRunIds: [],
    };
  }
  if (goal.status !== 'paused' && goal.status !== 'verifying') {
    throw new GoalRunStateError(
      `goal run ${goal.id} is ${goal.status}; a paused or verifying run is ended with an outcome`,
    );
  }
  if (goal.status === 'verifying' && input.outcome === 'achieved') {
    throw new GoalRunStateError(
      `goal run ${goal.id} is verifying; confirm its acceptance check once the platform's checks passed, or wait for them`,
    );
  }
  const note = normalizeNote(input.note);
  const steps = await lockStepRuns(client, workspaceId, goal.id);
  if (input.outcome === 'achieved' && !workStarted(steps)) {
    throw new GoalRunStateError(
      `goal run ${goal.id}: none of its steps has started, so it achieved nothing; cancel it, or end it as not achieved`,
    );
  }
  const busy = steps.find((step) => step.status === 'running' || step.status === 'waiting');
  if (busy) {
    throw new GoalRunStateError(
      `goal run ${goal.id}: step ${busy.stepKey} is ${busy.status}; wait for it, or cancel the run`,
    );
  }
  const liveTasks = await listGoalRunLiveTaskSteps(client, workspaceId, goal.id);
  if (liveTasks.length > 0) {
    // S11 GO9a (UX P2-5 on #864): the goal planner's Task is the run's too; say it is the planner.
    const planning = (await listPlanningRounds(client, workspaceId, goal.id)).find(
      (round) =>
        round.status === 'running' &&
        round.task !== null &&
        liveTasks.some((task) => task.taskId === round.task?.id),
    );
    // S11 GO18: so is a review's reviewer Task.
    const reviewing = [...(await readRunReviews(client, workspaceId, goal.id)).entries()].find(
      ([, review]) => liveTasks.some((task) => task.taskId === review.taskId),
    );
    throw new GoalRunStateError(
      planning && liveTasks.every((task) => task.stepRunId === null)
        ? `goal run ${goal.id}: the goal planner is still looking at the failure of step ${planning.stepKey}; wait for what it proposes, or cancel the run`
        : reviewing && liveTasks.every((task) => task.stepRunId === null)
          ? `goal run ${goal.id}: the reviewer of acceptance check ${reviewing[0].split(':').slice(1).join(':')} is still assessing; wait for its verdict, or cancel the run`
          : `goal run ${goal.id}: a Task of it still runs; wait for it, or cancel the run`,
    );
  }
  for (const step of steps) {
    // Each request on its own, not the step's combined effect: there an outcome-unknown request
    // (`reconcile`) outranks one in flight (`approval`), and would hide it (review #493 on GO4a).
    const outcomes = await listStepActionOutcomes(client, workspaceId, step.id);
    if (outcomes.some((outcome) => actionDisposition(outcome) === 'in_flight')) {
      throw new GoalRunStateError(
        `goal run ${goal.id}: an action of step ${step.stepKey} still awaits a decision or runs; wait for it, or cancel the run (which withdraws it)`,
      );
    }
  }

  const overriddenChecks =
    input.outcome === 'achieved' ? await overriddenAcceptance(client, workspaceId, goal) : [];
  const decisionId = await writeOutcomeDecision(client, workspaceId, goal, {
    outcome: input.outcome,
    from: goal.status,
    ...(goal.pauseReason ? { pauseReason: goal.pauseReason } : {}),
    ...(input.outcome === 'achieved' ? { overriddenChecks } : {}),
    note: note ?? null,
  });
  const actor = { principalId: input.actor.principalId, by: 'person' as const };
  const skipped: string[] = [];
  for (const step of steps) {
    if (step.status !== 'pending' && step.status !== 'ready') continue;
    await moveStepRun(client, actor, step, 'skip', { audit: { reason: 'goal_ended' } });
    skipped.push(step.id);
  }
  // S11 GO9a (UX P2-5 on #864): ending leaves the pause like resuming or cancelling does — a
  // revision the planner proposed for it is rejected on the requester's behalf, and a round whose
  // Task already ended (none can still run, above) is abandoned.
  await closePlanning(client, workspaceId, goal.id, input.actor.principalId, 'run_left');
  const status = await moveGoalRun(client, actor, goal, goal.status, 'complete', {
    outcome: { outcome: input.outcome, basis: 'requester', decisionId },
    audit: {
      ...(goal.pauseReason ? { pauseReason: goal.pauseReason } : {}),
      ...(input.outcome === 'achieved' ? { overriddenChecks } : {}),
      ...(skipped.length > 0 ? { skippedSteps: skipped.length } : {}),
      ...(note ? redactedForAudit({ note }) : {}),
    },
  });
  return { status, changed: true, decisionId, overriddenChecks, skippedStepRunIds: skipped };
}

/** What an `achieved` on the requester's word overrides: every check the platform makes of the
 *  latest round on the current plan that did not pass — or, when no round ran on it, every such
 *  check of the plan in force, `not_run`. (A confirmation is not overridden: the requester is the
 *  one giving it.) */
async function overriddenAcceptance(
  client: PoolClient,
  workspaceId: string,
  goal: GoalRunRow,
): Promise<readonly OverriddenAcceptanceCheck[]> {
  const rows = await listAcceptanceChecks(client, workspaceId, goal.id);
  const latest = rows.reduce((max, row) => Math.max(max, row.round), 0);
  const round = rows.filter(
    (row) => row.round === latest && row.planRevision === goal.currentRevision,
  );
  if (round.length > 0) {
    const overridden: OverriddenAcceptanceCheck[] = [];
    for (const row of round) {
      if (row.kind === 'requester_confirm' || row.status === 'passed') continue;
      overridden.push({
        checkKey: row.checkKey,
        kind: row.kind,
        round: row.round,
        // Pending only in a round its run left without superseding it (a release before GO4a).
        status: row.status === 'pending' ? 'superseded' : row.status,
        observationId: row.observationId,
        factId: row.factId,
        lastError: row.lastError,
      });
    }
    return overridden;
  }
  const revision =
    goal.currentRevision === null
      ? null
      : await getPlanRevision(client, workspaceId, goal.id, goal.currentRevision);
  return (roundAcceptance(revision?.plan ?? null, goal.statement) ?? [])
    .filter((check) => check.kind !== 'requester_confirm')
    .map((check) => ({
      checkKey: check.key,
      kind: check.kind,
      round: null,
      status: 'not_run' as const,
      observationId: null,
      factId: null,
      lastError: null,
    }));
}

/** One check of a round, as a person reads it. */
export interface GoalAcceptanceCheckView {
  readonly checkKey: string;
  readonly kind: GoalAcceptanceCheckKind;
  readonly status: GoalAcceptanceCheckStatus;
  /** An observation's: what is observed — with its predicate, or (an absence check, S11
   *  「门确认不存在」 B) none. */
  readonly check: ObservationCheck | ObservationAbsenceCheck | null;
  /** A fact check's (S11 GO4c): the Fact judged. */
  readonly fact: FactCheck | null;
  readonly prompt: string | null;
  /** A review's (S11 GO18): what it reviews and by which criteria, its reviewer Task once started,
   *  and what it came to once that Task ended with a report the platform read. */
  readonly review: GoalReviewView | null;
  /** OC-1: what a step's reading-compare check holds to each other — and the two values, once it
   *  `passed` or `failed`, in a read that may have them ({@link readGoalAcceptance}). */
  readonly compare: ObserveCompareDeclaration | null;
  readonly compared: ReadingComparisonWire | null;
  readonly attempts: number;
  readonly lastError: string | null;
  /** The evidence: the latest Observation (an observation), the latest Fact seen (a fact check),
   *  or the requester's Decision (a confirmation). */
  readonly observationId: string | null;
  readonly factId: string | null;
  readonly decisionId: string | null;
  /** When the next attempt is due — only while a check the platform makes is pending. */
  readonly nextAttemptAt: Date | null;
  readonly settledAt: Date | null;
  /** 「已覆盖」: the requester declared the goal achieved over this check, which had not passed. */
  readonly overridden: boolean;
}

/** A review check as a person reads it (S11 GO18): its declaration, its reviewer Task and the
 *  assessment (`review.ts`). */
export interface GoalReviewView {
  readonly declaration: ReviewDeclaration;
  readonly taskId: string | null;
  readonly assessment: ReviewAssessmentView | null;
}

export interface GoalAcceptanceRoundView {
  readonly round: number;
  readonly planRevision: number;
  readonly openedAt: Date;
  readonly checks: readonly GoalAcceptanceCheckView[];
}

/**
 * Where a step's own acceptance stands (S11 GO4b) — the console gives each a different next step:
 * `verifying` (its checks are being observed), `unavailable` (a check could not be made: the run
 * waits on a person, and resuming it verifies the step again without redoing its work), `failed`
 * (a check was made and did not pass: `verification_failed`, retried only by a person, which redoes
 * the work), `passed` (the step succeeded on its checks). `null`: none of these now — a step
 * working again after a retry, or one a revision or cancel ended. The values are `@nexttime/shared`'s
 * `STEP_ACCEPTANCE_STATE_VALUES` (S11 GO5a: the wire carries them).
 */
export type { StepAcceptanceState };

export interface StepAcceptanceRoundView extends GoalAcceptanceRoundView {
  /** The attempt of the step the round verifies. */
  readonly stepAttempt: number;
}

export interface StepAcceptanceView {
  readonly stepRunId: string;
  readonly stepKey: string;
  readonly attempt: number;
  readonly state: StepAcceptanceState | null;
  readonly rounds: readonly StepAcceptanceRoundView[];
}

/** RS2: the baseline a check goes by, as a person reads it. */
export interface CheckBaselineView extends JudgedCheckBaseline {
  readonly look: number;
  /** {@link holdMayBeDeclared}, on a paused run's check that held already; `null` otherwise. */
  readonly holdMayBeDeclared: boolean | null;
}

export interface GoalAcceptanceView {
  readonly goalRunId: string;
  readonly status: GoalRunStatus;
  readonly rounds: readonly GoalAcceptanceRoundView[];
  /** Steps that verify their own work (S11 GO4b): every step with an acceptance round or waiting on
   *  one, in creation order. */
  readonly steps: readonly StepAcceptanceView[];
  /** S11 「门确认不存在」 B-c: the baseline each absence check of the plan in force goes by — the
   *  goal's, then its steps' in plan order — the latest take of the call the plan makes, with which
   *  look with that call it is; a check without one has none listed. */
  readonly absenceBaselines: readonly AbsenceBaselineLook[];
  /** RS2 (I-BL5): the platform looks at the goal's own other checks before its work. */
  readonly baselinesRequired: boolean;
  /** RS2: the baseline each of those checks of the plan in force goes by, the same way. */
  readonly checkBaselines: readonly CheckBaselineView[];
  /** What a completed run's outcome rests on — `null` until it completes. */
  readonly outcome: {
    readonly outcome: ObjectiveOutcome;
    readonly basis: GoalOutcomeBasis;
    readonly decisionId: string | null;
    /** `achieved` on the requester's word over checks that had not passed — each one with its
     *  evidence; empty when the platform's checks passed, or the outcome is `not_achieved`. */
    readonly overriddenChecks: readonly OverriddenAcceptanceCheck[];
  } | null;
}

/** The checks an `achieved` on the requester's word overrode, as its Decision recorded them —
 *  empty for any other outcome. */
export async function readOverriddenChecks(
  client: PoolClient,
  workspaceId: string,
  goal: Pick<GoalRunRow, 'outcome' | 'outcomeDecisionId'>,
): Promise<readonly OverriddenAcceptanceCheck[]> {
  if (!goal.outcomeDecisionId || goal.outcome !== 'achieved') return [];
  const decision = await client.query<{ rationale: { overriddenChecks?: unknown } | null }>(
    'select rationale from decisions where workspace_id = $1 and id = $2',
    [workspaceId, goal.outcomeDecisionId],
  );
  const listed = decision.rows[0]?.rationale?.overriddenChecks;
  return Array.isArray(listed) ? (listed as OverriddenAcceptanceCheck[]) : [];
}

/** The run's verification — see the module comment. `null` when the run does not exist.
 *  `comparedValues` (OC-1, I-OC6): with the values its steps' reading-compare checks held to each
 *  other, what the platform saw among them — asked for only where a person is served. */
export async function readGoalAcceptance(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
  options: { readonly comparedValues?: boolean } = {},
): Promise<GoalAcceptanceView | null> {
  const goal = await getGoalRun(client, workspaceId, goalRunId);
  if (!goal) return null;
  const rows = await listAcceptanceChecks(client, workspaceId, goalRunId);
  const overriddenChecks = await readOverriddenChecks(client, workspaceId, goal);
  const overridden = new Set(
    overriddenChecks
      .filter((check) => check.round !== null)
      .map((check) => `${check.round}:${check.checkKey}`),
  );
  const stepRows = await listStepAcceptanceChecks(client, workspaceId, goalRunId);
  const observed =
    options.comparedValues === true
      ? await readObservedValues(client, workspaceId, stepRows)
      : new Map<string, unknown>();
  const steps: StepAcceptanceView[] = [];
  for (const step of await listStepRuns(client, workspaceId, goalRunId)) {
    const own = stepRows.filter((row) => row.stepRunId === step.id);
    const state = stepAcceptanceState(step, own.length > 0);
    if (own.length === 0 && state === null) continue;
    steps.push({
      stepRunId: step.id,
      stepKey: step.stepKey,
      attempt: step.attemptCount,
      state,
      rounds: roundViews(own, () => false, new Map(), observed).map((round) => ({
        ...round,
        stepAttempt: own.find((row) => row.round === round.round)?.stepAttempt ?? 0,
      })),
    });
  }
  const inForce = await getPlanRevision(client, workspaceId, goalRunId, goal.currentRevision ?? 1);
  const absenceChecks = declaredAbsenceChecks(inForce?.plan) ?? [];
  const baselines =
    absenceChecks.length > 0
      ? await currentAbsenceBaselines(client, workspaceId, goalRunId, absenceChecks)
      : new Map<string, AbsenceBaselineLook>();
  const checkBaselines = await readCheckBaselines(client, workspaceId, goal, inForce?.plan);
  return {
    goalRunId: goal.id,
    status: goal.status,
    rounds: roundViews(
      rows,
      (round, checkKey) => overridden.has(`${round}:${checkKey}`),
      rows.some((row) => row.kind === 'review')
        ? await readRunReviews(client, workspaceId, goalRunId)
        : new Map(),
      new Map(),
    ),
    steps,
    absenceBaselines: [...baselines.values()],
    baselinesRequired: goal.baselinesRequired,
    checkBaselines,
    outcome:
      goal.status === 'completed' && goal.outcome && goal.outcomeBasis
        ? {
            outcome: goal.outcome,
            basis: goal.outcomeBasis,
            decisionId: goal.outcomeDecisionId,
            overriddenChecks,
          }
        : null,
  };
}

async function readCheckBaselines(
  client: PoolClient,
  workspaceId: string,
  goal: GoalRunRow,
  planInForce: unknown,
): Promise<readonly CheckBaselineView[]> {
  const plan = goal.baselinesRequired ? GoalPlanSchema.safeParse(planInForce).data : undefined;
  if (!plan) return [];
  const checks = declaredBaselineChecks(plan) ?? [];
  const baselines = await currentCheckBaselines(client, workspaceId, goal.id, checks);
  const holdMay =
    goal.status === 'paused'
      ? await holdMayBeDeclared(client, workspaceId, plan, { readOnly: goal.readOnly }, baselines)
      : null;
  return baselines.map((entry) => ({
    ...entry,
    holdMayBeDeclared: heldAlready(entry) ? holdMay : null,
  }));
}

function stepAcceptanceState(
  step: {
    readonly status: string;
    readonly waitingReason: string | null;
    readonly failureCategory: string | null;
  },
  hasRounds: boolean,
): StepAcceptanceState | null {
  if (step.status === 'waiting' && step.waitingReason === 'acceptance') return 'verifying';
  if (step.status === 'waiting' && step.waitingReason === 'acceptance_unavailable') {
    return 'unavailable';
  }
  if (step.status === 'failed' && step.failureCategory === 'verification_failed') return 'failed';
  // goal/0006 lets a step that declares checks succeed only on a passed round.
  if (step.status === 'succeeded' && hasRounds) return 'passed';
  return null;
}

/** What the platform saw for each reading-compare check of `rows` that was made, by its Observation
 *  — the one place that value is kept (I-OC8). */
async function readObservedValues(
  client: PoolClient,
  workspaceId: string,
  rows: readonly AcceptanceCheckRow[],
): Promise<ReadonlyMap<string, unknown>> {
  const ids = rows.flatMap((row) =>
    row.reading !== null && row.observationId !== null ? [row.observationId] : [],
  );
  if (ids.length === 0) return new Map();
  const found = await client.query<{ id: string; value: unknown }>(
    `select id, content -> 'value' as value from observations
      where workspace_id = $1 and id = any($2::uuid[]) and content ? 'value'`,
    [workspaceId, ids],
  );
  return new Map(found.rows.map((row) => [row.id, row.value]));
}

/** Rows grouped by round, in the order the rows came; `observed`: {@link readObservedValues}. */
function roundViews(
  rows: readonly AcceptanceCheckRow[],
  isOverridden: (round: number, checkKey: string) => boolean,
  reviews: Awaited<ReturnType<typeof readRunReviews>>,
  observed: ReadonlyMap<string, unknown>,
): GoalAcceptanceRoundView[] {
  const rounds = new Map<number, AcceptanceCheckRow[]>();
  for (const row of rows) rounds.set(row.round, [...(rounds.get(row.round) ?? []), row]);
  return [...rounds.entries()].map(([round, checks]) => ({
    round,
    planRevision: checks[0]?.planRevision ?? 0,
    openedAt: checks.reduce(
      (first, check) => (check.createdAt < first ? check.createdAt : first),
      checks[0]?.createdAt ?? new Date(0),
    ),
    checks: checks.map((check) => ({
      checkKey: check.checkKey,
      kind: check.kind,
      status: check.status,
      check: check.observationCheck,
      fact: check.factCheck,
      prompt: check.prompt,
      review: reviewView(check, reviews),
      compare: check.compareCheck,
      compared:
        check.compareCheck && check.observationId !== null && observed.has(check.observationId)
          ? readingComparison(
              check.compareCheck.relation,
              check.reading,
              observed.get(check.observationId),
            )
          : null,
      attempts: check.attempts,
      lastError: check.lastError,
      observationId: check.observationId,
      factId: check.factId,
      decisionId: check.decisionId,
      nextAttemptAt:
        check.status === 'pending' && isPlatformAcceptanceCheck(check.kind)
          ? check.nextAttemptAt
          : null,
      settledAt: check.settledAt,
      overridden: isOverridden(round, check.checkKey),
    })),
  }));
}

function reviewView(
  check: AcceptanceCheckRow,
  reviews: Awaited<ReturnType<typeof readRunReviews>>,
): GoalReviewView | null {
  const declaration = reviewDeclarationOf(check);
  if (!declaration) return null;
  const review = reviews.get(`${check.round}:${check.checkKey}`);
  return {
    declaration,
    taskId: review?.taskId ?? null,
    assessment: review?.assessment ?? null,
  };
}
