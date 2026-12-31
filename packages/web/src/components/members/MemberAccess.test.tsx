// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { MemberAccess } from './MemberAccess.js';

afterEach(cleanup);

const grant = (resourceId: string, over: Record<string, unknown> = {}) => ({
  id: `grant-${resourceId}`,
  principalId: 'p-1',
  resourceType: 'gatekeeper',
  resourceId,
  status: 'active',
  expiresAt: null,
  ...over,
});

function show(
  member: Partial<PrincipalRow>,
  answers: { readonly grants?: readonly unknown[]; readonly policies?: readonly unknown[] } = {},
) {
  const replies: Record<string, unknown> = {
    get_workspace: { id: 'ws-1', name: 'Acme', caller: { id: 'p-owner', role: 'owner' } },
    list_grants: { items: answers.grants ?? [] },
    list_policies: { items: answers.policies ?? [] },
    list_gatekeepers: { items: ['g-1', 'g-2', 'g-3'].map((id) => ({ id, name: `gate ${id}` })) },
    get_agent_profile: {
      excludedSkills: [],
      excludedGatekeepers: [],
      excludedWorkerDefinitions: [],
      effective: { autoApproveLow: false },
    },
  };
  const http: CapabilityCaller = {
    call: (async (name: string) => replies[name]) as CapabilityCaller['call'],
  };
  const principal: PrincipalRow = {
    id: 'p-1',
    kind: 'human',
    role: 'member',
    displayName: 'Bob',
    createdAt: '2026-09-01T00:00:00.000Z',
    hasApiKey: false,
    ...member,
  };
  render(
    <PermissionsProvider>
      <MemberAccess http={http} principal={principal} canManage isSelf={false} />
    </PermissionsProvider>,
  );
}

const layer = (id: string) => screen.findByTestId(`member-access-${id}`);

describe('MemberAccess: what a member can do in effect', () => {
  it('counts the grants that hold now: not a revoked one, an expired one or another resource', async () => {
    show(
      {},
      {
        grants: [
          grant('g-1', { expiresAt: '2999-01-01T00:00:00.000Z' }),
          grant('g-2', { status: 'revoked' }),
          grant('g-3', { expiresAt: '2020-01-01T00:00:00.000Z' }),
          grant('w-1', { resourceType: 'worker_definition' }),
        ],
      },
    );
    await waitFor(async () =>
      expect((await layer('grants')).textContent).toContain('系统授权：1 个'),
    );
    expect(await screen.findByText('gate g-1')).toBeTruthy();
    expect(screen.queryByText('gate g-2')).toBeNull();
    expect(screen.queryByText('gate g-3')).toBeNull();
  });

  it('counts only an “always allow” whose consent still holds', async () => {
    const rule = (autoApproveConsent: string) => ({ autoApprove: true, autoApproveConsent });
    show({}, { policies: [rule('current'), rule('stale'), { autoApprove: false }] });
    await waitFor(async () => expect((await layer('approvals')).textContent).toContain('1 条'));
  });

  it('a service account never decides a high-impact action, whatever its role (R-17)', async () => {
    show({ kind: 'service', role: 'owner' });
    await waitFor(async () =>
      expect((await layer('approvals')).textContent).toContain('服务账号不能替人批高影响动作'),
    );
    expect(screen.queryByTestId('member-access-agent')).toBeNull();
  });

  it('an owner with no grant is told that a task they start directly needs none', async () => {
    show({ role: 'owner' });
    await waitFor(async () =>
      expect((await layer('grants')).textContent).toContain('所有者直接启动的任务例外'),
    );
  });

  it('an auditor uses no system, granted or not (D-07)', async () => {
    show({ role: 'auditor' }, { grants: [grant('g-1')] });
    await waitFor(async () => expect((await layer('grants')).textContent).toContain('审计员'));
    expect((await layer('grants')).textContent).not.toContain('只能用已接入系统的只读操作');
  });
});
