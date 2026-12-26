// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type PushSource, SILENT_PUSH_SOURCE } from '../lib/clients.js';
import type { TaskUpdatedPush } from '../lib/ws-client.js';
import { useGoalRefresh } from './useGoalRefresh.js';

function taskPushes() {
  const handlers = new Set<(event: TaskUpdatedPush) => void>();
  const pushes: PushSource = {
    ...SILENT_PUSH_SOURCE,
    onTaskUpdated: (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
  const send = () => {
    for (const fn of handlers) fn({ id: 't-1', status: 'completed' } as TaskUpdatedPush);
  };
  return { pushes, send, handlers };
}

describe('useGoalRefresh (legacy 1236)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('a page whose reload changes meanwhile still reads again for what the platform does next', () => {
    const { pushes, send } = taskPushes();
    const [first, second] = [vi.fn(), vi.fn()];
    const { rerender } = renderHook(
      ({ reload }) => useGoalRefresh(pushes, reload, { anyOpen: true }),
      { initialProps: { reload: first } },
    );
    send();
    expect(first).toHaveBeenCalledTimes(1);
    rerender({ reload: second });
    act(() => void vi.advanceTimersByTime(6_000));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it('with no goal open a Task update reads nothing, and leaving stops what was still to come', () => {
    const { pushes, send, handlers } = taskPushes();
    const reload = vi.fn();
    const { rerender, unmount } = renderHook(
      ({ anyOpen }) => useGoalRefresh(pushes, reload, { anyOpen }),
      { initialProps: { anyOpen: false } },
    );
    send();
    expect(reload).not.toHaveBeenCalled();
    rerender({ anyOpen: true });
    send();
    expect(reload).toHaveBeenCalledTimes(1);
    unmount();
    act(() => void vi.advanceTimersByTime(6_000));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(handlers.size).toBe(0);
  });
});
