import { OWNER_API_KEY, loginAsOwner } from './lib/auth.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/approval-origin.spec.ts — legacy 1052, C-006 TR4b: an approval made by a goal's step names
 * the goal and the step, and the scheduled task that started the goal, under the request's header,
 * at the widths UX checks (1440, 390). The statement is the longest one line the kernel sends
 * (`GOAL_STEP_STATEMENT_MAX_CHARS`, cut with `…`): it wraps inside the pane, never widening the
 * page.
 *
 * No goal step on the CI stack asks for an action (nothing there proposes a goal), so the request
 * is a stand-in: `get_action` is answered in the browser (`page.route`, as
 * approval-failure-reason.spec.ts does). The reader is the signed-in owner, who may open the goal.
 * Everything else on the page is the real stack. Full-page captures land in `test-results/` for
 * the UX acceptance to read; they are not a screenshot gate.
 */

const ID = '10520000-0000-4000-8000-000000001052';
const GATE = '10520000-0000-4000-8000-0000000010a2';
const REQUESTER = '10520000-0000-4000-8000-0000000010b2';
const GOAL = '10520000-0000-4000-8000-0000000010c2';
const TRIGGER = '10520000-0000-4000-8000-0000000010d2';
const STATEMENT = `${'每天早上检查主站与备用站的证书、磁盘与备份是否正常，'.repeat(8).slice(0, 199)}…`;

test.describe('legacy 1052: a step’s request names its goal, step and scheduled task', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const width of [1440, 390] as const) {
    test(`the origin line reads and wraps at ${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/cap/get_action', async (route) => {
        const now = new Date().toISOString();
        await route.fulfill({
          json: {
            ok: true,
            result: {
              id: ID,
              status: 'pending_approval',
              gatekeeperId: GATE,
              actionKindTag: 'e2e.legacy_1052',
              resourceScope: GATE,
              blastRadius: 'medium',
              policyDecision: 'require_approval',
              approvalDecisionId: null,
              awaitDecision: false,
              onBehalfOf: REQUESTER,
              parentWorkerRunId: null,
              actorRuntime: 'pi',
              params: { site: 'main' },
              requestedAt: now,
              executedAt: null,
              failedAt: null,
              requesterCanApprove: true,
              decisionReason: null,
              decidedBy: null,
              decidedAt: null,
              fromGoalStep: {
                goalRunId: GOAL,
                statement: STATEMENT,
                statementTruncated: true,
                stepKey: 'check-certificates',
              },
              fromTrigger: {
                triggerId: TRIGGER,
                triggerName: '每日巡检',
                triggerRunId: '10520000-0000-4000-8000-0000000010e2',
                chatId: null,
              },
            },
          },
        });
      });

      await loginAsOwner(page);
      await page.goto(`/#/work/approvals/${ID}`);

      const origin = page.getByTestId('approval-origin');
      await expect(origin).toBeVisible({ timeout: 15_000 });
      await expect(origin).toContainText('来自目标「每天早上检查主站');
      await expect(page.getByTestId('approval-from-step')).toHaveText('check-certificates');
      // The owner may open the goal and the scheduled task. The statement stays text (#1756 UX
      // P3); opening the goal is the short link after the step.
      expect(await page.getByTestId('approval-from-goal').getAttribute('href')).toBeNull();
      const openGoal = page.getByTestId('approval-from-goal-link');
      await expect(openGoal).toHaveText('打开目标');
      await expect(openGoal).toHaveAttribute('href', `#/work/goals/${GOAL}`);
      await expect(page.getByTestId('approval-from-trigger')).toHaveAttribute(
        'href',
        `#/work/triggers/${TRIGGER}`,
      );
      await expect(page.getByTestId('approval-from-trigger')).toHaveText('定时任务「每日巡检」');
      // The longest statement wraps inside the pane: the page never scrolls sideways.
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      ).toBe(true);

      await page.screenshot({
        path: testInfo.outputPath(`approval-origin-${width}.png`),
        fullPage: true,
      });
    });
  }
});
