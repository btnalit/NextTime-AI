import type { Locator, Page } from '@playwright/test';

/**
 * e2e/lib/nav.ts — the one place a spec reaches the console's navigation (docs/console/
 * refactor-plan-2026-11-28.md §5.3, batch 0). The console redesign moves nav items between groups
 * and shells (batch 1); every spec that goes somewhere through the navigation does it through
 * `clickNav` / `navLink` here, so that change edits this file rather than ~50 call sites.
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

/** The nav item labelled `label` — for asserting it is (or is not) there. */
export function navLink(page: Page, label: NavLabel): Locator {
  return page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('link', { name: navName(label) });
}

/** Goes to the page behind the nav item labelled `label`. At ≤960px the drawer must be open
 *  first (`journeys/helpers.ts`'s `goToByLabel` does that, and waits for the page's heading). */
export async function clickNav(page: Page, label: NavLabel): Promise<void> {
  await page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('link', { name: navName(label) })
    .click();
}
