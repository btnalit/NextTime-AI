import {
  IllegalTransition,
  actionTargetOf,
  getCapability,
  namesASecretField,
} from '@nexttime/shared';
import type {
  ActionRequestFailureKind,
  ActionRequestStatus,
  ActionTarget,
  CapabilityChannel,
  CapabilityScope,
  Role,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import type { PoolLike } from '../../adapters/db/pool.js';
import { type GatekeeperClient, gateAbsenceOf } from '../../adapters/gatekeeper-client/index.js';
import {
  findWorkerRunBySessionId,
  lockGoalStepForNewWork,
  readEarlierSegmentWorkerRuns,
  readHandleObserveExclusions,
  readTaskGoalStep,
  recordWorkerGateObservation,
} from '../../application/task/index.js';
import type { WorkerRunRow } from '../../application/task/index.js';
import {
  readAgentPolicy,
  readAgentProfile,
  resolveAutoApproveLow,
} from '../../governance/agent-profile/index.js';
import type {
  ActionRequestRow,
  ActionRequestWaitingState,
  ApprovalDrainer,
} from '../../governance/approval/index.js';
import {
  NO_OPERATION_DEFINITION,
  awaitActionRequestResolution,
  getActionRequest,
  readActionRequestWaitingStates,
  readQueueBlockers,
  requestAction,
  shownAuditReason,
} from '../../governance/approval/index.js';
import {
  ADMIN_AGENT_SESSION_KIND,
  hasActiveGrant,
  holdCallerHandle,
  listActiveGrantResourceScopes,
  lockIssuingAuthority,
  roleMayUseCapability,
} from '../../governance/capability/index.js';
import {
  GatekeeperNotFoundError,
  OperationNotFoundError,
  SYSTEM_ACTOR_PLACEHOLDER,
  getGatekeeper,
  getOperation,
  getOrCreateGatekeeperServicePrincipal,
  getPublishedOperation,
  hasDeprecatedOperation,
  mcpAutoApproveAllowed,
  operationRecordDigest,
  operationVisibleTo,
} from '../../governance/gatekeepers/index.js';
import type { GatekeeperRecord, OperationRecord } from '../../governance/gatekeepers/index.js';
import { GATEKEEPER_RESOURCE_SCOPE_KEY } from '../../governance/policy/index.js';
import {
  quotedName,
  redactSuspectedSecrets,
  reviewObserveParams,
  scrubSecretLiteralsIn,
  secretFieldLiterals,
} from '../../governance/redaction/index.js';
import { queryAudit } from '../../substrate/audit/index.js';
import { endActivity, startActivity } from '../../substrate/epistemic/index.js';
import {
  externalCallInTransaction,
  guardExternalPort,
} from '../../substrate/tx-external-call/index.js';
import type { GatekeeperPlatformPolicy, ObserveRefusal } from '../gates/index.js';
import {
  NO_OBSERVE_EXCLUSIONS,
  narrowScopeToExecutableGates,
  observeRefusal,
  operationPlatformStatus,
  platformTrustOf,
  readExecuteAccess,
  readGatekeeperPlatformPolicy,
} from '../gates/index.js';
import type { WithTransactionFn } from './action-executor.js';
import {
  createAdminWithTransaction,
  deriveDefaultIdempotencyKey,
  scopeExplicitIdempotencyKey,
} from './action-executor.js';
import { reconciliationOf, toWireActionRequest } from './action-request-wire.js';
import {
  ForbiddenError,
  type OperationDisabledCutoff,
  OperationDisabledError,
} from './authorize.js';
import type { CapabilityHandler, CapabilityHandlerResult } from './capability-handler.js';
import { resolveGateTarget } from './gate-target.js';
import { writeObservedFacts } from './observed-facts.js';

/**
 * application/gateway/request-action-handler: the `request_action` capability (design doc
 * §5.1.4/§7.4/§8.1; docs/development-tasks.md S2.4), as a **two-phase** handler
 * (`CapabilityHandlerResult.afterCommit` — dispatch.ts's own doc comment has the general
 * contract).
 *
 * **Why two phases** (coordinator review, PR #42): `dispatchCapability` runs a handler inside one
 * `withWorkspace` transaction that only commits *after* the handler returns. A single-phase
 * `request_action` that both creates the ActionRequest row *and* waits for it to be approved (or
 * executes it) inside that same call therefore has two real bugs, not just a documented cost:
 * (a) polling the row on the *same uncommitted transaction* for up to `awaitDecisionTimeoutMs` —
 * the row is invisible to every other connection, so a human's `approve()` (a separate request, a
 * separate transaction) can never see it; the wait can only ever time out. (b) for `auto_approved`,
 * calling the gate's `apply` — a real external side effect — while the ActionRequest, its audit
 * row, and the Activity are all still uncommitted: if anything after `apply` fails, the effect
 * happened with **no durable record** (I7/I11), and the row's own `executing` transition was never
 * visible to the drain consumer that fires on the *committed* `ActionRequestUpdated{auto_approved}`
 * event either.
 *
 * The fix: phase 1 (this handler function, still inside dispatch.ts's transaction) only ever
 * *resolves* the ActionRequest — creates it via `requestAction` (I6/I11: this call already writes
 * its own row + audit + outbox atomically), throws for `denied`, and otherwise returns
 * `{id, status, ...}` (§2 identity — `toWireActionRequest`) plus an `afterCommit` continuation. Phase 2 (`afterCommit`, run by
 * dispatch.ts only once the phase-1 transaction has committed) does everything that either waits
 * for another connection's write to become visible or performs a real external effect — and it
 * never holds one of *its own* transactions across either a wait or a gate call: every DB write
 * below opens its own short-lived admin-mode transaction (`createAdminWithTransaction`, the same
 * one the periodic drain tick and the outbox consumer already use), and `apply` always runs
 * outside all of them.
 *
 * **Decision table** (`R` = phase 1, in dispatch.ts's transaction; `A` = phase 2, `afterCommit`,
 * post-commit, short transactions only):
 *
 *   - draft/unknown Operation (I17 unclassified)   → R: `requestAction` with
 *     `blast_radius=medium, auto_approvable=false, await_decision=true` → always resolves
 *     `pending_approval` (never `auto_approved`/`denied` for a truly unclassified request, since
 *     `operationAutoApprovable=false` forces `require_approval` in `governance/policy/engine.ts`
 *     regardless of workspace policy) → falls into the same `A` path as any other
 *     `pending_approval && awaitDecision` row below.
 *   - `mode: 'observe'`                            → R only: calls the gate's `observe` directly
 *     inside an Activity, writes `observedFacts`, returns the final result — no ActionRequest, no
 *     `afterCommit` (a read has no "effect with no record" risk; if the write of the observed
 *     Facts itself fails, the whole phase-1 transaction rolls back cleanly, which is correct).
 *   - `mode: 'execute'`, resolves `denied`          → R returns `{id, status:'denied', ...}`
 *     + `afterCommit`; A: throws `ActionRequestDeniedError` (403) — deferred past commit (P2-1
 *     fix) so the denied row/audit/outbox survive, rather than a synchronous R-side throw rolling
 *     them back along with dispatch.ts's own transaction.
 *   - `mode: 'execute'`, resolves `auto_approved`   → R returns `{id, status, ...}` +
 *     `afterCommit`; A: `tryExecuteInline` (see below) runs immediately.
 *   - `mode: 'execute'`, resolves `pending_approval`, `awaitDecision: false` → R returns
 *     `{id, status, ...}` + `afterCommit`; A: `simulateForApprovalCard` asks the gate's read-only
 *     `simulate` and returns `{...toWireActionRequest(actionRequest), status:'pending_approval',
 *     simulate}` (legacy 1074: never inside the request's transaction, which holds locks a
 *     suspension, an address change or a revocation waits on).
 *   - `mode: 'execute'`, resolves `pending_approval`, `awaitDecision: true` → R returns
 *     `{id, status, ...}` + `afterCommit`; A: `pollAndExecute` polls (short transactions)
 *     until the row leaves `pending_approval`/`approved` decisively or `awaitDecisionTimeoutMs`
 *     elapses — `approved`/`auto_approved` within budget → executes via `tryExecuteInline`;
 *     `rejected`/`expired` → returned as-is; already `executed`/`failed` (a concurrent drain beat
 *     us to it) → reads the stored outcome back; timed out → `{status:'pending_approval'}` if
 *     still undecided, or `{status:'approved'}`/`{status:'auto_approved'}` (execution left to the
 *     already-wired async drain paths — the outbox consumer / periodic tick, `packages/kernel/src/
 *     index.ts`) if a decision landed but we ran out of budget to also finish executing it, or the
 *     drainer's own "遇 pending 停" ordering left it queued behind an earlier row.
 *
 * **Routed through the drainer, not a direct `ActionExecutor` call** (`tryExecuteInline`, P2-2
 * fix, review job 652a4abc: "inline execution bypasses drainer ordering"): phase 2 calls
 * `ApprovalDrainer.drainGatekeeper` — the same per-Gatekeeper single-flight, ascending, "遇
 * pending 停" queue the outbox consumer and the periodic tick already go through — rather than
 * `startActionRequestExecution` + `ActionExecutor.execute` directly, so a Worker's own inline
 * `auto_approved`/approved-within-budget request can never jump ahead of an earlier
 * `pending_approval` row on the same Gatekeeper. `drainGatekeeper`'s own loop has no per-row
 * `try/catch`, so a benign race with *any* other concurrent drain trigger winning
 * `startActionRequestExecution` on some row in the queue (not necessarily ours) surfaces as
 * `IllegalTransition` here — swallowed, since it means "the queue is being worked by someone else
 * right now". Either way, `tryExecuteInline` always finishes by reading back *this* row's own
 * actual status: `executed`/`verified`/`failed` reads the stored outcome
 * (`markActionRequestExecuted`/`markActionRequestFailed`'s own `resultMetadata`/`reason` payload —
 * `readTerminalOutcome` below); `approved`/`auto_approved` behind an earlier `pending_approval` row
 * reports that status as-is (nothing is currently executing it); otherwise (a concurrent execution
 * genuinely in flight, or the drainer's own single-flight lock skipped this call while another
 * in-flight drain handles it) `awaitConcurrentExecution` waits briefly rather than retrying `apply`
 * itself (a real retry after a genuine failure could double-run a non-idempotent effect — only the
 * gate's own idempotency store, keyed by `actionRequestId`, is trusted to dedupe `apply`).
 *
 * **Idempotency** (P1-1 fix, review job 652a4abc lane3/lane2): `requestActionHandler` always
 * derives an idempotency key before calling `requestAction` — an explicit `idempotencyKey` param,
 * scoped to `(workspace, on_behalf_of, sid)` (`action-executor.ts`'s `scopeExplicitIdempotencyKey`
 * — the DB's own unique index is only workspace-scoped); or, when omitted, a default derived from
 * `(sid|principal, gatekeeperId, operation, stable params hash)`
 * (`deriveDefaultIdempotencyKey`). A retry — from a caller-side timeout, an aborted connection, or
 * simple redelivery — that reuses the same key returns the *existing* row instead of creating a
 * second one (`governance/approval/request-action.ts` owns the storage half: partial unique
 * indexes plus a SAVEPOINT-guarded INSERT for the concurrent-callers case). The two kinds differ
 * in how long they dedupe (2026-10-02 review R-53, decision D-12): an explicit key replays its row
 * whatever its status — the caller asked for exactly-once; the derived default replays only a row
 * still in flight, so once that row is terminal (`executed`, `failed`, `rejected`, `expired`, …)
 * an identical call is a new intent with a new row. S11 GO3c (I-G4): a request from a Worker whose
 * Task runs for a goal step carries the step's own identity instead of either key — (step,
 * Gatekeeper, Operation, params digest), applied by `requestAction` from the `stepRunId` it is given
 * — so a later attempt of the step replays what an earlier one already ran, and a request of an
 * Operation the step holds an unreconciled outcome-unknown request of is refused (409, audited by
 * dispatch.ts). Because of this, the
 * decision table above is necessary but not sufficient — `runGovernedRequest`'s switch handles
 * every `ActionRequestStatus`, not just the three a *fresh* resolution can produce, since a replay
 * can return a row already carried to any status (including terminal) by an earlier call.
 */

// Re-exported for `application/gateway/index.ts`'s existing consumers; the class itself now lives
// with the module that owns Gatekeeper Objects (`governance/gatekeepers/registry.ts`) so
// `governance/connections` throws the very same class and one `instanceof` maps it on both
// transports.
export { GatekeeperNotFoundError };

/** I7/§8.1 "denied → 403-shaped result": a policy `deny` decision (the requester's Handle scope
 *  does not cover this Gatekeeper) is a real authorization failure, not a domain outcome the
 *  caller reads out of a 200 response body — extends `ForbiddenError` so every existing generic
 *  403 mapping (HTTP/WS) picks it up unchanged, same convention as `MetaOntologyWriteForbiddenError`. */
export class ActionRequestDeniedError extends ForbiddenError {
  readonly actionRequestId: string;
  constructor(actionRequestId: string) {
    super(`ActionRequest ${actionRequestId} was denied by policy`);
    this.name = 'ActionRequestDeniedError';
    this.actionRequestId = actionRequestId;
  }
}

/** Legacy 232: `request_action` naming nothing this gate could run — no Operation by that name on
 *  the gate (none, or only discarded drafts), or only a `deprecated` one. Such a request could never
 *  execute (the executor refuses a request made against no definition, legacy K / review of #538),
 *  so it is refused at the boundary instead of becoming a `pending_approval` row whose action name
 *  — any caller-chosen string — lands in approvers' queues and the audit log. 404, its own code.
 *  The message and `details` never echo the requested name: the caller already has it, and an error
 *  body is no place for a caller-chosen string either. */
export class UnknownOperationError extends Error {
  readonly code = 'unknown_operation' as const;
  readonly details: {
    readonly gatekeeperId: string;
    readonly operationStatus: 'none' | 'deprecated';
  };
  constructor(gatekeeperId: string, operationStatus: 'none' | 'deprecated') {
    super(
      operationStatus === 'deprecated'
        ? `request_action: the requested Operation on gatekeeper ${gatekeeperId} is deprecated — nothing was requested. Call list_allowed_operations for what this gate runs now.`
        : `request_action: gatekeeper ${gatekeeperId} has no Operation by the requested name — nothing was requested. Call list_allowed_operations for what this gate runs.`,
    );
    this.name = 'UnknownOperationError';
    this.details = { gatekeeperId, operationStatus };
  }
}

export interface RequestActionHandlerDeps {
  readonly gatekeeperClient: GatekeeperClient;
  /** P2-2 fix (review job 652a4abc: "inline execution bypasses drainer ordering"): phase 2 no
   *  longer calls an `ActionExecutor` directly — it routes every execution attempt through this
   *  `ApprovalDrainer` (`drainGatekeeper`), the same per-Gatekeeper single-flight, ascending,
   *  "遇 pending 停" queue every other execution trigger (the outbox consumer, the periodic tick)
   *  already goes through, so a Worker's own inline `auto_approved`/`await_decision:true` request
   *  can never jump ahead of an earlier `pending_approval` row on the same Gatekeeper. Built by
   *  the composition root from the same `buildGatekeeperExecutionDeps` construction
   *  `createBackgroundServices` uses for its own drainer — "the single shared executor path"
   *  (coordinator review) now means *one definition of how to build the pieces*, materialized as
   *  two behaviorally-identical `ApprovalDrainer` instances (this one built synchronously in
   *  `createServer()`, the other once `createBackgroundServices` finishes its own async bootstrap)
   *  — the same split `buildGatekeeperExecutionDeps`'s own doc comment already documents for
   *  `ActionExecutor`. */
  readonly drainer: ApprovalDrainer;
  /** `await_decision:true`'s poll timeout — default 25s (P1-1 fix, review job 652a4abc: kept
   *  below `packages/platform-extension/src/kernel-client.ts`'s `DEFAULT_KERNEL_CLIENT_TIMEOUT_MS`
   *  (30s) so `request_action` itself always resolves — with `{status:'pending_approval'|
   *  'approved', actionRequestId}` if the decision/execution has not landed yet — *before* the
   *  Worker's own HTTP client would time out and retry; a 90s default let the client's 30s
   *  timeout fire first, and an unmarked retry used to create a second ActionRequest (now
   *  prevented independently by the idempotency key below, but the tighter default avoids relying
   *  on that alone). */
  readonly awaitDecisionTimeoutMs?: number;
}

const DEFAULT_AWAIT_DECISION_TIMEOUT_MS = 25_000;
/** How long `tryExecuteInline` waits for a *concurrent* execution (the race-loss path) to reach a
 *  terminal state before giving up — deliberately short: the winner is actively executing right
 *  now, not waiting on a human, so this should resolve in well under a second in the ordinary
 *  case. If the winner crashed mid-flight, the periodic drain tick (packages/kernel/src/index.ts)
 *  eventually re-drains the row — this function does not wait for that. */
const CONCURRENT_EXECUTION_WAIT_TIMEOUT_MS = 10_000;
const PHASE2_POLL_INTERVAL_MS = 200;

/** The seam `packages/kernel/src/index.ts` (composition root) uses to wire in the real
 *  `GatekeeperClient`/`ActionExecutor` — same "module-level singleton set once at startup" shape
 *  `handlers.ts` already uses for `AgentRuntime` (`setAgentRuntimeForHandlers`). */
let deps: RequestActionHandlerDeps | undefined;

export function setRequestActionDeps(next: RequestActionHandlerDeps): void {
  // Legacy 1074: checked where it enters (substrate/tx-external-call), fakes included.
  deps = { ...next, gatekeeperClient: guardExternalPort(next.gatekeeperClient, 'gatekeeper') };
}

function requireDeps(): RequestActionHandlerDeps {
  if (!deps) {
    throw new Error(
      'request_action: gatekeeper dependencies are not wired — call setRequestActionDeps() from the composition root',
    );
  }
  return deps;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// -------------------------------------------------------------------------------------------
// observe path — phase 1 only (see module doc comment: no durable-record risk in a read).
// -------------------------------------------------------------------------------------------

/** Best-effort, on a SAVEPOINT — a failure here must never surface as the calling gate operation's
 *  own error, and (unlike a bare try/catch) must not leave `client`'s transaction aborted for every
 *  query after it (a real SQL error inside a Postgres transaction poisons it until the failing
 *  statement is rolled back to a savepoint — the same reason `application/task/result.ts`'s own
 *  per-Fact `savepoint result_fact` exists). Only ever called for a genuine WorkerRun caller
 *  (`workerRun` is `undefined` for a human, entry, interactive or service caller — both
 *  `runObserve` call sites, `observe_operation` and `request_action`'s observe branch, resolve it
 *  from the calling Handle's `sid`; worker mode calls the former since leftover 98). */
async function recordWorkerGateObservationSafely(
  client: PoolClient,
  workspaceId: string,
  workerRun: WorkerRunRow | undefined,
  onBehalfOf: string,
  gatekeeper: GatekeeperRecord,
  operationName: string,
  mode: 'observe' | 'execute',
  status: string,
  payload: unknown,
): Promise<void> {
  if (!workerRun?.agentPrincipalId) return;
  await client.query('savepoint gate_observation');
  try {
    await recordWorkerGateObservation(client, workspaceId, {
      taskId: workerRun.taskId,
      workerRunId: workerRun.id,
      agentPrincipalId: workerRun.agentPrincipalId,
      ownerPrincipalId: onBehalfOf,
      gatekeeperId: gatekeeper.gatekeeperId,
      gateName: gatekeeper.name,
      operation: operationName,
      mode,
      status,
      payload,
    });
    await client.query('release savepoint gate_observation');
  } catch (err) {
    await client.query('rollback to savepoint gate_observation');
    await client.query('release savepoint gate_observation');
    console.error(
      `[kernel] recordWorkerGateObservation failed (workerRunId=${workerRun.id}, ` +
        `gatekeeperId=${gatekeeper.gatekeeperId}, operation=${operationName}): ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** One observation, for both ways in (`observe_operation`, `request_action`'s observe branch),
 *  once the caller may observe `published`. First the params' credential review (legacy 175,
 *  governance/redaction's `reviewObserveParams`): a literal credential (a JWT, a vendor key, a
 *  Bearer token, …) is refused before the Activity starts or the gate is called; any other
 *  suspected value — under a secret-named field, or query text that only mentions one — is
 *  recorded in the audit row (`auditPayload.credentialReview`). The gate is told which definition
 *  was published (legacy K) and refuses the call if it runs another.
 *
 *  The Activity records which Task's Worker made the call — `triggeredByTaskId`, `null` for a
 *  caller that is not a WorkerRun (S11 GO4c): a goal's fact check takes the Facts this observation
 *  confirms as evidence only when the Task is not one of that goal's (goal/0007), and the record
 *  never changes once written (core/0046). An admin agent's call (`adminAgentSessionId`, dispatch
 *  sets it after the authority check) also records `sessionKind: admin_agent` and its `sessionId`
 *  (S11 AA4-0, legacy 584): the Activity's Principal is the administrator's own, so without them
 *  the Facts it writes read as the administrator's own observation; only the audit row told them
 *  apart.
 *
 *  S11 「门确认不存在」 A: a gate that answers the call as absent — the target answered with what
 *  the published definition declares means "does not exist" — is taken at its word only when that
 *  definition declares it (`gateAbsenceOf`; anything in `data` is never read as absence). The
 *  result then says `absent` (the target's status or exit status), with `data: null` and no Facts
 *  written, and the audit row and the WorkerRun's record of the call say so too. */
async function runObserve(
  client: PoolClient,
  workspaceId: string,
  gatekeeper: GatekeeperRecord,
  published: OperationRecord,
  operationParams: unknown,
  onBehalfOf: string,
  workerRun: WorkerRunRow | undefined,
  adminAgentSessionId: string | undefined,
): Promise<CapabilityHandlerResult> {
  const operationName = published.name;
  const credentialReview = reviewObserveParams(gatekeeper.name, operationName, operationParams);
  const operationDigest = operationRecordDigest(published);
  const activity = await startActivity(client, workspaceId, {
    kind: 'gatekeeper_observe',
    principalId: onBehalfOf,
    metadata: {
      gatekeeperId: gatekeeper.gatekeeperId,
      operation: operationName,
      triggeredByTaskId: workerRun?.taskId ?? null,
      ...(adminAgentSessionId === undefined
        ? {}
        : { sessionKind: ADMIN_AGENT_SESSION_KIND, sessionId: adminAgentSessionId }),
    },
  });
  try {
    const gate = await resolveGateTarget(client, workspaceId, gatekeeper);
    const observeResult = await externalCallInTransaction(
      'B',
      'a read-only gate observe (15 s); the transaction holds only the Activity it inserted',
      () =>
        requireDeps().gatekeeperClient.observe(gate, {
          operation: operationName,
          params: operationParams,
          onBehalfOf,
          operationDigest,
        }),
    );
    const absent = gateAbsenceOf(published.operation, observeResult);
    if (absent) {
      await endActivity(client, workspaceId, activity.id, 'completed');
      await recordWorkerGateObservationSafely(
        client,
        workspaceId,
        workerRun,
        onBehalfOf,
        gatekeeper,
        operationName,
        'observe',
        'absent',
        { absent },
      );
      return {
        result: { status: 'ok', data: null, observedFactCount: 0, absent },
        resourceType: 'gatekeeper',
        resourceId: gatekeeper.gatekeeperId,
        auditPayload: { ...credentialReview, absent },
      };
    }
    const { written, refusedMetaObjectTypes } = await writeObservedFacts(
      client,
      workspaceId,
      gatekeeper.gatekeeperId,
      observeResult.observedFacts ?? [],
      activity.id,
    );
    await endActivity(client, workspaceId, activity.id, 'completed');
    // S8 W5-A (leftover 75): recorded on this WorkerRun's own Source/Activity, never on `activity`
    // above — see `gate-observation.ts`'s module doc comment for why (a second Source on the same
    // Activity would break `resolveFactOrigin` for whatever `writeObservedFacts` just wrote).
    await recordWorkerGateObservationSafely(
      client,
      workspaceId,
      workerRun,
      onBehalfOf,
      gatekeeper,
      operationName,
      'observe',
      'ok',
      observeResult.data,
    );
    return {
      result: { status: 'ok', data: observeResult.data, observedFactCount: written.length },
      resourceType: 'gatekeeper',
      resourceId: gatekeeper.gatekeeperId,
      // Review #493 F1: what the gate sent back that names a meta-ontology type (never written).
      auditPayload:
        refusedMetaObjectTypes.length > 0
          ? { ...credentialReview, refusedObservedObjectTypes: refusedMetaObjectTypes }
          : credentialReview,
    };
  } catch (err) {
    await endActivity(client, workspaceId, activity.id, 'failed');
    throw err;
  }
}

// -------------------------------------------------------------------------------------------
// phase 2 primitives — every DB write opens its own short-lived admin transaction; `apply` (via
// `ActionExecutor.execute`) always runs outside all of them. See module doc comment.
// -------------------------------------------------------------------------------------------

/** What a phase-2 continuation resolves to; the result returned to the caller is `{id, ...this}`,
 *  key order kept (`id`, `status`, `failureKind`, then the rest): the Worker's tool shows it as
 *  compact JSON, cut inside `data` when it is long (legacy 967, platform-extension
 *  `modes/tool-result.ts`), and the console reads a preview cut short by those leading fields
 *  (web `lib/action-outcome`). */
interface ExecutionOutcome {
  readonly status: ActionRequestStatus;
  readonly data?: unknown;
  readonly reason?: string;
  /** S11 GO1: on a `failed` outcome, the row's own failure kind (never derived from `reason`). */
  readonly failureKind?: ActionRequestFailureKind;
  /** Legacy 287: why a row that has not finished waits (`withWaitingState`). */
  readonly outcomeInDoubt?: NonNullable<ActionRequestWaitingState['outcomeInDoubt']>;
  readonly queuedBehind?: NonNullable<ActionRequestWaitingState['queuedBehind']>;
}

/** Legacy 287: a `request_action` outcome that has not finished — `executing` with no answer from
 *  the gate, or `approved` / `auto_approved` behind an earlier row — says why it waits, so the
 *  caller (an agent, the console's tool row) can tell "the platform is asking the gate whether it
 *  ran" or "queued behind another request" from a bare status. Read once, after the outcome is
 *  known; a finished outcome is returned as it is. */
async function withWaitingState(
  withTransaction: WithTransactionFn,
  workspaceId: string,
  systemActorId: string,
  actionRequestId: string,
  outcome: ExecutionOutcome,
): Promise<ExecutionOutcome> {
  if (
    outcome.status !== 'executing' &&
    outcome.status !== 'approved' &&
    outcome.status !== 'auto_approved'
  ) {
    return outcome;
  }
  const states = await withTransaction(workspaceId, systemActorId, (client) =>
    readActionRequestWaitingStates(client, workspaceId, [
      { id: actionRequestId, status: outcome.status },
    ]),
  );
  const state = states.get(actionRequestId);
  return {
    ...outcome,
    ...(state?.outcomeInDoubt ? { outcomeInDoubt: state.outcomeInDoubt } : {}),
    ...(state?.queuedBehind ? { queuedBehind: state.queuedBehind } : {}),
  };
}

/** The two `action` values `readTerminalOutcome` trusts as carrying a real terminal payload
 *  (`resultMetadata`/`reason`) — `execution.ts`'s `markActionRequestExecuted`/
 *  `markActionRequestFailed`, which write it in the same transaction as the status transition
 *  itself (see that module's own doc comment). P2-7 fix: never the row a *later*, unrelated
 *  transition (`verify`/`compensate`) happened to also touch this resource with. Legacy 291: the
 *  query itself is narrowed to these two actions — it used to read the newest ten rows for the
 *  resource and pick from them, and every `get_action` poll is audited on the same resource, so
 *  ten polls after completion pushed the terminal row out and the outcome came back empty. */
const TERMINAL_OUTCOME_ACTIONS: readonly string[] = [
  'action_request.complete',
  'action_request.fail',
];

/** Resolves the Gatekeeper service Principal via one short admin transaction (bootstrapped with
 *  `SYSTEM_ACTOR_PLACEHOLDER`, then reused for every later admin transaction in this phase-2
 *  call — see `system-actor.ts`'s own doc comment for why the placeholder is safe to bootstrap
 *  with). */
async function resolveSystemActor(
  withTransaction: WithTransactionFn,
  workspaceId: string,
): Promise<string> {
  return withTransaction(workspaceId, SYSTEM_ACTOR_PLACEHOLDER, (client) =>
    getOrCreateGatekeeperServicePrincipal(client, workspaceId),
  );
}

/** Reads back a terminal ActionRequest's stored result from the audit trail —
 *  `markActionRequestExecuted`/`markActionRequestFailed` (governance/approval/execution.ts) each
 *  write their `resultMetadata`/`reason` into the same transaction as the status transition
 *  itself, so by the time a caller observes the row's status as `executed`/`verified`/`failed`,
 *  the corresponding audit row is already committed too — no separate race to worry about here.
 *  Exported for its unit test. */
export async function readTerminalOutcome(
  withTransaction: WithTransactionFn,
  workspaceId: string,
  systemActorId: string,
  actionRequestId: string,
): Promise<{ data?: unknown; reason?: string }> {
  const rows = await withTransaction(workspaceId, systemActorId, (client) =>
    queryAudit(client, workspaceId, {
      resourceType: 'action_request',
      resourceId: actionRequestId,
      actions: TERMINAL_OUTCOME_ACTIONS,
      limit: 1,
    }),
  );
  const terminalRow = rows.find((row) => TERMINAL_OUTCOME_ACTIONS.includes(row.action));
  const payload = terminalRow?.payload as
    | { resultMetadata?: { data?: unknown }; reason?: unknown }
    | undefined;
  // Review of #549 (B4): a row written before legacy 187 was fixed holds the gate's output and
  // error text as given, and audit rows are never rewritten (I11) — so the read-back applies the
  // audit copy's rule again (`resultAuditFields` / `reasonAuditFields`, governance/approval). A row
  // written since is already in that form, and the rule replaces nothing twice. The reason is
  // shown as the console's `failureReason` shows it (`shownAuditReason`, legacy 338): redacted,
  // clipped, unseen characters made visible — one audit row, one reading, for the agent and the
  // person alike.
  const data = payload?.resultMetadata?.data;
  return {
    data:
      data === undefined ? undefined : redactSuspectedSecrets(data, { secretFields: true }).value,
    reason: shownAuditReason(payload?.reason) ?? undefined,
  };
}

/** A `failed` row's outcome: its failure kind from the row itself (S11 GO1 — set on every `failed`
 *  row, governance/0021), and the reason read back from its audit record. The kind goes first, so
 *  a preview of the result cut short after a long reason still says it (the console's tool row). */
function failedOutcome(row: ActionRequestRow, reason: string | undefined): ExecutionOutcome {
  return {
    status: 'failed',
    ...(row.failureKind !== null ? { failureKind: row.failureKind } : {}),
    reason,
  };
}

/** Waits (short polling transactions, never one held open) for a *concurrently* executing row —
 *  one `tryExecuteInline` lost the `startActionRequestExecution` race on — to reach a terminal
 *  state, then reads the winner's result back. See `CONCURRENT_EXECUTION_WAIT_TIMEOUT_MS`'s own
 *  doc comment for the (short) timeout budget here. */
async function awaitConcurrentExecution(
  withTransaction: WithTransactionFn,
  workspaceId: string,
  systemActorId: string,
  actionRequestId: string,
  callerDeadline: number = Number.POSITIVE_INFINITY,
): Promise<ExecutionOutcome> {
  const deadline = Math.min(Date.now() + CONCURRENT_EXECUTION_WAIT_TIMEOUT_MS, callerDeadline);
  for (;;) {
    const row = await withTransaction(workspaceId, systemActorId, (client) =>
      getActionRequest(client, workspaceId, actionRequestId),
    );
    if (row?.status === 'executed' || row?.status === 'verified') {
      const outcome = await readTerminalOutcome(
        withTransaction,
        workspaceId,
        systemActorId,
        actionRequestId,
      );
      return { status: 'executed', data: outcome.data };
    }
    if (row?.status === 'failed') {
      const outcome = await readTerminalOutcome(
        withTransaction,
        workspaceId,
        systemActorId,
        actionRequestId,
      );
      return failedOutcome(row, outcome.reason);
    }
    if (row?.status === 'withdrawn') return { status: 'withdrawn' };
    if (Date.now() >= deadline) {
      // P2-8 fix: report the row's *actual* last-observed status, not a fabricated 'failed' — the
      // winner may simply still be executing (or, once phase-2 inline execution is routed through
      // the drainer's per-gatekeeper ordering, still sitting `approved`/`auto_approved` behind an
      // earlier `pending_approval` row — §8.1 "遇 pending 停"). A caller reading `{status:
      // 'failed'}` here would wrongly conclude the action never happened when it may complete a
      // moment later; the already-wired async drain paths pick it up regardless.
      return { status: row?.status ?? 'pending_approval' };
    }
    await sleep(PHASE2_POLL_INTERVAL_MS);
  }
}

/**
 * Tries to execute one `auto_approved`/`approved` ActionRequest — routed through the
 * `ApprovalDrainer`'s per-Gatekeeper `drainGatekeeper` (P2-2 fix, review job 652a4abc: "inline
 * execution bypasses drainer ordering"), the same single-flight, ascending, "遇 pending 停" queue
 * every other execution trigger already goes through, rather than calling `startActionRequestExecution`
 * + `ActionExecutor.execute` directly (which let a Worker's own inline request jump ahead of an
 * earlier `pending_approval` row on the same Gatekeeper).
 *
 * `drainGatekeeper`'s own loop (`drainer.ts`) has no per-row `try/catch` — a benign race with
 * *any other* concurrent drain trigger winning `startActionRequestExecution` on some row in the
 * queue (not necessarily this one) surfaces as `IllegalTransition` here; swallowed, since it means
 * "the queue is being worked by someone else right now", not a real failure. Either way (drain
 * succeeded, was skipped in-flight, or raced), this function always finishes by reading back
 * *this* row's own actual status rather than trusting `DrainResult`'s aggregate counts:
 *
 *   - `executed`/`verified`/`failed` → the drain (by us or a racer) already finished it; read the
 *     stored outcome back (`readTerminalOutcome`), never re-`apply`.
 *   - `approved`/`auto_approved` and held back by an earlier `pending_approval` row it conflicts
 *     with, directly or through rows in between (§8.1; S11 GO12, `readQueueBlockers`) → nothing
 *     is currently executing this row; report its status as-is rather than waiting for something
 *     that has not started — the already-wired async drain paths (the outbox consumer, the
 *     periodic tick) pick it up once the blocking row resolves.
 *   - otherwise (`executing`, or still `approved`/`auto_approved` held back by an `executing` row
 *     or by none — a concurrent execution is actively in flight, or the drainer's own
 *     single-flight lock skipped this call while another in-flight drain handles it) →
 *     `awaitConcurrentExecution` waits briefly for that winner to finish, rather than retrying
 *     `apply` itself.
 */
async function tryExecuteInline(
  drainer: ApprovalDrainer,
  withTransaction: WithTransactionFn,
  workspaceId: string,
  systemActorId: string,
  gatekeeperId: string,
  actionRequestId: string,
  deadline: number,
): Promise<ExecutionOutcome> {
  // STATUS leftover 105: the drain awaits the gate's `apply`, which may take up to the gate
  // client's apply budget (60 s) — longer than the platform-extension kernel-client's 30 s
  // per-call timeout. Wait for it only until `deadline` (the caller's own `request_action`
  // budget); past it, report the row's actual status (`executing`/`approved` — honest since P2-8)
  // and let the drain finish in the background. Its rejection is captured here, never unhandled.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const drain = drainer
    .drainGatekeeper(workspaceId, systemActorId, gatekeeperId)
    .then((result) => ({ kind: 'done' as const, result }))
    .catch((err: unknown) => ({ kind: 'error' as const, err }));
  const budgetExpired = new Promise<{ kind: 'timeout' }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(deadline - Date.now(), 0));
  });
  const settled = await Promise.race([drain, budgetExpired]);
  clearTimeout(timer);
  if (settled.kind === 'error' && !(settled.err instanceof IllegalTransition)) {
    throw settled.err;
  }
  // 'error' with IllegalTransition: benign race — see this function's own doc comment; 'timeout':
  // the drain is still running. Either way, fall through to reading our own row.

  const row = await withTransaction(workspaceId, systemActorId, (client) =>
    getActionRequest(client, workspaceId, actionRequestId),
  );

  if (row?.status === 'executed' || row?.status === 'verified') {
    const outcome = await readTerminalOutcome(
      withTransaction,
      workspaceId,
      systemActorId,
      actionRequestId,
    );
    return { status: 'executed', data: outcome.data };
  }
  if (row?.status === 'failed') {
    const outcome = await readTerminalOutcome(
      withTransaction,
      workspaceId,
      systemActorId,
      actionRequestId,
    );
    return failedOutcome(row, outcome.reason);
  }
  if (row?.status === 'withdrawn') return { status: 'withdrawn' };
  if (row?.status === 'approved' || row?.status === 'auto_approved') {
    // S11 GO12: what holds this row back, as its own queue plans it — not whether the drain met
    // a pending row somewhere: one on another instance holds nothing of this row's back.
    const blocker = await withTransaction(workspaceId, systemActorId, async (client) =>
      (await readQueueBlockers(client, workspaceId, [actionRequestId])).get(actionRequestId),
    );
    if (blocker?.status === 'pending_approval') return { status: row.status };
  }
  if (Date.now() >= deadline) {
    return { status: row?.status ?? 'executing' };
  }
  return awaitConcurrentExecution(
    withTransaction,
    workspaceId,
    systemActorId,
    actionRequestId,
    deadline,
  );
}

/**
 * Phase 2 for a `pending_approval && awaitDecision:true` row: polls short admin transactions
 * until the row leaves `pending_approval` decisively or `timeoutMs` elapses. `approved`/
 * `auto_approved` observed *within* budget → executes via `tryExecuteInline`; past the deadline →
 * reports `approved` as-is and leaves execution to the already-wired async drain paths (this
 * bounds how long the original `request_action` caller waits, rather than adding one more gate
 * round-trip past the nominal budget).
 */
async function pollAndExecute(
  drainer: ApprovalDrainer,
  withTransaction: WithTransactionFn,
  workspaceId: string,
  systemActorId: string,
  gatekeeperId: string,
  actionRequestId: string,
  timeoutMs: number,
): Promise<ExecutionOutcome> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await withTransaction(workspaceId, systemActorId, (client) =>
      getActionRequest(client, workspaceId, actionRequestId),
    );
    if (!row) return { status: 'pending_approval' };

    // Terminal without a result: turned down, timed out, or taken back (S11 GO1 `withdrawn`).
    if (row.status === 'rejected' || row.status === 'expired' || row.status === 'withdrawn') {
      return { status: row.status };
    }
    if (row.status === 'executed' || row.status === 'verified') {
      const outcome = await readTerminalOutcome(
        withTransaction,
        workspaceId,
        systemActorId,
        actionRequestId,
      );
      return { status: 'executed', data: outcome.data };
    }
    if (row.status === 'failed') {
      const outcome = await readTerminalOutcome(
        withTransaction,
        workspaceId,
        systemActorId,
        actionRequestId,
      );
      return failedOutcome(row, outcome.reason);
    }
    if (row.status === 'approved' || row.status === 'auto_approved') {
      if (Date.now() < deadline) {
        return tryExecuteInline(
          drainer,
          withTransaction,
          workspaceId,
          systemActorId,
          gatekeeperId,
          actionRequestId,
          deadline,
        );
      }
      return { status: 'approved' };
    }
    // still pending_approval
    if (Date.now() >= deadline) return { status: 'pending_approval' };
    await sleep(Math.min(PHASE2_POLL_INTERVAL_MS, Math.max(deadline - Date.now(), 0)));
  }
}

// -------------------------------------------------------------------------------------------
// phase-1 orchestration (declared execute Operation, or the I17 unclassified fallback) — creates
// the ActionRequest, resolves the immediately-knowable outcome (denied), and defers everything
// else — the approval card's simulation included — to `afterCommit`.
// -------------------------------------------------------------------------------------------

interface RunGovernedRequestArgs {
  readonly gatekeeper: GatekeeperRecord;
  readonly operationName: string;
  readonly operationParams: Record<string, unknown>;
  readonly onBehalfOf: string;
  readonly actorRuntime: string;
  readonly requesterScope: CapabilityScope;
  readonly blastRadius: 'low' | 'medium' | 'high';
  readonly autoApprovable: boolean;
  /** P-B1: `true` when an MCP tool's auto-approval was refused by the trust rule — surfaced as its
   *  own policy reason so the audit row says why (`mcp_gate_not_vetted`). */
  readonly mcpTrustBlocked?: boolean;
  readonly awaitDecision: boolean;
  /** P1-1 fix — always populated by the caller (`requestActionHandler`, explicit or derived
   *  default), threaded straight through to `requestAction()`. */
  readonly idempotencyKey: string;
  /** P1-2 fix — the Worker's own WorkerRun (resolved from `claims.sid`), so
   *  `application/task/reaper.ts`'s ActionRequestPending/Updated routing can move the right Task
   *  to/from `waiting_approval`. `undefined` for a human caller (no WorkerRun to attribute to). */
  readonly parentWorkerRunId?: string;
  /** S8 W5-A (leftover 75): the same row `parentWorkerRunId` above is derived from — threaded
   *  through so the `afterCommit` branches below can record a `recordWorkerGateObservation` once
   *  the execute outcome is known (`agentPrincipalId` in particular, which `parentWorkerRunId`
   *  alone does not carry). `undefined` for a human caller, same condition as `parentWorkerRunId`. */
  readonly workerRun?: WorkerRunRow;
  /** #1746 review: the session and Handle a Handle caller made this call with (`claims.sid`,
   *  `claims.jti`), held until the request commits ({@link runGovernedRequest}); `undefined` for a
   *  human caller. */
  readonly callerHandle?: { readonly sessionId: string; readonly jti: string };
  /** S3.13: `onBehalfOf`'s own resolved `effective.autoApproveLow` — threaded straight through to
   *  `requestAction`/`evaluate()`'s field of the same name (see that module's own doc comment). */
  readonly principalAutoApproveLowEnabled: boolean;
  /** Legacy K: the digest of the definition this request is made against — the published
   *  Operation's, or for an unpublished one (I17) its current draft's; `undefined` when the
   *  workspace holds no definition of it at all. Stored on the ActionRequest
   *  (`operation_digest`) for the executor; the simulation sends the row's copy. */
  readonly operationDigest: string | undefined;
  /** S11 GO12: the one instance the call acts on, from the published Operation's declaration and
   *  the call's params (`actionTargetOf`); `null` — the whole Gatekeeper — for an unpublished
   *  Operation (I17: a declaration nobody reviewed never narrows the order), or one that declares
   *  none, or a call whose declared params are missing or not of their schema's type (I-Q3). */
  readonly target: ActionTarget | null;
}

/** Best-effort — see `gate-observation.ts`'s own doc comment. Unlike the observe path
 *  (`recordWorkerGateObservationSafely`, phase 1, one shared transaction that needs a SAVEPOINT to
 *  stay best-effort), every phase-2 branch below already opens its own short-lived admin
 *  transaction (`withTransaction`) — a failure here is simply caught in JS, leaving whatever
 *  `outcome` phase 2 already resolved untouched. Only records `executed`/`failed` — an approval-
 *  workflow status with no operation result yet (`pending_approval`/`approved`/`auto_approved` past
 *  budget) is already fully audited via the ActionRequest's own record and is out of this
 *  function's scope. */
async function recordGateExecuteObservationSafely(
  withTransaction: WithTransactionFn,
  workspaceId: string,
  systemActorId: string,
  args: RunGovernedRequestArgs,
  outcome: {
    readonly status: string;
    readonly data?: unknown;
    readonly reason?: string;
    readonly failureKind?: ActionRequestFailureKind;
  },
): Promise<void> {
  const workerRun = args.workerRun;
  if (!workerRun?.agentPrincipalId) return;
  if (outcome.status !== 'executed' && outcome.status !== 'failed') return;
  try {
    await withTransaction(workspaceId, systemActorId, (client) =>
      recordWorkerGateObservation(client, workspaceId, {
        taskId: workerRun.taskId,
        workerRunId: workerRun.id,
        agentPrincipalId: workerRun.agentPrincipalId as string,
        ownerPrincipalId: args.onBehalfOf,
        gatekeeperId: args.gatekeeper.gatekeeperId,
        gateName: args.gatekeeper.name,
        operation: args.operationName,
        mode: 'execute',
        status: outcome.status,
        payload:
          outcome.status === 'executed'
            ? outcome.data
            : {
                reason: outcome.reason,
                ...(outcome.failureKind ? { failureKind: outcome.failureKind } : {}),
              },
      }),
    );
  } catch (err) {
    console.error(
      `[kernel] recordWorkerGateObservation (execute) failed (workerRunId=${workerRun.id}, ` +
        `gatekeeperId=${args.gatekeeper.gatekeeperId}, operation=${quotedName(args.operationName)}): ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** What a request is: enough to ask its gate to simulate it ({@link simulateForApprovalCard}). */
export interface ApprovalCardRequest {
  readonly gatekeeperId: string;
  readonly operationName: string;
  readonly operationParams: Record<string, unknown>;
  readonly onBehalfOf: string;
}

/**
 * The approval card's simulation of a `pending_approval` request its caller does not wait on —
 * phase 2. Legacy 1074 (site 7): until then it ran inside the request's transaction, which held the
 * gate's self_connection share lock and, for a Handle caller, the authority, StepRun, session and
 * Handle share locks, so a suspension, an address change, a revocation or a goal cancel waited on
 * the gate's answer.
 *
 * Decoration on the card, not a precondition of the request: the request has committed and stands
 * whatever this returns. A gate that cannot simulate (S2.12 host run) gets `{unavailable, reason}`
 * on the card instead, and so does a gate the executor would not send this request to now — what
 * it reads before `apply` (action-executor.ts) is read here too, in a short transaction of its own
 * that commits before the gate is asked: the Gatekeeper is gone, it moved from the address the
 * request was made for (legacy 701, I-GA3), or the platform disabled the Operation or suspended the
 * connection since. Re-running this on a replay is harmless: read-only, and only decoration.
 *
 * The gate renders the params into a URL, a command or a request body; a secret param's value would
 * be repeated there as plain text, where no key rule can find it — hidden as a literal (legacy
 * 185), as the call's own audit copy hides it, in the answer and in a failure's reason alike.
 * Exported for its test.
 */
export async function simulateForApprovalCard(
  pool: PoolLike,
  workspaceId: string,
  request: ApprovalCardRequest,
  actionRequest: Pick<ActionRequestRow, 'operationDigest' | 'gateEndpointKey'>,
): Promise<unknown> {
  let simulate: unknown;
  try {
    simulate = await askGateToSimulate(pool, workspaceId, request, actionRequest);
  } catch (err) {
    simulate = unavailableSimulation(err instanceof Error ? err.message : String(err));
  }
  return scrubSecretLiteralsIn(
    simulate,
    secretFieldLiterals(request.operationParams, namesASecretField),
  ).value;
}

function unavailableSimulation(reason: string): { unavailable: true; reason: string } {
  return { unavailable: true, reason };
}

async function askGateToSimulate(
  pool: PoolLike,
  workspaceId: string,
  request: ApprovalCardRequest,
  actionRequest: Pick<ActionRequestRow, 'operationDigest' | 'gateEndpointKey'>,
): Promise<unknown> {
  // Legacy K: simulated against the definition the request was made against — the row's own
  // digest, also on a replay. A row with none (I17 with no draft, or a row from before digests
  // were recorded) has nothing to simulate against.
  const operationDigest = actionRequest.operationDigest;
  if (operationDigest === null || operationDigest === NO_OPERATION_DEFINITION) {
    return unavailableSimulation(
      `this request names no definition of ${quotedName(request.operationName)} (it is not published and has no draft) — nothing to simulate against`,
    );
  }
  const { gate, cutOff } = await createAdminWithTransaction(pool)(
    workspaceId,
    request.onBehalfOf,
    async (client) => {
      const record = await getGatekeeper(client, workspaceId, request.gatekeeperId);
      if (!record) return { gate: null, cutOff: null };
      const policy = await readGatekeeperPlatformPolicy(client, workspaceId, record.gatekeeperId);
      return {
        // R-01 / D-01: which credential this gate gets (gate-target.ts).
        gate: await resolveGateTarget(client, workspaceId, record),
        cutOff: operationPlatformStatus(policy, request.operationName),
      };
    },
  );
  if (!gate) {
    return unavailableSimulation(
      `gatekeeper "${request.gatekeeperId}" is not registered — nothing was simulated`,
    );
  }
  if (
    actionRequest.gateEndpointKey !== null &&
    actionRequest.gateEndpointKey !== gate.endpointKey
  ) {
    return unavailableSimulation(
      `gate_address_changed: gatekeeper "${request.gatekeeperId}" moved to another address after this request was made — the request runs only where it was made for, so the gate was not asked to simulate it`,
    );
  }
  if (cutOff?.disabled) {
    return unavailableSimulation(
      `operation_disabled: ${quotedName(request.operationName)} ${cutOff.reason === 'gatekeeper_detached' ? 'cannot run: a workspace owner detached this system' : 'was disabled by the platform'} after this request was made — the gate was not asked to simulate it`,
    );
  }
  return requireDeps().gatekeeperClient.simulate(gate, {
    operation: request.operationName,
    params: request.operationParams,
    onBehalfOf: request.onBehalfOf,
    operationDigest,
  });
}

/** The phase-1 `{result, resourceType, resourceId}` shape every branch of `runGovernedRequest`'s
 *  switch below starts from — only the branches that need one add an `afterCommit`. `result` is
 *  the ActionRequest wire projection (§2 identity — `toWireActionRequest`, keyed `id`, never a
 *  top-level `actionRequestId` duplicate). */
function phase1Result(actionRequest: ActionRequestRow): CapabilityHandlerResult {
  return {
    result: toWireActionRequest(actionRequest),
    resourceType: 'action_request',
    resourceId: actionRequest.id,
  };
}

/**
 * Resolves an ActionRequest through the policy engine (`requestAction`, I6/I11) and then decides
 * what phase 1 returns and what — if anything — phase 2 (`afterCommit`) does next.
 *
 * **Idempotent replay changes what "the resolved status" can be** (P1-1 fix): with an
 * `idempotencyKey`, `requestAction` may return an *existing* row instead of a freshly-resolved
 * one — in any status a previous call already carried it to, including a terminal one. The switch
 * below is therefore exhaustive over every `ActionRequestStatus`, not just the three outcomes a
 * fresh resolution can produce (`denied`/`auto_approved`/`pending_approval`) — a replayed
 * `executed`/`failed`/`executing`/`approved`/`rejected`/`expired`/`compensated` row must report
 * *that* status (and, where relevant, its already-recorded result) rather than being coerced
 * through logic written only for a brand-new row.
 */
async function runGovernedRequest(
  client: PoolClient,
  workspaceId: string,
  args: RunGovernedRequestArgs,
): Promise<CapabilityHandlerResult> {
  // #1746 review: a Handle caller's request is written only while the Handle it was made with is
  // live, and a revocation that comes after it waits for it (`holdCallerHandle`, below). A crash
  // retry decides whether to run the Worker again from the requests its run tree made, in the
  // transaction that revoked that tree (`application/task/lifecycle.ts`, legacy 1064): without the
  // hold, a request authenticated before the revocation could commit after that decision. The lock
  // order (governance/capability/handles.ts): the shared authority locks first, before this
  // transaction locks or writes anything; the StepRun next, as a goal cancel takes it before it
  // revokes its Workers; then the session and the Handle.
  if (args.callerHandle) await lockIssuingAuthority(client, workspaceId, args.onBehalfOf);
  // S11 GO1: a request from a Worker whose Task runs for a goal step records that StepRun (the
  // step's own attempt and its nested child Tasks alike), so the step's requests can be withdrawn
  // with it (I-G9) and the advancer can read them by step.
  const goalStep = args.workerRun
    ? await readTaskGoalStep(client, workspaceId, args.workerRun.taskId)
    : null;
  // S11 GO3a (I-G9): only a running or waiting step raises actions. The StepRun stays share-locked
  // until this transaction commits, so a cancel (or revision) that closes the step either sees the
  // new row and withdraws it, or this call finds the step closed (409, nothing created).
  if (goalStep) {
    await lockGoalStepForNewWork(client, workspaceId, goalStep.stepRunId, 'request_action');
  }
  // Legacy 967 stage 3 (W3-3d, design §4.6 「执行类请求」): outside a goal, a Worker of a segment
  // that continues earlier work — the continuing Task's, or one of a Task it started — is given
  // back what the segments before it asked: the step's rule with the chain in place of the step
  // (`request-action.ts`'s module doc comment). In a goal the step's identity already spans its
  // attempts and the Tasks they start.
  const earlierWorkerRunIds =
    args.workerRun && !goalStep
      ? await readEarlierSegmentWorkerRuns(client, workspaceId, args.workerRun.id)
      : [];
  if (args.callerHandle) {
    await holdCallerHandle(client, workspaceId, args.callerHandle.sessionId, args.callerHandle.jti);
  }
  const actionRequest = await requestAction(client, workspaceId, {
    gatekeeperId: args.gatekeeper.gatekeeperId,
    actionKind: args.operationName,
    // Item 2 fix (review job 652a4abc: "resource_scope never populated (NULL) → scoped grants
    // never match"): every governed request now snapshots the Gatekeeper it targets as its own
    // `resource_scope` at request time — I14's approve-time scope check (`decide.ts`'s
    // `assertApproverScope`/`reads.ts`'s `approverHasScope`) and the `list_pending`/holder-routing
    // reads (`reads.ts`/`routing.ts`) can then actually narrow by gate, not just by bare
    // `action_kind` (which, per `getPublishedOperation`'s own shape, is just the Operation's own
    // name — the same op name could exist on multiple Gatekeepers).
    resourceScope: args.gatekeeper.gatekeeperId,
    blastRadius: args.blastRadius,
    operationAutoApprovable: args.autoApprovable,
    mcpTrustBlocked: args.mcpTrustBlocked,
    awaitDecision: args.awaitDecision,
    onBehalfOf: args.onBehalfOf,
    actorRuntime: args.actorRuntime,
    requesterScope: args.requesterScope,
    params: args.operationParams,
    idempotencyKey: args.idempotencyKey,
    parentWorkerRunId: args.parentWorkerRunId,
    ...(goalStep ? { stepRunId: goalStep.stepRunId } : {}),
    ...(args.workerRun && earlierWorkerRunIds.length > 0
      ? { continuation: { taskId: args.workerRun.taskId, earlierWorkerRunIds } }
      : {}),
    principalAutoApproveLowEnabled: args.principalAutoApproveLowEnabled,
    ...(args.operationDigest !== undefined ? { operationDigest: args.operationDigest } : {}),
    target: args.target,
  });

  switch (actionRequest.status) {
    case 'denied':
      // P2-1 fix (review job 652a4abc: "denials leave zero trace"): phase 1 returns
      // `{status:'denied'}` (a normal result, not a throw) so the row/audit/outbox this
      // `requestAction` call just wrote commit along with the rest of dispatch.ts's phase-1
      // transaction; the 403-shaped `ActionRequestDeniedError` is deferred to `afterCommit`,
      // thrown only once that row is durably on record. Previously this threw synchronously here
      // — inside dispatch.ts's still-open transaction — which rolled the denied row back along
      // with it, leaving the denial with no trace at all (I7/I11).
      return {
        ...phase1Result(actionRequest),
        afterCommit: async () => {
          throw new ActionRequestDeniedError(actionRequest.id);
        },
      };

    case 'rejected':
    case 'expired':
    case 'compensated':
    case 'withdrawn':
    case 'proposed':
    case 'policy_evaluated':
      // Terminal (or, for the last two, never actually persisted mid-resolution — request-
      // action.ts's own doc comment) — nothing left to do; report the status as-is. A replay of
      // an explicit idempotency key can land on a `withdrawn` row (S11 GO1): it was taken back
      // before it ran, and stays that way.
      return phase1Result(actionRequest);

    case 'auto_approved':
    case 'approved':
      return {
        ...phase1Result(actionRequest),
        afterCommit: async (pool: PoolLike) => {
          const { drainer, awaitDecisionTimeoutMs } = requireDeps();
          // Same caller-facing budget as the await_decision path (STATUS leftover 105).
          const deadline =
            Date.now() + (awaitDecisionTimeoutMs ?? DEFAULT_AWAIT_DECISION_TIMEOUT_MS);
          const withTransaction = createAdminWithTransaction(pool);
          const systemActorId = await resolveSystemActor(withTransaction, workspaceId);
          const outcome = await tryExecuteInline(
            drainer,
            withTransaction,
            workspaceId,
            systemActorId,
            args.gatekeeper.gatekeeperId,
            actionRequest.id,
            deadline,
          );
          await recordGateExecuteObservationSafely(
            withTransaction,
            workspaceId,
            systemActorId,
            args,
            outcome,
          );
          return {
            id: actionRequest.id,
            ...(await withWaitingState(
              withTransaction,
              workspaceId,
              systemActorId,
              actionRequest.id,
              outcome,
            )),
          };
        },
      };

    case 'executing':
      // A replay landed on a row a *different* call (or the async drain path) is actively
      // executing right now — wait for it rather than trying to execute it a second time.
      return {
        ...phase1Result(actionRequest),
        afterCommit: async (pool: PoolLike) => {
          const withTransaction = createAdminWithTransaction(pool);
          const systemActorId = await resolveSystemActor(withTransaction, workspaceId);
          const outcome = await awaitConcurrentExecution(
            withTransaction,
            workspaceId,
            systemActorId,
            actionRequest.id,
          );
          await recordGateExecuteObservationSafely(
            withTransaction,
            workspaceId,
            systemActorId,
            args,
            outcome,
          );
          return {
            id: actionRequest.id,
            ...(await withWaitingState(
              withTransaction,
              workspaceId,
              systemActorId,
              actionRequest.id,
              outcome,
            )),
          };
        },
      };

    case 'executed':
    case 'verified':
    case 'failed':
      // A replay landed on an already-terminal row — read its stored outcome back rather than
      // re-deriving anything (never re-`apply`s).
      return {
        ...phase1Result(actionRequest),
        afterCommit: async (pool: PoolLike) => {
          const withTransaction = createAdminWithTransaction(pool);
          const systemActorId = await resolveSystemActor(withTransaction, workspaceId);
          const outcome = await readTerminalOutcome(
            withTransaction,
            workspaceId,
            systemActorId,
            actionRequest.id,
          );
          const status: ExecutionOutcome['status'] =
            actionRequest.status === 'failed' ? 'failed' : 'executed';
          // S11 GO1: a failed row's kind comes from the row, as on every other path.
          const failureKind =
            actionRequest.status === 'failed' && actionRequest.failureKind !== null
              ? { failureKind: actionRequest.failureKind }
              : {};
          await recordGateExecuteObservationSafely(
            withTransaction,
            workspaceId,
            systemActorId,
            args,
            {
              status,
              ...failureKind,
              ...outcome,
            },
          );
          return {
            id: actionRequest.id,
            status,
            ...failureKind,
            // S11 GO3c: what a person found about a row whose outcome was unknown — a step's later
            // attempt is replayed this row (I-G4), and `effect_seen` tells its Worker the action
            // counts as done.
            ...reconciliationOf(actionRequest),
            ...outcome,
          };
        },
      };

    case 'pending_approval':
      if (!args.awaitDecision) {
        // Legacy 1074 (site 7): the approval card's simulation is asked for once the request has
        // committed — not while this transaction holds the gate's self_connection lock and, for a
        // Handle caller, the authority, StepRun, session and Handle locks
        // (docs/kernel-transactions.md §3).
        return {
          ...phase1Result(actionRequest),
          afterCommit: async (pool: PoolLike) => ({
            ...toWireActionRequest(actionRequest),
            simulate: await simulateForApprovalCard(
              pool,
              workspaceId,
              {
                gatekeeperId: args.gatekeeper.gatekeeperId,
                operationName: args.operationName,
                operationParams: args.operationParams,
                onBehalfOf: args.onBehalfOf,
              },
              actionRequest,
            ),
          }),
        };
      }

      return {
        ...phase1Result(actionRequest),
        afterCommit: async (pool: PoolLike) => {
          const { drainer, awaitDecisionTimeoutMs } = requireDeps();
          const withTransaction = createAdminWithTransaction(pool);
          const systemActorId = await resolveSystemActor(withTransaction, workspaceId);
          const outcome = await pollAndExecute(
            drainer,
            withTransaction,
            workspaceId,
            systemActorId,
            args.gatekeeper.gatekeeperId,
            actionRequest.id,
            awaitDecisionTimeoutMs ?? DEFAULT_AWAIT_DECISION_TIMEOUT_MS,
          );
          await recordGateExecuteObservationSafely(
            withTransaction,
            workspaceId,
            systemActorId,
            args,
            outcome,
          );
          return {
            id: actionRequest.id,
            ...(await withWaitingState(
              withTransaction,
              workspaceId,
              systemActorId,
              actionRequest.id,
              outcome,
            )),
          };
        },
      };

    default:
      // Exhaustiveness net, not a reachable branch (every ActionRequestStatus is a case above) —
      // report as-is rather than throwing, matching every other terminal branch's shape.
      return phase1Result(actionRequest);
  }
}

// -------------------------------------------------------------------------------------------
// the capability handler
// -------------------------------------------------------------------------------------------

/**
 * Resolves the calling human Principal's `role` (authority-tightening fix, review job 652a4abc
 * item 1) — a direct `principals` lookup by id, the same query `handlers.ts`'s own local
 * `currentPrincipalRole` runs, kept as a small local duplicate here rather than importing that
 * unexported helper (would require either exporting it from `handlers.ts`, which imports *this*
 * module's `requestActionHandler`/`observeOperationHandler` and would create a circular import, or
 * moving it to a shared module outside this task's owned files). `ctx.principalId` (the caller's
 * own id, dispatch.ts's `callerContext()`) is already in hand for a human caller — this only adds
 * the `role` column dispatch.ts does not thread through `CapabilityHandlerContext` today.
 */
async function resolvePrincipalRole(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<Role> {
  const result = await client.query<{ role: Role }>(
    'select role from principals where workspace_id = $1 and id = $2',
    [workspaceId, principalId],
  );
  const role = result.rows[0]?.role;
  if (!role) {
    throw new Error(
      `request_action/observe_operation: principal ${principalId} not found in workspace ${workspaceId}`,
    );
  }
  return role;
}

/**
 * The real authorization gate for a **human** caller of `request_action`/`observe_operation`
 * (authority-tightening fix, review job 652a4abc lane3 P1-5 / lane2 P1: "resolveRequesterScope
 * synthesizes gate coverage for every human caller, so policy's own deny check could never fire" —
 * `minRole` alone cannot express this, see `request_action`'s own registry doc comment). A
 * non-owner human must hold an active `capability='gatekeeper'` Grant for `gatekeeperId`
 * (`hasActiveGrant`, the same convention `agent-host-runtime.ts`'s `ensureEntryHandle` already
 * flows into an entry Handle's `resources.gatekeeper` scope, S2.13). `auditor` is excluded
 * outright, before any grant lookup — §5.1.1 frames it as the one role deliberately scoped to
 * read-only (+secrets) access; a read-only role must never reach a Gatekeeper, granted or not.
 * `owner` bypasses the grant lookup entirely (§5.8/I14 "workspace owner 视为持有一切范围").
 *
 * Never called for a `handle`-channel caller: a Worker/entry Handle's own scope (checked by
 * `authorize.ts`'s `authorizeCapabilityCall` before this handler ever runs) is the actual gate for
 * that channel — this function is human-channel-only, matching this task's own scope.
 *
 * `request_action` only (leftover 97, maintainer 2026-09-27 "也放开吧"): a person *observing*
 * through `observe_operation` needs no Grant any more — that handler runs only the role half,
 * `assertRoleMayReachGatekeeper` below, then `observeRefusal`. A Grant is execute authority.
 */
async function assertHumanGatekeeperAccess(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  role: Role,
  gatekeeperId: string,
): Promise<void> {
  assertRoleMayReachGatekeeper(role, 'request_action');
  if (role === 'owner') return;

  const allowed = await hasActiveGrant(client, workspaceId, {
    principalId,
    resourceType: GATEKEEPER_RESOURCE_SCOPE_KEY,
    resourceId: gatekeeperId,
  });
  if (!allowed) {
    throw new ForbiddenError(
      `request_action/observe_operation: principal ${principalId} holds no active ` +
        `"${GATEKEEPER_RESOURCE_SCOPE_KEY}" grant for gatekeeper ${gatekeeperId}`,
    );
  }
}

/** The role half of the gate, shared by `request_action` (inside `assertHumanGatekeeperAccess`)
 *  and `observe_operation` (alone — leftover 97), on both channels (R-35: for a Handle caller the
 *  on-behalf-of Principal's role, read per call, so a Handle minted before a role change or
 *  before R-35 cannot reach a gate the role may not). It is the one role predicate
 *  (`roleMayUseCapability`, governance/capability/roles.ts) that `authorizeCapabilityCall` and
 *  `entryScope({ role })` also apply, asked about the capability being called — so `auditor`, the
 *  read-only role (§5.1.1 "auditor 只读含密钥元数据"; D-07), never reaches a Gatekeeper, observe or
 *  execute, granted or not, and no other rule decides that here. */
function assertRoleMayReachGatekeeper(
  role: Role,
  capabilityName: 'request_action' | 'observe_operation',
): void {
  if (!roleMayUseCapability(role, getCapability(capabilityName))) {
    throw new ForbiddenError(
      `${capabilityName}: role "${role}" may not call a Gatekeeper (${role === 'auditor' ? 'read-only role, R-35 / D-07' : 'role'})`,
    );
  }
}

/** The `gatekeeper` resource-scope key `evaluate()` reads (see `governance/policy/engine.ts`'s
 *  own `GATEKEEPER_RESOURCE_SCOPE_KEY` doc comment) — defense-in-depth alongside
 *  `assertHumanGatekeeperAccess` above (the real gate for a human caller), not a replacement for
 *  it: a Handle caller's own scope is returned unchanged here (its Handle carries the attenuated
 *  scope it was minted with) and narrowed to the caller's current executable gates before the
 *  governed path (R-37 / D-20, `governedScope` in `requestActionHandler`). A human caller's scope is built from their real active `'gatekeeper'` Grants
 *  (`listActiveGrantResourceScopes`, item 1's own instruction) rather than synthesized to always
 *  cover whichever Gatekeeper is being asked about (the pre-fix behavior, which made policy's own
 *  `deny` decision unreachable for any human). `owner` is unconstrained — represented here by
 *  always including `gatekeeperId` itself (owner already bypassed the real gate above; no grant
 *  row is expected to exist for an owner testing a gate directly). For a non-owner, `gatekeeperId`
 *  is still unioned in explicitly: `assertHumanGatekeeperAccess` may have accepted a *wildcard*
 *  `'gatekeeper'` Grant (`resourceScope` unset) that `listActiveGrantResourceScopes` cannot
 *  represent as a concrete id (see that function's own doc comment: "skipped ... there is no
 *  single id to add") — without the union, a wildcard-granted principal would pass the real gate
 *  above only to have `evaluate()`'s own coverage check deny it a moment later. */
async function resolveRequesterScope(
  client: PoolClient,
  workspaceId: string,
  channel: CapabilityChannel,
  scope: CapabilityScope | undefined,
  role: Role | undefined,
  principalId: string,
  gatekeeperId: string,
): Promise<CapabilityScope> {
  if (channel === 'handle' && scope) return scope;

  if (role === 'owner') {
    return { capabilities: [], resources: { gatekeeper: [gatekeeperId] } };
  }

  const granted = await listActiveGrantResourceScopes(client, workspaceId, {
    principalId,
    resourceType: GATEKEEPER_RESOURCE_SCOPE_KEY,
  });
  const resourceIds = new Set(granted);
  resourceIds.add(gatekeeperId);
  return { capabilities: [], resources: { gatekeeper: [...resourceIds] } };
}

/**
 * `observe_operation` (S2.12 fix) — the dispatchable capability behind the `<gate>.<op>` observe
 * projection (packages/shared/src/capabilities.ts `gate` group; design doc §5.1.4 "门上的 observe
 * 类 Operation" is in the entry ceiling, §11 "观察免审"). Same observe path as `request_action`
 * (`runObserve`: gate `observe` + observed Facts + `gatekeeper_observe` Activity), but:
 *
 *   - an unpublished Operation is `OperationNotFoundError` (404) — I17 "未发布的清单对 agent 不可见",
 *     never the governed "unclassified → require approval" branch `request_action` takes;
 *   - an execute-class Operation is refused (`ForbiddenError`, 403) — this capability's mode is
 *     `observe`, which is exactly why an entry Handle may hold it while it holds no execute-mode
 *     capability at all (governance/capability/handles.ts `entryScope()`). An entry agent that
 *     needs an execute-class effect delegates through `invoke_worker`; a Worker uses
 *     `request_action`.
 *
 * Who may observe is decided by one predicate, `observeRefusal` (application/gates/
 * observe-access.ts — design doc §11 "门上的观察", decision D4 revoked 2026-09-27: "只读调用不需要授权").
 * No gate Grant / `resources.gatekeeper` is involved on either channel:
 *
 *   - **handle**: any Handle in the workspace may observe a registered gate's published,
 *     not-platform-disabled observe-class Operation unless the workspace AgentPolicy gate cap or
 *     the calling member's own AgentProfile excludes the gate, or — a Worker of a Task that sets an
 *     observation scope (S11 GO11) — the gate is outside that scope; and unless the member's role may
 *     not reach a Gatekeeper at all (R-35: an `auditor`'s agent never does, whatever its Handle
 *     carries; `assertRoleMayReachGatekeeper`, both channels). A Worker's call (worker mode routes
 *     observe-class tools here, leftover 98) is also recorded on its WorkerRun
 *     (`recordWorkerGateObservation`, S8 W5-A) exactly as `request_action`'s observe branch does.
 *   - **human** (leftover 97, maintainer 2026-09-27 "也放开吧"): a person observing from the
 *     console needs no Grant either. The predicate runs with `NO_OBSERVE_EXCLUSIONS` — AgentPolicy
 *     and AgentProfile configure the member's *agent* (S3.13), not the person's own reads. Only the
 *     role rule stays (`assertRoleMayReachGatekeeper`: `auditor` never reaches a Gatekeeper).
 *     `request_action` on the human channel reads an observe-class Operation the same way (no
 *     Grant); its execute-class and unclassified paths keep `assertHumanGatekeeperAccess`.
 *
 * Either way the params pass the same credential review first (`runObserve`, legacy 175) — a
 * literal credential is a 400 `credentials_in_observe_params`, nothing reaches the gate — and the
 * call is audited by `dispatch.ts`, with `credentialReview` when any other value is suspect.
 */
export const observeOperationHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const {
    gatekeeperId,
    operation: operationName,
    params: operationParams,
  } = params as { gatekeeperId: string; operation: string; params?: Record<string, unknown> };
  const onBehalfOf = ctx?.principalId;
  if (!onBehalfOf) {
    throw new Error('observe_operation: caller context is required (dispatch.ts must supply it)');
  }

  const channel: CapabilityChannel = ctx?.channel ?? 'handle';
  // R-35: both channels — for a Handle, the role of the member it acts for.
  assertRoleMayReachGatekeeper(
    await resolvePrincipalRole(client, workspaceId, onBehalfOf),
    'observe_operation',
  );

  const gatekeeper = await getGatekeeper(client, workspaceId, gatekeeperId);
  const platformPolicy = await readGatekeeperPlatformPolicy(client, workspaceId, gatekeeperId);
  const published = await getPublishedOperation(client, workspaceId, gatekeeperId, operationName);
  // A Handle caller's exclusions include its session's Task scope (S11 GO11): a Worker of a scoped
  // Task observes only the gates that Task names.
  const exclusions =
    channel === 'handle'
      ? await readHandleObserveExclusions(client, workspaceId, {
          principalId: onBehalfOf,
          sessionId: ctx?.claims?.sid,
        })
      : NO_OBSERVE_EXCLUSIONS;
  const refusal = observeRefusal(exclusions, {
    gatekeeperId,
    gateEnabled: gatekeeper !== null,
    operationName,
    publishedMode: published?.operation.mode,
    platformPolicy,
  });
  if (refusal) throw observeRefusalError(refusal, gatekeeperId, operationName);
  if (!gatekeeper) throw new GatekeeperNotFoundError(gatekeeperId); // narrowing only — refused above
  if (!published) throw new OperationNotFoundError(gatekeeperId, operationName); // ditto

  // A Worker's own WorkerRun (by `sid`, the identity `request_action` and `report_task_result`
  // already trust) — `null` for a human caller or a Handle whose session is not a WorkerRun
  // (entry, interactive, service), which records nothing extra, as before.
  const sid = channel === 'handle' ? ctx?.claims?.sid : undefined;
  const workerRun = sid ? await findWorkerRunBySessionId(client, workspaceId, sid) : null;

  return runObserve(
    client,
    workspaceId,
    gatekeeper,
    published,
    operationParams ?? {},
    onBehalfOf,
    workerRun ?? undefined,
    ctx?.adminAgent?.sessionId,
  );
};

export const requestActionHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const {
    gatekeeperId,
    operation: operationName,
    params: operationParams,
    idempotencyKey: callerIdempotencyKey,
  } = params as {
    gatekeeperId: string;
    operation: string;
    params?: Record<string, unknown>;
    idempotencyKey?: string;
  };
  const channel: CapabilityChannel = ctx?.channel ?? 'handle';
  const onBehalfOf = ctx?.principalId;
  if (!onBehalfOf) {
    throw new Error('request_action: caller context is required (dispatch.ts must supply it)');
  }
  const actorRuntime = channel === 'human' ? 'human' : 'pi';

  // Item 1 fix (review job 652a4abc lane3 P1-5 / lane2 P1): resolved once, before *any* branch
  // below (including the observe fallthrough and the I17 unclassified path) — every way this
  // handler can reach a Gatekeeper on the human channel goes through the same gate.
  // Leftover 97 (2026-09-27): the role check stays up front, but the Grant check moves below the
  // observe branch — reading a published observe-class Operation needs no Grant on either
  // channel; execute-class and unclassified (I17) calls still hit `assertHumanGatekeeperAccess`
  // before anything else can reach the Gatekeeper.
  let role: Role | undefined;
  // R-35: a Handle caller is held to the role of the member it acts for, read now. Legacy 232
  // (review #493 M1): the same role decides which Operation drafts the call may name.
  const onBehalfOfRole = await resolvePrincipalRole(client, workspaceId, onBehalfOf);
  if (channel === 'human') role = onBehalfOfRole;
  assertRoleMayReachGatekeeper(onBehalfOfRole, 'request_action');

  const requesterScope = await resolveRequesterScope(
    client,
    workspaceId,
    channel,
    ctx?.scope,
    role,
    onBehalfOf,
    gatekeeperId,
  );
  const resolvedParams = operationParams ?? {};
  const sid = channel === 'handle' ? ctx?.claims?.sid : undefined;

  // P1-1 fix: an explicit key is scoped to (on_behalf_of, sid) before it reaches the DB's
  // (workspace_id, idempotency_key) unique index (workspace scoping is the DB's own job — see
  // `scopeExplicitIdempotencyKey`'s doc comment); omitted, a default is derived from (sid|
  // principal, gatekeeperId, operation, stable params hash) so an unmarked retry still collapses
  // onto the same row — while that row is in flight; after it is terminal an identical call is a
  // new intent (R-53 / D-12, this module's doc comment). Only `mode:'execute'` calls reach
  // `runGovernedRequest` (an ActionRequest is only ever created there) — the observe path below
  // never needs one.
  const idempotencyKey = callerIdempotencyKey
    ? scopeExplicitIdempotencyKey({ onBehalfOf, sid, key: callerIdempotencyKey })
    : deriveDefaultIdempotencyKey({
        identity: sid ?? onBehalfOf,
        gatekeeperId,
        operationName,
        params: resolvedParams,
      });

  // P1-2 fix: a Handle caller's own WorkerRun (resolved by `sid`, the same identity `report_task_
  // result` already trusts — `worker-result-handler.ts`'s own doc comment) becomes the
  // ActionRequest's `parent_worker_run_id`, so `application/task/reaper.ts`'s routing consumer can
  // move the *right* Task to/from `waiting_approval`. `undefined` for a human caller, or a Handle
  // whose session is not a WorkerRun (e.g. an entry session) — `request_action` structurally
  // cannot be called from an entry Handle anyway (governance/capability/handles.ts's
  // `ENTRY_CEILING_CAPABILITIES` never contains it), so this only ever resolves for a real Worker.
  // S8 W5-A (leftover 75): the same resolved row also drives `recordWorkerGateObservation` — the
  // whole `WorkerRunRow`, not just its id, since that write needs `agentPrincipalId` too.
  const workerRun = sid ? await findWorkerRunBySessionId(client, workspaceId, sid) : null;
  const parentWorkerRunId = workerRun?.id;
  // #1746 review: what `runGovernedRequest` holds for a Handle caller. `dispatch.ts` hands every
  // Handle caller its verified claims; one without them is refused, never let through unheld.
  let callerHandle: { sessionId: string; jti: string } | undefined;
  if (channel === 'handle') {
    const claims = ctx?.claims;
    if (!claims) {
      throw new Error(
        'request_action: a Handle caller carries its claims (dispatch.ts supplies them)',
      );
    }
    callerHandle = { sessionId: claims.sid, jti: claims.jti };
  }

  // Leftover 97: a human caller reading a *published observe-class* Operation needs no Grant; every
  // other human call (execute-class, unclassified I17) keeps the Grant check, and keeps it *before*
  // the Gatekeeper lookup below as it always was — an ungranted person learns nothing about which
  // gate ids exist from a 403 vs 404 difference.
  if (channel === 'human' && role !== undefined) {
    const target = await getPublishedOperation(client, workspaceId, gatekeeperId, operationName);
    if (!(target && target.operation.mode === 'observe')) {
      await assertHumanGatekeeperAccess(client, workspaceId, onBehalfOf, role, gatekeeperId);
    }
  }

  const gatekeeper = await getGatekeeper(client, workspaceId, gatekeeperId);
  if (!gatekeeper) throw new GatekeeperNotFoundError(gatekeeperId);

  // P-B1 (design §6.3): a connector-disabled Operation is refused per call, whatever Handle or
  // catalog view the caller holds; the platform link also carries the MCP trust read below.
  const platformPolicy = await readGatekeeperPlatformPolicy(client, workspaceId, gatekeeperId);
  assertOperationEnabled(platformPolicy, gatekeeperId, operationName);

  const published = await getPublishedOperation(client, workspaceId, gatekeeperId, operationName);

  if (published && published.operation.mode === 'observe') {
    // The observe branch never reaches `governance/policy`'s coverage check (that only runs for the
    // governed execute path below), and needs none: observation is decided by `observeRefusal`
    // (application/gates/observe-access.ts; D4 revoked 2026-09-27), the same predicate
    // `observe_operation` and `list_allowed_operations` use. Gate enabled, not platform-disabled
    // and published observe-class are already established above, so for a Handle caller only the
    // AgentPolicy cap / AgentProfile exclusion — or, for a Worker of a scoped Task, that Task's
    // observation scope (S11 GO11) — can refuse here; a human caller (leftover 97) reads with no
    // Grant and no agent exclusions — the same rule `observe_operation` applies.
    if (channel === 'handle') {
      const exclusions = await readHandleObserveExclusions(client, workspaceId, {
        principalId: onBehalfOf,
        sessionId: sid,
      });
      const refusal = observeRefusal(exclusions, {
        gatekeeperId,
        gateEnabled: true,
        operationName,
        publishedMode: published.operation.mode,
        platformPolicy,
      });
      if (refusal) throw observeRefusalError(refusal, gatekeeperId, operationName);
    }
    return runObserve(
      client,
      workspaceId,
      gatekeeper,
      published,
      resolvedParams,
      onBehalfOf,
      workerRun ?? undefined,
      ctx?.adminAgent?.sessionId,
    );
  }

  // R-37 / D-20: a Handle's gates were fixed when it was minted; execution is re-checked against
  // what `onBehalfOf` may act on *now* — their current `effective.enabledGatekeepers` (Grants
  // minus My Agent exclusions, capped by the AgentPolicy; for an owner, the Handle's own gates
  // minus the same exclusions) — the rule `execution_readiness` reports. A gate dropped since the
  // Handle was minted falls outside the requester scope, so `evaluate()` records a `deny`
  // ActionRequest and the caller gets 403 (application/gates/execute-access.ts). The human
  // channel's scope is already built from current Grants (`resolveRequesterScope`) and the
  // person's own console calls are not their agent's (AgentProfile / AgentPolicy configure the
  // agent), so it is unchanged.
  const governedScope =
    channel === 'handle'
      ? narrowScopeToExecutableGates(
          requesterScope,
          await readExecuteAccess(client, workspaceId, onBehalfOf),
        )
      : requesterScope;

  // S3.13 / R-21 (decision D-16): `onBehalfOf`'s resolved `effective.autoApproveLow` — the same
  // predicate (`resolveAutoApproveLow`) the "当前生效" read model shows. The workspace AgentPolicy's
  // `allowMemberAutoApproveLow: false` is an enforced narrowing for every requester; the
  // principal's own AgentProfile `false` narrows further; `null` / `true` follow the policy. Until
  // D-16 this read only the profile (`profile ?? true`), so an owner's narrowing displayed as
  // effective but was ignored. The policy's compiled-in default is `true` since the same change
  // (`defaultAgentPolicy`), so a workspace with no policy row keeps auto-approving low — the
  // regression an earlier version of S3.13 hit when it resolved against a `false` default.
  // Resolved once, here, so both `runGovernedRequest` call sites below narrow identically (a
  // no-op on the I17 unclassified path, whose `blastRadius` is always `'medium'`, but threaded
  // through uniformly rather than special-cased).
  const principalAutoApproveLowEnabled = resolveAutoApproveLow(
    await readAgentProfile(client, workspaceId, onBehalfOf),
    await readAgentPolicy(client, workspaceId),
  );

  if (!published) {
    // I17: a draft Operation → unclassified, always require_approval, never auto-executed.
    // Legacy K: the definition it is requested against is its current draft — the gate then runs
    // it after approval only if it still runs that definition.
    const current = await getOperation(client, workspaceId, gatekeeperId, operationName);
    // Legacy 232: with no draft the workspace holds no definition, and a request against none can
    // never execute (`approvedOperationDigest`, action-executor.ts) — refused here rather than
    // queued for approval under a caller-chosen name. Only for a gate inside the caller's governed
    // scope: outside it the request is still recorded as `denied` below (I7, P2-1), so a 404 here
    // cannot tell a caller which names exist on a gate it may not act on.
    // Review #493 M1: only a draft the caller may see counts (D-26 — its proposer, or the owner /
    // a builder; for a Handle, the member it acts for). Anyone else's draft answers exactly what no
    // draft would — 404 `none`, or `deprecated` when the identity was once published — so the 404
    // cannot tell an agent which names other people have drafted (I17).
    const draft =
      current?.status === 'draft' &&
      operationVisibleTo({ principalId: onBehalfOf, role: onBehalfOfRole }, current)
        ? current
        : null;
    if (
      draft === null &&
      (governedScope.resources[GATEKEEPER_RESOURCE_SCOPE_KEY] ?? []).includes(gatekeeperId)
    ) {
      // Review #493 on #593 (P3): one query, whatever `current` is — an unseen draft, a
      // deprecated identity and no row at all take the same path, so their timing does not tell
      // them apart either.
      const deprecated = await hasDeprecatedOperation(
        client,
        workspaceId,
        gatekeeperId,
        operationName,
      );
      throw new UnknownOperationError(gatekeeperId, deprecated ? 'deprecated' : 'none');
    }
    return runGovernedRequest(client, workspaceId, {
      operationDigest: draft !== null ? operationRecordDigest(draft) : NO_OPERATION_DEFINITION,
      target: null,
      gatekeeper,
      operationName,
      operationParams: resolvedParams,
      onBehalfOf,
      actorRuntime,
      requesterScope: governedScope,
      blastRadius: 'medium',
      autoApprovable: false,
      awaitDecision: true,
      idempotencyKey,
      parentWorkerRunId,
      workerRun: workerRun ?? undefined,
      callerHandle,
      principalAutoApproveLowEnabled,
    });
  }

  const operation = published.operation;
  // P-B1 决定 ② (cloudflare-os `classifyTool`): an execute-class MCP tool auto-approves only when
  // the linked platform instance is `vetted` ∧ `!destructiveHint` ∧ `idempotentHint`, read now — a
  // BYO MCP endpoint (no link) never does. Non-MCP gates keep I8's double signal untouched.
  const mcpTrustBlocked =
    gatekeeper.transportKind === 'mcp' &&
    !mcpAutoApproveAllowed({
      trust: platformTrustOf(platformPolicy),
      destructiveHint: operation.destructive_hint,
      idempotentHint: operation.idempotent_hint,
    });
  return runGovernedRequest(client, workspaceId, {
    operationDigest: operationRecordDigest(published),
    target: actionTargetOf(operation, resolvedParams),
    gatekeeper,
    operationName,
    operationParams: resolvedParams,
    onBehalfOf,
    actorRuntime,
    principalAutoApproveLowEnabled,
    requesterScope: governedScope,
    blastRadius: operation.blast_radius,
    autoApprovable: operation.auto_approvable && !mcpTrustBlocked,
    mcpTrustBlocked,
    awaitDecision: operation.await_decision,
    idempotencyKey,
    parentWorkerRunId,
    workerRun: workerRun ?? undefined,
    callerHandle,
  });
};

/** `observeRefusal`'s answer as the error each condition has always surfaced as (404 for an
 *  unknown gate / unpublished Operation, 403 `operation_disabled` for the platform deny list, 403
 *  for an execute-class Operation) — plus the exclusions, 403 naming the reason code the
 *  reachability read model reports for the same gate (`excluded_by_policy` / `excluded_by_profile`,
 *  capability-reachability.ts); a Task scope's is `excluded_by_policy` too (S11 GO11). */
function observeRefusalError(
  refusal: ObserveRefusal,
  gatekeeperId: string,
  operationName: string,
): Error {
  switch (refusal.reason) {
    case 'gate_not_enabled':
      return new GatekeeperNotFoundError(gatekeeperId);
    case 'gatekeeper_detached':
      return operationDisabledError(gatekeeperId, operationName, undefined, refusal.reason);
    case 'disabled_by_platform':
      return operationDisabledError(gatekeeperId, operationName, refusal.connector, refusal.cutoff);
    case 'no_published_operation':
      return new OperationNotFoundError(gatekeeperId, operationName);
    case 'not_observe_class':
      return new ForbiddenError(
        `observe_operation: ${quotedName(operationName)} on gatekeeper ${gatekeeperId} is ${refusal.mode}-class — delegate it through invoke_worker (a Worker requests it via request_action)`,
      );
    case 'excluded_by_policy':
      // S11 GO11: same code for the Task's observation scope — the text says which policy applies,
      // and that nobody lifts the Task's for this Task.
      return refusal.policy === 'task_scope'
        ? new ForbiddenError(
            `excluded_by_policy: gatekeeper ${gatekeeperId} is outside the observation scope of Task ${refusal.taskId}, which this Worker runs — the scope is fixed when the Task is created`,
          )
        : new ForbiddenError(
            `excluded_by_policy: gatekeeper ${gatekeeperId} is left out by this workspace's AgentPolicy gate limit — a workspace owner changes it on Models & Quotas`,
          );
    case 'excluded_by_profile':
      return new ForbiddenError(
        `excluded_by_profile: gatekeeper ${gatekeeperId} is unticked in the calling member's own AgentProfile (My Agent)`,
      );
  }
}

/** Same `operation_disabled:` prefix for every cut-off (callers and the console key on it); the text
 *  says which one applies, since each is lifted by someone else. Legacy 220:
 *  an `OperationDisabledError`, which the dispatcher audits as a refused gate call. */
function operationDisabledError(
  gatekeeperId: string,
  operationName: string,
  connector: string | undefined,
  cutoff: OperationDisabledCutoff | undefined,
): OperationDisabledError {
  if (cutoff === 'self_connection_suspended') {
    return new OperationDisabledError(
      `operation_disabled: ${quotedName(operationName)} on gatekeeper ${gatekeeperId} is disabled by the platform: this workspace's own "${connector}" connection to it is suspended`,
      gatekeeperId,
      operationName,
      cutoff,
    );
  }
  if (cutoff === 'gatekeeper_detached') {
    return new OperationDisabledError(
      `operation_disabled: ${quotedName(operationName)} on gatekeeper ${gatekeeperId} cannot be called: a workspace owner detached this system from the workspace`,
      gatekeeperId,
      operationName,
      cutoff,
    );
  }
  return new OperationDisabledError(
    `operation_disabled: ${quotedName(operationName)} on gatekeeper ${gatekeeperId} is disabled by the platform for connector "${connector}"`,
    gatekeeperId,
    operationName,
    cutoff,
  );
}

/** P-B1: the per-call half of "按 Operation 开关" — no policy = disables nothing; a catalog gate's
 *  connector deny list and a self-connected gate's suspension (P0b) are the two platform cut-offs,
 *  a gate its workspace's owner detached (C-011) the workspace's own.
 *  Routes through `operationPlatformStatus`
 *  (application/gates/store.ts), the one shared predicate `disabledOperationsFor`
 *  (gatekeeper-read-handlers.ts) and `computeCapabilityReachability` (capability-reachability.ts)
 *  also consult now — the production incident this fixes was exactly the console's own reachability
 *  read model re-deriving this decision on its own and getting it wrong (never consulting the deny
 *  list at all). `request_action` calls it for every mode (the execute path too); the observe
 *  path's own check is the same predicate inside `observeRefusal`. */
function assertOperationEnabled(
  platformPolicy: GatekeeperPlatformPolicy | null,
  gatekeeperId: string,
  operationName: string,
): void {
  const status = operationPlatformStatus(platformPolicy, operationName);
  if (status.disabled) {
    throw operationDisabledError(gatekeeperId, operationName, status.connector, status.reason);
  }
}
