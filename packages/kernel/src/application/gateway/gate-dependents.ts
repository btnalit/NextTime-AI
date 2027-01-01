import type { GatekeeperDetachPreviewWire } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { listGatekeeperGrants } from '../../governance/capability/index.js';
import { listPublishedOperationsForGatekeepers } from '../../governance/gatekeepers/index.js';
import { listGateAutoApprovals } from '../../governance/policy/index.js';
import { shownFreeText } from '../../governance/redaction/index.js';
import { findOpenGateAddressChange } from '../gates/index.js';
import { statementLine } from '../goal/index.js';

/**
 * application/gateway/gate-dependents (C-011): what in a workspace depends on one gate — what
 * `preview_gatekeeper_detach` shows its owner before they detach it
 * (`GatekeeperDetachPreviewWireSchema` says what each list means).
 *
 * Only what names the gate is found: a Worker by its `gates`, a Procedure or a plan by a step on the
 * gate (an Operation of it, a check that asks it, a scope that lists it) or on a Worker version that
 * declares it. Observation needs no declaration, so a Worker that reads the gate without declaring
 * it is not found, and neither is anything outside the workspace. A Skill names no gate at all; see
 * {@link textNamesOperation}.
 *
 * Every read here is the owner's: the published catalog, every scheduled task and every goal are
 * theirs to read.
 */

export type GateDependents = Omit<
  GatekeeperDetachPreviewWire,
  'gatekeeperId' | 'name' | 'previewDigest'
>;

/** The requests awaiting a decision the preview lists; it counts them all. */
const LISTED_PENDING_REQUESTS = 20;

/** Whether `json` holds the gate's id as a whole string — `$2` is the id. In a plan, a Procedure's
 *  steps or a Worker's `gates` such a string is the gate, whichever field carries it. */
const namesGate = (json: string) =>
  `position(to_jsonb($2::text)::text in lower((${json})::text)) > 0`;

/** The Worker versions that declare the gate, whatever their status: what a step pins may have been
 *  deprecated since. */
const GATE_WORKERS = `gate_workers as (
  select id, version, status, definition ->> 'name' as name, definition -> 'skills' as skills
    from worker_definitions
   where workspace_id = $1 and kind = 'worker' and ${namesGate("definition -> 'gates'")}
)`;

const GATE_PROCEDURES = `gate_procedures as (
  select p.id, p.version, p.status, p.name
    from procedures p
   where p.workspace_id = $1
     and (${namesGate('p.steps')}
          or exists (
            select 1 from jsonb_array_elements(p.steps) step
              join gate_workers w on w.id::text = lower(step ->> 'definitionId')
                                 and w.version::text = step ->> 'version'))
)`;

interface NamedVersionRow {
  id: string;
  version: number;
  name: string | null;
}

const toNamedVersion = (row: NamedVersionRow) => ({
  id: row.id,
  version: row.version,
  name: row.name === null ? row.id : shownFreeText(row.name),
});

const byName = (a: { name: string; id: string }, b: { name: string; id: string }) =>
  a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/**
 * Whether `text` names `operationName` as an Operation: the whole name, and for a name that is a
 * plain word (`list`) only where it is written as one — after a gate's name and a dot
 * (`docker.list`), or as code.
 */
export function textNamesOperation(text: string, operationName: string): boolean {
  const name = operationName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const plainWord = /^[a-z]+$/i.test(operationName);
  return new RegExp(
    plainWord ? `(?:\`|[\\w-]\\.)${name}(?![\\w-])` : `(?<![\\w-])${name}(?![\\w-])`,
  ).test(text);
}

async function readWorkersAndSkills(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
  operationNames: readonly string[],
): Promise<Pick<GateDependents, 'workers' | 'skills'>> {
  const workers = await client.query<NamedVersionRow & { skills: unknown }>(
    `with ${GATE_WORKERS}
     select distinct on (id) id, version, name, skills from gate_workers
      where status = 'published' order by id, version desc`,
    [workspaceId, gatekeeperId],
  );
  const mounted = new Set(
    workers.rows.flatMap((row) =>
      Array.isArray(row.skills) ? row.skills.filter((ref) => typeof ref === 'string') : [],
    ),
  );
  const published = await client.query<NamedVersionRow & { name: string; markdown: string }>(
    `select distinct on (id) id, version, name, markdown from skills
      where workspace_id = $1 and status = 'published' order by id, version desc`,
    [workspaceId],
  );
  return {
    workers: workers.rows.map(toNamedVersion).sort(byName),
    skills: published.rows
      .flatMap((row) => {
        const relation =
          mounted.has(row.id) || mounted.has(row.name)
            ? ('worker' as const)
            : operationNames.some((name) => textNamesOperation(row.markdown, name))
              ? ('text' as const)
              : null;
        return relation ? [{ ...toNamedVersion(row), relation }] : [];
      })
      .sort(byName),
  };
}

async function readProceduresAndTasks(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<Pick<GateDependents, 'procedures' | 'scheduledTasks'>> {
  const procedures = await client.query<NamedVersionRow>(
    `with ${GATE_WORKERS}, ${GATE_PROCEDURES}
     select distinct on (id) id, version, name from gate_procedures
      where status = 'published' order by id, version desc`,
    [workspaceId, gatekeeperId],
  );
  const tasks = await client.query<{ id: string; name: string; status: 'active' | 'paused' }>(
    `with ${GATE_WORKERS}, ${GATE_PROCEDURES}
     select t.id, r.name, t.status
       from triggers t
       join trigger_revisions r
         on r.workspace_id = t.workspace_id and r.trigger_id = t.id and r.revision = t.revision
      where t.workspace_id = $1 and t.status in ('active', 'paused')
        and (exists (select 1 from gate_procedures p
                      where p.id = r.procedure_id and p.version = r.procedure_version)
             or exists (select 1 from gate_workers w
                         where w.id = r.worker_definition_id and w.version = r.worker_version))`,
    [workspaceId, gatekeeperId],
  );
  return {
    procedures: procedures.rows.map(toNamedVersion).sort(byName),
    scheduledTasks: tasks.rows
      .map((row) => ({ id: row.id, name: shownFreeText(row.name), status: row.status }))
      .sort(byName),
  };
}

/** A step whose `spec.gates` replaces its Worker's own (`WorkerSpecSchema`) counts by what the
 *  spec lists, not by what the Worker declares. */
async function readGoals(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<GateDependents['goals']> {
  const goals = await client.query<{ id: string; statement: string }>(
    `with ${GATE_WORKERS}
     select g.id, g.statement
       from goal_runs g
       join plan_revisions r
         on r.workspace_id = g.workspace_id and r.goal_run_id = g.id
        and r.revision = g.current_revision
      where g.workspace_id = $1 and g.status not in ('completed', 'cancelled', 'failed')
        and (${namesGate('r.plan')}
             or exists (
               select 1 from jsonb_array_elements(r.plan -> 'steps') step
                 join gate_workers w on w.id::text = lower(step -> 'worker' ->> 'definitionId')
                                    and w.version::text = step -> 'worker' ->> 'version'
                where step -> 'spec' -> 'gates' is null))
      order by g.created_at, g.id`,
    [workspaceId, gatekeeperId],
  );
  return goals.rows.map((row) => ({ id: row.id, statement: statementLine(row.statement).text }));
}

async function readUnfinishedRequests(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<GateDependents['actionRequests']> {
  const counts = await client.query<{ pending: string; approved: string; executing: string }>(
    `select count(*) filter (where status = 'pending_approval') as pending,
            count(*) filter (where status in ('approved', 'auto_approved')) as approved,
            count(*) filter (where status = 'executing') as executing
       from action_requests where workspace_id = $1 and gatekeeper_id = $2`,
    [workspaceId, gatekeeperId],
  );
  const pending = await client.query<{
    id: string;
    action_kind: string;
    requested_by_name: string;
    requested_at: Date;
  }>(
    `select a.id, a.action_kind, p.display_name as requested_by_name, a.requested_at
       from action_requests a
       join principals p on p.workspace_id = a.workspace_id and p.id = a.on_behalf_of
      where a.workspace_id = $1 and a.gatekeeper_id = $2 and a.status = 'pending_approval'
      order by a.requested_at, a.id limit ${LISTED_PENDING_REQUESTS}`,
    [workspaceId, gatekeeperId],
  );
  const row = counts.rows[0];
  return {
    pendingCount: Number(row?.pending ?? 0),
    pending: pending.rows.map((request) => ({
      id: request.id,
      operationName: request.action_kind,
      requestedByName: request.requested_by_name,
      requestedAt: request.requested_at.toISOString(),
    })),
    approvedCount: Number(row?.approved ?? 0),
    executingCount: Number(row?.executing ?? 0),
  };
}

/** Everything the preview lists of `gatekeeperId` but its name and digest. */
export async function readGateDependents(
  client: PoolClient,
  workspaceId: string,
  gatekeeperId: string,
): Promise<GateDependents> {
  const published = await listPublishedOperationsForGatekeepers(client, workspaceId, [
    gatekeeperId,
  ]);
  const operations = [...new Set(published.map((row) => row.name))].sort();
  const grants = await listGatekeeperGrants(client, workspaceId, gatekeeperId);
  const holders = await client.query<{ id: string; display_name: string }>(
    'select id, display_name from principals where workspace_id = $1 and id = any($2::uuid[])',
    [workspaceId, grants.map((grant) => grant.principalId)],
  );
  const nameOf = new Map(holders.rows.map((row) => [row.id, row.display_name]));
  return {
    operations,
    grants: grants.map(({ principalId }) => ({
      principalId,
      name: nameOf.get(principalId) ?? principalId,
    })),
    autoApprovedOperations: [...(await listGateAutoApprovals(client, workspaceId, gatekeeperId))],
    ...(await readWorkersAndSkills(client, workspaceId, gatekeeperId, operations)),
    ...(await readProceduresAndTasks(client, workspaceId, gatekeeperId)),
    goals: await readGoals(client, workspaceId, gatekeeperId),
    actionRequests: await readUnfinishedRequests(client, workspaceId, gatekeeperId),
    addressChangePending:
      (await findOpenGateAddressChange(client, workspaceId, gatekeeperId)) !== null,
  };
}
