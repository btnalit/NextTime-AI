// @vitest-environment jsdom
import type {
  LlmUsageFiguresWire,
  PlatformLlmUsageDailyWire,
  WorkspaceLlmUsageDailyWire,
} from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import { UsageTrend } from './UsageTrend.js';

afterEach(cleanup);

function figures(overrides: Partial<LlmUsageFiguresWire> = {}): LlmUsageFiguresWire {
  return {
    calls: 0,
    refusedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    unpricedCalls: 0,
    memoryCalls: 0,
    memoryCostUsd: 0,
    ...overrides,
  };
}

/** Three days, the 10th without calls. */
function workspaceRead(
  overrides: Partial<WorkspaceLlmUsageDailyWire> = {},
): WorkspaceLlmUsageDailyWire {
  return {
    from: '2026-12-09',
    to: '2026-12-11',
    checkedAt: '2026-12-11T09:00:00.000Z',
    groupBy: null,
    groups: [],
    days: [
      {
        date: '2026-12-09',
        groups: [],
        ...figures({ calls: 4, inputTokens: 1000, outputTokens: 200, costUsd: 1.25 }),
      },
      { date: '2026-12-10', groups: [], ...figures() },
      {
        date: '2026-12-11',
        groups: [],
        ...figures({
          calls: 6,
          refusedCalls: 2,
          inputTokens: 3000,
          outputTokens: 600,
          costUsd: 2.5,
          unpricedCalls: 1,
        }),
      },
    ],
    ...overrides,
  };
}

function scripted(
  handler: (name: string, params: unknown) => unknown | Promise<unknown>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      return handler(name, params);
    }) as CapabilityCaller['call'],
  };
}

describe('UsageTrend', () => {
  it('reads the workspace’s last 30 days and shows the window’s totals over one column a day', async () => {
    const http = scripted(() => workspaceRead());
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);

    await screen.findByTestId('usage-chart');
    expect(http.calls).toEqual([{ name: 'get_llm_usage_daily', params: { days: 30 } }]);
    expect(screen.getByTestId('usage-readout-when').textContent).toBe(
      '近 3 天合计（12月9日 到 12月11日，UTC）',
    );
    // The days move with the real clock: each is a `<time>`, which the screenshot gate masks.
    expect(
      [...screen.getByTestId('usage-readout-when').querySelectorAll('time')].map((el) =>
        el.getAttribute('datetime'),
      ),
    ).toEqual(['2026-12-09', '2026-12-11']);
    expect(screen.getByTestId('usage-figures-cost').textContent).toBe('$3.75');
    expect(screen.getByTestId('usage-figures-calls').textContent).toBe('10');
    expect(screen.getByTestId('usage-figures-refused').textContent).toBe('2');
    // Calls the platform stopped before any model saw them, told apart from a model refusing a
    // request (#1758 UX P3).
    const refused = screen.getByTestId('usage-figures-refused').previousElementSibling;
    expect(refused?.textContent).toBe('平台拦下');
    expect(screen.getByTestId('usage-figures-tokens').textContent).toBe('4,000 / 800');
    // One call had no price: the cost is a lower bound, and says so.
    expect(screen.getByTestId('usage-figures-unpriced').textContent).toContain('1 次调用');
    const bars = within(screen.getByTestId('usage-chart')).getAllByRole('button');
    expect(bars).toHaveLength(3);
    expect(bars[0]?.getAttribute('aria-label')).toBe('12月9日：费用 $1.25，调用 4 次');
    // Without a split there is no ranking.
    expect(screen.queryByTestId('usage-groups')).toBeNull();
  });

  it('shows the day the pointer is on, and the window again when it leaves', async () => {
    const http = scripted(() => workspaceRead());
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    const bars = within(await screen.findByTestId('usage-chart')).getAllByRole('button');

    fireEvent.mouseEnter(bars[1] as HTMLElement);
    expect(screen.getByTestId('usage-readout-when').textContent).toBe('12月10日（UTC）');
    expect(screen.getByTestId('usage-figures-cost').textContent).toBe('$0.00');
    expect(screen.queryByTestId('usage-figures-unpriced')).toBeNull();

    fireEvent.mouseLeave(bars[1] as HTMLElement);
    expect(screen.getByTestId('usage-figures-cost').textContent).toBe('$3.75');
  });

  // E4-1b: the entry agents' background memory learning, out of the figures it is part of.
  it('names memory learning apart where there was any, in the readout and the table of days', async () => {
    const learned = [
      { memoryCalls: 1, memoryCostUsd: 0.1 },
      {},
      { memoryCalls: 2, memoryCostUsd: 0.2 },
    ];
    const http = scripted(() =>
      workspaceRead({
        days: workspaceRead().days.map((day, index) => ({ ...day, ...learned[index] })),
      }),
    );
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    const bars = within(await screen.findByTestId('usage-chart')).getAllByRole('button');

    // Part of the totals, not added to them.
    expect(screen.getByTestId('usage-figures-cost').textContent).toBe('$3.75');
    expect(screen.getByTestId('usage-figures-calls').textContent).toBe('10');
    expect(screen.getByTestId('usage-figures-memory').textContent).toBe('$0.30 · 3 次');
    fireEvent.mouseEnter(bars[0] as HTMLElement);
    expect(screen.getByTestId('usage-figures-memory').textContent).toBe('$0.10 · 1 次');
    fireEvent.mouseLeave(bars[0] as HTMLElement);
    // A day without any keeps the figure and the line that explains it: the chart under them must not
    // move while the pointer is on it.
    fireEvent.mouseEnter(bars[1] as HTMLElement);
    expect(screen.getByTestId('usage-figures-memory').textContent).toBe('$0.00 · 0 次');
    expect(screen.getByTestId('usage-memory-note').textContent).toContain('也计入日成本上限');

    const table = screen.getByTestId('usage-table');
    expect(table.textContent).toContain('其中记忆学习');
    expect(screen.getByTestId('usage-day-2026-12-11').textContent).toContain('$0.20 · 2 次');
  });

  it('says nothing of memory learning when there was none', async () => {
    render(<UsageTrend http={scripted(() => workspaceRead())} scope="workspace" testId="usage" />);
    await screen.findByTestId('usage-chart');
    expect(screen.queryByTestId('usage-figures-memory')).toBeNull();
    expect(screen.getByTestId('usage').textContent).not.toContain('记忆学习');
  });

  it('draws calls instead of cost when asked, on the same days', async () => {
    const http = scripted(() => workspaceRead());
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    await screen.findByTestId('usage-chart');
    fireEvent.click(screen.getByTestId('usage-metric-calls'));
    expect(screen.getByRole('toolbar', { name: '每天的调用次数' })).toBeTruthy();
    // The scale runs to 6 calls: the 9th's 4 is two thirds of it. No new read.
    const fills = document.querySelectorAll<HTMLElement>('.dp-bar-fill');
    expect(Array.from(fills, (fill) => fill.style.height)).toEqual(['66.6667%', '100%']);
    expect(http.calls).toHaveLength(1);
  });

  it('asks for the window and the split chosen, and ranks who the usage went to', async () => {
    const http = scripted((_name, params) => {
      const { groupBy } = params as { groupBy?: string };
      if (groupBy !== 'member') return workspaceRead();
      return workspaceRead({
        groupBy: 'member',
        groups: [
          {
            kind: 'member',
            principalId: 'p-alice',
            principalKind: 'human',
            name: 'Alice',
            internal: false,
            ...figures({ calls: 6, costUsd: 2.5 }),
          },
          {
            kind: 'member',
            principalId: 'p-eval',
            principalKind: 'service',
            name: '__evaluation_service__',
            internal: true,
            ...figures({ calls: 3, costUsd: 1 }),
          },
          { kind: 'others', groupCount: 2, ...figures({ calls: 1, costUsd: 0.25 }) },
        ],
      });
    });
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    await screen.findByTestId('usage-chart');

    fireEvent.click(screen.getByTestId('usage-days-7'));
    await waitFor(() => expect(http.calls).toHaveLength(2));
    expect(http.calls[1]).toEqual({ name: 'get_llm_usage_daily', params: { days: 7 } });

    fireEvent.click(screen.getByTestId('usage-split-member'));
    const ranking = await screen.findByTestId('usage-groups');
    expect(http.calls.at(-1)).toEqual({
      name: 'get_llm_usage_daily',
      params: { days: 7, groupBy: 'member' },
    });
    const rows = within(ranking).getAllByTestId('usage-group-row');
    expect(rows.map((row) => within(row).getByTestId('usage-group-name').textContent)).toEqual([
      'Alice',
      '评测服务',
      '其他 2 组',
    ]);
    // The evaluation account is the platform's own, and says so.
    expect(within(rows[1] as HTMLElement).getByTestId('usage-group-internal')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).queryByTestId('usage-group-internal')).toBeNull();
    // Shares of the cost: 2.5, 1 and 0.25 of 3.75.
    expect(rows.map((row) => within(row).getByTestId('usage-group-share').textContent)).toEqual([
      '67%',
      '27%',
      '7%',
    ]);
  });

  it('ranks by the figure the chart shows: by calls when calls are drawn, the rest still last (#1758 UX P3)', async () => {
    const http = scripted(() =>
      workspaceRead({
        groupBy: 'model',
        // The kernel's order: by cost.
        groups: [
          { kind: 'model', provider: 'p', model: 'large', ...figures({ calls: 2, costUsd: 3 }) },
          { kind: 'model', provider: 'p', model: 'small', ...figures({ calls: 9, costUsd: 1 }) },
          { kind: 'model', provider: 'p', model: 'tiny', ...figures({ calls: 9, costUsd: 0.5 }) },
          { kind: 'others', groupCount: 3, ...figures({ calls: 40, costUsd: 0.25 }) },
        ],
      }),
    );
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    const names = async () =>
      within(await screen.findByTestId('usage-groups'))
        .getAllByTestId('usage-group-row')
        .map((row) => within(row).getByTestId('usage-group-name').textContent);

    expect(await names()).toEqual(['p/large', 'p/small', 'p/tiny', '其他 3 组']);
    fireEvent.click(screen.getByTestId('usage-metric-calls'));
    // Most calls first, a tie kept in the kernel's order; the groups folded together stay last.
    expect(await names()).toEqual(['p/small', 'p/tiny', 'p/large', '其他 3 组']);
    fireEvent.click(screen.getByTestId('usage-metric-cost'));
    expect(await names()).toEqual(['p/large', 'p/small', 'p/tiny', '其他 3 组']);
  });

  it('splits the owner’s usage by scheduled task, every other call in one row (TR4c)', async () => {
    const http = scripted((_name, params) => {
      const { groupBy } = params as { groupBy?: string };
      if (groupBy !== 'trigger') return workspaceRead();
      return workspaceRead({
        groupBy: 'trigger',
        groups: [
          { kind: 'no_trigger', ...figures({ calls: 6, costUsd: 2.5 }) },
          {
            kind: 'trigger',
            triggerId: 't-daily',
            name: '每日巡检',
            ...figures({ calls: 3, costUsd: 1 }),
          },
          { kind: 'trigger', triggerId: 't-blank', name: '', ...figures({ costUsd: 0.25 }) },
        ],
      });
    });
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    await screen.findByTestId('usage-chart');

    fireEvent.click(screen.getByTestId('usage-split-trigger'));
    const ranking = await screen.findByTestId('usage-groups');
    expect(http.calls.at(-1)).toEqual({
      name: 'get_llm_usage_daily',
      params: { days: 30, groupBy: 'trigger' },
    });
    expect(within(ranking).getByRole('columnheader', { name: '定时任务' })).toBeTruthy();
    const rows = within(ranking).getAllByTestId('usage-group-row');
    expect(rows.map((row) => within(row).getByTestId('usage-group-name').textContent)).toEqual([
      '不是定时任务发起的',
      '每日巡检',
      '未命名的定时任务',
    ]);
    // A scheduled task opens on its own page; the rest of the calls are no one place to go.
    expect(
      within(rows[1] as HTMLElement)
        .getByRole('link', { name: '每日巡检' })
        .getAttribute('href'),
    ).toBe('#/work/triggers/t-daily');
    expect(within(rows[0] as HTMLElement).queryByRole('link')).toBeNull();
    // What the two kinds of row count, under the ranking.
    expect(screen.getByTestId('usage-groups-note').textContent).toContain('不是定时任务发起的');
  });

  it('offers the split by scheduled task to the workspace owner only', async () => {
    const http = scripted(() => workspaceRead());
    render(<UsageTrend http={http} scope="platform" testId="usage" />);
    await screen.findByTestId('usage-chart');
    expect(screen.queryByTestId('usage-split-trigger')).toBeNull();
  });

  it('keeps the last window on screen, stepped back, while the next one loads', async () => {
    let release: (value: unknown) => void = () => undefined;
    let first = true;
    const http = scripted(() => {
      if (first) {
        first = false;
        return workspaceRead();
      }
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    await screen.findByTestId('usage-chart');

    fireEvent.click(screen.getByTestId('usage-days-90'));
    await waitFor(() => expect(http.calls).toHaveLength(2));
    expect(screen.getByTestId('usage-chart')).toBeTruthy();
    expect(screen.getByTestId('usage-body').className).toContain('dp-refetching');
    expect(screen.getByTestId('usage-body').getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByTestId('usage-loading')).toBeNull();

    await act(async () => {
      release(workspaceRead({ from: '2026-09-13' }));
    });
    await waitFor(() =>
      expect(screen.getByTestId('usage-body').className).not.toContain('dp-refetching'),
    );
  });

  it('says so when nothing was called in the window, with no chart and no table', async () => {
    const http = scripted(() =>
      workspaceRead({
        days: [
          { date: '2026-12-10', groups: [], ...figures() },
          { date: '2026-12-11', groups: [], ...figures() },
        ],
      }),
    );
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    expect((await screen.findByTestId('usage-empty')).textContent).toContain('近 2 天没有模型调用');
    expect(screen.queryByTestId('usage-chart')).toBeNull();
    expect(screen.queryByTestId('usage-table')).toBeNull();
  });

  it('keeps every day’s figures in a table, the newest first', async () => {
    const http = scripted(() => workspaceRead());
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    const table = await screen.findByTestId('usage-table');
    const rows = table.querySelectorAll('[data-testid^="usage-day-"]');
    expect(Array.from(rows, (row) => row.getAttribute('data-testid'))).toEqual([
      'usage-day-2026-12-11',
      'usage-day-2026-12-10',
      'usage-day-2026-12-09',
    ]);
  });

  it('offers a retry when the read fails', async () => {
    let fail = true;
    const http = scripted(() => {
      if (fail) {
        fail = false;
        throw new Error('boom');
      }
      return workspaceRead();
    });
    render(<UsageTrend http={http} scope="workspace" testId="usage" />);
    const banner = await screen.findByTestId('usage-error');
    fireEvent.click(within(banner).getByRole('button', { name: /重试|Retry/ }));
    await screen.findByTestId('usage-chart');
    expect(http.calls).toHaveLength(2);
  });

  it('reads every workspace for the platform, split by workspace or model', async () => {
    const read: PlatformLlmUsageDailyWire = {
      ...workspaceRead(),
      groupBy: 'workspace',
      groups: [
        {
          kind: 'workspace',
          workspaceId: 'ws-1',
          name: '运维',
          ...figures({ calls: 9, costUsd: 3.5 }),
        },
        {
          kind: 'workspace',
          workspaceId: 'ws-2',
          name: '研发',
          ...figures({ calls: 1, costUsd: 0.25 }),
        },
      ],
    };
    const http = scripted(() => read);
    render(<UsageTrend http={http} scope="platform" testId="usage" />);
    await screen.findByTestId('usage-chart');
    expect(http.calls[0]).toEqual({ name: 'platform_llm_usage_daily', params: { days: 30 } });
    expect(screen.queryByTestId('usage-split-member')).toBeNull();

    fireEvent.click(screen.getByTestId('usage-split-workspace'));
    const ranking = await screen.findByTestId('usage-groups');
    expect(http.calls.at(-1)).toEqual({
      name: 'platform_llm_usage_daily',
      params: { days: 30, groupBy: 'workspace' },
    });
    expect(
      within(ranking)
        .getAllByTestId('usage-group-name')
        .map((cell) => cell.textContent),
    ).toEqual(['运维', '研发']);
    expect(screen.getByTestId('usage-split-model')).toBeTruthy();
  });
});
