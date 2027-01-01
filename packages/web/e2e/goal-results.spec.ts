import { standIn } from './00-gates/stand-ins.js';
import { OWNER_API_KEY, loginAsOwner } from './lib/auth.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/goal-results.spec.ts — RS4-1 (docs/goal-stats-read-models-design-2027-01-01.md): 目标 → 成效, at
 * the widths UX checks (1440, 390). First from the real kernel: whatever goals the run has made by
 * now, each card adds up. Then the read is stood in (`00-gates/stand-ins.ts`, parsed with the
 * capability's own result contract) with a workspace that has enough goals for its percentages and
 * times, which the CI workspace never has. Full-page captures land in `test-results/` for the UX
 * acceptance to read; they are not a screenshot gate.
 */

const acts = (count: number, goals: number) => ({ acts: count, goals });
const notCheckable = {
  noPlatformCheckActing: 9,
  noPlatformCheck: 8,
  holdOnly: 3,
  alreadyTrue: 1,
  holdBroken: 0,
  notRecorded: 0,
  notSeen: 2,
  notLookedAt: 1,
};

const STATS = {
  from: '2026-10-05',
  before: '2027-01-03',
  requested: {
    goals: { ended: 58, achieved: 43, notAchieved: 7, reported: 0, cancelled: 6, failed: 2 },
    platformChecked: {
      total: 26,
      achieved: 17,
      notAchieved: 4,
      refuted: 2,
      onRequesterWord: 2,
      notConfirmed: 1,
      lookedAtLate: 3,
      notCheckable,
    },
    interventions: {
      goals: 58,
      goalsWithNone: 21,
      gate: acts(44, 25),
      steer: acts(19, 12),
      stop: acts(11, 10),
    },
    refutations: {
      achieved: 43,
      refuted: 5,
      byBasis: [
        { basis: 'verified_by_check', achieved: 20, refuted: 2 },
        { basis: 'requester', achieved: 15, refuted: 3 },
        { basis: 'reviewer_assessed', achieved: 8, refuted: 0 },
      ],
      byCause: [
        { cause: 'wrong_at_completion', refuted: 3 },
        { cause: 'surfaced_later', refuted: 2 },
        { cause: 'not_by_this_run', refuted: 0 },
      ],
    },
  },
  scheduled: {
    goals: { ended: 30, achieved: 6, notAchieved: 1, reported: 23, cancelled: 0, failed: 0 },
    platformChecked: {
      total: 7,
      achieved: 6,
      notAchieved: 1,
      refuted: 0,
      onRequesterWord: 0,
      notConfirmed: 0,
      lookedAtLate: 0,
      notCheckable: Object.fromEntries(Object.keys(notCheckable).map((key) => [key, 0])),
    },
    interventions: {
      goals: 30,
      goalsWithNone: 29,
      gate: acts(0, 0),
      steer: acts(1, 1),
      stop: acts(0, 0),
    },
    refutations: {
      achieved: 6,
      refuted: 0,
      byBasis: [{ basis: 'verified_by_check', achieved: 6, refuted: 0 }],
      byCause: [],
    },
  },
  checkShapes: [
    {
      kind: 'observe_predicate',
      intent: 'change',
      gatekeeperId: '6a0e0000-0000-4000-8000-0000000000a1',
      gateName: '主站监控',
      operation: 'http_status',
      linkType: null,
      goals: 14,
      before: {
        held: 2,
        notHeld: 8,
        undetermined: 1,
        noFact: 0,
        notSeen: 2,
        notLookedAt: 1,
        notRecorded: 0,
      },
      after: { passed: 10, notPassed: 3, notReached: 1 },
      overridden: 1,
      passedThenRefuted: 2,
    },
    {
      kind: 'fact_predicate',
      intent: 'change',
      gatekeeperId: null,
      gateName: null,
      operation: null,
      linkType: null,
      goals: 2,
      before: {
        held: 0,
        notHeld: 0,
        undetermined: 0,
        noFact: 2,
        notSeen: 0,
        notLookedAt: 0,
        notRecorded: 0,
      },
      after: { passed: 1, notPassed: 1, notReached: 0 },
      overridden: 0,
      passedThenRefuted: 0,
    },
  ],
  actionApprovals: {
    approved: 31,
    rejected: 4,
    expired: 2,
    medianSeconds: 540,
    p90Seconds: 15_300,
  },
  checkpoints: { approved: 5, rejected: 1, expired: 0, medianSeconds: null, p90Seconds: null },
  skillPublishes: {
    published: 12,
    inconclusive: 3,
    noEvaluation: 4,
    notRecorded: 1,
    deprecated: 2,
  },
  delegation: {
    direct: 63,
    directActing: 9,
    goalSteps: 121,
    goalStepsActing: 48,
    withoutTurn: 7,
    turns: 52,
    turnsWithSeveral: 6,
  },
};

test.describe('RS4-1: 目标 → 成效', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const width of [1440, 390]) {
    test(`a tab beside the list, its periods, and figures that add up, at ${width}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await loginAsOwner(page);
      await page.goto('/#/work/goals');
      const main = page.getByRole('main');

      // From the real kernel.
      // By keyboard, and the focus stays on the tab it moved to.
      await main.getByRole('tab', { name: '列表', exact: true }).press('ArrowRight');
      await expect(main.getByRole('tab', { name: '成效', exact: true })).toBeFocused();
      await expect(page.getByTestId('goal-results-body')).toBeVisible({ timeout: 15_000 });
      await main.getByRole('tab', { name: '全部', exact: true }).click();
      await expect(page).toHaveURL(/view=results&period=all$/);
      await expect(
        page
          .getByTestId('goal-results-empty')
          .or(page.getByTestId('goal-results-checked'))
          .or(page.getByTestId('goal-results-scheduled'))
          .first(),
      ).toBeVisible();
      await expect(page.getByTestId('goal-results-body')).not.toContainText('NaN');
      await page.screenshot({
        path: testInfo.outputPath(`goal-results-real-${width}.png`),
        fullPage: true,
      });
      // Going back goes back: to the other period, and then to the list.
      await page.goBack();
      await expect(main.getByRole('tab', { name: '近 90 天' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await page.goBack();
      await expect(main.getByRole('tab', { name: '列表', exact: true })).toHaveAttribute(
        'aria-selected',
        'true',
      );

      // With enough goals.
      await standIn(page, 'get_goal_stats', STATS);
      await main.getByRole('tab', { name: '成效', exact: true }).click();
      await expect(page.getByTestId('goal-results-checked-value')).toHaveText('65%');
      await expect(page.getByTestId('goal-results-untouched-value')).toHaveText('36%');
      await expect(page.getByTestId('goal-results-refuted-value')).toHaveText('12%');
      await expect(page.getByTestId('goal-results-scheduled-checked-value')).toHaveText('6 / 7');
      await expect(main.getByRole('heading', { name: '核对不了的 24 个，为什么' })).toBeVisible();
      await expect(
        page.getByRole('list', { name: '平台核对不了的目标，按原因' }).getByRole('listitem'),
      ).toHaveCount(6);
      await expect(page.getByTestId('goal-results-approvals')).toContainText('一半在 9 分钟内答复');
      // Nothing on the page is wider than it: the shell's own box would scroll sideways.
      expect(await main.evaluate((box) => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(
        1,
      );
      await page.setViewportSize({ width, height: width === 390 ? 4_200 : 2_200 });
      await page.screenshot({ path: testInfo.outputPath(`goal-results-${width}.png`) });
    });
  }

  // English headers are the long ones: on a phone they left the values beside them no room.
  test('on a small phone in English, a card cuts none of its values short', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('nexttime.lang', 'en'));
    await page.setViewportSize({ width: 320, height: 900 });
    await loginAsOwner(page);
    await standIn(page, 'get_goal_stats', STATS);
    await page.goto('/#/work/goals?view=results');
    const cards = page.getByTestId('goal-results-check');
    await expect(cards).toHaveCount(2);
    const values = cards.locator('dd');
    await expect(values.first()).toHaveText('Expects a change');
    const cut = await values.evaluateAll((all) =>
      all.filter((dd) => dd.scrollWidth > dd.clientWidth).map((dd) => dd.textContent),
    );
    expect(cut).toEqual([]);
  });
});
