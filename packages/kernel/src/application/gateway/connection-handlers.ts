import {
  McpTransport,
  importMcpTools,
  importOpenApi,
  isRedirectStatus,
  readOpenApiDocument,
  redirectRefusalMessage,
} from '@nexttime/gatekeeper-base';
import type { McpToolsListResult, OpenApiDocumentLike } from '@nexttime/gatekeeper-base';
import type { CredentialLeftOnGate, GateCredentialMode, Operation, Role } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PoolLike, withWorkspace } from '../../adapters/db/pool.js';
import { trySessionAdvisoryLock } from '../../adapters/db/session-lock.js';
import {
  type GateConnectionSecrets,
  type GateTarget,
  type GatekeeperClient,
  GatekeeperClientError,
  gateCallChangedNothing,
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
  checkConnectionRequestCompletable,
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
import { currentCorrelationId } from '../../substrate/correlation/index.js';
import {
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
 * **Credential ordering (legacy 1074 site 10, docs/kernel-transactions.md §1 (b))**: no transaction
 * waits on the gate. The call's own transaction only checks (the secret read, not consumed) and
 * commits the call's audit row; once it has, `completeConnection` holds a session lock on the
 * secret, reads the manifest and stores the member's credential on the gate with no transaction
 * open, and only then lands the Gatekeeper (every DB write: consume the secret, register it, import
 * the manifest, record the self connection, complete the ConnectionRequest, emit
 * `ConnectionCreated`) in one transaction that makes the checks that may have changed again. A gate
 * that refuses the credential, or that it never reached, leaves nothing behind — no Gatekeeper, the
 * card still open, the secret still usable. A landing refused after the credential was stored, or a
 * store whose answer was lost (it may have stored it: `gateCallChangedNothing`), withdraws it from
 * the gate (`deleteConnectedAccount`), still holding the lock, and says if it could not. A landing
 * whose commit failed after the transaction went through is a connection made: nothing is
 * withdrawn. Either way `connection.not_created` records the attempt; a landing records
 * `gatekeeper.self_connected`. The credential lives only in this call's memory: the `credentials`
 * and `connectionSecret` params never reach `audit_records` (`packages/shared/src/capabilities.ts`'s
 * `create_connection.redactedParamKeys`, applied generically by `dispatch.ts`), and neither the
 * result, an audit row nor a log line repeats it.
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

/** Upper bound on the `manifestSource` OpenAPI-document fetch. It runs with no transaction open,
 *  but while the call holds its secret's lock (`completeConnection`), so an unresponsive manifest
 *  URL must not hold it indefinitely. Same order of magnitude as `HttpGatekeeperClient`'s own
 *  per-call timeout, which already bounds the other network calls in this handler. */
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
  /** Legacy 1074 site 10: the wire code the caller gets for an error (`interfaces/http`'s
   *  `mapCapabilityError`, which application code may not import) — what `connection.not_created`
   *  and its log line record, never an error's message. Without it, `internal_error`. */
  readonly refusalCodeOf?: (err: unknown) => string;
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
export async function assertConnectorAllowsSelfConnection(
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
export async function auditTrialSelfConnect(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  record: {
    readonly capability: 'request_connection' | 'create_connection' | 'reattach_gatekeeper';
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
// create_connection ("complete_connection") — the checks (the call's transaction), then, once it
// has committed and holding the secret's lock: manifest resolution (network), credential POST
// (network), the landing (DB), and the withdrawal if the landing is refused (this file's module
// doc comment, "Credential ordering").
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
      // Bounded: this runs while the call holds its secret's lock (see the module doc comment on
      // ordering), so an unresponsive manifest URL must not hold it indefinitely.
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

/** Legacy 1074 site 10: the audit row of a landed self connection — whose credential slot it uses
 *  (`accountOf`, a `connected_account` connection's only) and the card it completed. The call's
 *  own row commits before the Gatekeeper exists, so this is the row that names it. */
export const GATEKEEPER_SELF_CONNECTED_AUDIT_ACTION = 'gatekeeper.self_connected';

/** Legacy 1074 site 10: the audit row of a `create_connection` that got past its checks and then did
 *  not connect — at which stage, with which code, and, once the credential was (`credentialStored:
 *  true`) or may have been (`'unknown'`: the gate's answer to the store was lost) stored on the
 *  gate, whether it was withdrawn again (`credentialRemoved`). */
export const CONNECTION_NOT_CREATED_AUDIT_ACTION = 'connection.not_created';

/** Where a connection that did not land stopped — `connection.not_created`'s `stage`. */
type ConnectionStage = 'secret' | 'manifest' | 'credential' | 'landing';

/** What `create_connection` checked in the call's transaction and carries past its commit. The
 *  credential is only ever here, in memory. */
interface ConnectionAttempt {
  readonly workspaceId: string;
  readonly principalId: string;
  readonly params: CreateConnectionParams;
  readonly credentialKind: GateCredentialMode;
  readonly salt: string;
  /** Whose credential slot on the gate — `connected_account` only. */
  readonly accountOf: string | undefined;
}

/** How far a connection got — read by the withdrawal and the `connection.not_created` row. */
interface ConnectionProgress {
  stage: ConnectionStage;
  /** Whether the credential is on the gate: `'unknown'` when the store failed in a way that may
   *  have stored it (`gateCallChangedNothing`) — withdrawn as a stored one is. */
  stored: boolean | 'unknown';
  credentialRemoved?: boolean;
}

/** What a landing returns — the call's result. */
interface LandedConnection {
  readonly gatekeeperId: string;
  readonly importedOperationNames: string[];
  readonly skippedOperationNames: string[];
  readonly connectionRequestId: string | null;
}

/** What the owner is told, after the original refusal, when the credential stays on the gate. */
const CREDENTIAL_LEFT_ON_GATE =
  ' — the credential was stored on the gate and could not be withdrawn; connecting again with the same secret overwrites it, or clear it on the gate';
/** The same, when the gate's answer to the store was lost. */
const CREDENTIAL_MAY_BE_LEFT_ON_GATE =
  ' — the gate may have stored the credential, and it could not be withdrawn; connecting again with the same secret overwrites it, or clear it on the gate';

/** The refusals whose credential may still be on the gate (UX review of #1769), and which way —
 *  said in the refusal's structure as well as its message, for a client that shows its own text by
 *  code ({@link credentialLeftOnGateOf}; `mapCapabilityError` puts it in `details`). */
const credentialsLeftOnGate = new WeakMap<Error, CredentialLeftOnGate>();

/** Marks `err` as a refusal whose credential may still be on the gate. */
export function markCredentialLeftOnGate(err: Error, left: CredentialLeftOnGate): void {
  credentialsLeftOnGate.set(err, left);
}

/** Whether `err` is a `create_connection` refusal whose credential may still be on the gate, and
 *  which way: `stored`, or `possibly_stored` (the gate's answer to the store was lost). */
export function credentialLeftOnGateOf(err: unknown): CredentialLeftOnGate | undefined {
  return err instanceof Error ? credentialsLeftOnGate.get(err) : undefined;
}

/** The session lock a connection holds from its first call to the gate to its landing or
 *  withdrawal — one per secret (legacy 711: one call at a time sends a secret out; only a repeat of
 *  this call wants it, so it is no lock another session waits on, docs/kernel-transactions.md §1). */
function connectionSecretLockKey(workspaceId: string, salt: string): string {
  return `create_connection:${workspaceId}:${salt}`;
}

/** The closed-set code a failure is recorded under — a gate's own `code` (already held to
 *  `GATE_ERROR_CODE`), else the wire code the caller gets; never an error's message, which can
 *  carry a gate's text or an address. */
function failureCodeOf(current: ConnectionHandlerDeps, err: unknown): string {
  if (err instanceof GatekeeperClientError) return err.code;
  try {
    return current.refusalCodeOf?.(err) ?? 'internal_error';
  } catch {
    return 'internal_error';
  }
}

/** R-27: both owner-supplied URLs, before any fetch of either. */
async function guardOwnerAddresses(
  current: ConnectionHandlerDeps,
  params: CreateConnectionParams,
): Promise<void> {
  const guard = outboundTargetGuard(current);
  await guard(params.endpoint, 'endpoint');
  if (usesManifestSource(params)) await guard(params.manifestSource, 'manifestSource');
}

/**
 * `create_connection` — owner, human channel. Checks only, in the call's own transaction; the
 * connection itself is made once that has committed (`completeConnection`, this file's module doc
 * comment, "Credential ordering").
 */
export const createConnectionHandler: CapabilityHandler = async (
  client,
  workspaceId,
  rawParams,
  ctx,
) => {
  const params = rawParams as CreateConnectionParams;
  const current = requireDeps();
  const principalId = ctx?.principalId ?? (await currentPrincipalId(client));
  // R-40 (D-19): first — whether this workspace may self-connect this kind at all (S11 AA5a-1: or
  // the trial workspace exception, for a platform administrator completing it now). Checked again
  // at the landing.
  await assertConnectorAllowsSelfConnection(client, workspaceId, params.kind, principalId);
  // Legacy 186: before the endpoint or the manifest source is checked, fetched, echoed in an error
  // or stored.
  assertConnectionParamsCarryNoCredentials('create_connection', {
    target: params.target,
    endpoint: params.endpoint,
    manifestSource: params.manifestSource,
  });

  const credentialKind: GateCredentialMode =
    params.credentialKind ?? (params.credentials !== undefined ? 'connected_account' : 'shared');
  if (credentialKind === 'connected_account' && params.credentials === undefined) {
    throw new ConnectionCredentialRequiredError();
  }

  // Before the manifest resolution: that is the first call the kernel would make *to* the endpoint
  // (`describeOperations`), and the whole point is never to make it.
  await assertEndpointIsNotAPlatformGate(client, params.endpoint);
  // P0b: one Gatekeeper per address — an address this workspace already connected re-syncs or
  // rotates its secret instead (the landing decides again, under its lock).
  await assertEndpointFreeForSelfConnection(client, workspaceId, params.endpoint);

  // R-01: the gate's own secret, verified before anything is sent to it.
  if (params.connectionSecret === undefined || params.connectionSecret.trim() === '') {
    throw new ConnectionSecretInvalidError(true);
  }
  const salt = current.connectionSecrets.saltOf(workspaceId, params.connectionSecret);
  if (salt === null) throw new ConnectionSecretInvalidError(false);
  await assertConnectionSecretUnused(client, workspaceId, salt);
  await assertConnectionSecretNeverProposed(client, workspaceId, salt);
  // Legacy 711: and fresh — issued by mint_connection_secret, unused, within 24 hours. Only read
  // here: the landing consumes it, so a connection that does not land leaves it usable.
  await assertConnectionSecretIssuable(client, workspaceId, salt, 'create_connection');

  // The card, as it stands: whether it can still be completed, and whose it is — the credential's
  // slot when the call names none. The landing claims it again, under its lock.
  const card =
    params.connectionRequestId !== undefined
      ? await checkConnectionRequestCompletable(client, workspaceId, params.connectionRequestId)
      : null;

  // R-27: refused before the call commits; checked again next to the fetches.
  await guardOwnerAddresses(current, params);

  const attempt: ConnectionAttempt = {
    workspaceId,
    principalId,
    params,
    credentialKind,
    salt,
    accountOf:
      credentialKind === 'connected_account'
        ? (params.onBehalfOf ?? card?.requestedBy ?? principalId)
        : undefined,
  };
  return {
    result: null,
    afterCommit: (pool) => completeConnection(pool, current, attempt),
  };
};

/**
 * Makes the connection `createConnectionHandler` checked, holding its secret's session lock: a
 * second call presenting the same secret meanwhile is refused at once (409
 * `connection_secret_in_use`), and the lock is held until the landing or the withdrawal is done.
 * Anything that stops it is recorded (`connection.not_created`) and thrown as it was.
 */
async function completeConnection(
  pool: PoolLike,
  current: ConnectionHandlerDeps,
  attempt: ConnectionAttempt,
): Promise<unknown> {
  const progress: ConnectionProgress = { stage: 'secret', stored: false };
  try {
    const locked = await trySessionAdvisoryLock(
      pool,
      connectionSecretLockKey(attempt.workspaceId, attempt.salt),
      () => connectHoldingSecret(pool, current, attempt, progress),
    );
    if (!locked.held) {
      throw new ConnectionSecretInUseError(
        'create_connection: another connection is using this connectionSecret right now — wait for it to finish; if it does not connect, try again with the same secret',
      );
    }
    return locked.value;
  } catch (err) {
    // After the withdrawal (still under the lock, in `connectHoldingSecret`), so the row says
    // whether it worked; a row that cannot be written never replaces the refusal.
    await recordConnectionNotCreated(pool, current, attempt, progress, err);
    if (progress.credentialRemoved === false && err instanceof Error) {
      const left = progress.stored === 'unknown' ? 'possibly_stored' : 'stored';
      err.message +=
        left === 'possibly_stored' ? CREDENTIAL_MAY_BE_LEFT_ON_GATE : CREDENTIAL_LEFT_ON_GATE;
      markCredentialLeftOnGate(err, left);
    }
    throw err;
  }
}

async function connectHoldingSecret(
  pool: PoolLike,
  current: ConnectionHandlerDeps,
  attempt: ConnectionAttempt,
  progress: ConnectionProgress,
): Promise<unknown> {
  const { workspaceId, principalId, params, salt } = attempt;
  const gate: GateTarget = {
    endpoint: params.endpoint,
    credential: { kind: 'connection', workspaceId, salt },
  };
  const scope = { workspaceId, principalId };
  try {
    // Legacy 711: still unused and fresh now that this call alone holds the secret — a rotation or
    // a proposal may have bound it since the call's transaction read it.
    await withWorkspace(pool, scope, (client) =>
      assertConnectionSecretIssuable(client, workspaceId, salt, 'create_connection'),
    );

    progress.stage = 'manifest';
    await guardOwnerAddresses(current, params);
    const operations = await resolveManifestOperations(
      params,
      gate,
      current.gatekeeperClient,
      current.fetchImpl ?? fetch,
    );

    if (attempt.accountOf !== undefined) {
      progress.stage = 'credential';
      try {
        await current.gatekeeperClient.storeConnectedAccount(gate, {
          onBehalfOf: attempt.accountOf,
          credential: params.credentials as Record<string, unknown>,
        });
      } catch (err) {
        // A refusal, or a store that never reached the gate, leaves nothing: nothing has landed and
        // the secret is still usable. Any other failure (a timeout, a connection lost once the
        // request may have been written, an answer the client could not read) may have stored it,
        // so it is withdrawn as a stored one is — a gate's delete of an empty slot changes nothing.
        if (!gateCallChangedNothing(err)) progress.stored = 'unknown';
        throw err;
      }
      progress.stored = true;
    }

    progress.stage = 'landing';
    const landing: { result?: LandedConnection } = {};
    try {
      return await withWorkspace(pool, scope, async (client) => {
        landing.result = await landSelfConnection(client, attempt, operations);
        return landing.result;
      });
    } catch (err) {
      // The landing ran to its end and then failed — at `COMMIT`, which may have gone through all
      // the same (a connection lost at that moment). If its Gatekeeper is there, the connection
      // was made: it keeps its credential, and nothing is recorded as not created.
      if (
        landing.result !== undefined &&
        (await landedAfterAll(pool, attempt, landing.result.gatekeeperId))
      ) {
        return landing.result;
      }
      throw err;
    }
  } catch (err) {
    if (progress.stored !== false) {
      // Withdrawn before the lock goes, so a retry with this secret cannot store first and then
      // lose its credential to this withdrawal. The gate keeps one credential per person
      // (`onBehalfOf`), so this removes the slot, whoever filled it — safe because a self-connected
      // gate accepts one secret: another connection landing at this address in the meantime used
      // this same salt, and this lock keeps every such connection out.
      progress.credentialRemoved = await withdrawCredential(current, gate, attempt, progress, err);
    }
    throw err;
  }
}

/** The landing, in one transaction: what may have changed since the call's checks is checked
 *  again, the secret is consumed (legacy 711: of two connections presenting it, one gets past
 *  this), and the Gatekeeper lands (P0b — registers it, imports the manifest as drafts (I17),
 *  records the self connection, completes the card, emits `ConnectionCreated`). */
async function landSelfConnection(
  client: PoolClient,
  attempt: ConnectionAttempt,
  operations: readonly Operation[],
): Promise<LandedConnection> {
  const { workspaceId, principalId, params, salt } = attempt;
  const allowance = await assertConnectorAllowsSelfConnection(
    client,
    workspaceId,
    params.kind,
    principalId,
  );
  await assertEndpointIsNotAPlatformGate(client, params.endpoint);
  await assertConnectionSecretUnused(client, workspaceId, salt);
  await assertConnectionSecretNeverProposed(client, workspaceId, salt);
  await consumeIssuedConnectionSecret(client, workspaceId, salt, 'create_connection');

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
  if (allowance.trialException) {
    await auditTrialSelfConnect(client, workspaceId, principalId, {
      capability: 'create_connection',
      kind: params.kind,
      connectorMode: allowance.trialException.connectorMode,
      resourceType: 'gatekeeper',
      resourceId: completion.gatekeeperId,
    });
  }
  const connectionRequestId = completion.connectionRequest?.id ?? null;
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: principalId,
    action: GATEKEEPER_SELF_CONNECTED_AUDIT_ACTION,
    resourceType: 'gatekeeper',
    resourceId: completion.gatekeeperId,
    payload: {
      connector: params.kind,
      credentialKind: attempt.credentialKind,
      ...(attempt.accountOf !== undefined ? { accountOf: attempt.accountOf } : {}),
      connectionRequestId,
    },
  });

  return {
    gatekeeperId: completion.gatekeeperId,
    importedOperationNames: [...completion.importedOperationNames],
    skippedOperationNames: [...completion.skippedOperationNames],
    connectionRequestId,
  };
}

/** Whether the Gatekeeper a landing created is there after all, read on another connection: the
 *  secret's salt names the one Gatekeeper that holds it (legacy 711). A read that fails cannot
 *  tell, and the connection is taken as not made. */
async function landedAfterAll(
  pool: PoolLike,
  attempt: ConnectionAttempt,
  gatekeeperId: string,
): Promise<boolean> {
  const { workspaceId, principalId, salt } = attempt;
  try {
    const holder = await withWorkspace(pool, { workspaceId, principalId }, (client) =>
      findGatekeeperIdByConnectionSecretSalt(client, workspaceId, salt),
    );
    return holder === gatekeeperId;
  } catch {
    return false;
  }
}

/** Takes the credential just stored back off the gate; whether that worked. Best effort: a failure
 *  is logged — the workspace, the stage, the closed-set codes; never the error, the address or the
 *  gate's words (a gate can echo a credential back) — and the caller says so. */
async function withdrawCredential(
  current: ConnectionHandlerDeps,
  gate: GateTarget,
  attempt: ConnectionAttempt,
  progress: ConnectionProgress,
  cause: unknown,
): Promise<boolean> {
  try {
    await current.gatekeeperClient.deleteConnectedAccount(gate, attempt.accountOf as string);
    return true;
  } catch (err) {
    const correlationId = currentCorrelationId();
    console.warn(
      JSON.stringify({
        event: 'create_connection.credential_not_withdrawn',
        workspaceId: attempt.workspaceId,
        ...(correlationId !== undefined ? { correlationId } : {}),
        stage: progress.stage,
        code: failureCodeOf(current, cause),
        withdrawCode: failureCodeOf(current, err),
      }),
    );
    return false;
  }
}

/** `connection.not_created`, in its own transaction. Its resource is the card, when there is one;
 *  the call's own row carries the redacted params. A row that cannot be written is logged, never
 *  thrown. */
async function recordConnectionNotCreated(
  pool: PoolLike,
  current: ConnectionHandlerDeps,
  attempt: ConnectionAttempt,
  progress: ConnectionProgress,
  err: unknown,
): Promise<void> {
  const { workspaceId, principalId, params } = attempt;
  const code = failureCodeOf(current, err);
  try {
    await withWorkspace(pool, { workspaceId, principalId }, (client) =>
      writeAudit(client, {
        workspaceId,
        actorPrincipalId: principalId,
        action: CONNECTION_NOT_CREATED_AUDIT_ACTION,
        ...(params.connectionRequestId !== undefined
          ? { resourceType: 'connection_request', resourceId: params.connectionRequestId }
          : {}),
        payload: {
          connector: params.kind,
          credentialKind: attempt.credentialKind,
          stage: progress.stage,
          code,
          ...(attempt.accountOf !== undefined ? { accountOf: attempt.accountOf } : {}),
          ...(progress.stored !== false
            ? {
                credentialStored: progress.stored,
                credentialRemoved: progress.credentialRemoved === true,
              }
            : {}),
        },
      }),
    );
  } catch (auditErr) {
    const correlationId = currentCorrelationId();
    console.warn(
      JSON.stringify({
        event: 'create_connection.not_created_unrecorded',
        workspaceId,
        ...(correlationId !== undefined ? { correlationId } : {}),
        stage: progress.stage,
        code,
        auditCode: failureCodeOf(current, auditErr),
      }),
    );
  }
}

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
