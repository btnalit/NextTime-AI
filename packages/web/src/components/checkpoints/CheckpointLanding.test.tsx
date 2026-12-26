// @vitest-environment jsdom
import type { StepApprovalDetailWire } from '@nexttime/shared';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { CheckpointLanding } from './CheckpointLanding.js';
import { stepApprovalCard } from './checkpoint-fixtures.test-helpers.js';

beforeEach(() => {
  window.location.hash = '#/work/goals?checkpoint=cp-1';
});
afterEach(cleanup);

function land(role: string, card: Partial<StepApprovalDetailWire> | HttpError) {
  const http: CapabilityCaller = {
    call: vi.fn(async (name: string) => {
      if (name === 'get_workspace')
        return {
          id: 'ws-1',
          name: 'Acme',
          createdAt: '2026-01-01T00:00:00Z',
          principalCount: 2,
          gatekeeperCount: 1,
          caller: { id: 'p-ada', role, displayName: 'Ada', kind: 'human' },
        };
      if (card instanceof HttpError) throw card;
      return stepApprovalCard(card);
    }) as unknown as CapabilityCaller['call'],
  };
  render(
    <PermissionsProvider>
      <CheckpointLanding http={http} stepApprovalId="cp-1" />
    </PermissionsProvider>,
  );
}

const ada = { id: 'p-ada', displayName: 'Ada' };

describe('CheckpointLanding (GO19a-2)', () => {
  it.each([
    ['its requester', 'member', { goalRunId: 'g-1', requester: ada }, '#/work/goals/g-1'],
    [
      'a requester who opens the approval centre too',
      'operator',
      { goalRunId: 'g-1', requester: ada },
      '#/work/goals/g-1',
    ],
    ['whoever only answers it', 'operator', {}, '#/work/approvals?tab=checkpoints&item=cp-1'],
    ['an owner', 'owner', { goalRunId: 'g-1' }, '#/work/approvals?tab=checkpoints&item=cp-1'],
  ])('takes %s to where they read it', async (_who, role, card, to) => {
    land(role, card);
    await waitFor(() => expect(window.location.hash).toBe(to));
  });

  it('one the reader may no longer see says so', async () => {
    land('operator', new HttpError('capability_error', 'nope', 'not_found'));
    expect((await screen.findByTestId('checkpoint-not-found')).textContent).toContain(
      '打不开这个检查点',
    );
    expect(window.location.hash).toBe('#/work/goals?checkpoint=cp-1');
  });
});
