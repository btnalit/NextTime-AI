import type {
  PlatformSettingsWire,
  TriggerDetailWire,
  WorkerDefinitionWire,
} from '@nexttime/shared';
import { ADMIN_INITIAL_PASSWORD, ADMIN_LOGIN, loginAsAdmin } from '../lib/auth.js';
import { openNewChat } from '../lib/chat-stand-ins.js';
import { chatWithTurn } from '../lib/chat-turn.js';
import { signOut } from '../lib/nav.js';
import { withRestore } from '../lib/restore.js';
import { type Page, expect, test } from '../lib/test.js';
import {
  createFreshWorkspace,
  goToByLabel,
  selectOwnedWorkspace,
  signInAsFreshOwner,
} from './helpers.js';

/**
 * Journey ⑳: 入口智能体在对话里提议定时任务，本人在卡片上确认、在定时任务页上拒绝（S11 TR3c，C-006；
 * 设计 §5.5：入口智能体只能提议，成员本人确认才生效）
 *
 * 步骤:
 *   1. 平台管理员在「平台设置」勾上「允许定时任务」，保存（`update_platform_settings`）。
 *   2. 所有者开一个新对话，让入口智能体提议一个定时任务（CI 的假运行时见下）：这一轮结束时对话里有
 *      一张「定时任务提议」卡片，写着它做什么（交给只读 Worker 的那段话）、什么时候运行和接下来几次、
 *      每次只能观察、每次的预算、什么时候前不确认就作废，并说还没有生效（截图，宽屏与 768 宽）。
 *   3. 在卡片上「确认」（`confirm_trigger`，命名卡片读到的第 1 版）：卡片说定时任务已确认、开始生效，
 *      按钮没了，状态是已确认。
 *   4. 再让它提议一个；从这张卡片「打开定时任务」，在定时任务页的「入口智能体提议的定时任务」上
 *      「拒绝」（`reject_trigger`）：页面说提议已拒绝、定时任务作废。
 *   5. 回到对话：第一张卡片是已确认，第二张是已拒绝，都没有按钮。拒绝的那个在定时任务列表的
 *      「已删除」里。
 *   6. 平台管理员回到「平台设置」取消勾选，保存，开关回到关。
 * 状态覆盖:
 *   - 空: 跳过——没有提议时对话里没有卡片；定时任务页没有提议时没有「入口智能体提议…」一节，由
 *     TriggerDetailPage 的组件测试覆盖。
 *   - 错: 跳过——提议在打开后变了（409 illegal_transition）、读不到定时任务（not_found）由
 *     TriggerProposalCard 的组件测试覆盖；开关关着、工作区没有只读 Worker 时提议被拒绝，由内核
 *     fake-trigger-propose 与 proposals 的集成测试覆盖。
 *   - 无权限: 跳过——别人（包括工作区所有者）读到的卡片和页面没有按钮、写着等创建人确认，由
 *     TriggerProposalCard 与 TriggerDetailPage 的组件测试覆盖；内核一侧（只有创建人能确认、拒绝，
 *     人的通道才行）由 proposals 的集成测试覆盖。
 *   - 窄屏: 第 2 步——768 宽度下卡片不横向溢出。
 * 成功判据:
 *   - 提议由内核真实的 `propose_trigger` 写下（入口会话的 Handle），确认与拒绝由页面发出、真实内核
 *     答复，并从页面外读 `get_trigger` 确认真的变了：提议时是 `proposed`、等第 1 版、还没有生效的版本、
 *     只读；确认后生效中、第 1 版、不再等确认、有自己的对话；拒绝后作废（`discarded`）。
 *   - 审计（`audit_query`）里提议经由入口智能体（`entry_agent`），确认、拒绝经由本人（`person`）。
 *
 * 准备工作在页面外做，不算控制台操作：所有者发布一个 Worker（只读的一段话交给它做；旅程 ⑲ 在控制台
 * 里建过一段话的定时任务）。入口智能体的提议由 CI 的假运行时代为发出：消息里带
 * `FAKE_TRIGGER_PROPOSE_MARKER` 时，内核的 `main()` 在 `FAKE_INVOKE_WORKER=1` 下接好的钩子以这个人的
 * 入口会话签一个 Handle，走真实的 `propose_trigger`（packages/kernel/src/fake-trigger-propose.ts）；
 * 标记之后的那段话就是提议交给只读 Worker 的话，时间表固定为每年一次（`0 3 1 1 *`，旅程里不会到点）。
 * 只有页面发出的调用才算数（`lib/test.ts`），准备和核对都从 Node 调。平台开关是全平台的：旅程失败时
 * 也由 `withRestore` 以平台管理员关上它。
 */

// `packages/kernel/src/application/host-bridge/fake-runtime.ts`'s `FAKE_TRIGGER_PROPOSE_MARKER`.
const FAKE_TRIGGER_PROPOSE_MARKER = '__nexttime_fake_trigger_propose__';

const RUN = Date.now().toString(36);
const WORKER = `journey20-worker-${RUN}`;
const SENTENCE = `看一下各主机的磁盘使用，超过 80% 的列出来（${RUN}）`;
const SECOND_SENTENCE = `每年清点一次没人用的数据卷（${RUN}）`;

interface CapResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

/** A capability called as the signed-in (cookie) user from Node — setup and reads only. */
async function callCap<T>(page: Page, name: string, data: unknown): Promise<T> {
  const res = await page.request.post(`/api/cap/${name}`, {
    headers: { 'x-requested-with': 'nexttime' },
    data,
  });
  const body = (await res.json()) as CapResult;
  if (!body.ok) throw new Error(`capability ${name} failed: ${JSON.stringify(body.error)}`);
  return body.result as T;
}

async function signedOut(page: Page): Promise<void> {
  await signOut(page);
  await expect(page.getByRole('button', { name: '登录', exact: true }).first()).toBeVisible();
}

/** 「平台设置」's 「允许定时任务」, ticked or not, saved — the platform administrator is signed in. */
async function setTriggersSwitch(page: Page, on: boolean): Promise<void> {
  await goToByLabel(page, '平台设置');
  const allow = page.getByRole('checkbox', { name: '允许定时任务', exact: true });
  await expect(allow).toBeVisible({ timeout: 15_000 });
  await allow.setChecked(on);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByTestId('platform-settings-saved')).toBeVisible({ timeout: 15_000 });
  const settings = await callCap<PlatformSettingsWire>(page, 'get_platform_settings', {});
  expect(settings.triggersEnabled).toBe(on);
}

/** Asks the entry agent for a scheduled task and waits for its Turn — the `turns`-th in this
 *  chat — to end. The chat header has one badge, the latest Turn's, which already reads
 *  completed from the Turn before; so the wait is for this Turn's own reply (the fake runtime's
 *  one assistant message a Turn, written just before the Turn ends) and then for the badge. */
async function askForProposal(page: Page, sentence: string, turns: number): Promise<void> {
  await page.getByPlaceholder('输入消息…').fill(`${FAKE_TRIGGER_PROPOSE_MARKER} ${sentence}`);
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.locator('.message-assistant')).toHaveCount(turns, { timeout: 30_000 });
  await expect(chatWithTurn(page, 'completed')).toBeVisible({
    timeout: 30_000,
  });
}

/** The actions on `trigger`'s audit rows, with what each came through. */
async function auditedActions(page: Page, triggerId: string): Promise<string[]> {
  const { items } = await callCap<{ items: { action: string; actingThrough: string | null }[] }>(
    page,
    'audit_query',
    { filter: { resourceType: 'trigger', resourceId: triggerId, excludeReads: true }, limit: 50 },
  );
  return items.map((item) => `${item.action} ${item.actingThrough}`);
}

test.describe('Journey ⑳: 入口智能体提议定时任务', () => {
  test.skip(
    !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
    'set WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD (see README.md)',
  );

  test('the entry agent proposes a scheduled task in the conversation; its person confirms one on the card and turns another down on its page', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // --- 0. 全新工作区 + 它的所有者（平台管理员仍登录着） -----------------------------------------
    const { ownerLogin, ownerTemporaryPassword } = await createFreshWorkspace(page);

    let switchedOff = false;
    await withRestore(
      async () => {
        // --- 1. 平台管理员打开定时任务（在 withRestore 里：打开后哪一步失败，都由它关上）------------
        await setTriggersSwitch(page, true);

        // --- 准备（页面外）: 工作区的只读 Worker -------------------------------------------------
        await signedOut(page);
        await signInAsFreshOwner(page, ownerLogin, ownerTemporaryPassword);
        await selectOwnedWorkspace(page);
        const worker = await callCap<WorkerDefinitionWire>(page, 'propose_worker_definition', {
          kind: 'worker',
          definition: {
            name: WORKER,
            description: 'Journey ⑳ fixture Worker: reads and reports for a scheduled task.',
            systemPrompt: 'You look, you do not change anything, and you report what you saw.',
          },
        });
        await callCap(page, 'publish_worker_definition', {
          definitionId: worker.id,
          version: worker.version,
        });
        const read = (triggerId: string) =>
          callCap<TriggerDetailWire>(page, 'get_trigger', { triggerId });

        // --- 2. 入口智能体在新对话里提议一个定时任务 ---------------------------------------------
        await openNewChat(page);
        await askForProposal(page, SENTENCE, 1);
        const chatUrl = page.url();
        const cards = page.getByTestId('trigger-proposal-card');
        await expect(cards).toHaveCount(1, { timeout: 15_000 });
        const card = cards.first();
        await expect(card).toHaveAttribute('data-status', 'proposed');
        await expect(card).toHaveAttribute('data-revision', '1');
        const firstId = (await card.getAttribute('data-trigger-id')) ?? '';
        expect(firstId).not.toBe('');
        await expect(card.getByTestId('trigger-proposal-name')).toHaveText(/^CI scheduled task /, {
          timeout: 15_000,
        });
        const summary = card.getByTestId('trigger-proposal-card-summary');
        await expect(summary.getByTestId('trigger-proposal-card-summary-action')).toContainText(
          SENTENCE,
        );
        await expect(summary.getByTestId('trigger-proposal-card-summary-action')).toContainText(
          '把一段话交给只读 Worker：',
        );
        await expect(summary.getByTestId('trigger-proposal-card-summary-schedule')).toContainText(
          'UTC',
        );
        // The kernel's next times for the proposed schedule, in its own zone.
        await expect(summary.getByTestId('trigger-proposal-card-summary-next')).toContainText(
          /\d{4}-01-01 03:00/,
          { timeout: 15_000 },
        );
        await expect(summary.getByTestId('trigger-proposal-card-summary-readOnly')).toHaveText(
          /^是/,
        );
        await expect(summary.getByTestId('trigger-proposal-card-summary-budget')).toContainText(
          'token',
        );
        await expect(summary.getByTestId('trigger-proposal-card-summary-expires')).toContainText(
          '前不确认就作废',
        );
        await expect(card.getByTestId('trigger-proposal-awaits')).toContainText('还没有生效');
        // What the kernel wrote: proposed, nothing in force, waiting for revision 1, read-only.
        expect(await read(firstId)).toMatchObject({
          status: 'proposed',
          revision: null,
          pendingRevision: 1,
          readOnly: true,
          action: { kind: 'prompt', text: SENTENCE },
          chatId: null,
        });
        await card.screenshot({ path: 'test-results/review/journey20-proposal-card.png' });

        // 窄屏：卡片在 768 宽度下不横向溢出。
        await page.setViewportSize({ width: 768, height: 900 });
        await expect(card.getByTestId('trigger-proposal-card-confirm')).toBeVisible();
        const overflow = await card.evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        await card.screenshot({ path: 'test-results/review/journey20-proposal-card-768.png' });
        await page.setViewportSize({ width: 1440, height: 900 });

        // --- 3. 在卡片上确认 --------------------------------------------------------------------
        await card.getByRole('button', { name: '确认', exact: true }).click();
        const confirmDialog = page.getByRole('dialog', { name: '确认这个定时任务' });
        await expect(confirmDialog).toBeVisible();
        await confirmDialog.getByRole('button', { name: '确认', exact: true }).click();
        await expect(confirmDialog).toBeHidden({ timeout: 15_000 });
        await expect(card.getByTestId('trigger-proposal-done')).toContainText(
          '定时任务已确认，开始生效',
          { timeout: 15_000 },
        );
        await expect(card).toHaveAttribute('data-status', 'confirmed', { timeout: 15_000 });
        await expect(card.getByTestId('trigger-proposal-card-actions')).toHaveCount(0);
        await expect(card.getByTestId('trigger-proposal-decided')).toHaveText(/^创建人已确认/);
        const confirmed = await read(firstId);
        expect(confirmed).toMatchObject({ status: 'active', revision: 1, pendingRevision: null });
        expect(confirmed.chatId).not.toBeNull();

        // --- 4. 再提议一个，在定时任务页上拒绝 ---------------------------------------------------
        await askForProposal(page, SECOND_SENTENCE, 2);
        await expect(cards).toHaveCount(2, { timeout: 15_000 });
        const second = cards.last();
        await expect(second).toHaveAttribute('data-status', 'proposed');
        const secondId = (await second.getAttribute('data-trigger-id')) ?? '';
        expect(secondId).not.toBe('');
        expect(secondId).not.toBe(firstId);
        // The card shows a general title until it has read the scheduled task: wait for the name.
        await expect(second.getByTestId('trigger-proposal-name')).toHaveText(
          /^CI scheduled task /,
          { timeout: 15_000 },
        );
        const secondName = await second.getByTestId('trigger-proposal-name').textContent();
        await second.getByRole('link', { name: '打开定时任务', exact: true }).click();
        await expect(page.getByRole('heading', { level: 1, name: secondName ?? '' })).toBeVisible({
          timeout: 15_000,
        });
        const panel = page.getByTestId('trigger-proposal');
        await expect(panel).toBeVisible();
        await expect(panel.getByTestId('trigger-proposal-intro')).toContainText('等你确认');
        await panel.getByRole('button', { name: '拒绝', exact: true }).click();
        const rejectDialog = page.getByRole('dialog', { name: '拒绝这份提议' });
        await expect(rejectDialog).toBeVisible();
        await rejectDialog.getByRole('button', { name: '拒绝', exact: true }).click();
        await expect(rejectDialog).toBeHidden({ timeout: 15_000 });
        await expect(page.getByTestId('trigger-op-done')).toContainText(
          '提议已拒绝，定时任务作废',
          { timeout: 15_000 },
        );
        await expect(page.getByTestId('trigger-proposal')).toHaveCount(0, { timeout: 15_000 });
        expect(await read(secondId)).toMatchObject({
          status: 'discarded',
          revision: null,
          pendingRevision: null,
        });

        // --- 5. 回到对话：两张卡片都写着结果；拒绝的那个在「已删除」里 -------------------------
        await page.goto(chatUrl);
        await expect(cards).toHaveCount(2, { timeout: 15_000 });
        await expect(cards.first()).toHaveAttribute('data-status', 'confirmed', {
          timeout: 15_000,
        });
        await expect(cards.last()).toHaveAttribute('data-status', 'rejected', { timeout: 15_000 });
        await expect(cards.last().getByTestId('trigger-proposal-decided')).toHaveText(
          /^创建人拒绝了这份提议/,
        );
        await expect(page.getByTestId('trigger-proposal-card-actions')).toHaveCount(0);

        await goToByLabel(page, '任务与定时');
        await page
          .getByRole('tablist', { name: '任务' })
          .getByRole('tab', { name: '定时任务', exact: true })
          .click();
        await page
          .getByRole('tablist', { name: '按状态筛选定时任务' })
          .getByRole('tab', { name: '已删除', exact: true })
          .click();
        await expect(
          page.getByTestId('trigger-row').filter({ hasText: secondName ?? '' }),
        ).toHaveCount(1, { timeout: 15_000 });

        // The agent proposed; the person decided.
        expect(await auditedActions(page, firstId)).toEqual(
          expect.arrayContaining(['trigger.propose entry_agent', 'trigger.confirm person']),
        );
        expect(await auditedActions(page, secondId)).toEqual(
          expect.arrayContaining(['trigger.propose entry_agent', 'trigger.reject person']),
        );
        await signedOut(page);

        // --- 6. 平台管理员关上开关 -------------------------------------------------------------
        await loginAsAdmin(page);
        await setTriggersSwitch(page, false);
        switchedOff = true;
      },
      async () => {
        if (switchedOff) return;
        await signOut(page).catch(() => undefined);
        await loginAsAdmin(page);
        await callCap(page, 'update_platform_settings', { triggersEnabled: false });
      },
    );
  });
});
