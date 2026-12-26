import { isDeepStrictEqual } from 'node:util';
import {
  type AcceptanceCheck,
  type AcceptanceCheckIntent,
  type CheckBaselineVerdict,
  type FactCheck,
  type GoalCheckBaselineStatus,
  type GoalPlan,
  type ObservationCheck,
  checkBaselineVerdict,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { writeAudit } from '../../substrate/audit/index.js';
import { ACCEPTANCE_CHECK_ERROR_MAX } from './acceptance-checks.js';
import { actingStepKeys } from './plan-acts.js';
import { GoalPlanSchema, expectsNoChange } from './plan.js';
import type { StepRunRow } from './types.js';

/**
 * application/goal/check-baselines (RS2-1, docs/pre-work-baseline-design-2026-12-23.md, goal/0029):
 * the baselines of a goal's own checks — what the platform saw of each `observe_predicate` and
 * `fact_predicate` before the goal's work, by the rule the check itself is judged by. A check of
 * `change` (the default) is to have not held, one of `hold` to have held; a goal goes on only once
 * every baseline is so, and its checks pass only on one that was (I-BL1, I-BL2 — the database holds
 * `goal_acceptance_checks` to it). Making the look is `check-baseline.ts`'s; what it means for the
 * run is the advance's (`advance.ts`, before phase D). This module owns the rows, as
 * `absence-baselines.ts` owns those of `observe_absent` (I-AB1), which stay in their own table:
 *
 *   - {@link declaredBaselineChecks} — the checks of a plan that have a baseline: the goal's own
 *     (a step's have none in this version).
 *   - {@link ensureCheckBaselines} — a `pending` take for every such check whose latest take is
 *     missing, superseded or of another body (a revision changed the check), and — on the
 *     requester's resume (`retake`) — one that was not as the check expects. A revision that keeps
 *     the body keeps the baseline, whatever it says of the `intent`: the look is what was seen, and
 *     the verdict on it is worked out again. A pending take of a check the plan no longer makes is
 *     superseded.
 *   - {@link claimCheckBaseline} / {@link deferCheckBaseline} / {@link settleCheckBaseline} — the
 *     look's attempts, as an acceptance check's (`acceptance-checks.ts`).
 *   - {@link supersedePendingCheckBaselines} — every pending take of a run, once it stops running
 *     (`moves.ts`).
 *
 * Only for a run confirmed with `baselines_required`: one an earlier release confirmed has none and
 * needs none. Every take, end of an attempt and settlement is audited (`goal_run.check_baseline`,
 * on the GoalRun, with the check's key).
 */

/** The `last_error` of a check settled `unavailable` without being made: the run has no baseline of
 *  it that was as it expects (I-BL1, I-BL2). */
export const NO_MATCHING_BASELINE = 'no_matching_baseline';

/** The `last_error` of a fact check's take settled `unavailable`: a Fact satisfies the check, but
 *  not one that may be evidence of it. */
export const FACT_NOT_ADMISSIBLE = 'fact_not_admissible';

/** One of the goal's own checks that has a baseline, as the plan in force declares it. */
export interface BaselineCheck {
  readonly checkKey: string;
  readonly intent: AcceptanceCheckIntent;
  readonly body: BaselineCheckBody;
}

export type BaselineCheckBody =
  | { readonly kind: 'observe_predicate'; readonly check: ObservationCheck }
  | { readonly kind: 'fact_predicate'; readonly fact: FactCheck };

export interface CheckBaselineRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly goalRunId: string;
  readonly checkKey: string;
  /** Which time the platform takes this check's baseline: 1, then one more per retake. */
  readonly take: number;
  readonly body: BaselineCheckBody;
  readonly status: GoalCheckBaselineStatus;
  readonly attempts: number;
  readonly firstAttemptAt: Date | null;
  readonly nextAttemptAt: Date;
  readonly leaseUntil: Date | null;
  readonly observationId: string | null;
  readonly factId: string | null;
  /** When the Fact it rests on had last been confirmed. */
  readonly factConfirmedAt: Date | null;
  /** An attempt of some step had started when it settled; `null` until then. */
  readonly afterStepsStarted: boolean | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
  readonly settledAt: Date | null;
}

interface CheckBaselineDbRow {
  workspace_id: string;
  id: string;
  goal_run_id: string;
  check_key: string;
  take: number;
  kind: 'observe_predicate' | 'fact_predicate';
  observation_check: ObservationCheck | null;
  fact_check: FactCheck | null;
  status: GoalCheckBaselineStatus;
  attempts: number;
  first_attempt_at: Date | null;
  next_attempt_at: Date;
  lease_until: Date | null;
  observation_id: string | null;
  fact_id: string | null;
  fact_confirmed_at: Date | null;
  after_steps_started: boolean | null;
  last_error: string | null;
  created_at: Date;
  settled_at: Date | null;
}

const COLUMNS =
  'workspace_id, id, goal_run_id, check_key, take, kind, observation_check, fact_check, status, ' +
  'attempts, first_attempt_at, next_attempt_at, lease_until, observation_id, fact_id, ' +
  'fact_confirmed_at, after_steps_started, last_error, created_at, settled_at';

function mapBody(row: CheckBaselineDbRow): BaselineCheckBody {
  if (row.kind === 'observe_predicate' && row.observation_check) {
    return { kind: row.kind, check: row.observation_check };
  }
  if (row.kind === 'fact_predicate' && row.fact_check) {
    return { kind: row.kind, fact: row.fact_check };
  }
  throw new Error(`goal_check_baselines ${row.id}: a ${row.kind} baseline without its check`);
}

function mapRow(row: CheckBaselineDbRow): CheckBaselineRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    goalRunId: row.goal_run_id,
    checkKey: row.check_key,
    take: row.take,
    body: mapBody(row),
    status: row.status,
    attempts: row.attempts,
    firstAttemptAt: row.first_attempt_at,
    nextAttemptAt: row.next_attempt_at,
    leaseUntil: row.lease_until,
    observationId: row.observation_id,
    factId: row.fact_id,
    factConfirmedAt: row.fact_confirmed_at,
    afterStepsStarted: row.after_steps_started,
    lastError: row.last_error,
    createdAt: row.created_at,
    settledAt: row.settled_at,
  };
}

function clippedCode(code: string): string {
  return [...code].slice(0, ACCEPTANCE_CHECK_ERROR_MAX).join('');
}

/** Whether two checks are the same but for their key and `intent` — compared as JSON values, as
 *  goal/0029 compares them. */
export function sameBaselineBody(a: BaselineCheckBody, b: BaselineCheckBody): boolean {
  return isDeepStrictEqual(a, b);
}

/** The checks of `plan` (a stored `plan_revisions.plan`) that have a baseline, in plan order — or
 *  `null` when the stored plan is not a valid plan. */
export function declaredBaselineChecks(plan: unknown): readonly BaselineCheck[] | null {
  const parsed = GoalPlanSchema.safeParse(plan);
  if (!parsed.success) return null;
  return (parsed.data.acceptance ?? []).flatMap((check): BaselineCheck[] => {
    if (check.kind === 'observe_predicate') {
      const body = { kind: check.kind, check: check.check };
      return [{ checkKey: check.key, intent: check.intent ?? 'change', body }];
    }
    if (check.kind === 'fact_predicate') {
      const body = { kind: check.kind, fact: check.fact };
      return [{ checkKey: check.key, intent: check.intent ?? 'change', body }];
    }
    return [];
  });
}

/** I-BL4: whether a step of the run that does work ever started — an approval step waits for a
 *  person, so one that was asked does not count. (A baseline's `afterStepsStarted` counts it: the
 *  run had gone on by then.) */
export function workStarted(steps: readonly Pick<StepRunRow, 'kind' | 'attemptCount'>[]): boolean {
  return steps.some((step) => step.kind !== 'approval' && step.attemptCount > 0);
}

/** Every take of the run, by key and take. */
export async function listCheckBaselines(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
): Promise<readonly CheckBaselineRow[]> {
  const result = await client.query<CheckBaselineDbRow>(
    `select ${COLUMNS} from goal_check_baselines
      where workspace_id = $1 and goal_run_id = $2
      order by check_key, take`,
    [workspaceId, goalRunId],
  );
  return result.rows.map(mapRow);
}

/** A check, the baseline it goes by and whether that is as the check expects. */
export interface JudgedCheckBaseline {
  readonly check: BaselineCheck;
  readonly baseline: CheckBaselineRow;
  readonly verdict: CheckBaselineVerdict;
}

function judged(check: BaselineCheck, baseline: CheckBaselineRow): JudgedCheckBaseline {
  return { check, baseline, verdict: checkBaselineVerdict(check.intent, baseline.status) };
}

/** The baseline each of `checks` goes by — its latest take, when that is of the check as the plan
 *  makes it — in `checks`' order, with `look`: which look at that same check it is, as the absence
 *  checks count it. A check with none is left out. */
export async function currentCheckBaselines(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
  checks: readonly BaselineCheck[],
): Promise<readonly (JudgedCheckBaseline & { readonly look: number })[]> {
  if (checks.length === 0) return [];
  const rows = await listCheckBaselines(client, workspaceId, goalRunId);
  return checks.flatMap((check) => {
    const own = rows.filter((row) => row.checkKey === check.checkKey);
    const latest = own.at(-1);
    if (!latest || !sameBaselineBody(latest.body, check.body)) return [];
    const before = own
      .slice(0, -1)
      .filter((row) => row.status !== 'superseded' && sameBaselineBody(row.body, check.body));
    return [{ ...judged(check, latest), look: before.length + 1 }];
  });
}

/** Whether a check that expects a change held already. */
export function heldAlready({ check, baseline }: JudgedCheckBaseline): boolean {
  return check.intent === 'change' && baseline.status === 'satisfied';
}

/** Whether `plan` could go on by saying `hold` of each check that {@link heldAlready}: not when it
 *  would then act without a check that expects a change (I-BL3). `null`: no check held already. */
export async function holdMayBeDeclared(
  client: PoolClient,
  workspaceId: string,
  plan: GoalPlan,
  options: { readonly readOnly: boolean },
  baselines: readonly JudgedCheckBaseline[],
): Promise<boolean | null> {
  const held = new Set(baselines.filter(heldAlready).map(({ check }) => check.checkKey));
  if (held.size === 0) return null;
  const acceptance = (plan.acceptance ?? []).map((check) =>
    held.has(check.key) ? ({ ...check, intent: 'hold' } as AcceptanceCheck) : check,
  );
  if (!expectsNoChange(acceptance)) return true;
  return (await actingStepKeys(client, workspaceId, plan, options)).length === 0;
}

async function audit(
  client: PoolClient,
  workspaceId: string,
  row: CheckBaselineRow,
  outcome: GoalCheckBaselineStatus | 'opened' | 'retry',
  actorPrincipalId: string,
  extra: Record<string, unknown>,
): Promise<void> {
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId,
    action: 'goal_run.check_baseline',
    resourceType: 'goal_run',
    resourceId: row.goalRunId,
    payload: {
      outcome,
      checkKey: row.checkKey,
      kind: row.body.kind,
      take: row.take,
      ...(outcome !== 'opened' ? { attempt: row.attempts } : {}),
      ...(row.body.kind === 'observe_predicate'
        ? { gatekeeperId: row.body.check.gatekeeperId, operation: row.body.check.operation }
        : { linkType: row.body.fact.linkType }),
      ...extra,
    },
  });
}

/**
 * The baselines the run's `checks` ({@link declaredBaselineChecks} of the plan in force) go by, a
 * take opened `pending` for each that needs one — see the module comment; `retake`: the requester
 * resumed the run, so a check whose baseline is not as it expects is looked at again. Called with
 * the GoalRun locked, while it is running and `baselines_required` (the database refuses a take
 * otherwise). In `checks`' order.
 */
export async function ensureCheckBaselines(
  client: PoolClient,
  workspaceId: string,
  input: {
    readonly goalRunId: string;
    readonly checks: readonly BaselineCheck[];
    readonly retake: boolean;
    readonly actorPrincipalId: string;
  },
): Promise<readonly JudgedCheckBaseline[]> {
  const latest = new Map<string, CheckBaselineRow>();
  for (const row of await listCheckBaselines(client, workspaceId, input.goalRunId)) {
    latest.set(row.checkKey, row);
  }
  const declared = new Map(input.checks.map((check) => [check.checkKey, check]));
  for (const [key, row] of latest) {
    if (row.status !== 'pending') continue;
    const check = declared.get(key);
    if (check && sameBaselineBody(row.body, check.body)) continue;
    const [superseded] = await supersede(client, workspaceId, input.actorPrincipalId, {
      goalRunId: input.goalRunId,
      id: row.id,
      reason: 'not_in_plan',
    });
    if (superseded) latest.set(key, superseded);
  }
  const baselines: JudgedCheckBaseline[] = [];
  for (const check of input.checks) {
    const last = latest.get(check.checkKey);
    if (last && last.status !== 'superseded' && sameBaselineBody(last.body, check.body)) {
      const current = judged(check, last);
      const failed = current.verdict === 'not_as_expected' || current.verdict === 'not_seen';
      if (!(input.retake && failed)) {
        baselines.push(current);
        continue;
      }
    }
    const inserted = await client.query<CheckBaselineDbRow>(
      `insert into goal_check_baselines (
         workspace_id, goal_run_id, check_key, take, kind, observation_check, fact_check
       ) values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
       returning ${COLUMNS}`,
      [
        workspaceId,
        input.goalRunId,
        check.checkKey,
        (last?.take ?? 0) + 1,
        check.body.kind,
        check.body.kind === 'observe_predicate' ? JSON.stringify(check.body.check) : null,
        check.body.kind === 'fact_predicate' ? JSON.stringify(check.body.fact) : null,
      ],
    );
    const row = inserted.rows[0];
    if (!row) throw new Error('ensureCheckBaselines: INSERT ... RETURNING produced no row');
    const opened = mapRow(row);
    await audit(client, workspaceId, opened, 'opened', input.actorPrincipalId, {
      intent: check.intent,
    });
    baselines.push(judged(check, opened));
  }
  return baselines;
}

type SupersedeReason = 'not_in_plan' | 'goal_moved' | 'goal_not_running';

/** Supersedes the run's pending takes — `id`: only that one — and audits each. */
async function supersede(
  client: PoolClient,
  workspaceId: string,
  actorPrincipalId: string,
  input: { readonly goalRunId: string; readonly id?: string; readonly reason: SupersedeReason },
): Promise<readonly CheckBaselineRow[]> {
  const result = await client.query<CheckBaselineDbRow>(
    `update goal_check_baselines
        set status = 'superseded', lease_until = null, settled_at = now()
      where workspace_id = $1 and goal_run_id = $2 and status = 'pending'
        and ($3::uuid is null or id = $3)
      returning ${COLUMNS}`,
    [workspaceId, input.goalRunId, input.id ?? null],
  );
  const rows = result.rows.map(mapRow);
  for (const row of rows) {
    await audit(client, workspaceId, row, 'superseded', actorPrincipalId, {
      reason: input.reason,
    });
  }
  return rows;
}

/** Supersedes every pending take of the run — once it stops running (`goal_moved`: `moves.ts`, in
 *  the transaction that moves it; `goal_not_running`: one an earlier release left behind,
 *  `check-baseline.ts`). Returns how many. */
export async function supersedePendingCheckBaselines(
  client: PoolClient,
  workspaceId: string,
  input: {
    readonly goalRunId: string;
    readonly actorPrincipalId: string;
    readonly reason: 'goal_moved' | 'goal_not_running';
  },
): Promise<number> {
  return (await supersede(client, workspaceId, input.actorPrincipalId, input)).length;
}

/** Claims a pending, due, unleased take for one attempt — or `null`. The attempt number grows by
 *  one, the first claim sets `first_attempt_at`, and the lease runs `leaseMs`. */
export async function claimCheckBaseline(
  client: PoolClient,
  workspaceId: string,
  id: string,
  leaseMs: number,
): Promise<CheckBaselineRow | null> {
  const result = await client.query<CheckBaselineDbRow>(
    `update goal_check_baselines
        set attempts = attempts + 1,
            first_attempt_at = coalesce(first_attempt_at, now()),
            lease_until = now() + make_interval(secs => $3::double precision)
      where workspace_id = $1 and id = $2 and status = 'pending'
        and next_attempt_at <= now()
        and (lease_until is null or lease_until <= now())
      returning ${COLUMNS}`,
    [workspaceId, id, leaseMs / 1000],
  );
  const claimed = result.rows[0];
  return claimed ? mapRow(claimed) : null;
}

/** The take, locked `for update` — `null` when there is none. */
export async function lockCheckBaseline(
  client: PoolClient,
  workspaceId: string,
  id: string,
): Promise<CheckBaselineRow | null> {
  const result = await client.query<CheckBaselineDbRow>(
    `select ${COLUMNS} from goal_check_baselines where workspace_id = $1 and id = $2 for update`,
    [workspaceId, id],
  );
  const locked = result.rows[0];
  return locked ? mapRow(locked) : null;
}

/** Puts a claimed take back: due again in `delayMs`, the lease released, `lastError` the code of
 *  what went wrong this time. Audited as a `retry`. */
export async function deferCheckBaseline(
  client: PoolClient,
  workspaceId: string,
  row: CheckBaselineRow,
  input: { readonly delayMs: number; readonly lastError: string; readonly error?: string | null },
  actorPrincipalId: string,
): Promise<void> {
  const code = clippedCode(input.lastError);
  await client.query(
    `update goal_check_baselines
        set next_attempt_at = now() + make_interval(secs => $3::double precision),
            lease_until = null, last_error = $4
      where workspace_id = $1 and id = $2`,
    [workspaceId, row.id, input.delayMs / 1000, code],
  );
  await audit(client, workspaceId, row, 'retry', actorPrincipalId, {
    code,
    retryInMs: input.delayMs,
    ...(input.error ? { error: input.error } : {}),
  });
}

/** What a look came to. */
export type CheckBaselineSettlement =
  | {
      readonly status: 'satisfied' | 'unsatisfied';
      readonly observationId?: string;
      readonly fact?: { readonly factId: string; readonly confirmedAt: Date };
      /** Why it is `unsatisfied` without the predicate having come out false. */
      readonly lastError?: string;
    }
  | { readonly status: 'unavailable'; readonly lastError: string };

/** Settles a pending take once — see {@link CheckBaselineSettlement} — with whether an attempt of a
 *  step had started by then (the GoalRun is locked, so none starts meanwhile). Audited, with
 *  `extra`. */
export async function settleCheckBaseline(
  client: PoolClient,
  workspaceId: string,
  row: CheckBaselineRow,
  settlement: CheckBaselineSettlement,
  actorPrincipalId: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const observationId = 'observationId' in settlement ? (settlement.observationId ?? null) : null;
  const fact = 'fact' in settlement ? settlement.fact : undefined;
  const lastError = settlement.lastError === undefined ? null : clippedCode(settlement.lastError);
  const settled = await client.query<{ after_steps_started: boolean }>(
    `update goal_check_baselines
        set status = $3, observation_id = $4, fact_id = $5, fact_confirmed_at = $6,
            last_error = $7, lease_until = null, settled_at = now(),
            after_steps_started = goal_steps_started(workspace_id, goal_run_id)
      where workspace_id = $1 and id = $2
      returning after_steps_started`,
    [
      workspaceId,
      row.id,
      settlement.status,
      observationId,
      fact?.factId ?? null,
      fact?.confirmedAt ?? null,
      lastError,
    ],
  );
  await audit(client, workspaceId, row, settlement.status, actorPrincipalId, {
    ...(observationId ? { observationId } : {}),
    ...(fact ? { factId: fact.factId } : {}),
    ...(lastError ? { code: lastError } : {}),
    afterStepsStarted: settled.rows[0]?.after_steps_started === true,
    ...extra,
  });
}

/** Whether the goal's own check `checkKey` may be made: its run took no baselines, or the check's is
 *  as the plan in force expects (I-BL1, I-BL2 — the database holds the check that passes to it). */
export async function checkBaselineAllows(
  client: PoolClient,
  workspaceId: string,
  goalRunId: string,
  checkKey: string,
): Promise<boolean> {
  const result = await client.query<{ baselines_required: boolean; plan: unknown }>(
    `select g.baselines_required, p.plan
       from goal_runs g
       left join plan_revisions p
         on p.workspace_id = g.workspace_id and p.goal_run_id = g.id
        and p.revision = g.current_revision
      where g.workspace_id = $1 and g.id = $2`,
    [workspaceId, goalRunId],
  );
  const goal = result.rows[0];
  if (!goal?.baselines_required) return true;
  const check = declaredBaselineChecks(goal.plan)?.find((entry) => entry.checkKey === checkKey);
  if (!check) return false;
  const [current] = await currentCheckBaselines(client, workspaceId, goalRunId, [check]);
  return current?.verdict === 'as_expected';
}
