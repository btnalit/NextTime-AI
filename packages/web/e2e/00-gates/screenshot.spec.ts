import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { OWNER_API_KEY, loginAsOwner, signedInOwner } from '../lib/auth.js';
import {
  MASKED_WIDTH_STYLE_PATH,
  MASK_SELECTORS,
  freezeClock,
  settleForCapture,
} from '../lib/determinism.js';
import { clickNav } from '../lib/nav.js';
import { type Locator, type Page, expect, test } from '../lib/test.js';
import {
  GATEKEEPERS,
  GRAPH_CENTRE,
  GRAPH_FACTS,
  GRAPH_OBJECTS,
  GRAPH_OVERVIEW,
  OPERATIONS,
  connectionRequests,
  standIn,
  standInFor,
} from './stand-ins.js';
import { SURFACES, VIEWPORT_HEIGHT, WIDTHS, goToSurface } from './surfaces.js';

/**
 * e2e/00-gates/screenshot.spec.ts: F5's first CI gate — three-width screenshot regression
 * (development-tasks.md §5e F5) over every `Surface` (`surfaces.ts`) plus the two "key states"
 * item 1 of the W1-B task calls out by name: an approval pending, a chat with a reply.
 *
 * One test per surface/state — login once, settle once, then three `toHaveScreenshot` calls (one
 * per width in `WIDTHS`), `expect.soft` so a diff at one width doesn't hide diffs at the other two
 * in the same test's report.
 *
 * Ordering: the 'chats' surface must be captured with an empty chat list — true only *before* the
 * 'chat-with-reply' state below creates one. `00-gates/` already runs first among spec files
 * (directory prefix, see determinism.ts's doc comment); *inside* this file, `playwright.config.ts`'s
 * `workers: 1` + `fullyParallel: false` already run this describe block's tests one at a time, in
 * declaration order, with no config change needed here — that ordering guarantee does not require
 * `test.describe.configure({ mode: 'serial' })`. This file deliberately does *not* use serial mode
 * (S8 W1-A3 follow-up): serial mode's *other* effect — skip every remaining test once one fails —
 * turned a single real screenshot diff into "31 did not run" on a `--update-snapshots` baseline
 * regeneration run, when the whole point of that run is to get a fresh baseline for every surface
 * regardless of any one of them hiccuping. Default mode keeps the same run order and drops only
 * the cascade-skip.
 *
 * `maxDiffPixelRatio: 0.01` (playwright.config.ts's `expect.toHaveScreenshot` default): strict
 * enough to catch a real regression (a moved button, a wrong color token) while absorbing
 * anti-aliasing/font-hinting jitter between two runs on the same `ubuntu-latest` image — the
 * threshold this task's own risk note says to start strict and loosen only if evidence (a flaky
 * but visually-identical run) calls for it; none has yet, since this is the first CI run.
 */

const E2E_GATE_PENDING_SCOPE = 'e2e-gate-pending';
const SEED_ACTION_REQUESTS = process.env.WEB_E2E_SEED_ACTION_REQUESTS === '1';
const CHAT_FIXTURE_PROMPT =
  'S8 W1-B UX gate fixture message — do not edit, baseline depends on this exact text';

test.describe('S8 W1-B screenshot gate', () => {
  test.skip(
    !OWNER_API_KEY,
    'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY (and WEB_E2E_ADMIN_LOGIN/WEB_E2E_ADMIN_INITIAL_PASSWORD for the platform surfaces) to run this suite (see README.md)',
  );

  for (const surface of SURFACES) {
    test(surface.id, async ({ page }) => {
      test.slow();
      await freezeClock(page);
      await goToSurface(page, surface);
      await captureWidths(page, surface.id, surface.masks);
    });
  }

  test('state: chat with a reply', async ({ page }) => {
    test.slow();
    await freezeClock(page);
    await loginAsOwner(page);
    await clickNav(page, '对话');

    await page.locator('header').getByRole('button', { name: '新对话' }).click();
    await expect(page.getByRole('button', { name: '返回对话列表' })).toBeVisible();
    await page.getByPlaceholder('输入消息…').fill(CHAT_FIXTURE_PROMPT);
    await page.getByRole('button', { name: '发送' }).click();
    await expect(page.locator('.turn-badge[data-status="completed"]')).toBeVisible({
      timeout: 15_000,
    });
    // S8 W1-A2: the assistant bubble renders through a lazy-loaded chunk
    // (components/chat/MessageBody.tsx's `Suspense`/`React.lazy` around `components/kit/
    // markdown.tsx`) — before it resolves, the same text shows through a plain `.pre-wrap`
    // fallback span. Waiting for the real `.markdown-body` root (react-markdown's own wrapper
    // class) rather than just `.message-text` avoids capturing the transitional fallback layout,
    // which has different DOM structure and (a few pixels of) block margin the loaded version
    // doesn't necessarily share.
    await expect(page.locator('.message-assistant .markdown-body')).toBeVisible({
      timeout: 15_000,
    });

    // The fake runtime's echoed reply embeds a random `turn_id` (chat.spec.ts's own doc comment) as
    // bubble text in a proportional font: its width, and near a wrap the bubble's height, change
    // from run to run, which a mask does not hide (legacy 1137). It is written over with a fixed id
    // of the same shape, so both bubbles are compared like the rest of the page.
    await pinTurnId(page.locator('.message-assistant .message-text'));
    await captureWidths(page, 'state-chat-with-reply');

    // Archive this fixture chat immediately after capturing it. `application/linkage/
    // chat-targets.ts`'s `resolveDefaultChat` — "the most recently created Chat" — is what
    // `approvals.spec.ts` (unmodified, existing spec) relies on for its own seeded-ActionRequest
    // chat-card assertion. `listChats` excludes archived rows by default (`archived_at is null`),
    // same as the console's own default (non-已归档) chat list — archiving here keeps this fixture
    // chat from shadowing that lookup for every spec that runs after `00-gates/` in file order.
    // (`journeys/03-approve-action.spec.ts` no longer depends on "most recently created Chat" at
    // all — it reads ApprovalQueuePage's own 历史 History tab instead, see that file's own doc
    // comment for why — but `approvals.spec.ts` still does, so the archiving stays.)
    await page.getByRole('button', { name: '返回对话列表' }).click();
    const row = page.getByTestId('chat-row').filter({ hasText: CHAT_FIXTURE_PROMPT.slice(0, 20) });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.getByTestId('chat-row-archive').click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });
  });

  test('state: an approval pending', async ({ page }) => {
    test.skip(!SEED_ACTION_REQUESTS, 'set WEB_E2E_SEED_ACTION_REQUESTS=1 (see README.md)');
    test.slow();
    await freezeClock(page);
    await loginAsOwner(page);

    await page.goto('/#/work/approvals');
    const row = page
      .getByTestId('approval-row')
      .filter({ hasText: E2E_GATE_PENDING_SCOPE })
      .first();
    await expect(row).toBeVisible({ timeout: 15_000 });
    // `.press('Enter')`, not `.click()`: the row is a real, focusable `kit/list-row` button —
    // pressing Enter after Playwright's own auto-focus is the same keyboard-activation path a
    // real user has (console redesign P3-4/V6). Selection is URL-driven and stays put as
    // `captureWidths` below resizes the viewport, so it is made once here at whatever width the
    // test starts at (this suite's default, 1280px — the two-pane wide layout) rather than once
    // per captured width; at 768px the same selection instead opens the narrow layout's
    // `kit/sheet`, still under the same `data-testid="approval-drawer"`.
    await row.press('Enter');
    await expect(page.getByTestId('approval-drawer')).toBeVisible();

    await captureWidths(page, 'state-approval-pending');
  });

  // Console redesign batch 1b: the ⌘K palette, as the reader opens it from 今天 — the shell's
  // actions, the pages an owner can open, and the chat 'state: chat with a reply' made (its time
  // masked: it is the run's own).
  test('state: command palette', async ({ page }) => {
    test.slow();
    await freezeClock(page);
    await loginAsOwner(page);
    await expect(page.getByTestId('today-page')).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '命令面板' });
    await expect(palette.getByRole('combobox')).toBeFocused();
    await expect(palette.getByRole('group', { name: '最近对话' })).toBeVisible({
      timeout: 15_000,
    });
    // The page behind the overlay is not what this baseline is about, and its masked times
    // (today's decision rows) would paint their mask boxes over the palette's rows: it is
    // emptied, so only the shell and the palette are captured.
    await page.addStyleTag({ content: '.main > * { display: none !important; }' });
    await captureWidths(page, 'state-command-palette', [
      '[data-testid="command-palette"] [aria-label="最近对话"] .palette-option-detail',
    ]);
  });

  // Legacy 1022: the states below show a page with the data a change was about, which the stack
  // has none of while the gates run (`stand-ins.ts` says why and what each one stands in for).

  // #1669: 能力目录 · Operation with rows — the filter bar, its count, and two gates sharing a
  // name, each marked with its short id in the rows and the system filter.
  test('state: operations with rows', async ({ page }) => {
    test.slow();
    await freezeClock(page);
    await standIn(page, 'list_operations', { items: OPERATIONS });
    await standIn(page, 'get_operation_stats', { items: [] });
    await standIn(page, 'list_gatekeepers', { items: GATEKEEPERS });
    await loginAsOwner(page);
    await page.goto('/#/govern/catalog/operations');
    await expect(page.getByTestId('operation-filter-count')).toHaveText(
      `共 ${OPERATIONS.length} 条`,
      { timeout: 20_000 },
    );
    await expect(page.getByTestId('catalog-row')).toHaveCount(50);
    await captureWidths(page, 'state-operations-rows');
  });

  // #1668: 待我审批 · 连接申请 with two open requests — the `.approval-request` rows.
  test('state: connection requests waiting', async ({ page }) => {
    test.slow();
    await freezeClock(page);
    // The requester is the signed-in owner, read off the page's own `get_workspace`: a real
    // Principal, so the 申请人 chip resolves to a name as it would (the bell and the nav badge
    // count the two requests too, the same on every run).
    const owner = await signedInOwner(page);
    await standInFor(page, 'list_connection_requests', async () => ({
      items: connectionRequests(await owner.id),
    }));
    await loginAsOwner(page);
    await page.goto('/#/work/approvals?tab=requests');
    await expect(page.getByTestId('approvals-request-row')).toHaveCount(2, { timeout: 20_000 });
    await captureWidths(page, 'state-connection-requests');
  });

  // #1670: 成员与授权 with a member's drawer open — role, what the role may do, and the key.
  test('state: member drawer', async ({ page }) => {
    test.slow();
    await freezeClock(page);
    await loginAsOwner(page);
    await page.goto('/#/govern/members');
    await page.getByTestId('members-list').getByRole('button', { name: /bob/ }).click();
    await expect(page.getByTestId('principal-detail')).toBeVisible({ timeout: 20_000 });
    await captureWidths(page, 'state-member-drawer');
  });

  // #1670: 图谱 with an object focused — the neighbour picture, its legend, and one neighbour of
  // each freshness (observed minutes ago, days ago, never observed).
  test('state: graph neighbours', async ({ page }) => {
    test.slow();
    await freezeClock(page);
    const byId = new Map<string, unknown>(GRAPH_OBJECTS.map((each) => [each.id, each]));
    await standInFor(page, 'state_at', (params) => ({
      object: byId.get(String(params.objectId)) ?? null,
      facts: params.objectId === GRAPH_CENTRE ? GRAPH_FACTS : [],
    }));
    await standInFor(page, 'get_object', (params) => byId.get(String(params.objectId)) ?? null);
    await standIn(page, 'graph_overview', GRAPH_OVERVIEW);
    await loginAsOwner(page);
    await page.goto(`/#/work/graph?objectId=${GRAPH_CENTRE}`);
    await expect(page.getByTestId('graph-node')).toHaveCount(GRAPH_FACTS.length, {
      timeout: 20_000,
    });
    await captureWidths(page, 'state-graph-neighbours');
  });
});

const PINNED_TURN_ID = '00000000-0000-4000-8000-000000001137';

/** Writes `PINNED_TURN_ID` over the turn id in the fake runtime's echo. */
async function pinTurnId(bubble: Locator): Promise<void> {
  await bubble.evaluate((root, id) => {
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) {
      const text = texts.currentNode as Text;
      text.data = text.data.replace(/turn_id=[0-9a-f-]{36}/, `turn_id=${id}`);
    }
  }, PINNED_TURN_ID);
  await expect(bubble).toContainText(`turn_id=${PINNED_TURN_ID}`);
}

async function captureWidths(
  page: Page,
  id: string,
  extraMasks: readonly string[] = [],
): Promise<void> {
  await settleForCapture(page);
  const masks = [...MASK_SELECTORS, ...extraMasks].map((selector) => page.locator(selector));
  const resize = async (size: { width: number; height: number }): Promise<void> => {
    await page.setViewportSize(size);
    // One frame so layout has actually reflowed at the new width before capture.
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))),
    );
  };
  const capture = async (width: number): Promise<void> => {
    await resize({ width, height: VIEWPORT_HEIGHT });
    await expect.soft(page).toHaveScreenshot(`${id}-${width}.png`, {
      mask: masks,
      // Legacy 1126: a masked value is the same width on every run (`MASKED_WIDTH_STYLE_PATH`).
      stylePath: MASKED_WIDTH_STYLE_PATH,
      animations: 'disabled',
      caret: 'hide',
    });
  };
  const start = page.viewportSize();
  for (const width of WIDTHS) await capture(width);
  // Legacy 1136 (registered on #1825): a change that wraps a line at 768 can stay under the
  // tolerance at 1280 and 1440, and `--update-snapshots=changed` then rewrites 768 alone, leaving
  // the wider baselines on a page that no longer exists. When a regeneration rewrote any width of
  // this page but not all, the three are removed and taken again, so they are always from the same
  // run (a missing baseline is written, and passes, under `changed`). All three, from the viewport the
  // first pass started at: an ordinary run resizes 1440, 1280, 768 in that order, and a page may
  // remember where it came from (legacy 1137). "Rewritten" is against the checked-out commit, not
  // this attempt's start, so a retry after a partial first attempt still finishes the family.
  if (test.info().config.updateSnapshots !== 'changed') return;
  const paths = WIDTHS.map((width) =>
    test.info().snapshotPath(`${id}-${width}.png`, { kind: 'screenshot' }),
  );
  const rewritten = paths.filter((path) => !sameAsCommitted(path));
  if (rewritten.length === 0 || rewritten.length === paths.length) return;
  for (const path of paths) rmSync(path, { force: true });
  if (start) await resize(start);
  for (const width of WIDTHS) await capture(width);
}

/** Whether the baseline at `path` is byte-for-byte what the checked-out commit holds; a file the
 *  commit does not have is not the same. Throws when git cannot say what the commit holds (no git,
 *  no repository, a checkout git refuses to read): read as an answer, that would skip every retake
 *  without a word (legacy 1137). */
function sameAsCommitted(path: string): boolean {
  const git = (...args: string[]): Buffer => {
    try {
      return execFileSync('git', ['-C', dirname(path), ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (cause) {
      throw new Error(
        'regenerating screenshot baselines needs git and the checked-out commit, to retake a page at every width when one of them changed',
        { cause },
      );
    }
  };
  const name = `./${basename(path)}`;
  if (git('ls-tree', '--name-only', 'HEAD', '--', name).length === 0) return false;
  return existsSync(path) && readFileSync(path).equals(git('show', `HEAD:${name}`));
}
