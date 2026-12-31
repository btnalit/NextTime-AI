// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useResource } from './useResource.js';

afterEach(cleanup);

describe('useResource', () => {
  it('a change made while a read is on its way is not undone by the answer to that read', async () => {
    const answers: ((rows: string[]) => void)[] = [];
    const load = () =>
      new Promise<string[]>((resolve) => {
        answers.push(resolve);
      });
    const { result } = renderHook(() => useResource(load));
    await act(async () => answers[0]?.(['a']));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));

    let reloaded: Promise<void> = Promise.resolve();
    act(() => {
      reloaded = result.current.reload();
    });
    // The queue's own case: a request approved while the list is being read again.
    act(() => result.current.mutate((rows) => rows.filter((row) => row !== 'a')));
    await act(async () => answers[1]?.(['a', 'b']));
    expect(result.current.state).toMatchObject({ data: [], refreshing: true });

    await act(async () => {
      answers[2]?.(['b']);
      await reloaded;
    });
    expect(result.current.state).toMatchObject({ data: ['b'], refreshing: false });
    expect(answers).toHaveLength(3);
  });
});
