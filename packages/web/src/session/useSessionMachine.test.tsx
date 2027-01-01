// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeResult, WireMembership, WireUser } from '../lib/auth-api.js';
import { type HttpClientOptions, HttpError } from '../lib/http-client.js';
import { isSignOutPending, markSignOutPending } from '../lib/session.js';
import type { WsSessionEndReason } from '../lib/ws-client.js';

/** The kernel's own answer to `GET /api/auth/me` with no signed-in user (legacy 868). */
const SIGNED_OUT = new HttpError('capability_error', 'unauthorized', 'unauthorized');

/**
 * useSessionMachine.test.tsx: R-16 (review 2026-10-02) — where the session machine goes when the
 * kernel ends a published session for good. `-32001` / HTTP `unauthorized` → login, with the
 * socket closed (the client itself no longer reconnects — lib/ws-client.test.ts); `-32002` →
 * re-read `/api/auth/me` and choose a workspace again, not login. R-15: a Sign out the kernel never
 * confirmed is still a sign-out on every later load. Legacy 658: the login the kernel sends the
 * console back to says why, and keeps this tab's chat drafts; a sign-out clears them. `lib/auth-api`, `lib/ws-client` and
 * `lib/http-client` are stubbed at the module boundary, as in App.test.tsx.
 */

const BOB: WireUser = {
  id: 'u-bob',
  login: 'bob',
  displayName: 'Bob',
  platformRole: 'user',
  mustChangePassword: false,
};

function membership(workspaceId: string): WireMembership {
  return {
    workspaceId,
    workspaceName: workspaceId,
    workspacePurpose: 'standard',
    principalId: `p-${workspaceId}`,
    role: 'member',
  };
}

const stubs = vi.hoisted(() => ({
  getMe: vi.fn<() => Promise<MeResult>>(),
  logout: vi.fn(async () => ({ loggedOut: true as const })),
  setWorkspaceCookie: vi.fn(),
  sockets: [] as {
    closed: boolean;
    authenticatedWith: unknown;
    end: (reason: WsSessionEndReason) => void;
  }[],
  httpOptions: [] as HttpClientOptions[],
  /** R-64: workspaces whose WS `authenticate` the (stub) kernel refuses. */
  refusedWorkspaces: new Set<string>(),
  /** The WebSocket does not open, whatever HTTP answers. */
  socketsDown: false,
  /** The WebSocket opens once this settles. */
  socketOpens: undefined as Promise<void> | undefined,
  /** What `authenticate` answers for a workspace in `refusedWorkspaces`. */
  refusedWith: -32002,
}));

vi.mock('../lib/auth-api.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../lib/auth-api.js')>();
  return {
    ...original,
    // Legacy 868: the same tries, without waiting between them.
    getMeRetrying: (
      read: () => Promise<MeResult>,
      options?: Parameters<typeof original.getMeRetrying>[1],
    ) => original.getMeRetrying(read, { ...options, delaysMs: [0, 0, 0] }),
    getMe: stubs.getMe,
    logout: stubs.logout,
    setWorkspaceCookie: stubs.setWorkspaceCookie,
  };
});

vi.mock('../lib/ws-client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../lib/ws-client.js')>();
  class StubWsClient {
    closed = false;
    authenticatedWith: unknown;
    private readonly endListeners = new Set<(reason: WsSessionEndReason) => void>();
    constructor() {
      stubs.sockets.push(this);
    }
    async connect(): Promise<void> {
      if (stubs.socketOpens) await stubs.socketOpens;
      if (stubs.socketsDown) throw new Error('WsClient: connection error');
    }
    async authenticate(credential: unknown): Promise<void> {
      const workspaceId = (credential as { workspaceId?: string }).workspaceId;
      if (workspaceId !== undefined && stubs.refusedWorkspaces.has(workspaceId)) {
        throw new original.RpcError(
          stubs.refusedWith,
          'forbidden: no active membership in the requested workspace',
        );
      }
      this.authenticatedWith = credential;
    }
    close(): void {
      this.closed = true;
    }
    onSessionEnded(handler: (reason: WsSessionEndReason) => void): () => void {
      this.endListeners.add(handler);
      return () => this.endListeners.delete(handler);
    }
    /** Test helper: the kernel ended this socket's session. */
    end(reason: WsSessionEndReason): void {
      for (const fn of this.endListeners) fn(reason);
    }
  }
  return { ...original, WsClient: StubWsClient };
});

vi.mock('../lib/http-client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../lib/http-client.js')>();
  class StubHttpClient {
    constructor(options: HttpClientOptions) {
      stubs.httpOptions.push(options);
    }
  }
  return { ...original, HttpClient: StubHttpClient };
});

const { useSessionMachine } = await import('./useSessionMachine.js');

function lastSocket() {
  const socket = stubs.sockets[stubs.sockets.length - 1];
  if (!socket) throw new Error('expected a WsClient to have been created');
  return socket;
}

async function bootCookieSession(memberships: readonly WireMembership[]) {
  stubs.getMe.mockResolvedValueOnce({ user: BOB, memberships });
  const hook = renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
  await waitFor(() => expect(hook.result.current.session).not.toBeNull());
  return hook;
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  window.location.hash = '';
  vi.clearAllMocks();
  stubs.sockets.length = 0;
  stubs.httpOptions.length = 0;
  stubs.refusedWorkspaces.clear();
  stubs.socketsDown = false;
  stubs.socketOpens = undefined;
  stubs.refusedWith = -32002;
});

afterEach(cleanup);

describe('useSessionMachine: the kernel ends the published session (R-16)', () => {
  it('-32001 (session_invalid) → login, the socket closed', async () => {
    const { result } = await bootCookieSession([membership('ws-1')]);
    const socket = lastSocket();

    act(() => socket.end('session_invalid'));

    await waitFor(() => expect(result.current.session).toBeNull());
    expect(result.current.preSession).toEqual({ kind: 'login', reason: 'sessionExpired' });
    expect(socket.closed).toBe(true);
    expect(stubs.sockets).toHaveLength(1); // nothing reopened
  });

  it('HTTP unauthorized takes the same transition as -32001', async () => {
    const { result } = await bootCookieSession([membership('ws-1')]);
    const socket = lastSocket();

    act(() => stubs.httpOptions[stubs.httpOptions.length - 1]?.onUnauthorized?.());

    await waitFor(() => expect(result.current.session).toBeNull());
    expect(result.current.preSession).toEqual({ kind: 'login', reason: 'sessionExpired' });
    expect(socket.closed).toBe(true);
  });

  it('-32002 (membership_gone) → /api/auth/me again, and the session reopens in a remaining workspace — not login', async () => {
    const { result } = await bootCookieSession([membership('ws-1'), membership('ws-2')]);
    expect(result.current.session?.selectedWorkspaceId).toBe('ws-1');
    const first = lastSocket();

    stubs.getMe.mockResolvedValueOnce({ user: BOB, memberships: [membership('ws-2')] });
    act(() => first.end('membership_gone'));

    await waitFor(() => expect(result.current.session?.selectedWorkspaceId).toBe('ws-2'));
    expect(stubs.getMe).toHaveBeenCalledTimes(2);
    expect(first.closed).toBe(true);
    expect(lastSocket().authenticatedWith).toEqual({ workspaceId: 'ws-2' });
    expect(result.current.preSession.kind).not.toBe('login');
  });

  it('-32002 with no membership left → the no-workspace page', async () => {
    const { result } = await bootCookieSession([membership('ws-1')]);
    const first = lastSocket();

    stubs.getMe.mockResolvedValueOnce({ user: BOB, memberships: [] });
    act(() => first.end('membership_gone'));

    await waitFor(() => expect(result.current.preSession.kind).toBe('noWorkspace'));
    expect(result.current.session).toBeNull();
    expect(first.closed).toBe(true);
  });

  it('-32002: the workspace is chosen again by the same rules as boot', async () => {
    const { result } = await bootCookieSession([membership('ws-1'), membership('ws-2')]);
    const first = lastSocket();
    markSignOutPending();
    stubs.getMe.mockResolvedValueOnce({ user: BOB, memberships: [membership('ws-2')] });
    act(() => first.end('membership_gone'));
    await waitFor(() => expect(result.current.preSession).toEqual({ kind: 'login' }));
    expect(result.current.session).toBeNull();
    expect(first.closed).toBe(true);
    expect(stubs.logout).toHaveBeenCalledTimes(1);
  });

  it('-32002 when /api/auth/me itself is now refused → login', async () => {
    const { result } = await bootCookieSession([membership('ws-1')]);

    stubs.getMe.mockRejectedValueOnce(SIGNED_OUT);
    act(() => lastSocket().end('membership_gone'));

    await waitFor(() =>
      expect(result.current.preSession).toEqual({ kind: 'login', reason: 'sessionExpired' }),
    );
    expect(result.current.session).toBeNull();
  });

  it('an API-key session that ends → login, and the dead key is forgotten', async () => {
    stubs.getMe.mockRejectedValueOnce(SIGNED_OUT);
    const { result } = renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
    await waitFor(() => expect(result.current.preSession).toEqual({ kind: 'login' }));

    await act(() => result.current.connectApiKey('sk-member'));
    expect(result.current.session?.authMode).toBe('apiKey');
    expect(sessionStorage.getItem('nexttime.apiKey')).toBe('sk-member');

    act(() => lastSocket().end('session_invalid'));

    await waitFor(() => expect(result.current.session).toBeNull());
    expect(result.current.preSession).toEqual({ kind: 'login', reason: 'keyInvalid' });
    expect(sessionStorage.getItem('nexttime.apiKey')).toBeNull();
  });

  it('a late event from a replaced session changes nothing', async () => {
    const { result } = await bootCookieSession([membership('ws-1'), membership('ws-2')]);
    const first = lastSocket();

    await act(() => result.current.switchWorkspace('ws-2'));
    expect(result.current.session?.selectedWorkspaceId).toBe('ws-2');

    act(() => first.end('session_invalid'));

    expect(result.current.session?.selectedWorkspaceId).toBe('ws-2');
    expect(lastSocket().closed).toBe(false);
  });
});

describe('useSessionMachine: a failed workspace switch keeps the session (R-64)', () => {
  it('the switch fails → still signed in to the current workspace, only the new socket closed, the failure reported, memberships re-read, no navigation', async () => {
    const { result } = await bootCookieSession([membership('ws-1'), membership('ws-2')]);
    const before = result.current.session;
    const current = lastSocket();
    window.location.hash = '#/work/tasks';

    stubs.refusedWorkspaces.add('ws-2');
    // The workspace the switch failed on is gone from the user's memberships.
    stubs.getMe.mockResolvedValueOnce({ user: BOB, memberships: [membership('ws-1')] });
    await act(() => result.current.switchWorkspace('ws-2'));

    expect(result.current.session?.generation).toBe(before?.generation);
    expect(result.current.session?.selectedWorkspaceId).toBe('ws-1');
    expect(result.current.session?.ws).toBe(before?.ws);
    expect(current.closed).toBe(false);
    expect(lastSocket()).not.toBe(current);
    expect(lastSocket().closed).toBe(true);
    expect(result.current.preSession.kind).not.toBe('login');
    expect(result.current.workspaceSwitchFailure).toMatchObject({
      workspaceId: 'ws-2',
      workspaceName: 'ws-2',
    });
    expect(String(result.current.workspaceSwitchFailure?.error)).toMatch(/no active membership/);
    await waitFor(() =>
      expect(result.current.session?.memberships?.map((m) => m.workspaceId)).toEqual(['ws-1']),
    );
    expect(window.location.hash).toBe('#/work/tasks');
  });

  it('a later successful switch clears the reported failure and lands on its destination', async () => {
    const { result } = await bootCookieSession([membership('ws-1'), membership('ws-2')]);
    stubs.refusedWorkspaces.add('ws-2');
    stubs.getMe.mockResolvedValueOnce({
      user: BOB,
      memberships: [membership('ws-1'), membership('ws-2')],
    });
    await act(() => result.current.switchWorkspace('ws-2'));
    expect(result.current.workspaceSwitchFailure).not.toBeNull();

    stubs.refusedWorkspaces.clear();
    await act(() => result.current.switchWorkspace('ws-2', '#/govern/members'));
    expect(result.current.session?.selectedWorkspaceId).toBe('ws-2');
    expect(result.current.workspaceSwitchFailure).toBeNull();
    expect(window.location.hash).toBe('#/govern/members');
  });

  it('refreshMemberships re-reads /api/auth/me into the same session — no new socket', async () => {
    const { result } = await bootCookieSession([membership('ws-1')]);
    const generation = result.current.session?.generation;
    const sockets = stubs.sockets.length;

    stubs.getMe.mockResolvedValueOnce({
      user: BOB,
      memberships: [membership('ws-1'), membership('ws-new')],
    });
    await act(() => result.current.refreshMemberships());

    expect(result.current.session?.memberships?.map((m) => m.workspaceId)).toEqual([
      'ws-1',
      'ws-new',
    ]);
    expect(result.current.session?.generation).toBe(generation);
    expect(stubs.sockets).toHaveLength(sockets);
  });
});

describe('useSessionMachine: Sign out when the kernel cannot be reached (R-15)', () => {
  function bootFresh() {
    return renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
  }

  async function signOutWhileKernelUnreachable() {
    const hook = await bootCookieSession([membership('ws-1')]);
    const socket = lastSocket();
    stubs.logout.mockRejectedValueOnce(new Error('network down'));

    await act(() => hook.result.current.cookieLogout());

    // Signed out here at once, whatever the request did.
    expect(hook.result.current.session).toBeNull();
    expect(hook.result.current.preSession).toEqual({ kind: 'login' });
    expect(socket.closed).toBe(true);
    hook.unmount();
    vi.clearAllMocks();
  }

  it('the next load retries the revoke and never resumes the cookie, until a retry gets through', async () => {
    await signOutWhileKernelUnreachable();

    // Still unreachable: back to login, /api/auth/me never asked.
    stubs.logout.mockRejectedValueOnce(new Error('network down'));
    const second = bootFresh();
    await waitFor(() => expect(second.result.current.preSession).toEqual({ kind: 'login' }));
    expect(stubs.logout).toHaveBeenCalledTimes(1);
    expect(stubs.getMe).not.toHaveBeenCalled();
    expect(second.result.current.session).toBeNull();
    second.unmount();
    vi.clearAllMocks();

    // The kernel is back: the retry gets through, and it is still login, not the old session.
    const third = bootFresh();
    await waitFor(() => expect(third.result.current.preSession).toEqual({ kind: 'login' }));
    expect(stubs.logout).toHaveBeenCalledTimes(1);
    expect(stubs.getMe).not.toHaveBeenCalled();
    third.unmount();
    vi.clearAllMocks();

    // From then on, an ordinary boot.
    const fourth = await bootCookieSession([membership('ws-1')]);
    expect(stubs.logout).not.toHaveBeenCalled();
    expect(stubs.getMe).toHaveBeenCalledTimes(1);
    fourth.unmount();
  });

  it('signing in again after a failed sign-out replaces the cookie: the next load is an ordinary boot', async () => {
    await signOutWhileKernelUnreachable();

    stubs.logout.mockRejectedValueOnce(new Error('network down'));
    const second = bootFresh();
    await waitFor(() => expect(second.result.current.preSession).toEqual({ kind: 'login' }));
    // The login page's password form succeeded (a fresh cookie).
    await act(() => second.result.current.proceedAfterCookieAuth(BOB, [membership('ws-1')]));
    expect(second.result.current.session).not.toBeNull();
    second.unmount();
    vi.clearAllMocks();

    const third = await bootCookieSession([membership('ws-1')]);
    expect(stubs.logout).not.toHaveBeenCalled();
    third.unmount();
  });

  it('a sign-out the kernel confirms leaves nothing behind', async () => {
    const hook = await bootCookieSession([membership('ws-1')]);
    await act(() => hook.result.current.cookieLogout());
    expect(stubs.logout).toHaveBeenCalledTimes(1);
    hook.unmount();
    vi.clearAllMocks();

    stubs.getMe.mockRejectedValueOnce(SIGNED_OUT);
    const next = bootFresh();
    await waitFor(() => expect(next.result.current.preSession).toEqual({ kind: 'login' }));
    expect(stubs.getMe).toHaveBeenCalledTimes(1);
    expect(stubs.logout).not.toHaveBeenCalled();
  });
});

describe('useSessionMachine: back at sign-in, the reason and the drafts (legacy 658)', () => {
  const DRAFT = { 'p-ws-1/chat-1': 'half a message' };

  it('a session the kernel ended keeps the drafts for the same caller to find', async () => {
    const { result } = await bootCookieSession([membership('ws-1')]);
    sessionStorage.setItem('nexttime.drafts', JSON.stringify(DRAFT));

    act(() => lastSocket().end('session_invalid'));

    await waitFor(() =>
      expect(result.current.preSession).toEqual({ kind: 'login', reason: 'sessionExpired' }),
    );
    expect(JSON.parse(sessionStorage.getItem('nexttime.drafts') ?? '{}')).toEqual(DRAFT);
  });

  it('someone else signing in after an expiry: the last person’s drafts are gone from storage, not only out of sight (#501 P3-1)', async () => {
    const { result } = await bootCookieSession([membership('ws-1')]);
    sessionStorage.setItem(
      'nexttime.drafts',
      JSON.stringify({ ...DRAFT, 'p-ws-2/chat-2': 'the next person’s own' }),
    );
    act(() => lastSocket().end('session_invalid'));
    await waitFor(() => expect(result.current.preSession.kind).toBe('login'));

    // Signed in as a user whose only membership is ws-2.
    await act(() =>
      result.current.proceedAfterCookieAuth({ ...BOB, id: 'u-carol' }, [membership('ws-2')]),
    );

    expect(JSON.parse(sessionStorage.getItem('nexttime.drafts') ?? '{}')).toEqual({
      'p-ws-2/chat-2': 'the next person’s own',
    });
  });

  it('Sign out says nothing and clears the drafts', async () => {
    const { result } = await bootCookieSession([membership('ws-1')]);
    sessionStorage.setItem('nexttime.drafts', JSON.stringify(DRAFT));

    await act(() => result.current.cookieLogout());

    expect(result.current.preSession).toEqual({ kind: 'login' });
    expect(sessionStorage.getItem('nexttime.drafts')).toBeNull();
  });

  it('Forget key clears the drafts too', async () => {
    stubs.getMe.mockRejectedValueOnce(SIGNED_OUT);
    const { result } = renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
    await waitFor(() => expect(result.current.preSession).toEqual({ kind: 'login' }));
    await act(() => result.current.connectApiKey('sk-member'));
    sessionStorage.setItem('nexttime.drafts', JSON.stringify(DRAFT));

    act(() => result.current.forgetKey());

    expect(result.current.session).toBeNull();
    expect(sessionStorage.getItem('nexttime.drafts')).toBeNull();
  });
});

// Legacy 1024: the palette's recent workspaces live in localStorage, which outlives the tab and
// is shared by everyone on this browser.
describe('useSessionMachine: the recent workspaces this browser keeps (legacy 1024)', () => {
  const RECENT = 'nexttime.workspaces.recent';
  const listOf = (user: string) => JSON.stringify({ user, workspaces: ['ws-2', 'ws-1'] });

  it('signing in keeps the same user’s, and takes away anyone else’s', async () => {
    localStorage.setItem(RECENT, listOf('u-bob'));
    const { result } = await bootCookieSession([membership('ws-1')]);
    expect(localStorage.getItem(RECENT)).toBe(listOf('u-bob'));
    act(() => lastSocket().end('session_invalid'));
    await waitFor(() => expect(result.current.preSession.kind).toBe('login'));

    await act(() =>
      result.current.proceedAfterCookieAuth({ ...BOB, id: 'u-carol' }, [membership('ws-2')]),
    );

    expect(localStorage.getItem(RECENT)).toBeNull();
  });

  it('Sign out takes them away', async () => {
    const { result } = await bootCookieSession([membership('ws-1')]);
    localStorage.setItem(RECENT, listOf('u-bob'));

    await act(() => result.current.cookieLogout());

    expect(localStorage.getItem(RECENT)).toBeNull();
  });

  it('Forget key takes them away too', async () => {
    stubs.getMe.mockRejectedValueOnce(SIGNED_OUT);
    const { result } = renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
    await waitFor(() => expect(result.current.preSession).toEqual({ kind: 'login' }));
    await act(() => result.current.connectApiKey('sk-member'));
    localStorage.setItem(RECENT, listOf('u-bob'));

    act(() => result.current.forgetKey());

    expect(localStorage.getItem(RECENT)).toBeNull();
  });
});

// Legacy 868: only the kernel's own 401 means signed out. A network error at boot (a reload during
// a network change, a kernel restart) is tried again, and never lands on the sign-in form.
describe('useSessionMachine: boot when /api/auth/me is not reached (legacy 868)', () => {
  const NETWORK = new HttpError('network', '/api/auth/me failed: net::ERR_NETWORK_CHANGED');

  it('a network error, then the answer: the session opens, never via sign-in', async () => {
    stubs.getMe
      .mockRejectedValueOnce(NETWORK)
      .mockRejectedValueOnce(new HttpError('invalid_response', 'HTTP 502'))
      .mockResolvedValueOnce({ user: BOB, memberships: [membership('ws-1')] });
    const kinds: string[] = [];
    let reconnecting = false;
    const { result } = renderHook(() => {
      const machine = useSessionMachine({ syncRoute: () => undefined });
      kinds.push(machine.preSession.kind);
      if (machine.preSession.kind === 'boot' && machine.preSession.reconnecting)
        reconnecting = true;
      return machine;
    });
    await waitFor(() => expect(result.current.session?.selectedWorkspaceId).toBe('ws-1'));
    expect(stubs.getMe).toHaveBeenCalledTimes(3);
    expect(kinds).not.toContain('login');
    expect(kinds).not.toContain('unreachable');
    expect(reconnecting).toBe(true);
  });

  it('the kernel’s 401 lands on sign-in at once, without trying again', async () => {
    stubs.getMe.mockRejectedValueOnce(SIGNED_OUT);
    const { result } = renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
    await waitFor(() => expect(result.current.preSession).toEqual({ kind: 'login' }));
    expect(stubs.getMe).toHaveBeenCalledTimes(1);
  });

  it('still not reached after the tries: unreachable, not sign-in; 「立即重试」 opens the session', async () => {
    stubs.getMe.mockRejectedValue(NETWORK);
    const { result } = renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
    await waitFor(() =>
      expect(result.current.preSession).toEqual({
        kind: 'unreachable',
        error: NETWORK,
        retrying: false,
      }),
    );
    expect(stubs.getMe).toHaveBeenCalledTimes(4);
    expect(result.current.session).toBeNull();

    stubs.getMe.mockReset();
    stubs.getMe.mockResolvedValueOnce({ user: BOB, memberships: [membership('ws-1')] });
    await act(() => result.current.retryBoot());
    await waitFor(() => expect(result.current.session?.selectedWorkspaceId).toBe('ws-1'));
  });

  it('「去登录」 from unreachable goes to sign-in and still tries the stored API key', async () => {
    stubs.getMe.mockRejectedValue(NETWORK);
    const { result } = renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
    await waitFor(() => expect(result.current.preSession.kind).toBe('unreachable'));
    await act(() => result.current.leaveUnreachable());
    expect(result.current.preSession).toEqual({ kind: 'login' });
  });

  it('a retry that is still not reached says so again, not retrying any more', async () => {
    stubs.getMe.mockRejectedValue(NETWORK);
    const { result } = renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
    await waitFor(() => expect(result.current.preSession.kind).toBe('unreachable'));
    await act(() => result.current.retryBoot());
    expect(result.current.preSession).toEqual({
      kind: 'unreachable',
      error: NETWORK,
      retrying: false,
    });
    expect(stubs.getMe).toHaveBeenCalledTimes(8);
  });

  describe('the unreachable page asks again by itself (legacy 1249)', () => {
    async function unreachable() {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'], shouldAdvanceTime: true });
      stubs.getMe.mockRejectedValue(NETWORK);
      const view = renderHook(() => useSessionMachine({ syncRoute: () => undefined }));
      await waitFor(() => expect(view.result.current.preSession.kind).toBe('unreachable'));
      stubs.getMe.mockClear();
      return view;
    }
    const tenSeconds = () => act(() => vi.advanceTimersByTimeAsync(10_000));
    afterEach(() => {
      vi.useRealTimers();
    });

    it('once every ten seconds, and nothing on the page changes while it is still out', async () => {
      const { result } = await unreachable();
      const before = result.current.preSession;
      await tenSeconds();
      await tenSeconds();
      expect(stubs.getMe).toHaveBeenCalledTimes(2);
      expect(result.current.preSession).toBe(before);
    });

    it('opens the session once the platform answers, and stops asking', async () => {
      const { result } = await unreachable();
      stubs.getMe.mockResolvedValue({ user: BOB, memberships: [membership('ws-1')] });
      await tenSeconds();
      await waitFor(() => expect(result.current.session?.selectedWorkspaceId).toBe('ws-1'));
      await tenSeconds();
      expect(stubs.getMe).toHaveBeenCalledTimes(1);
    });

    it('goes to sign-in when the platform says nobody is signed in', async () => {
      const { result } = await unreachable();
      stubs.getMe.mockRejectedValue(SIGNED_OUT);
      await tenSeconds();
      expect(result.current.preSession).toEqual({ kind: 'login' });
    });

    it('an answer that comes after 「去登录」 does not open a session over the sign-in page', async () => {
      const { result } = await unreachable();
      let answer: (me: MeResult) => void = () => undefined;
      stubs.getMe.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      await tenSeconds();
      await act(() => result.current.leaveUnreachable());
      await act(async () => answer({ user: BOB, memberships: [membership('ws-1')] }));
      expect(result.current.session).toBeNull();
      expect(result.current.preSession).toEqual({ kind: 'login' });
    });

    it('HTTP answers and the WebSocket does not yet: still unreachable, and the session opens once it does', async () => {
      const { result } = await unreachable();
      stubs.getMe.mockResolvedValue({ user: BOB, memberships: [membership('ws-1')] });
      stubs.socketsDown = true;
      await tenSeconds();
      await tenSeconds();
      expect(stubs.sockets).toHaveLength(2);
      expect(result.current.preSession).toMatchObject({ kind: 'unreachable', retrying: false });
      stubs.socketsDown = false;
      await tenSeconds();
      expect(result.current.session?.selectedWorkspaceId).toBe('ws-1');
    });

    it('「立即重试」 with only the WebSocket still out stays on the page too', async () => {
      const { result } = await unreachable();
      stubs.getMe.mockResolvedValue({ user: BOB, memberships: [membership('ws-1')] });
      stubs.socketsDown = true;
      await act(() => result.current.retryBoot());
      expect(result.current.preSession).toMatchObject({ kind: 'unreachable', retrying: false });
    });

    it('a WebSocket that takes longer than ten seconds to open is waited for, not replaced', async () => {
      const { result } = await unreachable();
      stubs.getMe.mockResolvedValue({ user: BOB, memberships: [membership('ws-1')] });
      let open: () => void = () => undefined;
      stubs.socketOpens = new Promise((resolve) => {
        open = resolve;
      });
      await tenSeconds();
      await tenSeconds();
      expect(stubs.sockets).toHaveLength(1);
      await act(async () => open());
      await waitFor(() => expect(result.current.session?.selectedWorkspaceId).toBe('ws-1'));
    });

    it.each([-32001, -32002])(
      'a WebSocket that refuses the session (%d) goes to sign-in',
      async (code) => {
        stubs.refusedWith = code;
        const { result } = await unreachable();
        stubs.getMe.mockResolvedValue({ user: BOB, memberships: [membership('ws-1')] });
        stubs.refusedWorkspaces.add('ws-1');
        await tenSeconds();
        expect(result.current.preSession).toEqual({ kind: 'login' });
      },
    );

    describe('goes on by the same rules as boot', () => {
      const SIGNED_IN: MeResult = { user: BOB, memberships: [membership('ws-1')] };
      function expectSignInPage(result: { current: ReturnType<typeof useSessionMachine> }) {
        expect(result.current.session).toBeNull();
        expect(result.current.preSession).toEqual({ kind: 'login' });
        expect(stubs.logout).toHaveBeenCalledTimes(1);
        expect(isSignOutPending()).toBe(false);
      }

      it('on the ten-second read', async () => {
        const { result } = await unreachable();
        markSignOutPending();
        stubs.getMe.mockResolvedValue(SIGNED_IN);
        await tenSeconds();
        expectSignInPage(result);
      });

      it('on 「立即重试」', async () => {
        const { result } = await unreachable();
        markSignOutPending();
        stubs.getMe.mockResolvedValue(SIGNED_IN);
        await act(() => result.current.retryBoot());
        expectSignInPage(result);
      });

      it.each(['the ten-second read', '「立即重试」'])(
        'when it changes while %s is on its way',
        async (way) => {
          const { result } = await unreachable();
          let answer: (me: MeResult) => void = () => undefined;
          stubs.getMe.mockReturnValue(
            new Promise((resolve) => {
              answer = resolve;
            }),
          );
          let retried: Promise<void> | undefined;
          if (way === 'the ten-second read') await tenSeconds();
          else
            await act(async () => {
              retried = result.current.retryBoot();
            });
          await waitFor(() => expect(stubs.getMe).toHaveBeenCalledTimes(1));
          markSignOutPending();
          await act(async () => {
            answer(SIGNED_IN);
            await retried;
          });
          expectSignInPage(result);
        },
      );
    });
  });

  it('membership gone, and the re-read hits a network blip: tried again, the session reopens', async () => {
    const { result } = await bootCookieSession([membership('ws-1'), membership('ws-2')]);
    stubs.getMe
      .mockRejectedValueOnce(NETWORK)
      .mockResolvedValueOnce({ user: BOB, memberships: [membership('ws-2')] });
    act(() => lastSocket().end('membership_gone'));
    await waitFor(() => expect(result.current.session?.selectedWorkspaceId).toBe('ws-2'));
    expect(result.current.preSession.kind).not.toBe('login');
  });
});
