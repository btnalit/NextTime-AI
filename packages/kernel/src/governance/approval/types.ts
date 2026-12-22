import { IllegalTransition } from '@nexttime/shared';
import type {
  ActionRequestFailureKind,
  ActionRequestReconciliation,
  ActionRequestStatus,
  ActionTarget,
  BlastRadius,
  PolicyDecision,
} from '@nexttime/shared';

/**
 * governance/approval/types: the `ActionRequestRow` shape every other file in this module reads
 * and writes (migrations/governance/0003_action_requests.sql), plus the DB-row mapper and the two
 * error classes callers of this module are expected to catch. Split out from `service.ts` per the
 * design doc's own file-size guidance (§7.10 "单文件 ≤ 600 行...超过即拆，不等重构").
 */

export interface ActionRequestRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly status: ActionRequestStatus;
  readonly gatekeeperId: string;
  readonly actionKind: string;
  readonly resourceScope: string | null;
  readonly blastRadius: BlastRadius;
  readonly policyDecision: PolicyDecision | null;
  readonly approvalDecisionId: string | null;
  readonly awaitDecision: boolean;
  readonly onBehalfOf: string;
  readonly parentWorkerRunId: string | null;
  readonly actorRuntime: string;
  readonly idempotencyKey: string | null;
  readonly requestedAt: Date;
  /** Set once, by `execution.ts`'s `startActionRequestExecution` (`auto_approved|approved ->
   *  executing`) — migrations/governance/0006_action_request_executing_at.sql. The staleness
   *  anchor `application/gateway/action-executor.ts`'s `reapStaleExecutingActionRequests` (P1-3
   *  fix) scans on, deliberately distinct from `requestedAt` (see that migration's own doc
   *  comment for why `requestedAt` cannot serve this purpose). */
  readonly executingAt: Date | null;
  readonly executedAt: Date | null;
  readonly failedAt: Date | null;
  /** S11 GO1 (migrations/governance/0021_action_request_withdraw_failure_kind.sql): why a `failed`
   *  (or later `compensated`) row failed — `not_delivered` / `refused` / `outcome_unknown`
   *  (`@nexttime/shared`'s `ACTION_REQUEST_FAILURE_KIND_VALUES` has what each means). `null` on
   *  every other status (a DB CHECK). Whatever acts on a failure splits on this column, never on
   *  the reason text in the audit payload. */
  readonly failureKind: ActionRequestFailureKind | null;
  /** The Operation call's own arguments (migrations/governance/0004_action_request_params.sql,
   *  S2.4) — `ActionExecutor.execute()` (`application/gateway/action-executor.ts`) needs these
   *  again at `apply` time, which may run in a different transaction than `request_action` (auto-
   *  approval executes inline; a `pending_approval` row is applied later by the drainer). */
  readonly params: Record<string, unknown>;
  /** `governance/policy/engine.ts`'s `evaluate()` own `requesterCanApprove` result, persisted at
   *  request time (authority-tightening fix, review job 652a4abc item 3: "persist
   *  requester_can_approve on ActionRequests and reject self-approval ... for high-blast
   *  requests") — migrations/governance/0007_action_request_requester_can_approve.sql.
   *  `decide.ts`'s `assertApproverScope` reads this back to refuse `approver === on_behalf_of`
   *  when it is `false` (I8 §5.8 "blast_radius=high 默认 requester_can_approve=false，工作区可覆盖").
   *  Nullable: rows written before this migration have no value on file — treated as permissive
   *  (self-approval not blocked) rather than retroactively locking out a historical row this fix
   *  never evaluated; every row `request-action.ts` writes going forward always sets it. */
  readonly requesterCanApprove: boolean | null;
  /** Legacy K (migrations/governance/0019_action_request_operation_digest.sql): the digest of the
   *  Operation definition this request was made against — what the executor tells the gate was
   *  approved. `NO_OPERATION_DEFINITION` for an unpublished Operation (I17) with no draft to name;
   *  `null` only on a row written before that migration (or by the previous release). */
  readonly operationDigest: string | null;
  /** S11 GO1 (migrations/governance/0022_action_request_step_run.sql): the StepRun this request was
   *  raised in — copied from the requesting Worker's Task at creation, never changed. `null` for a
   *  request outside a goal and for every human request. */
  readonly stepRunId: string | null;
  /** S11 GO3c (migrations/governance/0023): on a `failed` + `outcome_unknown` row, what was found
   *  when it was reconciled (`effect_seen` / `effect_absent`), with the Decision behind it — both
   *  `null` until then, and recorded once (`reconcile.ts`). */
  readonly reconciliation: ActionRequestReconciliation | null;
  readonly reconciliationDecisionId: string | null;
  /** S11 GO3c: the requester's Decision to run the same request again (only after
   *  `effect_absent`) — the step's next request with the same identity is then a new row (I-G4,
   *  `request-action.ts`). `null` otherwise; recorded once. */
  readonly reexecuteDecisionId: string | null;
  /** S11 GO12 (migrations/governance/0030_action_request_target.sql): the one instance this request
   *  acts on — taken when it was made from the Operation version then published and its own params
   *  (`@nexttime/shared` `actionTargetOf`), never changed. `null`: it acts on the whole Gatekeeper,
   *  and is ordered against every request of it (I-Q1, `queue.ts`) — every request made before
   *  that migration, and every one whose Operation declares no target or was not published (I17). */
  readonly target: ActionTarget | null;
  /** Legacy 701, I-GA3 (migrations/governance/0044_action_request_gate_endpoint_key.sql): the
   *  Gatekeeper's address when this request was made, in the kernel's one gate-address spelling
   *  (`normalizeGateEndpoint`) — written once, never changed. The executor runs it only at that
   *  address (`gate_address_changed` otherwise). `null`: a request made before that migration on a
   *  gate whose address was not on file, or by the previous release — run at the current address,
   *  as before. */
  readonly gateEndpointKey: string | null;
}

/** D-12: the statuses a derived key still dedupes against — the non-terminal states of
 *  `ACTION_REQUEST_TRANSITIONS` (`executed` counts as terminal: the operation has run, even though
 *  `verify` can follow). Must match governance 0014's in-flight index predicate. Also the requests
 *  of a gate an address change counts (legacy 701, `countInFlightActionRequestsForGatekeeper`) and
 *  governance 0044's backfill names. */
export const IN_FLIGHT_ACTION_REQUEST_STATUSES: readonly ActionRequestStatus[] = [
  'proposed',
  'policy_evaluated',
  'auto_approved',
  'pending_approval',
  'approved',
  'executing',
];

/** Legacy K: `ActionRequestRow.operationDigest` of a request made against no definition at all —
 *  an unpublished Operation (I17) with no draft. Not a digest (those are `sha256:…`), and never sent
 *  to a gate: the executor refuses the row, so a definition published after the approval is not run
 *  in its name (review of #538). Kept apart from `null`, a row from before digests were recorded. */
export const NO_OPERATION_DEFINITION = 'none';

export interface ActionRequestDbRow {
  workspace_id: string;
  id: string;
  status: ActionRequestStatus;
  gatekeeper_id: string;
  action_kind: string;
  resource_scope: string | null;
  blast_radius: BlastRadius;
  policy_decision: PolicyDecision | null;
  approval_decision_id: string | null;
  await_decision: boolean;
  on_behalf_of: string;
  parent_worker_run_id: string | null;
  actor_runtime: string;
  idempotency_key: string | null;
  requested_at: Date;
  executing_at: Date | null;
  executed_at: Date | null;
  failed_at: Date | null;
  failure_kind: ActionRequestFailureKind | null;
  params: Record<string, unknown>;
  requester_can_approve: boolean | null;
  operation_digest: string | null;
  step_run_id: string | null;
  reconciliation: ActionRequestReconciliation | null;
  reconciliation_decision_id: string | null;
  reexecute_decision_id: string | null;
  target: ActionTarget | null;
  gate_endpoint_key: string | null;
}

export function mapActionRequestRow(row: ActionRequestDbRow): ActionRequestRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    status: row.status,
    gatekeeperId: row.gatekeeper_id,
    actionKind: row.action_kind,
    resourceScope: row.resource_scope,
    blastRadius: row.blast_radius,
    policyDecision: row.policy_decision,
    approvalDecisionId: row.approval_decision_id,
    awaitDecision: row.await_decision,
    onBehalfOf: row.on_behalf_of,
    parentWorkerRunId: row.parent_worker_run_id,
    actorRuntime: row.actor_runtime,
    idempotencyKey: row.idempotency_key,
    requestedAt: row.requested_at,
    executingAt: row.executing_at,
    executedAt: row.executed_at,
    failedAt: row.failed_at,
    failureKind: row.failure_kind,
    params: row.params,
    requesterCanApprove: row.requester_can_approve,
    operationDigest: row.operation_digest,
    stepRunId: row.step_run_id,
    reconciliation: row.reconciliation,
    reconciliationDecisionId: row.reconciliation_decision_id,
    reexecuteDecisionId: row.reexecute_decision_id,
    target: row.target,
    gateEndpointKey: row.gate_endpoint_key,
  };
}

export const ACTION_REQUEST_ROW_COLUMNS =
  'workspace_id, id, status, gatekeeper_id, action_kind, resource_scope, blast_radius, ' +
  'policy_decision, approval_decision_id, await_decision, on_behalf_of, parent_worker_run_id, ' +
  'actor_runtime, idempotency_key, requested_at, executing_at, executed_at, failed_at, ' +
  'failure_kind, params, requester_can_approve, operation_digest, step_run_id, reconciliation, ' +
  'reconciliation_decision_id, reexecute_decision_id, target, gate_endpoint_key';

export class ActionRequestNotFoundError extends Error {
  constructor(workspaceId: string, actionRequestId: string) {
    super(`ActionRequest not found: workspace ${workspaceId}, id ${actionRequestId}`);
    this.name = 'ActionRequestNotFoundError';
  }
}

/** I14: the approver holds no active `capability_grants` row (nor the workspace-owner override)
 *  covering an ActionRequest's `action_kind` × `resource_scope`. Declared locally (not reused from
 *  `application/gateway/authorize.ts`'s `ForbiddenError`) because governance may not depend on the
 *  application layer (§7.10) — `interfaces/http/capability-route.ts`'s `mapCapabilityError` maps
 *  this to HTTP 403 alongside `ForbiddenError` (this task's own addition to that file). */
export class ApprovalScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalScopeError';
  }
}

/**
 * S6-A C25 (docs/console-completion-plan.md §5.8 "确认态", §12 item 6 "高影响必填、中低可选，内核强制"):
 * `approve` on a `blast_radius = 'high'` ActionRequest without a non-blank `reason`. Enforced in
 * `decide.ts`'s `approveActionRequest` — the one place the row's blast radius is read under the
 * row lock — never only in the console, which any API caller could bypass. Maps to HTTP 400 /
 * WS invalid-params with `code = 'reason_required'` (`interfaces/http/capability-route.ts`'s
 * `mapCapabilityError`, `interfaces/ws/rpc.ts`'s `mapDispatchError`).
 */
export class ApprovalReasonRequiredError extends Error {
  readonly code = 'reason_required' as const;
  readonly actionRequestId: string;
  constructor(actionRequestId: string) {
    super(
      `approve: ActionRequest ${actionRequestId} has blast_radius "high" — a non-blank \`reason\` is required`,
    );
    this.name = 'ApprovalReasonRequiredError';
    this.actionRequestId = actionRequestId;
  }
}

/** I8/§5.8 (authority-tightening fix, review job 652a4abc item 3): the approver is the same
 *  principal the ActionRequest was made `on_behalf_of`, and `requesterCanApprove` is `false` for
 *  this row (defaults `false` for `blast_radius='high'`, workspace-overridable either way —
 *  `governance/policy/engine.ts`'s `resolveRequesterCanApprove`). Extends `ApprovalScopeError`
 *  (not a fresh top-level class) so every existing `instanceof ApprovalScopeError` mapping
 *  (`interfaces/http/capability-route.ts`, `interfaces/ws/rpc.ts` — both 403) already covers it
 *  with no new mapping branch, the same pattern `MetaOntologyWriteForbiddenError extends
 *  ForbiddenError` uses one layer up. */
export class SelfApprovalNotAllowedError extends ApprovalScopeError {
  readonly actionRequestId: string;
  constructor(actionRequestId: string, principalId: string) {
    super(
      `principal ${principalId} may not approve/reject its own ActionRequest ${actionRequestId} (requester_can_approve=false, I8)`,
    );
    this.name = 'SelfApprovalNotAllowedError';
    this.actionRequestId = actionRequestId;
  }
}

/**
 * R-17 (maintainer decision D-06, docs/code-review-2026-10-02.md; I8 — `high` is never
 * auto-approved, so it must not be automated through a service key either): `approve`/`reject`
 * by a Principal that is not a person (`principals.kind` ≠ `'human'` — in practice a service
 * Principal's API key, which also authenticates on the human channel) on an ActionRequest only a
 * person may decide: `blast_radius = 'high'`, or an Operation that is not `auto_approvable` (an
 * unpublished one counts as not, I17). Thrown by `decide.ts`'s
 * `assertPersonDecidesWhenRequired`. Extends `ApprovalScopeError` for the same reason
 * `SelfApprovalNotAllowedError` does: every existing `instanceof ApprovalScopeError` mapping (HTTP
 * 403 / WS FORBIDDEN, code `forbidden`) already covers it, so the wire vocabulary is unchanged.
 */
export class HumanDecisionRequiredError extends ApprovalScopeError {
  readonly actionRequestId: string;
  constructor(
    actionRequestId: string,
    principalId: string,
    event: 'approve' | 'reject',
    why: string,
  ) {
    super(
      `${event}: a person must approve or reject high-impact or non-auto-approvable requests — ActionRequest ${actionRequestId} ${why}, and principal ${principalId} is not a human Principal (I8)`,
    );
    this.name = 'HumanDecisionRequiredError';
    this.actionRequestId = actionRequestId;
  }
}

/**
 * I6/I11 concurrency hardening: thrown by `status-transition.ts`'s
 * `updateActionRequestStatusConditional` when its conditional `UPDATE ... WHERE status =
 * $expectedStatus` affects 0 rows — i.e. the row's status was no longer what the caller last read
 * it as, because another transaction transitioned it first. Extends `IllegalTransition` (same
 * `@nexttime/shared` class every other illegal-transition path already throws) so every existing
 * `instanceof IllegalTransition` check (409 mapping in `interfaces/http/capability-route.ts` /
 * `interfaces/ws/rpc.ts`, this task's own DB-integration tests) keeps working without a new
 * mapping branch — this is a *more specific* instance of "no legal edge from where the row
 * actually is", not a different failure class.
 *
 * In practice this fires only when a caller skipped `reads.ts`'s `getActionRequestForUpdate`
 * (`SELECT ... FOR UPDATE`) before transitioning: with that lock held, a second concurrent caller
 * blocks until the first commits, then re-reads the *already-updated* status and fails earlier —
 * at the ordinary `transition()` table-lookup step, with a plain `IllegalTransition` — before ever
 * reaching this conditional UPDATE. This class exists so that even a future code path that forgets
 * the lock still cannot double-write a row (defense in depth, not the primary mechanism).
 */
export class ActionRequestConcurrentTransitionError extends IllegalTransition {
  readonly actionRequestId: string;

  constructor(actionRequestId: string, expectedStatus: string, attemptedStatus: string) {
    super('ActionRequest', expectedStatus, `transition_to_${attemptedStatus}`);
    this.name = 'ActionRequestConcurrentTransitionError';
    this.actionRequestId = actionRequestId;
    this.message = `ActionRequest ${actionRequestId}: concurrent transition — expected status "${expectedStatus}" but the conditional UPDATE to "${attemptedStatus}" affected 0 rows (another transaction changed it first)`;
  }
}

/** SQLSTATE `governance/0031`'s `action_requests_execution_guard` raises when a row would enter
 *  `executing` beside a conflicting `executing` row of its Gatekeeper (STATUS legacy 565). */
export const EXECUTION_CONFLICT_SQLSTATE = 'NTQ01';

/** SQLSTATE the same guard raises for a start in a transaction that is not READ COMMITTED, where
 *  its read could miss a start committed while it waited for the lock (review #493 on #881). Not
 *  mapped: a database or role `default_transaction_isolation` to fix, not a race to retry, so
 *  the drain fails loudly instead of reading the queue again. */
export const EXECUTION_ISOLATION_SQLSTATE = 'NTQ02';

/**
 * STATUS legacy 565: the row may not start now — another request of its Gatekeeper that conflicts
 * with it (I-Q1) is `executing`, a fact only the database sees in time (`governance/0031`'s
 * header: a row that commits after a conflicting later-stamped one has started, or two drains
 * reading at different moments). Nothing was written; the row keeps its status. An
 * `IllegalTransition` like {@link ActionRequestConcurrentTransitionError}, so every drain trigger
 * treats it as "someone else is working this queue" and reads the queue again, where
 * `planGatekeeperQueue` holds the row back by that `executing` row.
 */
export class ActionRequestExecutionConflictError extends IllegalTransition {
  readonly actionRequestId: string;

  constructor(actionRequestId: string, fromStatus: string) {
    super('ActionRequest', fromStatus, 'start_execution');
    this.name = 'ActionRequestExecutionConflictError';
    this.actionRequestId = actionRequestId;
    this.message = `ActionRequest ${actionRequestId}: may not start — a conflicting request of its gatekeeper is executing`;
  }
}

/** Where the earlier request {@link ActionInDoubtError} names was made: the goal step (S11 GO3c),
 *  or — outside a goal — the segments of the continuation chain before the one Task `taskId` is
 *  part of (legacy 967 W3-3d). */
export type ActionInDoubtScope =
  | { readonly kind: 'step'; readonly stepRunId: string }
  | { readonly kind: 'chain'; readonly taskId: string };

/**
 * S11 GO3c (plan §3.3 I-G4: "同一 Operation 在本步骤有结果不明的动作时，先核对完再放行同类请求"): a
 * Worker acting for a goal step asked for an Operation while an earlier request of the same
 * Operation in that step has an unknown outcome nobody has reconciled yet — it may have run, and
 * another call of the same Operation could do its effect twice. Nothing was created. The step waits
 * for that reconciliation (`waiting(reconcile)`); a person records what they found.
 *
 * Legacy 967 stage 3 (W3-3d, design §4.6 「执行类请求」): the same rule for work that continues
 * earlier work outside a goal, with the chain's earlier segments in place of the step (`scope.kind
 * 'chain'`). A request outside a goal has no reconciliation of its own, so the chain makes no other
 * request of that Operation; the Worker reports it as unfinished, and the person who reads the
 * result decides.
 *
 * An `IllegalTransition` (409 `illegal_transition` on both the HTTP and WS routes), like
 * `GoalStepClosedError`: a well-formed request the step's (or chain's) current state forbids.
 */
export class ActionInDoubtError extends IllegalTransition {
  readonly scope: ActionInDoubtScope;
  readonly inDoubtActionRequestId: string;

  constructor(scope: ActionInDoubtScope, inDoubtActionRequestId: string) {
    super('ActionRequest', 'outcome_unknown', 'request_same_operation');
    this.name = 'ActionInDoubtError';
    this.scope = scope;
    this.inDoubtActionRequestId = inDoubtActionRequestId;
    this.message =
      scope.kind === 'step'
        ? `request_action: an earlier request of this Operation in goal step ${scope.stepRunId} (ActionRequest ${inDoubtActionRequestId}) has an unknown outcome; it must be reconciled before the step makes another request of the same Operation (I-G4)`
        : `request_action: an earlier request of this Operation in the work Task ${scope.taskId} carries on (ActionRequest ${inDoubtActionRequestId}) has an unknown outcome — it may have taken effect, and another request of the same Operation could repeat it; this work makes no other request of that Operation: report it as unfinished, for a person to check`;
  }
}

/**
 * S11 GO3c: a reconciliation or re-execute decision the request's state does not allow
 * (`reconcile.ts`) — the request is not `failed` + `outcome_unknown`, a finding (or a re-execute
 * decision) is already recorded, or re-executing without an `effect_absent` finding. An
 * `IllegalTransition` (409). The database guard (governance/0023) refuses the same writes.
 */
export class ActionReconciliationStateError extends IllegalTransition {
  readonly actionRequestId: string;
  constructor(
    actionRequestId: string,
    from: string,
    event: 'reconcile' | 'reexecute',
    why: string,
  ) {
    super('ActionRequest', from, event);
    this.name = 'ActionReconciliationStateError';
    this.actionRequestId = actionRequestId;
    this.message = `${event}: ActionRequest ${actionRequestId} ${why}`;
  }
}

/**
 * S11 GO3c: a decider who may not make this decision — a finding is the requester's or a workspace
 * owner's, a re-execute the requester's alone, and both a person's (a human Principal still
 * enabled), read from `principals`, never from the caller. Extends `ApprovalScopeError`, so the
 * existing 403 mappings cover it. The database guard (governance/0023) checks the same.
 */
export class ActionReconciliationForbiddenError extends ApprovalScopeError {
  readonly actionRequestId: string;
  constructor(actionRequestId: string, message: string) {
    super(`ActionRequest ${actionRequestId}: ${message}`);
    this.name = 'ActionReconciliationForbiddenError';
    this.actionRequestId = actionRequestId;
  }
}
