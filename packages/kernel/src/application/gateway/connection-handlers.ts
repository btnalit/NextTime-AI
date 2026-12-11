import {
  McpTransport,
  importMcpTools,
  importOpenApi,
  isRedirectStatus,
  readOpenApiDocument,
  redirectRefusalMessage,
} from '@nexttime/gatekeeper-base';
import type { McpToolsListResult, OpenApiDocumentLike } from '@nexttime/gatekeeper-base';
import type { GateCredentialMode, Operation, Role } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import type {
  GateConnectionSecrets,
  GateTarget,
  GatekeeperClient,
} from '../../adapters/gatekeeper-client/index.js';
import {
  type OutboundTargetGuard,
  createOutboundTargetGuard,
  withoutRedirects,
} from '../../adapters/outbound-target/index.js';
import type {
  ConnectionRequestKind,
  ConnectionRequestRow,
} from '../../governance/connections/index.js';
import {
  ConnectionRequestNotFoundError,
  assertConnectionParamsCarryNoCredentials,
  cancelConnectionRequest,
  connectGatekeeper,
  getConnectionRequest,
  listConnectionRequests,
  requestConnection,
} from '../../governance/connections/index.js';
import {
  GatekeeperNotFoundError,
  findGatekeeperIdByConnectionSecretSalt,
  getGatekeeper,
  setGatekeeperConnectionSecretSalt,
} from '../../governance/gatekeepers/index.js';
import { scrubSecretValues } from '../../governance/redaction/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import {
  externalCallInTransaction,
  guardExternalFunction,
  guardExternalPort,
} from '../../substrate/tx-external-call/index.js';
import {
  TRIAL_SELF_CONNECT_AUDIT_ACTION,
  TRIAL_SELF_CONNECT_KINDS,
  TRIAL_SELF_CONNECT_PASSES_MODE,
  assertAdminAgentInTrialWorkspace,
  isPlatformAdminInTrialWorkspace,
} from '../admin-agent/index.js';
import { currentPrincipalId } from '../chat/index.js';
import {
  type ConnectionSecretIssuanceState,
  assertEndpointFreeForSelfConnection,
  connectionSecretIssuanceState,
  consumeConnectionSecret,
  gateAddressChangeSaltUsed,
  landGatekeeper,
  readConnectorMode,
  readGateInstanceDisplayNames,
  recordMintedConnectionSecret,
  recordRotatedConnectionSecret,
} from '../gates/index.js';
import { ForbiddenError } from './authorize.js';
import type { CapabilityHandler } from './capability-handler.js';
import { callerKindOf } from './draft-viewer.js';
import { platformGateIdForEndpoint } from './gate-target.js';
import { grantAuditPayload, toWireConnectionRequest, toWireGrant } from './resource-wire.js';

/**
 * application/gateway/connection-handlers: `request_connection`, `create_connection` (this
 * repo's `complete_connection` — governance/connections/service.ts's own doc comment has the full
 * naming crosswalk), `connect_gatekeeper`, `list_connection_requests` (design doc §5.1.4
 * Connection, §7.5, §9.3; docs/development-tasks.md S2.13 "Handlers wired"), and the two
 * connection-secret capabilities `mint_connection_secret` / `rotate_connection_secret` (R-01).
 *
 * **Every network I/O this flow needs lives here, not in `governance/connections`** (§7.10:
 * substrate/governance may not import adapters): resolving the manifest to import (an OpenAPI
 * document fetch, an MCP `tools/list` call, or the gate's own `describe_operations`) and sending
 * the credential to the gate's ConnectedAccount store are both real HTTP calls against the target
 * Gatekeeper instance/system — `createConnectionHandler` below does them, and hands the one
 * landing path (`application/gates/landing.ts`, P0b — the same function `enable_gate_instance`
 * lands through) only the already-resolved data. Same DI seam shape `request-action-handler.ts`
 * already uses for its own `GatekeeperClient` (`setRequestActionDeps`) — `setConnectionHandlerDeps`
 * here is set once by the composition root (`packages/kernel/src/index.ts`), reusing the *same*
 * `GatekeeperClient` instance.
 *
 * **Credential ordering (redaction + rollback)**: `createConnectionHandler` lands the Gatekeeper
 * (every DB write: register it, import the manifest, record the self connection, transition the
 * ConnectionRequest, emit `ConnectionCreated`) *before* posting the credential to the gate: if the
 * POST then fails, the whole transaction rolls back — no Gatekeeper is left registered with no
 * working credential, and no ConnectionRequest is left `completed` with nothing behind it.
 * Reversing the order would instead risk an orphaned credential in a gate the kernel has no record
 * of, with no transactional way to undo an already-sent HTTP call. The `credentials` and
 * `connectionSecret` params never reach `audit_records` (`packages/shared/src/capabilities.ts`'s
 * `create_connection.redactedParamKeys`, applied generically by `dispatch.ts`) and this handler's
 * own returned `result` never echoes either back.
 *
 * **One Gatekeeper per address (P0b)**: an address this workspace already has a Gatekeeper at is
 * refused (409 `endpoint_already_connected`, before any network I/O and again under the landing's
 * lock) — the existing one re-syncs (`preview_gatekeeper_resync`) or gets a new secret
 * (`rotate_connection_secret`); connecting it again was the duplicate leftover 73 removed for the
 * catalog.
 *
 * **Endpoint guard (STATUS leftover 36, S5.5)**: a workspace owner who pointed a self-connected gate
 * at a *platform-catalog* instance (`gate_instances.endpoint` — a packaged gate, or `gate-host`'s
 * `/i/<id>` prefix with the administrator's shared credentials behind it) would get a Gatekeeper in
 * their own workspace that the catalog's `workspace_gate_links` rules (connector deny list,
 * `vetted`, `enabled` / `disabled`) never see. `assertEndpointIsNotAPlatformGate` refuses that
 * before any network I/O — the only door to a catalog instance is `enable_gate_instance`
 * (gate-instance-handlers.ts).
 *
 * **Per-connection secret (R-01, maintainer decision D-01, 2026-10-02 review)**: the kernel used to
 * send the platform `gate_token` to whatever endpoint an owner typed here — and with it the owner
 * could call any packaged gate or gate-host instance directly, with no ActionRequest, approval or
 * kernel audit. A self-connected gate now gets its own secret instead
 * (`adapters/gatekeeper-client/connection-secret.ts`): the owner gets one from
 * `mint_connection_secret` (shown once — the console's connect form does this), copies it into the
 * gate's `GATE_KERNEL_TOKEN_FILE`, and passes it as `connectionSecret` here; the kernel verifies it
 * was minted for this workspace, stores only its non-secret salt on the Gatekeeper, and presents the
 * re-derived secret on every call (`gate-target.ts` decides; `gate_token` goes only to catalog
 * instances). `rotate_connection_secret` replaces the salt.
 *
 * **Connector three-state (R-40, maintainer decision D-19)**: a workspace may connect a system of
 * its own only while the platform keeps the generic connector for that `kind` in `self_serve`
 * (design `platform-admin-design.md` "三态：禁用 / 可自连 / 平台预置"). `disabled` closes it to new
 * connections; `platform_preset` means the platform runs that kind's instances and a workspace
 * enables them from the catalog (`enable_gate_instance`). `assertConnectorAllowsSelfConnection`
 * refuses both `create_connection` and `request_connection` otherwise — 409
 * `connector_not_self_serve` — once the caller's Principal is known (and, for `request_connection`,
 * whether it is an admin agent's), before the parameters are checked and before any fetch or
 * write. Existing connections are untouched (D-19: the mode gates new
 * connections; the connector's Operation deny list is the cut-off for existing ones). One exception
 * (S11 AA5a-1, the AA5 plan's F1): in a trial workspace an `http` or `mcp` connection asked for and
 * completed by a platform administrator passes a `platform_preset` connector — never a `disabled`
 * one (coordinator 2026-11-05: a kind the platform switched off stays off everywhere) — and each
 * such pass is audited (`connection.trial_self_connect`); `application/admin-agent/trial.ts` says
 * why.
 *
 * **Admin agents (S11 AA5a-1)**: `request_connection` is in the admin agent's ceiling, in its trial
 * workspace only — the handler checks the workspace's purpose again itself
 * (`assertAdminAgentInTrialWorkspace`) and records the admin agent session on the request
 * (`admin_agent_session_id`, governance 0037). Completing it stays a person's (`create_connection`
 * is human-channel).
 *
 * **Outbound-target predicate (R-27)**: `endpoint` and `manifestSource` are owner-supplied URLs the
 * kernel itself fetches from inside the platform's networks, so both pass `@nexttime/shared`'s
 * `outbound-target` predicate (bare/compose names, loopback, link-local, the platform subnets are
 * refused — 400 `connection_target_refused`) before any fetch, and no fetch of either follows a
 * redirect.
 */

/** Upper bound on the `manifestSource` OpenAPI-document fetch — it runs inside the dispatch
 *  transaction (see `resolveManifestOperations`). Same order of magnitude as
 *  `HttpGatekeeperClient`'s own per-call timeout, which already bounds the other network calls in
 *  this handler. */
const MANIFEST_FETCH_TIMEOUT_MS = 15_000;

export interface ConnectionHandlerDeps {
  readonly gatekeeperClient: GatekeeperClient;
  /** R-01: issues and verifies connection secrets (holds the gate token; the handlers never do). */
  readonly connectionSecrets: GateConnectionSecrets;
  /** Injectable for tests — defaults to the global `fetch`. Only used for the `manifestSource`
   *  OpenAPI-document-fetch path (an `http` connection whose manifest is not already loaded into
   *  the running gate) and the `mcp` `tools/list` import. */
  readonly fetchImpl?: typeof fetch;
  /** R-27: the owner-supplied-URL predicate — defaults to `createOutboundTargetGuard()` over
   *  `process.env`. Injectable for tests. */
  readonly outboundTargetGuard?: OutboundTargetGuard;
}

let deps: ConnectionHandlerDeps | undefined;
let defaultGuard: OutboundTargetGuard | undefined;

export function setConnectionHandlerDeps(next: ConnectionHandlerDeps): void {
  // Legacy 1074: checked where they enter (substrate/tx-external-call), fakes included.
  deps = {
    ...next,
    gatekeeperClient: guardExternalPort(next.gatekeeperClient, 'gatekeeper'),
    ...(next.fetchImpl
      ? { fetchImpl: guardExternalFunction(next.fetchImpl, 'owner-address fetch') }
      : {}),
  };
}

function requireDeps(): ConnectionHandlerDeps {
  if (!deps) {
    throw new Error(
      'connection-handlers: gatekeeper dependencies are not wired — call setConnectionHandlerDeps() from the composition root',
    );
  }
  return deps;
}

/** Legacy 701: what an address change of a self-connected gate checks and calls with — the same
 *  secrets, gate client and owner-supplied-URL predicate `create_connection` uses, so the new
 *  address passes exactly the checks a new connection would
 *  (application/gateway/gate-address-change-handlers.ts). */
export function connectionAddressDeps(): {
  readonly gatekeeperClient: GatekeeperClient;
  readonly connectionSecrets: GateConnectionSecrets;
  readonly outboundTargetGuard: OutboundTargetGuard;
} {
  const current = requireDeps();
  return {
    gatekeeperClient: current.gatekeeperClient,
    connectionSecrets: current.connectionSecrets,
    outboundTargetGuard: outboundTargetGuard(current),
  };
}

/** Legacy 214: the same gate client `create_connection` describes a self-connected gate with —
 *  `preview_gatekeeper_resync` / `refresh_operation_governance` (gate-instance-handlers.ts) read
 *  that gate's `describe_operations` again through it. */
export function connectionGatekeeperClient(): GatekeeperClient {
  return requireDeps().gatekeeperClient;
}

function outboundTargetGuard(current: ConnectionHandlerDeps): OutboundTargetGuard {
  if (current.outboundTargetGuard) return current.outboundTargetGuard;
  defaultGuard ??= createOutboundTargetGuard();
  return defaultGuard;
}

/** The most characters of a manifest URL an error repeats — as `redirectTargetForDisplay`. */
const MAX_SHOWN_MANIFEST_SOURCE_CHARS = 300;

/** `manifestSource` as an error repeats it (review of #538, item 2): origin and path only, quoted —
 *  never the userinfo, query or fragment, where an owner-supplied URL carries a key
 *  (`?api_key=…`); the same rule as a refused redirect's target (`redirectTargetForDisplay`). */
function manifestSourceForDisplay(manifestSource: string): string {
  let url: URL;
  try {
    url = new URL(manifestSource);
  } catch {
    return 'an unparseable URL';
  }
  const shown = `${url.origin}${url.pathname}`;
  return JSON.stringify(
    shown.length > MAX_SHOWN_MANIFEST_SOURCE_CHARS
      ? `${shown.slice(0, MAX_SHOWN_MANIFEST_SOURCE_CHARS)}…`
      : shown,
  );
}

export class ConnectionManifestFetchError extends Error {
  constructor(manifestSource: string, options?: { cause?: unknown }) {
    // The cause says why — a status, a redirect and where it pointed, a timeout — which the owner
    // needs to fix the URL; it used to be dropped. Scrubbed: an MCP server's error or a body the
    // JSON parser quotes can echo the credentials sent with the fetch.
    const cause =
      options?.cause instanceof Error ? `: ${scrubSecretValues(options.cause.message).value}` : '';
    super(
      `create_connection: failed to fetch manifestSource ${manifestSourceForDisplay(manifestSource)}${cause}`,
      options,
    );
    this.name = 'ConnectionManifestFetchError';
  }
}

export class ConnectionCredentialRequiredError extends Error {
  constructor() {
    super(
      "create_connection: credentialKind is (or defaults to) 'connected_account' but no " +
        "`credentials` was given — pass `credentials`, or `credentialKind: 'shared'` for a " +
        'gate already configured with a shared/env credential out-of-band',
    );
    this.name = 'ConnectionCredentialRequiredError';
  }
}

/** The endpoint is the address of a platform-catalog gate instance (module doc comment, "Endpoint
 *  guard"). `gateId` names the catalog row it collided with — the caller's remedy is
 *  `enable_gate_instance` on that id (or asking the administrator), never a different spelling of
 *  the same address. Mapped to 400 `endpoint_is_platform_gate` by interfaces/http/capability-route. */
export class ConnectionEndpointIsPlatformGateError extends Error {
  readonly code = 'endpoint_is_platform_gate' as const;
  readonly gateId: string;
  constructor(endpoint: string, gateId: string, capability = 'create_connection') {
    const remedy =
      'a workspace cannot connect a platform-catalog gate itself; enable it from the catalog ' +
      '(enable_gate_instance) or ask the administrator';
    super(
      `${capability}: endpoint "${endpoint}" is the address of platform gate instance "${gateId}" — ${remedy}`,
    );
    this.name = 'ConnectionEndpointIsPlatformGateError';
    this.gateId = gateId;
  }
}

/** `create_connection` without a usable `connectionSecret` (R-01): missing, or not minted by this
 *  kernel for this workspace. Mapped to 400 `invalid_params`. */
export class ConnectionSecretInvalidError extends Error {
  constructor(missing: boolean, capability = 'create_connection') {
    super(
      missing
        ? `${capability}: connectionSecret is required — get one with mint_connection_secret, put it in the gate’s GATE_KERNEL_TOKEN_FILE (restart the gate), then connect it`
        : `${capability}: connectionSecret was not issued for this workspace — get a new one with mint_connection_secret and put it in the gate’s GATE_KERNEL_TOKEN_FILE`,
    );
    this.name = 'ConnectionSecretInvalidError';
  }
}

/** A connection secret that is already spoken for (R-01): another Gatekeeper in this workspace
 *  holds it (one secret per connection, so rotating one gate never breaks another), or (legacy 701)
 *  it already served a proposal to move a gate. Mapped to 409 `connection_secret_in_use` — one code
 *  for the one condition, `create_connection` and the address change alike, so the console can say
 *  "generate a new secret". */
export class ConnectionSecretInUseError extends Error {
  readonly code = 'connection_secret_in_use' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionSecretInUseError';
  }
}

/** Legacy 711: a connection secret that is no longer fresh — minted more than 24 hours ago and not
 *  used, or minted before the platform kept a ledger of the secrets it issues (core 0058). The
 *  secret checks out (`saltOf`), but no issued salt says it may be bound now. Mapped to 409
 *  `connection_secret_expired`; the remedy is the in-use one's, a new secret. */
export class ConnectionSecretExpiredError extends Error {
  readonly code = 'connection_secret_expired' as const;
  constructor(capability: string) {
    super(
      `${capability}: this connectionSecret has expired — a secret from mint_connection_secret serves one connection or one move, within 24 hours (one minted before the platform's last upgrade does not either); get a new one with mint_connection_secret and put it in the gate’s GATE_KERNEL_TOKEN_FILE`,
    );
    this.name = 'ConnectionSecretExpiredError';
  }
}

/** A connection secret that cannot apply here (R-01): `rotate_connection_secret` on a
 *  platform-catalog gate (the kernel authenticates to those with the platform credential). Mapped
 *  to 409 `conflict`. */
export class ConnectionSecretConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionSecretConflictError';
  }
}

/** R-40 (D-19): the generic connector for the connection's `kind` is not `self_serve` (or has no
 *  row) — the platform administrator has disabled self-connection for that kind, or runs it as a
 *  platform preset. Mapped to 409 `connector_not_self_serve` by interfaces/http/capability-route. */
export class ConnectorNotSelfServeError extends Error {
  readonly code = 'connector_not_self_serve' as const;
  readonly connector: string;
  readonly mode: string | null;
  constructor(connector: string, mode: string | null) {
    const why =
      mode === 'platform_preset'
        ? 'the platform provides it as a preset — enable one of its instances from the catalog (enable_gate_instance)'
        : mode === 'disabled'
          ? 'the platform administrator has disabled it'
          : 'no such connector is configured';
    super(
      `"${connector}" systems cannot be connected by a workspace itself right now: ${why}. Ask the platform administrator if you need it.`,
    );
    this.name = 'ConnectorNotSelfServeError';
    this.connector = connector;
    this.mode = mode;
  }
}

/** Why a new connection of a kind may be made here: the connector is `self_serve`, or (S11 AA5a-1)
 *  the trial workspace exception applies — `trialException` then carries the mode it passed over. */
interface ConnectorAllowance {
  readonly trialException: { readonly connectorMode: string | null } | null;
}

/** R-40 (D-19): see the module doc comment ("Connector three-state"). S11 AA5a-1: an `http` or
 *  `mcp` connection a platform administrator makes in their trial workspace passes a
 *  `platform_preset` connector (`isPlatformAdminInTrialWorkspace`, read only then); a `disabled`
 *  one, or a kind with no connector row, refuses everyone. */
async function assertConnectorAllowsSelfConnection(
  client: PoolClient,
  workspaceId: string,
  kind: ConnectionRequestKind,
  principalId: string,
): Promise<ConnectorAllowance> {
  const mode = await readConnectorMode(client, kind);
  if (mode === 'self_serve') return { trialException: null };
  if (
    mode === TRIAL_SELF_CONNECT_PASSES_MODE &&
    TRIAL_SELF_CONNECT_KINDS.has(kind) &&
    (await isPlatformAdminInTrialWorkspace(client, workspaceId, principalId))
  ) {
    return { trialException: { connectorMode: mode } };
  }
  throw new ConnectorNotSelfServeError(kind, mode);
}

/** The audit row of one use of the trial exception (S11 AA5a-1), in the call's own transaction — it
 *  stands only if the connection it let through does. */
async function auditTrialSelfConnect(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  record: {
    readonly capability: 'request_connection' | 'create_connection';
    readonly kind: ConnectionRequestKind;
    readonly connectorMode: string | null;
    readonly resourceType: 'connection_request' | 'gatekeeper';
    readonly resourceId: string;
    readonly adminAgentSessionId?: string;
  },
): Promise<void> {
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: principalId,
    action: TRIAL_SELF_CONNECT_AUDIT_ACTION,
    resourceType: record.resourceType,
    resourceId: record.resourceId,
    payload: {
      capability: record.capability,
      kind: record.kind,
      connectorMode: record.connectorMode,
      ...(record.adminAgentSessionId !== undefined
        ? { sessionKind: 'admin_agent', sessionId: record.adminAgentSessionId }
        : {}),
    },
  });
}

/**
 * Refuses an endpoint whose `host` matches any catalog instance's (`gate_instances.endpoint`, every
 * status — a `disabled` instance is exactly one the administrator does not want reached) — the
 * shared host rule is `gate-target.ts`'s `platformGateIdForEndpoint`. Residual: an address that
 * reaches the same container by another name (an IP, a network alias) is not detected here; the
 * outbound-target predicate below refuses every address inside the platform's subnets.
 */
export async function assertEndpointIsNotAPlatformGate(
  client: PoolClient,
  endpoint: string,
  capability = 'create_connection',
): Promise<void> {
  const gateId = await platformGateIdForEndpoint(client, endpoint);
  if (gateId !== null) {
    throw new ConnectionEndpointIsPlatformGateError(endpoint, gateId, capability);
  }
}

/** `request_connection(kind, target)` — Handle channel, any member (design doc §7.5). */
export const requestConnectionHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { kind, target } = params as { kind: ConnectionRequestKind; target: string };
  const principalId = ctx?.principalId ?? (await currentPrincipalId(client));
  // S11 AA5a-1 (I-A6): an admin agent asks only in its trial workspace — checked here as well as
  // at dispatch, and recorded on the request.
  const adminAgentSessionId = await assertAdminAgentInTrialWorkspace(client, workspaceId, {
    ...ctx,
    principalId,
  });
  // R-40: a request the owner could never complete is refused up front, with the reason.
  const allowance = await assertConnectorAllowsSelfConnection(
    client,
    workspaceId,
    kind,
    principalId,
  );
  // Legacy 616: the caller's own kind, never the channel's (`callerKindOf`).
  const requesterKind = callerKindOf(ctx);

  const row = await requestConnection(client, workspaceId, {
    kind,
    target,
    requestedBy: { id: principalId, kind: requesterKind },
    ...(adminAgentSessionId !== undefined ? { adminAgentSessionId } : {}),
  });
  if (allowance.trialException) {
    await auditTrialSelfConnect(client, workspaceId, principalId, {
      capability: 'request_connection',
      kind,
      connectorMode: allowance.trialException.connectorMode,
      resourceType: 'connection_request',
      resourceId: row.id,
      ...(adminAgentSessionId !== undefined ? { adminAgentSessionId } : {}),
    });
  }

  return {
    result: {
      id: row.id,
      status: row.status,
      kind: row.kind,
      target,
      requestedBy: row.requestedBy,
      requestedAt: row.requestedAt.toISOString(),
      ...(row.adminAgentSessionId !== null ? { adminAgentSessionId: row.adminAgentSessionId } : {}),
    },
    resourceType: 'connection_request',
    resourceId: row.id,
  };
};

// -------------------------------------------------------------------------------------------
// create_connection ("complete_connection") — manifest resolution (network) + the landing (DB) +
// credential POST (network, last — see this file's own module doc comment).
// -------------------------------------------------------------------------------------------

interface CreateConnectionParams {
  readonly connectionRequestId?: string;
  readonly kind: ConnectionRequestKind;
  readonly target: string;
  readonly endpoint: string;
  readonly connectionSecret?: string;
  readonly credentials?: unknown;
  readonly credentialKind?: GateCredentialMode;
  readonly onBehalfOf?: string;
  readonly manifestSource?: string;
}

/** Whether `manifestSource` is fetched at all for `kind` (`cli`/`ssh` ignore it). */
function usesManifestSource(params: CreateConnectionParams): params is CreateConnectionParams & {
  readonly manifestSource: string;
} {
  return Boolean(params.manifestSource) && (params.kind === 'http' || params.kind === 'mcp');
}

/** Resolves the manifest to import as drafts (design doc §7.5 "http 从 OpenAPI URL 导入清单草稿，
 *  mcp 从 tools/list 导入"): `manifestSource` given → fetch it directly (`http`: parse as an
 *  OpenAPI document, `importOpenApi`; `mcp`: `tools/list` against that endpoint,
 *  `importMcpTools`); omitted (any kind, including `cli`/`ssh`, which have no `manifestSource`
 *  concept) → the already-running gate's own `describe_operations` (a gate started with
 *  `GATE_MANIFEST_FILE` set). Both `manifestSource` fetches refuse redirects (R-27). */
async function resolveManifestOperations(
  params: CreateConnectionParams,
  gate: GateTarget,
  gatekeeperClient: GatekeeperClient,
  fetchImpl: typeof fetch,
): Promise<readonly Operation[]> {
  const { kind, manifestSource, credentials } = params;
  const ownerFetch = withoutRedirects(fetchImpl);

  if (manifestSource && kind === 'http') {
    let document: OpenApiDocumentLike;
    try {
      // Bounded: this runs inside dispatch.ts's open DB transaction (see the module doc comment on
      // ordering), so an unresponsive manifest URL must not pin a pool connection indefinitely.
      const response = await ownerFetch(manifestSource, {
        signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS),
      });
      if (isRedirectStatus(response.status)) {
        await response.body?.cancel().catch(() => {});
        throw new Error(
          redirectRefusalMessage('GET', response, manifestSource, {
            follower: 'The kernel does not follow redirects for an owner-supplied URL',
            fix: 'set manifestSource to the final address',
          }),
        );
      }
      if (!response.ok) {
        throw new Error(`responded ${response.status}`);
      }
      // Legacy 797: at most `MAX_OPENAPI_DOCUMENT_BYTES` — a larger one fails the fetch, as here.
      document = (await readOpenApiDocument(response)) as OpenApiDocumentLike;
    } catch (err) {
      throw new ConnectionManifestFetchError(manifestSource, { cause: err });
    }
    return importOpenApi(document);
  }

  if (manifestSource && kind === 'mcp') {
    let toolsList: McpToolsListResult;
    try {
      const transport = new McpTransport({ endpoint: manifestSource, fetchImpl: ownerFetch });
      // Legacy 797: reads at most `MAX_MCP_TOOLS_LIST_BYTES` of the answer, as the OpenAPI fetch.
      toolsList = await transport.listTools(credentials);
    } catch (err) {
      throw new ConnectionManifestFetchError(manifestSource, { cause: err });
    }
    return importMcpTools(toolsList);
  }

  const described = await gatekeeperClient.describeOperations(gate);
  return described.operations;
}

/** Throws `ConnectionSecretInUseError` when a Gatekeeper in this workspace already holds `salt` —
 *  one secret per connection, so rotating one gate never breaks another (legacy 701 review: and an
 *  address change never sends one gate's secret to another gate's new host). */
export async function assertConnectionSecretUnused(
  client: PoolClient,
  workspaceId: string,
  salt: string,
  capability = 'create_connection',
): Promise<void> {
  const holder = await findGatekeeperIdByConnectionSecretSalt(client, workspaceId, salt);
  if (holder !== null) {
    throw new ConnectionSecretInUseError(
      `${capability}: this connectionSecret already belongs to Gatekeeper "${holder}" — every connection gets its own; get a new one with mint_connection_secret`,
    );
  }
}

/** Throws `ConnectionSecretInUseError` when `salt` ever served a proposal to move a gate (legacy
 *  701, `gate_address_changes.new_salt`, whatever became of it): the kernel sent that secret to the
 *  proposed host as a bearer when it asked it to describe its Operations, so it never names another
 *  connection — not the gate moved, not a new one connected (#1156 review P2-1). */
export async function assertConnectionSecretNeverProposed(
  client: PoolClient,
  workspaceId: string,
  salt: string,
  capability = 'create_connection',
): Promise<void> {
  if (await gateAddressChangeSaltUsed(client, workspaceId, salt)) {
    throw connectionSecretServedAProposal(capability);
  }
}

/** The refusal for a salt the ledger (legacy 711) does not hold as usable. */
function connectionSecretNotUsable(
  capability: string,
  issuance: Exclude<ConnectionSecretIssuanceState, { state: 'usable' }>,
): Error {
  if (issuance.state === 'expired') return new ConnectionSecretExpiredError(capability);
  return issuance.consumedBy === 'propose_gate_address_change'
    ? connectionSecretServedAProposal(capability)
    : new ConnectionSecretInUseError(
        `${capability}: this connectionSecret was already used (${issuance.consumedBy}) — every connection and every move gets its own; get a new one with mint_connection_secret`,
      );
}

/** Legacy 711: throws unless `salt` is an issued salt not yet used and not expired — a check that
 *  changes nothing (`preview_gate_address_change`, before it sends the secret to the new host). */
export async function assertConnectionSecretIssuable(
  client: PoolClient,
  workspaceId: string,
  salt: string,
  capability: string,
): Promise<void> {
  const issuance = await connectionSecretIssuanceState(client, workspaceId, salt);
  if (issuance.state !== 'usable') throw connectionSecretNotUsable(capability, issuance);
}

/** Legacy 711: binds `salt` for `capability` in the caller's transaction (a failure after this rolls
 *  the consumption back with the rest), or throws where it stands instead — of two calls presenting
 *  one secret at once, exactly one gets past this. */
export async function consumeIssuedConnectionSecret(
  client: PoolClient,
  workspaceId: string,
  salt: string,
  capability: 'create_connection' | 'propose_gate_address_change',
): Promise<void> {
  const issuance = await consumeConnectionSecret(client, workspaceId, salt, capability);
  if (issuance.state !== 'usable') throw connectionSecretNotUsable(capability, issuance);
}

/** The one refusal for a secret that served an address-change proposal — the check above, and a
 *  concurrent proposal's unique violation (`propose_gate_address_change`). */
export function connectionSecretServedAProposal(capability: string): ConnectionSecretInUseError {
  return new ConnectionSecretInUseError(
    `${capability}: this connectionSecret already served a proposal to move a gate — every connection and every change gets its own; get a new one with mint_connection_secret`,
  );
}

export const createConnectionHandler: CapabilityHandler = async (
  client,
  workspaceId,
  rawParams,
  ctx,
) => {
  const params = rawParams as CreateConnectionParams;
  const current = requireDeps();
  const { gatekeeperClient, connectionSecrets, fetchImpl } = current;
  const principalId = ctx?.principalId ?? (await currentPrincipalId(client));
  // R-40 (D-19): first — whether this workspace may self-connect this kind at all (S11 AA5a-1: or
  // the trial workspace exception, for a platform administrator completing it now).
  const allowance = await assertConnectorAllowsSelfConnection(
    client,
    workspaceId,
    params.kind,
    principalId,
  );
  // Legacy 186: before the endpoint or the manifest source is checked, fetched, echoed in an error
  // or stored.
  assertConnectionParamsCarryNoCredentials('create_connection', {
    target: params.target,
    endpoint: params.endpoint,
    manifestSource: params.manifestSource,
  });

  const effectiveCredentialKind: GateCredentialMode =
    params.credentialKind ?? (params.credentials !== undefined ? 'connected_account' : 'shared');
  if (effectiveCredentialKind === 'connected_account' && params.credentials === undefined) {
    throw new ConnectionCredentialRequiredError();
  }

  // Before the manifest resolution below: that is the first call the kernel would make *to* the
  // endpoint (`describeOperations`), and the whole point is never to make it.
  await assertEndpointIsNotAPlatformGate(client, params.endpoint);
  // P0b: one Gatekeeper per address — an address this workspace already connected re-syncs or
  // rotates its secret instead (the landing decides again, under its lock).
  await assertEndpointFreeForSelfConnection(client, workspaceId, params.endpoint);

  // R-01: the gate's own secret, verified before anything is sent to it.
  if (params.connectionSecret === undefined || params.connectionSecret.trim() === '') {
    throw new ConnectionSecretInvalidError(true);
  }
  const salt = connectionSecrets.saltOf(workspaceId, params.connectionSecret);
  if (salt === null) throw new ConnectionSecretInvalidError(false);
  await assertConnectionSecretUnused(client, workspaceId, salt);
  await assertConnectionSecretNeverProposed(client, workspaceId, salt);
  // Legacy 711: and fresh — issued by mint_connection_secret, unused, within 24 hours. Consumed here,
  // before the endpoint is first called with it; the rest of this call rolling back gives it back.
  await consumeIssuedConnectionSecret(client, workspaceId, salt, 'create_connection');

  // R-27: both owner-supplied URLs, before any fetch of either.
  const guard = outboundTargetGuard(current);
  await guard(params.endpoint, 'endpoint');
  if (usesManifestSource(params)) await guard(params.manifestSource, 'manifestSource');

  const gate: GateTarget = {
    endpoint: params.endpoint,
    credential: { kind: 'connection', workspaceId, salt },
  };
  // Legacy 1074, tier B (docs/kernel-transactions.md §3): read-only, and the one row it holds is
  // the connection secret just consumed, which only this connection flow touches.
  const operations = await externalCallInTransaction(
    'B',
    "the manifest read (15 s: the owner's OpenAPI document, MCP tools/list or the gate's describe_operations); the transaction holds only the connection secret it consumed",
    () => resolveManifestOperations(params, gate, gatekeeperClient, fetchImpl ?? fetch),
  );

  // P0b: the one landing path — registers the Gatekeeper, imports the manifest as drafts (I17),
  // records the self connection (the origin row the platform's cut-off reads), resolves the card
  // and emits `ConnectionCreated`.
  const completion = await landGatekeeper(
    client,
    workspaceId,
    { id: principalId, kind: 'human' },
    {
      kind: 'self',
      connector: params.kind,
      target: params.target,
      endpoint: params.endpoint,
      connectionSecretSalt: salt,
      operations,
      ...(params.connectionRequestId !== undefined
        ? { connectionRequestId: params.connectionRequestId }
        : {}),
    },
  );

  // Credential POST — deliberately last (this file's module doc comment): a failure here throws out
  // of this handler, and dispatch.ts's withWorkspace transaction rolls back every DB write the
  // landing just made.
  if (allowance.trialException) {
    await auditTrialSelfConnect(client, workspaceId, principalId, {
      capability: 'create_connection',
      kind: params.kind,
      connectorMode: allowance.trialException.connectorMode,
      resourceType: 'gatekeeper',
      resourceId: completion.gatekeeperId,
    });
  }

  if (effectiveCredentialKind === 'connected_account') {
    const onBehalfOf =
      params.onBehalfOf ?? completion.connectionRequest?.requestedBy ?? principalId;
    // Legacy 1074, tier A (docs/kernel-transactions.md §3): a write on the gate while the landing's
    // rows are held, so that a refused credential rolls the connection back.
    await externalCallInTransaction(
      'A',
      "the gate's credential POST (15 s) while the landing's new Gatekeeper and connection rows are held, so a refusal rolls them back",
      () =>
        gatekeeperClient.storeConnectedAccount(gate, {
          onBehalfOf,
          credential: params.credentials as Record<string, unknown>,
        }),
    );
  }

  return {
    result: {
      gatekeeperId: completion.gatekeeperId,
      importedOperationNames: [...completion.importedOperationNames],
      skippedOperationNames: [...completion.skippedOperationNames],
      connectionRequestId: completion.connectionRequest?.id ?? null,
    },
    resourceType: 'gatekeeper',
    resourceId: completion.gatekeeperId,
  };
};

// -------------------------------------------------------------------------------------------
// mint_connection_secret / rotate_connection_secret (R-01, D-01) — the only two places a
// connection secret is ever shown, each exactly once (the result; never the audit row).
// -------------------------------------------------------------------------------------------

/** `mint_connection_secret()` — human, owner: a fresh secret for a gate about to be connected with
 *  `create_connection` (or moved with `propose_gate_address_change`). The secret is never stored;
 *  its salt is recorded as issued (legacy 711), usable once within 24 hours. */
export const mintConnectionSecretHandler: CapabilityHandler = async (
  client,
  workspaceId,
  _params,
  ctx,
) => {
  const { secret, salt } = requireDeps().connectionSecrets.mint(workspaceId);
  const issuedBy = ctx?.principalId || (await currentPrincipalId(client));
  await recordMintedConnectionSecret(client, workspaceId, salt, issuedBy);
  return { result: { connectionSecret: secret } };
};

/** `rotate_connection_secret(gatekeeperId)` — human, owner: a new secret for a self-connected gate
 *  (also how a gate connected before D-01 gets its first). The old one stops working when this
 *  commits; the gate needs the new one in its `GATE_KERNEL_TOKEN_FILE`. Refused (409) for a
 *  platform-catalog gate — the kernel authenticates to those with the platform credential. */
export const rotateConnectionSecretHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { gatekeeperId } = params as { gatekeeperId: string };
  const record = await getGatekeeper(client, workspaceId, gatekeeperId);
  if (!record) throw new GatekeeperNotFoundError(gatekeeperId);
  const platformGateId = await platformGateIdForEndpoint(client, record.endpoint);
  if (platformGateId !== null) {
    throw new ConnectionSecretConflictError(
      `rotate_connection_secret: Gatekeeper "${gatekeeperId}" is platform gate instance "${platformGateId}" — it has no connection secret (the kernel authenticates to it with the platform credential)`,
    );
  }
  const { secret, salt } = requireDeps().connectionSecrets.mint(workspaceId);
  // Legacy 711: issued and bound at once, so the secret never binds anything else.
  const issuedBy = ctx?.principalId || (await currentPrincipalId(client));
  await recordRotatedConnectionSecret(client, workspaceId, salt, issuedBy);
  await setGatekeeperConnectionSecretSalt(client, workspaceId, gatekeeperId, salt);
  return {
    result: { gatekeeperId, connectionSecret: secret },
    resourceType: 'gatekeeper',
    resourceId: gatekeeperId,
  };
};

/** `connect_gatekeeper(gatekeeperId, principalId)` — human, owner (design doc §5.1.4 Connection
 *  "授权"): a CapabilityGrant. */
export const connectGatekeeperHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { gatekeeperId, principalId } = params as { gatekeeperId: string; principalId: string };
  const grantedBy = ctx?.principalId ?? (await currentPrincipalId(client));

  const { grant, created, expiredGrantIds } = await connectGatekeeper(client, workspaceId, {
    gatekeeperId,
    principalId,
    grantedBy,
  });

  return {
    result: toWireGrant(grant),
    resourceType: 'capability_grant',
    resourceId: grant.id,
    auditPayload: grantAuditPayload(created, expiredGrantIds),
  };
};

/** `list_connection_requests` — owner's queue (§9.3). */
export const listConnectionRequestsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
) => {
  const { status } = params as { status?: 'requested' | 'completed' | 'cancelled' };
  const rows = await listConnectionRequests(client, workspaceId, { status });
  // Legacy 254: a gate instance enable request is shown with its instance's name, read now.
  const names = await readGateInstanceDisplayNames(client, gateInstanceIdsOf(rows));
  return { result: { items: rows.map((row) => toWireConnectionRequest(row, names)) } };
};

function gateInstanceIdsOf(rows: readonly ConnectionRequestRow[]): string[] {
  return rows.flatMap((row) => (row.gateInstanceId !== null ? [row.gateInstanceId] : []));
}

/**
 * `cancel_connection_request(connectionRequestId)` — S6-A C26 (docs/console-completion-plan.md
 * §5.6, §6; runbook web-console.md 已知缺口 8). `minRole: 'member'` gates entry; *which* request a
 * member may cancel is decided here: their own (`requested_by`), or any if they hold the
 * workspace `owner` role (`ctx.principal.role`, resolved by dispatch.ts for every human call;
 * one `principals` read as the fallback when no ctx was passed). `connection_requests`' RLS is
 * workspace-wide (governance/0005's own comment), so another member's request *is* visible and
 * a wrong caller gets a clean 403, never a misleading 404. The `requested`-only rule and the
 * `connection.request_cancelled` audit row are `governance/connections`'s
 * `cancelConnectionRequest` (409 `illegal_transition` otherwise — `claimConnectionRequest` on the
 * same table already answers that way for a non-`requested` row).
 */
export const cancelConnectionRequestHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { connectionRequestId } = params as { connectionRequestId: string };
  const existing = await getConnectionRequest(client, workspaceId, connectionRequestId);
  if (!existing) throw new ConnectionRequestNotFoundError(workspaceId, connectionRequestId);

  const caller = ctx?.principal
    ? { id: ctx.principal.id, role: ctx.principal.role }
    : await currentPrincipalWithRole(client, workspaceId);
  if (existing.requestedBy !== caller.id && caller.role !== 'owner') {
    throw new ForbiddenError(
      `cancel_connection_request: ConnectionRequest ${connectionRequestId} was requested by another principal; only the requester or the workspace owner may cancel it`,
    );
  }

  const cancelled = await cancelConnectionRequest(client, workspaceId, {
    connectionRequestId,
    cancelledBy: caller.id,
    // Legacy 254: the requester withdraws their own; the owner declines someone else's.
    reason: existing.requestedBy === caller.id ? 'withdrawn' : 'declined',
  });
  const names = await readGateInstanceDisplayNames(client, gateInstanceIdsOf([cancelled]));
  return {
    result: toWireConnectionRequest(cancelled, names),
    resourceType: 'connection_request',
    resourceId: cancelled.id,
  };
};

/** Fallback for a call with no `ctx` (a unit test driving the handler directly): the RLS session
 *  principal plus its `role` — the same two reads handlers.ts's own `currentPrincipalRole` makes. */
async function currentPrincipalWithRole(
  client: PoolClient,
  workspaceId: string,
): Promise<{ id: string; role: Role }> {
  const id = await currentPrincipalId(client);
  const result = await client.query<{ role: Role }>(
    'select role from principals where workspace_id = $1 and id = $2',
    [workspaceId, id],
  );
  const role = result.rows[0]?.role;
  if (!role) {
    throw new Error(
      `cancel_connection_request: principal ${id} not found in workspace ${workspaceId}`,
    );
  }
  return { id, role };
}
