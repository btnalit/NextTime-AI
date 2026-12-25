import { type Locator, expect } from '@playwright/test';

/**
 * e2e/lib/master-detail.ts — opens a row of a list + detail page and waits until the detail is
 * that row's. On a desktop such a page opens its first row by itself (console redesign batch 8a),
 * so the detail is on screen before the click: for a moment after it, an action looked for in the
 * detail would be the row before's. The row in view is the one the page marks `aria-current`, in
 * the same render as its detail. On a narrow screen nothing opens by itself and the detail is a
 * modal sheet: the list under it is hidden from roles, so its row is no longer found.
 */
export async function openRow(
  row: Locator,
  { key = false }: { readonly key?: boolean } = {},
): Promise<void> {
  if (key) await row.press('Enter', { timeout: 15_000 });
  else await row.click({ timeout: 15_000 });
  const sheet = row.page().getByRole('dialog');
  await expect(row.and(row.page().locator('[aria-current="true"]')).or(sheet).first()).toBeVisible({
    timeout: 15_000,
  });
}
