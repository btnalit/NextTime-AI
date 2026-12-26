import type {
  GatekeeperSummaryWire,
  GoalDetailWire,
  ProposeGoalResultWire,
  StepRunWire,
  WorkerDefinitionWire,
} from '@nexttime/shared';
import { OWNER_API_KEY, loginAsOwner } from '../lib/auth.js';
import { openRow } from '../lib/master-detail.js';
import { type Page, expect, test } from '../lib/test.js';
import { SECOND_PRINCIPAL_API_KEY, goToByLabel } from './helpers.js';

/**
 * Journey ㉖: 目标停在检查点，由人决定要不要往下走（GO19a，docs/procedure-steps-in-goals-design-2026-12-22.md §8.3）
 *
 * 步骤:
 *   1. 请求人打开入口智能体替他提议的目标，确认框里逐条写着每个检查点问什么、谁决定、最多等多久；确认并开始。
 *      第一步做完后目标停在第一个检查点，请求人在目标页看得到它在等谁，没有决定的按钮。
 *   2. 工作区所有者（能审批那道门的动作）在「审批中心 → 检查点」里打开它，写理由，选「不同意，停在这里」
 *      （`decide_step_approval`）：目标暂停。
 *   3. 请求人在目标页看到没有通过和理由，用「修订计划」把问题改清楚，提交（`revise_goal`），再点「继续」。
 *   4. 所有者从右上角铃铛的「通知」点进新的问题，选「同意继续」：后面的步骤开始跑。
 *   5. 第二个检查点问的是请求人自己：他在目标页直接「同意继续」，计划剩下的步骤跑完，目标进入验收。
 * 状态覆盖:
 *   - 空: 跳过——CheckpointsTab.test.tsx 覆盖三个筛选各自的空态。
 *   - 错: 不同意要写理由，没写时提交按钮不可用并写着还差什么；内容变了、别人先答了由 CheckpointCard.test.tsx 覆盖。
 *   - 无权限: 第 1 步里请求人不能决定交给别人的检查点，目标页说明在等谁。
 *   - 窄屏: 第 5 步在 390 宽度下走。
 * 成功判据:
 *   - 每次回答都由页面发出、真实内核答复，从页面外读 `get_goal`：不同意之后目标暂停、后面的步骤没有开始；
 *     修订后重新问的是新的问题；两次同意之后后面的步骤才跑完，每个检查点都记着是谁答的。
 *
 * 准备工作在页面外做：所有者发布一个 Worker，请求人提议目标（提议在控制台没有入口，同旅程 ⑪）。步骤由 CI 的假
 * Worker 执行器跑；五个测试按顺序跑，共享同一个目标。
 */

interface CapResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

/** A capability called with an API key from Node — setup and reads, never what the test checks
 *  a person can do. */
async function callAs<T>(page: Page, apiKey: string, name: string, data: unknown): Promise<T> {
  const res = await page.request.post(`/api/cap/${name}`, {
    headers: { authorization: `Bearer ${apiKey}` },
    data,
  });
  const body = (await res.json()) as CapResult;
  if (!body.ok) throw new Error(`capability ${name} failed: ${JSON.stringify(body.error)}`);
  return body.result as T;
}

const RUN = Date.now().toString(36);
const QUESTION = `变更收齐了吗？（${RUN}）`;
const REVISED = `三台主机的变更都收齐了吗？缺 web-3 的话先不要写。（${RUN}）`;
const REASON = '没说清楚是哪几台主机，看不出收没收齐';
const OWN_QUESTION = `报告可以发出去了吗？（${RUN}）`;

let goalRunId = '';

const readGoal = (page: Page) =>
  callAs<GoalDetailWire>(page, SECOND_PRINCIPAL_API_KEY as string, 'get_goal', { goalRunId });

/** The live step under `key`. */
const stepOf = (goal: GoalDetailWire, key: string): StepRunWire | undefined =>
  goal.steps.find((step) => step.stepKey === key && step.supersededInRevision === null);

async function stepReaches(page: Page, key: string, status: StepRunWire['status']): Promise<void> {
  await expect
    .poll(async () => stepOf(await readGoal(page), key)?.status, {
      timeout: 60_000,
      intervals: [500, 1_000],
    })
    .toBe(status);
}

async function openGoal(page: Page): Promise<void> {
  await goToByLabel(page, '目标');
  // A table when the page is wide, a list of cards at 390.
  await page
    .getByRole('main')
    .getByRole('link', { name: new RegExp(RUN) })
    .click({ timeout: 15_000 });
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(RUN) })).toBeVisible({
    timeout: 15_000,
  });
}

const checkpoint = (page: Page, key: string) =>
  page.locator(`[data-testid="goal-step"][data-step-key="${key}"]`);

test.describe('Journey ㉖: 目标停在检查点，由人决定', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(
    !OWNER_API_KEY || !SECOND_PRINCIPAL_API_KEY,
    'set WEB_E2E_API_KEY and WEB_E2E_API_KEY_B (see README.md)',
  );

  test('1. the requester confirms a plan knowing where it will stop, and it stops there', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const owner = OWNER_API_KEY as string;
    const requester = SECOND_PRINCIPAL_API_KEY as string;

    // --- 准备（页面外）: 一个已发布的 Worker，一个替请求人提议的目标 --------------------------
    const draft = await callAs<WorkerDefinitionWire>(page, owner, 'propose_worker_definition', {
      kind: 'worker',
      definition: {
        name: `journey-checkpoint-worker-${RUN}`,
        description: 'Journey 26 fixture Worker: does one step of a goal.',
        systemPrompt: 'You do one step of a goal and report what you did.',
      },
    });
    const worker = { definitionId: draft.id, version: draft.version };
    await callAs(page, owner, 'publish_worker_definition', worker);
    const gates = await callAs<{ items: GatekeeperSummaryWire[] }>(
      page,
      owner,
      'list_gatekeepers',
      {},
    );
    const gate = gates.items[0];
    if (!gate) throw new Error('the CI workspace has no gate');
    const proposed = await callAs<ProposeGoalResultWire>(page, requester, 'propose_goal', {
      statement: `旅程㉖：汇总本周的变更并写成报告（${RUN}）`,
      plan: {
        steps: [
          { key: 'collect', worker, input: { week: 'this' } },
          {
            key: 'complete',
            kind: 'approval',
            prompt: QUESTION,
            approver: { kind: 'gate', gatekeeperId: gate.id },
            timeoutSeconds: 3600,
            dependsOn: ['collect'],
          },
          { key: 'write', worker, dependsOn: ['complete'] },
          {
            key: 'send-out',
            kind: 'approval',
            prompt: OWN_QUESTION,
            approver: { kind: 'requester' },
            timeoutSeconds: 3600,
            dependsOn: ['write'],
          },
          { key: 'publish', worker, dependsOn: ['send-out'] },
        ],
        acceptance: [{ kind: 'requester_confirm', key: 'looks-right', prompt: '报告看过了' }],
      },
      budget: { maxTokens: 100_000, maxSteps: 9, maxRevisions: 3, maxWallClockSeconds: 14_400 },
      idempotencyKey: `journey-26-${RUN}-${test.info().retry}`,
    });
    goalRunId = proposed.goalRunId;

    // --- 1. 确认框写清楚每个检查点 -------------------------------------------------------------
    await loginAsOwner(page, requester);
    await openGoal(page);
    await page.getByRole('button', { name: '确认并开始', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '确认这个目标' });
    await expect(confirm).toContainText(
      `检查点 complete 会问「${QUESTION}」，由你以外、能审批门「${gate.name}」动作的人决定，最多等 1 小时`,
    );
    await expect(confirm).toContainText(
      `检查点 send-out 会问「${OWN_QUESTION}」，由你决定，最多等 1 小时`,
    );
    await confirm.getByRole('radio', { name: /不用目标规划器/ }).check();
    await confirm.getByRole('button', { name: '确认并开始', exact: true }).click();
    await expect(page.getByText('目标已确认，开始执行', { exact: true })).toBeVisible({
      timeout: 15_000,
    });

    // --- 停在第一个检查点：看得到在等谁，自己没有按钮 ------------------------------------------
    await stepReaches(page, 'complete', 'waiting');
    const waiting = checkpoint(page, 'complete').getByTestId('goal-step-checkpoint');
    await expect(waiting).toContainText('你以外', { timeout: 15_000 });
    await expect(page.getByRole('button', { name: '同意继续', exact: true })).toHaveCount(0);
    // Legacy 1234: said at the top of the page and in the list too, not only on the step.
    const whom = `你以外、能审批门「${gate.name}」动作的人决定`;
    await expect(page.getByTestId('goal-checkpoint-waits')).toContainText(
      `检查点「complete」在等${whom}`,
    );
    await goToByLabel(page, '目标');
    await expect(
      page.getByRole('main').getByTestId('goal-row').filter({ hasText: RUN }),
    ).toContainText(`检查点在等${whom}`, { timeout: 15_000 });
    expect(stepOf(await readGoal(page), 'write')?.status).toBe('pending');
  });

  test('2. someone who may approve that gate disagrees, saying why', async ({ page }) => {
    expect(goalRunId, 'test 1 proposed and confirmed the goal').not.toBe('');
    await loginAsOwner(page, OWNER_API_KEY as string);
    await goToByLabel(page, '审批中心');
    await page.getByRole('tab', { name: /^检查点/ }).click();
    await openRow(page.getByTestId('checkpoint-row').filter({ hasText: RUN }));
    const detail = page.getByTestId('checkpoint-detail');
    await expect(detail).toContainText(QUESTION);
    await detail.getByRole('button', { name: '不同意，停在这里', exact: true }).click();
    const answer = page.getByRole('dialog', { name: '不同意，停在这里' });
    const submit = answer.getByRole('button', { name: '不同意，停在这里', exact: true });
    await expect(submit).toBeDisabled();
    await expect(answer).toContainText('还差：');
    await answer.getByRole('textbox', { name: '理由', exact: true }).fill(REASON);
    await submit.click();
    await expect(detail).toContainText('你的回答已经记下', { timeout: 15_000 });

    const after = await readGoal(page);
    expect(after.status).toBe('paused');
    expect(stepOf(after, 'complete')).toMatchObject({
      status: 'failed',
      approval: { status: 'rejected', rejectReason: REASON },
    });
    expect(stepOf(after, 'write')?.status).toBe('pending');
  });

  test('3. the requester reads why, asks more clearly and lets the goal go on', async ({
    page,
  }) => {
    expect(goalRunId, 'test 1 proposed and confirmed the goal').not.toBe('');
    await loginAsOwner(page, SECOND_PRINCIPAL_API_KEY as string);
    await openGoal(page);
    const refused = checkpoint(page, 'complete');
    await expect(refused).toContainText(REASON, { timeout: 15_000 });
    await expect(refused.getByRole('button', { name: '再问一次', exact: true })).toBeVisible();

    await page.getByRole('button', { name: '修订计划…', exact: true }).click();
    const step = page.locator('[data-testid="goal-plan-step"][data-step-key="complete"]');
    const prompt = step.getByRole('textbox', { name: '要问什么', exact: true });
    await expect(prompt).toHaveValue(QUESTION, { timeout: 15_000 });
    await prompt.fill(REVISED);
    await page.getByRole('button', { name: '提交修订…', exact: true }).click();
    const send = page.getByRole('dialog', { name: '提交这次修订' });
    await expect(send).toContainText('改动 complete：改问');
    await send.getByRole('button', { name: '提交修订', exact: true }).click();
    await expect(page.getByText(/^计划已改为第 2 版。目标仍然暂停/)).toBeVisible({
      timeout: 15_000,
    });

    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page
      .getByRole('dialog', { name: '继续这个目标' })
      .getByRole('button', { name: '继续', exact: true })
      .click();
    await stepReaches(page, 'complete', 'waiting');
    const asked = stepOf(await readGoal(page), 'complete');
    expect(asked?.approval).toMatchObject({ status: 'pending', prompt: REVISED });
  });

  test('4. a notification opens the new question; agreeing lets the steps after it run', async ({
    page,
  }) => {
    expect(goalRunId, 'test 1 proposed and confirmed the goal').not.toBe('');
    await loginAsOwner(page, OWNER_API_KEY as string);
    await page.getByRole('button', { name: /^等你决定：/ }).click();
    await page.getByRole('tab', { name: /^通知/ }).click();
    // A notification carries no text of its own (I-NT3), so the question is checked where the row leads;
    // the newest comes first, and that is the question as it was asked again.
    await page
      .getByTestId('decisions-popover')
      .getByTestId('notification-row')
      .filter({ hasText: '有一个检查点等你决定' })
      .first()
      .getByRole('link')
      .click();
    const detail = page.getByTestId('checkpoint-detail');
    await expect(detail).toContainText(REVISED, { timeout: 15_000 });
    await detail.getByRole('button', { name: '同意继续', exact: true }).click();
    const answer = page.getByRole('dialog', { name: '同意继续' });
    await expect(answer).toContainText('不批准任何动作');
    await answer.getByRole('button', { name: '同意继续', exact: true }).click();
    await expect(detail).toContainText('你的回答已经记下', { timeout: 15_000 });
    await stepReaches(page, 'complete', 'succeeded');
    await stepReaches(page, 'write', 'succeeded');
  });

  test('5. the requester answers their own checkpoint on the goal page, at 390 wide', async ({
    page,
  }) => {
    expect(goalRunId, 'test 1 proposed and confirmed the goal').not.toBe('');
    await stepReaches(page, 'send-out', 'waiting');
    await page.setViewportSize({ width: 390, height: 844 });
    await loginAsOwner(page, SECOND_PRINCIPAL_API_KEY as string);
    await openGoal(page);
    const card = page.getByTestId('goal-checkpoint');
    await expect(card).toContainText(OWN_QUESTION, { timeout: 15_000 });
    await expect(page.getByTestId('goal-status')).toContainText('等你决定');
    await card.getByRole('button', { name: '同意继续', exact: true }).click();
    await page
      .getByRole('dialog', { name: '同意继续' })
      .getByRole('button', { name: '同意继续', exact: true })
      .click();
    await stepReaches(page, 'publish', 'succeeded');
    await expect
      .poll(async () => (await readGoal(page)).status, { timeout: 60_000 })
      .toBe('verifying');
    const done = await readGoal(page);
    // Each checkpoint says who answered it: someone else, then the requester.
    const requester = done.onBehalfOf;
    expect(stepOf(done, 'complete')?.approval?.decidedBy?.id).not.toBe(requester);
    expect(stepOf(done, 'send-out')?.approval).toMatchObject({
      status: 'approved',
      decidedBy: { id: requester },
    });
  });
});
