import {
  BlastRadiusSchema,
  CAPABILITY_REGISTRY,
  CONNECTOR_NAME_PATTERN,
  ConnectorModeWireSchema,
  type ConnectorWire,
  GateHealthWireSchema,
  GateInstanceStatusWireSchema,
  type GateInstanceWire,
  GateTransportKindWireSchema,
  GateTrustWireSchema,
  OperationModeSchema,
  PLATFORM_STATE_AUDIT_ACTION_PATTERN,
  PLATFORM_STATE_AUDIT_RECENT_LIMIT,
  PLATFORM_STATE_AUDIT_SCAN_ROWS,
  PLATFORM_STATE_AUDIT_WINDOW_HOURS,
  PLATFORM_STATE_DISABLED_OPERATIONS_LIMIT,
  PLATFORM_STATE_GATES_LIMIT,
  PLATFORM_STATE_GATE_ID_PATTERN,
  PLATFORM_STATE_OPERATION_NAME_PATTERN,
  PLATFORM_STATE_PRESET_OPERATIONS_LIMIT,
  PLATFORM_STATE_RESOURCE_TYPE_PATTERN,
  type PendingGateManifestWire,
  type PlatformStateAuditActorWire,
  type PlatformStateAuditWire,
  type PlatformStateConnectorWire,
  type PlatformStateConnectorsWire,
  type PlatformStateGateWire,
  type PlatformStateGatesWire,
  type PlatformStatePendingManifestWire,
  type PlatformStatePresetOperationWire,
  type PlatformStatePresetWire,
  capabilityHasSideEffects,
  isGateCredentialMode,
  isGenericConnector,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { withPlatform } from '../../adapters/db/platform-context.js';
import type { PoolLike } from '../../adapters/db/pool.js';
import { ADMIN_AGENT_SESSION_KIND } from '../../governance/capability/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import {
  type ConnectorPreset,
  listConnectors,
  listGateInstances,
  loadConnectorPresets,
  readConnectorOccupancy,
} from '../gates/index.js';
import {
  AdminAgentRefused,
  adminAgentEnabled,
  adminAgentRefusalOf,
  readAdminAgentAuthorityFacts,
} from './identity.js';
import { count, lengthOf, member, shaped, timestamp } from './platform-state-shapes.js';

/**
 * application/admin-agent/platform-state (S11 AA2; docs/goal-orchestration-and-admin-agent-plan-
 * 2026-10-16.md §5.2, §5.7): what an admin agent reads of the platform — the `platform_state_*`
 * capabilities (`adminAgentOnly`; wire/platform-state.ts in `@nexttime/shared`).
 *
 * The read is the call's second phase (`afterCommit`, dispatch.ts): the first, in the agent's own
 * workspace, checked its session and authority (I-A3) and wrote that workspace's audit row. Here
 * {@link readPlatformStateForAdminAgent} opens a platform transaction as the agent's administrator,
 * `READ ONLY` (Postgres refuses any write in it, whatever policy would admit one), checks the
 * authority again inside it — closing the window between the two phases — and reads. Then a
 * separate short platform transaction records the read on the platform's audit (who, which admin
 * agent session, which section, how many items — never what): what the agent read is the
 * platform's, so the platform's audit shows it, under the same correlation id as the workspace
 * row. If that record cannot be written the agent gets nothing. A section that also asks another
 * service (`platform_state_runtime`: worker-supervisor's lists and two health probes) does that
 * before the transaction opens (S11 AA4-0, legacy 592): no connection or transaction is held while
 * the service answers, and the authority check still comes after, so a revocation during the call
 * still withholds what it fetched.
 *
 * What it reads is projected field by field, never spread (`project*` below, pure): a string passes
 * only in its shape (an enum, a pattern, an ISO timestamp) and is dropped or nulled otherwise, so a
 * field added to a source later never reaches the agent by accident. No address, command,
 * credential, free text, other workspace's identity or other person's login is in any output.
 */

/** Who the read is for: the call's workspace and Principal, the admin agent's session, and the
 *  platform user the first phase checked it acts for. */
export interface AdminAgentPlatformReader {
  readonly workspaceId: string;
  readonly principalId: string;
  readonly sessionId: string;
  readonly userId: string;
}

/** A section's read: its result, and how many items it returned (what the audit records). */
export interface PlatformStateRead<T> {
  readonly result: T;
  readonly returned: number;
}

/**
 * Runs `read` for an admin agent in a read-only platform transaction as its administrator, after
 * checking its authority again there (throws {@link AdminAgentRefused}), then records the read on
 * the platform's audit as `action` in a transaction of its own. Resolves with the read's result
 * only once that record is written.
 *
 * `fetch`, when given, is what the read needs from outside the database (HTTP): it runs first,
 * with no connection taken, and `read` gets what it returned. It must not touch the database.
 */
export async function readPlatformStateForAdminAgent<T, F = undefined>(
  pool: PoolLike,
  reader: AdminAgentPlatformReader,
  action: string,
  read: (client: PoolClient, fetched: F) => Promise<PlatformStateRead<T>>,
  fetch?: () => Promise<F>,
): Promise<T> {
  const fetched = fetch === undefined ? (undefined as F) : await fetch();
  const done = await withPlatform(
    pool,
    { userId: reader.userId },
    async (client) => {
      const facts = await readAdminAgentAuthorityFacts(
        client,
        reader.workspaceId,
        reader.principalId,
      );
      const refusal = adminAgentRefusalOf(facts, adminAgentEnabled());
      if (refusal !== null) throw new AdminAgentRefused(refusal, reader.principalId);
      if (facts?.userId !== reader.userId) {
        throw new AdminAgentRefused('user_changed', reader.principalId);
      }
      return read(client, fetched);
    },
    { readOnly: true },
  );
  await withPlatform(pool, { userId: reader.userId }, (client) =>
    writeAudit(client, {
      workspaceId: null,
      actorPrincipalId: null,
      actorUserId: reader.userId,
      action,
      payload: {
        channel: 'handle',
        sessionKind: ADMIN_AGENT_SESSION_KIND,
        sessionId: reader.sessionId,
        workspaceId: reader.workspaceId,
        onBehalfOf: reader.principalId,
        returned: done.returned,
      },
    }),
  );
  return done.result;
}

// -------------------------------------------------------------------------------------------
// gates
// -------------------------------------------------------------------------------------------

function projectPendingManifest(
  pending: PendingGateManifestWire | null | undefined,
): PlatformStatePendingManifestWire | null {
  if (pending === null || pending === undefined) return null;
  const announcedAt = timestamp(pending.announcedAt);
  if (announcedAt === null) return null;
  return {
    announcedAt,
    operationCount: count(pending.operationCount),
    addedCount: lengthOf(pending.added),
    removedCount: lengthOf(pending.removed),
    changedCount: lengthOf(pending.changed),
    refusedOperationCount: lengthOf(pending.refusedOperations),
  };
}

/** One gate instance as an admin agent sees it, or `null` when its identity, kind, state or
 *  timestamps are out of shape (never in a row the store wrote; checked, not trusted). */
export function projectGateInstance(instance: GateInstanceWire): PlatformStateGateWire | null {
  const gateId = shaped(instance.gateId, PLATFORM_STATE_GATE_ID_PATTERN);
  const transportKind = member(GateTransportKindWireSchema, instance.transportKind);
  const status = member(GateInstanceStatusWireSchema, instance.status);
  const trust = member(GateTrustWireSchema, instance.trust);
  const health = member(GateHealthWireSchema, instance.health);
  const createdAt = timestamp(instance.createdAt);
  const updatedAt = timestamp(instance.updatedAt);
  if (
    gateId === null ||
    transportKind === null ||
    status === null ||
    trust === null ||
    health === null ||
    createdAt === null ||
    updatedAt === null
  ) {
    return null;
  }
  const definition = instance.definition;
  const credentialMode = definition?.credentialMode;
  return {
    gateId,
    connector: shaped(instance.connector, CONNECTOR_NAME_PATTERN),
    transportKind,
    hosted: instance.hosted === true,
    preset: shaped(definition?.preset, CONNECTOR_NAME_PATTERN),
    credentialMode: isGateCredentialMode(credentialMode) ? credentialMode : null,
    status,
    trust,
    health,
    lastSeenAt: timestamp(instance.lastSeenAt),
    lastCheckedAt: timestamp(instance.lastCheckedAt),
    operationCount: count(instance.operationCount),
    enabledWorkspaceCount: count(instance.enabledWorkspaceCount),
    pendingManifest: projectPendingManifest(instance.pendingManifest),
    createdAt,
    updatedAt,
  };
}

/** `platform_state_gates`' result from every gate instance, in the order given. */
export function projectGateInstances(
  instances: readonly GateInstanceWire[],
  checkedAt: string,
): PlatformStateGatesWire {
  const projected = instances
    .map(projectGateInstance)
    .filter((gate): gate is PlatformStateGateWire => gate !== null);
  return {
    instances: projected.slice(0, PLATFORM_STATE_GATES_LIMIT),
    total: instances.length,
    truncated: projected.length > PLATFORM_STATE_GATES_LIMIT,
    checkedAt,
  };
}

// -------------------------------------------------------------------------------------------
// connectors
// -------------------------------------------------------------------------------------------

/** One connector as an admin agent sees it, or `null` when its name, kind or mode is out of
 *  shape. `announced` is the Operation names its instances announce: a disabled name is listed only
 *  when it is one of them — an administrator can disable any string (`set_connector_mode`), and a
 *  bare host name fits the identifier shape too — else only counted. */
export function projectConnector(
  connector: ConnectorWire,
  announced: ReadonlySet<string> = new Set(),
): PlatformStateConnectorWire | null {
  const name = shaped(connector.name, CONNECTOR_NAME_PATTERN);
  const kind = member(GateTransportKindWireSchema, connector.kind);
  const mode = member(ConnectorModeWireSchema, connector.mode);
  if (name === null || kind === null || mode === null) return null;
  const disabled = Array.isArray(connector.disabledOperations) ? connector.disabledOperations : [];
  return {
    name,
    kind,
    packaged: connector.packaged === true,
    generic: isGenericConnector(name),
    mode,
    disabledOperationCount: disabled.length,
    disabledOperations: disabled
      .map((operation) => shaped(operation, PLATFORM_STATE_OPERATION_NAME_PATTERN))
      .filter((operation): operation is string => operation !== null && announced.has(operation))
      .slice(0, PLATFORM_STATE_DISABLED_OPERATIONS_LIMIT),
    operationCount: count(connector.operationCount),
    instanceCount: count(connector.instanceCount),
    selfConnectionCount: count(connector.selfConnectionCount),
    suspendedSelfConnectionCount: count(connector.suspendedSelfConnectionCount),
    updatedAt: timestamp(connector.updatedAt),
  };
}

/** Where a preset's connector stands now: held by a packaged gate, and how many instances it has
 *  (`readConnectorOccupancy`; absent when no connector has its name yet). */
export interface PresetOccupancy {
  readonly packaged: boolean;
  readonly instanceCount: number;
}

/** One connector preset as an admin agent sees it (S11 AA3c F-c6), or `null` when its name, kind or
 *  credential mode is out of shape. Field by field, by whitelist: never its display name, summary
 *  or hints (free text — the address hint carries an example address), and of each Operation only
 *  a shaped name and how it is classified, never its description, binding or params. */
export function projectPreset(
  preset: ConnectorPreset,
  occupancy: PresetOccupancy | undefined,
): PlatformStatePresetWire | null {
  const name = shaped(preset.name, CONNECTOR_NAME_PATTERN);
  const transportKind = preset.transportKind === 'http' ? 'http' : null;
  const credentialMode = isGateCredentialMode(preset.credentialMode) ? preset.credentialMode : null;
  if (name === null || transportKind === null || credentialMode === null) return null;
  const operations = Array.isArray(preset.operations) ? preset.operations : [];
  return {
    name,
    transportKind,
    credentialMode,
    operations: operations
      .map((operation): PlatformStatePresetOperationWire | null => {
        const operationName = shaped(operation.name, PLATFORM_STATE_OPERATION_NAME_PATTERN);
        const mode = member(OperationModeSchema, operation.mode);
        const blastRadius = member(BlastRadiusSchema, operation.blast_radius);
        return operationName === null || mode === null || blastRadius === null
          ? null
          : { name: operationName, mode, blastRadius };
      })
      .filter((operation): operation is PlatformStatePresetOperationWire => operation !== null)
      .slice(0, PLATFORM_STATE_PRESET_OPERATIONS_LIMIT),
    operationCount: operations.length,
    packagedConnector: occupancy?.packaged === true,
    instanceCount: count(occupancy?.instanceCount),
  };
}

/** `platform_state_connectors`' result, in the order given. `announced` maps a connector's name to
 *  the Operation names its instances announce; `presets` are the deployment's connector presets
 *  with where each one's connector stands. */
export function projectConnectors(
  connectors: readonly ConnectorWire[],
  announced: ReadonlyMap<string, ReadonlySet<string>>,
  checkedAt: string,
  presets: readonly {
    readonly preset: ConnectorPreset;
    readonly occupancy: PresetOccupancy | undefined;
  }[] = [],
): PlatformStateConnectorsWire {
  return {
    connectors: connectors
      .map((connector) => projectConnector(connector, announced.get(connector.name)))
      .filter((connector): connector is PlatformStateConnectorWire => connector !== null),
    presets: presets
      .map(({ preset, occupancy }) => projectPreset(preset, occupancy))
      .filter((preset): preset is PlatformStatePresetWire => preset !== null),
    checkedAt,
  };
}

// -------------------------------------------------------------------------------------------
// audit
// -------------------------------------------------------------------------------------------

/** One platform audit row, as much of it as the summary reads: never its params, resource id or
 *  actor login (the query below selects none of them). */
export interface PlatformAuditSummaryRow {
  readonly action: string;
  readonly actorUserId: string | null;
  readonly resourceType: string | null;
  readonly createdAt: Date;
}

/** Actions that are reads: capabilities without side effects, audited under their own names — the
 *  rule the console's "recent platform audit" uses to leave reads out (`queryRecentPlatformWrites`,
 *  application/gateway/platform-handlers.ts). An action the registry does not know is a write. */
const READ_ACTIONS: ReadonlySet<string> = new Set(
  CAPABILITY_REGISTRY.filter((capability) => !capabilityHasSideEffects(capability)).map(
    (capability) => capability.name,
  ),
);

function actorOf(actorUserId: string | null, selfUserId: string): PlatformStateAuditActorWire {
  if (actorUserId === null) return 'unattributed';
  return actorUserId === selfUserId ? 'self' : 'another_administrator';
}

/**
 * `platform_state_audit`'s result from the platform audit rows of the window, newest first — at
 * most one more than `PLATFORM_STATE_AUDIT_SCAN_ROWS`, which only says the window holds more.
 * `selfUserId` is the agent's administrator.
 */
export function summarizePlatformAudit(
  rows: readonly PlatformAuditSummaryRow[],
  selfUserId: string,
  checkedAt: string,
): PlatformStateAuditWire {
  const scanned = rows.slice(0, PLATFORM_STATE_AUDIT_SCAN_ROWS);
  const writes = scanned.filter((row) => !READ_ACTIONS.has(row.action));
  const byAction = new Map<string, number>();
  let unrecognizedWrites = 0;
  const recent: PlatformStateAuditWire['recent'] = [];
  for (const row of writes) {
    const action = shaped(row.action, PLATFORM_STATE_AUDIT_ACTION_PATTERN);
    if (action === null) {
      unrecognizedWrites += 1;
      continue;
    }
    byAction.set(action, (byAction.get(action) ?? 0) + 1);
    if (recent.length < PLATFORM_STATE_AUDIT_RECENT_LIMIT) {
      recent.push({
        action,
        createdAt: row.createdAt.toISOString(),
        resourceType: shaped(row.resourceType, PLATFORM_STATE_RESOURCE_TYPE_PATTERN),
        actor: actorOf(row.actorUserId, selfUserId),
      });
    }
  }
  return {
    windowHours: PLATFORM_STATE_AUDIT_WINDOW_HOURS,
    scannedRows: scanned.length,
    truncated: rows.length > PLATFORM_STATE_AUDIT_SCAN_ROWS,
    writesByAction: [...byAction.entries()]
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
      .map(([action, n]) => ({ action, count: n })),
    unrecognizedWrites,
    recent,
    checkedAt,
  };
}

// -------------------------------------------------------------------------------------------
// reads (inside the read-only platform transaction)
// -------------------------------------------------------------------------------------------

export async function readGatesState(
  client: PoolClient,
  checkedAt: string,
): Promise<PlatformStateRead<PlatformStateGatesWire>> {
  const result = projectGateInstances(await listGateInstances(client), checkedAt);
  return { result, returned: result.instances.length };
}

export async function readConnectorsState(
  client: PoolClient,
  checkedAt: string,
): Promise<PlatformStateRead<PlatformStateConnectorsWire>> {
  const announcedRows = await client.query<{ connector: string; names: string[] }>(
    `select g.connector, array_agg(distinct op->>'name') as names
       from gate_instances g, jsonb_array_elements(g.operations) op
      where op->>'name' is not null
      group by g.connector`,
  );
  const announced = new Map(
    announcedRows.rows.map((row) => [row.connector, new Set(row.names)] as const),
  );
  const presets = await loadConnectorPresets();
  const occupancy = await readConnectorOccupancy(
    client,
    presets.map((preset) => preset.name),
  );
  const result = projectConnectors(
    await listConnectors(client),
    announced,
    checkedAt,
    presets.map((preset) => ({ preset, occupancy: occupancy.get(preset.name) })),
  );
  return { result, returned: result.connectors.length + result.presets.length };
}

export async function readAuditState(
  client: PoolClient,
  selfUserId: string,
  checkedAt: string,
): Promise<PlatformStateRead<PlatformStateAuditWire>> {
  const rows = await client.query<{
    action: string;
    actor_user_id: string | null;
    resource_type: string | null;
    created_at: Date;
  }>(
    `select a.action, a.actor_user_id, a.resource_type, a.created_at
       from audit_records a
      where a.workspace_id is null
        and a.created_at > now() - make_interval(hours => $1)
        -- reads go before the limit: each platform_state_* call writes a platform audit row of
        -- its own, and an agent reading often would otherwise push the writes out of the scan
        and a.action <> all($3::text[])
        -- legacy 1089: a call that failed after its commit has a second row; the call counts once
        and not (a.payload ? 'afterCommit')
      order by a.created_at desc, a.id desc
      limit $2`,
    [PLATFORM_STATE_AUDIT_WINDOW_HOURS, PLATFORM_STATE_AUDIT_SCAN_ROWS + 1, [...READ_ACTIONS]],
  );
  const result = summarizePlatformAudit(
    rows.rows.map((row) => ({
      action: row.action,
      actorUserId: row.actor_user_id,
      resourceType: row.resource_type,
      createdAt: row.created_at,
    })),
    selfUserId,
    checkedAt,
  );
  return { result, returned: result.recent.length };
}
