import { IllegalTransition } from '@nexttime/shared';
import { z } from 'zod';
import {
  GateConnectionSecretsUnavailableError,
  GatekeeperClientError,
  GatekeeperTimeoutError,
  gateRefusalOf,
} from '../../adapters/gatekeeper-client/index.js';
import { OutboundTargetRefusedError } from '../../adapters/outbound-target/index.js';
import {
  AdminAgentRefused,
  AdminAgentRoleNotStoredError,
  AdminAgentTargetsInvalidError,
  AdminAgentTrialWorkspaceNotFoundError,
} from '../../application/admin-agent/index.js';
import { AttachmentError } from '../../application/attachment/index.js';
// S11 P1: the ChangePlan core's refusals (application/change-plan), same direct import.
import {
  AdminProposalCredentialError,
  AdminProposalInvalidError,
  AdminProposalNotFoundError,
  AdminProposalNotOpenError,
  AdminProposalPackMismatchError,
  AdminProposalQuotaExceededError,
  AdminProposalRoleMismatchError,
  AdminProposalSegmentBlockedError,
  AdminProposalSegmentIsPackInstallError,
  AdminProposalSegmentNotFoundError,
  AdminProposalSegmentNotOpenError,
  AdminProposalSegmentUnchangedError,
  AdminProposalTargetNoLongerChosenError,
  AdminProposalTargetNotChosenError,
  AdminProposalTargetRejectedRepeatedlyError,
  AdminProposalTargetUnavailableError,
  ChangeApplierNotAPersonError,
  ChangeConfirmationRequiredError,
  ChangePlanChangedError,
  ChangeRollbackConflictError,
  ChangeSegmentNotFoundError,
  ChangeSegmentRolledBackError,
  ChangeSegmentSupersededError,
  ChangeVerificationChangedError,
  ChangeVerificationCooldownError,
  DependentSegmentsAppliedError,
  PlatformChangeDriftedError,
  PlatformChangeSegmentNotFoundError,
  PlatformChangeSegmentRolledBackError,
  PlatformSegmentBlockedError,
  PlatformSegmentChangedError,
  PlatformSegmentNotAppliedError,
  PlatformSegmentNotFoundError,
} from '../../application/change-plan/index.js';
import {
  ChatArchivedError,
  ChatNotFoundError,
  IdempotencyKeyReusedError,
  TurnAlreadyRunningError,
} from '../../application/chat/index.js';
import {
  EvaluationContentWithheldError,
  EvaluationProbeHoldError,
} from '../../application/eval-seal/index.js';
// S10 E3-1a: an evaluation suite's refusals, imported directly like the domain errors around.
import {
  DraftCheckFailedError,
  EvalFixtureGateInUseError,
  EvalRunNotFoundError,
  EvalSkillNotADraftError,
  EvalSuiteInputError,
  EvalSuiteNameTakenError,
  EvalSuiteNotFoundError,
  EvalSuiteStateError,
  EvaluationBudgetExhaustedError,
  EvaluationBudgetInsufficientError,
  EvaluationChangedError,
  EvaluationReviewRequiredError,
} from '../../application/eval/index.js';
// NoActiveTurnError/TurnNotFoundError: see capability-route.ts's own comment on this same import
// — exported by handlers.ts but not re-exported by gateway/index.ts's curated surface; that one-
// line addition is inside application/gateway/**, outside this task's file ownership.
import { NoActiveTurnError, TurnNotFoundError } from '../../application/gateway/handlers.js';
import {
  AgentProfileValidationError,
  CapabilityNotFoundError,
  CapabilityNotImplementedError,
  ConflictNotFoundError,
  ConnectionCredentialRequiredError,
  ConnectionManifestFetchError,
  ConnectionSecretConflictError,
  ConnectionSecretExpiredError,
  ConnectionSecretInUseError,
  ConnectionSecretInvalidError,
  ConnectorNotSelfServeError,
  DecisionNotFoundError,
  DecisionQuerySinceInvalidError,
  DecisionReferenceError,
  ExplainNodeNotFoundError,
  FactHasNoEvidenceError,
  FactNotActiveError,
  FactNotFoundError,
  ForbiddenError,
  GateAddressChangeError,
  GateDetachmentError,
  GatekeeperDetachedError,
  GatekeeperLandingRefusedError,
  GatekeeperNotFoundError,
  HandleRevokeError,
  InvalidCapabilityParamsError,
  MetaOntologyObjectWriteError,
  ModelsCatalogUnavailableError,
  NameTooLongError,
  ObservationIdentityError,
  OntologyBaseMovedError,
  OntologyChangeValidationError,
  OntologyDraftNotFoundError,
  OntologyFamilyReservedError,
  OntologyLinkEndpointError,
  OntologyLinkEndpointOutsideRequiresError,
  OntologyNameInvalidError,
  OntologyNamespaceConflictError,
  OntologyViolationError,
  PrincipalNotFoundError,
  PrincipalOperationRefusedError,
  SourceIdentityConflictError,
  SourceNotFoundError,
  SupersedeIdentityMismatchError,
  UnauthorizedError,
  UnknownOperationError,
  UnstorableTextError,
  WorkerResultValidationError,
} from '../../application/gateway/index.js';
// S11 GO5a: the `goal` reads' not-found errors, imported directly like the domain errors around.
import {
  GoalPlanValidationError,
  GoalRefutationNotFoundError,
  GoalRevisionNotFoundError,
  GoalRunForbiddenError,
  GoalRunInputError,
  GoalRunNotFoundError,
  GoalRunStateError,
  ProposedGoalLimitError,
  StepApprovalChangedError,
  StepApprovalNotFoundError,
  StepTrialChangedError,
  TurnAlreadyProposedGoalError,
} from '../../application/goal/index.js';
// S11 P1-C: a domain module's error, imported directly like the two above.
import {
  AdminProposalPackNotExportableError,
  PackDependencyUnmetError,
  PackNotFoundError,
} from '../../application/packs/index.js';
// P-B2b: same direct-import convention as the comment above — application/platform/modules.ts is a
// domain module, not re-exported by application/gateway/index.ts's curated surface.
import {
  ModuleConfirmRequiredError,
  ModuleNotFoundError,
} from '../../application/platform/modules.js';
import {
  CombinationNotEligibleError,
  CombinationNotFoundError,
  InvalidQuotaValueError,
  InvokeWorkerAttenuationError,
  InvokeWorkerDefinitionNotEnabledError,
  InvokeWorkerValidationError,
  ObjectiveOutcomeConflictError,
  ObjectiveOutcomeForbiddenError,
  QuotaExceededError,
  TaskNotFoundError,
  TaskOutputRejectedError,
  TaskRuntimeNotConfiguredError,
  UnknownQuotaKeyError,
} from '../../application/task/index.js';
import { TriggerError } from '../../application/trigger/index.js';
import {
  DraftEvaluatingError,
  DraftNotDiscardableError,
  EntryTemplateChangedError,
  EntryTemplateCurrentError,
  FamilyDraftPendingError,
  ProcedureNotFoundError,
  ProcedureStepReferenceError,
  ProcedureTemplateError,
  ReplacedDraftNotPendingError,
  SkillFamilyNameChangedError,
  SkillNameConflictError,
  SkillNotFoundError,
  SkillValidationError,
  WorkerDefinitionKindMismatchError,
  WorkerDefinitionNotFoundError,
  WorkerDefinitionNotPublishedError,
  WorkerDefinitionReferenceError,
  WorkerDefinitionSupersededError,
  WorkerDefinitionValidationError,
} from '../../application/worker/index.js';
import {
  ActionRequestNotFoundError,
  ApprovalReasonRequiredError,
  ApprovalScopeError,
} from '../../governance/approval/index.js';
import {
  GrantNotFoundError,
  HandleIssuanceError,
  HandleRevoked,
  NotProposerError,
  ReviewedDraftChangedError,
  ReviewedVersionChangedError,
  ScopeValidationError,
} from '../../governance/capability/index.js';
import {
  ConnectionParamsCarryCredentialsError,
  ConnectionRequestIsGateEnableError,
  ConnectionRequestNotFoundError,
} from '../../governance/connections/index.js';
import {
  AbsentAnswersReviewRequiredError,
  OperationDeclaresGateOwnedParamsError,
  OperationDefinitionUnreadableError,
  OperationDraftChangedError,
  OperationIdentityConflictError,
  OperationNameInvalidError,
  OperationNotFoundError,
  OperationTargetInvalidError,
} from '../../governance/gatekeepers/index.js';
import {
  HighBlastRadiusAutoApproveError,
  SetPolicyValidationError,
} from '../../governance/policy/index.js';
import {
  CredentialReviewRequiredError,
  ObserveParamsCarryCredentialsError,
  RedactedTextSubmittedError,
  TextCarriesCredentialsError,
} from '../../governance/redaction/index.js';
import {
  AUTHORITY_CHANGED_MESSAGE,
  isPgInvalidTextRepresentation,
} from '../http/capability-route.js';

/**
 * interfaces/ws/rpc: JSON-RPC 2.0 message shapes and error-code mapping for `/ws` (design doc
 * §9.4; docs/development-tasks.md S1.4 deliverable 4). Pure — no IO, no Fastify/`ws` types —
 * `server.ts` is the only caller.
 *
 * Wire contract: every request the client sends is `{jsonrpc:"2.0", id, method, params}` and gets
 * exactly one `{jsonrpc:"2.0", id, result}` or `{jsonrpc:"2.0", id, error:{code,message}}` reply.
 * Server-initiated pushes carry no `id`: `{jsonrpc:"2.0", method, params}`, where `method` is the
 * platform event's own `type` (`chat.message` / `chat.stream` / `chat.metadata` / `action.pending`
 * / `action.updated` / `task.updated` / CB7's `notification.created`, packages/shared/src/events.ts)
 * and `params` is that event object verbatim (including its own `type` field — redundant with
 * `method`, kept anyway so a client can validate `params` alone against `PlatformEventSchema`
 * without consulting `method`).
 */

export const JsonRpcIdSchema = z.union([z.string(), z.number(), z.null()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcRequestSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: JsonRpcIdSchema,
    method: z.string().min(1),
    params: z.unknown().optional(),
    /** Leftover 87, additive and optional: this call's correlation id — the WebSocket analogue of
     *  the HTTP `x-correlation-id` header (all frames share one upgrade request, so a header
     *  cannot carry a per-call id). Invalid or absent → the kernel mints one for the call
     *  (`@nexttime/shared` `isValidCorrelationId`); never a reason to reject the frame — hence
     *  `unknown`, not `string`: a number or null here must not turn the frame into PARSE_ERROR. */
    correlationId: z.unknown().optional(),
  })
  .strict();
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly result: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly error: { readonly code: number; readonly message: string };
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: unknown;
}

export function successResponse(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return { jsonrpc: '2.0', id, result };
}

export function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcErrorResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function notification(method: string, params?: unknown): JsonRpcNotification {
  return params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
}

/** Custom error codes, in the JSON-RPC-reserved `-32000..-32099` "server error" band, alongside
 *  the four standard codes this server also uses. */
export const WS_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  FORBIDDEN: -32002,
  NOT_IMPLEMENTED: -32003,
  NOT_FOUND: -32004,
  /** §9.4 "进行中时 send_chat_message 被拒" — the WS-transport equivalent of the task brief's "HTTP
   *  409" (interfaces/http/capability-route.ts is out of this task's ownership, so only this
   *  transport gets a distinct code — see the PR body "假设与偏离" for the HTTP-side deviation). */
  TURN_ALREADY_RUNNING: -32010,
  /** governance/approval I6 ("ActionRequest 只沿转移表走") — a status the row is not currently in
   *  (e.g. approving an already-approved ActionRequest); mirrors HTTP 409 (S2.3). */
  ILLEGAL_TRANSITION: -32011,
  /** S2.7 I18 (docs/development-tasks.md S2.7) — mirrors HTTP 429. The WS wire shape has no room
   *  for a separate stable string code the way HTTP's `error.code` does (interfaces/http/
   *  capability-route.ts's `mapCapabilityError` carries `QuotaExceededError.code` — `depth_exceeded`
   *  / `concurrency_exceeded` / `daily_cost_exceeded` — verbatim there); over WS every quota
   *  violation shares this one numeric code, and the readable `message` (still `err.message`
   *  verbatim) is what an entry agent relays. */
  QUOTA_EXCEEDED: -32012,
  /** S2.7 — mirrors HTTP 403 `attenuation_denied` ("入口 Handle 请求含 execute 的子 Handle 被拒"). */
  ATTENUATION_DENIED: -32013,
  /** S2.13 — mirrors HTTP 502/504 (`gatekeeper_error` / `gatekeeper_timeout` /
   *  `manifest_fetch_failed`): a Gatekeeper instance or manifest URL `create_connection` talked to
   *  inline failed or timed out. Not INTERNAL_ERROR — the kernel is fine, the upstream is not. */
  UPSTREAM_ERROR: -32014,
  /** Review fix 2026-09 (code-review finding F10 "unmapped kernel error classes drift between
   *  HTTP and WS") — mirrors HTTP 503 `service_unavailable` (interfaces/http/capability-route.ts):
   *  `invoke_worker`'s task-runtime precondition (`application/task/runtime.ts`'s
   *  `getConfiguredTaskRuntime`) throws when the composition root never called
   *  `configureTaskRuntime` — the kernel process itself, not this request, is not ready yet. */
  SERVICE_UNAVAILABLE: -32015,
  /** S3.13 runtime consumer (this task) — mirrors HTTP 403 `worker_definition_not_enabled`: the
   *  target WorkerDefinition is excluded by the calling principal's own
   *  `AgentProfile.excludedWorkerDefinitions`. A distinct code from `ATTENUATION_DENIED` — the two
   *  403 reasons are unrelated and an entry agent relaying this verbatim should not conflate them. */
  WORKER_DEFINITION_NOT_ENABLED: -32016,
  /** Legacy 320 (UX acceptance of #602) — mirrors HTTP 400 `unstorable_text`: text holding U+0000
   *  (or, legacy 837, half of a surrogate pair) where it is compared or acted on, refused before
   *  anything was written. A code of its own,
   *  not INVALID_PARAMS: the console's chat composer sends over WS, and a person who pasted it
   *  needs to be told what the invisible character is, not "the request is invalid". */
  UNSTORABLE_TEXT: -32017,
  /** S10 E3-1c — mirrors HTTP 403 `evaluation_content_withheld` (application/eval-seal): what was
   *  about to reach an agent carries evaluation content. A code of its own, not FORBIDDEN, for the
   *  same reason as `UNSTORABLE_TEXT`: the console's chat composer sends over WS, and a person whose
   *  message was stopped must not read "you are not permitted". */
  EVALUATION_CONTENT_WITHHELD: -32018,
  /** S10 E3-2c — mirrors HTTP 403 `evaluation_probe_hold`: the agents of the Principal this was
   *  for are paused by the evaluation seal until the workspace owner releases them. Its own code,
   *  for the chat composer as above: the person must read what happened and who can undo it. */
  EVALUATION_PROBE_HOLD: -32019,
  /** Legacy 673 — mirrors HTTP 409 `idempotency_key_reused`: a `send_chat_message` key that already
   *  names another message of the Chat (another text, or another sender). Its own code, not
   *  ILLEGAL_TRANSITION: the chat composer that resent must say this message was not sent, and that
   *  it keys messages wrongly, not that something changed state. */
  IDEMPOTENCY_KEY_REUSED: -32020,
} as const;

/** A passed-through gate refusal's HTTP status (`gateRefusalOf`) as its WS code: 400, 403, 404
 *  and 409 have one; 424 (no credential for this account; legacy 700, the gate's endpoint not an
 *  allowed target) stays `UPSTREAM_ERROR`, its message starting with the code. */
const WS_CODE_FOR_GATE_REFUSAL_STATUS: Readonly<Record<number, number>> = {
  400: WS_ERROR_CODES.INVALID_PARAMS,
  403: WS_ERROR_CODES.FORBIDDEN,
  404: WS_ERROR_CODES.NOT_FOUND,
  409: WS_ERROR_CODES.ILLEGAL_TRANSITION,
};

/** C-006 TR2: a refused operation on a scheduled task (application/trigger/errors.ts) over WS — the
 *  code its HTTP status has here; a 409 other than `illegal_transition` carries its own code at the
 *  head of the message, as a gate refusal's does (WS has no string code), so the console can tell
 *  `active_trigger_limit` from `daily_cost_cap_unset` from `trigger_changed`. */
function triggerErrorOverWs(err: TriggerError): { code: number; message: string } {
  switch (err.status) {
    case 404:
      return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
    case 403:
      return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
    case 400:
      return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
    case 409:
      return {
        code: WS_ERROR_CODES.ILLEGAL_TRANSITION,
        message: err.code === 'illegal_transition' ? err.message : `${err.code}: ${err.message}`,
      };
  }
}
/** C-005 AT0: a refused call on a chat attachment (application/attachment/errors.ts) over WS, as
 *  `triggerErrorOverWs` does: the code its HTTP status has here, and every code but the three
 *  generic ones at the head of the message (WS has no string code), so the console can tell
 *  `too_many_files` from `too_large`, and `attachment_not_ready` from `attachment_removed`. */
function attachmentErrorOverWs(err: AttachmentError): { code: number; message: string } {
  const coded = `${err.code}: ${err.message}`;
  switch (err.status) {
    case 404:
      return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
    case 403:
      return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
    case 400:
      return { code: WS_ERROR_CODES.INVALID_PARAMS, message: coded };
    case 409:
      return {
        code: WS_ERROR_CODES.ILLEGAL_TRANSITION,
        message: err.code === 'illegal_transition' ? err.message : coded,
      };
  }
}

/** Maps an error thrown by `resolveCaller`/`dispatchCapability` (application/gateway) or by
 *  application/chat's service functions to a JSON-RPC error code + message. Mirrors
 *  interfaces/http/capability-route.ts's `mapCapabilityError` (same error classes, same
 *  "generic 401/500 message, never echo internals" discipline) with one addition:
 *  `TurnAlreadyRunningError`, which HTTP's fixed mapping (out of this task's ownership) cannot
 *  express and therefore falls through to a generic 500 there. */
export function mapDispatchError(err: unknown): { code: number; message: string } {
  if (err instanceof UnauthorizedError) {
    return { code: WS_ERROR_CODES.UNAUTHORIZED, message: 'unauthorized' };
  }
  // S11 AA4c: mirrors HTTP 403 `admin_agent_refused` (capability-route.ts).
  if (err instanceof AdminAgentRefused) {
    return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
  }
  // S11 AA4c: mirrors HTTP 404 `not_found`, 400 `invalid_params` and 409 `admin_role_not_stored`.
  if (err instanceof AdminAgentTrialWorkspaceNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (err instanceof AdminAgentTargetsInvalidError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  if (err instanceof AdminAgentRoleNotStoredError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  if (err instanceof ForbiddenError || err instanceof ChangeApplierNotAPersonError) {
    return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
  }
  // Review #493 F1: the graph store's backstop (substrate/graph/meta-object-guard.ts) — HTTP's
  // 403 `meta_ontology_write_forbidden`, the same as `MetaOntologyWriteForbiddenError` above.
  if (err instanceof MetaOntologyObjectWriteError) {
    return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
  }
  // D-24: HTTP's 403 `not_proposer` (capability-route.ts). WS has no string code; the message
  // names the row.
  if (err instanceof NotProposerError) {
    return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
  }
  if (err instanceof CapabilityNotFoundError) {
    return { code: WS_ERROR_CODES.METHOD_NOT_FOUND, message: err.message };
  }
  if (err instanceof InvalidCapabilityParamsError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 320: mirrors HTTP 400 `unstorable_text` (capability-route.ts); the message says where.
  if (err instanceof UnstorableTextError) {
    return { code: WS_ERROR_CODES.UNSTORABLE_TEXT, message: err.message };
  }
  if (err instanceof CapabilityNotImplementedError) {
    return { code: WS_ERROR_CODES.NOT_IMPLEMENTED, message: err.message };
  }
  // `report_task_result` (a Handle-channel capability) — WS equivalents of capability-route.ts's
  // 400s: a malformed result contract, and (S11 GO5d-1) an `output` that breaks the goal step's
  // output contract; the message names each place.
  if (err instanceof WorkerResultValidationError || err instanceof TaskOutputRejectedError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // S3.3 `submit_observations` — WS equivalent of capability-route.ts's own mapping.
  if (err instanceof ObservationIdentityError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Error-mapping followup (docs/development-tasks.md "unmapped error classes → 500") — WS
  // equivalents of capability-route.ts's own new mappings (see that file's comments on these same
  // classes): S3.1 `propose_ontology_change`'s change-validation failure, and S3.3 `supersede_fact`'s
  // I5 identity-mismatch — both caller-input problems, INVALID_PARAMS.
  // Legacy 760: `query_decisions`' `since` that names no instant, as capability-route.ts maps it.
  if (
    err instanceof OntologyChangeValidationError ||
    err instanceof SupersedeIdentityMismatchError ||
    err instanceof DecisionQuerySinceInvalidError
  ) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  if (err instanceof TurnAlreadyRunningError) {
    return { code: WS_ERROR_CODES.TURN_ALREADY_RUNNING, message: err.message };
  }
  // S6-A: an archived Chat takes no new Turn — a state conflict, like an illegal transition.
  if (err instanceof ChatArchivedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  if (err instanceof ChatNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (err instanceof IdempotencyKeyReusedError) {
    return { code: WS_ERROR_CODES.IDEMPOTENCY_KEY_REUSED, message: err.message };
  }
  // Lane-4 P2 fix (docs/development-tasks.md "Unmapped error classes → 500") — WS equivalents of
  // capability-route.ts's own new mappings (see that file's comment on the same three classes).
  if (err instanceof TurnNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (err instanceof NoActiveTurnError) {
    // Same state-conflict bucket ILLEGAL_TRANSITION already covers for OperationIdentityConflictError
    // below (mirrors HTTP 409, no dedicated WS code needed for a second 409-shaped condition).
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  if (err instanceof ScopeValidationError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // #1746 review: mirrors HTTP — the caller's Handle revoked while the call ran is a 401.
  if (err instanceof HandleRevoked) {
    return { code: WS_ERROR_CODES.UNAUTHORIZED, message: 'unauthorized' };
  }
  // Review fix 2026-09 (code-review finding F10) — WS equivalents of capability-route.ts's own
  // new mappings (see that file's comment on these same two classes).
  if (err instanceof HandleIssuanceError) {
    // Legacy 699 / 702 / 712: mirrors HTTP — a revoked session or parent, a disabled authority or
    // a revoked caller credential is a 401, not a bad request. Legacy 714: a changed role or user is HTTP's 409, the state-conflict
    // bucket here: call again.
    if (err.code === 'authority_changed')
      return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: AUTHORITY_CHANGED_MESSAGE };
    if (err.code !== undefined)
      return { code: WS_ERROR_CODES.UNAUTHORIZED, message: 'unauthorized' };
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  if (err instanceof TaskRuntimeNotConfiguredError) {
    return { code: WS_ERROR_CODES.SERVICE_UNAVAILABLE, message: err.message };
  }
  // S3.11 `list_models` — same bucket as TaskRuntimeNotConfiguredError above.
  if (err instanceof ModelsCatalogUnavailableError) {
    return { code: WS_ERROR_CODES.SERVICE_UNAVAILABLE, message: err.message };
  }
  // governance/approval + governance/policy domain errors (S2.2/S2.3) — same additions as
  // interfaces/http/capability-route.ts's mapCapabilityError, reusing FORBIDDEN/NOT_FOUND/
  // INVALID_PARAMS where an existing code already fits and only ILLEGAL_TRANSITION is new.
  if (err instanceof ApprovalScopeError) {
    return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
  }
  // S6-A / C25: high-blast `approve` without a reason (see capability-route.ts's own mapping).
  if (err instanceof ApprovalReasonRequiredError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Suspected credentials not confirmed (see capability-route.ts's own mapping).
  if (err instanceof CredentialReviewRequiredError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 220: mirrors HTTP 409 `operation_definition_unavailable` (capability-route.ts); WS has
  // no string code, so the message carries it in front, as a passed-through gate refusal's does.
  if (err instanceof OperationDefinitionUnreadableError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: `${err.code}: ${err.message}` };
  }
  // Credential-looking observe params, refused (see capability-route.ts's own mapping).
  if (err instanceof ObserveParamsCarryCredentialsError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // S11 GO5b: credential-looking free text for a goal's record (see capability-route.ts).
  if (err instanceof TextCarriesCredentialsError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 420: mirrors HTTP 400 `redacted_text_submitted` (capability-route.ts).
  if (err instanceof RedactedTextSubmittedError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // S10 E3-1c: mirrors HTTP 403 `evaluation_content_withheld` (capability-route.ts).
  if (err instanceof EvaluationContentWithheldError) {
    return { code: WS_ERROR_CODES.EVALUATION_CONTENT_WITHHELD, message: err.message };
  }
  // S10 E3-2c: mirrors HTTP 403 `evaluation_probe_hold` (capability-route.ts).
  if (err instanceof EvaluationProbeHoldError) {
    return { code: WS_ERROR_CODES.EVALUATION_PROBE_HOLD, message: err.message };
  }
  // An Operation declaring a gate-owned param, not published (see capability-route.ts's own mapping).
  if (err instanceof OperationDeclaresGateOwnedParamsError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 302: mirrors HTTP 400 `unresolved_references` (capability-route.ts).
  if (err instanceof WorkerDefinitionReferenceError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 308 / 783: mirrors HTTP 400 `unresolved_references` for `record_decision` and
  // `report_turn` (capability-route.ts).
  if (err instanceof DecisionReferenceError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // S11 「门确认不存在」 B-a: mirrors HTTP 400 `absent_answers_review_required` (capability-route.ts).
  if (err instanceof AbsentAnswersReviewRequiredError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 232: mirrors HTTP 400 `invalid_operation_name` (capability-route.ts).
  if (err instanceof OperationNameInvalidError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 309: mirrors HTTP 400 `invalid_params` for a name over its cap (capability-route.ts).
  if (err instanceof NameTooLongError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 938: mirrors HTTP 400 `invalid_ontology_name` (capability-route.ts).
  if (err instanceof OntologyNameInvalidError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // S11 GO12: mirrors HTTP 400 `invalid_operation_target` (capability-route.ts).
  if (err instanceof OperationTargetInvalidError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 232: mirrors HTTP 404 `unknown_operation` (capability-route.ts).
  if (err instanceof UnknownOperationError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (
    err instanceof ActionRequestNotFoundError ||
    err instanceof GrantNotFoundError ||
    err instanceof GatekeeperNotFoundError ||
    err instanceof OperationNotFoundError ||
    err instanceof ConnectionRequestNotFoundError ||
    err instanceof SourceNotFoundError ||
    // Error-mapping followup (docs/development-tasks.md "unmapped error classes → 500") — WS
    // equivalents of capability-route.ts's own new mappings (see that file's comments on these
    // same four classes): S3.1 `publish_ontology_version` draft lookup; S3.2 `resolve_conflict`/
    // `list_conflicts` (also covers "not visible", same RLS fail-closed shape) and
    // `causal_chain`/`decision_impact`; S3.3 `supersede_fact`/`invalidate_fact`/`verify_fact`.
    err instanceof OntologyDraftNotFoundError ||
    err instanceof ConflictNotFoundError ||
    err instanceof DecisionNotFoundError ||
    err instanceof FactNotFoundError
  ) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (err instanceof IllegalTransition) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // Review 2026-09: `propose_operation` over an identity that is not the caller's own draft —
  // mirrors HTTP 409 `conflict` (capability-route.ts), the same state-conflict code as
  // IllegalTransition / WorkerDefinitionNotPublishedError below.
  if (err instanceof OperationIdentityConflictError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // Review #493 on #583: mirrors HTTP 409 `draft_changed` (capability-route.ts).
  if (err instanceof OperationDraftChangedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // Legacy 300: mirrors HTTP 409 `version_changed` (capability-route.ts).
  if (err instanceof ReviewedVersionChangedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // Review #493 on #764 (F1): mirrors HTTP 409 `draft_changed` (capability-route.ts).
  if (err instanceof ReviewedDraftChangedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // R-60 `publish_ontology_version`: mirrors HTTP 409 `ontology_base_moved` (capability-route.ts).
  if (err instanceof OntologyBaseMovedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // Legacy 530: mirrors HTTP 409 `ontology_family_reserved` (capability-route.ts).
  if (err instanceof OntologyFamilyReservedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // I-P1: mirrors HTTP 409 `ontology_namespace_conflict` (capability-route.ts).
  if (err instanceof OntologyNamespaceConflictError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // Legacy 303: mirrors HTTP 409 `ontology_link_endpoint_undeclared` (capability-route.ts).
  // Legacy 705: mirrors HTTP 409 `ontology_link_endpoint_outside_requires`.
  if (
    err instanceof OntologyLinkEndpointError ||
    err instanceof OntologyLinkEndpointOutsideRequiresError
  ) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // Legacy 145: mirrors HTTP 409 `entry_template_current` / `entry_template_changed`.
  if (err instanceof EntryTemplateCurrentError || err instanceof EntryTemplateChangedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S11 W1a E2-0: mirrors HTTP 409 `draft_pending` / `skill_name_changed` (capability-route.ts).
  if (err instanceof FamilyDraftPendingError || err instanceof SkillFamilyNameChangedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // Legacy 680: mirrors HTTP 409 `draft_changed` for a `replacesDraft` that is no longer the
  // caller's pending draft; legacy 742: HTTP 409 `draft_superseded` (capability-route.ts).
  if (
    err instanceof ReplacedDraftNotPendingError ||
    err instanceof WorkerDefinitionSupersededError
  ) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S11 P1-D: mirrors HTTP 409 `skill_name_conflict` (capability-route.ts).
  if (err instanceof SkillNameConflictError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S5.3 `register_source`: mirrors HTTP 409 `source_identity_conflict` (capability-route.ts).
  if (err instanceof SourceIdentityConflictError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S3.11 (docs/development-tasks.md "中台控制面") — same additions as capability-route.ts's
  // mapCapabilityError (member-management invariant refusals / not-found).
  if (err instanceof PrincipalOperationRefusedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // Error-mapping followup (docs/development-tasks.md "unmapped error classes → 500") — WS
  // equivalent of capability-route.ts's own new mapping: S3.2 `verify_fact`'s I3.6 precondition
  // (well-formed request, current state — no Evidence on file — forbids it), same 409-family
  // bucket as PrincipalOperationRefusedError/OperationIdentityConflictError above.
  if (err instanceof FactHasNoEvidenceError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // STATUS leftover 89 `attest_fact` on a superseded / invalidated Fact — same bucket.
  if (err instanceof FactNotActiveError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  if (err instanceof PrincipalNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  // S3.13 — same bucket as capability-route.ts's mapCapabilityError (AgentProfile semantic
  // validation: model whitelist, unpublished Skill, ungranted Gatekeeper, addendum length cap,
  // autoApproveLow policy gate).
  if (err instanceof AgentProfileValidationError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // S5.1 (substrate/graph/ontology-guard.ts) — capability-route.ts gives this its own HTTP code
  // plus `details`; JSON-RPC has no per-code namespace here, so the caller's-mistake bucket with
  // the full message (which carries the same linkType / endpoints / allowed signatures).
  if (err instanceof OntologyViolationError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // P-B2b (application/platform/modules.ts) — same additions as capability-route.ts's
  // mapCapabilityError (a named module this deployment's index does not carry; D3's "confirm the
  // customized/breaking upgrade" 400-with-details, same INVALID_PARAMS bucket as
  // OntologyViolationError just above).
  if (err instanceof ModuleNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  // S11 P1-C: mirrors HTTP 404 `pack_not_found`.
  if (err instanceof PackNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  // S11 P1-F: mirrors HTTP 409 `pack_dependency_unmet`.
  if (err instanceof PackDependencyUnmetError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  if (err instanceof ModuleConfirmRequiredError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // S11 P1: mirrors HTTP 400 `change_confirmation_required` and 409 `change_plan_changed`
  // (capability-route.ts).
  if (err instanceof ChangeConfirmationRequiredError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  if (err instanceof ChangePlanChangedError || err instanceof ChangeVerificationChangedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S11 AA3b-1: mirrors HTTP 400 `admin_proposal_target_unavailable` / `admin_proposal_credential` /
  // `invalid_params`, 429 `admin_proposal_quota_exceeded`, 403 `admin_proposal_role_mismatch`,
  // 404 `admin_proposal_not_found` and 409 `admin_proposal_not_open` (capability-route.ts).
  if (
    err instanceof AdminProposalTargetNotChosenError ||
    err instanceof AdminProposalTargetUnavailableError ||
    err instanceof AdminProposalCredentialError ||
    err instanceof AdminProposalInvalidError
  ) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // S11 AA5a-2: 429 `admin_proposal_target_rejected_repeatedly` too.
  if (
    err instanceof AdminProposalQuotaExceededError ||
    err instanceof AdminProposalTargetRejectedRepeatedlyError
  ) {
    return { code: WS_ERROR_CODES.QUOTA_EXCEEDED, message: err.message };
  }
  if (err instanceof AdminProposalRoleMismatchError) {
    return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
  }
  if (err instanceof AdminProposalNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (err instanceof AdminProposalNotOpenError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S11 AA3b-2: mirrors HTTP 404 `admin_proposal_segment_not_found` and 409
  // `admin_proposal_segment_not_open` / `_blocked` / `_unchanged` (capability-route.ts).
  if (err instanceof AdminProposalSegmentNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (
    err instanceof AdminProposalSegmentNotOpenError ||
    err instanceof AdminProposalSegmentBlockedError ||
    err instanceof AdminProposalSegmentUnchangedError ||
    err instanceof AdminProposalTargetNoLongerChosenError ||
    // S11 AA5g-2: mirrors HTTP 409 `admin_proposal_segment_is_pack_install` /
    // `admin_proposal_pack_mismatch`.
    err instanceof AdminProposalSegmentIsPackInstallError ||
    err instanceof AdminProposalPackMismatchError ||
    // S11 AA5d-2: mirrors HTTP 409 `admin_proposal_pack_not_exportable`.
    err instanceof AdminProposalPackNotExportableError
  ) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S11 AA3c-1: mirrors HTTP 404 `admin_proposal_segment_not_found` /
  // `platform_change_segment_not_found` and 409 `admin_proposal_segment_blocked`,
  // `platform_segment_not_applied`, `platform_change_segment_rolled_back`,
  // `platform_change_drifted`, `dependent_segments_applied`; AA3c-2: `platform_segment_changed`
  // (capability-route.ts).
  if (
    err instanceof PlatformSegmentNotFoundError ||
    err instanceof PlatformChangeSegmentNotFoundError
  ) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (
    err instanceof PlatformSegmentBlockedError ||
    err instanceof PlatformSegmentNotAppliedError ||
    err instanceof PlatformSegmentChangedError ||
    err instanceof PlatformChangeSegmentRolledBackError ||
    err instanceof PlatformChangeDriftedError ||
    err instanceof DependentSegmentsAppliedError
  ) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S11 P1-B/E: mirrors HTTP 404 `change_segment_not_found`, 409 `change_segment_rolled_back`,
  // 409 `change_rollback_conflict` (the message names each blocked item) and 409
  // `change_segment_superseded` (the message names the later segment).
  if (err instanceof ChangeSegmentNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (
    err instanceof ChangeSegmentRolledBackError ||
    err instanceof ChangeRollbackConflictError ||
    err instanceof ChangeSegmentSupersededError
  ) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S11 P1-E: mirrors HTTP 429 `change_verification_cooldown` — the one WS code for HTTP 429.
  if (err instanceof ChangeVerificationCooldownError) {
    return { code: WS_ERROR_CODES.QUOTA_EXCEEDED, message: err.message };
  }
  // Postgres 22P02 (malformed id/value from the caller) — same mapping as capability-route.ts.
  if (isPgInvalidTextRepresentation(err)) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: 'malformed identifier or value' };
  }
  // S2.13 `create_connection` — same additions as capability-route.ts's mapCapabilityError.
  if (
    err instanceof ConnectionCredentialRequiredError ||
    err instanceof ConnectionParamsCarryCredentialsError
  ) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 254 — mirrors HTTP 409 `connection_request_is_gate_enable`.
  if (err instanceof ConnectionRequestIsGateEnableError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // R-27 / R-01 (D-01) — same additions as capability-route.ts's mapCapabilityError.
  if (err instanceof OutboundTargetRefusedError || err instanceof ConnectionSecretInvalidError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // Legacy 701 — same additions as capability-route.ts's mapCapabilityError.
  if (err instanceof GateAddressChangeError) {
    const code =
      err.status === 404
        ? WS_ERROR_CODES.NOT_FOUND
        : err.status === 400
          ? WS_ERROR_CODES.INVALID_PARAMS
          : err.status === 502
            ? WS_ERROR_CODES.UPSTREAM_ERROR
            : WS_ERROR_CODES.ILLEGAL_TRANSITION;
    return { code, message: err.message };
  }
  if (err instanceof GateDetachmentError) {
    const code =
      err.status === 400 ? WS_ERROR_CODES.INVALID_PARAMS : WS_ERROR_CODES.ILLEGAL_TRANSITION;
    return { code, message: err.message };
  }
  // Legacy 168 — same additions as capability-route.ts's mapCapabilityError.
  if (err instanceof HandleRevokeError) {
    return {
      code: err.status === 404 ? WS_ERROR_CODES.NOT_FOUND : WS_ERROR_CODES.ILLEGAL_TRANSITION,
      message: err.message,
    };
  }
  if (
    err instanceof ConnectionSecretConflictError ||
    err instanceof ConnectionSecretInUseError ||
    err instanceof ConnectionSecretExpiredError ||
    err instanceof ConnectorNotSelfServeError ||
    err instanceof GatekeeperLandingRefusedError ||
    err instanceof GatekeeperDetachedError
  ) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  if (err instanceof GateConnectionSecretsUnavailableError) {
    return { code: WS_ERROR_CODES.SERVICE_UNAVAILABLE, message: err.message };
  }
  if (err instanceof ConnectionManifestFetchError || err instanceof GatekeeperTimeoutError) {
    return { code: WS_ERROR_CODES.UPSTREAM_ERROR, message: err.message };
  }
  if (err instanceof GatekeeperClientError) {
    // A gate refusal the caller can act on — same split as capability-route.ts (`gateRefusalOf`);
    // the gate's code stays at the front of the message, WS having no string code of its own.
    const refusal = gateRefusalOf(err);
    const code =
      refusal === undefined
        ? WS_ERROR_CODES.UPSTREAM_ERROR
        : (WS_CODE_FOR_GATE_REFUSAL_STATUS[refusal.status] ?? WS_ERROR_CODES.UPSTREAM_ERROR);
    return { code, message: `${err.code}: ${err.message}` };
  }
  if (err instanceof HighBlastRadiusAutoApproveError || err instanceof SetPolicyValidationError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // S2.7 (docs/development-tasks.md S2.7) — same set of application/task errors interfaces/http/
  // capability-route.ts's mapCapabilityError maps.
  if (err instanceof QuotaExceededError) {
    return { code: WS_ERROR_CODES.QUOTA_EXCEEDED, message: err.message };
  }
  if (err instanceof InvokeWorkerAttenuationError) {
    return { code: WS_ERROR_CODES.ATTENUATION_DENIED, message: err.message };
  }
  if (err instanceof InvokeWorkerDefinitionNotEnabledError) {
    return { code: WS_ERROR_CODES.WORKER_DEFINITION_NOT_ENABLED, message: err.message };
  }
  if (err instanceof InvokeWorkerValidationError || err instanceof InvalidQuotaValueError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  if (err instanceof UnknownQuotaKeyError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  if (err instanceof TaskNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  // S11 GO5a — same mapping as interfaces/http/capability-route.ts.
  if (
    err instanceof GoalRunNotFoundError ||
    err instanceof GoalRevisionNotFoundError ||
    err instanceof GoalRefutationNotFoundError ||
    err instanceof StepApprovalNotFoundError
  ) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  // S11 GO5b — same mapping as interfaces/http/capability-route.ts.
  if (err instanceof GoalRunForbiddenError) {
    return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
  }
  // S11 GO5c: mirrors HTTP 409 `proposed_goal_limit` (the message names the count and the cap) and
  // `turn_already_proposed_goal` (the message names the goal).
  if (
    err instanceof GoalRunStateError ||
    err instanceof ProposedGoalLimitError ||
    err instanceof TurnAlreadyProposedGoalError
  ) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S11 GO8b, GO19a: mirror HTTP 409 `draft_changed` and `card_changed` (capability-route.ts).
  if (err instanceof StepTrialChangedError || err instanceof StepApprovalChangedError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  if (err instanceof GoalRunInputError || err instanceof GoalPlanValidationError) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  // C-006 TR2 — the WS form of capability-route.ts's mapping (`triggerErrorOverWs`).
  if (err instanceof TriggerError) return triggerErrorOverWs(err);
  // C-005 AT0 — the WS form of capability-route.ts's mapping (`attachmentErrorOverWs`).
  if (err instanceof AttachmentError) return attachmentErrorOverWs(err);
  // S10 E3-1a — same mapping as interfaces/http/capability-route.ts.
  if (err instanceof EvalSuiteNotFoundError || err instanceof EvalRunNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (
    err instanceof EvaluationBudgetExhaustedError ||
    err instanceof EvaluationBudgetInsufficientError
  ) {
    return { code: WS_ERROR_CODES.QUOTA_EXCEEDED, message: err.message };
  }
  if (
    err instanceof EvalSuiteInputError ||
    err instanceof DraftCheckFailedError ||
    err instanceof EvaluationReviewRequiredError
  ) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  if (
    err instanceof EvaluationChangedError ||
    err instanceof EvalSkillNotADraftError ||
    err instanceof EvalSuiteStateError ||
    err instanceof EvalSuiteNameTakenError ||
    err instanceof EvalFixtureGateInUseError
  ) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S10 E1 — WS equivalents of capability-route.ts's own mappings for these two classes.
  if (err instanceof ObjectiveOutcomeForbiddenError) {
    return { code: WS_ERROR_CODES.FORBIDDEN, message: err.message };
  }
  if (err instanceof ObjectiveOutcomeConflictError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // `explain` (substrate/epistemic/explain.ts) on an id that does not resolve to a Fact/Activity/
  // Decision — same mapping as interfaces/http/capability-route.ts (lane-4 hookup).
  if (err instanceof ExplainNodeNotFoundError) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  // application/worker registry errors (S2.6 / S2.14) — same mapping as interfaces/http/
  // capability-route.ts: not-found → NOT_FOUND, not-published → the transition-conflict code,
  // validation / bad step reference → INVALID_PARAMS.
  if (
    err instanceof WorkerDefinitionNotFoundError ||
    err instanceof SkillNotFoundError ||
    err instanceof ProcedureNotFoundError ||
    // S11 GO16b — same mapping as interfaces/http/capability-route.ts.
    err instanceof CombinationNotFoundError
  ) {
    return { code: WS_ERROR_CODES.NOT_FOUND, message: err.message };
  }
  if (
    err instanceof WorkerDefinitionNotPublishedError ||
    // S11 GO16b: mirrors HTTP 409 `combination_not_eligible`.
    err instanceof CombinationNotEligibleError
  ) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  // S8 W3 K2 (leftover 82) `discard_draft` — same mapping as interfaces/http/capability-route.ts's
  // DraftNotDiscardableError branch (409/ILLEGAL_TRANSITION: well-formed request, the row's
  // current state forbids it).
  if (err instanceof DraftNotDiscardableError || err instanceof DraftEvaluatingError) {
    return { code: WS_ERROR_CODES.ILLEGAL_TRANSITION, message: err.message };
  }
  if (
    err instanceof ProcedureStepReferenceError ||
    err instanceof ProcedureTemplateError ||
    err instanceof WorkerDefinitionValidationError ||
    err instanceof WorkerDefinitionKindMismatchError ||
    err instanceof SkillValidationError
  ) {
    return { code: WS_ERROR_CODES.INVALID_PARAMS, message: err.message };
  }
  return { code: WS_ERROR_CODES.INTERNAL_ERROR, message: 'internal error' };
}
