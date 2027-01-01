import { standInFor } from './00-gates/stand-ins.js';
import { ADMIN_LOGIN, OWNER_API_KEY, loginAsAdmin, loginAsOwner } from './lib/auth.js';
import { type Page, expect, test } from './lib/test.js';

/**
 * e2e/usage-trend.spec.ts — CB8-2 (C-029, C-031, C-032): the model usage per UTC day on 治理 · 模型与配额
 * (the workspace owner, `get_llm_usage_daily`) and on 平台 · 概览 (the platform administrator,
 * `platform_llm_usage_daily`), and today's spend on the daily cost row (`list_quotas`' `used` and
 * `resetsAt`), at the widths UX checks (1440, 390). TR4c: the owner's split by scheduled task.
 *
 * Each card first reads the real kernel: the CI workspace has made no priced model calls when this
 * runs, so the card answers with its window and no error. Then the read is stood in
 * (`00-gates/stand-ins.ts`, parsed with the capability's own result contract) with 30 days that
 * have a shape — idle days, a spread of costs, a split by member / workspace with an internal
 * member and 「其他」, a split by scheduled task with the calls no scheduled task made — and the
 * daily cost row is made 86% used, so the captures show the states a
 * reader meets. Hovering a day moves the readout to it. Full-page captures land in
 * `test-results/` for the UX acceptance to read; they are not a screenshot gate.
 */

type Figures = {
  calls: number;
  refusedCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  unpricedCalls: number;
  memoryCalls: number;
  memoryCostUsd: number;
};

const DAY_MS = 86_400_000;

/** The UTC day `back` days before today, as the wire writes it. */
function utcDay(back: number): string {
  return new Date(Date.now() - back * DAY_MS).toISOString().slice(0, 10);
}

/** A day's cost: a weekly rhythm with idle days, so the bars have a shape. */
function dayCost(index: number): number {
  const week = [0, 1.2, 2.4, 0.8, 3.1, 1.9, 0][index % 7] ?? 0;
  return Math.round(week * (1 + (index % 5) / 10) * 100) / 100;
}

function figures(costUsd: number, share: number): Figures {
  const cost = Math.round(costUsd * share * 100) / 100;
  const calls = cost > 0 ? Math.max(1, Math.round(cost * 6)) : 0;
  return {
    calls,
    refusedCalls: cost > 2 ? 1 : 0,
    inputTokens: calls * 1_800,
    outputTokens: calls * 350,
    costUsd: cost,
    unpricedCalls: 0,
    // E4-1b: on the busier days, some of it the agents' background memory learning.
    memoryCalls: cost > 1 ? Math.floor(calls / 4) : 0,
    memoryCostUsd: cost > 1 ? Math.round(cost * 6) / 100 : 0,
  };
}

function sum(rows: readonly Figures[]): Figures {
  return rows.reduce<Figures>(
    (total, row) => ({
      calls: total.calls + row.calls,
      refusedCalls: total.refusedCalls + row.refusedCalls,
      inputTokens: total.inputTokens + row.inputTokens,
      outputTokens: total.outputTokens + row.outputTokens,
      costUsd: Math.round((total.costUsd + row.costUsd) * 100) / 100,
      unpricedCalls: total.unpricedCalls + row.unpricedCalls,
      memoryCalls: total.memoryCalls + row.memoryCalls,
      memoryCostUsd: Math.round((total.memoryCostUsd + row.memoryCostUsd) * 100) / 100,
    }),
    {
      calls: 0,
      refusedCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      memoryCalls: 0,
      memoryCostUsd: 0,
    },
  );
}

/** Group identities without figures; the read fills each one's window totals. */
type GroupKey = Record<string, unknown> & { readonly kind: string };

const SHARES = [0.62, 0.27, 0.11] as const;

const MEMBER_GROUPS: readonly GroupKey[] = [
  {
    kind: 'member',
    principalId: 'c8b20000-0000-4000-8000-0000000000a1',
    principalKind: 'human',
    name: '王小明',
    internal: false,
  },
  {
    kind: 'member',
    principalId: 'c8b20000-0000-4000-8000-0000000000a2',
    principalKind: 'service',
    name: '__evaluation_service__',
    internal: true,
  },
  { kind: 'others', groupCount: 2 },
];

const WORKSPACE_GROUPS: readonly GroupKey[] = [
  {
    kind: 'workspace',
    workspaceId: 'c8b20000-0000-4000-8000-0000000000b1',
    name: '运维值班',
  },
  { kind: 'workspace', workspaceId: 'c8b20000-0000-4000-8000-0000000000b2', name: '数据平台' },
  { kind: 'others', groupCount: 3 },
];

/** TR4c: the calls no scheduled task made lead, as they usually do. One name is long, as a task
 * named by what it does is: it wraps on a narrow card rather than being cut (#1758 UX P3). */
const LONG_TRIGGER_NAME = '每天早上检查主站与备用站的证书、磁盘与备份是否正常并汇报';
const TRIGGER_GROUPS: readonly GroupKey[] = [
  { kind: 'no_trigger' },
  { kind: 'trigger', triggerId: 'c8b20000-0000-4000-8000-0000000000c1', name: '每日巡检' },
  { kind: 'trigger', triggerId: 'c8b20000-0000-4000-8000-0000000000c2', name: LONG_TRIGGER_NAME },
];

const MODEL_GROUPS: readonly GroupKey[] = [
  { kind: 'model', provider: 'provider-a', model: 'model-large' },
  { kind: 'model', provider: 'provider-a', model: 'model-small' },
  { kind: 'model', provider: 'provider-b', model: 'model-fast' },
];

/** `days` days ending today, each split across `keys` by `SHARES` when the read is split. */
function usageRead(days: number, groupBy: string | null, keys: readonly GroupKey[] | null) {
  const perDay = Array.from({ length: days }, (_, offset) => {
    const back = days - 1 - offset;
    const cost = dayCost(offset);
    const parts = SHARES.map((share) => figures(cost, share));
    return { date: utcDay(back), parts };
  });
  return {
    from: utcDay(days - 1),
    to: utcDay(0),
    checkedAt: new Date().toISOString(),
    groupBy,
    groups: keys
      ? keys.map((key, index) => ({
          ...key,
          ...sum(perDay.map((day) => day.parts[index] as Figures)),
        }))
      : [],
    days: perDay.map((day) => ({
      date: day.date,
      ...sum(day.parts),
      groups: keys ? day.parts.map((part, group) => ({ ...part, group })) : [],
    })),
  };
}

async function noSidewaysScroll(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
  ).toBe(true);
}

/**
 * Every ranked name is read in full (#1758 UX P3): no box that clips cuts it, and the share bar is
 * never drawn over it. On a narrow card the name wraps on its own line, the figures under it.
 */
async function namesReadInFull(page: Page): Promise<void> {
  const problems = await page.getByTestId('usage-group-row').evaluateAll((rows) =>
    rows.flatMap((row) => {
      const name = row.querySelector('[data-testid="usage-group-name"]');
      if (!name) return [];
      const box = name.getBoundingClientRect();
      const found: string[] = [];
      for (let up = name.parentElement; up && up !== row.parentElement; up = up.parentElement) {
        const edge = up.getBoundingClientRect();
        const clips = getComputedStyle(up).overflowX !== 'visible';
        if (clips && (box.left < edge.left - 0.5 || box.right > edge.right + 0.5)) {
          found.push(`${name.textContent}: cut by its row`);
          break;
        }
      }
      const share = row.querySelector('[data-testid="usage-group-share"]');
      if (share) {
        const bar = share.getBoundingClientRect();
        const overlaps =
          box.left < bar.right &&
          bar.left < box.right &&
          box.top < bar.bottom &&
          bar.top < box.bottom;
        if (overlaps) found.push(`${name.textContent}: under the share bar`);
      }
      return found;
    }),
  );
  expect(problems).toEqual([]);
}

/** The card answered the real kernel: its figures, no error banner. */
async function realReadAnswered(page: Page, testId: string): Promise<void> {
  await expect(page.getByTestId(`${testId}-figures-cost`)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId(`${testId}-error`)).toHaveCount(0);
}

/** E4-1b: what memory learning took is named beside the figures it is part of, and per day in the
 *  table of days. */
async function memoryNamedApart(page: Page, testId: string): Promise<void> {
  await expect(page.getByTestId(`${testId}-figures-memory`)).toContainText('次');
  await expect(page.getByTestId(`${testId}-memory-note`)).toBeVisible();
  const table = page.getByTestId(`${testId}-table`);
  await table.getByText('每天的数字').click();
  await expect(table).toContainText('其中记忆学习');
  await noSidewaysScroll(page);
  await table.getByText('每天的数字').click();
}

/** Hovering a day moves the readout to it; leaving the chart moves it back to the window. */
async function hoverReadsOneDay(page: Page, testId: string): Promise<void> {
  const when = page.getByTestId(`${testId}-readout-when`);
  await expect(when).toContainText('合计');
  // Each day is a button named by its day and figures.
  const bar = page.getByTestId(`${testId}-chart`).getByRole('button').nth(25);
  await bar.hover();
  await expect(when).not.toContainText('合计');
  await expect(when).toContainText('UTC');
  await page.mouse.move(0, 0);
  await expect(when).toContainText('合计');
}

test.describe('CB8-2: model usage per day, and today’s spend against the daily limit', () => {
  for (const width of [1440, 390] as const) {
    test(`治理 · 模型与配额 at ${width}`, async ({ page }, testInfo) => {
      test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');
      await page.setViewportSize({ width, height: 900 });
      // C-032: the daily cost row at 86% of a $10 limit — the warning state. Everything else in
      // the answer is the real kernel's.
      await page.route('**/api/cap/list_quotas', async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as {
          ok: boolean;
          result?: { items: Record<string, unknown>[] };
        };
        for (const row of body.result?.items ?? []) {
          if (row.key === 'task.daily_cost_budget_usd') {
            row.value = 10;
            row.used = 8.6;
          }
        }
        await route.fulfill({ response, json: body });
      });

      await loginAsOwner(page);
      await page.goto('/#/govern/models?tab=quotas');
      await realReadAnswered(page, 'usage-trend');

      const used = page.getByTestId('quota-used');
      await expect(used).toHaveAttribute('data-level', 'warn');
      await expect(used).toContainText('今天已用 $8.60（86%）');
      await expect(used).toContainText('重新算');

      // TR4c: the real kernel takes the split by scheduled task and answers it.
      const card = page.getByTestId('usage-trend');
      const triggerRead = page.waitForResponse('**/api/cap/get_llm_usage_daily');
      await card.getByRole('tab', { name: '按定时任务' }).click();
      expect(((await (await triggerRead).json()) as { ok: boolean }).ok).toBe(true);
      await expect(page.getByTestId('usage-trend-error')).toHaveCount(0);
      await card.getByRole('tab', { name: '不拆分' }).click();

      await standInFor(page, 'get_llm_usage_daily', (params) => {
        const days = typeof params.days === 'number' ? params.days : 30;
        const groupBy = typeof params.groupBy === 'string' ? params.groupBy : null;
        const keys =
          groupBy === 'member'
            ? MEMBER_GROUPS
            : groupBy === 'model'
              ? MODEL_GROUPS
              : groupBy === 'trigger'
                ? TRIGGER_GROUPS
                : null;
        return usageRead(days, groupBy, keys);
      });
      await card.getByRole('tab', { name: '近 7 天' }).click();
      await expect(page.getByTestId('usage-trend-chart').locator('.dp-bar')).toHaveCount(7);
      await card.getByRole('tab', { name: '近 30 天' }).click();
      await expect(page.getByTestId('usage-trend-chart').locator('.dp-bar')).toHaveCount(30);
      await hoverReadsOneDay(page, 'usage-trend');
      await memoryNamedApart(page, 'usage-trend');

      await card.getByRole('tab', { name: '按人' }).click();
      const rows = page.getByTestId('usage-group-row');
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(0).getByTestId('usage-group-name')).toHaveText('王小明');
      await expect(rows.nth(1).getByTestId('usage-group-internal')).toHaveText('平台内部');
      await expect(rows.nth(2).getByTestId('usage-group-name')).toHaveText('其他 2 组');
      await namesReadInFull(page);

      await noSidewaysScroll(page);
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: testInfo.outputPath(`usage-trend-models-${width}.png`),
        fullPage: true,
      });

      // TR4c: by scheduled task, each opening its own page; every other call in one row.
      await card.getByRole('tab', { name: '按定时任务' }).click();
      await expect(rows.nth(0).getByTestId('usage-group-name')).toHaveText('不是定时任务发起的');
      const daily = card.getByRole('link', { name: '每日巡检' });
      await expect(daily).toHaveAttribute(
        'href',
        '#/work/triggers/c8b20000-0000-4000-8000-0000000000c1',
      );
      await expect(page.getByTestId('usage-trend-groups-note')).toBeVisible();
      await expect(card.getByRole('link', { name: LONG_TRIGGER_NAME })).toBeVisible();
      await namesReadInFull(page);
      await noSidewaysScroll(page);
      await page.screenshot({
        path: testInfo.outputPath(`usage-trend-models-trigger-${width}.png`),
        fullPage: true,
      });
    });

    test(`平台 · 概览 at ${width}`, async ({ page }, testInfo) => {
      test.skip(!ADMIN_LOGIN, 'set WEB_E2E_ADMIN_LOGIN / WEB_E2E_ADMIN_INITIAL_PASSWORD to run');
      // Signed in at the default width: `loginAsAdmin` waits for the account menu, which at 390 is
      // in the closed drawer. The page is then read at the width under test.
      await loginAsAdmin(page);
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/#/platform/overview');
      await realReadAnswered(page, 'platform-usage-trend');
      // The 30-day cost card above reads `platform_status` on its own and still shows.
      await expect(page.getByTestId('platform-cost')).toBeVisible();

      await standInFor(page, 'platform_llm_usage_daily', (params) => {
        const days = typeof params.days === 'number' ? params.days : 30;
        const groupBy = typeof params.groupBy === 'string' ? params.groupBy : null;
        const keys =
          groupBy === 'workspace' ? WORKSPACE_GROUPS : groupBy === 'model' ? MODEL_GROUPS : null;
        return usageRead(days, groupBy, keys);
      });
      const card = page.getByTestId('platform-usage-trend');
      await card.getByRole('tab', { name: '近 7 天' }).click();
      await expect(page.getByTestId('platform-usage-trend-chart').locator('.dp-bar')).toHaveCount(
        7,
      );
      await card.getByRole('tab', { name: '近 30 天' }).click();
      await expect(page.getByTestId('platform-usage-trend-chart').locator('.dp-bar')).toHaveCount(
        30,
      );
      await hoverReadsOneDay(page, 'platform-usage-trend');
      await memoryNamedApart(page, 'platform-usage-trend');

      await card.getByRole('tab', { name: '按工作区' }).click();
      const rows = page.getByTestId('usage-group-row');
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(0).getByTestId('usage-group-name')).toHaveText('运维值班');
      await expect(rows.nth(2).getByTestId('usage-group-name')).toHaveText('其他 3 组');

      await noSidewaysScroll(page);
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: testInfo.outputPath(`usage-trend-platform-${width}.png`),
        fullPage: true,
      });
    });
  }
});
