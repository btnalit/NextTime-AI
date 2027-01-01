import type {
  AvailableGateInstanceWire,
  ConnectorWire,
  ExternalRuntimeWire,
  GateChangeScopeWire,
  GateHostedDefinitionWire,
  GateInstanceWire,
  GateLogScopeWire,
  Operation,
  PendingGateManifestWire,
} from '@nexttime/shared';
import {
  CONNECTOR_NAME_PATTERN,
  GateAnnouncedChangeScopeSchema,
  GateAnnouncedLogScopeSchema,
  GateHostedDefinitionWireSchema,
  OperationSchema,
  UnstorableTextError,
  findUnstorableText,
  isGenericConnector,
  sessionShortId,
  storableValue,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { setWorkspaceContext } from '../../adapters/db/platform-context.js';
import {
  lockSessions,
  revokeSession,
  revokeWorkspaceEntrySessionHandles,
} from '../../governance/capability/index.js';
import {
  type ConnectionCredentialField,
  findConnectionParamsCredential,
  redactConnectionAddress,
} from '../../governance/connections/index.js';
import {
  assertOperationTargets,
  isOperationDisabled,
  storableManifestOperation,
} from '../../governance/gatekeepers/index.js';
import { shownFreeText } from '../../governance/redaction/index.js';
import { gateRunningDefinitions, operationsRefusedUntilAdopted } from './definition-drift.js';
import {
  type AnnouncedManifestDiff,
  canonicalJson,
  diffAnnouncedManifest,
  isReviewedManifestChange,
  manifestDigest,
  toWireGateOperation,
} from './manifest-review.js';

/**
 * application/gates/store: the P-B1 integration catalog — `connectors`, `gate_instances`,
 * `workspace_gate_links` (migration core 0023; docs/platform-admin-design.md §6.3). Plain SQL
 * helpers used by three callers with three transaction shapes:
 *   - `interfaces/http/internal/gates.ts` (`POST /internal/gates/announce`, admin client — a gate
 *     has no user and no Principal; the announcement carries endpoints and manifests only);
 *   - the platform handlers (`withPlatform`: reads and every write to the two catalog tables);
 *   - the workspace handlers and the approval decision (a workspace transaction: reads through the
 *     `*_read_all` policies, link rows through the workspace-isolation policy).
 */

export const GATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
export { CONNECTOR_NAME_PATTERN };

export type GateTransportKind = 'http' | 'mcp' | 'cli' | 'ssh';
export type ConnectorMode = 'disabled' | 'self_serve' | 'platform_preset';
export type GateInstanceStatus = 'discovered' | 'enabled' | 'disabled' | 'lost';
export type GateTrust = 'byo' | 'vetted';
export type GateHealth = 'ok' | 'misconfigured' | 'unreachable' | 'unauthorized' | 'unknown';

export const AnnounceBodySchema = z
  .object({
    gateId: z.string().regex(GATE_ID_PATTERN),
    connector: z.string().regex(CONNECTOR_NAME_PATTERN),
    transportKind: z.enum(['http', 'mcp', 'cli', 'ssh']),
    /** Human-readable target (the external system's base URL or API address, an MCP server URL). Never
     *  a credential. */
    target: z.string().max(500).optional(),
    /** The gate's own base URL as the kernel must call it (compose service name + port). */
    endpoint: z.string().min(1).max(500),
    healthEndpoint: z.string().max(500).optional(),
    displayName: z.string().min(1).max(120).optional(),
    operations: z.array(OperationSchema).max(500),
    /** Legacy 1153: what this gate's change Operations could act on. Absent for a gate that holds
     *  its changes to no list (most gates). */
    changeScope: GateAnnouncedChangeScopeSchema.optional(),
    /** Legacy 1164: the platform's own services this gate could read the log of. Absent for a gate
     *  that holds its log reads to no list: most gates, and one built before it. */
    logScope: GateAnnouncedLogScopeSchema.optional(),
    /** Legacy 1185: the Operations the gate's own configuration refuses whatever their params are.
     *  Absent when there are none (and from a gate built before it). */
    unusableOperations: z.array(z.string()).max(500).optional(),
  })
  .strict();
export type AnnounceBody = z.infer<typeof AnnounceBodySchema>;

/**
 * Legacy 320: an announcement made storable, or refused (`UnstorableTextError`, or
 * `OperationNameInvalidError` for an Operation name, or `OperationTargetInvalidError` for target
 * declarations (S11 GO12) — all 400, nothing written). Postgres cannot
 * store U+0000 — nor, in `jsonb`, half of a surrogate pair (legacy 837) — and a heartbeat that
 * fails on it would leave the instance to go `lost`. The display name is a label for a reader, so
 * either is stored there as its stand-in (`\u{0}`, U+FFFD); the addresses
 * (`target`, `endpoint`, `healthEndpoint`) are settings the kernel acts on and refuse; each
 * Operation is decided as an import decides it (`storableManifestOperation`: description escaped,
 * anything else refused). `gateId` and `connector` are already held to their patterns.
 */
export function storableAnnouncement(body: AnnounceBody): AnnounceBody {
  const { displayName, operations, ...settings } = body;
  const unstorable = findUnstorableText(settings);
  if (unstorable !== undefined) {
    throw new UnstorableTextError('gates/announce', unstorable, 'the field');
  }
  // S11 GO12 (I-Q4): two Operations naming one type by different numbers of params are refused
  // as a manifest an import would refuse (`OperationTargetInvalidError`, 400, nothing written).
  assertOperationTargets(operations);
  return {
    ...body,
    ...(displayName !== undefined ? { displayName: storableValue(displayName).value } : {}),
    operations: operations.map(storableManifestOperation),
  };
}

interface ConnectorDbRow {
  name: string;
  kind: GateTransportKind;
  packaged: boolean;
  mode: ConnectorMode;
  disabled_operations: unknown;
  updated_at: Date | null;
  operation_count: number;
  instance_count: number;
  self_connection_count: number;
  suspended_self_connection_count: number;
}

interface GateInstanceDbRow {
  gate_id: string;
  connector: string;
  display_name: string;
  transport_kind: GateTransportKind;
  target: string;
  endpoint: string;
  health_endpoint: string | null;
  operations: unknown;
  status: GateInstanceStatus;
  trust: GateTrust;
  health: GateHealth;
  last_seen_at: Date | null;
  last_checked_at: Date | null;
  created_at: Date;
  updated_at: Date;
  enabled_workspace_count: number;
  hosted: boolean;
  definition: unknown;
  pending_operations: unknown;
  pending_announced_at: Date | null;
  change_scope_announced: unknown;
  change_scope_allowed: string[] | null;
  log_scope_announced: unknown;
  log_scope_allowed: string[] | null;
  unusable_operations: string[];
}

const GATE_INSTANCE_SELECT = `
  select g.gate_id, g.connector, g.display_name, g.transport_kind, g.target, g.endpoint,
         g.health_endpoint, g.operations, g.status, g.trust, g.health, g.last_seen_at,
         g.last_checked_at, g.created_at, g.updated_at, g.hosted, g.definition,
         g.pending_operations, g.pending_announced_at,
         g.change_scope_announced, g.change_scope_allowed,
         g.log_scope_announced, g.log_scope_allowed, g.unusable_operations,
         (select count(*)::int from workspace_gate_links l where l.gate_id = g.gate_id)
           as enabled_workspace_count
    from gate_instances g`;

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export function operationsOf(value: unknown): Operation[] {
  if (!Array.isArray(value)) return [];
  const parsed: Operation[] = [];
  for (const entry of value) {
    const result = OperationSchema.safeParse(entry);
    if (result.success) parsed.push(result.data);
  }
  return parsed;
}

export function toWireConnector(row: ConnectorDbRow): ConnectorWire {
  return {
    name: row.name,
    kind: row.kind,
    packaged: row.packaged,
    mode: row.mode,
    disabledOperations: stringList(row.disabled_operations),
    operationCount: row.operation_count,
    instanceCount: row.instance_count,
    selfConnectionCount: row.self_connection_count,
    suspendedSelfConnectionCount: row.suspended_self_connection_count,
    updatedAt: row.updated_at ? row.updated_at.toISOString() : null,
  };
}

export function hostedDefinitionOf(value: unknown): GateHostedDefinitionWire | null {
  if (value === null || value === undefined) return null;
  const parsed = GateHostedDefinitionWireSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** R-18 (D-18): the held announcement as the administrator reviews it — `null` when nothing is
 *  pending. The digest is over the stored value, the one `confirmPendingManifest` checks. */
export function pendingManifestOf(row: {
  operations: unknown;
  pending_operations: unknown;
  pending_announced_at: Date | null;
  updated_at: Date;
}): PendingGateManifestWire | null {
  if (row.pending_operations === null || row.pending_operations === undefined) return null;
  const pending = operationsOf(row.pending_operations);
  return {
    digest: manifestDigest(row.pending_operations),
    announcedAt: (row.pending_announced_at ?? row.updated_at).toISOString(),
    operationCount: pending.length,
    ...diffAnnouncedManifest(operationsOf(row.operations), pending),
    refusedOperations: operationsRefusedUntilAdopted(gateRunningDefinitions(row)),
  };
}

/** Legacy 1153: the instance's change scope — what its gate announced with the list an administrator
 *  set (`null`: not set) — or `null` when the gate announces none. */
export function changeScopeOf(row: {
  change_scope_announced: unknown;
  change_scope_allowed: string[] | null;
}): GateChangeScopeWire | null {
  const announced = GateAnnouncedChangeScopeSchema.safeParse(row.change_scope_announced);
  return announced.success ? { ...announced.data, allowed: row.change_scope_allowed } : null;
}

/** Legacy 1164: the instance's log scope — what its gate announced (`null`: none, so it checks no
 *  list) with the list an administrator set (`null`: not set) — or `null` when there is neither. */
export function logScopeOf(row: {
  log_scope_announced: unknown;
  log_scope_allowed: string[] | null;
}): GateLogScopeWire | null {
  const announced = GateAnnouncedLogScopeSchema.safeParse(row.log_scope_announced).data ?? null;
  const allowed = row.log_scope_allowed;
  return announced === null && allowed === null ? null : { announced, allowed };
}

/** S8 W1-C (leftover 48 "GateInstanceWire 只有 enabledWorkspaceCount 无工作区列表"): the bound on
 *  `enablingWorkspaces` — `enabledWorkspaceCount` stays the true, untruncated total either way. */
export const ENABLING_WORKSPACES_LIMIT = 20;

export function toWireGateInstance(
  row: GateInstanceDbRow,
  enablingWorkspaces: readonly { readonly id: string; readonly name: string }[] = [],
): GateInstanceWire {
  const operations = operationsOf(row.operations);
  return {
    gateId: row.gate_id,
    connector: row.connector,
    displayName: row.display_name,
    transportKind: row.transport_kind,
    target: row.target,
    endpoint: row.endpoint,
    status: row.status,
    trust: row.trust,
    health: row.health,
    ...(row.health === 'misconfigured' ? { unusableOperations: row.unusable_operations } : {}),
    lastSeenAt: row.last_seen_at ? row.last_seen_at.toISOString() : null,
    lastCheckedAt: row.last_checked_at ? row.last_checked_at.toISOString() : null,
    operationCount: operations.length,
    enabledWorkspaceCount: row.enabled_workspace_count,
    enablingWorkspaces: enablingWorkspaces.map((w) => ({ id: w.id, name: w.name })),
    hosted: row.hosted,
    definition: hostedDefinitionOf(row.definition),
    operations: operations.map(toWireGateOperation),
    pendingManifest: pendingManifestOf(row),
    changeScope: changeScopeOf(row),
    logScope: logScopeOf(row),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** A gate instance as a capability shows it (#620 review M2): its addresses — `target`,
 *  `endpoint`, and a gate-host definition's `target` / `manifestSource` — through
 *  `redactConnectionAddress`, the rule every display of a gate address uses. One created or
 *  announced before #549 can still carry a credential (`scrub-raw-secrets` counts it,
 *  `gateInstanceAddresses`, for an administrator to recreate). `toWireGateInstance` stays the
 *  stored value: the kernel's own reads (the test probe, the enable landing and its credential
 *  refusal) need where the gate really is. No capability takes an address back from this view
 *  (`update_gate_instance` patches name, status and trust only). */
export function displayedGateInstance(instance: GateInstanceWire): GateInstanceWire {
  return {
    ...instance,
    target: redactConnectionAddress('target', instance.target),
    endpoint: redactConnectionAddress('endpoint', instance.endpoint),
    definition:
      instance.definition === null
        ? null
        : {
            ...instance.definition,
            target: redactConnectionAddress('target', instance.definition.target),
            manifestSource:
              instance.definition.manifestSource === null
                ? null
                : redactConnectionAddress('manifestSource', instance.definition.manifestSource),
          },
  };
}

// -------------------------------------------------------------------------------------------
// connectors
// -------------------------------------------------------------------------------------------

const CONNECTOR_SELECT = `
  select c.name, c.kind, c.packaged, c.mode, c.disabled_operations, c.updated_at,
         (select count(distinct op->>'name')::int
            from gate_instances g, jsonb_array_elements(g.operations) op
           where g.connector = c.name) as operation_count,
         (select count(*)::int from gate_instances g where g.connector = c.name) as instance_count,
         -- P0b: the platform plane counts every workspace's; under a workspace transaction RLS
         -- (core 0045) leaves that workspace's own — no workspace-side caller reads these two.
         (select count(*)::int from workspace_self_connections s where s.connector = c.name)
           as self_connection_count,
         (select count(*)::int from workspace_self_connections s
           where s.connector = c.name and s.suspended_at is not null)
           as suspended_self_connection_count
    from connectors c`;

export async function listConnectors(client: PoolClient): Promise<ConnectorWire[]> {
  const result = await client.query<ConnectorDbRow>(
    `${CONNECTOR_SELECT} order by c.packaged desc, c.name`,
  );
  return result.rows.map(toWireConnector);
}

/** S11 P1-F: for each of `names` that a connector carries, whether a packaged gate holds it and how
 *  many gate instances it holds — what a connector preset of that name can still do here (a preset
 *  instance never joins a packaged gate's connector, `fitConnector`). A name no connector carries is
 *  absent: nothing holds it yet. Readable from every workspace transaction (core 0023). */
export async function readConnectorOccupancy(
  client: PoolClient,
  names: readonly string[],
): Promise<ReadonlyMap<string, { readonly packaged: boolean; readonly instanceCount: number }>> {
  if (names.length === 0) return new Map();
  const result = await client.query<{ name: string; packaged: boolean; instance_count: number }>(
    `select c.name, c.packaged,
            (select count(*)::int from gate_instances g where g.connector = c.name) as instance_count
       from connectors c
      where c.name = any($1::text[])`,
    [names],
  );
  return new Map(
    result.rows.map((row) => [
      row.name,
      { packaged: row.packaged, instanceCount: row.instance_count },
    ]),
  );
}

export async function getConnector(
  client: PoolClient,
  name: string,
): Promise<ConnectorWire | null> {
  const result = await client.query<ConnectorDbRow>(`${CONNECTOR_SELECT} where c.name = $1`, [
    name,
  ]);
  const row = result.rows[0];
  return row ? toWireConnector(row) : null;
}

export async function updateConnector(
  client: PoolClient,
  name: string,
  patch: { mode?: ConnectorMode; disabledOperations?: readonly string[] },
): Promise<void> {
  await client.query(
    `update connectors
        set mode = coalesce($2, mode),
            disabled_operations = coalesce($3::jsonb, disabled_operations),
            updated_at = now()
      where name = $1`,
    [
      name,
      patch.mode ?? null,
      patch.disabledOperations === undefined ? null : JSON.stringify(patch.disabledOperations),
    ],
  );
}

/** R-40 (maintainer decision D-19): a connector's three-state mode as seen from any transaction
 *  (`connectors_read_all`) — `null` for a name no connector row carries. `create_connection` and
 *  `request_connection` (application/gateway/connection-handlers.ts) read it for the generic
 *  connector named by the connection's `kind`. */
export async function readConnectorMode(
  client: PoolClient,
  name: string,
): Promise<ConnectorMode | null> {
  const result = await client.query<{ mode: ConnectorMode }>(
    'select mode from connectors where name = $1',
    [name],
  );
  return result.rows[0]?.mode ?? null;
}

/** The connector's deny list as seen from any transaction (`connectors_read_all`). */
export async function readDisabledOperations(
  client: PoolClient,
  connector: string,
): Promise<string[]> {
  const result = await client.query<{ disabled_operations: unknown }>(
    'select disabled_operations from connectors where name = $1',
    [connector],
  );
  return stringList(result.rows[0]?.disabled_operations);
}

// -------------------------------------------------------------------------------------------
// gate instances
// -------------------------------------------------------------------------------------------

/**
 * Which kind of gate process announced — the caller class the internal-plane guard authenticated
 * (R-03, D-02): `gate` is every packaged gate (one shared credential, `internal_gate_to_kernel`),
 * `gate-host` the generic gate host (`internal_gate_host_to_kernel`). A packaged gate owns only
 * the instances it announced itself (`hosted = false`); the gate host only the ones an
 * administrator created for it (`hosted = true`).
 */
export type GateAnnouncer = 'gate' | 'gate-host';

export interface AnnounceOutcome {
  readonly gateId: string;
  readonly created: boolean;
  /** The announced identity fields (connector / transport kind / endpoint) differ from what an
   *  `enabled` / `disabled` instance was recorded with — the stored values were kept. */
  readonly identityMismatch: boolean;
  readonly status: GateInstanceStatus;
  /** P-B2a: a gate-host instance not yet decided (never seen, or seen and still `discovered`) was
   *  announced with a connector / transport kind other than its own definition — nothing was
   *  written (the host derives both from the definition, so this can only be a stray or hostile
   *  announcement, or a gate host older than the kernel; review of #644). A decided one is frozen
   *  instead (`identityMismatch`). */
  readonly rejected?: boolean;
  /** R-03 review: the announcing class does not own this instance — a packaged gate announced a
   *  gate-host (`hosted`) instance, or the gate host announced one that is not hosted (or does not
   *  exist: the host serves only instances an administrator created). Nothing was written. */
  readonly announcerMismatch?: boolean;
  /** R-18 (D-18): the announced manifest changes what this already-decided instance can do, so it
   *  was stored as `pending_operations` (newly, or replacing a different pending one) and the
   *  manifest in effect was kept. Not set when the same pending manifest was simply re-announced. */
  readonly manifestHeld?: boolean;
  /** Review of #549 (legacy 186, gate-instance half): the announced `target` or `endpoint` carries
   *  a credential (`findConnectionParamsCredential`) that this instance was not already stored
   *  with — nothing was written. Names the field, never the value. */
  readonly credentialRefused?: { readonly field: ConnectionCredentialField };
  /** P1 (review of #644): the announced connector cannot hold this instance (`fitConnector`) —
   *  another transport kind, or not a packaged gate's for a packaged gate (a generic connector, or
   *  one created for gate-host instances). Nothing was written. */
  readonly connectorRefused?: ConnectorFitRefusal;
}

/** Why a connector cannot hold an instance (P1, review of #644). */
export type ConnectorFitRefusal =
  /** The connector is of another transport kind than the instance. */
  | 'connector_kind_mismatch'
  /** A gate-host instance named a packaged gate's connector. */
  | 'connector_packaged'
  /** A packaged gate announced a connector that is not a packaged gate's — a generic one, or one
   *  created for gate-host instances. */
  | 'connector_not_packaged';

/**
 * The connector rule (P1, review of #644), one for every write of an instance's connector —
 * `create_gate_instance` and every announcement that writes it (first or later, packaged gate or
 * gate host). All instances of a connector share its transport kind, and its class: a packaged
 * gate files under a packaged connector (its own `GATE_CONNECTOR`), a gate-host instance under the
 * generic connector of its kind or one an administrator named for gate-host instances. A generic
 * name is held to that without reading its row (seeded by core 0023). A name no row carries yet is
 * created here, of the instance's kind and class, `platform_preset` — a packaged gate's first
 * announcement, or `create_gate_instance` naming a new system. Runs in the caller's transaction
 * before the instance is written, so a refusal writes nothing (a row is only ever inserted when it
 * then fits); a concurrent writer of the same new name is waited on and its row then judged.
 */
async function fitConnector(
  client: PoolClient,
  input: { readonly name: string; readonly kind: GateTransportKind; readonly packaged: boolean },
): Promise<
  { readonly refused: ConnectorFitRefusal } | { readonly refused: null; readonly created: boolean }
> {
  if (isGenericConnector(input.name)) {
    if (input.packaged) return { refused: 'connector_not_packaged' };
    if (input.name !== input.kind) return { refused: 'connector_kind_mismatch' };
    return { refused: null, created: false };
  }
  const inserted = await client.query(
    `insert into connectors (name, kind, packaged, mode)
     values ($1, $2, $3, 'platform_preset')
     on conflict (name) do nothing`,
    [input.name, input.kind, input.packaged],
  );
  const row = (
    await client.query<{ kind: GateTransportKind; packaged: boolean }>(
      'select kind, packaged from connectors where name = $1',
      [input.name],
    )
  ).rows[0];
  if (!row || row.kind !== input.kind) return { refused: 'connector_kind_mismatch' };
  if (row.packaged !== input.packaged) {
    return { refused: input.packaged ? 'connector_not_packaged' : 'connector_packaged' };
  }
  return { refused: null, created: (inserted.rowCount ?? 0) === 1 };
}

/**
 * Upsert from `POST /internal/gates/announce`, as `announcer` (the caller class the internal-plane
 * guard authenticated). First the class must own the instance (R-03 review, D-02 — no gate →
 * gate-host crossing): a packaged gate may announce only non-hosted instances, the gate host only
 * hosted ones that already exist; anything else is refused with nothing written
 * (`announcerMismatch`). A new id lands as `discovered`. An instance the
 * administrator already decided on (`enabled` / `disabled`) keeps that status **and its identity**
 * — connector, transport kind and endpoint are frozen once decided, so a second container reusing
 * an enabled `GATE_ID` cannot redirect where later enables point (design §6.3 "防止第二个容器用同名
 * 顶替已启用的门"; every packaged gate shares one announce credential, so the credential does not
 * tell two packaged gates apart). Such an announcement still counts as a heartbeat but marks health
 * `unknown`, changes nothing else (not the manifest, not the `target`) and is reported to the
 * caller (`identityMismatch`) for the log. From a matching identity, the human-readable `target`
 * may change on every announce. A `lost` instance that reappears returns to the status it had
 * before it was lost (`status_before_lost`).
 *
 * The manifest (R-18, decision D-18): until the administrator decides, every announce replaces
 * `operations`. Once the instance is decided (`enabled` / `disabled`, also across a `lost` spell
 * and for a gate-host instance decided before its host first spoke), an announcement that changes
 * the Operation set or a reviewed field (`isReviewedManifestChange` — everything but
 * `description`) does not take effect: it is held as `pending_operations` and the manifest in
 * effect stays until an administrator confirms that exact version (`confirmPendingManifest`,
 * by digest). A re-announce of the manifest in effect (a gate restart) writes it as before and
 * drops any pending one — the gate no longer announces it — so the normal case never creates a
 * pending item. A newer build that legitimately adds Operations is exactly what the administrator
 * is asked to look at: the credential proves who announced, the confirmation that someone looked
 * at what changed.
 */
export async function upsertAnnouncement(
  client: PoolClient,
  body: AnnounceBody,
  announcer: GateAnnouncer,
): Promise<AnnounceOutcome> {
  const existing = await client.query<{
    status: GateInstanceStatus;
    status_before_lost: GateInstanceStatus | null;
    connector: string;
    transport_kind: GateTransportKind;
    target: string;
    endpoint: string;
    hosted: boolean;
    last_seen_at: Date | null;
    operations: unknown;
    pending_operations: unknown;
  }>(
    `select status, status_before_lost, connector, transport_kind, target, endpoint, hosted,
            last_seen_at, operations, pending_operations
       from gate_instances where gate_id = $1 for update`,
    [body.gateId],
  );
  const before = existing.rows[0];
  if ((announcer === 'gate-host') !== (before?.hosted === true)) {
    return {
      gateId: body.gateId,
      created: false,
      identityMismatch: false,
      status: before?.status ?? 'discovered',
      announcerMismatch: true,
    };
  }
  // Review of #549 (legacy 186, gate-instance half): an address carrying a credential is never
  // written — unless the instance already holds exactly that value (created or announced before the
  // rule), so a running gate keeps its heartbeat on upgrade; `cli/scrub-raw-secrets` counts those
  // rows for the administrator to recreate.
  const announcedTarget = body.target ?? '';
  const refusedField: ConnectionCredentialField | null =
    announcedTarget !== before?.target &&
    findConnectionParamsCredential({ target: announcedTarget }) !== null
      ? 'target'
      : body.endpoint !== before?.endpoint &&
          findConnectionParamsCredential({ endpoint: body.endpoint }) !== null
        ? 'endpoint'
        : null;
  if (refusedField !== null) {
    return {
      gateId: body.gateId,
      created: false,
      identityMismatch: false,
      status: before?.status ?? 'discovered',
      credentialRefused: { field: refusedField },
    };
  }
  const decided =
    before !== undefined && (before.status === 'enabled' || before.status === 'disabled');
  const restoredStatus =
    before?.status === 'lost' ? (before.status_before_lost ?? 'discovered') : undefined;
  const decidedAfterLost = restoredStatus === 'enabled' || restoredStatus === 'disabled';
  // P-B2a (决定 ⑧): a gate-host instance is created by the administrator with an empty endpoint; its
  // *first* announcement (never seen yet) fills the identity in, so the freeze starts once it has
  // been seen (relevant when the administrator enabled / disabled it before the host spoke). Every
  // other decided instance is frozen from the decision on (P-B1).
  const neverSeenHosted = before?.hosted === true && before.last_seen_at === null;
  const frozen = (decided || decidedAfterLost) && !neverSeenHosted;
  if (
    before?.hosted === true &&
    !frozen &&
    (before.connector !== body.connector || before.transport_kind !== body.transportKind)
  ) {
    // Kind and connector come from the administrator's definition (`create_gate_instance`) and
    // must match on every announcement the freeze does not already cover — the first one and any
    // while the instance is still undecided (review of #644: only the first was checked, so a later
    // one re-filed a `discovered` instance, and could even create a packaged connector for it).
    // Refuse rather than let an announcement redefine them.
    return {
      gateId: body.gateId,
      created: false,
      identityMismatch: true,
      status: before.status,
      rejected: true,
    };
  }
  const identityMismatch =
    frozen &&
    before !== undefined &&
    (before.connector !== body.connector ||
      before.transport_kind !== body.transportKind ||
      before.endpoint !== body.endpoint);
  const status: GateInstanceStatus = !before
    ? 'discovered'
    : before.status === 'lost'
      ? (restoredStatus ?? 'discovered')
      : before.status;
  const displayName = body.displayName ?? body.gateId;
  // R-18 (D-18): which manifest this announce writes. `liveManifest` replaces `operations` (`null`
  // keeps it); `pendingManifest` becomes `pending_operations` (`null` clears it). Neither is
  // written on an identity mismatch (the frozen statement below ignores both then).
  const announcedManifest = JSON.stringify(body.operations);
  const manifestPinned = decided || decidedAfterLost;
  const held =
    manifestPinned &&
    before !== undefined &&
    isReviewedManifestChange(operationsOf(before.operations), body.operations);
  const liveManifest = held ? null : announcedManifest;
  const pendingManifest = held ? announcedManifest : null;
  const manifestHeld =
    held &&
    !identityMismatch &&
    canonicalJson(before?.pending_operations ?? null) !== canonicalJson(body.operations);
  // Legacies 1153, 1164: what the gate reports, replaced whole by every announcement from a matching
  // identity; never `change_scope_allowed` or `log_scope_allowed`, which only
  // `update_gate_instance` writes.
  const announcedChangeScope =
    body.changeScope === undefined ? null : JSON.stringify(body.changeScope);
  const announcedLogScope = body.logScope === undefined ? null : JSON.stringify(body.logScope);
  // Legacy 1185: a gate that answers but says its own configuration refuses some of the Operations
  // it lists. Names it does not list say nothing about what it announces, so they do not count.
  const announcedNames = new Set(body.operations.map((operation) => operation.name));
  const unusableOperations = [...new Set(body.unusableOperations ?? [])].filter((name) =>
    announcedNames.has(name),
  );
  const health: GateHealth = unusableOperations.length > 0 ? 'misconfigured' : 'ok';
  if (!frozen) {
    // Only where the announced connector is about to be written (`gate_instances.connector`
    // references it) — never for a refused or a frozen announcement. P1 (review of #644): the same
    // connector rule as `create_gate_instance`, on every such announcement.
    const fit = await fitConnector(client, {
      name: body.connector,
      kind: body.transportKind,
      packaged: announcer === 'gate',
    });
    if (fit.refused !== null) {
      return {
        gateId: body.gateId,
        created: false,
        identityMismatch: false,
        status: before?.status ?? 'discovered',
        connectorRefused: fit.refused,
      };
    }
  }
  if (!before) {
    await client.query(
      `insert into gate_instances
         (gate_id, connector, display_name, transport_kind, target, endpoint, health_endpoint,
          operations, change_scope_announced, log_scope_announced, status, health,
          unusable_operations, last_seen_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $12::jsonb, 'discovered', $10,
               $11::text[], now(), now())`,
      [
        body.gateId,
        body.connector,
        displayName,
        body.transportKind,
        body.target ?? '',
        body.endpoint,
        body.healthEndpoint ?? null,
        JSON.stringify(body.operations),
        announcedChangeScope,
        health,
        unusableOperations,
        announcedLogScope,
      ],
    );
  } else if (frozen) {
    await client.query(
      `update gate_instances
          set target = case when $4 then target else $2 end,
              operations = case when $4 or $3::jsonb is null then operations else $3::jsonb end,
              pending_operations = case when $4 then pending_operations else $7::jsonb end,
              pending_announced_at = case
                when $4 then pending_announced_at
                when $7::jsonb is null then null
                when pending_operations is not distinct from $7::jsonb then pending_announced_at
                else now() end,
              health_endpoint = case when $4 then health_endpoint else $5 end,
              change_scope_announced = case when $4 then change_scope_announced else $8::jsonb end,
              log_scope_announced = case when $4 then log_scope_announced else $11::jsonb end,
              status = $6,
              status_before_lost = null,
              health = case when $4 then 'unknown' else $9 end,
              unusable_operations = case when $4 then unusable_operations else $10::text[] end,
              last_seen_at = now(),
              updated_at = now()
        where gate_id = $1`,
      [
        body.gateId,
        body.target ?? '',
        liveManifest,
        identityMismatch,
        body.healthEndpoint ?? null,
        status,
        pendingManifest,
        announcedChangeScope,
        health,
        unusableOperations,
        announcedLogScope,
      ],
    );
  } else {
    await client.query(
      `update gate_instances
          set connector = $2,
              transport_kind = $3,
              target = $4,
              endpoint = $5,
              health_endpoint = $6,
              operations = coalesce($7::jsonb, operations),
              pending_operations = $9::jsonb,
              pending_announced_at = case
                when $9::jsonb is null then null
                when pending_operations is not distinct from $9::jsonb then pending_announced_at
                else now() end,
              change_scope_announced = $10::jsonb,
              log_scope_announced = $13::jsonb,
              status = $8,
              status_before_lost = null,
              health = $11,
              unusable_operations = $12::text[],
              last_seen_at = now(),
              updated_at = now()
        where gate_id = $1`,
      [
        body.gateId,
        body.connector,
        body.transportKind,
        body.target ?? '',
        body.endpoint,
        body.healthEndpoint ?? null,
        liveManifest,
        status,
        pendingManifest,
        announcedChangeScope,
        health,
        unusableOperations,
        announcedLogScope,
      ],
    );
  }
  return {
    gateId: body.gateId,
    created: !before,
    identityMismatch,
    status,
    ...(manifestHeld ? { manifestHeld: true } : {}),
  };
}

/** Liveness (决定 ⑤): instances whose heartbeat is older than `thresholdSeconds` become `lost`
 *  (from `enabled` / `discovered` only — an administrator's `disabled` stays). Returns the ids. */
export async function markLostGateInstances(
  client: PoolClient,
  thresholdSeconds: number,
): Promise<string[]> {
  const result = await client.query<{ gate_id: string }>(
    `update gate_instances
        set status_before_lost = status, status = 'lost', health = 'unreachable', updated_at = now()
      where status in ('enabled', 'discovered')
        and last_seen_at is not null
        and last_seen_at < now() - make_interval(secs => $1)
      returning gate_id`,
    [thresholdSeconds],
  );
  return result.rows.map((row) => row.gate_id);
}

/** The workspaces that enabled each of `gateIds`, newest link first, capped at
 *  `ENABLING_WORKSPACES_LIMIT` per gate — one query for the whole batch (never per gate id), same
 *  "bounded query count" convention `resolve_refs` (`application/gateway/resolve-refs-handler.ts`)
 *  follows. `[]` for a `gateIds` no link references (nothing enabled it, or every link is against
 *  a since-purged workspace — `workspace_gate_links`/`workspaces` share no ON DELETE that would
 *  leave a dangling row, so this is simply "no rows matched"). */
async function listEnablingWorkspaces(
  client: PoolClient,
  gateIds: readonly string[],
): Promise<ReadonlyMap<string, readonly { readonly id: string; readonly name: string }[]>> {
  if (gateIds.length === 0) return new Map();
  const result = await client.query<{ gate_id: string; id: string; name: string }>(
    `select l.gate_id, w.id, w.name
       from workspace_gate_links l
       join workspaces w on w.id = l.workspace_id
      where l.gate_id = any($1::text[])
      order by l.gate_id, l.enabled_at desc, l.workspace_id`,
    [gateIds],
  );
  const map = new Map<string, { readonly id: string; readonly name: string }[]>();
  for (const row of result.rows) {
    let bucket = map.get(row.gate_id);
    if (!bucket) {
      bucket = [];
      map.set(row.gate_id, bucket);
    }
    if (bucket.length < ENABLING_WORKSPACES_LIMIT) bucket.push({ id: row.id, name: row.name });
  }
  return map;
}

export async function listGateInstances(
  client: PoolClient,
  filter: { status?: GateInstanceStatus; connector?: string } = {},
): Promise<GateInstanceWire[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    params.push(filter.status);
    where.push(`g.status = $${params.length}`);
  }
  if (filter.connector) {
    params.push(filter.connector);
    where.push(`g.connector = $${params.length}`);
  }
  const result = await client.query<GateInstanceDbRow>(
    `${GATE_INSTANCE_SELECT}${where.length > 0 ? ` where ${where.join(' and ')}` : ''}
      order by g.created_at, g.gate_id`,
    params,
  );
  const enablingByGate = await listEnablingWorkspaces(
    client,
    result.rows.map((row) => row.gate_id),
  );
  return result.rows.map((row) => toWireGateInstance(row, enablingByGate.get(row.gate_id) ?? []));
}

export async function getGateInstance(
  client: PoolClient,
  gateId: string,
): Promise<GateInstanceWire | null> {
  const result = await client.query<GateInstanceDbRow>(
    `${GATE_INSTANCE_SELECT} where g.gate_id = $1`,
    [gateId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const enablingByGate = await listEnablingWorkspaces(client, [gateId]);
  return toWireGateInstance(row, enablingByGate.get(gateId) ?? []);
}

export async function updateGateInstance(
  client: PoolClient,
  gateId: string,
  patch: { displayName?: string; status?: 'enabled' | 'disabled'; trust?: GateTrust },
): Promise<void> {
  await client.query(
    `update gate_instances
        set display_name = coalesce($2, display_name),
            status = coalesce($3, status),
            trust = coalesce($4, trust),
            updated_at = now()
      where gate_id = $1`,
    [gateId, patch.displayName ?? null, patch.status ?? null, patch.trust ?? null],
  );
}

/** Legacy 1153: replaces the list of targets this instance's change Operations may act on; returns
 *  the list it replaced (`null`: never set). The row is locked across both, so the audit's
 *  before / after is what this write really did. */
export async function setChangeScopeAllowed(
  client: PoolClient,
  gateId: string,
  allowed: readonly string[],
): Promise<string[] | null> {
  const before = await client.query<{ change_scope_allowed: string[] | null }>(
    'select change_scope_allowed from gate_instances where gate_id = $1 for update',
    [gateId],
  );
  await client.query(
    'update gate_instances set change_scope_allowed = $2::text[], updated_at = now() where gate_id = $1',
    [gateId, allowed],
  );
  return before.rows[0]?.change_scope_allowed ?? null;
}

/** Legacy 1153: the list a packaged gate reads before a change, as it stands now. `undefined` for
 *  an id no packaged gate announced — a gate-host instance has no change scope. */
export async function readChangeScopeAllowed(
  client: PoolClient,
  gateId: string,
): Promise<string[] | null | undefined> {
  const result = await client.query<{ change_scope_allowed: string[] | null }>(
    'select change_scope_allowed from gate_instances where gate_id = $1 and not hosted',
    [gateId],
  );
  return result.rows[0]?.change_scope_allowed;
}

/** Legacy 1164: `setChangeScopeAllowed` for the other list — the platform services whose log this
 *  instance's gate may read. */
export async function setLogScopeAllowed(
  client: PoolClient,
  gateId: string,
  allowed: readonly string[],
): Promise<string[] | null> {
  const before = await client.query<{ log_scope_allowed: string[] | null }>(
    'select log_scope_allowed from gate_instances where gate_id = $1 for update',
    [gateId],
  );
  await client.query(
    'update gate_instances set log_scope_allowed = $2::text[], updated_at = now() where gate_id = $1',
    [gateId, allowed],
  );
  return before.rows[0]?.log_scope_allowed ?? null;
}

/** Legacy 1164: the list a packaged gate reads before it hands out a platform service's log, as it
 *  stands now. `undefined` for an id no packaged gate announced, as `readChangeScopeAllowed`. */
export async function readLogScopeAllowed(
  client: PoolClient,
  gateId: string,
): Promise<string[] | null | undefined> {
  const result = await client.query<{ log_scope_allowed: string[] | null }>(
    'select log_scope_allowed from gate_instances where gate_id = $1 and not hosted',
    [gateId],
  );
  return result.rows[0]?.log_scope_allowed;
}

export type ConfirmPendingManifestOutcome =
  | { readonly kind: 'confirmed'; readonly diff: AnnouncedManifestDiff }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'nothing_pending' }
  | { readonly kind: 'stale' };

/** R-18 (D-18): adopts the held announcement as the manifest in effect — only when `digest` is the
 *  digest of the pending manifest as stored right now (row-locked), so a newer announce that
 *  replaced what the administrator was shown refuses (`stale`) instead of being adopted unseen. */
export async function confirmPendingManifest(
  client: PoolClient,
  gateId: string,
  digest: string,
): Promise<ConfirmPendingManifestOutcome> {
  const result = await client.query<{ operations: unknown; pending_operations: unknown }>(
    'select operations, pending_operations from gate_instances where gate_id = $1 for update',
    [gateId],
  );
  const row = result.rows[0];
  if (!row) return { kind: 'not_found' };
  if (row.pending_operations === null || row.pending_operations === undefined) {
    return { kind: 'nothing_pending' };
  }
  if (manifestDigest(row.pending_operations) !== digest) return { kind: 'stale' };
  await client.query(
    `update gate_instances
        set operations = pending_operations,
            pending_operations = null,
            pending_announced_at = null,
            updated_at = now()
      where gate_id = $1`,
    [gateId],
  );
  return {
    kind: 'confirmed',
    diff: diffAnnouncedManifest(operationsOf(row.operations), operationsOf(row.pending_operations)),
  };
}

/** `unusableOperations`: what the gate said when it answered (legacy 1185). Without it, as when it
 *  did not answer, the names of its last heartbeat stay. */
export async function recordGateInstanceCheck(
  client: PoolClient,
  gateId: string,
  health: GateHealth,
  unusableOperations?: readonly string[],
): Promise<void> {
  await client.query(
    `update gate_instances
        set health = $2,
            unusable_operations = coalesce($3::text[], unusable_operations),
            last_checked_at = now()
      where gate_id = $1`,
    [gateId, health, unusableOperations ?? null],
  );
}

// -------------------------------------------------------------------------------------------
// P-B2a gate-host instances (决定 ⑦): rows the administrator creates; the host pulls and announces
// -------------------------------------------------------------------------------------------

export interface HostedGateDefinition {
  readonly gateId: string;
  readonly displayName: string;
  /** P1: what the host announces as the instance's connector — fixed by `create_gate_instance`;
   *  an announce carrying another is refused (`upsertAnnouncement`'s `rejected`) or, once the
   *  instance is decided, kept out by the freeze (`identityMismatch`). */
  readonly connector: string;
  readonly status: GateInstanceStatus;
  readonly definition: GateHostedDefinitionWire;
  /** S11 P1-F: for an instance made from a connector preset (`definition.preset`), the preset's
   *  Operations the host builds it from (`presets.ts`'s `withPresetOperations`); absent otherwise. */
  readonly operations?: readonly Operation[];
}

/** Why `createHostedGateInstance` wrote nothing: the `gate_id` is taken, or the connector does not
 *  fit (`fitConnector` — another kind, or a packaged gate's). */
export type HostedGateInstanceRefusal =
  | 'gate_id_taken'
  | Exclude<ConnectorFitRefusal, 'connector_not_packaged'>;

/** What `createHostedGateInstance` did: written (and whether that created the connector), or why
 *  nothing was. */
export type HostedGateInstanceOutcome =
  | { readonly refused: null; readonly connectorCreated: boolean }
  | { readonly refused: HostedGateInstanceRefusal };

/**
 * Inserts a never-seen instance: `discovered`, `endpoint ''`, `health 'unknown'`, no heartbeat. It
 * lands `discovered` — not `enabled` — on purpose (review finding): the administrator enables it
 * after the host has taken it over and the endpoint / Operations are visible, exactly the packaged-
 * gate path, so an internal-token holder racing the host's first announce cannot hand workspaces a
 * live endpoint nobody reviewed.
 *
 * P1 — the connector (接入包) it joins, held to `fitConnector`'s rule: the instance's transport kind,
 * or a name of that kind that is neither a generic kind nor a packaged gate's.
 *   - The generic connector of its kind (`http` / `mcp`, seeded by core 0023): today's placement.
 *     Its mode also decides whether workspaces may connect that kind themselves (R-40), so putting
 *     it in the catalog (`platform_preset`) stops every workspace's self-connections of the kind.
 *   - A connector named after the system it serves, created here on first use (`packaged = false`,
 *     `platform_preset`, as a packaged connector's first announce creates it): its mode reaches the
 *     catalog only, so the instance is offered to workspaces once enabled and the generic one
 *     keeps its mode. A later instance of the same system joins it.
 * The connector row is written in the same transaction as the instance, so a refusal (`gate_id`
 * clash included) leaves no connector behind.
 */
export async function createHostedGateInstance(
  client: PoolClient,
  input: {
    gateId: string;
    displayName: string;
    connector: string;
    definition: GateHostedDefinitionWire;
  },
): Promise<HostedGateInstanceOutcome> {
  const kind = input.definition.transportKind;
  const fit = await fitConnector(client, { name: input.connector, kind, packaged: false });
  if (fit.refused === 'connector_not_packaged') {
    // Unreachable: only a packaged gate is refused for this.
    throw new Error('createHostedGateInstance: connector_not_packaged for a gate-host instance');
  }
  if (fit.refused !== null) return { refused: fit.refused };
  const result = await client.query(
    `insert into gate_instances
       (gate_id, connector, display_name, transport_kind, target, endpoint, health_endpoint,
        operations, status, health, hosted, definition, updated_at)
     values ($1, $2, $3, $4, $5, '', null, '[]'::jsonb, 'discovered', 'unknown', true, $6::jsonb, now())
     on conflict (gate_id) do nothing`,
    [
      input.gateId,
      input.connector,
      input.displayName,
      kind,
      input.definition.target,
      JSON.stringify(input.definition),
    ],
  );
  return (result.rowCount ?? 0) === 1
    ? { refused: null, connectorCreated: fit.created }
    : { refused: 'gate_id_taken' };
}

/** Removes a hosted instance nobody linked. `'in_use'` when a workspace still has a link (an
 *  administrator disables it instead — design §8: platform changes never tear down links). */
export async function deleteHostedGateInstance(
  client: PoolClient,
  gateId: string,
): Promise<'deleted' | 'not_found' | 'not_hosted' | 'in_use'> {
  const row = await client.query<{ hosted: boolean; links: number }>(
    `select g.hosted,
            (select count(*)::int from workspace_gate_links l where l.gate_id = g.gate_id) as links
       from gate_instances g where g.gate_id = $1 for update`,
    [gateId],
  );
  const found = row.rows[0];
  if (!found) return 'not_found';
  if (!found.hosted) return 'not_hosted';
  if (found.links > 0) return 'in_use';
  await client.query('delete from gate_instances where gate_id = $1', [gateId]);
  return 'deleted';
}

/** What the gate host pulls (`GET /internal/gate-host/instances`, 决定 ⑥): every hosted row with its
 *  definition. Status comes along so the host can log it; enforcement stays in the kernel. */
export async function listHostedGateDefinitions(
  client: PoolClient,
): Promise<HostedGateDefinition[]> {
  const result = await client.query<{
    gate_id: string;
    display_name: string;
    connector: string;
    status: GateInstanceStatus;
    definition: unknown;
  }>(
    `select gate_id, display_name, connector, status, definition
       from gate_instances where hosted order by created_at, gate_id`,
  );
  const items: HostedGateDefinition[] = [];
  for (const row of result.rows) {
    const definition = hostedDefinitionOf(row.definition);
    if (!definition) continue;
    items.push({
      gateId: row.gate_id,
      displayName: row.display_name,
      connector: row.connector,
      status: row.status,
      definition,
    });
  }
  return items;
}

// -------------------------------------------------------------------------------------------
// workspace links
// -------------------------------------------------------------------------------------------

export interface GateLinkRow {
  readonly workspaceId: string;
  readonly gateId: string;
  readonly gatekeeperObjectId: string;
  readonly enabledBy: string;
  readonly enabledAt: Date;
}

interface GateLinkDbRow {
  workspace_id: string;
  gate_id: string;
  gatekeeper_object_id: string;
  enabled_by: string;
  enabled_at: Date;
}

function mapLink(row: GateLinkDbRow): GateLinkRow {
  return {
    workspaceId: row.workspace_id,
    gateId: row.gate_id,
    gatekeeperObjectId: row.gatekeeper_object_id,
    enabledBy: row.enabled_by,
    enabledAt: row.enabled_at,
  };
}

export async function insertGateLink(
  client: PoolClient,
  input: { workspaceId: string; gateId: string; gatekeeperObjectId: string; enabledBy: string },
): Promise<void> {
  await client.query(
    `insert into workspace_gate_links (workspace_id, gate_id, gatekeeper_object_id, enabled_by)
     values ($1, $2, $3, $4)`,
    [input.workspaceId, input.gateId, input.gatekeeperObjectId, input.enabledBy],
  );
}

export async function findGateLinkByGate(
  client: PoolClient,
  workspaceId: string,
  gateId: string,
): Promise<GateLinkRow | null> {
  const result = await client.query<GateLinkDbRow>(
    `select workspace_id, gate_id, gatekeeper_object_id, enabled_by, enabled_at
       from workspace_gate_links where workspace_id = $1 and gate_id = $2`,
    [workspaceId, gateId],
  );
  return result.rows[0] ? mapLink(result.rows[0]) : null;
}

/** The reverse of `findGateLinkByGate` — from a workspace Gatekeeper Object id back to the
 *  platform gate instance it was enabled from, `null` for a Gatekeeper registered outside the
 *  platform catalog (`create_connection`, or the removed `register-gatekeeper` CLI) or one this
 *  workspace never linked. S8 W3-K1 (leftover 79): `refresh_operation_governance`'s own
 *  `no_announced_manifest` refusal is exactly this `null` case — there is no `gate_instances.
 *  operations` manifest to refresh from. At most one row exists per `(workspaceId,
 *  gatekeeperObjectId)`: core 0042's unique index (L4-13), with `resolveGateLinkTarget` refusing
 *  `gatekeeper_already_linked` before the insert would hit it — so `limit 1` is only a bound. */
export async function findGateLinkByGatekeeper(
  client: PoolClient,
  workspaceId: string,
  gatekeeperObjectId: string,
): Promise<GateLinkRow | null> {
  const result = await client.query<GateLinkDbRow>(
    `select workspace_id, gate_id, gatekeeper_object_id, enabled_by, enabled_at
       from workspace_gate_links where workspace_id = $1 and gatekeeper_object_id = $2
       limit 1`,
    [workspaceId, gatekeeperObjectId],
  );
  return result.rows[0] ? mapLink(result.rows[0]) : null;
}

/**
 * What the platform decides about one workspace Gatekeeper, by its origin (P0b: every Gatekeeper
 * has exactly one, written by the landing — `application/gates/landing.ts`):
 *
 *   - `catalog`: enabled from a platform gate instance (`workspace_gate_links`) — the connector's
 *     Operation deny list, the instance's trust and status;
 *   - `self`: connected by the workspace itself (`workspace_self_connections`, core 0045) — trust is
 *     always `byo`; `suspended` is the platform administrator's cut-off (STATUS leftover 118
 *     remainder ①, `suspend_self_connection`): every Operation of the gate is refused while set.
 *
 * Both carry `detached` (C-011): the workspace's owner detached this gate
 * (`workspace_gate_detachments`, core 0075) — the workspace's own word beside the platform's, read
 * here because every call path asks here.
 *
 * `null` from the readers below: a Gatekeeper with no origin row at all — none is left after core
 * 0045's backfill, and the landing is the only writer of Gatekeepers, so this is "no platform rule
 * recorded", treated as before (no deny list, `byo`).
 */
export type GatekeeperPlatformPolicy = CatalogGatePolicy | SelfConnectionPolicy;

export interface CatalogGatePolicy {
  readonly origin: 'catalog';
  readonly gateId: string;
  readonly connector: string;
  readonly trust: GateTrust;
  readonly instanceStatus: GateInstanceStatus;
  readonly disabledOperations: string[];
  readonly detached: boolean;
}

export interface SelfConnectionPolicy {
  readonly origin: 'self';
  readonly connector: string;
  readonly suspended: boolean;
  readonly detached: boolean;
}

interface PlatformPolicyDbRow {
  gatekeeper_object_id: string;
  origin: 'catalog' | 'self';
  gate_id: string | null;
  connector: string;
  trust: GateTrust | null;
  status: GateInstanceStatus | null;
  disabled_operations: unknown;
  suspended: boolean | null;
  detached: boolean;
}

/** C-011: whether the workspace has the Gatekeeper of row `alias` detached now. */
const detachedNow = (alias: string) => `exists (
           select 1 from workspace_gate_detachments d
            where d.workspace_id = ${alias}.workspace_id
              and d.gatekeeper_object_id = ${alias}.gatekeeper_object_id
              and d.reattached_at is null)`;

/** Both origins in one statement — a Gatekeeper has at most one row across the two (the landing
 *  deletes the self row when it links an existing Gatekeeper, and rolls back when it cannot);
 *  were both ever present, `pickPlatformPolicy` decides, not the row order. */
const PLATFORM_POLICY_SELECT = `
  select l.gatekeeper_object_id, 'catalog' as origin, l.gate_id, g.connector, g.trust, g.status,
         c.disabled_operations, null::boolean as suspended, ${detachedNow('l')} as detached
    from workspace_gate_links l
    join gate_instances g on g.gate_id = l.gate_id
    join connectors c on c.name = g.connector
   where l.workspace_id = $1 and ($2::uuid is null or l.gatekeeper_object_id = $2::uuid)
  union all
  select s.gatekeeper_object_id, 'self' as origin, null, s.connector, null, null, null,
         s.suspended_at is not null, ${detachedNow('s')}
    from workspace_self_connections s
   where s.workspace_id = $1 and ($2::uuid is null or s.gatekeeper_object_id = $2::uuid)`;

/** One Gatekeeper's rows → its policy, fail-closed: a suspended self connection wins over
 *  everything (the platform cut it off — a catalog link written next to it must not lift that,
 *  #620 review M1); otherwise the catalog row, since the platform credential and the deny list go
 *  with it; otherwise the self row. */
function pickPlatformPolicy(rows: readonly PlatformPolicyDbRow[]): GatekeeperPlatformPolicy | null {
  const row =
    rows.find((candidate) => candidate.origin === 'self' && candidate.suspended === true) ??
    rows.find((candidate) => candidate.origin === 'catalog') ??
    rows[0];
  return row ? mapPlatformPolicy(row) : null;
}

function mapPlatformPolicy(row: PlatformPolicyDbRow): GatekeeperPlatformPolicy {
  if (row.origin === 'self') {
    return {
      origin: 'self',
      connector: row.connector,
      suspended: row.suspended === true,
      detached: row.detached,
    };
  }
  return {
    origin: 'catalog',
    gateId: row.gate_id ?? '',
    connector: row.connector,
    trust: row.trust ?? 'byo',
    instanceStatus: row.status ?? 'discovered',
    disabledOperations: stringList(row.disabled_operations),
    detached: row.detached,
  };
}

export async function readGatekeeperPlatformPolicy(
  client: PoolClient,
  workspaceId: string,
  gatekeeperObjectId: string,
): Promise<GatekeeperPlatformPolicy | null> {
  const result = await client.query<PlatformPolicyDbRow>(PLATFORM_POLICY_SELECT, [
    workspaceId,
    gatekeeperObjectId,
  ]);
  return pickPlatformPolicy(result.rows);
}

/** `readGatekeeperPlatformPolicy`, batched across every Gatekeeper of the workspace in one query —
 *  for a caller that checks the whole workspace at once (`computeCapabilityReachability`,
 *  `list_allowed_operations`, the observe read models). Keyed by `gatekeeper_object_id`; a
 *  Gatekeeper with no origin row is absent (`Map.get` → `undefined`, the readers' `null`). */
export async function readGatekeeperPlatformPolicies(
  client: PoolClient,
  workspaceId: string,
): Promise<ReadonlyMap<string, GatekeeperPlatformPolicy>> {
  const result = await client.query<PlatformPolicyDbRow>(PLATFORM_POLICY_SELECT, [
    workspaceId,
    null,
  ]);
  const rowsByGatekeeperId = new Map<string, PlatformPolicyDbRow[]>();
  for (const row of result.rows) {
    const rows = rowsByGatekeeperId.get(row.gatekeeper_object_id);
    if (rows) rows.push(row);
    else rowsByGatekeeperId.set(row.gatekeeper_object_id, [row]);
  }
  const byGatekeeperId = new Map<string, GatekeeperPlatformPolicy>();
  for (const [gatekeeperId, rows] of rowsByGatekeeperId) {
    const policy = pickPlatformPolicy(rows);
    if (policy) byGatekeeperId.set(gatekeeperId, policy);
  }
  return byGatekeeperId;
}

/** Legacy 200 (kernel half): the stored health of the platform-catalog instance behind each
 *  Gatekeeper of the workspace that was enabled from the catalog (`workspace_gate_links`), keyed by
 *  `gatekeeper_object_id` — what the gate's own announcements keep (`list_available_gate_instances`
 *  shows the same value). A Gatekeeper the workspace connected itself has no row. */
export async function readCatalogGateHealths(
  client: PoolClient,
  workspaceId: string,
): Promise<ReadonlyMap<string, GateHealth>> {
  const result = await client.query<{ gatekeeper_object_id: string; health: GateHealth }>(
    `select l.gatekeeper_object_id, g.health
       from workspace_gate_links l
       join gate_instances g on g.gate_id = l.gate_id
      where l.workspace_id = $1`,
    [workspaceId],
  );
  return new Map(result.rows.map((row) => [row.gatekeeper_object_id, row.health]));
}

/** The trust the approval decision reads (MCP `vetted` auto-approval): only a catalog instance's —
 *  a gate the workspace connected itself is always `byo`. */
export function platformTrustOf(policy: GatekeeperPlatformPolicy | null | undefined): GateTrust {
  return policy?.origin === 'catalog' ? policy.trust : 'byo';
}

/** The one place that decides "is Operation `operationName` disabled by the platform for this
 *  workspace Gatekeeper, and if so why" — production incident 2026-09-26: before this function
 *  existed, `assertOperationEnabled` (enforcement, request-action-handler.ts),
 *  `disabledOperationsFor` (the read projections, gatekeeper-read-handlers.ts) and
 *  `computeCapabilityReachability` (the console's own reachability read model,
 *  application/gateway/capability-reachability.ts) each re-derived this decision — the third one
 *  never consulted the deny list at all, so the console told a member a gate was usable while every
 *  call to it was refused. All of them (plus `list_allowed_operations`'s own tool-list projection,
 *  `action-executor.ts`'s execution-time re-check and `observeRefusal`) call this function.
 *
 *  Two platform cut-offs, by origin: a catalog gate's connector deny list (`isOperationDisabled`'s
 *  exact-name match, governance/gatekeepers/trust.ts), and a self-connected gate's suspension (P0b,
 *  leftover 118 remainder ①) — every Operation of a suspended connection. After them, the
 *  workspace's own (C-011): every Operation of a gate its owner detached. No policy at all
 *  (`null` / `undefined`) disables nothing. */
export interface OperationPlatformStatus {
  readonly disabled: boolean;
  /** Present only when `disabled` is `true` — the connector whose rule disabled it. */
  readonly connector?: string;
  /** Present only when `disabled` is `true` — which cut-off applies. */
  readonly reason?: OperationCutoff;
}

/** `connector_deny_list` and `self_connection_suspended` are the platform's, `gatekeeper_detached`
 *  the workspace owner's (C-011). */
export type OperationCutoff =
  | 'connector_deny_list'
  | 'self_connection_suspended'
  | 'gatekeeper_detached';

/** Legacy 675 / 872: the platform suspended this gate the workspace connected itself
 *  (`suspend_self_connection`) — every call to it is refused (`operationPlatformStatus`), and no
 *  read contacts it on the workspace's behalf either: neither `execution_readiness` nor
 *  `get_agent_profile` nor `get_gatekeeper` probes its health while it is suspended. */
export function selfConnectionSuspended(
  policy: GatekeeperPlatformPolicy | null | undefined,
): boolean {
  return policy?.origin === 'self' && policy.suspended;
}

/** The whole gate is cut off — suspended by the platform, or (C-011) detached by the workspace's
 *  owner: no call gets through, and no read contacts it on the workspace's behalf. */
export function gateCutOff(policy: GatekeeperPlatformPolicy | null | undefined): boolean {
  return selfConnectionSuspended(policy) || policy?.detached === true;
}

export function operationPlatformStatus(
  policy: GatekeeperPlatformPolicy | null | undefined,
  operationName: string,
): OperationPlatformStatus {
  if (!policy) return { disabled: false };
  const reason: OperationCutoff | null = selfConnectionSuspended(policy)
    ? 'self_connection_suspended'
    : policy.origin === 'catalog' && isOperationDisabled(policy.disabledOperations, operationName)
      ? 'connector_deny_list'
      : policy.detached
        ? 'gatekeeper_detached'
        : null;
  return reason === null
    ? { disabled: false }
    : { disabled: true, connector: policy.connector, reason };
}

/** Workspace side: enabled platform instances of `platform_preset` connectors, plus this
 *  workspace's link when it has one. */
export async function listAvailableGateInstances(
  client: PoolClient,
  workspaceId: string,
): Promise<AvailableGateInstanceWire[]> {
  const result = await client.query<
    GateInstanceDbRow & {
      gatekeeper_object_id: string | null;
      connector_mode: ConnectorMode;
      detached: boolean;
    }
  >(
    `select g.gate_id, g.connector, g.display_name, g.transport_kind, g.target, g.endpoint,
            g.health_endpoint, g.operations, g.status, g.trust, g.health, g.last_seen_at,
            g.last_checked_at, g.created_at, g.updated_at, 0 as enabled_workspace_count,
            g.hosted, g.definition, l.gatekeeper_object_id, c.mode as connector_mode,
            ${detachedNow('l')} as detached
       from gate_instances g
       join connectors c on c.name = g.connector
       left join workspace_gate_links l on l.gate_id = g.gate_id and l.workspace_id = $1
      where c.mode = 'platform_preset' and (g.status = 'enabled' or l.gate_id is not null)
      order by g.created_at, g.gate_id`,
    [workspaceId],
  );
  return result.rows.map((row) => ({
    gateId: row.gate_id,
    connector: row.connector,
    displayName: row.display_name,
    transportKind: row.transport_kind,
    // Shown to every member of the workspace — as every gate address is (`displayedGateInstance`).
    target: redactConnectionAddress('target', row.target),
    status: row.status,
    trust: row.trust,
    health: row.health,
    operationCount: operationsOf(row.operations).length,
    gatekeeperId: row.gatekeeper_object_id,
    ...(row.detached ? { detached: true as const } : {}),
    // Legacy 1025: the same test `issue_gate_credential_token` makes before minting a token.
    credentialMode: row.hosted
      ? (hostedDefinitionOf(row.definition)?.credentialMode ?? null)
      : null,
  }));
}

/** Legacy 254: the display names of these platform gate instances, by gate id — what a gate
 *  instance enable request shows in the owner's queue. An id with no row (an instance the platform
 *  deleted) is absent. `gate_instances` is readable from every workspace (core 0023). */
export async function readGateInstanceDisplayNames(
  client: PoolClient,
  gateIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (gateIds.length === 0) return new Map();
  const result = await client.query<{ gate_id: string; display_name: string }>(
    'select gate_id, display_name from gate_instances where gate_id = any($1::text[])',
    [[...new Set(gateIds)]],
  );
  return new Map(result.rows.map((row) => [row.gate_id, row.display_name]));
}

// -------------------------------------------------------------------------------------------
// external runtimes (design §6.3 "外部运行时"): service Principals' live sessions, across workspaces
// -------------------------------------------------------------------------------------------

// Review 2026-10-02 R-12 (D-25): a member's `issue_handle` session (`kind='mcp_session'`, a Handle
// of up to 30 days for Claude Code or a local pi) is an external runtime too, so it is listed and
// revocable here. `issue_handle` sets the session's `expires_at` to its Handle's; a session opened
// before that has none, and is listed for the longest a Handle can live (`ISSUE_HANDLE_MAX_TTL_
// SECONDS`, 30 days) after it was opened. Legacy 1139: so do the two issuers of a service's Handle;
// governance 0050 filled it in for the service sessions opened before.

export async function listExternalRuntimes(
  client: PoolClient,
  filter: { workspaceId?: string } = {},
): Promise<ExternalRuntimeWire[]> {
  const result = await client.query<{
    workspace_id: string;
    workspace_name: string;
    principal_id: string;
    display_name: string | null;
    session_id: string;
    kind: string;
    status: string;
    created_at: Date;
    expires_at: Date | null;
    note: string | null;
  }>(
    `select s.workspace_id, w.name as workspace_name, p.id as principal_id, p.display_name,
            s.id as session_id, s.kind, s.status, s.created_at, s.expires_at, s.note
       from sessions s
       join principals p on p.workspace_id = s.workspace_id and p.id = s.principal_id
       join workspaces w on w.id = s.workspace_id
      where (p.kind = 'service' or s.kind = 'mcp_session') and s.status = 'active'
        and (s.expires_at is null or s.expires_at > now())
        and (s.kind <> 'mcp_session' or s.expires_at is not null
             or s.created_at > now() - interval '30 days')
        ${filter.workspaceId ? 'and s.workspace_id = $1' : ''}
      order by s.created_at desc`,
    filter.workspaceId ? [filter.workspaceId] : [],
  );
  return result.rows.map((row) => ({
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    principalId: row.principal_id,
    displayName: row.display_name,
    sessionId: row.session_id,
    sessionKind: row.kind,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    // Legacy 904: as `list_handles` shows them (`shownHandleNote` is the same `shownFreeText`).
    sessionShortId: sessionShortId(row.session_id),
    sessionNote: shownFreeText(row.note),
  }));
}

export async function revokeExternalRuntime(
  client: PoolClient,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const result = await client.query(
    `update sessions s
        set status = 'revoked', expires_at = now()
       from principals p
      where p.workspace_id = s.workspace_id and p.id = s.principal_id
        and (p.kind = 'service' or s.kind = 'mcp_session')
        and s.workspace_id = $1 and s.id = $2 and s.status = 'active'`,
    [workspaceId, sessionId],
  );
  if ((result.rowCount ?? 0) === 0) return false;
  // Handle verification checks `capability_handles.revoked_at` by jti, not `sessions.status`
  // (governance/capability/handles.ts) — revoke the Handles under the session too, the same
  // primitive `revokeEntrySessionHandles` uses (review finding). `capability_handles` has only
  // the workspace-isolation policy (governance 0001), so the platform transaction scopes this
  // one statement to the session's workspace explicitly (`setWorkspaceContext`), then clears it.
  await setWorkspaceContext(client, workspaceId, PLATFORM_PLACEHOLDER_PRINCIPAL);
  try {
    await revokeSession(client, sessionId);
  } finally {
    await client.query("select set_config('app.workspace_id', '', true)");
    await client.query("select set_config('app.principal_id', '', true)");
  }
  return true;
}

const PLATFORM_PLACEHOLDER_PRINCIPAL = '00000000-0000-0000-0000-000000000000';

/**
 * P-B1 propagation fix (production incident 2026-09-26): a connector deny-list edit that newly
 * disables an Operation must reach every already-issued entry-agent Handle, not just wait for the
 * next unrelated Grant/AgentProfile change in the same workspace to happen to revoke it —
 * `assertOperationEnabled` already refuses the call regardless of what the Handle carries, but a
 * stale Handle otherwise keeps advertising the (now-refused) Operation as a projected tool for as
 * long as that entry session lives (S2.13's own ~21.6h ceiling, `revokeEntrySessionHandles`'s own
 * doc comment). `setConnectorModeHandler` calls this whenever the deny list (or mode) actually
 * changed — every workspace with a `workspace_gate_links` row for an instance of `connector` has
 * every principal's own `kind='entry'` session Handles revoked, forcing a fresh Handle (and a fresh
 * `find_operations`/tool projection) on that principal's very next Turn.
 *
 * `workspace_gate_links` and `gate_instances` both carry an `app_platform()` policy (core/0023), so
 * the affected-workspace query and the entry-session lookup run directly in the caller's own
 * platform transaction with no workspace switch needed; `capability_handles` has only the
 * workspace-isolation policy (governance/0001), so the actual revocation (`revokeEntrySessionHandles`,
 * which updates that table) switches `app.workspace_id` first, one workspace at a time — the same
 * `setWorkspaceContext` technique `revokeExternalRuntime` above already uses for exactly this
 * reason, reset to empty afterward so it never leaks into whatever the caller's transaction does
 * next. `linkedWorkspaceCount` is every workspace this connector reaches at all;
 * `revokedWorkspaceCount` is the subset that actually had a live `kind='entry'` session to revoke —
 * a workspace with none yet needs no revocation, but is still linked (and will pick up the deny
 * list the first time it ever mints an entry Handle, same as always).
 */
export async function revokeEntryHandlesForConnector(
  client: PoolClient,
  connector: string,
): Promise<{ readonly linkedWorkspaceCount: number; readonly revokedWorkspaceCount: number }> {
  const linked = await client.query<{ workspace_id: string }>(
    `select distinct l.workspace_id
       from workspace_gate_links l
       join gate_instances g on g.gate_id = l.gate_id
      where g.connector = $1`,
    [connector],
  );
  // The lock order (governance/capability/handles.ts): every live entry session in every linked
  // workspace, in one statement ordered by id, before any workspace's Handles are revoked.
  const entrySessions = await client.query<{ id: string }>(
    `select id from sessions
      where workspace_id = any($1::uuid[]) and principal_id = on_behalf_of and kind = 'entry'
        and status <> 'revoked'`,
    [linked.rows.map((row) => row.workspace_id)],
  );
  await lockSessions(
    client,
    entrySessions.rows.map((row) => row.id),
  );
  let revokedWorkspaceCount = 0;
  for (const row of linked.rows) {
    if (await revokeEntryHandlesInWorkspace(client, row.workspace_id)) revokedWorkspaceCount += 1;
  }
  return { linkedWorkspaceCount: linked.rows.length, revokedWorkspaceCount };
}

/** One workspace's half of `revokeEntryHandlesForConnector` (same reasoning, same platform
 *  transaction): every principal's own `kind='entry'` session Handles in `workspaceId` are revoked,
 *  so the next Turn mints a Handle — and a tool projection — under the platform's current rules.
 *  `true` when the workspace had a live entry session to revoke. Also used when a self connection
 *  is suspended or resumed (`suspend_self_connection` / `resume_self_connection`). */
export async function revokeEntryHandlesInWorkspace(
  client: PoolClient,
  workspaceId: string,
): Promise<boolean> {
  const entry = await client.query(
    `select 1 from sessions
      where workspace_id = $1 and principal_id = on_behalf_of and kind = 'entry' limit 1`,
    [workspaceId],
  );
  if (entry.rows.length === 0) return false;
  await setWorkspaceContext(client, workspaceId, PLATFORM_PLACEHOLDER_PRINCIPAL);
  try {
    // Every entry Principal's at once: their sessions in one statement ordered by id (the lock
    // order, governance/capability/handles.ts), not one Principal after another.
    await revokeWorkspaceEntrySessionHandles(client, workspaceId);
  } finally {
    await client.query("select set_config('app.workspace_id', '', true)");
    await client.query("select set_config('app.principal_id', '', true)");
  }
  return true;
}
