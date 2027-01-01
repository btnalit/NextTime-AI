import {
  type FindWorkersEmptyReasonWire,
  type OutputSchema,
  type ProcedureStep,
  TASK_TRANSITIONS,
  type TaskEvent,
  type TaskStatus,
  type WorkerGateAccessWire,
  type WorkerHintsWire,
  transition,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { withWorkspace } from '../../adapters/db/pool.js';
import { WORKER_CEILING_CAPABILITIES } from '../../governance/capability/index.js';
import {
  gatekeeperNamesShown,
  getGatekeeper,
  getPublishedOperation,
} from '../../governance/gatekeepers/index.js';
import {
  DEFAULT_FIND_MEANS_LIMIT,
  findOperationCandidates,
  findProcedureCandidates,
  findWorkerDefinitionCandidates,
} from '../../substrate/graph/index.js';
import type { FindMeansInput, GraphObject } from '../../substrate/graph/index.js';
import { enqueue } from '../../substrate/outbox/index.js';
import type { ObserveExclusions } from '../gates/index.js';
import {
  NO_OBSERVE_EXCLUSIONS,
  observeRefusal,
  readGatekeeperPlatformPolicy,
} from '../gates/index.js';
import { type ProcedureRow, getProcedure, getWorkerDefinition } from '../worker/index.js';
import { returnChildBudgetToCaller } from './child-budget.js';
import {
  type ParentAuthority,
  computeChildHandleScope,
  defaultWorkerCapabilities,
} from './handle-mint.js';
import { failTaskRow, readTaskRow, readWorkerRunRow, terminateWorkerRunRow } from './lifecycle.js';
import { findGoalPlannerFamily } from './planning-task.js';
import { findGoalReviewerFamily } from './review-task.js';
import { type TaskRuntimeDeps, getConfiguredTaskRuntime } from './runtime.js';
import { recordTaskTransition } from './transition-log.js';
import {
  InvokeWorkerAttenuationError,
  TASK_ROW_COLUMNS,
  TaskNotFoundError,
  type TaskRow,
  WORKER_RUN_ROW_COLUMNS,
  type WorkerRunRow,
  mapTaskRow,
  mapWorkerRunRow,
} from './types.js';
import {
  type WorkerContract,
  emptyWorkerHints,
  readGateAccessContext,
  readWorkerHints,
  workerContractOf,
  workerGateAccess,
  workerRefKey,
} from './worker-discovery.js';

/**
 * application/task/service: `get_task`/`cancel_task`/`terminate` (terminateTask), per-Task token
 * accounting (I18 budget), and the `find_*` handlers' full behavior — the substrate half
 * (`substrate/graph/find-means.ts`) plus the "intersected with what the caller may use" half this
 * module adds (design doc §9.3 "find_* 与调用者 Grant 取交集"; docs/development-tasks.md S2.7).
 */

// -------------------------------------------------------------------------------------------
// get_task / taskForWorkerRun
// -------------------------------------------------------------------------------------------

export interface TaskWithWorkerRuns {
  readonly task: TaskRow;
  readonly workerRuns: readonly WorkerRunRow[];
}

/** Workspace-scoped and unfiltered: `tasks`'/`worker_runs`' own RLS policies are workspace-only
 *  (migrations/task/0001_tasks.sql's own header comment). This is the internal read (the
 *  `list_action_requests{taskId}` filter, `cancel_task`'s pre-read) — a caller that hands the
 *  Task's content to someone goes through `getTaskVisibleTo` below, which applies D-21. */
export async function getTaskWithWorkerRuns(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<TaskWithWorkerRuns> {
  const task = await readTaskRow(client, workspaceId, taskId);
  if (!task) throw new TaskNotFoundError(workspaceId, taskId);

  const workerRunsResult = await client.query(
    `select ${WORKER_RUN_ROW_COLUMNS} from worker_runs
     where workspace_id = $1 and task_id = $2
     order by started_at asc`,
    [workspaceId, taskId],
  );
  return { task, workerRuns: workerRunsResult.rows.map(mapWorkerRunRow) };
}

/** Who is reading a Task — the acting principal (a Handle's `obo`, I13), whether it sees every
 *  Task (`seesEveryTask`: the workspace owner on the human channel only, legacy 417), plus the
 *  calling Handle's own session (`claims.sid`) on the handle channel. */
export interface TaskViewer {
  readonly principalId: string;
  readonly seesEveryTask: boolean;
  readonly sessionId?: string;
  /** Legacy 1150: the calling Handle runs a goal reviewer or a goal planner — it reads its own Task
   *  and no other, the requester's included ({@link readsOwnTaskOnly}). */
  readonly ownTaskOnly?: boolean;
}

/** Whether the Handle of session `sessionId` is held to its own Task: the goal reviewer's and the
 *  goal planner's (`review-task.ts`, `planning-task.ts`: "its own Task, its (empty) tool list, its
 *  report"). They act for the requester, so without this `get_task` would answer them for any Task
 *  of the requester's whose id they came across in the text they read. An evaluation trial's is
 *  held to its own by its session (`application/gateway/evaluation-session.ts`). */
export async function readsOwnTaskOnly(
  client: PoolClient,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const result = await client.query(
    `select 1 from worker_runs w
       join tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id
      where w.workspace_id = $1 and w.session_id = $2 and t.purpose in ('review', 'planning')
      limit 1`,
    [workspaceId, sessionId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * D-21 (review 2026-10-02, L2-11): a Task's content — `input`, `result`, `failureReason`, its
 * WorkerRuns — is visible to the workspace owner, the principal the Task acts for (`on_behalf_of`,
 * the requester), and the Task's own WorkerRun Handle (a Handle whose session is one of this Task's
 * WorkerRuns). Nobody else: a Task's input can carry private-chat content (§5.6 / I15). The same
 * rule `cancel_task` applies (owner or requester; that capability is not in any Handle ceiling, so
 * the WorkerRun branch never reaches it). Task *names* stay workspace-wide through `resolve_refs`
 * (resolve-refs-handler.ts: a name is not sensitive); `list_tasks` lists only the caller's own
 * Tasks, a subset of this predicate.
 *
 * Legacy 417: the owner's view of every Task is the human channel's only (the console). An agent
 * reading on a Handle sees the Tasks of the Handle's `obo` and its own WorkerRun's Task, whatever
 * that principal's role — the rule the goal reads follow (application/goal/views.ts,
 * `goalVisibleTo`): looking across the workspace is a person's, not an agent's. The caller builds
 * `seesEveryTask` from the channel (`taskViewerOf`, application/gateway/draft-viewer.ts).
 */
export function taskVisibleTo(
  viewer: TaskViewer,
  task: TaskRow,
  workerRuns: readonly WorkerRunRow[],
): boolean {
  if (viewer.seesEveryTask) return true;
  const sessionId = viewer.sessionId;
  const ownRun = sessionId !== undefined && workerRuns.some((run) => run.sessionId === sessionId);
  // S11 GO18 (F5, I-E4 「对人透明、对 agent 封闭」): a goal reviewer's Task — the criteria in its
  // input, the scores in its report — is closed to every agent but the reviewer: on the handle
  // channel only its own WorkerRun's Handle reads it, never another Handle acting for the
  // requester (a step Worker of the same goal acts for them too). People read it as before.
  if (task.purpose === 'review' && sessionId !== undefined) return ownRun;
  // Legacy 1150: and the reviewer reads no Task but its own — what it judges is in its input.
  if (viewer.ownTaskOnly) return ownRun;
  if (task.onBehalfOf === viewer.principalId) return true;
  return ownRun;
}

/** `get_task`: `getTaskWithWorkerRuns` narrowed by `taskVisibleTo`. A Task the viewer may not see
 *  is a `TaskNotFoundError`, exactly like an unknown id — the answer never says it exists. */
export async function getTaskVisibleTo(
  client: PoolClient,
  workspaceId: string,
  viewer: TaskViewer,
  taskId: string,
): Promise<TaskWithWorkerRuns> {
  const found = await getTaskWithWorkerRuns(client, workspaceId, taskId);
  if (!taskVisibleTo(viewer, found.task, found.workerRuns)) {
    throw new TaskNotFoundError(workspaceId, taskId);
  }
  return found;
}

// -------------------------------------------------------------------------------------------
// S8 W1-C (leftover 48 pagination list): `list_tasks` keyset cursor — same
// `(date_trunc('milliseconds', created_at), id)` shape, `desc` (newest first, preserving
// `listTasksForPrincipal`'s own pre-existing `order by created_at desc`).
// -------------------------------------------------------------------------------------------
export const DEFAULT_LIST_TASKS_LIMIT = 100;
export const MAX_LIST_TASKS_LIMIT = 500;

const TASK_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeListTasksCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString('base64url');
}

function decodeListTasksCursor(
  cursor: string | undefined,
): { readonly createdAt: string; readonly id: string } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const sepIndex = decoded.lastIndexOf('|');
    if (sepIndex < 0) return null;
    const createdAt = decoded.slice(0, sepIndex);
    const id = decoded.slice(sepIndex + 1);
    if (!createdAt || Number.isNaN(Date.parse(createdAt)) || !TASK_UUID_PATTERN.test(id)) {
      return null;
    }
    return { createdAt, id };
  } catch {
    return null;
  }
}

export interface ListTasksFilter {
  readonly limit?: number;
  readonly cursor?: string;
  /** C-038: only the Tasks of this goal. The caller has already checked the reader may read it. */
  readonly goalRunId?: string;
  /** C-038: with `goalRunId` only — the reader sees every Task (`TaskViewer.seesEveryTask`, the
   *  owner in the console), so the goal's Tasks are listed whomever they act for. */
  readonly seesEveryTask?: boolean;
}

export interface TasksPage {
  readonly items: readonly TaskWithWorkerRuns[];
  readonly nextCursor?: string;
  readonly truncated?: true;
}

/**
 * `list_tasks` (S2.10 addition — see packages/shared/src/capabilities.ts's own doc comment on
 * that registry entry for why one had to be added; §9.3 never defined a list capability for Task).
 * Narrowed to `on_behalf_of = principalId` — "the caller's own Tasks" (the task brief's own
 * words), for an owner too: a subset of `taskVisibleTo`'s rule (D-21), never wider. C-038: with
 * `filter.goalRunId` it is that goal's Tasks, and an owner in the console gets them whoever asked
 * for the goal — still no wider than `taskVisibleTo`, which gives that owner each of them. Newest
 * first, each with its WorkerRuns, keyset-paginated (S8 W1-C). One query for the Task page, one
 * batched query for every WorkerRun across that page's Tasks (`task_id = any($2)`), grouped back
 * together in application code — avoids an N+1 query per Task while staying a single, easily-read
 * function (mirrors `getTaskWithWorkerRuns`'s own per-Task WorkerRun query, just batched across
 * the page).
 */
export async function listTasksForPrincipal(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  filter: ListTasksFilter = {},
): Promise<TasksPage> {
  const requestedLimit = filter.limit ?? DEFAULT_LIST_TASKS_LIMIT;
  const limit = Math.min(Math.max(requestedLimit, 1), MAX_LIST_TASKS_LIMIT);
  const cursor = decodeListTasksCursor(filter.cursor);
  const goalRunId = filter.goalRunId ?? null;
  const onBehalfOf = goalRunId !== null && filter.seesEveryTask ? null : principalId;

  const tasksResult = await client.query(
    `select ${TASK_ROW_COLUMNS} from tasks
     where workspace_id = $1
       and ($2::uuid is null or on_behalf_of = $2)
       and ($6::uuid is null or goal_run_id = $6)
       and (
         $3::timestamptz is null
         or (date_trunc('milliseconds', created_at), id) < ($3::timestamptz, $4::uuid)
       )
     order by date_trunc('milliseconds', created_at) desc, id desc
     limit $5`,
    [workspaceId, onBehalfOf, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1, goalRunId],
  );
  const rawTasks = tasksResult.rows.map(mapTaskRow);
  const tasks = rawTasks.slice(0, limit);
  const last = tasks[tasks.length - 1];
  const nextCursor =
    rawTasks.length > limit && last ? encodeListTasksCursor(last.createdAt, last.id) : undefined;
  const truncated = requestedLimit > MAX_LIST_TASKS_LIMIT ? (true as const) : undefined;

  if (tasks.length === 0) {
    return {
      items: [],
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      ...(truncated !== undefined ? { truncated } : {}),
    };
  }

  const workerRunsResult = await client.query(
    `select ${WORKER_RUN_ROW_COLUMNS} from worker_runs
     where workspace_id = $1 and task_id = any($2::uuid[])
     order by started_at asc`,
    [workspaceId, tasks.map((task) => task.id)],
  );
  const workerRunsByTaskId = new Map<string, WorkerRunRow[]>();
  for (const row of workerRunsResult.rows.map(mapWorkerRunRow)) {
    const bucket = workerRunsByTaskId.get(row.taskId);
    if (bucket) bucket.push(row);
    else workerRunsByTaskId.set(row.taskId, [row]);
  }

  return {
    items: tasks.map((task) => ({ task, workerRuns: workerRunsByTaskId.get(task.id) ?? [] })),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
  };
}

/** `taskForWorkerRun` (docs/development-tasks.md S2.7 deliverable: "expose taskForWorkerRun
 *  (workerRunId)" — the seam `reaper.ts`'s ActionRequest-routing consumer uses to find which Task
 *  to move to `waiting_approval`). */
export async function taskForWorkerRun(
  client: PoolClient,
  workspaceId: string,
  workerRunId: string,
): Promise<TaskRow | null> {
  const workerRun = await readWorkerRunRow(client, workspaceId, workerRunId);
  if (!workerRun) return null;
  return readTaskRow(client, workspaceId, workerRun.taskId);
}

/** S2.9: resolves the WorkerRun a `sessionId` belongs to — the identity mechanism `report_task_
 *  result`'s handler uses to find "which Task is this Worker allowed to report a result for"
 *  (`application/gateway/worker-result-handler.ts`), matching the calling Handle's own
 *  `claims.sid` rather than trusting a caller-supplied `taskId`/`workerRunId` (I13-style). `null`
 *  for a `sessionId` with no matching WorkerRun (an entry session, or any other stray Handle) —
 *  the handler maps that to a 403, never a distinguishable 404 (mirrors `application/task/
 *  invoke.ts`'s file-local `resolveCallerWorkerRun`, which this intentionally does not replace —
 *  see this function's own PR body note). */
export async function findWorkerRunBySessionId(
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

// -------------------------------------------------------------------------------------------
// terminateTask / cancelTask
// -------------------------------------------------------------------------------------------

/** The real, if momentary, hop sequence from `status` to `running`, mirrored from
 *  `lifecycle.ts`'s own `pathToRunning` (kept file-local — a two-line duplicate is cheaper than a
 *  cross-file import for something this small and this module's own `cancel` event needs the same
 *  shape `fail` did there). */
function pathToRunning(status: TaskStatus): readonly TaskEvent[] {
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

/** `cancel_task`'s service half: transitions the Task to `cancelled`, then terminates every
 *  non-terminated WorkerRun under it (revoking their Handles). Idempotent — a Task already in a
 *  terminal status keeps it, not an error (matches `terminateWorkerRunRow`'s own idempotency
 *  contract); only a run still live under it is ended.
 *
 *  Decide the Task first, then reap its runs — the same order as `failTaskAndReapWorkerRuns`
 *  (2026-10-10 review of #534). Reaping first left two windows: a crash reaction that saw the
 *  supervisor's `terminated: requested` failed the Task from a stale read before the cancel
 *  landed (the user's cancel ended `failed: terminated`), and a crash retry spawned after the run
 *  list was read ran, with a live Handle, under the cancelled Task. With the cancel committed
 *  first, a reaction's `failTaskRow` no-ops on the cancelled row, and `spawnWorkerRun`'s
 *  `for share` read either sees `cancelled` and refuses, or commits its WorkerRun before the
 *  cancel can, so the sweep below finds and terminates it. The sweep runs even when another
 *  writer decided the Task first, or the Task was already terminal when called (legacy 206): no
 *  live WorkerRun belongs under a terminal Task.
 *
 *  The cancel and the sweep stay two transactions: ending the runs inside the cancel would lock
 *  the Task's row before the runs', the reverse of every crash reaction (`lifecycle.ts`'s
 *  `reactToSupervisorStatus`), and the two could deadlock. A kernel that dies between them leaves
 *  a live run under the cancelled Task; the reaper ends it on its next tick (`reaper.ts`,
 *  legacy 206). */
export async function terminateTask(
  workspaceId: string,
  actorPrincipalId: string,
  taskId: string,
): Promise<TaskRow> {
  return terminateTaskWith(getConfiguredTaskRuntime(), workspaceId, actorPrincipalId, taskId);
}

/** {@link terminateTask} with the task runtime passed in — the goal advancer (S11 GO3a) terminates
 *  a cancelled GoalRun's Tasks with the runtime it was given, like the attempts it starts. */
export async function terminateTaskWith(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  actorPrincipalId: string,
  taskId: string,
): Promise<TaskRow> {
  // Legacy 206: no early return for a Task already decided — the sweep below still runs for it, so
  // a run a crash left live under it is ended by the next cancel too, not only by the reaper.
  const decided = await withWorkspace(
    deps.pool,
    { workspaceId, principalId: actorPrincipalId },
    (client) => cancelTaskRow(client, workspaceId, actorPrincipalId, taskId),
  );
  await reapLiveWorkerRunsWith(deps, workspaceId, actorPrincipalId, taskId);
  return decided;
}

/** {@link terminateTask}'s first half, on the caller's transaction: moves the Task to `cancelled`
 *  (status-guarded, audited `task.cancel`), or returns it as it is when it already ended. Waits on
 *  nothing outside the database. `cancel_task` runs it in its dispatch transaction and
 *  {@link reapLiveWorkerRunsWith} after that transaction commits (legacy 1074, site 12) — the same
 *  "decide the Task first, then reap its runs" order as {@link terminateTask}. */
export async function cancelTaskRow(
  client: PoolClient,
  workspaceId: string,
  actorPrincipalId: string,
  taskId: string,
): Promise<TaskRow> {
  const current = await readTaskRow(client, workspaceId, taskId);
  if (!current) throw new TaskNotFoundError(workspaceId, taskId);
  if (
    current.status === 'completed' ||
    current.status === 'failed' ||
    current.status === 'cancelled'
  ) {
    return current;
  }
  let cursor: TaskStatus = current.status;
  for (const event of pathToRunning(current.status)) {
    cursor = transition(TASK_TRANSITIONS, cursor, event);
  }
  transition(TASK_TRANSITIONS, cursor, 'cancel');

  // Status-guarded UPDATE + rowCount (leftover 67, docs/STATUS.md §4 — same race class
  // `lifecycle.ts`'s `completeTaskWithResult`/`failTaskRow` guard against): condition on
  // `current.status` — the exact status just read and validated above — not a bare UPDATE. A
  // concurrent writer (e.g. the WorkerRun completing/failing between the read above and this
  // UPDATE) may already have moved the row off `current.status`.
  const result = await client.query(
    `update tasks set status = 'cancelled', cancelled_at = now()
       where workspace_id = $1 and id = $2 and status = $3
       returning ${TASK_ROW_COLUMNS}`,
    [workspaceId, taskId, current.status],
  );
  const row = result.rows[0];
  if (!row) {
    // Lost the race — re-read and return whatever the row became instead of either throwing a
    // spurious `TaskNotFoundError` (the Task plainly still exists) or overwriting a status some
    // other writer just produced (e.g. it just completed).
    const reread = await readTaskRow(client, workspaceId, taskId);
    if (!reread) throw new TaskNotFoundError(workspaceId, taskId);
    return reread;
  }
  const mapped = mapTaskRow(row);
  await recordTaskTransition(client, workspaceId, {
    actorPrincipalId,
    action: 'task.cancel',
    taskId,
    resultingStatus: 'cancelled',
  });
  // Legacy 971 / 365: what its caller lent it and it did not spend goes back.
  await returnChildBudgetToCaller(client, workspaceId, { childTaskId: taskId, actorPrincipalId });
  return mapped;
}

/** {@link terminateTask}'s second half: terminates every WorkerRun under the Task that has not
 *  ended. Called with no transaction open (legacy 1074, docs/kernel-transactions.md §1), after the
 *  Task's cancel has committed.
 *
 *  The runs' rows and Handle trees are ended first, all in one short transaction, and only then are
 *  their containers stopped through worker-supervisor (best-effort, up to 30 s each) — the order
 *  legacy 1046 keeps for the budget stop (`stopTerminatedWorkerRunContainers`; #1764 review,
 *  cancel-reap-revoke-order). Once that transaction commits a Worker can call nothing, however long
 *  the stops take; a stop that fails leaves a container whose Handle is already revoked, which ends
 *  at worker-supervisor's own time limit for the run. The runs are ended in id order, so two
 *  sweeps of the same Task take their rows in the same order. */
export async function reapLiveWorkerRunsWith(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  actorPrincipalId: string,
  taskId: string,
): Promise<void> {
  const ended = await withWorkspace(
    deps.pool,
    { workspaceId, principalId: actorPrincipalId },
    async (client) => {
      const result = await client.query<{ id: string }>(
        `select id from worker_runs
         where workspace_id = $1 and task_id = $2 and status <> 'terminated'
         order by id`,
        [workspaceId, taskId],
      );
      for (const row of result.rows) {
        await terminateWorkerRunRow(client, workspaceId, actorPrincipalId, row.id, 'requested');
      }
      return result.rows.map((row) => row.id);
    },
  );
  for (const workerRunId of ended) {
    // Best-effort: an unreachable supervisor stops nothing here; the run's Handle is already
    // revoked and its row terminated.
    await deps.supervisorClient.terminate(workerRunId).catch(() => {});
  }
}

// -------------------------------------------------------------------------------------------
// I18 budget accounting — the llm-usage per-record hook
// (interfaces/http/internal/llm-usage.ts -> here; see that route's own doc comment).
// -------------------------------------------------------------------------------------------

/** One llm-usage record's two amounts (legacy 967 stage 2): `usedTokens`, all four figures
 *  (packages/shared `usedTokens`), and `countedTokens`, what it counts against budgets, a cache
 *  re-read at one tenth (`countedTokens`, the value stored in `llm_usage.counted_tokens`). The
 *  caller works out both once, from the record it inserted. */
export interface WorkerRunUsageTokens {
  readonly usedTokens: number;
  readonly countedTokens: number;
}

/** Accumulates one llm-usage record's two amounts onto its Task, `tokens_used` and
 *  `tokens_counted` (only when `sessionId` belongs to
 *  a `worker_run` session — an entry/other session's usage has no per-Task budget to accumulate
 *  onto, and is silently a no-op here). The budget is judged on `tokens_counted` (legacy 967
 *  stage 2): at ≥80% of `token_budget` emits one `BudgetWarning` (edge-
 *  triggered via `budget_warned_at`, mirroring `governance/llm-usage/service.ts`'s own workspace-
 *  level crossing check); at ≥100% marks the Task `failed: budget_exhausted` and best-effort
 *  terminates every still-running WorkerRun under it (design doc I18: "到 100% 时 ... Task 进入
 *  failed: budget_exhausted").
 *
 *  Whatever the Task's status (S11 GO7a, accept_s2 S10: a goal attempt capped at one token ran on
 *  past it while its Task was `waiting_approval` — this judged only `running` Tasks). A Worker can
 *  spend under every status its Task has not ended in: `queued` between its WorkerRun's spawn and
 *  the Task's move to `running`; `waiting_approval`, where it keeps its Handle and goes on calling
 *  the model once an `await_decision` gate call comes back `pending_approval` (and the usage of the
 *  answer that raised the request is reported after the request moved the Task). Those Tasks fail
 *  like a `running` one. An ended Task is not changed, but a WorkerRun of it still live past the
 *  budget is terminated all the same: `terminateTask` ends the Task first and its runs after, in
 *  their own transactions. The 80% warning is for Tasks that have not ended. Must be called on the same `client`/transaction the llm-usage
 *  INSERT itself ran on (`interfaces/http/internal/llm-usage.ts`'s own doc comment) — this
 *  function opens no transaction of its own.
 *
 *  Returns the WorkerRuns it terminated. Their containers are stopped by the caller once this
 *  transaction has committed (`stopTerminatedWorkerRunContainers`), never in it: the transaction
 *  holds the Task's and the runs' rows, and a stop waits on worker-supervisor for up to 30 s
 *  (legacy 1046, the rule in docs/kernel-transactions.md §1 (a)).
 */
export async function recordWorkerRunUsage(
  client: PoolClient,
  workspaceId: string,
  sessionId: string,
  tokens: WorkerRunUsageTokens,
): Promise<readonly string[]> {
  const workerRunResult = await client.query<{ task_id: string }>(
    'select task_id from worker_runs where workspace_id = $1 and session_id = $2',
    [workspaceId, sessionId],
  );
  const workerRunRow = workerRunResult.rows[0];
  if (!workerRunRow) return [];

  const taskResult = await client.query(
    `update tasks set tokens_used = tokens_used + $3, tokens_counted = tokens_counted + $4
     where workspace_id = $1 and id = $2
     returning ${TASK_ROW_COLUMNS}`,
    [workspaceId, workerRunRow.task_id, tokens.usedTokens, tokens.countedTokens],
  );
  const taskRow = taskResult.rows[0];
  if (!taskRow) return [];
  const task = mapTaskRow(taskRow);

  if (task.tokenBudget === null) return [];
  const ended =
    task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled';
  const percent = task.tokenBudget > 0 ? (task.tokensCounted / task.tokenBudget) * 100 : 100;

  if (percent >= 100) {
    if (!ended) {
      await failTaskRow(client, workspaceId, task.onBehalfOf, task.id, 'budget_exhausted');
    }
    const runningRuns = await client.query<{ id: string }>(
      `select id from worker_runs
       where workspace_id = $1 and task_id = $2 and status in ('provisioning', 'running', 'suspended')`,
      [workspaceId, task.id],
    );
    for (const run of runningRuns.rows) {
      await terminateWorkerRunRow(client, workspaceId, task.onBehalfOf, run.id, 'budget_exhausted');
    }
    return runningRuns.rows.map((run) => run.id);
  }

  if (!ended && percent >= 80 && task.budgetWarnedAt === null) {
    await client.query(
      'update tasks set budget_warned_at = now() where workspace_id = $1 and id = $2',
      [workspaceId, task.id],
    );
    await enqueue(client, {
      type: 'BudgetWarning',
      workspaceId,
      scope: 'task',
      taskId: task.id,
      percent,
    });
  }
  return [];
}

/** The container half of `recordWorkerRunUsage`'s budget stop, after its transaction committed
 *  (legacy 1046). Best-effort, as the stop always was: the runs' Handles were revoked in that
 *  transaction, so a Worker whose container outlives a failed stop can call nothing, and the
 *  container ends at worker-supervisor's own time limit for the run. */
export async function stopTerminatedWorkerRunContainers(
  workerRunIds: readonly string[],
): Promise<void> {
  if (workerRunIds.length === 0) return;
  let supervisorClient: TaskRuntimeDeps['supervisorClient'];
  try {
    supervisorClient = getConfiguredTaskRuntime().supervisorClient;
  } catch {
    return;
  }
  for (const workerRunId of workerRunIds) {
    await supervisorClient.terminate(workerRunId).catch(() => {});
  }
}

// -------------------------------------------------------------------------------------------
// find_operations / find_workers / find_procedures — the "intersected with what the caller may
// use" half (substrate/graph/find-means.ts is the pure candidate-list half).
// -------------------------------------------------------------------------------------------

export interface FindMeansCaller {
  readonly parentAuthority: ParentAuthority;
  /** `findWorkers` only (S3.13 runtime consumer) — `findOperations`/`findProcedures` never read
   *  this field; AgentProfile narrows WorkerDefinition visibility only (S3.13's own six-item
   *  runtime-projection list, docs/development-tasks.md, never named Operation/Procedure search).
   *  The calling principal's raw `AgentProfile.excludedWorkerDefinitions` (governance 0012,
   *  console redesign D1) — `undefined` / `[]` excludes nothing. This field has no AgentPolicy cap
   *  (`governance/agent-profile/resolve.ts`), so "published minus excluded" is already the caller's
   *  final effective set. */
  readonly excludedWorkerDefinitionIds?: readonly string[];
  /** `findProcedures` only: a Handle caller's `observeRefusal` inputs (its member's AgentPolicy cap
   *  and AgentProfile exclusions — application/gates/observe-access.ts). Present ⇔ the caller is a
   *  Handle, whose observe steps are decided by that predicate (no Grant needed, D4 revoked
   *  2026-09-27); absent for a human caller, whose observe steps keep the human channel's own rule
   *  (owner `'unconstrained'`, anyone else by gate scope — unchanged). */
  readonly observeExclusions?: ObserveExclusions;
}

export interface WorkerDefinitionMatch {
  readonly definitionId: string;
  readonly version: number;
  readonly kind: string;
  readonly name?: string;
  readonly description?: string;
}

/** S11 GO13: a `find_workers` result — the match, its contract, its gates as the caller would
 *  reach them, and its hints (`worker-discovery.ts`). */
export interface FoundWorker extends WorkerDefinitionMatch, WorkerContract {
  readonly gates: readonly WorkerGateAccessWire[];
  readonly hints: WorkerHintsWire;
}

/** S11 GO13: `find_workers`' result; `emptyReason` only when `items` is empty. */
export interface FindWorkersResult {
  readonly items: readonly FoundWorker[];
  readonly emptyReason?: FindWorkersEmptyReasonWire;
}

function toWorkerDefinitionMatch(object: GraphObject): WorkerDefinitionMatch | undefined {
  const identity = object.identityKey;
  const definitionId =
    identity && typeof identity.definitionId === 'string' ? identity.definitionId : undefined;
  const version = identity && typeof identity.version === 'number' ? identity.version : undefined;
  if (!definitionId || version === undefined) return undefined;
  const properties = object.properties;
  return {
    definitionId,
    version,
    kind: typeof properties.kind === 'string' ? properties.kind : 'worker',
    name: typeof properties.name === 'string' ? properties.name : undefined,
    description: typeof properties.description === 'string' ? properties.description : undefined,
  };
}

/** Candidate rows read per page by `collectUsable` — independent of the result `limit`, so a
 *  catalog whose first matches are mostly filtered out costs a few pages, not one query per row. */
export const FIND_MEANS_CANDIDATE_PAGE_SIZE = 50;

/**
 * Legacy 291: the first `limit` candidates `accept` keeps, in the candidate query's own ranked
 * order. `find_workers` / `find_operations` / `find_procedures` used to cap the candidate query at
 * `limit` and filter afterwards, so candidates the caller could not use (wrong kind, no longer
 * published, outside the caller's scope, excluded by its AgentProfile, a step it cannot run) took
 * result slots — a caller could get fewer matches than `limit`, even none, while usable ones sat
 * further down. This pages through candidates (`FindMeansInput.offset`) until `limit` are accepted
 * or the candidates run out; the filter is the cap's input, never the other way round. A
 * candidate seen twice (a row moving between pages under a concurrent write) is kept once.
 */
async function collectUsable<T>(
  fetchPage: (
    page: Required<Pick<FindMeansInput, 'limit' | 'offset'>>,
  ) => Promise<readonly GraphObject[]>,
  accept: (candidate: GraphObject) => Promise<T | undefined> | T | undefined,
  limit: number = DEFAULT_FIND_MEANS_LIMIT,
): Promise<T[]> {
  const accepted: T[] = [];
  if (limit <= 0) return accepted;
  const seen = new Set<string>();
  for (let offset = 0; ; offset += FIND_MEANS_CANDIDATE_PAGE_SIZE) {
    const page = await fetchPage({ limit: FIND_MEANS_CANDIDATE_PAGE_SIZE, offset });
    for (const candidate of page) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      const usable = await accept(candidate);
      if (usable === undefined) continue;
      accepted.push(usable);
      if (accepted.length >= limit) return accepted;
    }
    if (page.length < FIND_MEANS_CANDIDATE_PAGE_SIZE) return accepted;
  }
}

/** Whether `definitionId` is not excluded by `caller`'s own `AgentProfile.excludedWorkerDefinitions`
 *  (S3.13; exclusion semantics since governance 0012) — see
 *  `FindMeansCaller.excludedWorkerDefinitionIds`'s own doc comment. Shared by `findWorkers` (below) and
 *  `stepUsableByCaller`'s own `'worker'` branch (B4, audit leftover 71: "find_procedures 的步骤可用性
 *  判断不套 enabledWorkerDefinitions（invoke_worker 会拒）") so the two can never independently drift
 *  on this rule the way `invoke_worker`'s own `InvokeWorkerDefinitionNotEnabledError` check
 *  (`application/task/invoke.ts`) already enforces at call time — a WorkerDefinition
 *  `find_procedures` reports as usable must be one `invoke_worker` would not itself reject. */
function isWorkerDefinitionEnabledForCaller(
  caller: FindMeansCaller,
  definitionId: string,
): boolean {
  return !(caller.excludedWorkerDefinitionIds ?? []).includes(definitionId);
}

/**
 * `find_workers`: every published `WorkerDefinition@version` matching `need`
 * (`substrate/graph/find-means.ts`), filtered to only those `caller` could actually successfully
 * `invoke_worker` right now — a dry run of `handle-mint.ts`'s `computeChildHandleScope` against
 * each candidate's own declared `capabilities`/`gates`, discarding any that would raise
 * `InvokeWorkerAttenuationError`. This is the concrete, testable shape "intersected with the
 * caller's Grant/Handle scope" takes for `find_workers` today (design doc §9.3) — a candidate an
 * entry Handle could never actually invoke (e.g. one declaring execute-class needs) is filtered
 * out here rather than surfaced only to fail later at `invoke_worker` time. `kind='entry'`
 * WorkerDefinitions never appear (`find_workers` finds things *to invoke*, and only `kind='worker'`
 * is invocable — `invoke.ts`'s own check).
 *
 * S3.13 runtime consumer: also drops `caller.excludedWorkerDefinitionIds` (the caller's
 * AgentProfile exclusions) — the same narrowing `invoke_worker` itself now enforces
 * (`InvokeWorkerDefinitionNotEnabledError`, `invoke.ts`), applied here so a definition the caller
 * could never successfully invoke never even surfaces as a candidate, same reasoning as the
 * attenuation filter just above.
 *
 * `limit` counts usable matches, not candidates (legacy 291, `collectUsable` above).
 */
export async function findWorkers(
  client: PoolClient,
  workspaceId: string,
  caller: FindMeansCaller,
  need: string,
  limit?: number,
): Promise<FindWorkersResult> {
  // Nothing asked for, nothing read — and so no reason for an empty result either.
  if (limit !== undefined && limit <= 0) return { items: [] };
  let plannerFamily: string | null | undefined;
  let reviewerFamily: string | null | undefined;
  // S11 GO13: why a match was not usable, counted as the candidates are read — exact when the
  // result is empty (every candidate was read); the planner's family, an entry definition and a
  // version no longer published are not matches at all.
  let notDelegable = 0;
  let excludedByProfile = 0;
  const usable = await collectUsable(
    (page) => findWorkerDefinitionCandidates(client, workspaceId, { need, ...page }),
    async (candidate) => {
      const match = toWorkerDefinitionMatch(candidate);
      if (!match || match.kind !== 'worker') return undefined;

      const definition = await getWorkerDefinition(client, workspaceId, {
        definitionId: match.definitionId,
        version: match.version,
      });
      if (!definition || definition.status !== 'published') return undefined;
      // S11 GO9a: the goal planner's definition is the platform's, run only for a planning round
      // (`planning-task.ts`) — never a Worker an agent delegates to. Every version of its family,
      // a workspace owner's too (review #488 on #864).
      plannerFamily ??= await findGoalPlannerFamily(client, workspaceId);
      if (plannerFamily !== null && match.definitionId === plannerFamily) return undefined;
      // S11 GO18: so is the goal reviewer's, run only for a review check (`review-task.ts`).
      reviewerFamily ??= await findGoalReviewerFamily(client, workspaceId);
      if (reviewerFamily !== null && match.definitionId === reviewerFamily) return undefined;
      if (!isWorkerDefinitionEnabledForCaller(caller, match.definitionId)) {
        excludedByProfile += 1;
        return undefined;
      }

      const content = definition.definition as {
        capabilities?: string[];
        gates?: string[];
      } & Record<string, unknown>;
      const declaredGates = content.gates ?? [];
      try {
        // Same default as invoke.ts's own minting path (handle-mint.ts's `defaultWorkerCapabilities`
        // — see its own doc comment for why the two must never independently guess at this) — a
        // definition declaring no `capabilities` needs the full observe/propose ceiling, not none.
        const childScope = computeChildHandleScope({
          parentAuthority: caller.parentAuthority,
          declaredCapabilities:
            content.capabilities ?? defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES),
          declaredGates,
        });
        return { match, contract: workerContractOf(content), declaredGates, childScope };
      } catch (err) {
        if (err instanceof InvokeWorkerAttenuationError) {
          notDelegable += 1;
          return undefined;
        }
        throw err;
      }
    },
    limit,
  );
  if (usable.length === 0) {
    return {
      items: [],
      emptyReason:
        notDelegable + excludedByProfile === 0
          ? { kind: 'no_match' }
          : { kind: 'all_filtered', notDelegable, excludedByProfile },
    };
  }
  const gateContext = usable.some((entry) => entry.declaredGates.length > 0)
    ? await readGateAccessContext(
        client,
        workspaceId,
        caller.observeExclusions ?? NO_OBSERVE_EXCLUSIONS,
      )
    : null;
  const hints = await readWorkerHints(
    client,
    workspaceId,
    usable.map((entry) => entry.match),
  );
  return {
    items: usable.map(({ match, contract, declaredGates, childScope }) => ({
      ...match,
      ...contract,
      gates: gateContext ? workerGateAccess(gateContext, declaredGates, childScope) : [],
      hints: hints.get(workerRefKey(match)) ?? emptyWorkerHints(),
    })),
  };
}

/**
 * `find_operations` — candidates from `substrate/graph/find-means.ts` (already published-only,
 * I16/I17), intersected with the caller's Grant (design doc §9.3 "find_* 与调用者 Grant 取交集").
 * Wired now that S2.4/S2.13 have landed real `Operation` Objects and a real `connect_gatekeeper`
 * Grant to check against — this function's signature already accepted `caller` in anticipation of
 * exactly this (S2.7's own note, which this supersedes).
 *
 * **The exact rule is per-candidate `mode`, not "every candidate needs `resources.gatekeeper`
 * coverage"**: an `observe`-mode Operation is always *listed* — `'unconstrained'` or not, granted
 * or not — since observation needs no Grant (design doc §11 "门上的观察", decision D4 revoked
 * 2026-09-27); an `execute`-mode Operation additionally requires `identityKey.gatekeeperId` to be
 * in `resources.gatekeeper` (`'unconstrained'` — owner, human channel, no Handle to narrow from —
 * always satisfies this). Listed is not always callable: the platform deny list or the member's
 * AgentPolicy cap / AgentProfile exclusion can still refuse an observation (`observeRefusal`,
 * application/gates/observe-access.ts), and `find_operations`' per-Operation `reachability`
 * annotation (root Handle callers) names exactly that refusal. `findProcedures`'
 * `stepUsableByCaller` (same file) answers "can this caller run the step" and calls the same
 * predicate for an observe step.
 */
export async function findOperations(
  client: PoolClient,
  workspaceId: string,
  caller: FindMeansCaller,
  need: string,
  limit?: number,
): Promise<readonly GraphObject[]> {
  const { parentAuthority } = caller;
  const allowedGatekeepers =
    parentAuthority === 'unconstrained'
      ? undefined
      : new Set(parentAuthority.resources.gatekeeper ?? []);
  // Legacy 387: a need's tokens hit gate names as reads show them, never as stored.
  const gatekeeperNames = await gatekeeperNamesShown(client, workspaceId);
  return collectUsable(
    (page) => findOperationCandidates(client, workspaceId, { need, ...page, gatekeeperNames }),
    (candidate) => {
      if (allowedGatekeepers === undefined || candidate.properties.mode !== 'execute') {
        return candidate;
      }
      const gatekeeperId = candidate.identityKey?.gatekeeperId;
      return typeof gatekeeperId === 'string' && allowedGatekeepers.has(gatekeeperId)
        ? candidate
        : undefined;
    },
    limit,
  );
}

interface ProcedureCandidate {
  readonly procedureId: string;
  readonly version: number;
  readonly name?: string;
  readonly description?: string;
}

export interface ProcedureMatch extends ProcedureCandidate {
  /** Legacy 1175: the version's steps and parameters schema as stored — the handler shows them. */
  readonly steps: readonly ProcedureStep[];
  readonly parameters: OutputSchema | null;
  /** GO19b-3: the definitions its operation steps were published with: whether it makes a goal depends
   *  on them. Not shown. */
  readonly pinnedOperations: ProcedureRow['pinnedOperations'];
}

function toProcedureCandidate(object: GraphObject): ProcedureCandidate | undefined {
  const identity = object.identityKey;
  const procedureId =
    identity && typeof identity.procedureId === 'string' ? identity.procedureId : undefined;
  const version = identity && typeof identity.version === 'number' ? identity.version : undefined;
  if (!procedureId || version === undefined) return undefined;
  const properties = object.properties;
  return {
    procedureId,
    version,
    name: typeof properties.name === 'string' ? properties.name : undefined,
    description: typeof properties.description === 'string' ? properties.description : undefined,
  };
}

/** One step's own Grant-intersection check (S2.14) — `false` means "this candidate is not usable
 *  by `caller` right now", never thrown; the caller (`findProcedures`) drops the whole Procedure
 *  candidate rather than surfacing a partially-usable one. */
async function stepUsableByCaller(
  client: PoolClient,
  workspaceId: string,
  caller: FindMeansCaller,
  step: ProcedureStep,
): Promise<boolean> {
  if (step.kind === 'worker') {
    const definition = await getWorkerDefinition(client, workspaceId, {
      definitionId: step.definitionId,
      version: step.version,
    });
    // Legacy 486: only a worker-kind definition runs as a step (a Procedure published before
    // `publish_procedure` checked the kind may still name an entry definition).
    if (!definition || definition.kind !== 'worker' || definition.status !== 'published') {
      return false;
    }
    const content = definition.definition as { capabilities?: string[]; gates?: string[] };
    try {
      // Same dry-run `findWorkers` already performs against a WorkerDefinition candidate's own
      // declared needs — see that function's own doc comment for the default-capabilities
      // rationale.
      computeChildHandleScope({
        parentAuthority: caller.parentAuthority,
        declaredCapabilities:
          content.capabilities ?? defaultWorkerCapabilities(WORKER_CEILING_CAPABILITIES),
        declaredGates: content.gates ?? [],
      });
    } catch (err) {
      if (err instanceof InvokeWorkerAttenuationError) return false;
      throw err;
    }
    // B4 (leftover 71): the same enabled-WorkerDefinition whitelist `findWorkers`/`invoke_worker`
    // apply — a step naming a WorkerDefinition that exists and is published, but that `caller`'s
    // own AgentProfile has not enabled, is not usable either (`isWorkerDefinitionEnabledForCaller`
    // above; reused, not re-implemented, per that function's own doc comment).
    if (!isWorkerDefinitionEnabledForCaller(caller, step.definitionId)) return false;
    return true;
  }

  if (step.kind === 'operation') {
    const operation = await getPublishedOperation(
      client,
      workspaceId,
      step.gatekeeperId,
      step.operationName,
    );
    if (!operation) return false; // I17: draft/deprecated/unknown is never usable.
    if (operation.operation.mode !== 'execute') {
      if (caller.parentAuthority === 'unconstrained') return true;
      if (caller.observeExclusions) {
        // A Handle caller: the step is usable exactly when `observe_operation` would run it — the
        // one observe predicate (application/gates/observe-access.ts; no Grant needed since D4 was
        // revoked 2026-09-27), including the platform deny list and the member's exclusions.
        return (
          observeRefusal(caller.observeExclusions, {
            gatekeeperId: step.gatekeeperId,
            gateEnabled: (await getGatekeeper(client, workspaceId, step.gatekeeperId)) !== null,
            operationName: step.operationName,
            publishedMode: operation.operation.mode,
            platformPolicy: await readGatekeeperPlatformPolicy(
              client,
              workspaceId,
              step.gatekeeperId,
            ),
          }) === undefined
        );
      }
      // A non-owner human caller (`EMPTY_CAPABILITY_SCOPE`): the human channel's observe rule is
      // unchanged — gate scope, which that caller never carries.
      return (caller.parentAuthority.resources.gatekeeper ?? []).includes(step.gatekeeperId);
    }
    try {
      // A synthetic single-gate "WorkerDefinition" dry run — `request_action` is the fixed
      // execute-class capability name every gate-execute call goes through
      // (`governance/capability/handles.ts`'s `EXECUTE_CLASS_CAPABILITY_NAMES`), so requiring it
      // here forces the same "does the caller's scope already cover this Gatekeeper" check
      // `computeChildHandleScope` performs for a real `invoke_worker` call.
      computeChildHandleScope({
        parentAuthority: caller.parentAuthority,
        declaredCapabilities: ['request_action'],
        declaredGates: [step.gatekeeperId],
      });
    } catch (err) {
      if (err instanceof InvokeWorkerAttenuationError) return false;
      throw err;
    }
    return true;
  }

  // 'approval' | 'verify' — no external reference to check (design doc §5.1.4 "含审批步与验证步" —
  // procedural markers, not something a Grant covers).
  return true;
}

/**
 * `find_procedures`: every published Procedure matching `need` (`substrate/graph/find-means.ts`),
 * filtered to only those every step of which `caller` could actually carry out right now — the
 * same "intersected with the caller's Grant/Handle scope" shape `findWorkers` established (design
 * doc §9.3), applied per-step (S2.14, `stepUsableByCaller` above). A step whose reference no
 * longer resolves to something *currently published* (e.g. the Operation/WorkerDefinition it named
 * at Procedure-publish-time has since been deprecated) excludes the whole candidate — soft
 * degradation, not an error; a Procedure is re-validated against the graph's current state on
 * every `find_procedures` call, not only once at its own publish time.
 */
export async function findProcedures(
  client: PoolClient,
  workspaceId: string,
  caller: FindMeansCaller,
  need: string,
  limit?: number,
): Promise<readonly ProcedureMatch[]> {
  return collectUsable(
    (page) => findProcedureCandidates(client, workspaceId, { need, ...page }),
    async (candidate) => {
      const found = toProcedureCandidate(candidate);
      if (!found) return undefined;

      const procedure = await getProcedure(client, workspaceId, {
        procedureId: found.procedureId,
        version: found.version,
      });
      if (!procedure || procedure.status !== 'published') return undefined;

      for (const step of procedure.steps) {
        if (!(await stepUsableByCaller(client, workspaceId, caller, step))) return undefined;
      }
      return {
        ...found,
        steps: procedure.steps,
        parameters: procedure.parameters,
        pinnedOperations: procedure.pinnedOperations,
      };
    },
    limit,
  );
}
