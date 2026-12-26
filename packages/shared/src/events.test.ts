import { describe, expect, it } from 'vitest';
import { PLATFORM_EVENT_NAMES, PlatformEventNameSchema, PlatformEventSchema } from './events.js';
import type { PlatformEvent } from './events.js';

describe('PLATFORM_EVENT_NAMES', () => {
  it('lists the canonical domain events from design doc §7.10 (S2.7 adds WorkerRunUpdated, S2.13 adds ConnectionRequested, S11 GO2 adds GoalRunUpdated and StepRunUpdated, legacy 701 adds GatekeeperAddressChanged, C-006 TR3 adds TriggerUpdated, legacy 967 stage 3 adds TaskHandoffReported and TaskNotContinued, GO19a adds StepApprovalUpdated)', () => {
    expect(PLATFORM_EVENT_NAMES).toEqual([
      'TurnStarted',
      'TurnCompleted',
      'TaskUpdated',
      'WorkerRunUpdated',
      'ActionRequestPending',
      'ActionRequestUpdated',
      'ConnectionRequested',
      'ConnectionCreated',
      'GatekeeperAddressChanged',
      'FactAsserted',
      'EgressObserved',
      'BudgetWarning',
      'GoalRunUpdated',
      'StepRunUpdated',
      'TriggerUpdated',
      'TaskHandoffReported',
      'TaskNotContinued',
      'StepApprovalUpdated',
    ]);
  });

  it('accepts every listed event name via the Zod schema', () => {
    for (const name of PLATFORM_EVENT_NAMES) {
      expect(PlatformEventNameSchema.parse(name)).toBe(name);
    }
  });

  it('rejects an unknown event name', () => {
    expect(() => PlatformEventNameSchema.parse('NotARealEvent')).toThrow();
  });
});

const SAMPLE_EVENTS: PlatformEvent[] = [
  {
    type: 'TurnStarted',
    workspaceId: 'ws1',
    chatId: 'chat1',
    turnId: 'turn1',
    principalId: 'p1',
    chatMessageId: 'msg1',
  },
  {
    type: 'TurnCompleted',
    workspaceId: 'ws1',
    chatId: 'chat1',
    turnId: 'turn1',
    status: 'completed',
  },
  { type: 'TaskUpdated', workspaceId: 'ws1', taskId: 'task1', status: 'running' },
  {
    type: 'WorkerRunUpdated',
    workspaceId: 'ws1',
    workerRunId: 'wr1',
    taskId: 'task1',
    status: 'running',
  },
  {
    type: 'ActionRequestPending',
    workspaceId: 'ws1',
    actionRequestId: 'ar1',
    gatekeeperId: 'gk1',
    actionKindTag: 'docker.container_restart',
    holderPrincipalIds: ['owner1', 'operator1'],
  },
  { type: 'ActionRequestUpdated', workspaceId: 'ws1', actionRequestId: 'ar1', status: 'executed' },
  {
    type: 'ConnectionRequested',
    workspaceId: 'ws1',
    connectionRequestId: 'cr1',
    kind: 'ssh',
    target: 'example-host',
    requestedBy: 'p1',
  },
  {
    type: 'ConnectionCreated',
    workspaceId: 'ws1',
    gatekeeperId: 'gk1',
    kind: 'ssh',
    target: 'example-host',
  },
  {
    type: 'GatekeeperAddressChanged',
    workspaceId: 'ws1',
    gatekeeperId: 'gk1',
    gateAddressChangeId: 'gac1',
  },
  { type: 'FactAsserted', workspaceId: 'ws1', factId: 'fact1', epistemicStatus: 'observed' },
  { type: 'EgressObserved', workspaceId: 'ws1', activityId: 'act1', domain: 'example.com' },
  { type: 'BudgetWarning', workspaceId: 'ws1', scope: 'task', taskId: 'task1', percent: 80 },
  { type: 'TaskHandoffReported', workspaceId: 'ws1', taskId: 'task1' },
  { type: 'TaskNotContinued', workspaceId: 'ws1', taskId: 'task1', reason: 'no_progress' },
  {
    type: 'StepApprovalUpdated',
    workspaceId: 'ws1',
    goalRunId: 'g1',
    stepRunId: 's1',
    stepApprovalId: 'sa1',
    status: 'pending',
  },
  { type: 'GoalRunUpdated', workspaceId: 'ws1', goalRunId: 'g1', status: 'running' },
  {
    type: 'StepRunUpdated',
    workspaceId: 'ws1',
    goalRunId: 'g1',
    stepRunId: 's1',
    status: 'ready',
  },
  {
    type: 'TriggerUpdated',
    workspaceId: 'ws1',
    triggerId: 't1',
    triggerRunId: 'r1',
    notice: 'auto_paused',
    pauseReason: 'consecutive_failures',
  },
  {
    type: 'chat.message',
    chatId: 'chat1',
    message: {
      id: 'm1',
      role: 'assistant',
      text: 'hello',
      createdAt: '2026-09-01T00:00:00Z',
      sequence: 2,
    },
  },
  // S2.11 addition: a role='system' message carrying the optional kind/content pair
  // (application/linkage writes these; chat-message-content.ts's SystemMessageContent is the
  // richer, kind-discriminated shape `content` holds — loosened to a bare record here, see this
  // field's own doc comment).
  {
    type: 'chat.message',
    chatId: 'chat1',
    message: {
      id: 'm2',
      role: 'system',
      text: 'Task task1 completed',
      createdAt: '2026-09-01T00:01:00Z',
      sequence: 3,
      kind: 'system.task_update',
      content: {
        kind: 'system.task_update',
        text: 'Task task1 completed',
        taskId: 'task1',
        status: 'completed',
      },
    },
  },
  {
    type: 'chat.stream',
    chatId: 'chat1',
    turnId: 'turn1',
    payload: { streamKind: 'textDelta', delta: 'hi' },
  },
  {
    type: 'chat.stream',
    chatId: 'chat1',
    turnId: 'turn1',
    payload: { streamKind: 'toolCallStarted', toolCallId: 'tc1', name: 'graph.get_object' },
  },
  {
    type: 'chat.stream',
    chatId: 'chat1',
    turnId: 'turn1',
    payload: { streamKind: 'toolCallEnded', toolCallId: 'tc1', result: { ok: true } },
  },
  {
    type: 'chat.stream',
    chatId: 'chat1',
    turnId: 'turn1',
    payload: {
      streamKind: 'workerSpawned',
      taskId: 'task1',
      workerRunId: 'wr1',
      definitionId: 'ops-runner',
    },
  },
  {
    type: 'chat.stream',
    chatId: 'chat1',
    turnId: 'turn1',
    payload: { streamKind: 'taskUpdated', taskId: 'task1', status: 'completed' },
  },
  { type: 'chat.metadata', chatId: 'chat1', metadata: { pendingActionRequestIds: ['ar1'] } },
  {
    type: 'chat.attachment',
    chatId: 'chat1',
    attachment: {
      id: 'a1',
      chatId: 'chat1',
      messageId: null,
      uploadedBy: 'p1',
      filename: 'q4-budget.csv',
      category: 'text',
      mediaType: 'text/csv',
      sizeBytes: 2048,
      status: 'rejected',
      stage: null,
      summary: null,
      error: {
        code: 'credential_suspected',
        location: { kind: 'lines', from: 12, to: 12 },
        reason: null,
      },
      createdAt: '2026-12-05T00:00:00.000Z',
      removedAt: null,
      removedBy: null,
    },
  },
  {
    type: 'action.pending',
    actionRequestId: 'ar1',
    gatekeeperId: 'gk1',
    title: 'Restart container',
    description: '**restart** the container',
    actionKind: { tag: 'docker.container_restart', label: 'Restart container' },
    awaitDecision: false,
  },
  { type: 'action.updated', id: 'ar1', status: 'approved' },
  { type: 'task.updated', id: 'task1', status: 'completed' },
  {
    type: 'notification.created',
    notification: {
      id: 'n1',
      kind: 'goal_paused',
      subject: { type: 'goal_run', id: 'g1' },
      data: { pauseReason: 'budget_exhausted', held: false },
      createdAt: '2026-12-04T00:00:00.000Z',
      readAt: null,
    },
  },
  // Legacy 1036: the platform marked a recipient's decision notifications read.
  { type: 'notification.read', ids: ['n1', 'n2'] },
  {
    type: 'trigger.updated',
    trigger: {
      id: 't1',
      status: 'paused',
      pauseReason: 'consecutive_failures',
      pausedBy: null,
      pausedByAuthority: null,
      createdBy: 'p1',
      revision: 2,
      pendingRevision: null,
      name: 'Nightly read-only check',
      schedule: { kind: 'cron', expression: '0 3 * * *', timezone: 'Asia/Shanghai' },
      action: {
        kind: 'prompt',
        text: 'Did last night’s backup succeed?',
        workerDefinitionId: 'w1',
        workerVersion: 3,
      },
      readOnly: true,
      budget: { maxTokens: 20000, maxSteps: 1, maxRevisions: 0, maxWallClockSeconds: 600 },
      pauseAfterFailures: 3,
      chatId: 'c1',
      nextRunAt: null,
      consecutiveFailures: 3,
      lastRun: {
        id: 'r1',
        scheduledFor: '2026-12-04T19:00:00.000Z',
        outcome: 'failed',
        skipReason: null,
        failure: 'plan_refused',
        goalRunId: null,
      },
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-04T19:00:01.000Z',
      endedAt: null,
    },
  },
  {
    type: 'trigger.run',
    run: {
      id: 'r2',
      triggerId: 't1',
      revision: 2,
      cause: 'schedule',
      scheduledFor: '2026-12-05T19:00:00.000Z',
      firedAt: '2026-12-05T19:00:00.400Z',
      outcome: 'skipped',
      skipReason: 'overlap',
      failure: null,
      goalRunId: null,
      goalStatus: null,
    },
  },
];

describe('PlatformEventSchema', () => {
  it('round-trips every sample event through parse', () => {
    for (const event of SAMPLE_EVENTS) {
      const parsed = PlatformEventSchema.parse(event);
      expect(parsed).toEqual(event);
    }
  });

  it('covers all twenty-nine variants (18 domain + 11 chat/ws)', () => {
    const seenTypes = new Set(SAMPLE_EVENTS.map((e) => e.type));
    expect(seenTypes.size).toBe(29);
  });

  it('legacy 967 stage 3 (W3-3c): TaskNotContinued names one of the reasons the kernel gives', () => {
    const event = (reason: string) =>
      PlatformEventSchema.safeParse({
        type: 'TaskNotContinued',
        workspaceId: 'ws1',
        taskId: 't1',
        reason,
      });
    for (const reason of [
      'continuations',
      'same_unfinished',
      'no_progress',
      'authority',
      'quota',
      'concurrency',
    ]) {
      expect(event(reason).success, reason).toBe(true);
    }
    expect(event('not_near').success).toBe(false);
  });

  it('rejects an event with an unknown discriminant', () => {
    expect(() => PlatformEventSchema.parse({ type: 'NotAnEvent' })).toThrow();
  });

  it('rejects a domain event missing a required field', () => {
    expect(() => PlatformEventSchema.parse({ type: 'TurnStarted', workspaceId: 'ws1' })).toThrow();
  });

  it('W7: chat.stream toolCallEnded.isError parses a boolean and rejects a non-boolean', () => {
    const withError = PlatformEventSchema.safeParse({
      type: 'chat.stream',
      chatId: 'chat1',
      turnId: 'turn1',
      payload: { streamKind: 'toolCallEnded', toolCallId: 'tc1', isError: false },
    });
    expect(withError.success).toBe(true);

    expect(
      PlatformEventSchema.safeParse({
        type: 'chat.stream',
        chatId: 'chat1',
        turnId: 'turn1',
        payload: { streamKind: 'toolCallEnded', toolCallId: 'tc1', isError: 'nope' },
      }).success,
    ).toBe(false);
  });

  it('legacy 162: chat.stream textDelta.paused is true or absent', () => {
    const delta = (payload: Record<string, unknown>) =>
      PlatformEventSchema.safeParse({
        type: 'chat.stream',
        chatId: 'chat1',
        turnId: 'turn1',
        payload: { streamKind: 'textDelta', delta: 'env: [redacted]', ...payload },
      }).success;
    expect(delta({ paused: true })).toBe(true);
    expect(delta({})).toBe(true);
    expect(delta({ paused: false })).toBe(false);
    expect(delta({ paused: 'yes' })).toBe(false);
  });

  it('rejects a chat.stream payload with an unknown streamKind', () => {
    expect(() =>
      PlatformEventSchema.parse({
        type: 'chat.stream',
        chatId: 'chat1',
        turnId: 'turn1',
        payload: { streamKind: 'notAKind' },
      }),
    ).toThrow();
  });

  it('rejects an invalid enum value inside an event (e.g. bad TaskStatus)', () => {
    expect(() =>
      PlatformEventSchema.parse({
        type: 'TaskUpdated',
        workspaceId: 'ws1',
        taskId: 'task1',
        status: 'not_a_status',
      }),
    ).toThrow();
  });
});
