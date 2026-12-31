// @vitest-environment jsdom
import {
  type OperationSummaryWire,
  type PolicyWire,
  type QuotaListEntryWire,
  getCapability,
} from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RouteAccessProvider } from '../../hooks/useCanOpen.js';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { shortId } from '../../lib/format.js';
import { HttpError } from '../../lib/http-client.js';
import { type ModelsTab, hrefs } from '../../lib/router.js';
import { ModelsPage } from '../ModelsPage.js';

/**
 * Batch 9b: 模型与配额 by tab, from what the kernel sends to what a person sees. Every scripted
 * answer goes through the capability's own result contract first, so a fixture the kernel could
 * never send fails here instead of proving something about a row that does not exist.
 */

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '#');
});

const OWNER = '5a0e0000-0000-4000-8000-000000000001';
const LAB = '6a0e0000-0000-4000-8000-0000000000a1';
const DESK = '6a0e0000-0000-4000-8000-0000000000b2';
const DAY = '2026-12-20T08:00:00.000Z';

function rule(n: number, overrides: Partial<PolicyWire>): PolicyWire {
  return {
    id: `7a0e0000-0000-4000-8000-00000000000${n}`,
    gatekeeperId: LAB,
    actionKindTag: 'container.restart',
    blastRadius: 'medium',
    autoApprove: false,
    requesterCanApprove: null,
    setBy: OWNER,
    createdAt: DAY,
    updatedAt: DAY,
    operationVersion: null,
    publishedOperationVersion: 3,
    autoApproveConsent: 'current',
    ...overrides,
  };
}

const RESTART = rule(1, {
  autoApprove: true,
  operationVersion: 3,
  updatedAt: '2026-12-24T08:00:00.000Z',
});
const REMOVE = rule(2, {
  actionKindTag: 'image.remove',
  blastRadius: 'high',
  requesterCanApprove: false,
});
const MIGRATE = rule(3, {
  actionKindTag: 'db.migrate',
  gatekeeperId: null,
  blastRadius: null,
  publishedOperationVersion: null,
});
const ASSIGN = rule(4, {
  actionKindTag: 'ticket.assign',
  gatekeeperId: DESK,
  blastRadius: 'low',
  autoApprove: true,
  requesterCanApprove: true,
  operationVersion: 1,
  publishedOperationVersion: 2,
  autoApproveConsent: 'definition_changed',
});

const REPLACE = rule(5, {
  actionKindTag: 'volume.replace',
  autoApprove: true,
  operationVersion: 1,
  publishedOperationVersion: 2,
  autoApproveConsent: 'definition_changed',
});

function operation(
  name: string,
  gatekeeperId: string,
  description: string,
  blastRadius: OperationSummaryWire['blastRadius'] = 'medium',
): OperationSummaryWire {
  return {
    gatekeeperId,
    name,
    description,
    mode: 'execute',
    blastRadius,
    autoApprovable: false,
    version: 1,
    status: 'published',
    origin: 'import',
  };
}

const QUOTAS: readonly QuotaListEntryWire[] = [
  ['task.max_depth', 3],
  ['task.max_concurrent_worker_runs_per_user', 8],
  ['task.default_token_budget', 200_000],
  ['task.default_duration_limit_sec', 1800],
  ['task.daily_cost_budget_usd', 50],
  ['evaluation.monthly_cost_budget_usd', 40],
  ['attachment.storage_bytes', 2_147_483_648],
].map(([key, value]) => ({
  key: key as string,
  value: value as number,
  isDefault: true,
  updatedBy: null,
  updatedAt: null,
  ...(key === 'task.daily_cost_budget_usd'
    ? { used: 38, resetsAt: '2026-12-27T00:00:00.000Z' }
    : {}),
}));

type Handlers = Record<string, (params: Record<string, unknown>) => unknown>;

function kernel(role: string, handlers: Handlers = {}) {
  const calls: { readonly name: string; readonly params: unknown }[] = [];
  const base: Handlers = {
    get_workspace: () => ({
      id: '4a0e0000-0000-4000-8000-000000000001',
      name: 'Acme',
      createdAt: DAY,
      principalCount: 2,
      gatekeeperCount: 2,
      caller: { id: OWNER, role, displayName: 'Lin', kind: 'human' },
    }),
    list_models: () => ({ items: [] }),
    list_skills: () => ({ items: [] }),
    list_gatekeepers: () => ({
      items: [
        { id: LAB, name: 'staging', kind: 'docker', status: 'active', createdAt: DAY },
        { id: DESK, name: 'desk', kind: 'mcp', status: 'active', createdAt: DAY },
      ].map((gate) => ({ ...gate, operationCount: 1 })),
    }),
    get_agent_policy: () => ({
      workspaceId: '4a0e0000-0000-4000-8000-000000000001',
      allowedModels: [],
      defaultModel: null,
      memberCanEditProfile: true,
      maxPromptAddendumChars: 2000,
      allowedSkills: [],
      allowedGatekeepers: [],
      allowMemberAutoApproveLow: true,
      updatedAt: null,
      updatedBy: null,
    }),
    list_quotas: () => ({ items: QUOTAS }),
    list_policies: () => ({ items: [RESTART, REMOVE, MIGRATE, ASSIGN, REPLACE] }),
    list_operations: () => ({
      items: [
        operation('container.restart', LAB, '重启容器'),
        operation('ticket.assign', DESK, '指派工单', 'low'),
        // Nothing described: its impact is still read.
        operation('volume.replace', LAB, ''),
      ],
    }),
    get_eval_budget: () => ({
      monthlyBudgetUsd: 40,
      spentUsd: 12,
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2027-01-01T00:00:00.000Z',
      trialCostUsd: null,
      unpricedTrials: 0,
      committedUsd: 0,
    }),
    resolve_refs: () => ({ items: [] }),
    get_llm_usage_daily: () => ({
      from: '2026-12-20',
      to: '2026-12-20',
      checkedAt: DAY,
      groupBy: null,
      groups: [],
      days: [],
    }),
    ...handlers,
  };
  const http: CapabilityCaller = {
    call: (async (name: string, params: Record<string, unknown> = {}) => {
      calls.push({ name, params });
      const answer = base[name];
      if (!answer) throw new Error(`unscripted capability ${name}`);
      const contract = getCapability(name)?.resultSchema;
      if (!contract) throw new Error(`no result contract for ${name}`);
      return contract.parse(await answer(params));
    }) as CapabilityCaller['call'],
  };
  return { http, calls, called: (name: string) => calls.filter((call) => call.name === name) };
}

function open(http: CapabilityCaller, tab: ModelsTab) {
  window.history.replaceState(null, '', hrefs.modelsTab(tab));
  return render(
    <PermissionsProvider>
      <RouteAccessProvider http={http} platformAdmin={false}>
        <ModelsPage http={http} />
      </RouteAccessProvider>
    </PermissionsProvider>,
  );
}

const refuse = () => Promise.reject(new HttpError('capability_error', 'boom', 'internal_error'));
const ruleRows = () =>
  screen
    .getAllByTestId(/^policy-row-/)
    .map((row) => within(row).getByTestId('policy-action-kind').textContent);

describe('模型与配额 · 标签', () => {
  it('the address names the tab, and a tab writes its own address', async () => {
    const { http } = kernel('owner');
    open(http, 'policies');
    await screen.findByTestId('policies-table');
    expect(screen.getAllByRole('tab', { selected: true }).map((tab) => tab.textContent)).toEqual([
      '审批策略',
    ]);
    fireEvent.click(screen.getByRole('tab', { name: '配额' }));
    await screen.findByTestId('quotas-list');
    expect(window.location.hash).toBe('#/govern/models?tab=quotas');
    fireEvent.click(screen.getByRole('tab', { name: '模型' }));
    await screen.findByTestId('model-scope');
    // The page's old address, which bookmarks and the sidebar keep.
    expect(window.location.hash).toBe('#/govern/models');
  });

  it('what was typed on 智能体策略 is still there after a look at another tab', async () => {
    const { http } = kernel('owner');
    open(http, 'agent');
    const box = () =>
      screen.getByRole('checkbox', { name: '成员可以改自己的智能体配置' }) as HTMLInputElement;
    await screen.findByTestId('agent-policy-form');
    fireEvent.click(box());
    expect(box().checked).toBe(false);
    fireEvent.click(screen.getByRole('tab', { name: '模型' }));
    await screen.findByTestId('model-scope');
    fireEvent.click(screen.getByRole('tab', { name: '智能体策略' }));
    expect(box().checked).toBe(false);
  });

  it('an operator sees every tab and no way to change anything', async () => {
    const { http, called } = kernel('operator');
    open(http, 'policies');
    await screen.findByTestId('policies-table');
    expect(screen.queryByTestId('policy-new')).toBeNull();
    expect(screen.queryByTestId(/^policy-edit-/)).toBeNull();
    expect(screen.getByTestId('always-allow-table')).toBeTruthy();
    expect(screen.queryByTestId(/^always-allow-take-back-/)).toBeNull();
    // Nor a way to the audit log, which an operator cannot open.
    expect(screen.getByTestId('recent-change')).toBeTruthy();
    expect(screen.queryByText('在审计里看全部')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: '配额' }));
    await screen.findByTestId('quotas-list');
    expect(screen.queryByTestId(/^quota-edit-/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: '智能体策略' }));
    await screen.findByTestId('agent-policy-readonly');
    expect(screen.queryByTestId('agent-policy-form')).toBeNull();
    expect(called('get_llm_usage_daily')).toEqual([]);
  });
});

describe('模型与配额 · 审批策略', () => {
  it('each rule says what happens to a request, who may approve it, and what its action does', async () => {
    const { http } = kernel('owner');
    open(http, 'policies');
    const row = await screen.findByTestId(`policy-row-${RESTART.id}`);
    await waitFor(() => expect(row.textContent).toContain('重启容器'));
    expect(within(row).getByTestId('policy-scope').textContent).toContain('staging');
    expect(within(row).getByTestId('policy-auto-approve').textContent).toBe(
      `总是允许 · 仅 ${'v3'}`,
    );
    expect(row.textContent).toContain('跟随默认');
    const remove = screen.getByTestId(`policy-row-${REMOVE.id}`);
    expect(within(remove).getByTestId('policy-auto-approve').textContent).toBe('逐次审批');
    expect(remove.textContent).toContain('不允许');
    const migrate = screen.getByTestId(`policy-row-${MIGRATE.id}`);
    expect(within(migrate).getByTestId('policy-scope').textContent).toBe('所有系统');
    // The last line names the rule changed most recently, with the way to the whole history.
    const last = screen.getByTestId('recent-change');
    expect(last.textContent).toContain('container.restart');
    expect(last.textContent).toContain('总是允许（v3）');
    expect(screen.getByTestId('recent-change-audit').getAttribute('href')).toBe(
      '#/govern/audit?resourceType=policy',
    );
  });

  it('search looks at names and descriptions; the filters add up; 重置 clears them', async () => {
    const { http } = kernel('owner');
    open(http, 'policies');
    await waitFor(() => expect(screen.getAllByText('指派工单').length).toBeGreaterThan(0));
    fireEvent.change(screen.getByTestId('policies-search'), { target: { value: '工单' } });
    expect(ruleRows()).toEqual(['ticket.assign']);
    fireEvent.change(screen.getByTestId('policies-search'), { target: { value: 'IMAGE' } });
    expect(ruleRows()).toEqual(['image.remove']);
    fireEvent.click(screen.getByTestId('policies-filter-reset'));
    expect(ruleRows()).toHaveLength(5);
    expect(screen.queryByTestId('policies-filter-reset')).toBeNull();
    const system = screen.getByTestId('policies-filter-system');
    const handling = screen.getByTestId('policies-filter-handling');
    fireEvent.change(system, { target: { value: LAB } });
    fireEvent.change(handling, { target: { value: 'each_time' } });
    expect(ruleRows()).toEqual(['image.remove']);
    fireEvent.change(system, { target: { value: 'every_system' } });
    expect(ruleRows()).toEqual(['db.migrate']);
    fireEvent.change(handling, { target: { value: 'suspended' } });
    expect(screen.getByTestId('policies-no-match')).toBeTruthy();
    // The list below is not filtered: it answers another question.
    expect(screen.getAllByTestId(/^always-allow-row-/)).toHaveLength(3);
  });

  it('重置 on 「没有符合筛选条件」 clears the filters and puts the focus in the search box', async () => {
    const { http } = kernel('owner');
    open(http, 'policies');
    const search = await screen.findByTestId('policies-search');
    fireEvent.change(search, { target: { value: 'nothing-like-it' } });
    const again = screen.getByTestId('policies-no-match-reset');
    again.focus();
    fireEvent.click(again);
    expect(ruleRows()).toHaveLength(5);
    expect(document.activeElement).toBe(search);
  });

  it('systems that share a name are told apart once in the filter, and by name where a rule is loosened', async () => {
    // Ids that differ from the first character, as the short id shows only the start.
    const [one, two] = [LAB.replace('6a', '1b'), DESK.replace('6a', '2c')] as [string, string];
    const { http } = kernel('owner', {
      list_policies: () => ({
        items: [
          { ...RESTART, gatekeeperId: one },
          { ...ASSIGN, gatekeeperId: two },
        ],
      }),
      list_operations: () => ({ items: [operation('ticket.assign', two, '指派工单')] }),
      list_gatekeepers: () => ({
        items: [one, two].map((id) => ({
          id,
          name: 'staging',
          kind: 'docker',
          status: 'active',
          createdAt: DAY,
          operationCount: 1,
        })),
      }),
    });
    open(http, 'policies');
    await screen.findByTestId('policies-table');
    const named = (id: string) => `staging · ${shortId(id)}`;
    const options = within(screen.getByTestId('policies-filter-system')).getAllByRole('option');
    await waitFor(() =>
      expect(options.map((option) => option.textContent)).toEqual(
        expect.arrayContaining([named(one), named(two)]),
      ),
    );
    // And the confirm of 「收回」 names the one it is about.
    fireEvent.click(screen.getByTestId(`always-allow-take-back-${ASSIGN.id}`));
    const takeBack = await screen.findByTestId('always-allow-confirm');
    expect(takeBack.textContent).toContain(`「${named(two)}」`);
    fireEvent.click(within(takeBack).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByTestId('always-allow-confirm')).toBeNull());
    fireEvent.click(screen.getByTestId('policy-new'));
    fireEvent.change(await screen.findByTestId('policy-edit-gate-scope'), {
      target: { value: two },
    });
    const hint = screen.getByTestId('policy-edit-auto-approve-hint');
    expect(hint.textContent).toContain(`系统「${named(two)}」`);
    // No action picked yet: there is no version to name.
    expect(hint.textContent).not.toMatch(/v[?\d]/);
    const action = await screen.findByTestId('policy-edit-operation');
    await waitFor(() => expect(action.getAttribute('aria-busy')).toBeNull());
    fireEvent.change(action, { target: { value: 'ticket' } });
    fireEvent.click(await within(screen.getByRole('listbox')).findByRole('option'));
    expect(hint.textContent).toContain(`只对现在发布的 ${'v1'} 生效`);
    fireEvent.click(screen.getByTestId('policy-edit-auto-approve'));
    fireEvent.click(screen.getByTestId('policy-edit-submit'));
    expect((await screen.findByTestId('policy-edit-confirm')).textContent).toContain(
      `系统「${named(two)}」`,
    );
  });

  it('the notice on suspended rules promises no approval that a low-impact one may not need', async () => {
    const { http } = kernel('owner');
    open(http, 'policies');
    const notice = await screen.findByTestId('policies-suspended');
    // Legacy 1251: the rule for every system comes before the default.
    expect(notice.textContent).toContain(
      '不再起作用。有针对所有系统的规则就按那条处理，没有就按上面的默认办法',
    );
    expect(notice.textContent).not.toContain('走审批');
  });

  it('「总是允许」 lists each with its version, and says which no longer let anything through', async () => {
    const { http } = kernel('owner');
    open(http, 'policies');
    await screen.findByTestId('always-allow-table');
    const version = (id: string) =>
      within(screen.getByTestId(`always-allow-row-${id}`)).getByTestId('always-allow-version')
        .textContent;
    expect(version(RESTART.id)).toBe(`v3当前 ${'v3'}`);
    // A low-impact action may go through by default, so its suspended rule is not said to ask.
    expect(version(ASSIGN.id)).toContain('v1已有 v2，这条已暂停');
    await waitFor(() => expect(version(REPLACE.id)).toContain('v1已有 v2，已回到逐次审批'));
    expect(screen.getByTestId('always-allow-count').textContent).toContain('3 条');
  });

  it.each([
    ['published at low impact now', () => [operation('volume.replace', LAB, '', 'low')]],
    [
      'published at low impact, with a draft at medium beside it',
      () => [
        operation('volume.replace', LAB, '', 'low'),
        { ...operation('volume.replace', LAB, ''), version: 3, status: 'draft' as const },
      ],
    ],
    ['not read', refuse],
  ])('a suspended rule given at medium impact is not said to ask: %s', async (_case, items) => {
    const { http, called } = kernel('owner', {
      list_operations: async () => ({ items: await items() }),
    });
    open(http, 'policies');
    const row = await screen.findByTestId(`always-allow-row-${REPLACE.id}`);
    await waitFor(() => expect(called('list_operations').length).toBeGreaterThan(0));
    await act(async () => {});
    expect(within(row).getByTestId('always-allow-version').textContent).toContain(
      'v1已有 v2，这条已暂停',
    );
  });

  it('收回 asks first, writes the same rule as 逐次审批 keeping its impact, and moves the focus on', async () => {
    const { http, called } = kernel('owner', {
      set_policy: () => ({ ...RESTART, autoApprove: false, operationVersion: null }),
    });
    open(http, 'policies');
    fireEvent.click(await screen.findByTestId(`always-allow-take-back-${RESTART.id}`));
    const confirm = await screen.findByTestId('always-allow-confirm');
    expect(confirm.textContent).toContain(
      '收回后，「staging」上的 container.restart 回到逐次审批，对所有人生效。',
    );
    expect(called('set_policy')).toEqual([]);
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(screen.queryByTestId(`always-allow-row-${RESTART.id}`)).toBeNull());
    expect(called('set_policy').map((call) => call.params)).toEqual([
      {
        policy: {
          actionKindTag: 'container.restart',
          gatekeeperId: LAB,
          blastRadius: 'medium',
          autoApprove: false,
        },
      },
    ]);
    // The rule itself stays, and now asks every time.
    const row = screen.getByTestId(`policy-row-${RESTART.id}`);
    expect(within(row).getByTestId('policy-auto-approve').textContent).toBe('逐次审批');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('always-allow')));
  });

  it('收回 refused: the rule stays, and the confirm says why', async () => {
    const { http } = kernel('owner', { set_policy: refuse });
    open(http, 'policies');
    fireEvent.click(await screen.findByTestId(`always-allow-take-back-${RESTART.id}`));
    const confirm = await screen.findByTestId('always-allow-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await within(confirm).findByTestId('confirm-error');
    expect(screen.getByTestId(`always-allow-row-${RESTART.id}`)).toBeTruthy();
  });

  it('no rule yet: says what happens without one, and offers the first', async () => {
    const { http } = kernel('owner', { list_policies: () => ({ items: [] }) });
    open(http, 'policies');
    const empty = await screen.findByTestId('policies-empty');
    fireEvent.click(within(empty).getByTestId('policy-new'));
    expect(await screen.findByTestId('policy-edit-sheet')).toBeTruthy();
    expect(screen.getByTestId('policies-how').textContent).toContain('都要逐次审批');
  });

  it('descriptions that could not be read take nothing else away', async () => {
    const { http } = kernel('owner', { list_operations: refuse });
    open(http, 'policies');
    await screen.findByTestId('policies-table');
    expect(ruleRows()).toHaveLength(5);
    expect(screen.queryByTestId('policies-error')).toBeNull();
  });
});

describe('模型与配额 · 配额', () => {
  const row = (key: string) => screen.getByTestId(`quota-row-${key}`);
  const value = (key: string) => within(row(key)).getByTestId('quota-value').textContent;

  it('each limit reads as a person says it, and the two with usage show it', async () => {
    const { http } = kernel('owner');
    open(http, 'quotas');
    await screen.findByTestId('quotas-list');
    expect(value('task.max_depth')).toBe('3 层');
    expect(value('task.default_duration_limit_sec')).toBe('30 分钟');
    expect(value('task.default_token_budget')).toBe('200,000 tokens');
    expect(value('attachment.storage_bytes')).toBe('2.0 GB');
    expect(value('task.daily_cost_budget_usd')).toBe('$50.00');
    expect(screen.getByTestId('quota-used').textContent).toContain('今天已用 $38.00（76%）');
    const evaluation = await screen.findByTestId('quota-eval-used');
    expect(evaluation.textContent).toContain('本月已用 $12.00（30%）');
    // No key is shown where there is a name for it.
    expect(screen.getByTestId('quotas-list').textContent).not.toContain('task.');
  });

  it('usage that was not read says so: no $0, no bar, and the limit still stands', async () => {
    const { http } = kernel('owner', {
      list_quotas: () => ({
        items: QUOTAS.map(({ used: _used, resetsAt: _resetsAt, ...rest }) => rest),
      }),
      get_eval_budget: refuse,
    });
    open(http, 'quotas');
    const today = await screen.findByTestId('quota-used');
    const month = await screen.findByTestId('quota-eval-used');
    for (const line of [today, month]) {
      expect(line.textContent).toContain('没读到');
      expect(line.textContent).not.toContain('$');
      expect(line.querySelector('.quota-bar')).toBeNull();
    }
    expect(value('task.daily_cost_budget_usd')).toBe('$50.00');
  });

  it('nothing spent is a real $0.00, not an unread one', async () => {
    const { http } = kernel('owner', {
      list_quotas: () => ({
        items: QUOTAS.map((quota) => (quota.used === undefined ? quota : { ...quota, used: 0 })),
      }),
    });
    open(http, 'quotas');
    expect((await screen.findByTestId('quota-used')).textContent).toContain('今天已用 $0.00（0%）');
  });

  it('a daily limit of $0 says every call is refused, and promises no reset', async () => {
    const { http } = kernel('owner', {
      list_quotas: () => ({
        items: QUOTAS.map((quota) =>
          quota.used === undefined ? quota : { ...quota, value: 0, used: 0 },
        ),
      }),
    });
    open(http, 'quotas');
    const line = await screen.findByTestId('quota-used');
    expect(line.textContent).toBe('今天已用 $0.00。上限是 $0，委派和模型调用都被拒。');
    expect(line.dataset.level).toBe('danger');
  });

  it('a saved limit keeps the spend that was read, and names who set it', async () => {
    const { http } = kernel('owner', {
      set_quota: ({ key }) => ({ key, value: 40, updatedBy: OWNER, updatedAt: DAY }),
    });
    open(http, 'quotas');
    fireEvent.click(await screen.findByRole('button', { name: '修改每工作区日成本' }));
    const sheet = await screen.findByTestId('quota-edit-sheet');
    fireEvent.change(within(sheet).getByRole('textbox'), { target: { value: '40' } });
    fireEvent.click(within(sheet).getByTestId('quota-edit-submit'));
    fireEvent.click(await screen.findByTestId('confirm-button'));
    await waitFor(() => expect(value('task.daily_cost_budget_usd')).toBe('$40.00'));
    expect(screen.getByTestId('quota-used').textContent).toContain('今天已用 $38.00（95%）');
    expect(screen.getByTestId('quota-used').dataset.level).toBe('warn');
    expect(screen.getByTestId('recent-change').textContent).toContain(
      '把「每工作区日成本」设为 $40.00',
    );
  });

  it('a value a platform upgrade kept has no person to name', async () => {
    const { http } = kernel('operator', {
      list_quotas: () => ({
        items: [
          {
            key: 'task.daily_cost_budget_usd',
            value: null,
            isDefault: false,
            updatedBy: null,
            updatedAt: DAY,
            used: 1,
            resetsAt: '2026-12-27T00:00:00.000Z',
          },
        ],
      }),
    });
    open(http, 'quotas');
    await screen.findByTestId('quotas-list');
    expect(screen.getByTestId('quota-source').textContent).toBe('平台升级时沿用原来的值');
    expect(screen.queryByTestId('recent-change')).toBeNull();
  });

  it('a key this console does not know is shown as it is, with nothing to edit it by', async () => {
    const { http } = kernel('owner', {
      list_quotas: () => ({
        items: [
          { key: 'task.new_axis', value: 7, isDefault: true, updatedBy: null, updatedAt: null },
        ],
      }),
    });
    open(http, 'quotas');
    await screen.findByTestId('quotas-list');
    expect(row('task.new_axis').textContent).toContain('task.new_axis');
    expect(value('task.new_axis')).toBe('7');
    expect(screen.queryByTestId('quota-edit-task.new_axis')).toBeNull();
  });
});

describe('模型与配额 · 智能体策略', () => {
  it.each(['saved', 'refused'])(
    'the save button has the focus again once it is %s',
    async (outcome) => {
      let answer = (): void => {};
      const { http } = kernel('owner', {
        set_agent_policy: (params) =>
          new Promise((resolve, reject) => {
            answer = () =>
              outcome === 'saved'
                ? resolve({
                    workspaceId: '4a0e0000-0000-4000-8000-000000000001',
                    allowedModels: [],
                    defaultModel: null,
                    memberCanEditProfile: true,
                    maxPromptAddendumChars: 2000,
                    allowedSkills: [],
                    allowedGatekeepers: [],
                    allowMemberAutoApproveLow: true,
                    updatedAt: DAY,
                    updatedBy: OWNER,
                    ...params,
                  })
                : reject(new HttpError('capability_error', 'boom', 'internal_error'));
          }),
      });
      open(http, 'agent');
      await screen.findByTestId('agent-policy-form');
      fireEvent.click(screen.getByRole('checkbox', { name: '成员可以改自己的智能体配置' }));
      const save = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement;
      save.focus();
      fireEvent.click(save);
      await waitFor(() => expect(save.disabled).toBe(true));
      // A browser drops the focus of a control that becomes disabled to <body>; jsdom leaves it there
      // and will not blur it either, so it goes by way of a tab.
      const tab = screen.getByRole('tab', { name: '智能体策略' });
      tab.focus();
      tab.blur();
      expect(document.activeElement).toBe(document.body);
      answer();
      await waitFor(() => expect(save.disabled).toBe(false));
      expect(document.activeElement).toBe(save);
    },
  );

  it('a list whose options were not read keeps what is chosen and says so', async () => {
    const { http } = kernel('owner', {
      list_models: refuse,
      get_agent_policy: () => ({
        workspaceId: '4a0e0000-0000-4000-8000-000000000001',
        allowedModels: ['local/a', 'local/b'],
        defaultModel: 'local/a',
        memberCanEditProfile: true,
        maxPromptAddendumChars: 2000,
        allowedSkills: [],
        allowedGatekeepers: [],
        allowMemberAutoApproveLow: true,
        updatedAt: DAY,
        updatedBy: null,
      }),
    });
    open(http, 'agent');
    expect((await screen.findByTestId('agent-policy-unread')).textContent).toContain(
      '没读到可选的模型',
    );
    expect(screen.getByTestId('agent-policy-allowed-models').textContent).toContain(
      '已选的 2 项保持不变',
    );
    // A platform administrator's change names no member.
    expect(screen.getByTestId('recent-change').textContent).toContain('平台管理员');
  });
});
