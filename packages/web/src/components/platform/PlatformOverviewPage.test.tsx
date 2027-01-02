// @vitest-environment jsdom
import type {
  PlatformLlmUsageDailyWire,
  PlatformOverviewWire,
  PlatformStatusWire,
  PlatformWorkspaceWire,
} from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { tipOf } from '../kit/info-tip.test-helpers.js';
import { PlatformOverviewPage } from './PlatformOverviewPage.js';
import { availablePlatformUpdate, platformUpdates } from './test-fixtures.js';

afterEach(cleanup);

/** S8 W2 U3a: every scripted client here answers `platform_status` with a healthy, zero-cost
 *  default unless a test overrides it — the page now reads it unconditionally for O1's "费用"
 *  card. Tests that care about the cost figure itself override the handler explicitly. */
function defaultStatus(): PlatformStatusWire {
  return {
    health: [],
    backup: {
      status: 'unknown',
      lastSuccessAt: null,
      stale: null,
      maxAgeHours: 26,
      detail: 'no backup marker',
    },
    llmUsage30d: {
      windowDays: 30,
      totalCostUsd: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      callCount: 0,
    },
    recentAudit: [],
    attachmentProcessing: null,
    checkedAt: '2026-09-10T00:00:00.000Z',
  };
}

/** CB8-2: the 费用趋势 card reads `platform_llm_usage_daily` on its own; every scripted client
 *  answers it with an empty 30-day window unless a test overrides it. */
function emptyPlatformUsage(): PlatformLlmUsageDailyWire {
  return {
    from: '2026-11-12',
    to: '2026-12-11',
    checkedAt: '2026-12-11T09:00:00.000Z',
    groupBy: null,
    groups: [],
    days: [],
  };
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  const merged: Record<string, (params: unknown) => unknown | Promise<unknown>> = {
    platform_status: () => defaultStatus(),
    platform_llm_usage_daily: () => emptyPlatformUsage(),
    list_gate_instances: () => ({ items: [] }),
    list_connectors: () => ({ items: [] }),
    ...handlers,
  };
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = merged[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function renderPage(http: CapabilityCaller) {
  return render(
    <PermissionsProvider>
      <PlatformOverviewPage http={http} />
    </PermissionsProvider>,
  );
}

/** One status of the 服务健康 strip: its count, its name and the services it names. */
function healthCell(status: 'ok' | 'degraded' | 'down' | 'unknown'): string | undefined {
  return (
    screen
      .getByTestId('platform-health-strip')
      .querySelector(`[data-status="${status}"]`)
      ?.textContent?.trim() ?? undefined
  );
}

function overview(overrides: Partial<PlatformOverviewWire> = {}): PlatformOverviewWire {
  return {
    version: { kernel: '0.6.0', migrationsApplied: 20, latestMigration: '0020_...' },
    counts: {
      users: 3,
      activeUsers: 3,
      pendingActivationUsers: 0,
      workspaces: 1,
      activeWorkspaces: 1,
      gatekeepers: 2,
      modelsAvailable: 5,
      modelsConfigured: 5,
      pendingActionRequests: 0,
      runningTasks: 0,
    },
    graphFreshness: { staleThresholdMs: 7_200_000, staleSourceCount: 0, affectedWorkspaceCount: 0 },
    // Legacy 909: `platform_overview` answers for the kernel and its database only; llm-proxy's
    // row is the probe the page's `platform_status` read returns.
    health: [
      { service: 'kernel', status: 'ok' },
      { service: 'postgres', status: 'ok' },
    ],
    providerHealthFile: 'ok',
    modelsCatalog: 'ok',
    modelProviders: [],
    checklist: [
      { key: 'providers', done: true, detail: 'anthropic configured' },
      { key: 'defaultWorkspace', done: true, detail: 'Acme' },
      { key: 'integrations', done: false, detail: 'no gatekeeper enabled yet' },
      { key: 'users', done: true, detail: '3 users' },
      { key: 'runtime', done: true, detail: 'pi 0.6.0' },
    ],
    recentAudit: [
      {
        id: 'audit-1',
        action: 'create_user',
        actorUserId: 'u-admin',
        actorLogin: 'admin',
        resourceType: 'user',
        resourceId: 'u-2',
        payload: {},
        createdAt: '2026-09-10T00:00:00.000Z',
        actingThrough: null,
        actingSessionId: null,
      },
    ],
    ...overrides,
  };
}

/** S8 W3 F1 (leftover 85): `defaultWorkspace`'s checklist meta line is now recomputed client-side
 *  from the `isDefault` row of `list_workspaces` (bilingual) rather than echoing the kernel's raw
 *  `detail` string — see `checklistDetail`'s own doc comment in the page. Matches `overview()`'s
 *  default `defaultWorkspace: { detail: 'Acme' }` fixture below. */
function defaultWorkspaceRow(
  overrides: Partial<PlatformWorkspaceWire> = {},
): PlatformWorkspaceWire {
  return {
    id: 'ws-1',
    name: 'Acme',
    status: 'active',
    entryModel: null,
    allowedModels: [],
    ontologyEnforcement: 'reject',
    purpose: 'standard',
    expiresAt: null,
    disabledAt: null,
    purgeable: false,
    isDefault: true,
    memberCount: 3,
    owners: [{ userId: 'u-1', login: 'alice', displayName: 'Alice', principalId: 'p-1' }],
    createdAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('PlatformOverviewPage', () => {
  it('renders version, the checklist with links, count tiles, health chips, and recent audit', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      platform_status: () => ({
        ...defaultStatus(),
        health: [
          { service: 'kernel', status: 'ok' },
          { service: 'llm-proxy', status: 'degraded', detail: 'HTTP 503' },
        ],
      }),
    });
    renderPage(http);

    const checklist = await screen.findByTestId('platform-checklist');
    // S8 W1-A10 (audit S14): the checklist's meta line is computed client-side from `counts` now
    // (never the kernel's own English `detail` prose, which carried "(s)" plurals and, for
    // `runtime`, an internal design-doc section number). S8 W3 F1: `defaultWorkspace` now also
    // reads client-side, from `list_workspaces`'s `isDefault` row (`defaultWorkspaceRow` above)
    // instead of the kernel's own `detail` — see `checklistDetail`'s doc comment.
    expect(checklist.textContent).toContain('5 个可用模型');
    expect(checklist.textContent).toContain('Acme');
    // S8 W4-C (ui-audit O2 "过期文案"): `providers` now links to 模型与供应商 like every other
    // checklist item, since S7-A let the console write a provider's own key — the "当前经主机配置"
    // fallback text is gone.
    const providersRow = within(checklist).getByText('模型供应商').closest('li');
    expect(providersRow).not.toBeNull();
    expect(
      within(providersRow as HTMLElement)
        .getByRole('link', { name: '前往' })
        .getAttribute('href'),
    ).toBe('#/platform/models');

    expect(screen.getByTestId('platform-count-users-value').textContent).toBe('3');
    expect(screen.getByTestId('platform-count-models-value').textContent).toBe('5');
    expect(screen.getByTestId('platform-version-kernel-value').textContent).toBe('0.6.0');
    expect(screen.getByTestId('platform-version-migrations').textContent).toContain('最新 0020_');

    // Batch 10b: one strip; a status that is not 健康 names its services.
    expect(healthCell('ok')).toBe('2健康');
    expect(healthCell('degraded')).toBe('1部分可用llm-proxy');
    expect(healthCell('down')).toBe('0不可用');
    expect(healthCell('unknown')).toBeUndefined();
    expect(screen.getByTestId('platform-health').textContent).toContain('3 个服务');

    const audit = screen.getByTestId('platform-overview-audit');
    // P1-14: a row is named for what happened, never by its interface name.
    expect(audit.textContent).toContain('创建用户');
    expect(audit.textContent).not.toContain('create_user');
    expect(audit.textContent).toContain('admin');
  });

  it('P0-3: with no provider yet, the first step says to add one in the console and links to the new-provider drawer', async () => {
    const base = overview();
    const http = scriptedHttp({
      platform_overview: () => ({
        ...base,
        counts: { ...base.counts, modelsAvailable: 0, modelsConfigured: 0 },
        checklist: base.checklist.map((item) =>
          item.key === 'providers' ? { ...item, done: false } : item,
        ),
      }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
    });
    renderPage(http);
    const checklist = await screen.findByTestId('platform-checklist');
    expect(checklist.textContent).toContain('在控制台添加一个');
    expect(checklist.textContent).not.toContain('主机');
    expect(screen.getByTestId('checklist-add-provider').getAttribute('href')).toBe(
      '#/platform/models?new=provider',
    );
  });

  it('acceptance-537: an unreadable models.json says the file is broken, never 「还没有模型供应商」, and links to the providers page', async () => {
    const base = overview();
    const http = scriptedHttp({
      platform_overview: () => ({
        ...base,
        modelsCatalog: 'unreadable',
        counts: { ...base.counts, modelsAvailable: 0, modelsConfigured: 0 },
        checklist: base.checklist.map((item) =>
          item.key === 'providers' ? { ...item, done: false } : item,
        ),
      }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      platform_status: () => ({
        ...defaultStatus(),
        health: [{ service: 'llm-proxy', status: 'ok', detail: 'HTTP 200' }],
      }),
    });
    renderPage(http);
    const checklist = await screen.findByTestId('platform-checklist');
    expect(checklist.textContent).toContain('模型配置文件读不了');
    expect(checklist.textContent).not.toContain('还没有模型供应商');
    expect(screen.queryByTestId('checklist-add-provider')).toBeNull();
    expect(screen.getByTestId('checklist-fix-models').getAttribute('href')).toBe(
      '#/platform/models',
    );
    expect(screen.getByTestId('platform-count-models').textContent).toContain('—');
    expect(document.body.textContent).toContain('模型配置文件读不了，模型都用不了');
    // Legacy 909: llm-proxy answers its probe; a broken file says nothing about it.
    await waitFor(() => expect(healthCell('ok')).toBe('3健康'));
    expect(document.body.textContent).not.toContain('llm-proxy 服务异常');
  });

  it('P0-2: models configured but no provider tested — the step says so and links to the providers table, the tile qualifies its count, 需要人处理 groups the providers that are not ok by status', async () => {
    const base = overview();
    const http = scriptedHttp({
      platform_overview: () => ({
        ...base,
        counts: { ...base.counts, modelsAvailable: 0, modelsConfigured: 9 },
        modelProviders: [
          {
            id: 'deepseek',
            health: { status: 'key_rejected', testedAt: '2026-10-09T00:00:00.000Z' },
            models: 2,
          },
          {
            id: 'moonshot',
            health: { status: 'key_rejected', testedAt: '2026-10-09T00:00:00.000Z' },
            models: 1,
          },
          { id: 'anthropic', health: { status: 'untested', testedAt: null }, models: 1 },
          { id: 'legacy', health: null, models: 4 },
          { id: 'off', health: { status: 'disabled', testedAt: null }, models: 1 },
        ],
        checklist: base.checklist.map((item) =>
          item.key === 'providers' ? { ...item, done: false } : item,
        ),
      }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
    });
    renderPage(http);
    const checklist = await screen.findByTestId('platform-checklist');
    expect(checklist.textContent).toContain('已配置 9 个模型，但没有一个供应商测试通过');
    expect(screen.getByTestId('checklist-test-provider').getAttribute('href')).toBe(
      '#/platform/models',
    );
    expect(screen.queryByTestId('checklist-add-provider')).toBeNull();
    expect(screen.getByTestId('platform-count-models').textContent).toContain('0');
    expect(screen.getByTestId('platform-count-models-sub').textContent).toContain('已配置 9 个');
    const links = screen.getAllByTestId('platform-attention-item');
    const items = links.map((item) => item.textContent ?? '');
    // #530 P2: one row per status, naming the providers.
    expect(
      items.some((text) =>
        text.includes('密钥被拒：2 个模型供应商（deepseek、moonshot），共 3 个模型'),
      ),
    ).toBe(true);
    expect(items.some((text) => text.includes('「anthropic」未测试（1 个模型）'))).toBe(true);
    // Review M1: a provider the health file does not name is unknown, and listed.
    expect(items.some((text) => text.includes('「legacy」状态未知（4 个模型）'))).toBe(true);
    // #530 P2: a disabled provider is an administrator's choice, not a to-do.
    expect(items.some((text) => text.includes('off'))).toBe(false);
    // A single provider links straight to its drawer.
    const anthropic = links.find((item) => item.textContent?.includes('anthropic'));
    const href =
      anthropic?.getAttribute('href') ?? anthropic?.querySelector('a')?.getAttribute('href');
    expect(href).toBe('#/platform/models?provider=anthropic');
  });

  // Review M1 / #530 必修 1: no readable provider-health.json — nothing reads as available.
  for (const [file, cause] of [
    ['missing', '没写出状态文件'],
    ['invalid', '状态文件写坏了或读不了'],
  ] as const) {
    it(`M1: an unreadable provider health file (${file}) — the tile says 状态未知, the step is not done, 需要人处理 says so once`, async () => {
      const base = overview();
      const http = scriptedHttp({
        platform_overview: () => ({
          ...base,
          counts: { ...base.counts, modelsAvailable: 0, modelsConfigured: 14 },
          providerHealthFile: file,
          modelProviders: [
            { id: 'deepseek', health: null, models: 10 },
            { id: 'anthropic', health: null, models: 4 },
          ],
          checklist: base.checklist.map((item) =>
            item.key === 'providers' ? { ...item, done: false } : item,
          ),
        }),
        list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      });
      renderPage(http);
      const checklist = await screen.findByTestId('platform-checklist');
      expect(checklist.textContent).toContain('已配置 14 个模型，但没读到供应商状态');
      // #530 audit P2: a malformed file is not "not written".
      expect(checklist.textContent).toContain(cause);
      expect(screen.getByTestId('checklist-test-provider')).toBeTruthy();
      expect(screen.getByTestId('platform-count-models-value').textContent).toBe('—');
      expect(screen.getByTestId('platform-count-models-sub').textContent).toBe(
        '已配置 14 个，状态未知',
      );
      const items = screen
        .getAllByTestId('platform-attention-item')
        .map((item) => item.textContent ?? '');
      expect(items.filter((text) => text.includes('读不到模型供应商状态'))).toHaveLength(1);
      expect(items.some((text) => text.includes('llm-proxy'))).toBe(false);
      expect(items.some((text) => text.includes('deepseek'))).toBe(false);
    });
  }

  it('P0-4: a discovered, never-enabled gate instance is listed under 需要人处理 with a link to it', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview({ health: [] }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      list_gate_instances: (params) => {
        expect(params).toEqual({});
        return {
          items: [
            { gateId: 'gate-mcp-1', displayName: 'Fixture MCP', status: 'discovered' },
            {
              gateId: 'gate-ok',
              displayName: 'Quiet gate',
              status: 'enabled',
              pendingManifest: null,
            },
          ],
        };
      },
    });
    renderPage(http);
    const list = await screen.findByTestId('platform-attention-items');
    expect(list.textContent).toContain('Fixture MCP');
    expect(list.textContent).not.toContain('Quiet gate');
    expect(Array.from(list.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toContain(
      '#/platform/integrations/gate-mcp-1',
    );
  });

  it('legacy 153 ⑥: an offline (lost) gate instance is listed under 需要人处理 with a link to it', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview({ health: [] }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      list_gate_instances: () => ({
        items: [
          {
            gateId: 'gate-lost',
            displayName: 'Docker prod',
            status: 'lost',
            pendingManifest: null,
          },
        ],
      }),
    });
    renderPage(http);
    const list = await screen.findByTestId('platform-attention-items');
    expect(list.textContent).toContain('门实例「Docker prod」离线，先恢复它的门进程');
    expect(Array.from(list.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toContain(
      '#/platform/integrations/gate-lost',
    );
  });

  it('self-service visibility: an enabled instance of a connector that is not a platform preset is listed under 需要人处理', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview({ health: [] }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      list_gate_instances: () => ({
        items: [
          {
            gateId: 'gate-hidden',
            displayName: 'Docker prod',
            connector: 'docker',
            status: 'enabled',
            pendingManifest: null,
          },
          {
            gateId: 'gate-seen',
            displayName: 'Stock',
            connector: 'openapi',
            status: 'enabled',
            pendingManifest: null,
          },
        ],
      }),
      list_connectors: () => ({
        items: [
          { name: 'docker', mode: 'self_serve' },
          { name: 'openapi', mode: 'platform_preset' },
        ],
      }),
    });
    renderPage(http);
    const list = await screen.findByTestId('platform-attention-items');
    await waitFor(() =>
      expect(list.textContent).toContain('门实例「Docker prod」已启用，但工作区看不到它'),
    );
    expect(list.textContent).not.toContain('「Stock」');
    expect(Array.from(list.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toContain(
      '#/platform/integrations/gate-hidden',
    );
  });

  it('UX acceptance of #567 P2: an instance some workspace already enabled is not called invisible — only the other workspaces cannot see it', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview({ health: [] }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      list_gate_instances: () => ({
        items: [
          {
            gateId: 'gate-used',
            displayName: 'Docker prod',
            connector: 'docker',
            status: 'enabled',
            enabledWorkspaceCount: 2,
            pendingManifest: null,
          },
        ],
      }),
      list_connectors: () => ({ items: [{ name: 'docker', mode: 'self_serve' }] }),
    });
    renderPage(http);
    const list = await screen.findByTestId('platform-attention-items');
    await waitFor(() =>
      expect(list.textContent).toContain(
        '门实例「Docker prod」已在 2 个工作区启用；其他工作区看不到它，也启用不了',
      ),
    );
    expect(list.textContent).not.toContain('已启用，但工作区看不到它');
  });

  // UX acceptance of #538: a gate already running a manifest the platform has not adopted refuses
  // calls; the overview says so (from `refusedOperations`) and links to where it is adopted.
  it('lists a gate whose new manifest waits to be adopted, saying when calls are already refused', async () => {
    const pending = (refusedOperations: string[]) => ({
      digest: 'd'.repeat(64),
      announcedAt: '2026-10-10T04:00:00.000Z',
      operationCount: 1,
      added: [],
      removed: [],
      changed: [],
      refusedOperations,
    });
    const http = scriptedHttp({
      platform_overview: () => overview({ health: [] }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      list_gate_instances: () => ({
        items: [
          {
            gateId: 'gate-stock',
            displayName: 'Stock',
            status: 'enabled',
            pendingManifest: pending(['stock.get']),
          },
          {
            gateId: 'gate-docs',
            displayName: 'Docs',
            status: 'enabled',
            pendingManifest: pending([]),
          },
        ],
      }),
    });
    renderPage(http);
    const list = await screen.findByTestId('platform-attention-items');
    const items = Array.from(list.querySelectorAll('[data-testid="platform-attention-item"]')).map(
      (item) => item.textContent ?? '',
    );
    expect(items).toContainEqual(expect.stringContaining('门「Stock」公布了新清单，待采用'));
    expect(items.find((text) => text.includes('Stock'))).toContain('对它的调用正被拒绝');
    expect(items.find((text) => text.includes('Docs'))).not.toContain('拒绝');
    expect(Array.from(list.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toContain(
      '#/platform/integrations/gate-stock',
    );
  });

  // Legacy 223: after adoption the gate still refuses calls from workspaces that have not aligned;
  // only the platform sees all of them, so the overview lists the gate with how many.
  it('lists a gate some workspaces have not aligned with yet, with how many', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview({ health: [] }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      list_gate_instances: () => ({
        items: [
          {
            gateId: 'gate-stock',
            displayName: 'Stock',
            status: 'enabled',
            pendingManifest: null,
            awaitingWorkspaces: [{ id: 'ws-a', name: 'Alpha', operations: ['stock.get'] }],
            awaitingWorkspaceCount: 2,
          },
          {
            gateId: 'gate-docs',
            displayName: 'Docs',
            status: 'enabled',
            pendingManifest: null,
            awaitingWorkspaces: [],
            awaitingWorkspaceCount: 0,
          },
        ],
      }),
    });
    renderPage(http);
    const list = await screen.findByTestId('platform-attention-items');
    const items = Array.from(list.querySelectorAll('[data-testid="platform-attention-item"]')).map(
      (item) => item.textContent ?? '',
    );
    expect(items).toContainEqual(
      expect.stringContaining(
        '门「Stock」：2 个工作区还没按生效的清单对齐，门正拒绝它们的部分调用',
      ),
    );
    expect(items.some((text) => text.includes('Docs'))).toBe(false);
    expect(Array.from(list.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toContain(
      '#/platform/integrations/gate-stock',
    );
  });

  // Legacy 1153: after the upgrade a Docker gate changes nothing until an administrator says what it
  // may change — said here, where an administrator looks first.
  it('lists a gate that refuses every change until its compose projects are set', async () => {
    const gate = (gateId: string, displayName: string, over: Record<string, unknown>) => ({
      gateId,
      displayName,
      status: 'enabled',
      enabledWorkspaceCount: 1,
      changeScope: { kind: 'compose_project', platform: 'plat', available: ['app'], allowed: null },
      ...over,
    });
    const http = scriptedHttp({
      platform_overview: () => overview({ health: [] }),
      list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      list_gate_instances: () => ({
        items: [
          gate('gate-docker', 'Docker', {}),
          gate('gate-lost', 'Unsure', {
            changeScope: {
              kind: 'compose_project',
              platform: null,
              available: [],
              allowed: ['app'],
            },
          }),
          gate('gate-silent', 'Mute', {
            changeScope: { kind: 'compose_project', platform: null, available: [], allowed: [] },
            logScope: { announced: { kind: 'compose_service', available: null }, allowed: null },
          }),
          gate('gate-none', 'Settled', {
            changeScope: { kind: 'compose_project', platform: 'plat', available: [], allowed: [] },
          }),
          gate('gate-off', 'Unused', { status: 'disabled', enabledWorkspaceCount: 0 }),
          gate('gate-plain', 'Docs', { changeScope: null }),
        ],
      }),
    });
    renderPage(http);
    const list = await screen.findByTestId('platform-attention-items');
    const items = Array.from(list.querySelectorAll('[data-testid="platform-attention-item"]')).map(
      (item) => item.textContent ?? '',
    );
    expect(items).toContainEqual(
      expect.stringContaining('门「Docker」还没设可以改动哪些 compose 项目，正拒绝一切改动'),
    );
    expect(items).toContainEqual(
      expect.stringContaining('门「Unsure」认不出平台自己的 compose 项目，正拒绝一切改动'),
    );
    // Legacy 1164: such a gate reads no log either, if it is one that keeps to a log list.
    expect(items).toContainEqual(
      expect.stringContaining('门「Mute」认不出平台自己的 compose 项目，正拒绝一切改动和日志读取'),
    );
    expect(items.some((text) => /Settled|Unused|Docs/.test(text))).toBe(false);
    expect(Array.from(list.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toContain(
      '#/platform/integrations/gate-docker',
    );
  });

  it('renders an unattributed-actor recent-audit row (遗留 54) with a clear label, never blank or "null"', async () => {
    const http = scriptedHttp({
      platform_overview: () =>
        overview({
          recentAudit: [
            {
              id: 'audit-unattributed',
              action: 'platform.workspace_purged',
              actorUserId: null,
              actorLogin: null,
              resourceType: 'workspace',
              resourceId: 'ws-1',
              payload: { attributedActor: false },
              createdAt: '2026-09-10T00:00:00.000Z',
              actingThrough: null,
              actingSessionId: null,
            },
          ],
        }),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);

    const audit = await screen.findByTestId('platform-overview-audit');
    expect(audit.textContent).toContain('能登录主机的人（未署名）');
    expect(audit.textContent).not.toContain('null');
  });

  it('legacy 628: a refused recent change says 被拦下 with its code; a successful one does not', async () => {
    const base = overview().recentAudit[0];
    if (!base) throw new Error('fixture has a recent audit row');
    const http = scriptedHttp({
      platform_overview: () =>
        overview({
          recentAudit: [
            base,
            {
              ...base,
              id: 'audit-refused',
              action: 'set_user_status',
              payload: { outcome: 'refused', refusal: { code: 'admin_agent_only', status: 403 } },
            },
            { ...base, id: 'audit-refused-nocode', payload: { outcome: 'refused' } },
          ],
        }),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);

    await screen.findByTestId('platform-overview-audit');
    const [ok, refused, noCode] = screen.getAllByTestId('platform-overview-audit-row');
    if (!ok || !refused || !noCode) throw new Error('three rows');
    expect(within(ok).queryByTestId('audit-refused')).toBeNull();
    const chip = within(refused).getByTestId('audit-refused');
    expect(chip.textContent).toBe('被拦下');
    // No payload details on this card: its explanation points to the full audit page.
    expect(tipOf(chip)).toContain('查看全部');
    expect(within(refused).getByTestId('audit-refused-code').textContent).toBe('admin_agent_only');
    expect(within(noCode).getByTestId('audit-refused')).toBeTruthy();
    expect(within(noCode).queryByTestId('audit-refused-code')).toBeNull();
  });

  it('batch 10b: a recent change names what it was made to when its record carries a name', async () => {
    const base = overview().recentAudit[0];
    if (!base) throw new Error('fixture has a recent audit row');
    const http = scriptedHttp({
      platform_overview: () =>
        overview({
          recentAudit: [
            {
              ...base,
              id: 'a-1',
              action: 'create_user',
              payload: { params: { login: 'night-shift', displayName: '运维值班' } },
            },
            { ...base, id: 'a-2', action: 'cli.password_set', payload: { login: 'bob' } },
            {
              ...base,
              id: 'a-4',
              action: 'platform.llm_provider_updated',
              payload: { providerId: 'example' },
            },
            { ...base, id: 'a-3', action: 'set_user_status', payload: { params: { userId: 'u' } } },
          ],
        }),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);

    await screen.findByTestId('platform-overview-audit');
    const names = screen
      .getAllByTestId('platform-overview-audit-row')
      .map((row) => within(row).queryByTestId('platform-change-name')?.textContent ?? null);
    expect(names).toEqual(['「运维值班」', '「bob」', '「example」', null]);
  });

  it('legacy 731: a recent change that changed nothing says 未改变; a changed or refused one does not', async () => {
    const base = overview().recentAudit[0];
    if (!base) throw new Error('fixture has a recent audit row');
    const http = scriptedHttp({
      platform_overview: () =>
        overview({
          recentAudit: [
            base,
            {
              ...base,
              id: 'audit-unchanged',
              action: 'set_user_status',
              payload: { unchanged: true },
            },
            {
              ...base,
              id: 'audit-refused-unchanged',
              payload: { outcome: 'refused', unchanged: true },
            },
          ],
        }),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);

    await screen.findByTestId('platform-overview-audit');
    const [changed, unchanged, refused] = screen.getAllByTestId('platform-overview-audit-row');
    if (!changed || !unchanged || !refused) throw new Error('three rows');
    expect(within(changed).queryByTestId('audit-unchanged')).toBeNull();
    expect(within(unchanged).getByTestId('audit-unchanged').textContent).toBe('未改变');
    expect(within(refused).queryByTestId('audit-unchanged')).toBeNull();
    expect(within(refused).getByTestId('audit-refused')).toBeTruthy();
  });

  it('shows BindApiKeyForm only when there are pending-activation users, and reloads on success', async () => {
    let calls = 0;
    const http = scriptedHttp({
      platform_overview: () => {
        calls += 1;
        return overview({
          counts: { ...overview().counts, pendingActivationUsers: calls === 1 ? 1 : 0 },
        });
      },
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);

    await screen.findByText(/绑定已有/);

    // The form itself posts to /api/auth/bind-api-key (a REST route, not a capability) — stub
    // the global `fetch` (`BindApiKeyForm`'s own `fetchImpl` default) so `onBound` fires and we
    // can assert the overview capability is re-fetched.
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, result: { user: {}, memberships: [] } }), {
          status: 200,
        }),
    );
    vi.stubGlobal('fetch', fetchImpl);
    try {
      fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'sk-test' } });
      fireEvent.click(screen.getByRole('button', { name: '绑定' }));
      await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
      // The second `platform_overview` read has `pendingActivationUsers: 0` — the form is gone.
      await waitFor(() => expect(screen.queryByText(/绑定已有/)).toBeNull());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows an error banner with retry on failure', async () => {
    const http = scriptedHttp({
      platform_overview: () => Promise.reject(new HttpError('network', 'boom')),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-overview-error');
  });

  it('A1 / A6: the 验收残留', async () => {
    const base = {
      entryModel: null,
      allowedModels: [],
      ontologyEnforcement: 'reject',
      purpose: 'standard',
      expiresAt: null,
      disabledAt: null,
      purgeable: false,
      isDefault: false,
      memberCount: 0,
      owners: [],
      createdAt: '2026-09-01T00:00:00.000Z',
    };
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: (params) => {
        // The banner needs the unfiltered read — disabled ∪ expired is not one kernel filter.
        expect(params).toEqual({});
        return {
          items: [
            { ...base, id: 'ws-1', name: 'prod', status: 'active', isDefault: true },
            { ...base, id: 'ws-2', name: 'old', status: 'disabled', purgeable: true },
            {
              ...base,
              id: 'ws-3',
              name: 'accept-s3',
              status: 'active',
              purpose: 'ephemeral',
              expiresAt: '2020-01-01T00:00:00.000Z',
              purgeable: true,
            },
            {
              ...base,
              id: 'ws-4',
              name: 'demo-live',
              status: 'active',
              purpose: 'ephemeral',
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
          ],
        };
      },
    });
    renderPage(http);
    const line = (await screen.findByText(/验收残留 2 个工作区待清除/)).closest('li');
    expect(line?.dataset.testid).toBe('platform-attention-item');
    expect(line?.querySelector('a')?.getAttribute('href')).toBe('#/platform/workspaces?residue=1');
  });

  it('no line without residue, and a failed list_workspaces read never blocks the page', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => Promise.reject(new HttpError('network', 'boom')),
    });
    renderPage(http);
    await screen.findByTestId('platform-checklist');
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'list_workspaces')).toBe(true),
    );
    expect(screen.queryByText(/验收残留 \d+ 个工作区/)).toBeNull();
    expect(screen.queryByTestId('platform-overview-error')).toBeNull();
  });
});

describe('PlatformOverviewPage O1 control tower (S8 W2 U3a)', () => {
  it('需要人处理: lists a degraded/down health entry and pending-activation users, each linking to its page', async () => {
    const http = scriptedHttp({
      platform_overview: () =>
        overview({
          counts: { ...overview().counts, pendingActivationUsers: 2 },
          health: [
            { service: 'kernel', status: 'ok' },
            { service: 'worker-supervisor', status: 'down' },
          ],
        }),
      list_workspaces: () => ({ items: [] }),
      platform_status: () => ({
        ...defaultStatus(),
        health: [{ service: 'llm-proxy', status: 'degraded' }],
      }),
    });
    renderPage(http);
    const list = await screen.findByTestId('platform-attention-items');
    await waitFor(() => expect(screen.getAllByTestId('platform-attention-item')).toHaveLength(3));
    expect(list.textContent).toContain('llm-proxy');
    expect(list.textContent).toContain('worker-supervisor');
    expect(list.textContent).toContain('2 位用户待激活');
    const links = list.querySelectorAll('a');
    expect(Array.from(links).map((a) => a.getAttribute('href'))).toEqual([
      '#/platform/status',
      '#/platform/status',
      '#/platform/users',
    ]);
  });

  it('需要人处理: empty state when every service is healthy and nothing is pending activation', async () => {
    const http = scriptedHttp({
      platform_overview: () =>
        overview({
          counts: { ...overview().counts, pendingActivationUsers: 0 },
          health: [{ service: 'kernel', status: 'ok' }],
        }),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);
    const empty = await screen.findByTestId('platform-attention-empty');
    expect(screen.queryByTestId('platform-attention-item')).toBeNull();
    expect(empty.textContent).toContain('没有需要人工处理的事项');
    // P3-6 V10: one quiet line, never a tinted box or an empty-state card.
    expect(empty.tagName).toBe('P');
    expect(screen.queryByRole('heading', { name: /需要人处理/ })).toBeNull();
  });

  const ATTENTION_READS = [
    ['platform_status', '各项服务的状态'],
    ['list_gate_instances', '门实例'],
    ['list_connectors', '接入包'],
    ['list_workspaces', '工作区'],
  ] as const;
  for (const [read, name] of ATTENTION_READS) {
    it(`需要人处理: while ${read} is on its way or has failed, never 「没有」; 重试 reads it again and takes the focus`, async () => {
      let answer: (value: unknown) => void = () => undefined;
      let fail: (error: unknown) => void = () => undefined;
      const good = { platform_status: defaultStatus(), list_workspaces: { items: [] } } as Record<
        string,
        unknown
      >;
      const http = scriptedHttp({
        platform_overview: () => overview(),
        list_workspaces: () => ({ items: [] }),
        [read]: () =>
          new Promise((resolve, reject) => {
            answer = resolve;
            fail = reject;
          }),
      });
      renderPage(http);
      await screen.findByTestId('platform-attention-loading');
      expect(screen.queryByTestId('platform-attention-empty')).toBeNull();

      await act(async () => fail(new HttpError('network', 'boom')));
      const unread = await screen.findByTestId('platform-attention-unread');
      expect(unread.textContent).toContain(`没读到：${name}。还不能说有没有要处理的事。`);
      expect(screen.queryByTestId('platform-attention-empty')).toBeNull();

      const reads = http.calls.filter((call) => call.name === read).length;
      fireEvent.click(within(unread).getByRole('button', { name: '重试' }));
      await waitFor(() =>
        expect(http.calls.filter((call) => call.name === read)).toHaveLength(reads + 1),
      );
      // Still there, busy, until the answer is in.
      expect(screen.getByTestId('platform-attention-unread').textContent).toContain(name);
      await act(async () => answer(good[read] ?? { items: [] }));
      await screen.findByTestId('platform-attention-empty');
      expect(screen.queryByTestId('platform-attention-unread')).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('platform-attention'));
    });
  }

  it('需要人处理: with items listed and a part not read, says the list may be incomplete', async () => {
    renderPage(
      scriptedHttp({
        platform_overview: () =>
          overview({ counts: { ...overview().counts, pendingActivationUsers: 2 } }),
        list_workspaces: () => Promise.reject(new HttpError('network', 'boom')),
        list_gate_instances: () => Promise.reject(new HttpError('network', 'boom')),
      }),
    );
    await screen.findByTestId('platform-attention-items');
    expect((await screen.findByTestId('platform-attention-unread')).textContent).toContain(
      '没读到：门实例、工作区。上面的清单可能不全。',
    );
  });

  it('需要人处理: a refresh that fails takes 「没有」 back', async () => {
    let broken = false;
    renderPage(
      scriptedHttp({
        platform_overview: () => overview(),
        list_workspaces: () => ({ items: [] }),
        list_gate_instances: () =>
          broken ? Promise.reject(new HttpError('network', 'boom')) : { items: [] },
      }),
    );
    await screen.findByTestId('platform-attention-empty');
    broken = true;
    fireEvent.click(screen.getByTestId('platform-overview-refresh'));
    await screen.findByTestId('platform-attention-unread');
    expect(screen.queryByTestId('platform-attention-empty')).toBeNull();
  });

  it('需要人处理: a gate that is unavailable or degraded is listed, one already listed as offline is not listed twice', async () => {
    const gate = (gateId: string, displayName: string, status = 'enabled') => ({
      gateId,
      displayName,
      status,
      pendingManifest: null,
    });
    renderPage(
      scriptedHttp({
        platform_overview: () => overview(),
        list_workspaces: () => ({ items: [] }),
        platform_status: () => ({
          ...defaultStatus(),
          health: [
            { service: 'gate:Monitor', status: 'down' },
            { service: 'gate:Tickets', status: 'degraded' },
            { service: 'gate:Docker prod', status: 'down' },
            { service: 'gate:Twin', status: 'down' },
            { service: 'gate:Twin', status: 'down' },
            { service: 'gate:Fine', status: 'ok' },
          ],
        }),
        list_gate_instances: () => ({
          items: [
            gate('g-1', 'Monitor'),
            gate('g-2', 'Tickets'),
            gate('g-3', 'Docker prod', 'lost'),
            gate('g-4', 'Twin'),
            gate('g-5', 'Twin'),
            gate('g-6', 'Fine'),
          ],
        }),
      }),
    );
    await screen.findByText('门实例「Monitor」不可用');
    const rows = screen
      .getAllByTestId('platform-attention-item')
      .map((row) => [row.querySelector('span')?.textContent, row.querySelector('a')?.hash]);
    expect(rows).toEqual([
      ['门实例「Docker prod」离线，先恢复它的门进程', '#/platform/integrations/g-3'],
      ['门实例「Monitor」不可用', '#/platform/integrations/g-1'],
      ['门实例「Tickets」部分可用', '#/platform/integrations/g-2'],
      ['门实例「Twin」不可用', '#/platform/status'],
      ['门实例「Twin」不可用', '#/platform/status'],
    ]);
    // The strip names three and counts the rest.
    expect(healthCell('down')).toBe('4不可用门 Monitor、门 Docker prod、门 Twin 等 4 个');
  });

  it('最近平台改动 says whether an account or a workspace was turned off or on', async () => {
    const [base] = overview().recentAudit;
    const row = (id: string, action: string, status: string) => ({
      ...base,
      id,
      action,
      payload: { params: { status } },
    });
    renderPage(
      scriptedHttp({
        platform_overview: () =>
          overview({
            recentAudit: [
              row('1', 'set_user_status', 'disabled'),
              row('2', 'set_user_status', 'active'),
              row('3', 'set_workspace_status', 'disabled'),
              row('4', 'set_workspace_status', 'active'),
              { ...row('5', 'set_user_status', ''), payload: {} },
            ] as PlatformOverviewWire['recentAudit'],
          }),
        list_workspaces: () => ({ items: [] }),
      }),
    );
    const list = await screen.findByTestId('platform-overview-audit');
    expect(
      Array.from(list.querySelectorAll('li')).map((li) => li.textContent?.split('admin')[0]),
    ).toEqual(['停用用户', '启用用户', '停用工作区', '启用工作区', '停用或启用用户']);
  });

  it('batch 10b: four tiles in the design’s order, the lists behind users and workspaces one click away; models and gates sit with the version', async () => {
    renderPage(
      scriptedHttp({
        platform_overview: () => overview(),
        list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      }),
    );
    const counts = await screen.findByTestId('platform-counts');
    await screen.findByText('不含验收残留');
    const tiles = Array.from(counts.children) as HTMLElement[];
    expect(
      tiles.map((tile) => [
        tile.dataset.testid,
        tile.querySelector('.dp-tile-label')?.textContent,
        tile.querySelector('.dp-tile-value')?.textContent,
        tile.getAttribute('href'),
      ]),
    ).toEqual([
      ['platform-count-pending-action-requests', '待审批', '0', null],
      ['platform-count-running-tasks', '运行中的任务', '0', null],
      ['platform-count-users', '用户', '3', '#/platform/users'],
      ['platform-count-workspaces', '工作区', '1', '#/platform/workspaces'],
    ]);
    const health = screen.getByTestId('platform-health');
    expect(within(health).getByTestId('platform-count-models').textContent).toBe('可用模型5');
    expect(within(health).getByTestId('platform-count-gatekeepers').textContent).toBe(
      '工作区接入的门2',
    );
  });

  it('开始使用: a ring says how far, the steps left are open, the ones done are folded', async () => {
    renderPage(
      scriptedHttp({
        platform_overview: () => overview(),
        list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
      }),
    );
    const checklist = await screen.findByTestId('platform-checklist');
    expect(checklist.textContent).toContain('4/5');
    expect(screen.getByTestId('platform-checklist-left').textContent).toBe('做完 4 步，还差 1 步');
    expect(screen.getByRole('list', { name: '还没做的步骤' }).textContent).toContain('集成');
    const done = screen.getByTestId('platform-checklist-done') as HTMLDetailsElement;
    expect(done.open).toBe(false);
    expect(within(done).getAllByTestId('platform-checklist-item')).toHaveLength(4);
  });

  it('刷新 reads the page again, the health probe included', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
      list_gate_instances: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-health-strip');
    const reads = (name: string) => http.calls.filter((call) => call.name === name).length;
    const names = [
      'platform_overview',
      'platform_status',
      'list_workspaces',
      'list_gate_instances',
      'list_connectors',
    ];
    const before = names.map(reads);
    fireEvent.click(screen.getByTestId('platform-overview-refresh'));
    await waitFor(() => expect(names.map(reads)).toEqual(before.map((count) => count + 1)));
  });

  it('服务健康 shows no count before the probe answers', async () => {
    renderPage(
      scriptedHttp({
        platform_overview: () => overview(),
        list_workspaces: () => ({ items: [] }),
        platform_status: () => new Promise(() => {}),
      }),
    );
    expect(await screen.findByTestId('platform-health-loading')).toBeTruthy();
    expect(screen.queryByTestId('platform-health-strip')).toBeNull();
    expect(screen.getByTestId('platform-version-kernel')).toBeTruthy();
  });

  it('费用（近 30 天）: renders calls, tokens and cost from platform_status', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
      platform_status: () => ({
        ...defaultStatus(),
        llmUsage30d: {
          windowDays: 30,
          totalCostUsd: 12.5,
          totalInputTokens: 1000,
          totalOutputTokens: 200,
          callCount: 42,
        },
      }),
    });
    renderPage(http);
    const cost = await screen.findByTestId('platform-cost');
    expect(cost.textContent).toContain('42');
    // The split between input and output; the exact token counts are on 运行状态.
    expect(within(cost).getByTestId('platform-token-split').textContent).toContain('输入 83% 1000');
    expect(within(cost).getByTestId('platform-token-split').textContent).toContain('输出 17% 200');
    expect(screen.getByTestId('platform-cost-value').textContent).toBe('$12.50');
  });

  it('费用（近 30 天）: shows "no cost recorded" rather than a fake $0.00 when totalCostUsd is null', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-cost');
    expect(screen.getByTestId('platform-cost-value').textContent).toBe('无费用记录');
  });

  it('费用（近 30 天）: a platform_status failure shows its own error banner without blocking the rest of the page', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
      platform_status: () => Promise.reject(new HttpError('network', 'boom')),
    });
    renderPage(http);
    await screen.findByTestId('platform-cost-error');
    expect(screen.getByTestId('platform-checklist')).toBeTruthy();
  });

  it('C-005 AT4d: the parser and the attachments waiting come from platform_status; a down parser needs attention', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
      platform_status: () => ({
        ...defaultStatus(),
        health: [
          { service: 'kernel', status: 'ok' },
          { service: 'attachment-parser', status: 'down', detail: 'did not answer' },
        ],
        attachmentProcessing: {
          processing: 2,
          oldestCreatedAt: '2026-12-12T10:00:00.000Z',
          observedAt: '2026-12-12T10:03:00.000Z',
        },
      }),
    });
    renderPage(http);

    const processing = await screen.findByTestId('platform-attachment-processing');
    expect(processing.textContent).toContain('2 个附件在等着读');
    expect(processing.textContent).toContain('3 分 00 秒');
    expect(healthCell('down')).toBe('1不可用attachment-parser');
    // Kernel and database are in both reads and counted once.
    expect(healthCell('ok')).toBe('2健康');
    const items = screen.getAllByTestId('platform-attention-item').map((item) => item.textContent);
    expect(items.some((text) => text?.includes('attachment-parser 服务离线'))).toBe(true);
  });

  it('legacy 909: llm-proxy reads as the status probe says — down there is down here, whatever the provider files say', async () => {
    const http = scriptedHttp({
      // Every provider tested ok and every model available: the files alone would call it fine.
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
      platform_status: () => ({
        ...defaultStatus(),
        health: [
          { service: 'kernel', status: 'ok' },
          { service: 'postgres', status: 'ok' },
          { service: 'llm-proxy', status: 'down', detail: 'fetch failed' },
          { service: 'worker-supervisor', status: 'down', detail: 'fetch failed' },
          { service: 'egress-proxy', status: 'unknown' },
        ],
      }),
    });
    renderPage(http);

    // Batch 10b: every service the probe lists is counted, as on 运行状态; kernel and database, in
    // both reads, once.
    await screen.findByTestId('platform-health-strip');
    expect(healthCell('ok')).toBe('2健康');
    expect(healthCell('down')).toBe(`2不可用${['llm-proxy', 'worker-supervisor'].join('、')}`);
    expect(healthCell('unknown')).toBe('1未知egress-proxy');
    const proxyItem = screen
      .getAllByTestId('platform-attention-item')
      .find((item) => item.textContent?.includes('llm-proxy 服务离线'));
    expect(proxyItem).toBeDefined();
    const href =
      proxyItem?.getAttribute('href') ?? proxyItem?.querySelector('a')?.getAttribute('href');
    expect(href).toBe('#/platform/status');
  });

  it('legacy 909: a degraded llm-proxy is listed even while the provider health file is unreadable', async () => {
    const base = overview();
    const http = scriptedHttp({
      platform_overview: () => ({
        ...base,
        counts: { ...base.counts, modelsAvailable: 0, modelsConfigured: 3 },
        providerHealthFile: 'missing',
      }),
      list_workspaces: () => ({ items: [] }),
      platform_status: () => ({
        ...defaultStatus(),
        health: [{ service: 'llm-proxy', status: 'degraded', detail: 'HTTP 503' }],
      }),
    });
    renderPage(http);

    await screen.findByTestId('platform-attention-items');
    await waitFor(() => {
      const items = screen
        .getAllByTestId('platform-attention-item')
        .map((item) => item.textContent ?? '');
      expect(items.some((text) => text.includes('llm-proxy 服务异常'))).toBe(true);
      expect(items.filter((text) => text.includes('读不到模型供应商状态'))).toHaveLength(1);
    });
  });

  it('legacy 909: no llm-proxy while the status read has failed — never one read from the files', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
      platform_status: () => Promise.reject(new HttpError('network', 'boom')),
    });
    renderPage(http);
    await screen.findByTestId('platform-cost-error');
    expect(healthCell('ok')).toBe('2健康');
    expect(screen.getByTestId('platform-health').textContent).not.toContain('llm-proxy');
    expect(screen.getByTestId('platform-health-partial').textContent).toContain('只有内核和数据库');
  });

  it('C-005 AT4d: with no parser configured and nothing looked at yet, the overview adds neither', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('platform-cost');
    expect(screen.getByTestId('platform-health').textContent).not.toContain('attachment-parser');
    expect(screen.queryByTestId('platform-attachment-processing')).toBeNull();
  });

  it('CB8-2 (C-031): 费用趋势 reads platform_llm_usage_daily for 30 days and draws a bar per day', async () => {
    const day = (date: string, costUsd: number, calls: number) => ({
      date,
      calls,
      refusedCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd,
      unpricedCalls: 0,
      memoryCalls: 0,
      memoryCostUsd: 0,
      groups: [],
    });
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
      platform_llm_usage_daily: () => ({
        ...emptyPlatformUsage(),
        from: '2026-12-10',
        days: [day('2026-12-10', 0.5, 2), day('2026-12-11', 1.5, 3)],
      }),
    });
    renderPage(http);
    const chart = await screen.findByTestId('platform-usage-trend-chart');
    expect(chart.querySelectorAll('.dp-bar')).toHaveLength(2);
    expect(screen.getByTestId('platform-usage-trend-figures-cost').textContent).toContain('$2.00');
    expect(http.calls.filter((c) => c.name === 'platform_llm_usage_daily')).toEqual([
      { name: 'platform_llm_usage_daily', params: { days: 30 } },
    ]);
  });

  it('CB8-2 (C-031): a platform_llm_usage_daily failure stays inside 费用趋势; the 30-day cost card still shows', async () => {
    const http = scriptedHttp({
      platform_overview: () => overview(),
      list_workspaces: () => ({ items: [] }),
      platform_llm_usage_daily: () => Promise.reject(new HttpError('network', 'boom')),
    });
    renderPage(http);
    await screen.findByTestId('platform-usage-trend-error');
    expect(screen.getByTestId('platform-cost-value').textContent).toBe('无费用记录');
    expect(screen.queryByTestId('platform-cost-error')).toBeNull();
  });

  it('S8 W4-C: 待审批 / 运行中 render the kernel’s cross-workspace counts', async () => {
    const http = scriptedHttp({
      platform_overview: () =>
        overview({
          counts: { ...overview().counts, pendingActionRequests: 4, runningTasks: 2 },
        }),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);
    expect(
      (await screen.findByTestId('platform-count-pending-action-requests')).textContent,
    ).toContain('4');
    expect(screen.getByTestId('platform-count-running-tasks').textContent).toContain('2');
  });

  it('S8 W4-C: 图谱新鲜度 — nothing stale, and no bar while the workspaces are not known', async () => {
    renderPage(
      scriptedHttp({
        platform_overview: () => overview(),
        list_workspaces: () => Promise.reject(new HttpError('network', 'boom')),
      }),
    );
    expect((await screen.findByTestId('platform-graph-freshness-text')).textContent).toBe(
      '没有陈旧的来源',
    );
    expect(screen.queryByTestId('platform-graph-freshness-meter')).toBeNull();
  });

  it('S8 W4-C: 图谱新鲜度 says how many sources are stale, and the bar how many workspaces they are in', async () => {
    renderPage(
      scriptedHttp({
        platform_overview: () =>
          overview({
            graphFreshness: {
              staleThresholdMs: 7_200_000,
              staleSourceCount: 3,
              affectedWorkspaceCount: 1,
            },
          }),
        list_workspaces: () => ({
          items: ['ws-1', 'ws-2', 'ws-3', 'ws-4'].map((id) => defaultWorkspaceRow({ id })),
        }),
      }),
    );
    expect((await screen.findByTestId('platform-graph-freshness-text')).textContent).toBe(
      '3 个来源陈旧，在 1 个工作区里',
    );
    expect((await screen.findByTestId('platform-graph-freshness-meter')).textContent).toContain(
      '没有陈旧来源的工作区 75% 3 个; 有陈旧来源的工作区 25% 1 个',
    );
  });

  it('ui-audit O3: 工作区 tile excludes residue (disabled/expired-ephemeral), matching the workspaces page default view', async () => {
    const base = {
      entryModel: null,
      allowedModels: [],
      ontologyEnforcement: 'reject' as const,
      purpose: 'standard' as const,
      expiresAt: null,
      disabledAt: null,
      purgeable: false,
      isDefault: false,
      memberCount: 0,
      owners: [],
      createdAt: '2026-09-01T00:00:00.000Z',
    };
    const http = scriptedHttp({
      // Kernel-side counts.workspaces still counts every row (3) — the tile itself must not.
      platform_overview: () => overview({ counts: { ...overview().counts, workspaces: 3 } }),
      list_workspaces: () => ({
        items: [
          { ...base, id: 'ws-1', name: 'prod', status: 'active', isDefault: true },
          { ...base, id: 'ws-2', name: 'old', status: 'disabled' },
          {
            ...base,
            id: 'ws-3',
            name: 'accept-s3',
            status: 'active',
            purpose: 'ephemeral',
            expiresAt: '2020-01-01T00:00:00.000Z',
          },
        ],
      }),
    });
    renderPage(http);
    const tile = await screen.findByTestId('platform-count-workspaces');
    expect(tile.textContent).toContain('1');
    expect(tile.textContent).not.toContain('3');
  });

  it('最近平台改动 caps at 5 rows even when the kernel returns more', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({
      id: `audit-${i}`,
      action: `action_${i}`,
      actorUserId: 'u-admin',
      actorLogin: 'admin',
      resourceType: null,
      resourceId: null,
      payload: {},
      createdAt: '2026-09-10T00:00:00.000Z',
      actingThrough: null,
      actingSessionId: null,
    }));
    const http = scriptedHttp({
      platform_overview: () => overview({ recentAudit: rows }),
      list_workspaces: () => ({ items: [] }),
    });
    renderPage(http);
    const audit = await screen.findByTestId('platform-overview-audit');
    expect(screen.getAllByTestId('platform-overview-audit-row')).toHaveLength(5);
    expect(audit.textContent).toContain('action_0');
    expect(audit.textContent).not.toContain('action_7');
  });

  describe('S10 U1: the update reminder', () => {
    beforeEach(() => window.localStorage.clear());

    it('sits above 需要人处理, and dismissing it leaves the page alone', async () => {
      const http = scriptedHttp({
        platform_overview: () => overview(),
        list_workspaces: () => ({
          items: [
            defaultWorkspaceRow(),
            defaultWorkspaceRow({ id: 'ws-2', name: 'Old', isDefault: false, status: 'disabled' }),
          ],
        }),
        platform_updates: () => platformUpdates({ platformUpdate: availablePlatformUpdate() }),
      });
      renderPage(http);
      const reminder = await screen.findByTestId('update-reminder');
      const residue = await screen.findByText(/验收残留 1 个工作区待清除/);
      expect(
        reminder.compareDocumentPosition(residue) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getByTestId('update-notice-platform-command').textContent).toContain('v0.43.0');
      fireEvent.click(screen.getByTestId('update-notice-platform-dismiss'));
      expect(screen.queryByTestId('update-reminder')).toBeNull();
      expect(screen.getByText(/验收残留 1 个工作区待清除/)).toBeTruthy();
    });

    it('a failed platform_updates read never blocks or errors the overview', async () => {
      const http = scriptedHttp({
        platform_overview: () => overview(),
        list_workspaces: () => ({ items: [defaultWorkspaceRow()] }),
        platform_updates: () => {
          throw new Error('boom');
        },
      });
      renderPage(http);
      await waitFor(() => expect(http.calls.some((c) => c.name === 'platform_updates')).toBe(true));
      expect(await screen.findByText('0.6.0', { exact: false })).toBeTruthy();
      expect(screen.queryByTestId('update-reminder')).toBeNull();
      expect(screen.queryByTestId('platform-overview-error')).toBeNull();
    });
  });
});
