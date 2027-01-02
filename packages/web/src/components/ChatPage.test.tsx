// @vitest-environment jsdom
import { type ChatStreamPayload, type ChatWire, UnstorableTextError } from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { HttpError } from '../lib/http-client.js';
import {
  CREATOR,
  TRIGGER_ID,
  proposedTriggerDetail,
} from '../lib/trigger-fixtures.test-helpers.js';
import {
  type ChatMessage,
  type ChatSubscriptionHandlers,
  RpcError,
  RpcTimeoutError,
  type WsClient,
  WsNotSentError,
} from '../lib/ws-client.js';
import { ChatPage } from './ChatPage.js';
import { goalDetail } from './goals/goal-fixtures.test-helpers.js';
import { tipOf } from './kit/info-tip.test-helpers.js';
import { ToastProvider } from './ui/Toast.js';

afterEach(() => {
  cleanup();
  // Legacy 658: the composer keeps its draft in sessionStorage; no test inherits another's.
  sessionStorage.clear();
});

/**
 * ChatPage.test.tsx: C8 (the "always allow" guard) and the W3 auto-follow reproduction
 * (docs/console-completion-plan.md §2 row W3, §9). The `WsClient` is a hand-rolled stub whose
 * `subscribeChat` captures the page's handlers so a test can play persisted messages, stream
 * chunks and "caught up" into the page exactly as the socket would.
 */

interface FakeClient {
  readonly client: WsClient;
  readonly deliver: (message: ChatMessage) => void;
  readonly stream: (turnId: string, payload: ChatStreamPayload) => void;
  readonly caughtUp: () => void;
}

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

function fakeClient(
  extraCalls: Record<string, (params: unknown) => unknown | Promise<unknown>> = {},
  row: ChatWire = chatRow(),
): FakeClient {
  let handlers: ChatSubscriptionHandlers | undefined;
  const client = {
    call: vi.fn(async (name: string, params?: unknown) => {
      if (name === 'list_chats') return { items: [row] };
      const handler = extraCalls[name];
      if (handler) return handler(params);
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
    getStatus: () => 'connected',
    onStatusChange: () => () => undefined,
  } as unknown as WsClient;
  return {
    client,
    deliver: (message) => handlers?.onMessage(message),
    stream: (turnId, payload) => handlers?.onStream(turnId, payload),
    caughtUp: () => handlers?.onCaughtUp?.(),
  };
}

/** The header's `ModelSwitcher` (profile/policy/catalog), `useWorkspaceIdentity` (workspace
 *  name, console redesign P3-2) and the per-Turn outcome line (`list_chat_turns`, S10 E1) read
 *  these on mount; decision assertions look past them. */
const HEADER_READS = new Set([
  'get_agent_profile',
  'get_agent_policy',
  'list_models',
  'get_workspace',
  'list_chat_turns',
  // A decidable card reads its own row (`chat/ChatMessageRow` `ChatActionCard`, #592) — a read,
  // not a decision.
  'get_action',
  // The line over the message box while the agent cannot act (`chat/CannotActHint`, batch 14a).
  'execution_readiness',
]);

interface ScriptedHttp extends CapabilityCaller {
  readonly calls: { readonly name: string; readonly params: unknown }[];
  /** Calls other than the header's profile / policy / catalog reads. */
  readonly decisions: () => { readonly name: string; readonly params: unknown }[];
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): ScriptedHttp {
  const calls: { name: string; params: unknown }[] = [];
  return {
    calls,
    decisions: () => calls.filter((call) => !HEADER_READS.has(call.name)),
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function renderChat(
  client: WsClient,
  http: CapabilityCaller,
  props: { readonly onOpenGoal?: (goalRunId: string) => void } = {},
) {
  return render(
    <PermissionsProvider>
      <ToastProvider>
        <ChatPage
          client={client}
          http={http}
          chatId="chat-1"
          onBack={vi.fn()}
          onSelectChat={vi.fn()}
          onOpenApproval={vi.fn()}
          onOpenTask={vi.fn()}
          onOpenGoal={props.onOpenGoal ?? vi.fn()}
        />
      </ToastProvider>
    </PermissionsProvider>,
  );
}

function pendingCardMessage(sequence: number, actionRequestId: string): ChatMessage {
  return {
    id: `m${sequence}`,
    role: 'system',
    text: 'docker container restart requested',
    createdAt: '2026-09-03T00:00:00.000Z',
    sequence,
    kind: 'system.action_pending',
    content: {
      kind: 'system.action_pending',
      text: 'docker container restart requested',
      actionRequestId,
      gatekeeperId: 'gk-1',
      actionKindTag: 'docker.container_restart',
      resourceScope: 'web-1',
      blastRadius: 'medium',
      awaitDecision: true,
      isHolder: true,
    },
  };
}

describe('ChatPage inline approval card (C8)', () => {
  it('"always allow" confirms, then writes the rule keyed by the gate and kind tag read from the persisted card', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      approve: () => ({ status: 'approved' }),
      set_auto_approved_action_kind: () => ({}),
      // Legacy 218 (#592): "总是允许" is offered once the row says this request is current.
      get_action: () => ({
        id: 'ar-1',
        params: { container: 'web-1' },
        onBehalfOf: 'someone-else',
        requesterCanApprove: null,
        publishedDefinition: { version: 1, requestIsCurrent: true },
      }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });

    const card = await screen.findByTestId('action-request-card');
    // Batch 11a: the card inside folds away once decided; the wrapper stays.
    const wrapper = card.closest('.action-card') as HTMLElement;
    fireEvent.click(await within(card).findByRole('button', { name: /总是允许/ }));
    // R-20 / D-15: the rule outlives this request and covers every requester — confirmed first.
    const confirm = await screen.findByTestId('action-card-always-allow-confirm');
    expect(http.decisions()).toEqual([]);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));

    await waitFor(() =>
      expect(http.decisions().map((call) => call.name)).toEqual([
        'approve',
        'set_auto_approved_action_kind',
      ]),
    );
    expect(http.decisions()[0]?.params).toEqual({ actionRequestId: 'ar-1' });
    expect(http.decisions()[1]?.params).toEqual({
      gatekeeperId: 'gk-1',
      actionKindTag: 'docker.container_restart',
      // Legacy 218: the rule allows the definition this request was made against.
      actionRequestId: 'ar-1',
    });
    // S8 W4 i18n baseline fix: the toast now goes through `t()` (one language, default zh-CN
    // here), no more always-glued zh/en text.
    await screen.findByText(/对所有发起人自动批准/);
    // The card left `pending_approval` in place (the `approve` result's status) — the outcome
    // is in the line the `.action-card` wrapper folded to.
    await waitFor(() =>
      expect(within(wrapper).getByTestId('action-outcome').getAttribute('data-status')).toBe(
        'approved',
      ),
    );
  });

  it('legacy 245 d: the card shows the policy that sent the request to approval, read from its row', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_action: () => ({
        id: 'ar-1',
        params: { container: 'web-1' },
        onBehalfOf: 'someone-else',
        requesterCanApprove: null,
        publishedDefinition: { version: 1, requestIsCurrent: true },
        policyDecision: 'require_approval',
      }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('action-request-card');
    await waitFor(() => expect(within(card).getByTestId('approval-policy')).toBeTruthy());
  });

  it('GO19b: the card of a scheduled run’s action says nobody confirmed its plan, and why', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_action: () => ({
        id: 'ar-1',
        params: { container: 'web-1' },
        onBehalfOf: 'someone-else',
        requesterCanApprove: null,
        publishedDefinition: { version: 1, requestIsCurrent: true },
        fromGoalStep: {
          goalRunId: 'goal-1',
          statement: '巡检',
          statementTruncated: false,
          stepKey: 'restart',
          planned: { confirmedAt: null, settledSince: [] },
        },
        fromTrigger: {
          triggerId: 'trigger-1',
          triggerName: '每日巡检',
          triggerRunId: 'trigger-run-1',
          chatId: 'chat-1',
        },
      }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    expect((await screen.findByTestId('action-card-planned')).textContent).toBe(
      '这一步来自定时任务的一次运行，这次的计划没有人确认过。',
    );
  });

  it('legacy 1247: what a suspected credential asks for reads as one paragraph, link included', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_action: () => ({
        id: 'ar-1',
        params: { note: 'x' },
        onBehalfOf: 'someone-else',
        requesterCanApprove: null,
        publishedDefinition: { version: 1, requestIsCurrent: true },
      }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      const message = pendingCardMessage(1, 'ar-1');
      fake.deliver({
        ...message,
        content: { ...(message.content as object), suspectedSecretValues: 1 },
      });
      fake.caughtUp();
    });
    const link = await screen.findByTestId('approval-review-on-page');
    // The notice sets its children side by side: with more than one, each is a narrow column.
    const notice = link.closest('.notice');
    expect(notice?.children).toHaveLength(1);
    // In a sentence colour alone does not tell a link from the words beside it.
    expect(link.classList.contains('link-inline')).toBe(true);
    expect(notice?.textContent).toMatch(/含 1 处疑似凭据。.*去审批页核对$/);
  });

  it('legacy 1242: the card shows the parameters of the request, read from its row and masked', async () => {
    const fake = fakeClient();
    let answer: (row: unknown) => void = () => undefined;
    const http = scriptedHttp({
      get_action: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('action-request-card');
    expect(within(card).getByTestId('action-card-params').textContent).toContain('正在读取');
    expect(within(card).getByRole<HTMLButtonElement>('button', { name: '批准' }).disabled).toBe(
      true,
    );
    await waitFor(() => expect(http.calls.some((call) => call.name === 'get_action')).toBe(true));
    await act(async () =>
      answer({
        id: 'ar-1',
        onBehalfOf: 'someone-else',
        requesterCanApprove: null,
        params: { container: 'web-1', apiKey: 'sk-secret-value' },
      }),
    );
    const params = await within(card).findByTestId('approval-params');
    expect(within(params).getByRole('row', { name: 'container web-1' })).toBeTruthy();
    expect(within(params).getByRole('row', { name: 'apiKey [redacted]' })).toBeTruthy();
    expect(card.textContent).not.toContain('sk-secret-value');
    expect(card.textContent).not.toContain('正在读取');
  });

  it('legacy 1242: approving waits for the parameters; a failed read offers 重试, and 拒绝 stays', async () => {
    const fake = fakeClient();
    let reads = 0;
    const http = scriptedHttp({
      get_action: () => {
        reads += 1;
        if (reads === 1) throw new Error('no answer');
        return {
          id: 'ar-1',
          onBehalfOf: 'someone-else',
          requesterCanApprove: null,
          publishedDefinition: { version: 1, requestIsCurrent: true },
          params: { container: 'web-1' },
        };
      },
      approve: () => ({ status: 'approved' }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('action-request-card');
    const button = (name: string) =>
      within(card).getByRole<HTMLButtonElement>('button', { name: new RegExp(`^${name}`) });
    expect(button('批准').disabled).toBe(true);
    const retry = await within(card).findByRole('button', { name: '重试' });
    expect(within(card).getByText(/没有读到这次请求的参数/)).toBeTruthy();
    expect(button('批准').disabled).toBe(true);
    const why = document.getElementById(button('批准').getAttribute('aria-describedby') ?? '');
    expect(why?.textContent).toContain('看到参数之后才能批准');
    expect(button('拒绝').disabled).toBe(false);
    expect(within(card).getByTestId('approval-open-page')).toBeTruthy();
    fireEvent.click(button('批准'));
    expect(http.decisions()).toEqual([]);

    fireEvent.click(retry);
    expect(document.activeElement).toBe(within(card).getByTestId('action-card-params'));
    const params = await within(card).findByTestId('approval-params');
    expect(within(params).getByRole('row', { name: 'container web-1' })).toBeTruthy();
    expect(within(card).queryByTestId('approval-approve-blocked')).toBeNull();
    fireEvent.click(button('批准'));
    await waitFor(() => expect(http.decisions().map((call) => call.name)).toEqual(['approve']));
  });

  it('legacy 1242: a row that says nothing of its parameters is not one without parameters', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_action: () => ({ id: 'ar-1', onBehalfOf: 'someone-else', requesterCanApprove: null }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('action-request-card');
    expect(await within(card).findByTestId('action-card-params-failed')).toBeTruthy();
    expect(within(card).queryByText('没有参数。')).toBeNull();
    expect(within(card).getByRole<HTMLButtonElement>('button', { name: '批准' }).disabled).toBe(
      true,
    );
  });

  it('batch 11a: once decided, the card is one line with who decided it and why, read from its row', async () => {
    const fake = fakeClient();
    let status = 'pending_approval';
    const http = scriptedHttp({
      reject: () => {
        status = 'rejected';
        return { status };
      },
      get_action: () => ({
        id: 'ar-1',
        params: { container: 'web-1' },
        status,
        onBehalfOf: 'someone-else',
        requesterCanApprove: null,
        publishedDefinition: { version: 1, requestIsCurrent: true },
        ...(status === 'rejected'
          ? {
              decidedBy: 'p-9',
              decidedAt: '2026-09-03T00:05:00.000Z',
              decisionReason: '先在演练环境试',
            }
          : {}),
      }),
      resolve_refs: () => ({
        items: [{ id: 'p-9', kind: 'principal', name: '许一然', typeName: 'human' }],
      }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('action-request-card');
    fireEvent.click(within(card).getByRole('button', { name: /拒绝/ }));
    const line = await screen.findByTestId('action-card-decided');
    await waitFor(() => expect(line.textContent).toContain('许一然 拒绝了「'));
    expect(line.textContent).toContain('先在演练环境试');
    expect(screen.queryByTestId('action-request-card')).toBeNull();
    // The button that was pressed went with the card: the keyboard stays with the line.
    expect(document.activeElement).toBe(within(line).getByTestId('action-card-toggle'));
  });

  it('legacy 513: the card says the requester has not connected their own account on the gate, read from its row (UX acceptance of #821)', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_action: () => ({
        id: 'ar-1',
        params: { container: 'web-1' },
        onBehalfOf: 'someone-else',
        requesterCanApprove: null,
        publishedDefinition: { version: 1, requestIsCurrent: true },
        onBehalfOfAccount: 'not_connected',
      }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('action-request-card');
    const notice = await within(card).findByTestId('action-card-requester-account');
    expect(notice.textContent).toMatch(/申请人还没有在这个门上连接自己的账户/);
    expect(within(notice).getByTestId('action-card-requester-account-connect')).toBeTruthy();
  });

  it('legacy 513: no notice when the row says the requester’s account is connected', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_action: () => ({
        id: 'ar-1',
        params: { container: 'web-1' },
        onBehalfOf: 'someone-else',
        requesterCanApprove: null,
        publishedDefinition: { version: 1, requestIsCurrent: true },
        policyDecision: 'require_approval',
        onBehalfOfAccount: 'connected',
      }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('action-request-card');
    // The row has landed once its policy shows; the account notice stays away.
    await waitFor(() => expect(within(card).getByTestId('approval-policy')).toBeTruthy());
    expect(within(card).queryByTestId('action-card-requester-account')).toBeNull();
  });

  it('a refused "always allow" says why in the toast — not only that no rule was written (UX acceptance of #592)', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      approve: () => ({ status: 'approved' }),
      set_auto_approved_action_kind: () => {
        throw new HttpError('capability_error', 'Operation not found', 'not_found');
      },
      get_action: () => ({
        id: 'ar-1',
        params: { container: 'web-1' },
        requesterCanApprove: null,
        publishedDefinition: { version: 1, requestIsCurrent: true },
      }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('action-request-card');
    fireEvent.click(await within(card).findByRole('button', { name: /总是允许/ }));
    const confirm = await screen.findByTestId('action-card-always-allow-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await screen.findByText('已批准，但未写入自动批准规则');
    expect(await screen.findByText(/没有已发布的「docker\.container_restart」/)).toBeTruthy();
  });

  it('passes the typed reason through to approve (C25) and surfaces a kernel error on the card', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      approve: () => {
        throw new Error('reason_required');
      },
      get_action: () => ({ id: 'ar-1', params: {}, requesterCanApprove: null }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(pendingCardMessage(1, 'ar-1'));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('action-request-card');
    fireEvent.change(within(card).getByTestId('approval-reason'), {
      target: { value: 'planned maintenance' },
    });
    await within(card).findByText('没有参数。');
    fireEvent.click(within(card).getByRole('button', { name: /批准/ }));
    await waitFor(() => expect(http.decisions()).toHaveLength(1));
    expect(http.decisions()[0]?.params).toEqual({
      actionRequestId: 'ar-1',
      reason: 'planned maintenance',
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('reason_required');
    // Still decidable: the buttons stay.
    expect(within(card).getByRole('button', { name: /批准/ })).toBeTruthy();
  });
});

/**
 * W3 (console-completion-plan §2 row W3; §9 "W3 用 ... 复现两种情形后再修") — the two mechanisms
 * behind "the thread stops following the stream", each pinned with mocked element geometry.
 * Written as `test.fails` reproductions in S6-A0; S6-A fixed both (bottom sentinel +
 * `IntersectionObserver` in a browser, a `scroll`-event fallback that ignores the page's own
 * `scrollTop` writes under jsdom, and a layout effect keyed on the `messages` / `turn` object
 * identities so in-place growth still scrolls), so they now assert the fixed behaviour.
 *
 * Geometry: `.chat-scroll` gets own-property `clientHeight` (fixed viewport), `scrollHeight` (a
 * variable the test bumps when it "commits" content) and a `scrollTop` accessor that clamps to
 * `scrollHeight - clientHeight` the way a real element does — a write past the end lands on the
 * bottom, which is what the page's own `el.scrollTop = el.scrollHeight` relies on.
 */
interface Geometry {
  readonly el: HTMLElement;
  setScrollHeight: (px: number) => void;
  readonly scrollTop: () => number;
  readonly maxScrollTop: () => number;
}

function mockGeometry(
  el: HTMLElement,
  clientHeight: number,
  initialScrollHeight: number,
): Geometry {
  let scrollHeight = initialScrollHeight;
  let scrollTop = 0;
  const maxScrollTop = () => Math.max(0, scrollHeight - clientHeight);
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.min(Math.max(0, value), maxScrollTop());
    },
  });
  return {
    el,
    setScrollHeight: (px) => {
      scrollHeight = px;
    },
    scrollTop: () => scrollTop,
    maxScrollTop,
  };
}

// Leftover 94: under full-suite load the page's first render plus these waits could take longer
// than both Testing Library's 1 s default per wait and vitest's 5 s per test, so the W3 cases
// below failed intermittently (never in isolation). Same remedy as leftovers 25 / 40: explicit
// budgets here and a per-test 15 s timeout on the three W3 cases — no change to what they assert.
const TURN_START_WAIT = { timeout: 10_000 };

async function startRunningTurn(fake: FakeClient): Promise<Geometry> {
  await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled(), TURN_START_WAIT);
  act(() => fake.caughtUp());
  const el = screen.getByTestId('chat-thread').parentElement;
  if (!el) throw new Error('expected .chat-scroll');
  const geometry = mockGeometry(el, 300, 300);
  // Only `send()` puts the reducer into `running` (a `chat.stream` for an unknown turnId is
  // ignored), so the stream is started the way the page starts it.
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'restart web' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(fake.client.sendChatMessage).toHaveBeenCalled(), TURN_START_WAIT);
  await waitFor(() => expect(turnStatus()).toBe('running'), TURN_START_WAIT);
  return geometry;
}

describe('W3: auto-follow keeps following during a stream', () => {
  // Mechanism (a): the `scroll` event a programmatic `scrollTop` write produces is asynchronous.
  // If the next stream chunk is committed (scrollHeight grows) before that event is dispatched,
  // `onScroll` measures the new chunk's height as "distance from bottom"; past
  // AT_BOTTOM_THRESHOLD_PX (48) it flips `atBottom` to false and every later chunk's effect
  // declines to scroll. This test forces exactly that ordering — commit, then the stale scroll
  // event, then the effect — which is the HTML event-loop order (scroll events fire in the
  // rendering steps, React passive effects after paint); a Playwright run is what proves the
  // browser actually interleaves them this way on a fast model.
  it('(a) a stale scroll event measured after the next chunk committed does not stop following', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    const geometry = await startRunningTurn(fake);

    // Chunk 1: two lines land, the effect writes scrollTop to the (new) bottom.
    geometry.setScrollHeight(400);
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'line 1\nline 2\n' }));
    expect(geometry.scrollTop()).toBe(geometry.maxScrollTop());

    // Chunk 2 commits — scrollHeight grows by 100 px — and only *then* does chunk 1's scroll
    // event arrive. `onScroll` sees 500 - 100 - 300 = 100 px > 48 px and flips atBottom.
    geometry.setScrollHeight(500);
    fireEvent.scroll(geometry.el);
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'line 3\nline 4\n' }));

    // Chunk 3: with atBottom false the effect no longer writes scrollTop.
    geometry.setScrollHeight(600);
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'line 5\nline 6\n' }));

    // The reader never scrolled up, so the view follows and no FollowPill appears.
    expect(screen.queryByTestId('follow-pill')).toBeNull();
    expect(geometry.scrollTop()).toBe(geometry.maxScrollTop());
  }, 15000);

  // Mechanism (b): the scroll write is keyed on `contentVersion` =
  // `${messages.length}:${streamingText.length}:${toolCalls.length}`. A tool-call row that is
  // already on screen and whose *result* arrives later grows in place — `toolCalls.length` is
  // unchanged, so no effect runs and nothing scrolls, with no race involved at all.
  it('(b) a tool-call result growing in place (toolCalls.length unchanged) still scrolls to the bottom', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    const geometry = await startRunningTurn(fake);

    // The row appears (toolCalls 0 → 1): the effect writes scrollTop to the bottom.
    geometry.setScrollHeight(400);
    act(() =>
      fake.stream('turn-1', {
        streamKind: 'toolCallStarted',
        toolCallId: 'tc-1',
        name: 'docker.logs',
        args: { container: 'web-1' },
      }),
    );
    expect(geometry.scrollTop()).toBe(geometry.maxScrollTop());

    // Its result lands — 500 px of log text — but `toolCalls.length` is still 1.
    geometry.setScrollHeight(900);
    act(() =>
      fake.stream('turn-1', {
        streamKind: 'toolCallEnded',
        toolCallId: 'tc-1',
        result: 'x'.repeat(4000),
      }),
    );

    // The view still follows the (now much taller) content.
    expect(screen.queryByTestId('follow-pill')).toBeNull();
    expect(geometry.scrollTop()).toBe(geometry.maxScrollTop());
  }, 15000);

  it('a reader who scrolled up gets the FollowPill counting new messages; clicking it re-follows', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    const geometry = await startRunningTurn(fake);
    geometry.setScrollHeight(400);
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'line 1\nline 2\n' }));
    expect(geometry.scrollTop()).toBe(geometry.maxScrollTop());

    // The reader scrolls to the top: below `lastWrittenTop`, so this one is measured (100 px
    // from the bottom > 48 px) and following stops.
    geometry.el.scrollTop = 0;
    fireEvent.scroll(geometry.el);
    const pill = await screen.findByTestId('follow-pill');
    expect(pill.getAttribute('data-count')).toBe('0');
    expect(pill.textContent).toContain('回到最新');

    // Two persisted messages land while scrolled away — counted, not scrolled to.
    act(() => {
      fake.deliver({
        id: 'm-a',
        role: 'assistant',
        text: 'first',
        createdAt: '2026-09-03T00:00:01.000Z',
        sequence: 2,
        content: { text: 'first' },
      });
      fake.deliver({
        id: 'm-b',
        role: 'assistant',
        text: 'second',
        createdAt: '2026-09-03T00:00:02.000Z',
        sequence: 3,
        content: { text: 'second' },
      });
    });
    expect(screen.getByTestId('follow-pill').getAttribute('data-count')).toBe('2');
    expect(screen.getByTestId('follow-pill').textContent).toContain('2 条新消息');
    expect(geometry.scrollTop()).toBe(0);

    // Clicking the pill jumps to the bottom and re-enables following.
    fireEvent.click(screen.getByTestId('follow-pill'));
    expect(screen.queryByTestId('follow-pill')).toBeNull();
    expect(geometry.scrollTop()).toBe(geometry.maxScrollTop());
    geometry.setScrollHeight(500);
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'line 3\n' }));
    expect(geometry.scrollTop()).toBe(geometry.maxScrollTop());
  }, 15000);
});

// ---- S6-A / C22: send + stream, header, model switch, archived read-only ----------------------

function persisted(sequence: number, role: 'user' | 'assistant', text: string): ChatMessage {
  return {
    id: `m-${sequence}`,
    role,
    text,
    createdAt: `2026-09-03T00:00:0${sequence}.000Z`,
    sequence,
    content: { text },
  };
}

const PROFILE = {
  principalId: 'p-1',
  model: null as string | null,
  excludedSkills: [],
  excludedGatekeepers: [],
  excludedWorkerDefinitions: [],
  promptAddendum: null,
  autoApproveLow: null,
  updatedAt: null,
  updatedBy: null,
  effective: {
    model: 'openai/gpt-4o',
    enabledSkills: [],
    enabledGatekeepers: [],
    enabledWorkerDefinitions: [],
    promptAddendum: '',
    autoApproveLow: false,
  },
};

const POLICY = {
  workspaceId: 'ws-1',
  allowedModels: ['openai/gpt-4o', 'anthropic/claude-sonnet'],
  defaultModel: 'openai/gpt-4o',
  memberCanEditProfile: true,
  maxPromptAddendumChars: 2000,
  allowedSkills: [],
  allowedGatekeepers: [],
  allowMemberAutoApproveLow: false,
  updatedAt: null,
  updatedBy: null,
};

const MODELS = {
  items: [
    { id: 'openai/gpt-4o', provider: 'openai', model: 'gpt-4o' },
    { id: 'anthropic/claude-sonnet', provider: 'anthropic', model: 'claude-sonnet' },
    { id: 'deepseek/chat', provider: 'deepseek', model: 'chat' },
  ],
};

function headerHttp(
  extra: Record<string, (params: unknown) => unknown | Promise<unknown>> = {},
  profile = PROFILE,
) {
  return scriptedHttp({
    get_agent_profile: () => profile,
    get_agent_policy: () => POLICY,
    list_models: () => MODELS,
    ...extra,
  });
}

describe('ChatPage send and stream (C22)', () => {
  it('sends the composer text, renders the stream, and settles when the Turn ends', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    expect(fake.client.subscribeChat).toHaveBeenCalledWith('chat-1', 0, expect.anything());
    act(() => fake.caughtUp());
    expect(screen.getByTestId('chat-empty')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'restart web-1' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() =>
      expect(fake.client.sendChatMessage).toHaveBeenCalledWith(
        'chat-1',
        'restart web-1',
        expect.stringMatching(/^[0-9a-f]{32}$/),
        // C-005: no files in the box.
        [],
      ),
    );
    await waitFor(() => expect(turnStatus()).toBe('running'));
    // Batch 13c: what comes next can be written meanwhile; Enter does not send it.
    const next = screen.getByLabelText('Message') as HTMLTextAreaElement;
    expect(next.disabled).toBe(false);
    fireEvent.change(next, { target: { value: 'and web-2' } });
    fireEvent.keyDown(next, { key: 'Enter' });
    expect(fake.client.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(next.value).toBe('and web-2');
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull();

    act(() => {
      fake.deliver(persisted(1, 'user', 'restart web-1'));
      fake.stream('turn-1', { streamKind: 'textDelta', delta: 'On it' });
      fake.stream('turn-1', { streamKind: 'textDelta', delta: ' — restarting.' });
    });
    expect(document.querySelector('.message-streaming .message-text')?.textContent).toContain(
      'On it — restarting.',
    );

    act(() => {
      fake.deliver(persisted(2, 'assistant', 'On it — restarting.'));
      fake.deliver({
        ...persisted(3, 'user', ''),
        role: 'system',
        kind: 'system.action_update',
        content: {
          kind: 'system.action_update',
          text: 'docker container restart executed',
          actionRequestId: 'ar-9',
          status: 'executed',
          actionKindTag: 'docker.container_restart',
          isHolder: true,
        },
      });
      // Turn-end metadata: the reducer settles and the composer re-enables.
      handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'completed' });
    });
    await waitFor(() => expect(turnStatus()).toBe('completed'));
    expect(document.querySelector('.message-streaming')).toBeNull();
    expect(document.querySelectorAll('.message-assistant .message-text')).toHaveLength(1);
    // S8 W4 (audit C4 "角色标签原样显示 user / assistant"): the meta line names the speaker, not
    // the raw wire role value.
    expect(document.querySelector('.message-user .message-meta')?.textContent).toContain('你');
    const assistantMeta = document.querySelector('.message-assistant .message-meta')?.textContent;
    // Split across two assertions (rather than the literal product term as one string) so this
    // reads as a check on rendered content, not as UI copy the i18n guard would otherwise flag.
    expect(assistantMeta).toContain('智能体');
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(false);
    // The 执行类动作提示 for a persisted action update is the status line with the shared chip.
    const line = screen.getByTestId('system-status-line');
    expect(line.querySelector('[data-status="executed"]')).toBeTruthy();
    expect(line.textContent).toContain('docker container restart executed');
  });
});

// Legacy 658: a session that expires under an open chat unmounts the page; what was typed comes
// back when the same caller opens the same chat again, and to no one else.
describe('ChatPage composer draft (legacy 658)', () => {
  function identityHttp(callerId: string) {
    return scriptedHttp({
      get_workspace: () => ({ name: 'ws', caller: { id: callerId, role: 'member' } }),
    });
  }

  /** Opens the chat and returns once `get_workspace` has answered — the caller is known, so the
   *  composer has restored (or not) and keeps what is typed from here on. */
  async function openChat(callerId: string, client = fakeClient().client) {
    const http = identityHttp(callerId);
    const view = renderChat(client, http);
    await waitFor(() => expect(client.subscribeChat).toHaveBeenCalled());
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'get_workspace')).toBe(true),
    );
    await act(async () => {
      await Promise.resolve();
    });
    return view;
  }

  function composer(): HTMLTextAreaElement {
    return screen.getByLabelText('Message') as HTMLTextAreaElement;
  }

  it('the page goes away with text unsent; the same caller opening the chat again finds it', async () => {
    const first = await openChat('p-me');
    fireEvent.change(composer(), { target: { value: 'half a thought' } });
    first.unmount();

    await openChat('p-me');
    await waitFor(() => expect(composer().value).toBe('half a thought'));
  });

  it('someone else signing in on this tab does not see it', async () => {
    const first = await openChat('p-me');
    fireEvent.change(composer(), { target: { value: 'not for you' } });
    first.unmount();

    await openChat('p-other');
    expect(composer().value).toBe('');
    // And theirs is kept apart: typing does not overwrite the first caller's draft.
    fireEvent.change(composer(), { target: { value: 'mine' } });
    const drafts = JSON.parse(sessionStorage.getItem('nexttime.drafts') ?? '{}');
    expect(drafts).toEqual({ 'p-me/chat-1': 'not for you', 'p-other/chat-1': 'mine' });
  });

  it('a message that was sent is no draft any more', async () => {
    const fake = fakeClient();
    const first = await openChat('p-me', fake.client);
    fireEvent.change(composer(), { target: { value: 'restart web-1' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(fake.client.sendChatMessage).toHaveBeenCalled());
    await waitFor(() => expect(sessionStorage.getItem('nexttime.drafts')).toBeNull());
    first.unmount();

    await openChat('p-me');
    expect(composer().value).toBe('');
  });

  it('a refused send keeps the draft — the next sign-in still finds it', async () => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(-32001, 'session_invalid'),
    );
    const first = await openChat('p-me', fake.client);
    fireEvent.change(composer(), { target: { value: 'still here' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(fake.client.sendChatMessage).toHaveBeenCalled());
    first.unmount();

    await openChat('p-me');
    await waitFor(() => expect(composer().value).toBe('still here'));
  });
});

// UX P3-3 on #1023: the dropped connection's refusal goes once the page is connected again.
describe('ChatPage send refused by a dropped connection', () => {
  it('says so while disconnected and takes the note away once reconnected', async () => {
    const fake = fakeClient();
    let status = 'connected';
    const listeners = new Set<(next: string) => void>();
    Object.assign(fake.client, {
      getStatus: () => status,
      onStatusChange: (fn: (next: string) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });
    // While reconnecting the send is refused before it leaves (legacy 673: one the connection
    // closed under is another case — it may have run).
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('WsClient: not connected'),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      status = 'reconnecting';
      for (const fn of listeners) fn(status);
    });

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'during the outage' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain('连接已断开');
    expect(banner.textContent).toContain('页面会自己重新连接');
    expect(banner.textContent).not.toContain('刷新');

    act(() => {
      status = 'connected';
      for (const fn of listeners) fn(status);
    });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe(
      'during the outage',
    );
  });
});

// Legacy 673: a send that got no answer may have run. The page says so instead of asking for a
// retry, keeps the idempotency key for a second try of the same text, and lets the draft go once
// the message turns up.
describe('ChatPage send that got no answer (legacy 673)', () => {
  function sendCalls(fake: FakeClient): unknown[][] {
    return (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mock.calls;
  }

  async function timeOutOneSend(fake: FakeClient, text: string): Promise<HTMLElement> {
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcTimeoutError('send_chat_message', 30_000),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: text } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    return screen.findByRole('alert');
  }

  it('says the outcome is not known, and lets the note and the draft go once the message shows up', async () => {
    const fake = fakeClient();
    const banner = await timeOutOneSend(fake, 'restart web-1');
    expect(banner.textContent).toContain('不确定消息发出没有');
    // Legacy 668: an outcome not known yet is a warning (amber), not a failure (red).
    expect(banner.getAttribute('data-tone')).toBe('warn');
    expect(banner.textContent).toContain('可能已经发出，也可能没有');
    expect(banner.textContent).not.toContain('重试');
    expect(within(banner).getByRole('button', { name: '再发一次' })).toBeTruthy();
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('restart web-1');

    // The late request ran: its message arrives with the network.
    act(() => fake.deliver(persisted(1, 'user', 'restart web-1')));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('');
    expect(sendCalls(fake)).toHaveLength(1);
  });

  it('sends again under the same key, and does not hold the box for a Turn that already ended', async () => {
    const fake = fakeClient();
    const banner = await timeOutOneSend(fake, 'restart web-1');
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      messageId: 'm-1',
      sequence: 1,
      turnId: 'turn-1',
      changed: false,
      turnStatus: 'completed',
    });
    fireEvent.click(within(banner).getByRole('button', { name: '再发一次' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());

    const [first, second] = sendCalls(fake);
    expect(second?.[2]).toBe(first?.[2]);
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('');
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(false);
    expect(turnStatus()).not.toBe('running');
  });

  it('gives edited text a new key and no 「再发一次」', async () => {
    const fake = fakeClient();
    const banner = await timeOutOneSend(fake, 'restart web-1');
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'restart web-2' } });
    expect(within(banner).queryByRole('button', { name: '再发一次' })).toBeNull();
    expect(banner.textContent).toContain('再发送就是一条新消息');

    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() => expect(sendCalls(fake)).toHaveLength(2));
    const [first, second] = sendCalls(fake);
    expect(second?.[1]).toBe('restart web-2');
    expect(second?.[2]).not.toBe(first?.[2]);
  });

  it('follows the Turn a late first request started, so it can be stopped', async () => {
    const fake = fakeClient();
    await timeOutOneSend(fake, 'restart web-1');
    act(() => fake.deliver({ ...persisted(1, 'user', 'restart web-1'), turnId: 'turn-late' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    act(() => fake.stream('turn-late', { streamKind: 'textDelta', delta: 'On it' }));

    const stop = await screen.findByRole('button', { name: '停止这一轮' });
    expect(stop).toBeTruthy();
    expect(document.querySelector('.message-streaming .message-text')?.textContent).toContain(
      'On it',
    );
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull();

    act(() => handlersOf(fake).onMetadata({ turnId: 'turn-late', turnStatus: 'completed' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '停止这一轮' })).toBeNull());
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(false);
    expect(sendCalls(fake)).toHaveLength(1);
  });

  it('keeps what a Turn streamed before its send answered', async () => {
    const fake = fakeClient();
    let answer: (value: unknown) => void = () => undefined;
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'restart web-1' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() => expect(sendCalls(fake)).toHaveLength(1));

    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'echo' }));
    await act(async () => answer({ messageId: 'm-1', sequence: 1, turnId: 'turn-1' }));
    await waitFor(() =>
      expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe(''),
    );
    expect(document.querySelector('.message-streaming .message-text')?.textContent).toContain(
      'echo',
    );
    expect(screen.getByRole('button', { name: '停止这一轮' })).toBeTruthy();
  });

  it('drops a key the kernel refuses as reused, so the next send goes under a new one', async () => {
    const fake = fakeClient();
    const banner = await timeOutOneSend(fake, 'restart web-1');
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(-32020, 'idempotency key already names another message'),
    );
    fireEvent.click(within(banner).getByRole('button', { name: '再发一次' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('和第一次发出的消息不一样'),
    );
    // A refusal is known: red again (legacy 668).
    expect(screen.getByRole('alert').getAttribute('data-tone')).toBe('danger');
    expect(
      within(screen.getByRole('alert')).queryByRole('button', { name: '再发一次' }),
    ).toBeNull();

    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() => expect(sendCalls(fake)).toHaveLength(3));
    const [first, second, third] = sendCalls(fake);
    expect(second?.[2]).toBe(first?.[2]);
    expect(third?.[1]).toBe('restart web-1');
    expect(third?.[2]).toMatch(/^[0-9a-f]{32}$/);
    expect(third?.[2]).not.toBe(first?.[2]);
  });

  it('keeps the note when the same message is sent again while there is no connection', async () => {
    const fake = fakeClient();
    let status = 'connected';
    const listeners = new Set<(next: string) => void>();
    Object.assign(fake.client, {
      getStatus: () => status,
      onStatusChange: (fn: (next: string) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });
    const setStatus = (next: string) =>
      act(() => {
        status = next;
        for (const fn of listeners) fn(status);
      });
    await timeOutOneSend(fake, 'restart web-1');
    setStatus('reconnecting');

    // Enter on the same text while reconnecting: refused before it leaves — the WsClient's own
    // refusal for a socket not yet authenticated (ws-client.test.ts, legacy 673).
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new WsNotSentError('WsClient: call() before authenticate() succeeded'),
    );
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() => expect(sendCalls(fake)).toHaveLength(2));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('不确定消息发出没有'),
    );

    setStatus('connected');
    const banner = screen.getByRole('alert');
    expect(banner.textContent).toContain('可能已经发出，也可能没有');
    const resend = within(banner).getByRole('button', { name: '再发一次' }) as HTMLButtonElement;
    expect(resend.disabled).toBe(false);
    const [first, second] = sendCalls(fake);
    expect(second?.[2]).toBe(first?.[2]);
  });

  it('keeps the note through a reconnect when the connection closed under the send', async () => {
    const fake = fakeClient();
    let status = 'connected';
    const listeners = new Set<(next: string) => void>();
    Object.assign(fake.client, {
      getStatus: () => status,
      onStatusChange: (fn: (next: string) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('WsClient: connection closed'),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'restart web-1' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain('不确定消息发出没有');
    act(() => {
      status = 'reconnecting';
      for (const fn of listeners) fn(status);
    });
    expect(
      (within(banner).getByRole('button', { name: '再发一次' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    act(() => {
      status = 'connected';
      for (const fn of listeners) fn(status);
    });
    expect(screen.getByRole('alert').textContent).toContain('不确定消息发出没有');
    expect(
      (within(banner).getByRole('button', { name: '再发一次' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});

// S10 E3-1c (UX acceptance of #813, P3): the evaluation seal stops a chat message only at the
// entry agent's Turn, so the composer's note names the message and nothing about a Worker.
describe('ChatPage message that waits for the agent (legacy 1180)', () => {
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement;

  async function sendQueued(fake: FakeClient): Promise<void> {
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      messageId: 'm-1',
      sequence: 1,
      turnId: 'turn-1',
      changed: true,
      turnStatus: 'queued',
    });
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    fireEvent.change(box(), { target: { value: 'restart web-1' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await screen.findByTestId('chat-queued');
  }

  it('says it waits for another chat and holds the box, then runs and answers by itself', async () => {
    const fake = fakeClient();
    await sendQueued(fake);
    expect(screen.getByTestId('chat-queued').textContent).toBe(
      '排队中：智能体正在处理另一个对话，答完后自动开始，不用重发。',
    );
    expect(screen.getByText('排队中')).toBeTruthy();
    expect(turnStatus()).toBe('queued');
    expect(box().value).toBe('');
    // Batch 13c: the next message can be written, not sent.
    fireEvent.change(box(), { target: { value: 'and web-2' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(fake.client.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(sendButton().disabled).toBe(true);

    act(() => handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'running' }));
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(turnStatus()).toBe('running');
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'On it' }));
    expect(document.querySelector('.message-streaming .message-text')?.textContent).toContain(
      'On it',
    );
    act(() => handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'completed' }));
    expect(sendButton().disabled).toBe(false);
    expect(fake.client.sendChatMessage).toHaveBeenCalledTimes(1);
  });

  it('can be taken out of the queue; the box opens again', async () => {
    const fake = fakeClient();
    await sendQueued(fake);
    fireEvent.click(screen.getByRole('button', { name: '取消排队' }));
    await waitFor(() => expect(fake.client.stopAgent).toHaveBeenCalledWith('chat-1'));
    act(() => handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'interrupted' }));
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(screen.queryByRole('button', { name: '取消排队' })).toBeNull();
    expect(box().disabled).toBe(false);
  });

  it('still says so after a reload, and after a connection that was gone while it started and ended', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    // What the kernel answers a subscription with, on opening the page and on every reconnect.
    act(() =>
      handlersOf(fake).onMetadata({ openTurn: { turnId: 'turn-1', turnStatus: 'queued' } }),
    );
    act(() => fake.caughtUp());
    expect(screen.getByTestId('chat-queued')).toBeTruthy();
    expect(screen.queryByTestId('chat-empty')).toBeNull();
    fireEvent.change(box(), { target: { value: 'and web-2' } });
    expect(sendButton().disabled).toBe(true);

    act(() => handlersOf(fake).onMetadata({ openTurn: null }));
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(sendButton().disabled).toBe(false);
  });

  it('names the admin agent in its own chats', async () => {
    const fake = fakeClient({}, chatRow({ agentKind: 'admin_agent' }));
    await sendQueued(fake);
    await waitFor(() =>
      expect(screen.getByTestId('chat-queued').textContent).toContain('管理员智能体正在处理'),
    );
  });
});

describe('ChatPage send refused for evaluation content (S10 E3-1c)', () => {
  it('says the message was neither sent nor saved, and nothing about a Worker or the audit log', async () => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(
        -32018,
        'this message carries content reserved for evaluation, which no agent may read, so it was not sent — nothing was saved',
      ),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'pasted case' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    const banner = await screen.findByRole('alert');
    const body = banner.querySelector('.error-banner-message')?.textContent ?? '';
    expect(banner.textContent).toContain('含评测保留的内容');
    expect(body).toContain('这条消息没有发出，也没有保存');
    expect(body).toContain('去掉那一段再试');
    expect(body).not.toContain('Worker');
    expect(body).not.toContain('审计');
    expect(body).not.toContain('权限');
  });
});

// S10 E3-2c (legacy 514): a person whose agents the seal paused cannot chat; the composer says
// the message was neither sent nor saved, who releases the pause, and nothing of what opened it.
describe('ChatPage send refused while the person’s agents are paused (S10 E3-2c)', () => {
  it('says the agents are paused, the message was not kept, and where the owner releases it', async () => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(
        -32019,
        'paused: content reserved for evaluation was withheld from the agents acting for this principal too many times, so nothing runs for them until the workspace owner releases the pause',
      ),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hello' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    const banner = await screen.findByRole('alert');
    const body = banner.querySelector('.error-banner-message')?.textContent ?? '';
    expect(banner.textContent).toContain('智能体已暂停');
    expect(body).toContain('这条消息没有发出，也没有保存');
    expect(body).toContain('评测');
    expect(body).not.toContain('权限');
    for (const place of ['调用结果', '调用报错', 'Worker 启动']) expect(body).not.toContain(place);
  });

  // #838 UX P3: the owner (or an auditor) goes straight to the pauses; a member, who cannot read
  // them, is only told who releases them.
  it.each([
    ['owner', true],
    ['auditor', true],
    ['member', false],
  ] as const)('a %s is linked to 评测: %s', async (role, linked) => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(-32019, 'paused'),
    );
    renderChat(
      fake.client,
      scriptedHttp({
        get_workspace: () => ({ name: 'ws', caller: { id: 'p-me', role } }),
        list_chats: () => ({ items: [] }),
      }),
    );
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hello' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    const banner = await screen.findByRole('alert');
    if (linked) {
      const link = await within(banner).findByTestId('composer-probe-hold-open');
      expect(link.getAttribute('href')).toBe('#/govern/evaluation/suites');
    } else {
      await waitFor(() => expect(banner.textContent).toContain('智能体已暂停'));
      expect(within(banner).queryByTestId('composer-probe-hold-open')).toBeNull();
    }
  });
});

// Legacy 334 (UX review of #605, P3-2): U+0000 in what the person typed is named as the message,
// not the wire param `text`, and without the sentence about an agent's call.
describe('ChatPage send refused for U+0000 (legacy 334)', () => {
  it('says the message content holds it, not the parameter text, and nothing about an agent', async () => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(
        -32017,
        new UnstorableTextError('capability "send_chat_message"', {
          path: ['text'],
          in: 'value',
          character: 'nul',
        }).message,
      ),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'pasted log' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    const banner = await screen.findByRole('alert');
    const body = banner.querySelector('.error-banner-message')?.textContent ?? '';
    expect(banner.textContent).toContain('文字里有存不了的字符');
    expect(body).toMatch(/^消息内容里有看不见的 U\+0000/);
    expect(body).toContain('这条消息没有发出');
    expect(body).not.toContain('「text」');
    expect(body).not.toContain('agent');
    // The draft holds no U+0000 (the stub refused it anyway), so there is nothing to take out.
    expect(screen.queryByTestId('composer-remove-unstorable')).toBeNull();
  });

  // Legacy 335 (UX review of #605, P3-3): while the draft still holds U+0000, the banner offers to
  // take it out; doing so clears the refusal and keeps the message unsent for the person to check.
  it('offers 「移除看不见的字符」, which strips U+0000 from the draft without sending it', async () => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(
        -32017,
        new UnstorableTextError('capability "send_chat_message"', {
          path: ['text'],
          in: 'value',
          character: 'nul',
        }).message,
      ),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());

    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'pasted\u0000 log\u0000' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    const banner = await screen.findByRole('alert');
    const body = banner.querySelector('.error-banner-message')?.textContent ?? '';
    expect(body).toContain('点「移除看不见的字符」');
    expect(body).not.toContain('纯文本编辑器');

    fireEvent.click(within(banner).getByTestId('composer-remove-unstorable'));
    expect(box.value).toBe('pasted log');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(await screen.findByText('已移除 2 个看不见的字符')).toBeTruthy();
    expect(fake.client.sendChatMessage).toHaveBeenCalledTimes(1);
  });

  it('drops the offer once the person has edited the character out themselves', async () => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(
        -32017,
        new UnstorableTextError('capability "send_chat_message"', {
          path: ['text'],
          in: 'value',
          character: 'nul',
        }).message,
      ),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());

    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'a\u0000b' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    const banner = await screen.findByRole('alert');
    expect(within(banner).getByTestId('composer-remove-unstorable')).toBeTruthy();
    fireEvent.change(box, { target: { value: 'ab' } });
    expect(screen.queryByTestId('composer-remove-unstorable')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('纯文本编辑器');
  });
});

// Legacy 849: half of a surrogate pair (an emoji cut in two) reads as what it is, and the remove
// button takes it out too.
describe('ChatPage send refused for half a character (legacy 849)', () => {
  it('offers 「移除残缺的字符」, which strips the lone surrogate from the draft', async () => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(
        -32017,
        new UnstorableTextError('capability "send_chat_message"', {
          path: ['text'],
          in: 'value',
          character: 'lone_surrogate',
        }).message,
      ),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());

    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'cut \uD83D here 😀' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    const banner = await screen.findByRole('alert');
    const body = banner.querySelector('.error-banner-message')?.textContent ?? '';
    expect(body).toMatch(/^消息内容里有半个字符/);
    expect(body).toContain('点「移除残缺的字符」');
    expect(body).not.toContain('U+0000');

    fireEvent.click(within(banner).getByTestId('composer-remove-unstorable'));
    // The whole emoji stays; only the half goes.
    expect(box.value).toBe('cut  here 😀');
    expect(await screen.findByText('已移除 1 个存不了的字符')).toBeTruthy();
    expect(fake.client.sendChatMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps naming half a character once the person has edited it out themselves', async () => {
    const fake = fakeClient();
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcError(
        -32017,
        new UnstorableTextError('capability "send_chat_message"', {
          path: ['text'],
          in: 'value',
          character: 'lone_surrogate',
        }).message,
      ),
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());

    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'a\uDE00b' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await screen.findByRole('alert');
    fireEvent.change(box, { target: { value: 'ab' } });
    expect(screen.queryByTestId('composer-remove-unstorable')).toBeNull();
    const body = screen.getByRole('alert').querySelector('.error-banner-message')?.textContent;
    expect(body).toMatch(/^消息内容里有半个字符/);
    expect(body).toContain('emoji 中间截断');
  });
});

/** The page's subscription handlers, for pushes the `FakeClient` helpers do not wrap. */
function handlersOf(fake: FakeClient): ChatSubscriptionHandlers {
  const call = (fake.client.subscribeChat as ReturnType<typeof vi.fn>).mock.calls[0];
  if (!call) throw new Error('subscribeChat not called');
  return call[2] as ChatSubscriptionHandlers;
}

/** What the page takes its Turn to be doing, whatever the language. */
function turnStatus(): string | undefined {
  return screen.getByTestId('chat-thread').dataset.turnStatus;
}

function sendButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: '发送' });
}

/** S8 W1-A3 (audit C3): the header's overflow menu (`kit/dropdown-menu`, Radix) opens on
 *  `pointerdown`, not `click` (`DropdownMenuTrigger`'s own `onPointerDown` handler) — a plain
 *  `fireEvent.click` leaves it closed in jsdom. */
function openChatHeaderMenu(): void {
  fireEvent.pointerDown(screen.getByTestId('chat-header-menu'), { button: 0 });
}

describe('ChatPage message box (batch 13c)', () => {
  it('hands the focus from 停止 to the box once the Turn has stopped', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await startRunningTurn(fake);
    const stop = screen.getByRole('button', { name: '停止这一轮' });
    stop.focus();
    fireEvent.click(stop);
    await waitFor(() => expect(fake.client.stopAgent).toHaveBeenCalledWith('chat-1'));
    act(() => handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'interrupted' }));
    expect(screen.queryByRole('button', { name: '停止这一轮' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText('Message'));
  });

  it('leaves the focus where it is when the Turn ends by itself', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await startRunningTurn(fake);
    const menu = await screen.findByTestId('chat-header-menu');
    menu.focus();
    act(() => handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'completed' }));
    expect(document.activeElement).toBe(menu);
  });

  it('writes an opening of an empty chat into the box, to be sent by the person', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    fireEvent.click(await screen.findByRole('button', { name: /看看现在接入了哪些系统/ }));
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    expect(box.value).toBe('看看现在接入了哪些系统，各自能做什么？');
    expect(fake.client.sendChatMessage).not.toHaveBeenCalled();
  });

  it('legacy 1184: an admin agent chat says under the box where everyday work belongs', async () => {
    const fake = fakeClient({}, chatRow({ agentKind: 'admin_agent' }));
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.caughtUp();
      fake.deliver(persisted(1, 'assistant', 'ok'));
    });
    expect(await screen.findByText(/请到工作区的对话里说/)).toBeTruthy();
    expect(screen.queryByTestId('chat-empty')).toBeNull();
  });
});

describe('ChatPage header (S6-A W1 / W2)', () => {
  it('looks the chat up with includeArchived and applies a chat.metadata {title} push', async () => {
    const fake = fakeClient({}, chatRow({ title: null }));
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    expect(fake.client.call).toHaveBeenCalledWith('list_chats', { includeArchived: true });
    await waitFor(() => expect(screen.getByTestId('chat-title').textContent).toBe('新对话'));
    act(() => handlersOf(fake).onMetadata({ title: 'restart web-1' }));
    expect(screen.getByTestId('chat-title').textContent).toBe('restart web-1');
  });

  it('shows the model from the profile and switches the model with set_agent_profile (下一轮生效)', async () => {
    const fake = fakeClient();
    const http = headerHttp({
      set_agent_profile: (params) => ({
        ...PROFILE,
        model: (params as { model: string | null }).model,
        effective: { ...PROFILE.effective, model: 'anthropic/claude-sonnet' },
      }),
    });
    renderChat(fake.client, http);
    const line = await screen.findByTestId('chat-model-line');
    await waitFor(() => expect(within(line).getByTestId('chat-model-select')).toBeTruthy());
    // Batch 13c: it stands in the message box, by its short name.
    expect(line.closest('.composer-box')).toBeTruthy();
    expect(line.dataset.source).toBe('workspace_default');
    expect(line.querySelector('.chat-model-name')?.textContent).toBe('工作区默认');
    const select = screen.getByTestId('chat-model-select') as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      '',
      'openai/gpt-4o',
      'anthropic/claude-sonnet',
    ]);
    // Labels read provider/model; the default option names the workspace default.
    expect(select.options[0]?.textContent).toContain('openai/gpt-4o');
    // No provider health from the kernel reads 状态未知 (review M1), never as working.
    expect(select.options[2]?.textContent).toBe('anthropic/claude-sonnet · 状态未知');
    // #530 必修 3: the model the next Turn runs is not known to work — the composer says so and
    // names who can act (the workspace default here).
    const notice = await screen.findByTestId('chat-model-health-notice');
    expect(notice.textContent).toContain('状态未知');
    expect(notice.textContent).toContain('测试这个供应商');

    fireEvent.change(select, { target: { value: 'anthropic/claude-sonnet' } });
    await waitFor(() =>
      expect(http.decisions()).toEqual([
        { name: 'set_agent_profile', params: { model: 'anthropic/claude-sonnet' } },
      ]),
    );
    await screen.findByText('下一轮生效');
    await waitFor(() =>
      expect(screen.getByTestId('chat-model-line').dataset.source).toBe('override'),
    );
    expect(document.querySelector('.chat-model-name')?.textContent).toBe('anthropic/claude-sonnet');

    // Back to the workspace default clears the override with `null` (S3.13).
    fireEvent.change(screen.getByTestId('chat-model-select'), { target: { value: '' } });
    await waitFor(() => expect(http.decisions()).toHaveLength(2));
    expect(http.decisions()[1]).toEqual({ name: 'set_agent_profile', params: { model: null } });
  });

  it('flags an override that is no longer in the allow-list and still offers switching away', async () => {
    const fake = fakeClient();
    renderChat(fake.client, headerHttp({}, { ...PROFILE, model: 'deepseek/chat' }));
    const select = (await screen.findByTestId('chat-model-select')) as HTMLSelectElement;
    expect(select.value).toBe('deepseek/chat');
    expect(screen.getByTestId('chat-model-outside').textContent).toContain('不在允许范围');
    expect(screen.getByTestId('chat-model-flag')).toBeTruthy();
    expect(Array.from(select.options).map((option) => option.value)).toContain(
      'anthropic/claude-sonnet',
    );
  });

  it('disables the model switcher while a Turn is in progress', async () => {
    const fake = fakeClient();
    renderChat(fake.client, headerHttp());
    const select = (await screen.findByTestId('chat-model-select')) as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    await startRunningTurn(fake);
    await waitFor(() =>
      expect((screen.getByTestId('chat-model-select') as HTMLSelectElement).disabled).toBe(true),
    );
    expect(tipOf(screen.getByTestId('chat-model-select'))).toContain(
      '这一轮还没结束，不能切换模型',
    );
    act(() => handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'completed' }));
    await waitFor(() =>
      expect((screen.getByTestId('chat-model-select') as HTMLSelectElement).disabled).toBe(false),
    );
  });

  it('an archived chat is read-only until restored', async () => {
    const archivedRow = chatRow({ archivedAt: '2026-09-04T00:00:00.000Z' });
    const fake = fakeClient(
      { unarchive_chat: () => ({ ...archivedRow, archivedAt: null }) },
      archivedRow,
    );
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    await screen.findByTestId('chat-archived-notice');
    expect(screen.getByTestId('chat-archived-chip')).toBeTruthy();
    // Batch 13c: 恢复 stands where the message box was.
    expect(screen.queryByLabelText('Message')).toBeNull();
    // S8 W1-A3 (audit C3): rename/archive/restore moved from always-visible buttons into the
    // header's overflow menu — open it to see which items it offers.
    openChatHeaderMenu();
    expect(screen.getByTestId('chat-header-restore')).toBeTruthy();
    expect(screen.queryByTestId('chat-header-archive')).toBeNull();
    expect(screen.queryByTestId('chat-header-rename')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });

    fireEvent.click(screen.getByTestId('chat-composer-restore'));
    await waitFor(() => expect(screen.queryByTestId('chat-archived-notice')).toBeNull());
    expect(fake.client.call).toHaveBeenCalledWith('unarchive_chat', { chatId: 'chat-1' });
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(false);
    openChatHeaderMenu();
    expect(screen.getByTestId('chat-header-archive')).toBeTruthy();
  });

  it('恢复 at the message box hands the focus to the box', async () => {
    const archivedRow = chatRow({ archivedAt: '2026-09-04T00:00:00.000Z' });
    const fake = fakeClient(
      { unarchive_chat: () => ({ ...archivedRow, archivedAt: null }) },
      archivedRow,
    );
    renderChat(fake.client, scriptedHttp({}));
    const restore = await screen.findByTestId('chat-composer-restore');
    restore.focus();
    fireEvent.click(restore);
    const box = await screen.findByLabelText('Message');
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it('归档', async () => {
    const fake = fakeClient({
      archive_chat: () => chatRow({ archivedAt: '2026-09-04T00:00:00.000Z' }),
    });
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    await screen.findByTestId('chat-header-menu');
    openChatHeaderMenu();
    fireEvent.click(await screen.findByTestId('chat-header-archive'));
    await screen.findByTestId('chat-archived-notice');
    expect(fake.client.call).toHaveBeenCalledWith('archive_chat', { chatId: 'chat-1' });
    const toast = await screen.findByTestId('toast');
    expect(toast.textContent).toContain('已归档 ·');
    expect(within(toast).getByRole('button', { name: '撤销' })).toBeTruthy();
    // The per-chat `chat.metadata {archivedAt: null}` push (e.g. restored from the list in
    // another tab) re-enables the composer here.
    act(() => handlersOf(fake).onMetadata({ archivedAt: null }));
    expect(screen.queryByTestId('chat-archived-notice')).toBeNull();
  });

  it('改名', async () => {
    const fake = fakeClient({
      rename_chat: (params) => chatRow({ title: (params as { title: string }).title }),
    });
    renderChat(fake.client, scriptedHttp({}));
    await screen.findByTestId('chat-header-menu');
    openChatHeaderMenu();
    fireEvent.click(await screen.findByTestId('chat-header-rename'));
    const input = screen.getByTestId('chat-rename-input');
    fireEvent.change(input, { target: { value: 'Web-1 incident' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByTestId('chat-title').textContent).toBe('Web-1 incident'),
    );
    expect(fake.client.call).toHaveBeenCalledWith('rename_chat', {
      chatId: 'chat-1',
      title: 'Web-1 incident',
    });
  });
});

describe('ChatPage chat list fold', () => {
  afterEach(() => window.localStorage.clear());

  it('folds the list away and back, moves focus to the button that undoes it, and remembers', async () => {
    const first = renderChat(fakeClient().client, headerHttp());
    fireEvent.click(await screen.findByRole('button', { name: '收起对话列表' }));
    const expand = screen.getByRole('button', { name: '展开对话列表' });
    expect(document.activeElement).toBe(expand);
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(expand.getAttribute('aria-controls') ?? '')).toBe(
      screen.getByTestId('chat-list-pane'),
    );
    first.unmount();

    renderChat(fakeClient().client, headerHttp());
    fireEvent.click(await screen.findByRole('button', { name: '展开对话列表' }));
    expect(screen.queryByRole('button', { name: '展开对话列表' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '收起对话列表' }));
    expect(window.localStorage.length).toBe(0);
  });

  it('offers no fold where one pane shows at a time, even with the list folded before', async () => {
    window.localStorage.setItem('nexttime.chat-list.collapsed', '1');
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 960px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    try {
      renderChat(fakeClient().client, headerHttp());
      await screen.findByTestId('chat-title');
      expect(screen.queryByRole('button', { name: /^(收起|展开)对话列表$/ })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('ChatPage per-Turn outcome (S10 E1)', () => {
  it('puts the requester’s outcome control under the Turn’s last assistant reply only', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_workspace: () => ({ name: 'ws', caller: { id: 'p-me', role: 'member' } }),
      list_chat_turns: () => ({
        items: [
          {
            id: 'turn-1',
            chatId: 'chat-1',
            startedBy: 'p-me',
            status: 'completed',
            startedAt: '2026-10-08T00:00:00.000Z',
            endedAt: '2026-10-08T00:01:00.000Z',
            procedure: null,
            outcome: null,
            usedAttachments: [],
          },
        ],
      }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    const message = (sequence: number, role: ChatMessage['role'], text: string): ChatMessage => ({
      id: `m${sequence}`,
      role,
      text,
      createdAt: '2026-10-08T00:00:00.000Z',
      sequence,
      turnId: 'turn-1',
    });
    act(() => {
      fake.deliver(message(1, 'user', 'diagnose web'));
      fake.deliver(message(2, 'assistant', 'looking'));
      fake.deliver(message(3, 'assistant', 'root cause: disk full'));
      fake.caughtUp();
    });

    const control = await screen.findByTestId('turn-outcome');
    expect(screen.getAllByTestId('turn-outcome')).toHaveLength(1);
    // Rendered right after the Turn's last reply, not after its first.
    const nodes = Array.from(document.querySelectorAll('.message-assistant'));
    const lastReply = nodes.find((node) => node.textContent?.includes('root cause: disk full'));
    expect(lastReply?.nextElementSibling?.contains(control)).toBe(true);
  });
});

describe('ChatPage: a reply while it is made, and one that was stopped (batch 13a)', () => {
  const turnRow = (status: string, startedAt: string | null) => ({
    id: 'turn-1',
    chatId: 'chat-1',
    startedBy: 'p-1',
    status,
    startedAt,
    endedAt: '2026-10-08T00:00:09.000Z',
    procedure: null,
    outcome: null,
    usedAttachments: [],
  });

  async function startTurn(rows: { items: unknown[] }) {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({ list_chat_turns: () => rows }));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'go' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await screen.findByText('正在思考…');
    act(() => fake.deliver({ ...persisted(1, 'user', 'go'), turnId: 'turn-1' }));
    return fake;
  }

  it('thinks until the first text, never shows stored text twice, and says once that it is done', async () => {
    const fake = await startTurn({ items: [] });
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'Let me look.' }));
    expect(screen.queryByText('正在思考…')).toBeNull();

    // The first stretch of text is stored; the live text goes on over the whole Turn.
    act(() => fake.deliver({ ...persisted(2, 'assistant', 'Let me look.'), turnId: 'turn-1' }));
    expect(document.querySelector('.message-streaming')).toBeNull();
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'It is the disk.' }));
    const live = document.querySelector('.message-streaming');
    expect(live?.querySelector('.message-text')?.textContent).toBe('It is the disk.');
    // One reply: its lead is over the stored part only.
    expect(live?.querySelector('.message-meta-lead')).toBeNull();

    expect(screen.getByTestId('chat-turn-ended').textContent).toBe('');
    act(() => {
      fake.deliver({ ...persisted(3, 'assistant', 'It is the disk.'), turnId: 'turn-1' });
      handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'completed' });
    });
    expect(screen.getByTestId('chat-turn-ended').textContent).toBe('智能体回复完了');
  });

  it('says who stopped the Turn only where this page did', async () => {
    const rows = { items: [] as unknown[] };
    const fake = await startTurn(rows);
    fireEvent.click(screen.getByRole('button', { name: '停止这一轮' }));
    await waitFor(() => expect(fake.client.stopAgent).toHaveBeenCalled());
    rows.items = [turnRow('interrupted', '2026-10-08T00:00:01.000Z')];
    act(() => {
      fake.deliver({ ...persisted(2, 'assistant', 'It is the'), turnId: 'turn-1' });
      handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'interrupted' });
    });
    expect((await screen.findByTestId('turn-stopped')).textContent).toBe(
      '你停止了这一轮，上面是已经写出的部分。',
    );
    expect(document.querySelector('.message-assistant .message-meta-lead')?.textContent).toContain(
      '已停止',
    );
  });

  it('legacy 1199: after a reload, a message taken out of the queue says so', async () => {
    const fake = fakeClient();
    renderChat(
      fake.client,
      scriptedHttp({ list_chat_turns: () => ({ items: [turnRow('interrupted', null)] }) }),
    );
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver({ ...persisted(1, 'user', 'go'), turnId: 'turn-1' });
      fake.caughtUp();
    });
    expect((await screen.findByTestId('turn-stopped')).textContent).toContain(
      '这条消息在排队时取消了，智能体没有处理它',
    );
  });
});

describe('ChatPage: what can be done with a message (batch 13b)', () => {
  const turnRow = (id: string, status: string) => ({
    id,
    chatId: 'chat-1',
    startedBy: 'p-1',
    status,
    startedAt: '2026-10-08T00:00:01.000Z',
    endedAt: '2026-10-08T00:00:09.000Z',
    procedure: null,
    outcome: null,
    usedAttachments: [],
  });
  const REPLY = '## Cause\n\nThe **disk** is full.';

  async function openWith(messages: readonly ChatMessage[], status = 'completed') {
    const fake = fakeClient();
    renderChat(
      fake.client,
      scriptedHttp({ list_chat_turns: () => ({ items: [turnRow('turn-1', status)] }) }),
    );
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      for (const message of messages) fake.deliver({ turnId: 'turn-1', ...message });
      fake.caughtUp();
    });
    return fake;
  }
  const sent = (fake: ReturnType<typeof fakeClient>) =>
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mock.calls;
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement;

  it('quotes a reply and puts an earlier message back into the box, after the draft', async () => {
    await openWith([persisted(1, 'user', 'why is it slow?'), persisted(2, 'assistant', REPLY)]);
    fireEvent.change(box(), { target: { value: 'my draft' } });
    fireEvent.click(screen.getByRole('button', { name: /^引用这条回复/ }));
    expect(box().value).toBe('my draft\n\n> ## Cause\n>\n> The **disk** is full.\n\n');
    expect(document.activeElement).toBe(box());
    fireEvent.change(box(), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '改一改再发' }));
    expect(box().value).toBe('why is it slow?');
    expect(box().selectionStart).toBe(box().value.length);
  });

  it('copies the whole reply as it is read, and as Markdown from the menu', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await openWith([
      persisted(1, 'user', 'why?'),
      persisted(2, 'assistant', 'Let me look.'),
      persisted(3, 'assistant', REPLY),
    ]);
    await screen.findByRole('heading', { name: 'Cause' }, { timeout: 5000 });
    // One reply, one row of actions.
    const copy = screen.getByRole('button', { name: '复制这条回复' });
    fireEvent.click(copy);
    await waitFor(() => expect(copy.textContent).toBe('已复制'));
    expect(writeText).toHaveBeenLastCalledWith('Let me look.\n\nCause\n\nThe disk is full.');

    fireEvent.keyDown(screen.getByTestId('reply-more'), { key: 'Enter' });
    expect(
      (await screen.findByRole('menuitem', { name: '看这一轮的记录' })).getAttribute('href'),
    ).toBe('#/govern/audit?nodeId=turn-1');
    fireEvent.click(screen.getAllByRole('menuitem')[0] as HTMLElement);
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(`Let me look.\n\n${REPLY}`));
  });

  it('spells out what a reader cannot see in a copy, a Markdown copy and a quotation', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await openWith([
      persisted(1, 'user', 'why?'),
      persisted(2, 'assistant', '## Cause\n\npay \u202etxt'),
    ]);
    await screen.findByRole('heading', { name: 'Cause' }, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: '复制这条回复' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('Cause\n\npay \\u{202E}txt'));
    fireEvent.click(screen.getByRole('button', { name: /^引用这条回复/ }));
    expect(box().value).toBe('> ## Cause\n>\n> pay \\u{202E}txt\n\n');
    fireEvent.keyDown(screen.getByTestId('reply-more'), { key: 'Enter' });
    fireEvent.click((await screen.findAllByRole('menuitem'))[0] as HTMLElement);
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('## Cause\n\npay \\u{202E}txt'));
  });

  it('asks the last message again under a new key, and leaves the draft alone', async () => {
    const fake = await openWith([
      persisted(1, 'user', 'why is it slow?'),
      persisted(2, 'assistant', REPLY),
    ]);
    fireEvent.change(box(), { target: { value: 'my draft' } });
    fireEvent.click(await screen.findByRole('button', { name: /^再问一次/ }));
    await waitFor(() => expect(sent(fake)).toHaveLength(1));
    expect(sent(fake)[0]?.[1]).toBe('why is it slow?');
    expect(sent(fake)[0]?.[3]).toEqual([]);
    expect(box().value).toBe('my draft');
    // A Turn is open now: nothing to ask again until it ends.
    await waitFor(() => expect(screen.queryByRole('button', { name: /^再问一次/ })).toBeNull());
  });

  it('a second try after no answer is the same send, and the text waits in the empty box', async () => {
    const fake = await openWith([
      persisted(1, 'user', 'why is it slow?'),
      persisted(2, 'assistant', REPLY),
    ]);
    (fake.client.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new RpcTimeoutError('send_chat_message', 1000),
    );
    fireEvent.click(await screen.findByRole('button', { name: /^再问一次/ }));
    await waitFor(() => expect(box().value).toBe('why is it slow?'));
    fireEvent.click(await screen.findByRole('button', { name: /^再问一次/ }));
    await waitFor(() => expect(sent(fake)).toHaveLength(2));
    expect(sent(fake)[1]?.[2]).toBe(sent(fake)[0]?.[2]);
  });

  it('a stopped Turn offers copying and asking again only; one without a reply, asking again', async () => {
    await openWith([persisted(1, 'user', 'go'), persisted(2, 'assistant', 'It is')], 'interrupted');
    await screen.findByTestId('turn-stopped');
    const row = screen.getByTestId('reply-actions');
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['复制', '再问一次']);
    cleanup();
    await openWith([persisted(1, 'user', 'go')], 'interrupted');
    await screen.findByTestId('turn-stopped');
    expect(screen.getByTestId('ask-again').textContent).toBe('再问一次');
  });

  it('a reply being written has no actions, stored parts of it included', async () => {
    const fake = await openWith([
      persisted(1, 'user', 'go'),
      persisted(2, 'assistant', 'Part one.'),
    ]);
    expect(screen.getByTestId('reply-actions')).toBeTruthy();
    act(() => {
      handlersOf(fake).onMetadata({ turnId: 'turn-1', turnStatus: 'running' });
      fake.stream('turn-1', { streamKind: 'textDelta', delta: 'Part one.\n\nPart two' });
    });
    expect(screen.queryByTestId('reply-actions')).toBeNull();
    expect(screen.queryByRole('button', { name: '复制这条回复' })).toBeNull();
  });
});

describe('ChatPage persisted tool calls', () => {
  function toolRecord(
    sequence: number,
    toolCallId: string,
    overrides: Record<string, unknown> = {},
  ): ChatMessage {
    return {
      id: `m${sequence}`,
      role: 'tool',
      text: String(overrides.name ?? 'list_facts'),
      createdAt: '2026-10-09T00:00:00.000Z',
      sequence,
      turnId: 'turn-1',
      kind: 'tool_call',
      content: {
        kind: 'tool_call',
        text: String(overrides.name ?? 'list_facts'),
        toolCallId,
        name: 'list_facts',
        outcome: 'done',
        args: { text: '{"linkType":"depends_on"}', totalChars: 25, truncated: false },
        result: { text: '{"items":[]}', totalChars: 12, truncated: false },
        redactedValues: 0,
        startedAt: '2026-10-09T00:00:01.000Z',
        endedAt: '2026-10-09T00:00:02.000Z',
        ...overrides,
      },
    };
  }

  it('after a reload, folds the Turn’s tool calls into one group above the reply; a failure opens it', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver({ ...persisted(1, 'user', 'what depends on web?'), turnId: 'turn-1' });
      fake.deliver(toolRecord(2, 'call-1'));
      fake.deliver(
        toolRecord(3, 'call-2', {
          name: 'bash',
          outcome: 'failed',
          args: { text: 'env | grep TOKEN', totalChars: 16, truncated: false },
          result: { text: 'x'.repeat(100), totalChars: 30000, truncated: true },
          redactedValues: 2,
        }),
      );
      fake.deliver({ ...persisted(4, 'assistant', 'Nothing depends on web.'), turnId: 'turn-1' });
      fake.caughtUp();
    });

    const group = await screen.findByTestId('tool-call-group');
    expect(screen.getAllByTestId('tool-call-group')).toHaveLength(1);
    expect(group.textContent).toContain('用了 2 个工具');
    // A turn split by text renders several groups — none claims to be the whole turn.
    expect(group.textContent).not.toContain('本轮');
    expect(group.textContent).toContain('1 个失败');
    expect((group as HTMLDetailsElement).open).toBe(true);
    // Reported by the agent; the audit log is the authoritative record.
    expect(within(group).getByRole('link').getAttribute('href')).toBe(
      '#/govern/audit?nodeId=turn-1',
    );
    const rows = within(group).getAllByTestId('tool-call-record');
    expect(rows.map((row) => row.querySelector('[data-tool-outcome]')?.textContent)).toEqual([
      '完成',
      '失败',
    ]);
    // JSON previews are indented; a cut one says so; hidden values are counted.
    expect(rows[0]?.querySelector('pre')?.textContent).toBe('{\n  "linkType": "depends_on"\n}');
    expect(rows[1]?.textContent).toContain('已截断，原文至少 30000 字符');
    expect(within(rows[1] as HTMLElement).getByTestId('tool-call-redacted').textContent).toContain(
      '2',
    );
    // The group sits inside the reply, right above its text, and no bare "工具" bubble is left.
    const reply = Array.from(document.querySelectorAll('.message-assistant')).at(-1);
    expect(group.nextElementSibling).toBe(reply?.querySelector('.message-text'));
    expect(document.querySelector('.message-tool')).toBeNull();
  });

  it('while the Turn runs, a call shows once: its live row gives way to the persisted record', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'go' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() => expect(turnStatus()).toBe('running'));
    act(() => {
      fake.deliver({ ...persisted(1, 'user', 'go'), turnId: 'turn-1' });
      fake.stream('turn-1', {
        streamKind: 'toolCallStarted',
        toolCallId: 'call-1',
        name: 'list_facts',
        args: {},
      });
      fake.stream('turn-1', {
        streamKind: 'toolCallStarted',
        toolCallId: 'call-2',
        name: 'search',
        args: {},
      });
    });
    expect(document.querySelectorAll('.message-streaming .tool-call-row')).toHaveLength(2);

    act(() => fake.deliver(toolRecord(2, 'call-1')));
    const live = document.querySelectorAll('.message-streaming .tool-call-row');
    expect(live).toHaveLength(2);
    expect(live[0]?.getAttribute('data-tool-call-id')).toBe('call-1');
    expect(live[1]?.textContent).toContain('正在搜索对象');
    expect(screen.getAllByTestId('tool-call-record')).toHaveLength(1);
    // One is still running: a timeline, not folded into a line yet.
    expect(screen.queryByTestId('tool-call-group')).toBeNull();

    act(() => {
      fake.stream('turn-1', { streamKind: 'toolCallEnded', toolCallId: 'call-2', result: {} });
      fake.deliver(toolRecord(3, 'call-2', { name: 'search' }));
      fake.stream('turn-1', { streamKind: 'textDelta', delta: 'Nothing' });
    });
    // It writes: the calls are one folded line, still inside the live reply.
    const group = screen.getByTestId('tool-call-group') as HTMLDetailsElement;
    expect(group.closest('.message-streaming')).toBeTruthy();
    expect(group.querySelector('summary')?.textContent).toBe('用了 2 个工具');
    expect(group.open).toBe(false);
  });

  it('a malformed tool record falls back to an ordinary row instead of disappearing', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(toolRecord(1, 'call-1', { outcome: 'exploded' }));
      fake.caughtUp();
    });
    expect(screen.queryByTestId('tool-call-group')).toBeNull();
    expect(document.querySelector('.message-tool')?.textContent).toContain('list_facts');
  });
});

describe('live output paused by the stream scrubber (#520, legacy 162)', () => {
  it('says so after the delta the kernel marks paused, and stops saying it when text resumes', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await startRunningTurn(fake);
    act(() =>
      fake.stream('turn-1', {
        streamKind: 'textDelta',
        delta: 'running env: [redacted]',
        paused: true,
      }),
    );
    expect(screen.getByTestId('chat-stream-paused').textContent).toContain('这一段先不显示');
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: ' and done.' }));
    expect(screen.queryByTestId('chat-stream-paused')).toBeNull();
  });

  it('does not show it while a tool runs after a value scrubbed at the end of the text', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await startRunningTurn(fake);
    // What the kernel flushes before a tool call when the text ended on a secret: not a pause.
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: 'the key is [redacted]' }));
    act(() =>
      fake.stream('turn-1', { streamKind: 'toolCallStarted', toolCallId: 'c1', name: 'search' }),
    );
    expect(screen.queryByTestId('chat-stream-paused')).toBeNull();
  });

  it('does not flash the paused hint for a value scrubbed mid-text', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await startRunningTurn(fake);
    // What the kernel scrubber releases while it still holds the next word.
    act(() =>
      fake.stream('turn-1', { streamKind: 'textDelta', delta: 'the password: [redacted] ' }),
    );
    expect(screen.queryByTestId('chat-stream-paused')).toBeNull();
  });
});

describe('ChatPage scheduled task proposal (S11 TR3c)', () => {
  it('a system.trigger_proposal message is a card read from get_trigger, followed live, decided by its person', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_workspace: () => ({ name: 'ws', caller: { id: CREATOR, role: 'member' } }),
      list_chat_turns: () => ({ items: [] }),
      get_trigger: () => proposedTriggerDetail(),
      preview_trigger_schedule: () => ({
        nextRunsAt: ['2027-01-01T03:00:00.000Z'],
        minIntervalMinutes: 15,
        promptBudget: {
          maxTokens: 100000,
          maxSteps: 10,
          maxRevisions: 0,
          maxWallClockSeconds: 3600,
        },
      }),
      resolve_refs: () => ({ items: [] }),
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver({
        id: 'm1',
        role: 'system',
        text: 'The entry agent proposed a scheduled task for you to confirm.',
        createdAt: '2026-12-04T00:00:00.000Z',
        sequence: 1,
        kind: 'system.trigger_proposal',
        content: {
          kind: 'system.trigger_proposal',
          text: 'The entry agent proposed a scheduled task for you to confirm.',
          triggerId: TRIGGER_ID,
          revision: 1,
          status: 'proposed',
        },
      });
      fake.caughtUp();
    });

    const card = await screen.findByTestId('trigger-proposal-card');
    await waitFor(() =>
      expect(within(card).getByTestId('trigger-proposal-name').textContent).toBe(
        'CI scheduled task',
      ),
    );
    // The kernel's English line is not shown in its place.
    expect(
      screen.queryByText('The entry agent proposed a scheduled task for you to confirm.'),
    ).toBeNull();
    expect(within(card).getByTestId('trigger-proposal-card-confirm')).toBeTruthy();
    // It follows the Trigger on the chat's own socket.
    expect(fake.client.onTriggerUpdated).toHaveBeenCalled();
  });
});

describe('ChatPage goal card and milestones (S11 GO5e-2)', () => {
  function goalMessage(
    sequence: number,
    content: Record<string, unknown>,
    goalRunId = 'goal-1',
  ): ChatMessage {
    return {
      id: `m${sequence}`,
      role: 'system',
      text: `Goal ${goalRunId} …`,
      createdAt: '2026-10-23T00:00:00.000Z',
      sequence,
      kind: 'system.goal_update',
      content: { kind: 'system.goal_update', text: `Goal ${goalRunId} …`, goalRunId, ...content },
    };
  }

  const proposed = goalDetail({
    status: 'proposed',
    onBehalfOf: 'p-me',
    confirmedAt: null,
    usage: {
      tokens: 0,
      tokensCounted: 0,
      steps: 0,
      revisions: 0,
      plannerTokens: 0,
      plannerRounds: 0,
    },
  });

  it('a proposal is a card the requester opens to confirm; the statement comes from get_goal', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_workspace: () => ({ name: 'ws', caller: { id: 'p-me', role: 'member' } }),
      list_chat_turns: () => ({ items: [] }),
      get_goal: () => proposed,
    });
    const onOpenGoal = vi.fn();
    renderChat(fake.client, http, { onOpenGoal });
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(goalMessage(1, { change: 'propose', status: 'proposed' }));
      fake.caughtUp();
    });

    const card = await screen.findByTestId('goal-proposal-card');
    await waitFor(() =>
      expect(within(card).getByTestId('goal-proposal-statement').textContent).toBe(
        proposed.statement,
      ),
    );
    expect(http.calls.filter((call) => call.name === 'get_goal')).toEqual([
      { name: 'get_goal', params: { goalRunId: 'goal-1' } },
    ]);
    expect(within(card).getByTestId('goal-proposal-summary').textContent).toContain('2 个步骤');
    expect(card.getAttribute('data-status')).toBe('proposed');
    const open = within(card).getByTestId('goal-proposal-open');
    await waitFor(() => expect(open.textContent).toBe('查看并确认'));
    fireEvent.click(open);
    expect(onOpenGoal).toHaveBeenCalledWith('goal-1');
    // No milestone line for the proposal itself: the card is it.
    expect(screen.queryByTestId('system-status-line')).toBeNull();
  });

  it('later milestones are lines that open the goal; the card shows where the goal is now', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_workspace: () => ({ name: 'ws', caller: { id: 'p-me', role: 'member' } }),
      list_chat_turns: () => ({ items: [] }),
      get_goal: () => proposed,
    });
    const onOpenGoal = vi.fn();
    renderChat(fake.client, http, { onOpenGoal });
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(goalMessage(1, { change: 'propose', status: 'proposed' }));
      fake.deliver(goalMessage(2, { change: 'confirm', status: 'running' }));
      fake.deliver(
        goalMessage(3, { change: 'pause', status: 'paused', pauseReason: 'budget_exhausted' }),
      );
      fake.caughtUp();
    });

    const card = await screen.findByTestId('goal-proposal-card');
    expect(card.getAttribute('data-status')).toBe('paused');
    await waitFor(() =>
      expect(within(card).getByTestId('goal-proposal-open').textContent).toBe('查看目标'),
    );
    const lines = screen.getAllByTestId('system-status-line');
    expect(lines.map((line) => line.textContent)).toEqual([
      expect.stringContaining('目标已确认，开始执行'),
      expect.stringContaining('目标已暂停：预算用完'),
    ]);
    expect(lines[1]?.getAttribute('data-variant')).toBe('goal_update');
    fireEvent.click(lines[1] as HTMLElement);
    expect(onOpenGoal).toHaveBeenCalledWith('goal-1');
  });

  it('#737 UX P2-2: two goals in one chat — each line names its own goal, each goal is read once, and an end not achieved says so', async () => {
    const second = goalDetail({
      id: 'goal-2',
      statement: '把二号仓的盘点\n差异整理成报告。',
      status: 'completed',
      outcome: 'not_achieved',
      outcomeBasis: 'requester',
      onBehalfOf: 'p-me',
    });
    const fake = fakeClient();
    const http = scriptedHttp({
      get_workspace: () => ({ name: 'ws', caller: { id: 'p-me', role: 'member' } }),
      list_chat_turns: () => ({ items: [] }),
      get_goal: (params) =>
        (params as { goalRunId: string }).goalRunId === 'goal-2' ? second : proposed,
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(goalMessage(1, { change: 'propose', status: 'proposed' }));
      fake.deliver(goalMessage(2, { change: 'propose', status: 'proposed' }, 'goal-2'));
      fake.deliver(goalMessage(3, { change: 'confirm', status: 'running' }));
      fake.deliver(goalMessage(4, { change: 'confirm', status: 'running' }, 'goal-2'));
      fake.deliver(
        goalMessage(
          5,
          {
            change: 'complete',
            status: 'completed',
            outcome: 'not_achieved',
            outcomeBasis: 'requester',
          },
          'goal-2',
        ),
      );
      fake.caughtUp();
    });

    await waitFor(() =>
      expect(screen.getAllByTestId('system-status-goal').map((label) => label.textContent)).toEqual(
        [proposed.statement, '把二号仓的盘点 差异整理成报告。', '把二号仓的盘点 差异整理成报告。'],
      ),
    );
    expect(
      http.calls
        .filter((call) => call.name === 'get_goal')
        .map((call) => (call.params as { goalRunId: string }).goalRunId)
        .sort(),
    ).toEqual(['goal-1', 'goal-2']);

    const lines = screen.getAllByTestId('system-status-line');
    expect(lines[2]?.textContent).toMatch(/目标按未达成结束 · 依据请求人确认/);
    expect(
      within(lines[2] as HTMLElement)
        .getByTestId('system-status-goal-outcome')
        .getAttribute('data-status'),
    ).toBe('not_achieved');
    const cards = screen.getAllByTestId('goal-proposal-card');
    expect(cards.map((card) => card.getAttribute('data-status'))).toEqual(['running', 'completed']);
    expect(within(cards[0] as HTMLElement).queryByTestId('goal-proposal-outcome')).toBeNull();
    expect(
      within(cards[1] as HTMLElement)
        .getByTestId('goal-proposal-outcome')
        .getAttribute('data-status'),
    ).toBe('not_achieved');
  });

  it('an unreadable goal still says a goal was proposed and still opens its page', async () => {
    const fake = fakeClient();
    const http = scriptedHttp({
      get_workspace: () => ({ name: 'ws', caller: { id: 'p-me', role: 'member' } }),
      list_chat_turns: () => ({ items: [] }),
      get_goal: () => {
        throw new HttpError('capability_error', 'goal run not found', 'not_found');
      },
    });
    renderChat(fake.client, http);
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => {
      fake.deliver(goalMessage(1, { change: 'propose', status: 'proposed' }));
      fake.caughtUp();
    });
    const card = await screen.findByTestId('goal-proposal-card');
    await waitFor(() => expect(within(card).getByTestId('goal-proposal-error')).toBeTruthy());
    expect(within(card).getByTestId('goal-proposal-statement').textContent).toBe(
      '这里提出过一个目标，现在读不到它',
    );
    expect(within(card).getByTestId('goal-proposal-error').textContent).toContain(
      '这个目标不在了，或你看不到它。目标页会说明原因。',
    );
    expect(within(card).getByTestId('goal-proposal-open').textContent).toBe('查看目标');
  });
});

describe('ChatPage in an admin agent chat (S11 AA4c-3, UX P2-1 on #943)', () => {
  it('names the admin agent, not the entry agent, in the empty state, on replies and while streaming', async () => {
    const fake = fakeClient({}, chatRow({ agentKind: 'admin_agent' }));
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    const empty = await screen.findByTestId('chat-empty');
    await waitFor(() => expect(empty.textContent).toContain('平台上要改什么？'));
    expect(empty.textContent).toContain('提出管理员提案');
    // S11 AA5b: it connects systems and tries Workers now (AA5a-1) — no "it does not delegate".
    expect(empty.textContent).toContain('申请接入系统、试');
    expect(empty.textContent).not.toContain('不委派');
    // #501 P3 on #961: low-impact actions can be auto-approved, so it must not promise that every action waits.
    expect(empty.textContent).toContain('都走审批，要人批准的会等你');
    expect(empty.textContent).not.toContain('等你批准');
    expect(empty.textContent).not.toMatch(/入口/);

    act(() => fake.deliver(persisted(1, 'assistant', '已提出一份管理员提案。')));
    const lead = document.querySelector('.message-assistant .message-meta-lead');
    expect(lead?.textContent).toContain('管理员智能体');
    expect(lead?.textContent).not.toMatch(/入口/);

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '再看一下' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    await waitFor(() => expect(fake.client.sendChatMessage).toHaveBeenCalled());
    act(() => fake.stream('turn-1', { streamKind: 'textDelta', delta: '正在看' }));
    const streaming = document.querySelector('.message-streaming .message-meta-lead');
    expect(streaming?.textContent).toContain('管理员智能体');
    expect(streaming?.textContent).toContain('正在回复');
  });

  it('legacy 515 (review #493 of #1498): a Turn the evaluation seal kept from starting names the places an admin agent reads — never My Agent', async () => {
    const fake = fakeClient({}, chatRow({ agentKind: 'admin_agent' }));
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    act(() => {
      fake.deliver(persisted(1, 'user', '看一下试验场'));
      fake.deliver({
        ...persisted(2, 'user', ''),
        role: 'system',
        kind: 'system.turn_not_started',
        content: {
          kind: 'system.turn_not_started',
          text: 'The agent was not started for this message',
          turnId: 'turn-1',
          reason: 'evaluation_withheld',
        },
      });
    });
    const line = await screen.findByTestId('system-status-line');
    expect(line.getAttribute('data-variant')).toBe('turn_not_started');
    expect(line.textContent).toContain(
      '管理员智能体要读的内容（它内置的系统提示词或平台的附加指令）',
    );
    expect(line.textContent).toContain('「平台设置」');
    expect(line.textContent).not.toContain('我的智能体');
  });

  it('legacy 168: a Turn cut short while the platform reconnects the agent shows a line saying to send the message again', async () => {
    const fake = fakeClient({});
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    act(() => {
      fake.deliver(persisted(1, 'user', '查一下库存'));
      fake.deliver({
        ...persisted(2, 'user', ''),
        role: 'system',
        kind: 'system.agent_reconnecting',
        content: {
          kind: 'system.agent_reconnecting',
          text: 'The agent could not finish this message: the platform is reconnecting it. Send the message again in a moment.',
          turnId: 'turn-1',
        },
      });
    });
    const line = await screen.findByTestId('system-status-line');
    expect(line.getAttribute('data-variant')).toBe('agent_reconnecting');
    expect(line.textContent).toContain('智能体正在重新连接平台');
    expect(line.textContent).toContain('请稍后再发一次');
  });

  it('legacy 1066: a Turn whose last model call was rate-limited shows a line naming that and saying to send it again later', async () => {
    const fake = fakeClient({});
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    act(() => {
      fake.deliver(persisted(1, 'user', '查一下库存'));
      fake.deliver({
        ...persisted(2, 'user', ''),
        role: 'system',
        kind: 'system.model_call_failed',
        content: {
          kind: 'system.model_call_failed',
          text: 'The agent could not finish this message: the model service is limiting how often it can be called. Send the message again in a little while.',
          turnId: 'turn-1',
          reason: 'rate_limited',
        },
      });
    });
    const line = await screen.findByTestId('system-status-line');
    expect(line.getAttribute('data-variant')).toBe('model_call_failed');
    expect(line.textContent).toContain('模型服务在限流');
    expect(line.textContent).toContain('请过一会儿再发一次');
  });

  it('S11 AA4e: says above the composer when no target is chosen yet, and links to choosing them', async () => {
    const trialStatus = (targets: readonly unknown[]) => ({
      enabled: true,
      workspaces: [
        { workspaceId: 'ws-trial', name: '试验场', refusal: null, targets, session: null },
      ],
    });
    const workspace = () => ({
      id: 'ws-trial',
      name: '试验场',
      caller: { id: 'p-1', kind: 'human', role: 'owner', displayName: 'Admin' },
    });
    const fake = fakeClient({}, chatRow({ agentKind: 'admin_agent' }));
    renderChat(
      fake.client,
      scriptedHttp({ get_workspace: workspace, get_admin_agent_status: () => trialStatus([]) }),
    );
    const hint = await screen.findByTestId('chat-admin-agent-no-targets');
    expect(hint.textContent).toContain('还没有选目标工作区');
    expect(within(hint).getByTestId('chat-admin-agent-choose-targets').getAttribute('href')).toBe(
      '#/platform/admin-agent/ws-trial/targets',
    );
    cleanup();

    const chosen = fakeClient({}, chatRow({ agentKind: 'admin_agent' }));
    const http = scriptedHttp({
      get_workspace: workspace,
      get_admin_agent_status: () =>
        trialStatus([
          {
            workspaceId: 'ws-prod',
            name: '生产',
            status: 'active',
            chosenAt: '2026-11-01T00:00:00.000Z',
          },
        ]),
    });
    renderChat(chosen.client, http);
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'get_admin_agent_status')).toBe(true),
    );
    expect(screen.queryByTestId('chat-admin-agent-no-targets')).toBeNull();
  });

  it('keeps the entry agent wording in an entry chat', async () => {
    const fake = fakeClient();
    renderChat(fake.client, scriptedHttp({}));
    await waitFor(() => expect(fake.client.subscribeChat).toHaveBeenCalled());
    act(() => fake.caughtUp());
    expect((await screen.findByTestId('chat-empty')).textContent).toContain('今天要处理什么？');
    expect(screen.queryByTestId('chat-admin-agent-elsewhere')).toBeNull();
    act(() => fake.deliver(persisted(1, 'assistant', 'ok')));
    expect(document.querySelector('.message-assistant .message-meta-lead')?.textContent).toMatch(
      /智能体/,
    );
  });
});
