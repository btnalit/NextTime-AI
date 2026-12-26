import { fileURLToPath } from 'node:url';
import { AxeBuilder } from '@axe-core/playwright';
import { expectControlsAligned } from '../lib/alignment.js';
import { ADMIN_LOGIN, OWNER_API_KEY } from '../lib/auth.js';
import { expectInfoLabelsWhole } from '../lib/info-label.js';
import { expect, test } from '../lib/test.js';
import { allPatterns } from './copy-patterns.js';
import { UPDATE_BASELINE, loadJson, saveJson } from './ratchet.js';
import { SURFACES, VIEWPORT_HEIGHT, WIDTHS, visitSurface } from './surfaces.js';

/**
 * e2e/00-gates/content.spec.ts: F5's second and third CI gates — axe (serious/critical
 * accessibility violations) and the copy guard (leaked ids/enums/codenames/env vars/runbook
 * paths) — one test per `Surface` (`surfaces.ts`), both checks sharing the single login+navigate
 * each surface needs rather than two separate spec files paying that cost twice (see
 * `determinism.ts`'s own note on keeping `00-gates/` fast). `test.step` keeps the two checks
 * separately named in the report even though they share a test; `expect.soft` lets a copy-guard
 * failure still show the axe result (and vice versa) instead of the first `expect` aborting the
 * test.
 *
 * Ratchet baselines: `axe-baseline.json` (surfaceId -> ruleId -> {count, note}), `copy-guard-
 * baseline.json` (surfaceId -> patternId -> {count} for `uuid`, `{samples}` for every other
 * pattern — see copy-patterns.ts's own doc comment for why `uuid` alone is count-only: a UUID's
 * literal text is different on every CI run, so sample-matching it would never stay green).
 * `E2E_GATE_UPDATE_BASELINE=1` switches every test from "compare, fail on new" to "overwrite this
 * surface's entry with what is on screen right now" — see ratchet.ts's own doc comment and
 * docs/runbooks/web-console.md "UX 门槛基线" for the regenerate-and-commit procedure.
 */

const AXE_BASELINE_PATH = fileURLToPath(new URL('./axe-baseline.json', import.meta.url));
const COPY_BASELINE_PATH = fileURLToPath(new URL('./copy-guard-baseline.json', import.meta.url));

interface AxeRuleEntry {
  readonly count: number;
  readonly note?: string;
}
type AxeBaseline = Record<string, Record<string, AxeRuleEntry>>;

interface CopyPatternEntry {
  readonly count?: number; // 'uuid' only
  readonly samples?: readonly string[]; // every other pattern
}
type CopyBaseline = Record<string, Record<string, CopyPatternEntry>>;

test.describe('S8 W1-B content gates: axe + copy guard', () => {
  test.skip(
    !OWNER_API_KEY || !ADMIN_LOGIN,
    'set WEB_E2E_API_KEY, WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD to run this suite (see README.md)',
  );

  for (const surface of SURFACES) {
    test(surface.id, async ({ page }) => {
      test.slow();
      await page.setViewportSize({ width: 1440, height: VIEWPORT_HEIGHT });
      await visitSurface(page, surface);

      await test.step('axe: serious/critical violations vs ratchet baseline', async () => {
        const baseline = loadJson<AxeBaseline>(AXE_BASELINE_PATH, {});
        const results = await new AxeBuilder({ page })
          .include('body')
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        const serious = results.violations.filter(
          (v: (typeof results.violations)[number]) =>
            v.impact === 'serious' || v.impact === 'critical',
        );
        const current: Record<string, AxeRuleEntry> = {};
        for (const v of serious) {
          current[v.id] = { count: v.nodes.length };
        }

        if (UPDATE_BASELINE) {
          const fresh = loadJson<AxeBaseline>(AXE_BASELINE_PATH, {});
          fresh[surface.id] = current;
          saveJson(AXE_BASELINE_PATH, sortedBaseline(fresh));
          return;
        }

        const known = baseline[surface.id] ?? {};
        const newRules: string[] = [];
        for (const [ruleId, entry] of Object.entries(current)) {
          const base = known[ruleId];
          if (base === undefined || entry.count > base.count) {
            newRules.push(
              `${ruleId} (${entry.count} node${entry.count === 1 ? '' : 's'}, baseline ${base?.count ?? 0})`,
            );
          }
        }
        expect
          .soft(
            newRules,
            `new/grown serious+critical axe violations on ${surface.id}: ${newRules.join('; ')}`,
          )
          .toHaveLength(0);
      });

      await test.step('copy guard: leaked ids/enums/codenames/env-vars/runbook paths vs ratchet baseline', async () => {
        const baseline = loadJson<CopyBaseline>(COPY_BASELINE_PATH, {});
        const text = await page.evaluate(() => document.body.innerText);
        const current: Record<string, CopyPatternEntry> = {};
        for (const pattern of allPatterns()) {
          const matches = [...text.matchAll(pattern.regex)].map((m) => m[0]);
          if (matches.length === 0) continue;
          if (pattern.id === 'uuid') {
            current[pattern.id] = { count: matches.length };
          } else {
            const existing = current[pattern.id]?.samples ?? [];
            const samples = [...new Set([...existing, ...matches])].sort();
            current[pattern.id] = { samples };
          }
        }

        if (UPDATE_BASELINE) {
          const fresh = loadJson<CopyBaseline>(COPY_BASELINE_PATH, {});
          fresh[surface.id] = current;
          saveJson(COPY_BASELINE_PATH, sortedBaseline(fresh));
          return;
        }

        const known = baseline[surface.id] ?? {};
        const newHits: string[] = [];
        for (const [patternId, entry] of Object.entries(current)) {
          const base = known[patternId];
          if (patternId === 'uuid') {
            const baseCount = base?.count ?? 0;
            if ((entry.count ?? 0) > baseCount) {
              newHits.push(`uuid (${entry.count} matches, baseline ${baseCount})`);
            }
            continue;
          }
          const baseSamples = new Set(base?.samples ?? []);
          const fresh = (entry.samples ?? []).filter((s) => !baseSamples.has(s));
          if (fresh.length > 0) {
            newHits.push(`${patternId}: ${fresh.join(', ')}`);
          }
        }
        expect
          .soft(newHits, `new copy-guard hits on ${surface.id}: ${newHits.join(' | ')}`)
          .toHaveLength(0);
      });

      // Console batch 5 (refactor plan §6 "每页一个主操作", visual spec V7): a page carries at most
      // one primary button — the rest are secondary or ghost. A dialog or drawer is its own scope,
      // so primaries inside one do not count. No ratchet: every surface already meets it, and it
      // runs in update mode too, so a baseline refresh cannot paper over a second primary. Both
      // buttons count: the old `ui/Button` (`btn-primary`) and `kit/button` (`bg-primary`,
      // which every new page uses — the #1678 review found the check blind to it).
      await test.step('one primary action per page', async () => {
        const primaries = await page
          .locator(':is(.btn-primary, .bg-primary):visible')
          .evaluateAll((nodes) =>
            nodes
              .filter((node) => node.closest('[role="dialog"], [role="alertdialog"]') === null)
              .map((node) => (node.textContent ?? '').trim()),
          );
        expect
          .soft(
            primaries.length,
            `${primaries.length} primary buttons on ${surface.id}: ${primaries.join(' | ')}`,
          )
          .toBeLessThanOrEqual(1);
      });

      // Batch 8b (docs/console/design-gap-2026-12-23.md 9.5): a list with nothing in it is an empty
      // state on the page, not one at the top of a white card down to the bottom of the window.
      await test.step('an empty list is not drawn in a card', async () => {
        const boxed = await page
          .locator(
            '.md-layout:not(:has(.md-detail-pane)) .md-pane:has([data-state="empty"]):visible',
          )
          .evaluateAll((panes) =>
            panes
              .filter((pane) => pane.querySelector('li') === null)
              .filter((pane) => getComputedStyle(pane).borderTopWidth !== '0px')
              .map((pane) => (pane.textContent ?? '').trim().slice(0, 40)),
          );
        expect.soft(boxed, `on ${surface.id}: ${boxed.join(' | ')}`).toEqual([]);
      });

      // Design system v4 (docs/console/design-gap-2026-12-23.md 9.6, 7a): flat colour only — no page
      // wash, a plain primary button, a neutral fill on the active navigation item.
      await test.step('flat colour: page, primary button, active navigation item', async () => {
        const found = await page.evaluate(() => {
          const probe = document.body.appendChild(document.createElement('i'));
          const token = (name: string) => {
            probe.style.backgroundColor = `var(${name})`;
            return getComputedStyle(probe).backgroundColor;
          };
          const [primary, selected] = [token('--primary'), token('--surface-4')];
          probe.remove();
          const wrong: string[] = [];
          const check = (name: string, element: Element, colour?: string) => {
            const style = getComputedStyle(element);
            if (style.backgroundImage !== 'none') wrong.push(`${name}: ${style.backgroundImage}`);
            if (colour !== undefined && style.backgroundColor !== colour) {
              wrong.push(`${name}: ${style.backgroundColor}, not ${colour}`);
            }
          };
          check('body', document.body);
          for (const button of document.querySelectorAll(':is(.btn-primary, .bg-primary)')) {
            check('primary button', button, primary);
          }
          for (const item of document.querySelectorAll('.nav-item[aria-current="page"]')) {
            check('active navigation item', item, selected);
          }
          return wrong;
        });
        expect.soft(found, `on ${surface.id}: ${found.join('; ')}`).toEqual([]);
      });

      // Last, since it changes the width. No ratchet, for the same reason as above.
      await test.step('controls on one row line up, at every width', async () => {
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
          await expectControlsAligned(page, `${surface.id} at ${width}px`);
        }
      });

      // A phone, where a row is short enough to squeeze a label.
      await test.step('labels that open keep their "!" inside, at 390', async () => {
        await page.setViewportSize({ width: 390, height: VIEWPORT_HEIGHT });
        await expectInfoLabelsWhole(page, `${surface.id} at 390px`);
      });
    });
  }
});

/** Stable key order so a regenerated baseline's git diff is reviewable (only real content
 *  changes, no incidental key reordering). */
function sortedBaseline<T extends Record<string, Record<string, unknown>>>(data: T): T {
  const out: Record<string, Record<string, unknown>> = {};
  for (const surfaceId of Object.keys(data).sort()) {
    const inner = data[surfaceId] ?? {};
    const sortedInner: Record<string, unknown> = {};
    for (const key of Object.keys(inner).sort()) sortedInner[key] = inner[key];
    out[surfaceId] = sortedInner;
  }
  return out as T;
}
