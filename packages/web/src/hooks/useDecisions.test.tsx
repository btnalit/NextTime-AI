// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../lib/clients.js';
import { HttpError } from '../lib/http-client.js';
import type { ActionPendingPush } from '../lib/ws-client.js';
import { useDecisions } from './useDecisions.js';
import { PermissionsProvider } from './usePermissions.js';

afterEach(cleanup);

type Answers = Record<string, () => unknown>;

/** Answers by capability name; `get_workspace` is left unread, so the role is learned from 403s. */
function scriptedCaller(answers: Answers): CapabilityCaller & {
  readonly calls: { name: string; params: unknown }[];
} {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      if (name === 'get_workspace') throw new Error('not scripted');
      calls.push({ name, params });
      const answer = answers[name];
      if (!answer) throw new Error(`unscripted ${name}`);
      return answer();
    }) as CapabilityCaller['call'],
  };
}

function pushes(): PushSource & { pending: () => void } {
  const listeners = new Set<(event: ActionPendingPush) => void>();
  return {
    ...SILENT_PUSH_SOURCE,
    onActionPending: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    pending: () => {
      for (const fn of listeners) fn({} as ActionPendingPush);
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
      status: ['proposed', 'paused'],
    });
    expect(http.calls.find((c) => c.name === 'list_connection_requests')?.params).toEqual({
      status: 'requested',
    });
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
    expect(result.current.actionCount).toBeNull();
    const before = http.calls.filter((c) => c.name === 'list_pending').length;
    act(() => source.pending());
    await act(async () => undefined);
    expect(http.calls.filter((c) => c.name === 'list_pending').length).toBe(before);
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
});
