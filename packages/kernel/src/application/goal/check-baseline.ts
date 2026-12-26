import type { GateAbsence } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PoolLike, withWorkspace } from '../../adapters/db/pool.js';
import {
  type AcceptanceCheckDeps,
  DEFAULT_ACCEPTANCE_CHECK_BATCH,
  DEFAULT_ACCEPTANCE_CHECK_LEASE_MS,
  DEFAULT_ACCEPTANCE_CHECK_MAX_ATTEMPTS,
  acceptanceRetryDelayMs,
  unmetCode,
} from './acceptance-check.js';
import { FACT_NOT_OBSERVED } from './acceptance-checks.js';
import { markGoalRunDue } from './advancer.js';
import {
  type CheckBaselineRow,
  type CheckBaselineSettlement,
  FACT_NOT_ADMISSIBLE,
  claimCheckBaseline,
  deferCheckBaseline,
  lockCheckBaseline,
  settleCheckBaseline,
  supersedePendingCheckBaselines,
} from './check-baselines.js';
import { judgeFact, prepareFactCheck, readLinkFacts } from './fact-check.js';
import {
  callPlatformObservation,
  preparePlatformObservation,
  recordPlatformObservation,
} from './platform-observation.js';
import { lockGoalRun } from './service.js';

/**
 * application/goal/check-baseline (RS2-1, docs/pre-work-baseline-design-2026-12-23.md §4, goal/0029):
 * the platform's look, before the goal's work, at a check it will judge the goal by
 * (`check-baselines.ts` opens the takes). The look is the check, made as `acceptance-check.ts`
 * makes it, under the same caps and on the same timer; what differs is when it settles: an answer
 * settles it at once, whatever it shows. An acceptance check tries again when it is not met, for an
 * effect may show late; before the work there is no effect to wait for. Only a look without an
 * answer is tried again, and at the last try is `unavailable`.
 *
 * **An observation** settles `satisfied` or `unsatisfied` as the predicate comes out on what the
 * gate answered — `null` when it answered, as its published definition declares, that the target
 * has no such thing. A predicate that cannot be judged on the answer is `unsatisfied`, with
 * `predicate_undetermined`: what a goal is to create mostly reads so before it is there. Refused:
 * `unavailable`. The Observation is an Activity `goal_check_baseline` on the Gatekeeper's Source,
 * `purpose: 'check_baseline'` with the run, the check and the take — the only one goal/0029 settles
 * the take on.
 *
 * **A Fact** is judged strictly in both directions, for a Fact that may not prove the goal
 * achieved still says that the check held:
 *   - `satisfied` — one that may serve as evidence (`goal_fact_admissible`, whenever it was
 *     confirmed) satisfies it;
 *   - `unavailable` (`fact_not_admissible`) — none that may, but another current Fact of that Link
 *     does: asserted rather than observed, the requester's own Source's, or last confirmed by this
 *     goal. Read as "it was not so", the next collector's run would pass the check with nothing
 *     done;
 *   - `unsatisfied` — no current Fact of the Link satisfies it: there is none
 *     (`fact_not_observed`), or none does.
 * The graph is read as the requester sees it, and may lag behind the world: a change made before
 * the goal and collected after it started reads as this goal's. The row keeps when the Fact it
 * rests on was last confirmed; no age is refused (design §10 D7).
 *
 * **When.** Only while the run is `running`; a take left pending under a run that is not (by a
 * release that does not know them) is superseded without a call. The settle locks the GoalRun, then
 * the take, is fenced on both as the attempt found them, and sets the run due.
 */

const BASELINE_ACTIVITY_KIND = 'goal_check_baseline';

/** A due take, as the tick found it. */
export interface DueCheckBaseline {
  readonly workspaceId: string;
  readonly goalRunId: string;
  readonly baselineId: string;
  /** The run's requester — whom the look is for. */
  readonly requesterId: string;
  /** The run is not running: the take is superseded without a call. */
  readonly closed: boolean;
}

export type CheckBaselineOutcome =
  | 'satisfied'
  | 'unsatisfied'
  | 'unavailable'
  | 'superseded'
  | 'retry'
  /** Not claimed (another kernel has it, or it is no longer due), or the claim was lost. */
  | 'skipped';

/** Pending takes of running runs that are due and not leased, and pending takes of runs that are
 *  not running — oldest first. A read with no workspace context, like the advancer's claim. */
export async function listDueCheckBaselines(
  pool: PoolLike,
  limit = DEFAULT_ACCEPTANCE_CHECK_BATCH,
): Promise<readonly DueCheckBaseline[]> {
  const client = await pool.connect();
  try {
    const result = await client.query<{
      workspace_id: string;
      goal_run_id: string;
      id: string;
      on_behalf_of: string;
      closed: boolean;
    }>(
      `select b.workspace_id, b.goal_run_id, b.id, g.on_behalf_of,
              g.status <> 'running' as closed
         from goal_check_baselines b
         join goal_runs g on g.workspace_id = b.workspace_id and g.id = b.goal_run_id
        where b.status = 'pending'
          and (g.status <> 'running'
               or (b.next_attempt_at <= now()
                   and (b.lease_until is null or b.lease_until <= now())))
        order by b.next_attempt_at, b.goal_run_id, b.id
        limit $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      workspaceId: row.workspace_id,
      goalRunId: row.goal_run_id,
      baselineId: row.id,
      requesterId: row.on_behalf_of,
      closed: row.closed,
    }));
  } finally {
    client.release();
  }
}

/** Lists the due takes and runs each, one after another (`onError`: one take's failure — the others
 *  still run). Returns how many were looked at. The composition root (`index.ts`) runs it on the
 *  acceptance checks' timer, beside `runAbsenceBaselineTick`. */
export async function runCheckBaselineTick(
  deps: AcceptanceCheckDeps,
  options: {
    readonly limit?: number;
    readonly onError?: (error: unknown, due: DueCheckBaseline) => void;
  } = {},
): Promise<number> {
  const due = await listDueCheckBaselines(
    deps.pool,
    options.limit ?? deps.options?.limit ?? DEFAULT_ACCEPTANCE_CHECK_BATCH,
  );
  for (const baseline of due) {
    try {
      await runCheckBaseline(deps, baseline);
    } catch (err) {
      options.onError?.(err, baseline);
    }
  }
  return due.length;
}

/** What the attempt came to, before the locks; the settle decides the rest. */
type Attempt =
  | {
      readonly kind: 'observed';
      readonly data: unknown;
      readonly absent?: GateAbsence;
      readonly operationDigest: string;
      readonly credentialReview: Record<string, unknown>;
    }
  | { readonly kind: 'unavailable'; readonly code: string; readonly error?: string | null }
  | { readonly kind: 'no_answer'; readonly code: string; readonly error: string | null }
  /** The Facts are read and judged under the settle's locks. */
  | { readonly kind: 'fact' };

/** One take — see the module comment. */
export async function runCheckBaseline(
  deps: AcceptanceCheckDeps,
  due: DueCheckBaseline,
): Promise<CheckBaselineOutcome> {
  const context = { workspaceId: due.workspaceId, principalId: due.requesterId };
  if (due.closed) {
    return withWorkspace(deps.pool, context, async (client) => {
      const goal = await lockGoalRun(client, due.workspaceId, due.goalRunId);
      if (!goal || goal.status === 'running') return 'skipped';
      const superseded = await supersedePendingCheckBaselines(client, due.workspaceId, {
        goalRunId: due.goalRunId,
        actorPrincipalId: due.requesterId,
        reason: 'goal_not_running',
      });
      return superseded > 0 ? 'superseded' : 'skipped';
    });
  }
  const leaseMs = deps.options?.leaseMs ?? DEFAULT_ACCEPTANCE_CHECK_LEASE_MS;
  const claimed = await withWorkspace(deps.pool, context, (client) =>
    claimCheckBaseline(client, due.workspaceId, due.baselineId, leaseMs),
  );
  if (!claimed) return 'skipped';
  return settle(deps, due, claimed, await attempt(deps, due, claimed));
}

async function attempt(
  deps: AcceptanceCheckDeps,
  due: DueCheckBaseline,
  claimed: CheckBaselineRow,
): Promise<Attempt> {
  if (claimed.attempts > (deps.options?.maxAttempts ?? DEFAULT_ACCEPTANCE_CHECK_MAX_ATTEMPTS)) {
    // Earlier attempts lost their lease without settling (a kernel died mid-call): none is left.
    return { kind: 'no_answer', code: 'attempts_exhausted', error: null };
  }
  if (claimed.body.kind === 'fact_predicate') return { kind: 'fact' };
  const call = claimed.body.check;
  const prepared = await withWorkspace(
    deps.pool,
    { workspaceId: due.workspaceId, principalId: due.requesterId },
    (client) => preparePlatformObservation(client, due.workspaceId, due.requesterId, call),
  );
  if (prepared.kind === 'refused') return { kind: 'unavailable', code: prepared.code };
  const answer = await callPlatformObservation(
    deps.gatekeeperClient,
    due.requesterId,
    call,
    prepared,
  );
  if (answer.kind !== 'data') {
    return {
      kind: answer.kind === 'refused' ? 'unavailable' : 'no_answer',
      code: answer.code,
      error: answer.error,
    };
  }
  return {
    kind: 'observed',
    data: answer.data,
    ...(answer.absent ? { absent: answer.absent } : {}),
    operationDigest: prepared.operationDigest,
    credentialReview: prepared.credentialReview,
  };
}

async function settle(
  deps: AcceptanceCheckDeps,
  due: DueCheckBaseline,
  claimed: CheckBaselineRow,
  made: Attempt,
): Promise<CheckBaselineOutcome> {
  const ws = due.workspaceId;
  return withWorkspace(
    deps.pool,
    { workspaceId: ws, principalId: due.requesterId },
    async (client) => {
      // Lock order under a goal: the GoalRun, then the rows under it.
      const goal = await lockGoalRun(client, ws, due.goalRunId);
      const row = await lockCheckBaseline(client, ws, due.baselineId);
      if (
        !goal ||
        !row ||
        goal.status !== 'running' ||
        row.status !== 'pending' ||
        row.attempts !== claimed.attempts
      ) {
        return 'skipped';
      }
      if (made.kind === 'no_answer') {
        const now = (await client.query<{ now: Date }>('select now() as now')).rows[0]?.now;
        const delayMs = acceptanceRetryDelayMs(row, now ?? new Date(), deps.options);
        if (delayMs !== null) {
          await deferCheckBaseline(
            client,
            ws,
            row,
            { delayMs, lastError: made.code, error: made.error },
            due.requesterId,
          );
          return 'retry';
        }
      }
      let settlement: CheckBaselineSettlement;
      let extra: Record<string, unknown> = {};
      if (made.kind === 'observed') {
        settlement = await recordLook(client, due, row, made);
      } else if (made.kind === 'fact') {
        ({ settlement, extra } = await judgeLinkFacts(client, due, row));
      } else {
        settlement = { status: 'unavailable', lastError: made.code };
        extra = made.error ? { error: made.error } : {};
      }
      await settleCheckBaseline(client, ws, row, settlement, due.requesterId, extra);
      await markGoalRunDue(client, ws, due.goalRunId);
      return settlement.status;
    },
  );
}

async function recordLook(
  client: PoolClient,
  due: DueCheckBaseline,
  row: CheckBaselineRow,
  made: Extract<Attempt, { kind: 'observed' }>,
): Promise<CheckBaselineSettlement> {
  if (row.body.kind !== 'observe_predicate') throw new Error('recordLook: a Fact is not observed');
  const call = row.body.check;
  const about = { goalRunId: due.goalRunId, checkKey: row.checkKey, take: row.take };
  const { observationId, evaluation } = await recordPlatformObservation(client, due.workspaceId, {
    requesterId: due.requesterId,
    check: call,
    activityKind: BASELINE_ACTIVITY_KIND,
    activityMetadata: {
      ...about,
      gatekeeperId: call.gatekeeperId,
      operation: call.operation,
      attempt: row.attempts,
    },
    about: { purpose: 'check_baseline', ...about },
    data: made.data,
    ...(made.absent ? { absent: made.absent } : {}),
    operationDigest: made.operationDigest,
    credentialReview: made.credentialReview,
  });
  if (evaluation.outcome === 'satisfied') return { status: 'satisfied', observationId };
  return {
    status: 'unsatisfied',
    observationId,
    ...(evaluation.outcome === 'undetermined' ? { lastError: unmetCode(evaluation.outcome) } : {}),
  };
}

/** A fact check's look, under the settle's locks — see the module comment. */
async function judgeLinkFacts(
  client: PoolClient,
  due: DueCheckBaseline,
  row: CheckBaselineRow,
): Promise<{ settlement: CheckBaselineSettlement; extra: Record<string, unknown> }> {
  if (row.body.kind !== 'fact_predicate') throw new Error('judgeLinkFacts: not a fact check');
  const { fact } = row.body;
  const refusal = await prepareFactCheck(client, due.workspaceId, due.requesterId, fact);
  if (refusal) return { settlement: { status: 'unavailable', lastError: refusal }, extra: {} };
  const facts = await readLinkFacts(client, due.workspaceId, {
    goalRunId: due.goalRunId,
    requesterId: due.requesterId,
    fact,
  });
  const judged = facts.map((found) => ({ found, outcome: judgeFact(fact, found).outcome }));
  const holding = judged.filter(({ outcome }) => outcome === 'satisfied');
  const proof = holding.find(({ found }) => found.admissible);
  if (proof) return { settlement: { status: 'satisfied', fact: proof.found }, extra: {} };
  if (holding[0]) {
    return {
      settlement: { status: 'unavailable', lastError: FACT_NOT_ADMISSIBLE },
      extra: { heldByFactId: holding[0].found.factId },
    };
  }
  const latest = judged[0];
  if (!latest) {
    return { settlement: { status: 'unsatisfied', lastError: FACT_NOT_OBSERVED }, extra: {} };
  }
  return {
    settlement: {
      status: 'unsatisfied',
      fact: latest.found,
      ...(latest.outcome === 'undetermined' ? { lastError: unmetCode(latest.outcome) } : {}),
    },
    extra: {},
  };
}
