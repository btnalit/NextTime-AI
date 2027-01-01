// @vitest-environment jsdom
import type {
  ChangeItemWire,
  ChangeRollbackItemWire,
  ChangeRollbackPreviewWire,
  ChangeSegmentDetailWire,
  ChangeSegmentWire,
  ChangeVerificationWire,
  PackWire,
} from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { useT } from '../../lib/i18n.js';
import { ChangesTab, typeNamesText, wideningText } from './ChangesTab.js';
import { PacksPage } from './PacksPage.js';

afterEach(cleanup);

const FIRST = '11111111-1111-4111-8111-111111111111';
const LATER = '22222222-2222-4222-8222-222222222222';

function segment(id: string, patch: Partial<ChangeSegmentWire> = {}): ChangeSegmentWire {
  return {
    id,
    planId: id,
    channel: 'human',
    source: { kind: 'pack', name: 'ops-assets', version: '2', digest: 'sha256:x' },
    status: 'applied',
    proposedBy: { id: 'p-owner', kind: 'human', displayName: 'Owner' },
    adminProposal: null,
    appliedBy: { id: 'p-owner', kind: 'human', displayName: 'Owner' },
    appliedAt: '2026-10-20T08:00:00.000Z',
    verifiedAt: null,
    rolledBackBy: null,
    rolledBackAt: null,
    itemCount: 1,
    wideningItemCount: 0,
    ...patch,
  };
}

const ONTOLOGY_TARGET = { family: 'ops-assets', ontologyId: 'o-1' };

function detail(
  id: string,
  patch: Partial<Extract<ChangeItemWire, { kind: 'ontology_version' }>> = {},
  segmentPatch: Partial<ChangeSegmentWire> = {},
): ChangeSegmentDetailWire {
  return {
    segment: segment(id, segmentPatch),
    items: [
      {
        id: `item-${id}`,
        ordinal: 1,
        kind: 'ontology_version',
        classification: 'not_widening',
        widening: [],
        confirmedBy: null,
        state: 'in_effect',
        replacedBy: null,
        target: ONTOLOGY_TARGET,
        before: null,
        after: { version: 1, definitionDigest: 'sha256:a' },
        ...patch,
      },
    ],
    verification: null,
  };
}

function verification(patch: Partial<ChangeVerificationWire> = {}): ChangeVerificationWire {
  return {
    trigger: 'system',
    verifiedBy: { id: 'p-owner', kind: 'human', displayName: 'Owner' },
    verifiedAt: '2026-10-20T08:00:05.000Z',
    passed: true,
    sourceFound: true,
    items: [{ ordinal: 1, kind: 'ontology_version', state: 'in_effect' }],
    requirements: [],
    dependencies: [],
    ...patch,
  };
}

const OPERATION_TARGET = {
  gatekeeperId: 'gk-1',
  gatekeeperName: 'docker-a',
  name: 'container.restart',
};

function preview(
  id: string,
  patch: Partial<Extract<ChangeRollbackItemWire, { kind: 'ontology_version' }>> = {},
): ChangeRollbackPreviewWire {
  const item = {
    ordinal: 1,
    kind: 'ontology_version' as const,
    target: ONTOLOGY_TARGET,
    from: { version: 1, definitionDigest: 'sha256:a' },
    to: null,
    classification: 'not_widening' as const,
    widening: [],
    removes: { objectTypes: ['Host'], linkTypes: ['runs_on'], actionTypes: [] },
    blocker: null,
    blockedBy: null,
    conflicts: [],
    linkEnds: [],
    ...patch,
  };
  return {
    segment: segment(id),
    possible: item.blocker === null,
    items: [item],
    inUse: { objects: 3, links: 0, capped: false },
  };
}

const OWNER_WORKSPACE = {
  id: 'ws-1',
  name: 'Acme',
  createdAt: '2026-01-01T00:00:00Z',
  principalCount: 1,
  gatekeeperCount: 0,
  caller: { id: 'p-owner', role: 'owner', displayName: 'Owner', kind: 'human' },
};

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown>,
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

function Harness({ http, initialItemId }: { http: CapabilityCaller; initialItemId?: string }) {
  const [itemId, setItemId] = useState<string | undefined>(initialItemId);
  return (
    <ChangesTab http={http} itemId={itemId} onSelectItem={(id) => setItemId(id ?? undefined)} />
  );
}

function renderTab(http: CapabilityCaller, initialItemId?: string) {
  return render(
    <PermissionsProvider>
      <Harness http={http} initialItemId={initialItemId} />
    </PermissionsProvider>,
  );
}

describe('ChangesTab (能力包 · 安装记录, S11 P1-B)', () => {
  it('lists install records; a record shows what it changed and names the record that replaced it', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({
        items: [segment(LATER), segment(FIRST, { channel: 'platform' })],
      }),
      get_change_segment: (params) =>
        (params as { segmentId: string }).segmentId === FIRST
          ? detail(
              FIRST,
              { state: 'replaced', replacedBy: { segmentId: LATER } },
              { channel: 'platform' },
            )
          : detail(LATER),
      preview_roll_back_change_segment: () =>
        preview(FIRST, { blocker: 'replaced', blockedBy: { segmentId: LATER } }),
    });
    renderTab(http);

    const row = await screen.findByTestId(`catalog-change-row-${FIRST}`);
    expect(row.textContent).toMatch(/能力包 ops-assets v2/);
    expect(row.textContent).toContain('创建工作区时由平台安装');
    fireEvent.click(row);

    const pane = await screen.findByTestId('catalog-change-detail');
    expect(within(pane).getByTestId('catalog-change-title').textContent).toMatch(
      /^能力包 ops-assets v2$/,
    );
    expect(pane.textContent).toContain('记在第一位所有者 Owner 名下');
    const item = within(pane).getByTestId('catalog-change-item-1');
    // The ontology version is numbered apart from the pack's, and says so.
    expect(item.textContent).toContain(
      '能力包 v2 带来的本体版本（与能力包版本分开编号）：未安装 → 第 1 版',
    );
    expect(item.textContent).toContain('已被后来的改动替换');
    const replaced = within(pane).getByTestId('catalog-change-item-1-replaced');
    expect(replaced.querySelector('a')?.getAttribute('href')).toBe(
      `#/govern/catalog/changes/${LATER}`,
    );

    // The rollback says why it cannot go ahead, links the later record, and stays disabled.
    fireEvent.click(await within(pane).findByTestId('catalog-change-rollback-trigger'));
    const blocker = await screen.findByTestId('catalog-change-blocker-1');
    expect(blocker.textContent).toContain('之后又被改过');
    expect(blocker.querySelector('a')?.getAttribute('href')).toBe(
      `#/govern/catalog/changes/${LATER}`,
    );
    const confirm = screen.getByRole('button', { name: '撤销' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('catalog-change-missing').textContent).toBe(
      '有改动项现在不能撤销，原因见上',
    );
    expect(http.calls.some((c) => c.name === 'roll_back_change_segment')).toBe(false);
  });

  it('the owner rolls a record back: preview first, each authority-boundary change ticked, then one call', async () => {
    let rolledBack = false;
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({
        items: [segment(FIRST, rolledBack ? { status: 'rolled_back' } : {})],
      }),
      get_change_segment: () =>
        detail(
          FIRST,
          {},
          rolledBack
            ? {
                status: 'rolled_back',
                rolledBackBy: { id: 'p-owner', kind: 'human', displayName: 'Owner' },
                rolledBackAt: '2026-10-21T08:00:00.000Z',
              }
            : {},
        ),
      preview_roll_back_change_segment: () =>
        preview(FIRST, {
          classification: 'authority_widening',
          widening: [{ path: 'actionTypes[restart]', reason: 'removed' }],
          removes: { objectTypes: ['Host'], linkTypes: [], actionTypes: ['restart'] },
        }),
      roll_back_change_segment: () => {
        rolledBack = true;
        return segment(FIRST, { status: 'rolled_back' });
      },
    });
    renderTab(http, FIRST);

    fireEvent.click(await screen.findByTestId('catalog-change-rollback-trigger'));
    const previewPane = await screen.findByTestId('catalog-change-preview');
    expect(previewPane.textContent).toContain('本体 ops-assets：第 1 版 → 未安装');
    expect(previewPane.textContent).toMatch(/对象类型 Host/);
    expect(previewPane.textContent).toMatch(/动作类型 restart/);
    expect(screen.getByTestId('catalog-change-in-use').textContent).toContain('3 个对象');

    const confirm = screen.getByRole('button', { name: '撤销' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(screen.getByTestId('catalog-change-missing').textContent).toBe(
      '还差：勾选 1 项权限边界确认',
    );
    const tick = screen.getByTestId('catalog-change-confirm-item-1');
    expect(tick.closest('label')?.textContent).toMatch(/去掉动作类型 restart/);
    // Legacy 668: the confirmation says it is the rollback that moves the boundary, and which way.
    expect(tick.closest('label')?.textContent).toContain(
      '我确认撤销会改变权限边界（撤销后工作区里不再有本体 ops-assets）：',
    );
    fireEvent.click(tick);
    expect(confirm.disabled).toBe(false);
    expect(screen.queryByTestId('catalog-change-missing')).toBeNull();
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'roll_back_change_segment')).toEqual([
        { name: 'roll_back_change_segment', params: { segmentId: FIRST, confirmedOrdinals: [1] } },
      ]),
    );
    const status = await screen.findByTestId('catalog-change-status');
    await waitFor(() => expect(status.textContent).toBe('已撤销'));
    expect(screen.queryByTestId('catalog-change-rollback-trigger')).toBeNull();
    const done = screen.getByTestId('catalog-change-rolled-back');
    expect(done.closest('output')).not.toBeNull();
    expect(done.textContent).toContain('已有的对象和事实都保留着');
  });

  it('batch 14b: a roll-back reads the packs again, so 已安装 and 可安装 stop counting it as installed', async () => {
    let installed = true;
    const pack = (): PackWire => ({
      name: 'ops-assets',
      source: 'builtin',
      summary: 'Hosts',
      latestVersion: 1,
      versions: [],
      status: installed ? 'up_to_date' : 'not_installed',
      installedVersion: installed ? 1 : null,
      components: [],
      requirements: [],
      dependencies: [],
    });
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_packs: () => ({ items: [pack()] }),
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => detail(FIRST),
      preview_roll_back_change_segment: () => preview(FIRST),
      roll_back_change_segment: () => {
        installed = false;
        return segment(FIRST, { status: 'rolled_back' });
      },
    });
    render(
      <PermissionsProvider>
        <PacksPage
          http={http}
          tab="changes"
          itemId={FIRST}
          onTabChange={() => {}}
          onSelectItem={() => {}}
        />
      </PermissionsProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('packs-tab-installed').textContent).toBe('已安装1'),
    );
    fireEvent.click(await screen.findByTestId('catalog-change-rollback-trigger'));
    await screen.findByTestId('catalog-change-preview');
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() =>
      expect(screen.getByTestId('packs-tab-installed').textContent).toBe('已安装0'),
    );
    expect(screen.getByTestId('packs-tab-packs').textContent).toBe('可安装1');
  });

  it('legacy 303: a rollback that would leave a link type pointing at no declared object type says why and names each end; nothing is called', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => detail(FIRST),
      preview_roll_back_change_segment: () =>
        preview(FIRST, {
          blocker: 'link_endpoint_undeclared',
          linkEnds: [
            {
              ontologyId: 'o-2',
              family: 'uxlink-services',
              linkType: 'served_by',
              end: 'range',
              objectType: 'Host',
            },
            {
              ontologyId: 'o-3',
              family: null,
              linkType: 'relates',
              end: 'domain',
              objectType: 'Host',
            },
            {
              ontologyId: 'o-1',
              family: 'ops-assets',
              linkType: 'runs_on',
              end: 'domain',
              objectType: 'Gone',
            },
          ],
        }),
    });
    renderTab(http, FIRST);

    fireEvent.click(await screen.findByTestId('catalog-change-rollback-trigger'));
    const blocker = await screen.findByTestId('catalog-change-blocker-1');
    // UX acceptance of #1141 (legacy 668): by the ends it names — this item's own end (the
    // version to return to names a type that is gone), then other families' ends (named by
    // family, "another ontology" when no ChangePlan record names it) — each with its own remedy,
    // not the general 「要么…要么…」.
    expect(blocker.textContent).toBe(
      '要退回的那一版里有关系类型指向工作区里已经没有本体声明的对象类型：关系类型 runs_on 的 domain 是 Gone。' +
        '撤销会去掉别的本体的关系类型还在用的对象类型：本体 uxlink-services 的关系类型 served_by 的 range 是 Host；另一个本体的关系类型 relates 的 domain 是 Host。' +
        '所以不撤销。要撤销，先让工作区里有本体声明这些类型（例如装上提供它们的能力包）。还要先改动那个本体，或先撤销装上那个本体的记录。',
    );
    expect(blocker.textContent).not.toContain('要么');
    expect((screen.getByRole('button', { name: '撤销' }) as HTMLButtonElement).disabled).toBe(true);
    expect(http.calls.some((c) => c.name === 'roll_back_change_segment')).toBe(false);
  });

  it('a member reads the history but is not offered the rollback', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        ...OWNER_WORKSPACE,
        caller: { ...OWNER_WORKSPACE.caller, role: 'member' },
      }),
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => detail(FIRST),
    });
    renderTab(http, FIRST);

    await screen.findByTestId('catalog-change-detail');
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('catalog-change-rollback')).toBeNull());
  });

  it('legacy 668: a rollback’s boundary confirmation names the version it goes back to', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => detail(FIRST),
      preview_roll_back_change_segment: () => ({
        segment: segment(FIRST),
        possible: true,
        items: [
          {
            ordinal: 1,
            kind: 'skill_version',
            target: { skillId: 'skill-1', name: 'docker-triage' },
            from: { version: 2, contentDigest: 'sha256:s2' },
            to: { version: 1, contentDigest: 'sha256:s1' },
            classification: 'authority_widening',
            widening: [{ path: 'skill.markdown', reason: 'changed' }],
            blocker: null,
            blockedBy: null,
          },
        ],
        inUse: { objects: 0, links: 0, capped: false },
      }),
    });
    renderTab(http, FIRST);

    fireEvent.click(await screen.findByTestId('catalog-change-rollback-trigger'));
    const tick = await screen.findByTestId('catalog-change-confirm-item-1');
    expect(tick.closest('label')?.textContent).toBe(
      '我确认撤销会改变权限边界（撤销后 Skill docker-triage 从第 2 版回到第 1 版）：Skill 正文有改动',
    );
  });

  it('a Skill or Worker item names its kind with a space on each side of the Latin word', async () => {
    const segmentId = FIRST;
    const http = scriptedHttp({
      get_workspace: () => ({
        ...OWNER_WORKSPACE,
        caller: { ...OWNER_WORKSPACE.caller, role: 'member' },
      }),
      list_change_segments: () => ({ items: [segment(segmentId)] }),
      get_change_segment: () => ({
        segment: segment(segmentId, {
          source: { kind: 'pack', name: 'ops-base', version: '1', digest: 'sha256:x' },
        }),
        items: [
          {
            id: 'item-skill',
            ordinal: 1,
            kind: 'skill_version',
            classification: 'not_widening',
            widening: [],
            confirmedBy: null,
            state: 'in_effect',
            replacedBy: null,
            target: { skillId: 'skill-1', name: 'docker-triage' },
            before: null,
            after: { version: 1, contentDigest: 'sha256:s' },
          },
        ],
        verification: null,
      }),
    });
    renderTab(http, segmentId);

    const item = await screen.findByTestId('catalog-change-item-1');
    expect(item.textContent).toContain(
      '能力包 v1 带来的 Skill 版本（与能力包版本分开编号）：未安装 → 第 1 版',
    );
  });

  it('a Worker item names the systems it was connected to; its rollback says which it loses (UX acceptance of #705)', async () => {
    const north = { id: 'gk-north', name: '容器主机甲' };
    const south = { id: 'gk-south', name: '容器主机乙' };
    const workerItem = (gates: {
      before: (typeof north)[] | null;
      after: (typeof north)[] | null;
    }): ChangeItemWire => ({
      id: 'item-worker',
      ordinal: 1,
      kind: 'worker_definition_version',
      classification: 'authority_widening',
      widening: [{ path: 'worker.gates', reason: 'loosened' }],
      confirmedBy: { id: 'p-owner', kind: 'human', displayName: 'Owner' },
      state: 'in_effect',
      replacedBy: null,
      target: { definitionId: 'def-1', name: 'ops-runner' },
      before: { version: 2, contentDigest: 'sha256:w2' },
      after: { version: 3, contentDigest: 'sha256:w3' },
      gates,
    });
    let item = workerItem({ before: [], after: [north] });
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => ({ segment: segment(FIRST), items: [item], verification: null }),
      preview_roll_back_change_segment: () => ({
        segment: segment(FIRST),
        possible: true,
        items: [
          {
            ordinal: 1,
            kind: 'worker_definition_version',
            target: { definitionId: 'def-1', name: 'ops-runner' },
            from: { version: 3, contentDigest: 'sha256:w3' },
            to: { version: 2, contentDigest: 'sha256:w2' },
            classification: 'not_widening',
            widening: [],
            blocker: null,
            blockedBy: null,
          },
        ],
        inUse: { objects: 0, links: 0, capped: false },
      }),
    });
    const view = renderTab(http, FIRST);

    expect((await screen.findByTestId('catalog-change-item-1-gates')).textContent).toBe(
      '接上的系统：容器主机甲（之前没有）',
    );
    fireEvent.click(screen.getByTestId('catalog-change-rollback-trigger'));
    expect((await screen.findByTestId('catalog-change-preview-1-gates')).textContent).toBe(
      '撤销后 Worker 不能再操作：容器主机甲',
    );
    view.unmount();

    // Only the prompt changed: the gates are as they were, with nothing to compare.
    item = workerItem({ before: [north, south], after: [north, south] });
    renderTab(http, FIRST);
    expect((await screen.findByTestId('catalog-change-item-1-gates')).textContent).toBe(
      '接上的系统：容器主机甲、容器主机乙',
    );
  });

  it('a record shows its latest verification: who ran it and how, what is no longer in effect, and each system with its gates (P1-E)', async () => {
    const http = scriptedHttp({
      get_workspace: () => ({
        ...OWNER_WORKSPACE,
        caller: { ...OWNER_WORKSPACE.caller, role: 'member' },
      }),
      list_change_segments: () => ({ items: [segment(FIRST, { status: 'verification_failed' })] }),
      get_change_segment: () => ({
        ...detail(FIRST, { state: 'replaced' }, { status: 'verification_failed' }),
        verification: verification({
          passed: false,
          items: [{ ordinal: 1, kind: 'ontology_version', state: 'replaced' }],
          requirements: [
            {
              connector: 'docker',
              state: 'connected',
              met: false,
              gates: [{ id: 'gk-1', name: 'docker-a', health: 'unreachable' }],
            },
            { connector: 'ragflow', state: 'can_enable', met: false, gates: [] },
          ],
          dependencies: [
            {
              name: 'ops-assets',
              minVersion: 2,
              status: 'outdated',
              installedVersion: 1,
              met: false,
            },
          ],
        }),
      }),
    });
    renderTab(http, FIRST);

    const result = await screen.findByTestId('catalog-change-verification-result');
    expect(within(result).getByTestId('catalog-change-verification-status').textContent).toBe(
      '核验未通过',
    );
    expect(result.textContent).toMatch(/安装后自动核验（记在 Owner 名下）/);
    expect(within(result).getByTestId('catalog-change-verification-item-1').textContent).toBe(
      '本体 ops-assets已被后来的改动替换',
    );
    const docker = within(result).getByTestId('catalog-change-requirement-docker');
    expect(docker.textContent).toMatch(/docker已接入但没有一个确认能用/);
    expect(
      within(docker)
        .getByTestId('catalog-change-requirement-docker-gate-gk-1')
        .getAttribute('href'),
    ).toBe('#/govern/systems/gk-1');
    // Legacy 1185: a run keeps `unreachable` also for a gate that answered that it refuses some of
    // its own Operations, so the page does not call the gate unreachable.
    expect(docker.textContent).toMatch(/docker-a没确认能用/);
    expect(result.textContent).not.toContain('不可达');
    expect(within(result).getByTestId('catalog-change-requirement-ragflow').textContent).toMatch(
      /待启用平台已经提供，工作区还没启用，或者启用后断开了。去能力包页处理/,
    );
    // S11 P1-F: a pack it builds on, rolled back below the version it needs since the install.
    const dependency = within(result).getByTestId('catalog-change-dependency-ops-assets');
    expect(dependency.textContent).toMatch(/^ops-assetsv2 或更高不满足现在已装 v1$/);
    expect(
      within(dependency)
        .getByTestId('catalog-change-dependency-ops-assets-link')
        .getAttribute('href'),
    ).toBe('#/govern/catalog/packs/ops-assets');
    // A member reads it but is not offered the run.
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('catalog-change-verify')).toBeNull());
  });

  it('legacy 603: a rolled-back record shows its last verification as from before the roll-back, and what it wrote as taken back by it', async () => {
    const rolledBack = {
      status: 'rolled_back' as const,
      rolledBackBy: { id: 'p-owner', kind: 'human' as const, displayName: 'Owner' },
      rolledBackAt: '2026-10-21T08:00:00.000Z',
    };
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(FIRST, rolledBack)] }),
      get_change_segment: () => ({
        ...detail(FIRST, { state: 'replaced', replacedBy: { segmentId: LATER } }, rolledBack),
        verification: verification(),
      }),
    });
    renderTab(http, FIRST);

    const result = await screen.findByTestId('catalog-change-verification-result');
    expect(
      within(result).getByTestId('catalog-change-verification-before-rollback').textContent,
    ).toBe('撤销前');
    expect(within(result).getByTestId('catalog-change-verification-rolled-back').textContent).toBe(
      '这是撤销前最后一次核验的结论。撤销已经把这次写入的改动退回，之后不再核验。',
    );
    expect(result.textContent).toContain('当时这次写入的改动项都还在生效。');
    // UX P3-2 on #1478: what the run checked, in the past.
    expect(screen.getByTestId('catalog-change-verification').textContent).toContain(
      '核验当时检查的是这次安装写入的内容是否还在生效',
    );
    // The item: taken back by the roll-back, not 「replaced since」 by another change.
    const item = screen.getByTestId('catalog-change-item-1');
    expect(within(item).getByTestId('catalog-change-item-1-took-back').textContent).toBe(
      '已随撤销退回',
    );
    expect(item.textContent).not.toContain('已被后来的改动替换');
    expect(item.textContent).not.toContain('之后被另一条安装记录改过');
    const now = within(item).getByTestId('catalog-change-item-1-replaced');
    expect(now.textContent).toBe('现在生效的是另一条安装记录写入的版本：查看那条记录');
    expect(within(now).getByRole('link').getAttribute('href')).toBe(
      `#/govern/catalog/changes/${LATER}`,
    );
    // Not verified again.
    await waitFor(() => expect(http.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    expect(screen.queryByTestId('catalog-change-verify')).toBeNull();
  });

  it('legacy 630: an admin proposal’s record lists the gates what it wrote runs through, each of which must answer; with none, says only the changes were checked', async () => {
    const proposalSource: Partial<ChangeSegmentWire> = {
      source: { kind: 'admin_proposal', name: 'ops-tuning', version: '1', digest: 'sha256:p' },
      proposedBy: null,
    };
    const withRequirements = (requirements: ChangeVerificationWire['requirements']) =>
      scriptedHttp({
        get_workspace: () => OWNER_WORKSPACE,
        list_change_segments: () => ({
          items: [segment(FIRST, { ...proposalSource, status: 'verification_failed' })],
        }),
        get_change_segment: () => ({
          ...detail(FIRST, {}, { ...proposalSource, status: 'verification_failed' }),
          verification: verification({ passed: requirements.length === 0, requirements }),
        }),
        list_admin_proposal_segments: () => ({ items: [] }),
      });

    const { unmount } = renderTab(
      withRequirements([
        {
          connector: 'tickets',
          state: 'connected',
          met: false,
          gates: [
            { id: 'gk-1', name: 'tickets-a', health: 'ok' },
            { id: 'gk-2', name: 'tickets-b', health: 'unreachable' },
          ],
        },
      ]),
      FIRST,
    );
    const result = await screen.findByTestId('catalog-change-verification-result');
    expect(within(result).getByTestId('catalog-change-requirements').textContent).toMatch(
      /^写入的改动项经过的系统和门（每个门都要确认能用）：/,
    );
    // UX on #1478: a proposal's record was applied, not installed.
    expect(result.textContent).toContain('应用后自动核验（记在 Owner 名下）');
    const tickets = within(result).getByTestId('catalog-change-requirement-tickets');
    expect(tickets.textContent).toMatch(/tickets已接入但有门没确认能用/);
    expect(tickets.textContent).toMatch(/tickets-a健康/);
    expect(tickets.textContent).toMatch(/tickets-b没确认能用/);
    unmount();

    renderTab(withRequirements([]), FIRST);
    expect((await screen.findByTestId('catalog-change-verification-result')).textContent).toContain(
      '这个提案写入的改动项都不经过门（没有 Operation，也没有带门的 Worker），只核验改动项是否还在生效。',
    );
    expect(screen.queryByTestId('catalog-change-requirements')).toBeNull();
  });

  it('the owner verifies a record; right after, the button waits out the cooldown', async () => {
    let verified: ChangeVerificationWire | null = null;
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => ({
        ...detail(FIRST, {}, verified ? { status: 'verified' } : {}),
        verification: verified,
      }),
      verify_change_segment: () => {
        verified = verification({ trigger: 'manual', verifiedAt: new Date().toISOString() });
        return { segment: segment(FIRST, { status: 'verified' }), verification: verified };
      },
    });
    renderTab(http, FIRST);

    expect((await screen.findByTestId('catalog-change-verification-none')).textContent).toBe(
      '还没有核验过。',
    );
    const run = screen.getByTestId('catalog-change-verify') as HTMLButtonElement;
    expect(run.textContent).toBe('核验');
    fireEvent.click(run);
    await waitFor(() =>
      expect(http.calls.filter((c) => c.name === 'verify_change_segment')).toEqual([
        { name: 'verify_change_segment', params: { segmentId: FIRST } },
      ]),
    );
    const result = await screen.findByTestId('catalog-change-verification-result');
    expect(result.textContent).toMatch(/Owner 手动核验/);
    expect(result.textContent).toContain('核验时，这次写入的改动项都还在生效。');
    expect(result.textContent).toMatch(/这个能力包没有写明要用到的系统。/);
    const again = screen.getByTestId('catalog-change-verify') as HTMLButtonElement;
    expect(again.textContent).toBe('再核验一次');
    expect(again.disabled).toBe(true);
    expect(screen.getByTestId('catalog-change-verify-cooldown').textContent).toMatch(
      /^刚核验过，\d+ 秒后可以再核验。$/,
    );
    // Legacy 424: the focus moves to the result, which the cooldown describes.
    const outcome = screen.getByTestId('catalog-change-verification-outcome');
    await waitFor(() => expect(document.activeElement).toBe(outcome));
    const cooldown = screen.getByTestId('catalog-change-verify-cooldown');
    expect(outcome.getAttribute('aria-describedby')).toBe(cooldown.id);
  });

  it('a superseded record says which one to verify instead', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(LATER), segment(FIRST)] }),
      get_change_segment: () => detail(FIRST),
      verify_change_segment: () => {
        throw new HttpError('capability_error', 'superseded', 'change_segment_superseded', {
          supersededBy: LATER,
        });
      },
    });
    renderTab(http, FIRST);

    fireEvent.click(await screen.findByTestId('catalog-change-verify'));
    expect((await screen.findByTestId('catalog-change-verify-error')).textContent).toMatch(
      /现在生效的是那条安装记录；请核验那一条/,
    );
    expect(screen.getByTestId('catalog-change-verify-later').getAttribute('href')).toBe(
      `#/govern/catalog/changes/${LATER}`,
    );
  });

  it('an Operation item shows the approval settings it changed; its rollback publishes them again, or waits on a pending revision', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => ({
        segment: segment(FIRST),
        items: [
          {
            id: 'item-op',
            ordinal: 1,
            kind: 'operation_version',
            classification: 'authority_widening',
            widening: [{ path: 'operation.auto_approvable', reason: 'loosened' }],
            confirmedBy: { id: 'p-owner', kind: 'human', displayName: 'Owner' },
            state: 'in_effect',
            replacedBy: null,
            target: OPERATION_TARGET,
            before: { version: 1, contentDigest: 'sha256:1' },
            after: { version: 2, contentDigest: 'sha256:2' },
            fields: [
              { field: 'auto_approvable', before: false, after: true },
              { field: 'blast_radius', before: 'high', after: 'medium' },
              { field: 'writes', before: ['Container'], after: [] },
            ],
          },
        ],
        verification: null,
      }),
      preview_roll_back_change_segment: () => ({
        segment: segment(FIRST),
        possible: true,
        items: [
          {
            ordinal: 1,
            kind: 'operation_version',
            target: OPERATION_TARGET,
            from: { version: 2, contentDigest: 'sha256:2' },
            to: { version: 1, contentDigest: 'sha256:1' },
            classification: 'not_widening',
            widening: [],
            blocker: null,
            blockedBy: null,
            conflicts: [],
          },
        ],
        inUse: { objects: 0, links: 0, capped: false },
      }),
    });
    renderTab(http, FIRST);

    const item = await screen.findByTestId('catalog-change-item-1');
    expect(item.textContent).toContain('Operation container.restart（门 docker-a）');
    expect(item.textContent).toContain(
      '能力包 v2 带来的 Operation 版本（与能力包版本分开编号）：第 1 版 → 第 2 版',
    );
    expect(screen.getByTestId('catalog-change-item-1-fields').textContent).toBe(
      '是否可自动批准：否 → 是影响级：高影响 → 中影响写入的资源：Container → 无',
    );
    expect(item.textContent).toMatch(
      /改变了权限边界：Operation 改为可自动批准（Owner 已逐项确认）/,
    );

    fireEvent.click(screen.getByTestId('catalog-change-rollback-trigger'));
    const preview = await screen.findByTestId('catalog-change-preview-1');
    expect(preview.textContent).toBe(
      'Operation container.restart（门 docker-a）：第 2 版 → 第 1 版撤销会把第 1 版的审批设置作为新的一版重新发布；停用的版本不会再启用。',
    );
  });

  it('legacy 420: a description the kernel reads masked says what [redacted] is; none masked, no line', async () => {
    const opItem = (fields: readonly unknown[]) => ({
      id: 'item-op',
      ordinal: 1,
      kind: 'operation_version',
      classification: 'authority_widening',
      widening: [{ path: 'operation.description', reason: 'changed' }],
      confirmedBy: { id: 'p-owner', kind: 'human', displayName: 'Owner' },
      state: 'in_effect',
      replacedBy: null,
      target: OPERATION_TARGET,
      before: { version: 1, contentDigest: 'sha256:1' },
      after: { version: 2, contentDigest: 'sha256:2' },
      fields,
    });
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => ({
        segment: segment(FIRST),
        items: [
          opItem([
            {
              field: 'description',
              before: 'Restart it; call with PGPASSWORD=[redacted]',
              after: 'Restart one container.',
            },
          ]),
        ],
        verification: null,
      }),
    });
    renderTab(http, FIRST);

    expect((await screen.findByTestId('catalog-change-item-1-fields')).textContent).toMatch(
      /^说明：Restart it; call with PGPASSWORD=\[redacted\] → Restart one container\./,
    );
    expect(screen.getByTestId('catalog-change-item-1-redacted').textContent).toMatch(
      /\[redacted\] 处的内容看起来像密码、令牌或密钥/,
    );
    cleanup();

    const plain = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => ({
        segment: segment(FIRST),
        items: [opItem([{ field: 'description', before: 'Restart.', after: 'Restart one.' }])],
        verification: null,
      }),
    });
    renderTab(plain, FIRST);
    await screen.findByTestId('catalog-change-item-1-fields');
    expect(screen.queryByTestId('catalog-change-item-1-redacted')).toBeNull();
  });

  it('an Operation edited in place since its record was written: no record replaced it, and its rollback says why it cannot run (review #493 on #690)', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [segment(FIRST)] }),
      get_change_segment: () => ({
        segment: segment(FIRST),
        items: [
          {
            id: 'item-op',
            ordinal: 1,
            kind: 'operation_version',
            classification: 'not_widening',
            widening: [],
            confirmedBy: null,
            state: 'replaced',
            replacedBy: null,
            target: OPERATION_TARGET,
            before: { version: 1, contentDigest: 'sha256:1' },
            after: { version: 2, contentDigest: 'sha256:2' },
            fields: [],
          },
        ],
        verification: null,
      }),
      preview_roll_back_change_segment: () => ({
        segment: segment(FIRST),
        possible: false,
        items: [
          {
            ordinal: 1,
            kind: 'operation_version',
            target: OPERATION_TARGET,
            from: { version: 2, contentDigest: 'sha256:2' },
            to: { version: 1, contentDigest: 'sha256:1' },
            classification: 'not_widening',
            widening: [],
            blocker: 'replaced',
            blockedBy: null,
            conflicts: [],
          },
        ],
        inUse: { objects: 0, links: 0, capped: false },
      }),
    });
    renderTab(http, FIRST);

    expect((await screen.findByTestId('catalog-change-item-1-replaced')).textContent).toBe(
      '之后在安装记录之外被改过（例如在「动作」页改了说明，或直接发布了新版本），这里没有它的记录。',
    );
    fireEvent.click(screen.getByTestId('catalog-change-rollback-trigger'));
    expect((await screen.findByTestId('catalog-change-preview-1')).textContent).toContain(
      '后来的改动不在任何安装记录里（例如在「动作」页改了说明），这里撤销不了。',
    );
  });

  it('S11 AA4a (legacy 602 ④): a record an admin proposal left shows the proposal’s title and leads to it; one no longer readable says so; a member reads neither', async () => {
    const PROPOSAL_SEGMENT = '33333333-3333-4333-8333-333333333333';
    const fromProposal = (proposalSegmentId: string): Partial<ChangeSegmentWire> => ({
      source: { kind: 'admin_proposal', name: 'ops-tuning', version: '1', digest: 'sha256:p' },
      proposedBy: null,
      adminProposal: {
        proposalId: 'proposal-1',
        proposalSegmentId,
        proposedBy: { userId: 'u-ada', displayName: 'Ada' },
      },
    });
    const listed = {
      id: PROPOSAL_SEGMENT,
      proposal: {
        id: 'proposal-1',
        title: '整理容器运维',
        description: '给运维加一个排障 Skill。',
        sourceName: 'ops-tuning',
        origin: 'agent',
        proposedBy: { userId: 'u-ada', displayName: 'Ada' },
        proposedAt: '2026-11-01T08:00:00.000Z',
      },
      ordinal: 1,
      items: [],
      contentDigest: 'sha256:c',
      status: 'applied',
      decidedAt: '2026-11-02T08:00:00.000Z',
      decidedBy: { id: 'p-owner', kind: 'human', displayName: 'Owner' },
      withdrawnOrigin: null,
      reason: null,
      appliedSegmentId: FIRST,
      rolledBackAt: null,
      platformSegment: null,
    };
    const proposalSegmentOf = (id: string) => (id === FIRST ? PROPOSAL_SEGMENT : 'gone-segment');
    const handlers = {
      list_change_segments: () => ({
        items: [
          segment(FIRST, fromProposal(proposalSegmentOf(FIRST))),
          segment(LATER, fromProposal(proposalSegmentOf(LATER))),
        ],
      }),
      get_change_segment: (params: unknown) => {
        const id = (params as { segmentId: string }).segmentId;
        return detail(id, {}, fromProposal(proposalSegmentOf(id)));
      },
      list_admin_proposal_segments: () => ({ items: [listed] }),
    };

    const owner = scriptedHttp({ get_workspace: () => OWNER_WORKSPACE, ...handlers });
    const { unmount } = renderTab(owner, FIRST);
    // UX P3-4 (#929): the row reads by the proposal's title, the source name on its second line;
    // a record whose proposal is no longer readable keeps the source name.
    const row = await screen.findByTestId(`catalog-change-row-${FIRST}`);
    await waitFor(() => expect(row.textContent).toContain('整理容器运维'));
    expect(row.textContent).toMatch(/管理员提案\s*ops-tuning/);
    expect(screen.getByTestId(`catalog-change-row-${LATER}`).textContent).not.toContain(
      '整理容器运维',
    );
    const origin = await screen.findByTestId('catalog-change-proposal');
    expect(origin.textContent).toContain('整理容器运维');
    expect(origin.textContent).toContain('给运维加一个排障 Skill。');
    expect(origin.querySelector('a')?.getAttribute('href')).toBe(
      `#/work/approvals?tab=proposals&item=${PROPOSAL_SEGMENT}`,
    );
    fireEvent.click(screen.getByTestId(`catalog-change-row-${LATER}`));
    expect((await screen.findByTestId('catalog-change-proposal-gone')).textContent).toContain(
      '这条记录照样保留着谁提议的、改了什么',
    );
    unmount();

    const member = scriptedHttp({
      get_workspace: () => ({
        ...OWNER_WORKSPACE,
        caller: { ...OWNER_WORKSPACE.caller, role: 'member' },
      }),
      ...handlers,
    });
    renderTab(member, FIRST);
    await screen.findByTestId('catalog-change-detail');
    await waitFor(() => expect(member.calls.some((c) => c.name === 'get_workspace')).toBe(true));
    expect(screen.getByTestId(`catalog-change-row-${FIRST}`).textContent).toMatch(
      /管理员提案\s*ops-tuning/,
    );
    expect(screen.queryByTestId('catalog-change-proposal')).toBeNull();
    expect(screen.queryByTestId('catalog-change-proposal-gone')).toBeNull();
    expect(member.calls.some((c) => c.name === 'list_admin_proposal_segments')).toBe(false);
  });

  it('no records yet: says what makes one', async () => {
    const http = scriptedHttp({
      get_workspace: () => OWNER_WORKSPACE,
      list_change_segments: () => ({ items: [] }),
    });
    renderTab(http);
    expect((await screen.findByTestId('catalog-changes-empty')).textContent).toContain(
      '安装或升级一个能力包后',
    );
  });
});

describe('wideningText', () => {
  function Sample({ path, reason }: { path: string; reason: 'removed' | 'loosened' | 'added' }) {
    const t = useT();
    return <span data-testid="w">{wideningText({ path, reason }, t)}</span>;
  }

  it('reads a widening reason as a sentence', () => {
    render(<Sample path="actionTypes[restart]" reason="removed" />);
    expect(screen.getByTestId('w').textContent).toMatch(/^去掉动作类型 restart$/);
    cleanup();
    render(<Sample path="actionTypes[restart].mode" reason="loosened" />);
    expect(screen.getByTestId('w').textContent).toBe('动作类型 restart 的 mode放宽');
    cleanup();
    render(<Sample path="extra" reason="added" />);
    expect(screen.getByTestId('w').textContent).toBe('字段 extra：新增');
  });
});

describe('typeNamesText', () => {
  function Sample({ objectTypes }: { objectTypes: string[] }) {
    const t = useT();
    return (
      <span data-testid="r">
        {typeNamesText({ objectTypes, linkTypes: ['runs_on'], actionTypes: [] }, t)}
      </span>
    );
  }

  it('spells out a short list and shortens a long one to the first few and the total', () => {
    render(<Sample objectTypes={['Host', 'Disk']} />);
    expect(screen.getByTestId('r').textContent).toMatch(/^对象类型 Host、Disk；关系类型 runs_on$/);
    cleanup();
    render(<Sample objectTypes={['A', 'B', 'C', 'D', 'E', 'F', 'G']} />);
    expect(screen.getByTestId('r').textContent).toMatch(
      /^对象类型 A、B、C、D、E 等 7 个；关系类型 runs_on$/,
    );
  });
  it('wideningText: a Skill or Worker reason in words', () => {
    function Probe() {
      const t = useT();
      return (
        <p data-testid="probe">
          {[
            { path: 'skill', reason: 'added' as const },
            { path: 'skill.markdown', reason: 'changed' as const },
            { path: 'worker.skills', reason: 'loosened' as const },
            { path: 'worker.egressDeny', reason: 'loosened' as const },
            { path: 'worker.tokenBudget', reason: 'loosened' as const },
            { path: 'worker.tokenBudget', reason: 'changed' as const },
            { path: 'worker.extra', reason: 'unrecognized' as const },
            { path: 'operation', reason: 'added' as const },
            { path: 'operation.await_decision', reason: 'loosened' as const },
            { path: 'operation.description', reason: 'changed' as const },
            { path: 'operation.mode', reason: 'loosened' as const },
          ]
            .map((w) => wideningText(w, t))
            .join(' | ')}
        </p>
      );
    }
    render(<Probe />);
    expect(screen.getByTestId('probe').textContent).toBe(
      '新增这个 Skill：挂载它的 Worker 会读到它的全文 | Skill 正文有改动 | Worker 挂载的 Skill 增加 | Worker 禁止访问的地址减少 | Worker Token 预算增加 | Worker Token 预算有改动 | Worker 字段 extra：无法识别 | 新增这个 Operation：助手可以请求调用它 | Operation 不再等审批结果 | Operation 说明有改动 | Operation 模式放宽',
    );
  });
});
