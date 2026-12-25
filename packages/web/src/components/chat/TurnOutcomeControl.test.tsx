// @vitest-environment jsdom
import type { TurnAttributionWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { TurnOutcomeControl, TurnProcedure } from './TurnOutcomeControl.js';

afterEach(cleanup);

function turn(overrides: Partial<TurnAttributionWire> = {}): TurnAttributionWire {
  return {
    id: 'turn-1',
    chatId: 'chat-1',
    startedBy: 'p-me',
    status: 'completed',
    startedAt: '2026-10-08T00:00:00.000Z',
    endedAt: '2026-10-08T00:01:00.000Z',
    procedure: null,
    outcome: null,
    usedAttachments: [],
    ...overrides,
  };
}

function setup(value: TurnAttributionWire, viewerId: string | null = 'p-me') {
  const calls: { name: string; params: unknown }[] = [];
  const marked = (outcome: 'achieved' | 'not_achieved', previous: TurnAttributionWire) =>
    turn({
      ...previous,
      outcome: {
        basis: 'requester',
        outcome,
        givenBy: 'p-me',
        givenAt: '2026-10-08T00:02:00.000Z',
        revision: previous.outcome ? 2 : 1,
        previousOutcome: previous.outcome?.outcome ?? null,
      },
    });
  const http: CapabilityCaller = {
    call: vi.fn(async (name: string, params?: unknown) => {
      // The reader's role (`useRoleCan`): left unread here, so the control shows as before.
      if (name === 'get_workspace') throw new Error('not scripted');
      calls.push({ name, params });
      return marked((params as { outcome: 'achieved' | 'not_achieved' }).outcome, value);
    }) as CapabilityCaller['call'],
  };
  const onChanged = vi.fn();
  const onError = vi.fn();
  render(
    <PermissionsProvider>
      <TurnOutcomeControl
        http={http}
        turn={value}
        viewerId={viewerId}
        onChanged={onChanged}
        onError={onError}
      />
    </PermissionsProvider>,
  );
  return { calls, onChanged, onError };
}

describe('TurnOutcomeControl (S10 E1)', () => {
  it('asks the requester, and marks the Turn with mark_turn_outcome', async () => {
    const { calls, onChanged } = setup(turn());
    fireEvent.click(screen.getByTestId('turn-outcome-not_achieved'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calls).toEqual([
      { name: 'mark_turn_outcome', params: { turnId: 'turn-1', outcome: 'not_achieved' } },
    ]);
    expect(onChanged.mock.calls[0]?.[0].outcome).toMatchObject({ outcome: 'not_achieved' });
  });

  it('renders nothing for someone else with nothing to show, or while the Turn runs', () => {
    setup(turn(), 'p-other');
    expect(screen.queryByTestId('turn-outcome')).toBeNull();
    cleanup();
    setup(turn({ status: 'running' }));
    expect(screen.queryByTestId('turn-outcome')).toBeNull();
  });

  it('does not ask about a Turn that was stopped', () => {
    setup(turn({ status: 'interrupted' }));
    expect(screen.queryByTestId('turn-outcome')).toBeNull();
  });

  it('leaves the keyboard on what stands where the pressed button was', async () => {
    const http: CapabilityCaller = {
      call: vi.fn(async (name: string, params?: unknown) => {
        if (name === 'get_workspace') throw new Error('not scripted');
        const { outcome } = params as { outcome: 'achieved' | 'not_achieved' };
        const first = outcome === 'achieved';
        return turn({
          outcome: {
            basis: 'requester',
            outcome,
            givenBy: 'p-me',
            givenAt: '2026-10-08T00:02:00.000Z',
            revision: first ? 1 : 2,
            previousOutcome: first ? null : 'achieved',
          },
        });
      }) as CapabilityCaller['call'],
    };
    function Harness() {
      const [value, setValue] = useState(turn());
      return (
        <TurnOutcomeControl
          http={http}
          turn={value}
          viewerId="p-me"
          onChanged={setValue}
          onError={() => {}}
        />
      );
    }
    render(
      <PermissionsProvider>
        <Harness />
      </PermissionsProvider>,
    );
    screen.getByTestId('turn-outcome-achieved').focus();
    fireEvent.click(screen.getByTestId('turn-outcome-achieved'));
    const correct = await screen.findByTestId('turn-outcome-correct');
    await waitFor(() => expect(document.activeElement).toBe(correct));
    fireEvent.click(correct);
    fireEvent.click(
      within(await screen.findByTestId('turn-outcome-correct-confirm')).getByRole('button', {
        name: '更正',
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('turn-outcome-correct')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('turn-outcome-given')),
    );
  });

  it('labels the Procedure as agent-reported', () => {
    render(
      <TurnProcedure
        turn={turn({
          procedure: {
            procedureId: 'proc-1',
            version: 2,
            name: 'diagnose-flow',
            basis: 'claimed',
            claimedAt: '2026-10-08T00:00:05.000Z',
          },
        })}
      />,
    );
    expect(screen.getByTestId('turn-outcome-procedure').textContent).toContain('diagnose-flow v2');
    expect(screen.getByText('agent 自报')).toBeTruthy();
  });

  it('offers one correction through a confirm, and none after it', async () => {
    const given = turn({
      outcome: {
        basis: 'requester',
        outcome: 'achieved',
        givenBy: 'p-me',
        givenAt: '2026-10-08T00:02:00.000Z',
        revision: 1,
        previousOutcome: null,
      },
    });
    const { calls, onChanged } = setup(given);
    expect(screen.getByTestId('turn-outcome-given').textContent).toBe('你标了：解决了');
    fireEvent.click(screen.getByTestId('turn-outcome-correct'));
    fireEvent.click(await screen.findByRole('button', { name: '更正' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calls[0]?.params).toEqual({ turnId: 'turn-1', outcome: 'not_achieved' });

    cleanup();
    setup(
      turn({
        outcome: {
          basis: 'requester',
          outcome: 'not_achieved',
          givenBy: 'p-me',
          givenAt: '2026-10-08T00:03:00.000Z',
          revision: 2,
          previousOutcome: 'achieved',
        },
      }),
    );
    expect(screen.queryByTestId('turn-outcome-correct')).toBeNull();
    expect(screen.getByTestId('turn-outcome-given').textContent).toBe(
      '你标了：没解决（已更正，原为解决了）',
    );
  });
});
