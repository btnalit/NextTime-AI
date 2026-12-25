import { AxeBuilder } from '@axe-core/playwright';
import { type TurnAttributionWire, getCapability } from '@nexttime/shared';
import { type Page, expect } from '@playwright/test';
import { OWNER_API_KEY, loginAsOwner, signedInOwner } from './lib/auth.js';
import {
  type StandInMessage,
  appendToChatHistory,
  openNewChat,
  replyMessage,
  systemMessage,
  toolMessage,
  userMessage,
} from './lib/chat-stand-ins.js';
import { test } from './lib/test.js';

/**
 * e2e/chat-reply.spec.ts (batch 13a, docs/console/chat-design-2026-12-24.md §10.4): what a reply
 * looks like while it is made and once it is done — thinking, its tools one line each, the text
 * with a dot at its end, then the whole of it with the tools folded away — and the notes that stand
 * where a reply would. The CI stack's agent answers in one piece, so the stages are pushes this
 * test sends the page over its real socket, and the history around them stand-ins
 * (e2e/lib/chat-stand-ins.ts). Each stage is captured in `test-results/` to be held beside the same
 * state of the design's canvas (docs/console-usability-dod.md); they are not a screenshot gate.
 */

const FIRST = '66000000-0000-4000-8000-0000000013a1';
const LIVE = '66000000-0000-4000-8000-0000000013a2';
const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString();

const FIRST_REPLY = `原因基本确定：**连接池耗尽**。14:05 起，payment-api 到订单库的连接数一直顶在上限 50，新请求排队到超时。

### 我看到的

| 指标 | 14:00 前 | 14:05 后 |
| --- | --- | --- |
| 活跃连接 | 18 | 50（上限） |
| P95 延迟 | 120 ms | 4.8 s |
| 超时率 | 0.1% | 7.3% |

最近一次发布在 13:58，改了连接复用的配置：

\`\`\`yaml
pool:
  max: 50
  idle_timeout: 0s   # 之前是 30s
\`\`\`

建议分两步：先重启容器把连接放掉，再把 \`idle_timeout\` 改回 30 秒。重启要你批准。`;

const LIVE_REPLY = `重启完成，连接数回到了正常水平。

- 活跃连接：50 → 12
- P95 延迟：4.8 s → 130 ms
- 超时率：过去 10 分钟为 0

连接空闲超时还没有改回 30 秒，连接数之后会再慢慢涨上来。要我提一个配置变更吗？`;

function attribution(
  id: string,
  status: TurnAttributionWire['status'],
  startedAt: string | null,
  endedAt: string | null,
): TurnAttributionWire {
  return {
    id,
    chatId: null,
    startedBy: null,
    status,
    startedAt,
    endedAt,
    procedure: null,
    outcome: null,
    usedAttachments: [],
  };
}

/** The chat's Turns as `list_chat_turns` answers them, the owner's own; `set` changes what the next
 *  read gets. */
async function answerTurns(page: Page, initial: readonly TurnAttributionWire[]) {
  let turns = initial;
  const contract = getCapability('list_chat_turns')?.resultSchema;
  if (!contract) throw new Error('no result contract for list_chat_turns');
  const owner = await signedInOwner(page);
  await page.route('**/api/cap/list_chat_turns', async (route) => {
    const startedBy = await owner.id;
    const items = turns.map((turn) => ({ ...turn, startedBy }));
    await route.fulfill({ json: { ok: true, result: contract.parse({ items }) } });
  });
  return {
    set: (next: readonly TurnAttributionWire[]) => {
      turns = next;
    },
  };
}

/** Nothing in the thread is wider than the thread, and the page does not scroll sideways. */
async function expectNoOverflow(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(
    await page.locator('.chat-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
}

/** Text in the thread stands out enough in this theme (the content gate only looks at light). */
async function expectContrast(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .include('[data-testid="chat-thread"]')
    .withRules(['color-contrast'])
    .analyze();
  expect(violations.flatMap((found) => found.nodes.map((node) => node.html))).toEqual([]);
}

async function openStandIn(page: Page, theme: 'light' | 'dark', width: number, height: number) {
  await page.addInitScript((value) => localStorage.setItem('nexttime.theme', value), theme);
  await page.setViewportSize({ width, height });
  await loginAsOwner(page);
  await openNewChat(page);
  // The stand-ins ride on the history read a fresh subscription makes.
  await page.reload();
}

const SHAPES = [
  { theme: 'light', width: 1440, height: 1180 },
  { theme: 'dark', width: 1440, height: 1180 },
  { theme: 'light', width: 390, height: 844 },
  { theme: 'dark', width: 390, height: 844 },
] as const;

test.describe('batch 13a: a reply, stage by stage (stand-in pushes)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const { theme, width, height } of SHAPES) {
    test(`from the first thought to the finished reply, ${theme} at ${width}`, async ({
      page,
      context,
    }, testInfo) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      const shot = (name: string) =>
        page.screenshot({ path: testInfo.outputPath(`${name}-${theme}-${width}.png`) });
      let last = 0;
      const first = attribution(FIRST, 'completed', at(1800), at(1786));
      const turns = await answerTurns(page, [first]);
      const { push } = await appendToChatHistory(page, (sequence) => {
        last = sequence + 7;
        return [
          userMessage(
            sequence + 1,
            at(1800),
            'staging 的 payment-api 下午开始超时变多，帮我看看是什么原因。',
            FIRST,
          ),
          ...(
            [
              ['get_object', { name: 'payment-api' }, 1799, 1798.2],
              ['list_facts', { object: 'orders-db', window: '2h' }, 1798, 1788.9],
              ['search', { query: 'payment-api 发布' }, 1788, 1786.8],
            ] as const
          ).map(([name, args, from, to], index) =>
            toolMessage(sequence + 2 + index, FIRST, {
              name,
              args,
              result: '{"items":[]}',
              startedAt: at(from),
              endedAt: at(to),
            }),
          ),
          replyMessage(sequence + 5, at(1786), FIRST_REPLY, FIRST),
          userMessage(last, at(20), '重启好了吗？现在怎么样', LIVE),
        ] satisfies StandInMessage[];
      });
      await openStandIn(page, theme, width, height);

      // --- the finished reply: one line for its tools, a table and a code block -----------------
      const done = page.locator('.message-assistant').first();
      await expect(done.getByText('连接池耗尽')).toBeVisible({ timeout: 15_000 });
      const group = done.getByTestId('tool-call-group');
      await expect(group.locator('summary').first()).toHaveText('用了 3 个工具 · 14 秒');
      await expect(group).not.toHaveAttribute('open');
      await done.getByRole('button', { name: '复制代码' }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        'pool:\n  max: 50\n  idle_timeout: 0s   # 之前是 30s',
      );
      await expect(done.getByRole('button', { name: '复制代码' })).toHaveText('已复制');
      // Its own small table has no head of its own.
      await expect(done.getByRole('button', { name: '复制表格' })).toHaveCount(0);

      // --- it thinks -----------------------------------------------------------------------------
      push('chat.metadata', { metadata: { openTurn: { turnId: LIVE, turnStatus: 'running' } } });
      const live = page.locator('.message-streaming');
      await expect(live).toHaveAttribute('data-stage', 'thinking');
      await expect(live).toHaveAttribute('aria-busy', 'true');
      await expect(live).toContainText('正在回复');
      await expect(live).toContainText('正在思考…');
      await expectNoOverflow(page);
      await shot('1-thinking');

      // --- its tools, one line each --------------------------------------------------------------
      const stream = (payload: Record<string, unknown>) =>
        push('chat.stream', { turnId: LIVE, payload });
      const call = (id: string, name: string, args: Record<string, unknown>) =>
        stream({ streamKind: 'toolCallStarted', toolCallId: id, name, args });
      /** The record the kernel stores, and pushes, once a call has ended. */
      const stored = (
        sequence: number,
        id: string,
        name: string,
        args: Record<string, unknown>,
        [from, to]: readonly [number, number],
      ) =>
        push('chat.message', {
          message: toolMessage(sequence, LIVE, {
            id,
            name,
            args,
            result: '{}',
            startedAt: at(from),
            endedAt: at(to),
          }),
        });
      call('live-1', 'get_object', { name: 'payment-api' });
      await expect(live).toHaveAttribute('data-stage', 'tools');
      await expect(live).toContainText('正在查看对象');
      await shot('2-tool-first');

      stream({
        streamKind: 'toolCallEnded',
        toolCallId: 'live-1',
        name: 'get_object',
        result: {},
      });
      stored(last + 1, 'live-1', 'get_object', { name: 'payment-api' }, [6, 5.1]);
      call('live-2', 'list_facts', { object: 'orders-db', window: '10m' });
      // The finished one is told once, with how long it took.
      await expect(live.locator('.tool-call-row')).toHaveCount(2);
      await expect(live.locator('.tool-call-row').first()).toContainText('0.9 秒');
      await expect(live).toContainText('正在按关系查事实');
      await shot('3-tool-second');
      await expectContrast(page);

      // --- the text, a dot at its end, nothing to copy yet ----------------------------------------
      stream({
        streamKind: 'toolCallEnded',
        toolCallId: 'live-2',
        name: 'list_facts',
        result: {},
      });
      stored(last + 2, 'live-2', 'list_facts', { object: 'orders-db', window: '10m' }, [5, 2]);
      stream({ streamKind: 'textDelta', delta: LIVE_REPLY.slice(0, 55) });
      await expect(live).toHaveAttribute('data-stage', 'writing');
      await expect(live.getByTestId('tool-call-group').locator('summary').first()).toHaveText(
        '用了 2 个工具',
      );
      await expect(live.getByRole('button', { name: /复制/ })).toHaveCount(0);
      const dots = await live
        .locator('.markdown-body *')
        .evaluateAll(
          (all) =>
            all.filter((el) => getComputedStyle(el, '::after').animationName === 'breathe').length,
        );
      expect(dots).toBe(1);
      await shot('4-writing');

      // --- a part held back ----------------------------------------------------------------------
      stream({ streamKind: 'textDelta', delta: '[redacted]', paused: true });
      await expect(live.getByTestId('chat-stream-paused')).toContainText('这一段先不显示');
      await shot('4-paused');
      await expectContrast(page);

      // --- done: the stored reply in the live one's place ------------------------------------------
      turns.set([first, attribution(LIVE, 'completed', at(20), at(14))]);
      push('chat.message', { message: replyMessage(last + 3, at(0), LIVE_REPLY, LIVE) });
      push('chat.metadata', { metadata: { turnId: LIVE, turnStatus: 'completed' } });
      await expect(live).toHaveCount(0);
      await expect(page.locator('.message-assistant')).toHaveCount(2);
      await expect(page.getByTestId('chat-turn-ended')).toHaveText('智能体回复完了');
      await expectNoOverflow(page);
      // Neither the pointer nor the keyboard is on an earlier message.
      await page.mouse.move(0, 0);
      await page.getByLabel('Message').focus();
      await page.getByLabel('Message').blur();
      await shot('5-done');

      // --- what can be done with it (batch 13b) --------------------------------------------------
      const newest = page.locator('.thread-block').last();
      const acts = newest.getByTestId('reply-actions');
      await expect(acts).toHaveText(/复制.*引用.*再问一次.*这一轮解决问题了吗？解决了没解决/);
      if (width === 390) {
        // One line, each button tall enough for a finger; the two answers are icons with a name.
        for (const name of ['解决了', '没解决']) {
          await expect(acts.getByRole('button', { name, exact: true })).toBeVisible();
        }
        const boxes = await acts
          .getByRole('button')
          .evaluateAll((all) => all.map((el) => el.getBoundingClientRect().toJSON()));
        expect(boxes).toHaveLength(6);
        expect(new Set(boxes.map((box) => box.top)).size).toBe(1);
        for (const box of boxes)
          expect(Math.min(box.height, box.width + 10)).toBeGreaterThanOrEqual(40);
      }
      await acts.getByRole('button', { name: '复制这条回复' }).click();
      await expect(acts.getByRole('button', { name: '复制这条回复' })).toHaveText('已复制');
      await shot('5-done-copied');
      const forms = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        const read = async (type: string) => (await item?.getType(type))?.text();
        return { text: await read('text/plain'), html: await read('text/html') };
      });
      expect(forms.text).toContain('• P95 延迟：4.8 s → 130 ms\n');
      expect(forms.html).toContain('<li>');
      await acts.getByRole('button', { name: '更多操作' }).click();
      await expect(page.getByRole('menuitem')).toHaveText([
        '复制为 Markdown',
        '看这一轮的记录',
        '复制这一轮的编号',
      ]);
      await shot('5-done-menu');
      await page.keyboard.press('Escape');
      await expect(acts.getByRole('button', { name: '更多操作' })).toBeFocused();
      // An earlier reply's actions come with the pointer or the keyboard, never by touch alone.
      const earlier = page.getByTestId('reply-actions').first();
      const opacity = () => earlier.evaluate((el) => getComputedStyle(el).opacity);
      await page.mouse.move(0, 0);
      await expect.poll(opacity).toBe('0');
      await earlier.getByRole('button', { name: '复制这条回复' }).focus();
      await expect.poll(opacity).toBe('1');
      // The selected part is what is quoted.
      await newest.getByText('重启完成，连接数回到了正常水平。').selectText();
      await acts.getByRole('button', { name: /^引用这条回复/ }).click();
      const box = page.getByLabel('Message');
      await expect(box).toHaveValue('> 重启完成，连接数回到了正常水平。\n\n');
      await expect(box).toBeFocused();
      await box.fill('');

      await group.getByText('用了 3 个工具 · 14 秒').click();
      await expect(group.getByText('在审计里看这一轮')).toBeVisible();
      await group.scrollIntoViewIfNeeded();
      await shot('5-done-tools-open');
      await expectContrast(page);
    });

    test(`the notes that stand where a reply would, ${theme} at ${width}`, async ({
      page,
    }, testInfo) => {
      const turnId = (n: number) => `66000000-0000-4000-8000-00000000130${n}`;
      await answerTurns(page, [
        attribution(turnId(1), 'interrupted', at(600), at(590)),
        attribution(turnId(2), 'interrupted', null, at(500)),
        attribution(turnId(3), 'interrupted', at(400), at(395)),
      ]);
      await appendToChatHistory(page, (last) => [
        userMessage(last + 1, at(600), '重启好了吗？现在怎么样', turnId(1)),
        toolMessage(last + 2, turnId(1), {
          name: 'get_object',
          args: { name: 'payment-api' },
          result: '超时：30 秒内没有返回。',
          startedAt: at(599),
          endedAt: at(569),
          outcome: 'failed',
        }),
        replyMessage(last + 3, at(590), '重启完成，连接数回到了', turnId(1)),
        userMessage(last + 4, at(505), '把账单表加一个币种字段要改哪些地方？', turnId(2)),
        userMessage(last + 5, at(400), '再看一眼订单库', turnId(3)),
        userMessage(last + 6, at(300), '第一行\n'.repeat(12), turnId(4)),
        systemMessage(last + 7, at(299), {
          kind: 'system.agent_reconnecting',
          text: 'The agent is reconnecting to the platform.',
          turnId: turnId(4),
        }),
      ]);
      await openStandIn(page, theme, width, height);

      const notes = page.getByTestId('turn-stopped');
      await expect(notes).toHaveCount(3, { timeout: 15_000 });
      // This page did not stop them, so it does not say who did.
      await expect(notes.nth(0)).toHaveText('这一轮没有答完就停了，上面是已经写出的部分。');
      await expect(notes.nth(1)).toContainText('这条消息在排队时取消了');
      await expect(notes.nth(2)).toHaveText('这一轮没有答完就停了，没有写出回复。');
      // A failed step is open, with the reason in it.
      await expect(page.getByText('超时：30 秒内没有返回。')).toBeVisible();
      await expect(
        page.locator('.message-notice [data-variant="agent_reconnecting"]'),
      ).toBeVisible();
      const message = page.getByTestId('message-expand').locator('..');
      await message.getByRole('button', { name: '展开' }).click();
      await message.getByRole('button', { name: '收起' }).click();
      await expect(message.getByRole('button', { name: '展开' })).toBeVisible();
      await expectNoOverflow(page);
      await expectContrast(page);
      await page.locator('.chat-scroll').evaluate((el) => el.scrollTo(0, 0));
      await page.screenshot({ path: testInfo.outputPath(`notes-${theme}-${width}.png`) });
    });
  }

  for (const { width, height } of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ] as const) {
    test(`reading further up while a reply is written, at ${width}`, async ({ page }) => {
      await answerTurns(page, [attribution(FIRST, 'completed', at(60), at(50))]);
      const { push } = await appendToChatHistory(page, (last) => [
        userMessage(last + 1, at(60), '重启它，再给我一份清单', FIRST),
        toolMessage(last + 2, FIRST, {
          name: 'docker.container_restart',
          args: { name: 'payment-api-staging-blue' },
          result: '{}',
          startedAt: at(59),
          endedAt: at(58.4),
        }),
        replyMessage(last + 3, at(50), `${FIRST_REPLY}\n\n`.repeat(4), FIRST),
        userMessage(last + 4, at(5), '继续', LIVE),
      ]);
      await openStandIn(page, 'light', width, height);
      const group = page.getByTestId('tool-call-group');
      await expect(group).toBeVisible({ timeout: 15_000 });
      push('chat.metadata', { metadata: { openTurn: { turnId: LIVE, turnStatus: 'running' } } });
      const live = page.locator('.message-streaming');
      await expect(live).toBeVisible();

      // --- a dot after the last word, at any depth of a list --------------------------------------
      const dotted = () =>
        live
          .locator('.markdown-body *')
          .evaluateAll((all) =>
            all
              .filter((el) => getComputedStyle(el, '::after').animationName === 'breathe')
              .map((el) => el.textContent?.trim()),
          );
      for (const [delta, end] of [
        ['- 一\n- 二', '二'],
        ['\n  - 嵌套', '嵌套'],
        ['\n    1. 三层', '三层'],
        ['\n- 又回到外层', '又回到外层'],
        ['\n\n  一段后文', '一段后文'],
        ['\n  - 段落后的一项', '段落后的一项'],
      ] as const) {
        push('chat.stream', { turnId: LIVE, payload: { streamKind: 'textDelta', delta } });
        await expect.poll(dotted).toEqual([end]);
      }

      // --- the way back to the end is on screen, wherever the reader is ---------------------------
      const pill = page.getByRole('button', { name: /回到最新/ });
      await expect(pill).toHaveCount(0);
      await page.locator('.chat-scroll').evaluate((el) => el.scrollTo(0, 0));
      await expect(pill).toBeInViewport({ ratio: 1 });
      // A step's own name keeps to one line; what it is about gives way.
      await expect(group.locator('summary').first()).toHaveText('用了 1 个工具 · 10 秒');
      await group.getByText('用了 1 个工具 · 10 秒').click();
      const name = await group.getByText('docker.container_restart').boundingBox();
      expect(name?.height).toBeLessThan(28);
      await pill.click();
      await expect(pill).toHaveCount(0);
      await expect(live).toBeInViewport();
    });
  }

  for (const { theme, width, height } of SHAPES) {
    test(`a reply stopped half way, ${theme} at ${width}`, async ({ page }, testInfo) => {
      await answerTurns(page, [attribution(LIVE, 'interrupted', at(20), at(10))]);
      await appendToChatHistory(page, (last) => [
        userMessage(last + 1, at(20), '重启好了吗？现在怎么样', LIVE),
        replyMessage(last + 2, at(10), LIVE_REPLY.slice(0, 40), LIVE),
      ]);
      await openStandIn(page, theme, width, height);
      await expect(page.getByTestId('turn-stopped')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('reply-actions').getByRole('button')).toHaveText([
        '复制',
        '再问一次',
      ]);
      await expectNoOverflow(page);
      await expectContrast(page);
      await page.screenshot({ path: testInfo.outputPath(`6-stopped-${theme}-${width}.png`) });
    });
  }

  test('asked again, the same message goes out once more and a new Turn answers it', async ({
    page,
  }) => {
    await loginAsOwner(page);
    await openNewChat(page);
    const text = `ask again ${Date.now()}`;
    await page.getByLabel('Message').fill(text);
    await page.getByLabel('Message').press('Enter');
    const again = page.getByRole('button', { name: /^再问一次/ });
    await expect(again).toBeVisible({ timeout: 30_000 });
    await again.click();
    await expect(page.locator('.message-user')).toHaveCount(2);
    await expect(page.locator('.message-user').last()).toContainText(text);
    await expect(page.locator('.message-assistant')).toHaveCount(2, { timeout: 30_000 });
    await expect(again).toHaveCount(1);
  });

  for (const width of [1440, 1280, 768, 390] as const) {
    test(`a long line of code, a wide table and a long link stay in the thread at ${width}`, async ({
      page,
    }, testInfo) => {
      const cells = (text: (n: number) => string) =>
        `| ${Array.from({ length: 8 }, (_, n) => text(n)).join(' | ')} |`;
      await answerTurns(page, [attribution(FIRST, 'completed', at(60), at(50))]);
      await appendToChatHistory(page, (last) => [
        userMessage(last + 1, at(60), '给我完整的命令和对照表', FIRST),
        replyMessage(
          last + 2,
          at(50),
          [
            '## 升级前要确认的三件事',
            '完整步骤见手册。',
            '1. 备份在 24 小时内\n2. 门的模板没有未审的改动\n   - 容器门\n   - ssh 门',
            '> 执行类动作都会先等你批准。',
            `\`\`\`\nnode upgrade.mjs ${'--with-a-long-option=value '.repeat(8)}\n\`\`\``,
            [
              cells((n) => `第 ${n + 1} 列`),
              cells(() => '---'),
              ...Array.from({ length: 5 }, (_, row) => cells((n) => `payment-api-${row}-${n}`)),
            ].join('\n'),
            `https://example.com/${'path-without-a-space/'.repeat(12)}`,
          ].join('\n\n'),
          FIRST,
        ),
      ]);
      await openStandIn(page, 'light', width, 1180);
      const reply = page.locator('.message-assistant');
      await expect(reply.getByText('表格 · 5 行')).toBeVisible({ timeout: 15_000 });
      await expectNoOverflow(page);
      // The wide ones scroll inside their own frame.
      expect(
        await reply.locator('.md-frame pre').evaluate((el) => el.scrollWidth > el.clientWidth),
      ).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`wide-${width}.png`) });
    });
  }
});
