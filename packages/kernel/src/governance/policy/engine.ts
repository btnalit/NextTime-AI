import type { BlastRadius, CapabilityScope, PolicyDecision } from '@nexttime/shared';

/**
 * governance/policy/engine: the Policy evaluator (design doc §5.1.4 Policy, §5.4 I8/I14, §5.8;
 * docs/development-tasks.md S2.2). Pure, no IO — every input the engine needs (the workspace's
 * `policies` row, the invoked Operation's own declared `auto_approvable`/`blast_radius`, and the
 * requester's Handle scope) is resolved by the caller (governance/approval/service.ts) and passed
 * in explicitly, so this module never queries a table or the graph itself — per this task's own
 * scope note, S2 passes Operation metadata in explicitly rather than depending on S2.6's
 * platform-meta-ontology lookup, and per §7.10 governance may not depend on application/adapters
 * either way.
 *
 * `evaluate()` decides one of three outcomes (`packages/shared` `PolicyDecision` —
 * `POLICY_DECISION_VALUES`, this module's own gap-fill export, see that file's doc comment):
 *
 *   - `deny`   — the requester's Handle scope does not cover the target Gatekeeper (see
 *                `hasGatekeeperScope`'s doc comment for the exact coverage rule this module
 *                implements — the "document the exact rule you implement" instruction in this
 *                task's brief). Checked first: an out-of-scope caller is refused before any
 *                blast-radius/auto-approval reasoning even runs.
 *   - `allow`  — I8's double signal: the Operation itself declares `auto_approvable` **and** the
 *                effective rule enables auto-approval for this `action_kind` — a gate-scoped
 *                rule for this Gatekeeper, or the compiled-in `low` default; a workspace-wide
 *                rule can only opt out (R-20 / D-15, `WorkspacePolicyInput.scope`), and does so
 *                wherever the gate-scoped one has no say (`everyGatePolicy`). `high`
 *                blast radius can never resolve to `allow`, regardless of either signal (§5.4 I8
 *                "工作区不能关闭"; the DB CHECK on `policies.auto_approve` — migrations/governance/
 *                0002_policy.sql — already forbids the *workspace rule* from doing this; this
 *                function is the second, independent place that refuses it, per this task's own
 *                acceptance note that both layers must reject it).
 *   - `require_approval` — every other case: `medium`/`high`/an unclassified action_kind (no
 *                workspace policy row and blast radius is not `low`), or a `low`-blast-radius
 *                Operation that does not itself declare `auto_approvable`, or one a workspace row
 *                has explicitly opted back out of (`auto_approve: false`).
 *
 * `requesterCanApprove` (§5.4 I8, §5.8 "blast_radius=high 默认 requester_can_approve=false，工作区
 * 可覆盖"): defaults to `true` for every blast radius except `high` (defaults to `false`), and is
 * overridden by `workspacePolicy.requesterCanApprove` when the workspace has set one explicitly
 * (`policies.requester_can_approve`, nullable — `undefined`/`null` means the rule does not say:
 * `ruleRequesterCanApprove`).
 */

// -------------------------------------------------------------------------------------------
// Inputs
// -------------------------------------------------------------------------------------------

/**
 * The policy rule that applies to one ActionRequest (`policies.ts` `readEffectivePolicy`): the
 * gate-scoped `gatekeeper_policies` row for `(gatekeeper, action_kind)` if one exists, else the
 * workspace-wide `policies` row for `action_kind` (migrations/governance/0002_policy.sql), or
 * `undefined` when neither exists ("no row means use the compiled-in default").
 */
export interface WorkspacePolicyInput {
  /**
   * R-20 / D-15: which table the rule came from. Auto-approval consent is per gate — the approver
   * saw one gate, and Operation names collide across gates — so only a `'gatekeeper'` rule can
   * turn auto-approval *on*. A `'workspace'` rule may still turn it off (`autoApprove: false`),
   * and its `requesterCanApprove` applies; its `autoApprove: true` is treated as "no opinion"
   * (the compiled-in default), never as an opt-in. The kernel no longer writes such a row
   * (`setPolicy`) and migration governance/0016 re-scoped the existing ones; this is the
   * evaluation-side half of the same rule.
   */
  readonly scope: 'gatekeeper' | 'workspace';
  /** `auto_approve` (signal 2 of I8's double signal). */
  readonly autoApprove: boolean;
  /** `requester_can_approve` — `undefined`/`null` means the rule does not say
   *  (`ruleRequesterCanApprove`). */
  readonly requesterCanApprove?: boolean | null;
  /**
   * Legacy 218: whether a gate-scoped rule's `autoApprove: true` was given for the definition this
   * request is made against (`policies.ts` `autoApproveConsent`). `false` turns that opt-in into
   * "no opinion" — exactly as if the rule did not exist: the workspace-wide rule applies
   * (`PolicyEvaluationInput.everyGatePolicy`, legacy 1251), else the compiled-in default — because
   * the person who allowed it never saw this definition. An opt-out (`autoApprove: false`) needs
   * no consent and always applies. `undefined` (callers predating 218, unit tests) means `true`.
   */
  readonly allowsThisDefinition?: boolean;
}

export interface PolicyEvaluationInput {
  /** The Gatekeeper this ActionRequest targets — `action_requests.gatekeeper_id` (an `objects`
   *  row, no dedicated `gatekeepers` table per S2.1's own deviation note). */
  readonly gatekeeperId: string;
  /** `action_requests.blast_radius` — a snapshot of the invoked Operation's own declared value at
   *  request time (never re-read from the graph later). */
  readonly blastRadius: BlastRadius;
  /** The invoked Operation's own declared `auto_approvable` (signal 1 of I8's double signal;
   *  `OperationSchema.auto_approvable`, packages/shared/src/action-description.ts). An unclassified
   *  action_kind (§5.1.4/I17 "未在接口清单中分类的操作一律 require_approval") is represented by the
   *  caller passing `false` here — this module does not distinguish "declared not auto-approvable"
   *  from "no declaration exists at all", both must resolve to `require_approval` identically. */
  readonly operationAutoApprovable: boolean;
  /** P-B1 (design §6.3 "MCP 信任分级"): the caller already applied the MCP trust rule
   *  (`governance/gatekeepers/trust.ts`) and it refused auto-approval — reported as its own reason
   *  so the audit trail distinguishes "not vetted" from "the Operation never declared itself
   *  auto-approvable". */
  readonly mcpTrustBlocked?: boolean | undefined;
  /** Decision 2026-10-09 "二次确认": the call's params carry suspected credentials
   *  (governance/redaction/credential-review.ts) — a person confirms them on `approve`, so such a
   *  request never resolves to `allow`, whatever the Operation or a rule says ("always allow"
   *  included). */
  readonly paramsCarrySuspectedSecrets?: boolean | undefined;
  /** The workspace's policy row for this `action_kind`, or `undefined` if none exists. */
  readonly workspacePolicy?: WorkspacePolicyInput | undefined;
  /** Legacy 1251: the workspace-wide row that stands behind a gate-scoped `workspacePolicy`, or
   *  `undefined` when there is none (or `workspacePolicy` is that row itself). It decides what the
   *  gate-scoped one leaves open: auto-approval while that one is suspended
   *  (`ruleAutoApprove`), and a self-approval it says nothing about (`ruleRequesterCanApprove`).
   *  `policies.ts` `toPolicyEvaluationInput` fills both from one read. */
  readonly everyGatePolicy?: WorkspacePolicyInput | undefined;
  /** The requesting Handle's scope (design doc §5.1.4 CapabilityHandle; `@nexttime/shared`
   *  `CapabilityScope` — `{capabilities, resources}`). Used only for the coverage/`deny` check
   *  below; `evaluate()` does not otherwise care which capabilities the scope lists (that is
   *  `authorize.ts`'s job, already run before `request_action`'s handler is ever reached). */
  readonly requesterScope: CapabilityScope;
  /**
   * S3.13 / R-21 (decision D-16): the requester's resolved `effective.autoApproveLow`
   * (`governance/agent-profile/resolve.ts` `resolveAutoApproveLow` — the same function the
   * "当前生效" read model uses): `false` when the workspace AgentPolicy's
   * `allowMemberAutoApproveLow` is off (an enforced narrowing for every requester) or the
   * principal's own AgentProfile says `false`. Until D-16 the runtime fed only the profile's raw
   * value here, so an owner's policy narrowing showed as effective but was ignored; the policy's
   * compiled-in default flipped to `true` in the same change, so a workspace with no AgentPolicy
   * row keeps auto-approving low-blast-radius actions. `true` when omitted. `false` narrows: even
   * a `low`-blast-radius, `auto_approvable` Operation that a workspace policy would otherwise
   * auto-approve must still `require_approval` for *this* requester — never the other direction
   * (this can only ever remove an `allow` outcome, never manufacture one an
   * operation/workspace-policy combination would not already produce on its own).
   */
  readonly principalAutoApproveLowEnabled?: boolean;
}

export interface PolicyEvaluationResult {
  readonly decision: PolicyDecision;
  /** A short, stable, machine-checkable reason code (this module's own vocabulary — see
   *  `PolicyEvaluationReason` below) — never a free-text sentence, so callers/tests can assert on
   *  it without string-matching. */
  readonly reason: PolicyEvaluationReason;
  readonly requesterCanApprove: boolean;
}

/**
 * The resource-scope key `evaluate()` looks up in `requesterScope.resources` to decide Gatekeeper
 * coverage (`handle-token.ts`'s own doc comment: "the exact key vocabulary is defined by each
 * capability's own semantics, not fixed here"). `request_action`'s semantics — defined here, since
 * this is the one module whose job is to interpret that capability's scope — are: a Worker Handle
 * covers a Gatekeeper `gk` iff `gk` appears in `resources['gatekeeper']`. A single, capability-wide
 * key (not one key per Gatekeeper) keeps the convention simple until S2.4/S2.7 build the real
 * attenuation path that populates it when a Worker Handle is issued; those tasks should populate
 * `resources.gatekeeper` with exactly the Gatekeeper ids a Worker's decayed Handle may act on
 * (design doc §5.1.4 "子 Handle 是自身 Handle 的衰减").
 */
export const GATEKEEPER_RESOURCE_SCOPE_KEY = 'gatekeeper';

export type PolicyEvaluationReason =
  | 'requester_scope_does_not_cover_gatekeeper'
  | 'auto_approved_by_operation_and_workspace_policy'
  | 'auto_approved_by_operation_and_low_blast_radius_default'
  | 'blast_radius_high_requires_approval'
  | 'operation_not_auto_approvable'
  | 'mcp_gate_not_vetted'
  | 'params_carry_suspected_credentials'
  | 'workspace_policy_disables_auto_approve'
  | 'no_workspace_policy_and_not_low_blast_radius'
  // Legacy 218: a gate-scoped "always allow" exists, but for another definition of this Operation
  // (a revision published since, or a blast radius raised in place) — or names none — so it does
  // not apply and the compiled-in default required approval.
  | 'auto_approve_rule_for_another_definition'
  // S3.13 / D-16: the requester's resolved autoApproveLow is false — the workspace AgentPolicy's
  // allowMemberAutoApproveLow is off (enforced for everyone) or the principal's own AgentProfile
  // says false — which narrows an otherwise-`allow` low-blast-radius outcome back to
  // `require_approval` for this requester; see `PolicyEvaluationInput.principalAutoApproveLowEnabled`.
  | 'principal_auto_approve_low_disabled';

/** The exact coverage rule this module implements (see `GATEKEEPER_RESOURCE_SCOPE_KEY`'s doc
 *  comment for the resource-key convention it reads). Legacy 967 W3-3d: `request-action.ts` asks
 *  it too, before it gives a continuation back what its chain asked. */
export function hasGatekeeperScope(scope: CapabilityScope, gatekeeperId: string): boolean {
  return (scope.resources[GATEKEEPER_RESOURCE_SCOPE_KEY] ?? []).includes(gatekeeperId);
}

/**
 * A rule row's own say on auto-approval for this action_kind (I8 signal 2): `true` / `false` when
 * it opts in / out, `undefined` when it has none — no row, (R-20 / D-15) a workspace-wide row's
 * `autoApprove: true`, see `WorkspacePolicyInput.scope`, or (legacy 218) a gate-scoped opt-in given
 * for another definition, see `allowsThisDefinition`.
 */
function ruleAutoApprove(workspacePolicy: WorkspacePolicyInput | undefined): boolean | undefined {
  if (!workspacePolicy) return undefined;
  if (workspacePolicy.scope === 'workspace' && workspacePolicy.autoApprove) return undefined;
  if (isOptInForAnotherDefinition(workspacePolicy)) return undefined;
  return workspacePolicy.autoApprove;
}

function isOptInForAnotherDefinition(workspacePolicy: WorkspacePolicyInput | undefined): boolean {
  return (
    workspacePolicy !== undefined &&
    workspacePolicy.scope === 'gatekeeper' &&
    workspacePolicy.autoApprove &&
    workspacePolicy.allowsThisDefinition === false
  );
}

/**
 * What the rules in force say about the requester approving their own request (§5.8), or
 * `undefined` when they leave it to the blast-radius default. The rule that applies has the last
 * word when it says `true` or `false`. A gate-scoped rule that does not say lifts nothing: a
 * workspace-wide `false` stays in force under it, whatever became of its own auto-approval (legacy
 * 1251). A workspace-wide `true` does not reach under it — not saying never loosens the default.
 */
export function ruleRequesterCanApprove(
  rule: Pick<WorkspacePolicyInput, 'requesterCanApprove'> | undefined,
  everyGateRule: Pick<WorkspacePolicyInput, 'requesterCanApprove'> | undefined,
): boolean | undefined {
  return (
    rule?.requesterCanApprove ?? (everyGateRule?.requesterCanApprove === false ? false : undefined)
  );
}

/**
 * Evaluates one ActionRequest's Policy decision. Never throws — every input already carries
 * enough information to reach a decision (an "unclassified" or unknown Operation is represented by
 * `operationAutoApprovable: false`, not by an error).
 */
export function evaluate(input: PolicyEvaluationInput): PolicyEvaluationResult {
  // I8/§5.8: the default is `false` for `high`, `true` otherwise; a rule overrides it either way.
  const requesterCanApprove =
    ruleRequesterCanApprove(input.workspacePolicy, input.everyGatePolicy) ??
    input.blastRadius !== 'high';

  if (!hasGatekeeperScope(input.requesterScope, input.gatekeeperId)) {
    return {
      decision: 'deny',
      reason: 'requester_scope_does_not_cover_gatekeeper',
      requesterCanApprove,
    };
  }

  // I8/§5.4 "工作区不能关闭": high can never resolve to `allow`, independent of either signal —
  // checked before the double-signal test below so a `high` Operation that happens to declare
  // `auto_approvable: true` with an (illegally-written, but defense-in-depth-checked) workspace
  // override still cannot slip through.
  if (input.blastRadius === 'high') {
    return {
      decision: 'require_approval',
      reason: 'blast_radius_high_requires_approval',
      requesterCanApprove,
    };
  }

  if (input.paramsCarrySuspectedSecrets) {
    return {
      decision: 'require_approval',
      reason: 'params_carry_suspected_credentials',
      requesterCanApprove,
    };
  }

  if (input.mcpTrustBlocked) {
    return { decision: 'require_approval', reason: 'mcp_gate_not_vetted', requesterCanApprove };
  }

  if (!input.operationAutoApprovable) {
    return {
      decision: 'require_approval',
      reason: 'operation_not_auto_approvable',
      requesterCanApprove,
    };
  }

  // I8 signal 2: the rule row's own say, else the workspace-wide rule's behind it (legacy 1251),
  // else the compiled-in default ("on" only for `low` — S2.3's default-policy-table note: "low
  // 自动批准、medium / high 与未分类要人批").
  const ruleOpinion =
    ruleAutoApprove(input.workspacePolicy) ?? ruleAutoApprove(input.everyGatePolicy);
  const workspaceAutoApprove = ruleOpinion ?? input.blastRadius === 'low';
  if (!workspaceAutoApprove) {
    const reason: PolicyEvaluationReason =
      ruleOpinion === false
        ? 'workspace_policy_disables_auto_approve'
        : isOptInForAnotherDefinition(input.workspacePolicy)
          ? 'auto_approve_rule_for_another_definition'
          : 'no_workspace_policy_and_not_low_blast_radius';
    return { decision: 'require_approval', reason, requesterCanApprove };
  }

  // S3.13 / D-16: the requester's resolved autoApproveLow narrows a low-blast-radius `allow`
  // back to `require_approval` — checked only once every other signal has already agreed on
  // `allow`, so this can only ever remove that outcome, never produce one on its own (a `false`
  // here on a `medium`/`high` Operation is a no-op: those can never reach this line either
  // already-`require_approval` above, or, for `high`, refused even earlier).
  if (input.blastRadius === 'low' && input.principalAutoApproveLowEnabled === false) {
    return {
      decision: 'require_approval',
      reason: 'principal_auto_approve_low_disabled',
      requesterCanApprove,
    };
  }

  const reason: PolicyEvaluationReason =
    ruleOpinion === true
      ? 'auto_approved_by_operation_and_workspace_policy'
      : 'auto_approved_by_operation_and_low_blast_radius_default';
  return { decision: 'allow', reason, requesterCanApprove };
}

// -------------------------------------------------------------------------------------------
// Workspace-policy write-side guard (S2.2 acceptance: "试图为 high 开自动批准被拒" applies to
// `set_policy`/`set_auto_approved_action_kind` — reject with 400/409 *before* touching the DB, not
// only relying on the migration's own CHECK). Pure — governance/approval/service.ts and the
// gateway handlers call this before writing a `policies` row.
// -------------------------------------------------------------------------------------------

export class HighBlastRadiusAutoApproveError extends Error {
  constructor(actionKind: string) {
    super(
      `policy for action_kind "${actionKind}" cannot set auto_approve=true at blast_radius="high" (I8)`,
    );
    this.name = 'HighBlastRadiusAutoApproveError';
  }
}

/**
 * Throws {@link HighBlastRadiusAutoApproveError} if `blastRadius === 'high'` and `autoApprove` is
 * `true` — the write-side half of I8's "工作区不能关闭"; the DB CHECK on `policies.auto_approve`
 * (migrations/governance/0002_policy.sql) is the second, independent enforcement of the same rule,
 * not a substitute for this one (this function runs first, so a rejected write never reaches SQL).
 */
export function assertPolicyWriteAllowed(input: {
  readonly actionKind: string;
  readonly blastRadius: BlastRadius | undefined;
  readonly autoApprove: boolean;
}): void {
  if (input.blastRadius === 'high' && input.autoApprove) {
    throw new HighBlastRadiusAutoApproveError(input.actionKind);
  }
}
