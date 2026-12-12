import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AttachmentWire, PlatformSettingsWire } from '@nexttime/shared';
import { ADMIN_INITIAL_PASSWORD, ADMIN_LOGIN, loginAsAdmin } from '../lib/auth.js';
import { openNewChat } from '../lib/chat-stand-ins.js';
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
 * Journey ㉓: 在对话里带文档、表格和 PDF 给入口智能体（S11 AT4d，C-005；docs/attachment-parser-design-2026-12-11.md）
 *
 * 步骤:
 *   1. 平台管理员在「平台设置」勾上「允许对话附件」，再勾上「允许对话里的文档、表格和 PDF 文件」（附件关着时它是灰的），
 *      看到打开前的提醒，保存（`update_platform_settings`）。
 *   2. 所有者开一个新对话，用「附加文件」一次选四个文件：一个 .docx、一个 .xlsx、一个两页的 PDF、一个要密码才能
 *      打开的 PDF（都是解析服务自己的样例文件）。前三个由解析服务读完写「可以发送」，大小旁边写着读出了什么
 *      （几行、几个工作表共几行、几页）；要密码的写「被拒」，原因是有密码保护（截图，宽屏与 768 宽）。
 *   3. 被拒的那个「不带上」。写一句话，发送：消息下面列着三个文件和它们的页数、工作表数；入口智能体这一轮的回答里有
 *      文档、表格的正文（CI 的假运行时回显提示词），这一轮下面写着「读取了」三个文件。
 *   4. 打开对话头上的「附件」：四个文件都在，PDF 写着 2 页、表格写着 2 个工作表，要密码的「被拒」并写着原因、没有
 *      「预览」。「预览」PDF 与表格：读出的文字按纯文本显示在各自那一行下面（PDF 第二页的段落、表格第二个工作表的
 *      格子），文件不长，没有「读下去」；「收起」后文字不见。
 *   5. 平台管理员在「运行状态」看到 attachment-parser 健康，「附件处理」写着读数。
 *   6. 平台管理员回到「平台设置」取消文档开关（看到关掉前的提醒：还没读的不再交给解析服务），再取消对话附件，保存，
 *      两个开关回到关。
 * 状态覆盖:
 *   - 空: 跳过——没有文件时输入框上方没有文件区，由 ChatAttachments 的组件测试覆盖；「附件处理」没有在等的、
 *     内核还没看过，由 PlatformStatusPage 的组件测试覆盖。
 *   - 错: 第 2 步（要密码的 PDF 被拒）；文档开关关着、平台没配解析服务时上传前拒并列出现在能带的，读坏了的
 *     原因（损坏、太大、超时、解析服务没接上）与下一步，由 ChatAttachments 与 lib/attachments 的单测覆盖；内核一侧
 *     由 attachment-parsed-reads 与 attachment-processing 的集成测试覆盖。
 *   - 无权限: 跳过——别人上传的文件没有下载链接，由 ChatAttachments 的组件测试覆盖；内核一侧（只有上传人能读）由
 *     attachment-parsed-reads 的集成测试覆盖。
 *   - 窄屏: 第 2 步——768 宽度下输入框上方的文件区不横向溢出。
 * 成功判据:
 *   - 开关、上传、发送都由页面发出、真实内核与真实解析服务答复，并从页面外读 `get_platform_settings`、
 *     `list_chat_attachments` 确认：三个文件就绪，类别 `document`、`table`、`pdf`，PDF 2 页、表格 2 个工作表，
 *     随这条消息发出；要密码的 `rejected`，码 `encrypted`。
 *   - 预览的文字由页面以上传人的身份调 `read_attachment` 读出，是解析服务从样例文件读出的文字。
 *
 * 只有页面发出的调用才算数（`lib/test.ts`），核对从 Node 调。平台开关是全平台的：旅程失败时也由
 * `withRestore` 以平台管理员关上它们。
 */

const RUN = Date.now().toString(36);
const FIXTURES = new URL('../../../attachment-parser/test/fixtures/', import.meta.url);
const fixture = (name: string): Buffer => readFileSync(fileURLToPath(new URL(name, FIXTURES)));

const DOCUMENT = `journey23-minutes-${RUN}.docx`;
const TABLE = `journey23-stock-${RUN}.xlsx`;
const PDF = `journey23-report-${RUN}.pdf`;
const LOCKED = `journey23-locked-${RUN}.pdf`;
const SENTENCE = `帮我把这三份材料对一下（${RUN}）`;
// Lines the parser reads out of the sample files (packages/attachment-parser's fixture snapshots).
const DOCUMENT_LINE = '附件解析样例：第一段';
const SECOND_SHEET_LINE = '第二张表';
const PDF_SECOND_PAGE_LINE = '第二页的段落。';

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

/** 「平台设置」's chat files and documents switches, ticked or not, saved — the platform
 *  administrator is signed in. Documents are greyed until chat files are on, so chat files are
 *  ticked first and unticked last. */
async function setDocumentSwitches(page: Page, on: boolean): Promise<void> {
  await goToByLabel(page, '平台设置');
  const attachments = page.getByRole('checkbox', { name: '允许对话附件', exact: true });
  const documents = page.getByRole('checkbox', {
    name: '允许对话里的文档、表格和 PDF 文件',
    exact: true,
  });
  await expect(attachments).toBeVisible({ timeout: 15_000 });
  if (on) {
    await expect(documents).toBeDisabled();
    await attachments.setChecked(true);
    await expect(documents).toBeEnabled();
    await documents.setChecked(true);
    await expect(
      page.getByTestId('platform-settings-attachment-documents-turning-on'),
    ).toContainText('解析服务');
    await page
      .getByTestId('platform-settings-attachments')
      .screenshot({ path: 'test-results/review/journey23-platform-settings.png' });
  } else {
    await documents.setChecked(false);
    await expect(
      page.getByTestId('platform-settings-attachment-documents-turning-off'),
    ).toContainText('不再交给解析服务');
    await attachments.setChecked(false);
    await expect(documents).toBeDisabled();
  }
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByTestId('platform-settings-saved')).toBeVisible({ timeout: 15_000 });
  const settings = await callCap<PlatformSettingsWire>(page, 'get_platform_settings', {});
  expect(settings.attachmentsEnabled).toBe(on);
  expect(settings.attachmentDocumentsEnabled).toBe(on);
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

test.describe('Journey ㉓: 在对话里带文档、表格和 PDF 给入口智能体', () => {
  test.skip(
    !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
    'set WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD (see README.md)',
  );

  test('a member sends a document, a workbook and a PDF the parser read, sees their pages and worksheets, and a locked PDF is refused', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // --- 0. 全新工作区 + 它的所有者（平台管理员仍登录着） -------------------------------------------
    const { ownerLogin, ownerTemporaryPassword } = await createFreshWorkspace(page);

    let switchedOff = false;
    await withRestore(
      async () => {
        // --- 1. 平台管理员打开对话附件与文档（在 withRestore 里：打开后哪一步失败，都由它关上）--------
        await setDocumentSwitches(page, true);
        await signedOut(page);
        await signInAsFreshOwner(page, ownerLogin, ownerTemporaryPassword);
        await selectOwnedWorkspace(page);

        // --- 2. 新对话里一次选四个文件 --------------------------------------------------------------
        await openNewChat(page);
        const attach = page.getByRole('button', { name: '附加文件' });
        await expect(attach).toBeEnabled({ timeout: 15_000 });
        const chooser = page.waitForEvent('filechooser');
        await attach.click();
        await (await chooser).setFiles([
          {
            name: DOCUMENT,
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            buffer: fixture('sample.docx'),
          },
          {
            name: TABLE,
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            buffer: fixture('sample.xlsx'),
          },
          { name: PDF, mimeType: 'application/pdf', buffer: fixture('sample.pdf') },
          { name: LOCKED, mimeType: 'application/pdf', buffer: fixture('encrypted.pdf') },
        ]);
        const box = page.getByTestId('composer-files');
        const chips = box.getByTestId('composer-file');
        const documentChip = chips.filter({ hasText: DOCUMENT });
        const tableChip = chips.filter({ hasText: TABLE });
        const pdfChip = chips.filter({ hasText: PDF });
        const lockedChip = chips.filter({ hasText: LOCKED });
        await expect(chips).toHaveCount(4, { timeout: 15_000 });
        for (const chip of [documentChip, tableChip, pdfChip]) {
          await expect(chip).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
          await expect(chip.getByTestId('composer-file-status')).toHaveText('可以发送');
        }
        await expect(documentChip).toContainText(/\d+ 行/);
        await expect(tableChip).toContainText('2 个工作表');
        await expect(pdfChip).toContainText('2 页');
        await expect(lockedChip).toHaveAttribute('data-status', 'rejected', { timeout: 60_000 });
        await expect(lockedChip.getByTestId('composer-file-status')).toHaveText('被拒');
        await expect(lockedChip.getByTestId('composer-file-why')).toContainText('有密码保护');
        await box.screenshot({ path: 'test-results/review/journey23-composer-files.png' });

        // 窄屏：文件区在 768 宽度下不横向溢出。
        await page.setViewportSize({ width: 768, height: 900 });
        await expect(pdfChip).toBeVisible();
        const overflow = await box.evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        await box.screenshot({ path: 'test-results/review/journey23-composer-files-768.png' });
        await page.setViewportSize({ width: 1440, height: 900 });

        const chatId = chatIdOf(page);
        const before = await chatFiles(page, chatId);
        const byName = (files: readonly AttachmentWire[], name: string) =>
          files.find((file) => file.filename === name);
        expect(byName(before, DOCUMENT)).toMatchObject({ status: 'ready', category: 'document' });
        expect(byName(before, TABLE)).toMatchObject({
          status: 'ready',
          category: 'table',
          summary: { sheets: 2 },
        });
        expect(byName(before, PDF)).toMatchObject({
          status: 'ready',
          category: 'pdf',
          summary: { pages: 2 },
        });
        expect(byName(before, LOCKED)).toMatchObject({
          status: 'rejected',
          messageId: null,
          error: { code: 'encrypted' },
        });

        // --- 3. 被拒的不带上；带着三个文件发出一句话 -------------------------------------------------
        await lockedChip.getByRole('button', { name: `不带上 ${LOCKED}` }).click();
        await expect(chips).toHaveCount(3);
        await page.getByPlaceholder('输入消息…').fill(SENTENCE);
        await page.getByRole('button', { name: '发送' }).click();
        await expect(page.getByTestId('composer-files')).toHaveCount(0, { timeout: 15_000 });
        const read = page.getByTestId('turn-read-files');
        await expect(read).toBeVisible({ timeout: 30_000 });
        for (const name of [DOCUMENT, TABLE, PDF]) await expect(read).toContainText(name);
        // The fake runtime echoes the prompt it got: the parser's text reached the agent.
        const reply = page.getByTestId('chat-thread');
        await expect(reply).toContainText(DOCUMENT_LINE, { timeout: 30_000 });
        await expect(reply).toContainText(SECOND_SHEET_LINE);
        const sentFiles = page.getByTestId('message-file');
        await expect(sentFiles).toHaveCount(3);
        await expect(sentFiles.filter({ hasText: PDF })).toContainText('2 页');
        await expect(sentFiles.filter({ hasText: TABLE })).toContainText('2 个工作表');
        const sent = await chatFiles(page, chatId);
        for (const name of [DOCUMENT, TABLE, PDF]) {
          expect(byName(sent, name)?.messageId).not.toBeNull();
        }

        // --- 4. 「附件」里四个文件都在 ---------------------------------------------------------------
        await page.getByRole('button', { name: '附件 4' }).click();
        const sheet = page.getByTestId('chat-files-sheet');
        await expect(sheet).toBeVisible();
        const rows = sheet.getByTestId('chat-file');
        await expect(rows).toHaveCount(4);
        await expect(rows.filter({ hasText: PDF })).toContainText('2 页');
        await expect(rows.filter({ hasText: TABLE })).toContainText('2 个工作表');
        const lockedRow = rows.filter({ hasText: LOCKED });
        await expect(lockedRow).toContainText('被拒');
        await expect(lockedRow).toContainText('有密码保护');
        // 预览: the text as the agent reads it, for its uploader — a refused file has none.
        await expect(lockedRow.getByRole('button', { name: '预览' })).toHaveCount(0);
        const pdfRow = rows.filter({ hasText: PDF });
        await pdfRow.getByRole('button', { name: '预览' }).click();
        const pdfPreview = pdfRow.getByRole('region', { name: `${PDF} 的文字` });
        await expect(pdfPreview).toContainText(PDF_SECOND_PAGE_LINE);
        await expect(pdfPreview.getByRole('button', { name: /读下去/ })).toHaveCount(0);
        const tableRow = rows.filter({ hasText: TABLE });
        await tableRow.getByRole('button', { name: '预览' }).click();
        await expect(tableRow.getByRole('region', { name: `${TABLE} 的文字` })).toContainText(
          SECOND_SHEET_LINE,
        );
        await sheet.screenshot({ path: 'test-results/review/journey23-files-sheet.png' });
        await pdfRow.getByRole('button', { name: '收起' }).click();
        await expect(pdfPreview).toBeHidden();
        await sheet.getByRole('button', { name: '关闭' }).click();
        await expect(sheet).toBeHidden();
        await signedOut(page);

        // --- 5. 平台管理员在「运行状态」看解析服务与附件处理 -----------------------------------------
        await loginAsAdmin(page);
        await goToByLabel(page, '运行状态');
        const parser = page
          .getByTestId('status-health-entry')
          .filter({ hasText: 'attachment-parser' });
        await expect(parser).toContainText('健康', { timeout: 15_000 });
        await expect(page.getByTestId('status-attachment-processing')).toBeVisible();

        // --- 6. 平台管理员关上两个开关 ---------------------------------------------------------------
        await setDocumentSwitches(page, false);
        switchedOff = true;
      },
      async () => {
        if (switchedOff) return;
        await signOut(page).catch(() => undefined);
        await loginAsAdmin(page);
        await callCap(page, 'update_platform_settings', {
          attachmentsEnabled: false,
          attachmentDocumentsEnabled: false,
        });
      },
    );
  });
});
