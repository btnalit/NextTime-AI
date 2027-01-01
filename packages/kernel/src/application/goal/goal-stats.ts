import { isDeepStrictEqual } from 'node:util';
import {
  type AcceptanceCheck,
  type AcceptanceCheckIntent,
  AcceptanceCheckSchema,
  type FactCheck,
  GOAL_OUTCOME_BASIS_VALUES,
  GOAL_REFUTATION_CAUSE_VALUES,
  type GoalAbsenceBaselineStatus,
  type GoalAcceptanceCheckStatus,
  type GoalCheckBaselineStatus,
  type GoalCheckShapeStatsWire,
  type GoalOriginStatsWire,
  type GoalOutcomeBasis,
  GoalPlanSchema,
  type GoalRefutationCause,
  type GoalRunStatus,
  type ObjectiveOutcome,
  type ObservationAbsenceCheck,
  type ObservationCheck,
  type ProcedureCheckStatsWire,
  goalPrecedentPolarity,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { gatekeeperNamesShown } from '../../governance/gatekeepers/index.js';
import { loadPublishedLinkTypes } from '../../substrate/ontology/index.js';
import { type StatsPeriod, inPeriodSql } from '../task/index.js';
import { FACT_NOT_OBSERVED } from './acceptance-checks.js';
import { platformChecksPassedSql } from './cited-precedents.js';
import { type GoalActKind, readGoalActs } from './goal-acts.js';
import { liveRefutationJoinSql } from './live-refutation.js';
import { actingStepKeys } from './plan-acts.js';
import { expectsNoChange, isPlatformAcceptanceCheck } from './plan.js';

/**
 * application/goal/goal-stats (RS4, docs/goal-stats-read-models-design-2027-01-01.md): the part of
 * `get_goal_stats` that is about goals and their checks, and the checks of `get_procedure_stats`,
 * counted when read from the records the work left — `@nexttime/shared` `wire/goal-stats.ts` has
 * every counting rule.
 *
 * Whether a goal was achieved is `goalPrecedentPolarity`'s to say, over the same columns a precedent
 * is read by (the refutation in force, the overridden checks, the last round): what is counted
 * achieved here is a positive precedent.
 *
 * What a check showed before the work is read off its looks (`goal_check_baselines`, goal/0029;
 * `goal_absence_baselines`, goal/0012) and what it expects off the plan: a look does not keep the
 * `intent`. Two readings of them, on purpose: whether the platform could check a goal goes by the
 * plan in force at the end and the look that plan went by (`currentCheckBaselines`: the latest take,
 * when it is of the check as the plan makes it); what a check's shape showed goes by the
 * first look at that shape, in whatever accepted revision — a check that held already is most often
 * revised away or made `hold`, and would otherwise never be counted as one that expected a change.
 *
 * The counts cover the whole workspace, whoever reads: every table read is workspace-isolated only
 * but `decisions`, whose policy also hides a row by its Source, its chat and its contradiction — and
 * the decisions read here, those a goal's outcome was recorded by, carry none of the three. Nothing
 * read here leaves as an id or as text but the gate, the Operation and a declared link type.
 */

interface GoalRow {
  readonly id: string;
  readonly status: GoalRunStatus;
  readonly outcome: ObjectiveOutcome | null;
  readonly outcome_basis: GoalOutcomeBasis | null;
  readonly scheduled: boolean;
  /** The version of the Procedure it was made from. */
  readonly procedure_version: number | null;
  readonly baselines_required: boolean;
  readonly read_only: boolean;
  readonly current_revision: number;
  readonly overridden: readonly string[];
  readonly platform_checks_passed: boolean;
  readonly refuted_cause: GoalRefutationCause | null;
}

type PlatformCheck = Extract<
  AcceptanceCheck,
  { readonly kind: 'observe_predicate' | 'observe_absent' | 'fact_predicate' }
>;
type CheckBody = ObservationCheck | ObservationAbsenceCheck | FactCheck;

/** What a look at a check before the work showed: whether the check held then. */
type Seen = 'held' | 'notHeld' | 'undetermined' | 'noFact' | 'notSeen';

interface Look {
  readonly kind: PlatformCheck['kind'];
  readonly body: CheckBody;
  /** `null`: not settled when the goal ended. */
  readonly seen: Seen | null;
  readonly afterStepsStarted: boolean;
}

interface Revision {
  readonly revision: number;
  readonly accepted: boolean;
  readonly checks: readonly PlatformCheck[];
}

/** One goal and its checks. */
interface CheckedGoal {
  readonly goal: GoalRow;
  /** The checks of the plan it was made with, accepted or not: a Procedure's own. */
  readonly original: readonly PlatformCheck[];
  /** The accepted revisions, oldest first; the plan in force at the end is the last. */
  readonly revisions: readonly Revision[];
  /** The looks by check key, oldest first. */
  readonly looks: ReadonlyMap<string, readonly Look[]>;
  /** The last round of the plan in force at the end, by check key. */
  readonly round: ReadonlyMap<string, GoalAcceptanceCheckStatus>;
}

interface GoalRecord extends CheckedGoal {
  readonly acts: readonly GoalActKind[];
}

const StoredAcceptanceSchema = AcceptanceCheckSchema.array();

function platformChecks(acceptance: unknown): readonly PlatformCheck[] {
  const parsed = StoredAcceptanceSchema.safeParse(acceptance ?? []);
  if (!parsed.success) return [];
  return parsed.data.filter((check): check is PlatformCheck =>
    isPlatformAcceptanceCheck(check.kind),
  );
}

function bodyOf(check: PlatformCheck): CheckBody {
  return check.kind === 'fact_predicate' ? check.fact : check.check;
}

function intentOf(check: PlatformCheck): AcceptanceCheckIntent {
  return check.kind === 'observe_absent' ? 'change' : (check.intent ?? 'change');
}

function seenOfBaseline(status: GoalCheckBaselineStatus, lastError: string | null): Seen | null {
  switch (status) {
    case 'satisfied':
      return 'held';
    case 'unsatisfied':
      // `last_error` is set only when it was not plainly untrue (`check-baseline.ts`).
      return lastError === null
        ? 'notHeld'
        : lastError === FACT_NOT_OBSERVED
          ? 'noFact'
          : 'undetermined';
    case 'unavailable':
      return 'notSeen';
    default:
      return null;
  }
}

function seenOfAbsence(status: GoalAbsenceBaselineStatus): Seen | null {
  switch (status) {
    case 'seen_present':
      return 'notHeld';
    case 'never_seen_present':
      return 'held';
    case 'unavailable':
      return 'notSeen';
    default:
      return null;
  }
}

function grouped<Row, Value>(
  rows: readonly Row[],
  key: (row: Row) => string,
  value: (row: Row) => Value,
): Map<string, Value[]> {
  const groups = new Map<string, Value[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(value(row));
    else groups.set(key(row), [value(row)]);
  }
  return groups;
}

async function readGoals(
  client: PoolClient,
  workspaceId: string,
  period: StatsPeriod,
  procedureId: string | null = null,
): Promise<readonly GoalRow[]> {
  const result = await client.query<GoalRow>(
    `select g.id, g.status, g.outcome, g.outcome_basis, g.trigger_id is not null as scheduled,
            first.source_procedure_version as procedure_version,
            g.baselines_required, g.read_only, g.current_revision,
            case when jsonb_typeof(d.rationale -> 'overriddenChecks') = 'array'
                 then array(select c ->> 'checkKey'
                              from jsonb_array_elements(d.rationale -> 'overriddenChecks') c)
                 else '{}'::text[] end as overridden,
            ${platformChecksPassedSql('g')} as platform_checks_passed,
            refuted.cause as refuted_cause
       from goal_runs g
       left join plan_revisions first
         on first.workspace_id = g.workspace_id and first.goal_run_id = g.id and first.revision = 1
       left join decisions d
         on g.outcome = 'achieved' and d.workspace_id = g.workspace_id
        and d.id = g.outcome_decision_id
       ${liveRefutationJoinSql('g', 'refuted')}
      where g.workspace_id = $1 and g.confirmed_at is not null and g.ended_at is not null
        and ($4::uuid is null or first.source_procedure_id = $4)
        and ${inPeriodSql('g.ended_at', 2, 3)}`,
    [workspaceId, period.from ?? null, period.before ?? null, procedureId],
  );
  return result.rows;
}

async function readRevisions(
  client: PoolClient,
  workspaceId: string,
  goalRunIds: readonly string[],
): Promise<Map<string, Revision[]>> {
  const result = await client.query<{
    goal_run_id: string;
    revision: number;
    accepted: boolean;
    acceptance: unknown;
  }>(
    `select goal_run_id, revision, status = 'accepted' as accepted,
            plan -> 'acceptance' as acceptance
       from plan_revisions
      where workspace_id = $1 and goal_run_id = any($2::uuid[])
        and (status = 'accepted' or revision = 1)
      order by goal_run_id, revision`,
    [workspaceId, goalRunIds],
  );
  return grouped(
    result.rows,
    (row) => row.goal_run_id,
    (row) => ({
      revision: row.revision,
      accepted: row.accepted,
      checks: platformChecks(row.acceptance),
    }),
  );
}

async function readLooks(
  client: PoolClient,
  workspaceId: string,
  goalRunIds: readonly string[],
): Promise<Map<string, Map<string, Look[]>>> {
  const baselines = await client.query<{
    goal_run_id: string;
    check_key: string;
    kind: 'observe_predicate' | 'fact_predicate';
    body: CheckBody;
    status: GoalCheckBaselineStatus;
    last_error: string | null;
    after_steps_started: boolean | null;
  }>(
    `select goal_run_id, check_key, kind, coalesce(observation_check, fact_check) as body, status,
            last_error, after_steps_started
       from goal_check_baselines
      where workspace_id = $1 and goal_run_id = any($2::uuid[])
      order by goal_run_id, check_key, take`,
    [workspaceId, goalRunIds],
  );
  const absences = await client.query<{
    goal_run_id: string;
    check_key: string;
    body: CheckBody;
    status: GoalAbsenceBaselineStatus;
  }>(
    `select goal_run_id, check_key, observation_check as body, status
       from goal_absence_baselines
      where workspace_id = $1 and goal_run_id = any($2::uuid[]) and step_key is null
      order by goal_run_id, check_key, take`,
    [workspaceId, goalRunIds],
  );
  const looks = new Map<string, Map<string, Look[]>>();
  const add = (goalRunId: string, checkKey: string, look: Look): void => {
    const ofGoal = looks.get(goalRunId) ?? new Map<string, Look[]>();
    looks.set(goalRunId, ofGoal);
    ofGoal.set(checkKey, [...(ofGoal.get(checkKey) ?? []), look]);
  };
  for (const row of baselines.rows) {
    add(row.goal_run_id, row.check_key, {
      kind: row.kind,
      body: row.body,
      seen: seenOfBaseline(row.status, row.last_error),
      afterStepsStarted: row.after_steps_started === true,
    });
  }
  for (const row of absences.rows) {
    add(row.goal_run_id, row.check_key, {
      kind: 'observe_absent',
      body: row.body,
      seen: seenOfAbsence(row.status),
      afterStepsStarted: false,
    });
  }
  return looks;
}

/** The last verification round of the plan in force at each goal's end. */
async function readLastRounds(
  client: PoolClient,
  workspaceId: string,
  goalRunIds: readonly string[],
): Promise<Map<string, Map<string, GoalAcceptanceCheckStatus>>> {
  const result = await client.query<{
    goal_run_id: string;
    check_key: string;
    status: GoalAcceptanceCheckStatus;
  }>(
    `select c.goal_run_id, c.check_key, c.status
       from goal_acceptance_checks c
       join goal_runs g on g.workspace_id = c.workspace_id and g.id = c.goal_run_id
      where c.workspace_id = $1 and c.goal_run_id = any($2::uuid[])
        and c.plan_revision = g.current_revision
        and c.round = (select max(r.round) from goal_acceptance_checks r
                        where r.workspace_id = c.workspace_id and r.goal_run_id = c.goal_run_id)`,
    [workspaceId, goalRunIds],
  );
  const rounds = new Map<string, Map<string, GoalAcceptanceCheckStatus>>();
  for (const row of result.rows) {
    const round = rounds.get(row.goal_run_id) ?? new Map<string, GoalAcceptanceCheckStatus>();
    rounds.set(row.goal_run_id, round);
    round.set(row.check_key, row.status);
  }
  return rounds;
}

type NotCheckable = keyof GoalOriginStatsWire['platformChecked']['notCheckable'];

/** The look `record`'s goal went by at `check`: the latest under its key, when that is of the check
 *  as the plan in force at the end makes it and it settled. Latest of its own table: the two count
 *  their takes apart, so an `observe_absent` check revised into another kind under the same key
 *  leaves a look that says nothing of which came last. */
function lookGoneBy(record: Pick<CheckedGoal, 'looks'>, check: PlatformCheck): Look | undefined {
  const latest = record.looks
    .get(check.key)
    ?.filter((look) => (look.kind === 'observe_absent') === (check.kind === 'observe_absent'))
    .at(-1);
  return latest?.seen != null &&
    latest.kind === check.kind &&
    isDeepStrictEqual(latest.body, bodyOf(check))
    ? latest
    : undefined;
}

/** What of a look is not as `intent` expects — `checkBaselineVerdict`'s rule, by reason. */
function notAsExpected(intent: AcceptanceCheckIntent, seen: Seen | null): NotCheckable | null {
  if (seen === 'notSeen') return 'notSeen';
  if (intent === 'hold') return seen === 'held' ? null : 'holdBroken';
  return seen === 'held' ? 'alreadyTrue' : null;
}

/** Why the platform could not check `record`'s goal, or `null` when it could. A goal without a check
 *  the platform makes is `noPlatformCheck` here; whether its plan could act is the caller's to ask
 *  (it needs the Worker definitions). */
export function notCheckable(
  record: Pick<CheckedGoal, 'revisions' | 'looks'> & {
    readonly goal: Pick<GoalRow, 'baselines_required'>;
  },
): Exclude<NotCheckable, 'noPlatformCheckActing'> | null {
  const checks = record.revisions.at(-1)?.checks ?? [];
  if (checks.length === 0) return 'noPlatformCheck';
  if (expectsNoChange(checks)) return 'holdOnly';
  const reasons = new Set<NotCheckable>();
  for (const check of checks) {
    const look = lookGoneBy(record, check);
    if (!look) {
      const looksAtIt = check.kind === 'observe_absent' || record.goal.baselines_required;
      reasons.add(looksAtIt ? 'notLookedAt' : 'notRecorded');
      continue;
    }
    const reason = notAsExpected(intentOf(check), look.seen);
    if (reason !== null) reasons.add(reason);
  }
  for (const reason of [
    'alreadyTrue',
    'holdBroken',
    'notRecorded',
    'notSeen',
    'notLookedAt',
  ] as const) {
    if (reasons.has(reason)) return reason;
  }
  return null;
}

/** The goals one origin's numbers are over; `acting`: those of them whose plan can act, asked only of
 *  a goal without a check the platform makes. */
export function tallyGoals(
  records: readonly GoalRecord[],
  acting: ReadonlySet<string>,
): GoalOriginStatsWire {
  const goals = { ended: 0, achieved: 0, notAchieved: 0, reported: 0, cancelled: 0, failed: 0 };
  const checked = {
    total: 0,
    achieved: 0,
    notAchieved: 0,
    refuted: 0,
    onRequesterWord: 0,
    notConfirmed: 0,
    lookedAtLate: 0,
  };
  const left = {
    noPlatformCheckActing: 0,
    noPlatformCheck: 0,
    holdOnly: 0,
    alreadyTrue: 0,
    holdBroken: 0,
    notRecorded: 0,
    notSeen: 0,
    notLookedAt: 0,
  };
  const byBasis = new Map(
    GOAL_OUTCOME_BASIS_VALUES.map((basis) => [basis, { achieved: 0, refuted: 0 }]),
  );
  const byCause = new Map(GOAL_REFUTATION_CAUSE_VALUES.map((cause) => [cause, 0]));
  const acts = {
    gate: { acts: 0, goals: 0 },
    steer: { acts: 0, goals: 0 },
    stop: { acts: 0, goals: 0 },
  };
  for (const record of records) {
    const { goal } = record;
    goals.ended += 1;
    for (const act of record.acts) acts[act].acts += 1;
    for (const kind of new Set(record.acts)) acts[kind].goals += 1;
    if (goal.status === 'cancelled') goals.cancelled += 1;
    else if (goal.status === 'failed') goals.failed += 1;
    else if (goal.outcome === null || goal.outcome_basis === null) goals.reported += 1;
    if (goal.outcome === null || goal.outcome_basis === null) continue;
    goals[goal.outcome === 'achieved' ? 'achieved' : 'notAchieved'] += 1;
    if (goal.outcome === 'achieved') {
      const basis = byBasis.get(goal.outcome_basis);
      if (basis) basis.achieved += 1;
      if (goal.refuted_cause) {
        if (basis) basis.refuted += 1;
        byCause.set(goal.refuted_cause, (byCause.get(goal.refuted_cause) ?? 0) + 1);
      }
    }
    const reason = notCheckable(record);
    if (reason !== null) {
      left[
        reason === 'noPlatformCheck' && acting.has(goal.id) ? 'noPlatformCheckActing' : reason
      ] += 1;
      continue;
    }
    checked.total += 1;
    const checks = record.revisions.at(-1)?.checks ?? [];
    if (checks.some((check) => lookGoneBy(record, check)?.afterStepsStarted)) {
      checked.lookedAtLate += 1;
    }
    const polarity = goalPrecedentPolarity(
      goal.outcome,
      goal.outcome_basis,
      goal.overridden.length,
      goal.platform_checks_passed,
      goal.refuted_cause !== null,
    );
    if (polarity === 'positive') checked.achieved += 1;
    else if (goal.outcome === 'not_achieved') checked.notAchieved += 1;
    else if (goal.refuted_cause !== null) checked.refuted += 1;
    else if (goal.overridden.length > 0) checked.onRequesterWord += 1;
    else checked.notConfirmed += 1;
  }
  return {
    goals,
    platformChecked: { ...checked, notCheckable: left },
    interventions: {
      goals: records.length,
      goalsWithNone: records.filter((record) => record.acts.length === 0).length,
      ...acts,
    },
    refutations: {
      achieved: goals.achieved,
      refuted: [...byCause.values()].reduce((sum, n) => sum + n, 0),
      byBasis: [...byBasis].map(([basis, n]) => ({ basis, ...n })),
      byCause: [...byCause].map(([cause, refuted]) => ({ cause, refuted })),
    },
  };
}

/** The refutations that say a check that passed had been wrong: what surfaced later says nothing of
 *  the time it was made. */
const CHECK_WAS_WRONG: ReadonlySet<GoalRefutationCause> = new Set([
  'wrong_at_completion',
  'not_by_this_run',
]);

type CheckTally = {
  -readonly [K in
    | 'uses'
    | 'before'
    | 'after'
    | 'overridden'
    | 'passedThenRefuted']: GoalCheckShapeStatsWire[K];
};

/** What a check looks at and expects, without its parameters and the values it expects. */
function shapeOf(kind: PlatformCheck['kind'], intent: AcceptanceCheckIntent, body: CheckBody) {
  const observed = 'operation' in body ? body : null;
  return {
    kind,
    intent,
    gatekeeperId: observed?.gatekeeperId ?? null,
    operation: observed?.operation ?? null,
    linkType: 'linkType' in body ? body.linkType : null,
  };
}
type CheckShape = ReturnType<typeof shapeOf>;

const shapeOfCheck = (check: PlatformCheck): CheckShape =>
  shapeOf(check.kind, intentOf(check), bodyOf(check));

/** One goal's check in one shape, and what came of it. */
interface CheckUse {
  readonly key: string;
  readonly shape: CheckShape;
  readonly before: keyof CheckTally['before'];
  readonly after: keyof CheckTally['after'];
  readonly overridden: boolean;
  readonly passedThenRefuted: boolean;
}

/** Each shape a key has had in an accepted revision of `record`'s goal, once: a check made `hold`,
 *  or to look at something else, is of another shape from then on, and what was seen before is the
 *  old one's. */
function checkUses({ goal, revisions, looks, round }: CheckedGoal): CheckUse[] {
  const made = new Map<string, { check: PlatformCheck; shape: CheckShape; inForce: boolean }>();
  for (const [index, { checks }] of revisions.entries()) {
    for (const check of checks) {
      const shape = shapeOfCheck(check);
      const inForce = index === revisions.length - 1;
      made.set(JSON.stringify([check.key, shape]), { check, shape, inForce });
    }
  }
  return [...made.values()].map(({ check, shape, inForce }) => {
    // A look made once a step had started says nothing of the time before the work.
    const first = (looks.get(check.key) ?? []).find(
      (look) =>
        look.seen !== null &&
        !look.afterStepsStarted &&
        isDeepStrictEqual(shapeOf(look.kind, shape.intent, look.body), shape),
    );
    const looksAtIt = check.kind === 'observe_absent' || goal.baselines_required;
    // The last round and the override are of the plan in force at the end.
    const status = inForce ? round.get(check.key) : undefined;
    const passed = status === 'passed';
    return {
      key: check.key,
      shape,
      before: first?.seen ?? (looksAtIt ? 'notLookedAt' : 'notRecorded'),
      after: passed
        ? 'passed'
        : status === 'failed' || status === 'unavailable'
          ? 'notPassed'
          : 'notReached',
      overridden: inForce && goal.overridden.includes(check.key),
      passedThenRefuted:
        passed && goal.refuted_cause !== null && CHECK_WAS_WRONG.has(goal.refuted_cause),
    };
  });
}

const noUses = (): CheckTally => ({
  uses: 0,
  before: {
    held: 0,
    notHeld: 0,
    undetermined: 0,
    noFact: 0,
    notSeen: 0,
    notLookedAt: 0,
    notRecorded: 0,
  },
  after: { passed: 0, notPassed: 0, notReached: 0 },
  overridden: 0,
  passedThenRefuted: 0,
});

function addUse(tally: CheckTally, use: CheckUse): void {
  tally.uses += 1;
  tally.before[use.before] += 1;
  tally.after[use.after] += 1;
  if (use.overridden) tally.overridden += 1;
  if (use.passedThenRefuted) tally.passedThenRefuted += 1;
}

/** The checks of `records`, by shape. `linkTypeShown` is a check's link type as it may be shown. */
export function tallyCheckShapes(
  records: readonly CheckedGoal[],
  names: {
    readonly gates: Readonly<Record<string, string>>;
    readonly linkTypeShown: (linkType: string) => string | null;
  },
): GoalCheckShapeStatsWire[] {
  const shapes = new Map<string, GoalCheckShapeStatsWire & CheckTally>();
  for (const use of records.flatMap(checkUses)) {
    const { kind, intent, gatekeeperId, operation, linkType } = use.shape;
    const about = {
      kind,
      intent,
      gatekeeperId,
      gateName: gatekeeperId === null ? null : (names.gates[gatekeeperId] ?? null),
      operation,
      linkType: linkType === null ? null : names.linkTypeShown(linkType),
    };
    const id = JSON.stringify(about);
    const shape = shapes.get(id) ?? { ...about, ...noUses() };
    shapes.set(id, shape);
    addUse(shape, use);
  }
  return [...shapes.entries()]
    .sort(([a, x], [b, y]) => y.uses - x.uses || (a < b ? -1 : a > b ? 1 : 0))
    .map(([, shape]) => shape);
}

/** The checks of the goals made from one version of a Procedure: the Procedure's own by key, in its
 *  order, and every other together — a key a revision wrote is the requester's text, and one it
 *  gave another shape no longer says anything of the Procedure's check. */
export function tallyProcedureChecks(records: readonly CheckedGoal[]): ProcedureCheckStatsWire[] {
  const own = new Map<string, ProcedureCheckStatsWire & CheckTally>();
  const others = { key: null, kind: null, intent: null, ...noUses() };
  for (const record of records) {
    const original = new Map(record.original.map((check) => [check.key, shapeOfCheck(check)]));
    for (const [key, { kind, intent }] of original) {
      if (!own.has(key)) own.set(key, { key, kind, intent, ...noUses() });
    }
    for (const use of checkUses(record)) {
      const isOwn = isDeepStrictEqual(original.get(use.key), use.shape);
      addUse((isOwn && own.get(use.key)) || others, use);
    }
  }
  return [...own.values(), others].filter((check) => check.uses > 0);
}

/** Of `goals`, those whose plan in force at the end has a step that can act. */
async function goalsThatCanAct(
  client: PoolClient,
  workspaceId: string,
  goals: readonly GoalRow[],
): Promise<ReadonlySet<string>> {
  if (goals.length === 0) return new Set();
  const plans = await client.query<{ goal_run_id: string; plan: unknown }>(
    `select r.goal_run_id, r.plan from plan_revisions r
       join goal_runs g on g.workspace_id = r.workspace_id and g.id = r.goal_run_id
                       and g.current_revision = r.revision
      where r.workspace_id = $1 and r.goal_run_id = any($2::uuid[])`,
    [workspaceId, goals.map((goal) => goal.id)],
  );
  const readOnly = new Set(goals.filter((goal) => goal.read_only).map((goal) => goal.id));
  const definitions = new Map<string, readonly string[] | undefined>();
  const acting = new Set<string>();
  for (const row of plans.rows) {
    const plan = GoalPlanSchema.safeParse(row.plan);
    if (!plan.success) continue;
    const keys = await actingStepKeys(
      client,
      workspaceId,
      plan.data,
      { readOnly: readOnly.has(row.goal_run_id) },
      definitions,
    );
    if (keys.length > 0) acting.add(row.goal_run_id);
  }
  return acting;
}

async function readChecks(
  client: PoolClient,
  workspaceId: string,
  goals: readonly GoalRow[],
): Promise<readonly CheckedGoal[]> {
  const ids = goals.map((goal) => goal.id);
  const revisions = await readRevisions(client, workspaceId, ids);
  const looks = await readLooks(client, workspaceId, ids);
  const rounds = await readLastRounds(client, workspaceId, ids);
  return goals.map((goal) => {
    const all = revisions.get(goal.id) ?? [];
    return {
      goal,
      original: all.find((r) => r.revision === 1)?.checks ?? [],
      revisions: all.filter((r) => r.accepted && r.revision <= goal.current_revision),
      looks: looks.get(goal.id) ?? new Map(),
      round: rounds.get(goal.id) ?? new Map(),
    };
  });
}

/** `get_procedure_stats`: the checks of the goals made from each version of Procedure
 *  `procedureId`, of those that ended after being confirmed. */
export async function readProcedureCheckStats(
  client: PoolClient,
  workspaceId: string,
  procedureId: string,
): Promise<ReadonlyMap<number, ProcedureCheckStatsWire[]>> {
  const goals = await readGoals(client, workspaceId, {}, procedureId);
  const byVersion = grouped(
    await readChecks(client, workspaceId, goals),
    (record) => String(record.goal.procedure_version),
    (record) => record,
  );
  return new Map(
    [...byVersion].map(([version, records]) => [Number(version), tallyProcedureChecks(records)]),
  );
}

/** The goals' part of `get_goal_stats` — see the module comment. */
export async function readGoalOutcomeStats(
  client: PoolClient,
  workspaceId: string,
  period: StatsPeriod,
): Promise<{
  readonly requested: GoalOriginStatsWire;
  readonly scheduled: GoalOriginStatsWire;
  readonly checkShapes: GoalCheckShapeStatsWire[];
}> {
  const goals = await readGoals(client, workspaceId, period);
  const checked = await readChecks(client, workspaceId, goals);
  const acts = await readGoalActs(
    client,
    workspaceId,
    goals.map((goal) => goal.id),
  );
  const records = checked.map(
    (record): GoalRecord => ({ ...record, acts: acts.get(record.goal.id) ?? [] }),
  );
  const acting = await goalsThatCanAct(
    client,
    workspaceId,
    records
      .filter((r) => r.goal.outcome !== null && (r.revisions.at(-1)?.checks.length ?? 0) === 0)
      .map((r) => r.goal),
  );
  const declared = await loadPublishedLinkTypes(client, workspaceId);
  return {
    requested: tallyGoals(
      records.filter((record) => !record.goal.scheduled),
      acting,
    ),
    scheduled: tallyGoals(
      records.filter((record) => record.goal.scheduled),
      acting,
    ),
    checkShapes: tallyCheckShapes(
      records.filter((record) => record.goal.procedure_version === null),
      {
        gates: await gatekeeperNamesShown(client, workspaceId),
        // `observed`: the relation a gate's own observations are recorded as (`observed-facts.ts`).
        linkTypeShown: (linkType) =>
          linkType === 'observed' || declared.has(linkType) ? linkType : null,
      },
    ),
  };
}
