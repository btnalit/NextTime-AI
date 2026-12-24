// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WsConnectionStatus } from '../../lib/ws-client.js';
import { CONNECTION_BAR_DELAY_MS, ConnectionBar, useConnectionDown } from './ConnectionBar.js';

function Harness({ status }: { readonly status: WsConnectionStatus }) {
  return <ConnectionBar status={status} down={useConnectionDown(status)} />;
}

/** Design-gap 2026-12-23, batch 7b: a dropped live connection is a bar over the content. */
describe('ConnectionBar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  it('says nothing while connected, and carries the state for assistive technology and e2e', () => {
    render(<Harness status="connected" />);
    wait(10_000);
    expect(screen.queryByTestId('connection-bar')).toBeNull();
    const status = screen.getByTestId('ws-status');
    expect(status.getAttribute('data-status')).toBe('connected');
    expect(status.textContent).toBe('已连接');
    expect(status.className).toBe('visually-hidden');
  });

  it('shows the bar once a drop has lasted a second, inside a live region, and goes when it is back', () => {
    const view = render(<Harness status="connected" />);
    view.rerender(<Harness status="reconnecting" />);
    expect(screen.getByTestId('ws-status').getAttribute('data-status')).toBe('reconnecting');
    wait(CONNECTION_BAR_DELAY_MS - 1);
    expect(screen.queryByTestId('connection-bar')).toBeNull();
    wait(1);
    const bar = screen.getByTestId('connection-bar');
    expect(bar.textContent).toBe('连接已断开，正在重连 · 数据可能过时');
    expect(screen.getByRole('status').contains(bar)).toBe(true);
    view.rerender(<Harness status="connected" />);
    expect(screen.queryByTestId('connection-bar')).toBeNull();
  });

  it('a drop shorter than that never moves the page', () => {
    const view = render(<Harness status="reconnecting" />);
    wait(CONNECTION_BAR_DELAY_MS / 2);
    view.rerender(<Harness status="connected" />);
    wait(10_000);
    expect(screen.queryByTestId('connection-bar')).toBeNull();
  });

  it('a connection that will not come back by itself says what to do', () => {
    render(<Harness status="closed" />);
    wait(CONNECTION_BAR_DELAY_MS);
    expect(screen.getByTestId('connection-bar').textContent).toBe(
      '连接已断开，刷新页面重新连接 · 数据可能过时',
    );
  });
});
