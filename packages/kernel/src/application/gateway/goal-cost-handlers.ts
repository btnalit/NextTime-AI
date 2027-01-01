import type { GoalCostStatsWire } from '@nexttime/shared';
import { readGoalCost, readGoalCostStats } from '../goal/index.js';
import type { StatsPeriod } from '../task/index.js';
import type { CapabilityHandler } from './capability-handler.js';
import { goalViewer } from './goal-handlers.js';

/**
 * RS4-3 (docs/goal-stats-read-models-design-2027-01-01.md §3.5): what goals spent on model calls. Both
 * are the owner's, and a person's: the registry's `minRole` and `actsForPerson` keep everyone else
 * out before a handler runs.
 */

export const getGoalCostStatsHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const period = params as StatsPeriod;
  const result: GoalCostStatsWire = {
    from: period.from ?? null,
    before: period.before ?? null,
    ...(await readGoalCostStats(client, workspaceId, period)),
  };
  return { result, resourceType: 'workspace', resourceId: workspaceId };
};

export const getGoalCostHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { goalRunId } = params as { goalRunId: string };
  const viewer = await goalViewer(client, ctx);
  return {
    result: await readGoalCost(client, workspaceId, viewer, goalRunId),
    resourceType: 'goal_run',
    resourceId: goalRunId,
  };
};
