// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeResult, SessionResult, WireUser } from './lib/auth-api.js';
import { HttpError } from './lib/http-client.js';

/** The kernel's own answer to `GET /api/auth/me` with no signed-in user (legacy 868). */
const SIGNED_OUT = new HttpError('capability_error', 'unauthorized', 'unauthorized');

/**
 * App.test.tsx: the two account-page flows the login page advertises and C1
 * (docs/console-completion-plan.md §2b) found unreachable — an API-key session setting a password
 * on 我的账户, and a cookie session binding a pre-existing API key there. Both go through the real
 * `App` → `useSessionMachine` (session/) → `Routed` (routes.tsx) → `AccountPage` wiring with the
 * three I/O modules stubbed at the module boundary: `lib/auth-api` (the `/api/auth/*` calls),
 * `lib/ws-client` (`WsClient`, whose `connect`/`authenticate` succeed instantly) and
 * `lib/http-client` (`HttpClient`, whose every capability call fails — the shell's own reads
 * degrade to their fallbacks and are not under test here).
 */

const CAROL: WireUser = {
  id: 'u-carol',
  login: 'carol',
  displayName: 'Carol',
  platformRole: 'user',
  mustChangePassword: false,
};

const authApi = vi.hoisted(() => ({
  getMe: vi.fn<() => Promise<MeResult>>(),
  claimIdentity: vi.fn<(apiKey: string, input: unknown) => Promise<SessionResult>>(),
  bindApiKey: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(async () => ({ loggedOut: true as const })),
  patchMe: vi.fn(),
  changePassword: vi.fn(),
  setWorkspaceCookie: vi.fn(),
}));

/** R-64: workspaces whose WS `authenticate` the stub kernel refuses. */
const wsStub = vi.hoisted(() => ({
  refusedWorkspaces: new Set<string>(),
  /** Legacy 649: the next socket cannot reach the platform at all (`connect` fails). */
  unreachable: false,
}));

/** Legacy 649: the reload a transport failure offers — stubbed, jsdom cannot navigate. */
const sessionLib = vi.hoisted(() => ({ reloadIntoWorkspace: vi.fn() }));

vi.mock('./lib/session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/session.js')>()),
  ...sessionLib,
}));

vi.mock('./lib/auth-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/auth-api.js')>()),
  ...authApi,
}));

vi.mock('./lib/ws-client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./lib/ws-client.js')>();
  class StubWsClient {
    private status: 'connecting' | 'connected' | 'reconnecting' | 'closed' = 'closed';
    async connect(): Promise<void> {
      if (wsStub.unreachable) throw new Error('WsClient: connection error');
      this.status = 'connected';
    }
    async authenticate(credential?: { workspaceId?: string }): Promise<void> {
      if (credential?.workspaceId && wsStub.refusedWorkspaces.has(credential.workspaceId)) {
        throw new Error('no active membership in the requested workspace');
      }
    }
    close(): void {
      this.status = 'closed';
    }
    call(): Promise<never> {
      return Promise.reject(new Error('StubWsClient: no capability calls in this test'));
    }
    subscribeChat(): Promise<() => void> {
      return Promise.resolve(() => undefined);
    }
    sendChatMessage(): Promise<never> {
      return this.call();
    }
    stopAgent(): Promise<never> {
      return this.call();
    }
    onActionPending(): () => void {
      return () => undefined;
    }
    onActionUpdated(): () => void {
      return () => undefined;
    }
    onTaskUpdated(): () => void {
      return () => undefined;
    }
    onNotificationCreated(): () => void {
      return () => undefined;
    }
    onNotificationRead(): () => void {
      return () => undefined;
    }
    onTriggerUpdated(): () => void {
      return () => undefined;
    }
    onTriggerRun(): () => void {
      return () => undefined;
    }
    getStatus(): string {
      return this.status;
    }
    onStatusChange(): () => void {
      return () => undefined;
    }
    onSessionEnded(): () => void {
      return () => undefined;
    }
    onResynced(): () => void {
      return () => undefined;
    }
  }
  return { ...original, WsClient: StubWsClient };
});

/** What a capability answers in one test; every other call fails. */
const httpStub = vi.hoisted(() => ({ answers: new Map<string, () => Promise<unknown>>() }));

vi.mock('./lib/http-client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./lib/http-client.js')>();
  class StubHttpClient {
    call(name: string): Promise<unknown> {
      const answer = httpStub.answers.get(name);
      if (answer) return answer();
      return Promise.reject(new original.HttpError('network', 'stubbed in App.test.tsx'));
    }
  }
  return { ...original, HttpClient: StubHttpClient };
});

// Imported after the mocks are registered (vitest hoists `vi.mock`, but keeping the import below
// makes the dependency on the stubs explicit to a reader).
const { App } = await import('./App.js');

function navigateTo(hash: string): void {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

beforeEach(() => {
  sessionStorage.clear();
  window.location.hash = '';
  vi.clearAllMocks();
  wsStub.refusedWorkspaces.clear();
  wsStub.unreachable = false;
  httpStub.answers.clear();
});

afterEach(cleanup);

async function signInWithApiKey(key: string): Promise<void> {
  fireEvent.click(await screen.findByText('用 API key 登录'));
  fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: key } });
  fireEvent.click(screen.getByRole('button', { name: '用这把 key 登录' }));
}

/** Picks a workspace from the switcher in the sidebar's header. */
function switchWorkspaceTo(workspaceId: string): void {
  fireEvent.click(screen.getByTestId('workspace-switcher'));
  const option = screen
    .getAllByTestId('workspace-option')
    .find((candidate) => candidate.getAttribute('data-workspace-id') === workspaceId);
  fireEvent.click(option as HTMLElement);
}

describe('App: 我的账户', () => {
  it('API-key session → account page: the claim form can submit and a successful claim swaps in the cookie session', async () => {
    authApi.getMe.mockRejectedValue(SIGNED_OUT);
    authApi.claimIdentity.mockResolvedValue({
      user: CAROL,
      memberships: [],
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    render(<App />);

    await signInWithApiKey('sk-claim-me');
    // The shell (a published session) is up once the sidebar's nav renders.
    await screen.findByTestId('nav-chats');
    act(() => navigateTo('#/me/account'));

    const submit = (await screen.findByRole('button', {
      name: '设置密码',
    })) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/登录名/), { target: { value: 'carol' } });
    fireEvent.change(screen.getByLabelText(/显示名/), { target: { value: 'Carol' } });
    fireEvent.change(screen.getByLabelText(/^密码/), { target: { value: 'password123' } });
    fireEvent.change(screen.getByLabelText(/确认密码/), {
      target: { value: 'password123' },
    });
    // Before C1 `apiKey` was never passed down, so this button stayed disabled forever.
    await waitFor(() => expect(submit.disabled).toBe(false));

    fireEvent.click(submit);
    await waitFor(() => expect(authApi.claimIdentity).toHaveBeenCalledTimes(1));
    expect(authApi.claimIdentity.mock.calls[0]?.[0]).toBe('sk-claim-me');

    // The claim's cookie session replaces the key session: the account page now renders in cookie
    // mode for the claimed user (its header and login row show the login), and the stored key is
    // gone so a later cookie logout cannot silently re-sign in over the key channel.
    expect((await screen.findAllByText('carol')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: '设置密码' })).toBeNull();
    expect(sessionStorage.getItem('nexttime.apiKey')).toBeNull();
  });

  it('API-key session → 设置 · 安全 lists the Handles of the key’s workspace', async () => {
    authApi.getMe.mockRejectedValue(SIGNED_OUT);
    render(<App />);
    await signInWithApiKey('sk-handles');
    await screen.findByTestId('nav-chats');
    act(() => navigateTo('#/settings/security'));
    // 连接 says issued Handles are listed and revoked here: an API-key session has a workspace
    // (the key's), so the list is there too — before, only a cookie session with a workspace
    // selected got it.
    expect(await screen.findByTestId('settings-handles')).toBeTruthy();
  });

  it('cookie session → 设置 · 安全: binding an API key is offered', async () => {
    authApi.getMe.mockResolvedValue({
      user: CAROL,
      memberships: [
        {
          workspaceId: 'ws-1',
          workspaceName: 'Acme',
          workspacePurpose: 'standard',
          principalId: 'p-1',
          role: 'member',
        },
      ],
    });
    render(<App />);

    // Boot lands a one-membership user in that workspace's shell.
    await screen.findByTestId('nav-chats');
    act(() => navigateTo('#/settings/security'));

    // `BindApiKeyForm` renders only when `onBound` is wired (routes.tsx) — C1's second half —
    // behind its row's 「绑定…」 since batch 2.
    fireEvent.click(await screen.findByRole('button', { name: '绑定…' }));
    await screen.findByLabelText(/API key/);
  });

  it('R-64: a workspace switch the kernel refuses keeps the shell signed in and says why', async () => {
    authApi.getMe.mockResolvedValue({
      user: CAROL,
      memberships: [
        {
          workspaceId: 'ws-1',
          workspaceName: 'Acme',
          workspacePurpose: 'standard',
          principalId: 'p-1',
          role: 'member',
        },
        {
          workspaceId: 'ws-2',
          workspaceName: 'Beta',
          workspacePurpose: 'standard',
          principalId: 'p-2',
          role: 'member',
        },
      ],
    });
    wsStub.refusedWorkspaces.add('ws-2');
    render(<App />);
    await screen.findByTestId('nav-chats');

    switchWorkspaceTo('ws-2');

    await screen.findByText('没能切换到工作区「Beta」');
    expect(screen.getByText(/no active membership in the requested workspace/)).toBeTruthy();
    // Still in the shell — not dropped to the login page.
    expect(screen.getByTestId('nav-chats')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '用这把 key 登录' })).toBeNull();
    // The membership list was re-read after the failure.
    await waitFor(() => expect(authApi.getMe).toHaveBeenCalledTimes(2));
    // A refusal is not cured by a reload, so none is offered.
    expect(screen.queryByRole('button', { name: /刷新页面并进入/ })).toBeNull();
  });

  it('legacy 649: a switch the browser cannot even send offers a reload into that workspace', async () => {
    authApi.getMe.mockResolvedValue({
      user: CAROL,
      memberships: [
        {
          workspaceId: 'ws-1',
          workspaceName: 'Acme',
          workspacePurpose: 'standard',
          principalId: 'p-1',
          role: 'member',
        },
        {
          workspaceId: 'ws-trial',
          workspaceName: 'mgmt',
          workspacePurpose: 'admin_trial',
          principalId: 'p-2',
          role: 'owner',
        },
      ],
    });
    render(<App />);
    await screen.findByTestId('nav-chats');

    wsStub.unreachable = true;
    switchWorkspaceTo('ws-trial');

    await screen.findByText('没能切换到工作区「mgmt」');
    expect(screen.getByText(/和平台的连接断了，点下面的按钮刷新页面并直接进入它/)).toBeTruthy();
    expect(screen.getByTestId('nav-chats')).toBeTruthy();
    const reload = screen.getByRole('button', { name: '刷新页面并进入「mgmt」' });
    fireEvent.click(reload);
    // The page the switch started on (今天, the landing) is where it lands (batch 1b, P2-5).
    expect(sessionLib.reloadIntoWorkspace).toHaveBeenCalledWith('ws-trial', '#/work/today');
  });

  // #1662 review P2-1 / #1665 review: a platform admin with no workspace changes their password in
  // 设置 · 安全 — the platform-only redirect lets 账户, 外观 and 安全 through, and only those.
  it('platform admin with no workspace → 设置 · 安全 opens, a workspace page does not', async () => {
    authApi.getMe.mockResolvedValue({ user: { ...CAROL, platformRole: 'admin' }, memberships: [] });
    render(<App />);
    await waitFor(() => expect(window.location.hash).toBe('#/platform/overview'));

    act(() => navigateTo('#/settings/security'));
    expect(await screen.findByRole('button', { name: '修改密码' })).toBeTruthy();
    expect(window.location.hash).toBe('#/settings/security');

    act(() => navigateTo('#/settings/agent'));
    await waitFor(() => expect(window.location.hash).toBe('#/platform/overview'));
  });

  it('cookie user with no workspace → account page: the bind-API-key card is offered there too', async () => {
    authApi.getMe.mockResolvedValue({ user: CAROL, memberships: [] });
    render(<App />);

    await screen.findByRole('button', { name: /账户设置|Account settings/ });
    act(() => navigateTo('#/me/account'));

    await screen.findByText('carol');
    await screen.findByLabelText(/API key/);
  });
});

/** External review 2026-12-05 X1: the shell's own toasts (新对话 failing, a workspace switch that
 *  lands on 今天) go through the toast provider `App` really mounts — `AppShell.test.tsx` wraps its
 *  own provider, so only a test through `App` sees what the reader sees. */
describe('App: the shell’s toasts reach the reader', () => {
  const twoWorkspaces = {
    user: CAROL,
    memberships: [
      {
        workspaceId: 'ws-1',
        workspaceName: 'Acme',
        workspacePurpose: 'standard' as const,
        principalId: 'p-1',
        role: 'owner',
      },
      {
        workspaceId: 'ws-2',
        workspaceName: 'Beta',
        workspacePurpose: 'standard' as const,
        principalId: 'p-2',
        role: 'member',
      },
    ],
  };

  it('新对话 the kernel refuses says so', async () => {
    authApi.getMe.mockResolvedValue(twoWorkspaces);
    render(<App />);
    // The stub socket refuses every capability call, `new_chat` included.
    fireEvent.click(await screen.findByTestId('sidebar-new-chat'));
    expect(await screen.findByText('没能开始新对话')).toBeTruthy();
  });

  it('a switch from a page the role there cannot open lands on 今天 and says why', async () => {
    authApi.getMe.mockResolvedValue(twoWorkspaces);
    window.location.hash = '#/govern/members';
    render(<App />);
    await screen.findByTestId('nav-chats');

    switchWorkspaceTo('ws-2');

    await waitFor(() => expect(window.location.hash).toBe('#/work/today'));
    expect(await screen.findByText('你在「Beta」里打不开「成员」，已回到今天')).toBeTruthy();
  });
});

describe('App: a list that opens its first row by itself', () => {
  it('does not take back a reader who left while it was being read', async () => {
    authApi.getMe.mockResolvedValue({
      user: CAROL,
      memberships: [
        {
          workspaceId: 'ws-1',
          workspaceName: 'Acme',
          workspacePurpose: 'standard' as const,
          principalId: 'p-1',
          role: 'owner',
        },
      ],
    });
    let answer: ((value: unknown) => void) | undefined;
    httpStub.answers.set(
      'list_procedures',
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    window.location.hash = '#/govern/catalog/procedures';
    render(<App />);
    await waitFor(() => expect(answer).toBeDefined());

    // The browser moves the address at once and tells the page a moment later (`hashchange`);
    // the list arrives in between.
    const told = new Promise((resolve) => {
      window.addEventListener('hashchange', resolve, { once: true });
    });
    await act(async () => {
      window.location.hash = '#/work/today';
      answer?.({
        items: [
          {
            id: 'pr-1',
            version: 1,
            status: 'published',
            name: 'Deploy',
            description: 'd',
            steps: [],
          },
        ],
      });
    });
    await act(async () => {
      await told;
    });
    await screen.findByTestId('today-page');
    expect(window.location.hash).toBe('#/work/today');
  });
});
