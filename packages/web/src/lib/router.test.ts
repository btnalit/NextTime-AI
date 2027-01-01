import { describe, expect, it } from 'vitest';
import {
  GOAL_RESULTS_PERIODS,
  NO_GOAL_FILTER,
  type Route,
  hrefs,
  isPackTab,
  readApprovalsTab,
  readCheckpoint,
  readCompleteConnectionRequest,
  readConnectorPresetLink,
  readCreateWorkspacePreset,
  readGateCredentialLink,
  readGoalAcceptance,
  readGoalListFilter,
  readGoalResults,
  readIntegrationsTab,
  readModelsTab,
  readOpenAdminAgentChat,
  readSystemView,
  routeFromHash,
  sectionOf,
} from './router.js';

describe('routeFromHash', () => {
  it('parses every S3.14 route, including optional trailing segments', () => {
    expect(routeFromHash('#/login')).toEqual({ kind: 'login' });
    expect(routeFromHash('#/work/chats')).toEqual({ kind: 'chats' });
    expect(routeFromHash('#/work/today')).toEqual({ kind: 'today' });
    expect(routeFromHash('#/work/chats/c-1')).toEqual({ kind: 'chat', chatId: 'c-1' });
    expect(routeFromHash('#/work/approvals')).toEqual({ kind: 'approvals' });
    expect(routeFromHash('#/work/approvals/ar-1')).toEqual({
      kind: 'approvals',
      actionRequestId: 'ar-1',
    });
    expect(routeFromHash('#/work/goals')).toEqual({ kind: 'goals' });
    expect(routeFromHash('#/work/goals/g-1')).toEqual({ kind: 'goals', goalRunId: 'g-1' });
    expect(routeFromHash('#/work/tasks')).toEqual({ kind: 'tasks' });
    expect(routeFromHash('#/work/tasks/t-1')).toEqual({ kind: 'tasks', taskId: 't-1' });
    // S11 TR2b: 定时任务, one of them, and the form.
    expect(routeFromHash('#/work/triggers')).toEqual({ kind: 'triggers' });
    expect(routeFromHash('#/work/triggers/tr-1')).toEqual({ kind: 'triggers', triggerId: 'tr-1' });
    expect(routeFromHash('#/work/triggers/new')).toEqual({ kind: 'triggers', mode: 'new' });
    expect(routeFromHash('#/work/triggers/tr-1/edit')).toEqual({
      kind: 'triggers',
      triggerId: 'tr-1',
      mode: 'edit',
    });
    // Console redesign batch 2 (D4): 设置, and the `#/me/*` aliases kept for good.
    expect(routeFromHash('#/settings')).toEqual({ kind: 'account' });
    expect(routeFromHash('#/settings/account')).toEqual({ kind: 'account' });
    expect(routeFromHash('#/settings/appearance')).toEqual({ kind: 'appearance' });
    expect(routeFromHash('#/settings/agent')).toEqual({ kind: 'agent' });
    expect(routeFromHash('#/settings/connections')).toEqual({ kind: 'connections' });
    expect(routeFromHash('#/settings/security')).toEqual({ kind: 'security' });
    expect(routeFromHash('#/me/agent')).toEqual({ kind: 'agent' });
    expect(routeFromHash('#/me/account')).toEqual({ kind: 'account' });
    expect(routeFromHash('#/govern/members')).toEqual({ kind: 'members' });
    expect(routeFromHash('#/govern/members/p-1')).toEqual({ kind: 'members', principalId: 'p-1' });
    // Batch 5: a member's agent, opened from that member.
    expect(routeFromHash('#/govern/members/p-1/agent')).toEqual({
      kind: 'memberAgent',
      principalId: 'p-1',
    });
    expect(routeFromHash('#/govern/access')).toEqual({ kind: 'access' });
    expect(routeFromHash('#/govern/systems')).toEqual({ kind: 'systems' });
    expect(routeFromHash('#/govern/systems/gk-1')).toEqual({
      kind: 'systems',
      gatekeeperId: 'gk-1',
    });
    expect(routeFromHash('#/govern/catalog')).toEqual({ kind: 'catalog', tab: 'operations' });
    expect(routeFromHash('#/govern/catalog/skills')).toEqual({ kind: 'catalog', tab: 'skills' });
    // console redesign P3-5: an optional trailing item segment — old tab-only URLs (just above)
    // keep parsing with no `itemId` at all.
    expect(routeFromHash('#/govern/catalog/skills/skill-1')).toEqual({
      kind: 'catalog',
      tab: 'skills',
      itemId: 'skill-1',
    });
    expect(routeFromHash('#/govern/catalog/workers/new')).toEqual({
      kind: 'catalog',
      tab: 'workers',
      itemId: 'new',
    });
    expect(routeFromHash('#/govern/models')).toEqual({ kind: 'models' });
    expect(routeFromHash('#/govern/audit')).toEqual({ kind: 'audit' });
    expect(routeFromHash('#/platform/overview')).toEqual({ kind: 'platformOverview' });
    expect(routeFromHash('#/platform/users')).toEqual({ kind: 'platformUsers' });
    expect(routeFromHash('#/platform/workspaces')).toEqual({ kind: 'platformWorkspaces' });
    expect(routeFromHash('#/platform/integrations')).toEqual({ kind: 'platformIntegrations' });
    expect(routeFromHash('#/platform/settings')).toEqual({ kind: 'platformSettings' });
    expect(routeFromHash('#/platform/runtime')).toEqual({ kind: 'platformRuntime' });
    expect(routeFromHash('#/platform/status')).toEqual({ kind: 'platformStatus' });
    expect(routeFromHash('#/platform/audit')).toEqual({ kind: 'platformAudit' });
  });

  it('an unrecognized catalog tab segment falls back to "operations", not an error', () => {
    expect(routeFromHash('#/govern/catalog/not-a-tab')).toEqual({
      kind: 'catalog',
      tab: 'operations',
    });
  });

  it('S10 E3-1a: 评测 lands on 用例集, with or without a tab, and carries a suite id', () => {
    expect(routeFromHash('#/govern/evaluation')).toEqual({ kind: 'evaluation', tab: 'suites' });
    expect(routeFromHash('#/govern/evaluation/not-a-tab')).toEqual({
      kind: 'evaluation',
      tab: 'suites',
    });
    expect(routeFromHash('#/govern/evaluation/suites/s-1')).toEqual({
      kind: 'evaluation',
      tab: 'suites',
      itemId: 's-1',
    });
    expect(sectionOf({ kind: 'evaluation', tab: 'suites', itemId: 's-1' })).toBe('evaluation');
  });

  it('S10 E3-2b: 草稿评测 is a tab of 评测 carrying an evaluation id; an unknown tab drops the id', () => {
    expect(routeFromHash('#/govern/evaluation/drafts')).toEqual({
      kind: 'evaluation',
      tab: 'drafts',
    });
    expect(routeFromHash('#/govern/evaluation/drafts/e-1')).toEqual({
      kind: 'evaluation',
      tab: 'drafts',
      itemId: 'e-1',
    });
    expect(routeFromHash('#/govern/evaluation/runs/e-1')).toEqual({
      kind: 'evaluation',
      tab: 'suites',
    });
  });

  it('S11 P1-C: the 能力包 tab, and the 模块 tab it replaced still lands on it', () => {
    expect(routeFromHash('#/govern/catalog/packs/ops-assets')).toEqual({
      kind: 'catalog',
      tab: 'packs',
      itemId: 'ops-assets',
    });
    expect(routeFromHash('#/govern/catalog/modules')).toEqual({ kind: 'catalog', tab: 'packs' });
    expect(routeFromHash('#/govern/catalog/constructor')).toEqual({
      kind: 'catalog',
      tab: 'operations',
    });
  });

  it('decodes URI-encoded ids', () => {
    expect(routeFromHash(`#/work/chats/${encodeURIComponent('c/1')}`)).toEqual({
      kind: 'chat',
      chatId: 'c/1',
    });
    // console redesign P3-5: an Operation's own composite key (`gk-1::docker.restart`, `::` and
    // `.` both percent-encoded by `hrefs.catalog`) round-trips through the item segment too.
    expect(
      routeFromHash(`#/govern/catalog/operations/${encodeURIComponent('gk-1::docker.restart')}`),
    ).toEqual({ kind: 'catalog', tab: 'operations', itemId: 'gk-1::docker.restart' });
  });

  it('S6: a page-owned ?query after the path never changes the route', () => {
    expect(routeFromHash('#/platform/workspaces?residue=1')).toEqual({
      kind: 'platformWorkspaces',
    });
    expect(routeFromHash('#/govern/audit?nodeId=fact-1')).toEqual({ kind: 'audit' });
    expect(routeFromHash('#/work/graph')).toEqual({ kind: 'graph' });
    expect(routeFromHash('#/work/graph?objectId=o-1&q=host')).toEqual({ kind: 'graph' });
    expect(routeFromHash('#/platform/models')).toEqual({ kind: 'platformModels' });
    expect(routeFromHash('#/platform/integrations/gate-1')).toEqual({
      kind: 'platformIntegrations',
      gateId: 'gate-1',
    });
  });

  it('an unknown or empty hash falls back to /work/today (the default work view, D7)', () => {
    expect(routeFromHash('')).toEqual({ kind: 'today' });
    expect(routeFromHash('#/')).toEqual({ kind: 'today' });
    expect(routeFromHash('#/nonsense')).toEqual({ kind: 'today' });
    // Every pre-S3.14 hash (no work/me/govern prefix) also falls back — a stale bookmark never
    // 404s, it just lands on the default view.
    expect(routeFromHash('#/chats')).toEqual({ kind: 'today' });
    expect(routeFromHash('#/connections')).toEqual({ kind: 'today' });
  });
});

describe('readIntegrationsTab (legacy 380)', () => {
  it('reads the tab hrefs.platformIntegrationsTab writes; the default and anything unknown read as null', () => {
    for (const tab of ['instances', 'self', 'runtimes'] as const) {
      expect(readIntegrationsTab(hrefs.platformIntegrationsTab(tab))).toBe(tab);
      expect(routeFromHash(hrefs.platformIntegrationsTab(tab))).toEqual({
        kind: 'platformIntegrations',
      });
    }
    expect(hrefs.platformIntegrationsTab('connectors')).toBe(hrefs.platformIntegrations());
    expect(readIntegrationsTab(hrefs.platformIntegrations())).toBeNull();
    expect(readIntegrationsTab('#/platform/integrations?tab=bogus')).toBeNull();
  });
});

describe('readModelsTab (console redesign batch 9b)', () => {
  it('reads the tab hrefs.modelsTab writes; 模型 keeps the old address and reads as null', () => {
    for (const tab of ['quotas', 'policies', 'agent'] as const) {
      expect(readModelsTab(hrefs.modelsTab(tab))).toBe(tab);
      expect(routeFromHash(hrefs.modelsTab(tab))).toEqual({ kind: 'models' });
    }
    expect(hrefs.modelsTab('models')).toBe('#/govern/models');
    expect(readModelsTab('#/govern/models')).toBeNull();
    expect(readModelsTab('#/govern/models?tab=bogus')).toBeNull();
  });
});

describe('readConnectorPresetLink (S11 P1-F)', () => {
  it('reads the preset hrefs.platformConnectorPreset names, on the instances tab', () => {
    const href = hrefs.platformConnectorPreset('ragflow');
    expect(href).toBe('#/platform/integrations?tab=instances&preset=ragflow');
    expect(readConnectorPresetLink(href)).toBe('ragflow');
    expect(readIntegrationsTab(href)).toBe('instances');
    expect(routeFromHash(href)).toEqual({ kind: 'platformIntegrations' });
    expect(readConnectorPresetLink(hrefs.platformIntegrationsTab('instances'))).toBeNull();
    expect(readConnectorPresetLink('#/platform/integrations?tab=instances&preset=')).toBeNull();
  });
});

describe('admin agent links (S11 AA4c-3)', () => {
  it('opens 新建工作区 on the trial purpose, and nothing else', () => {
    const href = hrefs.platformWorkspacesCreate('admin_trial');
    expect(href).toBe('#/platform/workspaces?create=admin_trial');
    expect(routeFromHash(href)).toEqual({ kind: 'platformWorkspaces' });
    expect(readCreateWorkspacePreset(href)).toBe('admin_trial');
    expect(readCreateWorkspacePreset(hrefs.platformWorkspaces())).toBeNull();
    expect(readCreateWorkspacePreset('#/platform/workspaces?create=standard')).toBeNull();
  });

  it('opens the admin agent chat in 对话, and nothing else', () => {
    const href = hrefs.chatsOpenAdminAgent();
    expect(href).toBe('#/work/chats?open=admin_agent');
    expect(routeFromHash(href)).toEqual({ kind: 'chats' });
    expect(readOpenAdminAgentChat(href)).toBe(true);
    expect(readOpenAdminAgentChat(hrefs.chats())).toBe(false);
    expect(readOpenAdminAgentChat('#/work/chats?open=entry')).toBe(false);
    expect(routeFromHash(hrefs.platformAdminAgent())).toEqual({ kind: 'platformAdminAgent' });
  });

  it('S11 AA5b: 系统与授权 asked to complete one connection request', () => {
    const id = '0f0e0d0c-0b0a-4908-8706-050403020100';
    const href = hrefs.completeConnectionRequest(id);
    expect(href).toBe(`#/govern/systems?complete=${id}`);
    expect(routeFromHash(href)).toEqual({ kind: 'systems' });
    expect(readCompleteConnectionRequest(href)).toBe(id);
    expect(readCompleteConnectionRequest(hrefs.systems())).toBeNull();
    expect(readCompleteConnectionRequest('#/govern/systems?complete=')).toBeNull();
  });

  it('legacy 520: 系统与授权 asked to put one gate’s 「录入我的凭证」 in focus', () => {
    const href = hrefs.gateCredential('gk 1');
    expect(href).toBe('#/govern/systems?credential=gk%201');
    expect(routeFromHash(href)).toEqual({ kind: 'systems' });
    expect(readGateCredentialLink(href)).toBe('gk 1');
    expect(readGateCredentialLink(hrefs.systems())).toBeNull();
    expect(readGateCredentialLink('#/govern/systems?credential=')).toBeNull();
  });

  it('S11 AA4e: 管理员智能体 with a trial workspace marked, and with its targets open', () => {
    const marked = hrefs.platformAdminAgent('ws-trial');
    expect(marked).toBe('#/platform/admin-agent/ws-trial');
    expect(routeFromHash(marked)).toEqual({ kind: 'platformAdminAgent', workspaceId: 'ws-trial' });
    const targets = hrefs.platformAdminAgent('ws-trial', { targets: true });
    expect(targets).toBe('#/platform/admin-agent/ws-trial/targets');
    expect(routeFromHash(targets)).toEqual({
      kind: 'platformAdminAgent',
      workspaceId: 'ws-trial',
      targets: true,
    });
    expect(routeFromHash('#/platform/admin-agent/ws-trial/other').kind).not.toBe(
      'platformAdminAgent',
    );
  });
});

describe('catalog addresses after batch 4b (refactor plan §4.2)', () => {
  it('能力包 and 安装记录 keep their addresses; only they are 能力包’s tabs', () => {
    expect(routeFromHash('#/govern/catalog/packs/ops-base')).toEqual({
      kind: 'catalog',
      tab: 'packs',
      itemId: 'ops-base',
    });
    expect(routeFromHash('#/govern/catalog/changes')).toEqual({ kind: 'catalog', tab: 'changes' });
    expect(isPackTab('packs')).toBe(true);
    expect(isPackTab('changes')).toBe(true);
    for (const tab of ['operations', 'workers', 'skills', 'procedures', 'proposals'] as const) {
      expect(isPackTab(tab)).toBe(false);
    }
  });

  it('batch 9c: a system’s own tab is in its address; 授权 is the default and needs no query', () => {
    expect(hrefs.gatekeeper('gk 1')).toBe('#/govern/systems/gk%201');
    expect(readSystemView(hrefs.gatekeeper('gk-1'))).toBeNull();
    for (const view of ['actions', 'secret', 'address'] as const) {
      const href = hrefs.gatekeeper('gk-1', view);
      expect(readSystemView(href)).toBe(view);
      expect(routeFromHash(href)).toEqual({ kind: 'systems', gatekeeperId: 'gk-1' });
    }
    expect(readSystemView('#/govern/systems/gk-1?view=nonsense')).toBeNull();
  });

  it('an old 管理员提案 address still parses, and 审批中心’s address names the same proposal', () => {
    const old = routeFromHash('#/govern/catalog/proposals/seg%2F1');
    expect(old).toEqual({ kind: 'catalog', tab: 'proposals', itemId: 'seg/1' });
    if (old.kind !== 'catalog') throw new Error('unreachable');
    expect(readApprovalsTab(hrefs.approvalsTab('proposals', old.itemId))).toEqual({
      tab: 'proposals',
      itemId: 'seg/1',
    });
    expect(readApprovalsTab(hrefs.approvalsTab('proposals'))).toEqual({
      tab: 'proposals',
      itemId: null,
    });
    expect(readApprovalsTab(hrefs.approvalsTab('checkpoints', 'cp/1'))).toEqual({
      tab: 'checkpoints',
      itemId: 'cp/1',
    });
  });

  it('GO19a-2: a checkpoint’s address is one of 目标, and names it', () => {
    const href = hrefs.checkpoint('cp/1');
    expect(routeFromHash(href)).toEqual({ kind: 'goals' });
    expect(readCheckpoint(href)).toBe('cp/1');
    expect(readCheckpoint(hrefs.goals())).toBeNull();
    expect(readCheckpoint('#/work/goals?checkpoint=')).toBeNull();
  });

  it('11b: the goal list’s filter goes into the address and comes back; no filter, no query', () => {
    expect(hrefs.goals()).toBe('#/work/goals');
    expect(readGoalListFilter(hrefs.goals())).toEqual(NO_GOAL_FILTER);
    const filter = { scope: 'mine', status: 'paused', requester: 'p/1&x' } as const;
    expect(routeFromHash(hrefs.goals(filter))).toEqual({ kind: 'goals' });
    expect(readGoalListFilter(hrefs.goals(filter))).toEqual(filter);
    expect(readGoalListFilter('#/work/goals?status=nope&scope=x')).toEqual(NO_GOAL_FILTER);
  });

  it('RS4-1: 目标’s 成效 tab and its period are in the address; the list’s addresses are not it', () => {
    for (const period of GOAL_RESULTS_PERIODS) {
      expect(readGoalResults(hrefs.goalResults(period))).toBe(period);
      expect(routeFromHash(hrefs.goalResults(period))).toEqual({ kind: 'goals' });
    }
    expect(readGoalResults(hrefs.goalResults())).toBe('90');
    expect(readGoalResults('#/work/goals?view=results&period=7')).toBe('90');
    expect(readGoalResults(hrefs.goals())).toBeNull();
    expect(
      readGoalResults(hrefs.goals({ scope: 'mine', status: 'paused', requester: null })),
    ).toBeNull();
  });

  it('11d: a link into a goal’s 验收 is the goal’s page, and names the round and check', () => {
    const href = hrefs.goalAcceptance('goal-1', { round: 2, checkKey: 'quality' });
    expect(routeFromHash(href)).toEqual({ kind: 'goals', goalRunId: 'goal-1' });
    expect(readGoalAcceptance(href)).toEqual({ round: 2, checkKey: 'quality' });
    expect(readGoalAcceptance(hrefs.goalAcceptance('goal-1'))).toEqual({
      round: null,
      checkKey: null,
    });
    expect(readGoalAcceptance(hrefs.goal('goal-1'))).toBeNull();
    expect(readGoalAcceptance('#/work/goals/goal-1?section=acceptance&round=x')).toEqual({
      round: null,
      checkKey: null,
    });
  });
});

describe('sectionOf', () => {
  it('collapses route variants onto their one Sidebar nav item', () => {
    expect(sectionOf({ kind: 'chat', chatId: 'c-1' })).toBe('chats');
    expect(sectionOf({ kind: 'chats' })).toBe('chats');
    expect(sectionOf({ kind: 'approvals', actionRequestId: 'ar-1' })).toBe('approvals');
    expect(sectionOf({ kind: 'myActionRequests' })).toBe('approvals');
    expect(sectionOf({ kind: 'systems', gatekeeperId: 'gk-1' })).toBe('systems');
    expect(sectionOf({ kind: 'catalog', tab: 'skills' })).toBe('catalog');
    expect(sectionOf({ kind: 'memberAgent', principalId: 'p-1' })).toBe('members');
    // S11 TR2b: 定时任务 is a tab of 任务.
    expect(sectionOf({ kind: 'triggers' })).toBe('tasks');
    expect(sectionOf({ kind: 'triggers', triggerId: 'tr-1', mode: 'edit' })).toBe('tasks');
    // Batch 4b: 能力包 is its own nav item, and the admin proposals are 审批中心's.
    expect(sectionOf({ kind: 'catalog', tab: 'packs' })).toBe('packs');
    expect(sectionOf({ kind: 'catalog', tab: 'changes', itemId: 'seg-1' })).toBe('packs');
    expect(sectionOf({ kind: 'catalog', tab: 'proposals', itemId: 'seg-1' })).toBe('approvals');
    expect(sectionOf({ kind: 'login' })).toBe('today');
    expect(sectionOf({ kind: 'today' })).toBe('today');
    expect(sectionOf({ kind: 'platformOverview' })).toBe('platformOverview');
    expect(sectionOf({ kind: 'platformAudit' })).toBe('platformAudit');
  });
});

describe('hrefs', () => {
  it('every href round-trips through routeFromHash back to an equivalent route', () => {
    const cases: readonly Route[] = [
      { kind: 'login' },
      { kind: 'chats' },
      { kind: 'chat', chatId: 'c-1' },
      { kind: 'approvals' },
      { kind: 'approvals', actionRequestId: 'ar-1' },
      { kind: 'myActionRequests' },
      { kind: 'myActionRequests', actionRequestId: 'ar 1/x' },
      { kind: 'goals' },
      { kind: 'goals', goalRunId: 'g-1' },
      { kind: 'tasks' },
      { kind: 'tasks', taskId: 't-1' },
      { kind: 'triggers' },
      { kind: 'notifications' },
      { kind: 'triggers', triggerId: 'tr 1/x' },
      { kind: 'triggers', mode: 'new' },
      { kind: 'triggers', triggerId: 'tr 1/x', mode: 'edit' },
      { kind: 'agent' },
      { kind: 'account' },
      { kind: 'appearance' },
      { kind: 'connections' },
      { kind: 'security' },
      { kind: 'members' },
      { kind: 'members', principalId: 'p 1/x' },
      { kind: 'memberAgent', principalId: 'p 1/x' },
      { kind: 'access' },
      { kind: 'systems' },
      { kind: 'systems', gatekeeperId: 'gk-1' },
      { kind: 'catalog', tab: 'operations' },
      { kind: 'catalog', tab: 'workers' },
      { kind: 'catalog', tab: 'skills', itemId: 'skill-1' },
      { kind: 'catalog', tab: 'workers', itemId: 'new' },
      { kind: 'evaluation', tab: 'suites' },
      { kind: 'evaluation', tab: 'suites', itemId: 's-1' },
      { kind: 'evaluation', tab: 'drafts' },
      { kind: 'evaluation', tab: 'holds' },
      { kind: 'evaluation', tab: 'drafts', itemId: 'e-1' },
      { kind: 'models' },
      { kind: 'audit' },
      { kind: 'graph' },
      { kind: 'platformModules' },
      { kind: 'platformModels' },
      { kind: 'platformOverview' },
      { kind: 'platformUsers' },
      { kind: 'platformWorkspaces' },
      { kind: 'platformIntegrations' },
      { kind: 'platformSettings' },
      { kind: 'platformRuntime' },
      { kind: 'platformStatus' },
      { kind: 'platformAudit' },
      { kind: 'platformResidue' },
      { kind: 'platformAdminProposals', tab: 'proposals' },
      { kind: 'platformAdminProposals', tab: 'proposals', itemId: 'p-1' },
      { kind: 'platformAdminProposals', tab: 'records' },
      { kind: 'platformAdminProposals', tab: 'records', itemId: 'r 1' },
      { kind: 'platformAdminAgent' },
    ];
    for (const route of cases) {
      const href = hrefFor(route);
      expect(routeFromHash(href)).toEqual(route);
    }
  });
});

function hrefFor(route: Route): string {
  switch (route.kind) {
    case 'login':
      return hrefs.login();
    case 'today':
      return hrefs.today();
    case 'chats':
      return hrefs.chats();
    case 'chat':
      return hrefs.chat(route.chatId);
    case 'approvals':
      return route.actionRequestId ? hrefs.approval(route.actionRequestId) : hrefs.approvals();
    case 'myActionRequests':
      return hrefs.myActionRequests(route.actionRequestId);
    case 'goals':
      return route.goalRunId ? hrefs.goal(route.goalRunId) : hrefs.goals();
    case 'tasks':
      return route.taskId ? hrefs.task(route.taskId) : hrefs.tasks();
    case 'triggers':
      if (route.mode === 'new') return hrefs.newTrigger();
      if (route.triggerId === undefined) return hrefs.triggers();
      return route.mode === 'edit'
        ? hrefs.editTrigger(route.triggerId)
        : hrefs.trigger(route.triggerId);
    case 'agent':
      return hrefs.agent();
    case 'account':
      return hrefs.account();
    case 'appearance':
      return hrefs.appearance();
    case 'connections':
      return hrefs.connections();
    case 'security':
      return hrefs.security();
    case 'members':
      return hrefs.members(route.principalId);
    case 'memberAgent':
      return hrefs.memberAgent(route.principalId);
    case 'access':
      return hrefs.access();
    case 'systems':
      return route.gatekeeperId ? hrefs.gatekeeper(route.gatekeeperId) : hrefs.systems();
    case 'catalog':
      return hrefs.catalog(route.tab, route.itemId);
    case 'evaluation':
      return hrefs.evaluation(route.tab, route.itemId);
    case 'models':
      return hrefs.models();
    case 'audit':
      return hrefs.audit();
    case 'graph':
      return hrefs.graph();
    case 'notifications':
      return hrefs.notifications();
    case 'platformModules':
      return hrefs.platformModules();
    case 'platformModels':
      return hrefs.platformModels();
    case 'platformOverview':
      return hrefs.platformOverview();
    case 'platformUsers':
      return hrefs.platformUsers();
    case 'platformWorkspaces':
      return hrefs.platformWorkspaces();
    case 'platformIntegrations':
      return route.gateId ? hrefs.platformGateInstance(route.gateId) : hrefs.platformIntegrations();
    case 'platformAdminProposals':
      return hrefs.platformAdminProposals(route.tab, route.itemId);
    case 'platformAdminAgent':
      return hrefs.platformAdminAgent(
        route.workspaceId,
        route.targets ? { targets: true } : undefined,
      );
    case 'platformSettings':
      return hrefs.platformSettings();
    case 'platformRuntime':
      return hrefs.platformRuntime();
    case 'platformStatus':
      return hrefs.platformStatus();
    case 'platformAudit':
      return hrefs.platformAudit();
    case 'platformResidue':
      return hrefs.platformResidue();
  }
}
