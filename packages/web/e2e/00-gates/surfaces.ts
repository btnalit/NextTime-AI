import { type Locator, type Page, expect } from '@playwright/test';
import { reachLoginForm } from '../auth-helpers.js';
import {
  OWNER_LOGIN,
  OWNER_PASSWORD,
  loginAsAdmin,
  loginAsOwner,
  loginAsOwnerWithPassword,
} from '../lib/auth.js';
import { settleForCapture } from '../lib/determinism.js';
import { test } from '../lib/test.js';
import { orderTiedPlatformChanges, standInAudit } from './stand-ins.js';

/**
 * e2e/00-gates/surfaces.ts: the enumerated set of console routes S8 W1-B's three CI gates
 * (screenshot/axe/copy-guard, `docs/development-tasks.md` §5e F5) all iterate over — one registry
 * shared by `screenshot.spec.ts` and `content.spec.ts` rather than two independent route lists
 * drifting apart. Enumerated from `lib/router.ts`'s `Route` union plus `lib/nav.ts`'s nav groups
 * (the workspace console's and the platform shell's) — every `Route.kind` that is reachable from the
 * signed-in shell on the fake stack is here once, except:
 * - `login`: not a `Route.kind` reachable *from* the shell (App.tsx redirects a stray `#/login`
 *   away once signed in) — handled as its own pre-auth surface below instead.
 * - `chat`/detail and the pending-approval detail: these need a concrete entity id, so they are
 *   `STATES` (see below) rather than a static `Surface` — a fresh chat/the seeded pending
 *   ActionRequest, created or located at test time.
 *
 * Widths: the three §5e F5 breakpoints (1440 desktop / 1280 laptop / 768 narrow — the point
 * Sidebar's own comment says it collapses to a top bar, `styles/shell.css`). Height fixed at 900:
 * `toHaveScreenshot`'s default `fullPage: false` then captures exactly this frame regardless of
 * how long a list page's content is below the fold — see determinism.ts's own doc comment for why
 * that matters here.
 */

export const WIDTHS = [1440, 1280, 768] as const;
export type Width = (typeof WIDTHS)[number];
export const VIEWPORT_HEIGHT = 900;

/** `ownerPassword`: the same owner as `owner`, signed in with a password instead of the API key. */
export type Role = 'none' | 'owner' | 'ownerPassword' | 'admin';

export interface Surface {
  /** Stable id — used as the screenshot/baseline key ("page × width at a glance"). kebab-case,
   *  matches the route's own nav section name where one exists. */
  readonly id: string;
  readonly labelZh: string;
  /** `null` for the pre-auth login surface (no hash route to visit — a bare `/` with no session
   *  already lands there). */
  readonly hash: string | null;
  readonly role: Role;
  /** Resolves once the page has actually rendered its data (not just its shell) — a heading text
   *  (every page's `<h1>` comes from `components/ui/PageHeader.tsx`'s `title` prop, read directly
   *  from each page component's own source — see the per-surface comments below for which) or an
   *  existing `data-testid` an already-shipped spec already relies on. */
  readonly ready: (page: Page) => Locator;
  /** Parts of this surface that differ from run to run on the CI stack's own data and are
   *  masked in its screenshot, on top of the base `MASK_SELECTORS`. */
  readonly masks?: readonly string[];
  /** Reads answered for its screenshot only (`stand-ins.ts`), where the stack's own data puts
   *  other rows on the first screen every run; `content.spec.ts` checks the real ones. */
  readonly standIns?: (page: Page) => Promise<void>;
}

function heading(page: Page, name: string): Locator {
  return page.getByRole('heading', { name, exact: true });
}

export const SURFACES: readonly Surface[] = [
  // --- pre-auth --------------------------------------------------------------------------------
  {
    id: 'login',
    labelZh: '登录',
    hash: null,
    role: 'none',
    // Special-cased in `goToSurface` below (needs `reachLoginForm`'s own retry-poll, not a plain
    // `toBeVisible`) — this locator is never actually awaited for the login surface.
    ready: (page) => page.getByTestId('login-submit'),
  },

  // --- the workspace console (今天 · 对话, 工作 / 审批 / 我的, lib/nav.ts) ----------------------------
  {
    // Batch 1b (D7): where the console opens. Ready once every section has read: no loading
    // silhouette or readiness line left, and the seeded approvals listed under 等你决定.
    id: 'today',
    labelZh: '今天',
    hash: '#/work/today',
    role: 'owner',
    ready: (page) =>
      page.locator(
        '[data-testid="today-page"]:not(:has([data-state="loading"], [data-testid="execution-readiness-loading"])) [data-testid="today-decision-list"]',
      ),
  },
  {
    id: 'chats',
    labelZh: '对话',
    hash: '#/work/chats',
    role: 'owner',
    ready: (page) => heading(page, '对话'), // ChatListPage.tsx PageHeader title
  },
  {
    id: 'approvals',
    labelZh: '审批中心',
    hash: '#/work/approvals',
    role: 'owner',
    ready: (page) => heading(page, '审批中心'), // ApprovalQueuePage.tsx
  },
  // S11 GO6: 目标 — empty in CI until a goal can be proposed (GO5c).
  {
    id: 'goals',
    labelZh: '目标',
    hash: '#/work/goals',
    role: 'owner',
    ready: (page) => page.getByTestId('goals-empty').or(page.getByTestId('goals-list')), // goals/GoalsPage.tsx
  },
  {
    id: 'tasks',
    labelZh: '任务与定时',
    hash: '#/work/tasks',
    role: 'owner',
    ready: (page) => heading(page, '任务与定时'), // TasksPage.tsx
  },
  // S11 TR2b: 任务 → 定时任务 — empty on the shared CI workspace (journey ⑲ makes its scheduled task
  // in a fresh workspace of its own).
  {
    id: 'triggers',
    labelZh: '任务与定时 · 定时任务',
    hash: '#/work/triggers',
    role: 'owner',
    ready: (page) => page.getByTestId('triggers-empty').or(page.getByTestId('triggers-list')), // triggers/TriggersPage.tsx
  },
  // C-036: 通知 — opened from the bell's 查看全部通知, not the nav. The seeded pending ActionRequests'
  // notifications, all unread here (notifications.spec.ts marks them read after 00-gates/).
  {
    id: 'notifications',
    labelZh: '通知',
    hash: '#/work/notifications',
    role: 'owner',
    ready: (page) =>
      page.getByTestId('notifications-page-list').or(page.getByTestId('notifications-page-empty')), // notifications/NotificationsPage.tsx
  },
  {
    id: 'graph',
    labelZh: '图谱',
    hash: '#/work/graph',
    role: 'owner',
    ready: (page) => heading(page, '图谱'), // graph/GraphPage.tsx
  },
  // 收尾波次 C5 (coverage gap G1): the 「类型 Types」 drawer, deep-linked open via `?types=1`
  // (`lib/graph-route.ts`) rather than a separate route — `graph/OntologyTypesDrawer.tsx`.
  {
    id: 'graph-types',
    labelZh: '图谱 · 类型',
    hash: '#/work/graph?types=1',
    role: 'owner',
    ready: (page) => page.getByTestId('graph-types-drawer'),
  },

  // --- 设置 (console redesign batch 2, lib/nav.ts SETTINGS_NAV) -------------------------------
  {
    id: 'account',
    labelZh: '账户',
    hash: '#/settings/account',
    role: 'owner',
    // The gates sign in with an API key, so 账户 shows the claim form (a login and password for
    // the key's identity), not the profile — settings/SettingsAccountPage.tsx.
    ready: (page) => page.getByTestId('settings-claim'),
  },
  {
    id: 'appearance',
    labelZh: '外观',
    hash: '#/settings/appearance',
    role: 'owner',
    ready: (page) => page.getByTestId('settings-appearance'), // settings/SettingsAppearancePage.tsx
  },
  {
    id: 'agent',
    labelZh: '我的智能体',
    hash: '#/settings/agent',
    role: 'owner',
    ready: (page) => page.getByTestId('agent-profile-effective'), // AgentProfilePage.tsx
  },
  {
    id: 'connections',
    labelZh: '连接',
    hash: '#/settings/connections',
    role: 'owner',
    // settings/SettingsConnectionsPage.tsx — the owner's two sections, once the systems are read.
    ready: (page) => page.getByTestId('settings-claude-code'),
  },
  {
    id: 'security',
    labelZh: '安全',
    hash: '#/settings/security',
    role: 'owner',
    ready: (page) => page.getByTestId('settings-this-browser'), // settings/SettingsSecurityPage.tsx
    // The Handles other specs issued for this owner come and go with the run.
    masks: ['[data-testid="settings-handles"] .settings-section-body'],
  },
  // Legacy 1022 (#1665): the same two pages for a password session — 账户's profile and 我的工作区,
  // 安全's 登录 section (password, binding an API key) — which an API key session never shows.
  {
    id: 'account-password',
    labelZh: '账户（密码登录）',
    hash: '#/settings/account',
    role: 'ownerPassword',
    ready: (page) => page.getByTestId('account-memberships'),
    // The CI owner's login carries its principal's id (new each run): the page line under the
    // title and the 登录名 row.
    masks: ['.settings-page h1 + p', '[data-testid="settings-profile"] .settings-row-value.mono'],
  },
  {
    id: 'security-password',
    labelZh: '安全（密码登录）',
    hash: '#/settings/security',
    role: 'ownerPassword',
    ready: (page) => page.getByTestId('settings-sign-in'),
    masks: ['[data-testid="settings-handles"] .settings-section-body'],
  },

  // --- the workspace console (能力 / 管理, lib/nav.ts) ----------------------------------------
  {
    id: 'members',
    labelZh: '成员',
    hash: '#/govern/members',
    role: 'owner',
    ready: (page) => page.getByTestId('members-list'), // MembersPage.tsx
  },
  // Console redesign P2: 访问 merged into 系统与授权 (`components/systems/SystemsPage.tsx`) —
  // `#/govern/access` renders the identical page, so it is no longer a separate gate surface
  // (dropped rather than kept as a second copy of the same screenshot/axe/copy assertions).
  {
    id: 'systems',
    labelZh: '系统与授权',
    hash: '#/govern/systems',
    role: 'owner',
    ready: (page) => heading(page, '系统与授权'), // components/systems/SystemsPage.tsx
  },
  // Console batch 5: 系统与授权 split into page tabs (已接入 · 可启用 · 连接申请); the default tab
  // is the `systems` surface above, the other two are addressable with `?tab=`.
  {
    id: 'systems-available',
    labelZh: '系统与授权 · 可启用',
    hash: '#/govern/systems?tab=available',
    role: 'owner',
    // components/AvailableGateInstancesSection.tsx — the table, or one of its empty states.
    ready: (page) =>
      page
        .getByTestId('available-gates-table')
        .or(page.getByTestId('available-gates-empty'))
        .first(),
  },
  {
    id: 'systems-requests',
    labelZh: '系统与授权 · 连接申请',
    hash: '#/govern/systems?tab=requests',
    role: 'owner',
    ready: (page) => page.getByTestId('requests-list').or(page.getByTestId('requests-empty')),
  },
  // CatalogPage.tsx renders the same "能力目录 Catalog" heading for its four tabs — only the tab
  // body under it changes (Tabs component, `#/govern/catalog/<tab>`).
  {
    id: 'catalog-operations',
    labelZh: '能力目录 · 动作',
    hash: '#/govern/catalog/operations',
    role: 'owner',
    ready: (page) => heading(page, '能力目录'),
  },
  {
    id: 'catalog-skills',
    labelZh: '能力目录 · Skill',
    hash: '#/govern/catalog/skills',
    role: 'owner',
    ready: (page) => heading(page, '能力目录'),
  },
  {
    id: 'catalog-procedures',
    labelZh: '能力目录 · 流程',
    hash: '#/govern/catalog/procedures',
    role: 'owner',
    ready: (page) => heading(page, '能力目录'),
  },
  {
    id: 'catalog-workers',
    labelZh: '能力目录 · Worker',
    hash: '#/govern/catalog/workers',
    role: 'owner',
    ready: (page) => heading(page, '能力目录'),
    // The entry agent's detail opens by itself here (console redesign batch 8a). How many lines its
    // prompt has and what it may do change with the platform's entry template, not with the page.
    masks: [
      '[data-testid="worker-detail-prompt"] > summary',
      '[data-testid="worker-detail"] dt:has(+ dd [data-testid="worker-detail-capabilities"])',
      '[data-testid="worker-detail-capabilities"]',
    ],
  },
  // Console redesign batch 4b (refactor plan §4.2): 能力包 is its own page — its tabs have their
  // `#/govern/catalog/<tab>` addresses (`routes.tsx`) — and the admin proposals are 审批中心's.
  {
    // Batch 14b: what this workspace has; the nav item opens it.
    id: 'packs-installed',
    labelZh: '能力包 · 已安装',
    hash: '#/govern/catalog/installed',
    role: 'owner',
    ready: (page) => heading(page, '能力包'),
  },
  {
    // S11 P1-C: the capability packs (it replaced the 模块 tab, `catalog-modules`).
    id: 'packs',
    labelZh: '能力包 · 可安装',
    hash: '#/govern/catalog/packs',
    role: 'owner',
    ready: (page) => heading(page, '能力包'), // catalog/PacksPage.tsx
  },
  {
    // S11 P1-B: the install records (the workspace's default packs, installed by the platform).
    id: 'packs-changes',
    labelZh: '能力包 · 安装记录',
    hash: '#/govern/catalog/changes',
    role: 'owner',
    ready: (page) => heading(page, '能力包'),
  },
  {
    // S11 AA4a: the admin proposals addressed to this workspace (owners only; none in CI, so the
    // empty state).
    id: 'approvals-proposals',
    labelZh: '审批中心 · 管理员提案',
    hash: '#/work/approvals?tab=proposals',
    role: 'owner',
    ready: (page) => page.getByTestId('catalog-proposals-empty'),
  },
  {
    // S10 E3-1a: 评测 — the evaluation suites (none in CI: nothing seeds one).
    id: 'evaluation',
    labelZh: '评测',
    hash: '#/govern/evaluation',
    role: 'owner',
    ready: (page) => page.getByTestId('eval-suites-empty').or(page.getByTestId('eval-suites-list')), // evaluation/EvaluationPage.tsx
  },
  {
    id: 'models',
    labelZh: '模型与配额',
    hash: '#/govern/models',
    role: 'owner',
    ready: (page) => page.getByTestId('model-scope'), // models/ModelsTab.tsx
  },
  {
    id: 'models-quotas',
    labelZh: '模型与配额 · 配额',
    hash: '#/govern/models?tab=quotas',
    role: 'owner',
    ready: (page) => page.getByTestId('quota-eval-used'), // governance/QuotasTab.tsx, its last read
  },
  {
    // No rule in the CI workspace: `state: approval rules` has them.
    id: 'models-policies',
    labelZh: '模型与配额 · 审批策略',
    hash: '#/govern/models?tab=policies',
    role: 'owner',
    ready: (page) => page.getByTestId('policies-empty').or(page.getByTestId('policies-table')),
  },
  {
    id: 'models-agent',
    labelZh: '模型与配额 · 智能体策略',
    hash: '#/govern/models?tab=agent',
    role: 'owner',
    ready: (page) => page.getByTestId('agent-policy-form'), // AgentPolicyForm.tsx
  },
  {
    id: 'audit',
    labelZh: '审计',
    hash: '#/govern/audit',
    role: 'owner',
    // AuditPage.tsx: its records, or on a stack nobody has changed anything on, that there are none
    // (the content gate reads the real log; the screenshot gate always has rows, `standIns`).
    ready: (page) => page.getByTestId('audit-row').or(page.getByTestId('audit-empty')).first(),
    standIns: standInAudit,
  },

  // --- the platform shell (admin only, lib/nav.ts) --------------------------------------------
  {
    id: 'platform-overview',
    labelZh: '平台 · 概览',
    hash: '#/platform/overview',
    role: 'admin',
    // PlatformOverviewPage.tsx. Legacy 909: the service strip counts what the page's own
    // `platform_status` read (the healthz probe) found, which lands after the heading — waiting for
    // it keeps all three widths on the loaded page rather than whichever the probe beat.
    ready: (page) => page.getByTestId('platform-health-strip'),
    standIns: orderTiedPlatformChanges,
  },
  {
    id: 'platform-workspaces',
    labelZh: '平台 · 工作区',
    hash: '#/platform/workspaces',
    role: 'admin',
    ready: (page) => page.getByTestId('platform-workspaces-page'),
  },
  {
    id: 'platform-users',
    labelZh: '平台 · 用户',
    hash: '#/platform/users',
    role: 'admin',
    ready: (page) => heading(page, '用户'), // PlatformUsersPage.tsx
  },
  {
    id: 'platform-integrations',
    labelZh: '平台 · 集成',
    hash: '#/platform/integrations',
    role: 'admin',
    ready: (page) => page.getByTestId('platform-integrations-page'),
  },
  {
    // S11 AA4c-3: the admin's own admin agent — no trial workspace on a fresh stack (the empty
    // state), or the trial workspaces another spec on the same stack created.
    id: 'platform-admin-agent',
    labelZh: '平台 · 管理员智能体',
    hash: '#/platform/admin-agent',
    role: 'admin',
    ready: (page) =>
      page
        .getByTestId('admin-agent-no-trial-workspace')
        .or(page.getByTestId('admin-agent-workspace').first()),
  },
  {
    // S11 AA4b: the admin proposals the platform has (none in CI, so the empty state), and the
    // platform change records applying their platform parts left (none either).
    id: 'platform-admin-proposals',
    labelZh: '平台 · 管理员提案',
    hash: '#/platform/admin-proposals',
    role: 'admin',
    ready: (page) => page.getByTestId('platform-admin-proposals-empty'),
  },
  {
    id: 'platform-change-records',
    labelZh: '平台 · 管理员提案 · 平台变更记录',
    hash: '#/platform/admin-proposals/records',
    role: 'admin',
    ready: (page) => page.getByTestId('platform-change-records-empty'),
  },
  {
    id: 'platform-modules',
    labelZh: '平台 · 模块',
    hash: '#/platform/modules',
    role: 'admin',
    ready: (page) => page.getByTestId('platform-modules-page'),
  },
  {
    id: 'platform-models',
    labelZh: '平台 · 模型与供应商',
    hash: '#/platform/models',
    role: 'admin',
    ready: (page) => page.getByTestId('platform-models-page'),
  },
  {
    id: 'platform-settings',
    labelZh: '平台 · 平台设置',
    hash: '#/platform/settings',
    role: 'admin',
    ready: (page) => heading(page, '平台设置'), // PlatformSettingsPage.tsx
  },
  {
    id: 'platform-runtime',
    labelZh: '平台 · 运行层',
    hash: '#/platform/runtime',
    role: 'admin',
    ready: (page) => page.getByTestId('platform-runtime-page'),
  },
  {
    id: 'platform-status',
    labelZh: '平台 · 运行状态',
    hash: '#/platform/status',
    role: 'admin',
    ready: (page) => page.getByTestId('platform-status-page'),
  },
  {
    id: 'platform-audit',
    labelZh: '平台 · 平台审计',
    hash: '#/platform/audit',
    role: 'admin',
    ready: (page) => heading(page, '平台审计'), // PlatformAuditPage.tsx
    // Legacy 669: with the reads left out by the kernel, the first screen is the stack's own
    // writes — ids minted for this run (a model management token's), and rows written in one
    // transaction, whose order ties on a random id. Their text is masked; the rows' layout
    // is still compared.
    masks: [
      '[data-testid="platform-audit-row"] .data-row-title',
      '[data-testid="platform-audit-row"] .data-row-meta',
    ],
  },
  {
    id: 'platform-residue',
    labelZh: '平台 · 验收残留',
    hash: '#/platform/residue',
    role: 'admin',
    // PlatformResiduePage.tsx loads three independent sources, each with its own `*-loading`
    // Notice — ready only once none of them is still loading.
    ready: (page) =>
      page
        .getByTestId('platform-residue-page')
        .filter({ hasNot: page.locator('[data-testid$="-loading"]') }),
  },
];

/** Signs in for `surface.role` and navigates to it, waiting for its ready signal — the one place
 *  every gate test's "get to this surface" step lives. Does not itself freeze the clock/settle
 *  motion (screenshot.spec.ts and content.spec.ts want that at slightly different points relative
 *  to login), so callers call `freezeClock` before this and `settleForCapture` after — the default
 *  export below (`visitSurface`) does both, for callers (`content.spec.ts`) that don't need the
 *  gap.
 */
export async function goToSurface(page: Page, surface: Surface): Promise<void> {
  if (surface.role === 'none') {
    // The login surface itself: a bare, unauthenticated `/` — `reachLoginForm` polls for the form
    // rather than a single `toBeVisible` (see its own doc comment in auth-helpers.ts).
    await page.goto('/');
    const state = await reachLoginForm(page);
    if (state !== 'login') {
      throw new Error(
        'expected the login surface to reach the login form, not an already-signed-in shell',
      );
    }
    return;
  }
  if (surface.role === 'admin') {
    await loginAsAdmin(page);
  } else if (surface.role === 'ownerPassword') {
    test.skip(
      !OWNER_LOGIN || !OWNER_PASSWORD,
      'set WEB_E2E_OWNER_LOGIN and WEB_E2E_OWNER_PASSWORD for the password-session surfaces',
    );
    await loginAsOwnerWithPassword(page);
  } else {
    await loginAsOwner(page);
  }
  if (surface.hash !== null) {
    await page.goto(`/${surface.hash}`);
  }
  await expect(surface.ready(page)).toBeVisible({ timeout: 20_000 });
  // Skeleton lists (`components/ui/Skeleton.tsx` `SkeletonRows`, `.skeleton-rows`) render before
  // real data arrives — every list page uses the same component, so waiting for it to be gone is a
  // generic "the data actually loaded" signal on top of the surface-specific heading above.
  await expect(page.locator('.skeleton-rows')).toHaveCount(0, { timeout: 15_000 });
}

/** Login + navigate + wait ready + settle fonts/motion — content.spec.ts's one-call entry point
 *  (it never needs the clock frozen before login the way a screenshot does, since it never
 *  captures pixels). */
export async function visitSurface(page: Page, surface: Surface): Promise<void> {
  await goToSurface(page, surface);
  await settleForCapture(page);
}
