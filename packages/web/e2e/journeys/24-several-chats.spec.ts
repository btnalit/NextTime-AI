import { ADMIN_INITIAL_PASSWORD, ADMIN_LOGIN, OWNER_API_KEY } from '../lib/auth.js';
import { chatWithTurn } from '../lib/chat-turn.js';
import { newChatButton } from '../lib/nav.js';
import { type Page, expect, test } from '../lib/test.js';
import { asAdmin, asOwner, goToByLabel } from './helpers.js';

/**
 * Journey ㉔: 同一个人开几个对话同时发消息，每个对话都有自己的回复（遗留 1180）
 *
 * 步骤（入口智能体一遍，管理员智能体一遍）:
 *   1. 开三个对话。
 *   2. 第一个对话发一条要答一会儿的消息，不等它答完，在第二个、第三个对话里各发一条。
 *   3. 第一个对话在答；第二个、第三个对话写着「排队中」，对话列表里也标着。
 *   4. 刷新第三个对话：「排队中」还在（排队状态在内核里，不在页面里）。
 *   5. 什么也不做：三个对话依次答完，每个对话里只有自己那条消息的回复。
 *   6. 再来一次，这次在排队的对话里点「取消排队」：这一轮停下，不会再有回复；在答的那个对话不受影响；
 *      取消之后在同一个对话里接着发，照常有回复。
 *
 * 标记: 假运行时默认立刻回显，看不到排队。提示里有 `FAKE_SLOW_MARKER` 时它等几秒再回显
 *   （`packages/kernel/src/application/host-bridge/fake-runtime.ts`），别的什么也不变；只有假运行时
 *   认它（`scripts/guards/fake-markers.mjs`）。排队、开始、停止、推送和历史都是内核的真实代码路径；
 *   一个容器一次只跑一轮这条约束由真的 agent-host 执行，由 staging 验收的同名场景覆盖。
 *
 * 状态覆盖:
 *   - 空: 刚开的对话没有消息（步骤 1）。
 *   - 错: 没有回复的那一轮写明是被停下的（步骤 6），不是一片空白。
 *   - 无权限: 跳过——对话和排队都是本人自己的，别的旅程覆盖谁能看到别人的对话。
 *   - 窄屏: 步骤 6 在 768px 下做，「排队中」和「取消排队」都在。
 *
 * 成功判据:
 *   - 同一个人在几个对话里同时发的消息，一条不丢，每条都有回复，回复不串到别的对话。
 *   - 等的时候页面说清楚在等什么、不用重发，也能不等了。
 */

// `packages/kernel/src/application/host-bridge/fake-runtime.ts`'s `FAKE_SLOW_MARKER`: a plain
// string, not imported across packages (as `09-admin-agent.spec.ts` keeps its marker).
const FAKE_SLOW_MARKER = '__nexttime_fake_slow__';

type AgentKind = 'entry' | 'admin_agent';

/** 开一个对话，回到它的地址。 */
async function newChat(page: Page, kind: AgentKind): Promise<string> {
  await goToByLabel(page, '对话');
  const before = page.url();
  await (kind === 'admin_agent'
    ? page.getByRole('button', { name: '新管理员对话' })
    : newChatButton(page)
  ).click();
  await expect(page.getByTestId('chat-title')).toBeVisible();
  await expect.poll(() => page.url()).not.toBe(before);
  await expect(page.locator('.message-user')).toHaveCount(0);
  return page.url();
}

/** 到这个对话里发一条消息，看到它落进对话。 */
async function sendIn(page: Page, url: string, text: string): Promise<void> {
  await page.goto(url);
  await expect(page.getByTestId('ws-status')).toHaveAttribute('data-status', 'connected');
  await page.getByPlaceholder('输入消息…').fill(text);
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.locator('.message-user .message-text').last()).toHaveText(text);
}

async function expectWaiting(page: Page): Promise<void> {
  await expect(page.getByTestId('chat-queued')).toContainText('答完后自动开始，不用重发');
  await expect(page.locator('.turn-badge[data-status="queued"]')).toHaveText('排队中');
}

/** 这个对话里最后一轮答完了，回复是对 `text` 的回显，也只有 `replies` 条回复。 */
async function expectOwnReply(
  page: Page,
  url: string,
  text: string,
  others: readonly string[],
  replies = 1,
): Promise<void> {
  await page.goto(url);
  const answers = page.locator('.message-assistant .message-text');
  await expect(answers).toHaveCount(replies, { timeout: 45_000 });
  await expect(answers.last()).toContainText(text);
  for (const other of others) await expect(page.locator('.chat-thread')).not.toContainText(other);
  // 没有还在答、还在等的。
  await expect(page.locator('.turn-badge[data-status="running"]')).toHaveCount(0);
  await expect(page.locator('.turn-badge[data-status="queued"]')).toHaveCount(0);
  await expect(page.getByTestId('chat-queued')).toHaveCount(0);
}

async function severalChatsAtOnce(page: Page, kind: AgentKind): Promise<void> {
  const tag = Date.now().toString(36);
  const [first, second, third] = [`甲-${tag}`, `乙-${tag}`, `丙-${tag}`];

  // --- 1、2. 三个对话，各发一条，第一条要答一会儿 -----------------------------------------------
  const a = await newChat(page, kind);
  const b = await newChat(page, kind);
  const c = await newChat(page, kind);
  expect(new Set([a, b, c]).size).toBe(3);
  await sendIn(page, a, `${FAKE_SLOW_MARKER} ${first}`);
  await expect(page.locator('.turn-badge[data-status="running"]')).toBeVisible();
  await sendIn(page, b, second);
  // --- 3. 在等的说在等 ------------------------------------------------------------------------
  await expectWaiting(page);
  await sendIn(page, c, third);
  await expectWaiting(page);
  // --- 4. 刷新后还在等 ------------------------------------------------------------------------
  await page.reload();
  await expectWaiting(page);
  await goToByLabel(page, '对话');
  const rows = page.getByTestId('chat-row');
  await expect(rows.filter({ hasText: second }).getByTestId('chat-queued-chip')).toHaveText(
    '排队中',
  );
  await expect(rows.filter({ hasText: third }).getByTestId('chat-queued-chip')).toHaveText(
    '排队中',
  );
  await expect(rows.filter({ hasText: first }).getByTestId('chat-running-chip')).toBeVisible();

  // --- 5. 不用再做什么：每个对话都有自己的回复 --------------------------------------------------
  await expectOwnReply(page, c, third, [first, second]);
  await expectOwnReply(page, b, second, [first, third]);
  await expectOwnReply(page, a, first, [second, third]);

  // --- 6. 不等了：取消排队，窄屏 --------------------------------------------------------------
  await page.setViewportSize({ width: 768, height: 900 });
  const [again, dropped, after] = [`丁-${tag}`, `戊-${tag}`, `己-${tag}`];
  await sendIn(page, a, `${FAKE_SLOW_MARKER} ${again}`);
  await sendIn(page, b, dropped);
  await expectWaiting(page);
  await page.getByRole('button', { name: '取消排队' }).click();
  await expect(page.getByTestId('chat-queued')).toHaveCount(0);
  await expect(chatWithTurn(page, 'interrupted')).toBeVisible();
  await expectOwnReply(page, a, again, [second, third, dropped], 2);
  // 第一个对话答完了，取消的那条仍然没有回复；接着发照常有。
  await sendIn(page, b, after);
  await expectOwnReply(page, b, after, [first, third, again], 2);
  await expect(page.locator('.message-assistant .message-text').last()).not.toContainText(dropped);
}

test.describe('Journey ㉔: 同一个人开几个对话同时发消息', () => {
  test('entry agent: every chat gets its own reply, the later ones wait and say so', async ({
    page,
  }) => {
    test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY (see README.md)');
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await asOwner(page);
    await severalChatsAtOnce(page, 'entry');
  });

  test('admin agent: every chat gets its own reply, the later ones wait and say so', async ({
    page,
  }) => {
    test.skip(
      !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
      'set WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD (see README.md)',
    );
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await asAdmin(page);

    // 平台管理员自己的试验工作区（同旅程 ⑨ 的步骤 1、2）；卡片上「打开管理员对话」切过去。
    const trialName = `journey-queue-${Date.now().toString(36)}`;
    await goToByLabel(page, '管理员智能体');
    await page.getByRole('link', { name: '新建试验工作区' }).click();
    const createDrawer = page.getByTestId('create-workspace-drawer');
    await expect(createDrawer.getByTestId('create-workspace-form')).toBeVisible();
    await createDrawer.getByRole('textbox', { name: '名称' }).fill(trialName);
    await expect(createDrawer.getByTestId('create-workspace-owner')).toHaveValue(
      new RegExp(`^${ADMIN_LOGIN} — `),
      { timeout: 15_000 },
    );
    await createDrawer.getByRole('button', { name: '创建', exact: true }).click();
    const card = page.getByTestId('admin-agent-workspace').filter({ hasText: trialName });
    await expect(card).toHaveAttribute('data-focused', 'true', { timeout: 20_000 });
    await card.getByRole('button', { name: '打开管理员对话' }).click();
    await expect(page.getByTestId('chat-header-admin-agent')).toBeVisible({ timeout: 20_000 });

    await severalChatsAtOnce(page, 'admin_agent');
  });
});
