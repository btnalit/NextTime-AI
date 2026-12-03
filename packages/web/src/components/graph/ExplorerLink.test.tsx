// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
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

function workspaceAs(role: 'owner' | 'member'): CapabilityCaller {
  return {
    call: vi.fn(async (name: string) => {
      if (name !== 'get_workspace') throw new Error(`unscripted capability ${name}`);
      return {
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 0,
        caller: { id: `p-${role}`, role, displayName: role, kind: 'human' },
      };
    }) as CapabilityCaller['call'],
  };
}

function renderLink(http: CapabilityCaller) {
  return render(
    <PermissionsProvider>
      <ExplorerLink http={http} />
    </PermissionsProvider>,
  );
}

beforeEach(resetExplorerProbeCache);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Console redesign batch 5 (refactor plan §4.5): the third-party Explorer left the sidebar for a
 *  secondary link in 图谱's header, on the rule the sidebar item had. */
describe('ExplorerLink (graph page header, batch 5)', () => {
  it('opens the built bundle in a new tab and says so', async () => {
    serveExplorer(BUNDLE);
    const http = workspaceAs('owner');
    renderLink(http);
    const link = await screen.findByTestId('graph-open-explorer');
    expect(link.getAttribute('href')).toBe('/explorer/');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    // Legacy 612: the label says what it opens; a reader hears that it leaves the page.
    expect(link.textContent).toBe('在 Explorer 中打开（在新标签页打开）');
  });

  it('is not offered while caddy serves the placeholder page', async () => {
    serveExplorer(PLACEHOLDER);
    const http = workspaceAs('owner');
    renderLink(http);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await waitFor(() => expect(vi.mocked(http.call)).toHaveBeenCalled());
    expect(screen.queryByTestId('graph-open-explorer')).toBeNull();
  });

  it('is not offered to a member, whom the Explorer’s endpoints refuse (D9)', async () => {
    serveExplorer(BUNDLE);
    const http = workspaceAs('member');
    renderLink(http);
    await waitFor(() => expect(vi.mocked(http.call)).toHaveBeenCalled());
    // Give both reads time to land: the link must still be absent once the role is known.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('graph-open-explorer')).toBeNull();
  });
});
