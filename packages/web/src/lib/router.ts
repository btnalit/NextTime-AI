/**
 * lib/router: hash routes (no router library — see the S3.14 PR report for why: this file already
 * carried S1.8's own hand-rolled convention with zero dependencies, and the new route set below is
 * still a flat list with optional trailing segments — nothing here needs nested layouts, data
 * loaders, or history-stack features a library would add. Extending the existing convention keeps
 * `pnpm --filter @nexttime/web build`'s bundle dependency-free, matching this package's own
 * documented "no UI framework, no router library" stance, README.md). A hard reload lands back on
 * the same view with no server-side routing. Detail drawers are addressable (`#/work/approvals/<id>`,
 * `#/work/tasks/<id>`, `#/govern/systems/<id>`) so a chat notice or a bookmark can deep-link
 * straight into one.
 *
 * S3.14 restructure: routes now sit under three prefixes — `work/*` (chat/approvals/tasks, the
 * S1/S2 acceptance surface), `settings/*` (the reader's own settings; `me/*` aliases, S3.13's first mount point), `govern/*` (the
 * owner/operator control plane, S3.11's mount point). `NavSection` is one-to-one with a Sidebar nav
 * item; `sectionOf` collapses route variants (`chat` detail → `chats` section, a definition tab →
 * `catalog`, 能力包 / 安装记录 → `packs`) onto their nav item for `aria-current`/active-state.
 */
export type NavSection =
  | 'today'
  | 'chats'
  | 'approvals'
  | 'goals'
  | 'tasks'
  | 'agent'
  | 'account'
  | 'appearance'
  | 'connections'
  | 'security'
  | 'members'
  | 'access'
  | 'systems'
  | 'catalog'
  | 'packs'
  | 'evaluation'
  | 'models'
  | 'audit'
  | 'graph'
  /** 通知 — reached from the bell, not a nav item (`lib/nav`'s pages outside the nav). */
  | 'notifications'
  | 'platformOverview'
  | 'platformUsers'
  | 'platformWorkspaces'
  | 'platformIntegrations'
  | 'platformAdminProposals'
  | 'platformAdminAgent'
  | 'platformModules'
  | 'platformModels'
  | 'platformSettings'
  | 'platformRuntime'
  | 'platformStatus'
  | 'platformAudit'
  | 'platformResidue';

export const CATALOG_TAB_VALUES = [
  'operations',
  'skills',
  'procedures',
  'workers',
  // Batch 14b: 能力包 · 已安装, the packs this workspace has. A pack's own address stays
  // `packs/<name>` whether it is installed or not.
  'installed',
  // S11 P1-C: 能力包 — the capability packs this deployment ships (`list_packs`), each reviewed
  // before it is installed; the item route is a pack's name. It replaces the 模块 tab (a module is a
  // pack with one ontology part): `#/govern/catalog/modules` still opens it (`LEGACY_CATALOG_TABS`).
  'packs',
  // S11 AA4a: 管理员提案 — the admin proposals' segments addressed to this workspace
  // (`list_admin_proposal_segments`), for its owner to review, apply or reject; the item route is a
  // segment's id. Owners only: the tab is not offered to anyone else.
  'proposals',
  // S11 P1-B: 安装记录 — the workspace's install records (`list_change_segments`); the item route
  // is a record's id.
  'changes',
] as const;
export type CatalogTab = (typeof CATALOG_TAB_VALUES)[number];

/** Console redesign batch 4b (refactor plan §4.2): 能力目录 keeps the four kinds of definition;
 *  能力包 and 安装记录 are their own page (能力包, `PacksPage`); 管理员提案 is 审批中心's. Every
 *  `#/govern/catalog/<tab>` address still opens — only which page and nav item it is changed. */
export const DEFINITION_TABS = ['operations', 'workers', 'skills', 'procedures'] as const;
export type DefinitionTab = (typeof DEFINITION_TABS)[number];
export const PACK_TABS = ['installed', 'packs', 'changes'] as const;
export type PackTab = (typeof PACK_TABS)[number];

export function isPackTab(tab: CatalogTab): tab is PackTab {
  return (PACK_TABS as readonly string[]).includes(tab);
}

/** 审批中心's tabs (console redesign batch 3, refactor plan §4.2, D3): the actions queue, the admin
 *  proposals waiting for this workspace's owner, and the connection requests. The first is the
 *  page's default and carries no query; the others are `?tab=` (an item path segment is already
 *  an ActionRequest id), and an admin proposal opened there is `&item=<segment id>`. */
/** Console redesign batch 5 (refactor plan §5.3, 系统与授权分段): the page's three parts — the
 *  systems connected here, the platform's instances this workspace can enable, and the
 *  connection requests. */
export const SYSTEMS_TAB_VALUES = ['connected', 'available', 'requests'] as const;
export type SystemsTab = (typeof SYSTEMS_TAB_VALUES)[number];

/** The four parts of 模型与配额 (batch 9b); 模型 is the page's default address. */
export const MODELS_TAB_VALUES = ['models', 'quotas', 'policies', 'agent'] as const;
export type ModelsTab = (typeof MODELS_TAB_VALUES)[number];
/** The tabs of one system's detail in 系统与授权 (`?view=`); 授权 is the default. */
export const SYSTEM_VIEW_VALUES = ['actions', 'access', 'secret', 'address'] as const;
export type SystemView = (typeof SYSTEM_VIEW_VALUES)[number];
/** C-017: `mine` — the reader's own requests — has an address of its own
 *  (`#/work/approvals/mine[/<id>]`, route `myActionRequests`) instead of a `?tab=`: every member
 *  opens it, the rest of 审批中心 only a role that reads the queue (`lib/route-access` decides by
 *  route). An ActionRequest id is a uuid, so `mine` never is one. */
export const APPROVALS_TAB_VALUES = [
  'actions',
  'checkpoints',
  'proposals',
  'requests',
  'mine',
] as const;
export type ApprovalsTab = (typeof APPROVALS_TAB_VALUES)[number];

/** 评测 Evaluation's tabs: 用例集 (S10 E3-1a; a suite's cases and 试跑 are in its detail),
 *  草稿评测 (E3-2b) and 暂停中的封存 (`holds`, batch 14d: for who may read the evaluation seal's
 *  pauses). The item route is a suite's id, or a draft evaluation's. */
export const EVALUATION_TAB_VALUES = ['suites', 'drafts', 'holds'] as const;
export type EvaluationTab = (typeof EVALUATION_TAB_VALUES)[number];

/** 集成 Integrations' tabs. Legacy 380: the one shown is in the URL (`?tab=`), so a reload or a
 *  shared link lands on it; the first one is the page's default and carries no query. A query, not
 *  a path segment: `#/platform/integrations/<gateId>` already takes any segment as a gate id. */
export const INTEGRATIONS_TAB_VALUES = ['connectors', 'instances', 'self', 'runtimes'] as const;
export type IntegrationsTab = (typeof INTEGRATIONS_TAB_VALUES)[number];

/** 平台 · 管理员提案's tabs (S11 AA4b): the admin proposals themselves, and 平台变更记录 — what
 *  applying their platform segments changed on the platform. The item route is a proposal's id, or
 *  a platform change segment's: `#/platform/admin-proposals[/<id>]`,
 *  `#/platform/admin-proposals/records[/<id>]` (both ids are uuids, so `records` never is one). */
export const PLATFORM_PROPOSALS_TAB_VALUES = ['proposals', 'records'] as const;
export type PlatformProposalsTab = (typeof PLATFORM_PROPOSALS_TAB_VALUES)[number];

/** 目标's status filter (console batch 11b): which of its rows the list shows. `waiting` is what the
 *  reader has to decide, whatever state the goal is in; the others partition the states. */
export const GOAL_STATUS_FILTER_VALUES = [
  'all',
  'waiting',
  'proposed',
  'active',
  'paused',
  'completed',
  'ended',
] as const;
export type GoalStatusFilter = (typeof GOAL_STATUS_FILTER_VALUES)[number];

/** What the 目标 list is filtered to. It is in the address, so a refresh or a shared link keeps it
 *  and going back from a goal lands on the same rows. */
export interface GoalListFilter {
  /** `mine`: only the goals the reader asked for (an owner reads everyone's). */
  readonly scope: 'all' | 'mine';
  readonly status: GoalStatusFilter;
  /** One person's goals, or `null` for everyone's. */
  readonly requester: string | null;
}

export const NO_GOAL_FILTER: GoalListFilter = { scope: 'all', status: 'all', requester: null };

/** RS4-1: how far back 目标 → 成效 counts — the last 30 or 90 UTC days, or everything. */
export const GOAL_RESULTS_PERIODS = ['30', '90', 'all'] as const;
export type GoalResultsPeriod = (typeof GOAL_RESULTS_PERIODS)[number];
const DEFAULT_GOAL_RESULTS_PERIOD: GoalResultsPeriod = '90';

export type Route =
  | { readonly kind: 'login' }
  | { readonly kind: 'today' }
  | { readonly kind: 'graph' }
  /** 通知 (C-036): every one of the reader's notifications, from the bell's 查看全部通知. */
  | { readonly kind: 'notifications' }
  | { readonly kind: 'chats' }
  | { readonly kind: 'chat'; readonly chatId: string }
  | { readonly kind: 'approvals'; readonly actionRequestId?: string }
  | { readonly kind: 'myActionRequests'; readonly actionRequestId?: string }
  | { readonly kind: 'goals'; readonly goalRunId?: string }
  | { readonly kind: 'tasks'; readonly taskId?: string }
  /** S11 TR2b: 定时任务 — the list, one scheduled task's page, and the form that makes or changes
   *  one (`mode`). A tab of 任务 (`sectionOf`), not a nav item of its own. */
  | {
      readonly kind: 'triggers';
      readonly triggerId?: string;
      readonly mode?: 'new' | 'edit';
    }
  | { readonly kind: 'agent' }
  | { readonly kind: 'account' }
  | { readonly kind: 'appearance' }
  | { readonly kind: 'connections' }
  | { readonly kind: 'security' }
  /** Design review P2-6: a member's drawer has an address, so a refresh or a shared link opens it. */
  | { readonly kind: 'members'; readonly principalId?: string }
  /** Console redesign batch 5 (refactor plan §4.2): an owner viewing and editing another member's
   *  agent — opened from that member in 成员, the same form as 我的智能体. */
  | { readonly kind: 'memberAgent'; readonly principalId: string }
  | { readonly kind: 'access' }
  | { readonly kind: 'systems'; readonly gatekeeperId?: string }
  | { readonly kind: 'catalog'; readonly tab: CatalogTab; readonly itemId?: string }
  | { readonly kind: 'evaluation'; readonly tab: EvaluationTab; readonly itemId?: string }
  | { readonly kind: 'models' }
  | { readonly kind: 'audit' }
  | { readonly kind: 'platformOverview' }
  | { readonly kind: 'platformUsers' }
  | { readonly kind: 'platformWorkspaces' }
  | { readonly kind: 'platformIntegrations'; readonly gateId?: string }
  | {
      readonly kind: 'platformAdminProposals';
      readonly tab: PlatformProposalsTab;
      readonly itemId?: string;
    }
  | {
      readonly kind: 'platformAdminAgent';
      /** S11 AA4e: this trial workspace's card is scrolled to and marked… */
      readonly workspaceId?: string;
      /** …with its 选择目标工作区 open. */
      readonly targets?: true;
    }
  | { readonly kind: 'platformModules' }
  | { readonly kind: 'platformModels' }
  | { readonly kind: 'platformSettings' }
  | { readonly kind: 'platformRuntime' }
  | { readonly kind: 'platformStatus' }
  | { readonly kind: 'platformAudit' }
  | { readonly kind: 'platformResidue' };

function isCatalogTab(value: string | undefined): value is CatalogTab {
  return value !== undefined && (CATALOG_TAB_VALUES as readonly string[]).includes(value);
}

function isEvaluationTab(value: string | undefined): value is EvaluationTab {
  return value !== undefined && (EVALUATION_TAB_VALUES as readonly string[]).includes(value);
}

/** Catalog tabs that were renamed, so a bookmark or a link written before still lands. */
const LEGACY_CATALOG_TABS: Readonly<Record<string, CatalogTab>> = { modules: 'packs' };

/** Unmatched/unknown hashes (including a stale `#/login` while already signed in, and every pre-
 *  S3.14 `#/chats`-style hash a bookmark might still carry) fall back to the default work view —
 *  今天 since console redesign batch 1b (decision D7; it was 对话 before). This mirrors the pre-S3.14 fallback's own
 *  shape (return the default `Route` object rather than rewriting `window.location.hash` itself);
 *  see this module's doc comment. */
const DEFAULT_ROUTE: Route = { kind: 'today' };

export function routeFromHash(fullHash: string): Route {
  // S6-A / S6-D: a `?query` after the path belongs to the page (`#/platform/workspaces?residue=1`
  // read by PlatformWorkspacesPage, `#/govern/audit?nodeId=…` by AuditPage, `#/work/graph?objectId=…`
  // by GraphPage); routing matches the path part only.
  const query = fullHash.indexOf('?');
  const hash = query === -1 ? fullHash : fullHash.slice(0, query);
  if (hash === '#/login') return { kind: 'login' };
  // Console redesign batch 1b (D7): 今天 — what waits on the reader, and a place to start.
  if (hash === '#/work/today') return { kind: 'today' };
  if (hash === '#/work/graph') return { kind: 'graph' };
  if (hash === '#/work/notifications') return { kind: 'notifications' };

  const chat = /^#\/work\/chats\/(.+)$/.exec(hash);
  if (chat?.[1]) return { kind: 'chat', chatId: decodeURIComponent(chat[1]) };
  if (hash === '#/work/chats') return { kind: 'chats' };

  const mine = /^#\/work\/approvals\/mine(?:\/(.+))?$/.exec(hash);
  if (mine) {
    return mine[1]
      ? { kind: 'myActionRequests', actionRequestId: decodeURIComponent(mine[1]) }
      : { kind: 'myActionRequests' };
  }
  const approval = /^#\/work\/approvals(?:\/(.+))?$/.exec(hash);
  if (approval) {
    return approval[1]
      ? { kind: 'approvals', actionRequestId: decodeURIComponent(approval[1]) }
      : { kind: 'approvals' };
  }

  // S11 GO6: 目标 — the list, and one goal's own page (not a drawer: a goal's plan, steps,
  // acceptance and revisions need the room).
  const goal = /^#\/work\/goals(?:\/(.+))?$/.exec(hash);
  if (goal) {
    return goal[1] ? { kind: 'goals', goalRunId: decodeURIComponent(goal[1]) } : { kind: 'goals' };
  }

  // S11 TR2b: 定时任务 — `new` is never a trigger id (they are UUIDs).
  if (hash === '#/work/triggers/new') return { kind: 'triggers', mode: 'new' };
  const triggerEdit = /^#\/work\/triggers\/([^/]+)\/edit$/.exec(hash);
  if (triggerEdit?.[1]) {
    return { kind: 'triggers', triggerId: decodeURIComponent(triggerEdit[1]), mode: 'edit' };
  }
  const trigger = /^#\/work\/triggers(?:\/([^/]+))?$/.exec(hash);
  if (trigger) {
    return trigger[1]
      ? { kind: 'triggers', triggerId: decodeURIComponent(trigger[1]) }
      : { kind: 'triggers' };
  }

  const task = /^#\/work\/tasks(?:\/(.+))?$/.exec(hash);
  if (task) {
    return task[1] ? { kind: 'tasks', taskId: decodeURIComponent(task[1]) } : { kind: 'tasks' };
  }

  // Console redesign batch 2 (refactor plan §4.3, D4): 设置 — the reader's own settings, five
  // groups. `#/me/account` and `#/me/agent` (S4.1, S3.13) stay as aliases for good: links already
  // sent in chats and prompts, and bookmarks, still land.
  if (hash === '#/settings' || hash === '#/settings/account' || hash === '#/me/account') {
    return { kind: 'account' };
  }
  if (hash === '#/settings/appearance') return { kind: 'appearance' };
  if (hash === '#/settings/agent' || hash === '#/me/agent') return { kind: 'agent' };
  if (hash === '#/settings/connections') return { kind: 'connections' };
  if (hash === '#/settings/security') return { kind: 'security' };

  if (hash === '#/govern/members') return { kind: 'members' };
  const member = /^#\/govern\/members\/([^/?#]+)$/.exec(hash);
  if (member?.[1]) return { kind: 'members', principalId: decodeURIComponent(member[1]) };
  const memberAgent = /^#\/govern\/members\/([^/?#]+)\/agent$/.exec(hash);
  if (memberAgent?.[1]) {
    return { kind: 'memberAgent', principalId: decodeURIComponent(memberAgent[1]) };
  }
  if (hash === '#/govern/access') return { kind: 'access' };

  const systems = /^#\/govern\/systems(?:\/(.+))?$/.exec(hash);
  if (systems) {
    return systems[1]
      ? { kind: 'systems', gatekeeperId: decodeURIComponent(systems[1]) }
      : { kind: 'systems' };
  }

  // console redesign P3-5: an optional trailing item segment (a Skill/Procedure/Worker/Operation's
  // own key, or the sentinel `'new'` while an editor is open) — `#/govern/catalog/<tab>` alone
  // keeps parsing exactly as before (group 2 is `undefined`), so every pre-P3-5 bookmark/link
  // still works.
  const catalog = /^#\/govern\/catalog(?:\/([^/]+)(?:\/(.+))?)?$/.exec(hash);
  if (catalog) {
    const named = catalog[1] ? decodeURIComponent(catalog[1]) : undefined;
    const tab =
      named !== undefined && Object.hasOwn(LEGACY_CATALOG_TABS, named)
        ? LEGACY_CATALOG_TABS[named]
        : named;
    const itemId = catalog[2] ? decodeURIComponent(catalog[2]) : undefined;
    return {
      kind: 'catalog',
      tab: isCatalogTab(tab) ? tab : 'operations',
      ...(itemId !== undefined ? { itemId } : {}),
    };
  }

  // S10 E3-1a: `#/govern/evaluation[/<tab>[/<item id>]]`; an unknown tab lands on 用例集, without
  // the id (it is not that tab's).
  const evaluation = /^#\/govern\/evaluation(?:\/([^/]+)(?:\/(.+))?)?$/.exec(hash);
  if (evaluation) {
    const tab = evaluation[1] ? decodeURIComponent(evaluation[1]) : undefined;
    const itemId = evaluation[2] ? decodeURIComponent(evaluation[2]) : undefined;
    if (!isEvaluationTab(tab)) return { kind: 'evaluation', tab: 'suites' };
    return { kind: 'evaluation', tab, ...(itemId !== undefined ? { itemId } : {}) };
  }

  if (hash === '#/govern/models') return { kind: 'models' };
  if (hash === '#/govern/audit') return { kind: 'audit' };

  if (hash === '#/platform/overview') return { kind: 'platformOverview' };
  if (hash === '#/platform/users') return { kind: 'platformUsers' };
  if (hash === '#/platform/workspaces') return { kind: 'platformWorkspaces' };
  // S6-C: `#/platform/integrations/<gateId>` opens the 门实例 tab with that instance's drawer.
  const integrations = /^#\/platform\/integrations(?:\/(.+))?$/.exec(hash);
  if (integrations) {
    return integrations[1]
      ? { kind: 'platformIntegrations', gateId: decodeURIComponent(integrations[1]) }
      : { kind: 'platformIntegrations' };
  }
  // S11 AA4b: 管理员提案 and its 平台变更记录 tab, each with an optional item.
  const adminProposals = /^#\/platform\/admin-proposals(?:\/(records))?(?:\/(.+))?$/.exec(hash);
  if (adminProposals) {
    const tab: PlatformProposalsTab = adminProposals[1] === 'records' ? 'records' : 'proposals';
    const itemId = adminProposals[2] ? decodeURIComponent(adminProposals[2]) : undefined;
    return { kind: 'platformAdminProposals', tab, ...(itemId !== undefined ? { itemId } : {}) };
  }
  // S11 AA4c-3: 管理员智能体 — the platform administrator's own admin agent, in each trial workspace.
  // S11 AA4e: `/<trial workspace id>` marks its card; `/<id>/targets` also opens its targets.
  const adminAgent = /^#\/platform\/admin-agent(?:\/([^/]+)(?:\/(targets))?)?$/.exec(hash);
  if (adminAgent) {
    if (!adminAgent[1]) return { kind: 'platformAdminAgent' };
    return {
      kind: 'platformAdminAgent',
      workspaceId: decodeURIComponent(adminAgent[1]),
      ...(adminAgent[2] ? { targets: true as const } : {}),
    };
  }
  // P-B2b: platform-level 模块 (design §6.4 — module install counts + default modules).
  if (hash === '#/platform/modules') return { kind: 'platformModules' };
  // S6-B: platform-level 模型与供应商 (providers live in llm-proxy; the page talks to /api/llm-admin).
  if (hash === '#/platform/models') return { kind: 'platformModels' };
  if (hash === '#/platform/settings') return { kind: 'platformSettings' };
  // S7-E (P-C §6.5/§6.7): 运行层 / 运行状态.
  if (hash === '#/platform/runtime') return { kind: 'platformRuntime' };
  if (hash === '#/platform/status') return { kind: 'platformStatus' };
  if (hash === '#/platform/audit') return { kind: 'platformAudit' };
  // S8 W4-C (journey ⑤ 清理验收残留): cross-category acceptance-residue overview.
  if (hash === '#/platform/residue') return { kind: 'platformResidue' };

  return DEFAULT_ROUTE;
}

/** The Sidebar item (and push-toast "already looking at it" check) a route belongs to. `login`
 *  never reaches the Sidebar (the shell only renders once authenticated) — `Routed` in App.tsx
 *  redirects a stray `#/login` to `hrefs.chats()` before this is consulted. */
export function sectionOf(route: Route): NavSection {
  switch (route.kind) {
    case 'chat':
      return 'chats';
    case 'login':
      return 'today';
    // Console redesign P2: `#/govern/access` still parses to its own `Route` (kept working, see
    // `routeFromHash`'s own doc comment on not rewriting a stale hash) and `routes.tsx` renders the
    // same `SystemsPage` for it as for `systems` — the Sidebar highlights the one remaining nav
    // item (系统与授权) for either URL rather than an item that no longer exists.
    case 'access':
      return 'systems';
    // Batch 5: a member's agent is one of 成员's pages.
    case 'memberAgent':
      return 'members';
    // C-017: 我发起的 is a part of 审批中心.
    case 'myActionRequests':
      return 'approvals';
    // S11 TR2b: 定时任务 is a tab of 任务.
    case 'triggers':
      return 'tasks';
    // Batch 4b: 能力包 and 安装记录 light 能力包; an old 管理员提案 link lands in 审批中心.
    case 'catalog':
      return isPackTab(route.tab) ? 'packs' : route.tab === 'proposals' ? 'approvals' : 'catalog';
    default:
      return route.kind;
  }
}

const myActionRequests = (actionRequestId?: string): string =>
  `#/work/approvals/mine${actionRequestId !== undefined ? `/${encodeURIComponent(actionRequestId)}` : ''}`;

export const hrefs = {
  login: () => '#/login',
  today: () => '#/work/today',
  chats: () => '#/work/chats',
  chat: (chatId: string) => `#/work/chats/${encodeURIComponent(chatId)}`,
  /** S11 AA4c-3: 对话, opening the reader's latest admin agent Chat there — or a new one when they
   *  have none (the 管理员智能体 page's 打开管理员对话, after it switched to the trial workspace). */
  chatsOpenAdminAgent: () => '#/work/chats?open=admin_agent',
  approvals: () => '#/work/approvals',
  approval: (actionRequestId: string) => `#/work/approvals/${encodeURIComponent(actionRequestId)}`,
  /** C-017: the reader's own action requests, and one of them. */
  myActionRequests,
  approvalsTab: (tab: ApprovalsTab, itemId?: string) =>
    tab === 'actions'
      ? '#/work/approvals'
      : tab === 'mine'
        ? myActionRequests(itemId)
        : `#/work/approvals?tab=${tab}${itemId !== undefined ? `&item=${encodeURIComponent(itemId)}` : ''}`,
  goals: (filter: GoalListFilter = NO_GOAL_FILTER) => {
    const params = new URLSearchParams();
    if (filter.scope !== 'all') params.set('scope', filter.scope);
    if (filter.status !== 'all') params.set('status', filter.status);
    if (filter.requester !== null) params.set('requester', filter.requester);
    const query = params.toString();
    return query === '' ? '#/work/goals' : `#/work/goals?${query}`;
  },
  /** RS4-1: 目标's 成效 tab, on a period. */
  goalResults: (period: GoalResultsPeriod = DEFAULT_GOAL_RESULTS_PERIOD) =>
    period === DEFAULT_GOAL_RESULTS_PERIOD
      ? '#/work/goals?view=results'
      : `#/work/goals?view=results&period=${period}`,
  goal: (goalRunId: string) => `#/work/goals/${encodeURIComponent(goalRunId)}`,
  /** Console batch 11d: a goal's page at its 验收 — on one check of one round when the link names
   *  them (a review Task does). */
  goalAcceptance: (
    goalRunId: string,
    at: { readonly round?: number; readonly checkKey?: string } = {},
  ) => {
    const params = new URLSearchParams({ section: 'acceptance' });
    if (at.round !== undefined) params.set('round', String(at.round));
    if (at.checkKey !== undefined) params.set('check', at.checkKey);
    return `#/work/goals/${encodeURIComponent(goalRunId)}?${params.toString()}`;
  },
  /** GO19a-2: a checkpoint by its id alone (a notification names nothing else) — opens its goal, or
   *  审批中心 for one who may decide it but not read the goal. */
  checkpoint: (stepApprovalId: string) =>
    `#/work/goals?checkpoint=${encodeURIComponent(stepApprovalId)}`,
  tasks: () => '#/work/tasks',
  notifications: () => '#/work/notifications',
  task: (taskId: string) => `#/work/tasks/${encodeURIComponent(taskId)}`,
  triggers: () => '#/work/triggers',
  trigger: (triggerId: string) => `#/work/triggers/${encodeURIComponent(triggerId)}`,
  newTrigger: () => '#/work/triggers/new',
  editTrigger: (triggerId: string) => `#/work/triggers/${encodeURIComponent(triggerId)}/edit`,
  // Console redesign batch 2: the settings groups (`#/me/*` still parse, see `routeFromHash`).
  agent: () => '#/settings/agent',
  account: () => '#/settings/account',
  appearance: () => '#/settings/appearance',
  connections: () => '#/settings/connections',
  security: () => '#/settings/security',
  members: (principalId?: string) =>
    principalId ? `#/govern/members/${encodeURIComponent(principalId)}` : '#/govern/members',
  memberAgent: (principalId: string) => `#/govern/members/${encodeURIComponent(principalId)}/agent`,
  // Console redesign P2: 访问 is no longer its own page — `#/govern/access` renders the same
  // `SystemsPage` (系统与授权) as `systems()` below (`routes.tsx`, `sectionOf` above). Left
  // pointing at its own hash rather than rewritten to `systems()`'s: every existing caller
  // (`readiness-copy.ts`'s `no_grant`/`not_granted` fix-links, `AgentProfileForm`'s "查看授权")
  // already lands on the merged page this way, with zero risk of drifting `components/
  // readiness/**`'s own hard-coded href assertions (out of this lane's file scope) — see the PR
  // report for the alternative considered.
  access: () => '#/govern/access',
  systems: () => '#/govern/systems',
  gatekeeper: (gatekeeperId: string, view: SystemView = 'access') =>
    `#/govern/systems/${encodeURIComponent(gatekeeperId)}${view === 'access' ? '' : `?view=${view}`}`,
  /** S11 AA5b: 系统与授权 opening 完成连接 on one connection request — the admin chat's link from
   *  the `request_connection` call that made it (`readCompleteConnectionRequest`). */
  completeConnectionRequest: (requestId: string) =>
    `#/govern/systems?complete=${encodeURIComponent(requestId)}`,
  /** Legacy 520: 系统与授权 with the reader's own 「录入我的凭证」 for one gate in focus — the
   *  approval page's link when the requester has not connected their own account on it. */
  gateCredential: (gatekeeperId: string) =>
    `#/govern/systems?credential=${encodeURIComponent(gatekeeperId)}`,
  /** Batch 5: 系统与授权 on one of its tabs (已接入 is the page's default address). */
  systemsTab: (tab: SystemsTab) =>
    tab === 'connected' ? '#/govern/systems' : `#/govern/systems?tab=${tab}`,
  catalog: (tab: CatalogTab = 'operations', itemId?: string) =>
    itemId !== undefined
      ? `#/govern/catalog/${tab}/${encodeURIComponent(itemId)}`
      : `#/govern/catalog/${tab}`,
  evaluation: (tab: EvaluationTab = 'suites', itemId?: string) =>
    itemId !== undefined
      ? `#/govern/evaluation/${tab}/${encodeURIComponent(itemId)}`
      : `#/govern/evaluation/${tab}`,
  models: () => '#/govern/models',
  /** Batch 9b: 模型与配额 on one of its tabs (模型 is the page's default address). */
  modelsTab: (tab: ModelsTab) =>
    tab === 'models' ? '#/govern/models' : `#/govern/models?tab=${tab}`,
  audit: () => '#/govern/audit',
  graph: () => '#/work/graph',
  platformOverview: () => '#/platform/overview',
  platformUsers: () => '#/platform/users',
  platformWorkspaces: () => '#/platform/workspaces',
  platformIntegrations: () => '#/platform/integrations',
  platformIntegrationsTab: (tab: IntegrationsTab) =>
    tab === 'connectors' ? '#/platform/integrations' : `#/platform/integrations?tab=${tab}`,
  platformGateInstance: (gateId: string) => `#/platform/integrations/${encodeURIComponent(gateId)}`,
  /** 门实例 with 新建门宿主实例 already open on that connector preset (S11 P1-F): a pack's 需要平台接入
   *  system that a preset of the same name covers sends a platform administrator here. */
  platformConnectorPreset: (preset: string) =>
    `#/platform/integrations?tab=instances&preset=${encodeURIComponent(preset)}`,
  /** S11 AA4b: 管理员提案 (`tab` proposals) or 平台变更记录 (`records`), with an item open. */
  platformAdminProposals: (tab: PlatformProposalsTab = 'proposals', itemId?: string) => {
    const base =
      tab === 'records' ? '#/platform/admin-proposals/records' : '#/platform/admin-proposals';
    return itemId !== undefined ? `${base}/${encodeURIComponent(itemId)}` : base;
  },
  /** S11 AA4c-3: 管理员智能体 — the reader's own admin agent in each trial workspace; S11 AA4e:
   *  with `workspaceId`, that trial workspace's card marked, and with `targets` its 选择目标工作区
   *  open. */
  platformAdminAgent: (workspaceId?: string, options?: { readonly targets?: boolean }) => {
    if (workspaceId === undefined) return '#/platform/admin-agent';
    const card = `#/platform/admin-agent/${encodeURIComponent(workspaceId)}`;
    return options?.targets === true ? `${card}/targets` : card;
  },
  /** 工作区 with 新建工作区 already open on that purpose (the 管理员智能体 page's 新建试验工作区). */
  platformWorkspacesCreate: (purpose: 'admin_trial') =>
    `#/platform/workspaces?create=${encodeURIComponent(purpose)}`,
  platformModules: () => '#/platform/modules',
  platformModels: () => '#/platform/models',
  /** 模型与供应商 with the 新增供应商 drawer already open (the overview's first-run step). */
  platformModelsNewProvider: () => '#/platform/models?new=provider',
  /** 模型与供应商 with that provider's drawer open on its 连通性测试 (a model picker's next step). */
  platformModelsProvider: (providerId: string) =>
    `#/platform/models?provider=${encodeURIComponent(providerId)}`,
  platformSettings: () => '#/platform/settings',
  platformRuntime: () => '#/platform/runtime',
  platformStatus: () => '#/platform/status',
  platformAudit: () => '#/platform/audit',
  platformResidue: () => '#/platform/residue',
} as const;

export interface NavigateOptions {
  /** Takes the current entry's place in the history, for a move nobody asked for (a list that opens
   *  on its first row): going back leaves the page instead of undoing it. */
  readonly replace?: boolean;
}

export function navigate(href: string, { replace = false }: NavigateOptions = {}): void {
  if (replace) window.location.replace(href);
  else window.location.hash = href;
}

/** The purpose `hrefs.platformWorkspacesCreate` asks 新建工作区 to open on, else `null`. */
export function readCreateWorkspacePreset(hash: string): 'admin_trial' | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  return new URLSearchParams(hash.slice(query + 1)).get('create') === 'admin_trial'
    ? 'admin_trial'
    : null;
}

/** True when the hash asks 对话 to open the reader's admin agent Chat (`hrefs.chatsOpenAdminAgent`). */
export function readOpenAdminAgentChat(hash: string): boolean {
  const query = hash.indexOf('?');
  if (query === -1) return false;
  return new URLSearchParams(hash.slice(query + 1)).get('open') === 'admin_agent';
}

/** True when the hash asks 模型与供应商 to open 新增供应商 (`hrefs.platformModelsNewProvider`). */
export function readNewProviderPreset(hash: string): boolean {
  const query = hash.indexOf('?');
  if (query === -1) return false;
  return new URLSearchParams(hash.slice(query + 1)).get('new') === 'provider';
}

/** The checkpoint `hrefs.checkpoint` names, if the address is one. */
export function readCheckpoint(hash: string): string | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const id = new URLSearchParams(hash.slice(query + 1)).get('checkpoint');
  return id !== null && id !== '' ? id : null;
}

/** The filter `hrefs.goals` wrote; what it does not know reads as no filter. */
export function readGoalListFilter(hash: string): GoalListFilter {
  const query = hash.indexOf('?');
  if (query === -1) return NO_GOAL_FILTER;
  const params = new URLSearchParams(hash.slice(query + 1));
  const status = params.get('status') ?? '';
  return {
    scope: params.get('scope') === 'mine' ? 'mine' : 'all',
    status: (GOAL_STATUS_FILTER_VALUES as readonly string[]).includes(status)
      ? (status as GoalStatusFilter)
      : 'all',
    requester: params.get('requester') || null,
  };
}

/** The period of 目标's 成效 tab `hrefs.goalResults` names, `null` when the address is not that tab. */
export function readGoalResults(hash: string): GoalResultsPeriod | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const params = new URLSearchParams(hash.slice(query + 1));
  if (params.get('view') !== 'results') return null;
  const period = params.get('period') ?? '';
  return (GOAL_RESULTS_PERIODS as readonly string[]).includes(period)
    ? (period as GoalResultsPeriod)
    : DEFAULT_GOAL_RESULTS_PERIOD;
}

/** Where in a goal's 验收 `hrefs.goalAcceptance` points, `null` when the address names no such
 *  place. */
export function readGoalAcceptance(
  hash: string,
): { readonly round: number | null; readonly checkKey: string | null } | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const params = new URLSearchParams(hash.slice(query + 1));
  if (params.get('section') !== 'acceptance') return null;
  const round = Number(params.get('round'));
  return {
    round: Number.isInteger(round) && round > 0 ? round : null,
    checkKey: params.get('check') || null,
  };
}

/** The 审批中心 tab `hrefs.approvalsTab` names (the actions queue by default), and the admin
 *  proposal open in it. */
export function readApprovalsTab(hash: string): {
  readonly tab: ApprovalsTab;
  readonly itemId: string | null;
} {
  const query = hash.indexOf('?');
  if (query === -1) return { tab: 'actions', itemId: null };
  const params = new URLSearchParams(hash.slice(query + 1));
  const tab = params.get('tab') ?? '';
  return {
    tab: (APPROVALS_TAB_VALUES as readonly string[]).includes(tab)
      ? (tab as ApprovalsTab)
      : 'actions',
    itemId: params.get('item') || null,
  };
}

/** The 集成 tab `hrefs.platformIntegrationsTab` names, else `null` (the page's default). */
export function readIntegrationsTab(hash: string): IntegrationsTab | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const tab = new URLSearchParams(hash.slice(query + 1)).get('tab');
  return (INTEGRATIONS_TAB_VALUES as readonly string[]).includes(tab ?? '')
    ? (tab as IntegrationsTab)
    : null;
}

/** The connector preset `hrefs.platformConnectorPreset` asks 门实例 to create an instance from,
 *  else `null`. */
export function readConnectorPresetLink(hash: string): string | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const preset = new URLSearchParams(hash.slice(query + 1)).get('preset');
  return preset ? preset : null;
}

/** The connection request `hrefs.completeConnectionRequest` asks 系统与授权 to complete, else
 *  `null`. */
export function readCompleteConnectionRequest(hash: string): string | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const id = new URLSearchParams(hash.slice(query + 1)).get('complete');
  return id ? id : null;
}

/** The 系统与授权 tab `hrefs.systemsTab` names, else `null` (the page's default, 已接入). */
export function readSystemsTab(hash: string): SystemsTab | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const tab = new URLSearchParams(hash.slice(query + 1)).get('tab') ?? '';
  return (SYSTEMS_TAB_VALUES as readonly string[]).includes(tab) ? (tab as SystemsTab) : null;
}

/** The 模型与配额 tab `hrefs.modelsTab` names, else `null` (the page's default, 模型). */
export function readModelsTab(hash: string): ModelsTab | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const tab = new URLSearchParams(hash.slice(query + 1)).get('tab') ?? '';
  return (MODELS_TAB_VALUES as readonly string[]).includes(tab) ? (tab as ModelsTab) : null;
}

/** The tab of a system's detail `hrefs.gatekeeper` names, else `null`. */
export function readSystemView(hash: string): SystemView | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const view = new URLSearchParams(hash.slice(query + 1)).get('view') ?? '';
  return (SYSTEM_VIEW_VALUES as readonly string[]).includes(view) ? (view as SystemView) : null;
}

/** The gate `hrefs.gateCredential` asks 系统与授权 to put 「录入我的凭证」 in focus for, else `null`. */
export function readGateCredentialLink(hash: string): string | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const id = new URLSearchParams(hash.slice(query + 1)).get('credential');
  return id ? id : null;
}

/** The provider id `hrefs.platformModelsProvider` asks 模型与供应商 to open, else `null`. */
export function readProviderPreset(hash: string): string | null {
  const query = hash.indexOf('?');
  if (query === -1) return null;
  const id = new URLSearchParams(hash.slice(query + 1)).get('provider');
  return id ? id : null;
}
