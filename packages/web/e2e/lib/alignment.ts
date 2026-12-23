import { type Page, expect } from '@playwright/test';

/**
 * e2e/lib/alignment.ts: controls that share a row sit on one line (victor 2026-12-23: 平台 · 用户's
 * 状态, 搜索 and 应用 stood at three heights, because one field's hint pushed its input up — the
 * class legacy 153 ⑧ had fixed on one page only). `expectControlsAligned` measures the rendered
 * bars, so it holds whichever stylesheet or component a page builds its bar from.
 *
 * Two controls share a row when their boxes overlap vertically at all: a bar that wraps leaves a
 * gap between its lines, and the misaligned ones overlapped by only a third of their height. On
 * one row their middles must agree, whatever their heights (a checkbox beside an input).
 */

/** The bars checked: filter and query forms, list filters, the chat's header and list header. */
const CONTROL_BARS = '.inline-form, .list-filters, .chat-header, .chat-list-pane-title-row';

/** Rounding of half-pixel layout, not a visible step. */
const TOLERANCE_PX = 1.5;

/** Every pair of controls that share a row of a bar but not its line, described for the report. */
export async function misalignedControls(page: Page): Promise<string[]> {
  return page.evaluate(
    ([bars, tolerance]) => {
      const shown = (element: Element) => {
        const box = element.getBoundingClientRect();
        return box.width > 1 && box.height > 1 && getComputedStyle(element).visibility !== 'hidden';
      };
      const nameOf = (element: Element) =>
        element.id ||
        element.getAttribute('data-testid') ||
        element.getAttribute('aria-label') ||
        (element.textContent ?? '').trim().slice(0, 20) ||
        element.tagName.toLowerCase();
      const found: string[] = [];
      for (const bar of [...document.querySelectorAll(bars)].filter(shown)) {
        const controls = [...bar.querySelectorAll('input, select, button')]
          .filter(shown)
          .map((element) => ({ name: nameOf(element), box: element.getBoundingClientRect() }));
        controls.forEach((a, index) => {
          for (const b of controls.slice(index + 1)) {
            const overlap = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
            if (overlap <= 1) continue;
            const off = (a.box.top + a.box.bottom - b.box.top - b.box.bottom) / 2;
            if (Math.abs(off) > tolerance) {
              found.push(`${a.name} / ${b.name}: ${Math.abs(off).toFixed(1)}px`);
            }
          }
        });
      }
      return found;
    },
    [CONTROL_BARS, TOLERANCE_PX] as const,
  );
}

/** Asserts it at the page's current width. */
export async function expectControlsAligned(page: Page, where: string): Promise<void> {
  const found = await misalignedControls(page);
  expect.soft(found, `controls off their row's line on ${where}: ${found.join('; ')}`).toEqual([]);
}
