import type { CapabilityScope, Role } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PoolLike, withWorkspace } from '../../adapters/db/pool.js';
import { readAgentProfile } from '../../governance/agent-profile/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import { readExecuteAccess } from '../gates/execute-access.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { RetryAuthorityLostError, principalDisabled, retryScopeNow } from './acting-authority.js';
import {
  type TaskHandoffJudgment,
  countContinuationsBefore,
  judgeTaskHandoff,
  readContinuationOf,
  readTaskHandoff,
} from './handoff.js';
import { failTaskAndReapWorkerRuns } from './lifecycle.js';
import { resolvePinnedRunSettings } from './pinned-run.js';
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
 * chain early, when it is the list the segment before handed off (N9).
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
 * the chain (`concurrency`). Each ending is audited once on the Task not continued
 * (`task.not_continued`); its result stands as delivered, with what is left listed.
 *
 * At most one successor: the check and the insert hold the person's quota lock, and the database
 * holds it too (`tasks_continued_from_uidx`, task/0021, whose guard also holds the person, the
 * completion and the judgment). The spawn runs after the admission commits, outside any
 * transaction (legacy 1074); a kernel that stops between the two leaves the Task `queued` with no
 * WorkerRun, which the reaper's `spawn_lost` sweep fails, as for `invoke_worker`.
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

/** The same items, in any order: a list reordered is no new list. */
function sameItems(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((item, index) => item === right[index]);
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

  if (task.continuedFrom !== null) {
    const own = await readContinuationOf(client, workspaceId, task.id);
    const before = await readContinuationOf(client, workspaceId, task.continuedFrom);
    if (own && before && sameItems(own.unfinished, before.unfinished)) {
      return refuse('same_unfinished', { continuedFrom: task.continuedFrom });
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
    },
  });
  return { kind: 'admitted', next, scope, role };
}

/**
 * Continues `taskId` when it is a top-level delegation whose handoff was judged near the line, or
 * records why not (this module's doc comment). Safe to call again for the same Task: a Task
 * continued or recorded not continued is left as it is. Throws {@link ContinuationDeferredError}
 * while the person's concurrency quota is full and the wait is not over.
 */
export async function startTaskContinuation(
  deps: TaskRuntimeDeps,
  workspaceId: string,
  taskId: string,
): Promise<TaskContinuationOutcome> {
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

  const { next, scope, role } = admission;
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

type TaskHandoffReportedEvent = Extract<DomainEvent, { type: 'TaskHandoffReported' }>;

export interface TaskHandoffEventSource {
  subscribe(
    eventType: 'TaskHandoffReported',
    consumer: (event: TaskHandoffReportedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

/** Registers the `TaskHandoffReported` consumer: judges the Task's handoff in a transaction of its
 *  own (the Task's id stands in as the principal, as other kernel consumers do), then — with
 *  `continuation`, the task runtime, which a kernel without Handle signing has not — continues it
 *  when it is a top-level delegation judged near ({@link startTaskContinuation}). The two steps
 *  read what is committed, so a delivery again after either one does only what is left. Returns an
 *  unsubscribe. */
export function registerTaskHandoffConsumer(
  dispatcher: TaskHandoffEventSource,
  deps: { readonly pool: PoolLike; readonly continuation?: TaskRuntimeDeps },
): () => void {
  return dispatcher.subscribe('TaskHandoffReported', async (event) => {
    await withWorkspace(
      deps.pool,
      { workspaceId: event.workspaceId, principalId: event.taskId },
      (client) => judgeTaskHandoff(client, event.workspaceId, event.taskId),
    );
    if (deps.continuation) {
      await startTaskContinuation(deps.continuation, event.workspaceId, event.taskId);
    }
  });
}
