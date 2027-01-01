import type { PoolClient } from 'pg';
import { lockSelfConnectionState } from './self-connection-lock.js';

/**
 * governance/gatekeepers/detachments (C-011, migration core 0075): the periods a workspace's owner
 * has a gate detached — one open `workspace_gate_detachments` row while it is, closed when the
 * owner reattaches it (`detach_gatekeeper` / `reattach_gatekeeper`,
 * application/gateway/gate-detachment-handlers.ts).
 *
 * "Detach" is the workspace's word on the whole gate. It is not the opposite of
 * `connect_gatekeeper`, which grants one Principal the gate (`revoke_capability` takes that back),
 * and not the platform's cut-off of a self connection (`suspend_self_connection`).
 *
 * What holds while a gate is detached:
 *   - every Operation of it is refused, on every call path (`operationPlatformStatus`,
 *     application/gates/store.ts), and the kernel does not contact it for the workspace, but to
 *     ask what became of a request it had already sent;
 *   - it holds no active Grant of its own and no auto-approval rule: detaching revokes them, and
 *     {@link assertGatekeeperAttached} refuses a new one — so reattaching brings none back;
 *   - a request made before it does not run any more, approved or not: those awaiting a decision are
 *     rejected as it is detached, and one approved and not started is refused when its turn comes —
 *     also when the gate is attached again by then ({@link gateDetachedSince}).
 *
 * {@link assertGatekeeperAttached} takes the gate's `check` lock and both writes here run under its
 * `change` lock, so what a check saw still holds when its transaction commits
 * (`self-connection-lock.ts`; the lock is per Gatekeeper, whatever its origin). Both are stamped with
 * the clock under that lock, not with `now()`, which is when the writer's transaction began: a
 * request that commits while the detach waits for the lock was made before it.
 */

/** Refused because the workspace's owner detached the gate. Mapped to 409 `gatekeeper_detached` by
 *  interfaces/http/capability-route and interfaces/ws/rpc. */
export class GatekeeperDetachedError extends Error {
  readonly code = 'gatekeeper_detached' as const;
  readonly gatekeeperId: string;
  constructor(gatekeeperId: string) {
    super(
      `Gatekeeper ${gatekeeperId} is detached from this workspace — a workspace owner reattaches it (reattach_gatekeeper) first`,
    );
    this.name = 'GatekeeperDetachedError';
    this.gatekeeperId = gatekeeperId;
  }
}

export interface GateDetachmentRow {
  readonly id: string;
  readonly gatekeeperId: string;
  readonly detachedBy: string;
  readonly detachedByName: string;
  readonly detachedAt: Date;
}

/** The gate's open detachment, `null` while it is attached. */
export async function findOpenGateDetachment(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<GateDetachmentRow | null> {
  const result = await client.query<{
    id: string;
    detached_by: string;
    detached_by_name: string;
    detached_at: Date;
  }>(
    `select d.id, d.detached_by, p.display_name as detached_by_name, d.detached_at
       from workspace_gate_detachments d
       join principals p on p.workspace_id = d.workspace_id and p.id = d.detached_by
      where d.workspace_id = $1 and d.gatekeeper_object_id = $2 and d.reattached_at is null`,
    [workspaceId, gatekeeperId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    gatekeeperId,
    detachedBy: row.detached_by,
    detachedByName: row.detached_by_name,
    detachedAt: row.detached_at,
  };
}

/** Refuses what a detached gate must not get: a Grant, an auto-approval rule, an ActionRequest, a
 *  re-sync, a new address. Held to the end of the caller's transaction. */
export async function assertGatekeeperAttached(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<void> {
  await lockSelfConnectionState(client, workspaceId, gatekeeperId, 'check');
  const open = await client.query(
    `select 1 from workspace_gate_detachments
      where workspace_id = $1 and gatekeeper_object_id = $2 and reattached_at is null`,
    [workspaceId, gatekeeperId],
  );
  if (open.rows.length > 0) throw new GatekeeperDetachedError(gatekeeperId);
}

/** Whether the gate was detached at any moment after `since`, reattached by now or not. */
export async function gateDetachedSince(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
  since: Date,
): Promise<boolean> {
  const later = await client.query(
    `select 1 from workspace_gate_detachments
      where workspace_id = $1 and gatekeeper_object_id = $2 and detached_at > $3 limit 1`,
    [workspaceId, gatekeeperId, since],
  );
  return later.rows.length > 0;
}

/** Opens the gate's detachment; the caller holds its `change` lock and read that none is open. */
export async function openGateDetachment(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
  detachedBy: string,
): Promise<Date> {
  const result = await client.query<{ detached_at: Date }>(
    `insert into workspace_gate_detachments (workspace_id, gatekeeper_object_id, detached_by, detached_at)
     values ($1, $2, $3, clock_timestamp()) returning detached_at`,
    [workspaceId, gatekeeperId, detachedBy],
  );
  const row = result.rows[0];
  if (!row) throw new Error('openGateDetachment: INSERT ... RETURNING produced no row');
  return row.detached_at;
}

/** Closes the gate's open detachment, under its `change` lock; `null` when none was open. */
export async function closeGateDetachment(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
  reattachedBy: string,
): Promise<Date | null> {
  const result = await client.query<{ reattached_at: Date }>(
    `update workspace_gate_detachments
        set reattached_by = $3, reattached_at = clock_timestamp()
      where workspace_id = $1 and gatekeeper_object_id = $2 and reattached_at is null
      returning reattached_at`,
    [workspaceId, gatekeeperId, reattachedBy],
  );
  return result.rows[0]?.reattached_at ?? null;
}
