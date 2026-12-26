// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, type PushSource, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import type { NotificationCreatedPush } from '../../lib/ws-client.js';
import { CheckpointsTab } from './CheckpointsTab.js';
import { stepApproval, stepApprovalCard } from './checkpoint-fixtures.test-helpers.js';

afterEach(cleanup);

function Tab({ http, pushes }: { readonly http: CapabilityCaller; readonly pushes: PushSource }) {
  const [item, setItem] = useState<string | undefined>(undefined);
  return (
    <PermissionsProvider>
      <CheckpointsTab
        http={http}
        pushes={pushes}
        readerId="p-ada"
        itemId={item}
        onSelectItem={(id) => setItem(id ?? undefined)}
      />
    </PermissionsProvider>
  );
}

describe('CheckpointsTab (GO19a-2)', () => {
  it('opens the first one waiting, reads each view on its own, and closes what the last view had open', async () => {
    const lists: Record<string, unknown[]> = {
      to_decide: [stepApproval(), stepApproval({ id: 'cp-2', prompt: '发周报吗？' })],
      requested: [],
      decided: [
        stepApproval({
          id: 'cp-9',
          status: 'approved',
          mayDecide: false,
          settledAt: '2026-12-01T07:00:00Z',
          decidedBy: { id: 'p-ada', displayName: 'Ada' },
        }),
      ],
    };
    const listed: unknown[] = [];
    const http: CapabilityCaller = {
      call: vi.fn(async (name: string, params: { view: string; stepApprovalId: string }) => {
        if (name === 'list_step_approvals') {
          listed.push(params);
          return { items: lists[params.view] };
        }
        if (name === 'get_step_approval') return stepApprovalCard({ id: params.stepApprovalId });
        throw new Error(`unscripted ${name}`);
      }) as unknown as CapabilityCaller['call'],
    };
    const created = new Set<(event: NotificationCreatedPush) => void>();
    const pushes: PushSource = {
      ...SILENT_PUSH_SOURCE,
      onNotificationCreated: (handler) => {
        created.add(handler);
        return () => created.delete(handler);
      },
    };
    render(<Tab http={http} pushes={pushes} />);
    const rows = await screen.findAllByTestId('checkpoint-row');
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('三台都换吗？'),
      expect.stringContaining('发周报吗？'),
    ]);
    expect(rows[0]?.textContent).toContain('三台都换吗？ 先看过检查结果再答。');
    expect(rows[0]?.textContent).toContain('Lin');
    await screen.findByTestId('checkpoint-card');
    expect(listed).toEqual([{ view: 'to_decide', limit: 50 }]);

    // A checkpoint coming to wait reads the list again and does not move what is open.
    lists.to_decide = [
      stepApproval({ id: 'cp-0', prompt: '新来的？' }),
      ...(lists.to_decide ?? []),
    ];
    act(() => {
      for (const fn of created) {
        fn({
          notification: {
            id: 'n-1',
            kind: 'step_approval_pending',
            subject: { type: 'step_approval', id: 'cp-0' },
            data: {},
            createdAt: '2026-12-01T06:00:00Z',
            readAt: null,
          },
        });
      }
    });
    await waitFor(() => expect(screen.getAllByTestId('checkpoint-row')).toHaveLength(3));
    const current = screen
      .getAllByTestId('checkpoint-row')
      .filter((row) => row.getAttribute('aria-current') === 'true');
    expect(current.map((row) => row.textContent)).toEqual([
      expect.stringContaining('三台都换吗？'),
    ]);

    fireEvent.click(screen.getByTestId('checkpoints-requested'));
    expect((await screen.findByTestId('checkpoints-empty')).textContent).toContain(
      '你的目标还没有问过检查点',
    );
    expect(screen.queryByTestId('checkpoint-card')).toBeNull();

    fireEvent.click(screen.getByTestId('checkpoints-decided'));
    const list = await screen.findByTestId('checkpoints-list');
    await waitFor(() => expect(within(list).getByText('已通过')).toBeTruthy());
  });

  it('legacy 1234: what waits for the reader is in order of when it runs out, and the first to run out opens', async () => {
    const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    const items = [
      stepApproval({ id: 'late', prompt: '后天到期？', expiresAt: inHours(40) }),
      stepApproval({ id: 'soon', prompt: '马上到期？', expiresAt: inHours(1) }),
      stepApproval({ id: 'mid', prompt: '晚点到期？', expiresAt: inHours(8) }),
    ];
    const http: CapabilityCaller = {
      call: vi.fn(async (name: string, params: { stepApprovalId: string }) => {
        if (name === 'list_step_approvals') return { items };
        if (name === 'get_step_approval') return stepApprovalCard({ id: params.stepApprovalId });
        throw new Error(`unscripted ${name}`);
      }) as unknown as CapabilityCaller['call'],
    };
    render(<Tab http={http} pushes={SILENT_PUSH_SOURCE} />);
    const order = async () =>
      (await screen.findAllByTestId('checkpoint-row')).map(
        (row) => row.textContent?.match(/后天|马上到期？|晚点/)?.[0],
      );
    expect(await order()).toEqual(['马上到期？', '晚点', '后天']);
    await screen.findByTestId('checkpoint-card');
    expect(http.call).toHaveBeenCalledWith('get_step_approval', { stepApprovalId: 'soon' });

    // The other two views are a record: as read, newest first.
    fireEvent.click(screen.getByTestId('checkpoints-requested'));
    await waitFor(async () => expect(await order()).toEqual(['后天', '马上到期？', '晚点']));
  });

  it('what was written about one checkpoint is not there on another', async () => {
    const http: CapabilityCaller = {
      call: vi.fn(async (name: string, params: { stepApprovalId: string }) => {
        if (name === 'list_step_approvals') {
          return { items: [stepApproval(), stepApproval({ id: 'cp-2', prompt: '发周报吗？' })] };
        }
        if (name === 'get_step_approval') return stepApprovalCard({ id: params.stepApprovalId });
        if (name === 'decide_step_approval') {
          throw new HttpError('capability_error', 'moved', 'card_changed');
        }
        throw new Error(`unscripted ${name}`);
      }) as unknown as CapabilityCaller['call'],
    };
    render(<Tab http={http} pushes={SILENT_PUSH_SOURCE} />);
    const reasonBox = () => screen.getByTestId('checkpoint-reason') as HTMLTextAreaElement;
    fireEvent.click(await screen.findByTestId('checkpoint-reject'));
    const dialog = await screen.findByTestId('checkpoint-reject-confirm');
    fireEvent.change(reasonBox(), { target: { value: '第三台在用' } });
    fireEvent.click(
      Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent === '不同意，停在这里',
      ) as HTMLButtonElement,
    );
    // Kept, as the card changed.
    await waitFor(() => expect(screen.queryByTestId('checkpoint-reject-confirm')).toBeNull());
    fireEvent.click(screen.getAllByTestId('checkpoint-row')[1] as HTMLElement);
    await waitFor(() => expect(screen.queryByTestId('checkpoint-note')).toBeNull());
    fireEvent.click(await screen.findByTestId('checkpoint-reject'));
    await screen.findByTestId('checkpoint-reject-confirm');
    expect(reasonBox().value).toBe('');
  });
});
