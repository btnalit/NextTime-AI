// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import type { AgentPolicy, AgentProfile } from '../lib/agent-profile.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { HttpError } from '../lib/http-client.js';
import { AgentProfilePage } from './AgentProfilePage.js';

afterEach(cleanup);

const WORKSPACE = {
  id: 'ws-1',
  name: 'Acme',
  createdAt: '2026-01-01T00:00:00Z',
  principalCount: 2,
  gatekeeperCount: 1,
  caller: { id: 'p-1', role: 'member', displayName: 'Bob', kind: 'human' },
};

function profile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    principalId: 'p-1',
    model: null,
    excludedSkills: [],
    excludedGatekeepers: [],
    excludedWorkerDefinitions: [],
    promptAddendum: null,
    autoApproveLow: null,
    updatedAt: '2026-09-01T00:00:00Z',
    updatedBy: 'p-1',
    availableGatekeepers: [],
    effective: {
      model: 'anthropic/claude',
      enabledSkills: [],
      enabledGatekeepers: [],
      enabledWorkerDefinitions: [],
      promptAddendum: '',
      autoApproveLow: false,
    },
    ...overrides,
  };
}

function policy(overrides: Partial<AgentPolicy> = {}): AgentPolicy {
  return {
    workspaceId: 'ws-1',
    allowedModels: [],
    defaultModel: 'anthropic/claude',
    memberCanEditProfile: true,
    maxPromptAddendumChars: 500,
    allowedSkills: [],
    allowedGatekeepers: [],
    allowMemberAutoApproveLow: true,
    updatedAt: '2026-09-01T00:00:00Z',
    updatedBy: 'owner-1',
    ...overrides,
  };
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  const base: Record<string, (params: unknown) => unknown> = {
    get_workspace: () => WORKSPACE,
    list_models: () => ({
      items: [{ id: 'anthropic/claude', provider: 'anthropic', model: 'claude' }],
    }),
    list_skills: () => ({ items: [] }),
    list_gatekeepers: () => ({ items: [] }),
    list_worker_definitions: () => ({ items: [] }),
    list_principals: () => ({ items: [] }),
    get_agent_policy: () => policy(),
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

/** Legacy 816: the page's second `get_agent_profile` read, the one that asks for the gates' health. */
function isHealthRead(params: unknown): boolean {
  return (params as { includeGateHealth?: boolean } | undefined)?.includeGateHealth === true;
}

function renderPage(http: CapabilityCaller) {
  return render(
    <PermissionsProvider>
      <AgentProfilePage http={http} />
    </PermissionsProvider>,
  );
}

describe('AgentProfilePage', () => {
  it('design review P1-6 / P2-7: the header names the workspace and who last changed its policy, and when', async () => {
    const http = scriptedHttp({
      get_agent_profile: () => profile(),
      resolve_refs: (params) => ({
        items: (params as { ids: readonly string[] }).ids.map((id) => ({
          id,
          kind: 'principal',
          name: id === 'owner-1' ? '林舟' : undefined,
          typeName: 'human',
        })),
      }),
    });
    renderPage(http);
    const line = await screen.findByTestId('agent-policy-changed');
    expect(line.textContent).toContain('工作区策略上次由');
    await waitFor(() => expect(line.textContent).toContain('林舟'));
    expect(line.querySelector('time')?.getAttribute('dateTime')).toBe('2026-09-01T00:00:00Z');
    expect((await screen.findByTestId('settings-workspace-context')).textContent).toContain(
      WORKSPACE.name,
    );
  });

  it('a fresh workspace whose policy nobody changed yet (null author and time) opens without the line', async () => {
    const http = scriptedHttp({
      get_agent_profile: () => profile(),
      get_agent_policy: () => policy({ updatedAt: null, updatedBy: null }),
    });
    renderPage(http);
    expect(await screen.findByTestId('agent-profile-effective')).toBeTruthy();
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_agent_policy')).toBe(true));
    expect(screen.queryByTestId('agent-policy-changed')).toBeNull();
  });

  it('B3: the effective panel renders gatekeeper / worker-definition ids as named RefChips from the lists it already loads', async () => {
    const http = scriptedHttp({
      get_agent_profile: () =>
        profile({
          availableGatekeepers: [{ gatekeeperId: 'gk-1', granted: true, inUse: true }],
          effective: {
            model: 'anthropic/claude',
            enabledSkills: [],
            enabledGatekeepers: ['gk-1'],
            enabledWorkerDefinitions: ['wd-1'],
            promptAddendum: '',
            autoApproveLow: false,
          },
        }),
      list_gatekeepers: () => ({
        items: [{ id: 'gk-1', name: 'docker-prod', kind: 'http', status: 'active' }],
      }),
      list_worker_definitions: () => ({
        items: [
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
          },
        ],
      }),
    });
    renderPage(http);
    const effective = await screen.findByTestId('agent-profile-effective');
    const gate = effective.querySelector('[data-ref-kind="gatekeeper"]');
    expect(gate?.getAttribute('data-ref-id')).toBe('gk-1');
    await waitFor(() => expect(gate?.textContent).toContain('docker-prod'));
    await waitFor(() =>
      expect(effective.querySelector('[data-ref-kind="workerDefinition"]')?.textContent).toContain(
        'Fixer',
      ),
    );
  });

  it('renders the effective panel and a form pre-filled from the profile', async () => {
    const http = scriptedHttp({
      get_agent_profile: () => profile({ model: 'anthropic/claude' }),
    });
    renderPage(http);

    const effective = await screen.findByTestId('agent-profile-effective');
    expect(within(effective).getByText('anthropic/claude')).toBeTruthy();

    const form = await screen.findByTestId('agent-profile-form');
    expect(within(form).getByRole('combobox', { name: /模型/ })).toHaveProperty(
      'value',
      'anthropic/claude',
    );
  });

  it('bugfix (PR #324 review): 模型 row says "继承工作区默认 · <model>" when the profile has no override', async () => {
    const http = scriptedHttp({
      get_agent_profile: () =>
        profile({
          model: null,
          effective: {
            model: 'anthropic/claude',
            enabledSkills: [],
            enabledGatekeepers: [],
            enabledWorkerDefinitions: [],
            promptAddendum: '',
            autoApproveLow: false,
          },
        }),
    });
    renderPage(http);
    const effective = await screen.findByTestId('agent-profile-effective');
    expect(within(effective).getByText(/继承工作区默认/)).toBeTruthy();
    expect(within(effective).getByText(/anthropic\/claude/)).toBeTruthy();
  });

  it('bugfix (PR #324 review): 模型 row never renders blank, even when the workspace has no resolved default model', async () => {
    const http = scriptedHttp({
      get_agent_profile: () =>
        profile({
          model: null,
          effective: {
            model: '',
            enabledSkills: [],
            enabledGatekeepers: [],
            enabledWorkerDefinitions: [],
            promptAddendum: '',
            autoApproveLow: false,
          },
        }),
    });
    renderPage(http);
    const effective = await screen.findByTestId('agent-profile-effective');
    expect(
      within(effective)
        .getByText(/继承工作区默认/)
        .textContent?.trim(),
    ).not.toBe('');
  });

  it('renders a get_agent_profile not_found as an ordinary error banner (B6: the "not live yet" branch is gone)', async () => {
    const http = scriptedHttp({
      get_agent_profile: () =>
        Promise.reject(new HttpError('capability_error', 'no handler', 'not_found')),
    });
    renderPage(http);
    await screen.findByTestId('agent-profile-error');
  });

  it('save sends the full state: null for inherited scalars, [] for "exclude nothing" — and leaves an untouched autoApproveLow out (R-21: inherit never becomes explicit)', async () => {
    const http = scriptedHttp({
      get_agent_profile: () => profile(),
      set_agent_profile: () => profile(),
    });
    renderPage(http);
    const form = await screen.findByTestId('agent-profile-form');
    fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'set_agent_profile')).toBe(true));
    expect(http.calls.find((c) => c.name === 'set_agent_profile')?.params).toEqual({
      principalId: 'p-1',
      model: null,
      excludedSkills: [],
      excludedGatekeepers: [],
      excludedWorkerDefinitions: [],
      promptAddendum: null,
    });
  });

  it('R-21 / D-16: unticking auto-approve sends false; ticking a stored false sends null (follow the workspace), never true', async () => {
    const savedParams = () =>
      http.calls.filter((c) => c.name === 'set_agent_profile').map((c) => c.params);
    let current = profile({
      effective: { ...profile().effective, autoApproveLow: true },
    });
    const http = scriptedHttp({
      get_agent_profile: () => current,
      set_agent_profile: (params) => {
        const next = (params as { autoApproveLow?: boolean | null }).autoApproveLow;
        current = profile({
          autoApproveLow: next ?? null,
          effective: { ...profile().effective, autoApproveLow: next !== false },
        });
        return current;
      },
    });
    renderPage(http);
    const form = await screen.findByTestId('agent-profile-form');
    const checkbox = within(screen.getByTestId('agent-profile-auto-approve-low')).getByRole(
      'checkbox',
    ) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);

    fireEvent.click(checkbox);
    fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
    await waitFor(() => expect(savedParams()).toHaveLength(1));
    expect(savedParams()[0]).toMatchObject({ autoApproveLow: false });

    fireEvent.click(checkbox);
    fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
    await waitFor(() => expect(savedParams()).toHaveLength(2));
    expect(savedParams()[1]).toMatchObject({ autoApproveLow: null });
  });

  it('R-21 / D-16: a policy that forbids it shows the enforced off value, disabled, and a save never sends it — no lock-out on a stored true', async () => {
    const http = scriptedHttp({
      get_agent_policy: () => policy({ allowMemberAutoApproveLow: false }),
      get_agent_profile: () => profile({ autoApproveLow: true }),
      set_agent_profile: () => profile({ autoApproveLow: true }),
    });
    renderPage(http);
    const form = await screen.findByTestId('agent-profile-form');
    const option = await screen.findByTestId('agent-profile-auto-approve-low');
    await waitFor(() => expect(option.textContent).toContain('强制'));
    const checkbox = within(option).getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(true);
    fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'set_agent_profile')).toBe(true));
    expect(http.calls.find((c) => c.name === 'set_agent_profile')?.params).not.toHaveProperty(
      'autoApproveLow',
    );
  });

  it('console redesign D1: granted systems are listed ticked; unticking one saves it as an exclusion', async () => {
    const http = scriptedHttp({
      get_agent_profile: () =>
        profile({
          availableGatekeepers: [
            { gatekeeperId: 'gk-docker', granted: true, inUse: true },
            { gatekeeperId: 'gk-ragflow', granted: true, inUse: true },
          ],
          effective: {
            model: 'anthropic/claude',
            enabledSkills: [],
            enabledGatekeepers: ['gk-docker', 'gk-ragflow'],
            enabledWorkerDefinitions: [],
            promptAddendum: '',
            autoApproveLow: false,
          },
        }),
      list_gatekeepers: () => ({
        items: [
          { id: 'gk-docker', name: 'docker', kind: 'http', status: 'active' },
          { id: 'gk-ragflow', name: 'ragflow', kind: 'http', status: 'active' },
          { id: 'gk-not-granted', name: 'not-granted', kind: 'http', status: 'active' },
        ],
      }),
      set_agent_profile: (params) => {
        expect((params as { excludedGatekeepers: string[] }).excludedGatekeepers).toEqual([
          'gk-docker',
        ]);
        return profile();
      },
    });
    renderPage(http);
    const gates = await screen.findByTestId('agent-profile-gatekeepers');
    const ragflow = await within(gates).findByRole('checkbox', { name: /^ragflow/ });
    const docker = within(gates).getByRole('checkbox', { name: /^docker/ });
    expect(ragflow).toHaveProperty('checked', true);
    expect(docker).toHaveProperty('checked', true);
    // Only what the kernel offers (`availableGatekeepers`) is listed — a workspace system that is
    // neither granted nor readable (e.g. every Operation platform-disabled) is not.
    expect(within(gates).queryByRole('checkbox', { name: /^not-granted/ })).toBeNull();

    fireEvent.click(docker);
    const form = screen.getByTestId('agent-profile-form');
    fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'set_agent_profile')).toBe(true));
  });

  it('leftover 98: a system readable without a Grant is listed as 只读（未授权）, a granted one as 读写（已授权）; unticking the ungranted one excludes it', async () => {
    const http = scriptedHttp({
      get_agent_profile: () =>
        profile({
          availableGatekeepers: [
            { gatekeeperId: 'gk-docker', granted: true, inUse: true },
            { gatekeeperId: 'gk-ragflow', granted: false, inUse: true },
          ],
          effective: {
            model: 'anthropic/claude',
            enabledSkills: [],
            enabledGatekeepers: ['gk-docker'],
            enabledWorkerDefinitions: [],
            promptAddendum: '',
            autoApproveLow: false,
          },
        }),
      list_gatekeepers: () => ({
        items: [
          { id: 'gk-docker', name: 'docker', kind: 'http', status: 'active' },
          { id: 'gk-ragflow', name: 'ragflow', kind: 'http', status: 'active' },
        ],
      }),
      set_agent_profile: () => profile(),
    });
    renderPage(http);
    const gates = await screen.findByTestId('agent-profile-gatekeepers');
    const ragflow = await within(gates).findByRole('checkbox', { name: /^ragflow/ });
    const docker = within(gates).getByRole('checkbox', { name: /^docker/ });
    expect(ragflow.closest('label')?.textContent).toContain('只读（未授权）');
    expect(docker.closest('label')?.textContent).toContain('读写（已授权）');
    expect(ragflow).toHaveProperty('checked', true);

    // The effective panel lists both systems in use, the ungranted one tagged 只读.
    const effective = screen.getByTestId('agent-profile-effective');
    const chips = effective.querySelectorAll('[data-ref-kind="gatekeeper"]');
    expect([...chips].map((chip) => chip.getAttribute('data-ref-id'))).toEqual([
      'gk-docker',
      'gk-ragflow',
    ]);
    expect(within(effective).getAllByText('只读')).toHaveLength(1);

    fireEvent.click(ragflow);
    const form = screen.getByTestId('agent-profile-form');
    fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'set_agent_profile')).toBe(true));
    const saved = http.calls.find((c) => c.name === 'set_agent_profile')?.params as {
      excludedGatekeepers: string[];
    };
    expect(saved.excludedGatekeepers).toEqual(['gk-ragflow']);
  });

  it('legacy 200 / 812 / 816: each system — platform or self-connected — carries its health in the checklist and the effective panel, a healthy one 健康 too; one with no health carries none', async () => {
    const http = scriptedHttp({
      get_agent_profile: () =>
        profile({
          availableGatekeepers: [
            // A platform gate's stored health.
            { gatekeeperId: 'gk-down', granted: true, inUse: true, health: 'unreachable' },
            { gatekeeperId: 'gk-up', granted: false, inUse: true, health: 'ok' },
            // A gate the workspace connected itself, probed live by the kernel.
            { gatekeeperId: 'gk-self', granted: true, inUse: true, health: 'unauthorized' },
            { gatekeeperId: 'gk-none', granted: true, inUse: true },
          ],
        }),
      list_gatekeepers: () => ({
        items: [
          { id: 'gk-down', name: 'stock', kind: 'http', status: 'active' },
          { id: 'gk-up', name: 'crm', kind: 'http', status: 'active' },
          { id: 'gk-self', name: 'local', kind: 'http', status: 'active' },
          { id: 'gk-none', name: 'wiki', kind: 'http', status: 'active' },
        ],
      }),
    });
    renderPage(http);
    const gates = await screen.findByTestId('agent-profile-gatekeepers');
    const down = await within(gates).findByTestId('agent-profile-gatekeepers-health-gk-down');
    expect(down.textContent).toBe('不可达');
    expect(down.closest('label')?.textContent).toContain('stock');
    const self = within(gates).getByTestId('agent-profile-gatekeepers-health-gk-self');
    expect(self.textContent).toBe('凭据被拒');
    expect(self.closest('label')?.textContent).toContain('local');
    // #1429 UX P2-1: a healthy gate is marked too, so every row holds a mark's place.
    expect(within(gates).getByTestId('agent-profile-gatekeepers-health-gk-up').textContent).toBe(
      '健康',
    );
    expect(within(gates).queryByTestId('agent-profile-gatekeepers-health-gk-none')).toBeNull();

    const effective = screen.getByTestId('agent-profile-effective');
    expect(
      within(effective).getByTestId('agent-profile-effective-health-gk-down').textContent,
    ).toBe('不可达');
    expect(
      within(effective).getByTestId('agent-profile-effective-health-gk-self').textContent,
    ).toBe('凭据被拒');
    expect(within(effective).getByTestId('agent-profile-effective-health-gk-up').textContent).toBe(
      '健康',
    );
    expect(within(effective).queryByTestId('agent-profile-effective-health-gk-none')).toBeNull();

    // Legacy 816: the form's read asks for no health; one more read asks for it, and nothing else
    // is read for it.
    const reads = http.calls.filter((c) => c.name === 'get_agent_profile');
    expect(reads.some((read) => read.params === undefined)).toBe(true);
    expect(reads.some((read) => isHealthRead(read.params))).toBe(true);
    expect(http.calls.some((c) => c.name === 'list_available_gate_instances')).toBe(false);
  });

  it('legacy 816: the form shows before the gates are probed, and the health tags follow', async () => {
    let releaseHealth: () => void = () => {};
    const gates = (withHealth: boolean) => [
      {
        gatekeeperId: 'gk-self',
        granted: true,
        inUse: true,
        ...(withHealth ? { health: 'unreachable' as const } : {}),
      },
    ];
    const http = scriptedHttp({
      get_agent_profile: (params) =>
        isHealthRead(params)
          ? // A self-connected gate's probe is slow; the form must not wait for it.
            new Promise((resolve) => {
              releaseHealth = () => resolve(profile({ availableGatekeepers: gates(true) }));
            })
          : profile({ availableGatekeepers: gates(false) }),
      list_gatekeepers: () => ({
        items: [{ id: 'gk-self', name: 'local', kind: 'http', status: 'active' }],
      }),
    });
    renderPage(http);
    const gatesField = await screen.findByTestId('agent-profile-gatekeepers');
    expect(screen.queryByTestId('agent-profile-loading')).toBeNull();
    await within(gatesField).findByText('local');
    expect(gatesField.textContent).toContain('正在检查各系统的连接状态');
    expect(within(gatesField).queryByTestId('agent-profile-gatekeepers-health-gk-self')).toBeNull();
    // #1429 UX P2-1: the row holds the mark's place while the probe is out, in both columns.
    expect(
      within(gatesField).getByTestId('agent-profile-gatekeepers-health-gk-self-checking')
        .textContent,
    ).toBe('检查中');
    expect(screen.getByTestId('agent-profile-effective-health-gk-self-checking').textContent).toBe(
      '检查中',
    );

    await act(async () => releaseHealth());
    const tag = await within(gatesField).findByTestId('agent-profile-gatekeepers-health-gk-self');
    expect(tag.textContent).toBe('不可达');
    expect(gatesField.textContent).not.toContain('正在检查各系统的连接状态');
    expect(screen.queryByTestId('agent-profile-gatekeepers-health-gk-self-checking')).toBeNull();
    expect(screen.queryByTestId('agent-profile-effective-health-gk-self-checking')).toBeNull();
    expect(
      within(screen.getByTestId('agent-profile-effective')).getByTestId(
        'agent-profile-effective-health-gk-self',
      ).textContent,
    ).toBe('不可达');
  });

  it('legacy 816 (#1429 review P3): a failed health read says so and can be retried — no mark is never read as healthy', async () => {
    let healthReads = 0;
    const http = scriptedHttp({
      get_agent_profile: (params) => {
        if (!isHealthRead(params)) {
          return profile({
            availableGatekeepers: [{ gatekeeperId: 'gk-self', granted: true, inUse: true }],
          });
        }
        healthReads += 1;
        if (healthReads === 1) throw new Error('probe read failed');
        return profile({
          availableGatekeepers: [
            { gatekeeperId: 'gk-self', granted: true, inUse: true, health: 'unreachable' },
          ],
        });
      },
      list_gatekeepers: () => ({
        items: [{ id: 'gk-self', name: 'local', kind: 'http', status: 'active' }],
      }),
    });
    renderPage(http);
    const gatesField = await screen.findByTestId('agent-profile-gatekeepers');
    const error = await within(gatesField).findByTestId('agent-profile-gate-health-error');
    expect(error.textContent).toContain('无法检查各系统的连接状态');
    expect(within(gatesField).queryByTestId('agent-profile-gate-health-pending')).toBeNull();
    expect(screen.queryByTestId('agent-profile-gatekeepers-health-gk-self-checking')).toBeNull();

    fireEvent.click(within(gatesField).getByTestId('agent-profile-gate-health-retry'));
    const tag = await within(gatesField).findByTestId('agent-profile-gatekeepers-health-gk-self');
    expect(tag.textContent).toBe('不可达');
    expect(within(gatesField).queryByTestId('agent-profile-gate-health-error')).toBeNull();
    expect(healthReads).toBe(2);
  });

  it("legacy 812: saving keeps each gate's health — set_agent_profile probes no gate and returns none", async () => {
    const gates = (withHealth: boolean) => [
      {
        gatekeeperId: 'gk-self',
        granted: true,
        inUse: true,
        ...(withHealth ? { health: 'unreachable' as const } : {}),
      },
    ];
    const http = scriptedHttp({
      get_agent_profile: (params) => profile({ availableGatekeepers: gates(isHealthRead(params)) }),
      // The saved profile reads differently (its addendum), so the test can see the save land.
      set_agent_profile: () =>
        profile({
          availableGatekeepers: gates(false),
          effective: { ...profile().effective, promptAddendum: 'saved addendum' },
        }),
      list_gatekeepers: () => ({
        items: [{ id: 'gk-self', name: 'local', kind: 'http', status: 'active' }],
      }),
    });
    renderPage(http);
    const form = await screen.findByTestId('agent-profile-form');
    await screen.findByTestId('agent-profile-gatekeepers-health-gk-self');
    fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'set_agent_profile')).toHaveLength(1),
    );
    await within(screen.getByTestId('agent-profile-effective')).findByText(/saved addendum/);
    expect(screen.getByTestId('agent-profile-gatekeepers-health-gk-self').textContent).toBe(
      '不可达',
    );
    expect(screen.getByTestId('agent-profile-effective-health-gk-self').textContent).toBe('不可达');
  });

  it('#1394 review P3-1: a save made while a reload is still in flight is not undone when that read lands', async () => {
    const before = profile();
    const after = profile({
      effective: { ...profile().effective, promptAddendum: 'saved addendum' },
    });
    let saved = false;
    let releaseStale: () => void = () => {};
    let reads = 0;
    const http = scriptedHttp({
      get_agent_profile: (params) => {
        // Only the form's read (the health read never feeds the form).
        if (isHealthRead(params)) return saved ? after : before;
        reads += 1;
        // The read the remount starts is slow (it waits on the gates' probes) and began before
        // the save, so it answers with the profile from before it.
        if (reads === 2) {
          return new Promise((resolve) => {
            releaseStale = () => resolve(before);
          });
        }
        return saved ? after : before;
      },
      set_agent_profile: () => {
        saved = true;
        return after;
      },
    });
    const first = renderPage(http);
    await screen.findByTestId('agent-profile-form');
    first.unmount();

    renderPage(http);
    const form = await screen.findByTestId('agent-profile-form');
    await waitFor(() => expect(reads).toBe(2));
    fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
    await within(screen.getByTestId('agent-profile-effective')).findByText(/saved addendum/);

    await act(async () => releaseStale());
    await waitFor(() => expect(reads).toBe(3));
    await within(screen.getByTestId('agent-profile-effective')).findByText(/saved addendum/);
  });

  it('with no system granted, the systems field says who has to grant one instead of an empty checklist', async () => {
    const http = scriptedHttp({ get_agent_profile: () => profile() });
    renderPage(http);
    const empty = await screen.findByTestId('agent-profile-gatekeepers-empty');
    expect(empty.textContent).toContain('所有者授权');
  });

  it('a 400 invalid_params on save marks the field in Chinese, the kernel text under 技术细节', async () => {
    const http = scriptedHttp({
      get_agent_profile: () => profile(),
      set_agent_profile: () =>
        Promise.reject(
          new HttpError('capability_error', 'model not in allow-list', 'invalid_params'),
        ),
    });
    renderPage(http);
    const form = await screen.findByTestId('agent-profile-form');
    fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
    await waitFor(() =>
      expect(screen.getByText('这一项没有通过校验，原因见下方「技术细节」。')).toBeTruthy(),
    );
    const raw = screen.getByText('model not in allow-list');
    expect(raw.closest('details.error-details')).not.toBeNull();
  });

  it('narrows the model select to policy.allowedModels when non-empty', async () => {
    const http = scriptedHttp({
      list_models: () => ({
        items: [
          { id: 'anthropic/claude', provider: 'anthropic', model: 'claude' },
          { id: 'openai/gpt', provider: 'openai', model: 'gpt' },
        ],
      }),
      get_agent_policy: () => policy({ allowedModels: ['anthropic/claude'] }),
      get_agent_profile: () => profile(),
    });
    renderPage(http);
    const form = await screen.findByTestId('agent-profile-form');
    const select = within(form).getByRole('combobox', { name: /模型/ }) as HTMLSelectElement;
    await waitFor(() => {
      const values = Array.from(select.options).map((o) => o.value);
      expect(values).toContain('anthropic/claude');
      expect(values).not.toContain('openai/gpt');
    });
  });

  it('P0-1 sweep: a stored model the policy no longer allows shows as itself, not as the first option', async () => {
    const http = scriptedHttp({
      list_models: () => ({
        items: [
          { id: 'anthropic/claude', provider: 'anthropic', model: 'claude' },
          { id: 'openai/gpt', provider: 'openai', model: 'gpt' },
        ],
      }),
      get_agent_policy: () => policy({ allowedModels: ['anthropic/claude'] }),
      get_agent_profile: () => profile({ model: 'openai/gpt' }),
    });
    renderPage(http);
    const form = await screen.findByTestId('agent-profile-form');
    const select = within(form).getByRole('combobox', { name: /模型/ }) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('openai/gpt'));
    expect(select.selectedOptions[0]?.textContent).toContain('已不在可选范围内');
  });

  it('disables the form when workspace policy forbids members from editing their own profile', async () => {
    const http = scriptedHttp({
      get_agent_policy: () => policy({ memberCanEditProfile: false }),
      get_agent_profile: () => profile(),
    });
    renderPage(http);
    await screen.findByTestId('agent-profile-edit-forbidden');
    const form = await screen.findByTestId('agent-profile-form');
    const saveButton = within(form).getByRole('button', {
      name: /保存/,
    }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
  });

  it('a non-owner gets no principal picker: only the owner may read another member’s agent', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 0,
        caller: { id: 'p-2', role: 'operator', displayName: 'Bob', kind: 'human' },
      }),
      list_principals: () => ({ items: [] }),
      get_agent_profile: () => profile({ principalId: 'p-2' }),
    });
    renderPage(http);
    await screen.findByTestId('agent-profile-form');
    expect(screen.queryByLabelText(/查看\/编辑/)).toBeNull();
  });

  it('an owner sees a principal picker and can switch to another principal’s profile', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        createdAt: '2026-01-01T00:00:00Z',
        principalCount: 2,
        gatekeeperCount: 0,
        caller: { id: 'p-1', role: 'owner', displayName: 'Alice', kind: 'human' },
      }),
      list_principals: () => ({
        items: [
          {
            id: 'p-1',
            kind: 'human',
            role: 'owner',
            displayName: 'Alice',
            createdAt: '',
            hasApiKey: true,
          },
          {
            id: 'p-2',
            kind: 'human',
            role: 'member',
            displayName: 'Bob',
            createdAt: '',
            hasApiKey: true,
          },
        ],
      }),
      get_agent_profile: (params) => {
        const principalId = (params as { principalId?: string } | undefined)?.principalId;
        return profile({ principalId: principalId ?? 'p-1' });
      },
    });
    renderPage(http);
    const select = await screen.findByLabelText(/查看\/编辑/);
    fireEvent.change(select, { target: { value: 'p-2' } });

    await waitFor(() =>
      expect(
        http.calls.some(
          (c) =>
            c.name === 'get_agent_profile' &&
            (c.params as { principalId?: string })?.principalId === 'p-2',
        ),
      ).toBe(true),
    );
    // #1394 review P3-2: another member's agent is read with its gates' health too (legacy 816:
    // beside the form's own read).
    const p2Reads = http.calls
      .filter(
        (c) =>
          c.name === 'get_agent_profile' &&
          (c.params as { principalId?: string })?.principalId === 'p-2',
      )
      .map((c) => c.params);
    expect(p2Reads).toContainEqual({ principalId: 'p-2' });
    expect(p2Reads).toContainEqual({ principalId: 'p-2', includeGateHealth: true });
  });
});
