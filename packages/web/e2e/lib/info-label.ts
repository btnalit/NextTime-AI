import { type Page, expect } from '@playwright/test';

/**
 * e2e/lib/info-label.ts: a label that opens (`kit/info-tip` `InfoLabel`) keeps its "!" inside its
 * own box. UX review of #1975: on a phone the row squeezed 「未知」 on 平台 · 运行状态, and the "!"
 * stood outside the chip's fill, against the next sentence.
 */

/** Rounding of half-pixel layout, not a visible step. */
const TOLERANCE_PX = 1;

/** Asserts it for every such label shown at the page's current width. */
export async function expectInfoLabelsWhole(page: Page, where: string): Promise<void> {
  const found = await page.evaluate((tolerance) => {
    const wrong: string[] = [];
    for (const label of document.querySelectorAll('.info-label')) {
      const box = label.getBoundingClientRect();
      const mark = label.lastElementChild?.getBoundingClientRect();
      if (box.width <= 1 || mark === undefined) continue;
      const inside = box.right - Number.parseFloat(getComputedStyle(label).paddingRight);
      const over = mark.right - inside;
      if (over > tolerance) wrong.push(`${label.textContent}: ${over.toFixed(1)}px`);
    }
    return wrong;
  }, TOLERANCE_PX);
  expect.soft(found, `the "!" is outside its label on ${where}: ${found.join('; ')}`).toEqual([]);
}
