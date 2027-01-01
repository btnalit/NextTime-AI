// @vitest-environment jsdom
import type { PlatformAuditRecordWire, UserWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import {
  comboboxOptionTexts,
  comboboxOptionValues,
  findComboboxOption,
  openCombobox,
  pickComboboxOption,
  pickComboboxValue,
} from '../kit/combobox.test-helpers.js';
import { PlatformAuditPage } from './PlatformAuditPage.js';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '#/platform/audit');
});

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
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

function renderPage(http: CapabilityCaller) {
  return render(
    <PermissionsProvider>
      <PlatformAuditPage http={http} />
    </PermissionsProvider>,
  );
}

function row(overrides: Partial<PlatformAuditRecordWire> = {}): PlatformAuditRecordWire {
  return {
    id: 'audit-1',
    action: 'create_user',
    actorUserId: 'u-admin',
    actorLogin: 'admin',
    resourceType: 'user',
    resourceId: 'u-2',
    payload: { login: 'bob' },
    createdAt: '2026-09-10T00:00:00.000Z',
    actingThrough: null,
    actingSessionId: null,
    ...overrides,
  };
}

function user(overrides: Partial<UserWire> = {}): UserWire {
  return {
    id: 'u-admin',
    login: 'admin',
    displayName: 'Administrator',
    platformRole: 'admin',
    status: 'active',
    hasPassword: true,
    mustChangePassword: false,
    dailyCallLimit: null,
    monthlyTokenBudget: null,
    lastLoginAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    memberships: [],
    ...overrides,
  };
}

/** The params of the last `platform_audit_query`: other reads go on beside it. */
function lastQuery(http: ReturnType<typeof scriptedHttp>): unknown {
  return http.calls.filter((c) => c.name === 'platform_audit_query').at(-1)?.params;
}

describe('PlatformAuditPage', () => {
  it('queries with a default limit of 50 and renders action/actor/resource rows', async () => {
    const http = scriptedHttp({
      platform_audit_query: (params) => {
        expect(params).toEqual({ limit: 50, excludeReads: true });
        return { items: [row()] };
      },
    });
    renderPage(http);

    const list = await screen.findByTestId('platform-audit-list');
    expect(list.textContent).toContain('创建用户');
    expect(list.textContent).toContain('admin');
    // Legacy sweep (console batch, 2026-10-16): the resource type reads as a label.
    expect(list.textContent).toContain('用户u-2');
    expect(list.textContent).not.toContain('user:u-2');
  });

  it('a row says whether an account or a workspace was turned off or on', async () => {
    const status = (id: string, action: string, to: string) =>
      row({ id, action, payload: { params: { status: to } } });
    renderPage(
      scriptedHttp({
        platform_audit_query: () => ({
          items: [
            status('a-1', 'set_user_status', 'disabled'),
            status('a-2', 'set_user_status', 'active'),
            status('a-3', 'set_workspace_status', 'disabled'),
            row({ id: 'a-4', action: 'set_workspace_status', payload: {} }),
          ],
        }),
      }),
    );
    const list = await screen.findByTestId('platform-audit-list');
    expect(
      Array.from(list.querySelectorAll('.audit-what')).map((cell) => cell.textContent),
    ).toEqual(['停用用户', '启用用户', '停用工作区', '停用或启用工作区']);
  });

  it('a chosen action asks again at once with only the filters set, and is in the address', async () => {
    const http = scriptedHttp({
      platform_audit_query: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-audit-empty');

    await pickComboboxValue(screen.getByLabelText('动作'), 'update_platform_settings');

    await waitFor(() =>
      expect(lastQuery(http)).toEqual({
        limit: 50,
        action: 'update_platform_settings',
        excludeReads: true,
      }),
    );
  });

  it('legacy 666: every row says what its act came through, and 经由 filters by it from a list', async () => {
    const http = scriptedHttp({
      platform_audit_query: () => ({
        items: [
          row({ id: 'a-person', actingThrough: 'person' }),
          row({ id: 'a-system', actingThrough: 'system' }),
          row({ id: 'a-agent', actingThrough: 'admin_agent_session', actingSessionId: 's-1' }),
        ],
      }),
    });
    renderPage(http);
    const rows = await screen.findAllByTestId('platform-audit-row');
    expect(within(rows[0] as HTMLElement).getByTestId('audit-acting-through').textContent).toBe(
      '本人',
    );
    expect(within(rows[1] as HTMLElement).getByTestId('audit-acting-through').textContent).toBe(
      '平台后台任务',
    );
    expect(within(rows[2] as HTMLElement).getByTestId('audit-admin-agent')).toBeTruthy();

    const form = screen.getByTestId('platform-audit-filter-form');
    const through = within(form).getByLabelText('经由') as HTMLSelectElement;
    expect(through.tagName).toBe('SELECT');
    fireEvent.change(through, { target: { value: 'admin_agent_session' } });
    await waitFor(() =>
      expect(lastQuery(http)).toEqual({
        limit: 50,
        actingThrough: 'admin_agent_session',
        excludeReads: true,
      }),
    );
    // 管理员智能体 also keeps the older rows whose payload names the agent, and says so.
    expect(screen.getByTestId('platform-audit-acting-through-note').textContent).toContain(
      '负载里标明由管理员智能体代为',
    );
    // Back to 任意: the param goes.
    fireEvent.change(through, { target: { value: '' } });
    await waitFor(() => expect(lastQuery(http)).toEqual({ limit: 50, excludeReads: true }));
    expect(screen.queryByTestId('platform-audit-acting-through-note')).toBeNull();
  });

  it('shows a "加载更多" button when nextCursor is present, and appends the next page', async () => {
    const http = scriptedHttp({
      platform_audit_query: (params) =>
        (params as { cursor?: string })?.cursor
          ? { items: [row({ id: 'audit-2', action: 'set_user_status' })] }
          : { items: [row()], nextCursor: 'c-1' },
    });
    renderPage(http);
    await screen.findByTestId('platform-audit-list');

    const loadMore = screen.getByRole('button', { name: /加载更多/ });
    fireEvent.click(loadMore);

    await waitFor(() => expect(screen.getAllByTestId('platform-audit-row')).toHaveLength(2));
  });

  it('shows an error banner with retry on failure', async () => {
    const http = scriptedHttp({
      platform_audit_query: () => Promise.reject(new HttpError('network', 'boom')),
    });
    renderPage(http);
    await screen.findByTestId('platform-audit-error');
  });

  it('AU1: the actor filter picks from list_users, and a row whose actor has no login resolves through the same directory (never a bare id)', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [user()] }),
      platform_audit_query: () => ({
        items: [
          row({
            actorLogin: null,
            resourceId: '12345678-abcd-4321-8888-000000000000',
          }),
        ],
      }),
    });
    renderPage(http);

    const select = await screen.findByTestId('platform-audit-actor-select');
    await findComboboxOption(select, 'Administrator (admin)');
    expect(screen.queryByTestId('platform-audit-actor-input')).toBeNull();
    // Legacy 153 ①: one control — no separate search box.
    expect(screen.queryByTestId('platform-audit-actor-query')).toBeNull();

    const list = await screen.findByTestId('platform-audit-list');
    // The row's own actorUserId ('u-admin') resolves through list_users, not a truncated id.
    expect(list.textContent).toContain('Administrator (admin)');
    // resourceId is truncated (shortId), never the full UUID.
    expect(list.textContent).toContain('用户12345678');
    expect(list.textContent).not.toContain('12345678-abcd-4321-8888-000000000000');
  });

  it('PA1/S11, legacy 669: pure reads are left out by the kernel by default; "Show reads" asks again with them', async () => {
    // The kernel's part: `excludeReads` leaves the read out.
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      platform_audit_query: (params) => ({
        items: [
          row({ id: 'audit-write', action: 'create_user' }),
          ...((params as { excludeReads?: boolean }).excludeReads === true
            ? []
            : [row({ id: 'audit-read', action: 'list_users' })]),
        ],
      }),
    });
    renderPage(http);

    const list = await screen.findByTestId('platform-audit-list');
    expect(within(list).getAllByTestId('platform-audit-row')).toHaveLength(1);
    expect(list.textContent).toContain('创建用户');
    expect(screen.queryByTestId('platform-audit-hidden-reads-note')).toBeNull();

    fireEvent.click(screen.getByTestId('platform-audit-show-reads-toggle') as HTMLInputElement);
    await waitFor(() =>
      expect(
        within(screen.getByTestId('platform-audit-list')).getAllByTestId('platform-audit-row'),
      ).toHaveLength(2),
    );
    expect(http.calls.filter((c) => c.name === 'platform_audit_query').at(-1)?.params).toEqual({
      limit: 50,
    });
  });

  it('legacy 731: removing a membership again says 未改变; the first removal does not', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      platform_audit_query: () => ({
        items: [
          row({ id: 'audit-removed', action: 'remove_membership' }),
          row({ id: 'audit-again', action: 'set_membership_role', payload: { unchanged: true } }),
        ],
      }),
    });
    renderPage(http);

    const list = await screen.findByTestId('platform-audit-list');
    const rows = within(list).getAllByTestId('platform-audit-row');
    const rowOf = (action: string) => {
      const found = rows.find((r) => r.getAttribute('data-action') === action);
      if (!found) throw new Error(`no row for ${action}`);
      return found;
    };
    expect(within(rowOf('remove_membership')).queryByTestId('audit-unchanged')).toBeNull();
    expect(within(rowOf('set_membership_role')).getByTestId('audit-unchanged').textContent).toBe(
      '未改变',
    );
  });

  it('legacy 628: a refused call says 被拦下 with its code; a refused read is shown as the kernel keeps it', async () => {
    // What the kernel answers `excludeReads` with (legacy 669): no plain read, the refused one kept.
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      platform_audit_query: () => ({
        items: [
          row({ id: 'audit-ok', action: 'create_user' }),
          row({
            id: 'audit-refused-write',
            action: 'set_user_status',
            payload: { outcome: 'refused', refusal: { code: 'admin_agent_only', status: 403 } },
          }),
          row({
            id: 'audit-refused-read',
            action: 'list_users',
            payload: { outcome: 'refused', refusal: { code: 'forbidden', status: 403 } },
          }),
          row({
            id: 'audit-refused-nocode',
            action: 'platform.workspace_purged',
            payload: { outcome: 'refused' },
          }),
        ],
      }),
    });
    renderPage(http);

    const list = await screen.findByTestId('platform-audit-list');
    const rows = within(list).getAllByTestId('platform-audit-row');
    const rowOf = (action: string) => {
      const found = rows.find((r) => r.getAttribute('data-action') === action);
      if (!found) throw new Error(`no row for ${action}`);
      return found;
    };
    expect(rows).toHaveLength(4);
    // Nothing more is hidden in the browser: the page counts no reads of its own.
    expect(screen.queryByTestId('platform-audit-hidden-reads-note')).toBeNull();

    expect(within(rowOf('create_user')).queryByTestId('audit-refused')).toBeNull();
    const write = rowOf('set_user_status');
    expect(within(write).getByTestId('audit-refused').textContent).toBe('被拦下');
    expect(within(write).getByTestId('audit-refused-code').textContent).toBe('admin_agent_only');
    expect(within(rowOf('list_users')).getByTestId('audit-refused-code').textContent).toBe(
      'forbidden',
    );
    const noCode = rowOf('platform.workspace_purged');
    expect(within(noCode).getByTestId('audit-refused')).toBeTruthy();
    expect(within(noCode).queryByTestId('audit-refused-code')).toBeNull();
  });

  it('legacy 669 (#501 P3-1): applying a read by name shows the reads', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      platform_audit_query: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-audit-empty');
    const toggle = screen.getByTestId('platform-audit-show-reads-toggle') as HTMLInputElement;
    await pickComboboxValue(screen.getByLabelText('动作'), 'list_users');
    await waitFor(() => expect(lastQuery(http)).toEqual({ limit: 50, action: 'list_users' }));
    expect(toggle.checked).toBe(true);
  });

  it('legacy 669: with every row a read, the empty state offers the reads and "Show reads" asks again', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      platform_audit_query: (params) =>
        (params as { excludeReads?: boolean }).excludeReads === true
          ? { items: [] }
          : { items: [row({ id: 'audit-read', action: 'list_users' })] },
    });
    renderPage(http);

    const empty = await screen.findByTestId('platform-audit-empty');
    expect(empty.textContent).toMatch(/读操作默认不列出/);
    expect(screen.queryByTestId('platform-audit-list')).toBeNull();
    expect(screen.queryByTestId('platform-audit-row')).toBeNull();

    fireEvent.click(within(empty).getByRole('button', { name: /显示读操作|Show reads/ }));
    await waitFor(() => expect(screen.getAllByTestId('platform-audit-row')).toHaveLength(1));
    expect(screen.queryByTestId('platform-audit-empty')).toBeNull();
    // Legacy 479 (same class): the button went away; focus is on the toggle that now says so.
    const toggle = screen.getByTestId<HTMLInputElement>('platform-audit-show-reads-toggle');
    expect(document.activeElement).toBe(toggle);
    expect(toggle.checked).toBe(true);
  });

  it('renders an unattributed-actor row (遗留 54: an operator-CLI purge with no resolvable administrator) with a clear label, never blank or "null"', async () => {
    const http = scriptedHttp({
      platform_audit_query: () => ({
        items: [
          row({
            id: 'audit-unattributed',
            action: 'platform.workspace_purged',
            actorUserId: null,
            actorLogin: null,
            resourceType: 'workspace',
            resourceId: 'ws-1',
            payload: { attributedActor: false },
          }),
        ],
      }),
    });
    renderPage(http);

    const list = await screen.findByTestId('platform-audit-list');
    expect(list.textContent).toContain('能登录主机的人（未署名）');
    expect(list.textContent).not.toContain('null');
  });

  it('legacy 1248: an account’s lock reads as the platform’s own act, not a host operator’s', async () => {
    const http = scriptedHttp({
      platform_audit_query: () => ({
        items: [
          row({
            id: 'audit-login-locked',
            action: 'user.login_locked',
            actorUserId: null,
            actorLogin: null,
            actingThrough: 'system',
            resourceType: 'user',
            resourceId: 'u-1',
            payload: {
              attributedActor: false,
              login: 'alice',
              lockedUntil: '2026-12-26T00:05:00.000Z',
              during: 'sign_in',
            },
          }),
        ],
      }),
    });
    renderPage(http);

    const list = await screen.findByTestId('platform-audit-list');
    expect(list.textContent).toContain('账户已锁定');
    expect(list.textContent).toContain('平台（自动）');
    expect(list.textContent).not.toContain('主机运维');
    // Whose account, without opening the payload.
    expect(screen.getByTestId('audit-login-locked').textContent).toContain('锁的是 alice，到 ');
  });

  it('field-inventory §11: the action box suggests platform-scope capability names and platform lifecycle actions only', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      platform_audit_query: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-audit-empty');
    const input = screen.getByLabelText('动作');
    openCombobox(input);
    const values = comboboxOptionValues(input);
    expect(values).toContain('create_user');
    expect(values).toContain('platform_audit_query');
    expect(values).toContain('platform.workspace_purged');
    expect(values).toContain('workspace.created');
    // A workspace-scope capability never lands in the platform stream.
    expect(values).not.toContain('audit_query');
  });

  it('field-inventory §11: typing in the actor search re-asks list_users{query}, so users past the first page are reachable; the picked actor keeps its name', async () => {
    const http = scriptedHttp({
      list_users: (params) =>
        (params as { query?: string }).query === 'bob'
          ? { items: [user({ id: 'u-bob', login: 'bob', displayName: 'Bob' })] }
          : { items: [user()] },
      platform_audit_query: () => ({ items: [] }),
    });
    renderPage(http);
    const select = await screen.findByTestId('platform-audit-actor-select');
    await findComboboxOption(select, 'Administrator (admin)');

    fireEvent.change(select, { target: { value: 'bob' } });
    await findComboboxOption(select, 'Bob (bob)');
    expect(
      http.calls.find((c) => c.name === 'list_users' && c.params && 'query' in (c.params as object))
        ?.params,
    ).toEqual({ query: 'bob', limit: 50 });

    await pickComboboxOption(select, 'Bob (bob)');
    // The search text is gone, the directory is back, and the picked actor keeps its name.
    expect((select as HTMLInputElement).value).toBe('Bob (bob)');
    fireEvent.blur(select);
    await findComboboxOption(select, 'Administrator (admin)');
    expect(comboboxOptionTexts(select)).toContain('Bob (bob)');
    expect((select as HTMLInputElement).value).toBe('Bob (bob)');

    await waitFor(() =>
      expect(lastQuery(http)).toEqual({ limit: 50, actorUserId: 'u-bob', excludeReads: true }),
    );
  });

  it('a search with no match says so', async () => {
    const http = scriptedHttp({
      list_users: (params) =>
        (params as { query?: string }).query ? { items: [] } : { items: [user()] },
      platform_audit_query: () => ({ items: [] }),
    });
    renderPage(http);
    const select = await screen.findByTestId('platform-audit-actor-select');
    fireEvent.change(select, { target: { value: 'nobody' } });
    await screen.findByTestId('platform-audit-actor-select-empty');
  });

  it('list_users refused → the id box with a one-line note; any other failure → the id box plus a retryable banner', async () => {
    const refused = scriptedHttp({
      list_users: () => Promise.reject(new HttpError('capability_error', 'role', 'forbidden')),
      platform_audit_query: () => ({ items: [] }),
    });
    renderPage(refused);
    await screen.findByTestId('platform-audit-actor-input');
    expect(screen.getByText(/无权读取用户目录/)).toBeTruthy();
    expect(screen.queryByTestId('platform-audit-users-error')).toBeNull();
    cleanup();

    let fail = true;
    const flaky = scriptedHttp({
      list_users: () =>
        fail ? Promise.reject(new HttpError('network', 'boom')) : { items: [user()] },
      platform_audit_query: () => ({ items: [] }),
    });
    renderPage(flaky);
    const banner = await screen.findByTestId('platform-audit-users-error');
    expect(screen.getByTestId('platform-audit-actor-input')).toBeTruthy();
    fail = false;
    fireEvent.click(within(banner).getByRole('button', { name: '重试' }));
    await screen.findByTestId('platform-audit-actor-select');
  });

  it('batch 10c: the address carries the filter; a user and a workspace are targets of their own; 清除 takes all of it off', async () => {
    window.history.replaceState(null, '', '#/platform/audit?targetUserId=u-bob');
    const http = scriptedHttp({
      list_users: () => ({ items: [user({ id: 'u-bob', login: 'bob', displayName: 'Bob' })] }),
      list_workspaces: () => ({ items: [{ id: 'ws-1', name: '值班' }] }),
      platform_audit_query: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-audit-empty');
    expect(lastQuery(http)).toEqual({ limit: 50, targetUserId: 'u-bob', excludeReads: true });
    const target = screen.getByLabelText<HTMLInputElement>('目标用户');
    await waitFor(() => expect(target.value).toBe('Bob (bob)'));

    const workspace = screen.getByLabelText('目标工作区');
    await within(workspace).findByRole('option', { name: '值班' });
    fireEvent.change(workspace, { target: { value: 'ws-1' } });
    await waitFor(() =>
      expect(lastQuery(http)).toEqual({
        limit: 50,
        targetUserId: 'u-bob',
        targetWorkspaceId: 'ws-1',
        excludeReads: true,
      }),
    );
    expect(window.location.hash).toBe('#/platform/audit?targetUserId=u-bob&targetWorkspaceId=ws-1');

    fireEvent.click(screen.getByTestId('platform-audit-reset'));
    await waitFor(() => expect(lastQuery(http)).toEqual({ limit: 50, excludeReads: true }));
    expect(window.location.hash).toBe('#/platform/audit');
  });

  it('C-021: 时间 is in the address as it is understood, and asked for as a start and an end', async () => {
    window.history.replaceState(null, '', '#/platform/audit?within=7d');
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      list_workspaces: () => ({ items: [] }),
      platform_audit_query: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-audit-empty');
    const asked = lastQuery(http) as { readonly createdFrom: string };
    expect(Object.keys(asked).sort()).toEqual(['createdFrom', 'excludeReads', 'limit']);
    const age = Date.now() - Date.parse(asked.createdFrom);
    expect(Math.abs(age - 7 * 24 * 3_600_000)).toBeLessThan(60_000);

    const time = screen.getByTestId<HTMLSelectElement>('platform-audit-time');
    expect(time.value).toBe('7d');
    fireEvent.change(time, { target: { value: '' } });
    await waitFor(() => expect(lastQuery(http)).toEqual({ limit: 50, excludeReads: true }));
    expect(window.location.hash).toBe('#/platform/audit');
  });

  it('batch 10c: the last page takes 「加载更多」 away and leaves focus on the count', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      list_workspaces: () => ({ items: [] }),
      platform_audit_query: (params) =>
        (params as { readonly cursor?: string }).cursor
          ? { items: [row({ id: 'audit-2' })] }
          : { items: [row()], nextCursor: 'next' },
    });
    renderPage(http);
    const button = await screen.findByTestId('platform-audit-load-more');
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByTestId('platform-audit-load-more')).toBeNull());
    const count = screen.getByTestId('platform-audit-count');
    expect(count.textContent).toBe('共 2 条，从新到旧');
    expect(document.activeElement).toBe(count);
  });

  it('batch 10c: an open row has the raw action name, its payload, and the way to its user’s records', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [user({ id: 'u-2', login: 'bob', displayName: 'Bob' })] }),
      platform_audit_query: () => ({ items: [row()] }),
    });
    renderPage(http);
    const line = await screen.findByTestId('platform-audit-row');
    expect(line.textContent).not.toContain('create_user');
    fireEvent.click(within(line).getByTestId('audit-row-toggle'));
    const detail = screen.getByTestId('audit-row-detail');
    expect(detail.textContent).toContain('create_user');
    expect(detail.textContent).toContain('Bob (bob)');
    expect(within(detail).getByTestId('platform-audit-payload').textContent).toContain('"bob"');
    expect(
      within(detail).getByRole('link', { name: '只看这个用户的记录' }).getAttribute('href'),
    ).toBe('#/platform/audit?targetUserId=u-2');
  });

  it('batch 10c: an open row’s payload keeps a secret-named field masked', async () => {
    const http = scriptedHttp({
      platform_audit_query: () => ({
        items: [row({ payload: { params: { login: 'bob', password: 'hunter2-hunter2' } } })],
      }),
    });
    renderPage(http);
    fireEvent.click(
      within(await screen.findByTestId('platform-audit-row')).getByTestId('audit-row-toggle'),
    );
    const payload = screen.getByTestId('platform-audit-payload').textContent ?? '';
    expect(payload).toContain('"password"');
    expect(payload).not.toContain('hunter2');
  });

  it('batch 10c: a membership row names the person, who is in its params, not the Principal’s id', async () => {
    const member = (id: string, action: string, params: Record<string, string>) =>
      row({
        id,
        action,
        resourceType: 'principal',
        resourceId: `07ab4282-0000-4000-8000-00000000000${id}`,
        payload: { params: { workspaceId: 'ws-1', ...params } },
      });
    renderPage(
      scriptedHttp({
        list_users: () => ({ items: [user({ id: 'u-2', login: 'bob', displayName: 'Bob' })] }),
        list_workspaces: () => ({ items: [] }),
        platform_audit_query: () => ({
          items: [
            member('1', 'add_membership', { userId: 'u-2' }),
            member('2', 'set_membership_role', { userId: 'u-2' }),
            member('3', 'remove_membership', { userId: 'u-2' }),
            member('4', 'platform.membership_restored', {
              sourceUserId: 'u-9',
              targetUserId: 'u-2',
            }),
            member('5', 'remove_membership', { userId: 'u-8' }),
          ],
        }),
      }),
    );
    const rows = await screen.findAllByTestId('platform-audit-row');
    await waitFor(() =>
      expect(rows.map((line) => within(line).getByTestId('audit-object').textContent)).toEqual([
        ...Array(4).fill('账号Bob (bob)'),
        '账号07ab4282',
      ]),
    );
    fireEvent.click(within(rows[0] as HTMLElement).getByTestId('audit-row-toggle'));
    expect(screen.getByRole('link', { name: '只看这个用户的记录' }).getAttribute('href')).toBe(
      '#/platform/audit?targetUserId=u-2',
    );
  });

  it('batch 10c: nothing found under a filter says a filter is on', async () => {
    window.history.replaceState(null, '', '#/platform/audit?targetUserId=abc');
    renderPage(scriptedHttp({ platform_audit_query: () => ({ items: [] }) }));
    expect((await screen.findByTestId('platform-audit-empty')).textContent).toContain(
      '现在带着筛选条件',
    );
  });

  it('batch 10c: the export says it is not audited, and offers no PROV', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      platform_audit_query: () => ({ items: [row()] }),
    });
    renderPage(http);
    fireEvent.click(await screen.findByTestId('platform-audit-export'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('这次导出本身不会记入审计');
    expect(dialog.textContent).not.toContain('PROV');
  });
});
