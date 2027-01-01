// @vitest-environment jsdom
import type {
  ExecutionReadinessGateWire,
  ExecutionReadinessWire,
  OperationSummaryWire,
} from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteAccessProvider } from '../../hooks/useCanOpen.js';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { LangProvider } from '../../lib/i18n.js';
import type { SystemView } from '../../lib/router.js';
import { tipOf } from '../kit/info-tip.test-helpers.js';
import {
  type IssuedConnectionSecret,
  NO_HELD_BACK,
  SystemAccessDetail,
  type SystemAccessDetailProps,
} from './SystemAccessDetail.js';
import type { SystemOperationCounts } from './SystemAccessOperations.js';

afterEach(cleanup);

/** Who is reading: the workspace's owner. */
const WORKSPACE = {
  id: 'ws-1',
  name: 'Acme',
  createdAt: '2026-01-01T00:00:00Z',
  principalCount: 2,
  gatekeeperCount: 1,
  caller: { id: 'p-owner', role: 'owner', displayName: 'Self', kind: 'human' },
};

/** `get_gatekeeper` answers `result`; what else the detail asks for has nothing to say. */
function callerReturning(result: unknown | (() => unknown)): CapabilityCaller {
  return {
    call: vi.fn(async (name: string) => {
      if (name === 'get_workspace') return WORKSPACE;
      if (name !== 'get_gatekeeper') return { items: [] };
      return typeof result === 'function' ? (result as () => unknown)() : result;
    }) as CapabilityCaller['call'],
  };
}

const NO_COUNTS: SystemOperationCounts = {
  observeOperationCount: 0,
  executeOperationCount: 0,
  disabledOperations: [],
};

function readinessGate(counts: SystemOperationCounts): ExecutionReadinessGateWire {
  return {
    gateId: 'gk-1',
    name: 'notes',
    granted: true,
    publishedOperationCount: counts.observeOperationCount + counts.executeOperationCount,
    observeOperationCount: counts.observeOperationCount,
    executeOperationCount: counts.executeOperationCount,
    disabledOperations: [...counts.disabledOperations],
    definitionMismatch: [],
    excludedByPolicy: false,
    excludedByProfile: false,
    inEntryScope: true,
    workerDefinitionIds: [],
    status: 'direct',
  };
}

/** The detail of a gate the workspace connected itself, as its owner sees it, the tab held here as
 *  the page holds it. */
function Harness({
  http,
  counts = NO_COUNTS,
  initialView = 'actions',
  props = {},
}: {
  readonly http: CapabilityCaller;
  readonly counts?: SystemOperationCounts;
  readonly initialView?: SystemView;
  readonly props?: Partial<SystemAccessDetailProps>;
}) {
  const [view, setView] = useState<SystemView>(initialView);
  return (
    <SystemAccessDetail
      http={http}
      gate={readinessGate(counts)}
      healthInfo={{ linked: false }}
      view={view}
      onView={setView}
      plan={{
        drafts: [],
        publishableCount: 0,
        firstPublishes: [],
        heldForAPerson: [],
        heldBack: NO_HELD_BACK,
      }}
      operations={{ status: 'ready', data: [], refreshing: false, refreshError: null }}
      onRetryOperations={() => undefined}
      canPublish
      onPublished={() => undefined}
      workerNames={new Map()}
      directory={{ status: 'ready', rows: [] }}
      members={{
        byPrincipal: new Map(),
        failed: new Set(),
        loading: false,
        retry: () => undefined,
      }}
      canManage
      canDisconnect
      canReconnect
      onConnectionChanged={async () => undefined}
      onGrant={() => undefined}
      onRevoke={async () => undefined}
      selfPrincipalId="p-owner"
      onSecretIssued={() => undefined}
      {...props}
    />
  );
}

function renderDetail(
  http: CapabilityCaller,
  options: Omit<Parameters<typeof Harness>[0], 'http'> = {},
  platformAdmin = false,
) {
  return render(
    <PermissionsProvider>
      <RouteAccessProvider http={http} platformAdmin={platformAdmin}>
        <Harness http={http} {...options} />
      </RouteAccessProvider>
    </PermissionsProvider>,
  );
}

const renderAddress = (http: CapabilityCaller) => renderDetail(http, { initialView: 'address' });

describe('SystemAccessDetail', () => {
  it('renders a healthy gate (wire health "ok") with its operations', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'docker',
      kind: 'mcp',
      status: 'active',
      manifestVersion: 3,
      operationCount: 2,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [
        { name: 'docker.status', status: 'published', mode: 'observe' },
        { name: 'docker.restart', status: 'draft', mode: 'execute' },
      ],
      health: 'ok',
    });
    renderDetail(http);
    const health = await screen.findByTestId('gatekeeper-health');
    expect(health.textContent).toBe('健康');
    expect(health.className).toContain('chip-ok');
    expect(screen.getByText('docker.status')).toBeTruthy();
    expect(screen.getByText('docker.restart')).toBeTruthy();
  });

  it('a gate that refuses some of its own Operations says which, until a check finds it put right (legacy 1185)', async () => {
    let answer: Record<string, unknown> = {
      health: 'misconfigured',
      unusableOperations: ['host.uptime', 'host.disk'],
    };
    const http = callerReturning(() => gateWith(answer));
    renderDetail(http, { counts: { ...NO_COUNTS, observeOperationCount: 2 } });
    expect((await screen.findByTestId('gatekeeper-health')).textContent).toBe('配置不全');
    const notice = screen.getByTestId('system-unusable-operations');
    expect(notice.textContent).toContain('不放行下面 2 个动作');
    expect(
      screen.getAllByTestId('system-unusable-operations-name').map((name) => name.textContent),
    ).toEqual(['host.uptime', 'host.disk']);
    // Not one who can change the host: who to ask.
    expect(notice.textContent).toContain('请门的维护者');
    expect(notice.textContent).not.toContain('GATE_SSH_POLICY_FILE');
    expect(screen.getByTestId('system-access-my-reachability').textContent).toBe(
      '你：可直接调用门自己不放行的动作除外',
    );
    // It has no others.
    expect(notice.textContent).not.toContain('其余动作');

    answer = { health: 'ok' };
    fireEvent.click(screen.getByTestId('system-test-connection'));
    await waitFor(() => expect(screen.queryByTestId('system-unusable-operations')).toBeNull());
  });

  describe('legacy 1185: a gate whose own configuration refuses its reads', () => {
    const OPERATIONS = [
      { name: 'host.uptime', status: 'published', mode: 'observe' },
      { name: 'host.disk', status: 'published', mode: 'observe' },
      { name: 'host.disk', status: 'deprecated', mode: 'observe' },
      { name: 'host.restart', status: 'published', mode: 'execute' },
      { name: 'host.wipe', status: 'draft', mode: 'execute' },
    ];
    const operation = (name: string, mode: 'observe' | 'execute'): OperationSummaryWire => ({
      gatekeeperId: 'gk-1',
      name,
      mode,
      status: 'published',
      version: 1,
      blastRadius: 'low',
      autoApprovable: false,
    });
    const reachability = (status: 'direct' | 'via_worker') =>
      ({ gates: [{ ...readinessGate(NO_COUNTS), status }] }) as unknown as ExecutionReadinessWire;

    function renderRefusing(
      unusableOperations: readonly string[],
      props: Partial<SystemAccessDetailProps> = {},
    ) {
      const http = callerReturning(() =>
        gateWith({ health: 'misconfigured', unusableOperations, operations: OPERATIONS }),
      );
      renderDetail(http, {
        initialView: 'access',
        counts: { ...NO_COUNTS, observeOperationCount: 2, executeOperationCount: 1 },
        props: {
          operations: {
            status: 'ready',
            data: [
              operation('host.uptime', 'observe'),
              operation('host.disk', 'observe'),
              operation('host.restart', 'execute'),
            ],
            refreshing: false,
            refreshError: null,
          },
          ...props,
        },
      });
      return screen.findByTestId('system-unusable-operations');
    }
    const mine = () => screen.getByTestId('gatekeeper-reachability');

    it.each([
      [['host.uptime', 'host.disk'], '你：只读用不了', '任何只读动作'],
      [['host.uptime', 'host.disk', 'host.restart'], '你：用不了', '任何动作'],
    ] as const)(
      '%j refused: %s, and no grant is said to give reads',
      async (refused, chip, why) => {
        await renderRefusing(refused);
        expect(mine().textContent).toBe(chip);
        expect(mine().className).toContain('chip-warn');
        const line = screen.getByTestId('system-access-my-reachability').textContent;
        expect(line).toContain(why);
        expect(line).not.toContain('除外');
        const empty = screen.getByTestId('system-access-empty').textContent;
        expect(empty).toContain('现在用不了这个系统');
        expect(empty).not.toContain('只能用这个系统的只读动作');

        fireEvent.click(screen.getByTestId('system-access-by-action'));
        const who = screen
          .getAllByTestId('system-access-action-row')
          .find((row) => row.getAttribute('data-operation') === 'host.uptime');
        expect(who?.textContent).toContain('门自己的配置不放行它');
        expect(who?.textContent).not.toContain('成员都可以');
      },
    );

    it('one read left: still callable, except what the gate refuses', async () => {
      await renderRefusing(['host.uptime', 'host.restart']);
      expect(mine().textContent).toBe('你：可直接调用');
      expect(screen.getByTestId('system-access-my-reachability').textContent).toContain('除外');
      expect(screen.getByTestId('system-access-empty').textContent).toContain(
        '只能用这个系统的只读动作',
      );
    });

    it.each([
      ['direct', '只读用不了'],
      ['via_worker', '需委派'],
    ] as const)('a member whose access reads %s, every read refused: %s', async (status, chip) => {
      await renderRefusing(['host.uptime', 'host.disk'], {
        directory: {
          status: 'ready',
          rows: [
            {
              grantId: 'g-1',
              principalId: 'p-2',
              principalName: 'Lin',
              grantedBy: 'p-owner',
              createdAt: '2026-09-01T00:00:00.000Z',
            },
          ],
        },
        members: {
          byPrincipal: new Map([['p-2', reachability(status)]]),
          failed: new Set(),
          loading: false,
          retry: () => undefined,
        },
      });
      const row = screen.getByTestId('system-access-reachability');
      expect(row.querySelector('.chip')?.textContent).toContain(chip);
      expect(row.textContent).not.toContain('可直接调用');
    });

    it.each([
      ['suspended_by_platform', '平台已暂停'],
      ['not_granted', '用不了'],
    ] as const)('a member who cannot reach the gate (%s) reads %s', async (reason, chip) => {
      renderDetail(
        callerReturning(() => gateWith({ operations: OPERATIONS })),
        {
          initialView: 'access',
          props: {
            directory: {
              status: 'ready',
              rows: [
                {
                  grantId: 'g-1',
                  principalId: 'p-2',
                  principalName: 'Lin',
                  grantedBy: 'p-owner',
                  createdAt: '2026-09-01T00:00:00.000Z',
                },
              ],
            },
            members: {
              byPrincipal: new Map([
                [
                  'p-2',
                  {
                    gates: [{ ...readinessGate(NO_COUNTS), status: 'unreachable', reason }],
                  } as unknown as ExecutionReadinessWire,
                ],
              ]),
              failed: new Set(),
              loading: false,
              retry: () => undefined,
            },
          },
        },
      );
      const row = await screen.findByTestId('system-access-reachability');
      expect(row.querySelector('.chip')?.textContent).toBe(chip);
    });
  });

  describe('legacy 215: whether the gate checks the definition the platform approved', () => {
    function gateWith(operationDigestCheck?: 'declared' | 'undeclared') {
      return callerReturning({
        id: 'gk-1',
        name: 'notes',
        kind: 'http',
        status: 'active',
        operationCount: 0,
        createdAt: '2026-09-01T00:00:00.000Z',
        operations: [],
        health: 'ok',
        ...(operationDigestCheck ? { operationDigestCheck } : {}),
      });
    }

    it('a gate that does not say it checks is marked 未声明校验摘要 as a warning, with the two kinds it can be and who changes it', async () => {
      renderDetail(gateWith('undeclared'));
      const row = await screen.findByTestId('gatekeeper-digest-check');
      expect(row.querySelector('.tag.text-warn')?.textContent).toBe('未声明校验摘要');
      expect(row.querySelector('.text-danger')).toBeNull();
      // Not "does not check": a gate on gatekeeper-base from v0.46.0 checks without declaring it.
      expect(row.textContent).not.toContain('不校验摘要');
      expect(row.textContent).toContain('v0.46.0 起');
      expect(row.textContent).toContain('会校验，只是不声明');
      expect(row.textContent).toContain('平台照常调用它');
      expect(row.textContent).toContain('重建后');
    });

    it('a gate that says it checks reads as its own word, unmarked', async () => {
      renderDetail(gateWith('declared'));
      const row = await screen.findByTestId('gatekeeper-digest-check');
      expect(row.textContent).toBe('门声明会校验摘要：调用带来的定义和门运行的不一致时拒绝执行');
      expect(row.querySelector('.tag')).toBeNull();
    });

    it('no row when the gate gave no answer', async () => {
      renderDetail(gateWith());
      await screen.findByTestId('gatekeeper-health');
      expect(screen.queryByTestId('gatekeeper-digest-check')).toBeNull();
    });
  });

  it('legacy 674: a self-connected gate the platform suspended says so, why, and who lifts it, and keeps its operations listed', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'notes',
      kind: 'http',
      status: 'active',
      operationCount: 2,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [
        { name: 'notes.list', status: 'published', mode: 'observe' },
        { name: 'notes.archive', status: 'published', mode: 'execute' },
      ],
      // Legacy 872: the kernel does not probe a suspended gate, so the read carries no health.
      platformSuspension: { suspendedAt: '2026-11-07T09:00:00.000Z', reason: '安全审查中' },
    });
    renderDetail(http);
    const notice = await screen.findByTestId('gatekeeper-platform-suspension');
    expect(notice.textContent).toContain('平台暂停了这个门');
    expect(notice.textContent).toContain('原因：安全审查中');
    expect(notice.textContent).toContain('请平台管理员恢复它');
    expect(screen.queryByText('去「平台 · 集成」恢复它')).toBeNull();
    expect(screen.getByTestId('gatekeeper-health-not-checked').textContent).toBe(
      '平台暂停期间不检查',
    );
    expect(screen.queryByTestId('gatekeeper-health')).toBeNull();
    expect(screen.getByText('notes.list')).toBeTruthy();
    expect(screen.getByText('notes.archive')).toBeTruthy();
    expect(screen.queryByText('这个门没有动作')).toBeNull();
  });

  it('legacy 674: a reason the kernel read out masked says what [redacted] stands for', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'notes',
      kind: 'http',
      status: 'active',
      operationCount: 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [],
      platformSuspension: {
        suspendedAt: '2026-11-07T09:00:00.000Z',
        reason: 'token [redacted] leaked',
      },
    });
    renderDetail(http);
    const notice = await screen.findByTestId('gatekeeper-platform-suspension');
    expect(notice.textContent).toContain('token [redacted] leaked');
    expect(screen.getByTestId('gatekeeper-platform-suspension-redacted').textContent).toContain(
      '看起来像密码、令牌或密钥',
    );
  });

  it('legacy 674: a suspension with no reason says none was given', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'notes',
      kind: 'http',
      status: 'active',
      operationCount: 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [],
      platformSuspension: { suspendedAt: '2026-11-07T09:00:00.000Z' },
    });
    renderDetail(http);
    const notice = await screen.findByTestId('gatekeeper-platform-suspension');
    expect(notice.textContent).toContain('平台管理员没有写原因');
  });

  it('shows no suspension note for a gate the platform has not suspended', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'notes',
      kind: 'http',
      status: 'active',
      operationCount: 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [],
      health: 'ok',
    });
    renderDetail(http);
    await screen.findByTestId('gatekeeper-health');
    expect(screen.queryByTestId('gatekeeper-platform-suspension')).toBeNull();
  });

  it('legacy 701: an owner sees the address the kernel calls the gate at, and an open move to withdraw', async () => {
    const pending = {
      id: 'gac-1',
      gatekeeperId: 'gk-1',
      fromEndpoint: 'http://gate-a:8090',
      toEndpoint: 'https://gate-b.example.com',
      status: 'proposed',
      impact: {
        publishedOperationCount: 0,
        grantCount: 0,
        autoApprovedOperations: [],
        workerDefinitionCount: 0,
        inFlightActionRequestCount: 0,
      },
      previewDigest: 'p'.repeat(64),
      proposedBy: 'p-owner',
      createdAt: '2026-11-13T00:00:00.000Z',
      expiresAt: '2026-11-14T00:00:00.000Z',
      decidedAt: null,
      rejectionReason: null,
    };
    const http = callerReturning({
      id: 'gk-1',
      name: 'notes',
      kind: 'http',
      status: 'active',
      operationCount: 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [],
      health: 'ok',
      endpoint: 'http://gate-a:8090',
      pendingAddressChange: pending,
    });
    renderAddress(http);
    expect((await screen.findByTestId('gatekeeper-endpoint')).textContent).toBe(
      'http://gate-a:8090',
    );
    const notice = screen.getByTestId('gate-address-change-pending');
    expect(notice.textContent).toContain('换地址的申请在等平台管理员审批');
    expect(notice.textContent).toContain('https://gate-b.example.com');
    expect(screen.getByTestId('gate-address-change-withdraw')).toBeTruthy();
  });

  // Legacy 715: how the last proposal to move ended, for the owner, while none is open.
  const gateWith = (extra: Record<string, unknown>) => ({
    id: 'gk-1',
    name: 'notes',
    kind: 'http',
    status: 'active',
    operationCount: 0,
    createdAt: '2026-09-01T00:00:00.000Z',
    operations: [],
    health: 'ok',
    endpoint: 'http://gate-a:8090',
    ...extra,
  });
  const outcome = (extra: Record<string, unknown>) => ({
    id: 'gac-1',
    gatekeeperId: 'gk-1',
    fromEndpoint: 'http://gate-a:8090',
    toEndpoint: 'https://gate-b.example.com',
    createdAt: '2026-11-12T00:00:00.000Z',
    endedAt: '2026-11-12T06:00:00.000Z',
    rejectionReason: null,
    accountCredentialsLeftOnOldHost: false,
    ...extra,
  });

  it('legacy 715: a rejected move says so, with the reason given and the way back', async () => {
    renderAddress(
      callerReturning(
        gateWith({
          lastAddressChangeOutcome: outcome({
            status: 'rejected',
            rejectionReason: 'Use the TLS listener, token [redacted] was in the note',
          }),
        }),
      ),
    );
    const notice = await screen.findByTestId('gate-address-change-outcome');
    expect(notice.textContent).toContain('换地址的申请被平台管理员驳回了');
    expect(notice.textContent).toContain('https://gate-b.example.com');
    expect(screen.getByTestId('gate-address-change-outcome-reason').textContent).toMatch(
      /^原因：Use the TLS listener, token \[redacted\] was in the note$/,
    );
    expect(screen.getByTestId('gate-address-change-outcome-redacted')).toBeTruthy();
    expect(notice.textContent).toContain('「更换地址」重新申请');
    expect(notice.textContent).toContain('「重新签发连接密钥」');
  });

  it('legacy 715: a rejected move with no reason says none was given', async () => {
    renderAddress(
      callerReturning(gateWith({ lastAddressChangeOutcome: outcome({ status: 'rejected' }) })),
    );
    expect((await screen.findByTestId('gate-address-change-outcome-reason')).textContent).toBe(
      '平台管理员没有写原因。',
    );
  });

  it('legacy 715: an expired move says nobody decided it, and the way back', async () => {
    renderAddress(
      callerReturning(gateWith({ lastAddressChangeOutcome: outcome({ status: 'expired' }) })),
    );
    const notice = await screen.findByTestId('gate-address-change-outcome');
    expect(notice.textContent).toContain('换地址的申请过期了，没有生效');
    expect(notice.textContent).toContain('24 小时内没有平台管理员处理');
    expect(notice.textContent).toContain('「重新签发连接密钥」');
    expect(screen.queryByTestId('gate-address-change-outcome-reason')).toBeNull();
  });

  it('legacy 715: an applied move says where from and to, and reminds the owner what may stay at the old address', async () => {
    renderAddress(
      callerReturning(
        gateWith({
          endpoint: 'https://gate-b.example.com',
          lastAddressChangeOutcome: outcome({
            status: 'applied',
            accountCredentialsLeftOnOldHost: true,
          }),
        }),
      ),
    );
    const notice = await screen.findByTestId('gate-address-change-outcome');
    expect(notice.textContent).toContain('门已换到新地址');
    expect(notice.textContent).toContain('http://gate-a:8090');
    expect(notice.textContent).toContain('https://gate-b.example.com');
    // A reminder, not an assertion: the flag is a fact of the moment the move was applied, and the
    // kernel does not know whether the owner cleared them since (review of #1166).
    expect(notice.textContent).toContain(
      '原来地址上的门如果还留着这些账号凭证，请到那台主机上清除',
    );
    expect(notice.textContent).not.toContain('重新申请');
  });

  it('legacy 668 (UX of #1168): the outcome folds to one line once the gate answers at its address or a week on', async () => {
    const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    // A recent rejection while the gate does not answer: open, as it is what to act on.
    renderAddress(
      callerReturning(
        gateWith({
          health: 'unreachable',
          lastAddressChangeOutcome: outcome({ status: 'rejected', endedAt: recent }),
        }),
      ),
    );
    await screen.findByTestId('gate-address-change-outcome');
    expect(screen.queryByTestId('gate-address-change-outcome-folded')).toBeNull();
    cleanup();

    // The gate answers at its current address: the headline and when, the rest a click away.
    renderAddress(
      callerReturning(
        gateWith({
          health: 'ok',
          lastAddressChangeOutcome: outcome({ status: 'rejected', endedAt: recent }),
        }),
      ),
    );
    let folded = (await screen.findByTestId(
      'gate-address-change-outcome-folded',
    )) as HTMLDetailsElement;
    expect(folded.open).toBe(false);
    expect(folded.querySelector('summary')?.textContent).toMatch(
      /^换地址的申请被平台管理员驳回了 · /,
    );
    expect(within(folded).getByTestId('gate-address-change-outcome')).toBeTruthy();
    cleanup();

    // More than a week on, also while the gate does not answer.
    renderAddress(
      callerReturning(
        gateWith({
          health: 'unreachable',
          lastAddressChangeOutcome: outcome({
            status: 'applied',
            endedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
          }),
        }),
      ),
    );
    folded = (await screen.findByTestId(
      'gate-address-change-outcome-folded',
    )) as HTMLDetailsElement;
    expect(folded.querySelector('summary')?.textContent).toMatch(/^门已换到新地址 · /);
  });

  it('legacy 715: a withdrawn move shows nothing, and no outcome shows while a move is open', async () => {
    renderAddress(
      callerReturning(gateWith({ lastAddressChangeOutcome: outcome({ status: 'withdrawn' }) })),
    );
    await screen.findByTestId('gatekeeper-health');
    expect(screen.queryByTestId('gate-address-change-outcome')).toBeNull();
    cleanup();

    renderAddress(
      callerReturning(
        gateWith({
          pendingAddressChange: {
            id: 'gac-2',
            gatekeeperId: 'gk-1',
            fromEndpoint: 'http://gate-a:8090',
            toEndpoint: 'https://gate-c.example.com',
            status: 'proposed',
            impact: {
              publishedOperationCount: 0,
              grantCount: 0,
              autoApprovedOperations: [],
              workerDefinitionCount: 0,
              inFlightActionRequestCount: 0,
            },
            previewDigest: 'p'.repeat(64),
            proposedBy: 'p-owner',
            createdAt: '2026-11-13T00:00:00.000Z',
            expiresAt: '2026-11-14T00:00:00.000Z',
            decidedAt: null,
            rejectionReason: null,
          },
          lastAddressChangeOutcome: outcome({ status: 'rejected', rejectionReason: 'No.' }),
        }),
      ),
    );
    await screen.findByTestId('gate-address-change-pending');
    expect(screen.queryByTestId('gate-address-change-outcome')).toBeNull();
  });

  it('legacy 701: without the address (not an owner, or a platform gate) no address row shows', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'notes',
      kind: 'http',
      status: 'active',
      operationCount: 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [],
      health: 'ok',
    });
    // A platform gate, asked for its address by a link.
    renderDetail(http, {
      initialView: 'address',
      props: { healthInfo: { linked: true } },
    });
    await screen.findByTestId('gatekeeper-health');
    expect(screen.queryByTestId('system-view-address')).toBeNull();
    expect(screen.queryByTestId('system-view-secret')).toBeNull();
    expect(screen.getByTestId('system-view-access').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('gatekeeper-endpoint')).toBeNull();
    cleanup();
    // Not an owner: the same.
    renderDetail(http, { initialView: 'secret', props: { canManage: false } });
    await screen.findByTestId('gatekeeper-health');
    expect(screen.queryByTestId('system-view-address')).toBeNull();
    expect(screen.queryByTestId('gatekeeper-rotate-secret')).toBeNull();
  });

  it('「测试连接」 asks the gate again and says what it found and when', async () => {
    let health = 'unreachable';
    const http = callerReturning(() => gateWith({ health }));
    const onHealthRead = vi.fn();
    renderDetail(http, { props: { onHealthRead } });
    expect((await screen.findByTestId('gatekeeper-health')).textContent).toBe('不可达');
    health = 'ok';
    screen.getByTestId('system-test-connection').focus();
    fireEvent.click(screen.getByTestId('system-test-connection'));
    expect(document.activeElement).toBe(screen.getByTestId('system-test-connection'));
    await waitFor(() => expect(screen.getByTestId('gatekeeper-health').textContent).toBe('健康'));
    expect(screen.getByTestId('gatekeeper-health').parentElement?.textContent).toContain('检查');
    expect(onHealthRead.mock.calls).toEqual([
      ['gk-1', 'unreachable'],
      ['gk-1', 'ok'],
    ]);
  });

  it('a check that does not go through says so and keeps the last result, marked as the last one', async () => {
    let fail = false;
    const http = callerReturning(() =>
      fail
        ? Promise.reject(new HttpError('capability_error', 'boom', 'internal_error'))
        : gateWith({}),
    );
    renderDetail(http);
    await screen.findByTestId('gatekeeper-health');
    fail = true;
    fireEvent.click(screen.getByTestId('system-test-connection'));
    expect((await screen.findByTestId('gatekeeper-detail-stale')).textContent).toContain(
      '上面是上一次的结果',
    );
    expect(screen.getByTestId('gatekeeper-health').textContent).toBe('健康');
  });

  it('a new connection secret goes to the page, which outlives this system being closed', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const http: CapabilityCaller = {
      call: vi.fn(async (name: string) =>
        name === 'rotate_connection_secret'
          ? new Promise((resolve) => {
              answer = resolve;
            })
          : name === 'get_workspace'
            ? WORKSPACE
            : gateWith({}),
      ) as CapabilityCaller['call'],
    };
    const onSecretIssued = vi.fn<(issued: IssuedConnectionSecret) => void>();
    const { unmount } = renderDetail(http, { initialView: 'secret', props: { onSecretIssued } });
    fireEvent.click(await screen.findByTestId('gatekeeper-rotate-secret'));
    const confirm = await screen.findByTestId('gatekeeper-rotate-secret-confirm');
    const issue = within(confirm).getByRole('button', { name: '签发' }) as HTMLButtonElement;
    await waitFor(() => expect(issue.disabled).toBe(false));
    fireEvent.click(issue);
    await waitFor(() =>
      expect(http.call).toHaveBeenCalledWith('rotate_connection_secret', { gatekeeperId: 'gk-1' }),
    );
    unmount();
    answer({ connectionSecret: 'example-shown-once' });
    await waitFor(() =>
      expect(onSecretIssued).toHaveBeenCalledWith({
        gateName: 'notes',
        secret: 'example-shown-once',
      }),
    );
  });

  it('legacy 232: an old Operation name with a hidden character shows it as \\u{XXXX}', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'docker',
      kind: 'mcp',
      status: 'active',
      operationCount: 1,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [{ name: 'docker.\u202Erestart', status: 'published', mode: 'execute' }],
      health: 'ok',
    });
    renderDetail(http);
    expect(await screen.findByText('docker.\\u{202E}restart')).toBeTruthy();
    expect(screen.queryByText('docker.\u202Erestart')).toBeNull();
  });

  it('legacy 271: an unreachable gate reads 不可达, not 未知', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'docker',
      kind: 'mcp',
      status: 'active',
      operationCount: 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [],
      health: 'unreachable',
    });
    renderDetail(http);
    const health = await screen.findByTestId('gatekeeper-health');
    expect(health.textContent).toBe('不可达');
    expect(health.className).toContain('chip-danger');
    expect(screen.getByText('这个门没有动作')).toBeTruthy();
  });

  it('legacy 271: a gate whose credential is refused reads 凭证被拒 (#1394 UX P2)', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'docker',
      kind: 'mcp',
      status: 'active',
      operationCount: 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [],
      health: 'unauthorized',
    });
    renderDetail(http);
    const health = await screen.findByTestId('gatekeeper-health');
    expect(health.textContent).toBe('凭证被拒');
    expect(health.getAttribute('data-status')).toBe('unauthorized');
    expect(health.className).toContain('chip-danger');
  });

  it('renders the error banner when get_gatekeeper answers not_found (B6: no "not live yet" placeholder)', async () => {
    const http = callerReturning(() =>
      Promise.reject(new HttpError('capability_error', 'no such gatekeeper', 'not_found')),
    );
    renderDetail(http);
    await screen.findByTestId('gatekeeper-detail-error');
  });

  it('UX acceptance of #567 P3: a draft held back for a gate-owned param is marked, not shown as an ordinary draft', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'orders',
      kind: 'http',
      status: 'active',
      manifestVersion: 1,
      operationCount: 2,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [
        { name: 'stock.get', status: 'published', mode: 'observe' },
        {
          name: 'orders.lookup',
          status: 'draft',
          mode: 'observe',
          gateOwnedParams: [{ param: 'Authorization', location: 'header' }],
        },
      ],
      health: 'ok',
    });
    renderDetail(http);
    const chip = await screen.findByTestId('gatekeeper-op-held-orders.lookup');
    expect(chip.textContent).toBe('发布不了');
    expect(tipOf(chip)).toContain('Authorization（请求头）');
    expect(screen.queryByTestId('gatekeeper-op-held-stock.get')).toBeNull();
  });
  it('review #501 on #577 ②: versions of one name listed side by side each say their version; a name listed once does not', async () => {
    const http = callerReturning({
      id: 'gk-1',
      name: 'orders',
      kind: 'http',
      status: 'active',
      manifestVersion: 4,
      operationCount: 3,
      createdAt: '2026-09-01T00:00:00.000Z',
      operations: [
        { name: 'stock.get', version: 1, status: 'published', mode: 'observe' },
        { name: 'orders.lookup', version: 3, status: 'published', mode: 'observe' },
        { name: 'orders.lookup', version: 2, status: 'deprecated', mode: 'observe' },
      ],
      health: 'ok',
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderDetail(http);
    expect((await screen.findByTestId('gatekeeper-op-version-orders.lookup-3')).textContent).toBe(
      'v3',
    );
    expect(screen.getByTestId('gatekeeper-op-version-orders.lookup-2').textContent).toBe('v2');
    expect(screen.queryByTestId('gatekeeper-op-version-stock.get-1')).toBeNull();
    // Rows keyed by name alone would make React warn about two children with one key.
    expect(error.mock.calls.some((call) => String(call[0]).includes('same key'))).toBe(false);
    error.mockRestore();
  });
  describe('legacy 383: the Operation count reads like the systems list', () => {
    const gate = (operations: unknown[]) =>
      callerReturning({
        id: 'gk-1',
        name: 'stock',
        kind: 'http',
        status: 'active',
        operationCount: operations.length,
        createdAt: '2026-09-01T00:00:00.000Z',
        operations,
        health: 'ok',
      });

    it('splits published read and write, then drafts and deprecated versions', async () => {
      renderDetail(
        gate([
          { name: 'stock.list', status: 'published', mode: 'observe' },
          { name: 'stock.get', status: 'published', mode: 'observe' },
          { name: 'stock.sell', status: 'published', mode: 'execute' },
          { name: 'stock.sell', status: 'deprecated', version: 1, mode: 'execute' },
          { name: 'stock.buy', status: 'draft', mode: 'execute' },
        ]),
        { counts: card(2, 1) },
      );
      const counts = await screen.findByTestId('gatekeeper-op-counts');
      expect(counts.textContent).toBe('已发布 2 个只读 · 1 个写 · 1 个草稿 · 1 个已弃用的旧版本');
      expect(screen.queryByTestId('gatekeeper-platform-disabled')).toBeNull();
    });

    const card = (read: number, write: number, disabled: string[] = []) => ({
      observeOperationCount: read,
      executeOperationCount: write,
      disabledOperations: disabled,
    });

    it('repeats the list’s published counts, says how many of them the platform disabled, and names those', async () => {
      // The card counts 2 read and 1 write; get_gatekeeper lists only stock.list.
      renderDetail(gate([{ name: 'stock.list', status: 'published', mode: 'observe' }]), {
        counts: card(2, 1, ['stock.get', 'stock.sell']),
      });
      const counts = await screen.findByTestId('gatekeeper-op-counts');
      expect(counts.textContent).toBe(
        '已发布 2 个只读 · 1 个写；其中 2 个被平台停用，下面没有列出',
      );
      const notice = screen.getByTestId('gatekeeper-platform-disabled');
      expect(notice.textContent).toContain('平台停用了这个门上已发布的 2 个');
      expect(notice.textContent).toContain('stock.get、stock.sell。它们不在下面列出');
      expect(notice.textContent).toContain('上面的已发布数包括它们');
      expect(notice.textContent).toContain('请平台管理员重新启用');
    });

    it('legacy 1144: a platform administrator is sent to where it is undone, not told to ask one', async () => {
      const detail = gate([{ name: 'stock.list', status: 'published', mode: 'observe' }]);
      renderDetail(detail, { counts: card(1, 1, ['stock.sell']) }, true);
      const link = await screen.findByTestId('gatekeeper-platform-disabled-enable');
      expect(link.getAttribute('href')).toBe('#/platform/integrations');
      expect(screen.getByTestId('gatekeeper-platform-disabled').textContent).not.toContain(
        '请平台管理员',
      );
    });

    it('says 「它」 for one, and the list is disabled rather than 「这个门没有 Operation」 when every published one is', async () => {
      renderDetail(gate([]), { counts: card(1, 0, ['stock.list']) });
      const counts = await screen.findByTestId('gatekeeper-op-counts');
      expect(counts.textContent).toBe(
        '已发布 1 个只读 · 0 个写；其中 1 个被平台停用，下面没有列出',
      );
      const notice = screen.getByTestId('gatekeeper-platform-disabled').textContent ?? '';
      expect(notice).toContain('平台停用了这个门上已发布的 1 个');
      expect(notice).toContain('stock.list。它不在下面列出');
      expect(notice).toContain('已发布数包括它。');
      expect(notice).not.toContain('它们');
      expect(screen.getByText('没有可列出的动作：已发布的都被平台停用了')).toBeTruthy();
      expect(screen.queryByText('这个门没有动作')).toBeNull();
    });

    it('does not repeat a disabled name the list still shows (a suspended gate keeps its Operations listed)', async () => {
      renderDetail(gate([{ name: 'stock.list', status: 'published', mode: 'observe' }]), {
        counts: card(1, 0, ['stock.list']),
      });
      await screen.findByTestId('gatekeeper-op-counts');
      expect(screen.getByTestId('gatekeeper-op-counts').textContent).toBe(
        '已发布 1 个只读 · 0 个写',
      );
      expect(screen.queryByTestId('gatekeeper-platform-disabled')).toBeNull();
    });

    it('reads in English, singular for one', async () => {
      localStorage.setItem('nexttime.lang', 'en');
      try {
        render(
          <LangProvider>
            <PermissionsProvider>
              <Harness
                http={gate([
                  { name: 'stock.list', status: 'published', mode: 'observe' },
                  { name: 'stock.buy', status: 'draft', mode: 'execute' },
                ])}
                counts={card(1, 1, ['stock.sell'])}
              />
            </PermissionsProvider>
          </LangProvider>,
        );
        const counts = await screen.findByTestId('gatekeeper-op-counts');
        expect(counts.textContent).toBe(
          'Published: 1 read · 1 write; 1 of them disabled by the platform, not listed below · 1 draft',
        );
        expect(screen.getByTestId('gatekeeper-platform-disabled').textContent).toContain(
          'The platform disabled a published action on this gate: stock.sell. It is not listed below',
        );
      } finally {
        localStorage.removeItem('nexttime.lang');
      }
    });
  });
});
