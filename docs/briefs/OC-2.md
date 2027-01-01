# OC-2 交接：读数对照检查的控制台

写于 2027-01-01，随 OC-1（#2043）。只写账本和方案里没有的；与代码冲突时以代码为准。
方案：`docs/reading-compare-check-design-2026-12-31.md`（下面的「第 N 节」都指它）。

## 1. 开工条件

- OC-1 已合入。OC-1 与 OC-2 可以由同一个作者接着做（第 9 节）。
- 不带迁移，不动回滚底线，也不用新的 wire 字段：要的值和原因码 OC-1 都已经给了。发现缺字段，先和内核、凭据席位说。

## 2. 看哪几节

- 必读：第 5.2 节（怎么结算）、第 5.3 节（对不上、没看成之后能做什么）、第 4.5 节（值给谁看）、第 9 节 OC-2 一行。
- 现在的样子：共享文件夹 `console-ux/oc1-2027-01-01/` 里对上、对不上、没看成三种目标页，1440 与 390 各一张。
- wire：`packages/shared/src/wire/goal.ts` 的 `ReadingComparisonWireSchema`，以及步骤检查行上的 `compare`（声明）、`compared`（两边的值，只给人，结算之后才有）、`lastError`、`observationId`、`settledAt`。没有「平台看的时刻」这一栏：用 `settledAt`（看完当场结算），或从 Observation 读。

## 3. 做什么，改哪些文件

OC-1 只做了四件：放开确认与修订、把检查写成一句话（`lib/goals.ts` 的 `compareSentence`）、改 `step_acceptance_changed` 的说法、没看成时页面顶上写明是哪一步和两条出路。还缺：

1. **目标页步骤区**（`components/goals/GoalStepsSection.tsx`）：步骤的验收检查现在只有状态和那句话，原因码和两边的值都不显示，没有证据链接。要显示两边的值、平台看的时刻、`same_set` 时各自多出来的项、结论与 Observation 的链接；没看成写原因。
2. **原因码的中文**（`lib/goals.ts` 的 `CHECK_ERROR`）。这种检查新加的码：
   - 对不上：`reading_differs`。
   - 没看成：`reading_no_output`、`observed_absent`、`not_comparable`、`path_refused`、`credentials_in_path`；
     以及两边各一套（前缀 `reading_` 或 `observed_`）：`_nothing_selected`、`_credential`、`_field_never_there`、`_value_too_long`。
   - 门没有回答、请求人没有凭据等，沿用观察检查已有的码。权威清单是 `packages/kernel/src/application/goal/compare.ts`。
3. **同一件事说了两遍**：没看成的步骤上「无法验收：检查做不了，等人决定」和「无法验收」紧挨着，对不上时「验收没通过」和「验收未通过」也是（UX 席位在 #2043 提的）。加原因和两边的值时并成一处。页面顶上那句话已经写清是哪一步、能做什么，不用再动。
4. **计划编辑器**（`components/goals/GoalPlanEditor.tsx`、`lib/goal-plan-draft.ts`）：现在一步的验收检查只显示条数，改不了，只能移除整步。要做成门、操作、输出字段、关系都是选的；输出字段从这一步的 `outputSchema` 里列。
5. **确认卡**：两条路径的原文要看得到。计划检查拦不住 ``x && `12` `` 这类永远是常数的路径（第 6.2 节），靠人在这里看出来。

## 4. 会踩的坑

- **两边的值只给人看**（I-OC6）。经 Handle 的读法里 `compared` 是 `null`，只有结论和原因码；别为了对话里的卡片去别处把值取出来。
- 原因码里的 `_credential` 是说那个位置被遮了，不是说请求人缺凭据，中文别写成后者。
- 对不上不说是谁的错：可能是抄错，也可能是采集之后变了（第 3.5 节）。
- 动作看状态和码，不解析暂停原因的文字。
- 新增、改动这种检查是大修订（D10），编辑器里改完会回到等确认，页面要提前说。
- 检查的 key 可能就叫 `token`，显示时别当成凭据。
- 流程编辑器不做：流程的 Worker 步不收这种检查（OC-4，没有排期）。
- 替身：`packages/web/e2e/goal-detail.spec.ts` 里有带这种检查的样例；wire 字段是必填，新写替身时补全。
- 本地栈的假运行时不会真的跑 Worker，到不了「对上」「对不上」。`deploy/fake-llm` 的 `goal_reading` 场景在 staging 里走得到；本地可以用 e2e 替身，或直接写库造行。

## 5. 怎么验收

- 三种目标页和编辑器，深浅色、1440 与 390；键盘能选完一条检查。
- 从编辑器给一步加一条检查，到确认、跑完、看到两边的值，用户的路走一遍。
- 换成别的成员、审计员看：看得到目标的人看到的和第 4.5 节一致。
- 席位：UX，以 `review-route` 为准。

## 6. 要谁定的事

- 没看成之后要不要多一条出路（D11）、对不上之后能不能放行（D5）：等第一批真实目标，协调线程定，这一片不加按钮。
