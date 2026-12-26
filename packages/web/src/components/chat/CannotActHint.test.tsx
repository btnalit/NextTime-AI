// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { CannotActHint } from './CannotActHint.js';

afterEach(cleanup);

/** Batch 14a (design §11.5 rule 3): the line is there only while the agent cannot act at all. */

const DIRECT = { gateId: 'g-1', name: 'CRM', status: 'direct' };
const BLOCKED = { gateId: 'g-2', name: 'Docs', status: 'unreachable', reason: 'not_granted' };

function renderHint(
  answer: (params: { includeGateHealth?: boolean }) => unknown,
  role = 'member',
): { readonly names: () => string[]; readonly reads: () => number } {
  const calls: string[] = [];
  let answered = 0;
  const http: CapabilityCaller = {
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push(name);
      if (name === 'get_workspace') {
        return { id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role, kind: 'human' } };
      }
      if (name === 'get_agent_policy') return { memberCanEditProfile: true };
      if (name !== 'execution_readiness') throw new Error(`unscripted ${name}`);
      try {
        return answer((params ?? {}) as { includeGateHealth?: boolean });
      } finally {
        answered += 1;
      }
    }) as CapabilityCaller['call'],
  };
  render(
    <PermissionsProvider>
      <CannotActHint http={http} />
    </PermissionsProvider>,
  );
  return { names: () => calls, reads: () => answered };
}

const readiness = (gates: readonly unknown[], missing: readonly unknown[] = []) => ({
  ready: missing.length === 0,
  gates,
  missing,
  workers: [],
});

describe('CannotActHint', () => {
  it.each([
    ['every system usable', [DIRECT]],
    ['some systems usable', [DIRECT, BLOCKED]],
  ])('says nothing with %s', async (_, gates) => {
    const { reads } = renderHint(() => readiness(gates));
    await waitFor(() => expect(reads()).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('chat-cannot-act')).toBeNull();
  });

  it.each([
    ['no system connected', []],
    ['no system usable', [BLOCKED]],
  ])('with %s, says so and leads to 今天', async (_, gates) => {
    renderHint(() => readiness(gates));
    const line = await screen.findByTestId('chat-cannot-act');
    expect(line.textContent).toContain('智能体现在只能回答问题，还不能在系统里动手。');
    expect(line.querySelector('a')?.textContent).toBe('看原因');
    expect(line.querySelector('a')?.getAttribute('href')).toBe('#/work/today');
  });

  it('counts a system whose gate does not answer as one it cannot use', async () => {
    renderHint((params) =>
      readiness([params.includeGateHealth ? { ...DIRECT, health: 'unreachable' } : DIRECT]),
    );
    expect(await screen.findByTestId('chat-cannot-act')).toBeTruthy();
  });

  it('with systems but no Worker, says it can look and not act', async () => {
    renderHint(() => readiness([DIRECT], [{ code: 'no_published_worker' }]));
    const line = await screen.findByTestId('chat-cannot-act');
    expect(line.textContent).toContain('智能体现在只能查看系统');
  });

  it('says nothing when the read fails, and an auditor never asks', async () => {
    const failed = renderHint(() => {
      throw new Error('boom');
    });
    await waitFor(() => expect(failed.reads()).toBe(2));
    expect(screen.queryByTestId('chat-cannot-act')).toBeNull();
    cleanup();
    const auditor = renderHint(() => readiness([]), 'auditor');
    await waitFor(() => expect(auditor.names()).toContain('get_workspace'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(auditor.names()).not.toContain('execution_readiness');
    expect(screen.queryByTestId('chat-cannot-act')).toBeNull();
  });
});
