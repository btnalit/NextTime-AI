// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

/** The drawer as the Members page holds it: the row it shows follows each change. */
function Harness({
  http,
  notify,
}: {
  readonly http: CapabilityCaller;
  readonly notify: (input: ConfirmNotify) => void;
}) {
  const [row, setRow] = useState(BOB);
  return (
    <PrincipalDetail
      http={http}
      principal={row}
      canManage
      onChanged={setRow}
      onReverted={setRow}
      onForbidden={vi.fn()}
      notify={notify}
    />
  );
}

describe('PrincipalDetail role change (design review P1-8)', () => {
  it('a step down saves straight away, and the toast’s 撤销 puts the role back', async () => {
    const roles: string[] = [];
    const http: CapabilityCaller = {
      call: vi.fn(async (_name: string, params?: unknown) => {
        const { role } = params as { role: PrincipalRow['role'] };
        roles.push(role);
        return { ...BOB, role };
      }) as CapabilityCaller['call'],
    };
    const notify = vi.fn<(input: ConfirmNotify) => void>();
    render(<Harness http={http} notify={notify} />);

    fireEvent.change(screen.getByLabelText(/角色/), { target: { value: 'member' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(roles).toEqual(['member']));
    expect(screen.queryByTestId('principal-role-confirm')).toBeNull();
    const done = notify.mock.calls[0]?.[0];
    expect(done?.title).toBe('已把「Bob」改为成员');
    expect(done?.action?.label).toBe('撤销');

    done?.action?.onClick();
    await waitFor(() => expect(roles).toEqual(['member', 'builder']));
    await waitFor(() => expect(notify.mock.calls[1]?.[0].title).toBe('已把「Bob」改回构建者'));
    expect((screen.getByLabelText(/角色/) as HTMLSelectElement).value).toBe('builder');
  });

  it('a sideways move (operator ↔ builder) saves straight away too', async () => {
    const http: CapabilityCaller = {
      call: vi.fn(async () => ({ ...BOB, role: 'operator' })) as CapabilityCaller['call'],
    };
    const notify = vi.fn<(input: ConfirmNotify) => void>();
    render(<Harness http={http} notify={notify} />);
    fireEvent.change(screen.getByLabelText(/角色/), { target: { value: 'operator' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('principal-role-confirm')).toBeNull();
  });
});
