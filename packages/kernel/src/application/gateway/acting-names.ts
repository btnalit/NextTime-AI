import type { PoolClient } from 'pg';
import { shownFreeText } from '../../governance/redaction/index.js';
import type { AuditRecordRow } from '../../substrate/audit/index.js';

/**
 * application/gateway/acting-names (legacy 666): the name of what an audit row's act came through,
 * where that has one a person would know it by — the Worker a Worker run's Handle ran (its Task's
 * WorkerDefinition, at the version the Task pinned) and the service account a service Handle
 * belongs to (its Principal's `display_name`) — and, C-006 TR3, the scheduled task (Trigger) a
 * `trigger` row was written for, by the name it had in the revision that run ran under (the run is
 * the payload's `fromTrigger`, `writeAudit`). Every other channel names no one but the person the
 * row's actor already is (their own session, their entry agent, their admin agent, their own
 * client's Handle) or no one at all (the platform's background work), so it has no name here.
 *
 * One query for a whole page, never one per row, read inside the caller's workspace transaction
 * (the same RLS every table it reads already has). A session it cannot place — gone, or another
 * workspace's — has no name, and the row still says what it came through. A draft WorkerDefinition
 * names nothing (review of #1038): a draft is its proposer's alone, and no auditor reads its name
 * here even if a Task ever came to pin one.
 */
export async function actingNamesOf(
  client: PoolClient,
  workspaceId: string,
  rows: readonly AuditRecordRow[],
): Promise<ReadonlyMap<string, string>> {
  const [sessions, triggers] = await Promise.all([
    sessionNamesOf(client, workspaceId, rows),
    triggerNamesOf(client, workspaceId, rows),
  ]);
  return new Map([...sessions, ...triggers]);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The run a `trigger` row names (`payload.fromTrigger.triggerRunId`), or `null`. */
function triggerRunOf(row: AuditRecordRow): string | null {
  if (row.actingThrough !== 'trigger') return null;
  const from = row.payload.fromTrigger;
  if (from === null || typeof from !== 'object') return null;
  const runId = (from as Record<string, unknown>).triggerRunId;
  return typeof runId === 'string' && UUID.test(runId) ? runId : null;
}

/** C-006 TR3: each `trigger` row's run → the Trigger's name in the revision the run ran under,
 *  shown as the Trigger's own read shows it (`shownFreeText`, `application/trigger/views.ts`). */
async function triggerNamesOf(
  client: PoolClient,
  workspaceId: string,
  rows: readonly AuditRecordRow[],
): Promise<ReadonlyMap<string, string>> {
  const runIds = [...new Set(rows.flatMap((row) => triggerRunOf(row) ?? []))];
  if (runIds.length === 0) return new Map();
  const result = await client.query<{ id: string; name: string }>(
    `select tr.id::text as id, r.name
       from trigger_runs tr
       join trigger_revisions r
         on r.workspace_id = tr.workspace_id
        and r.trigger_id = tr.trigger_id
        and r.revision = tr.revision
      where tr.workspace_id = $1 and tr.id = any($2::uuid[])`,
    [workspaceId, runIds],
  );
  const names = new Map<string, string>();
  for (const row of result.rows) {
    if (row.name.trim() !== '') names.set(`trigger-run:${row.id}`, shownFreeText(row.name));
  }
  return names;
}

async function sessionNamesOf(
  client: PoolClient,
  workspaceId: string,
  rows: readonly AuditRecordRow[],
): Promise<ReadonlyMap<string, string>> {
  const sessionIds = [
    ...new Set(
      rows.flatMap((row) =>
        row.actingSessionId !== null &&
        (row.actingThrough === 'worker_handle' || row.actingThrough === 'service_handle')
          ? [row.actingSessionId]
          : [],
      ),
    ),
  ];
  if (sessionIds.length === 0) return new Map();
  const result = await client.query<{ id: string; name: string | null }>(
    `select s.id::text as id,
            case s.kind
              when 'worker_run' then (
                select wd.definition ->> 'name'
                  from worker_runs wr
                  join tasks t on t.workspace_id = wr.workspace_id and t.id = wr.task_id
                  join worker_definitions wd
                    on wd.workspace_id = t.workspace_id
                   and wd.id = t.worker_definition_id
                   and wd.version = t.worker_definition_version
                   and wd.status <> 'draft'
                 where wr.workspace_id = s.workspace_id and wr.session_id = s.id
                 limit 1
              )
              when 'service' then (
                select p.display_name
                  from principals p
                 where p.workspace_id = s.workspace_id and p.id = s.principal_id
              )
            end as name
       from sessions s
      where s.workspace_id = $1 and s.id = any($2::uuid[])`,
    [workspaceId, sessionIds],
  );
  const names = new Map<string, string>();
  for (const row of result.rows) {
    if (typeof row.name === 'string' && row.name.trim() !== '') names.set(row.id, row.name);
  }
  return names;
}

/** The name {@link actingNamesOf} found for `row`, or `null`. */
export function actingNameOf(
  names: ReadonlyMap<string, string>,
  row: AuditRecordRow,
): string | null {
  const runId = triggerRunOf(row);
  if (runId !== null) return names.get(`trigger-run:${runId}`) ?? null;
  return row.actingSessionId === null ? null : (names.get(row.actingSessionId) ?? null);
}
