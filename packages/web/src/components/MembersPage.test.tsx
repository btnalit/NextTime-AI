// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import type { CapabilityCaller } from '../lib/clients.js';
import type { PrincipalRow } from '../lib/governance.js';
import { HttpError } from '../lib/http-client.js';
import { MembersPage } from './MembersPage.js';
import { pickComboboxOption } from './kit/combobox.test-helpers.js';
import {
  handleScopeCapabilities,
  serviceHandleMaxTtlSeconds,
} from './members/IssueServiceHandleSection.js';

/** The toasts, caught at the hook: this file may not import the legacy provider the app mounts. */
const pushToast = vi.fn(() => 0);
vi.mock('./ui/Toast.js', () => ({ useToast: () => ({ push: pushToast, dismiss: vi.fn() }) }));

afterEach(cleanup);

function principal(overrides: Partial<PrincipalRow> = {}): PrincipalRow {
  return {
    id: 'p-1',
    kind: 'human',
    role: 'member',
    displayName: 'Bob',
    createdAt: '2026-09-01T00:00:00.000Z',
    hasApiKey: true,
    ...overrides,
  };
}

function workspace(role: string) {
  return {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 1,
    caller: { id: 'p-owner', role, displayName: 'Alice', kind: 'human' },
  };
}

const AGENT_PROFILE = {
  workspaceId: 'ws-1',
  principalId: 'p-1',
  entryModel: null,
  excludedSkills: [],
  excludedGatekeepers: [],
  excludedWorkerDefinitions: [],
  promptAppend: '',
  autoApproveLow: false,
  effective: { entryModel: null, autoApproveLow: false },
};

/** A `CapabilityCaller` whose named answers are scripted; unscripted names throw loudly instead
 *  of silently resolving `undefined` (mirrors `ApprovalQueuePage.test.tsx`'s `scriptedHttp`).
 *  `get_workspace` answers as an owner unless a test overrides it (C9: `canManage` reads the
 *  authoritative `caller.role` from it). */
function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  const base: Record<string, (params: unknown) => unknown | Promise<unknown>> = {
    get_workspace: () => workspace('owner'),
    list_handles: () => ({ items: [] }),
    // What the drawer and the service-account form read beside the member itself.
    list_gatekeepers: () => ({ items: [] }),
    list_grants: () => ({ items: [] }),
    list_policies: () => ({ items: [] }),
    get_agent_profile: () => AGENT_PROFILE,
    audit_query: () => ({ items: [] }),
    ...handlers,
  };
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = base[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function renderPage(http: CapabilityCaller) {
  return render(
    <PermissionsProvider>
      <MembersPage http={http} />
    </PermissionsProvider>,
  );
}

/** Console redesign P3-1 (V7): 服务凭证/签发外部运行时凭证 moved behind the header's "更多操作"
 *  overflow menu (`kit/dropdown-menu`, Radix) — same as `ChatPage.test.tsx`'s own
 *  `openChatHeaderMenu`, the trigger opens on `pointerdown`, not `click`. */
function openMembersHeaderMenu(): void {
  fireEvent.pointerDown(screen.getByTestId('members-header-menu'), { button: 0 });
}

/** A member's drawer opens from their name; the row's own controls do something else. `hidden`:
 *  with a drawer already open, the list behind it is out of the accessibility tree. */
function openMember(row: HTMLElement): void {
  fireEvent.click(within(row).getByRole('button', { name: /加入于|创建于/, hidden: true }));
}

/** The service-account form's second step (its systems), from a first step that is filled in. */
function createFromSystemsStep(form: HTMLElement): void {
  fireEvent.click(within(form).getByRole('button', { name: '下一步' }));
  fireEvent.click(within(form).getByRole('button', { name: '创建' }));
}

describe('MembersPage', () => {
  it('lists members with a role chip, and shows the owner-only explanation on 403', async () => {
    const http = scriptedHttp({
      list_principals: () => Promise.reject(new HttpError('capability_error', 'nope', 'forbidden')),
    });
    renderPage(http);
    await screen.findByTestId('members-forbidden');
  });

  it('renders a list_principals not_found as an ordinary error banner (B6: the "not live yet" branch is gone)', async () => {
    const http = scriptedHttp({
      list_principals: () =>
        Promise.reject(new HttpError('capability_error', 'no handler', 'not_found')),
    });
    renderPage(http);
    await screen.findByTestId('members-error');
  });

  it('design review P3-9: an empty list offers an operator nothing they cannot do', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspace('operator'),
      list_principals: () => ({ items: [] }),
    });
    renderPage(http);
    await waitFor(() =>
      expect(screen.getByTestId('members-empty').textContent).toContain('工作区所有者添加成员后'),
    );
  });

  it('C9: an operator session (authoritative get_workspace.caller.role) sees no owner-only buttons', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspace('operator'),
      // Operator-readable, so the 403 inference alone would never have hidden the buttons.
      list_principals: () => ({ items: [principal()] }),
    });
    renderPage(http);
    await screen.findByTestId('member-row');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    await waitFor(() => expect(screen.queryByRole('button', { name: /添加成员/ })).toBeNull());
    expect(screen.queryByRole('button', { name: /服务凭证/ })).toBeNull();
    // D3 / screenshot review of #305: the Handle-issuance trigger moved here from Access is gated
    // the same owner-only way as every other write button on this page.
    expect(screen.queryByTestId('issue-service-handle-trigger')).toBeNull();
    // Legacy 168: nor the service accounts' Handles.
    expect(screen.queryByTestId('handles-service')).toBeNull();
  });

  it('D3: an owner session can open the Handle-issuance drawer moved here from Access', async () => {
    const http = scriptedHttp({ list_principals: () => ({ items: [principal()] }) });
    renderPage(http);
    await screen.findByTestId('member-row');
    expect(screen.queryByTestId('issue-service-handle-section')).toBeNull();

    openMembersHeaderMenu();
    fireEvent.click(await screen.findByTestId('issue-service-handle-trigger'));
    const drawer = await screen.findByTestId('issue-service-handle-drawer');
    expect(within(drawer).getByTestId('issue-service-handle-section')).toBeTruthy();
  });

  it('D3/B7: issuing a service Handle — capabilities from the registry checklist / paste box, TTL picked from presets — shows the token once', async () => {
    const http = scriptedHttp({
      list_principals: () => ({
        items: [
          {
            id: 'p-svc',
            kind: 'service',
            role: 'member',
            displayName: 'CI runner',
            createdAt: '2026-09-01T00:00:00.000Z',
            hasApiKey: true,
          },
        ],
      }),
      issue_service_handle: (params) => {
        expect(params).toEqual({
          principalId: 'p-svc',
          scope: ['search', 'get_task'],
          ttlSeconds: 7 * 86400,
        });
        return {
          handle: 'svc_handle_abc123',
          principalId: 'p-svc',
          sessionId: 'sess-1',
          expiresAt: '2026-10-11T00:00:00.000Z',
          scope: ['search', 'get_task'],
        };
      },
    });
    renderPage(http);

    openMembersHeaderMenu();
    fireEvent.click(await screen.findByTestId('issue-service-handle-trigger'));
    const form = await screen.findByTestId('issue-service-handle-form');
    fireEvent.change(within(form).getByLabelText(/服务账号/), {
      target: { value: 'p-svc' },
    });
    // Legacy 168 ②: presets, the shortest by default; this run picks 7 days.
    const ttl = within(form).getByLabelText(/有效期/) as HTMLSelectElement;
    expect(ttl.value).toBe('1');
    fireEvent.change(ttl, { target: { value: '7' } });

    // Only handle-channel names are offered: a member-management capability is not a checkbox
    // here, and pasting it is refused with the reason before any call.
    const checklist = within(form).getByTestId('ish-scope-checklist');
    expect(checklist.querySelector('input[data-capability="search"]')).toBeTruthy();
    expect(checklist.querySelector('input[data-capability="list_gatekeepers"]')).toBeNull();
    expect(checklist.querySelector('input[data-capability="list_users"]')).toBeNull();
    fireEvent.click(checklist.querySelector('input[data-capability="search"]') as HTMLElement);

    const paste = within(form).getByLabelText(/粘贴能力名/);
    fireEvent.change(paste, { target: { value: 'get_task list_gatekeepers' } });
    expect(within(form).getByText(/不是可签发的能力名/).textContent).toContain('list_gatekeepers');
    expect(within(form).getByRole('button', { name: '签发' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(paste, { target: { value: 'get_task' } });
    expect(within(form).getByTestId('ish-scope-summary').textContent).toContain('2');

    fireEvent.click(within(form).getByRole('button', { name: '签发' }));
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'issue_service_handle')).toBe(true),
    );
    const dialog = await screen.findByTestId('issued-handle-dialog');
    expect(within(dialog).getByTestId('issued-handle-token').textContent).toBe('svc_handle_abc123');
    // Shown once, as an API key is: closing the drawer asks first.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect((await screen.findByTestId('discard-confirm')).textContent).toContain('只显示这一次');
  });

  it('a rotated API key is shown once: closing the drawer asks first', async () => {
    const http = scriptedHttp({
      list_principals: () => ({ items: [principal({ kind: 'service', displayName: 'CI' })] }),
      rotate_api_key: () => ({ principalId: 'p-1', apiKey: 'sk-once-fixture-value' }),
    });
    renderPage(http);
    openMember(await screen.findByTestId('member-row'));
    fireEvent.click(await screen.findByRole('button', { name: /轮换/ }));
    const ask = await screen.findByTestId('rotate-api-key-confirm');
    fireEvent.click(within(ask).getByTestId('confirm-button'));
    const rotated = await screen.findByTestId('rotated-api-key');
    // The confirm goes first: an Escape before that would be answered by it.
    await waitFor(() => expect(screen.queryByTestId('rotate-api-key-confirm')).toBeNull());
    fireEvent.keyDown(rotated, { key: 'Escape' });
    expect((await screen.findByTestId('discard-confirm')).textContent).toContain('只显示这一次');
    expect(screen.getByTestId('rotated-api-key').textContent).toContain('sk-once-fixture-value');
  });

  it('D3/B7: the TTL cap is read from the registry (one year) and only presets under it are offered', async () => {
    expect(serviceHandleMaxTtlSeconds()).toBe(365 * 86400);
    expect(handleScopeCapabilities().every((c) => c.channel === 'handle')).toBe(true);
    expect(handleScopeCapabilities().some((c) => c.name.includes('<'))).toBe(false);
    const http = scriptedHttp({
      list_principals: () => ({
        items: [
          {
            id: 'p-svc',
            kind: 'service',
            role: 'member',
            displayName: 'CI runner',
            createdAt: '2026-09-01T00:00:00.000Z',
            hasApiKey: true,
          },
        ],
      }),
    });
    renderPage(http);
    openMembersHeaderMenu();
    fireEvent.click(await screen.findByTestId('issue-service-handle-trigger'));
    const form = await screen.findByTestId('issue-service-handle-form');
    // Legacy 168 ②: only presets under the cap are offered — 1 / 7 / 30 / 90 / 365 days.
    const ttl = within(form).getByLabelText(/有效期/) as HTMLSelectElement;
    expect(Array.from(ttl.options).map((option) => option.value)).toEqual([
      '1',
      '7',
      '30',
      '90',
      '365',
    ]);
  });

  it('D3: no service account — the notice offers 创建服务账号 itself, which opens the create sheet', async () => {
    const http = scriptedHttp({ list_principals: () => ({ items: [] }) });
    renderPage(http);
    openMembersHeaderMenu();
    fireEvent.click(await screen.findByTestId('issue-service-handle-trigger'));
    const notice = await screen.findByTestId('issue-service-handle-no-principal');
    expect(notice.textContent).toContain('还没有服务账号');
    expect(notice.textContent).not.toMatch(/Principal|上面/);
    expect(notice.querySelector('a')).toBeNull();
    fireEvent.click(within(notice).getByTestId('issue-service-handle-create-account'));
    expect(await screen.findByTestId('create-principal-form')).toBeTruthy();
  });

  it('D3: after creating the service account from there, it is back on the service Handle form', async () => {
    const created = principal({ id: 'p-svc', displayName: 'CI runner', role: 'member' });
    let listed: readonly ReturnType<typeof principal>[] = [];
    const http = scriptedHttp({
      list_principals: () => ({ items: listed }),
      create_principal: () => {
        listed = [created];
        return { principal: created, apiKey: 'sk-once-fixture-value' };
      },
    });
    renderPage(http);
    openMembersHeaderMenu();
    fireEvent.click(await screen.findByTestId('issue-service-handle-trigger'));
    const notice = await screen.findByTestId('issue-service-handle-no-principal');
    fireEvent.click(within(notice).getByTestId('issue-service-handle-create-account'));
    const form = await screen.findByTestId('create-principal-form');
    fireEvent.change(within(form).getByLabelText(/显示名/), { target: { value: 'CI runner' } });
    createFromSystemsStep(form);
    await screen.findByTestId('create-principal-key');
    fireEvent.click(screen.getByRole('button', { name: /我已复制/ }));
    expect(await screen.findByTestId('issue-service-handle-drawer')).toBeTruthy();
  });

  it('legacy 168 / 9a: a service account’s own drawer lists its live Handles, and only its own', async () => {
    const session = (sessionId: string, onBehalfOf: string) => ({
      jti: `jti-${sessionId}`,
      sessionId,
      sessionShortId: sessionId.slice(0, 8),
      sessionNote: null,
      sessionKind: 'service',
      holder: 'bearer',
      onBehalfOf,
      onBehalfOfKind: 'service',
      onBehalfOfName: onBehalfOf,
      issuedAt: '2026-11-19T00:00:00.000Z',
      expiresAt: '2026-12-19T00:00:00.000Z',
      capabilities: ['list_tasks'],
      revocable: true,
    });
    const http = scriptedHttp({
      list_principals: () => ({
        items: [principal(), principal({ id: 'p-ci', kind: 'service', displayName: 'ci-bot' })],
      }),
      list_handles: () => ({ items: [session('mine', 'p-ci'), session('other', 'p-else')] }),
    });
    renderPage(http);
    const [person, service] = (await screen.findAllByTestId('member-row')) as [
      HTMLElement,
      HTMLElement,
    ];
    openMember(person);
    await screen.findByTestId('principal-no-person-key');
    // A person's session Handles are theirs alone: the page never asks for them.
    expect(http.calls.some((call) => call.name === 'list_handles')).toBe(false);

    openMember(service);
    const row = await screen.findByTestId('handle-session-mine');
    expect(within(row).getByRole('button', { name: '撤销' })).toBeTruthy();
    expect(screen.queryByTestId('handle-session-other')).toBeNull();
  });

  it('C9: an owner session (authoritative role) keeps the owner-only buttons', async () => {
    const http = scriptedHttp({ list_principals: () => ({ items: [principal()] }) });
    renderPage(http);
    await screen.findByTestId('member-row');
    await screen.findByRole('button', { name: /添加成员/ });
  });

  it('服务凭证 →', async () => {
    let listCallCount = 0;
    const created = principal({ id: 'p-2', displayName: 'Carol', role: 'operator' });
    const http = scriptedHttp({
      list_principals: () => {
        listCallCount += 1;
        return { items: listCallCount === 1 ? [principal()] : [principal(), created] };
      },
      create_principal: (params) => {
        expect(params).toEqual({ role: 'operator', displayName: 'Carol' });
        return { principal: created, apiKey: 'sk-once-fixture-value' };
      },
    });
    renderPage(http);
    await screen.findByTestId('member-row');

    openMembersHeaderMenu();
    fireEvent.click(screen.getByTestId('members-service-credential-trigger'));
    const form = await screen.findByTestId('create-principal-form');
    fireEvent.change(within(form).getByLabelText(/显示名/), {
      target: { value: 'Carol' },
    });
    fireEvent.change(within(form).getByLabelText(/角色/), { target: { value: 'operator' } });
    createFromSystemsStep(form);

    const keyBox = await screen.findByTestId('create-principal-key');
    expect(within(keyBox).getByTestId('created-api-key').textContent).toBe('sk-once-fixture-value');

    fireEvent.click(screen.getByRole('button', { name: /我已复制/ }));
    await waitFor(() => expect(screen.queryByTestId('create-principal-drawer')).toBeNull());
    // The key is never rendered again once the drawer is gone.
    expect(screen.queryByText('sk-once-fixture-value')).toBeNull();
    await waitFor(() => expect(screen.getAllByTestId('member-row')).toHaveLength(2));
  });

  // Legacy 362 (#622 UX P3-4): the reserved `__…__` name is caught while typing, not by a refused submit.
  it('a reserved __…__ display name is flagged in place and cannot be submitted', async () => {
    const http = scriptedHttp({
      list_principals: () => ({ items: [principal()] }),
      create_principal: () => {
        throw new Error('create_principal must not run for a reserved name');
      },
    });
    renderPage(http);
    await screen.findByTestId('member-row');

    openMembersHeaderMenu();
    fireEvent.click(screen.getByTestId('members-service-credential-trigger'));
    const form = await screen.findByTestId('create-principal-form');
    const name = within(form).getByLabelText(/显示名/);
    fireEvent.change(name, { target: { value: ' __ci_bot__ ' } });
    expect(form.textContent).toContain('前后各带两个下划线的显示名留给平台内部的身份');
    expect(name.getAttribute('aria-invalid')).toBe('true');
    const next = within(form).getByRole('button', { name: '下一步' }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    expect(within(form).getByTestId('create-principal-missing').textContent).toContain('双下划线');
    fireEvent.submit(form);
    expect(http.calls.some((call) => call.name === 'create_principal')).toBe(false);

    // One underscore pair short is an ordinary name.
    fireEvent.change(name, { target: { value: '__ci_bot' } });
    expect(form.textContent).not.toContain('留给平台内部的身份');
    expect(next.disabled).toBe(false);
  });

  it('#1476 follow-up: a service credential display name past 128 characters is flagged in place and not sent', async () => {
    const http = scriptedHttp({
      list_principals: () => ({ items: [principal()] }),
      create_principal: () => {
        throw new Error('create_principal must not run for a name past the cap');
      },
    });
    renderPage(http);
    await screen.findByTestId('member-row');

    openMembersHeaderMenu();
    fireEvent.click(screen.getByTestId('members-service-credential-trigger'));
    const form = await screen.findByTestId('create-principal-form');
    const name = within(form).getByLabelText(/显示名/);
    fireEvent.change(name, { target: { value: 'b'.repeat(131) } });
    expect(form.textContent).toContain('最多 128 个字符，现在多了 3 个。');
    expect(name.getAttribute('aria-invalid')).toBe('true');
    const next = within(form).getByRole('button', { name: '下一步' }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    expect(within(form).getByTestId('create-principal-missing').textContent).toContain(
      '缩短显示名',
    );
    fireEvent.submit(form);
    expect(http.calls.some((call) => call.name === 'create_principal')).toBe(false);

    fireEvent.change(name, { target: { value: 'b'.repeat(128) } });
    expect(form.textContent).not.toContain('最多 128 个字符');
    expect(next.disabled).toBe(false);
  });

  it('R-06: choosing owner for a new service credential opens the irreversible confirm; cancelling creates nothing', async () => {
    const http = scriptedHttp({
      list_principals: () => ({ items: [principal()] }),
      create_principal: () => {
        throw new Error('create_principal must not run before the owner confirm is accepted');
      },
    });
    renderPage(http);
    await screen.findByTestId('member-row');

    openMembersHeaderMenu();
    fireEvent.click(screen.getByTestId('members-service-credential-trigger'));
    const form = await screen.findByTestId('create-principal-form');
    fireEvent.change(within(form).getByLabelText(/显示名/), { target: { value: 'CI owner' } });
    fireEvent.change(within(form).getByLabelText(/角色/), { target: { value: 'owner' } });
    createFromSystemsStep(form);

    const confirm = await screen.findByTestId('create-principal-owner-confirm');
    expect(confirm.getAttribute('data-tier')).toBe('irreversible');
    expect(confirm.textContent).toContain('管理成员');
    expect(confirm.textContent).toContain('审批');
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('CI owner');

    fireEvent.click(within(confirm).getByTestId('confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('create-principal-owner-confirm')).toBeNull());
    expect(http.calls.some((call) => call.name === 'create_principal')).toBe(false);
    // Back on the form, nothing issued.
    expect(screen.getByTestId('create-principal-form')).toBeTruthy();
    expect(screen.queryByTestId('created-api-key')).toBeNull();
  });

  it('R-06: an owner service credential is created only from the irreversible confirm', async () => {
    const created = principal({
      id: 'p-svc',
      kind: 'service',
      role: 'owner',
      displayName: 'CI owner',
    });
    const http = scriptedHttp({
      list_principals: () => ({ items: [principal()] }),
      create_principal: (params) => {
        expect(params).toEqual({ role: 'owner', displayName: 'CI owner' });
        return { principal: created, apiKey: 'sk-owner-fixture-value' };
      },
    });
    renderPage(http);
    await screen.findByTestId('member-row');

    openMembersHeaderMenu();
    fireEvent.click(screen.getByTestId('members-service-credential-trigger'));
    const form = await screen.findByTestId('create-principal-form');
    fireEvent.change(within(form).getByLabelText(/显示名/), { target: { value: 'CI owner' } });
    fireEvent.change(within(form).getByLabelText(/角色/), { target: { value: 'owner' } });
    createFromSystemsStep(form);

    const confirm = await screen.findByTestId('create-principal-owner-confirm');
    const button = within(confirm).getByTestId('confirm-button');
    fireEvent.change(within(confirm).getByTestId('confirm-typed-name'), {
      target: { value: 'CI owner' },
    });
    fireEvent.click(within(confirm).getByTestId('confirm-acknowledge'));
    expect(button.hasAttribute('disabled')).toBe(false);
    fireEvent.click(button);

    const keyBox = await screen.findByTestId('create-principal-key');
    expect(within(keyBox).getByTestId('created-api-key').textContent).toBe(
      'sk-owner-fixture-value',
    );
    expect(http.calls.filter((call) => call.name === 'create_principal')).toHaveLength(1);
  });

  it('R-06: a service credential’s drawer shows the role / rotate / disable controls', async () => {
    const service = principal({ id: 'p-svc', kind: 'service', displayName: 'CI runner' });
    const http = scriptedHttp({ list_principals: () => ({ items: [service] }) });
    renderPage(http);
    openMember(await screen.findByTestId('member-row'));
    const drawer = await screen.findByTestId('principal-detail');

    expect(within(drawer).getByLabelText(/角色/)).toBeTruthy();
    expect(within(drawer).getByRole('button', { name: /轮换/ })).toBeTruthy();
    expect(within(drawer).queryByTestId('principal-no-person-key')).toBeNull();
    expect(within(drawer).getByRole('button', { name: '停用…' })).toBeTruthy();
  });

  it('D-25: a person’s drawer offers no "Rotate API key" — one line says why — and keeps role / disable', async () => {
    const bob = principal({ hasApiKey: true });
    const http = scriptedHttp({
      list_principals: () => ({ items: [bob] }),
      rotate_api_key: () => {
        throw new Error('rotate_api_key must never be offered for a person');
      },
    });
    renderPage(http);
    openMember(await screen.findByTestId('member-row'));
    const drawer = await screen.findByTestId('principal-detail');

    expect(within(drawer).queryByRole('button', { name: /轮换/ })).toBeNull();
    expect(within(drawer).getByTestId('principal-no-person-key').textContent).toContain('密码');
    expect(within(drawer).getByLabelText(/角色/)).toBeTruthy();
    expect(within(drawer).getByRole('button', { name: '移出工作区…' })).toBeTruthy();
    expect(http.calls.some((call) => call.name === 'rotate_api_key')).toBe(false);
  });

  it('console sweep: your own drawer offers no 「停用成员」 (the kernel refuses self_disable) and says why', async () => {
    const me = principal({ id: 'p-owner', role: 'owner', displayName: 'Alice' });
    const other = principal({ id: 'p-2', role: 'owner', displayName: 'Carol' });
    const http = scriptedHttp({ list_principals: () => ({ items: [me, other] }) });
    renderPage(http);
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    openMember((await screen.findAllByTestId('member-row'))[0] as HTMLElement);
    const drawer = await screen.findByTestId('principal-detail');

    expect(within(drawer).queryByRole('button', { name: '移出工作区…' })).toBeNull();
    expect(within(drawer).getByTestId('principal-self-no-disable').textContent).toContain(
      '另一位所有者',
    );
    // Two active owners: the role stays editable.
    expect(within(drawer).getByLabelText(/角色/)).toBeTruthy();
  });

  it('console sweep: the last active human owner gets no role change and no disable (kernel last_owner), only the reason', async () => {
    const carol = principal({ id: 'p-2', role: 'owner', displayName: 'Carol' });
    const formerOwner = principal({
      id: 'p-3',
      role: 'owner',
      displayName: 'Dan',
      disabledAt: '2026-09-02T00:00:00.000Z',
    });
    const service = principal({ id: 'p-svc', kind: 'service', role: 'owner', displayName: 'CI' });
    const http = scriptedHttp({
      list_principals: () => ({ items: [carol, formerOwner, service] }),
    });
    renderPage(http);
    openMember((await screen.findAllByTestId('member-row'))[0] as HTMLElement);
    const drawer = await screen.findByTestId('principal-detail');

    expect(within(drawer).queryByLabelText(/角色/)).toBeNull();
    expect(within(drawer).queryByRole('button', { name: '移出工作区…' })).toBeNull();
    expect(within(drawer).getByTestId('principal-last-owner').textContent).toContain(
      '最后一位有效的所有者',
    );
  });

  // Legacy 729 (#1193 UX P3): someone added back after a removal has a new membership; the old,
  // disabled one would read as a duplicate of it, so the disabled ones fold away below.
  it('disabled members fold into a closed 「已移出和停用的（N）」 section below the active ones, still openable', async () => {
    const bobNow = principal({ id: 'p-2', displayName: 'Bob' });
    const bobBefore = principal({
      id: 'p-1',
      displayName: 'Bob',
      disabledAt: '2026-09-02T00:00:00.000Z',
    });
    const carol = principal({ id: 'p-3', role: 'owner', displayName: 'Carol' });
    const http = scriptedHttp({
      list_principals: () => ({ items: [bobBefore, carol, bobNow] }),
    });
    renderPage(http);
    const list = await screen.findByTestId('members-list');
    expect(
      within(list)
        .getAllByTestId('member-row')
        .map((row) => row.textContent),
    ).toEqual([expect.stringContaining('Carol'), expect.stringContaining('Bob')]);
    expect(within(list).queryByText('已移出')).toBeNull();

    const folded = screen.getByTestId('members-disabled') as HTMLDetailsElement;
    expect(folded.open).toBe(false);
    expect(folded.querySelector('summary')?.textContent).toBe('已移出和停用的（1）');
    const old = within(folded).getByTestId('member-row');
    expect(old.textContent).toContain('Bob');
    expect(within(old).getByText('已移出')).toBeTruthy();
    openMember(old);
    expect(await screen.findByTestId('principal-detail')).toBeTruthy();
  });

  it('with no disabled member, there is no folded section', async () => {
    const http = scriptedHttp({ list_principals: () => ({ items: [principal()] }) });
    renderPage(http);
    await screen.findByTestId('member-row');
    expect(screen.queryByTestId('members-disabled')).toBeNull();
  });

  it('console sweep: with more pages still unloaded, the last-owner rule is not claimed', async () => {
    const carol = principal({ id: 'p-2', role: 'owner', displayName: 'Carol' });
    const http = scriptedHttp({
      list_principals: () => ({ items: [carol], nextCursor: 'c-2' }),
    });
    renderPage(http);
    openMember(await screen.findByTestId('member-row'));
    const drawer = await screen.findByTestId('principal-detail');

    expect(within(drawer).queryByTestId('principal-last-owner')).toBeNull();
    expect(within(drawer).getByRole('button', { name: '移出工作区…' })).toBeTruthy();
  });

  it('R-06: promoting a service credential to owner opens the irreversible confirm; cancelling calls nothing', async () => {
    const service = principal({ id: 'p-svc', kind: 'service', displayName: 'CI runner' });
    const http = scriptedHttp({
      list_principals: () => ({ items: [service] }),
      set_principal_role: () => {
        throw new Error('set_principal_role must not run before the owner confirm is accepted');
      },
    });
    renderPage(http);
    openMember(await screen.findByTestId('member-row'));
    const drawer = await screen.findByTestId('principal-detail');

    fireEvent.change(within(drawer).getByLabelText(/角色/), { target: { value: 'owner' } });

    const confirm = await screen.findByTestId('principal-owner-confirm');
    expect(confirm.getAttribute('data-tier')).toBe('irreversible');
    // And nothing lighter beside it that would do the same with one press.
    expect(screen.queryByTestId('principal-role-confirm')).toBeNull();
    expect(confirm.textContent).toContain('管理成员');
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('CI runner');

    fireEvent.click(within(confirm).getByTestId('confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('principal-owner-confirm')).toBeNull());
    expect(http.calls.some((call) => call.name === 'set_principal_role')).toBe(false);
  });

  it('design review P2-6: a member opened from the address shows the drawer; rows and closing go through it', async () => {
    const bob = principal();
    const http = scriptedHttp({ list_principals: () => ({ items: [bob] }) });
    const onSelectPrincipal = vi.fn();
    render(
      <PermissionsProvider>
        <MembersPage http={http} principalId="p-1" onSelectPrincipal={onSelectPrincipal} />
      </PermissionsProvider>,
    );
    await screen.findByTestId('principal-detail');
    expect(
      within(screen.getByTestId('principal-drawer')).getByRole('heading', { name: 'Bob' }),
    ).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(onSelectPrincipal).toHaveBeenCalledWith(null));
  });

  it('design review P2-6: clicking a row asks for its address instead of opening on its own', async () => {
    const http = scriptedHttp({ list_principals: () => ({ items: [principal()] }) });
    const onSelectPrincipal = vi.fn();
    render(
      <PermissionsProvider>
        <MembersPage http={http} onSelectPrincipal={onSelectPrincipal} />
      </PermissionsProvider>,
    );
    openMember(await screen.findByTestId('member-row'));
    expect(onSelectPrincipal).toHaveBeenCalledWith('p-1');
    expect(screen.queryByTestId('principal-detail')).toBeNull();
  });

  it('design review P2-6: an address naming no member here says so', async () => {
    const http = scriptedHttp({ list_principals: () => ({ items: [principal()] }) });
    render(
      <PermissionsProvider>
        <MembersPage http={http} principalId="p-gone" onSelectPrincipal={vi.fn()} />
      </PermissionsProvider>,
    );
    expect(await screen.findByTestId('principal-missing')).toBeTruthy();
    expect(screen.queryByTestId('principal-detail')).toBeNull();
  });

  it('#1670 review: an address naming a member past the first page reads on until it finds them', async () => {
    const http = scriptedHttp({
      list_principals: (params) =>
        (params as { cursor?: string } | undefined)?.cursor === 'c2'
          ? { items: [principal({ id: 'p-150', displayName: 'Zed' })] }
          : { items: [principal()], nextCursor: 'c2' },
    });
    render(
      <PermissionsProvider>
        <MembersPage http={http} principalId="p-150" onSelectPrincipal={vi.fn()} />
      </PermissionsProvider>,
    );
    expect(await screen.findByTestId('principal-detail')).toBeTruthy();
    expect(
      within(screen.getByTestId('principal-drawer')).getAllByText('Zed').length,
    ).toBeGreaterThan(0);
    expect(http.calls.filter((c) => c.name === 'list_principals').length).toBe(2);
  });

  it('#1670 review: a page that fails while looking for the member says so in the drawer, with a retry', async () => {
    let failSecond = true;
    const http = scriptedHttp({
      list_principals: (params) => {
        if ((params as { cursor?: string } | undefined)?.cursor !== 'c2') {
          return { items: [principal()], nextCursor: 'c2' };
        }
        if (failSecond) {
          failSecond = false;
          return Promise.reject(new HttpError('network', 'offline'));
        }
        return { items: [principal({ id: 'p-150', displayName: 'Zed' })] };
      },
    });
    render(
      <PermissionsProvider>
        <MembersPage http={http} principalId="p-150" onSelectPrincipal={vi.fn()} />
      </PermissionsProvider>,
    );
    const error = await screen.findByTestId('principal-load-error');
    fireEvent.click(within(error).getByRole('button', { name: /重试/ }));
    expect(await screen.findByTestId('principal-detail')).toBeTruthy();
  });

  it('design review P1-8: promoting a person to owner asks first, listing what they gain', async () => {
    const bob = principal();
    const http = scriptedHttp({
      list_principals: () => ({ items: [bob] }),
      set_principal_role: (params) => {
        expect(params).toEqual({ principalId: 'p-1', role: 'owner' });
        return { ...bob, role: 'owner' };
      },
    });
    renderPage(http);
    openMember(await screen.findByTestId('member-row'));
    const drawer = await screen.findByTestId('principal-detail');

    fireEvent.change(within(drawer).getByLabelText(/角色/), { target: { value: 'owner' } });

    const confirm = await screen.findByTestId('principal-role-confirm');
    expect(http.calls.some((call) => call.name === 'set_principal_role')).toBe(false);
    expect(screen.queryByTestId('principal-owner-confirm')).toBeNull();
    expect(confirm.textContent).toContain('管理成员与凭证');
    expect(confirm.textContent).toContain('应用或驳回管理员提案');
    // A member already chats with their agent: that is not listed as gained.
    expect(confirm.textContent).not.toContain('和自己的智能体对话');
    fireEvent.click(within(confirm).getByRole('button', { name: '改为所有者' }));
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'set_principal_role')).toBe(true),
    );
  });

  it('design review P1-8: an owner changing their own role is told what they lose and asked first', async () => {
    const me = principal({ id: 'p-owner', role: 'owner', displayName: 'Alice' });
    const other = principal({ id: 'p-2', role: 'owner', displayName: 'Carol' });
    const http = scriptedHttp({
      list_principals: () => ({ items: [me, other] }),
      set_principal_role: () => ({ ...me, role: 'operator' }),
    });
    renderPage(http);
    const rows = await screen.findAllByTestId('member-row');
    openMember(rows[0] as HTMLElement);
    const drawer = await screen.findByTestId('principal-detail');
    expect(drawer.textContent).toContain('不能自己改回来');
    fireEvent.change(within(drawer).getByLabelText(/角色/), { target: { value: 'operator' } });
    const confirm = await screen.findByTestId('principal-role-confirm');
    expect(confirm.textContent).toContain('把你自己改为操作员');
    expect(confirm.textContent).toContain('把角色改回来也不恢复');
    expect(confirm.textContent).toContain('管理成员与凭证');
    expect(confirm.textContent).not.toContain('批准或驳回动作请求');
    expect(http.calls.some((call) => call.name === 'set_principal_role')).toBe(false);
  });

  // #1198 UX P2: disabled after the drawer read it — the refusal reads the members again, so the
  // drawer says 已移出, offers no role change or disable, and keeps the refusal on screen.
  it('a role change refused as disabled reads the members again; the drawer turns read-only and keeps the refusal', async () => {
    const bob = principal({ role: 'operator' });
    let disabledNow = false;
    const http = scriptedHttp({
      list_principals: () => ({
        items: [disabledNow ? { ...bob, disabledAt: '2026-09-08T00:00:00.000Z' } : bob],
      }),
      set_principal_role: () => {
        disabledNow = true;
        return Promise.reject(
          new HttpError('capability_error', 'principal is disabled', 'conflict', {
            reason: 'disabled',
          }),
        );
      },
    });
    renderPage(http);
    openMember(await screen.findByTestId('member-row'));
    const drawer = await screen.findByTestId('principal-detail');
    expect(screen.queryByTestId('principal-status')).toBeNull();

    fireEvent.change(within(drawer).getByLabelText(/角色/), { target: { value: 'member' } });
    fireEvent.click(
      within(await screen.findByTestId('principal-role-confirm')).getByRole('button', {
        name: '改为成员',
      }),
    );

    await waitFor(() => expect(screen.getByTestId('principal-status').textContent).toBe('已移出'));
    expect(http.calls.filter((call) => call.name === 'list_principals')).toHaveLength(2);
    expect(within(drawer).queryByLabelText(/角色/)).toBeNull();
    expect(within(drawer).queryByRole('button', { name: '移出工作区…' })).toBeNull();
    expect(within(drawer).getByTestId('principal-disabled-readonly').textContent).toContain(
      '已移出工作区',
    );
    expect(within(drawer).getByText(/都不能再改，什么也没有改/)).toBeTruthy();
  });

  it('legacy 734: a disabled service account has no API key, and its drawer offers no rotation', async () => {
    // Core 0059 (legacy 738): a disabled member never holds a key, so the kernel always
    // reads one as `hasApiKey: false`.
    const service = principal({
      id: 'p-svc',
      kind: 'service',
      displayName: 'CI',
      hasApiKey: false,
      disabledAt: '2026-09-02T00:00:00.000Z',
    });
    const http = scriptedHttp({ list_principals: () => ({ items: [service] }) });
    renderPage(http);
    const folded = await screen.findByTestId('members-disabled');
    const row = within(folded).getByTestId('member-row');
    expect(row.textContent).toContain('已停用');
    expect(row.textContent).not.toContain('有效');

    openMember(row);
    const drawer = await screen.findByTestId('principal-detail');
    expect(within(drawer).getByText('API key：无')).toBeTruthy();
    expect(within(drawer).queryByRole('button', { name: /轮换/ })).toBeNull();
  });

  it('legacy 734: a rotation refused as disabled reads the members again; the rotate button goes and the refusal stays', async () => {
    const service = principal({ id: 'p-svc', kind: 'service', displayName: 'CI' });
    let disabledNow = false;
    const http = scriptedHttp({
      list_principals: () => ({
        items: [
          disabledNow
            ? { ...service, disabledAt: '2026-09-08T00:00:00.000Z', hasApiKey: false }
            : service,
        ],
      }),
      rotate_api_key: () => {
        disabledNow = true;
        return Promise.reject(
          new HttpError('capability_error', 'principal is disabled', 'conflict', {
            reason: 'disabled',
          }),
        );
      },
    });
    renderPage(http);
    openMember(await screen.findByTestId('member-row'));
    const drawer = await screen.findByTestId('principal-detail');
    fireEvent.click(within(drawer).getByRole('button', { name: /轮换/ }));
    // UX review of batch 9a: the current key dies at once, so it is asked first.
    const ask = await screen.findByTestId('rotate-api-key-confirm');
    expect(ask.textContent).toContain('旧 key 立即失效');
    expect(http.calls.some((call) => call.name === 'rotate_api_key')).toBe(false);
    fireEvent.click(within(ask).getByTestId('confirm-button'));

    await waitFor(() => expect(screen.getByTestId('principal-status').textContent).toBe('已停用'));
    expect(http.calls.filter((call) => call.name === 'list_principals')).toHaveLength(2);
    expect(screen.queryByTestId('rotate-api-key-confirm')).toBeNull();
    expect(within(drawer).queryByRole('button', { name: /轮换/ })).toBeNull();
    expect(within(drawer).getByText(/角色和 API key 都不能再改，什么也没有改/)).toBeTruthy();
    expect(within(drawer).getByText('API key：无')).toBeTruthy();
  });

  it('a disabled member’s drawer says why the role cannot change, and the way back for its kind', async () => {
    const person = principal({ disabledAt: '2026-09-02T00:00:00.000Z', canBeAddedBack: true });
    const service = principal({
      id: 'p-svc',
      kind: 'service',
      displayName: 'CI',
      disabledAt: '2026-09-02T00:00:00.000Z',
    });
    const http = scriptedHttp({ list_principals: () => ({ items: [person, service] }) });
    renderPage(http);
    const folded = await screen.findByTestId('members-disabled');
    const [personRow, serviceRow] = within(folded).getAllByTestId('member-row') as [
      HTMLElement,
      HTMLElement,
    ];

    openMember(personRow);
    let note = await screen.findByTestId('principal-disabled-readonly');
    expect(note.textContent).toContain('重新加入会新建一条成员资格');
    expect(note.textContent).not.toContain('服务账号');
    // No picker for the role it had: only the one for coming back.
    expect(screen.queryByLabelText('角色')).toBeNull();
    expect(within(note).getByLabelText(/重新加入后的角色/)).toBeTruthy();

    openMember(serviceRow);
    await waitFor(() =>
      expect(screen.getByTestId('principal-disabled-readonly').textContent).toContain(
        '新建一个服务账号',
      ),
    );
    note = screen.getByTestId('principal-disabled-readonly');
    expect(note.textContent).not.toContain('登录名');
    expect(within(note).queryByTestId('member-add-back')).toBeNull();
  });

  describe('C-010: adding a removed person back from their row', () => {
    const me = principal({ id: 'p-owner', role: 'owner', displayName: 'Alice' });
    const removed = principal({
      id: 'p-1',
      role: 'operator',
      displayName: 'Bob',
      disabledAt: '2026-09-02T00:00:00.000Z',
      canBeAddedBack: true,
    });

    async function openRemoved(http: ReturnType<typeof scriptedHttp>): Promise<HTMLElement> {
      renderPage(http);
      openMember(within(await screen.findByTestId('members-disabled')).getByTestId('member-row'));
      return screen.findByTestId('principal-detail');
    }

    it('adds them back by the removed membership’s id with the role shown, then says so and reads the list again', async () => {
      let back = false;
      const http = scriptedHttp({
        list_principals: () => ({
          items: back
            ? [me, { ...removed, canBeAddedBack: false }, principal({ id: 'p-9', role: 'builder' })]
            : [me, removed],
        }),
        add_member: () => {
          back = true;
          return principal({ id: 'p-9', role: 'builder', displayName: 'Bob' });
        },
      });
      const drawer = await openRemoved(http);
      const picker = within(drawer).getByLabelText(/重新加入后的角色/) as HTMLSelectElement;
      expect(picker.value).toBe('operator');
      fireEvent.change(picker, { target: { value: 'builder' } });
      // Picking a role sends nothing.
      expect(http.calls.some((call) => call.name === 'add_member')).toBe(false);
      const button = within(drawer).getByRole('button', { name: '重新加入工作区' });
      fireEvent.click(button);
      fireEvent.click(button);

      await waitFor(() => expect(screen.queryByTestId('principal-detail')).toBeNull());
      expect(http.calls.filter((call) => call.name === 'add_member').map((c) => c.params)).toEqual([
        { principalId: 'p-1', role: 'builder' },
      ]);
      await waitFor(() =>
        expect(
          within(screen.getByTestId('members-list')).getAllByTestId('member-row'),
        ).toHaveLength(2),
      );
      // The button that did it is gone: focus is on the row they have now.
      await waitFor(() =>
        expect(document.activeElement?.closest('[data-principal-id]')).toBe(
          screen.getByTestId('members-list').querySelector('[data-principal-id="p-9"]'),
        ),
      );
    });

    it('added back past the page the list has read: focus goes to the folded group they were opened from', async () => {
      const http = scriptedHttp({
        list_principals: () => ({ items: [me, removed], nextCursor: 'next' }),
        add_member: () => principal({ id: 'p-9', role: 'operator', displayName: 'Bob' }),
      });
      const drawer = await openRemoved(http);
      fireEvent.click(within(drawer).getByRole('button', { name: '重新加入工作区' }));
      await waitFor(() => expect(screen.queryByTestId('principal-detail')).toBeNull());
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByTestId('members-disabled').querySelector('summary'),
        ),
      );
    });

    it('a former owner is offered back as a member, not as an owner', async () => {
      const drawer = await openRemoved(
        scriptedHttp({
          list_principals: () => ({ items: [me, { ...removed, role: 'owner' }] }),
        }),
      );
      expect((within(drawer).getByLabelText(/重新加入后的角色/) as HTMLSelectElement).value).toBe(
        'member',
      );
    });

    it('a row that is no longer theirs says so and offers nothing', async () => {
      const drawer = await openRemoved(
        scriptedHttp({
          list_principals: () => ({ items: [me, { ...removed, canBeAddedBack: false }] }),
        }),
      );
      expect(within(drawer).getByTestId('principal-not-addable-back').textContent).toContain(
        '已经加回来',
      );
      expect(within(drawer).queryByTestId('member-add-back')).toBeNull();
    });

    it('a platform account that is off is named as the reason; a refusal as out of date reads the list again', async () => {
      let refusal = new HttpError('capability_error', 'no such user', 'user_not_found');
      let gone = false;
      const http = scriptedHttp({
        list_principals: () => ({ items: [me, { ...removed, canBeAddedBack: !gone }] }),
        add_member: () => Promise.reject(refusal),
      });
      const drawer = await openRemoved(http);
      fireEvent.click(within(drawer).getByTestId('principal-add-back'));
      expect((await screen.findByTestId('add-back-account-off')).textContent).toContain(
        '需要平台管理员先启用账号',
      );
      refusal = new HttpError('capability_error', 'not addable back', 'conflict', {
        reason: 'not_addable_back',
      });
      gone = true;
      fireEvent.click(within(drawer).getByTestId('principal-add-back'));
      expect(await screen.findByTestId('principal-not-addable-back')).toBeTruthy();
    });
  });

  it('R-06: an agent Principal’s drawer shows no role / rotate / disable controls', async () => {
    const agent = principal({
      id: 'p-agent',
      kind: 'agent',
      displayName: 'Ops worker',
      hasApiKey: false,
    });
    const http = scriptedHttp({ list_principals: () => ({ items: [agent] }) });
    renderPage(http);
    // UX review of batch 9a: a Worker's own identity stands in its own fold, not among the members.
    const fold = (await screen.findByTestId('members-workers')) as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')?.textContent).toBe('Worker 的身份（1）');
    expect(screen.queryByTestId('members-list')).toBeNull();
    expect(within(fold).queryByRole('combobox', { hidden: true })).toBeNull();
    openMember(within(fold).getByTestId('member-row'));
    const drawer = await screen.findByTestId('principal-detail');

    expect(within(drawer).queryByLabelText(/角色/)).toBeNull();
    expect(within(drawer).queryByRole('button', { name: /轮换/ })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: /停用…|移出工作区…/ })).toBeNull();
  });

  it('changing a member role calls set_principal_role and updates the row', async () => {
    const bob = principal();
    const http = scriptedHttp({
      list_principals: () => ({ items: [bob] }),
      set_principal_role: (params) => {
        expect(params).toEqual({ principalId: 'p-1', role: 'operator' });
        return { ...bob, role: 'operator' };
      },
    });
    renderPage(http);
    const row = await screen.findByTestId('member-row');
    openMember(row);

    const drawer = await screen.findByTestId('principal-detail');
    fireEvent.change(within(drawer).getByLabelText(/角色/), { target: { value: 'operator' } });

    // Asked first (it gives more), then the drawer and the row behind it follow.
    const confirm = await screen.findByTestId('principal-role-confirm');
    fireEvent.click(within(confirm).getByRole('button', { name: '改为操作员' }));
    await waitFor(() => expect(within(drawer).getByText('角色：操作员')).toBeTruthy());
    expect((within(row).getByLabelText('Bob 的角色') as HTMLSelectElement).value).toBe('operator');
  });

  it('console redesign P3-4 part B: the add-member sheet opens from the header button and closes on Cancel', async () => {
    const http = scriptedHttp({ list_principals: () => ({ items: [principal()] }) });
    renderPage(http);
    await screen.findByTestId('member-row');
    expect(screen.queryByTestId('add-member-drawer')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /添加成员/ }));
    const drawer = await screen.findByTestId('add-member-drawer');
    fireEvent.click(within(drawer).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByTestId('add-member-drawer')).toBeNull());
  });

  it('添加成员 →', async () => {
    let listCallCount = 0;
    const added = principal({ id: 'p-3', displayName: 'Dana', hasApiKey: false });
    const http = scriptedHttp({
      list_principals: () => {
        listCallCount += 1;
        return { items: listCallCount === 1 ? [principal()] : [principal(), added] };
      },
      lookup_users: () => ({ items: [{ login: 'dana', displayName: 'Dana' }] }),
      add_member: (params) => {
        expect(params).toEqual({ login: 'dana', role: 'operator' });
        return added;
      },
    });
    renderPage(http);
    await screen.findByTestId('member-row');

    fireEvent.click(screen.getByRole('button', { name: /添加成员/ }));
    const form = await screen.findByTestId('add-member-form');
    // Legacy 150: an owner who is not a platform administrator searches, then picks.
    const lookup = within(form).getByTestId('add-member-lookup');
    fireEvent.change(lookup, { target: { value: 'da' } });
    await pickComboboxOption(lookup, 'dana — Dana');
    fireEvent.change(within(form).getByLabelText(/角色/), { target: { value: 'operator' } });
    fireEvent.click(within(form).getByRole('button', { name: '添加' }));

    await waitFor(() => expect(screen.queryByTestId('add-member-drawer')).toBeNull());
    await waitFor(() => expect(screen.getAllByTestId('member-row')).toHaveLength(2));
    // No API key is minted for a person — `add_member`'s result carries `hasApiKey: false`.
    expect(screen.queryByTestId('created-api-key')).toBeNull();
  });

  it('add_member maps the kernel 404 / 409 onto a bilingual inline message', async () => {
    const http = scriptedHttp({
      list_principals: () => ({ items: [principal()] }),
      add_member: () =>
        Promise.reject(new HttpError('capability_error', 'user not found', 'user_not_found')),
    });
    renderPage(http);
    await screen.findByTestId('member-row');

    fireEvent.click(screen.getByRole('button', { name: /添加成员/ }));
    const form = await screen.findByTestId('add-member-form');
    fireEvent.click(within(form).getByTestId('add-member-type-instead'));
    fireEvent.change(within(form).getByLabelText(/登录名/), { target: { value: 'nobody' } });
    fireEvent.click(within(form).getByRole('button', { name: '添加' }));

    // Design review P2-14: it names the login and the way on — someone else is asked to help.
    const error = await screen.findByTestId('add-member-error');
    expect(error.textContent).toContain('平台里没有可用的「nobody」账户');
    expect(error.textContent).toContain('请平台管理员先建用户');
    expect(within(error).queryByRole('link')).toBeNull();
  });

  it('disabling requires a confirm step and calls disable_principal', async () => {
    const bob = principal();
    const http = scriptedHttp({
      list_principals: () => ({ items: [bob] }),
      disable_principal: (params) => {
        expect(params).toEqual({ principalId: 'p-1' });
        return { ...bob, disabledAt: '2026-09-08T00:00:00.000Z' };
      },
    });
    renderPage(http);
    openMember(await screen.findByTestId('member-row'));
    const drawer = await screen.findByTestId('principal-detail');

    fireEvent.click(within(drawer).getByRole('button', { name: '移出工作区…' }));
    fireEvent.click(within(drawer).getByRole('button', { name: '确认移出' }));

    await waitFor(() => expect(screen.getByTestId('principal-status').textContent).toBe('已移出'));
    expect(http.calls.some((call) => call.name === 'disable_principal')).toBe(true);
  });

  describe('batch 9a: roles in the table', () => {
    const me = principal({ id: 'p-owner', role: 'owner', displayName: 'Alice' });
    const bob = principal({ id: 'p-1', role: 'operator' });
    const carol = principal({ id: 'p-2', role: 'builder', displayName: 'Carol' });

    it('a step down is confirmed at the row without opening the drawer; Escape changes nothing', async () => {
      const http = scriptedHttp({
        list_principals: () => ({ items: [me, bob] }),
        set_principal_role: (params) => ({
          ...bob,
          role: (params as { role: PrincipalRow['role'] }).role,
        }),
      });
      renderPage(http);
      const picker = (await screen.findByLabelText('Bob 的角色')) as HTMLSelectElement;
      const sent = () => http.calls.filter((call) => call.name === 'set_principal_role');
      // An arrow key in a closed native list changes its value: that alone saves nothing.
      fireEvent.change(picker, { target: { value: 'member' } });
      const asked = await screen.findByTestId('principal-role-confirm');
      // Nor does an Enter typed after it (「↓ ↓ Enter」 for the second role down).
      expect(document.activeElement).toBe(within(asked).getByTestId('confirm-cancel'));
      fireEvent.keyDown(asked, { key: 'Escape' });
      await waitFor(() => expect(picker.value).toBe('operator'));
      expect(sent()).toHaveLength(0);

      fireEvent.change(picker, { target: { value: 'member' } });
      const confirm = await screen.findByTestId('principal-role-confirm');
      fireEvent.click(within(confirm).getByRole('button', { name: '改为成员' }));
      await waitFor(() => expect(sent()).toHaveLength(1));
      await waitFor(() => expect(picker.value).toBe('member'));
      expect(screen.queryByTestId('principal-detail')).toBeNull();
    });

    it('a change that did not go through says why in its confirm, and another try can follow', async () => {
      let refuse = true;
      const http = scriptedHttp({
        list_principals: () => ({ items: [me, bob, carol] }),
        set_principal_role: () =>
          refuse
            ? Promise.reject(new HttpError('network', 'offline'))
            : { ...bob, role: 'member' as const },
      });
      renderPage(http);
      const picker = (await screen.findByLabelText('Bob 的角色')) as HTMLSelectElement;
      fireEvent.change(picker, { target: { value: 'member' } });
      const confirm = await screen.findByTestId('principal-role-confirm');
      const save = within(confirm).getByRole('button', { name: '改为成员' });
      fireEvent.click(save);
      await within(confirm).findByTestId('confirm-error');

      refuse = false;
      fireEvent.click(save);
      await waitFor(() => expect(screen.queryByTestId('principal-role-confirm')).toBeNull());
      expect(picker.value).toBe('member');
    });

    it('someone disabled while their role was being changed: focus goes to the group they moved into', async () => {
      let off = false;
      const http = scriptedHttp({
        list_principals: () => ({
          items: [me, off ? { ...bob, disabledAt: '2026-09-08T00:00:00.000Z' } : bob, carol],
        }),
        set_principal_role: () => {
          off = true;
          return Promise.reject(
            new HttpError('capability_error', 'principal is disabled', 'conflict', {
              reason: 'disabled',
            }),
          );
        },
      });
      renderPage(http);
      const picker = await screen.findByLabelText('Bob 的角色');
      picker.focus();
      fireEvent.change(picker, { target: { value: 'member' } });
      const confirm = await screen.findByTestId('principal-role-confirm');
      fireEvent.click(within(confirm).getByRole('button', { name: '改为成员' }));
      const summary = await screen.findByText('已移出和停用的（1）');
      await waitFor(() => expect(document.activeElement).toBe(summary));
      // The confirm went with the row: the toast is where the refusal is read.
      expect(pushToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '没能修改「Bob」的角色',
          description: '这个成员已被移出或停用，角色和 API key 都不能再改，什么也没有改。',
        }),
      );
    });

    it('two members of one name: the picker and its confirm say which, as the list does', async () => {
      const twin = principal({ id: 'p-9', role: 'member' });
      renderPage(scriptedHttp({ list_principals: () => ({ items: [me, bob, twin] }) }));
      const picker = await screen.findByLabelText('Bob · p-9 的角色');
      expect(screen.getByLabelText('Bob · p-1 的角色')).toBeTruthy();
      fireEvent.change(picker, { target: { value: 'operator' } });
      const confirm = await screen.findByTestId('principal-role-confirm');
      expect(confirm.textContent).toContain('Bob · p-9');
    });

    it('an operator reads the roles and changes none; the reader’s own and the last owner’s say why', async () => {
      const read = scriptedHttp({
        get_workspace: () => workspace('operator'),
        list_principals: () => ({ items: [me, bob, carol] }),
      });
      const view = renderPage(read);
      await screen.findAllByTestId('member-row');
      await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
      expect(screen.queryByRole('checkbox')).toBeNull();
      view.unmount();

      renderPage(scriptedHttp({ list_principals: () => ({ items: [me, bob] }) }));
      const [own] = await screen.findAllByTestId('member-row');
      await waitFor(() => expect(own?.textContent).toContain('至少要有一位所有者'));
      expect(within(own as HTMLElement).queryByRole('combobox')).toBeNull();
      cleanup();

      // With another owner the reader's own role may change, but not from the table.
      const dora = principal({ id: 'p-3', role: 'owner', displayName: 'Dora' });
      renderPage(scriptedHttp({ list_principals: () => ({ items: [me, bob, dora] }) }));
      const [mine] = await screen.findAllByTestId('member-row');
      await waitFor(() => expect(mine?.textContent).toContain('自己的角色在详情里改'));
      expect(within(mine as HTMLElement).queryByRole('combobox')).toBeNull();
      expect(within(mine as HTMLElement).queryByRole('checkbox')).toBeNull();
      expect(screen.getByLabelText('Dora 的角色')).toBeTruthy();
    });

    it('several at once: skips who is there already, keeps who was refused, and says why', async () => {
      const refused = new Set(['p-2']);
      const http = scriptedHttp({
        list_principals: () => ({ items: [me, bob, carol] }),
        set_principal_role: (params) => {
          const { principalId, role } = params as {
            principalId: string;
            role: PrincipalRow['role'];
          };
          if (refused.has(principalId)) return Promise.reject(new HttpError('network', 'offline'));
          return { ...(principalId === 'p-1' ? bob : carol), role };
        },
      });
      renderPage(http);
      fireEvent.click(await screen.findByTestId('members-pick-all'));
      expect(screen.getByTestId('members-bulk-bar').textContent).toContain('已选 2 个');
      const open = screen.getByRole('button', { name: '改角色…' });
      open.focus();
      fireEvent.click(open);
      const dialog = await screen.findByTestId('members-bulk-role');

      fireEvent.change(within(dialog).getByLabelText('改成'), { target: { value: 'operator' } });
      expect(
        within(dialog)
          .getAllByTestId('members-bulk-row')
          .map((row) => row.getAttribute('data-skip')),
      ).toEqual(['same_role', null]);

      fireEvent.change(within(dialog).getByLabelText('改成'), { target: { value: 'member' } });
      fireEvent.click(within(dialog).getByTestId('members-bulk-save'));
      await waitFor(() =>
        expect(http.calls.filter((call) => call.name === 'set_principal_role')).toHaveLength(2),
      );
      // Bob is saved, Carol stays in the list to be tried again.
      await waitFor(() => expect(within(dialog).getByRole('alert')).toBeTruthy());
      // UX review of batch 9a: what went through and what did not, those left first.
      expect(within(dialog).getByTestId('members-bulk-result').textContent).toContain(
        '改了 1 个，1 个没改成',
      );
      const listed = within(dialog).getAllByTestId('members-bulk-row');
      expect(listed.map((row) => row.textContent?.slice(0, 3))).toEqual(['Car', 'Bob']);
      expect(listed[1]?.textContent).toContain('已改');
      expect(listed[1]?.textContent).not.toContain('跳过');

      refused.clear();
      fireEvent.click(within(dialog).getByTestId('members-bulk-save'));
      await waitFor(() => expect(screen.queryByTestId('members-bulk-role')).toBeNull());
      expect(
        http.calls
          .filter((call) => call.name === 'set_principal_role')
          .map((call) => (call.params as { principalId: string }).principalId),
      ).toEqual(['p-1', 'p-2', 'p-2']);
      expect(screen.queryByTestId('members-bulk-bar')).toBeNull();
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByTestId('members-pick-all')),
      );
    });

    it('disabled in the drawer: closing it puts focus on the group the row moved into', async () => {
      const http = scriptedHttp({
        list_principals: () => ({ items: [me, bob, carol] }),
        disable_principal: () => ({ ...bob, disabledAt: '2026-09-08T00:00:00.000Z' }),
      });
      renderPage(http);
      const [, row] = await screen.findAllByTestId('member-row');
      openMember(row as HTMLElement);
      const drawer = await screen.findByTestId('principal-detail');
      fireEvent.click(within(drawer).getByRole('button', { name: '移出工作区…' }));
      fireEvent.click(within(drawer).getByRole('button', { name: '确认移出' }));
      await screen.findByTestId('principal-status');
      fireEvent.click(screen.getByTestId('drawer-close'));
      await waitFor(() => expect(screen.queryByTestId('principal-detail')).toBeNull());
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByTestId('members-disabled').querySelector('summary'),
        ),
      );
    });

    it('「移出工作区…」 in a row opens the drawer already asking, with nothing sent', async () => {
      const http = scriptedHttp({ list_principals: () => ({ items: [me, bob] }) });
      renderPage(http);
      const [, row] = await screen.findAllByTestId('member-row');
      const menu = within(row as HTMLElement).getByTestId('member-row-menu');
      fireEvent.pointerDown(menu, { button: 0 });
      fireEvent.click(await screen.findByRole('menuitem', { name: '移出工作区…' }));
      const drawer = await screen.findByTestId('principal-detail');
      expect(within(drawer).getByRole('button', { name: '确认移出' })).toBeTruthy();
      expect(http.calls.some((call) => call.name === 'disable_principal')).toBe(false);
    });

    it('「角色与权限」 is there for a reader who cannot change anything', async () => {
      renderPage(
        scriptedHttp({
          get_workspace: () => workspace('operator'),
          list_principals: () => ({ items: [me, bob] }),
        }),
      );
      fireEvent.click(await screen.findByRole('button', { name: '角色与权限' }));
      const matrix = await screen.findByTestId('role-matrix');
      fireEvent.click(within(matrix).getByRole('button', { name: /批准/ }));
      expect(within(matrix).getByText('approve')).toBeTruthy();
      fireEvent.click(screen.getByTestId('drawer-close'));
      await waitFor(() => expect(screen.queryByTestId('role-matrix')).toBeNull());
    });
  });

  describe('batch 9a: a service account in three steps', () => {
    const created = principal({ id: 'p-svc', kind: 'service', displayName: 'CI' });
    const systems = [
      { id: 'g-1', name: 'staging' },
      { id: 'g-2', name: 'tickets' },
    ];

    async function openForm(http: CapabilityCaller): Promise<HTMLElement> {
      renderPage(http);
      await screen.findByTestId('member-row');
      openMembersHeaderMenu();
      fireEvent.click(await screen.findByTestId('members-service-credential-trigger'));
      const form = await screen.findByTestId('create-principal-form');
      fireEvent.change(within(form).getByLabelText(/显示名/), { target: { value: 'CI' } });
      fireEvent.click(within(form).getByRole('button', { name: '下一步' }));
      await within(form).findByLabelText('tickets');
      return form;
    }

    it('C-011: a system the workspace disconnected is not offered', async () => {
      const form = await openForm(
        scriptedHttp({
          list_principals: () => ({ items: [principal()] }),
          list_gatekeepers: () => ({
            items: [...systems, { id: 'g-3', name: 'old wiki', detached: true }],
          }),
        }),
      );
      expect(within(form).getByLabelText('staging')).toBeTruthy();
      expect(within(form).queryByLabelText('old wiki')).toBeNull();
    });

    it('shows the key first, then grants what was picked; one refused is named and tried again alone', async () => {
      let refuse = true;
      const http = scriptedHttp({
        list_principals: () => ({ items: [principal()] }),
        list_gatekeepers: () => ({ items: systems }),
        create_principal: () => ({ principal: created, apiKey: 'sk-once-fixture-value' }),
        grant_capability: (params) => {
          const { resourceId } = params as { resourceId: string };
          if (refuse && resourceId === 'g-1') {
            return Promise.reject(new HttpError('network', 'offline'));
          }
          return { id: `grant-${resourceId}` };
        },
      });
      const form = await openForm(http);
      fireEvent.click(within(form).getByLabelText('staging'));
      fireEvent.click(within(form).getByLabelText('tickets'));
      expect(http.calls.some((call) => call.name === 'create_principal')).toBe(false);
      fireEvent.click(within(form).getByRole('button', { name: '创建' }));

      expect((await screen.findByTestId('created-api-key')).textContent).toBe(
        'sk-once-fixture-value',
      );
      const error = await screen.findByTestId('create-principal-grant-error');
      expect(error.textContent).toContain('staging');
      refuse = false;
      fireEvent.click(within(error).getByRole('button', { name: /重试/ }));
      await waitFor(() =>
        expect(screen.getByTestId('create-principal-grants').textContent).toContain('已授权：'),
      );
      expect(
        http.calls.filter((call) => call.name === 'grant_capability').map((call) => call.params),
      ).toEqual(
        ['g-1', 'g-2', 'g-1'].map((resourceId) => ({
          principalId: 'p-svc',
          resourceType: 'gatekeeper',
          resourceId,
        })),
      );
      expect(screen.getByTestId('created-api-key')).toBeTruthy();
    });

    it('grants only what was picked, and is not left while a grant is still running', async () => {
      let finish: (() => void) | undefined;
      const http = scriptedHttp({
        list_principals: () => ({ items: [principal()] }),
        list_gatekeepers: () => ({ items: systems }),
        create_principal: () => ({ principal: created, apiKey: 'sk-once-fixture-value' }),
        grant_capability: () =>
          new Promise((resolve) => {
            finish = () => resolve({ id: 'grant-g-2' });
          }),
      });
      const form = await openForm(http);
      fireEvent.click(within(form).getByLabelText('tickets'));
      fireEvent.click(within(form).getByRole('button', { name: '创建' }));
      await screen.findByTestId('created-api-key');
      await waitFor(() => expect(finish).toBeTruthy());

      fireEvent.click(screen.getByRole('button', { name: '我已复制' }));
      expect(screen.getByTestId('created-api-key')).toBeTruthy();
      finish?.();
      await waitFor(() =>
        expect(screen.getByTestId('create-principal-grants').textContent).toContain('已授权：'),
      );
      expect(
        http.calls.filter((call) => call.name === 'grant_capability').map((call) => call.params),
      ).toEqual([{ principalId: 'p-svc', resourceType: 'gatekeeper', resourceId: 'g-2' }]);
      fireEvent.click(screen.getByRole('button', { name: '我已复制' }));
      await waitFor(() => expect(screen.queryByTestId('created-api-key')).toBeNull());
    });

    it('on the second step a stray Escape asks before losing the name filled in on the first', async () => {
      const form = await openForm(
        scriptedHttp({
          list_principals: () => ({ items: [principal()] }),
          list_gatekeepers: () => ({ items: systems }),
        }),
      );
      fireEvent.keyDown(await within(form).findByLabelText('tickets'), { key: 'Escape' });
      expect((await screen.findByTestId('discard-confirm')).textContent).toContain(
        '放弃未保存的内容',
      );
    });

    it('while a grant is running not even 放弃 closes the drawer: a refused one would go unseen', async () => {
      let refuse: (() => void) | undefined;
      const form = await openForm(
        scriptedHttp({
          list_principals: () => ({ items: [principal()] }),
          list_gatekeepers: () => ({ items: systems }),
          create_principal: () => ({ principal: created, apiKey: 'sk-once-fixture-value' }),
          grant_capability: () =>
            new Promise((_, reject) => {
              refuse = () => reject(new HttpError('network', 'offline'));
            }),
        }),
      );
      fireEvent.click(within(form).getByLabelText('tickets'));
      fireEvent.click(within(form).getByRole('button', { name: '创建' }));
      const key = await screen.findByTestId('created-api-key');
      await waitFor(() => expect(refuse).toBeTruthy());
      const leave = async () => {
        fireEvent.keyDown(key, { key: 'Escape' });
        fireEvent.click(await screen.findByTestId('discard-confirm-discard'));
        await waitFor(() => expect(screen.queryByTestId('discard-confirm')).toBeNull());
      };
      await leave();
      expect(screen.getByTestId('created-api-key')).toBeTruthy();

      refuse?.();
      await screen.findByTestId('create-principal-grant-error');
      await leave();
      await waitFor(() => expect(screen.queryByTestId('created-api-key')).toBeNull());
    });

    it('what a grant changes is said for the role picked', async () => {
      const form = await openForm(
        scriptedHttp({
          list_principals: () => ({ items: [principal()] }),
          list_gatekeepers: () => ({ items: systems }),
        }),
      );
      expect(form.textContent).toContain('不授权也能用已接入系统的只读操作');
      const role = within(form).getByLabelText('角色');
      fireEvent.change(role, { target: { value: 'auditor' } });
      expect(form.textContent).toContain('审计员不能用任何系统');
      expect(form.textContent).not.toContain('不授权也能用');
      fireEvent.change(role, { target: { value: 'owner' } });
      expect(form.textContent).toContain('所有者直接启动的任务不看授权');
    });

    it('an operator account: a grant is said to make it an approver too, before anything is created', async () => {
      const http = scriptedHttp({
        list_principals: () => ({ items: [principal()] }),
        list_gatekeepers: () => ({ items: systems }),
      });
      const form = await openForm(http);
      fireEvent.click(within(form).getByRole('button', { name: '上一步' }));
      fireEvent.change(within(form).getByLabelText('角色'), { target: { value: 'operator' } });
      fireEvent.click(within(form).getByRole('button', { name: '下一步' }));
      expect(form.textContent).not.toContain('也能审批');
      fireEvent.click(await within(form).findByLabelText('tickets'));
      expect(form.textContent).toContain('也能审批');
      expect(http.calls.some((call) => call.name === 'create_principal')).toBe(false);
    });

    it('nothing picked grants nothing, and going back keeps what was filled in', async () => {
      const http = scriptedHttp({
        list_principals: () => ({ items: [principal()] }),
        list_gatekeepers: () => ({ items: systems }),
        create_principal: () => ({ principal: created, apiKey: 'sk-once-fixture-value' }),
      });
      const form = await openForm(http);
      fireEvent.click(within(form).getByRole('button', { name: '上一步' }));
      expect((within(form).getByLabelText(/显示名/) as HTMLInputElement).value).toBe('CI');
      createFromSystemsStep(form);
      await screen.findByTestId('created-api-key');
      expect(http.calls.some((call) => call.name === 'grant_capability')).toBe(false);
      expect(screen.queryByTestId('create-principal-grants')).toBeNull();
    });

    it('Escape with the key on screen asks first; the list has the account either way', async () => {
      let exists = false;
      const http = scriptedHttp({
        list_principals: () => ({ items: exists ? [principal(), created] : [principal()] }),
        list_gatekeepers: () => ({ items: systems }),
        create_principal: () => {
          exists = true;
          return { principal: created, apiKey: 'sk-once-fixture-value' };
        },
      });
      const form = await openForm(http);
      fireEvent.click(within(form).getByRole('button', { name: '创建' }));
      await screen.findByTestId('created-api-key');
      await waitFor(() =>
        expect(screen.getAllByTestId('member-row').map((row) => row.dataset.principalId)).toContain(
          'p-svc',
        ),
      );

      fireEvent.keyDown(screen.getByTestId('create-principal-key'), { key: 'Escape' });
      const ask = await screen.findByTestId('discard-confirm');
      expect(ask.textContent).toContain('只显示这一次');
      fireEvent.click(within(ask).getByTestId('discard-confirm-keep'));
      await waitFor(() => expect(screen.queryByTestId('discard-confirm')).toBeNull());
      expect(screen.getByTestId('created-api-key')).toBeTruthy();

      fireEvent.keyDown(screen.getByTestId('create-principal-key'), { key: 'Escape' });
      fireEvent.click(await screen.findByTestId('discard-confirm-discard'));
      await waitFor(() => expect(screen.queryByTestId('created-api-key')).toBeNull());
    });
  });
});
