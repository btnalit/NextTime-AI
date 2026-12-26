import { AxeBuilder } from '@axe-core/playwright';
import type { ExecutionReadinessWire } from '@nexttime/shared';
import type { Page } from '@playwright/test';
import { loginWithApiKey, reachLoginForm } from './auth-helpers.js';
import { clickNav, newChatButton } from './lib/nav.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/today.spec.ts (batch 14a, docs/console/modules-design-2026-12-24.md §11.5 rule 3): what the
 * agent can use is said in full on 今天 alone, and a chat says one line only while it can use
 * nothing. The page and the chat are the real stack; only `execution_readiness` is a stand-in, so
 * all three states are met whatever the systems of the CI workspace are (and `list_goals`, where a
 * count has to have two digits). Journey ① meets the same
 * card with the kernel's own answers. Requires `WEB_E2E_BASE_URL` + `WEB_E2E_API_KEY` (owner).
 */

const API_KEY = process.env.WEB_E2E_API_KEY;

type Gate = ExecutionReadinessWire['gates'][number];

function gate(n: number, usable: boolean): Gate {
  return {
    gateId: `stand-in-${n}`,
    name: `系统 ${n}`,
    granted: usable,
    publishedOperationCount: 2,
    observeOperationCount: 1,
    executeOperationCount: 1,
    disabledOperations: [],
    definitionMismatch: [],
    excludedByPolicy: false,
    excludedByProfile: false,
    inEntryScope: usable,
    workerDefinitionIds: [],
    status: usable ? 'direct' : 'unreachable',
    ...(usable ? {} : { reason: 'not_granted' as const }),
  };
}

async function standInReadiness(page: Page, usable: readonly boolean[]): Promise<void> {
  const answer: ExecutionReadinessWire = {
    principalId: 'stand-in',
    ready: true,
    missing: [],
    gates: usable.map((can, index) => gate(index + 1, can)),
    workers: [],
  };
  await page.route('**/api/cap/execution_readiness', (route) =>
    route.fulfill({ json: { ok: true, result: answer } }),
  );
}

const STATES = [
  { name: 'every system usable', usable: [true, true], summary: '2 / 2', rows: 0, line: false },
  { name: 'some systems usable', usable: [true, false], summary: '1 / 2', rows: 1, line: false },
  { name: 'no system usable', usable: [false, false], summary: '0 / 2', rows: 2, line: true },
] as const;

test.describe('CI smoke: what the agent can use', () => {
  test.skip(
    !API_KEY,
    'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite against a running kernel (see README.md)',
  );

  for (const state of STATES) {
    test(`today: ${state.name} — the card counts, the chat ${state.line ? 'says so' : 'says nothing'}`, async ({
      page,
    }) => {
      await standInReadiness(page, state.usable);
      await page.goto('/');
      await reachLoginForm(page);
      await loginWithApiKey(page, API_KEY as string);

      await clickNav(page, '今天');
      const card = page.getByTestId('today-agent');
      await expect(card.getByTestId('execution-readiness-summary')).toContainText(state.summary, {
        timeout: 15_000,
      });
      await expect(card.getByTestId('execution-readiness-gate')).toHaveCount(state.rows);

      // Both reads (the systems, then their gates' health) are answered before 「nothing」 counts.
      const reads: string[] = [];
      page.on('response', (response) => {
        if (response.url().endsWith('/execution_readiness')) reads.push(response.url());
      });
      await newChatButton(page).click();
      await expect(page.getByTestId('chat-title')).toBeVisible();
      await expect.poll(() => reads.length).toBeGreaterThanOrEqual(2);
      const line = page.getByTestId('chat-cannot-act');
      if (state.line) {
        await line.getByRole('link', { name: '看原因' }).click();
        await expect(card.getByTestId('execution-readiness-summary')).toBeVisible();
      } else {
        await expect(line).toHaveCount(0);
      }

      // 能力目录 no longer says it a second time.
      await clickNav(page, '能力目录');
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(page.getByTestId('today-agent')).toHaveCount(0);
    });
  }

  // axe skips an element of one character, so the count reads two digits here.
  test('today: the count of goals waiting on the person has the contrast to be read', async ({
    page,
  }) => {
    const waiting = Array.from({ length: 10 }, (_, n) => ({
      id: `stand-in-${n}`,
      status: 'paused',
      pauseReason: 'needs_decision',
      pausedByAuthority: null,
      statement: `目标 ${n}`,
      updatedAt: '2026-12-01T00:00:00Z',
      stepCounts: {
        pending: 1,
        ready: 0,
        running: 0,
        waiting: 0,
        succeeded: 1,
        failed: 0,
        cancelled: 0,
        skipped: 0,
      },
    }));
    await page.route('**/api/cap/list_goals', (route) =>
      route.fulfill({ json: { ok: true, result: { items: waiting } } }),
    );
    await page.goto('/');
    await reachLoginForm(page);
    await loginWithApiKey(page, API_KEY as string);
    await clickNav(page, '今天');
    const strip = page.getByTestId('today-goal-strip');
    await expect(strip.locator('[data-status="waiting"]')).toContainText('10');
    const { violations } = await new AxeBuilder({ page })
      .include('[data-testid="today-page"]')
      .withRules(['color-contrast'])
      .analyze();
    expect(violations.flatMap((violation) => violation.nodes.map((node) => node.html))).toEqual([]);
  });
});
