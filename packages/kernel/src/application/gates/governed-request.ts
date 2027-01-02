import {
  type ActionTarget,
  type CapabilityScope,
  type Role,
  actionTargetOf,
  getCapability,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  readAgentPolicy,
  readAgentProfile,
  resolveAutoApproveLow,
} from '../../governance/agent-profile/index.js';
import {
  type ActionRequestDeciders,
  type ActionRequestRow,
  NO_OPERATION_DEFINITION,
  countDecidersOf,
  evaluateRequest,
  requestAction,
} from '../../governance/approval/index.js';
import {
  assertIssuingAuthorityHeld,
  hasActiveGrant,
  holdCallerHandle,
  listActiveGrantResourceScopes,
  roleMayUseCapability,
} from '../../governance/capability/index.js';
import {
  type GatekeeperRecord,
  type OperationRecord,
  getGatekeeper,
  getOperation,
  getPublishedOperation,
  hasDeprecatedOperation,
  mcpAutoApproveAllowed,
  operationRecordDigest,
  operationRecordDigestOrNull,
  operationVisibleTo,
} from '../../governance/gatekeepers/index.js';
import { GATEKEEPER_RESOURCE_SCOPE_KEY } from '../../governance/policy/index.js';
import { redactedValuesIn } from '../../governance/redaction/index.js';
import { hasActiveSealHold } from '../eval-seal/index.js';
import {
  type ExecuteAccess,
  entryGatekeeperIds,
  narrowScopeToExecutableGates,
  readExecuteAccess,
} from './execute-access.js';
import {
  type GatekeeperPlatformPolicy,
  type OperationCutoff,
  operationPlatformStatus,
  platformTrustOf,
  readGatekeeperPlatformPolicy,
} from './store.js';

/**
 * application/gates/governed-request (GO19b-1, docs/procedure-steps-in-goals-design-2026-12-22.md
 * §9.2): the one way an ActionRequest is raised. Everything between "someone names a gate, an
 * Operation and its params" and the row `requestAction` writes is decided here — whether the role
 * may reach a gate, which gates the requester may act on now, whether the gate is registered and
 * the Operation enabled and published, whether it may auto-approve, what instance it acts on — so
 * no caller decides any of it a second time. `request_action` (application/gateway/
 * request-action-handler.ts) raises its requests through it, and so does a goal's operation step (`application/goal/advance.ts`).
 *
 * **What a caller gives** is who asks and how ({@link GovernedRequestOrigin}), the gate, the
 * Operation's name and its params. Never a scope it computed, a blast radius or a digest to store.
 *
 *   - `human`: a person on the console. Their gate Grants, read now; an owner covers every gate
 *     (§5.8 / I14). The My Agent exclusions and the AgentPolicy cap configure the person's agent,
 *     not the person, so they do not narrow this.
 *   - `handle`: a Worker (or an MCP client) on a Handle. The Handle's own scope, narrowed to the
 *     gates the member it acts for may act on now (R-37 / D-20, `execute-access.ts`).
 *   - `platform`: the platform itself, for a goal step the requester confirmed — no Handle, no
 *     Principal of its own. The gates the requester's entry agent would hold now
 *     (`entryGatekeeperIds`: for an owner too, their Grants), as a step run by a Worker is given
 *     (application/task/step-attempt.ts). It names the definition the requester confirmed, and a
 *     request is made only when the published one is still that: the digest is compared with the
 *     very row the request is written from. And it makes none of params that hold `[redacted]`, the
 *     mark a scrub leaves where a credential stood: a step may take its params from what an earlier
 *     one reported, and a gate would write the mark as if it were the value. Nor for a requester
 *     whose agents the evaluation seal pauses (`hasActiveSealHold`): a Handle's call is refused
 *     before it gets here (`dispatch.ts`), a step the platform starts holds none. Such a pause opens
 *     under a lock of its own, not the authority locks below, so one that opens while a request is
 *     being raised stops the next one, not this.
 *
 * **What a platform caller checks itself**, before it calls and under the locks below: that the
 * requester may start work now (`requesterStartAuthority`: not disabled, a role that does); that the
 * goal is running and not read-only; and that the step is an operation step of a goal of this very
 * requester, about to start the attempt it names — its StepRun and GoalRun rows locked. A disable
 * revokes a Handle (`holdCallerHandle`), a Handle's scope carries the read-only rule and its Task the
 * step; here only the caller knows them. All but the first the database holds as well, whoever calls
 * (`action_requests_platform_guard`, governance/0052): what a caller forgets raises an error, not a
 * request.
 *
 * **What it answers** is the request — new, or the one this call replays — or a
 * {@link GovernedRequestRefusal}: nothing was requested. Each caller turns a refusal into its own
 * answer (an HTTP error; a paused goal). A Handle or a person asking for a gate outside their scope
 * is no refusal here: the request is recorded, `denied` (I7).
 *
 * **Locks.** For `handle` and `platform` the caller has taken the requester's authority locks
 * (`lockIssuingAuthority`) before it locked or wrote any row, and this function refuses to run
 * without them: it runs after row locks (a goal step's), where taking them would turn the
 * repository's lock order around, and without them a requester disabled between the reads here and
 * the write would still get their request — nothing asks again before it is executed. A person's own
 * call holds no Handle to revoke and takes none, as before.
 */

/** A Worker's request: which run it belongs to, and the goal step or the chain that run works for. */
export interface GovernedRequestWorker {
  readonly workerRunId: string;
  /** The goal step the run's Task executes; the caller holds it open (`lockGoalStepForNewWork`). */
  readonly stepRunId?: string;
  readonly continuation?: {
    readonly taskId: string;
    readonly earlierWorkerRunIds: readonly string[];
  };
}

export type GovernedRequestOrigin =
  | { readonly kind: 'human'; readonly idempotencyKey: string }
  | {
      readonly kind: 'handle';
      readonly idempotencyKey: string;
      readonly scope: CapabilityScope;
      /** The session and Handle the call was made with, held until the request commits. */
      readonly sessionId: string;
      readonly jti: string;
      readonly worker?: GovernedRequestWorker;
    }
  | {
      readonly kind: 'platform';
      readonly stepRunId: string;
      /** The attempt of the step the request is made for — the one about to start. */
      readonly stepAttempt: number;
      /** The digest of the definition the plan was confirmed with. */
      readonly operationDigest: string;
    };

/** What of an origin the checks go by. */
type JudgedOrigin =
  | Exclude<GovernedRequestOrigin, { readonly kind: 'platform' }>
  | Pick<Extract<GovernedRequestOrigin, { readonly kind: 'platform' }>, 'kind' | 'operationDigest'>;

export interface GovernedRequestInput {
  readonly origin: GovernedRequestOrigin;
  /** The Principal the request is made for. */
  readonly onBehalfOf: string;
  readonly gatekeeperId: string;
  readonly operationName: string;
  readonly params: Record<string, unknown>;
}

/** Why nothing was requested. */
export type GovernedRequestRefusal =
  | { readonly reason: 'role'; readonly role: Role }
  /** The evaluation seal pauses whatever acts for the step's requester. */
  | { readonly reason: 'agents_paused' }
  /** A person without a Grant for the gate, or a step's requester who may no longer act on it. */
  | { readonly reason: 'gate_not_granted' }
  | { readonly reason: 'gate_not_enabled' }
  | {
      readonly reason: 'disabled_by_platform';
      readonly connector: string;
      readonly cutoff: Exclude<OperationCutoff, 'gatekeeper_detached'>;
    }
  /** C-011: the workspace's owner detached the gate. */
  | { readonly reason: 'gatekeeper_detached' }
  | { readonly reason: 'unknown_operation'; readonly operationStatus: 'none' | 'deprecated' }
  /** An observe-class Operation is read, never requested. */
  | { readonly reason: 'not_execute_class' }
  /** The published definition — or the one of the request this call would be given back — is not the
   *  one the step was confirmed with. */
  | { readonly reason: 'definition_changed' }
  /** A step's params hold the mark a scrub leaves (`[redacted]`), here — never a value. */
  | {
      readonly reason: 'redacted_params';
      readonly count: number;
      /** Dot paths within the params, the first 20. */
      readonly paths: readonly string[];
    };

export type GovernedRequestResult =
  | {
      readonly kind: 'requested';
      readonly actionRequest: ActionRequestRow;
      readonly gatekeeper: GatekeeperRecord;
      /** Whether a caller that can wait does, for the decision (`await_decision`). */
      readonly awaitDecision: boolean;
    }
  | { readonly kind: 'refused'; readonly refusal: GovernedRequestRefusal };

const ACTOR_RUNTIMES = { human: 'human', handle: 'pi', platform: 'platform' } as const;

const refused = (refusal: GovernedRequestRefusal): GovernedRequestResult => ({
  kind: 'refused',
  refusal,
});

/** The role of `principalId` now. A caller's Principal always exists, so none is an error. */
export async function principalRoleOf(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<Role> {
  const result = await client.query<{ role: Role }>(
    'select role from principals where workspace_id = $1 and id = $2',
    [workspaceId, principalId],
  );
  const role = result.rows[0]?.role;
  if (!role) {
    throw new Error(
      `request_action/observe_operation: principal ${principalId} not found in workspace ${workspaceId}`,
    );
  }
  return role;
}

/** A request as it would be written: on which gate, under which scope, and what the Operation called
 *  decides of it. */
interface JudgedRequest {
  readonly gatekeeper: GatekeeperRecord;
  readonly requesterScope: CapabilityScope;
  readonly principalAutoApproveLowEnabled: boolean;
  readonly classified: ClassifiedOperation;
}

/** Everything that decides whether the request `input` describes is made, and as what — see the
 *  module comment. Only reads, and takes no lock. */
async function judgeRequest(
  client: PoolClient,
  workspaceId: string,
  input: Omit<GovernedRequestInput, 'origin'> & { readonly origin: JudgedOrigin },
): Promise<JudgedRequest | { readonly refusal: GovernedRequestRefusal }> {
  const { origin, onBehalfOf, gatekeeperId, operationName, params } = input;
  const refused = (refusal: GovernedRequestRefusal) => ({ refusal });

  // R-35: whoever asks, the role of the member asked for, read now — an `auditor` never reaches a
  // Gatekeeper, granted or not.
  const role = await principalRoleOf(client, workspaceId, onBehalfOf);
  if (!roleMayUseCapability(role, getCapability('request_action'))) {
    return refused({ reason: 'role', role });
  }
  if (origin.kind === 'platform' && (await hasActiveSealHold(client, workspaceId, onBehalfOf))) {
    return refused({ reason: 'agents_paused' });
  }
  // Before the Gatekeeper lookup: a person without a Grant learns nothing about which gate ids
  // exist from a difference between the two refusals.
  if (
    origin.kind === 'human' &&
    !(await personMayActOn(client, workspaceId, onBehalfOf, role, gatekeeperId))
  ) {
    return refused({ reason: 'gate_not_granted' });
  }

  const gatekeeper = await getGatekeeper(client, workspaceId, gatekeeperId);
  if (!gatekeeper) return refused({ reason: 'gate_not_enabled' });
  // P-B1 (design §6.3): a connector-disabled Operation is refused per call, whatever Handle or
  // catalog view the caller holds; the platform link also carries the MCP trust read below.
  const platformPolicy = await readGatekeeperPlatformPolicy(client, workspaceId, gatekeeperId);
  const platform = operationPlatformStatus(platformPolicy, operationName);
  if (platform.reason === 'gatekeeper_detached') return refused({ reason: platform.reason });
  if (platform.disabled) {
    return refused({
      reason: 'disabled_by_platform',
      connector: platform.connector ?? '',
      cutoff: platform.reason ?? 'connector_deny_list',
    });
  }

  const published = await getPublishedOperation(client, workspaceId, gatekeeperId, operationName);
  if (published?.operation.mode === 'observe') return refused({ reason: 'not_execute_class' });

  const requesterScope = await requesterScopeOf(
    client,
    workspaceId,
    origin,
    onBehalfOf,
    role,
    gatekeeperId,
  );
  const covered = (requesterScope.resources[GATEKEEPER_RESOURCE_SCOPE_KEY] ?? []).includes(
    gatekeeperId,
  );
  if (origin.kind === 'platform' && !covered) return refused({ reason: 'gate_not_granted' });

  // S3.13 / R-21 (decision D-16): `onBehalfOf`'s resolved `effective.autoApproveLow` — the same
  // predicate the "当前生效" read model shows. The workspace AgentPolicy's `allowMemberAutoApproveLow:
  // false` narrows every requester, the principal's own AgentProfile `false` narrows further; `null`
  // / `true` follow the policy. A no-op for an unclassified Operation, always `medium`.
  const principalAutoApproveLowEnabled = resolveAutoApproveLow(
    await readAgentProfile(client, workspaceId, onBehalfOf),
    await readAgentPolicy(client, workspaceId),
  );

  let classified: ClassifiedOperation;
  if (published) {
    if (origin.kind === 'platform') {
      // One nobody can read is none a person confirmed.
      if (operationRecordDigestOrNull(published) !== origin.operationDigest) {
        return refused({ reason: 'definition_changed' });
      }
      const redacted = redactedValuesIn(params);
      if (redacted.count > 0) return refused({ reason: 'redacted_params', ...redacted });
    }
    classified = classifyPublished(gatekeeper, platformPolicy, published, params);
  } else {
    // I17: a draft Operation is unclassified — always decided by a person, never auto-executed.
    // Legacy K: the definition it is requested against is its current draft; the gate then runs it
    // after approval only if it still runs that definition. A goal step names a published one.
    const draft =
      origin.kind === 'platform'
        ? null
        : await visibleDraft(client, workspaceId, gatekeeperId, operationName, onBehalfOf, role);
    // Legacy 232: with no draft the workspace holds no definition, and a request against none can
    // never execute (`approvedOperationDigest`, application/gateway/action-executor.ts) — refused
    // here rather than queued for approval under a caller-chosen name. Only for a gate inside the
    // requester's scope: outside it the request is still recorded as `denied` below (I7, P2-1), so
    // this refusal cannot tell a caller which names exist on a gate it may not act on.
    if (draft === null && covered) {
      // Review #493 on #593 (P3): one query, whatever the draft lookup found — a draft the caller
      // may not see, a deprecated identity and no row at all take the same path, so their timing
      // does not tell them apart either.
      const deprecated = await hasDeprecatedOperation(
        client,
        workspaceId,
        gatekeeperId,
        operationName,
      );
      return refused({
        reason: 'unknown_operation',
        operationStatus: deprecated ? 'deprecated' : 'none',
      });
    }
    classified = {
      operationDigest: draft !== null ? operationRecordDigest(draft) : NO_OPERATION_DEFINITION,
      target: null,
      blastRadius: 'medium',
      autoApprovable: false,
      mcpTrustBlocked: undefined,
      awaitDecision: true,
    };
  }

  return { gatekeeper, requesterScope, principalAutoApproveLowEnabled, classified };
}

/** Raises one governed request — see the module comment. Runs in the caller's transaction and calls
 *  no gate; whatever follows the request (its execution, its approval card) is the caller's. */
export async function raiseGovernedRequest(
  client: PoolClient,
  workspaceId: string,
  input: GovernedRequestInput,
): Promise<GovernedRequestResult> {
  const { origin, onBehalfOf, gatekeeperId, operationName, params } = input;
  if (origin.kind !== 'human') await assertIssuingAuthorityHeld(client, workspaceId, onBehalfOf);
  const judged = await judgeRequest(client, workspaceId, input);
  if ('refusal' in judged) return refused(judged.refusal);
  const { gatekeeper, requesterScope, principalAutoApproveLowEnabled, classified } = judged;

  // #1746 review: a Handle caller's request is written only while the Handle it was made with is
  // live, and a revocation that comes after it waits for it (`holdCallerHandle`). A crash retry
  // decides whether to run the Worker again from the requests its run tree made, in the transaction
  // that revoked that tree (application/task/lifecycle.ts, legacy 1064): without the hold, a request
  // authenticated before the revocation could commit after that decision. Last of the locks
  // (governance/capability/handles.ts): the authority locks, the StepRun, then these.
  if (origin.kind === 'handle') {
    await holdCallerHandle(client, workspaceId, origin.sessionId, origin.jti);
  }
  const worker = origin.kind === 'handle' ? origin.worker : undefined;
  const stepRunId = origin.kind === 'platform' ? origin.stepRunId : worker?.stepRunId;
  const actionRequest = await requestAction(client, workspaceId, {
    gatekeeperId,
    actionKind: operationName,
    // Every governed request snapshots the Gatekeeper it targets as its `resource_scope`: I14's
    // approve-time scope check (`decide.ts`'s `assertApproverScope`, `reads.ts`'s
    // `approverHasScope`) and the `list_pending` / holder-routing reads narrow by gate, not only by
    // `action_kind`, the Operation's own name, which may exist on several Gatekeepers.
    resourceScope: gatekeeperId,
    blastRadius: classified.blastRadius,
    operationAutoApprovable: classified.autoApprovable,
    mcpTrustBlocked: classified.mcpTrustBlocked,
    awaitDecision: classified.awaitDecision,
    onBehalfOf,
    actorRuntime: ACTOR_RUNTIMES[origin.kind],
    requesterScope,
    params,
    // A goal step's request carries the step's identity instead (`requestAction`, I-G4).
    ...(origin.kind === 'platform' ? {} : { idempotencyKey: origin.idempotencyKey }),
    parentWorkerRunId: worker?.workerRunId,
    ...(stepRunId !== undefined ? { stepRunId } : {}),
    ...(origin.kind === 'platform' ? { stepAttempt: origin.stepAttempt } : {}),
    ...(worker?.continuation ? { continuation: worker.continuation } : {}),
    principalAutoApproveLowEnabled,
    operationDigest: classified.operationDigest,
    target: classified.target,
  });
  // I-G13 of a request given back (I-G4): the definition it was made against was compared when it
  // was made. An entry pinned to another definition is another step, so these never differ — but that
  // is the plan's rule, and this function gives nobody a request it has not compared.
  if (origin.kind === 'platform' && actionRequest.operationDigest !== origin.operationDigest) {
    return refused({ reason: 'definition_changed' });
  }
  return {
    kind: 'requested',
    actionRequest,
    gatekeeper,
    awaitDecision: classified.awaitDecision,
  };
}

/** What the platform would come to, were it to ask for an operation step's action now. */
export type OperationRequestForecast =
  /** It would not ask, and the goal would pause there. */
  | { readonly kind: 'refused'; readonly refusal: GovernedRequestRefusal }
  /** It would, and nobody would be asked about it. */
  | { readonly kind: 'unasked' }
  /** It would, and a person would have to approve it — so many could. */
  | { readonly kind: 'needs_approval'; readonly deciders: ActionRequestDeciders };

/**
 * GO19b: what {@link raiseGovernedRequest} would do with a request of the platform for
 * `onBehalfOf`, by the same checks, before there is one — for the hints of a plan and the card of a
 * checkpoint. A forecast and no promise: grants, rules and definitions change until the step is
 * reached, and the request itself is judged then. `params` may lack what is not known yet; a value
 * put in later can only add an approval, never lift one.
 */
export async function foreseeOperationRequest(
  client: PoolClient,
  workspaceId: string,
  input: Omit<GovernedRequestInput, 'origin'> & { readonly operationDigest: string },
): Promise<OperationRequestForecast> {
  const { operationDigest, ...request } = input;
  const judged = await judgeRequest(client, workspaceId, {
    ...request,
    origin: { kind: 'platform', operationDigest },
  });
  if ('refusal' in judged) return { kind: 'refused', refusal: judged.refusal };
  const { classified, requesterScope, principalAutoApproveLowEnabled } = judged;
  const { decision, requesterCanApprove } = await evaluateRequest(client, workspaceId, {
    gatekeeperId: input.gatekeeperId,
    actionKind: input.operationName,
    blastRadius: classified.blastRadius,
    operationAutoApprovable: classified.autoApprovable,
    mcpTrustBlocked: classified.mcpTrustBlocked,
    params: input.params,
    operationDigest: classified.operationDigest,
    requesterScope,
    principalAutoApproveLowEnabled,
  });
  if (decision === 'allow') return { kind: 'unasked' };
  // The one thing a policy denies, and `judgeRequest` has refused it already.
  if (decision === 'deny') return { kind: 'refused', refusal: { reason: 'gate_not_granted' } };
  return {
    kind: 'needs_approval',
    deciders: await countDecidersOf(client, workspaceId, {
      actionKind: input.operationName,
      resourceScope: input.gatekeeperId,
      onBehalfOf: input.onBehalfOf,
      requesterCanApprove,
    }),
  };
}

/** What of the Operation decides how its request is resolved and what it may run. */
interface ClassifiedOperation {
  /** Legacy K: the definition the request is made against, stored on the row for the executor. */
  readonly operationDigest: string;
  /** S11 GO12: the one instance the call acts on, from the published Operation's declaration and
   *  the params; `null` — the whole Gatekeeper — for an unpublished Operation (I17: a declaration
   *  nobody reviewed never narrows the order), one that declares none, or a call whose declared
   *  params are missing or not of their schema's type (I-Q3). */
  readonly target: ActionTarget | null;
  readonly blastRadius: 'low' | 'medium' | 'high';
  readonly autoApprovable: boolean;
  readonly mcpTrustBlocked: boolean | undefined;
  readonly awaitDecision: boolean;
}

function classifyPublished(
  gatekeeper: GatekeeperRecord,
  platformPolicy: GatekeeperPlatformPolicy | null,
  published: OperationRecord,
  params: Record<string, unknown>,
): ClassifiedOperation {
  const { operation } = published;
  // P-B1 决定 ② (cloudflare-os `classifyTool`): an execute-class MCP tool auto-approves only when the
  // linked platform instance is `vetted` ∧ `!destructiveHint` ∧ `idempotentHint`, read now — a BYO
  // MCP endpoint (no link) never does. Non-MCP gates keep I8's double signal untouched.
  const mcpTrustBlocked =
    gatekeeper.transportKind === 'mcp' &&
    !mcpAutoApproveAllowed({
      trust: platformTrustOf(platformPolicy),
      destructiveHint: operation.destructive_hint,
      idempotentHint: operation.idempotent_hint,
    });
  return {
    operationDigest: operationRecordDigest(published),
    target: actionTargetOf(operation, params),
    blastRadius: operation.blast_radius,
    autoApprovable: operation.auto_approvable && !mcpTrustBlocked,
    mcpTrustBlocked,
    awaitDecision: operation.await_decision,
  };
}

/** Review #493 M1: only a draft the requester may see counts (D-26 — its proposer, or the owner / a
 *  builder; for a Handle, the member it acts for). Anyone else's draft answers exactly what no draft
 *  would, so the refusal cannot tell an agent which names other people have drafted (I17). */
async function visibleDraft(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
  operationName: string,
  principalId: string,
  role: Role,
): Promise<OperationRecord | null> {
  const current = await getOperation(client, workspaceId, gatekeeperId, operationName);
  return current?.status === 'draft' && operationVisibleTo({ principalId, role }, current)
    ? current
    : null;
}

/** The authorization of a **person** acting on a gate (review job 652a4abc lane3 P1-5): an active
 *  `gatekeeper` Grant for it, or the workspace owner, who holds every scope (§5.8 / I14). */
async function personMayActOn(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  role: Role,
  gatekeeperId: string,
): Promise<boolean> {
  if (role === 'owner') return true;
  return hasActiveGrant(client, workspaceId, {
    principalId,
    resourceType: GATEKEEPER_RESOURCE_SCOPE_KEY,
    resourceId: gatekeeperId,
  });
}

/** The scope the policy engine checks the gate against (`GATEKEEPER_RESOURCE_SCOPE_KEY`,
 *  governance/policy/engine.ts) — what each origin holds now; see the module comment. */
async function requesterScopeOf(
  client: PoolClient,
  workspaceId: string,
  origin: JudgedOrigin,
  onBehalfOf: string,
  role: Role,
  gatekeeperId: string,
): Promise<CapabilityScope> {
  if (origin.kind === 'human') {
    if (role === 'owner') {
      return { capabilities: [], resources: { gatekeeper: [gatekeeperId] } };
    }
    const granted = await listActiveGrantResourceScopes(client, workspaceId, {
      principalId: onBehalfOf,
      resourceType: GATEKEEPER_RESOURCE_SCOPE_KEY,
    });
    // `gatekeeperId` is added by name: `personMayActOn` may have accepted a wildcard Grant
    // (`resourceScope` unset), which the list above cannot represent as an id.
    return {
      capabilities: [],
      resources: { gatekeeper: [...new Set([...granted, gatekeeperId])] },
    };
  }
  const access = await readExecuteAccess(client, workspaceId, onBehalfOf);
  // R-37 / D-20: a Handle's gates were fixed when it was minted. A gate dropped since falls outside
  // the scope, so `evaluate()` records a `deny` ActionRequest and the caller gets 403.
  return narrowScopeToExecutableGates(
    origin.kind === 'handle' ? origin.scope : platformScope(access),
    access,
  );
}

function platformScope(access: ExecuteAccess): CapabilityScope {
  return { capabilities: [], resources: { gatekeeper: [...entryGatekeeperIds(access)] } };
}
