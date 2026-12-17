import { INVOKE_WORKER_MAX_WAIT_TIMEOUT_SECONDS } from '@nexttime/shared';
import type { CapabilityChannel, HandleClaims } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { withWorkspace } from '../../adapters/db/pool.js';
import {
  readAgentProfile,
  readEffectiveAgentProfile,
} from '../../governance/agent-profile/index.js';
import {
  type PresentedCredential,
  WORKER_CEILING_CAPABILITIES,
} from '../../governance/capability/index.js';
import { getGatekeeper } from '../../governance/gatekeepers/index.js';
import { shownFreeTextIn } from '../../governance/redaction/index.js';
import {
  composeSystemPrompt,
  readInstanceInstructions,
} from '../platform/instance-instructions.js';
import { resolveActiveRuntimeImage } from '../platform/runtime.js';
import { requirePublishedWorkerDefinition } from '../worker/index.js';
import { allotChildTokenBudget, takeChildBudgetFromCaller } from './child-budget.js';
import { readDefinitionContent, resolveSkillsInline } from './definition-content.js';
import { delegationOriginOfCall, readTaskDelegationOrigin } from './delegation-origin.js';
import { lockGoalStepForNewWork, readTaskGoalStep } from './goal-step.js';
import {
  computeChildHandleScope,
  defaultWorkerCapabilities,
  resolveParentAuthorityWithBasis,
  resolveRequestedGateIds,
} from './handle-mint.js';
import type { DeclaredGateRecord, MintWorkerRunHandleInput } from './handle-mint.js';
import { failTaskAndReapWorkerRuns, reactToSupervisorStatus } from './lifecycle.js';
import { narrowObserveScope, readTaskObserveScope } from './observe-scope.js';
import { assertTaskQuotas, lockTaskQuotas } from './quota-check.js';
import { taskTokenBudget } from './quotas.js';
import type { TaskRuntimeDeps } from './runtime.js';
import { failedStartReason, spawnWorkerRun } from './spawn.js';
import { recordTaskTransition } from './transition-log.js';
import {
  InvokeWorkerDefinitionNotEnabledError,
  InvokeWorkerValidationError,
  QuotaExceededError,
  TASK_ROW_COLUMNS,
  type TaskRow,
  WORKER_RUN_ROW_COLUMNS,
  type WorkerRunRow,
  mapTaskRow,
  mapWorkerRunRow,
} from './types.js';

/**
 * application/task/invoke: `invoke_worker` (design doc §5.1.4 "invoke_worker(definition@version,
 * input, wait, timeout) → result | task_id", §8.1/§8.2, §5.4 I18; docs/development-tasks.md S2.7).
 *
 * **Why only the queued Task is written in the `client`/transaction `application/gateway/
 * dispatch.ts`'s `dispatchCapability` opens for the capability call:** every other capability
 * handler in this codebase does its work inside that one transaction, which commits only after the
 * handler returns. `invoke_worker` cannot do all of it there: it mints a CapabilityHandle the spawned Worker container must
 * be able to *use immediately* (its very first API call back to the kernel verifies that Handle
 * against `capability_handles`, which is invisible to any other connection until the inserting
 * transaction commits — `governance/capability/handles.ts`'s `createDbRevocationCheck` fails
 * *closed* on an unknown `jti`, so an uncommitted Handle looks exactly like a revoked one). Holding
 * `dispatchCapability`'s single transaction open across a `wait=true` poll (up to 90s by default)
 * would therefore make the very Worker it just spawned unable to authenticate for the entire wait
 * window — a self-inflicted deadlock, not merely a missed optimization. The WorkerRun and its
 * Handle are therefore created by `start` (`PreparedWorkerInvocation`), in its own short
 * `withWorkspace(deps.pool, ...)` transactions (`TaskRuntimeDeps.pool` — see `runtime.ts`'s own doc
 * comment), after the queued Task has committed and before any waiting begins.
 *
 * Legacy 1087 (#1764 review `tx1074-invoke-prepare-orphan`): the queued Task itself, and the reads
 * and quota checks before it (`prepareWorkerInvocation`), run on the caller's transaction —
 * dispatch.ts's for `invokeWorkerHandler`, with the call's audit row. Until then they ran in
 * transactions of their own beside it, so a call whose transaction then failed left a committed
 * `queued` Task with no WorkerRun for the reaper's `spawn_lost` sweep, and the nested connection
 * waited on the quota lock while the dispatch transaction held its own.
 *
 * **P1-4 fix (review job 652a4abc): the `wait:true` poll itself is two-phase, same shape
 * `request_action` established.** Handle-usability was never the only problem here — even with
 * every one of `invokeWorkerCreate`'s own transactions committing independently, the *original*
 * single-function `invokeWorker` awaited the whole `wait:true` poll (up to 90s) from *inside*
 * `invokeWorkerHandler`, which itself runs inside `dispatch.ts`'s own `withWorkspace` transaction
 * — that outer transaction (and the pool connection under it) stayed open, idle, for the entire
 * wait regardless of what `invokeWorkerCreate` committed underneath it. Under load this can
 * exhaust the pool and block unrelated callers (e.g. a Worker's own `report_task_result`).
 * `invokeWorkerHandler` now calls `prepareWorkerInvocation` (no wait on another process) for its
 * phase-1 result and defers the WorkerRun's spawn (legacy 1074, site 11: worker-supervisor, up to
 * 30 s) and any `wait:true` polling (`waitForOutcome`, exported below) to `afterCommit` — run only
 * *after* the phase-1 transaction has committed, holding no transaction of its own across either.
 * `invokeWorkerCreate` (prepare, then start) and `invokeWorker` (also below) remain thin
 * single-call convenience wrappers — create, then optionally wait — used directly by every existing
 * test and any caller that already manages its own transaction lifetime.
 *
 * **Quota checks (I18) run before anything is created**, in the same transaction as the Task's
 * INSERT — a violation rolls the whole thing back, so a rejected `invoke_worker` call never leaves
 * a half-created Task behind.
 */

// fix/invoke-worker-wait-and-outbox-prune: sourced from the shared ceiling (`@nexttime/shared`'s
// `INVOKE_WORKER_MAX_WAIT_TIMEOUT_SECONDS`) so the kernel's own default and the paramsSchema
// `.max()` clamp on `timeout` (capabilities.ts) can never drift apart — this re-export is kept
// (rather than inlining the import at every call site) since every existing caller/test already
// imports `DEFAULT_WAIT_TIMEOUT_SECONDS` from this module.
export const DEFAULT_WAIT_TIMEOUT_SECONDS = INVOKE_WORKER_MAX_WAIT_TIMEOUT_SECONDS;
const DEFAULT_WAIT_POLL_INTERVAL_MS = 500;
/** A WorkerRun Handle's ttl is the Task's own duration limit plus this grace window, so the
 *  Worker can still finish reporting its result (S2.9) after its own deadline fires without its
 *  credential going stale mid-report. */
const HANDLE_TTL_GRACE_SECONDS = 300;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Clamps a caller-provided `timeout` (seconds, `invoke_worker`'s own param) to
 * `DEFAULT_WAIT_TIMEOUT_SECONDS` and converts to milliseconds for `waitForOutcome`. Defense in
 * depth alongside the schema-level `.max()` (`@nexttime/shared`'s `capabilities.ts`, enforced by
 * `dispatchCapability`) for the two callers that reach `waitForOutcome` without going through that
 * validation: `invokeWorker` below (every existing test/caller) and `application/gateway/
 * handlers.ts`'s `invokeWorkerHandler` (its `afterCommit` runs after `dispatchCapability`'s own
 * `safeParse` already succeeded, but re-derives `timeoutMs` from the same raw `input.timeout`
 * rather than trusting it stayed within bounds across that boundary) — same "schema rejects above
 * the ceiling, resolve-time code also clamps" two-layer convention `application/task/quotas.ts`'s
 * `resolveQuotas` already uses for `HARD_MAX_DEPTH`.
 */
export function resolveWaitTimeoutMs(timeoutSeconds: number | undefined): number {
  return (
    Math.min(timeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS, DEFAULT_WAIT_TIMEOUT_SECONDS) * 1000
  );
}

export interface InvokeWorkerCallerCtx {
  readonly principalId: string;
  readonly channel: CapabilityChannel;
  readonly claims?: HandleClaims;
  /**
   * The Turn (`activities.id`, `kind='agent_turn'`) that generated this `invoke_worker` call, if
   * any — design doc §5.2 `Turn --generated--> Task`; docs/development-tasks.md S2.11 deliverable
   * 4. Resolved by the caller (`application/gateway/handlers.ts`'s `invokeWorkerHandler`, via
   * `application/host-bridge`'s `findAttributableTurn`) *before* calling `invokeWorker` — this
   * module never resolves it itself, matching `invoke_worker`'s existing rule that everything
   * needed to create the Task is passed in, not re-derived (`caller`'s other fields are handled
   * the same way). `undefined` when the call had no attributable running Turn (e.g. the human
   * channel, or a Handle call outside any Turn) — `tasks.created_by_activity_id` stays `null` in
   * that case, exactly as it always has (S2.7's own doc comment on that column: "写这条边是 S2.11
   * 自己的职责范围").
   */
  readonly turnId?: string;
  /**
   * S11 AA5a-1 (plan I-A7, the AA5 plan's F2): the admin agent session this call came through,
   * when it did — the caller's Principal is then the administrator's own, so this is what records
   * that the agent started the Task (`tasks.admin_agent_session_id`, task 0013, whose guard holds it
   * to an `admin_agent` session of that Principal in a trial workspace). Resolved and checked by
   * the caller (`invokeWorkerHandler`, `assertAdminAgentInTrialWorkspace`); a Worker's own nested
   * call never has one.
   */
  readonly adminAgentSessionId?: string;
  /**
   * Legacy 712: on the human channel, the credential the call was authenticated with
   * (`CapabilityHandlerContext.presentedCredential`) — the Worker's Handle is issued only while it
   * is still live. Absent on the Handle channel (the caller's Handle is the parent basis) and on a
   * call the platform makes on the person's behalf (fake-invoke-worker's scripted Turn).
   */
  readonly credential?: PresentedCredential;
}

export interface InvokeWorkerInput {
  readonly definitionId: string;
  readonly version: number;
  readonly input: unknown;
  readonly wait?: boolean;
  /** Seconds — design doc §8.2 "默认 90 秒". */
  readonly timeout?: number;
  readonly gates?: readonly string[];
  /**
   * 2026-10-02 review R-54 (decision D-12): the *stored* key, already scoped or derived by the
   * caller — `application/gateway/handlers.ts`'s `invokeWorkerHandler` always passes one
   * (`explicit:…` for a caller-supplied `idempotencyKey`, `auto:…` derived otherwise), the same
   * two kinds `request_action` stores. A call whose key matches an existing Task returns that Task
   * instead of creating one: an explicit key in any status, a derived key (`auto:` prefix) only
   * while the Task is not yet terminal (`replayableTaskByIdempotencyKey`). Omitted (direct callers
   * such as tests and `fake-invoke-worker.ts`), nothing is deduped — the behaviour before R-54.
   */
  readonly idempotencyKey?: string;
}

/**
 * Kernel-internal choices about the Task `invokeWorkerCreate` creates — never a wire param: the
 * capability handler (`invokeWorkerHandler`) never passes them, whatever `invoke_worker`'s params
 * carry.
 */
export interface InvokeWorkerTaskOptions {
  /** S11 GO11: the only Gatekeepers the Task's Workers may observe through (application/task/
   *  observe-scope.ts). Narrowed by the caller's own Task scope when the caller is a Worker of a
   *  scoped Task; omitted, the Task takes that scope as it is, or none. */
  readonly observeScope?: readonly string[];
}

/** D-12: the prefix `invokeWorkerHandler` puts on a key the caller did not supply. Must match the
 *  `like 'auto:%'` predicates in migrations/task/0005_task_idempotency_key.sql. */
export const DERIVED_TASK_IDEMPOTENCY_KEY_PREFIX = 'auto:';

/** D-12: the Task statuses a derived key still dedupes against — every status before a terminal
 *  one. Must match task 0005's in-flight index predicate. */
const IN_FLIGHT_TASK_STATUSES: readonly TaskRow['status'][] = [
  'created',
  'queued',
  'running',
  'waiting_approval',
];

/** A collapsed duplicate waits at most this many polls for the original call's WorkerRun row — see
 *  `replayExistingTask`. Attempt-counted rather than clock-based so an injected fixed `deps.now`
 *  cannot make it spin. */
const REPLAY_WORKER_RUN_POLL_ATTEMPTS = 50;
const REPLAY_WORKER_RUN_POLL_INTERVAL_MS = 100;

export interface InvokeWorkerResult {
  readonly taskId: string;
  readonly workerRunId: string;
  readonly status: TaskRow['status'];
  /** Present only when `wait` reached a terminal Task status within `timeout` — shown as every
   *  read of a Task's result shows it (`shownFreeTextIn`, legacy 420: a result stored before the
   *  Worker report was scrubbed at write reads masked). */
  readonly result?: unknown;
  readonly failureReason?: string | null;
}

async function resolveCallerWorkerRun(
  client: PoolClient,
  workspaceId: string,
  sessionId: string,
): Promise<WorkerRunRow | null> {
  const result = await client.query(
    `select ${WORKER_RUN_ROW_COLUMNS} from worker_runs where workspace_id = $1 and session_id = $2`,
    [workspaceId, sessionId],
  );
  const row = result.rows[0];
  return row ? mapWorkerRunRow(row) : null;
}

/** S10 E1: the Turn that generated `taskId` (`tasks.created_by_activity_id`), inherited by every
 *  Task a Worker of that Task invokes. */
async function readTaskGeneratingTurnId(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<string | null> {
  const result = await client.query<{ created_by_activity_id: string | null }>(
    'select created_by_activity_id from tasks where workspace_id = $1 and id = $2',
    [workspaceId, taskId],
  );
  return result.rows[0]?.created_by_activity_id ?? null;
}

/**
 * The Task a call with `idempotencyKey` returns instead of creating one, if any (R-54 / D-12): an
 * explicit key matches its one Task in any status; a derived key (`auto:` prefix) matches only a
 * Task that is not yet terminal. Run inside `insertQueuedTaskWithQuotaCheck`'s per-principal
 * advisory lock — every key embeds the principal (explicit: `on_behalf_of`; derived: the session,
 * which belongs to one principal, or the principal itself), so no other call can be inserting a
 * row with this key concurrently, and the read is exact. Task 0005's partial unique indexes
 * enforce the same invariant in the database.
 */
async function replayableTaskByIdempotencyKey(
  client: PoolClient,
  workspaceId: string,
  idempotencyKey: string,
): Promise<TaskRow | null> {
  const result = idempotencyKey.startsWith(DERIVED_TASK_IDEMPOTENCY_KEY_PREFIX)
    ? await client.query(
        `select ${TASK_ROW_COLUMNS} from tasks
         where workspace_id = $1 and idempotency_key = $2 and status = any($3::text[])
         limit 1`,
        [workspaceId, idempotencyKey, IN_FLIGHT_TASK_STATUSES],
      )
    : await client.query(
        `select ${TASK_ROW_COLUMNS} from tasks
         where workspace_id = $1 and idempotency_key = $2
         limit 1`,
        [workspaceId, idempotencyKey],
      );
  const row = result.rows[0];
  return row ? mapTaskRow(row) : null;
}

/**
 * The result a collapsed duplicate returns: the existing Task, its newest WorkerRun, and — when
 * the Task is already terminal (an explicit key's replay) — its result. The original call commits
 * its `queued` Task a moment before `spawnWorkerRun` commits the WorkerRun row (two transactions,
 * see `insertQueuedTaskWithQuotaCheck`'s doc comment), so a duplicate arriving in that gap (two
 * identical calls sent together) polls briefly for the row. A Task that still has none afterwards
 * — its call failed before creating one, or a kernel crash left it `queued` until the reaper's
 * `spawn_lost` sweep fails it — is reported as an error rather than collapsed onto silently.
 */
async function replayExistingTask(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  onBehalfOf: string,
  taskId: string,
): Promise<InvokeWorkerResult> {
  const sleep = deps.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt += 1) {
    const { task, workerRunId } = await withWorkspace(
      deps.pool,
      { workspaceId, principalId: onBehalfOf },
      async (client) => {
        const runResult = await client.query<{ id: string }>(
          `select id from worker_runs where workspace_id = $1 and task_id = $2
           order by attempt desc, started_at desc, id desc
           limit 1`,
          [workspaceId, taskId],
        );
        return {
          task: await readTask(client, workspaceId, taskId),
          workerRunId: runResult.rows[0]?.id,
        };
      },
    );
    if (task && workerRunId) {
      const terminal = TERMINAL_TASK_STATUSES.includes(task.status);
      return {
        taskId,
        workerRunId,
        status: task.status,
        ...(terminal
          ? { result: shownFreeTextIn(task.result), failureReason: task.failureReason }
          : {}),
      };
    }
    if (
      !task ||
      TERMINAL_TASK_STATUSES.includes(task.status) ||
      attempt >= REPLAY_WORKER_RUN_POLL_ATTEMPTS
    ) {
      throw new Error(
        `invoke_worker: an identical earlier call created Task ${taskId}, which has no WorkerRun ` +
          `(status ${task?.status ?? 'unknown'}) — read it with get_task`,
      );
    }
    await sleep(REPLAY_WORKER_RUN_POLL_INTERVAL_MS);
  }
}

/**
 * The quota-gated "insert one queued Task row" step of `invokeWorkerCreate` (which goes on to
 * spawn a WorkerRun for it). Kept as its own function so the I18 depth/concurrency/cost-budget
 * checks and the INSERT stay inside one advisory-locked transaction (P2-6 fix's own reasoning,
 * below). It used to be shared with `create_task`'s "create only, never spawn" `createTask`, retired
 * in W5 (docs/code-review-2026-09-10.md §3.2) — a second caller must keep running these checks
 * inside this same locked transaction, never around it.
 *
 * R-54: with an `idempotencyKey`, a matching Task (`replayableTaskByIdempotencyKey`) is looked up
 * first under the same lock, and when found it is returned as `replay` — no quota check (nothing
 * new is created), no insert, no audit row.
 */
async function insertQueuedTaskWithQuotaCheck(
  client: PoolClient,
  workspaceId: string,
  caller: InvokeWorkerCallerCtx,
  input: {
    readonly definitionId: string;
    readonly version: number;
    readonly input: unknown;
    readonly idempotencyKey?: string;
    /** Legacy 967 stage 4: the invoked definition's `tokenBudget`, when it declares one. */
    readonly declaredTokenBudget?: number;
  },
  options: InvokeWorkerTaskOptions,
): Promise<
  | { readonly kind: 'replay'; readonly task: TaskRow }
  | {
      readonly kind: 'created';
      readonly newDepth: number;
      readonly parentWorkerRun: WorkerRunRow | null;
      readonly task: TaskRow;
    }
> {
  // P2-6 fix (review job 652a4abc: "quota checks in separate txns, no lock → concurrent invokes
  // exceed maxConcurrentWorkerRunsPerUser"): the I18 quota checks and the Task INSERT that makes
  // the *next* caller's own concurrency count accurate now share one transaction, serialized per
  // (workspace, principal) by a transaction-scoped advisory lock (`pg_advisory_xact_lock`, the same
  // "auto-released at COMMIT/ROLLBACK" convention `application/chat/service.ts`'s own
  // `insertChatMessage` already uses for its own sequence-allocation race) — a second concurrent
  // `invoke_worker` call for the same principal blocks here until the first call's transaction
  // (`client`'s: dispatch.ts's, legacy 1087) commits or rolls back, then re-reads the
  // *already-committed* count.
  //
  // **Deviation from the S2.7 dispatch text's own "每用户并发 WorkerRun" wording**: the concurrency
  // count below is `tasks.status in ('queued','running','waiting_approval')`, not a `worker_runs`
  // join (the pre-existing query, still used by `find_workers`'s own unrelated depth math is not
  // affected). `worker_runs` rows are deliberately created in a *separate*, later-committed
  // transaction (`spawnWorkerRun`'s own module doc comment: a freshly-minted Handle must be usable
  // before any Task/WorkerRun creation transaction... commits, so it cannot share this lock without
  // reopening the exact race this fix closes) — locking around a `tasks` count instead means the
  // count and the row that makes the *next* caller's own count accurate are atomic with each
  // other, which no `worker_runs`-based count could achieve without an equally-locked WorkerRun
  // insert. A `queued`/`running`/`waiting_approval` Task has, in every real case, exactly one
  // active WorkerRun underneath it (a crash-requeue terminates the old one before spawning a new
  // one — `lifecycle.ts`'s `spawnWorkerRunForRetry`), so this is a faithful proxy for "concurrent
  // WorkerRuns per user", not a different quota.
  const callerWorkerRun = caller.claims
    ? await resolveCallerWorkerRun(client, workspaceId, caller.claims.sid)
    : null;
  // S11 GO1: a nested child Task runs for the same goal step as its caller's Task — I-G4's
  // per-step dedupe and I-G9's checks judge it by that step. It takes no attempt number:
  // attempts are the advancer's alone (I-G1).
  const goalStep = callerWorkerRun
    ? await readTaskGoalStep(client, workspaceId, callerWorkerRun.taskId)
    : null;
  // S11 GO3a (I-G9): only a running or waiting step takes a new child Task. The StepRun's share
  // lock is taken before the quota lock below — the advancer takes its StepRun locks before
  // the same quota lock, so both lock in one order.
  if (goalStep) {
    await lockGoalStepForNewWork(client, workspaceId, goalStep.stepRunId, 'invoke_worker');
  }

  await lockTaskQuotas(client, workspaceId, caller.principalId);

  if (input.idempotencyKey) {
    const existing = await replayableTaskByIdempotencyKey(
      client,
      workspaceId,
      input.idempotencyKey,
    );
    if (existing) return { kind: 'replay' as const, task: existing };
  }

  const depth = (callerWorkerRun?.depth ?? 0) + 1;
  // S10 E1 (leftover 123 "嵌套 Worker 的 Task 没有 Turn 归属"): a Worker's own `invoke_worker`
  // belongs to the Turn that generated its root Task — read off the caller's own Task, never
  // `caller.turnId`, which the handler resolves from the *human* principal's running Turn
  // (whatever chat they are in now, or none). Lineage stays in `parent_worker_run_id`.
  const generatingTurnId = callerWorkerRun
    ? await readTaskGeneratingTurnId(client, workspaceId, callerWorkerRun.taskId)
    : (caller.turnId ?? null);
  const resolvedQuotas = await assertTaskQuotas(
    client,
    workspaceId,
    caller.principalId,
    input.definitionId,
    depth,
  );
  // A Worker's child Task spends its caller's tokens (`child-budget.ts`): inside a goal step its
  // budget comes out of the goal's free headroom, then out of its caller's unspent budget (S11
  // GO3a, I-G6, #619 deviation 6; review #493 P2-1 on #626); outside a goal out of its caller's
  // unspent budget alone (legacy 971) — read under the quota lock, which the advancer's attempts
  // take too. A Task the entry agent starts takes its own budget: what its definition declares,
  // held to the workspace's cap, else the workspace default (legacy 967 stage 4); a child is lent
  // no more than that.
  let tokenBudget = taskTokenBudget(resolvedQuotas, input.declaredTokenBudget);
  let fromCaller = 0;
  if (callerWorkerRun) {
    const allotted = await allotChildTokenBudget(client, workspaceId, {
      goalRunId: goalStep?.goalRunId ?? null,
      callerTaskId: callerWorkerRun.taskId,
      defaultTokenBudget: tokenBudget,
    });
    if (!allotted) {
      throw goalStep
        ? new QuotaExceededError(
            'goal_budget_exhausted',
            `${input.definitionId}: goal run ${goalStep.goalRunId} has no token budget left`,
          )
        : new QuotaExceededError(
            'task_budget_exhausted',
            `${input.definitionId}: task ${callerWorkerRun.taskId} has no token budget left to give a child Task`,
          );
    }
    tokenBudget = allotted.tokenBudget;
    fromCaller = allotted.fromCaller;
  }

  // S11 GO11: a Worker of a scoped Task gives the Task it invokes that scope (narrowed by any
  // asked for) — task 0010's `worker_runs` trigger refuses the spawn otherwise.
  const observeScope = narrowObserveScope(
    callerWorkerRun
      ? await readTaskObserveScope(client, workspaceId, callerWorkerRun.taskId)
      : null,
    options.observeScope ?? null,
  );
  // Legacy 1118: the grant the Task is started under, when the person can take it back — a
  // Worker's child Task carries its caller's Task's (task/0022 holds it to that), a top-level call
  // the client session or API key it came with. A crash retry and a continuation check it.
  const origin = callerWorkerRun
    ? await readTaskDelegationOrigin(client, workspaceId, callerWorkerRun.taskId)
    : await delegationOriginOfCall(client, workspaceId, caller);

  const taskResult = await client.query(
    `insert into tasks (
       workspace_id, status, on_behalf_of, created_by_activity_id, worker_definition_id,
       worker_definition_version, input, token_budget, duration_limit_sec, idempotency_key,
       goal_run_id, step_run_id, plan_revision, observe_scope, admin_agent_session_id,
       budget_lent_by, budget_lent, origin_session_id, origin_api_key_id
     ) values ($1, 'queued', $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13::uuid[], $14,
       $15, $16, $17, $18)
     returning ${TASK_ROW_COLUMNS}`,
    [
      workspaceId,
      caller.principalId,
      generatingTurnId,
      input.definitionId,
      input.version,
      JSON.stringify(input.input ?? null),
      tokenBudget,
      resolvedQuotas.defaultDurationLimitSec,
      input.idempotencyKey ?? null,
      goalStep?.goalRunId ?? null,
      goalStep?.stepRunId ?? null,
      goalStep?.planRevision ?? null,
      observeScope,
      callerWorkerRun ? null : (caller.adminAgentSessionId ?? null),
      callerWorkerRun && fromCaller > 0 ? callerWorkerRun.taskId : null,
      fromCaller,
      origin.sessionId,
      origin.apiKeyId,
    ],
  );
  const row = taskResult.rows[0];
  if (!row)
    throw new Error('insertQueuedTaskWithQuotaCheck: tasks INSERT ... RETURNING produced no row');
  const mappedTask = mapTaskRow(row);
  await recordTaskTransition(client, workspaceId, {
    actorPrincipalId: caller.principalId,
    action: 'task.queue',
    taskId: mappedTask.id,
    resultingStatus: 'queued',
  });
  if (callerWorkerRun && fromCaller > 0) {
    await takeChildBudgetFromCaller(client, workspaceId, {
      callerTaskId: callerWorkerRun.taskId,
      childTaskId: mappedTask.id,
      tokens: fromCaller,
      actorPrincipalId: caller.principalId,
    });
  }

  return {
    kind: 'created' as const,
    newDepth: depth,
    parentWorkerRun: callerWorkerRun,
    task: mappedTask,
  };
}

/**
 * `invoke_worker`'s create phase: resolves and validates the WorkerDefinition, runs the I18 quota
 * checks, mints the child Handle, and spawns the WorkerRun — never waits for the Task to reach a
 * terminal (or `waiting_approval`) status. Split out from `invokeWorker` below (P1-4 fix, review
 * job 652a4abc: "dispatch keeps the withWorkspace txn/pool connection open through the wait (≤90s)
 * → pool exhaustion blocks report_task_result"). It is {@link prepareWorkerInvocation} and then
 * the prepared start, for a caller that holds no transaction open across it; `invoke_worker`'s
 * capability handler calls the two halves itself, on either side of its transaction's commit.
 */
export async function invokeWorkerCreate(
  workspaceId: string,
  caller: InvokeWorkerCallerCtx,
  input: InvokeWorkerInput,
  deps: TaskRuntimeDeps,
  options: InvokeWorkerTaskOptions = {},
): Promise<InvokeWorkerResult> {
  const prepared = await withWorkspace(
    deps.pool,
    { workspaceId, principalId: caller.principalId },
    (client) => prepareWorkerInvocation(client, workspaceId, caller, input, deps, options),
  );
  return prepared.start();
}

/** An `invoke_worker` call whose Task exists — created queued, or an earlier identical call's —
 *  and whose WorkerRun is started (or, for a replay, read back) by `start`. */
export interface PreparedWorkerInvocation {
  readonly taskId: string;
  /** Spawns the WorkerRun through worker-supervisor and moves the Task to `running`; a replay
   *  reads the earlier call's WorkerRun instead. Waits on worker-supervisor (spawn up to 30 s, and
   *  the reap's terminate when the spawn fails), so it is called with no transaction open (legacy
   *  1074, docs/kernel-transactions.md §1). */
  readonly start: () => Promise<InvokeWorkerResult>;
}

/** The WorkerDefinition's declared Gatekeepers with each one's current name, for
 *  `resolveRequestedGateIds` (a gate the workspace no longer has keeps its id as its name). */
async function declaredGateRecords(
  client: PoolClient,
  workspaceId: string,
  declaredGates: readonly string[],
): Promise<DeclaredGateRecord[]> {
  const records: DeclaredGateRecord[] = [];
  for (const gateId of declaredGates) {
    const gatekeeper = await getGatekeeper(client, workspaceId, gateId);
    records.push({ id: gateId, name: gatekeeper?.name ?? gateId });
  }
  return records;
}

/**
 * `invoke_worker`'s first half: everything before the WorkerRun's spawn — the WorkerDefinition,
 * the caller's authority, the I18 quota checks and the queued Task's INSERT, all on `client`, the
 * caller's transaction (legacy 1087, this module's doc comment): the Task commits or rolls back
 * with it. Nothing here waits on another process.
 *
 * Legacy 1074 (site 11): `invoke_worker`'s handler runs this inside the dispatch transaction and
 * `start` in `afterCommit`, so the spawn never waits on worker-supervisor while that transaction is
 * open. A kernel that stops between the two leaves the Task `queued` with no WorkerRun; the reaper's
 * `spawn_lost` sweep fails it, as for a crash between the INSERT and the spawn before.
 */
export async function prepareWorkerInvocation(
  client: PoolClient,
  workspaceId: string,
  caller: InvokeWorkerCallerCtx,
  input: InvokeWorkerInput,
  deps: TaskRuntimeDeps,
  options: InvokeWorkerTaskOptions = {},
): Promise<PreparedWorkerInvocation> {
  const definition = await requirePublishedWorkerDefinition(
    client,
    workspaceId,
    { definitionId: input.definitionId, version: input.version },
    caller.principalId,
  );

  if (definition.kind !== 'worker') {
    throw new InvokeWorkerValidationError(
      `invoke_worker: WorkerDefinition ${input.definitionId}@${input.version} is kind ` +
        `"${definition.kind}", not "worker" — only a worker-kind WorkerDefinition may be invoked`,
    );
  }

  const content = readDefinitionContent(definition.definition);
  const declaredCapabilities =
    content.capabilities ?? defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES);
  const declaredGates = content.gates ?? [];
  // `ensureWorkerAgentPrincipal`'s `display_name` input (spawn.ts) — the WorkerDefinition's own
  // declared `name` (packages/shared/src/worker-definition.ts, optional) when present, else the
  // definition id itself so the agent principal is still identifiable without one.
  const definitionName =
    typeof definition.definition.name === 'string' ? definition.definition.name : definition.id;

  const {
    parentAuthority: { authority: parentAuthority, basis: issuanceBasis },
    resolvedSkills,
    effectiveModel,
    agentProfile,
    systemPrompt,
    image,
  } = {
    parentAuthority: await resolveParentAuthorityWithBasis(client, workspaceId, caller),
    resolvedSkills: await resolveSkillsInline(client, workspaceId, content.skills ?? []),
    // P-A2: the Worker's system prompt = its WorkerDefinition's own `systemPrompt` + the
    // platform's `instanceInstructions` (docs/platform-admin-design.md §6.6), read fresh here.
    systemPrompt: composeSystemPrompt({
      base: content.systemPrompt,
      instanceInstructions: await readInstanceInstructions(client),
    }),
    // S7-E (P-C §6.5 决定 E1): the platform's active runtime image, read fresh alongside
    // `systemPrompt` above — `undefined` (setting unset) leaves worker-supervisor's own
    // `WORKER_IMAGE` env default in effect, unchanged from before this field existed.
    image: await resolveActiveRuntimeImage(client),
    // S3.13: only read when the WorkerDefinition itself declares no model — the requesting
    // principal's own effective.model is the fallback, never a widening of what the
    // WorkerDefinition author already pinned. `EffectiveAgentProfile.model` is always a
    // concrete `string` (`''` = "nothing configured anywhere",
    // `governance/agent-profile/resolve.ts`'s own doc comment) — normalized to `undefined`
    // here so an unconfigured model never becomes a literal empty-string CMD arg.
    effectiveModel:
      content.model === undefined
        ? (await readEffectiveAgentProfile(client, workspaceId, caller.principalId)).model ||
          undefined
        : undefined,
    // S3.13 runtime consumer (this task): the raw row, not `readEffectiveAgentProfile` — this
    // field carries no AgentPolicy cap (`resolve.ts`'s own doc comment), so `null`/no-row already
    // *is* "no restriction" without needing the "available" resolution machinery; see
    // `InvokeWorkerDefinitionNotEnabledError`'s own doc comment (types.ts) for the full reasoning.
    agentProfile: await readAgentProfile(client, workspaceId, caller.principalId),
  };

  // S3.13 runtime consumer: narrowing only, checked before anything is created (same "before any
  // Task row exists" placement the quota checks below and the attenuation pre-check just after this
  // both already use) — an owner is not exempt (a Profile is a preference the principal set for
  // themselves, not a privilege boundary).
  if (agentProfile?.excludedWorkerDefinitions.includes(input.definitionId)) {
    throw new InvokeWorkerDefinitionNotEnabledError(input.definitionId);
  }

  // R4 (leftover audit "invoke_worker 接受门名"): resolve each of `input.gates` against the
  // WorkerDefinition's own declared Gatekeepers before the attenuation pre-check below, so a
  // caller-supplied gate *name* (not only an id) is accepted when it names exactly one declared
  // Gatekeeper — `resolveRequestedGateIds` (handle-mint.ts) is pure and needs each declared
  // Gatekeeper's current `name`, fetched here (this function already does its own DB reads,
  // handle-mint.ts deliberately does not — see that module's own doc comment). Skipped entirely
  // when `input.gates` is omitted/empty: it then defaults to every declared gate id further down,
  // and there is nothing to resolve.
  const resolvedRequestedGates: readonly string[] | undefined =
    input.gates && input.gates.length > 0
      ? resolveRequestedGateIds(
          input.gates,
          await declaredGateRecords(client, workspaceId, declaredGates),
        )
      : input.gates;

  // Pre-check the child-Handle scope *before* creating anything (docs/development-tasks.md S2.7
  // "quota checks (I18) before anything is created" — this is the attenuation-equivalent of that
  // same rule): a rejection here (e.g. "入口 Handle 请求含 execute 的子 Handle 被拒", S2.7
  // acceptance) never leaves a Task row behind. `spawnWorkerRun` below recomputes the identical,
  // pure result — cheap, and keeps this function from having to thread a precomputed scope through
  // the requeue path too (`lifecycle.ts`'s `spawnWorkerRunForRetry` calls `spawnWorkerRun`
  // directly, with no equivalent pre-check of its own — a requeue attenuates from the failed
  // WorkerRun's own already-granted scope, narrowed to what its person may hold now (legacy 289),
  // which cannot newly fail this check). Pure/synchronous —
  // deliberately run *before* the locked transaction below, not inside it, so an attenuation
  // rejection never even attempts to take the advisory lock.
  computeChildHandleScope({
    parentAuthority,
    declaredCapabilities,
    declaredGates,
    requestedGates: resolvedRequestedGates,
  });

  // I18 quota checks (depth/concurrency/daily cost) + the Task INSERT itself, in one
  // advisory-locked transaction — see `insertQueuedTaskWithQuotaCheck`'s own doc comment (P2-6 fix,
  // review job 652a4abc) for the full "why one shared locked transaction, not per-call" rationale.
  // R-54: a call whose idempotency key matches an existing Task gets that Task back, never a
  // second Worker.
  const inserted = await insertQueuedTaskWithQuotaCheck(
    client,
    workspaceId,
    caller,
    { ...input, declaredTokenBudget: content.tokenBudget },
    options,
  );
  if (inserted.kind === 'replay') {
    const replayed = inserted.task.id;
    return {
      taskId: replayed,
      start: () => replayExistingTask(deps, workspaceId, caller.principalId, replayed),
    };
  }
  const { newDepth, parentWorkerRun, task } = inserted;

  const parentClaimsForLineage: MintWorkerRunHandleInput['parentClaims'] = caller.claims
    ? { jti: caller.claims.jti, exp: caller.claims.exp }
    : undefined;

  const start = async (): Promise<InvokeWorkerResult> => {
    let workerRun: WorkerRunRow;
    try {
      workerRun = await spawnWorkerRun(deps, workspaceId, {
        task,
        parentWorkerRunId: parentWorkerRun?.id ?? null,
        depth: newDepth,
        attempt: 1,
        onBehalfOf: caller.principalId,
        parentAuthority,
        parentClaimsForLineage,
        issuanceBasis,
        declaredCapabilities,
        declaredGates,
        requestedGates: resolvedRequestedGates,
        // S3.13: falls back to the requesting principal's own effective.model only when the
        // WorkerDefinition declares none — never overrides an explicit WorkerDefinition.model.
        model: content.model ?? effectiveModel ?? undefined,
        definitionName,
        skillsInline: resolvedSkills.skillsInline,
        loadedSkills: resolvedSkills.loadedSkills,
        egressDeny: content.egressDeny,
        systemPrompt,
        image,
      });
    } catch (err) {
      // R-09: fail the Task *and* reap its WorkerRun — `lifecycle.ts`'s `failTaskAndReapWorkerRuns`,
      // the same path the `spawn_lost` sweep takes: the run's Handle tree is revoked, and the
      // container a supervisor that answered too late (client timeout) may still have started is
      // best-effort stopped. The Task write stays status-guarded (leftover 67, `failTaskRow`): the
      // Task this function just inserted is `queued` here, but a concurrent `cancelTask` may have
      // moved it on — that status is left as is, with no `task.fail` audit row.
      await failTaskAndReapWorkerRuns(
        deps,
        workspaceId,
        caller.principalId,
        task.id,
        failedStartReason(err, 'spawn_failed'),
      );
      throw err;
    }

    await withWorkspace(
      deps.pool,
      { workspaceId, principalId: caller.principalId },
      async (client) => {
        // Status-guarded UPDATE + rowCount (leftover 67): guard on `queued` — the only status this
        // freshly created Task can legitimately be in here — rather than an unconditional overwrite.
        // If a concurrent `cancelTask` already moved it off `queued` while `spawnWorkerRun` was in
        // flight, skip the transition + audit; the WorkerRun that was just spawned becomes an orphan
        // under the now-cancelled Task until `runTaskReaper`'s duration-limit scan reaps it — the
        // same bounded, self-healing cleanup every other duration-limited WorkerRun already relies on
        // (see `reaper.ts`'s own doc comment), not a new failure mode this guard introduces.
        const updateResult = await client.query(
          "update tasks set status = 'running' where workspace_id = $1 and id = $2 and status = 'queued'",
          [workspaceId, task.id],
        );
        if ((updateResult.rowCount ?? 0) === 0) return;
        await recordTaskTransition(client, workspaceId, {
          actorPrincipalId: caller.principalId,
          action: 'task.start',
          taskId: task.id,
          resultingStatus: 'running',
        });
      },
    );

    return { taskId: task.id, workerRunId: workerRun.id, status: 'running' };
  };
  return { taskId: task.id, start };
}

/**
 * `invoke_worker`'s full flow (the direct entry point every existing test/caller — other than the
 * two-phase capability handler, see `invokeWorkerCreate`'s own doc comment — uses): create, then,
 * when `input.wait`, poll for completion up to `input.timeout` seconds (default 90) before
 * returning `{taskId, status: 'running'}` rather than hanging (design doc §8.2).
 */
export async function invokeWorker(
  workspaceId: string,
  caller: InvokeWorkerCallerCtx,
  input: InvokeWorkerInput,
  deps: TaskRuntimeDeps,
  options: InvokeWorkerTaskOptions = {},
): Promise<InvokeWorkerResult> {
  const created = await invokeWorkerCreate(workspaceId, caller, input, deps, options);
  if (!input.wait) return created;
  return waitForOutcome(
    deps,
    workspaceId,
    caller.principalId,
    created.taskId,
    created.workerRunId,
    {
      timeoutMs: resolveWaitTimeoutMs(input.timeout),
    },
  );
}

const TERMINAL_TASK_STATUSES: readonly TaskRow['status'][] = ['completed', 'failed', 'cancelled'];

/**
 * Polls the Task row (and, opportunistically, the supervisor directly — `lifecycle.ts`'s
 * `reactToSupervisorStatus`) until the Task reaches a terminal status or `options.timeoutMs`
 * elapses, whichever first — never hangs past the timeout (design doc §8.2). Exported (P1-4 fix)
 * so `application/gateway/handlers.ts`'s `invokeWorkerHandler` can run it from `afterCommit`,
 * *after* `dispatch.ts`'s phase-1 transaction has already committed — see `invokeWorkerCreate`'s
 * own doc comment for why holding that transaction open across this wait was the actual defect.
 */
export async function waitForOutcome(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  onBehalfOf: string,
  taskId: string,
  workerRunId: string,
  options: { timeoutMs: number },
): Promise<InvokeWorkerResult> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const deadline = now().getTime() + options.timeoutMs;

  for (;;) {
    const task = await withWorkspace(
      deps.pool,
      { workspaceId, principalId: onBehalfOf },
      (client) => readTask(client, workspaceId, taskId),
    );
    if (
      task &&
      (TERMINAL_TASK_STATUSES.includes(task.status) || task.status === 'waiting_approval')
    ) {
      return {
        taskId,
        workerRunId,
        status: task.status,
        result: shownFreeTextIn(task.result),
        failureReason: task.failureReason,
      };
    }

    // Opportunistically react to the supervisor's own state (rather than only waiting for the
    // background reaper's own, coarser interval) — same reaction logic the reaper uses.
    await reactToSupervisorStatus(deps, workspaceId, onBehalfOf, workerRunId).catch(() => {
      // Best-effort: a transient supervisor/network error here must not abort the wait loop — the
      // next tick, or the background reaper, will retry.
    });

    const remainingMs = deadline - now().getTime();
    if (remainingMs <= 0) {
      const finalTask = await withWorkspace(
        deps.pool,
        { workspaceId, principalId: onBehalfOf },
        (client) => readTask(client, workspaceId, taskId),
      );
      return {
        taskId,
        workerRunId,
        status: finalTask?.status ?? 'running',
        result: finalTask ? shownFreeTextIn(finalTask.result) : undefined,
        failureReason: finalTask?.failureReason,
      };
    }
    await sleep(Math.min(DEFAULT_WAIT_POLL_INTERVAL_MS, remainingMs));
  }
}

export async function readTask(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<TaskRow | null> {
  const result = await client.query(
    `select ${TASK_ROW_COLUMNS} from tasks where workspace_id = $1 and id = $2`,
    [workspaceId, taskId],
  );
  const row = result.rows[0];
  return row ? mapTaskRow(row) : null;
}
