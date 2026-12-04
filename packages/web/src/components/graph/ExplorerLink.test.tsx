// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPLORER_PLACEHOLDER_MARKER, resetExplorerProbeCache } from '../../lib/explorer-probe.js';
import { ExplorerLink } from './ExplorerLink.js';

const BUNDLE = '<!doctype html><html><head><title>Explorer</title></head><body></body></html>';
const PLACEHOLDER = `<!doctype html><html><head><title>${EXPLORER_PLACEHOLDER_MARKER}</title></head></html>`;

function serveExplorer(body: string): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }),
    ),
  );
}

function renderLink() {
  return render(<ExplorerLink />);
}

beforeEach(resetExplorerProbeCache);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Console redesign batch 5 (refactor plan §4.5): the third-party Explorer left the sidebar for a
 *  secondary link in 图谱's header. */
describe('ExplorerLink (graph page header, batch 5)', () => {
  it('opens the built bundle in a new tab and says so', async () => {
    serveExplorer(BUNDLE);
    renderLink();
    const link = await screen.findByTestId('graph-open-explorer');
    expect(link.getAttribute('href')).toBe('/explorer/');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    // Legacy 612: the label says what it opens; a reader hears that it leaves the page.
    expect(link.textContent).toBe('在 Explorer 中打开（在新标签页打开）');
  });

  it('is not offered while caddy serves the placeholder page', async () => {
    serveExplorer(PLACEHOLDER);
    renderLink();
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    // Let the probe's answer land: the link must still be absent once it has.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('graph-open-explorer')).toBeNull();
  });

  it('asks for no role: the Explorer’s endpoints take any member of the workspace', async () => {
    serveExplorer(BUNDLE);
    // No capability caller at all: the link must not wait on, or be withheld by, the reader's role.
    renderLink();
    expect(await screen.findByTestId('graph-open-explorer')).toBeTruthy();
  });
});
