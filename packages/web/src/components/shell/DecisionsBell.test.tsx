// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { type Decisions, DecisionsProvider } from '../../hooks/useDecisions.js';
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
    ready: true,
    applies: true,
    ...over,
  };
}

function renderBell(value: Decisions) {
  return render(
    <DecisionsProvider value={value}>
      <DecisionsBell />
    </DecisionsProvider>,
  );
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
    expect(foot.map((a) => a.textContent)).toEqual(['待我审批1', '目标1']);
  });

  it("gives 「待我审批」 the nav badge's number: connection requests count with the actions", () => {
    // One decidable action and one connection request (legacy 1023: the footer said 1 while the
    // sidebar's 「待我审批」 said 2 on the same screen).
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
    const foot = within(popover).getByRole('link', { name: /^待我审批/ });
    expect(foot.textContent).toBe('待我审批2');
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

  it('leaves 待我审批 out of the footer for a role that does not read the queue', () => {
    renderBell(decisions({ items: [], actionCount: null }));
    const links = within(openBell()).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['#/work/goals']);
  });
});
