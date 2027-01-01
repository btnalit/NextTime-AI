// @vitest-environment jsdom
import type { ExecutionReadinessWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import { ExecutionReadinessCard } from './ExecutionReadinessCard.js';
import { announceReadinessChange } from './useExecutionReadiness.js';

afterEach(cleanup);

/**
 * ExecutionReadinessCard.test.tsx: 「我的智能体」 on 今天 (batch 14a, design §11.5 rule 3, §11.6) —
 * how many systems the agent can use, only the ones it cannot under it (why, and where it is fixed
 * or whom to ask), the workspace-wide `missing[]` items no one system's row can say, and with no
 * system at all the two steps that make the agent able to act.
 */

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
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

type GateWire = ExecutionReadinessWire['gates'][number];

function gate(overrides: Partial<GateWire> & Pick<GateWire, 'gateId' | 'name'>): GateWire {
  return {
    granted: true,
    publishedOperationCount: 1,
    observeOperationCount: 1,
    executeOperationCount: 0,
    disabledOperations: [],
    definitionMismatch: [],
    excludedByPolicy: false,
    excludedByProfile: false,
    inEntryScope: true,
    workerDefinitionIds: [],
    status: 'direct',
    ...overrides,
  };
}

function readiness(overrides: Partial<ExecutionReadinessWire> = {}): ExecutionReadinessWire {
  return {
    principalId: 'p-1',
    ready: true,
    missing: [],
    gates: [],
    workers: [],
    ...overrides,
  };
}

const OPS_RUNNER: ExecutionReadinessWire['workers'][number] = {
  definitionId: 'w-1',
  version: 1,
  name: 'Ops runner',
  delegable: true,
  reachableGateCount: 1,
  blockedBy: [],
};

describe('ExecutionReadinessCard', () => {
  it('calls execution_readiness with no principalId — own readiness only', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ ready: true, gates: [gate({ gateId: 'g-1', name: 'CRM' })] }),
    });
    render(<ExecutionReadinessCard http={http} />);
    await screen.findByTestId('execution-readiness-body');
    // Legacy 253: and a second read of the same, own readiness for the gates' health only.
    await waitFor(() =>
      expect(
        http.calls.filter((call) => call.name === 'execution_readiness').map((c) => c.params),
      ).toEqual(expect.arrayContaining([{}, { includeGateHealth: true }])),
    );
    expect(http.calls.filter((call) => call.name === 'execution_readiness')).toHaveLength(2);
  });

  it('no systems at all: the two steps that make it able to act, each with where it is done', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ ready: false, gates: [], missing: [{ code: 'no_enabled_gate' }] }),
    });
    render(<ExecutionReadinessCard http={http} />);
    const steps = await screen.findAllByTestId('execution-readiness-missing-item');
    expect(steps).toHaveLength(2);
    expect(steps[0]?.textContent).toContain('接入一个系统');
    expect(steps[0]?.textContent).toContain('还没有任何可以作用的系统');
    expect(steps[0]?.querySelector('a')?.getAttribute('href')).toBe('#/govern/systems');
    expect(steps[0]?.querySelector('a')?.className).toContain('link-inline');
    expect(steps[1]?.textContent).toContain('安装或发布一个');
    expect(steps[1]?.querySelector('a')?.getAttribute('href')).toBe(
      '#/govern/catalog/packs/ops-base',
    );
    expect(screen.queryByTestId('execution-readiness-step-done')).toBeNull();
    expect(screen.queryByTestId('execution-readiness-gates')).toBeNull();
    expect(screen.queryByTestId('execution-readiness-toggle')).toBeNull();
    // Nothing to count: no 「0 / 0」.
    expect(screen.getByTestId('execution-readiness-summary').textContent).not.toContain('/');
  });

  it('no systems but a Worker: the second step says it is done and offers nothing', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          ready: false,
          missing: [{ code: 'no_enabled_gate' }],
          workers: [OPS_RUNNER],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    const done = await screen.findByTestId('execution-readiness-step-done');
    expect(done.textContent).toContain('已经有 Worker 了');
    expect(done.querySelector('a')).toBeNull();
    expect(screen.getAllByTestId('execution-readiness-missing-item')).toHaveLength(1);
  });

  it('C-011: a system the owner disconnected is not counted; it is named only while a Worker uses it', async () => {
    const off = { granted: false, inEntryScope: false, status: 'unreachable', reason: 'detached' };
    const gates = [
      gate({ gateId: 'g-1', name: 'CRM' }),
      gate({ gateId: 'g-2', name: 'Billing', ...off } as GateWire),
      gate({ gateId: 'g-3', name: 'Warehouse', ...off } as GateWire),
    ];
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ gates, missing: [{ code: 'detached', gateId: 'g-3' }], workers: [OPS_RUNNER] }),
    });
    render(<ExecutionReadinessCard http={http} />);
    expect((await screen.findByTestId('execution-readiness-summary')).textContent).toContain(
      '1 / 1',
    );
    expect(screen.queryByTestId('execution-readiness-gates')).toBeNull();
    const line = screen.getByTestId('execution-readiness-missing-item');
    expect(line.textContent).toContain('工作区已断开「Warehouse」，但还有 Worker 在用它');
    expect(line.querySelector('a')?.getAttribute('href')).toBe('#/govern/systems/g-3');
    expect(screen.getByTestId('execution-readiness-body').textContent).not.toContain('Billing');
  });

  it('C-011: every system disconnected: the first step says so, not that there never was one', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          ready: false,
          gates: [gate({ gateId: 'g-1', name: 'CRM', status: 'unreachable', reason: 'detached' })],
          missing: [{ code: 'no_enabled_gate' }],
          workers: [OPS_RUNNER],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    const step = await screen.findByTestId('execution-readiness-missing-item');
    expect(step.textContent).toContain('工作区断开了所有系统。重新接回一个，或者接入新的。');
    expect(step.querySelector('a')?.getAttribute('href')).toBe('#/govern/systems');
  });

  it('all systems usable: the count alone, no row, no toggle, and 设置 leads to the agent', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          ready: true,
          gates: [
            gate({ gateId: 'g-1', name: 'CRM', workerDefinitionIds: ['w-1'] }),
            gate({ gateId: 'g-2', name: 'Docs' }),
          ],
          workers: [OPS_RUNNER],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    expect((await screen.findByTestId('execution-readiness-summary')).textContent).toBe(
      '2 / 2 个系统能用',
    );
    expect(screen.queryByTestId('execution-readiness-toggle')).toBeNull();
    expect(screen.queryByTestId('execution-readiness-gates')).toBeNull();
    expect(screen.queryByTestId('execution-readiness-missing')).toBeNull();
    expect(screen.queryByTestId('execution-readiness-via-worker')).toBeNull();
    expect(screen.getByTestId('execution-readiness-body').getAttribute('data-ready')).toBe('true');
    expect(screen.getByRole('link', { name: '设置' }).getAttribute('href')).toBe(
      '#/settings/agent',
    );
  });

  it('says how many of the usable systems need a Worker', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          gates: [
            gate({ gateId: 'g-1', name: 'CRM' }),
            gate({ gateId: 'g-2', name: 'Docs', status: 'via_worker' }),
          ],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    expect((await screen.findByTestId('execution-readiness-summary')).textContent).toContain(
      '2 / 2',
    );
    expect(screen.getByTestId('execution-readiness-via-worker').textContent).toContain('其中 1 个');
  });

  it('one system unusable: only that one is listed, with its reason and fix link', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          ready: true,
          gates: [
            gate({ gateId: 'g-1', name: 'CRM', workerDefinitionIds: ['w-1'] }),
            gate({
              gateId: 'g-2',
              name: 'Knowledge base',
              excludedByProfile: true,
              inEntryScope: false,
              status: 'unreachable',
              reason: 'excluded_by_profile',
            }),
          ],
          workers: [OPS_RUNNER],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    const rows = await screen.findAllByTestId('execution-readiness-gate');
    expect(rows.map((row) => row.getAttribute('data-status'))).toEqual(['unreachable']);
    expect(rows[0]?.textContent).toContain('Knowledge base');
    // The incident this card exists for: granted but unticked on My Agent — says so, links there.
    expect(rows[0]?.textContent).toContain('取消了勾选');
    const rowLink = rows[0]?.querySelector('a');
    expect(rowLink?.getAttribute('href')).toBe('#/settings/agent');
    expect(rowLink?.className).toContain('link-inline');
    expect(screen.getByTestId('execution-readiness-summary').textContent).toContain('1 / 2');
    // Up to three are listed without a toggle.
    expect(screen.queryByTestId('execution-readiness-toggle')).toBeNull();
  });

  // Legacy 253: the card said 「可直接调用」 for a gate that was down. The health comes from a
  // read of its own, so a slow probe never holds the card up.
  it('legacy 253: a gate that does not answer, or rejects the platform’s credentials, folds into the unusable ones and its row says why', async () => {
    const gates = [
      gate({ gateId: 'g-1', name: 'CRM' }),
      gate({ gateId: 'g-2', name: 'Tickets', status: 'via_worker', workerDefinitionIds: ['w-1'] }),
      gate({ gateId: 'g-3', name: 'Wiki' }),
      gate({ gateId: 'g-4', name: 'Catalog' }),
    ];
    const health = { 'g-1': 'unreachable', 'g-2': 'unauthorized', 'g-3': 'ok', 'g-4': 'unknown' };
    let answerHealth: (value: ExecutionReadinessWire) => void = () => {};
    const http = scriptedHttp({
      execution_readiness: (params) =>
        (params as { includeGateHealth?: boolean }).includeGateHealth === true
          ? new Promise((resolve) => {
              answerHealth = resolve;
            })
          : readiness({ gates }),
    });
    render(<ExecutionReadinessCard http={http} />);
    // The count is there before the health read answers, as before.
    expect((await screen.findByTestId('execution-readiness-summary')).textContent).toContain(
      '4 / 4',
    );
    answerHealth(
      readiness({
        gates: gates.map((g) => ({
          ...g,
          health: health[g.gateId as keyof typeof health] as GateWire['health'],
        })),
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('execution-readiness-summary').textContent).toContain('2 / 4'),
    );
    // `unknown` (not announced yet) and `ok` say nothing: those two stay usable, so get no row.
    const rows = await screen.findAllByTestId('execution-readiness-gate');
    expect(rows.map((r) => r.getAttribute('data-gate-id'))).toEqual(['g-1', 'g-2']);
    const row = (gateId: string) => rows.find((r) => r.getAttribute('data-gate-id') === gateId);
    // Reachability is unchanged; the health is said beside it.
    expect(row('g-1')?.getAttribute('data-status')).toBe('direct');
    expect(row('g-1')?.getAttribute('data-health')).toBe('unreachable');
    expect(row('g-1')?.textContent).toContain('门现在没有回应，调用它会失败');
    expect(row('g-1')?.textContent).toContain('直接调用');
    expect(row('g-1')?.textContent).not.toContain('可直接调用');
    expect(row('g-1')?.querySelector('a')?.getAttribute('href')).toBe('#/govern/systems/g-1');
    expect(row('g-1')?.querySelector('a')?.textContent).toBe('看门详情');
    expect(row('g-2')?.textContent).toContain('门拒绝了平台调用它用的凭据');
    expect(row('g-2')?.textContent).toContain('照常可以委派');
  });

  it('legacy 253: a failed health read leaves the count as it was', async () => {
    const http = scriptedHttp({
      execution_readiness: (params) => {
        if ((params as { includeGateHealth?: boolean }).includeGateHealth === true) {
          throw new Error('probe read failed');
        }
        return readiness({ gates: [gate({ gateId: 'g-1', name: 'CRM' })] });
      },
    });
    render(<ExecutionReadinessCard http={http} />);
    await waitFor(() =>
      expect(
        http.calls.some(
          (c) => (c.params as { includeGateHealth?: boolean } | undefined)?.includeGateHealth,
        ),
      ).toBe(true),
    );
    expect((await screen.findByTestId('execution-readiness-summary')).textContent).toContain(
      '1 / 1',
    );
    expect(screen.queryByTestId('execution-readiness-error')).toBeNull();
  });

  // Legacy 675: a gate the platform suspended said it was disabled on 平台 · 集成.
  it('legacy 675: a suspended gate says the platform suspended it and links to why', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          gates: [
            gate({
              gateId: 'g-1',
              name: 'CRM',
              status: 'unreachable',
              reason: 'suspended_by_platform',
              disabledOperations: ['crm.get'],
            }),
          ],
          missing: [{ code: 'suspended_by_platform', gateId: 'g-1' }],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    const row = await screen.findByTestId('execution-readiness-gate');
    expect(row.textContent).toContain('门被平台暂停');
    expect(row.textContent).toContain('平台管理员恢复');
    expect(row.textContent).not.toContain('平台 · 集成');
    const link = row.querySelector('a');
    expect(link?.getAttribute('href')).toBe('#/govern/systems/g-1');
    expect(link?.textContent).toBe('看暂停原因');
  });

  it('more than three unusable: three rows, and the rest behind one toggle', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          ready: false,
          gates: Array.from({ length: 5 }, (_, i) =>
            gate({
              gateId: `g-${i}`,
              name: `System ${i}`,
              status: 'unreachable',
              reason: 'not_granted',
            }),
          ),
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    const summary = await screen.findByTestId('execution-readiness-summary');
    expect(summary.textContent).toContain('0 / 5');
    expect(screen.getAllByTestId('execution-readiness-gate')).toHaveLength(3);
    const toggle = screen.getByTestId('execution-readiness-toggle');
    expect(toggle.textContent).toBe('还有 2 个用不了');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(screen.getAllByTestId('execution-readiness-gate')).toHaveLength(5);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('收起');
  });

  it('two gates sharing a display name each carry a short id', async () => {
    const shared = { name: 'RAGFlow', status: 'unreachable', reason: 'not_granted' } as const;
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          gates: [
            gate({ gateId: 'gate-aaaaaaaa-1', ...shared }),
            gate({ gateId: 'gate-bbbbbbbb-2', ...shared }),
          ],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    const rows = await screen.findAllByTestId('execution-readiness-gate');
    const names = rows.map((row) => row.querySelector('.agent-row-title')?.textContent);
    expect(names[0]).not.toEqual(names[1]);
    expect(names[0]).toContain('RAGFlow');
    expect(names[1]).toContain('RAGFlow');
  });

  it('workspace-wide gap (no gateId) still shown; per-gate gaps are not duplicated', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          ready: false,
          gates: [gate({ gateId: 'g-1', name: 'CRM' })],
          // `no_grant` here carries a gateId — already said by the gate's own row (its
          // `reason`), so the card must not also print `missingCauseText` for it.
          missing: [{ code: 'no_published_worker' }, { code: 'no_grant', gateId: 'g-1' }],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    const missing = await screen.findByTestId('execution-readiness-missing');
    const items = await screen.findAllByTestId('execution-readiness-missing-item');
    expect(items).toHaveLength(1);
    expect(missing.textContent).toContain('委派任务时找不到可用的');
    // UX acceptance of #679 P3-4: the shortest way to a Worker is installing ops-base.
    expect(missing.querySelector('a')?.getAttribute('href')).toBe(
      '#/govern/catalog/packs/ops-base',
    );
  });

  // Audit P1-5: a fix is a link only for a role that can make it; anyone else is told who to ask.
  it('a member is told who to ask instead of being sent to a page they cannot act on', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        caller: { id: 'p-1', role: 'member', displayName: 'Mia', kind: 'human' },
      }),
      execution_readiness: () =>
        readiness({
          ready: false,
          gates: [gate({ gateId: 'g-1', name: 'CRM' })],
          missing: [{ code: 'no_published_worker' }, { code: 'no_grant' }],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    await waitFor(() =>
      expect(
        screen.getAllByTestId('execution-readiness-ask').map((node) => node.textContent),
      ).toEqual([
        '这一步要构建者或工作区所有者来做，请联系他们。',
        '这一步要工作区所有者来做，请联系他们。',
      ]),
    );
    const missing = screen.getByTestId('execution-readiness-missing');
    expect(missing.querySelector('a')).toBeNull();
    // Audit P1-4: reads need no grant — the no-grant line says it is about writes.
    expect(missing.textContent).toContain('写操作授权（只读操作不需要授权');
    expect(missing.textContent).toContain('。这一步要工作区所有者来做');
  });

  it('legacy 245: an ask only an owner answers names the owners, one without a name as 「所有者」', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        caller: { id: 'p-1', role: 'member', displayName: 'Mia', kind: 'human' },
      }),
      get_agent_policy: () => ({ memberCanEditProfile: false }),
      execution_readiness: () =>
        readiness({
          ready: false,
          gates: [gate({ gateId: 'g-1', name: 'CRM' })],
          missing: [
            { code: 'no_published_worker' },
            { code: 'no_grant' },
            { code: 'excluded_by_profile' },
          ],
          owners: [
            { principalId: 'p-2', displayName: 'Olu' },
            { principalId: 'p-3', displayName: null },
            { principalId: 'p-4', displayName: 'Ana' },
          ],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    await waitFor(() =>
      expect(
        screen.getAllByTestId('execution-readiness-ask').map((node) => node.textContent),
      ).toEqual([
        // A builder may publish a Worker too, so naming the owners alone would leave them out.
        '这一步要构建者或工作区所有者来做，请联系他们。',
        '这一步要工作区所有者来做，请联系 Olu、所有者、Ana。',
        '工作区策略不允许成员自己改「我的智能体」，请联系 Olu、所有者、Ana。',
      ]),
    );
  });

  it('legacy 245: with no owner named, 「所有者」 sits in the sentence without a space', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        caller: { id: 'p-1', role: 'member', displayName: 'Mia', kind: 'human' },
      }),
      execution_readiness: () =>
        readiness({
          ready: false,
          gates: [gate({ gateId: 'g-1', name: 'CRM' })],
          missing: [{ code: 'no_grant' }],
          owners: [{ principalId: 'p-2', displayName: null }],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    await waitFor(() =>
      expect(screen.getByTestId('execution-readiness-ask').textContent).toBe(
        '这一步要工作区所有者来做，请联系所有者。',
      ),
    );
  });

  it('an owner gets the fix links and is told to ask no one', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        id: 'ws-1',
        name: 'Acme',
        caller: { id: 'p-1', role: 'owner', displayName: 'Olu', kind: 'human' },
      }),
      execution_readiness: () =>
        readiness({
          ready: false,
          gates: [gate({ gateId: 'g-1', name: 'CRM' })],
          missing: [{ code: 'no_published_worker' }, { code: 'no_grant' }],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    await waitFor(() =>
      expect(
        [...screen.getByTestId('execution-readiness-missing').querySelectorAll('a')].map((a) =>
          a.getAttribute('href'),
        ),
      ).toEqual(['#/govern/catalog/packs/ops-base', '#/govern/access']),
    );
    expect(screen.getByTestId('execution-readiness-missing').textContent).toMatch(
      /去安装\s+ops-base/,
    );
    expect(screen.queryByTestId('execution-readiness-ask')).toBeNull();
  });

  it('re-reads when a page announces a change (a Worker published under the card)', async () => {
    let published = false;
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({
          ready: published,
          gates: [gate({ gateId: 'g-1', name: 'CRM' })],
          missing: published ? [] : [{ code: 'no_published_worker' }],
        }),
    });
    render(<ExecutionReadinessCard http={http} />);
    await screen.findByTestId('execution-readiness-missing');
    published = true;
    announceReadinessChange(http);
    await waitFor(() => expect(screen.queryByTestId('execution-readiness-missing')).toBeNull());
    expect(screen.getByTestId('execution-readiness-body').getAttribute('data-ready')).toBe('true');
  });

  it('surfaces a load error with retry', async () => {
    let attempt = 0;
    const http = scriptedHttp({
      execution_readiness: () => {
        attempt += 1;
        if (attempt === 1) throw new Error('boom');
        return readiness({ gates: [gate({ gateId: 'g-1', name: 'CRM' })] });
      },
    });
    render(<ExecutionReadinessCard http={http} />);
    await screen.findByTestId('execution-readiness-error');
    screen.getByRole('button', { name: /retry|重试/i }).click();
    await waitFor(() => expect(screen.getByTestId('execution-readiness-body')).toBeTruthy());
  });
});

describe('ExecutionReadinessCard in a trial workspace (legacy 624)', () => {
  it('with no system yet, says the admin agent asks to connect one, not that the entry agent has nothing', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ ready: false, gates: [], missing: [{ code: 'no_enabled_gate' }] }),
    });
    render(<ExecutionReadinessCard http={http} trialWorkspace={true} />);
    const missing = await screen.findByTestId('execution-readiness-missing');
    expect(missing.textContent).toContain('这个试验工作区还没有接入系统');
    expect(missing.textContent).toContain('管理员智能体会在对话里申请接入');
    expect(missing.textContent).not.toContain('还没有任何可以作用的系统');
    // Enabling a gate by hand is still offered.
    expect(missing.querySelector('a')?.getAttribute('href')).toBe('#/govern/systems');
  });

  it('with systems, names the entry agent in the summary', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ ready: false, gates: [gate({ gateId: 'g-1', name: 'CRM' })] }),
    });
    render(<ExecutionReadinessCard http={http} trialWorkspace={true} />);
    const summary = await screen.findByTestId('execution-readiness-summary');
    expect(summary.textContent).toBe('1 / 1 个系统，入口 agent（新对话）能用');
  });

  it('elsewhere it does not name the agent', async () => {
    const http = scriptedHttp({
      execution_readiness: () =>
        readiness({ ready: false, gates: [gate({ gateId: 'g-1', name: 'CRM' })] }),
    });
    render(<ExecutionReadinessCard http={http} />);
    const summary = await screen.findByTestId('execution-readiness-summary');
    expect(summary.textContent).toBe('1 / 1 个系统能用');
  });
});

describe('ExecutionReadinessCard — by role (#541 acceptance must-fix 2)', () => {
  it('an auditor, who may not read readiness, gets no card and no request', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({ id: 'ws-1', name: 'Acme', caller: { id: 'p-a', role: 'auditor' } }),
      get_agent_policy: () => ({ memberCanEditProfile: true }),
    });
    const { container } = render(<ExecutionReadinessCard http={http} />);
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    await waitFor(() => expect(container.innerHTML).toBe(''));
    expect(http.calls.some((c) => c.name === 'execution_readiness')).toBe(false);
  });
});
