// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminProposalCountProvider } from '../hooks/useAdminProposalCount.js';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../lib/clients.js';
import type { ActionRequestRow } from '../lib/governance.js';
import { HttpError } from '../lib/http-client.js';
import type { ActionUpdatedPush } from '../lib/ws-client.js';
import { ApprovalQueuePage } from './ApprovalQueuePage.js';

afterEach(cleanup);

function row(overrides: Partial<ActionRequestRow> = {}): ActionRequestRow {
  return {
    id: 'ar-1',
    status: 'pending_approval',
    gatekeeperId: 'gk-1',
    actionKindTag: 'docker.container_restart',
    resourceScope: 'web-1',
    blastRadius: 'medium',
    awaitDecision: true,
    params: { container: 'web-1' },
    onBehalfOf: 'principal-a',
    actorRuntime: 'worker',
    requestedAt: '2026-09-03T00:00:00.000Z',
    publishedDefinition: { version: 2, requestIsCurrent: true },
    ...overrides,
  };
}

/** A capability caller whose `list_pending` answers are scripted in order; other capabilities
 *  resolve to whatever `others` says. `list_pending` itself returns `{items}` on the wire (§3
 *  list envelope) — scripted as a bare array here for brevity and wrapped at the call site. */
function scriptedHttp(
  listPending: readonly (() => Promise<readonly ActionRequestRow[]>)[],
  others: Record<string, (params: unknown) => Promise<unknown>> = {},
): CapabilityCaller & { readonly calls: string[] } {
  const queue = [...listPending];
  const calls: string[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push(name);
      if (name === 'list_pending') {
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (!next) throw new Error('unscripted list_pending');
        const items = await next();
        return { items };
      }
      const handler = others[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

/** `list_action_requests` always answers with the given rows as one page (`nextCursor`
 *  undefined) — good enough for the History-tab assertions in this file, which do not exercise
 *  pagination itself (that is `ApprovalHistory load more` below, scripted separately). */
function historyOf(
  rows: readonly ActionRequestRow[],
): (params: unknown) => Promise<{ items: readonly ActionRequestRow[] }> {
  return () => Promise.resolve({ items: rows });
}

function pushSourceWithUpdated(): PushSource & {
  emitUpdated: (event: ActionUpdatedPush) => void;
  resync: () => void;
} {
  const listeners = new Set<(event: ActionUpdatedPush) => void>();
  const resynced = new Set<() => void>();
  return {
    ...SILENT_PUSH_SOURCE,
    onActionUpdated: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    onResynced: (handler) => {
      resynced.add(handler);
      return () => resynced.delete(handler);
    },
    emitUpdated: (event) => {
      for (const fn of listeners) fn(event);
    },
    resync: () => {
      for (const fn of resynced) fn();
    },
  };
}

describe('ApprovalQueuePage state machine', () => {
  it('goes loading → error (with the wire code and Retry) → loading → empty → ready', async () => {
    let resolveFirst: ((rows: readonly ActionRequestRow[]) => void) | undefined;
    const first = new Promise<readonly ActionRequestRow[]>((_resolve, reject) => {
      resolveFirst = () =>
        reject(new HttpError('capability_error', 'db unavailable', 'internal_error'));
    });
    const http = scriptedHttp([
      () => first,
      () => Promise.resolve([]),
      () => Promise.resolve([row()]),
    ]);

    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);

    // loading: skeleton, no list, no error
    expect(screen.getByTestId('approvals-loading')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    // error: banner carries the code + message + Retry; the skeleton is gone ("Loading…" never
    // lingers under a red error — the bug the redesign fixes)
    await act(async () => {
      resolveFirst?.([]);
    });
    const banner = await screen.findByTestId('approvals-error');
    expect(banner.getAttribute('data-error-code')).toBe('internal_error');
    expect(banner.textContent).toContain('db unavailable');
    expect(screen.queryByTestId('approvals-loading')).toBeNull();

    // retry → loading → empty
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(screen.getByTestId('approvals-loading')).toBeTruthy();
    await screen.findByTestId('approvals-empty');
    expect(screen.queryByRole('alert')).toBeNull();

    // refresh → ready with one row (the refresh keeps the previous view, no skeleton flash)
    fireEvent.click(screen.getByRole('button', { name: /刷新/ }));
    const rowEl = await screen.findByTestId('approval-row');
    expect(rowEl.textContent).toContain('docker container restart');
    // The row's leading chip is blast radius (§5.9 P3-4 V6 row spec) — a pending row's own status
    // is always `pending_approval`, so no status chip renders on it at all (only history rows,
    // whose status varies, carry one; `approval-row-status` distinguishes it from this chip).
    expect(within(rowEl).getByTestId('approval-row-impact').getAttribute('data-status')).toBe(
      'medium',
    );
    expect(http.calls.filter((name) => name === 'list_pending')).toHaveLength(3);
  });

  it('P3-4 V6: the wide layout (no matchMedia mock — jsdom defaults to wide, per the hook\'s own degrade behaviour) shows a detail pane with a "pick one" placeholder when nothing is selected', async () => {
    const http = scriptedHttp([() => Promise.resolve([row()])]);
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    await screen.findByTestId('approval-row');
    // The wide layout's detail pane is always mounted (`data-testid="approval-drawer"`), even with
    // no selection — unlike the pre-redesign `ui/Drawer`, which only existed while `open`.
    const pane = screen.getByTestId('approval-drawer');
    const empty = within(pane).getByTestId('approval-drawer-empty');
    expect(empty.textContent).toContain('选择左侧一条审批请求，查看动作、目标与策略。');
    expect(within(pane).queryByTestId('approval-detail')).toBeNull();
  });

  it('L8a-10: a gate-scoped row shows the gate (by name) once, never its id as a "→ target"', async () => {
    const gatekeeperId = '3f2a9c1e-0b4d-4e6f-8a7b-1c2d3e4f5a6b';
    const http = scriptedHttp(
      [() => Promise.resolve([row({ gatekeeperId, resourceScope: gatekeeperId })])],
      {
        list_gatekeepers: () =>
          Promise.resolve({ items: [{ id: gatekeeperId, name: 'docker-prod' }] }),
      },
    );
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    const rowEl = await screen.findByTestId('approval-row');
    await waitFor(() => expect(rowEl.textContent).toContain('docker-prod'));
    expect(rowEl.textContent).not.toContain(gatekeeperId);
    expect(rowEl.textContent).not.toContain('→');
  });

  it('a row whose params carry suspected credentials is marked in the list (decision 2026-10-09)', async () => {
    const http = scriptedHttp([
      () =>
        Promise.resolve([
          row({ id: 'ar-1', suspectedSecretValues: 2, suspectedSecretPaths: ['token', 'apiKey'] }),
          row({ id: 'ar-2' }),
        ]),
    ]);
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    const rows = await screen.findAllByTestId('approval-row');
    expect(within(rows[0] as HTMLElement).getByTestId('approval-row-credentials').textContent).toBe(
      '含凭据',
    );
    expect(within(rows[1] as HTMLElement).queryByTestId('approval-row-credentials')).toBeNull();
  });

  it('shows an operator-role explanation (not a generic error) on 403 forbidden', async () => {
    const http = scriptedHttp([
      () =>
        Promise.reject(
          new HttpError('capability_error', 'role "member" does not satisfy', 'forbidden'),
        ),
    ]);
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    await screen.findByTestId('approvals-forbidden');
    expect(screen.queryByTestId('approvals-error')).toBeNull();
    // #554 acceptance P3: nothing on the left to pick → no "选择左侧一条" beside the refusal.
    expect(screen.queryByTestId('approval-drawer-empty')).toBeNull();
  });

  it('approving from the drawer is optimistic: the row leaves Pending, appears in History (server-backed) as approved, and reverts on failure', async () => {
    const approve = vi.fn(async () => ({ id: 'ar-1', status: 'approved' }));
    const http = scriptedHttp([() => Promise.resolve([row()])], {
      approve,
      list_action_requests: historyOf([row({ status: 'approved' })]),
    });
    const onSelect = vi.fn();
    const view = render(
      <ApprovalQueuePage
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        selectedId="ar-1"
        onSelect={onSelect}
      />,
    );
    await screen.findByTestId('approval-row');
    const drawer = await screen.findByTestId('approval-drawer');
    expect(drawer.textContent).toContain('docker container restart');

    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith({ actionRequestId: 'ar-1' }));
    await waitFor(() => expect(screen.queryByTestId('approval-row')).toBeNull());
    expect(screen.getByTestId('approvals-empty')).toBeTruthy();

    onSelect.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: /历史/ }));
    // The request open beside 待处理 goes with its list, without a step in the history.
    expect(onSelect).toHaveBeenCalledWith(null, { replace: true });
    const historyRow = await screen.findByTestId('approval-history-row');
    expect(within(historyRow).getByTestId('approval-row-status').getAttribute('data-status')).toBe(
      'approved',
    );
    view.unmount();

    // failure path: the kernel rejects (409 illegal_transition) → the row comes back, error shown
    const failing = scriptedHttp([() => Promise.resolve([row()])], {
      approve: () =>
        Promise.reject(new HttpError('capability_error', 'already decided', 'illegal_transition')),
    });
    render(
      <ApprovalQueuePage
        http={failing}
        pushes={SILENT_PUSH_SOURCE}
        selectedId="ar-1"
        onSelect={onSelect}
      />,
    );
    await screen.findByTestId('approval-row');
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    const alert = await screen.findByText('already decided');
    expect(alert.closest('[data-error-code]')?.getAttribute('data-error-code')).toBe(
      'illegal_transition',
    );
    await waitFor(() => expect(screen.getByTestId('approval-row')).toBeTruthy());
  });

  it('reconciles a live action.updated push: the row moves out of Pending with the pushed status', async () => {
    const pushes = pushSourceWithUpdated();
    const http = scriptedHttp([() => Promise.resolve([row()]), () => Promise.resolve([])], {
      get_action: () => Promise.resolve(row({ status: 'rejected' })),
      list_action_requests: historyOf([row({ status: 'rejected' })]),
    });
    render(<ApprovalQueuePage http={http} pushes={pushes} onSelect={vi.fn()} />);
    await screen.findByTestId('approval-row');

    act(() => pushes.emitUpdated({ id: 'ar-1', status: 'rejected' }));
    await waitFor(() => expect(screen.queryByTestId('approval-row')).toBeNull());
    fireEvent.click(screen.getByRole('tab', { name: /历史/ }));
    const historyRow = await screen.findByTestId('approval-history-row');
    expect(within(historyRow).getByTestId('approval-row-status').getAttribute('data-status')).toBe(
      'rejected',
    );
  });

  it('C7: an action.updated push costs exactly one get_action — no full list_pending reload — and the drawer keeps the decided row (C3)', async () => {
    const pushes = pushSourceWithUpdated();
    const http = scriptedHttp([() => Promise.resolve([row()])], {
      get_action: () => Promise.resolve(row({ status: 'approved' })),
    });
    render(<ApprovalQueuePage http={http} pushes={pushes} selectedId="ar-1" onSelect={vi.fn()} />);
    await screen.findByTestId('approval-row');
    expect(http.calls.filter((name) => name === 'list_pending')).toHaveLength(1);

    act(() => pushes.emitUpdated({ id: 'ar-1', status: 'approved' }));
    await waitFor(() => expect(screen.queryByTestId('approval-row')).toBeNull());
    await waitFor(() => expect(http.calls.filter((name) => name === 'get_action')).toHaveLength(1));
    // The row left Pending into `decided` (C3: outside the `mutate` updater), so the open drawer
    // still resolves its subject instead of falling back to a `get_action` deep-link fetch.
    const detail = await screen.findByTestId('approval-detail');
    await waitFor(() =>
      expect(
        detail.querySelector('[data-testid="approval-status"]')?.getAttribute('data-status'),
      ).toBe('approved'),
    );
    expect(http.calls.filter((name) => name === 'list_pending')).toHaveLength(1);
  });
});

describe('ApprovalQueuePage after a WS reconnect (R-63)', () => {
  it('re-reads the queue (a request raised during the outage appears) and the open request (decided elsewhere meanwhile → no longer decidable)', async () => {
    const pushes = pushSourceWithUpdated();
    const raisedDuringOutage = row({ id: 'ar-2', requestedAt: '2026-09-03T01:00:00.000Z' });
    const http = scriptedHttp(
      [() => Promise.resolve([row()]), () => Promise.resolve([raisedDuringOutage])],
      {
        // Another operator approved ar-1 while this socket was down; its action.updated is lost.
        get_action: () => Promise.resolve(row({ status: 'approved' })),
      },
    );
    render(<ApprovalQueuePage http={http} pushes={pushes} selectedId="ar-1" onSelect={vi.fn()} />);
    const detail = await screen.findByTestId('approval-detail');
    expect(within(detail).getByTestId('approval-approve')).toBeTruthy();

    act(() => pushes.resync());

    await waitFor(() =>
      expect(http.calls.filter((name) => name === 'list_pending')).toHaveLength(2),
    );
    // Only the request raised during the outage is pending now — ar-1 (selected) left the queue.
    await waitFor(() => expect(screen.getAllByTestId('approval-row')).toHaveLength(1));
    expect(screen.getByTestId('approval-row').getAttribute('aria-current')).not.toBe('true');
    await waitFor(() =>
      expect(
        screen
          .getByTestId('approval-detail')
          .querySelector('[data-testid="approval-status"]')
          ?.getAttribute('data-status'),
      ).toBe('approved'),
    );
    expect(
      within(screen.getByTestId('approval-detail')).queryByTestId('approval-approve'),
    ).toBeNull();
  });
});

describe('待处理: the request that opened by itself', () => {
  it('stays when a push takes it off the list, and when another one comes to the top', async () => {
    // The list opens longest-waiting first (batch 11a), so what comes to the top is an older one.
    const first = row({ id: 'ar-1', requestedAt: '2026-09-03T00:02:00.000Z' });
    const second = row({ id: 'ar-2', requestedAt: '2026-09-03T00:03:00.000Z' });
    const older = row({ id: 'ar-3', requestedAt: '2026-09-03T00:01:00.000Z' });
    const http = scriptedHttp(
      [() => Promise.resolve([first, second]), () => Promise.resolve([second, older])],
      { get_action: () => Promise.resolve({ ...first, status: 'approved' }) },
    );
    const pushes = pushSourceWithUpdated();
    const onSelect = vi.fn();
    function Page() {
      const [selectedId, setSelectedId] = useState<string | undefined>();
      return (
        <ApprovalQueuePage
          http={http}
          pushes={pushes}
          selectedId={selectedId}
          onSelect={(id, options) => {
            onSelect(id, options);
            setSelectedId(id ?? undefined);
          }}
        />
      );
    }
    render(<Page />);
    const opened = () =>
      screen.getByTestId('approval-detail').getAttribute('data-action-request-id');
    await waitFor(() => expect(opened()).toBe('ar-1'));

    // Someone else decided it: the next request must not take its place under the reader's hand.
    act(() => pushes.emitUpdated({ id: 'ar-1', status: 'approved' }));
    await waitFor(() => expect(screen.getAllByTestId('approval-row')).toHaveLength(1));
    act(() => pushes.resync());
    await waitFor(() => expect(screen.getAllByTestId('approval-row')).toHaveLength(2));
    expect(opened()).toBe('ar-1');
    expect(onSelect.mock.calls).toEqual([['ar-1', { replace: true }]]);
  });
});

describe('待处理: order, and what a row says (batch 11a)', () => {
  const ids = () =>
    screen.getAllByTestId('approval-row').map((element) => element.textContent?.match(/#\w+/)?.[0]);

  it('longest waiting first, or the widest impact first; choosing keeps the open request', async () => {
    const rows = [
      row({
        id: 'new-high',
        resourceScope: '#a',
        blastRadius: 'high',
        requestedAt: '2026-09-03T00:03:00.000Z',
      }),
      row({
        id: 'old-low',
        resourceScope: '#b',
        blastRadius: 'low',
        requestedAt: '2026-09-03T00:01:00.000Z',
      }),
      row({
        id: 'mid-high',
        resourceScope: '#c',
        blastRadius: 'high',
        requestedAt: '2026-09-03T00:02:00.000Z',
      }),
    ];
    const http = scriptedHttp([() => Promise.resolve(rows)]);
    const onSelect = vi.fn();
    render(
      <ApprovalQueuePage
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        selectedId="old-low"
        onSelect={onSelect}
      />,
    );
    await screen.findAllByTestId('approval-row');
    expect(ids()).toEqual(['#b', '#c', '#a']);
    fireEvent.change(screen.getByTestId('approvals-sort'), { target: { value: 'impact' } });
    expect(ids()).toEqual(['#c', '#a', '#b']);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByTestId('approval-detail').getAttribute('data-action-request-id')).toBe(
      'old-low',
    );
  });

  it('what was typed and ticked for one request is not there for the next one', async () => {
    const rows = ['ar-1', 'ar-2'].map((id, index) =>
      row({
        id,
        suspectedSecretValues: 1,
        suspectedSecretPaths: ['container'],
        requestedAt: `2026-09-03T00:0${index}:00.000Z`,
      }),
    );
    const http = scriptedHttp([() => Promise.resolve(rows)]);
    function Page() {
      const [selectedId, setSelectedId] = useState<string | undefined>('ar-1');
      return (
        <ApprovalQueuePage
          http={http}
          pushes={SILENT_PUSH_SOURCE}
          selectedId={selectedId}
          onSelect={(id) => setSelectedId(id ?? undefined)}
        />
      );
    }
    render(<Page />);
    const [, second] = await screen.findAllByTestId('approval-row');
    fireEvent.change(screen.getByTestId('approval-reason'), { target: { value: '核对过了' } });
    for (const tick of screen.getAllByRole('checkbox')) fireEvent.click(tick);
    expect((screen.getByTestId('approval-approve') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(second as HTMLElement);
    expect(screen.getByTestId('approval-detail').getAttribute('data-action-request-id')).toBe(
      'ar-2',
    );
    expect((screen.getByTestId('approval-reason') as HTMLTextAreaElement).value).toBe('');
    for (const tick of screen.getAllByRole('checkbox')) {
      expect((tick as HTMLInputElement).checked).toBe(false);
    }
    expect((screen.getByTestId('approval-approve') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a row says what asked for it: the scheduled task, the goal’s step, or the person', async () => {
    const http = scriptedHttp([
      () =>
        Promise.resolve([
          row({
            id: 'ar-1',
            requestedAt: '2026-09-03T00:01:00.000Z',
            fromTrigger: {
              triggerId: 't-1',
              triggerName: '夜间巡检',
              triggerRunId: 'tr-1',
              chatId: 'c-1',
            },
          }),
          row({
            id: 'ar-2',
            requestedAt: '2026-09-03T00:02:00.000Z',
            fromGoalStep: {
              goalRunId: 'g-1',
              statement: '本周镜像清理',
              statementTruncated: false,
              stepKey: 'prune',
            },
          }),
          row({ id: 'ar-3', requestedAt: '2026-09-03T00:03:00.000Z' }),
        ]),
    ]);
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    const [trigger, step, person] = await screen.findAllByTestId('approval-row');
    expect(trigger?.textContent).toContain('定时任务「夜间巡检」');
    expect(step?.textContent).toContain(`目标「本周镜像清理」的步骤 ${'prune'}`);
    expect(person?.textContent).toContain('代表');
  });
});

describe('ApprovalHistoryTab (list_action_requests, S5.5 leftover 21)', () => {
  it('历史 by decision and system: asks for every status that decision stands for, and drops a filter it can never be true with', async () => {
    const asked: Record<string, unknown>[] = [];
    const http = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: (params: unknown) => {
        asked.push(params as Record<string, unknown>);
        return Promise.resolve({ items: [] });
      },
      list_gatekeepers: () =>
        Promise.resolve({
          items: [
            { id: 'gk-1', name: 'docker-prod' },
            { id: 'gk-2', name: 'tickets' },
          ],
        }),
    });
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    fireEvent.click(await screen.findByRole('tab', { name: /历史/ }));
    await waitFor(() => expect(asked).toHaveLength(1));
    const choose = async (label: string, value: string) => {
      const before = asked.length;
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      await waitFor(() => expect(asked.length).toBeGreaterThan(before));
      return asked[asked.length - 1];
    };
    const value = (label: string) => (screen.getByLabelText(label) as HTMLSelectElement).value;

    expect(await choose('决定', 'lapsed')).toMatchObject({
      status: ['expired', 'withdrawn'],
    });
    expect(await choose('系统', 'gk-2')).toMatchObject({
      status: ['expired', 'withdrawn'],
      gatekeeperId: 'gk-2',
    });
    // A failure was approved before it failed.
    const failure = await choose('失败类别', 'refused');
    expect(failure).toMatchObject({ failureKind: 'refused', gatekeeperId: 'gk-2' });
    expect(failure).not.toHaveProperty('status');
    expect(value('决定')).toBe('all');
    // One status is narrower than the decision it belongs to, and lets go of any other.
    await choose('决定', 'rejected');
    expect(value('失败类别')).toBe('all');
    expect(await choose('状态', 'executed')).toMatchObject({
      status: 'executed',
    });
    expect(value('决定')).toBe('all');

    fireEvent.click(
      within(screen.getByTestId('approval-history-toolbar')).getByRole('button', { name: '重置' }),
    );
    await waitFor(() => expect(asked[asked.length - 1]).not.toHaveProperty('gatekeeperId'));
    expect(asked[asked.length - 1]).not.toHaveProperty('status');
  });

  it('历史: a new filter opens its own first row in place of the one that opened by itself', async () => {
    const failed = row({ id: 'ar-1', status: 'failed' });
    const rejected = row({ id: 'ar-2', status: 'rejected' });
    let answer = () => {};
    const http = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: (params: unknown) =>
        (params as { status?: string }).status === 'rejected'
          ? new Promise((resolve) => {
              answer = () => resolve({ items: [rejected] });
            })
          : Promise.resolve({ items: [failed, rejected] }),
    });
    const onSelect = vi.fn();
    function Page() {
      const [selectedId, setSelectedId] = useState<string | undefined>();
      return (
        <ApprovalQueuePage
          http={http}
          pushes={SILENT_PUSH_SOURCE}
          selectedId={selectedId}
          onSelect={(id, options) => {
            onSelect(id, options);
            setSelectedId(id ?? undefined);
          }}
        />
      );
    }
    render(<Page />);
    fireEvent.click(await screen.findByRole('tab', { name: /历史/ }));
    await waitFor(() => expect(onSelect.mock.calls).toEqual([['ar-1', { replace: true }]]));

    fireEvent.change(screen.getByLabelText(/状态/), { target: { value: 'rejected' } });
    // Nothing moves on the rows of the filter before, still on screen as the new ones are read.
    await waitFor(() => expect(screen.queryByTestId('approval-history-row')).toBeNull());
    expect(onSelect).toHaveBeenCalledTimes(1);
    act(() => answer());
    await waitFor(() => expect(onSelect).toHaveBeenLastCalledWith('ar-2', { replace: true }));
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('a history the filters leave empty says so, and 重置 brings it back (UX review of #1985)', async () => {
    const http = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: (params) =>
        Promise.resolve({
          items: (params as { status?: unknown }).status ? [] : [row({ status: 'approved' })],
        }),
    });
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    fireEvent.click(await screen.findByRole('tab', { name: /历史/ }));
    await screen.findByTestId('approval-history-row');
    fireEvent.change(screen.getByLabelText('决定'), { target: { value: 'rejected' } });
    const empty = await screen.findByTestId('approval-history-filter-empty');
    expect(empty.textContent).toContain('没有符合筛选的审批');
    expect(screen.queryByTestId('approval-history-empty')).toBeNull();
    fireEvent.click(within(empty).getByRole('button', { name: '重置' }));
    await screen.findByTestId('approval-history-row');
    expect(document.activeElement).toBe(screen.getByLabelText('决定'));
  });

  it('loads on first switch to History, shows rows, and re-fetches with the selected status on filter change', async () => {
    const calls: Array<Record<string, unknown> | undefined> = [];
    const http = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: (params) => {
        calls.push(params as Record<string, unknown> | undefined);
        return Promise.resolve({ items: [row({ status: 'approved' })] });
      },
    });
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    await screen.findByTestId('approvals-empty');
    expect(calls).toHaveLength(0); // History's own capability never fires while on Pending

    fireEvent.click(screen.getByRole('tab', { name: /历史/ }));
    await screen.findByTestId('approval-history-row');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ limit: 50 });
    expect(calls[0]).not.toHaveProperty('status');

    fireEvent.change(screen.getByLabelText(/状态/), { target: { value: 'approved' } });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ limit: 50, status: 'approved' });
  });

  it('legacy 331: narrows the history by failure kind, and a kind never pairs with a status that cannot fail', async () => {
    const calls: Array<Record<string, unknown> | undefined> = [];
    const http = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: (params) => {
        calls.push(params as Record<string, unknown> | undefined);
        return Promise.resolve({ items: [row({ status: 'failed', failureKind: 'refused' })] });
      },
    });
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    await screen.findByTestId('approvals-empty');
    fireEvent.click(screen.getByRole('tab', { name: /历史/ }));
    await screen.findByTestId('approval-history-row');

    const kind = screen.getByLabelText('失败类别') as HTMLSelectElement;
    expect([...kind.options].map((option) => option.textContent)).toEqual([
      '全部',
      '没发出（什么都没执行）',
      '被拒绝或执行失败',
      '结果不明（需要核对）',
    ]);
    fireEvent.change(kind, { target: { value: 'outcome_unknown' } });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ limit: 50, failureKind: 'outcome_unknown' });

    // A status that cannot fail clears the kind; picking a kind then clears that status.
    fireEvent.change(screen.getByLabelText(/状态/), { target: { value: 'approved' } });
    await waitFor(() => expect(calls.at(-1)).toEqual({ limit: 50, status: 'approved' }));
    expect(kind.value).toBe('all');
    fireEvent.change(kind, { target: { value: 'refused' } });
    await waitFor(() => expect(calls.at(-1)).toEqual({ limit: 50, failureKind: 'refused' }));
    fireEvent.change(screen.getByLabelText(/状态/), { target: { value: 'compensated' } });
    await waitFor(() =>
      expect(calls.at(-1)).toEqual({ limit: 50, status: 'compensated', failureKind: 'refused' }),
    );
  });

  // Legacy 287 (review of #586): a row that has not finished says why it waits.
  it('says why an unfinished row waits: an executing one in doubt, an approved one queued behind', async () => {
    const http = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: historyOf([
        row({
          id: 'ar-1',
          status: 'executing',
          outcomeInDoubt: { since: '2026-10-16T07:00:00.000Z', reason: 'gate_connection_lost: …' },
        }),
        row({
          id: 'ar-2',
          status: 'approved',
          requestedAt: '2026-10-16T07:01:00.000Z',
          queuedBehind: { status: 'executing', outcomeInDoubt: true },
        }),
        row({ id: 'ar-3', status: 'approved', queuedBehind: null }),
      ]),
    });
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    await screen.findByTestId('approvals-empty');
    fireEvent.click(screen.getByRole('tab', { name: /历史/ }));
    await screen.findAllByTestId('approval-history-row');
    const waiting = screen.getAllByTestId('approval-history-waiting');
    expect(waiting.map((line) => [line.getAttribute('data-waiting'), line.textContent])).toEqual([
      ['outcome_in_doubt', '结果不明，平台向门查询中'],
      ['queued_behind', '排队中：同一系统上另一条请求结果不明'],
    ]);
    expect(waiting[0]?.className).toContain('text-warn');
  });

  it('P3-4 V6/V8: the status select renders human labels, never the raw wire value, while the option value itself stays the wire status', async () => {
    const http = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: () => Promise.resolve({ items: [] }),
    });
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    await screen.findByTestId('approvals-empty');
    fireEvent.click(screen.getByRole('tab', { name: /历史/ }));
    const select = (await screen.findByLabelText(/状态/)) as HTMLSelectElement;
    const approvedOption = Array.from(select.options).find((option) => option.value === 'approved');
    expect(approvedOption?.textContent).toBe('已批准');
    expect(approvedOption?.textContent).not.toBe('approved');
    const rejectedOption = Array.from(select.options).find((option) => option.value === 'rejected');
    expect(rejectedOption?.textContent).toBe('已拒绝');
  });

  it('shows an operator-role explanation on 403, and "Load more" appends the next page via cursor', async () => {
    const forbiddenHttp = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: () =>
        Promise.reject(
          new HttpError('capability_error', 'role "member" does not satisfy', 'forbidden'),
        ),
    });
    const forbiddenView = render(
      <ApprovalQueuePage http={forbiddenHttp} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />,
    );
    await screen.findByTestId('approvals-empty');
    fireEvent.click(screen.getByRole('tab', { name: /历史/ }));
    await screen.findByTestId('approval-history-forbidden');
    expect(screen.queryByTestId('approval-drawer-empty')).toBeNull();
    // No status filters for a history the role cannot read (#559 acceptance P3).
    expect(screen.queryByTestId('approval-history-toolbar')).toBeNull();
    forbiddenView.unmount();

    let page = 0;
    const pagedHttp = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: () => {
        page += 1;
        return page === 1
          ? Promise.resolve({ items: [row({ id: 'ar-1' })], nextCursor: 'cursor-1' })
          : Promise.resolve({ items: [row({ id: 'ar-2' })] });
      },
    });
    render(<ApprovalQueuePage http={pagedHttp} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    await screen.findByTestId('approvals-empty');
    fireEvent.click(screen.getByRole('tab', { name: /历史/ }));
    await screen.findByTestId('approval-history-row');
    expect(screen.getAllByTestId('approval-history-row')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));
    await waitFor(() => expect(screen.getAllByTestId('approval-history-row')).toHaveLength(2));
    expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull();
  });
});

/**
 * S6-A B2 / C25 (docs/console-completion-plan.md §5.8 "确认态", §12 item 6), S8 W1-A7: a
 * high-blast-radius Approve needs a reason (the card validates it before the kernel's own 400
 * `reason_required`) and passes through `ApprovalDetail`'s own `kit/confirm` `medium` popover
 * listing the target; every Reject goes through the same confirmation; low / medium Approve is
 * the card's one click. The confirm is nested inside the detail drawer — Escape inside it closes
 * only the confirmation.
 */
describe('ApprovalQueuePage decisions (S6-A B2 / C25)', () => {
  function highRow(): ActionRequestRow {
    return row({ id: 'ar-high', blastRadius: 'high', resourceScope: 'prod-db-1' });
  }

  it('high blast radius: Approve without a reason is refused by the card, no call is made', async () => {
    const approve = vi.fn();
    const http = scriptedHttp([() => Promise.resolve([highRow()])], { approve });
    render(
      <ApprovalQueuePage
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        selectedId="ar-high"
        onSelect={vi.fn()}
      />,
    );
    await screen.findByTestId('approval-detail');
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    // S8 W1-A10: ApprovalCard's reason error is bilingual via t() now; default zh-CN renders the
    // zh half.
    await screen.findByText('高影响动作必须填写批准理由');
    expect(approve).not.toHaveBeenCalled();
    expect(screen.queryByTestId('approval-confirm')).toBeNull();
  });

  it('high blast radius: Approve with a reason opens the confirmation listing the target, and the confirm sends approve{reason}', async () => {
    const approve = vi.fn(async (params: unknown) => ({
      ...highRow(),
      status: 'approved',
      ...(params as object),
    }));
    const http = scriptedHttp([() => Promise.resolve([highRow()])], { approve });
    const onSelect = vi.fn();
    render(
      <ApprovalQueuePage
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        selectedId="ar-high"
        onSelect={onSelect}
      />,
    );
    await screen.findByTestId('approval-detail');
    fireEvent.change(screen.getByTestId('approval-reason'), {
      target: { value: 'change window CR-42' },
    });
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));

    const confirm = await screen.findByTestId('approval-confirm');
    expect(confirm.getAttribute('role')).toBe('dialog');
    expect(screen.getByTestId('confirm-target').textContent).toBe('prod-db-1');
    expect(screen.getByTestId('confirm-impact').textContent).toContain('prod-db-1');
    // S8 W1-A10: blastRadius reads through the shared StatusChip label now (bilingual); default
    // zh-CN renders '高影响'.
    expect(screen.getByTestId('confirm-impact').textContent).toContain('高影响');
    expect(screen.getByTestId('approval-confirm-reason').textContent).toBe('change window CR-42');
    expect(approve).not.toHaveBeenCalled();
    // The detail drawer stays open underneath (a sibling, not a nested drawer).
    expect(screen.getByTestId('approval-drawer')).toBeTruthy();

    // Escape inside the confirmation closes only the confirmation — the detail stays selected.
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('approval-confirm')).toBeNull());
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByTestId('approval-drawer')).toBeTruthy();

    // Re-open and confirm.
    fireEvent.change(screen.getByTestId('approval-reason'), {
      target: { value: 'change window CR-42' },
    });
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    await screen.findByTestId('approval-confirm');
    fireEvent.click(screen.getByTestId('confirm-button'));
    await waitFor(() =>
      expect(approve).toHaveBeenCalledWith({
        actionRequestId: 'ar-high',
        reason: 'change window CR-42',
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('approval-confirm')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('approval-row')).toBeNull());
  });

  it('a kernel error on the confirmed call keeps the confirmation open with the error, and the row comes back', async () => {
    const http = scriptedHttp([() => Promise.resolve([highRow()])], {
      approve: () =>
        Promise.reject(new HttpError('capability_error', 'reason is required', 'invalid_params')),
    });
    render(
      <ApprovalQueuePage
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        selectedId="ar-high"
        onSelect={vi.fn()}
      />,
    );
    await screen.findByTestId('approval-detail');
    fireEvent.change(screen.getByTestId('approval-reason'), { target: { value: 'because' } });
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    await screen.findByTestId('approval-confirm');
    fireEvent.click(screen.getByTestId('confirm-button'));
    const error = await screen.findByTestId('confirm-error');
    expect(error.getAttribute('data-error-code')).toBe('invalid_params');
    expect(screen.getByTestId('approval-confirm')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('approval-row')).toBeTruthy());
  });

  it('Reject always confirms; the confirmed call carries the optional reason; "总是允许" rides on Approve', async () => {
    const reject = vi.fn(async () => ({ ...row(), status: 'rejected' }));
    const approve = vi.fn(async () => ({ ...row(), status: 'approved' }));
    const setAuto = vi.fn(async () => ({}));
    const http = scriptedHttp([() => Promise.resolve([row()])], {
      reject,
      approve,
      set_auto_approved_action_kind: setAuto,
    });
    const view = render(
      <ApprovalQueuePage
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        selectedId="ar-1"
        onSelect={vi.fn()}
      />,
    );
    await screen.findByTestId('approval-detail');
    fireEvent.change(screen.getByTestId('approval-reason'), { target: { value: 'not now' } });
    fireEvent.click(screen.getByRole('button', { name: /拒绝/ }));
    const confirm = await screen.findByTestId('approval-confirm');
    expect(confirm.textContent).toContain('拒绝');
    fireEvent.click(screen.getByTestId('confirm-button'));
    await waitFor(() =>
      expect(reject).toHaveBeenCalledWith({ actionRequestId: 'ar-1', reason: 'not now' }),
    );
    expect(approve).not.toHaveBeenCalled();
    view.unmount();

    // Medium blast radius with "总是允许": the rule outlives this request and covers every
    // requester, so it confirms first (R-20 / D-15); confirmed, it is written keyed by this
    // request's gate and action kind.
    render(
      <ApprovalQueuePage
        http={http}
        pushes={SILENT_PUSH_SOURCE}
        selectedId="ar-1"
        onSelect={vi.fn()}
      />,
    );
    await screen.findByTestId('approval-detail');
    fireEvent.click(screen.getByRole('checkbox', { name: /总是允许/ }));
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    await screen.findByTestId('approval-confirm');
    expect(approve).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-button'));
    await waitFor(() => expect(approve).toHaveBeenCalledWith({ actionRequestId: 'ar-1' }));
    await waitFor(() =>
      expect(setAuto).toHaveBeenCalledWith({
        gatekeeperId: row().gatekeeperId,
        actionKindTag: 'docker.container_restart',
        // Legacy 218: the rule allows the definition this request was made against.
        actionRequestId: row().id,
      }),
    );
  });

  it('History shows the decider as a named principal chip, the reason and the decision time (C25 wire fields)', async () => {
    const http = scriptedHttp([() => Promise.resolve([])], {
      list_action_requests: historyOf([
        row({
          status: 'approved',
          decidedBy: 'principal-op',
          decidedAt: '2026-09-03T00:05:00.000Z',
          decisionReason: 'looks safe',
        }),
      ]),
      list_principals: () =>
        Promise.resolve({
          items: [
            {
              id: 'principal-op',
              kind: 'human',
              role: 'operator',
              displayName: 'Bob',
              createdAt: '2026-09-01T00:00:00.000Z',
              hasApiKey: true,
              disabledAt: null,
            },
          ],
        }),
    });
    render(<ApprovalQueuePage http={http} pushes={SILENT_PUSH_SOURCE} onSelect={vi.fn()} />);
    await screen.findByTestId('approvals-empty');
    fireEvent.click(screen.getByRole('tab', { name: /历史/ }));
    const historyRow = await screen.findByTestId('approval-history-row');
    const chip = await within(historyRow).findByTestId('approval-history-decided-by');
    expect(chip.getAttribute('data-ref-id')).toBe('principal-op');
    await waitFor(() => expect(chip.textContent).toContain('Bob'));
    expect(within(historyRow).getByTestId('approval-history-reason').textContent).toContain(
      'looks safe',
    );
  });

  it('batch 3 (D3): the owner’s 审批中心 puts the actions, checkpoints, admin proposals and connection requests side by side', async () => {
    const workspace = (role: string) => () =>
      Promise.resolve({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 1,
        caller: { id: 'p-1', role, displayName: 'Ada', kind: 'human' },
      });
    const onSection = vi.fn();
    const view = render(
      <AdminProposalCountProvider value={2}>
        <ApprovalQueuePage
          http={scriptedHttp([() => Promise.resolve([])], { get_workspace: workspace('owner') })}
          pushes={SILENT_PUSH_SOURCE}
          onSelect={vi.fn()}
          onSection={onSection}
        />
      </AdminProposalCountProvider>,
    );
    const strip = await screen.findByRole('tablist', { name: '审批中心' });
    expect(
      within(strip)
        .getAllByRole('tab')
        .map((tab) => tab.textContent),
    ).toEqual(['动作', '检查点', '管理员提案2', '连接申请', '我发起的']);
    // Batch 4b: the header says what the whole center holds, so it still fits on every tab.
    const header = screen.getByRole('heading', { level: 1, name: '审批中心' }).parentElement;
    expect(header?.querySelector('summary')?.textContent).toContain(
      '等你决定的动作、检查点、管理员提案和连接申请。',
    );
    expect(header?.textContent).toContain(
      '等你决定的事：Worker 提出的执行类动作（批准后由门执行）、目标计划里的检查点（你同意了，计划才往下走）、管理员提案里本工作区的部分、成员的连接申请。',
    );
    fireEvent.click(within(strip).getByRole('tab', { name: /管理员提案/ }));
    expect(onSection).toHaveBeenCalledWith('proposals');
    // The old pointer to 能力目录 is gone: the tab is the way there.
    expect(screen.queryByTestId('approvals-admin-proposals')).toBeNull();
    view.unmount();

    // An operator decides actions and checkpoints; the other two are the owner's.
    render(
      <ApprovalQueuePage
        http={scriptedHttp([() => Promise.resolve([])], { get_workspace: workspace('operator') })}
        pushes={SILENT_PUSH_SOURCE}
        onSelect={vi.fn()}
        section="requests"
      />,
    );
    await screen.findByTestId('approvals-empty');
    await waitFor(() =>
      expect(
        within(screen.getByRole('tablist', { name: '审批中心' }))
          .getAllByRole('tab')
          .map((tab) => tab.textContent),
      ).toEqual(['动作', '检查点', '我发起的']),
    );
    // The header names only the kinds this reader's tabs show.
    const operatorHeader = screen.getByRole('heading', {
      level: 1,
      name: '审批中心',
    }).parentElement;
    expect(operatorHeader?.querySelector('summary')?.textContent).toContain(
      '等你决定的动作和检查点。',
    );
    expect(operatorHeader?.textContent).toContain('目标计划里的检查点');
    expect(operatorHeader?.textContent).not.toMatch(/管理员提案|连接申请/);
  });

  it('batch 3 (D3): 连接申请 lists the open requests oldest first, each linked to where it is answered', async () => {
    const owner = () =>
      Promise.resolve({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 1,
        caller: { id: 'p-1', role: 'owner', displayName: 'Ada', kind: 'human' },
      });
    const request = (id: string, requestedAt: string, extra: object = {}) => ({
      id,
      status: 'requested',
      kind: 'http',
      target: `https://${id}.example`,
      requestedBy: 'p-2',
      gatekeeperId: null,
      completedBy: null,
      requestedAt,
      completedAt: null,
      ...extra,
    });
    render(
      <ApprovalQueuePage
        http={scriptedHttp([() => Promise.resolve([])], {
          get_workspace: owner,
          resolve_refs: () => Promise.resolve({ items: [] }),
          list_connection_requests: () =>
            Promise.resolve({
              items: [
                request('late', '2026-09-03T00:00:00Z'),
                request('done', '2026-09-01T00:00:00Z', { status: 'completed' }),
                request('early', '2026-09-02T00:00:00Z', {
                  target: undefined,
                  gateInstance: { gateId: 'stock', displayName: '库存' },
                }),
              ],
            }),
        })}
        pushes={SILENT_PUSH_SOURCE}
        onSelect={vi.fn()}
        section="requests"
      />,
    );
    const rows = await screen.findAllByTestId('approvals-request-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('库存');
    expect(screen.getByTestId('approvals-request-open-early').getAttribute('href')).toBe(
      '#/govern/systems',
    );
    expect(screen.getByTestId('approvals-request-open-late').getAttribute('href')).toBe(
      '#/govern/systems?complete=late',
    );
  });
});
