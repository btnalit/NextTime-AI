# RS2 交接：开工前基线（先做 RS2-1 内核）

写于 2026-12-26，随 GO19a-2 第二片。只写账本和方案里没有的；与代码冲突时以代码为准。
方案：`docs/pre-work-baseline-design-2026-12-23.md`（下面的「第 N 节」都指它）。

## 1. 开工条件

- RS2-0（#1904）在 v0.75.0 里：存着 `intent` 的计划读得出来，输入仍拒收 `hold`。
- GO19a-1、GO19a-2 已合入：计划里可以有检查点，步骤按 `kind` 分三种。第 7 节那张表里 GO19a 那一列就是现在的代码。
- 次序 RS2-1 → RS2-2 → RS2-3，每片一个 PR；RS2-3 合入后要跑一轮真实模型，先核余额。

## 2. 看哪几节

- RS2-1 必读：第 3.3、4、5.1–5.3、6、7 节，第 9 节的「内核集成测试」。
- 代码从这几处看起（都在 `packages/kernel/src/application/goal/`，除非另写）：
  - 放开输入有两处，要一起开：`packages/shared/src/goal-plan.ts` 的 `ProposedAcceptanceCheckSchema`，`plan.ts` 的 `newHoldProblems`。
    `propose_goal`、`revise_goal` 走前一处，规划器的报告只走后一处；
  - 阶段 D 之前的门：`advance.ts` 的 `absenceBaselinesSeen`，检查点也在它之后才开始问人；
  - 定时器、租约与结算的现成写法：`goal_absence_baselines` 的执行器（I-AB1）。

## 3. 会踩的坑

- `newHoldProblems` 现在放过「和存着的一样的 `hold`」，修订没碰它的计划才修得动。放开后改成 5.2 的规则，别丢掉「没碰就不重查」。
- 只有检查点开始过不算「开始过」：`end_goal` 的拒绝只看 Worker 步和操作步（第 4 节），而「取基线时有没有步骤开始过」按任何种类的 `attempt_count > 0`（第 7 节）。两个口径不同，各写一条测试。
- 基线没结算时检查点不能先问人：否则人答完，目标又因为基线停下。写一条「基线未结算，没有 `step_approvals` 行」的测试。
- 夹具改造最容易低估。验收脚本现在到 S17，新场景从 S18 起；S17 的计划没有执行类步骤、只有请求人确认，规则 ③ 不碰它。
- `docs/contracts/capabilities.json` 会变，`packages/web/e2e` 的替身和 `deploy/accept-s2/fake-llm-scenario-selftest.mjs` 的样例跟着补；后者只在 CI 的 `quality` 里跑。
- 校验「门存在」用 `existingGatekeeperIds`，不要用 `getGatekeeper`：后者把连接没配好的门当成不存在（GO19a-2 改过一处）。

## 4. 控制台（RS2-2）

- 改在这几处：`lib/goals.ts`（提示的文案）、`GoalOperationsBar.tsx`（确认框）、`GoalAcceptanceSection.tsx`（验收区）、`GoalPlanEditor.tsx`（检查编辑）。计划编辑器里「一个字段、一句说明、一条错误」的写法照 `CheckpointFields.tsx` 和 `lib/goal-checkpoint-draft.ts`。
- 改了页面上的一个选项或一句话，截图基线就要在 CI 上重出（`docs/runbooks/web-console.md`），一轮约 15 分钟。推之前先问控制台车道有没有 PR 要合。
- 目标页上「停在哪、接下来能做什么」由 `lib/goal-actions.ts` 决定；基线暂停的动作加在那里，不解析暂停原因。

## 5. 怎么验收

- 回滚：第 6 节写的「带标记、基线没取完」在本地就能走。用本地栈的数据，把内核换成底线版本的镜像：检出那个 tag，用 `~/.cache/nexttime-local-stack/kernel.Dockerfile` 构建，
  再用一个只写 `image` 的 compose 覆盖文件 `up -d --no-deps --no-build kernel`。GO19a-2 这样走过 v0.78.0 和 v0.76.0，一次一分钟。
- 演练里的检查：`scripts/lib/rollback-goals.sh` 的 `checkpoints_waiting` / `checkpoints_kept` 是「先记下在途的，换版本后再看它们怎么样」的现成写法，第 9 节 e、f 照它加。
- 换版本之后别太早下结论：v0.76.0 起来 45 秒时目标还在运行，约 100 秒才被它停住。
- 席位：内核、凭据（RS2-1），以 `review-route` 为准。

## 6. 要谁定的事

- 没有。第 10 节的默认都可撤回。
