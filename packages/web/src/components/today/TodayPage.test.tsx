// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Decisions, DecisionsProvider } from '../../hooks/useDecisions.js';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import type { NotificationCreatedPush, TaskUpdatedPush } from '../../lib/ws-client.js';
import { TodayPage } from './TodayPage.js';

afterEach(cleanup);

const WORKSPACE = {
  id: 'ws-1',
  name: 'Acme',
  createdAt: '2026-01-01T00:00:00Z',
  principalCount: 3,
  gatekeeperCount: 1,
  caller: { id: 'p-1', role: 'owner', displayName: 'Ada', kind: 'human' },
};

const READINESS = { principalId: 'p-1', ready: true, missing: [], gates: [], workers: [] };

function goal(
  id: string,
  status: string,
  pauseReason: string | null = null,
  over: Record<string, unknown> = {},
) {
  return {
    id,
    status,
    pauseReason,
    pausedByAuthority: null,
    statement: id,
    updatedAt: '2026-12-01T00:00:00Z',
    stepCounts: {
      pending: 1,
      ready: 0,
      running: 0,
      waiting: 1,
      succeeded: 2,
      failed: 0,
      cancelled: 0,
      skipped: 0,
    },
    ...over,
  };
}

type Script = Record<string, (params: unknown) => unknown>;

function caller(script: Script): CapabilityCaller & {
  readonly calls: { name: string; params: unknown }[];
} {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const answer = script[name];
      if (!answer) throw new Error(`unscripted ${name}`);
      return answer(params);
    }) as CapabilityCaller['call'],
  };
}

const NOTHING_WAITS: Decisions = {
  items: [],
  counts: { approvals: 0, goals: 0, total: 0 },
  actionCount: 0,
  goalCount: 0,
  ready: true,
  incomplete: false,
  refresh: () => {},
  applies: true,
};

function renderToday(
  options: {
    http?: Script;
    ws?: Script;
    decisions?: Decisions;
    onOpenChat?: (id: string) => void;
    pushes?: PushSource;
  } = {},
) {
  const http = caller({
    get_workspace: () => WORKSPACE,
    execution_readiness: () => READINESS,
    list_goals: () => ({ items: [] }),
    ...options.http,
  });
  const ws = caller({ list_chats: () => ({ items: [] }), ...options.ws });
  const onOpenChat = options.onOpenChat ?? vi.fn();
  render(
    <PermissionsProvider>
      <DecisionsProvider value={options.decisions ?? NOTHING_WAITS}>
        <TodayPage
          http={http}
          client={ws}
          pushes={options.pushes ?? SILENT_PUSH_SOURCE}
          onOpenChat={onOpenChat}
        />
      </DecisionsProvider>
    </PermissionsProvider>,
  );
  return { http, ws, onOpenChat };
}

describe('TodayPage', () => {
  it('greets the person by name', async () => {
    renderToday();
    expect(await screen.findByRole('heading', { level: 1, name: /Ada$/ })).toBeTruthy();
  });

  it('asking starts a chat, sends the question there with a key, and opens it', async () => {
    const onOpenChat = vi.fn();
    const { ws } = renderToday({
      onOpenChat,
      ws: {
        new_chat: () => ({ id: 'c-9' }),
        send_chat_message: () => ({ turnId: 't-1', changed: true }),
      },
    });
    const box = screen.getByRole('textbox', { name: '问智能体' });
    fireEvent.change(box, { target: { value: '  汇总本周工单  ' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(onOpenChat).toHaveBeenCalledWith('c-9'));
    const send = ws.calls.find((c) => c.name === 'send_chat_message');
    expect(send?.params).toMatchObject({ chatId: 'c-9', text: '汇总本周工单' });
    expect(typeof (send?.params as { idempotencyKey?: unknown }).idempotencyKey).toBe('string');
  });

  it('a failed send keeps the question, and trying again reuses the chat and the key', async () => {
    let fail = true;
    const { ws } = renderToday({
      ws: {
        new_chat: () => ({ id: 'c-1' }),
        send_chat_message: () => {
          if (fail) throw new Error('timed out');
          return { turnId: 't-1', changed: false };
        },
      },
    });
    const box = screen.getByRole('textbox', { name: '问智能体' }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '查一下' } });
    fireEvent.click(screen.getByRole('button', { name: /开始对话/ }));
    await screen.findByRole('alert');
    expect(box.value).toBe('查一下');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /开始对话/ }));
    await waitFor(() =>
      expect(ws.calls.filter((c) => c.name === 'send_chat_message')).toHaveLength(2),
    );
    const [first, second] = ws.calls.filter((c) => c.name === 'send_chat_message');
    expect(ws.calls.filter((c) => c.name === 'new_chat')).toHaveLength(1);
    expect((second?.params as { idempotencyKey: string }).idempotencyKey).toBe(
      (first?.params as { idempotencyKey: string }).idempotencyKey,
    );
  });

  it('lists what waits on the person, or says nothing does', async () => {
    renderToday({
      decisions: {
        ...NOTHING_WAITS,
        items: [
          {
            key: 'goal:g',
            kind: 'goal',
            title: '整理工单',
            detail: '目标 · 等你确认后开始',
            href: '#/work/goals/g',
            since: null,
          },
        ],
        counts: { approvals: 0, goals: 1, total: 1 },
      },
    });
    const card = screen.getByTestId('today-decisions');
    expect(within(card).getAllByTestId('decision-row')).toHaveLength(1);
    cleanup();
    renderToday();
    expect(screen.getByTestId('today-decisions').textContent).toMatch(/现在没有等你决定的事/);
  });

  it('legacy 1232: when part could not be read it does not say nothing waits', () => {
    renderToday({ decisions: { ...NOTHING_WAITS, incomplete: true } });
    const card = screen.getByTestId('today-decisions');
    expect(card.textContent).not.toMatch(/现在没有等你决定的事/);
    expect(within(card).getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('an action says its system and whom it acts for, and only then are the names read', async () => {
    const item = {
      key: 'action:ar-1',
      kind: 'action' as const,
      title: '重启容器',
      detail: '动作 · 高影响',
      href: '#/work/approvals/ar-1',
      since: null,
      impact: 'high' as const,
      target: { gatekeeperId: 'g-1', onBehalfOf: 'p-2' },
    };
    const names = {
      list_gatekeepers: () => ({ items: [{ id: 'g-1', name: '工单系统' }] }),
      list_principals: () => ({ items: [{ id: 'p-2', displayName: '周岚' }] }),
    };
    const { http } = renderToday({
      http: names,
      decisions: {
        ...NOTHING_WAITS,
        items: [item],
        counts: { approvals: 1, goals: 0, total: 1 },
        actionCount: 1,
      },
    });
    await waitFor(() =>
      expect(screen.getByTestId('decision-row').textContent).toContain(
        '动作 · 高影响 · 工单系统 · 代表 周岚',
      ),
    );
    expect(http.calls.some((c) => c.name === 'list_gatekeepers')).toBe(true);
    cleanup();
    const quiet = renderToday({ http: names });
    await waitFor(() => expect(quiet.http.calls.some((c) => c.name === 'list_goals')).toBe(true));
    expect(quiet.http.calls.some((c) => c.name === 'list_gatekeepers')).toBe(false);
  });

  it('folds what waits past the first five, counting each admin proposal', () => {
    const items = Array.from({ length: 7 }, (_, n) => ({
      key: `k-${n}`,
      kind: n === 6 ? ('adminProposals' as const) : ('goal' as const),
      title: `t-${n}`,
      detail: '',
      href: null,
      since: null,
    }));
    renderToday({
      decisions: { ...NOTHING_WAITS, items, counts: { approvals: 3, goals: 6, total: 9 } },
    });
    expect(screen.getAllByTestId('decision-row')).toHaveLength(5);
    const toggle = screen.getByTestId('today-decisions-toggle');
    expect(toggle.textContent).toBe('还有 4 件');
    fireEvent.click(toggle);
    expect(screen.getAllByTestId('decision-row')).toHaveLength(7);
    expect(toggle.textContent).toBe('收起');
    cleanup();
    renderToday({
      decisions: {
        ...NOTHING_WAITS,
        items: items.slice(0, 5),
        counts: { approvals: 0, goals: 5, total: 5 },
      },
    });
    expect(screen.queryByTestId('today-decisions-toggle')).toBeNull();
  });

  it('in one column the agent’s card comes second, in the document as on screen', async () => {
    const order = () =>
      ['today-decisions', 'today-agent', 'today-goals', 'today-chats']
        .map((id) => screen.getByTestId(id))
        .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
        .map((node) => node.getAttribute('data-testid'));
    renderToday();
    await screen.findByTestId('today-goals');
    expect(order()).toEqual(['today-decisions', 'today-goals', 'today-agent', 'today-chats']);
    cleanup();
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('1179px'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    try {
      renderToday();
      await screen.findByTestId('today-goals');
      expect(order()).toEqual(['today-decisions', 'today-agent', 'today-goals', 'today-chats']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('counts the person’s own goals by how they stand', async () => {
    const { http } = renderToday({
      http: {
        list_goals: () => ({
          items: [
            goal('a', 'proposed'),
            goal('b', 'running'),
            goal('c', 'verifying'),
            goal('d', 'paused', 'requested'),
            goal('e', 'completed'),
            goal('f', 'failed'),
          ],
        }),
      },
    });
    const strip = await screen.findByTestId('today-goal-strip');
    const cells = within(strip).getAllByRole('listitem');
    expect(cells.map((cell) => cell.getAttribute('data-status'))).toEqual([
      'waiting',
      'running',
      'paused',
      'done',
      'ended',
    ]);
    expect(cells.map((cell) => cell.querySelector('.dp-strip-count')?.textContent)).toEqual([
      '1',
      '2',
      '1',
      '1',
      '1',
    ]);
    expect(http.calls.find((c) => c.name === 'list_goals')?.params).toMatchObject({
      onBehalfOf: 'p-1',
    });
  });

  it('lists up to three goals still open: the ones that wait on the person first, then the latest', async () => {
    renderToday({
      http: {
        list_goals: () => ({
          items: [
            goal('old', 'running', null, { updatedAt: '2026-12-01T00:00:00Z' }),
            goal('new', 'running', null, { updatedAt: '2026-12-03T00:00:00Z' }),
            goal('mid', 'paused', 'requested', { updatedAt: '2026-12-02T00:00:00Z' }),
            goal('asks', 'paused', 'needs_decision', { updatedAt: '2026-11-01T00:00:00Z' }),
            goal('done', 'completed', null, { updatedAt: '2026-12-04T00:00:00Z' }),
          ],
        }),
      },
    });
    const rows = await screen.findAllByTestId('today-goal');
    expect(rows.map((row) => row.getAttribute('href'))).toEqual([
      '#/work/goals/asks',
      '#/work/goals/new',
      '#/work/goals/mid',
    ]);
    expect(rows[0]?.textContent).toContain('2 / 4 步');
    // Only the pause that needs an answer is coloured as one.
    expect(rows[0]?.querySelector('.today-goal-state')?.className).toContain('chip-warn');
    expect(rows[2]?.querySelector('.today-goal-state')?.className).toContain('chip-neutral');
  });

  it('GO19a-2: a running goal whose checkpoint this person decides counts and sorts as waiting on them, and says so', async () => {
    renderToday({
      decisions: {
        ...NOTHING_WAITS,
        items: [
          {
            key: 'checkpoint:cp-1',
            kind: 'checkpoint',
            title: '新证书对吗？',
            detail: '检查点 · 4 小时后到期 · 你的目标',
            href: '#/work/goals/held',
            since: '2026-12-01T00:00:00Z',
            goalRunId: 'held',
          },
        ],
        counts: { approvals: 0, goals: 1, total: 1 },
      },
      http: {
        list_goals: () => ({
          items: [
            goal('new', 'running', null, { updatedAt: '2026-12-03T00:00:00Z' }),
            goal('held', 'running'),
          ],
        }),
      },
    });
    const [first, second] = await screen.findAllByTestId('today-goal');
    expect(first?.getAttribute('href')).toBe('#/work/goals/held');
    expect(first?.querySelector('.today-goal-state')?.className).toContain('chip-warn');
    expect(first?.querySelector('.today-goal-state')?.textContent).toContain('等你决定');
    expect(second?.querySelector('.today-goal-state')?.textContent).not.toContain('等你决定');
    const cells = within(screen.getByTestId('today-goal-strip')).getAllByRole('listitem');
    expect(cells.map((cell) => cell.querySelector('.dp-strip-count')?.textContent)).toEqual([
      '1',
      '1',
      '0',
    ]);
  });

  describe('legacy 1236: the goals card follows the goals', () => {
    function pushed() {
      const task = new Set<(event: TaskUpdatedPush) => void>();
      const notice = new Set<(event: NotificationCreatedPush) => void>();
      const pushes: PushSource = {
        ...SILENT_PUSH_SOURCE,
        onTaskUpdated: (handler) => {
          task.add(handler);
          return () => task.delete(handler);
        },
        onNotificationCreated: (handler) => {
          notice.add(handler);
          return () => notice.delete(handler);
        },
      };
      return {
        pushes,
        taskUpdated: () => {
          for (const fn of task) fn({ id: 't-1', status: 'completed' } as TaskUpdatedPush);
        },
        notified: (type: string) => {
          for (const fn of notice)
            fn({ notification: { subject: { type, id: 'x' } } } as NotificationCreatedPush);
        },
      };
    }
    const state = () => screen.queryByTestId('today-goal')?.querySelector('.today-goal-state');
    const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('a Task update reads them again, and again for what the platform does next', async () => {
      let now = goal('a', 'running');
      const { pushes, taskUpdated } = pushed();
      const { http } = renderToday({ pushes, http: { list_goals: () => ({ items: [now] }) } });
      await settle();
      expect(state()?.textContent).toContain('进行中');
      taskUpdated();
      await settle();
      // The step after it starts, or the goal stops, only after the push has gone out.
      now = goal('a', 'paused', 'needs_decision');
      await settle(2_000);
      expect(state()?.textContent).toContain('已暂停');
      expect(http.calls.filter((call) => call.name === 'list_goals')).toHaveLength(3);
    });

    it('a notification about a goal does; one about something else does not', async () => {
      let now = goal('a', 'running');
      const { pushes, notified } = pushed();
      const { http } = renderToday({ pushes, http: { list_goals: () => ({ items: [now] }) } });
      await settle();
      const reads = () => http.calls.filter((call) => call.name === 'list_goals').length;
      now = goal('a', 'completed');
      notified('action_request');
      await settle();
      expect(reads()).toBe(1);
      notified('goal_run');
      await settle();
      expect(reads()).toBe(2);
      expect(screen.queryByTestId('today-goal')).toBeNull();
    });

    it('one moved from elsewhere, which pushes nothing, shows within half a minute; none open is not asked for', async () => {
      let now = goal('a', 'running');
      const { http } = renderToday({ http: { list_goals: () => ({ items: [now] }) } });
      await settle();
      now = goal('a', 'completed');
      await settle(30_000);
      expect(screen.queryByTestId('today-goal')).toBeNull();
      await settle(120_000);
      expect(http.calls.filter((call) => call.name === 'list_goals')).toHaveLength(2);
    });
  });

  it('with every goal over, counts them and lists none', async () => {
    renderToday({ http: { list_goals: () => ({ items: [goal('a', 'completed')] }) } });
    await screen.findByTestId('today-goal-strip');
    expect(screen.queryByTestId('today-goal-list')).toBeNull();
  });

  it('shows an auditor no goals of its own: it reads goals but never confirms one (D9)', async () => {
    const { http } = renderToday({
      http: {
        get_workspace: () => ({ ...WORKSPACE, caller: { ...WORKSPACE.caller, role: 'auditor' } }),
        list_goals: () => ({ items: [goal('a', 'proposed')] }),
      },
    });
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    await screen.findByTestId('today-decisions');
    expect(screen.queryByTestId('today-goals')).toBeNull();
    expect(http.calls.some((c) => c.name === 'list_goals')).toBe(false);
  });

  it('says which chat is being answered', async () => {
    const chat = (id: string, running: boolean) => ({
      id,
      title: id,
      lastActivityAt: '2026-12-01T01:00:00Z',
      archivedAt: null,
      hasRunningTurn: running,
      hasQueuedTurn: false,
    });
    renderToday({ ws: { list_chats: () => ({ items: [chat('a', true), chat('b', false)] }) } });
    const state = await screen.findByTestId('today-chat-running');
    expect(state.closest('a')?.getAttribute('href')).toBe('#/work/chats/a');
    expect(screen.getAllByTestId('today-chat-running')).toHaveLength(1);
  });

  it('lists the newest active chats first, at most five', async () => {
    const chat = (id: string, at: string, archivedAt: string | null = null) => ({
      id,
      title: `chat ${id}`,
      lastActivityAt: at,
      archivedAt,
    });
    renderToday({
      ws: {
        list_chats: () => ({
          items: [
            chat('1', '2026-12-01T01:00:00Z'),
            chat('2', '2026-12-01T06:00:00Z'),
            chat('3', '2026-12-01T03:00:00Z', '2026-12-01T04:00:00Z'),
            chat('4', '2026-12-01T05:00:00Z'),
            chat('5', '2026-12-01T02:00:00Z'),
            chat('6', '2026-12-01T00:30:00Z'),
            chat('7', '2026-12-01T00:10:00Z'),
          ],
        }),
      },
    });
    const list = await screen.findByRole('list', { name: '最近对话' });
    expect(
      within(list)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href')),
    ).toEqual([
      '#/work/chats/2',
      '#/work/chats/4',
      '#/work/chats/5',
      '#/work/chats/1',
      '#/work/chats/6',
    ]);
  });
});
