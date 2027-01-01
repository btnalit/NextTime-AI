import { GateAbsenceSchema, OperationSchema } from '@nexttime/shared';
import { z } from 'zod';

/**
 * The Gatekeeper wire protocol (design doc §5.1.4, §7.5): `describe_operations` / `observe` /
 * `simulate` / `apply` / `revert` / `health`, exposed by `server.ts` under `POST /gate/<op>` (a
 * GET for `describe_operations`/`health`, which carry no body). Every request/response shape here
 * is a Zod schema — the kernel's `adapters/gatekeeper-client` validates against the same shapes
 * (imported from this package) so the two sides can never silently drift.
 *
 * `params`/`data` are `unknown` at this layer: a request's `params` is validated against the
 * *invoked Operation's own* `params_schema` (JSON Schema, not Zod — see `params-validation.ts`)
 * inside `GatekeeperBase`, not here.
 */

export const ObservedFactCandidateSchema = z.object({
  objectType: z.string(),
  identity: z.record(z.string(), z.unknown()),
  properties: z.record(z.string(), z.unknown()).optional(),
});
export type ObservedFactCandidate = z.infer<typeof ObservedFactCandidateSchema>;

export const OnBehalfOfSchema = z.string().min(1).optional();

/** Legacy K: the digest of the Operation definition the kernel approved (`operation-digest.ts`).
 *  Optional in the shape, so a gate can name a call that left it out: `GatekeeperBase` refuses
 *  every observe / simulate / apply / revert without one (409 `operation_definition_mismatch`).
 *  A gate built on an older `gatekeeper-base` drops the field and checks nothing. */
export const OperationDigestSchema = z.string().min(1).optional();

// -------------------------------------------------------------------------------------------
// describe_operations
// -------------------------------------------------------------------------------------------

export const DescribeOperationsRequestSchema = z.object({}).strict();
export type DescribeOperationsRequest = z.infer<typeof DescribeOperationsRequestSchema>;

export const DescribeOperationsResponseSchema = z.object({
  operations: z.array(OperationSchema),
});
export type DescribeOperationsResponse = z.infer<typeof DescribeOperationsResponseSchema>;

// -------------------------------------------------------------------------------------------
// observe
// -------------------------------------------------------------------------------------------

export const ObserveRequestSchema = z.object({
  operation: z.string().min(1),
  params: z.unknown().optional(),
  onBehalfOf: OnBehalfOfSchema,
  operationDigest: OperationDigestSchema,
});
export type ObserveRequest = z.infer<typeof ObserveRequestSchema>;

export const ObserveResponseSchema = z.object({
  data: z.unknown().optional(),
  observedFacts: z.array(ObservedFactCandidateSchema).optional(),
  /** S11 「门确认不存在」: the target answered with what the Operation declares means "does not
   *  exist" (`GatekeeperBase`'s `declaredAbsence`) — on the envelope only, never inside `data`;
   *  `data` is then `null`. The kernel accepts it only when the published definition declares that
   *  very answer. A gate built on an older `gatekeeper-base` never sends it. */
  absent: GateAbsenceSchema.optional(),
});
export type ObserveResponse = z.infer<typeof ObserveResponseSchema>;

// -------------------------------------------------------------------------------------------
// simulate — a transport-specific dry-run description when available, else the would-be
// command/request without executing (design doc §7.5, S2.4 deliverable A).
// -------------------------------------------------------------------------------------------

export const SimulateRequestSchema = z.object({
  operation: z.string().min(1),
  params: z.unknown().optional(),
  onBehalfOf: OnBehalfOfSchema,
  operationDigest: OperationDigestSchema,
});
export type SimulateRequest = z.infer<typeof SimulateRequestSchema>;

export const SimulateResponseSchema = z.object({
  /** Human-readable description of what `apply` would do — always present. */
  description: z.string(),
  /** Transport-specific structured detail (e.g. the resolved HTTP method+URL, the rendered
   *  command argv, the classified ssh command) when the transport can produce one. */
  detail: z.unknown().optional(),
});
export type SimulateResponse = z.infer<typeof SimulateResponseSchema>;

// -------------------------------------------------------------------------------------------
// apply — idempotent by `actionRequestId` (design doc §5.1.4 Gatekeeper protocol "apply 幂等").
// docs/wire-contract-conventions.md §1 vocabulary table (2026-09-08 decision): this is the
// execution-preemption key derived from the ActionRequest's own id, not a caller-supplied
// dedupe token — `idempotencyKey` is reserved for `request_action`'s own request-dedupe param
// (packages/shared/src/capabilities.ts), a different key at a different layer. Renamed from
// `idempotencyKey` (field name unchanged in meaning — still the gate's own idempotency-store
// key — only the name, to stop the two concepts sharing one word).
// -------------------------------------------------------------------------------------------

export const ApplyRequestSchema = z.object({
  operation: z.string().min(1),
  params: z.unknown().optional(),
  onBehalfOf: OnBehalfOfSchema,
  actionRequestId: z.string().min(1),
  operationDigest: OperationDigestSchema,
});
export type ApplyRequest = z.infer<typeof ApplyRequestSchema>;

/** Legacy 287: `gate/apply_lookup` — what this gate holds for an `apply` with these fields, read
 *  from its idempotency store only (no definition is checked: the answer is whatever ran). Its
 *  answer is `ApplyResponse` (`replayed: true`) or the error the `apply` would answer with now;
 *  404 `apply_not_received` when no call for the key ran here. */
export const ApplyLookupRequestSchema = ApplyRequestSchema.omit({ operationDigest: true });
export type ApplyLookupRequest = z.infer<typeof ApplyLookupRequestSchema>;

export const ApplyResponseSchema = z.object({
  data: z.unknown().optional(),
  observedFacts: z.array(ObservedFactCandidateSchema).optional(),
  /** `true` when this response was served from the idempotency store rather than freshly
   *  executed (a repeat `apply` for the same `actionRequestId`). */
  replayed: z.boolean(),
});
export type ApplyResponse = z.infer<typeof ApplyResponseSchema>;

// -------------------------------------------------------------------------------------------
// revert
// -------------------------------------------------------------------------------------------

export const RevertRequestSchema = z.object({
  operation: z.string().min(1),
  params: z.unknown().optional(),
  onBehalfOf: OnBehalfOfSchema,
  /** The `actionRequestId` of the `apply` call being reverted, when known — same rename as
   *  `ApplyRequestSchema.actionRequestId` above, for the same reason. */
  actionRequestId: z.string().min(1).optional(),
  operationDigest: OperationDigestSchema,
});
export type RevertRequest = z.infer<typeof RevertRequestSchema>;

export const RevertResponseSchema = z.object({
  data: z.unknown().optional(),
});
export type RevertResponse = z.infer<typeof RevertResponseSchema>;

// -------------------------------------------------------------------------------------------
// health
// -------------------------------------------------------------------------------------------

export const HealthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  detail: z.string().optional(),
  /** Legacy 215: this gate says it refuses every observe / simulate / apply / revert whose
   *  `operationDigest` is not the digest of the definition it runs (`GatekeeperBase`, legacy K).
   *  A gate that does not say so is marked as not having declared it, and still called: one on
   *  `gatekeeper-base` from v0.46.0 up to legacy 215 checks without saying so; one on an earlier
   *  base, or not built on it, does not check. */
  checksOperationDigest: z.literal(true).optional(),
  /** Legacy 1185: the names of the Operations this gate's own configuration refuses whatever their
   *  params are (an ssh gate whose command policy has no rule for them). Present, and `status`
   *  `degraded`, only when there are some. */
  unusableOperations: z.array(z.string()).optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

// -------------------------------------------------------------------------------------------
// connected-accounts (S2.13, design doc §5.1.4 ConnectedAccount, §11 "凭证只在门"): a write-only
// store keyed by `onBehalfOf` — no endpoint ever reads a credential back out (server.ts's own doc
// comment). The kernel's `create_connection`/`connect_gatekeeper` capability handlers
// (application/gateway/connection-handlers.ts) are the only intended caller. Legacy 513 adds one
// kernel-only question on its own path, `credential-presence`: which credential mode the gate
// runs in and, in `connected_account` mode, whether a slot holds anything — a boolean, nothing
// of what it holds.
// -------------------------------------------------------------------------------------------

export const CredentialPresenceRequestSchema = z.object({ onBehalfOf: z.string().min(1) }).strict();
export type CredentialPresenceRequest = z.infer<typeof CredentialPresenceRequestSchema>;

export const CredentialPresenceResponseSchema = z.discriminatedUnion('credentialMode', [
  z.object({ credentialMode: z.literal('shared') }).strict(),
  z.object({ credentialMode: z.literal('connected_account'), present: z.boolean() }).strict(),
]);
export type CredentialPresenceResponse = z.infer<typeof CredentialPresenceResponseSchema>;

export const StoreConnectedAccountRequestSchema = z.object({
  onBehalfOf: z.string().min(1),
  credential: z.record(z.string(), z.unknown()),
});
export type StoreConnectedAccountRequest = z.infer<typeof StoreConnectedAccountRequestSchema>;

export const StoreConnectedAccountResponseSchema = z.object({ stored: z.literal(true) });
export type StoreConnectedAccountResponse = z.infer<typeof StoreConnectedAccountResponseSchema>;

export const DeleteConnectedAccountRequestSchema = z.object({
  onBehalfOf: z.string().min(1),
});
export type DeleteConnectedAccountRequest = z.infer<typeof DeleteConnectedAccountRequestSchema>;

export const DeleteConnectedAccountResponseSchema = z.object({ deleted: z.literal(true) });
export type DeleteConnectedAccountResponse = z.infer<typeof DeleteConnectedAccountResponseSchema>;
