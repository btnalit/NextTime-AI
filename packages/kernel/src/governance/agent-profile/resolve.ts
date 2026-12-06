import { HANDLE_MODELS_CLAIM_MAX_BYTES, modelsClaimBytes } from '@nexttime/shared';
import type { AgentPolicyRow, AgentProfileRow } from './types.js';

/**
 * governance/agent-profile/resolve: the pure "apply AgentPolicy defaults/caps and the currently-
 * available resources to an AgentProfile" half of S3.13 (docs/development-tasks.md "每用户智能体配
 * 置：AgentProfile / AgentPolicy" — "effective 是应用 AgentPolicy 默认与该 principal 的 Grants 后的解
 * 析值"). No IO — takes an already-read `AgentProfileRow | undefined`, `AgentPolicyRow`, and the
 * caller-supplied `AvailableAgentResources`, returns the resolved, always-concrete
 * `EffectiveAgentProfile`.
 *
 * **`null` (inherit) resolves to "every currently available resource", never to "nothing" or to a
 * bare `null` on the wire** — this is the one load-bearing semantic decision this module makes,
 * and it is *not* a free judgment call: `packages/web`'s already-merged AgentProfile console
 * (`AgentProfileForm.tsx`/`AgentProfilePage.tsx`'s `EffectivePanel`, PR #101) was built against
 * exactly this reading of the shared task contract — "AgentProfile's `null` and an explicit empty
 * array are different effective states ('everything currently available' vs. 'explicitly
 * nothing')" (that PR's own commit message) — and calls `.length`/renders every `effective.*`
 * field as a concrete, non-nullable value (`EffectiveAgentProfile` in `lib/agent-profile.ts` has
 * no `| null` anywhere). Returning `null` here would not just be a stylistic mismatch, it would
 * make the already-shipped `EffectivePanel` throw on `effective.enabledSkills.length` the moment a
 * principal's Profile has never been touched. This module's own resolution therefore mirrors the
 * runtime behavior too (`application/host-bridge/agent-host-runtime.ts`'s Skill-mounting no longer
 * treats `null` as "mount nothing" — see that file's own doc comment): what the "当前生效" panel
 * displays and what the entry container actually does must never diverge.
 *
 * `AgentPolicyRow`'s `allowedSkills`/`allowedGatekeepers` remain *caps* — `[]` means "unrestricted"
 * (S3.13: "上限集合（空 = 不限制）"), a non-empty list means "never resolve wider than this set"
 * regardless of what the profile (or the available-resources ceiling) would otherwise include.
 *
 * Since governance 0012 (console redesign D1, 2026-09-25) the profile's three lists are
 * *exclusion* lists: the effective set is "what is available now, minus what the member
 * excluded". Before that they were allow-lists resolved as `explicit ?? available`, which froze on
 * the first save and silently dropped every later grant / publish (a newly granted system could
 * not be used from chat, docs/console-redesign-plan-2026-09-25.md §2). An exclusion can only ever narrow, so the
 * "never wider than the Grants / policy" invariant holds by construction.
 */

/** The resources currently available to resolve `null` (inherit) against — computed by the
 *  caller, which has the DB access this module deliberately does not (governance may not depend
 *  on `application/worker`, the six-layer rule): every currently-*published* Skill id
 *  (`application/worker/skills.ts`'s `listPublishedSkillIds`), every Gatekeeper id the target
 *  principal currently holds an active `'gatekeeper'`-resource-type Grant for
 *  (`governance/capability`'s `listActiveGrantResourceScopes`), and every currently-*published*
 *  WorkerDefinition id (`application/worker/definitions.ts`'s `listWorkerDefinitions`). A caller
 *  that only needs `.model`/`.promptAddendum`/`.autoApproveLow` (never inspects the list fields)
 *  may pass `NO_AVAILABLE_AGENT_RESOURCES` below — those three fields never influence anything but
 *  the list fields this caller does not read. */
export interface AvailableAgentResources {
  readonly publishedSkillIds: readonly string[];
  readonly grantedGatekeeperIds: readonly string[];
  readonly publishedWorkerDefinitionIds: readonly string[];
}

/** The "I don't need the list fields" placeholder — safe for any caller that only reads
 *  `.model`/`.promptAddendum`/`.autoApproveLow` off the result (`application/task/invoke.ts`/
 *  `lifecycle.ts`'s model fallback, `application/gateway/request-action-handler.ts`'s
 *  `autoApproveLow` check): passing empty arrays here can only ever affect the *value* of fields
 *  those callers never look at. */
export const NO_AVAILABLE_AGENT_RESOURCES: AvailableAgentResources = {
  publishedSkillIds: [],
  grantedGatekeeperIds: [],
  publishedWorkerDefinitionIds: [],
};

export interface EffectiveAgentProfile {
  readonly model: string;
  readonly enabledSkills: readonly string[];
  readonly enabledGatekeepers: readonly string[];
  readonly enabledWorkerDefinitions: readonly string[];
  readonly promptAddendum: string;
  /** `resolveAutoApproveLow` below — the value `request_action` enforces, so what "当前生效" shows
   *  is what the runtime does. */
  readonly autoApproveLow: boolean;
}

/**
 * R-21 / maintainer decision D-16: whether low-blast-radius auto-approval stays on for this
 * principal. `AgentPolicy.allowMemberAutoApproveLow` is an **enforced narrowing** for every
 * requester — `false` turns it off whatever the profile says — and the profile can only narrow
 * further: its own `false` turns it off, `null` (inherit) and `true` follow the policy. The one
 * predicate both the read model (`resolveEffectiveAgentProfile`, "当前生效") and enforcement
 * (`application/gateway/request-action-handler.ts` → `governance/policy/engine.ts`'s
 * `principalAutoApproveLowEnabled`) call. Before D-16 the runtime read only the profile
 * (`profile ?? true`) while this read model showed `profile ?? policy`, so an owner's narrowing
 * displayed as effective but was ignored; the policy's compiled-in default became `true` in the
 * same change (`store.ts` `defaultAgentPolicy`, migration governance/0016), so a workspace with no
 * policy row keeps auto-approving low-blast-radius actions.
 */
export function resolveAutoApproveLow(
  profile: Pick<AgentProfileRow, 'autoApproveLow'> | undefined,
  policy: Pick<AgentPolicyRow, 'allowMemberAutoApproveLow'>,
): boolean {
  return policy.allowMemberAutoApproveLow && profile?.autoApproveLow !== false;
}

/**
 * `available` (every resource currently on offer) minus `excluded` (a raw `AgentProfileRow`
 * exclusion list, `[]` / absent = exclude nothing), then capped by `cap` (an `AgentPolicyRow`
 * upper-bound list, `[]` = "no cap"). Never returns anything outside `available`, so it can never
 * be wider than the principal's own Grants / what is published; an excluded id that is not (or no
 * longer) available is simply irrelevant.
 */
function resolveList(
  excluded: readonly string[] | undefined,
  available: readonly string[],
  cap: readonly string[],
): readonly string[] {
  const dropped = new Set(excluded ?? []);
  const base = available.filter((entry) => !dropped.has(entry));
  if (cap.length === 0) return base;
  const allowed = new Set(cap);
  return base.filter((entry) => allowed.has(entry));
}

/**
 * P-A2 (docs/platform-admin-design.md §2 "自己的模型选择 … 可选范围由管理员在工作区配置里限定"):
 * `AgentPolicy.allowedModels` is a *cap* on the model too, not only a validation-time rule in
 * `set_agent_profile`. A profile whose `model` was picked before the administrator narrowed the
 * list (`set_allowed_models`) must not keep running on a model the workspace no longer allows —
 * it falls back to the entry model (`policy.defaultModel`) when that is itself allowed, else to
 * `''` ("nothing configured anywhere", the runtime's own "use the entry WorkerDefinition's model /
 * pi default" signal). `[]` keeps its S3.13 meaning: unrestricted.
 */
function resolveModel(explicit: string | null | undefined, policy: AgentPolicyRow): string {
  const allowed = policy.allowedModels;
  const isAllowed = (model: string): boolean => allowed.length === 0 || allowed.includes(model);
  if (explicit && isAllowed(explicit)) return explicit;
  if (policy.defaultModel && isAllowed(policy.defaultModel)) return policy.defaultModel;
  return '';
}

/**
 * P-A2: the one invariant both `set_allowed_models` / `update_workspace` (platform plane) and
 * `set_agent_policy` (workspace owner) must hold, so neither surface can leave a workspace in a
 * state where `resolveModel` yields `''` for everyone and the runtime falls through to the entry
 * WorkerDefinition's own pinned model: a non-empty allow-list requires a `defaultModel`, and that
 * model must be in the list. Returns the human-readable violation, or `null` when consistent.
 */
export function modelPolicyViolation(
  defaultModel: string | null | undefined,
  allowedModels: readonly string[],
): string | null {
  if (allowedModels.length === 0) return null;
  if (!defaultModel) {
    return 'a non-empty allowedModels list requires a defaultModel (entry model) that is in the list';
  }
  if (!allowedModels.includes(defaultModel)) {
    return `the defaultModel (entry model) "${defaultModel}" must be in allowedModels`;
  }
  return null;
}

/**
 * M1 (review #493 on #1693): an allowed-models list too large for a Handle to carry. Every Handle
 * minted in the workspace carries the list (`mdl`), so a list past `HANDLE_MODELS_CLAIM_MAX_BYTES`
 * would make each of them too large for a request header. Checked where a list is written, on both
 * planes (`set_agent_policy`; `create_workspace` and `set_allowed_models`), and only on the list
 * the call writes, so a call that leaves the list alone is never refused for it. Returns the
 * human-readable violation, or `null` when the list fits.
 */
export function allowedModelsSizeViolation(allowedModels: readonly string[]): string | null {
  const bytes = modelsClaimBytes(allowedModels);
  if (bytes <= HANDLE_MODELS_CLAIM_MAX_BYTES) return null;
  return (
    `allowedModels takes ${bytes} bytes in every Handle the workspace mints, over the ` +
    `${HANDLE_MODELS_CLAIM_MAX_BYTES}-byte limit: list fewer models`
  );
}

/**
 * `effective.enabledGatekeepers`: the gates `principal`'s agents may carry execute authority for
 * — their active gate Grants minus their own AgentProfile exclusions, capped by the workspace
 * AgentPolicy gate cap. Review 2026-10-02 R-37 / decision D-20: this is the one rule the read
 * models (`resolveEffectiveAgentProfile` → My Agent's "当前生效", `execution_readiness`), Handle
 * issuance (the entry Handle, `issue_handle`) and enforcement at call time (`request_action` and
 * `list_allowed_operations` for a Handle caller — `application/gates/execute-access.ts`) all
 * resolve through.
 */
export function resolveEnabledGatekeepers(
  profile: Pick<AgentProfileRow, 'excludedGatekeepers'> | undefined,
  policy: Pick<AgentPolicyRow, 'allowedGatekeepers'>,
  grantedGatekeeperIds: readonly string[],
): readonly string[] {
  return resolveList(profile?.excludedGatekeepers, grantedGatekeeperIds, policy.allowedGatekeepers);
}

/**
 * C-005 AT3: the person's model within the workspace's policy — `resolveEffectiveAgentProfile`'s
 * `model` alone, for a caller that needs nothing else of the profile (whether the entry agent's
 * model takes images). `''` when neither the profile nor the policy names an allowed one.
 */
export function resolveProfileModel(
  profile: Pick<AgentProfileRow, 'model'> | undefined,
  policy: AgentPolicyRow,
): string {
  return resolveModel(profile?.model, policy);
}

/**
 * The model an entry agent's Turn starts with (`AgentHostRuntime`, both the entry agent's and an
 * admin agent's): the person's own within the policy (`effectiveModel`, `''` for none), else the
 * published entry WorkerDefinition's; `undefined` when neither names one — the runtime's own
 * default, which the platform does not know (C-005 AT3 counts it as a model that cannot see
 * images).
 */
export function entryTurnModel(
  effectiveModel: string,
  definitionModel: string | undefined,
): string | undefined {
  return effectiveModel ? effectiveModel : definitionModel;
}

export function resolveEffectiveAgentProfile(
  profile: AgentProfileRow | undefined,
  policy: AgentPolicyRow,
  available: AvailableAgentResources,
): EffectiveAgentProfile {
  return {
    model: resolveModel(profile?.model, policy),
    enabledSkills: resolveList(
      profile?.excludedSkills,
      available.publishedSkillIds,
      policy.allowedSkills,
    ),
    enabledGatekeepers: resolveEnabledGatekeepers(profile, policy, available.grantedGatekeeperIds),
    enabledWorkerDefinitions: resolveList(
      profile?.excludedWorkerDefinitions,
      available.publishedWorkerDefinitionIds,
      [],
    ),
    promptAddendum: profile?.promptAddendum ?? '',
    autoApproveLow: resolveAutoApproveLow(profile, policy),
  };
}
