import {
  type ActionFailureCode,
  type GoalPlan,
  GoalPlanSchema,
  type GoalPlannerMode,
  type GoalRunStatus,
  type GoalStepKind,
  OperationPlanStepSchema,
  type PlanHint,
  type PlanRevisionAcceptor,
  type PlanRevisionProposer,
  type PlannedActionWire,
  STEP_RUN_STATUS_VALUES,
  type StepRunStatus,
  failureCodeOfReason,
  isWorkerPlanStep,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import {
  type ExecutingStepAction,
  type StepActionOutcome,
  listStepsActionOutcomes,
  readActionRequestFailureReasons,
} from '../../governance/approval/index.js';
import { shownFreeText } from '../../governance/redaction/index.js';
import { externalCallInTransaction } from '../../substrate/tx-external-call/index.js';
import { hasActiveSealHold } from '../eval-seal/index.js';
import {
  type GoalStepAttempt,
  type RunConfigSnapshot,
  findGoalPlannerPrincipal,
  listGoalRunStepAttempts,
  readGoalRunsUsage,
  readStepAttemptTask,
  workerSpecDigest,
} from '../task/index.js';
import { getProcedure } from '../worker/index.js';
import { readGoalRunsAwaitingConfirmation } from './acceptance-checks.js';
import {
  type GoalAcceptanceCheckView,
  type GoalAcceptanceView,
  readGoalAcceptance,
} from './acceptance.js';
import { foreseePlanActions } from './action-hints.js';
import { planApprovalHints } from './approval-hints.js';
import { judging, planBindingHints } from './bindings.js';
import { readCancelLeftovers } from './cancelling.js';
import { type CitedPrecedentView, readCitedPrecedents } from './cited-precedents.js';
import { planContractHints } from './contract-hints.js';
import { procedureConfirmCheck } from './from-procedure.js';
import {
  checksNotMade,
  paramsAsRead,
  planAsRead,
  procedureParametersAsRead,
  samePlanEntry,
  storedStepKind,
} from './plan.js';
import {
  type PlanningRoundRow,
  listPlanningRounds,
  readGoalPlannerMode,
} from './planning-rounds.js';
import { planAuthorityHints } from './precheck.js';
import { getGoalRun, getPlanRevision, listPlanRevisions, listStepRuns } from './reads.js';
import { type UnresolvedGoalAction, listGoalRunUnresolvedActions } from './reconcile.js';
import {
  type GoalRefutationView,
  readGoalRefutations,
  readLiveRefutations,
} from './refutations.js';
import { runPlanHints } from './reported.js';
import { ENDED_STEP_STATUSES } from './revise.js';
import { GoalRunNotFoundError } from './service.js';
import { statementLine } from './statement-line.js';
import {
  type StepApprovalPerson,
  type StepApprovalReadView,
  readGoalStepApprovals,
} from './step-approval-views.js';
import {
  type StepTrialApprovalView,
  listStepTrialApprovals,
  readStepTrialApprovals,
  trialApprovalsFor,
} from './trial-approvals.js';
import {
  GOAL_RUN_ROW_COLUMNS,
  type GoalRunDbRow,
  type GoalRunRow,
  type PlanRevisionRow,
  type StepRunRow,
  mapGoalRunRow,
} from './types.js';

/**
 * application/goal/views (S11 GO5a; plan §4.3, §7): what the `goal` capabilities read — a run, a
 * page of runs, one revision of a plan, the actions still needing a person — for the console's
 * goal pages (GO6) and the requester's entry agent (GO5e).
 *
 * Who sees a run ({@link goalVisibleTo}): the workspace owner and the requester (`on_behalf_of`),
 * the rule `get_task` applies (`taskVisibleTo`, D-21) — a run's statement, plan inputs and step
 * results can carry private-chat content. Anyone else gets {@link GoalRunNotFoundError}, exactly
 * like an unknown id. `list_goals` lists the owner every run and anyone else their own. The owner's
 * view of every run is the human channel's only (the console): an agent reading on a Handle sees
 * the runs of the Handle's `obo` and no others, whatever that principal's role (coordinator
 * decision on review #493 of #680) — looking across the workspace, and holding or cancelling
 * someone else's goal, are a person's, not an agent's.
 *
 * Parameters in a plan are what one agent wrote for another, stored as given because the platform
 * acts on them: a step's `input` (its Task's input), a reconcile declaration's action params (the
 * step's request is matched by them) and every observation's params (reconcile and acceptance
 * checks; the review refuses a credential there, `reviewObserveParams`, but only flags a suspected
 * one) — in the plan, and in the check rows a verification round copies from it. Every reader
 * here gets them with each suspected credential replaced by `[redacted]`
 * (`redactSuspectedSecrets`, the call-argument rule `get_task` applies to a Task's input, legacy
 * 184). The rest of a plan cannot carry one: predicate literals, fact-check identities and the
 * `requester_confirm` prompt are refused when the plan is validated (`plan.ts`).
 *
 * A run's usage is what I-G6 counts (`readGoalRunsUsage`: tokens and step attempts) plus the
 * revisions made after the first (`revise.ts`'s budget rule); its StepRuns are counted by status.
 */

/** Who is reading: `seesEveryRun` only for the workspace owner on the human channel — see the
 *  module comment. */
export interface GoalViewer {
  readonly principalId: string;
  readonly seesEveryRun: boolean;
}

/** Whether `viewer` may read `goal` — see the module comment. */
export function goalVisibleTo(viewer: GoalViewer, goal: Pick<GoalRunRow, 'onBehalfOf'>): boolean {
  return viewer.seesEveryRun || goal.onBehalfOf === viewer.principalId;
}

/** A revision of a GoalRun's plan that `revision` does not name. */
export class GoalRevisionNotFoundError extends Error {
  constructor(goalRunId: string, revision: number) {
    super(`goal run ${goalRunId} has no plan revision ${revision}`);
    this.name = 'GoalRevisionNotFoundError';
  }
}

/** The GoalRun, when `viewer` may read it; {@link GoalRunNotFoundError} otherwise. */
export async function getGoalRunVisibleTo(
  client: PoolClient,
  workspaceId: string,
  viewer: GoalViewer,
  goalRunId: string,
): Promise<GoalRunRow> {
  const goal = await getGoalRun(client, workspaceId, goalRunId);
  if (!goal || !goalVisibleTo(viewer, goal)) throw new GoalRunNotFoundError(goalRunId);
  return goal;
}

export interface GoalRunUsageView {
  /** What the run's Tasks used, in full (`tokens_used`). */
  readonly tokens: number;
  /** What they counted against the goal's `maxTokens` (legacy 967 stage 2: a cache re-read at one
   *  tenth): the amount the budget is judged on. */
  readonly tokensCounted: number;
  readonly steps: number;
  readonly revisions: number;
  /** S11 GO10: the part of `tokens` the goal planner used. */
  readonly plannerTokens: number;
  /** S11 GO10: the planner rounds run — planning rounds that started a planning Task, whatever
   *  they came to. `maxRevisions` caps them and `revisions` apart: two counts, one limit. */
  readonly plannerRounds: number;
}

/** A run with what it has spent and its StepRuns counted by status (superseded ones included). */
export interface GoalRunSummary {
  readonly goal: GoalRunRow;
  readonly usage: GoalRunUsageView;
  readonly stepCounts: Readonly<Record<StepRunStatus, number>>;
  /** C-006 TR3: the scheduled task that started it, named as it is now, with its conversation —
   *  `null` for a run no Trigger started. */
  readonly fromTrigger: FromTriggerView | null;
  /** Legacy 1065: it waits for its requester's word alone (`acceptance-checks.ts`
   *  `awaitsRequesterConfirmation` on its current round); `false` unless `verifying`. */
  readonly awaitingConfirmation: boolean;
  /** RS3: the requester's word in force that this achieved goal was not (`refutations.ts`) —
   *  beside the outcome, which reads as it was recorded. */
  readonly refutation: GoalRefutationView | null;
}

/** {@link GoalRunSummary} of each of `goals`, in their order — four queries, whatever their
 *  number (one more when a Trigger started one of them, and one more when one is verifying). */
export async function summarizeGoalRuns(
  client: PoolClient,
  workspaceId: string,
  goals: readonly GoalRunRow[],
): Promise<readonly GoalRunSummary[]> {
  if (goals.length === 0) return [];
  const ids = goals.map((goal) => goal.id);
  const usage = await readGoalRunsUsage(client, workspaceId, ids);
  const revisions = await client.query<{ goal_run_id: string; accepted: number }>(
    `select goal_run_id, count(*) filter (where status = 'accepted')::int as accepted
       from plan_revisions
      where workspace_id = $1 and goal_run_id = any($2::uuid[])
      group by goal_run_id`,
    [workspaceId, ids],
  );
  const accepted = new Map(revisions.rows.map((row) => [row.goal_run_id, row.accepted]));
  const steps = await client.query<{ goal_run_id: string; status: StepRunStatus; count: number }>(
    `select goal_run_id, status, count(*)::int as count
       from step_runs
      where workspace_id = $1 and goal_run_id = any($2::uuid[])
      group by goal_run_id, status`,
    [workspaceId, ids],
  );
  const counts = new Map<string, Record<StepRunStatus, number>>();
  for (const row of steps.rows) {
    const own = counts.get(row.goal_run_id) ?? emptyStepCounts();
    own[row.status] = row.count;
    counts.set(row.goal_run_id, own);
  }
  const origins = await fromTriggerViews(
    client,
    workspaceId,
    goals.flatMap((goal) => (goal.fromTrigger ? [{ key: goal.id, ...goal.fromTrigger }] : [])),
  );
  const awaiting = await readGoalRunsAwaitingConfirmation(client, workspaceId, goals);
  const refutations = await readLiveRefutations(client, workspaceId, ids);
  return goals.map((goal) => ({
    goal,
    usage: {
      tokens: usage.get(goal.id)?.tokens ?? 0,
      tokensCounted: usage.get(goal.id)?.tokensCounted ?? 0,
      steps: usage.get(goal.id)?.steps ?? 0,
      // Revision 1 is the confirmed plan; each accepted one after it counts (`revise.ts`).
      revisions: Math.max((accepted.get(goal.id) ?? 0) - 1, 0),
      plannerTokens: usage.get(goal.id)?.plannerTokens ?? 0,
      plannerRounds: usage.get(goal.id)?.plannerRounds ?? 0,
    },
    stepCounts: counts.get(goal.id) ?? emptyStepCounts(),
    fromTrigger: origins.get(goal.id) ?? null,
    awaitingConfirmation: awaiting.has(goal.id),
    refutation: refutations.get(goal.id) ?? null,
  }));
}

/** C-006: the scheduled task (Trigger) run a goal came from, as every read names it — on the
 *  GoalRun (TR3), and on the Tasks and ActionRequests its steps made (TR4): the Trigger as it is
 *  named now, the run that started the goal, the Trigger's conversation. */
export interface FromTriggerView {
  readonly triggerId: string;
  readonly triggerName: string;
  readonly triggerRunId: string;
  readonly chatId: string | null;
}

/** {@link FromTriggerView} of each origin, by its `key` — one query, whatever their number. */
async function fromTriggerViews(
  client: PoolClient,
  workspaceId: string,
  origins: readonly {
    readonly key: string;
    readonly triggerId: string;
    readonly triggerRunId: string;
  }[],
): Promise<ReadonlyMap<string, FromTriggerView>> {
  const triggers = await readTriggerRefs(
    client,
    workspaceId,
    origins.map((origin) => origin.triggerId),
  );
  return new Map(
    origins.map((origin) => [
      origin.key,
      {
        triggerId: origin.triggerId,
        // Every Trigger that ever started a run has a revision in force, and so a conversation
        // (goal/0021).
        triggerName: triggers.get(origin.triggerId)?.name ?? '',
        triggerRunId: origin.triggerRunId,
        chatId: triggers.get(origin.triggerId)?.chatId ?? null,
      },
    ]),
  );
}

/** C-006 TR4: where each of `taskIds` came from when its goal was started by a Trigger — a step's
 *  attempt and the child Tasks it invoked alike, since both carry the goal (task/0007). A Task of
 *  no goal, or of a goal no Trigger started, is not in the map. Two queries, whatever their
 *  number. */
export async function readFromTriggerOfTasks(
  client: PoolClient,
  workspaceId: string,
  taskIds: readonly string[],
): Promise<ReadonlyMap<string, FromTriggerView>> {
  if (taskIds.length === 0) return new Map();
  const result = await client.query<{
    task_id: string;
    trigger_id: string;
    trigger_run_id: string;
  }>(
    `select t.id as task_id, g.trigger_id, g.trigger_run_id
       from tasks t
       join goal_runs g on g.workspace_id = t.workspace_id and g.id = t.goal_run_id
      where t.workspace_id = $1 and t.id = any($2::uuid[])
        and g.trigger_id is not null and g.trigger_run_id is not null`,
    [workspaceId, [...new Set(taskIds)]],
  );
  return fromTriggerViews(
    client,
    workspaceId,
    result.rows.map((row) => ({
      key: row.task_id,
      triggerId: row.trigger_id,
      triggerRunId: row.trigger_run_id,
    })),
  );
}

/** C-006 TR4: the same for the goal steps of `stepRunIds` — what an ActionRequest a step made
 *  (`action_requests.step_run_id`, governance/0022) reads as its origin. */
export async function readFromTriggerOfStepRuns(
  client: PoolClient,
  workspaceId: string,
  stepRunIds: readonly string[],
): Promise<ReadonlyMap<string, FromTriggerView>> {
  if (stepRunIds.length === 0) return new Map();
  const result = await client.query<{
    step_run_id: string;
    trigger_id: string;
    trigger_run_id: string;
  }>(
    `select s.id as step_run_id, g.trigger_id, g.trigger_run_id
       from step_runs s
       join goal_runs g on g.workspace_id = s.workspace_id and g.id = s.goal_run_id
      where s.workspace_id = $1 and s.id = any($2::uuid[])
        and g.trigger_id is not null and g.trigger_run_id is not null`,
    [workspaceId, [...new Set(stepRunIds)]],
  );
  return fromTriggerViews(
    client,
    workspaceId,
    result.rows.map((row) => ({
      key: row.step_run_id,
      triggerId: row.trigger_id,
      triggerRunId: row.trigger_run_id,
    })),
  );
}

/** C-038: the goal a Task works for and its place in it (`TaskWire.goalRun`): the step it is a Task
 *  of, or the acceptance check it reviews for; neither for the planner's. */
export interface TaskGoalRunView {
  readonly goalRunId: string;
  readonly planRevision: number;
  readonly stepKey?: string;
  readonly checkKey?: string;
  readonly round?: number;
}

/** {@link TaskGoalRunView} of each of `taskIds` whose goal `viewer` may read ({@link goalVisibleTo}),
 *  by Task — one query, whatever their number. A Task of no goal and one of a goal the viewer may
 *  not read are both left out: reading a Task never tells anyone a goal exists. */
export async function readGoalRunsOfTasks(
  client: PoolClient,
  workspaceId: string,
  viewer: GoalViewer,
  taskIds: readonly string[],
): Promise<ReadonlyMap<string, TaskGoalRunView>> {
  if (taskIds.length === 0) return new Map();
  const result = await client.query<{
    task_id: string;
    goal_run_id: string;
    on_behalf_of: string;
    plan_revision: number;
    step_key: string | null;
    review_check_key: string | null;
    review_round: number | null;
  }>(
    `select t.id as task_id, g.id as goal_run_id, g.on_behalf_of, t.plan_revision, s.step_key,
            t.review_check_key, t.review_round
       from tasks t
       join goal_runs g on g.workspace_id = t.workspace_id and g.id = t.goal_run_id
       left join step_runs s on s.workspace_id = t.workspace_id and s.id = t.step_run_id
      where t.workspace_id = $1 and t.id = any($2::uuid[])`,
    [workspaceId, [...new Set(taskIds)]],
  );
  return new Map(
    result.rows
      .filter((row) => goalVisibleTo(viewer, { onBehalfOf: row.on_behalf_of }))
      .map((row) => [
        row.task_id,
        {
          goalRunId: row.goal_run_id,
          planRevision: row.plan_revision,
          ...(row.step_key !== null ? { stepKey: row.step_key } : {}),
          ...(row.review_check_key !== null ? { checkKey: row.review_check_key } : {}),
          ...(row.review_round !== null ? { round: row.review_round } : {}),
        },
      ]),
  );
}

/** Legacy 1052 (C-006 TR4b): the goal step a request was made in, as the request's reads name it
 *  (`ActionRequestWire.fromGoalStep`): the goal, a line of its statement, the step's key. */
export interface GoalStepView {
  readonly goalRunId: string;
  readonly statement: string;
  readonly statementTruncated: boolean;
  readonly stepKey: string;
  /** GO19b: what the plan said of the action, when the step is one (`PlannedActionWireSchema`). */
  readonly planned?: PlannedActionWire;
}

/** {@link GoalStepView} of each of `stepRunIds`, by step — one query, whatever their number. A step
 *  of another workspace, or none, is not in the map. `planned.confirmedAt`: of the revisions the
 *  step is in, the first a person accepted — none for one the platform adopted, nor for the first
 *  of a Trigger's run, which nobody reads; its requester's own revision of that run is theirs. */
export async function readGoalStepsOf(
  client: PoolClient,
  workspaceId: string,
  stepRunIds: readonly string[],
): Promise<ReadonlyMap<string, GoalStepView>> {
  if (stepRunIds.length === 0) return new Map();
  const result = await client.query<{
    step_run_id: string;
    step_key: string;
    goal_run_id: string;
    statement: string;
    planned_step: unknown;
    confirmed_at: Date | null;
  }>(
    `select s.id as step_run_id, s.step_key, g.id as goal_run_id, g.statement,
            (select step from jsonb_array_elements(r.plan->'steps') as step
              where s.kind = 'operation' and step->>'key' = s.step_key) as planned_step,
            (select min(c.decided_at) from plan_revisions c
              where c.workspace_id = s.workspace_id and c.goal_run_id = s.goal_run_id
                and c.status = 'accepted' and c.revision >= s.introduced_in_revision
                and (s.superseded_in_revision is null or c.revision < s.superseded_in_revision)
                and (g.trigger_id is null or c.revision > 1)
                and not exists (
                   select 1 from goal_planning_rounds p
                    where p.workspace_id = c.workspace_id and p.goal_run_id = c.goal_run_id
                      and p.revision = c.revision and p.status = 'applied')) as confirmed_at
       from step_runs s
       join goal_runs g on g.workspace_id = s.workspace_id and g.id = s.goal_run_id
       left join plan_revisions r on r.workspace_id = s.workspace_id
        and r.goal_run_id = s.goal_run_id and r.revision = s.introduced_in_revision
      where s.workspace_id = $1 and s.id = any($2::uuid[])`,
    [workspaceId, [...new Set(stepRunIds)]],
  );
  return new Map(
    result.rows.map((row) => {
      const line = statementLine(row.statement);
      return [
        row.step_run_id,
        {
          goalRunId: row.goal_run_id,
          statement: line.text,
          statementTruncated: line.truncated,
          stepKey: row.step_key,
          ...plannedAction(row.planned_step, row.confirmed_at),
        },
      ];
    }),
  );
}

/** GO19b: {@link GoalStepView.planned} of an operation step; nothing for any other. */
function plannedAction(
  step: unknown,
  confirmedAt: Date | null,
): { readonly planned?: PlannedActionWire } {
  const planned = OperationPlanStepSchema.safeParse(step);
  if (!planned.success) return {};
  const filled = (planned.data.bindings ?? []).map((binding) => binding.to.split('.')[0] ?? '');
  return {
    planned: {
      confirmedAt: confirmedAt?.toISOString() ?? null,
      settledSince: [...new Set(filled)],
    },
  };
}

/** Each Trigger's name as it reads now — its revision in force's (goal/0021), shown as the
 *  Trigger's own read shows it (`shownFreeText`, `application/trigger/views.ts`) — and its
 *  conversation. Also how the owner's daily usage split by Trigger names one (C-006 TR4c). */
export async function readTriggerRefs(
  client: PoolClient,
  workspaceId: string,
  triggerIds: readonly string[],
): Promise<ReadonlyMap<string, { readonly name: string; readonly chatId: string | null }>> {
  if (triggerIds.length === 0) return new Map();
  const result = await client.query<{ id: string; name: string; chat_id: string | null }>(
    `select t.id, r.name, t.chat_id
       from triggers t
       join trigger_revisions r
         on r.workspace_id = t.workspace_id and r.trigger_id = t.id and r.revision = t.revision
      where t.workspace_id = $1 and t.id = any($2::uuid[])`,
    [workspaceId, [...new Set(triggerIds)]],
  );
  return new Map(
    result.rows.map((row) => [row.id, { name: shownFreeText(row.name), chatId: row.chat_id }]),
  );
}

function emptyStepCounts(): Record<StepRunStatus, number> {
  return Object.fromEntries(STEP_RUN_STATUS_VALUES.map((status) => [status, 0])) as Record<
    StepRunStatus,
    number
  >;
}

// -------------------------------------------------------------------------------------------
// `list_goals` keyset cursor — the `(date_trunc('milliseconds', created_at), id)` shape, `desc`,
// that `list_tasks` uses (application/task/service.ts), a private copy like the others. A cursor
// that does not parse reads as "no cursor" (the first page), never a 500 — the same convention.
// -------------------------------------------------------------------------------------------

const GOAL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeListGoalsCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString('base64url');
}

function decodeListGoalsCursor(
  cursor: string | undefined,
): { readonly createdAt: string; readonly id: string } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const sepIndex = decoded.lastIndexOf('|');
    if (sepIndex < 0) return null;
    const createdAt = decoded.slice(0, sepIndex);
    const id = decoded.slice(sepIndex + 1);
    if (!createdAt || Number.isNaN(Date.parse(createdAt)) || !GOAL_UUID_PATTERN.test(id)) {
      return null;
    }
    return { createdAt, id };
  } catch {
    return null;
  }
}

export interface ListGoalRunsFilter {
  readonly status?: readonly GoalRunStatus[];
  /** Only the runs of this requester. For a viewer who is not the owner, any other requester lists
   *  nothing — a filter narrows what the viewer may see, never widens it. */
  readonly onBehalfOf?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ListGoalRunsOptions {
  readonly defaultLimit: number;
  readonly maxLimit: number;
}

export interface GoalRunsPage {
  readonly items: readonly GoalRunSummary[];
  readonly nextCursor?: string;
  readonly truncated?: true;
}

/** `list_goals`: the runs `viewer` may read, newest first — see the module comment. `truncated`
 *  when the requested `limit` was above `maxLimit`. */
export async function listGoalRunsVisibleTo(
  client: PoolClient,
  workspaceId: string,
  viewer: GoalViewer,
  filter: ListGoalRunsFilter,
  options: ListGoalRunsOptions,
): Promise<GoalRunsPage> {
  const requestedLimit = filter.limit ?? options.defaultLimit;
  const limit = Math.min(Math.max(requestedLimit, 1), options.maxLimit);
  const truncated = requestedLimit > options.maxLimit ? (true as const) : undefined;
  const requester = viewer.seesEveryRun ? filter.onBehalfOf : viewer.principalId;
  if (
    requester !== undefined &&
    filter.onBehalfOf !== undefined &&
    filter.onBehalfOf !== requester
  ) {
    return { items: [], ...(truncated !== undefined ? { truncated } : {}) };
  }
  const cursor = decodeListGoalsCursor(filter.cursor);
  const result = await client.query<GoalRunDbRow>(
    `select ${GOAL_RUN_ROW_COLUMNS} from goal_runs
     where workspace_id = $1
       and ($2::uuid is null or on_behalf_of = $2::uuid)
       and ($3::text[] is null or status = any($3::text[]))
       and (
         $4::timestamptz is null
         or (date_trunc('milliseconds', created_at), id) < ($4::timestamptz, $5::uuid)
       )
     order by date_trunc('milliseconds', created_at) desc, id desc
     limit $6`,
    [
      workspaceId,
      requester ?? null,
      filter.status === undefined ? null : [...filter.status],
      cursor?.createdAt ?? null,
      cursor?.id ?? null,
      limit + 1,
    ],
  );
  const rows = result.rows.map(mapGoalRunRow);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last ? encodeListGoalsCursor(last.createdAt, last.id) : undefined;
  return {
    items: await summarizeGoalRuns(client, workspaceId, page),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
  };
}

/** S11 GO5d-2: the published Procedure version a plan was made from, with its name as it reads
 *  now (the version's content never changes; its name is the Procedure's). Legacy 454: the start
 *  parameters it was proposed with, as every read shows them (`null`: none given, or proposed
 *  before goal/0010), and the check its `verify` steps without a check of their own made
 *  (`procedureConfirmCheck`; `null` when there is none, or the version could not be read). */
export interface PlanSourceView {
  readonly procedureId: string;
  readonly version: number;
  readonly name: string;
  readonly parameters: Record<string, unknown> | null;
  readonly confirmCheck: {
    readonly key: string;
    readonly procedureSteps: readonly number[];
  } | null;
}

/** The Procedure `revision`'s plan was made from, or `null` for a plan written out. */
async function planSourceOf(
  client: PoolClient,
  workspaceId: string,
  revision: PlanRevisionRow,
): Promise<PlanSourceView | null> {
  const source = revision.sourceProcedure;
  if (!source) return null;
  // goal/0009's key holds the version there; a name it could not read shows the id.
  const procedure = await getProcedure(client, workspaceId, source);
  return {
    procedureId: source.procedureId,
    version: source.version,
    name: procedure?.name ?? source.procedureId,
    parameters: source.parameters ? procedureParametersAsRead(source.parameters) : null,
    confirmCheck: procedure ? procedureConfirmCheck(procedure.steps) : null,
  };
}

/** A revision as a read shows it — S11 GO9a: with who proposed it, a person or the workspace's
 *  goal planner (`planner.ts`), whose Principal `proposedBy` then names; GO9b: and who accepted
 *  it — the platform, under the requester's `apply_minor` leave (an `applied` planning round
 *  names it; `decidedBy` is the requester then too), or a person. S11 GO17b: and the precedents
 *  its plan was written from, in the order cited — goals of the same requester, so whoever reads
 *  the revision may read them. */
export type PlanRevisionRead = PlanRevisionRow & {
  readonly proposer: PlanRevisionProposer;
  readonly acceptedBy: PlanRevisionAcceptor | null;
  readonly citedPrecedents: readonly CitedPrecedentView[];
};

/** `rows` as a read shows them ({@link PlanRevisionRead}). */
async function asRevisionReads(
  client: PoolClient,
  workspaceId: string,
  rows: readonly PlanRevisionRow[],
): Promise<readonly PlanRevisionRead[]> {
  const cited = await readCitedPrecedents(
    client,
    workspaceId,
    rows.flatMap((row) => row.citedPrecedentIds),
  );
  const precedentsOf = (row: PlanRevisionRow): readonly CitedPrecedentView[] =>
    row.citedPrecedentIds.flatMap((id) => {
      const view = cited.get(id);
      return view ? [view] : [];
    });
  return (await withProposers(client, workspaceId, rows)).map((row) => ({
    ...row,
    citedPrecedents: precedentsOf(row),
  }));
}

/** `rows` with their proposer — the goal planner when its Principal proposed one — and who
 *  accepted the accepted ones. */
async function withProposers(
  client: PoolClient,
  workspaceId: string,
  rows: readonly PlanRevisionRow[],
): Promise<readonly Omit<PlanRevisionRead, 'citedPrecedents'>[]> {
  if (rows.length === 0) return [];
  const plannerId = await findGoalPlannerPrincipal(client, workspaceId);
  const applied = new Set<string>();
  if (plannerId !== null) {
    const rounds = await client.query<{ goal_run_id: string; revision: number }>(
      `select goal_run_id, revision from goal_planning_rounds
        where workspace_id = $1 and goal_run_id = any($2::uuid[]) and status = 'applied'`,
      [workspaceId, [...new Set(rows.map((row) => row.goalRunId))]],
    );
    for (const round of rounds.rows) applied.add(`${round.goal_run_id}:${round.revision}`);
  }
  return rows.map((row) => ({
    ...row,
    proposer: plannerId !== null && row.proposedBy === plannerId ? 'planner' : 'person',
    acceptedBy:
      row.status !== 'accepted'
        ? null
        : applied.has(`${row.goalRunId}:${row.revision}`)
          ? 'platform'
          : 'person',
  }));
}

/** A revision of a plan as a reader gets it: the plan as every read shows it (`planAsRead`), and
 *  the hints for the person confirming it. */
export interface PlanRevisionView {
  readonly revision: PlanRevisionRead;
  readonly plan: GoalPlan;
  readonly hints: readonly PlanHint[];
  /** S11 GO15a: the keys of the steps whose start this read checked, in plan order — see
   *  `stepsToCheck`; a step's verdict is `stepAdmissionOf` over `hints` only for these. */
  readonly checkedStepKeys: readonly string[];
  /** S11 GO5d-2: see {@link PlanSourceView}. */
  readonly source: PlanSourceView | null;
}

/** Legacy 513: what a read served to a person adds — see `planAuthorityHints`' `checkAccounts`. */
export interface GoalReadOptions {
  readonly checkAccounts?: boolean;
  /** S11 GO8a: the llm-proxy catalog the steps of a proposal and of a paused run are hinted
   *  against — see `planAuthorityHints`' `modelCatalog`. */
  readonly modelCatalog?: () => Promise<ReadonlySet<string> | null>;
  /** GO19a: the person reading, for whether a checkpoint is theirs to decide now; absent on a Handle
   *  — no agent decides one. */
  readonly person?: StepApprovalPerson;
}

async function planRevisionView(
  client: PoolClient,
  workspaceId: string,
  goal: GoalRunRow,
  revision: PlanRevisionRead,
  options: GoalReadOptions,
): Promise<PlanRevisionView> {
  // Every stored plan passed `parsePlan` when its revision was made (`service.ts`, `revise.ts`).
  const parsed = GoalPlanSchema.safeParse(revision.plan);
  if (!parsed.success) {
    throw new Error(
      `goal run ${revision.goalRunId} revision ${revision.revision}: the stored plan no longer parses`,
    );
  }
  const plan = parsed.data;
  // S11 GO5c: the proposal of a run still proposed is what the confirmation card shows — with what
  // the requester's authority would stop now, worked out on every read (`precheck.ts`). S11 GO8a:
  // so is the revision in force of a paused run, for the steps that have not started an attempt or
  // wait to be tried again — the pause then says which step would not start, and why (a draft
  // Skill waiting for a person, a gate the requester lost, a model no longer allowed or offered).
  // S11 GO15a: and so is the goal planner's proposal waiting for the requester — for the steps
  // accepting it would start (`stepsToCheck`).
  const {
    keys: checkedKeys,
    retried,
    live,
    kept,
  } = await stepsToCheck(client, workspaceId, goal, revision, plan);
  const starting = plan.steps
    .filter((step) => step.kind !== 'approval')
    .filter((step) => checkedKeys.has(step.key));
  // First of the two to judge the values taken from earlier steps: it begins with the steps the run
  // tried to start, and the read judges only so much.
  const judged = judging(client, workspaceId, kept);
  const bindings = await planBindingHints(judged, starting);
  // GO19b: what the operation steps among them would meet when the platform asks for their action.
  const actions = await foreseePlanActions(
    client,
    workspaceId,
    goal.onBehalfOf,
    plan,
    checkedKeys,
    judged,
  );
  // GO19: only a Worker step has a Worker to check.
  const checked = plan.steps.filter(isWorkerPlanStep).filter((step) => checkedKeys.has(step.key));
  // S11 GO8b: a step whose trial a person approved starts with that approval — not hinted.
  const approvals =
    checked.length > 0 ? await listStepTrialApprovals(client, workspaceId, goal.id) : [];
  const trialApprovals = new Map(
    checked
      .filter((step) => !retried.has(step.key))
      .map((step) => [
        step.key,
        trialApprovalsFor(
          approvals,
          goal,
          step.key,
          live.get(step.key) ?? null,
          workerSpecDigest(step.spec ?? null),
        ),
      ]),
  );
  // Legacy 544: a step waiting to be tried again mounts what its last attempt did — read from that
  // attempt's snapshot, so the pause can name a pinned Skill version that is gone.
  const previousAttempts = new Map<string, RunConfigSnapshot>();
  for (const key of retried) {
    const step = live.get(key);
    if (!step) continue;
    const last = await readStepAttemptTask(client, workspaceId, step.id, step.attemptCount);
    if (last?.runConfig) previousAttempts.set(key, last.runConfig);
  }
  return {
    revision,
    plan: planAsRead(plan),
    hints: [
      // C-006 TR3b: a run that is reported leaves nothing to the requester's word.
      ...(await runPlanHints(client, workspaceId, goal, plan)),
      // S11 GO13: the same steps' contract advice (`contract-hints.ts`).
      ...(checked.length > 0
        ? await planContractHints(client, workspaceId, { ...plan, steps: checked })
        : []),
      // Legacy 1216: and what they take from an earlier step that has ended (`bindings.ts`).
      ...bindings.hints,
      // GO19a: and what the approval steps among them would run into (`approval-hints.ts`) — on a
      // paused run, with those kept waiting for an answer.
      ...(checkedKeys.size > 0 || kept.length > 0
        ? await planApprovalHints(
            client,
            workspaceId,
            {
              requesterId: goal.onBehalfOf,
              maxWallClockSeconds: goal.budget.maxWallClockSeconds,
              goalRunId: goal.id,
              keptKeys: new Set(kept.map((step) => step.stepKey)),
              fromProcedure: revision.sourceProcedure !== null,
            },
            plan,
            checkedKeys,
            actions,
          )
        : []),
      ...(starting.length > 0
        ? await externalCallInTransaction(
            'B',
            "the requester's gates asked whether their account is connected (credential presence, 3 s, answers cached) for a read",
            () =>
              planAuthorityHints(
                client,
                workspaceId,
                goal.onBehalfOf,
                { ...plan, steps: starting },
                {
                  checkAccounts: options.checkAccounts === true,
                  actions,
                  retried,
                  trialApprovals,
                  previousAttempts,
                  knownSkillNames: new Map(
                    approvals.flatMap((approval) =>
                      approval.drafts.map((draft) => [draft.skillId, draft.name] as const),
                    ),
                  ),
                  // A plan is validated against the catalog when proposed, confirmed or revised: a
                  // read says what changed since — confirming would be refused (UX on #853), or the
                  // next attempt would be.
                  ...(options.modelCatalog ? { modelCatalog: options.modelCatalog } : {}),
                },
              ),
          )
        : []),
    ],
    // Not one whose bindings this read left unjudged (`bindings.ts`): it would read as admitted.
    checkedStepKeys: plan.steps
      .map((step) => step.key)
      .filter((key) => checkedKeys.has(key) && !bindings.notJudged.has(key)),
    source: await planSourceOf(client, workspaceId, revision),
  };
}

/** The keys of `plan`'s steps — but those with an acceptance check this version does not make
 *  (OC-0) — whose start a read of `revision` works
 *  out: every one of a run's proposal while it is proposed; for a paused run's revision in force,
 *  the steps whose StepRun there has not started an attempt (`pending` or `ready`) and the ones
 *  `ready` to be tried again (`retried`: checked as a later attempt is, `precheck.ts`); none
 *  otherwise. A step running, waiting or ended has no next attempt to admit. `live`: the StepRuns of a paused run's steps
 *  checked, by key (none for a proposal — its confirmation creates them). `kept`: every StepRun of
 *  a paused run that stays in force under `revision`, ended ones included.
 *
 *  S11 GO15a: a revision still proposed on a paused run and based on its revision in force — the
 *  goal planner's proposal the requester decides on (`decide.ts`; a person's revision is in force
 *  once written) — is checked as accepting it would start it (`revise.ts` `splitSteps`): a step it
 *  keeps on its StepRun as that StepRun would be in force (above); a step it adds, or changes, as
 *  a first attempt of the new StepRun accepting it creates (not in `live`: no approval of a trial
 *  of the StepRun it replaces carries over, `trialApprovalAppliesTo`). A changed step that ended
 *  is not checked: accepting the proposal is refused for it. */
async function stepsToCheck(
  client: PoolClient,
  workspaceId: string,
  goal: GoalRunRow,
  revision: PlanRevisionRow,
  plan: GoalPlan,
): Promise<{
  readonly keys: ReadonlySet<string>;
  readonly retried: ReadonlySet<string>;
  readonly live: ReadonlyMap<string, StepRunRow>;
  readonly kept: readonly StepRunRow[];
}> {
  const retried = new Set<string>();
  const live = new Map<string, StepRunRow>();
  const kept: StepRunRow[] = [];
  const startable = plan.steps
    .filter((step) => checksNotMade(step).length === 0)
    .map((step) => step.key);
  if (goal.status === 'proposed') {
    return { keys: new Set(revision.revision === 1 ? startable : []), retried, live, kept };
  }
  if (goal.status !== 'paused') return { keys: new Set(), retried, live, kept };
  const proposal =
    revision.status === 'proposed' &&
    revision.revision !== goal.currentRevision &&
    revision.basedOnRevision === goal.currentRevision;
  if (revision.revision !== goal.currentRevision && !proposal) {
    return { keys: new Set(), retried, live, kept };
  }
  const fresh = new Set(proposal ? plan.steps.map((step) => step.key) : []);
  const introducedPlans = new Map<number, unknown>();
  for (const step of await listStepRuns(client, workspaceId, goal.id)) {
    if (step.status === 'superseded') continue;
    if (proposal) {
      let introduced = introducedPlans.get(step.introducedInRevision);
      if (introduced === undefined) {
        introduced =
          (await getPlanRevision(client, workspaceId, goal.id, step.introducedInRevision))?.plan ??
          null;
        introducedPlans.set(step.introducedInRevision, introduced);
      }
      // A step the proposal changes starts afresh — unless it ended, which accepting refuses.
      if (!samePlanEntry(introduced, plan, step.stepKey)) {
        if (ENDED_STEP_STATUSES.has(step.status)) fresh.delete(step.stepKey);
        continue;
      }
      fresh.delete(step.stepKey);
    }
    kept.push(step);
    if (step.attemptCount === 0 && (step.status === 'pending' || step.status === 'ready')) {
      live.set(step.stepKey, step);
    } else if (step.attemptCount > 0 && step.status === 'ready') {
      live.set(step.stepKey, step);
      retried.add(step.stepKey);
    }
  }
  return {
    keys: new Set(startable.filter((key) => live.has(key) || fresh.has(key))),
    retried,
    live,
    kept,
  };
}

/** `params` with each suspected credential replaced — see the module comment. */
function withRedactedParams<T extends { readonly params?: Record<string, unknown> }>(value: T): T {
  return value.params === undefined
    ? value
    : { ...value, params: paramsAsRead(value.params).value };
}

/** A run's acceptance with every observation's params redacted: a round's check rows copy the
 *  plan's checks as written (`goal_acceptance_checks`, `step_acceptance_checks`), so they carry
 *  what the plan does — review #493 on #680. */
function redactedAcceptance(view: GoalAcceptanceView): GoalAcceptanceView {
  const redactRound = <R extends { readonly checks: readonly GoalAcceptanceCheckView[] }>(
    round: R,
  ): R => ({
    ...round,
    checks: round.checks.map((row) =>
      row.check === null ? row : { ...row, check: withRedactedParams(row.check) },
    ),
  });
  return {
    ...view,
    rounds: view.rounds.map(redactRound),
    steps: view.steps.map((step) => ({ ...step, rounds: step.rounds.map(redactRound) })),
  };
}

/** `get_goal_revision`: one revision of a run `viewer` may read. */
export async function readPlanRevisionVisibleTo(
  client: PoolClient,
  workspaceId: string,
  viewer: GoalViewer,
  goalRunId: string,
  revision: number,
  options: GoalReadOptions = {},
): Promise<PlanRevisionView> {
  const goal = await getGoalRunVisibleTo(client, workspaceId, viewer, goalRunId);
  const row = await getPlanRevision(client, workspaceId, goalRunId, revision);
  if (!row) throw new GoalRevisionNotFoundError(goalRunId, revision);
  const [read] = await asRevisionReads(client, workspaceId, [row]);
  if (!read) throw new GoalRevisionNotFoundError(goalRunId, revision);
  return planRevisionView(client, workspaceId, goal, read, options);
}

/** A request a step raised, as the goal page shows it — legacy 513: with the whitelisted code of
 *  why one that was refused or not delivered failed (`failureCodeOfReason`), never the text. */
export interface GoalStepActionView extends StepActionOutcome {
  readonly failureCode: ActionFailureCode | null;
}

/** One StepRun with its attempts (the Tasks) and the requests it raised, oldest first. */
export interface GoalRunStepView {
  readonly step: StepRunRow;
  /** GO19: what the step is — its entry in the revision that introduced it. */
  readonly kind: GoalStepKind;
  readonly attempts: readonly GoalStepAttempt[];
  readonly actions: readonly GoalStepActionView[];
  /** GO19a: what an approval step's current attempt asked, and what became of it; absent on a step
   *  of another kind and on one that has yet to ask. */
  readonly approval?: StepApprovalReadView;
}

/** What a cancel still waits for, or left behind (`cancelling.ts`). */
export interface GoalRunLeftoversView {
  readonly liveTaskIds: readonly string[];
  readonly executingActions: readonly ExecutingStepAction[];
}

export interface GoalRunDetail extends GoalRunSummary {
  /** The revision in force — revision 1 until the run is confirmed (and on one cancelled before). */
  readonly planRevision: PlanRevisionView;
  readonly revisions: readonly PlanRevisionRead[];
  /** S11 GO5d-2: the Procedure revision 1's plan was made from — the one revision that may have
   *  one (goal/0009); `null` for a plan written out. */
  readonly planSource: PlanSourceView | null;
  /** In plan order ({@link inPlanOrder}); the acceptance view's steps follow it too. */
  readonly steps: readonly GoalRunStepView[];
  readonly acceptance: GoalAcceptanceView;
  /** Only while `cancelling`, or cancelled with `cleanupPending`. */
  readonly leftovers: GoalRunLeftoversView | null;
  /** S11 GO8b: every approval of a trial of a step's draft Skills, with where it stands, oldest
   *  first (`readStepTrialApprovals`). */
  readonly trialApprovals: readonly StepTrialApprovalView[];
  /** S11 GO9a: the leave the requester gave the goal planner when confirming (`null`: none), and
   *  every planning round of the run, oldest first (`planning-rounds.ts`). */
  readonly planner: GoalPlannerMode | null;
  readonly planningRounds: readonly PlanningRoundRow[];
  /** UX P2 on #1486: whether the evaluation seal pauses the agents acting for the requester now
   *  (an active `eval_seal_holds` row, S10 E3-2c) — then no Worker of this run starts, whatever the
   *  plan, until the workspace owner releases it. Read live, so a released pause reads `false` at
   *  once. Never tells an agent anything: while it is `true`, every call of an agent acting for the
   *  requester — the only principal a Handle reads runs of — is refused (`assertNoSealHold`). */
  readonly requesterAgentsPaused: boolean;
  /** RS3: every refutation of the run's outcome, oldest first, withdrawn ones included. */
  readonly refutations: readonly GoalRefutationView[];
}

/** `get_goal`: everything the goal page shows of a run `viewer` may read. */
export async function readGoalRunDetail(
  client: PoolClient,
  workspaceId: string,
  viewer: GoalViewer,
  goalRunId: string,
  options: GoalReadOptions = {},
): Promise<GoalRunDetail> {
  const goal = await getGoalRunVisibleTo(client, workspaceId, viewer, goalRunId);
  const [summary] = await summarizeGoalRuns(client, workspaceId, [goal]);
  const revisions = await asRevisionReads(
    client,
    workspaceId,
    await listPlanRevisions(client, workspaceId, goalRunId),
  );
  const inForce = revisions.find((row) => row.revision === (goal.currentRevision ?? 1));
  const acceptance = await readGoalAcceptance(client, workspaceId, goalRunId);
  if (!summary || !inForce || !acceptance) {
    throw new Error(`goal run ${goalRunId}: its revision in force or its acceptance did not read`);
  }
  const planView = await planRevisionView(client, workspaceId, goal, inForce, options);
  const stepRuns = inPlanOrder(await listStepRuns(client, workspaceId, goalRunId), planView.plan);
  const attempts = await listGoalRunStepAttempts(client, workspaceId, goalRunId);
  const actions = await listStepsActionOutcomes(
    client,
    workspaceId,
    stepRuns.map((step) => step.id),
  );
  const failureReasons = await readActionRequestFailureReasons(
    client,
    workspaceId,
    actions.filter(
      (action) => action.failureKind === 'refused' || action.failureKind === 'not_delivered',
    ),
  );
  const leftovers =
    goal.status === 'cancelling' || goal.cleanupPending
      ? await readCancelLeftovers(client, goal)
      : null;
  const approvals = await readGoalStepApprovals(
    client,
    workspaceId,
    goalRunId,
    stepRuns,
    options.person ?? null,
  );
  const position = new Map(stepRuns.map((step, index) => [step.id, index]));
  const first = revisions.find((row) => row.revision === 1);
  return {
    ...summary,
    planRevision: planView,
    revisions,
    planSource:
      first === inForce
        ? planView.source
        : first
          ? await planSourceOf(client, workspaceId, first)
          : null,
    steps: stepRuns.map((step) => ({
      step,
      kind: storedStepKind(
        revisions.find((row) => row.revision === step.introducedInRevision)?.plan,
        step.stepKey,
      ),
      attempts: attempts.filter((attempt) => attempt.stepRunId === step.id),
      actions: actions
        .filter((action) => action.stepRunId === step.id)
        .map(({ stepRunId: _stepRunId, ...action }) => ({
          ...action,
          failureCode: failureCodeOfReason(failureReasons.get(action.id)?.text),
        })),
      ...(approvals.has(step.id) ? { approval: approvals.get(step.id) } : {}),
    })),
    acceptance: redactedAcceptance({
      ...acceptance,
      steps: [...acceptance.steps].sort(
        (a, b) => (position.get(a.stepRunId) ?? 0) - (position.get(b.stepRunId) ?? 0),
      ),
    }),
    leftovers: leftovers
      ? { liveTaskIds: leftovers.liveTaskIds, executingActions: leftovers.executingActions }
      : null,
    trialApprovals: await readStepTrialApprovals(
      client,
      workspaceId,
      goal,
      inForce.plan,
      stepRuns,
      attempts,
    ),
    planner: await readGoalPlannerMode(client, workspaceId, goalRunId),
    planningRounds: await listPlanningRounds(client, workspaceId, goalRunId),
    requesterAgentsPaused: await hasActiveSealHold(client, workspaceId, goal.onBehalfOf),
    refutations: await readGoalRefutations(client, workspaceId, goalRunId),
  };
}

/** A run's StepRuns in the order a person reads a plan: by when they were created (a revision's
 *  steps after the ones before it), and — within one confirmation or revision, which creates its
 *  steps together — by the step's place in the plan in force; a step that plan no longer holds
 *  comes after, by key. Creation order alone ties there, and an id breaks the tie at random. */
function inPlanOrder(steps: readonly StepRunRow[], plan: GoalPlan): readonly StepRunRow[] {
  const place = new Map(plan.steps.map((step, index) => [step.key, index]));
  const rank = (step: StepRunRow) => place.get(step.stepKey) ?? Number.MAX_SAFE_INTEGER;
  return [...steps].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      rank(a) - rank(b) ||
      a.stepKey.localeCompare(b.stepKey) ||
      a.id.localeCompare(b.id),
  );
}

/** `list_goal_unresolved_actions`: the actions of a run `viewer` may read that still need a person
 *  (`reconcile.ts`). */
export async function listGoalRunUnresolvedActionsVisibleTo(
  client: PoolClient,
  workspaceId: string,
  viewer: GoalViewer,
  goalRunId: string,
): Promise<readonly UnresolvedGoalAction[]> {
  await getGoalRunVisibleTo(client, workspaceId, viewer, goalRunId);
  return listGoalRunUnresolvedActions(client, workspaceId, goalRunId);
}
