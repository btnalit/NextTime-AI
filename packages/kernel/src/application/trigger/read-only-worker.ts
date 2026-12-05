import type { GoalPlan } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { readAgentProfile } from '../../governance/agent-profile/index.js';
import { isExecuteClassCapability } from '../../governance/capability/index.js';
import {
  findGoalPlannerFamily,
  findGoalReviewerFamily,
  readDefinitionContent,
} from '../task/index.js';
import { TriggerError } from './errors.js';

/**
 * application/trigger/read-only-worker (C-006 TR3b; docs/console-backend-followup-design-2026-12-03.md
 * §5.4 "哪个 Worker", §5.15): the Worker a `prompt` Trigger's runs hand its sentence to — the
 * workspace's read-only Worker, pinned (definition and version) on each revision written.
 *
 * A read-only Worker is a published worker-kind WorkerDefinition version that declares no
 * execute-class capability: its `capabilities` absent (the platform's default, which never holds
 * one) or a list without one. The packs' `ops-runner` and `knowledge-researcher` are. A run
 * narrows its step further anyway (`task/step-attempt.ts`, I-T3); this keeps a Worker written to
 * act from being handed a run that can only look. The goal planner's and the goal reviewer's
 * families are the platform's own and never run a step (`goal/plan.ts`'s plan check), so neither
 * is one.
 *
 * Which one (`pinReadOnlyWorker`), when the workspace has several: the one the revision in force
 * pins, while it still is one (a change keeps the Worker its runs have had); else the newest
 * version of the same definition published now (a pack's new version replaced it); else, of the
 * definition published first in the workspace (then by id), its newest published version —
 * publishing a version leaves the ones before it published, so "first published" alone would pin
 * a definition's oldest (#493 on #1723). Never one the creator's AgentProfile excludes — its step
 * would be refused at every run. None: 409 `no_read_only_worker`.
 */

export interface ReadOnlyWorkerRef {
  readonly definitionId: string;
  readonly version: number;
}

interface PublishedWorkerRow {
  id: string;
  version: number;
  definition: unknown;
}

function declaresNoExecute(definition: unknown): boolean {
  const { capabilities } = readDefinitionContent(definition);
  return capabilities === undefined || !capabilities.some(isExecuteClassCapability);
}

/** The workspace's read-only Workers the creator's AgentProfile does not exclude: definitions in
 *  the order they were first published (then by id), each one's newest version first. */
async function readOnlyWorkers(
  client: PoolClient,
  workspaceId: string,
  creatorId: string,
): Promise<readonly ReadOnlyWorkerRef[]> {
  const result = await client.query<PublishedWorkerRow>(
    `select id, version, definition from worker_definitions
      where workspace_id = $1 and kind = 'worker' and status = 'published'
      order by min(published_at) over (partition by id) nulls last, id, version desc`,
    [workspaceId],
  );
  const excluded = new Set(
    (await readAgentProfile(client, workspaceId, creatorId))?.excludedWorkerDefinitions ?? [],
  );
  for (const family of [
    await findGoalPlannerFamily(client, workspaceId),
    await findGoalReviewerFamily(client, workspaceId),
  ]) {
    if (family !== null) excluded.add(family);
  }
  return result.rows
    .filter((row) => !excluded.has(row.id) && declaresNoExecute(row.definition))
    .map((row) => ({ definitionId: row.id, version: row.version }));
}

/** Whether `ref` is still one of the workspace's read-only Workers for this creator — what a run
 *  checks before it starts (`fire.ts`: otherwise `target_unpublished`, and the Trigger pauses). */
export async function isReadOnlyWorkerNow(
  client: PoolClient,
  workspaceId: string,
  creatorId: string,
  ref: ReadOnlyWorkerRef,
): Promise<boolean> {
  return (await readOnlyWorkers(client, workspaceId, creatorId)).some(
    (worker) => worker.definitionId === ref.definitionId && worker.version === ref.version,
  );
}

/** The Worker a revision written now pins — see the module comment. */
export async function pinReadOnlyWorker(
  client: PoolClient,
  workspaceId: string,
  creatorId: string,
  current: ReadOnlyWorkerRef | null,
): Promise<ReadOnlyWorkerRef> {
  const workers = await readOnlyWorkers(client, workspaceId, creatorId);
  const pinned =
    (current &&
      (workers.find(
        (worker) =>
          worker.definitionId === current.definitionId && worker.version === current.version,
      ) ??
        workers.find((worker) => worker.definitionId === current.definitionId))) ??
    workers[0];
  if (!pinned) {
    throw new TriggerError(
      'no_read_only_worker',
      'this workspace has no published read-only Worker to carry a scheduled task that hands it a sentence; a workspace owner installs one (a pack such as ops-base) first',
    );
  }
  return pinned;
}

/** The key of a `prompt` run's one step. */
export const PROMPT_STEP_KEY = 'report';

/**
 * The plan a `prompt` Trigger's run is (§5.4): one step, the pinned read-only Worker handed the
 * sentence as its input, no acceptance — so the read-only run ends reported once the step is done
 * (goal/0023). Checked as any written plan when the Trigger is made active or changed
 * (`service.ts`), and made again for each run (`fire.ts`).
 */
export function promptPlan(text: string, worker: ReadOnlyWorkerRef): GoalPlan {
  return {
    steps: [
      {
        key: PROMPT_STEP_KEY,
        worker: { definitionId: worker.definitionId, version: worker.version },
        input: text,
      },
    ],
  };
}
