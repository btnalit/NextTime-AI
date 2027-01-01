import { z } from 'zod';
import { ObjectWireSchema } from './graph.js';
import { GateHealthWireSchema, GateOwnedParamWireSchema } from './platform.js';

/**
 * wire/readiness: `execution_readiness`'s result shape (S8 W1-C, docs/development-tasks.md §5e
 * decision F6; ui-audit-2026-09-23 J1/O1 — "让入口 agent 能执行" needs gate-enablement + grant +
 * published-Worker to all show up in one place). Mirrors
 * `application/gateway/execution-readiness-handler.ts`'s own projection.
 */

/** A machine code naming one concrete reason readiness (or one Worker's own delegability) is
 *  blocked — the console maps each code to a page/action, never rendered as text by the kernel
 *  itself (ui-audit S14 "内部术语外泄" — page routes are a console concern). `gateId` is present
 *  for `no_grant` (the specific Gatekeeper this principal has no active grant for);
 *  `workerDefinitionId` is present when the item is scoped to one WorkerDefinition rather than the
 *  whole workspace. Both absent for a workspace-wide gap (`no_enabled_gate`/`no_published_worker`
 *  with nothing more specific to point at). */
export const ExecutionReadinessMissingCodeSchema = z.enum([
  'no_enabled_gate',
  'no_grant',
  'no_published_worker',
  /** Published Workers exist but none declares any gate — delegating reaches no system. */
  'no_worker_gate',
  /** The member's own AgentProfile excludes it (a gate — granted or not, since observation needs
   *  no Grant — or a published Worker) — fixed on 我的智能体, not by an owner (console redesign M2). */
  'excluded_by_profile',
  /** A granted gate the workspace AgentPolicy's gate cap leaves out — fixed by an owner on 模型与配额. */
  'excluded_by_policy',
  /** Production incident 2026-09-26: every published Operation on this gate is disabled by the
   *  platform's connector deny list (平台 · 集成) — fixed by a platform admin, not by an owner or the
   *  member. */
  'disabled_by_platform',
  /** Legacy K (UX acceptance of #538): the gate refuses calls to some published Operation on this
   *  gate because it runs another definition than the published one — `gates[].definitionMismatch`
   *  says which and whose step it is. */
  'definition_mismatch',
  /** Legacy 675: a gate the workspace connected itself that a platform administrator suspended
   *  (`suspend_self_connection`, legacy 118) — every call to it is refused until it is resumed,
   *  and nothing in the workspace lifts it. `get_gatekeeper`'s `platformSuspension` says when and
   *  why. */
  'suspended_by_platform',
  /** C-011: a published Worker declares this gate and the workspace's owner detached it
   *  (`detach_gatekeeper`) — every call to it is refused until an owner reattaches it. */
  'detached',
]);
export type ExecutionReadinessMissingCode = z.infer<typeof ExecutionReadinessMissingCodeSchema>;

/** Console redesign M2 / M3: how this principal's entry agent can reach a gate or one Operation. */
export const GateReachabilityStatusSchema = z.enum(['direct', 'via_worker', 'unreachable']);
export type GateReachabilityStatus = z.infer<typeof GateReachabilityStatusSchema>;

/** The first unmet condition, in the order a person fixes them — except the two that cut the whole
 *  gate off, `detached` and then `suspended_by_platform`, which come first: nothing else on the
 *  list brings a call through while one of them holds. */
export const GateUnreachableReasonSchema = z.enum([
  /** C-011: the workspace's owner detached the gate (`detach_gatekeeper`). */
  'detached',
  /** Legacy 675: see `ExecutionReadinessMissingCodeSchema`'s own identical value above. */
  'suspended_by_platform',
  'no_published_operation',
  /** Production incident 2026-09-26: every published Operation on this gate is disabled by the
   *  platform's connector deny list (平台 · 集成) — see `ExecutionReadinessMissingCodeSchema`'s own
   *  identical value above. */
  'disabled_by_platform',
  /** Legacy K: the gate refuses every remaining published Operation on it — it runs another
   *  definition than the published one (`ExecutionReadinessGateWire.definitionMismatch`). */
  'definition_mismatch',
  'not_granted',
  'excluded_by_policy',
  'excluded_by_profile',
  'no_worker',
]);
export type GateUnreachableReason = z.infer<typeof GateUnreachableReasonSchema>;

/** Legacy K (`application/gates/definition-drift.ts`): whose step ends a definition mismatch —
 *  `platform_adoption`: a platform admin adopts the gate's new manifest (Integrations) first;
 *  `workspace_revision`: the workspace aligns the Operation and publishes the revision it opens. */
export const DefinitionAwaitingSchema = z.enum(['platform_adoption', 'workspace_revision']);
export type DefinitionAwaiting = z.infer<typeof DefinitionAwaitingSchema>;

export const DefinitionMismatchWireSchema = z
  .object({
    operation: z.string(),
    awaiting: DefinitionAwaitingSchema,
    /** UX acceptance of #573 P2: present when the definition the gate runs declares params only
     *  the gate sets (legacy J). A revision carrying it can never be published, so neither step
     *  above ends the refusal — the gate's maintainer has to drop them first. */
    gateOwnedParams: z.array(GateOwnedParamWireSchema).optional(),
    /** UX acceptance of #579 (legacy 297): `true` when the gate's held manifest no longer lists
     *  the Operation at all (`awaiting` is then `platform_adoption`). Adopting ends the mismatch
     *  but not the refusal — the adopted manifest drops it — so no surface promises the calls
     *  come back. Absent otherwise. */
    droppedByGate: z.literal(true).optional(),
  })
  .strict();
export type DefinitionMismatchWire = z.infer<typeof DefinitionMismatchWireSchema>;

export const ReachabilityWireSchema = z
  .object({
    status: GateReachabilityStatusSchema,
    reason: GateUnreachableReasonSchema.optional(),
  })
  .strict();
export type ReachabilityWire = z.infer<typeof ReachabilityWireSchema>;

/** `find_operations`' result item: the Operation Object plus, for an entry-agent caller, how that
 *  agent can reach it (absent for a Worker caller, whose own Handle is what counts there). */
export const FindOperationItemWireSchema = ObjectWireSchema.extend({
  reachability: ReachabilityWireSchema.optional(),
}).strict();
export type FindOperationItemWire = z.infer<typeof FindOperationItemWireSchema>;

export const ExecutionReadinessMissingWireSchema = z
  .object({
    code: ExecutionReadinessMissingCodeSchema,
    gateId: z.string().optional(),
    workerDefinitionId: z.string().optional(),
  })
  .strict();
export type ExecutionReadinessMissingWire = z.infer<typeof ExecutionReadinessMissingWireSchema>;

export const ExecutionReadinessGateWireSchema = z
  .object({
    gateId: z.string(),
    name: z.string(),
    /** Whether `principalId` holds an active CapabilityGrant covering this Gatekeeper
     *  (`resourceType:'gatekeeper'`, this id or a wildcard) — the same predicate
     *  `listActiveGrantResourceScopes` computes for the real entry-Handle gate scope
     *  (`application/host-bridge/agent-host-runtime.ts`'s `ensureEntryHandle`). */
    granted: z.boolean(),
    publishedOperationCount: z.number().int().nonnegative(),
    // Console redesign M2 (docs/console-redesign-plan-2026-09-25.md §3): per-gate reachability for
    // this principal's entry agent — `application/gateway/capability-reachability.ts`, the same
    // computation `find_operations` annotates its results with.
    observeOperationCount: z.number().int().nonnegative(),
    executeOperationCount: z.number().int().nonnegative(),
    /** Published Operation names on this gate the platform's connector deny list currently refuses
     *  (production incident 2026-09-26) — a subset of the counts above; non-empty even when `status`
     *  is not `disabled_by_platform` (some, not all, published Operations disabled). */
    disabledOperations: z.array(z.string()),
    /** Legacy K (UX acceptance of #538): published Operations on this gate the gate refuses
     *  because it runs another definition than the published one, each with whose step ends it —
     *  the same derivation the platform's held-manifest notice reads
     *  (`application/gates/definition-drift.ts`). Empty for a gate the workspace connected itself
     *  (the kernel has no record of what it runs). `status` is `definition_mismatch` only when no
     *  other published Operation is left. */
    definitionMismatch: z.array(DefinitionMismatchWireSchema),
    /** The workspace AgentPolicy's gate cap leaves it out — granted or not; blocks observation
     *  and execution alike. */
    excludedByPolicy: z.boolean(),
    /** The member's own AgentProfile excludes it — granted or not; blocks observation and
     *  execution alike. */
    excludedByProfile: z.boolean(),
    /** In the entry Handle's gate scope (Grants ∩ AgentProfile / policy) — execute authority a
     *  delegated Worker can carry. Not what makes observe Operations callable: since decision D4 was
     *  revoked (2026-09-27, "只读调用不需要授权") `status: 'direct'` means that, Grant or not. */
    inEntryScope: z.boolean(),
    /** Delegable Workers (not excluded by the profile) whose child scope carries this gate. */
    workerDefinitionIds: z.array(z.string()),
    /** `direct`: the entry agent calls it itself; `via_worker`: only by delegating;
     *  `unreachable`: `reason` names the first missing condition. */
    status: GateReachabilityStatusSchema,
    reason: GateUnreachableReasonSchema.optional(),
    /** Legacy 253: whether the gate answers right now — on `execution_readiness` called with
     *  `includeGateHealth: true` only, and only for a gate whose `status` is `direct` or
     *  `via_worker` (for any other, `reason` already says why no call goes through; a gate the
     *  platform suspended is never probed). The same two sources as
     *  `AvailableGatekeeperWire.health` (legacy 200): a gate enabled from the platform catalog
     *  gives its instance's stored health (`unknown` until it has announced); any other is probed
     *  live through its own health endpoint (3 s timeout, all gates at once, after the read's
     *  transaction has ended) — `ok`, `misconfigured`, `unreachable` or `unauthorized`. It changes neither
     *  `status`, `reason` nor `ready`: those say what the agent may reach; this says whether a
     *  call would get an answer now. */
    health: GateHealthWireSchema.optional(),
  })
  .strict();
export type ExecutionReadinessGateWire = z.infer<typeof ExecutionReadinessGateWireSchema>;

export const ExecutionReadinessWorkerWireSchema = z
  .object({
    definitionId: z.string(),
    version: z.number().int().positive(),
    name: z.string().optional(),
    /** Whether `invoke_worker` against this exact (definitionId, version) would currently succeed
     *  for `principalId`'s entry agent — computed by the same dry run `find_workers` already uses
     *  (`application/task/handle-mint.ts`'s `computeChildHandleScope`), never a separate guess. */
    delegable: z.boolean(),
    /** How many Gatekeepers the child Handle `invoke_worker` would mint right now actually carries
     *  (`computeChildHandleScope`'s own `resources.gatekeeper`) — declared gates this principal
     *  holds no grant for are dropped there, not refused, for a Worker with no execute-class need.
     *  `ready` requires some Worker that is both `delegable` and reaches at least one gate. */
    reachableGateCount: z.number().int().nonnegative(),
    /** Populated only when `delegable` is `false` — which of this WorkerDefinition's own declared
     *  gates block it (a set difference against the principal's granted gates, presentational —
     *  the accept/reject decision itself is `computeChildHandleScope`'s, not re-derived here). */
    blockedBy: z.array(ExecutionReadinessMissingWireSchema),
  })
  .strict();
export type ExecutionReadinessWorkerWire = z.infer<typeof ExecutionReadinessWorkerWireSchema>;

export const ExecutionReadinessWireSchema = z
  .object({
    principalId: z.string(),
    ready: z.boolean(),
    missing: z.array(ExecutionReadinessMissingWireSchema),
    gates: z.array(ExecutionReadinessGateWireSchema),
    workers: z.array(ExecutionReadinessWorkerWireSchema),
    /** Legacy 538: whether the evaluation seal pauses the agents acting for `principalId` now (an
     *  active pause, S10 E3-2c): every call of one of them is refused (`evaluation_probe_hold`)
     *  until the workspace owner releases it. Read live. `ready` and `workers[].delegable` still
     *  say what the configuration lets the entry agent reach; this is the pause on top of it.
     *  Given for the caller's own `principalId`, and to a person who is an owner for anyone's;
     *  left out when an operator or a service account reads another member's (#501 on #1567). */
    agentsPaused: z.boolean().optional(),
    /** Legacy 245: the workspace's active human owners, the people to ask for what only an owner
     *  does — each one's Principal id and the name they go by now (`null` when they have none),
     *  in the order they joined. The name only: never a role, a login or anything `list_principals`
     *  (operator) gates. */
    owners: z
      .array(z.object({ principalId: z.string(), displayName: z.string().nullable() }).strict())
      .optional(),
  })
  .strict();
export type ExecutionReadinessWire = z.infer<typeof ExecutionReadinessWireSchema>;

/**
 * wire/readiness (continued): `resolve_refs`'s result item (S8 W1-C, leftover 48 "无批量 Object
 * 读"; ui-audit S10/J8) — mirrors `application/gateway/resolve-refs-handler.ts`'s own projection.
 * Kept in this file alongside `ExecutionReadinessWire` rather than `wire/graph.ts`: both are S8
 * W1-C read-model additions with no pre-existing home, and `resolve_refs` spans more than the
 * graph group's own resources (Principal, WorkerDefinition, ActionRequest too).
 *
 * S8 W1-A6 (audit S10, kit `RefChip`'s own follow-up): `operation`/`task`/`chat`/`workspace` added
 * alongside the original five kinds — see `resolve-refs-handler.ts`'s own module doc comment for
 * each new kind's visibility rule.
 */
export const ResolvedRefKindSchema = z.enum([
  'object',
  'principal',
  'gatekeeper',
  'workerDefinition',
  'actionRequest',
  'operation',
  'task',
  'chat',
  'workspace',
]);
export type ResolvedRefKind = z.infer<typeof ResolvedRefKindSchema>;

export const ResolvedRefWireSchema = z
  .object({
    id: z.string(),
    kind: ResolvedRefKindSchema,
    name: z.string().optional(),
    typeName: z.string().optional(),
  })
  .strict();
export type ResolvedRefWire = z.infer<typeof ResolvedRefWireSchema>;

/**
 * wire/readiness (continued): `graph_freshness`'s result shape (S8 W4-A, ui-audit-2026-09-23 G1;
 * STATUS leftover 70/62; convergence-plan-2026-09-25.md §6 W4 "G1 图谱新鲜度告警"). One row per
 * `sources` owned by a `kind:'service'` Principal (a collector, an external runtime) in this
 * workspace — the same population `substrate/audit/invariant-checks.ts`'s `ops.collector_silent`
 * scans, but workspace-scoped (RLS) rather than the cross-workspace admin sweep that check runs on
 * a timer. A human-channel read model closes the gap the 09-18 incident named: the graph itself
 * only ever coloured a *Fact* "陈旧 aging" days after its Source actually went silent (`lib/
 * graph-freshness.ts`) — nothing said "this workspace's whole graph stopped updating", so neither
 * the entry agent nor a person watching the console noticed for five days (STATUS leftover 70).
 */
export const GraphFreshnessSourceWireSchema = z
  .object({
    sourceId: z.string(),
    kind: z.string(),
    name: z.string().nullable(),
    /** `null` — registered but never observed (never counts as silent; see `silent` below). */
    lastObservedAt: z.string().nullable(),
    /** `lastObservedAt` is non-null and older than `staleThresholdMs` — mirrors
     *  `ops.collector_silent`'s own predicate exactly (a Source that never observed once is not
     *  silent, it never established a cadence to fall silent from). */
    silent: z.boolean(),
  })
  .strict();
export type GraphFreshnessSourceWire = z.infer<typeof GraphFreshnessSourceWireSchema>;

export const GraphFreshnessWireSchema = z
  .object({
    /** `ops.collector_silent`'s own default (`DEFAULT_COLLECTOR_SILENCE_THRESHOLD_MS`, 2 hours) —
     *  echoed back rather than hard-coded a second time on the client. */
    staleThresholdMs: z.number().int().positive(),
    /** The newest `lastObservedAt` across every Source below — `null` when the workspace has no
     *  service-owned Source that has ever observed anything (nothing to be stale relative to). */
    workspaceLastObservedAt: z.string().nullable(),
    sources: z.array(GraphFreshnessSourceWireSchema),
  })
  .strict();
export type GraphFreshnessWire = z.infer<typeof GraphFreshnessWireSchema>;
