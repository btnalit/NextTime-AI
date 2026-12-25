import type { AttachmentWire, PlatformSettingsWire } from '@nexttime/shared';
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
 * Journey ㉑: 在对话里带文件给入口智能体（S11 AT，C-005；设计 4.13、4.14）
 *
 * 步骤:
 *   1. 平台管理员在「平台设置」勾上「允许对话附件」，保存（`update_platform_settings`）。
 *   2. 所有者开一个新对话，用输入框旁的「附加文件」一次选两个文本文件：一个是普通笔记，一个第 3 行像是
 *      带着密钥（假值）。两个都出现在输入框上方：笔记检查完写「可以发送」；另一个写「被拒」，说像是有
 *      密钥或密码、在第 3 行，不显示那一行（截图，宽屏与 768 宽）。
 *   3. 被拒的那个「不带上」，它从输入框上方消失。写一句话，发送：消息下面列着笔记，文件名是下载链接；
 *      入口智能体这一轮的回答里有笔记的正文（CI 的假运行时把收到的提示词原样回显），这一轮下面写着
 *      「读取了 <笔记>」。下载链接拿到的就是上传的字节。
 *   4. 打开对话头上的「附件」：两个文件都在，笔记「已发送」、文件名是下载链接，另一个「被拒」并写着
 *      原因、没有下载链接。「移除」笔记，确认：这一行变成「已移除」。用面板自己的「关闭」关上它（手机宽度
 *      下没有 Esc 也点不到面板外），消息下面变成「已移除的文件」。
 *   5. 平台管理员回到「平台设置」取消勾选，保存，开关回到关。
 * 状态覆盖:
 *   - 空: 跳过——没有文件时输入框上方没有文件区、对话头没有「附件」按钮，由 ChatAttachments 的组件测试
 *     覆盖。
 *   - 错: 第 2 步（检查后被拒、原因和行号）；上传本身被拒（类型、大小、个数、配额、文件名）由
 *     ChatAttachments 与 lib/attachments 的单测覆盖，内核一侧由 attachment-route 与 attachment-reads 的
 *     集成测试覆盖。
 *   - 无权限: 跳过——别人上传的文件没有下载链接、工作区所有者只能移除，由 ChatAttachments 的组件测试
 *     覆盖；内核一侧（只有上传人能下载、读）由 attachment-route 与 attachment-reads 的集成测试覆盖。
 *   - 窄屏: 第 2 步——768 宽度下输入框上方的文件区不横向溢出。
 * 成功判据:
 *   - 上传、发送、移除都由页面发出、真实内核答复，并从页面外读 `list_chat_attachments` 确认：笔记就绪后
 *     随这条消息发出，移除后是 `removed`；另一个是 `rejected`，原因 `credential_suspected`、第 3 行，
 *     读到的列表里没有那个假密钥。
 *   - 下载的回答是附件（`Content-Disposition: attachment`），字节与上传的相同。
 *
 * 只有页面发出的调用才算数（`lib/test.ts`），核对从 Node 调。平台开关是全平台的：旅程失败时也由
 * `withRestore` 以平台管理员关上它。
 */

const RUN = Date.now().toString(36);
const NOTES = `journey21-notes-${RUN}.txt`;
const KEYS = `journey21-keys-${RUN}.txt`;
// A line only this run's notes hold: the agent's echo carries it back.
const NOTES_LINE = `机房 B 的三台交换机在周五晚上换固件（${RUN}）`;
const NOTES_TEXT = `周会记录\n${NOTES_LINE}\n换完之后核对一遍端口状态。\n`;
// Every value here is fake; the prefix is put together so no scanner reads this file as a key.
const FAKE_KEY = `${'gh'}p_abcdefghijklmnopqrstuvwxyz0123`;
const KEYS_TEXT = `部署笔记\n先登录跳板机\ntoken: ${FAKE_KEY}\n`;
const SENTENCE = `帮我看看这份周会记录要提醒谁（${RUN}）`;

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

/** 「平台设置」's 「允许对话附件」, ticked or not, saved — the platform administrator is signed in. */
async function setAttachmentsSwitch(page: Page, on: boolean): Promise<void> {
  await goToByLabel(page, '平台设置');
  const allow = page.getByRole('checkbox', { name: '允许对话附件', exact: true });
  await expect(allow).toBeVisible({ timeout: 15_000 });
  await allow.setChecked(on);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByTestId('platform-settings-saved')).toBeVisible({ timeout: 15_000 });
  const settings = await callCap<PlatformSettingsWire>(page, 'get_platform_settings', {});
  expect(settings.attachmentsEnabled).toBe(on);
}

/** The id of the chat the page shows (`#/work/chats/<id>`). */
function chatIdOf(page: Page): string {
  const match = /#\/work\/chats\/([^/?#]+)/.exec(page.url());
  if (!match?.[1]) throw new Error(`not on a chat: ${page.url()}`);
  return decodeURIComponent(match[1]);
}

async function chatFiles(page: Page, chatId: string): Promise<AttachmentWire[]> {
  const { items } = await callCap<{ items: AttachmentWire[] }>(page, 'list_chat_attachments', {
    chatId,
  });
  return items;
}

test.describe('Journey ㉑: 在对话里带文件给入口智能体', () => {
  test.skip(
    !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
    'set WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD (see README.md)',
  );

  test('a member sends a checked text file to the entry agent, sees what it read, downloads it and removes it; a file that holds a key is stopped', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // --- 0. 全新工作区 + 它的所有者（平台管理员仍登录着） -------------------------------------------
    const { ownerLogin, ownerTemporaryPassword } = await createFreshWorkspace(page);

    let switchedOff = false;
    await withRestore(
      async () => {
        // --- 1. 平台管理员打开对话附件（在 withRestore 里：打开后哪一步失败，都由它关上）--------------
        await setAttachmentsSwitch(page, true);
        await signedOut(page);
        await signInAsFreshOwner(page, ownerLogin, ownerTemporaryPassword);
        await selectOwnedWorkspace(page);

        // --- 2. 新对话里一次选两个文件 --------------------------------------------------------------
        await openNewChat(page);
        const attach = page.getByRole('button', { name: '附加文件' });
        await expect(attach).toBeEnabled({ timeout: 15_000 });
        const chooser = page.waitForEvent('filechooser');
        await attach.click();
        await (await chooser).setFiles([
          { name: NOTES, mimeType: 'text/plain', buffer: Buffer.from(NOTES_TEXT, 'utf8') },
          { name: KEYS, mimeType: 'text/plain', buffer: Buffer.from(KEYS_TEXT, 'utf8') },
        ]);
        const box = page.getByTestId('composer-files');
        const chips = box.getByTestId('composer-file');
        const notesChip = chips.filter({ hasText: NOTES });
        const keysChip = chips.filter({ hasText: KEYS });
        await expect(chips).toHaveCount(2, { timeout: 15_000 });
        await expect(notesChip).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
        await expect(notesChip.getByTestId('composer-file-status')).toHaveText('可以发送');
        await expect(keysChip).toHaveAttribute('data-status', 'rejected', { timeout: 30_000 });
        await expect(keysChip.getByTestId('composer-file-status')).toHaveText('被拒');
        const why = keysChip.getByTestId('composer-file-why');
        await expect(why).toContainText('像是有密钥或密码');
        await expect(why).toContainText('第 3 行');
        await expect(box).not.toContainText(FAKE_KEY);
        await box.screenshot({ path: 'test-results/review/journey21-composer-files.png' });

        // 窄屏：文件区在 768 宽度下不横向溢出。
        await page.setViewportSize({ width: 768, height: 900 });
        await expect(notesChip).toBeVisible();
        const overflow = await box.evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        await box.screenshot({ path: 'test-results/review/journey21-composer-files-768.png' });
        await page.setViewportSize({ width: 1440, height: 900 });

        const chatId = chatIdOf(page);
        const before = await chatFiles(page, chatId);
        const notesId = before.find((file) => file.filename === NOTES)?.id ?? '';
        expect(notesId).not.toBe('');
        expect(before.find((file) => file.filename === KEYS)).toMatchObject({
          status: 'rejected',
          messageId: null,
          error: { code: 'credential_suspected', location: { kind: 'lines', from: 3, to: 3 } },
        });
        expect(JSON.stringify(before)).not.toContain(FAKE_KEY);

        // --- 3. 被拒的不带上；带着笔记发出一句话 -----------------------------------------------------
        await keysChip.getByRole('button', { name: `不带上 ${KEYS}` }).click();
        await expect(chips).toHaveCount(1);
        await page.getByPlaceholder('输入消息…').fill(SENTENCE);
        await page.getByRole('button', { name: '发送' }).click();
        await expect(page.getByTestId('composer-files')).toHaveCount(0, { timeout: 15_000 });
        const reply = page.locator('.message-assistant');
        await expect(reply).toHaveCount(1, { timeout: 30_000 });
        await expect(chatWithTurn(page, 'completed')).toBeVisible({
          timeout: 30_000,
        });
        // The fake runtime echoes the prompt it got: the file's text reached the agent.
        await expect(reply).toContainText(NOTES_LINE);
        await expect(page.getByTestId('turn-read-files')).toHaveText(`读取了 ${NOTES}`, {
          timeout: 15_000,
        });
        const sentFile = page.getByTestId('message-file').filter({ hasText: NOTES });
        await expect(sentFile).toHaveCount(1);
        const download = sentFile.getByTestId('message-file-download');
        await expect(download).toHaveText(NOTES);
        const href = (await download.getAttribute('href')) ?? '';
        expect(href).not.toBe('');
        const fetched = await page.request.get(href);
        expect(fetched.status()).toBe(200);
        expect(fetched.headers()['content-disposition']).toMatch(/^attachment;/);
        expect((await fetched.body()).toString('utf8')).toBe(NOTES_TEXT);
        const sent = await chatFiles(page, chatId);
        expect(sent.find((file) => file.id === notesId)).toMatchObject({ status: 'ready' });
        expect(sent.find((file) => file.id === notesId)?.messageId).not.toBeNull();

        // --- 4. 「附件」里移除笔记 -------------------------------------------------------------------
        await page.getByRole('button', { name: '附件 2' }).click();
        const sheet = page.getByTestId('chat-files-sheet');
        await expect(sheet).toBeVisible();
        const rows = sheet.getByTestId('chat-file');
        await expect(rows).toHaveCount(2);
        const keysRow = rows.filter({ hasText: KEYS });
        await expect(keysRow).toContainText('被拒');
        await expect(keysRow).toContainText('第 3 行');
        // A refused file holds no content: nothing to remove, and nothing to download.
        await expect(keysRow.getByRole('button', { name: '移除' })).toHaveCount(0);
        await expect(keysRow.getByRole('link')).toHaveCount(0);
        const notesRow = rows.filter({ hasText: NOTES });
        await expect(notesRow).toContainText('已发送');
        await expect(notesRow.getByRole('link', { name: NOTES })).toBeVisible();
        await sheet.screenshot({ path: 'test-results/review/journey21-files-sheet.png' });
        await notesRow.getByRole('button', { name: '移除' }).click();
        const confirm = page.getByTestId('chat-file-remove-confirm');
        await expect(confirm).toBeVisible();
        await expect(confirm.getByTestId('confirm-impact')).toContainText('已移除的文件');
        await confirm.getByRole('button', { name: '移除' }).click();
        await expect(confirm).toBeHidden({ timeout: 15_000 });
        await expect(notesRow).toHaveAttribute('data-status', 'removed', { timeout: 15_000 });
        await expect(notesRow).toContainText('已移除');
        await sheet.getByRole('button', { name: '关闭' }).click();
        await expect(sheet).toBeHidden();
        await expect(page.getByTestId('message-file')).toHaveAttribute('data-status', 'removed');
        await expect(page.getByTestId('message-file')).toContainText('已移除的文件');
        const after = await chatFiles(page, chatId);
        expect(after.find((file) => file.id === notesId)).toMatchObject({ status: 'removed' });
        await signedOut(page);

        // --- 5. 平台管理员关上开关 -------------------------------------------------------------------
        await loginAsAdmin(page);
        await setAttachmentsSwitch(page, false);
        switchedOff = true;
      },
      async () => {
        if (switchedOff) return;
        await signOut(page).catch(() => undefined);
        await loginAsAdmin(page);
        await callCap(page, 'update_platform_settings', { attachmentsEnabled: false });
      },
    );
  });
});
