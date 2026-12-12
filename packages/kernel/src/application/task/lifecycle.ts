import {
  type ActionRequestFailureKind,
  type ActionRequestStatus,
  type CapabilityScope,
  IllegalTransition,
  TASK_TRANSITIONS,
  type TaskEvent,
  type TaskFailureReason,
  type TaskStatus,
  WORKER_RUN_TRANSITIONS,
  transition,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { withWorkspace } from '../../adapters/db/pool.js';
import type { TaskSupervisorStatus } from '../../adapters/supervisor-client/index.js';
import { readEffectiveAgentProfile } from '../../governance/agent-profile/index.js';
import { revokeSessions } from '../../governance/capability/index.js';
import { readExecuteAccess } from '../gates/execute-access.js';
import {
  composeSystemPrompt,
  readInstanceInstructions,
} from '../platform/instance-instructions.js';
import { resolveActiveRuntimeImage } from '../platform/runtime.js';
import { getWorkerDefinition } from '../worker/index.js';
import { RetryAuthorityLostError, principalDisabled, retryScopeNow } from './acting-authority.js';
import { returnChildBudgetToCaller } from './child-budget.js';
import { readDefinitionContent, resolveSkillsInline } from './definition-content.js';
import type { TaskRuntimeDeps } from './runtime.js';
import { failedStartReason, spawnWorkerRun } from './spawn.js';
import { recordTaskTransition, recordWorkerRunTransition } from './transition-log.js';
import {
  TASK_ROW_COLUMNS,
  type TaskRow,
  WORKER_RUN_ROW_COLUMNS,
  type WorkerRunRow,
  mapTaskRow,
  mapWorkerRunRow,
} from './types.js';

/**
 * application/task/lifecycle: everything that reacts to a WorkerRun's life ending — crash
 * requeue, terminate (+ Handle revocation down the `parent_worker_run_id` tree), the S2.9 result-
 * contract seam, and the shared "ask the supervisor, react" step both `invoke.ts`'s `wait=true`
 * poll and `reaper.ts`'s interval scan call (design doc §5.5 Task/WorkerRun state machines;
 * docs/development-tasks.md S2.7 "on exit code 0 the Task completes only when S2.9's result
 * contract has been posted ... non-zero exit → requeue once, then failed; terminateTask revokes
 * the child Handle (and its descendants by par chain)").
 */

export async function readTaskRow(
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

export async function readWorkerRunRow(
  client: PoolClient,
  workspaceId: string,
  workerRunId: string,
): Promise<WorkerRunRow | null> {
  const result = await client.query(
    `select ${WORKER_RUN_ROW_COLUMNS} from worker_runs where workspace_id = $1 and id = $2`,
    [workspaceId, workerRunId],
  );
  const row = result.rows[0];
  return row ? mapWorkerRunRow(row) : null;
}

/** How many times {@link revokeWorkerRunAndDescendants} takes the whole tree again after it grew
 *  during the wait, before it goes on in rounds. Each retry needs a spawn under the tree that
 *  committed while the last attempt waited. */
export const WORKER_TREE_REVOKE_ATTEMPTS = 3;

/** Revokes `workerRunId`'s own Handle (its session's Handle(s), `governance/capability`'s
 *  `revokeSessions`) and every descendant WorkerRun's Handle (the `par` chain, walked via
 *  `worker_runs.parent_worker_run_id` — bounded by I18's depth ≤ 3, so this recursion is always
 *  shallow). The whole tree's sessions are gathered first and taken in one statement ordered by id
 *  (the lock order, governance/capability/handles.ts). Idempotent: revoking an already-revoked
 *  Handle is a no-op (`governance/capability/handles.ts`'s `revokeHandle`/`revokeSession` doc
 *  comments).
 *
 *  Legacy 713: a Worker spawning a child (`spawn.ts`) holds its own Handle `for share` while it
 *  writes the child's run, session and Handle; revoking that Handle waits for the spawn to commit,
 *  and the child was not in the tree gathered before the wait. So the tree is gathered again after
 *  the revocation (a new statement, READ COMMITTED: it sees the child). If it grew, the revocation
 *  rolls back to a savepoint, which lets go of the session rows it took, and takes the whole tree
 *  again in one statement. Taking only the new sessions in a later statement would break the lock
 *  order: a second revoker of the same tree that began after the spawn may already hold the child's
 *  session (its id can sort first) and wait on one this revocation holds — 40P01 (#1172 review).
 *
 *  A tree that grows again during each of {@link WORKER_TREE_REVOKE_ATTEMPTS} attempts is then
 *  revoked in rounds, each later round taking the sessions new to it in a statement of its own. A
 *  spawn on the authority of a Handle revoked here that comes later waits for this transaction and
 *  is then refused (`parent_revoked`), so each round only finds what was spawned while the last one
 *  waited — at most one round per level of the tree. Against a second revoker of the same tree such
 *  a round can end in a deadlock error (40P01): one of the two transactions rolls back whole and its
 *  caller sees the error; neither commits with a Handle of its tree left valid. */
export async function revokeWorkerRunAndDescendants(
  client: PoolClient,
  workspaceId: string,
  workerRunId: string,
): Promise<void> {
  for (let attempt = 0; attempt < WORKER_TREE_REVOKE_ATTEMPTS; attempt += 1) {
    const tree = await workerRunTreeSessionIds(client, workspaceId, workerRunId);
    if (tree.length === 0) return;
    await client.query('savepoint worker_tree_revoke');
    await revokeSessions(client, tree);
    const taken = new Set(tree);
    const grown = (await workerRunTreeSessionIds(client, workspaceId, workerRunId)).some(
      (sessionId) => !taken.has(sessionId),
    );
    if (!grown) {
      await client.query('release savepoint worker_tree_revoke');
      return;
    }
    await client.query('rollback to savepoint worker_tree_revoke');
    await client.query('release savepoint worker_tree_revoke');
  }
  const revoked = new Set<string>();
  for (;;) {
    const sessionIds = (await workerRunTreeSessionIds(client, workspaceId, workerRunId)).filter(
      (sessionId) => !revoked.has(sessionId),
    );
    if (sessionIds.length === 0) return;
    await revokeSessions(client, sessionIds);
    for (const sessionId of sessionIds) revoked.add(sessionId);
  }
}

/** The session of `workerRunId` and of every descendant WorkerRun (descendants first). */
async function workerRunTreeSessionIds(
  client: PoolClient,
  workspaceId: string,
  workerRunId: string,
): Promise<string[]> {
  const children = await client.query<{ id: string }>(
    'select id from worker_runs where workspace_id = $1 and parent_worker_run_id = $2',
    [workspaceId, workerRunId],
  );
  const sessionIds: string[] = [];
  for (const child of children.rows) {
    sessionIds.push(...(await workerRunTreeSessionIds(client, workspaceId, child.id)));
  }
  const row = await readWorkerRunRow(client, workspaceId, workerRunId);
  if (row?.sessionId) sessionIds.push(row.sessionId);
  return sessionIds;
}

/** Transitions a WorkerRun to `terminated` (if it is not already there — a no-op, not an error,
 *  when it is: `terminate` a second time should never throw for the caller's convenience, matching
 *  `TaskSupervisorClientPort.terminate`'s own idempotency contract) and revokes its Handle tree.
 *  Does **not** touch the Task's own status — callers decide that separately (a terminated
 *  WorkerRun might be immediately requeued under the same Task, or might be the Task's final
 *  outcome).
 *
 *  Returns whether *this* call moved the run to `terminated` (its guarded UPDATE matched) —
 *  `false` when the run was already terminated or a concurrent call won. 2026-10-02 review R-58:
 *  `reactToSupervisorStatus`'s crash-retry path requeues only on `true`, so of two reactions to the
 *  same crashed run only one can spawn the retry. */
export async function terminateWorkerRunRow(
  client: PoolClient,
  workspaceId: string,
  actorPrincipalId: string,
  workerRunId: string,
  reason: string,
): Promise<boolean> {
  const row = await readWorkerRunRow(client, workspaceId, workerRunId);
  if (!row || row.status === 'terminated') {
    if (row) await revokeWorkerRunAndDescendants(client, workspaceId, workerRunId);
    return false;
  }

  // Status-guarded UPDATE + rowCount (leftover 90, docs/STATUS.md §4 — same race class leftover 67
  // guarded for `tasks`, #293): `readWorkerRunRow` above is a plain SELECT, not `for update` — it
  // takes no row lock, so under READ COMMITTED another writer sharing this same `workerRunId`
  // (`spawn.ts`'s own `provisioning -> running` write, or a second concurrent
  // `terminateWorkerRunRow` call) can still move the status before the UPDATE executes. Condition on
  // the status just read and validated, never an unconditional overwrite. On a lost race re-read:
  //  - already `terminated` (a concurrent `terminateWorkerRunRow` won): that call recorded the
  //    transition; still revoke here too — idempotent — so this caller's revoke never depends on the
  //    other call having reached its own.
  //  - still alive (e.g. `spawn.ts` moved `provisioning -> running` in between): terminate still
  //    wins — retry against the new status. A cancel racing a spawn must not leave the run
  //    `running` with a live Handle under a cancelled Task; callers such as `cancelTask` have
  //    already asked the supervisor to stop it, so the DB row and the Handle are what is left.
  // Bounded: a handful of live statuses, so three attempts settle unless something keeps flapping
  // the row — then throw and let the caller's transaction roll back rather than loop.
  let current = row;
  for (let attempt = 0; attempt < 3; attempt++) {
    transition(WORKER_RUN_TRANSITIONS, current.status, 'terminate');
    const updateResult = await client.query(
      `update worker_runs set status = 'terminated', terminated_at = now()
       where workspace_id = $1 and id = $2 and status = $3`,
      [workspaceId, workerRunId, current.status],
    );
    if ((updateResult.rowCount ?? 0) > 0) {
      await recordWorkerRunTransition(client, workspaceId, {
        actorPrincipalId,
        action: 'worker_run.terminate',
        workerRunId,
        taskId: current.taskId,
        resultingStatus: 'terminated',
        extraAuditPayload: { reason },
      });
      await revokeWorkerRunAndDescendants(client, workspaceId, workerRunId);
      return true;
    }
    const reread = await readWorkerRunRow(client, workspaceId, workerRunId);
    if (!reread) return false;
    if (reread.status === 'terminated') {
      await revokeWorkerRunAndDescendants(client, workspaceId, workerRunId);
      return false;
    }
    current = reread;
  }
  throw new Error(`terminateWorkerRunRow: WorkerRun ${workerRunId} kept changing status`);
}

/** The real, if momentary, hop sequence from `status` to `running` — Task's own transition table
 *  only has a `fail` edge out of `running` and (P1-6 fix) `waiting_approval`, so a Task still
 *  `queued` (spawn itself failed) must walk through `running` first for the shared transition
 *  table to accept `fail` (I6: "只沿转移表走"), never externally observable as a separate
 *  persisted row state — same reasoning `governance/approval/request-action.ts`'s own doc comment
 *  gives for its own multi-hop resolution. `created` is unreachable in practice (`invoke_worker`
 *  always inserts a Task directly at `queued`, mirroring that same file's "single INSERT already
 *  at its resolved status" choice) but included for completeness/defense-in-depth.
 *  `waiting_approval` needs no hop (`packages/shared/src/transitions.ts`'s `TASK_EDGES` now has a
 *  direct `waiting_approval -> fail -> failed` edge — see that table's own doc comment on why a
 *  blocked Task's WorkerRun dying has nothing left to do with the ActionRequest it was waiting
 *  on), so it falls through to the default `[]`, same as `running` itself. */
function pathToRunning(status: TaskStatus): readonly TaskEvent[] {
  switch (status) {
    case 'created':
      return ['queue', 'start'];
    case 'queued':
      return ['start'];
    default:
      return [];
  }
}

/** The equivalent hop sequence for `completeTaskWithResult`'s `complete` event (leftover 47,
 *  docs/STATUS.md §4) — kept separate from `pathToRunning` above because the two events need
 *  different hops for `waiting_approval`: `fail` already has a *direct* edge from `waiting_approval`
 *  (the P1-6 fix `pathToRunning`'s own doc comment describes), but `complete` only has one from
 *  `running`, so `waiting_approval` needs an explicit `resume` hop first. That `resume` edge
 *  already exists in `TASK_TRANSITIONS` — used today when an `ActionRequestUpdated` event resolves
 *  the approval a Task is blocked on (`reaper.ts`'s `resumeTaskFromWaitingApproval`) — and
 *  `application/task/service.ts`'s own file-local `pathToRunning` (for `cancelTask`'s `cancel`
 *  event, same "only a direct edge from `running`" shape as `complete`) already resolves
 *  `waiting_approval` the identical way; this mirrors that established convention rather than
 *  inventing a new one. No edge is added to `TASK_TRANSITIONS` — see this function's only caller,
 *  `completeTaskWithResult`, for why a Worker reporting a real result while its Task is still
 *  `waiting_approval` (a gate tool's `await_decision: true` wait timed out with the decision still
 *  undecided) is exactly the case this closes: before this, the direct `transition(...,'complete')`
 *  call threw `IllegalTransition` (409), discarding the whole result contract — including any
 *  Facts/evidence/proposals already written earlier in the same transaction — and the Task later
 *  ended `failed: no_result` once its WorkerRun's exit was observed (`reactToSupervisorStatus`
 *  below). Same "never externally observable as a separate persisted row state" convention as
 *  `pathToRunning`: no separate `task.resume` audit row is recorded for this hop, only the
 *  resulting `task.complete` one `completeTaskWithResult` already writes. */
function pathToRunningForComplete(status: TaskStatus): readonly TaskEvent[] {
  switch (status) {
    case 'created':
      return ['queue', 'start'];
    case 'queued':
      return ['start'];
    case 'waiting_approval':
      return ['resume'];
    default:
      return [];
  }
}

/** Transitions a Task to `failed` with `failure_reason = reason`, unless it is already in a
 *  terminal status (`completed`/`failed`/`cancelled`) — idempotent for the same reasons
 *  `terminateWorkerRunRow` is. */
export async function failTaskRow(
  client: PoolClient,
  workspaceId: string,
  actorPrincipalId: string,
  taskId: string,
  reason: TaskFailureReason,
): Promise<void> {
  const row = await readTaskRow(client, workspaceId, taskId);
  if (!row || row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') {
    return;
  }

  let cursor: TaskStatus = row.status;
  for (const event of pathToRunning(row.status)) {
    cursor = transition(TASK_TRANSITIONS, cursor, event);
  }
  transition(TASK_TRANSITIONS, cursor, 'fail');

  // Status-guarded UPDATE + rowCount (leftover 67, docs/STATUS.md §4 — same race class
  // `completeTaskWithResult`/`moveTaskToWaitingApproval`/`resumeTaskFromWaitingApproval` already
  // guard against, post-v0.16.0 review "task status race"): condition on `row.status` — the exact
  // status just read and validated above — not a bare UPDATE. A concurrent writer (another
  // `failTaskRow` caller, `completeTaskWithResult`, `cancelTask`, or the `waiting_approval` router)
  // may already have moved the row off `row.status` between the read above and this UPDATE;
  // `rowCount === 0` means it did — a safe, silent no-op, never an overwrite of whatever terminal
  // or in-flight status the row has already moved to.
  const updateResult = await client.query(
    `update tasks set status = 'failed', failed_at = now(), failure_reason = $3
     where workspace_id = $1 and id = $2 and status = $4`,
    [workspaceId, taskId, reason, row.status],
  );
  if ((updateResult.rowCount ?? 0) === 0) return;

  await recordTaskTransition(client, workspaceId, {
    actorPrincipalId,
    action: 'task.fail',
    taskId,
    resultingStatus: 'failed',
    extraAuditPayload: { failureReason: reason },
  });
  // Legacy 971 / 365: what its caller lent it and it did not spend goes back.
  await returnChildBudgetToCaller(client, workspaceId, { childTaskId: taskId, actorPrincipalId });
}

/**
 * R-09 (docs/code-review-2026-10-02.md): fails a Task **and** reaps every WorkerRun under it — the
 * one path for the places a Task fails while one of its WorkerRuns may still hold a live Handle or
 * container: a spawn failure (`invoke.ts`'s initial spawn, `spawnWorkerRunForRetry` below) and the
 * `spawn_lost` sweep (`reaper.ts`'s `reapLostQueuedTasks`). Both used to only fail the Task, so
 * §5.5 "terminated revokes every Handle" did not hold: a supervisor client that gave up (30 s)
 * while worker-supervisor was still starting the container left a `terminated` run with a live
 * Handle, and a kernel crash between the run reaching `running` and the Task flip left a Worker
 * running under a `failed: spawn_lost` Task.
 *
 * One transaction: every WorkerRun of the Task, whatever its status, goes through
 * `terminateWorkerRunRow` — a guarded terminate for a live run, and a Handle-tree revoke in every
 * case, including a run already `terminated` (`spawn.ts`'s own catch got there first) or one whose
 * guarded UPDATE loses a race (revocation is idempotent). Then `failTaskRow`, itself guarded: a
 * Task a concurrent writer already made terminal is left as is, but its runs are still reaped.
 * After commit, a best-effort `supervisorClient.terminate` per run — errors are logged, never
 * thrown: the revoked Handles are what this guarantees; a container worker-supervisor had not yet
 * registered when asked is bounded by the supervisor's own `timeoutSec`. Idempotent: a second call
 * finds every run terminated and revoked and the Task terminal, and only repeats the (idempotent)
 * supervisor terminate.
 */
export async function failTaskAndReapWorkerRuns(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  actorPrincipalId: string,
  taskId: string,
  reason: TaskFailureReason,
): Promise<void> {
  const workerRunIds = await withWorkspace(
    deps.pool,
    { workspaceId, principalId: actorPrincipalId },
    async (client) => {
      const result = await client.query<{ id: string }>(
        'select id from worker_runs where workspace_id = $1 and task_id = $2',
        [workspaceId, taskId],
      );
      const ids = result.rows.map((row) => row.id);
      for (const workerRunId of ids) {
        await terminateWorkerRunRow(client, workspaceId, actorPrincipalId, workerRunId, reason);
      }
      await failTaskRow(client, workspaceId, actorPrincipalId, taskId, reason);
      return ids;
    },
  );

  for (const workerRunId of workerRunIds) {
    try {
      await deps.supervisorClient.terminate(workerRunId);
    } catch (err) {
      console.warn(
        `failTaskAndReapWorkerRuns: best-effort supervisorClient.terminate for WorkerRun ${workerRunId} (Task ${taskId}, ${reason}) failed — its Handle is already revoked; the container is left to worker-supervisor's own timeout: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * The S2.9 result-contract seam (docs/development-tasks.md S2.7 "leave a completeTaskWithResult
 * seam S2.9 will call"): transitions a `running` **or `waiting_approval`** Task to `completed` and
 * records `result` (design doc §7.3 "Worker 结束时返回结构化结果 ... 内核把 facts_to_assert 以 inferred
 * 状态写入..." — writing `facts_to_assert`/evidence/proposals from that result is S2.9's own job,
 * not this function's; this function only owns the Task row's own transition). Also terminates the
 * WorkerRun that produced the result (revoking its Handle) — a completed Task's WorkerRun has
 * nothing left to do. Throws `IllegalTransition` for any other status (e.g. called twice, or after
 * the reaper already marked it `failed: no_result` — S2.9's own caller is expected to race against
 * that and accept the failure).
 *
 * **`waiting_approval` (leftover 47, docs/STATUS.md §4)**: a Worker can legitimately have a real
 * result to report while its Task is still `waiting_approval` — a gate tool called with
 * `await_decision: true` polls for a bounded time (`governance/approval/await-decision.ts`) and
 * returns `{status:'pending_approval'}` to the model if the human decision has not landed yet,
 * without resolving the ActionRequest; the model may then call `report_result` anyway. Before this,
 * `transition(..., 'complete')` had no edge out of `waiting_approval` and threw here, rolling back
 * the whole contract this function's caller (`application/task/result.ts`'s `postWorkerResult`) had
 * already written earlier in the same transaction — the Worker exited 0 regardless (nothing more it
 * can do about a 409), and the Task went on to end `failed: no_result` once `reactToSupervisorStatus`
 * below observed the exit. `pathToRunningForComplete` hops through the *already-existing*
 * `waiting_approval -> running` edge first (the same one `reaper.ts`'s own
 * `resumeTaskFromWaitingApproval` uses once the ActionRequest resolves, and the same hop
 * `application/task/service.ts`'s `cancelTask` already takes for its own `cancel` event) — no new
 * edge is added to `TASK_TRANSITIONS`. The ActionRequest itself is unaffected: it keeps resolving
 * through its own state machine independent of the Task's status, same as today.
 */
/** One guarded attempt: validates `fromStatus`'s own transition legality (never touches the DB —
 *  a bad hop throws `IllegalTransition` before any query runs, same as before this fix), then runs
 *  the UPDATE conditioned on `status = fromStatus`. Returns `undefined` on `rowCount === 0` — the
 *  row's `status` no longer matched `fromStatus` by the time this ran, meaning some other writer
 *  changed it concurrently since it was read — never an error by itself; the caller decides what
 *  that means. */
async function attemptCompleteTask(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
  fromStatus: TaskStatus,
  result: unknown,
): Promise<TaskRow | undefined> {
  let cursor: TaskStatus = fromStatus;
  for (const event of pathToRunningForComplete(fromStatus)) {
    cursor = transition(TASK_TRANSITIONS, cursor, event);
  }
  transition(TASK_TRANSITIONS, cursor, 'complete');
  const updateResult = await client.query(
    `update tasks set status = 'completed', completed_at = now(), result = $4::jsonb
     where workspace_id = $1 and id = $2 and status = $3
     returning ${TASK_ROW_COLUMNS}`,
    [workspaceId, taskId, fromStatus, JSON.stringify(result ?? null)],
  );
  const row = updateResult.rows[0];
  return row ? mapTaskRow(row) : undefined;
}

export async function completeTaskWithResult(
  client: PoolClient,
  workspaceId: string,
  actorPrincipalId: string,
  taskId: string,
  workerRunId: string,
  result: unknown,
): Promise<TaskRow> {
  const initial = await readTaskRow(client, workspaceId, taskId);
  if (!initial)
    throw new Error(`completeTaskWithResult: no Task ${taskId} in workspace ${workspaceId}`);

  // Status-guarded UPDATE + rowCount (leftover 47's race, P1-b hotfix, post-v0.16.0 review): the
  // previous read-then-unconditional-UPDATE let a Worker's `report_task_result` call (this
  // function) race a concurrently-landing approval resolution (`reaper.ts`'s
  // `resumeTaskFromWaitingApproval`, `waiting_approval -> running`) — whichever UPDATE ran last
  // silently won, and a `running -> completed` write landing after a stale read could revert an
  // already-`completed` Task back toward `running` forever (the `waiting_approval` hop above would
  // have already happened in memory, but the row itself had moved on). The UPDATE below is instead
  // conditioned on `status = <the status just read>`; `rowCount === 0` means some other writer
  // changed it first, and is never silently treated as success.
  let updated = await attemptCompleteTask(client, workspaceId, taskId, initial.status, result);
  if (!updated) {
    // Lost the race — re-read once. A Task already in a terminal status has nothing left for this
    // call to do (IllegalTransition, the same 409 this function has always thrown for a genuinely
    // illegal call, e.g. calling `report_task_result` twice); anything else means the race is still
    // live (e.g. the approval resolved `waiting_approval -> running` concurrently) and is retried
    // exactly once more, from the freshly-read status.
    const reread = await readTaskRow(client, workspaceId, taskId);
    if (!reread) {
      throw new Error(`completeTaskWithResult: Task ${taskId} disappeared mid-race`);
    }
    if (
      reread.status === 'completed' ||
      reread.status === 'failed' ||
      reread.status === 'cancelled'
    ) {
      throw new IllegalTransition(TASK_TRANSITIONS.machine, reread.status, 'complete');
    }
    updated = await attemptCompleteTask(client, workspaceId, taskId, reread.status, result);
    if (!updated) {
      // Lost the guarded UPDATE race twice in a row — surface plainly instead of retrying forever.
      throw new IllegalTransition(TASK_TRANSITIONS.machine, reread.status, 'complete');
    }
  }

  await recordTaskTransition(client, workspaceId, {
    actorPrincipalId,
    action: 'task.complete',
    taskId,
    resultingStatus: 'completed',
  });
  // Legacy 971 / 365: what its caller lent it and it did not spend goes back.
  await returnChildBudgetToCaller(client, workspaceId, { childTaskId: taskId, actorPrincipalId });

  await terminateWorkerRunRow(client, workspaceId, actorPrincipalId, workerRunId, 'completed');

  return updated;
}

/**
 * Legacy 1064 (#1740 R1): whether a crashed run's ActionRequest in each status lets its Task retry.
 * A crash retry is a fresh WorkerRun with a fresh `sid`, so the same `request_action` call gets a
 * fresh default idempotency key (`gateway/request-action-handler.ts`, R-53 / D-12) and asks again:
 * a second approval card, or a second execution under auto-approval.
 *
 *   - `retries`: nothing ran, nothing will, and no person said no — `denied` (policy), `expired`,
 *     `withdrawn`.
 *   - `stops`: the action has run, may be running or may still run; or a person refused it
 *     (`rejected`), and a retry would put the same card in front of them again.
 *   - `failed` goes by its kind ({@link RETRY_AFTER_FAILURE_KIND}): the gate refused it or never got
 *     it, or its outcome is unknown.
 *
 * Every status is listed, so a new one does not compile until it is placed; the query in
 * `runAskedForAnAction` stops on anything not listed as `retries` (fail closed).
 */
const RETRY_AFTER_ACTION_STATUS = {
  proposed: 'stops',
  policy_evaluated: 'stops',
  auto_approved: 'stops',
  pending_approval: 'stops',
  approved: 'stops',
  rejected: 'stops',
  expired: 'retries',
  denied: 'retries',
  executing: 'stops',
  executed: 'stops',
  failed: 'by_failure_kind',
  verified: 'stops',
  compensated: 'stops',
  withdrawn: 'retries',
} as const satisfies Record<ActionRequestStatus, 'stops' | 'retries' | 'by_failure_kind'>;

/** A `failed` ActionRequest by its kind (governance 0021: every `failed` row has one): the gate
 *  refused it or never got it — nothing ran — or its outcome is unknown. */
const RETRY_AFTER_FAILURE_KIND = {
  not_delivered: 'retries',
  refused: 'retries',
  outcome_unknown: 'stops',
} as const satisfies Record<ActionRequestFailureKind, 'stops' | 'retries'>;

const STATUSES_THAT_RETRY = Object.entries(RETRY_AFTER_ACTION_STATUS)
  .filter(([, verdict]) => verdict === 'retries')
  .map(([status]) => status);
const FAILURE_KINDS_THAT_RETRY = Object.entries(RETRY_AFTER_FAILURE_KIND)
  .filter(([, verdict]) => verdict === 'retries')
  .map(([kind]) => kind);

/** Whether the WorkerRun, or a run it started (`invoke_worker`, down the `parent_worker_run_id`
 *  tree, depth ≤ 3 by I18), has an ActionRequest that stops a retry
 *  ({@link RETRY_AFTER_ACTION_STATUS}). The retry would start the same children again, and their
 *  fresh `sid`s ask again just as the run's own would. Fail closed: a row whose status (or
 *  `failed` kind) is not one that retries — a null kind included — stops it. Such a run's Task is
 *  not retried: the people and the entry agent decide. */
async function runAskedForAnAction(
  client: PoolClient,
  workspaceId: string,
  workerRunId: string,
): Promise<boolean> {
  const result = await client.query<{ asked: boolean }>(
    `with recursive tree as (
       select $2::uuid as id
       union
       select wr.id from worker_runs wr
         join tree on wr.parent_worker_run_id = tree.id
        where wr.workspace_id = $1
     )
     select exists (
       select 1 from action_requests ar
         join tree on ar.parent_worker_run_id = tree.id
        where ar.workspace_id = $1
          and not coalesce(
                ar.status = any($3::text[])
                or (ar.status = 'failed' and ar.failure_kind = any($4::text[])),
                false)
     ) as asked`,
    [workspaceId, workerRunId, STATUSES_THAT_RETRY, FAILURE_KINDS_THAT_RETRY],
  );
  return result.rows[0]?.asked === true;
}

/**
 * Fetches `workerRunId`'s current supervisor status and reacts — the single reaction rule shared
 * by `invoke.ts`'s `wait=true` poll and `reaper.ts`'s interval scan:
 *
 *   - `running`   — no-op.
 *   - `exited` (exit code 0, no crash) — if the Task has not already been completed by S2.9's
 *     `completeTaskWithResult` seam, marks it `failed: no_result` (see that seam's own doc
 *     comment) — including a Task still `waiting_approval` (P1-6 fix: a WorkerRun that is gone has
 *     nothing left to resume into, regardless of what its outstanding ActionRequest decides);
 *     always terminates the WorkerRun.
 *   - `failed` (non-zero exit) — requeues once (`task.retryCount < 1`: spawns a fresh WorkerRun
 *     under the same Task, attenuating from the *failed* WorkerRun's own already-granted scope —
 *     see `spawnWorkerRunForRetry` below), unless the Task is `waiting_approval` (P1-6 fix: a
 *     fresh WorkerRun is not the one the outstanding ActionRequest's `parent_worker_run_id` points
 *     back to, so requeuing cannot help it), or the Task is a goal step's attempt (`stepAttempt`
 *     set: S11 GO2 — the step retries with a new Task, never inside this one), or the crashed run
 *     asked for an action that has run, may be running or may still run (legacy 1064,
 *     `runAskedForAnAction` below) — either way, a second failure, a blocked Task, an attempt Task
 *     or such a run marks it `failed: worker_failed`.
 *   - `terminated` — marks the Task `failed: timeout` when `reason === 'timeout'` (the supervisor's
 *     own duration enforcement), for a Task `running` or `waiting_approval`; a `reason ===
 *     'requested'` termination is assumed already handled by whoever called `terminateTask` (this
 *     function only ensures the Task does not stay stuck non-terminal forever if it was not).
 *
 * A `workerRunId` unknown to the supervisor (never spawned, or the supervisor itself restarted
 * without reconciling it) or already `terminated` on this side is a no-op — nothing to react to.
 */
export async function reactToSupervisorStatus(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  onBehalfOf: string,
  workerRunId: string,
): Promise<void> {
  const workerRun = await withWorkspace(
    deps.pool,
    { workspaceId, principalId: onBehalfOf },
    (client) => readWorkerRunRow(client, workspaceId, workerRunId),
  );
  if (!workerRun || workerRun.status === 'terminated') return;

  let status: TaskSupervisorStatus | undefined;
  try {
    status = await deps.supervisorClient.status(workerRunId);
  } catch {
    return; // transient supervisor/network error — the next poll/reaper tick retries.
  }
  if (!status || status.status === 'running') return;

  const task = await withWorkspace(deps.pool, { workspaceId, principalId: onBehalfOf }, (client) =>
    readTaskRow(client, workspaceId, workerRun.taskId),
  );
  if (!task) return;

  if (status.status === 'exited') {
    await withWorkspace(deps.pool, { workspaceId, principalId: onBehalfOf }, async (client) => {
      // R-58: only the call that terminated the run decides the Task (see the `failed` branch).
      // A run another writer terminated meanwhile has its Task decided by that writer — or, when
      // that writer was a crash reaction that claimed the retry, left `running` for the retry:
      // failing it here would fail a Task whose retry is running (legacy 206 pins this).
      const moved = await terminateWorkerRunRow(
        client,
        workspaceId,
        onBehalfOf,
        workerRunId,
        'exited',
      );
      if (!moved) return;
      // P1-6 fix: `waiting_approval` alongside `running` — a WorkerRun that exits (even code 0,
      // no crash) while its Task is still blocked on an ActionRequest decision leaves that Task
      // with no live WorkerRun to ever resume into; without this, `ActionRequestUpdated` would
      // later try to resume a Task whose WorkerRun no longer exists (P1-2's dead state).
      if (task.status === 'running' || task.status === 'waiting_approval') {
        await failTaskRow(client, workspaceId, onBehalfOf, task.id, 'no_result');
      }
    });
    return;
  }

  if (status.status === 'failed') {
    // P1-6 fix: a Task `waiting_approval` when its WorkerRun crashes is never requeued — a fresh
    // WorkerRun would not be the one the outstanding ActionRequest's `parent_worker_run_id` points
    // back to, so a later approval could never resume the *right* run anyway (`reaper.ts`'s
    // routing consumer resolves the Task via that WorkerRun's id). Fail it directly instead of
    // spending the one retry on a run that cannot help.
    // S11 GO2 (plan §3.1, I-G1): a goal step's attempt Task never retries inside itself — the
    // step's `failed → retry → ready` starts a new attempt (a new Task) under the attempt limit
    // and backoff, so a crash here fails the Task and the advancer decides.
    // S10 E3-2a: neither does an evaluation Task — a trial is one try; its crash is its outcome
    // (`errored`), and a second run would spend the evaluation budget on a try nobody asked for.
    if (
      task.retryCount < 1 &&
      task.status !== 'waiting_approval' &&
      task.stepAttempt === null &&
      task.purpose === null
    ) {
      // 2026-10-02 review R-58: the reaper tick and a `wait:true` poll can react to the same crash
      // at once, and a cancel can land between the reads above and here. Both writes are guarded,
      // and the retry is spawned only when *this* call terminated the run and won the
      // `retry_count` bump on a Task that is still `running` — so exactly one reaction spawns, and
      // none spawns under a Task already cancelled or failed. A call that did not terminate the
      // run leaves the Task to the one that did. A call that terminated it but lost the bump (the
      // Task moved off `running` meanwhile) fails it like the no-retry branch below — a no-op for
      // a Task already terminal.
      const claimedRetry = await withWorkspace(
        deps.pool,
        { workspaceId, principalId: onBehalfOf },
        async (client) => {
          const moved = await terminateWorkerRunRow(
            client,
            workspaceId,
            onBehalfOf,
            workerRunId,
            'failed',
          );
          if (!moved) return false;
          // Legacy 1064: decided in the transaction that terminated the run and revoked its Handle
          // tree. A request made on a Handle of that tree holds its session and Handle until it
          // commits (`request_action`, governance/capability's `holdCallerHandle`): the revocation
          // above waited for a request in flight, and one that comes later is refused. So the run
          // is gone, and neither it nor a run it started asks for anything more.
          if (await runAskedForAnAction(client, workspaceId, workerRunId)) {
            await failTaskRow(client, workspaceId, onBehalfOf, task.id, 'worker_failed');
            return false;
          }
          const bumped = await client.query(
            `update tasks set retry_count = retry_count + 1
             where workspace_id = $1 and id = $2 and retry_count = $3 and status = 'running'`,
            [workspaceId, task.id, task.retryCount],
          );
          if ((bumped.rowCount ?? 0) === 1) return true;
          await failTaskRow(client, workspaceId, onBehalfOf, task.id, 'worker_failed');
          return false;
        },
      );
      if (claimedRetry) {
        await spawnWorkerRunForRetry(deps, workspaceId, onBehalfOf, task, workerRun);
      }
      return;
    }
    // Same R-58 rule as the retry branch above: only the call that terminated the run decides the
    // Task. A concurrent reaction that read the Task after another one claimed the retry (so it
    // sees `retry_count = 1` and lands here) finds the run already terminated and must leave the
    // Task alone; failing it would fail a Task whose retry is already running.
    await withWorkspace(deps.pool, { workspaceId, principalId: onBehalfOf }, async (client) => {
      const moved = await terminateWorkerRunRow(
        client,
        workspaceId,
        onBehalfOf,
        workerRunId,
        'failed',
      );
      if (moved) await failTaskRow(client, workspaceId, onBehalfOf, task.id, 'worker_failed');
    });
    return;
  }

  if (status.status === 'terminated') {
    await withWorkspace(deps.pool, { workspaceId, principalId: onBehalfOf }, async (client) => {
      // R-58: same rule as above. A `terminated: requested` the supervisor reports because
      // `terminateTask` stopped the container is the cancel's to decide, not this reaction's.
      const moved = await terminateWorkerRunRow(
        client,
        workspaceId,
        onBehalfOf,
        workerRunId,
        status.reason ?? 'terminated',
      );
      if (moved && (task.status === 'running' || task.status === 'waiting_approval')) {
        await failTaskRow(
          client,
          workspaceId,
          onBehalfOf,
          task.id,
          status.reason === 'timeout' ? 'timeout' : 'terminated',
        );
      }
    });
  }
}

/**
 * Reads the just-failed WorkerRun's own Handle scope (`capability_handles`, keyed by its session)
 * and re-spawns under the same Task, attenuating from that already-granted scope — a requeue asks
 * for nothing new, so there is no caller-side "declared needs" to re-resolve, and no risk of the
 * retry silently gaining privilege the original invocation did not have. Legacy 289: that scope
 * as its person may hold it now (`acting-authority.ts`'s `retryScopeNow`: capabilities their role
 * still allows, gates they may still act on), and no retry at all for a person who is disabled or
 * can no longer start Workers — the Task fails `worker_failed` as when the retry cannot spawn.
 *
 * **P2-10 fix (review job 652a4abc: "requeue omits skillsInline and model")**: `model`/`skillsInline`
 * (and, since feat/egress-definition-lists, `egressDeny` too — same rationale, same treatment)
 * are re-resolved from the Task's own *pinned* WorkerDefinition (`task.workerDefinitionId`/
 * `.workerDefinitionVersion` — §5.5 "Task 固定引用启动时版本", never re-derived from anything that
 * could have changed since `invoke_worker` first ran) via `getWorkerDefinition` — deliberately
 * **not** `requirePublishedWorkerDefinition`: the pinned version may have been deprecated in the
 * time between the original spawn and this retry, and a since-deprecated definition must not turn
 * a legitimate crash-retry into an immediate `worker_failed` (the retry is re-running a Task that
 * was already validly invoked; it is not a fresh `invoke_worker` call subject to that same I17-style
 * "only published" gate). A missing definition row (should not happen — the Task's own FK-less
 * reference already resolved once) degrades to no `model`/`skillsInline`/`egressDeny`, same "best
 * effort, never blocks the caller" convention `resolveSkillsInline` itself already uses for an
 * individual skill
 * ref that fails to resolve.
 */
async function spawnWorkerRunForRetry(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  onBehalfOf: string,
  task: TaskRow,
  failedWorkerRun: WorkerRunRow,
): Promise<void> {
  // Every step after the claim, not only the spawn itself, ends in a decided Task: a throw in the
  // Handle lookup or in the definition/Skill resolution would otherwise leave the claimed Task
  // `running` with no live WorkerRun, and later reactions return early on the terminated run.
  try {
    const found = await withWorkspace(
      deps.pool,
      { workspaceId, principalId: onBehalfOf },
      async (client) => {
        if (!failedWorkerRun.sessionId) return null;
        const result = await client.query<{ jti: string; expires_at: Date; scope: unknown }>(
          'select jti, expires_at, scope from capability_handles where workspace_id = $1 and session_id = $2 limit 1',
          [workspaceId, failedWorkerRun.sessionId],
        );
        const row = result.rows[0];
        if (!row) return null;
        return {
          handleRow: row,
          // Legacy 289: who the Task acts for, as they are now — read with the Handle.
          disabled: await principalDisabled(client, workspaceId, onBehalfOf),
          access: await readExecuteAccess(client, workspaceId, onBehalfOf),
        };
      },
    );
    // Nothing to attenuate from: never guess a scope. The retry is already claimed (Task `running`,
    // `retry_count = 1`, the crashed run terminated), so returning here would leave the Task
    // `running` with no live WorkerRun forever; fail it through the catch below instead.
    if (!found) throw new Error('no Handle to attenuate the retry from');
    const { handleRow } = found;
    // Legacy 289: a disabled person gets no retry (the same catch fails the Task), and the retry
    // holds the failed run's scope only as far as its person may hold it now — `retryScopeNow`.
    if (found.disabled)
      throw new RetryAuthorityLostError('the principal the Task acts for is disabled');
    const scope = retryScopeNow(handleRow.scope as CapabilityScope, found.access);
    // Legacy 702: the retry's Handle is issued only while the person's role is still the one
    // `retryScopeNow` read (a change since fails the retry, as a disable does).
    const retryRole = found.access.role;
    if (retryRole === undefined) {
      throw new RetryAuthorityLostError('the principal the Task acts for no longer exists');
    }

    const { model, skillsInline, loadedSkills, definitionName, egressDeny, systemPrompt, image } =
      await withWorkspace(deps.pool, { workspaceId, principalId: onBehalfOf }, async (client) => {
        const definition = await getWorkerDefinition(client, workspaceId, {
          definitionId: task.workerDefinitionId,
          version: task.workerDefinitionVersion,
        });
        if (!definition) {
          // No definition row (should not happen — see this function's own doc comment): fall back
          // to the Task's own pinned id so `ensureWorkerAgentPrincipal` still gets a usable
          // `display_name`, same "best effort, never blocks the caller" convention `model`/
          // `skillsInline`/`egressDeny` already use one line above.
          return {
            model: undefined,
            skillsInline: [],
            loadedSkills: [],
            definitionName: task.workerDefinitionId,
            egressDeny: undefined,
            systemPrompt: undefined,
            // S7-E: still resolved even on this fallback path — the retry container must still
            // pick up the platform's current active runtime image.
            image: await resolveActiveRuntimeImage(client),
          };
        }
        const content = readDefinitionContent(definition.definition);
        // S3.13: same fallback `invoke.ts`'s initial spawn applies — only consulted when the
        // WorkerDefinition itself declares no model, never a widening of what it pinned.
        // `EffectiveAgentProfile.model` is always a concrete `string` (`''` = "nothing configured
        // anywhere", `governance/agent-profile/resolve.ts`'s own doc comment) — normalized to
        // `undefined` here, same as `invoke.ts`'s own identical fallback.
        const effectiveModel =
          content.model === undefined
            ? (await readEffectiveAgentProfile(client, workspaceId, onBehalfOf)).model || undefined
            : undefined;
        // S10 E1: re-resolved for the retry — a Skill may have been deprecated or superseded since
        // the first attempt, and the new WorkerRun records what *it* loads (worker_run_skills).
        const resolvedSkills = await resolveSkillsInline(client, workspaceId, content.skills ?? []);
        return {
          model: content.model ?? effectiveModel ?? undefined,
          skillsInline: resolvedSkills.skillsInline,
          loadedSkills: resolvedSkills.loadedSkills,
          definitionName:
            typeof definition.definition.name === 'string'
              ? definition.definition.name
              : definition.id,
          egressDeny: content.egressDeny,
          // P-A2: same composition as `invoke.ts`'s initial spawn — the retry container must carry
          // the same prompt the first attempt did.
          systemPrompt: composeSystemPrompt({
            base: content.systemPrompt,
            instanceInstructions: await readInstanceInstructions(client),
          }),
          // S7-E: read fresh alongside systemPrompt above — the retry container must pick up the
          // platform's current active runtime image, same as the initial spawn (invoke.ts).
          image: await resolveActiveRuntimeImage(client),
        };
      });

    await spawnWorkerRun(deps, workspaceId, {
      task,
      parentWorkerRunId: failedWorkerRun.parentWorkerRunId,
      depth: failedWorkerRun.depth,
      attempt: failedWorkerRun.attempt + 1,
      onBehalfOf,
      parentAuthority: scope,
      parentClaimsForLineage: {
        jti: handleRow.jti,
        exp: Math.floor(new Date(handleRow.expires_at).getTime() / 1000),
      },
      // Legacy 712: the platform retries on the person's authority now — no credential.
      issuanceBasis: { kind: 'role', role: retryRole, credential: null },
      declaredCapabilities: scope.capabilities,
      declaredGates: scope.resources.gatekeeper ?? [],
      model,
      definitionName,
      skillsInline,
      loadedSkills,
      egressDeny,
      systemPrompt,
      image,
    });
  } catch (err) {
    // R-09: the same path as `invoke.ts`'s initial spawn failure — fail the Task and reap the
    // retry's WorkerRun (Handle tree revoked, container best-effort stopped). Legacy 515: a retry
    // the evaluation seal refused fails with the seal's own reason.
    await failTaskAndReapWorkerRuns(
      deps,
      workspaceId,
      onBehalfOf,
      task.id,
      failedStartReason(err, 'worker_failed'),
    );
  }
}
