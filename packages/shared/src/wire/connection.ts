import { z } from 'zod';
import { OPERATION_PARAM_TYPES, OperationSchema } from '../action-description.js';
import {
  ConnectionRequestStatusSchema,
  OperationModeSchema,
  PublishableStatusSchema,
} from '../enums.js';
import { BlastRadiusSchema, PrincipalKindSchema } from '../enums.js';
import {
  GateAddressChangeOutcomeWireSchema,
  GateAddressChangeWireSchema,
} from './gate-address-change.js';
import {
  AbsentAnswerDraftWireSchema,
  CredentialDraftWireSchema,
  GateOwnedParamDraftWireSchema,
  GateOwnedParamWireSchema,
  OperationAbsentAnswersReviewWireSchema,
  OperationAbsentAnswersWireSchema,
  OperationGovernanceChangeWireSchema,
} from './platform.js';

/**
 * wire/connection: Gatekeeper / ConnectionRequest / Operation wire shapes
 * (docs/wire-contract-conventions.md §5, S3.7). `GatekeeperSummaryWireSchema`/
 * `OperationSummaryWireSchema`/`OperationStatsWireSchema` mirror
 * `application/gateway/gatekeeper-read-handlers.ts`'s own `toWireGatekeeperSummary`/
 * `toWireOperationSummary`/`toWireOperationStats` (already ISO-string clean, no wire fix needed
 * there); `ConnectionRequestWireSchema` is new (S3.7 wire fix — `list_connection_requests`
 * previously leaked `ConnectionRequestRow`'s raw `Date` fields, see PR body).
 */

const ConnectionKindSchema = z.enum(['http', 'mcp', 'cli', 'ssh']);

/**
 * `create_connection` (UX review of #1769): what a refusal says in `details.credentialLeftOnGate`
 * when the credential it sent may still be on the gate — the gate kept it (`stored`) or its answer
 * to the store was lost (`possibly_stored`), and taking it back off failed. Any of the call's
 * refusals can carry it, beside its own details; one that does not left nothing on the gate it knows
 * of. A client shows it under the refusal: the refusal's own copy can say nothing was saved.
 */
export const CREDENTIAL_LEFT_ON_GATE_VALUES = ['stored', 'possibly_stored'] as const;
export type CredentialLeftOnGate = (typeof CREDENTIAL_LEFT_ON_GATE_VALUES)[number];

/** Legacy 254 (governance 0047): why a request ended `cancelled` — its requester withdrew it
 *  (`withdrawn`), the workspace owner turned down someone else's (`declined`), or the platform
 *  deleted or disabled the gate instance it asked for, or took that instance's connector out of
 *  platform-preset mode (`gate_unavailable`). */
export const ConnectionRequestCancelReasonSchema = z.enum([
  'withdrawn',
  'declined',
  'gate_unavailable',
]);
export type ConnectionRequestCancelReason = z.infer<typeof ConnectionRequestCancelReasonSchema>;

/** Legacy 254: the platform gate instance a `request_gate_instance_enable` request asks the owner
 *  to enable. `displayName` is read when the request is listed — `null` once the platform deleted
 *  the instance. */
export const ConnectionRequestGateInstanceWireSchema = z
  .object({ gateId: z.string(), displayName: z.string().nullable() })
  .strict();
export type ConnectionRequestGateInstanceWire = z.infer<
  typeof ConnectionRequestGateInstanceWireSchema
>;

/**
 * A ConnectionRequest: either a self connection (`request_connection`: `target` names the system,
 * completed by `create_connection`) or — legacy 254 — a gate instance enable
 * (`request_gate_instance_enable`: `gateInstance` names the platform gate instance, completed by
 * `enable_gate_instance`). Exactly one of `target` and `gateInstance` is present; `kind` is the
 * system's transport kind either way.
 */
export const ConnectionRequestWireSchema = z
  .object({
    id: z.string(),
    status: ConnectionRequestStatusSchema,
    kind: ConnectionKindSchema,
    /** As every gate address is shown (kernel `redactConnectionAddress`): one that could carry a
     *  credential loses its user info, query and fragment, what still looks like a secret in it
     *  reads `[redacted]`, and one the rule would still refuse reads `[redacted]` whole. Legacy
     *  254: absent on a gate instance enable request (it has `gateInstance` instead). */
    target: z.string().optional(),
    /** Legacy 254: present on a gate instance enable request only. */
    gateInstance: ConnectionRequestGateInstanceWireSchema.optional(),
    /** Legacy 247 (review #501 on #661): `true` when `target` is not the address as stored — it
     *  was cut by that rule. A cut can leave no `[redacted]` in it (`https://u:p@host/x` reads
     *  `https://host/x`), so this is how a reader tells a cut address from one asked for as
     *  shown. A new request whose target carries a credential is refused (legacy 186), so only one
     *  stored before the rule refused it is cut. Absent otherwise. */
    targetRedacted: z.literal(true).optional(),
    requestedBy: z.string(),
    gatekeeperId: z.string().nullable(),
    completedBy: z.string().nullable(),
    requestedAt: z.string(),
    completedAt: z.string().nullable(),
    /** S11 AA5a-1 (plan §5.2 I-A7, the AA5 plan's F1): the admin agent session that requested
     *  this connection in its trial workspace — `requestedBy` is the administrator's own
     *  Principal, so this is what says the agent asked, not the person. Fixed when the request is
     *  made (governance 0037). Absent for every other request. */
    adminAgentSessionId: z.string().optional(),
    /** Legacy 254 (governance 0047): why and when a `cancelled` request ended. Absent on every
     *  other status, and on a request cancelled before the platform recorded why. */
    cancelReason: ConnectionRequestCancelReasonSchema.optional(),
    cancelledAt: z.string().optional(),
  })
  .strict();
export type ConnectionRequestWire = z.infer<typeof ConnectionRequestWireSchema>;

/** `request_connection`'s own result shape (connection-handlers.ts's `requestConnectionHandler` —
 *  already hand-projects a subset of `ConnectionRequestWireSchema`'s own fields, no `gatekeeperId`/
 *  `completedBy`/`completedAt` yet since the request has not been resolved). No `targetRedacted`:
 *  a target that carries a credential is refused (legacy 186), so a new request's is never cut. */
export const ConnectionRequestCreatedWireSchema = ConnectionRequestWireSchema.pick({
  id: true,
  status: true,
  kind: true,
  requestedBy: true,
  requestedAt: true,
  adminAgentSessionId: true,
}).extend({
  // Legacy 254: optional on a listed request (a gate instance enable has none); `request_connection`
  // always names one, so its result keeps it required — unchanged for its callers (agents too).
  target: z.string(),
});

export const GatekeeperSummaryWireSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: z.string(),
    status: z.literal('active'),
    operationCount: z.number().int().nonnegative(),
    createdAt: z.string(),
  })
  .strict();
export type GatekeeperSummaryWire = z.infer<typeof GatekeeperSummaryWireSchema>;

/** `list_gatekeepers`' item: the summary, plus (legacy 716) whether a gate the workspace connected
 *  itself has an open proposal to move to a new address — for a workspace owner only, as
 *  `get_gatekeeper`'s `pendingAddressChange` is: `true` while one awaits a platform administrator
 *  (and is not past its expiry), `false` when none does, absent for anyone else and for a
 *  platform-catalog gate, whose address is the platform instance's. */
export const GatekeeperListItemWireSchema = GatekeeperSummaryWireSchema.extend({
  addressChangePending: z.boolean().optional(),
  /** C-011: the workspace's owner detached this gate (`detach_gatekeeper`); absent otherwise. */
  detached: z.literal(true).optional(),
});
export type GatekeeperListItemWire = z.infer<typeof GatekeeperListItemWireSchema>;

/** Legacy K (UX acceptance of #538): one param of an Operation's `params_schema` — where the gate
 *  sends it (`x-in`, lower-cased; absent = the request body) and whether it is required.
 *  Legacy 465: `type` is its one JSON Schema type (`operationParamType`: `type: X`, or
 *  `type: [X, "null"]`), absent when it has none (a union, a `$ref`, no `type`); `gateOwned: true`
 *  marks a param only the gate sets (the same judgment as `gateOwnedParams`, which names its
 *  location), absent otherwise. */
export const OperationParamSummaryWireSchema = z
  .object({
    name: z.string(),
    in: z.string().optional(),
    required: z.boolean(),
    type: z.enum(OPERATION_PARAM_TYPES).optional(),
    gateOwned: z.literal(true).optional(),
  })
  .strict();
export type OperationParamSummaryWire = z.infer<typeof OperationParamSummaryWireSchema>;

/** Legacy K: what publishing a revision draft changes in the definition the gate runs —
 *  `changedFields` names the differing definition fields (`binding`, `params_schema`,
 *  `result_mapping`, `mode`, `reversibility`, `blast_radius` for an ssh binding); the params lists
 *  say which params were added, removed or changed (the draft's side). A param is changed when
 *  anything in its own schema (its type included) or whether it is required differs. Governance
 *  fields are `governanceChange`'s. */
export const OperationDefinitionChangeWireSchema = z
  .object({
    changedFields: z.array(z.string()),
    paramsAdded: z.array(OperationParamSummaryWireSchema),
    paramsRemoved: z.array(OperationParamSummaryWireSchema),
    paramsChanged: z.array(OperationParamSummaryWireSchema),
  })
  .strict();
export type OperationDefinitionChangeWire = z.infer<typeof OperationDefinitionChangeWireSchema>;

export const OperationSummaryWireSchema = z
  .object({
    gatekeeperId: z.string(),
    name: z.string(),
    mode: OperationModeSchema,
    blastRadius: BlastRadiusSchema,
    autoApprovable: z.boolean(),
    version: z.number().int().positive(),
    status: PublishableStatusSchema,
    /** S8 W3-K1 (leftover 81): absent (never an empty string) for an Operation with no description
     *  — mirrors `OperationSchema.description`'s own optionality (action-description.ts). */
    description: z.string().optional(),
    /** STATUS leftover 123: the principal that proposed this row (a gate's imported manifest: the
     *  owner who imported it) — whose it is under D-24, so the console offers "edit description"
     *  only where the caller may edit. Absent on a legacy row with no recorded proposer. */
    proposedBy: z.string().optional(),
    /** R-19 (D-17): present only on a `draft` whose identity has a `published` version — what
     *  publishing this draft would change on the version in effect (`before` = that version,
     *  `after` = this draft), with the kernel's direction. The catalog confirms a non-`neutral`
     *  change before it publishes. */
    governanceChange: OperationGovernanceChangeWireSchema.optional(),
    /** Legacy K (UX acceptance of #538): on the same drafts as `governanceChange` — what
     *  publishing it changes in the definition the gate runs, so the catalog can show what a
     *  revision is before it is published. Absent when either version's definition does not parse. */
    definitionChange: OperationDefinitionChangeWireSchema.optional(),
    /** Legacy J (console G4, legacy 219): the params this version's definition declares that only
     *  the gate sets — the same judgment `publish_operation` refuses with 400 `gate_owned_params`.
     *  Absent when there are none. On a draft it says why the draft cannot be published; on a
     *  published row (published before the check existed) the gate refuses every call that passes
     *  one of them. */
    gateOwnedParams: z.array(GateOwnedParamWireSchema).optional(),
    /** Legacy 465: the top-level params this version's `params_schema` declares, by name (stored
     *  definitions do not keep their authored order). `[]` when it declares none; absent when its
     *  stored `params_schema` cannot be read as one. */
    params: z.array(OperationParamSummaryWireSchema).optional(),
    /** UX acceptance of #573 P3-1: who wrote this version — `import` for the gate's own manifest,
     *  `agent` / `human` for a proposal. Absent on a legacy row with none recorded. A held draft
     *  the gate never wrote is told apart from one the gate stopped announcing by this. */
    origin: z.enum(['import', 'agent', 'human']).optional(),
    /** Review #493 on #583 (P2): on a `draft` only — the digest of everything this draft says (its
     *  whole definition, governance fields and description included, and who wrote it). A draft is
     *  revised in place at the same version (its proposer re-proposing, a gate re-import), so the
     *  version alone does not name what the reader looked at: `discard_operation_draft` and
     *  `publish_operation` (legacy 300) require this back, and either refuses 409 `draft_changed`
     *  when the draft is no longer the one shown. Opaque to the console. */
    draftDigest: z.string().optional(),
    /** Legacy 801: on a `draft` whose definition carries suspected credential values, how many —
     *  the count `publish_operation` checks (it then needs `credentialsReviewed: true`), and why a
     *  bulk publish (`publish_manifest`, `enable_gate_instance`) leaves an import-origin draft
     *  unpublished and lists it in `credentialDrafts`. Never where or what. Absent when there are
     *  none, and on a published or deprecated version. */
    suspectedSecretValues: z.number().int().positive().optional(),
    /** S11 「门确认不存在」 A: on an observe-class Operation whose binding declares them, the
     *  target's answers that mean "does not exist" — the gate answers such a call `absent` instead
     *  of failing it. Absent when none is declared. */
    absentAnswers: OperationAbsentAnswersWireSchema.optional(),
    /** S11 「门确认不存在」 B-a: on a published (or deprecated) version that declares
     *  `absentAnswers`, who confirmed at publish that the gate's credentials can see what such a
     *  call looks up — so the declared answers come only when it does not exist. Absent on a draft,
     *  on a version that declares none, and on one published before the confirmation existed. */
    absentAnswersReview: OperationAbsentAnswersReviewWireSchema.optional(),
    /** S11 GO12: on an execute-class Operation that declares one, the one instance a call acts on
     *  (`OperationSchema.target`): its calls wait only for earlier calls on the same instance and
     *  for those on the whole Gatekeeper. Absent: a call waits for every earlier call of its
     *  Gatekeeper. */
    target: z
      .object({ objectType: z.string(), params: z.array(z.string()) })
      .strict()
      .optional(),
  })
  .strict();
export type OperationSummaryWire = z.infer<typeof OperationSummaryWireSchema>;

/** Legacy 674: a gate the workspace connected itself that the platform suspended — when, and the
 *  reason the administrator gave (absent when none). Who suspended it stays on the platform side:
 *  the workspace asks a platform administrator, whoever it was. */
export const GatekeeperPlatformSuspensionWireSchema = z
  .object({ suspendedAt: z.string(), reason: z.string().optional() })
  .strict();
export type GatekeeperPlatformSuspensionWire = z.infer<
  typeof GatekeeperPlatformSuspensionWireSchema
>;

/** C-011: `get_gatekeeper` while the workspace's owner has the gate detached — since when, and the
 *  name of the owner who did it. */
export const GatekeeperDetachmentWireSchema = z
  .object({ detachedAt: z.string(), detachedByName: z.string() })
  .strict();
export type GatekeeperDetachmentWire = z.infer<typeof GatekeeperDetachmentWireSchema>;

/** `get_gatekeeper`'s result: the summary plus its Operations and a live health probe. */
export const GatekeeperDetailWireSchema = GatekeeperSummaryWireSchema.extend({
  operations: z.array(OperationSummaryWireSchema),
  /** The gate's own `/gate/health`, probed for this read. Legacy 872: absent while the platform
   *  suspends this self-connected gate (`platformSuspension`) — the kernel does not contact it on
   *  the workspace's behalf then, and no call to it gets through whatever it would answer. C-011:
   *  absent the same way while the gate is detached (`detachment`). */
  health: z.enum(['ok', 'misconfigured', 'unreachable', 'unauthorized']).optional(),
  /** Legacy 1185: the Operations the gate says its own configuration refuses, of those the caller
   *  sees in `operations`. Only when `health` is `misconfigured`; absent then too when the caller
   *  sees none of them. */
  unusableOperations: z.array(z.string()).optional(),
  /** Legacy 215: from the same live probe — `declared` when the gate says it refuses every call
   *  whose `operationDigest` is not its own definition's (legacy K; the gate's own word);
   *  `undeclared` when it answered without saying so — either a gate on `gatekeeper-base` from
   *  v0.46.0 up to legacy 215, which checks without saying so, or one on an earlier base or not
   *  built on it, which does not check and may run its own definition whatever was approved; the
   *  platform cannot tell which. Calls to it are not refused for it. Absent when the gate gave no
   *  answer, or was not asked (`health` absent). */
  operationDigestCheck: z.enum(['declared', 'undeclared']).optional(),
  /** Legacy 674: present only while the platform suspends this self-connected gate. Its
   *  Operations stay listed — kept, and refused on every call until it is resumed. */
  platformSuspension: GatekeeperPlatformSuspensionWireSchema.optional(),
  /** C-011: present only while the workspace's owner has this gate detached. Its Operations stay
   *  listed the same way — kept, and refused on every call until an owner reattaches it. */
  detachment: GatekeeperDetachmentWireSchema.optional(),
  /** Legacy 701: the address the kernel calls this gate at, user info, query and fragment cut out
   *  — for a workspace owner only (absent for anyone else, and for a platform-catalog gate, whose
   *  address is the platform instance's). */
  endpoint: z.string().optional(),
  /** Legacy 701: the open proposal to move this self-connected gate to a new address, awaiting a
   *  platform administrator — for a workspace owner only, absent when there is none. */
  pendingAddressChange: GateAddressChangeWireSchema.optional(),
  /** Legacy 715: how the gate's latest proposal that is no longer open ended — applied, rejected
   *  (with the administrator's reason), withdrawn or expired — for a workspace owner only, absent
   *  when the gate never had one. Present alongside `pendingAddressChange` when a newer proposal
   *  is open. */
  lastAddressChangeOutcome: GateAddressChangeOutcomeWireSchema.optional(),
});
export type GatekeeperDetailWire = z.infer<typeof GatekeeperDetailWireSchema>;

export const OperationStatsWireSchema = z
  .object({
    gatekeeperId: z.string(),
    operationName: z.string().min(1),
    calls: z.number().int().nonnegative(),
    approved: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    autoApproved: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    lastCalledAt: z.string(),
  })
  .strict();

/** `propose_operation`'s result (operation-manifest-handlers.ts). */
export const OperationProposeResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    name: z.string(),
    version: z.number().int().positive(),
    status: PublishableStatusSchema,
    draftOf: z.string().nullable(),
    /** R-19 (D-17): what publishing this draft would change on the identity's `published` version
     *  (`null` when there is none). The onboarding wizard confirms a non-`neutral` change before
     *  its `publish_operation` step. */
    governanceChange: OperationGovernanceChangeWireSchema.nullable(),
    /** Review #493 on #583: the draft just written, as `OperationSummaryWire.draftDigest` names it
     *  — the wizard hands it to its `publish_operation` step, so a draft replaced in between (a
     *  gate re-import writes over any pending draft) is refused rather than published unseen. */
    draftDigest: z.string(),
  })
  .strict();

/** `publish_operation`'s result — the published draft's own full definition (operation-manifest-
 *  handlers.ts's own doc comment: "the owner ... must be able to see exactly what was just
 *  published"). `operation` reuses the pre-existing `OperationSchema` (action-description.ts) —
 *  that schema's own snake_case fields (`params_schema`, `blast_radius`, ...) are the Gatekeeper
 *  manifest wire format (§7.4/§7.5), a separate, already-established contract, not a DB-row leak;
 *  left as-is, out of this task's vocabulary-normalization scope. */
export const OperationPublishResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    name: z.string(),
    version: z.number().int().positive(),
    status: PublishableStatusSchema,
    origin: z.enum(['import', 'agent', 'human']).nullable(),
    proposedBy: z.object({ id: z.string(), kind: PrincipalKindSchema }).strict().nullable(),
    operation: OperationSchema,
    supersedes: z.string().nullable(),
    /** S11 「门确认不存在」 B-a: the confirmation this publish recorded (or a ChangePlan revision
     *  carried) for the version's `absentAnswers`; `null` when it declares none. */
    absentAnswersReview: OperationAbsentAnswersReviewWireSchema.nullable(),
  })
  .strict();

/** `deprecate_operation`'s result. Legacy 423: `version` is the version deprecated — the one live
 *  when the kernel locked it, which is a newer one than the caller looked at when a publish
 *  committed in between. */
export const OperationDeprecateResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    name: z.string(),
    version: z.number().int().positive(),
    status: PublishableStatusSchema,
  })
  .strict();
export type OperationDeprecateResultWire = z.infer<typeof OperationDeprecateResultWireSchema>;

/** `discard_operation_draft`'s result (legacy 278): the exact draft version that was marked
 *  `discarded` (`OperationStatus`) — kept as a row, left out of every directory read. */
export const OperationDiscardResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    name: z.string(),
    version: z.number().int().positive(),
    status: z.literal('discarded'),
  })
  .strict();
export type OperationDiscardResultWire = z.infer<typeof OperationDiscardResultWireSchema>;

/** `update_operation_description`'s result (S8 W3-K1, leftover 81) — the Operation's new
 *  description, so the catalog row can refresh without a full reload. */
export const UpdateOperationDescriptionResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    name: z.string(),
    description: z.string(),
  })
  .strict();

/** `publish_manifest`'s result. */
export const PublishManifestResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    publishedOperationNames: z.array(z.string()),
    skippedDraftOperationNames: z.array(z.string()),
    /** Legacy J: the gate's own drafts left unpublished because they declare a gate-owned param. */
    gateOwnedParamDrafts: z.array(GateOwnedParamDraftWireSchema),
    /** S11 「门确认不存在」 B-a: the gate's own drafts left unpublished because they declare answers
     *  that mean "does not exist" — each needs a person's confirmation on `publish_operation`. */
    absentAnswerDrafts: z.array(AbsentAnswerDraftWireSchema),
    /** Legacy 198: the gate's own drafts left unpublished because their definitions carry
     *  suspected credential values — each needs `publish_operation` with `credentialsReviewed`. */
    credentialDrafts: z.array(CredentialDraftWireSchema),
  })
  .strict();
export type PublishManifestResultWire = z.infer<typeof PublishManifestResultWireSchema>;

/** `mint_connection_secret`'s result (R-01) — shown once, never audited. */
export const MintConnectionSecretResultWireSchema = z
  .object({ connectionSecret: z.string() })
  .strict();
export type MintConnectionSecretResultWire = z.infer<typeof MintConnectionSecretResultWireSchema>;

/** `rotate_connection_secret`'s result (R-01) — shown once, never audited. */
export const RotateConnectionSecretResultWireSchema = z
  .object({ gatekeeperId: z.string(), connectionSecret: z.string() })
  .strict();
export type RotateConnectionSecretResultWire = z.infer<
  typeof RotateConnectionSecretResultWireSchema
>;

/** `create_connection`'s result (connection-handlers.ts's `createConnectionHandler`). */
export const CreateConnectionResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    importedOperationNames: z.array(z.string()),
    skippedOperationNames: z.array(z.string()),
    connectionRequestId: z.string().nullable(),
  })
  .strict();
