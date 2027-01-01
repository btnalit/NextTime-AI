import { createHash } from 'node:crypto';
import {
  type GatekeeperDetachPreviewWire,
  type GatekeeperDetachResultWire,
  type GatekeeperReattachResultWire,
  gateDetachedDecisionReason,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { rejectPendingActionRequestsOfGate } from '../../governance/approval/index.js';
import {
  revokeGatekeeperGrants,
  revokeWorkspaceEntrySessionHandles,
} from '../../governance/capability/index.js';
import type { ConnectionRequestKind } from '../../governance/connections/index.js';
import {
  GatekeeperDetachedError,
  GatekeeperNotFoundError,
  type GatekeeperRecord,
  closeGateDetachment,
  findOpenGateDetachment,
  getGatekeeper,
  lockSelfConnectionState,
  openGateDetachment,
} from '../../governance/gatekeepers/index.js';
import { turnOffGateAutoApprovals } from '../../governance/policy/index.js';
import { currentPrincipalId } from '../chat/index.js';
import {
  type SelfConnectionRow,
  assertSelfConnectionNotSuspended,
  canonicalJson,
  findGateLinkByGatekeeper,
  findOpenGateAddressChange,
  findSelfConnection,
  gateAddressChangeExpired,
  lockGateInstanceAvailabilityShared,
  settleGateAddressChange,
} from '../gates/index.js';
import type { CapabilityHandler, CapabilityHandlerContext } from './capability-handler.js';
import {
  assertConnectorAllowsSelfConnection,
  assertEndpointIsNotAPlatformGate,
  auditTrialSelfConnect,
  connectionAddressDeps,
} from './connection-handlers.js';
import { type GateDependents, readGateDependents } from './gate-dependents.js';
import { requireAvailable } from './gate-instance-handlers.js';

/**
 * application/gateway/gate-detachment-handlers (C-011, docs/console/backend-requests.md §7.7): a
 * workspace's owner detaches a gate the workspace no longer needs, and can reattach it.
 *
 *   preview_gatekeeper_detach (owner, writes nothing)
 *     → detach_gatekeeper (owner) ⇄ reattach_gatekeeper (owner)
 *
 * What detaching means (`governance/gatekeepers/detachments.ts`, core 0075): the workspace stops
 * using the whole gate. Revoking its Grants alone would not do it — observing needs none — and
 * turning the platform's instance off would stop it for every workspace. So:
 *
 *   - every call to the gate from this workspace is refused, on every path, by the same check that
 *     applies the platform's own cut-offs (`operationPlatformStatus`);
 *   - what authorizes a call ends with it, in its own tables: the Grants are revoked, the
 *     auto-approvals turned off, the requests awaiting a decision rejected, an open proposal to move
 *     the gate withdrawn. None of it comes back with the gate;
 *   - nothing is deleted, and the gate is not contacted: what it holds (a member's credential) is
 *     cleared at the gate, by whoever holds it there.
 *
 * Detaching takes authority away, so its owner needs nobody else. Reattaching gives the gate's
 * observe-class Operations back to the workspace's agents, which is what connecting it gave, so it
 * passes what connecting it anew would ({@link assertMayReattach}) — a connector the platform has
 * closed since stays closed.
 *
 * Both write under the gate's `change` lock (`lockSelfConnectionState`), so a call that checked the
 * gate was attached — a new request, Grant or auto-approval — has committed and is ended here, or
 * waits and is refused.
 */

const STATUS_OF = {
  gatekeeper_name_mismatch: 400,
  gatekeeper_detach_preview_changed: 409,
  gatekeeper_not_detached: 409,
} as const;
type GateDetachmentErrorCode = keyof typeof STATUS_OF;

/** Mapped to `status` and `code` by interfaces/http/capability-route and interfaces/ws/rpc. */
export class GateDetachmentError extends Error {
  readonly code: GateDetachmentErrorCode;
  readonly status: 400 | 409;
  readonly gatekeeperId: string;
  constructor(code: GateDetachmentErrorCode, gatekeeperId: string, message: string) {
    super(message);
    this.name = 'GateDetachmentError';
    this.code = code;
    this.status = STATUS_OF[code];
    this.gatekeeperId = gatekeeperId;
  }
}

/** Binds a detach to what its owner previewed. Goals and requests are left out: they move on by
 *  themselves while the owner reads, and the detach ends or refuses whatever there is of them. */
function previewDigestOf(gatekeeper: GatekeeperRecord, dependents: GateDependents): string {
  const { goals: _goals, actionRequests: _actionRequests, ...bound } = dependents;
  return createHash('sha256')
    .update(
      canonicalJson({ gatekeeperId: gatekeeper.gatekeeperId, name: gatekeeper.name, ...bound }),
    )
    .digest('hex');
}

async function requireAttached(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<GatekeeperRecord> {
  const gatekeeper = await getGatekeeper(client, workspaceId, gatekeeperId);
  if (!gatekeeper) throw new GatekeeperNotFoundError(gatekeeperId);
  if (await findOpenGateDetachment(client, workspaceId, gatekeeper.gatekeeperId)) {
    throw new GatekeeperDetachedError(gatekeeper.gatekeeperId);
  }
  if (!(await findGateLinkByGatekeeper(client, workspaceId, gatekeeper.gatekeeperId))) {
    await requireSelfConnection(client, workspaceId, gatekeeper.gatekeeperId);
  }
  return gatekeeper;
}

/** The record of a gate the workspace connected itself. Every gate has that or a link to a platform
 *  instance; one with neither is refused here, as an error, because a call reads whether its gate is
 *  detached from those two (`gates/store.ts`): detaching it would end nothing. */
async function requireSelfConnection(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<SelfConnectionRow> {
  const connection = await findSelfConnection(client, workspaceId, gatekeeperId);
  if (!connection) throw new Error(`Gatekeeper ${gatekeeperId} has no origin record`);
  return connection;
}

const callerOf = async (client: PoolClient, ctx: CapabilityHandlerContext | undefined) =>
  ctx?.principalId || (await currentPrincipalId(client));

/** `preview_gatekeeper_detach(gatekeeperId)` — human, owner. Writes nothing. */
export const previewGatekeeperDetachHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
) => {
  const gatekeeper = await requireAttached(
    client,
    workspaceId,
    (params as { gatekeeperId: string }).gatekeeperId,
  );
  const dependents = await readGateDependents(client, workspaceId, gatekeeper.gatekeeperId);
  const result: GatekeeperDetachPreviewWire = {
    gatekeeperId: gatekeeper.gatekeeperId,
    name: gatekeeper.name,
    ...dependents,
    previewDigest: previewDigestOf(gatekeeper, dependents),
  };
  return { result, resourceType: 'gatekeeper', resourceId: gatekeeper.gatekeeperId };
};

/** Withdraws the gate's open proposal to move it, if there is one — one past its expiry is recorded
 *  as expired, as `withdraw_gate_address_change` does. Returns the proposal withdrawn. */
async function withdrawOpenAddressChange(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
  withdrawnBy: string,
): Promise<string | null> {
  const open = await findOpenGateAddressChange(client, workspaceId, gatekeeperId);
  if (!open) return null;
  const settled = (await gateAddressChangeExpired(client, open))
    ? await settleGateAddressChange(client, workspaceId, open.id, { status: 'expired' })
    : await settleGateAddressChange(client, workspaceId, open.id, {
        status: 'withdrawn',
        withdrawnBy,
      });
  return settled?.status === 'withdrawn' ? settled.id : null;
}

/** `detach_gatekeeper(gatekeeperId, confirmName, previewDigest)` — human, owner. */
export const detachGatekeeperHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const input = params as { gatekeeperId: string; confirmName: string; previewDigest: string };
  const detachedBy = await callerOf(client, ctx);
  await lockSelfConnectionState(client, workspaceId, input.gatekeeperId, 'change');
  const gatekeeper = await requireAttached(client, workspaceId, input.gatekeeperId);
  const { gatekeeperId, name } = gatekeeper;
  if (input.confirmName.trim() !== name.trim()) {
    throw new GateDetachmentError(
      'gatekeeper_name_mismatch',
      gatekeeperId,
      `detach_gatekeeper: confirmName is not the name of Gatekeeper ${gatekeeperId} (preview_gatekeeper_detach's name)`,
    );
  }
  const dependents = await readGateDependents(client, workspaceId, gatekeeperId);
  if (previewDigestOf(gatekeeper, dependents) !== input.previewDigest) {
    throw new GateDetachmentError(
      'gatekeeper_detach_preview_changed',
      gatekeeperId,
      `detach_gatekeeper: what depends on Gatekeeper ${gatekeeperId} is not what was previewed any more — preview it again`,
    );
  }

  const detachedAt = await openGateDetachment(client, workspaceId, gatekeeperId, detachedBy);
  const revoked = await revokeGatekeeperGrants(client, workspaceId, gatekeeperId);
  const autoApprovalsTurnedOff = await turnOffGateAutoApprovals(client, workspaceId, {
    gatekeeperId,
    setBy: detachedBy,
  });
  const addressChangeId = await withdrawOpenAddressChange(
    client,
    workspaceId,
    gatekeeperId,
    detachedBy,
  );
  const rejected = await rejectPendingActionRequestsOfGate(client, workspaceId, {
    gatekeeperId,
    decidedBy: detachedBy,
    reason: gateDetachedDecisionReason(name),
  });
  // The platform's cut-offs do the same (`revokeEntryHandlesInWorkspace`): every entry agent's next
  // Turn is issued a Handle, and a tool list, without this gate.
  await revokeWorkspaceEntrySessionHandles(
    client,
    workspaceId,
    revoked.map((grant) => grant.principalId),
  );

  const result: GatekeeperDetachResultWire = {
    gatekeeperId,
    detachedAt: detachedAt.toISOString(),
    revokedGrantCount: revoked.length,
    autoApprovalsTurnedOff: [...autoApprovalsTurnedOff],
    rejectedActionRequestCount: rejected.length,
    addressChangeWithdrawn: addressChangeId !== null,
  };
  return {
    result,
    resourceType: 'gatekeeper',
    resourceId: gatekeeperId,
    auditPayload: {
      detached: {
        name,
        revokedGrants: revoked.map(({ id, principalId }) => ({ id, principalId })),
        autoApprovalsTurnedOff: [...autoApprovalsTurnedOff],
        rejectedActionRequestIds: [...rejected],
        ...(addressChangeId !== null ? { withdrawnAddressChangeId: addressChangeId } : {}),
        stillNamedBy: {
          workers: dependents.workers.map(({ id, version }) => ({ id, version })),
          procedures: dependents.procedures.map(({ id, version }) => ({ id, version })),
          scheduledTaskIds: dependents.scheduledTasks.map(({ id }) => id),
          goalIds: dependents.goals.map(({ id }) => id),
        },
      },
    },
  };
};

/**
 * What connecting this gate anew would check, as of now. A catalog gate: the platform still offers
 * its instance (`requireAvailable`, under the availability lock `enable_gate_instance` takes). One
 * the workspace connected itself: not suspended, its connector still `self_serve`, its address
 * neither a platform gate's nor one the kernel may no longer call (`create_connection`'s checks —
 * the secret and the published Operations are the ones it had, so those are not asked again).
 */
async function assertMayReattach(
  client: PoolClient,
  workspaceId: string,
  gatekeeper: GatekeeperRecord,
  linkedGateId: string | null,
  principalId: string,
): Promise<void> {
  if (linkedGateId !== null) {
    await requireAvailable(client, linkedGateId);
    return;
  }
  const { gatekeeperId, endpoint } = gatekeeper;
  const connection = await requireSelfConnection(client, workspaceId, gatekeeperId);
  await assertSelfConnectionNotSuspended(client, workspaceId, gatekeeperId);
  const kind = connection.connector as ConnectionRequestKind;
  const { trialException } = await assertConnectorAllowsSelfConnection(
    client,
    workspaceId,
    kind,
    principalId,
  );
  await assertEndpointIsNotAPlatformGate(client, endpoint, 'reattach_gatekeeper');
  await connectionAddressDeps().outboundTargetGuard(endpoint, 'endpoint');
  if (trialException) {
    await auditTrialSelfConnect(client, workspaceId, principalId, {
      capability: 'reattach_gatekeeper',
      kind,
      connectorMode: trialException.connectorMode,
      resourceType: 'gatekeeper',
      resourceId: gatekeeperId,
    });
  }
}

/** `reattach_gatekeeper(gatekeeperId)` — human, owner. */
export const reattachGatekeeperHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { gatekeeperId } = params as { gatekeeperId: string };
  const reattachedBy = await callerOf(client, ctx);
  // The availability lock before the gate's own, as enabling takes them; the link never changes
  // once it is there.
  const link = await findGateLinkByGatekeeper(client, workspaceId, gatekeeperId);
  if (link) await lockGateInstanceAvailabilityShared(client, link.gateId);
  await lockSelfConnectionState(client, workspaceId, gatekeeperId, 'change');
  const gatekeeper = await getGatekeeper(client, workspaceId, gatekeeperId);
  if (!gatekeeper) throw new GatekeeperNotFoundError(gatekeeperId);
  const detachment = await findOpenGateDetachment(client, workspaceId, gatekeeperId);
  if (!detachment) {
    throw new GateDetachmentError(
      'gatekeeper_not_detached',
      gatekeeperId,
      `reattach_gatekeeper: Gatekeeper ${gatekeeperId} is not detached from this workspace`,
    );
  }
  await assertMayReattach(client, workspaceId, gatekeeper, link?.gateId ?? null, reattachedBy);
  const reattachedAt = await closeGateDetachment(client, workspaceId, gatekeeperId, reattachedBy);
  if (!reattachedAt) {
    throw new Error(`reattach_gatekeeper: ${gatekeeperId} was reattached inside its own lock`);
  }
  await revokeWorkspaceEntrySessionHandles(client, workspaceId);
  const result: GatekeeperReattachResultWire = {
    gatekeeperId,
    reattachedAt: reattachedAt.toISOString(),
  };
  return {
    result,
    resourceType: 'gatekeeper',
    resourceId: gatekeeperId,
    auditPayload: {
      reattached: {
        name: gatekeeper.name,
        detachedBy: detachment.detachedBy,
        detachedAt: detachment.detachedAt.toISOString(),
      },
    },
  };
};
