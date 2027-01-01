import {
  IllegalTransition,
  UNBOUND_SOURCE_CODE,
  UNBOUND_SOURCE_MESSAGE,
  getCapability,
} from '@nexttime/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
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
  AdminProposalWorkerGatesError,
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
// S10 E3-1a: an evaluation suite's refusals — imported directly like the domain errors around.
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
import { GateAddressChangeError } from '../../application/gateway/gate-address-change-handlers.js';
import { GateInstanceNotAvailableError } from '../../application/gateway/gate-instance-handlers.js';
// NoActiveTurnError/TurnNotFoundError are exported from handlers.ts itself but not re-exported by
// application/gateway/index.ts's curated public surface (adding them there is a one-line change
// inside application/gateway/**, outside this task's file ownership — see this PR's own report)
// — imported directly from the file that defines them instead. Layer-wise this is still
// interfaces -> application, exactly what .dependency-cruiser.cjs already permits; only the
// "go through index.ts" naming convention is bypassed, not the six-layer rule itself.
import { NoActiveTurnError, TurnNotFoundError } from '../../application/gateway/handlers.js';
import { HandleRevokeError } from '../../application/gateway/handles-handlers.js';
import {
  AgentProfileValidationError,
  CapabilityCallRefusedError,
  CapabilityNotFoundError,
  CapabilityNotImplementedError,
  ConflictNotFoundError,
  ConnectionCredentialRequiredError,
  ConnectionEndpointIsPlatformGateError,
  ConnectionManifestFetchError,
  ConnectionSecretConflictError,
  ConnectionSecretExpiredError,
  ConnectionSecretInUseError,
  ConnectionSecretInvalidError,
  ConnectorNotSelfServeError,
  CsrfHeaderRequiredError,
  DecisionNotFoundError,
  DecisionQuerySinceInvalidError,
  DecisionReferenceError,
  type DispatchDeps,
  ExplainNodeNotFoundError,
  ExportProvInputError,
  FactHasNoEvidenceError,
  FactNotActiveError,
  FactNotFoundError,
  ForbiddenError,
  GateDetachmentError,
  GatekeeperDetachedError,
  GatekeeperLandingRefusedError,
  GatekeeperNotFoundError,
  InvalidCapabilityParamsError,
  MetaOntologyObjectWriteError,
  MetaOntologyWriteForbiddenError,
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
  PasswordChangeRequiredError,
  PrincipalNotFoundError,
  PrincipalOperationRefusedError,
  RETIRED_API_KEY_MESSAGE,
  type ResolveCallerDeps,
  RetiredApiKeyFormat,
  SourceIdentityConflictError,
  SourceNotFoundError,
  SupersedeIdentityMismatchError,
  UnauthorizedError,
  UnknownOperationError,
  UnstorableTextError,
  WorkerResultValidationError,
  WorkspaceRequiredError,
  credentialLeftOnGateOf,
  dispatchCapability,
  resolvePlatformCaller,
  resolveRequestCaller,
  resolveSourceBoundCaller,
} from '../../application/gateway/index.js';
import {
  AlreadyMemberError,
  MemberUserNotFoundError,
} from '../../application/gateway/members-handlers.js';
import { PlatformAdminError } from '../../application/gateway/platform-handlers.js';
import { ServicePrincipalRequiredError } from '../../application/gateway/service-handle-handler.js';
// S11 GO5a: the `goal` reads' not-found errors; S11 GO5b: a person's operations' refusals; S11
// GO5c: the proposed-goal cap — imported directly like the domain errors around.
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
import {
  CSRF_HEADER,
  WORKSPACE_COOKIE,
  WORKSPACE_HEADER,
  parseCookieHeader,
} from '../../application/identity/index.js';
// S11 P1-C: a domain module's error, imported directly like the two above.
import {
  AdminProposalPackNotExportableError,
  PackDependencyUnmetError,
  PackNotFoundError,
  PackWorkerGatesError,
} from '../../application/packs/index.js';
// P-B2b: same direct-import convention as GateInstanceNotAvailableError above — these two live in
// application/platform/modules.ts (a domain module, not a *-handlers.ts file), imported directly
// rather than routed through application/gateway/index.ts's curated surface.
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
import { type SourceBinding, SourceBindingRefused } from '../source-binding/index.js';

/**
 * interfaces/http/capability-route: `POST /api/cap/<name>` (design doc §9.3; docs/development-
 * tasks.md S1.3, item 3). Thin HTTP adapter — every actual decision (auth, authorization, param
 * validation, the transaction, the audit write) lives in `application/gateway`
 * (`resolveCaller`/`dispatchCapability`); this file only translates HTTP ⇄ that service interface
 * and emits the structured request log (design doc §12, narrowed to S1.3's own fields — chat_id/
 * turn_id/task_id/worker_run_id/action_request_id/gatekeeper are §12's full list but belong to
 * modules that don't exist yet).
 *
 * Response envelope (packages/shared/src/http.ts): `{ok:true,result}` / `{ok:false,error:
 * {code,message}}`, always — regardless of HTTP status — matching S1.6's `kernel-client.ts`,
 * which parses the body and never branches on `response.status`.
 */

export interface CapabilityRouteDeps extends ResolveCallerDeps, DispatchDeps {
  /** The `workers`-network source binding (interfaces/source-binding). When set, a request from
   *  an agent container is authenticated with the Handle bound to its address and nothing else;
   *  omitted (tests, a deployment without `NEXTTIME_SUBNET_WORKERS`), every request is
   *  authenticated by its own credential, as before. */
  readonly sourceBinding?: SourceBinding;
}

/** `pg` surfaces server errors as `Error & { code: string }` (SQLSTATE). 22P02 is
 *  invalid_text_representation — the one class a caller can cause with a malformed id. */
export function isPgInvalidTextRepresentation(err: unknown): boolean {
  return err instanceof Error && (err as Error & { code?: unknown }).code === '22P02';
}

export interface ErrorMapping {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  /** Structured, machine-readable half of the error, when the code has one (S5.1
   *  `ontology_violation`: `{reason, linkType, sourceType, targetType, expected}`) — additive to
   *  the `{code, message}` envelope docs/wire-contract-conventions.md §2 describes. */
  readonly details?: Record<string, unknown>;
}

/**
 * Maps a thrown error to an HTTP status + wire error code. 401/500 messages are deliberately
 * generic — the specific reason (bad key, expired Handle, unexpected exception, ...) is never
 * echoed back to the caller; it is still available server-side via the `outcome`/error passed to
 * the structured log below (never persisted with credentials, see log() call).
 */
/** Legacy 714: `issueHandle` refused because the caller's role or user changed while the call
 *  ran (`HandleIssuanceError` code `authority_changed`) — a conflict to retry, not a lost
 *  credential. Shared with the WS mapping's message (`interfaces/ws/rpc.ts`). */
export const AUTHORITY_CHANGED_MESSAGE =
  'authority_changed: the role or user this call was authorized under changed while it ran; call again';
const AUTHORITY_CHANGED_CONFLICT: ErrorMapping = {
  status: 409,
  code: 'conflict',
  message: AUTHORITY_CHANGED_MESSAGE,
};

export function mapCapabilityError(err: unknown, capability = 'create_connection'): ErrorMapping {
  const mapped = mapCapabilityErrorByClass(err, capability);
  // UX review of #1769: a `create_connection` refusal whose credential may still be on the gate
  // says so beside its own details, whatever its code — the console shows it under the refusal,
  // whose own copy can say nothing was saved (`CREDENTIAL_LEFT_ON_GATE_VALUES`).
  const left = credentialLeftOnGateOf(err);
  return left === undefined
    ? mapped
    : { ...mapped, details: { ...mapped.details, credentialLeftOnGate: left } };
}

function mapCapabilityErrorByClass(err: unknown, capability: string): ErrorMapping {
  if (err instanceof UnauthorizedError) {
    // Legacy 168: an agent container whose address has no Handle bound — the platform is
    // reconnecting it — is told that, so its tool error says to try again rather than reading as
    // a lost credential. Every other refusal stays the generic 401.
    if (err.cause instanceof SourceBindingRefused && err.cause.reason === 'unbound_source') {
      return { status: 401, code: UNBOUND_SOURCE_CODE, message: UNBOUND_SOURCE_MESSAGE };
    }
    // Legacy 906: a key minted before the `ntk_` prefix is told why, still as `unauthorized`.
    if (err.cause instanceof RetiredApiKeyFormat) {
      return { status: 401, code: 'unauthorized', message: RETIRED_API_KEY_MESSAGE };
    }
    return { status: 401, code: 'unauthorized', message: 'unauthorized' };
  }
  // P-A1 platform-plane errors (application/gateway/platform-handlers.ts): `*_not_found` → 404,
  // everything else is a guarded conflict (last admin, login taken, already a member, …) → 409.
  if (err instanceof PlatformAdminError) {
    const status = err.code.endsWith('_not_found') ? 404 : 409;
    return { status, code: err.code, message: err.message };
  }
  if (err instanceof MemberUserNotFoundError) {
    return { status: 404, code: 'user_not_found', message: err.message };
  }
  if (err instanceof AlreadyMemberError) {
    return { status: 409, code: 'already_member', message: err.message };
  }
  if (err instanceof ServicePrincipalRequiredError) {
    return { status: 409, code: 'service_principal_required', message: err.message };
  }
  // P-B1 (gate-instance-handlers.ts): the workspace-side enable refused by catalog state.
  if (err instanceof GateInstanceNotAvailableError) {
    return {
      status: err.code === 'gate_not_found' ? 404 : 409,
      code: err.code,
      message: err.message,
    };
  }
  // P-B2b (application/platform/modules.ts): `install_module`/`upgrade_module`/`set_default_modules`
  // naming a module this deployment's index does not carry.
  if (err instanceof ModuleNotFoundError) {
    return { status: 404, code: err.code, message: err.message };
  }
  // S11 P1-C (application/packs): `preview_pack_install` / `install_pack` naming a pack this
  // deployment does not ship.
  if (err instanceof PackNotFoundError) {
    return { status: 404, code: err.code, message: err.message };
  }
  // S11 P1-E2: `workerGates` naming a Worker the version does not have, or a gate that is not one
  // of its candidates — a caller-input mistake (the console only offers candidates).
  if (err instanceof PackWorkerGatesError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // S11 P1-F: `install_pack` for a version that builds on a pack not installed at the version it
  // needs (`requires.packs`); `details.unmet` lists each, for the console to offer installing it.
  if (err instanceof PackDependencyUnmetError) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  // P-B2b: D3's "customized or breaking needs confirm: true" — same 400-with-details shape as
  // OntologyViolationError below, so the console can show exactly what to confirm.
  if (err instanceof ModuleConfirmRequiredError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // S11 P1 (I-A4): authority-widening ChangePlan items not confirmed one by one — the same
  // "here is exactly what to confirm" 400; `details.items` lists each with its widening reasons.
  if (err instanceof ChangeConfirmationRequiredError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // S11 P1 (I-A8): the segment recomputed in the applying transaction is not the one reviewed.
  // Nothing was applied; review it again.
  // Legacy 1074 (site 2): what a verification probes moved between the probes and the write, run
  // after run. Nothing was recorded; verify it again.
  if (err instanceof ChangePlanChangedError || err instanceof ChangeVerificationChangedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // S11 AA3b-1: an admin proposal, refused with nothing written — a target that
  // cannot take a proposal (one code and one message for unknown, disabled and trial: `details.segment`
  // is only the index into the call's segments), a credential (`details` names places, never the
  // value), a proposal that would not apply as written (`details.problems`), the daily limit (429,
  // `details.resetsAt`). Reading or withdrawing one: 404, and 409 when nothing is left to withdraw.
  // S11 AA4c: a target the administrator has not chosen for their admin agent — checked first, so
  // like `admin_proposal_target_unavailable` it says nothing of the workspace (`details.segment`).
  if (
    err instanceof AdminProposalTargetNotChosenError ||
    err instanceof AdminProposalTargetUnavailableError ||
    err instanceof AdminProposalCredentialError
  ) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  if (err instanceof AdminProposalInvalidError) {
    return {
      status: 400,
      code: 'invalid_params',
      message: err.message,
      details: { problems: err.problems.map((problem) => ({ ...problem })) },
    };
  }
  if (err instanceof AdminProposalQuotaExceededError) {
    return { status: 429, code: err.code, message: err.message, details: { ...err.details } };
  }
  // S11 AA5a-2 (F6): a target that keeps rejecting this administrator's proposals. `details` says
  // which segment and when it opens again — never the owners' reasons (`tripped` stays in the
  // kernel, for the refusal's audit row).
  if (err instanceof AdminProposalTargetRejectedRepeatedlyError) {
    return { status: 429, code: err.code, message: err.message, details: { ...err.details } };
  }
  // #916 review P3-1: the stored platform role is not admin while the kernel's effective one is.
  if (err instanceof AdminProposalRoleMismatchError) {
    return { status: 403, code: err.code, message: err.message };
  }
  if (err instanceof AdminProposalNotFoundError) {
    return { status: 404, code: err.code, message: err.message };
  }
  if (err instanceof AdminProposalNotOpenError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // S11 AA3b-2: a segment addressed to this workspace, decided by its owner. Not addressed here →
  // 404; no longer proposed → 409 (`details.status`); an intent that does not resolve here → 409
  // with `details.blockers`; nothing to apply → 409 (reject it instead). Nothing was written.
  if (err instanceof AdminProposalSegmentNotFoundError) {
    return { status: 404, code: err.code, message: err.message };
  }
  if (err instanceof AdminProposalSegmentNotOpenError) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  if (err instanceof AdminProposalSegmentBlockedError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { blockers: err.details.blockers.map((blocker) => ({ ...blocker })) },
    };
  }
  // S11 AA5d-2: `export_admin_proposal_pack` refuses the segment, with every reason found
  // (`details.problems`: code, path, message — never a credential's value); nothing was written.
  if (err instanceof AdminProposalPackNotExportableError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { problems: err.details.problems.map((problem) => ({ ...problem })) },
    };
  }
  // S11 AA4c: the proposer took this workspace off their admin agent's targets since — 409.
  if (err instanceof AdminProposalTargetNoLongerChosenError) {
    return { status: 409, code: err.code, message: err.message };
  }
  if (err instanceof AdminProposalSegmentUnchangedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // S11 AA5g-2: a pack install segment previewed or applied as a segment of intents, and an
  // install naming a segment that asks for another pack or version — 409, nothing written.
  if (
    err instanceof AdminProposalSegmentIsPackInstallError ||
    err instanceof AdminProposalPackMismatchError
  ) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  // S11 AA5f: `workerGates` naming a Worker the segment does not propose, or a gate that is not one
  // of its candidates — a caller-input mistake, as `install_pack`'s (the console offers only
  // candidates).
  if (err instanceof AdminProposalWorkerGatesError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // S11 AA3c-1: the platform segment and its record, decided on the platform plane. Not a platform
  // segment → 404; an item the platform would not take now → 409 `details.blockers`; a workspace
  // segment whose platform segment is not applied yet → 409 (`details.platformSegmentStatus`).
  // A record: not found → 404; rolled back already → 409; an instance changed since → 409
  // `details.items`; a workspace segment of the proposal still applied → 409 `details.segments`.
  // Nothing was written.
  if (err instanceof PlatformSegmentNotFoundError) {
    return { status: 404, code: err.code, message: err.message };
  }
  if (err instanceof PlatformSegmentBlockedError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { blockers: err.details.blockers.map((blocker) => ({ ...blocker })) },
    };
  }
  if (err instanceof PlatformSegmentNotAppliedError) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  // S11 AA3c-2: an instance that platform segment created is gone or changed since → 409
  // `details.items`.
  if (err instanceof PlatformSegmentChangedError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { items: err.details.items.map((item) => ({ ...item, drift: [...item.drift] })) },
    };
  }
  if (err instanceof PlatformChangeSegmentNotFoundError) {
    return { status: 404, code: err.code, message: err.message };
  }
  if (err instanceof PlatformChangeSegmentRolledBackError) {
    return { status: 409, code: err.code, message: err.message };
  }
  if (err instanceof PlatformChangeDriftedError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { items: err.details.items.map((item) => ({ ...item, drift: [...item.drift] })) },
    };
  }
  if (err instanceof DependentSegmentsAppliedError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { segments: err.details.segments.map((segment) => ({ ...segment })) },
    };
  }
  // S11 P1-B: a segment rollback. Not in this workspace → 404; already rolled back → 409; an item
  // that cannot be rolled back now (changed since, gone, a name taken) → 409 with `details.items`,
  // each naming what blocks it and, for a later change, the segment to roll back first.
  if (err instanceof ChangeSegmentNotFoundError) {
    return { status: 404, code: err.code, message: err.message };
  }
  if (err instanceof ChangeSegmentRolledBackError) {
    return { status: 409, code: err.code, message: err.message };
  }
  if (err instanceof ChangeRollbackConflictError) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  // S11 P1-E: verifying a segment. A later segment of the same source is the one in effect → 409
  // with `details.supersededBy`; verified less than the cooldown ago → 429 with
  // `details.retryAfterSeconds`. Neither probed nor wrote anything.
  if (err instanceof ChangeSegmentSupersededError) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  if (err instanceof ChangeVerificationCooldownError) {
    return { status: 429, code: err.code, message: err.message, details: { ...err.details } };
  }
  // S4.1 console-session channel (resolve-caller.ts): three `ForbiddenError` subclasses with
  // their own codes so the web client can act on them (pick a workspace / add the CSRF header /
  // go to the change-password screen) instead of string-matching a generic 403. Checked before
  // the generic `ForbiddenError` branch below.
  if (err instanceof WorkspaceRequiredError) {
    return { status: 403, code: 'workspace_required', message: err.message };
  }
  if (err instanceof CsrfHeaderRequiredError) {
    return { status: 403, code: 'csrf_header_required', message: err.message };
  }
  if (err instanceof PasswordChangeRequiredError) {
    return { status: 403, code: 'password_change_required', message: err.message };
  }
  // application/chat domain errors (S1.4) — the HTTP transport's equivalents of interfaces/ws/
  // rpc.ts's `-32010` / `-32004` codes: §9.4 "进行中时 send_chat_message 被拒" is a 409, a Chat that
  // does not exist or is not visible to the caller is a 404 (never distinguishing the two, same as
  // the service itself).
  if (err instanceof TurnAlreadyRunningError) {
    return { status: 409, code: 'turn_already_running', message: err.message };
  }
  // S6-A: an archived Chat takes no new Turn (application/chat/service.ts `ChatArchivedError`).
  if (err instanceof ChatArchivedError) {
    return { status: 409, code: 'chat_archived', message: err.message };
  }
  if (err instanceof ChatNotFoundError) {
    return { status: 404, code: 'chat_not_found', message: err.message };
  }
  // Legacy 673: a `send_chat_message` key that names another message (application/chat/service.ts).
  if (err instanceof IdempotencyKeyReusedError) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Lane-4 P2 fix (docs/development-tasks.md "Unmapped error classes → 500"): `report_turn`'s own
  // `turnId` lookup failure and `record_decision`'s "no currently-running Turn to attribute this
  // Decision to" both previously fell through to the generic 500/internal_error branch below —
  // neither is a server fault, both are the caller naming/implying a Turn that either does not
  // exist (404) or is not currently running (409, a state conflict — same family as
  // `TurnAlreadyRunningError`/`IllegalTransition` below).
  if (err instanceof TurnNotFoundError) {
    return { status: 404, code: 'turn_not_found', message: err.message };
  }
  if (err instanceof NoActiveTurnError) {
    return { status: 409, code: 'no_active_turn', message: err.message };
  }
  if (err instanceof CapabilityNotFoundError) {
    return { status: 404, code: 'not_found', message: err.message };
  }
  // S2.6: checked *before* the generic ForbiddenError branch below — MetaOntologyWriteForbiddenError
  // extends ForbiddenError (application/gateway/meta-ontology-guard.ts), so an `instanceof
  // ForbiddenError` check alone would always match first and this more specific, stable code
  // (docs/development-tasks.md S2.6: "403 with a stable error code") would never be reached.
  // Review #493 F1: the graph store's own backstop (substrate/graph/meta-object-guard.ts) — same
  // refusal, same code, for a write path whose handler did not refuse it first.
  if (
    err instanceof MetaOntologyWriteForbiddenError ||
    err instanceof MetaOntologyObjectWriteError
  ) {
    return { status: 403, code: 'meta_ontology_write_forbidden', message: err.message };
  }
  // S11 AA4c: a person's call that needs their admin agent to be allowed to act — starting an admin
  // agent's Chat or a Turn in one, reading one — refused with why (`details.reason`, the refusal
  // reasons of `ADMIN_AGENT_REFUSAL_REASON_VALUES`), for the console to say what to change. The
  // agent's own Handle calls refuse as `forbidden` (dispatch.ts) and never reach here as this.
  if (err instanceof AdminAgentRefused) {
    return {
      status: 403,
      code: 'admin_agent_refused',
      message: err.message,
      details: { reason: err.reason },
    };
  }
  // S11 AA4c: a platform administrator's own admin agent — a trial workspace of theirs that is not
  // (404), targets that cannot be chosen (400, `details.targetWorkspaceIds`), and a stored role
  // stricter than the environment's (409). Nothing was changed.
  if (err instanceof AdminAgentTrialWorkspaceNotFoundError) {
    return { status: 404, code: err.code, message: err.message };
  }
  if (err instanceof AdminAgentTargetsInvalidError) {
    return {
      status: 400,
      code: err.code,
      message: err.message,
      details: { targetWorkspaceIds: [...err.details.targetWorkspaceIds] },
    };
  }
  if (err instanceof AdminAgentRoleNotStoredError) {
    return { status: 409, code: err.code, message: err.message };
  }
  if (err instanceof ForbiddenError) {
    return { status: 403, code: 'forbidden', message: err.message };
  }
  // S11 AA1 (legacy 407): the change-plan core's own check that a segment's applier is a person —
  // the backstop behind `actsForPerson`, so the same 403 `forbidden`.
  if (err instanceof ChangeApplierNotAPersonError) {
    return { status: 403, code: 'forbidden', message: err.message };
  }
  // S10 E3-1c (application/eval-seal): what was about to reach an agent carries evaluation
  // content. The message says where it was stopped and nothing more (no details: no run of text,
  // no case, no suite).
  if (err instanceof EvaluationContentWithheldError) {
    return { status: 403, code: err.code, message: err.message };
  }
  // S10 E3-2c: the Principal the call would run for is paused by the seal — the same message
  // whichever path refused it and whatever opened the pause (no details).
  if (err instanceof EvaluationProbeHoldError) {
    return { status: 403, code: err.code, message: err.message };
  }
  // D-24 (governance/capability/publish-authority.ts): a publish_* / deprecate_* on a row someone
  // else proposed. Its own code, not `forbidden`: the refusal is about this row, not the role —
  // the console must not conclude the capability is closed to the caller altogether.
  if (err instanceof NotProposerError) {
    return { status: 403, code: err.code, message: err.message };
  }
  if (err instanceof InvalidCapabilityParamsError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // Legacy 320: params holding U+0000 — or, legacy 837, half of a surrogate pair — which cannot
  // be stored: 400 with its own code and `details` (where it sits, and which of the two it is),
  // refused before anything was written.
  if (err instanceof UnstorableTextError) {
    return {
      status: 400,
      code: err.code,
      message: err.message,
      details: {
        path: [...err.details.path],
        in: err.details.in,
        character: err.details.character,
      },
    };
  }
  if (err instanceof CapabilityNotImplementedError) {
    return { status: 501, code: 'not_implemented', message: err.message };
  }
  // S3.3 `submit_observations`: an observation's (or link target's) identity is missing a key
  // field the ontology registry declares required for its ObjectType, or names an ObjectType no
  // visible ontology family declares at all (I2) — same 400 bucket as every other handler-level
  // semantic-validation error in this file (WorkerResultValidationError, AgentProfileValidationError, …).
  if (err instanceof ObservationIdentityError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // S5.1 (substrate/graph/ontology-guard.ts): a Link write the workspace's published ontology
  // does not license, in `reject` mode — its own code plus `details`, so an agent can correct
  // the LinkType or endpoints from the body instead of being told to call `validate` first.
  if (err instanceof OntologyViolationError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Error-mapping followup (docs/development-tasks.md "unmapped error classes → 500"): S3.1
  // `propose_ontology_change` (ontology-handlers.ts → substrate/ontology/registry.ts's
  // `proposeOntologyChange`) — `input.change` fails `OntologyDefinitionSchema` validation. Same
  // 400 bucket as every other handler-level semantic-validation error in this file.
  if (err instanceof OntologyChangeValidationError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // Legacy 760: `query_decisions`' `since` names no instant — the caller's value, refused before
  // the query (it used to fail in Postgres with 22007, a 500).
  if (err instanceof DecisionQuerySinceInvalidError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // S3.3 `supersede_fact` (fact-handlers.ts → substrate/graph): the replacement's
  // (linkType, sourceObjectId, targetObjectId) does not match the Fact it targets (I5) — a
  // caller-input mismatch, not a state-machine conflict (the caller should assertFact a new Fact
  // instead — SupersedeIdentityMismatchError's own doc comment in substrate/graph/store.ts).
  if (err instanceof SupersedeIdentityMismatchError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // governance/approval + governance/policy domain errors (S2.2/S2.3). ApprovalScopeError is I14
  // ("does the approver hold this action_kind × resource_scope") — a *narrower* forbidden than
  // ForbiddenError's role-gate, but the same HTTP shape. IllegalTransition (packages/shared,
  // ACTION_REQUEST_TRANSITIONS/DECISION_TRANSITIONS) is I6's own error for a status the row is not
  // currently in (e.g. approving an already-approved ActionRequest) — a conflict, not a 400 (the
  // request itself is well-formed, the row's *state* just does not allow it right now).
  if (err instanceof ApprovalScopeError) {
    return { status: 403, code: 'forbidden', message: err.message };
  }
  // S6-A / C25 (docs/console-completion-plan.md §5.8, §12 item 6): `approve` on a high-blast-radius
  // ActionRequest without a reason — a well-formed request missing a field the row's own blast
  // radius makes mandatory, so a 400 with its own code (the console requires the field too).
  if (err instanceof ApprovalReasonRequiredError) {
    return { status: 400, code: err.code, message: err.message };
  }
  // Decision 2026-10-09 "二次确认" (governance/redaction/credential-review.ts): `approve` /
  // `publish_*` on content carrying suspected credentials without `credentialsReviewed: true` —
  // 400 with `details` (subject, count), so the console can ask for the confirmation it may not
  // have known was needed.
  if (err instanceof CredentialReviewRequiredError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Legacy 220: an Operation whose stored definition does not parse has no approved definition to
  // hold the gate to — refused before anything is sent, as an execute call's run is
  // (`operation_definition_unavailable`), not a 500. Publishing a corrected revision is the fix.
  if (err instanceof OperationDefinitionUnreadableError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // Legacy 175 (governance/redaction/credential-review.ts `reviewObserveParams`): an observe-class
  // Operation's params carrying a literal credential — refused before the gate is called;
  // the message tells the agent not to pass credentials, `details` says how many and where.
  if (err instanceof ObserveParamsCarryCredentialsError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // S11 GO5b: free text for a goal's record (a revision's reason, a note) carrying a suspected
  // credential — refused, nothing written; `details` names the field and the count.
  if (err instanceof TextCarriesCredentialsError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Legacy 420: text sent back with the `[redacted]` mark a read showed in it — refused, nothing
  // written; `details` names the field.
  if (err instanceof RedactedTextSubmittedError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Legacy J (governance/gatekeepers/gate-owned-params.ts): `publish_operation` on an http
  // Operation declaring a param only the gate sets — `details.params` names each and where.
  if (err instanceof OperationDeclaresGateOwnedParamsError) {
    return {
      status: 400,
      code: err.code,
      message: err.message,
      details: { params: err.details.params.map((entry) => ({ ...entry })) },
    };
  }
  // Legacy 302 (application/worker/definition-references.ts): `publish_worker_definition` on a
  // version naming what is not there — `details.unresolved` lists each field's values.
  if (err instanceof WorkerDefinitionReferenceError) {
    const unresolved: Record<string, string[]> = {};
    for (const [field, values] of Object.entries(err.details.unresolved)) {
      if (values) unresolved[field] = [...values];
    }
    return { status: 400, code: err.code, message: err.message, details: { unresolved } };
  }
  // Legacy 308 / 783 (application/gateway/handlers.ts): `record_decision` relating Facts or a Task,
  // or `report_turn` naming Decisions, that are not there or not readable to the caller — same code
  // and `details.unresolved` shape as above (each field that has any, its ids).
  if (err instanceof DecisionReferenceError) {
    const unresolved: Record<string, string[]> = {};
    for (const [field, ids] of Object.entries(err.details.unresolved)) {
      if (ids) unresolved[field] = [...ids];
    }
    return { status: 400, code: err.code, message: err.message, details: { unresolved } };
  }
  // S11 「门确认不存在」 B-a (governance/gatekeepers/absent-answers-review.ts): `publish_operation`
  // on an observe Operation declaring answers that mean "does not exist", without
  // `absentAnswersReviewed: true` — `details.absentAnswers` says which, for the console to ask.
  if (err instanceof AbsentAnswersReviewRequiredError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Legacy 232 (review #493): a new Operation name that is empty, too long, or carries an
  // invisible / reordering character — 400 with its own code and `details` (problem, maxLength).
  if (err instanceof OperationNameInvalidError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Legacy 309: a name inside an opaque payload (a Skill's, a Procedure's, a WorkerDefinition's, a
  // new ontology type's) longer than its cap — 400 with `details` (path, maxLength).
  if (err instanceof NameTooLongError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Legacy 938: a new ontology type or identity key name that is blank, carries an invisible or
  // control character, or names an ObjectType `*` — `propose_ontology_change` and every publish
  // (`publish_ontology_version`, a pack's or module's install). 400 with each path and its problem
  // in `details`, never the name.
  if (err instanceof OntologyNameInvalidError) {
    return {
      status: 400,
      code: err.code,
      message: err.message,
      details: { problems: err.problems.map((p) => ({ ...p })) },
    };
  }
  // S11 GO12 (I-Q4): an imported or announced target declaration refused — 400 with its own code
  // and `details` (reason, operation, path).
  if (err instanceof OperationTargetInvalidError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Legacy 232: `request_action` naming nothing the gate could run — 404 with its own code and
  // `details` (gatekeeperId, whether the name is unknown or deprecated), never the name itself.
  if (err instanceof UnknownOperationError) {
    return { status: 404, code: err.code, message: err.message, details: { ...err.details } };
  }
  if (
    err instanceof ActionRequestNotFoundError ||
    err instanceof GrantNotFoundError ||
    err instanceof GatekeeperNotFoundError ||
    err instanceof OperationNotFoundError ||
    err instanceof ConnectionRequestNotFoundError ||
    // S3.3 `submit_observations`: sourceId names no Source visible to this caller.
    err instanceof SourceNotFoundError ||
    // Error-mapping followup (docs/development-tasks.md "unmapped error classes → 500"):
    //  - S3.1 `publish_ontology_version`: no `draft` ontology_versions row of the caller's for the
    //    given (id, version) — never proposed, or someone else's draft (one already published or
    //    deprecated is `IllegalTransition` instead, legacy 686).
    //  - S3.2 `resolve_conflict`/`list_conflicts`: unknown conflictId, or one RLS hides from this
    //    caller (`conflicts_visibility`'s `using` clause — same "not visible = not found"
    //    fail-closed shape `links_visibility` already has for Facts, ConflictNotFoundError's own
    //    doc comment on `getConflictForUpdate`).
    //  - S3.2 `causal_chain`/`decision_impact`: unknown decisionId.
    //  - `supersede_fact`/`invalidate_fact`/`verify_fact` (S3.3 real handlers, substrate/graph):
    //    unknown factId.
    err instanceof OntologyDraftNotFoundError ||
    err instanceof ConflictNotFoundError ||
    err instanceof DecisionNotFoundError ||
    err instanceof FactNotFoundError
  ) {
    return { status: 404, code: 'not_found', message: err.message };
  }
  if (err instanceof IllegalTransition) {
    return { status: 409, code: 'illegal_transition', message: err.message };
  }
  // R-60 `publish_ontology_version`: the draft's base is no longer its family's published head
  // (someone published another version since) — its own code so the console can tell the
  // proposer to propose again from the current version, not just "conflict".
  if (err instanceof OntologyBaseMovedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // Legacy 530: a draft on the platform-meta ontology's family — `propose_ontology_change`,
  // `publish_ontology_version`. Only the platform publishes that family; nothing was written.
  if (err instanceof OntologyFamilyReservedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // I-P1 (S10 P0): an ObjectType / ActionType name another published ontology family already
  // owns — `publish_ontology_version`, `install_module`, `upgrade_module`. Nothing was published.
  if (err instanceof OntologyNamespaceConflictError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // Legacy 303: a LinkType end would name an ObjectType no published ontology family declares —
  // the version's own (`undeclared`) or another family's naming a type this version drops
  // (`orphaned`). Same paths as I-P1 above; nothing was published.
  if (err instanceof OntologyLinkEndpointError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: {
        undeclared: err.problems.undeclared.map((p) => ({ ...p })),
        orphaned: err.problems.orphaned.map((p) => ({ ...p })),
      },
    };
  }
  // Legacy 705: a pack's LinkType end names an ObjectType of a family the pack does not require —
  // `preview_pack_install`, `install_pack`, `install_module`, `upgrade_module`. Each end says the
  // family that declares the type and, when the deployment ships it, the pack to require.
  // Nothing was published.
  if (err instanceof OntologyLinkEndpointOutsideRequiresError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: {
        ends: err.ends.map((e) => ({
          linkType: e.linkType,
          end: e.end,
          objectType: e.objectType,
          family: e.family,
          pack: e.pack,
        })),
      },
    };
  }
  // Legacy 145: `propose_entry_template_upgrade` — nothing to upgrade to, or the template / the
  // published entry version is not the one the caller looked at. Nothing was proposed.
  if (err instanceof EntryTemplateCurrentError || err instanceof EntryTemplateChangedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // S11 W1a E2-0 (legacy 48 ②): `propose_skill{skillId}` / `propose_procedure{procedureId}` on a
  // family whose latest version is still a draft, or a Skill version under another name. Nothing
  // was proposed.
  if (err instanceof FamilyDraftPendingError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { familyId: err.familyId, draftVersion: err.draftVersion },
    };
  }
  // Legacy 680: `propose_worker_definition{replacesDraft}` named a draft that is no longer the
  // caller's pending one. Nothing was proposed or discarded.
  if (err instanceof ReplacedDraftNotPendingError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { familyId: err.familyId, draftVersion: err.draftVersion },
    };
  }
  // Legacy 742: `publish_worker_definition` named a draft below the family's published head.
  // Nothing was published.
  if (err instanceof WorkerDefinitionSupersededError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: {
        familyId: err.familyId,
        draftVersion: err.draftVersion,
        publishedVersion: err.publishedVersion,
      },
    };
  }
  if (err instanceof SkillFamilyNameChangedError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { skillName: err.skillName },
    };
  }
  // S11 P1-D: a Skill name another Skill family has published — `publish_skill`,
  // `preview_pack_install`, `install_pack` (a Worker mounts Skills by name). Nothing was published.
  if (err instanceof SkillNameConflictError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { skillName: err.skillName },
    };
  }
  // Review 2026-09 (docs/development-tasks.md S2.4 "实现说明补充"): `propose_operation` over an
  // identity that already exists and is not the caller's own draft — a published/deprecated
  // Operation, another Principal's draft, an import draft (I16). Same 409 family as
  // IllegalTransition / not_published: well-formed request, the row's *state* forbids it.
  if (err instanceof OperationIdentityConflictError) {
    return { status: 409, code: 'conflict', message: err.message };
  }
  // Review #493 on #583: `discard_operation_draft` / `publish_operation` on a draft revised in
  // place since the caller read it (`draftDigest`). Nothing was written; reload and look again.
  if (err instanceof OperationDraftChangedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // Legacy 300: `publish_skill` / `publish_procedure` / `install_module` / `upgrade_module` would
  // write a version other than the one the caller reviewed. Nothing was written.
  if (err instanceof ReviewedVersionChangedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // Review #493 on #764 (F1): `publish_skill` / `publish_procedure` named the version reviewed, but
  // that draft was discarded and another proposed under the same version (`draftDigest`).
  if (err instanceof ReviewedDraftChangedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // S5.3 `register_source` (ingest-handlers.ts): the (kind, name) is another owner's Source, has
  // the other visibility, or is a private Source the caller cannot see — its own code so a
  // collector can tell "pick another name" from a generic state conflict.
  if (err instanceof SourceIdentityConflictError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // S3.11 (docs/development-tasks.md "中台控制面"): member-management invariant refusals — same
  // 409 "well-formed request, the row's current state forbids it" family as
  // OperationIdentityConflictError/IllegalTransition above (last-owner protection, self-disable,
  // an agent or internal target for set_principal_role/rotate_api_key/disable_principal, a
  // reserved create_principal display name). `details.reason` (`last_owner`, `self_disable`,
  // `platform_managed`, `human_api_key`, `reserved_name`) is additive: the code stays `conflict`
  // for every existing client, and the console says which refusal it was.
  if (err instanceof PrincipalOperationRefusedError) {
    return { status: 409, code: 'conflict', message: err.message, details: { reason: err.reason } };
  }
  // Error-mapping followup (docs/development-tasks.md "unmapped error classes → 500"): S3.2
  // `verify_fact`'s I3.6 precondition (epistemic-handlers.ts's own doc comment on this class) —
  // the Fact exists and the request is well-formed, but it has no Evidence on file yet. Same 409
  // "well-formed request, current state forbids it" family as OperationIdentityConflictError/
  // PrincipalOperationRefusedError above.
  if (err instanceof FactHasNoEvidenceError) {
    return { status: 409, code: 'conflict', message: err.message };
  }
  // STATUS leftover 89 `attest_fact` on a superseded / invalidated Fact — same family.
  if (err instanceof FactNotActiveError) {
    return { status: 409, code: 'conflict', message: err.message };
  }
  if (err instanceof PrincipalNotFoundError) {
    return { status: 404, code: 'not_found', message: err.message };
  }
  // S3.13 (docs/development-tasks.md "每用户智能体配置"): `set_agent_profile`'s own semantic
  // validation (model not in the whitelist, an unpublished Skill, an ungranted Gatekeeper, an
  // addendum over the policy's length cap, autoApproveLow when the policy forbids it) — same 400
  // bucket as HighBlastRadiusAutoApproveError/SetPolicyValidationError below.
  if (err instanceof AgentProfileValidationError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // Postgres 22P02 invalid_text_representation — a well-typed but malformed value reached a typed
  // column (e.g. a non-uuid `actionRequestId` on `approve`: the registry's `id` params are
  // `z.string().min(1)`, not uuid). The caller sent the bad value; 400, not 500 (seen on the host
  // during the S2.12 run).
  if (isPgInvalidTextRepresentation(err)) {
    return { status: 400, code: 'invalid_params', message: 'malformed identifier or value' };
  }
  // S2.13 `create_connection` (application/gateway/connection-handlers.ts): the two network legs
  // that run inline in the handler surface as upstream failures, not internal errors — the gate
  // (or the manifest URL) answered badly / not at all, and the caller can fix the endpoint or
  // retry. The gate's own `{code,message}` is preserved verbatim in `message` (e.g.
  // `connected_account_store_not_configured` → "use credentialKind: 'shared'").
  if (err instanceof ConnectionCredentialRequiredError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // Legacy 186 (governance/connections/credentials.ts): a credential in a connection's `target` or
  // `endpoint` — refused before anything is stored; `details.field` says which, never the value.
  if (err instanceof ConnectionParamsCarryCredentialsError) {
    return { status: 400, code: err.code, message: err.message, details: { ...err.details } };
  }
  // Legacy 254: `create_connection` given a gate instance enable request — `enable_gate_instance`
  // completes that one.
  if (err instanceof ConnectionRequestIsGateEnableError) {
    return {
      status: 409,
      code: 'connection_request_is_gate_enable',
      message: err.message,
      details: { gateId: err.gateId },
    };
  }
  // STATUS leftover 36 (connection-handlers.ts "Endpoint guard"): the address belongs to a
  // platform-catalog gate instance; the caller's route to it is `enable_gate_instance`.
  if (err instanceof ConnectionEndpointIsPlatformGateError) {
    return { status: 400, code: err.code, message: err.message };
  }
  // R-40 (D-19): the platform keeps this kind's connector out of `self_serve` — a platform-state
  // refusal, the same 409 family as `enable_gate_instance`'s `connector_not_preset`.
  if (err instanceof ConnectorNotSelfServeError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // P0b (application/gates/landing.ts): the address already has a Gatekeeper in this workspace
  // (`endpoint_already_connected` — one Gatekeeper per address), or the Gatekeeper an enable would
  // link is a self connection the platform suspended (`self_connection_suspended`). State, not
  // input: 409, with the Gatekeeper (and, for the first, its name) so the console can point at it.
  if (err instanceof GatekeeperLandingRefusedError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: {
        gatekeeperId: err.gatekeeperId,
        ...(err.gatekeeperName !== null ? { gatekeeperName: err.gatekeeperName } : {}),
      },
    };
  }
  // R-27: an owner-supplied `endpoint` / `manifestSource` that points at the platform's own
  // services or networks, or (legacy 413) a plain http:// URL to the public internet — refused
  // before any fetch (adapters/outbound-target). `details.reason` is the predicate's closed reason
  // (`OutboundTargetRefusalReason`), so the console can say which of the two it was; `details.field`
  // names the param the URL came in, so the console never guesses it from the text (UX acceptance
  // of #1129: the plaintext-public text mentions credentials).
  if (err instanceof OutboundTargetRefusedError) {
    return {
      status: 400,
      code: err.code,
      message: `${capability}: ${err.message}`,
      details: {
        reason: err.reason,
        ...(err.subject === 'endpoint' || err.subject === 'manifestSource'
          ? { field: err.subject }
          : {}),
      },
    };
  }
  // R-01 (D-01) connection secrets: missing / not minted for this workspace (400), reused or not
  // applicable to a platform-catalog gate (409), no gate token to derive one from (503).
  if (err instanceof ConnectionSecretInvalidError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  if (err instanceof ConnectionSecretConflictError) {
    return { status: 409, code: 'conflict', message: err.message };
  }
  // R-01 / legacy 701: the secret already belongs to a Gatekeeper, or already served a proposal to
  // move a gate; legacy 711: or it is no longer fresh — "get a new one" in every case.
  if (err instanceof ConnectionSecretInUseError || err instanceof ConnectionSecretExpiredError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // Legacy 701 (gate-address-change-handlers.ts): each refusal carries its own status and code.
  if (err instanceof GateAddressChangeError) {
    return { status: err.status, code: err.code, message: err.message };
  }
  // C-011: the workspace's owner has the gate detached (409 `gatekeeper_detached`, from every write
  // that needs it attached), and what detaching or reattaching refuses in its own words.
  if (err instanceof GatekeeperDetachedError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { gatekeeperId: err.gatekeeperId },
    };
  }
  if (err instanceof GateDetachmentError) {
    return {
      status: err.status,
      code: err.code,
      message: err.message,
      details: { gatekeeperId: err.gatekeeperId },
    };
  }
  // Legacy 168 (handles-handlers.ts): `revoke_handle`'s refusals carry their own status and code.
  if (err instanceof HandleRevokeError) {
    return { status: err.status, code: err.code, message: err.message };
  }
  if (err instanceof GateConnectionSecretsUnavailableError) {
    return { status: 503, code: 'service_unavailable', message: err.message };
  }
  if (err instanceof ConnectionManifestFetchError) {
    return { status: 502, code: 'manifest_fetch_failed', message: err.message };
  }
  if (err instanceof GatekeeperTimeoutError) {
    return { status: 504, code: 'gatekeeper_timeout', message: err.message };
  }
  if (err instanceof GatekeeperClientError) {
    // A refusal the caller can act on keeps the gate's own status and code (`gateRefusalOf`) —
    // 403 `operation_refused` used to arrive as 502 and read as an outage worth retrying; legacy
    // 700: so did 424 `target_refused` (the gate's endpoint is not an allowed target), with the
    // rule in `details.reason`.
    const refusal = gateRefusalOf(err);
    if (refusal) {
      return {
        status: refusal.status,
        code: refusal.code,
        message: err.message,
        ...(refusal.details !== undefined ? { details: refusal.details } : {}),
      };
    }
    return { status: 502, code: 'gatekeeper_error', message: `${err.code}: ${err.message}` };
  }
  if (err instanceof HighBlastRadiusAutoApproveError || err instanceof SetPolicyValidationError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // Lane-4 P2 fix (docs/development-tasks.md "Unmapped error classes → 500"): `invoke_worker`'s
  // Handle-mint path (governance/capability/handles.ts's `assertValidScope`, called from
  // `issueHandle`) throws this for a scope naming an unknown or human-channel-only capability —
  // the caller's own malformed request, not a server fault.
  if (err instanceof ScopeValidationError) {
    return { status: 400, code: 'invalid_scope', message: err.message };
  }
  // #1746 review: the Handle this call was made with was revoked while it ran (`request_action`
  // holds it until it commits, `holdCallerHandle`) — the same generic 401 as a Handle revoked
  // before the call was authenticated.
  if (err instanceof HandleRevoked) {
    return { status: 401, code: 'unauthorized', message: 'unauthorized' };
  }
  // Review fix 2026-09 (code-review finding F10 "unmapped kernel error classes drift between
  // HTTP and WS"): `invoke_worker`'s Handle-mint path (governance/capability/handles.ts's
  // `issueHandle`, called after the ScopeValidationError check above passes) throws this for an
  // invalid issuance request (unknown session, non-positive ttl) — the caller's own malformed
  // request, same 400 bucket every other Handle-mint failure mode above already uses.
  if (err instanceof HandleIssuanceError) {
    // Legacy 699: the caller's session or the Handle it attenuates from was revoked while the call
    // ran — its credential is gone, the same generic 401 as a revoked Handle. Legacy 702's
    // `acting_principal_disabled` takes the same 401: the Principal, their user or workspace was
    // disabled while the call ran. Legacy 712's `credential_revoked` too: the console session or
    // API key this call was made with was revoked (a reset, a sign-out) while it ran.
    // Legacy 714: `authority_changed` is not a lost credential — the Principal's role or user
    // changed while the call ran, and their credential is still good (a 401 would send the console
    // back to sign-in). A 409: calling again computes the Handle from what holds now, or meets a
    // 401 if that change also ended the credential. The message names nobody.
    if (err.code === 'authority_changed') return AUTHORITY_CHANGED_CONFLICT;
    if (err.code !== undefined)
      return { status: 401, code: 'unauthorized', message: 'unauthorized' };
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // Review fix 2026-09 (code-review finding F10): `invoke_worker`'s task-runtime precondition
  // (application/task/runtime.ts's `getConfiguredTaskRuntime`) throws this when the composition
  // root never called `configureTaskRuntime` — not a caller-input problem (400/404/409 all wrong)
  // and not silently a caller-invisible internal bug either (a plain 500 undersells it): the
  // kernel process itself is not ready to serve this capability yet. 503 is the one HTTP status
  // this file did not yet use for anything — added consistently with WS's new
  // SERVICE_UNAVAILABLE code below (rpc.ts).
  if (err instanceof TaskRuntimeNotConfiguredError) {
    return { status: 503, code: 'service_unavailable', message: err.message };
  }
  // S3.11 `list_models`: models.json missing/unreadable/malformed — same "kernel process itself
  // is not ready to serve this capability yet" 503 bucket as TaskRuntimeNotConfiguredError above.
  if (err instanceof ModelsCatalogUnavailableError) {
    return { status: 503, code: 'service_unavailable', message: err.message };
  }
  // S2.7 (docs/development-tasks.md S2.7 "a violated quota returns an error the entry agent can
  // relay verbatim (stable code + readable message)") — `QuotaExceededError.code` (e.g.
  // `depth_exceeded`) *is* the wire `code`, not a generic one, so the entry agent's tool-call
  // result carries the specific, stable identifier this task's acceptance criteria call for.
  if (err instanceof QuotaExceededError) {
    return { status: 429, code: err.code, message: err.message };
  }
  if (err instanceof InvokeWorkerAttenuationError) {
    return { status: 403, code: 'attenuation_denied', message: err.message };
  }
  // S3.13 runtime consumer (this task): the target WorkerDefinition is excluded by the calling
  // principal's AgentProfile.excludedWorkerDefinitions — same 403 bucket as the attenuation-denied
  // check just above (both are "this Worker is not reachable for this caller right now"), distinct
  // `code` since the two reasons are unrelated and an entry agent relaying this verbatim should not
  // conflate them.
  if (err instanceof InvokeWorkerDefinitionNotEnabledError) {
    return { status: 403, code: 'worker_definition_not_enabled', message: err.message };
  }
  if (err instanceof InvokeWorkerValidationError || err instanceof InvalidQuotaValueError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  if (err instanceof UnknownQuotaKeyError) {
    return { status: 400, code: 'unknown_quota_key', message: err.message };
  }
  if (err instanceof TaskNotFoundError) {
    return { status: 404, code: 'not_found', message: err.message };
  }
  // S11 GO5a: a GoalRun the caller may not read is not found, exactly like an unknown id
  // (`application/goal`'s `goalVisibleTo`), and so is a revision — RS3: or a refutation — it does
  // not have.
  if (
    err instanceof GoalRunNotFoundError ||
    err instanceof GoalRevisionNotFoundError ||
    err instanceof GoalRefutationNotFoundError ||
    // GO19a: so is a checkpoint, which has readers of its own (`step-approval-views.ts`).
    err instanceof StepApprovalNotFoundError
  ) {
    return { status: 404, code: 'not_found', message: err.message };
  }
  // S11 GO5b (application/goal/service.ts): a person's operation on a run they can read but may not
  // act on this way (403); one the run's state does not allow now (409, the IllegalTransition
  // family: the console reloads); a malformed request (400); a plan that does not pass, every
  // problem in `details.problems`.
  if (err instanceof GoalRunForbiddenError) {
    return { status: 403, code: 'forbidden', message: err.message };
  }
  if (err instanceof GoalRunStateError) {
    return { status: 409, code: 'illegal_transition', message: err.message };
  }
  // S11 GO8b: `approve_step_trial` named a trial that is not the step's now — its WorkerSpec, or a
  // draft it mounts (discarded, proposed again, published since); nothing was approved.
  if (err instanceof StepTrialChangedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // GO19a: `decide_step_approval` named a card that reads otherwise by now; nothing was decided.
  if (err instanceof StepApprovalChangedError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // S11 GO5c: the requester already has as many goals waiting to be confirmed as one may —
  // `details.limit` and `details.proposed`; nothing was proposed.
  if (err instanceof ProposedGoalLimitError) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  // The Turn the call comes from already proposed a goal — `details.goalRunId` and
  // `details.status`; nothing was proposed.
  if (err instanceof TurnAlreadyProposedGoalError) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  if (err instanceof GoalRunInputError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  if (err instanceof GoalPlanValidationError) {
    return {
      status: 400,
      code: 'invalid_params',
      message: err.message,
      details: { problems: [...err.problems] },
    };
  }
  // C-006 TR2 (application/trigger/errors.ts): a scheduled task not found or not the caller's to
  // change (404/403), a definition it cannot hold (400, `details.problems`), and the 409s — its
  // state, a stale revision (`details.revision`), the person's active limit (`details.limit` /
  // `details.active`), no daily cost cap, scheduled tasks off, no read-only Worker (TR3b).
  if (err instanceof TriggerError) {
    return {
      status: err.status,
      code: err.code,
      message: err.message,
      ...(err.details !== undefined ? { details: { ...err.details } } : {}),
    };
  }
  // C-005 AT0 (application/attachment/errors.ts): an attachment not found or not the caller's to
  // read or remove (404/403), its status (409 illegal_transition), and a message's own refusals of
  // the attachments it names (400 too_many_files / too_large, 409 attachment_not_ready /
  // attachment_removed / attachment_already_sent, `details.attachmentId`).
  if (err instanceof AttachmentError) {
    return {
      status: err.status,
      code: err.code,
      message: err.message,
      ...(err.details !== undefined ? { details: { ...err.details } } : {}),
    };
  }
  // S10 E3-1a (application/eval): a suite that is not there (404); a pin or gate no suite state
  // would take (400); a suite already as asked, or without the gate named (409 conflict); a name
  // another suite has (409 eval_suite_name_taken). A change made against another suite version is
  // `ReviewedVersionChangedError` (409 version_changed) above.
  if (err instanceof EvalSuiteNotFoundError || err instanceof EvalRunNotFoundError) {
    return { status: 404, code: 'not_found', message: err.message };
  }
  if (err instanceof EvalSuiteInputError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // E3-2a: this month's evaluation budget is spent — the daily cost budget's status (429), with
  // the budget and what was spent in `details`.
  if (err instanceof EvaluationBudgetExhaustedError) {
    return { status: 429, code: err.code, message: err.message, details: { ...err.details } };
  }
  // E3-2b: a stage the rest of the budget does not cover — the budget, what was spent and the
  // estimate in `details`; a draft that failed its check — each failed check in `details.problems`
  // (counts, never the text found); a version that is not a draft.
  if (err instanceof EvaluationBudgetInsufficientError) {
    return { status: 429, code: err.code, message: err.message, details: { ...err.details } };
  }
  if (err instanceof DraftCheckFailedError) {
    return {
      status: 400,
      code: err.code,
      message: err.message,
      details: { problems: err.details.problems.map((p) => ({ ...p })) },
    };
  }
  if (err instanceof EvalSkillNotADraftError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // E3-3: a publish made on other evidence than the draft has now — the latest evaluation in
  // `details`; failures of a regressed / worse evaluation not acknowledged — each in `details.items`.
  if (err instanceof EvaluationChangedError) {
    return { status: 409, code: err.code, message: err.message, details: { ...err.details } };
  }
  if (err instanceof EvaluationReviewRequiredError) {
    return {
      status: 400,
      code: err.code,
      message: err.message,
      details: { items: err.details.items.map((item) => ({ ...item })) },
    };
  }
  if (err instanceof EvalSuiteStateError) {
    return { status: 409, code: 'conflict', message: err.message };
  }
  if (err instanceof EvalSuiteNameTakenError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // E3-1b: cases the suite holds still answer through the gate to remove — `details` names them.
  if (err instanceof EvalFixtureGateInUseError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: {
        caseCount: err.details.caseCount,
        cases: err.details.cases.map((c) => ({ ...c })),
      },
    };
  }
  // S10 E1 (application/task/attribution.ts): an objective outcome given by someone who may see
  // the Turn / Task but may not judge it (403), or one its state forbids — not finished yet, or its
  // one correction already used (409, the same "current state forbids it" family as
  // IllegalTransition).
  if (err instanceof ObjectiveOutcomeForbiddenError) {
    return { status: 403, code: 'forbidden', message: err.message };
  }
  if (err instanceof ObjectiveOutcomeConflictError) {
    return { status: 409, code: 'conflict', message: err.message };
  }
  // `explain` (substrate/epistemic/explain.ts) on an id that does not resolve to a Fact/Activity/
  // Decision — found on the host as a 500 (lane-4 hookup: re-exported through
  // application/gateway/index.ts's own doc comment on why, since interfaces may not import
  // substrate directly).
  if (err instanceof ExplainNodeNotFoundError) {
    return { status: 404, code: 'not_found', message: err.message };
  }
  // S3.5 `export_prov`: caller gave zero or more than one of factId/decisionId/activityId — the
  // caller's own malformed request, same 400 bucket as every other schema-valid-but-meaning-level-
  // invalid input above (e.g. AgentProfileValidationError).
  if (err instanceof ExportProvInputError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // application/worker registry errors (S2.6 WorkerDefinitions, S2.14 Skills/Procedures) — found
  // on the host as 500s: a Procedure step referencing a nonexistent Operation must be a 400 with a
  // stable code, not an internal error. NotPublished is a 409: the row exists, its *state* forbids
  // the reference (same reasoning as IllegalTransition above).
  if (
    err instanceof WorkerDefinitionNotFoundError ||
    err instanceof SkillNotFoundError ||
    err instanceof ProcedureNotFoundError ||
    // S11 GO16b: no goal the caller can read ran the combination — as an unknown definition.
    err instanceof CombinationNotFoundError
  ) {
    return { status: 404, code: 'not_found', message: err.message };
  }
  // S11 GO16b: the combination does not qualify now — `details.shortfalls` and
  // `details.evidence`; nothing was proposed.
  if (err instanceof CombinationNotEligibleError) {
    return {
      status: 409,
      code: err.code,
      message: err.message,
      details: { shortfalls: [...err.details.shortfalls], evidence: { ...err.details.evidence } },
    };
  }
  if (err instanceof WorkerDefinitionNotPublishedError) {
    return { status: 409, code: 'not_published', message: err.message };
  }
  // S8 W3 K2 (leftover 82) `discard_draft`: the row exists and is the caller's own, but is not
  // currently `draft` — same 409 "well-formed request, the row's state forbids it" family as
  // WorkerDefinitionNotPublishedError just above.
  if (err instanceof DraftNotDiscardableError) {
    return { status: 409, code: 'not_a_draft', message: err.message };
  }
  // S10 E3-2b: the draft is being evaluated — it stays until the evaluation ends or is cancelled.
  if (err instanceof DraftEvaluatingError) {
    return { status: 409, code: err.code, message: err.message };
  }
  // Legacy 502: which step, why and what it names, as `details` (`ProcedureStepReferenceError`).
  if (err instanceof ProcedureStepReferenceError) {
    return {
      status: 400,
      code: 'invalid_step_reference',
      message: err.message,
      details: { ...err.details },
    };
  }
  // S11 GO5d-2: the goal plan a Procedure makes does not pass — the same 400 a plan's problems get.
  if (err instanceof ProcedureTemplateError) {
    return {
      status: 400,
      code: 'invalid_params',
      message: err.message,
      details: { problems: [...err.problems] },
    };
  }
  if (
    err instanceof WorkerDefinitionValidationError ||
    err instanceof WorkerDefinitionKindMismatchError ||
    err instanceof SkillValidationError
  ) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // S2.9 (docs/development-tasks.md S2.9 "malformed contract → 400"): a `report_task_result`
  // contract that is schema-valid (InvalidCapabilityParamsError already covers a syntax-level
  // malformed one) but invalid at the meaning level — a `factsToAssert[].objectId` that does not
  // exist, an `evidence[].factIndex` out of range, a `proposedOperations[].gatekeeperId` that does
  // not exist.
  if (err instanceof WorkerResultValidationError) {
    return { status: 400, code: 'invalid_params', message: err.message };
  }
  // S11 GO5d-1: a goal step's report whose `output` breaks the step's output contract — the message
  // names each place for the Worker's model; `details` carries them for a program (the places are
  // the output's keys, never a value).
  if (err instanceof TaskOutputRejectedError) {
    return {
      status: 400,
      code: 'invalid_params',
      message: err.message,
      details: {
        problems: err.problems.map((problem) => ({ ...problem })),
        problemCount: err.problemCount,
      },
    };
  }
  return { status: 500, code: 'internal_error', message: 'internal error' };
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** `request.params` shape for `POST /api/cap/:name` — Fastify validates the route pattern itself. */
interface CapabilityRouteParams {
  readonly name: string;
}

export async function handleCapabilityRoute(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: CapabilityRouteDeps,
): Promise<
  | { ok: true; result: unknown }
  | {
      ok: false;
      error: { code: string; message: string; details?: Record<string, unknown> };
    }
> {
  // Extracted before the try block — available regardless of how far the request gets (even a
  // resolveCaller/401 failure knows which capability was named), and needed by the lane-4 P2
  // error log below.
  const { name: capability } = request.params as CapabilityRouteParams;

  let workspaceId: string | undefined;
  let principalId: string | undefined;
  let onBehalfOf: string | undefined;
  let sessionId: string | undefined;
  let userId: string | undefined;
  let outcome: 'success' | 'error' = 'error';

  try {
    // S4.1: `Authorization` (API key / Handle) first, else the console session cookie; the
    // cookie path additionally needs the workspace the caller wants to act in (`X-Workspace-Id`,
    // or the `nexttime_workspace` selector cookie the console sets — see identity/console-
    // session.ts) and, since every `/api/cap/*` call is a POST, the CSRF header.
    // P-A1: a `scope:'platform'` capability is resolved without a workspace (an administrator's
    // console session; resolve-caller.ts `resolvePlatformCaller`) — an unknown capability name
    // still goes through the ordinary path so it answers 404 the way it always has.
    // Source binding (interfaces/source-binding): an agent container on the `workers` network
    // carries no credential — it is the Handle bound to its address, presented as `source`.
    const registered = getCapability(capability);
    const boundHandle = await deps.sourceBinding?.boundHandleFor(request);
    const caller =
      boundHandle !== undefined
        ? await resolveSourceBoundCaller(boundHandle, {
            pool: deps.pool,
            loadHandlePublicKey: deps.loadHandlePublicKey,
          })
        : registered?.scope === 'platform'
          ? await resolvePlatformCaller(
              {
                authorization: request.headers.authorization,
                cookie: request.headers.cookie,
                requestedWith: firstHeaderValue(request.headers[CSRF_HEADER]),
                requireCsrfHeader: true,
              },
              { pool: deps.pool, loadHandlePublicKey: deps.loadHandlePublicKey },
            )
          : await resolveRequestCaller(
              {
                authorization: request.headers.authorization,
                cookie: request.headers.cookie,
                workspaceId:
                  firstHeaderValue(request.headers[WORKSPACE_HEADER]) ??
                  parseCookieHeader(request.headers.cookie).get(WORKSPACE_COOKIE),
                requestedWith: firstHeaderValue(request.headers[CSRF_HEADER]),
                requireCsrfHeader: true,
              },
              { pool: deps.pool, loadHandlePublicKey: deps.loadHandlePublicKey },
            );

    if (caller.channel === 'platform') {
      userId = caller.user.id;
    } else if (caller.channel === 'human') {
      workspaceId = caller.principal.workspaceId;
      principalId = caller.principal.id;
      onBehalfOf = caller.principal.id;
      sessionId = caller.session.id;
      userId = caller.user?.id;
    } else {
      workspaceId = caller.claims.ws;
      principalId = caller.claims.obo;
      onBehalfOf = caller.claims.obo;
      sessionId = caller.claims.sid;
    }

    const result = await dispatchCapability(
      { pool: deps.pool },
      caller,
      capability,
      request.body ?? {},
    );

    outcome = 'success';
    reply.code(200);
    return { ok: true, result };
  } catch (err) {
    outcome = 'error';
    const mapped = mapCapabilityError(err, capability);
    reply.code(mapped.status);
    // Lane-4 P2 fix (docs/development-tasks.md "errors never logged on either transport (500s
    // invisible server-side)"): one structured line per failed call, `{capability, errorName,
    // code, status}` only — deliberately never `message`/request params, even though `message`
    // is already generic for 401/500 (mapCapabilityError's own doc comment) and could in
    // principle be logged safely for the other statuses; keeping the field set uniform across
    // every status is simpler than special-casing which ones are "safe enough" to add message to.
    request.log.error({
      capability,
      errorName: err instanceof Error ? err.name : typeof err,
      // The specific reason a credential was refused (`HandlePresentationRefused` — a
      // container-held Handle presented as a bearer token —, `HandleExpired`, `SourceBindingRefused`
      // …): a class name, never the token or the message.
      ...(err instanceof UnauthorizedError && err.cause instanceof Error
        ? { causeName: err.cause.name }
        : {}),
      // Batch D3: why authorization refused it (authorize.ts `CALL_REFUSAL_REASONS`) — a person's
      // refusal is not audited, so this line and the refusal counter are its record.
      ...(err instanceof CapabilityCallRefusedError ? { refusalReason: err.reason } : {}),
      code: mapped.code,
      status: mapped.status,
    });
    return {
      ok: false,
      error:
        mapped.details === undefined
          ? { code: mapped.code, message: mapped.message }
          : { code: mapped.code, message: mapped.message, details: mapped.details },
    };
  } finally {
    // Structured log fields (design doc §12, S1.3 subset) — never the Authorization header or
    // request/response body.
    request.log.info({
      workspaceId,
      principalId,
      onBehalfOf,
      sessionId,
      ...(userId !== undefined ? { userId } : {}),
      outcome,
      durationMs: reply.elapsedTime,
    });
  }
}
