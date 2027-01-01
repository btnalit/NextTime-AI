import { z } from 'zod';
import { PrincipalKindSchema, RoleSchema } from '../enums.js';
import { ProviderHealthWireSchema } from '../provider-health.js';
import { GateHealthWireSchema } from './platform.js';

/**
 * wire/identity: Principal / Workspace / AgentProfile / AgentPolicy wire shapes
 * (docs/wire-contract-conventions.md §5, S3.7) — mirror `application/gateway/members-handlers.ts`'s
 * `toWirePrincipal`/`getWorkspaceHandler` and `application/gateway/agent-profile-handlers.ts`'s
 * `toWireAgentProfile`/`toWireAgentPolicy` (all already ISO-string clean, no wire fix needed).
 */

export const PrincipalWireSchema = z
  .object({
    id: z.string(),
    kind: PrincipalKindSchema,
    role: RoleSchema,
    displayName: z.string().nullable(),
    createdAt: z.string(),
    workerDefinitionId: z.string().optional(),
    hasApiKey: z.boolean(),
    disabledAt: z.string().nullable(),
    /** S8 W4 (leftover 88): true for the platform's own internal service Principals
     *  (`__gatekeeper_service__`, `__draft_reaper__`) — derived by the kernel from a reserved
     *  `displayName` naming convention (`members-handlers.ts`'s `isInternalPrincipalDisplayName`),
     *  never from a client-side name list. Consumers (the Access page's service-Handle picker,
     *  the Members page) filter these out or label them distinctly rather than guessing. */
    internal: z.boolean(),
    /** C-010: only on a removed person (`kind: 'human'`, `disabledAt` set) — whether `add_member`
     *  takes this row's id to add the same person back. `false` once the removed membership no
     *  longer belongs to them (they were added back, or their account was merged or purged). */
    canBeAddedBack: z.boolean().optional(),
  })
  .strict();
export type PrincipalWire = z.infer<typeof PrincipalWireSchema>;

/** `create_principal`'s result — the created Principal plus the plaintext key, returned once
 *  (members-handlers.ts's own doc comment: never persisted, never audited). */
export const CreatePrincipalResultWireSchema = z
  .object({
    principal: PrincipalWireSchema,
    apiKey: z.string(),
  })
  .strict();

/** `rotate_api_key`'s result. */
export const RotateApiKeyResultWireSchema = z
  .object({
    principalId: z.string(),
    apiKey: z.string(),
  })
  .strict();

/** Legacy 150: how many users `lookup_users` returns at most; more matches set `truncated`. */
export const LOOKUP_USERS_LIMIT = 20;

/** Legacy 150: one platform user a workspace owner may add (`lookup_users`) — the login
 *  `add_member` takes and the name to show beside it. Never the user id, the platform role or
 *  anything about the user's other workspaces: the workspace plane does not carry platform user
 *  ids. */
export const LookedUpUserWireSchema = z
  .object({
    login: z.string(),
    displayName: z.string(),
  })
  .strict();
export type LookedUpUserWire = z.infer<typeof LookedUpUserWireSchema>;

/** `lookup_users`'s result: at most {@link LOOKUP_USERS_LIMIT} users, best match first;
 *  `truncated: true` when more matched (narrow the query). Not paginated. */
export const LookupUsersResultWireSchema = z
  .object({
    items: z.array(LookedUpUserWireSchema),
    truncated: z.literal(true).optional(),
  })
  .strict();
export type LookupUsersResultWire = z.infer<typeof LookupUsersResultWireSchema>;

export const WorkspaceWireSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    createdAt: z.string(),
    principalCount: z.number().int().nonnegative(),
    gatekeeperCount: z.number().int().nonnegative(),
    caller: z
      .object({
        id: z.string(),
        role: RoleSchema,
        displayName: z.string().nullable(),
        kind: PrincipalKindSchema,
      })
      .strict(),
  })
  .strict();
export type WorkspaceWire = z.infer<typeof WorkspaceWireSchema>;

const EffectiveAgentProfileWireSchema = z
  .object({
    model: z.string(),
    enabledSkills: z.array(z.string()),
    enabledGatekeepers: z.array(z.string()),
    enabledWorkerDefinitions: z.array(z.string()),
    promptAddendum: z.string(),
    autoApproveLow: z.boolean(),
  })
  .strict();

/** One gate the My Agent checklist offers (leftover 98, `agent-profile-handlers.ts`'s
 *  `resolveAvailableGatekeepers`): granted to the member (`granted: true` — read and write), or
 *  readable without a Grant (`granted: false` — design doc §11 "门上的观察": registered, with a
 *  published observe-class Operation not on the platform deny list). `inUse`: the member's agent
 *  uses it now — not in `excludedGatekeepers` and inside the AgentPolicy gate cap (the check every
 *  observe call makes); for a granted gate it equals membership of `effective.enabledGatekeepers`.
 *
 *  `health` (legacy 200, kernel half): how the gate stands, on `get_agent_profile` called with
 *  `includeGateHealth: true` only — never without it (the chat header's model switcher reads the
 *  profile on every open and probes nothing) and never on `set_agent_profile`'s result (a write
 *  does not probe). Two sources, the same values as `GateInstanceWire.health`:
 *    - a gate the workspace enabled from the platform catalog: its instance's stored health, kept
 *      by the gate's own announcements (`list_available_gate_instances` shows the same value);
 *      `unknown` until one has been seen;
 *    - a gate the workspace connected itself: probed live, as `get_gatekeeper` probes it (the gate's
 *      own `/gate/health`, 3 s timeout, all gates at once, after the read's transaction has
 *      ended) — `ok`, `misconfigured`, `unreachable` or `unauthorized`, never `unknown`.
 *  Legacy 872: absent for a gate the workspace connected itself that the platform suspended — it is
 *  not probed then, and no call to it gets through whatever it would answer. */
export const AvailableGatekeeperWireSchema = z
  .object({
    gatekeeperId: z.string(),
    granted: z.boolean(),
    inUse: z.boolean(),
    health: GateHealthWireSchema.optional(),
  })
  .strict();
export type AvailableGatekeeperWire = z.infer<typeof AvailableGatekeeperWireSchema>;

export const AgentProfileWireSchema = z
  .object({
    principalId: z.string(),
    model: z.string().nullable(),
    // Exclusion lists (console redesign D1): `effective.enabled*` = what is on offer minus these;
    // `[]` = exclude nothing, so a later grant / publish is picked up automatically.
    excludedSkills: z.array(z.string()),
    excludedGatekeepers: z.array(z.string()),
    excludedWorkerDefinitions: z.array(z.string()),
    promptAddendum: z.string().nullable(),
    autoApproveLow: z.boolean().nullable(),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
    // Additive (leftover 98): the gates on offer before exclusions — granted ones plus every gate
    // readable without a Grant. `effective.enabledGatekeepers` stays the execute set (granted ∩ not
    // excluded ∩ policy cap), the entry Handle's `resources.gatekeeper`.
    availableGatekeepers: z.array(AvailableGatekeeperWireSchema),
    effective: EffectiveAgentProfileWireSchema,
  })
  .strict();
export type AgentProfileWire = z.infer<typeof AgentProfileWireSchema>;

export const AgentPolicyWireSchema = z
  .object({
    workspaceId: z.string(),
    allowedModels: z.array(z.string()),
    defaultModel: z.string().nullable(),
    memberCanEditProfile: z.boolean(),
    maxPromptAddendumChars: z.number().int().positive(),
    allowedSkills: z.array(z.string()),
    allowedGatekeepers: z.array(z.string()),
    allowMemberAutoApproveLow: z.boolean(),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
  })
  .strict();
export type AgentPolicyWire = z.infer<typeof AgentPolicyWireSchema>;

/** `list_models` / `list_platform_models` item shape (models-catalog-handler.ts's
 *  `ModelCatalogEntry`). `vision`: the model takes images — `models.json` gives it pi's
 *  `input: ["text", "image"]`, which llm-proxy writes for a model its administrator marked so
 *  (`LlmProviderModelWire.vision`, legacy 1012). `priced` (legacy 967 stage 5, design
 *  `docs/tool-result-and-budget-design-2026-11-27.md` §4.8 「管不到的要说出来」): the model has a
 *  rate (`LlmProviderModelWire.cost`, which llm-proxy copies into `models.json` and prices each
 *  call with). A model without one has its calls recorded with no cost, so the workspace's daily
 *  cost cap (`task.daily_cost_budget_usd`) never counts them; only token budgets bound it. Whether
 *  there is a rate, never the rate. `health` is the model's provider health as
 *  llm-proxy last wrote it (`provider-health.ts`); absent when the kernel could not read that file
 *  (an llm-proxy that predates it, or a file not written yet) — unknown, not healthy. */
export const ModelCatalogEntryWireSchema = z
  .object({
    id: z.string(),
    provider: z.string(),
    model: z.string(),
    vision: z.boolean(),
    priced: z.boolean(),
    health: ProviderHealthWireSchema.optional(),
  })
  .strict();
