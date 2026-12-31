# OC-1 交接：读数对照检查的内核与迁移

写于 2026-12-31，随方案 PR #2010；OC-0 的作者交出时请把这一页补到和代码一致。只写账本和方案里没有的。
方案：`docs/reading-compare-check-design-2026-12-31.md`（下面的「第 N 节」都指它）。

## 1. 开工条件

- 带 OC-0 的那一版已经发出（不是只合入），遗留 1186 已合入：`node scripts/task-brief.mjs OC-1` 会说。
- **开工前先告诉 RS3 的属主一声**（协调线程 2026-12-31 定）：读数对上、目标事后被标为没达成，这两件事会同时成立；RS3 不用改（第 8 节）。属主是哪个线程问协调线程。
- RS4 如果已经开工，也告诉它的作者：这种检查在统计里要单列（第 8 节 RS4 一行）。
- 迁移编号取合入时的下一个，转 ready 前告诉合并线程。

## 2. 看哪几节

- 必读：第 4.3 节（I-OC1 到 I-OC10）、第 4.5 节、第 5 节、第 6.2 节、第 7 节、第 10 节。
- 代码从这几处看起（`packages/kernel/src/application/goal/`，除非另写）：`acceptance-check.ts` 的执行器与 `platform-observation.ts` 的三步；`bindings.ts` 的 `takeValue` 与 `stepOutput`（「读没读到被遮的地方」的现成判法）；
  `revision-class.ts`；`planner.ts` 的 `plannableFailure`；迁移 `goal/0006` 与 `goal/0011`（「通过要有自己的 Observation」从它起按种类分支）；`application/task/stats-read.ts`；`application/gateway/draft-viewer.ts` 的 `callerKindOf`。

## 3. 做什么，改哪些文件

第 9 节 OC-1 一行就是清单。OC-2、OC-3 的交接页由本片的作者在交出时写。

## 4. 会踩的坑

- **带遮盖标记的值一律没看成**（I-OC5）。别直接沿用绑定对 Worker 步输入的规则，那条规则放行「一段文字里遮了一截」（遗留 1215）；这里照操作步参数的口径。
- 两边取值用同一条规则：读到带标记的地方（值或字段名）就没看成，位置取自脱敏后的内容。光走 `takeValue` 不够，它只盯以凭据命名的字段。内核席位的试样在共享文件夹同一处（`reads-marked.test.ts`、`takevalue-weighs-marks.test.ts`）。`same_set` 各自多出来的项不存，给人看时现算。
- 两边的值不放在一处（I-OC8）：读数在检查行，平台看到的值在 Observation。读模型只对人给值（沿用 `get_goal` 里给人看时才传的 `person`），经 Handle 只给结论和原因码。
- 新增这种检查算大修订（D10）沿用 `step_acceptance_changed`。别加原因码：新的原因码旧版本读不了，又是一次底线。「新增」按 `checkBody` 比，对象是生效计划的全部步骤；控制台对这个码的说法和两处注释要跟着改。
- 对不上不交给规划器（I-OC9）是新规则：现在 `propose` 会开提案轮，`apply_minor` 连暂停都没有。改 `plannableFailure` 一处就够，两种许可各一条测试，再加一条两步同时失败的（第 10 节）。
- `platform-observation.ts` 靠「没有 `expect`」认「不存在」检查，对照的调用也没有 `expect`：直接传进去会被当成那一种拒掉，类型检查未必报错。
- 行守卫两个方向都重算关系，先核类型再比（`'["a"]' @> '"a"'` 在 PostgreSQL 里为真，缺值时比较得 `null`）；Observation 的门、操作、取值路径、尝试号要等于行上声明的；读数那一列只在 `passed`、`failed` 时有值。
- 迁移：声明那一列进行守卫里「建了就不变」的那组（读数那一列是结算时才写的，不进），`shape` 约束加一支；`step_declared_acceptance` 不用改，改的是守卫插入那段按种类比对的地方。
- 字段名的运行时规则（I-OC10）有试样：项目共享文件夹 `dev-loop/kernel-seat/oc-design/` 的 `fields-never-there.ts`；文件不在了就以第 4.3 节 I-OC10 和它的理由为准。
- 重做的 Task 关于上一次检查什么都不带，是现状，第一版不改。
- 守卫在 SQL 里的那一半要单独改坏了试；`advancer.integration.test.ts` 的 `raw` 是关着守卫写的，证明不了触发器。

## 5. 怎么验收

- 第 10 节场景 a 到 h 进 staging 验收脚本，场景号取合入时的下一个；内核集成测试照第 10 节那一段。
- 回滚演练：目标版本退到带 OC-0 的那一版，照 `scripts/lib/rollback-goals.sh` 里「先记下在途的，换版本后再看」的写法加一条在等读数对照的步骤；`scripts/lib/rollback-goals-read.mjs` 那一行要列出步骤级的检查种类。
- 席位：内核、凭据，以 `review-route` 为准。

## 6. 要谁定的事

- D5、D6、D11（对不上之后能不能放行、要不要自动重做、没看成之后要不要多一条出路）：等第一批真实数据，协调线程定，不在这一片改。
