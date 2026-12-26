import { fileURLToPath } from 'node:url';
import {
  CORRELATION_ID_HEADER,
  HANDLE_BINDINGS_FILE_ENV,
  type HandleBindingFileError,
  IllegalTransition,
  attachmentParseReadTimeoutMs,
  attachmentParseTimeoutMs,
  createHandleBindingReader,
  internalAuthorizationHeader,
  resolveCorrelationId,
} from '@nexttime/shared';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { CryptoKey } from 'jose';
import type { Pool } from 'pg';
import {
  type AttachmentParseAttempt,
  type AttachmentParserPort,
  createAttachmentParserClient,
} from './adapters/attachment-parser/index.js';
import {
  createKernelPool,
  logCheckedOutClientErrorToStderr,
  logIdleClientErrorToStderr,
  withWorkspace,
} from './adapters/db/pool.js';
import type { PoolLike } from './adapters/db/pool.js';
import {
  HttpGatekeeperClient,
  createGateConnectionSecrets,
  loadGateToken,
} from './adapters/gatekeeper-client/index.js';
import { TaskSupervisorClient } from './adapters/supervisor-client/index.js';
import type { TaskSupervisorClientPort } from './adapters/supervisor-client/index.js';
import { adminAgentEnabled } from './application/admin-agent/index.js';
import {
  type ProcessingCandidate,
  attachmentPromptFor,
  createAttachmentProcessor,
  expireAttachmentsOnce,
  processingErrorLogEntry,
  setAttachmentProcessor,
  unsetAttachmentProcessor,
} from './application/attachment/index.js';
import { adminProposalRejectionBreaker } from './application/change-plan/index.js';
import {
  chatMessageText,
  createChatEventSink,
  createTurnQueue,
  interruptStaleRunningTurns,
  isTurnOnStart,
} from './application/chat/index.js';
import { runEvalTrialTick } from './application/eval/index.js';
import { markLostGateInstances } from './application/gates/index.js';
import { setAgentRuntimeForHandlers } from './application/gateway/handlers.js';
import {
  createAdminWithTransaction,
  createGatekeeperActionExecutor,
  reapStaleExecutingActionRequests,
  registerActionRequestDrainConsumer,
  registerGatekeeperAddressChangedConsumer,
  renderCallRefusalMetrics,
  runWithCorrelationId,
  setAfterCommitErrorOf,
  setConnectionHandlerDeps,
  setRequestActionDeps,
} from './application/gateway/index.js';
import type { GatekeeperActionExecutorDeps } from './application/gateway/index.js';
import { readModelCatalogIds } from './application/gateway/models-catalog-handler.js';
import { setInvariantMetricsForHandlers } from './application/gateway/platform-state-handlers.js';
import {
  type AcceptanceCheckOptions,
  DEFAULT_ACCEPTANCE_CHECK_INTERVAL_MS,
  DEFAULT_GOAL_ADVANCER_INTERVAL_MS,
  DEFAULT_GOAL_FILES_KEEP_INTERVAL_MS,
  DEFAULT_GOAL_RECONCILE_INTERVAL_MS,
  DEFAULT_RECONCILE_CHECK_INTERVAL_MS,
  type GoalAdvancerOptions,
  type GoalCleanupCursor,
  type GoalFilesKeepTickResult,
  type ReconcileCheckOptions,
  markReconcileDue,
  maxProposedGoalsPerRequester,
  registerGoalWakeConsumer,
  runAbsenceBaselineTick,
  runAcceptanceCheckTick,
  runCheckBaselineTick,
  runGoalAdvancerTick,
  runGoalFilesKeepTick,
  runReconcileCheckTick,
  sweepGoalCancelCleanup,
} from './application/goal/index.js';
import type {
  AgentRuntime,
  FakeAdminProposeOutcome,
  FakeDelegateOutcome,
  FakeProposeOutcome,
  IsTurnRunning,
  ResolveTurnPrompt,
  StartTurnInput,
} from './application/host-bridge/index.js';
import {
  AgentHostRuntime,
  FakeAgentRuntime,
  logOutboxError,
  registerTurnStartedConsumer,
} from './application/host-bridge/index.js';
import { ensureInitialAdmin } from './application/identity/index.js';
import { registerLinkageConsumers } from './application/linkage/index.js';
import { OutboxDispatcher } from './application/outbox/index.js';
import { isEntryContainerRolling } from './application/platform/entry-container-rolling.js';
import { ensureDefaultWorkspace, syncPlatformOntologies } from './application/platform/index.js';
import { checkDefaultModules } from './application/platform/modules.js';
import {
  configureTaskRuntime,
  registerActionRequestRoutingConsumer,
  registerTaskHandoffConsumer,
  runTaskReaper,
} from './application/task/index.js';
import {
  DEFAULT_TRIGGER_TIMER_INTERVAL_MS,
  registerTriggerGoalConsumer,
  runTriggerTick,
} from './application/trigger/index.js';
import { DEFAULT_DRAFT_EXPIRY_DAYS, expireDraftsOnce } from './application/worker/index.js';
import {
  createFakeAdminProposeHandler,
  createFakeAdminProposePackHandler,
} from './fake-admin-propose.js';
import { FakeTaskSupervisorClient, createFakeDelegateHandler } from './fake-invoke-worker.js';
import { createFakeTriggerProposeHandler } from './fake-trigger-propose.js';
import {
  ApprovalDrainer,
  expireOverduePendingApprovals,
  listDistinctExecutableGatekeepers,
} from './governance/approval/index.js';
import type { HandleKeyPair } from './governance/capability/index.js';
import { loadHandleKeyPair } from './governance/capability/index.js';
import { SYSTEM_ACTOR_PLACEHOLDER } from './governance/gatekeepers/index.js';
import { AccessLogController, accessLogOptions } from './interfaces/http/access-log.js';
import { mapCapabilityError } from './interfaces/http/capability-route.js';
import type { CapabilityRouteDeps } from './interfaces/http/index.js';
import {
  type ExplorerRouteDeps,
  registerAttachmentHttpRoutes,
  registerAuthHttpRoutes,
  registerCapabilityRoutes,
  registerExplorerHttpRoutes,
} from './interfaces/http/index.js';
import type { InternalRoutesDeps } from './interfaces/http/internal/index.js';
import { registerInternalRoutes } from './interfaces/http/internal/index.js';
import type { InternalPlaneAuthConfig } from './interfaces/internal-auth/index.js';
import {
  loadInternalToken,
  loadSupervisorToken,
  registerInternalPlaneGuard,
} from './interfaces/internal-auth/index.js';
import { registerMcpRoute } from './interfaces/mcp/index.js';
import type { SourceBinding } from './interfaces/source-binding/index.js';
import {
  createFileHandleBindingReader,
  createSourceBinding,
  registerSourceBindingSelfRoute,
  registerWorkersPlaneGuard,
} from './interfaces/source-binding/index.js';
import {
  registerAgentHostWsRoute,
  registerWsRoute,
  setAgentHostRuntimeForWsRoute,
} from './interfaces/ws/index.js';
import type { InvariantCheckResult, InvariantMetricsSnapshot } from './substrate/audit/index.js';
import {
  SYSTEM_ACTING_CONTEXT,
  renderInvariantMetricsPrometheus,
  runInvariantChecks,
  runWithStandingActingContext,
} from './substrate/audit/index.js';
import {
  guardExternalPort,
  setExternalCallWarningSink,
} from './substrate/tx-external-call/index.js';

/**
 * The one canonical construction of "a `GatekeeperClient` + the admin-mode `ActionExecutor` over
 * it" (S2.4 coordinator review — "the single shared executor path"): both `createServer()` and
 * `createBackgroundServices` use it to build their own `ApprovalDrainer` — `createServer()` wires
 * its instance into `request_action`'s phase-2 continuation (`setRequestActionDeps`, P2-2 fix:
 * inline execution now routes through the drainer's per-Gatekeeper ordering rather than calling
 * `ActionExecutor` directly), `createBackgroundServices` wires its own into the outbox
 * consumer + periodic tick trigger paths. Two separate `ActionExecutor`/`ApprovalDrainer` instances
 * (one per caller) are behaviorally identical — neither type has meaningful internal state beyond
 * what `gatekeeperClient`/`withTransaction` already determine. `ApprovalDrainer`'s own in-memory
 * single-flight set only saves a redundant drain within one instance; per-Gatekeeper serial order
 * across all of them is a guarantee (R-50, maintainer decision D-10) enforced in the database — an
 * `executing` row is a barrier every drainer stops at, and the row lock + conditional UPDATE in
 * `start_execution` lets exactly one of them start any row. So this is about having exactly one
 * definition of *how* to build the pieces, not about sharing a single JS object across the
 * sync/async construction split below
 * (`createServer` has no async dependency and can build its own before the port opens;
 * `createBackgroundServices` is built later, once `AgentRuntime`'s own async bootstrap finishes).
 */
interface GatekeeperExecutionDeps extends GatekeeperActionExecutorDeps {
  readonly actionExecutor: ReturnType<typeof createGatekeeperActionExecutor>;
}

function buildGatekeeperExecutionDeps(pool: PoolLike): GatekeeperExecutionDeps {
  // Legacy 1074: every use of the composition root's clients is checked (substrate/tx-external-call).
  const gatekeeperClient = guardExternalPort(new HttpGatekeeperClient(), 'gatekeeper');
  const withTransaction = createAdminWithTransaction(pool);
  const actionExecutor = createGatekeeperActionExecutor({ gatekeeperClient, withTransaction });
  return { gatekeeperClient, withTransaction, actionExecutor };
}

/**
 * Builds the kernel's Fastify instance. This is the composition root (design doc §7.1, §7.10):
 * it is the one place allowed to import across every layer (substrate/governance/application/
 * adapters/interfaces) — `createKernelPool()` (adapters) is built here and injected into
 * `interfaces/http`/`interfaces/ws` as `CapabilityRouteDeps`/`WsRouteDeps`, so neither
 * `interfaces` module itself ever imports adapters or substrate directly.
 *
 * S1.4 additions: `registerWsRoute` (the `/ws` chat WebSocket, design doc §9.4) is registered
 * here alongside the existing capability HTTP route. `createBackgroundServices`/`main()` below
 * wire the outbox dispatcher and the `AgentRuntime` — those are process-level, not per-request,
 * so they are deliberately *not* part of `createServer()` itself (a test that only needs the HTTP
 * surface, e.g. index.test.ts's existing `GET /api/health` check, must not accidentally start a
 * background poll loop against a pool that was never meant to be connected to).
 */
export function createServer(
  deps: KernelServerDeps,
  options: CreateServerOptions = {},
): FastifyInstance {
  // Leftover 87 (cross-service correlation id, `@nexttime/shared` correlation.ts): every request's
  // Fastify `request.id` *is* its correlation id — the caller's `x-correlation-id` when valid
  // (the platform extension sends its Turn id / inherited Worker id), otherwise a minted one — and
  // every request log line carries it as `correlationId` (the label replaces Fastify's `reqId`).
  //
  // Legacy 241: no custom `application/json` parser. Fastify's default refuses a malformed body
  // with the fixed FST_ERR_CTP_INVALID_JSON_BODY message and drops V8's own, which quotes a slice
  // of the input into the 4xx reply and log line (index.test.ts pins it).
  //
  // The access log keeps a URL's path and its query parameters' names, never their values
  // (interfaces/http/access-log.ts): the kernel's log is readable from inside the platform, and a
  // query carries free text — an upload's file name among it — before anything has checked it.
  const app = Fastify({
    logger: accessLogOptions(options.logger ?? false),
    genReqId: (req) => resolveCorrelationId(req.headers[CORRELATION_ID_HEADER]),
    logController: new AccessLogController({ requestIdLogLabel: 'correlationId' }),
  });
  // Echoed on every response so a caller (console, script, operator) can quote it.
  app.addHook('onRequest', (request, reply, done) => {
    reply.header(CORRELATION_ID_HEADER, request.id);
    done();
  });
  // The id becomes the call's async context (substrate/correlation) from `preHandler` on — after
  // body parsing, which can leave the request's own async context (same reason
  // @fastify/request-context re-enters there), so the handler and everything it awaits (audit
  // rows, gate and supervisor calls) see it. `done` runs inside the context: Fastify invokes the
  // route handler synchronously from it.
  app.addHook('preHandler', (request, _reply, done) => {
    runWithCorrelationId(request.id, done);
  });

  // S2.4: wired here (not createBackgroundServices) so `request_action` is servable as soon as
  // the port opens, not only once the async AgentRuntime bootstrap below finishes — building a
  // `GatekeeperClient` + admin-mode `ActionExecutor` needs nothing async, only `deps.pool`
  // (already in hand here). `createBackgroundServices` builds its own second `ApprovalDrainer`
  // instance (same construction, needed only once its own async bootstrap finishes) for the
  // outbox consumer + periodic tick trigger paths — this one is `request_action`'s own phase 2
  // (P2-2 fix: routing inline execution through the drainer, request-action-handler.ts's own doc
  // comment on `RequestActionHandlerDeps.drainer` has the full "two behaviorally-identical
  // instances" reasoning), which never waits on either of those.
  const { gatekeeperClient, actionExecutor, withTransaction } = buildGatekeeperExecutionDeps(
    deps.pool,
  );
  const requestActionDrainer = new ApprovalDrainer({ executor: actionExecutor, withTransaction });
  setRequestActionDeps({
    gatekeeperClient,
    drainer: requestActionDrainer,
    awaitDecisionTimeoutMs: options.requestActionAwaitDecisionTimeoutMs,
  });
  // S2.13: `create_connection`'s handler reuses the *same* `GatekeeperClient` instance
  // `request_action` uses — one HTTP client construction, same "single shared executor path"
  // reasoning `buildGatekeeperExecutionDeps`'s own doc comment gives for `ActionExecutor`.
  // R-01 (D-01): the connection-secret issuer holds the same `gate_token` the client reads; the
  // handlers never see either.
  setConnectionHandlerDeps({
    gatekeeperClient,
    connectionSecrets: createGateConnectionSecrets(loadGateToken(process.env)),
    // Legacy 1074 site 10: what a connection that did not land is recorded under — the caller's code.
    refusalCodeOf: (err) => mapCapabilityError(err).code,
  });
  // Legacy 1089: a call that fails after it committed is audited under what its caller is told.
  setAfterCommitErrorOf((err, capability) => {
    const mapped = mapCapabilityError(err, capability);
    return { code: mapped.code, status: mapped.status };
  });

  app.get('/api/health', async (_request, reply) => {
    if (options.isBackgroundReady && !options.isBackgroundReady()) {
      reply.code(503);
      return { status: 'starting' };
    }
    return { status: 'ok' };
  });

  // Internal-plane credential guard (interfaces/internal-auth): one root-level `onRequest` hook
  // that 401s every route whose pattern starts with `/internal/` — the HTTP routes below *and*
  // the `/internal/agent-host` WebSocket upgrade — unless `Authorization: Bearer <token>` is the
  // credential of a caller that route's allow-list admits (each derived from
  // `options.internalAuth.token`, the root; constant-time) and the TCP peer is outside
  // `options.internalAuth.workersSubnet`. Installed before the routes: its `onRoute` hook refuses
  // an `/internal/` route with no allow-list entry. With no `internalAuth` (tests that never
  // touch the internal plane) the guard is fail-closed, never open — `main()` always supplies one
  // and refuses to start without the root file (`loadInternalToken`).
  //
  // Agent containers (interfaces/source-binding): a peer on the `workers` network reaches only
  // `POST /api/cap/:name`, `GET /api/health` and `GET /api/source-binding`, and is authenticated by the Handle
  // worker-supervisor bound to its address — never by a credential it presents. First, so such a
  // peer gets the same 403 everywhere else, `/internal/*` included.
  registerWorkersPlaneGuard(app, options.sourceBinding);
  registerInternalPlaneGuard(app, options.internalAuth);

  registerCapabilityRoutes(app, { ...deps, sourceBinding: options.sourceBinding });
  // The entrypoint's "is my address bound to me" check (interfaces/source-binding).
  registerSourceBindingSelfRoute(app, options.sourceBinding);
  // S4.1: console login / first-run setup routes (interfaces/http/auth-routes.ts).
  registerAuthHttpRoutes(app, deps);
  // C-005 AT1: a person's files in their own Chat — the upload and the download of the original
  // (interfaces/http/attachment-route.ts). Same `deps` as the routes above.
  registerAttachmentHttpRoutes(app, deps);
  // S3.5 (docs/development-tasks.md §S3.5, design doc §9.5): the nine Explorer endpoints, same
  // `deps` (only `pool`/`loadHandlePublicKey` are used — `ExplorerRouteDeps` is structurally a
  // subset of `CapabilityRouteDeps`).
  registerExplorerHttpRoutes(app, deps);
  registerWsRoute(app, deps);
  // `/mcp` (S3.6, docs/development-tasks.md W2-B): streamable HTTP MCP gateway, Handle channel
  // only — see interfaces/mcp/index.ts's own module doc comment for the full auth/tool-projection
  // contract. `deps` (CapabilityRouteDeps: `{pool, loadHandlePublicKey?}`) is directly assignable
  // to `McpRouteDeps` with no adaptation, same as the two calls above.
  registerMcpRoute(app, deps);
  // `/internal/*` (S1.7): service-to-service routes for `llm-proxy` (usage reports, revocation
  // sync) and `egress-proxy` (egress observations), plus `GET /internal/metrics` (S3.8). The
  // kernel is dual-homed on `control` and `workers` and binds every interface, so these are
  // reachable from every agent container — the guard above is what actually closes them (see
  // interfaces/internal-auth's doc comment). `deps.renderMetrics` (optional — `MetricsRoutesDeps`)
  // is `main()`'s `InvariantMetricsStore.renderMetrics`, so `/internal/metrics` reports whatever
  // `createBackgroundServices`'s scheduler tick below most recently wrote into that same store;
  // omitted here (any test building `deps` without it), the route still exists but reports "no
  // metrics source wired" (metrics.ts's own default).
  app.register(async (instance) => {
    await registerInternalRoutes(instance, deps);
  });
  // `/internal/agent-host` (S1.5, second half): agent-host's event-bridge WebSocket — behind the
  // same guard as the `/internal/*` HTTP routes above (the upgrade is rejected before `hello`).
  // Registered unconditionally (independent of AGENT_RUNTIME) — see interfaces/ws/agent-host.ts's
  // own doc comment for why a connection is simply closed when no AgentHostRuntime has been
  // registered.
  registerAgentHostWsRoute(app);

  return app;
}

export interface KernelServerDeps
  extends CapabilityRouteDeps,
    ExplorerRouteDeps,
    InternalRoutesDeps {}

export interface CreateServerOptions {
  /** Fastify's own `logger` option — the structured per-call log (§12) is written regardless of
   *  this setting (interfaces/http/capability-route.ts uses `request.log`, a no-op sink when
   *  `logger` is `false`); this only controls Fastify's own request/response access log. Tests
   *  pass logger options with a `stream` to read those lines. */
  logger?: FastifyServerOptions['logger'];
  /** `request_action`'s `await_decision:true` poll timeout (default 25 s,
   *  request-action-handler.ts's own `DEFAULT_AWAIT_DECISION_TIMEOUT_MS`) — `main()` reads this
   *  from `REQUEST_ACTION_AWAIT_DECISION_TIMEOUT_MS`. */
  requestActionAwaitDecisionTimeoutMs?: number;
  /** Per-caller credential authentication for the internal plane (`/internal/*` + the agent-host
   *  WebSocket) — interfaces/internal-auth. `main()` builds it from the root in
   *  `NEXTTIME_INTERNAL_TOKEN_FILE` (`loadInternalToken`, default `/run/secrets/internal_token`)
   *  and `NEXTTIME_SUBNET_WORKERS`.
   *  Omitted → the internal plane is fail-closed (every request 401), never unauthenticated; a
   *  test that exercises an internal route must pass one. */
  internalAuth?: InternalPlaneAuthConfig;
  /** The `workers`-network source binding (interfaces/source-binding) — `main()` builds it from
   *  `NEXTTIME_SUBNET_WORKERS` and `HANDLE_BINDINGS_FILE`. Omitted → no route allow-list for the
   *  `workers` network and every request authenticated by its own credential (tests that never
   *  model an agent container). */
  sourceBinding?: SourceBinding;
  /**
   * Startup fail-fast followup (docs/development-tasks.md, "the health endpoint must not report
   * ok before background services are up"): `GET /api/health` calls this (when given) and reports
   * 503 `{status:'starting'}` instead of 200 `{status:'ok'}` while it returns `false`. `main()`
   * passes `() => backgroundReady`, flipped to `true` only once `background.start()` (the
   * stale-Turn recovery scan + the outbox dispatcher) actually succeeds — see
   * `startBackgroundServicesOrExit` below. Omitted (the default) → health always reports `ok`,
   * unchanged from before this option existed — `createServer()`'s own module doc comment already
   * establishes that a test exercising only the HTTP surface must not accidentally depend on
   * background services ever starting at all.
   */
  isBackgroundReady?: () => boolean;
}

// ---------------------------------------------------------------------------------------------
// Background services: the outbox dispatcher + AgentRuntime wiring (design doc §7.10 outbox;
// §7.1 host-bridge; docs/development-tasks.md S1.4 deliverable 5 "wires it in main() when
// AGENT_RUNTIME=fake (default until S1.5 lands — document)").
// ---------------------------------------------------------------------------------------------

/**
 * `AGENT_RUNTIME` values this kernel build knows how to construct: `"fake"` (`FakeAgentRuntime`,
 * S1.4 default) or `"agent-host"` (`AgentHostRuntime`, S1.5 second half — the real, pi-backed
 * runtime over agent-host's WebSocket bridge, design doc §7.1 host-bridge: "pi 是唯一计划的实现").
 * `resolveAgentRuntimeKind` below fails fast (before opening a DB pool or binding a port) on
 * anything else, rather than silently falling back, so a misconfigured deployment finds out
 * immediately instead of quietly running degraded.
 */
export type AgentRuntimeKind = 'fake' | 'agent-host';

export function resolveAgentRuntimeKind(env: NodeJS.ProcessEnv = process.env): AgentRuntimeKind {
  const raw = env.AGENT_RUNTIME ?? 'fake';
  if (raw !== 'fake' && raw !== 'agent-host') {
    throw new Error(
      `AGENT_RUNTIME="${raw}" is not a recognized kind — use "fake" or "agent-host". Unset AGENT_RUNTIME to default to "fake".`,
    );
  }
  return raw;
}

export interface BackgroundServices {
  readonly dispatcher: OutboxDispatcher;
  readonly runtime: AgentRuntime;
  /**
   * Runs the S1.4 deliverable-7 startup recovery scan (`interruptStaleRunningTurns` —
   * application/chat/recovery.ts, design doc §13 "内核重启：扫描 ... running Turn") and then starts
   * the outbox dispatcher's poll loop (design doc §13 "重启后重放未投递事件": the very first poll
   * after a kernel restart drains anything left undelivered by the previous process, same as every
   * later poll — there is no separate "replay" step). Recovery runs first so a client cannot
   * observe a Turn this process considers freshly `running` when it is actually a leftover from a
   * previous one — see recovery.ts's own doc comment for what `interrupted` means going forward.
   * Also starts the S2.3 approval-expiry reaper's interval loop (`governance/approval`'s
   * `expireOverduePendingApprovals` — same "poll on an interval, never one txn per workspace"
   * shape as the outbox dispatcher), the outbox-prune loop (`OutboxDispatcher.pruneDispatched`,
   * fix/invoke-worker-wait-and-outbox-prune — first tick shortly after this call, unlike the other
   * reapers here; see `OUTBOX_PRUNE_INITIAL_DELAY_MS`'s own doc comment), and the S3.8 invariant-
   * check loop (`substrate/audit`'s `runInvariantChecks` — also a short first-tick delay, same
   * reasoning as outbox-prune; see `INVARIANT_CHECK_INITIAL_DELAY_MS`'s own doc comment), and the
   * S8 W3 K2 draft-expiry sweep (`application/worker/draft-lifecycle.ts`'s `expireDraftsOnce` —
   * follows the task reaper's own "wait a full interval" cadence, not outbox-prune's short-delay
   * one; see `DEFAULT_DRAFT_EXPIRY_INTERVAL_MS`'s own doc comment).
   */
  start(): Promise<void>;
  /** Stops the poll loop, the approval-expiry reaper's interval, the outbox-prune loop, the
   *  invariant-check loop, the draft-expiry sweep, and unregisters the `TurnStarted` consumer.
   *  Does not wait for an in-flight poll/reaper/prune/check/sweep tick — see
   *  OutboxDispatcher.stop()'s own doc comment for why that is safe. */
  stop(): void;
}

export interface CreateBackgroundServicesOptions {
  readonly pool: Pool;
  /** Overrides the constructed `AgentRuntime` — for tests. Production always goes through
   *  `main()`'s `AGENT_RUNTIME` env switch (`resolveAgentRuntimeKind`/`kind` below). */
  readonly runtime?: AgentRuntime;
  /** Which `AgentRuntime` to construct when `runtime` is not given. Defaults to
   *  `resolveAgentRuntimeKind()` (reads `AGENT_RUNTIME`, defaults to `"fake"`) — `main()` passes
   *  its own already-resolved value explicitly so this function never re-reads `process.env` on
   *  its own. */
  readonly kind?: AgentRuntimeKind;
  /** The kernel's Handle-signing keypair (governance/capability/keys.ts `loadHandleKeyPair`) —
   *  required when `kind === 'agent-host'` (or when `runtime` is omitted and `AGENT_RUNTIME=
   *  agent-host`): `AgentHostRuntime` issues entry Handles and therefore needs the private half.
   *  `main()` loads this asynchronously before calling `createBackgroundServices` (this function
   *  itself stays synchronous, matching its pre-existing signature and every current caller,
   *  e.g. interfaces/ws/server.test.ts). Ignored for `kind === 'fake'`. */
  readonly handleKeyPair?: HandleKeyPair;
  /** `AgentHostRuntime`'s `kernelLlmUrl` (forwarded verbatim in every `startTurn` command — see
   *  its own doc comment). `main()` reads this from `KERNEL_LLM_URL`; defaults to
   *  `http://llm-proxy:8082` (worker-supervisor's own `config.ts` default for the same value) so
   *  a `kind: 'agent-host'` caller that omits it still gets a sane compose-network default. */
  readonly kernelLlmUrl?: string;
  /** `AgentHostRuntime`'s entry-Handle ttl override — `main()` reads this from
   *  `ENTRY_HANDLE_TTL_SECONDS` (design doc S1.5b architecture point 2: "default 86400"). */
  readonly entryHandleTtlSeconds?: number;
  /** `AgentHostRuntime`'s `turnAccepted`/`turnRejected` wait timeout override — `main()` reads
   *  this from `AGENT_HOST_TURN_ACCEPTED_TIMEOUT_MS`. Default 60 s — agent-host's spawn budget plus
   *  pi's startup (R-55; `DEFAULT_TURN_ACCEPTED_TIMEOUT_MS`); keep an override above the spawn
   *  budget, or a slow spawn that succeeds is marked `failed` first. */
  readonly turnAcceptedTimeoutMs?: number;
  /** `expireOverduePendingApprovals`'s cutoff (default `DEFAULT_APPROVAL_TIMEOUT_MS`, 24h) —
   *  `main()` reads this from `APPROVAL_TIMEOUT_MS` (docs/development-tasks.md S2.3 "expire（reaper，
   *  可配置超时）"). */
  readonly approvalTimeoutMs?: number;
  /** Legacy 1180: how often queued Turns whose agent is free are looked for (`TurnQueue.sweep`).
   *  Default `DEFAULT_TURN_QUEUE_SWEEP_INTERVAL_MS`: normally the end of the Turn before starts the
   *  next one, and this is the most a restart or a refusal as busy adds. */
  readonly turnQueueSweepIntervalMs?: number;
  /** How often the S2.3 approval-expiry reaper polls. Default `DEFAULT_APPROVAL_REAPER_INTERVAL_MS`
   *  (5 minutes) — `main()` reads this from `APPROVAL_REAPER_INTERVAL_MS`. */
  readonly approvalReaperIntervalMs?: number;
  /** P-B1 gate liveness sweep (tests shorten it). */
  readonly gateLivenessIntervalMs?: number;
  readonly gateLostAfterSeconds?: number;
  /** Called whenever a reaper tick's `expireOverduePendingApprovals` call throws, so it never
   *  becomes an unhandled promise rejection — same shape as `OutboxDispatcher`'s own `onError`.
   *  Defaults to a no-op; `main()` passes `app.log.error`. */
  readonly onApprovalReaperError?: (error: unknown) => void;
  /** Passed straight through as the `OutboxDispatcher`'s `onError`: called whenever delivering an
   *  outbox row fails in the unattended poll loop (an `OutboxDeliveryError` naming the row, event
   *  type and attempt count, with the consumer's own error as `cause`). Defaults to a no-op;
   *  `main()` passes `logOutboxError` over `app.log` (`error`, but `info` for a `TurnStarted`
   *  deferred while the person's entry container is being stopped — legacy 1074 site 14). Until STATUS leftover 27 this option did not exist and the
   *  production dispatcher ran with the silent default, which is why the non-uuid grant scope bug
   *  (#152) killed the ActionRequestUpdated linkage consumer for weeks without a single log line. */
  readonly onOutboxError?: (error: unknown) => void;
  /** How often the S2.4 Gatekeeper-queue periodic drain tick runs. Default
   *  `DEFAULT_GATEKEEPER_DRAIN_INTERVAL_MS` (1 minute — much tighter than the approval reaper's 5,
   *  since a stuck executable queue directly blocks a Worker's already-approved action, not merely
   *  an unattended timeout). `main()` reads this from `GATEKEEPER_DRAIN_INTERVAL_MS`. */
  readonly gatekeeperDrainIntervalMs?: number;
  /** Called whenever the periodic drain tick's scan or any `drainGatekeeper` call throws
   *  unexpectedly (an `IllegalTransition` — a benign race with another drain trigger — is already
   *  swallowed inside `registerActionRequestDrainConsumer`/here, never reaches this hook). Defaults
   *  to a no-op; `main()` passes `app.log.error`. */
  readonly onGatekeeperDrainError?: (error: unknown) => void;
  /** How often the P1-3 stale-`executing`-ActionRequest reaper polls. Default
   *  `DEFAULT_ACTION_REQUEST_REAPER_INTERVAL_MS` (5 minutes — same cadence as the approval-expiry
   *  reaper; a stuck `executing` row is a crash-recovery backstop, not a latency-sensitive path).
   *  `main()` reads this from `ACTION_REQUEST_REAPER_INTERVAL_MS`. */
  readonly actionRequestReaperIntervalMs?: number;
  /** `reapStaleExecutingActionRequests`'s staleness threshold (default `DEFAULT_STALE_EXECUTING_
   *  TIMEOUT_MS`, 10 minutes — comfortably past any real `apply` call's expected latency, so this
   *  only ever catches a row a crash actually orphaned). `main()` reads this from
   *  `ACTION_REQUEST_STALE_EXECUTING_TIMEOUT_MS`. */
  readonly staleExecutingTimeoutMs?: number;
  /** Called for a stale-`executing` row whose replay genuinely failed (never for the benign "it
   *  was already resolved" race — see `reapStaleExecutingActionRequests`'s own doc comment).
   *  Defaults to a no-op; `main()` passes `app.log.error`. */
  readonly onActionRequestReaperError?: (actionRequestId: string, error: unknown) => void;
  /**
   * S2.7: `worker-supervisor`'s Task-mode base URL (`adapters/supervisor-client`'s
   * `TaskSupervisorClient`, e.g. `http://worker-supervisor:8081`) — `main()` reads this from
   * `SUPERVISOR_URL` (the same env var `packages/agent-host` already uses for the resident-mode
   * client, the deployment compose file). Ignored when `taskSupervisorClient` is given directly
   * (tests).
   */
  readonly supervisorUrl?: string;
  /**
   * `Authorization` header value the constructed `TaskSupervisorClient` sends on every request to
   * worker-supervisor (`POST /task/spawn` requires it — `packages/worker-supervisor/src/
   * internal-auth.ts`; lane-6 review follow-up, 2026-09). `main()` builds this with
   * `internalAuthorizationHeader(token)` from the kernel's own credential for worker-supervisor
   * (`loadSupervisorToken()`, R-03 — never the internal-plane root, which no other service may
   * hold). Ignored when `taskSupervisorClient` is given directly (tests).
   */
  readonly supervisorAuthorizationHeader?: string;
  /** Overrides the constructed `TaskSupervisorClientPort` — for tests (a fake, no network), and
   *  (STATUS leftover 83) `main()`'s own CI-only `FAKE_INVOKE_WORKER=1` wiring
   *  (`fake-invoke-worker.ts`'s `FakeTaskSupervisorClient`). */
  readonly taskSupervisorClient?: TaskSupervisorClientPort;
  /** STATUS leftover 83 (CI `invoke_worker` path, test-only): wired straight through to
   *  `FakeAgentRuntime`'s own `onDelegate` when `kind === 'fake'` — see that option's own doc
   *  comment (`application/host-bridge/fake-runtime.ts`). `undefined` (the default, and always in
   *  production — `AGENT_RUNTIME` defaults to `agent-host` there, and `main()` only ever builds
   *  this under its own additive `FAKE_INVOKE_WORKER=1` flag) keeps `buildDefaultRuntime`'s
   *  `FakeAgentRuntime` construction exactly as it was before this option existed. Ignored when
   *  `kind === 'agent-host'`, and ignored entirely when `options.runtime` is given directly. */
  readonly fakeAgentRuntimeOnDelegate?: (input: StartTurnInput) => Promise<FakeDelegateOutcome>;
  /** S11 AA4d (AA4 plan F9, test-only): wired straight through to `FakeAgentRuntime`'s own
   *  `onAdminPropose` when `kind === 'fake'`, exactly like `fakeAgentRuntimeOnDelegate` — `main()`
   *  builds it only under the same `FAKE_INVOKE_WORKER=1` flag (`fake-admin-propose.ts`). */
  readonly fakeAgentRuntimeOnAdminPropose?: (
    input: StartTurnInput,
  ) => Promise<FakeAdminProposeOutcome>;
  /** S11 AA5g (test-only): `FakeAgentRuntime`'s `onAdminProposePack`, the same way. */
  readonly fakeAgentRuntimeOnAdminProposePack?: (
    input: StartTurnInput,
  ) => Promise<FakeAdminProposeOutcome>;
  /** C-006 TR3c (test-only): `FakeAgentRuntime`'s `onTriggerPropose`, the same way
   *  (`fake-trigger-propose.ts`). */
  readonly fakeAgentRuntimeOnTriggerPropose?: (
    input: StartTurnInput,
  ) => Promise<FakeProposeOutcome>;
  /** How often the S2.7 task reaper polls (duration-limit enforcement + supervisor-status
   *  reconciliation). Default `DEFAULT_TASK_REAPER_INTERVAL_MS` (30s — much tighter than the
   *  approval reaper's 5 minutes, matching `worker-supervisor`'s own 30s `reap()` cadence). */
  readonly taskReaperIntervalMs?: number;
  /** Called whenever a reaper tick's `runTaskReaper` call throws — same shape as
   *  `onApprovalReaperError`. Defaults to a no-op; `main()` passes `app.log.error`. */
  readonly onTaskReaperError?: (error: unknown) => void;
  /**
   * S11 GO2: how often the goal advancer claims and advances due GoalRuns
   * (`application/goal/advancer.ts`'s `runGoalAdvancerTick`). Default
   * `DEFAULT_GOAL_ADVANCER_INTERVAL_MS` (1 s — the latency between a wake and the advance it asks
   * for). Wired only with `handleKeyPair`, like the task reaper: an advance starts attempts, and an
   * attempt mints its Worker's Handle.
   */
  readonly goalAdvancerIntervalMs?: number;
  /** S11 GO2: how often the goal reconcile scan (`markReconcileDue`) runs — and, S11 GO3a, the
   *  cancelled runs' cleanup sweep (`sweepGoalCancelCleanup`). Default
   *  `DEFAULT_GOAL_RECONCILE_INTERVAL_MS` (1 minute — the most a lost wake delays a GoalRun). */
  readonly goalReconcileIntervalMs?: number;
  /** S11 GO2: the advancer's retry backoff and quota retry delay — and, S11 GO3a, its cancel
   *  deadline and re-check — for tests. */
  readonly goalAdvancerOptions?: GoalAdvancerOptions;
  /** S11 GO3d: how often the platform's reconcile checks run (`application/goal/reconcile-check.ts`'s
   *  `runReconcileCheckTick`). Default `DEFAULT_RECONCILE_CHECK_INTERVAL_MS` (5 s). Wired with the
   *  goal advancer. */
  readonly goalReconcileCheckIntervalMs?: number;
  /** S11 GO3d: the reconcile checks' caps — `main()` reads `maxAttempts` from
   *  `GOAL_RECONCILE_CHECK_MAX_ATTEMPTS` and `maxDurationMs` from
   *  `GOAL_RECONCILE_CHECK_MAX_DURATION_MS` (defaults `DEFAULT_RECONCILE_CHECK_MAX_ATTEMPTS`, 5, and
   *  `DEFAULT_RECONCILE_CHECK_MAX_DURATION_MS`, 15 minutes) — and their lease and backoff, for
   *  tests. */
  readonly goalReconcileCheckOptions?: ReconcileCheckOptions;
  /** S11 GO4a: how often the platform's acceptance observations run (`application/goal/
   *  acceptance-check.ts`'s `runAcceptanceCheckTick`) — and, first on each tick, the absence checks'
   *  baselines (S11 「门确认不存在」 B-c, `absence-baseline.ts`). Default
   *  `DEFAULT_ACCEPTANCE_CHECK_INTERVAL_MS` (5 s). Wired with the goal advancer. */
  readonly goalAcceptanceCheckIntervalMs?: number;
  /** S11 GO4a: the acceptance observations' caps, the baselines' too (B-c) — `main()` reads
   *  `maxAttempts` from `GOAL_ACCEPTANCE_CHECK_MAX_ATTEMPTS` and `maxDurationMs` from
   *  `GOAL_ACCEPTANCE_CHECK_MAX_DURATION_MS` (defaults `DEFAULT_ACCEPTANCE_CHECK_MAX_ATTEMPTS`, 5,
   *  and `DEFAULT_ACCEPTANCE_CHECK_MAX_DURATION_MS`, 15 minutes) — and their lease and backoff,
   *  for tests. */
  readonly goalAcceptanceCheckOptions?: AcceptanceCheckOptions;
  /** C-006 TR3: how often the scheduled tasks due are run (`application/trigger/timer.ts`'s
   *  `runTriggerTick`). Default `DEFAULT_TRIGGER_TIMER_INTERVAL_MS` (15 s — the most a run starts
   *  late). Wired with the goal advancer, which runs the goals they start; its failures go to
   *  `onGoalAdvancerError`. */
  readonly triggerTimerIntervalMs?: number;
  /** Called with every goal advancer, wake-consumer, reconcile-scan, reconcile-check,
   *  acceptance-check or scheduled-task timer failure — same shape as `onTaskReaperError`. Defaults
   *  to a no-op; `main()` passes `app.log.error`. */
  readonly onGoalAdvancerError?: (error: unknown) => void;
  /** S10 E3-2a: how often evaluation trials whose Task ended are scored (`application/eval`'s
   *  `runEvalTrialTick`). Default `DEFAULT_EVAL_TRIAL_INTERVAL_MS` (5 s). Wired with the task
   *  reaper (needs the Task runtime, as the trials' Tasks do). */
  readonly evalTrialIntervalMs?: number;
  /** Called with every failure of the evaluation trial tick — same shape as `onTaskReaperError`.
   *  Defaults to a no-op; `main()` passes `app.log.error`. */
  readonly onEvalTrialError?: (error: unknown) => void;
  /** S11 GO14: how often the files of goals that have not ended are renewed against the
   *  worker-supervisor's retention sweep (`application/goal/files-keep.ts`). Default
   *  `DEFAULT_GOAL_FILES_KEEP_INTERVAL_MS` (an hour; the supervisor's retention is at least two).
   *  Wired with the task reaper; its failures go to `onGoalAdvancerError`. */
  readonly goalFilesKeepIntervalMs?: number;
  /** Called with each renewal's result — `main()` logs it, the `not_owned` Tasks as errors. */
  readonly onGoalFilesKeepComplete?: (result: GoalFilesKeepTickResult) => void;
  /**
   * `OutboxDispatcher.pruneDispatched`'s `olderThanDays` — deletes dispatched outbox rows older
   * than this many days on a periodic tick (fix/invoke-worker-wait-and-outbox-prune: `pruneDispatched`
   * itself landed in PR #76 with nothing calling it yet). Default `DEFAULT_OUTBOX_PRUNE_DAYS` (7).
   * `0` disables the prune loop entirely (no timer is ever started) — an explicit opt-out, not a
   * "prune everything" footgun. `main()` reads this from `OUTBOX_PRUNE_DAYS`.
   */
  readonly outboxPruneDays?: number;
  /** How often the outbox-prune tick runs. Default `DEFAULT_OUTBOX_PRUNE_INTERVAL_MS` (6 hours —
   *  pruning is cleanup, not a latency-sensitive path; much coarser than every other reaper here).
   *  `main()` reads this from `OUTBOX_PRUNE_INTERVAL_MS`. Ignored when `outboxPruneDays` is `0`. */
  readonly outboxPruneIntervalMs?: number;
  /** Called whenever a prune tick's `pruneDispatched` call throws — same shape as
   *  `onApprovalReaperError`. Defaults to a no-op; `main()` passes `app.log.error`. */
  readonly onOutboxPruneError?: (error: unknown) => void;
  /** Called after each successful prune tick with the number of rows deleted — the hook `main()`
   *  uses to log `{ deleted }` at info (task brief: "log `{ deleted }` at info"). Defaults to a
   *  no-op; a tick that deletes 0 rows still calls this (0 is a normal, expected outcome once the
   *  backlog is caught up, not worth suppressing). */
  readonly onOutboxPruneComplete?: (result: { deleted: number }) => void;
  /**
   * S8 W3 K2 (leftover 82): `application/worker/draft-lifecycle.ts`'s `expireDraftsOnce` staleness
   * threshold, in days — a `draft` WorkerDefinition/Skill/Procedure older than this is deleted on
   * the periodic sweep below. Default `DEFAULT_DRAFT_EXPIRY_DAYS` (30, maintainer decision).
   * `main()` reads this from `DRAFT_EXPIRY_DAYS`; `0` disables the sweep entirely (no timer is ever
   * started — same deliberate-opt-out convention `outboxPruneDays === 0` already established).
   */
  readonly draftExpiryDays?: number;
  /** How often the draft-expiry sweep tick runs. Default `DEFAULT_DRAFT_EXPIRY_INTERVAL_MS` (6
   *  hours — cleanup against a 30-day-default threshold, not latency-sensitive, same cadence
   *  reasoning as `DEFAULT_OUTBOX_PRUNE_INTERVAL_MS`). `main()` reads this from
   *  `DRAFT_EXPIRY_INTERVAL_MS`. Ignored when `draftExpiryDays` is `0`. */
  readonly draftExpiryIntervalMs?: number;
  /** Called whenever a draft-expiry tick's `expireDraftsOnce` call throws — same shape as
   *  `onApprovalReaperError`. Defaults to a no-op; `main()` passes `app.log.error`. */
  readonly onDraftExpiryError?: (error: unknown) => void;
  /** Called after each successful draft-expiry tick with the number of drafts deleted — same shape
   *  as `onOutboxPruneComplete`. Defaults to a no-op; `main()` logs `{ expired }` at info. */
  readonly onDraftExpiryComplete?: (result: { expired: number }) => void;
  /**
   * C-005 AT1 (docs/console-backend-followup-design-2026-12-03.md §4.9): how often
   * `application/attachment`'s `expireAttachmentsOnce` runs — every ready attachment of a Chat
   * archived longer ago than the platform's `attachmentRetentionDaysAfterArchive` setting becomes
   * `expired` and its content is released. The retention period is that setting, read on each
   * tick; this is only the cadence. Default `DEFAULT_ATTACHMENT_EXPIRY_INTERVAL_MS` (6 hours);
   * `main()` reads it from `ATTACHMENT_EXPIRY_INTERVAL_MS`; `0` disables the sweep (no timer is
   * ever started — the convention `outboxPruneDays === 0` established).
   */
  readonly attachmentExpiryIntervalMs?: number;
  /** Called whenever an attachment-expiry tick throws — same shape as `onDraftExpiryError`. */
  readonly onAttachmentExpiryError?: (error: unknown) => void;
  /** Called after each successful attachment-expiry tick with the number expired — same shape
   *  as `onDraftExpiryComplete`. */
  readonly onAttachmentExpiryComplete?: (result: { expired: number }) => void;
  /**
   * C-005 AT2 (`application/attachment/processing.ts`): how often the attachment processor sweeps
   * for attachments still `processing` — one a kick missed (the kernel stopped while it waited).
   * An upload is processed as soon as it commits (its route kicks the processor), and the
   * processor sweeps once when the background services start; this is only the backstop's cadence.
   * Default `DEFAULT_ATTACHMENT_PROCESSING_SWEEP_INTERVAL_MS` (1 minute); `0` sweeps only at start.
   */
  readonly attachmentProcessingSweepIntervalMs?: number;
  /** Called when processing one attachment throws (its transactions, never its content) — with
   *  that attachment — or a sweep's scan does (no attachment). Defaults to a no-op; `main()` logs
   *  it (`processingErrorLogEntry`). */
  readonly onAttachmentProcessingError?: (error: unknown, candidate?: ProcessingCandidate) => void;
  /** Called when an attachment could not be read and is `failed` — with the kernel's reason, never
   *  the text. Defaults to a no-op; `main()` logs it at warn. */
  readonly onAttachmentProcessingFailure?: (candidate: ProcessingCandidate, reason: string) => void;
  /**
   * C-005 AT4c (docs/attachment-parser-design-2026-12-11.md §7.2): the attachment parser a
   * document, table or PDF is handed to. Without one such a file stays processing until it waited
   * 30 minutes, then fails `unavailable`. `main()` makes the client when `ATTACHMENT_PARSER_SOCKET`
   * is set (`createAttachmentParserClient`).
   */
  readonly attachmentParser?: AttachmentParserPort | null;
  /**
   * C-005 AT4c (design 7.6): how often the background services ask the attachment parser's
   * `/healthz` (once at start, then on this interval), for `platform_status`' `health`. Default
   * `DEFAULT_ATTACHMENT_PARSER_PROBE_INTERVAL_MS` (30 seconds); `0` probes only at start. Nothing
   * without `attachmentParser`.
   */
  readonly attachmentParserProbeIntervalMs?: number;
  /** Called when the parser's answer is too large, not JSON or not the protocol — with that kind
   *  alone, never a word of the answer (I-AP6). Defaults to a no-op; `main()` logs it at error. */
  readonly onAttachmentParserBadAnswer?: (
    candidate: ProcessingCandidate,
    why: Extract<AttachmentParseAttempt, { kind: 'bad_answer' }>['why'],
  ) => void;
  /**
   * S3.8: how often `substrate/audit`'s `runInvariantChecks` runs. Default
   * `DEFAULT_INVARIANT_CHECK_INTERVAL_MS` (10 minutes); `0` disables the scheduler entirely (no
   * timer is ever started — see that constant's own doc comment). `main()` reads this from
   * `INVARIANT_CHECK_INTERVAL_MS`.
   */
  readonly invariantCheckIntervalMs?: number;
  /** Where the scheduler tick writes its snapshot for `GET /internal/metrics` to read
   *  (`createServer`'s `deps.renderMetrics` must be built over this same instance — see
   *  `InvariantMetricsStore`'s own doc comment). Optional so a test exercising other background
   *  services need not construct one; the tick still runs and still logs via
   *  `onInvariantCheckComplete` below, it just has nowhere durable to publish its snapshot. */
  readonly invariantMetrics?: InvariantMetricsStore;
  /** Called whenever a tick's `runInvariantChecks` call itself throws (a real connectivity/driver
   *  error, not "found violations") — same shape as `onApprovalReaperError`. Defaults to a no-op;
   *  `main()` passes `app.log.error`. */
  readonly onInvariantCheckError?: (error: unknown) => void;
  /** Called after each successful tick with the full result set (every check, violated or not) —
   *  the hook `main()` uses to log one structured line per *violated* invariant (task brief: "logs
   *  a structured line per violated invariant"); this file itself stays logger-agnostic, same
   *  convention as every other `onXComplete`/`onXError` hook above. Defaults to a no-op. */
  readonly onInvariantCheckComplete?: (results: readonly InvariantCheckResult[]) => void;
}

/**
 * `application/task`'s `TaskRuntimeDeps` (Handle-signing private key + a `TaskSupervisorClientPort`)
 * is configured **only when a Handle-signing keypair is actually available**
 * (`options.handleKeyPair`) — regardless of `kind`/`AGENT_RUNTIME`, since `invoke_worker` needs to
 * mint Handles independent of which `AgentRuntime` is wired (design doc §5.1.4; docs/development-
 * tasks.md S2.7). When no keypair is supplied (e.g. a test that only exercises chat/WS and never
 * sets one — `interfaces/ws/server.test.ts`'s existing `createBackgroundServices({pool})` call,
 * unchanged by this addition), the task runtime is simply never configured: an `invoke_worker` call
 * in that configuration throws `TaskRuntimeNotConfiguredError` (application/task/runtime.ts) only
 * if and when someone actually calls it — never an eager startup failure. This mirrors
 * `buildDefaultRuntime`'s own "only load what `kind` needs" discipline one level further: nothing
 * here *requires* `main()` to always supply a keypair, but `main()` does so unconditionally in
 * practice (see its own updated doc comment) because the target deployment's `handle_key` secret
 * is mounted into the kernel container regardless of `AGENT_RUNTIME` (the deployment compose
 * file).
 */
const DEFAULT_TASK_SUPERVISOR_URL = 'http://worker-supervisor:8081';
const DEFAULT_TASK_REAPER_INTERVAL_MS = 30 * 1000;

const DEFAULT_AGENT_HOST_KERNEL_LLM_URL = 'http://llm-proxy:8082';

/** Builds the default `AgentRuntime` (used whenever `options.runtime` is not given) per
 *  `options.kind` (or `resolveAgentRuntimeKind()` when `kind` itself is omitted). Wiring an
 *  `AgentHostRuntime` into `interfaces/ws/agent-host.ts`'s connection seam
 *  (`setAgentHostRuntimeForWsRoute`) happens unconditionally whenever the resolved runtime *is*
 *  one — by `instanceof`, not by `kind` — so a test that passes a pre-built `AgentHostRuntime` as
 *  `options.runtime` gets wired the same way a freshly constructed one does. */
function buildDefaultRuntime(options: CreateBackgroundServicesOptions): AgentRuntime {
  const kind = options.kind ?? resolveAgentRuntimeKind();
  const sink = createChatEventSink({ pool: options.pool });

  if (kind === 'fake') {
    return new FakeAgentRuntime({
      sink,
      onDelegate: options.fakeAgentRuntimeOnDelegate,
      onAdminPropose: options.fakeAgentRuntimeOnAdminPropose,
      onAdminProposePack: options.fakeAgentRuntimeOnAdminProposePack,
      onTriggerPropose: options.fakeAgentRuntimeOnTriggerPropose,
    });
  }

  if (!options.handleKeyPair) {
    throw new Error(
      'createBackgroundServices: AGENT_RUNTIME=agent-host requires options.handleKeyPair ' +
        '(main() loads it via loadHandleKeyPair() before calling this function)',
    );
  }
  return new AgentHostRuntime({
    pool: options.pool,
    sink,
    privateKey: options.handleKeyPair.privateKey,
    kernelLlmUrl: options.kernelLlmUrl ?? DEFAULT_AGENT_HOST_KERNEL_LLM_URL,
    entryHandleTtlSeconds: options.entryHandleTtlSeconds,
    turnAcceptedTimeoutMs: options.turnAcceptedTimeoutMs,
  });
}

/**
 * Wires together the S1.4 background machinery: one `OutboxDispatcher` over `options.pool`, one
 * `AgentRuntime` (a `FakeAgentRuntime` fed by `application/chat`'s event sink, unless `options.
 * runtime` overrides it), `application/host-bridge`'s `TurnStarted` consumer connecting the two,
 * `application/gateway/handlers.ts`'s `stop_agent` handler wired to the same runtime instance
 * (`setAgentRuntimeForHandlers`) — see that file's own doc comment for why this seam exists — and
 * the deliverable-7 stale-Turn recovery scan (run from `start()`, see `BackgroundServices.start`'s
 * own doc comment). Neither `application/chat` nor `application/host-bridge` import each other
 * directly anywhere in this wiring; this function is the one place they meet (see host-bridge/
 * index.ts's doc comment).
 */
/** Default reaper poll interval — 5 minutes. Deliberately much coarser than the outbox
 *  dispatcher's 200ms: an ActionRequest overdue by `approvalTimeoutMs` (default 24h) does not
 *  need sub-second expiry latency. */
export const DEFAULT_APPROVAL_REAPER_INTERVAL_MS = 5 * 60 * 1000;

/** Legacy 1180 — see `turnQueueSweepIntervalMs`. */
export const DEFAULT_TURN_QUEUE_SWEEP_INTERVAL_MS = 15 * 1000;

/** P-B1: how often the kernel sweeps `gate_instances` for missed heartbeats, and how old a
 *  heartbeat may be before the instance is `lost` (3× gatekeeper-base's default announce interval). */
export const DEFAULT_GATE_LIVENESS_INTERVAL_MS = 60 * 1000;
export const DEFAULT_GATE_LOST_AFTER_SECONDS = 180;

/** Default evaluation trial tick interval (S10 E3-2a) — 5 seconds: a trial's verdict shows soon
 *  after its Worker reports, and an idle tick is one indexed query. */
export const DEFAULT_EVAL_TRIAL_INTERVAL_MS = 5_000;

/** Default S2.4 Gatekeeper-queue periodic drain tick interval — 1 minute. */
export const DEFAULT_GATEKEEPER_DRAIN_INTERVAL_MS = 60 * 1000;

/** Default P1-3 stale-`executing`-ActionRequest reaper poll interval — 5 minutes, same cadence as
 *  the approval-expiry reaper (a crash-recovery backstop, not a latency-sensitive path). */
export const DEFAULT_ACTION_REQUEST_REAPER_INTERVAL_MS = 5 * 60 * 1000;

/** Default `OutboxDispatcher.pruneDispatched` retention — 7 days. */
export const DEFAULT_OUTBOX_PRUNE_DAYS = 7;

/** Default outbox-prune tick interval — 6 hours (pruning is cleanup, not latency-sensitive —
 *  deliberately the coarsest interval of any reaper in this file). */
export const DEFAULT_OUTBOX_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Delay before the *first* outbox-prune tick — short, but deliberately not `0`/immediate, so it
 *  never competes with `start()`'s own synchronous recovery scan (`interruptStaleRunningTurns`)
 *  or the other reapers' own startup wiring for the same tick of the event loop. Every other
 *  reaper in this file instead waits a full interval for its first tick (`setInterval` alone,
 *  no immediate call) — pruning gets its own short initial delay instead of that same
 *  wait-a-full-interval treatment because its own interval (6h) would otherwise leave a
 *  freshly-started kernel's outbox unpruned for up to 6 hours after every restart. */
export const OUTBOX_PRUNE_INITIAL_DELAY_MS = 10 * 1000;

/** Default draft-expiry sweep tick interval — 6 hours (S8 W3 K2, leftover 82; cleanup against a
 *  30-day-default threshold, not latency-sensitive — same cadence reasoning as
 *  `DEFAULT_OUTBOX_PRUNE_INTERVAL_MS`). Unlike outbox-prune, this follows the task reaper's own
 *  "wait a full interval for the first tick" convention (`CreateBackgroundServicesOptions.
 *  draftExpiryDays`'s own doc comment: the task brief's explicit "follow the reaper's own
 *  scheduling/lifecycle pattern"), not outbox-prune's short-initial-delay one — a few hours'
 *  additional lag before the first post-restart sweep is immaterial against a 30-day threshold. */
export const DEFAULT_DRAFT_EXPIRY_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Default attachment-expiry sweep tick interval — 6 hours (C-005 AT1): retention is counted in
 *  days from a Chat's archival, so a few hours' lag is immaterial; the first tick waits a full
 *  interval, as the draft-expiry sweep's does. */
export const DEFAULT_ATTACHMENT_EXPIRY_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Default attachment-processing sweep interval — 1 minute (C-005 AT2): the backstop for an upload
 *  whose kick was lost; every upload is otherwise processed as soon as it commits. */
export const DEFAULT_ATTACHMENT_PROCESSING_SWEEP_INTERVAL_MS = 60 * 1000;

/** C-005 AT4c (design 7.6): the attachment parser's health probe, every 30 seconds — answered by
 *  its parent process, outside its one-file queue, so a probe never waits on a parse. */
export const DEFAULT_ATTACHMENT_PARSER_PROBE_INTERVAL_MS = 30 * 1000;

/** Default S3.8 invariant-check tick interval — 10 minutes (docs/development-tasks.md S3.8
 *  deliverable 1: "`INVARIANT_CHECK_INTERVAL_MS`, default 10 min, 0 disables"). `main()` reads
 *  this from `INVARIANT_CHECK_INTERVAL_MS`; `0` disables the scheduler entirely (no timer is ever
 *  started) — the same explicit-opt-out convention `outboxPruneDays === 0` already established
 *  above, not a "check nothing but pretend to" footgun. */
export const DEFAULT_INVARIANT_CHECK_INTERVAL_MS = 10 * 60 * 1000;

/** Delay before the *first* invariant-check tick — short, not `0`, mirroring
 *  `OUTBOX_PRUNE_INITIAL_DELAY_MS`'s own reasoning and the task brief's own "first tick shortly
 *  after start" (unlike the interval-only reapers above, whose first tick waits a full interval —
 *  a freshly-started kernel would otherwise report zero `/internal/metrics` series, indistinguishable
 *  from "checked and clean", for up to `DEFAULT_INVARIANT_CHECK_INTERVAL_MS` after every restart). */
export const INVARIANT_CHECK_INITIAL_DELAY_MS = 10 * 1000;

/**
 * The live state `GET /internal/metrics` (interfaces/http/internal/metrics.ts) reports: the most
 * recent `runInvariantChecks` result plus when it ran. A tiny mutable cell, not global module
 * state — `main()` constructs exactly one per process and threads it into both `createServer()`
 * (so the route can read it) and `createBackgroundServices()` (so the scheduler tick can write to
 * it); see `createServer`'s own doc comment on why these two halves of the sync/async startup
 * split cannot simply share a value some other way. A test that constructs its own `createServer`/
 * `createBackgroundServices` pair independently gets its own independent store, never leaking
 * counters across test cases the way a module-level singleton would.
 */
export interface InvariantMetricsStore {
  /** Called by the scheduler tick after each run — replaces the stored snapshot outright (never
   *  merged), since each run is a fresh, complete pass over every check. */
  record(results: readonly InvariantCheckResult[]): void;
  /** `MetricsRoutesDeps.renderMetrics`'s own shape — Prometheus text, always safe to call, even
   *  before the first tick has completed (renders the "never run yet" `0` timestamp — see
   *  `renderInvariantMetricsPrometheus`'s own doc comment). */
  renderMetrics(): string;
  /** The stored snapshot itself — what an admin agent's `platform_state_invariants` projects (S11
   *  AA2b; counts only). `lastRunAt` is `null` before the first tick. */
  snapshot(): InvariantMetricsSnapshot;
}

export function createInvariantMetricsStore(): InvariantMetricsStore {
  let lastResults: readonly InvariantCheckResult[] = [];
  let lastRunAt: Date | undefined;
  return {
    record(results) {
      lastResults = results;
      lastRunAt = new Date();
    },
    renderMetrics() {
      return renderInvariantMetricsPrometheus(lastResults, lastRunAt);
    },
    snapshot() {
      return { results: lastResults, lastRunAt: lastRunAt ?? null };
    },
  };
}

export function createBackgroundServices(
  options: CreateBackgroundServicesOptions,
): BackgroundServices {
  const dispatcher = new OutboxDispatcher(options.pool, { onError: options.onOutboxError });
  const runtime = options.runtime ?? buildDefaultRuntime(options);

  setAgentRuntimeForHandlers(runtime);
  if (runtime instanceof AgentHostRuntime) setAgentHostRuntimeForWsRoute(runtime);
  // S11 AA2b: an admin agent's `platform_state_invariants` reads the scheduler tick's snapshot.
  setInvariantMetricsForHandlers(options.invariantMetrics);

  // lane-1 P2 fix: TurnStarted now carries a chat_messages reference (chatMessageId), not the
  // prompt text inline (see shared/src/events.ts's TurnStartedEvent doc comment) — this is the
  // one place that resolves it back to text, reading the row under the originating principal's
  // own RLS context (the same visibility the Chat itself has) rather than the outbox's
  // workspace-wide access.
  //
  // C-005 AT2: the message's attachments, listed after its text (`attachmentPromptFor`) — read in
  // the same transaction, as the same person (the attachments' uploader), each read recorded on
  // this Turn. AT3: and the images it gives the model, which go to the runtime beside the text —
  // never into the outbox event, an audit row or a log.
  const resolveTurnPrompt: ResolveTurnPrompt = async (event) => {
    const resolved = await withWorkspace(
      options.pool,
      { workspaceId: event.workspaceId, principalId: event.principalId },
      async (client) => {
        const result = await client.query<{ content: Record<string, unknown> }>(
          'select content from chat_messages where workspace_id = $1 and id = $2',
          [event.workspaceId, event.chatMessageId],
        );
        const row = result.rows[0];
        if (!row) return undefined;
        const attachments = await attachmentPromptFor(client, event.workspaceId, {
          chatMessageId: event.chatMessageId,
          turnId: event.turnId,
          principalId: event.principalId,
        });
        return { text: chatMessageText(row.content), attachments };
      },
    );
    if (!resolved) {
      throw new Error(
        `resolveTurnPrompt: no chat_messages row for workspace ${event.workspaceId}, id ${event.chatMessageId}`,
      );
    }
    const { text, attachments } = resolved;
    return {
      text: attachments.text === '' ? text : `${text}\n\n${attachments.text}`,
      images: attachments.images,
    };
  };
  // R-55: a TurnStarted delivered after its Turn ended (Stop before delivery, or a row replayed
  // after the startup recovery scan) starts nothing — same RLS context as the prompt read above.
  // Legacy 1180: nor does one about an earlier start of a Turn that went back to the queue since.
  const isTurnRunning: IsTurnRunning = (event) =>
    withWorkspace(
      options.pool,
      { workspaceId: event.workspaceId, principalId: event.principalId },
      (client) => isTurnOnStart(client, event.workspaceId, event.turnId, event.startAttempt),
    );
  // Legacy 1074 site 14 (leftover 64): an entry Turn is not handed over while a roll is stopping
  // the person's entry container; its row waits for the outbox's next retry.
  const unsubscribeTurnStarted = registerTurnStartedConsumer(
    dispatcher,
    runtime,
    resolveTurnPrompt,
    isTurnRunning,
    (event) => isEntryContainerRolling(options.pool, event.principalId),
  );

  // Legacy 1180: a person's agent answers one message at a time — what waits for it starts when the
  // Turn before it ends, and from the sweep `start()` runs (application/chat/turn-queue-runner.ts).
  const turnQueue = createTurnQueue({
    pool: options.pool,
    runtimeReady: () => runtime.ready?.() !== false,
    ownsTurnEnd: (turnId) => runtime.ownsTurnEnd?.(turnId) !== false,
  });
  const unsubscribeTurnQueue = dispatcher.subscribe('TurnCompleted', (event) =>
    turnQueue.onTurnCompleted(event),
  );
  let turnQueueTimer: NodeJS.Timeout | undefined;

  // S2.11: application/linkage's TaskUpdated/ActionRequestPending/ActionRequestUpdated/
  // BudgetWarning consumers — chat system messages + the action.pending/action.updated/
  // task.updated WS push frames + pending_context_items. Unconditional on `options.pool` alone
  // (unlike the task-reaper wiring below, which needs `options.handleKeyPair`) — this module never
  // touches Handle signing or the supervisor, only reads governance/approval's and
  // application/task's public surfaces.
  const unsubscribeLinkage = registerLinkageConsumers(dispatcher, { pool: options.pool });

  // S2.4: the ApprovalDrainer's async trigger paths — an outbox consumer on
  // ActionRequestUpdated{approved|auto_approved}, and a periodic tick as the crash-resilient
  // fallback (design doc §13 "outbox 派发器崩溃 ... 消费者幂等"). Both run admin-mode
  // (skipRoleSwitch): this is background, cross-workspace machinery in the same category as the
  // outbox dispatcher itself and the approval-expiry reaper above, not a per-request path.
  // `buildGatekeeperExecutionDeps` is the same construction `createServer()` uses for
  // `request_action`'s own phase-2 continuation — see that function's own doc comment. The
  // consumer starts the drain without awaiting it (R-52): a slow `apply` must not hold the
  // dispatcher's single serial delivery loop, and with it every other event.
  const {
    gatekeeperClient,
    actionExecutor,
    withTransaction: adminWithTransaction,
  } = buildGatekeeperExecutionDeps(options.pool);
  const drainer = new ApprovalDrainer({
    executor: actionExecutor,
    withTransaction: adminWithTransaction,
  });
  const unsubscribeActionRequestDrain = registerActionRequestDrainConsumer(
    dispatcher,
    drainer,
    adminWithTransaction,
    options.onGatekeeperDrainError ?? (() => {}),
  );
  // Legacy 701: a gate that moved to a new address — its old host's answers are forgotten.
  const unsubscribeGatekeeperAddressChanged = registerGatekeeperAddressChangedConsumer(dispatcher);

  const onApprovalReaperError = options.onApprovalReaperError ?? (() => {});
  let approvalReaperTimer: NodeJS.Timeout | undefined;
  let gateLivenessTimer: NodeJS.Timeout | undefined;
  const onGatekeeperDrainError = options.onGatekeeperDrainError ?? (() => {});
  let gatekeeperDrainTimer: NodeJS.Timeout | undefined;
  const onActionRequestReaperError = options.onActionRequestReaperError ?? (() => {});
  let actionRequestReaperTimer: NodeJS.Timeout | undefined;
  const onOutboxPruneError = options.onOutboxPruneError ?? (() => {});
  const onOutboxPruneComplete = options.onOutboxPruneComplete ?? (() => {});
  let outboxPruneInitialTimer: NodeJS.Timeout | undefined;
  let outboxPruneIntervalTimer: NodeJS.Timeout | undefined;

  // S8 W3 K2 (leftover 82): same "composition root holds the timer handle, start()/stop() paired"
  // shape as every reaper above — follows the task reaper's own cadence (a bare `setInterval`,
  // wait a full interval for the first tick), not outbox-prune's short-initial-delay one (see
  // `DEFAULT_DRAFT_EXPIRY_INTERVAL_MS`'s own doc comment). `draftExpiryRunning` is an explicit
  // no-overlap guard (the task brief's own "no overlap") — no other reaper in this file needs one
  // (each tick is comfortably faster than its own interval), but a cross-workspace sweep touching
  // three tables per candidate is cheap insurance against a slow tick and the next one's timer
  // firing before it returns.
  const onDraftExpiryError = options.onDraftExpiryError ?? (() => {});
  const onDraftExpiryComplete = options.onDraftExpiryComplete ?? (() => {});
  let draftExpiryTimer: NodeJS.Timeout | undefined;
  let draftExpiryRunning = false;

  // C-005 AT1: the attachment-expiry sweep — the draft-expiry sweep's shape, its no-overlap guard
  // included (a tick walks every workspace's candidates, one transaction each).
  const onAttachmentExpiryError = options.onAttachmentExpiryError ?? (() => {});
  const onAttachmentExpiryComplete = options.onAttachmentExpiryComplete ?? (() => {});
  let attachmentExpiryTimer: NodeJS.Timeout | undefined;
  let attachmentExpiryRunning = false;

  // C-005 AT2: the attachment processor — installed while the background services run, so an
  // upload's route can kick it (`kickAttachmentProcessing`); a sweep at start, then on an interval,
  // takes what a kick missed.
  const onAttachmentProcessingError = options.onAttachmentProcessingError ?? (() => {});
  const attachmentProcessor = createAttachmentProcessor(options.pool, {
    onError: (candidate, error) => onAttachmentProcessingError(error, candidate),
    ...(options.onAttachmentProcessingFailure
      ? { onFailure: options.onAttachmentProcessingFailure }
      : {}),
    parser: options.attachmentParser ?? null,
    ...(options.onAttachmentParserBadAnswer
      ? { onBadAnswer: options.onAttachmentParserBadAnswer }
      : {}),
  });
  let attachmentProcessingTimer: NodeJS.Timeout | undefined;
  let attachmentParserProbeTimer: NodeJS.Timeout | undefined;

  // S3.8: same "composition root holds the timer handle, start()/stop() paired" shape as every
  // reaper above — see this file's own doc comment on `DEFAULT_INVARIANT_CHECK_INTERVAL_MS`/
  // `INVARIANT_CHECK_INITIAL_DELAY_MS` for the interval/first-tick reasoning.
  const onInvariantCheckError = options.onInvariantCheckError ?? (() => {});
  const onInvariantCheckComplete = options.onInvariantCheckComplete ?? (() => {});
  let invariantCheckInitialTimer: NodeJS.Timeout | undefined;
  let invariantCheckIntervalTimer: NodeJS.Timeout | undefined;

  // S2.7: configure application/task's runtime deps (Handle-signing key + supervisor client) only
  // when a keypair is actually available — see this file's own doc comment above
  // `DEFAULT_TASK_SUPERVISOR_URL` for why this is unconditional on `kind`/`AGENT_RUNTIME` but
  // conditional on `options.handleKeyPair`.
  const onTaskReaperError = options.onTaskReaperError ?? (() => {});
  let taskReaperTimer: NodeJS.Timeout | undefined;
  let unsubscribeActionRequestRouting: (() => void) | undefined;

  // S11 GO2: the goal advancer — the wake consumer here, the tick and the reconcile scan in
  // `start()`. Same condition as the task reaper (needs the Task runtime). `goalAdvancerRunning`
  // keeps ticks from overlapping: a tick that starts attempts waits for their spawns.
  const onGoalAdvancerError = options.onGoalAdvancerError ?? (() => {});
  let goalAdvancerTimer: NodeJS.Timeout | undefined;
  let goalReconcileTimer: NodeJS.Timeout | undefined;
  let goalAdvancerRunning = false;
  // S11 GO3d: the platform's reconcile checks, beside the advancer; a tick waits on gate calls, so
  // ticks do not overlap either.
  let goalReconcileCheckTimer: NodeJS.Timeout | undefined;
  let goalReconcileCheckRunning = false;
  let goalAcceptanceCheckTimer: NodeJS.Timeout | undefined;
  let goalAcceptanceCheckRunning = false;
  // S10 E3-2a: the evaluation trial runner; ticks do not overlap.
  const onEvalTrialError = options.onEvalTrialError ?? (() => {});
  let evalTrialTimer: NodeJS.Timeout | undefined;
  let evalTrialRunning = false;
  // S11 GO14: the retention lease on goals' files; ticks do not overlap.
  const onGoalFilesKeepComplete = options.onGoalFilesKeepComplete ?? (() => {});
  let goalFilesKeepTimer: NodeJS.Timeout | undefined;
  let goalFilesKeepRunning = false;
  // C-006 TR3: the scheduled-task timer, beside the advancer; ticks do not overlap.
  let triggerTimer: NodeJS.Timeout | undefined;
  let triggerTimerRunning = false;
  let unsubscribeGoalWake: (() => void) | undefined;
  let unsubscribeTriggerGoal: (() => void) | undefined;
  let taskDeps:
    | {
        pool: typeof options.pool;
        privateKey: CryptoKey;
        supervisorClient: TaskSupervisorClientPort;
      }
    | undefined;

  if (options.handleKeyPair) {
    const taskSupervisorClient: TaskSupervisorClientPort = guardExternalPort(
      options.taskSupervisorClient ??
        new TaskSupervisorClient({
          supervisorUrl: options.supervisorUrl ?? DEFAULT_TASK_SUPERVISOR_URL,
          authorizationHeader: options.supervisorAuthorizationHeader,
        }),
      'worker-supervisor',
    );
    taskDeps = {
      pool: options.pool,
      privateKey: options.handleKeyPair.privateKey,
      supervisorClient: taskSupervisorClient,
    };
    configureTaskRuntime(taskDeps);
    unsubscribeActionRequestRouting = registerActionRequestRoutingConsumer(dispatcher, taskDeps);
    unsubscribeGoalWake = registerGoalWakeConsumer(dispatcher, options.pool, onGoalAdvancerError);
    unsubscribeTriggerGoal = registerTriggerGoalConsumer(dispatcher, options.pool);
  }
  // Legacy 967 stage 3: a reported handoff is judged once its delayed event comes due (W3-1), and a
  // top-level delegation judged near is continued (W3-3) — with Handle signing only.
  const unsubscribeTaskHandoff = registerTaskHandoffConsumer(dispatcher, {
    pool: options.pool,
    ...(taskDeps ? { continuation: taskDeps } : {}),
    // A continuation's start runs outside the delivery (legacy 1074); one that throws past its own
    // handling is logged as a task runtime failure is.
    onContinuationError: onTaskReaperError,
  });

  return {
    dispatcher,
    runtime,
    start() {
      // Batch D3 (migration core 0054): every loop started here — and every timer those loops set —
      // writes its audit rows as the kernel's own work, `acting_through = 'system'`.
      return runWithStandingActingContext(SYSTEM_ACTING_CONTEXT, async () => {
        // Legacy 530: first, so nothing below writes a relation an older workspace has not declared
        // yet. A failure is logged and does not stop the start: that workspace keeps the platform
        // ontology it had, and the next start tries again.
        await syncPlatformOntologies(options.pool).then(
          ({ updated }) => {
            if (updated.length > 0) {
              console.error(
                JSON.stringify({
                  level: 'info',
                  msg: 'platform ontology: workspaces updated to this release',
                  workspaceIds: updated,
                }),
              );
            }
          },
          (err: unknown) => {
            console.error(
              JSON.stringify({
                level: 'error',
                msg: 'platform ontology: update not run',
                error: String(err),
              }),
            );
          },
        );
        await interruptStaleRunningTurns({ pool: options.pool });
        dispatcher.start();

        // Legacy 1180: the queue outlives a restart, but what would have started its next Turn may
        // not — the scan above enqueues no `TurnCompleted`, and agent-host is not connected yet.
        const turnQueueTick = (): void => {
          turnQueue.sweep().catch((err: unknown) => {
            console.error(
              JSON.stringify({
                level: 'error',
                msg: 'turn queue: sweep failed',
                error: String(err),
              }),
            );
          });
        };
        turnQueueTimer = setInterval(
          turnQueueTick,
          options.turnQueueSweepIntervalMs ?? DEFAULT_TURN_QUEUE_SWEEP_INTERVAL_MS,
        );
        turnQueueTimer.unref?.();
        runtime.onReady?.(turnQueueTick);

        const approvalTick = (): void => {
          expireOverduePendingApprovals(options.pool, {
            timeoutMs: options.approvalTimeoutMs,
          }).catch(onApprovalReaperError);
        };
        approvalReaperTimer = setInterval(
          approvalTick,
          options.approvalReaperIntervalMs ?? DEFAULT_APPROVAL_REAPER_INTERVAL_MS,
        );
        approvalReaperTimer.unref?.();

        // P-B1 (development-tasks.md P-B 决定 ⑤): gate instances heartbeat by re-announcing
        // (`GATE_ANNOUNCE_INTERVAL_SEC`, default 60 s in gatekeeper-base); one whose last heartbeat is
        // older than `GATE_LOST_AFTER_SEC` (default 3× that) is marked `lost`. The only liveness
        // sweep — `probeGatekeeperHealth` runs on demand from `test_gate_instance`, never here.
        const gateLivenessTick = (): void => {
          withWorkspace(
            options.pool,
            { workspaceId: SYSTEM_ACTOR_PLACEHOLDER, principalId: SYSTEM_ACTOR_PLACEHOLDER },
            (client) =>
              markLostGateInstances(
                client,
                options.gateLostAfterSeconds ?? DEFAULT_GATE_LOST_AFTER_SECONDS,
              ),
            { skipRoleSwitch: true },
          )
            .then((lost) => {
              if (lost.length > 0) {
                console.error(
                  JSON.stringify({
                    level: 'warn',
                    msg: 'gates: instances marked lost (no heartbeat)',
                    gateIds: lost,
                  }),
                );
              }
            })
            .catch((err: unknown) => {
              console.error(
                JSON.stringify({
                  level: 'warn',
                  msg: 'gates: liveness sweep failed',
                  error: String(err),
                }),
              );
            });
        };
        gateLivenessTimer = setInterval(
          gateLivenessTick,
          options.gateLivenessIntervalMs ?? DEFAULT_GATE_LIVENESS_INTERVAL_MS,
        );
        gateLivenessTimer.unref?.();

        const drainTick = async (): Promise<void> => {
          const drainable = await listDistinctExecutableGatekeepers(options.pool);
          for (const { workspaceId, gatekeeperId } of drainable) {
            try {
              await drainer.drainGatekeeper(workspaceId, SYSTEM_ACTOR_PLACEHOLDER, gatekeeperId);
            } catch (err) {
              // A benign race with another drain trigger (the outbox consumer, or an inline
              // execution from request-action-handler.ts) — see action-request-drain-consumer.ts's
              // own doc comment. One pair's race must not stop the rest of this tick's batch.
              if (err instanceof IllegalTransition) continue;
              onGatekeeperDrainError(err);
            }
          }
        };
        gatekeeperDrainTimer = setInterval(() => {
          drainTick().catch(onGatekeeperDrainError);
        }, options.gatekeeperDrainIntervalMs ?? DEFAULT_GATEKEEPER_DRAIN_INTERVAL_MS);
        gatekeeperDrainTimer.unref?.();

        // P1-3: the stale-`executing` reaper — same admin-mode `actionExecutor` the drainer above
        // already uses (`buildGatekeeperExecutionDeps`, "the single shared executor path").
        const actionRequestReaperTick = (): void => {
          reapStaleExecutingActionRequests(options.pool, actionExecutor, {
            staleAfterMs: options.staleExecutingTimeoutMs,
            onRowError: onActionRequestReaperError,
          }).catch((err: unknown) => onActionRequestReaperError('unknown', err));
        };
        actionRequestReaperTimer = setInterval(
          actionRequestReaperTick,
          options.actionRequestReaperIntervalMs ?? DEFAULT_ACTION_REQUEST_REAPER_INTERVAL_MS,
        );
        actionRequestReaperTimer.unref?.();

        if (taskDeps) {
          const taskTick = (): void => {
            runTaskReaper(taskDeps as NonNullable<typeof taskDeps>).catch(onTaskReaperError);
          };
          taskReaperTimer = setInterval(
            taskTick,
            options.taskReaperIntervalMs ?? DEFAULT_TASK_REAPER_INTERVAL_MS,
          );
          taskReaperTimer.unref?.();

          const goalDeps = {
            pool: options.pool,
            taskRuntime: taskDeps,
            options: options.goalAdvancerOptions,
            onStartError: onGoalAdvancerError,
            // S11 GO8a: a step's WorkerSpec model is checked against the catalog on every attempt.
            modelCatalog: () => readModelCatalogIds(),
          };
          const goalAdvancerTick = (): void => {
            if (goalAdvancerRunning) return;
            goalAdvancerRunning = true;
            runGoalAdvancerTick(goalDeps, { onError: (err) => onGoalAdvancerError(err) })
              .catch(onGoalAdvancerError)
              .finally(() => {
                goalAdvancerRunning = false;
              });
          };
          goalAdvancerTimer = setInterval(
            goalAdvancerTick,
            options.goalAdvancerIntervalMs ?? DEFAULT_GOAL_ADVANCER_INTERVAL_MS,
          );
          goalAdvancerTimer.unref?.();
          // C-006 TR3: scheduled tasks — each run in its own transaction, acting for its creator.
          const triggerDeps = { pool: options.pool, modelCatalog: () => readModelCatalogIds() };
          triggerTimer = setInterval(() => {
            if (triggerTimerRunning) return;
            triggerTimerRunning = true;
            runTriggerTick(triggerDeps, { onError: (err) => onGoalAdvancerError(err) })
              .catch(onGoalAdvancerError)
              .finally(() => {
                triggerTimerRunning = false;
              });
          }, options.triggerTimerIntervalMs ?? DEFAULT_TRIGGER_TIMER_INTERVAL_MS);
          triggerTimer.unref?.();
          // Legacy 364: the cleanup sweep goes on where the previous one stopped.
          const goalCleanupCursor: GoalCleanupCursor = { after: null };
          goalReconcileTimer = setInterval(() => {
            // The scan skips the runs the advancer stopped retrying (legacy 356): same limit.
            markReconcileDue(options.pool, {
              maxConsecutiveAdvanceFailures:
                options.goalAdvancerOptions?.maxConsecutiveAdvanceFailures,
            }).catch(onGoalAdvancerError);
            // S11 GO3a: a cancelled run's leftovers, on the same period.
            sweepGoalCancelCleanup(goalDeps, { cursor: goalCleanupCursor }).catch(
              onGoalAdvancerError,
            );
          }, options.goalReconcileIntervalMs ?? DEFAULT_GOAL_RECONCILE_INTERVAL_MS);
          goalReconcileTimer.unref?.();

          const reconcileCheckDeps = {
            pool: options.pool,
            gatekeeperClient,
            options: options.goalReconcileCheckOptions,
          };
          goalReconcileCheckTimer = setInterval(() => {
            if (goalReconcileCheckRunning) return;
            goalReconcileCheckRunning = true;
            runReconcileCheckTick(reconcileCheckDeps, {
              onError: (err) => onGoalAdvancerError(err),
            })
              .catch(onGoalAdvancerError)
              .finally(() => {
                goalReconcileCheckRunning = false;
              });
          }, options.goalReconcileCheckIntervalMs ?? DEFAULT_RECONCILE_CHECK_INTERVAL_MS);
          goalReconcileCheckTimer.unref?.();

          const acceptanceCheckDeps = {
            pool: options.pool,
            gatekeeperClient,
            options: options.goalAcceptanceCheckOptions,
          };
          goalAcceptanceCheckTimer = setInterval(() => {
            if (goalAcceptanceCheckRunning) return;
            goalAcceptanceCheckRunning = true;
            // S11 「门确认不存在」 B-c, RS2: the baselines first, under the same options — a run waits
            // on them before any step starts.
            runAbsenceBaselineTick(acceptanceCheckDeps, {
              onError: (err) => onGoalAdvancerError(err),
            })
              .catch(onGoalAdvancerError)
              .then(() =>
                runCheckBaselineTick(acceptanceCheckDeps, {
                  onError: (err) => onGoalAdvancerError(err),
                }),
              )
              .catch(onGoalAdvancerError)
              .then(() =>
                runAcceptanceCheckTick(acceptanceCheckDeps, {
                  onError: (err) => onGoalAdvancerError(err),
                }),
              )
              .catch(onGoalAdvancerError)
              .finally(() => {
                goalAcceptanceCheckRunning = false;
              });
          }, options.goalAcceptanceCheckIntervalMs ?? DEFAULT_ACCEPTANCE_CHECK_INTERVAL_MS);
          goalAcceptanceCheckTimer.unref?.();

          evalTrialTimer = setInterval(() => {
            if (evalTrialRunning) return;
            evalTrialRunning = true;
            runEvalTrialTick(options.pool, { onError: (err) => onEvalTrialError(err) })
              .catch(onEvalTrialError)
              .finally(() => {
                evalTrialRunning = false;
              });
          }, options.evalTrialIntervalMs ?? DEFAULT_EVAL_TRIAL_INTERVAL_MS);
          evalTrialTimer.unref?.();

          const filesKeepDeps = { pool: options.pool, supervisorClient: taskDeps.supervisorClient };
          goalFilesKeepTimer = setInterval(() => {
            if (goalFilesKeepRunning) return;
            goalFilesKeepRunning = true;
            runGoalFilesKeepTick(filesKeepDeps, { onError: (err) => onGoalAdvancerError(err) })
              .then(onGoalFilesKeepComplete)
              .catch(onGoalAdvancerError)
              .finally(() => {
                goalFilesKeepRunning = false;
              });
          }, options.goalFilesKeepIntervalMs ?? DEFAULT_GOAL_FILES_KEEP_INTERVAL_MS);
          goalFilesKeepTimer.unref?.();
        }

        // S8 W3 K2 (leftover 82): the draft-expiry sweep — `draftExpiryDays === 0` is a deliberate
        // opt-out (no timer is ever started), the same convention `outboxPruneDays === 0` already
        // established; every other value, including the compiled-in default (30), sweeps.
        const draftExpiryDays = options.draftExpiryDays ?? DEFAULT_DRAFT_EXPIRY_DAYS;
        if (draftExpiryDays > 0) {
          const draftExpiryTick = (): void => {
            if (draftExpiryRunning) return; // no overlap — see this function's own doc comment.
            draftExpiryRunning = true;
            expireDraftsOnce(options.pool, { thresholdDays: draftExpiryDays })
              .then(onDraftExpiryComplete)
              .catch(onDraftExpiryError)
              .finally(() => {
                draftExpiryRunning = false;
              });
          };
          draftExpiryTimer = setInterval(
            draftExpiryTick,
            options.draftExpiryIntervalMs ?? DEFAULT_DRAFT_EXPIRY_INTERVAL_MS,
          );
          draftExpiryTimer.unref?.();
        }

        // C-005 AT1: the attachment-expiry sweep — `attachmentExpiryIntervalMs === 0` opts out.
        const attachmentExpiryIntervalMs =
          options.attachmentExpiryIntervalMs ?? DEFAULT_ATTACHMENT_EXPIRY_INTERVAL_MS;
        if (attachmentExpiryIntervalMs > 0) {
          const attachmentExpiryTick = (): void => {
            if (attachmentExpiryRunning) return;
            attachmentExpiryRunning = true;
            expireAttachmentsOnce(options.pool)
              .then(onAttachmentExpiryComplete)
              .catch(onAttachmentExpiryError)
              .finally(() => {
                attachmentExpiryRunning = false;
              });
          };
          attachmentExpiryTimer = setInterval(attachmentExpiryTick, attachmentExpiryIntervalMs);
          attachmentExpiryTimer.unref?.();
        }

        // C-005 AT2: the attachment processor — a sweep now (what a stopped kernel left
        // `processing`), then on an interval unless `attachmentProcessingSweepIntervalMs === 0`.
        setAttachmentProcessor(attachmentProcessor);
        const attachmentProcessingSweep = (): void => {
          attachmentProcessor.sweep().catch((err: unknown) => onAttachmentProcessingError(err));
        };
        attachmentProcessingSweep();
        const attachmentProcessingSweepIntervalMs =
          options.attachmentProcessingSweepIntervalMs ??
          DEFAULT_ATTACHMENT_PROCESSING_SWEEP_INTERVAL_MS;
        if (attachmentProcessingSweepIntervalMs > 0) {
          attachmentProcessingTimer = setInterval(
            attachmentProcessingSweep,
            attachmentProcessingSweepIntervalMs,
          );
          attachmentProcessingTimer.unref?.();
        }
        // C-005 AT4c (design 7.6): the parser's health for `platform_status`, now and every 30
        // seconds — only where there is a parser (`probeParser` never throws).
        if (attachmentProcessor.parserConfigured()) {
          const attachmentParserProbe = (): void => {
            void attachmentProcessor.probeParser();
          };
          attachmentParserProbe();
          const attachmentParserProbeIntervalMs =
            options.attachmentParserProbeIntervalMs ?? DEFAULT_ATTACHMENT_PARSER_PROBE_INTERVAL_MS;
          if (attachmentParserProbeIntervalMs > 0) {
            attachmentParserProbeTimer = setInterval(
              attachmentParserProbe,
              attachmentParserProbeIntervalMs,
            );
            attachmentParserProbeTimer.unref?.();
          }
        }

        // fix/invoke-worker-wait-and-outbox-prune: `pruneDispatched` (PR #76) had nothing calling
        // it — wire it up the same "composition root holds the timer handle, start()/stop() paired"
        // way every reaper above does. `outboxPruneDays === 0` is a deliberate opt-out (no timer
        // ever starts, distinct from every other reaper here — see this file's own doc comment on
        // `outboxPruneDays`); every other value, including the compiled-in default, prunes.
        const outboxPruneDays = options.outboxPruneDays ?? DEFAULT_OUTBOX_PRUNE_DAYS;
        if (outboxPruneDays > 0) {
          const outboxPruneTick = (): void => {
            dispatcher
              .pruneDispatched(outboxPruneDays)
              .then((deleted) => onOutboxPruneComplete({ deleted }))
              .catch(onOutboxPruneError);
          };
          // First tick fires shortly after start (OUTBOX_PRUNE_INITIAL_DELAY_MS), not after a full
          // OUTBOX_PRUNE_INTERVAL_MS (6h) — see that constant's own doc comment for why pruning
          // deliberately does not follow the "wait a full interval for the first tick" convention
          // every other reaper in this file uses.
          outboxPruneInitialTimer = setTimeout(() => {
            outboxPruneTick();
            outboxPruneIntervalTimer = setInterval(
              outboxPruneTick,
              options.outboxPruneIntervalMs ?? DEFAULT_OUTBOX_PRUNE_INTERVAL_MS,
            );
            outboxPruneIntervalTimer.unref?.();
          }, OUTBOX_PRUNE_INITIAL_DELAY_MS);
          outboxPruneInitialTimer.unref?.();
        }

        // S3.8: `substrate/audit`'s periodic invariant scan (docs/development-tasks.md S3.8
        // deliverable 1). `invariantCheckIntervalMs === 0` is a deliberate opt-out (no timer ever
        // starts), the same convention `outboxPruneDays === 0` established above; every other value,
        // including the compiled-in default, runs. First tick fires shortly after start
        // (`INVARIANT_CHECK_INITIAL_DELAY_MS`), matching outbox-prune's own "do not report zero
        // series for a whole interval after every restart" reasoning, not the wait-a-full-interval
        // convention the other reapers in this file use.
        const invariantCheckIntervalMs =
          options.invariantCheckIntervalMs ?? DEFAULT_INVARIANT_CHECK_INTERVAL_MS;
        if (invariantCheckIntervalMs > 0) {
          const invariantCheckTick = (): void => {
            runInvariantChecks(options.pool)
              .then((results) => {
                options.invariantMetrics?.record(results);
                onInvariantCheckComplete(results);
              })
              .catch(onInvariantCheckError);
          };
          invariantCheckInitialTimer = setTimeout(() => {
            invariantCheckTick();
            invariantCheckIntervalTimer = setInterval(invariantCheckTick, invariantCheckIntervalMs);
            invariantCheckIntervalTimer.unref?.();
          }, INVARIANT_CHECK_INITIAL_DELAY_MS);
          invariantCheckInitialTimer.unref?.();
        }
      });
    },
    stop() {
      dispatcher.stop();
      unsubscribeTurnStarted();
      unsubscribeLinkage();
      unsubscribeTurnQueue();
      if (turnQueueTimer) {
        clearInterval(turnQueueTimer);
        turnQueueTimer = undefined;
      }
      unsubscribeTaskHandoff();
      unsubscribeActionRequestDrain();
      unsubscribeGatekeeperAddressChanged();
      unsubscribeActionRequestRouting?.();
      unsubscribeGoalWake?.();
      unsubscribeTriggerGoal?.();
      if (gateLivenessTimer) {
        clearInterval(gateLivenessTimer);
        gateLivenessTimer = undefined;
      }
      if (approvalReaperTimer) {
        clearInterval(approvalReaperTimer);
        approvalReaperTimer = undefined;
      }
      if (gatekeeperDrainTimer) {
        clearInterval(gatekeeperDrainTimer);
        gatekeeperDrainTimer = undefined;
      }
      if (actionRequestReaperTimer) {
        clearInterval(actionRequestReaperTimer);
        actionRequestReaperTimer = undefined;
      }
      if (taskReaperTimer) {
        clearInterval(taskReaperTimer);
        taskReaperTimer = undefined;
      }
      if (goalAdvancerTimer) {
        clearInterval(goalAdvancerTimer);
        goalAdvancerTimer = undefined;
      }
      if (triggerTimer) {
        clearInterval(triggerTimer);
        triggerTimer = undefined;
      }
      if (goalReconcileTimer) {
        clearInterval(goalReconcileTimer);
        goalReconcileTimer = undefined;
      }
      if (goalReconcileCheckTimer) {
        clearInterval(goalReconcileCheckTimer);
        goalReconcileCheckTimer = undefined;
      }
      if (goalAcceptanceCheckTimer) {
        clearInterval(goalAcceptanceCheckTimer);
        goalAcceptanceCheckTimer = undefined;
      }
      if (goalFilesKeepTimer) {
        clearInterval(goalFilesKeepTimer);
        goalFilesKeepTimer = undefined;
      }
      if (evalTrialTimer) {
        clearInterval(evalTrialTimer);
        evalTrialTimer = undefined;
      }
      if (draftExpiryTimer) {
        clearInterval(draftExpiryTimer);
        draftExpiryTimer = undefined;
      }
      if (attachmentExpiryTimer) {
        clearInterval(attachmentExpiryTimer);
        attachmentExpiryTimer = undefined;
      }
      if (attachmentProcessingTimer) {
        clearInterval(attachmentProcessingTimer);
        attachmentProcessingTimer = undefined;
      }
      if (attachmentParserProbeTimer) {
        clearInterval(attachmentParserProbeTimer);
        attachmentParserProbeTimer = undefined;
      }
      unsetAttachmentProcessor(attachmentProcessor);
      if (outboxPruneInitialTimer) {
        clearTimeout(outboxPruneInitialTimer);
        outboxPruneInitialTimer = undefined;
      }
      if (outboxPruneIntervalTimer) {
        clearInterval(outboxPruneIntervalTimer);
        outboxPruneIntervalTimer = undefined;
      }
      if (invariantCheckInitialTimer) {
        clearTimeout(invariantCheckInitialTimer);
        invariantCheckInitialTimer = undefined;
      }
      if (invariantCheckIntervalTimer) {
        clearInterval(invariantCheckIntervalTimer);
        invariantCheckIntervalTimer = undefined;
      }
    },
  };
}

/**
 * Parses an optional numeric env var (every one of them below is a timeout or a poll interval in
 * ms/s) — throws immediately, before opening the DB pool or binding a port, rather than letting
 * `Number(raw)` silently become `NaN` (P2-9 fix: an unvalidated `NaN` deadline turns a reaper's
 * `Date.now() + NaN` comparison and `setInterval(fn, NaN)` into a tight loop instead of a
 * misconfiguration error) — same fail-fast posture `resolveAgentRuntimeKind` already established
 * for `AGENT_RUNTIME`. Also rejects `<= 0`: every one of these is a deadline/interval, and a
 * non-positive one is the same tight-loop failure mode by a different route
 * (`setInterval(fn, 0)`). `undefined` when `raw` is `undefined` — every caller already has its own
 * compiled-in default for that case.
 */
export function parsePositiveIntEnvVar(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `${name}="${raw}" is not a positive, finite number — unset it to use the compiled-in default`,
    );
  }
  return parsed;
}

/**
 * Same fail-fast contract as {@link parsePositiveIntEnvVar} — except `0` is accepted rather than
 * rejected, since `OUTBOX_PRUNE_DAYS=0` is a deliberate "disable pruning" sentinel
 * (`CreateBackgroundServicesOptions.outboxPruneDays`'s own doc comment), not a misconfiguration a
 * caller could not possibly have meant. A negative value is still rejected — `-1` cannot mean
 * "disable" when `0` already does, so it can only be a mistake.
 */
export function parseNonNegativeIntEnvVar(
  name: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(
      `${name}="${raw}" is not a non-negative, finite number — unset it to use the compiled-in default`,
    );
  }
  return parsed;
}

/**
 * Startup fail-fast (docs/development-tasks.md: found by the web e2e workflow — a missing
 * migration, e.g. "relation \"chat_turns\" does not exist", made `interruptStaleRunningTurns`
 * throw inside `background.start()`; before this fix `main()`'s outer `.catch` just logged the
 * error and kept serving traffic with the outbox dispatcher silently never started). Awaits
 * `background.start()` (the stale-Turn recovery scan, then the outbox dispatcher + every reaper —
 * `createBackgroundServices`'s own `start()` doc comment); on failure, logs one `fatal` line and
 * terminates the process with a non-zero exit code rather than leaving the kernel running
 * degraded and unobservable (a "recovery scan throws" case is never a benign, retry-safe failure —
 * whatever migration/config problem caused it will not fix itself on the next poll tick, and the
 * process supervisor restarting the container is the correct recovery here, same as any other
 * failed liveness check).
 *
 * `log` (required — `main()` always has a real Fastify/pino logger to pass) and `exit` (defaults
 * to `process.exit`) are both injected purely so this is unit-testable with a throwing fake
 * `background.start()` and no real process kill — see index.test.ts.
 */
export async function startBackgroundServicesOrExit(
  background: Pick<BackgroundServices, 'start' | 'stop'>,
  log: { fatal: (obj: unknown, msg?: string) => void },
  exit: (code: number) => void = process.exit,
): Promise<void> {
  try {
    await background.start();
  } catch (err) {
    log.fatal(
      { err },
      'kernel startup failed: the stale-Turn recovery scan / outbox dispatcher did not start — exiting so the process supervisor restarts the kernel',
    );
    // Best-effort: clears whatever timers `start()` managed to set up before the failure (usually
    // none — the recovery scan is its own first line — but harmless either way, same
    // `background?.stop()` shutdown() already calls unconditionally elsewhere in this file).
    background.stop();
    exit(1);
  }
}

export function main(): void {
  // Fail fast on a misconfigured AGENT_RUNTIME before doing anything else (opening the DB pool,
  // binding a port).
  const kind = resolveAgentRuntimeKind();

  // Same fail-fast slot for the internal plane's root secret: a missing / empty / too-short
  // `NEXTTIME_INTERNAL_TOKEN_FILE` (default `/run/secrets/internal_token`, the compose secret
  // `internal_token`) throws `InternalTokenError` here with the path in the message — the kernel
  // never starts with the internal plane either open or unusable. `NEXTTIME_SUBNET_WORKERS`
  // (the same value the compose file gives `egress-proxy`) enables the peer rule: a request from
  // inside the Worker subnet is rejected even with the right credential (a Worker must never hold
  // one). The kernel's own credential for worker-supervisor is a separate file
  // (`loadSupervisorToken`, R-03), loaded in the same slot: required with the real runtime
  // (`AGENT_RUNTIME=agent-host`); with `AGENT_RUNTIME=fake` a missing file is tolerated (no
  // credential is sent, so worker-supervisor refuses every call — fail-closed, never open).
  const workersSubnet = process.env.NEXTTIME_SUBNET_WORKERS?.trim();
  const internalAuth: InternalPlaneAuthConfig = {
    token: loadInternalToken(),
    workersSubnet: workersSubnet ? workersSubnet : undefined,
  };
  const supervisorToken = loadSupervisorToken(process.env, { optional: kind === 'fake' });
  // Agent containers hold no Handle (interfaces/source-binding, @nexttime/shared handle-binding):
  // with `NEXTTIME_SUBNET_WORKERS` set, a request from that subnet is authenticated by the Handle
  // worker-supervisor bound to its address in `HANDLE_BINDINGS_FILE`. Without the file every such
  // request is refused (fail closed) — logged once below, since the entry agent cannot work then.
  const handleBindingsFile = process.env[HANDLE_BINDINGS_FILE_ENV]?.trim();
  let logHandleBindingsError: (err: HandleBindingFileError) => void = (err) =>
    console.error(JSON.stringify({ level: 'error', msg: err.message, reason: err.reason }));
  const sourceBinding = workersSubnet
    ? createSourceBinding({
        workersSubnet,
        reader: handleBindingsFile
          ? createFileHandleBindingReader(handleBindingsFile, (err) => logHandleBindingsError(err))
          : createHandleBindingReader({ source: { version: () => undefined, read: () => '{}' } }),
      })
    : undefined;

  // adapters/db/pool: `pg` raises idle-client failures (a Postgres restart / failover, a network
  // partition) on the Pool's 'error' event, and a checked-out client's (its transaction ended by
  // idle_in_transaction_session_timeout, a restart) on the client; `createPool` installs both
  // listeners so neither can become an uncaught exception. The sinks start as the default stderr
  // lines and are redirected to the Fastify logger as soon as `app` exists below — the pool has to
  // be built first because `createServer` takes it as a dependency. The kernel's pool carries
  // KERNEL_POOL_LIMITS (legacy 1069); the CLIs build their own pools without them.
  let onPoolIdleClientError: (err: Error) => void = logIdleClientErrorToStderr;
  let onPoolCheckedOutClientError: (err: Error) => void = logCheckedOutClientErrorToStderr;
  const pool = createKernelPool({
    onIdleClientError: (err) => onPoolIdleClientError(err),
    onCheckedOutClientError: (err) => onPoolCheckedOutClientError(err),
  });
  const requestActionAwaitDecisionTimeoutMs = parsePositiveIntEnvVar(
    'REQUEST_ACTION_AWAIT_DECISION_TIMEOUT_MS',
    process.env.REQUEST_ACTION_AWAIT_DECISION_TIMEOUT_MS,
  );
  // S3.8: constructed once here, before `createServer` — the same instance is threaded into
  // `createBackgroundServices` below (async, once its own bootstrap finishes) so the scheduler
  // tick and the `/internal/metrics` route share one live store, not two independent copies. See
  // `InvariantMetricsStore`'s own doc comment for why this cannot simply be a module-level
  // singleton instead.
  const invariantMetrics = createInvariantMetricsStore();
  // Startup fail-fast followup: flips to `true` only once `startBackgroundServicesOrExit` below
  // confirms `background.start()` actually succeeded — declared here, before `createServer`, so
  // the closure `isBackgroundReady` captures below can be handed to it.
  let backgroundReady = false;
  const app = createServer(
    {
      pool,
      // Batch D3: the capability-refusal counters (application/gateway/call-refusals.ts) after
      // the invariant metrics — both newline-terminated Prometheus text.
      renderMetrics: () => invariantMetrics.renderMetrics() + renderCallRefusalMetrics(),
    },
    {
      logger: true,
      requestActionAwaitDecisionTimeoutMs,
      internalAuth,
      sourceBinding,
      isBackgroundReady: () => backgroundReady,
    },
  );
  onPoolIdleClientError = (err) => app.log.error({ err }, 'adapters/db/pool: idle client error');
  onPoolCheckedOutClientError = (err) =>
    app.log.error({ err }, 'adapters/db/pool: checked-out client error');
  logHandleBindingsError = (err) =>
    app.log.error({ reason: err.reason, code: err.code }, 'source binding: bindings file refused');
  // Legacy 1074: an unregistered wait on another process inside a transaction, once per call site.
  setExternalCallWarningSink((line) => app.log.warn(line));
  if (sourceBinding && !handleBindingsFile) {
    app.log.error(
      `${HANDLE_BINDINGS_FILE_ENV} is not set: every request from the workers network is refused, so agent containers cannot call the kernel`,
    );
  }
  if (supervisorToken === undefined) {
    app.log.warn(
      'AGENT_RUNTIME=fake and no worker-supervisor credential file — every call to worker-supervisor will be refused (scripts/derive-internal-tokens.sh)',
    );
  }

  const port = Number(process.env.KERNEL_PORT ?? 8080);
  const host = process.env.KERNEL_BIND_ADDR ?? '0.0.0.0';
  app.listen({ port, host }).catch((err: unknown) => {
    app.log.error(err);
    process.exitCode = 1;
  });

  // Background services (the outbox dispatcher + AgentRuntime wiring) are built asynchronously
  // and only *after* the port is already opening — same "do not block the port on background
  // init" rule the pre-existing recovery-scan comment below already establishes, now also
  // covering `kind === 'agent-host'`'s async `loadHandleKeyPair()` read (PEM files off disk).
  // `background` starts `undefined` so `shutdown` (registered synchronously, before either
  // `await` below can run) is always safe to call even if a signal arrives before this IIFE
  // finishes — there is nothing to stop yet in that case.
  let background: BackgroundServices | undefined;
  const shutdown = (): void => {
    background?.stop();
    void app.close();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  void (async (): Promise<void> => {
    // S4.1 (design doc §7.11 "初始化"): with no active platform administrator, create `admin`
    // with a random temporary password written to `INITIAL_ADMIN_PASSWORD_FILE`. Never fatal — a
    // not-yet-migrated database or an unwritable directory must not take the kernel down; the
    // error line names what to fix and the API-key channel keeps working.
    try {
      await ensureInitialAdmin(pool, {
        passwordFile: process.env.INITIAL_ADMIN_PASSWORD_FILE,
        log: (line) => app.log.warn(line),
      });
    } catch (err) {
      app.log.error(
        { err },
        'initial administrator could not be prepared — password login is unavailable until this is fixed (is the database migrated, is INITIAL_ADMIN_PASSWORD_FILE writable?)',
      );
    }
    // P-A1 (docs/platform-admin-design.md §2/§4 "登录即对话"): a fresh install gets its default
    // workspace, owned by the administrator; an upgraded one adopts its single workspace as the
    // default. Its own try: a failure here must not hide, nor be hidden by, the step above.
    try {
      await ensureDefaultWorkspace(pool, { log: (line) => app.log.info(line) });
    } catch (err) {
      app.log.error(
        { err },
        'default workspace could not be prepared — create one from the console or with bootstrap.js create-workspace',
      );
    }
    // S8 W5 (leftover 65): warn loudly, once at startup, when platform_settings.defaultModules
    // names a module family this deployment's own packs/ no longer have — previously
    // a silent per-workspace skip only (application/workspace/create.ts's skippedDefaultModules).
    // Own try, same "never fatal" shape as every startup step here: a broken packs/ read
    // must not take the kernel down over a diagnostic warning.
    try {
      await checkDefaultModules(pool, { log: (line) => app.log.warn(line) });
    } catch (err) {
      app.log.error(
        { err },
        'could not check platform_settings.defaultModules against the deployment’s modules',
      );
    }

    // S2.7: `invoke_worker` needs a Handle-signing keypair regardless of `AGENT_RUNTIME` (unlike
    // `AgentHostRuntime`'s own need for one, which is `kind === 'agent-host'`-only) — the target
    // deployment mounts the `handle_key` secret into the kernel container unconditionally (the
    // deployment compose file), so this always attempts the load now rather than only for
    // `kind === 'agent-host'`. Failure is tolerated, not fatal: a local/dev/test kernel process
    // with no Handle keys configured still starts and serves chat/WS normally — only `invoke_worker`
    // (and, if `kind === 'agent-host'`, entry-Handle issuance) would be unavailable, and
    // `application/task/runtime.ts`'s `TaskRuntimeNotConfiguredError` reports that clearly, lazily,
    // the moment (if ever) someone actually calls it — see createBackgroundServices's own doc
    // comment on `DEFAULT_TASK_SUPERVISOR_URL` for the full reasoning.
    let handleKeyPair: HandleKeyPair | undefined;
    try {
      handleKeyPair = await loadHandleKeyPair();
    } catch (err) {
      if (kind === 'agent-host') throw err; // AgentHostRuntime cannot function without one.
      app.log.warn(
        { err },
        'no Handle-signing keypair configured — invoke_worker will be unavailable until one is',
      );
    }

    const entryHandleTtlSeconds = parsePositiveIntEnvVar(
      'ENTRY_HANDLE_TTL_SECONDS',
      process.env.ENTRY_HANDLE_TTL_SECONDS,
    );
    const turnAcceptedTimeoutMs = parsePositiveIntEnvVar(
      'AGENT_HOST_TURN_ACCEPTED_TIMEOUT_MS',
      process.env.AGENT_HOST_TURN_ACCEPTED_TIMEOUT_MS,
    );
    const approvalTimeoutMs = parsePositiveIntEnvVar(
      'APPROVAL_TIMEOUT_MS',
      process.env.APPROVAL_TIMEOUT_MS,
    );
    const approvalReaperIntervalMs = parsePositiveIntEnvVar(
      'APPROVAL_REAPER_INTERVAL_MS',
      process.env.APPROVAL_REAPER_INTERVAL_MS,
    );
    const gatekeeperDrainIntervalMs = parsePositiveIntEnvVar(
      'GATEKEEPER_DRAIN_INTERVAL_MS',
      process.env.GATEKEEPER_DRAIN_INTERVAL_MS,
    );
    const actionRequestReaperIntervalMs = parsePositiveIntEnvVar(
      'ACTION_REQUEST_REAPER_INTERVAL_MS',
      process.env.ACTION_REQUEST_REAPER_INTERVAL_MS,
    );
    const staleExecutingTimeoutMs = parsePositiveIntEnvVar(
      'ACTION_REQUEST_STALE_EXECUTING_TIMEOUT_MS',
      process.env.ACTION_REQUEST_STALE_EXECUTING_TIMEOUT_MS,
    );
    const taskReaperIntervalMs = parsePositiveIntEnvVar(
      'TASK_REAPER_INTERVAL_MS',
      process.env.TASK_REAPER_INTERVAL_MS,
    );
    // S11 GO3d: how long the platform keeps checking whether an action whose outcome is unknown
    // took effect before it leaves the finding to a person.
    const reconcileCheckMaxAttempts = parsePositiveIntEnvVar(
      'GOAL_RECONCILE_CHECK_MAX_ATTEMPTS',
      process.env.GOAL_RECONCILE_CHECK_MAX_ATTEMPTS,
    );
    const reconcileCheckMaxDurationMs = parsePositiveIntEnvVar(
      'GOAL_RECONCILE_CHECK_MAX_DURATION_MS',
      process.env.GOAL_RECONCILE_CHECK_MAX_DURATION_MS,
    );
    // S11 GO4a: how long the platform keeps observing a goal's acceptance check before the goal
    // pauses for its requester.
    const acceptanceCheckMaxAttempts = parsePositiveIntEnvVar(
      'GOAL_ACCEPTANCE_CHECK_MAX_ATTEMPTS',
      process.env.GOAL_ACCEPTANCE_CHECK_MAX_ATTEMPTS,
    );
    const acceptanceCheckMaxDurationMs = parsePositiveIntEnvVar(
      'GOAL_ACCEPTANCE_CHECK_MAX_DURATION_MS',
      process.env.GOAL_ACCEPTANCE_CHECK_MAX_DURATION_MS,
    );
    // S11 GO5c: how many goals one requester may have waiting to be confirmed — read per proposal
    // by `propose_goal`; parsed here once so a bad value stops the kernel at start.
    maxProposedGoalsPerRequester(process.env.GOAL_MAX_PROPOSED_PER_REQUESTER);
    // S11 AA1: the admin agent's switch — read per call (application/admin-agent); parsed here
    // once so a mistyped value stops the kernel at start instead of leaving it silently off.
    adminAgentEnabled(process.env.ADMIN_AGENT_ENABLED);
    // S11 AA5a-2 (F6): how many rejections, within how many days, close a target workspace to an
    // administrator's admin agent — read per proposal; parsed here once so a mistyped value stops
    // the kernel at start.
    adminProposalRejectionBreaker();
    const outboxPruneDays = parseNonNegativeIntEnvVar(
      'OUTBOX_PRUNE_DAYS',
      process.env.OUTBOX_PRUNE_DAYS,
    );
    const outboxPruneIntervalMs = parsePositiveIntEnvVar(
      'OUTBOX_PRUNE_INTERVAL_MS',
      process.env.OUTBOX_PRUNE_INTERVAL_MS,
    );
    // S8 W3 K2 (leftover 82) — `0` is a deliberate opt-out, same convention as OUTBOX_PRUNE_DAYS.
    const draftExpiryDays = parseNonNegativeIntEnvVar(
      'DRAFT_EXPIRY_DAYS',
      process.env.DRAFT_EXPIRY_DAYS,
    );
    const draftExpiryIntervalMs = parsePositiveIntEnvVar(
      'DRAFT_EXPIRY_INTERVAL_MS',
      process.env.DRAFT_EXPIRY_INTERVAL_MS,
    );
    // C-005 AT1 — `0` is a deliberate opt-out (same convention as OUTBOX_PRUNE_DAYS).
    const attachmentExpiryIntervalMs = parseNonNegativeIntEnvVar(
      'ATTACHMENT_EXPIRY_INTERVAL_MS',
      process.env.ATTACHMENT_EXPIRY_INTERVAL_MS,
    );
    // C-005 AT4c: the attachment parser, on the socket compose mounts read-only into the kernel —
    // none when unset. The parse time is the parser's own (`ATTACHMENT_PARSE_TIMEOUT_MS`, the same
    // value compose gives both); the kernel waits a margin longer, so a slow file is the parser's
    // `timed_out`. A bad value stops the kernel at start.
    const attachmentParserSocket = process.env.ATTACHMENT_PARSER_SOCKET?.trim();
    const attachmentParser = attachmentParserSocket
      ? createAttachmentParserClient({
          socketPath: attachmentParserSocket,
          readTimeoutMs: attachmentParseReadTimeoutMs(
            attachmentParseTimeoutMs(process.env.ATTACHMENT_PARSE_TIMEOUT_MS),
          ),
        })
      : null;
    // `0` is a deliberate opt-out (same convention as OUTBOX_PRUNE_DAYS), not a misconfiguration —
    // parseNonNegativeIntEnvVar, not parsePositiveIntEnvVar.
    const invariantCheckIntervalMs = parseNonNegativeIntEnvVar(
      'INVARIANT_CHECK_INTERVAL_MS',
      process.env.INVARIANT_CHECK_INTERVAL_MS,
    );

    // STATUS leftover 83 (CI `invoke_worker` path, test-only): `FAKE_INVOKE_WORKER=1` — set only
    // in deploy/ci/env.ci.template, never a real deployment's `.env` — swaps the real HTTP
    // `TaskSupervisorClient` for `FakeTaskSupervisorClient` and wires `FakeAgentRuntime`'s own
    // `onDelegate` (fake-invoke-worker.ts's own doc comment has the full design). Double-gated on
    // `kind === 'fake'` and a Handle keypair actually being configured — the flag alone does
    // nothing under `AGENT_RUNTIME=agent-host` (a real entry Handle already makes `invoke_worker`
    // reachable there, `scripts/accept_s2.sh`'s own job) or with no Handle keys at all (same
    // "invoke_worker unavailable" fallback every other kernel process without one already has).
    let fakeTaskSupervisorClient: FakeTaskSupervisorClient | undefined;
    let fakeAgentRuntimeOnDelegate:
      | ((input: StartTurnInput) => Promise<FakeDelegateOutcome>)
      | undefined;
    // S11 AA4d (AA4 plan F9): under the same flag and gates, an admin agent Turn carrying
    // `FAKE_ADMIN_PROPOSE_MARKER` proposes through the real dispatch with the Turn's own admin
    // agent Handle (fake-admin-propose.ts) — the admin agent journey without pi.
    let fakeAgentRuntimeOnAdminPropose:
      | ((input: StartTurnInput) => Promise<FakeAdminProposeOutcome>)
      | undefined;
    // S11 AA5g: and `FAKE_ADMIN_PROPOSE_PACK_MARKER` proposes a pack install the same way.
    let fakeAgentRuntimeOnAdminProposePack:
      | ((input: StartTurnInput) => Promise<FakeAdminProposeOutcome>)
      | undefined;
    // C-006 TR3c: and an entry Turn carrying `FAKE_TRIGGER_PROPOSE_MARKER` proposes a scheduled
    // task through the real dispatch with the person's entry Handle (fake-trigger-propose.ts).
    let fakeAgentRuntimeOnTriggerPropose:
      | ((input: StartTurnInput) => Promise<FakeProposeOutcome>)
      | undefined;
    if (process.env.FAKE_INVOKE_WORKER === '1' && kind === 'fake' && handleKeyPair) {
      fakeTaskSupervisorClient = new FakeTaskSupervisorClient({
        pool,
        onReportError: (err: unknown) => app.log.error(err),
      });
      fakeAgentRuntimeOnDelegate = createFakeDelegateHandler({
        pool,
        privateKey: handleKeyPair.privateKey,
        supervisorClient: fakeTaskSupervisorClient,
      });
      fakeAgentRuntimeOnAdminPropose = createFakeAdminProposeHandler({
        pool,
        privateKey: handleKeyPair.privateKey,
      });
      fakeAgentRuntimeOnAdminProposePack = createFakeAdminProposePackHandler({
        pool,
        privateKey: handleKeyPair.privateKey,
      });
      fakeAgentRuntimeOnTriggerPropose = createFakeTriggerProposeHandler({
        pool,
        privateKey: handleKeyPair.privateKey,
      });
      app.log.warn(
        "FAKE_INVOKE_WORKER=1: invoke_worker, the entry agent's propose_trigger and the admin agent's propose_admin_proposal / propose_pack_install are scripted (no real worker-supervisor spawn, no pi) — never set this outside CI",
      );
    }

    background = createBackgroundServices({
      pool,
      supervisorUrl: process.env.SUPERVISOR_URL,
      // The kernel's own credential for worker-supervisor (R-03), loaded above — never the root.
      supervisorAuthorizationHeader:
        supervisorToken !== undefined ? internalAuthorizationHeader(supervisorToken) : undefined,
      taskSupervisorClient: fakeTaskSupervisorClient,
      fakeAgentRuntimeOnDelegate,
      fakeAgentRuntimeOnAdminPropose,
      fakeAgentRuntimeOnAdminProposePack,
      fakeAgentRuntimeOnTriggerPropose,
      taskReaperIntervalMs,
      onTaskReaperError: (err: unknown) => app.log.error(err),
      onGoalAdvancerError: (err: unknown) => app.log.error(err),
      onEvalTrialError: (err: unknown) => app.log.error(err),
      onGoalFilesKeepComplete: (result: GoalFilesKeepTickResult) => {
        if (result.notOwned.length > 0) {
          app.log.error(
            { taskIds: result.notOwned },
            "goal files keep: Task directories not marked as their goal run's",
          );
        }
        if (result.tasks > 0) {
          app.log.info(
            { tasks: result.tasks, byState: result.byState },
            'goal files keep complete',
          );
        }
      },
      kind,
      handleKeyPair,
      kernelLlmUrl: process.env.KERNEL_LLM_URL,
      entryHandleTtlSeconds,
      turnAcceptedTimeoutMs,
      approvalTimeoutMs,
      approvalReaperIntervalMs,
      onApprovalReaperError: (err: unknown) => app.log.error(err),
      onOutboxError: (err: unknown) => logOutboxError(app.log, err),
      gatekeeperDrainIntervalMs,
      onGatekeeperDrainError: (err: unknown) => app.log.error(err),
      actionRequestReaperIntervalMs,
      staleExecutingTimeoutMs,
      goalReconcileCheckOptions: {
        ...(reconcileCheckMaxAttempts !== undefined
          ? { maxAttempts: reconcileCheckMaxAttempts }
          : {}),
        ...(reconcileCheckMaxDurationMs !== undefined
          ? { maxDurationMs: reconcileCheckMaxDurationMs }
          : {}),
      },
      goalAcceptanceCheckOptions: {
        ...(acceptanceCheckMaxAttempts !== undefined
          ? { maxAttempts: acceptanceCheckMaxAttempts }
          : {}),
        ...(acceptanceCheckMaxDurationMs !== undefined
          ? { maxDurationMs: acceptanceCheckMaxDurationMs }
          : {}),
      },
      onActionRequestReaperError: (actionRequestId: string, err: unknown) =>
        app.log.error({ actionRequestId, err }),
      outboxPruneDays,
      outboxPruneIntervalMs,
      onOutboxPruneError: (err: unknown) => app.log.error(err),
      onOutboxPruneComplete: ({ deleted }: { deleted: number }) =>
        app.log.info({ deleted }, 'outbox prune complete'),
      draftExpiryDays,
      draftExpiryIntervalMs,
      onDraftExpiryError: (err: unknown) => app.log.error(err),
      onDraftExpiryComplete: ({ expired }: { expired: number }) =>
        app.log.info({ expired }, 'draft expiry sweep complete'),
      attachmentExpiryIntervalMs,
      onAttachmentExpiryError: (err: unknown) => app.log.error(err),
      onAttachmentExpiryComplete: ({ expired }: { expired: number }) =>
        app.log.info({ expired }, 'attachment expiry sweep complete'),
      // Which file and the error's kind alone: a constraint's `detail` carries the row, a
      // worksheet's name among it.
      onAttachmentProcessingError: (err: unknown, candidate?: ProcessingCandidate) =>
        app.log.error(processingErrorLogEntry(err, candidate), 'attachment processing failed'),
      onAttachmentProcessingFailure: (candidate: ProcessingCandidate, reason: string) =>
        app.log.warn(
          { workspaceId: candidate.workspaceId, attachmentId: candidate.attachmentId, reason },
          'attachment could not be read: failed',
        ),
      attachmentParser,
      // I-AP6: the kind alone — never a word of the answer, which may echo the file.
      onAttachmentParserBadAnswer: (
        candidate: ProcessingCandidate,
        kind: Extract<AttachmentParseAttempt, { kind: 'bad_answer' }>['why'],
      ) =>
        app.log.error(
          { workspaceId: candidate.workspaceId, attachmentId: candidate.attachmentId, kind },
          'attachment parser answer unusable: failed',
        ),
      invariantCheckIntervalMs,
      invariantMetrics,
      onInvariantCheckError: (err: unknown) => app.log.error(err),
      // Task brief: "logs a structured line per violated invariant" — a clean tick (every check
      // at violations: 0) logs nothing here; `invariantMetrics.record()` above (called
      // unconditionally by createBackgroundServices's own tick) is what keeps /internal/metrics
      // current either way.
      onInvariantCheckComplete: (results: readonly InvariantCheckResult[]) => {
        for (const result of results) {
          if (result.violations > 0) {
            app.log.warn(
              { invariant: result.invariant, violations: result.violations, sample: result.sample },
              'invariant check violated',
            );
          }
        }
      },
    });

    // A request that races the still-in-flight recovery scan is not unsafe — the partial unique
    // index (migrations/core/0008_chat_messages.sql) still prevents two Turns from ever running
    // for the same Chat at once regardless of how far recovery has gotten. `GET /api/health`
    // reports 503 `{status:'starting'}` for the whole duration of this await (`isBackgroundReady`
    // above) — a caller polling health during a slow recovery scan sees "not ready", never a false
    // "ok". `startBackgroundServicesOrExit` itself never rejects: a throwing recovery scan or
    // dispatcher-start failure exits the process from inside it (startup fail-fast followup,
    // docs/development-tasks.md) rather than reaching the `.catch` below.
    await startBackgroundServicesOrExit(background, app.log);
    backgroundReady = true;
  })().catch((err: unknown) => {
    // Reached only by a failure *before* `background` was even constructed (e.g. `kind ===
    // 'agent-host'`'s `loadHandleKeyPair()` rethrow above) — `startBackgroundServicesOrExit`
    // handles every failure from that point on by exiting directly, so this is still a genuine
    // "the kernel cannot serve correctly" condition, not a benign one either.
    app.log.fatal(
      { err },
      'kernel startup failed before background services were constructed — exiting',
    );
    process.exit(1);
  });
}

const isMainModule =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  main();
}
