import { OWNER_API_KEY, loginAsOwner } from './lib/auth.js';
import {
  appendToChatHistory,
  expectNoSidewaysScroll,
  openNewChat,
  systemMessage,
  userMessage,
} from './lib/chat-stand-ins.js';
import { expect, test } from './lib/test.js';

/**
 * e2e/chat-model-call-failed.spec.ts (legacy 1066): three messages whose last model call ended in
 * an error other than an unbound address — refused, rate-limited, failed before the model answered
 * — each Turn ending without a complete answer and the chat saying which and what to do, in a real
 * browser at the widths UX checks (1440, 390). A provider's refusal or outage cannot be staged on
 * the CI stack, so the person's messages and the kernel's `system.model_call_failed` are stand-ins
 * appended to the real chat's history (e2e/lib/chat-stand-ins.ts). Full-page captures land in
 * `test-results/` for the UX acceptance to read; they are not a screenshot gate.
 */

const SENT_AT = new Date(Date.now() - 5 * 60_000).toISOString();

const CASES = [
  {
    reason: 'refused',
    turnId: '66000000-0000-4000-8000-000000001066',
    asked: '帮我看看三台主机这周的磁盘用量，快满的列出来',
    kernelText:
      'The agent could not finish this message: its model call was refused. Sending the same message again will likely be refused too. The model may not accept this request (the conversation may be too long; a new chat can help), or the agent may not be allowed this model or its model budget may be used up, which an administrator can check.',
    label: '模型调用被拒绝',
    tone: 'text-danger',
    says: '这条消息没有处理完：智能体的模型调用被拒绝了，原样再发一次多半还会被拒绝。可能是模型不接受这次请求，比如对话太长了，可以开一个新对话再问；也可能是智能体不能用这个模型，或者模型预算用完了，这两种需要管理员检查。',
  },
  {
    reason: 'rate_limited',
    turnId: '66000000-0000-4000-8000-000000001067',
    asked: '那就先看昨天的',
    kernelText:
      'The agent could not finish this message: the model service is limiting how often it can be called. Send the message again in a little while.',
    label: '模型服务在限流',
    tone: 'text-warn',
    says: '这条消息没有处理完：模型服务限制了调用的频率。请过一会儿再发一次。',
  },
  {
    reason: 'upstream_error',
    turnId: '66000000-0000-4000-8000-000000001068',
    asked: '再试一次',
    kernelText:
      'The agent could not finish this message: its model call failed before the model answered. Send the message again; if it keeps failing, an administrator can check the platform’s model service.',
    label: '模型调用失败',
    tone: 'text-warn',
    says: '这条消息没有处理完：模型还没回答，调用就失败了。请再发一次；一直失败的话，需要管理员检查平台的模型服务。',
  },
] as const;

test.describe('legacy 1066: messages whose model call ended in an error (stand-in messages)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const width of [1440, 390] as const) {
    test(`each line names the kind and says what to do at ${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await appendToChatHistory(page, (last) =>
        CASES.flatMap((c, i) => [
          userMessage(last + 2 * i + 1, SENT_AT, c.asked),
          systemMessage(last + 2 * i + 2, SENT_AT, {
            kind: 'system.model_call_failed',
            text: c.kernelText,
            turnId: c.turnId,
            reason: c.reason,
          }),
        ]),
      );
      await loginAsOwner(page);
      await openNewChat(page);
      // The stand-ins ride on the history read a fresh subscription makes.
      await page.reload();

      const lines = page.locator(
        '[data-testid="system-status-line"][data-variant="model_call_failed"]',
      );
      await expect(lines).toHaveCount(CASES.length, { timeout: 15_000 });
      for (const c of CASES) {
        const line = page.locator(
          `[data-testid="system-status-line"][data-variant="model_call_failed"][data-reason="${c.reason}"]`,
        );
        const label = line.getByTestId('system-status-failure');
        await expect(label).toHaveText(c.label);
        await expect(label).toHaveClass(new RegExp(c.tone));
        await expect(line).toContainText(c.says);
        // In the reader's language, never the kernel's English, and nothing to open.
        await expect(line.filter({ hasText: 'could not finish' })).toHaveCount(0);
        await expect(line.getByRole('button')).toHaveCount(0);
        // The whole sentence is on the page — wrapped under the label, never cut.
        const text = line.locator('.system-status-text');
        expect(await text.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await text.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('normal');
        // UX acceptance of #1748: the label on a row of its own, the sentence under it — a short
        // sentence (a limit's) included.
        const labelBox = await label.boundingBox();
        const textBox = await text.boundingBox();
        expect(labelBox && textBox && textBox.y >= labelBox.y + labelBox.height).toBe(true);
      }
      // …and the three boxes one width, the column's, not a pill the length of its sentence.
      const widths = await lines.evaluateAll((els) =>
        els.map((el) => Math.round(el.getBoundingClientRect().width)),
      );
      expect(new Set(widths).size).toBe(1);
      await expectNoSidewaysScroll(page);
      await page.screenshot({
        path: testInfo.outputPath(`chat-model-call-failed-${width}.png`),
        fullPage: true,
      });
    });
  }
});
