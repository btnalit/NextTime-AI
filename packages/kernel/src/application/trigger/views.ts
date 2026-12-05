import type {
  GoalBudget,
  GoalRunStatus,
  TriggerActionWire,
  TriggerDetailWire,
  TriggerRevisionWire,
  TriggerRunCause,
  TriggerRunFailure,
  TriggerRunOutcome,
  TriggerRunSkipReason,
  TriggerRunWire,
  TriggerSchedule,
  TriggerSchedulePreviewWire,
  TriggerStatus,
  TriggerWire,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { shownFreeText } from '../../governance/redaction/index.js';
import { procedureParametersAsRead } from '../goal/index.js';
import { TriggerError, triggerNotFound } from './errors.js';
import { checkSchedule, nextRunTimes } from './schedule.js';
import {
  REVISION_COLUMNS,
  TRIGGER_COLUMNS,
  type TriggerRevisionDbRow,
  type TriggerRevisionRow,
  type TriggerRow,
  mapRevisionRow,
  mapTriggerRow,
  readTrigger,
} from './store.js';

/**
 * application/trigger/views (C-006 TR2): who may read a scheduled task (Trigger), and every read of
 * one as `wire/trigger.ts` shapes it — the reads (`list_triggers`, `get_trigger`,
 * `list_trigger_runs`, `preview_trigger_schedule`) and what every change answers and pushes
 * (`trigger.updated`), so a push carries exactly what a read returns.
 *
 * Who reads what (the TR1 contract): an operator or a workspace owner, on the human channel, every
 * Trigger of the workspace; anyone else — and a Handle, whoever its obo — only their own. One the
 * viewer may not read is not found, exactly like an unknown id.
 *
 * Free text is read as every read shows it (legacy 420): the name and a Procedure's name through
 * `shownFreeText`, the parameters as a goal's Procedure parameters read (`procedureParametersAsRead`
 * — a suspected credential masked). None should hold one: a change refuses it as it is written.
 */

export interface TriggerViewer {
  readonly principalId: string;
  /** Every Trigger of the workspace (an operator or owner on the human channel), else their own. */
  readonly seesEveryTrigger: boolean;
}

export function triggerVisibleTo(viewer: TriggerViewer, trigger: TriggerRow): boolean {
  return viewer.seesEveryTrigger || trigger.createdBy === viewer.principalId;
}

/** The Trigger, or not found when there is none `viewer` may read. */
export async function getTriggerRowVisibleTo(
  client: PoolClient,
  workspaceId: string,
  viewer: TriggerViewer,
  triggerId: string,
): Promise<TriggerRow> {
  const trigger = await readTrigger(client, workspaceId, triggerId);
  if (!trigger || !triggerVisibleTo(viewer, trigger)) throw triggerNotFound(triggerId);
  return trigger;
}

// -------------------------------------------------------------------------------------------
// Projections
// -------------------------------------------------------------------------------------------

/** A revision row with its Procedure's name as it reads now (`null`: not a Procedure, or not
 *  readable — the id is shown then, as a goal's plan source shows it). */
type RevisionWithName = TriggerRevisionRow & { readonly procedureName: string | null };

const REVISION_WITH_NAME = `${REVISION_COLUMNS}, pr.name as procedure_name`;
const PROCEDURE_JOIN = `left join procedures pr
  on pr.workspace_id = r.workspace_id and pr.id = r.procedure_id and pr.version = r.procedure_version`;

function mapRevisionWithName(
  row: TriggerRevisionDbRow & { procedure_name: string | null },
): RevisionWithName {
  return { ...mapRevisionRow(row), procedureName: row.procedure_name };
}

function toWireSchedule(schedule: TriggerSchedule): TriggerSchedule {
  return schedule.kind === 'cron'
    ? {
        kind: 'cron',
        expression: schedule.expression,
        timezone: schedule.timezone,
        ...(schedule.endsAt !== undefined ? { endsAt: schedule.endsAt } : {}),
      }
    : { kind: 'once', at: schedule.at, timezone: schedule.timezone };
}

function toWireAction(revision: RevisionWithName): TriggerActionWire {
  const { action } = revision;
  if (action.kind === 'prompt') {
    return {
      kind: 'prompt',
      text: shownFreeText(action.text),
      workerDefinitionId: action.workerDefinitionId,
      workerVersion: action.workerVersion,
    };
  }
  return {
    kind: 'procedure',
    procedureId: action.procedureId,
    version: action.version,
    procedureName: shownFreeText(revision.procedureName ?? action.procedureId),
    parameters: action.parameters ? procedureParametersAsRead(action.parameters) : null,
  };
}

function definitionWire(revision: RevisionWithName) {
  return {
    name: shownFreeText(revision.name),
    schedule: toWireSchedule(revision.schedule),
    action: toWireAction(revision),
    readOnly: revision.readOnly,
    budget: { ...revision.budget },
    pauseAfterFailures: revision.pauseAfterFailures,
  };
}

function toWireRevision(revision: RevisionWithName): TriggerRevisionWire {
  return {
    revision: revision.revision,
    status: revision.status,
    ...definitionWire(revision),
    author: revision.author,
    createdAt: revision.createdAt.toISOString(),
    expiresAt: revision.expiresAt ? revision.expiresAt.toISOString() : null,
    decidedAt: revision.decidedAt ? revision.decidedAt.toISOString() : null,
  };
}

interface LastRunDbRow {
  trigger_id: string;
  id: string;
  scheduled_for: Date;
  outcome: TriggerRunOutcome;
  skip_reason: TriggerRunSkipReason | null;
  failure: TriggerRunFailure | null;
  goal_run_id: string | null;
}

/**
 * `TriggerWire` for each of `triggers`, in their order — the definition fields from the revision in
 * force (for one only proposed, the proposal: its latest revision), the proposal waiting beside it,
 * its latest run. Four queries whatever the page size.
 */
export async function toWireTriggers(
  client: PoolClient,
  workspaceId: string,
  triggers: readonly TriggerRow[],
): Promise<TriggerWire[]> {
  if (triggers.length === 0) return [];
  const ids = triggers.map((trigger) => trigger.id);
  const definitions = await client.query<TriggerRevisionDbRow & { procedure_name: string | null }>(
    `select distinct on (r.trigger_id) ${REVISION_WITH_NAME}
       from trigger_revisions r
       join triggers t on t.workspace_id = r.workspace_id and t.id = r.trigger_id
       ${PROCEDURE_JOIN}
      where r.workspace_id = $1 and r.trigger_id = any($2::uuid[])
        and (t.revision is null or r.revision = t.revision)
      order by r.trigger_id, r.revision desc`,
    [workspaceId, ids],
  );
  const pending = await client.query<{ trigger_id: string; revision: number }>(
    `select trigger_id, max(revision) as revision from trigger_revisions
      where workspace_id = $1 and trigger_id = any($2::uuid[]) and status = 'proposed'
      group by trigger_id`,
    [workspaceId, ids],
  );
  const lastRuns = await client.query<LastRunDbRow>(
    `select distinct on (trigger_id) trigger_id, id, scheduled_for, outcome, skip_reason, failure,
            goal_run_id
       from trigger_runs
      where workspace_id = $1 and trigger_id = any($2::uuid[])
      order by trigger_id, scheduled_for desc, id desc`,
    [workspaceId, ids],
  );
  const definitionOf = new Map(
    definitions.rows.map((row) => [row.trigger_id, mapRevisionWithName(row)]),
  );
  const pendingOf = new Map(pending.rows.map((row) => [row.trigger_id, row.revision]));
  const lastRunOf = new Map(lastRuns.rows.map((row) => [row.trigger_id, row]));
  return triggers.map((trigger) => {
    const definition = definitionOf.get(trigger.id);
    // goal/0021: a Trigger has a revision by the end of the transaction that writes it.
    if (!definition) throw new Error(`trigger ${trigger.id} has no revision to read`);
    const lastRun = lastRunOf.get(trigger.id);
    return {
      id: trigger.id,
      status: trigger.status,
      pauseReason: trigger.pauseReason,
      pausedBy: trigger.pausedBy,
      pausedByAuthority: trigger.pausedByAuthority,
      createdBy: trigger.createdBy,
      revision: trigger.revision,
      pendingRevision: pendingOf.get(trigger.id) ?? null,
      ...definitionWire(definition),
      chatId: trigger.chatId,
      nextRunAt: trigger.nextRunAt ? trigger.nextRunAt.toISOString() : null,
      consecutiveFailures: trigger.consecutiveFailures,
      lastRun: lastRun
        ? {
            id: lastRun.id,
            scheduledFor: lastRun.scheduled_for.toISOString(),
            outcome: lastRun.outcome,
            skipReason: lastRun.skip_reason,
            failure: lastRun.failure,
            goalRunId: lastRun.goal_run_id,
          }
        : null,
      createdAt: trigger.createdAt.toISOString(),
      updatedAt: trigger.updatedAt.toISOString(),
      endedAt: trigger.endedAt ? trigger.endedAt.toISOString() : null,
    };
  });
}

export async function toWireTrigger(
  client: PoolClient,
  workspaceId: string,
  trigger: TriggerRow,
): Promise<TriggerWire> {
  const [wire] = await toWireTriggers(client, workspaceId, [trigger]);
  if (!wire) throw new Error(`trigger ${trigger.id}: no wire projection`);
  return wire;
}

// -------------------------------------------------------------------------------------------
// Reads
// -------------------------------------------------------------------------------------------

/** `get_trigger`: the Trigger and every revision of it, newest first. */
export async function getTriggerVisibleTo(
  client: PoolClient,
  workspaceId: string,
  viewer: TriggerViewer,
  triggerId: string,
): Promise<TriggerDetailWire> {
  const trigger = await getTriggerRowVisibleTo(client, workspaceId, viewer, triggerId);
  const revisions = await client.query<TriggerRevisionDbRow & { procedure_name: string | null }>(
    `select ${REVISION_WITH_NAME} from trigger_revisions r ${PROCEDURE_JOIN}
      where r.workspace_id = $1 and r.trigger_id = $2
      order by r.revision desc`,
    [workspaceId, triggerId],
  );
  return {
    ...(await toWireTrigger(client, workspaceId, trigger)),
    revisions: revisions.rows.map((row) => toWireRevision(mapRevisionWithName(row))),
  };
}

/** One revision as `get_trigger` lists it (`null`: no such revision) — `propose_trigger`'s answer
 *  (TR3c). No visibility check: the caller already holds the Trigger. */
export async function readRevisionWire(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
  revision: number,
): Promise<TriggerRevisionWire | null> {
  const result = await client.query<TriggerRevisionDbRow & { procedure_name: string | null }>(
    `select ${REVISION_WITH_NAME} from trigger_revisions r ${PROCEDURE_JOIN}
      where r.workspace_id = $1 and r.trigger_id = $2 and r.revision = $3`,
    [workspaceId, triggerId, revision],
  );
  const row = result.rows[0];
  return row ? toWireRevision(mapRevisionWithName(row)) : null;
}

// Keyset cursors — the `(date_trunc('milliseconds', <time>), id)` shape, `desc`, that `list_goals`
// uses (application/goal/views.ts), a private copy like the others. A cursor that does not parse
// reads as "no cursor" (the first page), never a 500 — the same convention.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(
  cursor: string | undefined,
): { readonly at: string; readonly id: string } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const sepIndex = decoded.lastIndexOf('|');
    if (sepIndex < 0) return null;
    const at = decoded.slice(0, sepIndex);
    const id = decoded.slice(sepIndex + 1);
    if (!at || Number.isNaN(Date.parse(at)) || !UUID_PATTERN.test(id)) return null;
    return { at, id };
  } catch {
    return null;
  }
}

export interface PageOptions {
  readonly defaultLimit: number;
  readonly maxLimit: number;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
  readonly truncated?: true;
}

function pageLimit(
  limit: number | undefined,
  options: PageOptions,
): { limit: number; truncated?: true } {
  const requested = limit ?? options.defaultLimit;
  return {
    limit: Math.min(Math.max(requested, 1), options.maxLimit),
    ...(requested > options.maxLimit ? { truncated: true as const } : {}),
  };
}

/** Listed only when `status` asks for them: the ones that will never fire again or never did. */
const HIDDEN_UNLESS_ASKED: readonly TriggerStatus[] = ['deleted', 'discarded'];

export interface ListTriggersFilter {
  readonly status?: readonly TriggerStatus[];
  /** Only this creator's. For a viewer who sees only their own, any other lists nothing — a filter
   *  narrows what the viewer may see, never widens it. */
  readonly createdBy?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

/** `list_triggers`: the Triggers `viewer` may read, newest first. */
export async function listTriggersVisibleTo(
  client: PoolClient,
  workspaceId: string,
  viewer: TriggerViewer,
  filter: ListTriggersFilter,
  options: PageOptions,
): Promise<Page<TriggerWire>> {
  const { limit, truncated } = pageLimit(filter.limit, options);
  const truncatedField = truncated !== undefined ? { truncated } : {};
  const creator = viewer.seesEveryTrigger ? filter.createdBy : viewer.principalId;
  if (creator !== undefined && filter.createdBy !== undefined && filter.createdBy !== creator) {
    return { items: [], ...truncatedField };
  }
  const cursor = decodeCursor(filter.cursor);
  const result = await client.query<Parameters<typeof mapTriggerRow>[0]>(
    `select ${TRIGGER_COLUMNS} from triggers
      where workspace_id = $1
        and ($2::uuid is null or created_by = $2::uuid)
        and (case when $3::text[] is null then status <> all($4::text[])
                  else status = any($3::text[]) end)
        and (
          $5::timestamptz is null
          or (date_trunc('milliseconds', created_at), id) < ($5::timestamptz, $6::uuid)
        )
      order by date_trunc('milliseconds', created_at) desc, id desc
      limit $7`,
    [
      workspaceId,
      creator ?? null,
      filter.status === undefined ? null : [...filter.status],
      [...HIDDEN_UNLESS_ASKED],
      cursor?.at ?? null,
      cursor?.id ?? null,
      limit + 1,
    ],
  );
  const rows = result.rows.map(mapTriggerRow);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : undefined;
  return {
    items: await toWireTriggers(client, workspaceId, page),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...truncatedField,
  };
}

interface TriggerRunDbRow {
  id: string;
  trigger_id: string;
  revision: number;
  cause: TriggerRunCause;
  scheduled_for: Date;
  fired_at: Date;
  outcome: TriggerRunOutcome;
  skip_reason: TriggerRunSkipReason | null;
  failure: TriggerRunFailure | null;
  goal_run_id: string | null;
  goal_status: GoalRunStatus | null;
}

export interface ListTriggerRunsFilter {
  readonly outcome?: readonly TriggerRunOutcome[];
  readonly limit?: number;
  readonly cursor?: string;
}

function toWireRun(row: TriggerRunDbRow): TriggerRunWire {
  return {
    id: row.id,
    triggerId: row.trigger_id,
    revision: row.revision,
    cause: row.cause,
    scheduledFor: row.scheduled_for.toISOString(),
    firedAt: row.fired_at.toISOString(),
    outcome: row.outcome,
    skipReason: row.skip_reason,
    failure: row.failure,
    goalRunId: row.goal_run_id,
    goalStatus: row.goal_status,
  };
}

/** One run as `list_trigger_runs` shows it, its goal's status as of this read (`null`: no such
 *  run) — for the push that follows a run (C-006 TR3, `trigger.run`) and `run_trigger_now`'s
 *  answer. No visibility check: the caller already holds the Trigger. */
export async function readTriggerRunWire(
  client: PoolClient,
  workspaceId: string,
  runId: string,
): Promise<TriggerRunWire | null> {
  const result = await client.query<TriggerRunDbRow>(
    `select tr.id, tr.trigger_id, tr.revision, tr.cause, tr.scheduled_for, tr.fired_at,
            tr.outcome, tr.skip_reason, tr.failure, tr.goal_run_id, g.status as goal_status
       from trigger_runs tr
       left join goal_runs g on g.workspace_id = tr.workspace_id and g.id = tr.goal_run_id
      where tr.workspace_id = $1 and tr.id = $2`,
    [workspaceId, runId],
  );
  const row = result.rows[0];
  return row ? toWireRun(row) : null;
}

/** `list_trigger_runs`: one Trigger's runs, newest scheduled time first, each with its goal's
 *  status as of this read. */
export async function listTriggerRunsVisibleTo(
  client: PoolClient,
  workspaceId: string,
  viewer: TriggerViewer,
  triggerId: string,
  filter: ListTriggerRunsFilter,
  options: PageOptions,
): Promise<Page<TriggerRunWire>> {
  await getTriggerRowVisibleTo(client, workspaceId, viewer, triggerId);
  const { limit, truncated } = pageLimit(filter.limit, options);
  const cursor = decodeCursor(filter.cursor);
  const result = await client.query<TriggerRunDbRow>(
    `select tr.id, tr.trigger_id, tr.revision, tr.cause, tr.scheduled_for, tr.fired_at,
            tr.outcome, tr.skip_reason, tr.failure, tr.goal_run_id, g.status as goal_status
       from trigger_runs tr
       left join goal_runs g on g.workspace_id = tr.workspace_id and g.id = tr.goal_run_id
      where tr.workspace_id = $1 and tr.trigger_id = $2
        and ($3::text[] is null or tr.outcome = any($3::text[]))
        and (
          $4::timestamptz is null
          or (date_trunc('milliseconds', tr.scheduled_for), tr.id) < ($4::timestamptz, $5::uuid)
        )
      order by date_trunc('milliseconds', tr.scheduled_for) desc, tr.id desc
      limit $6`,
    [
      workspaceId,
      triggerId,
      filter.outcome === undefined ? null : [...filter.outcome],
      cursor?.at ?? null,
      cursor?.id ?? null,
      limit + 1,
    ],
  );
  const page = result.rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    result.rows.length > limit && last ? encodeCursor(last.scheduled_for, last.id) : undefined;
  return {
    items: page.map(toWireRun),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
  };
}

/** `preview_trigger_schedule`: the next `count` times `schedule` fires after `now`, refused (400
 *  `invalid_params`) as `create_trigger` would refuse it, and the platform's two bounds a form
 *  shows — its shortest interval and (TR3b) a `prompt` Trigger's budget for each run. */
export function previewTriggerSchedule(
  schedule: TriggerSchedule,
  count: number,
  now: Date,
  platform: { readonly minIntervalMinutes: number; readonly promptBudget: GoalBudget },
): TriggerSchedulePreviewWire {
  assertScheduleAllowed(schedule, now, platform.minIntervalMinutes);
  return {
    nextRunsAt: nextRunTimes(schedule, now, count).map((at) => at.toISOString()),
    minIntervalMinutes: platform.minIntervalMinutes,
    promptBudget: { ...platform.promptBudget },
  };
}

/** Throws 400 `invalid_params` with every problem `checkSchedule` finds (`details.problems`, each
 *  `schedule.<field>: <why>`). */
export function assertScheduleAllowed(
  schedule: TriggerSchedule,
  now: Date,
  minIntervalMinutes: number,
): void {
  const problems = checkSchedule(schedule, now, minIntervalMinutes);
  if (problems.length === 0) return;
  throw scheduleProblemsError(
    problems.map((problem) => `${problem.path.join('.')}: ${problem.message}`),
  );
}

function scheduleProblemsError(problems: readonly string[]): TriggerError {
  return new TriggerError(
    'invalid_params',
    `the schedule cannot be a scheduled task's: ${problems.join('; ')}`,
    { problems: [...problems] },
  );
}
