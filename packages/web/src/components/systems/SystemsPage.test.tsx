// @vitest-environment jsdom
import type { ExecutionReadinessWire } from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { GrantRow, PrincipalRow } from '../../lib/governance.js';
import { HttpError } from '../../lib/http-client.js';
import { LangProvider } from '../../lib/i18n.js';
import {
  type SystemView,
  type SystemsTab,
  hrefs,
  navigate,
  routeFromHash,
} from '../../lib/router.js';
import { governanceFields } from '../connect/governance-fixtures.test-helpers.js';
import { comboboxOptionTexts, openCombobox } from '../kit/combobox.test-helpers.js';
import { tipOf } from '../kit/info-tip.test-helpers.js';
import { SystemsPage, type SystemsPageProps } from './SystemsPage.js';

afterEach(() => {
  cleanup();
  // Batch 5: the page's tab is in the address — each test starts on the page's own default.
  window.history.replaceState(null, '', '#/');
});

function workspace(role: string, id = 'p-self') {
  return {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 1,
    caller: { id, role, displayName: 'Self', kind: 'human' },
  };
}

function readiness(overrides: Partial<ExecutionReadinessWire> = {}): ExecutionReadinessWire {
  return {
    principalId: 'p-self',
    ready: false,
    missing: [],
    gates: [],
    workers: [],
    ...overrides,
  };
}

function gate(overrides: Partial<ExecutionReadinessWire['gates'][number]> = {}) {
  return {
    gateId: 'gk-1',
    name: 'Docker prod',
    granted: true,
    publishedOperationCount: 3,
    observeOperationCount: 2,
    executeOperationCount: 1,
    disabledOperations: [],
    definitionMismatch: [],
    excludedByPolicy: false,
    excludedByProfile: false,
    inEntryScope: true,
    workerDefinitionIds: ['wd-1'],
    status: 'direct' as const,
    ...overrides,
  };
}

function principal(overrides: Partial<PrincipalRow> = {}): PrincipalRow {
  return {
    id: 'p-2',
    kind: 'human',
    role: 'member',
    displayName: 'Bob',
    createdAt: '2026-09-01T00:00:00.000Z',
    hasApiKey: false,
    ...overrides,
  };
}

function grant(overrides: Partial<GrantRow> = {}): GrantRow {
  return {
    id: 'grant-1',
    principalId: 'p-2',
    resourceType: 'gatekeeper',
    resourceId: 'gk-1',
    status: 'active',
    grantedBy: 'p-self',
    createdAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  };
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  const base: Record<string, (params: unknown) => unknown | Promise<unknown>> = {
    get_workspace: () => workspace('owner'),
    list_connection_requests: () => ({ items: [] }),
    list_available_gate_instances: () => ({ items: [] }),
    // The system open beside the list is probed; `ok` unless a test says otherwise.
    get_gatekeeper: (params) => ({
      ...listedGate((params as { gatekeeperId: string }).gatekeeperId, 'Docker prod'),
      operations: [],
    }),
    list_operations: (params) => {
      const gatekeeperId = (params as { gatekeeperId?: string }).gatekeeperId;
      return { items: gatekeeperId ? [] : [] };
    },
    list_principals: () => ({ items: [] }),
    list_grants: () => ({ items: [] }),
    // Legacy 716: an owner's page reads it for the 换地址待审批 marks.
    list_gatekeepers: () => ({ items: [] }),
    execution_readiness: () => readiness({ principalId: 'p-self' }),
    resolve_refs: () => ({ items: [] }),
    ...handlers,
  };
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = base[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

/** The page as `routes.tsx` mounts it: the open system is the one in the address. */
function RoutedPage(props: Omit<SystemsPageProps, 'selectedGatekeeperId' | 'onSelectGatekeeper'>) {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const follow = () => setHash(window.location.hash);
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const route = routeFromHash(hash);
  return (
    <SystemsPage
      {...props}
      selectedGatekeeperId={route.kind === 'systems' ? route.gatekeeperId : undefined}
      onSelectGatekeeper={(id, options) =>
        navigate(id ? hrefs.gatekeeper(id) : hrefs.systems(), options)
      }
    />
  );
}

/** `tab`: open 系统与授权 on that tab (console redesign batch 5: 已接入 · 可启用 · 连接申请), as a
 *  link to it would. */
function renderPage(
  http: CapabilityCaller,
  platformAdmin = false,
  trialWorkspace = false,
  tab?: SystemsTab,
) {
  if (tab !== undefined) window.history.replaceState(null, '', hrefs.systemsTab(tab));
  return render(
    <PermissionsProvider>
      <RoutedPage http={http} platformAdmin={platformAdmin} trialWorkspace={trialWorkspace} />
    </PermissionsProvider>,
  );
}

/** The system open beside the list: the first one, as on a desktop with nothing chosen yet. */
function systemDetail(): Promise<HTMLElement> {
  return screen.findByTestId('system-detail');
}

/** One of the open system's own tabs. */
async function openView(view: SystemView): Promise<HTMLElement> {
  const detail = await systemDetail();
  fireEvent.click(await within(detail).findByTestId(`system-view-${view}`));
  return detail;
}

/** A Gatekeeper as `list_gatekeepers` lists it (legacy 716 adds the owner's mark to it). */
function listedGate(id: string, name: string) {
  return {
    id,
    name,
    kind: 'http',
    status: 'active',
    operationCount: 3,
    createdAt: '2026-11-01T00:00:00.000Z',
  };
}

/** An open proposal to move `gk-1`. */
const PENDING_MOVE = {
  id: 'gac-1',
  gatekeeperId: 'gk-1',
  fromEndpoint: 'http://gate-a:8090',
  toEndpoint: 'https://gate-b.example.com',
  status: 'proposed',
  impact: {
    publishedOperationCount: 3,
    grantCount: 1,
    autoApprovedOperations: [],
    workerDefinitionCount: 1,
    inFlightActionRequestCount: 0,
  },
  previewDigest: 'p'.repeat(64),
  proposedBy: 'p-self',
  createdAt: '2026-11-13T00:00:00.000Z',
  expiresAt: '2026-11-14T00:00:00.000Z',
  decidedAt: null,
  rejectionReason: null,
};

/** A connection request row as `list_connection_requests` returns it. */
function requestRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cr-1',
    status: 'requested',
    kind: 'http',
    target: 'https://inventory.example.com',
    requestedBy: 'p-2',
    gatekeeperId: null,
    completedBy: null,
    requestedAt: '2026-09-01T00:00:00.000Z',
    completedAt: null,
    ...overrides,
  };
}

/** A workspace Gatekeeper linked to the platform instance `stock`. */
const LINKED_STOCK_INSTANCE = {
  gateId: 'stock',
  displayName: '库存',
  connector: 'openapi',
  transportKind: 'http',
  status: 'enabled',
  health: 'ok',
  operationCount: 2,
  gatekeeperId: 'gk-1',
  credentialMode: 'connected_account',
};

/** Radix `DropdownMenu`'s trigger opens on `onPointerDown` under jsdom — plain `fireEvent.click`
 *  leaves it closed (same as `ConnectionsPage.test.tsx`'s own note before this lane). */
function openConnectMoreMenu(): void {
  fireEvent.pointerDown(screen.getByTestId('connect-system-more'), { button: 0 });
}

/** Legacy 456: the platform's adopted manifest for `stock`, `stock.adjust` tightened in it. */
function driftPreview(adjustAligned = false) {
  const adjust = governanceFields({
    mode: 'execute',
    blastRadius: 'medium',
    autoApprovable: false,
  });
  return {
    gateId: 'stock',
    wouldLink: null,
    ambiguousCandidates: [],
    operationsToImport: [],
    operationsAlreadyPresent: [
      {
        name: 'stock.adjust',
        existing: {
          ...(adjustAligned
            ? adjust
            : governanceFields({ mode: 'execute', blastRadius: 'low', autoApprovable: true })),
          status: 'published',
        },
        announced: adjust,
        differs: !adjustAligned,
        definitionDiffers: false,
        direction: adjustAligned ? 'neutral' : 'tightened',
      },
      {
        name: 'stock.get',
        existing: {
          ...governanceFields({ mode: 'observe', blastRadius: 'low', autoApprovable: true }),
          status: 'published',
        },
        announced: governanceFields({ mode: 'observe', blastRadius: 'low', autoApprovable: true }),
        differs: false,
        definitionDiffers: false,
        direction: 'neutral',
      },
    ],
    manifestDigest: 'digest-stock',
    awaitingPlatformAdoption: null,
  };
}

describe('SystemsPage', () => {
  it('empty state: no system yet points at the one "接入一个系统" action in the header', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ principalId: 'p-self', missing: [{ code: 'no_enabled_gate' }] }),
    });
    renderPage(http);
    const empty = await screen.findByTestId('systems-empty');
    expect(empty.textContent).toContain('还没有接入任何系统');
    // Audit P1-16: one primary button on the page, not a second copy inside the empty state.
    expect(within(empty).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByTestId('connect-system-button'));
    const drawer = await screen.findByTestId('connect-system-drawer');
    expect(within(drawer).getByTestId('connect-system-launcher')).toBeTruthy();
  });

  it('legacy 805: in English, the 「接入一个系统」 drawer’s subtitle names the steps in English', async () => {
    localStorage.setItem('nexttime.lang', 'en');
    try {
      const http = scriptedHttp({
        execution_readiness: () =>
          readiness({ principalId: 'p-self', missing: [{ code: 'no_enabled_gate' }] }),
      });
      render(
        <LangProvider>
          <PermissionsProvider>
            <RoutedPage http={http} platformAdmin={false} trialWorkspace={false} />
          </PermissionsProvider>
        </LangProvider>,
      );
      fireEvent.click(await screen.findByTestId('connect-system-button'));
      const drawer = await screen.findByTestId('connect-system-drawer');
      expect(drawer.textContent).toContain(
        'Type → Connection & credentials → Capabilities & policy → Handshake',
      );
      expect(drawer.textContent).not.toMatch(/选类型|握手验证/);
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });

  it('P1-16: with instances waiting to be enabled, the empty state says so instead of "nothing connected"', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ principalId: 'p-self', missing: [{ code: 'no_enabled_gate' }] }),
      list_available_gate_instances: () => ({
        items: [
          {
            gateId: 'docker',
            displayName: 'Docker',
            connector: 'docker',
            transportKind: 'cli',
            status: 'available',
            health: 'ok',
            operationCount: 3,
            gatekeeperId: null,
          },
        ],
      }),
    });
    window.history.replaceState(null, '', hrefs.systems());
    renderPage(http);
    const empty = await screen.findByTestId('systems-empty');
    await waitFor(() => expect(empty.textContent).toContain('有 1 个系统已就绪，等待启用'));
    expect(empty.textContent).not.toContain('还没有接入任何系统');
    expect(within(empty).getByTestId('systems-empty-see-available')).toBeTruthy();
    // Batch 5: the button goes to 可启用, which says so in the address.
    fireEvent.click(within(empty).getByTestId('systems-empty-see-available'));
    await screen.findByTestId('available-gate-docker');
    expect(screen.getByTestId('systems-tab-available').getAttribute('aria-selected')).toBe('true');
    expect(window.location.hash).toBe('#/govern/systems?tab=available');
  });

  it('batch 5 (系统与授权分段): three tabs — 已接入 by default — each with how many it holds', async () => {
    window.history.replaceState(null, '', hrefs.systems());
    const http = scriptedHttp({
      list_available_gate_instances: () => ({
        items: [
          LINKED_STOCK_INSTANCE,
          { ...LINKED_STOCK_INSTANCE, gateId: 'docker', displayName: 'Docker', gatekeeperId: null },
        ],
      }),
      list_connection_requests: () => ({ items: [requestRow()] }),
    });
    renderPage(http);
    const strip = await screen.findByRole('tablist', { name: '系统与授权' });
    await waitFor(() =>
      expect(
        within(strip)
          .getAllByRole('tab')
          .map((tab) => tab.textContent),
      ).toEqual(['已接入', '可启用1', '连接申请1']),
    );
    expect(screen.getByTestId('systems-tab-connected').getAttribute('aria-selected')).toBe('true');
    // Only the selected part renders: no request row and no instance row on 已接入.
    expect(screen.queryByTestId('request-row')).toBeNull();
    expect(screen.queryByTestId('available-gate-docker')).toBeNull();
    fireEvent.click(screen.getByTestId('systems-tab-requests'));
    await screen.findByTestId('request-row');
    expect(window.location.hash).toBe('#/govern/systems?tab=requests');
    fireEvent.click(screen.getByTestId('systems-tab-connected'));
    expect(window.location.hash).toBe('#/govern/systems');
  });

  it('batch 9c: two systems with one name are told apart by their short id; a name of its own shows none', async () => {
    renderPage(
      scriptedHttp({
        execution_readiness: () =>
          readiness({
            gates: [
              gate({ gateId: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'orders' }),
              gate({ gateId: 'bbbbbbbb-0000-4000-8000-000000000002', name: 'orders' }),
              gate({ gateId: 'cccccccc-0000-4000-8000-000000000003', name: 'billing' }),
            ],
          }),
      }),
    );
    const rows = await screen.findAllByTestId('gatekeeper-card');
    expect(rows.map((row) => /[abc]{8}/.exec(row.textContent ?? '')?.[0])).toEqual([
      'aaaaaaaa',
      'bbbbbbbb',
      undefined,
    ]);
  });

  it('batch 5: a reader who neither makes nor answers connection requests gets no 连接申请 tab', async () => {
    renderPage(
      scriptedHttp({ get_workspace: () => workspace('auditor') }),
      false,
      false,
      'requests',
    );
    const strip = await screen.findByRole('tablist', { name: '系统与授权' });
    await waitFor(() => expect(within(strip).queryByRole('tab', { name: /连接申请/ })).toBeNull());
    // The address asked for it; the page shows its default instead.
    expect(screen.getByTestId('systems-tab-connected').getAttribute('aria-selected')).toBe('true');
  });

  it('#541 acceptance: an auditor gets a read-only page — no readiness read, no 接入一个系统, no 录入我的凭证', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspace('auditor'),
      list_available_gate_instances: () => ({
        items: [
          {
            gateId: 'gate-1',
            displayName: 'Docker prod',
            status: 'active',
            health: 'healthy',
            operationCount: 3,
            connector: 'docker',
            transportKind: 'http',
            target: 'docker-prod',
            trust: 'platform',
            gatekeeperId: 'gk-1',
          },
        ],
      }),
    });
    renderPage(http);
    expect((await screen.findByTestId('systems-read-only')).textContent).toContain('只读');
    // Batch 5: the systems the platform prepared are under 可启用.
    expect(screen.getByTestId('systems-read-only').textContent).toContain('「可启用」');
    fireEvent.click(screen.getByTestId('systems-tab-available'));
    await waitFor(() => expect(screen.getByText('Docker prod')).toBeTruthy());
    expect(screen.queryByTestId('connect-system-button')).toBeNull();
    expect(screen.queryByText('录入我的凭证')).toBeNull();
    expect(screen.queryByText('连接申请')).toBeNull();
    expect(http.calls.some((call) => call.name === 'execution_readiness')).toBe(false);
  });

  it('#541 review: a member is told an owner enables the waiting systems, not to enable them', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspace('member'),
      execution_readiness: () =>
        readiness({ principalId: 'p-self', missing: [{ code: 'no_enabled_gate' }] }),
      list_available_gate_instances: () => ({
        items: [
          {
            gateId: 'docker',
            displayName: 'Docker',
            connector: 'docker',
            transportKind: 'cli',
            status: 'available',
            health: 'ok',
            operationCount: 3,
            gatekeeperId: null,
          },
          {
            gateId: 'ragflow',
            displayName: 'RagFlow',
            connector: 'ragflow',
            transportKind: 'http',
            status: 'available',
            health: 'ok',
            operationCount: 2,
            gatekeeperId: 'gk-already-enabled',
          },
        ],
      }),
    });
    renderPage(http);
    const empty = await screen.findByTestId('systems-empty');
    // Only the instance not enabled yet counts.
    await waitFor(() =>
      expect(empty.textContent).toContain('有 1 个系统已就绪，等工作区所有者启用'),
    );
    expect(empty.textContent).toContain('请联系工作区所有者');
    expect(empty.textContent).not.toContain('等待启用');
  });

  it('P0-4: an admin with a discovered but not enabled instance is told so and linked to enable it', async () => {
    const http = scriptedHttp({
      list_gate_instances: () => ({
        items: [
          {
            gateId: 'gate-mcp-1',
            connector: 'fixture-mcp',
            displayName: 'Fixture MCP',
            transportKind: 'mcp',
            target: 'http://mcp.example.invalid',
            endpoint: 'http://gate.example.invalid',
            status: 'discovered',
            trust: 'byo',
            health: 'ok',
            lastSeenAt: null,
            lastCheckedAt: null,
            operationCount: 2,
            enabledWorkspaces: [],
          },
        ],
      }),
    });
    window.history.replaceState(null, '', hrefs.systemsTab('available'));
    render(
      <PermissionsProvider>
        <RoutedPage http={http} platformAdmin />
      </PermissionsProvider>,
    );
    const empty = await screen.findByTestId('available-gates-empty');
    await waitFor(() => expect(empty.textContent).toContain('1 个门实例还没启用'));
    expect(screen.getByTestId('available-gates-enable-link').getAttribute('href')).toBe(
      '#/platform/integrations/gate-mcp-1',
    );
  });

  it('legacy 153 ⑥: when every instance on the platform is offline it says so, not "no instance yet"', async () => {
    const http = scriptedHttp({
      list_gate_instances: () => ({
        items: [
          {
            gateId: 'gate-lost-1',
            connector: 'fixture-mcp',
            displayName: 'Fixture MCP',
            transportKind: 'mcp',
            target: 'http://mcp.example.invalid',
            endpoint: 'http://gate.example.invalid',
            status: 'lost',
            trust: 'byo',
            health: 'unreachable',
            lastSeenAt: null,
            lastCheckedAt: null,
            operationCount: 2,
            enabledWorkspaces: [],
          },
        ],
      }),
    });
    window.history.replaceState(null, '', hrefs.systemsTab('available'));
    render(
      <PermissionsProvider>
        <RoutedPage http={http} platformAdmin />
      </PermissionsProvider>,
    );
    const empty = await screen.findByTestId('available-gates-empty');
    await waitFor(() => expect(empty.textContent).toContain('1 个门实例都离线了'));
    expect(empty.textContent).not.toContain('还没有任何门实例');
    expect(screen.getByTestId('available-gates-lost-link').getAttribute('href')).toBe(
      '#/platform/integrations/gate-lost-1',
    );
  });

  it('P0-4: a non-admin is told who has to enable an instance', async () => {
    renderPage(scriptedHttp({}), false, false, 'available');
    const empty = await screen.findByTestId('available-gates-empty');
    expect(empty.textContent).toContain('请联系平台管理员');
  });

  it('bugfix (PR #324 review): the selected 连接申请 filter tab renders its visible label (kit/tabs, not an invisible primary-button pill)', async () => {
    const http = scriptedHttp({});
    renderPage(http, false, false, 'requests');
    const tab = await screen.findByRole('tab', { name: '已申请' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(tab.textContent?.trim()).not.toBe('');
    expect(tab.textContent).toContain('已申请');
    const allTab = screen.getByRole('tab', { name: '全部' });
    expect(allTab.getAttribute('aria-selected')).toBe('false');
  });

  it('legacy sweep (console batch, 2026-10-16): a connection request names its kind as SSH, not the raw ssh', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({
        items: [
          {
            id: 'cr-1',
            status: 'requested',
            kind: 'ssh',
            target: 'ops@build-01',
            requestedBy: 'p-2',
            gatekeeperId: null,
            completedBy: null,
            requestedAt: '2026-09-01T00:00:00.000Z',
            completedAt: null,
          },
        ],
      }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    expect(within(row).getByTestId('request-kind').textContent).toBe('SSH');
    expect(within(row).queryByText('ssh')).toBeNull();
  });

  it('legacy 247: a masked request address says it carried a credential, and the requester shows by name', async () => {
    const http = scriptedHttp({
      list_principals: () => ({
        items: [principal({ id: 'p-2', displayName: 'Bob' })],
      }),
      list_connection_requests: () => ({
        items: [
          {
            id: 'cr-1',
            status: 'requested',
            kind: 'http',
            target: '[redacted]',
            requestedBy: 'p-2',
            gatekeeperId: null,
            completedBy: null,
            requestedAt: '2026-09-01T00:00:00.000Z',
            completedAt: null,
          },
        ],
      }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    expect(within(row).getByTestId('request-target-masked').textContent).toContain('带有凭据');
    expect(within(row).queryByText('[redacted]')).toBeNull();
    await waitFor(() => expect(within(row).getByTestId('request-by').textContent).toContain('Bob'));
  });

  it('legacy 247 (#661 UX acceptance P3): completing a request names its requester in the form header', async () => {
    const http = scriptedHttp({
      list_principals: () => ({
        items: [principal({ id: 'p-2', displayName: 'Bob' })],
      }),
      mint_connection_secret: () => ({
        connectionSecret: `ntgc1_${'c'.repeat(32)}_${'d'.repeat(64)}`,
      }),
      list_connection_requests: () => ({
        items: [
          {
            id: 'cr-1',
            status: 'requested',
            kind: 'http',
            target: 'https://inventory.example.com',
            requestedBy: 'p-2',
            gatekeeperId: null,
            completedBy: null,
            requestedAt: '2026-09-01T00:00:00.000Z',
            completedAt: null,
          },
        ],
      }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    await waitFor(() => expect(within(row).getByTestId('request-by').textContent).toContain('Bob'));
    fireEvent.click(within(row).getByRole('button', { name: '完成' }));
    const drawer = await screen.findByTestId('complete-connection-drawer');
    expect(within(drawer).getByTestId('cc-requester').textContent).toBe('Bob');
  });

  it('legacy 520: opened for one gate’s 「录入我的凭证」, its button takes the focus and the address drops the query', async () => {
    window.location.hash = hrefs.gateCredential('gk-1');
    try {
      const http = scriptedHttp({
        list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
      });
      renderPage(http);
      const row = await screen.findByTestId('available-gate-stock');
      const button = within(row).getByTestId('gate-credential-token-button');
      await waitFor(() => expect(document.activeElement).toBe(button));
      // Batch 5: the credential link lands on 可启用, and the address says so.
      expect(window.location.hash).toBe(hrefs.systemsTab('available'));
      expect(screen.queryByTestId('available-gates-credential-missing')).toBeNull();
    } finally {
      window.location.hash = '';
    }
  });

  it('legacy 520: a gate with no 「录入我的凭证」 here says so instead', async () => {
    window.location.hash = hrefs.gateCredential('gk-elsewhere');
    try {
      const http = scriptedHttp({
        list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
      });
      renderPage(http);
      const notice = await screen.findByTestId('available-gates-credential-missing');
      expect(notice.textContent).toContain('不在下面的平台实例里');
      expect(notice.textContent).toContain('到「已接入」里打开它');
      expect(document.activeElement).not.toBe(screen.getByTestId('gate-credential-token-button'));
    } finally {
      window.location.hash = '';
    }
  });

  it('legacy 1025: a link to the 「录入我的凭证」 of a gate on a shared credential says it takes none from the reader', async () => {
    window.location.hash = hrefs.gateCredential('gk-1');
    try {
      const http = scriptedHttp({
        list_available_gate_instances: () => ({
          items: [{ ...LINKED_STOCK_INSTANCE, credentialMode: 'shared' }],
        }),
      });
      renderPage(http);
      const notice = await screen.findByTestId('available-gates-credential-missing');
      expect(notice.textContent).toContain('不按成员各自的账户执行');
      const row = await screen.findByTestId('available-gate-stock');
      expect(within(row).queryByTestId('gate-credential-token-button')).toBeNull();
    } finally {
      window.location.hash = '';
    }
  });

  it('legacy 247 (review #501 on #661): an address masked in place inside its path is still said to be hidden', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({
        items: [
          {
            id: 'cr-2',
            status: 'requested',
            kind: 'http',
            target: 'https://api.example.com/hook/[redacted]/x',
            requestedBy: 'p-2',
            gatekeeperId: null,
            completedBy: null,
            requestedAt: '2026-09-01T00:00:00.000Z',
            completedAt: null,
          },
        ],
      }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    expect(within(row).getByTestId('request-target-masked')).toBeTruthy();
    expect(row.textContent).not.toContain('[redacted]');
  });

  it('legacy 247: an address the kernel cut a credential out of (targetRedacted) is shown with a note, and so is its cancel confirm', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({
        items: [
          {
            id: 'cr-3',
            status: 'requested',
            kind: 'http',
            target: 'https://api.example.com/x',
            targetRedacted: true,
            requestedBy: 'p-self',
            gatekeeperId: null,
            completedBy: null,
            requestedAt: '2026-09-01T00:00:00.000Z',
            completedAt: null,
          },
        ],
      }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    expect(row.textContent).toContain('https://api.example.com/x');
    expect(within(row).getByTestId('request-target-cut').textContent).toBe(
      '已去掉地址里的凭据部分',
    );
    expect(within(row).queryByTestId('request-target-masked')).toBeNull();
    fireEvent.click(within(row).getByTestId('cancel-request-cr-3'));
    const confirm = await screen.findByTestId('cancel-request-confirm');
    expect(confirm.textContent).toContain('https://api.example.com/x（已去掉地址里的凭据部分）');
  });

  it('owner view: shows every grantee with a reachability chip and reason, and wires grant + revoke', async () => {
    const http = scriptedHttp({
      execution_readiness: (params) => {
        const principalId = (params as { principalId?: string }).principalId ?? 'p-self';
        if (principalId === 'p-2') {
          return readiness({
            principalId: 'p-2',
            gates: [
              gate({
                status: 'unreachable',
                reason: 'excluded_by_profile',
              }),
            ],
          });
        }
        return readiness({
          principalId: 'p-self',
          ready: true,
          gates: [gate()],
          workers: [
            {
              definitionId: 'wd-1',
              version: 1,
              name: 'ops-runner',
              delegable: true,
              reachableGateCount: 1,
              blockedBy: [],
            },
          ],
        });
      },
      list_principals: () => ({
        items: [principal(), principal({ id: 'p-self', displayName: 'Alice', role: 'owner' })],
      }),
      list_grants: () => ({ items: [grant()] }),
      revoke_capability: () => grant({ status: 'revoked' }),
    });
    renderPage(http);

    const card = (await screen.findAllByTestId('gatekeeper-card')).find((el) =>
      el.textContent?.includes('Docker prod'),
    ) as HTMLElement;
    expect(card).toBeTruthy();

    // Ops summary from the baseline (self) readiness read.
    expect(within(card).getByTestId('gatekeeper-ops-summary').textContent).toBe(
      '3 个动作 · 1 人已授权',
    );

    // Batch 9c: it is open beside the list, on 「授权」. Legacy 1126: the short id is monospace.
    const drawer = await systemDetail();
    expect(within(drawer).getByRole('heading', { name: 'Docker prod' })).toBeTruthy();
    expect(drawer.querySelector('.mono[data-volatile]')?.textContent).toBe('gk-1');
    expect(within(drawer).getByTestId('gatekeeper-reachability').textContent).toContain(
      '你：可直接调用',
    );

    // 授权: Bob's row shows the unreachable chip and the excluded-by-profile reason text.
    const list = within(drawer).getByTestId('system-access-list');
    await waitFor(() => expect(within(list).getByText('Bob')).toBeTruthy());
    const row = within(list).getByTestId('system-access-row');
    expect(row.textContent).toContain('用不了');
    expect(row.textContent).toContain('取消了勾选');

    // 哪些 Worker 覆盖, under 「动作」.
    await openView('actions');
    expect(within(drawer).getByTestId('system-worker-coverage').textContent).toContain(
      'ops-runner',
    );

    // Revoke: Bob's existing grant.
    await openView('access');
    fireEvent.click(within(drawer).getByTestId('gatekeeper-revoke-grant-1'));
    const confirm = await screen.findByTestId('gatekeeper-revoke-confirm-grant-1');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.filter((call) => call.name === 'revoke_capability')).toEqual([
        { name: 'revoke_capability', params: { grantId: 'grant-1' } },
      ]),
    );
    // The row went, and the button in it: 「授权…」 has the focus.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('gatekeeper-grant-button')),
    );

    // Grant: opens the shared drawer locked to this gate. One system's action, so secondary — the
    // page's one primary is 接入一个系统 in the header (batch 5, visual spec V7).
    // kit/button's primary carries `bg-primary` (the old ui/Button's was `btn-primary`).
    expect(
      within(await systemDetail()).getByTestId('gatekeeper-grant-button').className,
    ).not.toContain('bg-primary');
    fireEvent.click(within(await systemDetail()).getByTestId('gatekeeper-grant-button'));
    const grantDrawer = await screen.findByTestId('grant-gate-drawer');
    const form = within(grantDrawer).getByTestId('grant-gate-form');
    expect(within(form).getByTestId('ggf-locked-gate-chip').textContent).toContain('Docker prod');
  });

  it('host v0.63.0: the grant drawer marks the members who already hold this gate as 已授权, so nobody is granted twice', async () => {
    const http = scriptedHttp({
      execution_readiness: (params) =>
        readiness({
          principalId: (params as { principalId?: string }).principalId ?? 'p-self',
          ready: true,
          gates: [gate()],
        }),
      list_principals: () => ({
        items: [principal(), principal({ id: 'p-self', displayName: 'Alice', role: 'owner' })],
      }),
      // Bob (p-2) holds this gate already.
      list_grants: () => ({ items: [grant()] }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card')).find((el) =>
      el.textContent?.includes('Docker prod'),
    ) as HTMLElement;
    await waitFor(() =>
      expect(screen.getByTestId('system-access-list').textContent).toContain('Bob'),
    );
    fireEvent.click(within(await systemDetail()).getByTestId('gatekeeper-grant-button'));
    const grantDrawer = await screen.findByTestId('grant-gate-drawer');
    const member = within(grantDrawer).getByTestId('ggf-member');
    openCombobox(member);
    await waitFor(() => expect(comboboxOptionTexts(member)).toHaveLength(2));
    expect(comboboxOptionTexts(member)).toContain('Bob成员 · 已授权');
    expect(comboboxOptionTexts(member).some((text) => text.startsWith('Alice'))).toBe(true);
    expect(
      comboboxOptionTexts(member).some((text) => text.includes('Alice') && text.includes('已授权')),
    ).toBe(false);
  });

  it('R-39: an operator grantee is marked as also an approver, and revoking says the approval right goes too', async () => {
    const http = scriptedHttp({
      execution_readiness: (params) =>
        readiness({
          principalId: (params as { principalId?: string }).principalId ?? 'p-self',
          ready: true,
          gates: [gate()],
        }),
      list_principals: () => ({
        items: [
          principal({ role: 'operator' }),
          principal({ id: 'p-self', displayName: 'Alice', role: 'owner' }),
        ],
      }),
      list_grants: () => ({ items: [grant()] }),
    });
    renderPage(http);

    const card = (await screen.findAllByTestId('gatekeeper-card')).find((el) =>
      el.textContent?.includes('Docker prod'),
    ) as HTMLElement;
    const drawer = await systemDetail();
    const list = within(drawer).getByTestId('system-access-list');
    await waitFor(() => expect(within(list).getByText('Bob')).toBeTruthy());
    const row = within(list).getByTestId('system-access-row');
    expect(within(row).getByTestId('system-access-approver-tag').textContent).toContain(
      '也是审批者',
    );
    expect(tipOf(within(row).getByTestId('system-access-approver-tag'))).toContain(
      '所有动作的审批者',
    );

    fireEvent.click(within(row).getByTestId('gatekeeper-revoke-grant-1'));
    const confirm = await screen.findByTestId('gatekeeper-revoke-confirm-grant-1');
    expect(confirm.textContent).toContain('也不再是这个门上动作的审批者');
  });

  it('member view: a 403 on list_grants/list_principals degrades to the caller’s own row, no grant/revoke actions', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspace('member'),
      list_principals: () =>
        Promise.reject(new HttpError('capability_error', 'operator only', 'forbidden')),
      list_grants: () =>
        Promise.reject(new HttpError('capability_error', 'operator only', 'forbidden')),
      execution_readiness: () => readiness({ principalId: 'p-self', ready: true, gates: [gate()] }),
      resolve_refs: () => ({ items: [{ id: 'p-self', kind: 'principal', name: 'Self' }] }),
    });
    renderPage(http);

    const card = (await screen.findAllByTestId('gatekeeper-card')).find((el) =>
      el.textContent?.includes('Docker prod'),
    ) as HTMLElement;
    // Batch 9c: the row says the member's own access in place of a count they may not read.
    expect(within(card).getByTestId('gatekeeper-ops-summary').textContent).toBe(
      '3 个动作 · 你：可直接调用',
    );

    const drawer = await systemDetail();
    expect(within(drawer).getByTestId('gatekeeper-reachability').textContent).toContain(
      '可直接调用',
    );
    // Who else is granted is not theirs to read: said so, never shown as nobody.
    expect(within(drawer).getByTestId('system-access-self-only')).toBeTruthy();
    expect(within(drawer).queryByTestId('system-access-list')).toBeNull();
    expect(within(drawer).queryByTestId('system-access-empty')).toBeNull();
    expect(within(drawer).queryByTestId('system-access-by-member')).toBeNull();

    expect(within(drawer).queryByTestId('gatekeeper-grant-button')).toBeNull();
    expect(within(drawer).queryByTestId(/^gatekeeper-revoke-/)).toBeNull();
  });

  // Batch 9c: what could not be read is said, never shown as nobody or nothing (#1989's lesson: from
  // the kernel's answer, not from props).
  it('grants that could not be read say so with 重试, in the list and beside it, never 「还没有人被授权」', async () => {
    let fail = true;
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_principals: () => ({ items: [principal()] }),
      list_grants: () => {
        if (fail) throw new HttpError('network', 'offline');
        return { items: [grant()] };
      },
    });
    renderPage(http);
    const detail = await systemDetail();
    const error = await within(detail).findByTestId('system-access-error');
    expect(within(detail).queryByTestId('system-access-empty')).toBeNull();
    const summary = screen.getByTestId('gatekeeper-ops-summary');
    expect(summary.textContent).toBe('3 个动作 · 授权没读到');
    fail = false;
    fireEvent.click(within(error).getByRole('button', { name: '重试' }));
    await waitFor(() =>
      expect(within(detail).getByTestId('system-access-row').textContent).toContain('Bob'),
    );
    expect(summary.textContent).toBe('3 个动作 · 1 人已授权');
  });

  it('an operator reads who may use a system and what it offers, and is offered nothing only an owner may do', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspace('operator'),
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_principals: () => ({
        items: [principal(), principal({ id: 'p-3', displayName: 'Carol' })],
      }),
      // Carol's was revoked: she is neither counted nor listed.
      list_grants: () => ({
        items: [grant(), grant({ id: 'grant-3', principalId: 'p-3', status: 'revoked' })],
      }),
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'docker.restart',
            mode: 'execute',
            blastRadius: 'low',
            status: 'draft',
            origin: 'import',
            draftDigest: 'd-restart',
          },
        ],
      }),
    });
    renderPage(http);
    const detail = await systemDetail();
    const row = await within(detail).findByTestId('system-access-row');
    expect(row.textContent).toContain('Bob');
    expect(within(detail).queryByText('Carol')).toBeNull();
    expect(screen.getByTestId('gatekeeper-ops-summary').textContent).toContain('1 人已授权');
    expect(within(detail).queryByTestId('gatekeeper-revoke-grant-1')).toBeNull();
    expect(within(detail).queryByTestId('gatekeeper-grant-button')).toBeNull();
    expect(within(detail).queryByTestId('system-view-secret')).toBeNull();
    expect(within(detail).queryByTestId('system-view-address')).toBeNull();
    // A draft waits, and the drafts were read before 「动作」 opens: what is absent is the action.
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'list_operations')).toBe(true),
    );
    await openView('actions');
    await within(detail).findByTestId('system-worker-coverage');
    expect(within(detail).queryByTestId('gatekeeper-publish-manifest')).toBeNull();
  });

  it('a refused revoke says so in the confirm, which stays open, and the row stays', async () => {
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_principals: () => ({ items: [principal()] }),
      list_grants: () => ({ items: [grant()] }),
      revoke_capability: () => Promise.reject(new HttpError('network', 'offline')),
    });
    renderPage(http);
    const detail = await systemDetail();
    fireEvent.click(await within(detail).findByTestId('gatekeeper-revoke-grant-1'));
    const confirm = await screen.findByTestId('gatekeeper-revoke-confirm-grant-1');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    expect(await within(confirm).findByRole('alert')).toBeTruthy();
    expect(screen.getByTestId('gatekeeper-revoke-confirm-grant-1')).toBe(confirm);
    expect(within(detail).getByTestId('system-access-row').textContent).toContain('Bob');
  });

  it('a member whose access could not be read is said to be unread, with 重试, not unusable', async () => {
    let fail = true;
    const http = scriptedHttp({
      execution_readiness: (params) => {
        const { principalId } = params as { principalId?: string };
        if (principalId === 'p-2') {
          if (fail) throw new HttpError('network', 'offline');
          return readiness({ principalId: 'p-2', gates: [gate({ status: 'via_worker' })] });
        }
        return readiness({ principalId: 'p-self', gates: [gate()] });
      },
      list_principals: () => ({ items: [principal()] }),
      list_grants: () => ({ items: [grant()] }),
    });
    renderPage(http);
    const detail = await systemDetail();
    const notice = await within(detail).findByTestId('system-access-members-unread');
    expect(notice.textContent).toContain('有 1 位成员现在能不能用没读到，不等于用不了');
    const row = within(detail).getByTestId('system-access-row');
    expect(row.textContent).toContain('无法读取可达性');
    expect(row.textContent).not.toContain('用不了');
    fail = false;
    fireEvent.click(within(notice).getByRole('button', { name: '重试' }));
    await waitFor(() =>
      expect(within(detail).getByTestId('system-access-row').textContent).toContain('需委派'),
    );
    expect(within(detail).queryByTestId('system-access-members-unread')).toBeNull();
  });

  it('按动作: who may request each published action, writes first, what refuses everyone said first', async () => {
    let fail = true;
    const row = (name: string, mode: string, status = 'published') => ({
      gatekeeperId: 'gk-1',
      name,
      mode,
      blastRadius: 'low',
      status,
    });
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              disabledOperations: ['docker.prune'],
              definitionMismatch: [{ operation: 'docker.stop', awaiting: 'workspace_revision' }],
            }),
          ],
        }),
      list_principals: () => ({ items: [principal()] }),
      list_grants: () => ({ items: [grant()] }),
      list_operations: () => {
        if (fail) throw new HttpError('network', 'offline');
        return {
          items: [
            row('docker.status', 'observe'),
            row('docker.restart', 'execute'),
            row('docker.prune', 'execute'),
            row('docker.stop', 'execute'),
            row('docker.draft', 'execute', 'draft'),
            { ...row('crm.get', 'observe'), gatekeeperId: 'gk-2' },
          ],
        };
      },
    });
    renderPage(http);
    const detail = await systemDetail();
    await within(detail).findByTestId('system-access-row');
    fireEvent.click(within(detail).getByTestId('system-access-by-action'));
    const error = await within(detail).findByTestId('system-access-actions-error');
    expect(within(detail).queryByTestId('system-access-actions-empty')).toBeNull();
    fail = false;
    fireEvent.click(within(error).getByRole('button', { name: '重试' }));
    await within(detail).findByTestId('system-access-actions');
    const rows = within(detail).getAllByTestId('system-access-action-row');
    expect(rows.map((element) => element.dataset.operation)).toEqual([
      'docker.prune',
      'docker.restart',
      'docker.stop',
      'docker.status',
    ]);
    expect(rows[0]?.textContent).toContain('平台停用了它，谁都请求不了');
    expect(rows[1]?.textContent).toContain('Bob');
    expect(rows[2]?.textContent).toContain('门现在拒绝它，谁都调用不了');
    expect(rows[3]?.textContent).toContain('成员都可以，不需要授权');
  });

  it('enabling a system from the list puts it there and offers the next step: who may use it', async () => {
    let enabled = false;
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: enabled ? [gate(), gate({ gateId: 'gk-9', name: '库存' })] : [gate()],
        }),
      list_available_gate_instances: () => ({
        items: [{ ...LINKED_STOCK_INSTANCE, gatekeeperId: enabled ? 'gk-9' : null }],
      }),
      preview_gate_instance_enable: () => ({
        ...driftPreview(true),
        operationsAlreadyPresent: [],
      }),
      enable_gate_instance: () => {
        enabled = true;
        return {
          gateId: 'stock',
          gatekeeperId: 'gk-9',
          publishedOperationNames: [],
          skippedOperationNames: [],
          linkedExisting: false,
          completedConnectionRequestIds: [],
        };
      },
    });
    renderPage(http);
    await systemDetail();
    expect(screen.queryByTestId('systems-next-step')).toBeNull();
    fireEvent.click(await screen.findByTestId('systems-enable-stock'));
    const confirm = await screen.findByTestId('systems-enable-stock-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const next = await screen.findByTestId('systems-next-step');
    expect(next.textContent).toContain('已启用「库存」。下一步：决定谁能用。');
    await waitFor(() => expect(screen.getAllByTestId('gatekeeper-card')).toHaveLength(2));
    // The row its button was on is gone: the keyboard goes on from the next step.
    expect(document.activeElement).toBe(within(next).getByTestId('systems-next-step-grant'));
    // Nothing is granted by enabling: the person chooses whom.
    expect(http.calls.some((call) => call.name === 'grant_capability')).toBe(false);
    fireEvent.click(within(next).getByTestId('systems-next-step-grant'));
    const drawer = await screen.findByTestId('grant-gate-drawer');
    expect(within(drawer).getByTestId('ggf-locked-gate-chip').textContent).toContain('库存');
    expect(screen.queryByTestId('systems-next-step')).toBeNull();
    fireEvent.click(within(drawer).getByRole('button', { name: '取消' }));
    await waitFor(() =>
      expect((document.activeElement as HTMLElement).dataset.gatekeeperId).toBe('gk-9'),
    );
  });

  it('UX of #1993: a search moves the detail that opened by itself on to the first system it leaves, and one the reader chose stays', async () => {
    const names = ['Docker', 'Grafana', 'CRM', '库存', '日志', '工单'];
    renderPage(
      scriptedHttp({
        execution_readiness: () =>
          readiness({ gates: names.map((name, i) => gate({ gateId: `gk-${i}`, name })) }),
      }),
    );
    const title = async () =>
      within(await systemDetail()).getByRole('heading', { level: 2 }).textContent;
    expect(await title()).toBe('Docker');
    const search = screen.getByTestId('systems-search');
    // As with a mouse: the box is in the list pane, and a click there picks no system.
    fireEvent.click(search);
    fireEvent.change(search, { target: { value: 'graf' } });
    await waitFor(async () => expect(await title()).toBe('Grafana'));
    expect(screen.getAllByTestId('gatekeeper-card')).toHaveLength(1);
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(await screen.findByRole('button', { name: /^CRM/ }));
    await waitFor(async () => expect(await title()).toBe('CRM'));
    fireEvent.change(search, { target: { value: 'dock' } });
    await waitFor(() => expect(screen.getAllByTestId('gatekeeper-card')).toHaveLength(1));
    expect(await title()).toBe('CRM');
  });

  it('UX of #1993: 「稍后」 after enabling under 「可启用」, where the system has no row, puts the focus on the current tab', async () => {
    let enabled = false;
    const http = scriptedHttp({
      execution_readiness: () => readiness({ gates: [gate()] }),
      list_available_gate_instances: () => ({
        items: [{ ...LINKED_STOCK_INSTANCE, gatekeeperId: enabled ? 'gk-9' : null }],
      }),
      preview_gate_instance_enable: () => ({
        ...driftPreview(true),
        operationsAlreadyPresent: [],
      }),
      enable_gate_instance: () => {
        enabled = true;
        return {
          gateId: 'stock',
          gatekeeperId: 'gk-9',
          publishedOperationNames: [],
          skippedOperationNames: [],
          linkedExisting: false,
          completedConnectionRequestIds: [],
        };
      },
    });
    renderPage(http);
    fireEvent.click(await screen.findByRole('tab', { name: /^可启用/ }));
    fireEvent.click(await screen.findByTestId('enable-gate-stock'));
    const confirm = await screen.findByTestId('enable-gate-stock-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    // Press in the very commit that shows it, before that commit's effects have run.
    const seen = new Promise<HTMLElement>((resolve) => {
      new MutationObserver((_, observer) => {
        const el = document.querySelector<HTMLElement>('[data-testid="systems-next-step"]');
        if (el === null) return;
        observer.disconnect();
        el.querySelectorAll('button')[1]?.click();
        resolve(el);
      }).observe(document.body, { childList: true, subtree: true });
    });
    await seen;
    await waitFor(() => expect(screen.queryByTestId('systems-next-step')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /^可启用/ }));
  });

  it('UX of #1993: a system the platform suspended can be requested by no one, its reads included', async () => {
    renderPage(
      scriptedHttp({
        execution_readiness: () =>
          readiness({
            gates: [gate({ status: 'unreachable', reason: 'suspended_by_platform' })],
          }),
        list_operations: () => ({
          items: [
            {
              gatekeeperId: 'gk-1',
              name: 'docker.status',
              mode: 'observe',
              blastRadius: 'low',
              status: 'published',
              origin: 'import',
            },
          ],
        }),
      }),
    );
    fireEvent.click(await screen.findByTestId('system-access-by-action'));
    const row = await screen.findByTestId('system-access-action-row');
    expect(row.textContent).toContain('平台暂停了这个系统，谁都请求不了');
  });

  it('UX of #1993: a member’s row does not call a gate that is down usable', async () => {
    renderPage(
      scriptedHttp({
        get_workspace: () => workspace('member'),
        execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
        get_gatekeeper: () => ({
          ...listedGate('gk-1', 'Docker prod'),
          operations: [],
          health: 'unreachable',
        }),
      }),
    );
    const card = await screen.findByTestId('gatekeeper-card');
    await waitFor(() =>
      expect(within(card).getByTestId('gatekeeper-card-health').textContent).toBe('不可达'),
    );
    expect(within(card).getByTestId('gatekeeper-ops-summary').textContent).toBe('3 个动作');
  });

  it('a new connection secret that arrives after another system was opened is still shown, with whose it is', async () => {
    const secret = `ntgc1_${'c'.repeat(32)}_${'d'.repeat(64)}`;
    let answer: (value: unknown) => void = () => undefined;
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [gate(), gate({ gateId: 'gk-2', name: 'CRM' })],
        }),
      rotate_connection_secret: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    renderPage(http);
    const detail = await openView('secret');
    fireEvent.click(await within(detail).findByTestId('gatekeeper-rotate-secret'));
    const confirm = await screen.findByTestId('gatekeeper-rotate-secret-confirm');
    const issue = within(confirm).getByRole('button', { name: '签发' }) as HTMLButtonElement;
    await waitFor(() => expect(issue.disabled).toBe(false));
    fireEvent.click(issue);
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'rotate_connection_secret')).toBe(true),
    );
    // Back or a link in another part of the page: the system it was asked from is no longer open.
    navigate(hrefs.gatekeeper('gk-2'));
    await waitFor(() =>
      expect(within(detail).getByRole('heading', { level: 2 }).textContent).toBe('CRM'),
    );
    answer({ gatekeeperId: 'gk-1', connectionSecret: secret });
    const sheet = await screen.findByTestId('gatekeeper-rotated-secret');
    expect(within(sheet).getByTestId('connection-secret-value').textContent).toBe(secret);
    expect(sheet.textContent).toContain('Docker prod');
  });

  it('two new connection secrets that arrive one after the other are both shown, each with whose it is', async () => {
    const secretOf = (gateId: string) =>
      `ntgc1_${(gateId === 'gk-1' ? 'c' : 'd').repeat(32)}_${'e'.repeat(64)}`;
    const answers = new Map<string, () => void>();
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [gate(), gate({ gateId: 'gk-2', name: 'CRM' })],
        }),
      rotate_connection_secret: (params) => {
        const { gatekeeperId } = params as { gatekeeperId: string };
        return new Promise((resolve) => {
          answers.set(gatekeeperId, () =>
            resolve({ gatekeeperId, connectionSecret: secretOf(gatekeeperId) }),
          );
        });
      },
    });
    renderPage(http);
    const detail = await openView('secret');
    const issue = async (gateId: string) => {
      fireEvent.click(await within(detail).findByTestId('gatekeeper-rotate-secret'));
      const confirm = await screen.findByTestId('gatekeeper-rotate-secret-confirm');
      const button = within(confirm).getByRole('button', { name: '签发' }) as HTMLButtonElement;
      await waitFor(() => expect(button.disabled).toBe(false));
      fireEvent.click(button);
      await waitFor(() => expect(answers.has(gateId)).toBe(true));
    };
    await issue('gk-1');
    navigate(hrefs.gatekeeper('gk-2'));
    await waitFor(() =>
      expect(within(detail).getByRole('heading', { level: 2 }).textContent).toBe('CRM'),
    );
    await issue('gk-2');
    answers.get('gk-2')?.();
    const sheet = await screen.findByTestId('gatekeeper-rotated-secret');
    expect(within(sheet).getByTestId('connection-secret-value').textContent).toBe(secretOf('gk-2'));
    await act(async () => answers.get('gk-1')?.());
    // The one on screen stays until its reader is done with it; then the other.
    expect(within(sheet).getByTestId('connection-secret-value').textContent).toBe(secretOf('gk-2'));
    expect(sheet.textContent).toContain('CRM');
    fireEvent.click(within(sheet).getByRole('button', { name: '我已复制' }));
    await waitFor(() =>
      expect(screen.getByTestId('connection-secret-value').textContent).toBe(secretOf('gk-1')),
    );
    expect(screen.getByTestId('gatekeeper-rotated-secret').textContent).toContain('Docker prod');
    fireEvent.click(screen.getByRole('button', { name: '我已复制' }));
    await waitFor(() => expect(screen.queryByTestId('connection-secret-value')).toBeNull());
  });

  it('the open system and its tab are in the address: a link opens them, choosing another keeps the tab', async () => {
    window.history.replaceState(null, '', hrefs.gatekeeper('gk-2', 'actions'));
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [gate(), gate({ gateId: 'gk-2', name: 'CRM' })],
        }),
      get_gatekeeper: (params) => {
        const id = (params as { gatekeeperId: string }).gatekeeperId;
        return { ...listedGate(id, id === 'gk-2' ? 'CRM' : 'Docker prod'), operations: [] };
      },
    });
    renderPage(http);
    const detail = await systemDetail();
    expect(within(detail).getByRole('heading', { name: 'CRM' })).toBeTruthy();
    expect(within(detail).getByTestId('system-actions')).toBeTruthy();
    const first = screen
      .getAllByTestId('gatekeeper-card')
      .find((element) => element.dataset.gatekeeperId === 'gk-1') as HTMLElement;
    fireEvent.click(first);
    await waitFor(() =>
      expect(within(detail).getByRole('heading', { name: 'Docker prod' })).toBeTruthy(),
    );
    expect(within(detail).getByTestId('system-actions')).toBeTruthy();
    expect(window.location.hash).toBe(hrefs.gatekeeper('gk-1', 'actions'));
    // One of the page's own tabs is a different place: the address no longer names a system.
    fireEvent.click(screen.getByTestId('systems-tab-requests'));
    expect(window.location.hash).toBe('#/govern/systems?tab=requests');
    expect(screen.getByTestId('systems-tab-requests').getAttribute('aria-selected')).toBe('true');
  });

  it('接入向导 opens from the overflow menu (S8 W2-U1 SY3 kept)', async () => {
    const http = scriptedHttp({});
    renderPage(http);
    await screen.findByTestId('systems-empty');
    openConnectMoreMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /接入向导/ }));
    const drawer = await screen.findByTestId('onboarding-wizard-drawer');
    expect(within(drawer).getByTestId('wizard-step-kind')).toBeTruthy();
  });

  it('legacy 668: 直接注册门 says it takes no request, and its drawer what that leaves out', async () => {
    const http = scriptedHttp({});
    renderPage(http);
    await screen.findByTestId('systems-empty');
    openConnectMoreMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: '直接注册门（不经申请）' }));
    const drawer = await screen.findByTestId('complete-connection-drawer');
    expect(drawer.textContent).toContain(
      '结果和「申请连接」后再「完成连接」相同，只是不留申请记录。',
    );
  });

  it('bugfix (PR #324 review): an unreachable system spells its reason out beside the list, without a link back to this same page', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              status: 'unreachable',
              reason: 'not_granted',
              excludedByProfile: false,
            }),
          ],
        }),
    });
    renderPage(http);

    const card = (await screen.findAllByTestId('gatekeeper-card')).find((el) =>
      el.textContent?.includes('Docker prod'),
    ) as HTMLElement;
    const chip = within(await systemDetail()).getByTestId('gatekeeper-reachability');
    // The row stays terse; the reason is written out beside it.
    expect(chip.textContent).toBe('你：用不了');
    expect(card.textContent).not.toContain('还没有授权给你');

    const drawer = await systemDetail();
    const detail = within(drawer).getByTestId('system-access-my-reachability');
    expect(detail.textContent).toContain('还没有授权给你');
    // `not_granted`'s only listed fix-it destination is this same page: no link to it.
    expect(within(detail).queryByRole('link')).toBeNull();
  });

  // Legacy 675: the card said only 「你：用不了」 for a gate the platform suspended.
  it('legacy 675: a gate the platform suspended says so on its row and as the reason, with no link to fix it here', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              status: 'unreachable',
              reason: 'suspended_by_platform',
              disabledOperations: ['ps', 'logs', 'restart'],
            }),
          ],
          missing: [{ code: 'suspended_by_platform', gateId: 'gk-1' }],
        }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    const tag = within(card).getByTestId('gatekeeper-platform-suspended-tag');
    expect(tag.textContent).toBe('平台已暂停');
    // Legacy 874: the same word as in the list.
    const chip = within(await systemDetail()).getByTestId('gatekeeper-reachability');
    expect(chip.textContent).toBe('平台已暂停');

    const drawer = await systemDetail();
    const detail = within(drawer).getByTestId('system-access-my-reachability');
    expect(detail.textContent).toContain('平台暂停了它');
    expect(detail.textContent).toContain('平台管理员恢复');
    expect(detail.textContent).not.toContain('平台 · 集成');
    expect(within(detail).queryByRole('link')).toBeNull();
  });

  it('legacy 675: a gate that is not suspended carries no 「平台已暂停」', async () => {
    renderPage(scriptedHttp({ execution_readiness: () => readiness({ gates: [gate()] }) }));
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    expect(within(card).queryByTestId('gatekeeper-platform-suspended-tag')).toBeNull();
  });

  it('C-011: an owner disconnects a system from its detail; the list says 已断开 once the page has read it again', async () => {
    let detached = false;
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          gates: [
            detached
              ? gate({ granted: false, status: 'unreachable', reason: 'detached' })
              : gate({ definitionMismatch: [] }),
          ],
        }),
      get_gatekeeper: () => ({
        ...listedGate('gk-1', 'Docker prod'),
        operations: [],
        ...(detached
          ? { detachment: { detachedAt: '2027-01-01T00:00:00.000Z', detachedByName: 'Self' } }
          : { health: 'ok' }),
      }),
      preview_gatekeeper_detach: () => ({
        gatekeeperId: 'gk-1',
        name: 'Docker prod',
        operations: ['docker.status'],
        grants: [],
        autoApprovedOperations: [],
        workers: [],
        skills: [],
        procedures: [],
        scheduledTasks: [],
        goals: [],
        actionRequests: { pendingCount: 0, pending: [], approvedCount: 0, executingCount: 0 },
        addressChangePending: false,
        previewDigest: 'digest-1',
      }),
      detach_gatekeeper: () => {
        detached = true;
        return {
          gatekeeperId: 'gk-1',
          detachedAt: '2027-01-01T00:00:00.000Z',
          revokedGrantCount: 0,
          autoApprovalsTurnedOff: [],
          rejectedActionRequestCount: 0,
          addressChangeWithdrawn: false,
        };
      },
    });
    renderPage(http);
    const card = async () => (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    expect(within(await card()).queryByTestId('gatekeeper-detached-tag')).toBeNull();
    fireEvent.click(await within(await systemDetail()).findByTestId('system-disconnect'));
    await screen.findByTestId('disconnect-impact');
    const grantReads = http.calls.filter((call) => call.name === 'list_grants').length;
    fireEvent.change(screen.getByTestId('disconnect-system-name'), {
      target: { value: 'Docker prod' },
    });
    fireEvent.click(screen.getByTestId('disconnect-system-confirm'));
    // The sheet stays until the page reads the system as disconnected: no moment in between shows
    // it as still connected.
    await waitFor(() => expect(screen.queryByTestId('disconnect-system')).toBeNull());
    expect(within(await card()).getByTestId('gatekeeper-detached-tag').textContent).toBe('已断开');
    // Nobody can use it, which its tag says: no second mark, and no grants to count.
    expect(within(await card()).queryByTestId('gatekeeper-row-unusable')).toBeNull();
    expect((await card()).textContent).not.toContain('授权');
    expect(within(await systemDetail()).getByTestId('system-disconnected')).toBeTruthy();
    expect(within(await systemDetail()).queryByTestId('system-access-my-reachability')).toBeNull();
    expect(http.calls.filter((call) => call.name === 'list_grants').length).toBeGreaterThan(
      grantReads,
    );
  });

  it('C-011: an operator sees that a system is disconnected and whom to ask, with no button', async () => {
    renderPage(
      scriptedHttp({
        get_workspace: () => workspace('operator'),
        execution_readiness: () =>
          readiness({
            gates: [gate({ granted: false, status: 'unreachable', reason: 'detached' })],
          }),
        get_gatekeeper: () => ({
          ...listedGate('gk-1', 'Docker prod'),
          operations: [],
          detachment: { detachedAt: '2027-01-01T00:00:00.000Z', detachedByName: 'Ann' },
        }),
      }),
    );
    const detail = await systemDetail();
    await waitFor(() =>
      expect(within(detail).getByTestId('system-disconnected').textContent).toContain('Ann'),
    );
    expect(within(detail).getByTestId('system-disconnected-ask')).toBeTruthy();
    expect(within(detail).queryByTestId('system-reconnect')).toBeNull();
    expect(within(detail).queryByTestId('system-disconnect')).toBeNull();
  });

  // Legacy 253: a gate the workspace connected itself had no health on its card at all.
  it('legacy 253: a self-connected gate’s card shows its probed health once the health read is back; a catalog gate keeps its instance’s', async () => {
    const http = scriptedHttp({
      execution_readiness: (params) => {
        const withHealth = (params as { includeGateHealth?: boolean }).includeGateHealth === true;
        return readiness({
          principalId: 'p-self',
          gates: [
            gate({
              gateId: 'gk-self',
              name: '自接系统',
              ...(withHealth ? { health: 'unreachable' } : {}),
            }),
            gate({
              gateId: 'gk-1',
              name: '库存',
              ...(withHealth ? { health: 'unauthorized' } : {}),
            }),
          ],
        });
      },
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(http);
    const cardOf = async (gateId: string) =>
      (await screen.findAllByTestId('gatekeeper-card')).find(
        (el) => el.getAttribute('data-gatekeeper-id') === gateId,
      ) as HTMLElement;
    await waitFor(async () =>
      expect(
        within(await cardOf('gk-self')).getByTestId('gatekeeper-card-health').textContent,
      ).toBe('不可达'),
    );
    // The catalog gate's chip is its instance's stored health, as the instance list says it.
    expect(within(await cardOf('gk-1')).getByTestId('gatekeeper-card-health').textContent).toBe(
      '健康',
    );
    expect(
      http.calls.filter(
        (c) =>
          c.name === 'execution_readiness' &&
          (c.params as { includeGateHealth?: boolean }).includeGateHealth === true,
      ),
    ).toHaveLength(1);
  });

  // Legacy 872 (UX acceptance of #1510, P3 ①): the card used to show the gate's 「不可达」 next to
  // 「你：可直接调用」 while the readiness strip counted it unusable. The card reads the same gate
  // state now: on the row, in the drawer, and on every member's row.
  it('legacy 872: a gate that does not answer reads 「用不了」 on its card, in the drawer and on each member’s row — never 「可直接调用」', async () => {
    const http = scriptedHttp({
      execution_readiness: (params) => {
        const { principalId, includeGateHealth } = params as {
          principalId?: string;
          includeGateHealth?: boolean;
        };
        if (principalId === 'p-2') {
          return readiness({ principalId: 'p-2', gates: [gate({ status: 'via_worker' })] });
        }
        return readiness({
          principalId: 'p-self',
          gates: [gate({ ...(includeGateHealth === true ? { health: 'unreachable' } : {}) })],
        });
      },
      list_principals: () => ({
        items: [principal(), principal({ id: 'p-self', displayName: 'Alice', role: 'owner' })],
      }),
      list_grants: () => ({ items: [grant(), grant({ id: 'grant-self', principalId: 'p-self' })] }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    const chip = within(await systemDetail()).getByTestId('gatekeeper-reachability');
    await waitFor(() => expect(chip.getAttribute('data-health')).toBe('unreachable'));
    expect(chip.textContent).toBe('你：用不了');
    expect(chip.className).toContain('chip-warn');
    // The access itself is unchanged: the chip keeps it, and the text beside it says it comes back.
    expect(chip.getAttribute('data-status')).toBe('direct');
    expect(within(card).getByTestId('gatekeeper-card-health').textContent).toBe('不可达');
    expect(card.textContent).not.toContain('可直接调用');

    const drawer = await systemDetail();
    const mine = within(drawer).getByTestId('system-access-my-reachability');
    expect(mine.textContent).toBe(
      '你：用不了门现在没有回应，调用它会失败；门恢复后，你的智能体照常可以直接调用它。',
    );
    const list = within(drawer).getByTestId('system-access-list');
    await waitFor(() => expect(within(list).getByText('Bob')).toBeTruthy());
    const rows = within(list).getAllByTestId('system-access-row');
    const rowOf = (principalId: string) =>
      rows.find((row) => row.getAttribute('data-principal-id') === principalId) as HTMLElement;
    // Another member's row says it about them, with their own access (via a Worker).
    await waitFor(() =>
      expect(rowOf('p-2').textContent).toContain(
        '用不了门现在没有回应，调用它会失败；门恢复后，这位成员的智能体照常可以委派 Worker 用它。',
      ),
    );
    expect(rowOf('p-self').textContent).toContain('你的智能体照常可以直接调用它');
    expect(list.textContent).not.toContain('可直接调用');
    expect(list.textContent).not.toContain('需委派');
  });

  it('legacy 872: a gate that answers keeps 「你：可直接调用」, and one refusing the platform’s credentials reads 「用不了」 too', async () => {
    let health: 'ok' | 'unauthorized' = 'ok';
    const http = scriptedHttp({
      execution_readiness: (params) =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              ...((params as { includeGateHealth?: boolean }).includeGateHealth === true
                ? { health }
                : {}),
            }),
          ],
        }),
    });
    const first = renderPage(http);
    const chipOf = async () => within(await systemDetail()).getByTestId('gatekeeper-reachability');
    await waitFor(async () =>
      expect(
        within((await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement).getByTestId(
          'gatekeeper-card-health',
        ).textContent,
      ).toBe('健康'),
    );
    expect((await chipOf()).textContent).toBe('你：可直接调用');
    expect((await chipOf()).hasAttribute('data-health')).toBe(false);
    first.unmount();

    health = 'unauthorized';
    renderPage(http);
    await waitFor(async () =>
      expect((await chipOf()).getAttribute('data-health')).toBe('unauthorized'),
    );
    expect((await chipOf()).textContent).toBe('你：用不了');
    expect((await chipOf()).nextElementSibling?.textContent).toBe(
      '门拒绝了平台调用它用的凭证，调用它会失败；凭证对上后，你的智能体照常可以直接调用它。',
    );
  });

  it('legacy K (UX acceptance of #538): a gate refusing every call reads 「用不了」, never 「可直接调用」, and the drawer sends a platform admin to adopt the new manifest first', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              name: '库存',
              status: 'unreachable',
              reason: 'definition_mismatch',
              definitionMismatch: [{ operation: 'stock.get', awaiting: 'platform_adoption' }],
            }),
          ],
        }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(http, true);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    const chip = within(await systemDetail()).getByTestId('gatekeeper-reachability');
    expect(chip.textContent).toBe('你：用不了');
    expect(chip.nextElementSibling?.textContent).toContain('对它的调用正被拒绝');
    expect(card.textContent).not.toContain('可直接调用');
    // Every Operation is refused: the reachability chip says it, no second chip repeats it.
    expect(within(card).queryByTestId('gatekeeper-refused-operations')).toBeNull();

    const drawer = await systemDetail();
    const notice = await within(drawer).findByTestId('system-definition-mismatch-adoption');
    expect(notice.textContent).toContain(
      '平台管理员还没采用。采用之前这里对齐不了，对 stock.get 的调用会被拒绝。',
    );
    await waitFor(() =>
      expect(
        within(drawer)
          .getByTestId('system-definition-mismatch-adoption-adopt-link')
          .getAttribute('href'),
      ).toContain('stock'),
    );
    expect(within(drawer).queryByTestId('system-definition-mismatch-revision')).toBeNull();
  });

  it('legacy 301: a gate that dropped every published Operation reads 「门已不再提供」 on the chip and in 「你的可达性」, not 「定义不一样」', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              name: '库存',
              status: 'unreachable',
              reason: 'definition_mismatch',
              definitionMismatch: [
                { operation: 'stock.get', awaiting: 'platform_adoption', droppedByGate: true },
                { operation: 'orders.cancel', awaiting: 'platform_adoption', droppedByGate: true },
              ],
            }),
          ],
        }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(http, true);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    const chip = within(await systemDetail()).getByTestId('gatekeeper-reachability');
    expect(chip.textContent).toBe('你：用不了');
    expect(chip.nextElementSibling?.textContent).toBe(
      '门已不再提供这个系统已发布的动作，对它们的调用正被拒绝。',
    );

    const drawer = await systemDetail();
    const detail = within(drawer).getByTestId('system-access-my-reachability');
    expect(detail.textContent).toContain('门已不再提供这个系统已发布的动作');
    expect(detail.textContent).not.toContain('定义和已发布的不一样');
  });

  it('legacy 301: some dropped and some redefined — the chip says both', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              name: '库存',
              status: 'unreachable',
              reason: 'definition_mismatch',
              definitionMismatch: [
                { operation: 'stock.get', awaiting: 'platform_adoption' },
                { operation: 'orders.cancel', awaiting: 'platform_adoption', droppedByGate: true },
              ],
            }),
          ],
        }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(http, true);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    expect(
      within(await systemDetail()).getByTestId('gatekeeper-reachability').nextElementSibling
        ?.textContent,
    ).toBe(
      '门已不再提供其中一些已发布的动作，其余运行的定义和已发布的不一样，对它们的调用正被拒绝。',
    );
  });

  it('UX acceptance of #579 (legacy 297): an Operation the gate dropped is said apart — adopting removes it, it never reads as coming back', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              name: '库存',
              status: 'unreachable',
              reason: 'definition_mismatch',
              definitionMismatch: [
                { operation: 'stock.get', awaiting: 'platform_adoption' },
                { operation: 'orders.cancel', awaiting: 'platform_adoption', droppedByGate: true },
              ],
            }),
          ],
        }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(http, true);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    const drawer = await systemDetail();
    const notice = await within(drawer).findByTestId('system-definition-mismatch-adoption');
    // The redefined one waits on adoption; the dropped one is not in that line.
    expect(notice.textContent).toContain(
      '采用之前这里对齐不了，对 stock.get 的调用会被拒绝。门已经不再提供',
    );
    expect(
      within(notice).getByTestId('system-definition-mismatch-adoption-dropped').textContent,
    ).toBe(
      '门已经不再提供 orders.cancel，对它的调用会被拒绝，采用和对齐都恢复不了：采用后它会从清单里移除。',
    );
  });

  it('UX acceptance of #579 (legacy 297): when every refused Operation was dropped, nothing reads as waiting to come back', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              definitionMismatch: [
                { operation: 'orders.cancel', awaiting: 'platform_adoption', droppedByGate: true },
              ],
            }),
          ],
        }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    const drawer = await systemDetail();
    const notice = await within(drawer).findByTestId('system-definition-mismatch-adoption');
    expect(notice.textContent).not.toContain('采用之前');
    expect(notice.textContent).toContain('平台管理员还没采用。门已经不再提供');
  });

  it('legacy K: a gate refusing some Operations keeps its status but flags them, and the drawer names the workspace step', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              definitionMismatch: [{ operation: 'stock.get', awaiting: 'workspace_revision' }],
            }),
          ],
        }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    expect(within(card).getByTestId('gatekeeper-refused-operations').textContent).toBe(
      '1 个动作被拒',
    );
    const drawer = await systemDetail();
    const notice = within(drawer).getByTestId('system-definition-mismatch-revision');
    expect(notice.textContent).toContain(
      '门已经按新定义运行，对 stock.get 的调用会被拒绝，直到这个工作区对齐并发布修订。',
    );
    // The owner can do it here.
    expect(notice.textContent).toContain('点下面的「与门公告对齐」');
    expect(within(drawer).queryByTestId('system-definition-mismatch-adoption')).toBeNull();
  });

  it('review #501 on #583: the refused-calls chip names an Operation the gate dropped as no longer provided, not as running another definition', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              definitionMismatch: [
                { operation: 'stock.get', awaiting: 'workspace_revision' },
                { operation: 'orders.cancel', awaiting: 'platform_adoption', droppedByGate: true },
              ],
            }),
          ],
        }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    const chip = within(card).getByTestId('gatekeeper-refused-operations');
    expect(chip.textContent).toBe('2 个动作被拒');
    // Which ones, and why each is refused, is said beside the list.
    const detail = await systemDetail();
    expect(within(detail).getByTestId('system-definition-mismatch-revision').textContent).toContain(
      '对 stock.get 的调用会被拒绝',
    );
    expect(within(detail).getByTestId('system-definition-mismatch-adoption').textContent).toContain(
      `门已经不再提供 ${'orders.cancel'}`,
    );
  });

  it('UX acceptance of #573 P2: a refused Operation whose running definition declares a gate-owned param is said to wait on the gate, not on an align', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              definitionMismatch: [
                {
                  operation: 'stock.get',
                  awaiting: 'workspace_revision',
                  gateOwnedParams: [{ param: 'Authorization', location: 'header' }],
                },
                { operation: 'stock.put', awaiting: 'workspace_revision' },
              ],
            }),
          ],
        }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    const drawer = await systemDetail();
    const held = within(drawer).getByTestId('system-definition-mismatch-gate-owned');
    expect(held.textContent).toContain('stock.get：Authorization（请求头）');
    expect(held.textContent).toContain('对齐也恢复不了这些调用');
    const revision = within(drawer).getByTestId('system-definition-mismatch-revision');
    expect(revision.textContent).toContain('对 stock.put 的调用会被拒绝');
    expect(revision.textContent).not.toContain('stock.get');
  });

  // R-01 (maintainer decision D-01): a gate the workspace connected itself (no catalog link) gets
  // its own connection secret; the owner issues a new one from the row's menu, shown once.
  it('lets the owner issue a new connection secret for a self-connected gate, and shows it once', async () => {
    const secret = `ntgc1_${'c'.repeat(32)}_${'d'.repeat(64)}`;
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      get_gatekeeper: () => ({ id: 'gk-1', name: '库存', endpoint: 'http://gate-a:8090' }),
      rotate_connection_secret: (params) => {
        expect(params).toEqual({ gatekeeperId: 'gk-1' });
        return { gatekeeperId: 'gk-1', connectionSecret: secret };
      },
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('secret');
    fireEvent.click(await screen.findByTestId('gatekeeper-rotate-secret'));
    const confirm = await screen.findByTestId('gatekeeper-rotate-secret-confirm');
    expect(confirm.textContent).toContain('旧密钥立即失效');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_gatekeeper')).toBe(true));
    expect(confirm.textContent).not.toContain('更换地址申请');
    expect(http.calls.some((c) => c.name === 'rotate_connection_secret')).toBe(false);
    fireEvent.click(within(confirm).getByRole('button', { name: '签发' }));
    const sheet = await screen.findByTestId('gatekeeper-rotated-secret');
    expect(within(sheet).getByTestId('connection-secret-value').textContent).toBe(secret);
    // Legacy 711: a rotation's secret is bound to its gate at once — no 24-hour window to say.
    expect(within(sheet).queryByTestId('connection-secret-expiry')).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: '我已复制' }));
    await waitFor(() => expect(screen.queryByTestId('connection-secret-value')).toBeNull());
  });

  // Review #501 of #1156: approving a move gives the gate the secret made for the move, so a
  // secret issued while it waits stops working then — the confirm says so before it is issued.
  it('legacy 701: issuing a new secret while a move waits for approval says the move replaces it', async () => {
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      get_gatekeeper: (params) => {
        expect(params).toEqual({ gatekeeperId: 'gk-1' });
        return {
          id: 'gk-1',
          name: '库存',
          endpoint: 'http://gate-a:8090',
          pendingAddressChange: {
            id: 'gac-1',
            gatekeeperId: 'gk-1',
            fromEndpoint: 'http://gate-a:8090',
            toEndpoint: 'https://gate-b.example.com',
            status: 'proposed',
          },
        };
      },
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('secret');
    fireEvent.click(await screen.findByTestId('gatekeeper-rotate-secret'));
    const confirm = await screen.findByTestId('gatekeeper-rotate-secret-confirm');
    await waitFor(() =>
      expect(confirm.textContent).toContain(
        '这个门有一个等平台管理员批准的更换地址申请（换到 https://gate-b.example.com）',
      ),
    );
    expect(confirm.textContent).toContain('这次签发的密钥随之作废');
    expect(http.calls.some((c) => c.name === 'rotate_connection_secret')).toBe(false);
  });

  // Review #501 of #1158: 签发 waits for that read, so the line is there before the secret is
  // issued; a read that fails says it could not tell, and does not hold the rotation up.
  it('legacy 701: 签发 waits for the read of a waiting move; a failed read says it could not tell', async () => {
    let answer: (value: unknown) => void = () => {};
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      get_gatekeeper: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('secret');
    fireEvent.click(await screen.findByTestId('gatekeeper-rotate-secret'));
    const confirm = await screen.findByTestId('gatekeeper-rotate-secret-confirm');
    const issue = () => within(confirm).getByRole('button', { name: '签发' }) as HTMLButtonElement;
    expect(confirm.textContent).toContain('正在确认这个门有没有等平台管理员批准的更换地址申请');
    expect(issue().disabled).toBe(true);
    answer({ id: 'gk-1', name: '库存', endpoint: 'http://gate-a:8090' });
    await waitFor(() => expect(issue().disabled).toBe(false));
    expect(confirm.textContent).not.toContain('更换地址申请');
    cleanup();

    const failing = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      get_gatekeeper: () => {
        throw new HttpError('network', 'offline');
      },
    });
    renderPage(failing);
    const again = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('secret');
    fireEvent.click(await screen.findByTestId('gatekeeper-rotate-secret'));
    const failed = await screen.findByTestId('gatekeeper-rotate-secret-confirm');
    await waitFor(() =>
      expect(failed.textContent).toContain('没能确认这个门有没有等批准的更换地址申请'),
    );
    expect(
      (within(failed).getByRole('button', { name: '签发' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  // Review #501 of #1158 (P3): opened again, the confirm finds the earlier read cached — it still
  // waits for the fresh one, and a fresh read that fails says it could not tell.
  it('legacy 701: opened again, 签发 waits for a fresh read, not the cached one', async () => {
    let reads = 0;
    let fail: (error: unknown) => void = () => {};
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      get_gatekeeper: () => {
        reads += 1;
        // The system beside the list, then the confirm opened the first time.
        if (reads <= 2) return { id: 'gk-1', name: '库存', endpoint: 'http://gate-a:8090' };
        return new Promise((_resolve, reject) => {
          fail = reject;
        });
      },
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    const openConfirm = async () => {
      await openView('secret');
      fireEvent.click(await screen.findByTestId('gatekeeper-rotate-secret'));
      return screen.findByTestId('gatekeeper-rotate-secret-confirm');
    };
    const first = await openConfirm();
    const issueIn = (confirm: HTMLElement) =>
      within(confirm).getByRole('button', { name: '签发' }) as HTMLButtonElement;
    await waitFor(() => expect(issueIn(first).disabled).toBe(false));
    fireEvent.click(within(first).getByRole('button', { name: '取消' }));
    await waitFor(() =>
      expect(screen.queryByTestId('gatekeeper-rotate-secret-confirm')).toBeNull(),
    );

    const second = await openConfirm();
    await waitFor(() => expect(reads).toBe(3));
    expect(second.textContent).toContain('正在确认这个门有没有等平台管理员批准的更换地址申请');
    expect(issueIn(second).disabled).toBe(true);
    fail(new HttpError('network', 'offline'));
    await waitFor(() =>
      expect(second.textContent).toContain('没能确认这个门有没有等批准的更换地址申请'),
    );
    expect(issueIn(second).disabled).toBe(false);
  });

  // Review #501 of #1158: both act for the owner only (rotate_connection_secret and
  // propose_gate_address_change); a member's row menu has neither.
  it('legacy 701: a member sees neither 更换地址 nor 重新签发连接密钥 on a self-connected gate', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspace('member'),
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
    });
    renderPage(http);
    const detail = await systemDetail();
    // One system's own tabs, not the page's.
    expect(within(detail).getByTestId('system-view-actions')).toBeTruthy();
    expect(within(detail).queryByTestId('system-view-secret')).toBeNull();
    expect(within(detail).queryByTestId('system-view-address')).toBeNull();
    expect(screen.queryByTestId('gatekeeper-change-address')).toBeNull();
    expect(screen.queryByTestId('gatekeeper-rotate-secret')).toBeNull();
  });

  // Legacy 701: the same gates — the workspace connected them itself — move to a new address
  // through 「更换地址」, a proposal a platform administrator decides.
  it('legacy 701: the owner opens 更换地址 for a self-connected gate from the row’s menu', async () => {
    const secret = `ntgc1_${'e'.repeat(32)}_${'f'.repeat(64)}`;
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      get_gatekeeper: (params) => {
        expect(params).toEqual({ gatekeeperId: 'gk-1' });
        return { id: 'gk-1', name: '库存', endpoint: 'http://gate-a:8090', operations: [] };
      },
      mint_connection_secret: () => ({ connectionSecret: secret }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('address');
    fireEvent.click(await screen.findByTestId('gatekeeper-change-address'));
    const sheet = await screen.findByTestId('gate-address-change');
    expect((await within(sheet).findByTestId('connection-secret-value')).textContent).toBe(secret);
    expect(within(sheet).getByTestId('gate-address-change-current').textContent).toContain(
      'http://gate-a:8090',
    );
    // Nothing is proposed by opening it: the secret is minted, nothing else is written.
    expect(http.calls.some((c) => c.name.endsWith('_gate_address_change'))).toBe(false);
  });

  it('legacy 716: an owner’s list marks a gate whose move awaits approval, the open system leads to it, and the marks are read again once its sheet closes', async () => {
    let pending = true;
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [gate(), gate({ gateId: 'gk-2', name: 'CRM' })],
        }),
      list_gatekeepers: () => ({
        items: [
          { ...listedGate('gk-1', 'Docker prod'), addressChangePending: pending },
          { ...listedGate('gk-2', 'CRM'), addressChangePending: false },
        ],
      }),
      get_gatekeeper: () => ({
        id: 'gk-1',
        name: 'Docker prod',
        endpoint: 'http://gate-a:8090',
        operations: [],
        ...(pending ? { pendingAddressChange: PENDING_MOVE } : {}),
      }),
    });
    renderPage(http);
    const cards = await screen.findAllByTestId('gatekeeper-card');
    const card = (id: string) =>
      cards.find((element) => element.dataset.gatekeeperId === id) as HTMLElement;
    const label = 'gatekeeper-address-change-pending-label';
    expect((await within(card('gk-1')).findByTestId(label)).textContent).toBe('换地址待审批');
    expect(within(card('gk-2')).queryByTestId(label)).toBeNull();

    // Beside the list, the same mark says it opens, and leads to the proposal with its 撤回.
    const detail = await systemDetail();
    const mark = await within(detail).findByTestId('gatekeeper-address-change-pending');
    expect(mark.textContent).toContain('查看');
    fireEvent.click(mark);
    expect(
      (await within(detail).findByTestId('gate-address-change-pending')).textContent,
    ).toContain('https://gate-b.example.com');
    expect(within(detail).getByTestId('gate-address-change-withdraw')).toBeTruthy();
    fireEvent.click(within(detail).getByTestId('gatekeeper-change-address'));
    const sheet = await screen.findByTestId('gate-address-change');

    // Decided meanwhile; the sheet closes, the marks are read again.
    pending = false;
    const reads = http.calls.filter((c) => c.name === 'list_gatekeepers').length;
    fireEvent.keyDown(sheet, { key: 'Escape' });
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_gatekeepers').length).toBe(reads + 1),
    );
    await waitFor(() =>
      expect(
        within(card('gk-1')).queryByTestId('gatekeeper-address-change-pending-label'),
      ).toBeNull(),
    );
    await waitFor(() =>
      expect(within(detail).queryByTestId('gatekeeper-address-change-pending')).toBeNull(),
    );
  });

  it('legacy 716: withdrawing a move beside the list reads the marks again', async () => {
    let pending = true;
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_gatekeepers: () => ({
        items: [{ ...listedGate('gk-1', 'Docker prod'), addressChangePending: pending }],
      }),
      get_gatekeeper: () => ({
        ...listedGate('gk-1', 'Docker prod'),
        operations: [],
        health: 'ok',
        endpoint: 'http://gate-a:8090',
        ...(pending ? { pendingAddressChange: PENDING_MOVE } : {}),
      }),
      withdraw_gate_address_change: () => {
        pending = false;
        return { ...PENDING_MOVE, status: 'withdrawn' };
      },
    });
    renderPage(http);
    const label = 'gatekeeper-address-change-pending-label';
    await screen.findByTestId(label);
    const detail = await openView('address');
    const reads = http.calls.filter((c) => c.name === 'list_gatekeepers').length;
    fireEvent.click(await within(detail).findByTestId('gate-address-change-withdraw'));
    fireEvent.click(await screen.findByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.some((c) => c.name === 'withdraw_gate_address_change')).toBe(true),
    );
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_gatekeepers').length).toBe(reads + 1),
    );
    await waitFor(() => expect(screen.queryByTestId(label)).toBeNull());
  });

  it('legacy 383: 「动作」 names the published Operations the platform disabled, from the list’s own read', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [
            gate({
              observeOperationCount: 1,
              executeOperationCount: 1,
              disabledOperations: ['docker.restart', 'docker.status'],
            }),
          ],
        }),
      get_gatekeeper: () => ({
        id: 'gk-1',
        name: 'Docker prod',
        operations: [{ name: 'docker.status', status: 'published', mode: 'observe' }],
        health: 'ok',
      }),
    });
    renderPage(http);
    const drawer = await openView('actions');
    // docker.status is still listed (its name is shown), so only docker.restart is named.
    const notice = await within(drawer).findByTestId('gatekeeper-platform-disabled');
    expect(notice.textContent).toContain('已发布的 1 个');
    expect(notice.textContent).toContain('docker.restart。');
    expect(notice.textContent).not.toContain('docker.status');
    // UX acceptance of #1495 P2: the published counts are the list's, docker.restart included.
    expect(within(drawer).getByTestId('gatekeeper-op-counts').textContent).toBe(
      '已发布 1 个只读 · 1 个写；其中 1 个被平台停用，下面没有列出',
    );
  });

  it('legacy 716: a member’s page does not read the marks, and a card shows none', async () => {
    const http = scriptedHttp({
      get_workspace: () => workspace('member'),
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_gatekeepers: () => {
        throw new Error('a member’s page reads no marks');
      },
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    expect(within(card).queryByTestId('gatekeeper-address-change-pending')).toBeNull();
    expect(http.calls.some((c) => c.name === 'list_gatekeepers')).toBe(false);
  });

  it('「发布清单」 publishes the drafts this page read; a draft changed since reads them again (review #493 on #592)', async () => {
    let reads = 0;
    const draftRow = (name: string, draftDigest: string) => ({
      gatekeeperId: 'gk-1',
      name,
      mode: 'observe',
      blastRadius: 'low',
      status: 'draft',
      origin: 'import',
      draftDigest,
    });
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_operations: () => {
        reads += 1;
        return { items: [draftRow('stock.get', reads === 1 ? 'd-1' : 'd-2')] };
      },
      publish_manifest: (params) => {
        expect(params).toEqual({
          gatekeeperId: 'gk-1',
          drafts: [{ name: 'stock.get', draftDigest: 'd-1' }],
        });
        return Promise.reject(
          new HttpError('capability_error', 'changed after it was read', 'draft_changed'),
        );
      },
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('actions');
    const item = await screen.findByTestId('gatekeeper-publish-manifest');
    expect(item.textContent).toContain('(1)');
    fireEvent.click(item);
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByText(/这份草稿在你查看之后被修改过/)).toBeTruthy();
  });

  it('legacy 801: 「发布清单」 counts and confirms only what it publishes, not a draft held back for suspected credentials', async () => {
    const draftRow = (name: string, extra: Record<string, unknown> = {}) => ({
      gatekeeperId: 'gk-1',
      name,
      mode: 'execute',
      blastRadius: 'high',
      autoApprovable: false,
      status: 'draft',
      origin: 'import',
      draftDigest: `d-${name}`,
      ...extra,
    });
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_operations: () => ({
        items: [draftRow('stock.adjust'), draftRow('stock.login', { suspectedSecretValues: 2 })],
      }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('actions');
    const item = await screen.findByTestId('gatekeeper-publish-manifest');
    expect(item.textContent).toContain('(1)');
    // UX acceptance of #1377 (P3): the held draft is named in the menu, not left unmentioned.
    expect(screen.getByTestId('gatekeeper-held-drafts').textContent).toBe(
      '1 个草稿等人在能力目录里核对后发布',
    );
    fireEvent.click(item);
    const confirm = await screen.findByTestId('gatekeeper-publish-manifest-confirm');
    expect(confirm.textContent).toContain('将发布 1 个');
    expect(confirm.textContent).toContain('stock.adjust');
    // Legacy 490: the held draft is named as held, not among what it publishes.
    expect(confirm.textContent).toContain('再列出留作草稿、不会发布的');
    expect(confirm.textContent).toContain(
      'stock.login 留作草稿：定义里疑似带凭据，要人在能力目录里核对后发布',
    );
    expect(confirm.textContent).not.toContain('stock.login 会');
  });

  it('legacy 490: 「发布清单」 names the drafts it leaves unpublished before the click, even with no first version to confirm', async () => {
    const draftRow = (name: string, extra: Record<string, unknown> = {}) => ({
      gatekeeperId: 'gk-1',
      name,
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      status: 'draft',
      origin: 'import',
      draftDigest: `d-${name}`,
      ...extra,
    });
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_operations: () => ({
        items: [
          draftRow('stock.get'),
          draftRow('stock.token', {
            gateOwnedParams: [{ param: 'Authorization', location: 'header' }],
          }),
          draftRow('stock.exists', { absentAnswers: { statuses: [404] } }),
        ],
      }),
      publish_manifest: () => ({
        gatekeeperId: 'gk-1',
        publishedOperationNames: ['stock.get'],
        skippedDraftOperationNames: [],
        gateOwnedParamDrafts: [],
        absentAnswerDrafts: [],
      }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('actions');
    fireEvent.click(await screen.findByTestId('gatekeeper-publish-manifest'));
    const confirm = await screen.findByTestId('gatekeeper-publish-manifest-confirm');
    expect(confirm.textContent).toContain('将发布 1 个动作；下面这些留作草稿，不会发布。');
    expect(confirm.textContent).toContain(
      'stock.token 留作草稿：声明了只能由门自己设置的参数，要等门的维护者去掉后才能发布',
    );
    expect(confirm.textContent).toContain(
      'stock.exists 留作草稿：声明了表示不存在的回答，要人在能力目录里确认门用的凭证看得到要查的东西后发布',
    );
    expect(http.calls.some((c) => c.name === 'publish_manifest')).toBe(false);
    fireEvent.click(within(confirm).getByRole('button', { name: '发布' }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'publish_manifest')).toBe(true));
  });

  it('UX acceptance of #1377 (P3): with only drafts left for a person, there is no 「发布清单」 and the held draft opens in the catalog', async () => {
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_operations: () => ({
        items: [
          {
            gatekeeperId: 'gk-1',
            name: 'stock.login',
            status: 'draft',
            origin: 'import',
            draftDigest: 'd-1',
            suspectedSecretValues: 1,
          },
        ],
      }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('actions');
    const held = await screen.findByTestId('gatekeeper-held-drafts');
    // Nothing 「发布清单」 would publish: no button that does nothing.
    expect(screen.queryByTestId('gatekeeper-publish-manifest')).toBeNull();
    expect(held.getAttribute('href')).toBe(hrefs.catalog('operations', 'gk-1::stock.login'));
  });

  it('legacy 349: 「发布清单」 that would publish a first version which writes or is high impact confirms it first', async () => {
    const draftRow = (name: string, mode: string, blastRadius: string) => ({
      gatekeeperId: 'gk-1',
      name,
      mode,
      blastRadius,
      autoApprovable: false,
      status: 'draft',
      origin: 'import',
      draftDigest: `d-${name}`,
    });
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_operations: () => ({
        items: [
          draftRow('stock.get', 'observe', 'low'),
          draftRow('stock.adjust', 'execute', 'high'),
        ],
      }),
      publish_manifest: () => ({
        gatekeeperId: 'gk-1',
        publishedOperationNames: ['stock.get', 'stock.adjust'],
        skippedDraftOperationNames: [],
        gateOwnedParamDrafts: [],
        absentAnswerDrafts: [],
      }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('actions');
    fireEvent.click(await screen.findByTestId('gatekeeper-publish-manifest'));
    const confirm = await screen.findByTestId('gatekeeper-publish-manifest-confirm');
    expect(confirm.textContent).toContain('将发布 2 个');
    expect(confirm.textContent).toContain('stock.adjust 会写入系统、影响高');
    expect(confirm.textContent).not.toContain('stock.get');
    expect(http.calls.some((c) => c.name === 'publish_manifest')).toBe(false);
    fireEvent.click(within(confirm).getByRole('button', { name: '发布' }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'publish_manifest')).toBe(true));
  });

  it('UX acceptance of #1492 P3: in English one held draft reads in the singular', async () => {
    localStorage.setItem('nexttime.lang', 'en');
    const draftRow = (name: string, extra: Record<string, unknown> = {}) => ({
      gatekeeperId: 'gk-1',
      name,
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      status: 'draft',
      origin: 'import',
      draftDigest: `d-${name}`,
      ...extra,
    });
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_operations: () => ({
        items: [
          draftRow('stock.get'),
          draftRow('stock.exists', { absentAnswers: { statuses: [404] } }),
          draftRow('stock.a', { suspectedSecretValues: 1 }),
          draftRow('stock.b', { suspectedSecretValues: 1 }),
        ],
      }),
    });
    try {
      render(
        <LangProvider>
          <PermissionsProvider>
            <RoutedPage http={http} platformAdmin={false} trialWorkspace={false} />
          </PermissionsProvider>
        </LangProvider>,
      );
      const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
      await openView('actions');
      fireEvent.click(await screen.findByTestId('gatekeeper-publish-manifest'));
      const confirm = await screen.findByTestId('gatekeeper-publish-manifest-confirm');
      expect(confirm.textContent).toContain(
        'stock.exists stays a draft: it declares answers that mean absent',
      );
      expect(confirm.textContent).toContain(
        'stock.a, stock.b stay drafts: their definitions look like',
      );
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });

  it('UX acceptance of #620 (P2-3) and legacy 385: a refused duplicate connection finds the card of the system already at that address, and focus moves to it', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          principalId: 'p-self',
          gates: [gate(), gate({ gateId: 'gk-2', name: 'Grafana 生产' })],
        }),
      mint_connection_secret: () => ({
        connectionSecret: `ntgc1_${'c'.repeat(32)}_${'d'.repeat(64)}`,
      }),
      create_connection: () => {
        throw new HttpError(
          'capability_error',
          'this workspace already has 门 "Grafana 生产" (gk-2) at endpoint "https://gate.example"',
          'endpoint_already_connected',
          { gatekeeperId: 'gk-2', gatekeeperName: 'Grafana 生产' },
        );
      },
    });
    renderPage(http);
    await screen.findAllByTestId('gatekeeper-card');
    openConnectMoreMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /直接注册门/ }));
    const drawer = await screen.findByTestId('complete-connection-drawer');
    await within(drawer).findByTestId('cc-connection-secret-reveal');
    fireEvent.change(within(drawer).getByLabelText(/目标系统/), { target: { value: 'grafana' } });
    fireEvent.change(within(drawer).getByLabelText(/门端点/), {
      target: { value: 'https://gate.example' },
    });
    fireEvent.click(within(drawer).getByRole('button', { name: '注册门' }));
    fireEvent.click(await within(drawer).findByTestId('cc-show-existing-gatekeeper'));

    await waitFor(() => expect(screen.queryByTestId('complete-connection-drawer')).toBeNull());
    const cards = screen.getAllByTestId('gatekeeper-card');
    const card = (id: string) => cards.find((element) => element.dataset.gatekeeperId === id);
    expect(card('gk-2')?.getAttribute('aria-current')).toBe('true');
    expect(card('gk-1')?.getAttribute('aria-current')).toBeNull();
    // Not handed back to the 更多接入方式 menu that opened the drawer.
    await waitFor(() => expect(document.activeElement).toBe(card('gk-2')));
  });

  it('UX acceptance of #620 (P2-3): a Gatekeeper that is not in the list opens beside it all the same', async () => {
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      mint_connection_secret: () => ({
        connectionSecret: `ntgc1_${'c'.repeat(32)}_${'d'.repeat(64)}`,
      }),
      create_connection: () => {
        throw new HttpError('capability_error', 'already', 'endpoint_already_connected', {
          gatekeeperId: 'gk-9',
        });
      },
    });
    renderPage(http);
    await screen.findAllByTestId('gatekeeper-card');
    openConnectMoreMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /直接注册门/ }));
    const drawer = await screen.findByTestId('complete-connection-drawer');
    await within(drawer).findByTestId('cc-connection-secret-reveal');
    fireEvent.change(within(drawer).getByLabelText(/目标系统/), { target: { value: 'x' } });
    fireEvent.change(within(drawer).getByLabelText(/门端点/), {
      target: { value: 'https://gate.example' },
    });
    fireEvent.click(within(drawer).getByRole('button', { name: '注册门' }));
    const find = await within(drawer).findByTestId('cc-show-existing-gatekeeper');
    // No name in `details`: the field and the button still work, without it.
    expect(find.textContent).toBe('在列表里找到它');
    fireEvent.click(find);
    await waitFor(() => expect(window.location.hash).toBe(hrefs.gatekeeper('gk-9')));
    await waitFor(() =>
      expect(http.calls).toContainEqual({
        name: 'get_gatekeeper',
        params: { gatekeeperId: 'gk-9' },
      }),
    );
    expect(await screen.findByTestId('gatekeeper-detail')).toBeTruthy();
  });

  it('offers no connection secret for a gate linked from the platform catalog', async () => {
    const http = scriptedHttp({
      execution_readiness: () => readiness({ principalId: 'p-self', gates: [gate()] }),
      list_available_gate_instances: () => ({
        items: [
          {
            gateId: 'docker',
            displayName: 'Docker',
            connector: 'docker',
            transportKind: 'cli',
            status: 'enabled',
            health: 'ok',
            operationCount: 3,
            gatekeeperId: 'gk-1',
          },
        ],
      }),
    });
    renderPage(http);
    const card = (await screen.findAllByTestId('gatekeeper-card'))[0] as HTMLElement;
    await openView('actions');
    expect(screen.queryByTestId('system-view-secret')).toBeNull();
    expect(screen.queryByTestId('system-view-address')).toBeNull();
    expect(screen.queryByTestId('gatekeeper-rotate-secret')).toBeNull();
    // Legacy 701: its address is the platform instance's, which the platform administrator changes.
    expect(screen.queryByTestId('gatekeeper-change-address')).toBeNull();
  });
  it('legacy 456: an owner sees that a deployed operation is classified otherwise than the adopted manifest, and aligns it there', async () => {
    let aligned = false;
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ principalId: 'p-self', gates: [gate({ name: '库存' })] }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
      preview_gate_instance_enable: () => driftPreview(aligned),
      refresh_operation_governance: (params) => {
        expect(params).toEqual({
          gatekeeperId: 'gk-1',
          operationNames: ['stock.adjust'],
          manifestDigest: 'digest-stock',
        });
        aligned = true;
        return {
          gatekeeperId: 'gk-1',
          refreshed: [
            {
              name: 'stock.adjust',
              before: governanceFields({
                mode: 'execute',
                blastRadius: 'low',
                autoApprovable: true,
              }),
              after: governanceFields({
                mode: 'execute',
                blastRadius: 'medium',
                autoApprovable: false,
              }),
              direction: 'tightened',
            },
          ],
          revisionDrafts: [],
          unchanged: [],
        };
      },
    });
    renderPage(http);
    // The list marks it; the notice, with the align step, is beside the list.
    expect((await screen.findByTestId('gatekeeper-drift-mark')).textContent).toContain('1');
    const detail = await systemDetail();
    const notice = await within(detail).findByTestId('gatekeeper-governance-drift-notice');
    expect(notice.textContent).toMatch(/^1 个已部署的动作分类与平台最新清单不一致，需对齐：/);
    const items = within(notice).getAllByRole('listitem');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toMatch(
      /^stock\.adjust：影响级别 低影响 → 中影响；自动批准 可自动批准 → .+$/,
    );
    expect(notice.textContent).toMatch(
      /对齐之前，这个工作区仍按旧分类执行，收紧的部分还没有生效。/,
    );

    const previews = () =>
      http.calls.filter((call) => call.name === 'preview_gate_instance_enable').length;
    const before = previews();
    fireEvent.click(within(detail).getByTestId('gatekeeper-governance-drift-align'));
    const confirm = await screen.findByTestId('gatekeeper-governance-drift-align-confirm');
    // The confirm shows what the row listed: the preview is not read again for it.
    expect(previews()).toBe(before);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'refresh_operation_governance')).toBe(true),
    );
    await waitFor(() =>
      expect(within(detail).queryByTestId('gatekeeper-governance-drift-notice')).toBeNull(),
    );
    await waitFor(() => expect(screen.queryByTestId('gatekeeper-drift-mark')).toBeNull());
    // UX P3 on #733: what was done is said in its place, and focus lands on it.
    const done = await within(detail).findByTestId('gatekeeper-governance-aligned');
    expect(done.textContent).toBe('已对齐 1 个动作的分类，现在按平台最新清单执行。');
    await waitFor(() => expect(document.activeElement).toBe(done.parentElement));
  });

  it('legacy 456: nothing is said when the deployed operations match, and a member never reads the preview', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ principalId: 'p-self', gates: [gate({ name: '库存' })] }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
      preview_gate_instance_enable: () => driftPreview(true),
    });
    renderPage(http);
    await screen.findAllByTestId('gatekeeper-card');
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'preview_gate_instance_enable')).toBe(true),
    );
    expect(screen.queryByTestId('gatekeeper-governance-drift')).toBeNull();
    expect(screen.queryByTestId('gatekeeper-drift-mark')).toBeNull();
    cleanup();

    const member = scriptedHttp({
      get_workspace: () => workspace('member'),
      execution_readiness: () =>
        readiness({ principalId: 'p-self', gates: [gate({ name: '库存' })] }),
      list_available_gate_instances: () => ({ items: [LINKED_STOCK_INSTANCE] }),
    });
    renderPage(member);
    await screen.findAllByTestId('gatekeeper-card');
    expect(member.calls.some((call) => call.name === 'preview_gate_instance_enable')).toBe(false);
    expect(screen.queryByTestId('gatekeeper-governance-drift')).toBeNull();
    expect(screen.queryByTestId('gatekeeper-drift-mark')).toBeNull();
  });
});

describe('SystemsPage: S11 AA5b — the admin chat opens one connection request here', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '#/');
  });

  it('`?complete=<id>` opens that request’s 完成连接 drawer, and the query is dropped once read', async () => {
    window.history.replaceState(null, '', '#/govern/systems?complete=cr-2');
    const http = scriptedHttp({
      list_connection_requests: () => ({
        items: [requestRow(), requestRow({ id: 'cr-2', target: 'https://tickets.example.com' })],
      }),
    });
    renderPage(http);
    const drawer = await screen.findByTestId('complete-connection-drawer');
    expect(drawer.textContent).toContain('https://tickets.example.com');
    // Batch 5: the request link lands on 连接申请, and the address says so.
    expect(window.location.hash).toBe('#/govern/systems?tab=requests');
    expect(screen.queryByTestId('linked-request-note')).toBeNull();
  });

  it('a link followed while the page is open opens the drawer too', async () => {
    window.history.replaceState(null, '', '#/govern/systems?tab=requests');
    const http = scriptedHttp({
      list_connection_requests: () => ({ items: [requestRow()] }),
    });
    renderPage(http);
    await screen.findByTestId('request-row');
    expect(screen.queryByTestId('complete-connection-drawer')).toBeNull();
    window.history.replaceState(null, '', '#/govern/systems?complete=cr-1');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await screen.findByTestId('complete-connection-drawer');
    expect(window.location.hash).toBe('#/govern/systems?tab=requests');
  });

  it('a request already completed says so, links the connected system, and lists every request', async () => {
    window.history.replaceState(null, '', '#/govern/systems?complete=cr-1');
    const http = scriptedHttp({
      list_connection_requests: () => ({
        items: [
          requestRow({
            status: 'completed',
            gatekeeperId: '11111111-1111-4111-8111-111111111111',
            completedBy: 'p-self',
            completedAt: '2026-09-02T00:00:00.000Z',
          }),
        ],
      }),
    });
    renderPage(http);
    const note = await screen.findByTestId('linked-request-note');
    expect(note.textContent).toContain('已经完成了');
    expect(within(note).getByTestId('linked-request-gate').getAttribute('href')).toBe(
      '#/govern/systems/11111111-1111-4111-8111-111111111111',
    );
    // The filter moved to 全部, so the completed row is in the list.
    expect(await screen.findByTestId('request-row')).toBeTruthy();
    expect(screen.queryByTestId('complete-connection-drawer')).toBeNull();
  });

  it('a cancelled request says nothing was connected', async () => {
    window.history.replaceState(null, '', '#/govern/systems?complete=cr-1');
    const http = scriptedHttp({
      list_connection_requests: () => ({ items: [requestRow({ status: 'cancelled' })] }),
    });
    renderPage(http);
    const note = await screen.findByTestId('linked-request-note');
    expect(note.textContent).toContain('已经取消了，什么也没有接入');
    expect(within(note).queryByTestId('linked-request-gate')).toBeNull();
  });

  it('a request this workspace does not have says it may be in another workspace', async () => {
    window.history.replaceState(null, '', '#/govern/systems?complete=cr-9');
    const http = scriptedHttp({
      list_connection_requests: () => ({ items: [requestRow()] }),
    });
    renderPage(http);
    const note = await screen.findByTestId('linked-request-note');
    expect(note.textContent).toContain('可能是在另一个工作区里提出的');
    expect(screen.queryByTestId('complete-connection-drawer')).toBeNull();
  });

  it('a member, who cannot read the requests, is told so once and no drawer opens', async () => {
    window.history.replaceState(null, '', '#/govern/systems?complete=cr-1');
    const http = scriptedHttp({
      get_workspace: () => workspace('member'),
      list_connection_requests: () => ({ items: [requestRow()] }),
    });
    renderPage(http);
    await screen.findByTestId('requests-forbidden');
    expect(screen.queryByTestId('linked-request-note')).toBeNull();
    expect(screen.queryByTestId('complete-connection-drawer')).toBeNull();
    expect(http.calls.some((call) => call.name === 'list_connection_requests')).toBe(false);
  });
});

describe('SystemsPage: S11 AA5b — requests in a trial workspace', () => {
  it('an owner who is not a platform administrator reads who completes a preset kind there', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({
        items: [requestRow(), requestRow({ id: 'cr-2', kind: 'ssh', target: 'ops@host' })],
      }),
    });
    renderPage(http, false, true, 'requests');
    const rows = await screen.findAllByTestId('request-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0] as HTMLElement).getByTestId('request-trial-note').textContent).toContain(
      '只有平台管理员能完成这个连接',
    );
    // The exception covers only the generic connectors (http, mcp).
    expect(within(rows[1] as HTMLElement).queryByTestId('request-trial-note')).toBeNull();
    // The 完成 button stays: the platform may well let the workspace connect it itself.
    expect(within(rows[0] as HTMLElement).getByRole('button', { name: '完成' })).toBeTruthy();
  });

  it('a platform administrator, or any workspace that is not a trial one, reads no such note', async () => {
    const items = { items: [requestRow()] };
    renderPage(scriptedHttp({ list_connection_requests: () => items }), true, true, 'requests');
    await screen.findByTestId('request-row');
    expect(screen.queryByTestId('request-trial-note')).toBeNull();
    cleanup();
    renderPage(scriptedHttp({ list_connection_requests: () => items }), false, false, 'requests');
    await screen.findByTestId('request-row');
    expect(screen.queryByTestId('request-trial-note')).toBeNull();
  });

  it('a request the admin agent made is marked so on its row', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({
        items: [
          requestRow({ adminAgentSessionId: '22222222-2222-4222-8222-222222222222' }),
          requestRow({ id: 'cr-2' }),
        ],
      }),
    });
    renderPage(http, true, true, 'requests');
    const rows = await screen.findAllByTestId('request-row');
    expect(within(rows[0] as HTMLElement).getByTestId('request-admin-agent').textContent).toContain(
      '由管理员智能体代为',
    );
    expect(within(rows[1] as HTMLElement).queryByTestId('request-admin-agent')).toBeNull();
  });
});

describe('SystemsPage: legacy 254 — a request to enable a platform instance in the owner queue', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '#/');
  });

  /** A member's request to enable the platform instance `stock`, as the kernel lists it. */
  function gateRequest(overrides: Record<string, unknown> = {}) {
    const { target: _target, ...row } = requestRow({ id: 'cr-g' });
    return { ...row, gateInstance: { gateId: 'stock', displayName: '库存' }, ...overrides };
  }

  const STOCK_INSTANCE = { ...LINKED_STOCK_INSTANCE, gatekeeperId: null };

  it('names the instance, never an empty address; the owner enables or declines it, and no 完成 is offered', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({ items: [gateRequest()] }),
      list_available_gate_instances: () => ({ items: [STOCK_INSTANCE] }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    expect(within(row).getByTestId('request-gate-instance').textContent).toBe(
      '启用平台实例「库存」',
    );
    expect(row.querySelector('.mono')).toBeNull();
    expect(within(row).queryByRole('button', { name: '完成' })).toBeNull();
    expect(within(row).getByTestId('enable-request-cr-g').textContent).toBe('启用');
    expect(within(row).getByTestId('cancel-request-cr-g').textContent).toBe('拒绝');
    // It asks for the instance, not a kind of connection: no transport tag.
    expect(within(row).queryByTestId('request-kind')).toBeNull();
  });

  it('a request still open on an instance the platform deleted offers only 拒绝', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({
        items: [gateRequest({ gateInstance: { gateId: 'stock', displayName: null } })],
      }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    expect(within(row).getByTestId('request-gate-instance').textContent).toBe(
      '启用平台实例 stock（平台已删除这个实例）',
    );
    expect(within(row).queryByTestId('enable-request-cr-g')).toBeNull();
    expect(within(row).getByTestId('cancel-request-cr-g').textContent).toBe('拒绝');
  });

  it('拒绝 asks first, names the instance, and the row then reads declined by the owner', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({ items: [gateRequest()] }),
      cancel_connection_request: () =>
        gateRequest({
          status: 'cancelled',
          cancelReason: 'declined',
          cancelledAt: '2026-09-02T00:00:00.000Z',
        }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    fireEvent.click(within(row).getByTestId('cancel-request-cr-g'));
    const confirm = await screen.findByTestId('cancel-request-confirm');
    expect(confirm.textContent).toContain('拒绝启用申请');
    expect(confirm.textContent).toContain('启用平台实例「库存」');
    // #1521 UX acceptance: the owner is told the requester will not see it was declined.
    expect(confirm.textContent).toContain('申请人那里只会重新显示「申请启用」，看不到被拒');
    expect(confirm.textContent).not.toContain('undefined');
    expect(confirm.textContent).not.toContain('HTTP');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'cancel_connection_request')).toBe(true),
    );
    // Under 全部 the row says why it ended.
    fireEvent.click(screen.getByRole('tab', { name: '全部' }));
    expect((await screen.findByTestId('request-cancel-reason')).textContent).toBe('所有者拒绝');
  });

  it('the owner’s own request reads 撤回', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({ items: [gateRequest({ requestedBy: 'p-self' })] }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    expect(within(row).getByTestId('cancel-request-cr-g').textContent).toBe('撤回');
  });

  it('启用 runs the same preview and confirm as the catalog, then reads the queue back', async () => {
    let listed = 0;
    const http = scriptedHttp({
      list_connection_requests: () => {
        listed += 1;
        return {
          items: [
            listed === 1
              ? gateRequest()
              : gateRequest({
                  status: 'completed',
                  gatekeeperId: 'gk-9',
                  completedBy: 'p-self',
                  completedAt: '2026-09-02T00:00:00.000Z',
                }),
          ],
        };
      },
      list_available_gate_instances: () => ({ items: [STOCK_INSTANCE] }),
      preview_gate_instance_enable: () => ({
        gateId: 'stock',
        wouldLink: null,
        ambiguousCandidates: [],
        operationsToImport: [],
        operationsAlreadyPresent: [],
        awaitingPlatformAdoption: null,
        manifestDigest: 'sha256:previewed',
      }),
      enable_gate_instance: () => ({
        gateId: 'stock',
        gatekeeperId: 'gk-9',
        publishedOperationNames: [],
        skippedOperationNames: [],
        linkedExisting: false,
        completedConnectionRequestIds: ['cr-g'],
      }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    fireEvent.click(within(row).getByTestId('enable-request-cr-g'));
    const confirm = await screen.findByTestId('enable-request-cr-g-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(listed).toBe(2));
    expect(http.calls.find((call) => call.name === 'enable_gate_instance')?.params).toEqual({
      gateId: 'stock',
      manifestDigest: 'sha256:previewed',
    });
    // Completed: no longer under 待处理.
    await waitFor(() => expect(screen.queryByTestId('request-row')).toBeNull());
  });

  it('design review P2-13: enabling a member’s request goes straight on to granting it to them', async () => {
    let listed = 0;
    const http = scriptedHttp({
      list_principals: () => ({
        items: [principal({ id: 'p-2', displayName: 'Bob' })],
      }),
      list_connection_requests: () => {
        listed += 1;
        return {
          items: [
            listed === 1
              ? gateRequest()
              : gateRequest({ status: 'completed', gatekeeperId: 'gk-9', completedBy: 'p-self' }),
          ],
        };
      },
      list_available_gate_instances: () => ({ items: [STOCK_INSTANCE] }),
      preview_gate_instance_enable: () => ({
        gateId: 'stock',
        wouldLink: null,
        ambiguousCandidates: [],
        operationsToImport: [],
        operationsAlreadyPresent: [],
        awaitingPlatformAdoption: null,
        manifestDigest: 'sha256:previewed',
      }),
      enable_gate_instance: () => ({
        gateId: 'stock',
        gatekeeperId: 'gk-9',
        publishedOperationNames: [],
        skippedOperationNames: [],
        linkedExisting: false,
        completedConnectionRequestIds: ['cr-g'],
      }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    fireEvent.click(within(row).getByTestId('enable-request-cr-g'));
    const confirm = await screen.findByTestId('enable-request-cr-g-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const drawer = await screen.findByTestId('grant-gate-drawer');
    expect(drawer.textContent).toContain('系统已经接好');
    expect(drawer.textContent).toContain('库存');
    // The requester is already chosen; nothing is granted until 授予.
    await waitFor(() =>
      expect(within(drawer).getByRole('combobox')).toHaveProperty('value', 'Bob'),
    );
    expect(http.calls.some((call) => call.name === 'grant_capability')).toBe(false);
  });

  it('design review P2-13: the owner’s own request is not followed by a grant to themselves', async () => {
    let listed = 0;
    const http = scriptedHttp({
      list_connection_requests: () => {
        listed += 1;
        return {
          items: [
            listed === 1
              ? gateRequest({ requestedBy: 'p-self' })
              : gateRequest({ requestedBy: 'p-self', status: 'completed', gatekeeperId: 'gk-9' }),
          ],
        };
      },
      list_available_gate_instances: () => ({ items: [STOCK_INSTANCE] }),
      preview_gate_instance_enable: () => ({
        gateId: 'stock',
        wouldLink: null,
        ambiguousCandidates: [],
        operationsToImport: [],
        operationsAlreadyPresent: [],
        awaitingPlatformAdoption: null,
        manifestDigest: 'sha256:previewed',
      }),
      enable_gate_instance: () => ({
        gateId: 'stock',
        gatekeeperId: 'gk-9',
        publishedOperationNames: [],
        skippedOperationNames: [],
        linkedExisting: false,
        completedConnectionRequestIds: ['cr-g'],
      }),
    });
    renderPage(http, false, false, 'requests');
    const row = await screen.findByTestId('request-row');
    fireEvent.click(within(row).getByTestId('enable-request-cr-g'));
    fireEvent.click(
      within(await screen.findByTestId('enable-request-cr-g-confirm')).getByTestId(
        'confirm-button',
      ),
    );
    await waitFor(() => expect(listed).toBe(2));
    expect(screen.queryByTestId('grant-gate-drawer')).toBeNull();
  });

  it('a cancelled request says why; one whose instance the platform deleted shows its id', async () => {
    const http = scriptedHttp({
      list_connection_requests: () => ({
        items: [
          gateRequest({
            status: 'cancelled',
            cancelReason: 'gate_unavailable',
            cancelledAt: '2026-09-02T00:00:00.000Z',
            gateInstance: { gateId: 'stock', displayName: null },
          }),
          requestRow({
            id: 'cr-w',
            status: 'cancelled',
            cancelReason: 'withdrawn',
            cancelledAt: '2026-09-02T00:00:00.000Z',
          }),
          // Cancelled before governance 0047: no reason on file, none shown.
          requestRow({ id: 'cr-old', status: 'cancelled' }),
        ],
      }),
    });
    renderPage(http, false, false, 'requests');
    await screen.findByTestId('requests-empty');
    fireEvent.click(screen.getByRole('tab', { name: '全部' }));
    const rows = await screen.findAllByTestId('request-row');
    expect(rows).toHaveLength(3);
    const [deleted, withdrawn, old] = rows as [HTMLElement, HTMLElement, HTMLElement];
    expect(within(deleted).getByTestId('request-gate-instance').textContent).toBe(
      '启用平台实例 stock（平台已删除这个实例）',
    );
    expect(within(deleted).getByTestId('request-cancel-reason').textContent).toBe(
      '平台停用或删除了这个门实例，或不再向工作区开放它，申请已自动取消',
    );
    expect(within(withdrawn).getByTestId('request-cancel-reason').textContent).toBe('申请人撤回');
    expect(within(old).queryByTestId('request-cancel-reason')).toBeNull();
  });

  it('a link to it from elsewhere opens no 完成连接 drawer', async () => {
    window.history.replaceState(null, '', '#/govern/systems?complete=cr-g');
    const http = scriptedHttp({
      list_connection_requests: () => ({ items: [gateRequest()] }),
    });
    renderPage(http);
    await screen.findByTestId('request-row');
    await waitFor(() => expect(window.location.hash).toBe('#/govern/systems?tab=requests'));
    expect(screen.queryByTestId('complete-connection-drawer')).toBeNull();
    expect(screen.queryByTestId('linked-request-note')).toBeNull();
  });
});
