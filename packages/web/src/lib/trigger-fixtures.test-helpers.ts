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
