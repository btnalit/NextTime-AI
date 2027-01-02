import { z } from 'zod';
import {
  ActionRequestFailureKindSchema,
  ActionRequestReconciliationSchema,
  ActionRequestStatusSchema,
  BlastRadiusSchema,
  GrantStatusSchema,
  PolicyDecisionSchema,
  PrincipalKindSchema,
  SessionKindSchema,
} from '../enums.js';
import { HANDLE_HOLDERS } from '../handle-token.js';
import { ActionRequestDecidersWireSchema } from './action-deciders.js';
import { FromTriggerWireSchema } from './trigger.js';

/**
 * wire/governance: ActionRequest / CapabilityGrant / Policy / Quota wire shapes
 * (docs/wire-contract-conventions.md §5, S3.7). `ActionRequestWireSchema` mirrors
 * `application/gateway/action-request-wire.ts`'s `toWireActionRequest` — the one existing
 * projection function this task's own conventions doc names as the model to follow — field for
 * field; `CapabilityGrantWireSchema`/`PolicyWireSchema`/`QuotaWireSchema` are new (S3.7 wire fix:
 * these three previously leaked their DB row's raw `Date` fields to `dispatchCapability`'s
 * caller — see PR body's wire-changes table).
 */

/** Legacy 287: an `executing` ActionRequest whose `gate/apply` got no answer — the connection
 *  broke after the request may have been sent, the call timed out, or the answer was not the
 *  gate's protocol. Whether it ran is unknown until the platform asks the gate (the
 *  stale-executing reaper, past its stale timeout); until then the row holds its Gatekeeper's
 *  queue (R-50). `since`: when the first such call was recorded. `reason`: the kernel's reason,
 *  as audited (`action_request.outcome_in_doubt`) and shown like `failureReason` (legacy 338):
 *  redacted, clipped to 1000 code points, unseen characters shown as `\u{XXXX}`, line breaks
 *  kept; `null` when none was recorded. */
export const ActionRequestOutcomeInDoubtWireSchema = z
  .object({
    since: z.string(),
    reason: z.string().nullable(),
  })
  .strict();
export type ActionRequestOutcomeInDoubtWire = z.infer<typeof ActionRequestOutcomeInDoubtWireSchema>;

/** Legacy 287: why an `approved` / `auto_approved` ActionRequest has not run — another row on the
 *  same Gatekeeper holds it back: an earlier one awaiting approval (`pending_approval`), or one
 *  still `executing` (R-50), and whether that one's outcome is in doubt. The `executing` one is
 *  usually earlier, but can be later when it started before this request committed (legacy 565:
 *  conflicting requests never run together, but not strictly in the order they were made). Only
 *  its status, never its id or content: the caller may not be allowed to see that row (I14). */
export const ActionRequestQueuedBehindWireSchema = z
  .object({
    status: z.enum(['pending_approval', 'executing']),
    outcomeInDoubt: z.boolean(),
    /** S11 GO12: `target` — the row that holds it back acts on the same instance (or holds back a
     *  row on it); `gate` — a row that acts on the whole Gatekeeper is in the way, or this row
     *  itself acts on the whole Gatekeeper. Optional for a reader of an older kernel. */
    scope: z.enum(['target', 'gate']).optional(),
  })
  .strict();
export type ActionRequestQueuedBehindWire = z.infer<typeof ActionRequestQueuedBehindWireSchema>;

/** S11 GO12: the one instance an ActionRequest acts on, recorded when it was made from the
 *  Operation version then published (`@nexttime/shared` `actionTargetOf`): it waits only for
 *  earlier requests on the same instance and for those on the whole Gatekeeper (and, legacy 565,
 *  for any such request already executing). `null` on the request: it acts on the whole
 *  Gatekeeper and waits for every earlier one (and any one already executing). */
export const ActionRequestTargetWireSchema = z
  .object({
    objectType: z.string(),
    identity: z.array(z.union([z.string(), z.number().int()])),
  })
  .strict();
export type ActionRequestTargetWire = z.infer<typeof ActionRequestTargetWireSchema>;

/** S11 GO3c: what was found about a `failed` + `outcome_unknown` ActionRequest
 *  (`ACTION_REQUEST_RECONCILIATION_VALUES`), and whether its requester then decided to run the same
 *  request again (`reexecute`: the step's next request with the same identity is a new
 *  ActionRequest, evaluated and approved like any other). Who decided, when and why is in the
 *  Decisions behind it and the request's audit records. */
export const ActionRequestReconciliationWireSchema = z
  .object({
    verdict: ActionRequestReconciliationSchema,
    reexecute: z.boolean(),
  })
  .strict();
export type ActionRequestReconciliationWire = z.infer<typeof ActionRequestReconciliationWireSchema>;

/** GO19b: what the plan said of an action the platform took for an operation step. `confirmedAt`:
 *  when the requester first confirmed a version of the plan with this step in it — `null` when nobody
 *  did: a scheduled task's run its requester did not revise, or a revision the platform accepted
 *  under the requester's leave.
 *  `settledSince`: the params it did not tell the value of, since they come from what an earlier
 *  step reported. */
export const PlannedActionWireSchema = z
  .object({
    confirmedAt: z.string().nullable(),
    settledSince: z.array(z.string()),
  })
  .strict();
export type PlannedActionWire = z.infer<typeof PlannedActionWireSchema>;

/** The goal step an ActionRequest was made in (legacy 1052, `ActionRequestWire.fromGoalStep`).
 *  `planned`: on the request an operation step is, never on one its step's Worker made. */
export const FromGoalStepWireSchema = z
  .object({
    goalRunId: z.string(),
    statement: z.string(),
    statementTruncated: z.boolean(),
    stepKey: z.string(),
    planned: PlannedActionWireSchema.optional(),
  })
  .strict();
export type FromGoalStepWire = z.infer<typeof FromGoalStepWireSchema>;

export const ActionRequestWireSchema = z
  .object({
    id: z.string(),
    status: ActionRequestStatusSchema,
    gatekeeperId: z.string(),
    actionKindTag: z.string(),
    resourceScope: z.string().nullable(),
    // S11 GO12: what it is queued against (`ActionRequestTargetWireSchema`). Optional for a
    // reader of an older kernel; absent there means the whole Gatekeeper.
    target: ActionRequestTargetWireSchema.nullable().optional(),
    blastRadius: BlastRadiusSchema,
    policyDecision: PolicyDecisionSchema.nullable(),
    approvalDecisionId: z.string().nullable(),
    awaitDecision: z.boolean(),
    onBehalfOf: z.string(),
    parentWorkerRunId: z.string().nullable(),
    actorRuntime: z.string(),
    params: z.record(z.string(), z.unknown()),
    requestedAt: z.string(),
    executingAt: z.string().nullable(),
    executedAt: z.string().nullable(),
    failedAt: z.string().nullable(),
    // S11 GO1: why a `failed` (or later `compensated`) row failed — `not_delivered` / `refused` /
    // `outcome_unknown` (`ACTION_REQUEST_FAILURE_KIND_VALUES`), the row's own column; `null` on
    // every other status.
    failureKind: ActionRequestFailureKindSchema.nullable(),
    // S11 GO3c: on a `failed` + `outcome_unknown` row that has been reconciled, what was found
    // (migrations/governance/0023). Absent until then, and on every other row.
    reconciliation: ActionRequestReconciliationWireSchema.optional(),
    // Nullable: rows written before migrations/governance/0007 have no value on file
    // (governance/approval/types.ts's own `ActionRequestRow.requesterCanApprove` doc comment).
    requesterCanApprove: z.boolean().nullable(),
    // S6-A C25 (docs/console-completion-plan.md §5.8, §6 `approve{reason?}`): the human decision
    // behind `approvalDecisionId`, read from the Approval Decision row (`decisions.rationale.reason`
    // / `decided_by` / `decided_at`) by the handlers that return decided rows (`approve`, `reject`,
    // `get_action`, `list_pending`, `list_action_requests` — application/gateway/handlers.ts's
    // `withApprovalDecision`). `null` = no human decision (pending, auto-approved, denied, expired,
    // or a reason-less decision for `decisionReason`). *Optional* because `request_action`'s own
    // result projections (request-action-handler.ts) are produced at request time, where no
    // decision can exist yet, and are not touched by this change — a consumer treats absence
    // exactly like `null`.
    decisionReason: z.string().nullable().optional(),
    decidedBy: z.string().nullable().optional(),
    decidedAt: z.string().nullable().optional(),
    // Decision 2026-10-09 "二次确认": how many suspected credential values `params` carries —
    // the count `approve` requires `credentialsReviewed: true` for (kernel governance/redaction/
    // credential-review.ts, the same detector that scrubs agent output). Absent when zero.
    suspectedSecretValues: z.number().int().positive().optional(),
    // Where in `params` they are: dot paths (`headers.Authorization`, `[i]` for array items, at
    // most 20) naming fields only, never a fragment of a value. Present exactly when the count is.
    suspectedSecretPaths: z.array(z.string()).max(20).optional(),
    // Legacy 287: why a row that has not finished is still waiting, derived on read by the
    // handlers that return listed / single rows (`withApprovalDecision`, as `decisionReason`).
    // `outcomeInDoubt`: set on an `executing` row whose `apply` got no answer, else `null`.
    // `queuedBehind`: set on an `approved` / `auto_approved` row that another row holds back,
    // else `null`. Optional for the same reason as `decisionReason`.
    outcomeInDoubt: ActionRequestOutcomeInDoubtWireSchema.nullable().optional(),
    queuedBehind: ActionRequestQueuedBehindWireSchema.nullable().optional(),
    // Legacy 329: on a `failed` / `compensated` row, the reason the kernel audited when it failed
    // — redacted like every audited reason, clipped to 1000 code points, unseen characters (bidi
    // overrides, zero-width and control characters) shown as `\u{XXXX}`; line breaks kept. `null`
    // when none was recorded or on any other status; absent from `request_action`'s own results.
    failureReason: z.string().nullable().optional(),
    // Legacy 339: `true` when `failureReason` is the head of a longer reason (it then ends in
    // `…`); the whole is in the request's `action_request.fail` audit record. `false` otherwise.
    failureReasonTruncated: z.boolean().optional(),
    // Legacy 218 / UX acceptance of #592 (P2-1): on a `pending_approval` row (the handlers that
    // add the decision fields) — the version of this Operation its gate publishes now (`null`: the
    // gate no longer publishes it), and whether this request was made against that definition.
    // "Always allow" from a request is accepted only when it was (409 `version_changed`, or 404
    // when nothing is published), and covers that version only. Absent on other rows.
    // Legacy 216: and which definition the request itself was made under — `requestDigest`, the
    // definition digest the request recorded and the executor tells the gate was approved (of the
    // version then published, or of the draft it was made against when none was; `null` when it
    // named no definition at all, and on a row from before digests were recorded), and
    // `requestVersion`, the newest version of this Operation on the gate published with that
    // definition (the published one when `requestIsCurrent`; `null` when none was — a draft not
    // yet published — or `requestDigest` is `null`). Optional only for readers built before them;
    // the kernel sets both wherever it sets `publishedDefinition`.
    publishedDefinition: z
      .object({
        version: z.number().int().positive().nullable(),
        requestIsCurrent: z.boolean(),
        requestDigest: z.string().nullable().optional(),
        requestVersion: z.number().int().positive().nullable().optional(),
      })
      .strict()
      .optional(),
    // Legacy 513: on a `pending_approval` row read by a person (`get_action`, `list_pending`),
    // whether the requester (`onBehalfOf`) has connected their own account on the request's gate
    // when that gate runs in `connected_account` mode — asked of the gate, a yes or no and nothing
    // else. `not_connected`: approving it, the gate would refuse the call
    // (`credential_unavailable`). Absent for a shared-credential gate, a gate that did not answer,
    // any other status, and every read an agent or a Handle makes.
    onBehalfOfAccount: z.enum(['connected', 'not_connected']).optional(),
    // C-006 (TR1 contract): the scheduled task (Trigger) run whose goal made this request. Absent
    // on every other request. Set from TR4 on.
    fromTrigger: FromTriggerWireSchema.optional(),
    // Legacy 1052 (C-006 TR4b): the goal step that made this request, so an approver who may not
    // open the goal (D-21) still reads what it is for — on every read of a request a step made
    // (`stepRunId`), absent on every other. `statement` is the goal's statement as every read shows
    // it (credentials masked), its first line, at most GOAL_STEP_STATEMENT_MAX_CHARS characters
    // with `…` where it was cut; `statementTruncated` when anything was left out. `stepKey` is the
    // step's key in the plan.
    fromGoalStep: FromGoalStepWireSchema.optional(),
  })
  .strict();
export type ActionRequestWire = z.infer<typeof ActionRequestWireSchema>;

/**
 * C-017: an ActionRequest as the person it was made for reads it (`list_my_action_requests`), to
 * follow it: where it stands, since when, who could decide it, and where it came from. A projection
 * of its own, not `ActionRequestWire` with fields left out: what an approver decides by is not
 * here — no `params`, no `target` (its identity values are taken from `params`), no failure text
 * (a gate's answer may repeat what it was sent) — and a field added there does not appear here.
 */
export const MyActionRequestWireSchema = z
  .object({
    id: z.string(),
    status: ActionRequestStatusSchema,
    gatekeeperId: z.string(),
    actionKindTag: z.string(),
    blastRadius: BlastRadiusSchema,
    requestedAt: z.string(),
    /** The person's decision: who, when, and the reason as every reader gets it — what its
     *  requester reads of that Decision anyway (`query_decisions`, legacy 421). `null` without one
     *  (still waiting, decided by policy, expired, withdrawn before anyone decided). */
    decidedBy: z.string().nullable(),
    decidedAt: z.string().nullable(),
    decisionReason: z.string().nullable(),
    executedAt: z.string().nullable(),
    failedAt: z.string().nullable(),
    failureKind: ActionRequestFailureKindSchema.nullable(),
    /** On a `pending_approval` row, else `null`. */
    deciders: ActionRequestDecidersWireSchema.nullable(),
    /** On an `executing` row whose call got no answer: since when nobody knows whether it ran
     *  (`ActionRequestWire.outcomeInDoubt`, without the audited reason). Else `null`. */
    outcomeInDoubt: z.object({ since: z.string() }).strict().nullable(),
    /** As on `ActionRequestWire`: another request holds this approved one back. */
    queuedBehind: ActionRequestQueuedBehindWireSchema.nullable(),
    /** The requester's own conversation it came from: the Turn that invoked the Worker, or the one
     *  the goal was proposed in. `null` when there was none. */
    chat: z.object({ id: z.string(), title: z.string().nullable() }).strict().nullable(),
    fromTrigger: FromTriggerWireSchema.optional(),
    fromGoalStep: FromGoalStepWireSchema.optional(),
  })
  .strict();
export type MyActionRequestWire = z.infer<typeof MyActionRequestWireSchema>;

export const CapabilityGrantWireSchema = z
  .object({
    id: z.string(),
    principalId: z.string(),
    resourceType: z.string(),
    resourceId: z.string().nullable(),
    scope: z.record(z.string(), z.unknown()),
    status: GrantStatusSchema,
    grantedBy: z.string(),
    createdAt: z.string(),
    revokedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
  })
  .strict();
export type CapabilityGrantWire = z.infer<typeof CapabilityGrantWireSchema>;

/** `list_policies`/`set_policy`/`set_auto_approved_action_kind` results (S3.7 wire fix, see PR
 *  body): the internal `PolicyRow.actionKind` (mirrors the `policies.action_kind` DB column, used
 *  pervasively that way inside `governance/policy`/`governance/approval`) is renamed to
 *  `actionKindTag` at this wire boundary only — §1's vocabulary table reserves the bare word
 *  `actionKind` for the `{tag,label}` ActionDescription display object; a policy row's action-kind
 *  is the bare tag string, so it gets the tag name (`application/gateway/resource-wire.ts`'s
 *  `toWirePolicy` does the rename; `governance/policy/policies.ts` itself is untouched).
 *  `gatekeeperId` (R-20 / D-15): the gate a gate-scoped rule applies to — "Always allow" writes
 *  only these — or `null` for a workspace-wide rule (every gate; it can only require approval). */
/** Legacy 218: whether a gate-scoped "always allow" still applies — see `PolicyWireSchema`. */
export const AutoApproveConsentSchema = z.enum(['current', 'definition_changed', 'not_recorded']);
export type AutoApproveConsent = z.infer<typeof AutoApproveConsentSchema>;

export const PolicyWireSchema = z
  .object({
    id: z.string(),
    gatekeeperId: z.string().nullable(),
    actionKindTag: z.string(),
    blastRadius: BlastRadiusSchema.nullable(),
    autoApprove: z.boolean(),
    requesterCanApprove: z.boolean().nullable(),
    setBy: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    // Legacy 218: an "always allow" (gate-scoped `autoApprove: true`) allows one definition of the
    // Operation — `operationVersion` is the published version it was given for (`null` on every
    // other rule, and on one written before the definition was recorded).
    // `publishedOperationVersion` is the version published on the gate now (`null` for a
    // workspace-wide rule or when none is). `autoApproveConsent` says whether the rule applies:
    // `current` (or not an "always allow"), `definition_changed` (another definition was
    // published since, or its blast radius went up — suspended until a person allows the current
    // one: the workspace-wide rule for the action kind applies, else the default, legacy 1251),
    // `not_recorded` (no definition on file — likewise suspended).
    operationVersion: z.number().int().positive().nullable(),
    publishedOperationVersion: z.number().int().positive().nullable(),
    autoApproveConsent: AutoApproveConsentSchema,
  })
  .strict();
export type PolicyWire = z.infer<typeof PolicyWireSchema>;

export const QuotaWireSchema = z
  .object({
    key: z.string(),
    value: z.number().nullable(),
    updatedBy: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type QuotaWire = z.infer<typeof QuotaWireSchema>;

/** `list_quotas` (`application/task/quotas.ts`'s `QuotaListEntry` — already wire-clean, distinct
 *  shape from `QuotaWireSchema` above: reports every known key, not only ones with an explicit
 *  override, plus whether the current value is an override or the compiled-in default).
 *  `used` and `resetsAt` (M2; CB2, console item C-032) are on a quota the workspace spends over a
 *  window, and always there, also when `value` is `null` (unlimited). Today that is only
 *  `task.daily_cost_budget_usd`: `used` is what its model calls cost since the last UTC midnight,
 *  in dollars, the sum that budget is compared with; `resetsAt` is the next UTC midnight, when that
 *  sum starts again. */
export const QuotaListEntryWireSchema = z
  .object({
    key: z.string(),
    value: z.number().nullable(),
    isDefault: z.boolean(),
    updatedBy: z.string().nullable(),
    updatedAt: z.string().nullable(),
    used: z.number().min(0).optional(),
    resetsAt: z.string().optional(),
  })
  .strict();
export type QuotaListEntryWire = z.infer<typeof QuotaListEntryWireSchema>;

/**
 * Legacy 168: one live Capability Handle as `list_handles` shows it — the caller's own (every
 * session kind), and for a workspace owner also those of the workspace's service Principals
 * (`issue_service_handle`) — not the platform's internal ones (`__…__`), so `onBehalfOfName` is
 * never an internal name. Never the token: the kernel keeps no copy of it, only this record
 * (`capability_handles`). `holder` follows from the session kind as everywhere
 * (`holderForSessionKind`): `container` for an entry agent's, a WorkerRun's or an admin agent's
 * Handle, which the platform holds and which ends with its conversation or Task; `bearer` for one
 * a client holds itself (`issue_handle`, `issue_service_handle`). `revocable`: whether this caller
 * may end it with `revoke_handle` — every bearer Handle listed here, never a container one.
 * `expiresAt` is the Handle's own expiry (a service session has none of its own).
 * `capabilities`: what it may call. `sessionShortId` and `sessionNote` are the session's, the unit
 * `revoke_handle` ends — so two rows of one session (a Handle and its attenuated children) carry
 * the same ones: the short id ({@link sessionShortId}), and the note the person gave when issuing
 * it (`issue_handle` / `issue_service_handle` `note`; null without one, and always for a
 * container-held session, which no person issues), shown as the kernel shows free text it keeps
 * as written (legacy 420): a character a reader cannot see as `\u{XXXX}`, a credential as
 * `[redacted]`.
 */
export const HandleWireSchema = z
  .object({
    jti: z.string(),
    sessionId: z.string(),
    sessionKind: SessionKindSchema,
    holder: z.enum(HANDLE_HOLDERS),
    onBehalfOf: z.string(),
    onBehalfOfKind: PrincipalKindSchema,
    onBehalfOfName: z.string().nullable(),
    issuedAt: z.string(),
    expiresAt: z.string(),
    capabilities: z.array(z.string()),
    revocable: z.boolean(),
    sessionShortId: z.string(),
    sessionNote: z.string().nullable(),
  })
  .strict();
export type HandleWire = z.infer<typeof HandleWireSchema>;

/**
 * Legacy 168: a session's short id — the first 8 hex digits of its id, lowercase — for a person
 * to tell two sessions apart in a list (two rows of the same kind, two service accounts of the same
 * name) and to match one against what they noted when issuing it. Derived from the session id,
 * which the issuance result and the list already carry: not a fragment of the token, and knowing
 * it grants nothing. Not unique: a reader that finds two equal ones in a list shows more of the
 * id; `revoke_handle` and every other call still take the full ids.
 */
export function sessionShortId(sessionId: string): string {
  return sessionId.replaceAll('-', '').slice(0, 8).toLowerCase();
}

/** Legacy 168: `revoke_handle` — the Handle's session ended, and with it every Handle issued
 *  under it (`revokedHandleCount`, this one included). */
export const RevokeHandleResultWireSchema = z
  .object({
    jti: z.string(),
    sessionId: z.string(),
    sessionKind: SessionKindSchema,
    revokedHandleCount: z.number().int().nonnegative(),
  })
  .strict();
export type RevokeHandleResultWire = z.infer<typeof RevokeHandleResultWireSchema>;
