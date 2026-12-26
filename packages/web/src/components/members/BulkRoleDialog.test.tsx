// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { HttpError } from '../../lib/http-client.js';
import { BulkRoleDialog } from './BulkRoleDialog.js';

afterEach(cleanup);

function row(id: string, displayName: string): PrincipalRow {
  return {
    id,
    kind: 'human',
    role: 'operator',
    displayName,
    createdAt: '2026-09-01T00:00:00.000Z',
    hasApiKey: false,
    disabledAt: null,
  };
}

/** The page's part: a member's row follows its own change. */
function Harness({
  http,
  onDone,
}: {
  readonly http: CapabilityCaller;
  readonly onDone: (count: number) => void;
}) {
  const [rows, setRows] = useState([row('p-1', 'Bob'), row('p-2', 'Carol'), row('p-3', 'Dan')]);
  return (
    <BulkRoleDialog
      http={http}
      chosen={rows}
      same={new Set()}
      selfId="p-owner"
      activeHumanOwners={null}
      onClose={() => {}}
      onFocusLost={() => {}}
      onChanged={(changed) =>
        setRows((current) => current.map((entry) => (entry.id === changed.id ? changed : entry)))
      }
      onDone={onDone}
      onForbidden={() => {}}
    />
  );
}

describe('BulkRoleDialog', () => {
  it('after a partial change, another role counts each member once (UX review of batch 9a)', async () => {
    let refused: string | null = 'p-3';
    const call = vi.fn(async (_name: string, params?: unknown) => {
      const { principalId, role } = params as { principalId: string; role: PrincipalRow['role'] };
      if (principalId === refused) throw new HttpError('network', 'offline');
      return { ...row(principalId, principalId), role };
    });
    const onDone = vi.fn();
    render(<Harness http={{ call: call as CapabilityCaller['call'] }} onDone={onDone} />);
    const dialog = screen.getByTestId('members-bulk-role');
    const role = within(dialog).getByLabelText('改成');

    fireEvent.change(role, { target: { value: 'member' } });
    fireEvent.click(within(dialog).getByTestId('members-bulk-save'));
    expect((await within(dialog).findByTestId('members-bulk-result')).textContent).toContain(
      '改了 2 个，1 个没改成',
    );
    expect(within(dialog).getAllByTestId('members-bulk-row')[0]?.textContent).toContain('Dan');
    expect(onDone).not.toHaveBeenCalled();

    refused = null;
    fireEvent.change(role, { target: { value: 'auditor' } });
    expect(within(dialog).queryByTestId('members-bulk-result')).toBeNull();
    expect(within(dialog).queryByText('已改')).toBeNull();
    fireEvent.click(within(dialog).getByTestId('members-bulk-save'));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(3, 'auditor'));
  });

  it('one refused does not stop the rest, and a second press while it saves sends nothing more', async () => {
    const call = vi.fn(async (_name: string, params?: unknown) => {
      const { principalId, role } = params as { principalId: string; role: PrincipalRow['role'] };
      if (principalId === 'p-1') throw new HttpError('network', 'offline');
      return { ...row(principalId, principalId), role };
    });
    render(<Harness http={{ call: call as CapabilityCaller['call'] }} onDone={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('改成'), { target: { value: 'member' } });
    expect(screen.getByTestId('members-bulk-ends').textContent).toContain('改回来也不恢复');
    fireEvent.click(screen.getByTestId('members-bulk-save'));
    fireEvent.click(screen.getByTestId('members-bulk-save'));
    await screen.findByTestId('members-bulk-result');
    expect(
      call.mock.calls.map(([, params]) => (params as { principalId: string }).principalId),
    ).toEqual(['p-1', 'p-2', 'p-3']);
  });
});
