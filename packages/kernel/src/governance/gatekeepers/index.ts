/**
 * governance/gatekeepers: Gatekeeper instance registration + Operation manifest import/publish
 * (design doc §5.1.4, §7.5; docs/development-tasks.md S2.4). See registry.ts's own doc comment
 * for why this is a separate module from `governance/connections` (S2.13's human-facing
 * `request_connection` flow will call into this module's service interface, the same way
 * `governance/approval` calls into `governance/policy`/`governance/capability`).
 *
 * A Gatekeeper and its Operations are graph Objects (`substrate/ontology`'s meta-object
 * projections); the one relational table this module owns is `workspace_gate_detachments`
 * (`detachments.ts`, C-011). It exposes only this service interface — it must not be reached into from another module's internal files, and other modules
 * must not write these Object types directly (I16, `application/gateway/meta-ontology-guard.ts`).
 */

export {
  registerGatekeeper,
  getGatekeeper,
  listGatekeepers,
  gatekeeperNamesShown,
  countGatekeepers,
  findGatekeepersByEndpoint,
  gateAddressOrigin,
  gateEndpointHost,
  normalizeGateEndpoint,
  moveGatekeeperAddress,
  setGatekeeperConnectionSecretSalt,
  findGatekeeperIdByConnectionSecretSalt,
  existingGatekeeperIds,
  GatekeeperNotFoundError,
} from './registry.js';
export type {
  RegisterGatekeeperInput,
  RegisterGatekeeperResult,
  GatekeeperRecord,
  GatekeeperListEntry,
  GatekeeperByEndpointEntry,
} from './registry.js';
export { lockSelfConnectionState } from './self-connection-lock.js';
export {
  GatekeeperDetachedError,
  assertGatekeeperAttached,
  closeGateDetachment,
  findOpenGateDetachment,
  gateDetachedSince,
  openGateDetachment,
} from './detachments.js';
export type { GateDetachmentRow } from './detachments.js';

export {
  importManifest,
  storableManifestOperation,
  unstorableActedText,
  proposeOperation,
  operationOriginOf,
  getOperation,
  getPublishedOperation,
  isPublishedOperationName,
  listPublishedOperationsForGatekeepers,
  listDraftOperationsForGatekeeper,
  listOperations,
  countOperationsByGatekeeper,
  hasDeprecatedOperation,
  operationVisibleTo,
  publishOperation,
  publishOperationRevision,
  lockOperationRevision,
  getOperationVersion,
  findPublishedOperationVersionByDigest,
  publishManifest,
  publishImportedDrafts,
  deprecateOperation,
  discardOperationDraft,
  updateOperationDescription,
  importDraftDiffersFromAnnounced,
  governanceChangeNeedsRevision,
  refreshOperationGovernance,
  OPERATION_DESCRIPTION_MAX_LENGTH,
  OperationNotFoundError,
  OperationIdentityConflictError,
  OperationNameInvalidError,
  OperationTargetInvalidError,
  assertOperationTargets,
  operationProposalRefusal,
  OperationDraftChangedError,
  OperationDescriptionInvalidError,
  IllegalTransition,
} from './manifest.js';
export type { OperationDefinitionChange, OperationParamSummary } from './definition.js';
export {
  OperationDefinitionUnreadableError,
  operationDefinitionChange,
  operationContentDigest,
  operationDefinitionDiffers,
  operationDraftDigest,
  operationParams,
  operationRecordDigest,
  operationRecordDigestOrNull,
} from './definition.js';
export {
  OperationDeclaresGateOwnedParamsError,
  assertNoGateOwnedParams,
  gateOwnedParamsOfDefinition,
} from './gate-owned-params.js';
export type { GateOwnedParam, GateOwnedParamDraft } from './gate-owned-params.js';
export {
  AbsentAnswersReviewRequiredError,
  absentAnswersOfDefinition,
} from './absent-answers-review.js';
export type {
  AbsentAnswerDraft,
  OperationAbsentAnswers,
  OperationAbsentAnswersReview,
} from './absent-answers-review.js';
export { credentialDraftOf, suspectedCredentialValuesOf } from './credential-drafts.js';
export type { CredentialDraft } from './credential-drafts.js';
export type {
  OperationRecord,
  OperationViewer,
  ImportManifestInput,
  ImportManifestResult,
  SkippedOperation,
  ProposeOperationInput,
  OperationProposalRefusal,
  PublishOperationInput,
  PublishOperationRevisionInput,
  PublishManifestInput,
  ReviewedDraft,
  PublishManifestResult,
  DeprecateOperationInput,
  DiscardOperationDraftInput,
  DiscardedOperationDraft,
  UpdateOperationDescriptionInput,
  RefreshOperationGovernanceInput,
  AnnouncedManifestSource,
  RefreshOperationGovernanceResult,
  OperationRevisionDraft,
  RefreshedOperationGovernance,
} from './manifest.js';
export {
  OPERATION_FIELD_RULES,
  OPERATION_GOVERNANCE_KEYS,
  classifyOperationGovernanceChange,
  diffOperationGovernanceFields,
  operationGovernanceChange,
  operationGovernanceChangeDirection,
  governanceFitsDefinition,
  operationGovernanceFieldsOf,
  operationGovernanceProperties,
  withOperationGovernance,
} from './governance-fields.js';
export type {
  OperationGovernanceChange,
  OperationGovernanceChangeDirection,
  OperationGovernanceDiff,
  OperationGovernanceDirection,
  OperationGovernanceFieldName,
  OperationGovernanceFields,
} from './governance-fields.js';
export type { OperationOrigin } from '../../substrate/ontology/index.js';

export { getOrCreateGatekeeperServicePrincipal } from './service-principal.js';

export { SYSTEM_ACTOR_PLACEHOLDER } from './system-actor.js';
export type { McpTrustInput } from './trust.js';
export { isOperationDisabled, mcpAutoApproveAllowed } from './trust.js';
