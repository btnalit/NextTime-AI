/**
 * application/task: Task/WorkerRun; `invoke_worker`; calls worker-supervisor; crash requeue;
 * timeout; I18 quotas (design doc §7.1, §7.10; docs/development-tasks.md S2.7).
 *
 * This module owns its own tables/migrations (migrations/task/0001_tasks.sql, 0002_quotas.sql,
 * 0003_task_worker_run_lineage.sql) and exposes only this service interface — it must not be
 * reached into from another module's internal files, and other modules must not query its tables
 * directly; cross-module coordination happens through domain events (see packages/shared,
 * `TaskUpdated`/`WorkerRunUpdated`/`ActionRequestPending`/`ActionRequestUpdated`).
 *
 * `chat` and `host-bridge` must never import this module (`.dependency-cruiser.cjs`
 * `chat-and-host-bridge-must-not-import-approval-or-task`) — they consume `TaskUpdated`/
 * `WorkerRunUpdated` events instead (S2.11's job, not this one's).
 */

export {
  DEFAULT_WAIT_TIMEOUT_SECONDS,
  DERIVED_TASK_IDEMPOTENCY_KEY_PREFIX,
  type InvokeWorkerCallerCtx,
  type InvokeWorkerInput,
  type InvokeWorkerResult,
  type InvokeWorkerTaskOptions,
  invokeWorker,
  invokeWorkerCreate,
  type PreparedWorkerInvocation,
  prepareWorkerInvocation,
  readTask,
  resolveWaitTimeoutMs,
  waitForOutcome,
} from './invoke.js';

export { reportedAsRead, taskResultAsRead } from './as-read.js';
export {
  type ChildTokenBudget,
  allotChildTokenBudget,
  returnChildBudgetToCaller,
  takeChildBudgetFromCaller,
} from './child-budget.js';
export {
  type ChainSegment,
  type ChainSegmentHandoff,
  type ChainSegmentNext,
  readContinuedByOfTasks,
  readTaskChain,
} from './chain.js';
export {
  HANDOFF_JUDGMENT_DELAY_MS,
  type HandoffJudgmentReason,
  judgeNearLine,
  judgeTaskHandoff,
  countContinuationsBefore,
  type ChainActionRequest,
  type ContinuationContext,
  type ContinuationOf,
  readChainActionRequests,
  readEarlierSegmentWorkerRuns,
  readContinuationContext,
  readContinuationOf,
  handsOffSameUnfinished,
  NEAR_LINE_RECENT_CALLS,
  NEAR_LINE_RECENT_MULTIPLE,
  NEAR_LINE_SHARE_PERMILLE,
  type ReadTaskHandoffResult,
  readTaskHandoff,
  recordTaskHandoff,
  type TaskHandoffJudgment,
} from './handoff.js';
export {
  CONTINUATION_CONCURRENCY_WAIT_MS,
  ContinuationDeferredError,
  registerTaskHandoffConsumer,
  startTaskContinuation,
  admitTaskContinuation,
  startAdmittedContinuation,
  type TaskContinuationAdmission,
  type TaskContinuationOutcome,
  type TaskHandoffEventSource,
  type TaskNotContinuedReason,
} from './continuation.js';
export { judgeSegmentProgress, madeProgress, type SegmentProgress } from './progress.js';

export {
  type GoalRunUsage,
  type GoalStepAttempt,
  type LiveGoalTask,
  type RunConfigSnapshot,
  type StepAttemptTask,
  type TaskGoalStep,
  RunConfigSnapshotSchema,
  listGoalRunLiveTaskSteps,
  listGoalRunLiveTasks,
  listGoalRunStepAttempts,
  listStepLiveTasks,
  listTaskWorkerRunTree,
  lockGoalStepForNewWork,
  readGoalRunTokenHeadroom,
  readGoalRunUsage,
  readGoalRunsUsage,
  readStepAttemptTask,
  readTaskGoalStep,
} from './goal-step.js';

export { lockTaskQuotas } from './quota-check.js';

export {
  narrowObserveScope,
  normalizeObserveScope,
  readHandleObserveExclusions,
  readSessionTaskObserveScope,
  readTaskObserveScope,
} from './observe-scope.js';

export {
  type RejectedOutput,
  type ReworkOf,
  TaskOutputRejectedError,
  countStepAttemptsWithoutResult,
  readStepAttemptOutput,
  readTaskOutputContract,
  recordRejectedOutput,
} from './output-contract.js';

export {
  type CreateEvaluationTaskInput,
  type CreateEvaluationTaskResult,
  EVALUATION_HANDLE_CAPABILITIES,
  createEvaluationTask,
} from './evaluation-task.js';

export {
  type CreateStepAttemptInput,
  type CreateStepAttemptResult,
  type PreparedStepAttempt,
  STEP_ATTEMPT_PAUSED_DETAIL,
  type StepAttemptRefusal,
  type StepAuthority,
  type StepTrialApprovalCandidate,
  type StepTrialDraft,
  type StepTrialDrafts,
  type WorkerSpecAdmissionReason,
  createStepAttemptTask,
  pinnedSkillsRefusal,
  previousAttemptSkillsRefusal,
  requesterStartAuthority,
  resolveStepAuthority,
  startStepAttemptTask,
  stepTrialDrafts,
  trialDraftsMatch,
  workerSpecComponentRefusals,
  workerSpecModelRefusal,
  workerSpecDigest,
} from './step-attempt.js';

export {
  type CreatePlanningTaskInput,
  type CreatePlanningTaskResult,
  GOAL_PLANNER_PRINCIPAL_DISPLAY_NAME,
  PLANNER_HANDLE_CAPABILITIES,
  PLANNER_MAX_DURATION_SEC,
  PLANNER_MAX_TOKEN_BUDGET,
  PLANNER_MIN_TOKEN_BUDGET,
  type PlannerTemplate,
  createPlanningTask,
  ensurePlannerDefinition,
  findGoalPlannerFamily,
  findGoalPlannerPrincipal,
  getOrCreateGoalPlannerPrincipal,
  loadPlannerTemplate,
  plannerContentDigest,
  readTaskPlanningRound,
} from './planning-task.js';

export {
  type CreateReviewTaskInput,
  type CreateReviewTaskResult,
  GOAL_REVIEWER_PRINCIPAL_DISPLAY_NAME,
  REVIEWER_HANDLE_CAPABILITIES,
  REVIEWER_MAX_DURATION_SEC,
  REVIEWER_MAX_TOKEN_BUDGET,
  REVIEWER_MIN_TOKEN_BUDGET,
  createReviewTask,
  ensureReviewerDefinition,
  findGoalReviewerFamily,
  loadReviewerTemplate,
  readTaskReview,
  requesterAllowedModels,
} from './review-task.js';

export { failTaskForModelRefusal, workerModelRefusal } from './model-refusal.js';

export {
  completeTaskWithResult,
  reactToSupervisorStatus,
  readTaskRow,
  readWorkerRunRow,
  terminateWorkerRunRow,
} from './lifecycle.js';

export {
  type FindMeansCaller,
  type FindWorkersResult,
  type FoundWorker,
  type ListTasksFilter,
  type TasksPage,
  type TaskViewer,
  type TaskWithWorkerRuns,
  type WorkerDefinitionMatch,
  type WorkerRunUsageTokens,
  findOperations,
  findProcedures,
  findWorkers,
  findWorkerRunBySessionId,
  getTaskVisibleTo,
  getTaskWithWorkerRuns,
  listTasksForPrincipal,
  readsOwnTaskOnly,
  recordWorkerRunUsage,
  stopTerminatedWorkerRunContainers,
  taskForWorkerRun,
  taskVisibleTo,
  cancelTaskRow,
  reapLiveWorkerRunsWith,
  terminateTask,
  terminateTaskWith,
} from './service.js';

export {
  type ContractPreRejections,
  type PostWorkerResultInput,
  type PostWorkerResultOutcome,
  postWorkerResult,
  type RejectedResultFact,
  type RejectedResultProposal,
  type ResultFactRejectionReason,
  type ResultProposalRejectionReason,
} from './result.js';

export { ensureWorkerAgentPrincipal } from './agent-principal.js';

export {
  MAX_GATE_OBSERVATIONS_PER_WORKER_RUN,
  type RecordWorkerGateObservationInput,
  recordWorkerGateObservation,
} from './gate-observation.js';

export {
  type GetOrCreateWorkerRunSourceInput,
  findWorkerRunSource,
  getOrCreateWorkerRunSource,
} from './worker-run-source.js';

export {
  type ComputeChildHandleScopeInput,
  type ParentAuthority,
  type ParentHandleLineage,
  EMPTY_CAPABILITY_SCOPE,
  computeChildHandleScope,
  defaultWorkerCapabilities,
  resolveParentAuthority,
} from './handle-mint.js';

export {
  DAILY_COST_QUOTA_KEY,
  DEFAULT_QUOTA_VALUES,
  HARD_MAX_DEPTH,
  QUOTA_KEY_VALUES,
  type QuotaKey,
  type QuotaRow,
  type QuotaListEntry,
  type ResolvedQuotas,
  type SetQuotaInput,
  InvalidQuotaValueError,
  UnknownQuotaKeyError,
  isQuotaKey,
  listQuotas,
  resolveQuotas,
  setQuotaValue,
} from './quotas.js';

export {
  type ActionRequestEventSource,
  type RunTaskReaperResult,
  registerActionRequestRoutingConsumer,
  runTaskReaper,
} from './reaper.js';

export {
  type TaskRuntimeDeps,
  TaskRuntimeNotConfiguredError,
  configureTaskRuntime,
  getConfiguredTaskRuntime,
  resetTaskRuntimeForTests,
} from './runtime.js';

export {
  GoalStepClosedError,
  InvokeWorkerAttenuationError,
  InvokeWorkerDefinitionNotEnabledError,
  InvokeWorkerValidationError,
  QuotaExceededError,
  type QuotaViolationCode,
  TaskNotFoundError,
  type TaskRow,
  WorkerRunNotFoundError,
  type WorkerRunRow,
} from './types.js';

export {
  DEFAULT_LIST_CHAT_TURNS_LIMIT,
  MAX_LIST_CHAT_TURNS_LIMIT,
  type ChatTurnsPage,
  type ObjectiveOutcomeBasis,
  type ObjectiveOutcomeRecord,
  ObjectiveOutcomeConflictError,
  ObjectiveOutcomeForbiddenError,
  type ProcedureClaimRecord,
  type SkillLoadRecord,
  type TaskAttributions,
  type TurnAttributionRecord,
  decideOutcomeStep,
  listChatTurns,
  markTurnOutcome,
  readTaskAttributions,
  readTurnAttributions,
  recordProcedureFollowed,
  reportTaskOutcome,
} from './attribution.js';

export type { LoadedSkillRef, ResolvedRunSkills, TrialDraftRef } from './definition-content.js';
export { readDefinitionContent } from './definition-content.js';
export { type FactsUndeclaredBy, factsUndeclaredBy } from './fact-declaration.js';
export {
  type RunEnvironment,
  type RunRuntimeReport,
  type RunSpec,
  RunSpecSchema,
  environmentDigest,
  readRunEnvironment,
} from './run-fingerprint.js';

// S11 W1a E2-1 — `get_skill_stats`, read-time aggregation over the records the work left.
export { readDelegationStats } from './delegation-stats.js';
export { type StatsPeriod, inPeriodSql } from './stats-period.js';
export { readProcedureOutcomeHints, readProcedureStats } from './procedure-stats.js';
export { readSkillStats } from './skill-stats.js';
export { type CanReadGoal, readWorkerDefinitionStats } from './worker-definition-stats.js';
export {
  CombinationNotEligibleError,
  CombinationNotFoundError,
  readCombinationCandidates,
  proposeDefinitionFromCombination,
} from './combination-candidates.js';
export type {
  ProposeDefinitionFromCombinationInput,
  ProposedDefinitionFromCombination,
} from './combination-candidates.js';

export {
  type GateAccessContext,
  type WorkerContract,
  type WorkerRef,
  emptyWorkerHints,
  readGateAccessContext,
  readWorkerHints,
  workerContractOf,
  workerGateAccess,
  workerRefKey,
} from './worker-discovery.js';

export {
  type StoredToolCallCounts,
  type TaskToolCallsPage,
  type WorkerToolCallRow,
  listTaskToolCalls,
  storeWorkerToolCalls,
} from './tool-calls.js';
export { SKILL_PROMPT_MAX_CHARS, fitsInPromptAfter } from './skill-prompt.js';
export { recordSkillReads } from './skill-reads.js';
