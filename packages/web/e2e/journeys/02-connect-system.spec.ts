import { ADMIN_INITIAL_PASSWORD, ADMIN_LOGIN } from '../lib/auth.js';
import { navLink, signOut } from '../lib/nav.js';
import { openSystem } from '../lib/systems.js';
import { expect, test } from '../lib/test.js';
import {
  createFreshWorkspace,
  goToByLabel,
  selectOwnedWorkspace,
  signInAsFreshOwner,
} from './helpers.js';

/**
 * Journey ②: 接入一个新系统 (development-tasks.md §5e F4; 系统接入页收敛 SY1–SY4/U5/L4, W3 波次)
 *
 * 步骤:
 *   1. 系统与授权 → 新建（"接入一个系统" 主按钮，`ConnectSystemLauncher` — 系统与授权页§5.9 原则 1
 *      "一个墨色主按钮"下的当前路径；页面自身的旧 "接入向导" `OnboardingWizard` 走
 *      `CompleteConnectionForm`/`create_connection` 直连注册，与本旅程可用的 fixture（见下）不是
 *      同一条机制，本旅程走当前主路径）→ 选择接入方式。
 *   2. 填写连接信息，测试连通——STATUS 遗留 83：这条旅程的 owner 角色结构性地走不到这一步（见下方
 *      "步骤②……为什么仍然不在这个旅程里跑"）；这个能力本身已经在 gate-host.spec.ts 里对着同一个
 *      CI 可达的 fixture-mcp/gate-host 真实验证过。
 *   3. 门注册成功后，看到它发现/声明的 Operation 列表。
 *   4. 挑选要发布的 Operation，逐个或批量发布。
 *   5. 回到 系统与授权 列表，确认这个门状态健康、Operation 数量正确。
 * 状态覆盖:
 *   - 空: `createFreshWorkspace` 给一个全新工作区（同 01-entry-agent.spec.ts 的"空"覆盖）——第 1 步
 *     之前断言 系统与授权 的空态（`systems-empty`）与"接入一个系统"主按钮都可见。
 *   - 错: 连接信息错误/端点不可达——测试连通要给出具体原因，不是泛化的"失败"（这个 owner 角色走不到
 *     步骤②本身，见下方说明；`gate-host.spec.ts` 走的是"测试连接"成功的那条真实路径，
 *     ConnectSystemLauncher.test.tsx 与 EnableGateConfirm 自己的失败态由组件测试覆盖）。
 *   - 错（门的定义变了，遗留 K / #538 G1–G2）: 门公告里某个 Operation 的定义变了、治理字段没变时，
 *     "与门公告对齐"不能说"已一致"——平台还没采用门的新清单时，要说先由平台管理员采用；采用之后，
 *     确认框要说清在发布修订之前门会拒绝调用，结果要列出打开的修订草稿并链到能力目录去发布。CI 的 fixture 门每 60 秒按原样重新公告、改不了它的定义，所以这一步
 *     用 `page.route` 改写真实预览的 `definitionDiffers`，并替身 `refresh_operation_governance`
 *     的结果（同旅程 ⑦ 的做法）；内核一侧（修订草稿、发布后 409 消失）由
 *     `platform-gates.integration.test.ts` 覆盖。截图写到 `test-results/review/`，随
 *     `playwright-report-2` 产物上传，供体验验收。
 *   - 无权限: 跳过——governance.spec.ts 已经覆盖"builder 以下角色看不到治理分组"的同类断言，本旅程
 *     不重复建号。
 *   - 窄屏: 跳过——W1-B 的截图/axe 门槛与批量设计评审已覆盖向导多步表单在 768px 下的可用性，本旅程
 *     只加一次真实端到端跑通。
 * 成功判据:
 *   - 一个人从"系统与授权"空态开始，不碰 SQL/CLI，把一个系统的至少一个 Operation 发布出来，且这个
 *     Operation 出现在 能力目录 · Operation 里。
 *
 * 今天能做到哪一步（S8 W4-D 的结论仍然成立，STATUS 遗留 83 收口时复核并订正了其中一句过时的话——读
 * 代码后的结论，不是猜测）：steps 2-5 曾经 `test.fixme`，理由是"fake 栈上没有可用的真实门可接"——但
 * `ConnectSystemLauncher` 本身就是 gate-host.spec.ts（P-B2a）与 integrations.spec.ts（P-B1）已经
 * 证明可达的同一条 fixture 的**工作区侧**半程：`ci-fixture-mcp`（connector `fixture-mcp`）由
 * `.github/workflows/e2e.yml` 的 CI 种子步骤宣告为 `discovered`，`integrations.spec.ts` 的第一个
 * 测试把它拨到平台 `enabled` + 接入包 `platform_preset`（按文件名排序 i < j，`playwright.config.ts`
 * 的 `workers: 1`/`fullyParallel: false` 让整个套件顺序跑——`01-entry-agent.spec.ts` 自己的 doc
 * comment 已经依赖同一个事实）。到这一步为止，`ci-fixture-mcp` 已经是"平台已提供的系统"（J5），
 * `ConnectSystemLauncher` 的向导第一屏会在"使用已接入的系统"里列出它——选中它直接跳到"能力与策略"
 * 步，跳过的正是步骤②"填写连接信息、测试连通"这一段。从"能力与策略"步开始——点"启用"、在确认发布前
 * 的预览里看到它声明的 Operation 列表（非管理员 owner 读的是 `list_available_gate_instances`，
 * `fromAvailableRow` 恒 `platform: null`，`PolicyStep` 那张静态"已声明的 Operation"表格只对读
 * `list_gate_instances` 的管理员视角渲染——这条路径上"看到 Operation 列表"实际发生在
 * `EnableGateConfirm` 的 `preview_gate_instance_enable` 预览里，不是那张表格）、确认发布——到
 * "系统与授权"列表与"能力目录"确认，是 S8 W4-D 新增打通的部分，与 `ConnectSystemLauncher.test.tsx`
 * （组件级，scripted http）的 "hosted path from the workspace page (non-admin owner)" 用例走的是
 * 同一段真实组件代码。
 *
 * `01-entry-agent.spec.ts` 已经用同一个 `ci-fixture-mcp` 做过"工作区自己启用"，但走的是 系统与授权
 * 列表页自己的内联启用按钮（`AvailableGateInstancesSection`），不是这条旅程要证明的向导本身
 * （`ConnectSystemLauncher`）——两条旅程各自的 `createFreshWorkspace` 互不干扰，这里不是重复覆盖。
 *
 * 步骤②"填写连接信息、测试连通"为什么仍然不在**这个**旅程里跑（STATUS 遗留 83，读代码后订正）：
 *   S8 W4-D 这份文档此前说"这一段仍然需要真实网络/docker socket，fake 栈没有"——这句话现在是错的：
 *   `deploy/ci/docker-compose.ci.yml` 早已把 `gate-host` 与 `fixture-mcp` 两个常驻容器纳入这个 job
 *   （见该文件自己的注释："The console e2e creates a hosted mcp instance targeting
 *   http://fixture-mcp:8080/"），`gate-host.spec.ts`（P-B2a）就是对着这个真实、CI 可达的目标走一遍
 *   "填连接信息（`CreateGateInstanceForm`：GATE_ID/显示名/`transportKind=mcp`/目标地址）→ 门宿主真实
 *   接管 → 录入共享凭证 → 点「测试连接」，`gate-instance-test-health` 断言 `data-status="ok"`（不是
 *   `unreachable`）"——一次真实握手，不是假的。也就是说，"填连接信息、测连通"这个能力本身，今天*已经*
 *   在 CI 里被真实验证，只是在 gate-host.spec.ts 里，不在这份 journeys/02 里。
 *
 *   这份旅程自己仍然走不到那一步的原因，是产品今天的一条真实权限边界，不是 fixture 缺口：
 *   `ConnectSystemLauncher` 的步骤②（`ConnectionStep`）里，`CreateGateInstanceForm`（新建一个 hosted
 *   实例、填目标地址）只在 `isAdmin` 时渲染（`ConnectSystemLauncher.tsx` 自己的注释："管理员在此建
 *   实例……凭证直接录入门宿主"）——工作区页面上的普通 owner（`isAdmin` 恒 false）看到的只是"需要管理
 *   员在平台集成页创建实例"的提示（`launcher-needs-admin`），而这条旅程从 `createFreshWorkspace` 开
 *   始就故意是一个全新的、非管理员的 owner（同 01-entry-agent.spec.ts 的"空"覆盖哲学：不冒充一个这
 *   条旅程原本不是写给他的角色）。让这个 owner 中途登出、切成管理员去走 gate-host.spec.ts 已经覆盖的
 *   同一段管理员流程，只是把已经存在的覆盖换个文件名重复一遍，不会验证任何新东西——所以本文件的第 1
 *   步仍然走"使用已接入的系统"这条工作区 owner 真正能走的路径，步骤②本身留给 gate-host.spec.ts。
 */

const GATE_ID = 'ci-fixture-mcp';
const GATE_DISPLAY_NAME = 'CI fixture MCP';
const OBSERVE_OP = 'list_things';
const EXECUTE_OP = 'restart_thing';

test.describe('Journey ②: 接入一个新系统', () => {
  test.skip(
    !ADMIN_LOGIN || !ADMIN_INITIAL_PASSWORD,
    'set WEB_E2E_ADMIN_LOGIN and WEB_E2E_ADMIN_INITIAL_PASSWORD (see README.md)',
  );

  test('end to end: from the systems empty state, use the launcher to publish a discovered system’s Operations', async ({
    page,
  }) => {
    test.setTimeout(120_000);

    // --- 0. 全新工作区 + 登入自己的 owner（"空"状态覆盖：见本文件顶部说明） -------------------
    const { ownerLogin, ownerTemporaryPassword } = await createFreshWorkspace(page);
    await signOut(page);
    await expect(page.getByTestId('login-submit')).toBeVisible();
    await signInAsFreshOwner(page, ownerLogin, ownerTemporaryPassword);
    await selectOwnedWorkspace(page);
    await expect(navLink(page, '对话')).toBeVisible();

    // --- 空: 系统与授权还没有任何门，"接入一个系统"主按钮是唯一入口 ---------------------------
    await goToByLabel(page, '系统与授权');
    await expect(page.getByTestId('systems-empty')).toBeVisible();
    const connectButton = page.getByTestId('connect-system-button');
    await expect(connectButton).toBeVisible();

    // --- 1. 打开向导，选择"使用已接入的系统"里已经平台侧就绪的 ci-fixture-mcp -----------------
    await connectButton.click();
    const drawer = page.getByTestId('connect-system-drawer');
    await expect(drawer).toBeVisible({ timeout: 15_000 });
    const launcher = drawer.getByTestId('connect-system-launcher');
    await expect(launcher).toBeVisible();

    const availableInstance = drawer.getByTestId(`launcher-available-instance-${GATE_ID}`);
    await expect(availableInstance).toBeVisible({ timeout: 15_000 });
    await availableInstance.click();

    // 选中"已接入的系统"直接跳到步骤③"能力与策略"（J5），跳过步骤②的连接表单——见本文件顶部说明。
    await expect(launcher).toHaveAttribute('data-step', '2', { timeout: 15_000 });

    const policyBody = drawer.getByTestId('launcher-step-policy-body');
    await expect(policyBody).toBeVisible();
    const workspaceSide = policyBody.getByTestId('launcher-workspace-enable');
    await expect(workspaceSide).toBeVisible();

    // 点"启用"先加载只读预览（`preview_gate_instance_enable`）再弹确认——`launcher-announced-
    // operations` 那张静态表格只在 `gate.platform` 有值时渲染（`fromPlatformRow`，仅管理员读
    // `list_gate_instances` 的那条路径），工作区 owner 走的是 `list_available_gate_instances`
    // （`fromAvailableRow` 恒 `platform: null`），这张表格在这条路径上结构性地不会出现。非管理员
    // owner"看到它声明的 Operation 列表"实际发生在这里——点击启用后、真正确认发布之前的预览里
    // （`EnableGateConfirm`/`EnablePreviewBody`），不是另一张单独的只读表格。
    const enableButton = workspaceSide.getByTestId('launcher-workspace-enable-button');
    await expect(enableButton).toBeVisible({ timeout: 15_000 });
    await enableButton.click();
    // kit/confirm renders its popover through a Radix portal into document.body — outside the
    // launcher's own subtree — so it is located from the page, as journey ① does.
    const enableConfirm = page.getByTestId('launcher-workspace-enable-button-confirm');
    await expect(enableConfirm).toBeVisible({ timeout: 15_000 });

    // --- 3. 门注册成功后，看到它声明的 Operation 列表（发布前的预览，非管理员 owner 的实际路径）
    const toImport = enableConfirm.getByTestId('enable-preview-import');
    await expect(toImport).toBeVisible({ timeout: 15_000 });
    await expect(toImport).toContainText(OBSERVE_OP);
    await expect(toImport).toContainText(EXECUTE_OP);

    // --- 4. 挑选要发布的 Operation：确认发布预览里列出的全部 Operation -------------------------
    // Legacy 347: the confirm's buttons are in view without scrolling it.
    await expect(enableConfirm.getByTestId('confirm-button')).toBeInViewport({ ratio: 1 });
    await enableConfirm.getByTestId('confirm-button').click();

    const linked = workspaceSide.getByTestId('launcher-workspace-linked');
    await expect(linked).toBeVisible({ timeout: 15_000 });
    await expect(linked).toContainText('已发布');
    await expect(linked.getByTestId('launcher-gatekeeper-chip')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // --- 5. 回到 系统与授权 列表，确认门已注册、状态健康 ---------------------------------------
    await expect(
      page.getByTestId('gatekeeper-card').filter({ hasText: GATE_DISPLAY_NAME }),
    ).toHaveCount(1, { timeout: 15_000 });

    // --- 成功判据: 发布的 Operation 出现在 能力目录 · Operation 里 ----------------------------
    await goToByLabel(page, '能力目录');
    const catalogList = page.getByTestId('catalog-list');
    await expect(catalogList.or(page.getByTestId('catalog-empty'))).toBeVisible({
      timeout: 15_000,
    });
    await expect(catalogList.getByText(OBSERVE_OP, { exact: true })).toHaveCount(1);
    await expect(catalogList.getByText(EXECUTE_OP, { exact: true })).toHaveCount(1);

    // --- 给刚发布的动作一条审批规则：总是允许，再收回（第 9b 批，模型与配额 · 审批策略）--------
    // The real `set_policy` both times, on a real gate: 「总是允许」 names the published version, and
    // taking it back keeps the rule, which then asks every time.
    await goToByLabel(page, '模型与配额');
    await page.getByRole('tab', { name: '审批策略' }).click();
    await page.getByTestId('policies-empty').getByRole('button', { name: '新增规则' }).click();
    const ruleDrawer = page.getByTestId('policy-edit-sheet');
    await ruleDrawer
      .getByRole('combobox', { name: '适用范围' })
      .selectOption({ label: GATE_DISPLAY_NAME });
    await ruleDrawer.getByRole('combobox', { name: /动作/ }).click();
    await page.getByRole('option', { name: EXECUTE_OP }).click();
    // The radio itself is visually hidden; a person presses its label.
    const handling = ruleDrawer.getByRole('radiogroup', { name: '处理方式' });
    await handling.getByText('总是允许 · 仅 v1', { exact: true }).click();
    await expect(handling.getByRole('radio', { name: '总是允许 · 仅 v1' })).toBeChecked();
    await ruleDrawer.getByRole('button', { name: '保存' }).click();
    // Loosening a rule for everyone is confirmed first, by typing the action's name.
    const loosen = page.getByRole('alertdialog', { name: '放宽规则' });
    await loosen.getByRole('textbox').fill(EXECUTE_OP);
    await loosen.getByRole('checkbox').check();
    await loosen.getByRole('button', { name: '保存' }).click();
    await expect(ruleDrawer).toBeHidden({ timeout: 15_000 });
    const ruleHandling = page.getByTestId('policies-table').getByTestId('policy-auto-approve');
    await expect(ruleHandling).toHaveText('总是允许 · 仅 v1');
    await page.getByTestId('always-allow').getByRole('button', { name: '收回…' }).click();
    await page
      .getByTestId('always-allow-confirm')
      .getByRole('button', { name: '收回', exact: true })
      .click();
    await expect(page.getByTestId('always-allow-empty')).toBeVisible({ timeout: 15_000 });
    await page.reload();
    await expect(ruleHandling).toHaveText('逐次审批', { timeout: 15_000 });

    // --- 错: 门运行的定义变了（治理字段没变）——对齐打开修订草稿，并说清发布前门会拒绝调用 -------
    // The real preview, with EXECUTE_OP's definition flagged as changed; the refresh answers what
    // the kernel answers for that case (see this file's header).
    // First the platform has not adopted the gate's new manifest yet (UX acceptance of #538): the
    // gate already runs it, the manifest in effect still holds the old definition, so the preview
    // names EXECUTE_OP as awaiting adoption and nothing differs yet.
    let platformAdopted = false;
    let tallConfirm = false;
    let refreshParams: { gatekeeperId?: string; operationNames?: string[] } | undefined;
    await page.route('**/api/cap/preview_gate_instance_enable', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        ok: boolean;
        result?: {
          operationsAlreadyPresent: Array<Record<string, unknown>>;
          awaitingPlatformAdoption: { announcedAt: string; operations: string[] } | null;
        };
      };
      if (body.ok && body.result) {
        if (tallConfirm) {
          // UX acceptance of #612 (MUST-1): enough loosened rows that the confirm is taller than
          // the viewport — each adds an impact line and its consequences to the warning.
          const loosened = Array.from({ length: 8 }, (_, index) => ({
            name: `${EXECUTE_OP}.tall${index}`,
            existing: {
              mode: 'execute',
              blastRadius: 'high',
              autoApprovable: false,
              status: 'published',
            },
            announced: { mode: 'observe', blastRadius: 'low', autoApprovable: true },
            differs: true,
            direction: 'loosened',
            definitionDiffers: false,
          }));
          body.result.operationsAlreadyPresent = [
            ...body.result.operationsAlreadyPresent,
            ...loosened,
          ];
          body.result.awaitingPlatformAdoption = null;
        } else if (platformAdopted) {
          body.result.operationsAlreadyPresent = body.result.operationsAlreadyPresent.map((op) =>
            op.name === EXECUTE_OP ? { ...op, definitionDiffers: true } : op,
          );
        } else {
          body.result.awaitingPlatformAdoption = {
            announcedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            operations: [EXECUTE_OP],
          };
        }
      }
      await route.fulfill({ response, json: body });
    });
    await page.route('**/api/cap/refresh_operation_governance', async (route) => {
      refreshParams = route.request().postDataJSON() as typeof refreshParams;
      await route.fulfill({
        json: {
          ok: true,
          result: {
            gatekeeperId: refreshParams?.gatekeeperId,
            refreshed: [],
            revisionDrafts: [{ name: EXECUTE_OP, version: 2 }],
            unchanged: [],
          },
        },
      });
    });

    await goToByLabel(page, '系统与授权');
    const gateCard = page.getByTestId('gatekeeper-card').filter({ hasText: GATE_DISPLAY_NAME });
    await expect(gateCard).toHaveCount(1, { timeout: 15_000 });
    const system = await openSystem(page, GATE_DISPLAY_NAME, '动作');
    const alignButton = system.getByTestId('system-governance-refresh');
    await expect(alignButton).toBeVisible({ timeout: 15_000 });
    await alignButton.click();

    // Never 「已一致」 while the gate refuses the call: it says the platform admin adopts first.
    const awaitingAdoption = system.getByTestId('system-governance-refresh-awaiting-adoption');
    await expect(awaitingAdoption).toBeVisible({ timeout: 15_000 });
    await expect(awaitingAdoption).toContainText('平台管理员还没采用');
    await expect(awaitingAdoption).toContainText(EXECUTE_OP);
    await expect(awaitingAdoption).toContainText('请平台管理员在「集成」里采用门的新清单');
    await expect(system.getByTestId('system-governance-refresh-aligned')).toHaveCount(0);
    await expect(page.getByTestId('system-governance-refresh-confirm')).toHaveCount(0);
    await page.screenshot({ path: 'test-results/review/k-awaiting-adoption.png' });

    // Then the platform adopts it: the definition now differs from the deployed one.
    platformAdopted = true;
    await alignButton.click();

    const alignConfirm = page.getByTestId('system-governance-refresh-confirm');
    await expect(alignConfirm).toBeVisible({ timeout: 15_000 });
    await expect(system.getByTestId('system-governance-refresh-aligned')).toHaveCount(0);
    const redefined = alignConfirm.getByTestId('system-governance-refresh-redefined');
    await expect(redefined).toContainText(EXECUTE_OP);
    await expect(redefined).toContainText('门会拒绝对它们的调用');
    await expect(redefined).not.toContainText(OBSERVE_OP);
    await page.screenshot({ path: 'test-results/review/k-definition-drift-confirm.png' });

    // Legacy 347: the confirm's buttons are in view without scrolling it.

    await expect(alignConfirm.getByTestId('confirm-button')).toBeInViewport({ ratio: 1 });

    await alignConfirm.getByTestId('confirm-button').click();
    const alignResult = system.getByTestId('system-governance-refresh-result');
    await expect(alignResult).toBeVisible({ timeout: 15_000 });
    expect(refreshParams?.operationNames).toEqual([EXECUTE_OP]);
    await expect(alignResult.getByTestId('system-governance-refresh-drafts')).toContainText(
      EXECUTE_OP,
    );
    const draftLink = alignResult.getByTestId('system-governance-refresh-draft-link');
    await expect(draftLink).toHaveAttribute(
      'href',
      new RegExp(`^#/govern/catalog/operations/.+${EXECUTE_OP}%40draft$`),
    );
    await page.screenshot({ path: 'test-results/review/k-definition-drift-result.png' });

    await draftLink.click();
    await expect(page).toHaveURL(/#\/govern\/catalog\/operations\//, { timeout: 15_000 });

    // --- UX acceptance of #612 (MUST-1): a confirm taller than the viewport stays readable ------
    // Before, kit/confirm's popover ran off the top of the screen with nothing to scroll it back:
    // the title, the impact list and the loosening warning were cut off, only the red button left.
    // Now it is capped to the space it has and scrolls itself.
    tallConfirm = true;
    await goToByLabel(page, '系统与授权');
    const reopened = await openSystem(page, GATE_DISPLAY_NAME, '动作');
    await reopened.getByRole('button', { name: '与门公告对齐', exact: true }).click();
    const tall = page.getByTestId('system-governance-refresh-confirm');
    await expect(tall).toBeVisible({ timeout: 15_000 });
    const viewport = page.viewportSize();
    const box = await tall.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.y ?? -1).toBeGreaterThanOrEqual(0);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(viewport?.height ?? 0);
    await expect(tall.getByText('与门公告对齐', { exact: true })).toBeInViewport();
    const warning = tall.getByTestId('system-governance-refresh-loosens');
    await warning.scrollIntoViewIfNeeded();
    await expect(warning).toBeInViewport();
    await expect(warning).toContainText('改为只读调用');
    await page.screenshot({ path: 'test-results/review/k-tall-confirm.png' });
    await tall.getByTestId('confirm-cancel').click();
    await expect(tall).toBeHidden();

    await page.unroute('**/api/cap/preview_gate_instance_enable');
    await page.unroute('**/api/cap/refresh_operation_governance');
  });
});
