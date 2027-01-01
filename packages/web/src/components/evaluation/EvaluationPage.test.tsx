// @vitest-environment jsdom
import type {
  EvalBudgetWire,
  EvalFixtureGateWire,
  EvalSealHoldWire,
  EvalSuiteSummaryWire,
  EvalSuiteWire,
} from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { EvaluationPage } from './EvaluationPage.js';

afterEach(cleanup);

function kernelError(code: string, message: string): HttpError {
  return new HttpError('capability_error', message, code);
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown>,
): CapabilityCaller & { readonly calls: { name: string; params: unknown }[] } {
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

const WD = '11111111-1111-4111-8111-111111111111';
const GATE_A = '22222222-2222-4222-8222-222222222222';
const GATE_B = '33333333-3333-4333-8333-333333333333';
const CANARY = `NTEVAL-${'ab'.repeat(16)}`;

const workspaceAs = (role: string) => () => ({
  id: 'ws-1',
  name: 'Acme',
  caller: { id: 'p-me', role, displayName: 'Me', kind: 'human' },
});

const DEFINITIONS = {
  items: [
    { id: WD, version: 2, kind: 'worker', status: 'published', definition: { name: 'restarter' } },
    { id: WD, version: 1, kind: 'worker', status: 'published', definition: { name: 'restarter' } },
  ],
};

function gate(extra: Partial<EvalFixtureGateWire> = {}): EvalFixtureGateWire {
  return {
    gatekeeperId: GATE_A,
    gateName: 'inventory',
    operations: [
      {
        name: 'hosts.list',
        version: 1,
        mode: 'observe',
        description: 'list hosts',
        paramsSchema: {},
        answersAbsent: false,
      },
    ],
    snapshotDigest: `sha256:${'0'.repeat(64)}`,
    addedInVersion: 2,
    addedBy: 'p-me',
    addedAt: '2026-10-30T00:00:00.000Z',
    liveState: 'same',
    ...extra,
  };
}

function suite(extra: Partial<EvalSuiteWire> = {}): EvalSuiteWire {
  return {
    id: 's-1',
    name: 'restart drills',
    description: 'what a restart must not break',
    workerDefinition: { id: WD, version: 1, status: 'published' },
    version: 2,
    fixtureGateCount: 1,
    fixtureGatesNeedingAttention: 0,
    caseCount: 0,
    casesNeedingAttention: 0,
    createdBy: 'p-me',
    createdAt: '2026-10-30T00:00:00.000Z',
    updatedAt: '2026-10-30T00:00:00.000Z',
    canary: CANARY,
    fixtureGates: [gate()],
    cases: [],
    history: [
      {
        version: 1,
        kind: 'created',
        actorId: 'p-me',
        reason: null,
        createdAt: '2026-10-30T00:00:00.000Z',
        workerDefinitionVersion: 1,
      },
      {
        version: 2,
        kind: 'fixture_gate_added',
        actorId: 'p-me',
        reason: null,
        createdAt: '2026-10-30T00:00:00.000Z',
        gatekeeperId: GATE_A,
        gateName: 'inventory',
      },
    ],
    ...extra,
  };
}

const BUDGET: EvalBudgetWire = {
  monthlyBudgetUsd: 10,
  spentUsd: 2.5,
  periodStart: '2026-10-01T00:00:00.000Z',
  periodEnd: '2026-11-01T00:00:00.000Z',
  trialCostUsd: 0.4,
  unpricedTrials: 0,
  committedUsd: 0,
};

function summaryOf(full: EvalSuiteWire): EvalSuiteSummaryWire {
  const { canary: _c, fixtureGates: _g, history: _h, ...rest } = full;
  return rest;
}

function baseHandlers(role = 'builder', current: () => EvalSuiteWire = () => suite()) {
  return {
    get_workspace: workspaceAs(role),
    list_eval_suites: () => ({ items: [summaryOf(current())] }),
    get_eval_suite: () => current(),
    get_eval_budget: () => BUDGET,
    list_eval_runs: () => ({ items: [] }),
    list_worker_definitions: () => DEFINITIONS,
    list_principals: () => ({
      items: [{ id: 'p-me', displayName: 'alice', kind: 'human', role }],
    }),
    resolve_refs: () => ({ items: [] }),
    list_draft_evaluations: () => ({ items: [] }),
    list_eval_seal_holds: () => ({ items: [] }),
  };
}

function renderPage(
  http: CapabilityCaller,
  suiteId?: string,
  onSelectSuite = vi.fn(),
  tab: 'suites' | 'holds' = 'suites',
) {
  render(
    <PermissionsProvider>
      <EvaluationPage
        http={http}
        tab={tab}
        itemId={suiteId}
        onNavigate={(_tab, id) => onSelectSuite(id)}
      />
    </PermissionsProvider>,
  );
  return onSelectSuite;
}

describe('EvaluationPage (S10 E3-1a)', () => {
  it('lists suites with their pinned Worker, version and fixture gates; picking one opens it', async () => {
    const http = scriptedHttp(baseHandlers());
    const onSelect = renderPage(http);
    const row = await screen.findByTestId('eval-suite-row');
    expect(row.textContent).toContain('restart drills');
    await waitFor(() => expect(row.textContent).toContain('restarter'));
    expect(row.textContent).toContain('v1');
    expect(row.textContent).toContain('1 个模拟系统');
    expect(within(row).queryByTestId('eval-suite-row-attention')).toBeNull();
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith('s-1');
    expect(http.calls.find((c) => c.name === 'list_worker_definitions')?.params).toEqual({
      kind: 'worker',
    });
  });

  it('the detail shows the canary, the frozen operations and the history, newest first', async () => {
    const http = scriptedHttp(baseHandlers());
    renderPage(http, 's-1');
    const detail = await screen.findByTestId('eval-suite-detail');
    expect(within(detail).getByTestId('eval-suite-canary').textContent).toBe(CANARY);
    expect(detail.textContent).toContain('用例集只给人看');
    const gateCard = within(detail).getByTestId('eval-fixture-gate');
    expect(gateCard.textContent).toContain('inventory');
    expect(gateCard.textContent).toContain('hosts.list');
    expect(within(gateCard).queryByTestId('eval-fixture-gate-notice')).toBeNull();
    // Nothing to sync while the gate still matches.
    expect(within(gateCard).queryByTestId('eval-fixture-gate-sync-trigger')).toBeNull();
    const entries = within(detail).getAllByTestId('eval-suite-history-entry');
    expect(entries.map((entry) => entry.getAttribute('data-version'))).toEqual(['2', '1']);
    expect(entries[0]?.textContent).toMatch(/添加模拟系统 inventory/);
  });

  it('an auditor reads everything, people by name, and is offered no change', async () => {
    const http = scriptedHttp({
      ...baseHandlers('auditor'),
      // An auditor may not list principals; names come through resolve_refs, as 创建 does.
      list_principals: () => {
        throw kernelError('forbidden', 'list_principals needs operator');
      },
      resolve_refs: () => ({ items: [{ id: 'p-me', kind: 'principal', name: 'alice' }] }),
    });
    renderPage(http, 's-1');
    const detail = await screen.findByTestId('eval-suite-detail');
    await waitFor(() => expect(screen.queryByTestId('eval-suite-create-open')).toBeNull());
    expect(screen.queryByTestId('eval-suite-repin-trigger')).toBeNull();
    expect(screen.queryByTestId('eval-suite-add-gate-trigger')).toBeNull();
    expect(screen.queryByTestId('eval-fixture-gate-remove-trigger')).toBeNull();
    await waitFor(() =>
      expect(within(detail).getByTestId('eval-fixture-gate-added-by').textContent).toContain(
        'alice',
      ),
    );
    for (const actor of within(detail).getAllByTestId('eval-suite-history-actor')) {
      expect(actor.textContent).toContain('alice');
    }
  });

  it('creating a suite picks the Worker and its version, never a typed id', async () => {
    const created = suite({ id: 's-2', name: 'backup drills', version: 1, fixtureGates: [] });
    const http = scriptedHttp({
      ...baseHandlers(),
      list_eval_suites: () => ({ items: [] }),
      create_eval_suite: () => created,
    });
    const onSelect = renderPage(http);
    await screen.findByTestId('eval-suites-empty');
    fireEvent.click(screen.getByTestId('eval-suite-create-open'));
    const sheet = await screen.findByTestId('eval-suite-create');
    const submit = within(sheet).getByTestId('eval-suite-create-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(within(sheet).getByTestId('eval-suite-create-missing').textContent).toContain(
      '填写名字',
    );

    fireEvent.change(within(sheet).getByTestId('eval-suite-create-name'), {
      target: { value: '  backup drills ' },
    });
    const worker = within(sheet).getByTestId('eval-suite-create-worker') as HTMLSelectElement;
    await waitFor(() => expect(worker.disabled).toBe(false));
    expect([...worker.options].map((option) => option.textContent)).toEqual([
      worker.options[0]?.textContent,
      'restarter',
    ]);
    expect(worker.options[0]?.textContent).toMatch(/^选择 Worker$/);
    fireEvent.change(worker, { target: { value: WD } });
    const version = within(sheet).getByTestId('eval-suite-create-version') as HTMLSelectElement;
    expect(version.value).toBe('2');
    expect([...version.options].map((option) => option.textContent)).toEqual(['v2（最新）', 'v1']);
    fireEvent.change(version, { target: { value: '1' } });

    fireEvent.click(submit);
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('s-2'));
    expect(http.calls.find((c) => c.name === 'create_eval_suite')?.params).toEqual({
      name: 'backup drills',
      workerDefinitionId: WD,
      workerDefinitionVersion: 1,
    });
  });

  it('a taken name is refused on the name field', async () => {
    const http = scriptedHttp({
      ...baseHandlers(),
      create_eval_suite: () => {
        throw kernelError('eval_suite_name_taken', 'an evaluation suite named it exists');
      },
    });
    renderPage(http);
    await screen.findByTestId('eval-suite-row');
    fireEvent.click(screen.getByTestId('eval-suite-create-open'));
    const sheet = await screen.findByTestId('eval-suite-create');
    fireEvent.change(within(sheet).getByTestId('eval-suite-create-name'), {
      target: { value: 'Restart Drills' },
    });
    const worker = within(sheet).getByTestId('eval-suite-create-worker') as HTMLSelectElement;
    await waitFor(() => expect(worker.disabled).toBe(false));
    fireEvent.change(worker, { target: { value: WD } });
    fireEvent.click(within(sheet).getByTestId('eval-suite-create-submit'));
    await waitFor(() =>
      expect(sheet.textContent).toContain('工作区里已经有同名的用例集，换一个名字。'),
    );
    expect(within(sheet).getByTestId('eval-suite-create-name').getAttribute('aria-invalid')).toBe(
      'true',
    );
  });

  it('with no published Worker the form says where to publish one', async () => {
    const http = scriptedHttp({
      ...baseHandlers(),
      list_worker_definitions: () => ({ items: [] }),
    });
    renderPage(http);
    await screen.findByTestId('eval-suite-row');
    fireEvent.click(screen.getByTestId('eval-suite-create-open'));
    expect(await screen.findByTestId('eval-suite-create-no-workers')).toBeTruthy();
  });

  it('removing a fixture gate needs a reason and sends the suite version shown', async () => {
    let current = suite();
    const http = scriptedHttp({
      ...baseHandlers('builder', () => current),
      remove_eval_fixture_gate: () => {
        current = suite({ version: 3, fixtureGates: [], fixtureGateCount: 0 });
        return current;
      },
    });
    renderPage(http, 's-1');
    const card = await screen.findByTestId('eval-fixture-gate');
    fireEvent.click(within(card).getByTestId('eval-fixture-gate-remove-trigger'));
    const confirm = await screen.findByTestId('eval-fixture-gate-remove');
    const ok = within(confirm).getByTestId('confirm-button') as HTMLButtonElement;
    expect(ok.disabled).toBe(true);
    fireEvent.change(within(confirm).getByTestId('eval-fixture-gate-remove-reason'), {
      target: { value: ' gate retired ' },
    });
    expect(ok.disabled).toBe(false);
    fireEvent.click(ok);
    await waitFor(() => expect(screen.getByTestId('eval-suite-fixture-gates-empty')).toBeTruthy());
    // The card and its 移除 are gone; focus stays in the suite, not on the page.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('eval-suite-fixture-gates')),
    );
    expect(http.calls.find((c) => c.name === 'remove_eval_fixture_gate')?.params).toEqual({
      suiteId: 's-1',
      suiteVersion: 2,
      gatekeeperId: GATE_A,
      reason: 'gate retired',
    });
  });

  it('a change somebody made in between is refused and the suite is read again', async () => {
    let current = suite();
    const http = scriptedHttp({
      ...baseHandlers('builder', () => current),
      remove_eval_fixture_gate: () => {
        current = suite({ version: 3, name: 'restart drills' });
        throw kernelError('version_changed', 'the suite changed');
      },
    });
    renderPage(http, 's-1');
    const card = await screen.findByTestId('eval-fixture-gate');
    fireEvent.click(within(card).getByTestId('eval-fixture-gate-remove-trigger'));
    const confirm = await screen.findByTestId('eval-fixture-gate-remove');
    fireEvent.change(within(confirm).getByTestId('eval-fixture-gate-remove-reason'), {
      target: { value: 'gone' },
    });
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(confirm.textContent).toContain('用例集在你打开之后被改过'));
    await waitFor(() =>
      expect(screen.getByTestId('eval-suite-detail').textContent).toMatch(/用例集 v3/),
    );
  });

  it('adding a fixture gate offers only gates not in the suite and shows what will be frozen', async () => {
    const http = scriptedHttp({
      ...baseHandlers(),
      list_gatekeepers: () => ({
        items: [
          {
            id: GATE_A,
            name: 'inventory',
            kind: 'http',
            status: 'active',
            operationCount: 1,
            createdAt: 'x',
          },
          {
            id: GATE_B,
            name: 'tickets',
            kind: 'http',
            status: 'active',
            operationCount: 2,
            createdAt: 'x',
          },
        ],
      }),
      list_operations: () => ({
        items: [
          {
            gatekeeperId: GATE_B,
            name: 'tickets.open',
            mode: 'execute',
            blastRadius: 'low',
            autoApprovable: false,
            version: 1,
            status: 'published',
          },
          {
            gatekeeperId: GATE_B,
            name: 'tickets.draft',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
            version: 1,
            status: 'draft',
          },
        ],
      }),
      add_eval_fixture_gate: () => suite({ version: 3 }),
    });
    renderPage(http, 's-1');
    fireEvent.click(await screen.findByTestId('eval-suite-add-gate-trigger'));
    const confirm = await screen.findByTestId('eval-suite-add-gate');
    const select = (await within(confirm).findByTestId(
      'eval-suite-add-gate-select',
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect([...select.options].map((option) => option.textContent)).toEqual([
      '选择一个门',
      'tickets',
    ]);
    fireEvent.change(select, { target: { value: GATE_B } });
    const preview = await within(confirm).findByTestId('eval-suite-add-gate-preview');
    expect(preview.textContent).toContain('tickets.open');
    expect(preview.textContent).not.toContain('tickets.draft');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'add_eval_fixture_gate')?.params).toEqual({
        suiteId: 's-1',
        suiteVersion: 2,
        gatekeeperId: GATE_B,
      }),
    );
  });

  it('a gate with no published operation cannot be added', async () => {
    const http = scriptedHttp({
      ...baseHandlers(),
      list_gatekeepers: () => ({
        items: [
          {
            id: GATE_B,
            name: 'tickets',
            kind: 'http',
            status: 'active',
            operationCount: 1,
            createdAt: 'x',
          },
        ],
      }),
      list_operations: () => ({ items: [] }),
    });
    renderPage(http, 's-1');
    fireEvent.click(await screen.findByTestId('eval-suite-add-gate-trigger'));
    const confirm = await screen.findByTestId('eval-suite-add-gate');
    const select = (await within(confirm).findByTestId(
      'eval-suite-add-gate-select',
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: GATE_B } });
    expect(await within(confirm).findByTestId('eval-suite-add-gate-unpublished')).toBeTruthy();
    expect((within(confirm).getByTestId('confirm-button') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('a gate that changed says so and offers a sync that previews what moves', async () => {
    const changed = suite({
      fixtureGates: [gate({ liveState: 'changed' })],
      fixtureGatesNeedingAttention: 1,
    });
    const http = scriptedHttp({
      ...baseHandlers('builder', () => changed),
      list_operations: () => ({
        items: [
          {
            gatekeeperId: GATE_A,
            name: 'hosts.list',
            mode: 'observe',
            blastRadius: 'low',
            autoApprovable: true,
            version: 2,
            status: 'published',
          },
          {
            gatekeeperId: GATE_A,
            name: 'hosts.reboot',
            mode: 'execute',
            blastRadius: 'medium',
            autoApprovable: false,
            version: 1,
            status: 'published',
          },
        ],
      }),
      sync_eval_fixture_gate: () => suite({ version: 3 }),
    });
    renderPage(http);
    const row = await screen.findByTestId('eval-suite-row');
    expect(within(row).getByTestId('eval-suite-row-attention').textContent).toContain(
      '1 个和门不一致',
    );
    cleanup();

    renderPage(http, 's-1');
    const card = await screen.findByTestId('eval-fixture-gate');
    expect(within(card).getByTestId('eval-fixture-gate-notice').textContent).toContain('同步');
    fireEvent.click(within(card).getByTestId('eval-fixture-gate-sync-trigger'));
    const confirm = await screen.findByTestId('eval-fixture-gate-sync');
    await waitFor(() =>
      expect(within(confirm).getByTestId('confirm-impact').textContent).toMatch(
        /新增 hosts\.reboot/,
      ),
    );
    expect(within(confirm).getByTestId('confirm-impact').textContent).toMatch(/变更 hosts\.list/);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'sync_eval_fixture_gate')?.params).toEqual({
        suiteId: 's-1',
        suiteVersion: 2,
        gatekeeperId: GATE_A,
      }),
    );
    // The gate matches again, so 同步 is gone; focus moves to its card, not to the page.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('eval-fixture-gate')),
    );
    expect(screen.queryByTestId('eval-fixture-gate-sync-trigger')).toBeNull();
  });

  it('a name carrying a bidi override or an invisible character is shown with it made visible', async () => {
    const spoofed = 'restart\u202Egnp.exe';
    const gateName = 'inv\u200Bentory';
    const shown = /restart\\u\{202E\}gnp\.exe/;
    const changed = suite({
      fixtureGates: [
        gate({
          gateName,
          liveState: 'changed',
          operations: [
            {
              name: spoofed,
              version: 1,
              mode: 'execute',
              description: null,
              paramsSchema: {},
              answersAbsent: false,
            },
          ],
        }),
      ],
      history: [
        ...suite().history,
        {
          version: 3,
          kind: 'fixture_gate_synced',
          actorId: 'p-me',
          reason: null,
          createdAt: '2026-10-30T00:00:00.000Z',
          gatekeeperId: GATE_A,
          gateName,
          addedOperations: [spoofed],
          removedOperations: [],
          changedOperations: [],
        },
      ],
      version: 3,
    });
    const http = scriptedHttp({
      ...baseHandlers('builder', () => changed),
      list_gatekeepers: () => ({
        items: [
          {
            id: GATE_B,
            name: 'tick\u202Eets',
            kind: 'http',
            status: 'active',
            operationCount: 1,
            createdAt: 'x',
          },
        ],
      }),
      list_operations: (params) => ({
        items: [
          {
            gatekeeperId: (params as { gatekeeperId: string }).gatekeeperId,
            name: `${spoofed}.v2`,
            mode: 'execute',
            blastRadius: 'low',
            autoApprovable: false,
            version: 1,
            status: 'published',
          },
        ],
      }),
    });
    renderPage(http, 's-1');
    const card = await screen.findByTestId('eval-fixture-gate');
    const opName = within(card).getByTestId('eval-fixture-operation-name').textContent ?? '';
    expect(opName).toMatch(shown);
    expect(opName).not.toContain('\u202E');
    expect(card.textContent).toMatch(/inv\\u\{200B\}entory/);
    const synced = screen.getAllByTestId('eval-suite-history-entry')[0]?.textContent ?? '';
    expect(synced).toMatch(shown);
    expect(synced).toMatch(/inv\\u\{200B\}entory/);
    expect(synced).not.toMatch(/[\u202E\u200B]/);

    // The sync preview names what moves the same way.
    fireEvent.click(within(card).getByTestId('eval-fixture-gate-sync-trigger'));
    const sync = await screen.findByTestId('eval-fixture-gate-sync');
    await waitFor(() =>
      expect(within(sync).getByTestId('confirm-impact').textContent).toMatch(
        /新增 restart\\u\{202E\}gnp\.exe\.v2/,
      ),
    );
    expect(sync.textContent).not.toMatch(/[\u202E\u200B]/);
    fireEvent.click(within(sync).getByTestId('confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('eval-fixture-gate-sync')).toBeNull());

    // And so do the gates and the operations offered for a new fixture gate.
    fireEvent.click(screen.getByTestId('eval-suite-add-gate-trigger'));
    const add = await screen.findByTestId('eval-suite-add-gate');
    const select = (await within(add).findByTestId(
      'eval-suite-add-gate-select',
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.options[1]?.textContent).toMatch(/tick\\u\{202E\}ets/);
    fireEvent.change(select, { target: { value: GATE_B } });
    const preview = await within(add).findByTestId('eval-suite-add-gate-preview');
    expect(preview.textContent).toMatch(shown);
    expect(add.textContent).not.toMatch(/[\u202E\u200B]/);
  });

  it('repinning offers the Worker’s other published versions and an optional reason', async () => {
    const http = scriptedHttp({
      ...baseHandlers(),
      repin_eval_suite: () =>
        suite({ version: 3, workerDefinition: { id: WD, version: 2, status: 'published' } }),
    });
    renderPage(http, 's-1');
    const trigger = (await screen.findByTestId('eval-suite-repin-trigger')) as HTMLButtonElement;
    await waitFor(() => expect(trigger.disabled).toBe(false));
    fireEvent.click(trigger);
    const confirm = await screen.findByTestId('eval-suite-repin');
    const version = within(confirm).getByTestId('eval-suite-repin-version') as HTMLSelectElement;
    expect([...version.options].map((option) => option.textContent)).toEqual(['v2']);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'repin_eval_suite')?.params).toEqual({
        suiteId: 's-1',
        suiteVersion: 2,
        workerDefinitionVersion: 2,
      }),
    );
  });

  it('a deprecated pin is flagged, and with no other published version 换版本 says why it is off', async () => {
    const pinned = suite({ workerDefinition: { id: WD, version: 1, status: 'deprecated' } });
    const http = scriptedHttp({
      ...baseHandlers('builder', () => pinned),
      list_worker_definitions: () => ({
        items: [
          {
            id: WD,
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'restarter' },
          },
        ],
      }),
    });
    renderPage(http, 's-1');
    expect(await screen.findByTestId('eval-suite-worker-deprecated')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('eval-suite-repin-none').textContent).toContain(
        '没有别的已发布版本',
      ),
    );
    expect((screen.getByTestId('eval-suite-repin-trigger') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe('EvaluationPage — the month’s evaluation budget (S10 E3-2a)', () => {
  it('says in one row what is spent of how much and when it resets; what qualifies it follows', async () => {
    const http = scriptedHttp({
      ...baseHandlers(),
      get_eval_budget: () => ({ ...BUDGET, unpricedTrials: 2 }),
    });
    renderPage(http);
    const row = await screen.findByTestId('eval-budget');
    await waitFor(() =>
      expect(within(row).getByTestId('eval-budget-line').textContent).toBe(
        '已用 $2.50 / $10.00 · 11月1日（UTC）重置',
      ),
    );
    expect(within(row).getByRole('img', { name: '已用 25%' })).toBeTruthy();
    // Legacy 1137: the reset date changes every month, so it is a `<time>`, which the screenshot
    // gate masks; as plain text it would turn the gate red on the first run of the next month.
    expect(within(row).getByTestId('eval-budget-line').querySelector('time')?.dateTime).toBe(
      '2026-11-01T00:00:00.000Z',
    );
    expect(within(row).getByTestId('eval-budget-notes').textContent).toMatch(/2 次试跑/);
    expect(within(row).queryByTestId('eval-budget-exhausted')).toBeNull();
    // Only the owner sets it.
    expect(within(row).queryByTestId('eval-budget-adjust')).toBeNull();
    // How the month runs is the page's own explanation (design 2026-12-24 §11.5 rule 1).
    expect(screen.getByTestId('page-header-more').textContent).toMatch(/UTC 自然月/);
  });

  it('with nothing to add the row stands alone, and the owner changes the budget from it', async () => {
    renderPage(scriptedHttp(baseHandlers('owner')));
    const adjust = await screen.findByTestId('eval-budget-adjust');
    expect(adjust.getAttribute('href')).toBe('#/govern/models?tab=quotas');
    expect(screen.queryByTestId('eval-budget-notes')).toBeNull();
  });

  it('says how much of what is left the trials not ended yet hold (#833 review)', async () => {
    const http = scriptedHttp({
      ...baseHandlers(),
      get_eval_budget: () => ({ ...BUDGET, committedUsd: 1.2 }),
    });
    renderPage(http);
    expect((await screen.findByTestId('eval-budget-notes')).textContent).toBe(
      '剩下的里面约 $1.20 留给还没跑完的试跑。',
    );
  });

  it('once it is spent, says nothing can start, and points the owner to where it is raised', async () => {
    const http = scriptedHttp({
      ...baseHandlers('owner'),
      get_eval_budget: () => ({ ...BUDGET, spentUsd: 10.2, trialCostUsd: null }),
    });
    renderPage(http);
    const row = await screen.findByTestId('eval-budget');
    const exhausted = await within(row).findByTestId('eval-budget-exhausted');
    expect(exhausted.textContent).toMatch(/已经用完/);
    await waitFor(() => expect(within(exhausted).getByTestId('eval-budget-raise')).toBeTruthy());
  });

  it('a budget of $0 reads as evaluation turned off, not a month used up (#822 UX P3-3)', async () => {
    const http = scriptedHttp({
      ...baseHandlers('owner'),
      get_eval_budget: () => ({ ...BUDGET, monthlyBudgetUsd: 0, spentUsd: 0 }),
    });
    renderPage(http);
    const card = await screen.findByTestId('eval-budget');
    const exhausted = await within(card).findByTestId('eval-budget-exhausted');
    expect(exhausted.textContent).toMatch(/本月评测预算是 \$0，不能试跑/);
    expect(exhausted.textContent).not.toContain('用完');
  });

  it('a budget it cannot read is an error with a retry, the page still usable', async () => {
    let fail = true;
    const http = scriptedHttp({
      ...baseHandlers(),
      get_eval_budget: () => {
        if (fail) throw kernelError('internal', 'boom');
        return BUDGET;
      },
    });
    renderPage(http);
    await screen.findByTestId('eval-budget-error');
    expect(await screen.findByTestId('eval-suite-row')).toBeTruthy();
    fail = false;
    fireEvent.click(within(screen.getByTestId('eval-budget-error')).getByRole('button'));
    await screen.findByTestId('eval-budget-line');
  });
});

function hold(extra: Partial<EvalSealHoldWire> = {}): EvalSealHoldWire {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    principal: { id: 'p-bob', kind: 'human', displayName: 'bob', evaluation: false },
    status: 'active',
    hits: 5,
    places: { capabilityResult: 3, capabilityError: 0, workerStart: 2 },
    openedAt: '2026-10-30T00:00:00.000Z',
    releasedAt: null,
    releasedBy: null,
    releaseReason: null,
    ...extra,
  };
}

const EVAL_HOLD = hold({
  id: '55555555-5555-4555-8555-555555555555',
  principal: { id: 'p-eval', kind: 'service', displayName: null, evaluation: true },
  places: { capabilityResult: 0, capabilityError: 5, workerStart: 0 },
});

describe('EvaluationPage — the evaluation seal’s pauses (S10 E3-2c, legacy 514)', () => {
  it('the owner sees whose agents are paused, how many refusals and where, and releases one with a required reason', async () => {
    let active = [hold(), EVAL_HOLD];
    let reread: Promise<void> | undefined;
    let answerReread = () => {};
    const http = scriptedHttp({
      ...baseHandlers('owner'),
      list_eval_seal_holds: async () => {
        await reread;
        return { items: active };
      },
      release_eval_seal_hold: (params) => {
        const { holdId } = params as { holdId: string };
        const released = active.find((row) => row.id === holdId);
        active = active.filter((row) => row.id !== holdId);
        reread = new Promise((resolve) => {
          answerReread = resolve;
        });
        return { ...released, status: 'released' };
      },
    });
    renderPage(http, undefined, vi.fn(), 'holds');
    const notice = await screen.findByTestId('eval-seal-holds');
    const rows = within(notice).getAllByTestId('eval-seal-hold-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('bob 名下的智能体');
    expect(within(rows[0] as HTMLElement).getByTestId('eval-seal-hold-hits').textContent).toBe(
      '5 次被拦：调用结果 3 次、Worker 启动 2 次',
    );
    expect(rows[1]?.textContent).toContain('评测自己的智能体');
    expect(within(rows[1] as HTMLElement).getByTestId('eval-seal-hold-evaluation')).toBeTruthy();
    expect(http.calls.find((c) => c.name === 'list_eval_seal_holds')?.params).toEqual({
      status: 'active',
    });
    expect(within(notice).queryByTestId('eval-seal-holds-owner-only')).toBeNull();
    // Each row opens the seal's own refusals for whoever it paused (#838 UX P2-1).
    const bobAudit = within(rows[0] as HTMLElement).getByTestId('eval-seal-hold-audit');
    expect(bobAudit.getAttribute('href')).toBe(
      '#/govern/audit?actorPrincipalId=p-bob&action=evaluation.content_withheld',
    );
    expect(
      within(rows[1] as HTMLElement)
        .getByTestId('eval-seal-hold-audit')
        .getAttribute('href'),
    ).toContain('actorPrincipalId=p-eval');

    fireEvent.click(within(rows[1] as HTMLElement).getByTestId('eval-seal-hold-release'));
    const confirm = await screen.findByTestId(`eval-seal-hold-release-${EVAL_HOLD.id}`);
    expect(within(confirm).getByTestId('eval-seal-hold-release-audit').getAttribute('href')).toBe(
      '#/govern/audit?actorPrincipalId=p-eval&action=evaluation.content_withheld',
    );
    expect(within(confirm).getByTestId('confirm-impact').textContent).toContain(
      '排队中的试跑开始运行',
    );
    const button = within(confirm).getByTestId('confirm-button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(within(confirm).getByTestId('eval-seal-hold-release-reason'), {
      target: { value: '  the probing Skill is retired ' },
    });
    expect(button.disabled).toBe(false);
    const draftReads = http.calls.filter((c) => c.name === 'list_draft_evaluations').length;
    fireEvent.click(button);
    await waitFor(() =>
      expect(http.calls.find((c) => c.name === 'release_eval_seal_hold')?.params).toEqual({
        holdId: EVAL_HOLD.id,
        reason: 'the probing Skill is retired',
      }),
    );
    // The line that says so has the focus while the list is read again, and keeps it after.
    const said = await screen.findByTestId('eval-seal-hold-released');
    await waitFor(() => expect(document.activeElement).toBe(said));
    answerReread();
    await waitFor(() =>
      expect(screen.getAllByTestId('eval-seal-hold-row').map((row) => row.textContent)).toEqual([
        expect.stringContaining('bob'),
      ]),
    );
    expect(said.textContent).toContain('已解除：评测自己的智能体');
    expect(document.activeElement).toBe(said);
    // The evaluation's queued trials start once released, so its runs are read again.
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_draft_evaluations').length).toBeGreaterThan(
        draftReads,
      ),
    );
  });

  it('the owner’s own pause reads as theirs, and a pause released meanwhile re-reads the list once the dialog closes', async () => {
    const mine = hold({
      principal: { id: 'p-me', kind: 'human', displayName: 'Me', evaluation: false },
    });
    let active: EvalSealHoldWire[] = [mine];
    const http = scriptedHttp({
      ...baseHandlers('owner'),
      list_eval_seal_holds: () => ({ items: active }),
      release_eval_seal_hold: () => {
        active = [];
        throw kernelError('conflict', 'hold already released');
      },
    });
    renderPage(http, undefined, vi.fn(), 'holds');
    const row = await screen.findByTestId('eval-seal-hold-row');
    expect(row.textContent).toContain('你名下的智能体');
    expect(row.textContent).not.toContain('Me 名下');

    fireEvent.click(within(row).getByTestId('eval-seal-hold-release'));
    const confirm = await screen.findByTestId(`eval-seal-hold-release-${mine.id}`);
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('你名下的智能体');
    fireEvent.change(within(confirm).getByTestId('eval-seal-hold-release-reason'), {
      target: { value: 'my own Skill, retired' },
    });
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    expect((await within(confirm).findByTestId('confirm-error')).textContent).toContain(
      '这个暂停已经被解除了',
    );
    const reads = http.calls.filter((c) => c.name === 'list_eval_seal_holds').length;
    fireEvent.click(within(confirm).getByTestId('confirm-cancel'));
    // The reason typed is asked about before it is dropped.
    fireEvent.click(await screen.findByTestId('discard-confirm-discard'));
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'list_eval_seal_holds').length).toBe(reads + 1),
    );
    await waitFor(() => expect(screen.queryByTestId('eval-seal-holds')).toBeNull());
  });

  it('an auditor sees the pauses but cannot release them', async () => {
    const http = scriptedHttp({
      ...baseHandlers('auditor'),
      list_principals: () => {
        throw kernelError('forbidden', 'list_principals needs operator');
      },
      list_eval_seal_holds: () => ({ items: [hold()] }),
    });
    renderPage(http, undefined, vi.fn(), 'holds');
    const notice = await screen.findByTestId('eval-seal-holds');
    expect(within(notice).queryByTestId('eval-seal-hold-release')).toBeNull();
    expect(within(notice).getByTestId('eval-seal-holds-owner-only').textContent).toContain(
      '只有工作区所有者能解除',
    );
  });

  it('above the other tabs one line says agents are paused and leads to the tab, which counts them', async () => {
    renderPage(
      scriptedHttp({
        ...baseHandlers('owner'),
        list_eval_seal_holds: () => ({ items: [hold(), EVAL_HOLD] }),
      }),
    );
    const line = await screen.findByTestId('eval-seal-holds-pointer');
    expect(line.textContent).toContain('暂停了 2 组智能体');
    expect(within(line).getByRole('link').getAttribute('href')).toBe('#/govern/evaluation/holds');
    expect(screen.getByTestId('eval-tab-holds').textContent).toMatch(/暂停中的封存\s*2/);
    // The list, and 解除, are in the tab only.
    expect(screen.queryByTestId('eval-seal-holds')).toBeNull();
  });

  it('following that line puts the focus on the tab it leads to, since the line leaves', async () => {
    const http = scriptedHttp({
      ...baseHandlers('owner'),
      list_eval_seal_holds: () => ({ items: [hold()] }),
    });
    const page = (tab: 'suites' | 'holds') => (
      <PermissionsProvider>
        <EvaluationPage http={http} tab={tab} onNavigate={vi.fn()} />
      </PermissionsProvider>
    );
    const { rerender } = render(page('suites'));
    fireEvent.click(within(await screen.findByTestId('eval-seal-holds-pointer')).getByRole('link'));
    rerender(page('holds'));
    expect(screen.queryByTestId('eval-seal-holds-pointer')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('eval-tab-holds'));
  });

  it('with nothing paused the tab says so; to who may not read the pauses it says who can', async () => {
    renderPage(scriptedHttp(baseHandlers('owner')), undefined, vi.fn(), 'holds');
    expect((await screen.findByTestId('eval-seal-holds-empty')).textContent).toContain(
      '没有暂停中的智能体',
    );
    cleanup();
    const builder = scriptedHttp(baseHandlers('builder'));
    renderPage(builder, undefined, vi.fn(), 'holds');
    expect((await screen.findByTestId('eval-seal-holds-not-yours')).textContent).toContain(
      '审计员',
    );
    expect(builder.calls.some((c) => c.name === 'list_eval_seal_holds')).toBe(false);
  });

  it('a builder never reads the pauses, and with nothing paused nothing shows', async () => {
    const builder = scriptedHttp(baseHandlers('builder'));
    renderPage(builder);
    await screen.findByTestId('eval-suite-row');
    expect(builder.calls.some((c) => c.name === 'list_eval_seal_holds')).toBe(false);
    expect(screen.queryByTestId('eval-seal-holds-pointer')).toBeNull();
    expect(screen.queryByTestId('eval-tab-holds')).toBeNull();
    cleanup();

    const owner = scriptedHttp(baseHandlers('owner'));
    renderPage(owner);
    await waitFor(() =>
      expect(owner.calls.some((c) => c.name === 'list_eval_seal_holds')).toBe(true),
    );
    await screen.findByTestId('eval-suite-row');
    expect(screen.queryByTestId('eval-seal-holds-pointer')).toBeNull();
  });
});
