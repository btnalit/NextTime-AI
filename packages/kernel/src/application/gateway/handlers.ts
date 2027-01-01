import type {
  ActionRequestFailureKind,
  ActionRequestStatus,
  HandleClaims,
  OutputProblem,
  RejectedOutputWire,
  Role,
  WorkerDefinitionKind,
} from '@nexttime/shared';
import {
  CACHE_READ_PERMILLE,
  GOAL_PRECEDENT_CONTEXT_LIMIT,
  WORKER_DEFINITION_NAME_MAX_LENGTH,
  getCapability,
  storableValue,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  adminAgentRefusal,
  assertAdminAgentAuthority,
} from '../../application/admin-agent/identity.js';
import { assertAdminAgentInTrialWorkspace } from '../../application/admin-agent/trial.js';
import { pushAttachment } from '../../application/attachment/index.js';
import {
  type ChatMessageRow,
  type ChatRow,
  assertChatKindAccess,
  chatMessageKind,
  chatMessageText,
  currentPrincipalId,
  endTurn,
  endUnknownRuntimeTurn,
  findOpenTurn,
  findTurnChatId,
  getChatHistory,
  getTurnToolCalls,
  listChats,
  newChat,
  publishChatPushEvent,
  publishTurnEnded,
  renameChat,
  requestTurnStop,
  requireChatAccess,
  sendChatMessage,
  setChatArchived,
} from '../../application/chat/index.js';
import type { AgentRuntime } from '../../application/host-bridge/index.js';
import { findAttributableTurn } from '../../application/host-bridge/index.js';
import {
  type EntryContextTurn,
  acknowledgeTurnContextItems,
  leaseContextItemsToTurn,
  peekContextItems,
} from '../../application/linkage/index.js';
import {
  type CanReadGoal,
  type ChainSegment,
  type ContinuationContext,
  DERIVED_TASK_IDEMPOTENCY_KEY_PREFIX,
  type InvokeWorkerInput,
  type InvokeWorkerResult,
  type RejectedOutput,
  type TaskAttributions,
  TaskNotFoundError,
  type TaskRow,
  type WorkerRunRow,
  cancelTaskRow,
  factsUndeclaredBy,
  findGoalPlannerFamily,
  findGoalReviewerFamily,
  findOperations,
  findProcedures,
  findWorkerRunBySessionId,
  findWorkers,
  getConfiguredTaskRuntime,
  getTaskVisibleTo,
  getTaskWithWorkerRuns,
  listQuotas,
  listTaskToolCalls,
  listTasksForPrincipal,
  prepareWorkerInvocation,
  proposeDefinitionFromCombination,
  readCombinationCandidates,
  readContinuationContext,
  readContinuedByOfTasks,
  readHandleObserveExclusions,
  readProcedureOutcomeHints,
  readTaskAttributions,
  readTaskChain,
  readWorkerDefinitionStats,
  reapLiveWorkerRunsWith,
  reportedAsRead,
  resolveParentAuthority,
  resolveQuotas,
  resolveWaitTimeoutMs,
  setQuotaValue,
  taskResultAsRead,
  taskVisibleTo,
  waitForOutcome,
} from '../../application/task/index.js';
import {
  type WorkerDefinitionRow,
  deprecateWorkerDefinition,
  entryTemplateStatus,
  getWorkerDefinition,
  listWorkerDefinitionsPage,
  loadEntryTemplate,
  proposeEntryTemplateUpgrade,
  proposeWorkerDefinition,
  publishWorkerDefinition,
} from '../../application/worker/index.js';
import { readAgentProfile } from '../../governance/agent-profile/index.js';
import {
  ActionRequestNotFoundError,
  type ActionRequestRow,
  MAX_ACTION_REQUEST_LIST_LIMIT,
  NO_OPERATION_DEFINITION,
  SelfApprovalNotAllowedError,
  approveActionRequest,
  assertMayApprove,
  getActionRequestVisibleTo,
  listActionRequestsForApprover,
  listPendingForApprover,
  readActionRequestFailureReasons,
  readActionRequestWaitingStates,
  readApprovalDecisions,
  rejectActionRequest,
} from '../../governance/approval/index.js';
import {
  ReviewedVersionChangedError,
  WORKER_CEILING_CAPABILITIES,
  ensureCapabilityGrant,
  listGrants,
  revokeCapabilityGrant,
} from '../../governance/capability/index.js';
import {
  GatekeeperNotFoundError,
  OperationNotFoundError,
  assertGatekeeperAttached,
  findPublishedOperationVersionByDigest,
  getGatekeeper,
  getPublishedOperation,
  isPublishedOperationName,
  operationRecordDigest,
  operationRecordDigestOrNull,
} from '../../governance/gatekeepers/index.js';
import {
  type AllowedDefinition,
  type PolicyRow,
  SetPolicyValidationError,
  assertPolicyWriteAllowed,
  autoApproveConsent,
  listPolicies,
  parseSetPolicyPayload,
  readEffectivePolicy,
  readGatekeeperPolicy,
  ruleRequesterCanApprove,
  setAutoApprovedActionKind,
  setPolicy,
} from '../../governance/policy/index.js';
import {
  countSuspectedSecrets,
  credentialReviewAudit,
  findSuspectedSecrets,
  redactSuspectedSecrets,
  scrubSecretValues,
  shownFreeTextIn,
} from '../../governance/redaction/index.js';
import type { AuditQueryFilter } from '../../substrate/audit/index.js';
import { MAX_AUDIT_QUERY_LIMIT, queryAuditPage, reconstruct } from '../../substrate/audit/index.js';
import { explainByNodeId, readableDecisionIds } from '../../substrate/epistemic/index.js';
import type {
  GraphObject,
  ListFactsInput,
  SearchInput,
  TraverseInput,
} from '../../substrate/graph/index.js';
import {
  MAX_LIST_FACTS_LIMIT,
  MAX_SEARCH_LIMIT,
  SqlGraphStore,
  objectDisplayName,
} from '../../substrate/graph/index.js';
import {
  type WorkerVocabulary,
  loadPublishedOntology,
  typesTouchedBy,
  workerVocabulary,
} from '../../substrate/ontology/index.js';
import { externalCallInTransaction } from '../../substrate/tx-external-call/index.js';
import {
  type FromTriggerView,
  type GoalViewer,
  type TaskGoalRunView,
  getGoalRun,
  goalVisibleTo,
  procedureMakesGoal,
  procedureStepsAsRead,
  readFromTriggerOfStepRuns,
  readFromTriggerOfTasks,
  readGoalRunsOfTasks,
  readGoalStepsOf,
  readRecentGoalPrecedents,
} from '../goal/index.js';
import {
  listRuntimeImagesHandler,
  piDriftHandler,
  platformStatusHandler,
  platformUpdatesHandler,
  rollEntryContainersHandler,
  rollbackRuntimeImageHandler,
  runtimeInventoryHandler,
  setActiveRuntimeImageHandler,
  setPlatformDefaultModelHandler,
} from '../platform/index.js';
import { actingNameOf, actingNamesOf } from './acting-names.js';
import { hashStableParams, scopeExplicitIdempotencyKey } from './action-executor.js';
import { toWireActionRequest } from './action-request-wire.js';
import {
  type StopOpenTurn,
  agentListProposalTargetsHandler,
  getAdminAgentStatusHandler,
  setAdminAgentTargetsHandler,
  stopAdminAgentHandlerWith,
} from './admin-agent-handlers.js';
import {
  agentGetAdminProposalHandler,
  agentListAdminProposalsHandler,
  agentWithdrawAdminProposalHandler,
  applyAdminProposalSegmentHandler,
  exportAdminProposalPackHandler,
  getAdminProposalHandler,
  getAdminProposalSegmentCountsHandler,
  listAdminProposalSegmentsHandler,
  listAdminProposalsHandler,
  previewAdminProposalSegmentHandler,
  proposeAdminProposalHandler,
  proposePackInstallHandler,
  rejectAdminProposalSegmentHandler,
  withdrawAdminProposalHandler,
} from './admin-proposal-handlers.js';
import {
  getAgentPolicyHandler,
  getAgentProfileHandler,
  setAgentPolicyHandler,
  setAgentProfileHandler,
} from './agent-profile-handlers.js';
import {
  getAttachmentHandler,
  getAttachmentLimitsHandler,
  listChatAttachmentsHandler,
  readAttachmentHandler,
  removeAttachmentHandler,
} from './attachment-handlers.js';
import {
  listChatTurnsHandler,
  markTurnOutcomeHandler,
  recordProcedureFollowedHandler,
  reportTaskOutcomeHandler,
  toWireObjectiveOutcome,
  toWireRunEnvironment,
  toWireSkillLoads,
  toWireTurnAttribution,
} from './attribution-handlers.js';
import { READ_AUDIT_ACTIONS } from './audit-reads.js';
import { ForbiddenError } from './authorize.js';
import { callingTurnId } from './calling-turn.js';
import {
  type CapabilityHandler,
  type CapabilityHandlerContext,
  requireMessageAccess,
  requirePresentedCredential,
} from './capability-handler.js';
import { computeCapabilityReachability, operationReachability } from './capability-reachability.js';
// S11 P1-B: the workspace's ChangePlan segments (安装历史) and their rollback.
import {
  getChangeSegmentHandler,
  listChangeSegmentsHandler,
  previewRollBackChangeSegmentHandler,
  rollBackChangeSegmentHandler,
  verifyChangeSegmentHandler,
} from './change-segment-handlers.js';
import {
  cancelConnectionRequestHandler,
  connectGatekeeperHandler,
  createConnectionHandler,
  listConnectionRequestsHandler,
  mintConnectionSecretHandler,
  requestConnectionHandler,
  rotateConnectionSecretHandler,
} from './connection-handlers.js';
import {
  accountOnGateKey,
  connectedAccountPresenceOf,
  servesPerson,
} from './credential-presence.js';
// S8 W3 K2 (leftover 82) — discard_draft, same one-capability-per-file convention as
// export-prov-handler.ts/operation-manifest-handlers.ts below.
import { discardDraftHandler } from './discard-draft-handler.js';
import {
  decisionViewerOf,
  draftOriginOf,
  graphReadViewerOf,
  taskViewerOf,
  visibilityKeyOf,
} from './draft-viewer.js';
import {
  attestFactHandler,
  causalChainHandler,
  decisionImpactHandler,
  findPrecedentsHandler,
  listConflictsHandler,
  queryDecisionsHandler,
  resolveConflictHandler,
  verifyFactHandler,
} from './epistemic-handlers.js';
// S10 E3-1a — evaluation suites (eval-handlers.ts, the one gateway file that imports
// application/eval).
import {
  addEvalCaseHandler,
  addEvalFixtureGateHandler,
  cancelDraftEvaluationHandler,
  createEvalSuiteHandler,
  editEvalCaseHandler,
  getDraftEvaluationHandler,
  getEvalBudgetHandler,
  getEvalCaseHandler,
  getEvalRunHandler,
  getEvalSuiteHandler,
  getGoalStatsHandler,
  getSkillPublishEvidenceHandler,
  listDraftEvaluationsHandler,
  listEvalRunsHandler,
  listEvalSealHoldsHandler,
  listEvalSuitesHandler,
  releaseEvalSealHoldHandler,
  removeEvalFixtureGateHandler,
  repinEvalSuiteHandler,
  retireEvalCaseHandler,
  startDraftEvaluationHandler,
  startEvalCaseTrialHandler,
  syncEvalFixtureGateHandler,
  withPublishEvidence,
  withSkillPublishRecord,
  withSkillPublishVerdicts,
} from './eval-handlers.js';
// S8 W1-C (F6) — execution_readiness / resolve_refs, split into their own files (same
// one-capability(-family)-per-file convention `export-prov-handler.ts`/`operation-manifest-
// handlers.ts` already established), not grown inline into this file's own map body.
import { executionReadinessHandler } from './execution-readiness-handler.js';
import { explainStepFor } from './explain-step.js';
// S3.5 (docs/development-tasks.md §S3.5) — `export_prov` was registered but had no handler
// (S3.7's inventory); wired here like every other capability handler in this file.
import { exportProvHandler } from './export-prov-handler.js';
import { assertFactHandler, invalidateFactHandler, supersedeFactHandler } from './fact-handlers.js';
import {
  approveGateAddressChangeHandler,
  listGateAddressChangesHandler,
  previewGateAddressChangeHandler,
  proposeGateAddressChangeHandler,
  rejectGateAddressChangeHandler,
  withdrawGateAddressChangeHandler,
} from './gate-address-change-handlers.js';
import {
  detachGatekeeperHandler,
  previewGatekeeperDetachHandler,
  reattachGatekeeperHandler,
} from './gate-detachment-handlers.js';
import {
  enableGateInstanceHandler,
  issueGateCredentialTokenHandler,
  listAvailableGateInstancesHandler,
  previewGateInstanceEnableHandler,
  previewGatekeeperResyncHandler,
  refreshOperationGovernanceHandler,
  requestGateInstanceEnableHandler,
} from './gate-instance-handlers.js';
import {
  getGatekeeperHandler,
  getOperationStatsHandler,
  listGatekeepersHandler,
  listOperationsHandler,
} from './gatekeeper-read-handlers.js';
// RS4-3 — what goals spent on model calls, the owner's.
import { getGoalCostHandler, getGoalCostStatsHandler } from './goal-cost-handlers.js';
// S11 GO5a: the `goal` reads; S11 GO5b: a person's operations on a run; S11 GO5c: proposing one
// (goal-handlers.ts).
import {
  approveStepTrialHandler,
  cancelGoalHandler,
  confirmGoalAcceptanceHandler,
  confirmGoalHandler,
  decidePlanRevisionHandler,
  decideStepApprovalHandler,
  endGoalHandler,
  findGoalPrecedentsHandler,
  getGoalHandler,
  getGoalRevisionHandler,
  getStepApprovalHandler,
  goalViewer,
  listGoalUnresolvedActionsHandler,
  listGoalsHandler,
  listStepApprovalsHandler,
  pauseGoalHandler,
  proposeGoalHandler,
  reconcileGoalActionHandler,
  refuteGoalHandler,
  rejectGoalHandler,
  releaseGoalHoldHandler,
  resumeGoalHandler,
  reviseGoalHandler,
  withdrawGoalRefutationHandler,
} from './goal-handlers.js';
// S8 W4-A (ui-audit G1, STATUS leftover 70/62) — same one-capability-per-file convention as
// execution-readiness-handler.ts/resolve-refs-handler.ts just above.
import { graphFreshnessHandler } from './graph-freshness-handler.js';
import { listHandlesHandler, revokeHandleHandler } from './handles-handlers.js';
import { registerSourceHandler, submitObservationsHandler } from './ingest-handlers.js';
import { issueHandleHandler } from './issue-handle-handler.js';
// Legacy 491 — list_draft_rejections, a proposer's own rejected drafts with the reason.
import { listDraftRejectionsHandler } from './list-draft-rejections-handler.js';
import { issueLlmAdminTokenHandler } from './llm-admin-handlers.js';
import {
  getLlmUsageDailyHandler,
  platformLlmUsageDailyHandler,
} from './llm-usage-daily-handlers.js';
import {
  addMemberHandler,
  createPrincipalHandler,
  disablePrincipalHandler,
  getWorkspaceHandler,
  listPrincipalsHandler,
  lookupUsersHandler,
  rotateApiKeyHandler,
  setPrincipalRoleHandler,
} from './members-handlers.js';
import { listModelsHandler, readModelCatalog } from './models-catalog-handler.js';
import { listMyActionRequestsHandler } from './my-action-requests-handler.js';
import { assertVersionNameWithin } from './name-length.js';
import { listNotificationsHandler, markNotificationsReadHandler } from './notification-handlers.js';
import {
  getTypeHandler,
  listOntologyVersionsHandler,
  listTypesHandler,
  proposeOntologyChangeHandler,
  publishOntologyVersionHandler,
  validateHandler,
} from './ontology-handlers.js';
import {
  deprecateOperationHandler,
  discardOperationDraftHandler,
  proposeOperationHandler,
  publishManifestHandler,
  publishOperationHandler,
  updateOperationDescriptionHandler,
} from './operation-manifest-handlers.js';
import {
  extraPacksStatusHandler,
  installPackHandler,
  listPacksHandler,
  previewPackInstallHandler,
} from './pack-handlers.js';
import {
  applyPlatformSegmentHandler,
  getPlatformChangeSegmentHandler,
  listPlatformChangeSegmentsHandler,
  previewPlatformSegmentHandler,
  previewRollBackPlatformChangeSegmentHandler,
  rejectPlatformSegmentHandler,
  rollBackPlatformChangeSegmentHandler,
} from './platform-change-handlers.js';
import {
  confirmGateManifestHandler,
  createGateInstanceHandler,
  deleteGateInstanceHandler,
  getGateInstanceHandler,
  issueGateHostTokenHandler,
  listConnectorPresetsHandler,
  listConnectorsHandler,
  listExternalRuntimesHandler,
  listGateInstancesHandler,
  listSelfConnectionsHandler,
  resumeSelfConnectionHandler,
  revokeExternalRuntimeHandler,
  setConnectorModeHandler,
  suspendSelfConnectionHandler,
  testGateInstanceHandler,
  updateGateInstanceHandler,
} from './platform-gates-handlers.js';
import {
  addMembershipHandler,
  createUserHandler,
  createWorkspaceHandler,
  getPlatformSettingsHandler,
  listPlatformModelsHandler,
  listUserMembershipsHandler,
  listUsersHandler,
  listWorkspacesHandler,
  mergeUserHandler,
  platformAuditQueryHandler,
  platformOverviewHandler,
  purgeUserHandler,
  purgeWorkspaceHandler,
  removeMembershipHandler,
  resetUserPasswordHandler,
  setAllowedModelsHandler,
  setMembershipRoleHandler,
  setUserBudgetHandler,
  setUserStatusHandler,
  setWorkspaceStatusHandler,
  updatePlatformSettingsHandler,
  updateUserHandler,
  updateWorkspaceHandler,
} from './platform-handlers.js';
import {
  installModuleHandler,
  listModulesHandler,
  listWorkspaceModulesHandler,
  setDefaultModulesHandler,
  upgradeModuleHandler,
} from './platform-modules-handlers.js';
// S8 W4-C (journey ⑤ 清理验收残留) — same one-capability-per-file convention as
// graph-freshness-handler.ts above.
import { platformDraftResidueHandler } from './platform-residue-handler.js';
import {
  platformStateAuditHandler,
  platformStateConnectorsHandler,
  platformStateGatesHandler,
  platformStateInvariantsHandler,
  platformStateRuntimeHandler,
  platformStateUpdatesHandler,
} from './platform-state-handlers.js';
// E2-0b (review #493 on #764, F2) — reject_draft, the reviewer's transition beside discard_draft.
import { rejectDraftHandler } from './reject-draft-handler.js';
import { observeOperationHandler, requestActionHandler } from './request-action-handler.js';
import { resolveRefsHandler } from './resolve-refs-handler.js';
import {
  displayedObject,
  grantAuditPayload,
  toWireAuditRecord,
  toWireChat,
  toWireFact,
  toWireGrant,
  toWireObject,
  toWirePolicy,
  toWireQuota,
} from './resource-wire.js';
import { issueServiceHandleHandler } from './service-handle-handler.js';
import { shownForSearch } from './shown-search.js';
import {
  deprecateProcedureHandler,
  deprecateSkillHandler,
  getProcedureStatsHandler,
  getSkillDraftVerdictsHandler,
  getSkillHandler,
  getSkillStatsHandler,
  listProceduresHandler,
  listSkillsHandler,
  proposeProcedureHandler,
  proposeSkillHandler,
  publishProcedureHandler,
  publishSkillHandler,
} from './skill-procedure-handlers.js';
import {
  confirmTriggerHandler,
  createTriggerHandler,
  deleteTriggerHandler,
  getTriggerHandler,
  listTriggerRunsHandler,
  listTriggersHandler,
  pauseTriggerHandler,
  previewTriggerScheduleHandler,
  proposeTriggerHandler,
  rejectTriggerHandler,
  releaseTriggerHoldHandler,
  resumeTriggerHandler,
  runTriggerNowHandler,
  updateTriggerHandler,
} from './trigger-handlers.js';
import { NoActiveTurnError, TurnNotFoundError } from './turn-errors.js';
import {
  listAllowedOperationsHandler,
  readAllowedOperations,
  reportTaskResultHandler,
} from './worker-result-handler.js';
import { reportToolCallsHandler } from './worker-tool-calls-handler.js';

// The two Turn errors moved to `turn-errors.ts` (S10 E1) so the attribution handlers can throw them
// without importing this file; re-exported so every existing `from './handlers.js'` import holds.
export { NoActiveTurnError, TurnNotFoundError };

/**
 * application/gateway/handlers: `CAPABILITY_HANDLERS`, the one name → handler table for every
 * capability in the registry. It started as the S1.3 read set (`get_object` / `traverse` /
 * `search` / `state_at` / `explain` / `audit_query` / `reconstruct`) and the S1.4 chat and
 * entry-agent sets, and every later capability (`export_prov`, `list_conflicts`, the platform
 * plane, …) is wired here too — dispatch.test.ts pins that every registry capability has an
 * entry. dispatch.ts's `CapabilityNotImplementedError` (HTTP 501) answers a registry row with no
 * handler: deliberately, a capability registered ahead of its implementation (`contract-only.ts`,
 * C-006 onward); otherwise a row added without one, which dispatch.test.ts refuses.
 *
 * Each handler receives an already-open `PoolClient` inside dispatch.ts's `withWorkspace()`
 * transaction (the same one `writeAudit` appends to — I11) and already-`paramsSchema`-validated
 * params (`unknown` here only because `Capability.paramsSchema` is `z.ZodType`, not a per-name
 * generic — dispatch.ts is what ties a name to its schema before calling in).
 *
 * Caller identity for the chat handlers below: `CapabilityHandler`'s signature is `(client,
 * workspaceId, params)` — dispatch.ts already knows the caller's `on_behalf_of` (it is exactly
 * what `withWorkspace()` scoped this transaction's RLS session variables to) but this task's
 * ownership only permits *adding* to this file, not changing dispatch.ts's handler signature —
 * see application/chat/service.ts's `currentPrincipalId` doc comment for how it is recovered
 * instead (reading back the `app.principal_id` session variable, the same value RLS itself reads).
 *
 * `stop_agent` and the `AgentRuntime`: this handler needs to call `AgentRuntime.stopTurn`, but an
 * `AgentRuntime` instance is constructed at composition-root time (packages/kernel/src/index.ts),
 * not available to a capability handler any other way — `setAgentRuntimeForHandlers` below is the
 * seam the composition root uses to wire it in, once, at startup (the same "module-level singleton
 * set once by the composition root" shape this file already uses for `graphStore`). A handler
 * invoked before that call (e.g. a unit test exercising `dispatchCapability` directly with no
 * runtime wired) simply finds no runtime to call `stopTurn` on, which is a safe no-op — there is
 * nothing to stop from that test's point of view anyway.
 */

export type {
  CapabilityHandler,
  CapabilityHandlerContext,
  CapabilityHandlerResult,
} from './capability-handler.js';

const graphStore = new SqlGraphStore();

// STATUS leftover 123 (D-26): the generic graph reads below (`get_object`, `traverse`, `search`,
// `list_facts`, `graph_overview`, `state_at`, `explain`) and `get_entry_context`'s Facts and counts
// are narrowed for the caller (`graphReadViewerOf`: the human, or a Handle's `obo` with that
// principal's role) — an Operation draft they may not see reads exactly like an unknown id, and no
// Fact touching it is returned.
const getObjectHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { objectId } = params as { objectId: string };
  const viewer = await graphReadViewerOf(client, workspaceId, ctx);
  const object = await graphStore.getObject(client, workspaceId, objectId, viewer);
  return {
    result: object ? toWireObject(object) : null,
    resourceType: 'object',
    resourceId: objectId,
  };
};

/** `graph_overview`: the counts `get_entry_context` carries, on their own — for the console. */
const graphOverviewHandler: CapabilityHandler = async (client, workspaceId, _params, ctx) => {
  const viewer = await graphReadViewerOf(client, workspaceId, ctx);
  const factCountsByLinkType = await graphStore.countFactsByLinkType(client, workspaceId, viewer);
  return { result: { factCountsByLinkType } };
};

/** `nodeDetails` for `traverse` / `list_facts`: one entry per id, same order. */
function toNodeDetails(
  nodeIds: readonly string[],
  objectsById: ReadonlyMap<string, GraphObject>,
): { id: string; typeName: string; name?: string }[] {
  return nodeIds.map((nodeId) => {
    const object = objectsById.get(nodeId);
    // Defensive fallback only — every node id here is a Link endpoint in this same
    // workspace/transaction, so `object` should always be found; a generic typeName here would
    // only ever surface a genuine data inconsistency, never an ordinary "not found" case (unlike
    // `resolve_refs`, which omits unmatched ids entirely).
    return {
      id: nodeId,
      typeName: object?.objectType ?? 'Object',
      ...(object ? { name: objectDisplayName(displayedObject(object)) } : {}),
    };
  });
}

// S8 W1-C (leftover 48 "邻居名称 N × get_object"): `nodeDetails` is additive alongside the
// pre-existing `nodes`/`edges` (a caller reading only those two sees identical behavior) — one
// batched `getObjectsByIds` for every reached node, not one `get_object` per node.
const traverseHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const input = params as TraverseInput;
  const viewer = await graphReadViewerOf(client, workspaceId, ctx);
  const result = await graphStore.traverse(client, workspaceId, input, viewer);
  const objectsById = await graphStore.getObjectsByIds(client, workspaceId, result.nodes, viewer);
  const nodeDetails = toNodeDetails(result.nodes, objectsById);
  return { result: { ...result, nodeDetails }, resourceType: 'object', resourceId: input.fromId };
};

// Real-model round 4 (dependency_chat 0/10): a relationship type across the whole graph, which
// `traverse` (needs a start Object) and `search` (returns Objects) cannot list. `nodeDetails`
// names every endpoint of the page in one batched read, in first-appearance order. `limit` above
// `MAX_LIST_FACTS_LIMIT` is clamped by the store and reported as `truncated: true` (§3).
const listFactsHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const input = params as ListFactsInput;
  const viewer = await graphReadViewerOf(client, workspaceId, ctx);
  const page = await graphStore.listFactsPage(client, workspaceId, input, viewer);
  const endpointIds = [
    ...new Set(page.items.flatMap((fact) => [fact.sourceObjectId, fact.targetObjectId])),
  ];
  const objectsById = await graphStore.getObjectsByIds(client, workspaceId, endpointIds, viewer);
  const truncated = input.limit !== undefined && input.limit > MAX_LIST_FACTS_LIMIT;
  return {
    result: {
      items: page.items.map(toWireFact),
      nodeDetails: toNodeDetails(endpointIds, objectsById),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(truncated ? { truncated: true as const } : {}),
    },
  };
};

// S3.7 wire fix (see PR body): previously a bare `GraphObject[]` — docs/wire-contract-
// conventions.md §3 "不返回裸数组".
// W5 (docs/STATUS.md 遗留 2): keyset-paginated via `SqlGraphStore.searchPage`. A requested `limit`
// above `MAX_SEARCH_LIMIT` is clamped by the store and reported here as `truncated: true`
// (docs/wire-contract-conventions.md §3: "超出按上限截断并在结果 `truncated: true` 标记，而非静默").
const searchHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const input = params as SearchInput;
  const viewer = await graphReadViewerOf(client, workspaceId, ctx);
  const shown = await shownForSearch(client, workspaceId, input);
  const page = await graphStore.searchPage(client, workspaceId, input, viewer, shown);
  const truncated = input.limit !== undefined && input.limit > MAX_SEARCH_LIMIT;
  return {
    result: {
      items: page.items.map(toWireObject),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(truncated ? { truncated: true as const } : {}),
    },
  };
};

const stateAtHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { objectId, at } = params as { objectId: string; at: string };
  const viewer = await graphReadViewerOf(client, workspaceId, ctx);
  const state = await graphStore.stateAt(
    client,
    workspaceId,
    { objectId, at: new Date(at) },
    viewer,
  );
  return {
    result: {
      object: state.object ? toWireObject(state.object) : null,
      facts: state.facts.map(toWireFact),
    },
    resourceType: 'object',
    resourceId: objectId,
  };
};

const explainHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { nodeId } = params as { nodeId: string };
  const result = await explainByNodeId(client, workspaceId, nodeId, {
    decisions: await decisionViewerOf(client, workspaceId, ctx),
    drafts: await graphReadViewerOf(client, workspaceId, ctx),
  });
  return {
    result: await explainStepFor(client, workspaceId, result, ctx),
    resourceType: result.nodeType,
    resourceId: nodeId,
  };
};

/** Picks the recognized `AuditQueryFilter` fields out of the capability's opaque `jsonRecord`. */
function toAuditQueryFilter(filter: Record<string, unknown> | undefined): AuditQueryFilter {
  if (!filter) return {};
  const result: { -readonly [K in keyof AuditQueryFilter]?: AuditQueryFilter[K] } = {};
  if (typeof filter.actorPrincipalId === 'string')
    result.actorPrincipalId = filter.actorPrincipalId;
  if (typeof filter.action === 'string') result.action = filter.action;
  if (typeof filter.resourceType === 'string') result.resourceType = filter.resourceType;
  if (typeof filter.resourceId === 'string') result.resourceId = filter.resourceId;
  if (typeof filter.actingThrough === 'string') result.actingThrough = filter.actingThrough;
  // Legacy 669: the console's default view, writes and decisions, narrowed before paging.
  if (filter.excludeReads === true) result.hiddenReadActions = READ_AUDIT_ACTIONS;
  if (typeof filter.limit === 'number') result.limit = filter.limit;
  return result;
}

// S3.7 wire fix (see PR body): previously a bare `AuditRecordRow[]` — §3 "不返回裸数组".
// S6-A (docs/console-completion-plan.md §5.5): keyset pagination — top-level `limit`/`cursor`
// (`platform_audit_query`'s shape); the legacy `filter.limit` still applies when the top-level
// `limit` is absent. A `limit` above `MAX_AUDIT_QUERY_LIMIT` is clamped and reported
// `truncated: true` (docs/wire-contract-conventions.md §3), the convention `search` and
// `list_action_requests` already follow.
const auditQueryHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { filter, createdFrom, createdBefore, limit, cursor } = params as {
    filter?: Record<string, unknown>;
    createdFrom?: string;
    createdBefore?: string;
    limit?: number;
    cursor?: string;
  };
  const effectiveLimit = limit ?? toAuditQueryFilter(filter).limit;
  const page = await queryAuditPage(client, workspaceId, {
    ...toAuditQueryFilter(filter),
    createdFrom,
    createdBefore,
    limit: effectiveLimit,
    cursor,
  });
  const truncated = effectiveLimit !== undefined && effectiveLimit > MAX_AUDIT_QUERY_LIMIT;
  const names = await actingNamesOf(client, workspaceId, page.items);
  return {
    result: {
      items: page.items.map((row) => toWireAuditRecord(row, actingNameOf(names, row))),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(truncated ? { truncated: true as const } : {}),
    },
  };
};

const reconstructHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { entityId } = params as { entityId: string };
  const result = await reconstruct(client, workspaceId, { objectId: entityId });
  const names = await actingNamesOf(client, workspaceId, result.auditRecords);
  return {
    result: {
      object: result.object ? toWireObject(result.object) : null,
      facts: result.facts.map(toWireFact),
      auditRecords: result.auditRecords.map((row) =>
        toWireAuditRecord(row, actingNameOf(names, row)),
      ),
    },
    resourceType: 'object',
    resourceId: entityId,
  };
};

// -------------------------------------------------------------------------------------------
// S1.4 chat handlers (docs/development-tasks.md S1.4 deliverable 2). Wired for
// `list_chats`/`new_chat`/`send_chat_message`/`stop_agent`/`get_chat_history`/`subscribe_chat` —
// every one of these is HTTP-reachable through this same `CAPABILITY_HANDLERS` map
// (`POST /api/cap/<name>`); `interfaces/ws` additionally reaches every one of them through
// `dispatchCapability` directly for the WS transport (§9.4).
// -------------------------------------------------------------------------------------------

/** See this file's module doc comment: the seam `packages/kernel/src/index.ts` (composition root)
 *  uses to wire in the real `AgentRuntime` after constructing it. */
let agentRuntime: AgentRuntime | undefined;

export function setAgentRuntimeForHandlers(runtime: AgentRuntime): void {
  agentRuntime = runtime;
}

/** S11 AA4c (`assertChatKindAccess`): the caller's Chat, as `requireChatAccess` shows it, with an
 *  admin agent's Chat refused (403 `admin_agent_refused`) once its person may no longer read it. */
async function requireChatForCaller(
  client: PoolClient,
  workspaceId: string,
  chatId: string,
): Promise<ChatRow> {
  const chat = await requireChatAccess(client, workspaceId, chatId);
  if (chat.agentKind === 'admin_agent') {
    await assertChatKindAccess(client, workspaceId, chat, await currentPrincipalId(client), 'read');
  }
  return chat;
}

const listChatsHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { includeArchived } = params as { includeArchived?: boolean };
  const principalId = await currentPrincipalId(client);
  const rows = await listChats(client, workspaceId, principalId, { includeArchived });
  // S11 AA4c: a person who may no longer read their admin agent's Chats (no longer a platform
  // administrator, the trial workspace disabled, …) does not see them listed either. The switch
  // being off is not such a reason (`assertChatKindAccess`).
  const hidesAdminChats =
    rows.some((row) => row.agentKind === 'admin_agent') &&
    (await adminAgentRefusal(client, workspaceId, principalId, true)) !== null;
  const shown = hidesAdminChats ? rows.filter((row) => row.agentKind !== 'admin_agent') : rows;
  return { result: { items: shown.map(toWireChat) } };
};

const newChatHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { title, agentKind } = params as { title?: string; agentKind?: 'entry' | 'admin_agent' };
  const principalId = await currentPrincipalId(client);
  // S11 AA4c (the AA4c plan's D4): an admin agent's Chat is started only by a person whose admin
  // agent may act here now — switched on, a trial workspace, an effective platform administrator
  // (403 `admin_agent_refused`, `details.reason`). The database also refuses one outside a trial
  // workspace (core 0053).
  if (agentKind === 'admin_agent') {
    await assertAdminAgentAuthority(client, workspaceId, principalId);
  }
  const chat = await newChat(client, workspaceId, principalId, {
    title,
    ...(agentKind === 'admin_agent' ? { agentKind } : {}),
  });
  return { result: toWireChat(chat), resourceType: 'chat', resourceId: chat.id };
};

const sendChatMessageHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { chatId, text, idempotencyKey, attachmentIds } = params as {
    chatId: string;
    text: string;
    idempotencyKey?: string;
    attachmentIds?: readonly string[];
  };
  const principalId = await currentPrincipalId(client);
  // C-005 AT2: the attachments it carries are checked and taken by `sendChatMessage`
  // (application/attachment `claimMessageAttachments`), and pushed once the message committed.
  const { message, turnId, changed, turnStatus, carriedAttachments } = await sendChatMessage(
    client,
    workspaceId,
    principalId,
    {
      chatId,
      text,
      sentWith: requireMessageAccess('send_chat_message', ctx),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(attachmentIds === undefined ? {} : { attachmentIds }),
    },
  );
  const result = { messageId: message.id, sequence: message.sequence, turnId, changed, turnStatus };
  // Legacy 1180: a running Turn shows by its first `chat.stream`; one that waits has nothing to
  // stream, so whoever has the Chat open is told.
  const waits = changed && turnStatus === 'queued';
  return {
    result,
    resourceType: 'chat',
    resourceId: chatId,
    // Legacy 673: a message sent again under its key starts nothing; the call's own row says so.
    ...(changed ? {} : { auditPayload: { alreadySent: true, messageId: message.id } }),
    ...(carriedAttachments.length > 0 || waits
      ? {
          afterCommit: async () => {
            for (const attachment of carriedAttachments) pushAttachment(attachment);
            if (waits) {
              publishChatPushEvent({
                type: 'chat.metadata',
                chatId,
                metadata: { turnId, turnStatus },
              });
            }
            return result;
          },
        }
      : {}),
  };
};

/** Stops `turn` of `chatId` — the body of `stop_agent` below, shared with `stop_admin_agent`
 *  (admin-agent-handlers.ts), which reaches the runtime only through it. Returns what to run once
 *  the caller's transaction committed, when the Turn had to be ended here. A queued Turn (legacy
 *  1180) always is: the runtime has never heard of it. */
const stopOpenTurn: StopOpenTurn = async (client, workspaceId, chatId, turn) => {
  if (turn.status === 'running') {
    await requestTurnStop(client, workspaceId, turn.id);
    const runtimeKnowsTurn = await agentRuntime?.stopTurn(turn.id);
    if (runtimeKnowsTurn !== false) return undefined;
  }
  const ended = await endUnknownRuntimeTurn(client, workspaceId, chatId, turn.id);
  return () => publishTurnEnded(ended);
};

const stopAgentHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { chatId } = params as { chatId: string };
  await requireChatForCaller(client, workspaceId, chatId);
  const open = await findOpenTurn(client, workspaceId, chatId);
  if (open) {
    // Fire-and-acknowledge: the actual end-of-turn (status='interrupted') is reported back
    // asynchronously through the AgentRuntimeEventSink, same as any other turnEnded — see
    // application/chat/event-sink.ts. A handler with no runtime wired (e.g. a unit test) simply
    // has nothing to signal, which is a safe no-op (see this file's module doc comment).
    //
    // lane-4 hookup (`application/chat/turn-recovery.ts`'s own doc comment): `stopTurn` returning
    // exactly `false` (not `void`/`undefined` — see `AgentRuntime.stopTurn`'s own contract) means
    // the runtime has no record of this Turn at all (e.g. a kernel/agent-host restart abandoned
    // it before this call) and will never independently emit the `turnEnded` that would otherwise
    // end it — end it here instead, so the Chat is not wedged behind
    // `activities_one_running_turn_per_chat_uidx` forever.
    //
    // R-55: the stop intent is recorded on the Turn first, so whichever report of its end lands
    // first — agent-host's `turnEnded` or the extension's `report_turn` — it ends `interrupted`.
    const publishEnded = await stopOpenTurn(client, workspaceId, chatId, open);
    if (publishEnded !== undefined) {
      // The `chat.metadata` push waits for this transaction's commit (turn-recovery.ts).
      const result = { stopped: true };
      return {
        result,
        resourceType: 'chat',
        resourceId: chatId,
        afterCommit: async () => {
          publishEnded();
          return result;
        },
      };
    }
  }
  return { result: { stopped: open !== null }, resourceType: 'chat', resourceId: chatId };
};

/** The wire shape `get_chat_history` returns, and what `interfaces/ws/server.ts`'s
 *  `subscribe_chat` replay reuses this same capability call for (see that file's own
 *  `ChatHistoryResult` type, kept in sync with this one by hand — both are narrow, local read-side
 *  types, not a shared exported contract). */
function toWireChatMessage(message: ChatMessageRow) {
  return {
    id: message.id,
    role: message.role,
    text: chatMessageText(message.content),
    // S2.12 host run: a `system.*` card (application/linkage/content.ts — `kind`, `actionRequestId`,
    // `taskId`, …) collapsed to its `text` here, so nothing reading history could tell a card from
    // prose or re-render it after a reload; the live `chat.message` push already carries the full
    // content (application/chat/event-sink.ts). Additive — `text` stays as-is for every client.
    content: message.content,
    // Review fix (code-review finding "chat.message payload drift"): previously omitted here —
    // every live `chat.message` push already carried this for a system message
    // (application/linkage's two push call sites), but a client loading the same row through
    // `get_chat_history`/`subscribe_chat` replay (this function) never saw it, so a system card
    // rendered live would silently stop rendering after a reload. `chatMessageKind` derives it the
    // same way those push call sites already do — `undefined` for every ordinary user/assistant/
    // tool message, unchanged.
    kind: chatMessageKind(message.content),
    createdAt: message.createdAt.toISOString(),
    sequence: message.sequence,
    // S10 E1: lets the console hang the Turn's outcome control under its reply.
    turnId: message.turnId,
  };
}

const getChatHistoryHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { chatId, cursor, limit } = params as {
    chatId: string;
    cursor?: string;
    limit?: number;
  };
  await requireChatForCaller(client, workspaceId, chatId);
  const page = await getChatHistory(client, workspaceId, { chatId, cursor, limit });
  const result =
    page.nextCursor === undefined
      ? { items: page.messages.map(toWireChatMessage) }
      : { items: page.messages.map(toWireChatMessage), nextCursor: page.nextCursor };
  return { result, resourceType: 'chat', resourceId: chatId };
};

/**
 * Legacy 255: `get_turn_tool_calls` — the tool calls one agent Turn made, for the audit page's
 * 「本轮记录」. Read as `get_chat_history` reads the Turn's Chat (`requireChatForCaller`: visible
 * under RLS, an admin agent's Chat still its person's); a Turn the caller cannot see, or an id that
 * names no `agent_turn` Activity, is 404 either way — existence is not told apart from visibility.
 */
const getTurnToolCallsHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { turnId } = params as { turnId: string };
  const chatId = await findTurnChatId(client, workspaceId, turnId);
  if (chatId === null) throw new TurnNotFoundError(workspaceId, turnId);
  await requireChatForCaller(client, workspaceId, chatId);
  const page = await getTurnToolCalls(client, workspaceId, { chatId, turnId });
  return {
    result: {
      chatId,
      items: page.messages.map(toWireChatMessage),
      ...(page.truncated ? { truncated: true as const } : {}),
    },
    resourceType: 'chat',
    resourceId: chatId,
  };
};

/** `subscribe_chat` is the one WS-only capability (§9.4) — this handler is the "no-op access-check
 *  handler" docs/development-tasks.md S1.4 deliverable 4 calls for: it exists purely so
 *  `dispatchCapability` has something to authorize against and audit; the actual socket
 *  registration and history replay are interfaces/ws/server.ts's job, run *after* this handler's
 *  transaction has already committed. */
const subscribeChatHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { chatId } = params as { chatId: string };
  await requireChatForCaller(client, workspaceId, chatId);
  return { result: { subscribed: true }, resourceType: 'chat', resourceId: chatId };
};

// -------------------------------------------------------------------------------------------
// S6-A chat lifecycle (docs/console-completion-plan.md §5.1, §6): `archive_chat` /
// `unarchive_chat` / `rename_chat`. Ownership rule (§6 "本人的 Chat；owner 可归档他人"):
//   - `requireChatAccess` first — RLS (`chats_visibility`, migrations/core/0003) decides what the
//     caller can see at all; another member's *private* chat is invisible and answers 404, the
//     same "existence is never leaked" contract every other chat handler here relies on. This
//     lane deliberately does not add an RLS bypass for the owner (isolation only ever tightens).
//   - then the caller must be the Chat's owner, or — for archive/unarchive only — hold the
//     workspace `owner` role (`ctx.principal.role`, the resolved human Principal dispatch.ts
//     threads through; `currentPrincipalRole` below is the fallback for a call with no ctx, e.g. a
//     unit test). Anything else is 403 `forbidden`.
// The service functions (application/chat/service.ts) write the domain audit row and push
// `chat.metadata`; the returned row goes through the same `toWireChat` projection `list_chats`
// uses, so the console can splice the result straight into its list.
// -------------------------------------------------------------------------------------------

async function requireChatOwnership(
  client: PoolClient,
  workspaceId: string,
  chatId: string,
  ctx: Parameters<CapabilityHandler>[3],
  options: { readonly allowWorkspaceOwner: boolean },
): Promise<{ readonly principalId: string }> {
  const chat = await requireChatForCaller(client, workspaceId, chatId);
  const caller = ctx?.principal
    ? { id: ctx.principal.id, role: ctx.principal.role }
    : await currentPrincipalRole(client, workspaceId);
  const isChatOwner = chat.ownerPrincipalId === caller.id;
  const isWorkspaceOwner = options.allowWorkspaceOwner && caller.role === 'owner';
  if (!isChatOwner && !isWorkspaceOwner) {
    throw new ForbiddenError(
      options.allowWorkspaceOwner
        ? `chat ${chatId} belongs to another principal; only its owner or the workspace owner may change it`
        : `chat ${chatId} belongs to another principal; only its owner may rename it`,
    );
  }
  return { principalId: caller.id };
}

const archiveChatHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { chatId } = params as { chatId: string };
  const { principalId } = await requireChatOwnership(client, workspaceId, chatId, ctx, {
    allowWorkspaceOwner: true,
  });
  const chat = await setChatArchived(client, workspaceId, {
    chatId,
    archived: true,
    actorPrincipalId: principalId,
  });
  return { result: toWireChat(chat), resourceType: 'chat', resourceId: chat.id };
};

const unarchiveChatHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { chatId } = params as { chatId: string };
  const { principalId } = await requireChatOwnership(client, workspaceId, chatId, ctx, {
    allowWorkspaceOwner: true,
  });
  const chat = await setChatArchived(client, workspaceId, {
    chatId,
    archived: false,
    actorPrincipalId: principalId,
  });
  return { result: toWireChat(chat), resourceType: 'chat', resourceId: chat.id };
};

const renameChatHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { chatId, title } = params as { chatId: string; title: string };
  const { principalId } = await requireChatOwnership(client, workspaceId, chatId, ctx, {
    allowWorkspaceOwner: false,
  });
  const chat = await renameChat(client, workspaceId, {
    chatId,
    title,
    actorPrincipalId: principalId,
  });
  return { result: toWireChat(chat), resourceType: 'chat', resourceId: chat.id };
};

// -------------------------------------------------------------------------------------------
// S1.4 entry-agent handlers (docs/development-tasks.md S1.4 deliverable 6). Both are
// Handle-channel — the S1.3 authorization (`authorizeCapabilityCall`, this module's caller) has
// already narrowed by the Handle's own scope by the time either handler runs.
// -------------------------------------------------------------------------------------------

/**
 * S1 scope was: pending approvals and running tasks always empty, `facts` the one real piece of
 * context (`GraphStore.listRecentFacts`). S2.11 addition (design doc §7.4 `context` injection row,
 * §8.2 "用户下一次发言时，context 事件把 Task 结果注入"; docs/development-tasks.md S2.11 deliverable 3):
 * `tasks`/`pendingApprovals` are populated from `application/linkage`'s `pending_context_items` —
 * Task outcomes, budget warnings (≥80%) and `waiting_approval` notices (`tasks` bucket), and
 * ActionRequest status changes this principal is the requester of (`pendingApprovals` bucket).
 * S11 GO17: `precedents` are the principal's most recently ended goals (`application/goal`
 * `precedents.ts` — only their own, whatever their role), as references; `find_goal_precedents`
 * reads the records. They change only when one of their goals ends, so a mid-Turn update rarely
 * carries them.
 *
 * Delivery (2026-10-02 review R-57, maintainer decision D-23): pi's `context` event fires before
 * every LLM call and its injection is not persisted, so a read must not consume.
 *   - With `turnId` (the entry runtime, every call of a Turn): the items of that Turn's Chat are
 *     leased to the Turn and returned — the same items for every call of the Turn (a second LLM
 *     call, a provider-error retry) until `report_turn` for it acknowledges them. A Chat only sees
 *     its own items.
 *   - Without `turnId`: a read-only peek over the principal's unacknowledged items (interactive /
 *     MCP sessions, which have no Turn), so such a session never takes an item away from its Chat.
 *     One exception, for an entry image built before `turnId` existed (it calls with `{}` during a
 *     rolling upgrade, and possibly longer — the runtime image is an operator setting): an `entry`
 *     session is attributed to the principal's running Turn (agent-host runs one Turn per user at a
 *     time), and its existing `report_turn` acknowledges it, so an old image gets the same
 *     semantics. With no running Turn it peeks.
 *
 * Field names deliberately unchanged from the S1 stub (`tasks`/`pendingApprovals`, not new keys) —
 * `packages/platform-extension/src/modes/entry.ts`'s `EntryContextResult`/`renderSection` already
 * render any JSON-shaped array under these two keys generically.
 */
const getEntryContextHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { turnId } = params as { turnId?: string };
  const principalId = await currentPrincipalId(client);
  // S5.5 leftover 34: one client, one query at a time (pg@9 rejects concurrent queries on a client).
  // Leftover 123: no recent Fact names an Operation draft this caller may not see.
  const viewer = await graphReadViewerOf(client, workspaceId, ctx);
  const facts = await graphStore.listRecentFacts(client, workspaceId, undefined, viewer);
  // Real-model round 4: the recent Facts are a recency sample, so the agent also gets the graph's
  // whole relationship shape — what `list_facts` can enumerate — rather than guessing from them.
  const factCountsByLinkType = await graphStore.countFactsByLinkType(client, workspaceId, viewer);
  const turn = await resolveEntryContextTurn(client, workspaceId, principalId, {
    turnId,
    sessionId: ctx?.claims?.sid,
  });
  const items = turn
    ? await leaseContextItemsToTurn(client, workspaceId, principalId, turn)
    : await peekContextItems(client, workspaceId, principalId);
  return {
    result: {
      pendingApprovals: items.pendingApprovals,
      tasks: items.tasks,
      facts: facts.map(toWireFact),
      factCountsByLinkType,
      precedents: await readRecentGoalPrecedents(
        client,
        workspaceId,
        (await goalViewer(client, ctx)).principalId,
        GOAL_PRECEDENT_CONTEXT_LIMIT,
      ),
      visibilityKey: visibilityKeyOf(workspaceId, viewer),
    },
  };
};

/** The caller's own `agent_turn` Activity `turnId` and its Chat, or `undefined` — RLS
 *  (`activities_visibility`) plus `started_by` keep it to the caller's own Turns. */
async function readOwnAgentTurn(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  turnId: string,
): Promise<EntryContextTurn | undefined> {
  const result = await client.query<{ id: string; chat_id: string | null }>(
    `select id, chat_id from activities
     where workspace_id = $1 and id = $2 and kind = 'agent_turn' and started_by = $3`,
    [workspaceId, turnId, principalId],
  );
  const row = result.rows[0];
  return row ? { turnId: row.id, chatId: row.chat_id } : undefined;
}

/** Which Turn a `get_entry_context` call serves, or `undefined` for a peek — see
 *  `getEntryContextHandler`'s doc comment. An unknown `turnId` is `TurnNotFoundError` (404), the
 *  same masking `report_turn` uses. */
async function resolveEntryContextTurn(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  input: { readonly turnId?: string; readonly sessionId?: string },
): Promise<EntryContextTurn | undefined> {
  if (input.turnId !== undefined) {
    const turn = await readOwnAgentTurn(client, workspaceId, principalId, input.turnId);
    if (!turn) throw new TurnNotFoundError(workspaceId, input.turnId);
    return turn;
  }
  if (!input.sessionId) return undefined;
  const session = await client.query<{ kind: string }>(
    'select kind from sessions where workspace_id = $1 and id = $2',
    [workspaceId, input.sessionId],
  );
  if (session.rows[0]?.kind !== 'entry') return undefined;
  const running = await findAttributableTurn(client, { workspaceId, principalId });
  if (!running?.wasRunning) return undefined;
  return readOwnAgentTurn(client, workspaceId, principalId, running.id);
}

/** Text an agent wrote that the kernel stores for people to read (a Turn's `report_turn` summary
 *  and decisions, a `record_decision` summary) — scrubbed of every secret-looking value, as the
 *  Turn's own reply is (application/chat's `redactMessageContent`; governance/redaction has the
 *  why: the agent runs next to its own Handle and can be talked into repeating it). Legacy 183.
 *  Capability params are bounded (1 MiB), and the scrub is linear. */
function scrubAgentText(text: string): string {
  return scrubSecretValues(text).value;
}

/**
 * §7.2 "扩展每轮把 turn_id 写入会话条目...回传 Turn 结果". Ends a still-running Turn Activity
 * `completed` through `endTurn` (R-55 — a Turn already ended keeps its status) and records
 * `summary`/`decisions` in `activities.metadata` (idempotent — a second `report_turn` for an
 * already-ended Turn re-merges the same metadata rather than erroring, matching entry.ts's own
 * retry-tolerant `agent_settled` handler). Visibility/ownership is enforced by `activities`' own
 * RLS policy (`activities_visibility`, migrations/core/0003_chat.sql) — a `turnId` outside the
 * caller's own chats simply matches no row, indistinguishable from a nonexistent one, same masking
 * convention as application/chat/service.ts's `requireChatAccess`.
 *
 * `summary` is agent text, stored the way the Turn's reply is: every secret-looking value scrubbed
 * first (`scrubAgentText`, legacy 183).
 *
 * Legacy 783: `decisions` are Decision ids, as the schema says — each must name a Decision the
 * caller can read (`readableDecisionIds`, `query_decisions`' visibility: an id it may not read is
 * refused exactly like one that names none), else {@link DecisionReferenceError} before anything
 * is written: the Turn is not ended and nothing is recorded on it. They are stored as sent. No
 * caller sends them today (the entry extension reports `turnId` and `summary` only).
 */
const reportTurnHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { turnId, summary, decisions } = params as {
    turnId: string;
    summary: string;
    decisions?: string[];
  };
  // Legacy 320 (`HANDLERS_SETTLING_UNSTORABLE_TEXT`, dispatch.ts): the summary is the agent's own
  // account of a Turn that already happened, so U+0000 in it is stored as the visible `\u{0}`
  // (counted on the Turn) rather than refusing the report and leaving the Turn's end unrecorded.
  // `decisions` are Decision ids, which the schema holds to uuid shape (legacy 783).
  const sentDecisionIds = idsOnceByLowercase(decisions ?? []);
  if (sentDecisionIds.size > 0) {
    const readable = await readableDecisionIds(
      client,
      workspaceId,
      [...sentDecisionIds.keys()],
      await decisionViewerOf(client, workspaceId, ctx),
    );
    const unreadable = [...sentDecisionIds]
      .filter(([key]) => !readable.has(key))
      .map(([, decisionId]) => decisionId);
    if (unreadable.length > 0) {
      throw new DecisionReferenceError('report_turn', { decisions: unreadable });
    }
  }
  const storableSummary = storableValue(scrubAgentText(summary));
  const metadataPatch: Record<string, unknown> = { summary: storableSummary.value };
  if (storableSummary.escaped > 0) metadataPatch.unstorableEscaped = storableSummary.escaped;
  if (decisions !== undefined) metadataPatch.decisions = decisions;

  // R-55: the status move goes through the one Turn transition (application/chat's `endTurn`): a
  // Turn that already ended (Stop, accept timeout, agent-host's own `turnEnded`) keeps its status,
  // one whose stop was requested ends `interrupted`, and the writer that moves it enqueues
  // `TurnCompleted` and pushes `chat.metadata` (after the commit — `afterCommit` below).
  //
  // Turn-end ordering: a Turn the runtime is still carrying (`ownsTurnEnd` — agent-host has not
  // reported it ended, or this kernel has not finished persisting what agent-host sent before its
  // `turnEnded`) is NOT ended here. agent-host reports the Turn's messages and then its `turnEnded`
  // on one ordered stream, and the runtime persists them in that order, so the Turn reaches its
  // terminal status only after every assistant message the kernel received for it is committed.
  // This call comes from the entry extension over a separate connection on the same `agent_settled`,
  // and ending the Turn from here let a client see it `completed` before its answer was stored.
  // The summary, decisions and context acknowledgement below are recorded either way.
  const ended =
    agentRuntime?.ownsTurnEnd?.(turnId) === true
      ? undefined
      : await endTurn(client, workspaceId, turnId, 'completed');
  const result = await client.query<{ id: string; status: string }>(
    `update activities
     set metadata = metadata || $3::jsonb
     where workspace_id = $1 and id = $2 and kind = 'agent_turn'
     returning id, status`,
    [workspaceId, turnId, JSON.stringify(metadataPatch)],
  );
  const row = result.rows[0];
  if (!row) throw new TurnNotFoundError(workspaceId, turnId);

  // R-57 (D-23): reporting the Turn acknowledges the context items it was shown
  // (`get_entry_context` leased them to it), so the next Turn does not see them again.
  await acknowledgeTurnContextItems(client, workspaceId, await currentPrincipalId(client), turnId);

  const reported = { turnId: row.id, status: row.status };
  return {
    result: reported,
    resourceType: 'activity',
    resourceId: turnId,
    ...(ended
      ? {
          afterCommit: async () => {
            publishTurnEnded(ended);
            return reported;
          },
        }
      : {}),
  };
};

/** How many of a refusal's ids {@link DecisionReferenceError}'s message names per field; `details`
 *  has all. */
const DECISION_REFERENCE_MESSAGE_IDS = 10;

/** The id fields {@link DecisionReferenceError} names: `record_decision`'s `relatedFactIds`
 *  (legacy 308) and `relatedTaskId`, and `report_turn`'s `decisions` (legacy 783). */
type DecisionReferenceField = 'relatedFactIds' | 'relatedTaskId' | 'decisions';

/** Each field's ids that do not resolve, as first sent, in the order sent — only the fields that
 *  have any (the shape `WorkerDefinitionReferenceError`'s `details.unresolved` has). */
export type UnresolvedDecisionReferences = Partial<
  Readonly<Record<DecisionReferenceField, readonly string[]>>
>;

const DECISION_REFERENCE_FIELDS: readonly DecisionReferenceField[] = [
  'relatedFactIds',
  'relatedTaskId',
  'decisions',
];

const DECISION_REFERENCE_WHAT: Readonly<
  Record<DecisionReferenceField, { one: string; many: string; pass: string }>
> = {
  relatedFactIds: {
    one: 'Fact',
    many: 'Facts',
    pass: 'ids of Facts the graph tools returned (list_facts, traverse, state_at)',
  },
  relatedTaskId: {
    one: 'Task',
    many: 'Tasks',
    pass: 'the id of a Task you can read (get_task, list_tasks)',
  },
  decisions: {
    one: 'Decision',
    many: 'Decisions',
    pass: 'ids of Decisions you can read (record_decision returned them)',
  },
};

/**
 * 400 `unresolved_references` — an id that names something not there or that the caller may not
 * read (the two read the same, and the answer never says which), so nothing was recorded:
 *   - legacy 308: `record_decision`'s `relatedFactIds`, a Fact the caller cannot read;
 *   - legacy 783: `record_decision`'s `relatedTaskId`, a Task `get_task` would not show the caller;
 *     `report_turn`'s `decisions`, a Decision `query_decisions` would not show it.
 * `details.unresolved` lists, per field that has any, each such id once, in the order sent.
 */
export class DecisionReferenceError extends Error {
  readonly code = 'unresolved_references' as const;
  readonly details: { readonly unresolved: UnresolvedDecisionReferences };
  constructor(
    capability: 'record_decision' | 'report_turn',
    unresolved: UnresolvedDecisionReferences,
  ) {
    const fields = DECISION_REFERENCE_FIELDS.filter(
      (field) => (unresolved[field]?.length ?? 0) > 0,
    );
    const named = fields
      .map((field) => {
        const ids = unresolved[field] ?? [];
        const what = DECISION_REFERENCE_WHAT[field];
        const shown = ids
          .slice(0, DECISION_REFERENCE_MESSAGE_IDS)
          .map((id) => JSON.stringify(id))
          .join(', ');
        const more = ids.length - DECISION_REFERENCE_MESSAGE_IDS;
        const count = ids.length;
        return `${field} names ${count} ${count === 1 ? `${what.one} that is` : `${what.many} that are`} not there or not readable to you (${shown}${more > 0 ? `, and ${more} more` : ''})`;
      })
      .join('; ');
    const pass = fields.map((field) => DECISION_REFERENCE_WHAT[field].pass).join('; ');
    const them = fields.length === 1 && fields[0] === 'relatedTaskId' ? 'it' : 'them';
    super(
      `${capability}: ${named}, so nothing was recorded. Pass only ${pass}, or leave ${them} out.`,
    );
    this.name = 'DecisionReferenceError';
    const copied: Partial<Record<DecisionReferenceField, readonly string[]>> = {};
    for (const field of fields) copied[field] = [...(unresolved[field] ?? [])];
    this.details = { unresolved: copied };
  }
}

/** Each id once, by its lowercase form (a uuid in any case names the same row, and Postgres returns
 *  it lowercase), mapped to the id as first sent — which a refusal names. */
function idsOnceByLowercase(ids: readonly string[]): Map<string, string> {
  const sent = new Map<string, string>();
  for (const id of ids) {
    const key = id.toLowerCase();
    if (!sent.has(key)) sent.set(key, id);
  }
  return sent;
}

/**
 * `record_decision` (design doc §5.2 `Turn --generated--> Decision`; docs/development-tasks.md
 * S2.11 deliverable 4). `decisions.activity_id` *is* the edge — the same relational-FK-as-edge
 * convention `tasks.created_by_activity_id` already uses for `Turn --generated--> Task`
 * (`invokeWorkerHandler`'s own doc comment has the parallel reasoning), not a `links` row: neither
 * a Turn nor a Decision is a graph Object (`objects`/`links`' `source_object_id`/`target_object_id`
 * are `objects` FKs — migrations/core/0002_substrate.sql — and no ontology YAML in this repo
 * projects either one as one), so there is no `generated` LinkType to add anywhere today; if a
 * future task ever projects Turn/Decision as graph Objects, that YAML addition belongs with that
 * projection work, not here.
 *
 * Only `wasRunning === true` is accepted (mirrors `invokeWorkerHandler`'s identical choice, same
 * reasoning: "generated" means *during*, not *shortly after*) — safe to require unconditionally
 * because `record_decision` is entry-only (`governance/capability/handles.ts`'s
 * `ENTRY_CEILING_EXTRA_CAPABILITY_NAMES`, not in `WORKER_CEILING_EXTRA_CAPABILITY_NAMES`), so every
 * legitimate caller already has a Turn in progress by construction.
 *
 * Starts `proposed` (`packages/shared`'s `DECISION_TRANSITIONS`) — `decided_by`/`decided_at` stay
 * null; nothing in this codebase transitions an entry-agent-recorded Decision onward yet (S2.3's
 * own Approval Decisions, `governance/approval/decide.ts`, are a separate, already-resolved write
 * path). `relatedFactIds`/`relatedTaskId` (the capability's own `paramsSchema`, `packages/shared/
 * src/capabilities.ts`) have no dedicated `decisions` columns — S2.3's own implementation notes
 * flag this exact gap ("关联语义...本任务不代为决定") without resolving it; stashed in the existing
 * free-form `rationale` jsonb here rather than a new migration column speculatively adding a query
 * shape nothing yet needs.
 *
 * `summary` is agent text, stored scrubbed (`scrubAgentText`, legacy 183).
 *
 * Legacy 308: every `relatedFactIds` entry must name a Fact the caller can read
 * (`graphStore.readableFactIds`, with the caller's viewer — the visibility `explain` applies, so
 * an id it may not read is refused exactly like an unknown one and the answer never says it
 * exists). Legacy 783: `relatedTaskId` likewise must name a Task the caller can read — `get_task`'s
 * own check (`getTaskVisibleTo` with `taskViewerOf`), whose not-found an unknown id and another
 * person's Task share. Otherwise {@link DecisionReferenceError}, naming every id of both fields
 * that does not resolve, and nothing is recorded. A Decision is never deleted, so a dangling id
 * would stay in its provenance for good.
 */
const recordDecisionHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { summary, relatedFactIds, relatedTaskId } = params as {
    summary: string;
    relatedFactIds?: string[];
    relatedTaskId?: string;
  };
  const principalId = await currentPrincipalId(client);
  const attributedTurn = await findAttributableTurn(client, { workspaceId, principalId });
  if (!attributedTurn?.wasRunning) throw new NoActiveTurnError();

  const unresolved: { relatedFactIds?: string[]; relatedTaskId?: string[] } = {};
  const sentFactIds = idsOnceByLowercase(relatedFactIds ?? []);
  if (sentFactIds.size > 0) {
    const viewer = await graphReadViewerOf(client, workspaceId, ctx);
    const readable = await graphStore.readableFactIds(
      client,
      workspaceId,
      [...sentFactIds.keys()],
      viewer,
    );
    const unreadable = [...sentFactIds]
      .filter(([key]) => !readable.has(key))
      .map(([, factId]) => factId);
    if (unreadable.length > 0) unresolved.relatedFactIds = unreadable;
  }
  if (relatedTaskId !== undefined) {
    const viewer = await taskViewerOf(client, workspaceId, ctx);
    const readable = await getTaskVisibleTo(client, workspaceId, viewer, relatedTaskId).then(
      () => true,
      (err: unknown) => {
        if (err instanceof TaskNotFoundError) return false;
        throw err;
      },
    );
    if (!readable) unresolved.relatedTaskId = [relatedTaskId];
  }
  if (unresolved.relatedFactIds !== undefined || unresolved.relatedTaskId !== undefined) {
    throw new DecisionReferenceError('record_decision', unresolved);
  }

  const result = await client.query<{ id: string; status: string }>(
    `insert into decisions (workspace_id, status, activity_id, summary, rationale)
     values ($1, 'proposed', $2, $3, $4::jsonb)
     returning id, status`,
    [
      workspaceId,
      attributedTurn.id,
      scrubAgentText(summary),
      JSON.stringify({
        relatedFactIds: relatedFactIds ?? [],
        relatedTaskId: relatedTaskId ?? null,
      }),
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('record_decision: INSERT ... RETURNING produced no row');

  return {
    result: { id: row.id, status: row.status, turnId: attributedTurn.id },
    resourceType: 'decision',
    resourceId: row.id,
  };
};

// -------------------------------------------------------------------------------------------
// S2.6 worker-definition-registry handlers (docs/development-tasks.md S2.6 deliverable 3). Date
// fields are projected to ISO strings for the wire, same convention as `toWireChatMessage` above.
// -------------------------------------------------------------------------------------------

/** The workspace's kernel Worker families: the goal planner's (S11 GO9a) and the goal reviewer's
 *  (S11 GO18) — a version of either reads as the platform's (`toWireWorkerDefinition`). */
interface KernelWorkerFamilies {
  readonly planner: string | null;
  readonly reviewer: string | null;
}

async function kernelWorkerFamilies(
  client: PoolClient,
  workspaceId: string,
): Promise<KernelWorkerFamilies> {
  return {
    planner: await findGoalPlannerFamily(client, workspaceId),
    reviewer: await findGoalReviewerFamily(client, workspaceId),
  };
}

/** `families`: the workspace's kernel Worker families ({@link kernelWorkerFamilies}), so a version
 *  of the planner's reads as the planner's (S11 GO9a) and one of the reviewer's as the reviewer's
 *  (S11 GO18). */
function toWireWorkerDefinition(row: WorkerDefinitionRow, families: KernelWorkerFamilies) {
  return {
    id: row.id,
    version: row.version,
    kind: row.kind,
    status: row.status,
    definition: row.definition,
    proposedBy: row.proposedBy,
    ...(row.origin !== null ? { origin: row.origin } : {}),
    publishedBy: row.publishedBy,
    createdAt: row.createdAt.toISOString(),
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    goalPlanner: row.id === families.planner,
    ...(row.id === families.reviewer ? { goalReviewer: true } : {}),
    ...(row.derivedFrom !== null ? { derivedFrom: row.derivedFrom } : {}),
  };
}

const proposeWorkerDefinitionHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { definitionId, replacesDraft, kind, definition } = params as {
    definitionId?: string;
    replacesDraft?: number;
    kind: WorkerDefinitionKind;
    definition: Record<string, unknown>;
  };
  // Legacy 309: the cap `propose_definition_from_combination`'s name has, on a name the
  // definition has not had yet (a version may rename it; `name` only ranks it in a text search).
  const { name } = definition;
  if (typeof name === 'string') {
    await assertVersionNameWithin(client, {
      table: 'worker_definitions',
      workspaceId,
      recordId: definitionId,
      name,
      path: 'definition.name',
      maxLength: WORKER_DEFINITION_NAME_MAX_LENGTH,
    });
  }
  const principalId = await currentPrincipalId(client);
  const row = await proposeWorkerDefinition(client, workspaceId, principalId, {
    definitionId,
    replacesDraft,
    kind,
    definition,
    origin: draftOriginOf(ctx),
  });
  return {
    result: toWireWorkerDefinition(row, await kernelWorkerFamilies(client, workspaceId)),
    resourceType: 'worker_definition',
    resourceId: row.id,
  };
};

// Legacy 145 (`application/worker/entry-template.ts`): the template is read from the image's
// `ONTOLOGY_DIR` on each call — a person asks for it, rarely, and a new release's template shows
// without a restart of anything that cached it.
const getEntryTemplateStatusHandler: CapabilityHandler = async (client, workspaceId) => {
  const status = await entryTemplateStatus(client, workspaceId, await loadEntryTemplate());
  return {
    result: {
      template: {
        digest: status.template.digest,
        systemPrompt: status.template.systemPrompt,
        capabilities: [...status.template.capabilities],
      },
      current:
        status.current && status.currentDigest
          ? {
              definitionId: status.current.id,
              version: status.current.version,
              digest: status.currentDigest,
            }
          : null,
      differs: [...status.differs],
    },
  };
};

// Legacy 145: a draft only — what runs changes when someone publishes it. The audit row carries
// the template digest the draft was made from, so "is this workspace on the latest template" can
// be answered from it later.
const proposeEntryTemplateUpgradeHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { templateDigest, basedOn } = params as {
    templateDigest: string;
    basedOn: { definitionId: string; version: number } | null;
  };
  const principalId = await currentPrincipalId(client);
  const upgrade = await proposeEntryTemplateUpgrade(
    client,
    workspaceId,
    principalId,
    await loadEntryTemplate(),
    { templateDigest, basedOn },
    draftOriginOf(ctx),
  );
  return {
    result: {
      draft: toWireWorkerDefinition(upgrade.draft, await kernelWorkerFamilies(client, workspaceId)),
      templateDigest: upgrade.templateDigest,
      basedOn: upgrade.basedOn,
      differs: [...upgrade.differs],
      created: upgrade.created,
    },
    resourceType: 'worker_definition',
    resourceId: upgrade.draft.id,
    auditPayload: {
      templateDigest: upgrade.templateDigest,
      basedOn: upgrade.basedOn,
      draftVersion: upgrade.draft.version,
      differs: [...upgrade.differs],
      created: upgrade.created,
    },
  };
};

// D-24: `publish_worker_definition`/`deprecate_worker_definition` are `minRole: 'builder'`, and
// the service checks the locked row's proposer against the caller (owner exempt) —
// `governance/capability/publish-authority.ts`.
const publishWorkerDefinitionHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { definitionId, version, credentialsReviewed } = params as {
    definitionId: string;
    version: number;
    credentialsReviewed?: boolean;
  };
  const caller = await currentPrincipalRole(client, workspaceId);
  const row = await publishWorkerDefinition(
    client,
    workspaceId,
    caller.id,
    { definitionId, version },
    { principalId: caller.id, role: caller.role, credentialsReviewed },
    // Legacy 302: a model the version names is one the llm-proxy catalog offers — read as
    // `set_agent_profile` reads it (unreadable: 503, never published unchecked).
    {
      modelCatalog: async () =>
        new Set(
          (await readModelCatalog(process.env, { withHealth: false })).map((entry) => entry.id),
        ),
    },
  );
  return {
    result: toWireWorkerDefinition(row, await kernelWorkerFamilies(client, workspaceId)),
    resourceType: 'worker_definition',
    resourceId: row.id,
    auditPayload: credentialReviewAudit(
      countSuspectedSecrets(row.definition, { secretFields: true }),
    ),
  };
};

const deprecateWorkerDefinitionHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { definitionId, version } = params as { definitionId: string; version: number };
  const caller = await currentPrincipalRole(client, workspaceId);
  const row = await deprecateWorkerDefinition(
    client,
    workspaceId,
    { definitionId, version },
    { principalId: caller.id, role: caller.role },
  );
  return {
    result: toWireWorkerDefinition(row, await kernelWorkerFamilies(client, workspaceId)),
    resourceType: 'worker_definition',
    resourceId: row.id,
  };
};

// S8 W1-C (leftover 48 pagination list): `limit`/`cursor` → `nextCursor`/`truncated`, via the
// paginated `listWorkerDefinitionsPage` (kept separate from `listWorkerDefinitions`, which
// `find_workers`/`resolveAvailableResources` still call unpaginated — see that function's own doc
// comment).
// S8 W2-U2b (audit R6 "草稿保存后找不回"): `includeOwnDrafts` (default false, unchanged behavior)
// additionally surfaces the caller's own `draft` rows — `listWorkerDefinitionsPage`'s own doc
// comment carries the I16 read-privacy predicate.
// Legacy 1141: `maxTokenBudget` is `resolveQuotas`'s — the same value `list_quotas` reports and
// `taskTokenBudget` holds a declared budget to — and only that one quota, so a builder (who cannot
// read `list_quotas`) sees the cap on the budgets it declares without seeing any other quota.
const listWorkerDefinitionsHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { kind, limit, cursor, includeOwnDrafts } = params as {
    kind?: WorkerDefinitionKind;
    limit?: number;
    cursor?: string;
    includeOwnDrafts?: boolean;
  };
  const principalId = await currentPrincipalId(client);
  const page = await listWorkerDefinitionsPage(client, workspaceId, principalId, {
    kind,
    limit,
    cursor,
    includeOwnDrafts,
  });
  const families = await kernelWorkerFamilies(client, workspaceId);
  const { maxTokenBudget } = await resolveQuotas(client, workspaceId);
  return {
    result: {
      items: page.items.map((row) => toWireWorkerDefinition(row, families)),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(page.truncated !== undefined ? { truncated: page.truncated } : {}),
      maxTokenBudget,
    },
  };
};

/** S11 GO15a: one version of a WorkerDefinition — a published or deprecated version to every
 *  person, a draft only to its proposer (legacy 492, the rule `requirePublishedWorkerDefinition`
 *  applies); `null` for anything else, as for a version nothing has. One more than
 *  `list_worker_definitions` shows: a deprecated version reads too, since a step can sit on one and
 *  the console sets the step's WorkerSpec against it (no draft and no credential in it). */
const getWorkerDefinitionHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { definitionId, version } = params as { definitionId: string; version: number };
  const principalId = await currentPrincipalId(client);
  const row = await getWorkerDefinition(client, workspaceId, { definitionId, version });
  if (!row || (row.status === 'draft' && row.proposedBy !== principalId)) return { result: null };
  return {
    result: toWireWorkerDefinition(row, await kernelWorkerFamilies(client, workspaceId)),
  };
};

/** S11 GO16a (legacy 569): a WorkerDefinition family's statistics, counted when read
 *  (application/task/worker-definition-stats.ts) — the same audience and reasoning as
 *  `get_skill_stats`. */
const getWorkerDefinitionStatsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { definitionId } = params as { definitionId: string };
  const stats = await readWorkerDefinitionStats(
    client,
    workspaceId,
    definitionId,
    await goalReaderOf(client, ctx),
  );
  return { result: stats, resourceType: 'worker_definition', resourceId: definitionId };
};

// A WorkerSpec's digest is shown only to a caller who can read a goal it ran in — `goalVisibleTo`
// with their goal viewer (the requester, or the owner on the human channel), the rule the goal
// reads apply (review #493 on #1064); GO16b's candidates read a WorkerSpec's content by the same
// rule (F7 = A).
async function goalReaderOf(
  client: PoolClient,
  ctx: CapabilityHandlerContext | undefined,
): Promise<{ principalId: string; canReadGoal: CanReadGoal }> {
  const viewer = await goalViewer(client, ctx);
  return {
    principalId: viewer.principalId,
    canReadGoal: (goal) => goalVisibleTo(viewer, goal),
  };
}

const getCombinationCandidatesHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { definitionId } = params as { definitionId: string };
  const candidates = await readCombinationCandidates(
    client,
    workspaceId,
    definitionId,
    await goalReaderOf(client, ctx),
  );
  return { result: candidates, resourceType: 'worker_definition', resourceId: definitionId };
};

const proposeDefinitionFromCombinationHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const input = params as {
    definitionId: string;
    version: number;
    specDigest: string;
    name: string;
  };
  const proposed = await proposeDefinitionFromCombination(
    client,
    workspaceId,
    await goalReaderOf(client, ctx),
    input,
  );
  return {
    result: toWireWorkerDefinition(proposed.row, await kernelWorkerFamilies(client, workspaceId)),
    resourceType: 'worker_definition',
    resourceId: proposed.row.id,
    // The combination, its evidence now, and where its WorkerSpec was read from (coordinator,
    // GO16 F7): the goal, the plan revision and the step.
    auditPayload: {
      derivedFrom: {
        definitionId: input.definitionId,
        version: input.version,
        specDigest: input.specDigest,
      },
      evidence: proposed.evidence,
      source: proposed.source,
    },
  };
};

// -------------------------------------------------------------------------------------------
// S3.3: `assert_fact`/`supersede_fact`/`invalidate_fact` are now real handlers
// (`fact-handlers.ts`, imported above) — the I16 meta-ontology guard they apply is unchanged from
// the S2.6 stub this replaced (`meta-ontology-guard.ts`'s own doc comment still describes it).
// -------------------------------------------------------------------------------------------
// S2.2/S2.3 governance handlers (docs/development-tasks.md S2.2/S2.3). Every one of these is
// human-channel-only (packages/shared/src/capabilities.ts `channel: 'human'`) — `authorizeCapabilityCall`
// has already checked the caller's `role` against the capability's `minRole` before any of these
// run; `approve`/`reject`/`list_pending` additionally need the caller's *role value itself* (not
// just "does it satisfy minRole") for I14, which `currentPrincipalRole` below resolves the same
// way `currentPrincipalId` does (reading back the RLS session variable dispatch.ts already set),
// plus one lookup into `principals` for the `role` column.
//
// `request_action` (S2.4): wired via `requestActionHandler` (request-action-handler.ts) — its own
// module doc comment carries the full decision table; it is registered in `CAPABILITY_HANDLERS`
// below, alongside `propose_operation`/`publish_operation`/`deprecate_operation`.
// -------------------------------------------------------------------------------------------

async function currentPrincipalRole(
  client: PoolClient,
  workspaceId: string,
): Promise<{ id: string; role: Role }> {
  const principalId = await currentPrincipalId(client);
  const result = await client.query<{ role: Role }>(
    'select role from principals where workspace_id = $1 and id = $2',
    [workspaceId, principalId],
  );
  const role = result.rows[0]?.role;
  if (!role) {
    throw new Error(
      `currentPrincipalRole: principal ${principalId} not found in workspace ${workspaceId}`,
    );
  }
  return { id: principalId, role };
}

/**
 * S6-A C25 (docs/console-completion-plan.md §5.8, §6 `approve{reason?}`; wire/governance.ts
 * `ActionRequestWireSchema.decisionReason` / `decidedBy` / `decidedAt`): decorates
 * `toWireActionRequest`'s projection with the human decision behind `approvalDecisionId`, read in
 * one keyed query per handler call (`governance/approval/reads.ts`'s `readApprovalDecisions`).
 * `null` for a row with no human decision (pending, auto-approved, denied, expired) — and for
 * `decisionReason` when the decision carried no reason. Used by every handler in this file that
 * returns ActionRequest rows a human may have decided; `request_action`'s own projections
 * (request-action-handler.ts) are request-time and untouched, which is why the wire fields are
 * optional rather than required.
 *
 * Legacy 287: the same rows also say why one that has not finished is waiting
 * (`governance/approval`'s `readActionRequestWaitingStates`): `outcomeInDoubt` on an `executing`
 * row whose `apply` got no answer, `queuedBehind` on an approved row an earlier one holds back.
 * Legacy 329: a failed row also says why (`failureReason`, from its `action_request.fail` audit
 * row, redacted and made safe to show).
 * C-006 TR4: a row a goal step made, of a goal a scheduled task (Trigger) started, names that run
 * (`fromTrigger`, as the GoalRun reads it); absent on every other row. Legacy 1052 (TR4b): every
 * row a goal step made names the goal and the step (`fromGoalStep`: a line of the goal's statement,
 * masked as every read masks it, and the step's key), so an approver who may not open the goal
 * (D-21) reads what the request is for; absent on every other row.
 */
async function withApprovalDecision(
  client: PoolClient,
  workspaceId: string,
  rows: readonly ActionRequestRow[],
): Promise<ReturnType<typeof toWireActionRequest>[]> {
  const decisions = await readApprovalDecisions(
    client,
    workspaceId,
    rows.flatMap((row) => (row.approvalDecisionId ? [row.approvalDecisionId] : [])),
  );
  const waiting = await readActionRequestWaitingStates(client, workspaceId, rows);
  const failureReasons = await readActionRequestFailureReasons(client, workspaceId, rows);
  const published = await publishedDefinitions(client, workspaceId, rows);
  const requestVersions = await requestDefinitionVersions(client, workspaceId, rows, published);
  const stepRunIds = rows.flatMap((row) => (row.stepRunId ? [row.stepRunId] : []));
  const origins = await readFromTriggerOfStepRuns(client, workspaceId, stepRunIds);
  const goalSteps = await readGoalStepsOf(client, workspaceId, stepRunIds);
  return rows.map((row) => {
    const decision = row.approvalDecisionId ? decisions.get(row.approvalDecisionId) : undefined;
    const waits = waiting.get(row.id);
    const fromTrigger = row.stepRunId ? origins.get(row.stepRunId) : undefined;
    const fromGoalStep = row.stepRunId ? goalSteps.get(row.stepRunId) : undefined;
    const inForce = published.get(definitionKey(row));
    const requestDigest = requestDigestOf(row);
    return {
      ...toWireActionRequest(row),
      decisionReason: decision?.reason ?? null,
      decidedBy: decision?.decidedBy ?? null,
      decidedAt: decision ? decision.decidedAt.toISOString() : null,
      outcomeInDoubt: waits?.outcomeInDoubt ?? null,
      queuedBehind: waits?.queuedBehind ?? null,
      failureReason: failureReasons.get(row.id)?.text ?? null,
      failureReasonTruncated: failureReasons.get(row.id)?.truncated ?? false,
      ...(row.status === 'pending_approval'
        ? {
            publishedDefinition: {
              version: inForce?.version ?? null,
              requestIsCurrent:
                inForce !== undefined &&
                row.operationDigest !== null &&
                row.operationDigest === inForce.digest,
              requestDigest,
              requestVersion:
                requestDigest === null
                  ? null
                  : (requestVersions.get(requestDefinitionKey(row, requestDigest)) ?? null),
            },
          }
        : {}),
      ...(fromTrigger ? { fromTrigger: { ...fromTrigger } } : {}),
      ...(fromGoalStep ? { fromGoalStep: { ...fromGoalStep } } : {}),
    };
  });
}

function definitionKey(row: Pick<ActionRequestRow, 'gatekeeperId' | 'actionKind'>): string {
  return `${row.gatekeeperId}\u0000${row.actionKind}`;
}

/** Legacy 218 / UX acceptance of #592: for each pending row's (gate, action kind), the version
 *  published now and its digest — what "Always allow" on that request would have to match. A key
 *  missing from the map: the gate publishes no such Operation now. */
async function publishedDefinitions(
  client: PoolClient,
  workspaceId: string,
  rows: readonly ActionRequestRow[],
): Promise<ReadonlyMap<string, { readonly version: number; readonly digest: string | null }>> {
  const byKey = new Map<string, { readonly version: number; readonly digest: string | null }>();
  for (const row of rows) {
    const key = definitionKey(row);
    if (row.status !== 'pending_approval' || byKey.has(key)) continue;
    const record = await getPublishedOperation(
      client,
      workspaceId,
      row.gatekeeperId,
      row.actionKind,
    );
    if (record)
      byKey.set(key, { version: record.version, digest: operationRecordDigestOrNull(record) });
  }
  return byKey;
}

/** Legacy 216: the definition digest a request recorded, or `null` when it named none (an
 *  unpublished Operation with no draft, `NO_OPERATION_DEFINITION`) or predates digests. */
function requestDigestOf(row: Pick<ActionRequestRow, 'operationDigest'>): string | null {
  return row.operationDigest === null || row.operationDigest === NO_OPERATION_DEFINITION
    ? null
    : row.operationDigest;
}

function requestDefinitionKey(
  row: Pick<ActionRequestRow, 'gatekeeperId' | 'actionKind'>,
  digest: string,
): string {
  return `${definitionKey(row)}\u0000${digest}`;
}

/** Legacy 216: for each pending row's (gate, action kind, recorded digest), the newest version of
 *  that Operation published with that definition — the version the request was made under. The
 *  published one when it is that definition (no further read); otherwise the newest published or
 *  deprecated version with that digest (`findPublishedOperationVersionByDigest`), never a draft. A
 *  key missing from the map: no published version had that definition. */
async function requestDefinitionVersions(
  client: PoolClient,
  workspaceId: string,
  rows: readonly ActionRequestRow[],
  published: ReadonlyMap<string, { readonly version: number; readonly digest: string | null }>,
): Promise<ReadonlyMap<string, number>> {
  const byKey = new Map<string, number>();
  const read = new Set<string>();
  for (const row of rows) {
    const digest = requestDigestOf(row);
    if (row.status !== 'pending_approval' || digest === null) continue;
    const key = requestDefinitionKey(row, digest);
    if (read.has(key)) continue;
    read.add(key);
    const inForce = published.get(definitionKey(row));
    const version =
      inForce !== undefined && inForce.digest === digest
        ? inForce.version
        : await findPublishedOperationVersionByDigest(
            client,
            workspaceId,
            row.gatekeeperId,
            row.actionKind,
            digest,
          );
    if (version !== null) byKey.set(key, version);
  }
  return byKey;
}

async function oneWithApprovalDecision(
  client: PoolClient,
  workspaceId: string,
  row: ActionRequestRow,
): Promise<ReturnType<typeof toWireActionRequest>> {
  const [wire] = await withApprovalDecision(client, workspaceId, [row]);
  if (!wire) throw new Error('withApprovalDecision: one row in, no row out');
  return wire;
}

const approveHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { actionRequestId, reason, credentialsReviewed } = params as {
    actionRequestId: string;
    reason?: string;
    credentialsReviewed?: boolean;
  };
  const caller = await currentPrincipalRole(client, workspaceId);
  const result = await approveActionRequest(client, workspaceId, {
    actionRequestId,
    approverPrincipalId: caller.id,
    approverRole: caller.role,
    reason,
    credentialsReviewed,
  });
  return {
    result: await oneWithApprovalDecision(client, workspaceId, result),
    resourceType: 'action_request',
    resourceId: result.id,
  };
};

const rejectHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { actionRequestId, reason } = params as { actionRequestId: string; reason?: string };
  const caller = await currentPrincipalRole(client, workspaceId);
  const result = await rejectActionRequest(client, workspaceId, {
    actionRequestId,
    approverPrincipalId: caller.id,
    approverRole: caller.role,
    reason,
  });
  return {
    result: await oneWithApprovalDecision(client, workspaceId, result),
    resourceType: 'action_request',
    resourceId: result.id,
  };
};

/**
 * Legacy 513: on each `pending_approval` row, whether its requester has connected their own account
 * on its gate (`onBehalfOfAccount`, `credential-presence.ts`) — so the approval card says "this
 * member has not connected this account" before anyone approves a call the gate would refuse.
 * Only for a person ({@link servesPerson}); rows are left as they are otherwise.
 */
async function withRequesterAccounts(
  client: PoolClient,
  workspaceId: string,
  wires: readonly ReturnType<typeof toWireActionRequest>[],
  ctx: CapabilityHandlerContext | undefined,
): Promise<ReturnType<typeof toWireActionRequest>[]> {
  if (!servesPerson(ctx)) return [...wires];
  const presence = await externalCallInTransaction(
    'B',
    "each requester's gate asked whether their account is connected (credential presence, 3 s, answers cached); list_pending and get_action only read",
    () =>
      connectedAccountPresenceOf(
        client,
        workspaceId,
        wires
          .filter((wire) => wire.status === 'pending_approval')
          .map((wire) => ({ principalId: wire.onBehalfOf, gatekeeperId: wire.gatekeeperId })),
      ),
  );
  return wires.map((wire) => {
    const answer =
      wire.status === 'pending_approval'
        ? presence.get(accountOnGateKey(wire.onBehalfOf, wire.gatekeeperId))
        : undefined;
    return answer !== undefined ? { ...wire, onBehalfOfAccount: answer } : wire;
  });
}

/** `list_pending`: the caller's own I14-scoped queue (`governance/approval/reads.ts`'s
 *  `listPendingForApprover`). §3 envelope — `{items}`, never a bare array. */
const listPendingHandler: CapabilityHandler = async (client, workspaceId, _params, ctx) => {
  const caller = await currentPrincipalRole(client, workspaceId);
  const rows = await listPendingForApprover(client, workspaceId, {
    principalId: caller.id,
    role: caller.role,
  });
  const items = await withApprovalDecision(client, workspaceId, rows);
  return { result: { items: await withRequesterAccounts(client, workspaceId, items, ctx) } };
};

/** `get_action` (R-42, maintainer decision D-22): one ActionRequest under the same visibility as
 *  `list_action_requests` (`governance/approval/reads.ts`'s `getActionRequestVisibleTo`) — the
 *  owner sees every row; anyone else only a row matching one of their own active grants (I14) or
 *  one they requested themselves. A row outside that visibility answers 404 exactly like an
 *  unknown id, so a single-row read never shows more than the list does (its `params` can carry
 *  an ssh command line or API arguments). */
const getActionHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { actionRequestId } = params as { actionRequestId: string };
  const caller = await currentPrincipalRole(client, workspaceId);
  const result = await getActionRequestVisibleTo(
    client,
    workspaceId,
    { principalId: caller.id, role: caller.role },
    actionRequestId,
  );
  if (!result) throw new ActionRequestNotFoundError(workspaceId, actionRequestId);
  const [wire] = await withRequesterAccounts(
    client,
    workspaceId,
    [await oneWithApprovalDecision(client, workspaceId, result)],
    ctx,
  );
  return {
    result: wire,
    resourceType: 'action_request',
    resourceId: actionRequestId,
  };
};

/**
 * S6-A C28 (docs/console-completion-plan.md §5.5, §6): `list_action_requests`'s `taskId` /
 * `parentWorkerRunId` filters, folded into one `parent_worker_run_id in (...)` set for
 * `governance/approval` (which must not read `application/task`'s `worker_runs` table itself).
 * `taskId` → every WorkerRun of that Task (`getTaskWithWorkerRuns`, the same read `get_task`
 * uses — workspace-scoped, so I14 visibility is still decided by the list query, unchanged);
 * an unknown Task, or one with no WorkerRuns, yields `[]` (matches nothing — empty page, not
 * 404, the same way an unknown `gatekeeperId` behaves). Both given → intersection. Neither
 * given → `undefined` (no narrowing).
 */
async function resolveParentWorkerRunFilter(
  client: PoolClient,
  workspaceId: string,
  input: { readonly taskId?: string; readonly parentWorkerRunId?: string },
): Promise<readonly string[] | undefined> {
  if (input.taskId === undefined) {
    return input.parentWorkerRunId === undefined ? undefined : [input.parentWorkerRunId];
  }
  let taskWorkerRunIds: string[];
  try {
    const { workerRuns } = await getTaskWithWorkerRuns(client, workspaceId, input.taskId);
    taskWorkerRunIds = workerRuns.map((run) => run.id);
  } catch (err) {
    if (err instanceof TaskNotFoundError) return [];
    throw err;
  }
  return input.parentWorkerRunId === undefined
    ? taskWorkerRunIds
    : taskWorkerRunIds.filter((id) => id === input.parentWorkerRunId);
}

/** `list_action_requests` (S5.5 leftover 21, docs/STATUS.md row 21): the console's "审批历史" read —
 *  every ActionRequest regardless of status, I14-scoped the same way `list_pending` is
 *  (`governance/approval/reads.ts`'s own doc comment on `listActionRequestsForApprover`). A
 *  requested `limit` above `MAX_ACTION_REQUEST_LIST_LIMIT` is clamped and reported `truncated: true`
 *  (docs/wire-contract-conventions.md §3), the same convention `search`'s own handler
 *  (`searchHandler` above) follows. §3 envelope — `{items, nextCursor?}`, never a bare array. */
const listActionRequestsHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { status, failureKind, gatekeeperId, taskId, parentWorkerRunId, limit, cursor } =
    params as {
      status?: ActionRequestStatus | ActionRequestStatus[];
      failureKind?: ActionRequestFailureKind | ActionRequestFailureKind[];
      gatekeeperId?: string;
      taskId?: string;
      parentWorkerRunId?: string;
      limit?: number;
      cursor?: string;
    };
  const caller = await currentPrincipalRole(client, workspaceId);
  const parentWorkerRunIds = await resolveParentWorkerRunFilter(client, workspaceId, {
    taskId,
    parentWorkerRunId,
  });
  const page = await listActionRequestsForApprover(
    client,
    workspaceId,
    { principalId: caller.id, role: caller.role },
    { status, failureKind, gatekeeperId, parentWorkerRunIds, limit, cursor },
  );
  const truncated = limit !== undefined && limit > MAX_ACTION_REQUEST_LIST_LIMIT;
  return {
    result: {
      items: await withApprovalDecision(client, workspaceId, page.items),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(truncated ? { truncated: true as const } : {}),
    },
  };
};

/** "总是允许" — writes/upserts the auto-approval rule for one Gatekeeper's action kind, for every
 *  requester (§9.3, design doc S2.10 card action; R-20 / D-15 keyed it by `(gatekeeperId,
 *  actionKindTag)` — it used to be the bare Operation name on every gate). The Operation must be
 *  published on that Gatekeeper (404 otherwise: an unclassified action can never be auto-approved,
 *  I17), and its own `blast_radius` is the rule's snapshot, so a `high` Operation is refused (400,
 *  I8 — `setAutoApprovedActionKind` → `assertPolicyWriteAllowed`).
 *
 *  Legacy 218: it is ticked on one ActionRequest (`actionRequestId`), and allows the definition
 *  that request was made against — the one the person looked at — only: the rule records its
 *  digest, and has no say under a later revision with another definition (`policies.ts`
 *  `autoApproveConsent`; legacy 1251: the workspace-wide rule applies, else the default). The
 *  request must be on the same gate and action kind (400), visible to the caller (404, like
 *  `get_action`), and made against the definition published now (409 `version_changed` otherwise:
 *  allowing "the latest" would allow one nobody saw).
 *
 *  Who may tick it (legacy 218, found by the leftover-232 sweep and review #493): whoever may
 *  approve that very request — `assertMayApprove`, the gates `approve` itself applies: the
 *  self-approval rule (`requesterCanApprove: false` keeps a requester from allowing their own
 *  request, the owner included, as in `decide.ts`), I14 scope on the target gate, and R-17. `minRole:
 *  'operator'` only gates entry (`authorize.ts`); the owner holds every scope; an operator needs a
 *  grant on this gate (or a historical one naming this action kind). Item 5 (review job 652a4abc)
 *  used to check `hasAnyActiveGrant(resourceType: actionKindTag)`, which no grant written since
 *  R-26 / D-14 can satisfy (they are all `resourceType: 'gatekeeper'`) — so every operator was
 *  refused — except for an Operation named `gatekeeper`, where a grant on any gate passed without
 *  the target gate ever being checked. */
const setAutoApprovedActionKindHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { gatekeeperId, actionKindTag, actionRequestId } = params as {
    gatekeeperId: string;
    actionKindTag: string;
    actionRequestId: string;
  };
  const caller = await currentPrincipalRole(client, workspaceId);
  const request = await getActionRequestVisibleTo(
    client,
    workspaceId,
    { principalId: caller.id, role: caller.role },
    actionRequestId,
  );
  if (!request) throw new ActionRequestNotFoundError(workspaceId, actionRequestId);
  if (request.gatekeeperId !== gatekeeperId || request.actionKind !== actionKindTag) {
    throw new SetPolicyValidationError(
      `set_auto_approved_action_kind: action request ${actionRequestId} is not a "${actionKindTag}" call on gatekeeper ${gatekeeperId}`,
    );
  }
  // Exactly the gates `approve` applies to this request (self-approval, I14, R-17).
  await assertMayApprove(
    client,
    workspaceId,
    { principalId: caller.id, role: caller.role },
    request,
  );
  // An "always allow" outlives this request: the self-approval narrowing in force now applies too,
  // even if it was set after the request was made (its own snapshot is what `approve` reads).
  if (caller.id === request.onBehalfOf) {
    const { rule, everyGateRule } = await readEffectivePolicy(
      client,
      workspaceId,
      gatekeeperId,
      actionKindTag,
    );
    if (ruleRequesterCanApprove(rule ?? undefined, everyGateRule ?? undefined) === false) {
      throw new SelfApprovalNotAllowedError(request.id, caller.id);
    }
  }
  const published = await getPublishedOperation(client, workspaceId, gatekeeperId, actionKindTag);
  if (!published) throw new OperationNotFoundError(gatekeeperId, actionKindTag);
  const operationDigest = operationRecordDigest(published);
  if (request.operationDigest !== operationDigest) {
    throw new ReviewedVersionChangedError(
      'set_auto_approved_action_kind',
      `Operation "${actionKindTag}"`,
      null,
      published.version,
    );
  }
  await assertGatekeeperAttached(client, workspaceId, gatekeeperId);
  const result = await setAutoApprovedActionKind(client, workspaceId, {
    gatekeeperId,
    actionKind: actionKindTag,
    blastRadius: published.operation.blast_radius,
    setBy: caller.id,
    allows: { operationDigest, operationVersion: published.version },
  });
  return {
    result: toWirePolicy(result, await definitionInForce(client, workspaceId, result)),
    resourceType: 'policy',
    resourceId: result.id,
  };
};

/** Legacy 218: what a policy row's list entry reports about the definition in force — the
 *  version published now on its gate, and whether a gate-scoped "always allow" was given for it
 *  (`autoApproveConsent`; a stored definition that no longer parses counts as another one). */
async function definitionInForce(client: PoolClient, workspaceId: string, row: PolicyRow) {
  if (row.gatekeeperId === null) {
    return { publishedOperationVersion: null, autoApproveConsent: autoApproveConsent(row, null) };
  }
  const published = await getPublishedOperation(
    client,
    workspaceId,
    row.gatekeeperId,
    row.actionKind,
  );
  const digest = published ? operationRecordDigestOrNull(published) : null;
  return {
    publishedOperationVersion: published?.version ?? null,
    autoApproveConsent: autoApproveConsent(
      row,
      published && digest !== null
        ? { operationDigest: digest, blastRadius: published.operation.blast_radius }
        : null,
    ),
  };
}

/** `set_policy` (owner). With `gatekeeperId` the rule is gate-scoped (R-20 / D-15): the Gatekeeper
 *  must exist and publish the Operation (404 otherwise — except that an existing rule for an
 *  Operation it no longer publishes may still be rewritten without loosening it: auto-approval
 *  off, the requester's self-approval not newly allowed), whose own `blast_radius` is checked (a
 *  `high` one is never opted in, I8) and fills the snapshot the payload left out. Without it the
 *  rule is workspace-wide, `actionKindTag` must be an Operation some gate publishes (400
 *  otherwise), and `setPolicy` refuses `autoApprove: true`.
 *
 *  Legacy 218 (the existence checks found by the leftover-232 sweep): a rule naming no real
 *  Operation used to be written anyway — on a gate it skipped the blast-radius check, and
 *  workspace-wide any string became a row in the policy list every member reads. A gate-scoped
 *  `autoApprove: true` allows one published definition — the `operationVersion` the caller looked
 *  at (400 without it, 409 `version_changed` when another version is published now). The rule
 *  records that version's digest and has no say under a revision published later. */
const setPolicyHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { policy } = params as { policy: unknown };
  const payload = parseSetPolicyPayload(policy);
  const setBy = await currentPrincipalId(client);
  let blastRadius = payload.blastRadius;
  let allows: AllowedDefinition | undefined;
  if (payload.gatekeeperId !== undefined) {
    if (!(await getGatekeeper(client, workspaceId, payload.gatekeeperId))) {
      throw new GatekeeperNotFoundError(payload.gatekeeperId);
    }
    const published = await getPublishedOperation(
      client,
      workspaceId,
      payload.gatekeeperId,
      payload.actionKindTag,
    );
    if (!published) {
      // Review #501 on #592 (P2-2): a rule kept for an Operation the gate no longer publishes can
      // still be turned off — tightening only, so it never waits on a definition to name.
      const existing = await readGatekeeperPolicy(
        client,
        workspaceId,
        payload.gatekeeperId,
        payload.actionKindTag,
      );
      // The self-approval rule may only narrow here too (#493 review of #592): `true` loosens
      // anything but `true`, and clearing it (`null` — the default, which lets the requester
      // approve below `high`) loosens a `false`. Omitted, `setPolicy` keeps what the row has.
      const nextRequesterCanApprove = payload.requesterCanApprove;
      const loosens =
        payload.autoApprove ||
        (nextRequesterCanApprove === true && existing?.requesterCanApprove !== true) ||
        (nextRequesterCanApprove === null && existing?.requesterCanApprove === false);
      if (!existing || loosens) {
        throw new OperationNotFoundError(payload.gatekeeperId, payload.actionKindTag);
      }
      const keptBlastRadius = blastRadius ?? existing.blastRadius;
      const result = await setPolicy(client, workspaceId, {
        gatekeeperId: payload.gatekeeperId,
        actionKind: payload.actionKindTag,
        ...(keptBlastRadius !== null ? { blastRadius: keptBlastRadius } : {}),
        autoApprove: false,
        requesterCanApprove: payload.requesterCanApprove,
        setBy,
      });
      return {
        result: toWirePolicy(result, await definitionInForce(client, workspaceId, result)),
        resourceType: 'policy',
        resourceId: result.id,
      };
    }
    assertPolicyWriteAllowed({
      actionKind: payload.actionKindTag,
      blastRadius: published.operation.blast_radius,
      autoApprove: payload.autoApprove,
    });
    blastRadius ??= published.operation.blast_radius;
    if (payload.autoApprove) {
      if (payload.operationVersion === undefined) {
        throw new SetPolicyValidationError(
          `set_policy: auto-approving "${payload.actionKindTag}" on a gate needs operationVersion — the published version it allows (legacy 218)`,
        );
      }
      if (payload.operationVersion !== published.version) {
        throw new ReviewedVersionChangedError(
          'set_policy',
          `Operation "${payload.actionKindTag}"`,
          payload.operationVersion,
          published.version,
        );
      }
      allows = {
        operationDigest: operationRecordDigest(published),
        operationVersion: published.version,
      };
      await assertGatekeeperAttached(client, workspaceId, payload.gatekeeperId);
    }
  } else if (!(await isPublishedOperationName(client, workspaceId, payload.actionKindTag))) {
    throw new SetPolicyValidationError(
      `set_policy: no Gatekeeper in this workspace publishes an Operation named "${payload.actionKindTag}" — a policy rule names a real action kind`,
    );
  }
  const result = await setPolicy(client, workspaceId, {
    ...(payload.gatekeeperId !== undefined ? { gatekeeperId: payload.gatekeeperId } : {}),
    actionKind: payload.actionKindTag,
    blastRadius,
    autoApprove: payload.autoApprove,
    requesterCanApprove: payload.requesterCanApprove,
    setBy,
    ...(allows !== undefined ? { allows } : {}),
  });
  return {
    result: toWirePolicy(result, await definitionInForce(client, workspaceId, result)),
    resourceType: 'policy',
    resourceId: result.id,
  };
};

/** R-26 / D-14: the registry's `paramsSchema` admits only the per-gate grant the console shows and
 *  revokes — `resourceType: 'gatekeeper'` with a required `resourceId` (packages/shared
 *  capabilities.ts); a wildcard or `action_kind` grant is a 400 before this handler runs. */
const grantCapabilityHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { principalId, resourceType, resourceId } = params as {
    principalId: string;
    resourceType: 'gatekeeper';
    resourceId: string;
  };
  // C-011: a detached gate holds no Grant (`governance/gatekeepers/detachments.ts`).
  await assertGatekeeperAttached(client, workspaceId, resourceId);
  const grantedBy = await currentPrincipalId(client);
  const { grant, created, expiredGrantIds } = await ensureCapabilityGrant(client, workspaceId, {
    principalId,
    resourceType,
    resourceId,
    grantedBy,
  });
  return {
    result: toWireGrant(grant),
    resourceType: 'capability_grant',
    resourceId: grant.id,
    auditPayload: grantAuditPayload(created, expiredGrantIds),
  };
};

const revokeCapabilityHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { grantId } = params as { grantId: string };
  const result = await revokeCapabilityGrant(client, workspaceId, grantId);
  return { result: toWireGrant(result), resourceType: 'capability_grant', resourceId: result.id };
};

/** `list_grants` (S3.11, docs/development-tasks.md "中台控制面"): every CapabilityGrant, optionally
 *  narrowed to one Principal — `governance/capability/grants.ts`'s own wire shape (resourceType/
 *  resourceId/scope/status/expiresAt, already camelCase) already matches
 *  docs/wire-contract-conventions.md, so this is a direct `{items}` projection with no separate
 *  `toWireGrant` function needed (unlike ActionRequest's `toWireActionRequest`, which drops/renames
 *  fields — `CapabilityGrantRow` has nothing to drop). */
// S8 W1-C (leftover 48 pagination list): `listGrants` now returns a keyset page (limit/cursor →
// nextCursor); no-`limit` behavior is unchanged (`DEFAULT_LIST_GRANTS_LIMIT`, `grants.ts`'s own
// doc comment).
const listGrantsHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { principalId, limit, cursor } = params as {
    principalId?: string;
    limit?: number;
    cursor?: string;
  };
  const page = await listGrants(client, workspaceId, { principalId, limit, cursor });
  return {
    result: {
      items: page.items.map(toWireGrant),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(page.truncated !== undefined ? { truncated: page.truncated } : {}),
    },
  };
};

/** `list_capability_names` (S8 W1-C, F6 item 3 "选择器数据源...能力名"): every capability name a
 *  published `kind=worker` WorkerDefinition may declare in its own `capabilities` — the worker
 *  ceiling (`WORKER_CEILING_CAPABILITIES`, the same one `application/task/handle-mint.ts`'s
 *  `computeChildHandleScope` narrows a declaration against) minus the two gate-projection
 *  placeholder patterns (`<gate>.<op>`, `<gate>.<op>:execute`) — not real registry rows, never
 *  something an author literally writes into `capabilities` (execute-class gate access is granted
 *  through `gates` + `request_action`, not by naming the pattern itself). No IO: pure registry
 *  data, computed once per call. */
const GATE_PROJECTION_PATTERN_NAMES = new Set(['<gate>.<op>', '<gate>.<op>:execute']);

const listCapabilityNamesHandler: CapabilityHandler = async () => {
  const items = WORKER_CEILING_CAPABILITIES.filter(
    (name) => !GATE_PROJECTION_PATTERN_NAMES.has(name),
  )
    .map((name) => ({ name, mode: getCapability(name)?.mode ?? 'observe' }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { result: { items } };
};

/** `list_policies` (S3.11) — every explicit `policies` row (`governance/policy/policies.ts`'s
 *  `PolicyRow`), projected through `toWirePolicy` (S3.7 wire fix — see resource-wire.ts's own
 *  module doc comment). */
const listPoliciesHandler: CapabilityHandler = async (client, workspaceId) => {
  const rows = await listPolicies(client, workspaceId);
  const items = [];
  for (const row of rows) {
    items.push(toWirePolicy(row, await definitionInForce(client, workspaceId, row)));
  }
  return { result: { items } };
};

/** `list_quotas` (S3.11) — every I18 quota key with its resolved value and whether that value is
 *  an explicit override or the compiled-in default (`application/task/quotas.ts`'s `QuotaListEntry`,
 *  already the wire shape this needs). */
const listQuotasHandler: CapabilityHandler = async (client, workspaceId) => {
  const rows = await listQuotas(client, workspaceId);
  return { result: { items: rows } };
};

// -------------------------------------------------------------------------------------------
// S2.7 task/find_* handlers (docs/development-tasks.md S2.7). `invoke_worker` creates its queued
// Task on the `client` dispatch.ts hands it (legacy 1087) and everything after — the WorkerRun,
// its freshly-minted Handle, the wait — in `afterCommit`, on transactions of its own (see
// `application/task/invoke.ts`'s own module doc comment: the Handle must be usable the moment the
// Worker container can reach the kernel). `create_task` ("create only, never spawn") was retired in W5
// (docs/code-review-2026-09-10.md §3.2): unreachable on the only real path — it sat in the Worker
// ceiling but not the entry ceiling, and `computeChildHandleScope` silently drops what the parent
// lacks — while its `queued` Tasks still counted toward the per-principal concurrency ceiling with
// nothing ever able to run or reclaim them.
// -------------------------------------------------------------------------------------------

/**
 * §5.2 `Turn --generated--> Task` (docs/development-tasks.md S2.11 deliverable 4): resolves the
 * caller's currently-*running* Turn, if any — only through the agent's own session (legacy 443,
 * `calling-turn.ts`) — using `client` — the one transaction
 * `dispatchCapability` (dispatch.ts) already has open for this whole handler call. Only
 * `wasRunning === true` counts — `findAttributableTurn`'s 5-minute recency fallback exists for
 * egress/llm-usage attribution (where "which Turn was this probably part of" is the right
 * question), but "generated" here means *during*, not *shortly after*: a Task invoked well after
 * its nearest Turn ended did not come from that Turn.
 *
 * **Two-phase (P1-4 fix, review job 652a4abc; legacy 1074 site 11)**: phase 1 (still inside
 * dispatch.ts's transaction) only runs `prepareWorkerInvocation` — the half that waits on no other
 * process (resolve/validate the WorkerDefinition, I18 quota checks, insert the queued Task) — and
 * returns immediately. The WorkerRun's spawn (worker-supervisor, up to 30 s) and `input.wait:true`'s
 * poll (`waitForOutcome`, up to `input.timeout ?? 90` seconds) are deferred to `afterCommit`, run
 * only once phase 1 has committed, holding no transaction of its own across either — see
 * `application/task/invoke.ts`'s own module doc comment for the full "why holding dispatch.ts's
 * transaction open across this wait was a real pool-exhaustion defect, not just a missed
 * optimization" rationale, and docs/kernel-transactions.md for the rule.
 */
/** `invoke_worker`'s wire shape: docs/wire-contract-conventions.md §2 (2026-09-08 decision) — a
 *  create-style capability's result is the created resource (the spawned Task) keyed `id`, never a
 *  top-level `taskId` duplicate; `workerRunId` stays as a `<resource>Id` reference to the sibling
 *  WorkerRun it also created. `InvokeWorkerResult` (application/task/invoke.ts) itself keeps its
 *  own `taskId` field name — it is an internal task-subsystem type read by many non-wire callers
 *  (the reaper, tests, `waitForOutcome`'s own recursion) — this is purely the projection at the
 *  capability boundary, same pattern as `toWireTask`/`toWireWorkerDefinition` below. */
function toWireInvokeWorkerResult(created: InvokeWorkerResult) {
  return {
    id: created.taskId,
    workerRunId: created.workerRunId,
    status: created.status,
    ...(created.result !== undefined ? { result: created.result } : {}),
    ...(created.failureReason !== undefined ? { failureReason: created.failureReason } : {}),
  };
}

/**
 * `invoke_worker`'s default idempotency key when the caller supplies none (2026-10-02 review R-54,
 * decision D-12): `(sid|principal, definition@version, stable hash of input and gates)` — `wait`
 * and `timeout` are left out, so a retry that changes only how long it waits still collapses.
 * `application/task/invoke.ts` dedupes a key with this prefix only against a Task that is not yet
 * terminal. Same shape and hash as `request_action`'s `deriveDefaultIdempotencyKey`
 * (action-executor.ts).
 */
export function deriveDefaultInvokeWorkerIdempotencyKey(args: {
  readonly identity: string;
  readonly definitionId: string;
  readonly version: number;
  readonly input: unknown;
  readonly gates?: readonly string[];
}): string {
  const intentHash = hashStableParams({ input: args.input ?? null, gates: args.gates ?? null });
  return `${DERIVED_TASK_IDEMPOTENCY_KEY_PREFIX}${args.identity}:${args.definitionId}@${args.version}:${intentHash}`;
}

/** `invoke_worker`'s audit fields for its `input`: `credentialReview: { suspectedSecretValues,
 *  suspectedSecretPaths }` (call-argument rule, paths within `input`), as an observe call records
 *  its params' — nothing when no value is suspect. No `confirmed`: nobody is asked. */
function inputCredentialReview(input: unknown): Record<string, unknown> {
  const found = findSuspectedSecrets(input, { secretFields: true });
  return found.count > 0
    ? {
        credentialReview: {
          suspectedSecretValues: found.count,
          suspectedSecretPaths: found.paths,
        },
      }
    : {};
}

const invokeWorkerHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const principalId = ctx?.principalId ?? '';
  // S11 AA5a-1 (I-A6, the AA5 plan's F2): an admin agent starts a Worker only in its trial
  // workspace — checked here as well as at dispatch — and the Task records its session (I-A7).
  const adminAgentSessionId = await assertAdminAgentInTrialWorkspace(client, workspaceId, {
    ...ctx,
    principalId,
  });
  // The Task belongs to the Turn that started it: an admin agent's own Turn under its session
  // (S11 AA4c), never an entry Turn of the same person running beside it; and only a call through
  // the agent's own session comes from a Turn at all (legacy 443 — not the person's own call, nor
  // a client they issued a Handle to). So the Task's progress, and the approvals its Worker raises,
  // land in the Chat they were asked from (application/linkage/chat-targets.ts `resolveTaskChat`).
  const turnId = await callingTurnId(client, workspaceId, principalId, ctx, adminAgentSessionId);
  const input = params as InvokeWorkerInput;

  // R-54 (D-12): the stored key — an explicit `idempotencyKey` scoped to (on_behalf_of, sid) the
  // same way `request_action` scopes its own, or the derived default. `input.idempotencyKey` is the
  // caller's raw param; `invokeWorkerCreate` receives only the stored form.
  const sid = ctx?.claims?.sid;
  const idempotencyKey = input.idempotencyKey
    ? scopeExplicitIdempotencyKey({ onBehalfOf: principalId, sid, key: input.idempotencyKey })
    : deriveDefaultInvokeWorkerIdempotencyKey({
        identity: sid ?? principalId,
        definitionId: input.definitionId,
        version: input.version,
        input: input.input,
        gates: input.gates,
      });

  // Legacy 1074 (site 11): the Task is created here; its WorkerRun is spawned in `afterCommit`, so
  // worker-supervisor's spawn (up to 30 s, and the reap's terminate when it fails) never waits
  // while this dispatch transaction is open. A spawn that fails there fails the Task and the call;
  // the call's audit row, already committed, names the Task. Legacy 1087: the queued Task is
  // written in this transaction, with the call's audit row — a call that does not commit leaves
  // no Task behind for the reaper's `spawn_lost` sweep.
  const runtime = getConfiguredTaskRuntime();
  const prepared = await prepareWorkerInvocation(
    client,
    workspaceId,
    {
      principalId,
      channel: ctx?.channel ?? 'handle',
      claims: ctx?.claims,
      turnId,
      ...(adminAgentSessionId !== undefined ? { adminAgentSessionId } : {}),
      // Legacy 712: a person's own call (the human channel) names the cookie or API key it came
      // with; the Worker's Handle is issued only while that is still live. A Handle caller's
      // Worker is issued on its parent Handle instead.
      ...(ctx?.channel === 'human'
        ? { credential: requirePresentedCredential('invoke_worker', ctx) }
        : {}),
    },
    { ...input, idempotencyKey },
    runtime,
  );
  // Legacy 184: `input` is stored as given — it is what the Worker runs on — so the audit row
  // records how many suspected credentials it carries, and where (paths within `input`); every
  // reader but the Worker gets it masked (`toWireTask`).
  const auditPayload = inputCredentialReview(input.input);

  return {
    // What this transaction did: the Task, queued (or an identical earlier call's). The caller
    // gets `afterCommit`'s answer instead.
    result: { id: prepared.taskId, status: 'queued' },
    resourceType: 'task',
    resourceId: prepared.taskId,
    auditPayload,
    afterCommit: async () => {
      const created = await prepared.start();
      if (!input.wait) return toWireInvokeWorkerResult(created);
      return toWireInvokeWorkerResult(
        await waitForOutcome(
          runtime,
          workspaceId,
          principalId,
          created.taskId,
          created.workerRunId,
          { timeoutMs: resolveWaitTimeoutMs(input.timeout) },
        ),
      );
    },
  };
};

function toWireWorkerRun(
  row: {
    readonly id: string;
    readonly status: string;
    readonly containerId: string | null;
    readonly depth: number;
    readonly attempt: number;
    readonly startedAt: Date;
    readonly terminatedAt: Date | null;
  },
  attributions: TaskAttributions,
) {
  return {
    id: row.id,
    status: row.status,
    containerId: row.containerId,
    depth: row.depth,
    attempt: row.attempt,
    startedAt: row.startedAt.toISOString(),
    terminatedAt: row.terminatedAt ? row.terminatedAt.toISOString() : null,
    // S10 E1: `null` = not recorded (a run from before E1), `[]` = recorded, none loaded.
    skills: toWireSkillLoads(attributions.skillsByRun.get(row.id)),
    // S11 W1a: `null` = not recorded (a run from before W1a).
    environment: toWireRunEnvironment(attributions.environmentByRun.get(row.id)),
  };
}

/** The wire shape one Task + its WorkerRuns projects to, shared by `get_task` and the S2.10
 *  addition `list_tasks` (one Task per array entry there, same per-Task shape). S10 E1 adds the
 *  attribution (`readTaskAttributions`, batched per page): the generating Turn — `turn` only when
 *  the caller can see that Turn's Chat — and the Task's own objective outcome.
 *
 *  `input` (legacy 184) is what one agent wrote for another — `invoke_worker`'s `input`, stored as
 *  given because it is what the Worker runs on. Only the Worker running it reads it as stored
 *  (`inputAsStored`: `get_task` from one of the Task's own WorkerRun sessions — platform-extension's
 *  worker mode reads its task input this way); every other reader — the console, the requester's
 *  entry agent — gets it with every suspected credential replaced by `[redacted]`
 *  (`redactSuspectedSecrets`, call-argument rule: the same copy `invoke_worker`'s audit row keeps,
 *  and what the console's `maskSecretFields` hides).
 *
 *  `result` (legacy 192) is what a Worker reported, kept as reported because what follows it works
 *  on it: every reader gets it by that same rule (`taskResultAsRead`). A report the output contract
 *  refused and the handoff a continuation works from (`rejectedOutput`, `reworkOf`,
 *  `continuationOf`) read by it too, but for the Task's own Worker (`inputAsStored`), which works on
 *  from them and gets them as reported, less what the value rule masks (`shownFreeTextIn`).
 *
 *  C-006 TR4: a Task of a goal a scheduled task (Trigger) started — a step's attempt and the child
 *  Tasks it invoked alike — names that run (`fromTrigger`, `readFromTriggerOfTasks`, batched per
 *  page like the attribution); absent on every other Task.
 *
 *  C-038: a Task of a goal names it and its place in it (`goalRun`, `readGoalRunsOfTasks`) for a
 *  reader who may read that goal (`taskGoalReaderOf`); absent for any other, and on a Task of no
 *  goal. */
function toWireTask(
  task: TaskRow,
  workerRuns: readonly WorkerRunRow[],
  attributions: TaskAttributions,
  options: {
    readonly inputAsStored?: boolean;
    /** Legacy 761: the calling Handle's scope, given only for one of the Task's own WorkerRuns. */
    readonly callerCapabilities?: readonly string[];
    /** Legacy 968: the vocabulary its Facts are written with, likewise only for its own Worker. */
    readonly ontologyVocabulary?: WorkerVocabulary | null;
    /** C-006 TR4: the scheduled task run its goal came from, for every reader. */
    readonly fromTrigger?: FromTriggerView;
    /** C-038: the goal it works for, only when this reader may read that goal. */
    readonly goalRun?: TaskGoalRunView;
    /** Legacy 967 stage 3 (W3-2): the Task it continues and its handoff, for `get_task`. */
    readonly continuationOf?: ContinuationContext;
    /** Legacy 967 stage 3 (W3-3): the Task that continues it — W3-4: for `list_tasks` too. */
    readonly continuedBy?: string;
    /** Legacy 967 stage 3 (W3-4): the chain it belongs to, for `get_task`. */
    readonly chain?: { readonly segments: readonly ChainSegment[] };
  } = {},
) {
  const turn = task.createdByActivityId
    ? attributions.turns.get(task.createdByActivityId)
    : undefined;
  const reported: (value: unknown) => unknown =
    options.inputAsStored === true ? (value) => shownFreeTextIn(value) : reportedAsRead;
  return {
    id: task.id,
    status: task.status,
    onBehalfOf: task.onBehalfOf,
    workerDefinitionId: task.workerDefinitionId,
    workerDefinitionVersion: task.workerDefinitionVersion,
    input:
      options.inputAsStored === true
        ? task.input
        : redactSuspectedSecrets(task.input, { secretFields: true }).value,
    result: taskResultAsRead(task.result),
    tokenBudget: task.tokenBudget,
    tokensUsed: task.tokensUsed,
    tokensCounted: task.tokensCounted,
    cacheReadPermille: CACHE_READ_PERMILLE,
    durationLimitSec: task.durationLimitSec,
    failureReason: task.failureReason,
    createdAt: task.createdAt.toISOString(),
    completedAt: task.completedAt ? task.completedAt.toISOString() : null,
    failedAt: task.failedAt ? task.failedAt.toISOString() : null,
    cancelledAt: task.cancelledAt ? task.cancelledAt.toISOString() : null,
    workerRuns: workerRuns.map((run) => toWireWorkerRun(run, attributions)),
    turnId: task.createdByActivityId,
    turn: turn ? toWireTurnAttribution(turn) : null,
    objectiveOutcome: toWireObjectiveOutcome(attributions.outcomeByTask.get(task.id) ?? null),
    // S11 GO5d-1: a goal step attempt's output contract — the schema as the plan it comes from
    // reads, a refused report as the result reads (legacy 192: the output and its keys are the
    // Worker's text), its own Worker's copy with the values it is to redo.
    outputSchema: task.outputSchema
      ? (shownFreeTextIn(task.outputSchema) as Record<string, unknown>)
      : null,
    rejectedOutput: task.rejectedOutput
      ? toWireRejectedOutput(task.rejectedOutput, reported)
      : null,
    reworkOf: task.reworkOf
      ? {
          taskId: task.reworkOf.taskId,
          attempt: task.reworkOf.attempt,
          rejectedOutput: task.reworkOf.rejectedOutput
            ? toWireRejectedOutput(task.reworkOf.rejectedOutput, reported)
            : null,
        }
      : null,
    observeScope: task.observeScope === null ? null : [...task.observeScope],
    purpose: task.purpose,
    // S11 AA5a-1 (I-A7): the admin agent session that started it, for its trial runs only.
    ...(task.adminAgentSessionId !== null ? { adminAgentSessionId: task.adminAgentSessionId } : {}),
    ...(options.callerCapabilities !== undefined
      ? { callerCapabilities: [...options.callerCapabilities] }
      : {}),
    ...(options.ontologyVocabulary !== undefined
      ? { ontologyVocabulary: toWireVocabulary(options.ontologyVocabulary) }
      : {}),
    ...(options.fromTrigger !== undefined ? { fromTrigger: { ...options.fromTrigger } } : {}),
    ...(options.goalRun !== undefined ? { goalRun: { ...options.goalRun } } : {}),
    // Legacy 192: the handoff is the earlier Worker's report, so it reads as the result does.
    ...(options.continuationOf !== undefined
      ? { continuationOf: reported(options.continuationOf) as ContinuationContext }
      : {}),
    // W3-4: the Task it continues, on every read of it.
    ...(task.continuedFrom !== null ? { continuedFrom: task.continuedFrom } : {}),
    ...(options.continuedBy !== undefined ? { continuedBy: options.continuedBy } : {}),
    ...(options.chain !== undefined
      ? {
          chain: {
            segments: options.chain.segments.map((segment) => ({
              ...segment,
              createdAt: segment.createdAt.toISOString(),
            })),
          },
        }
      : {}),
  };
}

/** Legacy 968 (`TaskWireSchema.ontologyVocabulary`), field by field. */
function toWireVocabulary(vocabulary: WorkerVocabulary | null) {
  if (vocabulary === null) return null;
  return {
    objectTypes: vocabulary.objectTypes.map((objectType) => ({
      name: objectType.name,
      identityKey: objectType.identityKey === null ? null : [...objectType.identityKey],
      relevant: objectType.relevant,
    })),
    linkTypes: vocabulary.linkTypes.map((linkType) => ({
      name: linkType.name,
      domain: linkType.domain,
      range: linkType.range,
      relevant: linkType.relevant,
    })),
    omittedObjectTypes: vocabulary.omittedObjectTypes,
    omittedLinkTypes: vocabulary.omittedLinkTypes,
  };
}

/** Legacy 968: the vocabulary a Worker writes its Facts with — the workspace's published ontology
 *  less what a Handle may not write, the types its own Operations read and write first
 *  (`substrate/ontology/vocabulary.ts`). `null` when the workspace has published no ontology at
 *  all: then no Link write is checked (`ontology-guard.ts`) and there is no vocabulary to keep to.
 *  Legacy 1186: empty, ontology or not, for a Worker not declared to write Facts — its report's
 *  are all refused (`worker-result-handler.ts`), so its context tells it to leave them out and put
 *  what it found in `findings`. */
async function readWorkerVocabulary(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
  ctx: Parameters<CapabilityHandler>[3],
): Promise<WorkerVocabulary | null> {
  if ((await factsUndeclaredBy(client, workspaceId, taskId)) !== null) {
    return { objectTypes: [], linkTypes: [], omittedObjectTypes: 0, omittedLinkTypes: 0 };
  }
  const ontology = await loadPublishedOntology(client, workspaceId);
  if (ontology.linkTypes.size === 0) return null;
  const allowed = await readAllowedOperations(client, workspaceId, ctx);
  return workerVocabulary(ontology, typesTouchedBy(allowed.map(({ record }) => record.operation)));
}

/** `reported`: how this reader reads what a Worker reported (`toWireTask`). `problems` name places
 *  in it and never a value (`output-schema.ts`). */
function toWireRejectedOutput(
  rejected: RejectedOutput,
  reported: (value: unknown) => unknown,
): RejectedOutputWire {
  return {
    output: rejected.output ? (reported(rejected.output) as Record<string, unknown>) : null,
    problems: shownFreeTextIn(rejected.problems) as OutputProblem[],
    problemCount: rejected.problemCount,
    at: rejected.at,
  };
}

/** C-038: whose goals a Task's read may name — the goal reads' own viewer (`goalViewer`), or `null`
 *  for a Handle that holds no `get_goal`: a Worker's, the goal reviewer's and planner's included,
 *  whose `obo` is the goal's requester but which reads no goal. */
async function taskGoalReaderOf(
  client: PoolClient,
  ctx: CapabilityHandlerContext | undefined,
): Promise<GoalViewer | null> {
  if (ctx?.claims && !ctx.claims.scope.capabilities.includes('get_goal')) return null;
  return goalViewer(client, ctx);
}

/** `get_task` — D-21 (review 2026-10-02, L2-11): only the workspace owner, the Task's requester
 *  and the Task's own WorkerRun Handle may read it (`taskVisibleTo`, application/task/service.ts);
 *  anyone else gets the same 404 an unknown id gets. On the handle channel the viewer is the
 *  Handle's `obo` (I13) plus the Handle's own session — the owner's view of every Task is the
 *  console's only (legacy 417, `taskViewerOf`). */
const getTaskHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { taskId } = params as { taskId: string };
  const { task, workerRuns } = await getTaskVisibleTo(
    client,
    workspaceId,
    await taskViewerOf(client, workspaceId, ctx),
    taskId,
  );
  const attributions = await readTaskAttributions(
    client,
    workspaceId,
    [task],
    workerRuns.map((run) => run.id),
  );
  const fromTrigger = (await readFromTriggerOfTasks(client, workspaceId, [task.id])).get(task.id);
  const goalReader = await taskGoalReaderOf(client, ctx);
  const goalRun = goalReader
    ? (await readGoalRunsOfTasks(client, workspaceId, goalReader, [task.id])).get(task.id)
    : undefined;
  // Legacy 967 stage 3 (W3-2): a continuation carries what the Task it continues handed off — part
  // of this Task's own input, so whoever may read this Task reads it. W3-3d: with the execute
  // requests its chain raised — the chain is one person's (task/0021), this Task's.
  const continuationOf =
    task.continuedFrom !== null
      ? await readContinuationContext(client, workspaceId, task.continuedFrom)
      : null;
  // W3-3: and the Task that continues it, if any (one at most, task/0021) — it acts for the same
  // person (the 0021 guard), so whoever may read this Task may read that one.
  const continuedBy = (await readContinuedByOfTasks(client, workspaceId, [task.id])).get(task.id);
  // W3-4: and the whole chain, first segment to last — one person's work, likewise.
  const chain = await readTaskChain(client, workspaceId, task.id);
  // The Task's own Worker reads the input it runs on as stored (`toWireTask`'s doc comment).
  const sessionId = ctx?.claims?.sid;
  const ownWorker =
    sessionId !== undefined && workerRuns.some((run) => run.sessionId === sessionId);
  return {
    result: toWireTask(task, workerRuns, attributions, {
      inputAsStored: ownWorker,
      ...(fromTrigger ? { fromTrigger } : {}),
      ...(goalRun ? { goalRun } : {}),
      ...(continuationOf ? { continuationOf } : {}),
      ...(continuedBy !== undefined ? { continuedBy } : {}),
      ...(chain !== null ? { chain } : {}),
      // Legacy 761: and learns which capabilities its Handle holds — the verified claims
      // `authorizeCapabilityCall` checks every call against — so it does not call one that is
      // refused as `not_in_scope` (worker mode's `search` for context).
      ...(ownWorker && ctx?.claims ? { callerCapabilities: ctx.claims.scope.capabilities } : {}),
      // Legacy 968: and the LinkTypes and ObjectTypes its `factsToAssert` may use — not an
      // evaluation trial's Worker (review #501 on #1633): its world is the suite's fixtures, closed
      // to the workspace (application/eval-session), and its report writes no Fact.
      ...(ownWorker && task.purpose !== 'evaluation'
        ? { ontologyVocabulary: await readWorkerVocabulary(client, workspaceId, task.id, ctx) }
        : {}),
    }),
    resourceType: 'task',
    resourceId: task.id,
  };
};

/** Legacy 155: `get_task_tool_calls` — the tool calls the Task's Worker reported for its runs
 *  (`report_tool_calls`, application/task/tool-calls.ts), read under `get_task`'s rule: a Task the
 *  caller may not read is the 404 an unknown id is. Human channel only (the capability's
 *  registration), so the viewer is the console's: the owner sees every Task, anyone else their own. */
const getTaskToolCallsHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { taskId, limit, cursor } = params as { taskId: string; limit?: number; cursor?: string };
  await getTaskVisibleTo(client, workspaceId, await taskViewerOf(client, workspaceId, ctx), taskId);
  const page = await listTaskToolCalls(client, workspaceId, taskId, {
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  });
  return {
    result: {
      taskId,
      items: page.items.map((row) => ({
        workerRunId: row.workerRunId,
        sequence: row.sequence,
        reportedAt: row.reportedAt.toISOString(),
        content: row.content,
      })),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    },
    resourceType: 'task',
    resourceId: taskId,
  };
};

/** `list_tasks` (S2.10 addition — see `packages/shared/src/capabilities.ts`'s registry entry and
 *  `application/task/service.ts`'s `listTasksForPrincipal` for why one had to be added and how it
 *  is scoped). Human-channel-only, so `currentPrincipalId` (same RLS-session-variable read every
 *  other human-channel handler in this file already uses) is the caller. */
// S8 W1-C (leftover 48 pagination list): `limit`/`cursor` → `nextCursor`/`truncated` — no-`limit`
// behavior unchanged (`DEFAULT_LIST_TASKS_LIMIT`, `application/task/service.ts`'s own doc
// comment).
// C-038: `goalRunId` lists one goal's Tasks. A goal the caller may not read matches nothing — an
// empty page, as an unknown id gives, never a 404 that tells the two apart.
const listTasksHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { limit, cursor, goalRunId } = params as {
    limit?: number;
    cursor?: string;
    goalRunId?: string;
  };
  const principalId = await currentPrincipalId(client);
  const viewer = await goalViewer(client, ctx);
  if (goalRunId !== undefined) {
    const goal = await getGoalRun(client, workspaceId, goalRunId);
    if (!goal || !goalVisibleTo(viewer, goal)) return { result: { items: [] } };
  }
  const page = await listTasksForPrincipal(client, workspaceId, principalId, {
    limit,
    cursor,
    ...(goalRunId !== undefined
      ? {
          goalRunId,
          seesEveryTask: (await taskViewerOf(client, workspaceId, ctx)).seesEveryTask,
        }
      : {}),
  });
  const attributions = await readTaskAttributions(
    client,
    workspaceId,
    page.items.map(({ task }) => task),
    page.items.flatMap(({ workerRuns }) => workerRuns.map((run) => run.id)),
  );
  const origins = await readFromTriggerOfTasks(
    client,
    workspaceId,
    page.items.map(({ task }) => task.id),
  );
  const goalRuns = await readGoalRunsOfTasks(
    client,
    workspaceId,
    viewer,
    page.items.map(({ task }) => task.id),
  );
  // Legacy 967 stage 3 (W3-4): the Task that continues each one, so a reader shows a chain as one
  // piece of work. The same person's (task/0021), so on this caller's page whenever the Task is.
  const successors = await readContinuedByOfTasks(
    client,
    workspaceId,
    page.items.map(({ task }) => task.id),
  );
  return {
    result: {
      items: page.items.map(({ task, workerRuns }) => {
        const fromTrigger = origins.get(task.id);
        const goalRun = goalRuns.get(task.id);
        const continuedBy = successors.get(task.id);
        return toWireTask(task, workerRuns, attributions, {
          ...(fromTrigger ? { fromTrigger } : {}),
          ...(goalRun ? { goalRun } : {}),
          ...(continuedBy !== undefined ? { continuedBy } : {}),
        });
      }),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(page.truncated !== undefined ? { truncated: page.truncated } : {}),
    },
  };
};

const setQuotaHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { key, value } = params as { key: string; value: unknown };
  const updatedBy = await currentPrincipalId(client);
  const result = await setQuotaValue(client, workspaceId, { key, value, updatedBy });
  // No resourceId: `audit_records.resource_id` is a uuid column (migrations/core/0004_audit.sql)
  // and a quota key (`task.max_depth`) is not one — returning it here made every `set_quota` call
  // fail its audit INSERT with a 500 (found on the host, S2.7 apply). The key is already in the
  // audit payload's `params`.
  return { result: toWireQuota(result), resourceType: 'quota' };
};

/** S3.13 runtime consumer: `find_workers`/`invoke_worker` are `channel: 'handle'`-only
 *  (`capabilities.ts`'s own registry entries) — `ctx.principalId` is therefore always already
 *  `claims.obo` (`dispatch.ts`'s `callerContext`), the chain's originating human, never the
 *  immediate calling agent's own identity; a Worker→Worker call inherits the same principal
 *  unchanged, so no session-kind branching is needed here to make "the calling principal's own
 *  profile" mean the right thing in either case. */
const findWorkersHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { need } = params as { need: string };
  const parentAuthority = await resolveParentAuthority(client, workspaceId, {
    principalId: ctx?.principalId ?? '',
    channel: ctx?.channel ?? 'handle',
    claims: ctx?.claims,
  });
  const agentProfile = ctx?.principalId
    ? await readAgentProfile(client, workspaceId, ctx.principalId)
    : undefined;
  // S11 GO13: a delegated Worker's gate access is decided by the one observe predicate — the
  // caller's member's AgentPolicy cap and AgentProfile exclusions and, for a Worker of a scoped
  // Task (which its nested Task inherits, GO11), that Task's observation scope.
  const observeExclusions =
    ctx?.claims && ctx.principalId
      ? await readHandleObserveExclusions(client, workspaceId, {
          principalId: ctx.principalId,
          sessionId: ctx.claims.sid,
        })
      : undefined;
  const result = await findWorkers(
    client,
    workspaceId,
    {
      parentAuthority,
      excludedWorkerDefinitionIds: agentProfile?.excludedWorkerDefinitions ?? [],
      ...(observeExclusions ? { observeExclusions } : {}),
    },
    need,
  );
  return { result };
};

const findOperationsHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { need } = params as { need: string };
  const parentAuthority = await resolveParentAuthority(client, workspaceId, {
    principalId: ctx?.principalId ?? '',
    channel: ctx?.channel ?? 'handle',
    claims: ctx?.claims,
  });
  const result = await findOperations(client, workspaceId, { parentAuthority }, need);
  // Console redesign M3: for the entry agent (a root Handle — no `par`), each candidate says how
  // that agent can actually reach it, so "I can see kb.list but have no tool for it" becomes an
  // explicit `unreachable` + reason instead of a guess. A Worker's own child Handle is what counts
  // for a Worker caller, so it gets no annotation — nor does a Worker whose Handle has no parent
  // (a goal step's attempt, started by the advancer): the annotation is the member's entry agent's
  // view, and would also leave out the Worker's Task observation scope (S11 GO11).
  const principalId = ctx?.principalId;
  if (
    !principalId ||
    !ctx?.claims ||
    ctx.claims.par !== undefined ||
    (await findWorkerRunBySessionId(client, workspaceId, ctx.claims.sid)) !== null
  ) {
    return { result: { items: result.map(toWireObject) } };
  }
  const reach = await computeCapabilityReachability(client, workspaceId, principalId);
  return {
    result: {
      items: result.map((candidate) => {
        const gatekeeperId = candidate.identityKey?.gatekeeperId;
        const operationName = candidate.identityKey?.name;
        const mode = typeof candidate.properties.mode === 'string' ? candidate.properties.mode : '';
        return {
          ...toWireObject(candidate),
          reachability:
            typeof gatekeeperId === 'string' && typeof operationName === 'string'
              ? operationReachability(reach, gatekeeperId, mode, operationName)
              : { status: 'unreachable' as const, reason: 'not_granted' as const },
        };
      }),
    },
  };
};

/** Legacy 1175: how many characters of JSON the steps and parameters schemas of one answer of
 *  `find_procedures` may take together. An agent reads the answer whole, so a version whose steps do
 *  not fit what is left says so (`stepsOmitted`) instead of showing part of a Procedure. Its
 *  parameters schema still comes when it fits alone: a goal is proposed without reading the steps. */
const FIND_PROCEDURES_STEPS_CHARS = 16_000;

const findProceduresHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { need } = params as { need: string };
  const parentAuthority = await resolveParentAuthority(client, workspaceId, {
    principalId: ctx?.principalId ?? '',
    channel: ctx?.channel ?? 'handle',
    claims: ctx?.claims,
  });
  // A Handle caller's observe steps go through the one observe predicate (its member's AgentPolicy
  // cap / AgentProfile exclusions and, for a Worker of a scoped Task, that Task's observation scope
  // — S11 GO11; no Grant — application/gates/observe-access.ts); a human caller keeps the human
  // channel's rule, so it gets none.
  const observeExclusions =
    ctx?.claims && ctx.principalId
      ? await readHandleObserveExclusions(client, workspaceId, {
          principalId: ctx.principalId,
          sessionId: ctx.claims.sid,
        })
      : undefined;
  const result = await findProcedures(
    client,
    workspaceId,
    { parentAuthority, ...(observeExclusions ? { observeExclusions } : {}) },
    need,
  );
  // S11 W1a E2-2 (fork 4 = a): each result's outcome hint — a hint for the caller, never the order
  // (S10 §5.4), so the results stay as `findProcedures` ranked them.
  const hints = await readProcedureOutcomeHints(client, workspaceId, result);
  let charsLeft = FIND_PROCEDURES_STEPS_CHARS;
  return {
    result: {
      items: result.map(({ steps, parameters, pinnedOperations, ...match }) => {
        const takes = { parameters: shownFreeTextIn(parameters) as Record<string, unknown> | null };
        const whole = { steps: procedureStepsAsRead(steps), ...takes };
        const shown = [whole, { ...takes, stepsOmitted: true as const }].find(
          (candidate) => JSON.stringify(candidate).length <= charsLeft,
        );
        if (shown) charsLeft -= JSON.stringify(shown).length;
        return {
          ...(shownFreeTextIn(match) as typeof match),
          outcomes: hints.get(`${match.procedureId}@${match.version}`) ?? { achieved: 0, total: 0 },
          makesGoal: procedureMakesGoal({ steps, parameters, pinnedOperations }),
          ...(shown ?? { stepsOmitted: true as const }),
        };
      }),
    },
  };
};

/** `cancel_task` — not in S2.7's own explicit "handlers wired" list, but wired anyway: it is a
 *  thin pass-through to `terminateTask`'s two halves (`cancelTaskRow` in this call's transaction,
 *  `reapLiveWorkerRunsWith` after it commits — legacy 1074, site 12), the capability's
 *  `paramsSchema` (`{taskId}`) needs nothing this handler cannot already provide, and leaving a
 *  registered-but-unwired capability whose service function already exists would be a stranger
 *  inconsistency than wiring it.
 *
 *  Item 5 fix (review job 652a4abc lane3 P2-5: "cancel_task (member) has no ownership check"):
 *  `terminateTask` itself performs no ownership check (it trusts its caller) — `minRole:'member'`
 *  alone would let any authenticated member cancel any other principal's Task by guessing/reading
 *  its id. A non-owner caller may only cancel a Task whose `onBehalfOf` is themselves; `owner`
 *  bypasses (tenant-root, same convention every other owner-override in this module already
 *  uses). Reads the Task first (`getTaskWithWorkerRuns`, the same read `get_task` already does) —
 *  a 403 for "not yours" is preferable to `terminateTask`'s own `TaskNotFoundError` (404) leaking
 *  no information either way, but 403 is the more accurate reason here.
 *
 *  D-21: the ownership rule is `taskVisibleTo` — the one predicate `get_task` reads with, built by
 *  the same `taskViewerOf`: the owner override is the human channel's only (legacy 417), so an
 *  owner's Handle, were one ever granted this capability, cancels only the owner's own Tasks. No
 *  sessionId is passed (and no WorkerRun Handle carries this capability — it is outside the Worker
 *  ceiling), so the rule here stays exactly "owner or requester". */
const cancelTaskHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { taskId } = params as { taskId: string };
  const { principalId, seesEveryTask } = await taskViewerOf(client, workspaceId, ctx);
  if (!seesEveryTask) {
    const { task, workerRuns } = await getTaskWithWorkerRuns(client, workspaceId, taskId);
    if (!taskVisibleTo({ principalId, seesEveryTask }, task, workerRuns)) {
      throw new ForbiddenError(
        `cancel_task: principal ${principalId} may not cancel Task ${taskId} (owned by another principal)`,
      );
    }
  }
  // Legacy 1074 (site 12): the Task is cancelled in this transaction, with the call's audit row;
  // its WorkerRuns are stopped in `afterCommit`, so worker-supervisor's terminate (up to 30 s each)
  // never waits while the transaction is open — the order `terminateTask` keeps: the Task decided
  // first, its runs reaped after.
  const decided = await cancelTaskRow(client, workspaceId, principalId, taskId);
  const result = { id: decided.id, status: decided.status };
  return {
    result,
    resourceType: 'task',
    resourceId: decided.id,
    afterCommit: async () => {
      await reapLiveWorkerRunsWith(getConfiguredTaskRuntime(), workspaceId, principalId, taskId);
      return result;
    },
  };
};

/** capability name → handler, for every wired capability. */
export const CAPABILITY_HANDLERS: ReadonlyMap<string, CapabilityHandler> = new Map([
  // P-A1: the platform plane (scope:'platform'; platform-handlers.ts).
  ['platform_overview', platformOverviewHandler],
  ['list_users', listUsersHandler],
  ['create_user', createUserHandler],
  ['update_user', updateUserHandler],
  ['set_user_status', setUserStatusHandler],
  ['reset_user_password', resetUserPasswordHandler],
  ['list_user_memberships', listUserMembershipsHandler],
  ['add_membership', addMembershipHandler],
  ['set_membership_role', setMembershipRoleHandler],
  ['remove_membership', removeMembershipHandler],
  ['merge_user', mergeUserHandler],
  ['set_user_budget', setUserBudgetHandler],
  ['get_platform_settings', getPlatformSettingsHandler],
  ['update_platform_settings', updatePlatformSettingsHandler],
  ['platform_audit_query', platformAuditQueryHandler],
  // S8 W4-C (journey ⑤): draft-residue counts (platform-residue-handler.ts).
  ['platform_draft_residue', platformDraftResidueHandler],
  // P-A2: workspaces as platform objects (platform-handlers.ts "workspaces").
  ['list_workspaces', listWorkspacesHandler],
  ['list_platform_models', listPlatformModelsHandler],
  ['create_workspace', createWorkspaceHandler],
  ['update_workspace', updateWorkspaceHandler],
  ['set_workspace_status', setWorkspaceStatusHandler],
  // S6 A1 / A6: the purge plane (platform-handlers.ts "purge").
  ['purge_workspace', purgeWorkspaceHandler],
  ['purge_user', purgeUserHandler],
  ['issue_llm_admin_token', issueLlmAdminTokenHandler],
  ['set_allowed_models', setAllowedModelsHandler],
  // P-B1: integrations (platform-gates-handlers.ts) and the workspace-side enable
  // (gate-instance-handlers.ts).
  ['list_connectors', listConnectorsHandler],
  ['list_connector_presets', listConnectorPresetsHandler],
  ['set_connector_mode', setConnectorModeHandler],
  ['list_gate_instances', listGateInstancesHandler],
  ['get_gate_instance', getGateInstanceHandler],
  ['update_gate_instance', updateGateInstanceHandler],
  // R-18 (D-18): adopt a held announced manifest, by digest.
  ['confirm_gate_manifest', confirmGateManifestHandler],
  ['test_gate_instance', testGateInstanceHandler],
  ['list_external_runtimes', listExternalRuntimesHandler],
  ['revoke_external_runtime', revokeExternalRuntimeHandler],
  ['list_self_connections', listSelfConnectionsHandler],
  ['suspend_self_connection', suspendSelfConnectionHandler],
  ['resume_self_connection', resumeSelfConnectionHandler],
  // Legacy 701: the administrator decides a workspace's proposal to move a self-connected gate.
  ['list_gate_address_changes', listGateAddressChangesHandler],
  ['approve_gate_address_change', approveGateAddressChangeHandler],
  ['reject_gate_address_change', rejectGateAddressChangeHandler],
  ['list_available_gate_instances', listAvailableGateInstancesHandler],
  // Legacy 254: a member asks the owner to enable one (a ConnectionRequest, governance 0047).
  ['request_gate_instance_enable', requestGateInstanceEnableHandler],
  ['enable_gate_instance', enableGateInstanceHandler],
  ['preview_gate_instance_enable', previewGateInstanceEnableHandler],
  // S8 W3-K1 (leftover 79) — the write half of preview_gate_instance_enable's `differs`.
  ['refresh_operation_governance', refreshOperationGovernanceHandler],
  ['preview_gatekeeper_resync', previewGatekeeperResyncHandler],
  ['issue_service_handle', issueServiceHandleHandler],
  // P-B2a gate-host instances
  ['create_gate_instance', createGateInstanceHandler],
  ['delete_gate_instance', deleteGateInstanceHandler],
  ['issue_gate_host_token', issueGateHostTokenHandler],
  ['issue_gate_credential_token', issueGateCredentialTokenHandler],
  // P-B2b modules (platform-modules-handlers.ts)
  ['list_modules', listModulesHandler],
  ['set_default_modules', setDefaultModulesHandler],
  // S11 AA5d extra packs, platform plane (pack-handlers.ts)
  ['extra_packs_status', extraPacksStatusHandler],
  ['list_workspace_modules', listWorkspaceModulesHandler],
  ['install_module', installModuleHandler],
  ['upgrade_module', upgradeModuleHandler],
  // S11 P1-B change segments (change-segment-handlers.ts)
  ['list_change_segments', listChangeSegmentsHandler],
  ['get_change_segment', getChangeSegmentHandler],
  ['preview_roll_back_change_segment', previewRollBackChangeSegmentHandler],
  ['roll_back_change_segment', rollBackChangeSegmentHandler],
  ['verify_change_segment', verifyChangeSegmentHandler],
  // S11 GO5a goal reads (goal-handlers.ts)
  ['get_goal', getGoalHandler],
  ['list_goals', listGoalsHandler],
  // RS4 and AN5 — read-time goal statistics (eval-handlers.ts).
  ['get_goal_stats', getGoalStatsHandler],
  ['get_goal_cost_stats', getGoalCostStatsHandler],
  ['get_goal_cost', getGoalCostHandler],
  ['find_goal_precedents', findGoalPrecedentsHandler],
  ['get_goal_revision', getGoalRevisionHandler],
  ['list_goal_unresolved_actions', listGoalUnresolvedActionsHandler],
  // S11 GO5c proposing a goal run (goal-handlers.ts)
  ['propose_goal', proposeGoalHandler],
  // S11 GO5b a person's operations on a goal run (goal-handlers.ts)
  ['confirm_goal', confirmGoalHandler],
  ['reject_goal', rejectGoalHandler],
  ['pause_goal', pauseGoalHandler],
  ['resume_goal', resumeGoalHandler],
  ['cancel_goal', cancelGoalHandler],
  ['release_goal_hold', releaseGoalHoldHandler],
  ['revise_goal', reviseGoalHandler],
  ['confirm_goal_acceptance', confirmGoalAcceptanceHandler],
  ['end_goal', endGoalHandler],
  ['reconcile_goal_action', reconcileGoalActionHandler],
  // RS3 the requester's word that an achieved goal was not (goal-handlers.ts)
  ['refute_goal', refuteGoalHandler],
  ['withdraw_goal_refutation', withdrawGoalRefutationHandler],
  ['list_step_approvals', listStepApprovalsHandler],
  ['get_step_approval', getStepApprovalHandler],
  ['decide_step_approval', decideStepApprovalHandler],
  ['approve_step_trial', approveStepTrialHandler],
  ['decide_plan_revision', decidePlanRevisionHandler],
  // S10 E3-1a evaluation suites (eval-handlers.ts)
  ['list_eval_suites', listEvalSuitesHandler],
  ['get_eval_suite', getEvalSuiteHandler],
  ['create_eval_suite', createEvalSuiteHandler],
  ['repin_eval_suite', repinEvalSuiteHandler],
  ['add_eval_fixture_gate', addEvalFixtureGateHandler],
  ['sync_eval_fixture_gate', syncEvalFixtureGateHandler],
  ['remove_eval_fixture_gate', removeEvalFixtureGateHandler],
  ['get_eval_case', getEvalCaseHandler],
  ['add_eval_case', addEvalCaseHandler],
  ['edit_eval_case', editEvalCaseHandler],
  ['retire_eval_case', retireEvalCaseHandler],
  // S10 E3-2a: evaluation runs (eval-handlers.ts).
  ['start_eval_case_trial', startEvalCaseTrialHandler],
  ['get_eval_run', getEvalRunHandler],
  ['list_eval_runs', listEvalRunsHandler],
  ['get_eval_budget', getEvalBudgetHandler],
  // S10 E3-2c: the evaluation seal's pauses (eval-handlers.ts).
  ['list_eval_seal_holds', listEvalSealHoldsHandler],
  ['release_eval_seal_hold', releaseEvalSealHoldHandler],
  ['start_draft_evaluation', startDraftEvaluationHandler],
  ['get_draft_evaluation', getDraftEvaluationHandler],
  ['list_draft_evaluations', listDraftEvaluationsHandler],
  ['cancel_draft_evaluation', cancelDraftEvaluationHandler],
  // S10 E3-3: a Skill draft's evaluations as its publish's evidence (eval-handlers.ts).
  ['get_skill_publish_evidence', getSkillPublishEvidenceHandler],
  // S11 P1-C packs (pack-handlers.ts)
  ['list_packs', listPacksHandler],
  ['preview_pack_install', previewPackInstallHandler],
  ['install_pack', installPackHandler],
  ['get_object', getObjectHandler],
  ['traverse', traverseHandler],
  ['resolve_refs', resolveRefsHandler],
  ['search', searchHandler],
  ['list_facts', listFactsHandler],
  ['graph_overview', graphOverviewHandler],
  ['state_at', stateAtHandler],
  ['explain', explainHandler],
  ['audit_query', auditQueryHandler],
  ['reconstruct', reconstructHandler],
  ['list_chats', listChatsHandler],
  ['new_chat', newChatHandler],
  ['send_chat_message', sendChatMessageHandler],
  ['stop_agent', stopAgentHandler],
  ['get_chat_history', getChatHistoryHandler],
  ['get_turn_tool_calls', getTurnToolCallsHandler],
  ['subscribe_chat', subscribeChatHandler],
  ['archive_chat', archiveChatHandler],
  ['list_chat_turns', listChatTurnsHandler],
  ['mark_turn_outcome', markTurnOutcomeHandler],
  // CB7 (C-007): the caller's own in-app notifications (notification-handlers.ts).
  ['list_notifications', listNotificationsHandler],
  ['mark_notifications_read', markNotificationsReadHandler],
  // C-006 TR2: scheduled tasks — reads and a person's changes (trigger-handlers.ts).
  ['list_triggers', listTriggersHandler],
  ['get_trigger', getTriggerHandler],
  ['list_trigger_runs', listTriggerRunsHandler],
  ['preview_trigger_schedule', previewTriggerScheduleHandler],
  ['create_trigger', createTriggerHandler],
  ['update_trigger', updateTriggerHandler],
  ['pause_trigger', pauseTriggerHandler],
  ['resume_trigger', resumeTriggerHandler],
  ['release_trigger_hold', releaseTriggerHoldHandler],
  ['delete_trigger', deleteTriggerHandler],
  // C-006 TR3: a run by hand.
  ['run_trigger_now', runTriggerNowHandler],
  // C-006 TR3c: an entry agent's proposals, and their person's decision on each.
  ['propose_trigger', proposeTriggerHandler],
  ['confirm_trigger', confirmTriggerHandler],
  ['reject_trigger', rejectTriggerHandler],
  // C-005 AT1: chat attachments — the metadata reads, removal and the limits
  // (attachment-handlers.ts; the upload and the download are HTTP routes of their own); AT2: the
  // reading of a text.
  ['list_chat_attachments', listChatAttachmentsHandler],
  ['get_attachment', getAttachmentHandler],
  ['read_attachment', readAttachmentHandler],
  ['remove_attachment', removeAttachmentHandler],
  ['get_attachment_limits', getAttachmentLimitsHandler],
  ['unarchive_chat', unarchiveChatHandler],
  ['rename_chat', renameChatHandler],
  ['get_entry_context', getEntryContextHandler],
  ['report_turn', reportTurnHandler],
  ['record_procedure_followed', recordProcedureFollowedHandler],
  ['report_task_outcome', reportTaskOutcomeHandler],
  ['record_decision', recordDecisionHandler],
  ['list_conflicts', listConflictsHandler],
  ['resolve_conflict', resolveConflictHandler],
  ['verify_fact', verifyFactHandler],
  // STATUS leftover 89 — a person's own confirmation as Evidence (epistemic-handlers.ts).
  ['attest_fact', attestFactHandler],
  ['query_decisions', queryDecisionsHandler],
  ['causal_chain', causalChainHandler],
  ['decision_impact', decisionImpactHandler],
  ['find_precedents', findPrecedentsHandler],
  ['propose_worker_definition', proposeWorkerDefinitionHandler],
  ['publish_worker_definition', publishWorkerDefinitionHandler],
  ['deprecate_worker_definition', deprecateWorkerDefinitionHandler],
  ['list_worker_definitions', listWorkerDefinitionsHandler],
  ['get_worker_definition', getWorkerDefinitionHandler],
  ['get_worker_definition_stats', getWorkerDefinitionStatsHandler],
  ['get_combination_candidates', getCombinationCandidatesHandler],
  ['propose_definition_from_combination', proposeDefinitionFromCombinationHandler],
  ['get_entry_template_status', getEntryTemplateStatusHandler],
  ['propose_entry_template_upgrade', proposeEntryTemplateUpgradeHandler],
  // S8 W3 K2 (leftover 82) — discard-draft-handler.ts.
  ['discard_draft', discardDraftHandler],
  ['reject_draft', rejectDraftHandler],
  ['list_draft_rejections', listDraftRejectionsHandler],
  ['assert_fact', assertFactHandler],
  ['supersede_fact', supersedeFactHandler],
  ['invalidate_fact', invalidateFactHandler],
  ['approve', approveHandler],
  ['reject', rejectHandler],
  ['list_pending', listPendingHandler],
  ['get_action', getActionHandler],
  ['list_action_requests', listActionRequestsHandler],
  ['list_my_action_requests', listMyActionRequestsHandler],
  ['set_auto_approved_action_kind', setAutoApprovedActionKindHandler],
  ['set_policy', setPolicyHandler],
  ['grant_capability', grantCapabilityHandler],
  ['revoke_capability', revokeCapabilityHandler],
  // S3.6 (docs/development-tasks.md W2-B) — issue-handle-handler.ts.
  ['issue_handle', issueHandleHandler],
  // Legacy 168: a person's own Handles, and ending one a client holds.
  ['list_handles', listHandlesHandler],
  ['revoke_handle', revokeHandleHandler],
  // S3.11 (docs/development-tasks.md "中台控制面") — governance read-side additions.
  ['list_grants', listGrantsHandler],
  ['list_policies', listPoliciesHandler],
  ['list_quotas', listQuotasHandler],
  ['get_llm_usage_daily', getLlmUsageDailyHandler],
  // S8 W1-C (F6) — the selector/capability-picker and execution-readiness read models.
  ['list_capability_names', listCapabilityNamesHandler],
  ['execution_readiness', executionReadinessHandler],
  // S8 W4-A (ui-audit G1, STATUS leftover 70/62) — per-workspace collector-silence read model.
  ['graph_freshness', graphFreshnessHandler],
  ['request_action', requestActionHandler],
  ['propose_operation', proposeOperationHandler],
  ['publish_operation', publishOperationHandler],
  ['deprecate_operation', deprecateOperationHandler],
  ['discard_operation_draft', discardOperationDraftHandler],
  // S8 W3-K1 (leftover 81) — documentation-only edit, no draft/publish step.
  ['update_operation_description', updateOperationDescriptionHandler],
  // S2.14 (docs/development-tasks.md S2.14) — skill-procedure-handlers.ts.
  ['propose_skill', proposeSkillHandler],
  // S10 E3-3: the publish checks the evidence its caller reviewed (eval-handlers.ts).
  ['publish_skill', withPublishEvidence(publishSkillHandler)],
  ['deprecate_skill', deprecateSkillHandler],
  ['list_skills', listSkillsHandler],
  ['get_skill', withSkillPublishRecord(getSkillHandler)],
  // S11 W1a E2-1 — read-time Skill statistics (application/task/skill-stats.ts).
  ['get_skill_stats', withSkillPublishVerdicts(getSkillStatsHandler)],
  // S10 E3-3 — the dev verdicts of the caller's own drafts (application/worker/draft-verdicts.ts).
  ['get_skill_draft_verdicts', getSkillDraftVerdictsHandler],
  ['propose_procedure', proposeProcedureHandler],
  ['publish_procedure', publishProcedureHandler],
  ['deprecate_procedure', deprecateProcedureHandler],
  ['list_procedures', listProceduresHandler],
  // S11 W1a E2-2 — read-time Procedure statistics (application/task/procedure-stats.ts).
  ['get_procedure_stats', getProcedureStatsHandler],
  ['invoke_worker', invokeWorkerHandler],
  ['get_task', getTaskHandler],
  ['list_tasks', listTasksHandler],
  ['cancel_task', cancelTaskHandler],
  ['set_quota', setQuotaHandler],
  ['find_workers', findWorkersHandler],
  ['find_operations', findOperationsHandler],
  ['find_procedures', findProceduresHandler],
  // S2.9 (docs/development-tasks.md S2.9) — worker-result-handler.ts.
  ['list_allowed_operations', listAllowedOperationsHandler],
  ['report_task_result', reportTaskResultHandler],
  // Legacy 155 — worker-tool-calls-handler.ts; the read is getTaskToolCallsHandler above.
  ['report_tool_calls', reportToolCallsHandler],
  ['get_task_tool_calls', getTaskToolCallsHandler],
  // S2.13 (docs/development-tasks.md S2.13) — connection-handlers.ts / operation-manifest-
  // handlers.ts's own `publish_manifest`.
  ['request_connection', requestConnectionHandler],
  // S2.12 fix — the dispatchable capability behind the `<gate>.<op>` observe projection.
  ['observe_operation', observeOperationHandler],
  ['create_connection', createConnectionHandler],
  ['connect_gatekeeper', connectGatekeeperHandler],
  ['preview_gatekeeper_detach', previewGatekeeperDetachHandler],
  ['detach_gatekeeper', detachGatekeeperHandler],
  ['reattach_gatekeeper', reattachGatekeeperHandler],
  ['list_connection_requests', listConnectionRequestsHandler],
  ['cancel_connection_request', cancelConnectionRequestHandler],
  // R-01 (maintainer decision D-01) — a self-connected gate's own secret, connection-handlers.ts.
  ['mint_connection_secret', mintConnectionSecretHandler],
  ['rotate_connection_secret', rotateConnectionSecretHandler],
  // Legacy 701: an owner proposes moving a self-connected gate to a new address.
  ['preview_gate_address_change', previewGateAddressChangeHandler],
  ['propose_gate_address_change', proposeGateAddressChangeHandler],
  ['withdraw_gate_address_change', withdrawGateAddressChangeHandler],
  ['publish_manifest', publishManifestHandler],
  // S3.11 (docs/development-tasks.md "中台控制面") — gatekeeper-read-handlers.ts.
  ['list_gatekeepers', listGatekeepersHandler],
  ['get_gatekeeper', getGatekeeperHandler],
  ['list_operations', listOperationsHandler],
  // S3.12 catalog-usage follow-up — same module as list_operations above.
  ['get_operation_stats', getOperationStatsHandler],
  // S3.11 — members-handlers.ts.
  ['list_principals', listPrincipalsHandler],
  ['create_principal', createPrincipalHandler],
  ['add_member', addMemberHandler],
  // Legacy 150: the users an owner may add with add_member.
  ['lookup_users', lookupUsersHandler],
  ['set_principal_role', setPrincipalRoleHandler],
  ['rotate_api_key', rotateApiKeyHandler],
  ['disable_principal', disablePrincipalHandler],
  ['get_workspace', getWorkspaceHandler],
  // S3.11 — models-catalog-handler.ts.
  ['list_models', listModelsHandler],
  // S3.13 (docs/development-tasks.md "每用户智能体配置") — agent-profile-handlers.ts.
  ['get_agent_profile', getAgentProfileHandler],
  ['set_agent_profile', setAgentProfileHandler],
  ['get_agent_policy', getAgentPolicyHandler],
  ['set_agent_policy', setAgentPolicyHandler],
  // S3.1 (docs/development-tasks.md S3.1) — ontology-handlers.ts.
  ['get_type', getTypeHandler],
  ['list_types', listTypesHandler],
  ['validate', validateHandler],
  ['propose_ontology_change', proposeOntologyChangeHandler],
  ['publish_ontology_version', publishOntologyVersionHandler],
  // Closing wave C5b (coverage gap G1 part 2) — ontology-handlers.ts.
  ['list_ontology_versions', listOntologyVersionsHandler],
  // S3.5 (docs/development-tasks.md §S3.5) — export-prov-handler.ts.
  ['export_prov', exportProvHandler],
  // S3.3 (docs/development-tasks.md S3.3) — ingest-handlers.ts.
  ['register_source', registerSourceHandler],
  ['submit_observations', submitObservationsHandler],
  // S7-E (P-C §6.5/§6.7, docs/development-tasks.md §5d S7-E) — application/platform/runtime.ts.
  ['runtime_inventory', runtimeInventoryHandler],
  ['list_runtime_images', listRuntimeImagesHandler],
  ['set_active_runtime_image', setActiveRuntimeImageHandler],
  ['rollback_runtime_image', rollbackRuntimeImageHandler],
  ['roll_entry_containers', rollEntryContainersHandler],
  ['pi_drift', piDriftHandler],
  ['platform_updates', platformUpdatesHandler],
  ['platform_status', platformStatusHandler],
  ['platform_llm_usage_daily', platformLlmUsageDailyHandler],
  // S7-E (P-D 剩余 E5, docs/development-tasks.md §5d) — application/platform/runtime.ts.
  ['set_platform_default_model', setPlatformDefaultModelHandler],
  // S11 AA2 — what an admin agent reads of the platform (platform-state-handlers.ts).
  ['platform_state_gates', platformStateGatesHandler],
  ['platform_state_connectors', platformStateConnectorsHandler],
  ['platform_state_audit', platformStateAuditHandler],
  ['platform_state_runtime', platformStateRuntimeHandler],
  ['platform_state_updates', platformStateUpdatesHandler],
  ['platform_state_invariants', platformStateInvariantsHandler],
  // S11 AA3b-1 — Admin proposals (admin-proposal-handlers.ts): what an admin agent
  // proposes and reads back (`admin_proposal`), and the platform administrator's reads and withdrawal.
  ['propose_admin_proposal', proposeAdminProposalHandler],
  // S11 AA5g-2 — asking owners to install a pack (admin-proposal-handlers.ts).
  ['propose_pack_install', proposePackInstallHandler],
  ['agent_list_admin_proposals', agentListAdminProposalsHandler],
  ['agent_get_admin_proposal', agentGetAdminProposalHandler],
  ['agent_withdraw_admin_proposal', agentWithdrawAdminProposalHandler],
  // S11 AA4c — the admin agent's targets, by id (admin-agent-handlers.ts).
  ['agent_list_proposal_targets', agentListProposalTargetsHandler],
  // S11 AA5g-1 — the deployment's packs and the trial workspace's state of each: `list_packs`' own
  // read, in the caller's (trial) workspace transaction (pack-handlers.ts).
  ['agent_list_packs', listPacksHandler],
  ['list_admin_proposals', listAdminProposalsHandler],
  ['get_admin_proposal', getAdminProposalHandler],
  ['withdraw_admin_proposal', withdrawAdminProposalHandler],
  ['export_admin_proposal_pack', exportAdminProposalPackHandler],
  // S11 AA3b-2 — the owner of the workspace a segment is addressed to decides it.
  ['list_admin_proposal_segments', listAdminProposalSegmentsHandler],
  ['get_admin_proposal_segment_counts', getAdminProposalSegmentCountsHandler],
  ['preview_admin_proposal_segment', previewAdminProposalSegmentHandler],
  ['apply_admin_proposal_segment', applyAdminProposalSegmentHandler],
  ['reject_admin_proposal_segment', rejectAdminProposalSegmentHandler],
  // S11 AA3c-1 — a platform administrator decides the platform segment and rolls back its record.
  ['preview_platform_segment', previewPlatformSegmentHandler],
  ['apply_platform_segment', applyPlatformSegmentHandler],
  ['reject_platform_segment', rejectPlatformSegmentHandler],
  ['list_platform_change_segments', listPlatformChangeSegmentsHandler],
  ['get_platform_change_segment', getPlatformChangeSegmentHandler],
  ['preview_roll_back_platform_change_segment', previewRollBackPlatformChangeSegmentHandler],
  ['roll_back_platform_change_segment', rollBackPlatformChangeSegmentHandler],
  // S11 AA4c — a platform administrator's own admin agent (admin-agent-handlers.ts).
  ['get_admin_agent_status', getAdminAgentStatusHandler],
  ['set_admin_agent_targets', setAdminAgentTargetsHandler],
  ['stop_admin_agent', stopAdminAgentHandlerWith(stopOpenTurn)],
]);
