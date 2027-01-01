// @vitest-environment jsdom
import {
  ATTACHMENT_CATEGORY_VALUES,
  ATTACHMENT_LIMITS_DEFAULT,
  type AttachmentLimitsWire,
  type AttachmentReadWire,
  type AttachmentUploadResultWire,
  type AttachmentWire,
  AttachmentWireSchema,
  type ChatWire,
  type UsedAttachmentWire,
} from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { AttachmentTransport } from '../../lib/attachments.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import {
  type ChatAttachmentPush,
  type ChatMessage,
  type ChatSubscriptionHandlers,
  RpcError,
  type WsClient,
} from '../../lib/ws-client.js';
import { ChatPage } from '../ChatPage.js';
import { tipOf } from '../kit/info-tip.test-helpers.js';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

/**
 * components/chat — the chat's files in the page (C-005): the message box takes files (picked,
 * checked by the page, uploaded, then checked by the platform), a message carries the ready ones,
 * the files sit under the message that carried them, the line under a Turn names the ones its agent
 * read, and the 附件 sheet lists the chat's files with 移除. The socket and the HTTP calls are
 * scripted; the platform's push that a file became ready is played in by hand.
 */

const ME = 'p-me';
const OTHER = 'p-other';
const NOW = '2026-12-05T00:00:00.000Z';
const SUMMARY = {
  chars: 12,
  lines: 1,
  pages: null,
  sheets: null,
  rows: null,
  width: null,
  height: null,
  ocr: false,
};

/** An attachment, checked against the wire's own invariants so a fixture cannot be one the kernel
 *  would never send. */
function attachment(overrides: Partial<AttachmentWire> = {}): AttachmentWire {
  return AttachmentWireSchema.parse({
    id: 'att-1',
    chatId: 'chat-1',
    messageId: null,
    uploadedBy: ME,
    filename: 'notes.txt',
    category: 'text',
    mediaType: 'text/plain; charset=utf-8',
    sizeBytes: 12,
    status: 'processing',
    stage: 'screening',
    summary: null,
    error: null,
    createdAt: NOW,
    removedAt: null,
    removedBy: null,
    ...overrides,
  });
}

const ready = (overrides: Partial<AttachmentWire> = {}) =>
  attachment({ status: 'ready', stage: null, summary: SUMMARY, ...overrides });

function limits(text: 'available' | 'turned_off' = 'available'): AttachmentLimitsWire {
  return {
    limits: ATTACHMENT_LIMITS_DEFAULT,
    retentionDaysAfterArchive: 30,
    categories: ATTACHMENT_CATEGORY_VALUES.map((category) =>
      text === 'turned_off'
        ? { category, available: false, unavailableReason: 'turned_off' as const }
        : category === 'text'
          ? { category, available: true, unavailableReason: null }
          : { category, available: false, unavailableReason: 'not_supported_yet' as const },
    ),
    storage: { usedBytes: 0, limitBytes: 2 * 1024 ** 3 },
  };
}

function chatRow(overrides: Partial<ChatWire> = {}): ChatWire {
  return {
    id: 'chat-1',
    ownerPrincipalId: ME,
    title: 'Files chat',
    visibility: 'private',
    createdAt: NOW,
    archivedAt: null,
    lastActivityAt: NOW,
    hasRunningTurn: false,
    hasQueuedTurn: false,
    agentKind: 'entry',
    ...overrides,
  };
}

interface FakeClient {
  readonly client: WsClient;
  readonly deliver: (message: ChatMessage) => void;
  readonly caughtUp: () => void;
  /** Plays a `chat.attachment` push into the page. */
  readonly push: (attachment: AttachmentWire) => void;
}

function fakeClient(row: ChatWire = chatRow()): FakeClient {
  let handlers: ChatSubscriptionHandlers | undefined;
  const pushListeners = new Set<(event: ChatAttachmentPush) => void>();
  const client = {
    call: vi.fn(async (name: string) => {
      if (name === 'list_chats') return { items: [row] };
      throw new Error(`unscripted ws capability ${name}`);
    }),
    subscribeChat: vi.fn(
      async (_chatId: string, _startAfter: number, h: ChatSubscriptionHandlers) => {
        handlers = h;
        return () => undefined;
      },
    ),
    sendChatMessage: vi.fn(async () => ({ messageId: 'm-user', sequence: 1, turnId: 'turn-1' })),
    stopAgent: vi.fn(async () => ({ stopped: true })),
    onActionUpdated: vi.fn(() => () => undefined),
    onActionPending: vi.fn(() => () => undefined),
    onTaskUpdated: vi.fn(() => () => undefined),
    onTriggerUpdated: vi.fn(() => () => undefined),
    onResynced: vi.fn(() => () => undefined),
    onChatAttachment: vi.fn((listener: (event: ChatAttachmentPush) => void) => {
      pushListeners.add(listener);
      return () => pushListeners.delete(listener);
    }),
    getStatus: () => 'connected',
    onStatusChange: () => () => undefined,
  } as unknown as WsClient;
  return {
    client,
    deliver: (message) => handlers?.onMessage(message),
    caughtUp: () => handlers?.onCaughtUp?.(),
    push: (pushed) => {
      for (const listener of pushListeners) listener({ chatId: pushed.chatId, attachment: pushed });
    },
  };
}

interface ScriptedHttp extends CapabilityCaller {
  readonly calls: { readonly name: string; readonly params: unknown }[];
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): ScriptedHttp {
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

/** The reads every test makes: who the reader is, the chat's files, the limits, the Turns. */
function filesHttp(
  options: {
    readonly files?: readonly AttachmentWire[];
    readonly limits?: AttachmentLimitsWire;
    readonly role?: 'member' | 'owner';
    readonly turns?: readonly { id: string; usedAttachments: readonly UsedAttachmentWire[] }[];
    readonly extra?: Record<string, (params: unknown) => unknown | Promise<unknown>>;
  } = {},
): ScriptedHttp {
  return scriptedHttp({
    get_workspace: () => ({ name: 'ws', caller: { id: ME, role: options.role ?? 'member' } }),
    list_chat_attachments: () => ({ items: options.files ?? [], nextCursor: null }),
    get_attachment_limits: () => options.limits ?? limits(),
    list_chat_turns: () => ({
      items: (options.turns ?? []).map((turn) => ({
        id: turn.id,
        chatId: 'chat-1',
        startedBy: ME,
        status: 'completed',
        startedAt: NOW,
        endedAt: NOW,
        procedure: null,
        outcome: null,
        usedAttachments: turn.usedAttachments,
      })),
    }),
    ...options.extra,
  });
}

function fakeTransport(
  upload: AttachmentTransport['uploadAttachment'] = vi.fn(
    async (
      _chatId: string,
      _file: Blob,
      filename: string,
    ): Promise<AttachmentUploadResultWire> => ({
      attachment: attachment({ filename }),
      duplicate: false,
    }),
  ),
): AttachmentTransport {
  return {
    uploadAttachment: upload,
    attachmentContentUrl: (id: string) => `/api/attachments/${id}/content`,
  };
}

function renderChat(client: WsClient, http: CapabilityCaller, transport: AttachmentTransport) {
  return render(
    <PermissionsProvider>
      <ChatPage
        client={client}
        http={http}
        chatId="chat-1"
        attachments={transport}
        onBack={vi.fn()}
        onSelectChat={vi.fn()}
        onOpenApproval={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenGoal={vi.fn()}
      />
    </PermissionsProvider>,
  );
}

async function opened(fake: FakeClient, http: ScriptedHttp): Promise<void> {
  await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
  act(() => fake.caughtUp());
  await waitFor(() =>
    expect(http.calls.some((call) => call.name === 'get_attachment_limits')).toBe(true),
  );
}

const pick = (...files: File[]) =>
  fireEvent.change(screen.getByTestId('composer-file-input'), { target: { files } });

const chips = () => screen.queryAllByTestId('composer-file');
const sendButton = () => screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;

describe('ChatPage files — the message box (C-005)', () => {
  // UX acceptance of #1733: grey, but it still takes the pointer and focus, so the reason shows on
  // hover and is read out with the button; pressing it opens nothing.
  it('with attachments turned off, 附加文件 is grey and says why — to a mouse, a tap and a screen reader', async () => {
    const fake = fakeClient();
    const http = filesHttp({ limits: limits('turned_off') });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    const attach = (await screen.findByTestId('composer-attach')) as HTMLButtonElement;
    await waitFor(() => expect(tipOf(attach)).toBe('平台管理员还没打开对话附件。'));
    expect(attach.disabled).toBe(false);
    expect(attach.getAttribute('aria-disabled')).toBe('true');
    const input = screen.getByTestId('composer-file-input') as HTMLInputElement;
    const opensPicker = vi.spyOn(input, 'click');
    fireEvent.click(attach);
    expect(opensPicker).not.toHaveBeenCalled();
    // Legacy 1143: the click opens the reason, so a touch screen shows it too.
    expect(document.querySelector('[data-info-tip]')?.textContent).toBe(
      '平台管理员还没打开对话附件。',
    );
  });

  it('uploads a picked file, holds the send while it is checked, and sends it with the message once ready', async () => {
    const fake = fakeClient();
    const http = filesHttp();
    const transport = fakeTransport();
    renderChat(fake.client, http, transport);
    await opened(fake, http);
    await waitFor(() =>
      expect((screen.getByTestId('composer-attach') as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.getByTestId('composer-file-input').getAttribute('accept')).toContain('.txt');

    const file = new File(['hello world\n'], 'notes.txt', { type: 'text/plain' });
    pick(file);
    await waitFor(() =>
      expect(transport.uploadAttachment).toHaveBeenCalledWith(
        'chat-1',
        file,
        'notes.txt',
        expect.any(AbortSignal),
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-status').textContent).toBe('检查中'),
    );
    expect(screen.getByTestId('composer-files-hint').textContent).toContain('等文件检查完再发送');
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'summarise this' } });
    expect(sendButton().disabled).toBe(true);
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    expect(fake.client.sendChatMessage).not.toHaveBeenCalled();

    // The platform checked it.
    act(() => fake.push(ready()));
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-status').textContent).toBe('可以发送'),
    );
    expect(screen.queryByTestId('composer-files-hint')).toBeNull();
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() =>
      expect(fake.client.sendChatMessage).toHaveBeenCalledWith(
        'chat-1',
        'summarise this',
        expect.stringMatching(/^[0-9a-f]{32}$/),
        ['att-1'],
      ),
    );
    // Sent: the box is empty again, and the file sits under the message once it is carried.
    await waitFor(() => expect(chips()).toHaveLength(0));
    act(() => {
      fake.deliver({
        id: 'm-user',
        role: 'user',
        text: 'summarise this',
        createdAt: NOW,
        sequence: 1,
        turnId: 'turn-1',
      });
      fake.push(ready({ messageId: 'm-user' }));
    });
    const carried = await screen.findByTestId('message-files');
    const link = within(carried).getByTestId('message-file-download') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/api/attachments/att-1/content');
    expect(link.getAttribute('download')).toBe('notes.txt');
  });

  it('a ready file with no sentence asks for one', async () => {
    const fake = fakeClient();
    const http = filesHttp({ files: [ready()] });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    // A file uploaded before (another tab, a reload) is back in the box.
    await waitFor(() => expect(chips()).toHaveLength(1));
    expect(screen.getByTestId('composer-files-hint').textContent).toContain('写一句话');
  });

  it('another member’s file not sent yet stays out of the box and out of the message', async () => {
    const fake = fakeClient(chatRow({ visibility: 'workspace' }));
    const http = filesHttp({ files: [ready({ id: 'att-other', uploadedBy: OTHER })] });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    await waitFor(() => expect(screen.getByTestId('chat-files-open').textContent).toContain('1'));
    expect(chips()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hello' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() =>
      expect(fake.client.sendChatMessage).toHaveBeenCalledWith(
        'chat-1',
        'hello',
        expect.stringMatching(/^[0-9a-f]{32}$/),
        [],
      ),
    );
  });

  // Review of #1733 (kernel P3): the message's files together are held to `maxBytesPerMessage`, so
  // the page refuses the one that would cross it instead of letting the send be refused.
  it('refuses a file that would take the message’s files over their limit together', async () => {
    const fake = fakeClient();
    const tight = limits();
    const http = filesHttp({
      limits: { ...tight, limits: { ...tight.limits, maxFileBytes: 10, maxBytesPerMessage: 15 } },
    });
    const upload = vi.fn(
      async (
        _chatId: string,
        file: Blob,
        filename: string,
      ): Promise<AttachmentUploadResultWire> => ({
        attachment: attachment({ id: `att-${filename}`, filename, sizeBytes: file.size }),
        duplicate: false,
      }),
    );
    renderChat(fake.client, http, fakeTransport(upload));
    await opened(fake, http);
    await waitFor(() =>
      expect((screen.getByTestId('composer-attach') as HTMLButtonElement).disabled).toBe(false),
    );
    pick(new File(['a'.repeat(8)], 'a.txt'), new File(['b'.repeat(8)], 'b.txt'));
    await waitFor(() => expect(chips()).toHaveLength(2));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('composer-file-why').textContent).toBe(
      '这条消息带的文件合计太大（上限 15 B）。去掉一些再发。',
    );
    // What the box already holds counts: 8 + 7 is at the limit, so it goes.
    await waitFor(() =>
      expect(chips().some((chip) => chip.dataset.status === 'processing')).toBe(true),
    );
    pick(new File(['c'.repeat(7)], 'c.txt'));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    // One more byte crosses it: the box's 8 + 7 are counted, not only the files picked together.
    pick(new File(['d'], 'd.txt'));
    await waitFor(() => expect(chips()).toHaveLength(4));
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it('refuses a kind of file it cannot take before sending a byte', async () => {
    const fake = fakeClient();
    const http = filesHttp();
    const transport = fakeTransport();
    renderChat(fake.client, http, transport);
    await opened(fake, http);
    await waitFor(() =>
      expect((screen.getByTestId('composer-attach') as HTMLButtonElement).disabled).toBe(false),
    );
    pick(new File(['MZ'], 'setup.exe'));
    await waitFor(() => expect(chips()).toHaveLength(1));
    expect(screen.getByTestId('composer-file-status').textContent).toBe('没传上');
    expect(screen.getByTestId('composer-file-why').textContent).toMatch(
      /^这种文件暂不支持。现在能带的是文本文件/,
    );
    expect(transport.uploadAttachment).not.toHaveBeenCalled();
    // Left out, it is gone.
    fireEvent.click(screen.getByTestId('composer-file-leave-out'));
    await waitFor(() => expect(chips()).toHaveLength(0));
  });

  it('a name the kernel refuses as a credential says so on the chip', async () => {
    const fake = fakeClient();
    const http = filesHttp();
    const transport = fakeTransport(
      vi.fn(async () => {
        throw new HttpError('capability_error', 'refused', 'credentials_in_text', {
          field: 'filename',
        });
      }),
    );
    renderChat(fake.client, http, transport);
    await opened(fake, http);
    await waitFor(() =>
      expect((screen.getByTestId('composer-attach') as HTMLButtonElement).disabled).toBe(false),
    );
    pick(new File(['x'], 'password=hunter2.txt', { type: 'text/plain' }));
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-status').textContent).toBe('没传上'),
    );
    expect(screen.getByTestId('composer-file-why').textContent).toContain(
      '文件名里像是有密钥或密码',
    );
  });

  it('不带上 removes a ready file from the chat', async () => {
    const fake = fakeClient();
    const removed = attachment({
      status: 'removed',
      stage: null,
      summary: SUMMARY,
      removedAt: NOW,
      removedBy: ME,
    });
    const http = filesHttp({ files: [ready()], extra: { remove_attachment: () => removed } });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    await waitFor(() => expect(chips()).toHaveLength(1));
    fireEvent.click(screen.getByTestId('composer-file-leave-out'));
    await waitFor(() => expect(chips()).toHaveLength(0));
    expect(http.calls.filter((call) => call.name === 'remove_attachment')).toEqual([
      { name: 'remove_attachment', params: { attachmentId: 'att-1' } },
    ]);
  });

  it('不带上 during the upload cancels it, and nothing is said about it', async () => {
    const fake = fakeClient();
    const http = filesHttp();
    let signal: AbortSignal | undefined;
    const transport = fakeTransport(
      vi.fn(
        (_chatId: string, _file: Blob, _filename: string, given?: AbortSignal) =>
          new Promise<AttachmentUploadResultWire>((_resolve, reject) => {
            signal = given;
            given?.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            );
          }),
      ),
    );
    renderChat(fake.client, http, transport);
    await opened(fake, http);
    await waitFor(() =>
      expect((screen.getByTestId('composer-attach') as HTMLButtonElement).disabled).toBe(false),
    );
    pick(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    await waitFor(() => expect(chips()).toHaveLength(1));
    expect(screen.getByTestId('composer-file-status').textContent).toBe('上传中');
    fireEvent.click(screen.getByTestId('composer-file-leave-out'));
    await waitFor(() => expect(chips()).toHaveLength(0));
    expect(signal?.aborted).toBe(true);
    // The cancel is not a refusal: the box stays empty.
    await act(async () => {
      await Promise.resolve();
    });
    expect(chips()).toHaveLength(0);
  });

  it('the push that a file is being checked can land before its upload’s answer: the file shows once', async () => {
    const fake = fakeClient();
    const http = filesHttp();
    let answer: ((result: AttachmentUploadResultWire) => void) | undefined;
    const transport = fakeTransport(
      vi.fn(
        () =>
          new Promise<AttachmentUploadResultWire>((resolve) => {
            answer = resolve;
          }),
      ),
    );
    renderChat(fake.client, http, transport);
    await opened(fake, http);
    await waitFor(() =>
      expect((screen.getByTestId('composer-attach') as HTMLButtonElement).disabled).toBe(false),
    );
    pick(new File(['hello world\n'], 'notes.txt', { type: 'text/plain' }));
    await waitFor(() => expect(chips()).toHaveLength(1));
    expect(screen.getByTestId('composer-file-status').textContent).toBe('上传中');

    // The platform's push comes first: the upload's card still stands for the file.
    act(() => fake.push(attachment()));
    await act(async () => {
      await Promise.resolve();
    });
    expect(chips()).toHaveLength(1);
    expect(screen.getByTestId('composer-file-status').textContent).toBe('上传中');

    // Then the upload's answer: one card, the platform's.
    await act(async () => {
      answer?.({ attachment: attachment(), duplicate: false });
    });
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-status').textContent).toBe('检查中'),
    );
    expect(chips()).toHaveLength(1);
    act(() => fake.push(ready()));
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-status').textContent).toBe('可以发送'),
    );
    expect(chips()).toHaveLength(1);
  });

  it('不带上 on a file still being checked hides it at once, and removes it once it is ready', async () => {
    const fake = fakeClient();
    const removed = attachment({
      status: 'removed',
      stage: null,
      summary: SUMMARY,
      removedAt: NOW,
      removedBy: ME,
    });
    const http = filesHttp({ files: [attachment()], extra: { remove_attachment: () => removed } });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    await waitFor(() => expect(chips()).toHaveLength(1));
    fireEvent.click(screen.getByTestId('composer-file-leave-out'));
    await waitFor(() => expect(chips()).toHaveLength(0));
    // It cannot be removed while it is checked (409): nothing is asked yet.
    expect(http.calls.some((call) => call.name === 'remove_attachment')).toBe(false);
    act(() => fake.push(ready()));
    await waitFor(() =>
      expect(http.calls.filter((call) => call.name === 'remove_attachment')).toEqual([
        { name: 'remove_attachment', params: { attachmentId: 'att-1' } },
      ]),
    );
    expect(chips()).toHaveLength(0);
  });

  it('a send refused because a file is not ready says so in the attachment words', async () => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(-32011, 'attachment_not_ready: attachment att-1 is processing'),
    );
    const http = filesHttp({ files: [ready()] });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    await waitFor(() => expect(chips()).toHaveLength(1));
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'read it' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() => expect(fake.client.sendChatMessage).toHaveBeenCalled());
    expect(await screen.findByText(/有文件还没就绪/)).toBeTruthy();
  });
});

describe('ChatPage files — in the conversation (C-005)', () => {
  const userMessage: ChatMessage = {
    id: 'm1',
    role: 'user',
    text: 'compare these',
    createdAt: NOW,
    sequence: 1,
    turnId: 'turn-1',
  };

  it('under a message: its uploader downloads; a removed one keeps its place; someone else sees the name only', async () => {
    const fake = fakeClient(chatRow({ visibility: 'workspace' }));
    const http = filesHttp({
      files: [
        ready({ id: 'att-1', messageId: 'm1', filename: 'mine.txt' }),
        ready({ id: 'att-2', messageId: 'm1', filename: 'theirs.txt', uploadedBy: OTHER }),
        attachment({
          id: 'att-3',
          messageId: 'm1',
          filename: 'gone.txt',
          status: 'removed',
          stage: null,
          summary: SUMMARY,
          removedAt: NOW,
          removedBy: ME,
        }),
      ],
    });
    renderChat(fake.client, http, fakeTransport());
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(userMessage);
      fake.caughtUp();
    });
    const files = await screen.findAllByTestId('message-file');
    expect(files).toHaveLength(3);
    const [mine, theirs, gone] = files as [HTMLElement, HTMLElement, HTMLElement];
    expect(within(mine).getByTestId('message-file-download').textContent).toBe('mine.txt');
    expect(within(theirs).queryByTestId('message-file-download')).toBeNull();
    expect(theirs.textContent).toContain('theirs.txt');
    expect(gone.textContent).toContain('已移除的文件');
    expect(gone.textContent).not.toContain('gone.txt');
  });

  // Credentials review of #1733: a download is a plain navigation, which carries no API key — so
  // signed in with one, the uploader's own file is its name, saying how to download it.
  it('signed in with an API key, the uploader’s own file has no link and says how to download it', async () => {
    const fake = fakeClient();
    const http = filesHttp({ files: [ready({ messageId: 'm1', filename: 'mine.txt' })] });
    renderChat(fake.client, http, { ...fakeTransport(), attachmentContentUrl: () => null });
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(userMessage);
      fake.caughtUp();
    });
    const file = await screen.findByTestId('message-file');
    expect(within(file).queryByTestId('message-file-download')).toBeNull();
    expect(file.textContent).toContain('mine.txt');
    expect(tipOf(within(file).getByRole('button', { name: '关于「mine.txt」' }))).toMatch(
      /用账号登录控制台才能下载/,
    );
  });

  it('under a Turn: 读取了 names the files its agent read, and which parts', async () => {
    const fake = fakeClient();
    const http = filesHttp({
      turns: [
        {
          id: 'turn-1',
          usedAttachments: [
            { attachmentId: 'att-1', filename: 'notes.txt', locators: [{ kind: 'whole' }] },
            {
              attachmentId: 'att-2',
              filename: 'log.txt',
              locators: [{ kind: 'lines', from: 1, to: 40 }],
            },
          ],
        },
      ],
    });
    renderChat(fake.client, http, fakeTransport());
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(userMessage);
      fake.deliver({ ...userMessage, id: 'm2', role: 'assistant', text: 'done', sequence: 2 });
      fake.caughtUp();
    });
    const line = await screen.findByTestId('turn-read-files');
    expect(line.textContent).toContain('读取了 notes.txt、log.txt（');
  });

  it('附件 opens the chat’s files, and 移除 asks first, then removes', async () => {
    const fake = fakeClient();
    const removed = ready({ messageId: 'm1' });
    const http = filesHttp({
      files: [removed],
      extra: {
        remove_attachment: () =>
          attachment({
            messageId: 'm1',
            status: 'removed',
            stage: null,
            summary: SUMMARY,
            removedAt: NOW,
            removedBy: ME,
          }),
      },
    });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    const open = await screen.findByTestId('chat-files-open');
    expect(open.textContent).toContain('1');
    fireEvent.click(open);
    const sheet = await screen.findByTestId('chat-files-sheet');
    expect(within(sheet).getAllByTestId('chat-file')).toHaveLength(1);
    fireEvent.click(within(sheet).getByTestId('chat-file-remove'));
    const confirm = await screen.findByTestId('chat-file-remove-confirm');
    expect(confirm.textContent).toContain('带过它的消息里会留下「已移除的文件」');
    expect(http.calls.some((call) => call.name === 'remove_attachment')).toBe(false);
    fireEvent.click(within(confirm).getByRole('button', { name: '移除' }));
    await waitFor(() =>
      expect(http.calls.filter((call) => call.name === 'remove_attachment')).toEqual([
        { name: 'remove_attachment', params: { attachmentId: 'att-1' } },
      ]),
    );
    await waitFor(() =>
      expect(
        within(screen.getByTestId('chat-files-sheet')).getByTestId('chat-file').dataset.status,
      ).toBe('removed'),
    );
  });

  it('another member’s file has no 移除 for a member, and has one for a workspace owner', async () => {
    for (const [role, expected] of [
      ['member', 0],
      ['owner', 1],
    ] as const) {
      const fake = fakeClient(chatRow({ visibility: 'workspace' }));
      const http = filesHttp({
        role,
        files: [ready({ messageId: 'm1', uploadedBy: OTHER })],
      });
      renderChat(fake.client, http, fakeTransport());
      await opened(fake, http);
      fireEvent.click(await screen.findByTestId('chat-files-open'));
      const sheet = await screen.findByTestId('chat-files-sheet');
      await waitFor(() =>
        expect(within(sheet).queryAllByTestId('chat-file-remove'), role).toHaveLength(expected),
      );
      cleanup();
    }
  });

  // UX acceptance of #1733: the original of a file being checked, or refused, answers 409 — so its
  // uploader gets no link to it either.
  it('only a ready file has 移除 or a download link: one being checked or refused has neither, even for an owner', async () => {
    const fake = fakeClient();
    const http = filesHttp({
      role: 'owner',
      files: [
        attachment({ id: 'att-checking' }),
        attachment({
          id: 'att-refused',
          status: 'rejected',
          stage: null,
          error: {
            code: 'credential_suspected',
            location: { kind: 'lines', from: 3, to: 3 },
            reason: null,
          },
        }),
      ],
    });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    fireEvent.click(await screen.findByTestId('chat-files-open'));
    const sheet = await screen.findByTestId('chat-files-sheet');
    await waitFor(() => expect(within(sheet).getAllByTestId('chat-file')).toHaveLength(2));
    expect(within(sheet).queryAllByTestId('chat-file-remove')).toHaveLength(0);
    expect(within(sheet).queryAllByTestId('message-file-download')).toHaveLength(0);
  });

  // UX acceptance of #1733 (P1): at a phone's width the sheet fills the screen, with no overlay to
  // tap and no Esc — it closes from its own button.
  it('附件 closes from its own 关闭', async () => {
    const fake = fakeClient();
    const http = filesHttp({ files: [ready({ messageId: 'm1' })] });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    fireEvent.click(await screen.findByTestId('chat-files-open'));
    const sheet = await screen.findByTestId('chat-files-sheet');
    fireEvent.click(within(sheet).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByTestId('chat-files-sheet')).toBeNull());
  });

  it('without a way to upload, the page reads no files and offers none', async () => {
    const fake = fakeClient();
    const http = filesHttp();
    render(
      <PermissionsProvider>
        <ChatPage
          client={fake.client}
          http={http}
          chatId="chat-1"
          onBack={vi.fn()}
          onSelectChat={vi.fn()}
          onOpenApproval={vi.fn()}
          onOpenTask={vi.fn()}
          onOpenGoal={vi.fn()}
        />
      </PermissionsProvider>,
    );
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'get_workspace')).toBe(true),
    );
    expect(screen.queryByTestId('composer-attach')).toBeNull();
    expect(
      http.calls.filter(
        (call) => call.name === 'list_chat_attachments' || call.name === 'get_attachment_limits',
      ),
    ).toEqual([]);
  });
});

describe('ChatPage files — images (C-005 AT3)', () => {
  const IMAGE_SUMMARY = { ...SUMMARY, chars: null, lines: null, width: 640, height: 480 };
  const image = (overrides: Partial<AttachmentWire> = {}) =>
    ready({
      id: 'img-1',
      filename: 'rack.png',
      category: 'image',
      mediaType: 'image/png',
      sizeBytes: 2048,
      summary: IMAGE_SUMMARY,
      ...overrides,
    });
  const userMessage: ChatMessage = {
    id: 'm1',
    role: 'user',
    text: 'what is in this rack',
    createdAt: NOW,
    sequence: 1,
    turnId: 'turn-1',
  };

  it('a ready image is drawn in the box from its download, small, in place of the clip; one being checked is not', async () => {
    const fake = fakeClient();
    const http = filesHttp({
      files: [
        image(),
        image({ id: 'img-2', status: 'processing', stage: 'parsing', summary: null }),
      ],
    });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    await waitFor(() => expect(chips()).toHaveLength(2));
    const [shown, checking] = chips() as [HTMLElement, HTMLElement];
    const thumb = within(shown).getByTestId('attachment-thumb') as HTMLImageElement;
    expect(thumb.getAttribute('src')).toBe('/api/attachments/img-1/content');
    // Named for what it is and which file: "图片：<file name>".
    expect(thumb.alt.startsWith('图片：')).toBe(true);
    expect(thumb.alt.endsWith('rack.png')).toBe(true);
    // 640 × 480 fitted into 48 × 48, keeping its shape.
    expect([thumb.width, thumb.height]).toEqual([48, 36]);
    expect(within(checking).queryByTestId('attachment-thumb')).toBeNull();
    // A picture that does not load is not drawn; its name still says which file it is.
    fireEvent.error(thumb);
    expect(within(shown).queryByTestId('attachment-thumb')).toBeNull();
    expect(shown.textContent).toContain('rack.png');
  });

  it('under a message: the uploader’s image is drawn above its name with its width × height; someone else’s image, and the uploader’s own text file, show the name only', async () => {
    const fake = fakeClient(chatRow({ visibility: 'workspace' }));
    const http = filesHttp({
      files: [
        image({ messageId: 'm1' }),
        image({ id: 'img-2', messageId: 'm1', filename: 'theirs.png', uploadedBy: OTHER }),
        // Review of #1738 (credentials, a surviving mutant): the uploader's own ready text file
        // downloads, but is not drawn as a picture.
        ready({ id: 'txt-1', messageId: 'm1', filename: 'notes.txt' }),
      ],
    });
    renderChat(fake.client, http, fakeTransport());
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(userMessage);
      fake.caughtUp();
    });
    const files = await screen.findAllByTestId('message-file');
    expect(files).toHaveLength(3);
    const [mine, theirs, text] = files as [HTMLElement, HTMLElement, HTMLElement];
    expect(within(text).getByTestId('message-file-download').textContent).toBe('notes.txt');
    expect(text.dataset.kind).toBeUndefined();
    expect(within(text).queryByTestId('attachment-thumb')).toBeNull();
    expect(mine.dataset.kind).toBe('image');
    const thumb = within(mine).getByTestId('attachment-thumb') as HTMLImageElement;
    expect(thumb.getAttribute('src')).toBe('/api/attachments/img-1/content');
    expect([thumb.width, thumb.height]).toEqual([200, 150]);
    // The picture is not a second link: the name is the download.
    expect(thumb.closest('a')).toBeNull();
    expect(within(mine).getByTestId('message-file-download').textContent).toBe('rack.png');
    expect(mine.textContent).toContain('2.0 KB · 640×480');
    expect(theirs.dataset.kind).toBeUndefined();
    expect(within(theirs).queryByTestId('attachment-thumb')).toBeNull();
    expect(theirs.textContent).toContain('640×480');
  });

  it('signed in with an API key, no image is drawn', async () => {
    const fake = fakeClient();
    const http = filesHttp({ files: [image({ messageId: 'm1' }), image({ id: 'img-2' })] });
    renderChat(fake.client, http, { ...fakeTransport(), attachmentContentUrl: () => null });
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(userMessage);
      fake.caughtUp();
    });
    await screen.findByTestId('message-file');
    await waitFor(() => expect(chips()).toHaveLength(1));
    expect(screen.queryAllByTestId('attachment-thumb')).toHaveLength(0);
  });

  it('switching to a model that cannot see images reads the limits again: a picked image is refused before a byte', async () => {
    const OK = { status: 'ok', testedAt: null } as const;
    let model = 'fake/sees';
    const profile = () => ({
      principalId: ME,
      model,
      excludedSkills: [],
      excludedGatekeepers: [],
      excludedWorkerDefinitions: [],
      promptAddendum: null,
      autoApproveLow: null,
      updatedAt: null,
      updatedBy: null,
      effective: {
        model,
        enabledSkills: [],
        enabledGatekeepers: [],
        enabledWorkerDefinitions: [],
        promptAddendum: '',
        autoApproveLow: false,
      },
    });
    // The kernel answers for the model the next Turn runs (`model_no_vision`).
    const limitsFor = (): AttachmentLimitsWire => {
      const base = limits();
      return {
        ...base,
        categories: base.categories.map((entry) =>
          entry.category !== 'image'
            ? entry
            : model === 'fake/sees'
              ? { category: 'image', available: true, unavailableReason: null }
              : { category: 'image', available: false, unavailableReason: 'model_no_vision' },
        ),
      };
    };
    const fake = fakeClient();
    const http = filesHttp({
      extra: {
        get_attachment_limits: limitsFor,
        get_agent_profile: profile,
        get_agent_policy: () => ({
          workspaceId: 'ws',
          allowedModels: [],
          defaultModel: 'fake/sees',
          memberCanEditProfile: true,
          maxPromptAddendumChars: 2000,
          allowedSkills: [],
          allowedGatekeepers: [],
          allowMemberAutoApproveLow: false,
          updatedAt: null,
          updatedBy: null,
        }),
        list_models: () => ({
          items: [
            { id: 'fake/sees', provider: 'fake', model: 'sees', vision: true, health: OK },
            { id: 'fake/text', provider: 'fake', model: 'text', vision: false, health: OK },
          ],
        }),
        set_agent_profile: (params) => {
          model = (params as { model: string }).model;
          return profile();
        },
      },
    });
    const transport = fakeTransport();
    renderChat(fake.client, http, transport);
    await opened(fake, http);
    const select = (await screen.findByTestId('chat-model-select')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3));
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'get_attachment_limits')).toBe(true),
    );
    fireEvent.change(select, { target: { value: 'fake/text' } });
    const switched = () => http.calls.findIndex((call) => call.name === 'set_agent_profile');
    await waitFor(() => expect(switched()).toBeGreaterThan(-1));
    await waitFor(() =>
      expect(
        http.calls.slice(switched()).some((call) => call.name === 'get_attachment_limits'),
      ).toBe(true),
    );
    await waitFor(() =>
      expect((screen.getByTestId('composer-attach') as HTMLButtonElement).disabled).toBe(false),
    );
    pick(new File(['png'], 'rack.png', { type: 'image/png' }));
    await waitFor(() => expect(chips()).toHaveLength(1));
    expect(screen.getByTestId('composer-file-status').textContent).toBe('没传上');
    const why = screen.getByTestId('composer-file-why').textContent;
    expect(why).toContain('入口智能体现在用的模型看不了图片。');
    // Review of #1738 (UX P2): it says what to do next.
    expect(why).toContain('在对话上方的模型选择里换一个标了「能看图」的模型再传');
    expect(why).toContain('需要工作区所有者在「模型与配额」里放开一个');
    expect(transport.uploadAttachment).not.toHaveBeenCalled();
  });
});

describe('ChatPage files — documents, tables and PDFs (C-005 AT4d)', () => {
  const userMessage: ChatMessage = {
    id: 'm1',
    role: 'user',
    text: 'summarize these',
    createdAt: NOW,
    sequence: 1,
    turnId: 'turn-1',
  };
  const pdf = (overrides: Partial<AttachmentWire> = {}) =>
    ready({
      id: 'pdf-1',
      filename: 'report.pdf',
      category: 'pdf',
      mediaType: 'application/pdf',
      sizeBytes: 4096,
      summary: { ...SUMMARY, chars: 3000, lines: 80, pages: 12 },
      ...overrides,
    });
  const book = (overrides: Partial<AttachmentWire> = {}) =>
    ready({
      id: 'xlsx-1',
      filename: 'budget.xlsx',
      category: 'table',
      mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 8192,
      summary: { ...SUMMARY, chars: 900, lines: 240, sheets: 3, rows: 240 },
      ...overrides,
    });
  /** The limits with documents, tables and PDFs as `parsed` says, text and images available. */
  function documentLimits(parsed: 'available' | 'turned_off' | 'not_supported_yet') {
    const base = limits();
    return {
      ...base,
      categories: base.categories.map((entry) =>
        entry.category === 'text' || entry.category === 'image'
          ? { category: entry.category, available: true, unavailableReason: null }
          : parsed === 'available'
            ? { category: entry.category, available: true, unavailableReason: null }
            : { category: entry.category, available: false, unavailableReason: parsed },
      ),
    } satisfies AttachmentLimitsWire;
  }

  it('under a message and in 附件: a PDF says its pages, a scan that it has no text to read, a table its worksheets and rows', async () => {
    const fake = fakeClient();
    const http = filesHttp({
      files: [
        pdf({ messageId: 'm1' }),
        pdf({
          id: 'pdf-2',
          messageId: 'm1',
          filename: 'scan.pdf',
          summary: { ...SUMMARY, chars: 0, lines: 0, pages: 3 },
        }),
        book({ messageId: 'm1' }),
      ],
    });
    renderChat(fake.client, http, fakeTransport());
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(userMessage);
      fake.caughtUp();
    });
    const files = await screen.findAllByTestId('message-file');
    const [report, scan, budget] = files as [HTMLElement, HTMLElement, HTMLElement];
    expect(report.textContent).toContain('4.0 KB · 12 页');
    expect(scan.textContent).toContain('3 页，没有能读的文字（扫描件还不读）');
    expect(budget.textContent).toContain('8.0 KB · 3 个工作表，共 240 行');
    fireEvent.click(await screen.findByTestId('chat-files-open'));
    const sheet = await screen.findByTestId('chat-files-sheet');
    const rows = within(sheet).getAllByTestId('chat-file');
    // Newest first: the table, the scan, the report.
    expect(rows[0]?.textContent).toContain('3 个工作表，共 240 行');
    expect(rows[2]?.textContent).toContain('12 页');
  });

  it('in the box: a ready PDF says its pages; one that could not be read says why and what to do; a refused table names the worksheet by its place', async () => {
    const fake = fakeClient();
    const http = filesHttp({
      limits: documentLimits('available'),
      files: [
        pdf(),
        pdf({
          id: 'pdf-2',
          filename: 'huge.pdf',
          status: 'failed',
          summary: null,
          error: { code: 'parse_failed', location: null, reason: 'over_limit' },
        }),
        book({
          status: 'rejected',
          summary: null,
          error: {
            code: 'credential_suspected',
            location: { kind: 'rows', sheet: '#2', from: 4, to: 4 },
            reason: null,
          },
        }),
      ],
    });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    // A refused or failed file the page did not upload this time stays out of the box; the sheet
    // lists every one.
    fireEvent.click(await screen.findByTestId('chat-files-open'));
    const sheet = await screen.findByTestId('chat-files-sheet');
    const [table, huge, report] = within(sheet).getAllByTestId('chat-file') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(report.textContent).toContain('12 页');
    expect(huge.textContent).toContain('打不开');
    expect(huge.textContent).toContain('文件比平台能读的多（页数、工作表或文字）。拆成几份再传。');
    expect(table.textContent).toContain('（第 2 个工作表第 4 行）');
    expect(table.textContent).not.toContain('「#2」');
    // The draft chip of the ready one says its pages too.
    await waitFor(() => expect(chips().length).toBeGreaterThan(0));
    expect(chips()[0]?.textContent).toContain('12 页');
  });

  it('the picker offers .docx, .xlsx and .pdf once they are taken, and not before', async () => {
    const fake = fakeClient();
    const http = filesHttp({ limits: documentLimits('available') });
    renderChat(fake.client, http, fakeTransport());
    await opened(fake, http);
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-input').getAttribute('accept')).toBe(
        '.txt,.md,.log,.json,.csv,.png,.jpg,.jpeg,.webp,.docx,.xlsx,.pdf',
      ),
    );
    cleanup();
    const fake2 = fakeClient();
    const http2 = filesHttp({ limits: documentLimits('turned_off') });
    renderChat(fake2.client, http2, fakeTransport());
    await opened(fake2, http2);
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-input').getAttribute('accept')).toBe(
        '.txt,.md,.log,.json,.csv,.png,.jpg,.jpeg,.webp',
      ),
    );
  });

  it('a document picked while their switch is off is refused before a byte, saying so and what can go', async () => {
    const fake = fakeClient();
    const http = filesHttp({ limits: documentLimits('turned_off') });
    const transport = fakeTransport();
    renderChat(fake.client, http, transport);
    await opened(fake, http);
    await waitFor(() =>
      expect((screen.getByTestId('composer-attach') as HTMLButtonElement).disabled).toBe(false),
    );
    pick(new File(['PK'], 'plan.docx'));
    await waitFor(() => expect(chips()).toHaveLength(1));
    expect(screen.getByTestId('composer-file-why').textContent).toBe(
      '平台管理员还没打开对话里的文档、表格和 PDF。现在能带的是文本文件（.txt、.md、.log、.json、.csv）、图片（.png、.jpg、.jpeg、.webp）。',
    );
    expect(transport.uploadAttachment).not.toHaveBeenCalled();
  });

  // The page's limits can be older than the switch: the kernel's refusal says the same, with what
  // the page's limits say can go.
  it('the kernel’s refusal for a document says the same, with what the page can send', async () => {
    const fake = fakeClient();
    const http = filesHttp({ limits: documentLimits('available') });
    const transport = fakeTransport(
      vi.fn(async () => {
        throw new HttpError('capability_error', 'refused', 'unsupported_type', {
          category: 'pdf',
          reason: 'not_supported_yet',
        });
      }),
    );
    renderChat(fake.client, http, transport);
    await opened(fake, http);
    await waitFor(() =>
      expect((screen.getByTestId('composer-attach') as HTMLButtonElement).disabled).toBe(false),
    );
    pick(new File(['%PDF'], 'report.pdf'));
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-status').textContent).toBe('没传上'),
    );
    expect(screen.getByTestId('composer-file-why').textContent).toBe(
      '这个平台还读不了文档、表格和 PDF。现在能带的是文本文件（.txt、.md、.log、.json、.csv）、图片（.png、.jpg、.jpeg、.webp）、文档（.docx）、表格（.xlsx）、PDF（.pdf）。',
    );
  });

  it('under a Turn: 读取了 names the pages and the worksheet rows its agent read', async () => {
    const fake = fakeClient();
    const http = filesHttp({
      turns: [
        {
          id: 'turn-1',
          usedAttachments: [
            {
              attachmentId: 'pdf-1',
              filename: 'report.pdf',
              locators: [{ kind: 'pages', from: 2, to: 3 }],
            },
            {
              attachmentId: 'xlsx-1',
              filename: 'budget.xlsx',
              locators: [
                { kind: 'rows', sheet: '预算', from: 1, to: 40 },
                { kind: 'rows', sheet: '#3', from: 1, to: 1 },
              ],
            },
          ],
        },
      ],
    });
    renderChat(fake.client, http, fakeTransport());
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(userMessage);
      fake.deliver({ ...userMessage, id: 'm2', role: 'assistant', text: 'done', sequence: 2 });
      fake.caughtUp();
    });
    const line = await screen.findByTestId('turn-read-files');
    expect(line.textContent).toBe(
      '读取了 report.pdf（第 2–3 页）、budget.xlsx（工作表「预算」第 1–40 行、第 3 个工作表第 1 行）',
    );
  });
});

describe('ChatPage files — the text preview (C-005 AT4d)', () => {
  const doc = (overrides: Partial<AttachmentWire> = {}) =>
    ready({
      id: 'doc-1',
      messageId: 'm1',
      filename: 'plan.docx',
      category: 'document',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 4096,
      summary: { ...SUMMARY, chars: 60, lines: 4 },
      ...overrides,
    });
  const read = (
    attachmentId: string,
    part: Pick<AttachmentReadWire, 'locator' | 'text' | 'next'>,
  ): AttachmentReadWire => ({
    attachmentId,
    filename: 'plan.docx',
    category: 'document',
    ...part,
  });

  async function openSheet(fake: FakeClient, http: ScriptedHttp): Promise<HTMLElement> {
    await opened(fake, http);
    fireEvent.click(await screen.findByTestId('chat-files-open'));
    return screen.findByTestId('chat-files-sheet');
  }

  const rowNamed = (sheet: HTMLElement, filename: string): HTMLElement => {
    const row = within(sheet)
      .getAllByTestId('chat-file')
      .find((candidate) => candidate.textContent?.includes(filename));
    if (row === undefined) throw new Error(`no row for ${filename}`);
    return row;
  };

  it('预览 reads the uploader’s own ready file as plain text, a part at a time — never as HTML', async () => {
    const fake = fakeClient(chatRow({ visibility: 'workspace' }));
    const reads: unknown[] = [];
    const http = filesHttp({
      files: [
        doc(),
        ready({ id: 'txt-1', messageId: 'm1', filename: 'notes.txt' }),
        ready({
          id: 'img-1',
          messageId: 'm1',
          filename: 'photo.png',
          category: 'image',
          mediaType: 'image/png',
          summary: { ...SUMMARY, chars: 0, lines: 0, width: 640, height: 480 },
        }),
        ready({ id: 'theirs-1', messageId: 'm1', filename: 'theirs.txt', uploadedBy: OTHER }),
        attachment({ id: 'checking-1', filename: 'checking.txt' }),
      ],
      extra: {
        read_attachment: (params) => {
          reads.push(params);
          const { locator } = params as { locator?: unknown };
          return locator === undefined
            ? read('doc-1', {
                locator: { kind: 'lines', from: 1, to: 2 },
                text: '第一段\n<img src=x onerror="alert(1)">\n',
                next: { kind: 'lines', from: 3, to: 4 },
              })
            : read('doc-1', {
                locator: { kind: 'lines', from: 3, to: 4 },
                text: '第三段\n第四段\n',
                next: null,
              });
        },
      },
    });
    renderChat(fake.client, http, fakeTransport());
    const sheet = await openSheet(fake, http);
    await waitFor(() => expect(within(sheet).getAllByTestId('chat-file')).toHaveLength(5));
    // Only the uploader's own ready text-bearing files: not an image (it has no text yet), not
    // someone else's (only its uploader may read it), not one being checked.
    const previewRows = within(sheet)
      .getAllByRole('button', { name: '预览' })
      .map((button) => button.closest('[data-testid="chat-file"]')?.textContent ?? '');
    expect(previewRows).toHaveLength(2);
    expect(previewRows[0]).toContain('notes.txt');
    expect(previewRows[1]).toContain('plan.docx');
    for (const name of ['photo.png', 'theirs.txt', 'checking.txt']) {
      expect(
        within(rowNamed(sheet, name)).queryByRole('button', { name: '预览' }),
        name,
      ).toBeNull();
    }
    expect(reads).toEqual([]);

    const row = rowNamed(sheet, 'plan.docx');
    const toggle = within(row).getByRole('button', { name: '预览' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    const preview = await within(row).findByRole('region', { name: 'plan.docx 的文字' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('收起');
    await waitFor(() =>
      expect(within(preview).getAllByTestId('attachment-preview-part')).toHaveLength(1),
    );
    expect(reads).toEqual([{ attachmentId: 'doc-1' }]);
    const [first] = within(preview).getAllByTestId('attachment-preview-part') as [HTMLElement];
    expect(first.textContent).toContain('第 1–2 行');
    // Shown as the characters it holds: no element is made of it.
    expect(within(first).getByTestId('attachment-preview-text').textContent).toBe(
      '第一段\n<img src=x onerror="alert(1)">\n',
    );
    expect(preview.querySelector('img')).toBeNull();
    expect(preview.textContent).toContain('智能体读到的就是这些文字');

    // The button names only where the next part begins: a read is capped by characters, so it may
    // stop short of the span it was offered (UX review of #1776).
    fireEvent.click(within(preview).getByRole('button', { name: '从第 3 行读下去' }));
    await waitFor(() =>
      expect(within(preview).getAllByTestId('attachment-preview-part')).toHaveLength(2),
    );
    expect(reads).toEqual([
      { attachmentId: 'doc-1' },
      { attachmentId: 'doc-1', locator: { kind: 'lines', from: 3, to: 4 } },
    ]);
    const second = within(preview).getAllByTestId('attachment-preview-part')[1] as HTMLElement;
    expect(second.textContent).toContain('第三段');
    // The button is gone while it reads; focus lands where the new part begins, not on the sheet.
    expect(document.activeElement?.textContent).toBe('第 3–4 行');
    expect(second.contains(document.activeElement)).toBe(true);
    // The file ends there: nothing more to read on.
    expect(within(preview).queryByRole('button', { name: /读下去/ })).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => expect(within(row).queryByRole('region')).toBeNull());
    expect(toggle.textContent).toBe('预览');
  });

  it('a part with no text says so; a read refused says why', async () => {
    const fake = fakeClient();
    const http = filesHttp({
      files: [
        doc({
          id: 'pdf-1',
          filename: 'scan.pdf',
          category: 'pdf',
          mediaType: 'application/pdf',
          summary: { ...SUMMARY, chars: 0, lines: 0, pages: 1 },
        }),
        doc({ id: 'doc-2', filename: 'gone.docx' }),
      ],
      extra: {
        read_attachment: (params) => {
          const { attachmentId } = params as { attachmentId: string };
          if (attachmentId === 'doc-2') {
            throw new HttpError(
              'capability_error',
              'the attachment was removed',
              'attachment_removed',
            );
          }
          return {
            attachmentId,
            filename: 'scan.pdf',
            category: 'pdf',
            locator: { kind: 'pages', from: 1, to: 1 },
            text: '',
            next: null,
          } satisfies AttachmentReadWire;
        },
      },
    });
    renderChat(fake.client, http, fakeTransport());
    const sheet = await openSheet(fake, http);
    await waitFor(() => expect(within(sheet).getAllByTestId('chat-file')).toHaveLength(2));

    const scan = rowNamed(sheet, 'scan.pdf');
    fireEvent.click(within(scan).getByRole('button', { name: '预览' }));
    const empty = await within(scan).findByTestId('attachment-preview-part');
    expect(empty.textContent).toContain('第 1 页');
    expect(empty.textContent).toContain('这一段没有读出文字');
    expect(within(empty).queryByTestId('attachment-preview-text')).toBeNull();

    const gone = rowNamed(sheet, 'gone.docx');
    fireEvent.click(within(gone).getByRole('button', { name: '预览' }));
    expect((await within(gone).findByRole('alert')).textContent).toBe('这个文件已经移除。');
    expect(within(gone).queryByTestId('attachment-preview-part')).toBeNull();
  });

  it('reading on that is refused puts focus on why', async () => {
    const fake = fakeClient();
    const http = filesHttp({
      files: [doc()],
      extra: {
        read_attachment: (params) => {
          const { locator } = params as { locator?: unknown };
          if (locator !== undefined) {
            throw new HttpError(
              'capability_error',
              'the attachment was removed',
              'attachment_removed',
            );
          }
          return read('doc-1', {
            locator: { kind: 'pages', from: 1, to: 2 },
            text: '第一页\n',
            next: { kind: 'pages', from: 3, to: 9 },
          });
        },
      },
    });
    renderChat(fake.client, http, fakeTransport());
    const sheet = await openSheet(fake, http);
    const row = rowNamed(sheet, 'plan.docx');
    fireEvent.click(within(row).getByRole('button', { name: '预览' }));
    const preview = await within(row).findByRole('region', { name: 'plan.docx 的文字' });
    fireEvent.click(await within(preview).findByRole('button', { name: '从第 3 页读下去' }));
    const why = await within(preview).findByRole('alert');
    expect(why.textContent).toBe('这个文件已经移除。');
    expect(document.activeElement).toBe(why);
  });
});
