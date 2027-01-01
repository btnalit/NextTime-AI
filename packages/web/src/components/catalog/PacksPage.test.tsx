// @vitest-environment jsdom
import type { PackWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { PackTab } from '../../lib/router.js';
import { PacksPage } from './PacksPage.js';

afterEach(cleanup);

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown>,
): CapabilityCaller & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push(name);
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function Harness({
  http,
  initialTab,
  onTabChange,
}: {
  readonly http: CapabilityCaller;
  readonly initialTab: PackTab;
  readonly onTabChange?: (tab: PackTab) => void;
}) {
  const [tab, setTab] = useState<PackTab>(initialTab);
  return (
    <PermissionsProvider>
      <PacksPage
        http={http}
        tab={tab}
        onTabChange={(next) => {
          onTabChange?.(next);
          setTab(next);
        }}
        onSelectItem={() => {}}
      />
    </PermissionsProvider>
  );
}

/** Console redesign batch 4b (refactor plan §4.2): 能力包 is its own page — the packs this
 *  deployment ships and every install of one — instead of two of 能力目录's tabs. */
describe('PacksPage (能力包, batch 4b)', () => {
  const empty = () =>
    scriptedHttp({
      list_packs: () => ({ items: [] }),
      list_change_segments: () => ({ items: [] }),
    });

  it('names itself under 能力 and offers its three parts as page tabs, 已安装 first', async () => {
    render(<Harness http={empty()} initialTab="packs" />);
    expect(screen.getByRole('heading', { level: 1, name: '能力包' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' }).textContent).toContain('能力');
    const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent);
    expect(tabs).toEqual(['已安装', '可安装', '安装记录']);
    expect(screen.getByTestId('packs-tab-packs').getAttribute('aria-selected')).toBe('true');
    await screen.findByTestId('catalog-packs-empty');
    // Only the definitions live on 能力目录 now: no Operation / Skill tab here.
    expect(screen.queryByRole('tab', { name: /^动作/ })).toBeNull();
  });

  it('安装记录 lists the installs, and reads none of 可安装', async () => {
    const http = empty();
    const onTabChange = vi.fn();
    render(<Harness http={http} initialTab="packs" onTabChange={onTabChange} />);
    await screen.findByTestId('catalog-packs-empty');
    fireEvent.click(screen.getByTestId('packs-tab-changes'));
    expect(onTabChange).toHaveBeenCalledWith('changes');
    await screen.findByTestId('catalog-changes-empty');
    await waitFor(() => expect(http.calls).toContain('list_change_segments'));
  });

  it('opens 安装记录 directly when the address names it', async () => {
    const http = empty();
    render(<Harness http={http} initialTab="changes" />);
    expect(screen.getByTestId('packs-tab-changes').getAttribute('aria-selected')).toBe('true');
    await screen.findByTestId('catalog-changes-empty');
    expect(screen.queryByTestId('catalog-packs')).toBeNull();
  });

  it('closing an installed pack goes back to 已安装, though its address is packs/<name>', async () => {
    const onTabChange = vi.fn();
    const onSelectItem = vi.fn();
    const installed: PackWire = {
      name: 'knowledge',
      source: 'builtin',
      summary: 'Notes',
      latestVersion: 1,
      versions: [],
      status: 'up_to_date',
      installedVersion: 1,
      components: [],
      requirements: [],
      dependencies: [],
    };
    // The narrow layout: the pack is in a sheet, and closing it is how a reader goes back.
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: true,
      media,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    try {
      render(
        <PermissionsProvider>
          <PacksPage
            http={scriptedHttp({ list_packs: () => ({ items: [installed] }) })}
            tab="packs"
            itemId="knowledge"
            onTabChange={onTabChange}
            onSelectItem={onSelectItem}
          />
        </PermissionsProvider>,
      );
      await screen.findByTestId('catalog-pack-detail');
      fireEvent.click(screen.getByTestId('catalog-detail-close'));
      expect(onTabChange).toHaveBeenCalledWith('installed');
      expect(onSelectItem).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
