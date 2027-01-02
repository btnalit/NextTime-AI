// @vitest-environment jsdom
import type { PlatformWorkspaceWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { WorkspaceDetailPanel, WorkspaceLifecycle } from './WorkspaceDetailPanel.js';

afterEach(cleanup);

const DAY_MS = 24 * 60 * 60 * 1000;

/** The 用量 row's read, on every panel here: only the test about it scripts its own. */
const DEFAULTS: Record<string, () => unknown> = {
  platform_llm_usage_daily: () => ({ groups: [] }),
};

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = name in handlers ? handlers[name] : DEFAULTS[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function workspace(overrides: Partial<PlatformWorkspaceWire> = {}): PlatformWorkspaceWire {
  return {
    id: 'ws-2',
    name: 'Beta',
    status: 'active',
    entryModel: 'openai/gpt-4o',
    allowedModels: ['openai/gpt-4o'],
    ontologyEnforcement: 'reject',
    purpose: 'standard',
    expiresAt: null,
    disabledAt: null,
    purgeable: false,
    isDefault: false,
    memberCount: 2,
    owners: [{ userId: 'u-1', login: 'alice', displayName: 'Alice', principalId: 'p-1' }],
    createdAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  };
}

const MODELS = [
  { id: 'openai/gpt-4o', provider: 'openai', model: 'gpt-4o' },
  { id: 'anthropic/claude-3', provider: 'anthropic', model: 'claude-3' },
];

function renderPanel(
  http: CapabilityCaller,
  row: PlatformWorkspaceWire,
  overrides: Partial<Parameters<typeof WorkspaceDetailPanel>[0]> = {},
) {
  const onChanged = vi.fn();
  const onDelegated = vi.fn();
  const onPurge = vi.fn();
  const utils = render(
    <WorkspaceDetailPanel
      http={http}
      workspace={row}
      models={MODELS}
      modelsReady
      onChanged={onChanged}
      onDelegated={onDelegated}
      onPurge={onPurge}
      {...overrides}
    />,
  );
  return { ...utils, onChanged, onDelegated, onPurge };
}

/** C22 (docs/console-completion-plan.md §2b): the workspace drawer body on its own — the page
 *  tests cover the list ↔ drawer round trips, these cover the panel's own controls. */
describe('WorkspaceDetailPanel', () => {
  it('renders the summary: id, status/purpose chips, lifecycle, owners, and no purge entry when not purgeable', () => {
    const http = scriptedHttp({ list_users: () => ({ items: [] }) });
    renderPanel(http, workspace());
    const detail = screen.getByTestId('workspace-detail');
    expect(within(detail).getByTestId('workspace-detail-status').textContent).toBe('启用');
    expect(within(detail).getByTestId('workspace-detail-purpose').textContent).toBe('常规');
    expect(within(detail).queryByTestId('workspace-detail-purpose-note')).toBeNull();
    // In use and not temporary: nothing about purging it.
    expect(within(detail).queryByTestId('workspace-detail-lifecycle')).toBeNull();
    expect(within(detail).getByTestId('workspace-owner-chip').textContent).toBe('alice');
    expect(within(detail).queryByTestId('workspace-purge')).toBeNull();
    expect(within(detail).queryByTestId('workspace-purge-retention')).toBeNull();
    // Not a member: the hint, no config switch.
    expect(within(detail).getByTestId('workspace-no-membership')).toBeTruthy();
    expect(within(detail).queryByTestId('open-workspace-config')).toBeNull();
  });

  it('S11 AA3a: a trial workspace says what it is for under its purpose (UX review on #914, P3-1)', () => {
    const http = scriptedHttp({ list_users: () => ({ items: [] }) });
    renderPanel(http, workspace({ purpose: 'admin_trial' }));
    const detail = screen.getByTestId('workspace-detail');
    expect(within(detail).getByTestId('workspace-detail-purpose').textContent).toBe('试验');
    const note = within(detail).getByTestId('workspace-detail-purpose-note').textContent ?? '';
    expect(note).toContain('管理员智能体只在这里操作');
    expect(note).toContain('经人应用管理员提案');
    expect(note).toContain('不能设为默认');
  });

  it('S8 W4-C: name / entry model / ontology enforcement share one draft and one 保存 button, posting only the changed fields', async () => {
    const row = workspace();
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      update_workspace: (params) => {
        expect(params).toEqual({ workspaceId: 'ws-2', name: 'Gamma' });
        return { ...row, name: 'Gamma' };
      },
    });
    const { onChanged } = renderPanel(http, row);
    const save = screen.getByTestId('workspace-save-basics');
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: '  Beta ' } });
    expect(save.hasAttribute('disabled')).toBe(true); // same name after trim
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: 'Gamma' } });
    expect(save.hasAttribute('disabled')).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ ...row, name: 'Gamma' }));
    // Success feedback until the next edit.
    expect(await screen.findByTestId('workspace-basics-saved')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: 'Delta' } });
    expect(screen.queryByTestId('workspace-basics-saved')).toBeNull();
  });

  it('section titles are single-language (no glued zh+en pairs)', () => {
    renderPanel(scriptedHttp({ list_users: () => ({ items: [] }) }), workspace());
    const detail = screen.getByTestId('workspace-detail');
    expect(within(detail).getByText('相关链接')).toBeTruthy();
    expect(within(detail).getByText('元数据')).toBeTruthy();
    expect(detail.textContent).not.toMatch(/Related links|Metadata/);
  });

  it('entry model: options come from the saved allow-list; changing it enables the shared save button and posts only that field', async () => {
    const row = workspace({ allowedModels: ['openai/gpt-4o', 'anthropic/claude-3'] });
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      update_workspace: (params) => {
        expect(params).toEqual({ workspaceId: 'ws-2', entryModel: 'anthropic/claude-3' });
        return { ...row, entryModel: 'anthropic/claude-3' };
      },
    });
    const { onChanged } = renderPanel(http, row);
    const select = screen.getByTestId('workspace-entry-model') as HTMLSelectElement;
    // Only the allowed models (plus the disabled "not set" placeholder) — not the whole catalog.
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      '__default__',
      'openai/gpt-4o',
      'anthropic/claude-3',
    ]);
    const save = screen.getByTestId('workspace-save-basics');
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.change(select, { target: { value: 'anthropic/claude-3' } });
    expect(save.hasAttribute('disabled')).toBe(false);
    fireEvent.click(save);
    await waitFor(() =>
      expect(onChanged).toHaveBeenCalledWith({ ...row, entryModel: 'anthropic/claude-3' }),
    );
  });

  it('ontology enforcement: changing it enables the shared save button and posts only that field; a failure shows on the shared error', async () => {
    const row = workspace({ ontologyEnforcement: 'reject' });
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      update_workspace: (params) => {
        expect(params).toEqual({ workspaceId: 'ws-2', ontologyEnforcement: 'warn' });
        return Promise.reject(new HttpError('capability_error', 'nope', 'validation_error'));
      },
    });
    renderPanel(http, row);
    const select = screen.getByTestId('workspace-ontology-enforcement') as HTMLSelectElement;
    expect(select.value).toBe('reject');
    fireEvent.change(select, { target: { value: 'warn' } });
    const save = screen.getByTestId('workspace-save-basics');
    expect(save.hasAttribute('disabled')).toBe(false);
    fireEvent.click(save);
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'update_workspace')).toBe(true),
    );
    expect(await screen.findByTestId('workspace-basics-error')).toBeTruthy();
  });

  it('the ontology-enforcement hint never mentions internal metrics paths or invariant ids', () => {
    const http = scriptedHttp({ list_users: () => ({ items: [] }) });
    renderPanel(http, workspace());
    const hint = screen.getByLabelText('本体强制').closest('.field')?.textContent ?? '';
    expect(hint).not.toContain('/internal/metrics');
    expect(hint).not.toContain('I-S5-1');
  });

  it('allowed models: dirty tracking, then set_allowed_models with the ticked ids', async () => {
    const row = workspace();
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      set_allowed_models: (params) => {
        expect(params).toEqual({
          workspaceId: 'ws-2',
          allowedModels: ['openai/gpt-4o', 'anthropic/claude-3'],
        });
        return { ...row, allowedModels: ['openai/gpt-4o', 'anthropic/claude-3'] };
      },
    });
    const { onChanged } = renderPanel(http, row);
    const save = screen.getByRole('button', { name: '保存允许的模型' });
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.click(
      within(screen.getByTestId('workspace-allowed-models')).getByLabelText('anthropic/claude-3'),
    );
    expect(save.hasAttribute('disabled')).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('both model controls stay disabled until the catalog is known', () => {
    const http = scriptedHttp({ list_users: () => ({ items: [] }) });
    renderPanel(http, workspace(), { models: [], modelsReady: false });
    expect(screen.getByTestId('workspace-entry-model').hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '保存允许的模型' }).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('停用: focus goes to 取消, then stays in the status section once its buttons are gone', async () => {
    const http = scriptedHttp({
      list_users: () => ({ items: [] }),
      set_workspace_status: () => workspace({ status: 'disabled' }),
    });
    renderPanel(http, workspace());
    const disable = screen.getByTestId('workspace-status-toggle');
    disable.focus();
    fireEvent.click(disable);
    const cancel = screen.getByRole('button', { name: '取消' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    expect(document.activeElement).toBe(screen.getByTestId('workspace-status-section'));

    fireEvent.click(screen.getByTestId('workspace-status-toggle'));
    const confirm = screen.getByRole('button', { name: '确认停用' });
    confirm.focus();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('workspace-status-section')),
    );
  });

  it('允许的模型 says what a member outside the list gets', () => {
    renderPanel(scriptedHttp({ list_users: () => ({ items: [] }) }), workspace());
    expect(screen.getByTestId('workspace-allowed-models-effect').textContent).toContain(
      '下一轮回到上面的入口模型',
    );
  });

  it('a disabled workspace shows 启用', () => {
    const http = scriptedHttp({ list_users: () => ({ items: [] }) });
    const recent = workspace({
      status: 'disabled',
      disabledAt: new Date(Date.now() - 1 * DAY_MS).toISOString(),
    });
    const { unmount } = renderPanel(http, recent);
    expect(screen.getByTestId('workspace-status-toggle').textContent).toContain('启用');
    expect(screen.getByTestId('workspace-detail-status').textContent).toBe('停用 1 天');
    expect(screen.getByTestId('workspace-purge-when').textContent).toBe('再过 6 天才能清除');
    expect(screen.queryByTestId('workspace-purge')).toBeNull();
    expect(screen.getByTestId('workspace-purge-retention')).toBeTruthy();
    // Being an owner is not what is missing: nobody gets in while it is disabled.
    expect(screen.queryByTestId('workspace-no-membership')).toBeNull();
    expect(screen.getByTestId('workspace-disabled-no-entry').textContent).toContain('启用后');
    unmount();

    const { onPurge } = renderPanel(
      http,
      workspace({ status: 'disabled', disabledAt: null, purgeable: true }),
    );
    // No record of when it was disabled: the plain status, and it can go.
    expect(screen.getByTestId('workspace-detail-status').textContent).toBe('已停用');
    expect(screen.getByTestId('workspace-purge-when').textContent).toBe('可以清除了');
    expect(screen.getByTestId('workspace-purge-section')).toBeTruthy();
    fireEvent.click(screen.getByTestId('workspace-purge'));
    expect(onPurge).toHaveBeenCalledTimes(1);
  });

  it('用量: its own cost and calls, and what the read could not say', async () => {
    const own = {
      kind: 'workspace',
      workspaceId: 'ws-2',
      costUsd: 1.5,
      calls: 1200,
      unpricedCalls: 0,
      memoryCalls: 0,
      memoryCostUsd: 0,
    };
    const shown = async (answer: () => unknown, text: string) => {
      const { unmount } = renderPanel(
        scriptedHttp({
          list_users: () => ({ items: [] }),
          platform_llm_usage_daily: answer,
        }),
        workspace(),
      );
      await waitFor(() =>
        expect(screen.getByTestId('workspace-detail-usage').textContent).toBe(text),
      );
      unmount();
    };
    await shown(() => ({ groups: [own] }), '$1.50 · 1,200 次调用');
    await shown(
      () => ({ groups: [{ ...own, unpricedCalls: 3 }] }),
      '$1.50 · 1,200 次调用（3 次没有价格，没算进去）',
    );
    await shown(() => ({ groups: [] }), '没有模型调用');
    // The read names 20 workspaces and adds the rest up: one of the rest is not $0.
    await shown(
      () => ({
        groups: [
          { ...own, workspaceId: 'ws-1' },
          { ...own, kind: 'others' },
        ],
      }),
      '不在花费最多的 20 个工作区里',
    );
    await shown(() => Promise.reject(new HttpError('capability_error', 'down')), '没读到');
  });

  it('the config switch renders only when the page hands one in', () => {
    const http = scriptedHttp({ list_users: () => ({ items: [] }) });
    const onOpenWorkspaceConfig = vi.fn();
    renderPanel(http, workspace(), { onOpenWorkspaceConfig });
    fireEvent.click(screen.getByTestId('open-workspace-config'));
    expect(onOpenWorkspaceConfig).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('workspace-no-membership')).toBeNull();
  });

  it('WorkspaceLifecycle: expiry for an ephemeral workspace, expired past it', () => {
    const { unmount } = render(
      <WorkspaceLifecycle
        workspace={workspace({
          purpose: 'ephemeral',
          expiresAt: new Date(Date.now() + 2 * DAY_MS).toISOString(),
        })}
      />,
    );
    expect(screen.getByTestId('workspace-expires').textContent).toContain('到期');
    expect(screen.getByTestId('workspace-expires').hasAttribute('data-expired')).toBe(false);
    unmount();
    render(
      <WorkspaceLifecycle
        workspace={workspace({
          purpose: 'ephemeral',
          expiresAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
        })}
      />,
    );
    expect(screen.getByTestId('workspace-expires').textContent).toContain('已到期');
    expect(screen.getByTestId('workspace-expires').getAttribute('data-expired')).toBe('true');
  });
});
