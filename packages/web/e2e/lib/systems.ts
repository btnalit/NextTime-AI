import { type Locator, type Page, expect } from '@playwright/test';
import { openRow } from './master-detail.js';

/**
 * e2e/lib/systems.ts — 系统与授权 → 已接入: opens the connected system `name` beside the list, on one
 * of its own tabs (动作 · 授权 · 连接密钥 · 地址; the one it opens on when none is named), and returns
 * its detail.
 */
export async function openSystem(
  page: Page,
  name: string,
  view?: '动作' | '授权' | '连接密钥' | '地址',
): Promise<Locator> {
  await openRow(page.getByTestId('gatekeeper-card').filter({ hasText: name }));
  const detail = page.getByTestId('system-detail');
  await expect(detail.getByRole('heading', { name, exact: true, level: 2 })).toBeVisible({
    timeout: 15_000,
  });
  if (view !== undefined) {
    const tab = detail.getByRole('tab', { name: new RegExp(`^${view}`) });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  }
  return detail;
}
