import { deflateSync } from 'node:zlib';
import type { AttachmentWire, PlatformSettingsWire } from '@nexttime/shared';
import { ADMIN_INITIAL_PASSWORD, ADMIN_LOGIN, loginAsAdmin } from '../lib/auth.js';
import { openNewChat } from '../lib/chat-stand-ins.js';
import { chatWithTurn } from '../lib/chat-turn.js';
import { signOut } from '../lib/nav.js';
import { withRestore } from '../lib/restore.js';
import { type Locator, type Page, expect, test } from '../lib/test.js';
import {
  createFreshWorkspace,
  goToByLabel,
  selectOwnedWorkspace,
  signInAsFreshOwner,
} from './helpers.js';

/**
 * Journey ㉒: 在对话里给入口智能体看图片（S11 AT3，C-005；设计 4.16）
 *
 * 步骤:
 *   1. 平台管理员在「平台设置」勾上「允许对话附件」，再勾上它下面的「允许对话里的图片」（附件关着时它是灰的），
 *      保存（`update_platform_settings`）。
 *   2. 所有者开一个新对话，在输入框旁的模型选择里看到 `fake/fake-echo-alt` 写着「能看图」、`fake/fake-echo`
 *      没有（CI 的假供应商只把前者标成能看图），选前者。
 *   3. 用「附加文件」选一张 PNG：检查完写「可以发送」，文件名左边是这张图的小图（从下载地址读来，真的画出来了），
 *      截图（宽屏与 768 宽）。
 *   4. 写一句话，发送：消息下面这张图画在文件名上面，写着大小和 64×48；这一轮的回答里写着收到了这张图
 *      （CI 的假运行时回显提示词，并写出交给它的每张图的类型和字节数）。
 *   5. 模型换成 `fake/fake-echo`：再选一张 PNG，上传前就写「没传上」，原因是现在用的模型看不了图片，一个字节都
 *      没发；不带上它。
 *   6. 平台管理员回到「平台设置」取消两个勾，保存，两个开关回到关。
 * 状态覆盖:
 *   - 空: 跳过——没有图片时消息下面、输入框上方都不画小图，由 ChatAttachments 的组件测试覆盖。
 *   - 错: 第 5 步（模型看不了图片，上传前拒）；图片开关关着时上传前拒、别的文件照常，由 ChatAttachments
 *     与 lib/attachments 的单测覆盖；内核一侧（只给能看图的模型、只给画面）由 attachment-images 的集成测试覆盖。
 *   - 无权限: 跳过——别人上传的图片只显示名字和尺寸、用 API 密钥登录时不画小图，由 ChatAttachments 的组件测试
 *     覆盖；内核一侧（只有上传人能下载）由 attachment-route 的集成测试覆盖。
 *   - 窄屏: 第 3 步——768 宽度下输入框上方的文件区不横向溢出。
 * 成功判据:
 *   - 两个开关、换模型、上传、发送都由页面发出、真实内核答复，并从页面外读 `get_platform_settings`、
 *     `list_chat_attachments` 确认：图片就绪、类别 `image`、64×48，随这条消息发出。
 *   - 回答里写着 `[images: image/png <这张图的字节数> bytes]`：图片随提示交给了运行时，交的是它的画面
 *     （这张图只有画面，字节数不变）。
 *
 * 只有页面发出的调用才算数（`lib/test.ts`），核对从 Node 调。平台开关是全平台的：旅程失败时也由
 * `withRestore` 以平台管理员关上它们。
 */

const RUN = Date.now().toString(36);
const PICTURE = `journey22-rack-${RUN}.png`;
const REFUSED = `journey22-again-${RUN}.png`;
const SENTENCE = `这张机柜照片里能看出什么（${RUN}）`;
const SEES = 'fake/fake-echo-alt';
const TEXT_ONLY = 'fake/fake-echo';

/** CRC-32 (ISO-HDLC, as PNG's chunks carry it). */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A `width` × `height` RGB PNG with only the chunks that draw it (`IHDR`, `IDAT`, `IEND`): two
 *  bands and a diagonal, so the thumbnail is plainly a picture. Nothing in it but pixels. */
function picturePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  const rows: number[] = [];
  for (let y = 0; y < height; y += 1) {
    rows.push(0); // filter: none
    for (let x = 0; x < width; x += 1) {
      const onDiagonal = Math.abs(x * height - y * width) < width * 2;
      const [r, g, b] = onDiagonal
        ? [250, 250, 250]
        : x < width / 2
          ? [37, 99, 235]
          : [217, 119, 6];
      rows.push(r, g, b);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG = picturePng(64, 48);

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

/** 「平台设置」's two switches, ticked or not, saved — the platform administrator is signed in.
 *  Images are greyed until attachments are on, so attachments are ticked first and unticked last. */
async function setImageSwitches(page: Page, on: boolean): Promise<void> {
  await goToByLabel(page, '平台设置');
  const attachments = page.getByRole('checkbox', { name: '允许对话附件', exact: true });
  const images = page.getByRole('checkbox', { name: '允许对话里的图片', exact: true });
  await expect(attachments).toBeVisible({ timeout: 15_000 });
  if (on) {
    await expect(images).toBeDisabled();
    await attachments.setChecked(true);
    await expect(images).toBeEnabled();
    await images.setChecked(true);
    await expect(page.getByTestId('platform-settings-attachment-images-turning-on')).toBeVisible();
    await page
      .getByTestId('platform-settings-attachments')
      .screenshot({ path: 'test-results/review/journey22-platform-settings.png' });
  } else {
    await images.setChecked(false);
    await attachments.setChecked(false);
    await expect(images).toBeDisabled();
  }
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByTestId('platform-settings-saved')).toBeVisible({ timeout: 15_000 });
  const settings = await callCap<PlatformSettingsWire>(page, 'get_platform_settings', {});
  expect(settings.attachmentsEnabled).toBe(on);
  expect(settings.attachmentImagesEnabled).toBe(on);
}

/** The model the next Turn runs, chosen in the chat's own picker; the switch is the page's. Once
 *  the first model is known, a new one makes the page read the attachment limits again (an image
 *  follows the model): `limitsReread` waits for that read's answer. */
async function chooseModel(
  page: Page,
  model: string,
  options: { readonly limitsReread: boolean },
): Promise<void> {
  const select = page.getByRole('combobox', { name: '切换模型（工作区允许的范围）' });
  await expect(select).toBeEnabled({ timeout: 15_000 });
  const reread = options.limitsReread
    ? page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/cap/get_attachment_limits') && response.status() === 200,
        { timeout: 15_000 },
      )
    : undefined;
  await select.selectOption(model);
  await expect(select).toHaveValue(model, { timeout: 15_000 });
  await reread;
}

async function pickImage(page: Page, name: string): Promise<void> {
  const attach = page.getByRole('button', { name: '附加文件' });
  await expect(attach).toBeEnabled({ timeout: 15_000 });
  const chooser = page.waitForEvent('filechooser');
  await attach.click();
  await (await chooser).setFiles([{ name, mimeType: 'image/png', buffer: PNG }]);
}

/** The picture really drew: the browser read it from its download address and decoded it. */
async function drawn(thumb: Locator): Promise<void> {
  await expect(thumb).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(() => thumb.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), {
      timeout: 15_000,
    })
    .toBe(64);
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

test.describe('Journey ㉒: 在对话里给入口智能体看图片', () => {
  test.skip(
    !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
    'set WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD (see README.md)',
  );

  test('a member sends an image to a model that takes images and sees it reach the agent; a model that does not is refused before a byte', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    // --- 0. 全新工作区 + 它的所有者（平台管理员仍登录着） -------------------------------------------
    const { ownerLogin, ownerTemporaryPassword } = await createFreshWorkspace(page);

    let switchedOff = false;
    await withRestore(
      async () => {
        // --- 1. 平台管理员打开对话附件和图片（在 withRestore 里：打开后哪一步失败，都由它关上）--------
        await setImageSwitches(page, true);
        await signedOut(page);
        await signInAsFreshOwner(page, ownerLogin, ownerTemporaryPassword);
        await selectOwnedWorkspace(page);

        // --- 2. 新对话；模型选择里标着谁能看图，选能看图的 ---------------------------------------------
        await openNewChat(page);
        const select = page.getByTestId('chat-model-select');
        await expect(select.locator(`option[value="${SEES}"]`)).toContainText('能看图', {
          timeout: 15_000,
        });
        await expect(select.locator(`option[value="${TEXT_ONLY}"]`)).not.toContainText('能看图');
        await chooseModel(page, SEES, { limitsReread: true });

        // --- 3. 选一张 PNG：检查完可以发送，文件名左边是它的小图 -------------------------------------
        await pickImage(page, PICTURE);
        const box = page.getByTestId('composer-files');
        const chip = box.getByTestId('composer-file').filter({ hasText: PICTURE });
        await expect(chip).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
        await expect(chip.getByTestId('composer-file-status')).toHaveText('可以发送');
        const chipThumb = chip.getByRole('img', { name: `图片：${PICTURE}` });
        await drawn(chipThumb);
        await box.screenshot({ path: 'test-results/review/journey22-composer-image.png' });

        // 窄屏：文件区在 768 宽度下不横向溢出。
        await page.setViewportSize({ width: 768, height: 900 });
        await expect(chip).toBeVisible();
        const overflow = await box.evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        await box.screenshot({ path: 'test-results/review/journey22-composer-image-768.png' });
        await page.setViewportSize({ width: 1440, height: 900 });

        const chatId = chatIdOf(page);
        const picked = (await chatFiles(page, chatId)).find((file) => file.filename === PICTURE);
        expect(picked).toMatchObject({
          status: 'ready',
          category: 'image',
          mediaType: 'image/png',
          sizeBytes: PNG.length,
          summary: { width: 64, height: 48 },
        });

        // --- 4. 带着图片发出一句话 -------------------------------------------------------------------
        await page.getByPlaceholder('输入消息…').fill(SENTENCE);
        await page.getByRole('button', { name: '发送' }).click();
        await expect(page.getByTestId('composer-files')).toHaveCount(0, { timeout: 15_000 });
        const reply = page.locator('.message-assistant');
        await expect(reply).toHaveCount(1, { timeout: 30_000 });
        await expect(chatWithTurn(page, 'completed')).toBeVisible({
          timeout: 30_000,
        });
        // The fake runtime names each image it was given: this one reached it, whole.
        await expect(reply).toContainText(`[images: image/png ${PNG.length} bytes]`);
        const sentFile = page.getByTestId('message-file').filter({ hasText: PICTURE });
        await expect(sentFile).toHaveCount(1);
        await expect(sentFile).toHaveAttribute('data-kind', 'image');
        await expect(sentFile).toContainText('64×48');
        await drawn(sentFile.getByRole('img', { name: `图片：${PICTURE}` }));
        await expect(sentFile.getByTestId('message-file-download')).toHaveText(PICTURE);
        // The bubble and the file row under it: the row is the bubble's sibling, so the picture is
        // cut from the page around both (review of #1738, UX P3).
        const bubbleBox = await page.locator('.message-user').last().boundingBox();
        const fileBox = await sentFile.boundingBox();
        if (bubbleBox !== null && fileBox !== null) {
          const left = Math.max(0, Math.min(bubbleBox.x, fileBox.x) - 8);
          const top = Math.max(0, Math.min(bubbleBox.y, fileBox.y) - 8);
          const right = Math.max(bubbleBox.x + bubbleBox.width, fileBox.x + fileBox.width) + 8;
          const bottom = Math.max(bubbleBox.y + bubbleBox.height, fileBox.y + fileBox.height) + 8;
          await page
            .screenshot({
              path: 'test-results/review/journey22-message-image.png',
              clip: { x: left, y: top, width: right - left, height: bottom - top },
            })
            .catch(() => undefined);
        }
        const sent = (await chatFiles(page, chatId)).find((file) => file.filename === PICTURE);
        expect(sent?.messageId).not.toBeNull();

        // --- 5. 换成看不了图的模型：再选一张，上传前就拒 ---------------------------------------------
        await chooseModel(page, TEXT_ONLY, { limitsReread: true });
        await pickImage(page, REFUSED);
        const refusedChip = page.getByTestId('composer-file').filter({ hasText: REFUSED });
        await expect(refusedChip.getByTestId('composer-file-status')).toHaveText('没传上', {
          timeout: 15_000,
        });
        await expect(refusedChip.getByTestId('composer-file-why')).toContainText(
          '入口智能体现在用的模型看不了图片',
        );
        await expect(refusedChip.getByTestId('attachment-thumb')).toHaveCount(0);
        await refusedChip.getByRole('button', { name: `不带上 ${REFUSED}` }).click();
        await expect(page.getByTestId('composer-files')).toHaveCount(0);
        const after = await chatFiles(page, chatId);
        expect(after.some((file) => file.filename === REFUSED)).toBe(false);
        await signedOut(page);

        // --- 6. 平台管理员关上两个开关 ---------------------------------------------------------------
        await loginAsAdmin(page);
        await setImageSwitches(page, false);
        switchedOff = true;
      },
      async () => {
        if (switchedOff) return;
        await signOut(page).catch(() => undefined);
        await loginAsAdmin(page);
        await callCap(page, 'update_platform_settings', {
          attachmentsEnabled: false,
          attachmentImagesEnabled: false,
        });
      },
    );
  });
});
