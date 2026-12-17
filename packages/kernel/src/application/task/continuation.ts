import type { CapabilityScope, Role } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PoolLike, withWorkspace } from '../../adapters/db/pool.js';
import { readAgentProfile } from '../../governance/agent-profile/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { outsideTransaction } from '../../substrate/tx-external-call/index.js';
import { readExecuteAccess } from '../gates/execute-access.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { RetryAuthorityLostError, principalDisabled, retryScopeNow } from './acting-authority.js';
import {
  type TaskHandoffJudgment,
  countContinuationsBefore,
  handsOffSameUnfinished,
  judgeTaskHandoff,
  readTaskHandoff,
} from './handoff.js';
import { failTaskAndReapWorkerRuns } from './lifecycle.js';
import { resolvePinnedRunSettings } from './pinned-run.js';
import { type SegmentProgress, judgeSegmentProgress, madeProgress } from './progress.js';
import { assertTaskQuotas, lockTaskQuotas } from './quota-check.js';
import { resolveQuotas } from './quotas.js';
import type { TaskRuntimeDeps } from './runtime.js';
import { failedStartReason, spawnWorkerRun } from './spawn.js';
import { recordTaskTransition } from './transition-log.js';
import { QuotaExceededError, TASK_ROW_COLUMNS, type TaskRow, mapTaskRow } from './types.js';

/**
 * application/task/continuation: the kernel continues a top-level delegation that stopped near its
 * token budget with work left (legacy 967 stage 3, wave W3-3a;
 * docs/tool-result-and-budget-design-2026-11-27.md §4.6 「目标之外的顶层委派」「什么时候不续」).
 *
 * Which Tasks: a delegation the entry agent or a person started outside a goal — the Tasks
 * `recordTaskHandoff` records a handoff for (no `purpose`, not a Worker's child) that are not a goal
 * step's attempt (the advancer continues those, application/goal/continuation.ts) and not an admin
 * agent's trial run (its start runs the platform-role check of I-A3, which nothing here repeats; an
 * agent trying a draft reads its result itself). The entry agent takes no part: it sees a Task's
 * result only at the person's next message, and waiting for it is waiting for a person.
 *
 * When: once the handoff is judged near the line (`judgeTaskHandoff`, the same event), never on
 * anything the container said. The judgment decides; the report's `unfinished` list only stops a
 * chain early, when it is the list the segment before handed off (N9). From the second segment on,
 * one that made no gate call and wrote no observed Fact its chain had not made before ends the
 * chain too (`no_progress`, wave W3-3b, `progress.ts`); a segment that goes on has what it did
 * recorded on its successor's `task.continue` row.
 *
 * With what authority (N7): the new segment's Handle is narrowed from the previous run's own Handle
 * scope as its person may hold it now (`retryScopeNow`, as a crash retry's), never from the person's
 * entry scope — the previous run's parent was the caller's Handle, which may have been narrower, and
 * a segment wider than the one before would break 「隔离只增不减」. It is issued on the person's
 * role with no credential (`IssuanceBasis`, legacy 702/712: the platform on the person's standing
 * authority, no request of theirs in hand) and with no lineage to the previous run's Handle, so its
 * lifetime is the new Task's own. The `task.continue` audit row names the Task it continues and the
 * run its scope came from. A disabled person, a role that no longer starts Workers and a definition
 * the person has since excluded end the chain (`authority`); so do `task.max_continuations` along
 * the chain (`continuations`) and a Task quota (`quota`). A full concurrency quota is waited out on
 * the outbox's own retries for {@link CONTINUATION_CONCURRENCY_WAIT_MS} after the judgment, then ends
 * the chain (`concurrency`). A chain a client started — the first segment's Handle a child of an
 * MCP client's or a service's session — ends once that session is revoked (`authority`,
 * `caller_revoked`): by the person, which is how they take back what they gave that client (N7
 * 「授权被收回链就停」), or by the platform, which revokes the person's client sessions on a role
 * change (an upgrade too) and on a password change, so the client is asked again before the chain
 * goes on. The entry agent's own sessions are not asked: the container holds them and they turn
 * over, and the design lets a chain go on without the entry agent. Each ending is audited once on
 * the Task not continued (`task.not_continued`); its result stands as delivered, with what is left
 * listed.
 *
 * At most one successor: the check and the insert hold the person's quota lock, and the database
 * holds it too (`tasks_continued_from_uidx`, task/0021, whose guard also holds the person, the
 * completion and the judgment). The start waits on worker-supervisor, so it runs after the
 * admission commits and outside the outbox delivery's transaction (legacy 1074,
 * {@link registerTaskHandoffConsumer}); a kernel that stops between the two leaves the Task
 * `queued` with no WorkerRun, which the reaper's `spawn_lost` sweep fails, as for `invoke_worker`.
 */

/** How long after the judgment a continuation waits for the person's concurrency quota, on the
 *  outbox's retries (2 s doubling, at most ten attempts, about 17 minutes in all) — then the chain
 *  ends. */
export const CONTINUATION_CONCURRENCY_WAIT_MS = 10 * 60_000;

/** Why a Task judged near the line with work left is not continued. */
export type TaskNotContinuedReason =
  /** The chain already has `task.max_continuations` continuations (0: continuation is off). */
  | 'continuations'
  /** The handoff lists the same items as the segment before it — no new list, no new segment. */
  | 'same_unfinished'
  /** The segment made no gate call and wrote no observed Fact its chain had not made before
   *  (`progress.ts`, W3-3b). */
  | 'no_progress'
  /** The person is disabled, no longer starts Workers, or no longer has the definition enabled. */
  | 'authority'
  /** A Task quota other than concurrency refuses (the daily cost budget). */
  | 'quota'
  /** The concurrency quota stayed full for {@link CONTINUATION_CONCURRENCY_WAIT_MS}. */
  | 'concurrency';

/** Thrown while the person's concurrency quota is full and the wait is not over: the outbox
 *  delivers the event again after its backoff (application/outbox/dispatcher.ts). */
export class ContinuationDeferredError extends Error {
  constructor(taskId: string) {
    super(
      `continuation of task ${taskId} deferred: the person's concurrency quota is full; the outbox retries it`,
    );
    this.name = 'ContinuationDeferredError';
  }
}

export type TaskContinuationOutcome =
  /** Not a Task the platform continues, not judged near, or already decided. */
  | { readonly kind: 'none' }
  | { readonly kind: 'not_continued'; readonly reason: TaskNotContinuedReason }
  /** The next segment was created; `started` is false when its start failed (the Task failed). */
  | { readonly kind: 'continued'; readonly taskId: string; readonly started: boolean };

/** What a delivery of the judgment decides, before anything is started. */
export type TaskContinuationAdmission =
  | { readonly kind: 'none' }
  | { readonly kind: 'not_continued'; readonly reason: TaskNotContinuedReason }
  /** The next segment is queued; {@link startAdmittedContinuation} starts it. */
  | {
      readonly kind: 'admitted';
      readonly person: string;
      readonly next: TaskRow;
      readonly scope: CapabilityScope;
      readonly role: Role;
    };

interface Candidate {
  readonly task: TaskRow;
  readonly judgment: TaskHandoffJudgment;
}

/** The Task, when it is one the platform continues and its handoff was judged near. */
async function readCandidate(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<Candidate | null> {
  const result = await client.query(
    `select ${TASK_ROW_COLUMNS}, step_run_id from tasks where workspace_id = $1 and id = $2`,
    [workspaceId, taskId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const task = mapTaskRow(row);
  if (
    task.status !== 'completed' ||
    row.step_run_id !== null ||
    task.purpose !== null ||
    task.adminAgentSessionId !== null
  ) {
    return null;
  }
  const handoff = await readTaskHandoff(client, workspaceId, taskId);
  if (handoff.state !== 'judged' || !handoff.judgment.nearLine) return null;
  return { task, judgment: handoff.judgment };
}

type Admission =
  | { readonly kind: 'none' }
  | { readonly kind: 'refused'; readonly reason: TaskNotContinuedReason }
  | {
      readonly kind: 'admitted';
      readonly next: TaskRow;
      readonly scope: CapabilityScope;
      readonly role: Role;
    };

async function admit(
  client: PoolClient,
  workspaceId: string,
  { task, judgment }: Candidate,
  now: Date,
): Promise<Admission> {
  const person = task.onBehalfOf;
  // Under the person's quota lock — the one `invoke_worker` and the advancer take — so the
  // decision, the quota check and the insert are one step against every other start of theirs.
  await lockTaskQuotas(client, workspaceId, person);

  const decided = await client.query(
    `select 1 from tasks where workspace_id = $1 and continued_from = $2
     union all
     select 1 from audit_records
      where workspace_id = $1 and action = 'task.not_continued' and resource_type = 'task'
        and resource_id = $2
     limit 1`,
    [workspaceId, task.id],
  );
  if ((decided.rowCount ?? 0) > 0) return { kind: 'none' };

  const refuse = async (
    reason: TaskNotContinuedReason,
    detail: Record<string, unknown> = {},
  ): Promise<Admission> => {
    await writeAudit(client, {
      workspaceId,
      actorPrincipalId: person,
      action: 'task.not_continued',
      resourceType: 'task',
      resourceId: task.id,
      payload: { reason, judgmentReason: judgment.reason, ...detail },
    });
    return { kind: 'refused', reason };
  };

  const quotas = await resolveQuotas(client, workspaceId);
  const continuationsBefore = await countContinuationsBefore(client, workspaceId, task.id);
  if (continuationsBefore >= quotas.maxContinuations) {
    return refuse('continuations', {
      continuationsBefore,
      maxContinuations: quotas.maxContinuations,
    });
  }

  // W3-3b: a segment that continues another is judged on what it did beside the chain before it
  // (`progress.ts`) — the report's list first, since it can only stop a chain early, then the
  // kernel's own records. A first segment has nothing to compare: it is not judged.
  let progress: SegmentProgress | null = null;
  if (task.continuedFrom !== null) {
    if (await handsOffSameUnfinished(client, workspaceId, task.id, task.continuedFrom)) {
      return refuse('same_unfinished', { continuedFrom: task.continuedFrom });
    }
    progress = await judgeSegmentProgress(client, workspaceId, task.id);
    if (progress !== null && !madeProgress(progress)) {
      return refuse('no_progress', { continuedFrom: task.continuedFrom, progress });
    }
  }

  // The previous run's own Handle scope — `capability_handles` keeps the row after the Handle is
  // revoked or expires, so it is read here as it was granted.
  const previous = await client.query<{ scope: CapabilityScope }>(
    `select h.scope
       from worker_runs w
       join capability_handles h on h.workspace_id = w.workspace_id and h.session_id = w.session_id
      where w.workspace_id = $1 and w.id = $2 and w.task_id = $3
      limit 1`,
    [workspaceId, judgment.workerRunId, task.id],
  );
  const previousScope = previous.rows[0]?.scope;
  if (previousScope === undefined) return refuse('authority', { detail: 'no_previous_scope' });
  if (await callerRevoked(client, workspaceId, task.id)) {
    return refuse('authority', { detail: 'caller_revoked' });
  }
  if (await principalDisabled(client, workspaceId, person)) {
    return refuse('authority', { detail: 'disabled' });
  }
  const access = await readExecuteAccess(client, workspaceId, person);
  let scope: CapabilityScope;
  try {
    scope = retryScopeNow(previousScope, access);
  } catch (err) {
    if (err instanceof RetryAuthorityLostError) return refuse('authority', { detail: 'role' });
    throw err;
  }
  const role = access.role;
  if (role === undefined) return refuse('authority', { detail: 'role' });
  const profile = await readAgentProfile(client, workspaceId, person);
  if (profile?.excludedWorkerDefinitions.includes(task.workerDefinitionId)) {
    return refuse('authority', { detail: 'definition_not_enabled' });
  }

  let resolved: Awaited<ReturnType<typeof assertTaskQuotas>>;
  try {
    resolved = await assertTaskQuotas(client, workspaceId, person, task.workerDefinitionId, 1);
  } catch (err) {
    if (!(err instanceof QuotaExceededError)) throw err;
    if (err.code === 'concurrency_exceeded') {
      if (now.getTime() < judgment.judgedAt.getTime() + CONTINUATION_CONCURRENCY_WAIT_MS) {
        throw new ContinuationDeferredError(task.id);
      }
      return refuse('concurrency', { code: err.code });
    }
    return refuse('quota', { code: err.code });
  }

  // The next segment: the same person, definition, input, observe scope and chat (the Turn that
  // generated the first), a fresh budget and duration — the workspace defaults, as for a Task the
  // entry agent starts — and the Task it continues. Its Worker reads the handoff through
  // `get_task`'s `continuationOf`.
  const inserted = await client.query(
    `insert into tasks (
       workspace_id, status, on_behalf_of, created_by_activity_id, worker_definition_id,
       worker_definition_version, input, token_budget, duration_limit_sec, observe_scope,
       continued_from
     ) values ($1, 'queued', $2, $3, $4, $5, $6::jsonb, $7, $8, $9::uuid[], $10)
     returning ${TASK_ROW_COLUMNS}`,
    [
      workspaceId,
      person,
      task.createdByActivityId,
      task.workerDefinitionId,
      task.workerDefinitionVersion,
      JSON.stringify(task.input ?? null),
      resolved.defaultTokenBudget,
      resolved.defaultDurationLimitSec,
      task.observeScope,
      task.id,
    ],
  );
  const row = inserted.rows[0];
  if (!row) throw new Error('startTaskContinuation: tasks INSERT ... RETURNING produced no row');
  const next = mapTaskRow(row);
  await recordTaskTransition(client, workspaceId, {
    actorPrincipalId: person,
    action: 'task.queue',
    taskId: next.id,
    resultingStatus: 'queued',
    extraAuditPayload: { continuedFrom: task.id },
  });
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: person,
    action: 'task.continue',
    resourceType: 'task',
    resourceId: next.id,
    payload: {
      continuedFrom: task.id,
      scopeFromWorkerRunId: judgment.workerRunId,
      judgmentReason: judgment.reason,
      continuation: continuationsBefore + 1,
      maxContinuations: quotas.maxContinuations,
      // W3-3b: what the segment did beside the chain before it — absent for a first segment.
      ...(progress !== null ? { progress } : {}),
    },
  });
  return { kind: 'admitted', next, scope, role };
}

/**
 * Whether the chain `taskId` ends was started by a client whose session has since been revoked —
 * by the person, or by the platform on a role or password change: its first segment's own Handle
 * is the child of a Handle of an MCP client's or a service's session, and that session is
 * `revoked`. A first segment with no parent Handle (a crash
 * retry's, or one started without a bearer Handle) is not asked.
 */
async function callerRevoked(
  client: PoolClient,
  workspaceId: string,
  taskId: string,
): Promise<boolean> {
  const result = await client.query(
    `with recursive chain(id, continued_from, depth) as (
       select id, continued_from, 0 from tasks where workspace_id = $1 and id = $2
       union all
       select t.id, t.continued_from, c.depth + 1
         from tasks t join chain c on t.id = c.continued_from
        where t.workspace_id = $1 and c.depth < $3
     )
     select 1
       from chain c
       join worker_runs w
         on w.workspace_id = $1 and w.task_id = c.id and w.parent_worker_run_id is null
       join capability_handles h on h.workspace_id = $1 and h.session_id = w.session_id
       join capability_handles p on p.workspace_id = $1 and p.jti = h.parent_jti
       join sessions s on s.workspace_id = $1 and s.id = p.session_id
      where c.continued_from is null
        and s.kind in ('mcp_session', 'service') and s.status = 'revoked'
      limit 1`,
    [workspaceId, taskId, TASK_CHAIN_DEPTH_READ],
  );
  return (result.rowCount ?? 0) > 0;
}

/** How far back {@link callerRevoked} walks a chain — past `task.max_continuations`' own limit. */
const TASK_CHAIN_DEPTH_READ = 20;

/**
 * Decides whether `taskId`, a top-level delegation whose handoff was judged near the line, is
 * continued, and records it (this module's doc comment): the next segment queued, or why not. A
 * database step only. Safe to call again for the same Task: a Task continued or recorded not
 * continued is left as it is. Throws {@link ContinuationDeferredError} while the person's
 * concurrency quota is full and the wait is not over.
 */
export async function admitTaskContinuation(
  deps: Pick<TaskRuntimeDeps, 'pool' | 'now'>,
  workspaceId: string,
  taskId: string,
): Promise<TaskContinuationAdmission> {
  // `tasks` and `task_handoff_judgments` are isolated by workspace only: the Task stands in as the
  // principal, as the judgment does.
  const candidate = await withWorkspace(deps.pool, { workspaceId, principalId: taskId }, (client) =>
    readCandidate(client, workspaceId, taskId),
  );
  if (!candidate) return { kind: 'none' };
  const person = candidate.task.onBehalfOf;
  const now = deps.now?.() ?? new Date();

  const admission = await withWorkspace(deps.pool, { workspaceId, principalId: person }, (client) =>
    admit(client, workspaceId, candidate, now),
  );
  if (admission.kind === 'none') return { kind: 'none' };
  if (admission.kind === 'refused') return { kind: 'not_continued', reason: admission.reason };
  return { ...admission, person };
}

/**
 * Starts the segment {@link admitTaskContinuation} queued: its WorkerRun, then `running`. Waits on
 * worker-supervisor, so it is called with no transaction open (legacy 1074). A start that fails
 * fails the Task and reaps its WorkerRun, as `invoke_worker`'s does.
 */
export async function startAdmittedContinuation(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  admitted: Extract<TaskContinuationAdmission, { kind: 'admitted' }>,
): Promise<TaskContinuationOutcome> {
  const { person, next, scope, role } = admitted;
  try {
    const settings = await withWorkspace(
      deps.pool,
      { workspaceId, principalId: person },
      (client) => resolvePinnedRunSettings(client, workspaceId, person, next),
    );
    await spawnWorkerRun(deps, workspaceId, {
      task: next,
      parentWorkerRunId: null,
      depth: 1,
      attempt: 1,
      onBehalfOf: person,
      parentAuthority: scope,
      // No lineage to the previous run's Handle: the new segment's lifetime is its own.
      parentClaimsForLineage: undefined,
      issuanceBasis: { kind: 'role', role, credential: null },
      declaredCapabilities: scope.capabilities,
      declaredGates: scope.resources.gatekeeper ?? [],
      ...settings,
    });
  } catch (err) {
    // As `invoke_worker`'s start: the Task fails and its WorkerRun is reaped (R-09); the seal's
    // own reason when it refused the start.
    await failTaskAndReapWorkerRuns(
      deps,
      workspaceId,
      person,
      next.id,
      failedStartReason(err, 'spawn_failed'),
    );
    return { kind: 'continued', taskId: next.id, started: false };
  }

  await withWorkspace(deps.pool, { workspaceId, principalId: person }, async (client) => {
    // Status-guarded, as `invoke_worker`'s start (leftover 67): a cancel since leaves it as it is.
    const updated = await client.query(
      "update tasks set status = 'running' where workspace_id = $1 and id = $2 and status = 'queued'",
      [workspaceId, next.id],
    );
    if ((updated.rowCount ?? 0) === 0) return;
    await recordTaskTransition(client, workspaceId, {
      actorPrincipalId: person,
      action: 'task.start',
      taskId: next.id,
      resultingStatus: 'running',
    });
  });
  return { kind: 'continued', taskId: next.id, started: true };
}

/** {@link admitTaskContinuation}, then {@link startAdmittedContinuation} — for a caller with no
 *  transaction open. */
export async function startTaskContinuation(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  taskId: string,
): Promise<TaskContinuationOutcome> {
  const admission = await admitTaskContinuation(deps, workspaceId, taskId);
  if (admission.kind !== 'admitted') return admission;
  return startAdmittedContinuation(deps, workspaceId, admission);
}

type TaskHandoffReportedEvent = Extract<DomainEvent, { type: 'TaskHandoffReported' }>;

export interface TaskHandoffEventSource {
  subscribe(
    eventType: 'TaskHandoffReported',
    consumer: (event: TaskHandoffReportedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

/** Registers the `TaskHandoffReported` consumer: judges the Task's handoff in a transaction of its
 *  own (the Task's id stands in as the principal, as other kernel consumers do), then — with
 *  `continuation`, the task runtime, which a kernel without Handle signing has not — decides
 *  whether a top-level delegation judged near is continued ({@link admitTaskContinuation}). Both
 *  steps read what is committed, so a delivery again after either one does only what is left.
 *
 *  The start of an admitted segment waits on worker-supervisor, and the delivery's transaction
 *  holds the outbox row while the consumers run (`OutboxDispatcher`, legacy 1074): the start runs
 *  outside it ({@link startAdmittedContinuation} under `outsideTransaction`), and the delivery is
 *  marked done without waiting for it. `onContinuationStart` is handed each start (a test waits
 *  on it); `onContinuationError` hears a start that threw past its own handling. Returns an
 *  unsubscribe. */
export function registerTaskHandoffConsumer(
  dispatcher: TaskHandoffEventSource,
  deps: {
    readonly pool: PoolLike;
    readonly continuation?: TaskRuntimeDeps;
    readonly onContinuationStart?: (start: Promise<TaskContinuationOutcome>) => void;
    readonly onContinuationError?: (error: unknown) => void;
  },
): () => void {
  return dispatcher.subscribe('TaskHandoffReported', async (event) => {
    await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: event.taskId },
      (client) => judgeTaskHandoff(client, event.workspaceId, event.taskId),
    );
    const runtime = deps.continuation;
    if (!runtime) return;
    const admission = await admitTaskContinuation(runtime, event.workspaceId, event.taskId);
    if (admission.kind !== 'admitted') return;
    const start = outsideTransaction(() =>
      startAdmittedContinuation(runtime, event.workspaceId, admission),
    );
    start.catch(deps.onContinuationError ?? (() => {}));
    deps.onContinuationStart?.(start);
  });
}
