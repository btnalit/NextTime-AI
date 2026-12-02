import { type Locator, type Page, expect } from '@playwright/test';

/**
 * e2e/lib/nav.ts — the one place a spec reaches the console's navigation (docs/console/
 * refactor-plan-2026-11-28.md §5.3, batch 0). The console redesign moves nav items between groups
 * and shells (batch 1); every spec that goes somewhere through the navigation does it through
 * `clickNav` / `navLink` here, so that change edits this file rather than ~50 call sites.
 *
 * Batch 1 (decision D1): the platform pages live in their own shell. `clickNav` switches shells
 * first when the label is on the other side — the user menu's 「平台管理」 into the platform shell,
 * the nav's 「返回工作区」 out of it — so a spec still names only the page it wants. Sign-out is in
 * the user menu too (`signOut`).
 *
 * A nav item is found the way a person finds it: by its visible label inside the navigation
 * landmark (`components/shell/Sidebar.tsx`'s `<nav aria-label="Sections">`, the same element in
 * the sidebar and, at ≤960px, in the drawer `nav-open` opens) — `scripts/guards/e2e-locators.mjs`
 * rule L1. The label is the e2e locale's (zh) `lib/nav.ts` label. An item with a count badge reads
 * 「待我审批 3 pending approvals」 to assistive technology, so the name is matched from its start,
 * up to a space or its end — 「审计」 does not match 「平台审计」.
 *
 * At the (960px, 1100px] icon-rail width the label is `display: none` and a link's name falls back
 * to its `title`, which Chromium did not do reliably (first baseline run of `journeys/helpers.ts`).
 * No spec runs at that width today; one that has to should pick a width outside it.
 */
export const NAV_LABELS = [
  '对话',
  '待我审批',
  '目标',
  '任务',
  '图谱',
  '我的智能体',
  '我的账户',
  '成员与授权',
  '系统与授权',
  '能力目录',
  '评测',
  '模型与配额',
  '审计',
  '概览',
  '工作区',
  '用户',
  '集成',
  '管理员智能体',
  '管理员提案',
  '模块',
  '模型与供应商',
  '平台设置',
  '运行层',
  '运行状态',
  '平台审计',
  '验收残留',
] as const;

export type NavLabel = (typeof NAV_LABELS)[number];

/** The accessible name of the nav item labelled `label`: the label, then a space or the end. */
function navName(label: NavLabel): RegExp {
  return new RegExp(`^${label}(?:\\s|$)`);
}

/** The labels that open in the platform shell (`lib/nav.ts`'s platform groups). */
const PLATFORM_LABELS: ReadonlySet<NavLabel> = new Set<NavLabel>([
  '概览',
  '工作区',
  '用户',
  '集成',
  '管理员智能体',
  '管理员提案',
  '模块',
  '模型与供应商',
  '平台设置',
  '运行层',
  '运行状态',
  '平台审计',
  '验收残留',
]);

/** The ≤960px layout, where the navigation and the user menu sit in the drawer `MobileTopBar`'s
 *  menu button opens. Every spec sets its width before it navigates, so this never races a resize. */
function isNarrow(page: Page): boolean {
  const viewport = page.viewportSize();
  return viewport !== null && viewport.width <= 960;
}

/** Opens the navigation drawer (≤960px) and waits for it. */
export async function openNavDrawer(page: Page): Promise<void> {
  await page.getByRole('button', { name: '打开导航菜单' }).click();
  await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
}

/** The user menu's button — in both shells, so it is the sign that a signed-in console has
 *  rendered, whichever shell the session landed in (a platform admin with a workspace membership
 *  lands in the workspace console, one with none in the platform shell). Wide layouts only: at
 *  ≤960px it is inside the drawer. */
export function userMenuButton(page: Page): Locator {
  return page.getByRole('button', { name: /^(账户菜单|Account menu)/ });
}

/** Opens the user menu — the footer's identity row, named 「账户菜单：<name>」. At ≤960px it is in
 *  the drawer, which must be open. */
export async function openUserMenu(page: Page): Promise<void> {
  await userMenuButton(page).click();
  await expect(page.getByRole('menu')).toBeVisible();
}

/** Signs out — 「登出」, or 「清除密钥」 for an API-key session — from the user menu, opening the
 *  drawer first at ≤960px. */
export async function signOut(page: Page): Promise<void> {
  if (isNarrow(page)) await openNavDrawer(page);
  await openUserMenu(page);
  await page.getByRole('menuitem', { name: /^(登出|清除密钥|Sign out|Forget key)$/ }).click();
}

/** Moves to the shell that holds `label` when the current page is in the other one: into the
 *  platform shell through the user menu, back through the nav's 「返回工作区」. At ≤960px the drawer
 *  must be open; it closes on the move, so it is opened again for the caller's click. */
export async function ensureShellFor(page: Page, label: NavLabel): Promise<void> {
  const onPlatform = new URL(page.url()).hash.startsWith('#/platform/');
  const wantPlatform = PLATFORM_LABELS.has(label);
  if (onPlatform === wantPlatform) return;
  if (wantPlatform) {
    await openUserMenu(page);
    await page.getByRole('menuitem', { name: '平台管理' }).click();
    await expect(page).toHaveURL(/#\/platform\//);
  } else {
    await page
      .getByRole('navigation', { name: 'Sections' })
      .getByRole('link', { name: '返回工作区' })
      .click();
    await expect(page).not.toHaveURL(/#\/platform\//);
  }
  if (isNarrow(page)) {
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await openNavDrawer(page);
  }
}

/** The nav item labelled `label` — for asserting it is (or is not) there. */
export function navLink(page: Page, label: NavLabel): Locator {
  return page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('link', { name: navName(label) });
}

/** Goes to the page behind the nav item labelled `label`, switching shells first when it is on
 *  the other side. At ≤960px the drawer must be open first (`journeys/helpers.ts`'s `goToByLabel`
 *  does that, and waits for the page's heading). */
export async function clickNav(page: Page, label: NavLabel): Promise<void> {
  await ensureShellFor(page, label);
  await page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('link', { name: navName(label) })
    .click();
}
