import type {
  ConnectorPresetWire,
  GateHostedDefinitionWire,
  GateInstanceWire,
  SelfConnectionWire,
} from '@nexttime/shared';
import { GATE_SHARED_CREDENTIAL_SLOT, mintGateHostToken } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { platformGateTarget } from '../../adapters/gatekeeper-client/index.js';
import {
  assertConnectionParamsCarryNoCredentials,
  cancelGateInstanceEnableRequests,
  cancelledGateInstanceEnableRequestsAuditPayload,
  redactConnectionAddress,
} from '../../governance/connections/index.js';
import { gateAddressOrigin } from '../../governance/gatekeepers/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import { externalCallInTransaction } from '../../substrate/tx-external-call/index.js';
import {
  type HostedGateRequest,
  type SelfConnectionListRow,
  confirmPendingManifest,
  createHostedGateInstance,
  deleteHostedGateInstance,
  displayedGateInstance,
  getConnector,
  getGateInstance,
  hostedGateRefusalMessage,
  listConnectors,
  listExternalRuntimes,
  listGateInstances,
  listSelfConnections,
  loadConnectorPresets,
  lockGateInstancesAvailabilityExclusive,
  operationsOf,
  readAwaitingWorkspaces,
  readConnectorOccupancy,
  recordGateInstanceCheck,
  resolveHostedDefinition,
  revokeEntryHandlesForConnector,
  revokeEntryHandlesInWorkspace,
  revokeExternalRuntime,
  setChangeScopeAllowed,
  setLogScopeAllowed,
  setSelfConnectionSuspension,
  toWireGateOperation,
  updateConnector,
  updateGateInstance,
} from '../gates/index.js';
import { getConfiguredTaskRuntime } from '../task/runtime.js';
import type { CapabilityHandler } from './capability-handler.js';
import { urlHost } from './gate-target.js';
import { describeGateOperations, probeGatekeeper } from './gatekeeper-read-handlers.js';
import { PlatformAdminError } from './platform-handlers.js';

/**
 * application/gateway/platform-gates-handlers: the P-B1 `scope:'platform'` integration
 * capabilities (docs/platform-admin-design.md §6.3; development-tasks.md P-B "拆分与决定") —
 * connectors (三态 + per-Operation deny list), gate instances (name / enable / disable / trust /
 * test), external runtimes (inventory + revoke) and — P0b — the gates workspaces connected
 * themselves (inventory + suspend / resume). Same transaction shape as
 * `platform-handlers.ts` (`withPlatform`, `nexttime_app`, `app.platform = on`); the catalog tables
 * are readable from every workspace transaction and writable only here (core 0023).
 *
 * What these handlers deliberately do *not* do: enable an instance inside a workspace (that needs
 * a Principal — `gate-instance-handlers.ts`, owner), tear down workspace links when a connector's
 * mode changes (design §8: mode gates new enables and catalog visibility only), or touch a
 * credential (the platform never holds one).
 */

/*
 * Legacy 254 (the coordinator's requirement 3): what the platform does to the open requests that a
 * workspace owner enable a gate instance once no workspace can enable it — the instance disabled,
 * deleted, or its connector taken out of platform-preset mode (and a platform change rolled back,
 * `application/change-plan/platform-segments.ts`). They end `cancelled` / `gate_unavailable` in
 * this transaction (`cancelGateInstanceEnableRequests`), after the change and under the instances'
 * availability lock, taken exclusive before anything changed (`application/gates/availability.ts`):
 * a request in flight either committed first and is cancelled here, or reads the change and is
 * refused. The call's platform audit row lists them
 * (`cancelledGateInstanceEnableRequestsAuditPayload`: workspace, request id, gate, requester). A
 * `lost` instance keeps its requests open: losing contact is not the administrator's decision, and
 * the gate usually comes back (an enable meanwhile is refused `gate_not_enabled`).
 */

/** The instance as stored — what the handlers below decide on. What they return goes through
 *  `displayedGateInstance` (its addresses as every gate address is shown). */
async function requireGateInstance(client: PoolClient, gateId: string): Promise<GateInstanceWire> {
  const instance = await getGateInstance(client, gateId);
  if (!instance) throw new PlatformAdminError('gate_not_found', 'gate instance not found');
  return instance;
}

/** Legacy 223: `instances` as the platform capabilities return them — `displayedGateInstance`,
 *  with the workspaces that still align and publish after an adopted manifest
 *  (`readAwaitingWorkspaces`, a cross-plane read of names only). */
async function shownGateInstances(
  client: PoolClient,
  instances: readonly GateInstanceWire[],
): Promise<GateInstanceWire[]> {
  const awaiting = await readAwaitingWorkspaces(
    client,
    instances.map((instance) => instance.gateId),
  );
  return instances.map((instance) => {
    const forGate = awaiting.get(instance.gateId);
    return {
      ...displayedGateInstance(instance),
      awaitingWorkspaces: [...(forGate?.items ?? [])],
      awaitingWorkspaceCount: forGate?.count ?? 0,
    };
  });
}

async function shownGateInstance(
  client: PoolClient,
  instance: GateInstanceWire,
): Promise<GateInstanceWire> {
  const [shown] = await shownGateInstances(client, [instance]);
  return shown as GateInstanceWire;
}

export const listConnectorsHandler: CapabilityHandler = async (client) => {
  return { result: { items: await listConnectors(client) } };
};

export const setConnectorModeHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
  ctx,
) => {
  const input = params as {
    name: string;
    mode?: 'disabled' | 'self_serve' | 'platform_preset';
    disabledOperations?: string[];
  };
  const before = await getConnector(client, input.name);
  if (!before) throw new PlatformAdminError('connector_not_found', 'connector not found');
  if (input.mode === 'platform_preset' && (input.name === 'cli' || input.name === 'ssh')) {
    // P-B2a (决定 ⑬) lifted this for `http` / `mcp`: the gate host runs platform instances of those
    // two. `cli` / `ssh` still have no host, so preset mode would be an empty catalog entry that
    // hides the self-serve wizard for nothing.
    throw new PlatformAdminError(
      'connector_mode_not_allowed',
      `the generic connector "${input.name}" cannot be platform-preset (no gate host for this kind)`,
    );
  }
  const nextDisabledOperations = input.disabledOperations
    ? [...new Set(input.disabledOperations)].sort()
    : undefined;
  // Legacy 254: leaving platform-preset mode leaves this connector's instances enableable by no
  // workspace — lock them before the change, end their open enable requests after it.
  const leavesPreset =
    before.mode === 'platform_preset' && input.mode !== undefined && input.mode !== before.mode;
  const presetGateIds = leavesPreset
    ? (await listGateInstances(client, { connector: input.name })).map((g) => g.gateId)
    : [];
  await lockGateInstancesAvailabilityExclusive(client, presetGateIds);
  await updateConnector(client, input.name, {
    mode: input.mode,
    disabledOperations: nextDisabledOperations,
  });
  const after = await getConnector(client, input.name);
  const cancelledRequests = await cancelGateInstanceEnableRequests(client, presetGateIds);

  // P-B1 propagation fix (production incident 2026-09-26): a deny-list or mode edit that actually
  // changes what this connector's already-linked workspaces may call must reach every already-
  // issued entry-agent Handle right away, not on whatever unrelated Grant/AgentProfile change next
  // happens to touch the same workspace — `assertOperationEnabled` refuses the call regardless of
  // what a stale Handle still advertises as a tool (`revokeEntryHandlesForConnector`, application/
  // gates/store.ts, has the full reasoning). Compared against the sorted `before` snapshot so a
  // no-op save (the same list re-submitted) never revokes anything it does not have to.
  const denyListChanged =
    nextDisabledOperations !== undefined &&
    JSON.stringify(nextDisabledOperations) !==
      JSON.stringify([...before.disabledOperations].sort());
  const modeChanged = input.mode !== undefined && input.mode !== before.mode;
  if (denyListChanged || modeChanged) {
    const { linkedWorkspaceCount, revokedWorkspaceCount } = await revokeEntryHandlesForConnector(
      client,
      input.name,
    );
    if (revokedWorkspaceCount > 0) {
      await writeAudit(client, {
        workspaceId: null,
        actorPrincipalId: null,
        actorUserId: ctx?.platformUser?.id,
        action: 'connector.entry_handles_revoked',
        resourceType: 'connector',
        // `audit_records.resource_id` is a uuid; a connector is keyed by name, so the name goes in
        // the payload as `resourceRef` — the same place dispatch's own audit row for
        // `set_connector_mode` puts it.
        payload: {
          resourceRef: input.name,
          linkedWorkspaceCount,
          revokedWorkspaceCount,
          disabledOperations: after?.disabledOperations ?? [],
          mode: after?.mode,
        },
      });
    }
  }

  return {
    result: after,
    resourceType: 'connector',
    resourceId: input.name,
    ...(cancelledRequests.length > 0
      ? { auditPayload: cancelledGateInstanceEnableRequestsAuditPayload(cancelledRequests) }
      : {}),
  };
};

export const listGateInstancesHandler: CapabilityHandler = async (client, _workspaceId, params) => {
  const input = params as {
    status?: 'discovered' | 'enabled' | 'disabled' | 'lost';
    connector?: string;
  };
  const items = await listGateInstances(client, input);
  return { result: { items: await shownGateInstances(client, items) } };
};

export const getGateInstanceHandler: CapabilityHandler = async (client, _workspaceId, params) => {
  const input = params as { gateId: string };
  const instance = await requireGateInstance(client, input.gateId);
  return {
    result: await shownGateInstance(client, instance),
    resourceType: 'gate_instance',
    resourceId: instance.gateId,
  };
};

export const updateGateInstanceHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
) => {
  const input = params as {
    gateId: string;
    displayName?: string;
    status?: 'enabled' | 'disabled';
    trust?: 'byo' | 'vetted';
    changeScopeAllowed?: readonly string[];
    logScopeAllowed?: readonly string[];
  };
  const before = await requireGateInstance(client, input.gateId);
  if (input.trust === 'vetted' && before.transportKind !== 'mcp') {
    throw new PlatformAdminError(
      'trust_not_applicable',
      'only an MCP gate instance can be marked vetted (design §6.3 MCP 信任分级)',
    );
  }
  const allowed =
    input.changeScopeAllowed === undefined
      ? undefined
      : changeScopeAllowedFor(before, input.changeScopeAllowed);
  const readable =
    input.logScopeAllowed === undefined
      ? undefined
      : logScopeAllowedFor(before, input.logScopeAllowed);
  // Legacy 254: a disable leaves the instance enableable by no workspace — locked before the
  // change, its open enable requests ended after it.
  const disables = input.status === 'disabled';
  if (disables) await lockGateInstancesAvailabilityExclusive(client, [input.gateId]);
  await updateGateInstance(client, input.gateId, input);
  const allowedBefore =
    allowed === undefined ? undefined : await setChangeScopeAllowed(client, input.gateId, allowed);
  const readableBefore =
    readable === undefined ? undefined : await setLogScopeAllowed(client, input.gateId, readable);
  const after = await requireGateInstance(client, input.gateId);
  const cancelledRequests = disables
    ? await cancelGateInstanceEnableRequests(client, [input.gateId])
    : [];
  return {
    result: await shownGateInstance(client, after),
    resourceType: 'gate_instance',
    resourceId: after.gateId,
    ...(cancelledRequests.length > 0 || allowed !== undefined || readable !== undefined
      ? {
          auditPayload: {
            ...(cancelledRequests.length > 0
              ? cancelledGateInstanceEnableRequestsAuditPayload(cancelledRequests)
              : {}),
            // Legacy 1153: what the gate may change is an authority decision — the list as it was
            // and as it is, so the row says what was granted and what was taken away. Legacy 1164:
            // so is whose log every workspace with the gate may read.
            ...(allowed !== undefined
              ? { changeScope: { before: allowedBefore, after: allowed } }
              : {}),
            ...(readable !== undefined
              ? { logScope: { before: readableBefore, after: readable } }
              : {}),
          },
        }
      : {}),
  };
};

/** Legacy 1153: the list as it is stored — sorted, each name once — or the refusal: a gate that
 *  announces no change scope reads no list, and the platform's own project is never listed (the
 *  gate refuses it whatever the list says; storing it would show an administrator a permission that
 *  does not exist). */
function changeScopeAllowedFor(
  instance: GateInstanceWire,
  requested: readonly string[],
): readonly string[] {
  if (!instance.changeScope) {
    throw new PlatformAdminError(
      'change_scope_not_applicable',
      `gate instance "${instance.gateId}" announces no change scope — only a gate that holds its changes to a list of targets takes one`,
    );
  }
  if (instance.changeScope.platform !== null && requested.includes(instance.changeScope.platform)) {
    throw new PlatformAdminError(
      'change_scope_platform_project',
      `"${instance.changeScope.platform}" is the platform's own compose project — the gate never changes it, so it cannot be listed`,
    );
  }
  return [...new Set(requested)].sort();
}

/** Legacy 1164: the list as it is stored, or the refusal: a gate that announces no log scope checks
 *  no list, and naming a service for it would show an administrator a limit nobody keeps. Taking
 *  names off is always accepted: a gate whose log scope was refused for its content announces
 *  without it (`postAnnouncement`) and does go by the list. A service the gate does not report is
 *  taken too: what it reports is only what the console offers, and may be behind. */
function logScopeAllowedFor(
  instance: GateInstanceWire,
  requested: readonly string[],
): readonly string[] {
  const stored = instance.logScope?.allowed ?? null;
  const addsNone = stored !== null && requested.every((name) => stored.includes(name));
  if (!instance.logScope?.announced && !addsNone) {
    throw new PlatformAdminError(
      'log_scope_not_applicable',
      `gate instance "${instance.gateId}" announces no log scope — only a gate that holds its log reads to a list of the platform's services takes one`,
    );
  }
  return [...new Set(requested)].sort();
}

/**
 * `confirm_gate_manifest` (R-18, decision D-18): adopts the instance's held announcement as the
 * manifest in effect — the one later workspace enables import and `refresh_operation_governance`
 * aligns to. `digest` must be the pending manifest's own digest (`GateInstanceWire.pendingManifest
 * .digest`): a newer announce replaces the pending manifest, so a confirm can only adopt what the
 * administrator was shown. Workspace Operations already deployed are untouched — each owner aligns
 * them with their own preview and confirm. One platform AuditRecord names what changed.
 */
export const confirmGateManifestHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
  ctx,
) => {
  const input = params as { gateId: string; digest: string };
  const outcome = await confirmPendingManifest(client, input.gateId, input.digest);
  if (outcome.kind === 'not_found') {
    throw new PlatformAdminError('gate_not_found', 'gate instance not found');
  }
  if (outcome.kind === 'nothing_pending') {
    throw new PlatformAdminError(
      'no_pending_manifest',
      `gate instance "${input.gateId}" has no announced manifest awaiting confirmation`,
    );
  }
  if (outcome.kind === 'stale') {
    throw new PlatformAdminError(
      'manifest_changed',
      `gate instance "${input.gateId}" announced a newer manifest since this one was shown — review it again`,
    );
  }
  await writeAudit(client, {
    workspaceId: null,
    actorPrincipalId: null,
    actorUserId: ctx?.platformUser?.id,
    action: 'gate_instance.manifest_confirmed',
    resourceType: 'gate_instance',
    // `audit_records.resource_id` is a uuid; a gate instance is keyed by its `GATE_ID`, so it goes
    // in the payload as `resourceRef` (same convention as `connector.entry_handles_revoked`).
    payload: {
      resourceRef: input.gateId,
      digest: input.digest,
      added: outcome.diff.added.map((operation) => operation.name),
      removed: outcome.diff.removed.map((operation) => operation.name),
      changed: outcome.diff.changed,
    },
  });
  const after = await requireGateInstance(client, input.gateId);
  return {
    result: await shownGateInstance(client, after),
    resourceType: 'gate_instance',
    resourceId: after.gateId,
  };
};

export const testGateInstanceHandler: CapabilityHandler = async (client, _workspaceId, params) => {
  const input = params as { gateId: string };
  const instance = await requireGateInstance(client, input.gateId);
  if (instance.endpoint === '') {
    // P-B2a: a gate-host instance the host has not announced yet has no endpoint to probe.
    await recordGateInstanceCheck(client, instance.gateId, 'unknown');
    return {
      result: {
        gateId: instance.gateId,
        health: 'unknown',
        describedOperationCount: null,
        checkedAt: new Date().toISOString(),
      },
      resourceType: 'gate_instance',
      resourceId: instance.gateId,
    };
  }
  const { probe, describedOperationCount } = await externalCallInTransaction(
    'B',
    "the gate's health probe (3 s) and, when it answers, its describe_operations (15 s); the transaction has only read before them",
    async () => {
      const probe = await probeGatekeeper(platformGateTarget(instance.endpoint));
      // A `misconfigured` gate still describes what it lists (legacy 1185).
      if (probe.health !== 'ok' && probe.health !== 'misconfigured') {
        return { probe, describedOperationCount: null };
      }
      try {
        const described = await describeGateOperations(platformGateTarget(instance.endpoint));
        const listed = operationsOf(described.operations);
        // As a heartbeat's: a name it does not list does not count. A `degraded` with no name left
        // is what `probeGatekeeper` makes of one that names none — the gate never said it is well.
        const unusableOperations = probe.unusableOperations.filter((name) =>
          listed.some((operation) => operation.name === name),
        );
        const noneLeft = probe.health === 'misconfigured' && unusableOperations.length === 0;
        return {
          probe: {
            ...probe,
            unusableOperations,
            health: noneLeft ? ('unreachable' as const) : probe.health,
          },
          describedOperationCount: listed.length,
        };
      } catch {
        return { probe, describedOperationCount: null };
      }
    },
  );
  const { health } = probe;
  await recordGateInstanceCheck(
    client,
    instance.gateId,
    health,
    probe.operationDigestCheck === null ? undefined : probe.unusableOperations,
  );
  return {
    result: {
      gateId: instance.gateId,
      health,
      ...(health === 'misconfigured' ? { unusableOperations: probe.unusableOperations } : {}),
      describedOperationCount,
      checkedAt: new Date().toISOString(),
    },
    resourceType: 'gate_instance',
    resourceId: instance.gateId,
  };
};

export const listExternalRuntimesHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
) => {
  const input = params as { workspaceId?: string };
  return { result: { items: await listExternalRuntimes(client, input) } };
};

export const revokeExternalRuntimeHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
) => {
  const input = params as { workspaceId: string; sessionId: string };
  const revoked = await revokeExternalRuntime(client, input.workspaceId, input.sessionId);
  if (!revoked) {
    throw new PlatformAdminError('runtime_not_found', 'no active external runtime session found');
  }
  return {
    result: { workspaceId: input.workspaceId, sessionId: input.sessionId, revoked: true },
    resourceType: 'session',
    resourceId: input.sessionId,
  };
};

// -------------------------------------------------------------------------------------------
// P0b (S10 W2; STATUS leftover 118 remainder ①): gates workspaces connected themselves
// -------------------------------------------------------------------------------------------

/** Platform gate instances by endpoint host — the host rule `platformGateIdForEndpoint`
 *  (gate-target.ts) applies per call, read once for a whole list. */
async function catalogGateIdsByHost(client: PoolClient): Promise<ReadonlyMap<string, string>> {
  const result = await client.query<{ gate_id: string; endpoint: string }>(
    "select gate_id, endpoint from gate_instances where endpoint <> '' order by gate_id",
  );
  const byHost = new Map<string, string>();
  for (const row of result.rows) {
    const host = urlHost(row.endpoint);
    if (host !== null && !byHost.has(host)) byHost.set(host, row.gate_id);
  }
  return byHost;
}

/** One row as the platform sees it. Of the target and the gate address only the scheme, host and
 *  port (`gateAddressOrigin`, #620 review): the workspace's path, query and fragment are not the
 *  platform's to read, and a token can sit there that the credential rule does not look for. What
 *  is left still goes through `redactConnectionAddress`, so a copy core 0045 backfilled before
 *  `scrub-raw-secrets` ran never shows a credential (review M2) — the scrub then fixes the row. */
function platformShownAddress(field: 'target' | 'endpoint', address: string): string {
  return redactConnectionAddress(field, gateAddressOrigin(address));
}

/** One row as the platform sees it — its addresses as `platformShownAddress` shows them. */
function toSelfConnectionWire(
  row: SelfConnectionListRow,
  catalogByHost: ReadonlyMap<string, string>,
): SelfConnectionWire {
  const host = urlHost(row.endpoint);
  return {
    workspaceId: row.workspaceId,
    workspaceName: row.workspaceName,
    gatekeeperId: row.gatekeeperObjectId,
    connector: row.connector,
    target: platformShownAddress('target', row.target),
    endpoint: platformShownAddress('endpoint', row.endpoint),
    connectedByName: row.connectedByName,
    connectedAt: row.connectedAt.toISOString(),
    suspendedAt: row.suspendedAt ? row.suspendedAt.toISOString() : null,
    suspendedByLogin: row.suspendedByLogin,
    suspensionReason: row.suspensionReason,
    catalogGateId: host === null ? null : (catalogByHost.get(host) ?? null),
  };
}

export const listSelfConnectionsHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
) => {
  const input = params as { connector?: string; workspaceId?: string };
  const rows = await listSelfConnections(client, input);
  const catalogByHost = await catalogGateIdsByHost(client);
  return { result: { items: rows.map((row) => toSelfConnectionWire(row, catalogByHost)) } };
};

/**
 * `suspend_self_connection` / `resume_self_connection`: the platform's cut-off for one gate a
 * workspace connected itself. The row is the whole mechanism — every call path reads it through
 * `operationPlatformStatus` (enforcement, the agent's tool list, reachability, queued executions),
 * the same predicate the connector deny list goes through, so nothing else is written here. A
 * change re-issues the workspace's entry-agent Handles (`revokeEntryHandlesInWorkspace`), as a
 * deny-list edit does for linked workspaces: the next Turn's tool projection follows at once.
 * Dispatch writes this call's own platform audit row (params: workspace, Gatekeeper, reason); the
 * Handle re-issue gets its own row, as `set_connector_mode`'s does.
 */
async function setSuspension(
  client: PoolClient,
  input: { workspaceId: string; gatekeeperId: string },
  suspend: { readonly byUserId: string; readonly reason: string | null } | null,
  actorUserId: string | undefined,
): Promise<SelfConnectionWire> {
  const outcome = await setSelfConnectionSuspension(
    client,
    input.workspaceId,
    input.gatekeeperId,
    suspend,
  );
  if (!outcome) {
    throw new PlatformAdminError(
      'self_connection_not_found',
      'no gate that workspace connected itself has that id',
    );
  }
  if (outcome.changed && (await revokeEntryHandlesInWorkspace(client, input.workspaceId))) {
    await writeAudit(client, {
      workspaceId: null,
      actorPrincipalId: null,
      actorUserId,
      action: 'self_connection.entry_handles_revoked',
      resourceType: 'gatekeeper',
      resourceId: input.gatekeeperId,
      payload: { workspaceId: input.workspaceId, suspended: suspend !== null },
    });
  }
  const [row] = await listSelfConnections(client, input);
  if (!row) throw new Error('setSuspension: the self connection vanished inside its transaction');
  return toSelfConnectionWire(row, await catalogGateIdsByHost(client));
}

export const suspendSelfConnectionHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
  ctx,
) => {
  const user = ctx?.platformUser;
  if (!user) throw new Error('suspend_self_connection: invoked outside a platform transaction');
  const input = params as { workspaceId: string; gatekeeperId: string; reason?: string };
  const result = await setSuspension(
    client,
    input,
    { byUserId: user.id, reason: input.reason ?? null },
    user.id,
  );
  return { result, resourceType: 'gatekeeper', resourceId: input.gatekeeperId };
};

export const resumeSelfConnectionHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
  ctx,
) => {
  const user = ctx?.platformUser;
  if (!user) throw new Error('resume_self_connection: invoked outside a platform transaction');
  const input = params as { workspaceId: string; gatekeeperId: string };
  const result = await setSuspension(client, input, null, user.id);
  return { result, resourceType: 'gatekeeper', resourceId: input.gatekeeperId };
};

// -------------------------------------------------------------------------------------------
// P-B2a gate-host instances (决定 ⑥–⑬)
// -------------------------------------------------------------------------------------------

/** Where the browser posts a credential for `gateId` — same origin, Caddy `handle_path /gate-host/*`
 *  → the gate host's `/i/<gateId>/gate/connected-accounts` (决定 ⑩). */
export function gateHostCredentialUrl(gateId: string): string {
  return `/gate-host/i/${encodeURIComponent(gateId)}/gate/connected-accounts`;
}

/** S11 P1-F: the connector presets this deployment ships (`application/gates/presets.ts`), each
 *  with what its connector already holds here. */
export const listConnectorPresetsHandler: CapabilityHandler = async (client) => {
  const presets = await loadConnectorPresets();
  const occupancy = await readConnectorOccupancy(
    client,
    presets.map((preset) => preset.name),
  );
  const items: ConnectorPresetWire[] = presets.map((preset) => {
    const held = occupancy.get(preset.name);
    return {
      name: preset.name,
      displayName: preset.displayName,
      summary: preset.summary,
      transportKind: preset.transportKind,
      credentialMode: preset.credentialMode,
      targetHint: preset.targetHint,
      credentialHint: preset.credentialHint,
      operations: preset.operations.map(toWireGateOperation),
      packagedConnector: held?.packaged ?? false,
      instanceCount: held?.instanceCount ?? 0,
    };
  });
  return { result: { items } };
};

/** The definition `create_gate_instance` stores, and the connector the instance joins
 *  (`resolveHostedDefinition`: the preset's, else exactly what was typed). */
async function requestedDefinition(
  input: HostedGateRequest,
): Promise<{ readonly definition: GateHostedDefinitionWire; readonly connector: string }> {
  const resolved = resolveHostedDefinition(
    input,
    input.preset !== undefined ? await loadConnectorPresets() : [],
  );
  if (resolved.refused !== null) {
    throw new PlatformAdminError(
      'connector_preset_not_found',
      `connector preset "${input.preset}" is not in this deployment`,
    );
  }
  return { definition: resolved.definition, connector: resolved.connector };
}

export const createGateInstanceHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
  ctx,
) => {
  const input = params as HostedGateRequest;
  const { definition, connector } = await requestedDefinition(input);
  // Review of #549 (the gate-instance half of legacy 186): the definition is stored as given, sent
  // to the gate host, and shown to every platform administrator and enabling workspace — a
  // credential in its target or manifest source is refused before anything is written. The gate
  // host takes the credential through its own entry (`issue_gate_host_token`), never the kernel.
  assertConnectionParamsCarryNoCredentials('create_gate_instance', {
    target: definition.target,
    manifestSource: definition.manifestSource,
  });
  const outcome = await createHostedGateInstance(client, {
    gateId: input.gateId,
    displayName: input.displayName ?? input.gateId,
    connector,
    definition,
  });
  if (outcome.refused !== null) {
    throw new PlatformAdminError(
      outcome.refused,
      hostedGateRefusalMessage(outcome.refused, input.gateId, connector, definition),
    );
  }
  if (outcome.connectorCreated) {
    // P1: a new connector starts `platform_preset` with no `set_connector_mode` row of its own, so
    // its creation is recorded against it — the same connector-keyed shape as
    // `connector.entry_handles_revoked` (dispatch's own row for this call names the instance).
    await writeAudit(client, {
      workspaceId: null,
      actorPrincipalId: null,
      actorUserId: ctx?.platformUser?.id,
      action: 'connector.created',
      resourceType: 'connector',
      payload: {
        resourceRef: connector,
        kind: definition.transportKind,
        mode: 'platform_preset',
        gateId: input.gateId,
        ...(definition.preset !== undefined ? { preset: definition.preset } : {}),
      },
    });
  }
  const instance = await requireGateInstance(client, input.gateId);
  return {
    result: await shownGateInstance(client, instance),
    resourceType: 'gate_instance',
    resourceId: instance.gateId,
    // Legacy 606: a preset's instance never types `credentialMode` at all (the params copy shows
    // it only where it was typed, legacy 194) — so the row records the definition as resolved:
    // its connector, kind and mode, the fields an admin proposal's `gate_instance.created` row
    // records. Closed enums and a connector name.
    auditPayload: {
      connector,
      transportKind: definition.transportKind,
      credentialMode: definition.credentialMode,
    },
  };
};

export const deleteGateInstanceHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
) => {
  const input = params as { gateId: string };
  // Legacy 254: locked before the delete; the instance's open enable requests end after it.
  await lockGateInstancesAvailabilityExclusive(client, [input.gateId]);
  const outcome = await deleteHostedGateInstance(client, input.gateId);
  if (outcome === 'not_found') {
    throw new PlatformAdminError('gate_not_found', 'gate instance not found');
  }
  if (outcome === 'not_hosted') {
    throw new PlatformAdminError(
      'gate_not_hosted',
      'only a gate-host instance can be deleted; a packaged gate disappears when its container stops announcing',
    );
  }
  if (outcome === 'in_use') {
    throw new PlatformAdminError(
      'gate_in_use',
      'a workspace still has this instance enabled — disable it instead (links are never torn down by the platform)',
    );
  }
  const cancelledRequests = await cancelGateInstanceEnableRequests(client, [input.gateId]);
  return {
    result: { gateId: input.gateId, deleted: true },
    resourceType: 'gate_instance',
    resourceId: input.gateId,
    ...(cancelledRequests.length > 0
      ? { auditPayload: cancelledGateInstanceEnableRequestsAuditPayload(cancelledRequests) }
      : {}),
  };
};

/** Platform side of 决定 ⑩: a 5-minute token for the instance-wide (`shared`) credential slot. The
 *  credential itself never reaches the kernel — the browser posts it to the gate host. */
export const issueGateHostTokenHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
  ctx,
) => {
  const input = params as { gateId: string };
  const instance = await requireGateInstance(client, input.gateId);
  if (!instance.hosted || !instance.definition) {
    throw new PlatformAdminError(
      'gate_not_hosted',
      'credentials can only be entered for a gate-host instance; a packaged gate holds its own',
    );
  }
  if (instance.definition.credentialMode !== 'shared') {
    throw new PlatformAdminError(
      'credential_mode_mismatch',
      'this instance takes one credential per member (connected_account) — each member enters their own from the workspace',
    );
  }
  const subject = ctx?.platformUser?.id;
  if (!subject) throw new Error('issue_gate_host_token invoked outside a platform transaction');
  const { privateKey } = getConfiguredTaskRuntime();
  const minted = await mintGateHostToken({
    privateKey,
    gateId: instance.gateId,
    onBehalfOf: GATE_SHARED_CREDENTIAL_SLOT,
    subject,
  });
  return {
    result: {
      gateId: instance.gateId,
      token: minted.token,
      url: gateHostCredentialUrl(instance.gateId),
      onBehalfOf: GATE_SHARED_CREDENTIAL_SLOT,
      credentialMode: 'shared',
      expiresAt: minted.expiresAt.toISOString(),
    },
    resourceType: 'gate_instance',
    resourceId: instance.gateId,
  };
};
