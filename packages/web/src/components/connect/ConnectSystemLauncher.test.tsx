// @vitest-environment jsdom
import type {
  AvailableGateInstanceWire,
  ConnectorWire,
  ExecutionReadinessWire,
  GateInstanceWire,
} from '@nexttime/shared';
import { packagedGateDeployment } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import {
  comboboxOptionTexts,
  openCombobox,
  pickComboboxValue,
} from '../kit/combobox.test-helpers.js';
import { ConnectSystemLauncher, type ConnectSystemLauncherProps } from './ConnectSystemLauncher.js';

/**
 * ConnectSystemLauncher.test.tsx: the three paths of the "接入一个系统" launcher (S6-C, §5.6)
 * over scripted capabilities — hosted (http / mcp) from the platform page, hosted from the
 * workspace page as a non-admin, and packaged (ssh / cli) waiting for the announce — plus B7
 * (no 启用 for an already-enabled instance). Composed forms (`CreateGateInstanceForm`,
 * `OnboardingWizardReview`) keep their own tests; here they are driven only far enough to prove
 * the composition.
 */

afterEach(cleanup);

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  const base: Record<string, (params: unknown) => unknown> = {
    list_gate_instances: () => ({ items: [] }),
    list_available_gate_instances: () => ({ items: [] }),
    list_connectors: () => ({ items: [] }),
    list_principals: () => ({ items: [] }),
    // S8 W2-U1 (audit J2): the launcher's own step 3 → 4 gate reads this to know whether the
    // gate it just enabled already has an active grant.
    list_grants: () => ({ items: [] }),
    list_gatekeepers: () => ({ items: [] }),
    list_operations: () => ({ items: [] }),
    search: () => ({ items: [] }),
    // console redesign P2-b: step 4 (握手验证) now also reads this for "我的智能体现在能用它吗？"
    // on the workspace path — a harmless empty default so tests that don't care about that section
    // don't need to script it themselves; `readiness()` below builds a realistic one to override.
    execution_readiness: () => ({
      principalId: 'p-1',
      ready: false,
      missing: [],
      gates: [],
      workers: [],
    }),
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

function gateInstance(overrides: Partial<GateInstanceWire> = {}): GateInstanceWire {
  return {
    gateId: 'billing',
    connector: 'http',
    displayName: 'Billing API',
    transportKind: 'http',
    target: 'https://billing.internal',
    endpoint: '',
    status: 'discovered',
    trust: 'byo',
    health: 'unknown',
    lastSeenAt: null,
    lastCheckedAt: null,
    operationCount: 0,
    enabledWorkspaceCount: 0,
    operations: [],
    hosted: true,
    definition: {
      transportKind: 'http',
      target: 'https://billing.internal',
      credentialMode: 'shared',
      manifestSource: 'https://billing.internal/openapi.json',
    },
    createdAt: '2026-09-19T00:00:00.000Z',
    updatedAt: '2026-09-19T00:00:00.000Z',
    ...overrides,
  };
}

function announced(overrides: Partial<GateInstanceWire> = {}): GateInstanceWire {
  return gateInstance({
    endpoint: 'http://gate-host:8083/i/billing',
    health: 'ok',
    lastSeenAt: '2026-09-19T00:01:00.000Z',
    operationCount: 2,
    operations: [
      {
        name: 'invoices.list',
        mode: 'observe',
        blastRadius: 'low',
        autoApprovable: true,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      {
        name: 'invoices.void',
        mode: 'execute',
        blastRadius: 'medium',
        autoApprovable: false,
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    ],
    updatedAt: '2026-09-19T00:01:00.000Z',
    ...overrides,
  });
}

function connector(overrides: Partial<ConnectorWire> = {}): ConnectorWire {
  return {
    name: 'http',
    kind: 'http',
    packaged: false,
    mode: 'self_serve',
    disabledOperations: [],
    operationCount: 2,
    instanceCount: 1,
    selfConnectionCount: 0,
    suspendedSelfConnectionCount: 0,
    updatedAt: null,
    ...overrides,
  };
}

function availableRow(
  overrides: Partial<AvailableGateInstanceWire> = {},
): AvailableGateInstanceWire {
  return {
    gateId: 'docker-prod',
    connector: 'docker',
    displayName: 'Docker prod',
    transportKind: 'mcp',
    target: 'docker://prod',
    status: 'enabled',
    trust: 'byo',
    health: 'ok',
    operationCount: 3,
    gatekeeperId: null,
    credentialMode: null,
    ...overrides,
  };
}

type GateWire = ExecutionReadinessWire['gates'][number];

function readinessGate(overrides: Partial<GateWire> & Pick<GateWire, 'gateId' | 'name'>): GateWire {
  return {
    granted: true,
    publishedOperationCount: 1,
    observeOperationCount: 1,
    executeOperationCount: 0,
    disabledOperations: [],
    definitionMismatch: [],
    excludedByPolicy: false,
    excludedByProfile: false,
    inEntryScope: true,
    workerDefinitionIds: [],
    status: 'direct',
    ...overrides,
  };
}

function readiness(overrides: Partial<ExecutionReadinessWire> = {}): ExecutionReadinessWire {
  return { principalId: 'p-1', ready: false, missing: [], gates: [], workers: [], ...overrides };
}

function renderLauncher(props: Partial<ConnectSystemLauncherProps> & { http: CapabilityCaller }) {
  const onFinished = vi.fn();
  const onCancel = vi.fn();
  const view = render(
    <PermissionsProvider>
      <ConnectSystemLauncher
        origin="platform"
        onCancel={onCancel}
        onFinished={onFinished}
        {...props}
      />
    </PermissionsProvider>,
  );
  return { ...view, onFinished, onCancel };
}

function launcher() {
  return screen.getByTestId('connect-system-launcher');
}

function next() {
  fireEvent.click(screen.getByTestId('launcher-next'));
}

describe('ConnectSystemLauncher — hosted path from the platform page', () => {
  it('creates the instance on the generic connector, waits for the gate host, enables it (B7: only while discovered), presets the connector, tests the connection and finishes with the gate id', async () => {
    let created = false;
    let takenOver = false;
    let enabledOnPlatform = false;
    let preset = false;
    let sent: unknown;
    const current = () =>
      !created
        ? []
        : [
            (takenOver ? announced : gateInstance)({
              status: enabledOnPlatform ? 'enabled' : 'discovered',
            }),
          ];
    const http = scriptedHttp({
      list_gate_instances: () => ({ items: current() }),
      list_connectors: () => ({
        items: [connector({ mode: preset ? 'platform_preset' : 'self_serve' })],
      }),
      create_gate_instance: (params) => {
        sent = params;
        created = true;
        return gateInstance();
      },
      update_gate_instance: (params) => {
        expect(params).toEqual({ gateId: 'billing', status: 'enabled' });
        enabledOnPlatform = true;
        return announced({ status: 'enabled' });
      },
      set_connector_mode: (params) => {
        expect(params).toEqual({ name: 'http', mode: 'platform_preset' });
        preset = true;
        return connector({ mode: 'platform_preset' });
      },
      test_gate_instance: () => ({
        gateId: 'billing',
        health: 'ok',
        describedOperationCount: 2,
        checkedAt: '2026-09-19T00:02:00.000Z',
      }),
    });
    const onInstanceChanged = vi.fn();
    const { onFinished } = renderLauncher({ http, origin: 'platform', onInstanceChanged });

    // Step 1: kind + path copy.
    expect(screen.getByTestId('launcher-next').hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByTestId('launcher-kind-http'));
    expect(screen.getByTestId('launcher-path-copy').textContent).toContain('门宿主');
    next();

    // Step 2: 选择已有实例 renders first now (J5) — the create form is opt-in.
    expect(launcher().getAttribute('data-step')).toBe('1');
    await screen.findByTestId('launcher-existing-gates');
    expect(screen.queryByTestId('create-gate-instance-form')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /新建实例/ }));
    const form = await screen.findByTestId('create-gate-instance-form');
    fireEvent.change(within(form).getByLabelText(/门 ID/), { target: { value: 'billing' } });
    fireEvent.change(within(form).getByLabelText(/^目标/), {
      target: { value: 'https://billing.internal' },
    });
    fireEvent.change(within(form).getByLabelText(/清单来源/), {
      target: { value: 'https://billing.internal/openapi.json' },
    });
    // P1: the generic connector is the explicit choice here; the default is a system connector.
    fireEvent.click(within(form).getByTestId('cgi-connector-generic'));
    expect(screen.getByTestId('launcher-next').hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(form).getByTestId('create-gate-instance-submit'));

    const summary = await screen.findByTestId('launcher-selected-gate');
    expect(sent).toMatchObject({ gateId: 'billing', transportKind: 'http', connector: 'http' });
    expect(onInstanceChanged).toHaveBeenCalledTimes(1);
    expect(within(summary).getByTestId('launcher-gate-status').textContent).toContain(
      '等待宿主接管',
    );
    expect(within(summary).getByTestId('launcher-awaiting-announce')).toBeTruthy();
    // Shared credential entry goes straight to the gate host (the token button is the entry).
    expect(within(summary).getByTestId('launcher-shared-credential')).toBeTruthy();
    expect(screen.getByTestId('launcher-next').hasAttribute('disabled')).toBe(false);

    // The gate host takes it over: the next poll replaces the created row.
    takenOver = true;
    next();
    expect(launcher().getAttribute('data-step')).toBe('2');
    const platformSide = await screen.findByTestId('launcher-platform-enable');
    const enableButton = await within(platformSide).findByTestId('launcher-platform-enable-button');
    await waitFor(() => expect(enableButton.hasAttribute('disabled')).toBe(false));
    expect(enableButton.textContent).toContain('启用');
    expect(screen.getByTestId('launcher-announced-operations').textContent).toContain(
      'invoices.void',
    );
    // The workspace half is a link from the platform page.
    expect(
      screen.getByTestId('launcher-policy-workspace-link').querySelector('a')?.getAttribute('href'),
    ).toBe('#/govern/systems');

    fireEvent.click(enableButton);
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'update_gate_instance')).toBe(true),
    );
    // B7: enabled → no 启用 button any more.
    await waitFor(() =>
      expect(within(platformSide).queryByTestId('launcher-platform-enable-button')).toBeNull(),
    );
    expect(within(platformSide).getByTestId('launcher-platform-status').textContent).toContain(
      '已启用',
    );

    // Connector must be platform-preset before a workspace can enable from the catalog.
    const presetBlock = await screen.findByTestId('launcher-connector-preset');
    // A generic connector: presetting it ends workspace self-connection for the kind.
    expect(presetBlock.textContent).toContain('所有工作区都不能再自己连这一类系统');
    // S11 AA5b: with the trial-workspace exception (AA5a-1).
    expect(presetBlock.textContent).toContain('试验工作区里的平台管理员除外');
    fireEvent.click(within(presetBlock).getByTestId('launcher-connector-preset-button'));
    await waitFor(() => expect(screen.queryByTestId('launcher-connector-preset')).toBeNull());
    expect(screen.getByTestId('launcher-connector-ok').textContent).toContain('平台预置');

    // Step 4: handshake.
    next();
    expect(launcher().getAttribute('data-step')).toBe('3');
    // Entering the step runs the test once on its own; the button re-runs it.
    const result = await screen.findByTestId('launcher-test-result');
    expect(result.textContent).toContain('2');
    expect(http.calls.filter((call) => call.name === 'test_gate_instance')).toHaveLength(1);
    const retest = screen.getByTestId('launcher-test-connection');
    expect(retest.textContent).toContain('重新测试');
    fireEvent.click(retest);
    await waitFor(() =>
      expect(http.calls.filter((call) => call.name === 'test_gate_instance')).toHaveLength(2),
    );
    expect(screen.getByTestId('launcher-handshake-health').textContent).toContain('健康');
    expect(screen.getByTestId('launcher-handshake-ok')).toBeTruthy();
    expect(screen.getByTestId('launcher-next').textContent).toBe('完成');
    next();
    expect(onFinished).toHaveBeenCalledWith({ gateId: 'billing', gatekeeperId: null });
  });

  it('P1: by default the instance gets a connector named after its system, which the kernel created already preset — no preset step', async () => {
    let created = false;
    let sent: unknown;
    const onSystem = (overrides: Partial<GateInstanceWire> = {}) =>
      gateInstance({ connector: 'billing', ...overrides });
    const http = scriptedHttp({
      list_gate_instances: () => ({ items: created ? [onSystem()] : [] }),
      list_connectors: () => ({
        items: created
          ? [connector(), connector({ name: 'billing', mode: 'platform_preset' })]
          : [connector()],
      }),
      create_gate_instance: (params) => {
        sent = params;
        created = true;
        return onSystem();
      },
    });
    renderLauncher({ http, origin: 'platform' });
    fireEvent.click(screen.getByTestId('launcher-kind-http'));
    next();
    await screen.findByTestId('launcher-existing-gates');
    fireEvent.click(screen.getByRole('button', { name: /新建实例/ }));
    const form = await screen.findByTestId('create-gate-instance-form');
    fireEvent.change(within(form).getByLabelText(/门 ID/), { target: { value: 'billing' } });
    fireEvent.change(within(form).getByLabelText(/^目标/), {
      target: { value: 'https://billing.internal' },
    });
    fireEvent.change(within(form).getByLabelText(/清单来源/), {
      target: { value: 'https://billing.internal/openapi.json' },
    });
    fireEvent.click(within(form).getByTestId('create-gate-instance-submit'));
    const summary = await screen.findByTestId('launcher-selected-gate');
    expect(sent).toMatchObject({ gateId: 'billing', transportKind: 'http', connector: 'billing' });
    expect(within(summary).getByText('接入包').nextElementSibling?.textContent).toBe('billing');

    next();
    await screen.findByTestId('launcher-platform-enable');
    const ok = await screen.findByTestId('launcher-connector-ok');
    expect(ok.textContent).toContain('billing');
    expect(ok.textContent).toContain('平台预置');
    expect(screen.queryByTestId('launcher-connector-preset')).toBeNull();
    expect(http.calls.some((call) => call.name === 'set_connector_mode')).toBe(false);
  });

  it('P1: a system connector that is not preset offers the preset step without the generic warning', async () => {
    const http = scriptedHttp({
      list_gate_instances: () => ({
        items: [announced({ connector: 'billing', status: 'enabled' })],
      }),
      list_connectors: () => ({
        items: [connector(), connector({ name: 'billing', mode: 'self_serve' })],
      }),
    });
    renderLauncher({ http, origin: 'platform' });
    fireEvent.click(screen.getByTestId('launcher-kind-http'));
    next();
    const picker = await screen.findByTestId('launcher-existing-gates');
    fireEvent.click(await within(picker).findByTestId('launcher-gate-billing'));
    next();
    const presetBlock = await screen.findByTestId('launcher-connector-preset');
    expect(presetBlock.textContent).toContain('billing');
    expect(presetBlock.textContent).not.toContain('所有工作区都不能再自己连这一类系统');
  });

  it('B7: an already enabled · ok instance picked from the list shows no 启用 button; a disabled one offers 重新启用', async () => {
    const http = scriptedHttp({
      list_gate_instances: () => ({
        items: [
          announced({ gateId: 'on', displayName: 'On', status: 'enabled' }),
          announced({ gateId: 'off', displayName: 'Off', status: 'disabled' }),
        ],
      }),
      list_connectors: () => ({ items: [connector({ mode: 'platform_preset' })] }),
    });
    renderLauncher({ http, origin: 'platform' });
    fireEvent.click(screen.getByTestId('launcher-kind-http'));
    next();
    const picker = await screen.findByTestId('launcher-existing-gates');
    fireEvent.click(await within(picker).findByTestId('launcher-gate-on'));
    next();
    const platformSide = await screen.findByTestId('launcher-platform-enable');
    expect(within(platformSide).queryByTestId('launcher-platform-enable-button')).toBeNull();
    expect(within(platformSide).getByTestId('launcher-platform-status').textContent).toContain(
      '已启用',
    );
    await screen.findByTestId('launcher-connector-ok');

    fireEvent.click(screen.getByTestId('launcher-back'));
    fireEvent.click(
      within(screen.getByTestId('launcher-existing-gates')).getByTestId('launcher-gate-off'),
    );
    next();
    const reenable = await screen.findByTestId('launcher-platform-enable-button');
    expect(reenable.textContent).toContain('重新启用');
  });
});

describe('ConnectSystemLauncher — hosted path from the workspace page (non-admin owner)', () => {
  it('points at the platform 集成', async () => {
    const http = scriptedHttp({
      list_available_gate_instances: () => ({ items: [availableRow()] }),
      preview_gate_instance_enable: (params) => {
        expect(params).toEqual({ gateId: 'docker-prod' });
        return {
          gateId: 'docker-prod',
          wouldLink: null,
          ambiguousCandidates: [],
          operationsToImport: [],
          operationsAlreadyPresent: [],
        };
      },
      enable_gate_instance: (params) => {
        expect(params).toEqual({ gateId: 'docker-prod' });
        return {
          gateId: 'docker-prod',
          gatekeeperId: 'gk-9',
          publishedOperationNames: ['container_list', 'container_restart'],
          skippedOperationNames: [],
          linkedExisting: false,
        };
      },
      list_principals: () => ({
        items: [
          {
            id: 'p-alice',
            kind: 'human',
            role: 'member',
            displayName: 'Alice',
            createdAt: '2026-09-01T00:00:00.000Z',
            hasApiKey: true,
          },
        ],
      }),
      grant_capability: (params) => {
        expect(params).toEqual({
          principalId: 'p-alice',
          resourceType: 'gatekeeper',
          resourceId: 'gk-9',
        });
        return {
          id: 'grant-1',
          principalId: 'p-alice',
          resourceType: 'gatekeeper',
          resourceId: 'gk-9',
          status: 'active',
        };
      },
    });
    const onEnabled = vi.fn();
    const { onFinished } = renderLauncher({
      http,
      origin: 'workspace',
      platformAdmin: false,
      canEnable: true,
      available: [availableRow()],
      onEnabled,
    });
    fireEvent.click(screen.getByTestId('launcher-kind-mcp'));
    next();
    const notice = await screen.findByTestId('launcher-needs-admin');
    expect(notice.textContent).toContain('需要管理员');
    expect(notice.querySelector('a')?.getAttribute('href')).toBe('#/platform/integrations');
    expect(screen.queryByTestId('create-gate-instance-form')).toBeNull();
    // Reads the workspace catalog, never the platform list.
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'list_available_gate_instances')).toBe(true),
    );
    expect(http.calls.some((call) => call.name === 'list_gate_instances')).toBe(false);
    fireEvent.click(await screen.findByTestId('launcher-gate-docker-prod'));
    // Step 1's own gate is "a gate is selected" — J2's enable+grant gate applies to step 2 → 3,
    // checked below once this step's own precondition (a selection) is satisfied.
    next();

    expect(screen.getByTestId('launcher-policy-needs-admin')).toBeTruthy();
    const workspaceSide = screen.getByTestId('launcher-workspace-enable');
    await screen.findByTestId('launcher-workspace-checklist');
    fireEvent.click(within(workspaceSide).getByTestId('launcher-workspace-enable-button'));
    const confirm = await screen.findByTestId('launcher-workspace-enable-button-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const linked = await within(workspaceSide).findByTestId('launcher-workspace-linked');
    expect(onEnabled).toHaveBeenCalledTimes(1);
    expect(linked.textContent).toContain('已发布 2 个');
    expect(within(linked).getByTestId('launcher-gatekeeper-chip').getAttribute('data-ref-id')).toBe(
      'gk-9',
    );
    // The composed review (search{objectType:'Operation'}) and the grant form appear.
    await screen.findByTestId('wizard-review');
    expect(http.calls.some((call) => call.name === 'search')).toBe(true);

    // Still blocked — enabled but not yet granted.
    expect(screen.getByTestId('launcher-next').hasAttribute('disabled')).toBe(true);

    const grant = screen.getByTestId('launcher-grant');
    // `list_principals` resolves asynchronously — the picker waits for Alice's row.
    await pickComboboxValue(within(grant).getByTestId('ggf-member'), 'p-alice');
    fireEvent.click(within(grant).getByTestId('ggf-submit'));
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'grant_capability')).toBe(true),
    );

    // J2: both preconditions met — 完成 (reached past step 3) is unblocked now.
    await waitFor(() =>
      expect(screen.getByTestId('launcher-next').hasAttribute('disabled')).toBe(false),
    );
    next();
    expect(screen.getByTestId('launcher-handshake-gatekeeper').getAttribute('data-ref-id')).toBe(
      'gk-9',
    );
    expect(screen.queryByTestId('launcher-test-connection')).toBeNull();
    next();
    expect(onFinished).toHaveBeenCalledWith({ gateId: 'docker-prod', gatekeeperId: 'gk-9' });
  });

  it('two already-connected systems with one name each show their gate id (review of #561 B1)', () => {
    const rows = [
      availableRow({ gateId: 'docker-a' }),
      availableRow({ gateId: 'docker-b' }),
      availableRow({ gateId: 'redis-1', connector: 'redis', displayName: 'Redis' }),
    ];
    const http = scriptedHttp({ list_available_gate_instances: () => ({ items: rows }) });
    renderLauncher({ http, origin: 'workspace', canEnable: true, available: rows });
    const list = screen.getByTestId('launcher-available-instances');
    const ids = within(list).getAllByTestId('same-name-id');
    expect(ids.map((element) => element.textContent)).toEqual(['docker-a', 'docker-b']);
    expect(ids.every((element) => element.hasAttribute('data-volatile'))).toBe(true);
  });

  it('a gate that has announced no Operations yet is not offered 在本工作区启用 — the step says why (409 gate_not_ready)', async () => {
    const row = availableRow({ operationCount: 0 });
    const http = scriptedHttp({ list_available_gate_instances: () => ({ items: [row] }) });
    renderLauncher({ http, origin: 'workspace', canEnable: true, available: [row] });
    fireEvent.click(screen.getByTestId('launcher-kind-mcp'));
    next();
    fireEvent.click(await screen.findByTestId('launcher-gate-docker-prod'));
    next();
    expect(screen.getByTestId('launcher-workspace-enable-not-ready').textContent).toMatch(
      /还没有声明任何 Operation/,
    );
    expect(screen.queryByTestId('launcher-workspace-enable-button')).toBeNull();
  });

  it('a workspace member who is not an owner asks the owner instead of an enable button (legacy 254), and sees an open request as asked', async () => {
    const asked = availableRow({
      myEnableRequest: { id: 'cr-4', requestedAt: '2026-11-19T08:00:00.000Z' },
    });
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role: 'member' } }),
      list_available_gate_instances: () => ({ items: [asked] }),
    });
    renderLauncher({ http, origin: 'workspace', canEnable: false, available: [asked] });
    fireEvent.click(screen.getByTestId('launcher-kind-mcp'));
    next();
    fireEvent.click(await screen.findByTestId('launcher-gate-docker-prod'));
    next();
    expect(
      (await screen.findByTestId('launcher-workspace-enable-request-state')).textContent,
    ).toContain('你已申请在本工作区启用「Docker prod」');
    expect(screen.getByTestId('launcher-workspace-enable-request-withdraw')).toBeTruthy();
    expect(screen.queryByTestId('launcher-workspace-enable-owner-only')).toBeNull();
    expect(screen.queryByTestId('launcher-workspace-enable-button')).toBeNull();
  });

  it('an auditor, who may not ask, still gets the sentence to send the owner', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role: 'auditor' } }),
      list_available_gate_instances: () => ({ items: [availableRow()] }),
    });
    renderLauncher({ http, origin: 'workspace', canEnable: false, available: [availableRow()] });
    fireEvent.click(screen.getByTestId('launcher-kind-mcp'));
    next();
    fireEvent.click(await screen.findByTestId('launcher-gate-docker-prod'));
    next();
    const ownerOnly = await screen.findByTestId('launcher-workspace-enable-owner-only');
    // #1521 UX acceptance: it shows up once enabled (reads need no grant); writes need one.
    expect(ownerOnly.textContent).toContain(
      '所有者启用后，它会出现在你的「系统与授权」里，写操作还要所有者授权给你。',
    );
    expect(screen.queryByTestId('launcher-workspace-enable-request')).toBeNull();
    expect(screen.queryByTestId('launcher-workspace-enable-button')).toBeNull();
  });

  // #541 review (legacy 243 ①): the workspace step, per role, on a gate already enabled here.
  // Review is builder/owner (`publish_operation`), granting is the owner's (`grant_capability`);
  // a role that cannot grant is never held at "至少授权给一名成员".
  it.each([
    { role: 'owner', review: true, grant: true },
    { role: 'builder', review: true, grant: false },
    { role: 'operator', review: false, grant: false },
    { role: 'member', review: false, grant: false },
  ] as const)(
    'workspace step for $role: review $review, grant $grant',
    async ({ role, review, grant }) => {
      const linked = availableRow({ gatekeeperId: 'gk-9' });
      const http = scriptedHttp({
        get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role } }),
        list_available_gate_instances: () => ({ items: [linked] }),
      });
      renderLauncher({
        http,
        origin: 'workspace',
        canEnable: role === 'owner',
        available: [linked],
      });
      fireEvent.click(screen.getByTestId('launcher-kind-mcp'));
      next();
      fireEvent.click(await screen.findByTestId('launcher-gate-docker-prod'));
      next();
      const side = screen.getByTestId('launcher-workspace-enable');
      await within(side).findByTestId('launcher-workspace-linked');
      await waitFor(() =>
        expect(http.calls.some((call) => call.name === 'get_workspace')).toBe(true),
      );
      await waitFor(() =>
        expect(within(side).queryByTestId('wizard-review') !== null).toBe(review),
      );
      expect(within(side).queryByTestId('launcher-grant') !== null).toBe(grant);
      expect(within(side).queryByTestId('launcher-grant-owner-only') !== null).toBe(!grant);
      if (!grant) {
        // Nothing left for this role to do here: 下一步 is open, and the checklist names who grants.
        await waitFor(() =>
          expect(screen.getByTestId('launcher-next').hasAttribute('disabled')).toBe(false),
        );
      }
      // A role that cannot read grants never asks for them (#541 review N1).
      expect(http.calls.some((call) => call.name === 'list_grants')).toBe(
        role === 'owner' || role === 'operator',
      );
    },
  );

  it('shows the kernel refusal inline when enable_gate_instance rejects (connector_not_preset)', async () => {
    const http = scriptedHttp({
      list_available_gate_instances: () => ({ items: [availableRow()] }),
      preview_gate_instance_enable: () => ({
        gateId: 'docker-prod',
        wouldLink: null,
        ambiguousCandidates: [],
        operationsToImport: [],
        operationsAlreadyPresent: [],
      }),
      enable_gate_instance: () => {
        throw new HttpError('capability_error', 'not preset', 'connector_not_preset');
      },
    });
    renderLauncher({ http, origin: 'workspace', canEnable: true, available: [availableRow()] });
    fireEvent.click(screen.getByTestId('launcher-kind-mcp'));
    next();
    fireEvent.click(await screen.findByTestId('launcher-gate-docker-prod'));
    next();
    fireEvent.click(screen.getByTestId('launcher-workspace-enable-button'));
    const confirm = await screen.findByTestId('launcher-workspace-enable-button-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    const error = await within(confirm).findByTestId('confirm-error');
    expect(error.textContent).toContain('不是平台预置模式');
  });
});

describe('ConnectSystemLauncher — packaged path (ssh / cli)', () => {
  it('shows the deployment checklist with the typed GATE_ID, polls until the gate announces, then auto-selects it', async () => {
    let announcedYet = false;
    const http = scriptedHttp({
      list_gate_instances: () => ({
        items: announcedYet
          ? [
              announced({
                gateId: 'gatekeeper-ops-host',
                connector: 'ops-host',
                displayName: 'Ops host',
                transportKind: 'ssh',
                hosted: false,
                definition: null,
              }),
            ]
          : [],
      }),
    });
    renderLauncher({ http, origin: 'platform', pollIntervalMs: 200 });
    fireEvent.click(screen.getByTestId('launcher-kind-ssh'));
    expect(screen.getByTestId('launcher-path-copy').textContent).toContain('打包门');
    next();

    const checklist = await screen.findByTestId('launcher-packaged-checklist');
    expect(screen.queryByTestId('create-gate-instance-form')).toBeNull();
    const compose = within(checklist).getByTestId('packaged-gate-compose');
    expect(compose.textContent).toContain('GATE_ID: "<gate-id>"');
    expect(compose.textContent).toContain('GATE_TRANSPORT_KIND: ssh');
    // R-03: a packaged gate mounts the gates' own announce credential, never the root.
    expect(compose.textContent).toContain(
      '- { source: internal_gate_to_kernel, target: internal_token }',
    );
    expect(compose.textContent).not.toContain('[gate_token, internal_token]');
    expect(compose.textContent).toContain('KERNEL_URL: http://kernel:8080');
    expect(compose.textContent).toContain(
      '${NEXTTIME_DATA}/secrets/gatekeepers/<system>:/data/secrets:ro',
    );
    expect(within(checklist).getByTestId('packaged-gate-notice').textContent).toContain('未启用');
    expect(within(checklist).getByTestId('packaged-gate-steps').textContent).toContain(
      '不要只写 ssh 这个通用名',
    );
    // Legacy 1185: the list is the whole deployment — every file and command the rehearsal follows
    // (scripts/drill-connect-ssh.sh), the ssh command policy included.
    const deployment = packagedGateDeployment({ kind: 'ssh', gateId: '' });
    expect(deployment.files.map((file) => file.id)).toEqual(['manifest', 'policy', 'compose']);
    for (const file of deployment.files) {
      expect(within(checklist).getByTestId(`packaged-gate-${file.id}`).textContent).toBe(
        file.content,
      );
      expect(checklist.textContent).toContain(file.path);
    }
    expect(within(checklist).getByTestId('packaged-gate-prepare').textContent).toBe(
      deployment.prepare,
    );
    expect(within(checklist).getByTestId('packaged-gate-start').textContent).toBe(deployment.start);

    fireEvent.change(screen.getByLabelText(/它的/), {
      target: { value: 'gatekeeper-ops-host' },
    });
    expect(within(checklist).getByTestId('packaged-gate-compose').textContent).toContain(
      'GATE_ID: "gatekeeper-ops-host"',
    );
    expect(within(checklist).getByTestId('packaged-gate-compose').textContent).toContain(
      'GATE_CONNECTOR: "ops-host"',
    );
    expect(within(checklist).getByTestId('packaged-gate-compose').textContent).toContain(
      '  gatekeeper-ops-host:',
    );

    await screen.findByTestId('launcher-gates-empty');
    expect(screen.getByTestId('launcher-next').hasAttribute('disabled')).toBe(true);

    // The gate comes up and announces; the poll's next read finds it and the typed id selects it.
    announcedYet = true;
    await waitFor(() => {
      expect(screen.queryByTestId('launcher-gate-gatekeeper-ops-host')).not.toBeNull();
    });
    await waitFor(() =>
      expect(
        (screen.getByTestId('launcher-gate-gatekeeper-ops-host') as HTMLInputElement).checked,
      ).toBe(true),
    );
    expect(screen.getByTestId('launcher-next').hasAttribute('disabled')).toBe(false);
  });

  it('normalizes the typed GATE_ID live, states the rule in plain words, and offers a copy button for the compose block', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderLauncher({ http: scriptedHttp({}), origin: 'platform' });
    fireEvent.click(screen.getByTestId('launcher-kind-cli'));
    next();
    const checklist = await screen.findByTestId('launcher-packaged-checklist');
    const steps = within(checklist).getByTestId('packaged-gate-steps').textContent ?? '';
    expect(steps).toContain('2–64 位小写字母、数字或连字符');
    expect(steps).not.toContain('^[a-z0-9]');

    const input = screen.getByLabelText(/它的/) as HTMLInputElement;
    // Nothing to copy while the commands hold placeholders: run as root they would make
    // directories named `<system>`.
    const copyButtons = () => within(checklist).queryAllByRole('button', { name: /^复制/ });
    expect(copyButtons()).toEqual([]);
    // field-inventory #9: an empty field offers a ready id, filled only on a click.
    expect(input.value).toBe('');
    fireEvent.click(screen.getByTestId('launcher-intended-gate-id-suggest'));
    expect(input.value).toBe('gatekeeper-cli-1');
    expect(document.activeElement).toBe(input);
    expect(copyButtons()).toHaveLength(4);
    // A file keeps its long lines: it can be scrolled from the keyboard.
    for (const file of ['manifest', 'compose'])
      expect(within(checklist).getByTestId(`packaged-gate-${file}`).tabIndex).toBe(0);
    expect(within(checklist).queryByTestId('packaged-gate-policy')).toBeNull();
    expect(screen.queryByTestId('launcher-intended-gate-id-suggest')).toBeNull();
    fireEvent.change(input, { target: { value: 'Gatekeeper_Ops Host' } });
    expect(input.value).toBe('gatekeeper-ops-host');
    expect(screen.getByTestId('launcher-intended-gate-id-adjusted').textContent).toContain(
      'gatekeeper-ops-host',
    );
    expect(within(checklist).getByTestId('packaged-gate-compose').textContent).toContain(
      'GATE_ID: "gatekeeper-ops-host"',
    );

    // Still too short after normalization: the error says what a valid id looks like.
    fireEvent.change(input, { target: { value: 'G' } });
    expect(input.value).toBe('g');
    expect(screen.getByText(/至少需要 2 个字符/)).toBeTruthy();

    // Ids that cannot name a new packaged gate say why, and never reach the list.
    fireEvent.change(input, { target: { value: 'gatekeeper-docker' } });
    expect(screen.getByText(/平台自带的门/)).toBeTruthy();
    expect(within(checklist).getByTestId('packaged-gate-compose').textContent).toContain(
      'GATE_ID: "<gate-id>"',
    );
    expect(copyButtons()).toEqual([]);
    // On the way to a full id: what is missing is the system's name, not a character.
    fireEvent.change(input, { target: { value: 'gatekeeper-' } });
    expect(screen.getByText(/要带上系统的名字/)).toBeTruthy();
    fireEvent.change(input, { target: { value: 'gatekeeper-ssh' } });
    expect(screen.getByText(/只写通用名的门登记不上/)).toBeTruthy();

    fireEvent.change(input, { target: { value: 'gatekeeper-ops-host' } });
    fireEvent.click(within(checklist).getByRole('button', { name: /compose 片段/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toContain('GATE_ID: "gatekeeper-ops-host"');
  });

  it('a non-admin on the workspace page is told the gate only appears after an administrator enables + presets it', async () => {
    const http = scriptedHttp({});
    renderLauncher({ http, origin: 'workspace', canEnable: true });
    fireEvent.click(screen.getByTestId('launcher-kind-cli'));
    next();
    await screen.findByTestId('launcher-packaged-checklist');
    const empty = await screen.findByTestId('launcher-gates-empty');
    expect(empty.textContent).toContain('由管理员启用、设为平台预置');
    expect(http.calls.some((call) => call.name === 'list_available_gate_instances')).toBe(true);
  });
});

describe('ConnectSystemLauncher — "我的智能体现在能用它吗？" (console redesign P2-b)', () => {
  /** Drives the workspace hosted path (kind → pick an available instance → enable + grant) to
   *  step 4 (握手验证) — the same sequence the "points at the platform 集成" test above already
   *  proved works end to end; this only exists to reach the new step's own section repeatably for
   *  each `execution_readiness` state below. */
  async function reachHandshake(
    executionReadiness: () => ExecutionReadinessWire,
    row: AvailableGateInstanceWire = availableRow(),
  ): Promise<
    CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] }
  > {
    const http = scriptedHttp({
      list_available_gate_instances: () => ({ items: [row] }),
      preview_gate_instance_enable: () => ({
        gateId: 'docker-prod',
        wouldLink: null,
        ambiguousCandidates: [],
        operationsToImport: [],
        operationsAlreadyPresent: [],
      }),
      enable_gate_instance: () => ({
        gateId: 'docker-prod',
        gatekeeperId: 'gk-9',
        publishedOperationNames: ['container_list', 'container_restart'],
        skippedOperationNames: [],
        linkedExisting: false,
      }),
      list_principals: () => ({
        items: [
          {
            id: 'p-alice',
            kind: 'human',
            role: 'member',
            displayName: 'Alice',
            createdAt: '2026-09-01T00:00:00.000Z',
            hasApiKey: true,
          },
        ],
      }),
      grant_capability: () => ({
        id: 'grant-1',
        principalId: 'p-alice',
        resourceType: 'gatekeeper',
        resourceId: 'gk-9',
        status: 'active',
      }),
      execution_readiness: executionReadiness,
    });
    renderLauncher({
      http,
      origin: 'workspace',
      platformAdmin: false,
      canEnable: true,
      available: [row],
    });
    fireEvent.click(screen.getByTestId('launcher-kind-mcp'));
    next();
    fireEvent.click(await screen.findByTestId('launcher-gate-docker-prod'));
    next();
    const workspaceSide = screen.getByTestId('launcher-workspace-enable');
    await screen.findByTestId('launcher-workspace-checklist');
    fireEvent.click(within(workspaceSide).getByTestId('launcher-workspace-enable-button'));
    const confirm = await screen.findByTestId('launcher-workspace-enable-button-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await within(workspaceSide).findByTestId('launcher-workspace-linked');
    const grant = screen.getByTestId('launcher-grant');
    // `list_principals` resolves asynchronously — the picker waits for Alice's row.
    await pickComboboxValue(within(grant).getByTestId('ggf-member'), 'p-alice');
    fireEvent.click(within(grant).getByTestId('ggf-submit'));
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'grant_capability')).toBe(true),
    );
    await waitFor(() =>
      expect(screen.getByTestId('launcher-next').hasAttribute('disabled')).toBe(false),
    );
    next();
    return http;
  }

  it('UX acceptance of #997: step 3 marks a member who already holds the gate as 已授权, so they are not granted twice', async () => {
    const row = availableRow();
    const http = scriptedHttp({
      list_available_gate_instances: () => ({ items: [row] }),
      preview_gate_instance_enable: () => ({
        gateId: 'docker-prod',
        wouldLink: null,
        ambiguousCandidates: [],
        operationsToImport: [],
        operationsAlreadyPresent: [],
      }),
      enable_gate_instance: () => ({
        gateId: 'docker-prod',
        gatekeeperId: 'gk-9',
        publishedOperationNames: ['container_list', 'container_restart'],
        skippedOperationNames: [],
        linkedExisting: true,
      }),
      list_principals: () => ({
        items: [
          {
            id: 'p-alice',
            kind: 'human',
            role: 'member',
            displayName: 'Alice',
            createdAt: '2026-09-01T00:00:00.000Z',
            hasApiKey: true,
          },
          {
            id: 'p-bob',
            kind: 'human',
            role: 'member',
            displayName: 'Bob',
            createdAt: '2026-09-01T00:00:00.000Z',
            hasApiKey: false,
          },
        ],
      }),
      // Bob already holds this gate (an existing system linked again).
      list_grants: () => ({
        items: [
          {
            id: 'grant-bob',
            principalId: 'p-bob',
            resourceType: 'gatekeeper',
            resourceId: 'gk-9',
            status: 'active',
            grantedBy: 'p-owner',
            createdAt: '2026-09-01T00:00:00.000Z',
          },
        ],
      }),
    });
    renderLauncher({
      http,
      origin: 'workspace',
      platformAdmin: false,
      canEnable: true,
      available: [row],
    });
    fireEvent.click(screen.getByTestId('launcher-kind-mcp'));
    next();
    fireEvent.click(await screen.findByTestId('launcher-gate-docker-prod'));
    next();
    const workspaceSide = screen.getByTestId('launcher-workspace-enable');
    await screen.findByTestId('launcher-workspace-checklist');
    fireEvent.click(within(workspaceSide).getByTestId('launcher-workspace-enable-button'));
    const confirm = await screen.findByTestId('launcher-workspace-enable-button-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await within(workspaceSide).findByTestId('launcher-workspace-linked');
    const member = within(screen.getByTestId('launcher-grant')).getByTestId('ggf-member');
    openCombobox(member);
    await waitFor(() =>
      expect(comboboxOptionTexts(member)).toEqual(['Alice成员', 'Bob成员 · 已授权']),
    );
  });

  it('direct: says the agent can already call its read operations itself, then offers 去对话里试一句', async () => {
    await reachHandshake(() =>
      readiness({
        ready: true,
        gates: [
          readinessGate({
            gateId: 'gk-9',
            name: 'Docker prod',
            observeOperationCount: 2,
            publishedOperationCount: 2,
          }),
        ],
      }),
    );
    const direct = await screen.findByTestId('launcher-agent-usability-direct');
    expect(direct.textContent).toContain('2 个只读操作');
    expect(screen.getByTestId('launcher-try-in-chat-button').getAttribute('href')).toBe(
      '#/work/chats',
    );
    expect(screen.getByTestId('launcher-try-in-chat-suggestion').textContent).toContain(
      'Docker prod',
    );
  });

  it('an unreachable gate is said to be down, not "your agent can already call it" (#541 acceptance P3 ④)', async () => {
    await reachHandshake(
      () =>
        readiness({
          ready: true,
          gates: [
            readinessGate({
              gateId: 'gk-9',
              name: 'Docker prod',
              observeOperationCount: 2,
              publishedOperationCount: 2,
            }),
          ],
        }),
      availableRow({ health: 'unreachable' }),
    );
    const down = await screen.findByTestId('launcher-agent-usability-down');
    expect(down.textContent).toContain('不可达');
    expect(down.textContent).not.toContain('已经可以直接调用');
    expect(screen.queryByTestId('launcher-agent-usability-direct')).toBeNull();
  });

  it('a gate that refuses some of its own Operations is said to, not "already usable" (legacy 1185)', async () => {
    await reachHandshake(
      () =>
        readiness({
          ready: true,
          gates: [
            readinessGate({
              gateId: 'gk-9',
              name: 'Docker prod',
              observeOperationCount: 2,
              publishedOperationCount: 2,
            }),
          ],
        }),
      availableRow({ health: 'misconfigured' }),
    );
    const usability = await screen.findByTestId('launcher-agent-usability-misconfigured');
    expect(usability.textContent).toContain('门自己不放行的那些操作，要等它的配置改好');
    expect(usability.textContent).not.toContain('已经可以直接调用');
    expect(usability.querySelector('a')?.getAttribute('href')).toBe('#/govern/systems/gk-9');
    expect(screen.getByTestId('launcher-handshake-health').textContent).toBe('配置不全');
    expect(screen.queryByTestId('launcher-handshake-ok')).toBeNull();
    // A workspace reader's catalog row names no Operation; the platform side does.
    const notice = screen.getByTestId('launcher-unusable-operations');
    expect(notice.textContent).toContain('请门的维护者');
    expect(screen.queryByTestId('launcher-unusable-operations-name')).toBeNull();
  });

  it('via_worker: names the Worker(s) that cover it', async () => {
    await reachHandshake(() =>
      readiness({
        ready: true,
        gates: [
          readinessGate({
            gateId: 'gk-9',
            name: 'Docker prod',
            observeOperationCount: 0,
            executeOperationCount: 2,
            publishedOperationCount: 2,
            inEntryScope: false,
            workerDefinitionIds: ['w-1'],
            status: 'via_worker',
          }),
        ],
        workers: [
          {
            definitionId: 'w-1',
            version: 1,
            name: 'Ops runner',
            delegable: true,
            reachableGateCount: 1,
            blockedBy: [],
          },
        ],
      }),
    );
    const viaWorker = await screen.findByTestId('launcher-agent-usability-via-worker');
    expect(viaWorker.textContent).toContain('Ops runner');
    expect(screen.getByTestId('launcher-try-in-chat-button')).toBeTruthy();
  });

  it('unreachable · no_worker: offers to create a Worker from the catalog template instead of the generic reason', async () => {
    await reachHandshake(() =>
      readiness({
        ready: false,
        gates: [
          readinessGate({
            gateId: 'gk-9',
            name: 'Docker prod',
            observeOperationCount: 0,
            executeOperationCount: 1,
            publishedOperationCount: 1,
            inEntryScope: false,
            status: 'unreachable',
            reason: 'no_worker',
          }),
        ],
      }),
    );
    const noWorker = await screen.findByTestId('launcher-agent-usability-no-worker');
    expect(noWorker.textContent).toContain('Docker prod');
    const link = screen.getByTestId('launcher-agent-usability-create-worker');
    expect(link.getAttribute('href')).toBe('#/govern/catalog/workers');
    // "去对话里试一句" still closes the step even when blocked (M4: trying it just has the agent
    // explain the same gap this step already named — never a false promise of success).
    expect(screen.getByTestId('launcher-try-in-chat-button')).toBeTruthy();
  });

  it('unreachable · any other reason: the shared readiness-copy reason text + fix link, never a raw code', async () => {
    await reachHandshake(() =>
      readiness({
        ready: false,
        gates: [
          readinessGate({
            gateId: 'gk-9',
            name: 'Docker prod',
            granted: false,
            inEntryScope: false,
            status: 'unreachable',
            reason: 'not_granted',
          }),
        ],
      }),
    );
    const blocked = await screen.findByTestId('launcher-agent-usability-blocked');
    expect(blocked.textContent).not.toContain('not_granted');
    expect(blocked.textContent).toContain('还没有授权给你');
    expect(blocked.querySelector('a')?.getAttribute('href')).toBe('#/govern/access');
    expect(screen.getByTestId('launcher-try-in-chat-button')).toBeTruthy();
  });
});

describe('ConnectSystemLauncher — what an administrator sees about workspace visibility and held entries (#567 review N2, UX P3)', () => {
  it('flags an enabled instance no workspace can see in the picker, and marks an announced entry no workspace can publish', async () => {
    const http = scriptedHttp({
      list_gate_instances: () => ({
        items: [
          announced({
            status: 'enabled',
            operations: [
              {
                name: 'invoices.list',
                mode: 'observe',
                blastRadius: 'low',
                autoApprovable: true,
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
              },
              {
                name: 'invoices.lookup',
                mode: 'observe',
                blastRadius: 'low',
                autoApprovable: true,
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                gateOwnedParams: [{ param: 'Authorization', location: 'header' }],
              },
            ],
          }),
          announced({
            gateId: 'billing-2',
            displayName: 'Billing two',
            status: 'enabled',
            enabledWorkspaceCount: 1,
          }),
        ],
      }),
      list_connectors: () => ({ items: [connector({ mode: 'self_serve' })] }),
    });
    renderLauncher({ http, origin: 'platform' });
    fireEvent.click(screen.getByTestId('launcher-kind-http'));
    next();

    const badge = await screen.findByTestId('launcher-gate-hidden-billing');
    expect(badge.textContent).toBe('工作区看不到');
    expect((await screen.findByTestId('launcher-gate-hidden-billing-2')).textContent).toBe(
      '其他工作区看不到',
    );

    fireEvent.click(screen.getByTestId('launcher-gate-billing'));
    next();
    const held = await screen.findByTestId('launcher-announced-held-invoices.lookup');
    expect(held.textContent).toContain('发布不了');
    expect(held.textContent).toContain('Authorization（请求头）');
    expect(screen.queryByTestId('launcher-announced-held-invoices.list')).toBeNull();
  });

  it('review #501 on #571 ④: on a workspace page the badge is about this workspace — enabled only elsewhere reads 本工作区看不到', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role: 'owner' } }),
      list_gate_instances: () => ({
        items: [
          announced({
            status: 'enabled',
            enabledWorkspaceCount: 1,
            enablingWorkspaces: [{ id: 'ws-2', name: 'Other' }],
          }),
          announced({
            gateId: 'billing-2',
            displayName: 'Billing two',
            status: 'enabled',
            enabledWorkspaceCount: 1,
            enablingWorkspaces: [{ id: 'ws-1', name: 'Acme' }],
          }),
        ],
      }),
      list_connectors: () => ({ items: [connector({ mode: 'self_serve' })] }),
    });
    renderLauncher({ http, origin: 'workspace', platformAdmin: true });
    fireEvent.click(screen.getByTestId('launcher-kind-http'));
    next();

    await waitFor(() =>
      expect(screen.getByTestId('launcher-gate-hidden-billing').textContent).toBe('本工作区看不到'),
    );
    expect(screen.getByTestId('launcher-gate-hidden-billing-2').textContent).toBe(
      '其他工作区看不到',
    );
  });

  it('a workspace reader (no platform role) reads no connectors and sees no such badge', async () => {
    const http = scriptedHttp({
      list_available_gate_instances: () => ({ items: [availableRow()] }),
    });
    renderLauncher({ http, origin: 'workspace' });
    fireEvent.click(screen.getByTestId('launcher-kind-http'));
    next();
    await screen.findByTestId('launcher-existing-gates');
    expect(http.calls.some((call) => call.name === 'list_connectors')).toBe(false);
    expect(document.querySelector('[data-testid^="launcher-gate-hidden-"]')).toBeNull();
  });
});
