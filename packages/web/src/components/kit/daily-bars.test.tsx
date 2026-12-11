// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type DailyBar, DailyBars, niceCeiling } from './daily-bars.js';

afterEach(cleanup);

function bar(date: string, value: number): DailyBar {
  return {
    key: date,
    value,
    tick: date.slice(5).replace('-', '/'),
    description: `${date}: ${value}`,
  };
}

const BARS = [bar('2026-12-09', 0), bar('2026-12-10', 2), bar('2026-12-11', 8)];

describe('kit/daily-bars', () => {
  it('rounds the top of the scale up to a clean number', () => {
    expect(niceCeiling(0)).toBe(0);
    expect(niceCeiling(8)).toBe(8);
    expect(niceCeiling(7)).toBe(8);
    expect(niceCeiling(5.1)).toBe(6);
    expect(niceCeiling(0.37)).toBe(0.4);
    expect(niceCeiling(0.29)).toBe(0.3);
    expect(niceCeiling(1)).toBe(1);
    expect(niceCeiling(1234)).toBe(1500);
    expect(niceCeiling(2.1)).toBe(2.5);
  });

  it('draws one bar a day against the clean top, and none for a day at zero', () => {
    render(<DailyBars bars={BARS} label="每天的费用" formatTick={(v) => `$${v}`} testId="bars" />);
    const figure = screen.getByTestId('bars');
    const bars = within(figure).getAllByRole('button');
    expect(bars).toHaveLength(3);
    // The scale runs to 8: 8 fills it, 2 is a quarter, 0 draws nothing.
    const fills = bars.map((b) => b.querySelector<HTMLElement>('.dp-bar-fill'));
    expect(fills[0]).toBeNull();
    expect(fills[1]?.style.height).toBe('25%');
    expect(fills[2]?.style.height).toBe('100%');
    // The grid names the top, the middle and zero, in the caller's format.
    expect(within(figure).getByTestId('bars-ticks').textContent).toBe('$8$4$0');
    // The first and last days name the axis.
    expect(within(figure).getByTestId('bars-axis').textContent).toBe('12/0912/11');
    expect(within(figure).getByTestId('bars-axis').querySelectorAll('time')).toHaveLength(2);
  });

  it('names every bar for assistive technology and keeps one tab stop that arrows move', () => {
    const onActiveChange = vi.fn();
    render(
      <DailyBars
        bars={BARS}
        label="每天的费用"
        formatTick={String}
        onActiveChange={onActiveChange}
        testId="bars"
      />,
    );
    const group = screen.getByRole('toolbar', { name: '每天的费用' });
    const bars = within(group).getAllByRole('button');
    expect(bars.map((b) => b.getAttribute('aria-label'))).toEqual([
      '2026-12-09: 0',
      '2026-12-10: 2',
      '2026-12-11: 8',
    ]);
    // The latest day is the tab stop.
    expect(bars.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);

    fireEvent.focus(bars[2] as HTMLElement);
    expect(onActiveChange).toHaveBeenLastCalledWith('2026-12-11');
    fireEvent.keyDown(bars[2] as HTMLElement, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(bars[1]);
    expect(onActiveChange).toHaveBeenLastCalledWith('2026-12-10');
    fireEvent.keyDown(bars[1] as HTMLElement, { key: 'Home' });
    expect(document.activeElement).toBe(bars[0]);
    fireEvent.keyDown(bars[0] as HTMLElement, { key: 'End' });
    expect(document.activeElement).toBe(bars[2]);
    fireEvent.blur(bars[2] as HTMLElement);
    expect(onActiveChange).toHaveBeenLastCalledWith(null);
  });

  it('follows the pointer, and marks the day the caller holds active', () => {
    const onActiveChange = vi.fn();
    const { rerender } = render(
      <DailyBars
        bars={BARS}
        label="每天的费用"
        formatTick={String}
        onActiveChange={onActiveChange}
        testId="bars"
      />,
    );
    const bars = screen.getAllByRole('button');
    fireEvent.mouseEnter(bars[1] as HTMLElement);
    expect(onActiveChange).toHaveBeenLastCalledWith('2026-12-10');
    fireEvent.mouseLeave(bars[1] as HTMLElement);
    expect(onActiveChange).toHaveBeenLastCalledWith(null);

    rerender(
      <DailyBars
        bars={BARS}
        label="每天的费用"
        formatTick={String}
        onActiveChange={onActiveChange}
        active="2026-12-10"
        testId="bars"
      />,
    );
    expect(screen.getAllByRole('button').map((b) => b.dataset.active)).toEqual([
      undefined,
      'true',
      undefined,
    ]);
  });

  it('draws an empty scale when every day is zero', () => {
    render(
      <DailyBars
        bars={[bar('2026-12-10', 0), bar('2026-12-11', 0)]}
        label="每天的费用"
        formatTick={String}
        testId="bars"
      />,
    );
    expect(screen.getByTestId('bars-ticks').textContent).toBe('0');
    expect(document.querySelectorAll('.dp-bar-fill')).toHaveLength(0);
  });
});
