// @vitest-environment jsdom
import type { NotificationWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteAccessProvider } from '../../hooks/useCanOpen.js';
import { type Notifications, NotificationsProvider } from '../../hooks/useNotifications.js';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { workspaceAs } from '../../lib/trigger-fixtures.test-helpers.js';
import { NotificationsPage } from './NotificationsPage.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const READER = '00000000-0000-4000-8000-0000000000a1';

type Calls = { name: string; params: unknown }[];

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown>,
): CapabilityCaller & { readonly calls: Calls } {
  const calls: Calls = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function note(id: string, over: Partial<NotificationWire> = {}): NotificationWire {
  return {
    id,
    createdAt: '2026-12-04T08:00:00.000Z',
    readAt: null,
    kind: 'goal_failed',
    subject: { type: 'goal_run', id: `goal-${id}` },
    data: {},
    ...over,
  } as NotificationWire;
}

function bell(over: Partial<Notifications> = {}): Notifications {
  return {
    items: [],
    unread: 0,
    ready: true,
    applies: true,
    markRead: vi.fn(),
    markAllRead: vi.fn(),
    triggerNames: new Map(),
    refresh: vi.fn(),
    ...over,
  };
}

function shell(http: CapabilityCaller, value: Notifications, children: ReactNode) {
  return (
    <PermissionsProvider>
      <RouteAccessProvider http={http} platformAdmin={false}>
        <NotificationsProvider value={value}>{children}</NotificationsProvider>
      </RouteAccessProvider>
    </PermissionsProvider>
  );
}

function renderPage(http: CapabilityCaller, value: Notifications = bell()) {
  const page = <NotificationsPage http={http} pushes={SILENT_PUSH_SOURCE} />;
  const view = render(shell(http, value, page));
  return { rerender: (next: Notifications) => view.rerender(shell(http, next, page)) };
}

const listCalls = (http: { calls: Calls }) =>
  http.calls.filter((call) => call.name === 'list_notifications');

describe('NotificationsPage (C-036)', () => {
  it('lists the reader’s notifications with the unread count; each subject asks for its kinds, 只看未读 for the unread ones', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(READER, 'owner'),
      list_notifications: (params) => {
        const { unread } = (params ?? {}) as { unread?: boolean };
        return {
          items: unread ? [] : [note('n-1'), note('n-2', { readAt: '2026-12-04T09:00:00.000Z' })],
          unread: 1,
        };
      },
    });
    renderPage(http, bell({ unread: 1 }));

    const list = await screen.findByTestId('notifications-page-list');
    const rows = within(list).getAllByTestId('notification-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toMatch(/你的目标失败了/);
    expect(within(rows[0] as HTMLElement).getByTestId('notification-unread')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).queryByTestId('notification-unread')).toBeNull();
    expect(screen.getByTestId('notifications-unread-count').textContent).toBe('1 条未读');
    expect(listCalls(http)[0]?.params).toEqual({});

    fireEvent.click(screen.getByRole('tab', { name: '动作请求' }));
    await waitFor(() =>
      expect(listCalls(http).at(-1)?.params).toEqual({
        kind: ['action_request_pending', 'action_request_decided'],
      }),
    );
    fireEvent.click(screen.getByTestId('notifications-unread-only'));
    await waitFor(() =>
      expect(listCalls(http).at(-1)?.params).toEqual({
        kind: ['action_request_pending', 'action_request_decided'],
        unread: true,
      }),
    );
    expect((await screen.findByTestId('notifications-page-empty')).textContent).toMatch(
      /没有符合筛选的通知/,
    );

    fireEvent.click(screen.getByRole('tab', { name: '全部' }));
    await waitFor(() => expect(listCalls(http).at(-1)?.params).toEqual({ unread: true }));
    await waitFor(() =>
      expect(screen.getByTestId('notifications-page-empty').textContent).toMatch(/没有未读通知/),
    );
  });

  it('标为已读 marks that one alone, takes its mark off and has the bell read again; a member’s own request opens where they follow it', async () => {
    // A date of another year carries its year, so the day the list is read on is fixed.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-05T12:00:00.000Z') });
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(READER, 'member'),
      list_notifications: () => ({
        items: [
          // C-017: a member does not open the queue; their own request is under 「我发起的」.
          note('n-1', {
            kind: 'action_request_decided',
            subject: { type: 'action_request', id: 'ar-1' },
            data: { status: 'approved' },
          } as Partial<NotificationWire>),
          note('n-2'),
        ],
        unread: 2,
      }),
      mark_notifications_read: () => ({ marked: 1 }),
    });
    const value = bell({ unread: 2 });
    renderPage(http, value);

    const list = await screen.findByTestId('notifications-page-list');
    await waitFor(() =>
      expect(within(list).getAllByRole('link')[0]?.getAttribute('href')).toBe(
        '#/work/approvals/mine/ar-1',
      ),
    );
    const [first] = within(list).getAllByTestId('notification-row');
    const mark = within(first as HTMLElement).getByTestId('notification-mark-read');
    // Its line and its time: two notifications may say the same thing (UX on #1719).
    expect(mark.getAttribute('aria-label')).toMatch(/^标为已读：.+，\d\d-\d\d \d\d:\d\d/);
    fireEvent.click(mark);

    await waitFor(() => expect(value.refresh).toHaveBeenCalledTimes(1));
    expect(http.calls.find((call) => call.name === 'mark_notifications_read')?.params).toEqual({
      ids: ['n-1'],
    });
    const [after, other] = within(list).getAllByTestId('notification-row');
    expect(within(after as HTMLElement).queryByTestId('notification-unread')).toBeNull();
    expect(within(after as HTMLElement).queryByTestId('notification-mark-read')).toBeNull();
    expect(within(other as HTMLElement).getByTestId('notification-mark-read')).toBeTruthy();
  });

  it('a mark that fails says so and leaves the row unread', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(READER, 'owner'),
      list_notifications: () => ({ items: [note('n-1')], unread: 1 }),
      mark_notifications_read: () => {
        throw new Error('boom');
      },
    });
    const value = bell({ unread: 1 });
    renderPage(http, value);
    const list = await screen.findByTestId('notifications-page-list');
    fireEvent.click(await within(list).findByTestId('notification-mark-read'));
    expect(await screen.findByTestId('notifications-mark-error')).toBeTruthy();
    expect(within(list).getByTestId('notification-unread')).toBeTruthy();
    expect(value.refresh).toHaveBeenCalledTimes(1);
  });

  it('says so when there are none yet', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(READER, 'owner'),
      list_notifications: () => ({ items: [], unread: 0 }),
    });
    renderPage(http);
    const empty = await screen.findByTestId('notifications-page-empty');
    expect(empty.textContent).toMatch(/还没有通知/);
    expect(screen.getByTestId('notifications-unread-count').textContent).toBe('全部已读');
    expect(screen.queryByTestId('notifications-page-mark-all')).toBeNull();
  });

  it('加载更多 reads the next page by its cursor', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(READER, 'owner'),
      list_notifications: (params) =>
        (params as { cursor?: string }).cursor === 'c-1'
          ? { items: [note('n-2')], unread: 0 }
          : { items: [note('n-1')], nextCursor: 'c-1', unread: 0 },
    });
    renderPage(http);
    const list = await screen.findByTestId('notifications-page-list');
    fireEvent.click(screen.getByTestId('notifications-more'));
    await waitFor(() => expect(within(list).getAllByTestId('notification-row')).toHaveLength(2));
    expect(listCalls(http).at(-1)?.params).toEqual({ cursor: 'c-1' });
    expect(screen.queryByTestId('notifications-more')).toBeNull();
  });

  it('reads its pages again when the bell’s unread count moves, not on the bell’s first read', async () => {
    let items = [note('n-1')];
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(READER, 'owner'),
      list_notifications: () => ({ items, unread: items.length }),
    });
    const { rerender } = renderPage(http, bell({ ready: false }));
    await screen.findByTestId('notifications-page-list');
    rerender(bell({ unread: 1 }));
    // The bell's first count reads nothing again.
    expect(listCalls(http)).toHaveLength(1);

    items = [note('n-2'), note('n-1')];
    rerender(bell({ unread: 2 }));
    await waitFor(() =>
      expect(screen.getAllByTestId('notification-row').map((r) => r.textContent)).toHaveLength(2),
    );
    expect(listCalls(http)).toHaveLength(2);
  });

  it('全部标为已读 is the bell’s, offered only on 全部: under a subject it would mark the others too (UX on #1719)', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(READER, 'owner'),
      list_notifications: () => ({ items: [note('n-1')], unread: 1 }),
    });
    const value = bell({ unread: 1 });
    renderPage(http, value);
    await screen.findByTestId('notifications-page-list');
    const markAll = screen.getByTestId('notifications-page-mark-all');
    // It appears with a new notification: before 刷新, so 刷新 does not move from under a click.
    expect(markAll.nextElementSibling?.textContent).toBe('刷新');
    expect(markAll.parentElement?.lastElementChild?.textContent).toBe('刷新');
    fireEvent.click(markAll);
    expect(value.markAllRead).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: '工作区' }));
    await waitFor(() => expect(screen.queryByTestId('notifications-page-mark-all')).toBeNull());
    // 只看未读 under 全部 still means all of them.
    fireEvent.click(screen.getByRole('tab', { name: '全部' }));
    fireEvent.click(screen.getByTestId('notifications-unread-only'));
    expect(screen.getByTestId('notifications-page-mark-all')).toBeTruthy();
  });

  it('a role that receives no notifications is told so, and nothing is read (UX on #1719)', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        ...workspaceAs(READER, 'member'),
        caller: { id: READER, role: 'auditor', displayName: READER, kind: 'human' },
      }),
      list_notifications: () => ({ items: [], unread: 0 }),
    });
    renderPage(http, bell({ ready: false, applies: false }));
    expect((await screen.findByTestId('notifications-page-no-role')).textContent).toMatch(
      /你的角色不收通知/,
    );
    expect(listCalls(http)).toHaveLength(0);
    expect(screen.queryByTestId('notifications-loading')).toBeNull();
  });

  it('names the scheduled task a row is about once its name is read (legacy 1035)', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(READER, 'owner'),
      list_notifications: () => ({
        items: [
          note('n-1', {
            kind: 'trigger_run_skipped',
            subject: { type: 'trigger', id: 'tr-1' },
            data: { skipReason: 'budget' },
          } as Partial<NotificationWire>),
        ],
        unread: 1,
      }),
      get_trigger: () => ({ id: 'tr-1', name: '每日巡检' }),
    });
    renderPage(http, bell({ unread: 1 }));
    const list = await screen.findByTestId('notifications-page-list');
    await waitFor(() => expect(list.textContent).toMatch(/定时任务「每日巡检」/));
    expect(within(list).getByRole('link').getAttribute('href')).toBe('#/work/triggers/tr-1');
  });
});
