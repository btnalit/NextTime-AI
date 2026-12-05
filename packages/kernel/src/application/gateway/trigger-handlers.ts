import {
  TRIGGER_LIST_DEFAULT_LIMIT,
  TRIGGER_LIST_MAX_LIMIT,
  TRIGGER_PREVIEW_DEFAULT_COUNT,
  type TriggerDefinitionParams,
  type TriggerRunOutcome,
  type TriggerSchedule,
  type TriggerStatus,
  type TriggerWire,
  roleSatisfiesMinRole,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { currentPrincipalId, publishPrincipalPushEvent } from '../../application/chat/index.js';
import { readPlatformSettings } from '../../application/platform/index.js';
import {
  type TriggerActor,
  type TriggerChange,
  type TriggerChangeResult,
  type TriggerViewer,
  createTrigger,
  deleteTrigger,
  getTriggerVisibleTo,
  listTriggerRunsVisibleTo,
  listTriggersVisibleTo,
  pauseTrigger,
  previewTriggerSchedule,
  releaseTriggerHold,
  resumeTrigger,
  runTriggerNow,
  updateTrigger,
} from '../../application/trigger/index.js';
import type {
  CapabilityHandler,
  CapabilityHandlerContext,
  CapabilityHandlerResult,
} from './capability-handler.js';
import { readModelCatalogIds } from './models-catalog-handler.js';

/**
 * application/gateway/trigger-handlers (C-006 TR2): the `trigger` group's reads and a person's
 * changes to their scheduled tasks (Triggers) — `application/trigger` decides who may and what each
 * does; this file resolves the caller and pushes the result.
 *
 * The reads (`list_triggers`, `get_trigger`, `list_trigger_runs`) run on both channels: on the
 * human channel an operator or a workspace owner reads every Trigger of the workspace, anyone else
 * their own; on the handle channel the viewer is the Handle's `obo`, who reads only their own,
 * whatever their role. The changes are the human channel's: the actor is the authenticated person,
 * role included (the database's guards do not know the role).
 *
 * Each change is pushed (`trigger.updated`) to the Trigger's creator once it has committed — a push
 * for a change that then rolled back would announce something no read can find; one that changed
 * nothing is not pushed. TR3: a run by hand (`run_trigger_now`) is pushed the same way
 * (`trigger.run`). The AuditRecord of each call is `dispatch.ts`'s; `application/trigger`
 * writes the change's own (`trigger.<change>`).
 */

/** The caller as a viewer of Triggers (the module comment). */
async function triggerViewer(
  client: PoolClient,
  ctx: CapabilityHandlerContext | undefined,
): Promise<TriggerViewer> {
  if (ctx?.principal) {
    return {
      principalId: ctx.principal.id,
      seesEveryTrigger: roleSatisfiesMinRole(ctx.principal.role, 'operator'),
    };
  }
  return {
    principalId: ctx?.principalId || (await currentPrincipalId(client)),
    seesEveryTrigger: false,
  };
}

/** The person making a change — the human channel's authenticated Principal. Every change is
 *  `channel: 'human'`, so dispatch has resolved it; a missing one is a wiring bug. */
function triggerActor(capability: string, ctx: CapabilityHandlerContext | undefined): TriggerActor {
  if (!ctx?.principal) {
    throw new Error(
      `${capability}: no resolved human principal in context (this capability is channel:"human"-only)`,
    );
  }
  return { principalId: ctx.principal.id, role: ctx.principal.role };
}

const PAGE = { defaultLimit: TRIGGER_LIST_DEFAULT_LIMIT, maxLimit: TRIGGER_LIST_MAX_LIMIT };

/** A change's answer: the Trigger, pushed to its creator after commit when it changed. */
function changed(trigger: TriggerWire, pushed: boolean): CapabilityHandlerResult {
  return {
    result: trigger,
    resourceType: 'trigger',
    resourceId: trigger.id,
    ...(pushed
      ? {
          afterCommit: async () => {
            publishPrincipalPushEvent(trigger.createdBy, { type: 'trigger.updated', trigger });
            return trigger;
          },
        }
      : {}),
  };
}

function answered(outcome: TriggerChangeResult): CapabilityHandlerResult {
  return changed(outcome.trigger, outcome.changed);
}

function modelCatalog(): Promise<ReadonlySet<string>> {
  return readModelCatalogIds();
}

// -------------------------------------------------------------------------------------------
// Reads
// -------------------------------------------------------------------------------------------

export const listTriggersHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { status, createdBy, limit, cursor } = params as {
    status?: TriggerStatus[];
    createdBy?: string;
    limit?: number;
    cursor?: string;
  };
  const viewer = await triggerViewer(client, ctx);
  const result = await listTriggersVisibleTo(
    client,
    workspaceId,
    viewer,
    {
      ...(status !== undefined ? { status } : {}),
      ...(createdBy !== undefined ? { createdBy } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    },
    PAGE,
  );
  return { result };
};

export const getTriggerHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { triggerId } = params as { triggerId: string };
  const viewer = await triggerViewer(client, ctx);
  const result = await getTriggerVisibleTo(client, workspaceId, viewer, triggerId);
  return { result, resourceType: 'trigger', resourceId: triggerId };
};

export const listTriggerRunsHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { triggerId, outcome, limit, cursor } = params as {
    triggerId: string;
    outcome?: TriggerRunOutcome[];
    limit?: number;
    cursor?: string;
  };
  const viewer = await triggerViewer(client, ctx);
  const result = await listTriggerRunsVisibleTo(
    client,
    workspaceId,
    viewer,
    triggerId,
    {
      ...(outcome !== undefined ? { outcome } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    },
    PAGE,
  );
  return { result, resourceType: 'trigger', resourceId: triggerId };
};

export const previewTriggerScheduleHandler: CapabilityHandler = async (client, _ws, params) => {
  const { schedule, count } = params as { schedule: TriggerSchedule; count?: number };
  const { settings } = await readPlatformSettings(client);
  const result = previewTriggerSchedule(
    schedule,
    count ?? TRIGGER_PREVIEW_DEFAULT_COUNT,
    new Date(),
    {
      minIntervalMinutes: settings.triggerMinIntervalMinutes,
      promptBudget: settings.triggerPromptBudget,
    },
  );
  return { result };
};

// -------------------------------------------------------------------------------------------
// A person's changes
// -------------------------------------------------------------------------------------------

export const createTriggerHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const actor = triggerActor('create_trigger', ctx);
  const trigger = await createTrigger(client, workspaceId, {
    actor,
    definition: params as TriggerDefinitionParams,
    modelCatalog,
  });
  return changed(trigger, true);
};

export const updateTriggerHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const actor = triggerActor('update_trigger', ctx);
  const { triggerId, revision, ...change } = params as {
    triggerId: string;
    revision: number;
  } & TriggerChange;
  const trigger = await updateTrigger(client, workspaceId, {
    actor,
    triggerId,
    revision,
    change,
    modelCatalog,
  });
  return changed(trigger, true);
};

export const pauseTriggerHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { triggerId } = params as { triggerId: string };
  const actor = triggerActor('pause_trigger', ctx);
  return answered(await pauseTrigger(client, workspaceId, { actor, triggerId }));
};

export const resumeTriggerHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { triggerId } = params as { triggerId: string };
  const actor = triggerActor('resume_trigger', ctx);
  return answered(await resumeTrigger(client, workspaceId, { actor, triggerId, modelCatalog }));
};

export const releaseTriggerHoldHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  ctx,
) => {
  const { triggerId } = params as { triggerId: string };
  const actor = triggerActor('release_trigger_hold', ctx);
  return answered(await releaseTriggerHold(client, workspaceId, { actor, triggerId }));
};

export const deleteTriggerHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { triggerId } = params as { triggerId: string };
  const actor = triggerActor('delete_trigger', ctx);
  return answered(await deleteTrigger(client, workspaceId, { actor, triggerId }));
};

// -------------------------------------------------------------------------------------------
// run_trigger_now (C-006 TR3)
// -------------------------------------------------------------------------------------------

/** A run by hand (`application/trigger/fire.ts`): answers the run recorded, and pushes it to the
 *  creator — who is the caller — once it has committed. The goal it started is the Trigger's
 *  (its audit rows `acting_through = 'trigger'`); this call's own row is the person's. */
export const runTriggerNowHandler: CapabilityHandler = async (client, workspaceId, params, ctx) => {
  const { triggerId } = params as { triggerId: string };
  const actor = triggerActor('run_trigger_now', ctx);
  const run = await runTriggerNow(client, workspaceId, { actor, triggerId, modelCatalog });
  return {
    result: run,
    resourceType: 'trigger',
    resourceId: run.triggerId,
    afterCommit: async () => {
      publishPrincipalPushEvent(actor.principalId, { type: 'trigger.run', run });
      return run;
    },
  };
};
