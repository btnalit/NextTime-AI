import type {
  CreateUserResultWire,
  GoalDetailWire,
  PlatformSettingsWire,
  TriggerRunWire,
  TriggerSchedulePreviewWire,
  TriggerWire,
  WorkerDefinitionWire,
} from '@nexttime/shared';
import {
  ADMIN_INITIAL_PASSWORD,
  ADMIN_LOGIN,
  loginAsAdmin,
  loginAsOwnerWithPassword,
} from '../lib/auth.js';
import { signOut, userMenuButton } from '../lib/nav.js';
import { withRestore } from '../lib/restore.js';
import { type Page, expect, test } from '../lib/test.js';
import {
  createFreshWorkspace,
  goToByLabel,
  selectOwnedWorkspace,
  signInAsFreshOwner,
} from './helpers.js';

/**
 * Journey ⑲: 定时任务的一生——平台打开开关，构建者建一个、立即运行、修改、暂停、恢复，所有者锁定与
 * 解除，删除；再建一个把一段话交给只读 Worker 的（S11 TR2b、TR3b，C-006；缺口 G5：控制台写操作走真实内核）
 *
 * 步骤:
 *   1. 平台管理员在「平台设置」勾上「允许定时任务」，保存（`update_platform_settings`）。
 *   2. 构建者在「任务 → 定时任务」点「新建定时任务」：写名字，选流程，时间表写 cron
 *      `0 3 1 1 *`（每年一次，旅程里不会到点），看到接下来几次的运行时间，建好并生效
 *      （`create_trigger`）。
 *   3. 在它自己的页面上「立即运行」（`run_trigger_now`）：页面说目标已经建好。
 *   4. 「修改…」改名字，保存改动（`update_trigger`）。
 *   5. 「暂停」（`pause_trigger`），再「恢复」（`resume_trigger`）。
 *   6. 工作区所有者打开这个别人的定时任务：暂停按钮写的是「暂停并锁定」（`pause_trigger`）。
 *   7. 构建者回来：「恢复」和「立即运行」不可用，页面说要等所有者解除；没有「解除锁定」。
 *   8. 所有者「解除锁定」（`release_trigger_hold`），定时任务仍暂停；再把它删除（`delete_trigger`，
 *      键入名字确认）。
 *   9. 构建者再建一个，选「把一段话交给只读 Worker」，写那段话，预算用平台的，建好并生效
 *      （`create_trigger`）；它的页面写着由工作区的只读 Worker 来做；立即运行（TR3b）。等那次运行
 *      的目标以「已汇报」结束，从运行记录打开它：说明里「结果见定时任务的对话」链到这个定时任务的
 *      对话，「验收」一节说记为「已汇报」、不请请求人确认（截图，UX 在 #1721 的建议）。
 *  10. 平台管理员回到「平台设置」取消勾选，保存，开关回到关。
 * 状态覆盖:
 *   - 空: 第 2 步之前——全新工作区的「定时任务」说还没有定时任务，并说怎么建。
 *   - 错: 跳过——时间表写错、流程未发布、版本过期（409 trigger_changed）、平台关着（409
 *     triggers_disabled）由 TriggerFormPage / TriggerOperationsBar 的组件测试覆盖，内核一侧由 trigger
 *     的集成测试与 repeat-call 覆盖。
 *   - 无权限: 第 6、7 步——所有者暂停别人的定时任务就是锁定；锁定期间创建人不能恢复或立即运行，也没有
 *     「解除锁定」。
 *   - 窄屏: 跳过——`00-gates/` 在 768 宽度下截过「任务 · 定时任务」。
 * 成功判据:
 *   - 每个写操作都由页面发出、真实内核答复：页面说出结果（「已立即运行」「定时任务已暂停」「定时任务已恢复」
 *     「定时任务已暂停并锁定」「锁定已解除」「定时任务已删除」），并从页面外读 `get_trigger` /
 *     `list_trigger_runs` / `get_platform_settings` 确认真的变了：建好后生效中、立即运行记了一次
 *     `started` 的运行、改动后是第 2 版、暂停与恢复、锁定的是所有者、解除后仍暂停且没有锁定、删除后是
 *     已删除；一段话的那个只读、预算是平台的、钉住了工作区的一个只读 Worker、立即运行记了一次 `started`，
 *     它的目标以「已汇报」结束；开关在旅程开始时打开、结束时关上。
 *
 * 准备工作在页面外做，不算控制台操作：所有者发布一个 Worker 和一个用它做一步的流程（旅程 ⑮ 在控制台
 * 里写过流程）；平台管理员建一个不加入任何工作区的用户（`create_user`），所有者按构建者把这个用户加进
 * 工作区（`add_member`，旅程 ⑥ 在控制台里走过）。定时任务以创建人的名义发起目标，只有人能建（服务凭证
 * 建会被拒绝，`not_for_person`），运行流程的要构建者或所有者的角色（一段话的成员就能建）；别人的定时任务
 * 所有者暂停才是锁定。构建者第一次登录时改掉临时密码。立即运行建的目标由 CI 的假 Worker 执行器跑
 * （`FAKE_INVOKE_WORKER=1`）。新工作区有每天 10 美元的成本上限（M2），所以定时任务能生效。
 * 只有页面发出的调用才算数（`lib/test.ts`），准备和核对都从 Node 调。平台开关是全平台的：旅程失败
 * 时也由 `withRestore` 以平台管理员关上它。
 */

const RUN = Date.now().toString(36);
const WORKER = `journey19-worker-${RUN}`;
const PROCEDURE = `journey19-proc-${RUN}`;
const NAME = `旅程⑲ 每年整理一次（${RUN}）`;
const RENAMED = `旅程⑲ 每年一月整理（${RUN}）`;
const SENTENCE_NAME = `旅程⑲ 每年看一次磁盘（${RUN}）`;
const SENTENCE = '看一下各主机的磁盘使用，超过 80% 的列出来';
const BUILDER_LOGIN = `j19builder${RUN}`;
const BUILDER_NAME = `旅程⑲ 构建者 ${RUN}`;
const HELD_NOTE = '你不能恢复或立即运行，要等所有者解除锁定';

interface CapResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

interface ProposedDraft {
  readonly id: string;
  readonly version: number;
  readonly draftDigest: string;
}

async function capResult<T>(name: string, res: { json(): Promise<unknown> }): Promise<T> {
  const body = (await res.json()) as CapResult;
  if (!body.ok) throw new Error(`capability ${name} failed: ${JSON.stringify(body.error)}`);
  return body.result as T;
}

/** A capability called as the signed-in (cookie) user from Node — setup and reads only. */
async function callCap<T>(page: Page, name: string, data: unknown): Promise<T> {
  const res = await page.request.post(`/api/cap/${name}`, {
    headers: { 'x-requested-with': 'nexttime' },
    data,
  });
  return capResult<T>(name, res);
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

/** 「任务 → 定时任务」. */
async function openTriggers(page: Page): Promise<void> {
  await goToByLabel(page, '任务与定时');
  await page
    .getByRole('tablist', { name: '任务' })
    .getByRole('tab', { name: '定时任务', exact: true })
    .click();
  await expect(page.getByRole('heading', { level: 1, name: '定时任务', exact: true })).toBeVisible({
    timeout: 15_000,
  });
}

/** One scheduled task's own page, opened from the list. */
async function openTrigger(page: Page, name: string): Promise<void> {
  await openTriggers(page);
  await page
    .getByRole('list', { name: '定时任务' })
    .getByRole('button', { name: new RegExp(RUN) })
    .click({ timeout: 15_000 });
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible({ timeout: 15_000 });
}

/** An operation behind a medium confirm: its button, then the same verb in the confirm. */
async function operate(
  page: Page,
  button: string,
  dialogTitle: string,
  confirm: string,
  done: string,
): Promise<void> {
  await page.getByRole('button', { name: button, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: dialogTitle });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: confirm, exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId('trigger-op-done')).toContainText(done, { timeout: 15_000 });
}

test.describe('Journey ⑲: 定时任务的一生', () => {
  test.skip(
    !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
    'set WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD (see README.md)',
  );

  test('make, run, change, pause and resume a scheduled task; an owner holds and lifts it; delete it', async ({
    page,
  }) => {
    test.setTimeout(300_000);

    // --- 0. 全新工作区 + 它的所有者（平台管理员仍登录着） -----------------------------------------
    const { ownerLogin, ownerTemporaryPassword } = await createFreshWorkspace(page);
    // The builder-to-be: a person, in no workspace yet (the owner adds them below).
    const { temporaryPassword: builderTemporaryPassword } = await callCap<CreateUserResultWire>(
      page,
      'create_user',
      { login: BUILDER_LOGIN, displayName: BUILDER_NAME, workspaceId: null },
    );

    let switchedOff = false;
    await withRestore(
      async () => {
        // --- 1. 平台管理员打开定时任务（在 withRestore 里：打开后哪一步失败，都由它关上）------------
        await setTriggersSwitch(page, true);

        // --- 准备（页面外）: Worker、用它做一步的流程、构建者 ------------------------------------
        await signedOut(page);
        const ownerPassword = await signInAsFreshOwner(page, ownerLogin, ownerTemporaryPassword);
        await selectOwnedWorkspace(page);
        const worker = await callCap<WorkerDefinitionWire>(page, 'propose_worker_definition', {
          kind: 'worker',
          definition: {
            name: WORKER,
            description: 'Journey ⑲ fixture Worker: does the one step of a scheduled goal.',
            systemPrompt: 'You do one step of a goal and report what you did.',
          },
        });
        await callCap(page, 'publish_worker_definition', {
          definitionId: worker.id,
          version: worker.version,
        });
        const procedure = await callCap<ProposedDraft>(page, 'propose_procedure', {
          procedure: {
            name: PROCEDURE,
            description: `旅程⑲：整理一次变更记录（${RUN}）`,
            steps: [
              {
                kind: 'worker',
                key: 'collect',
                definitionId: worker.id,
                version: worker.version,
                input: {},
              },
            ],
          },
        });
        await callCap(page, 'publish_procedure', {
          procedureId: procedure.id,
          version: procedure.version,
          draftDigest: procedure.draftDigest,
        });
        await callCap(page, 'add_member', { login: BUILDER_LOGIN, role: 'builder' });
        await signedOut(page);

        const ownerAgain = async () => {
          await loginAsOwnerWithPassword(page, ownerLogin, ownerPassword);
          await selectOwnedWorkspace(page);
        };
        let triggerId = '';
        // Read as whoever is signed in: the builder and the owner both see it.
        const read = () => callCap<TriggerWire>(page, 'get_trigger', { triggerId });

        // --- 2. 构建者建一个定时任务（第一次登录，先改掉临时密码；只在这一个工作区） --------------
        const builderPassword = await signInAsFreshOwner(
          page,
          BUILDER_LOGIN,
          builderTemporaryPassword,
        );
        await expect(userMenuButton(page)).toBeVisible({ timeout: 15_000 });
        await openTriggers(page);
        await expect(page.getByTestId('triggers-empty')).toContainText('还没有定时任务');
        await page.getByRole('link', { name: '新建定时任务', exact: true }).click();
        await expect(
          page.getByRole('heading', { level: 1, name: '新建定时任务', exact: true }),
        ).toBeVisible({ timeout: 15_000 });
        await page.getByLabel(/^名字/).fill(NAME);
        const procedureSelect = page.getByLabel(/^流程/);
        await expect(procedureSelect.locator('option', { hasText: PROCEDURE })).toHaveCount(1, {
          timeout: 15_000,
        });
        await procedureSelect.selectOption({ label: `${PROCEDURE} · v1` });
        await page.getByLabel(/^cron 表达式/).fill('0 3 1 1 *');
        await expect(page.getByTestId('trigger-form-preview')).toBeVisible({ timeout: 15_000 });
        await page.getByRole('button', { name: '建好并生效', exact: true }).click();
        await expect(page.getByRole('heading', { level: 1, name: NAME })).toBeVisible({
          timeout: 15_000,
        });
        triggerId = decodeURIComponent(new URL(page.url()).hash.split('/').pop() ?? '');
        expect(triggerId).not.toBe('');
        expect(await read()).toMatchObject({ name: NAME, status: 'active', revision: 1 });

        // --- 3. 立即运行 ------------------------------------------------------------------------
        await operate(page, '立即运行', '立即运行一次', '立即运行', '已立即运行');
        const runs = await callCap<{ items: TriggerRunWire[] }>(page, 'list_trigger_runs', {
          triggerId,
        });
        expect(runs.items).toHaveLength(1);
        expect(runs.items[0]).toMatchObject({ outcome: 'started' });

        // --- 4. 修改名字 ------------------------------------------------------------------------
        await page.getByRole('link', { name: '修改…', exact: true }).click();
        await expect(
          page.getByRole('heading', { level: 1, name: '修改定时任务', exact: true }),
        ).toBeVisible({ timeout: 15_000 });
        const nameField = page.getByLabel(/^名字/);
        await expect(nameField).toHaveValue(NAME);
        await nameField.fill(RENAMED);
        await page.getByRole('button', { name: '保存改动', exact: true }).click();
        await expect(page.getByRole('heading', { level: 1, name: RENAMED })).toBeVisible({
          timeout: 15_000,
        });
        expect(await read()).toMatchObject({ name: RENAMED, status: 'active', revision: 2 });

        // --- 5. 暂停，再恢复 --------------------------------------------------------------------
        await operate(page, '暂停', '暂停这个定时任务', '暂停', '定时任务已暂停');
        expect(await read()).toMatchObject({ status: 'paused', pausedByAuthority: 'creator' });
        await operate(page, '恢复', '恢复这个定时任务', '恢复', '定时任务已恢复');
        expect(await read()).toMatchObject({ status: 'active', pausedByAuthority: null });
        await signedOut(page);

        // --- 6. 所有者暂停别人的定时任务：锁定 --------------------------------------------------
        await ownerAgain();
        await openTrigger(page, RENAMED);
        await expect(page.getByRole('button', { name: '暂停', exact: true })).toHaveCount(0);
        await operate(
          page,
          '暂停并锁定',
          '暂停并锁定这个定时任务',
          '暂停并锁定',
          '定时任务已暂停并锁定',
        );
        expect(await read()).toMatchObject({ status: 'paused', pausedByAuthority: 'owner' });
        await signedOut(page);

        // --- 7. 锁定期间，创建人不能恢复或立即运行 ----------------------------------------------
        await loginAsOwnerWithPassword(page, BUILDER_LOGIN, builderPassword);
        await openTrigger(page, RENAMED);
        await expect(page.getByTestId('trigger-pause-reason')).toHaveText(
          /^工作区所有者.*锁定了它$/,
        );
        await expect(page.getByText(HELD_NOTE)).toBeVisible();
        await expect(page.getByRole('button', { name: '恢复', exact: true })).toBeDisabled();
        await expect(page.getByRole('button', { name: '立即运行', exact: true })).toBeDisabled();
        await expect(page.getByRole('button', { name: '解除锁定', exact: true })).toHaveCount(0);
        await signedOut(page);

        // --- 8. 所有者解除锁定，再删除 ----------------------------------------------------------
        await ownerAgain();
        await openTrigger(page, RENAMED);
        await operate(page, '解除锁定', '解除锁定', '解除锁定', '锁定已解除');
        expect(await read()).toMatchObject({ status: 'paused', pausedByAuthority: null });

        await page.getByRole('button', { name: '删除', exact: true }).click();
        const confirmDelete = page.getByRole('alertdialog', { name: '删除这个定时任务' });
        await expect(confirmDelete).toBeVisible();
        const deleteButton = confirmDelete.getByRole('button', { name: '删除', exact: true });
        await expect(deleteButton).toBeDisabled();
        await confirmDelete.getByLabel(`键入 "${RENAMED}" 以确认`).fill(RENAMED);
        await confirmDelete
          .getByRole('checkbox', { name: '我知道此操作不可逆，且会写入平台审计。' })
          .check();
        await deleteButton.click();
        await expect(confirmDelete).toBeHidden({ timeout: 15_000 });
        await expect(page.getByTestId('trigger-op-done')).toContainText('定时任务已删除', {
          timeout: 15_000,
        });
        expect(await read()).toMatchObject({ status: 'deleted' });
        await signedOut(page);

        // --- 9. 构建者把一段话交给只读 Worker（TR3b）--------------------------------------------
        await loginAsOwnerWithPassword(page, BUILDER_LOGIN, builderPassword);
        await openTriggers(page);
        await page.getByRole('link', { name: '新建定时任务', exact: true }).click();
        await expect(
          page.getByRole('heading', { level: 1, name: '新建定时任务', exact: true }),
        ).toBeVisible({ timeout: 15_000 });
        await page.getByLabel(/^名字/).fill(SENTENCE_NAME);
        await page.getByRole('radio', { name: '把一段话交给只读 Worker', exact: true }).check();
        await page.getByLabel(/^每次交给只读 Worker 的一段话/).fill(SENTENCE);
        await page.getByLabel(/^cron 表达式/).fill('0 3 1 1 *');
        // The platform's budget comes with the preview; a builder cannot read the settings.
        await expect(page.getByTestId('trigger-form-prompt-budget')).toContainText(
          '每次运行：Token',
          {
            timeout: 15_000,
          },
        );
        await expect(page.getByRole('checkbox', { name: '每次运行只能观察' })).toBeChecked();
        await page.getByRole('button', { name: '建好并生效', exact: true }).click();
        await expect(page.getByRole('heading', { level: 1, name: SENTENCE_NAME })).toBeVisible({
          timeout: 15_000,
        });
        triggerId = decodeURIComponent(new URL(page.url()).hash.split('/').pop() ?? '');
        const preview = await callCap<TriggerSchedulePreviewWire>(
          page,
          'preview_trigger_schedule',
          { schedule: { kind: 'cron', expression: '0 3 1 1 *', timezone: 'UTC' }, count: 1 },
        );
        const sentence = await read();
        expect(sentence).toMatchObject({
          name: SENTENCE_NAME,
          status: 'active',
          readOnly: true,
          action: { kind: 'prompt', text: SENTENCE },
          budget: preview.promptBudget,
        });
        // Pinned to one of the workspace's read-only Workers when it was made active.
        expect(
          sentence.action.kind === 'prompt' && sentence.action.workerDefinitionId,
        ).toBeTruthy();
        await expect(page.getByTestId('trigger-worker')).toContainText('工作区的只读 Worker');
        await operate(page, '立即运行', '立即运行一次', '立即运行', '已立即运行');
        const sentenceRuns = await callCap<{ items: TriggerRunWire[] }>(page, 'list_trigger_runs', {
          triggerId,
        });
        expect(sentenceRuns.items[0]).toMatchObject({ outcome: 'started' });
        // The CI fake Worker reports the step done; with no check declared, the run is reported.
        const sentenceGoalId = sentenceRuns.items[0]?.goalRunId ?? '';
        expect(sentenceGoalId).not.toBe('');
        await expect
          .poll(
            async () => {
              const goal = await callCap<GoalDetailWire>(page, 'get_goal', {
                goalRunId: sentenceGoalId,
              });
              return `${goal.status},${goal.outcome},${goal.readOnly}`;
            },
            { timeout: 60_000, intervals: [500, 1000, 2000] },
          )
          .toBe('completed,reported,true');
        await page
          .getByRole('list', { name: '运行记录' })
          .getByRole('link', { name: '它建的目标', exact: true })
          .first()
          .click();
        const note = page.getByTestId('goal-state-note');
        await expect(note).toContainText('已汇报：定时任务的只读运行', { timeout: 15_000 });
        // Its requester opens the scheduled task's own conversation from the note.
        expect(sentence.chatId).not.toBeNull();
        await expect(note.getByRole('link', { name: '结果见定时任务的对话。' })).toHaveAttribute(
          'href',
          `#/work/chats/${encodeURIComponent(sentence.chatId ?? '')}`,
        );
        // 验收 asks no one: never "the requester confirms" on a run that is reported.
        const acceptance = page.getByTestId('goal-acceptance');
        await expect(acceptance).toContainText(
          '所有步骤完成后记为「已汇报」，不判达成与否，也不请请求人确认',
        );
        await expect(acceptance).not.toContainText('由请求人确认目标是否达成');
        await expect(acceptance).not.toContainText('只凭请求人确认');
        await acceptance.screenshot({
          path: 'test-results/review/journey19-reported-acceptance.png',
        });
        await signedOut(page);

        // --- 10. 平台管理员关上开关 -------------------------------------------------------------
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
