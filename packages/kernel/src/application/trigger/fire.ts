import { randomUUID } from 'node:crypto';
import {
  type GoalFromProcedure,
  type GoalRunStatus,
  type TriggerPauseReason,
  type TriggerRunCause,
  type TriggerRunFailure,
  type TriggerRunSkipReason,
  type TriggerRunWire,
  type TriggerSchedule,
  type TriggerWire,
  roleSatisfiesMinRole,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PoolLike, withWorkspace } from '../../adapters/db/pool.js';
import { shownAuditReason } from '../../governance/approval/index.js';
import { sumTodayCostUsd } from '../../governance/llm-usage/index.js';
import {
  RedactedTextSubmittedError,
  TextCarriesCredentialsError,
} from '../../governance/redaction/index.js';
import {
  type ActingContext,
  runWithActingContext,
  writeAudit,
} from '../../substrate/audit/index.js';
import { enqueue } from '../../substrate/outbox/index.js';
import { publishPrincipalPushEvent } from '../chat/index.js';
import { hasActiveSealHold } from '../eval-seal/index.js';
import {
  GoalPlanValidationError,
  GoalRunInputError,
  confirmGoalRun,
  createGoalRun,
  getGoalRun,
} from '../goal/index.js';
import { readPlatformSettings } from '../platform/index.js';
import { requesterStartAuthority, resolveQuotas } from '../task/index.js';
import { getPublishedProcedure } from '../worker/index.js';
import { TriggerError, triggerNotFound } from './errors.js';
import { type ReadOnlyWorkerRef, isReadOnlyWorkerNow, promptPlan } from './read-only-worker.js';
import { nextRunTimes } from './schedule.js';
import {
  type TriggerActor,
  assertCreator,
  assertTriggersEnabled,
  illegal,
  lockVisible,
  platformSettings,
} from './service.js';
import {
  type TriggerRevisionRow,
  type TriggerRow,
  lockTrigger,
  lockTriggerForRun,
  readRevision,
  readTrigger,
} from './store.js';
import { readTriggerRunWire, toWireTrigger } from './views.js';

/**
 * application/trigger/fire (C-006 TR3; docs/console-backend-followup-design-2026-12-03.md §5.7,
 * §5.8, §5.14): what one run of a scheduled task (Trigger) does — a scheduled run when it comes due
 * (`timer.ts` finds them), a run by hand (`run_trigger_now`), and what the end of a run's goal
 * changes on its Trigger. The one place a Trigger acts for its creator, and so the one file of the
 * module that opens an acting context (`acting-context.ts`): the GoalRun a run starts, the
 * confirmation the Trigger stands for (I-T4) and the platform's own pause of a Trigger are written
 * `acting_through = 'trigger'`, each row's payload naming the Trigger and the run (`fromTrigger`,
 * I-T9). Its steps are the goal's, started by the goal advancer as any goal's are; the goal names
 * the Trigger and the run (goal/0022).
 *
 * **A scheduled run** ({@link fireDueTrigger}) is one transaction in the creator's workspace
 * context: the Trigger locked (`skip locked`: one going already, or a person's change, is left to
 * the next tick) and found still active and due; the times it came due since — the earliest
 * `next_run_at` up to now — worked out from the revision in force; every one but the latest
 * recorded `missed` (I-T7: no batch of catch-up runs; at most {@link MAX_MISSED_RECORDED} rows,
 * the count in the audit), and the latest run, as `catch_up` when it is late (other times missed,
 * or more than {@link CATCH_UP_GRACE_MS} past it) — otherwise `schedule`. The run goes through the
 * checks of §5.8 in order ({@link attemptRun}): its creator still eligible (enabled, a role that
 * starts Workers, builder or above for a `procedure` action), the pinned Procedure version still
 * published — for a `prompt` action (TR3b), the pinned Worker still one of the workspace's
 * read-only Workers (`read-only-worker.ts`) — the previous run's goal ended (I-T5), the workspace's daily cost cap set (I-T8) and
 * not spent today, the creator's agents not paused by an evaluation seal. The first that does not
 * pass records the run skipped with its reason; past them all the GoalRun is created and confirmed
 * at once, the Trigger's revision standing for the confirmation (I-T4) — refused (the plan no
 * longer passes its checks) it is recorded failed `plan_refused`, or `operation_changed` when an
 * Operation it calls is now published in another definition than the Procedure's version was
 * published with (GO19b-3, I-G13: what the creator confirmed is that definition, so no run starts until
 * they make the Trigger run a new version), anything else failed `internal_error`, and none of them
 * leaves a goal behind (a savepoint). Then `next_run_at` moves to the
 * first time after now — none left: the Trigger has ended. One transaction for it all is I-T6 with
 * nothing else: the run is written once with its outcome, `trigger_runs_one_per_time` holds a time
 * to one run, and a run the transaction did not commit never happened.
 *
 * **Failures in a row** are read from the runs, never counted up ({@link failureStreak}): newest
 * first over the scheduled runs under the revision in force that started or failed to (a skip
 * neither counts nor breaks it; a run by hand is not one), a failed start and a goal that ended
 * `failed` each count, a goal still going is passed over, and any other end stops the count. So a
 * run redelivered or read twice counts once, and resuming a Trigger does not clear it: a resumed
 * Trigger whose next run fails again is paused again. A change does: the runs of an earlier
 * revision say nothing of the one its creator made since (`update_trigger` sets the count back to
 * 0). At the Trigger's `pauseAfterFailures` a scheduled run that failed to
 * start, or the end of a scheduled run's goal that failed ({@link settleTriggerGoal}), pauses it
 * `consecutive_failures`; a run skipped because its creator lost the right to run it pauses it
 * `owner_authority_lost`, and one whose Procedure version is no longer published (or whose pinned
 * read-only Worker no longer is one) `procedure_unpublished` — both would be skipped at every time
 * after. A platform pause names no
 * one (`paused_by` null): its creator resumes it.
 *
 * **Notifications** (linkage 0005) are the creator's, through a `TriggerUpdated` domain event
 * (`application/linkage/trigger-consumer.ts`): the platform paused it, a scheduled run failed to
 * start, or one was skipped — the first of a row of skips for one reason only, so a long goal
 * skipped past at every time is one notification. A missed time is none (its catch-up run tells),
 * and a run by hand is none (I-NT5: the person's own act, answered in the call).
 *
 * **A run that threw** rolled back whole — nothing of it happened — and its Trigger is still due:
 * left at that, it would throw again at every tick, first in every batch. The timer records it
 * failed instead ({@link FireOptions.failure}: the same run, in a transaction of its own, that
 * attempts nothing — `timer.ts`), so it moves on to its next time and counts toward its failures in
 * a row like any failed start.
 *
 * **A run by hand** ({@link runTriggerNow}) goes through the same checks inside the person's call
 * — the call's own audit row stays theirs, the goal's rows are the Trigger's — on an active
 * Trigger or a paused one no owner holds. It changes neither the Trigger's status, nor its next
 * time, nor its failures in a row.
 */

/** How late a scheduled run may start and still be `schedule`, not `catch_up`: a few timer ticks
 *  and a busy database, not a kernel that was down across it. */
export const CATCH_UP_GRACE_MS = 5 * 60 * 1000;
/** The most `missed` rows one run records; the audit row has the whole count. */
export const MAX_MISSED_RECORDED = 100;
/** The most times worked out from `next_run_at` before the latest due one is found by looking back
 *  a day from now instead (a long outage of a frequent schedule). */
const MAX_DUE_TIMES_WALKED = 5000;
const DAY_MS = 86_400_000;
/** How many of the newest runs {@link failureStreak} reads: past `pauseAfterFailures`' largest (10)
 *  and the one goal that may still be going. */
const STREAK_RUNS_READ = 20;
const TERMINAL_GOAL_STATUSES: ReadonlySet<GoalRunStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

export interface TriggerFireDeps {
  readonly pool: PoolLike;
  /** The models a step's WorkerSpec may set (`validatePlan`'s); unchecked when absent. */
  readonly modelCatalog?: () => Promise<ReadonlySet<string>>;
}

/** A Trigger the timer found due (`timer.ts`). */
export interface DueTrigger {
  readonly workspaceId: string;
  readonly triggerId: string;
  readonly createdBy: string;
}

/** What a committed change to a Trigger is pushed as (to its creator, after the commit). */
export interface TriggerPushes {
  readonly createdBy: string;
  /** The Trigger after the change; `null`: it did not change. */
  readonly trigger: TriggerWire | null;
  /** The run recorded or whose goal ended; `null`: none. */
  readonly run: TriggerRunWire | null;
}

/** Pushes `trigger.run` and `trigger.updated` to the creator — called once the change committed. */
export function publishTriggerPushes(pushes: TriggerPushes | null): void {
  if (pushes === null) return;
  if (pushes.run !== null) {
    publishPrincipalPushEvent(pushes.createdBy, { type: 'trigger.run', run: pushes.run });
  }
  if (pushes.trigger !== null) {
    publishPrincipalPushEvent(pushes.createdBy, {
      type: 'trigger.updated',
      trigger: pushes.trigger,
    });
  }
}

function actingFor(triggerId: string, triggerRunId: string): ActingContext {
  return { actingThrough: 'trigger', fromTrigger: { triggerId, triggerRunId } };
}

async function transactionNow(client: PoolClient): Promise<Date> {
  const result = await client.query<{ now: Date }>('select now() as now');
  const now = result.rows[0]?.now;
  if (!now) throw new Error('fire: select now() returned no row');
  return now;
}

// -------------------------------------------------------------------------------------------
// When
// -------------------------------------------------------------------------------------------

interface DueTimes {
  /** The latest time due — the one that runs. */
  readonly at: Date;
  /** The earlier times due, latest last, at most {@link MAX_MISSED_RECORDED}. */
  readonly missed: readonly Date[];
  /** How many earlier times were due — at least this many when `missedCountAtLeast`. */
  readonly missedTotal: number;
  readonly missedCountAtLeast: boolean;
  /** The first time after `now`; `null`: none left. */
  readonly next: Date | null;
}

/** The times `schedule` came due from `first` (its stored `next_run_at`, due) up to `now`. */
export function dueTimes(schedule: TriggerSchedule, first: Date, now: Date): DueTimes {
  const nowMs = now.getTime();
  const due: Date[] = [first];
  let next: Date | null = null;
  let walking = true;
  while (walking && due.length < MAX_DUE_TIMES_WALKED) {
    const batch = nextRunTimes(
      schedule,
      due[due.length - 1] as Date,
      Math.min(500, MAX_DUE_TIMES_WALKED - due.length),
    );
    if (batch.length === 0) break;
    for (const time of batch) {
      if (time.getTime() > nowMs) {
        next = time;
        walking = false;
        break;
      }
      due.push(time);
    }
  }
  let missedCountAtLeast = false;
  if (walking && due.length >= MAX_DUE_TIMES_WALKED) {
    // A long outage of a frequent schedule: its latest due time is within the last day (one that
    // fires less often than daily never walks this far), and the times between are not counted.
    const last = due[due.length - 1] as Date;
    const from = new Date(Math.max(nowMs - DAY_MS, last.getTime()));
    for (const time of nextRunTimes(schedule, from, 2000)) {
      if (time.getTime() > nowMs) break;
      due.push(time);
    }
    next = nextRunTimes(schedule, now, 1)[0] ?? null;
    missedCountAtLeast = from.getTime() > last.getTime();
  }
  const earlier = due.slice(0, -1);
  return {
    at: due[due.length - 1] as Date,
    missed: earlier.slice(-MAX_MISSED_RECORDED),
    missedTotal: earlier.length,
    missedCountAtLeast,
    next,
  };
}

// -------------------------------------------------------------------------------------------
// The checks (§5.8) and the goal
// -------------------------------------------------------------------------------------------

type Attempt =
  | { readonly outcome: 'started'; readonly goalRunId: string }
  | { readonly outcome: 'skipped'; readonly skipReason: TriggerRunSkipReason }
  | { readonly outcome: 'failed'; readonly failure: TriggerRunFailure };

const skipped = (skipReason: TriggerRunSkipReason): Attempt => ({ outcome: 'skipped', skipReason });

/** Refused for what the plan is now, not for a fault of the platform's: `plan_refused`, or
 *  `operation_changed` when an action it takes is not the one the Procedure was published with,
 *  whatever else is wrong with it. `null`: not a refusal of the plan. */
function planRefusal(err: unknown): TriggerRunFailure | null {
  if (err instanceof GoalPlanValidationError) {
    return err.changedOperations.length > 0 ? 'operation_changed' : 'plan_refused';
  }
  return err instanceof GoalRunInputError ||
    err instanceof TextCarriesCredentialsError ||
    err instanceof RedactedTextSubmittedError
    ? 'plan_refused'
    : null;
}

/** A live goal this Trigger started — the previous run still going (I-T5). */
async function goalStillGoing(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
): Promise<boolean> {
  const result = await client.query(
    `select 1 from goal_runs
      where workspace_id = $1 and trigger_id = $2
        and status not in ('completed', 'failed', 'cancelled')
      limit 1`,
    [workspaceId, triggerId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * The checks of §5.8 in order, then the goal — inside the run's acting context, so every row the
 * goal writes is the Trigger's. A check that does not pass is the run's skip reason.
 */
async function attemptRun(
  client: PoolClient,
  workspaceId: string,
  trigger: TriggerRow,
  revision: TriggerRevisionRow,
  triggerRunId: string,
  deps: Pick<TriggerFireDeps, 'modelCatalog'>,
): Promise<Attempt> {
  const creator = trigger.createdBy;
  const authority = await requesterStartAuthority(client, workspaceId, creator);
  if ('refusal' in authority) return skipped('owner_ineligible');
  const { action } = revision;
  // What the goal is made from: the pinned Procedure version, or — a `prompt` action (TR3b) — the
  // pinned read-only Worker handed the sentence (`promptPlan`). Either one not there to run any
  // more is `target_unpublished`, and the Trigger is paused (`procedure_unpublished`).
  let made: { readonly fromProcedure: GoalFromProcedure } | { readonly plan: unknown };
  if (action.kind === 'prompt') {
    // A member or above makes one (`requesterStartAuthority` above: a role that starts Workers).
    const worker: ReadOnlyWorkerRef | null =
      action.workerDefinitionId !== null && action.workerVersion !== null
        ? { definitionId: action.workerDefinitionId, version: action.workerVersion }
        : null;
    if (worker === null || !(await isReadOnlyWorkerNow(client, workspaceId, creator, worker))) {
      return skipped('target_unpublished');
    }
    made = { plan: promptPlan(action.text, worker) };
  } else {
    if (!roleSatisfiesMinRole(authority.role, 'builder')) return skipped('owner_ineligible');
    const published = await getPublishedProcedure(client, workspaceId, {
      procedureId: action.procedureId,
      version: action.version,
    });
    if (!published) return skipped('target_unpublished');
    made = {
      fromProcedure: {
        procedureId: action.procedureId,
        version: action.version,
        // Stored as given, once checked as plain JSON (`GoalFromProcedureSchema`).
        ...(action.parameters !== null
          ? { parameters: { ...action.parameters } as GoalFromProcedure['parameters'] }
          : {}),
      },
    };
  }
  if (await goalStillGoing(client, workspaceId, trigger.id)) return skipped('overlap');
  const quotas = await resolveQuotas(client, workspaceId);
  if (quotas.dailyCostBudgetUsd === null) return skipped('daily_cap_unset');
  if ((await sumTodayCostUsd(client, workspaceId)) >= quotas.dailyCostBudgetUsd) {
    return skipped('budget');
  }
  if (await hasActiveSealHold(client, workspaceId, creator)) return skipped('agents_paused');

  const catalog = deps.modelCatalog ? { modelCatalog: deps.modelCatalog } : {};
  await client.query('SAVEPOINT trigger_run_goal');
  try {
    const created = await createGoalRun(client, workspaceId, {
      requesterId: creator,
      proposedBy: creator,
      statement: revision.name,
      ...made,
      budget: revision.budget,
      fromTrigger: { triggerId: trigger.id, triggerRunId, readOnly: revision.readOnly },
      ...catalog,
    });
    // I-T4: the revision in force is the creator's standing confirmation of exactly this.
    await confirmGoalRun(client, workspaceId, {
      goalRunId: created.goalRunId,
      revision: 1,
      confirmedBy: creator,
      ...catalog,
    });
    await client.query('RELEASE SAVEPOINT trigger_run_goal');
    return { outcome: 'started', goalRunId: created.goalRunId };
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT trigger_run_goal');
    const failure = planRefusal(err);
    if (failure !== null) return { outcome: 'failed', failure };
    console.warn(
      JSON.stringify({
        event: 'trigger.run_internal_error',
        workspaceId,
        triggerId: trigger.id,
        triggerRunId,
        error: err instanceof Error ? err.name : typeof err,
        reason: shownAuditReason(err instanceof Error ? err.message : String(err)),
      }),
    );
    return { outcome: 'failed', failure: 'internal_error' };
  }
}

async function insertRun(
  client: PoolClient,
  workspaceId: string,
  run: {
    readonly id: string;
    readonly triggerId: string;
    readonly revision: number;
    readonly cause: TriggerRunCause;
    readonly scheduledFor: Date;
    readonly attempt: Attempt;
  },
): Promise<void> {
  const { attempt } = run;
  await client.query(
    `insert into trigger_runs (
       workspace_id, id, trigger_id, revision, cause, scheduled_for, outcome, skip_reason, failure,
       goal_run_id
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      workspaceId,
      run.id,
      run.triggerId,
      run.revision,
      run.cause,
      run.scheduledFor,
      attempt.outcome,
      attempt.outcome === 'skipped' ? attempt.skipReason : null,
      attempt.outcome === 'failed' ? attempt.failure : null,
      attempt.outcome === 'started' ? attempt.goalRunId : null,
    ],
  );
}

// -------------------------------------------------------------------------------------------
// Failures in a row, and the platform's pause
// -------------------------------------------------------------------------------------------

/** The Trigger's failures in a row under `revision` (the one in force) — see the module comment. */
export async function failureStreak(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
  revision: number,
): Promise<number> {
  const result = await client.query<{ outcome: string; goal_status: GoalRunStatus | null }>(
    `select tr.outcome, g.status as goal_status
       from trigger_runs tr
       left join goal_runs g on g.workspace_id = tr.workspace_id and g.id = tr.goal_run_id
      where tr.workspace_id = $1 and tr.trigger_id = $2 and tr.revision = $3
        and tr.cause <> 'manual' and tr.outcome <> 'skipped'
      order by tr.scheduled_for desc, tr.id desc
      limit $4`,
    [workspaceId, triggerId, revision, STREAK_RUNS_READ],
  );
  let streak = 0;
  for (const run of result.rows) {
    if (run.outcome === 'failed' || run.goal_status === 'failed') {
      streak += 1;
      continue;
    }
    if (run.goal_status !== null && !TERMINAL_GOAL_STATUSES.has(run.goal_status)) continue;
    break;
  }
  return streak;
}

const PAUSE_FOR_SKIP: Partial<Record<TriggerRunSkipReason, TriggerPauseReason>> = {
  owner_ineligible: 'owner_authority_lost',
  target_unpublished: 'procedure_unpublished',
};

/** The platform pauses an active Trigger (`paused_by` null) — inside the run's acting context. */
async function autoPause(
  client: PoolClient,
  workspaceId: string,
  trigger: TriggerRow,
  pauseReason: TriggerPauseReason,
  streak: number,
  triggerRunId: string,
): Promise<void> {
  await client.query(
    `update triggers
        set status = 'paused', pause_reason = $3, next_run_at = null,
            consecutive_failures = $4, updated_at = now()
      where workspace_id = $1 and id = $2`,
    [workspaceId, trigger.id, pauseReason, streak],
  );
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: trigger.createdBy,
    action: 'trigger.auto_pause',
    resourceType: 'trigger',
    resourceId: trigger.id,
    payload: {
      resultingStatus: 'paused',
      pauseReason,
      consecutiveFailures: streak,
      triggerRunId,
    },
  });
  await enqueue(client, {
    type: 'TriggerUpdated',
    workspaceId,
    triggerId: trigger.id,
    triggerRunId,
    notice: 'auto_paused',
    pauseReason,
  });
}

/** Whether a scheduled run skipped for `reason` starts a row of such skips: the scheduled run
 *  before it (a missed time aside) was not skipped for the same reason. */
async function startsRowOfSkips(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
  reason: TriggerRunSkipReason,
): Promise<boolean> {
  const result = await client.query<{ skip_reason: TriggerRunSkipReason | null }>(
    `select skip_reason from trigger_runs
      where workspace_id = $1 and trigger_id = $2 and cause <> 'manual'
        and skip_reason is distinct from 'missed'
      order by scheduled_for desc, id desc
      limit 1`,
    [workspaceId, triggerId],
  );
  return result.rows[0]?.skip_reason !== reason;
}

/** The latest scheduled run recorded (a missed time included; a run by hand is not one). */
async function lastScheduledRun(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
): Promise<{ readonly id: string; readonly scheduledFor: Date } | null> {
  const result = await client.query<{ id: string; scheduled_for: Date }>(
    `select id, scheduled_for from trigger_runs
      where workspace_id = $1 and trigger_id = $2 and cause <> 'manual'
      order by scheduled_for desc, id desc
      limit 1`,
    [workspaceId, triggerId],
  );
  const row = result.rows[0];
  return row ? { id: row.id, scheduledFor: row.scheduled_for } : null;
}

/** An active Trigger with no time left has ended — inside the run's acting context. */
async function endTrigger(
  client: PoolClient,
  workspaceId: string,
  trigger: TriggerRow,
  streak: number,
  triggerRunId: string,
): Promise<void> {
  await client.query(
    `update triggers
        set status = 'ended', next_run_at = null, ended_at = now(),
            consecutive_failures = $3, updated_at = now()
      where workspace_id = $1 and id = $2`,
    [workspaceId, trigger.id, streak],
  );
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: trigger.createdBy,
    action: 'trigger.end',
    resourceType: 'trigger',
    resourceId: trigger.id,
    payload: { resultingStatus: 'ended', triggerRunId },
  });
}

// -------------------------------------------------------------------------------------------
// A scheduled run
// -------------------------------------------------------------------------------------------

export interface FireOptions {
  /** The instant the run is made at (tests pass one); the transaction's `now()` when absent. */
  readonly now?: Date;
  /** Record the run failed with this, attempting nothing: the timer's record of a run that threw
   *  (`timer.ts`; the module comment). */
  readonly failure?: Extract<TriggerRunFailure, 'internal_error'>;
}

/** One scheduled run of `target` — see the module comment. `null`: it was not due any more (or
 *  another transaction holds it). */
export async function fireDueTrigger(
  deps: TriggerFireDeps,
  target: DueTrigger,
  options: FireOptions = {},
): Promise<TriggerPushes | null> {
  const { workspaceId, triggerId } = target;
  return withWorkspace(
    deps.pool,
    { workspaceId, principalId: target.createdBy },
    async (client) => {
      const trigger = await lockTriggerForRun(client, workspaceId, triggerId);
      if (!trigger || trigger.status !== 'active' || trigger.nextRunAt === null) return null;
      const now = options.now ?? (await transactionNow(client));
      if (trigger.nextRunAt.getTime() > now.getTime()) return null;
      if (!(await readPlatformSettings(client)).settings.triggersEnabled) return null;
      const inForce = trigger.revision;
      const revision =
        inForce === null ? null : await readRevision(client, workspaceId, trigger.id, inForce);
      if (!revision) throw new Error(`fireDueTrigger: ${trigger.id} has no revision in force`);

      // A time already recorded never runs again (I-T6) — and never wedges the Trigger on
      // `trigger_runs_one_per_time`, which would refuse that run at every tick after: a database
      // clock gone back across a resume can put `next_run_at` on one. From the first time after
      // it instead; that one not due yet, the Trigger only moves on to it (none left: its one time
      // ran, and it has ended).
      let first = trigger.nextRunAt;
      const last = await lastScheduledRun(client, workspaceId, trigger.id);
      if (last !== null && first.getTime() <= last.scheduledFor.getTime()) {
        const after = nextRunTimes(revision.schedule, last.scheduledFor, 1)[0] ?? null;
        if (after === null || after.getTime() > now.getTime()) {
          await runWithActingContext(actingFor(trigger.id, last.id), async () => {
            if (after === null) {
              await endTrigger(client, workspaceId, trigger, trigger.consecutiveFailures, last.id);
            } else {
              await client.query(
                `update triggers set next_run_at = $3, updated_at = now()
                  where workspace_id = $1 and id = $2`,
                [workspaceId, trigger.id, after],
              );
            }
          });
          const moved = await lockTrigger(client, workspaceId, trigger.id);
          if (!moved) throw new Error(`fireDueTrigger: ${trigger.id} is gone`);
          return {
            createdBy: trigger.createdBy,
            trigger: await toWireTrigger(client, workspaceId, moved),
            run: null,
          };
        }
        first = after;
      }

      const due = dueTimes(revision.schedule, first, now);
      const cause: TriggerRunCause =
        due.missedTotal > 0 || now.getTime() - due.at.getTime() > CATCH_UP_GRACE_MS
          ? 'catch_up'
          : 'schedule';
      const runId = randomUUID();

      const pushes = await runWithActingContext(actingFor(trigger.id, runId), async () => {
        for (const time of due.missed) {
          await insertRun(client, workspaceId, {
            id: randomUUID(),
            triggerId: trigger.id,
            revision: revision.revision,
            cause: 'schedule',
            scheduledFor: time,
            attempt: skipped('missed'),
          });
        }
        if (due.missedTotal > 0) {
          await writeAudit(client, {
            workspaceId,
            actorPrincipalId: trigger.createdBy,
            action: 'trigger.missed',
            resourceType: 'trigger',
            resourceId: trigger.id,
            payload: {
              missed: due.missedTotal,
              ...(due.missedCountAtLeast ? { missedAtLeast: true } : {}),
              recorded: due.missed.length,
              firstMissedAt: due.missed[0]?.toISOString() ?? null,
              catchUpAt: due.at.toISOString(),
            },
          });
        }
        const attempt: Attempt =
          options.failure !== undefined
            ? { outcome: 'failed', failure: options.failure }
            : await attemptRun(client, workspaceId, trigger, revision, runId, deps);
        const notifySkip =
          attempt.outcome === 'skipped' &&
          (await startsRowOfSkips(client, workspaceId, trigger.id, attempt.skipReason));
        await insertRun(client, workspaceId, {
          id: runId,
          triggerId: trigger.id,
          revision: revision.revision,
          cause,
          scheduledFor: due.at,
          attempt,
        });

        const streak = await failureStreak(client, workspaceId, trigger.id, revision.revision);
        const pauseReason =
          attempt.outcome === 'skipped'
            ? PAUSE_FOR_SKIP[attempt.skipReason]
            : attempt.outcome === 'failed' && streak >= revision.pauseAfterFailures
              ? 'consecutive_failures'
              : undefined;
        if (pauseReason !== undefined) {
          await autoPause(client, workspaceId, trigger, pauseReason, streak, runId);
        } else if (due.next === null) {
          await endTrigger(client, workspaceId, trigger, streak, runId);
        } else {
          await client.query(
            `update triggers
                set next_run_at = $3, consecutive_failures = $4, updated_at = now()
              where workspace_id = $1 and id = $2`,
            [workspaceId, trigger.id, due.next, streak],
          );
        }
        if (pauseReason === undefined && (attempt.outcome === 'failed' || notifySkip)) {
          await enqueue(client, {
            type: 'TriggerUpdated',
            workspaceId,
            triggerId: trigger.id,
            triggerRunId: runId,
            notice: attempt.outcome === 'failed' ? 'run_failed' : 'run_skipped',
          });
        }
        const after = await lockTrigger(client, workspaceId, trigger.id);
        if (!after) throw new Error(`fireDueTrigger: ${trigger.id} is gone`);
        return {
          createdBy: trigger.createdBy,
          trigger: await toWireTrigger(client, workspaceId, after),
          run: await readTriggerRunWire(client, workspaceId, runId),
        };
      });
      return pushes;
    },
  );
}

// -------------------------------------------------------------------------------------------
// run_trigger_now
// -------------------------------------------------------------------------------------------

export interface RunTriggerNowInput {
  readonly actor: TriggerActor;
  readonly triggerId: string;
  readonly modelCatalog?: () => Promise<ReadonlySet<string>>;
}

/** A run by hand of the caller's own Trigger, in their call's transaction — see the module
 *  comment. Answers the run recorded. */
export async function runTriggerNow(
  client: PoolClient,
  workspaceId: string,
  input: RunTriggerNowInput,
): Promise<TriggerRunWire> {
  const { actor } = input;
  const trigger = await lockVisible(client, workspaceId, actor, input.triggerId);
  assertCreator(actor, trigger, 'runs');
  if (trigger.status !== 'active' && trigger.status !== 'paused') throw illegal(trigger, 'run');
  if (trigger.pausedByAuthority === 'owner') {
    throw new TriggerError(
      'illegal_transition',
      `a workspace owner holds scheduled task ${trigger.id}; it can be run once an owner lifts the hold`,
    );
  }
  assertTriggersEnabled(await platformSettings(client));
  const inForce = trigger.revision;
  const revision =
    inForce === null ? null : await readRevision(client, workspaceId, trigger.id, inForce);
  if (!revision) throw new Error(`runTriggerNow: ${trigger.id} has no revision in force`);
  const now = await transactionNow(client);
  const runId = randomUUID();
  await runWithActingContext(actingFor(trigger.id, runId), async () => {
    const attempt = await attemptRun(client, workspaceId, trigger, revision, runId, {
      ...(input.modelCatalog ? { modelCatalog: input.modelCatalog } : {}),
    });
    await insertRun(client, workspaceId, {
      id: runId,
      triggerId: trigger.id,
      revision: revision.revision,
      cause: 'manual',
      scheduledFor: now,
      attempt,
    });
  });
  const run = await readTriggerRunWire(client, workspaceId, runId);
  if (!run) throw triggerNotFound(trigger.id);
  return run;
}

// -------------------------------------------------------------------------------------------
// A run's goal ended
// -------------------------------------------------------------------------------------------

/**
 * What the end of a Trigger's goal changes on it (`timer.ts`'s `GoalRunUpdated` consumer): the run
 * now reads with the goal's end, and — a scheduled run's goal — the Trigger's failures in a row
 * are read again, an active one paused `consecutive_failures` at its limit when this goal failed.
 * Read from the rows as they are, so an event delivered twice changes nothing the second time.
 * `null`: not a Trigger's goal, or not ended.
 */
export async function settleTriggerGoal(
  pool: PoolLike,
  workspaceId: string,
  goalRunId: string,
): Promise<TriggerPushes | null> {
  // `goal_runs` RLS is workspace-only: the goal's own id stands in for a principal to read it.
  const goal = await withWorkspace(pool, { workspaceId, principalId: goalRunId }, (client) =>
    getGoalRun(client, workspaceId, goalRunId),
  );
  if (!goal || goal.fromTrigger === null || !TERMINAL_GOAL_STATUSES.has(goal.status)) return null;
  const { triggerId, triggerRunId } = goal.fromTrigger;
  return withWorkspace(pool, { workspaceId, principalId: goal.onBehalfOf }, async (client) => {
    const trigger = await lockTrigger(client, workspaceId, triggerId);
    if (!trigger) return null;
    const run = await readTriggerRunWire(client, workspaceId, triggerRunId);
    if (!run) return null;
    const unchanged: TriggerPushes = { createdBy: trigger.createdBy, trigger: null, run };
    if (run.cause === 'manual') return unchanged;
    if (trigger.status !== 'active' && trigger.status !== 'paused') return unchanged;
    const revision =
      trigger.revision === null
        ? null
        : await readRevision(client, workspaceId, trigger.id, trigger.revision);
    if (!revision) return unchanged;
    const streak = await failureStreak(client, workspaceId, trigger.id, revision.revision);
    const limit = revision.pauseAfterFailures;
    if (goal.status === 'failed' && trigger.status === 'active' && streak >= limit) {
      await runWithActingContext(actingFor(trigger.id, triggerRunId), () =>
        autoPause(client, workspaceId, trigger, 'consecutive_failures', streak, triggerRunId),
      );
    } else if (streak !== trigger.consecutiveFailures) {
      await client.query(
        `update triggers set consecutive_failures = $3, updated_at = now()
          where workspace_id = $1 and id = $2`,
        [workspaceId, trigger.id, streak],
      );
    } else {
      return unchanged;
    }
    const after = await readTrigger(client, workspaceId, trigger.id);
    if (!after) return unchanged;
    return {
      createdBy: trigger.createdBy,
      trigger: await toWireTrigger(client, workspaceId, after),
      run,
    };
  });
}
