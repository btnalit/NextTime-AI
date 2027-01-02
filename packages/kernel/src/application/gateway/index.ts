/**
 * application/gateway: the two-channel authentication and capability-dispatch front door (design
 * doc §7.1 gateway, §7.10; docs/development-tasks.md S1.3). Owns the identity tables
 * (`workspaces`/`principals`/`sessions`, migrations/core/0001_identity.sql — see auth.ts's module
 * doc for why) and exposes only this service interface; `interfaces/http` is the only consumer.
 */

export {
  generateApiKey,
  hashApiKey,
  lookupPrincipalByApiKey,
  isPlatformApiKeyShape,
  isRetiredApiKeyShape,
  RETIRED_API_KEY_MESSAGE,
  RetiredApiKeyFormat,
  lookupMembershipPrincipal,
  authenticateHuman,
  authenticateUserInWorkspace,
} from './auth.js';
export type { PrincipalRow, SessionRow, AuthenticatedHuman } from './auth.js';

export { authenticateHandle, HandlePresentationRefused } from './handle-auth.js';
export { NameTooLongError } from './name-length.js';
export type { HandleAuthDeps, HandlePresentationKind } from './handle-auth.js';

export {
  resolveCaller,
  resolvePlatformCaller,
  resolveRequestCaller,
  resolveSourceBoundCaller,
  resolveConsoleUser,
  loadHandlePublicKeyFor,
  loadHandlePrivateKeyFor,
  UnauthorizedError,
  WorkspaceRequiredError,
  PlatformAdminRequiredError,
  CsrfHeaderRequiredError,
  PasswordChangeRequiredError,
} from './resolve-caller.js';
export type {
  ResolvedCaller,
  ResolveCallerDeps,
  RequestCredentials,
  ConsoleUser,
} from './resolve-caller.js';

// R-05 (review 2026-10-02): the live-socket half of revocation — per-call recheck + kick bus.
export {
  publishSessionKick,
  recheckHumanSession,
  sessionKickVerdict,
  subscribeToSessionKicks,
} from './session-revocation.js';
export type {
  HumanCaller,
  HumanSessionRecheck,
  HumanSessionVerdict,
  SessionKick,
} from './session-revocation.js';

export {
  authorizeCapabilityCall,
  roleSatisfiesMinRole,
  CALL_REFUSAL_REASONS,
  CapabilityCallRefusedError,
  ForbiddenError,
  OperationDisabledError,
} from './authorize.js';
export type { CallRefusalReason } from './authorize.js';
export { renderCallRefusalMetrics } from './call-refusals.js';

// `explainHandler` (handlers.ts) already depends on `substrate/epistemic` directly (the six-layer
// rule permits application -> substrate); re-exported here so `interfaces/http`/`interfaces/ws`
// (which may not import substrate directly, .dependency-cruiser.cjs) can map it without their own
// layering workaround — see this module's own doc comment ("interfaces/http is the only consumer").
export { ExplainNodeNotFoundError } from '../../substrate/epistemic/index.js';

// Leftover 87: the per-call correlation context (substrate/correlation) — re-exported for the same
// reason, so `createServer`'s HTTP hook and `interfaces/ws`'s per-frame dispatch can set it.
export {
  currentCorrelationId,
  runWithCorrelationId,
} from '../../substrate/correlation/index.js';

// Legacy 977: the acting context (substrate/audit) — re-exported for the same reason, so
// `interfaces/http/auth-routes.ts` can run its routes as the person. This re-export opens none;
// who may open one is held by `acting-context.test.ts`, where auth-routes is the one interface.
export { PERSON_ACTING_CONTEXT, runWithActingContext } from '../../substrate/audit/index.js';

// Error-mapping followup (docs/development-tasks.md, "unmapped error classes → 500"): four more
// substrate error classes reachable through real S3.2/S3.3 handlers that `interfaces/http/
// capability-route.ts`/`interfaces/ws/rpc.ts` had no mapping for — same re-export shape as
// `ExplainNodeNotFoundError` just above.
//  - `ConflictNotFoundError` (`resolve_conflict`'s `getConflictForUpdate`/`markConflictResolved` —
//    also the "not visible" case: `conflicts_visibility` RLS makes a Conflict the caller cannot
//    see indistinguishable from one that does not exist, so this one class already covers both)
//    and `DecisionNotFoundError` (`causal_chain`/`decision_impact`'s `getDecisionRow`) — both S3.2
//    `epistemic`-group capabilities (`epistemic-handlers.ts`'s own module doc comment).
//  - `FactNotFoundError`/`SupersedeIdentityMismatchError` (`substrate/graph`) — `supersede_fact`/
//    `invalidate_fact`/`verify_fact` (`fact-handlers.ts`) pass a caller-supplied `factId` straight
//    into `GraphStore.supersedeFact`/`invalidateFact`/`verifyFact`, which read the row (or check
//    I5's identity match) before writing; these two became live-reachable, not merely defined,
//    once S3.3 replaced the pre-S3.3 write stubs with real handlers.
export {
  ConflictNotFoundError,
  DecisionNotFoundError,
} from '../../substrate/epistemic/index.js';
// Legacy 760: `query_decisions`' `since` that names no instant (it used to fail in Postgres, 500).
export { DecisionQuerySinceInvalidError } from '../../substrate/epistemic/index.js';
export {
  FactNotFoundError,
  SupersedeIdentityMismatchError,
} from '../../substrate/graph/index.js';
// S5.1 (docs/development-tasks.md §5b) — every Link write now runs substrate/graph's ontology
// guard; the `reject` outcome reaches every writer's capability (`assert_fact`,
// `supersede_fact`, `submit_observations`, `report_task_result`, `request_action`'s observed
// Facts, …), so it is mapped once here like the sibling substrate errors above.
export {
  MetaOntologyObjectWriteError,
  OntologyViolationError,
} from '../../substrate/graph/index.js';
// S3.1 (docs/development-tasks.md S3.1) — `propose_ontology_change`/`publish_ontology_version`
// (`ontology-handlers.ts`) pass caller input straight into `substrate/ontology/registry.ts`'s
// `proposeOntologyChange`/`publishOntologyDraft` (R-60: `OntologyBaseMovedError`, the draft's base
// is no longer the family's published head).
// I-P1 (S10 P0): either publish path, plus `install_module` / `upgrade_module` through the loader,
// refuses an ObjectType / ActionType name another family already owns; legacy 303, a LinkType end
// that would name an ObjectType no published family declares; legacy 705, a pack's LinkType end
// naming an ObjectType of a family it does not require; legacy 938, a new type or identity key
// name that is blank, carries an invisible or control character, or names an ObjectType `*`
// (also at `propose_ontology_change`); legacy 530, a draft on the platform-meta ontology's family,
// which only the platform publishes (`propose_ontology_change`, `publish_ontology_version`).
export {
  OntologyBaseMovedError,
  OntologyChangeValidationError,
  OntologyDraftNotFoundError,
  OntologyFamilyReservedError,
  OntologyLinkEndpointError,
  OntologyLinkEndpointOutsideRequiresError,
  OntologyNameInvalidError,
  OntologyNamespaceConflictError,
} from '../../substrate/ontology/index.js';
// S3.2 `verify_fact` (I3.6's "harder half" — epistemic-handlers.ts's own doc comment on this
// class): defined in the handler file itself, not a substrate module, so no six-layer workaround
// is needed — re-exported here purely to keep every capability-reachable error class importable
// from this one curated surface, matching every sibling error re-export above.
export { FactHasNoEvidenceError, FactNotActiveError } from './epistemic-handlers.js';

export {
  dispatchCapability,
  CapabilityNotFoundError,
  InvalidCapabilityParamsError,
  CapabilityNotImplementedError,
  UnstorableTextError,
  setAfterCommitErrorOf,
} from './dispatch.js';
export type { AfterCommitErrorOf, DispatchDeps } from './dispatch.js';

// S3.5 (docs/development-tasks.md §S3.5) — export-prov-handler.ts's own input-validation error;
// `interfaces/http/capability-route.ts` maps it to 400 like every other caller-input error here.
export { ExportProvInputError } from './export-prov-handler.js';

// S3.5 — explorer-read-service.ts's own `channel: 'human'` read surface for the nine Explorer
// endpoints (design doc §9.5); `interfaces/explorer-contract` is the only consumer, the same
// "one module, one purpose-built consumer" shape `gatekeeper-read-handlers.ts`'s exports below
// already follow for the web console.
export {
  getDecisionChainForExplorer,
  getProvenanceForExplorer,
  getProvenanceReportForExplorer,
  getTemporalBoundsForExplorer,
  getTemporalSnapshotForExplorer,
  listDecisionsForExplorer,
  listGraphEdgesForExplorer,
  listGraphNodesForExplorer,
  searchGraphForExplorer,
} from './explorer-read-service.js';
export type {
  DecisionChainResult,
  DecisionChainStep,
  DecisionRow as ExplorerDecisionRow,
  ExplorerEdgesParams,
  ExplorerNodesParams,
  ExplorerPage,
  ExplorerProvenanceReport,
  ExplorerProvenanceResult,
  ExplorerSearchParams,
  ExplorerSearchResultItem,
  ExplorerTemporalSnapshotResult,
  Fact as ExplorerFact,
  GraphObject as ExplorerGraphObject,
} from './explorer-read-service.js';

export type { ProvEdge, ProvGraph, ProvKind, ProvNode } from './provenance-graph.js';
export type {
  CapabilityHandler,
  CapabilityHandlerContext,
  CapabilityHandlerResult,
} from './handlers.js';
// Legacy 308: `record_decision`'s refusal of Fact ids that do not resolve (the MCP mapping reads it).
export { DecisionReferenceError } from './handlers.js';

export {
  MetaOntologyWriteForbiddenError,
  assertMetaOntologyHandleWriteAllowed,
} from './meta-ontology-guard.js';

export {
  ActionRequestDeniedError,
  GatekeeperNotFoundError,
  UnknownOperationError,
  requestActionHandler,
  setRequestActionDeps,
} from './request-action-handler.js';
export type { RequestActionHandlerDeps } from './request-action-handler.js';

export {
  createAdminWithTransaction,
  createGatekeeperActionExecutor,
  deriveDefaultIdempotencyKey,
  hashStableParams,
  reapStaleExecutingActionRequests,
  scopeExplicitIdempotencyKey,
} from './action-executor.js';
export type {
  ActionReplayer,
  GatekeeperActionExecutor,
  GatekeeperActionExecutorDeps,
  ReapStaleExecutingActionRequestsOptions,
  ReapStaleExecutingActionRequestsResult,
  WithTransactionFn,
} from './action-executor.js';

export { writeObservedFacts } from './observed-facts.js';
export type {
  ObservedFactCandidateInput,
  WrittenObservedFact,
  WrittenObservedFacts,
} from './observed-facts.js';

export { registerActionRequestDrainConsumer } from './action-request-drain-consumer.js';
export type { ActionRequestUpdatedSource } from './action-request-drain-consumer.js';

export {
  WorkerResultValidationError,
  listAllowedOperationsHandler,
  reportTaskResultHandler,
} from './worker-result-handler.js';

export {
  ConnectionCredentialRequiredError,
  ConnectionEndpointIsPlatformGateError,
  ConnectionManifestFetchError,
  ConnectionSecretConflictError,
  ConnectionSecretExpiredError,
  ConnectionSecretInUseError,
  ConnectionSecretInvalidError,
  ConnectorNotSelfServeError,
  connectGatekeeperHandler,
  createConnectionHandler,
  credentialLeftOnGateOf,
  listConnectionRequestsHandler,
  markCredentialLeftOnGate,
  mintConnectionSecretHandler,
  requestConnectionHandler,
  rotateConnectionSecretHandler,
  setConnectionHandlerDeps,
} from './connection-handlers.js';
export { platformGateIdForEndpoint, resolveGateTarget } from './gate-target.js';
export type { ResolvedGateTarget } from './gate-target.js';
export {
  forgetGatekeeperPresence,
  registerGatekeeperAddressChangedConsumer,
} from './credential-presence.js';
export { GateAddressChangeError } from './gate-address-change-handlers.js';
export { GatekeeperDetachedError } from '../../governance/gatekeepers/index.js';
export { GateDetachmentError } from './gate-detachment-handlers.js';
export { HandleRevokeError } from './handles-handlers.js';
export type { ConnectionHandlerDeps } from './connection-handlers.js';
// P0b: the one landing path's own refusals (application/gates/landing.ts) — a second
// self-connection to an address, or relinking a Gatekeeper whose self connection the platform
// suspended. Re-exported here so the transports map it alongside the connection errors.
export { GatekeeperLandingRefusedError } from '../gates/index.js';

export { publishManifestHandler } from './operation-manifest-handlers.js';

// S3.11 (docs/development-tasks.md "中台控制面") — control-plane read/management capabilities.
export {
  PrincipalNotFoundError,
  PrincipalOperationRefusedError,
} from './members-handlers.js';
export type { PrincipalDetailRow } from './members-handlers.js';

// `GatekeeperNotFoundError` itself is already exported above (from request-action-handler.js) —
// gatekeeper-read-handlers.ts re-exports the exact same class (governance/gatekeepers/index.js's
// own `GatekeeperNotFoundError`), not a second one, so it is not re-exported a third time here.
export { setGatekeeperReadHandlerDeps, probeGatekeeperHealth } from './gatekeeper-read-handlers.js';
export type { GatekeeperHealth, GatekeeperReadHandlerDeps } from './gatekeeper-read-handlers.js';

export { ModelsCatalogUnavailableError, readModelCatalog } from './models-catalog-handler.js';
export type { ModelCatalogEntry } from './models-catalog-handler.js';

// S3.13 (docs/development-tasks.md "每用户智能体配置") — agent-profile-handlers.ts.
export { AgentProfileValidationError } from './agent-profile-handlers.js';

// S3.3 (docs/development-tasks.md S3.3) — ingest-handlers.ts.
export {
  ObservationIdentityError,
  SourceIdentityConflictError,
  SourceNotFoundError,
} from './ingest-handlers.js';
