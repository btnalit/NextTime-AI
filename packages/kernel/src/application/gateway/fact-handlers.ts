import type { PoolClient } from 'pg';
import { endActivity, startActivity } from '../../substrate/epistemic/index.js';
import { type RetiredFactResult, SqlGraphStore } from '../../substrate/graph/index.js';
import { currentPrincipalId } from '../chat/index.js';
import type {
  CapabilityHandler,
  CapabilityHandlerContext,
  CapabilityHandlerResult,
} from './capability-handler.js';
import { servesPerson } from './credential-presence.js';
import { factRetireAuthorityOf, retireFactFor } from './fact-retire.js';
import { assertMetaOntologyHandleWriteAllowed } from './meta-ontology-guard.js';
import { assertActivityStartedByCaller } from './provenance-anchor-guard.js';
import { toWireFact } from './resource-wire.js';

/**
 * application/gateway/fact-handlers: `assert_fact` / `supersede_fact` / `invalidate_fact` — thin
 * wrappers over `substrate/graph`'s `GraphStore.assertFact`/`supersedeFact`/`invalidateFact` (S3.3
 * dispatch: "replace the AssertFactWriteNotImplementedError stub with a real write through the
 * graph store — single Fact, honours I4 and the caller's epistemic derivation"; "thin wrappers
 * over the store with the existing lifecycle rules").
 *
 * Deliberately thin: this file does no deduplication, no same-edge lookup, no conflict reasoning
 * of its own — every call maps 1:1 onto exactly one `GraphStore` write, whatever that store's own
 * current behavior is (today: always inserts; S3.2, landing in parallel, is expected to extend
 * `assertFact`/`supersedeFact` themselves with same-source/cross-source semantics — this file does
 * not anticipate or duplicate that). The one caller-side batching/idempotency policy this task
 * does add (same-source supersede-or-noop across repeated collector runs) lives in
 * `ingest-handlers.ts`'s `submit_observations` only, which has a real reason to need it (a
 * collector re-submitting the same structural fact on every run) — a single ad-hoc `assert_fact`
 * call has no such repetition to guard against, so it always writes exactly what it is asked to
 * write.
 *
 * I16 (meta-ontology guard, S2.6): a caller that is not a person — a Handle, or a service's API
 * key — naming a meta-ontology ObjectType (`WorkerDefinition`/`Gatekeeper`/`Operation`/
 * `Capability`/`Skill`/`Procedure`) as either endpoint is rejected before any write. Applied to
 * `assert_fact`/`supersede_fact` on the ids the call names, and (legacy 1127) to `invalidate_fact`
 * on the Fact's own endpoints: taking such a relationship away is as much a write to it as adding
 * one, so it too is a person's.
 *
 * Whose Facts the last two may retire (legacy 1127, I5): `fact-retire.ts`.
 */

const graphStore = new SqlGraphStore();

interface AssertFactParams {
  readonly sourceObjectId: string;
  readonly targetObjectId: string;
  readonly linkType: string;
  readonly properties?: Record<string, unknown>;
  readonly activityId?: string;
  readonly validFrom?: string;
  readonly validUntil?: string | null;
  readonly confidence?: number;
}

interface SupersedeFactParams extends AssertFactParams {
  readonly factId: string;
  readonly reason?: string;
}

/** I16, for every caller that is not a person (`servesPerson` — a service's API key comes on the
 *  human channel too): `assertMetaOntologyHandleWriteAllowed` against every referenced Object that
 *  exists (an id naming no Object is not this guard's concern — the store's own FK constraint on
 *  `source_object_id`/`target_object_id` will reject it). */
async function guardReferencedObjectTypes(
  client: PoolClient,
  workspaceId: string,
  ctx: CapabilityHandlerContext | undefined,
  objectIds: readonly string[],
): Promise<void> {
  if (servesPerson(ctx)) return;
  for (const objectId of objectIds) {
    const object = await graphStore.getObject(client, workspaceId, objectId);
    if (object) assertMetaOntologyHandleWriteAllowed('handle', object.objectType);
  }
}

/** Resolves the Activity a single ad-hoc Fact write traces to (I3) — the caller's own
 *  `activityId` when given (its lifecycle stays the caller's to manage), or a fresh one this
 *  function starts and ends around just this one write. Returns `null` for `ownActivityId` when
 *  the caller supplied one, so the handler knows not to call `endActivity` on it. A given
 *  `activityId` must be one the caller started (R-02 / D-03, `provenance-anchor-guard.ts`):
 *  writing on someone else's Activity would borrow their origin and supersede their Fact without
 *  a Conflict (I5). */
async function resolveWriteActivity(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  capability: string,
  kind: string,
  given: string | undefined,
): Promise<{ readonly activityId: string; readonly ownActivityId: string | null }> {
  if (given) {
    await assertActivityStartedByCaller(client, workspaceId, capability, principalId, given);
    return { activityId: given, ownActivityId: null };
  }
  const activity = await startActivity(client, workspaceId, { kind, principalId });
  return { activityId: activity.id, ownActivityId: activity.id };
}

function toDateOrUndefined(value: string | undefined): Date | undefined {
  return value === undefined ? undefined : new Date(value);
}

function toValidUntil(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  return value === null ? null : new Date(value);
}

export const assertFactHandler: CapabilityHandler = async (client, workspaceId, rawParams, ctx) => {
  const params = rawParams as AssertFactParams;
  const principalId = ctx?.principalId ?? (await currentPrincipalId(client));

  await guardReferencedObjectTypes(client, workspaceId, ctx, [
    params.sourceObjectId,
    params.targetObjectId,
  ]);

  // Legacy 685: the Activity this call starts for itself is undone when the write turns out to be
  // the Fact already standing (`unchanged`) — it would trace nothing, and the call is already in
  // the audit. Started first all the same: the store reads it to tell whose write this is. A
  // caller's own `activityId` is theirs to manage and is never touched.
  const ownsActivity = params.activityId === undefined;
  if (ownsActivity) await client.query('savepoint assert_fact_own_activity');
  const { activityId, ownActivityId } = await resolveWriteActivity(
    client,
    workspaceId,
    principalId,
    'assert_fact',
    'meta.assert_fact',
    params.activityId,
  );

  const fact = await retireFactFor('assert_fact', () =>
    graphStore.assertFact(
      client,
      workspaceId,
      { id: principalId },
      {
        linkType: params.linkType,
        sourceObjectId: params.sourceObjectId,
        targetObjectId: params.targetObjectId,
        activityId,
        properties: params.properties,
        validFrom: toDateOrUndefined(params.validFrom),
        validUntil: toValidUntil(params.validUntil),
        confidence: params.confidence,
      },
    ),
  );

  if (ownActivityId && fact.unchanged) {
    await client.query('rollback to savepoint assert_fact_own_activity');
  } else if (ownActivityId) {
    await endActivity(client, workspaceId, ownActivityId, 'completed');
  }
  if (ownsActivity) await client.query('release savepoint assert_fact_own_activity');

  return { result: toWireFact(fact), resourceType: 'fact', resourceId: fact.id };
};

export const supersedeFactHandler: CapabilityHandler = async (
  client,
  workspaceId,
  rawParams,
  ctx,
) => {
  const params = rawParams as SupersedeFactParams;
  const principalId = ctx?.principalId ?? (await currentPrincipalId(client));

  await guardReferencedObjectTypes(client, workspaceId, ctx, [
    params.sourceObjectId,
    params.targetObjectId,
  ]);

  const { activityId, ownActivityId } = await resolveWriteActivity(
    client,
    workspaceId,
    principalId,
    'supersede_fact',
    'meta.supersede_fact',
    params.activityId,
  );

  const fact = await retireFactFor('supersede_fact', () =>
    graphStore.supersedeFact(
      client,
      workspaceId,
      { id: principalId },
      {
        factId: params.factId,
        authority: factRetireAuthorityOf(ctx),
        reason: params.reason,
        linkType: params.linkType,
        sourceObjectId: params.sourceObjectId,
        targetObjectId: params.targetObjectId,
        activityId,
        properties: params.properties,
        validFrom: toDateOrUndefined(params.validFrom),
        validUntil: toValidUntil(params.validUntil),
        confidence: params.confidence,
      },
    ),
  );

  if (ownActivityId) await endActivity(client, workspaceId, ownActivityId, 'completed');

  return {
    result: toWireFact(fact),
    resourceType: 'fact',
    resourceId: fact.id,
    ...overruledAudit(fact),
  };
};

/** What a person's ruling adds to its audit row: whose Fact it retired, when not their own. */
function overruledAudit(fact: RetiredFactResult): Pick<CapabilityHandlerResult, 'auditPayload'> {
  return fact.overruledOrigin === undefined
    ? {}
    : { auditPayload: { overruledOrigin: { ...fact.overruledOrigin } } };
}

export const invalidateFactHandler: CapabilityHandler = async (
  client,
  workspaceId,
  rawParams,
  ctx,
) => {
  const { factId, reason } = rawParams as { factId: string; reason?: string };
  const principalId = ctx?.principalId ?? (await currentPrincipalId(client));
  const authority = factRetireAuthorityOf(ctx);

  if (authority === 'own_origin') {
    const { sourceObjectId, targetObjectId } = await graphStore.getFactForUpdate(
      client,
      workspaceId,
      factId,
    );
    await guardReferencedObjectTypes(client, workspaceId, ctx, [sourceObjectId, targetObjectId]);
  }

  const fact = await retireFactFor('invalidate_fact', () =>
    graphStore.invalidateFact(
      client,
      workspaceId,
      { id: principalId },
      { factId, authority, reason },
    ),
  );

  return {
    result: toWireFact(fact),
    resourceType: 'fact',
    resourceId: fact.id,
    ...overruledAudit(fact),
  };
};
