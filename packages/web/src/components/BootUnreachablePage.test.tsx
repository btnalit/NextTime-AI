// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../lib/http-client.js';
import { BootConnecting, BootUnreachablePage } from './BootUnreachablePage.js';

afterEach(cleanup);

// Legacy 868: opening the console without reaching the platform is not being signed out.
describe('BootUnreachablePage (legacy 868)', () => {
  const NETWORK = new HttpError('network', '/api/auth/me failed: net::ERR_NETWORK_CHANGED');

  it('says the platform was not reached, not that you were signed out, and offers to try again', () => {
    const onRetry = vi.fn();
    const onSignIn = vi.fn();
    render(
      <BootUnreachablePage
        error={NETWORK}
        retrying={false}
        onRetry={onRetry}
        onSignIn={onSignIn}
      />,
    );
    const page = screen.getByTestId('boot-unreachable');
    expect(page.getAttribute('role')).toBe('alert');
    expect(page.textContent).toContain('连不上平台');
    expect(page.textContent).toContain('这不代表你被登出了');
    expect(screen.queryByLabelText(/密码/)).toBeNull();
    fireEvent.click(screen.getByTestId('boot-unreachable-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '去登录' }));
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  it('while trying again, both buttons wait', () => {
    const onRetry = vi.fn();
    render(<BootUnreachablePage error={NETWORK} retrying onRetry={onRetry} onSignIn={vi.fn()} />);
    const retry = screen.getByTestId('boot-unreachable-retry');
    expect(retry.textContent).toBe('正在重试…');
    // It keeps the focus while it waits, and a press does nothing.
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(retry);
    expect(onRetry).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: '去登录' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('while a failed read is tried again, one line says it is connecting', () => {
    render(<BootConnecting />);
    const line = screen.getByTestId('boot-connecting');
    expect(line.tagName).toBe('OUTPUT');
    expect(line.textContent).toBe('正在连接平台…');
  });
});
