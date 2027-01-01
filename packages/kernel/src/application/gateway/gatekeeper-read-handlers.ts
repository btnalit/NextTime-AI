import { operationAbsentAnswers, operationNameProblem } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  GatekeeperClientError,
  HttpGatekeeperClient,
} from '../../adapters/gatekeeper-client/index.js';
import type { GateTarget, GatekeeperClient } from '../../adapters/gatekeeper-client/index.js';
import { getOperationStats } from '../../governance/approval/index.js';
import type { OperationStatsRow } from '../../governance/approval/index.js';
import { redactConnectionAddress } from '../../governance/connections/index.js';
import {
  type GatekeeperListEntry,
  GatekeeperNotFoundError,
  type OperationDefinitionChange,
  type OperationGovernanceChange,
  type OperationRecord,
  type OperationViewer,
  countOperationsByGatekeeper,
  findOpenGateDetachment,
  gateOwnedParamsOfDefinition,
  getGatekeeper,
  listGatekeepers,
  listOperations,
  operationDefinitionChange,
  operationDraftDigest,
  operationGovernanceChange,
  operationParams,
  operationVisibleTo,
  suspectedCredentialValuesOf,
} from '../../governance/gatekeepers/index.js';
import { shownFreeText } from '../../governance/redaction/index.js';
import {
  externalCallInTransaction,
  guardExternalPort,
} from '../../substrate/tx-external-call/index.js';
import type { GatekeeperPlatformPolicy } from '../gates/index.js';
import {
  findSelfConnection,
  gateCutOff,
  gatekeepersWithOpenGateAddressChange,
  operationPlatformStatus,
  readGatekeeperPlatformPolicies,
  readGatekeeperPlatformPolicy,
  selfConnectionSuspended,
} from '../gates/index.js';
import type { CapabilityHandler, CapabilityHandlerContext } from './capability-handler.js';
import {
  lastGateAddressChangeOutcomeWire,
  pendingGateAddressChangeWire,
} from './gate-address-change-handlers.js';
import { resolveGateTarget } from './gate-target.js';

/**
 * application/gateway/gatekeeper-read-handlers: the S3.11 "系统接入" directory reads
 * (docs/development-tasks.md "中台控制面") — `list_gatekeepers` / `get_gatekeeper` /
 * `list_operations`. Read-only projections over `governance/gatekeepers`'s own service interface;
 * `get_gatekeeper`'s live health probe is the one piece of IO this file adds on top.
 */

export { GatekeeperNotFoundError };

// -------------------------------------------------------------------------------------------
// Health probe — a short-timeout, never-throws call to the gate's own `/gate/health`. Deliberately
// its own `HttpGatekeeperClient` instance, not the one shared `gatekeeperClient`
// `packages/kernel/src/index.ts`'s `createServer()` already builds and wires into
// `setRequestActionDeps`/`setConnectionHandlerDeps` (that instance's own `buildGatekeeperExecutionDeps`
// doc comment: "the single shared executor path") — this task's own dispatch calls for "a short
// timeout" specifically for this interactive, human-facing probe, distinct from the 15s default
// (`adapters/gatekeeper-client/index.ts`'s `DEFAULT_TIMEOUT_MS`) `request_action`/`create_connection`
// need for a real (possibly slow) upstream call; reusing the long-timeout instance would make a
// down gate hang the console for up to 15s instead of failing fast. Same "module-level singleton,
// overridable for tests" seam shape `connection-handlers.ts`/`request-action-handler.ts` each
// already established for their own gatekeeper client, kept as its own seam rather than reaching
// into either of those files' private module state.
// -------------------------------------------------------------------------------------------

export type GatekeeperHealth = 'ok' | 'misconfigured' | 'unreachable' | 'unauthorized';

/** Legacy 215: whether a gate says it checks each call against the definition the platform
 *  approved (`operationDigest`, legacy K) — `declared` when its health answer says so
 *  (`checksOperationDigest`, `@nexttime/gatekeeper-base` since legacy 215), `undeclared` when it
 *  answered without saying so. That is two kinds of gate the platform cannot tell apart: one on
 *  `gatekeeper-base` from v0.46.0 up to legacy 215 checks without saying so; one on an earlier
 *  base, or not built on it, does not check and may run its own definition whatever was approved.
 *  Nothing is refused for it; it is shown. */
export type OperationDigestCheck = 'declared' | 'undeclared';

export interface GatekeeperProbe {
  readonly health: GatekeeperHealth;
  /** `null` when the gate gave no answer to read it from. */
  readonly operationDigestCheck: OperationDigestCheck | null;
  /** Legacy 1185: the Operations the gate says its own configuration refuses whatever their params
   *  are. Some exactly when `health` is `misconfigured`. */
  readonly unusableOperations: readonly string[];
}

const HEALTH_PROBE_TIMEOUT_MS = 3_000;

export interface GatekeeperReadHandlerDeps {
  readonly gatekeeperClient?: GatekeeperClient;
}

let overrideClient: GatekeeperClient | undefined;
let lazyDefaultClient: GatekeeperClient | undefined;

/** Composition-root/test seam — omit `gatekeeperClient` to fall back to a lazily-constructed
 *  `HttpGatekeeperClient` (reads the gate token from `NEXTTIME_GATE_TOKEN_FILE` the same way
 *  every other production gatekeeper client in this codebase does); production wiring needs no
 *  call to this function at all. */
export function setGatekeeperReadHandlerDeps(deps: GatekeeperReadHandlerDeps): void {
  // Legacy 1074: checked where it enters (substrate/tx-external-call), fakes included.
  overrideClient = deps.gatekeeperClient && guardExternalPort(deps.gatekeeperClient, 'gatekeeper');
}

function resolveClient(): GatekeeperClient {
  if (overrideClient) return overrideClient;
  if (!lazyDefaultClient) {
    lazyDefaultClient = guardExternalPort(
      new HttpGatekeeperClient({ timeoutMs: HEALTH_PROBE_TIMEOUT_MS }),
      'gatekeeper',
    );
  }
  return lazyDefaultClient;
}

/**
 * `get_gatekeeper`'s live health field — the gate's own `/gate/health`, with a short timeout, never
 * throwing on failure. The gate reports `ok | degraded | down` (`@nexttime/gatekeeper-base`'s
 * `HealthResponseSchema`):
 *   - `ok`: `ok`;
 *   - `degraded` with `unusableOperations`: `misconfigured` (legacy 1185) — the gate runs, and names
 *     the Operations its own configuration refuses;
 *   - any other `degraded`, and `down`: `unreachable` (it answered, but is not confirmed healthy).
 * A 401 from the gate's own auth layer is `unauthorized`; any other failure (timeout, network
 * error, non-401 gate error) is `unreachable`.
 */
/** P-B1 `test_gate_instance`: the gate's live `describe_operations`, through the same client. */
export async function describeGateOperations(gate: GateTarget) {
  return resolveClient().describeOperations(gate);
}

/** P-B1 (design §6.3 "按 Operation 开关"): the connector deny-list link for a workspace Gatekeeper
 *  — `null` for a gate the workspace connected itself (no platform link). Read projections hide a
 *  disabled Operation via `operationPlatformStatus` (application/gates/index.ts) below, the same
 *  shared predicate `request_action` / `observe_operation` refuse it with per call. */
async function platformPolicyFor(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<GatekeeperPlatformPolicy | null> {
  return readGatekeeperPlatformPolicy(client, workspaceId, gatekeeperId);
}

export async function probeGatekeeperHealth(gate: GateTarget): Promise<GatekeeperHealth> {
  return (await probeGatekeeper(gate)).health;
}

/** `probeGatekeeperHealth`, with what the same answer says about digest checks (legacy 215). The
 *  client does not parse the answer: only a literal `true` declares. Never throws. */
export async function probeGatekeeper(gate: GateTarget): Promise<GatekeeperProbe> {
  try {
    const response: unknown = await resolveClient().health(gate);
    const answer =
      typeof response === 'object' && response !== null
        ? (response as {
            readonly status?: unknown;
            readonly checksOperationDigest?: unknown;
            readonly unusableOperations?: unknown;
          })
        : {};
    const unusableOperations =
      answer.status === 'degraded' ? reportedOperationNames(answer.unusableOperations) : [];
    return {
      health:
        answer.status === 'ok'
          ? 'ok'
          : unusableOperations.length > 0
            ? 'misconfigured'
            : 'unreachable',
      operationDigestCheck: answer.checksOperationDigest === true ? 'declared' : 'undeclared',
      unusableOperations,
    };
  } catch (err) {
    const health =
      err instanceof GatekeeperClientError && err.status === 401 ? 'unauthorized' : 'unreachable';
    return { health, operationDigestCheck: null, unusableOperations: [] };
  }
}

/** The names in a gate's answer that an Operation can have (`operationNameProblem`): shown to
 *  people and stored, so anything else the gate sent is left out. At most 500, as an announcement
 *  carries. */
function reportedOperationNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names = value.filter(
    (name): name is string => typeof name === 'string' && operationNameProblem(name) === undefined,
  );
  return [...new Set(names)].slice(0, 500);
}

// -------------------------------------------------------------------------------------------
// Wire projection
// -------------------------------------------------------------------------------------------

/** No Gatekeeper lifecycle state exists yet in the domain model (unlike Operations, which have a
 *  real draft/published/deprecated status, §5.5) — a registered instance has no deactivation
 *  mechanism yet, so this always reports `'active'` until a real Gatekeeper lifecycle is added. */
const GATEKEEPER_STATUS = 'active';

function toWireGatekeeperSummary(entry: GatekeeperListEntry, operationCount: number) {
  return {
    id: entry.gatekeeperId,
    name: entry.name,
    kind: entry.transportKind,
    status: GATEKEEPER_STATUS,
    // manifestVersion is omitted, not fabricated: no per-manifest version counter exists in the
    // domain model (an imported/published Operation is upserted in place, §5.5) — left optional
    // on the wire (docs/development-tasks.md S3.11 "manifestVersion?") for when one does.
    operationCount,
    createdAt: entry.createdAt.toISOString(),
  };
}

/**
 * Shared by both `get_gatekeeper`'s embedded `operations[]` (task brief's own listed shape:
 * `{name, mode, blastRadius, autoApprovable, version, status}`) and `list_operations`'s cross-gate
 * `{items}`. `gatekeeperId` is additive on top of that listed shape — `get_gatekeeper` already
 * identifies the gate by context (harmless extra field there), but `list_operations` is
 * explicitly the "按门分组" (grouped by gate) human directory *across* gates (task brief), which is
 * not actually groupable without knowing which gate each item belongs to; omitting it would make
 * that directory unusable the moment more than one Gatekeeper is registered.
 *
 * R-19 (D-17): `governanceChange` (from `revisionChangesForDrafts`) rides on a draft whose
 * identity has a published version — what publishing it would change, with the kernel's direction;
 * legacy K: `definitionChange` beside it says what it changes in the definition the gate runs.
 */
function toWireOperationSummary(record: OperationRecord, revision?: RevisionChange) {
  // Legacy J (console G4, legacy 219): the judgment `publish_operation` refuses with, so the
  // catalog says why a held draft cannot be published (and why a gate refuses an older published
  // row's param) before anyone clicks.
  const gateOwnedParams = gateOwnedParamsOfDefinition(record.operation);
  // S11 「门确认不存在」 A: which of the target's answers this observe Operation declares mean
  // "does not exist" — the catalog says so, since the gate then answers `absent`.
  const absentAnswers = operationAbsentAnswers(record.operation);
  // Legacy 465: the params this version declares, so the console knows what an observe Operation
  // takes (a platform check's params, a fact editor) without reading its JSON Schema.
  const params = operationParams(record.operation);
  // Legacy 801: what `publish_operation` asks the person publishing a draft to confirm, and what a
  // bulk publish leaves for one — counted on a draft only, so the catalog knows before anyone clicks.
  const suspectedSecretValues =
    record.status === 'draft' ? suspectedCredentialValuesOf(record.operation) : 0;
  return {
    gatekeeperId: record.gatekeeperId,
    name: record.name,
    mode: record.operation.mode,
    blastRadius: record.operation.blast_radius,
    autoApprovable: record.operation.auto_approvable,
    // S3.12: a real per-identity revision counter now exists (`propose_operation`'s
    // published→draft revision path, `governance/gatekeepers/manifest.ts`'s own module doc
    // comment) — no longer hardcoded to `1`. See `countOperationsByGatekeeper`'s own doc comment
    // for the sibling `manifestVersion?` decision at the Gatekeeper level, which is unaffected.
    version: record.version,
    status: record.status,
    // S8 W3-K1 (leftover 81, audit CO1): the catalog page needs the current description both to
    // render "未填写描述" for a blank one and to prefill the edit dialog — absent (never an empty
    // string) mirrors `OperationSchema.description`'s own optionality.
    // Legacy 420: as every read shows an Operation's description (`shownFreeText`, the rule the
    // graph reads apply to the Operation Object) — the edit dialog prefills it masked, and
    // `update_operation_description` refuses a credential, so a masked value is never saved back
    // as a secret.
    ...(record.operation.description !== undefined
      ? { description: shownFreeText(record.operation.description) }
      : {}),
    // STATUS leftover 123: whose row it is under D-24 — the console offers the description edit
    // only to that proposer and the owner (the kernel enforces it either way).
    ...(record.proposedBy !== undefined ? { proposedBy: record.proposedBy.id } : {}),
    // UX acceptance of #573 P3-1: a held draft the gate never wrote (a proposal) is told apart
    // from one the gate stopped announcing by who wrote it.
    ...(record.origin !== undefined ? { origin: record.origin } : {}),
    // Review #493 on #583: what the catalog shows of a draft, handed back to discard / publish it
    // so a draft revised in place since is refused rather than acted on unseen.
    ...(record.status === 'draft' ? { draftDigest: operationDraftDigest(record) } : {}),
    ...(suspectedSecretValues > 0 ? { suspectedSecretValues } : {}),
    ...(revision !== undefined ? { governanceChange: revision.governanceChange } : {}),
    ...(revision?.definitionChange !== undefined
      ? { definitionChange: revision.definitionChange }
      : {}),
    ...(gateOwnedParams.length > 0
      ? { gateOwnedParams: gateOwnedParams.map(({ param, location }) => ({ param, location })) }
      : {}),
    ...(params !== undefined ? { params } : {}),
    ...(absentAnswers === undefined
      ? {}
      : 'statuses' in absentAnswers
        ? { absentAnswers: { statuses: [...absentAnswers.statuses] } }
        : { absentAnswers: { exitCodes: [...absentAnswers.exitCodes] } }),
    // S11 「门确认不存在」 B-a: who confirmed those answers when this version was published.
    ...(absentAnswers !== undefined && record.absentAnswersReview !== undefined
      ? { absentAnswersReview: { ...record.absentAnswersReview } }
      : {}),
    // S11 GO12: what its calls queue against, so the catalog says it before anyone publishes it.
    ...(record.operation.target !== undefined
      ? {
          target: {
            objectType: record.operation.target.object_type,
            params: [...record.operation.target.params],
          },
        }
      : {}),
  };
}

/** What publishing a revision draft changes on its identity's published version. */
interface RevisionChange {
  readonly governanceChange: OperationGovernanceChange;
  readonly definitionChange: OperationDefinitionChange | undefined;
}

/** R-19 (D-17): for every `draft` in `records` whose identity also has a `published` row there,
 *  the change publishing it would make to that row (`publishOperation` retires the published row of
 *  the identity, so that row is the "before") — its governance fields and, legacy K, the
 *  definition the gate runs. Keyed by the draft's own Object id. `records` must be the unfiltered
 *  per-gate read, so both rows of an identity are present. */
function revisionChangesForDrafts(
  records: readonly OperationRecord[],
): ReadonlyMap<string, RevisionChange> {
  const published = new Map<string, OperationRecord>();
  for (const record of records) {
    if (record.status === 'published') {
      published.set(`${record.gatekeeperId}:${record.name}`, record);
    }
  }
  const changes = new Map<string, RevisionChange>();
  for (const record of records) {
    if (record.status !== 'draft') continue;
    const live = published.get(`${record.gatekeeperId}:${record.name}`);
    if (live) {
      changes.set(record.id, {
        governanceChange: operationGovernanceChange(live.operation, record.operation),
        definitionChange: operationDefinitionChange(live.operation, record.operation),
      });
    }
  }
  return changes;
}

// -------------------------------------------------------------------------------------------
// Capability handlers
// -------------------------------------------------------------------------------------------

// S8 W1-C (selector data source, F6 item 3): `q` filters in application code, after the
// pre-existing full read — a workspace's Gatekeeper directory is small (operator-managed
// connections, not user-generated data), so this stays a plain in-memory substring match rather
// than adding a SQL-level filter to `governance/gatekeepers/registry.ts`'s own query for a picker
// list this size.
function matchesQuery(name: string, q: string | undefined): boolean {
  return q === undefined || name.toLowerCase().includes(q.toLowerCase());
}

/** D-26: the caller the Operation directory is narrowed for (`operationVisibleTo`). All three
 *  reads here are `channel: 'human'`, so dispatch.ts always resolved the Principal. */
function operationViewerOf(
  name: string,
  ctx: CapabilityHandlerContext | undefined,
): OperationViewer {
  if (!ctx?.principal) {
    throw new Error(
      `${name}: no resolved human principal in context (this capability is channel:"human"-only)`,
    );
  }
  return { principalId: ctx.principal.id, role: ctx.principal.role };
}

export const listGatekeepersHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { q } = params as { q?: string };
  const viewer = operationViewerOf('list_gatekeepers', ctx);
  // S5.5 leftover 34: one client, one query at a time (pg@9 rejects concurrent queries on a client).
  const entries = await listGatekeepers(client, workspaceId);
  const operationCounts = await countOperationsByGatekeeper(client, workspaceId, viewer);
  // Legacy 716: an owner's card marks a self-connected gate whose move awaits a platform
  // administrator — the same owner and gates `get_gatekeeper` gives `pendingAddressChange` to.
  const openMoves =
    viewer.role === 'owner'
      ? await gatekeepersWithOpenGateAddressChange(client, workspaceId)
      : null;
  const policies = await readGatekeeperPlatformPolicies(client, workspaceId);
  return {
    result: {
      items: entries
        .filter((entry) => matchesQuery(entry.name, q))
        .map((entry) => ({
          ...toWireGatekeeperSummary(entry, operationCounts.get(entry.gatekeeperId) ?? 0),
          ...(openMoves && policies.get(entry.gatekeeperId)?.origin === 'self'
            ? { addressChangePending: openMoves.has(entry.gatekeeperId) }
            : {}),
          // C-011: every member's card says so — no call of theirs to it gets through.
          ...(policies.get(entry.gatekeeperId)?.detached ? { detached: true as const } : {}),
        })),
    },
  };
};

export const getGatekeeperHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { gatekeeperId } = params as { gatekeeperId: string };
  const viewer = operationViewerOf('get_gatekeeper', ctx);
  const record = await getGatekeeper(client, workspaceId, gatekeeperId);
  if (!record) throw new GatekeeperNotFoundError(gatekeeperId);

  const platformPolicy = await platformPolicyFor(client, workspaceId, gatekeeperId);
  const suspended = selfConnectionSuspended(platformPolicy);
  // The health probe is a network call, so it may overlap the reads; the reads share one client
  // and run one after the other (S5.5 leftover 34). Legacy 872: never for a gate the platform
  // suspended — the kernel does not contact it on the workspace's behalf, and its health is left
  // out (`platformSuspension` below says why no call gets through). C-011: nor for one the
  // workspace detached (`detachment`).
  const target = gateCutOff(platformPolicy)
    ? null
    : await resolveGateTarget(client, workspaceId, record);
  const healthProbe =
    target === null
      ? null
      : externalCallInTransaction(
          'B',
          "the gate's health probe (3 s) beside get_gatekeeper's reads; nothing is written",
          () => probeGatekeeper(target),
        );
  const allOperations = await listOperations(client, workspaceId, { gatekeeperId });
  const revisionChanges = revisionChangesForDrafts(allOperations);
  // Legacy 674: a suspension is the whole connection's, not a deny list on some Operations — they
  // stay listed under it, so the owner sees what is kept and why none of it runs.
  const suspension = suspended ? await findSelfConnection(client, workspaceId, gatekeeperId) : null;
  // C-011: a detachment is the whole gate's too, and is undone by an owner who sees what comes back.
  const detachment = platformPolicy?.detached
    ? await findOpenGateDetachment(client, workspaceId, gatekeeperId)
    : null;
  // Legacy 701: a self-connected gate's address, and its open proposal to move, for an owner — the
  // one who may propose a change (`propose_gate_address_change`).
  const ownerOfSelfConnection = platformPolicy?.origin === 'self' && viewer.role === 'owner';
  const pendingAddressChange = ownerOfSelfConnection
    ? await pendingGateAddressChangeWire(client, workspaceId, gatekeeperId)
    : null;
  // Legacy 715: and how its latest proposal that is no longer open ended (the platform
  // administrator's decision and reason, or its expiry), which the owner otherwise never learns.
  const lastAddressChangeOutcome = ownerOfSelfConnection
    ? await lastGateAddressChangeOutcomeWire(client, workspaceId, gatekeeperId)
    : null;
  const probed = healthProbe !== null ? await healthProbe : null;
  const operations = allOperations.filter((op) => {
    if (!operationVisibleTo(viewer, op)) return false;
    const platform = operationPlatformStatus(platformPolicy, op.name);
    return !platform.disabled || platform.reason !== 'connector_deny_list';
  });

  // Legacy 1185: named only where this caller sees the Operation itself.
  const unusableOperations = (probed?.unusableOperations ?? []).filter((name) =>
    operations.some((op) => op.name === name),
  );

  const summary = toWireGatekeeperSummary(
    {
      gatekeeperId: record.gatekeeperId,
      name: record.name,
      transportKind: record.transportKind,
      endpoint: record.endpoint,
      createdAt: record.createdAt,
    },
    operations.length,
  );

  return {
    result: {
      ...summary,
      operations: operations.map((op) => toWireOperationSummary(op, revisionChanges.get(op.id))),
      ...(probed !== null ? { health: probed.health } : {}),
      ...(unusableOperations.length > 0 ? { unusableOperations } : {}),
      ...(probed !== null && probed.operationDigestCheck !== null
        ? { operationDigestCheck: probed.operationDigestCheck }
        : {}),
      ...(ownerOfSelfConnection
        ? { endpoint: redactConnectionAddress('endpoint', record.endpoint) }
        : {}),
      ...(pendingAddressChange ? { pendingAddressChange } : {}),
      ...(lastAddressChangeOutcome ? { lastAddressChangeOutcome } : {}),
      ...(suspension?.suspendedAt
        ? {
            platformSuspension: {
              suspendedAt: suspension.suspendedAt.toISOString(),
              ...(suspension.suspensionReason ? { reason: suspension.suspensionReason } : {}),
            },
          }
        : {}),
      ...(detachment
        ? {
            detachment: {
              detachedAt: detachment.detachedAt.toISOString(),
              detachedByName: detachment.detachedByName,
            },
          }
        : {}),
    },
    resourceType: 'gatekeeper',
    resourceId: gatekeeperId,
  };
};

export const listOperationsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { gatekeeperId, q } = params as { gatekeeperId?: string; q?: string };
  const viewer = operationViewerOf('list_operations', ctx);
  const records = await listOperations(client, workspaceId, { gatekeeperId });
  const revisionChanges = revisionChangesForDrafts(records);
  // P-B1: hide connector-disabled Operations, per gatekeeper (one deny-list read each).
  const linksByGatekeeper = new Map<string, GatekeeperPlatformPolicy | null>();
  const visible = [];
  for (const record of records) {
    if (!matchesQuery(record.name, q)) continue;
    // D-26: someone else's draft is not listed (owner / builder see every draft).
    if (!operationVisibleTo(viewer, record)) continue;
    let link = linksByGatekeeper.get(record.gatekeeperId);
    if (link === undefined) {
      link = await platformPolicyFor(client, workspaceId, record.gatekeeperId);
      linksByGatekeeper.set(record.gatekeeperId, link);
    }
    if (!operationPlatformStatus(link, record.name).disabled) visible.push(record);
  }
  return {
    result: {
      items: visible.map((record) =>
        toWireOperationSummary(record, revisionChanges.get(record.id)),
      ),
    },
  };
};

/** `get_operation_stats` (S3.12 catalog-usage follow-up) — no existence check on `gatekeeperId`,
 *  same choice `listOperationsHandler` above already makes: an unknown/mistyped id simply narrows
 *  to zero rows rather than a 404, since this is a filter, not a single-resource lookup. */
const DEFAULT_OPERATION_STATS_DAYS = 30;

function toWireOperationStats(row: OperationStatsRow) {
  return {
    gatekeeperId: row.gatekeeperId,
    operationName: row.operationName,
    calls: row.calls,
    approved: row.approved,
    rejected: row.rejected,
    autoApproved: row.autoApproved,
    failed: row.failed,
    observeCalls: row.observeCalls,
    lastCalledAt: row.lastCalledAt.toISOString(),
  };
}

export const getOperationStatsHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { gatekeeperId, days } = params as { gatekeeperId?: string; days?: number };
  const stats = await getOperationStats(client, workspaceId, {
    gatekeeperId,
    days: days ?? DEFAULT_OPERATION_STATS_DAYS,
  });
  return { result: { items: stats.map(toWireOperationStats) } };
};
