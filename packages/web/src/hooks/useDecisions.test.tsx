// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../lib/clients.js';
import { HttpError } from '../lib/http-client.js';
import type {
  ActionPendingPush,
  NotificationCreatedPush,
  NotificationReadPush,
} from '../lib/ws-client.js';
import { useDecisions } from './useDecisions.js';
import { PermissionsProvider } from './usePermissions.js';

afterEach(cleanup);

type Answers = Record<string, () => unknown>;

/** Answers by capability name; `get_workspace` is left unread unless scripted, so the role is
 *  learned from 403s. No checkpoint waits unless the test says so. */
function scriptedCaller(scripted: Answers): CapabilityCaller & {
  readonly calls: { name: string; params: unknown }[];
} {
  const calls: { name: string; params: unknown }[] = [];
  const answers: Answers = { list_step_approvals: () => ({ items: [] }), ...scripted };
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      if (name === 'get_workspace' && !answers.get_workspace) throw new Error('not scripted');
      calls.push({ name, params });
      const answer = answers[name];
      if (!answer) throw new Error(`unscripted ${name}`);
      return answer();
    }) as CapabilityCaller['call'],
  };
}

function pushes(): PushSource & {
  pending: () => void;
  created: (event: NotificationCreatedPush) => void;
  read: (event: NotificationReadPush) => void;
} {
  const listeners = new Set<(event: ActionPendingPush) => void>();
  const createdListeners = new Set<(event: NotificationCreatedPush) => void>();
  const readListeners = new Set<(event: NotificationReadPush) => void>();
  return {
    ...SILENT_PUSH_SOURCE,
    onActionPending: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    onNotificationCreated: (handler) => {
      createdListeners.add(handler);
      return () => createdListeners.delete(handler);
    },
    onNotificationRead: (handler) => {
      readListeners.add(handler);
      return () => readListeners.delete(handler);
    },
    pending: () => {
      for (const fn of listeners) fn({} as ActionPendingPush);
    },
    created: (event) => {
      for (const fn of createdListeners) fn(event);
    },
    read: (event) => {
      for (const fn of readListeners) fn(event);
    },
  };
}

const PENDING = {
  items: [
    { id: 'ar-1', actionKindTag: 'x', blastRadius: 'low', requestedAt: '2026-12-01T09:00:00Z' },
  ],
};
const REQUESTS = {
  items: [{ id: 'cr-1', status: 'requested', requestedAt: '2026-12-01T07:00:00Z' }],
};
const GOALS = {
  items: [
    {
      id: 'g-1',
      status: 'proposed',
      pauseReason: null,
      pausedByAuthority: null,
      statement: '整理本周工单',
      updatedAt: '2026-12-01T08:00:00Z',
    },
  ],
};

describe('useDecisions', () => {
  it('reads the queue, connection requests and the person’s own goals into one list, oldest first', async () => {
    const http = scriptedCaller({
      list_pending: () => PENDING,
      list_connection_requests: () => REQUESTS,
      list_goals: () => GOALS,
    });
    const { result } = renderHook(() => useDecisions(http, SILENT_PUSH_SOURCE, 'p-1', 2), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.items.map((item) => item.key)).toEqual([
      'connection:cr-1',
      'goal:g-1',
      'action:ar-1',
      'admin-proposals',
    ]);
    expect(result.current.counts).toEqual({ approvals: 4, goals: 1, total: 5 });
    expect(result.current.actionCount).toBe(1);
    const goalsCall = http.calls.find((c) => c.name === 'list_goals');
    expect(goalsCall?.params).toMatchObject({
      onBehalfOf: 'p-1',
      // Legacy 1065: a verifying goal may wait for its requester's word.
      status: ['proposed', 'paused', 'verifying'],
    });
    expect(http.calls.find((c) => c.name === 'list_connection_requests')?.params).toEqual({
      status: 'requested',
    });
  });

  it('leaves out a request made on the person’s behalf that the policy does not let them decide', async () => {
    const http = scriptedCaller({
      list_pending: () => ({
        items: [
          ...PENDING.items,
          // Theirs, and the policy says requesters may not decide it: it waits on someone else.
          {
            id: 'ar-2',
            onBehalfOf: 'p-1',
            requesterCanApprove: false,
            requestedAt: '2026-12-01T09:01:00Z',
          },
          // Theirs, but they may decide it.
          {
            id: 'ar-3',
            onBehalfOf: 'p-1',
            requesterCanApprove: true,
            requestedAt: '2026-12-01T09:02:00Z',
          },
          // Someone else's, locked for that someone.
          {
            id: 'ar-4',
            onBehalfOf: 'p-2',
            requesterCanApprove: false,
            requestedAt: '2026-12-01T09:03:00Z',
          },
        ],
      }),
      list_connection_requests: () => ({ items: [] }),
      list_goals: () => ({ items: [] }),
    });
    const { result } = renderHook(() => useDecisions(http, SILENT_PUSH_SOURCE, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.items.map((item) => item.key)).toEqual([
      'action:ar-1',
      'action:ar-3',
      'action:ar-4',
    ]);
    expect(result.current.actionCount).toBe(3);
    expect(result.current.counts.approvals).toBe(3);
  });

  it('counts no goals for an auditor, who reads goals but never confirms one (D9)', async () => {
    const http = scriptedCaller({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 0,
        caller: { id: 'p-1', role: 'auditor', displayName: 'Ada', kind: 'human' },
      }),
      list_goals: () => GOALS,
    });
    const { result } = renderHook(() => useDecisions(http, SILENT_PUSH_SOURCE, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    await waitFor(() => expect(result.current.applies).toBe(false));
    expect(result.current.items).toEqual([]);
    expect(result.current.counts.total).toBe(0);
  });

  it('asks nothing about goals until it knows who is signed in', async () => {
    const http = scriptedCaller({
      list_pending: () => ({ items: [] }),
      list_connection_requests: () => ({ items: [] }),
    });
    const { result } = renderHook(() => useDecisions(http, SILENT_PUSH_SOURCE, null, null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(http.calls.some((c) => c.name === 'list_goals')).toBe(false);
    expect(result.current.counts.total).toBe(0);
  });

  it('goals that were not read have no number, rather than 0 (UX review of #1985)', async () => {
    const http = scriptedCaller({
      list_pending: () => PENDING,
      list_connection_requests: () => ({ items: [] }),
      list_goals: () => {
        throw new HttpError('capability_error', 'db unavailable', 'internal_error');
      },
    });
    const { result } = renderHook(() => useDecisions(http, SILENT_PUSH_SOURCE, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.goalCount).toBeNull();
    expect(result.current.actionCount).toBe(1);
  });

  it('a refused read counts nothing and is not asked again', async () => {
    const http = scriptedCaller({
      list_pending: () => {
        throw new HttpError('capability_error', 'nope', 'forbidden');
      },
      list_connection_requests: () => {
        throw new HttpError('capability_error', 'nope', 'forbidden');
      },
      list_goals: () => GOALS,
    });
    const source = pushes();
    const { result } = renderHook(() => useDecisions(http, source, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.counts.goals).toBe(1));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.goalCount).toBe(1);
    expect(result.current.actionCount).toBeNull();
    const before = http.calls.filter((c) => c.name === 'list_pending').length;
    act(() => source.pending());
    await act(async () => undefined);
    expect(http.calls.filter((c) => c.name === 'list_pending').length).toBe(before);
  });

  it('legacy 1232: a read that fails still ends the wait, says the list may leave something out, and a retry fills it in', async () => {
    let broken = true;
    const http = scriptedCaller({
      list_pending: () => {
        if (broken) throw new HttpError('capability_error', 'db unavailable', 'internal_error');
        return PENDING;
      },
      list_connection_requests: () => ({ items: [] }),
      list_goals: () => ({ items: [] }),
    });
    const { result } = renderHook(() => useDecisions(http, SILENT_PUSH_SOURCE, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.incomplete).toBe(true);
    expect(result.current.items).toEqual([]);

    broken = false;
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.incomplete).toBe(false));
    expect(result.current.items.map((item) => item.key)).toEqual(['action:ar-1']);
  });

  it('an approval push re-reads the queue; moving in the console re-reads goals too', async () => {
    let pending = PENDING;
    let goals: typeof GOALS = { items: [] };
    const http = scriptedCaller({
      list_pending: () => pending,
      list_connection_requests: () => ({ items: [] }),
      list_goals: () => goals,
    });
    const source = pushes();
    const { result } = renderHook(() => useDecisions(http, source, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.counts.total).toBe(1));

    pending = { items: [] };
    act(() => source.pending());
    await waitFor(() => expect(result.current.counts.total).toBe(0));

    goals = GOALS;
    act(() => window.dispatchEvent(new HashChangeEvent('hashchange')));
    await waitFor(() => expect(result.current.counts.goals).toBe(1));
  });

  it('legacy 1065 + 1036: a goal notification re-reads goals — the ask adds the row, its read takes it away', async () => {
    const asking = {
      items: [
        {
          id: 'g-2',
          status: 'verifying',
          awaitingConfirmation: true,
          pauseReason: null,
          pausedByAuthority: null,
          statement: '确认周报已发',
          updatedAt: '2026-12-01T08:00:00Z',
        },
      ],
    };
    let goals: typeof asking = { items: [] };
    const http = scriptedCaller({
      list_pending: () => ({ items: [] }),
      list_connection_requests: () => ({ items: [] }),
      list_goals: () => goals,
    });
    const source = pushes();
    const { result } = renderHook(() => useDecisions(http, source, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.counts.goals).toBe(0);

    goals = asking;
    act(() =>
      source.created({
        notification: {
          id: 'n-1',
          kind: 'goal_awaiting_confirmation',
          subject: { type: 'goal_run', id: 'g-2' },
          data: {},
          createdAt: '2026-12-01T08:00:00Z',
          readAt: null,
        },
      }),
    );
    await waitFor(() => expect(result.current.counts.goals).toBe(1));
    expect(result.current.items[0]?.detail).toBe('目标 · 等你确认是否达成');

    goals = { items: [] };
    act(() => source.read({ ids: ['n-1'] }));
    await waitFor(() => expect(result.current.counts.goals).toBe(0));
  });

  it('GO19a-2: a checkpoint the reader may decide joins the same list — in 审批中心’s count, or with the goals for one who cannot open it', async () => {
    const checkpoint = (id: string, requester: string, goalRunId: string | null) => ({
      id,
      status: 'pending',
      goalRunId,
      prompt: '三台都换吗？',
      requester: { id: requester, displayName: 'Lin' },
      createdAt: '2026-12-01T06:00:00Z',
      expiresAt: '2026-12-02T06:00:00Z',
    });
    const reader = (role: string, waiting: () => unknown) =>
      scriptedCaller({
        get_workspace: () => ({
          id: 'ws-1',
          name: 'Acme',
          createdAt: '2026-01-01T00:00:00Z',
          principalCount: 2,
          gatekeeperCount: 0,
          caller: { id: 'p-1', role, displayName: 'Ada', kind: 'human' },
        }),
        list_pending: () => ({ items: [] }),
        list_connection_requests: () => ({ items: [] }),
        list_goals: () => ({ items: [] }),
        list_step_approvals: waiting,
      });

    let waiting: unknown = { items: [] };
    const operator = reader('operator', () => waiting);
    const source = pushes();
    const shown = renderHook(() => useDecisions(operator, source, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(shown.result.current.ready).toBe(true));
    expect(operator.calls.find((c) => c.name === 'list_step_approvals')?.params).toEqual({
      view: 'to_decide',
      limit: 50,
    });
    waiting = { items: [checkpoint('cp-1', 'p-2', null)] };
    const pendingNotice = {
      id: 'n-1',
      kind: 'step_approval_pending' as const,
      subject: { type: 'step_approval' as const, id: 'cp-1' },
      data: {},
      createdAt: '2026-12-01T06:00:00Z',
      readAt: null,
    };
    act(() => source.created({ notification: pendingNotice }));
    await waitFor(() =>
      expect(shown.result.current.counts).toEqual({ approvals: 1, goals: 0, total: 1 }),
    );
    expect(shown.result.current.items[0]?.href).toBe('#/work/approvals?tab=checkpoints&item=cp-1');
    // Someone else decided it: the notice is marked read, and the row goes.
    waiting = { items: [] };
    act(() => source.read({ ids: ['n-1'] }));
    await waitFor(() => expect(shown.result.current.counts.total).toBe(0));
    shown.unmount();

    const member = reader('member', () => ({ items: [checkpoint('cp-2', 'p-1', 'g-9')] }));
    const own = renderHook(() => useDecisions(member, SILENT_PUSH_SOURCE, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() =>
      expect(own.result.current.counts).toEqual({ approvals: 0, goals: 1, total: 1 }),
    );
    expect(own.result.current.items[0]?.href).toBe('#/work/goals/g-9');
    own.unmount();

    // An auditor decides nothing, and is not asked about it.
    const auditor = reader('auditor', () => ({ items: [] }));
    renderHook(() => useDecisions(auditor, SILENT_PUSH_SOURCE, 'p-1', null), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(auditor.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    await act(async () => undefined);
    expect(auditor.calls.some((c) => c.name === 'list_step_approvals')).toBe(false);
  });
});
