import {
  type GoalPlannerMode,
  type GoalRunEvent,
  type GoalRunPauseReason,
  type GoalRunStatus,
  type OperationPlanStep,
  type StepRunEvent,
  type StepRunFailureCategory,
  type StepRunStatus,
  type StepRunWaitingReason,
  type TaskStatus,
  type WorkerPlanStep,
  isStepCheckMade,
  isWorkerPlanStep,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PoolLike, withWorkspace } from '../../adapters/db/pool.js';
import type { TaskUpstreamFilesInput } from '../../adapters/supervisor-client/index.js';
import {
  ActionInDoubtError,
  type StepActionOutcome,
  ensureReconcileCheck,
  listStepActionOutcomes,
  readStepActionOutcome,
  stepIdempotencyKey,
} from '../../governance/approval/index.js';
import { lockIssuingAuthority } from '../../governance/capability/index.js';
import {
  GatekeeperDetachedError,
  findOpenGateDetachment,
} from '../../governance/gatekeepers/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { guardExternalPort } from '../../substrate/tx-external-call/index.js';
import { writeProbeHoldRefusal } from '../eval-seal/index.js';
import { type GovernedRequestRefusal, raiseGovernedRequest } from '../gates/index.js';
import {
  type LiveGoalTask,
  type PlannerTemplate,
  type PreparedStepAttempt,
  type ReworkOf,
  type RunConfigSnapshot,
  STEP_ATTEMPT_PAUSED_DETAIL,
  type SegmentProgress,
  type StepAttemptRefusal,
  type StepAttemptTask,
  type TaskRuntimeDeps,
  countContinuationsBefore,
  countStepAttemptsWithoutResult,
  createStepAttemptTask,
  handsOffSameUnfinished,
  judgeSegmentProgress,
  listGoalRunLiveTaskSteps,
  listTaskWorkerRunTree,
  lockTaskQuotas,
  madeProgress,
  readGoalRunTokenHeadroom,
  readGoalRunUsage,
  readStepAttemptTask,
  readTaskHandoff,
  requesterStartAuthority,
  resolveQuotas,
  startStepAttemptTask,
  terminateTaskWith,
  workerSpecDigest,
} from '../task/index.js';
import {
  type AbsenceBaselineCheck,
  type AbsenceBaselineRow,
  NEVER_SEEN_PRESENT,
  PRESENCE_NOT_CONFIRMED,
  ensureAbsenceBaselines,
  requiredAbsenceChecks,
} from './absence-baselines.js';
import {
  type AcceptanceCheckRow,
  FACT_NOT_OBSERVED,
  TARGET_STILL_PRESENT,
  awaitsRequesterConfirmation,
  openAcceptanceRound,
  openStepAcceptanceRound,
  readCurrentAcceptanceRound,
  readCurrentStepAcceptanceRound,
} from './acceptance-checks.js';
import { assembleStepInput } from './bindings.js';
import { type CancellingOptions, advanceCancellingGoalRun } from './cancelling.js';
import {
  FACT_NOT_ADMISSIBLE,
  type JudgedCheckBaseline,
  NO_MATCHING_BASELINE,
  declaredBaselineChecks,
  ensureCheckBaselines,
  holdMayBeDeclared,
  workStarted,
} from './check-baselines.js';
import {
  type NotContinuedReason,
  type StepContinuationDecision,
  chainStalled,
  decideStepContinuation,
} from './continuation.js';
import {
  type StepActionEffect,
  actionDisposition,
  operationStepEffect,
  stepActionEffect,
} from './disposition.js';
import { type GoalMoveActor, moveGoalRun, moveStepRun } from './moves.js';
import {
  DEFAULT_MAX_ATTEMPTS,
  GoalPlanSchema,
  type PlanStep,
  type StepAcceptanceCheck,
  checksNotMade,
  isPlatformAcceptanceCheck,
  planStep,
  roundAcceptance,
  samePlanEntry,
} from './plan.js';
import {
  type PlanningPause,
  autonomousPlanning,
  autonomousRoundRuns,
  runPlanningPhase,
} from './planner.js';
import { readGoalPlannerMode } from './planning-rounds.js';
import { getPlanRevision, lockStepRuns } from './reads.js';
import { endsReported } from './reported.js';
import { readRunReviews, reviewTasksToStop, reviewUnmetDetail, runReviews } from './review.js';
import { lockGoalRun } from './service.js';
import {
  expireStepApproval,
  listStepApprovalDeciders,
  openStepApproval,
  readStepApproval,
} from './step-approvals.js';
import {
  type StepFilesAnswers,
  type StepFilesPort,
  askStepFiles,
  judgeStepFiles,
  resolveStepFilesSources,
} from './step-files.js';
import { recordGoalRunTransition } from './transition-log.js';
import { nameTrialStepRun, trialApprovalCandidates } from './trial-approvals.js';
import type { GoalRunRow, PlanRevisionRow, StepRunRow } from './types.js';

/**
 * application/goal/advance (S11 GO2; plan §4.2, §4.7, §4.9): one advance of one GoalRun — the
 * deterministic rules that move its steps, in one transaction under the requester's workspace
 * context, the requester's authority locked first (GO19b: an operation step's action is requested on
 * it) and the GoalRun row next (every writer under a GoalRun takes that lock before any StepRun's;
 * the guards take it too). The advancer calls no model and holds no credential: every rule below
 * reads rows and moves rows.
 *
 * A `cancelling` GoalRun is advanced by `cancelling.ts` (S11 GO3a): it waits for its Tasks to end
 * — terminating them after the commit — and its executing actions to end, then is `cancelled`. A
 * `verifying` one goes straight to phase V below (S11 GO4a). Otherwise only a `running` or `paused`
 * GoalRun is advanced; any other status just loses its `next_tick_at`. Then, in order:
 *
 *   0. **Stop revised-away work** (running or paused; S11 GO3b, `revise.ts`). The live Tasks of a
 *      step a revision superseded — its attempt and nested child Tasks — are terminated after the
 *      commit, like a cancelling run's, unless the revision let that step finish
 *      (`plan_revisions.removals`, goal/0004). A superseded step itself never moves again.
 *   A. **Record finished attempts** (running or paused). A `running` / `waiting` step whose current
 *      attempt Task has finished — once no other Task of the step still runs: a nested child Task
 *      can outlive its caller and still raise requests the step owns (GO3b) — is judged by that
 *      Task and by what the ActionRequests raised by that attempt's own runs — nested children
 *      included — became (`stepActionEffect`, §4.7; an earlier attempt's requests never decide
 *      this one). A request still in flight or awaiting a reconcile holds the step in `waiting`
 *      (§4.8: the wait is on the step, not on the Worker). A reconcile is first the platform's
 *      when the step declared a check for that action (GO3d, `plan.ts` `reconcile`): the check is
 *      created here, `reconcile-check.ts` makes the observation outside this transaction, and the
 *      run keeps running while it is pending — a satisfied check records `effect_seen` and sets
 *      the run due. Otherwise — no declaration, or a check that did not see the effect or could
 *      not be made — the GoalRun pauses `awaiting_reconcile` until a person records what they
 *      found (GO3c, `reconcile.ts`; `effect_seen` counts as executed, `effect_absent` fails the
 *      step `outcome_unknown` for a person, a re-execute decision fails it `transient` for a new
 *      attempt — `disposition.ts`) and the requester resumes it: the advancer never lifts that
 *      pause itself (review #493 on #642 — a person's pause laid over it, or one left by a lifted
 *      hold, could not be told from it). Otherwise {@link judgeFinishedAttempt}:
 *      success, or a failure category — only `transient` is retried without a person, and the
 *      step's first attempt that ended without an accepted result (`contract_violation`, S11
 *      GO5d-1, §4.7, legacy 358) is reworked once; every other category pauses the GoalRun. A step
 *      no longer part of the current plan is not judged at all (I-G2: a late result is kept on
 *      its Task, it moves nothing) and the GoalRun pauses `needs_decision`. So it does, whatever
 *      the phase, at a step with an acceptance check this version does not make (OC-0:
 *      `observe_compare` — only the plan of a goal a later version made holds one): no attempt of it
 *      starts and no round of it opens or is judged; an attempt that was running is recorded, and the
 *      step waits on its acceptance.
 *      **An operation step** (GO19b) has no Task: its attempt is the one ActionRequest the platform
 *      made for it (`action_request_id`, I-G12), and is judged by that request alone. In flight or in
 *      doubt, the step waits as a Worker's does, the platform's reconcile check being the one the
 *      step declares. It ran — `effect_seen` included — and the step goes on to its acceptance, or
 *      succeeds. `not_delivered` fails it `transient`, and phase B makes a new request. Everything
 *      else fails it for a person: refused by a rule or an approver, expired, withdrawn
 *      (`action_refused`), found to have no effect (`outcome_unknown`).
 *      **An approval step** (GO19a, `step-approvals.ts`) has no Task: it waits for a person
 *      (`waiting(step_approval)`), whose decision moves it in its own transaction. Here, only its
 *      time running out does: the request `expired` and the step `failed(not_approved)` together,
 *      whether the run is running or paused, and the run pauses `needs_decision`. Nobody's silence
 *      is a yes, and the platform never asks again on its own — the requester does, naming the step
 *      in a resume's `retrySteps`.
 *      **A step's acceptance** (S11 GO4b, plan §4.5, §4.6): a successful attempt of a step that
 *      declares acceptance checks does not succeed yet — the step waits on them
 *      (`waiting(acceptance)`) and a verification round of its declared checks opens for that
 *      attempt (`acceptance-checks.ts` `openStepAcceptanceRound`; the platform makes them,
 *      `acceptance-check.ts`, and a settled one sets the run due). Then, on every advance: a check
 *      still pending → wait; one made that did not pass → the step fails `verification_failed`
 *      and the run pauses `needs_decision` (a retry redoes the work, so only a person sends it);
 *      none of those but one that could not be made → the step waits on a person
 *      (`waiting(acceptance_unavailable)`), the run pauses `needs_decision`, and resuming it
 *      verifies the step again in a new round, the work not redone; every check passed → the
 *      step succeeds and the steps after it may start (the database refuses its success
 *      otherwise, goal/0006). A run that stops running supersedes its steps' pending checks
 *      (`moves.ts`): a paused run observes nothing, and resuming it opens a new round for each
 *      step whose round lost a check that way, or never opened (its attempt finished under the
 *      pause); a round settled in full before the pause stands, and the step goes by it.
 *   B. **Retry transient failures, rework a contract violation once** (running only). Under the
 *      step's attempt limit (plan `maxAttempts`, default 3), once no request of the step — of any
 *      attempt — is still in flight and no Task of it still runs (I-G4: no new attempt beside an
 *      action that may still run), after an exponential backoff from a transient failure (none
 *      before a rework: nothing outside the Worker has to settle), and only if the step is still
 *      part of the current plan: `failed → ready`. A rework is the step's next attempt, counted
 *      against `maxAttempts` and the goal's step budget like any other; its Task carries what it
 *      redoes (`rework_of`: the attempt and its last refused report), which the Worker reads
 *      (`get_task`). Past the limit, the GoalRun pauses `needs_decision`. An operation step retried
 *      by a person after its acceptance failed is not run again (I-G4): the attempt is the same
 *      request's, and only verifies again (GO19b).
 *   C. **Unblock** (running or paused). A `pending` step whose dependencies all succeeded becomes
 *      `ready` — after re-checking that its definition is still the current plan's entry (the
 *      database does not check this on `ready`). A skipped dependency counts as done.
 *   Before D, **absence baselines** (running only; S11 「门确认不存在」 B-c, I-AB1). Every absence
 *      check (`observe_absent`) the plan in force declares — the goal's, and those of its steps that
 *      have not ended — gets a baseline before anything else starts (`absence-baselines.ts`: a
 *      `pending` take where its latest is missing, superseded or of another call; a revision that
 *      keeps the call keeps the baseline), and the platform looks with the check's call
 *      (`absence-baseline.ts`, outside this transaction; a settled take sets the run due). While one
 *      is pending, phase D does nothing — no attempt starts and the run does not verify; attempts
 *      already running go on. One that did not see the thing — the gate answered "not there"
 *      already (`never_seen_present`), or the look could not be made (`unavailable`) — pauses the
 *      run `needs_decision` naming it: an absence check on that call could never show this goal
 *      removed the thing. A check a revision adds or re-calls once steps have started is looked at
 *      before the run goes on, not before its work — the pause then says an earlier step may have
 *      removed the thing. The requester revises the check's params, or resumes, which looks again
 *      (`control.ts`). Every one that saw the thing → phase D.
 *      RS2 (docs/pre-work-baseline-design-2026-12-23.md, I-BL1–I-BL5): so are the goal's own
 *      `observe_predicate` and `fact_predicate` checks, in a run confirmed with
 *      `baselines_required` (`check-baselines.ts`): each is judged once by its own rule before
 *      anything starts — an approval step included — and must have come out as its `intent` says:
 *      not held for a `change`, held for a `hold`. Once every baseline of both kinds has settled,
 *      one that did not pauses the run `needs_decision`, naming all of them. Nobody can wave a
 *      baseline through: the requester restores what a `hold` check expects and resumes, revises
 *      the plan, or cancels.
 *   D. **Start** (running only). Every live step succeeded → `verifying`, a verification round
 *      opened and phase V run at once — once nothing of the run is left running: no Task of it (a
 *      step let finish after a revision) and no request of a superseded step still in flight (one
 *      released, or executing when the revision came); one whose outcome is unknown pauses
 *      `awaiting_reconcile` first (GO3b). A read-only run a scheduled task started whose plan
 *      declares no acceptance check, and that has never had a round, is `completed` with no
 *      outcome instead — reported (已汇报, C-006 TR3b, goal/0023): there is nothing to verify, and
 *      it gets no implicit confirmation to wait for (its Trigger's next time would be skipped as an
 *      overlap). Otherwise the budget is checked (I-G6: wall clock from
 *      confirmation, tokens used by the GoalRun's Tasks; past either → `paused(budget_exhausted)`,
 *      never failed), then each
 *      `ready` approval step is asked (GO19a: `ready → running → waiting(step_approval)`, its request
 *      made — or, when nobody may decide it, the run pauses `needs_decision` and no attempt is
 *      spent). Then each `ready` operation step acts (GO19b, design §9.2): the platform requests its
 *      Operation for the requester through `application/gates/governed-request.ts`, the one function
 *      every request goes through — their authority, Grant and policy as they stand now, the
 *      definition the plan was confirmed with (I-G13) — and the step moves `ready → running` naming
 *      that request, then on to where the request already is. Refused before there is a request, no
 *      attempt is spent and the run pauses: `authority_lost` when the requester may no longer do it,
 *      `awaiting_reconcile` beside an earlier action of the step in doubt, otherwise
 *      `needs_decision` ({@link operationRefusalPause}). Neither kind uses tokens, so a spent token
 *      budget stops the Worker steps and not them. Then each
 *      `ready` Worker step starts one attempt while the step budget allows, the attempts of one advance
 *      splitting the goal's token headroom (`readGoalRunTokenHeadroom`: the budget less what every
 *      Task of the run holds — a live Task its own budget), so the live Tasks' budgets together
 *      never exceed what is left of the goal's: `createStepAttemptTask` inserts the attempt's
 *      Task in this transaction — with the step's `outputSchema` and the input its bindings make
 *      (`bindings.ts`, S11 GO5d-1: a value not there, or one the credential review counts, pauses
 *      `needs_decision` naming the binding) and the files its `filesFrom` names mounted
 *      (`step-files.ts`, S11 GO14: the accepted attempts' handoff directories of this run, checked
 *      with the worker-supervisor first — asked after this advance commits, and started by the
 *      advance after it (legacy 1074, {@link advanceGoalRun}); one not there pauses
 *      `needs_decision` naming the step and why, without spending an attempt, and an upstream
 *      container still exiting is looked at again after {@link DEFAULT_STEP_FILES_RECHECK_MS}
 *      while other steps start) — and the step moves `ready → running` with
 *      `attempt_count + 1` (I-G1). No attempt starts while a request of any superseded step —
 *      whatever key the revision gave its work — has an unknown outcome: the run pauses
 *      `awaiting_reconcile` (review #493 on #633). A step whose key a revision redefined does not
 *      start while the StepRun it replaced still has a Task running or a request in flight (I-G4
 *      across the revision: the new definition does not run beside the old one's actions). A
 *      refusal leaves the step `ready`: the requester's concurrency quota retries after
 *      {@link DEFAULT_QUOTA_RETRY_MS}; the daily cost quota pauses `budget_exhausted`; lost
 *      authority pauses `authority_lost` (S9, I-G7); a pinned component no longer published
 *      pauses `needs_decision`, and so does an evaluation seal pause of the requester's agents
 *      (S10 E3-2c: their Worker start would be refused — a person decides once the workspace
 *      owner released it), and so does a WorkerSpec its admission does not let run (S11 GO8a: a
 *      draft Skill waits for a person's approval, a deprecated Skill or a model the workspace
 *      does not allow is refused until the plan changes).
 *   E. **Stuck** (running only; legacy 393). No live step is ready, running or waiting, none failed
 *      `transient` or due its rework (phase B starts those or pauses), and one failed for a
 *      person — a category the advancer never retries (or a contract violation after its rework):
 *      the run pauses `needs_decision` now instead of waiting for its wall
 *      clock (`next_tick_at` would be the deadline, then `budget_exhausted`). This is where a
 *      resume that names no failed step in `retrySteps` (`control.ts`) comes back to: what the run
 *      waits for is the requester retrying a failed step (one with an action found to have no
 *      effect after their re-execute decision, GO3c), revising the plan or cancelling — the pause
 *      names every failed step and what each waits for. A branch of the plan that still moves
 *      keeps the run going until it stops too.
 *   V. **Verify** (verifying only; S11 GO4a, plan §4.6, I-G5). A run is verified in rounds: each
 *      stay in `verifying` has one (`acceptance-checks.ts` `openAcceptanceRound`), opened as the
 *      run enters it — or by the first advance that finds none, for a run that entered it under a
 *      release without verification — with one row per acceptance check of the plan in force
 *      (`plan.ts` `roundAcceptance`: its `acceptance`, or one `requester_confirm` asking about the
 *      goal statement). The platform makes the observations and judges the Facts (S11 GO4c)
 *      (`acceptance-check.ts`, outside this transaction; a settled one sets the run due) and the
 *      requester gives the confirmation (`acceptance.ts`, asked only once every check the platform
 *      makes passed). Then: such a check still pending → wait; one `failed` or `unavailable` →
 *      `paused(needs_decision)`, the checks named in the pause (the evidence is on their rows);
 *      the confirmation pending → wait; every check passed → `completed(achieved)`, on
 *      `verified_by_check` when the platform checked anything, else on the requester's word
 *      (`requester`, their confirmation's Decision). The database refuses any other way to
 *      `achieved` (goal/0005, goal/0007). A round with a review (S11 GO18, `review.ts`) runs it
 *      once every check the platform makes passed and before the confirmation is asked (F6): its
 *      reviewer Task is created here and started after the commit, and settled by the advance
 *      after it ends; one that does not pass pauses the run like a failed check, naming what
 *      pulled it down. Such a round ends on `reviewer_assessed` — a proxy indicator, never
 *      `verified_by_check` — or, when the requester confirmed after the review, on their word
 *      (`requester`, F7). The reviewer Task of a review that stopped waiting on it (the run left
 *      `verifying`) is terminated after the commit, whatever the run's status. Leaving
 *      `verifying` supersedes the round's pending checks (`moves.ts`), so a paused, held or
 *      cancelled run observes nothing, and a resume verifies in a new round. The goal's budget
 *      binds a reviewer, a Worker of the goal (`review.ts`): none starts past the wall clock (the
 *      run pauses `budget_exhausted`, as in phase D) or while the evaluation seal pauses the
 *      requester's agents (`needs_decision`, as in phase D); too few tokens left settle the review
 *      `unavailable` (`no_budget`); and one held back by the requester's concurrency quota or a
 *      reviewed step's container still exiting is tried again no later than the wall clock's end.
 *      Nothing else is checked against the budget while verifying: an observation is bounded by
 *      its own attempts and duration, and waiting for the requester spends nothing.
 *
 *   P. **Planning** (running, paused or verifying; S11 GO9a, `planner.ts`). Last: a planning round
 *      the run is no longer paused for is abandoned — its Task terminated after the commit, like
 *      the Task of every round no longer running — and one whose Task ended is settled (a plan
 *      that passes every check of a person's revision becomes the planner's `proposed` revision).
 *      Then, for a run paused `needs_decision` whose requester gave the planner leave when they
 *      confirmed it, a round opens for the latest failed step the platform does not retry on its
 *      own, once per failed attempt; its planner Task is started after the commit. The requester's
 *      concurrency quota only delays it: a paused run is due again then.
 *
 * A paused GoalRun keeps its first reason (the guard refuses changing it while paused); a further
 * cause is in the audit log (`goal_run.pause_noted`, once per pause for each reason and detail),
 * not on the row. The advance ends by writing `next_tick_at`: the earliest retry, quota retry,
 * blocked-retry re-check or wall-clock deadline while running, the planner's quota retry while
 * paused, otherwise `null` — then only an event (`TaskUpdated`, `ActionRequestUpdated`), the reconcile scan or a
 * person moves the run. Attempts are started (`startStepAttemptTask`: the WorkerRun spawned, the
 * Task `running`) after the transaction commits, so the Worker's Handle is committed before its
 * container uses it; a kernel that dies in between leaves a `queued` Task that the reaper fails
 * `spawn_lost`, which comes back here as a transient failure.
 *
 * Every transition goes through the shared transition tables and `transition-log.ts` (audit row +
 * `GoalRunUpdated` / `StepRunUpdated`), with the requester as actor and `by: 'advancer'` in the
 * payload. Times are the database's `now()` — the transaction's start — so a backoff measured from
 * `step_runs.updated_at` never mixes two clocks.
 */

/** What a `failed` acceptance check saw, and why it was not met — for a pause's detail (the
 *  evidence is on the row). An absence check (S11 「门确认不存在」 B) found the thing still there. */
function unmetEvidence(check: AcceptanceCheckRow): string {
  if (check.kind === 'fact_predicate') return 'the Fact it saw did not satisfy the predicate';
  if (check.kind === 'observe_absent') {
    return `its observation found the thing still there (${TARGET_STILL_PRESENT}): the gate answered with it, not that it does not exist`;
  }
  return 'its observation did not satisfy the predicate';
}

/** A pause's detail for an `unavailable` absence check that had no baseline seeing the thing (S11
 *  「门确认不存在」 B-c, I-AB1) — not a check the gate refused. `null` for any other check. */
function neverSeenPresent(check: AcceptanceCheckRow): string | null {
  return check.kind === 'observe_absent' && check.lastError === NEVER_SEEN_PRESENT
    ? `acceptance check ${check.checkKey}: the platform has no look with this call that saw the thing there (${NEVER_SEEN_PRESENT}), so its absence now does not show this goal removed it`
    : null;
}

/** A pause's detail for an absence check whose baseline did not see the thing (S11 「门确认不存在」
 *  B-c, before phase D). `afterWork`: a step of the run had started before this look — the plan
 *  changed the check after the work began — so an earlier step may have removed the thing. */
function unseenBaseline(
  check: AbsenceBaselineCheck,
  baseline: AbsenceBaselineRow,
  afterWork: boolean,
): string {
  const named = `acceptance check ${check.checkKey}${check.stepKey !== null ? ` of step ${check.stepKey}` : ''}`;
  if (baseline.status === 'never_seen_present') {
    return afterWork
      ? `${named}: the platform first looked after the goal's steps had started (the plan changed the check) and the gate answered that the thing is not there (${NEVER_SEEN_PRESENT}) — an earlier step may have removed it, or the params name something else; either way the check could never show this goal removed it`
      : `${named}: before the goal's work the gate already answered that the thing is not there (${NEVER_SEEN_PRESENT}), so the check could never show this goal removed it`;
  }
  if (baseline.lastError === PRESENCE_NOT_CONFIRMED) {
    // Legacy 507: the gate answered, with data that does not show the thing.
    return `${named}: before the goal's work ${afterWork ? 'went on' : 'started'} the gate answered with data that does not show the thing there (${PRESENCE_NOT_CONFIRMED}: an empty result, or not the shape the Operation's result mapping declares) — the params may name nothing, so the check could never show this goal removed it`;
  }
  return `${named}: the platform could not look before the goal's work ${afterWork ? 'went on' : 'started'} (${baseline.lastError ?? 'no reason recorded'})`;
}

/** RS2: a pause's detail for a check that was not made because its baseline is not as it expects
 *  (I-BL1, I-BL2) — a revision or an earlier release let the run get this far. `null` for any other
 *  check. */
function noMatchingBaseline(check: AcceptanceCheckRow): string | null {
  return check.lastError === NO_MATCHING_BASELINE
    ? `acceptance check ${check.checkKey}: what the platform saw before the goal's work is not what the check expects, or it did not look (${NO_MATCHING_BASELINE}), so the check could not show what this goal did`
    : null;
}

/** RS2: a pause's detail for one of the goal's own checks whose baseline is not as it expects
 *  (before phase D). */
function unexpectedBaseline({ check, baseline, verdict }: JudgedCheckBaseline): string {
  const named = `acceptance check ${check.checkKey}`;
  const afterWork = baseline.afterStepsStarted === true;
  if (verdict === 'not_seen') {
    return baseline.lastError === FACT_NOT_ADMISSIBLE
      ? `${named}: before the goal's work ${afterWork ? 'went on' : 'started'} the graph held a Fact that satisfies it, but not one it may rest on (${FACT_NOT_ADMISSIBLE}: recorded by the requester's own source or by this goal, or not observed), so the platform cannot tell whether it held`
      : `${named}: the platform could not look before the goal's work ${afterWork ? 'went on' : 'started'} (${baseline.lastError ?? 'no reason recorded'})`;
  }
  const when = afterWork
    ? "the platform first looked after the goal's steps had started (the plan changed the check)"
    : "the platform looked before the goal's work";
  if (check.intent === 'change') {
    return `${named}: ${when} and it held already${afterWork ? ' — an earlier step may have made it so' : ''}; it expects a change, so holding later would not show this goal made it`;
  }
  return `${named}: ${when} and it did not hold${baseline.lastError ? ` (${baseline.lastError})` : ''}; it says intent "hold", so it has to hold before the work as well as after it`;
}

/** A pause's detail for an `unavailable` fact check that saw no Fact it may rest on — told apart
 *  from a check that could not be made, since what is missing is an observation from outside the
 *  goal (GO6's console offers its own next step for it). `null` for any other check. */
function noFactSeen(check: AcceptanceCheckRow): string | null {
  return check.kind === 'fact_predicate' && check.lastError === FACT_NOT_OBSERVED
    ? `acceptance check ${check.checkKey}: saw no Fact it may rest on (${FACT_NOT_OBSERVED}) — none confirmed since the round opened by a collector, or by a gate this goal did not drive`
    : null;
}

/** Delay before attempt `attempts + 1` of a step whose attempt `attempts` failed transiently:
 *  30 s, doubling, at most 10 minutes. */
export function defaultRetryBackoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 10 * 60 * 1000);
}

/** How long a step refused by the requester's concurrency quota waits before the next try. */
export const DEFAULT_QUOTA_RETRY_MS = 30_000;

/** When a retry held back by a request still in flight is looked at again. The request's
 *  `ActionRequestUpdated` normally wakes the run first; this bounds a lost wake to one reconcile
 *  period (S12) instead of the wall-clock deadline — the reconcile scan does not look for it. */
export const DEFAULT_BLOCKED_RETRY_RECHECK_MS = 60 * 1000;

/** S11 GO14: when a step that reads the files of a step whose container is still exiting (seconds
 *  after its result) is looked at again. */
export const DEFAULT_STEP_FILES_RECHECK_MS = 5 * 1000;

export interface GoalAdvancerOptions extends CancellingOptions {
  readonly retryBackoffMs?: (attempts: number) => number;
  readonly quotaRetryMs?: number;
  readonly blockedRetryRecheckMs?: number;
  /** S11 GO14: when a step whose upstream container has not exited yet is looked at again. */
  readonly stepFilesRecheckMs?: number;
  /** Failed advances in a row after which a running run pauses for a person (legacy 356;
   *  `advancer.ts` `DEFAULT_MAX_CONSECUTIVE_ADVANCE_FAILURES`). */
  readonly maxConsecutiveAdvanceFailures?: number;
}

export interface GoalAdvanceDeps {
  readonly pool: PoolLike;
  /** Spawns the attempts' WorkerRuns after the advance commits. */
  readonly taskRuntime: TaskRuntimeDeps;
  readonly options?: GoalAdvancerOptions;
  /** Called when starting an attempt after the commit fails other than by a spawn failure (which
   *  `startStepAttemptTask` turns into a failed Task itself), or when terminating a cancelled
   *  run's Task fails (the next advance tries again). */
  readonly onStartError?: (error: unknown) => void;
  /** S11 GO8a: the llm-proxy catalog a step's WorkerSpec model is checked against when an attempt
   *  starts (`createStepAttemptTask`'s `modelCatalog`). Absent: not checked. */
  readonly modelCatalog?: () => Promise<ReadonlySet<string>>;
  /** S11 GO9a: the goal planner's template (`planner.ts`); default `ontology/goal-planner.yaml`. */
  readonly plannerTemplate?: () => Promise<PlannerTemplate>;
  /** S11 GO18: the goal reviewer's template (`review.ts`); default `ontology/goal-reviewer.yaml`. */
  readonly reviewerTemplate?: () => Promise<PlannerTemplate>;
}

export interface GoalAdvanceTarget {
  readonly workspaceId: string;
  readonly goalRunId: string;
  /** The GoalRun's requester (`on_behalf_of`): the advance runs in their workspace context and
   *  acts with their authority. */
  readonly requesterId: string;
}

export interface GoalAdvanceOutcome {
  /** The GoalRun's status after the advance — `null` when it does not exist. */
  readonly status: GoalRunStatus | null;
  /** The attempt Tasks this advance created (started after the commit). */
  readonly startedTaskIds: readonly string[];
  /** A cancelling run's Tasks this advance terminates after the commit. */
  readonly terminatedTaskIds: readonly string[];
  /** S11 GO9a: the planner Task of the planning round this advance opened (started after the
   *  commit), if it opened one. */
  readonly planningTaskId?: string;
  /** S11 GO18: the reviewer Tasks this advance created (started after the commit), if any. */
  readonly reviewTaskIds?: readonly string[];
  readonly nextTickAt: Date | null;
}

/** What one advance's transaction decided, and the work it leaves for after the commit. */
interface AdvanceResult {
  readonly outcome: GoalAdvanceOutcome;
  readonly attempts: readonly PreparedStepAttempt[];
  /** Legacy 1074 (sites 3, 5): the Tasks whose directories the worker-supervisor is to be asked
   *  about after the commit, for the advance after it (`step-files.ts`). */
  readonly stepFilesAsks: readonly string[];
}

/** Legacy 1074 (sites 3, 5): the advances {@link advanceGoalRun} runs in a row at most — one that
 *  notes what to ask the worker-supervisor, one that reads the answers, and one more for Tasks
 *  that changed in between. */
export const STEP_FILES_ADVANCES = 3;

const FINISHED_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
]);
const DONE_STEP_STATUSES: ReadonlySet<StepRunStatus> = new Set(['succeeded', 'skipped']);
/** Steps that move on without a person: started, or about to be (phase E). */
const MOVING_STEP_STATUSES: ReadonlySet<StepRunStatus> = new Set(['ready', 'running', 'waiting']);

/** What a finished attempt means for its step once none of its requests holds it (§4.7). */
export type AttemptVerdict =
  | { readonly kind: 'succeed' }
  | {
      readonly kind: 'fail';
      readonly category: StepRunFailureCategory;
      /** Why the GoalRun pauses — `null` for a transient failure under the advancer's own retry. */
      readonly pause: GoalRunPauseReason | null;
    };

function failVerdict(category: StepRunFailureCategory): AttemptVerdict {
  return {
    kind: 'fail',
    category,
    pause:
      category === 'transient'
        ? null
        : category === 'authority_lost'
          ? 'authority_lost'
          : 'needs_decision',
  };
}

/**
 * The verdict on a finished attempt Task (`completed` / `failed` / `cancelled`) whose requests no
 * longer hold the step (`effect` is not `wait`):
 *
 * | Task | requests | verdict |
 * |---|---|---|
 * | completed | clear | succeed (then the step's acceptance, GO4b; `report_task_result` already held the output to the step's schema, GO5d-1) |
 * | completed | `fail(c)` | failed `c` — a refused request needs a person; a request that never reached its gate is transient |
 * | failed | `fail(action_refused)` or `fail(outcome_unknown)` | failed with that category — a person decides, whatever became of the Task (GO3c: an action found to have had no effect is never retried on its own) |
 * | failed `no_result` | otherwise | failed `contract_violation` — the step's first such attempt is reworked once (§4.7, legacy 358: phase B, no pause); after that, a person |
 * | failed `budget_exhausted` | otherwise | failed `transient`, GoalRun paused `budget_exhausted` — the attempt's budget is what was left of the goal's |
 * | failed `model_refused` | otherwise | failed `transient`, GoalRun paused `model_refused` — llm-proxy refused every model call for a spent workspace budget (legacy 589); a retry would spawn a Worker for nothing until it resets or is raised |
 * | failed `evaluation_withheld` or `evaluation_paused` | otherwise | failed `transient`, GoalRun paused `needs_decision` for a person, not the goal planner's autonomous round — the evaluation seal refused the start (legacy 515); a retry is refused the same way, and each refusal of what a Worker starts with counts towards the seal's pause |
 * | failed, any other reason | otherwise | failed `transient` — spawn failed or lost, run lost, Worker crashed, timed out or terminated |
 * | cancelled | any | failed `transient`, GoalRun paused `needs_decision` — someone stopped the Task outside the goal |
 */
export function judgeFinishedAttempt(
  task: { readonly status: TaskStatus; readonly failureReason: string | null },
  effect: Exclude<StepActionEffect, { readonly kind: 'wait' }>,
  /** How many earlier attempts of the step also ended `failed / no_result`. */
  earlierWithoutResult = 0,
): AttemptVerdict {
  if (task.status === 'completed') {
    return effect.kind === 'fail' ? failVerdict(effect.failureCategory) : { kind: 'succeed' };
  }
  if (task.status === 'cancelled') {
    return { kind: 'fail', category: 'transient', pause: 'needs_decision' };
  }
  if (effect.kind === 'fail' && effect.failureCategory !== 'transient') {
    return failVerdict(effect.failureCategory);
  }
  if (task.failureReason === 'no_result') {
    return earlierWithoutResult === 0
      ? { kind: 'fail', category: 'contract_violation', pause: null }
      : failVerdict('contract_violation');
  }
  if (task.failureReason === 'budget_exhausted') {
    return { kind: 'fail', category: 'transient', pause: 'budget_exhausted' };
  }
  if (task.failureReason === 'model_refused') {
    return { kind: 'fail', category: 'transient', pause: 'model_refused' };
  }
  if (sealRefusedStart(task.failureReason)) {
    return { kind: 'fail', category: 'transient', pause: 'needs_decision' };
  }
  return failVerdict('transient');
}

/** Legacy 515: whether an attempt Task failed because the evaluation seal refused its start. */
function sealRefusedStart(
  reason: string | null,
): reason is 'evaluation_withheld' | 'evaluation_paused' {
  return reason === 'evaluation_withheld' || reason === 'evaluation_paused';
}

/** Legacy 515: the pause's detail when the evaluation seal refused an attempt's start — what a
 *  person can do about it, since retrying is refused the same way: a retry keeps the attempt's
 *  Worker version and Skills (`step-attempt.ts`), so only a revised step starts afresh. */
function sealRefusedStartDetail(
  stepKey: string,
  attempt: number,
  reason: 'evaluation_withheld' | 'evaluation_paused',
): string {
  return reason === 'evaluation_paused'
    ? `step ${stepKey}: attempt ${attempt} did not start: ${STEP_ATTEMPT_PAUSED_DETAIL} (evaluation_paused)`
    : `step ${stepKey}: attempt ${attempt} did not start: what its Worker would start with (the step's input, the Worker's system prompt, the platform's appended instructions or a Skill it mounts) carries content reserved for evaluation (evaluation_withheld), and a retry is refused the same way, since it keeps this attempt's Worker version and Skills — revise the plan so the step's input leaves it out or the step uses a Worker version without it (a workspace owner or builder publishes one); if it is in the platform's appended instructions, a platform administrator changes them in Platform settings, then retry the step; or cancel`;
}

/** A plan's step that does something, as an approval step does not. */
type WorkPlanStep = Exclude<PlanStep, { readonly kind: 'approval' }>;

/** What a retry of a step whose acceptance failed does — GO19b: an operation step's action ran, and
 *  the same request is never run twice (I-G4). */
function redoneBy(step: StepRunRow): string {
  return step.kind === 'operation'
    ? 'only its checks are made again: its action ran and is not run again unless the plan changes the step'
    : 'its work is done again';
}

/** OC-0: why the run pauses at a step with acceptance checks this version does not make; `null` when
 *  it makes them all. */
function checksNotMadeDetail(entry: PlanStep): string | null {
  const notMade = checksNotMade(entry);
  return notMade.length === 0
    ? null
    : `${notMade.join('; ')} — resume the run once the platform does, or cancel it`;
}

/** Legacy 967 stage 3 (W3-3b): the pause's detail when an attempt that continues another is not
 *  continued because its chain went round (`chainStalled`) — what was seen, what became of the
 *  attempt's result, and what a person can do. */
function stalledChainDetail(
  step: StepRunRow,
  reason: NotContinuedReason | null,
  result: 'delivered' | 'acceptance' | 'no_output',
): string {
  const seen =
    reason === 'same_unfinished'
      ? 'handed off the same unfinished items as the attempt it continues'
      : 'made no progress over the attempts of the step before it — no gate call and no observed fact they had not made';
  const taken =
    result === 'delivered'
      ? 'its result was taken as the step’s — resume to go on from it, or revise the plan to redo what is left'
      : result === 'acceptance'
        ? 'its result waits on the step’s acceptance, which runs when the goal resumes — resume, or revise the plan to redo what is left'
        : 'it left out the output its step asks for — retry the step (it starts over), revise the plan or cancel';
  return `step ${step.stepKey}: attempt ${step.attemptCount} ${seen}, so it was not continued; ${taken}`;
}

/** The pause a refused attempt start causes, or `null` for a quota that clears by itself. */
export function refusalPause(refusal: StepAttemptRefusal): GoalRunPauseReason | null {
  switch (refusal.kind) {
    case 'authority_lost':
      return 'authority_lost';
    case 'unavailable':
    case 'admission':
    case 'paused':
      return 'needs_decision';
    case 'quota':
      if (refusal.code === 'concurrency_exceeded') return null;
      if (refusal.code === 'daily_cost_exceeded' || refusal.code === 'goal_budget_exhausted') {
        return 'budget_exhausted';
      }
      return 'needs_decision';
  }
}

/** GO19b: why the platform made no request for an attempt of an operation step — the pause, and what
 *  the requester can do about it. No attempt is spent: the step stays `ready`. */
export function operationRefusalPause(
  operation: OperationPlanStep['operation'],
  refusal: GovernedRequestRefusal,
): { readonly reason: GoalRunPauseReason; readonly detail: string } {
  const gate = `gate ${operation.gatekeeperId}`;
  const named = `Operation ${operation.name} of ${gate}`;
  const needsDecision = (detail: string) => ({ reason: 'needs_decision' as const, detail });
  switch (refusal.reason) {
    case 'role':
      return {
        reason: 'authority_lost',
        detail: `the requester's role (${refusal.role}) no longer requests actions`,
      };
    case 'gate_not_granted':
      return {
        reason: 'authority_lost',
        detail: `the requester may no longer act on ${gate}`,
      };
    case 'agents_paused':
      return needsDecision(
        'the evaluation seal paused the agents acting for the requester, so the platform takes no action for them until the workspace owner releases the pause',
      );
    case 'gate_not_enabled':
      return needsDecision(
        `${gate} is not enabled in this workspace now — enable it and resume, revise the plan or cancel`,
      );
    case 'disabled_by_platform':
      return needsDecision(
        `${named} is disabled by the platform (${refusal.cutoff}) — resume once it is allowed again, revise the plan or cancel`,
      );
    case 'gatekeeper_detached':
      return needsDecision(
        `a workspace owner detached ${gate} from this workspace — resume once it is attached again and the requester was given access to it, revise the plan or cancel`,
      );
    case 'unknown_operation':
      return needsDecision(
        `${named} has no published definition now${refusal.operationStatus === 'deprecated' ? ' (it is deprecated)' : ''} — revise the plan or cancel`,
      );
    case 'not_execute_class':
      return needsDecision(
        `${named} only reads now, so it is not an action a step takes — revise the plan or cancel`,
      );
    case 'definition_changed':
      return needsDecision(
        `the published definition of ${named} is not the one the plan was confirmed with (I-G13) — revise the step to take the definition published now, or cancel`,
      );
    case 'redacted_params':
      return needsDecision(
        `${refusal.count} of its params hold a value that was redacted as a suspected credential (${refusal.paths.join(', ')}), which the gate would take for the value itself — revise the plan or cancel`,
      );
  }
}

/**
 * One advance — see the module doc comment. Legacy 1074 (sites 3, 5; docs/kernel-transactions.md
 * §3): an advance that needs the worker-supervisor's word on steps' files notes the question and
 * commits; it is asked here, with nothing locked, and the advance runs again with the answers
 * ({@link STEP_FILES_ADVANCES} at most). An answer that cannot be had throws, as the question
 * inside the advance did — but what the advance did before it stays.
 */
export async function advanceGoalRun(
  deps: GoalAdvanceDeps,
  target: GoalAdvanceTarget,
): Promise<GoalAdvanceOutcome> {
  let answers: StepFilesAnswers = new Map();
  let merged: GoalAdvanceOutcome | null = null;
  for (let advances = 1; ; advances += 1) {
    const { outcome, attempts, stepFilesAsks } = await advanceInTransaction(deps, target, answers);
    for (const attempt of attempts) {
      try {
        await startStepAttemptTask(deps.taskRuntime, target.workspaceId, attempt);
      } catch (err) {
        deps.onStartError?.(err);
      }
    }
    for (const taskId of outcome.terminatedTaskIds) {
      try {
        await terminateTaskWith(deps.taskRuntime, target.workspaceId, target.requesterId, taskId);
      } catch (err) {
        deps.onStartError?.(err);
      }
    }
    merged = merged === null ? outcome : mergedOutcome(merged, outcome);
    if (stepFilesAsks.length === 0) return merged;
    if (advances >= STEP_FILES_ADVANCES) {
      throw new Error(
        `the steps' files changed each time the worker-supervisor was asked about them (${advances} advances in a row); the next advance asks again`,
      );
    }
    const asked = await askStepFiles(
      guardExternalPort(deps.taskRuntime.supervisorClient, 'worker-supervisor'),
      target.workspaceId,
      target.goalRunId,
      stepFilesAsks,
    );
    answers = new Map([...answers, ...asked]);
  }
}

/** Two advances in a row as one: what both started and stopped, and where the last left the run. */
function mergedOutcome(first: GoalAdvanceOutcome, then: GoalAdvanceOutcome): GoalAdvanceOutcome {
  const planningTaskId = then.planningTaskId ?? first.planningTaskId;
  const reviewTaskIds = [...(first.reviewTaskIds ?? []), ...(then.reviewTaskIds ?? [])];
  return {
    status: then.status,
    startedTaskIds: [...first.startedTaskIds, ...then.startedTaskIds],
    terminatedTaskIds: [...new Set([...first.terminatedTaskIds, ...then.terminatedTaskIds])],
    ...(planningTaskId !== undefined ? { planningTaskId } : {}),
    ...(reviewTaskIds.length > 0 ? { reviewTaskIds } : {}),
    nextTickAt: then.nextTickAt,
  };
}

/** One advance's transaction: the run locked, its phases, what to do after the commit. */
async function advanceInTransaction(
  deps: GoalAdvanceDeps,
  target: GoalAdvanceTarget,
  stepFilesAnswers: StepFilesAnswers,
): Promise<AdvanceResult> {
  return withWorkspace<AdvanceResult>(
    deps.pool,
    { workspaceId: target.workspaceId, principalId: target.requesterId },
    async (client) => {
      // GO19b: the requester's authority first, as everywhere (governance/0043), and on every
      // advance: an operation step's request is made on it, under this run's row. A disable or a
      // change of role waits for this transaction or is seen by it, never falls in between.
      await lockIssuingAuthority(client, target.workspaceId, target.requesterId);
      const goal = await lockGoalRun(client, target.workspaceId, target.goalRunId);
      if (!goal) {
        return {
          outcome: { status: null, startedTaskIds: [], terminatedTaskIds: [], nextTickAt: null },
          attempts: [],
          stepFilesAsks: [],
        };
      }
      const now = await databaseNow(client);
      if (goal.status === 'cancelling') {
        await clearAdvanceFailures(client, goal);
        const cancelling = await advanceCancellingGoalRun(client, goal, now, deps.options ?? {});
        await writeNextTick(client, goal, cancelling.nextTickAt);
        return {
          outcome: { ...cancelling, startedTaskIds: [] },
          attempts: [],
          stepFilesAsks: [],
        };
      }
      if (goal.status !== 'running' && goal.status !== 'paused' && goal.status !== 'verifying') {
        if (goal.nextTickAt !== null) await writeNextTick(client, goal, null);
        return {
          outcome: {
            status: goal.status,
            startedTaskIds: [],
            terminatedTaskIds: [],
            nextTickAt: null,
          },
          attempts: [],
          stepFilesAsks: [],
        };
      }
      const advance = new Advance(client, goal, now, deps.options ?? {}, {
        // GO14: the worker-supervisor the attempts spawn on is the one asked about their files.
        stepFiles: deps.taskRuntime.supervisorClient,
        stepFilesAnswers,
        ...(deps.modelCatalog ? { modelCatalog: deps.modelCatalog } : {}),
        ...(deps.plannerTemplate ? { plannerTemplate: deps.plannerTemplate } : {}),
        ...(deps.reviewerTemplate ? { reviewerTemplate: deps.reviewerTemplate } : {}),
      });
      const result = await advance.run();
      // Legacy 356: an advance that commits ends the run's failure streak — one that leaves a
      // question for the worker-supervisor (legacy 1074) only once the advance after the answer
      // commits, so a supervisor that cannot answer is counted as before.
      if (result.stepFilesAsks.length === 0) await clearAdvanceFailures(client, goal);
      return result;
    },
  );
}

async function databaseNow(client: PoolClient): Promise<Date> {
  const result = await client.query<{ now: Date }>('select now() as now');
  const now = result.rows[0]?.now;
  if (!now) throw new Error('advanceGoalRun: select now() returned no row');
  return now;
}

/** Legacy 356: an advance that commits ends the run's streak of failed ones (`advance_failures`,
 *  goal/0004). Written in the advance's transaction, so an advance that throws keeps the streak —
 *  the advancer counts it (`advancer.ts`). Scheduling-like: no `updated_at`, no event. */
async function clearAdvanceFailures(client: PoolClient, goal: GoalRunRow): Promise<void> {
  if (goal.advanceFailures === 0) return;
  await client.query(
    'update goal_runs set advance_failures = 0 where workspace_id = $1 and id = $2',
    [goal.workspaceId, goal.id],
  );
}

async function writeNextTick(client: PoolClient, goal: GoalRunRow, at: Date | null): Promise<void> {
  // Scheduling only: `updated_at` stays the time of the run's last transition.
  await client.query('update goal_runs set next_tick_at = $3 where workspace_id = $1 and id = $2', [
    goal.workspaceId,
    goal.id,
    at,
  ]);
}

class Advance {
  private readonly client: PoolClient;
  private readonly goal: GoalRunRow;
  private readonly now: Date;
  private readonly retryBackoffMs: (attempts: number) => number;
  private readonly quotaRetryMs: number;
  private readonly blockedRetryRecheckMs: number;
  private status: GoalRunStatus;
  private readonly timers: number[] = [];
  private readonly started: PreparedStepAttempt[] = [];
  private readonly terminated: string[] = [];
  private readonly revisions = new Map<number, PlanRevisionRow | null>();
  /** The run's live Tasks as the advance began. Only phase D creates Tasks, after its last read. */
  private liveTasks: readonly LiveGoalTask[] = [];
  private readonly modelCatalog: (() => Promise<ReadonlySet<string>>) | undefined;
  private readonly plannerTemplate: (() => Promise<PlannerTemplate>) | undefined;
  private readonly reviewerTemplate: (() => Promise<PlannerTemplate>) | undefined;
  private readonly stepFiles: StepFilesPort | undefined;
  private readonly stepFilesRecheckMs: number;
  /** Legacy 1074 (sites 3, 5): what the worker-supervisor answered before this advance, and what
   *  it is to be asked once this one commits. */
  private readonly stepFilesAnswers: StepFilesAnswers;
  private readonly stepFilesAsks = new Set<string>();
  /** S11 GO18: the reviewer Tasks phase V created, started after the commit. */
  private readonly reviews: PreparedStepAttempt[] = [];
  /** S11 GO18: when a review phase V held back is tried again (epoch ms), or `null`. */
  private reviewRetryAt: number | null = null;
  /** The run's pause reason as the advance leaves it: its own, or one this advance paused it for. */
  private pauseReason: GoalRunPauseReason | null;
  /** S11 GO9a: the planner Task phase P created, started after the commit. */
  private planning: PreparedStepAttempt | null = null;
  /** S11 GO9b: the requester's planner leave, read once (it never changes after confirming). */
  private plannerMode: GoalPlannerMode | null | undefined;

  constructor(
    client: PoolClient,
    goal: GoalRunRow,
    now: Date,
    options: GoalAdvancerOptions,
    sources: {
      readonly modelCatalog?: () => Promise<ReadonlySet<string>>;
      readonly plannerTemplate?: () => Promise<PlannerTemplate>;
      readonly reviewerTemplate?: () => Promise<PlannerTemplate>;
      readonly stepFiles?: StepFilesPort;
      readonly stepFilesAnswers?: StepFilesAnswers;
    } = {},
  ) {
    this.client = client;
    this.modelCatalog = sources.modelCatalog;
    this.plannerTemplate = sources.plannerTemplate;
    this.reviewerTemplate = sources.reviewerTemplate;
    // Legacy 1074: checked where it enters (substrate/tx-external-call), fakes included.
    this.stepFiles = sources.stepFiles && guardExternalPort(sources.stepFiles, 'worker-supervisor');
    this.stepFilesRecheckMs = options.stepFilesRecheckMs ?? DEFAULT_STEP_FILES_RECHECK_MS;
    this.stepFilesAnswers = sources.stepFilesAnswers ?? new Map();
    this.goal = goal;
    this.now = now;
    this.retryBackoffMs = options.retryBackoffMs ?? defaultRetryBackoffMs;
    this.quotaRetryMs = options.quotaRetryMs ?? DEFAULT_QUOTA_RETRY_MS;
    this.blockedRetryRecheckMs = options.blockedRetryRecheckMs ?? DEFAULT_BLOCKED_RETRY_RECHECK_MS;
    this.status = goal.status;
    this.pauseReason = goal.pauseReason;
  }

  private get ws(): string {
    return this.goal.workspaceId;
  }

  private get requester(): string {
    return this.goal.onBehalfOf;
  }

  /** `confirmed_at` + the wall-clock budget (I-G6). A running or paused run is confirmed (CHECK). */
  private get deadline(): number {
    const confirmed = this.goal.confirmedAt ?? this.goal.createdAt;
    return confirmed.getTime() + this.goal.budget.maxWallClockSeconds * 1000;
  }

  async run(): Promise<AdvanceResult> {
    if (this.status === 'verifying') {
      await this.verify(false);
    } else {
      const steps = await this.lockSteps();
      this.liveTasks = await listGoalRunLiveTaskSteps(this.client, this.ws, this.goal.id);
      await this.stopSupersededWork(steps);
      for (const step of steps) {
        if (step.status === 'running' || step.status === 'waiting') await this.recordAttempt(step);
      }
      if (this.status === 'running') {
        for (const step of await this.lockSteps()) {
          if (this.status !== 'running') break;
          if (step.status !== 'failed') continue;
          if (step.failureCategory === 'transient') await this.retryStep(step, false);
          else if (await this.reworkDue(step)) await this.retryStep(step, true);
        }
      }
      await this.unblockSteps(await this.lockSteps());
      if (this.status === 'running' && (await this.baselinesHold(await this.lockSteps()))) {
        await this.startSteps(await this.lockSteps());
      }
      if (this.status === 'running') await this.pauseIfStuck(await this.lockSteps());
    }
    const planning = await this.planningPhase();
    if (planning.pause !== null) await this.pause(planning.pause.reason, planning.pause.detail);
    if (this.status === 'running') {
      // GO9b: a revision the platform adopted is worked on at once; a planner held back by the
      // requester's concurrency quota is tried again when it may start.
      if (planning.due) this.timers.push(this.now.getTime());
      if (planning.retryAt !== null) this.timers.push(planning.retryAt);
    }
    // GO18: a reviewer Task whose review no longer waits on it — the run left `verifying` — is
    // stopped, whatever the run's status now.
    for (const taskId of await reviewTasksToStop(this.client, this.ws, this.goal.id)) {
      if (!this.terminated.includes(taskId)) this.terminated.push(taskId);
    }

    const waits = [
      ...(planning.retryAt !== null ? [planning.retryAt] : []),
      ...(this.status === 'verifying' && this.reviewRetryAt !== null ? [this.reviewRetryAt] : []),
    ];
    const nextTickAt =
      this.status === 'running'
        ? new Date(Math.min(this.deadline, ...this.timers))
        : waits.length > 0
          ? new Date(Math.min(...waits))
          : null;
    // Legacy 1074 (sites 3, 5): questions for the worker-supervisor matter while the run still
    // starts steps or reviewers. An advance that leaves some does not write the run's next tick:
    // the advance after the answers does, and if they never come the claim's lease (`advancer.ts`)
    // brings the run back, as when the question failed inside the advance.
    const stepFilesAsks =
      this.status === 'running' || this.status === 'verifying' ? [...this.stepFilesAsks] : [];
    if (stepFilesAsks.length === 0) await writeNextTick(this.client, this.goal, nextTickAt);
    return {
      outcome: {
        status: this.status,
        startedTaskIds: this.started.map((attempt) => attempt.task.id),
        terminatedTaskIds: this.terminated,
        ...(this.planning ? { planningTaskId: this.planning.task.id } : {}),
        ...(this.reviews.length > 0
          ? { reviewTaskIds: this.reviews.map((review) => review.task.id) }
          : {}),
        nextTickAt,
      },
      attempts: [...this.started, ...this.reviews, ...(this.planning ? [this.planning] : [])],
      stepFilesAsks,
    };
  }

  // ----- P ------------------------------------------------------------------------------------

  /** S11 GO9a, phase P (`planner.ts`): the run's planning rounds, after every other phase — a
   *  round the run left is abandoned, a finished one settled, a new one opened for a run paused on
   *  a step only a person (or a plan change) resolves, or (GO9b) for a running run under the
   *  requester's `apply_minor` leave whose failure the advance left to the planner. Returns when
   *  the requester's concurrency quota may let the planner start (epoch ms), why the run pauses
   *  now and whether the platform adopted a revision. */
  private async planningPhase(): Promise<{
    readonly retryAt: number | null;
    readonly pause: PlanningPause | null;
    readonly due: boolean;
  }> {
    if (this.status !== 'running' && this.status !== 'paused' && this.status !== 'verifying') {
      return { retryAt: null, pause: null, due: false };
    }
    const phase = await runPlanningPhase({
      client: this.client,
      goal: this.goal,
      status: this.status,
      pauseReason: this.status === 'paused' ? this.pauseReason : null,
      steps: await this.lockSteps(),
      now: this.now,
      quotaRetryMs: this.quotaRetryMs,
      entry: (step) => this.entry(step),
      inCurrentPlan: (step) => this.inCurrentPlan(step),
      ...(this.plannerTemplate ? { plannerTemplate: this.plannerTemplate } : {}),
    });
    this.terminated.push(...phase.terminate.filter((id) => !this.terminated.includes(id)));
    this.planning = phase.start;
    return { retryAt: phase.retryAt, pause: phase.pause, due: phase.due };
  }

  /** S11 GO9b: the requester's planner leave. */
  private async plannerLeave(): Promise<GoalPlannerMode | null> {
    if (this.plannerMode === undefined) {
      this.plannerMode = await readGoalPlannerMode(this.client, this.ws, this.goal.id);
    }
    return this.plannerMode;
  }

  /** S11 GO9b — see the module comment: under the requester's `apply_minor` leave, a running
   *  run leaves `step`'s failure (the step already `failed`) to the goal planner instead of
   *  pausing — the failure is one the planner may take now (`planner.ts` `autonomousPlanning`). */
  private async deferToPlanner(step: StepRunRow): Promise<boolean> {
    if (this.status !== 'running' || (await this.plannerLeave()) !== 'apply_minor') return false;
    const entry = await this.entry(step);
    if (!entry || !(await this.inCurrentPlan(step))) return false;
    return (await autonomousPlanning(this.client, this.ws, step, entry)) !== null;
  }

  /** S11 GO9b: no new attempt starts while the planner takes a failure of the run — its round
   *  runs, or phase P is to open it. */
  private async planningHolds(steps: readonly StepRunRow[]): Promise<boolean> {
    if ((await this.plannerLeave()) !== 'apply_minor') return false;
    if (await autonomousRoundRuns(this.client, this.ws, this.goal.id)) return true;
    for (const step of steps) {
      if (step.status !== 'failed' || step.supersededInRevision !== null) continue;
      const entry = await this.entry(step);
      if (!entry || !(await this.inCurrentPlan(step))) continue;
      if ((await autonomousPlanning(this.client, this.ws, step, entry)) === 'open') return true;
    }
    return false;
  }

  /** Every StepRun of the run, superseded ones included, locked after the GoalRun row (lock order:
   *  GoalRun, then its StepRuns), in creation order. Read again between phases: a phase moves rows
   *  the next one judges. */
  private async lockSteps(): Promise<readonly StepRunRow[]> {
    return lockStepRuns(this.client, this.ws, this.goal.id);
  }

  private async revision(revision: number): Promise<PlanRevisionRow | null> {
    if (!this.revisions.has(revision)) {
      this.revisions.set(
        revision,
        await getPlanRevision(this.client, this.ws, this.goal.id, revision),
      );
    }
    return this.revisions.get(revision) ?? null;
  }

  private async plan(revision: number): Promise<unknown> {
    return (await this.revision(revision))?.plan ?? null;
  }

  /** The step's Tasks that have not ended — its attempt and nested child Tasks. */
  private liveTasksOf(step: StepRunRow): readonly string[] {
    return this.liveTasks.filter((task) => task.stepRunId === step.id).map((task) => task.taskId);
  }

  /** The step's definition: its entry in the revision that introduced it. */
  private async entry(step: StepRunRow): Promise<PlanStep | null> {
    return planStep(await this.plan(step.introducedInRevision), step.stepKey);
  }

  /** {@link entry} of a step that does something — a Worker's, or an operation (GO19b); otherwise
   *  `null`, and the run pauses for a person. */
  private async workEntry(step: StepRunRow): Promise<WorkPlanStep | null> {
    const entry = await this.entry(step);
    if (entry && entry.kind !== 'approval') return entry;
    await this.pause('needs_decision', `step ${step.stepKey}: its plan entry is unreadable`);
    return null;
  }

  /** {@link workEntry} of a step a Worker runs. */
  private async workerEntry(step: StepRunRow): Promise<WorkerPlanStep | null> {
    const entry = await this.entry(step);
    if (entry && isWorkerPlanStep(entry)) return entry;
    await this.pause('needs_decision', `step ${step.stepKey}: its plan entry is unreadable`);
    return null;
  }

  /** The acceptance checks `entry` declares, when this version makes each of them; otherwise `null`,
   *  and the run pauses for a person (OC-0). */
  private async checksToMake(entry: WorkPlanStep): Promise<readonly StepAcceptanceCheck[] | null> {
    const notMade = checksNotMadeDetail(entry);
    if (notMade === null) return (entry.acceptance ?? []).filter(isStepCheckMade);
    await this.pause('needs_decision', notMade);
    return null;
  }

  /** Whether the step is still part of the current plan, unchanged (I-G2). */
  private async inCurrentPlan(step: StepRunRow): Promise<boolean> {
    const current = this.goal.currentRevision;
    if (current === null || step.supersededInRevision !== null) return false;
    return samePlanEntry(
      await this.plan(step.introducedInRevision),
      await this.plan(current),
      step.stepKey,
    );
  }

  // ----- 0 ------------------------------------------------------------------------------------

  /** The live Tasks of superseded steps, unless the superseding revision let the step finish, go
   *  to the advancer to terminate after the commit (terminating an ended Task is a no-op, so a
   *  Task that ends meanwhile is harmless). */
  private async stopSupersededWork(steps: readonly StepRunRow[]): Promise<void> {
    for (const step of steps) {
      if (step.status !== 'superseded' || step.supersededInRevision === null) continue;
      const tasks = this.liveTasksOf(step);
      if (tasks.length === 0) continue;
      const removal = (await this.revision(step.supersededInRevision))?.removals[step.stepKey];
      if (removal?.mode === 'let_finish') continue;
      this.terminated.push(...tasks);
    }
  }

  // ----- A ------------------------------------------------------------------------------------

  /**
   * GO19a: an approval step — see the module comment, phase A. The person's decision moves the step
   * in the transaction that records it, so what is left to do here is the time running out; a
   * request found decided with its step still waiting is a broken row, and a person's to look at.
   */
  private async settleApproval(step: StepRunRow): Promise<void> {
    const approval = await readStepApproval(this.client, this.ws, step.id, step.attemptCount);
    if (step.status !== 'waiting' || approval?.status !== 'pending') {
      await this.pause(
        'needs_decision',
        `step ${step.stepKey}: is ${step.status} and its request is ${approval?.status ?? 'missing'} (I-G15)`,
      );
      return;
    }
    const due = approval.expiresAt.getTime();
    if (due > this.now.getTime()) {
      this.timers.push(due);
      return;
    }
    await expireStepApproval(this.client, approval, this.requester);
    await this.moveStep(step, 'fail', {
      failureCategory: 'not_approved',
      audit: { attempt: step.attemptCount, stepApprovalId: approval.id, stepApproval: 'expired' },
    });
    await this.pause(
      'needs_decision',
      `step ${step.stepKey}: nobody decided it in time — resume retrying the step to ask again, revise the plan or cancel`,
    );
  }

  private async recordAttempt(step: StepRunRow): Promise<void> {
    if (step.kind === 'approval') {
      await this.settleApproval(step);
      return;
    }
    // GO4b: the attempt's work was judged done when the step started waiting on its acceptance.
    if (
      step.status === 'waiting' &&
      (step.waitingReason === 'acceptance' || step.waitingReason === 'acceptance_unavailable')
    ) {
      await this.verifyStep(step);
      return;
    }
    if (step.kind === 'operation') {
      await this.settleOperation(step);
      return;
    }
    const task = await readStepAttemptTask(this.client, this.ws, step.id, step.attemptCount);
    if (!task) {
      await this.pause(
        'needs_decision',
        `step ${step.stepKey}: attempt ${step.attemptCount} has no Task (I-G1)`,
      );
      return;
    }
    if (!FINISHED_TASK_STATUSES.has(task.status)) return;
    // A nested child Task of the attempt still runs, and may still raise requests the step owns:
    // judged once it ends (its `TaskUpdated` wakes the run).
    if (this.liveTasksOf(step).length > 0) return;
    // I-G2: a step out of the current plan is not judged — its attempt's result stays on its Task
    // and moves nothing (review #493 on #619). A revision supersedes such a step first (GO3b), so
    // this is the backstop.
    if (!(await this.inCurrentPlan(step))) {
      await this.pause('needs_decision', `step ${step.stepKey}: no longer in the current plan`);
      return;
    }
    // GO3c: a request of the step's identity (I-G4) that an earlier attempt raised and this one
    // repeated was replayed to it, and is not among `runs`' requests — only one that ran (or was
    // found to have) can be: while one is in flight or its outcome is open, no new attempt starts
    // (phase B, `control.ts`). So it changes no verdict here.
    const runs = await listTaskWorkerRunTree(this.client, this.ws, task.id);
    const outcomes = await listStepActionOutcomes(this.client, this.ws, step.id, {
      raisedBy: runs,
    });
    const effect = stepActionEffect(outcomes);
    if (effect.kind === 'wait') {
      await this.holdStep(step, effect.waitingReason, { taskId: task.id });
      if (effect.waitingReason === 'reconcile') {
        const forPerson = await this.reconcileByPlatform(step, outcomes);
        if (forPerson !== null) await this.pause('awaiting_reconcile', forPerson);
      }
      return;
    }
    const verdict = judgeFinishedAttempt(
      task,
      effect,
      task.failureReason === 'no_result'
        ? (await countStepAttemptsWithoutResult(this.client, this.ws, step.id)) - 1
        : 0,
    );
    const audit = {
      taskId: task.id,
      attempt: step.attemptCount,
      taskStatus: task.status,
      taskFailureReason: task.failureReason,
    };
    if (verdict.kind === 'succeed') {
      const entry = await this.workerEntry(step);
      if (!entry) return;
      // Legacy 967 stage 3 (W3-2): an attempt that handed off unfinished work near its budget is
      // continued by the step's next attempt; one that is not is the step's result as it is.
      const { decision: continuation, progress } = await this.continuation(step, task, entry);
      if (continuation.kind === 'wait') {
        this.timers.push(continuation.until);
        return;
      }
      // W3-3b: what an attempt that continues another did beside its chain, when it was read.
      const judged = progress !== null ? { ...audit, handoffProgress: progress } : audit;
      if (continuation.kind === 'continue') {
        await this.moveStep(step, 'continue', { continuesTaskId: task.id, audit: judged });
        return;
      }
      if (continuation.kind === 'no_output') {
        await this.failWithoutOutput(step, judged, continuation.notContinued);
        return;
      }
      const delivered =
        continuation.notContinued !== null
          ? { ...judged, handoffNotContinued: continuation.notContinued }
          : judged;
      // W3-3b: a chain that went round is the step's result as it is, and the goal waits for a
      // person before it builds on it.
      const stalled = chainStalled(continuation.notContinued);
      if ((entry.acceptance ?? []).length > 0) {
        await this.holdStep(step, 'acceptance', delivered);
        if (stalled) {
          await this.pause(
            'needs_decision',
            stalledChainDetail(step, continuation.notContinued, 'acceptance'),
          );
          return;
        }
        // A paused run observes nothing: its resume opens the round (`verifyStep`).
        if (this.status !== 'running') return;
        const checks = await this.checksToMake(entry);
        if (checks) await this.openStepRound(step, checks);
        return;
      }
      await this.moveStep(step, 'succeed', { audit: delivered });
      if (stalled) {
        await this.pause(
          'needs_decision',
          stalledChainDetail(step, continuation.notContinued, 'delivered'),
        );
      }
      return;
    }
    const failed = await this.moveStep(step, 'fail', {
      failureCategory: verdict.category,
      audit:
        verdict.category === 'contract_violation' ? { ...audit, rework: !verdict.pause } : audit,
    });
    // GO9b: a failure the goal planner takes for the requester does not pause the run — but not
    // a Task someone cancelled (that was a person's doing).
    // Legacy 515: nor a start the evaluation seal refused — content reserved for evaluation reached
    // the step, or the requester's agents are paused: a person sees it, rather than the platform
    // routing around it on its own. Under the pause the planner may still propose, as for any other
    // pause, for the requester to decide.
    const sealRefused = sealRefusedStart(task.failureReason) ? task.failureReason : null;
    if (
      verdict.pause === 'needs_decision' &&
      task.status !== 'cancelled' &&
      sealRefused === null &&
      (await this.deferToPlanner(failed))
    ) {
      return;
    }
    if (verdict.pause) {
      await this.pause(
        verdict.pause,
        verdict.category === 'contract_violation'
          ? `step ${step.stepKey}: attempt ${step.attemptCount} ended without an accepted result again (contract_violation), after the step was reworked once — retry it (the Worker is told what was refused), revise the plan or cancel`
          : sealRefused !== null
            ? sealRefusedStartDetail(step.stepKey, step.attemptCount, sealRefused)
            : `step ${step.stepKey}: attempt ${step.attemptCount} failed (${verdict.category})`,
      );
    }
  }

  /**
   * GO19b: an operation step whose attempt has started — judged by the one request that attempt
   * acts through (`action_request_id`), never by another of the step's: in flight or in doubt, the
   * step waits; it ran, the step goes on to its acceptance or succeeds; otherwise it fails — for a
   * person, unless the request never reached its gate (phase B makes a new one). See the module
   * comment, phase A.
   */
  private async settleOperation(step: StepRunRow): Promise<void> {
    const request =
      step.actionRequestId === null
        ? null
        : await readStepActionOutcome(this.client, this.ws, step.id, step.actionRequestId);
    if (!request) {
      await this.pause(
        'needs_decision',
        `step ${step.stepKey}: attempt ${step.attemptCount} has no request (I-G12)`,
      );
      return;
    }
    const audit = { attempt: step.attemptCount, actionRequestId: request.id };
    const effect = operationStepEffect(request);
    if (effect.kind === 'wait' && effect.waitingReason === 'approval') {
      await this.holdStep(step, 'approval', audit);
      return;
    }
    // I-G2, as for a Worker's attempt: a step out of the current plan is not judged.
    if (!(await this.inCurrentPlan(step))) {
      await this.pause('needs_decision', `step ${step.stepKey}: no longer in the current plan`);
      return;
    }
    if (effect.kind === 'wait') {
      await this.holdStep(step, 'reconcile', audit);
      const forPerson = await this.reconcileByPlatform(step, [request]);
      if (forPerson !== null) await this.pause('awaiting_reconcile', forPerson);
      return;
    }
    if (effect.kind === 'clear') {
      const entry = await this.workEntry(step);
      if (!entry) return;
      if ((entry.acceptance ?? []).length === 0) {
        await this.moveStep(step, 'succeed', { audit });
        return;
      }
      await this.holdStep(step, 'acceptance', audit);
      // A paused run observes nothing: its resume opens the round (`verifyStep`).
      if (this.status !== 'running') return;
      const checks = await this.checksToMake(entry);
      if (checks) await this.openStepRound(step, checks);
      return;
    }
    await this.moveStep(step, 'fail', {
      failureCategory: effect.failureCategory,
      audit: { ...audit, requestStatus: request.status, requestFailureKind: request.failureKind },
    });
    if (effect.failureCategory === 'transient') return;
    await this.pause(
      'needs_decision',
      effect.failureCategory === 'outcome_unknown'
        ? `step ${step.stepKey}: its action was found to have no effect and is not run again on its own — decide to run it again, then retry the step, revise the plan or cancel`
        : `step ${step.stepKey}: attempt ${step.attemptCount}: its action was not taken (${request.failureKind ?? request.status}) — retry the step to ask again, revise the plan or cancel`,
    );
  }

  /** Legacy 967 stage 3 (W3-2): what becomes of a completed attempt with a clear effect, given its
   *  handoff (`continuation.ts`). Reads the judgment, the step's attempt limit, the chain so far and
   *  `task.max_continuations` only when there is a handoff. W3-3b: for an attempt judged near that
   *  continues another, also whether it handed off the same list, and else what it did beside its
   *  chain (application/task/progress.ts) — returned for the step's audit. */
  private async continuation(
    step: StepRunRow,
    task: StepAttemptTask,
    entry: WorkerPlanStep,
  ): Promise<{
    readonly decision: StepContinuationDecision;
    readonly progress: SegmentProgress | null;
  }> {
    const handoff = await readTaskHandoff(this.client, this.ws, task.id);
    const judgedNear = handoff.state === 'judged' && handoff.judgment.nearLine;
    const continues = judgedNear ? task.continuedFrom : null;
    const sameUnfinished =
      continues !== null &&
      (await handsOffSameUnfinished(this.client, this.ws, task.id, continues));
    const progress =
      continues !== null && !sameUnfinished
        ? await judgeSegmentProgress(this.client, this.ws, task.id)
        : null;
    const decision = decideStepContinuation({
      handoff,
      hasOutputSchema: task.hasOutputSchema,
      hasOutput: task.hasOutput,
      attemptCount: step.attemptCount,
      maxAttempts: entry.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      continuationsSoFar: judgedNear
        ? await countContinuationsBefore(this.client, this.ws, task.id)
        : 0,
      maxContinuations: judgedNear
        ? (await resolveQuotas(this.client, this.ws)).maxContinuations
        : 0,
      sameUnfinished,
      noProgress: progress !== null && !madeProgress(progress),
      now: this.now.getTime(),
    });
    return { decision, progress };
  }

  /** Legacy 967 stage 3 (W3-2): an attempt that handed off unfinished work without the `output`
   *  its step asks for, and is not continued, ended without an accepted result — counted with the
   *  attempts that never reported (`countStepAttemptsWithoutResult`): the step's first such
   *  attempt is reworked once, as `no_result` is. One stopped by `task.max_continuations` waits for
   *  a person instead: a rework would start the work over, and stop at the same place. */
  private async failWithoutOutput(
    step: StepRunRow,
    audit: Record<string, unknown>,
    notContinued: NotContinuedReason | null,
  ): Promise<void> {
    const earlier = (await countStepAttemptsWithoutResult(this.client, this.ws, step.id)) - 1;
    const pause = earlier > 0 || notContinued === 'continuations' || chainStalled(notContinued);
    const failed = await this.moveStep(step, 'fail', {
      failureCategory: 'contract_violation',
      audit: {
        ...audit,
        rework: !pause,
        withoutOutput: true,
        ...(notContinued !== null ? { handoffNotContinued: notContinued } : {}),
      },
    });
    if (!pause) return;
    if (await this.deferToPlanner(failed)) return;
    await this.pause(
      'needs_decision',
      chainStalled(notContinued)
        ? stalledChainDetail(step, notContinued, 'no_output')
        : notContinued === 'continuations'
          ? `step ${step.stepKey}: attempt ${step.attemptCount} handed off unfinished work without the output its step asks for, and the work was already continued as many times as task.max_continuations allows — retry it (it starts over), raise the limit, revise the plan or cancel`
          : `step ${step.stepKey}: attempt ${step.attemptCount} ended without an accepted result again (contract_violation), after the step was reworked once — retry it (the Worker is told what was refused), revise the plan or cancel`,
    );
  }

  /**
   * GO3d: the outcome-unknown requests among `outcomes` that the step declared a reconcile check
   * for (`plan.ts`, matched by business identity, I-G4 — an operation step's declaration is of its
   * one request, GO19b) get the platform's check
   * (`ensureReconcileCheck`; `reconcile-check.ts` runs it while the step waits in a running run,
   * and its result sets the run due). Returns `null` when every such request has a check still
   * pending — the step waits and the run does not pause; otherwise why a person is needed: a
   * request with no declaration, or a check that settled without seeing the effect (`not_seen`)
   * or could not be made (`unavailable`). The checks of the others are created all the same: they
   * run once the requester resumes the run.
   */
  private async reconcileByPlatform(
    step: StepRunRow,
    outcomes: readonly StepActionOutcome[],
  ): Promise<string | null> {
    const entry = await this.workEntry(step);
    const checkOf = (request: StepActionOutcome) =>
      entry?.kind === 'operation'
        ? entry.reconcile?.check
        : entry?.reconcile?.find(
            (declaration) =>
              request.idempotencyKey ===
              stepIdempotencyKey({
                stepRunId: step.id,
                gatekeeperId: declaration.action.gatekeeperId,
                actionKind: declaration.action.operation,
                params: declaration.action.params,
              }),
          )?.check;
    let forPerson: string | null = null;
    for (const request of outcomes) {
      if (actionDisposition(request) !== 'reconcile') continue;
      const observationCheck = checkOf(request);
      if (!observationCheck) {
        forPerson ??= `step ${step.stepKey}: an action of attempt ${step.attemptCount} may have run (outcome unknown)`;
        continue;
      }
      const check = await ensureReconcileCheck(this.client, this.ws, {
        actionRequestId: request.id,
        observationCheck,
      });
      if (check.status !== 'pending') {
        forPerson ??= `step ${step.stepKey}: the platform's reconcile check of an action of attempt ${step.attemptCount} ${check.status === 'not_seen' ? 'did not see its effect' : 'could not be made'}`;
      }
    }
    return forPerson;
  }

  /** `running → waiting(reason)`; a step already waiting for another reason resumes and waits
   *  again (the waiting reason is set by the transition into waiting). */
  private async holdStep(
    step: StepRunRow,
    reason: StepRunWaitingReason,
    audit: Record<string, unknown>,
  ): Promise<void> {
    if (step.status === 'waiting' && step.waitingReason === reason) return;
    const withAttempt = { ...audit, attempt: step.attemptCount };
    const running =
      step.status === 'waiting'
        ? await this.moveStep(step, 'resume', { audit: withAttempt })
        : step;
    await this.moveStep(running, 'wait', { waitingReason: reason, audit: withAttempt });
  }

  /**
   * GO4b: a step waiting on its acceptance — see the module comment, phase A. Its current round is
   * the latest one opened since it started waiting; a round with a superseded check ended under a
   * pause, so the run verifies the step again in a new one once it runs. With a check this version
   * does not make (OC-0) the step stays as it is, whatever its round came to.
   */
  private async verifyStep(step: StepRunRow): Promise<void> {
    const entry = await this.workEntry(step);
    const checks = entry && (await this.checksToMake(entry));
    if (!checks) return;
    if (step.waitingReason === 'acceptance_unavailable') {
      // Waits on a person, for whom the run paused: their resume verifies the step again.
      if (this.status !== 'running') return;
      await this.holdStep(step, 'acceptance', { reverify: true });
      await this.openStepRound(step, checks);
      return;
    }
    const round = await readCurrentStepAcceptanceRound(
      this.client,
      this.ws,
      step.id,
      step.updatedAt,
    );
    if (round.length === 0 || round.some((check) => check.status === 'superseded')) {
      if (this.status !== 'running') return;
      await this.openStepRound(step, checks);
      return;
    }
    // The platform's settlement of each sets the run due.
    if (round.some((check) => check.status === 'pending')) return;
    const roundNumber = round[0]?.round;
    const failed = round.filter((check) => check.status === 'failed');
    const unavailable = round.filter((check) => check.status === 'unavailable');
    const audit = {
      round: roundNumber,
      attempt: step.attemptCount,
      ...(failed.length > 0 ? { failedChecks: failed.map((check) => check.checkKey) } : {}),
      ...(unavailable.length > 0
        ? { unavailableChecks: unavailable.map((check) => check.checkKey) }
        : {}),
    };
    const named = [...failed, ...unavailable].map((check) =>
      check.status === 'failed'
        ? `acceptance check ${check.checkKey}: ${unmetEvidence(check)}`
        : (noFactSeen(check) ??
          neverSeenPresent(check) ??
          noMatchingBaseline(check) ??
          `acceptance check ${check.checkKey}: could not be made (${check.lastError ?? 'no reason recorded'})`),
    );
    if (failed.length > 0) {
      const row = await this.moveStep(step, 'fail', {
        failureCategory: 'verification_failed',
        audit,
      });
      if (await this.deferToPlanner(row)) return;
      await this.pause(
        'needs_decision',
        `step ${step.stepKey}: attempt ${step.attemptCount}: ${named.join('; ')}; retry the step (${redoneBy(step)}), revise the plan or cancel`,
      );
      return;
    }
    if (unavailable.length > 0) {
      await this.holdStep(step, 'acceptance_unavailable', audit);
      await this.pause(
        'needs_decision',
        `step ${step.stepKey}: attempt ${step.attemptCount}: ${named.join('; ')}; resume the run to verify the step again, revise the plan or cancel`,
      );
      return;
    }
    await this.moveStep(step, 'succeed', {
      audit: { ...audit, checks: round.map((check) => check.checkKey) },
    });
  }

  /** Opens a verification round of `step`'s declared `checks` for its current attempt. */
  private async openStepRound(
    step: StepRunRow,
    checks: readonly StepAcceptanceCheck[],
  ): Promise<void> {
    await openStepAcceptanceRound(this.client, this.ws, {
      goalRunId: this.goal.id,
      stepRunId: step.id,
      stepKey: step.stepKey,
      stepAttempt: step.attemptCount,
      planRevision: step.introducedInRevision,
      checks,
      actorPrincipalId: this.requester,
    });
  }

  // ----- B ------------------------------------------------------------------------------------

  /** Whether a step that failed `contract_violation` is due its one rework (§4.7, legacy 358):
   *  the attempt it failed by is the first of the step to end without an accepted result. */
  private async reworkDue(step: StepRunRow): Promise<boolean> {
    if (step.status !== 'failed' || step.failureCategory !== 'contract_violation') return false;
    return (await countStepAttemptsWithoutResult(this.client, this.ws, step.id)) === 1;
  }

  /** A new attempt of a failed step — a transient failure's retry, or (`rework`) the one rework of
   *  a contract violation. See the module comment, phase B. */
  private async retryStep(step: StepRunRow, rework: boolean): Promise<void> {
    const entry = await this.workEntry(step);
    if (!entry) return;
    const maxAttempts = entry.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (step.attemptCount >= maxAttempts) {
      if (await this.deferToPlanner(step)) return;
      await this.pause(
        'needs_decision',
        `step ${step.stepKey}: ${step.attemptCount} of ${maxAttempts} attempts failed`,
      );
      return;
    }
    // A Task of the step still running (a nested child of the failed attempt): its end wakes the
    // run; the re-check bounds a lost wake.
    if (this.liveTasksOf(step).length > 0) {
      this.timers.push(this.now.getTime() + this.blockedRetryRecheckMs);
      return;
    }
    // Every request of the step, of every attempt (I-G4): none may still run beside a new attempt.
    const all = stepActionEffect(await listStepActionOutcomes(this.client, this.ws, step.id));
    // Nor one found to have had no effect that nobody decided to run again (GO3c): a new attempt
    // would only be replayed it, and could report the step done although it never ran. A person's
    // retry refuses the same (`control.ts`).
    if (all.kind === 'fail' && all.failureCategory === 'outcome_unknown') {
      await this.pause(
        'needs_decision',
        `step ${step.stepKey}: an earlier action was found to have no effect; decide to run it again or revise the plan`,
      );
      return;
    }
    if (all.kind === 'wait') {
      if (all.waitingReason === 'reconcile') {
        await this.pause(
          'awaiting_reconcile',
          `step ${step.stepKey}: an earlier action may have run (outcome unknown)`,
        );
      } else {
        // The request's `ActionRequestUpdated` wakes the run when it ends; the re-check bounds a
        // lost wake (the reconcile scan does not look for a held-back retry).
        this.timers.push(this.now.getTime() + this.blockedRetryRecheckMs);
      }
      return;
    }
    const due = step.updatedAt.getTime() + this.retryBackoffMs(step.attemptCount);
    if (!rework && due > this.now.getTime()) {
      this.timers.push(due);
      return;
    }
    if (!(await this.inCurrentPlan(step))) {
      await this.pause('needs_decision', `step ${step.stepKey}: no longer in the current plan`);
      return;
    }
    await this.moveStep(step, 'retry', {
      audit: { attempts: step.attemptCount, ...(rework ? { rework: true } : {}) },
    });
  }

  // ----- C ------------------------------------------------------------------------------------

  private async unblockSteps(steps: readonly StepRunRow[]): Promise<void> {
    // A dependency is met by a step that succeeded or was skipped (review #493 on #619).
    const done = new Set(
      steps.filter((step) => DONE_STEP_STATUSES.has(step.status)).map((step) => step.stepKey),
    );
    for (const step of steps) {
      if (step.status !== 'pending') continue;
      const entry = await this.entry(step);
      if (!entry) {
        await this.pause('needs_decision', `step ${step.stepKey}: its plan entry is unreadable`);
        continue;
      }
      if (!(entry.dependsOn ?? []).every((key) => done.has(key))) continue;
      if (!(await this.inCurrentPlan(step))) {
        await this.pause('needs_decision', `step ${step.stepKey}: no longer in the current plan`);
        continue;
      }
      await this.moveStep(step, 'unblock', {});
    }
  }

  // ----- before D -----------------------------------------------------------------------------

  /** S11 「门确认不存在」 B-c, RS2 — see the module comment, before phase D. Whether every baseline
   *  the run goes by is as its check expects; one still pending makes the run wait (its settlement
   *  sets the run due), and one that is not, once all have settled, pauses the run for the
   *  requester. */
  private async baselinesHold(steps: readonly StepRunRow[]): Promise<boolean> {
    const current = this.goal.currentRevision;
    if (current === null) throw new Error('advanceGoalRun: a running goal run has no revision');
    const plan = GoalPlanSchema.safeParse(await this.plan(current)).data;
    const absenceChecks = requiredAbsenceChecks(plan, steps);
    const ownChecks = this.goal.baselinesRequired ? declaredBaselineChecks(plan) : [];
    if (!plan || !absenceChecks || !ownChecks) {
      await this.pause('needs_decision', `revision ${current}: its plan is unreadable`);
      return false;
    }
    const taken = { goalRunId: this.goal.id, retake: false, actorPrincipalId: this.requester };
    const absences =
      absenceChecks.length > 0
        ? await ensureAbsenceBaselines(this.client, this.ws, { ...taken, checks: absenceChecks })
        : [];
    const own =
      ownChecks.length > 0
        ? await ensureCheckBaselines(this.client, this.ws, { ...taken, checks: ownChecks })
        : [];
    if ([...absences, ...own].some(({ baseline }) => baseline.status === 'pending')) return false;
    const unseen = absences.filter(({ baseline }) => baseline.status !== 'seen_present');
    const unexpected = own.filter(({ verdict }) => verdict !== 'as_expected');
    if (unseen.length === 0 && unexpected.length === 0) return true;
    // No attempt starts while a look is pending, so one started at all started before this look.
    const afterWork = steps.some((step) => step.attemptCount > 0);
    const holdMay = await holdMayBeDeclared(
      this.client,
      this.ws,
      plan,
      { readOnly: this.goal.readOnly },
      own,
    );
    const named = [
      ...unseen.map(({ check, baseline }) => unseenBaseline(check, baseline, afterWork)),
      ...unexpected.map(unexpectedBaseline),
    ];
    const ways = [
      `revise the check's params or the plan${holdMay === true ? ' (a check that is to hold all along says intent "hold")' : ''}`,
      `resume to look again${unexpected.some(({ check }) => check.intent === 'hold') ? ' once what a "hold" check expects is restored' : ''}`,
      ...(workStarted(steps) ? ["end the run on the requester's word (end_goal)"] : []),
      'or cancel',
    ];
    await this.pause('needs_decision', `${named.join('; ')}; ${ways.join(', ')}`);
    return false;
  }

  // ----- D ------------------------------------------------------------------------------------

  private async startSteps(steps: readonly StepRunRow[]): Promise<void> {
    const live = steps.filter((step) => step.status !== 'superseded');
    if (live.length > 0 && live.every((step) => DONE_STEP_STATUSES.has(step.status))) {
      if (await this.settled(steps)) {
        if (await this.reportable()) {
          await this.moveGoal('report', null, { steps: live.length });
          return;
        }
        await this.moveGoal('verify', null, { steps: live.length });
        await this.verify(true);
      }
      return;
    }
    if (this.now.getTime() >= this.deadline) {
      await this.pause(
        'budget_exhausted',
        `wall clock: ${this.goal.budget.maxWallClockSeconds} s since confirmation`,
      );
      return;
    }
    const ready = live.filter((step) => step.status === 'ready');
    const asks = ready.filter((step) => step.kind === 'approval');
    const operations = ready.filter((step) => step.kind === 'operation');
    const usage = await readGoalRunUsage(this.client, this.ws, this.goal.id);
    // Judged on what the run's calls counted (legacy 967 stage 2), as every token budget is. Only a
    // Worker's step uses tokens (GO19, design §9.9): the others are started first, and a run whose
    // Worker steps all wait behind one goes on waiting for it.
    const tokensOut =
      usage.tokensCounted >= this.goal.budget.maxTokens &&
      live.some(
        (step) =>
          step.kind === 'worker' &&
          step.status !== 'pending' &&
          !DONE_STEP_STATUSES.has(step.status),
      )
        ? `tokens: ${usage.tokensCounted} of ${this.goal.budget.maxTokens}`
        : null;
    if (tokensOut !== null && asks.length === 0 && operations.length === 0) {
      await this.pause('budget_exhausted', tokensOut);
      return;
    }
    // GO9b: while the planner takes a failure, attempts already running go on but none starts —
    // the plan they would run may be about to change. The round's end wakes the run; the re-check
    // bounds a lost wake.
    if (await this.planningHolds(steps)) {
      this.timers.push(this.now.getTime() + this.blockedRetryRecheckMs);
      return;
    }
    if (ready.length === 0) return;
    // Review #493 on #633: a request of any superseded step whose outcome is unknown holds every
    // new attempt, whatever key the revision gave the work — renaming a step must not re-run an
    // action that may have run. (A request still in flight holds only the step that took over its
    // key, `predecessorBusy`: a renamed step running beside it is the person's choice, nothing in
    // doubt.)
    const inDoubt = await this.supersededInDoubt(steps);
    if (inDoubt) {
      await this.pause(
        'awaiting_reconcile',
        `step ${inDoubt.stepKey} (revised away): an action of it may have run (outcome unknown)`,
      );
      return;
    }
    let attemptsSoFar = usage.steps;
    const stepsLeft = async (): Promise<boolean> => {
      if (attemptsSoFar < this.goal.budget.maxSteps) return true;
      await this.pause(
        'budget_exhausted',
        `steps: ${attemptsSoFar} of ${this.goal.budget.maxSteps} attempts started`,
      );
      return false;
    };
    for (const step of asks) {
      if (!(await stepsLeft())) return;
      const predecessor = await this.waitsForPredecessor(steps, step);
      if (predecessor === 'stop') return;
      if (predecessor === 'later') continue;
      if (!(await this.askApproval(step))) return;
      attemptsSoFar += 1;
    }
    for (const step of operations) {
      if (!(await stepsLeft())) return;
      const predecessor = await this.waitsForPredecessor(steps, step);
      if (predecessor === 'stop') return;
      if (predecessor === 'later') continue;
      if (!(await this.startOperation(step, steps))) return;
      attemptsSoFar += 1;
    }
    if (tokensOut !== null) {
      await this.pause('budget_exhausted', tokensOut);
      return;
    }
    const attempts = ready.filter((step) => step.kind === 'worker');
    if (attempts.length === 0 || !(await stepsLeft())) return;
    // #619 deviation 6 (I-G6): the attempts this advance starts split what the goal can still hand
    // out, read under the quota lock that every Task of the requester is created under — a nested
    // child Task's `invoke_worker` included — so nothing claims the same tokens twice.
    await lockTaskQuotas(this.client, this.ws, this.requester);
    const headroom = await readGoalRunTokenHeadroom(this.client, this.ws, this.goal.id);
    const starting = Math.min(attempts.length, this.goal.budget.maxSteps - attemptsSoFar);
    const share = Math.floor(headroom / starting);
    if (share < 1) {
      // Held by live Tasks: their unspent budget comes back when they end, and their end wakes
      // the run. Otherwise the goal's tokens are all but spent.
      if (this.liveTasks.length === 0) {
        await this.pause(
          'budget_exhausted',
          `tokens: ${headroom} left of ${this.goal.budget.maxTokens}, not enough for ${starting} attempt(s)`,
        );
      }
      return;
    }
    for (const step of attempts) {
      if (!(await stepsLeft())) return;
      const predecessor = await this.waitsForPredecessor(steps, step);
      if (predecessor === 'stop') return;
      if (predecessor === 'later') continue;
      const started = await this.startAttempt(step, share, steps);
      if (started === 'stop') return;
      if (started === 'started') attemptsSoFar += 1;
    }
  }

  /** Whether the run may verify: no Task of it still runs (a step let finish after a revision) and
   *  no request of a superseded step is still in flight — released, or executing when the revision
   *  came. An outcome-unknown one pauses the run `awaiting_reconcile`. Otherwise the run looks
   *  again when the Task or the request ends (its event wakes the run; the re-check bounds a lost
   *  wake). */
  private async settled(steps: readonly StepRunRow[]): Promise<boolean> {
    let busy = this.liveTasks.length > 0;
    for (const step of steps) {
      if (step.status !== 'superseded') continue;
      const effect = stepActionEffect(await listStepActionOutcomes(this.client, this.ws, step.id));
      if (effect.kind !== 'wait') continue;
      if (effect.waitingReason === 'reconcile') {
        await this.pause(
          'awaiting_reconcile',
          `step ${step.stepKey} (revised away): an action of it may have run (outcome unknown)`,
        );
        return false;
      }
      busy = true;
    }
    if (busy) this.timers.push(this.now.getTime() + this.blockedRetryRecheckMs);
    return !busy;
  }

  /** The first StepRun a revision superseded — under any key — with a request whose outcome is
   *  unknown, or `null`. */
  private async supersededInDoubt(steps: readonly StepRunRow[]): Promise<StepRunRow | null> {
    for (const step of steps) {
      if (step.status !== 'superseded') continue;
      const effect = stepActionEffect(await listStepActionOutcomes(this.client, this.ws, step.id));
      if (effect.kind === 'wait' && effect.waitingReason === 'reconcile') return step;
    }
    return null;
  }

  /** What the StepRuns a revision superseded under `step`'s key still have running: `busy` (a Task,
   *  or a request in flight), `reconcile` (a request whose outcome is unknown — found by
   *  {@link supersededInDoubt} before any attempt starts; one that turned so since) or `null`. */
  private async predecessorBusy(
    steps: readonly StepRunRow[],
    step: StepRunRow,
  ): Promise<'busy' | 'reconcile' | null> {
    let busy = false;
    for (const before of steps) {
      if (before.status !== 'superseded' || before.stepKey !== step.stepKey) continue;
      if (this.liveTasksOf(before).length > 0) busy = true;
      const effect = stepActionEffect(
        await listStepActionOutcomes(this.client, this.ws, before.id),
      );
      if (effect.kind !== 'wait') continue;
      if (effect.waitingReason === 'reconcile') return 'reconcile';
      busy = true;
    }
    return busy ? 'busy' : null;
  }

  /** Whether `step` may start beside what it replaces ({@link predecessorBusy}): `go`; `later` when
   *  that still runs, and the run looks again; `stop` when an action of it may have run, which
   *  pauses the run. */
  private async waitsForPredecessor(
    steps: readonly StepRunRow[],
    step: StepRunRow,
  ): Promise<'go' | 'later' | 'stop'> {
    const predecessor = await this.predecessorBusy(steps, step);
    if (predecessor === 'reconcile') {
      await this.pause(
        'awaiting_reconcile',
        `step ${step.stepKey}: an action of the step it replaces may have run (outcome unknown)`,
      );
      return 'stop';
    }
    if (predecessor === 'busy') {
      this.timers.push(this.now.getTime() + this.blockedRetryRecheckMs);
      return 'later';
    }
    return 'go';
  }

  /** GO19a: starts one attempt of a `ready` approval step — asks its question of whoever may answer
   *  it (design §7.3: `ready → running → waiting(step_approval)` in this transaction, no Task).
   *  `false`, the run paused, when nobody may: the step stays ready and no attempt is spent. */
  private async askApproval(step: StepRunRow): Promise<boolean> {
    const entry = await this.entry(step);
    if (entry?.kind !== 'approval') {
      await this.pause('needs_decision', `step ${step.stepKey}: its plan entry is unreadable`);
      return false;
    }
    if (!(await this.inCurrentPlan(step))) {
      await this.pause('needs_decision', `step ${step.stepKey}: no longer in the current plan`);
      return false;
    }
    const deciders = await listStepApprovalDeciders(
      this.client,
      this.ws,
      entry.approver,
      this.requester,
    );
    if (deciders.length === 0) {
      await this.pause(
        'needs_decision',
        entry.approver.kind === 'gate'
          ? `step ${step.stepKey}: nobody may decide it now — no active person other than the requester may approve actions on gate ${entry.approver.gatekeeperId}; grant someone that scope and resume, revise the plan or cancel`
          : `step ${step.stepKey}: nobody may decide it now — its requester is no longer active here`,
      );
      return false;
    }
    const running = await this.moveStep(step, 'start', { audit: { kind: 'approval' } });
    const approval = await openStepApproval(this.client, this.goal, running, entry);
    await this.moveStep(running, 'wait', {
      waitingReason: 'step_approval',
      audit: {
        attempt: running.attemptCount,
        stepApprovalId: approval.id,
        expiresAt: approval.expiresAt.toISOString(),
      },
    });
    this.timers.push(approval.expiresAt.getTime());
    return true;
  }

  /**
   * GO19b: starts one attempt of a `ready` operation step (design §9.2) — the platform requests its
   * action for the requester, in this transaction and through the one function every request goes
   * through ({@link raiseGovernedRequest}), and the step moves `ready → running` naming that request,
   * then on to where the request already is ({@link settleOperation}). `false` when nothing more
   * starts in this advance: the run paused.
   *
   * A step whose action already ran — its acceptance failed, and the requester sent it again — asks
   * for nothing (§9.3): the attempt is the same request's, and only verifies again.
   */
  private async startOperation(step: StepRunRow, steps: readonly StepRunRow[]): Promise<boolean> {
    const entry = await this.entry(step);
    if (entry?.kind !== 'operation') {
      await this.pause('needs_decision', `step ${step.stepKey}: its plan entry is unreadable`);
      return false;
    }
    if (!(await this.checksToMake(entry))) return false;
    if (!(await this.inCurrentPlan(step))) {
      await this.pause('needs_decision', `step ${step.stepKey}: no longer in the current plan`);
      return false;
    }
    if (this.goal.readOnly) {
      await this.pause(
        'needs_decision',
        `step ${step.stepKey}: the goal only reads, so it takes no action — cancel it`,
      );
      return false;
    }
    const authority = await requesterStartAuthority(this.client, this.ws, this.requester);
    if ('refusal' in authority) {
      await this.pause('authority_lost', `step ${step.stepKey}: ${authority.refusal.detail}`);
      return false;
    }
    const earlier =
      step.actionRequestId === null
        ? null
        : await readStepActionOutcome(this.client, this.ws, step.id, step.actionRequestId);
    const ran = earlier !== null && operationStepEffect(earlier).kind === 'clear' ? earlier : null;
    const actionRequestId = ran?.id ?? (await this.requestOperation(step, entry, steps));
    if (actionRequestId === null) return false;
    const running = await this.moveStep(step, 'start', {
      actionRequestId,
      audit: {
        kind: 'operation',
        attempt: step.attemptCount + 1,
        ...(ran ? { alreadyRan: true } : {}),
        ...((entry.bindings ?? []).length > 0 ? { bound: (entry.bindings ?? []).length } : {}),
      },
    });
    await this.settleOperation(running);
    return this.status === 'running';
  }

  /** The request an attempt of operation step `step` acts through, made now — its id, or `null` when
   *  none was made, the run paused and no attempt spent. */
  private async requestOperation(
    step: StepRunRow,
    entry: OperationPlanStep,
    steps: readonly StepRunRow[],
  ): Promise<string | null> {
    const { gatekeeperId, name, digest } = entry.operation;
    if (digest === undefined) {
      // The kernel writes it into every plan (`plan.ts` `pinnedOperation`): a broken row.
      await this.pause(
        'needs_decision',
        `step ${step.stepKey}: its plan entry does not say which definition of Operation ${name} was confirmed (I-G13) — revise the plan or cancel`,
      );
      return null;
    }
    const input = await assembleStepInput(this.client, this.ws, entry, steps);
    if (input.kind === 'blocked') {
      await this.pause('needs_decision', input.detail);
      return null;
    }
    // Only an action in doubt and a gate detached meanwhile are caught, and what they come to is
    // written after the savepoint is undone: anything else — the authority locks not held, a guard of
    // the database — is a fault, and fails the advance.
    await this.client.query('savepoint goal_step_operation');
    try {
      const result = await raiseGovernedRequest(this.client, this.ws, {
        origin: {
          kind: 'platform',
          stepRunId: step.id,
          stepAttempt: step.attemptCount + 1,
          operationDigest: digest,
        },
        onBehalfOf: this.requester,
        gatekeeperId,
        operationName: name,
        params: input.input as Record<string, unknown>,
      });
      await this.client.query('release savepoint goal_step_operation');
      if (result.kind === 'requested') return result.actionRequest.id;
      if (result.refusal.reason === 'agents_paused') {
        await writeProbeHoldRefusal(this.client, {
          workspaceId: this.ws,
          principalId: this.requester,
          path: 'operation_start',
        });
      }
      // C-011: detaching a gate takes the Grants on it, so one detached after the call looked at the
      // gate reads as a requester without one.
      const refusal: GovernedRequestRefusal =
        result.refusal.reason === 'gate_not_granted' &&
        (await findOpenGateDetachment(this.client, this.ws, gatekeeperId)) !== null
          ? { reason: 'gatekeeper_detached' }
          : result.refusal;
      const pause = operationRefusalPause(entry.operation, refusal);
      await this.pause(pause.reason, `step ${step.stepKey}: ${pause.detail}`);
      return null;
    } catch (err) {
      const detached = err instanceof GatekeeperDetachedError;
      if (!detached && !(err instanceof ActionInDoubtError)) throw err;
      await this.client.query('rollback to savepoint goal_step_operation');
      await this.client.query('release savepoint goal_step_operation');
      if (detached) {
        // C-011: detached after the call's own look, seen under the gate's lock — the same answer.
        const pause = operationRefusalPause(entry.operation, { reason: 'gatekeeper_detached' });
        await this.pause(pause.reason, `step ${step.stepKey}: ${pause.detail}`);
        return null;
      }
      await writeAudit(this.client, {
        workspaceId: this.ws,
        actorPrincipalId: this.requester,
        action: 'request_action',
        resourceType: 'step_run',
        resourceId: step.id,
        payload: {
          by: 'advancer',
          onBehalfOf: this.requester,
          stepKey: step.stepKey,
          outcome: 'refused',
          refusal: {
            code: 'action_in_doubt',
            status: 409,
            inDoubtActionRequestId: err.inDoubtActionRequestId,
          },
        },
      });
      await this.pause(
        'awaiting_reconcile',
        `step ${step.stepKey}: an earlier action of it may have run (outcome unknown)`,
      );
      return null;
    }
  }

  /** Starts one attempt of a `ready` step with at most `tokenCap` tokens: `started`; `later` when
   *  this step waits a moment (GO14: an upstream container has not exited) and others may still
   *  start; `stop` when nothing more starts in this advance. `steps`: the run's StepRuns, which
   *  the step's bindings and `filesFrom` take from. */
  private async startAttempt(
    step: StepRunRow,
    tokenCap: number,
    steps: readonly StepRunRow[],
  ): Promise<'started' | 'later' | 'stop'> {
    const entry = await this.workerEntry(step);
    if (!entry || !(await this.checksToMake(entry))) return 'stop';
    if (!(await this.inCurrentPlan(step))) {
      await this.pause('needs_decision', `step ${step.stepKey}: no longer in the current plan`);
      return 'stop';
    }
    let previous: RunConfigSnapshot | null = null;
    // GO5d-1: an attempt after one that ended without an accepted result redoes it — the Worker
    // reads what was refused (`get_task`), whoever started the attempt (a rework, a person's retry).
    let reworkOf: ReworkOf | null = null;
    // Legacy 967 stage 3 (W3-2): or continues the one that handed off near its budget.
    const continuedFrom = step.continuesTaskId;
    if (step.attemptCount > 0) {
      const last = await readStepAttemptTask(this.client, this.ws, step.id, step.attemptCount);
      if (!last?.runConfig) {
        await this.pause(
          'needs_decision',
          `step ${step.stepKey}: attempt ${step.attemptCount} has no readable configuration snapshot`,
        );
        return 'stop';
      }
      previous = last.runConfig;
      const withoutResult =
        (last.status === 'failed' && last.failureReason === 'no_result') ||
        // W3-2: one that handed off with no `output` for a step that asks for one, not continued.
        (continuedFrom === null &&
          last.status === 'completed' &&
          last.hasOutputSchema &&
          !last.hasOutput);
      if (withoutResult) {
        reworkOf = {
          taskId: last.id,
          attempt: step.attemptCount,
          rejectedOutput: last.rejectedOutput,
        };
      }
    }
    const input = await assembleStepInput(this.client, this.ws, entry, steps);
    if (input.kind === 'blocked') {
      await this.pause('needs_decision', input.detail);
      return 'stop';
    }
    // GO14 (I-F1, I-F6): the earlier steps' files the plan says this step reads, of this run only,
    // checked with the worker-supervisor before the attempt is spent.
    let upstreamFiles: readonly TaskUpstreamFilesInput[] = [];
    const files = await resolveStepFilesSources(this.client, this.ws, entry, steps);
    if (files.kind === 'blocked') {
      await this.pause('needs_decision', files.detail);
      return 'stop';
    }
    if (files.kind === 'sources') {
      const check = judgeStepFiles(
        this.stepFiles,
        step.stepKey,
        files.sources,
        this.stepFilesAnswers,
      );
      if (check.kind === 'ask') {
        // Legacy 1074 (site 3): asked once this advance commits; the advance after it looks again.
        for (const taskId of check.taskIds) this.stepFilesAsks.add(taskId);
        return 'later';
      }
      if (check.kind === 'wait') {
        this.timers.push(this.now.getTime() + this.stepFilesRecheckMs);
        return 'later';
      }
      if (check.kind === 'blocked') {
        await this.pause('needs_decision', check.detail);
        return 'stop';
      }
      upstreamFiles = check.upstream;
    }
    const currentRevision = this.goal.currentRevision;
    if (currentRevision === null)
      throw new Error('advanceGoalRun: a running goal run has no revision');
    const attempt = step.attemptCount + 1;
    // GO8b: a first attempt may start with a person's approval of a trial of the step's draft
    // Skills (`approve_step_trial`); later ones keep what the first mounted (its snapshot).
    const trialApprovals =
      step.attemptCount === 0
        ? await trialApprovalCandidates(
            this.client,
            this.ws,
            this.goal,
            step,
            workerSpecDigest(entry.spec ?? null),
          )
        : [];
    const result = await createStepAttemptTask(this.client, this.ws, this.requester, {
      goalRunId: this.goal.id,
      stepRunId: step.id,
      planRevision: currentRevision,
      stepAttempt: attempt,
      worker: entry.worker,
      spec: entry.spec ?? null,
      input: input.input,
      outputSchema: entry.outputSchema ?? null,
      reworkOf,
      continuedFrom,
      previous,
      tokenCap,
      durationCapSec: Math.max(1, Math.floor((this.deadline - this.now.getTime()) / 1000)),
      ...(this.modelCatalog ? { modelCatalog: this.modelCatalog } : {}),
      ...(trialApprovals.length > 0 ? { trialApprovals } : {}),
      ...(upstreamFiles.length > 0 ? { upstreamFiles } : {}),
      // C-006 TR3 (I-T3): a scheduled read-only run's every step only observes.
      readOnly: this.goal.readOnly,
    });
    if (result.kind === 'refused') {
      if (result.refusal.kind === 'paused') {
        // The refusal's own audit row, as on every other path a pause refuses (S10 E3-2c).
        await writeProbeHoldRefusal(this.client, {
          workspaceId: this.ws,
          principalId: this.requester,
          path: 'worker_start',
        });
      }
      const pause = refusalPause(result.refusal);
      if (pause) {
        await this.pause(pause, `step ${step.stepKey}: ${result.refusal.detail}`);
      } else {
        this.timers.push(this.now.getTime() + this.quotaRetryMs);
      }
      return 'stop';
    }
    if (result.trialApprovalId) {
      // An approval made on the proposal names this StepRun now: one trial is one StepRun.
      await nameTrialStepRun(this.client, this.ws, result.trialApprovalId, step.id);
    }
    await this.moveStep(step, 'start', {
      audit: {
        taskId: result.attempt.task.id,
        attempt,
        ...(reworkOf ? { reworkOf: reworkOf.taskId } : {}),
        ...(continuedFrom !== null ? { continuedFrom } : {}),
        ...(result.trialApprovalId ? { trialApproval: result.trialApprovalId } : {}),
        ...((entry.bindings ?? []).length > 0 ? { bound: (entry.bindings ?? []).length } : {}),
        // Legacy 1215: where the bound text holds a redacted value — the paths, never the text.
        ...(input.redacted
          ? {
              redactedInput: {
                redactedValues: input.redacted.count,
                redactedPaths: input.redacted.paths,
              },
            }
          : {}),
        ...(upstreamFiles.length > 0
          ? { filesFrom: upstreamFiles.map((file) => file.stepKey) }
          : {}),
      },
    });
    this.started.push(result.attempt);
    return 'started';
  }

  // ----- E ------------------------------------------------------------------------------------

  /** Legacy 393: nothing of the run moves on its own and a step failed for a person — see the
   *  module comment, phase E. */
  private async pauseIfStuck(steps: readonly StepRunRow[]): Promise<void> {
    const live = steps.filter((step) => step.status !== 'superseded');
    let moving = live.some(
      (step) =>
        MOVING_STEP_STATUSES.has(step.status) ||
        (step.status === 'failed' && step.failureCategory === 'transient'),
    );
    for (const step of live) {
      if (moving) break;
      moving = await this.reworkDue(step);
    }
    // GO9b: a failure the planner takes is moving too: its round's outcome pauses the run if need be.
    if (!moving) moving = await this.planningHolds(steps);
    // By key, so the same run always reads the same.
    const failed = live
      .filter((step) => step.status === 'failed')
      .sort((a, b) => (a.stepKey < b.stepKey ? -1 : a.stepKey > b.stepKey ? 1 : 0));
    if (moving || failed.length === 0) return;
    // Every failed step is named with what it waits for (review #493 on #657). An action found to
    // have no effect needs the requester's re-execute decision before a retry is accepted (GO3c,
    // `control.ts`): say so rather than send them to a retry that is refused.
    const waits: string[] = [];
    for (const step of failed) {
      // OC-0: nor does a retry run a step with an acceptance check this version does not make.
      const entry = await this.entry(step);
      const notDone = entry === null ? [] : checksNotMade(entry);
      if (notDone.length > 0) {
        waits.push(`${notDone.join('; ')} — resume the run once the platform does`);
        continue;
      }
      // GO19a: who said no, and why, is on the request, for whoever may read it.
      if (step.kind === 'approval') {
        waits.push(
          `step ${step.stepKey}: it was not approved — answered no, or not in time — and is not asked again on its own: retry it to ask again`,
        );
        continue;
      }
      const outcomes = await listStepActionOutcomes(this.client, this.ws, step.id);
      waits.push(
        outcomes.some((outcome) => actionDisposition(outcome) === 'unconfirmed')
          ? `step ${step.stepKey}: an action of it was found to have no effect and is not run again on its own — decide to run it again, then retry the step`
          : step.failureCategory === 'verification_failed'
            ? `step ${step.stepKey}: attempt ${step.attemptCount} did not pass its acceptance checks and is not retried on its own — retry it (${redoneBy(step)})`
            : `step ${step.stepKey}: attempt ${step.attemptCount} failed (${step.failureCategory}) and is not retried on its own — retry it`,
      );
    }
    await this.pause('needs_decision', `${waits.join('; ')}; or revise the plan or cancel`);
  }

  // ----- V ------------------------------------------------------------------------------------

  /** Phase V — see the module comment. `entered`: this advance moved the run into `verifying`, so
   *  its round is opened now. */
  private async verify(entered: boolean): Promise<void> {
    let round = entered
      ? []
      : await readCurrentAcceptanceRound(this.client, this.ws, this.goal.id, this.goal.updatedAt);
    if (round.length === 0) {
      const opened = await this.openRound();
      if (!opened) return;
      round = opened;
    }
    const platformChecks = round.filter((check) => isPlatformAcceptanceCheck(check.kind));
    if (platformChecks.some((check) => check.status === 'pending')) return;
    if (await this.pauseOnUnmet(round)) return;
    // GO18 (F6): every check the platform makes passed — the round's reviews now, before the
    // requester is asked.
    if (round.some((check) => check.kind === 'review' && check.status === 'pending')) {
      const reviews = await runReviews({
        client: this.client,
        goal: this.goal,
        round,
        steps: await this.lockSteps(),
        now: this.now,
        deadline: this.deadline,
        quotaRetryMs: this.quotaRetryMs,
        stepFilesRecheckMs: this.stepFilesRecheckMs,
        ...(this.reviewerTemplate ? { reviewerTemplate: this.reviewerTemplate } : {}),
        ...(this.stepFiles ? { stepFiles: this.stepFiles } : {}),
        stepFilesAnswers: this.stepFilesAnswers,
        stepFilesAsks: this.stepFilesAsks,
        ...(this.modelCatalog ? { modelCatalog: this.modelCatalog } : {}),
      });
      this.reviews.push(...reviews.start);
      this.reviewRetryAt = reviews.retryAt;
      round = await readCurrentAcceptanceRound(
        this.client,
        this.ws,
        this.goal.id,
        this.goal.updatedAt,
      );
      if (await this.pauseOnUnmet(round)) return;
      // A reviewer is held to the goal's wall clock, and to the evaluation seal, like a step.
      if (reviews.pause) {
        await this.pause(reviews.pause.reason, reviews.pause.detail);
        return;
      }
    }
    // Every check the platform makes and every review passed: what is left is the requester's
    // confirmation, if the round asks.
    if (round.some((check) => check.status === 'pending')) {
      // Legacy 1065: the round waits for the requester alone — they are told so, once.
      if (awaitsRequesterConfirmation(round)) await this.askConfirmation(round);
      return;
    }
    const confirmation = round.find((check) => check.kind === 'requester_confirm');
    // F7: a review is a proxy indicator — a round with one ends on it, or on the requester's word
    // when they confirmed after it; never on `verified_by_check`.
    const reviewed = round.some((check) => check.kind === 'review');
    const basis = reviewed
      ? confirmation
        ? 'requester'
        : 'reviewer_assessed'
      : platformChecks.length > 0
        ? 'verified_by_check'
        : 'requester';
    this.status = await moveGoalRun(this.client, this.actor, this.goal, 'verifying', 'complete', {
      outcome: {
        outcome: 'achieved',
        basis,
        ...(basis === 'requester' && confirmation?.decisionId
          ? { decisionId: confirmation.decisionId }
          : {}),
      },
      audit: { round: round[0]?.round, checks: round.map((check) => check.checkKey) },
    });
  }

  /** Legacy 1065: tells the requester, once per stay in `verifying`, that the run waits for their
   *  word alone — a `GoalRunUpdated` with change `ask_confirmation` (audited
   *  `goal_run.ask_confirmation`; the status does not change). Once: an ask already recorded since
   *  the run last changed status (`updated_at`, as {@link pauseCauseRecorded} reads it) is not
   *  written again, so the advances after it, each wake's, add nothing; a run paused and resumed
   *  verifies in a new stay, and is asked again. */
  private async askConfirmation(round: readonly AcceptanceCheckRow[]): Promise<void> {
    const asked = await this.client.query(
      `select 1 from audit_records
        where workspace_id = $1 and resource_id = $2 and created_at >= $3
          and action = 'goal_run.ask_confirmation'
        limit 1`,
      [this.ws, this.goal.id, this.goal.updatedAt],
    );
    if ((asked.rowCount ?? 0) > 0) return;
    const confirmation = round.find((check) => check.kind === 'requester_confirm');
    await recordGoalRunTransition(this.client, this.ws, {
      actorPrincipalId: this.requester,
      goalRunId: this.goal.id,
      change: 'ask_confirmation',
      resultingStatus: 'verifying',
      extraAuditPayload: {
        by: 'advancer',
        round: confirmation?.round,
        checkKey: confirmation?.checkKey,
      },
    });
  }

  /** Pauses the run (`needs_decision`) when a check of `round` settled without passing, naming
   *  each and its evidence — a review by what pulled it down (`review.ts`). Whether it did. */
  private async pauseOnUnmet(round: readonly AcceptanceCheckRow[]): Promise<boolean> {
    const unmet = round.filter((check) => check.status !== 'passed' && check.status !== 'pending');
    if (unmet.length === 0) return false;
    const reviews = unmet.some((check) => check.kind === 'review')
      ? await readRunReviews(this.client, this.ws, this.goal.id)
      : null;
    const named = unmet.map((check) =>
      check.kind === 'review'
        ? reviewUnmetDetail(
            check,
            reviews?.get(`${check.round}:${check.checkKey}`)?.assessment ?? null,
          )
        : check.status === 'failed'
          ? `acceptance check ${check.checkKey}: ${unmetEvidence(check)}`
          : (noFactSeen(check) ??
            neverSeenPresent(check) ??
            noMatchingBaseline(check) ??
            `acceptance check ${check.checkKey}: ${check.status} (${check.lastError ?? 'no reason recorded'})`),
    );
    await this.pause(
      'needs_decision',
      `round ${round[0]?.round}: ${named.join('; ')}; end the goal as not achieved (or as achieved, on your word), revise the plan, resume to verify again, or cancel`,
    );
    return true;
  }

  /** Opens a round on the plan in force — or pauses the run when the plan's acceptance cannot be
   *  read (a stored plan is validated, so this is a broken row, not a person's mistake). */
  private async openRound(): Promise<readonly AcceptanceCheckRow[] | null> {
    const revision = this.goal.currentRevision;
    if (revision === null) throw new Error('advanceGoalRun: a verifying goal run has no revision');
    const checks = roundAcceptance(await this.plan(revision), this.goal.statement);
    if (!checks) {
      await this.pause('needs_decision', `revision ${revision}: its acceptance is unreadable`);
      return null;
    }
    return openAcceptanceRound(this.client, this.ws, {
      goalRunId: this.goal.id,
      planRevision: revision,
      checks,
      actorPrincipalId: this.requester,
    });
  }

  // ----- transitions --------------------------------------------------------------------------

  private get actor(): GoalMoveActor {
    return { principalId: this.requester, by: 'advancer' };
  }

  private async moveStep(
    step: StepRunRow,
    event: StepRunEvent,
    params: {
      readonly waitingReason?: StepRunWaitingReason;
      readonly failureCategory?: StepRunFailureCategory;
      readonly continuesTaskId?: string;
      readonly actionRequestId?: string;
      readonly audit?: Record<string, unknown>;
    },
  ): Promise<StepRunRow> {
    return moveStepRun(this.client, this.actor, step, event, params);
  }

  /** Pauses a running or verifying GoalRun. A paused one keeps its reason (the guard refuses changing it); the
   *  later cause is only audited — once per pause: a cause already recorded since the run paused
   *  (by the pause itself or an earlier note, same reason and detail) is not written again, so a
   *  paused run advanced by every wake does not repeat it. */
  private async pause(reason: GoalRunPauseReason, detail: string): Promise<void> {
    if (this.status !== 'running' && this.status !== 'verifying') {
      if (await this.pauseCauseRecorded(reason, detail)) return;
      // Not a transition: an audit row only, no `GoalRunUpdated`.
      await writeAudit(this.client, {
        workspaceId: this.ws,
        actorPrincipalId: this.requester,
        action: 'goal_run.pause_noted',
        resourceType: 'goal_run',
        resourceId: this.goal.id,
        payload: { by: 'advancer', status: this.status, reason, detail },
      });
      return;
    }
    await this.moveGoal('pause', reason, { reason, detail });
  }

  /** Whether `reason` / `detail` is already in the audit log since the run last changed status
   *  (`updated_at` is written by transitions only; a paused run's is its pause). Reads by
   *  `resource_id` (`audit_records_resource_idx`, core/0044). */
  private async pauseCauseRecorded(reason: GoalRunPauseReason, detail: string): Promise<boolean> {
    const result = await this.client.query(
      `select 1 from audit_records
        where workspace_id = $1 and resource_id = $2 and created_at >= $3
          and action in ('goal_run.pause', 'goal_run.pause_noted')
          and payload ->> 'reason' = $4 and payload ->> 'detail' = $5
        limit 1`,
      [this.ws, this.goal.id, this.goal.updatedAt, reason, detail],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** C-006 TR3b: whether the run, every step done, is reported rather than verified — by its plan
   *  in force (`endsReported`, `reported.ts`). */
  private async reportable(): Promise<boolean> {
    const revision = this.goal.currentRevision;
    if (this.goal.fromTrigger === null || !this.goal.readOnly || revision === null) return false;
    return endsReported(this.client, this.ws, this.goal, await this.plan(revision));
  }

  private async moveGoal(
    event: Extract<GoalRunEvent, 'pause' | 'verify' | 'report'>,
    pauseReason: GoalRunPauseReason | null,
    audit: Record<string, unknown>,
  ): Promise<void> {
    this.status = await moveGoalRun(this.client, this.actor, this.goal, this.status, event, {
      ...(pauseReason ? { pauseReason } : {}),
      audit,
    });
    if (event === 'pause') this.pauseReason = pauseReason;
  }
}
