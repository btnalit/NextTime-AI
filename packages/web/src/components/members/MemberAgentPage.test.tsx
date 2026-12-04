// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { MemberAgentPage } from './MemberAgentPage.js';

afterEach(cleanup);

const OWNER: PrincipalRow = {
  id: 'p-owner',
  kind: 'human',
  role: 'owner',
  displayName: 'Alice',
  createdAt: '2026-09-01T00:00:00.000Z',
  hasApiKey: false,
};
const BOB: PrincipalRow = { ...OWNER, id: 'p-bob', role: 'member', displayName: 'Bob' };

function profileOf(principalId: string) {
  return {
    principalId,
    model: null,
    excludedSkills: [],
    excludedGatekeepers: [],
    excludedWorkerDefinitions: [],
    promptAddendum: null,
    autoApproveLow: null,
    updatedAt: '2026-09-01T00:00:00Z',
    updatedBy: principalId,
    availableGatekeepers: [],
    effective: {
      model: 'anthropic/claude',
      enabledSkills: [],
      enabledGatekeepers: [],
      enabledWorkerDefinitions: [],
      promptAddendum: '',
      autoApproveLow: false,
    },
  };
}

function scriptedHttp(
  roster: readonly PrincipalRow[],
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  const handlers: Record<string, (params: unknown) => unknown> = {
    get_workspace: () => ({
      id: 'ws-1',
      name: 'Acme',
      createdAt: '2026-01-01T00:00:00Z',
      principalCount: roster.length,
      gatekeeperCount: 0,
      caller: { id: OWNER.id, role: 'owner', displayName: OWNER.displayName, kind: 'human' },
    }),
    list_principals: () => ({ items: roster }),
    list_models: () => ({
      items: [{ id: 'anthropic/claude', provider: 'anthropic', model: 'claude' }],
    }),
    list_skills: () => ({ items: [] }),
    list_gatekeepers: () => ({ items: [] }),
    list_worker_definitions: () => ({ items: [] }),
    get_agent_policy: () => ({
      workspaceId: 'ws-1',
      allowedModels: [],
      defaultModel: 'anthropic/claude',
      memberCanEditProfile: true,
      maxPromptAddendumChars: 500,
      allowedSkills: [],
      allowedGatekeepers: [],
      allowMemberAutoApproveLow: true,
    }),
    get_agent_profile: (params) =>
      profileOf((params as { principalId?: string } | undefined)?.principalId ?? OWNER.id),
  };
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function renderPage(http: CapabilityCaller, principalId: string) {
  return render(
    <PermissionsProvider>
      <MemberAgentPage http={http} principalId={principalId} />
    </PermissionsProvider>,
  );
}

/** Console redesign batch 5 (refactor plan §4.2): an owner's view of another member's agent,
 *  opened from that member — the same form as 我的智能体. */
describe('MemberAgentPage (batch 5)', () => {
  it('names the member and reads and edits their agent, gates’ health included', async () => {
    const http = scriptedHttp([OWNER, BOB]);
    renderPage(http, BOB.id);
    expect(await screen.findByRole('heading', { level: 1, name: 'Bob 的智能体' })).toBeTruthy();
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(crumbs.textContent).toContain('成员与授权');
    expect(crumbs.querySelector('a[href="#/govern/members/p-bob"]')?.textContent).toBe('Bob');
    await screen.findByTestId('agent-profile-form');
    const reads = http.calls.filter((c) => c.name === 'get_agent_profile').map((c) => c.params);
    expect(reads).toContainEqual({ principalId: BOB.id });
    expect(reads).toContainEqual({ principalId: BOB.id, includeGateHealth: true });
    expect(screen.getByTestId('member-agent-back').getAttribute('href')).toBe(
      '#/govern/members/p-bob',
    );
  });

  it('says so when the address names no one here, and reads no profile', async () => {
    const http = scriptedHttp([OWNER]);
    renderPage(http, 'p-nobody');
    await screen.findByTestId('member-agent-missing');
    expect(http.calls.some((c) => c.name === 'get_agent_profile')).toBe(false);
  });

  it('a service credential has no entry agent; a disabled member’s is not shown either', async () => {
    const service = scriptedHttp([OWNER, { ...BOB, kind: 'service' }]);
    const first = renderPage(service, BOB.id);
    await screen.findByTestId('member-agent-not-human');
    first.unmount();
    const disabled = scriptedHttp([OWNER, { ...BOB, disabledAt: '2026-10-01T00:00:00.000Z' }]);
    renderPage(disabled, BOB.id);
    await screen.findByTestId('member-agent-disabled');
    expect(disabled.calls.some((c) => c.name === 'get_agent_profile')).toBe(false);
  });

  it('points the owner to 设置 · 我的智能体 when it is their own', async () => {
    renderPage(scriptedHttp([OWNER, BOB]), OWNER.id);
    const note = await screen.findByTestId('member-agent-self');
    await waitFor(() =>
      expect(note.querySelector('a')?.getAttribute('href')).toBe('#/settings/agent'),
    );
  });
});
