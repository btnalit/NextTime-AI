import { roleSatisfiesMinRole } from '../../governance/capability/index.js';
import { hasActiveSealHold } from '../eval-seal/index.js';
import type { GateHealth } from '../gates/index.js';
import { assertPrincipalExists } from './agent-profile-handlers.js';
import { listActiveHumanOwners } from './auth.js';
import { ForbiddenError } from './authorize.js';
import type { CapabilityHandler } from './capability-handler.js';
import { computeCapabilityReachability } from './capability-reachability.js';
import { planGateHealths, probeGateHealths } from './gate-health-probes.js';

/**
 * application/gateway/execution-readiness-handler: `execution_readiness` (S8 W1-C, F6;
 * ui-audit-2026-09-23 J1/O1/J2 — "让入口 agent 能执行" needs gate-enablement + grant + published
 * `kind=worker` WorkerDefinition to all show up in one place, and none of the three today do).
 *
 * **Invariant this handler exists to guarantee**: `workers[].delegable` (and each Worker's
 * `reachableGateCount`) must never disagree with what a real `invoke_worker` call would do. It achieves this by calling the exact
 * same functions the enforcement path calls, not a re-derived approximation:
 *
 *   - The entry Handle's own gate scope — `application/host-bridge/agent-host-runtime.ts`'s
 *     `ensureEntryHandle` computes it from `listActiveGrantResourceScopes` (via
 *     `resolveAvailableResources`, reused verbatim below — that function's own doc comment) then
 *     narrows by `resolveEffectiveAgentProfile`'s `effective.enabledGatekeepers`, then wraps the
 *     result in `entryScope({role})`. This handler reproduces that exact sequence (never
 *     `'unconstrained'` — an entry agent's own delegation authority is always the Grant-derived
 *     scope, never the separate human-channel owner bypass `application/task/handle-mint.ts`'s
 *     `resolveParentAuthority` grants a *direct* owner call, which is not what "this member's
 *     entry agent" means) to get the same `CapabilityScope` `ensureEntryHandle` would mint right
 *     now.
 *   - Per-WorkerDefinition delegability — `application/task/handle-mint.ts`'s
 *     `computeChildHandleScope`, the same dry run `application/task/service.ts`'s `findWorkers`
 *     already uses for `find_workers`' own "would this caller actually be able to invoke it"
 *     filter, called here exactly as `findWorkers` calls it (same `declaredCapabilities`/
 *     `declaredGates` defaulting, `defaultWorkerCapabilities`). `delegable` is simply whether that
 *     call throws `InvokeWorkerAttenuationError`.
 *
 * `ready` is stricter than "some Worker is delegable": it also needs that Worker's child scope — the
 * same `computeChildHandleScope` result — to contain at least one Gatekeeper. A Worker with no
 * execute-class need has every declared-but-ungranted gate silently dropped rather than refused
 * (handle-mint.ts's own comment), so "delegable" alone would read as ready while the delegated
 * Worker reaches no system at all; "让入口 agent 能执行" is about reaching a system.
 *
 * `blockedBy`'s per-gate detail is presentational, not a second authorization decision: once
 * `computeChildHandleScope` has already decided `delegable: false`, the specific gate ids named in
 * `blockedBy` are a plain set difference (`declaredGates` not in the resolved scope) — describing
 * *why* the already-made decision came out that way, never re-deciding it.
 *
 * Console redesign M2 (2026-09-25): the computation now lives in `capability-reachability.ts`,
 * shared with `find_operations`' per-Operation annotation, and adds per-gate reachability
 * (`gates[].status` / `reason`: can the entry agent call it directly, only by delegating, or not
 * at all and why). `workers[].delegable` now also honours the member's AgentProfile exclusions,
 * which `invoke_worker` itself enforces — the invariant above was not quite true before.
 *
 * Legacy 675: a gate the platform suspended (`suspend_self_connection`) reads
 * `suspended_by_platform` — before, it read `disabled_by_platform`, whose copy points at the
 * connector deny list — and adds that code to `missing[]`.
 *
 * Legacy 253: with `includeGateHealth`, each gate the agent can reach (`direct` / `via_worker`)
 * carries `health` (`gate-health-probes.ts`, the values `get_agent_profile` gives): stored for a
 * catalog gate, probed after the transaction for any other. Before, a gate that was down still read `direct`
 * here with nothing else to say so. Health is reported beside the reachability, never folded into
 * it: `status`, `reason`, `missing` and `ready` say what the agent may reach (the enforcement
 * predicates), and a probe is a moment's answer that enforcement does not consult.
 *
 * Legacy 538 / 245: the result also says whether the evaluation seal pauses the agents acting for
 * the principal now (`agentsPaused`, the same live read `get_goal`'s `requesterAgentsPaused`
 * makes), and names the workspace's active human owners (`owners`), whom a member asks for what
 * only an owner does. The pause is told for one's own agents, and to a person who is an owner for
 * anyone's; an operator or a service account reading another member gets no `agentsPaused` (as
 * `list_eval_seal_holds` refuses them). The pause is reported beside the reachability as health is: `ready` keeps
 * describing what the configuration lets the entry agent reach, and the pause refuses every call
 * of one of its agents on top of it, until the owner releases it.
 */

interface ExecutionReadinessMissing {
  readonly code:
    | 'no_enabled_gate'
    | 'no_grant'
    | 'no_published_worker'
    | 'no_worker_gate'
    | 'excluded_by_policy'
    | 'excluded_by_profile'
    /** Production incident 2026-09-26: every published Operation on this gate is disabled by the
     *  platform's connector deny list — fixed on 平台 · 集成 by a platform admin, not by an owner or
     *  the member. See `capability-reachability.ts`'s own `UnreachableReason` doc comment. */
    | 'disabled_by_platform'
    /** Legacy K: the gate refuses calls to some published Operation on it — it runs another
     *  definition (`gates[].definitionMismatch` says which and whose step it is). */
    | 'definition_mismatch'
    /** Legacy 675: the platform suspended this gate the workspace connected itself — nothing in
     *  the workspace lifts it. */
    | 'suspended_by_platform'
    /** C-011: a published Worker needs this gate and the workspace's owner detached it. */
    | 'detached';
  readonly gateId?: string;
  readonly workerDefinitionId?: string;
}

export const executionReadinessHandler: CapabilityHandler = async (
  client,
  workspaceId,
  rawParams,
  ctx,
) => {
  if (!ctx?.principal) {
    throw new Error(
      'execution_readiness: no resolved human principal in context (this capability is channel:"human"-only)',
    );
  }
  const caller = ctx.principal;

  const { principalId, includeGateHealth } = rawParams as {
    principalId?: string;
    includeGateHealth?: boolean;
  };
  const target = principalId ?? caller.id;

  if (target !== caller.id && !roleSatisfiesMinRole(caller.role, 'operator')) {
    throw new ForbiddenError(
      "execution_readiness: only an operator or owner may read another principal's execution readiness",
    );
  }
  await assertPrincipalExists(client, workspaceId, target);

  // One shared computation with `find_operations` (capability-reachability.ts's own doc comment).
  const reach = await computeCapabilityReachability(client, workspaceId, target);

  const missingByKey = new Map<string, ExecutionReadinessMissing>();
  const addMissing = (item: ExecutionReadinessMissing) => {
    const key = `${item.code}:${item.gateId ?? ''}:${item.workerDefinitionId ?? ''}`;
    if (!missingByKey.has(key)) missingByKey.set(key, item);
  };

  const gates = reach.gates.map((gate) => ({
    gateId: gate.gateId,
    name: gate.name,
    granted: gate.granted,
    publishedOperationCount: gate.observeOperationCount + gate.executeOperationCount,
    observeOperationCount: gate.observeOperationCount,
    executeOperationCount: gate.executeOperationCount,
    disabledOperations: [...gate.disabledOperations],
    definitionMismatch: gate.definitionMismatch.map((entry) => ({ ...entry })),
    excludedByPolicy: gate.excludedByPolicy,
    excludedByProfile: gate.excludedByProfile,
    inEntryScope: gate.inEntryScope,
    workerDefinitionIds: [...gate.workerDefinitionIds],
    status: gate.status,
    ...(gate.reason !== undefined ? { reason: gate.reason } : {}),
  }));
  for (const gate of reach.gates) {
    if (gate.detached) continue;
    if (gate.excludedByProfile) addMissing({ code: 'excluded_by_profile', gateId: gate.gateId });
    if (gate.reason === 'disabled_by_platform') {
      addMissing({ code: 'disabled_by_platform', gateId: gate.gateId });
    }
    if (gate.reason === 'suspended_by_platform') {
      addMissing({ code: 'suspended_by_platform', gateId: gate.gateId });
    }
    // Any refused Operation is worth naming, not only a gate with nothing left: unlike the deny
    // list, nobody chose it.
    if (gate.definitionMismatch.length > 0) {
      addMissing({ code: 'definition_mismatch', gateId: gate.gateId });
    }
  }

  const entryGateSet = new Set(reach.entryGatekeeperIds);
  const gateById = new Map(reach.gates.map((gate) => [gate.gateId, gate]));
  // Why a declared gate is outside the entry scope: never granted, or granted but left out by the
  // workspace policy cap / the member's own AgentProfile — three different fixes.
  const gateGap = (gateId: string): ExecutionReadinessMissing['code'] => {
    const gate = gateById.get(gateId);
    // C-011: no Grant helps while it is detached (and detaching revoked them).
    if (gate?.detached) return 'detached';
    if (!gate?.granted) return 'no_grant';
    return gate.excludedByPolicy ? 'excluded_by_policy' : 'excluded_by_profile';
  };
  const workers = reach.workers.map((worker) => {
    const blockedBy: ExecutionReadinessMissing[] = [];
    if (worker.excludedByProfile) {
      blockedBy.push({ code: 'excluded_by_profile', workerDefinitionId: worker.definitionId });
    }
    if (worker.attenuationDenied) {
      const missingGates = worker.declaredGates.filter((gateId) => !entryGateSet.has(gateId));
      if (missingGates.length > 0) {
        for (const gateId of missingGates) {
          const code = gateGap(gateId);
          blockedBy.push({ code, gateId, workerDefinitionId: worker.definitionId });
          addMissing({ code, gateId });
        }
      } else {
        // The definition itself declares an execute-class need (e.g. `request_action`) that this
        // principal's scope structurally cannot satisfy at all (no gate grant of any kind —
        // `delegatedRequestAction` false, `application/task/handle-mint.ts`'s own doc comment) —
        // not tied to one specific gate.
        blockedBy.push({ code: 'no_grant', workerDefinitionId: worker.definitionId });
        addMissing({ code: 'no_grant' });
      }
    } else {
      // Delegable (or only profile-excluded), but declared gates the principal holds no grant for
      // are silently dropped from the child scope — each is still a gap worth naming.
      for (const gateId of worker.declaredGates) {
        if (!entryGateSet.has(gateId)) addMissing({ code: gateGap(gateId), gateId });
      }
    }
    return {
      definitionId: worker.definitionId,
      version: worker.version,
      ...(worker.name !== undefined ? { name: worker.name } : {}),
      delegable: worker.delegable,
      reachableGateCount: worker.childGateIds.length,
      blockedBy,
    };
  });

  // C-011: a gate the owner detached is their decision, not a gap — it is named above only where a
  // published Worker needs it — and it is not a system this workspace has.
  const attachedGates = reach.gates.filter((gate) => !gate.detached);
  if (attachedGates.length === 0) addMissing({ code: 'no_enabled_gate' });
  // Gates exist but this principal holds a grant for none of them: a workspace-wide gap of its own.
  // The per-Worker loop above only reports `no_grant` for gates some published Worker declares, so
  // with no Worker (or none that declares a gate) "nothing is granted" would otherwise go unsaid
  // while `gates[].granted` is false everywhere. Skipped when a `no_grant` item is already present.
  if (
    attachedGates.length > 0 &&
    !attachedGates.some((gate) => gate.granted) &&
    ![...missingByKey.values()].some((item) => item.code === 'no_grant')
  ) {
    addMissing({ code: 'no_grant' });
  }
  if (reach.workers.length === 0) addMissing({ code: 'no_published_worker' });
  // Published Workers exist but none declares any gate: delegating reaches no system whatever is
  // granted — fixed in the Worker definition itself, not by a grant.
  if (
    reach.workers.length > 0 &&
    reach.workers.every((worker) => worker.declaredGates.length === 0)
  ) {
    addMissing({ code: 'no_worker_gate' });
  }

  const ready = workers.some((worker) => worker.delegable && worker.reachableGateCount > 0);

  const result = {
    principalId: target,
    ready,
    missing: [...missingByKey.values()],
    gates,
    workers,
    // Legacy 538: the seal's pause on the agents acting for `target` (application/eval-seal) —
    // before, its operator learnt of it only from a refusal; the configuration above is unchanged.
    // Only one's own, or anyone's to a person who is an owner, who places and lifts it (#501 on
    // #1567): an operator or a service account reading another member is left without it, as
    // `list_eval_seal_holds` refuses them.
    ...(target === caller.id || (caller.kind === 'human' && caller.role === 'owner')
      ? { agentsPaused: await hasActiveSealHold(client, workspaceId, target) }
      : {}),
    // Legacy 245: whom a member asks, by name — readable at this capability's member floor.
    owners: await listActiveHumanOwners(client, workspaceId),
  };
  const done = { resourceType: 'principal', resourceId: target } as const;
  if (includeGateHealth !== true) return { ...done, result };

  // Legacy 253: stored healths now; live probes only after this transaction has committed. Only
  // the gates the agent can reach (`direct` / `via_worker`) — health answers "would a call get
  // through now", and for any other gate `reason` already says why none does. A gate the platform
  // suspended reads `suspended_by_platform` here, and `planGateHealths` never asks about one.
  const { stored, probes } = await planGateHealths(
    client,
    workspaceId,
    reach.gates.filter((gate) => gate.status !== 'unreachable').map((gate) => gate.gateId),
  );
  const withStored = { ...result, gates: withGateHealths(gates, stored) };
  if (probes.length === 0) return { ...done, result: withStored };
  return {
    ...done,
    result: withStored,
    afterCommit: async () => ({
      ...withStored,
      gates: withGateHealths(withStored.gates, await probeGateHealths(probes)),
    }),
  };
};

/** `gates` with each listed gate's `health` set; a gate `healths` does not name is left as is. */
function withGateHealths<Gate extends { readonly gateId: string }>(
  gates: readonly Gate[],
  healths: ReadonlyMap<string, GateHealth>,
): (Gate & { readonly health?: GateHealth })[] {
  return gates.map((gate) => {
    const health = healths.get(gate.gateId);
    return health !== undefined ? { ...gate, health } : gate;
  });
}
