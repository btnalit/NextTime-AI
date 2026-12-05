import type { PoolLike } from '../../adapters/db/pool.js';
import type { DomainEvent } from '../../substrate/outbox/index.js';
import type { OutboxDeliveryMeta } from '../outbox/index.js';
import { readPlatformSettings } from '../platform/index.js';
import {
  type DueTrigger,
  type FireOptions,
  type TriggerFireDeps,
  fireDueTrigger,
  publishTriggerPushes,
  settleTriggerGoal,
} from './fire.js';
import { claimExpiredProposals, expireTriggerProposal } from './proposals.js';

/**
 * application/trigger/timer (C-006 TR3; docs/console-backend-followup-design-2026-12-03.md §5.8,
 * §5.14): what makes scheduled tasks (Triggers) run — all of it state in the database
 * (`triggers.next_run_at`), none of it in the process, so a restart or a second kernel loses or
 * doubles nothing.
 *
 *   1. {@link runTriggerTick} — the composition root's tick, every
 *      {@link DEFAULT_TRIGGER_TIMER_INTERVAL_MS}: nothing while the platform has scheduled tasks
 *      turned off; otherwise it reads the active Triggers due ({@link claimDueTriggers}) and runs
 *      each in its own transaction (`fire.ts`), pushing what changed once that commits. A run that
 *      throws rolls back whole — nothing of it happened — and is tried once more at once, in this
 *      tick: a fault that passes (a dropped connection, a serialization failure) does not cost
 *      the time. Throwing again, it is recorded failed `internal_error` in a transaction of its own
 *      that attempts nothing (`FireOptions.failure`): its Trigger
 *      moves on to its next time and counts it among its failures in a row, so one that throws at
 *      every time is paused at its limit rather than first in every batch, every tick.
 *      Before them, whether or not scheduled tasks are on, the proposals past their time expire
 *      (TR3c, `proposals.ts`), each in its own transaction, pushed the same way.
 *   2. {@link registerTriggerGoalConsumer} — the `GoalRunUpdated` consumer: a Trigger's goal that
 *      ended is read back onto its Trigger (`settleTriggerGoal`: its failures in a row, the
 *      platform's pause at the limit) and its run pushed with the goal's end. Read from the rows,
 *      so a redelivered event changes nothing twice; a throw redelivers it.
 *
 * The read of due Triggers is a raw cross-workspace statement on a pooled connection with no
 * workspace context, the posture of the goal advancer's claim (`application/goal/advancer.ts`): it
 * reads across workspaces and writes nothing. It takes no lock and no lease — the run's own
 * transaction locks its Trigger (`skip locked`) and finds it still due, so two ticks at once (or
 * two kernels) run a time once (I-T6; `trigger_runs_one_per_time` too).
 */

/** How often the composition root runs {@link runTriggerTick}: a run starts at most this late. */
export const DEFAULT_TRIGGER_TIMER_INTERVAL_MS = 15 * 1000;
/** Triggers run per tick; the rest are due at the next one. */
export const DEFAULT_TRIGGER_FIRE_BATCH = 20;

/** Reads up to `limit` active Triggers due, the earliest first. */
export async function claimDueTriggers(
  pool: PoolLike,
  options: { readonly limit?: number } = {},
): Promise<readonly DueTrigger[]> {
  const client = await pool.connect();
  try {
    if (!(await readPlatformSettings(client)).settings.triggersEnabled) return [];
    const result = await client.query<{ workspace_id: string; id: string; created_by: string }>(
      `select workspace_id, id, created_by from triggers
        where status = 'active' and next_run_at <= now()
        order by next_run_at, id
        limit $1`,
      [options.limit ?? DEFAULT_TRIGGER_FIRE_BATCH],
    );
    return result.rows.map((row) => ({
      workspaceId: row.workspace_id,
      triggerId: row.id,
      createdBy: row.created_by,
    }));
  } finally {
    client.release();
  }
}

export interface TriggerTickOptions extends Pick<FireOptions, 'now'> {
  readonly limit?: number;
  /** One Trigger's run threw (each go: the run, its one retry, recording it failed) — the others
   *  in the batch still run. */
  readonly onError?: (error: unknown, target: DueTrigger) => void;
}

/** One go at a due Trigger: `false` when it threw (reported to `onError`). */
async function fireReported(
  deps: TriggerFireDeps,
  target: DueTrigger,
  fire: FireOptions,
  options: TriggerTickOptions,
): Promise<boolean> {
  try {
    publishTriggerPushes(await fireDueTrigger(deps, target, fire));
    return true;
  } catch (err) {
    options.onError?.(err, target);
    return false;
  }
}

/** TR3c: expires the proposals past their time — up to a batch a tick; a throw is reported and
 *  the proposal found again at the next tick. */
async function expireProposals(deps: TriggerFireDeps, options: TriggerTickOptions): Promise<void> {
  const expired = await claimExpiredProposals(deps.pool, {
    limit: options.limit ?? DEFAULT_TRIGGER_FIRE_BATCH,
  });
  for (const target of expired) {
    try {
      publishTriggerPushes(await expireTriggerProposal(deps.pool, target));
    } catch (err) {
      options.onError?.(err, target);
    }
  }
}

/** Runs the Triggers due, one after another, once the proposals past their time have expired.
 *  Returns how many were read due. */
export async function runTriggerTick(
  deps: TriggerFireDeps,
  options: TriggerTickOptions = {},
): Promise<number> {
  await expireProposals(deps, options);
  const due = await claimDueTriggers(deps.pool, options);
  const at = options.now ? { now: options.now } : {};
  for (const target of due) {
    if (await fireReported(deps, target, at, options)) continue;
    if (await fireReported(deps, target, at, options)) continue;
    await fireReported(deps, target, { ...at, failure: 'internal_error' }, options);
  }
  return due.length;
}

type GoalRunUpdatedEvent = Extract<DomainEvent, { type: 'GoalRunUpdated' }>;

export interface TriggerGoalSource {
  subscribe(
    eventType: 'GoalRunUpdated',
    consumer: (event: GoalRunUpdatedEvent, meta: OutboxDeliveryMeta) => Promise<void> | void,
  ): () => void;
}

const GOAL_ENDS: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled']);

/** Registers the `GoalRunUpdated` consumer — see the module comment. Returns an unsubscribe. */
export function registerTriggerGoalConsumer(
  dispatcher: TriggerGoalSource,
  pool: PoolLike,
): () => void {
  return dispatcher.subscribe('GoalRunUpdated', async (event) => {
    if (!GOAL_ENDS.has(event.status)) return;
    publishTriggerPushes(await settleTriggerGoal(pool, event.workspaceId, event.goalRunId));
  });
}
