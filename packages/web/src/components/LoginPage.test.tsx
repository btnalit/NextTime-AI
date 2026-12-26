// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../lib/http-client.js';
import { LangProvider } from '../lib/i18n.js';
import { LoginPage } from './LoginPage.js';

/**
 * LoginPage.test.tsx: the primary login+password form (self-contained — owns its own `fetch` via
 * an injected `fetchImpl`) and the collapsed API-key `<details>` (whose submit is owned by the
 * caller, mirroring the pre-S4.1 `App.tsx`-owned WS connect flow).
 */

afterEach(cleanup);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('LoginPage: password login', () => {
  it('submits {login,password} and calls onLoggedIn with the session result', async () => {
    const onLoggedIn = vi.fn();
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        result: {
          user: {
            id: 'u1',
            login: 'owner',
            displayName: 'Owner',
            platformRole: 'user',
            mustChangePassword: false,
          },
          memberships: [],
          expiresAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    );

    render(
      <LoginPage
        onApiKeyLogin={vi.fn()}
        apiKeyPending={false}
        apiKeyError={null}
        onLoggedIn={onLoggedIn}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    );

    fireEvent.change(screen.getByLabelText(/登录名/), { target: { value: 'owner' } });
    fireEvent.change(screen.getByLabelText(/密码/), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));

    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/auth/login');
    expect(JSON.parse(init.body as string)).toEqual({ login: 'owner', password: 'password123' });
  });

  /** Submits the form against a kernel that turns every sign-in down with `code`. */
  async function refusedWith(status: number, code: string) {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(status, { ok: false, error: { code, message: `kernel says ${code}` } }),
    );
    const view = render(
      <LoginPage
        onApiKeyLogin={vi.fn()}
        apiKeyPending={false}
        apiKeyError={null}
        onLoggedIn={vi.fn()}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    );
    fireEvent.change(screen.getByLabelText(/登录名/), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText(/密码/), { target: { value: 'y' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    await screen.findByRole('alert');
    return view;
  }

  // Not signed in, a person must not learn which accounts exist: the page after a lock is the page
  // after a wrong password, down to the attributes, and it is true of both.
  it('says the same, in every way, for a wrong password and for a locked account', async () => {
    const wrong = (await refusedWith(401, 'bad_credentials')).container.innerHTML;
    cleanup();
    const locked = (await refusedWith(423, 'locked')).container.innerHTML;
    expect(locked).toBe(wrong);
    expect(locked).toContain('登录名或密码不正确，或账户暂时锁定');
    expect(locked).toContain('请平台管理员重置');
    expect(locked).not.toContain('kernel says');
  });

  it('says a disabled account is disabled, and who can help', async () => {
    await refusedWith(403, 'disabled');
    expect(screen.getByRole('alert').textContent).toContain('此账户已停用');
    expect(screen.getByRole('alert').textContent).toContain('平台管理员');
  });

  it('is back on the password after a refusal, selected for the next try', async () => {
    await refusedWith(401, 'bad_credentials');
    const password = screen.getByLabelText(/密码/) as HTMLInputElement;
    expect(document.activeElement).toBe(password);
    expect(password.selectionEnd).toBe(password.value.length);
    expect(password.selectionStart).toBe(0);
  });

  it('shows the sessions_unavailable explanation', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(503, {
        ok: false,
        error: { code: 'sessions_unavailable', message: 'no signing key' },
      }),
    );
    render(
      <LoginPage
        onApiKeyLogin={vi.fn()}
        apiKeyPending={false}
        apiKeyError={null}
        onLoggedIn={vi.fn()}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    );

    fireEvent.change(screen.getByLabelText(/登录名/), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText(/密码/), { target: { value: 'y' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByText(/控制台会话尚未配置签名密钥/)).toBeTruthy();
    expect(screen.getByText('请联系平台管理员。')).toBeTruthy();
  });
});

// modules-design-2026-12-24 11.3 row 9: it stood under the form for good, in Chinese only.
describe('LoginPage: a first sign-in', () => {
  function renderPage() {
    return render(
      <LangProvider>
        <LoginPage
          onApiKeyLogin={vi.fn()}
          apiKeyPending={false}
          apiKeyError={null}
          onLoggedIn={vi.fn()}
        />
      </LangProvider>,
    );
  }

  it('is folded, and says where a login and a temporary password come from', () => {
    renderPage();
    const help = screen.getByTestId('first-sign-in') as HTMLDetailsElement;
    expect(help.open).toBe(false);
    fireEvent.click(screen.getByText('第一次登录？'));
    expect(help.open).toBe(true);
    expect(help.textContent).toContain('管理员给你开了账户');
    expect(help.textContent).toContain('secrets/setup/initial-admin-password');
  });

  it('follows the language: nothing on the page is left in Chinese', () => {
    localStorage.setItem('nexttime.lang', 'en');
    try {
      const { container } = renderPage();
      expect(container.textContent).toContain('First time signing in?');
      expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });
});

describe('LoginPage: API-key details', () => {
  it('is collapsed by default and calls onApiKeyLogin with the trimmed key on submit', () => {
    const onApiKeyLogin = vi.fn();
    render(
      <LoginPage
        onApiKeyLogin={onApiKeyLogin}
        apiKeyPending={false}
        apiKeyError={null}
        onLoggedIn={vi.fn()}
      />,
    );

    const details = screen.getByText('用 API key 登录').closest('details');
    expect(details?.open ?? false).toBe(false);
    fireEvent.click(screen.getByText('用 API key 登录'));
    expect(screen.getByPlaceholderText('sk-...')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: '  sk-abc  ' } });
    fireEvent.click(screen.getByRole('button', { name: '用这把 key 登录' }));
    expect(onApiKeyLogin).toHaveBeenCalledWith('sk-abc');
  });

  it('shows the unauthorized inline error and disables the field while pending, from App-owned props', () => {
    const { rerender } = render(
      <LoginPage
        onApiKeyLogin={vi.fn()}
        apiKeyPending={false}
        apiKeyError={new HttpError('capability_error', 'unauthorized', 'unauthorized')}
        onLoggedIn={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText('用 API key 登录'));
    expect(screen.getByText(/这把 key 没有被接受/)).toBeTruthy();

    rerender(
      <LoginPage
        onApiKeyLogin={vi.fn()}
        apiKeyPending={true}
        apiKeyError={null}
        onLoggedIn={vi.fn()}
      />,
    );
    expect(screen.getByPlaceholderText('sk-...')).toHaveProperty('disabled', true);
  });
});

// Legacy 658: back here because the kernel stopped taking the session, the page says so.
describe('LoginPage: why sign-in is back', () => {
  function renderWith(reason?: 'sessionExpired' | 'keyInvalid') {
    return render(
      <LoginPage
        onApiKeyLogin={vi.fn()}
        apiKeyPending={false}
        apiKeyError={null}
        onLoggedIn={vi.fn()}
        reason={reason}
      />,
    );
  }

  it('an expired session: 「会话已过期」, and that what was not submitted comes back (UX P3-1 on #1029)', () => {
    renderWith('sessionExpired');
    const notice = screen.getByTestId('login-reason');
    expect(notice.textContent).toContain('会话已过期');
    expect(notice.textContent).toContain('请重新登录');
    expect(notice.textContent).toContain('没发出的文字');
    expect(notice.textContent).toContain('Skill、流程、目标计划里没保存的修改');
    // The password form is the way back; the key form stays folded.
    expect(document.querySelector('details.api-key-login')?.hasAttribute('open')).toBe(false);
    expect(document.activeElement).not.toBe(screen.getByPlaceholderText('sk-...'));
  });

  it('a key that stopped working: says so, and opens the key form', () => {
    renderWith('keyInvalid');
    expect(screen.getByTestId('login-reason').textContent).toContain('API key 已失效');
    expect(document.querySelector('details.api-key-login')?.hasAttribute('open')).toBe(true);
    // UX P3-1 on #1023: the key box is below the password form — focus goes to it.
    expect(document.activeElement).toBe(screen.getByPlaceholderText('sk-...'));
  });

  it('a first sign-in or a sign-out explains nothing', () => {
    renderWith();
    expect(screen.queryByTestId('login-reason')).toBeNull();
    expect(screen.queryByText('会话已过期')).toBeNull();
  });
});
