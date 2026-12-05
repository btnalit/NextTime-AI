import type {
  GoalBudget,
  TriggerPauseAuthority,
  TriggerPauseReason,
  TriggerRevisionAuthor,
  TriggerRevisionStatus,
  TriggerSchedule,
  TriggerStatus,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';

/**
 * application/trigger/store (C-006 TR2): the `triggers` and `trigger_revisions` rows
 * (migrations/goal/0021) as this module reads and writes them. The database holds the invariants a
 * row can (goal/0021's guards: the edges, the hold, the revision in force); the module decides who
 * may, and when.
 */

/** A Trigger's row. `revision` is the revision in force (`null` while only proposed). */
export interface TriggerRow {
  readonly id: string;
  readonly createdBy: string;
  readonly status: TriggerStatus;
  readonly pauseReason: TriggerPauseReason | null;
  readonly pausedBy: string | null;
  readonly pausedByAuthority: TriggerPauseAuthority | null;
  readonly revision: number | null;
  readonly chatId: string | null;
  readonly nextRunAt: Date | null;
  readonly consecutiveFailures: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly endedAt: Date | null;
}

/**
 * What a revision makes a Trigger do, as stored: the Procedure version it pinned with the
 * parameters as given (`null`: none), or — a `prompt` one, TR3b — the sentence and the read-only
 * Worker version pinned when the revision was written (a proposal too, TR3c: its person confirms
 * that Worker with the rest).
 */
export type StoredTriggerAction =
  | {
      readonly kind: 'procedure';
      readonly procedureId: string;
      readonly version: number;
      readonly parameters: Readonly<Record<string, unknown>> | null;
    }
  | {
      readonly kind: 'prompt';
      readonly text: string;
      readonly workerDefinitionId: string | null;
      readonly workerVersion: number | null;
    };

/** Everything one revision holds — the group I-T4 makes a person confirm as one. */
export interface TriggerDefinition {
  readonly name: string;
  readonly schedule: TriggerSchedule;
  readonly action: StoredTriggerAction;
  readonly readOnly: boolean;
  readonly budget: GoalBudget;
  readonly pauseAfterFailures: number;
}

export interface TriggerRevisionRow extends TriggerDefinition {
  readonly triggerId: string;
  readonly revision: number;
  readonly status: TriggerRevisionStatus;
  readonly author: TriggerRevisionAuthor;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly decidedAt: Date | null;
}

export const TRIGGER_COLUMNS = `id, created_by, status, pause_reason, paused_by, paused_by_authority,
  revision, chat_id, next_run_at, consecutive_failures, created_at, updated_at, ended_at`;

interface TriggerDbRow {
  id: string;
  created_by: string;
  status: TriggerStatus;
  pause_reason: TriggerPauseReason | null;
  paused_by: string | null;
  paused_by_authority: TriggerPauseAuthority | null;
  revision: number | null;
  chat_id: string | null;
  next_run_at: Date | null;
  consecutive_failures: number;
  created_at: Date;
  updated_at: Date;
  ended_at: Date | null;
}

export function mapTriggerRow(row: TriggerDbRow): TriggerRow {
  return {
    id: row.id,
    createdBy: row.created_by,
    status: row.status,
    pauseReason: row.pause_reason,
    pausedBy: row.paused_by,
    pausedByAuthority: row.paused_by_authority,
    revision: row.revision,
    chatId: row.chat_id,
    nextRunAt: row.next_run_at,
    consecutiveFailures: row.consecutive_failures,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
  };
}

/** The revision columns, for a query that names its revision table `r`. */
export const REVISION_COLUMNS = `r.trigger_id, r.revision, r.status, r.author, r.name,
  r.schedule_kind, r.cron_expression, r.ends_at, r.once_at, r.timezone, r.action_kind,
  r.procedure_id, r.procedure_version, r.parameters, r.prompt_text, r.worker_definition_id,
  r.worker_version, r.read_only, r.budget_max_tokens, r.budget_max_steps, r.budget_max_revisions,
  r.budget_max_wall_clock_seconds, r.pause_after_failures, r.created_at, r.expires_at,
  r.decided_at`;

export interface TriggerRevisionDbRow {
  trigger_id: string;
  revision: number;
  status: TriggerRevisionStatus;
  author: TriggerRevisionAuthor;
  name: string;
  schedule_kind: 'cron' | 'once';
  cron_expression: string | null;
  ends_at: Date | null;
  once_at: Date | null;
  timezone: string;
  action_kind: 'procedure' | 'prompt';
  procedure_id: string | null;
  procedure_version: number | null;
  parameters: Record<string, unknown> | null;
  prompt_text: string | null;
  worker_definition_id: string | null;
  worker_version: number | null;
  read_only: boolean;
  // bigint: node-postgres reads it as a string.
  budget_max_tokens: string;
  budget_max_steps: number;
  budget_max_revisions: number;
  budget_max_wall_clock_seconds: number;
  pause_after_failures: number;
  created_at: Date;
  expires_at: Date | null;
  decided_at: Date | null;
}

function scheduleOf(row: TriggerRevisionDbRow): TriggerSchedule {
  if (row.schedule_kind === 'once') {
    return { kind: 'once', at: (row.once_at as Date).toISOString(), timezone: row.timezone };
  }
  return {
    kind: 'cron',
    expression: row.cron_expression as string,
    timezone: row.timezone,
    ...(row.ends_at ? { endsAt: row.ends_at.toISOString() } : {}),
  };
}

function actionOf(row: TriggerRevisionDbRow): StoredTriggerAction {
  if (row.action_kind === 'prompt') {
    return {
      kind: 'prompt',
      text: row.prompt_text as string,
      workerDefinitionId: row.worker_definition_id,
      workerVersion: row.worker_version,
    };
  }
  return {
    kind: 'procedure',
    procedureId: row.procedure_id as string,
    version: row.procedure_version as number,
    parameters: row.parameters,
  };
}

export function mapRevisionRow(row: TriggerRevisionDbRow): TriggerRevisionRow {
  return {
    triggerId: row.trigger_id,
    revision: row.revision,
    status: row.status,
    author: row.author,
    name: row.name,
    schedule: scheduleOf(row),
    action: actionOf(row),
    readOnly: row.read_only,
    budget: {
      maxTokens: Number(row.budget_max_tokens),
      maxSteps: row.budget_max_steps,
      maxRevisions: row.budget_max_revisions,
      maxWallClockSeconds: row.budget_max_wall_clock_seconds,
    },
    pauseAfterFailures: row.pause_after_failures,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
  };
}

/** The Trigger's row, locked for this transaction's change (`null`: no such Trigger). */
export async function lockTrigger(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
): Promise<TriggerRow | null> {
  const result = await client.query<TriggerDbRow>(
    `select ${TRIGGER_COLUMNS} from triggers where workspace_id = $1 and id = $2 for update`,
    [workspaceId, triggerId],
  );
  const row = result.rows[0];
  return row ? mapTriggerRow(row) : null;
}

/** C-006 TR3: the Trigger's row, locked for its scheduled run — `null` when there is none, or when
 *  another transaction holds it (a run of it already going, or a person's change: the next tick
 *  finds it again). */
export async function lockTriggerForRun(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
): Promise<TriggerRow | null> {
  const result = await client.query<TriggerDbRow>(
    `select ${TRIGGER_COLUMNS} from triggers
      where workspace_id = $1 and id = $2
        for no key update skip locked`,
    [workspaceId, triggerId],
  );
  const row = result.rows[0];
  return row ? mapTriggerRow(row) : null;
}

export async function readTrigger(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
): Promise<TriggerRow | null> {
  const result = await client.query<TriggerDbRow>(
    `select ${TRIGGER_COLUMNS} from triggers where workspace_id = $1 and id = $2`,
    [workspaceId, triggerId],
  );
  const row = result.rows[0];
  return row ? mapTriggerRow(row) : null;
}

export async function readRevision(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
  revision: number,
): Promise<TriggerRevisionRow | null> {
  const result = await client.query<TriggerRevisionDbRow>(
    `select ${REVISION_COLUMNS} from trigger_revisions r
      where r.workspace_id = $1 and r.trigger_id = $2 and r.revision = $3`,
    [workspaceId, triggerId, revision],
  );
  const row = result.rows[0];
  return row ? mapRevisionRow(row) : null;
}

/** The number the next revision of a Trigger takes (goal/0021's guard holds it to this). */
export async function nextRevisionNumber(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
): Promise<number> {
  const result = await client.query<{ last: number | null }>(
    `select max(revision) as last from trigger_revisions
      where workspace_id = $1 and trigger_id = $2`,
    [workspaceId, triggerId],
  );
  return (result.rows[0]?.last ?? 0) + 1;
}

/** Writes a person's revision, confirmed as it is written (goal/0021: `author` person ⇒
 *  `confirmed`, `decided_at` set). */
export async function insertConfirmedRevision(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
  revision: number,
  definition: TriggerDefinition,
): Promise<void> {
  await insertRevision(client, workspaceId, triggerId, revision, definition, null);
}

/** C-006 TR3c: writes an entry agent's proposal — `proposed`, waiting for its person until
 *  `expiresAt` (goal/0021: `author` entry_agent ⇔ `expires_at` set; undecided). */
export async function insertProposedRevision(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
  revision: number,
  definition: TriggerDefinition,
  expiresAt: Date,
): Promise<void> {
  await insertRevision(client, workspaceId, triggerId, revision, definition, expiresAt);
}

async function insertRevision(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
  revision: number,
  definition: TriggerDefinition,
  proposalExpiresAt: Date | null,
): Promise<void> {
  const { schedule, action, budget } = definition;
  const proposed = proposalExpiresAt !== null;
  await client.query(
    `insert into trigger_revisions (
       workspace_id, trigger_id, revision, status, author, name, schedule_kind, cron_expression,
       ends_at, once_at, timezone, action_kind, procedure_id, procedure_version, parameters,
       prompt_text, worker_definition_id, worker_version, read_only, budget_max_tokens,
       budget_max_steps, budget_max_revisions, budget_max_wall_clock_seconds,
       pause_after_failures, expires_at, decided_at
     ) values (
       $1, $2, $3, $23, $24, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14,
       $15, $16, $17, $18, $19, $20, $21, $22, $25,
       case when $23 = 'confirmed' then now() else null end
     )`,
    [
      workspaceId,
      triggerId,
      revision,
      definition.name,
      schedule.kind,
      schedule.kind === 'cron' ? schedule.expression : null,
      schedule.kind === 'cron' ? (schedule.endsAt ?? null) : null,
      schedule.kind === 'once' ? schedule.at : null,
      schedule.timezone,
      action.kind,
      action.kind === 'procedure' ? action.procedureId : null,
      action.kind === 'procedure' ? action.version : null,
      action.kind === 'procedure' && action.parameters !== null
        ? JSON.stringify(action.parameters)
        : null,
      action.kind === 'prompt' ? action.text : null,
      action.kind === 'prompt' ? action.workerDefinitionId : null,
      action.kind === 'prompt' ? action.workerVersion : null,
      definition.readOnly,
      budget.maxTokens,
      budget.maxSteps,
      budget.maxRevisions,
      budget.maxWallClockSeconds,
      definition.pauseAfterFailures,
      proposed ? 'proposed' : 'confirmed',
      proposed ? 'entry_agent' : 'person',
      proposalExpiresAt,
    ],
  );
}

/** How many of `createdBy`'s Triggers are active now. */
export async function countActiveTriggers(
  client: PoolClient,
  workspaceId: string,
  createdBy: string,
): Promise<number> {
  const result = await client.query<{ active: string }>(
    `select count(*) as active from triggers
      where workspace_id = $1 and created_by = $2 and status = 'active'`,
    [workspaceId, createdBy],
  );
  return Number(result.rows[0]?.active ?? 0);
}

/** C-006 TR3c: the proposal waiting beside a Trigger (goal/0024: at most one), or `null`. */
export async function readWaitingProposal(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
): Promise<TriggerRevisionRow | null> {
  const result = await client.query<TriggerRevisionDbRow>(
    `select ${REVISION_COLUMNS} from trigger_revisions r
      where r.workspace_id = $1 and r.trigger_id = $2 and r.status = 'proposed'`,
    [workspaceId, triggerId],
  );
  const row = result.rows[0];
  return row ? mapRevisionRow(row) : null;
}

/** C-006 TR3c: decides the waiting proposal `revision` — `confirmed`, `rejected` or `expired` —
 *  once (goal/0021's guard holds the edge; a revision no longer waiting is left as it is). */
export async function decideProposal(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
  revision: number,
  status: 'confirmed' | 'rejected' | 'expired',
): Promise<void> {
  await client.query(
    `update trigger_revisions set status = $4, decided_at = now()
      where workspace_id = $1 and trigger_id = $2 and revision = $3 and status = 'proposed'`,
    [workspaceId, triggerId, revision, status],
  );
}

/** C-006 TR3c: a `proposed` Trigger whose only proposal was turned down or expired — it never ran,
 *  and never will (goal/0024 `trigger_revisions_turned_down`). */
export async function discardTrigger(
  client: PoolClient,
  workspaceId: string,
  triggerId: string,
): Promise<void> {
  await client.query(
    `update triggers set status = 'discarded', ended_at = now(), updated_at = now()
      where workspace_id = $1 and id = $2 and status = 'proposed'`,
    [workspaceId, triggerId],
  );
}
