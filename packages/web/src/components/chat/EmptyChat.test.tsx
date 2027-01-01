// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type ShellActions, ShellActionsProvider } from '../shell/shell-actions.js';
import { EmptyChat, type EmptyChatProps } from './EmptyChat.js';

afterEach(cleanup);

function httpAs(role: string): CapabilityCaller {
  return {
    call: vi.fn(async (name: string) => {
      if (name !== 'get_workspace') throw new Error(`unscripted capability ${name}`);
      return {
        id: 'ws-1',
        name: 'Ops',
        caller: { id: 'p-1', kind: 'human', role, displayName: 'Someone' },
      };
    }) as CapabilityCaller['call'],
  };
}

function shell(overrides: Partial<ShellActions> = {}): ShellActions {
  return {
    openPalette: vi.fn(),
    openShortcuts: vi.fn(),
    newChat: vi.fn(),
    creatingChat: false,
    canSwitchWorkspace: true,
    switchWorkspace: null,
    workspaces: [],
    singleKeys: false,
    ...overrides,
  };
}

function renderEmpty(props: Partial<EmptyChatProps> = {}, actions: ShellActions = shell()) {
  return render(
    <PermissionsProvider>
      <ShellActionsProvider value={actions}>
        <EmptyChat http={httpAs('owner')} agentKind="entry" onWrite={vi.fn()} {...props} />
      </ShellActionsProvider>
    </PermissionsProvider>,
  );
}

describe('EmptyChat', () => {
  it('writes an opening into the box, and leads to the approvals instead of asking the agent', async () => {
    const onWrite = vi.fn();
    renderEmpty({ onWrite });
    fireEvent.click(screen.getByRole('button', { name: /看看现在接入了哪些系统/ }));
    expect(onWrite).toHaveBeenCalledWith('看看现在接入了哪些系统，各自能做什么？');
    fireEvent.click(await screen.findByRole('button', { name: /把一件事拆成目标/ }));
    expect(onWrite).toHaveBeenLastCalledWith('帮我把这件事拆成目标：');
    const approvals = screen.getByRole('link', { name: /有哪些事在等我批/ });
    expect(approvals.getAttribute('href')).toMatch(/^#\//);
    expect(onWrite).toHaveBeenCalledTimes(2);
  });

  it('offers a reader only what their role can see through', async () => {
    const http = httpAs('auditor');
    renderEmpty({ http });
    await waitFor(() => expect(http.call).toHaveBeenCalled());
    await screen.findByRole('button', { name: /看看现在接入了哪些系统/ });
    expect(screen.queryByText('把一件事拆成目标')).toBeNull();
    expect(screen.queryByText('有哪些事在等我批')).toBeNull();
  });

  it('asks and offers nothing where nothing can be sent', () => {
    renderEmpty({ onWrite: undefined });
    expect(screen.getByTestId('chat-empty').textContent).toBe('这个对话里没有消息。');
    cleanup();
    renderEmpty({ onWrite: undefined, agentKind: 'admin_agent' });
    expect(screen.getByTestId('chat-empty').textContent).toBe('这个对话里没有消息。');
  });

  it('legacy 1184: an admin agent says what it cannot do, and leads to where it can be asked for', () => {
    const actions = shell();
    renderEmpty({ agentKind: 'admin_agent' }, actions);
    expect(screen.getByRole('button', { name: /接入一个新系统/ })).toBeTruthy();
    expect(screen.queryByText('把一件事拆成目标')).toBeNull();
    const elsewhere = screen.getByTestId('chat-admin-agent-elsewhere');
    expect(elsewhere.textContent).toContain('不能提目标，不能建定时任务');
    fireEvent.click(within(elsewhere).getByRole('button', { name: '去别的工作区' }));
    expect(actions.openPalette).toHaveBeenCalledWith('workspaces');
    fireEvent.click(within(elsewhere).getByRole('button', { name: '在这个工作区开新对话' }));
    expect(actions.newChat).toHaveBeenCalledOnce();
  });

  it('legacy 1184: no way to another workspace where there is none', () => {
    renderEmpty({ agentKind: 'admin_agent' }, shell({ canSwitchWorkspace: false, newChat: null }));
    const elsewhere = screen.getByTestId('chat-admin-agent-elsewhere');
    expect(within(elsewhere).queryByRole('button')).toBeNull();
  });
});
