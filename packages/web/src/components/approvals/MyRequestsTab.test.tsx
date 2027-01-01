// @vitest-environment jsdom
import { type MyActionRequestWire, gateDetachedDecisionReason } from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteAccessProvider } from '../../hooks/useCanOpen.js';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { MY_REQUEST_VIEWS } from '../../lib/my-requests.js';
import type { ActionUpdatedPush } from '../../lib/ws-client.js';
import { ApprovalQueuePage } from '../ApprovalQueuePage.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const DECIDERS = { owners: 1, operators: 2, requesterMayDecide: false } as const;

function request(over: Partial<MyActionRequestWire> = {}): MyActionRequestWire {
  return {
    id: 'ar-1',
    status: 'pending_approval',
    gatekeeperId: 'gk-1',
    actionKindTag: 'docker.container_restart',
    blastRadius: 'medium',
    requestedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    decidedBy: null,
    decidedAt: null,
    decisionReason: null,
    executedAt: null,
    failedAt: null,
    failureKind: null,
    deciders: DECIDERS,
    outcomeInDoubt: null,
    queuedBehind: null,
    chat: { id: 'chat-1', title: '重启测试机' },
    ...over,
  };
}

const ended = (over: Partial<MyActionRequestWire>) => request({ deciders: null, ...over });

interface Kernel {
  readonly http: CapabilityCaller;
  readonly calls: { readonly name: string; readonly params: unknown }[];
  rows: readonly MyActionRequestWire[];
}

/** The kernel as far as this page asks: the read narrows by status or by id. */
function kernel(role: string, rows: readonly MyActionRequestWire[]): Kernel {
  const calls: { name: string; params: unknown }[] = [];
  const self: Kernel = {
    rows,
    calls,
    http: {
      call: (async (name: string, params?: unknown) => {
        calls.push({ name, params });
        switch (name) {
          case 'get_workspace':
            return {
              id: 'ws-1',
              name: 'Acme',
              createdAt: '2026-01-01T00:00:00Z',
              principalCount: 2,
              gatekeeperCount: 1,
              caller: { id: 'p-me', role, displayName: 'Mia', kind: 'human' },
            };
          case 'list_gatekeepers':
            return { items: [{ id: 'gk-1', name: '测试容器' }] };
          case 'list_my_action_requests': {
            const { status, actionRequestId } = params as {
              status?: readonly string[];
              actionRequestId?: string;
            };
            return {
              items: self.rows.filter(
                (row) =>
                  (status === undefined || status.includes(row.status)) &&
                  (actionRequestId === undefined || actionRequestId === row.id),
              ),
            };
          }
          case 'resolve_refs':
            return {
              items: (params as { ids: readonly string[] }).ids.map((id) => ({
                id,
                kind: 'principal',
                name: '欧文',
              })),
            };
          case 'list_pending':
            return { items: [] };
          default:
            throw new Error(`unscripted capability ${name}`);
        }
      }) as CapabilityCaller['call'],
    },
  };
  return self;
}

/** The page with its address, as `routes.tsx` holds it. */
function Page({
  http,
  pushes = SILENT_PUSH_SOURCE,
  start,
}: {
  readonly http: CapabilityCaller;
  readonly pushes?: PushSource;
  readonly start?: string;
}) {
  const [item, setItem] = useState(start);
  return (
    <RouteAccessProvider http={http} platformAdmin={false}>
      <ApprovalQueuePage
        http={http}
        pushes={pushes}
        onSelect={vi.fn()}
        section="mine"
        sectionItemId={item}
        onSection={(_tab, id) => setItem(id)}
      />
    </RouteAccessProvider>
  );
}

const names = (k: Kernel) => k.calls.map((call) => call.name);

describe('审批中心 · 我发起的 (C-017)', () => {
  it('a member has this part alone: no tab strip, no approval control, and nothing read of the queue', async () => {
    const k = kernel('member', [request()]);
    render(<Page http={k.http} />);
    const row = await screen.findByTestId('my-request-row');
    await waitFor(() => expect(row.textContent).toContain('测试容器'));
    expect(row.textContent).toContain('docker container restart');
    expect(row.textContent).toContain('已等 3 小时');
    expect(row.textContent).toContain('等所有者 1 人、持有授权的操作员 2 人批准');
    expect(screen.queryByTestId('approvals-section-actions')).toBeNull();
    expect(screen.queryByRole('button', { name: /^(批准|拒绝)/ })).toBeNull();
    expect(names(k)).not.toContain('list_pending');
    expect(names(k)).not.toContain('get_action');
    expect(names(k)).not.toContain('list_action_requests');
  });

  it('the center’s plain address leads a role without a queue here, and leaves an operator at the queue', async () => {
    for (const [role, sections] of [
      ['member', [['mine', undefined, { replace: true }]]],
      ['operator', []],
      ['auditor', []],
    ] as const) {
      const k = kernel(role, [request()]);
      const onSection = vi.fn();
      const { unmount } = render(
        <RouteAccessProvider http={k.http} platformAdmin={false}>
          <ApprovalQueuePage
            http={k.http}
            pushes={SILENT_PUSH_SOURCE}
            onSelect={vi.fn()}
            onSection={onSection}
          />
        </RouteAccessProvider>,
      );
      await screen.findByTestId(role === 'member' ? 'my-request-row' : 'approvals-empty');
      // The first: then the list opens its first row, as on every list of this kind.
      expect(onSection.mock.calls.slice(0, 1)).toEqual(sections);
      unmount();
    }
  });

  it('a request’s own address, which a copied reminder carries, leads its sender to it here', async () => {
    const k = kernel('member', [request(), request({ id: 'ar-2' })]);
    const onSection = vi.fn();
    render(
      <RouteAccessProvider http={k.http} platformAdmin={false}>
        <ApprovalQueuePage
          http={k.http}
          pushes={SILENT_PUSH_SOURCE}
          onSelect={vi.fn()}
          onSection={onSection}
          selectedId="ar-2"
        />
      </RouteAccessProvider>,
    );
    expect((await screen.findByTestId('my-request-detail')).dataset.actionRequestId).toBe('ar-2');
    expect(onSection.mock.calls).toEqual([['mine', 'ar-2', { replace: true }]]);
  });

  it('a role that cannot read it has no such tab, and its address says so instead of loading', async () => {
    const k = kernel('auditor', [request()]);
    const at = render(<Page http={k.http} start="ar-1" />);
    const denied = await screen.findByTestId('my-requests-forbidden');
    expect(denied.textContent).toContain('你的角色没有「我发起的」');
    expect(names(k)).not.toContain('list_my_action_requests');
    at.unmount();

    const queue = (role: string) => (
      <RouteAccessProvider http={kernel(role, []).http} platformAdmin={false}>
        <ApprovalQueuePage
          http={kernel(role, []).http}
          pushes={SILENT_PUSH_SOURCE}
          onSelect={vi.fn()}
        />
      </RouteAccessProvider>
    );
    const view = render(queue('auditor'));
    await screen.findByTestId('approvals-empty');
    await waitFor(() => expect(screen.queryByTestId('approvals-section-mine')).toBeNull());
    view.unmount();
    render(queue('operator'));
    expect(await screen.findByTestId('approvals-section-mine')).toBeTruthy();
  });

  it('an operator has it beside the queue, and it still asks for their own only', async () => {
    const k = kernel('operator', [request()]);
    render(<Page http={k.http} />);
    expect(await screen.findByTestId('approvals-section-mine')).toBeTruthy();
    await screen.findByTestId('my-request-row');
    expect(screen.getByTestId('approvals-section-mine').getAttribute('aria-selected')).toBe('true');
    expect(names(k)).not.toContain('list_action_requests');
  });

  it('the open one says who it waits for, what comes if nobody answers, and where it came from', async () => {
    const k = kernel('member', [request()]);
    render(<Page http={k.http} start="ar-1" />);
    const detail = await screen.findByTestId('my-request-detail');
    expect(within(detail).getByTestId('my-request-deciders').textContent).toBe(
      '所有者 1 人、持有授权的操作员 2 人，任何一位批准就行。',
    );
    expect(detail.textContent).toContain('自动过期');
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...window.navigator, clipboard: { writeText } });
    await waitFor(() => expect(detail.textContent).toContain('测试容器'));
    fireEvent.click(within(detail).getByTestId('my-request-nudge'));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0]?.[0]).toContain('（测试容器）');
    expect(writeText.mock.calls[0]?.[0]).toContain('#/work/approvals/ar-1');
    expect(within(detail).queryByTestId('my-request-open-approval')).toBeNull();
    const chat = within(detail).getByTestId('my-request-chat');
    expect(chat.textContent).toBe('对话「重启测试机」');
    expect(chat.getAttribute('href')).toBe('#/work/chats/chat-1');
  });

  it('one nobody can approve says so and whom to ask, with no reminder to copy', async () => {
    const k = kernel('member', [
      request({ deciders: { owners: 0, operators: 0, requesterMayDecide: false } }),
    ]);
    render(<Page http={k.http} start="ar-1" />);
    const nobody = await screen.findByTestId('my-request-nobody');
    expect(nobody.textContent).toContain('现在没有人能批准它');
    expect(nobody.textContent).toContain('需要工作区所有者给一位操作员授权');
    expect(screen.queryByTestId('my-request-grant')).toBeNull();
    expect(screen.queryByTestId('my-request-nudge')).toBeNull();
  });

  it('to the only owner, whose policy keeps them from approving, it says what they can do themselves', async () => {
    const k = kernel('owner', [
      request({ deciders: { owners: 0, operators: 0, requesterMayDecide: false } }),
    ]);
    render(<Page http={k.http} start="ar-1" />);
    const nobody = await screen.findByTestId('my-request-nobody');
    expect(nobody.textContent).toContain('你可以给一位操作员授权');
    expect(nobody.textContent).not.toContain('需要工作区所有者给一位操作员授权');
    expect(screen.getByTestId('my-request-grant').getAttribute('href')).toBe('#/govern/systems');
    expect(screen.getByTestId('my-request-add-owner').getAttribute('href')).toBe(
      '#/govern/members',
    );
  });

  it('one its requester may approve leads them to its page in the queue', async () => {
    const k = kernel('operator', [
      request({ deciders: { ...DECIDERS, requesterMayDecide: true } }),
    ]);
    render(<Page http={k.http} start="ar-1" />);
    const open = await screen.findByTestId('my-request-open-approval');
    expect(open.getAttribute('href')).toBe('#/work/approvals/ar-1');
  });

  it('已结束 lists the others: who decided and why, or that nobody did', async () => {
    const k = kernel('member', [
      request(),
      ended({
        id: 'ar-2',
        status: 'rejected',
        decidedBy: 'p-owner',
        decidedAt: '2026-12-30T00:00:00.000Z',
        decisionReason: '今晚不动生产',
      }),
      ended({ id: 'ar-3', status: 'expired', chat: null }),
      ended({
        id: 'ar-4',
        status: 'rejected',
        decidedBy: 'p-owner',
        decidedAt: '2026-12-30T00:00:00.000Z',
        decisionReason: gateDetachedDecisionReason('知识库'),
      }),
    ]);
    render(<Page http={k.http} />);
    expect(await screen.findAllByTestId('my-request-row')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('my-requests-over'));
    await waitFor(() => expect(screen.getAllByTestId('my-request-row')).toHaveLength(3));
    expect(
      k.calls.some(
        (call) =>
          call.name === 'list_my_action_requests' &&
          JSON.stringify(call.params) ===
            JSON.stringify({ status: MY_REQUEST_VIEWS.over, limit: 50 }),
      ),
    ).toBe(true);
    const [rejected, expired, disconnected] = screen.getAllByTestId('my-request-row');
    fireEvent.click(rejected as HTMLElement);
    const decision = await screen.findByTestId('my-request-decision');
    await waitFor(() => expect(decision.textContent).toContain('欧文'));
    expect(decision.textContent).toContain('今晚不动生产');
    fireEvent.click(expired as HTMLElement);
    await waitFor(() =>
      expect(screen.getByTestId('my-request-decision').textContent).toContain('没有人决定'),
    );
    expect(screen.getByTestId('my-request-detail').textContent).toContain('没有对应的对话');
    // C-011: recorded when an owner disconnects a system.
    fireEvent.click(disconnected as HTMLElement);
    await waitFor(() =>
      expect(screen.getByTestId('my-request-reason').textContent).toBe(
        '断开「知识库」时一起驳回的',
      ),
    );
  });

  it('a link to one that is in neither page read so far reads it by id; one of somebody else says so', async () => {
    const k = kernel('member', [ended({ id: 'ar-old', status: 'executed' })]);
    const view = render(<Page http={k.http} start="ar-old" />);
    expect((await screen.findByTestId('my-request-detail')).dataset.actionRequestId).toBe('ar-old');
    expect(k.calls).toContainEqual({
      name: 'list_my_action_requests',
      params: { actionRequestId: 'ar-old' },
    });
    view.unmount();
    render(<Page http={kernel('member', []).http} start="ar-theirs" />);
    expect(await screen.findByTestId('my-request-missing')).toBeTruthy();
  });

  it('a link that lost part of its id names nothing: no error to retry', async () => {
    const k = kernel('member', []);
    const http: CapabilityCaller = {
      call: ((name: string, params?: unknown) =>
        (params as { actionRequestId?: string } | undefined)?.actionRequestId !== undefined
          ? Promise.reject(new HttpError('capability_error', 'invalid params', 'invalid_params'))
          : k.http.call(name as never, params as never)) as CapabilityCaller['call'],
    };
    render(<Page http={http} start="ar-" />);
    expect((await screen.findByTestId('my-request-missing')).textContent).toContain('链接不完整');
    expect(screen.queryByText('无法加载该请求')).toBeNull();
  });

  it('one whose call got no answer says so, in the list and in full', async () => {
    const k = kernel('member', [
      ended({
        status: 'executing',
        decidedBy: 'p-owner',
        decidedAt: new Date().toISOString(),
        outcomeInDoubt: { since: new Date().toISOString() },
      }),
    ]);
    render(<Page http={k.http} start="ar-1" />);
    expect((await screen.findByTestId('my-request-queued')).textContent).toContain('结果不明');
    const notice = await screen.findByTestId('my-request-in-doubt');
    expect(notice.textContent).toContain('可能已经执行了');
    expect(screen.queryByTestId('my-request-waiting')).toBeNull();
  });

  it('a list that cannot be read leaves the one the link names readable, never loading for good', async () => {
    const k = kernel('member', [request()]);
    const http: CapabilityCaller = {
      call: ((name: string, params?: unknown) =>
        name === 'list_my_action_requests' && (params as { status?: unknown }).status !== undefined
          ? Promise.reject(new Error('offline'))
          : k.http.call(name as never, params as never)) as CapabilityCaller['call'],
    };
    render(<Page http={http} start="ar-1" />);
    expect(await screen.findByTestId('my-requests-error')).toBeTruthy();
    expect((await screen.findByTestId('my-request-detail')).dataset.actionRequestId).toBe('ar-1');
  });

  it('follows a decision as it is pushed', async () => {
    const listeners = new Set<(event: ActionUpdatedPush) => void>();
    const pushes: PushSource = {
      ...SILENT_PUSH_SOURCE,
      onActionUpdated: (handler) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
    };
    const k = kernel('member', [request()]);
    render(<Page http={k.http} pushes={pushes} start="ar-1" />);
    await screen.findByTestId('my-request-deciders');
    k.rows = [ended({ status: 'approved', decidedBy: 'p-owner' })];
    act(() => {
      for (const fn of listeners) fn({ id: 'ar-1', status: 'approved' });
    });
    await waitFor(() => expect(screen.queryByTestId('my-request-deciders')).toBeNull());
    expect(screen.getByTestId('my-request-detail-status').getAttribute('data-status')).toBe(
      'approved',
    );
  });
});
