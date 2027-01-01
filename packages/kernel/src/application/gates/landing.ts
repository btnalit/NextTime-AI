import type { GateInstanceWire, Operation, PrincipalKind } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  type ConnectionRequestKind,
  type ConnectionRequestRow,
  claimConnectionRequest,
  markConnectionRequestCompleted,
  redactConnectionAddress,
} from '../../governance/connections/index.js';
import {
  type AbsentAnswerDraft,
  type CredentialDraft,
  type GateOwnedParamDraft,
  type GatekeeperByEndpointEntry,
  closeGateDetachment,
  findGatekeepersByEndpoint,
  findOpenGateDetachment,
  importManifest,
  normalizeGateEndpoint,
  publishImportedDrafts,
  registerGatekeeper,
} from '../../governance/gatekeepers/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { endActivity, startActivity } from '../../substrate/epistemic/index.js';
import { enqueue } from '../../substrate/outbox/index.js';
import {
  deleteSelfConnection,
  findSelfConnection,
  insertSelfConnection,
  lockSelfConnectionState,
} from './self-connections.js';
import { insertGateLink } from './store.js';

/**
 * application/gates/landing: **the one landing path** (S10 W2 P0b; leftover 73's root fix) — the
 * only code that puts a Gatekeeper into a workspace. Both ways in call it:
 *
 *   - `catalog` — `enable_gate_instance` (application/gateway/gate-instance-handlers.ts): a
 *     platform gate instance the administrator enabled and adopted the manifest of (R-18);
 *   - `self` — `create_connection` (application/gateway/connection-handlers.ts): a gate the
 *     workspace runs itself, under the generic connector of its kind in `self_serve` (D-19), with
 *     its own connection secret (D-01).
 *
 * The CLI `register-gatekeeper` was the third way and is gone: it wrote a Gatekeeper with no origin
 * and no audit row (STATUS leftover 123, L1-14 remainder). Whatever the source, one landing does,
 * in one transaction: one Activity; `registerGatekeeper` (or, for the catalog, the existing
 * Gatekeeper at the same endpoint — leftover 73); `importManifest` (origin `import`); the
 * source's publish rule; **the origin record** — a `workspace_gate_links` row for the catalog, a
 * `workspace_self_connections` row for a self connection (core 0045), so every Gatekeeper has
 * exactly one, and the platform's rules (`readGatekeeperPlatformPolicy`) reach every Gatekeeper;
 * the request card resolved (self); `ConnectionCreated`.
 *
 * What differs by source, and stays different on purpose:
 *   - **publish**: the catalog publishes what it imported (`publishImportedDrafts` — an
 *     administrator adopted that manifest and the owner previewed it); a self connection's import
 *     stays draft until an owner publishes it in the catalog (I17), and a later re-sync of it opens
 *     revisions for anything it loosens (legacy 214, `refreshOperationGovernance` source `'gate'`);
 *   - **an endpoint that already has a Gatekeeper**: the catalog links it (leftover 73 — the caller
 *     decides which one with `resolveGateLinkTarget` and passes it as `existing`); a self connection
 *     is refused (`endpoint_already_connected`): its gate carries one connection secret, and the
 *     existing Gatekeeper re-syncs with `preview_gatekeeper_resync` / rotates with
 *     `rotate_connection_secret` instead. A second Gatekeeper at the same address was the duplicate
 *     leftover 73 was about.
 *
 * Linking an existing Gatekeeper that the workspace connected itself (its address became a platform
 * instance's, or a registration from the removed CLI) converts its origin: the self-connection row
 * is deleted and the link written, with a `gatekeeper.self_connection_linked` audit row. A
 * suspended self connection is never converted (`self_connection_suspended`): the platform cut it
 * off, and enabling a catalog instance must not be a way around that. One the workspace's own owner
 * detached (C-011) is reattached by it: `reattach_gatekeeper` refuses an address that is a platform
 * gate's, and the owner enabling the instance passes what reattaching a catalog gate asks.
 *
 * Preconditions stay with the callers, before any I/O they would gate: the connector mode (D-19),
 * the catalog address guard, the connection secret and the outbound-target predicate (R-01, R-27)
 * for `create_connection`; the instance's availability and the manifest digest (R-18) for
 * `enable_gate_instance`. The landing re-checks what it writes against: the endpoint (self), the
 * self-connection state (catalog link).
 */

export interface LandingActor {
  readonly id: string;
  readonly kind: PrincipalKind;
}

export interface CatalogLandingSource {
  readonly kind: 'catalog';
  /** An available instance (`requireAvailable`, gate-instance-handlers.ts). */
  readonly instance: GateInstanceWire;
  /** The instance's manifest in effect, read under the caller's digest check (R-18). */
  readonly operations: readonly Operation[];
  /** The one existing Gatekeeper at the instance's endpoint to link (`resolveGateLinkTarget`), or
   *  `null` to register a new one. */
  readonly existing: GatekeeperByEndpointEntry | null;
}

export interface SelfLandingSource {
  readonly kind: 'self';
  /** The generic connector of the gate's transport kind — the one the caller checked `self_serve`. */
  readonly connector: ConnectionRequestKind;
  readonly target: string;
  readonly endpoint: string;
  readonly connectionSecretSalt: string;
  readonly operations: readonly Operation[];
  /** The `request_connection` card this resolves, when there is one. */
  readonly connectionRequestId?: string;
}

export type LandingSource = CatalogLandingSource | SelfLandingSource;

export interface LandingResult {
  readonly gatekeeperId: string;
  /** Catalog: the existing Gatekeeper at the endpoint was linked instead of registering one. */
  readonly linkedExisting: boolean;
  /** Catalog: that existing Gatekeeper was a self connection, whose origin row was replaced. */
  readonly convertedSelfConnection: boolean;
  readonly importedOperationNames: readonly string[];
  readonly skippedOperationNames: readonly string[];
  /** Catalog only (a self connection publishes nothing). */
  readonly publishedOperationNames: readonly string[];
  readonly gateOwnedParamDrafts: readonly GateOwnedParamDraft[];
  /** Catalog only: imported drafts declaring answers that mean "does not exist", left for a person
   *  to publish confirming them (S11 「门确认不存在」 B-a). */
  readonly absentAnswerDrafts: readonly AbsentAnswerDraft[];
  /** Catalog only: imported drafts carrying suspected credential values, left for a person to
   *  publish confirming them (legacy 198). */
  readonly credentialDrafts: readonly CredentialDraft[];
  /** Self: the resolved `request_connection` card, when one was given. */
  readonly connectionRequest: ConnectionRequestRow | null;
}

export class GatekeeperLandingRefusedError extends Error {
  readonly code: 'endpoint_already_connected' | 'self_connection_suspended';
  readonly gatekeeperId: string;
  /** `endpoint_already_connected`: the Gatekeeper already at that address, by the name its card
   *  shows, so the console can say which system it is (UX acceptance of #620, P2-3) — redacted
   *  as every reader of a Gatekeeper name gets it (`findGatekeepersByEndpoint`). */
  readonly gatekeeperName: string | null;
  constructor(
    code: GatekeeperLandingRefusedError['code'],
    gatekeeperId: string,
    message: string,
    gatekeeperName: string | null = null,
  ) {
    super(message);
    this.name = 'GatekeeperLandingRefusedError';
    this.code = code;
    this.gatekeeperId = gatekeeperId;
    this.gatekeeperName = gatekeeperName;
  }
}

/**
 * The self-connection rule on an address (module doc comment): refused when this workspace already
 * has a Gatekeeper at `endpoint` (same comparison as leftover 73's association,
 * `findGatekeepersByEndpoint`). `create_connection` calls it before any network I/O; the landing
 * calls it again under its lock, where it decides.
 */
export async function assertEndpointFreeForSelfConnection(
  client: PoolClient,
  workspaceId: string,
  endpoint: string,
): Promise<void> {
  const [existing] = await findGatekeepersByEndpoint(client, workspaceId, endpoint);
  if (!existing) return;
  throw new GatekeeperLandingRefusedError(
    'endpoint_already_connected',
    existing.gatekeeperId,
    `this workspace already has Gatekeeper "${existing.name}" (${existing.gatekeeperId}) at endpoint "${endpoint}" — re-sync it (preview_gatekeeper_resync) or give its gate a new secret (rotate_connection_secret), or reattach it if it was detached (reattach_gatekeeper), instead of connecting it again`,
    existing.name,
  );
}

/** Refuses linking (or re-syncing) a self-connected Gatekeeper the platform suspended (module doc
 *  comment). The previews call it too, so they never offer what the write would refuse. */
export async function assertSelfConnectionNotSuspended(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<void> {
  // Held to the end of the caller's transaction: a suspension waits for it, so the answer below
  // stays true while the caller acts on it (`lockSelfConnectionState`).
  await lockSelfConnectionState(client, workspaceId, gatekeeperId, 'check');
  const selfConnection = await findSelfConnection(client, workspaceId, gatekeeperId);
  if (selfConnection?.suspendedAt) throw selfConnectionSuspended(gatekeeperId);
}

function selfConnectionSuspended(gatekeeperId: string): GatekeeperLandingRefusedError {
  return new GatekeeperLandingRefusedError(
    'self_connection_suspended',
    gatekeeperId,
    `Gatekeeper ${gatekeeperId} is a self connection the platform administrator suspended — it cannot be linked to a platform gate instance, re-synced or reattached until the administrator resumes it`,
  );
}

/** Serializes everything that puts a self connection at one address of a workspace — the
 *  landing, and (legacy 701) an approved address change moving one there — so the
 *  `assertEndpointFreeForSelfConnection` each makes under it is exact. Held to the end of the
 *  caller's transaction. */
export async function lockSelfConnectionEndpoint(
  client: PoolClient,
  workspaceId: string,
  endpoint: string,
): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtext($1::text))', [
    `land_self:${workspaceId}:${normalizeGateEndpoint(endpoint)}`,
  ]);
}

export async function landGatekeeper(
  client: PoolClient,
  workspaceId: string,
  actor: LandingActor,
  source: LandingSource,
): Promise<LandingResult> {
  if (source.kind === 'self') {
    // Serializes self connections to one address in this workspace, so the check below is exact.
    await lockSelfConnectionEndpoint(client, workspaceId, source.endpoint);
    await assertEndpointFreeForSelfConnection(client, workspaceId, source.endpoint);
  }
  const connectionRequest =
    source.kind === 'self' && source.connectionRequestId
      ? await claimConnectionRequest(client, workspaceId, source.connectionRequestId)
      : null;

  let convertedSelfConnection = false;
  if (source.kind === 'catalog' && source.existing) {
    // As a change, not a check: its origin is replaced below, and a detachment of it closed.
    await lockSelfConnectionState(client, workspaceId, source.existing.gatekeeperId, 'change');
    await assertSelfConnectionNotSuspended(client, workspaceId, source.existing.gatekeeperId);
  }

  const activity = await startActivity(
    client,
    workspaceId,
    source.kind === 'catalog'
      ? {
          kind: 'governance.enable_gate_instance',
          principalId: actor.id,
          metadata: source.existing
            ? {
                gateId: source.instance.gateId,
                linkedExisting: true,
                gatekeeperId: source.existing.gatekeeperId,
              }
            : { gateId: source.instance.gateId },
        }
      : {
          kind: 'governance.create_connection',
          principalId: actor.id,
          metadata: { kind: source.connector, target: source.target },
        },
  );

  let gatekeeperId: string;
  if (source.kind === 'catalog' && source.existing) {
    // No `registerGatekeeper` — no new Gatekeeper, no new `ConnectedSystem` (leftover 73). The
    // existing Object's name / target / transportKind are left as they were.
    gatekeeperId = source.existing.gatekeeperId;
  } else if (source.kind === 'catalog') {
    const { instance } = source;
    ({ gatekeeperId } = await registerGatekeeper(client, workspaceId, {
      name: instance.displayName,
      transportKind: instance.transportKind,
      target: instance.target || instance.displayName,
      endpoint: instance.endpoint,
      activityId: activity.id,
      registeredBy: actor,
    }));
  } else {
    ({ gatekeeperId } = await registerGatekeeper(client, workspaceId, {
      name: source.target,
      transportKind: source.connector,
      target: source.target,
      endpoint: source.endpoint,
      connectionSecretSalt: source.connectionSecretSalt,
      activityId: activity.id,
      registeredBy: actor,
    }));
  }

  const imported = await importManifest(client, workspaceId, {
    gatekeeperId,
    operations: source.operations,
    proposedBy: actor,
    activityId: activity.id,
  });
  const published =
    source.kind === 'catalog'
      ? await publishImportedDrafts(client, workspaceId, gatekeeperId, imported.imported)
      : {
          publishedOperationNames: [],
          gateOwnedParamDrafts: [],
          absentAnswerDrafts: [],
          credentialDrafts: [],
        };

  // The origin record — exactly one per Gatekeeper.
  let resolvedRequest: ConnectionRequestRow | null = null;
  if (source.kind === 'catalog') {
    // The link first: core 0045 lets a workspace delete its self-connection row only once the
    // Gatekeeper has a link, so it never drops out of the platform's view (#620 review P3-1).
    await insertGateLink(client, {
      workspaceId,
      gateId: source.instance.gateId,
      gatekeeperObjectId: gatekeeperId,
      enabledBy: actor.id,
    });
    const before = source.existing
      ? await findSelfConnection(client, workspaceId, gatekeeperId)
      : null;
    if (before) {
      // `assertSelfConnectionNotSuspended` holds the suspension off until this commits; should
      // the row still be undeletable (RLS: only unsuspended rows of a linked Gatekeeper) — a
      // suspension that skipped that lock — linking anyway would put a catalog link next to a
      // suspended connection (#620 review M1): refuse, so the whole landing rolls back.
      if (!(await deleteSelfConnection(client, workspaceId, gatekeeperId))) {
        throw selfConnectionSuspended(gatekeeperId);
      }
      convertedSelfConnection = true;
      const detachment = await findOpenGateDetachment(client, workspaceId, gatekeeperId);
      if (detachment) await closeGateDetachment(client, workspaceId, gatekeeperId, actor.id);
      await writeAudit(client, {
        workspaceId,
        actorPrincipalId: actor.id,
        action: 'gatekeeper.self_connection_linked',
        resourceType: 'gatekeeper',
        resourceId: gatekeeperId,
        payload: {
          gateId: source.instance.gateId,
          connector: source.instance.connector,
          selfConnection: {
            connector: before.connector,
            target: redactConnectionAddress('target', before.target),
            endpoint: redactConnectionAddress('endpoint', before.endpoint),
            connectedBy: before.connectedBy,
            connectedAt: before.connectedAt.toISOString(),
          },
          ...(detachment
            ? {
                reattached: {
                  detachedBy: detachment.detachedBy,
                  detachedAt: detachment.detachedAt.toISOString(),
                },
              }
            : {}),
        },
      });
    }
  } else {
    await insertSelfConnection(client, {
      workspaceId,
      gatekeeperObjectId: gatekeeperId,
      connector: source.connector,
      target: source.target,
      endpoint: source.endpoint,
      connectedBy: actor.id,
    });
    if (connectionRequest) {
      resolvedRequest = await markConnectionRequestCompleted(client, workspaceId, {
        connectionRequestId: connectionRequest.id,
        gatekeeperId,
        completedBy: actor.id,
      });
    }
  }
  await endActivity(client, workspaceId, activity.id, 'completed');

  await enqueue(client, {
    type: 'ConnectionCreated',
    workspaceId,
    gatekeeperId,
    kind: source.kind === 'catalog' ? source.instance.transportKind : source.connector,
    target:
      source.kind === 'catalog'
        ? source.instance.target || source.instance.displayName
        : source.target,
  });

  return {
    gatekeeperId,
    linkedExisting: source.kind === 'catalog' && source.existing !== null,
    convertedSelfConnection,
    importedOperationNames: imported.imported.map((record) => record.name),
    skippedOperationNames: imported.skipped.map((entry) => entry.name),
    publishedOperationNames: published.publishedOperationNames,
    gateOwnedParamDrafts: published.gateOwnedParamDrafts,
    absentAnswerDrafts: published.absentAnswerDrafts,
    credentialDrafts: published.credentialDrafts,
    connectionRequest: resolvedRequest,
  };
}
