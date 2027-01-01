import {
  ACTION_REQUEST_STATUS_VALUES,
  type ActionRequestStatus,
  type TaskStatus,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PoolLike, withWorkspace } from '../../adapters/db/pool.js';
import { getActionRequest, shownAuditReason } from '../../governance/approval/index.js';
import { SYSTEM_ACTOR_PLACEHOLDER } from '../../governance/gatekeepers/index.js';
import { writeAudit } from '../../substrate/audit/index.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import {
  readTaskGoalStep,
  readTaskPlanningRound,
  readTaskReview,
  terminateTaskWith,
} from '../task/index.js';
import { type GoalAdvanceDeps, type GoalAdvanceTarget, advanceGoalRun } from './advance.js';
import { readCancelLeftovers } from './cancelling.js';
import { actionDisposition } from './disposition.js';
import { moveGoalRun } from './moves.js';
import { lockGoalRun } from './service.js';
import { recordGoalRunTransition } from './transition-log.js';

/**
 * application/goal/advancer (S11 GO2; plan §4.2): what makes advances happen — all of it state in
 * the database (`goal_runs.next_tick_at`, goal/0002), none of it in the process, so a restart or a
 * second kernel loses nothing.
 *
 *   1. {@link runGoalAdvancerTick} — the composition root's short-interval tick: claims the due
 *      GoalRuns ({@link claimDueGoalRuns}: `next_tick_at <= now()`, `for no key update skip
 *      locked`, `next_tick_at` pushed one lease ahead in the claiming statement) and advances each
 *      (`advance.ts`). An advance that throws rolls back; its run is due again when the lease
 *      runs out. Legacy 356: the throw is counted on the run ({@link recordAdvanceFailure},
 *      `advance_failures`, goal/0004) and an advance that commits, a resume or a revision clears
 *      the count; at {@link DEFAULT_MAX_CONSECUTIVE_ADVANCE_FAILURES} in a row a running run
 *      pauses for a person instead of being retried every lease, without end.
 *   2. {@link registerGoalWakeConsumer} — the outbox consumer. A Task of a GoalRun finished, or an
 *      ActionRequest of one of its steps stopped being in flight: in its own short transaction it
 *      sets that GoalRun due, and returns. It never advances (§4.2: the dispatcher's delivery loop
 *      is serial and platform-wide) and never throws: a throw would redeliver the event to every
 *      consumer of it (chat system messages included), and the reconcile scan below covers a wake
 *      that failed.
 *   3. {@link markReconcileDue} — the periodic reconcile scan (S12): sets due every advanced
 *      GoalRun whose rows say an advance has work the run is not scheduled for — so a dead-lettered
 *      or failed wake delays a run by at most one scan period.
 *   4. {@link sweepGoalCancelCleanup} — on the same period (S11 GO3a): a run cancelled with
 *      `cleanup_pending` gets its remaining Tasks terminated again, and the flag cleared once
 *      neither Tasks nor executing requests are left.
 *
 * `running`, `paused`, `verifying` (S11 GO4a, `advance.ts` phase V) and `cancelling` runs are
 * advanced ({@link ADVANCED_GOAL_RUN_STATUSES}).
 *
 * The claim and the scan are raw cross-workspace statements on a pooled connection with no
 * workspace context, the same posture as the task reaper's scans and the invariant monitors: they
 * read across workspaces and write only `next_tick_at`. Everything that moves a row runs in the
 * advance, inside the requester's workspace context.
 */

export const ADVANCED_GOAL_RUN_STATUSES = ['running', 'paused', 'verifying', 'cancelling'] as const;

/** How often the composition root runs {@link runGoalAdvancerTick}. */
export const DEFAULT_GOAL_ADVANCER_INTERVAL_MS = 1000;
/** How often the composition root runs {@link markReconcileDue}. */
export const DEFAULT_GOAL_RECONCILE_INTERVAL_MS = 60 * 1000;
/** How long a claim holds a run before another tick may claim it again. */
export const DEFAULT_GOAL_ADVANCE_LEASE_MS = 60 * 1000;
/** GoalRuns claimed per tick. */
export const DEFAULT_GOAL_ADVANCE_BATCH = 20;
/** Failed advances in a row after which a running GoalRun pauses `needs_decision` (legacy 356):
 *  five leases — about five minutes — rides out a database restart, not a bug. */
export const DEFAULT_MAX_CONSECUTIVE_ADVANCE_FAILURES = 5;

/** ActionRequest statuses that can still run or still await a decision — the `in_flight`
 *  disposition (`disposition.ts`). A request leaving them wakes its GoalRun. */
const IN_FLIGHT_ACTION_STATUSES: readonly ActionRequestStatus[] =
  ACTION_REQUEST_STATUS_VALUES.filter(
    (status) =>
      status !== 'failed' && actionDisposition({ status, failureKind: null }) === 'in_flight',
  );
const IN_FLIGHT_ACTION_STATUS_SET: ReadonlySet<ActionRequestStatus> = new Set(
  IN_FLIGHT_ACTION_STATUSES,
);
const FINISHED_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

/** Claims up to `limit` due GoalRuns — see the module doc comment. */
export async function claimDueGoalRuns(
  pool: PoolLike,
  options: { readonly limit?: number; readonly leaseMs?: number } = {},
): Promise<readonly GoalAdvanceTarget[]> {
  const client = await pool.connect();
  try {
    const result = await client.query<{ workspace_id: string; id: string; on_behalf_of: string }>(
      `update goal_runs g
          set next_tick_at = now() + make_interval(secs => $2::double precision)
        where (g.workspace_id, g.id) in (
                select d.workspace_id, d.id from goal_runs d
                 where d.next_tick_at <= now()
                 order by d.next_tick_at, d.id
                 limit $1
                   for no key update skip locked)
        returning g.workspace_id, g.id, g.on_behalf_of`,
      [
        options.limit ?? DEFAULT_GOAL_ADVANCE_BATCH,
        (options.leaseMs ?? DEFAULT_GOAL_ADVANCE_LEASE_MS) / 1000,
      ],
    );
    return result.rows.map((row) => ({
      workspaceId: row.workspace_id,
      goalRunId: row.id,
      requesterId: row.on_behalf_of,
    }));
  } finally {
    client.release();
  }
}

export interface GoalAdvancerTickOptions {
  readonly limit?: number;
  readonly leaseMs?: number;
  /** One run's failed advance — the others in the batch still advance. */
  readonly onError?: (error: unknown, target: GoalAdvanceTarget) => void;
}

/** Claims the due GoalRuns and advances each, one after another. Returns how many were claimed. */
export async function runGoalAdvancerTick(
  deps: GoalAdvanceDeps,
  options: GoalAdvancerTickOptions = {},
): Promise<number> {
  const claimed = await claimDueGoalRuns(deps.pool, options);
  for (const target of claimed) {
    try {
      await advanceGoalRun(deps, target);
    } catch (err) {
      options.onError?.(err, target);
      try {
        await recordAdvanceFailure(deps, target, err);
      } catch (recordErr) {
        options.onError?.(recordErr, target);
      }
    }
  }
  return claimed.length;
}

/**
 * Legacy 356: counts one failed advance of `target` (the advance rolled back, so this is its own
 * transaction, in the requester's workspace context under the GoalRun lock). At
 * `maxConsecutiveAdvanceFailures` ({@link DEFAULT_MAX_CONSECUTIVE_ADVANCE_FAILURES}) in a row:
 *
 *   - a `running` or `verifying` run pauses `needs_decision`, the count and the last error
 *     (redacted and clipped as an audited reason is shown) in the pause's audit payload, and loses
 *     its `next_tick_at` — a paused run needs none; an event, the reconcile scan's cleanup clause
 *     or a person's resume (which starts a fresh count) brings it back;
 *   - a `paused` run loses its `next_tick_at` the same way, and the streak is noted once
 *     (`goal_run.advance_failing`);
 *   - a `cancelling` run keeps its lease — its cleanup must keep being tried — and the streak is
 *     noted once.
 * The reconcile scan does not set due a run at or past the limit ({@link markReconcileDue}), so a
 * broken run is not retried every scan period either. Runs in other statuses are not counted.
 */
export async function recordAdvanceFailure(
  deps: GoalAdvanceDeps,
  target: GoalAdvanceTarget,
  error: unknown,
): Promise<void> {
  const max =
    deps.options?.maxConsecutiveAdvanceFailures ?? DEFAULT_MAX_CONSECUTIVE_ADVANCE_FAILURES;
  await withWorkspace(
    deps.pool,
    { workspaceId: target.workspaceId, principalId: target.requesterId },
    async (client) => {
      const goal = await lockGoalRun(client, target.workspaceId, target.goalRunId);
      if (!goal || !(ADVANCED_GOAL_RUN_STATUSES as readonly string[]).includes(goal.status)) return;
      const failures = goal.advanceFailures + 1;
      await client.query(
        'update goal_runs set advance_failures = $3 where workspace_id = $1 and id = $2',
        [goal.workspaceId, goal.id, failures],
      );
      if (failures < max) return;
      const detail = `the advance failed ${failures} times in a row`;
      const lastError = shownAuditReason(error instanceof Error ? error.message : String(error));
      if (goal.status === 'running' || goal.status === 'verifying') {
        await moveGoalRun(
          client,
          { principalId: goal.onBehalfOf, by: 'advancer' },
          goal,
          goal.status,
          'pause',
          { pauseReason: 'needs_decision', audit: { reason: 'needs_decision', detail, lastError } },
        );
      } else if (failures === max) {
        await writeAudit(client, {
          workspaceId: goal.workspaceId,
          actorPrincipalId: goal.onBehalfOf,
          action: 'goal_run.advance_failing',
          resourceType: 'goal_run',
          resourceId: goal.id,
          payload: { by: 'advancer', status: goal.status, detail, lastError },
        });
      }
      if (goal.status !== 'cancelling') {
        await client.query(
          'update goal_runs set next_tick_at = null where workspace_id = $1 and id = $2',
          [goal.workspaceId, goal.id],
        );
      }
    },
  );
}

/**
 * The reconcile scan (§4.2 item 3, S12): sets due — `next_tick_at = now()` — every advanced
 * GoalRun ({@link ADVANCED_GOAL_RUN_STATUSES}) not already due, and not held by an advance
 * (`skip locked`: an advance in progress re-reads everything anyway), whose advances are not
 * failing at or past the limit (legacy 356, {@link recordAdvanceFailure}), that has
 *   (a) a `running` step whose current attempt's Task has finished, with no other Task of the step
 *       still running (a nested child's end wakes the run, GO3b);
 *   (b) a step `waiting(approval)` with no request of the step still in flight and no Task of it
 *       still running;
 *   (c) while running or cancelling: no `next_tick_at` at all (an advance of such a run always
 *       leaves one — the wall-clock or cancel deadline at the latest);
 *   (d) while running, with a Worker step to stop (GO19a: one waiting for a person uses none):
 *       Tokens used by its Tasks at or past its token budget (usage has no event of
 *       its own; each Task's budget is capped by the goal's headroom, but the model call that
 *       crosses a Task's budget lands before the usage hook fails the Task);
 *   (e) a step a revision superseded without letting it finish (`plan_revisions.removals`) that
 *       still has a Task running — terminating it after an advance failed (GO3b);
 *   (f) while verifying: no pending acceptance check opened since the run entered `verifying`
 *       (S11 GO4a) — a round to open (a run that entered it under a release without verification)
 *       or a settled round whose advance failed. A round waiting on an observation or on the
 *       requester is not counted: the observation's settlement and the requester's confirmation set
 *       the run due in their own transactions (`acceptance-check.ts`, `acceptance.ts`);
 *   (g) while running: a step waiting on its acceptance (`acceptance`, or `acceptance_unavailable`
 *       after the run was resumed) with no pending check opened since it last moved (S11 GO4b) — a
 *       round to open, or a settled round whose advance failed. A round waiting on its observations
 *       is not counted: their settlement sets the run due (`acceptance-check.ts`).
 *   (h) a planning round (S11 GO9a, `planner.ts`) whose Task ended while the round still runs —
 *       to settle — or whose Task still runs after the round stopped running — to terminate.
 *   (i) a review check (S11 GO18, `review.ts`) whose reviewer Task ended while the check is still
 *       pending — to settle — or whose reviewer Task still runs after the check stopped waiting on
 *       it (the run left `verifying`) — to terminate.
 *   (j) while running or paused (GO19a): a step waiting on a person's decision whose time ran out —
 *       a running run has a timer for it, a paused one has none — or, while running, one settled
 *       without its step moving, which the advance pauses at. The advance expires it; the scan only
 *       sets the run due. One still waiting in time is not counted, or every scan would advance it.
 *   (k) while running (OC-0): a step waiting on its acceptance with a pending check this version does
 *       not make — the round of a version that does, left by a rollback. Nothing here settles it, so
 *       the advance pauses the run, which ends the check.
 * Returns how many runs it set due. A `waiting(reconcile)` step is not counted: its GoalRun is
 * paused for a person, whose finding sets the run due in its own transaction (`reconcile.ts`,
 * GO3c) — or, while the platform's check of it is pending, keeps running, and the check's
 * settlement sets it due in the same transaction (`reconcile-check.ts`, GO3d).
 */
export async function markReconcileDue(
  pool: PoolLike,
  options: { readonly maxConsecutiveAdvanceFailures?: number } = {},
): Promise<number> {
  const client = await pool.connect();
  try {
    const result = await client.query(
      `update goal_runs g
          set next_tick_at = now()
        where (g.workspace_id, g.id) in (
                select c.workspace_id, c.id from goal_runs c
                 where c.status = any($1::text[])
                   and (c.next_tick_at is null or c.next_tick_at > now())
                   and c.advance_failures < $3
                   and (
                     exists (
                       select 1 from step_runs s
                         join tasks t
                           on t.workspace_id = s.workspace_id and t.step_run_id = s.id
                          and t.step_attempt = s.attempt_count
                        where s.workspace_id = c.workspace_id and s.goal_run_id = c.id
                          and s.status = 'running'
                          and t.status in ('completed', 'failed', 'cancelled')
                          and not exists (
                            select 1 from tasks lt
                             where lt.workspace_id = c.workspace_id and lt.goal_run_id = c.id
                               and lt.step_run_id = s.id
                               and lt.status not in ('completed', 'failed', 'cancelled')))
                     or exists (
                       select 1 from step_runs s
                        where s.workspace_id = c.workspace_id and s.goal_run_id = c.id
                          and s.status = 'waiting' and s.waiting_reason = 'approval'
                          and not exists (
                            select 1 from action_requests ar
                             where ar.workspace_id = s.workspace_id and ar.step_run_id = s.id
                               and ar.status = any($2::text[]))
                          and not exists (
                            select 1 from tasks lt
                             where lt.workspace_id = c.workspace_id and lt.goal_run_id = c.id
                               and lt.step_run_id = s.id
                               and lt.status not in ('completed', 'failed', 'cancelled')))
                     or exists (
                       select 1 from step_runs s
                         join plan_revisions pr
                           on pr.workspace_id = s.workspace_id and pr.goal_run_id = s.goal_run_id
                          and pr.revision = s.superseded_in_revision
                         join tasks lt
                           on lt.workspace_id = c.workspace_id and lt.goal_run_id = c.id
                          and lt.step_run_id = s.id
                        where s.workspace_id = c.workspace_id and s.goal_run_id = c.id
                          and s.status = 'superseded'
                          and coalesce(pr.removals -> s.step_key ->> 'mode', 'terminate') <> 'let_finish'
                          and lt.status not in ('completed', 'failed', 'cancelled'))
                     or (c.status in ('running', 'cancelling') and c.next_tick_at is null)
                     or (c.status = 'verifying'
                         and not exists (
                           select 1 from goal_acceptance_checks ac
                            where ac.workspace_id = c.workspace_id and ac.goal_run_id = c.id
                              and ac.status = 'pending' and ac.created_at >= c.updated_at))
                     or (c.status = 'running'
                         and exists (
                           select 1 from step_runs s
                            where s.workspace_id = c.workspace_id and s.goal_run_id = c.id
                              and s.status = 'waiting'
                              and s.waiting_reason in ('acceptance', 'acceptance_unavailable')
                              and not exists (
                                select 1 from step_acceptance_checks sc
                                 where sc.workspace_id = s.workspace_id and sc.step_run_id = s.id
                                   and sc.status = 'pending' and sc.created_at >= s.updated_at)))
                     or (c.status = 'running'
                         and exists (
                           select 1 from step_runs s
                             join step_acceptance_checks sc
                               on sc.workspace_id = s.workspace_id and sc.step_run_id = s.id
                            where s.workspace_id = c.workspace_id and s.goal_run_id = c.id
                              and s.status = 'waiting' and s.waiting_reason = 'acceptance'
                              and sc.status = 'pending'
                              and sc.kind not in
                                    ('observe_predicate', 'observe_absent', 'fact_predicate')))
                     or (c.status = 'running'
                         and (select coalesce(sum(t.tokens_counted), 0) from tasks t
                               where t.workspace_id = c.workspace_id and t.goal_run_id = c.id)
                             >= c.budget_max_tokens
                         and exists (
                           select 1 from step_runs s
                            where s.workspace_id = c.workspace_id and s.goal_run_id = c.id
                              and s.kind <> 'approval'
                              and s.status in ('ready', 'running', 'waiting', 'failed')))
                     or exists (
                       select 1 from goal_planning_rounds pr
                         join tasks t
                           on t.workspace_id = pr.workspace_id and t.planning_round_id = pr.id
                        where pr.workspace_id = c.workspace_id and pr.goal_run_id = c.id
                          and (pr.status = 'running')
                              = (t.status in ('completed', 'failed', 'cancelled')))
                     or exists (
                       select 1 from goal_acceptance_checks ac
                         join tasks t
                           on t.workspace_id = ac.workspace_id and t.goal_run_id = ac.goal_run_id
                          and t.review_round = ac.round and t.review_check_key = ac.check_key
                        where ac.workspace_id = c.workspace_id and ac.goal_run_id = c.id
                          and ac.kind = 'review'
                          and (ac.status = 'pending')
                              = (t.status in ('completed', 'failed', 'cancelled')))
                     or (c.status in ('running', 'paused')
                         and exists (
                           select 1 from step_runs s
                             join step_approvals a
                               on a.workspace_id = s.workspace_id and a.step_run_id = s.id
                              and a.step_attempt = s.attempt_count
                            where s.workspace_id = c.workspace_id and s.goal_run_id = c.id
                              and s.status = 'waiting' and s.waiting_reason = 'step_approval'
                              and case a.status
                                    when 'pending' then a.expires_at <= now()
                                    else c.status = 'running' end))
                   )
                   for no key update skip locked)`,
      [
        [...ADVANCED_GOAL_RUN_STATUSES],
        [...IN_FLIGHT_ACTION_STATUSES],
        options.maxConsecutiveAdvanceFailures ?? DEFAULT_MAX_CONSECUTIVE_ADVANCE_FAILURES,
      ],
    );
    return result.rowCount ?? 0;
  } finally {
    client.release();
  }
}

/** Cancelled runs with `cleanup_pending` looked at per sweep. */
export const DEFAULT_GOAL_CLEANUP_BATCH = 20;

/** Where the next cleanup sweep goes on from: the id of the last run the previous one looked at,
 *  `null` to start from the first (legacy 364). The sweeping process keeps one (`index.ts`); a
 *  restart starts over, which only costs one pass. */
export interface GoalCleanupCursor {
  after: string | null;
}

/**
 * The cleanup sweep (§3.4 `cleanup_pending`, S11 GO3a): a run whose cancel deadline passed with
 * Tasks or executing requests left was `cancelled` with `cleanup_pending` (`cancelling.ts`). For
 * each such run, in the requester's workspace context and under the GoalRun lock: when nothing is
 * left, the flag is cleared (`goal_run.cleanup_finished`, with a `GoalRunUpdated` so a page showing
 * the leftovers refreshes); otherwise its live Tasks are terminated again after the commit.
 * Executing requests need nothing from here: the R-48 reaper ends them. Returns how many runs had
 * their flag cleared.
 *
 * A sweep looks at `limit` runs in id order, going on from `cursor` and starting over once it
 * reached the end (legacy 364): a run whose leftovers never end — a Task whose termination keeps
 * failing — no longer keeps the runs after it from being looked at. (Their `updated_at` does not
 * change while they wait, so ordering by it would add nothing to the rotation.) Without a cursor
 * every sweep starts from the first run.
 */
export async function sweepGoalCancelCleanup(
  deps: GoalAdvanceDeps,
  options: { readonly limit?: number; readonly cursor?: GoalCleanupCursor } = {},
): Promise<number> {
  const limit = options.limit ?? DEFAULT_GOAL_CLEANUP_BATCH;
  const client = await deps.pool.connect();
  let targets: readonly GoalAdvanceTarget[];
  try {
    const result = await client.query<{ workspace_id: string; id: string; on_behalf_of: string }>(
      `select workspace_id, id, on_behalf_of from goal_runs
        where status = 'cancelled' and cleanup_pending
          and ($2::uuid is null or id > $2::uuid)
        order by id
        limit $1`,
      [limit, options.cursor?.after ?? null],
    );
    if (options.cursor) {
      options.cursor.after = result.rows.length < limit ? null : (result.rows.at(-1)?.id ?? null);
    }
    targets = result.rows.map((row) => ({
      workspaceId: row.workspace_id,
      goalRunId: row.id,
      requesterId: row.on_behalf_of,
    }));
  } finally {
    client.release();
  }
  let cleared = 0;
  for (const target of targets) {
    try {
      const swept = await withWorkspace(
        deps.pool,
        { workspaceId: target.workspaceId, principalId: target.requesterId },
        async (tx) => {
          const goal = await lockGoalRun(tx, target.workspaceId, target.goalRunId);
          if (!goal || goal.status !== 'cancelled' || !goal.cleanupPending) {
            return { liveTaskIds: [], cleared: false };
          }
          const leftovers = await readCancelLeftovers(tx, goal);
          if (leftovers.liveTaskIds.length > 0 || leftovers.executingActions.length > 0) {
            return { liveTaskIds: leftovers.liveTaskIds, cleared: false };
          }
          await tx.query(
            `update goal_runs set cleanup_pending = false
              where workspace_id = $1 and id = $2 and status = 'cancelled' and cleanup_pending`,
            [goal.workspaceId, goal.id],
          );
          // Not a transition (the status stays `cancelled`); recorded the same way so the audit
          // log and the event stream say the leftovers are gone.
          await recordGoalRunTransition(tx, goal.workspaceId, {
            actorPrincipalId: goal.onBehalfOf,
            change: 'cleanup_finished',
            goalRunId: goal.id,
            resultingStatus: 'cancelled',
            extraAuditPayload: { by: 'advancer' },
          });
          return { liveTaskIds: [], cleared: true };
        },
      );
      if (swept.cleared) cleared += 1;
      for (const taskId of swept.liveTaskIds) {
        await terminateTaskWith(deps.taskRuntime, target.workspaceId, target.requesterId, taskId);
      }
    } catch (err) {
      deps.onStartError?.(err);
    }
  }
  return cleared;
}

type GoalWakeEventType = 'TaskUpdated' | 'ActionRequestUpdated';

/** The slice of the outbox dispatcher the wake consumer needs (generic, like
 *  `application/task/reaper.ts`'s `ActionRequestEventSource`, so a real `OutboxDispatcher` is
 *  assignable to it). */
export interface GoalWakeEventSource {
  subscribe<T extends GoalWakeEventType>(
    eventType: T,
    consumer: (event: Extract<DomainEvent, { type: T }>) => Promise<void> | void,
  ): () => void;
}

/** Sets a GoalRun due unless it already is, or is not advanced. Also used by a person's
 *  reconciliation (`reconcile.ts`), in its own transaction. */
export async function markGoalRunDue(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
): Promise<void> {
  await client.query(
    `update goal_runs set next_tick_at = now()
      where workspace_id = $1 and id = $2 and status = any($3::text[])
        and (next_tick_at is null or next_tick_at > now())`,
    [workspaceId, goalRunId, [...ADVANCED_GOAL_RUN_STATUSES]],
  );
}

async function goalRunOfStep(
  client: PoolClient,
  workspaceId: string,
  stepRunId: string,
): Promise<string | null> {
  const result = await client.query<{ goal_run_id: string }>(
    'select goal_run_id from step_runs where workspace_id = $1 and id = $2',
    [workspaceId, stepRunId],
  );
  return result.rows[0]?.goal_run_id ?? null;
}

/** Registers the wake consumer — see the module doc comment. Returns the unsubscribe. */
export function registerGoalWakeConsumer(
  source: GoalWakeEventSource,
  pool: PoolLike,
  onError: (error: unknown) => void = () => {},
): () => void {
  const wake = async (
    workspaceId: string,
    findGoalRun: (client: PoolClient) => Promise<string | null>,
  ): Promise<void> => {
    try {
      await withWorkspace(
        pool,
        { workspaceId, principalId: SYSTEM_ACTOR_PLACEHOLDER },
        async (client) => {
          // An advance holds the row while it runs; wait for it (the wake then lands after it),
          // but not without bound — the reconcile scan covers a wake that gave up.
          await client.query("set local lock_timeout = '5s'");
          const goalRunId = await findGoalRun(client);
          if (goalRunId) await markGoalRunDue(client, workspaceId, goalRunId);
        },
        { skipRoleSwitch: true },
      );
    } catch (err) {
      onError(err);
    }
  };

  const offTask = source.subscribe('TaskUpdated', async (event) => {
    if (!FINISHED_TASK_STATUSES.has(event.status)) return;
    await wake(
      event.workspaceId,
      async (client) =>
        (await readTaskGoalStep(client, event.workspaceId, event.taskId))?.goalRunId ??
        // S11 GO9a: a planning Task's end settles its round.
        (await readTaskPlanningRound(client, event.workspaceId, event.taskId))?.goalRunId ??
        // S11 GO18: a reviewer Task's end settles its review.
        (await readTaskReview(client, event.workspaceId, event.taskId))?.goalRunId ??
        null,
    );
  });
  const offAction = source.subscribe('ActionRequestUpdated', async (event) => {
    if (IN_FLIGHT_ACTION_STATUS_SET.has(event.status)) return;
    await wake(event.workspaceId, async (client) => {
      const actionRequest = await getActionRequest(
        client,
        event.workspaceId,
        event.actionRequestId,
      );
      if (!actionRequest?.stepRunId) return null;
      return goalRunOfStep(client, event.workspaceId, actionRequest.stepRunId);
    });
  });
  return () => {
    offTask();
    offAction();
  };
}
