// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../lib/clients.js';
import type { PrincipalRow } from '../lib/governance.js';
import { PrincipalDetail } from './PrincipalDetail.js';
import type { ConfirmNotify } from './kit/confirm.js';

afterEach(cleanup);

const BOB: PrincipalRow = {
  id: 'p-1',
  kind: 'human',
  role: 'builder',
  displayName: 'Bob',
  createdAt: '2026-09-01T00:00:00.000Z',
  hasApiKey: false,
};

/** Answers what the drawer reads beside the member, and `set_principal_role` with `setRole`. */
function drawerHttp(
  setRole: (role: PrincipalRow['role']) => PrincipalRow = () => BOB,
): CapabilityCaller {
  return {
    call: vi.fn(async (name: string, params?: unknown) => {
      if (name === 'set_principal_role') {
        return setRole((params as { role: PrincipalRow['role'] }).role);
      }
      if (name === 'get_workspace') {
        return { id: 'ws-1', caller: { id: 'p-owner', role: 'owner', kind: 'human' } };
      }
      if (name === 'get_agent_profile') {
        return {
          excludedSkills: ['restock'],
          excludedGatekeepers: [],
          excludedWorkerDefinitions: [],
          effective: { autoApproveLow: true },
        };
      }
      return { items: [] };
    }) as CapabilityCaller['call'],
  };
}

function rolesSent(http: CapabilityCaller): readonly unknown[] {
  return vi.mocked(http.call).mock.calls.filter(([name]) => name === 'set_principal_role');
}

/** The drawer as the Members page holds it: the row it shows follows each change. */
function Harness({
  http,
  notify,
  initial = BOB,
}: {
  readonly http: CapabilityCaller;
  readonly notify: (input: ConfirmNotify) => void;
  readonly initial?: PrincipalRow;
}) {
  const [row, setRow] = useState(initial);
  return (
    <PrincipalDetail
      http={http}
      principal={row}
      canManage
      onChanged={setRow}
      onForbidden={vi.fn()}
      notify={notify}
    />
  );
}

describe('PrincipalDetail role change (design review P1-8)', () => {
  it('a step down is asked first too, saying what it ends for good; the toast’s 撤销 puts the role back', async () => {
    const roles: string[] = [];
    const http = drawerHttp((role) => {
      roles.push(role);
      return { ...BOB, role };
    });
    const notify = vi.fn<(input: ConfirmNotify) => void>();
    render(<Harness http={http} notify={notify} />);

    fireEvent.change(screen.getByLabelText(/角色/), { target: { value: 'member' } });
    const confirm = await screen.findByTestId('principal-role-confirm');
    expect(confirm.textContent).toContain('不再能：在能力目录里提议、发布和下线');
    expect(confirm.textContent).toContain('把角色改回来也不恢复');
    expect(roles).toEqual([]);
    fireEvent.click(within(confirm).getByRole('button', { name: '改为成员' }));
    await waitFor(() => expect(roles).toEqual(['member']));
    await waitFor(() => expect(screen.queryByTestId('principal-role-confirm')).toBeNull());
    const done = notify.mock.calls[0]?.[0];
    expect(done?.title).toBe('已把「Bob」改为成员');
    expect(done?.action?.label).toBe('撤销');

    done?.action?.onClick();
    await waitFor(() => expect(roles).toEqual(['member', 'builder']));
    await waitFor(() => expect(notify.mock.calls[1]?.[0].title).toBe('已把「Bob」改回构建者'));
    expect((screen.getByLabelText(/角色/) as HTMLSelectElement).value).toBe('builder');
  });

  it('#1670 review: a service credential stepped down from owner gets no one-click undo back to owner', async () => {
    const service: PrincipalRow = { ...BOB, kind: 'service', role: 'owner', displayName: 'CI' };
    const http = drawerHttp((role) => ({ ...service, role }));
    const notify = vi.fn<(input: ConfirmNotify) => void>();
    render(<Harness http={http} notify={notify} initial={service} />);
    fireEvent.change(screen.getByLabelText(/角色/), { target: { value: 'member' } });
    fireEvent.click(
      within(await screen.findByTestId('principal-role-confirm')).getByRole('button', {
        name: '改为成员',
      }),
    );
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(notify.mock.calls[0]?.[0].action).toBeUndefined();
  });

  it('#1670 review: making someone auditor asks first, saying what they gain and lose', async () => {
    const member: PrincipalRow = { ...BOB, role: 'member' };
    const http = drawerHttp();
    render(<Harness http={http} notify={vi.fn()} initial={member} />);
    fireEvent.change(screen.getByLabelText(/角色/), { target: { value: 'auditor' } });
    const confirm = await screen.findByTestId('principal-role-confirm');
    expect(confirm.textContent).toContain('查看整个工作区的审计记录');
    expect(confirm.textContent).toContain('不再能：用已授权的系统，申请接入新系统');
    expect(rolesSent(http)).toEqual([]);
  });

  it('#1670 review: builder → operator asks first — it gains approvals and loses the catalog', async () => {
    const http = drawerHttp();
    render(<Harness http={http} notify={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/角色/), { target: { value: 'operator' } });
    const confirm = await screen.findByTestId('principal-role-confirm');
    expect(confirm.textContent).toContain('批准或驳回动作请求');
    expect(confirm.textContent).toContain('不再能：在能力目录里提议、发布和下线');
    expect(rolesSent(http)).toEqual([]);
  });
});

/** Console redesign batch 5 (refactor plan §4.2): an owner opens a person's agent from their
 *  drawer — it used to be a member picker on 我的智能体. */
describe('PrincipalDetail agent section (batch 5)', () => {
  const http = drawerHttp();
  const renderDetail = (
    principal: PrincipalRow,
    options: { readonly canManage?: boolean; readonly isSelf?: boolean } = {},
  ) =>
    render(
      <PrincipalDetail
        http={http}
        principal={principal}
        canManage={options.canManage ?? true}
        isSelf={options.isSelf}
        onChanged={vi.fn()}
        onForbidden={vi.fn()}
      />,
    );

  it('links an owner to this person’s agent page', () => {
    renderDetail(BOB);
    const link = screen.getByTestId('principal-agent-link');
    expect(link.getAttribute('href')).toBe('#/govern/members/p-1/agent');
    expect(link.textContent).toBe('查看和修改这个人的智能体');
  });

  it('sends the owner to 设置 · 我的智能体 for their own', () => {
    renderDetail(BOB, { isSelf: true });
    expect(screen.getByTestId('principal-agent-link').getAttribute('href')).toBe(
      '#/settings/agent',
    );
  });

  it('is not offered for a service credential, a disabled person, or a reader who cannot manage', () => {
    const service = renderDetail({ ...BOB, kind: 'service' });
    expect(screen.queryByTestId('principal-agent-link')).toBeNull();
    service.unmount();
    const disabled = renderDetail({ ...BOB, disabledAt: '2026-10-01T00:00:00.000Z' });
    expect(screen.queryByTestId('principal-agent-link')).toBeNull();
    disabled.unmount();
    renderDetail(BOB, { canManage: false });
    expect(screen.queryByTestId('principal-agent-link')).toBeNull();
  });
});
