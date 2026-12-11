import {
  LLM_USAGE_DAILY_DEFAULT_DAYS,
  type PlatformLlmUsageDailyWire,
  type PlatformLlmUsageGroupBy,
  type PrincipalKind,
  type WorkspaceLlmUsageDailyWire,
  type WorkspaceLlmUsageGroupBy,
} from '@nexttime/shared';
import { setWorkspaceContext } from '../../adapters/db/platform-context.js';
import {
  type AssembledDailyUsage,
  type DailyUsageCell,
  type DailyUsageRow,
  assembleDailyUsage,
  readDailyUsageRows,
  readDailyUsageWindow,
  toFigures,
} from '../../governance/llm-usage/index.js';
import { readTriggerRefs } from '../goal/index.js';
import type { CapabilityHandler } from './capability-handler.js';
import { isInternalPrincipalDisplayName } from './members-handlers.js';

/**
 * CB8 (C-029, C-031; docs/console-backend-followup-design-2026-12-03.md §3.1): the two daily usage
 * reads. Both lay out `governance/llm-usage/daily.ts`'s per-workspace cells the same way; they
 * differ in whose cells and what a group is.
 *
 * - `get_llm_usage_daily`: the caller's workspace (owner only — the registry's `minRole`), split by
 *   the person each call was made for, by model, or (C-006 TR4c) by the scheduled task whose run
 *   started the goal it worked for, every other call in one `no_trigger` group.
 * - `platform_llm_usage_daily`: every workspace, each read under its own RLS context (as
 *   `platform_status`'s `llmUsage30d`), split by workspace or by model.
 */

/** What a group is, as the wire names it, without its figures. */
interface ModelGroup {
  readonly kind: 'model';
  readonly provider: string;
  readonly model: string;
}
interface MemberGroup {
  readonly kind: 'member';
  readonly principalId: string;
  readonly principalKind: PrincipalKind;
  readonly name: string | null;
  readonly internal: boolean;
}
interface TriggerGroup {
  readonly kind: 'trigger';
  readonly triggerId: string;
  readonly name: string;
}
interface NoTriggerGroup {
  readonly kind: 'no_trigger';
}
type WorkspaceSplitGroup = MemberGroup | ModelGroup | TriggerGroup | NoTriggerGroup;
interface WorkspaceGroup {
  readonly kind: 'workspace';
  readonly workspaceId: string;
  readonly name: string;
}

/** `app.principal_id` for a platform read: `llm_usage`, `capability_handles` and `principals` are
 *  workspace-only under RLS, so no Principal is needed — the nil one says so. */
const NIL_PRINCIPAL = '00000000-0000-0000-0000-000000000000';

function modelCell(row: DailyUsageRow): DailyUsageCell<ModelGroup> {
  const provider = row.provider ?? '';
  const model = row.model ?? '';
  return {
    day: row.day,
    key: JSON.stringify([provider, model]),
    group: { kind: 'model', provider, model },
    counts: row,
  };
}

/** The key of the `no_trigger` group: never a Trigger's (a uuid). */
const NO_TRIGGER_KEY = 'no_trigger';

function workspaceCell(
  row: DailyUsageRow,
  groupBy: WorkspaceLlmUsageGroupBy | null,
  triggerNames: ReadonlyMap<string, { readonly name: string }>,
): DailyUsageCell<WorkspaceSplitGroup> {
  if (groupBy === 'model') return modelCell(row);
  if (groupBy === 'trigger')
    return row.triggerId === null
      ? { day: row.day, key: NO_TRIGGER_KEY, group: { kind: 'no_trigger' }, counts: row }
      : {
          day: row.day,
          key: row.triggerId,
          group: {
            kind: 'trigger',
            triggerId: row.triggerId,
            // Every Trigger that started a run has a revision in force (goal/0021), so a name.
            name: triggerNames.get(row.triggerId)?.name ?? '',
          },
          counts: row,
        };
  if (groupBy === 'member' && row.principalId !== null) {
    const principalKind = row.principalKind as PrincipalKind;
    return {
      day: row.day,
      key: row.principalId,
      group: {
        kind: 'member',
        principalId: row.principalId,
        principalKind,
        name: row.principalName,
        // The rule `list_principals` marks an internal Principal by (members-handlers.ts).
        internal: principalKind === 'service' && isInternalPrincipalDisplayName(row.principalName),
      },
      counts: row,
    };
  }
  return { day: row.day, key: null, group: null, counts: row };
}

function toWire<G>(
  window: { readonly from: string; readonly to: string },
  assembled: AssembledDailyUsage<G>,
) {
  return {
    from: window.from,
    to: window.to,
    days: assembled.days.map((day) => ({
      date: day.date,
      ...toFigures(day.totals),
      groups: day.groups.map((entry) => ({ group: entry.group, ...toFigures(entry.counts) })),
    })),
    groups: assembled.groups.map((entry) =>
      entry.kind === 'others'
        ? { kind: 'others' as const, groupCount: entry.groupCount, ...toFigures(entry.totals) }
        : { ...entry.group, ...toFigures(entry.totals) },
    ),
    checkedAt: new Date().toISOString(),
  };
}

/** `get_llm_usage_daily`'s answer from the rows it read: each row placed in its group by `split`,
 *  a scheduled task's group named from `triggerNames` (the names in force, read for the rows'
 *  Triggers). Separate from the reads so the layout is tested without a database. */
export function workspaceLlmUsageDaily(
  window: { readonly from: string; readonly to: string },
  rows: readonly DailyUsageRow[],
  split: WorkspaceLlmUsageGroupBy | null,
  triggerNames: ReadonlyMap<string, { readonly name: string }>,
): WorkspaceLlmUsageDailyWire {
  const assembled = assembleDailyUsage(
    window,
    rows.map((row) => workspaceCell(row, split, triggerNames)),
    undefined,
    split === 'trigger' ? NO_TRIGGER_KEY : undefined,
  );
  return { ...toWire(window, assembled), groupBy: split } as WorkspaceLlmUsageDailyWire;
}

export const getLlmUsageDailyHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { days, groupBy } = params as { days?: number; groupBy?: WorkspaceLlmUsageGroupBy };
  const split = groupBy ?? null;
  const window = await readDailyUsageWindow(client, days ?? LLM_USAGE_DAILY_DEFAULT_DAYS);
  const rows = await readDailyUsageRows(client, workspaceId, window, split);
  const triggerNames =
    split === 'trigger'
      ? await readTriggerRefs(
          client,
          workspaceId,
          rows.flatMap((row) => (row.triggerId === null ? [] : [row.triggerId])),
        )
      : new Map<string, { readonly name: string }>();
  return { result: workspaceLlmUsageDaily(window, rows, split, triggerNames) };
};

export const platformLlmUsageDailyHandler: CapabilityHandler = async (
  client,
  _workspaceId,
  params,
) => {
  const { days, groupBy } = params as { days?: number; groupBy?: PlatformLlmUsageGroupBy };
  const split = groupBy ?? null;
  const window = await readDailyUsageWindow(client, days ?? LLM_USAGE_DAILY_DEFAULT_DAYS);
  const workspaces = await client.query<{ id: string; name: string }>(
    'select id, name from workspaces order by id',
  );
  const cells: DailyUsageCell<WorkspaceGroup | ModelGroup>[] = [];
  for (const workspace of workspaces.rows) {
    await setWorkspaceContext(client, workspace.id, NIL_PRINCIPAL);
    const rows = await readDailyUsageRows(
      client,
      workspace.id,
      window,
      split === 'model' ? 'model' : null,
    );
    for (const row of rows) {
      cells.push(
        split === 'model'
          ? modelCell(row)
          : split === 'workspace'
            ? {
                day: row.day,
                key: workspace.id,
                group: { kind: 'workspace', workspaceId: workspace.id, name: workspace.name },
                counts: row,
              }
            : { day: row.day, key: null, group: null, counts: row },
      );
    }
  }
  const result: PlatformLlmUsageDailyWire = {
    ...toWire(window, assembleDailyUsage(window, cells)),
    groupBy: split,
  } as PlatformLlmUsageDailyWire;
  return { result };
};
