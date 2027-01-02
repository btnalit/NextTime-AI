import type {
  ProcedureSummaryWire,
  TriggerDetailWire,
  TriggerRunWire,
  TriggerWire,
} from '@nexttime/shared';

/** Fixtures the scheduled task tests share (S11 TR2b): one Trigger, one of its runs, one
 *  Procedure row as `list_procedures` gives it. Fake ids only. */

export const TRIGGER_ID = '00000000-0000-4000-8000-000000000071';
export const CREATOR = '00000000-0000-4000-8000-0000000000c1';
export const OWNER = '00000000-0000-4000-8000-0000000000a1';
export const PROCEDURE_ID = '00000000-0000-4000-8000-000000000091';
export const CHAT_ID = '00000000-0000-4000-8000-0000000000d1';
export const GOAL_ID = '00000000-0000-4000-8000-0000000000e1';

export function trigger(overrides: Partial<TriggerWire> = {}): TriggerWire {
  return {
    id: TRIGGER_ID,
    status: 'active',
    pauseReason: null,
    pausedBy: null,
    pausedByAuthority: null,
    createdBy: CREATOR,
    revision: 1,
    pendingRevision: null,
    name: '每日巡检',
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
    action: {
      kind: 'procedure',
      procedureId: PROCEDURE_ID,
      version: 2,
      procedureName: '巡检',
      parameters: null,
    },
    readOnly: true,
    budget: { maxTokens: 100000, maxSteps: 10, maxRevisions: 0, maxWallClockSeconds: 3600 },
    pauseAfterFailures: 3,
    chatId: CHAT_ID,
    nextRunAt: '2026-12-05T01:00:00.000Z',
    consecutiveFailures: 0,
    lastRun: null,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    endedAt: null,
    ...overrides,
  };
}

/** `get_trigger`'s answer: the Trigger and its revisions (one confirmed revision, its own). */
export function triggerDetail(overrides: Partial<TriggerWire> = {}): TriggerDetailWire {
  const current = trigger(overrides);
  return {
    ...current,
    revisions: [
      {
        revision: current.revision ?? 1,
        status: 'confirmed',
        name: current.name,
        schedule: current.schedule,
        action: current.action,
        readOnly: current.readOnly,
        budget: current.budget,
        pauseAfterFailures: current.pauseAfterFailures,
        author: 'person',
        createdAt: current.createdAt,
        expiresAt: null,
        decidedAt: current.createdAt,
      },
    ],
  };
}

/** `get_workspace` as one reader sees it: their id and role. */
export function workspaceAs(id: string, role: 'owner' | 'builder' | 'operator' | 'member') {
  return {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 0,
    caller: { id, role, displayName: id, kind: 'human' },
  };
}

export function triggerRun(overrides: Partial<TriggerRunWire> = {}): TriggerRunWire {
  return {
    id: '00000000-0000-4000-8000-0000000000f1',
    triggerId: TRIGGER_ID,
    revision: 1,
    cause: 'schedule',
    scheduledFor: '2026-12-04T01:00:00.000Z',
    outcome: 'started',
    skipReason: null,
    failure: null,
    goalRunId: GOAL_ID,
    goalStatus: 'running',
    firedAt: '2026-12-04T01:00:01.000Z',
    ...overrides,
  };
}

export function procedureRow(overrides: Partial<ProcedureSummaryWire> = {}): ProcedureSummaryWire {
  return {
    id: PROCEDURE_ID,
    version: 2,
    status: 'published',
    name: '巡检',
    description: '每天看一遍主机',
    // One Worker step: it makes a goal, so a scheduled task can run it.
    steps: [{ kind: 'worker', definitionId: '00000000-0000-4000-8000-0000000000f9', version: 1 }],
    parameters: null,
    proposedBy: OWNER,
    ...overrides,
  };
}

export const GATE_ID = '00000000-0000-4000-8000-0000000000aa';

/** GO19b: a Trigger's action that runs `procedureRow`'s Procedure at `version`. */
export function procedureAction(
  version = 2,
  parameters: Record<string, unknown> | null = null,
): Extract<TriggerWire['action'], { kind: 'procedure' }> {
  return {
    kind: 'procedure',
    procedureId: PROCEDURE_ID,
    procedureName: '巡检',
    version,
    parameters,
  };
}

/** GO19b: that Procedure at `version`, looking first and then restarting a service on gate
 *  `web-gate` ({@link GATE_NAMES}). */
export function actingProcedureRow(version = 2): ProcedureSummaryWire {
  return procedureRow({
    version,
    steps: [
      { kind: 'worker', definitionId: WORKER_ID, version: 1, key: 'scan' },
      { kind: 'operation', gatekeeperId: GATE_ID, operationName: 'svc.restart', key: 'act' },
    ],
    operations: [{ stepIndex: 1, operationVersion: 1, acts: true }],
  });
}

/** What `list_gatekeepers` answers for {@link GATE_ID}. */
export const GATE_NAMES = { items: [{ id: GATE_ID, name: 'web-gate' }] };

export const WORKER_ID = '00000000-0000-4000-8000-0000000000b1';

/** C-006 TR3c: a new Trigger an entry agent proposed for `CREATOR` — `proposed`, no revision in
 *  force, revision 1 waiting, a sentence for the read-only Worker. */
export function proposedTriggerDetail(overrides: Partial<TriggerWire> = {}): TriggerDetailWire {
  const current = trigger({
    status: 'proposed',
    revision: null,
    pendingRevision: 1,
    name: 'CI scheduled task',
    schedule: { kind: 'cron', expression: '0 3 1 1 *', timezone: 'UTC' },
    action: {
      kind: 'prompt',
      text: '看一下各主机的磁盘使用',
      workerDefinitionId: WORKER_ID,
      workerVersion: 1,
    },
    chatId: null,
    nextRunAt: null,
    ...overrides,
  });
  return {
    ...current,
    revisions: [
      {
        revision: 1,
        status: 'proposed',
        name: current.name,
        schedule: current.schedule,
        action: current.action,
        readOnly: current.readOnly,
        budget: current.budget,
        pauseAfterFailures: current.pauseAfterFailures,
        author: 'entry_agent',
        createdAt: current.createdAt,
        expiresAt: '2026-12-11T00:00:00.000Z',
        decidedAt: null,
      },
    ],
  };
}

/** C-006 TR3c: `triggerDetail()` (revision 1 in force) with revision 2 an entry agent proposed —
 *  the same but for its schedule and budget — waiting beside it. */
export function pendingChangeDetail(overrides: Partial<TriggerWire> = {}): TriggerDetailWire {
  const base = triggerDetail({ pendingRevision: 2, ...overrides });
  const inForce = base.revisions[0];
  if (inForce === undefined) throw new Error('triggerDetail has a revision');
  return {
    ...base,
    revisions: [
      inForce,
      {
        ...inForce,
        revision: 2,
        status: 'proposed',
        schedule: { kind: 'cron', expression: '30 8 * * *', timezone: 'Asia/Shanghai' },
        // The same action with its keys in another order: not a change.
        action: Object.fromEntries(
          Object.entries(inForce.action).reverse(),
        ) as typeof inForce.action,
        budget: { ...inForce.budget, maxTokens: 50000 },
        author: 'entry_agent',
        createdAt: '2026-12-04T12:00:00.000Z',
        expiresAt: '2026-12-11T12:00:00.000Z',
        decidedAt: null,
      },
    ],
  };
}
