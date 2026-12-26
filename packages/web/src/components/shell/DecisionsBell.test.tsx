// @vitest-environment jsdom
import type { NotificationWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Decisions, DecisionsProvider } from '../../hooks/useDecisions.js';
import { type Notifications, NotificationsProvider } from '../../hooks/useNotifications.js';
import type { DecisionItem } from '../../lib/decisions.js';
import { BELL_ROWS, DecisionsBell } from './DecisionsBell.js';

afterEach(cleanup);

function row(n: number, over: Partial<DecisionItem> = {}): DecisionItem {
  return {
    key: `action:${n}`,
    kind: 'action',
    title: `动作 ${n}`,
    detail: '动作审批 · 中影响',
    href: `#/work/approvals/${n}`,
    since: null,
    ...over,
  };
}

function decisions(over: Partial<Decisions> = {}): Decisions {
  const items = over.items ?? [];
  return {
    items,
    counts: { approvals: items.length, goals: 0, total: items.length },
    actionCount: items.length,
    goalCount: 0,
    ready: true,
    incomplete: false,
    refresh: vi.fn(),
    applies: true,
    ...over,
  };
}

function renderBell(value: Decisions, notes?: Notifications) {
  return render(
    <DecisionsProvider value={value}>
      {notes ? (
        <NotificationsProvider value={notes}>
          <DecisionsBell />
        </NotificationsProvider>
      ) : (
        <DecisionsBell />
      )}
    </DecisionsProvider>,
  );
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

function notifications(over: Partial<Notifications> = {}): Notifications {
  const items = over.items ?? [];
  return {
    items,
    unread: items.filter((n) => n.readAt === null).length,
    ready: true,
    applies: true,
    markRead: vi.fn(),
    markAllRead: vi.fn(),
    triggerNames: new Map(),
    refresh: vi.fn(),
    ...over,
  };
}

function openBell() {
  fireEvent.click(screen.getByTestId('decisions-bell'));
  return screen.getByTestId('decisions-popover');
}

describe('DecisionsBell', () => {
  it('says how many wait in its name and on its count, and lists them oldest first', () => {
    renderBell(
      decisions({
        items: [row(1), row(2, { kind: 'goal', key: 'goal:2', href: '#/work/goals/2' })],
        counts: { approvals: 1, goals: 1, total: 2 },
        actionCount: 1,
        goalCount: 1,
      }),
    );
    const bell = screen.getByRole('button', { name: /^等你决定：2 件$/ });
    expect(bell.textContent).toBe('2');
    const popover = openBell();
    const rows = within(popover).getAllByTestId('decision-row');
    expect(rows.map((r) => r.getAttribute('data-kind'))).toEqual(['action', 'goal']);
    expect(
      within(rows[0] as HTMLElement)
        .getByRole('link')
        .getAttribute('href'),
    ).toBe('#/work/approvals/1');
    const foot = within(popover).getAllByRole('link').slice(-2);
    expect(foot.map((a) => a.getAttribute('href'))).toEqual(['#/work/approvals', '#/work/goals']);
    expect(foot.map((a) => a.textContent)).toEqual(['审批中心1', '目标1']);
  });

  it("gives 「审批中心」 the nav badge's number: connection requests count with the actions", () => {
    // One decidable action and one connection request (legacy 1023: the footer said 1 while the
    // sidebar's 「审批中心」 said 2 on the same screen).
    renderBell(
      decisions({
        items: [
          row(1),
          row(2, {
            kind: 'connectionRequest',
            key: 'connectionRequest:2',
            href: '#/work/approvals?tab=requests',
          }),
        ],
        counts: { approvals: 2, goals: 0, total: 2 },
        actionCount: 1,
      }),
    );
    const popover = openBell();
    const foot = within(popover).getByRole('link', { name: /^审批中心/ });
    expect(foot.textContent).toBe('审批中心2');
  });

  it('shows the first few and sends the rest to 今天', () => {
    const items = Array.from({ length: BELL_ROWS + 3 }, (_, i) => row(i));
    renderBell(decisions({ items }));
    const popover = openBell();
    expect(within(popover).getAllByTestId('decision-row')).toHaveLength(BELL_ROWS);
    const more = within(popover).getByRole('link', { name: /^还有 3 件/ });
    expect(more.getAttribute('href')).toBe('#/work/today');
  });

  it('says so when nothing waits, with no count on the bell', () => {
    renderBell(decisions({ items: [] }));
    const bell = screen.getByRole('button', { name: '等你决定' });
    expect(bell.querySelector('.decisions-bell-count')).toBeNull();
    expect(within(openBell()).getByTestId('decisions-empty').textContent).toMatch(
      /现在没有等你决定的事/,
    );
  });

  it('legacy 1232: when part could not be read it never says nothing waits, and offers to try again', () => {
    const value = decisions({ incomplete: true });
    renderBell(value);
    fireEvent.click(screen.getByTestId('decisions-bell'));
    expect(screen.queryByTestId('decisions-empty')).toBeNull();
    const note = screen.getByTestId('decisions-incomplete');
    expect(note.textContent).toContain('没读到');
    fireEvent.click(within(note).getByRole('button', { name: '重试' }));
    expect(value.refresh).toHaveBeenCalledTimes(1);
  });

  it('the goals link is left out while the goals have not been read', () => {
    renderBell(decisions({ incomplete: true, goalCount: null }));
    const links = within(openBell()).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['审批中心0']);
  });

  it('a row the reader cannot open stays as text', () => {
    renderBell(decisions({ items: [row(1, { href: null })] }));
    const [only] = within(openBell()).getAllByTestId('decision-row');
    expect(within(only as HTMLElement).queryByRole('link')).toBeNull();
  });

  it('is not there for a reader who can decide nothing (D9), nor before the shell provides it', () => {
    renderBell(decisions({ applies: false }));
    expect(screen.queryByTestId('decisions-bell')).toBeNull();
    cleanup();
    render(<DecisionsBell />);
    expect(screen.queryByTestId('decisions-bell')).toBeNull();
  });

  it('leaves 审批中心 out of the footer for a role that does not read the queue', () => {
    renderBell(decisions({ items: [], actionCount: null }));
    const links = within(openBell()).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['#/work/goals']);
  });
});

describe('DecisionsBell — 通知 (CB7)', () => {
  it('keeps 「等你决定」 as the count, adds a dot and the unread number to its name, and opens there while something waits', () => {
    renderBell(
      decisions({ items: [row(1)] }),
      notifications({ items: [note('n-1'), note('n-2')] }),
    );
    const bell = screen.getByRole('button', { name: /^等你决定：1 件，2 条未读通知$/ });
    expect(bell.querySelector('.decisions-bell-count')?.textContent).toBe('1');
    expect(within(bell).getByTestId('notifications-dot')).toBeTruthy();
    const popover = openBell();
    expect(
      within(popover)
        .getByRole('tab', { name: /等你决定/ })
        .getAttribute('aria-selected'),
    ).toBe('true');
    expect(within(popover).getAllByTestId('decision-row')).toHaveLength(1);
    fireEvent.click(within(popover).getByTestId('bell-tab-notifications'));
    expect(within(popover).getAllByTestId('notification-row')).toHaveLength(2);
    expect(within(popover).queryByTestId('decision-row')).toBeNull();
  });

  it('opens on 通知 when nothing waits and something is unread', () => {
    renderBell(decisions({ items: [] }), notifications({ items: [note('n-1')] }));
    const popover = openBell();
    expect(within(popover).getByRole('tab', { name: /通知/ }).getAttribute('aria-selected')).toBe(
      'true',
    );
    const [only] = within(popover).getAllByTestId('notification-row');
    expect(only?.textContent).toMatch(/你的目标失败了/);
    expect(within(only as HTMLElement).getByTestId('notification-unread')).toBeTruthy();
  });

  it('opening a row marks it read and closes the popover; a read row is not marked again', () => {
    const notes = notifications({
      items: [note('n-1'), note('n-2', { readAt: '2026-12-04T09:00:00.000Z' })],
    });
    renderBell(decisions({ items: [] }), notes);
    let popover = openBell();
    const [first, second] = within(popover).getAllByTestId('notification-row');
    expect(within(second as HTMLElement).queryByTestId('notification-unread')).toBeNull();
    const link = within(first as HTMLElement).getByRole('link');
    expect(link.getAttribute('href')).toBe('#/work/goals/goal-n-1');
    fireEvent.click(link);
    expect(notes.markRead).toHaveBeenCalledWith(['n-1']);
    expect(screen.queryByTestId('decisions-popover')).toBeNull();
    popover = openBell();
    fireEvent.click(within(popover).getByTestId('bell-tab-notifications'));
    const [, readRow] = within(popover).getAllByTestId('notification-row');
    fireEvent.click(within(readRow as HTMLElement).getByRole('link'));
    expect(notes.markRead).toHaveBeenCalledTimes(1);
  });

  it('a scheduled task’s notification opens its page and names it once read (legacy 1035)', () => {
    const skipped = note('n-1', {
      kind: 'trigger_run_skipped',
      subject: { type: 'trigger', id: 'tr-1' },
      data: { skipReason: 'budget' },
    } as Partial<NotificationWire>);
    renderBell(decisions({ items: [] }), notifications({ items: [skipped] }));
    let [only] = within(openBell()).getAllByTestId('notification-row');
    expect(
      within(only as HTMLElement)
        .getByRole('link')
        .getAttribute('href'),
    ).toBe('#/work/triggers/tr-1');
    expect(only?.textContent).toMatch(/定时任务这次没有运行：工作区当天的花费已到日成本上限/);
    expect(only?.textContent).not.toMatch(/「/);
    cleanup();

    renderBell(
      decisions({ items: [] }),
      notifications({ items: [skipped], triggerNames: new Map([['tr-1', '每日巡检']]) }),
    );
    [only] = within(openBell()).getAllByTestId('notification-row');
    expect(only?.textContent).toMatch(/定时任务「每日巡检」/);
  });

  it('全部标为已读 marks them all; it is not there when nothing is unread', () => {
    const notes = notifications({ items: [note('n-1')] });
    renderBell(decisions({ items: [] }), notes);
    fireEvent.click(within(openBell()).getByTestId('notifications-mark-all'));
    expect(notes.markAllRead).toHaveBeenCalledTimes(1);
    cleanup();
    renderBell(
      decisions({ items: [] }),
      notifications({ items: [note('n-1', { readAt: '2026-12-04T09:00:00.000Z' })] }),
    );
    const bell = screen.getByRole('button', { name: '等你决定' });
    expect(within(bell).queryByTestId('notifications-dot')).toBeNull();
    fireEvent.click(bell);
    const popover = screen.getByTestId('decisions-popover');
    fireEvent.click(within(popover).getByTestId('bell-tab-notifications'));
    expect(within(popover).queryByTestId('notifications-mark-all')).toBeNull();
  });

  it('查看全部通知 opens the 通知 page and closes the popover; with none yet it is not there (C-036)', () => {
    renderBell(decisions({ items: [] }), notifications({ items: [note('n-1')] }));
    const all = within(openBell()).getByTestId('notifications-see-all');
    expect(all.getAttribute('href')).toBe('#/work/notifications');
    expect(all.textContent).toBe('查看全部通知');
    fireEvent.click(all);
    expect(screen.queryByTestId('decisions-popover')).toBeNull();
    cleanup();
    renderBell(decisions({ items: [] }), notifications({ items: [] }));
    const popover = openBell();
    fireEvent.click(within(popover).getByTestId('bell-tab-notifications'));
    expect(within(popover).queryByTestId('notifications-see-all')).toBeNull();
  });

  it('says so when there are none yet', () => {
    renderBell(decisions({ items: [] }), notifications({ items: [] }));
    const popover = openBell();
    fireEvent.click(within(popover).getByTestId('bell-tab-notifications'));
    expect(within(popover).getByTestId('notifications-empty').textContent).toMatch(/还没有通知/);
  });

  it('for a reader who can decide nothing but has notifications, the bell is 通知 alone', () => {
    renderBell(decisions({ applies: false }), notifications({ items: [note('n-1')] }));
    const bell = screen.getByRole('button', { name: '通知：1 条未读通知' });
    expect(bell.querySelector('.decisions-bell-count')).toBeNull();
    const popover = openBell();
    expect(within(popover).queryByRole('tablist')).toBeNull();
    expect(within(popover).getAllByTestId('notification-row')).toHaveLength(1);
  });
});
