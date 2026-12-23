// @vitest-environment jsdom
import { useState } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useFocusAfterRender } from './useFocusAfterRender.js';

/**
 * A press that lands between a commit and that commit's effects (data arriving as the reader
 * presses): React runs those older effects before it renders the press's own change, so the
 * control to focus is not there yet. No `act`, which would run the effects early and hide this.
 */
let show: (value: string) => void = () => undefined;

function Fold() {
  const [data, setData] = useState('loading');
  const [folded, setFolded] = useState(false);
  const focusAfterRender = useFocusAfterRender();
  show = setData;
  // A render longer than the scheduler's slice, so it yields before running the effects.
  const start = performance.now();
  while (performance.now() - start < 12) {}
  return (
    <div data-testid="fold" data-loaded={data}>
      {folded ? (
        <button type="button" id="unfold">
          unfold
        </button>
      ) : (
        <button
          type="button"
          id="fold"
          onClick={() => {
            setFolded(true);
            focusAfterRender(() => document.getElementById('unfold'));
          }}
        >
          fold
        </button>
      )}
    </div>
  );
}

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
  vi.unstubAllGlobals();
});

it('focuses the new control when the press lands before the last commit ran its effects', async () => {
  root.render(<Fold />);
  await vi.waitFor(() => expect(document.getElementById('fold')).not.toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 20));

  const pressed = new Promise<void>((resolve) => {
    // Its callback is a microtask of the commit, ahead of the task that runs the effects.
    const observer = new MutationObserver(() => {
      observer.disconnect();
      document.getElementById('fold')?.click();
      resolve();
    });
    observer.observe(host, { attributes: true, subtree: true });
  });
  show('loaded');
  await pressed;
  await vi.waitFor(() => expect(document.getElementById('unfold')).not.toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(document.activeElement?.id).toBe('unfold');
});
