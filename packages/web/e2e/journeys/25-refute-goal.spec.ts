import type { GoalDetailWire, ProposeGoalResultWire, WorkerDefinitionWire } from '@nexttime/shared';
import { OWNER_API_KEY, loginAsOwner } from '../lib/auth.js';
import { type Page, expect, test } from '../lib/test.js';
import { SECOND_PRINCIPAL_API_KEY, goToByLabel } from './helpers.js';

/**
 * Journey ㉕: 达成的目标事后标为没达成，再撤回（RS3，docs/goal-refutation-design-2026-12-23.md §6）
 *
 * 步骤:
 *   1. 请求人在「目标」里打开自己一个已经达成的目标，点「标为没达成…」，选原因、写理由，提交
 *      （`refute_goal`）；页面上原来的「达成」还在，旁边多了标记和一块记录；回到列表，那一行也有标记。
 *   2. 工作区所有者打开同一个目标：看得到标记、原因和理由，没有「标为没达成…」也没有「撤回标记」。
 *   3. 请求人撤回标记（`withdraw_goal_refutation`）：标记没了，撤回的那条收在「已撤回的 1 条」里，又可以再标。
 * 状态覆盖:
 *   - 空: 没选原因、没写理由时提交按钮不可用，旁边写着「还差：…」。
 *   - 错: 理由里有像凭据的写法，内核拒绝（400），框里说清楚、写过的理由还在；改掉再提交就成。
 *   - 无权限: 所有者看别人的目标，只读。
 *   - 窄屏: 第 3 步在 390 宽度下走。
 * 成功判据:
 *   - 两个写操作都由真实内核答复，从页面外读 `get_goal`：结果始终是 achieved，`refutation` 先有、后空，
 *     `refutations` 里那一条带着撤回备注。
 *
 * 准备工作在页面外做：所有者发布一个 Worker，请求人提议目标、确认、确认达成（这几步旅程 ⑪、⑯ 走过或
 * 用同样的办法准备）。步骤由 CI 的假 Worker 执行器跑。三个测试按顺序跑，共享同一个目标。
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
const REASON = '两台主机还在用旧证书，第二天才发现';
const NOTE = '看错了主机，其实都换好了';

let goalRunId = '';

const readGoal = (page: Page) =>
  callAs<GoalDetailWire>(page, SECOND_PRINCIPAL_API_KEY as string, 'get_goal', { goalRunId });

async function goalReaches(page: Page, status: GoalDetailWire['status']): Promise<void> {
  await expect
    .poll(async () => (await readGoal(page)).status, { timeout: 60_000, intervals: [500, 1_000] })
    .toBe(status);
}

const goalRow = (page: Page) =>
  page.getByRole('list', { name: 'Goals' }).getByRole('button', { name: new RegExp(RUN) });

async function openGoal(page: Page): Promise<void> {
  await goToByLabel(page, '目标');
  await goalRow(page).click({ timeout: 15_000 });
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(RUN) })).toBeVisible({
    timeout: 15_000,
  });
}

test.describe('Journey ㉕: 达成的目标事后标为没达成，再撤回', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(
    !OWNER_API_KEY || !SECOND_PRINCIPAL_API_KEY,
    'set WEB_E2E_API_KEY and WEB_E2E_API_KEY_B (see README.md)',
  );

  test('1. the requester marks their achieved goal as not achieved', async ({ page }) => {
    test.setTimeout(120_000);
    const owner = OWNER_API_KEY as string;
    const requester = SECOND_PRINCIPAL_API_KEY as string;

    // --- 准备（页面外）: 请求人的一个已经达成的目标 --------------------------------------------
    const draft = await callAs<WorkerDefinitionWire>(page, owner, 'propose_worker_definition', {
      kind: 'worker',
      definition: {
        name: `journey-refute-worker-${RUN}`,
        description: 'Journey 25 fixture Worker: does one step of a goal.',
        systemPrompt: 'You do one step of a goal and report what you did.',
      },
    });
    const worker = { definitionId: draft.id, version: draft.version };
    await callAs(page, owner, 'publish_worker_definition', worker);
    const proposed = await callAs<ProposeGoalResultWire>(page, requester, 'propose_goal', {
      statement: `旅程㉕：把三台主机的证书换成新签发的（${RUN}）`,
      plan: {
        steps: [{ key: 'replace', worker, input: { hosts: 3 } }],
        acceptance: [{ kind: 'requester_confirm', key: 'replaced', prompt: '三台都换好了' }],
      },
      budget: { maxTokens: 100_000, maxSteps: 5, maxRevisions: 3, maxWallClockSeconds: 3600 },
      idempotencyKey: `journey-25-${RUN}-${test.info().retry}`,
    });
    goalRunId = proposed.goalRunId;
    await callAs(page, requester, 'confirm_goal', { goalRunId, revision: 1 });
    await goalReaches(page, 'verifying');
    await callAs(page, requester, 'confirm_goal_acceptance', { goalRunId, checkKey: 'replaced' });
    await goalReaches(page, 'completed');

    // --- 空: 没填完不能提交 --------------------------------------------------------------------
    await loginAsOwner(page, requester);
    await openGoal(page);
    await page.getByRole('button', { name: '标为没达成…', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '把这个目标标为没达成' });
    await expect(dialog).toContainText('原来的结论不会改');
    const submit = dialog.getByRole('button', { name: '标为没达成', exact: true });
    await expect(submit).toBeDisabled();
    await expect(dialog).toContainText('还差：选择原因、填写理由');
    await dialog.getByRole('radio', { name: /^结束时就不对/ }).check();
    await expect(dialog).toContainText('还差：填写理由');

    // --- 错: 像凭据的理由被拒，写过的还在 -------------------------------------------------------
    const reason = dialog.getByRole('textbox', { name: '理由', exact: true });
    const refused = '登录时用了 password=Hunter2-correct-horse 才看到';
    await reason.fill(refused);
    await submit.click();
    await expect(dialog.getByTestId('confirm-error')).toContainText('理由里有像凭据的写法', {
      timeout: 15_000,
    });
    await expect(reason).toHaveValue(refused);
    expect((await readGoal(page)).refutations).toEqual([]);

    // --- 1. 改掉再提交 ------------------------------------------------------------------------
    await reason.fill(REASON);
    await submit.click();
    const said = page.getByText(/^已标为没达成。原来的结论不变/);
    await expect(said).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: '标为没达成…', exact: true })).toHaveCount(0);
    // The button went away with what it did: the keyboard is on the message, not lost.
    await expect(page.locator('output:focus')).toContainText('已标为没达成');
    const status = page.getByTestId('goal-status');
    await expect(status).toContainText('达成');
    await expect(status).toContainText('事后标为没达成');
    const record = page.getByTestId('goal-refutation');
    await expect(record).toContainText('结束时就不对');
    await expect(record).toContainText(REASON);

    const marked = await readGoal(page);
    expect(marked.outcome).toBe('achieved');
    expect(marked.refutation).toMatchObject({ cause: 'wrong_at_completion', reason: REASON });

    await goToByLabel(page, '目标');
    await expect(goalRow(page)).toContainText('事后标为没达成', { timeout: 15_000 });
  });

  test('2. an owner reads the mark on someone else’s goal, and cannot touch it', async ({
    page,
  }) => {
    expect(goalRunId, 'test 1 marked the goal').not.toBe('');
    await loginAsOwner(page, OWNER_API_KEY as string);
    await openGoal(page);
    await expect(page.getByTestId('goal-refutation')).toContainText(REASON, { timeout: 15_000 });
    await expect(page.getByRole('button', { name: '标为没达成…', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '撤回标记', exact: true })).toHaveCount(0);
  });

  test('3. the requester withdraws the mark, on a phone', async ({ page }) => {
    expect(goalRunId, 'test 1 marked the goal').not.toBe('');
    await loginAsOwner(page, SECOND_PRINCIPAL_API_KEY as string);
    await openGoal(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '撤回标记', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '撤回「没达成」标记' });
    await dialog.getByRole('textbox', { name: '备注', exact: true }).fill(NOTE);
    await dialog.getByRole('button', { name: '撤回标记', exact: true }).click();
    await expect(page.getByText(/^已撤回「没达成」标记/)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('output:focus')).toContainText('已撤回');
    await expect(page.getByTestId('goal-status')).not.toContainText('事后标为没达成');
    await page.getByText('已撤回的 1 条', { exact: true }).click();
    const withdrawn = page.getByTestId('goal-refutation-withdrawn-item');
    await expect(withdrawn).toContainText(REASON);
    await expect(withdrawn).toContainText(NOTE);
    await expect(page.getByRole('button', { name: '标为没达成…', exact: true })).toBeVisible();

    const after = await readGoal(page);
    expect(after.outcome).toBe('achieved');
    expect(after.refutation).toBeNull();
    expect(after.refutations).toHaveLength(1);
    expect(after.refutations[0]?.withdrawalNote).toBe(NOTE);
  });
});
