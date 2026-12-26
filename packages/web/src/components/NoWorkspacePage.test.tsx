// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WireUser } from '../lib/auth-api.js';
import { NoWorkspacePage } from './NoWorkspacePage.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const USER: WireUser = {
  id: 'u1',
  login: 'e2e-admin',
  displayName: 'E2E Admin',
  platformRole: 'admin',
  mustChangePassword: false,
};

describe('NoWorkspacePage', () => {
  it('shows the user identity and offers account settings / Sign out', () => {
    const onOpenAccount = vi.fn();
    const onLogout = vi.fn();
    render(<NoWorkspacePage user={USER} onOpenAccount={onOpenAccount} onLogout={onLogout} />);

    expect(screen.getByText('你还不属于任何工作区')).toBeTruthy();
    expect(screen.getByText('已登录为 E2E Admin')).toBeTruthy();
    expect(screen.getByText('e2e-admin')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /账户设置/ }));
    expect(onOpenAccount).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /登出/ }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it('copies the login, and nothing else', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<NoWorkspacePage user={USER} onOpenAccount={vi.fn()} onLogout={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '复制我的登录名' }));
    expect(await screen.findByRole('button', { name: '已复制' })).toBeTruthy();
    expect(writeText.mock.calls).toEqual([['e2e-admin']]);
  });

  // A console on plain http has no `navigator.clipboard`.
  it('selects the login instead where the browser will not copy', async () => {
    vi.stubGlobal('navigator', {});
    render(<NoWorkspacePage user={USER} onOpenAccount={vi.fn()} onLogout={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '复制我的登录名' }));
    expect(await screen.findByText(/浏览器不允许自动复制/)).toBeTruthy();
    await waitFor(() => expect(document.getSelection()?.toString()).toBe('e2e-admin'));

    // Clicking elsewhere drops the selection; the line above still says the login is selected.
    document.getSelection()?.removeAllRanges();
    fireEvent.click(screen.getByRole('button', { name: '复制我的登录名' }));
    await waitFor(() => expect(document.getSelection()?.toString()).toBe('e2e-admin'));
  });
});
