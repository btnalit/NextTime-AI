import type { BreadcrumbItem } from '../components/kit/page-header.js';
import type { Translate } from './i18n.js';
import type { NavSection } from './router.js';
import { hrefs } from './router.js';

export interface NavItem {
  readonly section: NavSection;
  readonly label: string;
  readonly sub: string;
  /** components/ui/Icon's `IconName` union, kept as a plain string here so this file — the single
   *  source of nav data `breadcrumbFor` also reads from — never imports `components/ui/*` itself
   *  (`scripts/guards/legacy-ui-importers.json` only shrinks, S8 §5e risk ①). Sidebar.tsx, already
   *  on that allowlist, casts back to `IconName` at the one place it renders `<Icon>`. */
  readonly icon: string;
  /** What the page needs is the route's own declaration (`lib/route-access`), not the item's: the
   *  sidebar hides an item whose route the reader's role cannot open. */
  readonly href: string;
}

/** A nav entry that opens outside the console's own hash-routed shell — no `section` (it never
 *  matches `NavSection`/`aria-current`), always `target="_blank"`. Rendered separately from
 *  `NavItem`s rather than folding it into `NavSection` (`lib/router.ts`), which is one-to-one with
 *  an internal hash route. */
export interface ExternalNavItem {
  readonly testId: string;
  /** What it opens, a proper name the same in both languages (`Explorer`). The Sidebar labels the
   *  item 「打开 <name>」 / "Open <name>" (legacy 612: a bare 「打开」 did not say what it opens). */
  readonly name: string;
  readonly icon: string;
  readonly href: string;
}

/** Which shell a section belongs to (docs/console/refactor-plan-2026-11-28.md §4.1, decision D1):
 *  the workspace console, the separate platform-admin shell, or — console redesign batch 2, §4.3 —
 *  设置, the reader's own settings. */
export type NavSurface = 'workspace' | 'platform' | 'settings';

export type NavGroupId =
  | 'home'
  | 'work'
  | 'approve'
  | 'capability'
  | 'manage'
  | 'settings'
  | 'platformHome'
  | 'tenants'
  | 'connect'
  | 'adminAgent'
  | 'operate'
  | 'platformGovern';

export interface NavGroup {
  readonly id: NavGroupId;
  readonly surface: NavSurface;
  /** The group's title in the sidebar and its breadcrumb crumb. `null` for a shell's first group
   *  (今天 and 对话; the platform shell's 概览), which has no title row above it: in the platform
   *  shell the crumb is the shell's own name, in the workspace console there is none. */
  readonly titleZh: string | null;
  readonly titleEn: string | null;
  readonly items: readonly NavItem[];
}

/** Explorer（第三方）— the read-only graph/decision/provenance UI (kernel `interfaces/explorer-
 *  contract`), an unmodified third-party static bundle served by caddy at `/explorer/` on this
 *  same origin. Opens in a new tab, listed last in 工作; shown on the same rule as 能力 / 管理
 *  (`showGovern`) since every Explorer endpoint requires at least the same role. S6-C / S6-D: the console's own 图谱
 *  page (`WORK_NAV`) is the primary graph entry; this link is rendered only while the bundle is
 *  built (`explorerAvailable !== false`, `lib/explorer-probe.ts`). */
export const EXPLORER_NAV: ExternalNavItem = {
  testId: 'nav-explorer',
  name: 'Explorer',
  icon: 'search',
  href: '/explorer/',
};

/** The pages everyone works in. Console redesign batch 1: these pools only write the items down
 *  (they keep the order the earlier 使用 / 治理 / 平台 groups had); `NAV_GROUPS` below decides which
 *  group — and which shell — each one shows in. The per-person pages are `SETTINGS_NAV` (batch 2). */
export const WORK_NAV: readonly NavItem[] = [
  // Console redesign batch 1b (D7): where the console opens.
  { section: 'today', label: '今天', sub: 'Today', icon: 'home', href: hrefs.today() },
  { section: 'chats', label: '对话', sub: 'Chats', icon: 'chat', href: hrefs.chats() },
  {
    section: 'approvals',
    label: '待我审批',
    sub: 'Approvals',
    icon: 'approvals',
    href: hrefs.approvals(),
    // Only an operator or the owner reads the queue: for every other role the page could only
    // say "not you" (#541 acceptance P2 — a dead end for the read-only auditor first of all).
  },
  // S11 GO6: a goal runs many Tasks, so it sits just above them.
  { section: 'goals', label: '目标', sub: 'Goals', icon: 'flag', href: hrefs.goals() },
  { section: 'tasks', label: '任务', sub: 'Tasks', icon: 'tasks', href: hrefs.tasks() },
  // S6-D: the native 图谱 page (object browser on search / state_at / explain) replaces the
  // third-party Explorer bundle as the console's graph entry.
  { section: 'graph', label: '图谱', sub: 'Graph', icon: 'link', href: hrefs.graph() },
];

/** Console redesign batch 2 (refactor plan §4.3): 设置's five groups, each its own page — what used
 *  to be 我的账户 (S4.1) split over 账户, 外观 and 安全, 我的智能体 (S3.13) whole, and 连接: the
 *  reader's own credential on each system and their own Claude Code / MCP Handle. */
export const SETTINGS_NAV: readonly NavItem[] = [
  { section: 'account', label: '账户', sub: 'Account', icon: 'user', href: hrefs.account() },
  {
    section: 'appearance',
    label: '外观',
    sub: 'Appearance',
    icon: 'eye',
    href: hrefs.appearance(),
  },
  { section: 'agent', label: '我的智能体', sub: 'My Agent', icon: 'bot', href: hrefs.agent() },
  {
    section: 'connections',
    label: '连接',
    sub: 'Connections',
    icon: 'connections',
    href: hrefs.connections(),
  },
  { section: 'security', label: '安全', sub: 'Security', icon: 'shield', href: hrefs.security() },
];

/** The per-workspace pages that were 治理 (S6-A0 §5.9), now split over 审批 / 能力 / 管理. Who sees
 *  them is the Sidebar's rule, unchanged by the regrouping: not a *proven* member (S3.11), shown
 *  while the role is not yet known (the runbook's 「角色与可见性」: the kernel's refusal renders as
 *  an inline state), and only once a workspace is in scope — an apiKey session always has one, a
 *  cookie session needs `selectedWorkspaceId`. A page the known role cannot open is not offered
 *  (`lib/route-access`). */
export const GOVERN_NAV: readonly NavItem[] = [
  {
    section: 'members',
    label: '成员与授权',
    sub: 'Members',
    icon: 'users',
    href: hrefs.members(),
  },
  // Console redesign P2 (docs/console-redesign-plan-2026-09-25.md §4): 访问's per-member grant
  // half merged into this page (`components/systems/SystemsPage.tsx`) — no separate 访问 nav item
  // any more; `#/govern/access` still works (`lib/router.ts`'s `sectionOf`) for old links/bookmarks.
  {
    section: 'systems',
    label: '系统与授权',
    sub: 'Systems & access',
    icon: 'connections',
    href: hrefs.systems(),
  },
  { section: 'catalog', label: '能力目录', sub: 'Catalog', icon: 'inbox', href: hrefs.catalog() },
  // Batch 4b (refactor plan §4.2): the packs this deployment ships and every install of one —
  // distribution, not a definition, so a page of its own (`#/govern/catalog/packs`, unchanged).
  { section: 'packs', label: '能力包', sub: 'Packs', icon: 'box', href: hrefs.catalog('packs') },
  // S10 E3-1a: evaluation suites — what a Worker version is measured against, open to every person
  // (`list_eval_suites`), never to an agent.
  {
    section: 'evaluation',
    label: '评测',
    sub: 'Evaluation',
    icon: 'flask',
    href: hrefs.evaluation(),
  },
  {
    section: 'models',
    label: '模型与配额',
    sub: 'Models & Quotas',
    icon: 'sparkle',
    href: hrefs.models(),
  },
  {
    section: 'audit',
    label: '审计',
    sub: 'Audit',
    icon: 'clock',
    href: hrefs.audit(),
  },
];

/** The platform pages — platform admin only (`platformRole === 'admin'`), independent of
 *  workspace role and selection: an administrator configures workspaces they are not a member of.
 *  Console redesign batch 1 (D1): they open a shell of their own, grouped in `NAV_GROUPS`. */
export const PLATFORM_NAV: readonly NavItem[] = [
  {
    section: 'platformOverview',
    label: '概览',
    sub: 'Overview',
    icon: 'info',
    href: hrefs.platformOverview(),
  },
  {
    section: 'platformWorkspaces',
    label: '工作区',
    sub: 'Workspaces',
    icon: 'grid',
    href: hrefs.platformWorkspaces(),
  },
  {
    section: 'platformUsers',
    label: '用户',
    sub: 'Users',
    icon: 'badge',
    href: hrefs.platformUsers(),
  },
  {
    section: 'platformIntegrations',
    label: '集成',
    sub: 'Integrations',
    icon: 'send',
    href: hrefs.platformIntegrations(),
  },
  // S11 AA4c-3 (the AA4 plan F3): the reader's own 管理员智能体 — where it may start (each trial
  // workspace they are in, and why not), the workspaces it may propose to, its session and 停止.
  {
    section: 'platformAdminAgent',
    label: '管理员智能体',
    sub: 'Admin agent',
    icon: 'admin-bot',
    href: hrefs.platformAdminAgent(),
  },
  // S11 AA4b (the AA4 plan F7): admin proposals — their platform segment reviewed, applied, rejected
  // and rolled back here; each workspace segment shows its status and its owner's reason only.
  {
    section: 'platformAdminProposals',
    label: '管理员提案',
    sub: 'Admin proposals',
    icon: 'edit',
    href: hrefs.platformAdminProposals(),
  },
  // P-B2b (design §6.4): modules — versioned domain packs, install counts, default modules.
  {
    section: 'platformModules',
    label: '模块',
    sub: 'Modules',
    icon: 'box',
    href: hrefs.platformModules(),
  },
  // S6-B (design §6.2): providers are platform-level; the page talks to llm-proxy's admin API.
  {
    section: 'platformModels',
    label: '模型与供应商',
    sub: 'Models & providers',
    icon: 'refresh',
    href: hrefs.platformModels(),
  },
  {
    section: 'platformSettings',
    label: '平台设置',
    sub: 'Platform settings',
    icon: 'settings',
    href: hrefs.platformSettings(),
  },
  // S7-E (design §6.5 / §6.7, P-C): 运行层 / 运行状态 — which pi/image/extension version is
  // running and whether every service is healthy.
  {
    section: 'platformRuntime',
    label: '运行层',
    sub: 'Runtime',
    icon: 'cpu',
    href: hrefs.platformRuntime(),
  },
  {
    section: 'platformStatus',
    label: '运行状态',
    sub: 'Status',
    icon: 'shield',
    href: hrefs.platformStatus(),
  },
  {
    section: 'platformAudit',
    label: '平台审计',
    sub: 'Platform audit',
    icon: 'copy',
    href: hrefs.platformAudit(),
  },
  // S8 W4-C (journey ⑤ 清理验收残留): a cross-category view of what a run of acceptance/testing
  // left behind — workspaces, draft definitions, exited entry containers — so an admin does not
  // have to know to look on three separate pages.
  {
    section: 'platformResidue',
    label: '验收残留',
    sub: 'Acceptance residue',
    icon: 'alert',
    href: hrefs.platformResidue(),
  },
];

/** Every nav item, by section — the three pools above are only where the items are written down;
 *  the groups below decide where each one shows. */
const ITEM_BY_SECTION: ReadonlyMap<NavSection, NavItem> = new Map(
  [...WORK_NAV, ...GOVERN_NAV, ...PLATFORM_NAV, ...SETTINGS_NAV].map((item) => [
    item.section,
    item,
  ]),
);

/** The nav item a section is, if it has one — where a section's own page starts. */
export function navItemOf(section: NavSection): NavItem | undefined {
  return ITEM_BY_SECTION.get(section);
}

function items(...sections: readonly NavSection[]): readonly NavItem[] {
  return sections.map((section) => {
    const item = ITEM_BY_SECTION.get(section);
    if (item === undefined) throw new Error(`lib/nav: no nav item for section ${section}`);
    return item;
  });
}

/** lib/nav: the single place that names every nav group and page (S8 W1-A1, docs/development-
 *  tasks.md §5e "W1 拆分" — "面包屑与分组命名 S12"). `components/shell/Sidebar` renders these
 *  groups; `breadcrumbFor` below is every kit `PageHeader`'s breadcrumb source — the same
 *  `NavItem.label` the Sidebar shows for that section, so a page's breadcrumb can never drift from
 *  the Sidebar's own wording.
 *
 *  Console redesign batch 1 (docs/console/refactor-plan-2026-11-28.md §4.2 and §4.4): the workspace
 *  console groups pages by what a person is doing — 工作, 审批, 能力, 管理 — and the platform pages
 *  live in their own shell (decision D1) under five titled groups after 概览. Batch 2: 我的智能体
 *  and 我的账户 left the sidebar for 设置, a third shell (§4.3), opened from the user menu. Every
 *  address still works; only where an item shows moved. */
export const NAV_GROUPS: readonly NavGroup[] = [
  {
    // Batch 1b (D7): 今天 and 对话 head the console with no title row — where a person starts.
    id: 'home',
    surface: 'workspace',
    titleZh: null,
    titleEn: null,
    items: items('today', 'chats'),
  },
  {
    id: 'work',
    surface: 'workspace',
    titleZh: '工作',
    titleEn: 'Work',
    items: items('goals', 'tasks', 'graph'),
  },
  {
    id: 'approve',
    surface: 'workspace',
    titleZh: '审批',
    titleEn: 'Review',
    items: items('approvals'),
  },
  {
    id: 'capability',
    surface: 'workspace',
    titleZh: '能力',
    titleEn: 'Capabilities',
    items: items('catalog', 'packs', 'evaluation'),
  },
  {
    id: 'manage',
    surface: 'workspace',
    titleZh: '管理',
    titleEn: 'Manage',
    items: items('members', 'systems', 'models', 'audit'),
  },
  {
    id: 'platformHome',
    surface: 'platform',
    titleZh: null,
    titleEn: null,
    items: items('platformOverview'),
  },
  {
    id: 'tenants',
    surface: 'platform',
    titleZh: '租户',
    titleEn: 'Tenants',
    items: items('platformWorkspaces', 'platformUsers'),
  },
  {
    id: 'connect',
    surface: 'platform',
    titleZh: '接入与模型',
    titleEn: 'Connections & models',
    items: items('platformIntegrations', 'platformModels', 'platformModules'),
  },
  {
    id: 'adminAgent',
    surface: 'platform',
    titleZh: '管理员智能体',
    titleEn: 'Admin agent',
    items: items('platformAdminAgent', 'platformAdminProposals'),
  },
  {
    id: 'operate',
    surface: 'platform',
    titleZh: '运行与维护',
    titleEn: 'Operations',
    items: items('platformStatus', 'platformRuntime', 'platformResidue'),
  },
  {
    id: 'platformGovern',
    surface: 'platform',
    titleZh: '设置与审计',
    titleEn: 'Settings & audit',
    items: items('platformSettings', 'platformAudit'),
  },
  {
    // Batch 2: 设置 is a shell of its own, like the platform's — its groups, no title row.
    id: 'settings',
    surface: 'settings',
    titleZh: null,
    titleEn: null,
    items: items('account', 'appearance', 'agent', 'connections', 'security'),
  },
];

/** The platform shell's own name: its header, and the breadcrumb crumb of a group without a title. */
export const PLATFORM_SHELL_TITLE = { zh: '平台管理', en: 'Platform admin' } as const;

/** 设置's own name (batch 2): its header, and the breadcrumb crumb above each group's page. */
export const SETTINGS_SHELL_TITLE = { zh: '设置', en: 'Settings' } as const;

/** Which shell a section is shown in: a platform page opens the platform shell, everything else the
 *  workspace console. A section with no nav entry (a drawer over another page) is a workspace one. */
export function surfaceOf(section: NavSection): NavSurface {
  for (const group of NAV_GROUPS) {
    if (group.items.some((item) => item.section === section)) return group.surface;
  }
  return 'workspace';
}

/** Every kit `PageHeader`'s breadcrumb: `[{group}, {page}]`, read from `NAV_GROUPS` above. The
 *  group crumb has no `href` — no group has a landing page of its own to link to — and renders as
 *  plain text (`kit/page-header.tsx`'s own rule: no `href` = plain text). A group without a title
 *  (the platform shell's 概览) uses the shell's name. One language per crumb, the reader's (`t`):
 *  the group's title and the item's `label`/`sub`, the same pair the Sidebar's own
 *  `t(item.label, item.sub)` shows, so a breadcrumb and the narrow top bar's page title
 *  (`AppShell`, its last crumb) never drift from the nav's wording in either language (legacy
 *  611 / 572). Never the "中文 English" pairing (audit S4). `t` is required so a new caller cannot
 *  forget the language. Returns `[]` for a section with no nav entry (routes that are drawers over
 *  another page's own route — `router.ts`'s `sectionOf` already collapses those). */
export function breadcrumbFor(section: NavSection, t: Translate): readonly BreadcrumbItem[] {
  for (const group of NAV_GROUPS) {
    const item = group.items.find((candidate) => candidate.section === section);
    if (item !== undefined) {
      const page = { label: t(item.label, item.sub) };
      if (group.titleZh !== null && group.titleEn !== null) {
        return [{ label: t(group.titleZh, group.titleEn) }, page];
      }
      if (group.surface === 'platform') {
        return [{ label: t(PLATFORM_SHELL_TITLE.zh, PLATFORM_SHELL_TITLE.en) }, page];
      }
      return group.surface === 'settings'
        ? [{ label: t(SETTINGS_SHELL_TITLE.zh, SETTINGS_SHELL_TITLE.en) }, page]
        : [page];
    }
  }
  return [];
}
