/**
 * governance/approval/service: the ActionRequest state machine's public service surface (design
 * doc §5.1.4 ActionRequest, §5.4 I6/I7/I11/I13/I14, §5.5, §8.1/§8.2, §8.5; docs/development-
 * tasks.md S2.3). A thin barrel over this module's split-out files (design doc §7.10 file-size
 * guidance, "单文件 ≤ 600 行...超过即拆，不等重构") — every actual implementation lives in:
 *
 *   - `types.ts`      — `ActionRequestRow`, the DB-row mapper, `ActionRequestNotFoundError`/
 *                        `ApprovalScopeError`/`ActionRequestConcurrentTransitionError` (I6/I11
 *                        concurrency hardening — a subclass of `@nexttime/shared`'s
 *                        `IllegalTransition`).
 *   - `reads.ts`       — `getActionRequest`/`getActionRequestOrThrow` (lock-free),
 *                        `getActionRequestForUpdate`/`getActionRequestForUpdateOrThrow`
 *                        (`SELECT ... FOR UPDATE` — every governed mutator uses these, never the
 *                        lock-free pair), `listPendingForApprover` (I14), `listActionRequestsForApprover`
 *                        (S5.5 leftover 21 — the `list_action_requests` "审批历史" read, every status,
 *                        keyset-paginated) and `getActionRequestVisibleTo` (`get_action`) — both
 *                        under one visibility predicate (R-42: I14 or the requester),
 *                        `roleMayDecideActionRequests` (R-38), `listExecutableQueue` (drainer.ts's
 *                        lock-free queue read), `approverHasScope` (I14 precheck), `getOperationStats`
 *                        (S3.12 catalog-usage follow-up — the `get_operation_stats` capability's own
 *                        read, `application/gateway/gatekeeper-read-handlers.ts`).
 *   - `status-transition.ts` — `updateActionRequestStatusConditional`: the one conditional
 *                        `UPDATE ... WHERE status = $expected` every governed mutator uses to
 *                        actually change `status` — the correctness guarantee behind the locking
 *                        above (see that file's own doc comment).
 *   - `transition-log.ts` — `recordTransition`: the shared "write AuditRecord + outbox event for
 *                        one transition" helper (I11) every mutator below calls.
 *   - `request-action.ts` — `requestAction`: create + immediately resolve through the Policy
 *                        engine (`governance/policy`).
 *   - `decide.ts`      — `approveActionRequest`/`rejectActionRequest`: I14 precheck, the governed
 *                        transition, and the Approval Decision write (I7 amendment, PR #33).
 *   - `execution.ts`   — `expireActionRequest`/`expireOverduePendingApprovals` (reaper),
 *                        `listStaleExecutingActionRequests` (P1-3 stale-`executing` reaper scan),
 *                        `recordActionRequestReplayAttempt` (R-48 — the reaper's replay counter),
 *                        `startActionRequestExecution`/`markActionRequestExecuted`/
 *                        `markActionRequestFailed`/`compensateActionRequest` (called by
 *                        `drainer.ts` and `application/gateway`'s real Gatekeeper execution path),
 *                        `withdrawActionRequest` (S11 GO1, plan I-G9).
 *   - `await-decision.ts` — `awaitActionRequestResolution`: the `await_decision=true`
 *                        wait-until-timeout primitive (§8.2), decoupled from the DB/pool so it is
 *                        unit-testable with no Postgres and no real timers.
 *
 * Every function takes an already-open `PoolClient` (same convention as
 * `governance/capability/handles.ts`/`governance/llm-usage/service.ts`) except
 * `expireOverduePendingApprovals`, which opens its own short-lived per-row transactions (a
 * cross-workspace reaper scan, like `application/outbox/dispatcher.ts` and
 * `application/chat/recovery.ts`'s `interruptStaleRunningTurns`).
 */

export {
  ActionInDoubtError,
  type ActionInDoubtScope,
  ActionReconciliationForbiddenError,
  ActionReconciliationStateError,
  ActionRequestConcurrentTransitionError,
  ActionRequestExecutionConflictError,
  ActionRequestNotFoundError,
  ApprovalReasonRequiredError,
  ApprovalScopeError,
  NO_OPERATION_DEFINITION,
  SelfApprovalNotAllowedError,
  type ActionRequestRow,
} from './types.js';

export {
  type ActionRequestListPage,
  approverHasScope,
  countInFlightActionRequestsForGatekeeper,
  DEFAULT_ACTION_REQUEST_LIST_LIMIT,
  decodeActionRequestCursor,
  encodeActionRequestCursor,
  type ApprovalDecisionSummary,
  type GetOperationStatsFilter,
  getActionRequest,
  getActionRequestForUpdate,
  getActionRequestForUpdateOrThrow,
  getActionRequestOrThrow,
  getActionRequestVisibleTo,
  getOperationStats,
  type ListActionRequestsFilter,
  listActionRequestsForApprover,
  listActionRequestsMadeFor,
  listExecutableQueue,
  listPendingForApprover,
  MAX_ACTION_REQUEST_LIST_LIMIT,
  type OperationStatsRow,
  readApprovalDecisions,
  roleMayDecideActionRequests,
} from './reads.js';

export {
  type ExecutingStepAction,
  type StepActionOutcome,
  type UnresolvedStepAction,
  type WithdrawableStepAction,
  listExecutingStepActions,
  listStepActionOutcomes,
  listStepsActionOutcomes,
  readStepActionOutcome,
  listUnresolvedStepActions,
  lockWithdrawableStepActions,
  withdrawStepActions,
} from './step-actions.js';

export {
  type UpdateActionRequestStatusInput,
  updateActionRequestStatusConditional,
} from './status-transition.js';

export { type RecordTransitionParams, recordTransition } from './transition-log.js';

export {
  type ActionRequestFailureReason,
  type ActionRequestInDoubt,
  type ActionRequestQueueBlocker,
  type ActionRequestWaitingState,
  readActionRequestFailureReasons,
  readActionRequestWaitingStates,
  readActionRequestsInDoubt,
  readQueueBlockers,
} from './waiting-state.js';

export { SHOWN_REASON_MAX, shownAuditReason } from './shown-reason.js';

export {
  type RequestActionInput,
  STEP_IDEMPOTENCY_KEY_PREFIX,
  evaluateRequest,
  requestAction,
  stepIdempotencyKey,
} from './request-action.js';

export {
  RECONCILIATION_NOTE_MAX,
  type ReconcileActionRequestInput,
  type ReconcileActionRequestResult,
  type RecordObservedReconciliationInput,
  reconcileActionRequest,
  recordObservedReconciliation,
} from './reconcile.js';

export {
  RECONCILE_CHECK_ERROR_MAX,
  type ReconcileCheckAuditContext,
  type ReconcileCheckRow,
  claimReconcileCheck,
  deferReconcileCheck,
  ensureReconcileCheck,
  lockReconcileCheck,
  readReconcileChecks,
  settleReconcileCheck,
} from './reconcile-checks.js';

export {
  type DecideActionRequestInput,
  approveActionRequest,
  assertMayApprove,
  rejectActionRequest,
  rejectPendingActionRequestsOfGate,
} from './decide.js';

export {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_MAX_REPLAY_ATTEMPTS,
  DEFAULT_STALE_EXECUTING_TIMEOUT_MS,
  ACTION_REQUEST_IN_DOUBT_AUDIT_ACTION,
  type ActionRequestActorOptions,
  type DrainableGatekeeper,
  type ExpireOverdueOptions,
  type MarkExecutedOptions,
  type MarkFailedOptions,
  type MinimalPool,
  type StaleExecutingScanOptions,
  WITHDRAWABLE_ACTION_REQUEST_STATUSES,
  type WithdrawOptions,
  compensateActionRequest,
  expireActionRequest,
  expireOverduePendingApprovals,
  listDistinctExecutableGatekeepers,
  listStaleExecutingActionRequests,
  markActionRequestExecuted,
  markActionRequestFailed,
  reasonAuditFields,
  recordActionRequestInDoubt,
  recordActionRequestReplayAttempt,
  resultAuditFields,
  startActionRequestExecution,
  withdrawActionRequest,
} from './execution.js';

export {
  type AwaitActionRequestResolutionOptions,
  awaitActionRequestResolution,
} from './await-decision.js';
