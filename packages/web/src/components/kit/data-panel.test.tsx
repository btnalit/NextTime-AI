// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Meter, Ring, StatTile, StatusStrip } from './data-panel.js';

afterEach(cleanup);

describe('kit/data-panel', () => {
  it('Ring draws the share as an arc and is hidden from assistive technology', () => {
    const { container } = render(
      <Ring value={3} total={12} tone="ok">
        3
      </Ring>,
    );
    const ring = container.querySelector('.dp-ring') as HTMLElement;
    expect(ring.getAttribute('aria-hidden')).toBe('true');
    const arcs = ring.querySelectorAll('circle');
    expect(arcs).toHaveLength(2);
    const [drawn, circumference] = (arcs[1]?.getAttribute('stroke-dasharray') ?? '')
      .split(' ')
      .map(Number);
    expect((drawn as number) / (circumference as number)).toBeCloseTo(0.25, 5);
    expect(arcs[1]?.getAttribute('stroke')).toBe('var(--ok)');
    expect(ring.textContent).toBe('3');
  });

  it('Ring draws no arc for an empty share, and takes a series colour when given one', () => {
    const { container, rerender } = render(<Ring value={0} total={0} />);
    expect(container.querySelectorAll('circle')).toHaveLength(1);
    rerender(<Ring value={3} total={5} size={56} series={1} />);
    expect(container.querySelectorAll('circle')[1]?.getAttribute('stroke')).toBe('var(--chart-1)');
  });

  it('StatusStrip names every status in text, after its count, and colours only the ones that ask something', () => {
    render(
      <StatusStrip
        label="我的任务"
        testId="strip"
        items={[
          { key: 'running', label: '运行中', count: 3, tone: 'info', href: '#/work/tasks' },
          { key: 'waiting', label: '等待审批', count: 1, tone: 'warn', sub: '等运维审批' },
          { key: 'done', label: '已完成', count: 6, tone: 'ok' },
        ]}
      />,
    );
    const strip = screen.getByRole('list', { name: '我的任务' });
    const cells = within(strip).getAllByRole('listitem');
    expect(cells.map((cell) => cell.getAttribute('data-status'))).toEqual([
      'running',
      'waiting',
      'done',
    ]);
    expect(cells[0]?.textContent).toBe('3运行中');
    expect(cells.map((cell) => cell.querySelector('[data-tone]')?.textContent)).toEqual([
      undefined,
      '1',
      undefined,
    ]);
    expect(
      within(cells[0] as HTMLElement)
        .getByRole('link')
        .getAttribute('href'),
    ).toBe('#/work/tasks');
    expect(within(cells[1] as HTMLElement).queryByRole('link')).toBeNull();
    expect(cells[1]?.textContent).toContain('等运维审批');
  });

  it('Meter writes each reading above its segment, hatches the rest and names it all in text', () => {
    render(
      <Meter
        label="每工作区日成本"
        testId="meter"
        segments={[{ key: 'used', label: '已用', value: 23, display: '$23.0', series: 1 }]}
        rest={{ label: '剩余', value: 27, display: '$27.0' }}
      />,
    );
    const meter = screen.getByTestId('meter');
    expect(meter.querySelector('figcaption')?.textContent).toBe(
      '每工作区日成本: 已用 46% $23.0; 剩余 54% $27.0',
    );
    const fills = meter.querySelectorAll('.dp-meter-bar > span');
    expect(fills[0]?.className).toBe('dp-meter-fill dp-series-1');
    expect(fills[1]?.className).toBe('dp-meter-rest');
    expect((fills[0] as HTMLElement).style.flexBasis).toBe('46%');
    expect(meter.querySelector('.dp-legend')?.textContent).toBe('已用剩余');
  });

  it('Meter leaves out an empty rest', () => {
    render(
      <Meter
        label="Tokens"
        testId="meter"
        segments={[
          { key: 'in', label: '输入', value: 3, series: 1 },
          { key: 'out', label: '输出', value: 1, series: 2 },
        ]}
        rest={{ label: '剩余', value: 0 }}
      />,
    );
    expect(screen.getByTestId('meter').querySelectorAll('.dp-meter-bar > span')).toHaveLength(2);
  });

  it('StatTile is a link when it has one, with its label, figure, unit and context line', () => {
    const { rerender } = render(
      <StatTile label="工作区" value={4} unit="个" sub="不含验收残留" testId="tile" />,
    );
    const tile = screen.getByTestId('tile');
    expect(tile.tagName).toBe('DIV');
    expect(tile.textContent).toBe('工作区4个不含验收残留');
    rerender(
      <StatTile
        label="待审批"
        value={3}
        href="#/work/approvals"
        icon={<svg aria-hidden="true" />}
        deco="violet"
        testId="tile"
      />,
    );
    const link = screen.getByRole('link', { name: '待审批3' });
    expect(link.getAttribute('href')).toBe('#/work/approvals');
    expect(link.querySelector('.dp-tile-icon')?.className).toContain('dp-deco-violet');
  });
});
