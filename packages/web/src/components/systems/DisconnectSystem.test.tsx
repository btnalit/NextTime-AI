// @vitest-environment jsdom
import type {
  ExecutionReadinessGateWire,
  GatekeeperDetachPreviewWire,
  GatekeeperDetachResultWire,
} from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { workerItemId } from '../../lib/catalog.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { LangProvider } from '../../lib/i18n.js';
import { type SystemView, hrefs } from '../../lib/router.js';
import {
  NO_HELD_BACK,
  SystemAccessDetail,
  type SystemAccessDetailProps,
} from './SystemAccessDetail.js';

afterEach(() => {
  cleanup();
  localStorage.removeItem('nexttime.lang');
});

function preview(
  overrides: Partial<GatekeeperDetachPreviewWire> = {},
): GatekeeperDetachPreviewWire {
  return {
    gatekeeperId: 'gk-1',
    name: '笔记',
    operations: ['note.list', 'note.archive'],
    grants: [],
    autoApprovedOperations: [],
    workers: [],
    skills: [],
    procedures: [],
    scheduledTasks: [],
    goals: [],
    actionRequests: { pendingCount: 0, pending: [], approvedCount: 0, executingCount: 0 },
    addressChangePending: false,
    previewDigest: 'digest-1',
    ...overrides,
  };
}

const USED: Partial<GatekeeperDetachPreviewWire> = {
  grants: [
    { principalId: 'p-2', name: '小王' },
    { principalId: 'p-3', name: '小李' },
  ],
  autoApprovedOperations: ['note.archive'],
  workers: [{ id: 'wd-1', version: 2, name: '整理员' }],
  skills: [
    { id: 'sk-1', version: 1, name: '整理笔记', relation: 'worker' },
    { id: 'sk-2', version: 1, name: '归档说明', relation: 'text' },
  ],
  procedures: [{ id: 'pr-1', version: 1, name: '每周归档' }],
  scheduledTasks: [{ id: 'st-1', name: '周一整理', status: 'paused' }],
  goals: [{ id: 'g-1', statement: '把旧笔记归档' }],
  actionRequests: {
    pendingCount: 3,
    pending: [
      {
        id: 'ar-1',
        operationName: 'note.archive',
        requestedByName: '小王',
        requestedAt: '2026-12-31T00:00:00.000Z',
      },
    ],
    approvedCount: 1,
    executingCount: 1,
  },
  addressChangePending: true,
};

const ENDED: GatekeeperDetachResultWire = {
  gatekeeperId: 'gk-1',
  detachedAt: '2027-01-01T00:00:00.000Z',
  revokedGrantCount: 2,
  autoApprovalsTurnedOff: ['note.archive'],
  rejectedActionRequestCount: 3,
  addressChangeWithdrawn: true,
};

/** The kernel's side of one gate: `detach_gatekeeper` and `reattach_gatekeeper` change what
 *  `get_gatekeeper` answers, as the real ones do. */
function kernel(
  options: {
    readonly detached?: boolean;
    readonly previews?: (() => GatekeeperDetachPreviewWire)[];
    readonly detach?: () => GatekeeperDetachResultWire;
    readonly reattach?: () => void;
  } = {},
) {
  const calls: { name: string; params: unknown }[] = [];
  const previews = [...(options.previews ?? [() => preview()])];
  const state = { detached: options.detached ?? false };
  const http = {
    call: async (name: string, params?: unknown) => {
      calls.push({ name, params });
      switch (name) {
        case 'get_workspace':
          return {
            id: 'ws-1',
            name: 'Acme',
            createdAt: '2026-01-01T00:00:00Z',
            principalCount: 2,
            gatekeeperCount: 1,
            caller: { id: 'p-owner', role: 'owner', displayName: 'Self', kind: 'human' },
          };
        case 'get_gatekeeper':
          return {
            id: 'gk-1',
            name: '笔记',
            kind: 'http',
            status: 'active',
            manifestVersion: 1,
            operationCount: 1,
            createdAt: '2026-09-01T00:00:00.000Z',
            operations: [{ name: 'note.list', status: 'published', mode: 'observe' }],
            ...(state.detached
              ? {
                  detachment: {
                    detachedAt: '2027-01-01T00:00:00.000Z',
                    detachedByName: '老板',
                  },
                }
              : { health: 'ok' }),
          };
        case 'preview_gatekeeper_detach': {
          const next = previews.length > 1 ? previews.shift() : previews[0];
          return (next as () => GatekeeperDetachPreviewWire)();
        }
        case 'detach_gatekeeper': {
          const result = (options.detach ?? (() => ENDED))();
          state.detached = true;
          return result;
        }
        case 'reattach_gatekeeper':
          options.reattach?.();
          state.detached = false;
          return { gatekeeperId: 'gk-1', reattachedAt: '2027-01-01T01:00:00.000Z' };
        default:
          return { items: [] };
      }
    },
  } as CapabilityCaller;
  return { http, calls, state, sent: (name: string) => calls.filter((c) => c.name === name) };
}

/** The system's detail on a page that reads its lists again when told to (`onConnectionChanged`). */
function Page({
  k,
  props = {},
}: {
  readonly k: ReturnType<typeof kernel>;
  readonly props?: Partial<SystemAccessDetailProps>;
}) {
  const [view, setView] = useState<SystemView>('actions');
  const gate = (): ExecutionReadinessGateWire => ({
    gateId: 'gk-1',
    name: '笔记',
    granted: !k.state.detached,
    publishedOperationCount: 1,
    observeOperationCount: 1,
    executeOperationCount: 0,
    disabledOperations: [],
    definitionMismatch: [],
    excludedByPolicy: false,
    excludedByProfile: false,
    inEntryScope: true,
    workerDefinitionIds: [],
    ...(k.state.detached
      ? { status: 'unreachable' as const, reason: 'detached' as const }
      : { status: 'direct' as const }),
  });
  const [listed, setListed] = useState(gate);
  return (
    <PermissionsProvider>
      <SystemAccessDetail
        http={k.http}
        gate={listed}
        healthInfo={{ linked: false }}
        view={view}
        onView={setView}
        plan={{
          drafts: [],
          publishableCount: 0,
          firstPublishes: [],
          heldForAPerson: [],
          heldBack: NO_HELD_BACK,
        }}
        operations={{ status: 'ready', data: [], refreshing: false, refreshError: null }}
        onRetryOperations={() => undefined}
        canPublish
        onPublished={() => undefined}
        workerNames={new Map()}
        directory={{ status: 'ready', rows: [] }}
        members={{
          byPrincipal: new Map(),
          failed: new Set(),
          loading: false,
          retry: () => undefined,
        }}
        canManage
        canDisconnect
        canReconnect
        onConnectionChanged={async () => setListed(gate())}
        onGrant={() => undefined}
        onRevoke={async () => undefined}
        selfPrincipalId="p-owner"
        onSecretIssued={() => undefined}
        {...props}
      />
    </PermissionsProvider>
  );
}

async function openSheet(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByTestId('system-disconnect'));
  const sheet = await screen.findByTestId('disconnect-system');
  await within(sheet).findByTestId('disconnect-impact');
  return sheet;
}

function typeName(name: string): void {
  fireEvent.change(screen.getByTestId('disconnect-system-name'), { target: { value: name } });
}

const confirmButton = () => screen.getByTestId('disconnect-system-confirm') as HTMLButtonElement;

describe('disconnecting a system (C-011)', () => {
  it('says what ends, what still uses the system and what stays, before anything is sent', async () => {
    const k = kernel({ previews: [() => preview(USED)] });
    render(<Page k={k} />);
    const sheet = await openSheet();
    expect(sheet.textContent).toContain('断开「笔记」');

    const text = (testId: string) => within(sheet).getByTestId(testId).textContent ?? '';
    expect(text('disconnect-impact-grants')).toBe('撤销 2 个成员的授权小王小李');
    expect(text('disconnect-impact-auto-approvals')).toContain('关闭 1 条自动批准');
    // Three wait, one is listed: the others are counted, not left out.
    expect(text('disconnect-impact-pending')).toContain('拒绝 3 个等待审批的请求');
    expect(text('disconnect-impact-pending')).toContain('还有 2 个');
    expect(text('disconnect-impact-approved')).toBe('1 个已批准、还没开始的请求不会执行');
    expect(text('disconnect-impact-move')).toBe('撤回等待批准的换地址申请');

    expect(text('disconnect-impact-workers')).toBe('Worker · 1整理员');
    expect(text('disconnect-impact-skills')).toBe(
      'Skill · 2整理笔记归档说明（文字里提到同名动作，可能在用）',
    );
    expect(text('disconnect-impact-scheduled-tasks')).toBe('定时任务 · 1周一整理（已暂停）');
    expect(text('disconnect-impact-goals')).toBe('进行中的目标 · 1把旧笔记归档');
    // Each opens the very row its list has: a Worker's is one version of it.
    for (const [group, name, href] of [
      ['workers', '整理员', hrefs.catalog('workers', workerItemId({ id: 'wd-1', version: 2 }))],
      ['procedures', '每周归档', hrefs.catalog('procedures', 'pr-1')],
    ] as const) {
      expect(
        within(within(sheet).getByTestId(`disconnect-impact-${group}`))
          .getByRole('link', { name })
          .getAttribute('href'),
      ).toBe(href);
    }
    expect(sheet.textContent).toContain(
      '1 个正在执行的请求照常跑完。2 个已发布的动作、历史和审计都保留',
    );
    expect(k.sent('detach_gatekeeper')).toEqual([]);
  });

  it('says so when nothing ends and nothing uses it', async () => {
    render(<Page k={kernel()} />);
    const sheet = await openSheet();
    expect(within(sheet).getByTestId('disconnect-impact-ends-nothing')).toBeTruthy();
    expect(within(sheet).getByTestId('disconnect-impact-used-by-nothing')).toBeTruthy();
    expect(sheet.textContent).not.toContain('照常跑完');
  });

  it('shows six of a long list, and all of it on request', async () => {
    const grants = Array.from({ length: 9 }, (_, i) => ({
      principalId: `p-${i}`,
      name: `成员${i + 1}`,
    }));
    render(<Page k={kernel({ previews: [() => preview({ grants })] })} />);
    const group = within(await openSheet()).getByTestId('disconnect-impact-grants');
    expect(within(group).getAllByRole('listitem')).toHaveLength(6);
    const showAll = within(group).getByRole('button', { name: '显示全部 9 个' });
    showAll.focus();
    fireEvent.click(showAll);
    const items = within(group).getAllByRole('listitem');
    expect(items).toHaveLength(9);
    // The button is gone: focus is on the first name it brought.
    expect(document.activeElement).toBe(items[6]);
  });

  it('a name with spaces around it can be typed: they are not seen, and the kernel compares without them', async () => {
    const k = kernel({ previews: [() => preview({ name: ' 笔记 ' })] });
    render(<Page k={k} />);
    await openSheet();
    typeName('笔记');
    expect(confirmButton().disabled).toBe(false);
  });

  it('waits for the name, sends what was shown, and says what ended once the page has it', async () => {
    const k = kernel({ previews: [() => preview(USED)] });
    render(<Page k={k} />);
    await openSheet();
    expect(confirmButton().disabled).toBe(true);
    expect(screen.getByText('还差：键入系统的名称')).toBeTruthy();
    typeName('笔');
    expect(confirmButton().disabled).toBe(true);
    // Enter in the field is the form's submit: no way round the name either.
    fireEvent.submit(screen.getByTestId('disconnect-system-name'));
    expect(k.sent('detach_gatekeeper')).toEqual([]);

    typeName('笔记');
    fireEvent.click(confirmButton());
    await waitFor(() => expect(screen.queryByTestId('disconnect-system')).toBeNull());
    expect(k.sent('detach_gatekeeper').map((c) => c.params)).toEqual([
      { gatekeeperId: 'gk-1', confirmName: '笔记', previewDigest: 'digest-1' },
    ]);

    const notice = screen.getByTestId('system-disconnected');
    expect(notice.textContent).toContain('工作区已断开这个系统');
    expect(notice.textContent).toContain('老板');
    expect(screen.getByTestId('system-disconnected-ended').textContent).toBe(
      '撤销了 2 个授权，关闭了 1 条自动批准，拒绝了 3 个等待审批的请求，撤回了换地址的申请。',
    );
    // The button pressed is gone with the sheet's opener: the focus is on what took its place.
    await waitFor(() => expect(notice.parentElement).toBe(document.activeElement));
  });

  it('a disconnected system offers nothing but the way back', async () => {
    render(<Page k={kernel({ detached: true })} />);
    await screen.findByTestId('system-disconnected');
    expect(screen.getByTestId('gatekeeper-health-not-checked').textContent).toBe('断开期间不检查');
    expect(screen.queryByTestId('gatekeeper-health')).toBeNull();
    expect(screen.queryByRole('button', { name: '测试连接' })).toBeNull();
    expect(screen.queryByTestId('system-disconnect')).toBeNull();
    // Nothing ended just now, so nothing is claimed about it.
    expect(screen.queryByTestId('system-disconnected-ended')).toBeNull();
    fireEvent.click(screen.getByTestId('system-view-access'));
    expect(screen.getByTestId('system-access-detached')).toBeTruthy();
    expect(screen.getByTestId('system-reconnect')).toBeTruthy();
    expect(screen.queryByTestId('system-disconnected-ask')).toBeNull();
  });

  it('a reader who may do neither sees the state and no button', async () => {
    const props = { canManage: false, canDisconnect: false, canReconnect: false };
    const { unmount } = render(<Page k={kernel({ detached: true })} props={props} />);
    await screen.findByTestId('system-disconnected');
    expect(screen.queryByTestId('system-reconnect')).toBeNull();
    expect(screen.getByTestId('system-disconnected-ask').textContent).toBe(
      '工作区所有者重新接回后才能再用。',
    );
    unmount();
    render(<Page k={kernel()} props={props} />);
    await screen.findByTestId('gatekeeper-health');
    expect(screen.queryByTestId('system-disconnect')).toBeNull();
  });

  it('what it would end changed meanwhile: nothing is disconnected, the new impact is read and the name asked again', async () => {
    let changed = true;
    const k = kernel({
      previews: [
        () => preview(),
        () =>
          preview({ grants: [{ principalId: 'p-9', name: '新来的' }], previewDigest: 'digest-2' }),
      ],
      detach: () => {
        if (!changed) return ENDED;
        changed = false;
        throw new HttpError('capability_error', 'changed', 'gatekeeper_detach_preview_changed');
      },
    });
    render(<Page k={k} />);
    await openSheet();
    typeName('笔记');
    fireEvent.click(confirmButton());
    const error = await screen.findByTestId('disconnect-system-error');
    expect(error.textContent).toContain('没有断开');
    expect((await screen.findByTestId('disconnect-impact-grants')).textContent).toContain('新来的');
    expect((screen.getByTestId('disconnect-system-name') as HTMLInputElement).value).toBe('');
    expect(confirmButton().disabled).toBe(true);

    typeName('笔记');
    await waitFor(() => expect(confirmButton().disabled).toBe(false));
    fireEvent.click(confirmButton());
    await waitFor(() => expect(screen.queryByTestId('disconnect-system')).toBeNull());
    expect(k.sent('detach_gatekeeper').map((c) => c.params)).toEqual([
      { gatekeeperId: 'gk-1', confirmName: '笔记', previewDigest: 'digest-1' },
      { gatekeeperId: 'gk-1', confirmName: '笔记', previewDigest: 'digest-2' },
    ]);
  });

  it('an impact that could not be read says so and is read again on request; nothing can be confirmed without it', async () => {
    const k = kernel({
      previews: [
        () => {
          throw new HttpError('capability_error', 'x', 'internal_error');
        },
        () => preview(),
      ],
    });
    render(<Page k={k} />);
    fireEvent.click(await screen.findByTestId('system-disconnect'));
    const error = await screen.findByTestId('disconnect-system-load-error');
    expect(screen.queryByTestId('disconnect-system-confirm')).toBeNull();
    fireEvent.click(within(error).getByRole('button', { name: '重试' }));
    await screen.findByTestId('disconnect-impact');
  });
});

describe('reconnecting a system (C-011)', () => {
  it('asks first, saying the grants do not come back, and then shows the system as before', async () => {
    const k = kernel({ detached: true });
    render(<Page k={k} />);
    fireEvent.click(await screen.findByTestId('system-reconnect'));
    const confirm = await screen.findByTestId('system-reconnect-confirm');
    expect(confirm.textContent).toContain('授权和自动批准不会恢复');
    expect(k.sent('reattach_gatekeeper')).toEqual([]);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(screen.queryByTestId('system-disconnected')).toBeNull());
    expect(k.sent('reattach_gatekeeper').map((c) => c.params)).toEqual([{ gatekeeperId: 'gk-1' }]);
    expect((await screen.findByTestId('gatekeeper-health')).textContent).toBe('健康');
    expect(screen.getByTestId('system-disconnect')).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: '笔记' })),
    );
  });

  it('a refusal says why it cannot come back and who can change that, and leaves it disconnected', async () => {
    const k = kernel({
      detached: true,
      reattach: () => {
        throw new HttpError('capability_error', 'x', 'gate_not_enabled');
      },
    });
    render(<Page k={k} />);
    fireEvent.click(await screen.findByTestId('system-reconnect'));
    const confirm = await screen.findByTestId('system-reconnect-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    expect((await screen.findByTestId('confirm-error')).textContent).toContain(
      '需要平台管理员先在「平台 · 集成」里启用它，才能重新接回',
    );
    expect(screen.getByTestId('system-disconnected')).toBeTruthy();
  });

  it('reads in English', async () => {
    localStorage.setItem('nexttime.lang', 'en');
    const k = kernel({ previews: [() => preview(USED)] });
    render(
      <LangProvider>
        <Page k={k} />
      </LangProvider>,
    );
    const sheet = await openSheet();
    expect(sheet.textContent).toContain('Revokes 2 grants');
    expect(sheet.textContent).toContain('1 request already running will finish. Its 2 published');
    typeName('笔记');
    fireEvent.click(confirmButton());
    expect((await screen.findByTestId('system-disconnected-ended')).textContent).toBe(
      'Ended with it: 2 grants revoked, 1 automatic approval turned off, 3 pending requests rejected, the proposal to move it withdrawn.',
    );
  });
});
