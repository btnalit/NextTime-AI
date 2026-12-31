# OC-0 交接：读数对照检查，读得懂的那一片

写于 2026-12-31，随方案 PR #2010。只写账本和方案里没有的；与代码冲突时以代码为准。
方案：`docs/reading-compare-check-design-2026-12-31.md`（下面的「第 N 节」都指它）。

## 1. 开工条件

- 内核、凭据两个席位在 #2010 上对方案都留了通过的裁定行（协调线程 2026-12-31 的条件 1）。哪一席要改形状，先改方案，再开工。
- RS2 的最后一片（RS2-3）已合入。不插进它的预演窗口。
- 目标是赶上 v0.80.0 的 tag；赶不上就随再下一版，不为它推迟发版，也不用问谁。

## 2. 看哪几节

- 必读：第 6.1 节（形状）、第 7 节「回滚底线」那张表和它下面五条、第 9 节 OC-0 一行、第 11 节 D2 与 D7。
- 先例：GO19-0（#1893）怎么让存下来的计划读得懂操作步而输入拒收、遇到时怎么暂停；RS2-0（#1904）怎么让 `intent: hold` 读得懂。照它们的写法，不另起一套。

## 3. 做什么，改哪些文件

- `packages/shared/src/goal-plan.ts`：存下来的计划的宽 schema 认得这种检查；`StepAcceptanceCheckSchema` 现在是 Worker 步和操作步共用的，分开，操作步写不出它；提议用的 schema 照旧拒收。
- `packages/shared/src/procedure.ts`：流程模板里 Worker 步带 `acceptance` 读得懂、发布时拒收（D7）。
- `packages/kernel/src/application/goal/plan.ts`：`paramsMappers` 与 `acceptanceReferenceProblems` 认得新种类。
- 内核照第 7 节那张四行的表做，只做读法目标不会自己停下来（内核席位在 main 上量过）：在等的步骤由 `advancer.ts` 的 `markReconcileDue` 叫醒后暂停；`acceptance-check.ts` 的 `listDueAcceptanceChecks` 里步骤检查那段按种类过滤；恢复时在 `acceptance-checks.ts` 的 `openStepAcceptanceRound` 之前就暂停；没开始的步骤在开工前停。
  原因写明这个版本不做这种检查。I-G5 检查器（`substrate/audit/goal-invariant-checks.ts`）对这种行写成「不判」。

## 4. 会踩的坑

- **字段名在这一片定死。** 带它的版本一发出，再改名就是再动一次底线。名字在 PR 里和两个席位定；不起像凭据的名字。
- 协调线程如果想给带容差的 `within` 留口子（D2），要在这一片定稿前说，放进宽 schema；合入后再加又是一次底线。开 PR 前问一句。
- `paramsMappers` 现在只认 `observe_predicate` 和 `observe_absent`：不改的话 `observe.params` 会原样出现在 `get_goal` 里。凭据席位要一条测试。
- `docs/contracts/capabilities.json` 会变，`pnpm contract:check` 要过；`packages/web/e2e` 的替身跟着补。
- 内核席位的试验代码在项目共享文件夹 `dev-loop/kernel-seat/oc-design/`（`oc0-rollback.body.ts` 四个场景，有说明），可以直接改成这一片的测试；文件不在了就以第 7 节那张表为准。
- 标题里写 `(OC-0)`，不要带 `OC-1`，否则巡检以为后一片也有人做了。

## 5. 怎么验收

- 单元与集成测试：存着这种检查的计划读得出来（含已结束的目标）、`get_goal` 里参数是遮过的；提议、修订、规划器报告、流程发布四个入口都拒收；第 10 节场景 h 的四种情形各一条（目标暂停后等待中的检查行会作废，是预期）。
- 回滚演练日志的那一行不会出现这一项：它只列目标级检查，让它列出步骤级的是 OC-1 的事。
- 席位以 `review-route` 为准；路由没给凭据席位也请它看（它在 #2010 上要求的）。

## 6. 要谁定的事

- `within` 留不留口子：协调线程，开 PR 前。
- 合入并发版后要合并线程做两件事，写进 PR 的交接一节：`release.rollbackFloors` 加一条；给 `stage.json` 的 OC-1 填 `needsTag`。
