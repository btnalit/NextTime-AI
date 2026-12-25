// @vitest-environment jsdom
import type { ChatWire } from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { TopBarSlotsProvider } from '../shell/top-bar-slots.js';
import { ChatHeader } from './ChatHeader.js';

afterEach(cleanup);

/**
 * ChatHeader.test.tsx (S8 W1-A3, audit C3; one row since batch 13c): the row and its menu — `ChatPage.test.tsx`'s "ChatPage header" suite already exercises rename/archive/
 * restore end to end through the full page; this file isolates `ChatHeader` itself (no WS
 * subscription, no streaming state) to check the layout split and that the overflow menu's items
 * call the same handlers `ChatLifecycleActions` used to (`setRenaming`, `setArchiveTarget`,
 * `useRestoreChat`'s `restore`), not new ones.
 */

function chatRow(overrides: Partial<ChatWire> = {}): ChatWire {
  return {
    id: 'chat-1',
    ownerPrincipalId: 'p-1',
    title: 'Ops chat',
    visibility: 'private',
    createdAt: '2026-09-01T00:00:00.000Z',
    archivedAt: null,
    lastActivityAt: '2026-09-01T00:00:00.000Z',
    hasRunningTurn: false,
    hasQueuedTurn: false,
    agentKind: 'entry',
    ...overrides,
  };
}

function fakeCaller(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>> = {},
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (handler) return handler(params);
      throw new Error(`unscripted capability ${name}`);
    }) as CapabilityCaller['call'],
  };
}

/** `fireEvent.click` alone leaves a Radix `DropdownMenu` closed under jsdom — the trigger opens
 *  on `onPointerDown` (`kit/dropdown-menu`'s own doc comment / `dropdown-menu.test.tsx`). */
function openOverflowMenu(): void {
  fireEvent.pointerDown(screen.getByTestId('chat-header-menu'), { button: 0 });
}

function renderHeader(props: Partial<Parameters<typeof ChatHeader>[0]> = {}) {
  const client = props.client ?? fakeCaller();
  const http = props.http ?? fakeCaller();
  return {
    client,
    http,
    ...render(
      <PermissionsProvider>
        <ChatHeader
          client={client}
          http={http}
          chat={chatRow()}
          lookupFailed={false}
          turnStatus="idle"
          chatId="chat-1"
          onChatChanged={vi.fn()}
          fileCount={0}
          onOpenFiles={vi.fn()}
          {...props}
        />
      </PermissionsProvider>,
    ),
  };
}

describe('ChatHeader', () => {
  it('is one row: the title and what the chat is doing, then 附件 and the menu', () => {
    const onOpenFiles = vi.fn();
    renderHeader({ turnStatus: 'running', fileCount: 3, onOpenFiles });
    const main = document.querySelector('.chat-header-main');
    const side = document.querySelector('.chat-header-side');
    expect(main?.contains(screen.getByTestId('chat-title'))).toBe(true);
    expect(main?.contains(screen.getByText('正在回复'))).toBe(true);
    expect(side?.contains(screen.getByTestId('chat-header-menu'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '附件 3' }));
    expect(onOpenFiles).toHaveBeenCalledOnce();
  });

  it('says nothing beside the title while nothing runs, and offers no way back unasked', () => {
    renderHeader();
    expect(screen.getByTestId('chat-header-status').textContent).toBe('');
    expect(screen.queryByTestId('chat-files-open')).toBeNull();
    expect(screen.queryByRole('button', { name: '返回对话列表' })).toBeNull();
  });

  it('a press on the title renames, and the focus comes back to it', async () => {
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'Ops chat' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Ops chat' })),
    );
  });

  it('copies the chat id from the menu', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    renderHeader();
    openOverflowMenu();
    fireEvent.click(await screen.findByTestId('chat-header-copy-id'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('chat-1'));
    vi.unstubAllGlobals();
  });

  it('stands in the top bar where there is one; the rename form gets a row of its own', () => {
    const title = document.body.appendChild(document.createElement('div'));
    const end = document.body.appendChild(document.createElement('div'));
    render(
      <PermissionsProvider>
        <TopBarSlotsProvider value={{ title, end }}>
          <ChatHeader
            client={fakeCaller()}
            http={fakeCaller()}
            chatId="chat-1"
            chat={chatRow()}
            lookupFailed={false}
            turnStatus="running"
            onBack={vi.fn()}
            onChatChanged={vi.fn()}
            fileCount={0}
            onOpenFiles={vi.fn()}
          />
        </TopBarSlotsProvider>
      </PermissionsProvider>,
    );
    expect(document.querySelector('.chat-header')).toBeNull();
    expect(title.contains(screen.getByTestId('chat-title'))).toBe(true);
    expect(title.contains(screen.getByRole('button', { name: '返回对话列表' }))).toBe(true);
    expect(end.contains(screen.getByTestId('chat-header-menu'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Ops chat' }));
    expect(document.querySelector('.chat-header')).toBeTruthy();
    title.remove();
    end.remove();
  });

  it('overflow menu closed by default; opening it offers 改名/归档', async () => {
    renderHeader();
    expect(screen.queryByTestId('chat-header-rename')).toBeNull();
    expect(screen.queryByTestId('chat-header-archive')).toBeNull();
    openOverflowMenu();
    expect(await screen.findByTestId('chat-header-rename')).toBeTruthy();
    expect(screen.getByTestId('chat-header-archive')).toBeTruthy();
    expect(screen.queryByTestId('chat-header-restore')).toBeNull();
  });

  it('改名', async () => {
    renderHeader();
    openOverflowMenu();
    fireEvent.click(await screen.findByTestId('chat-header-rename'));
    expect(screen.getByTestId('chat-rename-form')).toBeTruthy();
    expect(screen.queryByTestId('chat-title')).toBeNull();
  });

  it('归档', async () => {
    const client = fakeCaller({
      archive_chat: () => chatRow({ archivedAt: '2026-09-04T00:00:00Z' }),
    });
    const onChatChanged = vi.fn();
    renderHeader({ client, onChatChanged });
    openOverflowMenu();
    fireEvent.click(await screen.findByTestId('chat-header-archive'));
    await waitFor(() => expect(client.calls.some((c) => c.name === 'archive_chat')).toBe(true));
    expect(onChatChanged).toHaveBeenCalledWith(
      expect.objectContaining({ archivedAt: '2026-09-04T00:00:00Z' }),
    );
  });

  it('an archived chat offers 恢复', async () => {
    const archived = chatRow({ archivedAt: '2026-09-04T00:00:00Z' });
    const client = fakeCaller({ unarchive_chat: () => chatRow({ archivedAt: null }) });
    const onChatChanged = vi.fn();
    renderHeader({ client, chat: archived, onChatChanged });
    openOverflowMenu();
    const restoreItem = await screen.findByTestId('chat-header-restore');
    expect(screen.queryByTestId('chat-header-rename')).toBeNull();
    expect(screen.queryByTestId('chat-header-archive')).toBeNull();
    expect(restoreItem.getAttribute('data-disabled')).toBeNull();

    fireEvent.click(restoreItem);
    await waitFor(() =>
      expect(client.calls).toContainEqual({ name: 'unarchive_chat', params: { chatId: 'chat-1' } }),
    );
    expect(onChatChanged).toHaveBeenCalledWith(expect.objectContaining({ archivedAt: null }));
  });

  it('no overflow menu at all while the chat row is still being looked up (chat === null)', () => {
    renderHeader({ chat: null, lookupFailed: false });
    expect(screen.queryByTestId('chat-header-menu')).toBeNull();
  });
});

describe('ChatHeader — an admin agent chat (S11 AA4c-3)', () => {
  afterEach(() => {
    window.location.hash = '';
  });

  it('says it is the admin agent, not the entry agent', () => {
    renderHeader({ chat: chatRow({ agentKind: 'admin_agent' }) });
    expect(screen.getByTestId('chat-header-admin-agent').textContent).toBe('管理员智能体');
  });

  it('links to where its targets are chosen, which every admin agent chat there shares', async () => {
    renderHeader({ chat: chatRow({ agentKind: 'admin_agent' }) });
    openOverflowMenu();
    fireEvent.click(await screen.findByTestId('chat-header-admin-targets'));
    expect(window.location.hash).toBe('#/platform/admin-agent');
  });

  it('S11 AA4e: in a known trial workspace, lands on its card with 选择目标工作区 open', async () => {
    const http = fakeCaller({
      get_workspace: () => ({
        id: 'ws-trial',
        name: 'Trial',
        caller: { id: 'p-1', kind: 'human', role: 'owner', displayName: 'Admin' },
      }),
    });
    renderHeader({ chat: chatRow({ agentKind: 'admin_agent' }), http });
    await waitFor(() => expect(http.calls.map((c) => c.name)).toContain('get_workspace'));
    await act(async () => {});
    openOverflowMenu();
    fireEvent.click(await screen.findByTestId('chat-header-admin-targets'));
    expect(window.location.hash).toBe('#/platform/admin-agent/ws-trial/targets');
  });

  it('an entry agent chat has no targets item', async () => {
    renderHeader();
    expect(screen.queryByTestId('chat-header-admin-agent')).toBeNull();
    openOverflowMenu();
    await screen.findByTestId('chat-header-rename');
    expect(screen.queryByTestId('chat-header-admin-targets')).toBeNull();
  });
});
