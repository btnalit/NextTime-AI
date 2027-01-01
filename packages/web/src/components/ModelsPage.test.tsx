// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../hooks/usePermissions.js';
import type { AgentPolicy } from '../lib/agent-profile.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { HttpError } from '../lib/http-client.js';
import { type ModelsTab, hrefs } from '../lib/router.js';
import { ModelsPage } from './ModelsPage.js';
import { tipOf } from './kit/info-tip.test-helpers.js';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '#');
});

function workspace(role: string) {
  return {
    id: 'ws-1',
    name: 'Acme',
    createdAt: '2026-01-01T00:00:00Z',
    principalCount: 2,
    gatekeeperCount: 1,
    caller: { id: 'p-1', role, displayName: 'Alice', kind: 'human' },
  };
}

function agentPolicy(overrides: Partial<AgentPolicy> = {}): AgentPolicy {
  return {
    workspaceId: 'ws-1',
    allowedModels: [],
    defaultModel: 'anthropic/claude',
    memberCanEditProfile: true,
    maxPromptAddendumChars: 500,
    allowedSkills: [],
    allowedGatekeepers: [],
    allowMemberAutoApproveLow: true,
    updatedAt: '2026-09-01T00:00:00Z',
    updatedBy: 'owner-1',
    ...overrides,
  };
}

/** `EvalBudgetWire`: this UTC month's evaluation spend. */
function evalBudget(spentUsd: number) {
  return {
    monthlyBudgetUsd: 40,
    spentUsd,
    periodStart: '2026-12-01T00:00:00.000Z',
    periodEnd: '2027-01-01T00:00:00.000Z',
    trialCostUsd: null,
    unpricedTrials: 0,
    committedUsd: 0,
  };
}

function scriptedHttp(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
): CapabilityCaller & { readonly calls: { readonly name: string; readonly params: unknown }[] } {
  const calls: { name: string; params: unknown }[] = [];
  const base: Record<string, (params: unknown) => unknown> = {
    // An operator reads every section (quotas and policies are operator reads), edits none.
    get_workspace: () => workspace('operator'),
    list_skills: () => ({ items: [] }),
    list_gatekeepers: () => ({ items: [] }),
    get_agent_policy: () => agentPolicy(),
    list_operations: () => ({ items: [] }),
    get_eval_budget: () => evalBudget(0),
    ...handlers,
  };
  return {
    calls,
    call: vi.fn(async (name: string, params?: unknown) => {
      calls.push({ name, params });
      const handler = base[name];
      if (!handler) throw new Error(`unscripted capability ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
}

function openTab(tab: ModelsTab): void {
  fireEvent.click(screen.getByTestId(`models-tab-${tab}`));
}

function renderPage(http: CapabilityCaller, tab: ModelsTab = 'models') {
  window.history.replaceState(null, '', hrefs.modelsTab(tab));
  return render(
    <PermissionsProvider>
      <ModelsPage http={http} />
    </PermissionsProvider>,
  );
}

describe('ModelsPage', () => {
  it('renders the models table and the structured quota / policy rows (C29) independently', async () => {
    const http = scriptedHttp({
      list_models: () => ({
        items: [
          { id: 'anthropic/claude', provider: 'anthropic', model: 'claude-sonnet' },
          { id: 'local/sees', provider: 'local', model: 'sees', vision: true },
        ],
      }),
      list_quotas: () => ({
        items: [
          {
            key: 'task.max_depth',
            value: 2,
            isDefault: false,
            updatedBy: 'owner-1',
            updatedAt: '2026-09-01T00:00:00.000Z',
          },
          {
            key: 'task.daily_cost_budget_usd',
            value: null,
            isDefault: true,
            updatedBy: null,
            updatedAt: null,
          },
        ],
      }),
      list_policies: () => ({
        items: [
          {
            id: 'pol-1',
            gatekeeperId: null,
            actionKindTag: 'docker.restart_container',
            blastRadius: 'high',
            autoApprove: false,
            requesterCanApprove: false,
            setBy: 'owner-1',
            createdAt: '2026-09-01T00:00:00.000Z',
            updatedAt: '2026-09-02T00:00:00.000Z',
            operationVersion: null,
            publishedOperationVersion: null,
            autoApproveConsent: 'current',
          },
          {
            id: 'pol-2',
            gatekeeperId: 'gk-lab-0001',
            actionKindTag: 'docker.restart_container',
            blastRadius: 'medium',
            autoApprove: true,
            requesterCanApprove: null,
            setBy: 'owner-1',
            createdAt: '2026-09-01T00:00:00.000Z',
            updatedAt: '2026-09-01T00:00:00.000Z',
            operationVersion: 2,
            publishedOperationVersion: 2,
            autoApproveConsent: 'current',
          },
          {
            id: 'pol-3',
            gatekeeperId: 'gk-lab-0001',
            actionKindTag: 'docker.stop_container',
            blastRadius: 'medium',
            autoApprove: true,
            requesterCanApprove: null,
            setBy: 'owner-1',
            createdAt: '2026-09-01T00:00:00.000Z',
            updatedAt: '2026-09-01T00:00:00.000Z',
            operationVersion: 1,
            publishedOperationVersion: 2,
            autoApproveConsent: 'definition_changed',
          },
        ],
      }),
    });
    renderPage(http);

    const modelsTable = await screen.findByTestId('models-table');
    expect(modelsTable.textContent).toContain('claude-sonnet');
    // C-005 AT3: whether each model takes images; a row without the flag reads as text only.
    expect(within(modelsTable).getByTestId('model-vision-local/sees').textContent).toBe('能看图');
    expect(within(modelsTable).getByTestId('model-vision-anthropic/claude').textContent).toBe(
      '只读文字',
    );

    openTab('quotas');
    const quotasTable = await screen.findByTestId('quotas-list');
    const depth = within(quotasTable).getByTestId('quota-row-task.max_depth');
    expect(within(depth).getByTestId('quota-value').textContent).toBe('2 层');
    expect(within(depth).getByTestId('quota-source').textContent).toContain('设的');
    const cost = within(quotasTable).getByTestId('quota-row-task.daily_cost_budget_usd');
    expect(within(cost).getByTestId('quota-value').textContent).toContain('不限');
    expect(within(cost).getByTestId('quota-source').textContent).toContain('默认');

    openTab('policies');
    const policies = await screen.findByTestId('policies-table');
    const row = within(policies).getByTestId('policy-row-pol-1');
    expect(within(row).getByTestId('policy-action-kind').textContent).toBe(
      'docker.restart_container',
    );
    expect(within(row).getByTestId('policy-auto-approve').textContent).toBe('逐次审批');
    expect(row.textContent).toContain('高影响');
    // R-20 / D-15: a workspace-wide rule says it covers every gate and can only tighten; a gate
    // rule names its gate.
    expect(within(row).getByTestId('policy-scope').textContent).toBe('所有系统');
    const gateRow = within(policies).getByTestId('policy-row-pol-2');
    expect(within(gateRow).getByTestId('policy-scope').textContent).toContain('gk-lab-0');
    const gateChip = within(gateRow).getByTestId('policy-auto-approve').textContent ?? '';
    expect(gateChip).toBe(`总是允许 · 仅 ${'v2'}`);
    // Legacy 218: an "always allow" given for v1 while v2 is published is suspended, and says so.
    const staleRow = within(policies).getByTestId('policy-row-pol-3');
    const staleChip = within(staleRow).getByTestId('policy-auto-approve');
    expect(staleChip.textContent).toContain('已暂停');
    expect(tipOf(staleChip)).toContain('v2');
    expect(screen.getByTestId('policies-suspended').textContent).toContain('1 条');
  });

  it('each section degrades to its own error banner independently on 404 not_found (B6: no "not live yet" branch)', async () => {
    const http = scriptedHttp({
      list_models: () => ({ items: [] }),
      list_quotas: () =>
        Promise.reject(new HttpError('capability_error', 'no handler', 'not_found')),
      list_policies: () => ({ items: [] }),
      get_agent_policy: () =>
        Promise.reject(new HttpError('capability_error', 'no handler', 'not_found')),
    });
    renderPage(http);
    await screen.findByTestId('models-empty');
    openTab('quotas');
    await screen.findByTestId('quotas-error');
    openTab('policies');
    await screen.findByTestId('policies-empty');
    openTab('agent');
    await screen.findByTestId('agent-policy-error');
  });

  it('with no readable role, a 403 on the quotas/policies reads takes those sections away', async () => {
    const http = scriptedHttp({
      // The role cannot be read (an older kernel): the sections ask, and say why they were refused.
      get_workspace: () => Promise.reject(new HttpError('capability_error', 'no', 'not_found')),
      list_models: () => ({ items: [] }),
      list_quotas: () => Promise.reject(new HttpError('capability_error', 'nope', 'forbidden')),
      list_policies: () => Promise.reject(new HttpError('capability_error', 'nope', 'forbidden')),
    });
    renderPage(http, 'quotas');
    await waitFor(() => expect(http.calls.map((call) => call.name)).toContain('list_quotas'));
    // The refusal is learnt, the tabs go, and the page is on 模型.
    await screen.findByTestId('models-empty');
    await waitFor(() => expect(screen.queryByTestId('models-tab-policies')).toBeNull());
    expect(screen.queryByTestId('models-tab-quotas')).toBeNull();
  });

  it('#541 review M3: a member is not shown the quota and policy sections, nor asks for them', async () => {
    const http = scriptedHttp({
      list_models: () => ({ items: [] }),
      get_workspace: () => workspace('member'),
    });
    // Even on a link to one of them: the page falls back to 模型.
    renderPage(http, 'policies');
    await screen.findByTestId('models-empty');
    await waitFor(() => expect(screen.queryByTestId('models-tab-quotas')).toBeNull());
    expect(screen.queryByTestId('models-tab-policies')).toBeNull();
    expect(screen.queryByTestId('policies-tab')).toBeNull();
    expect(screen.getByTestId('models-tab-models').getAttribute('aria-selected')).toBe('true');
    expect(http.calls.map((call) => call.name)).not.toContain('list_quotas');
    expect(http.calls.map((call) => call.name)).not.toContain('list_policies');
  });

  it('a member sees a read-only AgentPolicy summary, not the editable form', async () => {
    const http = scriptedHttp({
      list_models: () => ({ items: [] }),
      list_quotas: () => ({ items: [] }),
      list_policies: () => ({ items: [] }),
      get_workspace: () => workspace('member'),
    });
    renderPage(http, 'agent');
    await screen.findByTestId('agent-policy-readonly');
    expect(screen.queryByTestId('agent-policy-form')).toBeNull();
  });

  it('an owner sees the editable AgentPolicy form and can save it', async () => {
    const http = scriptedHttp({
      list_models: () => ({
        items: [{ id: 'anthropic/claude', provider: 'anthropic', model: 'claude' }],
      }),
      list_quotas: () => ({ items: [] }),
      list_policies: () => ({ items: [] }),
      get_workspace: () => workspace('owner'),
      set_agent_policy: (params) => {
        // A partial update: only the field the owner changed.
        expect(params).toEqual({ memberCanEditProfile: false });
        return agentPolicy({ memberCanEditProfile: false });
      },
    });
    renderPage(http, 'agent');
    const form = await screen.findByTestId('agent-policy-form');
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect(await within(form).findByTestId('agent-policy-no-changes')).toBeTruthy();
    expect(http.calls.some((c) => c.name === 'set_agent_policy')).toBe(false);
    fireEvent.click(within(form).getByLabelText(/成员可以改自己的智能体配置/));
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'set_agent_policy')).toBe(true));
  });

  it('P0-1: an unset default model shows as 不设置 and is not written when another field is saved', async () => {
    const http = scriptedHttp({
      list_models: () => ({
        items: [
          { id: 'anthropic/claude', provider: 'anthropic', model: 'claude' },
          { id: 'openai/gpt', provider: 'openai', model: 'gpt' },
        ],
      }),
      list_quotas: () => ({ items: [] }),
      list_policies: () => ({ items: [] }),
      get_workspace: () => workspace('owner'),
      get_agent_policy: () => agentPolicy({ defaultModel: null }),
      set_agent_policy: (params) => {
        expect(params).toEqual({ allowMemberAutoApproveLow: false });
        return agentPolicy({ defaultModel: null, allowMemberAutoApproveLow: false });
      },
    });
    renderPage(http, 'agent');
    const form = await screen.findByTestId('agent-policy-form');
    const select = within(form).getByTestId('agent-policy-default-model') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(select.selectedOptions[0]?.textContent).toContain('不设置');
    fireEvent.click(within(form).getByLabelText(/低影响动作可以自动批准/));
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'set_agent_policy')).toBe(true));
  });

  it('P0-1: un-ticking the default with several models left asks for a choice instead of picking one', async () => {
    const http = scriptedHttp({
      list_models: () => ({
        items: [
          { id: 'anthropic/claude', provider: 'anthropic', model: 'claude' },
          { id: 'openai/gpt', provider: 'openai', model: 'gpt' },
          { id: 'deepseek/chat', provider: 'deepseek', model: 'chat' },
        ],
      }),
      list_quotas: () => ({ items: [] }),
      list_policies: () => ({ items: [] }),
      get_workspace: () => workspace('owner'),
      get_agent_policy: () =>
        agentPolicy({ allowedModels: ['anthropic/claude', 'openai/gpt', 'deepseek/chat'] }),
    });
    renderPage(http, 'agent');
    const form = await screen.findByTestId('agent-policy-form');
    const select = within(form).getByTestId('agent-policy-default-model') as HTMLSelectElement;
    fireEvent.click(
      within(within(form).getByTestId('agent-policy-allowed-models')).getByLabelText(
        'anthropic/claude',
      ),
    );
    expect(select.value).toBe('');
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect(await within(form).findByText(/必须从中选一个默认模型/)).toBeTruthy();
    expect(http.calls.some((c) => c.name === 'set_agent_policy')).toBe(false);
  });

  it('legacy 218: an owner gets "Reconfirm" on a suspended "always allow" row', async () => {
    const http = scriptedHttp({
      list_models: () => ({ items: [] }),
      list_quotas: () => ({ items: [] }),
      list_policies: () => ({
        items: [
          {
            id: 'pol-stale',
            gatekeeperId: 'gk-lab-0001',
            actionKindTag: 'docker.stop_container',
            blastRadius: 'medium',
            autoApprove: true,
            requesterCanApprove: null,
            setBy: 'owner-1',
            createdAt: '2026-09-01T00:00:00.000Z',
            updatedAt: '2026-09-01T00:00:00.000Z',
            operationVersion: null,
            publishedOperationVersion: 1,
            autoApproveConsent: 'not_recorded',
          },
        ],
      }),
      get_workspace: () => workspace('owner'),
      get_agent_policy: () => agentPolicy({}),
    });
    renderPage(http, 'policies');
    const row = await screen.findByTestId('policy-row-pol-stale');
    expect(within(row).getByTestId('policy-auto-approve').textContent).toContain('待确认版本');
    expect(within(row).getByTestId('policy-edit-pol-stale').textContent).toContain('重新确认');
    expect(screen.getByTestId('policies-suspended').textContent).toContain('点该行的「重新确认」');
  });

  it('review #501 on #592 (P2-2): a suspended rule whose Operation the gate no longer offers says so and offers 「停用」, not 「重新确认」', async () => {
    const http = scriptedHttp({
      list_models: () => ({ items: [] }),
      list_quotas: () => ({ items: [] }),
      list_policies: () => ({
        items: [
          {
            id: 'pol-gone',
            gatekeeperId: 'gk-lab-0001',
            actionKindTag: 'docker.stop_container',
            blastRadius: 'medium',
            autoApprove: true,
            requesterCanApprove: null,
            setBy: 'owner-1',
            createdAt: '2026-09-01T00:00:00.000Z',
            updatedAt: '2026-09-01T00:00:00.000Z',
            operationVersion: 1,
            publishedOperationVersion: null,
            autoApproveConsent: 'definition_changed',
          },
        ],
      }),
      get_workspace: () => workspace('owner'),
      get_agent_policy: () => agentPolicy({}),
    });
    renderPage(http, 'policies');
    const row = await screen.findByTestId('policy-row-pol-gone');
    const chip = within(row).getByTestId('policy-auto-approve');
    expect(chip.textContent).toContain('已不再发布');
    expect(tipOf(chip)).toContain('已不再发布');
    expect(within(row).getByTestId('policy-edit-pol-gone').textContent).toBe('停用');
    const notice = screen.getByTestId('policies-suspended').textContent ?? '';
    expect(notice).toContain('点该行的「停用」');
    expect(notice).not.toContain('重新确认」。');
  });

  it('C11: un-ticking the current default when one allowed model is left makes that model the default, on screen and on submit', async () => {
    const http = scriptedHttp({
      list_models: () => ({
        items: [
          { id: 'anthropic/claude', provider: 'anthropic', model: 'claude' },
          { id: 'openai/gpt', provider: 'openai', model: 'gpt' },
        ],
      }),
      list_quotas: () => ({ items: [] }),
      list_policies: () => ({ items: [] }),
      get_workspace: () => workspace('owner'),
      get_agent_policy: () => agentPolicy({ allowedModels: ['anthropic/claude', 'openai/gpt'] }),
      set_agent_policy: (params) => {
        expect(params).toMatchObject({ allowedModels: ['openai/gpt'], defaultModel: 'openai/gpt' });
        return agentPolicy({ allowedModels: ['openai/gpt'], defaultModel: 'openai/gpt' });
      },
    });
    renderPage(http, 'agent');
    const form = await screen.findByTestId('agent-policy-form');
    const select = within(form).getByLabelText(/默认模型/) as HTMLSelectElement;
    expect(select.value).toBe('anthropic/claude');

    const checklist = within(form).getByTestId('agent-policy-allowed-models');
    fireEvent.click(within(checklist).getByLabelText('anthropic/claude'));
    expect(select.value).toBe('openai/gpt');

    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(http.calls.some((c) => c.name === 'set_agent_policy')).toBe(true));
  });

  describe('C-032: today’s spend on the daily cost row', () => {
    const RESET = '2026-12-12T00:00:00.000Z';
    function dailyCost(value: number | null, used: number) {
      return {
        key: 'task.daily_cost_budget_usd',
        value,
        isDefault: value === 10,
        updatedBy: null,
        updatedAt: null,
        used,
        resetsAt: RESET,
      };
    }
    function page(role: string, row: ReturnType<typeof dailyCost>) {
      return scriptedHttp({
        get_workspace: () => workspace(role),
        list_models: () => ({ items: [] }),
        list_quotas: () => ({ items: [row] }),
        list_policies: () => ({ items: [] }),
        get_llm_usage_daily: () => ({
          from: '2026-12-11',
          to: '2026-12-11',
          checkedAt: '2026-12-11T09:00:00.000Z',
          groupBy: null,
          groups: [],
          days: [
            {
              date: '2026-12-11',
              groups: [],
              calls: 2,
              refusedCalls: 0,
              inputTokens: 10,
              outputTokens: 5,
              costUsd: 3.2,
              unpricedCalls: 0,
              memoryCalls: 0,
              memoryCostUsd: 0,
            },
          ],
        }),
      });
    }

    it('shows what was spent against the limit, and when it resets', async () => {
      renderPage(page('operator', dailyCost(10, 3.2)), 'quotas');
      const used = await screen.findByTestId('quota-used');
      expect(used.dataset.level).toBe('ok');
      expect(used.textContent).toContain('今天已用 $3.20（32%）');
      expect(used.textContent).toContain('重新算');
      // The reset moves with the real clock: a `<time>`, which the screenshot gate masks.
      expect(used.querySelector('time')?.getAttribute('datetime')).toBe(RESET);
    });

    it('turns to a warning from 80%, and says the day is stopped at the limit', async () => {
      renderPage(page('operator', dailyCost(10, 8)), 'quotas');
      expect((await screen.findByTestId('quota-used')).dataset.level).toBe('warn');
      cleanup();
      renderPage(page('operator', dailyCost(10, 10.5)), 'quotas');
      const used = await screen.findByTestId('quota-used');
      expect(used.dataset.level).toBe('danger');
      expect(used.textContent).toContain('今天已到上限：委派和模型调用都被拒');
    });

    it('an unlimited row shows the spend alone, and asks its owner to set a limit', async () => {
      renderPage(page('owner', dailyCost(null, 3.2)), 'quotas');
      const used = await screen.findByTestId('quota-used');
      expect(used.textContent).toContain('今天已用 $3.20');
      expect(used.dataset.level).toBeUndefined();
      const notice = screen.getByTestId('quota-daily-cost-unlimited');
      expect(notice.textContent).toContain('每工作区日成本现在不限');
      fireEvent.click(within(notice).getByTestId('quota-daily-cost-set'));
      expect(await screen.findByTestId('quota-edit-sheet')).toBeTruthy();
    });

    it('an operator, who cannot set it, is not asked to', async () => {
      renderPage(page('operator', dailyCost(null, 3.2)), 'quotas');
      await screen.findByTestId('quota-used');
      expect(screen.queryByTestId('quota-daily-cost-unlimited')).toBeNull();
    });
  });

  describe('legacy 967 stage 5: a model without a price is outside the daily cost budget', () => {
    const RATE_SET = { provider: 'anthropic', vision: false, priced: true };
    function page(role: string, models: readonly Record<string, unknown>[]) {
      return scriptedHttp({
        get_workspace: () => workspace(role),
        list_models: () => ({ items: models }),
        list_quotas: () => ({
          items: [
            {
              key: 'task.daily_cost_budget_usd',
              value: 10,
              isDefault: true,
              updatedBy: null,
              updatedAt: null,
              used: 1,
              resetsAt: '2026-12-12T00:00:00.000Z',
            },
          ],
        }),
        list_policies: () => ({ items: [] }),
        get_llm_usage_daily: () => ({
          from: '2026-12-11',
          to: '2026-12-11',
          checkedAt: '2026-12-11T09:00:00.000Z',
          groupBy: null,
          groups: [],
          days: [],
        }),
      });
    }

    it('the table marks each model with or without a price, and the daily cost row names the ones without', async () => {
      renderPage(
        page('owner', [
          { id: 'anthropic/claude', model: 'claude', ...RATE_SET },
          { id: 'local/a', provider: 'local', model: 'a', vision: false, priced: false },
          { id: 'local/b', provider: 'local', model: 'b', vision: true, priced: false },
        ]),
      );
      const table = await screen.findByTestId('models-table');
      expect(within(table).getByTestId('model-priced-anthropic/claude').textContent).toBe('已设');
      const unpriced = within(within(table).getByTestId('model-priced-local/a')).getByRole(
        'button',
        { name: '没有价格' },
      );
      expect(tipOf(unpriced)).toBe('调用它算不出花费，工作区的日成本上限管不到它');

      openTab('quotas');
      const notice = await screen.findByTestId('quota-daily-cost-unpriced');
      expect(notice.textContent).toBe(
        '有 2 个模型没有价格（local/a、local/b）：调用它们算不出花费，日成本上限管不到它们，用它们时起作用的只有 token 预算。模型的价格由平台管理员配置。',
      );
    });

    it('names at most three of them', async () => {
      renderPage(
        page(
          'operator',
          ['a', 'b', 'c', 'd', 'e'].map((model) => ({
            id: `local/${model}`,
            provider: 'local',
            model,
            vision: false,
            priced: false,
          })),
        ),
        'quotas',
      );
      const notice = await screen.findByTestId('quota-daily-cost-unpriced');
      expect(notice.textContent).toContain('有 5 个模型没有价格（local/a、local/b、local/c 等）');
    });

    it('says nothing when every model has a price, nor when a model’s price is unknown', async () => {
      renderPage(
        page('owner', [
          { id: 'anthropic/claude', model: 'claude', ...RATE_SET },
          // An entry without `priced` (not from this kernel) is unknown, not unpriced.
          { id: 'local/old', provider: 'local', model: 'old', vision: false },
        ]),
        'quotas',
      );
      await screen.findByTestId('quota-used');
      expect(screen.queryByTestId('quota-daily-cost-unpriced')).toBeNull();
      openTab('models');
      expect(screen.getByTestId('model-priced-local/old').textContent).toBe('—');
    });
  });

  describe('C-029: the usage trend is the owner’s', () => {
    it('an owner gets the daily usage of the last 30 days', async () => {
      const http = scriptedHttp({
        get_workspace: () => workspace('owner'),
        list_models: () => ({ items: [] }),
        list_quotas: () => ({ items: [] }),
        list_policies: () => ({ items: [] }),
        get_llm_usage_daily: () => ({
          from: '2026-12-10',
          to: '2026-12-11',
          checkedAt: '2026-12-11T09:00:00.000Z',
          groupBy: null,
          groups: [],
          days: [
            {
              date: '2026-12-10',
              groups: [],
              calls: 0,
              refusedCalls: 0,
              inputTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              unpricedCalls: 0,
              memoryCalls: 0,
              memoryCostUsd: 0,
            },
            {
              date: '2026-12-11',
              groups: [],
              calls: 3,
              refusedCalls: 0,
              inputTokens: 30,
              outputTokens: 9,
              costUsd: 0.5,
              unpricedCalls: 0,
              memoryCalls: 0,
              memoryCostUsd: 0,
            },
          ],
        }),
      });
      renderPage(http, 'quotas');
      expect(await screen.findByTestId('usage-trend-chart')).toBeTruthy();
      expect(http.calls).toContainEqual({ name: 'get_llm_usage_daily', params: { days: 30 } });
    });

    it('an operator is neither shown it nor asks for it', async () => {
      const http = scriptedHttp({
        list_models: () => ({ items: [] }),
        list_quotas: () => ({ items: [] }),
        list_policies: () => ({ items: [] }),
      });
      renderPage(http, 'quotas');
      await screen.findByTestId('quotas-empty');
      expect(screen.queryByTestId('usage-trend')).toBeNull();
      expect(http.calls.map((call) => call.name)).not.toContain('get_llm_usage_daily');
    });
  });
});
