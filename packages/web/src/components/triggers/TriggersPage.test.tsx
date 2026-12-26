// @vitest-environment jsdom
import type { TriggerWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import { type CapabilityCaller, SILENT_PUSH_SOURCE } from '../../lib/clients.js';
import { CREATOR, OWNER, trigger, workspaceAs } from '../../lib/trigger-fixtures.test-helpers.js';
import { TriggersPage } from './TriggersPage.js';

afterEach(cleanup);

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown>,
): CapabilityCaller & { readonly calls: { name: string; params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

const principal = (id: string, displayName: string) => ({
  id,
  kind: 'human',
  role: 'builder',
  displayName,
  createdAt: '2026-01-01T00:00:00Z',
  hasApiKey: false,
});

function renderPage(http: CapabilityCaller, onOpen = vi.fn()) {
  render(
    <PermissionsProvider>
      <TriggersPage http={http} pushes={SILENT_PUSH_SOURCE} onOpen={onOpen} />
    </PermissionsProvider>,
  );
  return onOpen;
}

const OTHER = '00000000-0000-4000-8000-0000000000b2';

describe('TriggersPage (S11 TR2b)', () => {
  it('an owner sees everyone’s, with who made each, why one is paused and what its last run did', async () => {
    const rows: TriggerWire[] = [
      trigger(),
      trigger({
        id: 'tr-2',
        name: '周报',
        createdBy: OTHER,
        status: 'paused',
        pauseReason: 'requested',
        pausedBy: OWNER,
        pausedByAuthority: 'owner',
        nextRunAt: null,
        lastRun: {
          id: 'run-1',
          scheduledFor: '2026-12-03T01:00:00.000Z',
          outcome: 'skipped',
          skipReason: 'overlap',
          failure: null,
          goalRunId: null,
        },
      }),
    ];
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(OWNER, 'owner'),
      list_triggers: () => ({ items: rows }),
      list_principals: () => ({
        items: [principal(CREATOR, 'Alice'), principal(OTHER, 'Bob')],
      }),
    });
    const onOpen = renderPage(http);

    const list = await screen.findByTestId('triggers-list');
    const items = within(list).getAllByTestId('trigger-row');
    expect(items).toHaveLength(2);
    await waitFor(() => expect(items[0]?.textContent).toContain('Alice'));
    expect(items[0]?.textContent).toContain('每天 09:00');
    expect(within(items[0] as HTMLElement).getByTestId('trigger-row-next').textContent).toBe(
      '下次 2026-12-05 09:00 (Asia/Shanghai)',
    );
    // Paused by a person: who (#1718 UX P3-3) — here the reader, an owner, holding Bob's.
    expect(
      within(items[1] as HTMLElement).getByTestId('trigger-row-pause-reason').textContent,
    ).toBe('你锁定了它');
    expect(items[1]?.textContent).toContain('Bob');
    expect(items[1]?.textContent).toContain('上次');
    // A builder or an owner may make one.
    expect(screen.getByTestId('trigger-new').getAttribute('href')).toBe('#/work/triggers/new');
    // An owner sees everyone's, and is not told otherwise.
    expect(screen.queryByText(/你只能看到自己建的/)).toBeNull();
    // More than one creator: the reader can narrow to one.
    fireEvent.change(screen.getByTestId('triggers-creator-filter'), { target: { value: OTHER } });
    expect(within(list).getAllByTestId('trigger-row')).toHaveLength(1);

    fireEvent.click(within(list).getByRole('button', { name: /周报/ }));
    expect(onOpen).toHaveBeenCalledWith('tr-2');
  });

  it('each filter asks for its statuses; 已删除 includes the discarded proposals', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspaceAs(CREATOR, 'builder'),
      list_triggers: () => ({ items: [] }),
      list_principals: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('triggers-empty');
    expect(http.calls.find((call) => call.name === 'list_triggers')?.params).toEqual({});

    fireEvent.click(screen.getByRole('tab', { name: '已暂停' }));
    await waitFor(() =>
      expect(
        http.calls.some((call) => JSON.stringify(call.params) === '{"status":["paused"]}'),
      ).toBe(true),
    );
    fireEvent.click(screen.getByRole('tab', { name: '已删除' }));
    await waitFor(() =>
      expect(
        http.calls.some(
          (call) => JSON.stringify(call.params) === '{"status":["deleted","discarded"]}',
        ),
      ).toBe(true),
    );
    expect((await screen.findByTestId('triggers-empty')).textContent).toContain(
      '没有符合筛选的定时任务',
    );
  });

  it('a builder with none yet is told how to make one; so is a member, with a sentence', async () => {
    const builder = scriptedHttp({
      get_workspace: () => workspaceAs(CREATOR, 'builder'),
      list_triggers: () => ({ items: [] }),
      list_principals: () => ({ items: [] }),
    });
    renderPage(builder);
    await waitFor(() =>
      expect(screen.getByTestId('triggers-empty').textContent).toContain(
        '点右上角「新建定时任务」：选一个已发布的流程',
      ),
    );
    // A builder sees only their own, and is told so (#1718 UX P3-4).
    expect(screen.getByText(/你只能看到自己建的。$/, { selector: 'summary *' })).toBeTruthy();
    expect(screen.getByTestId('trigger-new')).toBeTruthy();
    cleanup();

    // TR3b: a member makes one too, handing a sentence to the read-only Worker.
    const member = scriptedHttp({
      get_workspace: () => workspaceAs(CREATOR, 'member'),
      list_triggers: () => ({ items: [] }),
      list_principals: () => ({ items: [] }),
    });
    renderPage(member);
    await waitFor(() =>
      expect(screen.getByTestId('triggers-empty').textContent).toContain(
        '：写一段要只读 Worker 定时去做的事，再写时间表。',
      ),
    );
    expect(screen.getByTestId('trigger-new')).toBeTruthy();
  });
});
