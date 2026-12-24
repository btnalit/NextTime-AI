import type { ChatRow } from '../../application/chat/index.js';
import type { QuotaRow } from '../../application/task/index.js';
import type { CapabilityGrantRow } from '../../governance/capability/index.js';
import {
  type ConnectionCredentialField,
  type ConnectionRequestRow,
  redactConnectionAddress,
  redactConnectionAddressesIn,
} from '../../governance/connections/index.js';
import type { AutoApproveConsent, PolicyRow } from '../../governance/policy/index.js';
import type { AuditRecordRow } from '../../substrate/audit/index.js';
import type { ExplainResult, SourceRow } from '../../substrate/epistemic/index.js';
import type { Fact, GraphObject } from '../../substrate/graph/index.js';
import { shownAuditRecordPayload } from './audit-copy.js';

/**
 * application/gateway/resource-wire: the wire-projection functions for every resource whose own
 * DB-row-shaped type (`substrate/graph/store.ts`'s `GraphObject`/`Fact`, `substrate/audit/
 * writer.ts`'s `AuditRecordRow`, `application/chat/service.ts`'s `ChatRow`,
 * `governance/capability/grants.ts`'s `CapabilityGrantRow`, `governance/policy/policies.ts`'s
 * `PolicyRow`, `application/task/quotas.ts`'s `QuotaRow`, `governance/connections/types.ts`'s
 * `ConnectionRequestRow`) carries a real `Date` — S3.7 wire fix (docs/wire-contract-conventions.md
 * §1 "`*At` 一律 ISO 8601 UTC 字符串"): before this file, `get_object`/`search`/`state_at`/
 * `get_entry_context`/`find_operations`/`audit_query`/`reconstruct`/`list_chats`/`new_chat`/
 * `list_grants`/`grant_capability`/`revoke_capability`/`connect_gatekeeper`/`list_policies`/
 * `set_policy`/`set_auto_approved_action_kind`/`set_quota`/`list_connection_requests` each handed
 * `dispatchCapability` the raw internal row object, `Date` fields and all — never visible as a
 * real behavior difference on the actual wire (`JSON.stringify` already turns a `Date` into an ISO
 * string), but a real inconsistency against every other handler in this file's sibling
 * `action-request-wire.ts`/`toWireTask`/`toWireWorkerDefinition`/... convention, and one this
 * task's own `resultSchema`/`KERNEL_VALIDATE_RESULTS` machinery needs a single, honest shape to
 * validate against. One function per resource, application layer, same convention as
 * `action-request-wire.ts` — reused by every handler that returns that resource.
 *
 * `toWirePolicy` additionally renames `PolicyRow.actionKind` (bare string, matches the
 * `policies.action_kind` DB column — used pervasively that way inside `governance/policy`/
 * `governance/approval`, unaffected) to `actionKindTag` at this wire boundary only — §1's
 * vocabulary table reserves bare `actionKind` for the `{tag,label}` ActionDescription display
 * object (`packages/shared/src/wire/governance.ts`'s `PolicyWireSchema` has the fuller note).
 */

/** The Object types the kernel writes for a connection, and which of their fields every read
 *  shows through `redactConnectionAddress` (by the rule of the field named): the addresses — where
 *  a gate is reached (#620 review M2) — and the names, since a self-connected gate and its system
 *  are named after the target its owner typed (application/gates/landing.ts, review #493 P2). One
 *  written before legacy 186 can still carry a credential: `scrub-raw-secrets` rewrites the names
 *  and the system's address to what this shows (`gatekeeperNames`, `connectedSystems`, legacy 384)
 *  and only counts a Gatekeeper's own address for its owner (`gatekeeperAddresses`) — the gate is
 *  called at it. A text search matches these fields as shown, never as stored (shown-search.ts,
 *  legacy 387). */
const CONNECTION_OBJECT_FIELDS: Readonly<
  Record<
    string,
    {
      readonly properties: Readonly<Record<string, ConnectionCredentialField>>;
      readonly identityKey: Readonly<Record<string, ConnectionCredentialField>>;
    }
  >
> = {
  Gatekeeper: {
    properties: { target: 'target', endpoint: 'endpoint', name: 'target' },
    identityKey: {},
  },
  ConnectedSystem: {
    properties: { target: 'target', name: 'target' },
    identityKey: { name: 'target' },
  },
};

/** The Object types `displayedObject` shows other than as stored — what a text search must match
 *  on as shown (legacy 387, shown-search.ts). */
export const CONNECTION_OBJECT_TYPES: readonly string[] = Object.keys(CONNECTION_OBJECT_FIELDS);

function redactedFields<T extends Record<string, unknown>>(
  values: T,
  fields: Readonly<Record<string, ConnectionCredentialField>>,
): T {
  const shown: Record<string, unknown> = { ...values };
  for (const [field, rule] of Object.entries(fields)) {
    const value = shown[field];
    if (typeof value === 'string') shown[field] = redactConnectionAddress(rule, value);
  }
  return shown as T;
}

/** `object` as every read shows it — `toWireObject`, and the display names `traverse`,
 *  `list_facts` and `resolve_refs` derive from it (`objectDisplayName`). */
export function displayedObject(object: GraphObject): GraphObject {
  const fields = CONNECTION_OBJECT_FIELDS[object.objectType];
  if (!fields) return object;
  return {
    ...object,
    identityKey: object.identityKey && redactedFields(object.identityKey, fields.identityKey),
    properties: redactedFields(object.properties, fields.properties),
  };
}

export function toWireObject(object: GraphObject) {
  const shown = displayedObject(object);
  return {
    id: shown.id,
    objectType: shown.objectType,
    identityKey: shown.identityKey,
    properties: shown.properties,
    createdAt: shown.createdAt.toISOString(),
    updatedAt: shown.updatedAt.toISOString(),
    lastObservedAt: shown.lastObservedAt ? shown.lastObservedAt.toISOString() : null,
  };
}

export function toWireFact(fact: Fact) {
  return {
    id: fact.id,
    linkType: fact.linkType,
    sourceObjectId: fact.sourceObjectId,
    targetObjectId: fact.targetObjectId,
    properties: fact.properties,
    validFrom: fact.validFrom.toISOString(),
    validUntil: fact.validUntil ? fact.validUntil.toISOString() : null,
    recordedAt: fact.recordedAt.toISOString(),
    supersededAt: fact.supersededAt ? fact.supersededAt.toISOString() : null,
    invalidatedAt: fact.invalidatedAt ? fact.invalidatedAt.toISOString() : null,
    invalidationReason: fact.invalidationReason,
    supersedesId: fact.supersedesId,
    epistemicStatus: fact.epistemicStatus,
    confidence: fact.confidence,
    activityId: fact.activityId,
    assertedBy: fact.assertedBy,
    verifiedBy: fact.verifiedBy,
    observationId: fact.observationId,
    lastObservationId: fact.lastObservationId,
    lastObservedAt: fact.lastObservedAt ? fact.lastObservedAt.toISOString() : null,
  };
}

/** `actingName`: what `actingNamesOf` (acting-names.ts) found for the row's session, if anything. */
export function toWireAuditRecord(row: AuditRecordRow, actingName: string | null) {
  return {
    id: row.id,
    actorPrincipalId: row.actorPrincipalId,
    action: row.action,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    // Legacy 420 / 376: the writers redact (`auditParams`, `redactedForAudit`); a row written
    // before they did, and text a handler kept as given, reads masked here
    // (`shownAuditRecordPayload`: gate addresses by the connection rule, then the value patterns).
    payload: shownAuditRecordPayload(row.payload),
    createdAt: row.createdAt.toISOString(),
    // Batch D3 (migration core 0054).
    actingThrough: row.actingThrough,
    actingSessionId: row.actingSessionId,
    // Legacy 666.
    actingName,
  };
}

export function toWireChat(row: ChatRow) {
  return {
    id: row.id,
    ownerPrincipalId: row.ownerPrincipalId,
    title: row.title,
    visibility: row.visibility,
    createdAt: row.createdAt.toISOString(),
    // S6-A chat lifecycle (wire/chat.ts `ChatWireSchema.archivedAt`): null = active.
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    // S8 W4 (audit C1, wire/chat.ts `ChatWireSchema.lastActivityAt`/`hasRunningTurn`).
    lastActivityAt: row.lastActivityAt.toISOString(),
    hasRunningTurn: row.hasRunningTurn,
    hasQueuedTurn: row.hasQueuedTurn,
    // S11 AA4c (wire/chat.ts `ChatWireSchema.agentKind`).
    agentKind: row.agentKind,
  };
}

export function toWireGrant(row: CapabilityGrantRow) {
  return {
    id: row.id,
    principalId: row.principalId,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    scope: row.scope,
    status: row.status,
    grantedBy: row.grantedBy,
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
  };
}

/** What `grant_capability` and `connect_gatekeeper` add to their own audit row (legacy 647):
 *  `alreadyGranted` when the scope was held — the call returned that grant and changed nothing —
 *  and `expiredGrantIds` when grants of it past their expiry were marked `expired` on the way. */
export function grantAuditPayload(
  created: boolean,
  expiredGrantIds: readonly string[],
): Record<string, unknown> {
  return {
    ...(created ? {} : { alreadyGranted: true }),
    ...(expiredGrantIds.length > 0 ? { expiredGrantIds: [...expiredGrantIds] } : {}),
  };
}

/** `inForce` (legacy 218): the version published on the rule's gate now, and whether an "always
 *  allow" rule was given for it — computed by the handler, which reads the Operation. */
export function toWirePolicy(
  row: PolicyRow,
  inForce: {
    readonly publishedOperationVersion: number | null;
    readonly autoApproveConsent: AutoApproveConsent;
  },
) {
  return {
    id: row.id,
    gatekeeperId: row.gatekeeperId,
    actionKindTag: row.actionKind,
    blastRadius: row.blastRadius,
    autoApprove: row.autoApprove,
    requesterCanApprove: row.requesterCanApprove,
    setBy: row.setBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    operationVersion: row.operationVersion,
    publishedOperationVersion: inForce.publishedOperationVersion,
    autoApproveConsent: inForce.autoApproveConsent,
  };
}

export function toWireQuota(row: QuotaRow) {
  return {
    key: row.key,
    value: row.value,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * S3.3 addition: `register_source`'s result projection. `name` is the `sources.name` column since
 * S5.3 (migration core 0028); a pre-0028 row whose name was left null by the backfill (a duplicate
 * within its kind) still projects the `metadata.name` it was written with, so nothing a caller
 * could read before disappears; `null` only when neither exists.
 */
export function toWireSource(row: SourceRow) {
  const name = row.name ?? (typeof row.metadata.name === 'string' ? row.metadata.name : null);
  return {
    id: row.id,
    kind: row.kind,
    name,
    ownerPrincipalId: row.ownerPrincipalId,
    visibility: row.visibility,
    uri: row.uri,
    metadata: row.metadata,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * A ConnectionRequest as every read shows it. Legacy 254 (governance 0047): a gate instance enable
 * request has no `target` and carries `gateInstance` — its gate id and the instance's display name
 * from `gateDisplayNames` (`readGateInstanceDisplayNames`; `null` once the platform deleted it) —
 * and a cancelled request says why and when (`cancelReason`, `cancelledAt`) when it was cancelled
 * after 0047.
 */
export function toWireConnectionRequest(
  row: ConnectionRequestRow,
  gateDisplayNames: ReadonlyMap<string, string> = new Map(),
) {
  // Shown as every gate address is (`redactConnectionAddress`): a request from before legacy 186
  // can still carry a credential (`scrub-raw-secrets` counts it, `connectionTargets`).
  const target = row.target === null ? null : redactConnectionAddress('target', row.target);
  return {
    id: row.id,
    status: row.status,
    kind: row.kind,
    ...(target !== null ? { target } : {}),
    // Legacy 247: a cut can leave no `[redacted]` in the address, so the reader is told.
    ...(target !== null && target !== row.target ? { targetRedacted: true as const } : {}),
    ...(row.gateInstanceId !== null
      ? {
          gateInstance: {
            gateId: row.gateInstanceId,
            displayName: gateDisplayNames.get(row.gateInstanceId) ?? null,
          },
        }
      : {}),
    requestedBy: row.requestedBy,
    gatekeeperId: row.gatekeeperId,
    completedBy: row.completedBy,
    requestedAt: row.requestedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    // S11 AA5a-1: only on a request an admin agent made (I-A7).
    ...(row.adminAgentSessionId !== null ? { adminAgentSessionId: row.adminAgentSessionId } : {}),
    ...(row.cancelReason !== null ? { cancelReason: row.cancelReason } : {}),
    ...(row.cancelledAt !== null ? { cancelledAt: row.cancelledAt.toISOString() } : {}),
  };
}

/**
 * Legacy 375: one `explain` step as every read shows it (`explain`, each step of `causal_chain`):
 * its Activity's `metadata` with every gate address in it — a string under a `target`, `endpoint`
 * or `manifestSource` key — as the connection rule shows it (`redactConnectionAddressesIn`). A
 * self connection's landing records the target its owner typed on its
 * `governance.create_connection` Activity (application/gates/landing.ts); one written before
 * legacy 186 can still carry a credential there. `scrub-raw-secrets` rewrites those rows to what
 * this shows (`connectionActivities`); until it has run, this is what keeps the copy from being
 * read. An address that carries nothing is kept as it is, so the step still says where the
 * connection points.
 *
 * Each key keeps its own rule, and the rule applies to every Activity's metadata, at any depth. A
 * cut address loses its whole query and fragment, harmless parameters too, and its userinfo. An
 * `endpoint` allows no query or fragment at all, so a URL under an `endpoint` key elsewhere — in
 * what a Worker reported as a `worker_result`'s evidence, say — reads without its query even when
 * that query carries nothing (`?page=2`). An `endpoint` or a `manifestSource` allows no user name
 * either (`https://u@h/x` reads `https://h/x`), while a `target` keeps one that comes alone
 * (`ssh://deploy@db-1…` reads as written) (legacy 789). That errs toward showing less; the stored
 * row keeps what was written.
 */
export function toWireExplainResult(step: ExplainResult): ExplainResult {
  if (step.activity === null) return step;
  const shown = redactConnectionAddressesIn(step.activity.metadata);
  if (shown.count === 0) return step;
  return {
    ...step,
    activity: { ...step.activity, metadata: shown.value as Record<string, unknown> },
  };
}
