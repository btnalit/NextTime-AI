// @vitest-environment jsdom
import { type GateInstanceWire, SECRET_FIELD_MASK } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { governanceFields } from '../connect/governance-fixtures.test-helpers.js';
import { GateInstanceDetailPanel } from './GateInstanceDetailPanel.js';

/**
 * GateInstanceDetailPanel.test.tsx (C22, docs/console-completion-plan.md §2b): the drawer body on
 * its own — B7's status button per machine state, the health chip, MCP-only trust, the hosted
 * definition + shared-credential entry, delete, test connection, and S6-C's "workspaces using
 * it" section with the current workspace's Gatekeeper link. `PlatformIntegrationsPage.test.tsx`
 * keeps the page-level flows (open from the row, splice after a write).
 */

afterEach(cleanup);

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  const base: Record<string, (params: unknown) => unknown> = {
    list_available_gate_instances: () => ({ items: [] }),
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
    gateId: 'gate-1',
    connector: 'docker',
    displayName: 'Docker prod',
    transportKind: 'mcp',
    target: 'docker://prod',
    endpoint: 'http://docker-gate:8080',
    status: 'discovered',
    trust: 'byo',
    health: 'ok',
    lastSeenAt: '2026-09-10T00:00:00.000Z',
    lastCheckedAt: null,
    operationCount: 1,
    enabledWorkspaceCount: 0,
    hosted: false,
    definition: null,
    operations: [
      {
        name: 'container_restart',
        mode: 'execute',
        blastRadius: 'medium',
        autoApprovable: false,
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    ],
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  };
}

function renderPanel(http: CapabilityCaller, instance: GateInstanceWire) {
  const onChanged = vi.fn();
  const onDeleted = vi.fn();
  /** The page keeps the row a change answered with. */
  function Page() {
    const [row, setRow] = useState(instance);
    return (
      <GateInstanceDetailPanel
        http={http}
        instance={row}
        onChanged={(changed) => {
          onChanged(changed);
          setRow(changed);
        }}
        onDeleted={onDeleted}
      />
    );
  }
  const view = render(
    <PermissionsProvider>
      <Page />
    </PermissionsProvider>,
  );
  return { ...view, onChanged, onDeleted };
}

describe('GateInstanceDetailPanel', () => {
  // B7 (§4 "接入三层"): 启用 only in `discovered`; the button's meaning follows the machine.
  it('B7: the status button reads 启用 for discovered and lost, 禁用 for enabled, 重新启用 for disabled, and a disabled 启用', () => {
    const http = scriptedHttp({});
    const cases: readonly [Partial<GateInstanceWire>, string, boolean][] = [
      [{ status: 'discovered' }, '启用', false],
      [{ status: 'enabled' }, '禁用', false],
      [{ status: 'disabled' }, '重新启用', false],
      [{ status: 'lost' }, '启用', false],
      [{ status: 'discovered', hosted: true, lastSeenAt: null }, '启用', true],
    ];
    for (const [overrides, label, disabled] of cases) {
      renderPanel(http, gateInstance(overrides));
      const toggle = screen.getByTestId('gate-instance-status-toggle');
      expect(toggle.textContent).toContain(label);
      expect(toggle.hasAttribute('disabled')).toBe(disabled);
      cleanup();
    }
  });

  it('enabling a discovered instance posts update_gate_instance{status:"enabled"} and hands back the row', async () => {
    const enabled = gateInstance({ status: 'enabled' });
    const http = scriptedHttp({
      update_gate_instance: (params) => {
        expect(params).toEqual({ gateId: 'gate-1', status: 'enabled' });
        return enabled;
      },
    });
    const { onChanged } = renderPanel(http, gateInstance());
    fireEvent.click(screen.getByTestId('gate-instance-status-toggle'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(enabled));
  });

  it('legacy 412: a target or endpoint the kernel masked reads as hidden, never as the mask', () => {
    renderPanel(
      scriptedHttp({}),
      gateInstance({
        target: SECRET_FIELD_MASK,
        endpoint: `https://gate.example/${SECRET_FIELD_MASK}`,
      }),
    );
    expect(screen.getAllByText('地址带有凭据，已隐藏')).toHaveLength(2);
    expect(document.body.textContent).not.toContain(SECRET_FIELD_MASK);
  });

  it('renders health and status as chips, and the trust control only for an mcp instance', () => {
    const http = scriptedHttp({});
    renderPanel(http, gateInstance({ health: 'unreachable', status: 'enabled' }));
    expect(screen.getByTestId('gate-instance-detail-health').textContent).toContain('不可达');
    expect(screen.getByTestId('gate-instance-detail-status').textContent).toContain('已启用');
    expect(screen.getByTestId('gate-instance-trust-toggle')).toBeTruthy();
    cleanup();
    renderPanel(http, gateInstance({ transportKind: 'http', connector: 'http' }));
    expect(screen.queryByTestId('gate-instance-trust-toggle')).toBeNull();
  });

  it('marks an mcp instance vetted through update_gate_instance{trust}', async () => {
    const vetted = gateInstance({ trust: 'vetted' });
    const http = scriptedHttp({
      update_gate_instance: (params) => {
        expect(params).toEqual({ gateId: 'gate-1', trust: 'vetted' });
        return vetted;
      },
    });
    const { onChanged } = renderPanel(http, gateInstance());
    fireEvent.click(screen.getByTestId('gate-instance-trust-toggle'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(vetted));
  });

  it('test connection posts test_gate_instance and shows the result; a failure shows inline', async () => {
    let attempt = 0;
    const http = scriptedHttp({
      test_gate_instance: () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            gateId: 'gate-1',
            health: 'ok',
            describedOperationCount: 4,
            checkedAt: '2026-09-11T00:00:00.000Z',
          };
        }
        throw new HttpError('capability_error', 'no such gate', 'gate_not_found');
      },
    });
    renderPanel(http, gateInstance());
    fireEvent.click(screen.getByTestId('gate-instance-test'));
    const result = await screen.findByTestId('gate-instance-test-result');
    expect(result.textContent).toContain('4');
    // The result renders right after the button that produced it, not up in the metadata block.
    const button = screen.getByTestId('gate-instance-test');
    expect(button.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId('gate-instance-test-no-reason')).toBeNull();
    fireEvent.click(screen.getByTestId('gate-instance-test'));
    await waitFor(() => expect(screen.getByText(/找不到该门实例/)).toBeTruthy());
  });

  it('an unhealthy test result says what the health value means and where to look', async () => {
    const http = scriptedHttp({
      test_gate_instance: () => ({
        gateId: 'gate-1',
        health: 'unreachable',
        describedOperationCount: null,
        checkedAt: '2026-09-11T00:00:00.000Z',
      }),
    });
    renderPanel(http, gateInstance());
    fireEvent.click(screen.getByTestId('gate-instance-test'));
    const note = await screen.findByTestId('gate-instance-test-no-reason');
    expect(note.textContent).toContain('连不上这个门');
    expect(note.textContent).toContain('日志');
  });

  it('a gate that refuses some of its own Operations: which, where to fix it, and what a test finds now (legacy 1185)', async () => {
    let found: Record<string, unknown> = {
      health: 'misconfigured',
      unusableOperations: ['host.disk'],
    };
    const http = scriptedHttp({
      test_gate_instance: () => ({
        gateId: 'gate-1',
        describedOperationCount: 12,
        checkedAt: '2026-09-11T00:00:00.000Z',
        ...found,
      }),
    });
    const names = () =>
      screen.queryAllByTestId('gate-instance-unusable-operations-name').map((n) => n.textContent);
    const all = Array.from({ length: 10 }, (_, i) => `host.op_${i}`);
    const { onChanged } = renderPanel(
      http,
      gateInstance({
        transportKind: 'ssh',
        operationCount: 12,
        health: 'misconfigured',
        unusableOperations: all,
      }),
    );
    expect(screen.getByTestId('gate-instance-detail-health').textContent).toBe('配置不全');
    expect(names()).toEqual(all.slice(0, 8));
    const notice = screen.getByTestId('gate-instance-unusable-operations');
    expect(notice.textContent).toContain('不放行下面 10 个操作');
    // The rest unfold: each needs a rule of its own.
    const more = screen.getByTestId('gate-instance-unusable-operations-more');
    expect(more.textContent).toBe('另有 2 个');
    fireEvent.click(more);
    expect(names()).toEqual(all);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(more);
    expect(names()).toEqual(all.slice(0, 8));
    expect(notice.textContent).toContain('GATE_SSH_POLICY_FILE');
    expect(notice.textContent).toContain('其余操作不受影响');

    // One rule added: the test's answer replaces the last heartbeat's, on the row too.
    fireEvent.click(screen.getByTestId('gate-instance-test'));
    expect(await screen.findByTestId('gate-instance-test-misconfigured')).toBeTruthy();
    expect(names()).toEqual(['host.disk']);
    expect(screen.queryByTestId('gate-instance-test-no-reason')).toBeNull();

    found = { health: 'ok' };
    fireEvent.click(screen.getByTestId('gate-instance-test'));
    await waitFor(() =>
      expect(screen.queryByTestId('gate-instance-unusable-operations')).toBeNull(),
    );
    expect(screen.getByTestId('gate-instance-detail-health').textContent).toBe('健康');
    expect(onChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ gateId: 'gate-1', health: 'ok', operationCount: 12 }),
    );
    expect(onChanged.mock.lastCall?.[0].unusableOperations).toBeUndefined();
  });

  it('hosted + shared: shows the definition, the 5-minute token button and delete; delete posts delete_gate_instance', async () => {
    const http = scriptedHttp({
      delete_gate_instance: (params) => {
        expect(params).toEqual({ gateId: 'gate-h' });
        return { gateId: 'gate-h', deleted: true };
      },
    });
    const { onDeleted } = renderPanel(
      http,
      gateInstance({
        gateId: 'gate-h',
        connector: 'http',
        transportKind: 'http',
        hosted: true,
        definition: {
          transportKind: 'http',
          target: 'https://billing.internal',
          credentialMode: 'shared',
          manifestSource: 'https://billing.internal/openapi.json',
        },
      }),
    );
    const definition = screen.getByTestId('gate-instance-hosted-definition');
    expect(definition.textContent).toContain('共享');
    // Legacy sweep (console batch, 2026-10-16): the hosted transport reads as its label.
    expect(within(definition).getByTestId('gate-instance-hosted-transport').textContent).toBe(
      'HTTP',
    );
    expect(within(definition).getByTestId('gate-credential-token-button')).toBeTruthy();
    fireEvent.click(screen.getByTestId('gate-instance-delete'));
    // R-46: irreversible — states the credential loss, needs the gate id retyped + acknowledged.
    const confirm = await screen.findByTestId('gate-instance-delete-confirm');
    expect(confirm.getAttribute('data-tier')).toBe('irreversible');
    expect(confirm.textContent).toContain('销毁共享凭证');
    expect(http.calls.some((call) => call.name === 'delete_gate_instance')).toBe(false);
    fireEvent.change(within(confirm).getByTestId('confirm-typed-name'), {
      target: { value: 'gate-h' },
    });
    fireEvent.click(within(confirm).getByTestId('confirm-acknowledge'));
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('gate-h'));
  });

  it('UX acceptance of #715 (P3-4): a hosted instance not enabled yet says what comes next at the top; a preset one names its preset as the manifest source', () => {
    const http = scriptedHttp({});
    const definition = {
      transportKind: 'http',
      target: 'https://kb.example.com',
      credentialMode: 'shared',
      manifestSource: null,
      preset: 'ragflow',
    } as const;
    const preset = gateInstance({
      gateId: 'ragflow',
      connector: 'ragflow',
      transportKind: 'http',
      hosted: true,
      lastSeenAt: null,
      definition,
    });
    renderPanel(http, preset);
    const steps = screen.getByTestId('gate-instance-next-steps');
    expect(
      within(steps)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      '门宿主接管：创建后，门宿主下一轮拉取定义时自动完成。',
      '录入共享凭证：在下面「编辑」里的「录入共享凭证」。',
      '启用：在下面「编辑」里点「启用」，之后工作区才能从平台目录启用它。',
    ]);
    expect(within(steps).getByTestId('gate-instance-next-steps-now').textContent).toContain(
      '等门宿主接管',
    );
    // It comes before the drawer's sections.
    expect(
      steps.compareDocumentPosition(screen.getByTestId('gate-instance-hosted-definition')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByTestId('gate-instance-hosted-preset').textContent).toMatch(
      /^接入预设 ragflow：Operation 随预设下发，不从目标导入$/,
    );
    cleanup();

    renderPanel(http, { ...preset, lastSeenAt: '2026-10-23T00:00:00.000Z' });
    expect(screen.getByTestId('gate-instance-next-steps-now').textContent).toContain(
      '门宿主已接管。还没录入共享凭证的话先录入，然后启用。',
    );
    cleanup();

    renderPanel(http, {
      ...preset,
      lastSeenAt: '2026-10-23T00:00:00.000Z',
      definition: { ...definition, credentialMode: 'connected_account' },
    });
    expect(screen.getByTestId('gate-instance-next-steps').textContent).not.toContain(
      '录入共享凭证',
    );
    expect(screen.getByTestId('gate-instance-next-steps-now').textContent).toContain(
      '每个成员在工作区里各自录入',
    );
    cleanup();

    renderPanel(http, { ...preset, lastSeenAt: '2026-10-23T00:00:00.000Z', status: 'enabled' });
    expect(screen.queryByTestId('gate-instance-next-steps')).toBeNull();
  });

  it('R-46: delete is disabled, with the reason, while a workspace still has the instance enabled', () => {
    const http = scriptedHttp({});
    renderPanel(
      http,
      gateInstance({
        gateId: 'gate-h',
        connector: 'http',
        transportKind: 'http',
        hosted: true,
        enabledWorkspaceCount: 2,
        definition: {
          transportKind: 'http',
          target: 'https://billing.internal',
          credentialMode: 'shared',
          manifestSource: 'https://billing.internal/openapi.json',
        },
      }),
    );
    expect(screen.getByTestId('gate-instance-delete').hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('gate-instance-delete-blocked').textContent).toContain(
      '2 个工作区启用着这个实例',
    );
  });

  it('renames through update_gate_instance{displayName} only when the name changed', async () => {
    const renamed = gateInstance({ displayName: 'Docker staging' });
    const http = scriptedHttp({
      update_gate_instance: (params) => {
        expect(params).toEqual({ gateId: 'gate-1', displayName: 'Docker staging' });
        return renamed;
      },
    });
    const { onChanged } = renderPanel(http, gateInstance());
    const save = screen.getByRole('button', { name: '保存' });
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText(/名称/), {
      target: { value: 'Docker staging' },
    });
    fireEvent.click(save);
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(renamed));
  });

  // S6-C §5.6 instance → connection link: the count from the wire, plus this session's own
  // workspace link when `list_available_gate_instances` says it enabled the instance.
  it('lists the workspaces using it with the current workspace’s Gatekeeper chip linking to 系统接入', async () => {
    const http = scriptedHttp({
      list_available_gate_instances: () => ({
        items: [
          {
            gateId: 'gate-1',
            connector: 'docker',
            displayName: 'Docker prod',
            transportKind: 'mcp',
            target: 'docker://prod',
            status: 'enabled',
            trust: 'byo',
            health: 'ok',
            operationCount: 1,
            gatekeeperId: 'gk-7',
          },
        ],
      }),
    });
    renderPanel(http, gateInstance({ status: 'enabled', enabledWorkspaceCount: 2 }));
    const section = screen.getByTestId('gate-instance-workspaces');
    expect(section.textContent).toContain('2 个工作区已启用');
    const chip = await within(section).findByTestId('gate-instance-own-gatekeeper');
    expect(chip.getAttribute('data-ref-id')).toBe('gk-7');
    expect(chip.querySelector('a')?.getAttribute('href')).toBe('#/govern/systems/gk-7');
    expect(within(section).getByTestId('gate-instance-systems-link').getAttribute('href')).toBe(
      '#/govern/systems',
    );
  });

  it('the workspace read failing (platform-only session, 403) leaves only the count and the link', async () => {
    const http = scriptedHttp({
      list_available_gate_instances: () => {
        throw new HttpError('capability_error', 'no workspace', 'forbidden');
      },
    });
    renderPanel(http, gateInstance({ enabledWorkspaceCount: 0 }));
    const section = screen.getByTestId('gate-instance-workspaces');
    await waitFor(() =>
      expect(http.calls.some((call) => call.name === 'list_available_gate_instances')).toBe(true),
    );
    expect(section.textContent).toContain('还没有工作区启用它');
    expect(within(section).queryByTestId('gate-instance-own-workspace')).toBeNull();
    expect(within(section).getByTestId('gate-instance-systems-link')).toBeTruthy();
  });

  it('S8 W4-C (ui-audit PI3): lists the enabling workspaces by name when the wire carries them, and notes any left out of a truncated list', () => {
    const http = scriptedHttp({});
    renderPanel(
      http,
      gateInstance({
        enabledWorkspaceCount: 4,
        enablingWorkspaces: [
          { id: 'ws-1', name: 'Acme' },
          { id: 'ws-2', name: 'Beta' },
        ],
      }),
    );
    const section = screen.getByTestId('gate-instance-workspaces');
    const list = within(section).getByTestId('gate-instance-enabling-workspaces');
    expect(list.textContent).toContain('Acme');
    expect(list.textContent).toContain('Beta');
    expect(section.textContent).toContain('另有 2 个未列出');
  });

  it('renders the transport kind and Operation table headers through the language switcher, never a raw enum or English-only header', () => {
    const http = scriptedHttp({});
    renderPanel(http, gateInstance({ transportKind: 'cli' }));
    const detail = screen.getByTestId('gate-instance-detail');
    expect(detail.textContent).toContain('CLI');
    const table = screen.getByTestId('gate-instance-operations-table');
    expect(table.textContent).toContain('影响级');
    expect(table.textContent).toContain('提示');
  });
  // R-18 (decision D-18): a decided gate's changed re-announce waits for an administrator.
  describe('held announced manifest (R-18)', () => {
    const pendingManifest = {
      digest: 'd'.repeat(64),
      announcedAt: '2026-10-02T08:00:00.000Z',
      operationCount: 2,
      added: [
        {
          name: 'container_remove',
          mode: 'execute' as const,
          blastRadius: 'high',
          autoApprovable: false,
          readOnlyHint: null,
          destructiveHint: true,
          idempotentHint: null,
        },
      ],
      removed: [],
      changed: [
        {
          name: 'container_restart',
          before: governanceFields({
            mode: 'execute' as const,
            blastRadius: 'medium' as const,
            autoApprovable: false,
          }),
          after: governanceFields({
            mode: 'execute' as const,
            blastRadius: 'low' as const,
            autoApprovable: true,
          }),
          direction: 'loosened' as const,
          otherChangedFields: ['binding'],
        },
      ],
      refusedOperations: ['container_restart'],
    };

    it('legacy 223: lists the workspaces the gate refuses until they align, and how many more', () => {
      renderPanel(
        scriptedHttp({}),
        gateInstance({
          status: 'enabled',
          pendingManifest: null,
          awaitingWorkspaces: [
            { id: 'ws-a', name: 'Alpha', operations: ['container_list', 'container_restart'] },
            { id: 'ws-b', name: 'Beta', operations: ['container_restart'] },
          ],
          awaitingWorkspaceCount: 5,
        }),
      );
      const notice = screen.getByTestId('gate-instance-awaiting-workspaces');
      expect(notice.textContent).toContain(
        '5 个工作区还没对齐，门正拒绝它们对下列 Operation 的调用',
      );
      expect(notice.textContent).toContain('点「与门公告对齐」，再到「能力目录」发布打开的修订');
      expect(notice.textContent).toContain('平台这里替不了他们');
      const rows = screen.getAllByTestId('gate-instance-awaiting-workspace');
      expect(rows.map((row) => row.textContent)).toEqual([
        'Alpha：container_list、container_restart',
        'Beta：container_restart',
      ]);
      expect(screen.getByTestId('gate-instance-awaiting-unlisted').textContent).toBe(
        '另有 3 个工作区未列出。',
      );
    });

    it('legacy 223: says nothing when every workspace has aligned, or the kernel predates the field', () => {
      renderPanel(
        scriptedHttp({}),
        gateInstance({ status: 'enabled', awaitingWorkspaces: [], awaitingWorkspaceCount: 0 }),
      );
      expect(screen.queryByTestId('gate-instance-awaiting-workspaces')).toBeNull();
      cleanup();
      renderPanel(scriptedHttp({}), gateInstance({ status: 'enabled' }));
      expect(screen.queryByTestId('gate-instance-awaiting-workspaces')).toBeNull();
    });

    it('renders nothing when nothing is held', () => {
      renderPanel(scriptedHttp({}), gateInstance({ status: 'enabled', pendingManifest: null }));
      expect(screen.queryByTestId('gate-instance-pending-manifest')).toBeNull();
    });

    it('lists added / changed Operations old → new and adopts exactly the shown digest on confirm', async () => {
      const adopted = gateInstance({ status: 'enabled', pendingManifest: null, operationCount: 2 });
      const http = scriptedHttp({
        confirm_gate_manifest: (params) => {
          expect(params).toEqual({ gateId: 'gate-1', digest: 'd'.repeat(64) });
          return adopted;
        },
      });
      const { onChanged } = renderPanel(http, gateInstance({ status: 'enabled', pendingManifest }));
      const block = screen.getByTestId('gate-instance-pending-manifest');
      expect(block.textContent).toContain('container_remove');
      expect(block.textContent).toContain('container_restart：影响级');
      // Field names read as words, never the manifest's own key.
      expect(block.textContent).toContain('调用目标');
      expect(block.textContent).not.toContain('binding');
      // Legacy K: the gate already runs what it announced, so the notice says calls are refused.
      expect(screen.getByTestId('gate-instance-pending-manifest-notice').textContent).toContain(
        '门已经在按新清单运行。采用、并让启用它的工作区对齐和发布修订之前，对 container_restart 的调用会被拒绝。',
      );

      fireEvent.click(within(block).getByTestId('gate-instance-pending-manifest-review'));
      const confirm = await screen.findByTestId('gate-instance-pending-manifest-confirm');
      expect(http.calls.some((c) => c.name === 'confirm_gate_manifest')).toBe(false);
      // Adds an Operation and loosens one: danger, with what the loosening means.
      expect(within(confirm).getByTestId('confirm-button').className).toContain('text-danger');
      expect(
        within(confirm).getByTestId('gate-instance-pending-manifest-loosens').textContent,
      ).toContain('container_restart');
      expect(within(confirm).getByTestId('governance-diff-list-item').dataset.direction).toBe(
        'loosened',
      );
      fireEvent.click(within(confirm).getByTestId('confirm-button'));
      await waitFor(() => expect(onChanged).toHaveBeenCalledWith(adopted));
    });

    it('legacy K: the adopt confirm names the workspaces that must align and publish afterwards', async () => {
      renderPanel(
        scriptedHttp({}),
        gateInstance({
          status: 'enabled',
          pendingManifest,
          enabledWorkspaceCount: 3,
          enablingWorkspaces: [
            { id: 'ws-1', name: '仓储' },
            { id: 'ws-2', name: '财务' },
          ],
        }),
      );
      fireEvent.click(screen.getByTestId('gate-instance-pending-manifest-review'));
      const confirm = await screen.findByTestId('gate-instance-pending-manifest-confirm');
      expect(
        within(confirm).getByTestId('gate-instance-pending-manifest-workspaces').textContent,
      ).toBe(
        '采用后，仓储、财务 等 3 个工作区需要到「系统与授权」对齐并发布修订，对 container_restart 的调用才会恢复。',
      );
    });

    it('legacy K: a held change that refuses nothing says it takes no effect until adopted, and names no workspaces', async () => {
      renderPanel(
        scriptedHttp({}),
        gateInstance({
          status: 'enabled',
          pendingManifest: { ...pendingManifest, refusedOperations: [] },
          enabledWorkspaceCount: 1,
          enablingWorkspaces: [{ id: 'ws-1', name: '仓储' }],
        }),
      );
      expect(screen.getByTestId('gate-instance-pending-manifest-notice').textContent).toContain(
        '采用之前不生效',
      );
      fireEvent.click(screen.getByTestId('gate-instance-pending-manifest-review'));
      const confirm = await screen.findByTestId('gate-instance-pending-manifest-confirm');
      expect(within(confirm).queryByTestId('gate-instance-pending-manifest-workspaces')).toBeNull();
    });

    it('a manifest replaced since the page loaded is refused with its own copy', async () => {
      const http = scriptedHttp({
        confirm_gate_manifest: () => {
          throw new HttpError('capability_error', 'newer manifest', 'manifest_changed');
        },
      });
      renderPanel(http, gateInstance({ status: 'enabled', pendingManifest }));
      fireEvent.click(screen.getByTestId('gate-instance-pending-manifest-review'));
      const confirm = await screen.findByTestId('gate-instance-pending-manifest-confirm');
      fireEvent.click(within(confirm).getByTestId('confirm-button'));
      const error = await within(confirm).findByTestId('confirm-error');
      expect(error.textContent).toContain('门的清单在你查看之后变了');
    });
  });
});
