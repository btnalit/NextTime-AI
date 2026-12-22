import type { PoolClient } from 'pg';
import type { ExplainResult } from '../../substrate/epistemic/index.js';
import { TaskNotFoundError, getTaskVisibleTo } from '../task/index.js';
import type { CapabilityHandlerContext } from './capability-handler.js';
import { taskViewerOf } from './draft-viewer.js';
import { toWireExplainResult } from './resource-wire.js';

/**
 * application/gateway/explain-step: one `explain` step as its reader gets it — the answer of
 * `explain`, and each step of `causal_chain`'s.
 *
 * Legacy 1171: what a WorkerRun's Activity (`kind = 'worker_run'`, application/task/spawn.ts)
 * records about the run belongs to its Task, so a reader gets it by the rule they read that Task
 * by (`getTaskVisibleTo`, D-21) — the one rule, asked here because `explain` itself sits in
 * substrate, below the module that owns it. Everyone else gets the step, which is provenance, with
 * the two ids that say which run it was: a list of what is shown, so a key added to that Activity
 * later follows the same rule without anyone naming it here. An Activity that is not one of that
 * Task's runs reads as its ids too.
 *
 * A Turn's Activity needs nothing here: it hangs on its Chat, and who reads it is that Chat's
 * visibility, held by RLS (`activities_visibility`, migrations/core/0003).
 */
export async function explainStepFor(
  client: PoolClient,
  workspaceId: string,
  step: ExplainResult,
  ctx: CapabilityHandlerContext | undefined,
): Promise<ExplainResult> {
  const { activity } = step;
  if (
    activity?.kind !== 'worker_run' ||
    (await readsRunOf(client, workspaceId, activity.id, activity.metadata.taskId, ctx))
  ) {
    return toWireExplainResult(step);
  }
  const { taskId, workerRunId } = activity.metadata;
  return toWireExplainResult({
    ...step,
    activity: {
      ...activity,
      metadata: {
        ...(taskId !== undefined ? { taskId } : {}),
        ...(workerRunId !== undefined ? { workerRunId } : {}),
      },
    },
  });
}

/** Whether the caller may read Task `taskId` and `activityId` is the Activity of one of its runs. */
async function readsRunOf(
  client: PoolClient,
  workspaceId: string,
  activityId: string,
  taskId: unknown,
  ctx: CapabilityHandlerContext | undefined,
): Promise<boolean> {
  if (typeof taskId !== 'string') return false;
  const viewer = await taskViewerOf(client, workspaceId, ctx);
  try {
    const { workerRuns } = await getTaskVisibleTo(client, workspaceId, viewer, taskId);
    return workerRuns.some((run) => run.activityId === activityId);
  } catch (err) {
    if (err instanceof TaskNotFoundError) return false;
    throw err;
  }
}
