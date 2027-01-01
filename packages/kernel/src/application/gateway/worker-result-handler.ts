import type { WorkerResultCapabilityParams, WorkerResultObjectRef } from '@nexttime/shared';
import {
  MAX_OUTPUT_PROBLEMS,
  findUnstorableText,
  namesASecretField,
  outputContractProblems,
  storableValue,
  unstorableCharacterName,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { plannerReportProblems, reviewerReportProblems } from '../../application/goal/index.js';
import type {
  ContractPreRejections,
  FactsUndeclaredBy,
  RejectedResultFact,
  RejectedResultProposal,
} from '../../application/task/index.js';
import {
  TaskOutputRejectedError,
  factsUndeclaredBy,
  failTaskForModelRefusal,
  findWorkerRunBySessionId,
  postWorkerResult,
  readHandleObserveExclusions,
  readTaskOutputContract,
  workerModelRefusal,
} from '../../application/task/index.js';
import {
  OperationIdentityConflictError,
  OperationNameInvalidError,
  getGatekeeper,
  listGatekeepers,
  listPublishedOperationsForGatekeepers,
  operationProposalRefusal,
  unstorableActedText,
} from '../../governance/gatekeepers/index.js';
import type { GatekeeperRecord, OperationRecord } from '../../governance/gatekeepers/index.js';
import { boundedEcho, quotedName, redactSecrets } from '../../governance/redaction/index.js';
import { SqlGraphStore, shownObjectProperties } from '../../substrate/graph/index.js';
import {
  narrowScopeToExecutableGates,
  observeRefusal,
  operationPlatformStatus,
  readExecuteAccess,
  readGatekeeperPlatformPolicies,
} from '../gates/index.js';
import { ForbiddenError } from './authorize.js';
import type { CapabilityHandler } from './capability-handler.js';
import {
  MetaOntologyWriteForbiddenError,
  assertMetaOntologyHandleWriteAllowed,
} from './meta-ontology-guard.js';

/**
 * application/gateway/worker-result-handler: `report_task_result` and `list_allowed_operations`
 * (design doc §7.3/§7.4, S2.9 deliverable C). Both are the S2.9 "worker infrastructure"
 * capabilities (`governance/capability/handles.ts`'s `WORKER_INFRASTRUCTURE_CAPABILITY_NAMES`).
 *
 * `report_task_result` is deliberately **single-phase** (no `afterCommit`, unlike `request_action`/
 * `invoke_worker`): every write it performs (`application/task/result.ts`'s `postWorkerResult`) is
 * internal to this workspace's own tables, visible to nobody else's in-flight wait, and has no
 * external side effect a rolled-back transaction could leave dangling — the two-phase pattern
 * exists for effects that must survive past this call's own commit boundary (a gate `apply`, a
 * Handle another connection needs to see); a Task/Fact/Activity write has neither problem.
 * One refusal leaves a record on purpose (S11 GO5d-1): a goal step's report whose `output` breaks
 * the step's output contract is refused before any write (`TaskOutputRejectedError`, 400), and
 * `dispatch.ts` records it on the Task in a transaction of its own once this one rolled back — what
 * the step's next attempt is told to fix.
 *
 * **Identity, not the request body** (I13-style): the WorkerRun this call is reporting *for* is
 * resolved from the calling Handle's own `claims.sid` (`findWorkerRunBySessionId`), never from a
 * caller-supplied `taskId`/`workerRunId` field — the registered `paramsSchema`
 * (`WorkerResultCapabilityParamsSchema`, `packages/shared/src/worker-result.ts`) carries neither.
 * A `sid` with no matching WorkerRun (an entry session, a stray/expired Handle, a human caller with
 * no Handle at all) is rejected with the same generic `ForbiddenError` regardless of *why* it
 * doesn't match — the caller learns nothing about whether the session almost-matched.
 *
 * **I16 on every referenced Object, checked *before* any write** (`validateContract` below): a
 * `{objectId}` ref must already exist (else the FK-violation 500 a raw `assertFact` call would
 * otherwise surface — `application/task/result.ts`'s own doc comment); either ref form naming a
 * protected meta-ontology ObjectType (`WorkerDefinition`/`Gatekeeper`/`Operation`/`Capability`/
 * `Skill`/`Procedure`) is refused by the same `assertMetaOntologyHandleWriteAllowed` guard
 * `assertFactHandler` (handlers.ts) already uses — this is the one place besides that handler where
 * a Handle-channel caller can name an arbitrary Object via `objectId`/`objectType`, so it gets the
 * identical check. Since 2026-09-18 a refused entry is *recorded and skipped* rather than failing
 * the whole call (`postWorkerResult`'s `preRejected`): the entry is never written, so I16 holds
 * exactly as before, and the Task keeps its result — a real-model Worker inventing a `Gatekeeper`
 * ref or a `gatekeeperId` must not turn an executed action into `failed / no_result`.
 *
 * **Who may write Facts at all** (legacy 1186): `factsToAssert` is written by this call, not by
 * `assert_fact`, so the calling Handle's scope does not decide it. The capabilities declared for the
 * Worker do (`application/task/fact-declaration.ts`): when they leave `assert_fact` out, every
 * entry is refused the same way — recorded, never written — and the rest of the report stands.
 */

const graphStore = new SqlGraphStore();

export class WorkerResultValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerResultValidationError';
  }
}

/** Resolves one ref's ObjectType for the I16 guard (and, for a `{objectId}` ref, confirms the
 *  Object actually exists) — never writes anything. Returns the refusal instead of throwing: a
 *  refused ref makes *its* fact a recorded per-entry rejection, never a lost contract (see
 *  application/task/result.ts's module doc comment, "per-entry refusals"; the 2026-09-18
 *  real-model round lost whole results to a single model-invented `Gatekeeper`/`Task` ref). */
async function checkObjectRef(
  client: PoolClient,
  workspaceId: string,
  ref: WorkerResultObjectRef,
): Promise<{ reason: 'object_not_found' | 'meta_ontology_type'; detail: string } | undefined> {
  let objectType: string;
  if ('objectId' in ref) {
    const object = await graphStore.getObject(client, workspaceId, ref.objectId);
    if (!object) {
      return { reason: 'object_not_found', detail: `objectId "${ref.objectId}" does not exist` };
    }
    objectType = object.objectType;
  } else {
    objectType = ref.objectType;
  }
  try {
    assertMetaOntologyHandleWriteAllowed('handle', objectType);
  } catch (err) {
    if (err instanceof MetaOntologyWriteForbiddenError) {
      return {
        reason: 'meta_ontology_type',
        detail: `ObjectType ${quotedName(objectType)} is platform meta-ontology (I16)`,
      };
    }
    throw err;
  }
  return undefined;
}

/** Legacy 1186: why a fact of a Worker not declared to write any is refused, by whose list. */
const FACTS_UNDECLARED_DETAIL: Readonly<Record<FactsUndeclaredBy, string>> = {
  step: 'the capabilities this step sets for its Worker (spec.capabilities) leave out assert_fact, so it writes no Fact',
  definition:
    'the capabilities this WorkerDefinition names leave out assert_fact, so its Worker writes no Fact',
};

/** Checks every `factsToAssert[]`/`evidence[]`/`proposedOperations[]` entry's cross-references
 *  before any write runs (§ module doc comment) and returns the per-entry refusals for
 *  `postWorkerResult` to skip and record — any fact of a Worker not declared to write one (legacy
 *  1186), a model-generated entry that names a meta-ontology type (I16), a missing `objectId`, a
 *  `gatekeeperId` that is no Gatekeeper, a proposal `proposeOperation` would refuse (a new name
 *  breaking the name rule, an identity `proposerId` may not write over — review #493 on #593), or
 *  an `evidence[].factIndex` out of range costs that entry, not the Task's result. Nothing here
 *  throws for a per-entry problem; contract-level shape errors are already the capability
 *  boundary's Zod validation. */
async function validateContract(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
  contract: WorkerResultCapabilityParams,
  proposerId: string,
): Promise<ContractPreRejections> {
  const contractFacts = contract.factsToAssert ?? [];
  const facts: RejectedResultFact[] = [];
  const undeclaredBy =
    contractFacts.length > 0 ? await factsUndeclaredBy(client, workspaceId, taskId) : null;
  for (const [index, fact] of contractFacts.entries()) {
    if (undeclaredBy !== null) {
      facts.push({
        index,
        linkType: fact.linkType,
        reason: 'assert_fact_not_declared',
        detail: FACTS_UNDECLARED_DETAIL[undeclaredBy],
      });
      continue;
    }
    const refusal =
      (await checkObjectRef(client, workspaceId, fact.source)) ??
      (await checkObjectRef(client, workspaceId, fact.target));
    if (refusal) {
      facts.push({
        index,
        linkType: fact.linkType,
        reason: refusal.reason,
        detail: refusal.detail,
      });
    }
  }

  const evidenceDropped: number[] = [];
  for (const [index, evidenceItem] of (contract.evidence ?? []).entries()) {
    if (evidenceItem.factIndex !== undefined && evidenceItem.factIndex >= contractFacts.length) {
      evidenceDropped.push(index);
    }
  }

  const proposals: RejectedResultProposal[] = [];
  for (const [index, proposal] of (contract.proposedOperations ?? []).entries()) {
    const gatekeeper = await getGatekeeper(client, workspaceId, proposal.gatekeeperId);
    if (!gatekeeper) {
      proposals.push({
        index,
        gatekeeperId: proposal.gatekeeperId,
        reason: 'gatekeeper_not_found',
      });
      continue;
    }
    const { name } = proposal.operation;
    const refusal = await operationProposalRefusal(
      client,
      workspaceId,
      proposal.gatekeeperId,
      name,
      proposerId,
    );
    if (refusal?.reason === 'invalid_operation_name') {
      proposals.push({
        index,
        gatekeeperId: proposal.gatekeeperId,
        reason: refusal.reason,
        problem: refusal.problem,
        detail: boundedEcho(new OperationNameInvalidError(name, refusal.problem).message, 400),
      });
    } else if (refusal?.reason === 'operation_identity_conflict') {
      proposals.push({
        index,
        gatekeeperId: proposal.gatekeeperId,
        reason: refusal.reason,
        existingStatus: refusal.existingStatus,
        detail: boundedEcho(
          new OperationIdentityConflictError(proposal.gatekeeperId, name, refusal.existingStatus)
            .message,
          400,
        ),
      });
    }
  }

  return { facts, proposals, evidenceDropped };
}

/** Legacy 320 / 326: the refusal of every `proposedOperations[]` entry that holds U+0000 — or,
 *  legacy 837, an unpaired surrogate — where an import refuses it too (`unstorableActedText`,
 *  governance/gatekeepers/manifest.ts) — by index. These are the fields of the contract refused
 *  rather than escaped (see the handler): a name by the name rule (`invalid_operation_name`, the
 *  reason and problem `operationNameProblem` gives any other control character), any other field the kernel or the gate acts on — the binding, the params
 *  schema, the types read and written — as `unstorable_text`: an escaped one would be a different
 *  Operation than the one proposed. Only the description is stored with it escaped (`\u{0}`, or
 *  U+FFFD for half a pair). */
function unstorableProposalRefusals(
  contract: WorkerResultCapabilityParams,
): ReadonlyMap<number, RejectedResultProposal> {
  const found = new Map<number, RejectedResultProposal>();
  for (const [index, { gatekeeperId, operation }] of (
    contract.proposedOperations ?? []
  ).entries()) {
    if (findUnstorableText(operation.name) !== undefined) {
      const problem = 'invisible_or_control_characters' as const;
      found.set(index, {
        index,
        gatekeeperId,
        reason: 'invalid_operation_name',
        problem,
        detail: boundedEcho(new OperationNameInvalidError(operation.name, problem).message, 400),
      });
      continue;
    }
    const unstorable = unstorableActedText(operation);
    if (unstorable === undefined) continue;
    found.set(index, {
      index,
      gatekeeperId,
      reason: 'unstorable_text',
      detail: boundedEcho(
        // The place sits right before "holds", as `UnstorableTextError` words it: the console
        // reads the field from there (`unstorableTextNextStep`, web/src/lib/errors.ts).
        `Operation ${quotedName(operation.name)}: the ${unstorable.in === 'key' ? 'key' : 'text'} at field ${quotedName(unstorable.path.join('.'))} holds ${unstorableCharacterName(unstorable.character)}, which cannot be stored, so this proposal was not written; only a description may hold it (stored as ${unstorable.character === 'nul' ? '\\u{0}' : 'U+FFFD'})`,
        400,
      ),
    });
  }
  return found;
}

/** `preRejected` plus each of `unstorable` that `validateContract` did not already refuse for
 *  another reason. */
function withUnstorableRefusals(
  preRejected: ContractPreRejections,
  unstorable: ReadonlyMap<number, RejectedResultProposal>,
): ContractPreRejections {
  if (unstorable.size === 0) return preRejected;
  const refused = new Set(preRejected.proposals.map((rejection) => rejection.index));
  const added = [...unstorable.values()].filter((rejection) => !refused.has(rejection.index));
  return {
    ...preRejected,
    proposals: [...preRejected.proposals, ...added].sort((a, b) => a.index - b.index),
  };
}

/**
 * The report half of a result contract — what the Worker says it did and found, written where
 * people read it (the Task's stored result and its chat card, Facts, evidence, artifacts, the
 * structured `output` the steps after a goal step read) — with
 * secret-looking values scrubbed (governance/redaction: a Worker can print its own Handle as
 * easily as an entry agent). The proposal half is passed on as sent: a proposed Operation or
 * Skill is what runs once a person approves it, so a replaced value would change what runs, and
 * both stay private drafts of the Task's on_behalf_of human until then. `sessionJsonlPath` is the
 * extension's own pointer, not model text.
 */
function scrubReport(contract: WorkerResultCapabilityParams): {
  readonly contract: WorkerResultCapabilityParams;
  readonly redactedValues: number;
} {
  const { proposedSkill, proposedOperations, sessionJsonlPath, ...report } = contract;
  const scrubbed = redactSecrets(report, {
    // Legacy 1172: a string that is JSON text — a program's output — read by its field names, as a
    // tool result's is. The report's own fields are masked by name on read (`task/as-read.ts`).
    jsonTextFields: namesASecretField,
    // Unbounded walk: the contract already passed its schema, and the scrubbed copy is written.
    maxNodes: Number.POSITIVE_INFINITY,
  });
  return {
    contract: {
      ...(scrubbed.value as typeof report),
      ...(proposedSkill !== undefined ? { proposedSkill } : {}),
      ...(proposedOperations !== undefined ? { proposedOperations } : {}),
      ...(sessionJsonlPath !== undefined ? { sessionJsonlPath } : {}),
    },
    redactedValues: scrubbed.redactedValues,
  };
}

export const reportTaskResultHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const sessionId = ctx?.claims?.sid;
  if (!sessionId) {
    throw new ForbiddenError(
      'report_task_result: the calling Handle is not bound to any WorkerRun session',
    );
  }

  const workerRun = await findWorkerRunBySessionId(client, workspaceId, sessionId);
  if (!workerRun) {
    throw new ForbiddenError(
      'report_task_result: the calling Handle’s session is not a WorkerRun — nothing to report a result for',
    );
  }

  const onBehalfOf = ctx?.principalId;
  if (!onBehalfOf) {
    throw new Error('report_task_result: caller context is required (dispatch.ts must supply it)');
  }

  // Legacy 589: the model never answered — llm-proxy refused every call the session made for a
  // spent budget — so this report is the one worker mode synthesized from nothing. The Task fails
  // `model_refused`; nothing of the report is stored or checked (an output contract would refuse
  // the empty report and leave the Task running until its run exits `no_result`).
  const modelRefusal = await workerModelRefusal(client, workspaceId, sessionId);
  if (modelRefusal) {
    if (!workerRun.activityId) {
      throw new Error(
        `report_task_result: WorkerRun ${workerRun.id} has no Activity — cannot report for it`,
      );
    }
    const task = await failTaskForModelRefusal(
      client,
      workspaceId,
      onBehalfOf,
      workerRun.taskId,
      workerRun.id,
    );
    return {
      result: {
        id: task.id,
        status: task.status,
        activityId: workerRun.activityId,
        factIds: [],
        // Nothing of the report was checked, so nothing was refused per entry.
        factsRejected: [],
        proposedOperationsRejected: [],
        evidenceDropped: [],
      },
      resourceType: 'task',
      resourceId: task.id,
      auditPayload: {
        modelRefused: { scope: modelRefusal.scope, refusedCalls: modelRefusal.refusedCalls },
      },
    };
  }

  const sent = params as WorkerResultCapabilityParams;
  // Legacy 320 (`HANDLERS_SETTLING_UNSTORABLE_TEXT`, dispatch.ts): the contract is the report of
  // work already done, so U+0000 in it — text Postgres cannot store — must not cost the whole
  // result (and leave the Task `running` until its run exits). It is stored as the visible `\u{0}`
  // and the count goes on the `worker_result` Activity. One exception, by field (legacy 326): a
  // proposed Operation holding it anywhere but its description is refused for that entry, as
  // `import_manifest` refuses it — an escaped name or binding would be a different Operation than
  // the one proposed.
  const unstorableProposals = unstorableProposalRefusals(sent);
  const storable = storableValue(sent);
  const { contract, redactedValues } = scrubReport(storable.value);
  // S11 GO5d-1 (plan §4.5): a goal step's attempt is held to the step's output contract — the
  // output as it would be stored (scrubbed) must match the step's schema, and one is required when
  // the step declares one. Refused before anything is written (400, each place named, so the
  // Worker fixes it in its session); `dispatch.ts` then records the refused report on the Task. A
  // Task that has already ended is left to `completeTaskWithResult`'s own 409.
  const outputContract = await readTaskOutputContract(client, workspaceId, workerRun.taskId);
  if (
    outputContract &&
    outputContract.status !== 'completed' &&
    outputContract.status !== 'failed' &&
    outputContract.status !== 'cancelled'
  ) {
    // Legacy 967 stage 3 (W3-2): a goal step's attempt that hands off unfinished work may leave
    // `output` out — the step's next attempt may continue it, and one that is not continued is
    // counted as ending without an accepted result (`application/goal/continuation.ts`). An
    // `output` it does give is held to the schema as always. A planner's or reviewer's report is
    // never continued, so it still needs its output.
    const handsOffWithoutOutput =
      outputContract.purpose === null &&
      contract.output === undefined &&
      (contract.unfinished?.length ?? 0) > 0;
    const check = handsOffWithoutOutput
      ? { problems: [], problemCount: 0 }
      : outputContractProblems(outputContract.outputSchema, contract.output);
    if (check.problemCount > 0) {
      throw new TaskOutputRejectedError({
        taskId: workerRun.taskId,
        output: contract.output ?? null,
        problems: check.problems,
        problemCount: check.problemCount,
        ...(outputContract.purpose === 'planning' ? { heldTo: 'planner' as const } : {}),
        ...(outputContract.purpose === 'review' ? { heldTo: 'reviewer' as const } : {}),
      });
    }
    // S11 GO9a: a goal planner's report is its proposal and nothing else, and the plan it
    // proposes passes a person's revision checks — refused the same way, each place named.
    const planner = await plannerReportProblems(client, workspaceId, workerRun.taskId, contract);
    if (planner.length > 0) {
      throw new TaskOutputRejectedError({
        taskId: workerRun.taskId,
        output: contract.output ?? null,
        problems: planner.slice(0, MAX_OUTPUT_PROBLEMS),
        problemCount: planner.length,
        heldTo: 'planner',
      });
    }
    // S11 GO18 (F5): a goal reviewer's report is its scores — each of its check's criteria, once —
    // and nothing else: no Fact, evidence, artifact or proposal.
    const reviewer = await reviewerReportProblems(client, workspaceId, workerRun.taskId, contract);
    if (reviewer.length > 0) {
      throw new TaskOutputRejectedError({
        taskId: workerRun.taskId,
        output: contract.output ?? null,
        problems: reviewer.slice(0, MAX_OUTPUT_PROBLEMS),
        problemCount: reviewer.length,
        heldTo: 'reviewer',
      });
    }
  }
  // Proposed Operations are owned by `onBehalfOf` (application/task/result.ts), so that is whose
  // own draft a proposal may revise.
  const preRejected = withUnstorableRefusals(
    await validateContract(client, workspaceId, workerRun.taskId, contract, onBehalfOf),
    unstorableProposals,
  );
  // `agentPrincipalId` is resolved once, at spawn time (`spawn.ts`'s `ensureWorkerAgentPrincipal`),
  // and stamped on the WorkerRun row itself — `findWorkerRunBySessionId` above already read it, so
  // this handler passes it straight through rather than making `postWorkerResult` re-derive it.
  // Missing only if a WorkerRun somehow predates migrations/task/0004 (should not happen on a
  // freshly migrated database) — fail loudly rather than silently falling back to the human, which
  // is exactly the bug this design replaces (docs/development-tasks.md S2.9 note).
  if (!workerRun.agentPrincipalId) {
    throw new Error(
      `report_task_result: WorkerRun ${workerRun.id} has no agent_principal_id — cannot attribute this result contract`,
    );
  }
  const outcome = await postWorkerResult(client, workspaceId, {
    actorPrincipalId: onBehalfOf,
    agentPrincipalId: workerRun.agentPrincipalId,
    taskId: workerRun.taskId,
    workerRunId: workerRun.id,
    contract,
    preRejected,
    redactedValues,
    unstorableEscaped: storable.escaped,
  });

  return {
    result: {
      id: outcome.task.id,
      status: outcome.task.status,
      activityId: outcome.activityId,
      factIds: outcome.factIds,
      // Legacy 650: the refusals come back here, not through a later `get_task` — this call just
      // completed the Task and revoked the WorkerRun's Handle with it, so the Worker cannot read
      // them back. The same bounded entries `tasks.result` records.
      factsRejected: outcome.factsRejected.map(toWireFactRejection),
      proposedOperationsRejected: outcome.proposedOperationsRejected.map(toWireProposalRejection),
      evidenceDropped: [...outcome.evidenceDropped],
    },
    resourceType: 'task',
    resourceId: outcome.task.id,
  };
};

/** A refused `factsToAssert[]` entry on the wire (`ReportedFactRejectionWireSchema`), field by
 *  field — never spread, so a field added to the internal record never reaches the Worker
 *  unreviewed. */
function toWireFactRejection(rejection: RejectedResultFact) {
  return {
    index: rejection.index,
    linkType: rejection.linkType,
    reason: rejection.reason,
    ...(rejection.sourceType !== undefined ? { sourceType: rejection.sourceType } : {}),
    ...(rejection.targetType !== undefined ? { targetType: rejection.targetType } : {}),
    ...(rejection.expected !== undefined ? { expected: [...rejection.expected] } : {}),
    ...(rejection.declaredBetween !== undefined
      ? { declaredBetween: [...rejection.declaredBetween] }
      : {}),
    ...(rejection.detail !== undefined ? { detail: rejection.detail } : {}),
  };
}

/** A refused `proposedOperations[]` entry on the wire (`ReportedProposalRejectionWireSchema`). */
function toWireProposalRejection(rejection: RejectedResultProposal) {
  return {
    index: rejection.index,
    gatekeeperId: rejection.gatekeeperId,
    reason: rejection.reason,
    ...(rejection.problem !== undefined ? { problem: rejection.problem } : {}),
    ...(rejection.existingStatus !== undefined ? { existingStatus: rejection.existingStatus } : {}),
    ...(rejection.detail !== undefined ? { detail: rejection.detail } : {}),
  };
}

function toWireOperation(
  record: {
    readonly gatekeeperId: string;
    readonly name: string;
    readonly operation: unknown;
  },
  gateName: string,
) {
  return {
    gatekeeperId: record.gatekeeperId,
    gateName,
    name: record.name,
    // Legacy 420: its `description` as every read shows an Operation's (`shownObjectProperties`,
    // the rule the graph reads apply to the Operation Object) — this list is what an agent's gate
    // tools are described from.
    operation:
      record.operation !== null && typeof record.operation === 'object'
        ? shownObjectProperties('Operation', record.operation as Record<string, unknown>)
        : record.operation,
  };
}

/**
 * Legacy 144: the order `list_allowed_operations` lists Operations in is the order every consumer
 * names its gate tools in — `<gate>_<op>` goes to the first Operation that sanitizes to it, and a
 * later one with the same name falls back to `<gatekeeperId>_<op>` (platform-extension
 * `modes/gate-tools.ts` `gateToolName`, interfaces/mcp/tool-projection.ts). So the order rests on
 * what an edit never changes: the gate registered first (`listGatekeepers`, oldest first) keeps
 * the short name, and within one gate the Operation name decides. Operation `updated_at` (the
 * store's order) moved with every description edit or re-import, and `created_at` with every
 * published revision (a new row), so two gates sharing a name could swap tool names between one
 * session and the next.
 */
function inToolNamingOrder<T extends { readonly gatekeeperId: string; readonly name: string }>(
  gates: readonly { readonly gatekeeperId: string }[],
  records: readonly T[],
): T[] {
  const gateRank = new Map(gates.map((gate, index) => [gate.gatekeeperId, index]));
  const rank = (record: T) => gateRank.get(record.gatekeeperId) ?? gates.length;
  return [...records].sort(
    (a, b) => rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
}

/** `list_allowed_operations` (S2.9 deliverable B seam): the Operations the calling Handle may act
 *  on, one entry per `<gate>.<op>` — a pure description, never a grant of its own (see
 *  `packages/shared/src/capabilities.ts`'s registry entry doc comment). Two halves:
 *
 *   - **observe-class**: every published observe Operation of every Gatekeeper in this workspace
 *     that `observeRefusal` (application/gates/observe-access.ts — the predicate
 *     `observe_operation` / `request_action` enforce) accepts for the Handle's member: no Grant
 *     needed (decision D4 revoked 2026-09-27, "只读调用不需要授权"), but a gate the AgentPolicy cap
 *     or the member's own AgentProfile excludes, a gate outside the observation scope of the Task
 *     a calling Worker runs (S11 GO11), or an Operation on the platform deny list, is not
 *     listed. This is what makes an ungranted system visible to the entry agent, a Worker and an
 *     MCP client alike — without it enforcement would allow a call no tool exists for.
 *   - **execute-class**: only for a Handle that holds `request_action`, the one way an execute
 *     Operation is reached (worker mode, the MCP projection): the published execute Operations of
 *     the Gatekeepers in the Handle's own `resources.gatekeeper` (Grant-derived, attenuated per
 *     Worker) that the member can still act on now — narrowed to their current
 *     `effective.enabledGatekeepers` exactly as `request_action` narrows it (R-37 / D-20,
 *     application/gates/execute-access.ts) — minus the platform deny list
 *     (`operationPlatformStatus`). A Handle without `request_action` is listed none, even when its
 *     `resources.gatekeeper` names the gate — an entry or admin agent Handle (whose modes project
 *     observe tools only), or a Worker whose WorkerDefinition declares `gates` but no
 *     `request_action` (the least-privilege default, `defaultWorkerCapabilities`). Before, such a
 *     Worker was offered tools whose every call was a 403 (staging real-model run 2026-11-06, the
 *     admin agent's trial Worker) — the same kind of gap as the incident below.
 *
 *  Human callers (no Handle, `ctx?.scope` undefined) get an empty list — this describes a Handle.
 *
 * Production incident 2026-09-26: this is the tool list the pi extension projects at session
 * start, so an Operation the platform's connector deny list would refuse on the very next call must
 * not appear here either — it used to, offering a tool whose every call failed with
 * `operation_disabled`. One batched workspace-wide deny-list read, not one query per Operation. */
export const listAllowedOperationsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  _params,
  ctx,
) => {
  const allowed = await readAllowedOperations(client, workspaceId, ctx);
  return {
    result: { items: allowed.map(({ record, gateName }) => toWireOperation(record, gateName)) },
  };
};

/** The published Operations the calling Handle may call, in tool-naming order, each with its gate's
 *  display name — `list_allowed_operations`'s rule (its doc comment above). Legacy 968: `get_task`
 *  reads it too, to put the ObjectTypes these Operations read and write first in the Worker's
 *  vocabulary. `[]` for a caller with no Handle. */
export async function readAllowedOperations(
  client: PoolClient,
  workspaceId: string,
  ctx: Parameters<CapabilityHandler>[3],
): Promise<{ readonly record: OperationRecord; readonly gateName: string }[]> {
  const principalId = ctx?.principalId;
  if (!ctx?.scope || !principalId) return [];

  // Same rule as the MCP projection (interfaces/mcp/tool-projection.ts `wantsExecuteGates`).
  const executeGatekeepers = new Set(
    ctx.scope.capabilities.includes('request_action')
      ? (narrowScopeToExecutableGates(
          ctx.scope,
          await readExecuteAccess(client, workspaceId, principalId),
        ).resources.gatekeeper ?? [])
      : [],
  );
  const gates = await listGatekeepers(client, workspaceId);
  const records = inToolNamingOrder(
    gates,
    await listPublishedOperationsForGatekeepers(
      client,
      workspaceId,
      gates.map((gate) => gate.gatekeeperId),
    ),
  );
  const platformPolicies = await readGatekeeperPlatformPolicies(client, workspaceId);
  // S11 GO11: a Worker of a scoped Task is listed only the observe tools of the gates its Task names.
  const exclusions = await readHandleObserveExclusions(client, workspaceId, {
    principalId,
    sessionId: ctx.claims?.sid,
  });

  // One `getGatekeeper` per gate (not per Operation): its display name, and — the same lookup
  // `observe_operation` 404s on — whether the gate counts as enabled for `observeRefusal`.
  const gateRecords = new Map<string, GatekeeperRecord | null>();
  const operations: { readonly record: OperationRecord; readonly gateName: string }[] = [];
  for (const record of records) {
    let gatekeeper = gateRecords.get(record.gatekeeperId);
    if (gatekeeper === undefined) {
      gatekeeper = await getGatekeeper(client, workspaceId, record.gatekeeperId);
      gateRecords.set(record.gatekeeperId, gatekeeper);
    }
    const platformPolicy = platformPolicies.get(record.gatekeeperId);
    const mode = (record.operation as { mode?: string }).mode;
    const listed =
      mode === 'execute'
        ? executeGatekeepers.has(record.gatekeeperId) &&
          !operationPlatformStatus(platformPolicy, record.name).disabled
        : observeRefusal(exclusions, {
            gatekeeperId: record.gatekeeperId,
            gateEnabled: gatekeeper !== null,
            operationName: record.name,
            publishedMode: mode,
            platformPolicy,
          }) === undefined;
    if (!listed) continue;
    operations.push({ record, gateName: gatekeeper?.name ?? record.gatekeeperId });
  }
  return operations;
}
