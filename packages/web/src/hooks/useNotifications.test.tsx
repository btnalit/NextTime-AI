// @vitest-environment jsdom
import type { NotificationWire } from '@nexttime/shared';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../lib/clients.js';
import { HttpError } from '../lib/http-client.js';
import type { NotificationCreatedPush, NotificationReadPush } from '../lib/ws-client.js';
import { useNotifications } from './useNotifications.js';
import { PermissionsProvider } from './usePermissions.js';

afterEach(cleanup);

type Answers = Record<string, (params: unknown) => unknown>;

/** Answers by capability name; `get_workspace` is unread unless scripted, so the role is learned
 *  from 403s (as `useDecisions.test`). */
function scriptedCaller(answers: Answers): CapabilityCaller & {
  readonly calls: { name: string; params: unknown }[];
} {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      if (name === 'get_workspace' && !answers.get_workspace) throw new Error('not scripted');
      calls.push({ name, params });
      const answer = answers[name];
      if (!answer) throw new Error(`unscripted ${name}`);
      return answer(params);
    }) as CapabilityCaller['call'],
  };
}

function pushes(): PushSource & {
  created: (n: NotificationWire) => void;
  read: (ids: readonly string[]) => void;
  resync: () => void;
} {
  const created = new Set<(event: NotificationCreatedPush) => void>();
  const read = new Set<(event: NotificationReadPush) => void>();
  const resynced = new Set<() => void>();
  return {
    ...SILENT_PUSH_SOURCE,
    onNotificationCreated: (handler) => {
      created.add(handler);
      return () => created.delete(handler);
    },
    onNotificationRead: (handler) => {
      read.add(handler);
      return () => read.delete(handler);
    },
    read: (ids) => {
      for (const fn of read) fn({ ids });
    },
    onResynced: (handler) => {
      resynced.add(handler);
      return () => resynced.delete(handler);
    },
    created: (notification) => {
      for (const fn of created) fn({ notification });
    },
    resync: () => {
      for (const fn of resynced) fn();
    },
  };
}

function goalFailed(id: string, readAt: string | null = null): NotificationWire {
  return {
    id,
    createdAt: '2026-12-04T08:00:00.000Z',
    readAt,
    kind: 'goal_failed',
    subject: { type: 'goal_run', id: `goal-${id}` },
    data: {},
  };
}

const reads = (http: { calls: { name: string }[] }) =>
  http.calls.filter((c) => c.name === 'list_notifications').length;

describe('useNotifications', () => {
  it('reads the newest few with the unread count, and reads again when one is pushed or the socket comes back', async () => {
    let page = { items: [goalFailed('n-1')], unread: 1 };
    const http = scriptedCaller({ list_notifications: () => page });
    const source = pushes();
    const { result } = renderHook(() => useNotifications(http, source), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.applies).toBe(true);
    expect(result.current.items.map((n) => n.id)).toEqual(['n-1']);
    expect(result.current.unread).toBe(1);
    expect(http.calls[0]?.params).toEqual({ limit: 20 });

    page = { items: [goalFailed('n-2'), goalFailed('n-1')], unread: 2 };
    act(() => source.created(goalFailed('n-2')));
    await waitFor(() => expect(result.current.unread).toBe(2));
    expect(result.current.items.map((n) => n.id)).toEqual(['n-2', 'n-1']);

    act(() => source.resync());
    await waitFor(() => expect(reads(http)).toBe(3));
  });

  it('legacy 1036: the platform marking some read shows them read at once and reads again', async () => {
    let page = { items: [goalFailed('n-2'), goalFailed('n-1')], unread: 2 };
    const http = scriptedCaller({ list_notifications: () => page });
    const source = pushes();
    const { result } = renderHook(() => useNotifications(http, source), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.unread).toBe(2));

    page = { items: [goalFailed('n-2'), goalFailed('n-1', '2026-12-04T09:00:00.000Z')], unread: 1 };
    act(() => source.read(['n-1']));
    expect(result.current.items.find((n) => n.id === 'n-1')?.readAt).not.toBeNull();
    expect(result.current.unread).toBe(1);
    await waitFor(() => expect(reads(http)).toBe(2));
  });

  it('refresh reads again (the 通知 page after it marks one read)', async () => {
    const http = scriptedCaller({
      list_notifications: () => ({ items: [goalFailed('n-1')], unread: 1 }),
    });
    const { result } = renderHook(() => useNotifications(http, SILENT_PUSH_SOURCE), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.refresh());
    await waitFor(() => expect(reads(http)).toBe(2));
  });

  it('marks the named unread ones read at once, asks nothing for one already read, and reads again', async () => {
    const page = {
      items: [goalFailed('n-2'), goalFailed('n-1', '2026-12-04T09:00:00Z')],
      unread: 1,
    };
    // The read after the mark never answers: what the reader sees is the mark's own change.
    let first = true;
    const http = scriptedCaller({
      list_notifications: () => {
        if (!first) return new Promise(() => undefined);
        first = false;
        return page;
      },
      mark_notifications_read: () => ({ marked: 1, unread: 0 }),
    });
    const { result } = renderHook(() => useNotifications(http, SILENT_PUSH_SOURCE), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => result.current.markRead(['n-1']));
    expect(http.calls.some((c) => c.name === 'mark_notifications_read')).toBe(false);

    act(() => result.current.markRead(['n-2', 'n-1']));
    await waitFor(() => expect(result.current.unread).toBe(0));
    expect(http.calls.find((c) => c.name === 'mark_notifications_read')?.params).toEqual({
      ids: ['n-2'],
    });
    expect(result.current.items[0]?.readAt).not.toBeNull();
    await waitFor(() => expect(reads(http)).toBe(2));
  });

  it('marks all through the newest shown, so one that arrives later stays unread', async () => {
    // The kernel's rows: marking through one marks it and every older one; one written after
    // the reader looked (n-3) is newer, so it stays unread.
    let rows = [goalFailed('n-2'), goalFailed('n-1')];
    const http = scriptedCaller({
      list_notifications: () => ({
        items: rows,
        unread: rows.filter((n) => n.readAt === null).length,
      }),
      mark_notifications_read: (params) => {
        const through = rows.findIndex((n) => n.id === (params as { throughId: string }).throughId);
        rows = rows.map((n, index) =>
          index >= through ? { ...n, readAt: '2026-12-04T09:00:00.000Z' } : n,
        );
        rows = [goalFailed('n-3'), ...rows];
        return { marked: 2, unread: 1 };
      },
    });
    const { result } = renderHook(() => useNotifications(http, SILENT_PUSH_SOURCE), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.markAllRead());
    await waitFor(() => expect(reads(http)).toBe(2));
    expect(http.calls.find((c) => c.name === 'mark_notifications_read')?.params).toEqual({
      throughId: 'n-2',
    });
    await waitFor(() =>
      expect(result.current.items.map((n) => n.id)).toEqual(['n-3', 'n-2', 'n-1']),
    );
    expect(result.current.items.map((n) => n.readAt === null)).toEqual([true, false, false]);
    expect(result.current.unread).toBe(1);
  });

  it('a mark that fails leaves the rows unread', async () => {
    const http = scriptedCaller({
      list_notifications: () => ({ items: [goalFailed('n-1')], unread: 1 }),
      mark_notifications_read: () => {
        throw new HttpError('capability_error', 'down', 'internal_error');
      },
    });
    const { result } = renderHook(() => useNotifications(http, SILENT_PUSH_SOURCE), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.markRead(['n-1']));
    await waitFor(() => expect(reads(http)).toBe(2));
    expect(result.current.unread).toBe(1);
    expect(result.current.items[0]?.readAt).toBeNull();
  });

  it('does not apply for a role that may not read them, and asks nothing', async () => {
    const http = scriptedCaller({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 0,
        caller: { id: 'p-1', role: 'auditor', displayName: 'Ada', kind: 'human' },
      }),
    });
    const { result } = renderHook(() => useNotifications(http, SILENT_PUSH_SOURCE), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    expect(result.current.applies).toBe(false);
    expect(reads(http)).toBe(0);
  });

  it('reads the name of each scheduled task they are about, once, and follows a rename (legacy 1035)', async () => {
    const triggerNote = (id: string, triggerId: string): NotificationWire => ({
      id,
      createdAt: '2026-12-04T08:00:00.000Z',
      readAt: null,
      kind: 'trigger_run_skipped',
      subject: { type: 'trigger', id: triggerId },
      data: { skipReason: 'overlap' },
    });
    const names: Record<string, string> = { 'tr-1': '每日巡检', 'tr-2': '周报' };
    const http = scriptedCaller({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 0,
        caller: { id: 'p-1', role: 'builder', displayName: 'Ada', kind: 'human' },
      }),
      list_notifications: () => ({
        items: [triggerNote('n-1', 'tr-1'), triggerNote('n-2', 'tr-1'), triggerNote('n-3', 'tr-2')],
        unread: 3,
      }),
      get_trigger: (params) => {
        const { triggerId } = params as { triggerId: string };
        const name = names[triggerId];
        if (name === undefined) throw new HttpError('capability_error', 'not found', 'not_found');
        return { id: triggerId, name };
      },
    });
    const updated = new Set<(event: { trigger: { id: string; name: string } }) => void>();
    const source: PushSource = {
      ...SILENT_PUSH_SOURCE,
      onTriggerUpdated: (handler) => {
        updated.add(handler as never);
        return () => updated.delete(handler as never);
      },
    };
    const { result } = renderHook(() => useNotifications(http, source), {
      wrapper: PermissionsProvider,
    });
    await waitFor(() => expect(result.current.triggerNames.get('tr-2')).toBe('周报'));
    expect(result.current.triggerNames.get('tr-1')).toBe('每日巡检');
    // One read per scheduled task, however many notifications are about it.
    expect(http.calls.filter((c) => c.name === 'get_trigger').map((c) => c.params)).toEqual([
      { triggerId: 'tr-1' },
      { triggerId: 'tr-2' },
    ]);

    act(() => {
      for (const fn of updated) fn({ trigger: { id: 'tr-1', name: '每日巡检（新）' } });
    });
    expect(result.current.triggerNames.get('tr-1')).toBe('每日巡检（新）');
  });
});
