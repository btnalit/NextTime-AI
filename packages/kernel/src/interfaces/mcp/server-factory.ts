import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { HandleClaims } from '@nexttime/shared';
import type { PoolLike } from '../../adapters/db/pool.js';
import { GatekeeperClientError } from '../../adapters/gatekeeper-client/index.js';
import {
  AdminProposalCredentialError,
  AdminProposalInvalidError,
  AdminProposalNotFoundError,
  AdminProposalNotOpenError,
  AdminProposalQuotaExceededError,
  AdminProposalRoleMismatchError,
  AdminProposalTargetNotChosenError,
  AdminProposalTargetRejectedRepeatedlyError,
  AdminProposalTargetUnavailableError,
} from '../../application/change-plan/index.js';
import {
  CapabilityNotFoundError,
  CapabilityNotImplementedError,
  DecisionReferenceError,
  ForbiddenError,
  InvalidCapabilityParamsError,
  UnknownOperationError,
  UnstorableTextError,
  dispatchCapability,
} from '../../application/gateway/index.js';
import { HandleRevoked } from '../../governance/capability/index.js';
import { ConnectionParamsCarryCredentialsError } from '../../governance/connections/index.js';
import {
  OperationDefinitionUnreadableError,
  OperationNameInvalidError,
} from '../../governance/gatekeepers/index.js';
import { ObserveParamsCarryCredentialsError } from '../../governance/redaction/index.js';
import type { McpToolCatalog } from './tool-projection.js';

/**
 * interfaces/mcp/server-factory: builds one MCP `Server` instance (the low-level SDK class — see
 * this module's own reasoning below for why, not `McpServer`) wired to `dispatchCapability` for a
 * single already-authenticated Handle's `claims` and pre-built tool catalog. Split out of
 * `index.ts` (which owns the Fastify/HTTP transport wiring) so this MCP-protocol-level piece is
 * independently testable against the SDK's own `InMemoryTransport` — no Fastify, no real HTTP
 * listener, no database (`server-factory.test.ts`), which matters on a host with no local
 * Postgres: the DB-gated `index.test.ts` end-to-end suite proves the HTTP/auth wiring for real
 * once a Postgres is available (CI), while this file's own tests prove the JSON-RPC/tool-catalog
 * wiring on every run, everywhere.
 *
 * **Why the low-level `Server` class, not `McpServer`:** `McpServer.registerTool`'s `inputSchema`
 * wants a Zod raw shape (`Record<string, ZodTypeAny>`) or a `AnySchema`, not an arbitrary JSON
 * Schema object — but this module's tools are a heterogeneous mix (capability `paramsSchema`
 * Zod objects converted via `toJsonSchema` (@nexttime/shared), hand-authored reference-tool-alias JSON Schemas,
 * and a Gatekeeper Operation's own already-JSON-Schema `params_schema`, `tool-projection.ts`).
 * Normalizing all three into one JSON-Schema shape and implementing `tools/list`/`tools/call`
 * directly (`ListToolsRequestSchema`/`CallToolRequestSchema`) is the same approach
 * `platform-extension`'s pi tool registration already takes for its own heterogeneous tool
 * sources — this is exactly the "advanced use case" the `Server` class's own doc comment
 * (`@deprecated Use McpServer instead for the high-level API. Only use Server for advanced use
 * cases.`) describes, not an accidental use of a deprecated API.
 */

const MCP_SERVER_NAME = 'nexttime-kernel';
const MCP_SERVER_VERSION = '0.1.0';

/** Maps a `dispatchCapability` failure to an MCP `CallToolResult` with `isError:true` — the tool-
 *  call equivalent of `interfaces/http/capability-route.ts`'s `mapCapabilityError`, but far
 *  shorter: a tool result only needs a readable message for the calling agent, not a wire-stable
 *  HTTP status/code pair (nothing parses `tools/call` error text programmatically the way an HTTP
 *  client branches on `error.code`). The four capability-dispatch error classes, and a refused
 *  observe's literal-credential params, get a short, stable prefix; every other error (an
 *  unmapped domain error from inside a handler — e.g. a Fact-not-found) falls through to its own
 *  `.message`, which is already a readable sentence in this codebase's conventions (every thrown
 *  error here is authored for a human to read, not a machine to parse). */
export function mapCapabilityErrorToToolResult(err: unknown): CallToolResult {
  let message: string;
  if (err instanceof CapabilityNotFoundError) message = `not_found: ${err.message}`;
  else if (err instanceof InvalidCapabilityParamsError || err instanceof AdminProposalInvalidError)
    message = `invalid_params: ${err.message}`;
  else if (err instanceof CapabilityNotImplementedError)
    message = `not_implemented: ${err.message}`;
  else if (err instanceof ForbiddenError) message = `forbidden: ${err.message}`;
  // #1746 review: the Handle this call was made with was revoked while it ran — the code `/mcp`
  // answers a Handle revoked before the call with (401 `unauthorized`).
  else if (err instanceof HandleRevoked) message = `unauthorized: ${err.message}`;
  // Legacy 175: an observe tool's params carrying a literal credential — the message says what to
  // do instead; the code tells it apart from a schema mistake.
  // Legacy 232: `request_action` naming nothing the gate runs — the message says what to call.
  // Legacy 320: params holding U+0000 — the message says where.
  else if (
    err instanceof ObserveParamsCarryCredentialsError ||
    err instanceof ConnectionParamsCarryCredentialsError ||
    err instanceof UnknownOperationError ||
    err instanceof OperationNameInvalidError ||
    // Legacy 220: no approved definition to hold the gate to — publish a corrected revision.
    err instanceof OperationDefinitionUnreadableError ||
    err instanceof UnstorableTextError ||
    // Legacy 308 / 783: `record_decision` relating Facts or a Task, or `report_turn` naming
    // Decisions, that are not there — the message lists them.
    err instanceof DecisionReferenceError ||
    // S11 AA3b-1: an admin proposal, refused or not found — the code says whether to
    // ask its administrator for another target, leave a value out, wait for the next day, or stop.
    err instanceof AdminProposalTargetNotChosenError ||
    err instanceof AdminProposalTargetUnavailableError ||
    err instanceof AdminProposalCredentialError ||
    err instanceof AdminProposalQuotaExceededError ||
    err instanceof AdminProposalTargetRejectedRepeatedlyError ||
    err instanceof AdminProposalRoleMismatchError ||
    err instanceof AdminProposalNotFoundError ||
    err instanceof AdminProposalNotOpenError
  )
    message = `${err.code}: ${err.message}`;
  // A gate's own answer (`operation_refused`, `invalid_params`, …): its code tells a refusal the
  // agent should not retry from an upstream failure.
  else if (err instanceof GatekeeperClientError) message = `${err.code}: ${err.message}`;
  else message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Builds one MCP `Server` for `claims`/`catalog` — never connected to a transport by this
 *  function; the caller (`index.ts`'s per-request handler, or a test's `InMemoryTransport`) owns
 *  `server.connect(transport)` and `server.close()`. */
export function buildMcpServer(
  pool: PoolLike,
  claims: HandleClaims,
  catalog: McpToolCatalog,
): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: catalog.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const toolName = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const resolved = catalog.resolve(toolName, args);
    if (!resolved) {
      return { content: [{ type: 'text', text: `unknown tool "${toolName}"` }], isError: true };
    }
    try {
      const result = await dispatchCapability(
        { pool },
        { channel: 'handle', claims },
        resolved.capability,
        resolved.params,
      );
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return mapCapabilityErrorToToolResult(err);
    }
  });

  return server;
}
